package patch

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"CommitIssues/internal/resolutions"
)

func assertValidUnifiedDiff(t *testing.T, diff string) {
	t.Helper()
	lines := strings.Split(strings.TrimSuffix(diff, "\n"), "\n")
	if len(lines) < 3 {
		t.Fatalf("expected unified diff with headers and hunk, got:\n%s", diff)
	}
	if !strings.HasPrefix(lines[0], "--- a/") || !strings.HasPrefix(lines[1], "+++ b/") {
		t.Fatalf("invalid diff file headers:\n%s", diff)
	}

	hunks := 0
	for i := 2; i < len(lines); {
		hdr := lines[i]
		if !strings.HasPrefix(hdr, "@@ ") || !strings.HasSuffix(hdr, " @@") {
			t.Fatalf("expected hunk header at line %d, got %q in:\n%s", i+1, hdr, diff)
		}
		hunks++
		parts := strings.Split(strings.TrimSuffix(strings.TrimPrefix(hdr, "@@ "), " @@"), " ")
		if len(parts) != 2 {
			t.Fatalf("malformed hunk header %q", hdr)
		}
		_, wantOrig := parseHunkRange(t, parts[0], "-")
		_, wantProp := parseHunkRange(t, parts[1], "+")

		var gotOrig, gotProp int
		i++
		for i < len(lines) && !strings.HasPrefix(lines[i], "@@ ") {
			l := lines[i]
			switch {
			case strings.HasPrefix(l, " "):
				gotOrig++
				gotProp++
			case strings.HasPrefix(l, "-"):
				gotOrig++
			case strings.HasPrefix(l, "+"):
				gotProp++
			case l == `\ No newline at end of file`:
				// Annotation does not increment line counts.
			default:
				t.Fatalf("unexpected diff line %q in:\n%s", l, diff)
			}
			i++
		}
		if gotOrig != wantOrig || gotProp != wantProp {
			t.Fatalf("hunk %q counts mismatch: got -%d/+%d, header declared -%d/+%d\n%s",
				hdr, gotOrig, gotProp, wantOrig, wantProp, diff)
		}
	}
	if hunks == 0 {
		t.Fatalf("expected at least one hunk in diff:\n%s", diff)
	}
}

func parseHunkRange(t *testing.T, token, prefix string) (int, int) {
	t.Helper()
	if !strings.HasPrefix(token, prefix) {
		t.Fatalf("range %q missing prefix %q", token, prefix)
	}
	nums := strings.Split(strings.TrimPrefix(token, prefix), ",")
	if len(nums) != 2 {
		t.Fatalf("malformed range %q", token)
	}
	start, err := strconv.Atoi(nums[0])
	if err != nil {
		t.Fatalf("invalid start in %q: %v", token, err)
	}
	count, err := strconv.Atoi(nums[1])
	if err != nil {
		t.Fatalf("invalid count in %q: %v", token, err)
	}
	return start, count
}

func TestBuildUnifiedDiff_NoChanges(t *testing.T) {
	got := buildUnifiedDiff("a.py", "x = 1\n", "x = 1\n")
	if got != "(no changes)\n" {
		t.Fatalf("expected (no changes), got %q", got)
	}
}

