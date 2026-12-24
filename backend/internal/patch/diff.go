package patch

import (
	"fmt"
	"strings"
)

const (
	diffContextLines = 3
	myersMaxEditDist = 1024
)

type diffOpKind uint8

const (
	opEqual diffOpKind = iota
	opDelete
	opInsert
)

type diffOp struct {
	kind      diffOpKind
	line      string
	noNewline bool
}

// buildUnifiedDiff produces a minimal unified diff between original and
// proposed using a Myers O((N+M)D) line diff with common prefix/suffix
// trimming and bounded edit-distance fallback. The diff is informational and
// read-only.
func buildUnifiedDiff(filename, original, proposed string) string {
	if original == proposed {
		return "(no changes)\n"
	}

	origLines, origNL := splitDiffLines(original)
	propLines, propNL := splitDiffLines(proposed)

	ops := computeDiffOps(origLines, propLines, origNL, propNL)
	hunks := groupDiffHunks(ops, diffContextLines)
	if len(hunks) == 0 {
		return "(no changes)\n"
	}

	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("--- a/%s\n", filename))
	sb.WriteString(fmt.Sprintf("+++ b/%s\n", filename))
	for _, h := range hunks {
		sb.WriteString(fmt.Sprintf("@@ -%d,%d +%d,%d @@\n",
			h.origStart, h.origCount, h.propStart, h.propCount))
		for _, op := range h.ops {
			switch op.kind {
			case opEqual:
				sb.WriteByte(' ')
			case opDelete:
				sb.WriteByte('-')
			case opInsert:
				sb.WriteByte('+')
			}
			sb.WriteString(op.line)
			sb.WriteByte('\n')
			if op.noNewline {
				sb.WriteString("\\ No newline at end of file\n")
			}
		}
	}
	return sb.String()
}

func splitDiffLines(s string) ([]string, bool) {
	if s == "" {
		return nil, false
	}
	hasTrailingNL := strings.HasSuffix(s, "\n")
	if hasTrailingNL {
		s = s[:len(s)-1]
	}
	return strings.Split(s, "\n"), hasTrailingNL
}

func computeDiffOps(orig, prop []string, origNL, propNL bool) []diffOp {
	prefix := 0
	for prefix < len(orig) && prefix < len(prop) && orig[prefix] == prop[prefix] {
		prefix++
	}

	suffix := 0
	for suffix < len(orig)-prefix && suffix < len(prop)-prefix &&
		orig[len(orig)-1-suffix] == prop[len(prop)-1-suffix] {
		suffix++
	}

	midOrig := orig[prefix : len(orig)-suffix]
	midProp := prop[prefix : len(prop)-suffix]

	ops := make([]diffOp, 0, len(orig)+len(prop)-prefix-suffix)
	for i := 0; i < prefix; i++ {
		ops = append(ops, diffOp{kind: opEqual, line: orig[i]})
	}

	midOps := myersDiff(midOrig, midProp)
	midOps = orderDiffBlocks(midOps)
	ops = append(ops, midOps...)

	for i := len(orig) - suffix; i < len(orig); i++ {
		ops = append(ops, diffOp{kind: opEqual, line: orig[i]})
	}

	return annotateTrailingNewlines(ops, origNL, propNL, len(orig), len(prop))
}

func annotateTrailingNewlines(ops []diffOp, origNL, propNL bool, origLen, propLen int) []diffOp {
	if len(ops) == 0 || (origNL && propNL) {
		return ops
	}

	lastOrig := -1
	lastProp := -1
	for i := len(ops) - 1; i >= 0; i-- {
		if lastOrig < 0 && (ops[i].kind == opDelete || ops[i].kind == opEqual) {
			lastOrig = i
		}
		if lastProp < 0 && (ops[i].kind == opInsert || ops[i].kind == opEqual) {
			lastProp = i
		}
		if lastOrig >= 0 && lastProp >= 0 {
			break
		}
	}

	if origNL == propNL {
		// When both sides lack a trailing newline and end on the same opEqual
		// line (lastOrig == lastProp), annotate that shared line once. If one
		// side's final line is opEqual while the other side extends past it,
		// split that opEqual line so "\ No newline" attaches only to the side
		// that actually ended there.
		if !origNL && origLen > 0 && propLen > 0 && lastOrig == lastProp && lastOrig >= 0 {
			ops[lastOrig].noNewline = true
			return ops
		}
	}

	splitIdx := -1
	if !origNL && origLen > 0 && lastOrig >= 0 {
		if ops[lastOrig].kind == opEqual {
			splitIdx = lastOrig
		} else {
			ops[lastOrig].noNewline = true
		}
	}
	if !propNL && propLen > 0 && lastProp >= 0 {
		if ops[lastProp].kind == opEqual {
			splitIdx = lastProp
		} else {
			ops[lastProp].noNewline = true
		}
	}

	if splitIdx >= 0 {
		line := ops[splitIdx].line
		expanded := make([]diffOp, 0, len(ops)+1)
		expanded = append(expanded, ops[:splitIdx]...)
		expanded = append(expanded,
			diffOp{kind: opDelete, line: line, noNewline: !origNL && splitIdx == lastOrig},
			diffOp{kind: opInsert, line: line, noNewline: !propNL && splitIdx == lastProp},
		)
		expanded = append(expanded, ops[splitIdx+1:]...)
		// Re-order only the trailing non-equal run so deletions stay grouped.
		tailStart := splitIdx
		for tailStart > 0 && expanded[tailStart-1].kind != opEqual {
			tailStart--
		}
		ordered := orderDiffBlocks(expanded[tailStart:])
		ops = append(expanded[:tailStart], ordered...)
	}

	return ops
}

