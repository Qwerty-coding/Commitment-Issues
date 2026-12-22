import Module = require('module');
import * as path from 'path';

export interface MockUri {
  scheme: string;
  fsPath: string;
  path: string;
  query: string;
  toString(): string;
}

export interface MockTextDocument {
  uri: MockUri;
  fileName: string;
  isDirty: boolean;
  getText(): string;
}

export interface MockStatusBarItem {
  text: string;
  tooltip: string | undefined;
  command: string | undefined;
  backgroundColor: unknown;
  visible: boolean;
  disposed: boolean;
  show(): void;
  dispose(): void;
}

export interface ExecutedCommand {
  command: string;
  args: unknown[];
}

export interface MessageCall {
  level: 'info' | 'warning' | 'error';
  message: string;
  options?: unknown;
  items: string[];
}

type CommandHandler = (...args: unknown[]) => unknown;
type OpenDocListener = (doc: MockTextDocument) => unknown;

export interface ContentProvider {
  provideTextDocumentContent(uri: MockUri): string;
}

export interface MockWebviewPanel {
  viewType: string;
  title: string;
  active: boolean;
  disposed: boolean;
  revealedCount: number;
  webview: {
    html: string;
    onDidReceiveMessage(listener: (msg: unknown) => unknown): { dispose(): void };
    simulateMessage(msg: unknown): Promise<void>;
  };
  onDidChangeViewState(listener: (e: { webviewPanel: MockWebviewPanel; active: boolean; visible: boolean }) => void): { dispose(): void };
  simulateViewState(active: boolean): void;
  reveal(): void;
  onDidDispose(listener: () => void): { dispose(): void };
  dispose(): void;
}

export const mockState = {
  configValues: {} as Record<string, unknown>,
  isTrusted: true,
  workspaceFolders: [] as Array<{ uri: MockUri }>,
  textDocuments: [] as MockTextDocument[],
  activeTextEditor: undefined as { document: MockTextDocument } | undefined,
  commands: new Map<string, CommandHandler>(),
  executedCommands: [] as ExecutedCommand[],
  messages: [] as MessageCall[],
  nextMessageChoice: undefined as string | undefined,
  messageResponder: undefined as ((call: MessageCall) => string | undefined) | undefined,
  inputBoxResponses: [] as Array<string | undefined>,
  openExternalUris: [] as string[],
  statusBarItems: [] as MockStatusBarItem[],
  outputLines: [] as string[],
  contentProviders: new Map<string, ContentProvider>(),
  openDocListeners: [] as OpenDocListener[],
  shownDocs: [] as MockTextDocument[],
  shownUris: [] as MockUri[],
  webviewPanels: [] as MockWebviewPanel[],
  treeDataProviders: new Map<string, unknown>(),
};

export function createMockUri(fsPath: string, scheme = 'file', query = ''): MockUri {
  const norm = fsPath.replace(/\\/g, '/');
  return {
    scheme,
    fsPath,
    path: norm,
    query,
    toString(): string {
      return `${scheme}://${norm}${query ? `?${query}` : ''}`;
    },
  };
}

export function createMockDoc(fsPath: string, content: string, opts?: { scheme?: string; isDirty?: boolean }): MockTextDocument {
  const uri = createMockUri(fsPath, opts?.scheme ?? 'file');
  return {
    uri,
    fileName: fsPath,
    isDirty: opts?.isDirty ?? false,
    getText: () => content,
  };
}

export function resetMockState(): void {
  mockState.configValues = {
    binaryPath: '',
    provider: 'ollama',
    model: '',
    minVerificationScore: 80,
    autoApplyAboveThreshold: false,
    serverPort: 8081,
    autoDetectConflicts: true,
  };
  mockState.isTrusted = true;
  mockState.workspaceFolders = [];
  mockState.textDocuments = [];
  mockState.activeTextEditor = undefined;
  mockState.commands.clear();
  mockState.executedCommands = [];
  mockState.messages = [];
  mockState.nextMessageChoice = undefined;
  mockState.messageResponder = undefined;
  mockState.inputBoxResponses = [];
  mockState.openExternalUris = [];
  mockState.statusBarItems = [];
  mockState.outputLines = [];
  mockState.contentProviders.clear();
  mockState.openDocListeners = [];
  mockState.shownDocs = [];
  mockState.shownUris = [];
  mockState.webviewPanels = [];
  mockState.treeDataProviders.clear();
}

