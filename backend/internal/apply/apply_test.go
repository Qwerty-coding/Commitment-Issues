package apply

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	promptcontext "CommitIssues/internal/context"
	"CommitIssues/internal/fileutil"
	git "CommitIssues/internal/git"
	"CommitIssues/internal/resolutions"
	"CommitIssues/internal/runstate"
	"CommitIssues/internal/safeguard"
	"CommitIssues/internal/validation"
)

func createTestRepoWithConflict(t *testing.T, filename, content string) (string, promptcontext.FileAnalysis) {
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
	return repo, analysis
}

func TestApply_RejectedBeforeApproval(t *testing.T) {
	content := "<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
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
		ApprovalStatus: resolutions.ApprovalNone, // Not approved!
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	req := ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}

	_, err := Apply(context.Background(), run, analysis, req, nil)
	if err == nil {
		t.Fatal("expected apply to fail when not approved")
	}
	se, ok := err.(*safeguard.SafeError)
	if !ok || se.Code != resolutions.CodeNotApproved {
		t.Errorf("expected NOT_APPROVED code, got %v", err)
	}
}

func TestApply_ApprovalInvalidatedAfterRegeneration(t *testing.T) {
	content := "<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	// Caller specifies regenerated revision 2 while resolution was for revision 1
	req := ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 2, // Mismatched revision!
	}

	_, err := Apply(context.Background(), run, analysis, req, nil)
	if err == nil {
		t.Fatal("expected apply to fail on mismatched revision")
	}
	se, ok := err.(*safeguard.SafeError)
	if !ok || se.Code != resolutions.CodeApprovalExpired {
		t.Errorf("expected APPROVAL_EXPIRED, got %v", err)
	}
}

func TestApply_SuccessfulAtomicApply(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n// bottom\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	req := ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}

	result, err := Apply(context.Background(), run, analysis, req, nil)
	if err != nil {
		t.Fatalf("Apply failed: %v", err)
	}

	if result.Resolution.Status != resolutions.StatusApplied {
		t.Errorf("expected StatusApplied, got %s", result.Resolution.Status)
	}

	// Verify file content on disk
	diskBytes, err := os.ReadFile(filepath.Join(repo, "file.js"))
	if err != nil {
		t.Fatal(err)
	}
	diskContent := string(diskBytes)
	if !strings.Contains(diskContent, "fn_resolved();") {
		t.Errorf("file missing resolved code: %s", diskContent)
	}
	if strings.Contains(diskContent, "<<<<<<<") {
		t.Errorf("file still contains conflict markers: %s", diskContent)
	}

	// Verify resulting post-apply hash matches actual file hash
	actualHash := fileutil.HashContent(diskBytes)
	if result.PostApplyHash != actualHash {
		t.Errorf("PostApplyHash %s != actualHash %s", result.PostApplyHash, actualHash)
	}

	// Verify audit events
	events := run.ResolutionEvents(res.ID)
	if len(events) < 2 {
		t.Errorf("expected at least 2 events (apply_started, applied), got %d", len(events))
	}
	if events[0].Type != resolutions.EventApplyStarted || events[len(events)-1].Type != resolutions.EventApplied {
		t.Errorf("unexpected event sequence: %+v", events)
	}
}

func TestApply_FailedApplyLeavesOriginalFileIntact(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "   \t  ", // Invalid replacement!
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	req := ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}

	_, err := Apply(context.Background(), run, analysis, req, nil)
	if err == nil {
		t.Fatal("expected apply to fail on invalid replacement")
	}

	// Original file must be completely intact!
	diskBytes, _ := os.ReadFile(filepath.Join(repo, "file.js"))
	if string(diskBytes) != content {
		t.Errorf("original file was corrupted: got %s, want %s", string(diskBytes), content)
	}
}

