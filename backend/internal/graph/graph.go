package graph

import (
	"fmt"
	"sort"
	"strings"

	semantic "CommitIssues/internal/semantic"
)

// ─── Cytoscape JSON structs (compound nodes) ──────────────────────────────

type CyNodeData struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	Status    string `json:"status"`
	Kind      string `json:"kind"`
	Parent    string `json:"parent,omitempty"`
	Line      int    `json:"line,omitempty"`
	BaseCode  string `json:"base_code,omitempty"`
	OurCode   string `json:"our_code,omitempty"`
	TheirCode string `json:"their_code,omitempty"`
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

	type elemMeta struct {
		kind      string
		name      string
		line      int
		status    string
		baseCode  string
		ourCode   string
		theirCode string
	}
	statusMap := map[string]elemMeta{}

	for _, item := range diff.Collisions {
		statusMap[diffKey(item)] = elemMeta{
			kind: item.Kind, name: item.Name, line: item.Line, status: "collision",
			baseCode: item.BaseContent, ourCode: item.OurContent, theirCode: item.TheirContent,
		}
	}
	for _, item := range diff.OurChanges {
		k := diffKey(item)
		if _, exists := statusMap[k]; !exists {
			statusMap[k] = elemMeta{
				kind: item.Kind, name: item.Name, line: item.Line, status: strings.ToLower(item.Type),
				baseCode: item.BaseContent, ourCode: item.OurContent, theirCode: item.TheirContent,
			}
		}
	}
	for _, item := range diff.TheirChanges {
		k := diffKey(item)
		if _, exists := statusMap[k]; !exists {
			statusMap[k] = elemMeta{
				kind: item.Kind, name: item.Name, line: item.Line, status: strings.ToLower(item.Type),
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
			ID:        nodeID,
			Parent:    rootID,
			Label:     fmt.Sprintf("%s: %s (L%d)", meta.kind, meta.name, meta.line),
			Status:    meta.status,
			Kind:      meta.kind,
			Line:      meta.line,
			BaseCode:  meta.baseCode,
			OurCode:   meta.ourCode,
			TheirCode: meta.theirCode,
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
			appendNode(CyNode{Data: CyNodeData{
				ID:     nodeID,
				Parent: rootID,
				Label:  formatSemanticNodeLabel(item.node.Kind, item.node.Name, item.node.Line),
				Status: "unchanged",
				Kind:   item.node.Kind,
				Line:   item.node.Line,
			}})
		}

		seenEdgeIDs := make(map[string]struct{})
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
