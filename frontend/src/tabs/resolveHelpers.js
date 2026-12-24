export const PROVIDER_ERROR_CODES = new Set([
  'PROVIDER_UNAVAILABLE',
  'MODEL_MISSING',
  'API_KEY_MISSING',
  'AI_CONFIG_INVALID',
  'BASE_URL_INVALID',
  'PROVIDER_UNSUPPORTED',
])

export function statusLabel(status) {
  switch (status) {
    case 'proposed':
      return 'Proposed'
    case 'previewed':
      return 'Previewed'
    case 'approved':
      return 'Approved'
    case 'applied':
      return 'Applied'
    case 'reverted':
      return 'Reverted'
    case 'stale':
      return 'Stale'
    case 'failed':
      return 'Failed'
    case 'no_suggestion':
      return 'No suggestion'
    case 'generating':
      return 'Generating'
    case 'validation_failed':
      return 'Validation failed'
    case 'complete':
      return 'Proposed'
    case 'below_threshold':
      return 'Needs review'
    case 'manual_review':
      return 'Manual review'
    default:
      return status ? status.split('_').join(' ') : 'Proposed'
  }
}

export function validationLabel(status) {
  switch (status) {
    case 'passed':
      return 'Passed'
    case 'failed':
      return 'Failed'
    case 'running':
      return 'Running…'
    case 'timed_out':
      return 'Timed out'
    case 'cancelled':
      return 'Cancelled'
    case 'not_run':
    default:
      return 'Not run'
  }
}

export function getItemKey(item, index = 0) {
  return item?.id || item?.resolutionId || `${item?.file || 'file'}-${item?.collisionKey || index}`
}

/**
 * Returns true when the displayed or persisted replacement differs from the
 * original AI suggested_code that verification scored. Checking the persisted
 * resolution.replacement ensures edited code stays "Not verified" after reload.
 */
export function isCodeEditedFromVerified(item, resolution, draft) {
  const originalSuggested = item?.resolution?.suggested_code ?? ''
  const storedReplacement = resolution?.replacement

  if (draft !== undefined) {
    const baseline = storedReplacement !== undefined ? storedReplacement : originalSuggested
    if (draft !== baseline || draft !== originalSuggested) {
      return true
    }
  }
  if (storedReplacement !== undefined && storedReplacement !== '' && storedReplacement !== originalSuggested) {
    return true
  }
  return false
}

export function findMatchingCollision(analysisList, item) {
  if (!Array.isArray(analysisList) || !item) return null
  const analysis = analysisList.find((a) => a.file === item.file)
  const collisions = analysis?.smartDiff?.collisions || []
  const targetIdentity = item.collision?.identity
  const targetName = item.collision?.name
  const targetKind = item.collision?.kind
  const targetLine = item.collision?.line

  return (
    collisions.find((c) => targetIdentity && c.identity === targetIdentity) ||
    collisions.find(
      (c) =>
        targetName &&
        c.name === targetName &&
        (!targetKind || c.kind === targetKind) &&
        (!targetLine || c.line === targetLine),
    ) ||
    collisions.find((c) => targetName && c.name === targetName && (!targetKind || c.kind === targetKind)) ||
    null
  )
}

export function findMatchingRegion(analysisList, item) {
  if (!Array.isArray(analysisList) || !item) return null
  const analysis = analysisList.find((a) => a.file === item.file)
  const regions = analysis?.conflictRegions || []
  if (regions.length === 0) return null
  if (item.regionId !== undefined && item.regionId !== '') {
    const exact = regions.find((r) => String(r.index) === String(item.regionId))
    if (exact) return exact
  }
  return null
}

/**
 * Ensures every conflict region from /api/analysis stays visible even when
 * /api/suggestions omitted it (e.g. concurrent request deduping), had no
 * suggestion, or failed. Unmatched suggestions are also preserved.
 */
