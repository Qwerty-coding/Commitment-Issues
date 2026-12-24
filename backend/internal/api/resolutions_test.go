package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	promptcontext "CommitIssues/internal/context"
	"CommitIssues/internal/fileutil"
	git "CommitIssues/internal/git"
	"CommitIssues/internal/resolutions"
	"CommitIssues/internal/runstate"
	semantic "CommitIssues/internal/semantic"
)

func setupTestServerWithConflict(t *testing.T, filename, content string) (string, *runstate.Run, http.Handler, promptcontext.FileAnalysis) {
	t.Helper()
	repo := t.TempDir()
	fullPath := filepath.Join(repo, filename)
	if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fullPath, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	allLines := strings.Split(content, "\n")
	if len(allLines) > 0 && allLines[len(allLines)-1] == "" {
		allLines = allLines[:len(allLines)-1]
	}

	parsed := git.ParseConflictRegions(content)
	ctxHashes := make(map[string]string)
	for _, r := range parsed.Regions {
		key := fmt.Sprintf("%d", r.Index)
		ctxHashes[key] = fileutil.RegionContextHash(allLines, r)
	}

	analysis := promptcontext.FileAnalysis{
		Repository:          repo,
		File:                filename,
		ContentHash:         fileutil.HashContent([]byte(content)),
		ConflictRegions:     parsed.Regions,
		RegionContextHashes: ctxHashes,
	}

	run := runstate.NewRun()
	run.RegisterAnalysis(repo, analysis)
	handler := NewHandler(run, nil)

	return repo, run, handler, analysis
}

func doPostJSON(t *testing.T, handler http.Handler, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	data, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(data))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func parseErrorResponse(t *testing.T, rec *httptest.ResponseRecorder) (string, string) {
	t.Helper()
	var res struct {
		Success bool `json:"success"`
		Error   struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&res); err != nil {
		t.Fatalf("failed to decode error body: %v (body: %s)", err, rec.Body.String())
	}
	return res.Error.Code, res.Error.Message
}

