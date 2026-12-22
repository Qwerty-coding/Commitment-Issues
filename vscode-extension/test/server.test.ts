import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { installVscodeMock, resetMockState, mockState, createMockUri, createMockExtensionContext } from './vscode-mock';

installVscodeMock();

import type * as vscode from 'vscode';
import { CIServer } from '../src/server';

async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      handler(req, res, Buffer.concat(chunks).toString('utf8'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;
  return { server, port: addr.port };
}

function closeServer(server: http.Server | net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('CIServer', () => {
  const serversToClose: Array<http.Server | net.Server> = [];
  const tempDirs: string[] = [];

  beforeEach(() => {
    resetMockState();
  });

  afterEach(async () => {
    while (serversToClose.length > 0) {
      const s = serversToClose.pop();
      if (s) await closeServer(s);
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('attachToExisting reuses running CI server for the same workspace', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-ext-'));
    tempDirs.push(tmpDir);
    const fakeBin = path.join(tmpDir, process.platform === 'win32' ? 'ci.exe' : 'ci');
    fs.writeFileSync(fakeBin, 'stub');

    const { server, port } = await startHttpServer((req, res) => {
      if (req.url === '/api/repository') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { path: tmpDir } }));
        return;
      }
      res.writeHead(404).end();
    });
    serversToClose.push(server);

    mockState.configValues.binaryPath = fakeBin;
    mockState.configValues.serverPort = port;
    mockState.workspaceFolders = [{ uri: createMockUri(tmpDir) }];

    const ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    const ci = new CIServer(ctx);
    await ci.start();

    assert.equal(ci.getBaseURL(), `http://127.0.0.1:${port}`);
    assert.ok(mockState.outputLines.some((l) => l.includes('Reusing the CI server')));
    assert.equal(mockState.messages.filter((m) => m.level === 'error').length, 0);
    ci.dispose();
  });

  test('attachToExisting reports error when port serves a different workspace', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-ext-'));
    tempDirs.push(tmpDir);
    const fakeBin = path.join(tmpDir, 'ci');
    fs.writeFileSync(fakeBin, 'stub');

    const { server, port } = await startHttpServer((req, res) => {
      if (req.url === '/api/repository') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { path: '/some/other/repo' } }));
        return;
      }
      res.writeHead(404).end();
    });
    serversToClose.push(server);

    mockState.configValues.binaryPath = fakeBin;
    mockState.configValues.serverPort = port;
    mockState.workspaceFolders = [{ uri: createMockUri(tmpDir) }];

    const ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    const ci = new CIServer(ctx);
    await ci.start();

    const errMsg = mockState.messages.find((m) => m.level === 'error');
    assert.ok(errMsg, 'expected error message for workspace mismatch');
    assert.match(errMsg.message, /another workspace/);
    ci.dispose();
  });

  test('resolveFile refreshes analysis on 404 ANALYSIS_NOT_FOUND and retries suggestions', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-ext-'));
    tempDirs.push(tmpDir);
    const fakeBin = path.join(tmpDir, 'ci');
    fs.writeFileSync(fakeBin, 'stub');

    let refreshed = false;
    const requests: string[] = [];

    const { server, port } = await startHttpServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      if (req.url === '/api/repository') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { path: tmpDir } }));
        return;
      }
      if (req.url?.startsWith('/api/suggestions')) {
        if (!refreshed) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: { code: 'ANALYSIS_NOT_FOUND', message: 'no analysis found' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: [{
            file: 'src/a.ts',
            resolutionId: 'res-1',
            status: 'complete',
            verification: { score: 88 },
          }],
        }));
        return;
      }
      if (req.url === '/api/analysis/refresh' && req.method === 'POST') {
        refreshed = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, message: 'refreshed' }));
        return;
      }
      if (req.url === '/api/resolutions/res-1' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { repository: tmpDir, file: 'src/a.ts', revision: 1 } }));
        return;
      }
      if (req.url === '/api/resolutions/res-1/preview' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: { repository: tmpDir, file: 'src/a.ts' },
          proposedContent: 'const ok = 1;\n',
          unifiedDiff: '@@ -1 +1 @@',
          regionResolutionIds: ['res-1', 'res-2'],
        }));
        return;
      }
      res.writeHead(404).end();
    });
    serversToClose.push(server);

    mockState.configValues.binaryPath = fakeBin;
    mockState.configValues.serverPort = port;
    mockState.workspaceFolders = [{ uri: createMockUri(tmpDir) }];

    const ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    const ci = new CIServer(ctx);
    await ci.start();

    const result = await ci.resolveFile(path.join(tmpDir, 'src', 'a.ts'));
    assert.ok(result);
    assert.equal(result.resolutionId, 'res-1');
    assert.equal(result.score, 88);
    assert.equal(result.proposedContent, 'const ok = 1;\n');
    assert.deepEqual(result.regionResolutionIds, ['res-1', 'res-2']);
    assert.ok(requests.includes('POST /api/analysis/refresh'));
    ci.dispose();
  });

  test('resolveFile surfaces failed suggestion errorMessage instead of generic message', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-ext-'));
    tempDirs.push(tmpDir);
    const fakeBin = path.join(tmpDir, 'ci');
    fs.writeFileSync(fakeBin, 'stub');

    const { server, port } = await startHttpServer((req, res) => {
      if (req.url === '/api/repository') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { path: tmpDir } }));
        return;
      }
      if (req.url?.startsWith('/api/suggestions')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: [{
            file: 'src/a.ts',
            status: 'failed',
            errorMessage: 'ollama daemon unreachable on 127.0.0.1:11434',
          }],
        }));
        return;
      }
      res.writeHead(404).end();
    });
    serversToClose.push(server);

    mockState.configValues.binaryPath = fakeBin;
    mockState.configValues.serverPort = port;
    mockState.workspaceFolders = [{ uri: createMockUri(tmpDir) }];

    const ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    const ci = new CIServer(ctx);
    await ci.start();

    const result = await ci.resolveFile(path.join(tmpDir, 'src', 'a.ts'));
    assert.equal(result, null);
    const errMsg = mockState.messages.find((m) => m.level === 'error');
    assert.ok(errMsg);
    assert.match(errMsg.message, /ollama daemon unreachable/);
    ci.dispose();
  });

  test('approveAndApply approves all regionResolutionIds then calls apply, and compareRefs posts compare payload', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-ext-'));
    tempDirs.push(tmpDir);
    const fakeBin = path.join(tmpDir, 'ci');
    fs.writeFileSync(fakeBin, 'stub');

    const calls: string[] = [];
    const { server, port } = await startHttpServer((req, res, body) => {
      calls.push(`${req.method} ${req.url}`);
      if (req.url === '/api/repository') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { path: tmpDir } }));
        return;
      }
      if (req.url?.endsWith('/approve') || req.url?.endsWith('/apply')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
      }
      if (req.url === '/api/compare' && req.method === 'POST') {
        const parsed = JSON.parse(body) as { oursRef: string; theirsRef: string; activate: boolean };
        assert.equal(parsed.oursRef, 'feat/x');
        assert.equal(parsed.theirsRef, 'main');
        assert.equal(parsed.activate, false);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: {
            summary: {
              totalFiles: 4,
              structuralCollisions: 1,
              contentConflicts: 0,
              addAddConflicts: 0,
              deleteModifyConflicts: 0,
              renameConflicts: 0,
              binaryConflicts: 0,
              errors: 0,
              oursOnly: 2,
              theirsOnly: 1,
            },
          },
        }));
        return;
      }
      res.writeHead(404).end();
    });
    serversToClose.push(server);

    mockState.configValues.binaryPath = fakeBin;
    mockState.configValues.serverPort = port;
    mockState.workspaceFolders = [{ uri: createMockUri(tmpDir) }];

    const ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    const ci = new CIServer(ctx);
    await ci.start();

    const applied = await ci.approveAndApply({
      resolutionId: 'res-1',
      repositoryRoot: tmpDir,
      file: 'src/a.ts',
      revision: 1,
      proposedContent: 'fixed',
      diff: '',
      score: 90,
      regionResolutionIds: ['res-1', 'res-2', 'res-1'],
      collisions: [],
    });
    assert.equal(applied, true);
    assert.deepEqual(calls.slice(1), [
      'POST /api/resolutions/res-1/approve',
      'POST /api/resolutions/res-2/approve',
      'POST /api/resolutions/res-1/apply',
    ]);

    const summary = await ci.compareRefs('feat/x', 'main');
    assert.ok(summary);
    assert.equal(summary.totalFiles, 4);
    assert.equal(summary.structuralCollisions, 1);
    ci.dispose();
  });

  test('findBinary ignores configured binaryPath in untrusted workspaces', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-ext-'));
    tempDirs.push(tmpDir);
    const fakeBin = path.join(tmpDir, 'custom-ci-bin');
    fs.writeFileSync(fakeBin, 'stub');

    mockState.configValues.binaryPath = fakeBin;
    mockState.isTrusted = true;
    const ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    const ci = new CIServer(ctx);
    assert.equal(ci.findBinary(), fakeBin);

    mockState.isTrusted = false;
    assert.notEqual(ci.findBinary(), fakeBin);
    assert.ok(mockState.outputLines.some((l) => l.includes('untrusted workspace')));
    ci.dispose();
  });

  test('subfolder workspace uses parent repository root reported by /api/repository', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-ext-'));
    tempDirs.push(tmpDir);
    const subDir = path.join(tmpDir, 'conflicts');
    fs.mkdirSync(subDir);
    const fakeBin = path.join(tmpDir, 'ci');
    fs.writeFileSync(fakeBin, 'stub');

    let requestedFileQuery = '';
    const { server, port } = await startHttpServer((req, res) => {
      if (req.url === '/api/repository') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { path: tmpDir } }));
        return;
      }
      if (req.url?.startsWith('/api/suggestions')) {
        requestedFileQuery = req.url;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: [{
            file: 'conflicts/sampleConflict.js',
            resolutionId: 'res-sub',
            status: 'complete',
            verification: { score: 90 },
          }],
        }));
        return;
      }
      if (req.url === '/api/resolutions/res-sub' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { repository: tmpDir, file: 'conflicts/sampleConflict.js', revision: 1 } }));
        return;
      }
      if (req.url === '/api/resolutions/res-sub/preview' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: { repository: tmpDir, file: 'conflicts/sampleConflict.js' },
          proposedContent: 'resolved\n',
          unifiedDiff: '@@ -1 +1 @@',
          regionResolutionIds: ['res-sub'],
        }));
        return;
      }
      res.writeHead(404).end();
    });
    serversToClose.push(server);

    mockState.configValues.binaryPath = fakeBin;
    mockState.configValues.serverPort = port;
    mockState.workspaceFolders = [{ uri: createMockUri(subDir) }];

    const ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    const ci = new CIServer(ctx);
    await ci.start();

    const result = await ci.resolveFile(path.join(subDir, 'sampleConflict.js'));
    assert.ok(result);
    assert.equal(requestedFileQuery, '/api/suggestions?file=conflicts%2FsampleConflict.js');
    assert.equal(result.repositoryRoot, tmpDir);
    ci.dispose();
  });
});
