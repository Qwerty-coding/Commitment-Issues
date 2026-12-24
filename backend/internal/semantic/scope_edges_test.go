package semantic

import (
	"testing"

	parser "CommitIssues/internal/parser"
)

// TestBuildSemanticGraph_ScopeAwareEdges verifies that a bare method name
// shared across classes does NOT produce a false cross-class CALLS edge, and
// that a same-scope call IS resolved.
func TestBuildSemanticGraph_ScopeAwareEdges(t *testing.T) {
	ctx := parser.ASTContext{
		Functions: []parser.CodeElement{
			// Class A: a.run() calls a.toString() (same scope) and helper().
			{File: "a.ts", Scope: "A", Kind: "Method", Name: "run", Signature: "()", Calls: []string{"toString", "helper"}},
			{File: "a.ts", Scope: "A", Kind: "Method", Name: "toString", Signature: "()"},
			// Class B: an unrelated toString() in another class.
			{File: "a.ts", Scope: "B", Kind: "Method", Name: "toString", Signature: "()"},
			// A unique global function.
			{File: "a.ts", Scope: "", Kind: "Function", Name: "helper", Signature: "()"},
		},
	}

	graph := BuildSemanticGraph(ctx)

	// Expect exactly 2 CALLS edges: A.run -> A.toString and A.run -> helper.
	// There must be NO edge from A.run to B.toString.
	edges := graph.Edges
	if len(edges) != 2 {
		t.Fatalf("expected 2 CALLS edges, got %d: %+v", len(edges), edges)
	}

	var runID, aToStringID, bToStringID string
	for _, n := range graph.Nodes {
		switch {
		case n.Name == "run":
			runID = n.ID
		case n.Name == "toString" && n.Identity != "" && contains(n.Identity, "|A|"):
			aToStringID = n.ID
		case n.Name == "toString" && contains(n.Identity, "|B|"):
			bToStringID = n.ID
		}
	}

	targets := map[string]bool{}
	for _, e := range edges {
		if e.Source != runID {
			t.Errorf("unexpected edge source %s", e.Source)
		}
		targets[e.Target] = true
	}
	if !targets[aToStringID] {
		t.Errorf("expected edge A.run -> A.toString (%s)", aToStringID)
	}
	if targets[bToStringID] {
		t.Errorf("false cross-class edge A.run -> B.toString (%s)", bToStringID)
	}
}

func contains(haystack, needle string) bool {
	for i := 0; i+len(needle) <= len(haystack); i++ {
		if haystack[i:i+len(needle)] == needle {
			return true
		}
	}
	return false
}