func TestApply_DuplicateApplyProtection(t *testing.T) {
	content := "<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	req := ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}

	// First apply succeeds
	_, err := Apply(context.Background(), run, analysis, req, nil)
	if err != nil {
		t.Fatalf("first apply failed: %v", err)
	}

	// Second apply must be rejected with ALREADY_APPLIED
	_, err = Apply(context.Background(), run, analysis, req, nil)
	if err == nil {
		t.Fatal("second apply should be rejected")
	}
	se, ok := err.(*safeguard.SafeError)
	if !ok || se.Code != resolutions.CodeAlreadyApplied {
		t.Errorf("expected ALREADY_APPLIED, got %v", err)
	}
}

func TestApply_ConcurrentApplyProtection(t *testing.T) {
	content := "<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	req := ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}

	var wg sync.WaitGroup
	results := make([]error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			_, results[idx] = Apply(context.Background(), run, analysis, req, nil)
		}(i)
	}
	wg.Wait()

	// Exactly one must succeed, the other must fail with APPLY_IN_PROGRESS or ALREADY_APPLIED
	successCount := 0
	for _, rErr := range results {
		if rErr == nil {
			successCount++
		} else {
			se, ok := rErr.(*safeguard.SafeError)
			if !ok || (se.Code != resolutions.CodeApplyInProgress && se.Code != resolutions.CodeAlreadyApplied) {
				t.Errorf("unexpected concurrent error: %v", rErr)
			}
		}
	}
	if successCount != 1 {
		t.Errorf("expected exactly 1 success, got %d", successCount)
	}
}

func TestApply_DoesNotAffectOtherSuggestionsInSameFile(t *testing.T) {
	content := "// top\n" +
		"<<<<<<< ours\nfn0_ours();\n=======\nfn0_theirs();\n>>>>>>> theirs\n" +
		"// middle\n" +
		"<<<<<<< ours\nfn1_ours();\n=======\nfn1_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "multi.js", content)

	run := runstate.NewRun()
	res0 := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-0",
		RunID:          run.ID,
		Repository:     repo,
		File:           "multi.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn0_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	res1 := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "multi.js",
		Revision:       1,
		RegionID:       "1",
		Replacement:    "fn1_resolved();",
		Status:         resolutions.StatusProposed,
		ApprovalStatus: resolutions.ApprovalNone,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res0)
	run.SaveResolution(res1)

	// Apply only res0
	req0 := ApplyRequest{
		ResolutionID:       res0.ID,
		RepositoryRoot:     repo,
		File:               "multi.js",
		SuggestionRevision: 1,
	}
	_, err := Apply(context.Background(), run, analysis, req0, nil)
	if err != nil {
		t.Fatalf("apply res0 failed: %v", err)
	}

	// Verify res1 remains completely untouched in runstate!
	storedRes1, _ := run.GetResolution(res1.ID)
	if storedRes1.Status != resolutions.StatusProposed || storedRes1.ApprovalStatus != resolutions.ApprovalNone {
		t.Errorf("res1 was mutated: status=%s, approval=%s", storedRes1.Status, storedRes1.ApprovalStatus)
	}

	// Verify region 1 markers remain on disk!
	diskBytes, _ := os.ReadFile(filepath.Join(repo, "multi.js"))
	diskContent := string(diskBytes)
	if !strings.Contains(diskContent, "fn0_resolved();") {
		t.Errorf("region 0 was not resolved")
	}
	if !strings.Contains(diskContent, "fn1_ours();") || !strings.Contains(diskContent, "fn1_theirs();") {
		t.Errorf("region 1 conflict was unexpectedly modified: %s", diskContent)
	}
}

