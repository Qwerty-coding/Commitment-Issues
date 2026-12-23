import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { API_BASE, fetchJson, isAbort } from '../lib/api'
import { extractGraphNeighbors } from '../tabs/resolveHelpers'

function ResolveInspector({
  open,
  activeTab,
  onTabChange,
  item,
  displayName,
  selectedFile,
  reloadKey,
}) {
  const [graphState, setGraphState] = useState({ key: null, loading: false, error: '', data: null })
  const [contextState, setContextState] = useState({ key: null, loading: false, error: '', data: null })

  // Lazily fetch call graph only when Impact tab is opened.
  useEffect(() => {
    if (!open || activeTab !== 'impact' || graphState.key === reloadKey) return
    const controller = new AbortController()
    const requestKey = reloadKey

    fetchJson(`${API_BASE}/api/graph`, { signal: controller.signal })
      .then((payload) => {
        setGraphState({ key: requestKey, loading: false, error: '', data: payload?.data || null })
      })
      .catch((err) => {
        if (isAbort(err)) return
        setGraphState({ key: requestKey, loading: false, error: err.message, data: null })
      })

    return () => controller.abort()
  }, [open, activeTab, reloadKey, graphState.key])

  const targetFile = selectedFile || ''
  const contextKey = `${reloadKey}:${targetFile}`

  // Lazily fetch prompt context for the active file when Context tab is open.
  useEffect(() => {
    if (!open || activeTab !== 'context' || contextState.key === contextKey) return
    const controller = new AbortController()
    const requestKey = contextKey

    const url = targetFile
      ? `${API_BASE}/api/prompt?file=${encodeURIComponent(targetFile)}`
      : `${API_BASE}/api/prompt`

    fetchJson(url, { signal: controller.signal })
      .then((payload) => {
        const raw = payload?.data
        const ctx = Array.isArray(raw) ? raw[0] || null : raw || null
        setContextState({ key: requestKey, loading: false, error: '', data: ctx })
      })
      .catch((err) => {
        if (isAbort(err)) return
        setContextState({ key: requestKey, loading: false, error: err.message, data: null })
      })

    return () => controller.abort()
  }, [open, activeTab, targetFile, contextKey, contextState.key])

  if (!open) return null

  const graphLoading = open && activeTab === 'impact' && graphState.key !== reloadKey
  const contextLoading = open && activeTab === 'context' && contextState.key !== contextKey
  const impact = extractGraphNeighbors(graphState.data, item, displayName)
  const ctx = contextState.data
  const readme = (ctx?.repositoryReadme || '').trim()

  return (
    <aside className="resolve-inspector" aria-label="Inspector">
      <div className="resolve-inspector-tabs" role="tablist" aria-label="Inspector views">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'explanation'}
          className={`resolve-inspector-tab${activeTab === 'explanation' ? ' active' : ''}`}
          onClick={() => onTabChange('explanation')}
        >
          Explanation
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'impact'}
          className={`resolve-inspector-tab${activeTab === 'impact' ? ' active' : ''}`}
          onClick={() => onTabChange('impact')}
        >
          Impact
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'context'}
          className={`resolve-inspector-tab${activeTab === 'context' ? ' active' : ''}`}
          onClick={() => onTabChange('context')}
        >
          Context
        </button>
      </div>

      <div className="resolve-inspector-body" role="tabpanel">
        {activeTab === 'explanation' && (
          <section className="resolve-inspector-section">
            <h3>Resolution explanation</h3>
            <p>{item?.resolution?.explanation || 'No explanation provided.'}</p>
          </section>
        )}

        {activeTab === 'impact' && (
          <>
            {graphLoading ? (
              <p className="resolve-muted">Loading call graph…</p>
            ) : graphState.error ? (
              <p className="resolve-error-text">Error loading call graph: {graphState.error}</p>
            ) : !impact.node ? (
              <p className="resolve-muted">No call graph node matched for this symbol.</p>
            ) : (
              <>
                <section className="resolve-inspector-section">
                  <h3>Callers ({impact.incoming.length})</h3>
                  {impact.incoming.length === 0 ? (
                    <p className="resolve-muted">No incoming call edges.</p>
                  ) : (
                    <ul className="resolve-edge-list">
                      {impact.incoming.map((edge) => (
                        <li key={edge.id}>
                          <span className="resolve-mono">{edge.label}</span>
                          <span className="resolve-muted">{edge.type}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <section className="resolve-inspector-section">
                  <h3>Callees ({impact.outgoing.length})</h3>
                  {impact.outgoing.length === 0 ? (
                    <p className="resolve-muted">No outgoing call edges.</p>
                  ) : (
                    <ul className="resolve-edge-list">
                      {impact.outgoing.map((edge) => (
                        <li key={edge.id}>
                          <span className="resolve-mono">{edge.label}</span>
                          <span className="resolve-muted">{edge.type}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </>
            )}

            <div className="resolve-inspector-footer-link">
              <Link to="/commitgraph">Open Graph</Link>
            </div>
          </>
        )}

        {activeTab === 'context' && (
          <>
            {contextLoading ? (
              <p className="resolve-muted">Loading AI context…</p>
            ) : contextState.error ? (
              <p className="resolve-error-text">Error loading AI context: {contextState.error}</p>
            ) : !ctx ? (
              <p className="resolve-muted">No prompt context available.</p>
            ) : (
              <>
                <section className="resolve-inspector-section">
                  <h3>{ctx.files?.[0] || selectedFile || 'File context'}</h3>
                  {ctx.repositorySummary && <p>{ctx.repositorySummary}</p>}
                  <p className="resolve-muted resolve-mono">
                    ≈ {ctx.estimatedTokens ?? 0} tokens · {ctx.functions?.length ?? 0} functions · {ctx.imports?.length ?? 0} imports
                  </p>
                </section>

                {readme && (
                  <section className="resolve-inspector-section">
                    <h3>Repository README</h3>
                    <pre className="resolve-inspector-pre">{readme}</pre>
                  </section>
                )}

                <section className="resolve-inspector-section">
                  <h3>Files in scope</h3>
                  {ctx.files?.length ? (
                    <ul className="resolve-plain-list">
                      {ctx.files.map((f) => (
                        <li key={f} className="resolve-mono">{f}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="resolve-muted">No files in scope.</p>
                  )}
                </section>

                <section className="resolve-inspector-section">
                  <h3>Imports</h3>
                  {ctx.imports?.length ? (
                    <ul className="resolve-plain-list">
                      {ctx.imports.map((imp) => (
                        <li key={imp} className="resolve-mono">{imp}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="resolve-muted">No imports extracted.</p>
                  )}
                </section>

                <section className="resolve-inspector-section">
                  <h3>Relevant functions</h3>
                  {ctx.functions?.length ? (
                    <div className="resolve-fn-list">
                      {ctx.functions.map((fn, idx) => (
                        <div className="resolve-fn-item" key={`${fn.name}-${fn.line}-${idx}`}>
                          <div className="resolve-fn-meta">
                            <strong className="resolve-mono">{fn.kind} {fn.name}</strong>
                            <span className="resolve-muted">line {fn.line}</span>
                          </div>
                          <pre className="resolve-inspector-pre">{fn.content}</pre>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="resolve-muted">No functions in scope.</p>
                  )}
                </section>

                {ctx.context && (
                  <details className="resolve-inspector-section resolve-raw-context">
                    <summary>Raw assembled context</summary>
                    <pre className="resolve-inspector-pre">{ctx.context}</pre>
                  </details>
                )}
              </>
            )}
          </>
        )}
      </div>
    </aside>
  )
}

export default ResolveInspector