export function mergeConflictsWithSuggestions(suggestions, analysisList, fileFilter = '', options = {}) {
  const { suggestionsLoading = false } = options
  const safeSuggestions = Array.isArray(suggestions) ? suggestions : []
  const safeAnalyses = Array.isArray(analysisList)
    ? (fileFilter ? analysisList.filter((a) => a.file === fileFilter) : analysisList)
    : []

  if (safeAnalyses.length === 0) return safeSuggestions

  const matchedIndexes = new Set()
  const merged = []

  for (const analysis of safeAnalyses) {
    const regions = analysis?.conflictRegions || []
    for (const region of regions) {
      const regionId = String(region.index)
      const sugIdx = safeSuggestions.findIndex(
        (s, idx) => !matchedIndexes.has(idx) && s.file === analysis.file && String(s.regionId ?? '') === regionId,
      )
      if (sugIdx >= 0) {
        matchedIndexes.add(sugIdx)
        merged.push(safeSuggestions[sugIdx])
      } else {
        merged.push({
          id: `${analysis.repository || ''}|${analysis.file}|region_${region.index}|${region.startLine}-${region.endLine}`,
          file: analysis.file,
          repository: analysis.repository || '',
          collisionKey: `${analysis.file}||Region|region_${region.index}|${region.startLine}-${region.endLine}`,
          regionId,
          status: suggestionsLoading ? 'generating' : 'no_suggestion',
          collision: {
            type: 'COLLISION',
            kind: 'Region',
            name: `region_${region.index}`,
            line: region.startLine,
            base_content: region.base || '',
            our_content: region.ours || '',
            their_content: region.theirs || '',
          },
          resolution: null,
        })
      }
    }
  }

  // Keep any suggestion that did not match an analysis conflict region (e.g.
  // failed suggestions or collision-only analyses without marker regions).
  safeSuggestions.forEach((s, idx) => {
    if (!matchedIndexes.has(idx)) {
      merged.push(s)
    }
  })

  return merged
}

const CALLABLE_DECL_PATTERNS = [
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/,
  /^\s*class\s+([A-Za-z_]\w*)\b/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/,
  /^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)\s*\(/,
]

const VAR_DECL_PATTERNS = [
  /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/,
  /^\s*([A-Z_][A-Z0-9_]*)\s*=/,
]

function extractNamesFromCode(code, patterns) {
  if (!code) return []
  const seen = new Set()
  const out = []
  for (const line of String(code).split('\n')) {
    for (const re of patterns) {
      const m = line.match(re)
      if (m && m[1] && !seen.has(m[1])) {
        seen.add(m[1])
        out.push(m[1])
      }
    }
  }
  return out
}

function findEnclosingASTFunction(analysis, regionCode) {
  if (!analysis || !regionCode) return ''
  const snippetLines = String(regionCode)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length >= 12 && !l.startsWith('#') && !l.startsWith('//') && !l.startsWith('/*'))

  if (snippetLines.length === 0) return ''

  const asts = [analysis.ourAst || analysis.OurAST, analysis.theirAst || analysis.TheirAST]
  for (const ast of asts) {
    const fns = (ast?.functions || []).filter((fn) => fn.kind !== 'Class' && fn.content)
    let best = null
    for (const fn of fns) {
      if (snippetLines.some((line) => fn.content.includes(line))) {
        const span =
          fn.endLine && fn.line && fn.endLine >= fn.line
            ? fn.endLine - fn.line
            : fn.content.split('\n').length
        if (!best || span < best.span) {
          best = { name: fn.name, span }
        }
      }
    }
    if (best?.name) return best.name
  }
  return ''
}

/**
 * Derives a human-readable function/symbol label from real API data when
 * /api/suggestions emits synthetic "region_N" target names.
 */
export function getConflictDisplayName(item, analysisList) {
  const rawName = item?.collision?.name || ''
  if (rawName && item?.collision?.kind !== 'Region' && !/^region_\d+$/.test(rawName)) {
    return rawName
  }

  const analysis = Array.isArray(analysisList) ? analysisList.find((a) => a.file === item?.file) : null
  const region = findMatchingRegion(analysisList, item)
  const ours = item?.collision?.our_content || region?.ours || ''
  const theirs = item?.collision?.their_content || region?.theirs || ''
  const base = item?.collision?.base_content || region?.base || ''

  const ourDecls = extractNamesFromCode(ours, CALLABLE_DECL_PATTERNS)
  const theirDecls = extractNamesFromCode(theirs, CALLABLE_DECL_PATTERNS)

  // Single callable/class declared in Ours/Theirs.
  if (ourDecls.length === 1 && theirDecls.length === 1) {
    return ourDecls[0] === theirDecls[0] ? ourDecls[0] : `${ourDecls[0]} / ${theirDecls[0]}`
  }
  if (ourDecls.length === 1 && theirDecls.length === 0) return ourDecls[0]
  if (theirDecls.length === 1 && ourDecls.length === 0) return theirDecls[0]

  // Multiple declarations inside one region (e.g. sampleConflict.js): prefer colliding function.
  const combinedDecls = [...new Set([...ourDecls, ...theirDecls])]
  if (combinedDecls.length > 0) {
    const collidingFns = (analysis?.smartDiff?.collisions || []).filter(
      (c) => (c.kind === 'Function' || c.kind === 'Method') && combinedDecls.includes(c.name),
    )
    if (collidingFns.length > 0) {
      return collidingFns.length === 1
        ? collidingFns[0].name
        : `${collidingFns[0].name} (+${collidingFns.length - 1})`
    }
    return combinedDecls.length === 1 ? combinedDecls[0] : `${combinedDecls[0]} (+${combinedDecls.length - 1})`
  }

  // No declaration inside the hunk: find the enclosing AST function via real content match.
  const enclosing =
    findEnclosingASTFunction(analysis, ours) ||
    findEnclosingASTFunction(analysis, theirs) ||
    findEnclosingASTFunction(analysis, base)
  if (enclosing) return enclosing

  // Module-level variables/constants.
  const varNames = [
    ...new Set([
      ...extractNamesFromCode(ours, VAR_DECL_PATTERNS),
      ...extractNamesFromCode(theirs, VAR_DECL_PATTERNS),
    ]),
  ]
  if (varNames.length > 0) {
    return varNames.length === 1 ? varNames[0] : `${varNames[0]} (+${varNames.length - 1})`
  }

  return rawName || item?.collisionKey || 'Conflict'
}

