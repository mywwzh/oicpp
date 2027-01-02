// 全局声明：主进程/渲染层/preload 通过 contextBridge 或 AMD loader 注入的全局。

// 部分旧代码在 window.dialogManager 之外还会访问裸全局 dialogManager（typeof 判断保护）。
declare const dialogManager: unknown;

declare function logInfo(...args: unknown[]): void;
declare function logWarn(...args: unknown[]): void;
declare function logError(...args: unknown[]): void;
declare function logwarn(...args: unknown[]): void;
declare function logerror(...args: unknown[]): void;

// Monaco 全局（AMD loader 注入）的类型见 src/types/monaco-umd.d.ts
// 渲染层 manager 单例：类在各文件顶层声明，本身就是全局，无需 ambient declare
// 主进程 require 由 @types/node 全局声明接管（electron 的 /// <reference types="node" /> 引入）
// 注：删掉此行会让 @types/node 合并进 Window.require 的 Require 形状激活（cache/extensions/main/resolve 必填），
// 渲染层自定义 require loader（只认 'electron'）无法满足 → TS2322。精确类型化待 .ts 阶段（require → import）。

interface HTMLDivElement {
  __variableData?: OicppVarData;
  __oicppFile?: unknown;

}

interface OicppVarData {
  name?: string;
  type?: string;
  value?: string;
  expression?: string;
  displayExpression?: string;
  backendName?: string;
  varObjectName?: string;
  chunkSize?: number;
  elementCount?: number;
  numchild?: string | number;
  canExpand?: boolean;
  isPlaceholder?: boolean;
  isArray?: boolean;
  isContainer?: boolean;
  nextIndex?: number;
  children?: OicppVarData[];

}

interface HTMLElement {
  __oicppFile?: unknown;
  __oicppFileTreeEventsBound?: boolean;
  __oicppDragAndDropBound?: boolean;
  __oicppResizeBound?: boolean;
  hasGlobalWheelZoomListener?: boolean;
  hasWheelZoomListener?: boolean;
  _wheelZoomHooked?: boolean;
  _input?: HTMLInputElement;
  _list?: HTMLDivElement;
  __hideTimer?: NodeJS.Timeout;
  _editorDnDBound?: boolean;
  _tabBarEventsBound?: boolean;
  _horizontalWheelHandlerBound?: boolean;
  _dragHandlersBound?: boolean;
  _bound?: boolean;
  _tabEventsBound?: boolean;
  _pdfDnDBound?: boolean;
  _dragListenersBound?: boolean;
  _terminalKeyShielded?: boolean;
  placeholder?: string;
  max?: string;
  setRangeText?: (t: string, s: number, e: number, m: string) => void;
  selectionStart?: number | null;
  selectionEnd?: number | null;
}

// 滚轮缩放去重标记（monaco-editor-manager 的 wheel handler 会在多个节点间复用同一事件）
interface WheelEvent {
  __oicppZoomHandled?: boolean;
}



// src/utils/keybindings.ts 的双环境全局（同 clangFormatOptions 的挂法）。
// 默认组合键表、平台判定、可改键 schema 的单一来源，形状改动必须同时改那个文件。
type OicppPlatform = 'mac' | 'windows' | 'linux' | 'other';

interface OicppKeybindingDef {
  key: string;
  /** null = 这一条不在设置页出现（不可改键）。 */
  labelKey: string | null;
  combo: string;
  macCombo?: string;
}

interface OicppKeybindingsApi {
  DEFS: OicppKeybindingDef[];
  /** 不可改键动作的固定 accelerator，主进程菜单模板与自绘菜单共用（缺 id 返回空串）。 */
  MENU_ACCELERATORS: Record<string, string>;
  /** 不在菜单里、也不可改键的内置绑定（quickOpen 等），文案要显示它就走这里取。 */
  BUILTIN_ACCELERATORS: Record<string, string>;
  builtinAccelerator(actionId: string): string;
  currentPlatform(): OicppPlatform;
  /** 比较用：把两种写法（CmdOrCtrl+ 与 Ctrl+）归到同一个串。 */
  canonicalCombo(combo: string): string;
  defaultKeybindings(platform?: OicppPlatform): Record<string, string>;
  editableKeybindingKeys(): string[];
  /** 撞车的键位：用户可改键之间、以及与不可改的固定键之间。 */
  findComboConflicts(effective: Record<string, string>): Array<{ combo: string; keys: string[] }>;
  /** accelerator 写法（Ctrl+ / CmdOrCtrl+）→ 按平台的显示文本；mac 走 Apple 顺序 ⌃⌥⇧⌘。 */
  formatShortcutLabel(combo: string, platform?: OicppPlatform): string;
  /** "keybinding:compileAndRun" / "accel:save-file" / "builtin:quickOpen" → 按平台显示文本。 */
  formattedComboFor(source: string, platform?: OicppPlatform): string;
  /** 屏幕上的写法（含 mac 符号串）→ 存储的规范写法；解析不出来返回空串，由调用方回落默认值。 */
  parseCombo(display: string): string;
  isMacPlatform(platform?: OicppPlatform): boolean;
  keybindingSchema(): Array<{ key: string; labelKey: string }>;
  menuAccelerator(actionId: string): string;
  /** 同上但不格式化，返回存储的规范写法。 */
  rawComboFor(source: string): string;
  rawPlatform(): string;
  resolvePlatform(raw: unknown): OicppPlatform;
  setPlatformOverride(platform: OicppPlatform | null): void;
  /** 宿主注入「用户改过的键怎么取」，本模块因此不认得 settings 的形状也不反向依赖 app 实例。 */
  setUserComboSource(resolver: ((key: string) => string) | null): void;
}

