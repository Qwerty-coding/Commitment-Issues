import * as path from 'path';
import * as vscode from 'vscode';
import { AnalyzedFileSummary, CIServer, ResolutionSummary } from './server';
import { ReviewPanelStatus } from './resolutionPanel';

export type ConflictFileStatus =
  | 'applied'
  | 'ready'
  | 'stale'
  | 'failed'
  | 'manual_review'
  | 'unresolved';

export interface FileStatusSummary {
  status: ConflictFileStatus;
  label: string;
  iconId: string;
}

function normKey(p: string): string {
  const posix = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

export function summarizeFileStatus(
  analysis: AnalyzedFileSummary,
  resolutions: ResolutionSummary[],
  localStatus?: ReviewPanelStatus
): FileStatusSummary {
  const fileRes = resolutions.filter((r) => {
    const sameFile = normKey(r.file) === normKey(analysis.file);
    if (!sameFile) {
      return false;
    }
    if (analysis.repository && r.repository) {
      return normKey(analysis.repository) === normKey(r.repository);
    }
    return true;
  });

  if (
    localStatus === 'applied' ||
    (fileRes.length > 0 && fileRes.every((r) => r.status === 'applied'))
  ) {
    return { status: 'applied', label: 'Applied', iconId: 'check' };
  }
  if (localStatus === 'pending') {
    return { status: 'ready', label: 'Ready to Review', iconId: 'eye' };
  }
  if (localStatus === 'stale') {
    return { status: 'stale', label: 'Stale', iconId: 'warning' };
  }

  const activeRes = fileRes.filter((r) => r.status !== 'reverted');
  if (activeRes.some((r) => r.status === 'failed' || r.status === 'validation_failed')) {
    return { status: 'failed', label: 'Failed', iconId: 'error' };
  }
  if (
    activeRes.some(
      (r) => r.status === 'proposed' || r.status === 'previewed' || r.status === 'approved'
    )
  ) {
    return { status: 'ready', label: 'Ready to Review', iconId: 'eye' };
  }
  if (activeRes.some((r) => r.status === 'stale')) {
    return { status: 'stale', label: 'Stale', iconId: 'warning' };
  }
  if (activeRes.some((r) => r.status === 'manual_review')) {
    return { status: 'manual_review', label: 'Needs Review', iconId: 'warning' };
  }
  return { status: 'unresolved', label: 'Unresolved', iconId: 'warning' };
}

export class ConflictTreeItem extends vscode.TreeItem {
  public readonly uri: vscode.Uri;

  constructor(
    public readonly repository: string,
    public readonly relFile: string,
    public readonly filePath: string,
    public readonly collisionCount: number,
    public readonly regionCount: number,
    public readonly fileStatus: ConflictFileStatus,
    statusLabel: string,
    iconId: string
  ) {
    super(path.basename(relFile), vscode.TreeItemCollapsibleState.None);
    this.uri = vscode.Uri.file(filePath);
    this.contextValue = 'conflictFile';
    const collisionText =
      collisionCount === 1 ? '1 collision' : `${collisionCount} collisions`;
    this.description = `${collisionText} · ${statusLabel}`;
    this.tooltip = `${relFile}\n${collisionText} · ${regionCount} region(s)\nStatus: ${statusLabel}`;
    this.iconPath = new vscode.ThemeIcon(iconId);
    this.command = {
      command: 'commitmentIssues.openConflictFile',
      title: 'Open Conflict',
      arguments: [this],
    };
  }
}

export class ConflictsViewProvider implements vscode.TreeDataProvider<ConflictTreeItem> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<
    ConflictTreeItem | undefined | void
  >();
  readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private items: ConflictTreeItem[] = [];

  constructor(
    private readonly server: CIServer,
    private readonly getLocalStatus: (filePath: string) => ReviewPanelStatus | undefined
  ) {}

  getTreeItem(element: ConflictTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): ConflictTreeItem[] {
    return this.items;
  }

  async refresh(): Promise<ConflictTreeItem[]> {
    if (!this.server.isReady()) {
      this.items = [];
      this.onDidChangeTreeDataEmitter.fire();
      return this.items;
    }

    const [analyses, resolutions] = await Promise.all([
      this.server.listAnalyses(),
      this.server.listResolutions(),
    ]);

    const sorted = [...analyses].sort((a, b) => a.file.localeCompare(b.file));
    this.items = sorted.map((analysis) => {
      const filePath = this.server.resolveLocalFilePath(analysis.repository, analysis.file);
      const summary = summarizeFileStatus(analysis, resolutions, this.getLocalStatus(filePath));
      return new ConflictTreeItem(
        analysis.repository,
        analysis.file,
        filePath,
        analysis.collisionCount,
        analysis.regionCount,
        summary.status,
        summary.label,
        summary.iconId
      );
    });

    this.onDidChangeTreeDataEmitter.fire();
    return this.items;
  }

  dispose(): void {
    this.onDidChangeTreeDataEmitter.dispose();
  }
}