export function getRegionSides(item, resolution, analysisList) {
  const matched = findMatchingCollision(analysisList, item)
  const region = findMatchingRegion(analysisList, item)
  return {
    base: resolution?.base ?? region?.base ?? matched?.base_content ?? item?.collision?.base_content ?? '',
    ours: resolution?.ours ?? region?.ours ?? matched?.our_content ?? item?.collision?.our_content ?? '',
    theirs: resolution?.theirs ?? region?.theirs ?? matched?.their_content ?? item?.collision?.their_content ?? '',
  }
}

/**
 * Computes 0-based line indices that differ between Ours and Theirs (or against
 * Base when non-empty). Falls back to line-multiset comparison for very large
 * regions so the UI stays responsive.
 */
function lcsChangedIndices(aLines, bLines) {
  const n = aLines.length
  const m = bLines.length
  const changed = new Set()

  if (n * m > 250_000) {
    const bCounts = new Map()
    for (const line of bLines) {
      bCounts.set(line, (bCounts.get(line) || 0) + 1)
    }
    for (let i = 0; i < n; i++) {
      const count = bCounts.get(aLines[i]) || 0
      if (count > 0) bCounts.set(aLines[i], count - 1)
      else changed.add(i)
    }
    return changed
  }

  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (aLines[i] === bLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]
      }
    }
  }

  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (aLines[i] === bLines[j]) {
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      changed.add(i)
      i++
    } else {
      j++
    }
  }
  while (i < n) {
    changed.add(i)
    i++
  }
  return changed
}

export function computeChangedLines(ours, theirs, base = '') {
  const oursLines = ours ? String(ours).split('\n') : []
  const theirsLines = theirs ? String(theirs).split('\n') : []
  if (base) {
    const baseLines = String(base).split('\n')
    return {
      oursChanged: lcsChangedIndices(oursLines, baseLines),
      theirsChanged: lcsChangedIndices(theirsLines, baseLines),
    }
  }
  return {
    oursChanged: lcsChangedIndices(oursLines, theirsLines),
    theirsChanged: lcsChangedIndices(theirsLines, oursLines),
  }
}

export function extractGraphNeighbors(graph, item, displayName = '') {
  const nodes = graph?.nodes || []
  const edges = graph?.edges || []
  if (!nodes.length || !item) return { node: null, incoming: [], outgoing: [] }

  const targetIdentity = item.collision?.identity || ''
  const targetName = (item.collision?.kind === 'Region' && displayName ? displayName : item.collision?.name) || ''
  const targetFile = item.file || ''

  const node =
    nodes.find((n) => targetIdentity && (n.data?.id === targetIdentity || n.data?.identity === targetIdentity)) ||
    nodes.find((n) => targetName && n.data?.label === targetName && (!targetFile || !n.data?.file || n.data.file === targetFile)) ||
    nodes.find((n) => targetName && n.data?.label === targetName) ||
    null

  if (!node) return { node: null, incoming: [], outgoing: [] }

  const nodeId = node.data.id
  const nodeById = new Map(nodes.map((n) => [n.data.id, n.data]))

  const incoming = edges
    .filter((e) => e.data?.target === nodeId)
    .map((e) => ({
      id: e.data.id,
      type: e.data.type || 'CALLS',
      nodeId: e.data.source,
      label: nodeById.get(e.data.source)?.label || e.data.source,
    }))

  const outgoing = edges
    .filter((e) => e.data?.source === nodeId)
    .map((e) => ({
      id: e.data.id,
      type: e.data.type || 'CALLS',
      nodeId: e.data.target,
      label: nodeById.get(e.data.target)?.label || e.data.target,
    }))

  return { node: node.data, incoming, outgoing }
}

