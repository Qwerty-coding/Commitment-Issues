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

  return (
    collisions.find((c) => targetIdentity && c.identity === targetIdentity) ||
    collisions.find((c) => targetName && c.name === targetName && (!targetKind || c.kind === targetKind)) ||
    null
  )
}

export function getRegionSides(item, resolution, analysisList) {
  const matched = findMatchingCollision(analysisList, item)
  return {
    base: resolution?.base ?? matched?.base_content ?? item?.collision?.base_content ?? '',
    ours: resolution?.ours ?? matched?.our_content ?? item?.collision?.our_content ?? '',
    theirs: resolution?.theirs ?? matched?.their_content ?? item?.collision?.their_content ?? '',
  }
}

export function extractGraphNeighbors(graph, item) {
  const nodes = graph?.nodes || []
  const edges = graph?.edges || []
  if (!nodes.length || !item) return { node: null, incoming: [], outgoing: [] }

  const targetIdentity = item.collision?.identity || ''
  const targetName = item.collision?.name || ''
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
