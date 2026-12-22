import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import {
  installVscodeMock,
  resetMockState,
  mockState,
  createMockUri,
  createMockDoc,
  createMockExtensionContext,
} from './vscode-mock';

installVscodeMock();

import type * as vscode from 'vscode';
import { activate, deactivate } from '../src/extension';

async function startMockApiServer(tmpDir: string, options?: { multiRegion?: boolean }) {
  let regionIndex = 0;
  const appliedIds = new Set<string>();
  const refreshBodies: Array<{ file?: string }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/api/repository') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { path: tmpDir } }));
        return;
      }
      if (req.url === '/api/analysis' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: [
            { repository: tmpDir, file: 'conflict.ts', smartDiff: { collisions: [{}] }, conflictRegions: [{}] },
            { repository: tmpDir, file: 'second.ts', smartDiff: { collisions: [{}, {}] }, conflictRegions: [{}] },
          ],
        }));
        return;
      }
      if (req.url === '/api/resolutions' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: Array.from(appliedIds).map((id) => ({
            id,
            repository: tmpDir,
            file: id === 'res-second' ? 'second.ts' : 'conflict.ts',
            status: 'applied',
          })),
        }));
        return;
      }
      if (req.url?.startsWith('/api/suggestions')) {
        const isSecond = req.url.includes('second.ts');
        const fileName = isSecond ? 'second.ts' : 'conflict.ts';
        const id = isSecond ? 'res-second' : regionIndex === 0 ? 'res-1' : 'res-2';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: [{
            file: fileName,
            resolutionId: id,
            status: 'complete',
            collision: { name: isSecond ? 'secondFn' : 'mergeFn', kind: 'Function', line: 2 },
            resolution: {
              explanation: isSecond
                ? 'Combined second file changes.'
                : 'Merged both authentication checks cleanly.',
            },
            verification: { score: 85 },
          }],
        }));
        return;
      }
      if (req.url === '/api/analysis/refresh' && req.method === 'POST') {
        regionIndex++;
        try {
          refreshBodies.push(JSON.parse(bodyStr) as { file?: string });
        } catch {
          refreshBodies.push({});
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, message: 'refreshed' }));
        return;
      }
      if (req.url?.startsWith('/api/resolutions/') && req.method === 'GET') {
        const resId = decodeURIComponent(req.url.replace('/api/resolutions/', ''));
        const fileName = resId === 'res-second' ? 'second.ts' : 'conflict.ts';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: {
            id: resId,
            repository: tmpDir,
            file: fileName,
            revision: 1,
            status: appliedIds.has(resId) ? 'applied' : 'previewed',
          },
        }));
        return;
      }
      if (req.url?.endsWith('/preview') && req.method === 'POST') {
        const isSecond = req.url.includes('res-second');
        const fileName = isSecond ? 'second.ts' : 'conflict.ts';
        const resId = isSecond ? 'res-second' : 'res-1';
        const proposedContent = options?.multiRegion && regionIndex === 0 && !isSecond
          ? 'resolved region 1\n<<<<<<< HEAD\na2\n=======\nb2\n>>>>>>> feat\n'
          : `resolved ${fileName}\n`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: { repository: tmpDir, file: fileName },
          proposedContent,
          unifiedDiff: '@@ -1 +1 @@',
          regionResolutionIds: [resId],
        }));
        return;
      }
      if (req.url?.endsWith('/approve') && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
      }
      if (req.url?.endsWith('/apply') && req.method === 'POST') {
        const match = req.url.match(/\/api\/resolutions\/([^/]+)\/apply/);
        if (match) {
          appliedIds.add(decodeURIComponent(match[1]));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
      }
      if (req.url === '/api/compare' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: {
            summary: {
              totalFiles: 2,
              structuralCollisions: 0,
              contentConflicts: 0,
              addAddConflicts: 0,
              deleteModifyConflicts: 0,
              renameConflicts: 0,
              binaryConflicts: 0,
              errors: 0,
              oursOnly: 1,
              theirsOnly: 1,
            },
          },
        }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;
  return { server, port: addr.port, appliedIds, refreshBodies };
}