func TestAPI_GetResolution(t *testing.T) {
	content := "<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, run, handler, _ := setupTestServerWithConflict(t, "file.js", content)

	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusProposed,
		ApprovalStatus: resolutions.ApprovalNone,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	// 1. Success
	rec := doGet(t, handler, "/api/resolutions/"+res.ID)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Success bool                   `json:"success"`
		Data    resolutions.Resolution `json:"data"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatal(err)
	}
	if resp.Data.ID != res.ID {
		t.Errorf("expected ID %s, got %s", res.ID, resp.Data.ID)
	}

	// 2. Not found
	recNotFound := doGet(t, handler, "/api/resolutions/non-existent-id")
	if recNotFound.Code != http.StatusNotFound {
		t.Errorf("expected 404, got %d", recNotFound.Code)
	}
	code, _ := parseErrorResponse(t, recNotFound)
	if code != string(resolutions.CodeResolutionNotFound) {
		t.Errorf("expected RESOLUTION_NOT_FOUND, got %s", code)
	}
}

func TestAPI_FullWorkflow_PreviewApproveApplyRevert(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n// bottom\n"
	repo, run, handler, _ := setupTestServerWithConflict(t, "file.js", content)

	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusProposed,
		ApprovalStatus: resolutions.ApprovalNone,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	// ── 1. PREVIEW ────────────────────────────────────────────────────────
	recPrev := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/preview", map[string]any{
		"resolutionId":       res.ID,
		"repositoryRoot":     repo,
		"file":               "file.js",
		"suggestionRevision": 1,
	})
	if recPrev.Code != http.StatusOK {
		t.Fatalf("preview failed: %d: %s", recPrev.Code, recPrev.Body.String())
	}
	var prevResp struct {
		Success bool                   `json:"success"`
		Data    resolutions.Resolution `json:"data"`
	}
	_ = json.NewDecoder(recPrev.Body).Decode(&prevResp)
	if prevResp.Data.Status != resolutions.StatusPreviewed {
		t.Errorf("expected status previewed, got %s", prevResp.Data.Status)
	}
	if !strings.Contains(prevResp.Data.PreviewDiff, "+fn_resolved();") {
		t.Errorf("preview diff missing replacement: %s", prevResp.Data.PreviewDiff)
	}

	// Try Apply BEFORE approval — must be rejected!
	recEarlyApply := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/apply", map[string]any{
		"resolutionId":       res.ID,
		"repositoryRoot":     repo,
		"file":               "file.js",
		"suggestionRevision": 1,
	})
	if recEarlyApply.Code != http.StatusForbidden {
		t.Errorf("expected 403 Forbidden for unapproved apply, got %d", recEarlyApply.Code)
	}
	code, _ := parseErrorResponse(t, recEarlyApply)
	if code != string(resolutions.CodeNotApproved) {
		t.Errorf("expected NOT_APPROVED, got %s", code)
	}

	// ── 2. APPROVE ────────────────────────────────────────────────────────
	recApprove := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/approve", map[string]any{
		"resolutionId":       res.ID,
		"repositoryRoot":     repo,
		"file":               "file.js",
		"suggestionRevision": 1,
	})
	if recApprove.Code != http.StatusOK {
		t.Fatalf("approve failed: %d: %s", recApprove.Code, recApprove.Body.String())
	}
	var appResp struct {
		Success bool                   `json:"success"`
		Data    resolutions.Resolution `json:"data"`
	}
	_ = json.NewDecoder(recApprove.Body).Decode(&appResp)
	if appResp.Data.Status != resolutions.StatusApproved || appResp.Data.ApprovalStatus != resolutions.ApprovalApproved {
		t.Errorf("expected status approved, got %s / %s", appResp.Data.Status, appResp.Data.ApprovalStatus)
	}

	// ── 3. APPLY ──────────────────────────────────────────────────────────
	recApply := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/apply", map[string]any{
		"resolutionId":       res.ID,
		"repositoryRoot":     repo,
		"file":               "file.js",
		"suggestionRevision": 1,
	})
	if recApply.Code != http.StatusOK {
		t.Fatalf("apply failed: %d: %s", recApply.Code, recApply.Body.String())
	}
	var applyResp struct {
		Success       bool                   `json:"success"`
		Data          resolutions.Resolution `json:"data"`
		PostApplyHash string                 `json:"postApplyHash"`
	}
	_ = json.NewDecoder(recApply.Body).Decode(&applyResp)
	if applyResp.Data.Status != resolutions.StatusApplied {
		t.Errorf("expected status applied, got %s", applyResp.Data.Status)
	}

	// Verify file modified on disk
	diskBytes, _ := os.ReadFile(filepath.Join(repo, "file.js"))
	if !strings.Contains(string(diskBytes), "fn_resolved();") {
		t.Errorf("file on disk not updated: %s", string(diskBytes))
	}

	// ── 4. VALIDATION ENDPOINT ───────────────────────────────────────────
	recVal := doGet(t, handler, "/api/resolutions/"+res.ID+"/validation")
	if recVal.Code != http.StatusOK {
		t.Fatalf("validation endpoint failed: %d", recVal.Code)
	}

	// ── 5. REVERT ─────────────────────────────────────────────────────────
	recRevert := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/revert", map[string]any{
		"resolutionId":    res.ID,
		"repositoryRoot":  repo,
		"file":            "file.js",
		"postApplyHash":   applyResp.PostApplyHash,
	})
	if recRevert.Code != http.StatusOK {
		t.Fatalf("revert failed: %d: %s", recRevert.Code, recRevert.Body.String())
	}
	var revResp struct {
		Success bool                   `json:"success"`
		Data    resolutions.Resolution `json:"data"`
	}
	_ = json.NewDecoder(recRevert.Body).Decode(&revResp)
	if revResp.Data.Status != resolutions.StatusReverted {
		t.Errorf("expected status reverted, got %s", revResp.Data.Status)
	}

	// Verify disk file restored
	diskRestored, _ := os.ReadFile(filepath.Join(repo, "file.js"))
	if string(diskRestored) != content {
		t.Errorf("disk file not restored:\ngot: %s\nwant: %s", string(diskRestored), content)
	}
}

func TestAPI_MutationSafetyValidationErrors(t *testing.T) {
	content := "<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, run, handler, _ := setupTestServerWithConflict(t, "file.js", content)

	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusProposed,
		ApprovalStatus: resolutions.ApprovalNone,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	// 1. Missing resolution ID in body
	recNoID := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/preview", map[string]any{
		"repositoryRoot": repo,
		"file":           "file.js",
	})
	if recNoID.Code != http.StatusBadRequest {
		t.Errorf("expected 400 for missing resolutionId, got %d", recNoID.Code)
	}

	// 2. Path traversal
	recEscape := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/preview", map[string]any{
		"resolutionId":       res.ID,
		"repositoryRoot":     repo,
		"file":               "../outside.js",
		"suggestionRevision": 1,
	})
	if recEscape.Code != http.StatusBadRequest {
		t.Errorf("expected 400 for path traversal, got %d", recEscape.Code)
	}
	code, _ := parseErrorResponse(t, recEscape)
	if code != string(resolutions.CodePathEscape) {
		t.Errorf("expected PATH_ESCAPE, got %s", code)
	}

	// 3. Repository mismatch
	otherRepo := t.TempDir()
	recRepoMismatch := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/preview", map[string]any{
		"resolutionId":       res.ID,
		"repositoryRoot":     otherRepo,
		"file":               "file.js",
		"suggestionRevision": 1,
	})
	if recRepoMismatch.Code != http.StatusBadRequest {
		t.Errorf("expected 400 for repo mismatch, got %d", recRepoMismatch.Code)
	}
	code, _ = parseErrorResponse(t, recRepoMismatch)
	if code != string(resolutions.CodeRepositoryMismatch) {
		t.Errorf("expected REPOSITORY_MISMATCH, got %s", code)
	}

	// 4. Stale file: file changed on disk
	diskPath := filepath.Join(repo, "file.js")
	_ = os.WriteFile(diskPath, []byte(content+"// edited\n"), 0o644)
	recStale := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/preview", map[string]any{
		"resolutionId":       res.ID,
		"repositoryRoot":     repo,
		"file":               "file.js",
		"suggestionRevision": 1,
	})
	if recStale.Code != http.StatusConflict {
		t.Errorf("expected 409 Conflict for stale file, got %d", recStale.Code)
	}
	code, _ = parseErrorResponse(t, recStale)
	if code != string(resolutions.CodeStaleFile) {
		t.Errorf("expected STALE_FILE, got %s", code)
	}
}

func TestAPI_AnalysisRefresh(t *testing.T) {
	content := "<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, run, handler, _ := setupTestServerWithConflict(t, "file.js", content)

	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusProposed,
		ApprovalStatus: resolutions.ApprovalNone,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	// Modify file
	diskPath := filepath.Join(repo, "file.js")
	newContent := "<<<<<<< ours\nfn_ours_updated();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	_ = os.WriteFile(diskPath, []byte(newContent), 0o644)

	// Trigger analysis refresh
	recRefresh := doPostJSON(t, handler, "/api/analysis/refresh", map[string]any{
		"repositoryRoot": repo,
		"file":           "file.js",
	})
	if recRefresh.Code != http.StatusOK {
		t.Fatalf("refresh failed: %d: %s", recRefresh.Code, recRefresh.Body.String())
	}

	// Verify resolution was marked stale
	storedRes, _ := run.GetResolution(res.ID)
	if storedRes.Status != resolutions.StatusStale || storedRes.ApprovalStatus != resolutions.ApprovalExpired {
		t.Errorf("expected resolution to become stale, got status=%s approval=%s", storedRes.Status, storedRes.ApprovalStatus)
	}

	// Verify analysis hash updated
	updatedAnalysis, _ := run.GetAnalysis(repo, "file.js")
	if updatedAnalysis.ContentHash != fileutil.HashContent([]byte(newContent)) {
		t.Errorf("analysis hash not updated: %s", updatedAnalysis.ContentHash)
	}
}

func TestAPI_EndToEnd_SuggestionsToRevert(t *testing.T) {
	fakeSrv := fakeOllama(t, func() (int, string) {
		return http.StatusOK, `{"explanation":"Merged greetings","suggested_code":"  return \"hello merged\";\n","confidence_score":90}`
	})
	useOllamaEnv(t, fakeSrv.URL + "/v1")

	content := "function greet() {\n<<<<<<< ours\n  return \"hello from ours\";\n=======\n  return \"hello from theirs\";\n>>>>>>> theirs\n}\n"
	repo, run, handler, analysis := setupTestServerWithConflict(t, "greet.js", content)

	// Set up collision matching the conflict region
	collision := semantic.DiffItem{
		Type:         "COLLISION",
		Kind:         "Function",
		Name:         "greet",
		Line:         3,
		File:         "greet.js",
		Identity:     "greet.js||Function|greet|()",
		OurContent:   "  return \"hello from ours\";\n",
		TheirContent: "  return \"hello from theirs\";\n",
	}
	analysis.SmartDiff.Collisions = []semantic.DiffItem{collision}
	analysis.PromptContext = promptcontext.PromptContextIR{
		RepositorySummary: "repo: " + repo,
	}
	run.RegisterAnalysis(repo, analysis)

	// Step 1: GET /api/suggestions?file=greet.js
	reqSug := httptest.NewRequest(http.MethodGet, "/api/suggestions?file=greet.js", nil)
	recSug := httptest.NewRecorder()
	handler.ServeHTTP(recSug, reqSug)
	if recSug.Code != http.StatusOK {
		t.Fatalf("suggestions request failed: %d: %s", recSug.Code, recSug.Body.String())
	}
	var sugResp struct {
		Success bool                  `json:"success"`
		Data    []runstate.Suggestion `json:"data"`
	}
	if err := json.NewDecoder(recSug.Body).Decode(&sugResp); err != nil {
		t.Fatalf("decode suggestions response: %v", err)
	}
	if len(sugResp.Data) == 0 {
		t.Fatalf("expected at least 1 suggestion, got 0")
	}
	resID := sugResp.Data[0].ResolutionID
	if resID == "" {
		t.Fatalf("expected resolutionId to be non-empty on generated suggestion: %+v", sugResp.Data[0])
	}

	// Step 2: POST /api/resolutions/{id}/preview
	recPreview := doPostJSON(t, handler, "/api/resolutions/"+resID+"/preview", map[string]any{
		"resolutionId":       resID,
		"repositoryRoot":     repo,
		"file":               "greet.js",
		"suggestionRevision": 1,
	})
	if recPreview.Code != http.StatusOK {
		t.Fatalf("preview failed: %d: %s", recPreview.Code, recPreview.Body.String())
	}
	var previewResp struct {
		Success bool `json:"success"`
		Data    struct {
			Status      string `json:"status"`
			PreviewDiff string `json:"previewDiff"`
		} `json:"data"`
	}
	if err := json.NewDecoder(recPreview.Body).Decode(&previewResp); err != nil {
		t.Fatalf("decode preview response: %v", err)
	}
	if previewResp.Data.Status != resolutions.StatusPreviewed {
		t.Errorf("status = %q, want previewed", previewResp.Data.Status)
	}
	if !strings.Contains(previewResp.Data.PreviewDiff, "hello merged") {
		t.Errorf("preview diff missing replacement: %s", previewResp.Data.PreviewDiff)
	}

	// Step 3: POST /api/resolutions/{id}/approve
	recApprove := doPostJSON(t, handler, "/api/resolutions/"+resID+"/approve", map[string]any{
		"resolutionId":       resID,
		"repositoryRoot":     repo,
		"file":               "greet.js",
		"suggestionRevision": 1,
	})
	if recApprove.Code != http.StatusOK {
		t.Fatalf("approve failed: %d: %s", recApprove.Code, recApprove.Body.String())
	}
	var approveResp struct {
		Success bool `json:"success"`
		Data    struct {
			Status         string `json:"status"`
			ApprovalStatus string `json:"approvalStatus"`
		} `json:"data"`
	}
	if err := json.NewDecoder(recApprove.Body).Decode(&approveResp); err != nil {
		t.Fatalf("decode approve response: %v", err)
	}
	if approveResp.Data.Status != resolutions.StatusApproved {
		t.Errorf("status = %q, want approved", approveResp.Data.Status)
	}

	// Step 4: POST /api/resolutions/{id}/apply
	recApply := doPostJSON(t, handler, "/api/resolutions/"+resID+"/apply", map[string]any{
		"resolutionId":       resID,
		"repositoryRoot":     repo,
		"file":               "greet.js",
		"suggestionRevision": 1,
	})
	if recApply.Code != http.StatusOK {
		t.Fatalf("apply failed: %d: %s", recApply.Code, recApply.Body.String())
	}
	diskApplied, err := os.ReadFile(filepath.Join(repo, "greet.js"))
	if err != nil {
		t.Fatalf("read disk file after apply: %v", err)
	}
	if !strings.Contains(string(diskApplied), "hello merged") {
		t.Errorf("disk file did not receive replacement: %s", string(diskApplied))
	}
	if strings.Contains(string(diskApplied), "<<<<<<<") {
		t.Errorf("disk file still contains conflict markers: %s", string(diskApplied))
	}

	// Step 5: POST /api/resolutions/{id}/revert (using server-side snapshot, no preApplyContent)
	recRevert := doPostJSON(t, handler, "/api/resolutions/"+resID+"/revert", map[string]any{
		"resolutionId":   resID,
		"repositoryRoot": repo,
		"file":           "greet.js",
	})
	if recRevert.Code != http.StatusOK {
		t.Fatalf("revert failed: %d: %s", recRevert.Code, recRevert.Body.String())
	}
	diskReverted, err := os.ReadFile(filepath.Join(repo, "greet.js"))
	if err != nil {
		t.Fatalf("read disk file after revert: %v", err)
	}
	if string(diskReverted) != content {
		t.Errorf("disk file not restored: got %q, want %q", string(diskReverted), content)
	}

	// Step 6: GET /api/resolutions/{id}/validation -> verify audit events
	reqAudit := httptest.NewRequest(http.MethodGet, "/api/resolutions/"+resID+"/validation", nil)
	recAudit := httptest.NewRecorder()
	handler.ServeHTTP(recAudit, reqAudit)
	if recAudit.Code != http.StatusOK {
		t.Fatalf("audit request failed: %d: %s", recAudit.Code, recAudit.Body.String())
	}
	var auditResp struct {
		Success bool                          `json:"success"`
		Data    []resolutions.ResolutionEvent `json:"data"`
	}
	if err := json.NewDecoder(recAudit.Body).Decode(&auditResp); err != nil {
		t.Fatalf("decode audit response: %v", err)
	}
	if len(auditResp.Data) == 0 {
		t.Fatalf("expected audit events, got 0")
	}
	var eventTypes []string
	for _, ev := range auditResp.Data {
		eventTypes = append(eventTypes, ev.Type)
	}
	expectedSequence := []string{
		resolutions.EventPreviewed,
		resolutions.EventApproved,
		resolutions.EventApplied,
		resolutions.EventReverted,
	}
	for _, expectedType := range expectedSequence {
		found := false
		for _, actualType := range eventTypes {
			if actualType == expectedType {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("audit trail missing event %q in %v", expectedType, eventTypes)
		}
	}
}

func TestAPI_CreateResolution_Proposal(t *testing.T) {
	content := "<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, _, handler, _ := setupTestServerWithConflict(t, "calc.js", content)

	// POST /api/resolutions to propose a resolution
	recCreate := doPostJSON(t, handler, "/api/resolutions", map[string]any{
		"repositoryRoot": repo,
		"file":           "calc.js",
		"collisionKey":   "col-1",
		"revision":       1,
		"regionId":       "0",
		"replacement":    "fn_proposed();\n",
	})
	if recCreate.Code != http.StatusCreated {
		t.Fatalf("expected 201 Created, got %d: %s", recCreate.Code, recCreate.Body.String())
	}
	var createResp struct {
		Success bool                   `json:"success"`
		Data    resolutions.Resolution `json:"data"`
	}
	if err := json.NewDecoder(recCreate.Body).Decode(&createResp); err != nil {
		t.Fatalf("failed to decode response: %v", err)
	}
	if createResp.Data.ID == "" {
		t.Fatalf("expected resolution ID, got empty")
	}
	if createResp.Data.Status != resolutions.StatusProposed {
		t.Errorf("status = %q, want proposed", createResp.Data.Status)
	}

	// Verify GET /api/resolutions/{id} retrieves the created proposal
	recGet := doGet(t, handler, "/api/resolutions/"+createResp.Data.ID)
	if recGet.Code != http.StatusOK {
		t.Fatalf("get resolution failed: %d", recGet.Code)
	}

	// Verify preview works on the proposed resolution
	recPrev := doPostJSON(t, handler, "/api/resolutions/"+createResp.Data.ID+"/preview", map[string]any{
		"resolutionId":       createResp.Data.ID,
		"repositoryRoot":     repo,
		"file":               "calc.js",
		"suggestionRevision": 1,
	})
	if recPrev.Code != http.StatusOK {
		t.Fatalf("preview failed on proposed resolution: %d: %s", recPrev.Code, recPrev.Body.String())
	}
}

func TestAPI_PreviewEditResetsApproval(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n// bottom\n"
	repo, run, handler, _ := setupTestServerWithConflict(t, "file.js", content)

	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_original();",
		Status:         resolutions.StatusProposed,
		ApprovalStatus: resolutions.ApprovalNone,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	// 1. Approve original replacement.
	recApprove := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/approve", map[string]any{
		"resolutionId":       res.ID,
		"repositoryRoot":     repo,
		"file":               "file.js",
		"suggestionRevision": 1,
	})
	if recApprove.Code != http.StatusOK {
		t.Fatalf("approve failed: %d: %s", recApprove.Code, recApprove.Body.String())
	}
	var appResp struct {
		Success bool                   `json:"success"`
		Data    resolutions.Resolution `json:"data"`
	}
	if err := json.NewDecoder(recApprove.Body).Decode(&appResp); err != nil {
		t.Fatalf("decode approve response: %v", err)
	}
	if appResp.Data.ApprovalStatus != resolutions.ApprovalApproved || appResp.Data.ApprovedAt.IsZero() {
		t.Fatalf("expected approved status and non-zero approvedAt, got %q / %v", appResp.Data.ApprovalStatus, appResp.Data.ApprovedAt)
	}

	// 2. Preview with the same replacement preserves approval.
	recSame := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/preview", map[string]any{
		"resolutionId":       res.ID,
		"repositoryRoot":     repo,
		"file":               "file.js",
		"suggestionRevision": 1,
		"replacement":        "fn_original();",
	})
	if recSame.Code != http.StatusOK {
		t.Fatalf("preview (same replacement) failed: %d: %s", recSame.Code, recSame.Body.String())
	}
	var sameResp struct {
		Success bool                   `json:"success"`
		Data    resolutions.Resolution `json:"data"`
	}
	if err := json.NewDecoder(recSame.Body).Decode(&sameResp); err != nil {
		t.Fatalf("decode same preview response: %v", err)
	}
	if sameResp.Data.ApprovalStatus != resolutions.ApprovalApproved || sameResp.Data.ApprovedAt.IsZero() {
		t.Fatalf("expected preview with unchanged replacement to preserve approval, got %q / %v", sameResp.Data.ApprovalStatus, sameResp.Data.ApprovedAt)
	}

	// 3. Preview with an edited replacement resets approval.
	recEdit := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/preview", map[string]any{
		"resolutionId":       res.ID,
		"repositoryRoot":     repo,
		"file":               "file.js",
		"suggestionRevision": 1,
		"replacement":        "fn_edited();",
	})
	if recEdit.Code != http.StatusOK {
		t.Fatalf("preview (edited replacement) failed: %d: %s", recEdit.Code, recEdit.Body.String())
	}
	var editResp struct {
		Success bool                   `json:"success"`
		Data    resolutions.Resolution `json:"data"`
	}
	if err := json.NewDecoder(recEdit.Body).Decode(&editResp); err != nil {
		t.Fatalf("decode edited preview response: %v", err)
	}
	if editResp.Data.Status != resolutions.StatusPreviewed {
		t.Errorf("expected status previewed, got %s", editResp.Data.Status)
	}
	if editResp.Data.ApprovalStatus != resolutions.ApprovalNone {
		t.Errorf("expected approvalStatus none after edit preview, got %q", editResp.Data.ApprovalStatus)
	}
	if !editResp.Data.ApprovedAt.IsZero() {
		t.Errorf("expected approvedAt to be cleared after edit preview, got %v", editResp.Data.ApprovedAt)
	}
	if editResp.Data.Replacement != "fn_edited();" {
		t.Errorf("expected replacement fn_edited();, got %q", editResp.Data.Replacement)
	}

	// 4. Apply must be rejected with NOT_APPROVED.
	recApply := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/apply", map[string]any{
		"resolutionId":       res.ID,
		"repositoryRoot":     repo,
		"file":               "file.js",
		"suggestionRevision": 1,
	})
	if recApply.Code != http.StatusForbidden {
		t.Fatalf("expected 403 Forbidden after edit preview invalidated approval, got %d: %s", recApply.Code, recApply.Body.String())
	}
	code, _ := parseErrorResponse(t, recApply)
	if code != string(resolutions.CodeNotApproved) {
		t.Errorf("expected NOT_APPROVED, got %s", code)
	}
}

func TestAPI_RevertedCannotBePreviewedOrApplied(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n// bottom\n"
	repo, run, handler, analysis := setupTestServerWithConflict(t, "file.js", content)

	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-rev",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Base:           analysis.ConflictRegions[0].Base,
		Ours:           analysis.ConflictRegions[0].Ours,
		Theirs:         analysis.ConflictRegions[0].Theirs,
		Replacement:    "fn_merged();",
		Status:         resolutions.StatusProposed,
		ApprovalStatus: resolutions.ApprovalNone,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	body := map[string]any{
		"resolutionId":       res.ID,
		"repositoryRoot":     repo,
		"file":               "file.js",
		"suggestionRevision": 1,
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/preview", body); rec.Code != http.StatusOK {
		t.Fatalf("preview failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/approve", body); rec.Code != http.StatusOK {
		t.Fatalf("approve failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/apply", body); rec.Code != http.StatusOK {
		t.Fatalf("apply failed: %d %s", rec.Code, rec.Body.String())
	}
	recRev := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/revert", body)
	if recRev.Code != http.StatusOK {
		t.Fatalf("revert failed: %d %s", recRev.Code, recRev.Body.String())
	}
	var revResp struct {
		Success            bool                   `json:"success"`
		Data               resolutions.Resolution `json:"data"`
		AnalysisReanchored bool                   `json:"analysisReanchored"`
	}
	if err := json.NewDecoder(recRev.Body).Decode(&revResp); err != nil {
		t.Fatalf("decode revert response: %v", err)
	}
	if !revResp.AnalysisReanchored {
		t.Fatalf("expected analysisReanchored=true after revert")
	}
	if revResp.Data.ApprovalStatus != resolutions.ApprovalExpired {
		t.Errorf("expected expired approval after revert, got %q", revResp.Data.ApprovalStatus)
	}

	// Simulate a legacy reverted record that still carries ApprovalApproved.
	legacy, _ := run.GetResolution(res.ID)
	legacy.ApprovalStatus = resolutions.ApprovalApproved
	run.SaveResolution(legacy)

	for _, action := range []string{"preview", "approve", "apply"} {
		rec := doPostJSON(t, handler, "/api/resolutions/"+res.ID+"/"+action, body)
		if rec.Code != http.StatusConflict {
			t.Fatalf("expected 409 Conflict for %s on reverted record, got %d: %s", action, rec.Code, rec.Body.String())
		}
		code, _ := parseErrorResponse(t, rec)
		if code != string(resolutions.CodeAlreadyApplied) {
			t.Errorf("expected ALREADY_APPLIED for %s on reverted record, got %s", action, code)
		}
	}

	stillReverted, _ := run.GetResolution(res.ID)
	if stillReverted.Status != resolutions.StatusReverted {
		t.Errorf("reverted status mutated to %q", stillReverted.Status)
	}
	disk, _ := os.ReadFile(filepath.Join(repo, "file.js"))
	if string(disk) != content {
		t.Errorf("disk file was modified after rejected reverted mutations")
	}
}

func TestAPI_FullCycle_RealSample2(t *testing.T) {
	realPath := filepath.Join("..", "..", "..", "conflicts", "sample2.py")
	rawBytes, err := os.ReadFile(realPath)
	if err != nil {
		t.Fatalf("read real sample2.py: %v", err)
	}
	origContent := string(rawBytes)
	origHash := fileutil.HashContent(rawBytes)

	repo, run, handler, analysis := setupTestServerWithConflict(t, "conflicts/sample2.py", origContent)
	if len(analysis.ConflictRegions) != 8 {
		t.Fatalf("expected 8 conflict regions in sample2.py, got %d", len(analysis.ConflictRegions))
	}

	reg3 := analysis.ConflictRegions[3]
	reg4 := analysis.ConflictRegions[4]
	replacement3 := reg3.Ours + "\n" + reg3.Theirs
	if strings.Contains(origContent, "\r\n") && !strings.HasSuffix(replacement3, "\r") {
		replacement3 = strings.ReplaceAll(replacement3, "\n", "\r\n")
	}
	collisionKey3 := "conflicts/sample2.py||Region|region_3|346-364"
	sugID3 := fmt.Sprintf("%s|conflicts/sample2.py|%s", repo, collisionKey3)

	res3 := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   sugID3,
		RunID:          run.ID,
		Repository:     repo,
		File:           "conflicts/sample2.py",
		CollisionKey:   collisionKey3,
		Revision:       1,
		RegionID:       "3",
		StartLine:      reg3.StartLine,
		EndLine:        reg3.EndLine,
		ContentHash:    origHash,
		Base:           reg3.Base,
		Ours:           reg3.Ours,
		Theirs:         reg3.Theirs,
		Replacement:    replacement3,
		Status:         resolutions.StatusProposed,
		ApprovalStatus: resolutions.ApprovalNone,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res3)
	run.SaveSuggestion(repo, runstate.Suggestion{
		ID:           sugID3,
		File:         "conflicts/sample2.py",
		Repository:   repo,
		CollisionKey: collisionKey3,
		Revision:     1,
		RegionID:     "3",
		ResolutionID: res3.ID,
		Status:       runstate.StatusComplete,
	})

	// Seed sibling region 4 with an existing approval and custom edit.
	res4 := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-4",
		RunID:          run.ID,
		Repository:     repo,
		File:           "conflicts/sample2.py",
		CollisionKey:   "conflicts/sample2.py||Region|region_4|383-399",
		Revision:       1,
		RegionID:       "4",
		StartLine:      reg4.StartLine,
		EndLine:        reg4.EndLine,
		ContentHash:    origHash,
		Base:           reg4.Base,
		Ours:           reg4.Ours,
		Theirs:         reg4.Theirs,
		Replacement:    "    def apply_b2b_terms(self, order):\n        return True  # edited sibling\n",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		ApprovedAt:     time.Now().UTC(),
		CreatedAt:      time.Now().UTC().Add(time.Millisecond),
	}
	run.SaveResolution(res4)

	body := func(id string) map[string]any {
		return map[string]any{
			"resolutionId":       id,
			"repositoryRoot":     repo,
			"file":               "conflicts/sample2.py",
			"suggestionRevision": 1,
		}
	}

	// 1. Preview -> Approve -> Apply region 3.
	if rec := doPostJSON(t, handler, "/api/resolutions/"+res3.ID+"/preview", body(res3.ID)); rec.Code != http.StatusOK {
		t.Fatalf("initial preview failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+res3.ID+"/approve", body(res3.ID)); rec.Code != http.StatusOK {
		t.Fatalf("initial approve failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+res3.ID+"/apply", body(res3.ID)); rec.Code != http.StatusOK {
		t.Fatalf("initial apply failed: %d %s", rec.Code, rec.Body.String())
	}
	afterApply1, _ := os.ReadFile(filepath.Join(repo, "conflicts/sample2.py"))
	if fileutil.HashContent(afterApply1) == origHash {
		t.Fatal("expected sample2.py hash to change after apply")
	}

	// 2. Revert region 3 and confirm full restoration + analysis re-anchor + sibling preserved.
	recRev := doPostJSON(t, handler, "/api/resolutions/"+res3.ID+"/revert", body(res3.ID))
	if recRev.Code != http.StatusOK {
		t.Fatalf("revert failed: %d %s", recRev.Code, recRev.Body.String())
	}
	var revResp struct {
		Success            bool                   `json:"success"`
		Data               resolutions.Resolution `json:"data"`
		AnalysisReanchored bool                   `json:"analysisReanchored"`
	}
	if err := json.NewDecoder(recRev.Body).Decode(&revResp); err != nil {
		t.Fatalf("decode revert: %v", err)
	}
	if !revResp.AnalysisReanchored {
		t.Fatal("expected sample2.py analysis to re-anchor cleanly on revert")
	}
	restored, _ := os.ReadFile(filepath.Join(repo, "conflicts/sample2.py"))
	if fileutil.HashContent(restored) != origHash {
		t.Fatalf("restored sample2.py hash mismatch")
	}
	reanchoredAnalysis, _ := run.GetAnalysis(repo, "conflicts/sample2.py")
	if len(reanchoredAnalysis.ConflictRegions) != 8 || reanchoredAnalysis.ContentHash != origHash {
		t.Fatalf("expected 8 regions and original hash after revert, got %d / %s", len(reanchoredAnalysis.ConflictRegions), reanchoredAnalysis.ContentHash)
	}
	siblingAfterRevert, _ := run.GetResolution(res4.ID)
	if siblingAfterRevert.RegionID != "4" ||
		siblingAfterRevert.ApprovalStatus != resolutions.ApprovalApproved ||
		!strings.Contains(siblingAfterRevert.Replacement, "edited sibling") {
		t.Fatalf("sibling approval/edit lost after revert: %+v", siblingAfterRevert)
	}

	// 3. Reverted record cannot be previewed or applied.
	if rec := doPostJSON(t, handler, "/api/resolutions/"+res3.ID+"/preview", body(res3.ID)); rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 previewing reverted record, got %d", rec.Code)
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+res3.ID+"/apply", body(res3.ID)); rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 applying reverted record, got %d", rec.Code)
	}

	// 4. Resolve again creates a brand-new unapproved proposal starting at Preview.
	recFresh := doPostJSON(t, handler, "/api/resolutions", map[string]any{
		"suggestionId":   sugID3,
		"repositoryRoot": repo,
		"file":           "conflicts/sample2.py",
		"collisionKey":   collisionKey3,
		"revision":       1,
		"regionId":       revResp.Data.RegionID,
		"replacement":    replacement3,
	})
	if recFresh.Code != http.StatusCreated {
		t.Fatalf("resolve again failed: %d %s", recFresh.Code, recFresh.Body.String())
	}
	var freshResp struct {
		Success bool                   `json:"success"`
		Data    resolutions.Resolution `json:"data"`
	}
	if err := json.NewDecoder(recFresh.Body).Decode(&freshResp); err != nil {
		t.Fatalf("decode fresh proposal: %v", err)
	}
	fresh := freshResp.Data
	if fresh.ID == res3.ID {
		t.Fatal("expected new resolution ID on resolve again")
	}
	if fresh.Status != resolutions.StatusProposed || fresh.ApprovalStatus != resolutions.ApprovalNone || !fresh.ApprovedAt.IsZero() {
		t.Fatalf("expected fresh unapproved proposal, got status=%s approval=%s approvedAt=%v", fresh.Status, fresh.ApprovalStatus, fresh.ApprovedAt)
	}
	if sug, ok := run.FindSuggestion(repo, "conflicts/sample2.py", collisionKey3); !ok || sug.ResolutionID != fresh.ID {
		t.Fatalf("expected stored suggestion to link to fresh resolution %s, got %+v", fresh.ID, sug)
	}

	// 5. Preview -> Approve -> Apply on the fresh proposal.
	if rec := doPostJSON(t, handler, "/api/resolutions/"+fresh.ID+"/apply", body(fresh.ID)); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 applying unapproved fresh proposal, got %d", rec.Code)
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+fresh.ID+"/preview", body(fresh.ID)); rec.Code != http.StatusOK {
		t.Fatalf("fresh preview failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+fresh.ID+"/approve", body(fresh.ID)); rec.Code != http.StatusOK {
		t.Fatalf("fresh approve failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+fresh.ID+"/apply", body(fresh.ID)); rec.Code != http.StatusOK {
		t.Fatalf("fresh apply failed: %d %s", rec.Code, rec.Body.String())
	}

	afterApply2, _ := os.ReadFile(filepath.Join(repo, "conflicts/sample2.py"))
	if string(afterApply2) != string(afterApply1) {
		t.Fatalf("second apply produced different file contents than first apply")
	}
	siblingFinal, _ := run.GetResolution(res4.ID)
	if siblingFinal.RegionID != "3" || siblingFinal.ApprovalStatus != resolutions.ApprovalApproved {
		t.Fatalf("sibling lost after second apply: region=%s approval=%s", siblingFinal.RegionID, siblingFinal.ApprovalStatus)
	}
}

func TestAPI_ManualResolution_FullFlowAndGuards(t *testing.T) {
	// 1. Standard two-sided conflict: manual create -> preview -> approve -> apply -> revert.
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n// bottom\n"
	repo, run, handler, _ := setupTestServerWithConflict(t, "manual.js", content)

	// Unsupported file type stays manual_review.
	txtPath := filepath.Join(repo, "notes.txt")
	if err := os.WriteFile(txtPath, []byte("<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	txtParsed := git.ParseConflictRegions("<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n")
	txtData, _ := os.ReadFile(txtPath)
	run.RegisterAnalysis(repo, promptcontext.FileAnalysis{
		Repository:          repo,
		File:                "notes.txt",
		ContentHash:         fileutil.HashContent(txtData),
		ConflictRegions:     txtParsed.Regions,
		RegionContextHashes: map[string]string{},
	})
	recTxt := doPostJSON(t, handler, "/api/resolutions", map[string]any{
		"repositoryRoot": repo,
		"file":           "notes.txt",
		"regionId":       "0",
		"replacement":    "a",
	})
	if recTxt.Code != http.StatusCreated {
		t.Fatalf("manual create for txt failed: %d %s", recTxt.Code, recTxt.Body.String())
	}
	var txtResp struct {
		Data resolutions.Resolution `json:"data"`
	}
	_ = json.NewDecoder(recTxt.Body).Decode(&txtResp)
	if txtResp.Data.Status != resolutions.StatusManualReview {
		t.Errorf("expected unsupported .txt to stay manual_review, got %s", txtResp.Data.Status)
	}

	// Create manual proposal with revision 3 to confirm revision is inherited (never hardcoded to 1).
	recCreate := doPostJSON(t, handler, "/api/resolutions", map[string]any{
		"repositoryRoot": repo,
		"file":           "manual.js",
		"regionId":       "0",
		"revision":       3,
		"replacement":    "fn_ours();",
	})
	if recCreate.Code != http.StatusCreated {
		t.Fatalf("manual create failed: %d %s", recCreate.Code, recCreate.Body.String())
	}
	var createResp struct {
		Data resolutions.Resolution `json:"data"`
	}
	if err := json.NewDecoder(recCreate.Body).Decode(&createResp); err != nil {
		t.Fatal(err)
	}
	r1 := createResp.Data
	if r1.CollisionKey != "" || r1.ApprovalStatus != resolutions.ApprovalNone || r1.Revision != 3 {
		t.Fatalf("unexpected manual resolution: %+v", r1)
	}

	// Empty replacement is rejected when both conflict sides are non-empty.
	emptyStr := ""
	recEmptyReject := doPostJSON(t, handler, "/api/resolutions/"+r1.ID+"/preview", map[string]any{
		"resolutionId":       r1.ID,
		"repositoryRoot":     repo,
		"file":               "manual.js",
		"suggestionRevision": 3,
		"replacement":        emptyStr,
	})
	if recEmptyReject.Code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 rejecting empty replacement on two-sided conflict, got %d: %s", recEmptyReject.Code, recEmptyReject.Body.String())
	}

	body := func(id string, rev int) map[string]any {
		return map[string]any{
			"resolutionId":       id,
			"repositoryRoot":     repo,
			"file":               "manual.js",
			"suggestionRevision": rev,
		}
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+r1.ID+"/preview", body(r1.ID, 3)); rec.Code != http.StatusOK {
		t.Fatalf("manual preview failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+r1.ID+"/approve", body(r1.ID, 3)); rec.Code != http.StatusOK {
		t.Fatalf("manual approve failed: %d %s", rec.Code, rec.Body.String())
	}

	// Returning an existing approved record with DIFFERENT code must reset approval.
	recDiff := doPostJSON(t, handler, "/api/resolutions", map[string]any{
		"repositoryRoot": repo,
		"file":           "manual.js",
		"regionId":       "0",
		"replacement":    "fn_theirs();",
	})
	if recDiff.Code != http.StatusOK {
		t.Fatalf("manual update failed: %d %s", recDiff.Code, recDiff.Body.String())
	}
	var diffResp struct {
		Data resolutions.Resolution `json:"data"`
	}
	_ = json.NewDecoder(recDiff.Body).Decode(&diffResp)
	if diffResp.Data.ID != r1.ID {
		t.Fatalf("expected same active manual resolution ID, got %s vs %s", diffResp.Data.ID, r1.ID)
	}
	if diffResp.Data.ApprovalStatus != resolutions.ApprovalNone || !diffResp.Data.ApprovedAt.IsZero() || diffResp.Data.Status != resolutions.StatusProposed {
		t.Fatalf("expected approval cleared for different code, got %+v", diffResp.Data)
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+r1.ID+"/apply", body(r1.ID, 3)); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 applying after replacement change cleared approval, got %d", rec.Code)
	}

	// Re-preview -> approve -> apply -> revert.
	if rec := doPostJSON(t, handler, "/api/resolutions/"+r1.ID+"/preview", body(r1.ID, 3)); rec.Code != http.StatusOK {
		t.Fatalf("re-preview failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+r1.ID+"/approve", body(r1.ID, 3)); rec.Code != http.StatusOK {
		t.Fatalf("re-approve failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+r1.ID+"/apply", body(r1.ID, 3)); rec.Code != http.StatusOK {
		t.Fatalf("apply failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doPostJSON(t, handler, "/api/resolutions/"+r1.ID+"/revert", body(r1.ID, 3)); rec.Code != http.StatusOK {
		t.Fatalf("revert failed: %d %s", rec.Code, rec.Body.String())
	}

	// Creating again without specifying revision inherits revision 3 (not hardcoded 1).
	recAfterRev := doPostJSON(t, handler, "/api/resolutions", map[string]any{
		"repositoryRoot": repo,
		"file":           "manual.js",
		"regionId":       "0",
		"replacement":    "fn_ours();",
	})
	if recAfterRev.Code != http.StatusCreated {
		t.Fatalf("post-revert manual create failed: %d %s", recAfterRev.Code, recAfterRev.Body.String())
	}
	var afterRevResp struct {
		Data resolutions.Resolution `json:"data"`
	}
	_ = json.NewDecoder(recAfterRev.Body).Decode(&afterRevResp)
	if afterRevResp.Data.ID == r1.ID || afterRevResp.Data.Revision != 3 || afterRevResp.Data.ApprovalStatus != resolutions.ApprovalNone {
		t.Fatalf("expected fresh unapproved manual resolution inheriting revision 3, got %+v", afterRevResp.Data)
	}

	// 2. One-sided (add/delete) conflict: explicit empty replacement deletes the code.
	delContent := "// top\n<<<<<<< ours\nfn_deleted();\n=======\n>>>>>>> theirs\n// bottom\n"
	delRepo, _, delHandler, _ := setupTestServerWithConflict(t, "del.js", delContent)
	recDelCreate := doPostJSON(t, delHandler, "/api/resolutions", map[string]any{
		"repositoryRoot": delRepo,
		"file":           "del.js",
		"regionId":       "0",
		"replacement":    "fn_deleted();",
	})
	if recDelCreate.Code != http.StatusCreated {
		t.Fatalf("delete test create failed: %d %s", recDelCreate.Code, recDelCreate.Body.String())
	}
	var delCreateResp struct {
		Data resolutions.Resolution `json:"data"`
	}
	_ = json.NewDecoder(recDelCreate.Body).Decode(&delCreateResp)
	delID := delCreateResp.Data.ID

	recDelPrev := doPostJSON(t, delHandler, "/api/resolutions/"+delID+"/preview", map[string]any{
		"resolutionId":       delID,
		"repositoryRoot":     delRepo,
		"file":               "del.js",
		"suggestionRevision": 1,
		"replacement":        "",
	})
	if recDelPrev.Code != http.StatusOK {
		t.Fatalf("empty preview on one-sided conflict failed: %d %s", recDelPrev.Code, recDelPrev.Body.String())
	}
	if rec := doPostJSON(t, delHandler, "/api/resolutions/"+delID+"/approve", map[string]any{
		"resolutionId":       delID,
		"repositoryRoot":     delRepo,
		"file":               "del.js",
		"suggestionRevision": 1,
	}); rec.Code != http.StatusOK {
		t.Fatalf("delete approve failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doPostJSON(t, delHandler, "/api/resolutions/"+delID+"/apply", map[string]any{
		"resolutionId":       delID,
		"repositoryRoot":     delRepo,
		"file":               "del.js",
		"suggestionRevision": 1,
	}); rec.Code != http.StatusOK {
		t.Fatalf("delete apply failed: %d %s", rec.Code, rec.Body.String())
	}
	delDisk, _ := os.ReadFile(filepath.Join(delRepo, "del.js"))
	if strings.Contains(string(delDisk), "fn_deleted();") || strings.Contains(string(delDisk), "<<<<<<<") {
		t.Fatalf("expected fn_deleted() removed, got:\n%s", string(delDisk))
	}
}

func TestPreviewApproveApplyRevert_PreservesLineEndingsOnEditedResult(t *testing.T) {
	cases := []struct {
		name           string
		original       string
		initialCode    string
		editedCode     string
		wantProposed   string
		wantDiffSubstr string
	}{
		{
			name: "CRLF file edited via LF textarea",
			original: "// top\r\n" +
				"<<<<<<< HEAD\r\n" +
				"function calc() {\r\n" +
				"  return 1;\r\n" +
				"}\r\n" +
				"=======\r\n" +
				"function calc() {\r\n" +
				"  return 2;\r\n" +
				"}\r\n" +
				">>>>>>> feature\r\n" +
				"// end",
			initialCode:    "function calc() {\r\n  return 1;\r\n}",
			editedCode:     "function calc() {\n  return 1 + 2;\n}",
			wantProposed:   "// top\r\nfunction calc() {\r\n  return 1 + 2;\r\n}\r\n// end",
			wantDiffSubstr: "+  return 1 + 2;\r\n",
		},
		{
			name: "LF file edited with CRLF replacement",
			original: "// top\n" +
				"<<<<<<< HEAD\n" +
				"function calc() {\n" +
				"  return 1;\n" +
				"}\n" +
				"=======\n" +
				"function calc() {\n" +
				"  return 2;\n" +
				"}\n" +
				">>>>>>> feature\n" +
				"// end\n",
			initialCode:    "function calc() {\n  return 1;\n}",
			editedCode:     "function calc() {\r\n  return 1 + 2;\r\n}",
			wantProposed:   "// top\nfunction calc() {\n  return 1 + 2;\n}\n// end\n",
			wantDiffSubstr: "+  return 1 + 2;\n",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			origBytes := []byte(tc.original)
			repo, _, handler, _ := setupTestServerWithConflict(t, "eol.js", tc.original)

			recCreate := doPostJSON(t, handler, "/api/resolutions", map[string]any{
				"repositoryRoot": repo,
				"file":           "eol.js",
				"regionId":       "0",
				"replacement":    tc.initialCode,
			})
			if recCreate.Code != http.StatusCreated {
				t.Fatalf("create failed: %d %s", recCreate.Code, recCreate.Body.String())
			}
			var createResp struct {
				Data resolutions.Resolution `json:"data"`
			}
			if err := json.NewDecoder(recCreate.Body).Decode(&createResp); err != nil {
				t.Fatal(err)
			}
			resID := createResp.Data.ID

			// Preview edited replacement.
			recPrev := doPostJSON(t, handler, "/api/resolutions/"+resID+"/preview", map[string]any{
				"resolutionId":       resID,
				"repositoryRoot":     repo,
				"file":               "eol.js",
				"suggestionRevision": 1,
				"replacement":        tc.editedCode,
			})
			if recPrev.Code != http.StatusOK {
				t.Fatalf("preview failed: %d %s", recPrev.Code, recPrev.Body.String())
			}
			var prevResp struct {
				ProposedContent string `json:"proposedContent"`
				UnifiedDiff     string `json:"unifiedDiff"`
			}
			if err := json.NewDecoder(recPrev.Body).Decode(&prevResp); err != nil {
				t.Fatal(err)
			}
			if prevResp.ProposedContent != tc.wantProposed {
				t.Fatalf("preview proposedContent mismatch:\ngot:  %q\nwant: %q", prevResp.ProposedContent, tc.wantProposed)
			}
			if !strings.Contains(prevResp.UnifiedDiff, tc.wantDiffSubstr) {
				t.Fatalf("preview diff missing %q:\n%q", tc.wantDiffSubstr, prevResp.UnifiedDiff)
			}

			// Approve and apply.
			if rec := doPostJSON(t, handler, "/api/resolutions/"+resID+"/approve", map[string]any{
				"resolutionId":       resID,
				"repositoryRoot":     repo,
				"file":               "eol.js",
				"suggestionRevision": 1,
			}); rec.Code != http.StatusOK {
				t.Fatalf("approve failed: %d %s", rec.Code, rec.Body.String())
			}
			recApply := doPostJSON(t, handler, "/api/resolutions/"+resID+"/apply", map[string]any{
				"resolutionId":       resID,
				"repositoryRoot":     repo,
				"file":               "eol.js",
				"suggestionRevision": 1,
			})
			if recApply.Code != http.StatusOK {
				t.Fatalf("apply failed: %d %s", recApply.Code, recApply.Body.String())
			}
			var applyResp struct {
				PostApplyHash string `json:"postApplyHash"`
			}
			if err := json.NewDecoder(recApply.Body).Decode(&applyResp); err != nil {
				t.Fatal(err)
			}

			diskPath := filepath.Join(repo, "eol.js")
			appliedBytes, err := os.ReadFile(diskPath)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(appliedBytes, []byte(tc.wantProposed)) {
				t.Fatalf("applied bytes mismatch:\ngot:  %q\nwant: %q", string(appliedBytes), tc.wantProposed)
			}

			// Revert restores exact original bytes.
			if rec := doPostJSON(t, handler, "/api/resolutions/"+resID+"/revert", map[string]any{
				"resolutionId":   resID,
				"repositoryRoot": repo,
				"file":           "eol.js",
				"postApplyHash":  applyResp.PostApplyHash,
			}); rec.Code != http.StatusOK {
				t.Fatalf("revert failed: %d %s", rec.Code, rec.Body.String())
			}
			restoredBytes, err := os.ReadFile(diskPath)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(restoredBytes, origBytes) {
				t.Fatalf("restored bytes mismatch:\ngot:  %q\nwant: %q", string(restoredBytes), string(origBytes))
			}
		})
	}
}

