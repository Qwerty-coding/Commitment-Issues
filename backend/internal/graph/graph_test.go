package graph

import (
	"reflect"
	"testing"

	semantic "CommitIssues/internal/semantic"
)

func sampleDiff() semantic.SmartDiffResult {
	return semantic.SmartDiffResult{
		Collisions: []semantic.DiffItem{
			{Type: "COLLISION", Kind: "Function", Name: "zebra", Line: 10, Identity: "Function:zebra"},
			{Type: "COLLISION", Kind: "Function", Name: "alpha", Line: 1, Identity: "Function:alpha"},
		},
		OurChanges: []semantic.DiffItem{
			{Type: "ADDED", Kind: "Variable", Name: "beta", Line: 5, Identity: "Variable:beta"},
		},
		TheirChanges: []semantic.DiffItem{
			{Type: "DELETED", Kind: "Function", Name: "gamma", Line: 8, Identity: "Function:gamma"},
		},
	}
}

func nodeIDsEquivalent(g CyGraph) []string {
	ids := make([]string, 0, len(g.Elements.Nodes))
	for _, n := range g.Elements.Nodes {
		ids = append(ids, n.Data.ID)
	}
	return ids
}

func TestBuildCyGraph_DeterministicOrdering(t *testing.T) {
	first := BuildCyGraph("", "app.js", sampleDiff())
	second := BuildCyGraph("", "app.js", sampleDiff())

	if !reflect.DeepEqual(nodeIDsEquivalent(first), nodeIDsEquivalent(second)) {
		t.Fatalf("node order is not deterministic:\n%v\n%v", nodeIDsEquivalent(first), nodeIDsEquivalent(second))
	}
	if !reflect.DeepEqual(first.Elements.Edges, second.Elements.Edges) {
		t.Fatalf("edge order is not deterministic")
	}
}

func TestBuildCyGraph_NoDuplicateNodes(t *testing.T) {
	g := BuildCyGraph("", "app.js", sampleDiff())

	seen := map[string]int{}
	for _, n := range g.Elements.Nodes {
		seen[n.Data.ID]++
	}
	for id, count := range seen {
		if count > 1 {
			t.Errorf("duplicate node %q appears %d times", id, count)
		}
	}
	seenEdges := map[string]int{}
	for _, e := range g.Elements.Edges {
		seenEdges[e.Data.ID]++
	}
	for id, count := range seenEdges {
		if count > 1 {
			t.Errorf("duplicate edge %q appears %d times", id, count)
		}
	}
}

func TestBuildCyGraph_RootNodeFirst(t *testing.T) {
	g := BuildCyGraph("", "app.js", sampleDiff())
	if len(g.Elements.Nodes) == 0 {
		t.Fatal("expected nodes")
	}
	if g.Elements.Nodes[0].Data.Kind != "file" {
		t.Errorf("first node should be the file root, got %q", g.Elements.Nodes[0].Data.Kind)
	}
}

func TestBuildCyGraph_StableAcrossRepeatedScans(t *testing.T) {
	// Simulate a repeated scan producing the same graph twice.
	first := BuildCyGraph("", "app.js", sampleDiff())
	second := BuildCyGraph("", "app.js", sampleDiff())
	merged := MergeGraphs([]CyGraph{first, second})

	if len(merged.Elements.Nodes) != len(first.Elements.Nodes) {
		t.Fatalf("merged graph duplicated nodes: %d vs %d", len(merged.Elements.Nodes), len(first.Elements.Nodes))
	}
	if len(merged.Elements.Edges) != len(first.Elements.Edges) {
		t.Fatalf("merged graph duplicated edges: %d vs %d", len(merged.Elements.Edges), len(first.Elements.Edges))
	}
}

func TestMergeGraphs_SortsByID(t *testing.T) {
	g1 := BuildCyGraph("", "z.js", sampleDiff())
	g2 := BuildCyGraph("", "a.js", sampleDiff())
	merged := MergeGraphs([]CyGraph{g1, g2})

	ids := nodeIDsEquivalent(merged)
	for i := 1; i < len(ids); i++ {
		if ids[i-1] > ids[i] {
			t.Fatalf("merged node IDs not sorted: %v", ids)
		}
	}
}

func TestMergeGraphs_Empty(t *testing.T) {
	merged := MergeGraphs(nil)
	if len(merged.Elements.Nodes) != 0 || len(merged.Elements.Edges) != 0 {
		t.Errorf("merging nothing should produce an empty graph")
	}
}

