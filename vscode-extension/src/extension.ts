import * as path from 'path';
import * as vscode from 'vscode';
import { CIServer, ResolutionResult } from './server';
import { ConflictProvider } from './conflictProvider';
import { CIStatusBarItem } from './statusBar';
import { showResolutionDiff, showProposedFile, registerMergeEditorProvider } from './mergeEditor';
import {
  ReviewPanelCallbacks,
  ReviewPanelStatus,
  showResolutionReviewPanel,
  updateResolutionReviewPanelStatus,
  revealResolutionReviewPanel,
  closeAllResolutionReviewPanels,
} from './resolutionPanel';
import { ConflictsViewProvider, ConflictTreeItem } from './conflictsView';
import { getConfig, getThreshold } from './config';

interface PendingEntry {
  doc: vscode.TextDocument;
  result: ResolutionResult;
  status: ReviewPanelStatus;
}

let server: CIServer | null = null;
let provider: ConflictProvider | null = null;
let statusBar: CIStatusBarItem | null = null;
let conflictsView: ConflictsViewProvider | null = null;
let lastFocusedKey: string | null = null;
const pendingResolutions = new Map<string, PendingEntry>();

function normalizeFsPath(p: string): string {
  const posix = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function extractUri(arg?: vscode.Uri | ConflictTreeItem): vscode.Uri | undefined {
  if (!arg) {
    return undefined;
  }
  if ('uri' in arg && arg.uri) {
    return arg.uri;
  }
  return arg as vscode.Uri;
}

function findEntryByFsPath(fsPath: string): PendingEntry | undefined {
  const target = normalizeFsPath(fsPath);
  for (const entry of pendingResolutions.values()) {
    if (normalizeFsPath(entry.doc.uri.fsPath) === target) {
      return entry;
    }
  }
  return undefined;
}

function syncContextHasPending(): void {
  let hasPending = false;
  for (const entry of pendingResolutions.values()) {
    if (entry.status === 'pending') {
      hasPending = true;
      break;
    }
  }
  void vscode.commands.executeCommand('setContext', 'commitmentIssues.hasPendingResolution', hasPending);
}

function getLocalStatusForFile(filePath: string): ReviewPanelStatus | undefined {
  return findEntryByFsPath(filePath)?.status;
}

function resolveTargetEntry(arg?: vscode.Uri | ConflictTreeItem): PendingEntry | undefined {
  const explicitUri = extractUri(arg);
  if (explicitUri) {
    return (
      pendingResolutions.get(explicitUri.toString()) ?? findEntryByFsPath(explicitUri.fsPath)
    );
  }
  const activeDoc = vscode.window.activeTextEditor?.document;
  if (activeDoc) {
    if (activeDoc.uri.scheme === 'ci-proposed') {
      const target = new URLSearchParams(activeDoc.uri.query).get('target');
      if (target) {
        const matched = findEntryByFsPath(target);
        if (matched) {
          return matched;
        }
      }
    } else {
      const matched =
        pendingResolutions.get(activeDoc.uri.toString()) ??
        findEntryByFsPath(activeDoc.uri.fsPath);
      if (matched) {
        return matched;
      }
    }
  }
  if (lastFocusedKey) {
    return pendingResolutions.get(lastFocusedKey);
  }
  return undefined;
}

async function syncEntryWithServer(entry: PendingEntry): Promise<void> {
  if (!server || !server.isReady()) {
    return;
  }
  const serverStatus = await server.getResolutionStatus(entry.result.resolutionId);
  if (!serverStatus) {
    return;
  }
  let nextStatus: ReviewPanelStatus | null = null;
  if (serverStatus === 'applied' && entry.status !== 'applied') {
    nextStatus = 'applied';
  } else if ((serverStatus === 'stale' || serverStatus === 'reverted') && entry.status === 'pending') {
    nextStatus = 'stale';
  }
  if (!nextStatus) {
    return;
  }
  entry.status = nextStatus;
  syncContextHasPending();
  updateResolutionReviewPanelStatus(entry.doc.uri, entry.result, getThreshold(), nextStatus);
  await conflictsView?.refresh();
  if (nextStatus === 'applied') {
    statusBar?.showIdle();
  }
}

async function syncAllEntriesWithServer(): Promise<void> {
  await Promise.all(Array.from(pendingResolutions.values()).map((entry) => syncEntryWithServer(entry)));
}

function buildReviewCallbacks(entry: PendingEntry): ReviewPanelCallbacks {
  return {
    onApply: async () => {
      if (entry.status !== 'pending') {
        return;
      }
      await applyResolution(entry.doc, entry.result);
    },
    onOpenProposed: async () => {
      await showProposedFile(entry.doc.uri, entry.result.proposedContent, entry.result.score);
    },
    onOpenDiff: async () => {
      await showResolutionDiff(entry.doc.uri, entry.result.proposedContent, entry.result.score);
    },
    onOpenWebUI: async () => {
      await vscode.commands.executeCommand('commitmentIssues.openWebUI');
    },
    onDismiss: () => {
      if (entry.status === 'pending') {
        pendingResolutions.delete(entry.doc.uri.toString());
        if (lastFocusedKey === entry.doc.uri.toString()) {
          lastFocusedKey = null;
        }
        syncContextHasPending();
        void conflictsView?.refresh();
      }
    },
    onFocus: async () => {
      lastFocusedKey = entry.doc.uri.toString();
      await syncEntryWithServer(entry);
    },
  };
}

async function applyResolution(targetDoc: vscode.TextDocument, result: ResolutionResult): Promise<boolean> {
  if (!server) {
    return false;
  }
  const ciServer = server;
  const key = targetDoc.uri.toString();
  const fileName = targetDoc.fileName.split(/[\\/]/).pop() ?? targetDoc.fileName;
  const applied = await ciServer.approveAndApply(result);
  if (!applied) {
    return false;
  }

  const entry: PendingEntry = pendingResolutions.get(key) ?? {
    doc: targetDoc,
    result,
    status: 'applied',
  };
  entry.result = result;
  entry.status = 'applied';
  pendingResolutions.set(key, entry);
  syncContextHasPending();
  updateResolutionReviewPanelStatus(targetDoc.uri, result, getThreshold(), 'applied');
  void conflictsView?.refresh();

  const hasMoreConflicts = ConflictProvider.hasConflictMarkersInText(result.proposedContent);
  vscode.window.showInformationMessage(
    `✓ Conflict resolved (verification score: ${result.score}/100)`
  );
  if (hasMoreConflicts) {
    statusBar?.showConflictDetected(targetDoc.uri.fsPath);
  } else {
    statusBar?.showIdle();
  }

  // The resolution was written to disk. Focus the target document
  // (so an open ci-proposed diff tab is not targeted) and reload
  // from disk, warning first if the buffer has unsaved edits.
  const promptMsg = targetDoc.isDirty
    ? 'CI: Resolution written to disk, but the editor has unsaved edits. Discard local edits and reload from disk?'
    : 'CI: Resolution written to disk. Reload the editor to see the merged file?';
  const actionLabel = targetDoc.isDirty ? 'Discard & Reload' : 'Reload File';
  const reload = await vscode.window.showInformationMessage(
    promptMsg,
    actionLabel,
    'Dismiss'
  );
  if (reload === actionLabel) {
    await vscode.window.showTextDocument(targetDoc, { preview: false });
    await vscode.commands.executeCommand('workbench.action.files.revert');
  }
  if (hasMoreConflicts) {
    await ciServer.refreshFile(targetDoc.uri.fsPath);
    void conflictsView?.refresh();
    const next = await vscode.window.showInformationMessage(
      `CI: Additional conflict markers remain in ${fileName}.`,
      'Resolve Next',
      'Dismiss'
    );
    if (next === 'Resolve Next') {
      void vscode.commands.executeCommand('commitmentIssues.resolveConflict', targetDoc.uri);
    }
  }
  return true;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  pendingResolutions.clear();
  lastFocusedKey = null;
  syncContextHasPending();

  registerMergeEditorProvider(context);
  server = new CIServer(context);
  provider = new ConflictProvider(server);
  statusBar = new CIStatusBarItem();
  conflictsView = new ConflictsViewProvider(server, getLocalStatusForFile);

  context.subscriptions.push(
    conflictsView,
    vscode.window.registerTreeDataProvider('commitmentIssues.conflicts', conflictsView)
  );

  statusBar.showIdle();

  // Register: Apply Proposed Resolution (from editor title bar or command palette)
  context.subscriptions.push(
    vscode.commands.registerCommand('commitmentIssues.applyResolution', async (arg?: vscode.Uri | ConflictTreeItem) => {
      const entry = resolveTargetEntry(arg);
      if (!entry || entry.status !== 'pending') {
        vscode.window.showInformationMessage('No pending CI resolution to apply.');
        return;
      }
      await applyResolution(entry.doc, entry.result);
    })
  );

  // Register: View Upcoming Output (opens the clean proposed file without diff red lines)
  context.subscriptions.push(
    vscode.commands.registerCommand('commitmentIssues.viewProposedOutput', async (arg?: vscode.Uri | ConflictTreeItem) => {
      const entry = resolveTargetEntry(arg);
      if (!entry) {
        vscode.window.showInformationMessage('No pending CI resolution to preview.');
        return;
      }
      await showProposedFile(
        entry.doc.uri,
        entry.result.proposedContent,
        entry.result.score
      );
    })
  );

  // Register: Open Conflict File (from Conflicts TreeView)
  context.subscriptions.push(
    vscode.commands.registerCommand('commitmentIssues.openConflictFile', async (arg?: vscode.Uri | ConflictTreeItem) => {
      const targetUri = extractUri(arg);
      if (!targetUri) {
        return;
      }
      const existing =
        pendingResolutions.get(targetUri.toString()) ?? findEntryByFsPath(targetUri.fsPath);
      if (existing) {
        await syncEntryWithServer(existing);
        lastFocusedKey = existing.doc.uri.toString();
        if (!revealResolutionReviewPanel(existing.doc.uri)) {
          showResolutionReviewPanel(
            existing.doc.uri,
            existing.result,
            getThreshold(),
            buildReviewCallbacks(existing),
            existing.status
          );
        }
        return;
      }
      const doc =
        vscode.workspace.textDocuments.find((d) => d.uri.toString() === targetUri.toString()) ??
        (await vscode.workspace.openTextDocument(targetUri));
      await vscode.window.showTextDocument(doc, { preview: false });
    })
  );

  // Register: Resolve Conflict in Current File (or a selected TreeView item)
  context.subscriptions.push(
    vscode.commands.registerCommand('commitmentIssues.resolveConflict', async (arg?: vscode.Uri | ConflictTreeItem) => {
      const targetUri = extractUri(arg);
      let doc: vscode.TextDocument | undefined;
      if (targetUri) {
        doc =
          vscode.workspace.textDocuments.find((d) => d.uri.toString() === targetUri.toString()) ??
          (await vscode.workspace.openTextDocument(targetUri));
      } else {
        const activeDoc = vscode.window.activeTextEditor?.document;
        if (activeDoc?.uri.scheme === 'ci-proposed') {
          doc = resolveTargetEntry()?.doc;
        } else {
          doc = activeDoc;
        }
      }
      if (!doc) {
        vscode.window.showInformationMessage('No file open.');
        return;
      }

      if (!ConflictProvider.hasConflictMarkers(doc)) {
        vscode.window.showInformationMessage('No conflict markers found in this file.');
        return;
      }

      const targetDoc = doc;
      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'CI: Resolving conflict...',
          cancellable: false,
        },
        async () => (provider ? provider.resolveFile(targetDoc.uri.fsPath) : null)
      );
      if (!result) return;

      statusBar?.update(result.score);
      const threshold = getThreshold();
      const key = targetDoc.uri.toString();
      const entry: PendingEntry = { doc: targetDoc, result, status: 'pending' };
      pendingResolutions.set(key, entry);
      lastFocusedKey = key;
      syncContextHasPending();
      void conflictsView?.refresh();

      if (getConfig().autoApplyAboveThreshold && result.score >= threshold) {
        await applyResolution(targetDoc, result);
      } else {
        showResolutionReviewPanel(
          targetDoc.uri,
          result,
          threshold,
          buildReviewCallbacks(entry),
          'pending'
        );
      }
    })
  );

  // Register: Refresh Conflicts (workspace-wide scan + sync)
  context.subscriptions.push(
    vscode.commands.registerCommand('commitmentIssues.refreshConflicts', async () => {
      if (!server || !server.isReady()) {
        vscode.window.showWarningMessage(
          'Commitment Issues server is not ready yet. Please wait or run "CI: Restart Analysis Server".'
        );
        return;
      }
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'CI: Scanning workspace for conflicts...',
          cancellable: false,
        },
        async () => {
          await server?.refreshWorkspace();
          await syncAllEntriesWithServer();
          await conflictsView?.refresh();
        }
      );
    })
  );

  // Register: Prepare All Conflicts (review-only batch generation; never writes to disk)
  context.subscriptions.push(
    vscode.commands.registerCommand('commitmentIssues.prepareAllConflicts', async () => {
      if (!server || !provider || !server.isReady()) {
        vscode.window.showWarningMessage(
          'Commitment Issues server is not ready yet. Please wait or run "CI: Restart Analysis Server".'
        );
        return;
      }
      const ciServer = server;
      const conflictProvider = provider;

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'CI: Preparing conflicts for review...',
          cancellable: true,
        },
        async (progress, token) => {
          const analyses = await ciServer.listAnalyses();
          const resolutions = await ciServer.listResolutions();
          if (analyses.length === 0) {
            vscode.window.showInformationMessage('CI: No analyzed conflict files found. Try Refresh Scan first.');
            return;
          }

          let prepared = 0;
          let skipped = 0;
          let failed = 0;
          const total = analyses.length;

          for (let i = 0; i < total; i++) {
            if (token.isCancellationRequested) {
              break;
            }
            const item = analyses[i];
            const fullPath = ciServer.resolveLocalFilePath(item.repository, item.file);
            progress.report({
              message: `${i + 1}/${total}: ${path.basename(item.file)}`,
              increment: 100 / total,
            });

            const existing = findEntryByFsPath(fullPath);
            const fileRes = resolutions.filter((r) => {
              const sameFile =
                r.file.replace(/\\/g, '/').toLowerCase() === item.file.replace(/\\/g, '/').toLowerCase();
              if (!sameFile) {
                return false;
              }
              if (item.repository && r.repository) {
                return normalizeFsPath(r.repository) === normalizeFsPath(item.repository);
              }
              return true;
            });
            const alreadyApplied =
              existing?.status === 'applied' ||
              (fileRes.length > 0 && fileRes.every((r) => r.status === 'applied'));
            if (alreadyApplied || existing?.status === 'pending') {
              skipped++;
              continue;
            }

            const result = await conflictProvider.resolveFile(fullPath, true, { silent: true });
            if (!result) {
              failed++;
              continue;
            }
            const doc =
              vscode.workspace.textDocuments.find(
                (d) => normalizeFsPath(d.uri.fsPath) === normalizeFsPath(fullPath)
              ) ?? (await vscode.workspace.openTextDocument(vscode.Uri.file(fullPath)));
            const entry: PendingEntry = { doc, result, status: 'pending' };
            pendingResolutions.set(doc.uri.toString(), entry);
            prepared++;
          }

          syncContextHasPending();
          await conflictsView?.refresh();
          vscode.window.showInformationMessage(
            `CI: Prepared ${prepared} file(s) for review` +
              `${skipped > 0 ? ` (${skipped} skipped)` : ''}` +
              `${failed > 0 ? ` (${failed} failed — see Commitment Issues output)` : ''}.`
          );
        }
      );
    })
  );

  // Register: Preview Merge Risk
  context.subscriptions.push(
    vscode.commands.registerCommand('commitmentIssues.previewMergeRisk', async () => {
      const ours = await vscode.window.showInputBox({
        prompt: 'Your branch or ref (ours)',
        placeHolder: 'e.g. feat/my-feature',
      });
      if (!ours) return;

      const theirs = await vscode.window.showInputBox({
        prompt: 'Target branch or ref (theirs)',
        placeHolder: 'e.g. main',
        value: 'main',
      });
      if (!theirs) return;

      const ciServer = server;
      const summary = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `CI: Comparing ${ours} → ${theirs}...`,
          cancellable: false,
        },
        async () => (ciServer ? ciServer.compareRefs(ours, theirs) : null)
      );
      if (!summary) return;

      const blocking =
        summary.structuralCollisions +
        summary.contentConflicts +
        summary.addAddConflicts +
        summary.deleteModifyConflicts +
        summary.renameConflicts +
        summary.binaryConflicts;
      const risk = blocking === 0 ? 'Low' : blocking <= 3 ? 'Moderate' : 'High';
      const detail = [
        `${blocking} conflicting file(s) out of ${summary.totalFiles} changed.`,
        `Structural collisions: ${summary.structuralCollisions}`,
        `Content conflicts: ${summary.contentConflicts}`,
        `Add/add: ${summary.addAddConflicts} · delete/modify: ${summary.deleteModifyConflicts} · rename: ${summary.renameConflicts} · binary: ${summary.binaryConflicts}`,
        `One-sided edits — ours: ${summary.oursOnly} · theirs: ${summary.theirsOnly}`,
        summary.errors > 0 ? `Analysis errors: ${summary.errors}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const action = await vscode.window.showInformationMessage(
        `CI: ${risk} merge risk for ${ours} → ${theirs}`,
        { modal: true, detail },
        'Open Analysis UI'
      );
      if (action === 'Open Analysis UI' && ciServer) {
        await vscode.env.openExternal(vscode.Uri.parse(ciServer.getBaseURL()));
      }
    })
  );

  // Register: Open Analysis Web UI
  context.subscriptions.push(
    vscode.commands.registerCommand('commitmentIssues.openWebUI', async () => {
      if (!server || !server.isReady()) {
        vscode.window.showWarningMessage(
          'Commitment Issues server is not ready yet. Please wait or run "CI: Restart Analysis Server".'
        );
        return;
      }
      await vscode.env.openExternal(vscode.Uri.parse(server.getBaseURL()));
    })
  );

  // Register: Restart Server
  context.subscriptions.push(
    vscode.commands.registerCommand('commitmentIssues.restartServer', async () => {
      if (server) {
        closeAllResolutionReviewPanels();
        pendingResolutions.clear();
        lastFocusedKey = null;
        syncContextHasPending();
        await server.restart();
        statusBar?.showIdle();
        await conflictsView?.refresh();
        vscode.window.showInformationMessage('CI server restarted.');
      }
    })
  );

  // Auto-detect conflicts in opened documents
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (!getConfig().autoDetectConflicts) {
        return;
      }
      if (doc.uri.scheme === 'file' && ConflictProvider.hasConflictMarkers(doc)) {
        statusBar?.showConflictDetected(doc.uri.fsPath);
        vscode.window
          .showInformationMessage(
            `CI: Conflict detected in ${doc.fileName.split(/[\\/]/).pop()}`,
            'Resolve with CI'
          )
          .then((action) => {
            if (action === 'Resolve with CI') {
              vscode.commands.executeCommand('commitmentIssues.resolveConflict', doc.uri);
            }
          });
      }
    })
  );

  // Check already open documents
  if (getConfig().autoDetectConflicts) {
    vscode.workspace.textDocuments.forEach((doc) => {
      if (doc.uri.scheme === 'file' && ConflictProvider.hasConflictMarkers(doc)) {
        statusBar?.showConflictDetected(doc.uri.fsPath);
      }
    });
  }

  // Start the CI server and populate the Conflicts TreeView once ready
  await server.start();
  await conflictsView.refresh();

  context.subscriptions.push({
    dispose: () => {
      closeAllResolutionReviewPanels();
      pendingResolutions.clear();
      lastFocusedKey = null;
      server?.dispose();
      statusBar?.dispose();
    },
  });
}

export function deactivate(): void {
  closeAllResolutionReviewPanels();
  pendingResolutions.clear();
  lastFocusedKey = null;
  syncContextHasPending();
  server?.dispose();
}
