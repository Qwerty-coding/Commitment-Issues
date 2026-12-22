package engine

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"CommitIssues/internal/ai"
	promptcontext "CommitIssues/internal/context"
	"CommitIssues/internal/parser"
	"CommitIssues/internal/semantic"
)

func stubTripletSeams(
	t *testing.T,
	checkFn func(context.Context, ai.Config, *http.Client) error,
	resolveFn func(context.Context, ai.Config, ai.Resolver, semantic.DiffItem, promptcontext.PromptContextIR) (*ai.AIResolutionResponse, error),
) {
	t.Helper()
	origCheck := checkTripletProvider
	origResolve := resolveTripletCollision
	t.Cleanup(func() {
		checkTripletProvider = origCheck
		resolveTripletCollision = origResolve
	})
	if checkFn != nil {
		checkTripletProvider = checkFn
	}
	if resolveFn != nil {
		resolveTripletCollision = resolveFn
	}
}

func TestResolveFileTriplet_PropagatesParseError(t *testing.T) {
	cfg := DefaultConfig()
	stubTripletSeams(
		t,
		func(context.Context, ai.Config, *http.Client) error {
			t.Fatal("checkTripletProvider should not be called on parse error")
			return nil
		},
		func(context.Context, ai.Config, ai.Resolver, semantic.DiffItem, promptcontext.PromptContextIR) (*ai.AIResolutionResponse, error) {
			t.Fatal("resolveTripletCollision should not be called on parse error")
			return nil, nil
		},
	)
	_, err := ResolveFileTriplet(
		context.Background(),
		"notes.bin",
		"base",
		"ours\x00content",
		"theirs content",
		cfg,
	)
	if !errors.Is(err, parser.ErrBinaryFile) {
		t.Fatalf("expected ErrBinaryFile for binary content, got: %v", err)
	}
}

func TestResolveFileTriplet_ZeroCollisionsIdenticalSidesSucceeds(t *testing.T) {
	cfg := DefaultConfig()
	same := "package demo\nfunc A() int { return 1 }\n"

	res, err := ResolveFileTriplet(context.Background(), "demo.go", same, same, same, cfg)
	if err != nil {
		t.Fatalf("unexpected error for identical sides: %v", err)
	}
	if res.Resolution != same {
		t.Fatalf("expected identical resolution %q, got %q", same, res.Resolution)
	}
}

func TestResolveFileTriplet_ChecksProviderBeforeCallingResolver(t *testing.T) {
	cfg := DefaultConfig()
	base := "package demo\n\nfunc Foo() int {\n\treturn 1\n}\n"
	ours := "package demo\n\nfunc Foo() int {\n\treturn 2\n}\n"
	theirs := "package demo\n\nfunc Foo() int {\n\treturn 3\n}\n"

	calledResolver := false
	stubTripletSeams(
		t,
		func(context.Context, ai.Config, *http.Client) error {
			return errors.New("provider unavailable")
		},
		func(context.Context, ai.Config, ai.Resolver, semantic.DiffItem, promptcontext.PromptContextIR) (*ai.AIResolutionResponse, error) {
			calledResolver = true
			return &ai.AIResolutionResponse{SuggestedCode: "func Foo() int { return 4 }"}, nil
		},
	)

	_, err := ResolveFileTriplet(context.Background(), "demo.go", base, ours, theirs, cfg)
	if err == nil {
		t.Fatal("expected provider check error, got nil")
	}
	if calledResolver {
		t.Fatal("expected resolveTripletCollision not to run when provider check fails")
	}
}

func TestResolveFileTriplet_MultiCollisionHappyPath(t *testing.T) {
	cfg := DefaultConfig()
	base := "package demo\n\nfunc First() int {\n\treturn 1\n}\n\nfunc Second() int {\n\treturn 10\n}\n"
	ours := "package demo\n\nfunc First() int {\n\treturn 2\n}\n\nfunc Second() int {\n\treturn 20\n}\n"
	theirs := "package demo\n\nfunc First() int {\n\treturn 3\n}\n\nfunc Second() int {\n\treturn 30\n}\n"

	stubTripletSeams(
		t,
		func(context.Context, ai.Config, *http.Client) error { return nil },
		func(_ context.Context, _ ai.Config, _ ai.Resolver, collision semantic.DiffItem, _ promptcontext.PromptContextIR) (*ai.AIResolutionResponse, error) {
			switch collision.Name {
			case "region_0":
				if collision.Kind != promptcontext.ScopeRegion {
					return nil, errors.New("expected ScopeRegion kind, got " + collision.Kind)
				}
				return &ai.AIResolutionResponse{SuggestedCode: "\treturn 23"}, nil
			case "region_1":
				if collision.Kind != promptcontext.ScopeRegion {
					return nil, errors.New("expected ScopeRegion kind, got " + collision.Kind)
				}
				return &ai.AIResolutionResponse{SuggestedCode: "\treturn 230"}, nil
			default:
				return nil, errors.New("unexpected collision: " + collision.Name)
			}
		},
	)

	res, err := ResolveFileTriplet(context.Background(), "demo.go", base, ours, theirs, cfg)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if res.Collisions != 2 || res.Resolved != 2 {
		t.Fatalf("expected 2 resolved collisions, got collisions=%d resolved=%d", res.Collisions, res.Resolved)
	}
	if !strings.Contains(res.Resolution, "func First() int") || !strings.Contains(res.Resolution, "func Second() int") {
		t.Fatalf("expected enclosing function signatures preserved, got:\n%s", res.Resolution)
	}
	if !strings.Contains(res.Resolution, "return 23") || !strings.Contains(res.Resolution, "return 230") {
		t.Fatalf("expected spliced multi-collision resolution, got:\n%s", res.Resolution)
	}
}

