import { test, describe, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { installVscodeMock, resetMockState, createMockDoc } from './vscode-mock';

installVscodeMock();

import type * as vscode from 'vscode';
import { ConflictProvider } from '../src/conflictProvider';

describe('ConflictProvider', () => {
  beforeEach(() => {
    resetMockState();
  });

  test('hasConflictMarkersInText detects standard 3-way conflict markers', () => {
    const conflicted = 'before\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> feat\nafter';
    assert.equal(ConflictProvider.hasConflictMarkersInText(conflicted), true);
  });

  test('hasConflictMarkersInText returns false for clean files or partial markers', () => {
    assert.equal(ConflictProvider.hasConflictMarkersInText('const x = 1;'), false);
    assert.equal(ConflictProvider.hasConflictMarkersInText('<<<<<<< HEAD\nonly start'), false);
  });

  test('getConflictFiles filters only file-scheme documents with markers', () => {
    const docs = [
      createMockDoc('/repo/a.ts', '<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> b'),
      createMockDoc('/repo/b.ts', 'clean'),
      createMockDoc('/repo/c.ts', '<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> b', { scheme: 'ci-proposed' }),
    ] as unknown as vscode.TextDocument[];

    const matched = ConflictProvider.getConflictFiles(docs);
    assert.equal(matched.length, 1);
    assert.equal(matched[0].fileName, '/repo/a.ts');
  });
});