func TestBuildUnifiedDiff_SingleRegionDoesNotShiftSubsequentLines(t *testing.T) {
	content := sampleConflictFile(4)
	analysis, data := setupAnalysis(t, content)

	// Resolve region 0 with its exact "ours" text.
	res := resolutions.Resolution{
		ID:          "res-ours",
		File:        "sample.js",
		RegionID:    "0",
		Replacement: analysis.ConflictRegions[0].Ours,
	}

	result, err := Build(analysis, res, data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	assertValidUnifiedDiff(t, result.UnifiedDiff)

	// Choosing "ours" must leave "ours" as context and only remove conflict
	// markers and "theirs". Later regions must not appear at all.
	if strings.Contains(result.UnifiedDiff, "+function fn0() { return 'ours_0'; }") {
		t.Fatalf("ours line should remain context, not re-added:\n%s", result.UnifiedDiff)
	}
	if !strings.Contains(result.UnifiedDiff, "-<<<<<<< ours") {
		t.Fatalf("missing start marker removal:\n%s", result.UnifiedDiff)
	}
	if !strings.Contains(result.UnifiedDiff, "-function fn0() { return 'theirs_0'; }") {
		t.Fatalf("missing theirs removal:\n%s", result.UnifiedDiff)
	}
	for _, untouched := range []string{"fn1", "fn2", "fn3", "export default x"} {
		if strings.Contains(result.UnifiedDiff, untouched) {
			t.Fatalf("untouched %q must not appear in diff:\n%s", untouched, result.UnifiedDiff)
		}
	}
}

func TestBuildUnifiedDiff_Sample2CRLFUseOurs(t *testing.T) {
	samplePath := filepath.Join("..", "..", "..", "conflicts", "sample2.py")
	data, err := os.ReadFile(samplePath)
	if err != nil {
		t.Skipf("conflicts/sample2.py not available: %v", err)
	}
	content := string(data)
	analysis, raw := setupAnalysis(t, content)
	analysis.File = "conflicts/sample2.py"

	res := resolutions.Resolution{
		ID:          "res-sample2",
		File:        "conflicts/sample2.py",
		RegionID:    "0",
		Replacement: analysis.ConflictRegions[0].Ours,
	}

	result, err := Build(analysis, res, raw)
	if err != nil {
		t.Fatalf("Build failed on sample2.py: %v", err)
	}

	assertValidUnifiedDiff(t, result.UnifiedDiff)

	// None of the untouched methods or later conflict regions may show up.
	for _, untouched := range []string{
		"trigger_payment_capture",
		"process_order_lifecycle",
		"dispatch_metrics_to_datadog",
		"apply_b2b_terms",
		"format_for_legacy_erp",
		"GLOBAL_MAX_BATCH_SIZE",
		"log_safety_alert",
		"OrderArchivalScheduler",
		"End of order_processor.py",
	} {
		if strings.Contains(result.UnifiedDiff, untouched) {
			t.Fatalf("untouched symbol %q appeared in diff:\n%s", untouched, result.UnifiedDiff)
		}
	}

	for _, line := range strings.Split(result.UnifiedDiff, "\n") {
		if strings.HasPrefix(line, "+") && !strings.HasPrefix(line, "+++") {
			t.Fatalf("expected pure deletion diff when keeping ours verbatim, got line %q:\n%s",
				line, result.UnifiedDiff)
		}
	}
	if !strings.Contains(result.UnifiedDiff, "-<<<<<<< HEAD") ||
		!strings.Contains(result.UnifiedDiff, "->>>>>>> feature/v2-checkout-modernization") {
		t.Fatalf("expected region #0 markers to be deleted:\n%s", result.UnifiedDiff)
	}
	t.Logf("sample2.py diff:\n%s", result.UnifiedDiff)
}

func TestBuildUnifiedDiff_EmptyToContentAndContentToEmpty(t *testing.T) {
	ins := buildUnifiedDiff("new.txt", "", "alpha\nbeta\n")
	assertValidUnifiedDiff(t, ins)
	if !strings.Contains(ins, "@@ -0,0 +1,2 @@") {
		t.Fatalf("unexpected header for pure insertion:\n%s", ins)
	}

	del := buildUnifiedDiff("old.txt", "alpha\nbeta\n", "")
	assertValidUnifiedDiff(t, del)
	if !strings.Contains(del, "@@ -1,2 +0,0 @@") {
		t.Fatalf("unexpected header for pure deletion:\n%s", del)
	}
}

func TestBuildUnifiedDiff_TrailingNewlineMismatch(t *testing.T) {
	diff := buildUnifiedDiff("f.txt", "a\nb", "a\nb\n")
	assertValidUnifiedDiff(t, diff)
	if !strings.Contains(diff, "-b\n\\ No newline at end of file\n+b\n") {
		t.Fatalf("unexpected trailing newline diff:\n%q", diff)
	}

	diffRev := buildUnifiedDiff("f.txt", "a\nb\n", "a\nb")
	assertValidUnifiedDiff(t, diffRev)
	if !strings.Contains(diffRev, "-b\n+b\n\\ No newline at end of file\n") {
		t.Fatalf("unexpected reverse trailing newline diff:\n%q", diffRev)
	}

	diffAppend := buildUnifiedDiff("f.txt", "a\nb", "a\nb\nc\n")
	assertValidUnifiedDiff(t, diffAppend)
	if !strings.Contains(diffAppend, "-b\n\\ No newline at end of file\n+b\n+c\n") {
		t.Fatalf("unexpected append trailing newline diff:\n%q", diffAppend)
	}

	diffTrunc := buildUnifiedDiff("f.txt", "a\nb\nc\n", "a\nb")
	assertValidUnifiedDiff(t, diffTrunc)
	if !strings.Contains(diffTrunc, "-b\n-c\n+b\n\\ No newline at end of file\n") {
		t.Fatalf("unexpected truncate trailing newline diff:\n%q", diffTrunc)
	}

	diffBothNoNL := buildUnifiedDiff("f.txt", "a\nb", "a\nb\nc")
	assertValidUnifiedDiff(t, diffBothNoNL)
	if !strings.Contains(diffBothNoNL, "-b\n\\ No newline at end of file\n+b\n+c\n\\ No newline at end of file\n") {
		t.Fatalf("unexpected both-no-newline append diff:\n%q", diffBothNoNL)
	}
}

func TestBuildUnifiedDiff_SeparatesDistantHunksAndMergesCloseHunks(t *testing.T) {
	var orig, prop []string
	for i := 0; i < 30; i++ {
		orig = append(orig, fmt.Sprintf("line %d", i))
		prop = append(prop, fmt.Sprintf("line %d", i))
	}
	// Two close edits (gap = 4 <= 2*3 = 6) -> merged into hunk 1.
	prop[2] = "line 2 changed"
	prop[7] = "line 7 changed"
	// One distant edit -> separate hunk 2.
	prop[25] = "line 25 changed"

	diff := buildUnifiedDiff("m.txt", strings.Join(orig, "\n")+"\n", strings.Join(prop, "\n")+"\n")
	assertValidUnifiedDiff(t, diff)
	if got := strings.Count(diff, "@@ "); got != 2 {
		t.Fatalf("expected 2 hunks, got %d:\n%s", got, diff)
	}
	// Deletes should precede inserts in each changed block.
	if !strings.Contains(diff, "-line 2\n+line 2 changed\n") {
		t.Fatalf("expected delete before insert:\n%s", diff)
	}
}

func TestBuildUnifiedDiff_LargeDiffUsesBoundedFallback(t *testing.T) {
	var orig, prop []string
	orig = append(orig, "header1", "header2", "header3", "header4")
	prop = append(prop, "header1", "header2", "header3", "header4")
	for i := 0; i < myersMaxEditDist+50; i++ {
		orig = append(orig, fmt.Sprintf("old_%d", i))
		prop = append(prop, fmt.Sprintf("new_%d", i))
	}
	orig = append(orig, "footer1", "footer2", "footer3", "footer4")
	prop = append(prop, "footer1", "footer2", "footer3", "footer4")

	diff := buildUnifiedDiff("big.txt", strings.Join(orig, "\n")+"\n", strings.Join(prop, "\n")+"\n")
	assertValidUnifiedDiff(t, diff)
	if !strings.Contains(diff, " header4\n") || !strings.Contains(diff, " footer1\n") {
		t.Fatalf("expected trimmed prefix/suffix context around fallback hunk")
	}
	if strings.Contains(diff, "header1") || strings.Contains(diff, "footer4") {
		t.Fatalf("fallback hunk should keep only %d context lines", diffContextLines)
	}
}
