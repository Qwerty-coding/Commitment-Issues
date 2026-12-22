package promptcontext

import (
	"testing"

	git "CommitIssues/internal/git"
	semantic "CommitIssues/internal/semantic"
)

func TestResolutionTargets_PrefersRegionsOverASTCollisions(t *testing.T) {
	regions := []git.ConflictRegion{
		{Index: 0, StartLine: 10, EndLine: 16, Base: "b0", Ours: "o0", Theirs: "t0"},
		{Index: 1, StartLine: 25, EndLine: 30, Base: "b1", Ours: "o1", Theirs: "t1"},
	}
	astCols := []semantic.DiffItem{
		{Type: "COLLISION", Kind: "Function", Name: "bigFunc", Line: 1},
	}

	targets := ResolutionTargets("demo.go", regions, astCols)
	if len(targets) != 2 {
		t.Fatalf("expected 2 region targets, got %d", len(targets))
	}
	if targets[0].Kind != ScopeRegion || targets[0].Name != "region_0" || targets[0].OurContent != "o0" || targets[0].TheirContent != "t0" || targets[0].BaseContent != "b0" {
		t.Fatalf("unexpected target[0]: %+v", targets[0])
	}
	if targets[1].Kind != ScopeRegion || targets[1].Name != "region_1" || targets[1].Line != 25 {
		t.Fatalf("unexpected target[1]: %+v", targets[1])
	}
}

func TestResolutionTargets_FallsBackToASTWhenNoRegions(t *testing.T) {
	astCols := []semantic.DiffItem{
		{Type: "COLLISION", Kind: "Function", Name: "bigFunc", Line: 1},
	}
	targets := ResolutionTargets("demo.go", nil, astCols)
	if len(targets) != 1 || targets[0].Name != "bigFunc" {
		t.Fatalf("expected fallback to AST collisions, got %+v", targets)
	}
}
