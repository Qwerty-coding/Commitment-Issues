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
	var found bool
	for _, n := range g.Elements.Nodes {
		if n.Data.Kind == "Method" && n.Data.SignatureChanged {
			if n.Data.Scope != "Engine" {
				t.Errorf("Scope = %q, want Engine", n.Data.Scope)
			}
			found = true
		}
	}
	if !found {
		t.Errorf("expected decl-reconciled node to have SignatureChanged=true: %+v", g.Elements.Nodes)
	}
}

func TestBuildCyGraph_MergesTwoWaySignatureChangedMethodAndPopulatesScope(t *testing.T) {
	diff := semantic.SmartDiffResult{
		Collisions: []semantic.DiffItem{
			{
				Type:     "COLLISION",
				Kind:     "Method",
				Name:     "process",
				Line:     40,
				File:     "orders.py",
				Identity: "orders.py|Engine|Method|process|(self)",
			},
		},
		OurChanges: []semantic.DiffItem{
			{
				Type:       "ADDED",
				Kind:       "Method",
				Name:       "apply_discount",
				Line:       15,
				File:       "orders.py",
				Identity:   "orders.py|Engine|Method|apply_discount|(self, order)",
				OurContent: "def apply_discount(self, order): return 1",
			},
		},
		TheirChanges: []semantic.DiffItem{
			{
				Type:         "ADDED",
				Kind:         "Method",
				Name:         "apply_discount",
				Line:         15,
				File:         "orders.py",
				Identity:     "orders.py|Engine|Method|apply_discount|(self, order, ctx=None)",
				TheirContent: "def apply_discount(self, order, ctx=None): return 2",
			},
		},
	}
	sg := semantic.SemanticGraph{
		Nodes: []semantic.SemanticNode{
			{ID: "m_proc", Kind: "Method", Name: "process", Line: 40, Identity: "orders.py|Engine|Method|process|(self)"},
			{ID: "m_disc_o", Kind: "Method", Name: "apply_discount", Line: 15, Identity: "orders.py|Engine|Method|apply_discount|(self, order)"},
			{ID: "m_disc_t", Kind: "Method", Name: "apply_discount", Line: 15, Identity: "orders.py|Engine|Method|apply_discount|(self, order, ctx=None)"},
		},
		Edges: []semantic.SemanticEdge{
			{ID: "e_o", Source: "m_proc", Target: "m_disc_o", Type: "CALLS"},
			{ID: "e_t", Source: "m_proc", Target: "m_disc_t", Type: "CALLS"},
		},
	}

	g := BuildCyGraph("", "orders.py", diff, sg)

	// file root + process + ONE merged apply_discount = 3 nodes.
	if len(g.Elements.Nodes) != 3 {
		t.Fatalf("expected 3 nodes (merged signature-changed method), got %d: %+v", len(g.Elements.Nodes), g.Elements.Nodes)
	}
	// Duplicate parallel edges to the merged node collapse to 1.
	if len(g.Elements.Edges) != 1 {
		t.Fatalf("expected 1 deduplicated CALLS edge, got %d: %+v", len(g.Elements.Edges), g.Elements.Edges)
	}

	var merged *CyNodeData
	for i := range g.Elements.Nodes {
		n := &g.Elements.Nodes[i].Data
		if n.Kind == "Method" && n.SignatureChanged {
			merged = n
		}
	}
	if merged == nil {
		t.Fatalf("expected merged SignatureChanged node, got %+v", g.Elements.Nodes)
	}
	if merged.Scope != "Engine" {
		t.Errorf("Scope = %q, want Engine", merged.Scope)
	}
	if merged.Status != "collision" {
		t.Errorf("Status = %q, want collision", merged.Status)
	}
	if merged.Signature != "(self, order) → (self, order, ctx=None)" {
		t.Errorf("Signature = %q", merged.Signature)
	}
	if merged.OurCode == "" || merged.TheirCode == "" {
		t.Errorf("expected both OurCode and TheirCode preserved on merged node: %+v", merged)
	}
}