interface Window {
  oicppKeybindings?: OicppKeybindingsApi;
  logInfo: (...args: unknown[]) => void;
  logWarn: (...args: unknown[]) => void;
  logError: (...args: unknown[]) => void;
  logwarn: (...args: unknown[]) => void;
  logerror: (...args: unknown[]) => void;
  monaco: MonacoEnv;
  require: NodeRequire & { __electronHelper?: boolean };
  i18n: {
    t: (key: string, params?: Record<string, unknown>) => string;
    init: () => Promise<void>;
    onChange: (callback: (lang: string) => void) => () => void;
    getCurrentLanguage: () => string;
    _applyToDOM: () => void;
    enableAutoTranslate: () => void;
    setLanguage: (langCode: string) => Promise<void>;
    getAvailableLanguages: () => Promise<Array<{ code: string; name: string; nameEn: string }>>;
  };
  electronIPC: {
    send: (channel: string, ...args: unknown[]) => void;
    invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
    on: (channel: string, listener: (...args: never[]) => void) => () => void;
    once: (channel: string, listener: (...args: never[]) => void) => void;
    removeListener: (channel: string, listener: (...args: never[]) => void) => void;
    removeAllListeners: (channel: string) => void;
    ipcRenderer: {
      send: (channel: string, ...args: unknown[]) => void;
      invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
      on: (channel: string, listener: (...args: never[]) => void) => void;
      once: (channel: string, listener: (...args: never[]) => void) => void;
      removeListener: (channel: string, listener: (...args: never[]) => void) => void;
      removeAllListeners: (channel: string) => void;
    };
  };
  electron: {
    ipcRenderer: {
      send: (channel: string, ...args: unknown[]) => void;
      invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
      on: (channel: string, listener: (...args: never[]) => void) => void;
      once: (channel: string, listener: (...args: never[]) => void) => void;
      removeListener: (channel: string, listener: (...args: never[]) => void) => void;
      removeAllListeners: (channel: string) => void;
    };
    shell: import('electron').Shell;
  };
  markdownAPI: { render: (text: string, filePath?: string) => string };
  turndownAPI: { toMarkdown: (html: string) => string };
  getElectronModule: () => ({
    ipcRenderer: {
      send: (channel: string, ...args: unknown[]) => void;
      invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
      on: (channel: string, listener: (...args: never[]) => void) => void;
      once: (channel: string, listener: (...args: never[]) => void) => void;
      removeListener: (channel: string, listener: (...args: never[]) => void) => void;
      removeAllListeners: (channel: string) => void;
    };
    shell: import('electron').Shell;
  });
  __electronRequireAvailable: boolean;
  process: {
    versions: Record<string, string>;
    platform: NodeJS.Platform;
    env: { NODE_ENV: string; CI: boolean };
  };
  // 渲染层各 manager 单例（window.X = ... 在各自文件里赋值；类经文件尾 guarded module.exports 可被 typeof import 引用）
  tabManager: TabManager;
  titlebarManager: InstanceType<typeof import('../renderer/js/titlebar').default>;
  sidebarManager: SidebarManager;
  sampleTester: SampleTester;
  dialogManager: InstanceType<typeof import('../renderer/js/dialog').default> & { showConfirm?: (message: string) => Promise<boolean> };
  browserManager: BrowserManager;
  codeComparer: CodeComparer;
  cloudSyncPanel: CloudSyncPanel;
  editorManager: MonacoEditorManager;
  monacoEditorManager: MonacoEditorManager;
  fontDetector: {
    validateFont: (font: string) => string;
    getAllAvailableFonts: () => Promise<string[]>;
    getAllAvailableFontsSync: () => string[];
  };
  compilerManager: CompilerManager;
  oicppApp: OICPPApp;
  OICPPApp: typeof OICPPApp;
  MonacoEditorManager: typeof MonacoEditorManager;
  CompilerManager: typeof CompilerManager;
  IntegratedTerminalPanel: new (options: { getApp?: () => unknown }) => IntegratedTerminalPanelInstance;
  // 从未赋值，仅死守卫读（window.sidebar / window.fileExplorer / window.app.* 无赋值位点）
  sidebar?: SidebarManager;
  fileExplorer?: unknown;
  app?: {
    editorManager?: MonacoEditorManager;
    fileExplorer?: unknown;
    isDebugging?: boolean;
    startDebug?: () => void;
  };
  uiIcons: { svg: (name: string) => string; hydrate: (root?: HTMLElement | null) => void };
  folderPicker: { show: (opts?: { startPath?: string }) => Promise<string | null> };
  quickOpen: { open: () => void; close: () => void; ensureIndex: () => Promise<boolean> };
  clangFormatOptions: {
    OPTION_DEFS: Record<string, { type: string; values?: string[]; default: unknown }>;
    PRESET_STYLES: Set<string>;
    getDefaultClangFormatStyle: () => Record<string, unknown>;
    normalizeClangFormatStyle: (raw: unknown) => Record<string, unknown>;
    serializeClangFormatStyle: (style: unknown) => string;
    parseClangFormatText: (text: string) => Record<string, unknown>;
    generateClangFormatText: (style: unknown) => string;
  };
  applySettings: (settings: Record<string, unknown>) => void;
  updateSettings: (newSettings: Record<string, unknown>) => Promise<boolean>;
  getCurrentSettings: () => Promise<Record<string, unknown>>;
  checkSidebarResize: () => unknown;
  initializeApp: () => Promise<void>;
  debugUIInitialized: boolean;
  debugIPCInitialized: boolean;
  __oicppDiscardClose: boolean;
  FitAddon: { FitAddon: typeof import('xterm-addon-fit').FitAddon };
  Unicode11Addon: { Unicode11Addon: new () => { activate: (terminal: unknown) => void; dispose: () => void } };
  webkitRequestAnimationFrame?: (callback: FrameRequestCallback) => number;
  mozRequestAnimationFrame?: (callback: FrameRequestCallback) => number;
  queryLocalFonts: (options?: unknown) => Promise<Array<{ family: string; fullName: string; postscriptName: string; style: string }>>;
  debugUI?: unknown;
  TitlebarManager: typeof import('../renderer/js/titlebar').default;
  SidebarManager: typeof SidebarManager;
  CloudSyncPanel: typeof CloudSyncPanel;
  CodeComparer: typeof CodeComparer;
  DebugPanel: typeof DebugPanel;
  FileExplorer: typeof FileExplorer;
  Terminal: typeof import('xterm').Terminal;
  SampleTester: typeof SampleTester;
  cppFormatter?: { format: (code: string) => string };
  __: (key: string, params?: Record<string, unknown>) => string;
  PDFViewerApplication?: { eventBus: { dispatch: (name: string, params?: unknown) => void } };

}