function recordMessage(level: 'info' | 'warning' | 'error', message: string, args: unknown[]): Promise<string | undefined> {
  let options: unknown;
  let items: string[] = [];
  if (args.length > 0 && typeof args[0] === 'object' && args[0] !== null) {
    options = args[0];
    items = args.slice(1).map(String);
  } else {
    items = args.map(String);
  }
  const call: MessageCall = { level, message, options, items };
  mockState.messages.push(call);
  if (mockState.messageResponder) {
    return Promise.resolve(mockState.messageResponder(call));
  }
  return Promise.resolve(mockState.nextMessageChoice);
}

class MockEventEmitter<T> {
  private listeners: Array<(e: T) => void> = [];
  event = (listener: (e: T) => void) => {
    this.listeners.push(listener);
    return { dispose: () => undefined };
  };
  fire(data: T): void {
    for (const l of this.listeners) {
      l(data);
    }
  }
  dispose(): void {
    this.listeners = [];
  }
}

class MockThemeColor {
  constructor(public readonly id: string) {}
}

class MockThemeIcon {
  constructor(public readonly id: string) {}
}

class MockTreeItem {
  public description?: string;
  public tooltip?: string;
  public iconPath?: unknown;
  public command?: unknown;
  public contextValue?: string;
  constructor(public readonly label: string, public readonly collapsibleState?: number) {}
}