// myersDiff computes the shortest edit script transforming a into b. If the
// edit distance exceeds myersMaxEditDist, it falls back to replacing a with b
// directly so worst-case memory and CPU remain strictly bounded.
func myersDiff(a, b []string) []diffOp {
	n, m := len(a), len(b)
	if n == 0 && m == 0 {
		return nil
	}
	if n == 0 {
		ops := make([]diffOp, m)
		for i, line := range b {
			ops[i] = diffOp{kind: opInsert, line: line}
		}
		return ops
	}
	if m == 0 {
		ops := make([]diffOp, n)
		for i, line := range a {
			ops[i] = diffOp{kind: opDelete, line: line}
		}
		return ops
	}

	maxD := n + m
	if maxD > myersMaxEditDist {
		maxD = myersMaxEditDist
	}

	off := maxD
	v := make([]int, 2*maxD+1)
	trace := make([][]int, 0, min(maxD+1, 64))

	for d := 0; d <= maxD; d++ {
		snap := make([]int, 2*d+1)
		copy(snap, v[off-d:off+d+1])
		trace = append(trace, snap)

		for k := -d; k <= d; k += 2 {
			var x int
			if k == -d || (k != d && v[off+k-1] < v[off+k+1]) {
				x = v[off+k+1]
			} else {
				x = v[off+k-1] + 1
			}
			y := x - k
			for x < n && y < m && a[x] == b[y] {
				x++
				y++
			}
			v[off+k] = x
			if x >= n && y >= m {
				return backtrackMyers(a, b, trace)
			}
		}
	}

	// Bounded fallback for exceptionally large diffs.
	ops := make([]diffOp, 0, n+m)
	for _, line := range a {
		ops = append(ops, diffOp{kind: opDelete, line: line})
	}
	for _, line := range b {
		ops = append(ops, diffOp{kind: opInsert, line: line})
	}
	return ops
}

func backtrackMyers(a, b []string, trace [][]int) []diffOp {
	x, y := len(a), len(b)
	rev := make([]diffOp, 0, len(a)+len(b))

	for d := len(trace) - 1; d >= 0; d-- {
		snap := trace[d]
		k := x - y
		var prevK int
		if d == 0 {
			prevK = 0
		} else if k == -d || (k != d && snap[k-1+d] < snap[k+1+d]) {
			prevK = k + 1
		} else {
			prevK = k - 1
		}
		prevX := snap[prevK+d]
		prevY := prevX - prevK

		for x > prevX && y > prevY {
			x--
			y--
			rev = append(rev, diffOp{kind: opEqual, line: a[x]})
		}
		if d > 0 {
			if x == prevX {
				y--
				rev = append(rev, diffOp{kind: opInsert, line: b[y]})
			} else {
				x--
				rev = append(rev, diffOp{kind: opDelete, line: a[x]})
			}
		}
	}

	for i, j := 0, len(rev)-1; i < j; i, j = i+1, j-1 {
		rev[i], rev[j] = rev[j], rev[i]
	}
	return rev
}

// orderDiffBlocks places deletions before insertions within each contiguous
// non-equal run so unified diff output reads like git diff.
func orderDiffBlocks(ops []diffOp) []diffOp {
	out := make([]diffOp, 0, len(ops))
	for i := 0; i < len(ops); {
		if ops[i].kind == opEqual {
			out = append(out, ops[i])
			i++
			continue
		}
		var deletes, inserts []diffOp
		for i < len(ops) && ops[i].kind != opEqual {
			if ops[i].kind == opDelete {
				deletes = append(deletes, ops[i])
			} else {
				inserts = append(inserts, ops[i])
			}
			i++
		}
		out = append(out, deletes...)
		out = append(out, inserts...)
	}
	return out
}

type diffHunk struct {
	origStart, origCount int
	propStart, propCount int
	ops                  []diffOp
}

func groupDiffHunks(ops []diffOp, ctx int) []diffHunk {
	// Precompute 0-based (orig, prop) line positions at the start of every op.
	origPos := make([]int, len(ops)+1)
	propPos := make([]int, len(ops)+1)
	var changes []int
	for i, op := range ops {
		origPos[i+1] = origPos[i]
		propPos[i+1] = propPos[i]
		switch op.kind {
		case opEqual:
			origPos[i+1]++
			propPos[i+1]++
		case opDelete:
			origPos[i+1]++
			changes = append(changes, i)
		case opInsert:
			propPos[i+1]++
			changes = append(changes, i)
		}
	}
	if len(changes) == 0 {
		return nil
	}

	var hunks []diffHunk
	groupIdx := 0
	for groupIdx < len(changes) {
		first := changes[groupIdx]
		last := first
		for groupIdx+1 < len(changes) && changes[groupIdx+1]-last-1 <= 2*ctx {
			groupIdx++
			last = changes[groupIdx]
		}
		groupIdx++

		start := first - ctx
		if start < 0 {
			start = 0
		}
		end := last + ctx + 1
		if end > len(ops) {
			end = len(ops)
		}

		origCount := origPos[end] - origPos[start]
		propCount := propPos[end] - propPos[start]
		origStart := origPos[start]
		if origCount > 0 {
			origStart++
		}
		propStart := propPos[start]
		if propCount > 0 {
			propStart++
		}

		hunks = append(hunks, diffHunk{
			origStart: origStart,
			origCount: origCount,
			propStart: propStart,
			propCount: propCount,
			ops:       ops[start:end],
		})
	}
	return hunks
}