func TestIncludeClassMembers_IncludesUnchangedAndUnconnectedMethods(t *testing.T) {
	diff := semantic.SmartDiffResult{
		Collisions: []semantic.DiffItem{
			{
				Type:     "COLLISION",
				Kind:     "Class",
				Name:     "OrderEngine",
				Line:     1,
				File:     "orders.py",
				Identity: "orders.py||Class|OrderEngine|",
			},
			{
				Type:     "COLLISION",
				Kind:     "Method",
				Name:     "process",
				Line:     10,
				File:     "orders.py",
				Identity: "orders.py|OrderEngine|Method|process|(self)",
			},
		},
	}
	fullGraph := semantic.SemanticGraph{
		Nodes: []semantic.SemanticNode{
			{ID: "cls", Kind: "Class", Name: "OrderEngine", Line: 1, Identity: "orders.py||Class|OrderEngine|"},
			{ID: "m_init", Kind: "Method", Name: "__init__", Line: 2, Identity: "orders.py|OrderEngine|Method|__init__|(self)"},
			{ID: "m_load", Kind: "Method", Name: "_load", Line: 5, Identity: "orders.py|OrderEngine|Method|_load|(self)"},
			{ID: "m_proc", Kind: "Method", Name: "process", Line: 10, Identity: "orders.py|OrderEngine|Method|process|(self)"},
			{ID: "m_audit", Kind: "Method", Name: "audit", Line: 20, Identity: "orders.py|OrderEngine|Method|audit|(self)"},
			{ID: "m_other", Kind: "Method", Name: "other_fn", Line: 30, Identity: "orders.py|OtherClass|Method|other_fn|(self)"},
		},
		Edges: []semantic.SemanticEdge{
			{ID: "e_init_load", Source: "m_init", Target: "m_load", Type: "CALLS"},
		},
	}

	base := BuildCyGraph("", "orders.py", diff, semantic.SemanticGraph{
		Nodes: []semantic.SemanticNode{fullGraph.Nodes[0], fullGraph.Nodes[3]},
	})
	withMembers := IncludeClassMembers(base, "", "orders.py", fullGraph)

	got := map[string]CyNodeData{}
	for _, n := range withMembers.Elements.Nodes {
		if n.Data.Kind == "Method" {
			got[n.Data.Identity] = n.Data
		}
	}

	for _, want := range []string{
		"orders.py|OrderEngine|Method|__init__|(self)",
		"orders.py|OrderEngine|Method|_load|(self)",
		"orders.py|OrderEngine|Method|process|(self)",
		"orders.py|OrderEngine|Method|audit|(self)",
	} {
		node, ok := got[want]
		if !ok {
			t.Errorf("missing class method %q; got %+v", want, got)
			continue
		}
		if node.Scope != "OrderEngine" {
			t.Errorf("method %q scope = %q, want OrderEngine", want, node.Scope)
		}
	}
	if got["orders.py|OrderEngine|Method|audit|(self)"].Status != "unchanged" {
		t.Errorf("expected unconnected audit method status unchanged")
	}
	if _, leaked := got["orders.py|OtherClass|Method|other_fn|(self)"]; leaked {
		t.Errorf("must not include method from OtherClass")
	}
	if len(withMembers.Elements.Edges) != 1 {
		t.Errorf("expected internal __init__ -> _load edge preserved, got %d: %+v", len(withMembers.Elements.Edges), withMembers.Elements.Edges)
	}
}

func TestBuildCyGraph_CallersStayConnectedAfterSignatureChangedMerge(t *testing.T) {
	// Two callers (one from ours calling ours' signature, one from theirs
	// calling theirs' signature) must BOTH remain connected via CALLS edges to
	// the single merged "Signature changed" node with no duplicate edges.
	diff := semantic.SmartDiffResult{
		OurChanges: []semantic.DiffItem{
			{
				Type:       "ADDED",
				Kind:       "Method",
				Name:       "charge",
				Line:       10,
				File:       "pay.py",
				Identity:   "pay.py|Gateway|Method|charge|(self, amt)",
				OurContent: "def charge(self, amt): return amt",
			},
		},
		TheirChanges: []semantic.DiffItem{
			{
				Type:         "ADDED",
				Kind:         "Method",
				Name:         "charge",
				Line:         10,
				File:         "pay.py",
				Identity:     "pay.py|Gateway|Method|charge|(self, amt, key)",
				TheirContent: "def charge(self, amt, key): return amt",
			},
		},
	}
	full := semantic.SemanticGraph{
		Nodes: []semantic.SemanticNode{
			{ID: "c1", Kind: "Method", Name: "checkout", Line: 1, Identity: "pay.py|Gateway|Method|checkout|(self)"},
			{ID: "c2", Kind: "Method", Name: "retry", Line: 5, Identity: "pay.py|Gateway|Method|retry|(self)"},
			{ID: "m_o", Kind: "Method", Name: "charge", Line: 10, Identity: "pay.py|Gateway|Method|charge|(self, amt)"},
			{ID: "m_t", Kind: "Method", Name: "charge", Line: 10, Identity: "pay.py|Gateway|Method|charge|(self, amt, key)"},
		},
		Edges: []semantic.SemanticEdge{
			{ID: "e_c1_o", Source: "c1", Target: "m_o", Type: "CALLS"},
			{ID: "e_c1_t", Source: "c1", Target: "m_t", Type: "CALLS"},
			{ID: "e_c2_t", Source: "c2", Target: "m_t", Type: "CALLS"},
		},
	}

	seeds := append([]semantic.DiffItem(nil), SignatureChangedSeeds(diff)...)
	scope := semantic.ComputeConflictScope(full, seeds)
	g := BuildCyGraph("", "pay.py", diff, scope)

	var chargeID, checkoutID, retryID string
	for _, n := range g.Elements.Nodes {
		if n.Data.Kind == "Method" && n.Data.SignatureChanged {
			chargeID = n.Data.ID
		}
		if n.Data.Identity == "pay.py|Gateway|Method|checkout|(self)" {
			checkoutID = n.Data.ID
		}
		if n.Data.Identity == "pay.py|Gateway|Method|retry|(self)" {
			retryID = n.Data.ID
		}
	}
	if chargeID == "" || checkoutID == "" || retryID == "" {
		t.Fatalf("expected charge (%q), checkout (%q), and retry (%q) nodes: %+v", chargeID, checkoutID, retryID, g.Elements.Nodes)
	}
	if len(g.Elements.Edges) != 2 {
		t.Fatalf("expected 2 deduplicated caller->charge edges, got %d: %+v", len(g.Elements.Edges), g.Elements.Edges)
	}
	sources := map[string]bool{}
	for _, e := range g.Elements.Edges {
		if e.Data.Target != chargeID {
			t.Errorf("expected edge target %q, got %+v", chargeID, e.Data)
		}
		sources[e.Data.Source] = true
	}
	if !sources[checkoutID] || !sources[retryID] {
		t.Errorf("expected both checkout and retry connected to charge; got sources=%v", sources)
	}
}
