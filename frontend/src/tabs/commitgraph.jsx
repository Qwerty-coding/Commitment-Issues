import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { API_BASE, fetchJson, isAbort } from '../lib/api'
import { computeChangedLines } from './resolveHelpers'
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Maximize2,
  Network,
  RotateCcw,
} from 'lucide-react'
import './commitgraph.css'

const DEPTH_OPTIONS = [1, 2, 3]
const CALLABLE_KINDS = new Set(['function', 'method', 'constructor'])
const CLASS_KINDS = new Set(['class', 'struct', 'interface', 'enum', 'trait', 'module'])
const CONFLICT_STATUSES = new Set(['collision', 'conflict', 'signature_changed'])
const ARROW_LEN = 8.5
const ARROW_HALF_H = 4.5
const CONNECTOR_OUT_STUB = 8
const CONNECTOR_IN_STUB = 12

function buildConnectorGeometry(sRect, tRect, canvasRect, scaleX, scaleY, srcRank, tgtRank) {
  if (srcRank < tgtRank) {
    const x1 = (sRect.right - canvasRect.left) / scaleX
    const y1 = (sRect.top + sRect.height / 2 - canvasRect.top) / scaleY
    const x2 = (tRect.left - canvasRect.left) / scaleX
    const y2 = (tRect.top + tRect.height / 2 - canvasRect.top) / scaleY
    const gap = x2 - x1
    const arrowLen = Math.min(ARROW_LEN, Math.max(4, gap * 0.4))
    const overlap = Math.min(0.75, arrowLen * 0.2)
    const xBase = x2 - arrowLen
    const avail = Math.max(0, xBase - x1)
    const outStub = Math.min(CONNECTOR_OUT_STUB, avail * 0.18)
    const inStub = Math.min(CONNECTOR_IN_STUB, avail * 0.25)
    const sx = x1 + outStub
    const tx = xBase - inStub

    let d
    if (Math.abs(y2 - y1) < 0.5) {
      d = `M ${x1} ${y2} L ${xBase + overlap} ${y2}`
    } else if (tx <= sx) {
      d = `M ${x1} ${y1} L ${xBase + overlap} ${y2}`
    } else {
      const cp = Math.max(12, (tx - sx) * 0.5)
      d = `M ${x1} ${y1} L ${sx} ${y1} C ${sx + cp} ${y1}, ${tx - cp} ${y2}, ${tx} ${y2} L ${xBase + overlap} ${y2}`
    }
    const arrowD = `M ${xBase} ${y2 - ARROW_HALF_H} L ${x2} ${y2} L ${xBase} ${y2 + ARROW_HALF_H} Z`
    return { d, arrowD }
  }

  if (srcRank > tgtRank) {
    const x1 = (sRect.left - canvasRect.left) / scaleX
    const y1 = (sRect.bottom - canvasRect.top - 10) / scaleY
    const x2 = (tRect.right - canvasRect.left) / scaleX
    const y2 = (tRect.bottom - canvasRect.top - 10) / scaleY
    const xBase = x2 + ARROW_LEN
    const overlap = 0.75
    const sx = x1 - 10
    const tx = xBase + CONNECTOR_IN_STUB
    const dropY = Math.max(y1, y2) + 44

    let d
    if (sx > tx) {
      const midX = (sx + tx) / 2
      const cx = Math.min(36, Math.max(12, (sx - tx) * 0.25))
      d = `M ${x1} ${y1} L ${sx} ${y1} C ${sx - cx} ${y1}, ${sx - cx} ${dropY}, ${midX} ${dropY} C ${tx + cx} ${dropY}, ${tx + cx} ${y2}, ${tx} ${y2} L ${xBase - overlap} ${y2}`
    } else {
      d = `M ${x1} ${y1} C ${x1 - 28} ${dropY}, ${xBase + 28} ${dropY}, ${tx} ${y2} L ${xBase - overlap} ${y2}`
    }
    const arrowD = `M ${xBase} ${y2 - ARROW_HALF_H} L ${x2} ${y2} L ${xBase} ${y2 + ARROW_HALF_H} Z`
    return { d, arrowD }
  }

  const x1 = (sRect.right - canvasRect.left) / scaleX
  const y1 = (sRect.top + sRect.height / 2 - canvasRect.top) / scaleY
  const x2 = (tRect.right - canvasRect.left) / scaleX
  const y2 = (tRect.top + tRect.height / 2 - canvasRect.top) / scaleY
  const xBase = x2 + ARROW_LEN
  const overlap = 0.75
  const sx = x1 + 10
  const tx = xBase + CONNECTOR_IN_STUB
  const loopX = Math.max(sx, tx) + 28
  const d = `M ${x1} ${y1} L ${sx} ${y1} C ${loopX} ${y1}, ${loopX} ${y2}, ${tx} ${y2} L ${xBase - overlap} ${y2}`
  const arrowD = `M ${xBase} ${y2 - ARROW_HALF_H} L ${x2} ${y2} L ${xBase} ${y2 + ARROW_HALF_H} Z`
  return { d, arrowD }
}

function normalizeNewlines(value) {
  return String(value || '').replace(/\r\n/g, '\n')
}

function sanitizeGraphId(value) {
  return String(value || '').replace(/[\\/:. ]/g, '_')
}

function parseNodeLabel(rawLabel, fallbackId) {
  const label = String(rawLabel || fallbackId || '').trim()
  const match = label.match(/^([^:]+):\s*(.+?)(?:\s+\(L(\d+)\))?$/)
  if (match) {
    return {
      parsedKind: match[1].trim(),
      displayName: match[2].trim(),
      parsedLine: match[3] ? Number(match[3]) : 0,
    }
  }
  return { parsedKind: '', displayName: label, parsedLine: 0 }
}

function normalizeStatusKey(status, signatureChanged = false) {
  const s = String(status || '').trim().toLowerCase()
  if (signatureChanged || s === 'signature_changed') return 'signature_changed'
  if (s === 'collision' || s === 'conflict') return 'conflict'
  if (s === 'added') return 'added'
  if (s === 'updated') return 'updated'
  if (s === 'deleted') return 'deleted'
  if (s === 'unchanged' || s === 'synced') return 'unchanged'
  return s || 'unknown'
}

function formatStatusLabel(statusKey) {
  switch (statusKey) {
    case 'signature_changed':
      return 'Signature changed'
    case 'conflict':
      return 'Conflict'
    case 'added':
      return 'Added'
    case 'updated':
      return 'Updated'
    case 'deleted':
      return 'Deleted'
    case 'unchanged':
      return 'Unchanged'
    default:
      return statusKey ? statusKey.charAt(0).toUpperCase() + statusKey.slice(1) : 'Unknown'
  }
}