describe('extension commands and activation', () => {
  const servers: http.Server[] = [];
  const tempDirs: string[] = [];

  beforeEach(() => {
    resetMockState();
  });

  afterEach(async () => {
    deactivate();
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await new Promise<void>((r) => s.close(() => r()));
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      if (d) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('resolveConflict opens Review panel with AI explanation & upcoming output, and applies on button click', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-ext-'));
    tempDirs.push(tmpDir);
    const fakeBin = path.join(tmpDir, 'ci');
    fs.writeFileSync(fakeBin, 'stub');

    const { server, port } = await startMockApiServer(tmpDir);
    servers.push(server);

    mockState.configValues.binaryPath = fakeBin;
    mockState.configValues.serverPort = port;
    mockState.workspaceFolders = [{ uri: createMockUri(tmpDir) }];

    const doc = createMockDoc(
      path.join(tmpDir, 'conflict.ts'),
      '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> feat\n'
    );
    mockState.textDocuments = [doc];
    mockState.activeTextEditor = { document: doc };

    mockState.messageResponder = (call) => {
      if (call.items.includes('Reload File')) return 'Reload File';
      return undefined;
    };

    const ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    await activate(ctx);

    const resolveCmd = mockState.commands.get('commitmentIssues.resolveConflict');
    assert.ok(resolveCmd);
    await resolveCmd();

    assert.equal(mockState.webviewPanels.length, 1);
    const panel = mockState.webviewPanels[0];
    assert.match(panel.webview.html, /Merged both authentication checks cleanly/);
    assert.match(panel.webview.html, /resolved conflict\.ts/);

    await panel.webview.simulateMessage({ type: 'openDiff' });
    assert.ok(mockState.executedCommands.some((c) => c.command === 'vscode.diff'));

    await panel.webview.simulateMessage({ type: 'openProposed' });
    assert.equal(mockState.shownUris.length, 1);

    await panel.webview.simulateMessage({ type: 'openWebUI' });
    assert.equal(mockState.openExternalUris.length, 1);
    assert.match(mockState.openExternalUris[0], new RegExp(`127\\.0\\.0\\.1:${port}`));

    await panel.webview.simulateMessage({ type: 'apply' });
    assert.ok(mockState.executedCommands.some((c) => c.command === 'workbench.action.files.revert'));
    assert.ok(mockState.messages.some((m) => m.message.includes('Conflict resolved')));
    assert.equal(panel.disposed, false);
    assert.match(panel.webview.html, /Applied — this resolution has been written to disk/);
    assert.match(panel.webview.html, /id="btn-apply" disabled/);
  });

  test('resolveConflict prompts for next region when proposedContent still has conflict markers', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-ext-'));
    tempDirs.push(tmpDir);
    const fakeBin = path.join(tmpDir, 'ci');
    fs.writeFileSync(fakeBin, 'stub');

    const { server, port } = await startMockApiServer(tmpDir, { multiRegion: true });
    servers.push(server);

    mockState.configValues.binaryPath = fakeBin;
    mockState.configValues.serverPort = port;
    mockState.configValues.autoApplyAboveThreshold = true;
    mockState.workspaceFolders = [{ uri: createMockUri(tmpDir) }];

    const doc = createMockDoc(
      path.join(tmpDir, 'conflict.ts'),
      '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> feat\n'
    );
    mockState.textDocuments = [doc];
    mockState.activeTextEditor = { document: doc };

    mockState.messageResponder = (call) => {
      if (call.items.includes('Dismiss')) return 'Dismiss';
      return undefined;
    };

    const ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    await activate(ctx);

    const resolveCmd = mockState.commands.get('commitmentIssues.resolveConflict');
    assert.ok(resolveCmd);
    await resolveCmd();

    assert.ok(
      mockState.messages.some((m) => m.message.includes('Additional conflict markers remain')),
      'expected multi-region follow-up prompt'
    );
  });

  test('previewMergeRisk displays modal risk summary and opens external UI when requested', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-ext-'));
    tempDirs.push(tmpDir);
    const fakeBin = path.join(tmpDir, 'ci');
    fs.writeFileSync(fakeBin, 'stub');

    const { server, port } = await startMockApiServer(tmpDir);
    servers.push(server);

    mockState.configValues.binaryPath = fakeBin;
    mockState.configValues.serverPort = port;
    mockState.workspaceFolders = [{ uri: createMockUri(tmpDir) }];
    mockState.inputBoxResponses = ['feat/test', 'main'];
    mockState.messageResponder = (call) => (call.items.includes('Open Analysis UI') ? 'Open Analysis UI' : undefined);

    const ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    await activate(ctx);

    const previewCmd = mockState.commands.get('commitmentIssues.previewMergeRisk');
    assert.ok(previewCmd);
    await previewCmd();

    assert.ok(mockState.messages.some((m) => m.message.includes('Low merge risk')));
    assert.equal(mockState.openExternalUris.length, 1);
  });

  test('onDidOpenTextDocument respects autoDetectConflicts dynamically', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-ext-'));
    tempDirs.push(tmpDir);
    const fakeBin = path.join(tmpDir, 'ci');
    fs.writeFileSync(fakeBin, 'stub');

    const { server, port } = await startMockApiServer(tmpDir);
    servers.push(server);

    mockState.configValues.binaryPath = fakeBin;
    mockState.configValues.serverPort = port;
    mockState.workspaceFolders = [{ uri: createMockUri(tmpDir) }];

    const ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    await activate(ctx);

    const listener = mockState.openDocListeners[0];
    assert.ok(listener);

    mockState.configValues.autoDetectConflicts = false;
    await listener(createMockDoc(path.join(tmpDir, 'c.ts'), '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> feat'));
    assert.equal(mockState.messages.length, 0);

    mockState.configValues.autoDetectConflicts = true;
    await listener(createMockDoc(path.join(tmpDir, 'c.ts'), '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> feat'));
    assert.ok(mockState.messages.some((m) => m.message.includes('Conflict detected in c.ts')));
  });

  test('applyResolution and viewProposedOutput work while Review panel is open', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-ext-'));
    tempDirs.push(tmpDir);
    const fakeBin = path.join(tmpDir, 'ci');
    fs.writeFileSync(fakeBin, 'stub');

    const { server, port } = await startMockApiServer(tmpDir);
    servers.push(server);

    mockState.configValues.binaryPath = fakeBin;
    mockState.configValues.serverPort = port;
    mockState.workspaceFolders = [{ uri: createMockUri(tmpDir) }];

    const doc = createMockDoc(
      path.join(tmpDir, 'conflict.ts'),
      '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> feat\n'
    );
    mockState.textDocuments = [doc];
    mockState.activeTextEditor = { document: doc };
    mockState.messageResponder = () => undefined;

    const ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    await activate(ctx);

    const resolveCmd = mockState.commands.get('commitmentIssues.resolveConflict');
    const viewCmd = mockState.commands.get('commitmentIssues.viewProposedOutput');
    const applyCmd = mockState.commands.get('commitmentIssues.applyResolution');
    assert.ok(resolveCmd && viewCmd && applyCmd);

    await resolveCmd();
    assert.ok(
      mockState.executedCommands.some(
        (c) => c.command === 'setContext' && c.args[0] === 'commitmentIssues.hasPendingResolution' && c.args[1] === true
      )
    );

    await viewCmd();
    assert.equal(mockState.shownUris.length, 1);

    mockState.messageResponder = (call) => (call.items.includes('Reload File') ? 'Reload File' : undefined);
    await applyCmd();

    assert.ok(mockState.messages.some((m) => m.message.includes('Conflict resolved')));
    assert.ok(
      mockState.executedCommands.some(
        (c) => c.command === 'setContext' && c.args[0] === 'commitmentIssues.hasPendingResolution' && c.args[1] === false
      )
    );
  });

  test('keeps a unique Review panel per file and syncs external apply on focus', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-ext-'));
    tempDirs.push(tmpDir);
    const fakeBin = path.join(tmpDir, 'ci');
    fs.writeFileSync(fakeBin, 'stub');

    const { server, port, appliedIds } = await startMockApiServer(tmpDir);
    servers.push(server);

    mockState.configValues.binaryPath = fakeBin;
    mockState.configValues.serverPort = port;
    mockState.workspaceFolders = [{ uri: createMockUri(tmpDir) }];

    const doc1 = createMockDoc(
      path.join(tmpDir, 'conflict.ts'),
      '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> feat\n'
    );
    const doc2 = createMockDoc(
      path.join(tmpDir, 'second.ts'),
      '<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> feat\n'
    );
    mockState.textDocuments = [doc1, doc2];

    const ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    await activate(ctx);

    const resolveCmd = mockState.commands.get('commitmentIssues.resolveConflict');
    assert.ok(resolveCmd);
    await resolveCmd(doc1.uri);
    await resolveCmd(doc2.uri);

    assert.equal(mockState.webviewPanels.length, 2);
    assert.equal(mockState.webviewPanels[0].disposed, false);
    assert.equal(mockState.webviewPanels[1].disposed, false);
    assert.match(mockState.webviewPanels[0].title, /conflict\.ts/);
    assert.match(mockState.webviewPanels[1].title, /second\.ts/);

    // Simulate applying conflict.ts in the browser Web UI on :8081
    appliedIds.add('res-1');
    mockState.webviewPanels[0].simulateViewState(true);
    await new Promise((r) => setTimeout(r, 30));

    assert.match(mockState.webviewPanels[0].webview.html, /Applied — this resolution has been written to disk/);
    assert.match(mockState.webviewPanels[0].webview.html, /id="btn-apply" disabled/);
    // second.ts stays pending independently
    assert.doesNotMatch(mockState.webviewPanels[1].webview.html, /id="btn-apply" disabled/);
  });

  test('refreshConflicts and prepareAllConflicts populate Conflicts TreeView without applying', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-ext-'));
    tempDirs.push(tmpDir);
    const fakeBin = path.join(tmpDir, 'ci');
    fs.writeFileSync(fakeBin, 'stub');

    const { server, port, appliedIds, refreshBodies } = await startMockApiServer(tmpDir);
    servers.push(server);

    mockState.configValues.binaryPath = fakeBin;
    mockState.configValues.serverPort = port;
    mockState.workspaceFolders = [{ uri: createMockUri(tmpDir) }];

    const doc1 = createMockDoc(
      path.join(tmpDir, 'conflict.ts'),
      '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> feat\n'
    );
    const doc2 = createMockDoc(
      path.join(tmpDir, 'second.ts'),
      '<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> feat\n'
    );
    mockState.textDocuments = [doc1, doc2];

    const ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    await activate(ctx);

    const refreshCmd = mockState.commands.get('commitmentIssues.refreshConflicts');
    const prepareCmd = mockState.commands.get('commitmentIssues.prepareAllConflicts');
    assert.ok(refreshCmd && prepareCmd);

    await refreshCmd();
    assert.ok(refreshBodies.some((b) => b.file === ''));

    await prepareCmd();
    assert.equal(appliedIds.size, 0, 'prepareAllConflicts must never apply to disk');
    assert.ok(mockState.messages.some((m) => m.message.includes('Prepared 2 file(s) for review')));

    const treeProvider = mockState.treeDataProviders.get('commitmentIssues.conflicts') as {
      getChildren(): Array<{ relFile: string; fileStatus: string }>;
    };
    assert.ok(treeProvider);
    const items = treeProvider.getChildren();
    assert.equal(items.length, 2);
    assert.equal(items[0].relFile, 'conflict.ts');
    assert.equal(items[0].fileStatus, 'ready');
    assert.equal(items[1].relFile, 'second.ts');
    assert.equal(items[1].fileStatus, 'ready');
  });
});
