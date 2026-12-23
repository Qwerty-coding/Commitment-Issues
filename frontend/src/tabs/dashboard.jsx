import './dashboard.css'
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { API_BASE, fetchJson, isAbort } from '../lib/api'
import { getConflictDisplayName, isItemApplied, statusLabel } from './resolveHelpers'

function pickLatestByRegion(resolutions) {
  const byKey = new Map()
  for (const res of resolutions) {
    if (!res?.file) continue
    const regionKey = `${res.file}|${res.regionId ?? ''}`
    const prev = byKey.get(regionKey)
    const rTime = res.createdAt ? Date.parse(res.createdAt) : 0
    const pTime = prev?.createdAt ? Date.parse(prev.createdAt) : 0
    if (!prev || rTime > pTime || (rTime === pTime && String(res.id || '') > String(prev.id || ''))) {
      byKey.set(regionKey, res)
    }
  }
  return byKey
}

function Dashboard() {
  const [repoName, setRepoName] = useState('')
  const [currentBranch, setCurrentBranch] = useState('')
  const [incomingBranch, setIncomingBranch] = useState('')
  const [analysis, setAnalysis] = useState([])
  const [resolutions, setResolutions] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    const controller = new AbortController()

    Promise.all([
      fetchJson(`${API_BASE}/api/repository`, { signal: controller.signal })
        .then((repoPayload) => {
          const data = repoPayload?.data || {}
          setRepoName(data.name || '')
          setCurrentBranch(data.currentBranch || '')
          setIncomingBranch(data.incomingBranch || '')
        })
        .catch((err) => {
          if (isAbort(err)) return
          console.warn('Error fetching repository metadata:', err)
        }),
      fetchJson(`${API_BASE}/api/analysis`, { signal: controller.signal })
        .then((analysisPayload) => {
          const raw = analysisPayload?.data
          setAnalysis(Array.isArray(raw) ? raw : raw ? [raw] : [])
          setError('')
        })
        .catch((err) => {
          if (isAbort(err)) return
          console.error('Error fetching repository conflict analysis:', err)
          setError(err.message)
        }),
      fetchJson(`${API_BASE}/api/resolutions`, { signal: controller.signal })
        .then((resPayload) => {
          const raw = resPayload?.data
          setResolutions(Array.isArray(raw) ? raw : [])
        })
        .catch((err) => {
          if (isAbort(err)) return
          console.warn('Error fetching resolutions:', err)
          setResolutions([])
        }),
    ]).finally(() => {
      if (!controller.signal.aborted) {
        setLoading(false)
      }
    })

    return () => controller.abort()
  }, [reloadKey])

  useEffect(() => {
    const onRefreshEvent = () => setReloadKey((k) => k + 1)
    window.addEventListener('ci:refresh-analysis', onRefreshEvent)
    return () => window.removeEventListener('ci:refresh-analysis', onRefreshEvent)
  }, [])

  const overview = useMemo(() => {
    const latestByRegion = pickLatestByRegion(resolutions)
    const fileRows = []
    const conflictItems = []

    for (const fileAnalysis of analysis) {
      const file = fileAnalysis?.file || ''
      const regions = Array.isArray(fileAnalysis?.conflictRegions) ? fileAnalysis.conflictRegions : []
      const collisions = Array.isArray(fileAnalysis?.smartDiff?.collisions) ? fileAnalysis.smartDiff.collisions : []

      let entries = []
      if (regions.length > 0) {
        entries = regions.map((region) => {
          const regionId = String(region.index)
          const res = latestByRegion.get(`${file}|${regionId}`) || null
          const item = {
            file,
            regionId,
            collision: {
              kind: 'Region',
              name: `region_${region.index}`,
              line: region.startLine,
              base_content: region.base || '',
              our_content: region.ours || '',
              their_content: region.theirs || '',
            },
          }
          return {
            key: `${file}|region_${region.index}`,
            file,
            regionId,
            collisionKey: '',
            name: getConflictDisplayName(item, analysis),
            line: region.startLine || 0,
            status: res?.status || 'open',
            validationStatus: res?.validationStatus || 'not_run',
            resolveHref: `/resolve?file=${encodeURIComponent(file)}&region=${encodeURIComponent(regionId)}`,
          }
        })
      } else if (collisions.length > 0) {
        entries = collisions.map((col, idx) => {
          const collisionKey = col.identity || col.name || ''
          const matchedRes =
            resolutions.find((r) => r.file === file && col.identity && r.collisionKey === col.identity) ||
            null
          return {
            key: `${file}|col_${col.name || idx}_${col.line || idx}`,
            file,
            regionId: '',
            collisionKey,
            name: col.name || `Conflict ${idx + 1}`,
            line: col.line || 0,
            status: matchedRes?.status || 'open',
            validationStatus: matchedRes?.validationStatus || 'not_run',
            resolveHref: collisionKey
              ? `/resolve?file=${encodeURIComponent(file)}&collision=${encodeURIComponent(collisionKey)}`
              : `/resolve?file=${encodeURIComponent(file)}`,
          }
        })
      }

      const appliedCount = entries.filter((e) => isItemApplied(e.status)).length
      const hasValFailure = entries.some(
        (e) => e.status === 'validation_failed' || e.validationStatus === 'failed',
      )
      const fileStatus =
        entries.length > 0 && appliedCount === entries.length
          ? (hasValFailure ? 'validation_failed' : 'applied')
          : 'open'

      fileRows.push({
        file,
        total: entries.length,
        applied: appliedCount,
        status: fileStatus,
      })
      conflictItems.push(...entries)
    }

    const totalConflicts = conflictItems.length
    const appliedTotal = conflictItems.filter((e) => isItemApplied(e.status)).length
    const openTotal = totalConflicts - appliedTotal
    const openItems = conflictItems.filter((e) => !isItemApplied(e.status))

    return {
      fileRows,
      conflictItems,
      openItems,
      totalConflicts,
      appliedTotal,
      openTotal,
    }
  }, [analysis, resolutions])

  if (loading) {
    return (
      <div className="dashboard-page">
        <div className="overview-shell">
          <div className="overview-state">
            <h2>Loading analysis…</h2>
            <p className="overview-muted">Reading repository metadata, conflict regions, and resolutions.</p>
          </div>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="dashboard-page">
        <div className="overview-shell">
          <div className="overview-state overview-state-error" role="alert">
            <h2>Error loading overview</h2>
            <p>{error}</p>
            <button type="button" className="overview-btn" onClick={() => setReloadKey((k) => k + 1)}>
              Retry
            </button>
          </div>
        </div>
      </div>
    )
  }

  const fileWord = analysis.length === 1 ? 'file' : 'files'
  const conflictWord = overview.totalConflicts === 1 ? 'conflict' : 'conflicts'

  return (
    <div className="dashboard-page">
      <div className="overview-shell">
        <header className="overview-header">
          <div className="overview-heading">
            <h1>Merge Analysis Overview</h1>
            <p className="overview-repo-line">
              <span>{repoName || 'Repository'}</span>
              <span className="overview-muted"> · </span>
              <span>{currentBranch || 'unknown'}</span>
              {incomingBranch && incomingBranch !== 'unknown' && (
                <>
                  <span className="overview-muted"> → </span>
                  <span>{incomingBranch}</span>
                </>
              )}
            </p>
          </div>
        </header>

        {analysis.length === 0 ? (
          <section className="overview-empty">
            <h2>No conflicted files detected</h2>
            <p>
              Run the server in a repository with active merge conflicts, or open Compare to inspect branch differences.
            </p>
            <Link to="/compare" className="overview-btn">Open Compare</Link>
          </section>
        ) : (
          <>
            <p className="overview-summary-line" aria-label="Merge summary">
              {analysis.length} {fileWord} · {overview.totalConflicts} {conflictWord} · {overview.appliedTotal} applied
            </p>

            <div className="overview-grid">
              <section className="overview-panel" aria-label="Conflicted files">
                <div className="overview-panel-header">
                  <h2>Conflicted files</h2>
                  <span className="overview-panel-count">{overview.fileRows.length} {overview.fileRows.length === 1 ? 'file' : 'files'}</span>
                </div>
                <div className="overview-table-wrap">
                  <table className="overview-table">
                    <thead>
                      <tr>
                        <th>File</th>
                        <th>Applied</th>
                        <th>Status</th>
                        <th className="overview-col-action">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.fileRows.map((row) => (
                        <tr key={row.file}>
                          <td className="overview-mono overview-file-cell" title={row.file}>
                            {row.file}
                          </td>
                          <td>
                            {row.applied} / {row.total}
                          </td>
                          <td>
                            <span className={`overview-status overview-status-${row.status}`}>
                              {row.status === 'open' ? 'Open' : statusLabel(row.status)}
                            </span>
                          </td>
                          <td className="overview-col-action">
                            <Link
                              to={`/resolve?file=${encodeURIComponent(row.file)}`}
                              className="overview-link-btn"
                            >
                              View
                            </Link>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="overview-panel" aria-label="Conflicts list">
                <div className="overview-panel-header">
                  <h2>{overview.openItems.length > 0 ? 'Open conflicts' : 'All conflicts'}</h2>
                  <span className="overview-panel-count">
                    {overview.openItems.length > 0
                      ? `${overview.openItems.length} open`
                      : `${overview.conflictItems.length} total`}
                  </span>
                </div>
                <div className="overview-conflict-list">
                  {(overview.openItems.length > 0 ? overview.openItems : overview.conflictItems).map((item) => (
                    <div className="overview-conflict-row" key={item.key}>
                      <div className="overview-conflict-meta">
                        <div className="overview-conflict-name overview-mono" title={item.name}>
                          {item.name}
                        </div>
                        <div className="overview-conflict-sub">
                          <span className="overview-mono" title={item.file}>{item.file}</span>
                          {item.line ? ` · Line ${item.line}` : ''}
                        </div>
                      </div>
                      <div className="overview-conflict-actions">
                        {item.status !== 'open' && (
                          <span className={`overview-status overview-status-${item.status}`}>
                            {statusLabel(item.status)}
                          </span>
                        )}
                        <Link to={item.resolveHref} className="overview-link-btn">
                          Resolve
                        </Link>
                      </div>
                    </div>
                  ))}
                  {overview.conflictItems.length === 0 && (
                    <div className="overview-list-empty">No conflict regions recorded in the current analysis.</div>
                  )}
                </div>
              </section>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

export default Dashboard