function isFileNode(rawNode) {
  const kind = String(rawNode?.data?.kind || '').toLowerCase()
  const status = String(rawNode?.data?.status || '').toLowerCase()
  return kind === 'file' || status === 'file'
}

function formatConnectionCount(count) {
  return `${count} ${count === 1 ? 'connection' : 'connections'}`
}

function buildGraphModel(rawGraph) {
  const rawNodes = Array.isArray(rawGraph?.nodes) ? rawGraph.nodes : []
  const rawEdges = Array.isArray(rawGraph?.edges) ? rawGraph.edges : []

  const fileLabelById = new Map()
  rawNodes.forEach((n) => {
    if (isFileNode(n) && n.data?.id) {
      fileLabelById.set(n.data.id, n.data.label || n.data.id)
    }
  })

  const nodes = []
  const nodeById = new Map()
  rawNodes.forEach((n) => {
    if (!n?.data?.id || isFileNode(n)) return
    const { parsedKind, displayName, parsedLine } = parseNodeLabel(n.data.label, n.data.id)
    const rawStatusLower = String(n.data.status || '').toLowerCase()
    const signatureChanged = Boolean(n.data.signature_changed) || rawStatusLower === 'signature_changed'
    const statusKey = normalizeStatusKey(n.data.status, signatureChanged)
    const kind = n.data.kind || parsedKind || 'Symbol'
    const kindLower = kind.toLowerCase()
    const line = n.data.line || parsedLine || 0
    const file = n.data.file || fileLabelById.get(n.data.parent) || ''
    const node = {
      id: n.data.id,
      parentId: n.data.parent || '',
      file,
      rawLabel: n.data.label || n.data.id,
      displayName,
      kind,
      kindLower,
      line,
      endLine: n.data.end_line || 0,
      scope: n.data.scope || '',
      signature: n.data.signature || '',
      identity: n.data.identity || '',
      signatureChanged,
      rawStatus: n.data.status || '',
      statusKey,
      statusLabel: formatStatusLabel(statusKey),
      isConflict: signatureChanged || CONFLICT_STATUSES.has(rawStatusLower),
      isCallable: CALLABLE_KINDS.has(kindLower),
      isClass: CLASS_KINDS.has(kindLower),
      baseCode: n.data.base_code || '',
      ourCode: n.data.our_code || '',
      theirCode: n.data.their_code || '',
    }
    nodes.push(node)
    nodeById.set(node.id, node)
  })

  const incoming = new Map()
  const outgoing = new Map()
  const edges = []
  const seenPairs = new Set()
  const selfLoops = new Set()

  rawEdges.forEach((e) => {
    const src = e?.data?.source
    const tgt = e?.data?.target
    if (!src || !tgt || !nodeById.has(src) || !nodeById.has(tgt)) return
    if (src === tgt) {
      selfLoops.add(src)
      return
    }
    const pairKey = `${src}\0${tgt}`
    if (seenPairs.has(pairKey)) return
    seenPairs.add(pairKey)
    const edge = {
      id: e.data.id || pairKey,
      source: src,
      target: tgt,
      type: e.data.type || 'CALLS',
    }
    edges.push(edge)
    if (!outgoing.has(src)) outgoing.set(src, [])
    outgoing.get(src).push(tgt)
    if (!incoming.has(tgt)) incoming.set(tgt, [])
    incoming.get(tgt).push(src)
  })

  const connectionCount = (id) =>
    (incoming.get(id)?.length || 0) +
    (outgoing.get(id)?.length || 0) +
    (selfLoops.has(id) ? 1 : 0)

  const classesByScope = new Map()
  nodes.forEach((n) => {
    if (!n.isClass) return
    const fullScope = n.scope ? `${n.scope}.${n.displayName}` : n.displayName
    const key = `${n.file}\0${fullScope}`
    if (!classesByScope.has(key)) classesByScope.set(key, [])
    classesByScope.get(key).push(n.id)
  })

  const classMemberEdges = new Map()
  if (classesByScope.size > 0) {
    const addEdgeToClass = (classId, edgeKey) => {
      let set = classMemberEdges.get(classId)
      if (!set) {
        set = new Set()
        classMemberEdges.set(classId, set)
      }
      set.add(edgeKey)
    }
    const ownersByNodeId = new Map()
    nodes.forEach((n) => {
      const owners = []
      if (n.isClass) owners.push(n.id)
      if (n.scope) {
        const parts = n.scope.split('.')
        let prefix = ''
        for (let i = 0; i < parts.length; i += 1) {
          prefix = prefix ? `${prefix}.${parts[i]}` : parts[i]
          const matches = classesByScope.get(`${n.file}\0${prefix}`)
          if (matches) owners.push(...matches)
        }
      }
      if (owners.length > 0) ownersByNodeId.set(n.id, owners)
    })
    edges.forEach((edge, idx) => {
      const srcOwners = ownersByNodeId.get(edge.source)
      if (srcOwners) srcOwners.forEach((cid) => addEdgeToClass(cid, idx))
      const tgtOwners = ownersByNodeId.get(edge.target)
      if (tgtOwners) tgtOwners.forEach((cid) => addEdgeToClass(cid, idx))
    })
    selfLoops.forEach((id) => {
      const owners = ownersByNodeId.get(id)
      if (owners) owners.forEach((cid) => addEdgeToClass(cid, `self\0${id}`))
    })
  }

  const selectorConnectionCount = (id) => {
    const node = nodeById.get(id)
    if (node?.isClass) {
      return classMemberEdges.get(id)?.size || 0
    }
    return connectionCount(id)
  }

  return {
    nodes,
    nodeById,
    edges,
    incoming,
    outgoing,
    selfLoops,
    connectionCount,
    selectorConnectionCount,
  }
}

function getClassMethods(classNode, model) {
  if (!classNode?.isClass) return []
  const classFullScope = classNode.scope
    ? `${classNode.scope}.${classNode.displayName}`
    : classNode.displayName
  return model.nodes
    .filter(
      (n) =>
        n.isCallable &&
        n.id !== classNode.id &&
        n.scope === classFullScope &&
        (!classNode.file || !n.file || n.file === classNode.file),
    )
    .sort((a, b) => {
      if (a.line !== b.line) {
        if (a.line === 0) return 1
        if (b.line === 0) return -1
        return a.line - b.line
      }
      return a.displayName.localeCompare(b.displayName)
    })
}

function findMatchingAnalysis(analysisList, file) {
  if (!Array.isArray(analysisList) || !file) return null
  return (
    analysisList.find((a) => a?.file === file) ||
    analysisList.find(
      (a) => a?.file && (file.endsWith(`/${a.file}`) || a.file.endsWith(`/${file}`)),
    ) ||
    null
  )
}