func TestRollback_SuccessfulRollback(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	// 1. Apply
	applyRes, err := Apply(context.Background(), run, analysis, ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}, nil)
	if err != nil {
		t.Fatalf("apply failed: %v", err)
	}

	// 2. Rollback
	rollbackReq := RollbackRequest{
		ResolutionID:    res.ID,
		RepositoryRoot:  repo,
		File:            "file.js",
		PostApplyHash:   applyRes.PostApplyHash,
	}
	rolledBackRes, err := Rollback(context.Background(), run, rollbackReq)
	if err != nil {
		t.Fatalf("rollback failed: %v", err)
	}

	if rolledBackRes.Status != resolutions.StatusReverted {
		t.Errorf("expected StatusReverted, got %s", rolledBackRes.Status)
	}

	// Verify disk file is restored to exact pre-apply content!
	diskBytes, _ := os.ReadFile(filepath.Join(repo, "file.js"))
	if string(diskBytes) != content {
		t.Errorf("disk content mismatch:\ngot: %s\nwant: %s", string(diskBytes), content)
	}

	// Verify audit events preserve all history
	events := run.ResolutionEvents(res.ID)
	hasReverted := false
	for _, ev := range events {
		if ev.Type == resolutions.EventReverted {
			hasReverted = true
			break
		}
	}
	if !hasReverted {
		t.Errorf("missing reverted event in audit: %+v", events)
	}
}

func TestRollback_RejectedAfterUnrelatedEdit(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	// Apply
	applyRes, err := Apply(context.Background(), run, analysis, ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}, nil)
	if err != nil {
		t.Fatalf("apply failed: %v", err)
	}

	// User makes an unrelated edit to the file after apply!
	diskPath := filepath.Join(repo, "file.js")
	appliedData, _ := os.ReadFile(diskPath)
	_ = os.WriteFile(diskPath, []byte(string(appliedData)+"\n// user edit"), 0o644)

	// Rollback must refuse to overwrite unrelated edit!
	rollbackReq := RollbackRequest{
		ResolutionID:   res.ID,
		RepositoryRoot: repo,
		File:           "file.js",
		PostApplyHash:  applyRes.PostApplyHash,
	}
	_, err = Rollback(context.Background(), run, rollbackReq)
	if err == nil {
		t.Fatal("expected rollback to be rejected after unrelated edit")
	}
	se, ok := err.(*safeguard.SafeError)
	if !ok || se.Code != resolutions.CodeRollbackFailure {
		t.Errorf("expected ROLLBACK_FAILURE, got %v", err)
	}
}

func TestRollback_UsesStoredServerSideSnapshot(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n// bottom\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	// Apply
	applyRes, err := Apply(context.Background(), run, analysis, ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}, nil)
	if err != nil {
		t.Fatalf("apply failed: %v", err)
	}

	// Verify server stored snapshot and separate hashes
	if applyRes.Resolution.PreApplyContent != content {
		t.Errorf("expected stored PreApplyContent to match original, got %s", applyRes.Resolution.PreApplyContent)
	}
	if applyRes.Resolution.OriginalContentHash == "" {
		t.Error("expected OriginalContentHash to be populated")
	}
	if applyRes.Resolution.PostApplyContentHash == "" {
		t.Error("expected PostApplyContentHash to be populated")
	}

	// Rollback without supplying PreApplyContent or PostApplyHash in request!
	rollbackReq := RollbackRequest{
		ResolutionID:   res.ID,
		RepositoryRoot: repo,
		File:           "file.js",
	}
	rolledBackRes, err := Rollback(context.Background(), run, rollbackReq)
	if err != nil {
		t.Fatalf("rollback with stored snapshot failed: %v", err)
	}
	if rolledBackRes.Status != resolutions.StatusReverted {
		t.Errorf("expected StatusReverted, got %s", rolledBackRes.Status)
	}

	diskBytes, _ := os.ReadFile(filepath.Join(repo, "file.js"))
	if string(diskBytes) != content {
		t.Errorf("restored file mismatch: got %s, want %s", string(diskBytes), content)
	}
}