func TestBuildSemanticGraph_SelfThisClsSameClassOnly(t *testing.T) {
	cases := []struct {
		name      string
		functions []parser.CodeElement
		wantEdges int
		wantTo    string
	}{
		{
			name: "self call matches same class method",
			functions: []parser.CodeElement{
				{File: "a.py", Scope: "A", Kind: "Method", Name: "run", Signature: "(self)", Calls: []string{"self.helper"}},
				{File: "a.py", Scope: "A", Kind: "Method", Name: "helper", Signature: "(self)"},
				{File: "a.py", Scope: "B", Kind: "Method", Name: "helper", Signature: "(self)"},
			},
			wantEdges: 1,
			wantTo:    "|A|Method|helper|",
		},
		{
			name: "self call never guesses method in another class",
			functions: []parser.CodeElement{
				{File: "a.py", Scope: "A", Kind: "Method", Name: "run", Signature: "(self)", Calls: []string{"self.onlyInB"}},
				{File: "a.py", Scope: "B", Kind: "Method", Name: "onlyInB", Signature: "(self)"},
			},
			wantEdges: 0,
		},
		{
			name: "this call never guesses method in another class or global function",
			functions: []parser.CodeElement{
				{File: "a.ts", Scope: "A", Kind: "Method", Name: "run", Signature: "()", Calls: []string{"this.save", "this.globalFn"}},
				{File: "a.ts", Scope: "B", Kind: "Method", Name: "save", Signature: "()"},
				{File: "a.ts", Scope: "", Kind: "Function", Name: "globalFn", Signature: "()"},
			},
			wantEdges: 0,
		},
		{
			name: "cls call matches same class only",
			functions: []parser.CodeElement{
				{File: "a.py", Scope: "Factory", Kind: "Method", Name: "build", Signature: "(cls)", Calls: []string{"cls.validate", "cls.otherOnly"}},
				{File: "a.py", Scope: "Factory", Kind: "Method", Name: "validate", Signature: "(cls)"},
				{File: "a.py", Scope: "Other", Kind: "Method", Name: "validate", Signature: "(cls)"},
				{File: "a.py", Scope: "Other", Kind: "Method", Name: "otherOnly", Signature: "(cls)"},
			},
			wantEdges: 1,
			wantTo:    "|Factory|Method|validate|",
		},
		{
			name: "chained self attribute call does not match same class method",
			functions: []parser.CodeElement{
				{File: "a.py", Scope: "A", Kind: "Method", Name: "run", Signature: "(self)", Calls: []string{"self.client.post", "this.db.save"}},
				{File: "a.py", Scope: "A", Kind: "Method", Name: "post", Signature: "(self)"},
				{File: "a.py", Scope: "A", Kind: "Method", Name: "save", Signature: "(self)"},
			},
			wantEdges: 0,
		},
		{
			name: "self call from top-level function never matches class method or global function",
			functions: []parser.CodeElement{
				{File: "a.py", Scope: "", Kind: "Function", Name: "main", Signature: "()", Calls: []string{"self.helper"}},
				{File: "a.py", Scope: "", Kind: "Function", Name: "helper", Signature: "()"},
				{File: "a.py", Scope: "A", Kind: "Method", Name: "helper", Signature: "(self)"},
			},
			wantEdges: 0,
		},
		{
			name: "bare call inside class never guesses method in another class",
			functions: []parser.CodeElement{
				{File: "a.py", Scope: "A", Kind: "Method", Name: "run", Signature: "(self)", Calls: []string{"onlyInB"}},
				{File: "a.py", Scope: "B", Kind: "Method", Name: "onlyInB", Signature: "(self)"},
			},
			wantEdges: 0,
		},
		{
			name: "this-> and $this-> match same class only",
			functions: []parser.CodeElement{
				{File: "a.cpp", Scope: "A", Kind: "Method", Name: "run", Signature: "()", Calls: []string{"this->reset", "$this->otherOnly"}},
				{File: "a.cpp", Scope: "A", Kind: "Method", Name: "reset", Signature: "()"},
				{File: "a.cpp", Scope: "B", Kind: "Method", Name: "reset", Signature: "()"},
				{File: "a.cpp", Scope: "B", Kind: "Method", Name: "otherOnly", Signature: "()"},
			},
			wantEdges: 1,
			wantTo:    "|A|Method|reset|",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			g := BuildSemanticGraph(parser.ASTContext{Functions: tc.functions})
			if len(g.Edges) != tc.wantEdges {
				t.Fatalf("edges = %d, want %d: %+v", len(g.Edges), tc.wantEdges, g.Edges)
			}
			if tc.wantTo != "" {
				nodeByID := map[string]SemanticNode{}
				for _, n := range g.Nodes {
					nodeByID[n.ID] = n
				}
				target := nodeByID[g.Edges[0].Target]
				if !contains(target.Identity, tc.wantTo) {
					t.Errorf("edge target identity = %q, want substring %q", target.Identity, tc.wantTo)
				}
			}
		})
	}
}

