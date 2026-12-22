import { test, describe, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { installVscodeMock, resetMockState, mockState, MockStatusBarItem } from './vscode-mock';

installVscodeMock();

import { CIStatusBarItem } from '../src/statusBar';

function bgId(item: MockStatusBarItem): string | undefined {
  return (item.backgroundColor as { id?: string } | undefined)?.id;
}

describe('CIStatusBarItem', () => {
  beforeEach(() => {
    resetMockState();
  });

  test('showIdle configures idle text and command', () => {
    const bar = new CIStatusBarItem();
    bar.showIdle();
    const item = mockState.statusBarItems[0];
    assert.equal(item.text, '$(git-merge) CI');
    assert.equal(item.command, 'commitmentIssues.resolveConflict');
    assert.equal(item.backgroundColor, undefined);
    assert.equal(item.visible, true);
  });

  test('showConflictDetected sets warning background and filename tooltip', () => {
    const bar = new CIStatusBarItem();
    bar.showConflictDetected('/repo/main.go');
    const item = mockState.statusBarItems[0];
    assert.equal(item.text, '$(warning) CI: Conflict detected');
    assert.match(item.tooltip ?? '', /main\.go/);
    assert.equal(bgId(item), 'statusBarItem.warningBackground');
  });

  test('update renders score thresholds with check, warning, and error states', () => {
    const bar = new CIStatusBarItem();
    const item = mockState.statusBarItems[0];

    bar.update(92);
    assert.equal(item.text, '$(check) CI: Score 92');
    assert.equal(bgId(item), undefined);

    bar.update(65);
    assert.equal(item.text, '$(warning) CI: Score 65');
    assert.equal(bgId(item), 'statusBarItem.warningBackground');

    bar.update(40);
    assert.equal(item.text, '$(error) CI: Score 40');
    assert.equal(bgId(item), 'statusBarItem.errorBackground');
  });

  test('dispose cleans up underlying status bar item', () => {
    const bar = new CIStatusBarItem();
    bar.dispose();
    assert.equal(mockState.statusBarItems[0].disposed, true);
  });
});