func TestRollback_SequentialChanges(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn0_ours();\n=======\nfn0_theirs();\n>>>>>>> theirs\n// middle\n<<<<<<< ours\nfn1_ours();\n=======\nfn1_theirs();\n>>>>>>> theirs\n// bottom\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res0 := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-0",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn0_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	res1 := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "1",
		Replacement:    "fn1_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res0)
	run.SaveResolution(res1)

	// Apply res0
	_, err := Apply(context.Background(), run, analysis, ApplyRequest{
		ResolutionID:       res0.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}, nil)
	if err != nil {
		t.Fatalf("apply res0 failed: %v", err)
	}

	// Update analysis and res1 for sequential application
	currentData, _ := os.ReadFile(filepath.Join(repo, "file.js"))
	parsed := git.ParseConflictRegions(string(currentData))
	analysis1 := promptcontext.FileAnalysis{
		Repository:          repo,
		File:                "file.js",
		ContentHash:         fileutil.HashContent(currentData),
		ConflictRegions:     parsed.Regions,
		RegionContextHashes: make(map[string]string),
	}
	res1.RegionID = "0"
	res1.ContentHash = analysis1.ContentHash
	run.SaveResolution(res1)
	// Apply res1
	_, err = Apply(context.Background(), run, analysis1, ApplyRequest{
		ResolutionID:       res1.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}, nil)
	if err != nil {
		t.Fatalf("apply res1 failed: %v", err)
	}

	// Now attempting to rollback res0 must be REFUSED because file has sequential edits (res1 applied)
	_, err = Rollback(context.Background(), run, RollbackRequest{
		ResolutionID:   res0.ID,
		RepositoryRoot: repo,
		File:           "file.js",
	})
	if err == nil {
		t.Fatal("expected rollback of res0 to fail due to sequential change res1")
	}
	se, ok := err.(*safeguard.SafeError)
	if !ok || se.Code != resolutions.CodeRollbackFailure {
		t.Errorf("expected ROLLBACK_FAILURE, got %v", err)
	}

	// Rollback res1 first (in reverse sequential order) -> succeeds
	_, err = Rollback(context.Background(), run, RollbackRequest{
		ResolutionID:   res1.ID,
		RepositoryRoot: repo,
		File:           "file.js",
	})
	if err != nil {
		t.Fatalf("rollback of res1 failed: %v", err)
	}

	// Now rollback res0 succeeds!
	_, err = Rollback(context.Background(), run, RollbackRequest{
		ResolutionID:   res0.ID,
		RepositoryRoot: repo,
		File:           "file.js",
	})
	if err != nil {
		t.Fatalf("rollback of res0 failed: %v", err)
	}

	diskBytes, _ := os.ReadFile(filepath.Join(repo, "file.js"))
	if string(diskBytes) != content {
		t.Errorf("final disk content mismatch:\ngot: %s\nwant: %s", string(diskBytes), content)
	}
}

func TestApply_ValidationPassed(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	valCfg := &validation.Config{
		AllowList: []string{"go"},
		Command:   []string{"go", "version"},
		RepoRoot:  repo,
	}

	result, err := Apply(context.Background(), run, analysis, ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}, valCfg)
	if err != nil {
		t.Fatalf("apply failed: %v", err)
	}

	if result.Resolution.Status != resolutions.StatusApplied {
		t.Errorf("status = %s, want StatusApplied", result.Resolution.Status)
	}
	if result.Resolution.ValidationStatus != resolutions.ValidationPassed {
		t.Errorf("validationStatus = %s, want ValidationPassed", result.Resolution.ValidationStatus)
	}
	if !strings.Contains(result.Resolution.ValidationOutput, "go version") {
		t.Errorf("validationOutput missing expected text: %s", result.Resolution.ValidationOutput)
	}
	if result.Resolution.ValidationExitCode != 0 {
		t.Errorf("exit code = %d, want 0", result.Resolution.ValidationExitCode)
	}
}