export function formatDuration(ns) {
  if (!ns || ns <= 0) return '—'
  // Go time.Duration always serializes as nanoseconds in JSON.
  const ms = ns / 1_000_000
  if (ms < 1) return '<1 ms'
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(2)} s`
}

export function redactSecrets(text) {
  if (!text) return ''
  return String(text)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')
    .replace(/\b(AIza[A-Za-z0-9_-]{12,})\b/g, '[REDACTED]')
    .replace(/\b(gsk_[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')
    .replace(/([?&](?:key|api_key|apikey|token|access_token)=)[^&\s"'<>]+/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|authorization|secret)\s*[:=]\s*["']?)[^\s"',;<>]+/gi, '$1[REDACTED]')
}

export function formatErrorDetail(code, message) {
  const cleanCode = String(code || '').trim()
  let cleanMsg = String(message || '').trim()
  if (cleanCode) {
    const prefix = `${cleanCode}:`
    while (cleanMsg.startsWith(prefix)) {
      cleanMsg = cleanMsg.slice(prefix.length).trim()
    }
  }
  const safeMsg = redactSecrets(cleanMsg)
  if (cleanCode && safeMsg) return `${cleanCode}: ${safeMsg}`
  return cleanCode || safeMsg || 'Unknown error'
}

export function getSuggestionErrorMessage(code, message = '', provider = '') {
  const cleanCode = String(code || '').trim()
  const cleanProvider = String(provider || '').trim().toLowerCase()
  const msg = String(message || '')

  switch (cleanCode) {
    case 'PROVIDER_UNAVAILABLE': {
      const isOllama =
        cleanProvider === 'ollama' ||
        (cleanProvider === '' && /\bollama\b|\b11434\b/i.test(msg))
      return isOllama
        ? 'AI is offline. Start Ollama, then Retry.'
        : 'AI provider is unreachable. Check the connection, then Retry.'
    }
    case 'API_KEY_MISSING':
      return 'AI API key is missing. Set the key, then Retry.'
    case 'MODEL_MISSING':
      return 'Configured AI model was not found. Check the model name, then Retry.'
    case 'BASE_URL_INVALID':
      return 'AI base URL is invalid. Check the URL, then Retry.'
    case 'AI_CONFIG_INVALID':
    case 'PROVIDER_UNSUPPORTED':
      return 'AI provider configuration is invalid. Check configuration, then Retry.'
    case 'TIMEOUT':
      return 'AI request timed out. Try again or check the provider.'
    default:
      return 'Suggestions could not be loaded.'
  }
}

export function allowsEmptyDeletion(sides) {
  const hasOurs = Boolean(String(sides?.ours || '').trim())
  const hasTheirs = Boolean(String(sides?.theirs || '').trim())
  return hasOurs !== hasTheirs
}

export function findLatestRegionResolution(resolutionsMap, file, regionId, { manualOnly = false } = {}) {
  if (!resolutionsMap || !file || regionId === undefined || regionId === '') return null
  const targetRegion = String(regionId)
  let best = null
  for (const res of Object.values(resolutionsMap)) {
    if (!res?.id || res.file !== file || String(res.regionId ?? '') !== targetRegion) continue
    if (manualOnly && res.collisionKey) continue
    const rTime = res.createdAt ? Date.parse(res.createdAt) : 0
    const bTime = best?.createdAt ? Date.parse(best.createdAt) : 0
    if (!best || rTime > bTime || (rTime === bTime && res.id > best.id)) {
      best = res
    }
  }
  return best
}

export function isItemApplied(currentStatus) {
  return currentStatus === 'applied' || currentStatus === 'validation_failed'
}

export function matchesStatusFilter(filter, currentStatus, itemStatus) {
  if (filter === 'all') return true
  if (filter === 'manual_review') {
    return currentStatus === 'manual_review' || itemStatus === 'manual_review'
  }
  if (filter === 'applied') {
    return isItemApplied(currentStatus)
  }
  if (filter === 'open') {
    return !isItemApplied(currentStatus) && currentStatus !== 'reverted'
  }
  return true
}
