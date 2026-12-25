package graph

import (
	"fmt"
	"sort"
	"strings"

	semantic "CommitIssues/internal/semantic"
)

// ─── Cytoscape JSON structs (compound nodes) ──────────────────────────────

type CyNodeData struct {
	ID               string `json:"id"`
	Label            string `json:"label"`
	Status           string `json:"status"`
	Kind             string `json:"kind"`
	Parent           string `json:"parent,omitempty"`
	Line             int    `json:"line,omitempty"`
	EndLine          int    `json:"end_line,omitempty"`
	Scope            string `json:"scope,omitempty"`
	Signature        string `json:"signature,omitempty"`
	Identity         string `json:"identity,omitempty"`
	SignatureChanged bool   `json:"signature_changed,omitempty"`
	BaseCode         string `json:"base_code,omitempty"`
	OurCode          string `json:"our_code,omitempty"`
	TheirCode        string `json:"their_code,omitempty"`
}

type CyNode struct {
	Data CyNodeData `json:"data"`
}

type CyElements struct {
	Nodes []CyNode `json:"nodes"`
	Edges []CyEdge `json:"edges"`
}

type CyGraph struct {
	Elements CyElements `json:"elements"`
}

type CyEdgeData struct {
	ID     string `json:"id"`
	Source string `json:"source"`
	Target string `json:"target"`
	Type   string `json:"type"`
}

type CyEdge struct {
	Data CyEdgeData `json:"data"`
}

type GraphDTO struct {
	Nodes []CyNode `json:"nodes"`
	Edges []CyEdge `json:"edges"`
}

// graphFileKey is the repository-safe key for a file. It mirrors
// runstate.FileKey so identical relative paths in different repositories get
// distinct graph root and node IDs.
func graphFileKey(repoRoot, fileName string) string {
	if repoRoot == "" {
		return fileName
	}
	return repoRoot + "|" + fileName
}

