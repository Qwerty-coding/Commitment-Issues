import * as cp from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { getConfig } from './config';

// Comparable form of a filesystem path: absolute, forward slashes, and
// lower-cased on Windows where paths are case-insensitive.
function normalizePath(p: string): string {
  const abs = path.resolve(p);
  const posix = abs.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function isSameOrSubpath(childPath: string, parentPath: string): boolean {
  const child = normalizePath(childPath);
  const parent = normalizePath(parentPath);
  return child === parent || child.startsWith(parent + '/');
}

// isPortOpen reports whether something is already listening on a TCP port.
function isPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (open: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(750);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export interface MergeRiskSummary {
  totalFiles: number;
  structuralCollisions: number;
  contentConflicts: number;
  addAddConflicts: number;
  deleteModifyConflicts: number;
  renameConflicts: number;
  binaryConflicts: number;
  errors: number;
  oursOnly: number;
  theirsOnly: number;
}

export interface VerificationFinding {
  check: string;
  weight: number;
  details: string;
}

export interface CollisionSummary {
  name: string;
  kind: string;
  line: number;
  status: string;
  explanation?: string;
  errorMessage?: string;
  score?: number;
  findings?: VerificationFinding[];
}

export interface AnalyzedFileSummary {
  repository: string;
  file: string;
  collisionCount: number;
  regionCount: number;
}

export interface ResolutionSummary {
  id: string;
  repository: string;
  file: string;
  status: string;
  regionId?: string;
  revision?: number;
  errorMessage?: string;
}

export interface ResolutionResult {
  resolutionId: string;
  repositoryRoot: string;
  file: string;
  revision: number;
  // The complete proposed file content after splicing every collision in the
  // conflict region. Read-only; never written to disk by the extension.
  proposedContent: string;
  // Read-only unified diff of proposedContent vs the current file.
  diff: string;
  score: number;
  // Every resolution sharing the conflict region; all must be approved before apply.
  regionResolutionIds?: string[];
  // Per-collision AI explanations and verification findings for this file.
  collisions: CollisionSummary[];
}

interface ParsedApiError {
  code?: string;
  message?: string;
}

async function parseApiError(resp: Response): Promise<ParsedApiError> {
  const body = (await resp.json().catch(() => ({}))) as {
    code?: string;
    message?: string;
    error?: { code?: string; message?: string };
  };
  return {
    code: body?.error?.code ?? body?.code,
    message: body?.error?.message ?? body?.message,
  };
}

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export class CIServer {
  private process: cp.ChildProcess | null = null;
  private ready = false;
  private lastExitCode: number | null = null;
  private port: number;
  private workspaceRoot: string | null = null;
  private serverRepoRoot: string | null = null;
  private outputChannel: vscode.OutputChannel;

  constructor(private context: vscode.ExtensionContext) {
    this.port = getConfig().serverPort;
    this.outputChannel = vscode.window.createOutputChannel('Commitment Issues');
    context.subscriptions.push(this.outputChannel);
  }

  async start(): Promise<void> {
    const binaryPath = this.findBinary();
    if (!binaryPath) {
      this.outputChannel.appendLine('⚠ commitment-issues binary not found in PATH or settings.');
      this.outputChannel.appendLine('  macOS/Linux: curl -fsSL https://raw.githubusercontent.com/devlup-labs/Commitment-Issues/main/install.sh | bash');
      this.outputChannel.appendLine('  Or build from source: make build (and set commitmentIssues.binaryPath)');
      vscode.window.showWarningMessage(
        'Commitment Issues: binary not found. Install from GitHub or set commitmentIssues.binaryPath.',
        'Open Settings'
      ).then(action => {
        if (action === 'Open Settings') {
          vscode.commands.executeCommand('workbench.action.openSettings', 'commitmentIssues.binaryPath');
        }
      });
      return;
    }

    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '.';
    this.workspaceRoot = workspaceRoot;
    this.serverRepoRoot = null;
    const cfg = getConfig();
    this.port = cfg.serverPort;
    this.lastExitCode = null;

    this.outputChannel.appendLine(`→ Starting CI server on 127.0.0.1:${this.port}...`);
    this.outputChannel.appendLine(`  Binary: ${binaryPath}`);
    this.outputChannel.appendLine(`  Workspace: ${workspaceRoot}`);
    this.outputChannel.appendLine(`  Provider: ${cfg.provider}`);

    // Another window (or a standalone `ci serve`) may already own the port.
    // Reuse it only when it serves this workspace; never adopt a server that
    // is analyzing a different repository, and never spawn a doomed process.
    if (await this.attachToExisting(workspaceRoot)) {
      return;
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AI_PROVIDER: cfg.provider,
    };
    if (cfg.model) {
      env['AI_MODEL'] = cfg.model;
    } else {
      delete env['AI_MODEL'];
    }

    this.process = cp.spawn(
      binaryPath,
      ['serve', '--port', `127.0.0.1:${this.port}`, workspaceRoot],
      { env, cwd: workspaceRoot, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    this.process.on('error', (err) => {
      this.ready = false;
      this.lastExitCode = -1;
      this.outputChannel.appendLine(`✗ Failed to start CI server: ${err.message}`);
    });

    this.process.stdout?.on('data', (data: Buffer) => {
      this.outputChannel.append(data.toString());
    });
    this.process.stderr?.on('data', (data: Buffer) => {
      this.outputChannel.append(data.toString());
    });
    this.process.on('exit', (code) => {
      this.ready = false;
      this.lastExitCode = code ?? -1;
      this.outputChannel.appendLine(`CI server exited with code ${code}`);
    });

    // Poll for readiness (up to 10 seconds), aborting early if process exits.
    await this.waitForReady(10000);
  }

  // attachToExisting returns true when the caller must not start a new server:
  // either an existing server for this workspace was adopted (ready), or the
  // port is held by something else and the user has been told to pick a port.
  private async attachToExisting(workspaceRoot: string): Promise<boolean> {
    const base = `http://127.0.0.1:${this.port}`;
    let existingRepo: string | undefined;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const resp = await fetch(`${base}/api/repository`, { signal: controller.signal });
      if (resp.ok) {
        const body = await resp.json() as { data?: { path?: string } };
        existingRepo = body?.data?.path;
      }
    } catch {
      // Nothing answering HTTP on that port.
    } finally {
      clearTimeout(timer);
    }

    if (existingRepo !== undefined) {
      if (existingRepo && isSameOrSubpath(workspaceRoot, existingRepo)) {
        this.ready = true;
        this.serverRepoRoot = existingRepo;
        this.outputChannel.appendLine(
          `✓ Reusing the CI server already running on 127.0.0.1:${this.port} (repo: ${existingRepo})`
        );
        return true;
      }
      this.outputChannel.appendLine(
        `✗ Port ${this.port} already serves a different workspace: ${existingRepo ?? 'unknown'}`
      );
      void vscode.window.showErrorMessage(
        `Commitment Issues: port ${this.port} is already used by a CI server for another workspace` +
        `${existingRepo ? ` (${existingRepo})` : ''}. Set "commitmentIssues.serverPort" to a free port for this window.`
      );
      return true;
    }

    if (await isPortOpen(this.port)) {
      this.outputChannel.appendLine(`✗ Port ${this.port} is in use by another process.`);
      void vscode.window.showErrorMessage(
        `Commitment Issues: port ${this.port} is in use by another process. Set "commitmentIssues.serverPort" to a free port.`
      );
      return true;
    }

    return false;
  }

  private getWorkspaceRoot(filePath?: string): string | undefined {
    if (filePath && this.serverRepoRoot && isSameOrSubpath(filePath, this.serverRepoRoot)) {
      return this.serverRepoRoot;
    }
    if (filePath) {
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
      if (folder) {
        return folder.uri.fsPath;
      }
    }
    return this.serverRepoRoot ?? this.workspaceRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  private getRelativeFilePath(filePath: string): { workspaceRoot?: string; relPath: string } {
    const workspaceRoot = this.getWorkspaceRoot(filePath);
    const relPath = workspaceRoot
      ? toPosixPath(path.relative(workspaceRoot, filePath))
      : toPosixPath(filePath);
    return { workspaceRoot, relPath };
  }

  // compareRefs asks the server for a 3-way comparison of two refs. The server
  // performs all git and AST work; the extension only renders the summary.
  async compareRefs(ours: string, theirs: string): Promise<MergeRiskSummary | null> {
    if (!this.ready) {
      vscode.window.showWarningMessage('Commitment Issues server is not ready yet. Please wait.');
      return null;
    }
    const workspaceRoot = this.getWorkspaceRoot() ?? '.';
    try {
      const resp = await fetch(`http://127.0.0.1:${this.port}/api/compare`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repositoryRoot: workspaceRoot,
          oursRef: ours,
          theirsRef: theirs,
          activate: false,
        }),
      });
      if (!resp.ok) {
        const err = await parseApiError(resp);
        throw new Error(err.message ?? `Server returned ${resp.status}`);
      }
      const payload = await resp.json() as { data?: { summary?: MergeRiskSummary } };
      return payload.data?.summary ?? null;
    } catch (err) {
      vscode.window.showErrorMessage(
        `CI merge risk error: ${err instanceof Error ? err.message : String(err)}`
      );
      return null;
    }
  }

  private async waitForReady(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.lastExitCode !== null) {
        this.outputChannel.appendLine(`✗ CI server exited early with code ${this.lastExitCode}`);
        return;
      }
      try {
        const response = await fetch(`http://127.0.0.1:${this.port}/api/repository`);
        if (response.ok || response.status === 400) {
          if (response.ok) {
            const body = await response.json().catch(() => ({})) as { data?: { path?: string } };
            if (body?.data?.path) {
              this.serverRepoRoot = body.data.path;
            }
          }
          this.ready = true;
          this.outputChannel.appendLine(`✓ CI server ready on 127.0.0.1:${this.port}`);
          return;
        }
      } catch {
        // Not ready yet
      }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    this.outputChannel.appendLine('⚠ CI server did not become ready in time');
    void vscode.window.showWarningMessage(
      'Commitment Issues: the analysis server did not become ready. See the "Commitment Issues" output channel for details.'
    );
  }

  async refreshWorkspace(): Promise<boolean> {
    if (!this.ready) {
      return false;
    }
    const workspaceRoot = this.getWorkspaceRoot() ?? '.';
    try {
      const resp = await fetch(`http://127.0.0.1:${this.port}/api/analysis/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repositoryRoot: workspaceRoot,
          file: '',
        }),
      });
      if (!resp.ok) {
        const err = await parseApiError(resp);
        this.outputChannel.appendLine(`⚠ Workspace refresh failed: ${err.message ?? resp.status}`);
        return false;
      }
      return true;
    } catch (err) {
      this.outputChannel.appendLine(
        `⚠ Workspace refresh error: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  }

  async listAnalyses(): Promise<AnalyzedFileSummary[]> {
    if (!this.ready) {
      return [];
    }
    try {
      const resp = await fetch(`http://127.0.0.1:${this.port}/api/analysis`);
      if (!resp.ok) {
        return [];
      }
      const payload = await resp.json() as {
        success?: boolean;
        data?: Array<{
          repository?: string;
          file?: string;
          smartDiff?: { collisions?: unknown[] };
          conflictRegions?: unknown[];
        }>;
      };
      return (payload.data ?? [])
        .filter((item): item is {
          repository?: string;
          file: string;
          smartDiff?: { collisions?: unknown[] };
          conflictRegions?: unknown[];
        } => Boolean(item?.file))
        .map((item) => ({
          repository: item.repository ?? this.serverRepoRoot ?? this.workspaceRoot ?? '',
          file: toPosixPath(item.file),
          collisionCount: Array.isArray(item.smartDiff?.collisions) ? item.smartDiff.collisions.length : 0,
          regionCount: Array.isArray(item.conflictRegions) ? item.conflictRegions.length : 0,
        }));
    } catch {
      return [];
    }
  }

  async listResolutions(): Promise<ResolutionSummary[]> {
    if (!this.ready) {
      return [];
    }
    try {
      const resp = await fetch(`http://127.0.0.1:${this.port}/api/resolutions`);
      if (!resp.ok) {
        return [];
      }
      const payload = await resp.json() as {
        success?: boolean;
        data?: Array<{
          id?: string;
          repository?: string;
          file?: string;
          status?: string;
          regionId?: string;
          revision?: number;
          errorMessage?: string;
        }>;
      };
      return (payload.data ?? [])
        .filter((item): item is {
          id: string;
          repository?: string;
          file: string;
          status?: string;
          regionId?: string;
          revision?: number;
          errorMessage?: string;
        } => Boolean(item?.id && item?.file))
        .map((item) => ({
          id: item.id,
          repository: item.repository ?? '',
          file: toPosixPath(item.file),
          status: item.status ?? 'proposed',
          regionId: item.regionId,
          revision: item.revision,
          errorMessage: item.errorMessage,
        }));
    } catch {
      return [];
    }
  }

  async getResolutionStatus(resolutionId: string): Promise<string | null> {
    if (!this.ready) {
      return null;
    }
    try {
      const resp = await fetch(
        `http://127.0.0.1:${this.port}/api/resolutions/${encodeURIComponent(resolutionId)}`
      );
      if (!resp.ok) {
        return null;
      }
      const payload = await resp.json() as {
        data?: { status?: string };
      };
      return payload.data?.status ?? null;
    } catch {
      return null;
    }
  }

  resolveLocalFilePath(repository: string, relFile: string): string {
    const base = repository || this.serverRepoRoot || this.workspaceRoot || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '.';
    return path.resolve(base, relFile);
  }

  async refreshFile(filePath: string): Promise<boolean> {
    if (!this.ready) {
      return false;
    }
    const { workspaceRoot, relPath } = this.getRelativeFilePath(filePath);
    try {
      const resp = await fetch(`http://127.0.0.1:${this.port}/api/analysis/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repositoryRoot: workspaceRoot ?? '.',
          file: relPath,
        }),
      });
      if (!resp.ok) {
        const err = await parseApiError(resp);
        this.outputChannel.appendLine(`⚠ Analysis refresh failed for ${relPath}: ${err.message ?? resp.status}`);
        return false;
      }
      return true;
    } catch (err) {
      this.outputChannel.appendLine(
        `⚠ Analysis refresh error for ${relPath}: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  }

  async resolveFile(
    filePath: string,
    allowRefresh = true,
    opts?: { silent?: boolean }
  ): Promise<ResolutionResult | null> {
    const silent = Boolean(opts?.silent);
    if (!this.ready) {
      if (!silent) {
        vscode.window.showWarningMessage('Commitment Issues server is not ready yet. Please wait.');
      }
      return null;
    }

    try {
      const { relPath } = this.getRelativeFilePath(filePath);
      const normFull = toPosixPath(filePath);

      const response = await fetch(
        `http://127.0.0.1:${this.port}/api/suggestions?file=${encodeURIComponent(relPath)}`
      );
      if (!response.ok) {
        const err = await parseApiError(response);
        if (allowRefresh && (response.status === 404 || err.code === 'ANALYSIS_NOT_FOUND')) {
          const refreshed = await this.refreshFile(filePath);
          if (refreshed) {
            return this.resolveFile(filePath, false, opts);
          }
        }
        throw new Error(err.message ?? `Server returned ${response.status}`);
      }
      const data = await response.json() as {
        success: boolean;
        data: Array<{
          file: string;
          resolutionId?: string;
          status?: string;
          errorMessage?: string;
          collision?: {
            name?: string;
            kind?: string;
            line?: number;
          };
          resolution?: {
            suggested_code?: string;
            explanation?: string;
          };
          verification?: {
            score: number;
            findings?: VerificationFinding[];
          };
          explanation?: string;
        }>;
      };

      const matching = (data.data ?? []).filter(s => {
        const sf = toPosixPath(s.file);
        return sf === relPath || sf === normFull || normFull.endsWith('/' + sf);
      });

      const collisions: CollisionSummary[] = matching.map(s => ({
        name: s.collision?.name ?? 'conflict',
        kind: s.collision?.kind ?? 'Symbol',
        line: s.collision?.line ?? 0,
        status: s.status ?? (s.resolutionId ? 'complete' : 'unknown'),
        explanation: s.resolution?.explanation ?? s.explanation,
        errorMessage: s.errorMessage,
        score: s.verification?.score,
        findings: s.verification?.findings,
      }));

      const suggestion = matching.find(s => Boolean(s.resolutionId) && s.status !== 'failed');
      if (!suggestion || !suggestion.resolutionId) {
        const failed = matching.find(s => s.status === 'failed' && s.errorMessage);
        if (failed?.errorMessage) {
          if (!silent) {
            vscode.window.showErrorMessage(`CI resolution failed: ${failed.errorMessage}`);
          } else {
            this.outputChannel.appendLine(`⚠ CI resolution failed for ${relPath}: ${failed.errorMessage}`);
          }
          return null;
        }
        if (!silent) {
          vscode.window.showInformationMessage('No AI resolution available for this file. Try running "ci resolve" first.');
        }
        return null;
      }

      const preview = await this.previewResolution(
        suggestion.resolutionId,
        suggestion.file,
        filePath,
        suggestion.verification?.score ?? 0,
        allowRefresh,
        collisions,
        silent
      );
      if (preview === 'STALE_REFRESHED') {
        return this.resolveFile(filePath, false, opts);
      }
      return preview;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!silent) {
        vscode.window.showErrorMessage(`CI resolution error: ${msg}`);
      } else {
        this.outputChannel.appendLine(`⚠ CI resolution error for ${filePath}: ${msg}`);
      }
      return null;
    }
  }

  async previewResolution(
    resolutionId: string,
    file: string,
    localFilePath: string,
    score: number,
    allowStaleRefresh = false,
    collisions: CollisionSummary[] = [],
    silent = false
  ): Promise<ResolutionResult | 'STALE_REFRESHED' | null> {
    try {
      const getRes = await fetch(`http://127.0.0.1:${this.port}/api/resolutions/${encodeURIComponent(resolutionId)}`);
      if (!getRes.ok) {
        const err = await parseApiError(getRes);
        throw new Error(`Could not load resolution: ${err.message ?? getRes.status}`);
      }
      const getData = await getRes.json() as {
        success: boolean;
        data: { repository: string; file: string; revision: number };
      };
      const res = getData.data;
      if (!res) {
        throw new Error('Resolution record missing repository/file');
      }

      const preview = await fetch(`http://127.0.0.1:${this.port}/api/resolutions/${encodeURIComponent(resolutionId)}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resolutionId,
          repositoryRoot: res.repository,
          file: res.file,
          suggestionRevision: res.revision,
        }),
      });
      if (!preview.ok) {
        const err = await parseApiError(preview);
        if (allowStaleRefresh && err.code === 'STALE_FILE') {
          const refreshed = await this.refreshFile(localFilePath);
          if (refreshed) {
            return 'STALE_REFRESHED';
          }
        }
        throw new Error(`Preview failed: ${err.message ?? preview.status}`);
      }
      const previewData = await preview.json() as {
        success: boolean;
        data: { repository: string; file: string };
        proposedContent?: string;
        unifiedDiff?: string;
        regionResolutionIds?: string[];
      };

      return {
        resolutionId,
        repositoryRoot: res.repository,
        file: res.file,
        revision: res.revision,
        proposedContent: previewData.proposedContent ?? '',
        diff: previewData.unifiedDiff ?? '',
        score,
        regionResolutionIds: previewData.regionResolutionIds,
        collisions,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!silent) {
        vscode.window.showErrorMessage(`CI resolution error: ${msg}`);
      } else {
        this.outputChannel.appendLine(`⚠ CI resolution error for ${localFilePath}: ${msg}`);
      }
      return null;
    }
  }

  // Approve then apply a resolution through the server. The server applies the
  // combined replacement for the entire conflict region (every sibling
  // collision), so no collision is silently deleted.
  async approveAndApply(result: ResolutionResult): Promise<boolean> {
    try {
      const idsToApprove = result.regionResolutionIds && result.regionResolutionIds.length > 0
        ? Array.from(new Set([result.resolutionId, ...result.regionResolutionIds]))
        : [result.resolutionId];

      for (const id of idsToApprove) {
        const approve = await fetch(`http://127.0.0.1:${this.port}/api/resolutions/${encodeURIComponent(id)}/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            resolutionId: id,
            repositoryRoot: result.repositoryRoot,
            file: result.file,
            suggestionRevision: result.revision,
          }),
        });
        if (!approve.ok) {
          const err = await parseApiError(approve);
          if (err.code === 'ALREADY_APPLIED') {
            if (id === result.resolutionId) {
              vscode.window.showInformationMessage('CI: This conflict was already applied.');
              return true;
            }
            continue;
          }
          throw new Error(`Approve failed: ${err.message ?? approve.status}`);
        }
      }

      const apply = await fetch(`http://127.0.0.1:${this.port}/api/resolutions/${encodeURIComponent(result.resolutionId)}/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resolutionId: result.resolutionId,
          repositoryRoot: result.repositoryRoot,
          file: result.file,
          suggestionRevision: result.revision,
        }),
      });
      if (!apply.ok) {
        const err = await parseApiError(apply);
        if (err.code === 'ALREADY_APPLIED') {
          vscode.window.showInformationMessage('CI: This conflict was already applied.');
          return true;
        }
        throw new Error(`Apply failed: ${err.message ?? apply.status}`);
      }

      return true;
    } catch (err) {
      vscode.window.showErrorMessage(`CI apply error: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  async restart(): Promise<void> {
    await this.stopProcess();
    this.ready = false;
    await this.start();
  }

  private async stopProcess(): Promise<void> {
    const proc = this.process;
    this.process = null;
    this.ready = false;
    if (!proc || proc.exitCode !== null || proc.killed) {
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      proc.once('exit', done);
      proc.kill();
      setTimeout(() => {
        if (!settled) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // already exited
          }
          done();
        }
      }, 3000);
    });
  }

  findBinary(): string | null {
    const configured = getConfig().binaryPath;
    if (configured) {
      if (!vscode.workspace.isTrusted) {
        this.outputChannel.appendLine('⚠ Ignoring workspace commitmentIssues.binaryPath in untrusted workspace.');
      } else if (isExistingFile(configured)) {
        return configured;
      }
    }
    const localBinCandidates = [
      path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'ci.exe' : 'ci'),
      path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'commitment-issues.exe' : 'commitment-issues'),
    ];
    for (const name of ['ci', 'commitment-issues']) {
      try {
        const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
        const lines = cp.execFileSync(
          cmd,
          [name],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
        ).split(/\r?\n/);
        for (const line of lines) {
          const candidate = line.trim();
          if (candidate && isExistingFile(candidate)) {
            return candidate;
          }
        }
      } catch {
        // not found in PATH
      }
    }
    for (const candidate of localBinCandidates) {
      if (isExistingFile(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  isReady(): boolean {
    return this.ready;
  }

  getBaseURL(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  dispose(): void {
    if (this.process) {
      this.process.kill();
      this.process = null;
    }
    this.ready = false;
  }
}