func TestBuildCyGraph_KeepsUnchangedCalledMethods(t *testing.T) {
	diff := semantic.SmartDiffResult{
		Collisions: []semantic.DiffItem{
			{
				Type:     "COLLISION",
				Kind:     "Method",
				Name:     "process_order_lifecycle",
				Line:     20,
				File:     "orders.py",
				Identity: "orders.py|Engine|Method|process_order_lifecycle|(self)",
			},
		},
	}
	sg := semantic.SemanticGraph{
		Nodes: []semantic.SemanticNode{
			{ID: "m_process", Kind: "Method", Name: "process_order_lifecycle", Line: 20, Identity: "orders.py|Engine|Method|process_order_lifecycle|(self)"},
			{ID: "m_validate", Kind: "Method", Name: "validate_cart", Line: 10, Identity: "orders.py|Engine|Method|validate_cart|(self)"},
			{ID: "m_leaf", Kind: "Method", Name: "check_sku", Line: 5, Identity: "orders.py|Engine|Method|check_sku|(self)"},
			{ID: "m_unrelated", Kind: "Method", Name: "unrelated", Line: 50, Identity: "orders.py|Engine|Method|unrelated|(self)"},
		},
		Edges: []semantic.SemanticEdge{
			{ID: "m_process__CALLS__m_validate", Source: "m_process", Target: "m_validate", Type: "CALLS"},
			{ID: "m_validate__CALLS__m_leaf", Source: "m_validate", Target: "m_leaf", Type: "CALLS"},
		},
	}

	g := BuildCyGraph("", "orders.py", diff, sg)

	statusByKindName := map[string]string{}
	for _, n := range g.Elements.Nodes {
		statusByKindName[n.Data.Label] = n.Data.Status
	}
	if statusByKindName["Method: process_order_lifecycle (L20)"] != "collision" {
		t.Fatalf("expected collision node, got %#v", statusByKindName)
	}
	if statusByKindName["Method: validate_cart (L10)"] != "unchanged" {
		t.Fatalf("expected unchanged callee validate_cart to be kept, got %#v", statusByKindName)
	}
	if statusByKindName["Method: check_sku (L5)"] != "unchanged" {
		t.Fatalf("expected transitive unchanged callee check_sku to be kept, got %#v", statusByKindName)
	}
	if _, exists := statusByKindName["Method: unrelated (L50)"]; exists {
		t.Fatalf("expected unrelated unchanged node to be omitted, got %#v", statusByKindName)
	}
	if len(g.Elements.Edges) != 2 {
		t.Fatalf("expected 2 CALLS edges preserved, got %d: %+v", len(g.Elements.Edges), g.Elements.Edges)
	}
}

func TestBuildCyGraph_DeclReconciledCollisionNotDuplicatedAsUnchanged(t *testing.T) {
	diff := semantic.SmartDiffResult{
		Collisions: []semantic.DiffItem{
			{
				Type:     "COLLISION",
				Kind:     "Method",
				Name:     "apply",
				Line:     10,
				File:     "orders.py",
				Identity: "decl|orders.py|Engine|Method|apply",
			},
		},
	}
	sg := semantic.SemanticGraph{
		Nodes: []semantic.SemanticNode{
			{ID: "m_apply_ours", Kind: "Method", Name: "apply", Line: 10, Identity: "orders.py|Engine|Method|apply|(self, a)"},
			{ID: "m_apply_theirs", Kind: "Method", Name: "apply", Line: 10, Identity: "orders.py|Engine|Method|apply|(self, a, b)"},
			{ID: "m_helper", Kind: "Method", Name: "helper", Line: 20, Identity: "orders.py|Engine|Method|helper|(self)"},
		},
		Edges: []semantic.SemanticEdge{
			{ID: "m_apply_ours__CALLS__m_helper", Source: "m_apply_ours", Target: "m_helper", Type: "CALLS"},
		},
	}

	g := BuildCyGraph("", "orders.py", diff, sg)

	// file root + 1 reconciled collision node + 1 unchanged helper node = 3 nodes.
	if len(g.Elements.Nodes) != 3 {
		t.Fatalf("expected 3 nodes (no duplicate unchanged collision nodes), got %d: %+v", len(g.Elements.Nodes), g.Elements.Nodes)
	}
	if len(g.Elements.Edges) != 1 {
		t.Fatalf("expected 1 CALLS edge from reconciled collision to helper, got %d: %+v", len(g.Elements.Edges), g.Elements.Edges)
	}
}
