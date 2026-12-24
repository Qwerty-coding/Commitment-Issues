package semantic_test

import (
	"reflect"
	"testing"

	"CommitIssues/internal/parser"
	"CommitIssues/internal/semantic"
)

func TestBuildRepoGraph_MultiFile(t *testing.T) {
	// File 1: utils/auth.js defines and exports login
	authCtx := parser.ASTContext{
		Language: "javascript",
		Functions: []parser.CodeElement{
			{
				Name:      "login",
				Kind:      "Function",
				Line:      5,
				EndLine:   12,
				Signature: "(user, token)",
			},
		},
	}

	// File 2: routes/api.js imports login from ../utils/auth and calls it in handleLogin
	apiCtx := parser.ASTContext{
		Language: "javascript",
		Imports: []parser.CodeElement{
			{
				Content: `import { login } from '../utils/auth'`,
				Line:    1,
			},
		},
		Functions: []parser.CodeElement{
			{
				Name:      "handleLogin",
				Kind:      "Function",
				Line:      10,
				EndLine:   20,
				Calls:     []string{"login", "sendResponse"},
				Signature: "(req, res)",
			},
			{
				Name:      "sendResponse",
				Kind:      "Function",
				Line:      25,
				EndLine:   30,
				Signature: "(res, data)",
			},
		},
	}

	files := map[string]parser.ASTContext{
		"utils/auth.js": authCtx,
		"routes/api.js": apiCtx,
	}

	graph := semantic.BuildRepoGraph(files)

	// Verify file nodes exist
	fileNodes := 0
	for _, n := range graph.Nodes {
		if n.Kind == "file" {
			fileNodes++
		}
	}
	if fileNodes != 2 {
		t.Errorf("expected 2 file nodes, got %d", fileNodes)
	}

	// Verify IMPORTS edge
	hasImportEdge := false
	hasLocalCallEdge := false
	hasCrossCallEdge := false

	for _, e := range graph.Edges {
		if e.Type == semantic.EdgeImports {
			hasImportEdge = true
		}
		if e.Type == semantic.EdgeCallsLocal && e.Label == "sendResponse" {
			hasLocalCallEdge = true
		}
		if e.Type == semantic.EdgeCallsCross && e.Label == "login" {
			hasCrossCallEdge = true
		}
	}

	if !hasImportEdge {
		t.Errorf("expected IMPORTS edge between routes/api.js and utils/auth.js")
	}
	if !hasLocalCallEdge {
		t.Errorf("expected local CALLS edge from handleLogin to sendResponse")
	}
	if !hasCrossCallEdge {
		t.Errorf("expected cross CALLS_CROSS edge from handleLogin to login")
	}

	// Test DependenciesOfFile
	deps := graph.DependenciesOfFile("routes/api.js")
	if len(deps) != 1 || deps[0] != "utils/auth.js" {
		t.Errorf("expected dependency on utils/auth.js, got %v", deps)
	}
}

func TestBuildRepoGraph_Determinism(t *testing.T) {
	files := map[string]parser.ASTContext{
		"b.py": {
			Language: "python",
			Functions: []parser.CodeElement{
				{Name: "helper_b", Kind: "Function", Line: 1},
			},
		},
		"a.py": {
			Language: "python",
			Imports: []parser.CodeElement{
				{Content: "import b", Line: 1},
			},
			Functions: []parser.CodeElement{
				{Name: "main_a", Kind: "Function", Line: 3, Calls: []string{"helper_b"}},
			},
		},
		"c.py": {
			Language: "python",
			Functions: []parser.CodeElement{
				{Name: "helper_c", Kind: "Function", Line: 1},
			},
		},
	}

	g1 := semantic.BuildRepoGraph(files)
	g2 := semantic.BuildRepoGraph(files)

	if !reflect.DeepEqual(g1, g2) {
		t.Fatal("BuildRepoGraph is not deterministic across repeated runs")
	}
}

func TestResolveImportToFile(t *testing.T) {
	available := []string{
		"backend/internal/git/git.go",
		"backend/internal/parser/parser.go",
		"src/components/Header.jsx",
		"src/utils/api.ts",
	}

	// Relative import with extension inference
	res := semantic.ResolveImportToFile("./api", "src/utils/auth.ts", available)
	if res != "src/utils/api.ts" {
		t.Errorf("expected src/utils/api.ts, got %q", res)
	}

	// Parent relative import
	res2 := semantic.ResolveImportToFile("../components/Header", "src/utils/auth.ts", available)
	if res2 != "src/components/Header.jsx" {
		t.Errorf("expected src/components/Header.jsx, got %q", res2)
	}

	// Package suffix match
	res3 := semantic.ResolveImportToFile("internal/git", "backend/cmd/serve.go", available)
	if res3 != "backend/internal/git/git.go" {
		t.Errorf("expected backend/internal/git/git.go, got %q", res3)
	}
}

