import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { API_BASE, fetchJson, isAbort } from '../lib/api'
import { languageForFile } from '../lib/highlightLang'
import ResolveCodePane from '../components/ResolveCodePane'
import ResolveInspector from '../components/ResolveInspector'
import Conflicts from './conflicts'
import Treediff from './treediff'
import {
  PROVIDER_ERROR_CODES,
  formatDuration,
  getItemKey,
  getRegionSides,
  isCodeEditedFromVerified,
  isItemApplied,
  matchesStatusFilter,
  statusLabel,
  validationLabel,
} from './resolveHelpers'
import './resolve.css'

function Resolve({
  initialView = 'workspace',
  initialInspectorOpen = true,
  initialInspectorTab = 'explanation',
} = {}) {
  const location = useLocation()
  const query = new URLSearchParams(location.search)
  const fileFilter = query.get('file') || ''

  const [suggestions, setSuggestions] = useState([])
  const [resolutionsMap, setResolutionsMap] = useState({})
  const [analysisList, setAnalysisList] = useState([])
  const [meta, setMeta] = useState(null)
  const [loadedKey, setLoadedKey] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const fetchKey = `${fileFilter}|${reloadKey}`

  const routeSig = `${location.pathname}|${initialView}|${initialInspectorOpen}|${initialInspectorTab}`
  const [viewOverride, setViewOverride] = useState({ sig: routeSig, value: initialView })
  const activeView = viewOverride.sig === routeSig ? viewOverride.value : initialView
  const setActiveView = useCallback((value) => {
    setViewOverride({ sig: routeSig, value })
  }, [routeSig])

  const [inspectorOverride, setInspectorOverride] = useState({
    sig: routeSig,
    open: initialInspectorOpen,
    tab: initialInspectorTab,
  })
  const inspectorOpen = inspectorOverride.sig === routeSig ? inspectorOverride.open : initialInspectorOpen
  const inspectorTab = inspectorOverride.sig === routeSig ? inspectorOverride.tab : initialInspectorTab
  const setInspectorOpen = useCallback((updater) => {
    setInspectorOverride((prev) => {
      const currentOpen = prev.sig === routeSig ? prev.open : initialInspectorOpen
      const currentTab = prev.sig === routeSig ? prev.tab : initialInspectorTab
      const nextOpen = typeof updater === 'function' ? updater(currentOpen) : updater
      return { sig: routeSig, open: nextOpen, tab: currentTab }
    })
  }, [routeSig, initialInspectorOpen, initialInspectorTab])
  const setInspectorTab = useCallback((tab) => {
    setInspectorOverride((prev) => ({
      sig: routeSig,
      open: prev.sig === routeSig ? prev.open : initialInspectorOpen,
      tab,
    }))
  }, [routeSig, initialInspectorOpen])

  const [baseExpanded, setBaseExpanded] = useState(false)
  const [wrapCode, setWrapCode] = useState(true)

  const [searchQuery, setSearchQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [selectedKey, setSelectedKey] = useState('')

  // Per-resolution action & draft state:
  // { [resId]: { inFlight, error, diffOpen, confirmRevert, confirmApply,
  //              editing, draft, undoStack, editedAfterApproval, scoreCleared,
  //              validationDetails, validationOpen } }
  const [actionState, setActionState] = useState({})

  const [error, setError] = useState(null)
  const [globalError, setGlobalError] = useState(null)

  useEffect(() => {
    const controller = new AbortController()
    const requestKey = fetchKey
    const sugUrl = fileFilter
      ? `${API_BASE}/api/suggestions?file=${encodeURIComponent(fileFilter)}`
      : `${API_BASE}/api/suggestions`

    fetchJson(sugUrl, { signal: controller.signal })
      .then(async (payload) => {
        const items = payload.data || []
        const resUrl = fileFilter
          ? `${API_BASE}/api/resolutions?file=${encodeURIComponent(fileFilter)}`
          : `${API_BASE}/api/resolutions`
        const analysisUrl = fileFilter
          ? `${API_BASE}/api/analysis?file=${encodeURIComponent(fileFilter)}`
          : `${API_BASE}/api/analysis`

        const [resResult, analysisResult] = await Promise.allSettled([
          fetchJson(resUrl, { signal: controller.signal }),
          fetchJson(analysisUrl, { signal: controller.signal }),
        ])
        if (controller.signal.aborted) return

        const nextResMap = {}
        if (resResult.status === 'fulfilled' && Array.isArray(resResult.value?.data)) {
          resResult.value.data.forEach((r) => {
            if (r?.id) nextResMap[r.id] = r
          })
        }

        let nextAnalysisList = []
        if (analysisResult.status === 'fulfilled' && analysisResult.value?.data) {
          const raw = analysisResult.value.data
          nextAnalysisList = Array.isArray(raw) ? raw : [raw]
        }

        setSuggestions(items)
        setResolutionsMap(nextResMap)
        setAnalysisList(nextAnalysisList)
        setMeta(payload.meta || null)
        setError(null)
        if (items.length > 0) {
          setSelectedKey((prev) => {
            if (prev && items.some((it, i) => getItemKey(it, i) === prev)) return prev
            return getItemKey(items[0], 0)
          })
        } else {
          setSelectedKey('')
        }
        setLoadedKey(requestKey)
      })
      .catch((err) => {
        if (isAbort(err)) return
        console.error('Error fetching suggestions:', err)
        setSuggestions([])
        setResolutionsMap({})
        setAnalysisList([])
        setMeta(null)
        setError({ message: err.message, code: err.code || '' })
        setLoadedKey(requestKey)
      })

    return () => controller.abort()
  }, [fileFilter, fetchKey])

  const loading = loadedKey !== fetchKey

  const retry = useCallback(() => {
    setError(null)
    setGlobalError(null)
    setActionState({})
    setReloadKey((k) => k + 1)
  }, [])

  useEffect(() => {
    const onRefreshEvent = () => retry()
    window.addEventListener('ci:refresh-analysis', onRefreshEvent)
    return () => window.removeEventListener('ci:refresh-analysis', onRefreshEvent)
  }, [retry])

  const setItemAction = useCallback((id, updates) => {
    if (!id) return
    setActionState((prev) => ({
      ...prev,
      [id]: { ...prev[id], ...updates },
    }))
  }, [])

  const applyDraftChange = (item, resId, nextCode, recordUndo = true) => {
    if (!resId) return
    const resolution = resolutionsMap[resId] || null
    const originalSuggested = item?.resolution?.suggested_code ?? ''
    const storedReplacement = resolution?.replacement
    const wasApproved =
      resolution?.approvalStatus === 'approved' || resolution?.status === 'approved'

    setActionState((prev) => {
      const existing = prev[resId] || {}
      const currentCode =
        existing.draft !== undefined
          ? existing.draft
          : (storedReplacement ?? originalSuggested)
      if (currentCode === nextCode) {
        return prev
      }
      const prevUndo = existing.undoStack || []
      const nextUndo = recordUndo ? [...prevUndo, currentCode] : prevUndo
      return {
        ...prev,
        [resId]: {
          ...existing,
          draft: nextCode,
          undoStack: nextUndo,
          diffOpen: false,
          confirmApply: false,
          scoreCleared: true,
          editedAfterApproval: Boolean(existing.editedAfterApproval || wasApproved),
          error: null,
        },
      }
    })
  }

  const handlePreview = async (item, resId, editedCode) => {
    if (!resId) return false
    if (editedCode !== undefined && editedCode === '') {
      setItemAction(resId, {
        inFlight: null,
        error: 'Edited replacement cannot be empty.',
      })
      return false
    }
    setItemAction(resId, { inFlight: 'preview', error: null })
    try {
      const resp = await fetch(`${API_BASE}/api/resolutions/${resId}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resolutionId: resId,
          repositoryRoot: item.repository,
          file: item.file,
          suggestionRevision: item.revision || 1,
          ...(editedCode !== undefined ? { replacement: editedCode } : {}),
        }),
      })
      const payload = await resp.json()
      if (!resp.ok || !payload?.success) {
        throw new Error(payload?.error?.message || payload?.error?.code || 'Preview failed')
      }
      setResolutionsMap((prev) => ({ ...prev, [resId]: payload.data }))
      setItemAction(resId, {
        inFlight: null,
        diffOpen: true,
        error: null,
        editing: false,
        draft: undefined,
        undoStack: [],
        editedAfterApproval: false,
        scoreCleared: false,
        confirmApply: false,
        proposedContent: payload.proposedContent || null,
        regionResolutionIds: Array.isArray(payload.regionResolutionIds) ? payload.regionResolutionIds : null,
      })
      return true
    } catch (err) {
      setItemAction(resId, { inFlight: null, error: err.message })
      return false
    }
  }

  const handleApprove = async (item, resId) => {
    if (!resId) return
    setItemAction(resId, { inFlight: 'approve', error: null })
    try {
      const resp = await fetch(`${API_BASE}/api/resolutions/${resId}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resolutionId: resId,
          repositoryRoot: item.repository,
          file: item.file,
          suggestionRevision: item.revision || 1,
        }),
      })
      const payload = await resp.json()
      if (!resp.ok || !payload?.success) {
        throw new Error(payload?.error?.message || payload?.error?.code || 'Approval failed')
      }
      setResolutionsMap((prev) => ({ ...prev, [resId]: payload.data }))
      setItemAction(resId, { inFlight: null, error: null, editedAfterApproval: false })
    } catch (err) {
      setItemAction(resId, { inFlight: null, error: err.message })
    }
  }

  const handleApply = async (item, resId) => {
    if (!resId) return
    setItemAction(resId, { inFlight: 'apply', error: null })
    try {
      const resp = await fetch(`${API_BASE}/api/resolutions/${resId}/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resolutionId: resId,
          repositoryRoot: item.repository,
          file: item.file,
          suggestionRevision: item.revision || 1,
        }),
      })
      const payload = await resp.json()
      if (!resp.ok || !payload?.success) {
        throw new Error(payload?.error?.message || payload?.error?.code || 'Apply failed')
      }
      const appliedRes = payload.data
      const siblingIDs = Array.isArray(payload.appliedResolutionIds) ? payload.appliedResolutionIds : []
      setResolutionsMap((prev) => {
        const next = { ...prev }
        if (appliedRes) {
          next[resId] = appliedRes
        }
        for (const siblingID of siblingIDs) {
          if (siblingID && siblingID !== resId && next[siblingID]) {
            next[siblingID] = {
              ...next[siblingID],
              status: 'applied',
              approvalStatus: 'approved',
              validationStatus: appliedRes?.validationStatus || next[siblingID].validationStatus,
              postApplyHash: payload.postApplyHash || appliedRes?.postApplyHash || next[siblingID].postApplyHash,
            }
          }
        }
        return next
      })
      setActionState((prev) => {
        const next = {
          ...prev,
          [resId]: { ...prev[resId], inFlight: null, error: null, confirmApply: false },
        }
        for (const siblingID of siblingIDs) {
          if (siblingID && siblingID !== resId && next[siblingID]) {
            next[siblingID] = {
              ...next[siblingID],
              inFlight: null,
              error: null,
              confirmApply: false,
              diffOpen: false,
              editing: false,
              draft: undefined,
              undoStack: [],
              editedAfterApproval: false,
              scoreCleared: false,
            }
          }
        }
        return next
      })
    } catch (err) {
      setItemAction(resId, { inFlight: null, error: err.message })
    }
  }

  const handleRevert = async (item, resId, postApplyHash) => {
    if (!resId) return
    setItemAction(resId, { inFlight: 'revert', error: null })
    try {
      const resp = await fetch(`${API_BASE}/api/resolutions/${resId}/revert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resolutionId: resId,
          repositoryRoot: item.repository,
          file: item.file,
          postApplyHash: postApplyHash || '',
        }),
      })
      const payload = await resp.json()
      if (!resp.ok || !payload?.success) {
        throw new Error(payload?.error?.message || payload?.error?.code || 'Revert failed')
      }
      setResolutionsMap((prev) => ({ ...prev, [resId]: payload.data }))
      setItemAction(resId, { inFlight: null, confirmRevert: false, error: null })
    } catch (err) {
      setItemAction(resId, { inFlight: null, error: err.message })
    }
  }

  const handleLoadValidation = async (resId) => {
    if (!resId) return
    const existingOpen = Boolean(actionState[resId]?.validationOpen)
    if (existingOpen) {
      setItemAction(resId, { validationOpen: false })
      return
    }
    setItemAction(resId, { inFlight: 'validation', error: null })
    try {
      const payload = await fetchJson(`${API_BASE}/api/resolutions/${resId}/validation`)
      setItemAction(resId, {
        inFlight: null,
        validationOpen: true,
        validationDetails: payload,
        error: null,
      })
    } catch (err) {
      setItemAction(resId, { inFlight: null, error: err.message })
    }
  }

  const handleRefreshAnalysis = async (item) => {
    setGlobalError(null)
    try {
      await fetchJson(`${API_BASE}/api/analysis/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repositoryRoot: item.repository,
          file: item.file,
        }),
      })
      retry()
    } catch (err) {
      console.error('Refresh analysis failed:', err)
      setGlobalError({ message: err.message, code: err.code || '' })
    }
  }

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return suggestions
      .map((item, index) => ({ item, key: getItemKey(item, index) }))
      .filter(({ item }) => {
        const res = item.resolutionId ? resolutionsMap[item.resolutionId] : null
        const currentStatus = res?.status || item.status || 'proposed'
        if (!matchesStatusFilter(statusFilter, currentStatus, item.status)) return false
        if (!q) return true
        const name = (item.collision?.name || '').toLowerCase()
        const file = (item.file || '').toLowerCase()
        return name.includes(q) || file.includes(q)
      })
  }, [suggestions, resolutionsMap, searchQuery, statusFilter])

  const groupedByFile = useMemo(() => {
    const map = new Map()
    filteredItems.forEach((entry) => {
      const f = entry.item.file || '(unknown file)'
      if (!map.has(f)) map.set(f, [])
      map.get(f).push(entry)
    })
    return Array.from(map.entries())
  }, [filteredItems])

  const activeEntry =
    filteredItems.find((e) => e.key === selectedKey) ||
    filteredItems[0] ||
    null

  const selectedItem = activeEntry?.item || null
  const selectedResId = selectedItem?.resolutionId || ''
  const selectedResolution = selectedResId ? resolutionsMap[selectedResId] || null : null
  const selectedActions = selectedResId ? actionState[selectedResId] || {} : {}

  // Keep keyboard handler fresh without re-attaching listener on every render.
  const keyStateRef = useRef(null)
  const confirmApplyTimer = useRef(null)

  useEffect(() => {
    keyStateRef.current = {
      activeView,
      filteredItems,
      activeKey: activeEntry?.key || '',
      selectedItem,
      selectedResId,
      selectedResolution,
      selectedActions,
      resolutionsMap,
      actionState,
      handleApprove,
      handlePreview,
      handleApply,
      setItemAction,
      setInspectorOpen,
    }
  })

  useEffect(() => () => clearTimeout(confirmApplyTimer.current), [])

  useEffect(() => {
    const onKeyDown = (event) => {
      const target = event.target
      const tag = target?.tagName?.toLowerCase()
      if (
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        target?.isContentEditable ||
        target?.closest?.('button, a, [role="button"], [role="tab"]')
      ) {
        return
      }
      const st = keyStateRef.current
      if (!st) return

      if (event.key === ']') {
        event.preventDefault()
        st.setInspectorOpen((prev) => !prev)
        return
      }

      if (st.filteredItems.length === 0) return

      if (event.key === 'j' || event.key === 'ArrowDown' || event.key === 'k' || event.key === 'ArrowUp') {
        event.preventDefault()
        const idx = st.filteredItems.findIndex((e) => e.key === st.activeKey)
        const forward = event.key === 'j' || event.key === 'ArrowDown'
        const baseIdx = idx >= 0 ? idx : 0
        const nextIdx = forward
          ? (baseIdx + 1) % st.filteredItems.length
          : (baseIdx - 1 + st.filteredItems.length) % st.filteredItems.length
        setSelectedKey(st.filteredItems[nextIdx].key)
        return
      }

      if (st.activeView !== 'workspace') return

      if (event.key === 'w') {
        event.preventDefault()
        setWrapCode((prev) => !prev)
        return
      }
      if (event.key === 'b') {
        event.preventDefault()
        setBaseExpanded((prev) => !prev)
        return
      }

      const item = st.selectedItem
      const resId = st.selectedResId
      if (!item || !resId || item.status === 'failed') return

      const resolution = st.selectedResolution
      const actions = st.selectedActions
      const currentStatus = resolution?.status || item.status || 'proposed'
      const isApplied = isItemApplied(currentStatus)
      const isReverted = currentStatus === 'reverted'
      const isStale = currentStatus === 'stale'
      const isManualReview = currentStatus === 'manual_review' || item.status === 'manual_review'
      const originalSuggested = item.resolution?.suggested_code ?? ''
      const baseline = resolution?.replacement !== undefined ? resolution.replacement : originalSuggested
      const hasUnsavedDraft = actions.draft !== undefined && actions.draft !== baseline
      const isApprovedEffective =
        resolution?.approvalStatus === 'approved' && !actions.editedAfterApproval && !hasUnsavedDraft

      switch (event.key) {
        case 'a':
          if (actions.inFlight || isApplied || isReverted || isStale || isManualReview || hasUnsavedDraft || isApprovedEffective) return
          event.preventDefault()
          st.handleApprove(item, resId)
          break
        case 'p':
          if (actions.inFlight || isApplied || isReverted || isStale || isManualReview) return
          event.preventDefault()
          if (!hasUnsavedDraft && resolution?.previewDiff && actions.diffOpen) {
            st.setItemAction(resId, { diffOpen: false })
          } else {
            st.handlePreview(item, resId, hasUnsavedDraft ? actions.draft : undefined)
          }
          break
        case 'Enter': {
          if (actions.inFlight || isApplied || isReverted || isStale || isManualReview) return
          event.preventDefault()
          if (!isApprovedEffective) {
            st.setItemAction(resId, {
              error: hasUnsavedDraft || actions.editedAfterApproval
                ? 'Preview and approve your edited code first.'
                : 'Approve this resolution first (press "a").',
            })
            break
          }
          if (actions.confirmApply) {
            clearTimeout(confirmApplyTimer.current)
            st.setItemAction(resId, { confirmApply: false })
            st.handleApply(item, resId)
            break
          }
          st.setItemAction(resId, { confirmApply: true, error: null })
          clearTimeout(confirmApplyTimer.current)
          confirmApplyTimer.current = setTimeout(() => {
            setActionState((prev) => {
              if (!prev[resId]?.confirmApply) return prev
              return { ...prev, [resId]: { ...prev[resId], confirmApply: false } }
            })
          }, 5000)
          break
        }
        default:
          break
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const hasPartialFailure = Boolean(meta && meta.failed > 0)
  const canRetry = Boolean(meta && (meta.retryable || hasPartialFailure))
  const providerUnavailable = Boolean(error && PROVIDER_ERROR_CODES.has(error.code))

  const appliedCount = suggestions.filter((it) => {
    const r = it.resolutionId ? resolutionsMap[it.resolutionId] : null
    return isItemApplied(r?.status || it.status)
  }).length

  if (loading) {
    return (
      <div className="resolve-state-page">
        <div className="resolve-state-box">
          <h2>Loading conflicts and suggestions…</h2>
          <p>Analyzing conflicts and fetching resolution proposals.</p>
        </div>
      </div>
    )
  }

  if (error) {
    if (error.code === 'ANALYSIS_NOT_FOUND') {
      return (
        <div className="resolve-state-page">
          <div className="resolve-state-box">
            <h2>No conflict suggestions available for this repository.</h2>
            {fileFilter && (
              <p>
                Filtered to <code>{fileFilter}</code>. <Link to="/resolve">Show all files</Link>
              </p>
            )}
          </div>
        </div>
      )
    }
    return (
      <div className="resolve-state-page">
        {providerUnavailable ? (
          <div className="resolve-state-box resolve-state-warning" role="alert">
            <h2>AI Provider Unavailable</h2>
            <p>
              The configured AI provider could not be reached. Ensure your local provider is running
              and the model is downloaded, or configure API credentials.
            </p>
            <p className="resolve-state-detail">
              {error.code ? `${error.code}: ` : ''}
              {error.message}
            </p>
            <button type="button" className="resolve-btn" onClick={retry}>
              Retry Connection
            </button>
          </div>
        ) : error.code === 'TIMEOUT' ? (
          <div className="resolve-state-box resolve-state-warning" role="alert">
            <h2>Request Timed Out</h2>
            <p>The suggestion request exceeded the configured deadline.</p>
            <p className="resolve-state-detail">{error.message}</p>
            <button type="button" className="resolve-btn" onClick={retry}>
              Retry
            </button>
          </div>
        ) : (
          <div className="resolve-state-box resolve-state-error" role="alert">
            <h2>Error Loading Suggestions</h2>
            <p>{error.message}</p>
            <button type="button" className="resolve-btn" onClick={retry}>
              Retry
            </button>
          </div>
        )}
      </div>
    )
  }

  if (suggestions.length === 0) {
    return (
      <div className="resolve-state-page">
        <div className="resolve-state-box">
          <h2>No conflict suggestions available for this repository.</h2>
          {fileFilter && (
            <p>
              Filtered to <code>{fileFilter}</code>. <Link to="/resolve">Show all files</Link>
            </p>
          )}
        </div>
      </div>
    )
  }

  // Derived state for the selected conflict.
  const currentStatus = selectedResolution?.status || selectedItem?.status || 'proposed'
  const validationStatus = selectedResolution?.validationStatus || 'not_run'
  const isApplied = isItemApplied(currentStatus)
  const isReverted = currentStatus === 'reverted'
  const isStale = currentStatus === 'stale'
  const isManualReview = currentStatus === 'manual_review' || selectedItem?.status === 'manual_review'
  const isGenFailed = selectedItem?.status === 'failed'
  const isValFailed =
    currentStatus === 'validation_failed' ||
    validationStatus === 'failed' ||
    validationStatus === 'timed_out' ||
    validationStatus === 'cancelled'
  const inFlight = selectedActions.inFlight || null
  const actionErr = selectedActions.error || null
  const isStaleError = Boolean(actionErr && (actionErr.includes('STALE_FILE') || actionErr.includes('stale')))

  const originalSuggested = selectedItem?.resolution?.suggested_code ?? ''
  const storedReplacement = selectedResolution?.replacement
  const baselineCode = storedReplacement !== undefined ? storedReplacement : originalSuggested
  const effectiveCode =
    selectedActions.draft !== undefined ? selectedActions.draft : baselineCode
  const hasUnsavedDraft =
    selectedActions.draft !== undefined && selectedActions.draft !== baselineCode
  const codeEdited =
    Boolean(selectedActions.scoreCleared) ||
    isCodeEditedFromVerified(selectedItem, selectedResolution, selectedActions.draft)

  const verification =
    selectedItem?.verification ||
    selectedItem?.resolution?.verification ||
    selectedResolution?.verification ||
    null

  const isApprovedServer = selectedResolution?.approvalStatus === 'approved'
  const isApprovedEffective =
    isApprovedServer && !selectedActions.editedAfterApproval && !hasUnsavedDraft
  const approvalResetNotice = Boolean(selectedActions.editedAfterApproval)

  const sides = getRegionSides(selectedItem, selectedResolution, analysisList)
  const lang = languageForFile(selectedItem?.file)

  const diffText = selectedResolution?.previewDiff || selectedResolution?.preview_diff || ''
  const undoStack = selectedActions.undoStack || []
  const canEdit = Boolean(selectedResId) && !isGenFailed && !isApplied && !isReverted && !isStale && !isManualReview

  // Stepper progression state (Preview -> Approve -> Apply -> Validate).
  const stepStates = ['upcoming', 'upcoming', 'upcoming', 'upcoming']
  if (isApplied) {
    stepStates[0] = 'done'
    stepStates[1] = 'done'
    stepStates[2] = 'done'
    if (isValFailed) stepStates[3] = 'failed'
    else if (validationStatus === 'passed') stepStates[3] = 'done'
    else stepStates[3] = 'active'
  } else if (approvalResetNotice || hasUnsavedDraft) {
    stepStates[0] = 'active'
  } else if (isApprovedEffective) {
    stepStates[0] = 'done'
    stepStates[1] = 'done'
    stepStates[2] = 'active'
  } else if (currentStatus === 'previewed') {
    stepStates[0] = 'done'
    stepStates[1] = 'active'
  } else {
    stepStates[0] = 'active'
  }

  const moveSelection = (delta) => {
    if (filteredItems.length === 0) return
    const idx = filteredItems.findIndex((e) => e.key === activeEntry?.key)
    const baseIdx = idx >= 0 ? idx : 0
    const nextIdx = (baseIdx + delta + filteredItems.length) % filteredItems.length
    setSelectedKey(filteredItems[nextIdx].key)
  }

  const providerText = [
    selectedItem?.provider || meta?.provider || '',
    selectedItem?.model || meta?.model || '',
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className="resolve-shell">
      {/* Compact status strip */}
      <div className="resolve-status-strip">
        <div className="resolve-status-summary">
          <span>
            {appliedCount} of {suggestions.length} applied
          </span>
          {meta?.runId && <span className="resolve-mono resolve-muted">run {meta.runId}</span>}
          {fileFilter && (
            <span className="resolve-muted">
              Filtered: <code className="resolve-mono">{fileFilter}</code>{' '}
              <Link to="/resolve">Show all</Link>
            </span>
          )}
        </div>
        <div className="resolve-status-meta">
          <span className="resolve-shortcut-hint">
            <kbd>j</kbd>/<kbd>k</kbd> select · <kbd>p</kbd> preview · <kbd>a</kbd> approve · <kbd>Enter</kbd> apply · <kbd>b</kbd> base · <kbd>w</kbd> wrap · <kbd>]</kbd> inspector
          </span>
        </div>
      </div>

      {globalError && (
        <div className="resolve-banner resolve-banner-error" role="alert">
          <span><strong>Refresh analysis failed:</strong> {globalError.message}</span>
          <button type="button" className="resolve-btn resolve-btn-sm" onClick={() => setGlobalError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {hasPartialFailure && (
        <div className="resolve-banner resolve-banner-warning" role="status">
          <div>
            <strong>Some collisions could not be resolved ({meta.failed} failed).</strong>{' '}
            <span>Successful suggestions remain available below.</span>
          </div>
          {canRetry && (
            <button type="button" className="resolve-btn resolve-btn-sm" onClick={retry}>
              Retry Failures
            </button>
          )}
        </div>
      )}

      <div className="resolve-body">
        {/* Left: Conflict list */}
        <aside className="resolve-sidebar" aria-label="Conflicts list">
          <div className="resolve-sidebar-controls">
            <input
              type="text"
              className="resolve-search"
              placeholder="Filter file or symbol…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Filter conflicts"
            />
            <div className="resolve-filter-row" role="group" aria-label="Status filter">
              {[
                { id: 'all', label: 'All' },
                { id: 'open', label: 'Open' },
                { id: 'manual_review', label: 'Manual' },
                { id: 'applied', label: 'Applied' },
              ].map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className={`resolve-filter-btn${statusFilter === f.id ? ' active' : ''}`}
                  onClick={() => setStatusFilter(f.id)}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          <div className="resolve-list" role="tablist" aria-label="Conflict items">
            {groupedByFile.length === 0 ? (
              <div className="resolve-list-empty">No matching conflicts.</div>
            ) : (
              groupedByFile.map(([file, entries]) => (
                <div key={file} className="resolve-file-group">
                  <div className="resolve-file-header">
                    <span className="resolve-file-path" title={file}>{file}</span>
                    <span className="resolve-muted">{entries.length}</span>
                  </div>
                  {entries.map(({ item, key }) => {
                    const res = item.resolutionId ? resolutionsMap[item.resolutionId] : null
                    const st = res?.status || item.status || 'proposed'
                    const isSelected = activeEntry?.key === key
                    return (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        className={`resolve-list-item${isSelected ? ' active' : ''}`}
                        onClick={() => setSelectedKey(key)}
                      >
                        <span className="resolve-item-main">
                          <span className="resolve-item-name">
                            {item.collision?.name || item.collisionKey || 'Conflict'}
                          </span>
                          <span className="resolve-item-meta">
                            {item.collision?.line ? `L${item.collision.line}` : ''}
                            {item.regionId ? ` · R${item.regionId}` : ''}
                          </span>
                        </span>
                        <span className={`resolve-status-tag resolve-status-${st}`}>
                          {statusLabel(st)}
                        </span>
                      </button>
                    )
                  })}
                </div>
              ))
            )}
          </div>

          <div className="resolve-sidebar-footer">
            <button type="button" className="resolve-btn resolve-btn-sm" onClick={() => moveSelection(-1)}>
              Prev
            </button>
            <button type="button" className="resolve-btn resolve-btn-sm" onClick={() => moveSelection(1)}>
              Next
            </button>
          </div>
        </aside>

        {/* Center: Workspace / Conflicts / TreeDiff */}
        <section className="resolve-center" aria-label="Conflict workspace">
          <div className="resolve-workspace-header">
            <div className="resolve-breadcrumb">
              <span className="resolve-mono">{selectedItem?.file}</span>
              <span className="resolve-muted">›</span>
              <span className="resolve-mono resolve-strong">
                {selectedItem?.collision?.kind ? `${selectedItem.collision.kind} ` : ''}
                {selectedItem?.collision?.name}
                {selectedItem?.collision?.line ? ` · Line ${selectedItem.collision.line}` : ''}
              </span>
              {selectedItem?.regionId && (
                <span className="resolve-muted resolve-mono">Region #{selectedItem.regionId}</span>
              )}
              {selectedItem?.revision && (
                <span className="resolve-muted resolve-mono">Rev {selectedItem.revision}</span>
              )}
            </div>

            <div className="resolve-header-controls">
              <div className="resolve-segmented" role="tablist" aria-label="Resolve view">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeView === 'workspace'}
                  className={activeView === 'workspace' ? 'active' : ''}
                  onClick={() => setActiveView('workspace')}
                >
                  Workspace
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeView === 'conflicts'}
                  className={activeView === 'conflicts' ? 'active' : ''}
                  onClick={() => setActiveView('conflicts')}
                >
                  Conflicts
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeView === 'treediff'}
                  className={activeView === 'treediff' ? 'active' : ''}
                  onClick={() => setActiveView('treediff')}
                >
                  TreeDiff
                </button>
              </div>

              {activeView === 'workspace' && (
                <button
                  type="button"
                  className={`resolve-btn resolve-btn-sm${wrapCode ? ' active' : ''}`}
                  onClick={() => setWrapCode((prev) => !prev)}
                  title="Toggle line wrapping (w)"
                >
                  Wrap: {wrapCode ? 'ON' : 'OFF'}
                </button>
              )}

              <button
                type="button"
                className={`resolve-btn resolve-btn-sm${inspectorOpen ? ' active' : ''}`}
                onClick={() => setInspectorOpen((prev) => !prev)}
                title="Toggle inspector (])"
              >
                Inspector
              </button>
            </div>
          </div>

          <div className="resolve-workspace-body">
            {activeView === 'conflicts' && (
              <Conflicts embedded selectedFileProp={selectedItem?.file || fileFilter} />
            )}

            {activeView === 'treediff' && (
              <Treediff embedded fileProp={selectedItem?.file || fileFilter} />
            )}

            {activeView === 'workspace' && !selectedItem && (
              <div className="resolve-state-box">
                <h2>No conflict matches the current filter.</h2>
                <p>Adjust your search or status filter to view a conflict.</p>
                <button
                  type="button"
                  className="resolve-btn"
                  onClick={() => {
                    setSearchQuery('')
                    setStatusFilter('all')
                  }}
                >
                  Clear filters
                </button>
              </div>
            )}

            {activeView === 'workspace' && selectedItem && (
              <>
                {/* Problem / state banners */}
                {isGenFailed && (
                  <div className="resolve-banner resolve-banner-error" role="alert">
                    <div>
                      <strong>Generation failed:</strong>{' '}
                      <code className="resolve-mono">{selectedItem.errorCode || 'UNKNOWN'}</code>{' '}
                      {selectedItem.errorMessage || 'Internal provider failure'}
                      {selectedItem.retryable ? ' (retryable)' : ''}
                    </div>
                    <button type="button" className="resolve-btn resolve-btn-sm" onClick={retry}>
                      Retry
                    </button>
                  </div>
                )}

                {isManualReview && (
                  <div className="resolve-banner resolve-banner-warning" role="status">
                    <div>
                      <strong>Manual review required:</strong>{' '}
                      {selectedItem.errorMessage ||
                        'Conflict region cannot be safely mapped or language is unsupported. Automatic patch apply is disabled.'}
                    </div>
                  </div>
                )}

                {(isStale || isStaleError) && (
                  <div className="resolve-banner resolve-banner-warning" role="alert">
                    <div>
                      <strong>Stale file:</strong> The working-tree file or conflict region changed after analysis.
                      Re-analyze before approving or applying.
                    </div>
                    <button
                      type="button"
                      className="resolve-btn resolve-btn-sm"
                      onClick={() => handleRefreshAnalysis(selectedItem)}
                    >
                      Refresh Analysis
                    </button>
                  </div>
                )}

                {isValFailed && (
                  <div className="resolve-banner resolve-banner-error" role="alert">
                    <div>
                      <strong>Validation {validationLabel(validationStatus).toLowerCase()}:</strong>{' '}
                      The applied change is still on disk. Inspect validation output or revert the patch.
                    </div>
                    <button
                      type="button"
                      className="resolve-btn resolve-btn-sm"
                      disabled={inFlight === 'validation'}
                      onClick={() => handleLoadValidation(selectedResId)}
                    >
                      {selectedActions.validationOpen ? 'Hide output' : 'View output'}
                    </button>
                  </div>
                )}

                {actionErr && !isStaleError && (
                  <div className="resolve-banner resolve-banner-error" role="alert">
                    <span><strong>Action failed:</strong> {actionErr}</span>
                  </div>
                )}

                {/* Collapsible Base */}
                <div className="resolve-panel">
                  <button
                    type="button"
                    className="resolve-base-toggle"
                    aria-expanded={baseExpanded}
                    onClick={() => setBaseExpanded((prev) => !prev)}
                  >
                    <span>Base</span>
                    <span className="resolve-muted resolve-mono">{baseExpanded ? 'Hide [b]' : 'Show [b]'}</span>
                  </button>
                  {baseExpanded && (
                    <div className="resolve-panel-code">
                      <ResolveCodePane
                        code={sides.base}
                        language={lang}
                        wrap={wrapCode}
                        emptyText="No base content recorded for this conflict."
                      />
                    </div>
                  )}
                </div>

                {/* Ours and Theirs side by side */}
                <div className="resolve-sbs-grid">
                  <div className="resolve-panel resolve-panel-ours">
                    <div className="resolve-panel-header">
                      <span>Ours</span>
                    </div>
                    <div className="resolve-panel-code">
                      <ResolveCodePane
                        code={sides.ours}
                        language={lang}
                        wrap={wrapCode}
                        emptyText="No ours content recorded."
                      />
                    </div>
                  </div>

                  <div className="resolve-panel resolve-panel-theirs">
                    <div className="resolve-panel-header">
                      <span>Theirs</span>
                    </div>
                    <div className="resolve-panel-code">
                      <ResolveCodePane
                        code={sides.theirs}
                        language={lang}
                        wrap={wrapCode}
                        emptyText="No theirs content recorded."
                      />
                    </div>
                  </div>
                </div>

                {/* Verification & provider line */}
                <div className="resolve-meta-line">
                  <div className="resolve-meta-group">
                    <span className="resolve-muted">Provider:</span>
                    <span className="resolve-mono">{providerText || '—'}</span>
                  </div>
                  <div className="resolve-meta-group">
                    {verification && !codeEdited ? (
                      <span
                        className={`resolve-verify-status${
                          verification.status === 'needs_review' ? ' warning' : ' ok'
                        }`}
                      >
                        Check score: {verification.score}/100
                        {verification.status === 'needs_review' ? ' (needs review)' : ''}
                      </span>
                    ) : (
                      <span className="resolve-verify-status unverified">
                        Not verified
                      </span>
                    )}
                    <span className={`resolve-status-tag resolve-status-${currentStatus}`}>
                      {statusLabel(currentStatus)}
                    </span>
                    {isApplied && (
                      <span className={`resolve-status-tag resolve-val-${validationStatus}`}>
                        Validation: {validationLabel(validationStatus)}
                      </span>
                    )}
                  </div>
                </div>

                {/* Verification findings (only shown when verification matches current code) */}
                {verification && !codeEdited && verification.findings?.length > 0 && (
                  <div className="resolve-findings-box">
                    <strong>Deterministic Verification Findings (-{100 - verification.score} pts):</strong>
                    <ul>
                      {verification.findings.map((f, fIdx) => (
                        <li key={`${f.check}-${fIdx}`}>
                          <span className="resolve-finding-check">{f.check}</span> (-{f.weight} pts): {f.details}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {approvalResetNotice && !isApplied && (
                  <div className="resolve-banner resolve-banner-warning" role="status">
                    Result changed after approval — reset to Preview. Preview and approve again before applying.
                  </div>
                )}

                {/* Result (CSS min-height: 220px, no JS height measurement) */}
                {!isGenFailed && (
                  <div className="resolve-panel resolve-result-panel ai-suggestion-block">
                    <div className="resolve-panel-header resolve-result-header">
                      <span>Result{selectedActions.editing ? ' (editing)' : ''}</span>
                      <div className="resolve-result-actions">
                        <button
                          type="button"
                          className="resolve-btn resolve-btn-sm"
                          disabled={!canEdit || !sides.ours}
                          onClick={() => applyDraftChange(selectedItem, selectedResId, sides.ours)}
                        >
                          Use ours
                        </button>
                        <button
                          type="button"
                          className="resolve-btn resolve-btn-sm"
                          disabled={!canEdit || !sides.theirs}
                          onClick={() => applyDraftChange(selectedItem, selectedResId, sides.theirs)}
                        >
                          Use theirs
                        </button>
                        {originalSuggested && effectiveCode !== originalSuggested && (
                          <button
                            type="button"
                            className="resolve-btn resolve-btn-sm"
                            disabled={!canEdit}
                            onClick={() => applyDraftChange(selectedItem, selectedResId, originalSuggested)}
                          >
                            Reset
                          </button>
                        )}
                        <button
                          type="button"
                          className="resolve-btn resolve-btn-sm"
                          disabled={!canEdit || undoStack.length === 0}
                          onClick={() => {
                            if (undoStack.length === 0) return
                            const prev = undoStack[undoStack.length - 1]
                            setItemAction(selectedResId, {
                              draft: prev,
                              undoStack: undoStack.slice(0, -1),
                              diffOpen: false,
                              confirmApply: false,
                            })
                          }}
                        >
                          Undo
                        </button>
                        {hasUnsavedDraft && (
                          <button
                            type="button"
                            className="resolve-btn resolve-btn-sm"
                            disabled={Boolean(inFlight)}
                            onClick={async () => {
                              await handlePreview(selectedItem, selectedResId, selectedActions.draft)
                            }}
                          >
                            Preview Edited Patch
                          </button>
                        )}
                        {canEdit && (
                          <button
                            type="button"
                            className="resolve-btn resolve-btn-sm"
                            onClick={() => {
                              const opening = !selectedActions.editing
                              if (opening) {
                                setItemAction(selectedResId, {
                                  editing: true,
                                  draft: selectedActions.draft ?? baselineCode,
                                })
                              } else {
                                setItemAction(selectedResId, {
                                  editing: false,
                                })
                              }
                            }}
                          >
                            {selectedActions.editing ? 'Done Editing' : 'Edit Before Approving'}
                          </button>
                        )}
                      </div>
                    </div>

                    {selectedActions.editing ? (
                      <textarea
                        className={`resolution-edit-area resolve-result-textarea ${wrapCode ? 'wrap-on' : 'wrap-off'}`}
                        spellCheck={false}
                        aria-label="Editable result code"
                        value={effectiveCode}
                        onChange={(e) => applyDraftChange(selectedItem, selectedResId, e.target.value)}
                      />
                    ) : (
                      <pre className="resolve-result-pre">
                        <ResolveCodePane
                          code={effectiveCode}
                          language={lang}
                          wrap={wrapCode}
                          emptyText="No suggested code available."
                        />
                      </pre>
                    )}
                  </div>
                )}

                {/* Read-only unified patch diff */}
                {selectedActions.diffOpen && diffText && (
                  <div className="resolve-panel">
                    <div className="resolve-panel-header">
                      <span>Unified patch diff</span>
                      <span className="resolve-muted">Read-only preview</span>
                    </div>
                    <div className={`resolve-diff-view ${wrapCode ? 'wrap-on' : 'wrap-off'}`} role="table" aria-label="Patch unified diff">
                      {diffText.split('\n').map((line, lIdx) => {
                        let cls = 'resolve-diff-line'
                        if (line.startsWith('+') && !line.startsWith('+++')) cls += ' add'
                        else if (line.startsWith('-') && !line.startsWith('---')) cls += ' del'
                        else if (line.startsWith('@@')) cls += ' hunk'
                        return (
                          <div key={lIdx} className={cls} role="row">
                            <span role="cell">{line || ' '}</span>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}

                {/* Validation details panel (loaded from GET /api/resolutions/{id}/validation) */}
                {selectedActions.validationOpen && selectedActions.validationDetails && (
                  <div className="resolve-panel">
                    <div className="resolve-panel-header">
                      <span>
                        Validation: {validationLabel(selectedActions.validationDetails.validationStatus || validationStatus)}
                      </span>
                      <span className="resolve-muted resolve-mono">
                        exit {selectedActions.validationDetails.validationExitCode ?? 0} ·{' '}
                        {formatDuration(selectedActions.validationDetails.validationDuration)}
                      </span>
                    </div>
                    <div className="resolve-validation-body">
                      {selectedActions.validationDetails.validationOutput ? (
                        <pre className="resolve-validation-output">
                          {selectedActions.validationDetails.validationOutput}
                        </pre>
                      ) : (
                        <p className="resolve-muted">No validation output recorded.</p>
                      )}
                      {Array.isArray(selectedActions.validationDetails.data) &&
                        selectedActions.validationDetails.data.length > 0 && (
                          <ul className="resolve-audit-list">
                            {selectedActions.validationDetails.data.map((ev) => (
                              <li key={ev.sequence || `${ev.type}-${ev.timestamp}`} className="resolve-mono">
                                <span>{ev.type}</span>
                                <span className="resolve-muted">
                                  {ev.previousStatus ? `${ev.previousStatus} → ${ev.newStatus}` : ev.newStatus}
                                </span>
                                <span className="resolve-muted">{ev.actor}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Pinned action bar at the bottom of the workspace */}
          {activeView === 'workspace' && selectedItem && !isGenFailed && selectedResId && (
            <footer className="resolve-action-bar" aria-label="Patch actions">
              <div className="resolve-stepper" aria-label="Patch safety workflow">
                {[
                  '1. Preview',
                  '2. Approve',
                  '3. Apply',
                  '4. Validate',
                ].map((label, idx) => (
                  <span key={label} className="resolve-stepper-item">
                    <span className={`resolve-step step-${stepStates[idx]}`}>{label}</span>
                    {idx < 3 && <span className="resolve-step-arrow" aria-hidden="true">→</span>}
                  </span>
                ))}
              </div>

              <div className="resolve-action-buttons">
                {selectedActions.confirmApply && !isApplied && !isReverted && (
                  <span className="resolve-confirm-text">
                    Press Enter again to apply this patch to your working tree.
                  </span>
                )}

                {!isApplied && (
                  <button
                    type="button"
                    className="resolve-btn"
                    disabled={Boolean(inFlight) || isReverted || isStale || isManualReview}
                    onClick={() => {
                      if (!hasUnsavedDraft && diffText && selectedActions.diffOpen) {
                        setItemAction(selectedResId, { diffOpen: false })
                      } else {
                        handlePreview(selectedItem, selectedResId, hasUnsavedDraft ? selectedActions.draft : undefined)
                      }
                    }}
                  >
                    {inFlight === 'preview'
                      ? 'Previewing…'
                      : !hasUnsavedDraft && selectedActions.diffOpen && diffText
                        ? 'Hide Diff'
                        : 'Preview Diff'}
                  </button>
                )}

                {!isApplied && !isReverted && (
                  <>
                    <button
                      type="button"
                      className={`resolve-btn resolve-btn-approve${isApprovedEffective ? ' approved' : ''}`}
                      disabled={
                        Boolean(inFlight) ||
                        isApprovedEffective ||
                        hasUnsavedDraft ||
                        isStale ||
                        isManualReview
                      }
                      title={
                        hasUnsavedDraft
                          ? 'Preview your edited code before approving'
                          : undefined
                      }
                      onClick={() => handleApprove(selectedItem, selectedResId)}
                    >
                      {inFlight === 'approve'
                        ? 'Approving…'
                        : isApprovedEffective
                          ? 'Explicitly Approved'
                          : 'Explicitly Approve'}
                    </button>

                    <button
                      type="button"
                      className="resolve-btn resolve-btn-apply"
                      disabled={
                        Boolean(inFlight) ||
                        !isApprovedEffective ||
                        isStale ||
                        isManualReview
                      }
                      title={
                        !isApprovedEffective
                          ? 'Apply is disabled until explicit approval'
                          : 'Apply patch atomically'
                      }
                      onClick={() => handleApply(selectedItem, selectedResId)}
                    >
                      {inFlight === 'apply' ? 'Applying…' : 'Apply Patch'}
                    </button>
                  </>
                )}

                {(isApplied || isReverted || validationStatus !== 'not_run') && (
                  <button
                    type="button"
                    className="resolve-btn"
                    disabled={inFlight === 'validation'}
                    onClick={() => handleLoadValidation(selectedResId)}
                  >
                    {inFlight === 'validation'
                      ? 'Loading…'
                      : selectedActions.validationOpen
                        ? 'Hide Validation'
                        : 'Validation Details'}
                  </button>
                )}

                {isApplied && !selectedActions.confirmRevert && (
                  <button
                    type="button"
                    className="resolve-btn resolve-btn-revert"
                    disabled={Boolean(inFlight)}
                    onClick={() => setItemAction(selectedResId, { confirmRevert: true })}
                  >
                    Revert Applied Patch
                  </button>
                )}

                {isApplied && selectedActions.confirmRevert && (
                  <div className="resolve-revert-confirm">
                    <span className="resolve-confirm-text">
                      Confirm rollback? Refused if subsequent edits were made to this file.
                    </span>
                    <button
                      type="button"
                      className="resolve-btn resolve-btn-revert-confirm"
                      disabled={Boolean(inFlight)}
                      onClick={() => handleRevert(selectedItem, selectedResId, selectedResolution?.postApplyHash)}
                    >
                      {inFlight === 'revert' ? 'Reverting…' : 'Confirm Rollback'}
                    </button>
                    <button
                      type="button"
                      className="resolve-btn"
                      disabled={Boolean(inFlight)}
                      onClick={() => setItemAction(selectedResId, { confirmRevert: false })}
                    >
                      Cancel
                    </button>
                  </div>
                )}

                {isReverted && (
                  <span className="resolve-reverted-note">
                    Patch was safely rolled back to original content.
                  </span>
                )}
              </div>
            </footer>
          )}
        </section>

        {/* Right: Collapsible inspector */}
        <ResolveInspector
          open={inspectorOpen}
          activeTab={inspectorTab}
          onTabChange={setInspectorTab}
          item={selectedItem}
          selectedFile={selectedItem?.file || fileFilter}
          reloadKey={reloadKey}
        />
      </div>
    </div>
  )
}

export default Resolve