func TestApply_ValidationFailed(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	valCfg := &validation.Config{
		AllowList: []string{"go"},
		Command:   []string{"go", "nonexistentcommandfails"},
		RepoRoot:  repo,
	}

	result, err := Apply(context.Background(), run, analysis, ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}, valCfg)
	if err != nil {
		t.Fatalf("apply should not return Go error when validation command fails: %v", err)
	}

	if result.Resolution.Status != resolutions.StatusValidationFailed {
		t.Errorf("status = %s, want StatusValidationFailed", result.Resolution.Status)
	}
	if result.Resolution.ValidationStatus != resolutions.ValidationFailed {
		t.Errorf("validationStatus = %s, want ValidationFailed", result.Resolution.ValidationStatus)
	}
	if result.Resolution.ValidationExitCode == 0 {
		t.Errorf("exit code should be non-zero, got %d", result.Resolution.ValidationExitCode)
	}

	// Applied patch is preserved on disk
	diskBytes, _ := os.ReadFile(filepath.Join(repo, "file.js"))
	if !strings.Contains(string(diskBytes), "fn_resolved();") {
		t.Errorf("file should retain applied patch: %s", string(diskBytes))
	}
}

func TestApply_ValidationTimeout(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	valCfg := &validation.Config{
		AllowList: []string{"go"},
		Command:   []string{"go", "version"},
		RepoRoot:  repo,
		Timeout:   1 * time.Nanosecond,
	}
	time.Sleep(1 * time.Millisecond)

	result, err := Apply(context.Background(), run, analysis, ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}, valCfg)
	if err != nil {
		t.Fatalf("apply failed: %v", err)
	}
	if result.Resolution.ValidationStatus != resolutions.ValidationTimedOut &&
		result.Resolution.ValidationStatus != resolutions.ValidationCancelled {
		t.Errorf("expected timed_out or cancelled, got %s", result.Resolution.ValidationStatus)
	}
	if result.Resolution.Status != resolutions.StatusValidationFailed {
		t.Errorf("expected StatusValidationFailed, got %s", result.Resolution.Status)
	}
}

func TestApply_ValidationCancelled(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	valCfg := &validation.Config{
		AllowList: []string{"go"},
		Command:   []string{"go", "version"},
		RepoRoot:  repo,
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel() // pre-cancelled

	result, _ := Apply(ctx, run, analysis, ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}, valCfg)

	if result.Resolution.ValidationStatus != resolutions.ValidationCancelled {
		t.Errorf("expected ValidationCancelled, got %s", result.Resolution.ValidationStatus)
	}
}

func TestApply_ValidationDisallowed(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	valCfg := &validation.Config{
		AllowList: []string{"go"},
		Command:   []string{"rm", "-rf", "/"},
		RepoRoot:  repo,
	}

	result, err := Apply(context.Background(), run, analysis, ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}, valCfg)
	if err != nil {
		t.Fatalf("apply failed: %v", err)
	}

	if result.Resolution.ValidationStatus != resolutions.ValidationFailed {
		t.Errorf("expected ValidationFailed, got %s", result.Resolution.ValidationStatus)
	}
}

func TestApply_ValidationOversizedOutput(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	valCfg := &validation.Config{
		AllowList:   []string{"go"},
		Command:     []string{"go", "version"},
		RepoRoot:    repo,
		OutputLimit: 15,
	}

	result, err := Apply(context.Background(), run, analysis, ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}, valCfg)
	if err != nil {
		t.Fatalf("apply failed: %v", err)
	}

	if !strings.Contains(result.Resolution.ValidationOutput, "truncated") {
		t.Errorf("output should be truncated, got %s", result.Resolution.ValidationOutput)
	}
}