// BuildCyGraph builds a deterministic, duplicate-free Cytoscape graph for a
// single conflicted file. Node and edge order is stable regardless of map
// iteration order, so repeated scans produce identical output. repoRoot scopes
// the generated root and node IDs so graphs from different repositories never
// collide.
func BuildCyGraph(repoRoot, fileName string, diff semantic.SmartDiffResult, semanticGraphs ...semantic.SemanticGraph) CyGraph {
	nodes := []CyNode{}
	edges := []CyEdge{}
	nodeIDByKey := make(map[string]string)
	seenNodeIDs := make(map[string]struct{})

	rootID := "file__" + sanitizeID(graphFileKey(repoRoot, fileName))
	appendNode := func(node CyNode) {
		if _, exists := seenNodeIDs[node.Data.ID]; exists {
			return
		}
		seenNodeIDs[node.Data.ID] = struct{}{}
		nodes = append(nodes, node)
	}

	appendNode(CyNode{Data: CyNodeData{
		ID:     rootID,
		Label:  fileName,
		Status: "file",
		Kind:   "file",
	}})

	// Seed signature-changed pairs into a dedicated graph scope so callers of
	// 2-way signature-changed methods (with no base) stay connected in the UI
	// graph without altering the AI prompt's conflictScope.
	type elemMeta struct {
		kind             string
		name             string
		line             int
		status           string
		scope            string
		signature        string
		identity         string
		signatureChanged bool
		baseCode         string
		ourCode          string
		theirCode        string
	}
	statusMap := map[string]elemMeta{}

	for _, item := range diff.Collisions {
		k := diffKey(item)
		_, scope, _, _, sig := parseIdentity(item.Identity)
		sigChanged := strings.HasPrefix(item.Identity, "decl|")
		statusMap[k] = elemMeta{
			kind: item.Kind, name: item.Name, line: item.Line, status: "collision",
			scope: scope, signature: sig, identity: item.Identity, signatureChanged: sigChanged,
			baseCode: item.BaseContent, ourCode: item.OurContent, theirCode: item.TheirContent,
		}
	}

	// Reuse findSignatureChangedPairs to keep merging logic in one place.
	sigPairs := findSignatureChangedPairs(diff)

	mergedKeys := make(map[string]struct{})
	for _, pair := range sigPairs {
		oItem, tItem := pair.our, pair.their
		_, oScope, _, _, oSig := parseIdentity(oItem.Identity)
		_, _, _, _, tSig := parseIdentity(tItem.Identity)
		mergedID := "decl|" + pair.declKey
		mergedSig := strings.TrimSpace(oSig + " → " + tSig)
		baseCode := oItem.BaseContent
		if baseCode == "" {
			baseCode = tItem.BaseContent
		}
		statusMap[mergedID] = elemMeta{
			kind:             oItem.Kind,
			name:             oItem.Name,
			line:             oItem.Line,
			status:           "collision",
			scope:            oScope,
			signature:        mergedSig,
			identity:         mergedID,
			signatureChanged: true,
			baseCode:         baseCode,
			ourCode:          oItem.OurContent,
			theirCode:        tItem.TheirContent,
		}
		mergedKeys[diffKey(oItem)] = struct{}{}
		mergedKeys[diffKey(tItem)] = struct{}{}
	}

	for _, item := range diff.OurChanges {
		k := diffKey(item)
		if _, merged := mergedKeys[k]; merged {
			continue
		}
		if _, exists := statusMap[k]; !exists {
			_, scope, _, _, sig := parseIdentity(item.Identity)
			statusMap[k] = elemMeta{
				kind: item.Kind, name: item.Name, line: item.Line, status: strings.ToLower(item.Type),
				scope: scope, signature: sig, identity: item.Identity,
				baseCode: item.BaseContent, ourCode: item.OurContent, theirCode: item.TheirContent,
			}
		}
	}
	for _, item := range diff.TheirChanges {
		k := diffKey(item)
		if _, merged := mergedKeys[k]; merged {
			continue
		}
		if _, exists := statusMap[k]; !exists {
			_, scope, _, _, sig := parseIdentity(item.Identity)
			statusMap[k] = elemMeta{
				kind: item.Kind, name: item.Name, line: item.Line, status: strings.ToLower(item.Type),
				scope: scope, signature: sig, identity: item.Identity,
				baseCode: item.BaseContent, ourCode: item.OurContent, theirCode: item.TheirContent,
			}
		}
	}

	keys := make([]string, 0, len(statusMap))
	for key := range statusMap {
		keys = append(keys, key)
	}
	sort.Strings(keys)

	for _, key := range keys {
		meta := statusMap[key]
		nodeID := sanitizeID(rootID + "__" + key)
		nodeIDByKey[key] = nodeID
		appendNode(CyNode{Data: CyNodeData{
			ID:               nodeID,
			Parent:           rootID,
			Label:            formatSemanticNodeLabel(meta.kind, meta.name, meta.line),
			Status:           meta.status,
			Kind:             meta.kind,
			Line:             meta.line,
			Scope:            meta.scope,
			Signature:        meta.signature,
			Identity:         meta.identity,
			SignatureChanged: meta.signatureChanged,
			BaseCode:         meta.baseCode,
			OurCode:          meta.ourCode,
			TheirCode:        meta.theirCode,
		}})
	}

	if len(semanticGraphs) > 0 {
		sg := semanticGraphs[0]
		semNodeByID := make(map[string]semantic.SemanticNode, len(sg.Nodes))
		semanticToCyID := make(map[string]string, len(sg.Nodes))
		seedQueue := make([]string, 0)
		reachable := make(map[string]struct{}, len(sg.Nodes))

		for _, node := range sg.Nodes {
			semNodeByID[node.ID] = node
			if cyID, ok := matchExistingNodeID(node, nodeIDByKey); ok {
				semanticToCyID[node.ID] = cyID
				if _, seen := reachable[node.ID]; !seen {
					reachable[node.ID] = struct{}{}
					seedQueue = append(seedQueue, node.ID)
				}
			}
		}

		// Keep unchanged nodes connected to changed/colliding nodes via CALLS
		// edges (e.g. unchanged helper methods called by a conflicted method),
		// while leaving disconnected unchanged nodes out if a full graph is passed.
		outgoing := make(map[string][]string)
		incoming := make(map[string][]string)
		for _, edge := range sg.Edges {
			if edge.Type != "CALLS" {
				continue
			}
			outgoing[edge.Source] = append(outgoing[edge.Source], edge.Target)
			incoming[edge.Target] = append(incoming[edge.Target], edge.Source)
		}
		for len(seedQueue) > 0 {
			curr := seedQueue[0]
			seedQueue = seedQueue[1:]
			for _, next := range outgoing[curr] {
				if _, ok := semNodeByID[next]; !ok {
					continue
				}
				if _, seen := reachable[next]; !seen {
					reachable[next] = struct{}{}
					seedQueue = append(seedQueue, next)
				}
			}
			for _, prev := range incoming[curr] {
				if _, ok := semNodeByID[prev]; !ok {
					continue
				}
				if _, seen := reachable[prev]; !seen {
					reachable[prev] = struct{}{}
					seedQueue = append(seedQueue, prev)
				}
			}
		}

		type pendingNode struct {
			key  string
			node semantic.SemanticNode
		}
		var unchangedNodes []pendingNode
		for _, node := range sg.Nodes {
			if _, mapped := semanticToCyID[node.ID]; mapped {
				continue
			}
			if _, keep := reachable[node.ID]; !keep {
				continue
			}
			unchangedNodes = append(unchangedNodes, pendingNode{
				key:  semanticNodeKey(node),
				node: node,
			})
		}
		sort.SliceStable(unchangedNodes, func(i, j int) bool {
			if unchangedNodes[i].key != unchangedNodes[j].key {
				return unchangedNodes[i].key < unchangedNodes[j].key
			}
			return unchangedNodes[i].node.ID < unchangedNodes[j].node.ID
		})
		for _, item := range unchangedNodes {
			nodeID := sanitizeID(rootID + "__" + item.key)
			nodeIDByKey[item.key] = nodeID
			semanticToCyID[item.node.ID] = nodeID
			_, scope, _, _, sig := parseIdentity(item.node.Identity)
			appendNode(CyNode{Data: CyNodeData{
				ID:        nodeID,
				Parent:    rootID,
				Label:     formatSemanticNodeLabel(item.node.Kind, item.node.Name, item.node.Line),
				Status:    "unchanged",
				Kind:      item.node.Kind,
				Line:      item.node.Line,
				Scope:     scope,
				Signature: sig,
				Identity:  item.node.Identity,
			}})
		}

		seenEdgeIDs := make(map[string]struct{})
		seenEdgePairs := make(map[string]struct{})
		for _, edge := range sg.Edges {
			if edge.Type != "CALLS" {
				continue
			}
			sourceNodeID, ok := semanticToCyID[edge.Source]
			if !ok {
				continue
			}
			targetNodeID, ok := semanticToCyID[edge.Target]
			if !ok {
				continue
			}
			pairKey := sourceNodeID + "\x00" + targetNodeID + "\x00" + edge.Type
			if _, exists := seenEdgePairs[pairKey]; exists {
				continue
			}
			seenEdgePairs[pairKey] = struct{}{}
			edgeID := sanitizeID(edge.ID)
			if _, exists := seenEdgeIDs[edgeID]; exists {
				continue
			}
			seenEdgeIDs[edgeID] = struct{}{}
			edges = append(edges, CyEdge{Data: CyEdgeData{
				ID:     edgeID,
				Source: sourceNodeID,
				Target: targetNodeID,
				Type:   edge.Type,
			}})
		}
	}

	sort.Slice(edges, func(i, j int) bool { return edges[i].Data.ID < edges[j].Data.ID })

	return CyGraph{Elements: CyElements{Nodes: nodes, Edges: edges}}
}

