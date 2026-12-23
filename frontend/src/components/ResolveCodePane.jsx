import Highlight from '../components/Highlight'

/**
 * Displays code lines with line number and code aligned in one row per logical
 * line. With wrap enabled, wrapped lines stay inside their code cell so the
 * line number remains aligned to the same row. Optional `changedLines` highlights
 * lines that differ between sides.
 */
function ResolveCodePane({
  code,
  language,
  wrap = true,
  startLine = 1,
  emptyText = 'No content available.',
  className = '',
  changedLines = null,
  tone = '',
}) {
  const normalized = code == null ? '' : String(code)
  if (!normalized) {
    return <div className={`resolve-code-empty ${className}`}>{emptyText}</div>
  }

  const lines = normalized.split('\n')

  return (
    <div className={`resolve-code-rows ${wrap ? 'wrap-on' : 'wrap-off'} ${className}`}>
      {lines.map((line, index) => {
        const isChanged = changedLines && changedLines.has(index)
        const changedClass = isChanged && tone ? ` resolve-code-row-changed-${tone}` : ''
        return (
          <div className={`resolve-code-row${changedClass}`} key={index}>
            <span className="resolve-code-ln" aria-hidden="true">
              {startLine + index}
            </span>
            <span className="resolve-code-text">
              {line.length > 0 ? <Highlight code={line} language={language} /> : ' '}
            </span>
          </div>
        )
      })}
    </div>
  )
}

export default ResolveCodePane