func TestBuildSemanticGraph_ExactCaseAndNoVariableTargets(t *testing.T) {
	ctx := parser.ASTContext{
		Functions: []parser.CodeElement{
			{File: "orders.py", Scope: "Engine", Kind: "Method", Name: "process", Signature: "(self)", Calls: []string{"Order", "order", "Helper"}},
			{File: "orders.py", Scope: "", Kind: "Function", Name: "helper", Signature: "()"},
		},
		Variables: []parser.CodeElement{
			{File: "orders.py", Scope: "Engine.process", Kind: "Variable", Name: "order"},
			{File: "orders.py", Scope: "", Kind: "Variable", Name: "Order"},
		},
	}

	g := BuildSemanticGraph(ctx)
	if len(g.Edges) != 0 {
		t.Fatalf("expected 0 edges (no variable targets, no case-insensitive match), got %d: %+v", len(g.Edges), g.Edges)
	}
}

func TestBuildSemanticGraph_BareCallLexicalResolution(t *testing.T) {
	t.Run("prefers nested function inside caller over caller scope and top level", func(t *testing.T) {
		ctx := parser.ASTContext{
			Functions: []parser.CodeElement{
				{File: "a.py", Scope: "", Kind: "Class", Name: "Engine"},
				{File: "a.py", Scope: "Engine", Kind: "Method", Name: "run", Signature: "(self)", Calls: []string{"helper"}},
				{File: "a.py", Scope: "Engine.run", Kind: "Method", Name: "helper", Signature: "()"},
				{File: "a.py", Scope: "Engine", Kind: "Method", Name: "helper", Signature: "(self)"},
				{File: "a.py", Scope: "", Kind: "Function", Name: "helper", Signature: "()"},
			},
		}
		g := BuildSemanticGraph(ctx)
		if len(g.Edges) != 1 {
			t.Fatalf("expected 1 edge, got %d: %+v", len(g.Edges), g.Edges)
		}
		nodeByID := map[string]SemanticNode{}
		for _, n := range g.Nodes {
			nodeByID[n.ID] = n
		}
		if got := nodeByID[g.Edges[0].Target].Identity; !contains(got, "|Engine.run|Method|helper|") {
			t.Errorf("expected nested Engine.run.helper, got %q", got)
		}
	})

	t.Run("walks caller scope then parent scope then top level", func(t *testing.T) {
		ctx := parser.ASTContext{
			Functions: []parser.CodeElement{
				{File: "a.py", Scope: "", Kind: "Function", Name: "outer"},
				{File: "a.py", Scope: "outer", Kind: "Function", Name: "parentOnly"},
				{File: "a.py", Scope: "outer", Kind: "Function", Name: "mid"},
				{File: "a.py", Scope: "outer.mid", Kind: "Function", Name: "inner", Calls: []string{"parentOnly", "topOnly"}},
				{File: "a.py", Scope: "", Kind: "Function", Name: "parentOnly"},
				{File: "a.py", Scope: "", Kind: "Function", Name: "topOnly"},
			},
		}
		g := BuildSemanticGraph(ctx)
		if len(g.Edges) != 2 {
			t.Fatalf("expected 2 edges, got %d: %+v", len(g.Edges), g.Edges)
		}
		nodeByID := map[string]SemanticNode{}
		for _, n := range g.Nodes {
			nodeByID[n.ID] = n
		}
		targets := map[string]bool{}
		for _, e := range g.Edges {
			targets[nodeByID[e.Target].Identity] = true
		}
		if !targets["a.py|outer|Function|parentOnly|"] {
			t.Errorf("expected parent-scope outer.parentOnly, got %v", targets)
		}
		if !targets["a.py||Function|topOnly|"] {
			t.Errorf("expected top-level topOnly, got %v", targets)
		}
	})

	t.Run("stops and skips when first matching level is ambiguous", func(t *testing.T) {
		ctx := parser.ASTContext{
			Functions: []parser.CodeElement{
				{File: "a.py", Scope: "", Kind: "Function", Name: "outer", Calls: []string{"dup"}},
				{File: "a.py", Scope: "outer", Kind: "Function", Name: "dup", Signature: "(x)"},
				{File: "a.py", Scope: "outer", Kind: "Function", Name: "dup", Signature: "(x, y)"},
				{File: "a.py", Scope: "", Kind: "Function", Name: "dup", Signature: "()"},
			},
		}
		g := BuildSemanticGraph(ctx)
		if len(g.Edges) != 0 {
			t.Fatalf("ambiguous first matching level must stop without falling back to outer scope; got %+v", g.Edges)
		}
	})
}