interface Element {
  value?: string;
  checked?: boolean;
  style?: CSSStyleDeclaration;
  dataset: { [key: string]: string };
  type?: string;
  selectedIndex?: number;
  disabled?: boolean;
  children?: HTMLCollection;
  src?: string;
  options?: unknown;
  textContent: string | null;
  title?: string;
  href?: string;
  files?: FileList | null;
  placeholder?: string;
  offsetHeight?: number;
  isContentEditable?: boolean;
  __variableData?: OicppVarData;

}

interface HTMLElement {
  value?: string;
  checked?: boolean;
  style: CSSStyleDeclaration;
  type?: string;
  selectedIndex?: number;
  disabled?: boolean;
  options?: unknown;
  textContent: string | null;

}

interface EventTarget {
  value?: string;
  checked?: boolean;
  closest<E extends Element = Element>(selectors: string): E | null;
  classList?: DOMTokenList;
  querySelector<E extends Element = Element>(selectors: string): E | null;
  querySelectorAll<E extends Element = Element>(selectors: string): NodeListOf<E>;
  tagName?: string;
  id?: string;
  className?: string;
  getAttribute?: (name: string) => string | null;
  isContentEditable?: boolean;

}

// Node.js 错误对象的扩展属性（code / path / errno / syscall 等）
interface Error {
  code?: string | number;
  errno?: number | string;
  path?: string;
  syscall?: string;
  address?: string;
  port?: number;
}

interface IntegratedTerminalPanelInstance {
    init: () => Promise<void>;
    applyTerminalFontSettings: () => void;
    applyThemeSettings: () => void;
    open: (options: { createIfNone: boolean; forceCreate: boolean }) => Promise<string | null>;
    runExecutableInNewTerminal: (executablePath: string, options: unknown) => unknown;
    setInputBridge: (terminalId: string, callback: (data: unknown) => void, options?: { echo?: boolean }) => boolean;
    setRemoteOutputMuted: (terminalId: string, muted: boolean) => void;
    activateTerminal: (id: string) => void;
    focusTerminal: (id: string) => void;
    clearInputBridge: (id: string) => void;
    writeTerminalOutput: (id: string, text: string) => void;
    activeId: string | null;
}