function buildElementIdentity(el) {
  if (!el) return ''
  if (!el.file && !el.scope && !el.signature) {
    return `${el.kind}:${el.name}`
  }
  return `${el.file || ''}|${el.scope || ''}|${el.kind || ''}|${el.name || ''}|${el.signature || ''}`
}

function enrichNodeFromAnalysis(node, analysisList) {
  const empty = {
    scope: node?.scope || '',
    signature: node?.signature || '',
    endLine: node?.endLine > (node?.line || 0) ? node.endLine : 0,
    astContent: '',
    matchedCollision: null,
    matchedRegion: null,
    overlappingRegionCount: 0,
    resolveHref: node?.file ? `/resolve?file=${encodeURIComponent(node.file)}` : '/resolve',
    resolveExact: false,
    resolveLabel: node?.isConflict ? 'Open in Resolve' : 'Open file in Resolve',
  }
  if (!node) return empty

  const analysis = findMatchingAnalysis(analysisList, node.file)
  if (!analysis) {
    if (node.isConflict) {
      const params = new URLSearchParams()
      if (node.file) params.set('file', node.file)
      if (node.displayName) params.set('collision', node.displayName)
      return {
        ...empty,
        resolveHref: `/resolve?${params.toString()}`,
        resolveExact: Boolean(node.file && node.displayName),
      }
    }
    return empty
  }

  const astBuckets = [
    analysis.ourAst || analysis.OurAST,
    analysis.theirAst || analysis.TheirAST,
    analysis.baseAst || analysis.BaseAST,
  ]
  const astElements = []
  astBuckets.forEach((ast) => {
    if (!ast) return
    ;(ast.functions || []).forEach((el) => astElements.push(el))
    ;(ast.variables || []).forEach((el) => astElements.push(el))
  })

  const matchById = (identity) => {
    if (!identity) return false
    if (node.identity && node.identity === identity) return true
    const sanitized = sanitizeGraphId(identity)
    return node.id.endsWith(`__${sanitized}`) || node.id === identity
  }

  const astMatch =
    astElements.find((el) => matchById(buildElementIdentity(el))) ||
    astElements.find(
      (el) =>
        el.name === node.displayName &&
        String(el.kind || '').toLowerCase() === node.kindLower &&
        (!node.scope || el.scope === node.scope) &&
        node.line > 0 &&
        el.line === node.line,
    ) ||
    astElements.find(
      (el) =>
        el.name === node.displayName &&
        String(el.kind || '').toLowerCase() === node.kindLower &&
        (!node.scope || el.scope === node.scope),
    ) ||
    null

  const collisions = Array.isArray(analysis?.smartDiff?.collisions)
    ? analysis.smartDiff.collisions
    : []
  const matchedCollision =
    collisions.find((c) => matchById(c.identity)) ||
    collisions.find(
      (c) =>
        c.name === node.displayName &&
        String(c.kind || '').toLowerCase() === node.kindLower &&
        node.line > 0 &&
        c.line === node.line,
    ) ||
    collisions.find(
      (c) =>
        c.name === node.displayName &&
        String(c.kind || '').toLowerCase() === node.kindLower,
    ) ||
    null

  const regions = Array.isArray(analysis?.conflictRegions) ? analysis.conflictRegions : []
  const nodeStart = node.line || astMatch?.line || 0
  let nodeEnd = node.endLine || nodeStart
  if (!node.endLine && astMatch?.endLine && astMatch.line && astMatch.endLine >= astMatch.line) {
    const span = astMatch.endLine - astMatch.line
    nodeEnd = nodeStart + span
  }

  const normOurs = normalizeNewlines(node.ourCode || astMatch?.content).trim()
  const normTheirs = normalizeNewlines(node.theirCode).trim()
  const normBase = normalizeNewlines(node.baseCode).trim()

  const contentMatches = regions.filter((region) => {
    const rOurs = normalizeNewlines(region.ours).trim()
    const rTheirs = normalizeNewlines(region.theirs).trim()
    const rBase = normalizeNewlines(region.base).trim()
    const oursHit =
      rOurs && normOurs && (normOurs.includes(rOurs) || rOurs.includes(normOurs))
    const theirsHit =
      rTheirs && normTheirs && (normTheirs.includes(rTheirs) || rTheirs.includes(normTheirs))
    const baseHit =
      rBase && normBase && (normBase.includes(rBase) || rBase.includes(normBase))
    return Boolean(oursHit || theirsHit || baseHit)
  })

  const rangeMatches =
    nodeStart > 0
      ? regions.filter(
          (region) =>
            region.startLine > 0 &&
            region.endLine >= region.startLine &&
            region.startLine <= nodeEnd &&
            region.endLine >= nodeStart,
        )
      : []

  const candidateRegions = contentMatches.length > 0 ? contentMatches : rangeMatches
  let matchedRegion = null
  if (candidateRegions.length === 1) {
    matchedRegion = candidateRegions[0]
  } else if (candidateRegions.length > 1) {
    matchedRegion = [...candidateRegions].sort((a, b) => {
      const aDist = Math.abs((a.startLine || 0) - nodeStart)
      const bDist = Math.abs((b.startLine || 0) - nodeStart)
      if (aDist !== bDist) return aDist - bDist
      return (a.index || 0) - (b.index || 0)
    })[0]
  }

  let resolveHref = node.file ? `/resolve?file=${encodeURIComponent(node.file)}` : '/resolve'
  let resolveExact = false
  let resolveLabel = 'Open file in Resolve'

  if (matchedRegion && (node.isConflict || matchedCollision)) {
    resolveHref = `/resolve?file=${encodeURIComponent(analysis.file)}&region=${encodeURIComponent(String(matchedRegion.index))}`
    resolveExact = true
    resolveLabel = 'Open in Resolve'
  } else if (matchedCollision) {
    const colKey = matchedCollision.identity || matchedCollision.name
    resolveHref = `/resolve?file=${encodeURIComponent(analysis.file)}&collision=${encodeURIComponent(colKey)}`
    resolveExact = true
    resolveLabel = 'Open in Resolve'
  } else if (node.isConflict) {
    const params = new URLSearchParams()
    if (analysis.file) params.set('file', analysis.file)
    if (node.displayName) params.set('collision', node.displayName)
    resolveHref = `/resolve?${params.toString()}`
    resolveExact = true
    resolveLabel = 'Open in Resolve'
  }

  return {
    scope: node.scope || astMatch?.scope || '',
    signature: node.signature || astMatch?.signature || '',
    endLine: nodeEnd > nodeStart ? nodeEnd : 0,
    astContent: astMatch?.content || '',
    matchedCollision,
    matchedRegion,
    overlappingRegionCount: candidateRegions.length,
    resolveHref,
    resolveExact,
    resolveLabel,
  }
}