func TestApply_ValidationZeroCommandsNotRun(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn_ours();\n=======\nfn_theirs();\n>>>>>>> theirs\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)

	run := runstate.NewRun()
	res := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Replacement:    "fn_resolved();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		CreatedAt:      time.Now().UTC(),
	}
	run.SaveResolution(res)

	valCfg := &validation.Config{
		AllowList: []string{}, // Zero configured commands!
		RepoRoot:  repo,
	}

	result, err := Apply(context.Background(), run, analysis, ApplyRequest{
		ResolutionID:       res.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}, valCfg)
	if err != nil {
		t.Fatalf("apply failed: %v", err)
	}

	if result.Resolution.ValidationStatus != resolutions.ValidationNotRun {
		t.Errorf("expected ValidationNotRun, got %s", result.Resolution.ValidationStatus)
	}
	if result.Resolution.Status != resolutions.StatusApplied {
		t.Errorf("expected StatusApplied, got %s", result.Resolution.Status)
	}
}

func TestRollbackWithDetails_ReanchorsAndPreservesSiblingApprovalAndEdit(t *testing.T) {
	content := "// top\n<<<<<<< ours\nfn0_ours();\n=======\nfn0_theirs();\n>>>>>>> theirs\n// mid\n<<<<<<< ours\nfn1_ours();\n=======\nfn1_theirs();\n>>>>>>> theirs\n// end\n"
	repo, analysis := createTestRepoWithConflict(t, "file.js", content)
	run := runstate.NewRun()
	run.RegisterAnalysis(repo, analysis)

	res0 := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-0",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "0",
		Base:           analysis.ConflictRegions[0].Base,
		Ours:           analysis.ConflictRegions[0].Ours,
		Theirs:         analysis.ConflictRegions[0].Theirs,
		Replacement:    "fn0_merged();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		ApprovedAt:     time.Now().UTC(),
		CreatedAt:      time.Now().UTC(),
	}
	approvedAt := time.Now().UTC()
	res1 := resolutions.Resolution{
		ID:             resolutions.NewID(),
		SuggestionID:   "sug-1",
		RunID:          run.ID,
		Repository:     repo,
		File:           "file.js",
		Revision:       1,
		RegionID:       "1",
		Base:           analysis.ConflictRegions[1].Base,
		Ours:           analysis.ConflictRegions[1].Ours,
		Theirs:         analysis.ConflictRegions[1].Theirs,
		Replacement:    "fn1_custom_edit();",
		Status:         resolutions.StatusApproved,
		ApprovalStatus: resolutions.ApprovalApproved,
		ApprovedAt:     approvedAt,
		CreatedAt:      time.Now().UTC().Add(time.Millisecond),
	}
	run.SaveResolution(res0)
	run.SaveResolution(res1)

	if _, err := Apply(context.Background(), run, analysis, ApplyRequest{
		ResolutionID:       res0.ID,
		RepositoryRoot:     repo,
		File:               "file.js",
		SuggestionRevision: 1,
	}, nil); err != nil {
		t.Fatalf("apply res0 failed: %v", err)
	}

	rbRes, err := RollbackWithDetails(context.Background(), run, RollbackRequest{
		ResolutionID:   res0.ID,
		RepositoryRoot: repo,
		File:           "file.js",
	})
	if err != nil {
		t.Fatalf("rollback failed: %v", err)
	}
	if !rbRes.AnalysisReanchored {
		t.Fatalf("expected AnalysisReanchored=true")
	}
	if rbRes.Resolution.Status != resolutions.StatusReverted {
		t.Errorf("expected StatusReverted, got %s", rbRes.Resolution.Status)
	}
	if rbRes.Resolution.ApprovalStatus != resolutions.ApprovalExpired || !rbRes.Resolution.ApprovedAt.IsZero() {
		t.Errorf("expected reverted approval expired & cleared, got %s / %v", rbRes.Resolution.ApprovalStatus, rbRes.Resolution.ApprovedAt)
	}
	if rbRes.Resolution.RegionID != "0" {
		t.Errorf("expected reverted regionID 0, got %s", rbRes.Resolution.RegionID)
	}

	updatedAnalysis, ok := run.GetAnalysis(repo, "file.js")
	if !ok {
		t.Fatal("missing analysis after rollback")
	}
	if updatedAnalysis.ContentHash != fileutil.HashContent([]byte(content)) {
		t.Errorf("analysis hash not restored after rollback")
	}
	if len(updatedAnalysis.ConflictRegions) != 2 {
		t.Errorf("expected 2 conflict regions after rollback, got %d", len(updatedAnalysis.ConflictRegions))
	}

	sibling, _ := run.GetResolution(res1.ID)
	if sibling.RegionID != "1" {
		t.Errorf("expected sibling remapped back to region 1, got %s", sibling.RegionID)
	}
	if sibling.ApprovalStatus != resolutions.ApprovalApproved || sibling.Replacement != "fn1_custom_edit();" {
		t.Errorf("sibling approval/edit lost: status=%s approval=%s replacement=%q", sibling.Status, sibling.ApprovalStatus, sibling.Replacement)
	}
}

