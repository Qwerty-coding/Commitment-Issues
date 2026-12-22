import { test, describe, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { installVscodeMock, resetMockState } from './vscode-mock';

installVscodeMock();

import { summarizeFileStatus } from '../src/conflictsView';

describe('summarizeFileStatus', () => {
  beforeEach(() => {
    resetMockState();
  });

  const baseAnalysis = {
    repository: '/repo',
    file: 'src/app.ts',
    collisionCount: 2,
    regionCount: 1,
  };

  test('marks applied when local status is applied or all server resolutions are applied', () => {
    assert.equal(summarizeFileStatus(baseAnalysis, [], 'applied').status, 'applied');
    assert.equal(
      summarizeFileStatus(baseAnalysis, [
        { id: 'r1', repository: '/repo', file: 'src/app.ts', status: 'applied' },
        { id: 'r2', repository: '/repo', file: 'src/app.ts', status: 'applied' },
      ]).status,
      'applied'
    );
  });

  test('marks ready when pending locally or proposed/previewed/approved on server', () => {
    assert.equal(summarizeFileStatus(baseAnalysis, [], 'pending').status, 'ready');
    assert.equal(
      summarizeFileStatus(baseAnalysis, [
        { id: 'r1', repository: '/repo', file: 'src/app.ts', status: 'previewed' },
      ]).status,
      'ready'
    );
  });

  test('marks failed when any active resolution failed', () => {
    assert.equal(
      summarizeFileStatus(baseAnalysis, [
        { id: 'r1', repository: '/repo', file: 'src/app.ts', status: 'failed' },
        { id: 'r2', repository: '/repo', file: 'src/app.ts', status: 'previewed' },
      ]).status,
      'failed'
    );
  });

  test('marks stale, manual_review, and unresolved accurately', () => {
    assert.equal(summarizeFileStatus(baseAnalysis, [], 'stale').status, 'stale');
    assert.equal(
      summarizeFileStatus(baseAnalysis, [
        { id: 'r1', repository: '/repo', file: 'src/app.ts', status: 'manual_review' },
      ]).status,
      'manual_review'
    );
    assert.equal(summarizeFileStatus(baseAnalysis, []).status, 'unresolved');
  });

  test('keeps identical relative paths from different repositories isolated', () => {
    const res = summarizeFileStatus(baseAnalysis, [
      { id: 'r1', repository: '/other-repo', file: 'src/app.ts', status: 'applied' },
    ]);
    assert.equal(res.status, 'unresolved');
  });
});
