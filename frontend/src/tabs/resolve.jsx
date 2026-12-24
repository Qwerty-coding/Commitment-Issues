import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { API_BASE, fetchJson, isAbort } from '../lib/api'
import { languageForFile } from '../lib/highlightLang'
import ResolveCodePane from '../components/ResolveCodePane'
import ResolveInspector from '../components/ResolveInspector'
import {
  PROVIDER_ERROR_CODES,
  allowsEmptyDeletion,
  computeChangedLines,
  findLatestRegionResolution,
  formatDuration,
  formatErrorDetail,
  getConflictDisplayName,
  getItemKey,
  getRegionSides,
  getSuggestionErrorMessage,
  isCodeEditedFromVerified,
  isItemApplied,
  matchesStatusFilter,
  mergeConflictsWithSuggestions,
  statusLabel,
  validationLabel,
} from './resolveHelpers'
import './resolve.css'

function Resolve({
  initialInspectorOpen = true,
  initialInspectorTab = 'explanation',
} = {}) {
  const location = useLocation()
  const query = new URLSearchParams(location.search)
  const fileFilter = query.get('file') || ''
  const regionParam = query.get('region') ?? ''
  const collisionParam = query.get('collision') || ''

  const [suggestions, setSuggestions] = useState([])
  const [resolutionsMap, setResolutionsMap] = useState({})
  const [analysisList, setAnalysisList] = useState([])
  const [meta, setMeta] = useState(null)
  const [error, setError] = useState(null)
  const [suggestionsStatus, setSuggestionsStatus] = useState({ key: '', state: 'loading', error: null })
  const [globalError, setGlobalError] = useState(null)
  const [loadedKey, setLoadedKey] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const fetchKey = `${fileFilter}|${reloadKey}`
  const suggestionsState = suggestionsStatus.key === fetchKey ? suggestionsStatus.state : 'loading'
  const suggestionsError = suggestionsStatus.key === fetchKey ? suggestionsStatus.error : null
  const targetKey = `${fileFilter}|${regionParam}|${collisionParam}|${reloadKey}`
  const selectedRegionRef = useRef(null)
  const appliedTargetKeyRef = useRef('')

  const routeSig = `${location.pathname}|${initialInspectorOpen}|${initialInspectorTab}`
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
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [evidenceRatio, setEvidenceRatio] = useState(0.48)

  const shortcutsRef = useRef(null)
  const splitContainerRef = useRef(null)
  const oursScrollRef = useRef(null)
  const theirsScrollRef = useRef(null)
  const syncingScrollRef = useRef(false)

  const [searchQuery, setSearchQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [selectedKey, setSelectedKey] = useState('')

  // Per-resolution action & draft state:
  // { [resId]: { inFlight, error, warning, analysisOutdated, diffOpen,
  //              confirmRevert, confirmApply, editing, draft, undoStack,
  //              editedAfterApproval, scoreCleared, validationDetails, validationOpen } }
  const [actionState, setActionState] = useState({})
  const [manualResByRegion, setManualResByRegion] = useState({})
  const [pendingRefresh, setPendingRefresh] = useState(null)

  // Lock page scrolling while Resolve is active so only inner panels scroll.
  useEffect(() => {
    document.documentElement.classList.add('resolve-active')
    document.body.classList.add('resolve-active')
    return () => {
      document.documentElement.classList.remove('resolve-active')
      document.body.classList.remove('resolve-active')
    }
  }, [])

  // Close shortcuts popover when clicking outside.
  useEffect(() => {
    if (!shortcutsOpen) return
    const onPointerDown = (event) => {
      if (shortcutsRef.current && !shortcutsRef.current.contains(event.target)) {
        setShortcutsOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [shortcutsOpen])

  const startSplitResize = useCallback((event) => {
    event.preventDefault()
    const container = splitContainerRef.current
    if (!container) return
    const rect = container.getBoundingClientRect()
    if (rect.height <= 0) return

    const onMove = (moveEvent) => {
      const relative = (moveEvent.clientY - rect.top) / rect.height
      const clamped = Math.min(0.68, Math.max(0.24, relative))
      setEvidenceRatio(clamped)
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [])

  const onSplitterKeyDown = useCallback((event) => {
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setEvidenceRatio((prev) => Math.max(0.24, +(prev - 0.05).toFixed(2)))
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      setEvidenceRatio((prev) => Math.min(0.68, +(prev + 0.05).toFixed(2)))
    }
  }, [])

  const handlePaneScroll = useCallback((source) => {
    if (syncingScrollRef.current) return
    const from = source === 'ours' ? oursScrollRef.current : theirsScrollRef.current
    const to = source === 'ours' ? theirsScrollRef.current : oursScrollRef.current
    if (!from || !to) return
    syncingScrollRef.current = true
    to.scrollTop = from.scrollTop
    to.scrollLeft = from.scrollLeft
    requestAnimationFrame(() => {
      syncingScrollRef.current = false
    })
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const requestKey = fetchKey
    const reqTargetKey = targetKey
    const sugUrl = fileFilter
      ? `${API_BASE}/api/suggestions?file=${encodeURIComponent(fileFilter)}`
      : `${API_BASE}/api/suggestions`
    const resUrl = fileFilter
      ? `${API_BASE}/api/resolutions?file=${encodeURIComponent(fileFilter)}`
      : `${API_BASE}/api/resolutions`
    const analysisUrl = fileFilter
      ? `${API_BASE}/api/analysis?file=${encodeURIComponent(fileFilter)}`
      : `${API_BASE}/api/analysis`

    const pickTargetKey = (merged, prevKey) => {
      if (appliedTargetKeyRef.current !== reqTargetKey && (regionParam !== '' || collisionParam)) {
        const idx = merged.findIndex((it) => {
          if (regionParam !== '') {
            return String(it.regionId ?? '') === String(regionParam) || it.collision?.name === `region_${regionParam}`
          }
          return (
            it.collisionKey === collisionParam ||
            it.collision?.identity === collisionParam ||
            it.collision?.name === collisionParam
          )
        })
        if (idx >= 0) {
          appliedTargetKeyRef.current = reqTargetKey
          return getItemKey(merged[idx], idx)
        }
      }
      if (prevKey && merged.some((it, i) => getItemKey(it, i) === prevKey)) {
        return prevKey
      }
      const prevTarget = selectedRegionRef.current
      if (prevTarget) {
        const idx = merged.findIndex(
          (it) =>
            it.file === prevTarget.file &&
            ((prevTarget.regionId !== '' && String(it.regionId ?? '') === prevTarget.regionId) ||
              (prevTarget.collisionKey && it.collisionKey === prevTarget.collisionKey)),
        )
        if (idx >= 0) {
          return getItemKey(merged[idx], idx)
        }
      }
      return merged.length > 0 ? getItemKey(merged[0], 0) : ''
    }

    const buildResMap = (rawList) => {
      const nextResMap = {}
      const newestBySuggestion = {}
      if (Array.isArray(rawList)) {
        rawList.forEach((r) => {
          if (!r?.id) return
          nextResMap[r.id] = r
          if (r.suggestionId) {
            const prev = newestBySuggestion[r.suggestionId]
            const rTime = r.createdAt ? Date.parse(r.createdAt) : 0
            const pTime = prev?.createdAt ? Date.parse(prev.createdAt) : 0
            if (!prev || rTime > pTime || (rTime === pTime && r.id > prev.id)) {
              newestBySuggestion[r.suggestionId] = r
            }
          }
        })
      }
      return { nextResMap, newestBySuggestion }
    }

    const normalizeSuggestions = (items, newestBySuggestion) =>
      items.map((it) => {
        const newest = it?.id ? newestBySuggestion[it.id] : null
        if (newest && newest.id && newest.id !== it.resolutionId) {
          return { ...it, resolutionId: newest.id }
        }
        return it
      })

    let analysisData = []
    let analysisHasRegions = false
    let resState = { nextResMap: {}, newestBySuggestion: {} }
    let suggestionsSettled = false
    let analysisErr = null
    let chosenTarget = null

    const rememberTarget = (merged, key) => {
      const idx = merged.findIndex((it, i) => getItemKey(it, i) === key)
      if (idx >= 0) {
        const it = merged[idx]
        chosenTarget = {
          file: it.file,
          regionId: String(it.regionId ?? ''),
          collisionKey: it.collisionKey || '',
        }
        selectedRegionRef.current = chosenTarget
      }
      return key
    }

    const analysisPromise = Promise.allSettled([
      fetchJson(analysisUrl, { signal: controller.signal }),
      fetchJson(resUrl, { signal: controller.signal }),
    ]).then(([analysisResult, resResult]) => {
      if (controller.signal.aborted) return

      if (resResult.status === 'fulfilled') {
        resState = buildResMap(resResult.value?.data)
        setResolutionsMap(resState.nextResMap)
      }

      if (analysisResult.status === 'fulfilled' && analysisResult.value?.data) {
        const raw = analysisResult.value.data
        analysisData = Array.isArray(raw) ? raw : [raw]
        setAnalysisList(analysisData)
        const mergedImmediate = mergeConflictsWithSuggestions([], analysisData, fileFilter, {
          suggestionsLoading: !suggestionsSettled,
        })
        analysisHasRegions = mergedImmediate.length > 0
        if (analysisHasRegions) {
          setError(null)
          setSelectedKey((prev) => rememberTarget(mergedImmediate, pickTargetKey(mergedImmediate, prev)))
          setLoadedKey(requestKey)
        }
      } else if (analysisResult.status === 'rejected' && !isAbort(analysisResult.reason)) {
        analysisErr = analysisResult.reason
      }
    })

    const suggestionsPromise = fetchJson(sugUrl, { signal: controller.signal })
      .then(async (payload) => {
        if (controller.signal.aborted) return
        await analysisPromise
        if (controller.signal.aborted) return
        suggestionsSettled = true

        const items = Array.isArray(payload?.data) ? payload.data : []
        const hasNewRes = items.some((it) => it?.resolutionId && !resState.nextResMap[it.resolutionId])
        if (hasNewRes) {
          try {
            const refreshed = await fetchJson(resUrl, { signal: controller.signal })
            if (controller.signal.aborted) return
            resState = buildResMap(refreshed?.data)
            setResolutionsMap(resState.nextResMap)
          } catch (resErr) {
            if (isAbort(resErr)) return
            console.warn('Could not refresh resolutions after suggestions:', resErr)
          }
        }

        const normalizedItems = normalizeSuggestions(items, resState.newestBySuggestion)
        const merged = mergeConflictsWithSuggestions(normalizedItems, analysisData, fileFilter, {
          suggestionsLoading: false,
        })

        setSuggestions(normalizedItems)
        setMeta(payload.meta || null)
        setSuggestionsStatus({ key: requestKey, state: 'ready', error: null })
        setError(null)
        if (chosenTarget) selectedRegionRef.current = chosenTarget
        setSelectedKey((prev) => rememberTarget(merged, pickTargetKey(merged, prev)))
        setLoadedKey(requestKey)
      })
      .catch(async (err) => {
        if (isAbort(err)) return
        await analysisPromise
        if (controller.signal.aborted) return
        suggestionsSettled = true
        console.error('Error fetching suggestions:', err)

        setSuggestions([])
        setMeta(null)

        if (analysisHasRegions) {
          // Keep conflicts from /api/analysis usable even if suggestions failed.
          setSuggestionsStatus({
            key: requestKey,
            state: 'error',
            error: { message: err.message, code: err.code || '', provider: err.provider || '' },
          })
          setError(null)
          setLoadedKey(requestKey)
        } else {
          const finalErr = err || analysisErr
          setResolutionsMap({})
          setAnalysisList([])
          setSuggestionsStatus({ key: requestKey, state: 'error', error: null })
          setError({ message: finalErr.message, code: finalErr.code || '', provider: finalErr.provider || '' })
          setLoadedKey(requestKey)
        }
      })

    void suggestionsPromise

    return () => controller.abort()
  }, [fileFilter, regionParam, collisionParam, fetchKey, targetKey])

  const loading = loadedKey !== fetchKey

  const retry = useCallback(() => {
    setError(null)
    setGlobalError(null)
    setActionState({})
    setManualResByRegion({})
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

  const applyDraftChange = (item, stateKey, resId, nextCode, recordUndo = true) => {
    if (!stateKey) return
    const resolution = resId ? resolutionsMap[resId] || null : null
    const originalSuggested = item?.resolution?.suggested_code ?? ''
    const storedReplacement = resolution?.replacement
    const wasApproved =
      resolution?.approvalStatus === 'approved' || resolution?.status === 'approved'

    setActionState((prev) => {
      const existing = prev[stateKey] || {}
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
        [stateKey]: {
          ...existing,
          draft: nextCode,
          undoStack: nextUndo,
          diffOpen: false,
          confirmApply: false,
          confirmEmpty: false,
          scoreCleared: true,
          editedAfterApproval: Boolean(existing.editedAfterApproval || wasApproved),
          error: null,
        },
      }
    })
  }

  const handlePreview = async (item, resId, editedCode, options = {}) => {
    const fallbackKey =
      options.stateKey ||
      resId ||
      getItemKey(item, 0)
    if (!item) return false
    const currentRes = resId ? resolutionsMap[resId] || null : null
    const targetCode =
      editedCode !== undefined
        ? editedCode
        : (currentRes?.replacement ?? item?.resolution?.suggested_code ?? '')
    const itemSides = getRegionSides(item, currentRes, analysisList)

    if ((editedCode !== undefined || !resId) && String(targetCode).trim() === '') {
      if (!allowsEmptyDeletion(itemSides)) {
        setItemAction(fallbackKey, {
          inFlight: null,
          confirmEmpty: false,
          error: 'Empty replacement is only supported when one side of the conflict is empty.',
        })
        return false
      }
      if (!options.confirmEmpty) {
        setItemAction(fallbackKey, {
          inFlight: null,
          confirmEmpty: true,
          error: null,
        })
        return false
      }
    }

    setItemAction(fallbackKey, { inFlight: 'preview', error: null, confirmEmpty: false })
    try {
      let targetResId = resId
      let targetRevision = currentRes?.revision || item.revision || 0

      // When no resolution exists yet (manual mode without AI), create one via
      // the existing whole-region endpoint before previewing.
      if (!targetResId) {
        const regionId = item.regionId !== undefined && item.regionId !== '' ? String(item.regionId) : ''
        if (!regionId) {
          throw new Error('Cannot create a manual resolution without a conflict region ID.')
        }
        const priorForRegion = findLatestRegionResolution(resolutionsMap, item.file, regionId)
        const requestedRev = item.revision || priorForRegion?.revision || 0
        const createResp = await fetch(`${API_BASE}/api/resolutions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            repositoryRoot: item.repository,
            file: item.file,
            regionId,
            ...(requestedRev > 0 ? { revision: requestedRev } : {}),
            replacement: targetCode,
          }),
        })
        const createPayload = await createResp.json()
        if (!createResp.ok || !createPayload?.success) {
          throw new Error(createPayload?.error?.message || createPayload?.error?.code || 'Could not create manual resolution')
        }
        const createdRes = createPayload.data
        targetResId = createdRes.id
        targetRevision = createdRes.revision || targetRevision
        setResolutionsMap((prev) => ({ ...prev, [targetResId]: createdRes }))
        setManualResByRegion((prev) => ({ ...prev, [`${item.file}|${regionId}`]: targetResId }))

        if (createdRes.status === 'manual_review') {
          setActionState((prev) => {
            const next = { ...prev }
            delete next[fallbackKey]
            next[targetResId] = { inFlight: null, error: null, confirmEmpty: false }
            return next
          })
          return false
        }
      }

      const resp = await fetch(`${API_BASE}/api/resolutions/${targetResId}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resolutionId: targetResId,
          repositoryRoot: item.repository,
          file: item.file,
          suggestionRevision: targetRevision || 1,
          ...(editedCode !== undefined || !resId ? { replacement: targetCode } : {}),
        }),
      })
      const payload = await resp.json()
      if (!resp.ok || !payload?.success) {
        throw new Error(payload?.error?.message || payload?.error?.code || 'Preview failed')
      }
      setResolutionsMap((prev) => ({ ...prev, [targetResId]: payload.data }))
      setActionState((prev) => {
        const next = { ...prev }
        if (fallbackKey !== targetResId) delete next[fallbackKey]
        next[targetResId] = {
          ...(next[targetResId] || {}),
          inFlight: null,
          diffOpen: true,
          error: null,
          editing: false,
          draft: undefined,
          undoStack: [],
          editedAfterApproval: false,
          scoreCleared: false,
          confirmApply: false,
          confirmEmpty: false,
          proposedContent: payload.proposedContent || null,
          regionResolutionIds: Array.isArray(payload.regionResolutionIds) ? payload.regionResolutionIds : null,
        }
        return next
      })
      return true
    } catch (err) {
      setItemAction(fallbackKey, { inFlight: null, error: err.message })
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
      const revertedRes = payload.data
      const siblingIDs = Array.isArray(payload.revertedResolutionIds) ? payload.revertedResolutionIds : []
      const needsRefresh = payload.analysisReanchored === false
      setResolutionsMap((prev) => {
        const next = { ...prev }
        if (revertedRes) {
          next[resId] = revertedRes
        }
        for (const siblingID of siblingIDs) {
          if (siblingID && siblingID !== resId && next[siblingID]) {
            next[siblingID] = {
              ...next[siblingID],
              status: 'reverted',
              approvalStatus: 'expired',
              approvedAt: undefined,
              regionId: revertedRes?.regionId ?? next[siblingID].regionId,
              contentHash: revertedRes?.contentHash ?? next[siblingID].contentHash,
              revertedAt: revertedRes?.revertedAt ?? next[siblingID].revertedAt,
            }
          }
        }
        return next
      })
      setActionState((prev) => {
        const next = {
          ...prev,
          [resId]: {
            ...prev[resId],
            inFlight: null,
            confirmRevert: false,
            diffOpen: false,
            editing: false,
            draft: undefined,
            undoStack: [],
            editedAfterApproval: false,
            confirmApply: false,
            analysisOutdated: needsRefresh,
            warning: needsRefresh
              ? (payload.warning || 'File was restored on disk, but the stored analysis could not be re-anchored automatically. Refresh analysis before resolving again.')
              : null,
            error: null,
          },
        }
        for (const siblingID of siblingIDs) {
          if (siblingID && siblingID !== resId && next[siblingID]) {
            next[siblingID] = {
              ...next[siblingID],
              inFlight: null,
              confirmRevert: false,
              diffOpen: false,
              editing: false,
              draft: undefined,
              undoStack: [],
              editedAfterApproval: false,
              confirmApply: false,
              error: null,
            }
          }
        }
        return next
      })
    } catch (err) {
      setItemAction(resId, { inFlight: null, error: err.message })
    }
  }

  const handleResolveAgain = async (item, resId) => {
    if (!item) return
    setItemAction(resId, { inFlight: 'resolve_again', error: null })
    try {
      const priorRes = resId ? resolutionsMap[resId] : null
      const replacement = priorRes?.replacement ?? item?.resolution?.suggested_code ?? ''
      const regionId = String(priorRes?.regionId ?? item.regionId ?? '')
      const resp = await fetch(`${API_BASE}/api/resolutions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          suggestionId: item.id || '',
          repositoryRoot: item.repository,
          file: item.file,
          collisionKey: item.collisionKey || '',
          revision: item.revision || 1,
          regionId,
          replacement,
        }),
      })
      const payload = await resp.json()
      if (!resp.ok || !payload?.success) {
        const code = payload?.error?.code || ''
        const message = payload?.error?.message || code || 'Could not create a fresh proposal'
        setItemAction(resId, {
          inFlight: null,
          analysisOutdated: code === 'STALE_FILE',
          warning: code === 'STALE_FILE'
            ? 'Stored analysis is outdated for this file. Refresh analysis before resolving again.'
            : null,
          error: code === 'STALE_FILE' ? null : message,
        })
        return
      }
      const freshRes = payload.data
      setResolutionsMap((prev) => ({ ...prev, [freshRes.id]: freshRes }))
      if (!item.id || freshRes.collisionKey === '') {
        setManualResByRegion((prev) => ({
          ...prev,
          [`${item.file}|${freshRes.regionId ?? item.regionId ?? ''}`]: freshRes.id,
        }))
      }
      setSuggestions((prev) =>
        prev.map((sug) => (sug.id === item.id || sug.resolutionId === resId ? { ...sug, resolutionId: freshRes.id } : sug)),
      )
      setActionState((prev) => {
        const next = { ...prev }
        if (resId) delete next[resId]
        next[freshRes.id] = {}
        return next
      })
      setPendingRefresh(null)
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
    setPendingRefresh(null)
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

  // Merge all conflict regions from /api/analysis with /api/suggestions and
  // preserve any manual resolution created for a region without AI.
  const allConflicts = useMemo(() => {
    const merged = mergeConflictsWithSuggestions(suggestions, analysisList, fileFilter, {
      suggestionsLoading: suggestionsState === 'loading',
    })
    return merged.map((item) => {
      const regionKey =
        item.regionId !== undefined && item.regionId !== '' ? `${item.file}|${item.regionId}` : ''
      const manualId = regionKey ? manualResByRegion[regionKey] : ''
      const manualRes =
        manualId && resolutionsMap[manualId]
          ? resolutionsMap[manualId]
          : regionKey && (!item.resolutionId || item.status === 'failed' || item.status === 'no_suggestion')
            ? findLatestRegionResolution(resolutionsMap, item.file, item.regionId, { manualOnly: true })
            : null
      if (!manualRes) return item
      // Never let a later AI suggestion silently overwrite an active manual resolution.
      const keepManual =
        Boolean(manualId) ||
        !item.resolutionId ||
        item.status === 'failed' ||
        item.status === 'no_suggestion'
      if (!keepManual) return item
      return {
        ...item,
        resolutionId: manualRes.id,
        revision: manualRes.revision || item.revision,
        status: manualRes.status || item.status,
      }
    })
  }, [suggestions, analysisList, fileFilter, suggestionsState, manualResByRegion, resolutionsMap])

  const displayItems = useMemo(
    () =>
      allConflicts.map((item, index) => ({
        item,
        key: getItemKey(item, index),
        displayName: getConflictDisplayName(item, analysisList),
      })),
    [allConflicts, analysisList],
  )

  const getAtRiskFileConflicts = (file, excludeResId) =>
    displayItems
      .filter(({ item }) => item.file === file && item.resolutionId && item.resolutionId !== excludeResId)
      .map(({ item, displayName }) => {
        const res = resolutionsMap[item.resolutionId]
        const act = actionState[item.resolutionId] || {}
        const original = item?.resolution?.suggested_code ?? ''
        const baseline = res?.replacement !== undefined ? res.replacement : original
        const hasDraft = act.draft !== undefined && act.draft !== baseline
        const reasons = []
        if (res?.approvalStatus === 'approved' || res?.status === 'approved') reasons.push('approved')
        else if (res?.status === 'previewed') reasons.push('previewed')
        if (hasDraft || act.editedAfterApproval) reasons.push('unsaved edits')
        if (reasons.length === 0) return null
        return { id: item.resolutionId, name: displayName, reasons }
      })
      .filter(Boolean)

  const requestRefreshAnalysis = (item, resId) => {
    const atRisk = getAtRiskFileConflicts(item.file, resId)
    if (atRisk.length > 0) {
      setPendingRefresh({ item, resId, atRisk })
      return
    }
    handleRefreshAnalysis(item)
  }

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return displayItems.filter(({ item, displayName }) => {
      const res = item.resolutionId ? resolutionsMap[item.resolutionId] : null
      const currentStatus = res?.status || item.status || 'proposed'
      if (!matchesStatusFilter(statusFilter, currentStatus, item.status)) return false
      if (!q) return true
      const rawName = (item.collision?.name || '').toLowerCase()
      const file = (item.file || '').toLowerCase()
      return displayName.toLowerCase().includes(q) || rawName.includes(q) || file.includes(q)
    })
  }, [displayItems, resolutionsMap, searchQuery, statusFilter])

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
  const selectedDisplayName = activeEntry?.displayName || ''
  const selectedResId = selectedItem?.resolutionId || ''
  const selectedStateKey = selectedResId || activeEntry?.key || ''
  const selectedResolution = selectedResId ? resolutionsMap[selectedResId] || null : null
  const selectedActions = selectedStateKey ? actionState[selectedStateKey] || {} : {}

  // Keep keyboard handler fresh synchronously before user events fire.
  const keyStateRef = useRef(null)
  const confirmApplyTimer = useRef(null)

  useLayoutEffect(() => {
    if (selectedItem) {
      selectedRegionRef.current = {
        file: selectedItem.file,
        regionId: String(selectedItem.regionId ?? ''),
        collisionKey: selectedItem.collisionKey || '',
      }
    }
    keyStateRef.current = {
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

      if (event.key === 'Escape') {
        setShortcutsOpen(false)
        return
      }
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
      if (!item || !resId || item.status === 'failed' || item.status === 'no_suggestion' || item.status === 'generating') return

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
      const diffText = resolution?.previewDiff || resolution?.preview_diff || ''
      const hasPreviewedCurrent =
        !hasUnsavedDraft &&
        !actions.editedAfterApproval &&
        (currentStatus === 'previewed' || Boolean(diffText))
      const isApprovedEffective =
        resolution?.approvalStatus === 'approved' && !actions.editedAfterApproval && !hasUnsavedDraft

      switch (event.key) {
        case 'a':
          if (actions.inFlight || isApplied || isReverted || isStale || isManualReview || isApprovedEffective) return
          event.preventDefault()
          if (!hasPreviewedCurrent) {
            st.setItemAction(resId, {
              error: 'Preview this resolution first (press "p").',
            })
            return
          }
          st.handleApprove(item, resId)
          break
        case 'p':
          if (actions.inFlight || isApplied || isReverted || isStale || isManualReview) return
          event.preventDefault()
          if (!hasUnsavedDraft && diffText && actions.diffOpen) {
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
                : !hasPreviewedCurrent
                  ? 'Preview this resolution first (press "p").'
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

  const sides = getRegionSides(selectedItem, selectedResolution, analysisList)
  const changedLines = useMemo(
    () => computeChangedLines(sides.ours, sides.theirs, sides.base),
    [sides.ours, sides.theirs, sides.base],
  )

  const hasPartialFailure = Boolean(meta && meta.failed > 0)
  const canRetry = Boolean(meta && (meta.retryable || hasPartialFailure))
  const providerUnavailable = Boolean(error && PROVIDER_ERROR_CODES.has(error.code))

  const appliedCount = allConflicts.filter((it) => {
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
        <div
          className={`resolve-state-box ${providerUnavailable || error.code === 'TIMEOUT' ? 'resolve-state-warning' : 'resolve-state-error'}`}
          role="alert"
        >
          <h2>{getSuggestionErrorMessage(error.code, error.message, error.provider || meta?.provider || '')}</h2>
          <details className="resolve-error-details">
            <summary>Technical details</summary>
            <p className="resolve-state-detail">{formatErrorDetail(error.code, error.message)}</p>
          </details>
          <button type="button" className="resolve-btn" onClick={retry}>
            Retry
          </button>
        </div>
      </div>
    )
  }

  if (allConflicts.length === 0) {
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
  const isGenFailed = selectedItem?.status === 'failed' && !selectedResId
  const isNoSuggestion = selectedItem?.status === 'no_suggestion' && !selectedResId
  const isGenerating = selectedItem?.status === 'generating' && !selectedResId
  const hasRegionId = selectedItem?.regionId !== undefined && selectedItem?.regionId !== ''
  const showManualWorkspace = !isGenerating && (Boolean(selectedResId) || hasRegionId)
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

  const diffText = selectedResolution?.previewDiff || selectedResolution?.preview_diff || ''
  const showDiffPreview = Boolean(selectedActions.diffOpen && diffText)
  const hasPreviewedCurrent =
    !hasUnsavedDraft &&
    !selectedActions.editedAfterApproval &&
    (currentStatus === 'previewed' || Boolean(diffText))

  const isApprovedServer = selectedResolution?.approvalStatus === 'approved'
  const isApprovedEffective =
    !isReverted && isApprovedServer && !selectedActions.editedAfterApproval && !hasUnsavedDraft
  const approvalResetNotice = Boolean(selectedActions.editedAfterApproval)

  const lang = languageForFile(selectedItem?.file)
  const undoStack = selectedActions.undoStack || []
  const canEdit =
    showManualWorkspace &&
    !isApplied &&
    !isReverted &&
    !isStale &&
    !isManualReview
  const editButtonLabel = selectedActions.editing
    ? 'Done Editing'
    : isApprovedEffective
      ? 'Edit'
      : 'Edit Before Approving'

  // Stepper progression state (Preview -> Approve -> Apply -> Validate).
  const stepStates = ['upcoming', 'upcoming', 'upcoming', 'upcoming']
  if (isApplied) {
    stepStates[0] = 'done'
    stepStates[1] = 'done'
    stepStates[2] = 'done'
    if (isValFailed) stepStates[3] = 'failed'
    else if (validationStatus === 'passed') stepStates[3] = 'done'
    else stepStates[3] = 'active'
  } else if (isReverted) {
    // Reverted resets all steps.
  } else if (approvalResetNotice || hasUnsavedDraft) {
    stepStates[0] = 'active'
  } else if (isApprovedEffective) {
    stepStates[0] = 'done'
    stepStates[1] = 'done'
    stepStates[2] = 'active'
  } else if (hasPreviewedCurrent) {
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
            {appliedCount} of {allConflicts.length} applied
          </span>
          {fileFilter && (
            <span className="resolve-muted">
              Filtered: <code className="resolve-mono">{fileFilter}</code>{' '}
              <Link to="/resolve">Show all</Link>
            </span>
          )}
        </div>
        <div className="resolve-status-meta" ref={shortcutsRef}>
          <button
            type="button"
            className={`resolve-btn resolve-btn-sm resolve-help-btn${shortcutsOpen ? ' active' : ''}`}
            aria-label="Keyboard shortcuts"
            aria-expanded={shortcutsOpen}
            title="Keyboard shortcuts"
            onClick={() => setShortcutsOpen((prev) => !prev)}
          >
            ?
          </button>
          {shortcutsOpen && (
            <div className="resolve-shortcuts-popover" role="dialog" aria-label="Keyboard shortcuts">
              <div className="resolve-shortcuts-title">Keyboard shortcuts</div>
              <dl className="resolve-shortcuts-list">
                <div><dt><kbd>j</kbd> / <kbd>k</kbd></dt><dd>Next / previous conflict</dd></div>
                <div><dt><kbd>p</kbd></dt><dd>Toggle diff preview</dd></div>
                <div><dt><kbd>a</kbd></dt><dd>Approve proposal</dd></div>
                <div><dt><kbd>Enter</kbd> ×2</dt><dd>Apply approved patch</dd></div>
                <div><dt><kbd>b</kbd></dt><dd>Toggle Base</dd></div>
                <div><dt><kbd>w</kbd></dt><dd>Toggle line wrap</dd></div>
                <div><dt><kbd>]</kbd></dt><dd>Toggle Inspector</dd></div>
                <div><dt><kbd>Esc</kbd></dt><dd>Close this popover</dd></div>
              </dl>
            </div>
          )}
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

      {suggestionsError && (
        <div className="resolve-banner resolve-banner-warning" role="alert">
          <div className="resolve-banner-main">
            <span>
              {getSuggestionErrorMessage(
                suggestionsError.code,
                suggestionsError.message,
                suggestionsError.provider || meta?.provider || '',
              )}
            </span>
            <details className="resolve-error-details">
              <summary>Technical details</summary>
              <span className="resolve-state-detail">
                {formatErrorDetail(suggestionsError.code, suggestionsError.message)}
              </span>
            </details>
          </div>
          <button type="button" className="resolve-btn resolve-btn-sm" onClick={retry}>
            Retry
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
                  {entries.map(({ item, key, displayName }) => {
                    const res = item.resolutionId ? resolutionsMap[item.resolutionId] : null
                    const st = res?.status || item.status || 'proposed'
                    const isSelected = activeEntry?.key === key
                    return (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        title={displayName}
                        className={`resolve-list-item${isSelected ? ' active' : ''}`}
                        onClick={() => setSelectedKey(key)}
                      >
                        <span className="resolve-item-main">
                          <span className="resolve-item-name" title={displayName}>
                            {displayName}
                          </span>
                          <span className="resolve-item-meta">
                            {item.collision?.line ? `Line ${item.collision.line}` : 'Line unknown'}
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

        {/* Center: Workspace */}
        <section className="resolve-center" aria-label="Conflict workspace">
          <div className="resolve-workspace-header">
            <div className="resolve-breadcrumb">
              {selectedItem && (
                <>
                  <span className="resolve-mono resolve-file-crumb" title={selectedItem.file}>{selectedItem.file}</span>
                  <span className="resolve-muted">›</span>
                  <span className="resolve-mono resolve-strong resolve-name-crumb" title={selectedDisplayName}>
                    {selectedDisplayName}
                  </span>
                  {selectedItem.collision?.line ? (
                    <span className="resolve-muted">· Line {selectedItem.collision.line}</span>
                  ) : null}
                  {selectedItem.regionId !== undefined && selectedItem.regionId !== '' && (
                    <span className="resolve-muted">Region #{selectedItem.regionId}</span>
                  )}
                  {selectedItem.revision && (
                    <span className="resolve-muted">Rev {selectedItem.revision}</span>
                  )}
                </>
              )}
            </div>

            <div className="resolve-header-controls">
              <button
                type="button"
                className={`resolve-btn resolve-btn-sm${wrapCode ? ' active' : ''}`}
                onClick={() => setWrapCode((prev) => !prev)}
                title="Toggle line wrapping (w)"
              >
                Wrap: {wrapCode ? 'ON' : 'OFF'}
              </button>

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

          <div className="resolve-workspace-body workspace-view">
            {!selectedItem && (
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

            {selectedItem && (
              <>
                {/* Problem / state banners */}
                {isGenerating && (
                  <div className="resolve-banner" role="status">
                    <div>
                      <strong>Generating suggestion…</strong> Conflict details are available while the proposal loads in the background.
                    </div>
                  </div>
                )}

                {isNoSuggestion && !suggestionsError && (
                  <div className="resolve-banner resolve-banner-warning" role="status">
                    <div>
                      No suggestion available for this conflict. Click Retry to try again.
                    </div>
                    <button type="button" className="resolve-btn resolve-btn-sm" onClick={retry}>
                      Retry
                    </button>
                  </div>
                )}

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

                {(isStale || isStaleError || selectedActions.analysisOutdated) && (
                  <div className="resolve-banner resolve-banner-warning" role="alert">
                    <div>
                      <strong>{selectedActions.analysisOutdated ? 'Analysis outdated:' : 'Stale file:'}</strong>{' '}
                      {selectedActions.warning ||
                        'The working-tree file or conflict region changed after analysis. Re-analyze before approving or applying.'}
                    </div>
                    <button
                      type="button"
                      className="resolve-btn resolve-btn-sm"
                      onClick={() => requestRefreshAnalysis(selectedItem, selectedResId)}
                    >
                      Refresh Analysis
                    </button>
                  </div>
                )}

                {pendingRefresh && pendingRefresh.item?.file === selectedItem?.file && (
                  <div className="resolve-banner resolve-banner-warning" role="alert">
                    <div>
                      <strong>Warning:</strong> Refreshing analysis for{' '}
                      <code className="resolve-mono">{pendingRefresh.item.file}</code> will mark these other
                      conflicts stale and discard their approvals or edits:{' '}
                      {pendingRefresh.atRisk
                        .map((entry) => `${entry.name} (${entry.reasons.join(', ')})`)
                        .join('; ')}
                      .
                    </div>
                    <div className="resolve-action-buttons">
                      <button
                        type="button"
                        className="resolve-btn resolve-btn-sm"
                        onClick={() => handleRefreshAnalysis(pendingRefresh.item)}
                      >
                        Refresh Analysis Anyway
                      </button>
                      <button
                        type="button"
                        className="resolve-btn resolve-btn-sm"
                        onClick={() => setPendingRefresh(null)}
                      >
                        Cancel
                      </button>
                    </div>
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

                {approvalResetNotice && !isApplied && (
                  <div className="resolve-banner resolve-banner-warning" role="status">
                    Result changed after approval — reset to Preview. Preview and approve again before applying.
                  </div>
                )}

                {/* Collapsible Base */}
                <div className="resolve-panel resolve-base-panel">
                  <button
                    type="button"
                    className="resolve-base-toggle"
                    aria-expanded={baseExpanded}
                    onClick={() => setBaseExpanded((prev) => !prev)}
                  >
                    <span>Base</span>
                    <span className="resolve-muted">{baseExpanded ? 'Hide [b]' : 'Show [b]'}</span>
                  </button>
                  {baseExpanded && (
                    <div className="resolve-base-code">
                      <ResolveCodePane
                        code={sides.base}
                        language={lang}
                        wrap={wrapCode}
                        emptyText="No base content recorded for this conflict."
                      />
                    </div>
                  )}
                </div>

                {/* Resizable vertical split: Ours/Theirs above, Result (or Diff preview) below */}
                <div className="resolve-split-container" ref={splitContainerRef}>
                  <div
                    className="resolve-split-top"
                    style={{ flex: !showManualWorkspace ? '1 1 0' : `${evidenceRatio} 1 0` }}
                  >
                    <div className="resolve-sbs-grid">
                      <div className="resolve-panel resolve-panel-ours resolve-fill-panel">
                        <div className="resolve-panel-header">
                          <span>Ours</span>
                        </div>
                        <div
                          className="resolve-panel-code"
                          ref={oursScrollRef}
                          onScroll={() => handlePaneScroll('ours')}
                          data-testid="ours-scroll-pane"
                        >
                          <ResolveCodePane
                            code={sides.ours}
                            language={lang}
                            wrap={wrapCode}
                            changedLines={changedLines.oursChanged}
                            tone="ours"
                            emptyText="No ours content recorded."
                          />
                        </div>
                      </div>

                      <div className="resolve-panel resolve-panel-theirs resolve-fill-panel">
                        <div className="resolve-panel-header">
                          <span>Theirs</span>
                        </div>
                        <div
                          className="resolve-panel-code"
                          ref={theirsScrollRef}
                          onScroll={() => handlePaneScroll('theirs')}
                          data-testid="theirs-scroll-pane"
                        >
                          <ResolveCodePane
                            code={sides.theirs}
                            language={lang}
                            wrap={wrapCode}
                            changedLines={changedLines.theirsChanged}
                            tone="theirs"
                            emptyText="No theirs content recorded."
                          />
                        </div>
                      </div>
                    </div>
                  </div>

                  {showManualWorkspace && (
                    <>
                      <div
                        className="resolve-splitter"
                        role="separator"
                        aria-orientation="horizontal"
                        aria-label="Resize Ours/Theirs and Result panes"
                        aria-valuemin={24}
                        aria-valuemax={68}
                        aria-valuenow={Math.round(evidenceRatio * 100)}
                        tabIndex={0}
                        onMouseDown={startSplitResize}
                        onKeyDown={onSplitterKeyDown}
                        title="Drag to resize Ours/Theirs and Result"
                      />

                      <div
                        className="resolve-split-bottom"
                        style={{ flex: `${+(1 - evidenceRatio).toFixed(2)} 1 0` }}
                      >
                        {/* Verification & provider line */}
                        <div className="resolve-meta-line">
                          <div className="resolve-meta-group">
                            <span className="resolve-muted">Provider:</span>
                            <span>{providerText || '—'}</span>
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
                        {verification && !codeEdited && verification.findings?.length > 0 && !showDiffPreview && !selectedActions.validationOpen && (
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

                        {/* Slot: Validation Details OR Preview Diff OR Result */}
                        {selectedActions.validationOpen && selectedActions.validationDetails ? (
                          <div className="resolve-panel resolve-slot-panel">
                            <div className="resolve-panel-header">
                              <span>
                                Validation: {validationLabel(selectedActions.validationDetails.validationStatus || validationStatus)}
                                <span className="resolve-muted" style={{ marginLeft: 8, fontWeight: 400 }}>
                                  exit {selectedActions.validationDetails.validationExitCode ?? 0} ·{' '}
                                  {formatDuration(selectedActions.validationDetails.validationDuration)}
                                </span>
                              </span>
                              <button
                                type="button"
                                className="resolve-btn resolve-btn-sm"
                                onClick={() => setItemAction(selectedResId, { validationOpen: false })}
                              >
                                Back to Result
                              </button>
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
                                      <li key={ev.sequence || `${ev.type}-${ev.timestamp}`}>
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
                        ) : showDiffPreview ? (
                          <div className="resolve-panel resolve-slot-panel">
                            <div className="resolve-panel-header">
                              <span>
                                Unified patch diff{' '}
                                <span className="resolve-muted" style={{ fontWeight: 400 }}>Read-only preview</span>
                              </span>
                              <button
                                type="button"
                                className="resolve-btn resolve-btn-sm"
                                onClick={() => setItemAction(selectedResId, { diffOpen: false })}
                              >
                                Back to Result
                              </button>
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
                        ) : (
                          <div className="resolve-panel resolve-slot-panel ai-suggestion-block">
                            <div className="resolve-panel-header resolve-result-header">
                              <span>
                                {isReverted
                                  ? 'Result — Previous proposal, not on disk'
                                  : `Result${selectedActions.editing ? ' (editing)' : ''}`}
                              </span>
                              <div className="resolve-result-actions">
                                <button
                                  type="button"
                                  className="resolve-btn resolve-btn-sm"
                                  disabled={!canEdit || !sides.ours}
                                  onClick={() => applyDraftChange(selectedItem, selectedStateKey, selectedResId, sides.ours)}
                                >
                                  Use ours
                                </button>
                                <button
                                  type="button"
                                  className="resolve-btn resolve-btn-sm"
                                  disabled={!canEdit || !sides.theirs}
                                  onClick={() => applyDraftChange(selectedItem, selectedStateKey, selectedResId, sides.theirs)}
                                >
                                  Use theirs
                                </button>
                                {originalSuggested && effectiveCode !== originalSuggested && (
                                  <button
                                    type="button"
                                    className="resolve-btn resolve-btn-sm"
                                    disabled={!canEdit}
                                    onClick={() => applyDraftChange(selectedItem, selectedStateKey, selectedResId, originalSuggested)}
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
                                    setItemAction(selectedStateKey, {
                                      draft: prev,
                                      undoStack: undoStack.slice(0, -1),
                                      diffOpen: false,
                                      confirmApply: false,
                                      confirmEmpty: false,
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
                                      await handlePreview(selectedItem, selectedResId, selectedActions.draft, { stateKey: selectedStateKey })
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
                                        setItemAction(selectedStateKey, {
                                          editing: true,
                                          diffOpen: false,
                                          draft: selectedActions.draft ?? baselineCode,
                                        })
                                      } else {
                                        setItemAction(selectedStateKey, {
                                          editing: false,
                                        })
                                      }
                                    }}
                                  >
                                    {editButtonLabel}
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
                                onChange={(e) => applyDraftChange(selectedItem, selectedStateKey, selectedResId, e.target.value)}
                              />
                            ) : (
                              <pre className="resolve-result-pre">
                                <ResolveCodePane
                                  code={effectiveCode}
                                  language={lang}
                                  wrap={wrapCode}
                                  emptyText={
                                    selectedResId
                                      ? 'No suggested code available.'
                                      : 'Choose Use ours, Use theirs, or Edit to resolve manually.'
                                  }
                                />
                              </pre>
                            )}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              </>
            )}
          </div>

          {/* Pinned action bar at the bottom of the workspace */}
          {selectedItem && showManualWorkspace && (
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
                {selectedActions.confirmEmpty && !isApplied && !isReverted && (
                  <div className="resolve-revert-confirm">
                    <span className="resolve-confirm-text">
                      Delete all code in this conflict region?
                    </span>
                    <button
                      type="button"
                      className="resolve-btn resolve-btn-revert-confirm"
                      disabled={Boolean(inFlight)}
                      onClick={() =>
                        handlePreview(selectedItem, selectedResId, selectedActions.draft ?? effectiveCode, {
                          stateKey: selectedStateKey,
                          confirmEmpty: true,
                        })
                      }
                    >
                      Confirm Delete
                    </button>
                    <button
                      type="button"
                      className="resolve-btn"
                      disabled={Boolean(inFlight)}
                      onClick={() => setItemAction(selectedStateKey, { confirmEmpty: false })}
                    >
                      Cancel
                    </button>
                  </div>
                )}

                {selectedActions.confirmApply && !isApplied && !isReverted && (
                  <span className="resolve-confirm-text">
                    Press Enter again to apply this patch to your working tree.
                  </span>
                )}

                {!isApplied && !isReverted && (
                  <button
                    type="button"
                    className="resolve-btn"
                    disabled={Boolean(inFlight) || isStale || isManualReview}
                    onClick={() => {
                      if (!hasUnsavedDraft && diffText && selectedActions.diffOpen) {
                        setItemAction(selectedResId, { diffOpen: false })
                      } else {
                        handlePreview(
                          selectedItem,
                          selectedResId,
                          hasUnsavedDraft || !selectedResId ? effectiveCode : undefined,
                          { stateKey: selectedStateKey },
                        )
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

                {isReverted && (
                  <button
                    type="button"
                    className="resolve-btn resolve-btn-approve"
                    disabled={Boolean(inFlight)}
                    onClick={() => handleResolveAgain(selectedItem, selectedResId)}
                  >
                    {inFlight === 'resolve_again' ? 'Creating proposal…' : 'Resolve again'}
                  </button>
                )}

                {!isApplied && !isReverted && (
                  <>
                    {!isApprovedEffective && (
                      <button
                        type="button"
                        className="resolve-btn resolve-btn-approve"
                        disabled={
                          Boolean(inFlight) ||
                          !hasPreviewedCurrent ||
                          isStale ||
                          isManualReview
                        }
                        title={
                          hasUnsavedDraft
                            ? 'Preview your edited code before approving'
                            : !hasPreviewedCurrent
                              ? 'Preview this resolution before approving'
                              : undefined
                        }
                        onClick={() => handleApprove(selectedItem, selectedResId)}
                      >
                        {inFlight === 'approve' ? 'Approving…' : 'Explicitly Approve'}
                      </button>
                    )}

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

                {(isApplied || validationStatus !== 'not_run') && (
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
          displayName={selectedDisplayName}
          selectedFile={selectedItem?.file || fileFilter}
          reloadKey={reloadKey}
        />
      </div>
    </div>
  )
}

export default Resolve