func TestApplyAndRollback_PreservesLineEndingsAndRestoresExactBytes(t *testing.T) {
	cases := []struct {
		name        string
		original    string
		replacement string
		wantApplied string
	}{
		{
			name: "CRLF file with edited LF replacement",
			original: "// top\r\n" +
				"<<<<<<< HEAD\r\n" +
				"function run() {\r\n" +
				"  return 1;\r\n" +
				"}\r\n" +
				"=======\r\n" +
				"function run() {\r\n" +
				"  return 2;\r\n" +
				"}\r\n" +
				">>>>>>> feature\r\n" +
				"// bottom",
			replacement: "function run() {\n  return 3;\n}",
			wantApplied: "// top\r\nfunction run() {\r\n  return 3;\r\n}\r\n// bottom",
		},
		{
			name: "LF file with CRLF replacement",
			original: "// top\n" +
				"<<<<<<< HEAD\n" +
				"function run() {\n" +
				"  return 1;\n" +
				"}\n" +
				"=======\n" +
				"function run() {\n" +
				"  return 2;\n" +
				"}\n" +
				">>>>>>> feature\n" +
				"// bottom\n",
			replacement: "function run() {\r\n  return 3;\r\n}",
			wantApplied: "// top\nfunction run() {\n  return 3;\n}\n// bottom\n",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			origBytes := []byte(tc.original)
			repo, analysis := createTestRepoWithConflict(t, "file.js", tc.original)

			run := runstate.NewRun()
			res := resolutions.Resolution{
				ID:             resolutions.NewID(),
				SuggestionID:   "sug-eol",
				RunID:          run.ID,
				Repository:     repo,
				File:           "file.js",
				Revision:       1,
				RegionID:       "0",
				Base:           analysis.ConflictRegions[0].Base,
				Ours:           analysis.ConflictRegions[0].Ours,
				Theirs:         analysis.ConflictRegions[0].Theirs,
				Replacement:    tc.replacement,
				Status:         resolutions.StatusApproved,
				ApprovalStatus: resolutions.ApprovalApproved,
				ApprovedAt:     time.Now().UTC(),
				CreatedAt:      time.Now().UTC(),
			}
			run.SaveResolution(res)

			applyRes, err := Apply(context.Background(), run, analysis, ApplyRequest{
				ResolutionID:       res.ID,
				RepositoryRoot:     repo,
				File:               "file.js",
				SuggestionRevision: 1,
			}, nil)
			if err != nil {
				t.Fatalf("Apply failed: %v", err)
			}

			diskPath := filepath.Join(repo, "file.js")
			appliedBytes, err := os.ReadFile(diskPath)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(appliedBytes, []byte(tc.wantApplied)) {
				t.Fatalf("applied bytes mismatch:\ngot:  %q\nwant: %q", string(appliedBytes), tc.wantApplied)
			}

			if _, err := Rollback(context.Background(), run, RollbackRequest{
				ResolutionID:   res.ID,
				RepositoryRoot: repo,
				File:           "file.js",
				PostApplyHash:  applyRes.PostApplyHash,
			}); err != nil {
				t.Fatalf("Rollback failed: %v", err)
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

