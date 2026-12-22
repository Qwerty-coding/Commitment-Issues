import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { installVscodeMock, resetMockState, mockState, createMockUri, createMockExtensionContext, MockUri } from './vscode-mock';

installVscodeMock();

import type * as vscode from 'vscode';
import { registerMergeEditorProvider, showResolutionDiff, showProposedFile } from '../src/mergeEditor';

describe('mergeEditor', () => {
  let ctx: vscode.ExtensionContext;

  beforeEach(() => {
    resetMockState();
    ctx = createMockExtensionContext() as unknown as vscode.ExtensionContext;
    registerMergeEditorProvider(ctx);
  });

  afterEach(() => {
    for (const sub of ctx.subscriptions) {
      sub.dispose();
    }
  });

  test('registerMergeEditorProvider registers ci-proposed provider and showResolutionDiff opens vscode.diff', async () => {
    const docUri = createMockUri('/repo/src/app.ts') as unknown as vscode.Uri;
    await showResolutionDiff(docUri, 'const merged = true;\n', 91);

    const diffCall = mockState.executedCommands.find((c) => c.command === 'vscode.diff');
    assert.ok(diffCall, 'expected vscode.diff command to be executed');
    const proposedUri = diffCall.args[1] as MockUri;
    assert.equal(proposedUri.scheme, 'ci-proposed');
    assert.match(String(diffCall.args[2]), /score: 91\/100/);

    const provider = mockState.contentProviders.get('ci-proposed');
    assert.ok(provider, 'expected ci-proposed content provider');
    assert.equal(provider.provideTextDocumentContent(proposedUri), 'const merged = true;\n');
  });

  test('showProposedFile opens ci-proposed virtual document directly', async () => {
    const docUri = createMockUri('/repo/src/app.ts') as unknown as vscode.Uri;
    await showProposedFile(docUri, 'const clean = 42;\n', 95);

    assert.equal(mockState.shownUris.length, 1);
    const shownUri = mockState.shownUris[0];
    assert.equal(shownUri.scheme, 'ci-proposed');
    const provider = mockState.contentProviders.get('ci-proposed');
    assert.ok(provider);
    assert.equal(provider.provideTextDocumentContent(shownUri), 'const clean = 42;\n');
  });

  test('evicts oldest preview entry when exceeding 50 previews', async () => {
    for (let i = 0; i < 51; i++) {
      const uri = createMockUri(`/repo/file-${i}.ts`) as unknown as vscode.Uri;
      await showResolutionDiff(uri, `content-${i}`, 80);
    }

    const firstCall = mockState.executedCommands[0].args[1] as MockUri;
    const lastCall = mockState.executedCommands[50].args[1] as MockUri;
    const provider = mockState.contentProviders.get('ci-proposed');
    assert.ok(provider);
    assert.equal(provider.provideTextDocumentContent(firstCall), '');
    assert.equal(provider.provideTextDocumentContent(lastCall), 'content-50');
  });
});