func TestResolveFileTriplet_ZeroASTCollisionsResolvesViaRegion(t *testing.T) {
	cfg := DefaultConfig()
	base := "package demo\n// base comment\nfunc A() int { return 1 }\n"
	ours := "package demo\n// comment ours\nfunc A() int { return 1 }\n"
	theirs := "package demo\n// comment theirs\nfunc A() int { return 1 }\n"

	stubTripletSeams(
		t,
		func(context.Context, ai.Config, *http.Client) error { return nil },
		func(_ context.Context, _ ai.Config, _ ai.Resolver, collision semantic.DiffItem, _ promptcontext.PromptContextIR) (*ai.AIResolutionResponse, error) {
			if collision.Kind != promptcontext.ScopeRegion {
				return nil, errors.New("expected ScopeRegion, got " + collision.Kind)
			}
			return &ai.AIResolutionResponse{SuggestedCode: "// comment merged"}, nil
		},
	)

	res, err := ResolveFileTriplet(context.Background(), "demo.go", base, ours, theirs, cfg)
	if err != nil {
		t.Fatalf("expected comment conflict to resolve via ScopeRegion, got: %v", err)
	}
	if !strings.Contains(res.Resolution, "// comment merged") || !strings.Contains(res.Resolution, "func A() int { return 1 }") {
		t.Fatalf("unexpected resolution:\n%s", res.Resolution)
	}
}

func TestResolveFileTriplet_CleanNonOverlappingMergeSkipsAI(t *testing.T) {
	cfg := DefaultConfig()
	base := "package demo\n\nfunc First() int {\n\treturn 1\n}\n\nfunc Second() int {\n\treturn 10\n}\n"
	ours := "package demo\n\nfunc First() int {\n\treturn 2\n}\n\nfunc Second() int {\n\treturn 10\n}\n"
	theirs := "package demo\n\nfunc First() int {\n\treturn 1\n}\n\nfunc Second() int {\n\treturn 30\n}\n"

	called := false
	stubTripletSeams(
		t,
		func(context.Context, ai.Config, *http.Client) error {
			called = true
			return nil
		},
		func(context.Context, ai.Config, ai.Resolver, semantic.DiffItem, promptcontext.PromptContextIR) (*ai.AIResolutionResponse, error) {
			called = true
			return nil, errors.New("AI should not be called for non-overlapping 3-way merge")
		},
	)

	res, err := ResolveFileTriplet(context.Background(), "demo.go", base, ours, theirs, cfg)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if called {
		t.Fatal("expected git merge-file clean merge to skip AI provider")
	}
	if !strings.Contains(res.Resolution, "return 2") || !strings.Contains(res.Resolution, "return 30") {
		t.Fatalf("expected clean 3-way merge result, got:\n%s", res.Resolution)
	}
}

func TestResolveFileTriplet_EmptyDeletionAllowed(t *testing.T) {
	cfg := DefaultConfig()
	base := "package demo\n\nfunc Keep() {\n\toldCall()\n}\n"
	ours := "package demo\n\nfunc Keep() {\n}\n"
	theirs := "package demo\n\nfunc Keep() {\n\tupdatedCall()\n}\n"

	stubTripletSeams(
		t,
		func(context.Context, ai.Config, *http.Client) error { return nil },
		func(_ context.Context, _ ai.Config, _ ai.Resolver, collision semantic.DiffItem, _ promptcontext.PromptContextIR) (*ai.AIResolutionResponse, error) {
			if !ai.AllowsEmptyResolution(collision) {
				return nil, errors.New("expected AllowsEmptyResolution to be true")
			}
			return &ai.AIResolutionResponse{Explanation: "keep deletion", SuggestedCode: ""}, nil
		},
	)

	res, err := ResolveFileTriplet(context.Background(), "demo.go", base, ours, theirs, cfg)
	if err != nil {
		t.Fatalf("expected empty deletion to succeed, got: %v", err)
	}
	want := "package demo\n\nfunc Keep() {\n}\n"
	if res.Resolution != want {
		t.Fatalf("got:\n%q\nwant:\n%q", res.Resolution, want)
	}
}