func TestBuildSemanticGraph_NestedFunctionAndArrowSelfCalls(t *testing.T) {
	t.Run("arrow inside method resolves this call against enclosing class", func(t *testing.T) {
		ctx := parser.ASTContext{
			Functions: []parser.CodeElement{
				{File: "svc.ts", Scope: "", Kind: "Class", Name: "Service"},
				{File: "svc.ts", Scope: "Service", Kind: "Method", Name: "run", Signature: "()"},
				{File: "svc.ts", Scope: "Service.run", Kind: "Function", Name: "cb", Signature: "()", Calls: []string{"this.helper"}},
				{File: "svc.ts", Scope: "Service", Kind: "Method", Name: "helper", Signature: "()"},
				{File: "svc.ts", Scope: "Other", Kind: "Class", Name: "Other"},
				{File: "svc.ts", Scope: "Other", Kind: "Method", Name: "helper", Signature: "()"},
			},
		}
		g := BuildSemanticGraph(ctx)
		if len(g.Edges) != 1 {
			t.Fatalf("expected 1 edge, got %d: %+v", len(g.Edges), g.Edges)
		}
		nodeByID := map[string]SemanticNode{}
		for _, n := range g.Nodes {
			nodeByID[n.ID] = n
		}
		if got := nodeByID[g.Edges[0].Target].Identity; !contains(got, "|Service|Method|helper|") {
			t.Errorf("expected Service.helper, got %q", got)
		}
	})

	t.Run("nested function inside nested class binds only to nearest class", func(t *testing.T) {
		ctx := parser.ASTContext{
			Functions: []parser.CodeElement{
				{File: "a.py", Scope: "", Kind: "Class", Name: "Outer"},
				{File: "a.py", Scope: "Outer", Kind: "Method", Name: "helper", Signature: "(self)"},
				{File: "a.py", Scope: "Outer", Kind: "Method", Name: "outerOnly", Signature: "(self)"},
				{File: "a.py", Scope: "Outer", Kind: "Class", Name: "Inner"},
				{File: "a.py", Scope: "Outer.Inner", Kind: "Method", Name: "run", Signature: "(self)"},
				{File: "a.py", Scope: "Outer.Inner.run", Kind: "Method", Name: "innerFn", Signature: "()", Calls: []string{"self.helper", "self.outerOnly"}},
				{File: "a.py", Scope: "Outer.Inner", Kind: "Method", Name: "helper", Signature: "(self)"},
			},
		}
		g := BuildSemanticGraph(ctx)
		if len(g.Edges) != 1 {
			t.Fatalf("expected 1 edge (Inner.helper only, not Outer.outerOnly), got %d: %+v", len(g.Edges), g.Edges)
		}
		nodeByID := map[string]SemanticNode{}
		for _, n := range g.Nodes {
			nodeByID[n.ID] = n
		}
		if got := nodeByID[g.Edges[0].Target].Identity; !contains(got, "|Outer.Inner|Method|helper|") {
			t.Errorf("expected Outer.Inner.helper, got %q", got)
		}
	})

	t.Run("nested function inside top-level function does not match class method", func(t *testing.T) {
		ctx := parser.ASTContext{
			Functions: []parser.CodeElement{
				{File: "a.py", Scope: "", Kind: "Function", Name: "outer"},
				{File: "a.py", Scope: "outer", Kind: "Method", Name: "inner", Calls: []string{"self.helper"}},
				{File: "a.py", Scope: "", Kind: "Function", Name: "helper"},
				{File: "a.py", Scope: "", Kind: "Class", Name: "SomeClass"},
				{File: "a.py", Scope: "SomeClass", Kind: "Method", Name: "helper"},
			},
		}
		g := BuildSemanticGraph(ctx)
		if len(g.Edges) != 0 {
			t.Fatalf("expected 0 edges (no enclosing class), got %+v", g.Edges)
		}
	})
}