function collectDirectionalLayers(rootId, adjacency, maxDepth, nodeById) {
  const levels = []
  const visited = new Set([rootId])
  let frontier = [rootId]

  for (let depth = 1; depth <= maxDepth; depth++) {
    const nextIds = []
    frontier.forEach((id) => {
      const neighbors = adjacency.get(id) || []
      neighbors.forEach((neighborId) => {
        if (visited.has(neighborId) || !nodeById.has(neighborId)) return
        visited.add(neighborId)
        nextIds.push(neighborId)
      })
    })
    if (nextIds.length === 0) break
    nextIds.sort((a, b) => {
      const na = nodeById.get(a)
      const nb = nodeById.get(b)
      const nameCmp = na.displayName.localeCompare(nb.displayName)
      if (nameCmp !== 0) return nameCmp
      return na.id.localeCompare(nb.id)
    })
    levels.push({ depth, ids: nextIds })
    frontier = nextIds
  }

  return levels
}

function pickInitialNodeId(model, queryParams) {
  const requestedId = queryParams.get('id') || queryParams.get('node') || ''
  const requestedFile = queryParams.get('file') || ''

  if (requestedId && model.nodeById.has(requestedId)) {
    return requestedId
  }
  if (requestedFile) {
    const fileConflicts = model.nodes.filter(
      (n) => n.isConflict && (n.file === requestedFile || n.file.endsWith(`/${requestedFile}`)),
    )
    const connected = fileConflicts.find((n) => model.connectionCount(n.id) > 0)
    if (connected) return connected.id
    if (fileConflicts.length > 0) return fileConflicts[0].id
  }

  const conflicts = model.nodes.filter((n) => n.isConflict)
  const connectedCallableConflict = conflicts.find(
    (n) => n.isCallable && model.connectionCount(n.id) > 0,
  )
  if (connectedCallableConflict) return connectedCallableConflict.id

  const connectedConflict = conflicts.find((n) => model.connectionCount(n.id) > 0)
  if (connectedConflict) return connectedConflict.id

  const callableConflict = conflicts.find((n) => n.isCallable)
  if (callableConflict) return callableConflict.id

  if (conflicts.length > 0) return conflicts[0].id

  const connectedAny = model.nodes.find((n) => model.connectionCount(n.id) > 0)
  if (connectedAny) return connectedAny.id

  return model.nodes[0]?.id || ''
}

function getAvailableCodeTabs(node, enrichment) {
  const tabs = []
  if (node?.ourCode) tabs.push({ key: 'ours', label: 'Ours', code: node.ourCode })
  if (node?.theirCode) tabs.push({ key: 'theirs', label: 'Theirs', code: node.theirCode })
  if (node?.baseCode) tabs.push({ key: 'base', label: 'Base', code: node.baseCode })
  if (tabs.length === 0 && enrichment?.astContent) {
    tabs.push({ key: 'current', label: 'Current', code: enrichment.astContent })
  }
  return tabs
}

function StatusBadge({ statusKey, label, size = 'sm' }) {
  return (
    <span className={`cg-status-badge cg-status-${statusKey} cg-status-${size}`}>
      {label}
    </span>
  )
}

function SideBySideDiff({ node, fallbackContent, compact = false }) {
  const ours = node?.ourCode || ''
  const theirs = node?.theirCode || ''
  const base = node?.baseCode || ''

  const hasOursOrTheirs = Boolean(ours || theirs)
  const { oursChanged, theirsChanged } = useMemo(
    () => (hasOursOrTheirs ? computeChangedLines(ours, theirs, base) : { oursChanged: new Set(), theirsChanged: new Set() }),
    [hasOursOrTheirs, ours, theirs, base],
  )

  if (!hasOursOrTheirs) {
    const fallback = base || fallbackContent || ''
    if (!fallback) {
      return (
        <div className="cg-diff-empty">
          No Ours vs Theirs code diff is available for <strong>{node.displayName}</strong>.
        </div>
      )
    }
    return (
      <div className="cg-diff-single">
        <div className="cg-diff-pane-header">
          <span>{base ? 'Base' : 'Current code'}</span>
        </div>
        <pre className="cg-diff-pre">{fallback}</pre>
      </div>
    )
  }

  const oursLines = ours ? String(ours).split('\n') : []
  const theirsLines = theirs ? String(theirs).split('\n') : []

  const renderLines = (lines, changedSet, emptyText) => {
    if (lines.length === 0) {
      return <div className="cg-diff-pane-empty">{emptyText}</div>
    }
    return (
      <div className="cg-diff-lines" role="presentation">
        {lines.map((line, idx) => (
          <div
            key={idx}
            className={`cg-diff-line${changedSet.has(idx) ? ' is-changed' : ''}`}
          >
            <span className="cg-diff-gutter">{idx + 1}</span>
            <span className="cg-diff-text">{line || ' '}</span>
          </div>
        ))}
      </div>
    )
  }

  return (
    <div
      className={`cg-diff-grid${compact ? ' is-compact' : ''}`}
      role="region"
      aria-label="Ours vs Theirs diff"
    >
      <div className="cg-diff-pane">
        <div className="cg-diff-pane-header">
          <span>Ours</span>
        </div>
        {renderLines(oursLines, oursChanged, 'Not present on ours')}
      </div>
      <div className="cg-diff-pane">
        <div className="cg-diff-pane-header">
          <span>Theirs</span>
        </div>
        {renderLines(theirsLines, theirsChanged, 'Not present on theirs')}
      </div>
    </div>
  )
}

