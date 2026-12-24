package patch

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	promptcontext "CommitIssues/internal/context"
	"CommitIssues/internal/fileutil"
	git "CommitIssues/internal/git"
	"CommitIssues/internal/resolutions"
)

func sampleConflictFile(numRegions int) string {
	var sb strings.Builder
	sb.WriteString("// header line\n")
	sb.WriteString("const x = 1;\n\n")
	for i := 0; i < numRegions; i++ {
		sb.WriteString(fmt.Sprintf("// before region %d\n", i))
		sb.WriteString("<<<<<<< ours\n")
		sb.WriteString(fmt.Sprintf("function fn%d() { return 'ours_%d'; }\n", i, i))
		sb.WriteString("=======\n")
		sb.WriteString(fmt.Sprintf("function fn%d() { return 'theirs_%d'; }\n", i, i))
		sb.WriteString(">>>>>>> theirs\n")
		sb.WriteString(fmt.Sprintf("// after region %d\n\n", i))
	}
	sb.WriteString("export default x;\n")
	return sb.String()
}

func setupAnalysis(t *testing.T, content string) (promptcontext.FileAnalysis, []byte) {
	t.Helper()
	data := []byte(content)
	contentHash := fileutil.HashContent(data)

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
		Repository:          "/repo",
		File:                "sample.js",
		ContentHash:         contentHash,
		ConflictRegions:     parsed.Regions,
		RegionContextHashes: ctxHashes,
	}
	return analysis, data
}