// MergeGraphs merges multiple per-file graphs into one deterministic graph,
// deduplicating nodes and edges by ID and sorting the output.
func MergeGraphs(graphs []CyGraph) CyGraph {
	merged := CyGraph{Elements: CyElements{Nodes: []CyNode{}, Edges: []CyEdge{}}}

	seenNodes := make(map[string]struct{})
	seenEdges := make(map[string]struct{})
	for _, g := range graphs {
		for _, node := range g.Elements.Nodes {
			if _, exists := seenNodes[node.Data.ID]; exists {
				continue
			}
			seenNodes[node.Data.ID] = struct{}{}
			merged.Elements.Nodes = append(merged.Elements.Nodes, node)
		}
		for _, edge := range g.Elements.Edges {
			if _, exists := seenEdges[edge.Data.ID]; exists {
				continue
			}
			seenEdges[edge.Data.ID] = struct{}{}
			merged.Elements.Edges = append(merged.Elements.Edges, edge)
		}
	}

	sort.Slice(merged.Elements.Nodes, func(i, j int) bool {
		return merged.Elements.Nodes[i].Data.ID < merged.Elements.Nodes[j].Data.ID
	})
	sort.Slice(merged.Elements.Edges, func(i, j int) bool {
		return merged.Elements.Edges[i].Data.ID < merged.Elements.Edges[j].Data.ID
	})
	return merged
}

func diffKey(item semantic.DiffItem) string {
	if item.Identity != "" {
		return item.Identity
	}
	return strings.ToLower(item.Kind) + ":" + item.Name
}