const vscodeMock = {
  StatusBarAlignment: { Left: 1, Right: 2 },
  ProgressLocation: { Notification: 15 },
  ViewColumn: { Active: -1, Beside: -2, One: 1 },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  ThemeColor: MockThemeColor,
  ThemeIcon: MockThemeIcon,
  TreeItem: MockTreeItem,
  EventEmitter: MockEventEmitter,
  Uri: {
    file(p: string): MockUri {
      return createMockUri(p, 'file');
    },
    parse(raw: string): MockUri {
      return createMockUri(raw, 'http');
    },
    from(components: { scheme: string; path: string; query?: string }): MockUri {
      return createMockUri(components.path, components.scheme, components.query ?? '');
    },
  },
  workspace: {
    get isTrusted(): boolean {
      return mockState.isTrusted;
    },
    get workspaceFolders(): Array<{ uri: MockUri }> {
      return mockState.workspaceFolders;
    },
    get textDocuments(): MockTextDocument[] {
      return mockState.textDocuments;
    },
    getWorkspaceFolder(uri: MockUri): { uri: MockUri } | undefined {
      const target = path.resolve(uri.fsPath).toLowerCase();
      return mockState.workspaceFolders.find((f) => {
        const root = path.resolve(f.uri.fsPath).toLowerCase();
        return target === root || target.startsWith(root + path.sep);
      });
    },
    getConfiguration(): { get<T>(key: string, defaultValue: T): T } {
      return {
        get<T>(key: string, defaultValue: T): T {
          if (Object.prototype.hasOwnProperty.call(mockState.configValues, key)) {
            return mockState.configValues[key] as T;
          }
          return defaultValue;
        },
      };
    },
    registerTextDocumentContentProvider(scheme: string, provider: ContentProvider) {
      mockState.contentProviders.set(scheme, provider);
      return { dispose: () => mockState.contentProviders.delete(scheme) };
    },
    onDidOpenTextDocument(listener: OpenDocListener) {
      mockState.openDocListeners.push(listener);
      return { dispose: () => undefined };
    },
    openTextDocument(uri: MockUri): Promise<MockTextDocument> {
      const existing = mockState.textDocuments.find((d) => d.uri.toString() === uri.toString());
      if (existing) {
        return Promise.resolve(existing);
      }
      return Promise.resolve(createMockDoc(uri.fsPath, ''));
    },
  },
  window: {
    get activeTextEditor() {
      return mockState.activeTextEditor;
    },
    createOutputChannel() {
      return {
        append(text: string) {
          mockState.outputLines.push(text);
        },
        appendLine(line: string) {
          mockState.outputLines.push(line);
        },
        dispose: () => undefined,
      };
    },
    createStatusBarItem(): MockStatusBarItem {
      const item: MockStatusBarItem = {
        text: '',
        tooltip: undefined,
        command: undefined,
        backgroundColor: undefined,
        visible: false,
        disposed: false,
        show() {
          this.visible = true;
        },
        dispose() {
          this.disposed = true;
        },
      };
      mockState.statusBarItems.push(item);
      return item;
    },
    showInformationMessage(message: string, ...args: unknown[]) {
      return recordMessage('info', message, args);
    },
    showWarningMessage(message: string, ...args: unknown[]) {
      return recordMessage('warning', message, args);
    },
    showErrorMessage(message: string, ...args: unknown[]) {
      return recordMessage('error', message, args);
    },
    showInputBox(): Promise<string | undefined> {
      return Promise.resolve(mockState.inputBoxResponses.shift());
    },
    withProgress<T>(
      _opts: unknown,
      task: (
        progress: { report(value: { message?: string; increment?: number }): void },
        token: { isCancellationRequested: boolean }
      ) => Promise<T>
    ): Promise<T> {
      return task({ report: () => undefined }, { isCancellationRequested: false });
    },
    registerTreeDataProvider(viewId: string, provider: unknown) {
      mockState.treeDataProviders.set(viewId, provider);
      return { dispose: () => mockState.treeDataProviders.delete(viewId) };
    },
    showTextDocument(docOrUri: MockTextDocument | MockUri): Promise<MockTextDocument> {
      if ('uri' in docOrUri) {
        mockState.shownDocs.push(docOrUri);
        mockState.activeTextEditor = { document: docOrUri };
        return Promise.resolve(docOrUri);
      }
      mockState.shownUris.push(docOrUri);
      const doc = createMockDoc(docOrUri.fsPath, '', { scheme: docOrUri.scheme });
      mockState.activeTextEditor = { document: doc };
      return Promise.resolve(doc);
    },
    createWebviewPanel(viewType: string, title: string): MockWebviewPanel {
      const msgListeners: Array<(msg: unknown) => unknown> = [];
      const viewStateListeners: Array<(e: { webviewPanel: MockWebviewPanel; active: boolean; visible: boolean }) => void> = [];
      const disposeListeners: Array<() => void> = [];
      const panel: MockWebviewPanel = {
        viewType,
        title,
        active: true,
        disposed: false,
        revealedCount: 0,
        webview: {
          html: '',
          onDidReceiveMessage(listener: (msg: unknown) => unknown) {
            msgListeners.push(listener);
            return { dispose: () => undefined };
          },
          async simulateMessage(msg: unknown) {
            for (const l of msgListeners) {
              await l(msg);
            }
          },
        },
        onDidChangeViewState(listener: (e: { webviewPanel: MockWebviewPanel; active: boolean; visible: boolean }) => void) {
          viewStateListeners.push(listener);
          return { dispose: () => undefined };
        },
        simulateViewState(active: boolean) {
          this.active = active;
          for (const l of viewStateListeners) {
            l({ webviewPanel: panel, active, visible: true });
          }
        },
        reveal() {
          this.revealedCount++;
        },
        onDidDispose(listener: () => void) {
          disposeListeners.push(listener);
          return { dispose: () => undefined };
        },
        dispose() {
          if (!this.disposed) {
            this.disposed = true;
            for (const l of disposeListeners) {
              l();
            }
          }
        },
      };
      mockState.webviewPanels.push(panel);
      return panel;
    },
  },
  commands: {
    registerCommand(command: string, callback: CommandHandler) {
      mockState.commands.set(command, callback);
      return { dispose: () => mockState.commands.delete(command) };
    },
    executeCommand(command: string, ...args: unknown[]): Promise<unknown> {
      mockState.executedCommands.push({ command, args });
      const registered = mockState.commands.get(command);
      if (registered) {
        return Promise.resolve(registered(...args));
      }
      return Promise.resolve(undefined);
    },
  },
  env: {
    openExternal(uri: MockUri): Promise<boolean> {
      mockState.openExternalUris.push(uri.toString());
      return Promise.resolve(true);
    },
  },
};

type LoadFn = (request: string, parent: unknown, isMain: boolean) => unknown;
const mod = Module as unknown as { _load: LoadFn };
const originalLoad = mod._load;
let installed = false;

export function installVscodeMock(): void {
  if (installed) {
    return;
  }
  installed = true;
  mod._load = function (request: string, parent: unknown, isMain: boolean): unknown {
    if (request === 'vscode') {
      return vscodeMock;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
}

export function createMockExtensionContext() {
  return {
    subscriptions: [] as Array<{ dispose(): void }>,
  };
}