function ClassMethodsList({ classNode, methods, model, onSelectMethod, compact = false }) {
  if (!classNode?.isClass) return null
  return (
    <div
      className={`cg-class-methods${compact ? ' is-compact' : ''}`}
      role="region"
      aria-label={`Methods in ${classNode.displayName}`}
    >
      <div className="cg-class-methods-header">
        <span>Methods in {classNode.displayName} ({methods.length})</span>
      </div>
      {methods.length === 0 ? (
        <div className="cg-class-methods-empty">
          No methods for this class are in the current graph.
        </div>
      ) : (
        <ul className="cg-class-methods-list">
          {methods.map((method) => {
            const count = model.connectionCount(method.id)
            return (
              <li key={method.id}>
                <button
                  type="button"
                  className={`cg-method-row${method.isConflict ? ' is-conflict' : ''}`}
                  onClick={() => onSelectMethod(method.id)}
                >
                  <span className="cg-method-main">
                    <span className="cg-method-name cg-mono">{method.displayName}</span>
                    {method.line > 0 && (
                      <span className="cg-method-line cg-mono">L{method.line}</span>
                    )}
                  </span>
                  <span className="cg-method-meta">
                    <span className="cg-method-count">{formatConnectionCount(count)}</span>
                    <StatusBadge statusKey={method.statusKey} label={method.statusLabel} />
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

function Commitgraph() {
  const location = useLocation()
  const [rawGraph, setRawGraph] = useState(null)
  const [analysisList, setAnalysisList] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [depth, setDepth] = useState(1)
  const [selectedRootId, setSelectedRootId] = useState('')
  const [inspectedId, setInspectedId] = useState('')
  const [codeTab, setCodeTab] = useState('ours')
  const [fitScale, setFitScale] = useState(1)
  const [connectors, setConnectors] = useState({ width: 0, height: 0, paths: [] })

  const stageRef = useRef(null)
  const canvasRef = useRef(null)
  const flowGridRef = useRef(null)
  const nodeRefs = useRef(new Map())

  // Lock page scrolling while Graph is active so everything fits in the viewport.
  useEffect(() => {
    document.documentElement.classList.add('graph-active')
    document.body.classList.add('graph-active')
    return () => {
      document.documentElement.classList.remove('graph-active')
      document.body.classList.remove('graph-active')
    }
  }, [])

  useEffect(() => {
    const onRefresh = () => setReloadKey((k) => k + 1)
    window.addEventListener('ci:refresh-analysis', onRefresh)
    return () => window.removeEventListener('ci:refresh-analysis', onRefresh)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    let active = true

    Promise.allSettled([
      fetchJson(`${API_BASE}/api/graph`, { signal: controller.signal }),
      fetchJson(`${API_BASE}/api/analysis`, { signal: controller.signal }),
    ]).then(([graphResult, analysisResult]) => {
      if (!active || controller.signal.aborted) return
      if (graphResult.status === 'fulfilled') {
        setRawGraph(graphResult.value?.data || { nodes: [], edges: [] })
        setError('')
      } else if (!isAbort(graphResult.reason)) {
        console.error('Error loading graph:', graphResult.reason)
        setError(graphResult.reason?.message || 'Failed to load graph.')
      }

      if (analysisResult.status === 'fulfilled' && analysisResult.value?.data) {
        const raw = analysisResult.value.data
        setAnalysisList(Array.isArray(raw) ? raw : [raw])
      } else if (analysisResult.status === 'rejected' && !isAbort(analysisResult.reason)) {
        console.warn('Could not load analysis metadata for Graph:', analysisResult.reason)
        setAnalysisList([])
      }
      setLoading(false)
    })

    return () => {
      active = false
      controller.abort()
    }
  }, [reloadKey])

  const model = useMemo(() => buildGraphModel(rawGraph), [rawGraph])

  const initialNodeId = useMemo(
    () => pickInitialNodeId(model, new URLSearchParams(location.search)),
    [model, location.search],
  )

  const activeRootId = model.nodeById.has(selectedRootId) ? selectedRootId : initialNodeId
  const activeInspectedId = model.nodeById.has(inspectedId) ? inspectedId : activeRootId

  const selectorGroups = useMemo(() => {
    const sortNodes = (a, b) => {
      const aCount = model.selectorConnectionCount(a.id)
      const bCount = model.selectorConnectionCount(b.id)
      const aConnected = aCount > 0 ? 1 : 0
      const bConnected = bCount > 0 ? 1 : 0
      if (aConnected !== bConnected) return bConnected - aConnected
      if (aCount !== bCount) return bCount - aCount
      const nameCmp = a.displayName.localeCompare(b.displayName)
      if (nameCmp !== 0) return nameCmp
      const fileCmp = a.file.localeCompare(b.file)
      if (fileCmp !== 0) return fileCmp
      return a.id.localeCompare(b.id)
    }
    const conflicts = model.nodes.filter((n) => n.isConflict).sort(sortNodes)
    const others = model.nodes.filter((n) => !n.isConflict).sort(sortNodes)
    return { conflicts, others }
  }, [model])

  const neighborhood = useMemo(() => {
    const center = model.nodeById.get(activeRootId) || null
    if (!center) {
      return {
        center: null,
        callerLevels: [],
        calleeLevels: [],
        visibleIds: new Set(),
        visibleEdges: [],
        directCallers: [],
        directCallees: [],
        hasConnections: false,
        hasSelfLoop: false,
      }
    }

    const callerLevels = collectDirectionalLayers(center.id, model.incoming, depth, model.nodeById)
    const calleeLevels = collectDirectionalLayers(center.id, model.outgoing, depth, model.nodeById)

    const visibleIds = new Set([center.id])
    const rankById = new Map([[center.id, 0]])
    callerLevels.forEach((lvl) => {
      lvl.ids.forEach((id) => {
        visibleIds.add(id)
        rankById.set(id, -lvl.depth)
      })
    })
    calleeLevels.forEach((lvl) => {
      lvl.ids.forEach((id) => {
        if (!visibleIds.has(id)) {
          visibleIds.add(id)
          rankById.set(id, lvl.depth)
        }
      })
    })

    const visibleEdges = model.edges.filter(
      (e) => visibleIds.has(e.source) && visibleIds.has(e.target),
    )
    const directCallers = model.incoming.get(center.id) || []
    const directCallees = model.outgoing.get(center.id) || []
    const hasSelfLoop = model.selfLoops.has(center.id)
    const hasConnections = directCallers.length > 0 || directCallees.length > 0 || hasSelfLoop

    return {
      center,
      callerLevels,
      calleeLevels,
      visibleIds,
      visibleEdges,
      rankById,
      directCallers,
      directCallees,
      hasConnections,
      hasSelfLoop,
    }
  }, [model, activeRootId, depth])

  const centerClassMethods = useMemo(
    () => getClassMethods(neighborhood.center, model),
    [neighborhood.center, model],
  )

  const inspectedNode = model.nodeById.get(activeInspectedId) || neighborhood.center
  const inspectedClassMethods = useMemo(
    () => getClassMethods(inspectedNode, model),
    [inspectedNode, model],
  )
  const inspectedEnrichment = useMemo(
    () => enrichNodeFromAnalysis(inspectedNode, analysisList),
    [inspectedNode, analysisList],
  )
  const centerEnrichment = useMemo(
    () => enrichNodeFromAnalysis(neighborhood.center, analysisList),
    [neighborhood.center, analysisList],
  )

  const codeTabs = useMemo(
    () => getAvailableCodeTabs(inspectedNode, inspectedEnrichment),
    [inspectedNode, inspectedEnrichment],
  )
  const activeCodeTab = useMemo(
    () => codeTabs.find((t) => t.key === codeTab) || codeTabs[0] || null,
    [codeTabs, codeTab],
  )

  const inspectedDirectCallers = inspectedNode ? model.incoming.get(inspectedNode.id) || [] : []
  const inspectedDirectCallees = inspectedNode ? model.outgoing.get(inspectedNode.id) || [] : []

  const showDiffView = Boolean(
    neighborhood.center &&
      (!neighborhood.hasConnections || neighborhood.center.kindLower === 'variable'),
  )

  const measureAndFit = useCallback(() => {
    if (showDiffView || !neighborhood.hasConnections) {
      setConnectors((prev) => (prev.paths.length === 0 ? prev : { width: 0, height: 0, paths: [] }))
      return
    }
    const stageEl = stageRef.current
    const canvasEl = canvasRef.current
    const flowGridEl = flowGridRef.current
    if (!stageEl || !canvasEl || !flowGridEl) return

    // Measure unscaled layout size from the in-flow grid element so the
    // absolute SVG overlay can never inflate scrollWidth/scrollHeight.
    const stageW = stageEl.clientWidth
    const stageH = stageEl.clientHeight
    const naturalW = flowGridEl.offsetWidth
    const naturalH = flowGridEl.offsetHeight

    if (stageW > 0 && stageH > 0 && naturalW > 0 && naturalH > 0) {
      const pad = 32
      const nextScale = Math.min(1, (stageW - pad) / naturalW, (stageH - pad) / naturalH)
      const clamped = Math.max(0.35, Number(nextScale.toFixed(3)))
      setFitScale((prev) => (Math.abs(prev - clamped) < 0.005 ? prev : clamped))
    }

    const canvasRect = canvasEl.getBoundingClientRect()
    if (canvasRect.width <= 0 || canvasRect.height <= 0 || naturalW <= 0 || naturalH <= 0) {
      setConnectors({ width: 0, height: 0, paths: [] })
      return
    }
    const scaleX = canvasRect.width / naturalW
    const scaleY = canvasRect.height / naturalH

    const paths = []
    neighborhood.visibleEdges.forEach((edge) => {
      const srcEl = nodeRefs.current.get(edge.source)
      const tgtEl = nodeRefs.current.get(edge.target)
      if (!srcEl || !tgtEl) return
      const sRect = srcEl.getBoundingClientRect()
      const tRect = tgtEl.getBoundingClientRect()
      const srcRank = neighborhood.rankById?.get(edge.source) ?? 0
      const tgtRank = neighborhood.rankById?.get(edge.target) ?? 0

      const geom = buildConnectorGeometry(sRect, tRect, canvasRect, scaleX, scaleY, srcRank, tgtRank)
      const touchesInspected =
        edge.source === activeInspectedId || edge.target === activeInspectedId
      paths.push({
        id: edge.id,
        d: geom.d,
        arrowD: geom.arrowD,
        isCycle: srcRank >= tgtRank,
        highlighted: touchesInspected,
      })
    })

    setConnectors((prev) => {
      if (
        prev.width === naturalW &&
        prev.height === naturalH &&
        prev.paths.length === paths.length &&
        prev.paths.every(
          (p, i) =>
            p.id === paths[i].id &&
            p.d === paths[i].d &&
            p.arrowD === paths[i].arrowD &&
            p.isCycle === paths[i].isCycle &&
            p.highlighted === paths[i].highlighted,
        )
      ) {
        return prev
      }
      return { width: naturalW, height: naturalH, paths }
    })
  }, [neighborhood, activeInspectedId, showDiffView])

  useLayoutEffect(() => {
    const rafId = requestAnimationFrame(() => measureAndFit())
    return () => cancelAnimationFrame(rafId)
  }, [measureAndFit, fitScale, activeRootId, depth, neighborhood.visibleIds, model])

  useEffect(() => {
    if (showDiffView || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => measureAndFit())
    const stageEl = stageRef.current
    const canvasEl = canvasRef.current
    const flowGridEl = flowGridRef.current
    if (stageEl) observer.observe(stageEl)
    if (canvasEl) observer.observe(canvasEl)
    if (flowGridEl) observer.observe(flowGridEl)
    nodeRefs.current.forEach((el) => {
      if (el) observer.observe(el)
    })
    return () => observer.disconnect()
  }, [measureAndFit, showDiffView, neighborhood.visibleIds])

  const handleSelectConflict = (nodeId) => {
    setSelectedRootId(nodeId)
    setInspectedId(nodeId)
  }

  const handleInspectNode = (nodeId) => {
    setInspectedId(nodeId)
  }

  const handleCenterOnNode = (nodeId) => {
    setSelectedRootId(nodeId)
    setInspectedId(nodeId)
  }

  const setNodeRef = (id) => (el) => {
    if (el) nodeRefs.current.set(id, el)
    else nodeRefs.current.delete(id)
  }

  const renderNodeCard = (node, role) => {
    const isInspected = node.id === activeInspectedId
    const isCenter = role === 'center'
    const callerCount = model.incoming.get(node.id)?.length || 0
    const calleeCount = model.outgoing.get(node.id)?.length || 0
    const accessibleLabel = `${node.displayName}, ${node.kind}, ${node.statusLabel}${node.line ? `, line ${node.line}` : ''}`

    return (
      <button
        key={node.id}
        ref={setNodeRef(node.id)}
        type="button"
        className={`cg-node-card cg-node-${role} cg-node-status-${node.statusKey}${isInspected ? ' is-inspected' : ''}`}
        onClick={() => handleInspectNode(node.id)}
        onDoubleClick={() => handleCenterOnNode(node.id)}
        aria-pressed={isInspected}
        aria-label={accessibleLabel}
        title={isCenter ? node.rawLabel : `${node.rawLabel} — click to inspect, double-click to center`}
      >
        <div className="cg-node-top-row">
          <span className="cg-kind-tag">{node.kind}</span>
          <StatusBadge statusKey={node.statusKey} label={node.statusLabel} />
        </div>
        <div className="cg-node-name">{node.displayName}</div>
        <div className="cg-node-meta">
          {node.line > 0 && <span className="cg-mono">L{node.line}</span>}
          {isCenter && (
            <span>
              {callerCount} {callerCount === 1 ? 'caller' : 'callers'} · {calleeCount}{' '}
              {calleeCount === 1 ? 'callee' : 'callees'}
            </span>
          )}
          {!isCenter && node.file && <span className="cg-node-file">{node.file}</span>}
        </div>
      </button>
    )
  }

  if (loading) {
    return (
      <div className="cg-page">
        <div className="cg-state-card">
          <Network size={20} aria-hidden="true" />
          <h2>Loading Dependency Graph…</h2>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="cg-page">
        <div className="cg-state-card cg-state-error" role="alert">
          <AlertCircle size={20} aria-hidden="true" />
          <h2>Could not load graph</h2>
          <p>{error}</p>
          <button
            type="button"
            className="cg-btn"
            onClick={() => {
              setLoading(true)
              setError('')
              setReloadKey((k) => k + 1)
            }}
          >
            <RotateCcw size={14} aria-hidden="true" />
            Retry
          </button>
        </div>
      </div>
    )
  }

  if (!neighborhood.center) {
    return (
      <div className="cg-page">
        <div className="cg-state-card">
          <Network size={20} aria-hidden="true" />
          <h2>No graph data available</h2>
          <p>Run conflict analysis to populate the call graph.</p>
        </div>
      </div>
    )
  }

  const orderedCallerLevels = [...neighborhood.callerLevels].reverse()
  const totalCallersShown = neighborhood.callerLevels.reduce((acc, l) => acc + l.ids.length, 0)
  const totalCalleesShown = neighborhood.calleeLevels.reduce((acc, l) => acc + l.ids.length, 0)
  const formatOptionLabel = (n) =>
    `[${n.statusLabel}] ${n.displayName}${n.file ? ` — ${n.file}` : ''} (${formatConnectionCount(model.selectorConnectionCount(n.id))})`

  return (
    <div className="cg-page">
      <header className="cg-toolbar">
        <div className="cg-toolbar-title">
          <Network size={18} className="cg-brand-icon" aria-hidden="true" />
          <h1>Dependency Graph</h1>
          <label className="cg-selector-wrap">
            <span className="cg-sr-only">Selected conflict or symbol</span>
            <select
              className="cg-selector"
              aria-label="Selected conflict"
              title={formatOptionLabel(neighborhood.center)}
              value={activeRootId}
              onChange={(e) => handleSelectConflict(e.target.value)}
            >
              {selectorGroups.conflicts.length > 0 && (
                <optgroup label="Conflicts">
                  {selectorGroups.conflicts.map((n) => {
                    const label = formatOptionLabel(n)
                    return (
                      <option key={n.id} value={n.id} title={label}>
                        {label}
                      </option>
                    )
                  })}
                </optgroup>
              )}
              {selectorGroups.others.length > 0 && (
                <optgroup label="Other symbols">
                  {selectorGroups.others.map((n) => {
                    const label = formatOptionLabel(n)
                    return (
                      <option key={n.id} value={n.id} title={label}>
                        {label}
                      </option>
                    )
                  })}
                </optgroup>
              )}
            </select>
          </label>
        </div>

        <div className="cg-toolbar-controls">
          <div className="cg-depth-control" role="group" aria-label="Call depth">
            <span className="cg-control-label">Depth</span>
            {DEPTH_OPTIONS.map((opt) => (
              <button
                key={opt}
                type="button"
                className={`cg-depth-btn${depth === opt ? ' active' : ''}`}
                aria-pressed={depth === opt}
                onClick={() => setDepth(opt)}
              >
                {opt}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="cg-btn"
            onClick={measureAndFit}
            disabled={showDiffView}
            title="Fit graph to screen"
          >
            <Maximize2 size={14} aria-hidden="true" />
            <span>Fit ({Math.round(fitScale * 100)}%)</span>
          </button>
        </div>
      </header>

      <div className="cg-workspace">
        <section
          ref={stageRef}
          className="cg-stage"
          role="region"
          aria-label="Call flow graph"
        >
          {!showDiffView ? (
            <div className="cg-stage-flow-wrap">
              <div className="cg-stage-viewport">
                <div
                  ref={canvasRef}
                  className="cg-canvas"
                  style={{ transform: `scale(${fitScale})` }}
                >
                  {connectors.paths.length > 0 && connectors.width > 0 && connectors.height > 0 && (
                    <svg
                      className="cg-connectors"
                      viewBox={`0 0 ${connectors.width} ${connectors.height}`}
                      aria-hidden="true"
                    >
                      {connectors.paths.map((path) => (
                        <g key={path.id}>
                          <path
                            d={path.d}
                            className={`cg-connector-path${path.isCycle ? ' is-cycle' : ''}${path.highlighted ? ' is-highlighted' : ''}`}
                          />
                          <path
                            d={path.arrowD}
                            className={`cg-connector-arrow${path.highlighted ? ' is-highlighted' : ''}`}
                          />
                        </g>
                      ))}
                    </svg>
                  )}

                  <div ref={flowGridRef} className="cg-flow-grid">
                    <div className="cg-side-col cg-callers-col" aria-label="Callers">
                      <div className="cg-col-header">
                        <ArrowLeft size={13} aria-hidden="true" />
                        <span>Callers ({totalCallersShown})</span>
                      </div>
                      {orderedCallerLevels.length > 0 ? (
                        <div className="cg-depth-lanes">
                          {orderedCallerLevels.map((lvl) => (
                            <div key={`in-${lvl.depth}`} className="cg-lane">
                              {depth > 1 && (
                                <div className="cg-lane-label">Depth {lvl.depth}</div>
                              )}
                              {lvl.ids.map((id) =>
                                renderNodeCard(model.nodeById.get(id), 'caller'),
                              )}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="cg-col-empty">No callers</div>
                      )}
                    </div>

                    <div className="cg-center-col" aria-label="Selected function">
                      <div className="cg-col-header">
                        <span>Selected</span>
                      </div>
                      {renderNodeCard(neighborhood.center, 'center')}
                      {neighborhood.hasSelfLoop && (
                        <div className="cg-self-loop-pill">Calls itself (recursive)</div>
                      )}
                    </div>

                    <div className="cg-side-col cg-callees-col" aria-label="Callees">
                      <div className="cg-col-header">
                        <span>Callees ({totalCalleesShown})</span>
                        <ArrowRight size={13} aria-hidden="true" />
                      </div>
                      {neighborhood.calleeLevels.length > 0 ? (
                        <div className="cg-depth-lanes">
                          {neighborhood.calleeLevels.map((lvl) => (
                            <div key={`out-${lvl.depth}`} className="cg-lane">
                              {depth > 1 && (
                                <div className="cg-lane-label">Depth {lvl.depth}</div>
                              )}
                              {lvl.ids.map((id) =>
                                renderNodeCard(model.nodeById.get(id), 'callee'),
                              )}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="cg-col-empty">No callees</div>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {neighborhood.center.isClass && (
                <div className="cg-flow-class-dock">
                  <ClassMethodsList
                    classNode={neighborhood.center}
                    methods={centerClassMethods}
                    model={model}
                    onSelectMethod={handleCenterOnNode}
                  />
                </div>
              )}
            </div>
          ) : (
            <div className="cg-stage-detail">
              <div className="cg-detail-focus-bar">
                <div className="cg-detail-focus-title">
                  <span className="cg-kind-tag">{neighborhood.center.kind}</span>
                  <StatusBadge
                    statusKey={neighborhood.center.statusKey}
                    label={neighborhood.center.statusLabel}
                    size="md"
                  />
                  <h2 className="cg-mono">{neighborhood.center.displayName}</h2>
                  {neighborhood.center.line > 0 && (
                    <span className="cg-detail-line cg-mono">
                      L{centerEnrichment.endLine > neighborhood.center.line
                        ? `${neighborhood.center.line}–${centerEnrichment.endLine}`
                        : neighborhood.center.line}
                    </span>
                  )}
                </div>
                <span className="cg-detail-note">
                  {neighborhood.center.isClass
                    ? 'Class view — click a method to inspect and center'
                    : neighborhood.hasConnections
                      ? 'Variable diff view'
                      : 'No callers or callees — showing side-by-side diff'}
                </span>
              </div>

              {neighborhood.center.isClass ? (
                <ClassMethodsList
                  classNode={neighborhood.center}
                  methods={centerClassMethods}
                  model={model}
                  onSelectMethod={handleCenterOnNode}
                />
              ) : (
                <SideBySideDiff
                  node={neighborhood.center}
                  fallbackContent={centerEnrichment.astContent}
                />
              )}
            </div>
          )}

          <div className="cg-stage-legend" aria-label="Status legend">
            <StatusBadge statusKey="conflict" label="Conflict" />
            <StatusBadge statusKey="signature_changed" label="Signature changed" />
            <StatusBadge statusKey="added" label="Added" />
            <StatusBadge statusKey="updated" label="Updated" />
            <StatusBadge statusKey="deleted" label="Deleted" />
            <StatusBadge statusKey="unchanged" label="Unchanged" />
          </div>
        </section>

        <aside className="cg-side-panel" role="region" aria-label="Function details">
          <div className="cg-panel-header">
            <div className="cg-panel-badges">
              <span className="cg-kind-tag">{inspectedNode.kind}</span>
              <StatusBadge
                statusKey={inspectedNode.statusKey}
                label={inspectedNode.statusLabel}
                size="md"
              />
            </div>
            <h2>{inspectedNode.displayName}</h2>
            {inspectedEnrichment.scope && (
              <div className="cg-panel-sub cg-mono">{inspectedEnrichment.scope}</div>
            )}
          </div>

          <div className="cg-panel-actions">
            <Link
              to={inspectedEnrichment.resolveHref}
              className="cg-resolve-btn"
            >
              <span>{inspectedEnrichment.resolveLabel}</span>
              <ExternalLink size={14} aria-hidden="true" />
            </Link>

            {inspectedNode.id !== neighborhood.center.id && (
              <button
                type="button"
                className="cg-btn cg-btn-full"
                onClick={() => handleCenterOnNode(inspectedNode.id)}
              >
                Center graph on this function
              </button>
            )}

            {inspectedNode.id !== neighborhood.center.id && neighborhood.center.isConflict && (
              <Link
                to={centerEnrichment.resolveHref}
                className="cg-secondary-link"
              >
                Open centered conflict ({neighborhood.center.displayName}) in Resolve
              </Link>
            )}
          </div>

          <dl className="cg-detail-list">
            {inspectedNode.file && (
              <div>
                <dt>File</dt>
                <dd className="cg-mono">{inspectedNode.file}</dd>
              </div>
            )}
            {inspectedNode.line > 0 && (
              <div>
                <dt>Line</dt>
                <dd className="cg-mono">
                  {inspectedEnrichment.endLine > inspectedNode.line
                    ? `${inspectedNode.line}–${inspectedEnrichment.endLine}`
                    : inspectedNode.line}
                </dd>
              </div>
            )}
            {inspectedEnrichment.signature && (
              <div>
                <dt>Signature</dt>
                <dd className="cg-mono">{inspectedEnrichment.signature}</dd>
              </div>
            )}
            <div>
              <dt>Direct calls</dt>
              <dd>
                {inspectedDirectCallers.length}{' '}
                {inspectedDirectCallers.length === 1 ? 'caller' : 'callers'} ·{' '}
                {inspectedDirectCallees.length}{' '}
                {inspectedDirectCallees.length === 1 ? 'callee' : 'callees'}
              </dd>
            </div>
            {inspectedEnrichment.matchedRegion && (
              <div>
                <dt>Conflict region</dt>
                <dd>
                  #{inspectedEnrichment.matchedRegion.index} (L
                  {inspectedEnrichment.matchedRegion.startLine}–
                  {inspectedEnrichment.matchedRegion.endLine})
                  {inspectedEnrichment.overlappingRegionCount > 1
                    ? ` (+${inspectedEnrichment.overlappingRegionCount - 1} more in scope)`
                    : ''}
                </dd>
              </div>
            )}
          </dl>

          {inspectedNode.isClass && inspectedNode.id !== neighborhood.center.id && (
            <ClassMethodsList
              classNode={inspectedNode}
              methods={inspectedClassMethods}
              model={model}
              onSelectMethod={handleCenterOnNode}
              compact
            />
          )}

          {inspectedNode.isClass ? (
            <div className="cg-code-missing">
              Select a method to inspect its Ours vs Theirs diff.
            </div>
          ) : showDiffView && inspectedNode.id === neighborhood.center.id ? (
            <div className="cg-code-missing">
              {inspectedNode.kindLower === 'method' && inspectedNode.statusKey === 'unchanged'
                ? 'Unchanged, so there is no diff to show.'
                : 'Showing Ours vs Theirs diff in the main view.'}
            </div>
          ) : inspectedNode.ourCode || inspectedNode.theirCode ? (
            <div className="cg-code-section">
              <SideBySideDiff
                node={inspectedNode}
                fallbackContent={inspectedEnrichment.astContent}
                compact
              />
              {inspectedNode.baseCode && (
                <details className="cg-base-details">
                  <summary>Base</summary>
                  <pre className="cg-code-block">{inspectedNode.baseCode}</pre>
                </details>
              )}
            </div>
          ) : codeTabs.length > 0 ? (
            <div className="cg-code-section">
              <div className="cg-code-tabs" role="tablist" aria-label="Code versions">
                {codeTabs.map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={activeCodeTab?.key === tab.key}
                    className={`cg-code-tab${activeCodeTab?.key === tab.key ? ' active' : ''}`}
                    onClick={() => setCodeTab(tab.key)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <pre className="cg-code-block">{activeCodeTab?.code}</pre>
            </div>
          ) : (
            <div className="cg-code-missing">
              No code snippet available for this symbol from the current API response.
            </div>
          )}
        </aside>
      </div>
    </div>
  )
}

export default Commitgraph