func semanticNodeKey(node semantic.SemanticNode) string {
	if node.Identity != "" {
		return node.Identity
	}
	return strings.ToLower(node.Kind) + ":" + node.Name
}

func matchExistingNodeID(node semantic.SemanticNode, nodeIDByKey map[string]string) (string, bool) {
	if cyID, ok := nodeIDByKey[semanticNodeKey(node)]; ok {
		return cyID, true
	}
	if node.Identity != "" {
		parts := strings.SplitN(node.Identity, "|", 5)
		if len(parts) == 5 {
			declKey := "decl|" + strings.Join(parts[:4], "|")
			if cyID, ok := nodeIDByKey[declKey]; ok {
				return cyID, true
			}
		} else if cyID, ok := nodeIDByKey["decl|||"+node.Kind+"|"+node.Name]; ok {
			return cyID, true
		}
	}
	return "", false
}

func formatSemanticNodeLabel(kind, name string, line int) string {
	if line > 0 {
		return fmt.Sprintf("%s: %s (L%d)", kind, name, line)
	}
	return fmt.Sprintf("%s: %s", kind, name)
}

// IncludeClassMembers ensures every callable member declared inside any class
// node in g (matched strictly by exact enclosing Scope, never line ranges) is
// present in g — including unchanged, unconnected, and conflict-free methods.
// Any CALLS edges between symbols present in the resulting graph are also kept.
func IncludeClassMembers(g CyGraph, repoRoot, fileName string, fullGraph semantic.SemanticGraph) CyGraph {
	if len(g.Elements.Nodes) == 0 || len(fullGraph.Nodes) == 0 {
		return g
	}

	rootID := "file__" + sanitizeID(graphFileKey(repoRoot, fileName))
	classScopes := make(map[string]struct{})
	seenNodeIDs := make(map[string]struct{}, len(g.Elements.Nodes))
	existingKeys := make(map[string]string, len(g.Elements.Nodes))

	for _, n := range g.Elements.Nodes {
		seenNodeIDs[n.Data.ID] = struct{}{}
		if n.Data.Identity != "" {
			existingKeys[n.Data.Identity] = n.Data.ID
			if strings.HasPrefix(n.Data.Identity, "decl|") {
				existingKeys[n.Data.Identity] = n.Data.ID
			}
		} else {
			existingKeys[strings.ToLower(n.Data.Kind)+":"+labelDisplayName(n.Data.Label)] = n.Data.ID
		}
		if isClassScopeKind(n.Data.Kind) {
			name := ""
			if n.Data.Identity != "" {
				_, _, _, name, _ = parseIdentity(n.Data.Identity)
			}
			if name == "" {
				name = labelDisplayName(n.Data.Label)
			}
			if name != "" {
				classScopes[joinScope(n.Data.Scope, name)] = struct{}{}
			}
		}
	}

	if len(classScopes) == 0 {
		return g
	}

	semToCyID := make(map[string]string, len(fullGraph.Nodes))
	for _, sn := range fullGraph.Nodes {
		if id, ok := matchExistingNodeID(sn, existingKeys); ok {
			semToCyID[sn.ID] = id
		}
	}

	type pendingMember struct {
		key   string
		scope string
		sig   string
		node  semantic.SemanticNode
	}
	var toAdd []pendingMember
	for _, sn := range fullGraph.Nodes {
		if _, mapped := semToCyID[sn.ID]; mapped {
			continue
		}
		if !isCallableKind(sn.Kind) {
			continue
		}
		_, scope, _, _, sig := parseIdentity(sn.Identity)
		if _, inClass := classScopes[scope]; !inClass {
			continue
		}
		toAdd = append(toAdd, pendingMember{
			key:   semanticNodeKey(sn),
			scope: scope,
			sig:   sig,
			node:  sn,
		})
	}

	sort.SliceStable(toAdd, func(i, j int) bool {
		if toAdd[i].key != toAdd[j].key {
			return toAdd[i].key < toAdd[j].key
		}
		return toAdd[i].node.ID < toAdd[j].node.ID
	})

	nodes := append([]CyNode(nil), g.Elements.Nodes...)
	for _, m := range toAdd {
		nodeID := sanitizeID(rootID + "__" + m.key)
		semToCyID[m.node.ID] = nodeID
		if _, exists := seenNodeIDs[nodeID]; exists {
			continue
		}
		seenNodeIDs[nodeID] = struct{}{}
		existingKeys[m.key] = nodeID
		nodes = append(nodes, CyNode{Data: CyNodeData{
			ID:        nodeID,
			Parent:    rootID,
			Label:     formatSemanticNodeLabel(m.node.Kind, m.node.Name, m.node.Line),
			Status:    "unchanged",
			Kind:      m.node.Kind,
			Line:      m.node.Line,
			Scope:     m.scope,
			Signature: m.sig,
			Identity:  m.node.Identity,
		}})
	}

	edges := append([]CyEdge(nil), g.Elements.Edges...)
	seenEdgeIDs := make(map[string]struct{}, len(edges))
	seenEdgePairs := make(map[string]struct{}, len(edges))
	for _, e := range edges {
		seenEdgeIDs[e.Data.ID] = struct{}{}
		seenEdgePairs[e.Data.Source+"\x00"+e.Data.Target+"\x00"+e.Data.Type] = struct{}{}
	}
	for _, se := range fullGraph.Edges {
		if se.Type != "CALLS" {
			continue
		}
		srcID, okS := semToCyID[se.Source]
		tgtID, okT := semToCyID[se.Target]
		if !okS || !okT {
			continue
		}
		pairKey := srcID + "\x00" + tgtID + "\x00" + se.Type
		if _, exists := seenEdgePairs[pairKey]; exists {
			continue
		}
		edgeID := sanitizeID(se.ID)
		if _, exists := seenEdgeIDs[edgeID]; exists {
			continue
		}
		seenEdgePairs[pairKey] = struct{}{}
		seenEdgeIDs[edgeID] = struct{}{}
		edges = append(edges, CyEdge{Data: CyEdgeData{
			ID:     edgeID,
			Source: srcID,
			Target: tgtID,
			Type:   se.Type,
		}})
	}

	sort.Slice(edges, func(i, j int) bool { return edges[i].Data.ID < edges[j].Data.ID })
	return CyGraph{Elements: CyElements{Nodes: nodes, Edges: edges}}
}