func TestBuildRepoGraph_DoesNotMatchCallToVariableOrWrongCase(t *testing.T) {
	files := map[string]parser.ASTContext{
		"orders.py": {
			Language: "python",
			Functions: []parser.CodeElement{
				{
					File:      "orders.py",
					Scope:     "OrderProcessingEngine",
					Name:      "process_order_lifecycle",
					Kind:      "Method",
					Line:      10,
					Signature: "(self, payload)",
					Calls:     []string{"Order", "order", "len"},
				},
			},
			Variables: []parser.CodeElement{
				{
					File:  "orders.py",
					Scope: "OrderProcessingEngine.process_order_lifecycle",
					Name:  "order",
					Kind:  "Variable",
					Line:  12,
				},
			},
		},
		"stats.go": {
			Language: "go",
			Functions: []parser.CodeElement{
				{
					File:  "stats.go",
					Scope: "",
					Name:  "Len",
					Kind:  "Function",
					Line:  5,
				},
			},
			Variables: []parser.CodeElement{
				{
					File:  "stats.go",
					Scope: "",
					Name:  "Order",
					Kind:  "Variable",
					Line:  2,
				},
			},
		},
	}

	g := semantic.BuildRepoGraph(files)
	for _, e := range g.Edges {
		if e.Type == semantic.EdgeCallsLocal || e.Type == semantic.EdgeCallsCross {
			t.Errorf("unexpected call edge (variable or case mismatch): %+v", e)
		}
	}
}

func TestBuildRepoGraph_SelfThisClsSameClassOnly(t *testing.T) {
	files := map[string]parser.ASTContext{
		"service.py": {
			Language: "python",
			Imports: []parser.CodeElement{
				{Content: "from other import only_elsewhere", Line: 1},
			},
			Functions: []parser.CodeElement{
				{
					File:      "service.py",
					Scope:     "OrderEngine",
					Name:      "process",
					Kind:      "Method",
					Line:      10,
					Signature: "(self)",
					Calls:     []string{"self.validate", "self.only_in_b", "self.only_elsewhere", "self.client.validate", "cls.build_meta", "this.only_in_b"},
				},
				{
					File:      "service.py",
					Scope:     "OrderEngine",
					Name:      "validate",
					Kind:      "Method",
					Line:      20,
					Signature: "(self)",
				},
				{
					File:      "service.py",
					Scope:     "OrderEngine",
					Name:      "build_meta",
					Kind:      "Method",
					Line:      25,
					Signature: "(cls)",
				},
				{
					File:      "service.py",
					Scope:     "OtherClass",
					Name:      "validate",
					Kind:      "Method",
					Line:      40,
					Signature: "(self)",
				},
				{
					File:      "service.py",
					Scope:     "OtherClass",
					Name:      "only_in_b",
					Kind:      "Method",
					Line:      45,
					Signature: "(self)",
				},
			},
		},
		"other.py": {
			Language: "python",
			Functions: []parser.CodeElement{
				{
					File:      "other.py",
					Scope:     "",
					Name:      "only_elsewhere",
					Kind:      "Function",
					Line:      3,
					Signature: "()",
				},
			},
		},
	}

	g := semantic.BuildRepoGraph(files)
	nodeByID := map[string]semantic.RepoNode{}
	for _, n := range g.Nodes {
		nodeByID[n.ID] = n
	}

	var callEdges []semantic.RepoEdge
	for _, e := range g.Edges {
		if e.Type == semantic.EdgeCallsLocal || e.Type == semantic.EdgeCallsCross {
			callEdges = append(callEdges, e)
		}
	}
	if len(callEdges) != 2 {
		t.Fatalf("expected 2 same-class call edges, got %d: %+v", len(callEdges), callEdges)
	}
	for _, e := range callEdges {
		if e.Type != semantic.EdgeCallsLocal {
			t.Errorf("expected local CALLS edge, got %+v", e)
		}
		target := nodeByID[e.Target]
		if target.Scope != "OrderEngine" {
			t.Errorf("expected target in OrderEngine, got %+v (edge=%+v)", target, e)
		}
		if target.Name != "validate" && target.Name != "build_meta" {
			t.Errorf("unexpected target name %q", target.Name)
		}
	}
}

func TestBuildRepoGraph_BareCallDoesNotMatchOtherClassMethod(t *testing.T) {
	files := map[string]parser.ASTContext{
		"a.py": {
			Language: "python",
			Functions: []parser.CodeElement{
				{File: "a.py", Scope: "A", Name: "run", Kind: "Method", Line: 2, Calls: []string{"only_b"}},
				{File: "a.py", Scope: "B", Name: "only_b", Kind: "Method", Line: 6},
			},
		},
		"b.py": {
			Language: "python",
			Functions: []parser.CodeElement{
				{File: "b.py", Scope: "Other", Name: "RemoteMethod", Kind: "Method", Line: 3},
			},
		},
	}
	files["a.py"].Functions[0].Calls = append(files["a.py"].Functions[0].Calls, "RemoteMethod")

	g := semantic.BuildRepoGraph(files)
	for _, e := range g.Edges {
		if e.Type == semantic.EdgeCallsLocal || e.Type == semantic.EdgeCallsCross {
			t.Errorf("bare call must not match a method in another class: %+v", e)
		}
	}
}