// The conflict sits inside the function body; the AI returns the WHOLE
// enclosing function. Splicing it verbatim would duplicate the signature and
// closing line — the file must stay single-copy corrected.
func TestBuild_WholeFunctionReplacementNormalizedToRegion(t *testing.T) {
	content := strings.Join([]string{
		"function Calcular(a, b) {",
		"	<<<<<<< HEAD",
		"	return a + b;",
		"	=======",
		"	return a - b;",
			">>>>>>> feature",
		"}",
		"module.exports = Calcular;",
	}, "\n") + "\n"

	analysis, data := setupAnalysis(t, content)
	res := resolutions.Resolution{
		ID:          "res-norm",
		File:        "sample.js",
		RegionID:    "0",
		// Whole enclosing function (the classic model overreach).
		Replacement: strings.Join([]string{
			"function Calcular(a, b) {",
			"	return a + b;",
			"}",
		}, "\n"),
	}

	result, err := Build(analysis, res, data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	got := strings.Count(result.ProposedContent, "function Calcular(a, b) {")
	if got != 1 {
		t.Fatalf("enclosing function signature duplicated %d times:\n%s", got, result.ProposedContent)
	}
	if got := strings.Count(result.ProposedContent, "module.exports = Calcular;"); got != 1 {
		t.Fatalf("closing context duplicated %d times:\n%s", got, result.ProposedContent)
	}
	if result.ProposedContent != strings.Join([]string{
		"function Calcular(a, b) {",
		"	return a + b;",
		"}",
		"module.exports = Calcular;",
	}, "\n")+"\n" {
		t.Errorf("unexpected proposed content:\n%s", result.ProposedContent)
	}
}

func TestBuild_OneRegionPreview(t *testing.T) {
	content := sampleConflictFile(1)
	analysis, data := setupAnalysis(t, content)

	res := resolutions.Resolution{
		ID:          "res-1",
		File:        "sample.js",
		RegionID:    "0",
		Replacement: "function fn0() { return 'resolved_0'; }",
	}

	result, err := Build(analysis, res, data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	if !strings.Contains(result.ProposedContent, "resolved_0") {
		t.Errorf("proposed content missing replacement: %s", result.ProposedContent)
	}
	if strings.Contains(result.ProposedContent, "<<<<<<<") {
		t.Errorf("proposed content still contains markers: %s", result.ProposedContent)
	}
	if !strings.Contains(result.UnifiedDiff, "+function fn0() { return 'resolved_0'; }") {
		t.Errorf("unified diff missing added line: %s", result.UnifiedDiff)
	}
}

func TestBuild_MultipleRegionPreview_ModifiesOnlySelectedRegion(t *testing.T) {
	content := sampleConflictFile(3)
	analysis, data := setupAnalysis(t, content)

	// Replace only region 1
	res := resolutions.Resolution{
		ID:          "res-multi",
		File:        "sample.js",
		RegionID:    "1",
		Replacement: "function fn1() { return 'resolved_1'; }",
	}

	result, err := Build(analysis, res, data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	// Region 1 should be replaced
	if !strings.Contains(result.ProposedContent, "resolved_1") {
		t.Errorf("region 1 was not replaced")
	}
	// Regions 0 and 2 must preserve their conflict markers untouched!
	if !strings.Contains(result.ProposedContent, "function fn0() { return 'ours_0'; }") {
		t.Errorf("region 0 ours content was modified")
	}
	if !strings.Contains(result.ProposedContent, "function fn2() { return 'theirs_2'; }") {
		t.Errorf("region 2 theirs content was modified")
	}
	countMarkers := strings.Count(result.ProposedContent, "<<<<<<<")
	if countMarkers != 2 {
		t.Errorf("expected exactly 2 remaining conflict regions, got %d", countMarkers)
	}
}

func TestBuild_PreviewDoesNotModifyFiles(t *testing.T) {
	tmpDir := t.TempDir()
	filePath := filepath.Join(tmpDir, "sample.js")
	content := sampleConflictFile(1)
	if err := os.WriteFile(filePath, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	analysis, data := setupAnalysis(t, content)
	res := resolutions.Resolution{
		ID:          "res-1",
		File:        "sample.js",
		RegionID:    "0",
		Replacement: "function fn0() { return 'resolved_0'; }",
	}

	_, err := Build(analysis, res, data)
	if err != nil {
		t.Fatalf("Build failed: %v", err)
	}

	// Read file from disk — must remain unmodified!
	after, err := os.ReadFile(filePath)
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != content {
		t.Errorf("preview modified on-disk file: got %s, want %s", string(after), content)
	}
}

func TestBuild_InvalidAIReplacement(t *testing.T) {
	content := sampleConflictFile(1)
	analysis, data := setupAnalysis(t, content)

	res := resolutions.Resolution{
		ID:          "res-1",
		File:        "sample.js",
		RegionID:    "0",
		Replacement: "   \n\t  ", // blank replacement
	}

	_, err := Build(analysis, res, data)
	if err == nil {
		t.Fatal("expected error for empty replacement, got nil")
	}
	pe, ok := err.(*PatchError)
	if !ok || pe.Code != resolutions.CodeInvalidPatch {
		t.Errorf("expected INVALID_PATCH error, got %v", err)
	}
}

func TestBuild_EmptyDeletionWhenOneSideEmpty(t *testing.T) {
	content := strings.Join([]string{
		"function demo() {",
		"<<<<<<< HEAD",
		"=======",
		"  console.log('extra');",
		">>>>>>> feature",
		"  return true;",
		"}",
	}, "\n") + "\n"
	analysis, data := setupAnalysis(t, content)

	res := resolutions.Resolution{
		ID:          "res-del",
		File:        "sample.js",
		RegionID:    "0",
		Replacement: "",
	}
	result, err := Build(analysis, res, data)
	if err != nil {
		t.Fatalf("expected valid empty deletion to build cleanly, got: %v", err)
	}
	want := "function demo() {\n  return true;\n}\n"
	if result.ProposedContent != want {
		t.Fatalf("got:\n%q\nwant:\n%q", result.ProposedContent, want)
	}
}

func TestBuild_AmbiguousRegionRejection(t *testing.T) {
	content := sampleConflictFile(1)
	analysis, data := setupAnalysis(t, content)

	res := resolutions.Resolution{
		ID:          "res-1",
		File:        "sample.js",
		RegionID:    "999", // non-existent region
		Replacement: "valid replacement",
	}

	_, err := Build(analysis, res, data)
	if err == nil {
		t.Fatal("expected error for non-existent region, got nil")
	}
	pe, ok := err.(*PatchError)
	if !ok || pe.Code != resolutions.CodeInvalidPatch {
		t.Errorf("expected INVALID_PATCH error, got %v", err)
	}
}

func TestBuild_StaleFileHashRejection(t *testing.T) {
	content := sampleConflictFile(1)
	analysis, _ := setupAnalysis(t, content)

	// Modified file content
	modifiedData := []byte(content + "\n// user edit")

	res := resolutions.Resolution{
		ID:          "res-1",
		File:        "sample.js",
		RegionID:    "0",
		Replacement: "valid replacement",
	}

	_, err := Build(analysis, res, modifiedData)
	if err == nil {
		t.Fatal("expected STALE_FILE error, got nil")
	}
	pe, ok := err.(*PatchError)
	if !ok || pe.Code != resolutions.CodeStaleFile {
		t.Errorf("expected STALE_FILE error, got %v", err)
	}
}

func TestBuild_ChangedContextRejection(t *testing.T) {
	content := sampleConflictFile(1)
	analysis, data := setupAnalysis(t, content)

	// Tamper with the stored context hash to simulate changed context
	analysis.RegionContextHashes["0"] = "tampered-hash-value"

	res := resolutions.Resolution{
		ID:          "res-1",
		File:        "sample.js",
		RegionID:    "0",
		Replacement: "valid replacement",
	}

	_, err := Build(analysis, res, data)
	if err == nil {
		t.Fatal("expected STALE_FILE error due to changed context, got nil")
	}
	pe, ok := err.(*PatchError)
	if !ok || pe.Code != resolutions.CodeStaleFile {
		t.Errorf("expected STALE_FILE error, got %v", err)
	}
}

func TestBuild_EmptyRegionIDRejection(t *testing.T) {
	content := sampleConflictFile(1)
	analysis, data := setupAnalysis(t, content)

	res := resolutions.Resolution{
		ID:          "res-1",
		File:        "sample.js",
		RegionID:    "", // empty region ID
		Replacement: "valid replacement",
	}

	_, err := Build(analysis, res, data)
	if err == nil {
		t.Fatal("expected INVALID_PATCH error for empty region ID, got nil")
	}
	pe, ok := err.(*PatchError)
	if !ok || pe.Code != resolutions.CodeInvalidPatch {
		t.Errorf("expected INVALID_PATCH error, got %v", err)
	}
}

func TestBuild_RejectsMarkersInReplacement(t *testing.T) {
	content := sampleConflictFile(1)
	analysis, data := setupAnalysis(t, content)

	res := resolutions.Resolution{
		ID:          "res-1",
		File:        "sample.js",
		RegionID:    "0",
		Replacement: "<<<<<<< ours\ncode\n=======\nother\n>>>>>>> theirs",
	}

	_, err := Build(analysis, res, data)
	if err == nil {
		t.Fatal("expected error for markers in replacement, got nil")
	}
	pe, ok := err.(*PatchError)
	if !ok || pe.Code != resolutions.CodeInvalidPatch {
		t.Errorf("expected INVALID_PATCH error, got %v", err)
	}
}

func TestBuild_RejectsPatchWithSyntaxError(t *testing.T) {
	content := sampleConflictFile(1)
	analysis, data := setupAnalysis(t, content)

	res := resolutions.Resolution{
		ID:          "res-1",
		File:        "sample.js",
		RegionID:    "0",
		Replacement: "function (( broken {",
	}

	_, err := Build(analysis, res, data)
	if err == nil {
		t.Fatal("expected syntax error rejection, got nil")
	}
	pe, ok := err.(*PatchError)
	if !ok || pe.Code != resolutions.CodeInvalidPatch {
		t.Errorf("expected INVALID_PATCH error, got %v", err)
	}
	if !strings.Contains(pe.Message, "syntax error") {
		t.Errorf("expected message mentioning syntax error, got: %s", pe.Message)
	}
}

func TestBuild_UnsupportedLanguage_RequiresManualReview(t *testing.T) {
	content := "// top\n<<<<<<< ours\nval = 1\n=======\nval = 2\n>>>>>>> theirs\n// bottom\n"
	analysis, data := setupAnalysis(t, content)
	analysis.File = "sample.xyz" // unknown extension

	res := resolutions.Resolution{
		ID:          "res-1",
		File:        "sample.xyz",
		RegionID:    "0",
		Replacement: "val = 3",
	}

	result, err := Build(analysis, res, data)
	if err != nil {
		t.Fatalf("unexpected error for unsupported language: %v", err)
	}
	if !result.RequiresManualReview {
		t.Errorf("expected RequiresManualReview to be true for unsupported language")
	}
	if !strings.Contains(result.ProposedContent, "val = 3") {
		t.Errorf("replacement was not applied: %s", result.ProposedContent)
	}
}

func TestBuild_PreservesCRLFLineEndings_WithLFReplacement(t *testing.T) {
	content := "// header\r\n" +
		"<<<<<<< HEAD\r\n" +
		"function greet() {\r\n" +
		"  return 'ours';\r\n" +
		"}\r\n" +
		"=======\r\n" +
		"function greet() {\r\n" +
		"  return 'theirs';\r\n" +
		"}\r\n" +
		">>>>>>> feature\r\n" +
		"// footer\r\n"
	analysis, data := setupAnalysis(t, content)

	// Simulate an LF replacement (e.g. edited inside a browser <textarea>).
	res := resolutions.Resolution{
		ID:          "res-crlf-lf",
		File:        "sample.js",
		RegionID:    "0",
		Replacement: "function greet() {\n  return 'edited';\n}",
	}

	result, err := Build(analysis, res, data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	want := "// header\r\nfunction greet() {\r\n  return 'edited';\r\n}\r\n// footer\r\n"
	if result.ProposedContent != want {
		t.Fatalf("ProposedContent mismatch:\ngot:  %q\nwant: %q", result.ProposedContent, want)
	}
	if bareLF := strings.Count(result.ProposedContent, "\n") - strings.Count(result.ProposedContent, "\r\n"); bareLF != 0 {
		t.Fatalf("expected 0 bare LF characters in CRLF file, got %d", bareLF)
	}
	if !strings.Contains(result.UnifiedDiff, "-  return 'ours';\r\n") ||
		!strings.Contains(result.UnifiedDiff, "+  return 'edited';\r\n") {
		t.Fatalf("expected diff to change only the edited line with CRLF preserved:\n%q", result.UnifiedDiff)
	}
	if !strings.Contains(result.UnifiedDiff, "\n function greet() {\r\n") {
		t.Fatalf("expected ours function header to remain context:\n%q", result.UnifiedDiff)
	}
	if strings.Count(result.UnifiedDiff, "-function greet() {") != 1 ||
		strings.Contains(result.UnifiedDiff, "+function greet() {") {
		t.Fatalf("expected only theirs function header to be deleted, never re-added:\n%q", result.UnifiedDiff)
	}
}

func TestBuild_PreservesCRLFLineEndings_NoTrailingNewlineAtEOF(t *testing.T) {
	content := "// header\r\n" +
		"<<<<<<< HEAD\r\n" +
		"const a = 1;\r\n" +
		"const b = 2;\r\n" +
		"=======\r\n" +
		"const a = 10;\r\n" +
		">>>>>>> feature"
	analysis, data := setupAnalysis(t, content)

	res := resolutions.Resolution{
		ID:          "res-crlf-eof",
		File:        "sample.js",
		RegionID:    "0",
		Replacement: "const a = 1;\nconst b = 3;",
	}

	result, err := Build(analysis, res, data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	want := "// header\r\nconst a = 1;\r\nconst b = 3;"
	if result.ProposedContent != want {
		t.Fatalf("ProposedContent mismatch:\ngot:  %q\nwant: %q", result.ProposedContent, want)
	}
}

func TestBuild_PreservesCRLFLineEndings_EmptyDeletionAtEOFNoTrailingNewline(t *testing.T) {
	content := "// header\r\n" +
		"<<<<<<< HEAD\r\n" +
		"=======\r\n" +
		"const extra = 1;\r\n" +
		">>>>>>> feature"
	analysis, data := setupAnalysis(t, content)

	res := resolutions.Resolution{
		ID:          "res-crlf-del-eof",
		File:        "sample.js",
		RegionID:    "0",
		Replacement: "",
	}

	result, err := Build(analysis, res, data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	want := "// header"
	if result.ProposedContent != want {
		t.Fatalf("ProposedContent mismatch:\ngot:  %q\nwant: %q", result.ProposedContent, want)
	}
}

func TestBuild_PreservesLFLineEndings_WithCRLFReplacement(t *testing.T) {
	content := "// header\n" +
		"<<<<<<< HEAD\n" +
		"function greet() {\n" +
		"  return 'ours';\n" +
		"}\n" +
		"=======\n" +
		"function greet() {\n" +
		"  return 'theirs';\n" +
		"}\n" +
		">>>>>>> feature\n" +
		"// footer\n"
	analysis, data := setupAnalysis(t, content)

	res := resolutions.Resolution{
		ID:          "res-lf-crlf",
		File:        "sample.js",
		RegionID:    "0",
		Replacement: "function greet() {\r\n  return 'edited';\r\n}",
	}

	result, err := Build(analysis, res, data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	want := "// header\nfunction greet() {\n  return 'edited';\n}\n// footer\n"
	if result.ProposedContent != want {
		t.Fatalf("ProposedContent mismatch:\ngot:  %q\nwant: %q", result.ProposedContent, want)
	}
	if strings.Contains(result.ProposedContent, "\r") {
		t.Fatalf("expected no CR characters in LF file, got: %q", result.ProposedContent)
	}
}

func TestBuild_PreservesCRLFLineEndings_WholeFunctionNormalized(t *testing.T) {
	content := strings.Join([]string{
		"function Calcular(a, b) {",
		"	<<<<<<< HEAD",
		"	return a + b;",
		"	=======",
		"	return a - b;",
		"	>>>>>>> feature",
		"}",
		"module.exports = Calcular;",
	}, "\r\n") + "\r\n"
	analysis, data := setupAnalysis(t, content)

	res := resolutions.Resolution{
		ID:       "res-crlf-norm",
		File:     "sample.js",
		RegionID: "0",
		Replacement: strings.Join([]string{
			"function Calcular(a, b) {",
			"	return a * b;",
			"}",
		}, "\n"),
	}

	result, err := Build(analysis, res, data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	want := strings.Join([]string{
		"function Calcular(a, b) {",
		"	return a * b;",
		"}",
		"module.exports = Calcular;",
	}, "\r\n") + "\r\n"
	if result.ProposedContent != want {
		t.Fatalf("ProposedContent mismatch:\ngot:  %q\nwant: %q", result.ProposedContent, want)
	}
}

func TestBuild_RejectsWholeFileLFReplacementInCRLFFile(t *testing.T) {
	content := "// header\r\n<<<<<<< HEAD\r\nconst a = 1;\r\n=======\r\nconst a = 2;\r\n>>>>>>> feature\r\n// footer\r\n"
	analysis, data := setupAnalysis(t, content)

	res := resolutions.Resolution{
		ID:          "res-crlf-whole",
		File:        "sample.js",
		RegionID:    "0",
		Replacement: strings.ReplaceAll(content, "\r\n", "\n"),
	}

	_, err := Build(analysis, res, data)
	if err == nil {
		t.Fatal("expected whole-file LF replacement on CRLF file to be rejected")
	}
}