// ApplyRealEndLines populates EndLine on each non-file node using real
// working-tree line numbers. For class-like nodes, EndLine is the maximum of
// the parser's mapped end line and the end line of its last method in scope.
func ApplyRealEndLines(
	g CyGraph,
	endLineByIdentity map[string]int,
	endLineByDecl map[string]int,
	maxMethodEndByClass map[string]int,
) CyGraph {
	if len(g.Elements.Nodes) == 0 {
		return g
	}
	nodes := make([]CyNode, len(g.Elements.Nodes))
	copy(nodes, g.Elements.Nodes)
	for i := range nodes {
		d := &nodes[i].Data
		if d.Kind == "file" || d.Status == "file" {
			continue
		}
		endLine := 0
		if d.Identity != "" {
			if v := endLineByIdentity[d.Identity]; v > endLine {
				endLine = v
			}
			if strings.HasPrefix(d.Identity, "decl|") {
				if v := endLineByDecl[d.Identity]; v > endLine {
					endLine = v
				}
			}
		}
		if isClassScopeKind(d.Kind) {
			name := ""
			if d.Identity != "" {
				_, _, _, name, _ = parseIdentity(d.Identity)
			}
			if name == "" {
				name = labelDisplayName(d.Label)
			}
			if name != "" {
				fullScope := joinScope(d.Scope, name)
				if v := maxMethodEndByClass[fullScope]; v > endLine {
					endLine = v
				}
			}
		}
		if endLine > 0 && endLine >= d.Line {
			d.EndLine = endLine
		}
	}
	return CyGraph{Elements: CyElements{Nodes: nodes, Edges: g.Elements.Edges}}
}

func isClassScopeKind(kind string) bool {
	switch strings.ToLower(kind) {
	case "class", "struct", "interface", "enum", "trait", "module":
		return true
	default:
		return false
	}
}

func joinScope(parent, name string) string {
	switch {
	case parent == "":
		return name
	case name == "":
		return parent
	default:
		return parent + "." + name
	}
}

func labelDisplayName(label string) string {
	s := strings.TrimSpace(label)
	if idx := strings.Index(s, ":"); idx >= 0 {
		s = strings.TrimSpace(s[idx+1:])
	}
	if idx := strings.LastIndex(s, " (L"); idx >= 0 && strings.HasSuffix(s, ")") {
		s = strings.TrimSpace(s[:idx])
	}
	return s
}

func isCallableKind(kind string) bool {
	switch strings.ToLower(kind) {
	case "function", "method", "constructor":
		return true
	default:
		return false
	}
}

