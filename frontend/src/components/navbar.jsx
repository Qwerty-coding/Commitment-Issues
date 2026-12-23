import './navbar.css'
import { useEffect, useState } from 'react'
import { NavLink, useLocation } from 'react-router-dom'
import { API_BASE, fetchJson, isAbort } from '../lib/api'
import { useTheme } from '../lib/theme'
import { Folder, GitBranch, Sun, Moon } from 'lucide-react'

const RESOLVE_PATHS = new Set(['/resolve', '/suggestions', '/conflicts', '/treediff', '/context'])
const GRAPH_PATHS = new Set(['/commitgraph', '/graph'])

const NAV_ITEMS = [
  { to: '/', label: 'Overview', end: true },
  { to: '/resolve', label: 'Resolve', matchSet: RESOLVE_PATHS },
  { to: '/commitgraph', label: 'Graph', matchSet: GRAPH_PATHS },
  { to: '/compare', label: 'Compare' },
  { to: '/history', label: 'History' },
]

function Navbar() {
  const [repoName, setRepoName] = useState('')
  const [currentBranch, setCurrentBranch] = useState('')
  const [incomingBranch, setIncomingBranch] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const { theme, toggleTheme } = useTheme()
  const location = useLocation()

  const loadRepo = (signal) => {
    fetchJson(`${API_BASE}/api/repository`, { signal })
      .then((payload) => {
        const data = payload?.data || {}
        setRepoName(data.name || '')
        setCurrentBranch(data.currentBranch || '')
        setIncomingBranch(data.incomingBranch || '')
      })
      .catch((error) => {
        if (isAbort(error)) return
        console.warn('Error fetching repository metadata', error)
      })
  }

  useEffect(() => {
    const controller = new AbortController()
    loadRepo(controller.signal)
    return () => controller.abort()
  }, [])

  const handleRefresh = async () => {
    setRefreshing(true)
    try {
      await fetchJson(`${API_BASE}/api/analysis/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repositoryRoot: '.', file: '' }),
      })
      loadRepo()
      window.dispatchEvent(new CustomEvent('ci:refresh-analysis'))
    } catch (err) {
      console.error('Refresh failed:', err)
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <header className="navbar" role="banner">
      <div className="container-fluid">
        <div className="navbar-brand-group">
          <NavLink to="/" className="navbar-brand">
            Commitment-Issues
          </NavLink>
          <nav className="navbar-links" aria-label="Main Navigation">
            {NAV_ITEMS.map(({ to, label, end, matchSet }) => (
              <NavLink
                key={to}
                to={to}
                end={end}
                className={({ isActive }) => {
                  const active = matchSet ? matchSet.has(location.pathname) : isActive
                  return `navbar-link${active ? ' active' : ''}`
                }}
              >
                {label}
              </NavLink>
            ))}
          </nav>
        </div>

        <div className="subpart-div">
          <ul className="subpart">
            <li>
              <div className="navbar-pill" title="Current Repository">
                <Folder size={13} className="navbar-pill-icon" aria-hidden="true" />
                <span className="navbar-pill-text">{repoName || 'Repository'}</span>
              </div>
            </li>
            <li>
              <div className="navbar-pill" title="Current Branch">
                <GitBranch size={13} className="navbar-pill-icon" aria-hidden="true" />
                <span className="navbar-pill-text">{currentBranch || 'branch'}</span>
              </div>
            </li>
            {incomingBranch && incomingBranch !== 'unknown' && (
              <li>
                <div
                  className="navbar-pill navbar-pill-incoming"
                  title={`Comparing: ${currentBranch} ↔ ${incomingBranch}`}
                >
                  <span className="navbar-pill-text">vs {incomingBranch}</span>
                </div>
              </li>
            )}
            <li>
              <button
                type="button"
                className="navbar-refresh-btn"
                onClick={handleRefresh}
                disabled={refreshing}
                title="Re-scan workspace for conflicts and refresh analysis"
              >
                {refreshing ? 'Refreshing…' : 'Refresh'}
              </button>
            </li>
            <li>
              <button
                type="button"
                className="navbar-theme-toggle"
                onClick={toggleTheme}
                aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
                title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              >
                {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
              </button>
            </li>
          </ul>
        </div>
      </div>
    </header>
  )
}

export default Navbar
