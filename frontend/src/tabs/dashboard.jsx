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
  const [refreshing, setRefreshing] = useState(false)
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

  const handleRefresh = async () => {
    setRefreshing(true)
    setError('')
    try {
      await fetchJson(`${API_BASE}/api/analysis/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repositoryRoot: '.', file: '' }),
      })
      setReloadKey((k) => k + 1)
    } catch (err) {
      setError(err.message)
    } finally {
      setRefreshing(false)
    }
  }

  const overview = useMemo(() => {
    const latestByRegion = pickLatestByRegion(resolutions)
    const fileRows = []
    const conflictItems = []

    for (const fileAnalysis of analysis) {
      const file = fileAnalysis?.file || ''
      const regions = Array.isArray(fileAnalysis?.conflictRegions) ? fileAnalysis.conflictRegions : []
      const collisions = Array.isArray(fileAnalysis?.smartDiff?.collisions) ? fileAnalysis.smartDiff.collisions : []
      const oursCount = fileAnalysis?.smartDiff?.our_changes?.length ?? 0
      const theirsCount = fileAnalysis?.smartDiff?.their_changes?.length ?? 0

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
            name: getConflictDisplayName(item, analysis),
            line: region.startLine || 0,
            status: res?.status || 'open',
            validationStatus: res?.validationStatus || 'not_run',
          }
        })
      } else if (collisions.length > 0) {
        entries = collisions.map((col, idx) => {
          const matchedRes =
            resolutions.find((r) => r.file === file && col.identity && r.collisionKey === col.identity) ||
            null
          return {
            key: `${file}|col_${col.name || idx}_${col.line || idx}`,
            file,
            name: col.name || `Conflict ${idx + 1}`,
            line: col.line || 0,
            status: matchedRes?.status || 'open',
            validationStatus: matchedRes?.validationStatus || 'not_run',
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
        oursCount,
        theirsCount,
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

  return (
    <div className="dashboard-page">
      <div className="overview-shell">
        <header className="overview-header">
          <div className="overview-heading">
            <h1>Merge Analysis Overview</h1>
            <p className="overview-repo-line">
              <span className="overview-mono">{repoName || 'Repository'}</span>
              <span className="overview-muted"> · </span>
              <span className="overview-mono">{currentBranch || 'unknown'}</span>
              {incomingBranch && incomingBranch !== 'unknown' && (
                <>
                  <span className="overview-muted"> → </span>
                  <span className="overview-mono">{incomingBranch}</span>
                </>
              )}
            </p>
          </div>

          <button
            type="button"
            className="overview-btn"
            onClick={handleRefresh}
            disabled={refreshing}
          >
            {refreshing ? 'Refreshing…' : 'Refresh Analysis'}
          </button>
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
            <section className="overview-kpi-grid" aria-label="Merge summary">
              <div className="overview-kpi">
                <div className="overview-kpi-label">Conflicted files</div>
                <div className="overview-kpi-value">{analysis.length}</div>
              </div>
              <div className="overview-kpi">
                <div className="overview-kpi-label">Conflict regions</div>
                <div className="overview-kpi-value">{overview.totalConflicts}</div>
              </div>
              <div className="overview-kpi">
                <div className="overview-kpi-label">Open</div>
                <div className="overview-kpi-value">{overview.openTotal}</div>
              </div>
              <div className="overview-kpi">
                <div className="overview-kpi-label">Applied</div>
                <div className="overview-kpi-value">
                  {overview.appliedTotal} / {overview.totalConflicts}
                </div>
              </div>
            </section>

            <div className="overview-grid">
              <section className="overview-panel" aria-label="Conflicted files">
                <div className="overview-panel-header">
                  <span>Conflicted files</span>
                  <span className="overview-muted overview-mono">{overview.fileRows.length} files</span>
                </div>
                <div className="overview-table-wrap">
                  <table className="overview-table">
                    <thead>
                      <tr>
                        <th>File</th>
                        <th>Applied</th>
                        <th title="AST changes on ours / theirs">Ours / Theirs</th>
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
                          <td className="overview-mono">
                            {row.applied} / {row.total}
                          </td>
                          <td className="overview-mono overview-muted">
                            {row.oursCount} / {row.theirsCount}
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
                              Open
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
                  <span>{overview.openItems.length > 0 ? 'Open conflicts' : 'All conflicts'}</span>
                  <span className="overview-muted overview-mono">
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
                        <div className="overview-conflict-sub overview-mono">
                          {item.file}
                          {item.line ? ` · Line ${item.line}` : ''}
                        </div>
                      </div>
                      <div className="overview-conflict-actions">
                        <span className={`overview-status overview-status-${item.status}`}>
                          {item.status === 'open' ? 'Open' : statusLabel(item.status)}
                        </span>
                        <Link
                          to={`/resolve?file=${encodeURIComponent(item.file)}`}
                          className="overview-link-btn"
                        >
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