// parseIdentity extracts file, scope, kind, name, and signature from either a
// standard SymbolIdentity ("file|scope|kind|name|signature") or a reconciled
// declaration key ("decl|file|scope|kind|name").
func parseIdentity(identity string) (file, scope, kind, name, signature string) {
	if identity == "" {
		return "", "", "", "", ""
	}
	if strings.HasPrefix(identity, "decl|") {
		parts := strings.SplitN(identity, "|", 5)
		if len(parts) == 5 {
			return parts[1], parts[2], parts[3], parts[4], ""
		}
		return "", "", "", "", ""
	}
	parts := strings.SplitN(identity, "|", 5)
	if len(parts) == 5 {
		return parts[0], parts[1], parts[2], parts[3], parts[4]
	}
	return "", "", "", "", ""
}

type signatureChangedPair struct {
	declKey string
	our     semantic.DiffItem
	their   semantic.DiffItem
}

func findSignatureChangedPairs(diff semantic.SmartDiffResult) []signatureChangedPair {
	oursByDecl := make(map[string][]semantic.DiffItem)
	theirsByDecl := make(map[string][]semantic.DiffItem)
	collisionDecls := make(map[string]struct{})
	for _, item := range diff.Collisions {
		if dk := itemDeclarationKey(item); dk != "" {
			collisionDecls[dk] = struct{}{}
		}
	}
	for _, item := range diff.OurChanges {
		if isCallableKind(item.Kind) && (item.Type == "ADDED" || item.Type == "UPDATED") {
			if dk := itemDeclarationKey(item); dk != "" {
				oursByDecl[dk] = append(oursByDecl[dk], item)
			}
		}
	}
	for _, item := range diff.TheirChanges {
		if isCallableKind(item.Kind) && (item.Type == "ADDED" || item.Type == "UPDATED") {
			if dk := itemDeclarationKey(item); dk != "" {
				theirsByDecl[dk] = append(theirsByDecl[dk], item)
			}
		}
	}
	declKeys := make([]string, 0, len(oursByDecl))
	for dk := range oursByDecl {
		declKeys = append(declKeys, dk)
	}
	sort.Strings(declKeys)
	var pairs []signatureChangedPair
	for _, dk := range declKeys {
		if _, hasCol := collisionDecls[dk]; hasCol {
			continue
		}
		oList := oursByDecl[dk]
		tList := theirsByDecl[dk]
		if len(oList) != 1 || len(tList) != 1 {
			continue
		}
		_, _, _, _, oSig := parseIdentity(oList[0].Identity)
		_, _, _, _, tSig := parseIdentity(tList[0].Identity)
		if oSig == tSig {
			continue
		}
		pairs = append(pairs, signatureChangedPair{declKey: dk, our: oList[0], their: tList[0]})
	}
	return pairs
}

// SignatureChangedSeeds returns synthetic collision items for 2-way
// signature-changed methods (no base version) so ComputeConflictScope can
// retain their callers and callees for the UI graph.
func SignatureChangedSeeds(diff semantic.SmartDiffResult) []semantic.DiffItem {
	pairs := findSignatureChangedPairs(diff)
	if len(pairs) == 0 {
		return nil
	}
	seeds := make([]semantic.DiffItem, 0, len(pairs))
	for _, p := range pairs {
		seeds = append(seeds, semantic.DiffItem{
			Type:     "COLLISION",
			Kind:     p.our.Kind,
			Name:     p.our.Name,
			Line:     p.our.Line,
			File:     p.our.File,
			Identity: "decl|" + p.declKey,
		})
	}
	return seeds
}

func itemDeclarationKey(item semantic.DiffItem) string {
	if item.Identity != "" {
		file, scope, kind, name, _ := parseIdentity(item.Identity)
		if kind != "" || name != "" {
			return strings.Join([]string{file, scope, kind, name}, "|")
		}
	}
	if item.Kind == "" && item.Name == "" {
		return ""
	}
	return strings.Join([]string{item.File, "", item.Kind, item.Name}, "|")
}

func sanitizeID(s string) string {
	r := strings.NewReplacer("/", "_", "\\", "_", ":", "_", ".", "_", " ", "_")
	return r.Replace(s)
}

// ToDTO converts a Cytoscape graph into the flat DTO shape the API returns.
func (g CyGraph) ToDTO() GraphDTO {
	return GraphDTO{
		Nodes: g.Elements.Nodes,
		Edges: g.Elements.Edges,
	}
}
