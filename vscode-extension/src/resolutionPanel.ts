import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { ResolutionResult } from './server';

export type ReviewPanelStatus = 'pending' | 'applied' | 'stale';

export interface ReviewPanelCallbacks {
  onApply: () => Promise<void>;
  onOpenProposed: () => Promise<void>;
  onOpenDiff: () => Promise<void>;
  onOpenWebUI: () => Promise<void>;
  onDismiss: () => void;
  onFocus?: () => Promise<void>;
}

interface PanelEntry {
  panel: vscode.WebviewPanel;
  msgSub: vscode.Disposable;
  viewStateSub: vscode.Disposable;
  disposeSub: vscode.Disposable;
}

const activePanels = new Map<string, PanelEntry>();

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderPanelHtml(
  fileName: string,
  result: ResolutionResult,
  threshold: number,
  nonce: string,
  status: ReviewPanelStatus
): string {
  const scoreClass =
    status === 'applied'
      ? 'score-good'
      : status === 'stale'
      ? 'score-warn'
      : result.score >= threshold
      ? 'score-good'
      : result.score >= 60
      ? 'score-warn'
      : 'score-bad';

  const statusPill =
    status === 'applied'
      ? `<span class="score-pill score-good">Applied</span>`
      : status === 'stale'
      ? `<span class="score-pill score-warn">Stale</span>`
      : '';

  const failedCollisions = result.collisions.filter((c) => c.status === 'failed');

  const statusBanner =
    status === 'applied'
      ? `<div class="banner banner-applied">Applied — this resolution has been written to disk (synced with the CI server).</div>`
      : status === 'stale'
      ? `<div class="banner banner-warn">Stale — this file or analysis changed outside this panel. Re-run Resolve to generate a fresh preview.</div>`
      : failedCollisions.length > 0
      ? `<div class="banner banner-warn">Warning: ${failedCollisions.length} collision(s) failed AI resolution. Review carefully before applying.</div>`
      : result.score < threshold
      ? `<div class="banner banner-warn">Verification score ${result.score}/100 is below threshold (${threshold}). Review the upcoming output before applying.</div>`
      : '';

  const applyDisabledAttr = status === 'pending' ? '' : ' disabled';
  const applyLabel =
    status === 'applied' ? 'Applied' : status === 'stale' ? 'Stale (Re-resolve)' : 'Apply Resolution';

  const collisionCards =
    result.collisions.length > 0
      ? result.collisions
          .map((c) => {
            const badgeClass =
              c.status === 'failed'
                ? 'badge-bad'
                : c.status === 'below_threshold' || c.status === 'manual_review'
                ? 'badge-warn'
                : 'badge-good';
            const lineLabel = c.line > 0 ? `Line ${c.line}` : 'Conflict region';
            const scoreLabel = typeof c.score === 'number' ? ` · Score ${c.score}/100` : '';
            const explanationHtml = c.explanation
              ? `<p class="explanation">${escapeHtml(c.explanation)}</p>`
              : c.errorMessage
              ? `<p class="explanation error-text">${escapeHtml(c.errorMessage)}</p>`
              : `<p class="explanation muted">No AI explanation provided.</p>`;
            const findingsHtml =
              c.findings && c.findings.length > 0
                ? `<ul class="findings">${c.findings
                    .map(
                      (f) =>
                        `<li><strong>${escapeHtml(f.check)}</strong> (-${f.weight}): ${escapeHtml(f.details)}</li>`
                    )
                    .join('')}</ul>`
                : '';
            return `<div class="card">
              <div class="card-header">
                <div>
                  <span class="symbol-kind">${escapeHtml(c.kind)}</span>
                  <strong class="symbol-name">${escapeHtml(c.name)}</strong>
                  <span class="meta">${escapeHtml(lineLabel)}${escapeHtml(scoreLabel)}</span>
                </div>
                <span class="badge ${badgeClass}">${escapeHtml(c.status)}</span>
              </div>
              ${explanationHtml}
              ${findingsHtml}
            </div>`;
          })
          .join('')
      : `<div class="card"><p class="explanation muted">No collision metadata returned for this resolution.</p></div>`;

  const proposedText = result.proposedContent || '(Empty proposed content)';
  const diffText = result.diff || '(No unified diff returned)';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>CI Resolution Review</title>
  <style>
    body {
      font-family: var(--vscode-font-family);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      margin: 0;
      padding: 16px 20px 28px;
      line-height: 1.5;
    }
    .header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--vscode-panel-border);
      margin-bottom: 14px;
    }
    .title-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
    }
    h1 {
      font-size: 16px;
      margin: 0;
    }
    .score-pill {
      padding: 2px 10px;
      border-radius: 12px;
      font-size: 12px;
      font-weight: 600;
    }
    .score-good { background: #1e4620; color: #b7eb8f; }
    .score-warn { background: #4d3800; color: #ffd666; }
    .score-bad { background: #5c1919; color: #ffa39e; }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    button {
      border: 1px solid var(--vscode-button-border, transparent);
      padding: 6px 12px;
      border-radius: 3px;
      cursor: pointer;
      font-size: 12px;
      font-family: inherit;
    }
    button:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .btn-primary {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    .btn-primary:hover:not(:disabled) {
      background: var(--vscode-button-hoverBackground);
    }
    .btn-secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    .btn-secondary:hover:not(:disabled) {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    .banner {
      padding: 8px 12px;
      border-radius: 4px;
      margin-bottom: 14px;
      font-size: 12px;
    }
    .banner-warn {
      background: var(--vscode-inputValidation-warningBackground);
      border: 1px solid var(--vscode-inputValidation-warningBorder);
    }
    .banner-applied {
      background: rgba(30, 70, 32, 0.45);
      border: 1px solid #3c8640;
      color: #b7eb8f;
    }
    h2 {
      font-size: 13px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--vscode-descriptionForeground);
      margin: 16px 0 8px;
    }
    .card {
      background: var(--vscode-editorWidget-background);
      border: 1px solid var(--vscode-panel-border);
      border-radius: 4px;
      padding: 10px 12px;
      margin-bottom: 10px;
    }
    .card-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 6px;
    }
    .symbol-kind {
      font-size: 11px;
      opacity: 0.75;
      margin-right: 6px;
    }
    .meta {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      margin-left: 8px;
    }
    .badge {
      font-size: 11px;
      padding: 1px 7px;
      border-radius: 10px;
    }
    .badge-good { background: #1e4620; color: #b7eb8f; }
    .badge-warn { background: #4d3800; color: #ffd666; }
    .badge-bad { background: #5c1919; color: #ffa39e; }
    .explanation {
      margin: 4px 0 0;
      white-space: pre-wrap;
    }
    .muted { color: var(--vscode-descriptionForeground); }
    .error-text { color: var(--vscode-errorForeground); }
    .findings {
      margin: 8px 0 0;
      padding-left: 18px;
      font-size: 12px;
    }
    .tabs {
      display: flex;
      gap: 6px;
      margin-top: 14px;
      margin-bottom: 8px;
    }
    .tab {
      background: transparent;
      color: var(--vscode-descriptionForeground);
      border: 1px solid var(--vscode-panel-border);
    }
    .tab.active {
      background: var(--vscode-tab-activeBackground);
      color: var(--vscode-tab-activeForeground);
      border-color: var(--vscode-focusBorder);
    }
    pre {
      background: var(--vscode-textCodeBlock-background);
      border: 1px solid var(--vscode-panel-border);
      border-radius: 4px;
      padding: 12px;
      overflow-x: auto;
      font-family: var(--vscode-editor-font-family);
      font-size: var(--vscode-editor-font-size);
      line-height: 1.45;
      margin: 0;
    }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="header">
    <div class="title-row">
      <h1>CI Resolution Review — ${escapeHtml(fileName)}</h1>
      <span class="score-pill ${scoreClass}">Score: ${result.score}/100</span>
      ${statusPill}
    </div>
    <div class="actions">
      <button class="btn-primary" id="btn-apply"${applyDisabledAttr}>${escapeHtml(applyLabel)}</button>
      <button class="btn-secondary" id="btn-proposed">Open Upcoming File</button>
      <button class="btn-secondary" id="btn-diff">Open Diff View</button>
      <button class="btn-secondary" id="btn-webui">Open Web UI</button>
      <button class="btn-secondary" id="btn-dismiss">Dismiss</button>
    </div>
  </div>
  ${statusBanner}
  <h2>AI Analysis — What's Wrong &amp; Resolution</h2>
  ${collisionCards}
  <div class="tabs">
    <button class="tab active" id="tab-proposed">Upcoming Output</button>
    <button class="tab" id="tab-diff">Unified Diff</button>
  </div>
  <pre id="pane-proposed"><code>${escapeHtml(proposedText)}</code></pre>
  <pre id="pane-diff" class="hidden"><code>${escapeHtml(diffText)}</code></pre>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById('btn-apply').addEventListener('click', () => {
      if (!document.getElementById('btn-apply').disabled) {
        vscode.postMessage({ type: 'apply' });
      }
    });
    document.getElementById('btn-proposed').addEventListener('click', () => vscode.postMessage({ type: 'openProposed' }));
    document.getElementById('btn-diff').addEventListener('click', () => vscode.postMessage({ type: 'openDiff' }));
    document.getElementById('btn-webui').addEventListener('click', () => vscode.postMessage({ type: 'openWebUI' }));
    document.getElementById('btn-dismiss').addEventListener('click', () => vscode.postMessage({ type: 'dismiss' }));

    const tabProposed = document.getElementById('tab-proposed');
    const tabDiff = document.getElementById('tab-diff');
    const paneProposed = document.getElementById('pane-proposed');
    const paneDiff = document.getElementById('pane-diff');

    tabProposed.addEventListener('click', () => {
      tabProposed.classList.add('active');
      tabDiff.classList.remove('active');
      paneProposed.classList.remove('hidden');
      paneDiff.classList.add('hidden');
    });
    tabDiff.addEventListener('click', () => {
      tabDiff.classList.add('active');
      tabProposed.classList.remove('active');
      paneDiff.classList.remove('hidden');
      paneProposed.classList.add('hidden');
    });
  </script>
</body>
</html>`;
}

function attachPanelListeners(
  key: string,
  panel: vscode.WebviewPanel,
  callbacks: ReviewPanelCallbacks
): PanelEntry {
  const msgSub = panel.webview.onDidReceiveMessage(async (msg: { type?: string }) => {
    switch (msg?.type) {
      case 'apply':
        await callbacks.onApply();
        break;
      case 'openProposed':
        await callbacks.onOpenProposed();
        break;
      case 'openDiff':
        await callbacks.onOpenDiff();
        break;
      case 'openWebUI':
        await callbacks.onOpenWebUI();
        break;
      case 'dismiss':
        callbacks.onDismiss();
        panel.dispose();
        break;
    }
  });

  const viewStateSub = panel.onDidChangeViewState((event) => {
    if (event.webviewPanel.active && callbacks.onFocus) {
      void callbacks.onFocus();
    }
  });

  const disposeSub = panel.onDidDispose(() => {
    const entry = activePanels.get(key);
    if (entry && entry.panel === panel) {
      entry.msgSub.dispose();
      entry.viewStateSub.dispose();
      entry.disposeSub.dispose();
      activePanels.delete(key);
    }
  });

  return { panel, msgSub, viewStateSub, disposeSub };
}

export function showResolutionReviewPanel(
  documentUri: vscode.Uri,
  result: ResolutionResult,
  threshold: number,
  callbacks: ReviewPanelCallbacks,
  status: ReviewPanelStatus = 'pending'
): void {
  const key = documentUri.toString();
  const fileName = path.basename(documentUri.fsPath);
  const nonce = crypto.randomBytes(16).toString('hex');

  const existing = activePanels.get(key);
  if (existing) {
    existing.msgSub.dispose();
    existing.viewStateSub.dispose();
    existing.disposeSub.dispose();
    existing.panel.title = `CI Review — ${fileName}`;
    existing.panel.webview.html = renderPanelHtml(fileName, result, threshold, nonce, status);
    const updated = attachPanelListeners(key, existing.panel, callbacks);
    activePanels.set(key, updated);
    existing.panel.reveal(vscode.ViewColumn.Active);
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    'commitmentIssuesReview',
    `CI Review — ${fileName}`,
    vscode.ViewColumn.Active,
    { enableScripts: true }
  );
  panel.webview.html = renderPanelHtml(fileName, result, threshold, nonce, status);
  activePanels.set(key, attachPanelListeners(key, panel, callbacks));
}

export function updateResolutionReviewPanelStatus(
  documentUri: vscode.Uri,
  result: ResolutionResult,
  threshold: number,
  status: ReviewPanelStatus
): void {
  const entry = activePanels.get(documentUri.toString());
  if (!entry) {
    return;
  }
  const fileName = path.basename(documentUri.fsPath);
  const nonce = crypto.randomBytes(16).toString('hex');
  entry.panel.webview.html = renderPanelHtml(fileName, result, threshold, nonce, status);
}

export function revealResolutionReviewPanel(documentUri: vscode.Uri): boolean {
  const entry = activePanels.get(documentUri.toString());
  if (!entry) {
    return false;
  }
  entry.panel.reveal(vscode.ViewColumn.Active);
  return true;
}

export function closeResolutionReviewPanel(documentUri: vscode.Uri): void {
  const entry = activePanels.get(documentUri.toString());
  if (entry) {
    entry.panel.dispose();
  }
}

export function closeAllResolutionReviewPanels(): void {
  for (const entry of Array.from(activePanels.values())) {
    entry.panel.dispose();
  }
  activePanels.clear();
}
