import * as vscode from 'vscode';
import { CIServer, ResolutionResult } from './server';

export type ConflictResolution = ResolutionResult;

export class ConflictProvider {
  constructor(private server: CIServer) {}

  async resolveFile(
    filePath: string,
    allowRefresh = true,
    opts?: { silent?: boolean }
  ): Promise<ConflictResolution | null> {
    return this.server.resolveFile(filePath, allowRefresh, opts);
  }

  static hasConflictMarkersInText(text: string): boolean {
    return text.includes('<<<<<<<') && text.includes('=======') && text.includes('>>>>>>>');
  }

  static hasConflictMarkers(document: vscode.TextDocument): boolean {
    return ConflictProvider.hasConflictMarkersInText(document.getText());
  }

  static getConflictFiles(documents: readonly vscode.TextDocument[]): vscode.TextDocument[] {
    return documents.filter(doc =>
      doc.uri.scheme === 'file' && this.hasConflictMarkers(doc)
    );
  }
}
