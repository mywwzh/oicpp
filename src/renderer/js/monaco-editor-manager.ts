if (!self.MonacoEnvironment) {
    const basePath = '../../node_modules/monaco-editor/min/vs';
    self.MonacoEnvironment = {
        // 语言 worker 的入口文件是 AMD 模块，直接作为 getWorkerUrl 返回会缺少
        // AMD loader 而报 "define is not defined"。workerMain.js 会在 worker 内
        // 自行加载 loader 并按消息加载对应模块，因此统一返回 workerMain.js。
        getWorkerUrl: function (_moduleId: string, _label: string) {
            return `${basePath}/base/worker/workerMain.js`;
        }
    };
}

type SymbolInfo =
    | { kind: 'url'; url: string; range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; lineText: string }
    | { kind: 'include'; path: string; isAngle: boolean; range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; lineText: string }
    | { kind: 'symbol'; word: string; range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; lineText: string }
    | null;

interface MonacoMouseTargetLike {
    type?: unknown;
    position?: { lineNumber: number; column: number } | null;
    element?: { className?: unknown } | null;
    [key: string]: unknown;
}

interface MonacoMouseEventLike {
    event?: {
        ctrlKey?: boolean;
        metaKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
        leftButton?: boolean;
        button?: number;
        preventDefault(): void;
        stopPropagation(): void;
    } | null;
    target?: MonacoMouseTargetLike | null;
    [key: string]: unknown;
}

interface MonacoContentChangeEventLike {
    isFlush?: boolean;
    changes?: Array<{ text?: string; range?: { endLineNumber?: number; startLineNumber?: number } }>;
    [key: string]: unknown;
}

interface MonacoSelectionLike {
    isEmpty?: () => boolean;
    getStartPosition?: () => { lineNumber: number; column: number };
    endLineNumber?: number;
    endColumn?: number;
    [key: string]: unknown;
}

interface EditorLike {
    setValue(value: string): void;
    getValue(): string;
    filePath?: string | null;
    fileName?: string | null;
    getFilePath?: () => string | null;
    getModel(): MonacoITextModel | null;
    layout?(): void;
    focus?(): void;
    dispose(): void;
    updateOptions?(opts: unknown): void;
    getOptions(): { get: (key: unknown) => unknown; [key: string]: unknown };
    getPosition(): { lineNumber: number; column: number };
    setPosition?(position: { lineNumber: number; column: number }): void;
    getSelection(): MonacoSelectionLike | null;
    executeEdits(source: string, edits: unknown[], endOfLine?: unknown): unknown;
    deltaDecorations?(oldDecorations: unknown[], newDecorations: unknown[]): unknown[];
    clearExecHighlight?(): void;
    __preprocessorColorListener?: { dispose?: () => void } | null;
    __preprocessorLineDecorations?: unknown[];
    __unifiedPreprocessorEnabled?: boolean;
    __unifiedPreprocessorColor?: string;
    __bpInited?: boolean;
    __breakpointDecos?: unknown[];
    __execDeco?: unknown;
    trigger?(source: string, action: string, payload?: unknown): unknown;
    onDidFocusEditorWidget?(listener: () => void): unknown;
    onMouseDown?(handler: (e: MonacoMouseEventLike) => void): unknown;
    onMouseMove?(handler: (e: MonacoMouseEventLike) => void): unknown;
    onMouseLeave?(listener: () => void): void;
    onDidBlurEditorWidget?(listener: () => void): void;
    onKeyUp?(handler: (e: KeyboardEvent) => void): unknown;
    onDidDispose?(listener: () => void): void;
    onDidType?(listener: (text: string) => void): void;
    onDidChangeModelContent?(listener: (event: MonacoContentChangeEventLike) => void): void;
    onDidChangeCursorSelection?(listener: () => void): void;
    revealPositionInCenter?(position: unknown, scrollType?: unknown): void;
    revealPosition?(position: unknown): void;
    getModifiedEditor?(): MonacoIStandaloneCodeEditor;
    getDomNode?(): HTMLElement | null;
    getOverflowWidgetsDomNode?(): HTMLElement | null;
    createContextKey?(key: string, value: unknown): unknown;
    addCommand?(keybinding: unknown, handler: unknown, context?: unknown): unknown;
    [key: string]: unknown;
}

interface LspModel {
    getLanguageId?: () => string;
    getValue: () => string;
    getVersionId?: () => number;
    isDisposed?: () => boolean;
    getWordUntilPosition: (position: { lineNumber: number; column: number }) => { word: string; startColumn: number; endColumn: number };
    getLineCount?: () => number;
    getValueLength?: () => number;
    uri?: { toString?: () => string } | null;
    onDidChangeContent?: (listener: () => void) => unknown;
    onWillDispose?: (listener: () => void) => unknown;
    __oicppFilePath?: string | null;
    __oicppLspUri?: string;
    __oicppVirtualName?: string;
    __oicppLocalCompletionCache?: { versionId: number | undefined; candidates: { label: string; count: number }[] };
    [key: string]: unknown;
}

// 补全项的本地结构化类型（避免在类型位置使用全局 monaco 命名空间，且不使用 any）
interface CompletionItemLike {
    label: string;
    kind: unknown;
    insertText: string;
    range: unknown;
    detail?: string | undefined; // exactOptionalPropertyTypes: 调用处显式写入 undefined
    sortText: string;
    filterText: unknown;
    documentation?: unknown;
    additionalTextEdits?: unknown[];
    insertTextFormat?: unknown;
    insertTextRules?: unknown;
}

// LSP 范围的本地结构化类型（toRange 的参数类型，避免 any）
type LSPRange = { start: { line: number; character: number }; end: { line: number; character: number } };

// 目录条目的本地结构化类型（避免 any）
interface DirEntry {
    name: string;
    path: string;
    type: string;
}

class MonacoEditorManager {
    currentEditor: EditorLike | null;
    editors: Map<string, EditorLike>;
    isInitialized: boolean;
    currentFilePath: string | null;
    currentFileName: string | null;
    tabIdToFilePath: Map<string, string>;
    groupContainers: Map<string, HTMLElement>;
    tabIdToGroupId: Map<string, string>;
    groupActiveTab: Map<string, string | null>;
    tabIdToContainer: Map<string, HTMLElement>;
    diffEditors: Map<string, EditorLike>;
    markerOwner: unknown;
    lspMarkerOwner: unknown;
    _compilerErrorDecorations: Map<EditorLike, unknown[]>;
    breakpoints: Map<string, { file: string; line: number }>;
    _execHighlights: Map<string, EditorLike>;
    completionProviders: Map<string, EditorLike>;
    _globalKeysRegistered: boolean;
    userSnippets: { keyword?: unknown; content?: unknown; description?: unknown }[];
    defaultKeybindings: Record<string, string>;
    keybindings: Record<string, string>;
    _keybindingParseCache: Map<string, unknown>;
    _headerCache: { root: string; files: { name: string; path: string }[] } | null;
    _includePathCache: Map<string, string | null>;
    _compilerIncludeDirsCache: { compilerPath: string | null; dirs: string[] };
    _compilerIncludeDirsPromise: Promise<string[]> | null;
    _includeCacheToken: number | null;
    _includeRootsCache: Map<string, EditorLike>;
    _fileIncludeCache: Map<string, { token: number | null; includes: { path: string; isAngle: boolean }[] }>;
    lineHeightSetting: number;
    syntaxColorsByTheme: Record<string, Record<string, string>>;
    syntaxStyles: Record<string, string>;
    unifiedPreprocessorColor: string | boolean;
    formatterIndentStyle: string;
    clangFormatStyle: Record<string, unknown>;
    _lspSemanticProviders: unknown[];
    _lspDocuments: Map<object, { uri: string; version: number; languageId: string }>;
    _lspChangeTimers: Map<string | LspModel, NodeJS.Timeout>;
    _lspChangeInFlight: Set<string | LspModel>;
    _lspChangePending: Set<string | LspModel>;
    _lspReadyPromise: Promise<unknown> | null;
    _lspCompletionEnabled: boolean;
    _syntaxCheckEnabled: boolean;
    _lspCompilerPath: string | null;
    _lspProviders: Map<string, EditorLike>;
    _lspProvidersReady: boolean;
    _lspGuardedModels: WeakSet<object>;
    _lspGuardDetails: WeakMap<object, unknown>;
    lspClient: Window['lspClient'] | null;
    _onMonacoContextMenuPasteCapture: ((e: Event | null) => void) | null;
    _pendingFontSizeSave: NodeJS.Timeout | null;
    _typeKeywordRegex: RegExp | null;
    _preprocessorKeywordSet: Set<string> | null;
    _controlKeywordSet: Set<string> | null;
    _themesDefined: boolean;
    debugBreakpointsByFile: Map<string, Set<number>>;
    constructor() {
        this.currentEditor = null;
        this.debugBreakpointsByFile = new Map();
        this.editors = new Map();
        this.isInitialized = false;
        this.currentFilePath = null;
        this.currentFileName = null;
        this.tabIdToFilePath = new Map();
        this.groupContainers = new Map();
        this.tabIdToGroupId = new Map();
        this.groupActiveTab = new Map();
        this.tabIdToContainer = new Map();
        this.diffEditors = new Map();
        this.markerOwner = 'oicpp-compiler';
        this.lspMarkerOwner = 'oicpp-lsp';
        this._compilerErrorDecorations = new Map();
        this.breakpoints = new Map();
        this._execHighlights = new Map();
        this.completionProviders = new Map();
        this._globalKeysRegistered = false;
        this.userSnippets = [];
        this.defaultKeybindings = this.getDefaultKeybindings();
        this.keybindings = { ...this.defaultKeybindings };
        this._keybindingParseCache = new Map();
        this._headerCache = null;
        this._includePathCache = new Map();
    this._compilerIncludeDirsCache = { compilerPath: null, dirs: [] };
    this._compilerIncludeDirsPromise = null;
    this._includeCacheToken = 0;
    this._includeRootsCache = new Map();
    this._fileIncludeCache = new Map();
        this.lineHeightSetting = 0;
        this.syntaxColorsByTheme = {};
        this.syntaxStyles = {};
        this.unifiedPreprocessorColor = false;
        this.formatterIndentStyle = 'editor';
        this.clangFormatStyle = this.getDefaultClangFormatStyle();
        this._lspSemanticProviders = [];
        this._lspDocuments = new Map();
        this._lspChangeTimers = new Map();
        this._lspChangeInFlight = new Set();
        this._lspChangePending = new Set();
        this._lspReadyPromise = null;
        this._lspCompletionEnabled = true;
        this._syntaxCheckEnabled = true;
        this._lspCompilerPath = null;
        this._lspProviders = new Map();
        this._lspProvidersReady = false;
        this._lspGuardedModels = new WeakSet();
        this._lspGuardDetails = new WeakMap();
        this.lspClient = window.lspClient || null;
        this._pendingFontSizeSave = null;
        this._typeKeywordRegex = null;
        this._preprocessorKeywordSet = null;
        this._controlKeywordSet = null;
        this._themesDefined = false;
        this.setupLspIntegration();
        this._onMonacoContextMenuPasteCapture = this.handleMonacoContextMenuPasteCapture.bind(this);
        
        this.init();
        document.addEventListener('click', this._onMonacoContextMenuPasteCapture, true);

        document.addEventListener('settings-applied', (evt) => {
            try {
                const detail = (evt as CustomEvent<Record<string, unknown>>)?.detail || {};
                this.loadKeybindingsFromSettings(detail);
                this.updateFormatterSettings(detail);
                this.updateClangFormatSettings(detail);
            } catch (e) {
                logWarn('应用快捷键设置失败:', e);
            }
        });

        if (window.electronAPI?.onSettingsChanged) {
            try {
                window.electronAPI.onSettingsChanged((_event: unknown, _settingsType: unknown, payload: unknown) => {
                    const settings = payload as Record<string, unknown>;
                    if (settings && Object.prototype.hasOwnProperty.call(settings, 'compilerPath')) {
                        const newCompilerPath: string | null = (typeof settings.compilerPath === 'string' ? settings.compilerPath : null) || null;
                        this._lspCompilerPath = newCompilerPath;

                        this._compilerIncludeDirsCache = { compilerPath: null, dirs: [] };
                        this._compilerIncludeDirsPromise = null;
                        this._includeCacheToken = (this._includeCacheToken || 0) + 1;
                        if (this._includeRootsCache instanceof Map) {
                            this._includeRootsCache.clear();
                        }
                        if (this._fileIncludeCache instanceof Map) {
                            this._fileIncludeCache.clear();
                        }
                        if (this._includePathCache instanceof Map) {
                            for (const key of Array.from(this._includePathCache.keys())) {
                                if (typeof key === 'string' && key.startsWith('sys::')) {
                                    this._includePathCache.delete(key);
                                }
                            }
                        }
                        if (this.editors instanceof Map) {
                            for (const editor of this.editors.values()) {
                                try {
                                    const editorObj = editor as { getModel?: () => unknown } | null;
                                    const model = editorObj?.getModel?.();
                                    const modelCache = model as { __oicppIncludeCache?: unknown } | null;
                                    if (model && modelCache && Object.prototype.hasOwnProperty.call(modelCache, '__oicppIncludeCache')) {
                                        delete modelCache.__oicppIncludeCache;
                                    }
                                } catch (_) {}
                            }
                        }
                    }
                });
            } catch (eventError) {
                logWarn('注册设置变化监听失败:', eventError);
            }
        }
    }

    async init() {
        try {
            logInfo('初始化 Monaco Editor 管理器...');
            
            if (typeof monaco === 'undefined') {
                logInfo('等待Monaco Editor库加载...');
                await this.waitForMonaco();
            }
            try {
                if (typeof monaco !== 'undefined' && monaco.editor && !this._themesDefined) {
                    monaco.editor.defineTheme('oicpp-light', {
                        base: 'vs',
                        inherit: true,
                        rules: [],
                        colors: {
                            'editor.background': '#FFFFFF',
                            'editor.foreground': '#000000',
                            'editor.selectionBackground': '#57A1FF99',
                            'editor.inactiveSelectionBackground': '#ADD6FFB3',
                            'editor.selectionForeground': '#000000',
                            'editor.selectionHighlightBackground': '#ADD6FF99',
                            'editor.wordHighlightStrongBackground': '#ADD6FF66',
                            'editor.lineHighlightBackground': '#E9F2FF',
                            'editorCursor.foreground': '#000000',
                            'editorIndentGuide.background': '#00000022',
                            'editorIndentGuide.activeBackground': '#0b216f66',
                            'editorIndentGuide.background1': '#00000022',
                            'editorIndentGuide.background2': '#00000022',
                            'editorIndentGuide.activeBackground1': '#0b216f66',
                            'editorIndentGuide.activeBackground2': '#0b216f66',
                            'editorBracketPairGuide.background1': '#5c6bc05a',
                            'editorBracketPairGuide.background2': '#42a5f55a',
                            'editorBracketPairGuide.background3': '#26a69a5a',
                            'editorBracketPairGuide.background4': '#9ccc655a',
                            'editorBracketPairGuide.background5': '#ffa7265a',
                            'editorBracketPairGuide.background6': '#ab47bc5a',
                            'editorBracketPairGuide.activeBackground1': '#1e3a8a',
                            'editorBracketPairGuide.activeBackground2': '#0d47a1',
                            'editorBracketPairGuide.activeBackground3': '#01579b',
                            'editorBracketPairGuide.activeBackground4': '#004d40',
                            'editorBracketPairGuide.activeBackground5': '#e65100',
                            'editorBracketPairGuide.activeBackground6': '#4a148c'
                        }
                    });
                    monaco.editor.defineTheme('oicpp-dark', {
                        base: 'vs-dark',
                        inherit: true,
                        rules: [],
                        colors: {
                            'editorIndentGuide.background': '#ffffff25',
                            'editorIndentGuide.activeBackground': '#ffffff55',
                            'editorBracketPairGuide.background1': '#90caf925',
                            'editorBracketPairGuide.background2': '#ffcc8025',
                            'editorBracketPairGuide.background3': '#ce93d825',
                            'editorBracketPairGuide.background4': '#80cbc425',
                            'editorBracketPairGuide.background5': '#f48fb125',
                            'editorBracketPairGuide.background6': '#a5d6a725',
                            'editorBracketPairGuide.activeBackground1': '#90caf955',
                            'editorBracketPairGuide.activeBackground2': '#ffcc8055',
                            'editorBracketPairGuide.activeBackground3': '#ce93d855',
                            'editorBracketPairGuide.activeBackground4': '#80cbc455',
                            'editorBracketPairGuide.activeBackground5': '#f48fb155',
                            'editorBracketPairGuide.activeBackground6': '#a5d6a755'
                        }
                    });
                    
                    monaco.editor.defineTheme('oicpp-monokai', {
                        base: 'vs-dark',
                        inherit: true,
                        rules: [
                            { token: 'comment', foreground: '75715e' },
                            { token: 'keyword', foreground: 'f92672' },
                            { token: 'string', foreground: 'e6db74' },
                            { token: 'number', foreground: 'ae81ff' },
                            { token: 'type', foreground: '66d9ef' },
                            { token: 'class', foreground: 'a6e22e' },
                            { token: 'function', foreground: 'a6e22e' }
                        ],
                        colors: {
                            'editor.background': '#272822',
                            'editor.foreground': '#f8f8f2',
                            'editorCursor.foreground': '#f8f8f0',
                            'editor.selectionBackground': '#49483e',
                            'editor.lineHighlightBackground': '#3e3d32',
                            'editorIndentGuide.background': '#464741',
                            'editorIndentGuide.activeBackground': '#75715e'
                        }
                    });

                    monaco.editor.defineTheme('oicpp-github-light', {
                        base: 'vs',
                        inherit: true,
                        rules: [
                            { token: 'comment', foreground: '6a737d' },
                            { token: 'keyword', foreground: 'd73a49' },
                            { token: 'string', foreground: '032f62' },
                            { token: 'number', foreground: '005cc5' },
                            { token: 'type', foreground: '6f42c1' }
                        ],
                        colors: {
                            'editor.background': '#ffffff',
                            'editor.foreground': '#24292e',
                            'editorCursor.foreground': '#24292e',
                            'editor.selectionBackground': '#0366d625',
                            'editor.lineHighlightBackground': '#f6f8fa',
                            'editorIndentGuide.background': '#d1d5da',
                            'editorIndentGuide.activeBackground': '#959da5'
                        }
                    });

                    monaco.editor.defineTheme('oicpp-github-dark', {
                        base: 'vs-dark',
                        inherit: true,
                        rules: [
                            { token: 'comment', foreground: '6a737d' },
                            { token: 'keyword', foreground: 'ff7b72' },
                            { token: 'string', foreground: 'a5d6ff' },
                            { token: 'number', foreground: '79c0ff' },
                            { token: 'type', foreground: 'd2a8ff' }
                        ],
                        colors: {
                            'editor.background': '#24292e',
                            'editor.foreground': '#e1e4e8',
                            'editorCursor.foreground': '#e1e4e8',
                            'editor.selectionBackground': '#3392FF44',
                            'editor.lineHighlightBackground': '#2b3036',
                            'editorIndentGuide.background': '#444d56',
                            'editorIndentGuide.activeBackground': '#6a737d'
                        }
                    });

                    monaco.editor.defineTheme('oicpp-solarized-light', {
                        base: 'vs',
                        inherit: true,
                        rules: [
                            { token: 'comment', foreground: '93a1a1' },
                            { token: 'keyword', foreground: '859900' },
                            { token: 'string', foreground: '2aa198' },
                            { token: 'number', foreground: 'd33682' },
                            { token: 'type', foreground: 'b58900' }
                        ],
                        colors: {
                            'editor.background': '#fdf6e3',
                            'editor.foreground': '#657b83',
                            'editorCursor.foreground': '#657b83',
                            'editor.selectionBackground': '#eee8d5',
                            'editor.lineHighlightBackground': '#eee8d5',
                            'editorIndentGuide.background': '#93a1a155',
                            'editorIndentGuide.activeBackground': '#586e75'
                        }
                    });

                    monaco.editor.defineTheme('oicpp-solarized-dark', {
                        base: 'vs-dark',
                        inherit: true,
                        rules: [
                            { token: 'comment', foreground: '586e75' },
                            { token: 'keyword', foreground: '859900' },
                            { token: 'string', foreground: '2aa198' },
                            { token: 'number', foreground: 'd33682' },
                            { token: 'type', foreground: 'b58900' }
                        ],
                        colors: {
                            'editor.background': '#002b36',
                            'editor.foreground': '#839496',
                            'editorCursor.foreground': '#839496',
                            'editor.selectionBackground': '#073642',
                            'editor.lineHighlightBackground': '#073642',
                            'editorIndentGuide.background': '#586e7555',
                            'editorIndentGuide.activeBackground': '#93a1a1'
                        }
                    });

                    monaco.editor.defineTheme('oicpp-dracula', {
                        base: 'vs-dark',
                        inherit: true,
                        rules: [
                            { token: 'comment', foreground: '6272a4' },
                            { token: 'keyword', foreground: 'ff79c6' },
                            { token: 'string', foreground: 'f1fa8c' },
                            { token: 'number', foreground: 'bd93f9' },
                            { token: 'type', foreground: '8be9fd' },
                            { token: 'class', foreground: '50fa7b' },
                            { token: 'function', foreground: '50fa7b' }
                        ],
                        colors: {
                            'editor.background': '#282a36',
                            'editor.foreground': '#f8f8f2',
                            'editorCursor.foreground': '#f8f8f0',
                            'editor.selectionBackground': '#44475a',
                            'editor.lineHighlightBackground': '#44475a',
                            'editorIndentGuide.background': '#6272a4',
                            'editorIndentGuide.activeBackground': '#f8f8f2'
                        }
                    });

                    this._themesDefined = true;
                }
            } catch (e) { logWarn('定义自定义主题失败:', e); }

            this.registerCppSemanticHighlightingProviders();
            // Local completion does not depend on clangd. Register it as soon
            // as Monaco is available so suggestions remain usable while the
            // language server is starting or recovering.
            this._registerLocalCompletionProvider();
            
            this.isInitialized = true;
            logInfo('Monaco Editor 管理器初始化完成');

            await this.refreshKeybindingsFromSettings();
            this.registerGlobalKeybindings();

            await this.loadUserSnippets();

            this._initLspProactively();
        } catch (error) {
            logError('Monaco Editor 管理器初始化失败:', error);
        }
    }

    _initLspProactively() {
        setTimeout(() => {
            const hasUnsafeDocument = typeof monaco !== 'undefined' && monaco.editor?.getModels?.().some((model) => {
                const languageId = model.getLanguageId ? model.getLanguageId() : '';
                if (languageId !== 'cpp' && languageId !== 'c') return false;
                return !this.assessLspDocumentSafety(model.getValue ? model.getValue() : '').safe;
            });
            if (hasUnsafeDocument) {
                logInfo('[LSP] 检测到超大静态数组源码，跳过主动启动；打开普通 C/C++ 文件时再启动。');
                return;
            }
            this.ensureLspReady().then(() => {
                logInfo('[LSP] 主动启动完成');
            }).catch(err => {
                logWarn('[LSP] 主动启动失败（将在打开文件时重试）:', err?.message || err);
            });
        }, 500);
    }

    async restartLspWithCompiler(newCompilerPath: string | null) {
        // 重启 clangd 以应用新的 --query-driver
        try {
            if (!this.lspClient) return;
            logInfo('[LSP] 正在重启 clangd 以应用新编译器路径:', newCompilerPath);

            this._lspDocuments.clear();
            for (const timer of this._lspChangeTimers.values()) {
                clearTimeout(timer);
            }
            this._lspChangeTimers.clear();
            this._lspChangeInFlight.clear();
            this._lspChangePending.clear();

            this._lspCompilerPath = newCompilerPath;

            const workspaceRoot = this.getWorkspaceRootPath();
            const rootUri = (workspaceRoot && typeof monaco !== 'undefined' && monaco.Uri)
                ? String(monaco.Uri.file(workspaceRoot))
                : '';
            const workspaceName = workspaceRoot ? this.getFileNameFromPath(workspaceRoot) : 'workspace';
            const { compilerPath, compilerArgs } = await this.getCompilerSettingsSnapshot();
            const fallbackFlags = this.tokenizeCompilerArgs(compilerArgs || '');
            if (!fallbackFlags.some(f => f.startsWith('-std='))) {
                fallbackFlags.unshift('-std=c++17');
            }

            this._lspReadyPromise = this.lspClient.restart({
                workspaceRoot,
                rootUri,
                workspaceName,
                fallbackFlags,
                compilerPath: compilerPath || newCompilerPath || ''
            } as { workspaceRoot: string; rootUri: string; fallbackFlags: unknown[]; compilerPath: string });

            await this._lspReadyPromise;

            const allModels = typeof monaco !== 'undefined' && monaco.editor ? monaco.editor.getModels() : [];
            for (const model of allModels) {
                const langId = model.getLanguageId ? model.getLanguageId() : '';
                if (langId === 'cpp' || langId === 'c') {
                    const filePath = model.__oicppFilePath || this.getModelFilePath(model);
                    const fileName = filePath ? filePath.split(/[\\/]/).pop() : 'untitled';
                    delete model.__oicppLspUri;
                    try {
                        await this.openLspDocument(model, filePath, fileName);
                    } catch (_) {}
                }
            }

            logInfo('[LSP] clangd 重启完成，已应用新编译器路径');
        } catch (err) {
            this._lspReadyPromise = null;
            logWarn('[LSP] 重启 clangd 失败:', (err as { message?: string } | null | undefined)?.message || err);
        }
    }

    getLspStatus() {
        if (this.getCurrentLspGuardInfo()) return 'disabled';
        if (!this.lspClient) return 'unavailable';
        if (this.lspClient._ready) return 'ready';
        if (this._lspReadyPromise) return 'starting';
        return 'idle';
    }

    getCurrentLspGuardInfo() {
        try {
            const model = this.getCurrentEditor()?.getModel?.();
            return model ? (this._lspGuardDetails.get(model) || null) : null;
        } catch (_) {
            return null;
        }
    }

    _reportLspGuardedModel(model: LspModel | null, fileNameHint: string | null, safety: { safe?: boolean; reason?: string; line?: number }) {
        if (!model || this._lspGuardedModels.has(model)) return;

        const filePath = model.__oicppFilePath || this.getModelFilePath(model) || '';
        const fileName = fileNameHint || filePath.split(/[\\/]/).pop() || '当前文件';
        const line = Number.isFinite(safety?.line) ? safety.line : null;
        const translationKey = 'lsp.largeArrayDisabled';
        const fallback = `${fileName} 包含潜在超大静态数组${line ? `（第 ${line} 行）` : ''}，已禁用 clangd LSP 以保护内存。基础语法高亮仍可用。`;
        let message = fallback;
        try {
            const translated = window.i18n?.t?.(translationKey, {
                fileName,
                line: line || '?'
            });
            if (translated && translated !== translationKey) message = translated;
        } catch (_) {}

        const details = {
            fileName,
            line,
            reason: safety?.reason || '检测到潜在超大静态数组',
            message
        };
        this._lspGuardedModels.add(model);
        this._lspGuardDetails.set(model, details);
        logWarn('[LSP] 已跳过潜在超大静态数组源码:', fileName, details.reason, '行:', line || '?');

        try {
            if (window.oicppApp?.showMessage) {
                // Keep this warning visible long enough to be noticed while the editor finishes opening.
                window.oicppApp.showMessage(message, 'warning', 10000);
            }
            window.oicppApp?.updateLspStatusBar?.();
            setTimeout(() => window.oicppApp?.updateLspStatusBar?.(), 0);
        } catch (err) {
            logWarn('[LSP] 无法显示超大数组保护提示:', (err as { message?: string } | null | undefined)?.message || err);
        }
    }

    getCurrentMarkerCounts() {
        try {
            if (typeof monaco === 'undefined' || !monaco.editor) return { errors: 0, warnings: 0, infos: 0 };
            const editor = this.getCurrentEditor();
            const model = editor?.getModel ? editor.getModel() : null;
            if (!model) return { errors: 0, warnings: 0, infos: 0 };
            const modelWithUri = model as { uri: unknown };

            const allMarkers = monaco.editor.getModelMarkers
                ? monaco.editor.getModelMarkers({ resource: modelWithUri.uri })
                : [];

            let errors = 0, warnings = 0, infos = 0;
            for (const m of allMarkers) {
                if (m.severity === monaco.MarkerSeverity.Error) errors++;
                else if (m.severity === monaco.MarkerSeverity.Warning) warnings++;
                else if (m.severity === monaco.MarkerSeverity.Info) infos++;
            }
            return { errors, warnings, infos };
        } catch (_) {
            return { errors: 0, warnings: 0, infos: 0 };
        }
    }

    getWorkspaceRootPath(): string {
        try {
            const filesPanel = window.sidebarManager?.panels?.files as { workspacePath?: string | null; currentPath?: string | null } | undefined;
            return String(filesPanel?.workspacePath || filesPanel?.currentPath || '');
        } catch (_) {
            return '';
        }
    }

    async ensureLspReady() {
        if (!this.lspClient) {
            logWarn('[LSP] lspClient 不可用，跳过 LSP 初始化');
            return null;
        }
        if (this._lspReadyPromise) {
            return this._lspReadyPromise;
        }
        this._lspReadyPromise = (async () => {
            let fallbackFlags = [] as string[];
            let compilerPath = '';
            try {
                if (window.electronAPI?.getAllSettings) {
                    const settings = await window.electronAPI.getAllSettings();
                    fallbackFlags = this.tokenizeCompilerArgs(settings?.compilerArgs || '');
                    compilerPath = (settings?.compilerPath as string) || '';
                }
            } catch (_) {
                fallbackFlags = [];
            }
            if (!fallbackFlags.some(f => f.startsWith('-std='))) {
                fallbackFlags.unshift('-std=c++17');
            }
            logInfo('[LSP] 回退编译参数:', fallbackFlags.length ? fallbackFlags.join(' ') : '(无)');
            if (compilerPath) {
                logInfo('[LSP] 编译器路径:', compilerPath);
            }
            this._lspCompilerPath = compilerPath;

            const workspaceRoot = this.getWorkspaceRootPath();
            const rootUri = (workspaceRoot && typeof monaco !== 'undefined' && monaco.Uri)
                ? (monaco.Uri.file(workspaceRoot) as { toString(): string }).toString()
                : '';
            const workspaceName = workspaceRoot ? this.getFileNameFromPath(workspaceRoot) : 'workspace';

            logInfo('[LSP] 准备初始化 LSP, 工作区:', workspaceRoot || '(无)');
            try {
                await (this.lspClient as NonNullable<typeof this.lspClient>).start({
                    workspaceRoot,
                    rootUri,
                    workspaceName,
                    fallbackFlags,
                    compilerPath
                } as { workspaceRoot: string; rootUri: string; fallbackFlags: unknown[]; compilerPath: string });
            } catch (startErr) {
                logError('[LSP] LSP 启动失败:', (startErr as { message?: string } | null | undefined)?.message || startErr);
                this._lspReadyPromise = null;  // 允许重试
                throw startErr;
            }

            logInfo('[LSP] LSP 就绪，注册语义高亮提供器');
            this.registerCppSemanticHighlightingProviders();
            this.registerAllLspProviders();
            return true;
        })();
        return this._lspReadyPromise;
    }

    setupLspIntegration() {
        if (!this.lspClient) {
            return;
        }
        this.lspClient.onDiagnostics((uri, diagnostics) => {
            this.applyLspDiagnostics(uri, diagnostics);
        });
        this.lspClient.onReady(() => {
            this.registerCppSemanticHighlightingProviders();
            this.registerAllLspProviders();
        });
    }

    registerAllLspProviders() {
        if (this._lspProvidersReady) {
            return;
        }
        try {
            if (typeof monaco === 'undefined' || !monaco.languages) return;
            this._registerLocalCompletionProvider();
            this._registerLspCompletionProvider();
            this._registerLspSignatureHelpProvider();
            this._registerLspHoverProvider();
            this._registerLspDefinitionProvider();
            this._registerLspDocumentSymbolProvider();
            this._lspProvidersReady = true;
            logInfo('[LSP] 所有 LSP 提供器已注册 (补全、签名帮助、悬停、定义、符号)');
        } catch (err) {
            logWarn('[LSP] 注册 LSP 提供器失败:', (err as { message?: string } | null | undefined)?.message || err);
        }
    }

    assessLspDocumentSafety(text = '') {
        const source = typeof text === 'string' ? text : String(text ?? '');
        const maxArrayBytes = 1024 * 1024 * 1024;
        const expressions = new Map();
        const values = new Map();

        // Keep offsets stable while ignoring comments and string literals. This
        // prevents examples in comments/strings from enabling the guard while
        // still allowing the line number in the warning to be useful.
        const scanSource = source.replace(/\/\*[\s\S]*?\*\//g, (match) => ' '.repeat(match.length))
            .replace(/\/\/[^\r\n]*/g, (match) => ' '.repeat(match.length))
            .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (match) => ' '.repeat(match.length));

        const tokenPattern = /\s*(0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[uUlLzZ]*|[A-Za-z_]\w*|<<|>>|[()+\-*/%])/g;

        const evaluateExpression = (expression: string, resolving: Set<string> = new Set()): number | null => {
            if (typeof expression !== 'string' || !expression.trim()) return null;

            const tokens = [] as string[];
            let offset = 0;
            let match;
            tokenPattern.lastIndex = 0;
            while ((match = tokenPattern.exec(expression))) {
                if (match.index !== offset && expression.slice(offset, match.index).trim()) {
                    return null;
                }
                tokens.push(match[1]);
                offset = tokenPattern.lastIndex;
            }
            if (expression.slice(offset).trim() || tokens.length === 0) return null;

            let index = 0;
            const parsePrimary = (): number | null => {
                const token = tokens[index] as string;
                if (!token) return null;
                if (token === '(') {
                    index++;
                    const value = parseAdditive();
                    if (tokens[index] !== ')') return null;
                    index++;
                    return value;
                }
                if (/^0[xX]/.test(token)) {
                    index++;
                    return parseInt(token, 16);
                }
                if (/^\d/.test(token)) {
                    index++;
                    return Number.parseFloat(token.replace(/[uUlLzZ]+$/g, ''));
                }
                if (/^[A-Za-z_]\w*$/.test(token)) {
                    index++;
                    return resolveConstant(token, resolving);
                }
                return null;
            };
            const parseUnary = (): number | null => {
                if (tokens[index] === '+') {
                    index++;
                    return parseUnary();
                }
                if (tokens[index] === '-') {
                    index++;
                    const value = parseUnary();
                    return value === null ? null : -value;
                }
                return parsePrimary();
            };
            const parseMultiplicative = (): number | null => {
                let value = parseUnary();
                while (value !== null && ['*', '/', '%'].includes(tokens[index])) {
                    const operator = tokens[index++];
                    const right = parseUnary();
                    if (right === null || (operator !== '*' && right === 0)) return null;
                    if (operator === '*') value *= right;
                    else if (operator === '/') value = Math.trunc(value / right);
                    else value %= right;
                    if (!Number.isFinite(value)) return null;
                }
                return value;
            };
            const parseAdditive = (): number | null => {
                let value = parseMultiplicative();
                while (value !== null && ['+', '-'].includes(tokens[index])) {
                    const operator = tokens[index++];
                    const right = parseMultiplicative();
                    if (right === null) return null;
                    value = operator === '+' ? value + right : value - right;
                }
                return value;
            };

            const value = parseAdditive();
            return index === tokens.length && Number.isFinite(value) ? value : null;
        };

        const constantPattern = /(?:#\s*define\s+([A-Za-z_]\w*)\s+([^\r\n]+)|\b(?:constexpr|const)\b[^;=\r\n]*?\b([A-Za-z_]\w*)\s*=\s*([^;\r\n]+))/g;
        let constantMatch;
        while ((constantMatch = constantPattern.exec(scanSource))) {
            const name = constantMatch[1] || constantMatch[3];
            const expression = constantMatch[2] || constantMatch[4];
            if (name && expression) expressions.set(name, expression.trim());
        }

        const resolveConstant = (name: string, resolving: Set<string> = new Set()): number | null => {
            if (values.has(name)) return values.get(name);
            if (!expressions.has(name) || resolving.has(name)) return null;
            const nextResolving = new Set(resolving);
            nextResolving.add(name);
            const value = evaluateExpression(expressions.get(name), nextResolving);
            if (value !== null && Number.isFinite(value)) values.set(name, value);
            return value;
        };

        const inferArrayElementSize = (declarationPrefix: string) => {
            const declaration = declarationPrefix.replace(/\s+/g, ' ').trim().toLowerCase();
            if (!declaration) return 8;
            if (declaration.includes('*') || declaration.includes('&')) return 8;
            if (/\b(?:std::)?vector\s*(?:<|[a-z_])/.test(declaration)) return 24;
            if (/\b(?:std::)?(?:basic_string|string)\b/.test(declaration)) return 32;
            if (/\b(?:unsigned|signed)\s+char\b/.test(declaration) || /\b(?:char|bool|int8_t|uint8_t)\b/.test(declaration)) return 1;
            if (/\bshort\b/.test(declaration)) return 2;
            if (/\blong\s+double\b/.test(declaration)) return 16;
            if (/\b(?:long\s+long|unsigned\s+long\s+long|double|size_t|ptrdiff_t|intptr_t|uintptr_t)\b/.test(declaration)) return 8;
            if (/\b(?:int|unsigned|signed|float|long|char16_t|char32_t)\b/.test(declaration)) return 4;
            return 8;
        };

        const arrayPattern = /\[([^\[\]\r\n]*)\]/g;
        let arrayMatch;
        let previousEnd = -1;
        let product = 1;
        let dimensionCount = 0;
        let elementSize = 8;
        while ((arrayMatch = arrayPattern.exec(scanSource))) {
            const between = previousEnd >= 0 ? scanSource.slice(previousEnd, arrayMatch.index) : '';
            if (previousEnd < 0 || between.trim()) {
                product = 1;
                dimensionCount = 0;
                const declarationBoundary = Math.max(
                    scanSource.lastIndexOf(';', arrayMatch.index - 1),
                    scanSource.lastIndexOf('{', arrayMatch.index - 1),
                    scanSource.lastIndexOf('}', arrayMatch.index - 1)
                );
                elementSize = inferArrayElementSize(scanSource.slice(declarationBoundary + 1, arrayMatch.index));
            }
            previousEnd = arrayPattern.lastIndex;

            const dimension = evaluateExpression(arrayMatch[1]);
            if (dimension === null || !Number.isFinite(dimension) || dimension <= 0) {
                product = 1;
                dimensionCount = 0;
                continue;
            }

            dimensionCount++;
            product = Math.min(maxArrayBytes + 1, product * dimension);
            const estimatedBytes = Math.min(maxArrayBytes + 1, product * elementSize);
            if (estimatedBytes > maxArrayBytes) {
                const line = scanSource.slice(0, arrayMatch.index).split(/\r?\n/).length;
                return {
                    safe: false,
                    reason: `检测到潜在超大静态数组（约 ${dimensionCount} 维，按 ${elementSize} 字节/元素估算占用超过 1 GiB）`,
                    line,
                    elementSize,
                    estimatedBytes
                };
            }
        }

        return { safe: true };
    }

    _bindLspModelLifecycle(model: LspModel | null) {
        if (!model) return;
        if (!model.__oicppLspContentListener && typeof model.onDidChangeContent === 'function') {
            model.__oicppLspContentListener = model.onDidChangeContent(() => {
                this.queueLspDidChange(model);
            });
        }
        if (!model.__oicppLspDisposeListener && typeof model.onWillDispose === 'function') {
            model.__oicppLspDisposeListener = model.onWillDispose(() => {
                this.closeLspDocument(model);
            });
        }
    }

    async _ensureLspDocumentReady(model: { getValue?: () => string } | null) {

        if (!model || !this.lspClient) return false;
        const safety = this.assessLspDocumentSafety(model.getValue ? model.getValue() : '');
        if (!safety.safe) {
            await this.openLspDocument(model);
            return false;
        }
        await this.ensureLspReady();
        if (this._lspDocuments.has(model)) return true;
        try {
            const filePath = this.getModelFilePath(model);
            const fileName = this.currentFileName || null;
            await this.openLspDocument(model, filePath, fileName);
            return this._lspDocuments.has(model);
        } catch (_) {
            return false;
        }
    }

    _getLocalCompletionCandidates(model: LspModel | null): { label: string; count: number }[] {
        const versionId = model?.getVersionId?.();
        const cached = model?.__oicppLocalCompletionCache;
        if (cached && cached.versionId === versionId) {
            return cached.candidates;
        }

        const counts = new Map();
        const text = model?.getValue?.() || '';
        const identifierPattern = /\b[A-Za-z_][A-Za-z0-9_]*\b/g;
        const ignored = new Set(['alignas', 'auto', 'bool', 'break', 'case', 'catch', 'char', 'class', 'const', 'continue', 'default', 'delete', 'do', 'double', 'else', 'enum', 'explicit', 'extern', 'false', 'float', 'for', 'friend', 'if', 'inline', 'int', 'long', 'namespace', 'new', 'nullptr', 'operator', 'private', 'protected', 'public', 'register', 'return', 'short', 'signed', 'sizeof', 'static', 'struct', 'switch', 'template', 'this', 'throw', 'true', 'try', 'typedef', 'typename', 'union', 'unsigned', 'using', 'virtual', 'void', 'volatile', 'while']);
        let match;
        while ((match = identifierPattern.exec(text)) !== null) {
            const name = match[0];
            if (name.length < 2 || ignored.has(name)) continue;
            counts.set(name, (counts.get(name) || 0) + 1);
        }
        const candidates = Array.from(counts.entries())
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, 250)
            .map(([label, count]) => ({ label, count }));
        if (model) model.__oicppLocalCompletionCache = { versionId, candidates };
        return candidates;
    }

    _registerLocalCompletionProvider() {
        const commonCppItems = [
            'vector', 'string', 'pair', 'map', 'set', 'queue', 'stack', 'deque',
            'priority_queue', 'unordered_map', 'unordered_set', 'sort', 'reverse',
            'lower_bound', 'upper_bound', 'binary_search', 'max', 'min', 'swap',
            'push_back', 'emplace_back', 'begin', 'end', 'size', 'memset', 'fill'
        ];
        for (const language of ['cpp', 'c']) {
            const key = `${language}:localCompletion`;
            if (this._lspProviders.has(key)) continue;
            const disposable = monaco.languages.registerCompletionItemProvider(language, {
                provideCompletionItems: (model: LspModel | null, position: { lineNumber: number; column: number }) => {
                    if (!this._lspCompletionEnabled || !model || model.isDisposed?.()) return { suggestions: [] };
                    const word = model.getWordUntilPosition(position);
                    const prefix = (word.word || '').toLowerCase();
                    const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
                    const seen = new Set();
                    const suggestions = [] as unknown[];
                    const add = (label: unknown, detail: unknown, count = 0, kind = monaco.languages.CompletionItemKind.Variable) => {
                        const normalized = String(label || '').trim();
                        if (!normalized || seen.has(normalized) || (prefix && !normalized.toLowerCase().includes(prefix))) return;
                        seen.add(normalized);
                        const exact = normalized.toLowerCase() === prefix;
                        const startsWith = normalized.toLowerCase().startsWith(prefix);
                        suggestions.push({
                            label: normalized, kind, insertText: normalized, range, detail,
                            // Prefer frequently used symbols from the current file.
                            sortText: `${exact ? '00' : (startsWith ? '01' : '02')}${String(9999 - Math.min(count, 9999)).padStart(4, '0')}_${normalized}`
                        });
                    };
                    this._getLocalCompletionCandidates(model).forEach(({ label, count }) => add(label, '当前文件', count));
                    commonCppItems.forEach((label) => add(label, 'C++ 常用', 0, monaco.languages.CompletionItemKind.Keyword));
                    return { suggestions };
                }
            });
            this._lspProviders.set(key, disposable as EditorLike);
        }
    }

    _registerLspCompletionProvider() {
        const languages = ['cpp', 'c'];
        for (const language of languages) {
            const key = `${language}:completion`;
            if (this._lspProviders.has(key)) continue;

            const kindMap: Record<number, unknown> = {
                1: monaco.languages.CompletionItemKind.Text,
                2: monaco.languages.CompletionItemKind.Method,
                3: monaco.languages.CompletionItemKind.Function,
                4: monaco.languages.CompletionItemKind.Constructor,
                5: monaco.languages.CompletionItemKind.Field,
                6: monaco.languages.CompletionItemKind.Variable,
                7: monaco.languages.CompletionItemKind.Class,
                8: monaco.languages.CompletionItemKind.Interface,
                9: monaco.languages.CompletionItemKind.Module,
                10: monaco.languages.CompletionItemKind.Property,
                11: monaco.languages.CompletionItemKind.Unit,
                12: monaco.languages.CompletionItemKind.Value,
                13: monaco.languages.CompletionItemKind.Enum,
                14: monaco.languages.CompletionItemKind.Keyword,
                15: monaco.languages.CompletionItemKind.Snippet,
                16: monaco.languages.CompletionItemKind.Color,
                17: monaco.languages.CompletionItemKind.File,
                18: monaco.languages.CompletionItemKind.Reference,
                19: monaco.languages.CompletionItemKind.Folder,
                20: monaco.languages.CompletionItemKind.EnumMember,
                21: monaco.languages.CompletionItemKind.Constant,
                22: monaco.languages.CompletionItemKind.Struct,
                23: monaco.languages.CompletionItemKind.Event,
                24: monaco.languages.CompletionItemKind.Operator,
                25: monaco.languages.CompletionItemKind.TypeParameter
            };

            const toRange = (range: { start: { line: number; character: number }; end: { line: number; character: number } }) => new monaco.Range(
                (range.start.line || 0) + 1,
                (range.start.character || 0) + 1,
                (range.end.line || 0) + 1,
                (range.end.character || 0) + 1
            );

            logInfo('[LSP] 注册自动补全提供器 (语言:', language, ')');
            
            const lspComplete = async (model: LspModel | null, position: { lineNumber: number; column: number }, context: unknown) => {
                if (!this._lspCompletionEnabled) {
                    return { suggestions: [] };
                }
                try {
                    const lspModel = model as LspModel;
                    const lspReady = await this._ensureLspDocumentReady(lspModel);
                    if (!lspReady) {
                        return { suggestions: [] };
                    }
                    if (!this.lspClient) {
                        return { suggestions: [] };
                    }
                    const uri = await this.getDocumentUriForModel(model);
                    if (!uri) {
                        return { suggestions: [] };
                    }

                    const ctx = context as { triggerKind?: unknown; triggerCharacter?: string | null } | undefined;

                    const result = await this.lspClient.request('textDocument/completion', {
                        textDocument: { uri },
                        position: {
                            line: position.lineNumber - 1,
                            character: position.column - 1
                        },
                        context: ctx ? {
                            triggerKind: ctx.triggerKind,
                            triggerCharacter: ctx.triggerCharacter
                        } : undefined
                    });

                    const lspResult = result as { items?: unknown[]; isIncomplete?: boolean } | undefined;
                    const items = Array.isArray(lspResult?.items) ? lspResult.items : (Array.isArray(result) ? result : []);
                    const isIncomplete = lspResult?.isIncomplete === true;

                    const modelWithWord = model as { getWordUntilPosition: (pos: {lineNumber:number; column:number}) => {word:string; startColumn:number; endColumn:number} };
                    const word = modelWithWord.getWordUntilPosition(position);
                    const wordRange = new monaco.Range(
                        position.lineNumber, word.startColumn,
                        position.lineNumber, word.endColumn
                    );
                    const prefix = (word.word || '').toLowerCase();
                    const rankLspItem = (item: { filterText?: unknown; kind?: unknown; sortText?: unknown }, label: string) => {
                        const candidate = String(item.filterText || label || '').toLowerCase();
                        const matchRank = candidate === prefix ? '00' : (candidate.startsWith(prefix) ? '01' : '02');
                        const kind = Number(item.kind) || 0;
                        // Functions, methods and variables are generally more
                        // useful while writing contest code than generic types
                        // and low-relevance clangd entries.
                        const kindRank = [2, 3, 5, 6, 10, 12, 13, 20, 21].includes(kind) ? '00'
                            : ([7, 13, 22, 25].includes(kind) ? '01' : '02');
                        return `${matchRank}${kindRank}_${String(item.sortText || label || '')}`;
                    };

                    const suggestions = items.map((item: { label?: unknown; textEdit?: { newText?: unknown; range?: unknown } | null; insertText?: unknown; additionalTextEdits?: unknown[]; documentation?: unknown; detail?: unknown; filterText?: unknown; insertTextFormat?: unknown; kind?: unknown }) => {
                        const rawLabel = String(item.label || '').trim();
                        if (!rawLabel) return null;

                        const textEdit = item.textEdit || null;
                        const insertText = (textEdit && textEdit.newText) || item.insertText || rawLabel;
                        const range = (textEdit && textEdit.range)
                            ? toRange(textEdit.range as LSPRange)
                            : wordRange;
                        const additionalTextEdits = Array.isArray(item.additionalTextEdits)
                            ? (item.additionalTextEdits as { range?: unknown; newText?: unknown }[]).map((edit) => ({ range: toRange(edit.range as LSPRange), text: edit.newText }))
                            : undefined;

                        let documentation: unknown = undefined;
                        if (item.documentation) {
                            if (typeof item.documentation === 'string') {
                                documentation = { value: item.documentation };
                            } else if (item.documentation && typeof item.documentation === 'object' && 'value' in item.documentation) {
                                documentation = { value: (item.documentation as { value?: unknown }).value };
                            }
                        }

                        const sug = {
                            label: rawLabel,
                            kind: kindMap[item.kind as number] || monaco.languages.CompletionItemKind.Text,
                            insertText: String((textEdit && textEdit.newText) || item.insertText || rawLabel),
                            range,
                            detail: (item.detail == null ? undefined : String(item.detail)) as string | undefined,
                            sortText: rankLspItem(item, rawLabel),
                            filterText: item.filterText,
                            documentation,
                            additionalTextEdits
                        } as CompletionItemLike;
                        if (item.insertTextFormat === 2) {
                            sug.insertTextRules = monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet;
                        }
                        return sug;
                    }).filter(Boolean);


                    if (Array.isArray(this.userSnippets)) {
                        const prefix = (model as MonacoITextModel | null)?.getValueInRange?.({
                            startLineNumber: position.lineNumber,
                            startColumn: Math.max(1, word.startColumn),
                            endLineNumber: position.lineNumber,
                            endColumn: word.endColumn
                        }) || '';
                        for (const sn of this.userSnippets) {
                            const label = String(sn.keyword || '').trim();
                            if (!label) continue;
                            const content = String(sn.content || '');
                            suggestions.push({
                                label,
                                kind: monaco.languages.CompletionItemKind.Snippet,
                                detail: String(sn.description || '用户代码片段'),
                                insertText: content,
                                insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
                                filterText: undefined,
                                range: wordRange,
                                sortText: (label.startsWith(prefix) ? '0001_' : 'zzzz_') + label
                            });
                        }
                    }

                    return { suggestions, incomplete: isIncomplete };
                } catch (err) {
                    logWarn('[LSP] 补全失败:', (err as { message?: string } | null | undefined)?.message || err);
                    return { suggestions: [] };
                }
            };

            const disposableTrigger = monaco.languages.registerCompletionItemProvider(language, {
                triggerCharacters: ['.', '>', ':', '"', '<', '/', '#', '&', '*', '[', '(', ','],
                provideCompletionItems: lspComplete
            });
            this._lspProviders.set(key, disposableTrigger as EditorLike);
        }
    }

    _registerLspSignatureHelpProvider() {
        const languages = ['cpp', 'c'];
        const emptySignatureHelp = {
            activeSignature: 0,
            activeParameter: 0,
            signatures: []
        };
        const createSignatureHelpResult = (signatureHelp: { activeSignature: number; activeParameter: number; signatures: unknown[] }) => ({
            value: signatureHelp,
            dispose() { }
        });
        for (const language of languages) {
            const key = `${language}:signatureHelp`;
            if (this._lspProviders.has(key)) continue;
            logInfo('[LSP] 注册签名帮助提供器 (语言:', language, ')');
            const disposable = monaco.languages.registerSignatureHelpProvider(language, {
                signatureHelpTriggerCharacters: ['(', ','],
                signatureHelpRetriggerCharacters: [','],
                provideSignatureHelp: async (model: LspModel | null, position: { lineNumber: number; column: number }) => {
                    try {
                        const lspModel = model as LspModel;
                        const lspReady = await this._ensureLspDocumentReady(lspModel);
                        if (!lspReady) return createSignatureHelpResult(emptySignatureHelp);
                        if (!this.lspClient) return createSignatureHelpResult(emptySignatureHelp);
                        const uri = await this.getDocumentUriForModel(model);
                        if (!uri) return createSignatureHelpResult(emptySignatureHelp);

                        const result = await this.lspClient.request('textDocument/signatureHelp', {
                            textDocument: { uri },
                            position: {
                                line: position.lineNumber - 1,
                                character: position.column - 1
                            }
                        });
                        const sigResult = result as { activeSignature?: unknown; activeParameter?: unknown; signatures?: unknown[] } | undefined;
                        if (!sigResult || !Array.isArray(sigResult.signatures) || sigResult.signatures.length === 0) {
                            return createSignatureHelpResult(emptySignatureHelp);
                        }
                        return createSignatureHelpResult({
                            activeSignature: Number.isInteger(sigResult.activeSignature as number) ? (sigResult.activeSignature as number) : 0,
                            activeParameter: Number.isInteger(sigResult.activeParameter as number) ? (sigResult.activeParameter as number) : 0,
                            signatures: (sigResult.signatures as { label?: unknown; documentation?: unknown; parameters?: unknown[] }[]).map((sig) => ({
                                label: String(sig.label || ''),
                                documentation: sig.documentation
                                    ? (typeof sig.documentation === 'string' ? sig.documentation : (sig.documentation && typeof sig.documentation === 'object' && 'value' in sig.documentation ? String((sig.documentation as { value?: unknown }).value) : ''))
                                    : undefined,
                                parameters: Array.isArray(sig.parameters)
                                    ? (sig.parameters as { label?: unknown; documentation?: unknown }[]).map((p, idx) => ({
                                        label: typeof p.label === 'string' ? p.label : (Array.isArray(p.label) ? p.label.join('') : `[${idx}]`),
                                        documentation: p.documentation
                                            ? (typeof p.documentation === 'string' ? p.documentation : (p.documentation && typeof p.documentation === 'object' && 'value' in p.documentation ? String((p.documentation as { value?: unknown }).value) : ''))
                                            : undefined
                                    }))
                                    : []
                            }))
                        });
                    } catch (_) {
                        return createSignatureHelpResult(emptySignatureHelp);
                    }
                }
            });
            this._lspProviders.set(key, disposable as EditorLike);
        }
    }

    _registerLspHoverProvider() {
        const languages = ['cpp', 'c'];
        for (const language of languages) {
            const key = `${language}:hover`;
            if (this._lspProviders.has(key)) continue;
            logInfo('[LSP] 注册悬停提示提供器 (语言:', language, ')');
            const disposable = monaco.languages.registerHoverProvider(language, {
                provideHover: async (model: LspModel | null, position: { lineNumber: number; column: number }) => {
                    try {
                        const lspModel = model as LspModel;
                        const lspReady = await this._ensureLspDocumentReady(lspModel);
                        if (!lspReady) return null;
                        if (!this.lspClient) return null;
                        const uri = await this.getDocumentUriForModel(model);
                        if (!uri) return null;

                        const result = await this.lspClient.request('textDocument/hover', {
                            textDocument: { uri },
                            position: {
                                line: position.lineNumber - 1,
                                character: position.column - 1
                            }
                        });
                        const hoverResult = result as { contents?: unknown; range?: unknown } | undefined;
                        if (!hoverResult || !hoverResult.contents) return null;

                        let contents = [] as unknown[];
                        if (typeof hoverResult.contents === 'string') {
                            contents = [{ value: hoverResult.contents }];
                        } else if ((hoverResult.contents as { value?: unknown }).value) {
                            contents = [{ value: (hoverResult.contents as { value?: unknown }).value }];
                        } else if (Array.isArray(hoverResult.contents)) {
                            contents = (hoverResult.contents as unknown[])
                                .filter(Boolean)
                                .map((c) => typeof c === 'string' ? { value: c } : { value: (c as { value?: unknown }).value || '' });
                        }
                        if (contents.length === 0) return null;

                        let range: MonacoRange | null = null;
                        if (hoverResult.range) {
                            const r = hoverResult.range as { start?: { line?: unknown; character?: unknown }; end?: { line?: unknown; character?: unknown } };
                            range = new monaco.Range(
                                Number(r.start?.line || 0) + 1,
                                Number(r.start?.character || 0) + 1,
                                Number(r.end?.line || 0) + 1,
                                Number(r.end?.character || 0) + 1
                            );
                        }
                        return { contents, range };
                    } catch (_) {
                        return null;
                    }
                }
            });
            this._lspProviders.set(key, disposable as EditorLike);
        }
    }

    _registerLspDefinitionProvider() {
        const languages = ['cpp', 'c'];
        for (const language of languages) {
            const key = `${language}:definition`;
            if (this._lspProviders.has(key)) continue;
            logInfo('[LSP] 注册定义跳转提供器 (语言:', language, ')');
            const disposable = monaco.languages.registerDefinitionProvider(language, {
                provideDefinition: async (model: LspModel | null, position: { lineNumber: number; column: number }) => {
                    try {
                        if (!model || (typeof model.isDisposed === 'function' && model.isDisposed())) {
                            return null;
                        }
                        const lspReady = await this._ensureLspDocumentReady(model);
                        if (!lspReady) return null;
                        if (!this.lspClient) return null;
                        const uri = await this.getDocumentUriForModel(model);
                        if (!uri) return null;

                        if (typeof model.isDisposed === 'function' && model.isDisposed()) {
                            return null;
                        }

                        const result = await this.lspClient.request('textDocument/definition', {
                            textDocument: { uri },
                            position: {
                                line: position.lineNumber - 1,
                                character: position.column - 1
                            }
                        });
                        // The editor/tab may have been disposed while clangd was
                        // answering. Returning locations for it makes Monaco's
                        // built-in definition action attempt to reference a model
                        // that no longer exists.
                        if (!model || (typeof model.isDisposed === 'function' && model.isDisposed())) {
                            return null;
                        }
                        if (!result) return null;

                        const locations = Array.isArray(result) ? result : [result];
                        return locations
                            .filter(Boolean)
                            .map((loc) => {
                                try {
                                    const targetUri = loc.uri || '';
                                    const targetRange = loc.range || {};
                                    return {
                                        uri: monaco.Uri.parse(targetUri),
                                        range: new monaco.Range(
                                            (targetRange.start?.line || 0) + 1,
                                            (targetRange.start?.character || 0) + 1,
                                            (targetRange.end?.line || 0) + 1,
                                            (targetRange.end?.character || 0) + 1
                                        )
                                    };
                                } catch (err) {
                                    logWarn('[LSP] 定义位置处理失败:', (err as { message?: string } | null | undefined)?.message || String(err));
                                    return null;
                                }
                            })
                            .filter(Boolean);
                    } catch (_) {
                        return null;
                    }
                }
            });
            this._lspProviders.set(key, disposable as EditorLike);
        }
    }

    _registerLspDocumentSymbolProvider() {
        const languages = ['cpp', 'c'];
        for (const language of languages) {
            const key = `${language}:documentSymbol`;
            if (this._lspProviders.has(key)) continue;
            logInfo('[LSP] 注册文档符号提供器 (语言:', language, ')');
            const disposable = monaco.languages.registerDocumentSymbolProvider(language, {
                provideDocumentSymbols: async (model: LspModel | null) => {
                    try {
                        const lspReady = await this._ensureLspDocumentReady(model);
                        if (!lspReady) return [];
                        if (!this.lspClient) return [];
                        const uri = await this.getDocumentUriForModel(model);
                        if (!uri) return [];

                        const result = await this.lspClient.request('textDocument/documentSymbol', {
                            textDocument: { uri }
                        });
                        if (!Array.isArray(result)) return [];

                        const toRange = (range: { start: { line: number; character: number }; end: { line: number; character: number } }) => new monaco.Range(
                            (range.start?.line || 0) + 1,
                            (range.start?.character || 0) + 1,
                            (range.end?.line || 0) + 1,
                            (range.end?.character || 0) + 1
                        );

                        const kindMap: Record<number, unknown> = {
                            1: monaco.languages.SymbolKind.File,
                            2: monaco.languages.SymbolKind.Module,
                            3: monaco.languages.SymbolKind.Namespace,
                            4: monaco.languages.SymbolKind.Package,
                            5: monaco.languages.SymbolKind.Class,
                            6: monaco.languages.SymbolKind.Method,
                            7: monaco.languages.SymbolKind.Property,
                            8: monaco.languages.SymbolKind.Field,
                            9: monaco.languages.SymbolKind.Constructor,
                            10: monaco.languages.SymbolKind.Enum,
                            11: monaco.languages.SymbolKind.Interface,
                            12: monaco.languages.SymbolKind.Function,
                            13: monaco.languages.SymbolKind.Variable,
                            14: monaco.languages.SymbolKind.Constant,
                            15: monaco.languages.SymbolKind.String,
                            16: monaco.languages.SymbolKind.Number,
                            17: monaco.languages.SymbolKind.Boolean,
                            18: monaco.languages.SymbolKind.Array,
                            19: monaco.languages.SymbolKind.Object,
                            20: monaco.languages.SymbolKind.Key,
                            21: monaco.languages.SymbolKind.Null,
                            22: monaco.languages.SymbolKind.EnumMember,
                            23: monaco.languages.SymbolKind.Struct,
                            24: monaco.languages.SymbolKind.Event,
                            25: monaco.languages.SymbolKind.Operator,
                            26: monaco.languages.SymbolKind.TypeParameter
                        };

                        return result.filter(Boolean).map((sym) => ({
                            name: sym.name || '',
                            detail: sym.detail || '',
                            kind: kindMap[sym.kind as number] || monaco.languages.SymbolKind.Variable,
                            range: toRange((sym.range || sym.location?.range || { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }) as LSPRange),
                            selectionRange: toRange((sym.selectionRange || sym.range || { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }) as LSPRange),
                            children: Array.isArray(sym.children) ? sym.children.filter(Boolean).map((child: { name?: string; detail?: string; kind?: number; range?: LSPRange; selectionRange?: LSPRange; children?: unknown }) => ({
                                name: child.name || '',
                                detail: child.detail || '',
                                kind: kindMap[child.kind as number] || monaco.languages.SymbolKind.Variable,
                                range: toRange((child.range || { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }) as LSPRange),
                                selectionRange: toRange((child.selectionRange || child.range || { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }) as LSPRange)
                            })) : []
                        }));
                    } catch (_) {
                        return [];
                    }
                }
            });
            this._lspProviders.set(key, disposable as EditorLike);
        }
    }

    async getDocumentUriForModel(model: LspModel | null, filePathHint: string | null = null, fileNameHint: string | null = null) {
        if (!model || typeof monaco === 'undefined' || !monaco.Uri) {
            return '';
        }
        if (model.__oicppLspUri) {
            return model.__oicppLspUri;
        }
        const uri = model.uri && typeof model.uri.toString === 'function' ? model.uri.toString() : '';
        if (uri && uri.startsWith('file:')) {
            const cleaned = this._normalizeLspUri(uri);
            model.__oicppLspUri = cleaned;
            return cleaned;
        }

        const filePath = filePathHint || this.getModelFilePath(model);
        if (filePath) {
            const fileUri = this._buildCleanFileUri(filePath);
            model.__oicppLspUri = fileUri;
            return fileUri;
        }

        const workspaceRoot = this.getWorkspaceRootPath();
        const fileName = (fileNameHint || model.__oicppVirtualName || 'untitled.cpp').replace(/[\\/]/g, '_');
        let virtualPath = fileName;
        if (workspaceRoot) {
            if (window.electronAPI?.pathJoin) {
                virtualPath = await window.electronAPI.pathJoin(workspaceRoot, '.oicpp', 'lsp', fileName);
            } else {
                virtualPath = `${workspaceRoot}/.oicpp/lsp/${fileName}`;
            }
        }
        const fileUri = this._buildCleanFileUri(virtualPath);
        model.__oicppVirtualName = fileName;
        model.__oicppLspUri = fileUri;
        return fileUri;
    }

    _buildCleanFileUri(filePath: string) {
        const normalized = filePath.replace(/\\/g, '/');
        // Windows: file:///D:/path, Unix: file:///home/path
        if (/^[a-zA-Z]:/.test(normalized)) {
            return 'file:///' + normalized;
        }
        return 'file://' + (normalized.startsWith('/') ? '' : '/') + normalized;
    }

    _normalizeLspUri(uri: string) {
        if (/%3[Aa]/.test(uri)) {
            const decoded = decodeURIComponent(uri);
            if (decoded.startsWith('file:///')) {
                const pathPart = decoded.slice('file:///'.length);
                if (/^[a-zA-Z]:/.test(pathPart)) {
                    return 'file:///' + pathPart;
                }
            }
            return decoded;
        }
        return uri;
    }

    async openLspDocument(model: unknown, filePathHint: string | null = null, fileNameHint: string | null = null) {
        try {
            if (!this.lspClient || !model) return;

            const lspModel = model as LspModel;
            const languageId = lspModel.getLanguageId ? lspModel.getLanguageId() : 'cpp';
            if (languageId !== 'cpp' && languageId !== 'c') {
                return;
            }

            const text = lspModel.getValue ? lspModel.getValue() : '';
            const safety = this.assessLspDocumentSafety(text);
            if (!safety.safe) {
                if (this._lspDocuments.has(model as LspModel)) {
                    await this.closeLspDocument(model as LspModel);
                }
                this._bindLspModelLifecycle(model as LspModel);
                this._reportLspGuardedModel(model as LspModel, fileNameHint, safety);
                return;
            }
            this._lspGuardedModels.delete(model as object);
            this._lspGuardDetails.delete(model);

            await this.ensureLspReady();
            if (this._lspDocuments.has(model as LspModel)) {
                return;
            }
            const uri = await this.getDocumentUriForModel(model as LspModel | null, filePathHint, fileNameHint);
            if (!uri) return;
            const fileName = fileNameHint || (filePathHint ? filePathHint.split(/[\\/]/).pop() : 'untitled');

            const { compilerPath } = await this.getCompilerSettingsSnapshot();
            if (!compilerPath) {
                const notice = '编译器路径未设置，语法检查将找不到头文件，请先设置编译器路径。';
                if (window.oicppApp?.showMessage) {
                    window.oicppApp.showMessage(notice, 'warning');
                } else {
                    logWarn('[LSP] ' + notice);
                }
            }

            logInfo('[LSP] 打开文档:', fileName, 'uri:', uri.replace(/^file:\/\//, ''));
            const version = 1;
            const currentText = lspModel.getValue ? lspModel.getValue() : '';
            this._lspDocuments.set(model as LspModel, { uri, version, languageId });

            const didOpenResult = await this.lspClient.notify('textDocument/didOpen', {
                textDocument: { uri, languageId, version, text: currentText }
            });

            if (didOpenResult && didOpenResult.ok === false) {
                this._lspDocuments.delete(model as LspModel);
                logWarn('[LSP] didOpen 失败 (' + fileName + '):', didOpenResult.error || '未知错误');
                return;
            }

            // 发送 didSave 触发 clangd 进行完整的诊断分析
            try {
                await this.lspClient.notify('textDocument/didSave', {
                    textDocument: { uri }
                });
            } catch (_) {}

            this._bindLspModelLifecycle(model as LspModel);
        } catch (err) {
            logWarn('[LSP] 打开文档失败:', (err as { message?: string } | null | undefined)?.message || err);
        }
    }

    queueLspDidChange(model: LspModel | null) {
        if (!model || model.isDisposed?.()) return;
        const existing = this._lspChangeTimers.get(model);
        if (existing) {
            clearTimeout(existing);
        }
        const lineCount = model.getLineCount?.() || 0;
        const contentLength = model.getValueLength?.() || 0;
        // didChange sends the complete document. Give clangd time to settle
        // after a large paste instead of queuing multiple full parses.
        const delay = contentLength >= 100000 || lineCount >= 1000
            ? 700
            : (contentLength >= 15000 || lineCount >= 150 ? 350 : 150);
        const timer = setTimeout(async () => {
            this._lspChangeTimers.delete(model);
            if (model.isDisposed?.()) return;

            const safety = this.assessLspDocumentSafety(model.getValue ? model.getValue() : '');
            if (!safety.safe) {
                if (this._lspDocuments.has(model)) {
                    await this.closeLspDocument(model);
                }
                this._reportLspGuardedModel(model, null, safety);
                return;
            }

            if (!this._lspDocuments.has(model)) {
                await this.openLspDocument(model);
                return;
            }
            this.sendLspDidChange(model);
        }, delay);
        this._lspChangeTimers.set(model, timer);
    }

    async sendLspDidChange(model: LspModel | null) {
        if (!model || model.isDisposed?.()) return;
        const safety = this.assessLspDocumentSafety(model.getValue ? model.getValue() : '');
        if (!safety.safe) {
            this._lspChangePending.delete(model);
            if (this._lspDocuments.has(model)) {
                await this.closeLspDocument(model);
            }
            this._reportLspGuardedModel(model, null, safety);
            return;
        }
        if (this._lspChangeInFlight.has(model)) {
            this._lspChangePending.add(model);
            return;
        }
        try {
            if (!this.lspClient) return;
            const entry = this._lspDocuments.get(model);
            if (!entry) return;
            this._lspChangeInFlight.add(model);
            entry.version = (entry.version as number) + 1;
            const result = await this.lspClient.notify('textDocument/didChange', {
                textDocument: { uri: entry.uri, version: entry.version },
                contentChanges: [{ text: model.getValue() }]
            });
            if (result && result.ok === false) {
                logWarn('[LSP] didChange 失败:', result.error || '未知错误');
            }
        } catch (err) {
            logWarn('[LSP] 文档变更失败:', (err as { message?: string } | null | undefined)?.message || err);
        } finally {
            this._lspChangeInFlight.delete(model);
            if (this._lspChangePending.delete(model) && !model.isDisposed?.() && this._lspDocuments.has(model)) {
                this.queueLspDidChange(model);
            }
        }
    }

    async closeLspDocument(model: LspModel | null) {
        try {
            if (!this.lspClient || !model) return;
            const entry = this._lspDocuments.get(model);
            if (!entry) return;
            this._lspDocuments.delete(model);
            const timer = this._lspChangeTimers.get(model);
            if (timer) {
                clearTimeout(timer);
                this._lspChangeTimers.delete(model);
            }
            logInfo('[LSP] 关闭文档:', (entry.uri as string).replace(/^file:\/\//, ''));
            await this.lspClient.notify('textDocument/didClose', {
                textDocument: { uri: entry.uri }
            });
            if (typeof monaco !== 'undefined' && monaco.editor) {
                monaco.editor.setModelMarkers(model, this.lspMarkerOwner as unknown[], []);
            }
        } catch (err) {
            logWarn('[LSP] 关闭文档失败:', (err as { message?: string } | null | undefined)?.message || err);
        }
    }

    getLineHeightValue(fontSize: unknown, lineHeightSetting: unknown): number {
        const parsedLineHeight = parseInt(lineHeightSetting as string, 10);
        if (!Number.isNaN(parsedLineHeight) && parsedLineHeight > 0) {
            return parsedLineHeight;
        }
        const parsedFontSize = parseInt(fontSize as string, 10);
        const safeFontSize = Number.isNaN(parsedFontSize) || parsedFontSize <= 0 ? 14 : parsedFontSize;
        return Math.round(safeFontSize * 1.4);
    }

    normalizeThemeKey(theme: unknown): string {
        const raw = (typeof theme === 'string' && theme.trim()) ? theme.trim() : 'dark';
        return raw;
    }

    resolveSyntaxTokenValue(raw: Record<string, unknown> | null | undefined, key: string, legacyKeys: string[] = []): unknown {
        if (!raw || typeof raw !== 'object') {
            return undefined;
        }
        const candidates = [key, ...legacyKeys];
        for (const candidate of candidates) {
            if (Object.prototype.hasOwnProperty.call(raw, candidate)) {
                return raw[candidate];
            }
        }
        return undefined;
    }

    getSyntaxTokenKeys() {
        return [
            'keyword',
            'string',
            'number',
            'type',
            'function',
            'class',
            'comment',
            'namespace',
            'preprocessor',
            'operator',
            'punctuation',
            'pointer',
            'variable'
        ];
    }

    getDefaultSyntaxColors(theme: unknown = 'dark') {
        const themeKey = this.normalizeThemeKey(theme);
        const presets: Record<string, Record<string, string>> = {
            dark: {
                keyword: '#c586c0',
                string: '#ce9178',
                number: '#b5cea8',
                type: '#4ec9b0',
                function: '#dcdcaa',
                class: '#4ec9b0',
                comment: '#6a9955',
                namespace: '#4fc1ff',
                preprocessor: '#c586c0',
                operator: '#d4d4d4',
                punctuation: '#d4d4d4',
                pointer: '#d4d4d4',
                variable: '#9cdcfe'
            },
            light: {
                keyword: '#0000ff',
                string: '#a31515',
                number: '#098658',
                type: '#267f99',
                function: '#795e26',
                class: '#267f99',
                comment: '#008000',
                namespace: '#0451a5',
                preprocessor: '#0000ff',
                operator: '#000000',
                punctuation: '#000000',
                pointer: '#001080',
                variable: '#001080'
            },
            monokai: {
                keyword: '#f92672',
                string: '#e6db74',
                number: '#ae81ff',
                type: '#66d9ef',
                function: '#a6e22e',
                class: '#a6e22e',
                comment: '#75715e',
                namespace: '#66d9ef',
                preprocessor: '#f92672',
                operator: '#f8f8f2',
                punctuation: '#f8f8f2',
                pointer: '#fd971f',
                variable: '#f8f8f2'
            },
            'github-light': {
                keyword: '#d73a49',
                string: '#032f62',
                number: '#005cc5',
                type: '#6f42c1',
                function: '#6f42c1',
                class: '#6f42c1',
                comment: '#6a737d',
                namespace: '#005cc5',
                preprocessor: '#d73a49',
                operator: '#24292e',
                punctuation: '#24292e',
                pointer: '#e36209',
                variable: '#24292e'
            },
            'github-dark': {
                keyword: '#ff7b72',
                string: '#a5d6ff',
                number: '#79c0ff',
                type: '#d2a8ff',
                function: '#d2a8ff',
                class: '#d2a8ff',
                comment: '#6a737d',
                namespace: '#79c0ff',
                preprocessor: '#ff7b72',
                operator: '#e6edf3',
                punctuation: '#e6edf3',
                pointer: '#ffa657',
                variable: '#c9d1d9'
            },
            'solarized-light': {
                keyword: '#859900',
                string: '#2aa198',
                number: '#d33682',
                type: '#b58900',
                function: '#b58900',
                class: '#b58900',
                comment: '#93a1a1',
                namespace: '#268bd2',
                preprocessor: '#859900',
                operator: '#586e75',
                punctuation: '#586e75',
                pointer: '#cb4b16',
                variable: '#657b83'
            },
            'solarized-dark': {
                keyword: '#859900',
                string: '#2aa198',
                number: '#d33682',
                type: '#b58900',
                function: '#b58900',
                class: '#b58900',
                comment: '#586e75',
                namespace: '#268bd2',
                preprocessor: '#859900',
                operator: '#93a1a1',
                punctuation: '#93a1a1',
                pointer: '#cb4b16',
                variable: '#93a1a1'
            },
            dracula: {
                keyword: '#ff79c6',
                string: '#f1fa8c',
                number: '#bd93f9',
                type: '#8be9fd',
                function: '#50fa7b',
                class: '#50fa7b',
                comment: '#6272a4',
                namespace: '#8be9fd',
                preprocessor: '#ff79c6',
                operator: '#f8f8f2',
                punctuation: '#f8f8f2',
                pointer: '#ffb86c',
                variable: '#f8f8f2'
            }
        };
        return { ...(presets[themeKey] || presets.dark) };
    }

    getDefaultSyntaxStyles() {
        const styles: Record<string, { bold: boolean; italic: boolean }> = {};
        this.getSyntaxTokenKeys().forEach((key) => {
            styles[key] = { bold: false, italic: false };
        });
        styles.comment.italic = true;
        return styles;
    }

    normalizeSyntaxColors(raw: unknown, theme: unknown = 'dark'): Record<string, string> {
        const defaults = this.getDefaultSyntaxColors(theme);
        const normalized = { ...defaults };
        if (raw && typeof raw === 'object') {
            Object.keys(defaults).forEach((key) => {
                const legacyKeys = key === 'variable' ? ['localVariable', 'globalVariable'] : [];
                const value = this.resolveSyntaxTokenValue(raw as Record<string, unknown>, key, legacyKeys);
                if (typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.trim())) {
                    normalized[key] = value.trim().toLowerCase();
                }
            });
        }
        return normalized;
    }

    normalizeSyntaxStyles(raw: unknown) {
        const defaults = this.getDefaultSyntaxStyles();
        const normalized = JSON.parse(JSON.stringify(defaults));
        if (raw && typeof raw === 'object') {
            Object.keys(defaults).forEach((key) => {
                const legacyKeys = key === 'variable' ? ['localVariable', 'globalVariable'] : [];
                const value = this.resolveSyntaxTokenValue(raw as Record<string, unknown>, key, legacyKeys);
                if (value && typeof value === 'object') {
                    normalized[key].bold = !!(value as { bold?: unknown }).bold;
                    normalized[key].italic = !!(value as { italic?: unknown }).italic;
                }
            });
        }
        return normalized;
    }

    normalizeSyntaxColorsByTheme(raw: unknown) {
        const normalized: Record<string, Record<string, string>> = {};
        if (!raw || typeof raw !== 'object') {
            return normalized;
        }
        Object.keys(raw as Record<string, unknown>).forEach((themeKey) => {
            if (!(raw as Record<string, unknown>)[themeKey] || typeof (raw as Record<string, unknown>)[themeKey] !== 'object') {
                return;
            }
            const key = this.normalizeThemeKey(themeKey);
            normalized[key] = this.normalizeSyntaxColors((raw as Record<string, unknown>)[themeKey], key);
        });
        return normalized;
    }

    toMonacoColorHex(color: unknown, fallback = 'C586C0'): string {
        if (typeof color !== 'string') {
            return fallback;
        }
        const normalized = color.trim();
        if (!/^#[0-9a-fA-F]{6}$/.test(normalized)) {
            return fallback;
        }
        return normalized.slice(1).toUpperCase();
    }

    toMonacoFontStyle(styleConfig: { italic?: unknown; bold?: unknown } | null | undefined) {
        if (!styleConfig || typeof styleConfig !== 'object') {
            return '';
        }
        const segments = [] as unknown[];
        if (styleConfig.italic) segments.push('italic');
        if (styleConfig.bold) segments.push('bold');
        return segments.join(' ');
    }

    buildSyntaxColorRules(syntaxColors: unknown, syntaxStyles: unknown, theme: unknown = 'dark') {
        const colors = this.normalizeSyntaxColors(syntaxColors, theme);
        const styles = this.normalizeSyntaxStyles(syntaxStyles);
        const cppBuiltinTypeKeywords = [
            'bool', 'char', 'char8_t', 'char16_t', 'char32_t', 'double', 'float', 'int', 'long', 'short',
            'signed', 'unsigned', 'void', 'wchar_t', 'size_t', 'ssize_t', 'ptrdiff_t'
        ];

        const makeRule = (token: string, colorKey: string) => {
            const rule: { token: string; foreground: string; fontStyle?: string } = {
                token,
                foreground: this.toMonacoColorHex(colors[colorKey])
            };
            const fontStyle = this.toMonacoFontStyle(styles[colorKey]);
            if (fontStyle) {
                rule.fontStyle = fontStyle;
            }
            return rule;
        };

        const cppTypeKeywordRules = cppBuiltinTypeKeywords.map((keyword) => ({
            token: `keyword.${keyword}`,
            foreground: this.toMonacoColorHex(colors.type),
            ...(this.toMonacoFontStyle(styles.type) ? { fontStyle: this.toMonacoFontStyle(styles.type) } : {})
        }));
        return [
            makeRule('keyword', 'keyword'),
            makeRule('keyword.control', 'keyword'),
            makeRule('keyword.operator', 'keyword'),
            makeRule('keyword.directive', 'preprocessor'),
            makeRule('meta.preprocessor', 'preprocessor'),
            makeRule('preprocessor', 'preprocessor'),
            ...cppTypeKeywordRules,
            makeRule('string', 'string'),
            makeRule('string.escape', 'string'),
            makeRule('number', 'number'),
            makeRule('constant.numeric', 'number'),
            makeRule('type', 'type'),
            makeRule('type.identifier', 'type'),
            makeRule('entity.name.type', 'type'),
            makeRule('entity.name.type.class', 'class'),
            makeRule('entity.name.class', 'class'),
            makeRule('support.class', 'class'),
            makeRule('class', 'class'),
            makeRule('entity.name.namespace', 'namespace'),
            makeRule('namespace', 'namespace'),
            makeRule('support.type', 'type'),
            makeRule('entity.name.function', 'function'),
            makeRule('entity.name.function.constructor', 'function'),
            makeRule('support.function', 'function'),
            makeRule('support.function.builtin', 'function'),
            makeRule('function', 'function'),
            makeRule('operator', 'operator'),
            makeRule('delimiter', 'punctuation'),
            makeRule('delimiter.parenthesis', 'punctuation'),
            makeRule('delimiter.square', 'punctuation'),
            makeRule('delimiter.curly', 'punctuation'),
            makeRule('operator.pointer', 'pointer'),
            makeRule('pointer', 'pointer'),
            makeRule('variable', 'variable'),
            makeRule('variable.local', 'variable'),
            makeRule('variable.global', 'variable'),
            makeRule('localVar', 'variable'),
            makeRule('globalVar', 'variable'),
            makeRule('comment', 'comment')
        ];
    }

    buildSemanticTokenColors(colors: Record<string, string>, styles: unknown) {
        const styleMap = this.normalizeSyntaxStyles(styles);
        const withStyle = (colorKey: string, styleKey: string) => {
            const base = colors[colorKey];
            if (!base) return undefined;
            const fontStyle = this.toMonacoFontStyle(styleMap[styleKey] || styleMap[colorKey]);
            return fontStyle ? { foreground: base, fontStyle } : base;
        };
        return {
            namespace: withStyle('namespace', 'namespace'),
            type: withStyle('type', 'type'),
            'type.defaultLibrary': withStyle('type', 'type'),
            class: withStyle('class', 'class'),
            struct: withStyle('class', 'class'),
            interface: withStyle('class', 'class'),
            enum: withStyle('type', 'type'),
            typeParameter: withStyle('type', 'type'),
            parameter: withStyle('variable', 'variable'),
            variable: withStyle('variable', 'variable'),
            property: withStyle('variable', 'variable'),
            enumMember: withStyle('variable', 'variable'),
            function: withStyle('function', 'function'),
            method: withStyle('function', 'function'),
            macro: withStyle('preprocessor', 'preprocessor'),
            keyword: withStyle('keyword', 'keyword'),
            comment: withStyle('comment', 'comment'),
            string: withStyle('string', 'string'),
            number: withStyle('number', 'number'),
            operator: withStyle('operator', 'operator'),
            decorator: withStyle('preprocessor', 'preprocessor')
        };
    }

    updatePreprocessorLineDecorations(editor: EditorLike | null, enabled: unknown, color: string | null | undefined) {
        if (!editor || typeof monaco === 'undefined') return;
        const target: EditorLike = editor.getModifiedEditor ? editor.getModifiedEditor() : editor;
        const model = target.getModel?.();
        if (!model) return;

        target.__unifiedPreprocessorEnabled = !!enabled;
        target.__unifiedPreprocessorColor = color || '#c586c0';
        const container = target.getDomNode?.()?.closest?.('.monaco-editor-container');
        if (container) {
            (container as HTMLElement).style.setProperty('--oicpp-preprocessor-color', target.__unifiedPreprocessorColor as string);
        }

        const decorations = [] as unknown[];
        if (target.__unifiedPreprocessorEnabled) {
            for (let line = 1; line <= model.getLineCount(); line++) {
                const text = model.getLineContent(line);
                const marker = text.search(/\S/);
                if (marker < 0 || text[marker] !== '#') continue;
                decorations.push({
                    range: new monaco.Range(line, marker + 1, line, model.getLineMaxColumn(line)),
                    options: { inlineClassName: 'oicpp-unified-preprocessor' }
                });
            }
        }
        target.__preprocessorLineDecorations = (target.deltaDecorations as (o: unknown[], n: unknown[]) => unknown[])(
            target.__preprocessorLineDecorations as unknown[] || [],
            decorations
        );

        if (!target.__preprocessorColorListener) {
            target.__preprocessorColorListener = model.onDidChangeContent(() => {
                this.updatePreprocessorLineDecorations(
                    target,
                    target.__unifiedPreprocessorEnabled,
                    target.__unifiedPreprocessorColor
                );
            });
            target.onDidDispose?.(() => {
                target.__preprocessorColorListener?.dispose?.();
                target.__preprocessorColorListener = null;
            });
        }
    }

    getThemeSyntaxOverride(theme: unknown, syntaxSettings: { syntaxColorsByTheme?: unknown; syntaxFontStyles?: unknown; syntaxColors?: unknown } = {}) {
        const themeKey = this.normalizeThemeKey(theme);
        const hasColorByThemeInPayload = !!(syntaxSettings && syntaxSettings.syntaxColorsByTheme !== undefined);
        const hasGlobalStyleInPayload = !!(syntaxSettings && syntaxSettings.syntaxFontStyles !== undefined);

        if (hasColorByThemeInPayload) {
            this.syntaxColorsByTheme = this.normalizeSyntaxColorsByTheme(syntaxSettings.syntaxColorsByTheme);
        }
        if (hasGlobalStyleInPayload) {
            this.syntaxStyles = this.normalizeSyntaxStyles(syntaxSettings.syntaxFontStyles);
        }

        let colors = this.getDefaultSyntaxColors(themeKey);
        if (this.syntaxColorsByTheme && Object.prototype.hasOwnProperty.call(this.syntaxColorsByTheme, themeKey)) {
            colors = this.normalizeSyntaxColors(this.syntaxColorsByTheme[themeKey], themeKey);
        } else if (!hasColorByThemeInPayload && syntaxSettings && syntaxSettings.syntaxColors && typeof syntaxSettings.syntaxColors === 'object') {
            colors = this.normalizeSyntaxColors(syntaxSettings.syntaxColors, themeKey);
        }

        let styles = this.getDefaultSyntaxStyles();
        if (this.syntaxStyles && typeof this.syntaxStyles === 'object' && Object.keys(this.syntaxStyles).length > 0) {
            styles = this.normalizeSyntaxStyles(this.syntaxStyles);
        } else if (!hasGlobalStyleInPayload && syntaxSettings && syntaxSettings.syntaxFontStyles && typeof syntaxSettings.syntaxFontStyles === 'object') {
            styles = this.normalizeSyntaxStyles(syntaxSettings.syntaxFontStyles);
        }

        return { colors, styles };
    }

    getBaseMonacoThemeName(theme: unknown): string {
        const selectedTheme = this.normalizeThemeKey(theme);
        if (selectedTheme === 'light') return 'oicpp-light';
        if (selectedTheme === 'dark') return 'oicpp-dark';
        return `oicpp-${selectedTheme}`;
    }

    resolveMonacoTheme(theme: unknown, syntaxSettings: { syntaxColorsByTheme?: unknown; syntaxFontStyles?: unknown; syntaxColors?: unknown } = {}) {
        const baseTheme = this.getBaseMonacoThemeName(theme);
        if (typeof monaco === 'undefined' || !monaco.editor) {
            return baseTheme;
        }

        const normalized = this.getThemeSyntaxOverride(theme, syntaxSettings);
        const customThemeName = `${baseTheme}-custom`;
        const themePreset = this.getThemePreset(theme);
        try {
            monaco.editor.defineTheme(customThemeName, {
                base: themePreset.base,
                inherit: true,
                rules: [
                    ...(Array.isArray(themePreset.rules) ? themePreset.rules : []),
                    ...this.buildSyntaxColorRules(normalized.colors, normalized.styles, theme)
                ],
                semanticTokenColors: this.buildSemanticTokenColors(normalized.colors, normalized.styles),
                colors: themePreset.colors || {}
            });
            return customThemeName;
        } catch (err) {
            logWarn('定义自定义语法配色主题失败:', err);
            return baseTheme;
        }
    }

    getThemePreset(theme: unknown) {
        const selectedTheme = (typeof theme === 'string' && theme.trim()) ? theme.trim() : 'dark';
        switch (selectedTheme) {
            case 'light':
                return {
                    base: 'vs',
                    rules: [],
                    colors: {
                        'editor.background': '#FFFFFF',
                        'editor.foreground': '#000000',
                        'editor.selectionBackground': '#57A1FF99',
                        'editor.inactiveSelectionBackground': '#ADD6FFB3',
                        'editor.selectionForeground': '#000000',
                        'editor.selectionHighlightBackground': '#ADD6FF99',
                        'editor.wordHighlightStrongBackground': '#ADD6FF66',
                        'editor.lineHighlightBackground': '#E9F2FF',
                        'editorCursor.foreground': '#000000',
                        'editorIndentGuide.background': '#00000022',
                        'editorIndentGuide.activeBackground': '#0b216f66',
                        'editorIndentGuide.background1': '#00000022',
                        'editorIndentGuide.background2': '#00000022',
                        'editorIndentGuide.activeBackground1': '#0b216f66',
                        'editorIndentGuide.activeBackground2': '#0b216f66',
                        'editorBracketPairGuide.background1': '#5c6bc05a',
                        'editorBracketPairGuide.background2': '#42a5f55a',
                        'editorBracketPairGuide.background3': '#26a69a5a',
                        'editorBracketPairGuide.background4': '#9ccc655a',
                        'editorBracketPairGuide.background5': '#ffa7265a',
                        'editorBracketPairGuide.background6': '#ab47bc5a',
                        'editorBracketPairGuide.activeBackground1': '#1e3a8a',
                        'editorBracketPairGuide.activeBackground2': '#0d47a1',
                        'editorBracketPairGuide.activeBackground3': '#01579b',
                        'editorBracketPairGuide.activeBackground4': '#004d40',
                        'editorBracketPairGuide.activeBackground5': '#e65100',
                        'editorBracketPairGuide.activeBackground6': '#4a148c'
                    }
                };
            case 'monokai':
                return {
                    base: 'vs-dark',
                    rules: [
                        { token: 'comment', foreground: '75715e' },
                        { token: 'keyword', foreground: 'f92672' },
                        { token: 'string', foreground: 'e6db74' },
                        { token: 'number', foreground: 'ae81ff' },
                        { token: 'type', foreground: '66d9ef' },
                        { token: 'class', foreground: 'a6e22e' },
                        { token: 'function', foreground: 'a6e22e' }
                    ],
                    colors: {
                        'editor.background': '#272822',
                        'editor.foreground': '#f8f8f2',
                        'editorCursor.foreground': '#f8f8f0',
                        'editor.selectionBackground': '#49483e',
                        'editor.lineHighlightBackground': '#3e3d32',
                        'editorIndentGuide.background': '#464741',
                        'editorIndentGuide.activeBackground': '#75715e'
                    }
                };
            case 'github-light':
                return {
                    base: 'vs',
                    rules: [
                        { token: 'comment', foreground: '6a737d' },
                        { token: 'keyword', foreground: 'd73a49' },
                        { token: 'string', foreground: '032f62' },
                        { token: 'number', foreground: '005cc5' },
                        { token: 'type', foreground: '6f42c1' }
                    ],
                    colors: {
                        'editor.background': '#ffffff',
                        'editor.foreground': '#24292e',
                        'editorCursor.foreground': '#24292e',
                        'editor.selectionBackground': '#0366d625',
                        'editor.lineHighlightBackground': '#f6f8fa',
                        'editorIndentGuide.background': '#d1d5da',
                        'editorIndentGuide.activeBackground': '#959da5'
                    }
                };
            case 'github-dark':
                return {
                    base: 'vs-dark',
                    rules: [
                        { token: 'comment', foreground: '6a737d' },
                        { token: 'keyword', foreground: 'ff7b72' },
                        { token: 'string', foreground: 'a5d6ff' },
                        { token: 'number', foreground: '79c0ff' },
                        { token: 'type', foreground: 'd2a8ff' }
                    ],
                    colors: {
                        'editor.background': '#24292e',
                        'editor.foreground': '#e1e4e8',
                        'editorCursor.foreground': '#e1e4e8',
                        'editor.selectionBackground': '#3392FF44',
                        'editor.lineHighlightBackground': '#2b3036',
                        'editorIndentGuide.background': '#444d56',
                        'editorIndentGuide.activeBackground': '#6a737d'
                    }
                };
            case 'solarized-light':
                return {
                    base: 'vs',
                    rules: [
                        { token: 'comment', foreground: '93a1a1' },
                        { token: 'keyword', foreground: '859900' },
                        { token: 'string', foreground: '2aa198' },
                        { token: 'number', foreground: 'd33682' },
                        { token: 'type', foreground: 'b58900' }
                    ],
                    colors: {
                        'editor.background': '#fdf6e3',
                        'editor.foreground': '#657b83',
                        'editorCursor.foreground': '#657b83',
                        'editor.selectionBackground': '#eee8d5',
                        'editor.lineHighlightBackground': '#eee8d5',
                        'editorIndentGuide.background': '#93a1a155',
                        'editorIndentGuide.activeBackground': '#586e75'
                    }
                };
            case 'solarized-dark':
                return {
                    base: 'vs-dark',
                    rules: [
                        { token: 'comment', foreground: '586e75' },
                        { token: 'keyword', foreground: '859900' },
                        { token: 'string', foreground: '2aa198' },
                        { token: 'number', foreground: 'd33682' },
                        { token: 'type', foreground: 'b58900' }
                    ],
                    colors: {
                        'editor.background': '#002b36',
                        'editor.foreground': '#839496',
                        'editorCursor.foreground': '#839496',
                        'editor.selectionBackground': '#073642',
                        'editor.lineHighlightBackground': '#073642',
                        'editorIndentGuide.background': '#586e7555',
                        'editorIndentGuide.activeBackground': '#93a1a1'
                    }
                };
            case 'dracula':
                return {
                    base: 'vs-dark',
                    rules: [
                        { token: 'comment', foreground: '6272a4' },
                        { token: 'keyword', foreground: 'ff79c6' },
                        { token: 'string', foreground: 'f1fa8c' },
                        { token: 'number', foreground: 'bd93f9' },
                        { token: 'type', foreground: '8be9fd' },
                        { token: 'class', foreground: '50fa7b' },
                        { token: 'function', foreground: '50fa7b' }
                    ],
                    colors: {
                        'editor.background': '#282a36',
                        'editor.foreground': '#f8f8f2',
                        'editorCursor.foreground': '#f8f8f0',
                        'editor.selectionBackground': '#44475a',
                        'editor.lineHighlightBackground': '#44475a',
                        'editorIndentGuide.background': '#6272a4',
                        'editorIndentGuide.activeBackground': '#f8f8f2'
                    }
                };
            case 'dark':
            default:
                return {
                    base: 'vs-dark',
                    rules: [],
                    colors: {
                        'editorIndentGuide.background': '#ffffff25',
                        'editorIndentGuide.activeBackground': '#ffffff55',
                        'editorBracketPairGuide.background1': '#90caf925',
                        'editorBracketPairGuide.background2': '#ffcc8025',
                        'editorBracketPairGuide.background3': '#ce93d825',
                        'editorBracketPairGuide.background4': '#80cbc425',
                        'editorBracketPairGuide.background5': '#f48fb125',
                        'editorBracketPairGuide.background6': '#a5d6a725',
                        'editorBracketPairGuide.activeBackground1': '#90caf955',
                        'editorBracketPairGuide.activeBackground2': '#ffcc8055',
                        'editorBracketPairGuide.activeBackground3': '#ce93d855',
                        'editorBracketPairGuide.activeBackground4': '#80cbc455',
                        'editorBracketPairGuide.activeBackground5': '#f48fb155',
                        'editorBracketPairGuide.activeBackground6': '#a5d6a755'
                    }
                };
        }
    }

    updateIndentGuideTone(themeName: unknown) {
        if (typeof document === 'undefined') {
            return;
        }
        const isLightTheme = typeof themeName === 'string' && themeName.toLowerCase().includes('light');
        if (isLightTheme) {
            document.body.setAttribute('data-strong-indent-guides', '');
        } else {
            document.body.removeAttribute('data-strong-indent-guides');
        }
    }

    async waitForMonaco() {
        return new Promise<void>((resolve) => {
            const checkMonaco = () => {
                if (typeof monaco !== 'undefined') {
                    resolve();
                } else {
                    setTimeout(checkMonaco, 100);
                }
            };
            checkMonaco();
        });
    }

    registerCppSemanticHighlightingProviders() {
        try {
            if (typeof monaco === 'undefined' || !monaco.languages || !monaco.languages.registerDocumentSemanticTokensProvider) {
                return;
            }

            if (Array.isArray(this._lspSemanticProviders) && this._lspSemanticProviders.length > 0) {
                return;
            }
            if (!this.lspClient) {
                return;
            }
            const legend = this.lspClient.getSemanticTokensLegend();
            const tokenLegend = legend as { tokenTypes?: unknown[]; tokenModifiers?: unknown[] } | undefined;
            if (!tokenLegend || !Array.isArray(tokenLegend.tokenTypes)) {
                return;
            }

            const provider = {
                getLegend: () => legend,
                provideDocumentSemanticTokens: async (model: LspModel | null, _lastResultId: unknown, cancellationToken: { isCancellationRequested?: boolean } | undefined) => {
                    try {
                        if (!model || (model as LspModel).isDisposed?.() || cancellationToken?.isCancellationRequested) {
                            return null;
                        }
                        const lspReady = await this._ensureLspDocumentReady(model);
                        if (!lspReady || !this.lspClient || (model as LspModel).isDisposed?.() || cancellationToken?.isCancellationRequested) {
                            return null;
                        }
                        const uri = await this.getDocumentUriForModel(model);
                        if (!uri || (model as LspModel).isDisposed?.() || cancellationToken?.isCancellationRequested) {
                            return null;
                        }
                        const modelVersion = (model as LspModel).getVersionId?.();
                        const result = await this.lspClient.request('textDocument/semanticTokens/full', {
                            textDocument: { uri }
                        });
                        // A large paste can make clangd complete an older request
                        // after the model changed. Do not paint stale token data.
                        const tokenResult = result as { data?: unknown[]; resultId?: unknown } | undefined;
                        if ((model as LspModel).isDisposed?.() || cancellationToken?.isCancellationRequested
                            || (modelVersion !== undefined && (model as LspModel).getVersionId?.() !== modelVersion)) {
                            return null;
                        }
                        if (!tokenResult || !Array.isArray(tokenResult.data)) {
                            return { data: new Uint32Array(), resultId: tokenResult?.resultId || null };
                        }
                        return { data: new Uint32Array(tokenResult.data as number[]), resultId: tokenResult.resultId || null };
                    } catch (_) {
                        return { data: new Uint32Array(), resultId: null };
                    }
                },
                releaseDocumentSemanticTokens: () => {}
            };

            const cppDisposable = monaco.languages.registerDocumentSemanticTokensProvider('cpp', provider);
            const cDisposable = monaco.languages.registerDocumentSemanticTokensProvider('c', provider);
            this._lspSemanticProviders = [cppDisposable, cDisposable];
        } catch (error) {
            logWarn('注册 C/C++ 语义高亮提供器失败:', error);
        }
    }

    getDefaultKeybindings() {
        const isMacPlatform = (() => {
            try {
                const platform = String(window.process?.platform || navigator?.platform || '').toLowerCase();
                return platform.includes('darwin') || platform.includes('mac');
            } catch (_) {
                return false;
            }
        })();

        return {
            formatCode: 'Alt+Shift+S',
            showFunctionPicker: 'Ctrl+Shift+G',
            markdownPreview: 'Ctrl+Shift+V',
            renameSymbol: 'F2',
            deleteLine: 'Ctrl+D',
            duplicateLine: 'Ctrl+E',
            moveLineUp: 'Ctrl+Shift+Up',
            moveLineDown: 'Ctrl+Shift+Down',
            copy: 'Ctrl+C',
            paste: 'Ctrl+V',
            cut: 'Ctrl+X',
            compileCode: 'F9',
            runCode: 'F10',
            compileAndRun: isMacPlatform ? 'Ctrl+F11' : 'F11',
            toggleDebug: 'F5',
            debugContinue: 'F6',
            debugStepOver: 'F7',
            debugStepInto: 'F8',
            debugStepOut: 'Shift+F8',
            cloudCompile: 'F12',
            openTerminal: 'Ctrl+`',
            runAllSamples: isMacPlatform ? 'Ctrl+Shift+F11' : 'Ctrl+F11'
        };
    }

    getEditableKeybindingKeys() {
        return [
            'formatCode',
            'showFunctionPicker',
            'markdownPreview',
            'renameSymbol',
            'deleteLine',
            'duplicateLine',
            'moveLineUp',
            'moveLineDown',
            'compileCode',
            'runCode',
            'compileAndRun',
            'toggleDebug',
            'debugContinue',
            'debugStepOver',
            'debugStepInto',
            'debugStepOut',
            'cloudCompile',
            'openTerminal',
            'runAllSamples'
        ];
    }

    normalizeKeybindings(raw: unknown): Record<string, string> {
        const defaults = this.getDefaultKeybindings();
        const normalized: Record<string, string> = { ...defaults };
        const editableKeys = new Set(this.getEditableKeybindingKeys());
        if (raw && typeof raw === 'object') {
            Object.keys(defaults).forEach((key) => {
                if (!editableKeys.has(key)) {
                    return;
                }
                const candidate = (raw as Record<string, unknown>)[key];
                if (typeof candidate === 'string' && candidate.trim()) {
                    normalized[key] = candidate.trim();
                }
            });
        }
        return normalized;
    }

    loadKeybindingsFromSettings(allSettings: Record<string, unknown> = {}) {
        this.keybindings = this.normalizeKeybindings(allSettings?.keybindings);
        if (this._keybindingParseCache instanceof Map) {
            this._keybindingParseCache.clear();
        }
    }

    resolveKeybinding(action: unknown): string | null {
        if (!action) return null;
        return (this.keybindings && this.keybindings[action as string]) || this.defaultKeybindings[action as string] || null;
    }

    parseKeybindingCombo(combo: string): { ctrlOrCmd: boolean; shift: boolean; alt: boolean; keyLower: string; codeLower: string; keyCode: number | null } | null {
        if (!combo || typeof combo !== 'string') return null;
        const cacheKey = `parse:${combo}`;
        if (this._keybindingParseCache?.has(cacheKey)) {
            return (this._keybindingParseCache.get(cacheKey) || null) as { ctrlOrCmd: boolean; shift: boolean; alt: boolean; keyLower: string; codeLower: string; keyCode: number | null } | null;
        }

        const parts = combo.split('+').map(p => p.trim()).filter(Boolean);
        const result: { ctrlOrCmd: boolean; shift: boolean; alt: boolean; keyLower: string; codeLower: string; keyCode: number | null } = {
            ctrlOrCmd: false,
            shift: false,
            alt: false,
            keyLower: '',
            codeLower: '',
            keyCode: null
        };

        const mapToMonacoKeyCode = (token: string): number | null => {
            if (typeof monaco === 'undefined' || !monaco.KeyCode) return null;
            const upper = token.toUpperCase();
            if (upper.length === 1 && upper >= 'A' && upper <= 'Z') {
                result.keyLower = upper.toLowerCase();
                result.codeLower = `key${upper.toLowerCase()}`;
                return monaco.KeyCode[`Key${upper}`] as number;
            }
            if (/^[0-9]$/.test(token)) {
                result.keyLower = token;
                result.codeLower = `digit${token}`;
                return monaco.KeyCode[`Digit${token}`] as number;
            }
            if (/^F([1-9]|1[0-2])$/i.test(token)) {
                const number = token.replace(/[^0-9]/g, '');
                result.keyLower = `f${number}`;
                result.codeLower = `f${number}`;
                return monaco.KeyCode[`F${number}`] as number;
            }

            const specialMap: Record<string, { code: number; key: string }> = {
                'UP': { code: monaco.KeyCode.UpArrow, key: 'arrowup' },
                'DOWN': { code: monaco.KeyCode.DownArrow, key: 'arrowdown' },
                'LEFT': { code: monaco.KeyCode.LeftArrow, key: 'arrowleft' },
                'RIGHT': { code: monaco.KeyCode.RightArrow, key: 'arrowright' },
                'ENTER': { code: monaco.KeyCode.Enter, key: 'enter' },
                'RETURN': { code: monaco.KeyCode.Enter, key: 'enter' },
                'ESC': { code: monaco.KeyCode.Escape, key: 'escape' },
                'ESCAPE': { code: monaco.KeyCode.Escape, key: 'escape' },
                'SPACE': { code: monaco.KeyCode.Space, key: ' ' },
                'TAB': { code: monaco.KeyCode.Tab, key: 'tab' },
                'BACKSPACE': { code: monaco.KeyCode.Backspace, key: 'backspace' },
                'DELETE': { code: monaco.KeyCode.Delete, key: 'delete' },
                'HOME': { code: monaco.KeyCode.Home, key: 'home' },
                'END': { code: monaco.KeyCode.End, key: 'end' },
                'PAGEUP': { code: monaco.KeyCode.PageUp, key: 'pageup' },
                'PAGEDOWN': { code: monaco.KeyCode.PageDown, key: 'pagedown' }
            };
            if (specialMap[upper]) {
                result.keyLower = specialMap[upper].key;
                result.codeLower = specialMap[upper].key;
                return specialMap[upper].code;
            }
            return null;
        };

        parts.forEach((part) => {
            const lower = part.toLowerCase();
            if (lower === 'ctrl' || lower === 'control' || lower === 'cmd' || lower === 'ctrlcmd' || lower === 'cmdorctrl' || lower === 'ctrlorcmd') {
                result.ctrlOrCmd = true;
                return;
            }
            if (lower === 'shift') { result.shift = true; return; }
            if (lower === 'alt' || lower === 'option') { result.alt = true; return; }

            if (!result.keyLower) {
                result.keyCode = mapToMonacoKeyCode(part);
                if (!result.keyLower) {
                    result.keyLower = lower;
                    result.codeLower = lower;
                }
            }
        });

        if (result.keyLower) {
            this._keybindingParseCache?.set(cacheKey, result);
        }
        return result;
    }

    toMonacoKeybinding(action: unknown) {
        const combo = this.resolveKeybinding(action);
        if (!combo) return null;
        const cacheKey = `monaco:${combo}`;
        if (this._keybindingParseCache?.has(cacheKey)) {
            return this._keybindingParseCache.get(cacheKey);
        }
        const parsed = this.parseKeybindingCombo(combo);
        if (!parsed || typeof parsed !== 'object' || parsed.keyCode === null || typeof parsed.keyCode === 'undefined') {
            this._keybindingParseCache?.set(cacheKey, null);
            return null;
        }
        const parsedObj = parsed as { keyCode: number; ctrlOrCmd?: boolean; shift?: boolean; alt?: boolean; keyLower?: string; codeLower?: string };
        let code = parsedObj.keyCode;
        if (parsedObj.ctrlOrCmd) code |= monaco.KeyMod.CtrlCmd;
        if (parsedObj.shift) code |= monaco.KeyMod.Shift;
        if (parsedObj.alt) code |= monaco.KeyMod.Alt;
        this._keybindingParseCache?.set(cacheKey, code);
        return code;
    }

    doesEventMatchShortcut(event: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean; key?: string; code?: string }, action: unknown) {
        const combo = this.resolveKeybinding(action);
        if (!combo) return false;
        const parsed = this.parseKeybindingCombo(combo);
        if (!parsed || typeof parsed !== 'object') return false;

        const ctrlLike = !!(event.ctrlKey || event.metaKey);
        if (parsed.ctrlOrCmd !== ctrlLike) return false;
        if (parsed.shift !== !!event.shiftKey) return false;
        if (parsed.alt !== !!event.altKey) return false;

        const eventKeyLower = (event.key || '').toLowerCase();
        const eventCodeLower = (event.code || '').toLowerCase();
        if (!parsed.keyLower) return false;
        return eventKeyLower === parsed.keyLower || eventCodeLower === parsed.codeLower || eventCodeLower === parsed.keyLower;
    }

    isInputLikeTarget(target: EventTarget | null | undefined) {
        if (!target || !target.tagName) return false;
        const tag = (target.tagName as string).toLowerCase();
        return tag === 'input' || tag === 'textarea' || target.isContentEditable;
    }

    isFindWidgetInputFocused(target = document.activeElement) {
        if (!target || !this.isInputLikeTarget(target)) return false;
        return !!target.closest('.find-widget');
    }

    pasteTextIntoInputTarget(target: HTMLElement | null, text: string) {
        if (!target || typeof text !== 'string') return false;
        if (target.isContentEditable) {
            target.focus();
            try {
                if (document.execCommand('insertText', false, text)) {
                    target.dispatchEvent(new Event('input', { bubbles: true }));
                    return true;
                }
            } catch (_) {}
            return false;
        }

        if (typeof target.setRangeText === 'function') {
            const start = typeof target.selectionStart === 'number' ? target.selectionStart : (target.value as string).length;
            const end = typeof target.selectionEnd === 'number' ? target.selectionEnd : start;
            target.focus();
            (target.setRangeText as (t: string, s: number, e: number, m: string) => void)(text, start, end, 'end');
            target.dispatchEvent(new Event('input', { bubbles: true }));
            return true;
        }

        return false;
    }

    isMonacoPasteMenuActionTarget(target: unknown, event: Event | null = null) {
        const nodes: unknown[] = [];
        if (target) nodes.push(target);
        if (event && typeof event.composedPath === 'function') {
            for (const node of event.composedPath()) {
                if (!node || nodes.includes(node)) continue;
                nodes.push(node);
            }
        }

        for (const node of nodes) {
            if (!node || typeof node !== 'object' || typeof (node as Element).closest !== 'function') continue;
            const actionItem = (node as Element).closest('.context-view .action-item, .context-view .action-menu-item, .monaco-menu .action-item, .monaco-menu .action-menu-item, [role="menuitem"]');
            if (!actionItem) continue;

            const commandId = [
                actionItem.getAttribute('data-command') || '',
                actionItem.getAttribute('data-action') || '',
                actionItem.getAttribute('id') || '',
                actionItem.dataset?.command || '',
                actionItem.dataset?.action || ''
            ].join(' ').toLowerCase();

            if (commandId.includes('clipboardpasteaction') || /\bpaste\b/.test(commandId)) {
                return true;
            }

            const actionText = [
                actionItem.getAttribute('aria-label') || '',
                actionItem.getAttribute('title') || '',
                actionItem.textContent || ''
            ].join(' ').trim().toLowerCase();

            if (actionText && (actionText.includes('粘贴') || /\bpaste\b/.test(actionText))) {
                return true;
            }
        }

        return false;
    }

    async executeCustomPaste() {
        const focusedTarget = document.activeElement;
        if (this.isFindWidgetInputFocused(focusedTarget)) {
            try {
                const text = await this.readFromClipboard();
                if (typeof text === 'string' && this.pasteTextIntoInputTarget(focusedTarget as HTMLElement, text)) {
                    logInfo('已将剪贴板内容粘贴到查找/替换输入框');
                    return true;
                }
            } catch (err) {
                logError('查找框粘贴失败:', err);
            }
            return false;
        }

        const activeEditor = this.currentEditor as EditorLike & {
            executeEdits(source: string, edits: unknown[], endOfLine?: unknown): unknown;
            setPosition(position: { lineNumber: number; column: number }): void;
        };
        if (!activeEditor) {
            logInfo('没有当前活动编辑器');
            return false;
        }

        logInfo('粘贴命令被触发 - 使用当前活动编辑器:', this.currentFileName);
        try {
            const text = await this.readFromClipboard();
            if (!text) {
                logWarn('剪贴板为空或无法读取');
                return false;
            }

            const selection = activeEditor.getSelection();
            const sel = selection as { isEmpty?: () => boolean; getStartPosition?: () => { lineNumber: number; column: number }; endLineNumber?: number; endColumn?: number } | null;
            const hasSelection = !!(sel && typeof sel.isEmpty === 'function' && !sel.isEmpty());
            let baseLineNumber = 1;
            let baseColumn = 1;

            if (sel) {
                // 有选区时文本会替换选区，光标应基于“选区起点”计算；
                // 基于 endColumn 会把粘贴文本的长度再加一次，导致光标向前跳（issue #549）。
                if (hasSelection) {
                    const start = typeof sel.getStartPosition === 'function' ? sel.getStartPosition?.() : null;
                    baseLineNumber = start?.lineNumber || 1;
                    baseColumn = start?.column || 1;
                } else {
                    baseLineNumber = sel.endLineNumber || 1;
                    baseColumn = sel.endColumn || 1;
                }
            } else {
                const position = activeEditor.getPosition();
                if (position) {
                    baseLineNumber = position.lineNumber;
                    baseColumn = position.column;
                }
            }

            const range = hasSelection
                ? selection
                : new monaco.Range(baseLineNumber, baseColumn, baseLineNumber, baseColumn);

            activeEditor.executeEdits('paste', [{
                range: range,
                text: text
            }]);

            const lines = text.split(/\r?\n/);
            const lastLineLength = lines[lines.length - 1].length;
            const newPosition = {
                lineNumber: baseLineNumber + lines.length - 1,
                column: lines.length === 1 ? baseColumn + lastLineLength : lastLineLength + 1
            };
            activeEditor.setPosition(newPosition);

            logInfo('粘贴操作成功');
            return true;
        } catch (err) {
            logError('粘贴操作失败:', err);
            return false;
        }
    }

    handleMonacoContextMenuPasteCapture(event: Event | null) {
        if (!event || event.type !== 'click') return;
        if (!this.isMonacoPasteMenuActionTarget(event.target, event)) return;

        const editor = this.currentEditor;
        const model = editor && typeof editor.getModel === 'function' ? editor.getModel() : null;
        const lspModel = model as LspModel | null;
        const beforeVersion = lspModel && typeof lspModel.getVersionId === 'function' ? lspModel.getVersionId() : null;

        setTimeout(async () => {
            try {
                const afterVersion = lspModel && typeof lspModel.getVersionId === 'function' ? lspModel.getVersionId() : null;
                const builtInPasteApplied = Number.isFinite(beforeVersion) && Number.isFinite(afterVersion) && afterVersion !== beforeVersion;
                if (builtInPasteApplied) {
                    return;
                }
                await this.executeCustomPaste();
            } catch (e) {
                logWarn('右键菜单粘贴兜底执行失败:', e);
            }
        }, 0);
    }

    async refreshKeybindingsFromSettings() {
        try {
            if (window.electronAPI && window.electronAPI.getAllSettings) {
                const allSettings = await window.electronAPI.getAllSettings();
                this.loadKeybindingsFromSettings(allSettings);
                return;
            }
        } catch (err) {
            logWarn('加载快捷键设置失败，使用默认值', err);
        }
        this.loadKeybindingsFromSettings({});
    }

    registerGroup(groupId: string, element: HTMLElement) {
        try {
            if (!groupId || !element) return;
            this.groupContainers.set(groupId, element);
            if (!this.groupActiveTab.has(groupId)) {
                this.groupActiveTab.set(groupId, null);
            }
        } catch (e) {
            logWarn('MonacoEditorManager.registerGroup 失败:', e);
        }
    }

    unregisterGroup(groupId: string) {
        try {
            if (!groupId) return;
            this.groupContainers.delete(groupId);
            this.groupActiveTab.delete(groupId);
        } catch (e) {
            logWarn('MonacoEditorManager.unregisterGroup 失败:', e);
        }
    }

    getGroupContainer(groupId: string): HTMLElement | null {
        if (groupId && this.groupContainers.has(groupId)) {
            return this.groupContainers.get(groupId) as HTMLElement | null;
        }

        const legacy = document.getElementById('editor-area');
        if (legacy) {
            return legacy;
        }

        if (groupId) {
            const fallback = document.querySelector(`.editor-area[data-group-id="${groupId}"]`) as HTMLElement | null;
            if (fallback) {
                this.groupContainers.set(groupId, fallback);
                return fallback;
            }
        }

        const defaultArea = document.querySelector('.editor-area') as HTMLElement | null;
        if (defaultArea) {
            const defaultId = defaultArea.dataset?.groupId || 'group-1';
            this.groupContainers.set(defaultId, defaultArea);
            if (!this.groupActiveTab.has(defaultId)) {
                this.groupActiveTab.set(defaultId, null);
            }
            return defaultArea;
        }

        return null;
    }

    setEditorContainerVisible(container: HTMLElement | null, visible: boolean) {
        if (!container) return;
        // Monaco 会异步测量行宽，display:none 会使隐藏期间测得的宽度为 0，
        // 重新显示并 layout() 后仍可能命中错误的行末位置。
        container.classList.toggle('monaco-editor-inactive', !visible);
        container.inert = !visible;
    }

    moveEditorToGroup(tabId: string, targetGroupId: string) {
        try {
            if (!tabId || !targetGroupId) return;

            const container = this.tabIdToContainer.get(tabId) || null;
            const targetArea = this.getGroupContainer(targetGroupId);
            if (!container || !targetArea) return;

            const currentGroupId = this.tabIdToGroupId.get(tabId);
            if (currentGroupId === targetGroupId) return;

            targetArea.appendChild(container);
            this.tabIdToGroupId.set(tabId, targetGroupId);

            if (currentGroupId && this.groupActiveTab.get(currentGroupId) === tabId) {
                this.groupActiveTab.set(currentGroupId, null);
            }

            this.setEditorContainerVisible(container, false);

            const activeInTarget = this.groupActiveTab.get(targetGroupId);
            if (!activeInTarget) {
                this.switchTab(tabId);
            }
        } catch (e) {
            logWarn('MonacoEditorManager.moveEditorToGroup 失败:', e);
        }
    }

    async loadUserSnippets() {
        try {
            if (window.electronAPI && window.electronAPI.getAllSettings) {
                const all = await window.electronAPI.getAllSettings();
                this.userSnippets = Array.isArray(all?.codeSnippets)
                    ? (all.codeSnippets as { keyword?: unknown; content?: unknown; description?: unknown }[])
                    : [];
            }
            if (!Array.isArray(this.userSnippets)) this.userSnippets = [];
            logInfo('加载用户片段完成，数量:', this.userSnippets.length);
        } catch (e) {
            logWarn('加载用户片段失败:', e);
            this.userSnippets = [];
        }
    }

    async refreshUserSnippets() {
        await this.loadUserSnippets();
    }

    registerGlobalKeybindings() {
        if (this._globalKeysRegistered) return;
        try {
            document.addEventListener('keydown', (e: KeyboardEvent) => {
                try {
                    if (this.isInputLikeTarget(e.target)) return;
                    if (this.doesEventMatchShortcut(e, 'formatCode') && this.currentEditor) {
                        e.preventDefault();
                        e.stopPropagation();
                        this.formatCode();
                        return;
                    }
                    if (this.doesEventMatchShortcut(e, 'showFunctionPicker') && this.currentEditor) {
                        e.preventDefault();
                        e.stopPropagation();
                        this.showFunctionPicker();
                    }
                } catch (_) {}
            }, true);
            this._globalKeysRegistered = true;
        } catch (err) {
            logWarn('注册全局快捷键失败:', err);
        }
    }

    async openFile(filePath: string, content = '') {
        try {
            this.currentFilePath = filePath;
            this.currentFileName = this.getFileNameFromPath(filePath);
            
            if (!this.currentEditor) {
                const tabId = this.generateTabId(this.currentFileName, filePath);
                await this.createNewEditor(tabId, this.currentFileName, content);
            } else {
                this.currentEditor.setValue(content);
                this.currentEditor.filePath = filePath;
                this.currentEditor.fileName = this.currentFileName;
                this.currentEditor.getFilePath = () => {
                    return this.currentEditor?.filePath || filePath;
                };
                try {
                    const model = (this.currentEditor.getModel ? this.currentEditor.getModel() : null) as { __oicppFilePath?: string | null } | null;
                    if (model) {
                        model.__oicppFilePath = filePath;
                        this.openLspDocument(model, filePath, this.currentFileName);
                    }
                } catch (_) {}
                this.updateMarkdownPreviewContextKey(this.currentEditor, filePath, this.currentFileName);
            }
            
            logInfo('文件打开成功:', filePath);
            return true;
        } catch (error) {
            logError('打开文件失败:', error);
            return false;
        }
    }

    async createNewEditor(tabId: string, fileName: string, content = '', filePath: string | null = null, options: Record<string, unknown> = {}) {
        try {
            const existingEditor = this.editors.get(tabId);
            if (existingEditor) {
                logInfo('编辑器已存在，直接切换:', fileName);
                this.currentEditor = existingEditor;
                
                const existingFilePath = this.tabIdToFilePath.get(tabId);
                if (existingFilePath) {
                    this.currentFilePath = existingFilePath;
                    this.currentFileName = this.getFileNameFromPath(existingFilePath);
                } else {
                    this.currentFilePath = filePath || fileName;
                    this.currentFileName = fileName;
                }

                const targetGroup = options?.groupId as string | undefined;
                if (targetGroup) {
                    this.moveEditorToGroup(tabId, targetGroup);
                }

                this.updateMarkdownPreviewContextKey(existingEditor, existingEditor.filePath || filePath, existingEditor.fileName || fileName);
                
                setTimeout(() => {
                    (existingEditor as { focus(): void }).focus();
                    logInfo('编辑器已获得焦点:', this.currentFileName);
                }, 50);
                
                return existingEditor;
            }

            if (filePath && typeof filePath === 'object' && !Array.isArray(filePath)) {
                options = filePath;
                filePath = (options.filePath as string | null) || null;
            }
            if (!options || typeof options !== 'object') {
                options = {};
            }

            const groupId = (options.groupId || options.targetGroupId || 'group-1') as string;
            const editorArea = this.getGroupContainer(groupId);

            if (!editorArea) {
                logError('未找到编辑器区域');
                return null;
            }

            const containers = editorArea.querySelectorAll('.monaco-editor-container');
            containers.forEach((c) => this.setEditorContainerVisible(c as HTMLElement, false));
            
            const monacoContainer = document.createElement('div');
            monacoContainer.className = 'monaco-editor-container';
            (monacoContainer.dataset).tabId = tabId; // 使用 tabId 关联容器
            (monacoContainer.dataset).groupId = groupId;
            monacoContainer.style.width = '100%';
            monacoContainer.style.height = '100%';
            editorArea.appendChild(monacoContainer);

            if (typeof monaco === 'undefined') {
                await this.waitForMonaco();
            }
            const editorLanguage = this.getLanguageFromFileName(fileName);
            const lspDocumentSafety = (editorLanguage === 'cpp' || editorLanguage === 'c')
                ? this.assessLspDocumentSafety(content)
                : { safe: true };
            if (lspDocumentSafety.safe) {
                await this.ensureLspReady();
                this.registerCppSemanticHighlightingProviders();
            }



            let currentTheme = 'dark'; // 默认深色主题
            let fontSize = 14; // 默认字体大小
            let fontFamily = 'Consolas'; // 默认字体
            let foldingEnabled = true; // 代码折叠
            let stickyScrollEnabled = true; // 上方显示当前作用域（函数/类）
            let fontLigaturesEnabled = true; // 字体连字
            let unifiedPreprocessorColor = false;
            let tabSize = 4;
            let autoCompletionEnabled = true;
            let lineHeightSetting = 0;
            let syntaxSettings: { syntaxColorsByTheme?: unknown; syntaxFontStyles?: unknown; syntaxColors?: unknown } = {
                syntaxColorsByTheme: this.syntaxColorsByTheme,
                syntaxFontStyles: this.syntaxStyles
            };
            try {
                if (window.electronAPI && window.electronAPI.getAllSettings) {
                    const allSettings = await window.electronAPI.getAllSettings();
                    if (allSettings) {
                        currentTheme = (allSettings.theme as string) || 'dark';
                        if (allSettings.fontSize) {
                            fontSize = parseInt(String(allSettings.fontSize || ''), 10);
                        }
                        if (typeof allSettings.lineHeight === 'number' && allSettings.lineHeight > 0) {
                            lineHeightSetting = allSettings.lineHeight as number;
                        }
                        if (allSettings.font) {
                            if (window.fontDetector) {
                                fontFamily = window.fontDetector.validateFont(allSettings.font as string);
                                if (fontFamily !== allSettings.font) {
                                    window.electronAPI.updateSettings({ font: fontFamily }).catch(err => {
                                        logError('更新字体设置失败:', err);
                                    });
                                }
                            } else {
                                fontFamily = allSettings.font as string;
                            }
                        }
                        foldingEnabled = allSettings.foldingEnabled !== false;
                        stickyScrollEnabled = allSettings.stickyScrollEnabled !== false;
                        fontLigaturesEnabled = allSettings.fontLigaturesEnabled !== false;
                        unifiedPreprocessorColor = !!allSettings.unifiedPreprocessorColor;
                        this.unifiedPreprocessorColor = unifiedPreprocessorColor;
                        autoCompletionEnabled = allSettings.enableAutoCompletion !== false;
                        this._syntaxCheckEnabled = allSettings.syntaxCheckEnabled !== false;
                        this._lspCompletionEnabled = autoCompletionEnabled;
                        this.syntaxColorsByTheme = this.normalizeSyntaxColorsByTheme(allSettings.syntaxColorsByTheme);
                        this.syntaxStyles = this.normalizeSyntaxStyles(allSettings.syntaxFontStyles);
                        syntaxSettings = {
                            syntaxColorsByTheme: allSettings.syntaxColorsByTheme,
                            syntaxFontStyles: this.syntaxStyles,
                            syntaxColors: allSettings.syntaxColors
                        };
                        const parsedTabSize = parseInt(String(allSettings.tabSize || ''), 10);
                        if (!Number.isNaN(parsedTabSize) && parsedTabSize > 0) {
                            tabSize = parsedTabSize;
                        }
                        this.loadKeybindingsFromSettings(allSettings);
                        this.updateFormatterSettings(allSettings);
                    }
                }
            } catch (error) {
                logWarn('获取设置失败，使用默认设置:', error);
            }

            this.lineHeightSetting = lineHeightSetting;
            
            const monacoTheme = this.resolveMonacoTheme(currentTheme, syntaxSettings);
            const syntaxOverride = this.getThemeSyntaxOverride(currentTheme, syntaxSettings);

            const editor = monaco.editor.create(monacoContainer, {
                value: content,
                language: this.getLanguageFromFileName(fileName),
                theme: monacoTheme,
                automaticLayout: true,
                'semanticHighlighting.enabled': true,
                glyphMargin: true,
                    links: true,
                    occurrencesHighlight: true,
                    selectionHighlight: true,
                    matchBrackets: 'never',
                    colorDecorators: true,
                    bracketPairColorization: { enabled: false },
                guides: {
                    indentation: true,
                    highlightActiveIndentation: true,
                    highlightActiveBracketPair: true,
                    bracketPairs: true,
                    bracketPairsHorizontal: false
                },
                renderIndentGuides: true,
                highlightActiveIndentGuide: true,
                fontSize: fontSize,
                fontFamily: fontFamily,
                fontLigatures: !!fontLigaturesEnabled,
                fontWeight: 'normal',
                letterSpacing: 0,
                lineHeight: this.getLineHeightValue(fontSize, lineHeightSetting),
                lineNumbers: 'on',
                lineNumbersMinChars: 3,
                minimap: { enabled: true },
                scrollBeyondLastLine: true,
                wordWrap: 'off',
                tabSize,
                insertSpaces: false,
                // Do not keep indentation or other whitespace that Monaco
                // inserted automatically after the cursor leaves a line.
                trimAutoWhitespace: true,
                // Square selection edges make the selected range end at the
                // final character cell instead of looking like an extra blank.
                roundedSelection: false,
                renderWhitespace: 'none',
                renderControlCharacters: false,
                selectionClipboard: true,
                folding: foldingEnabled,
                foldingStrategy: 'auto',
                foldingHighlight: true,
                foldingMaximumRegions: 50000,
                foldingImportsByDefault: false,
                showFoldingControls: 'always',
                contextmenu: true,
                multiCursorSupport: true,
                find: {
                    addExtraSpaceOnTop: false,
                    autoFindInSelection: 'never',
                    seedSearchStringFromSelection: 'always'
                },
                copyWithSyntaxHighlighting: false,
                emptySelectionClipboard: false,
                readOnly: false,
                domReadOnly: false,
                quickSuggestions: true,
                suggestOnTriggerCharacters: true,
                wordBasedSuggestions: 'currentDocument',
                tabCompletion: 'on',
                acceptSuggestionOnEnter: 'on',
                parameterHints: { enabled: true },
                suggest: {
                    showKeywords: true,
                    showSnippets: true,
                    showFunctions: true,
                    showConstructors: true,
                    showFields: true,
                    showVariables: true,
                    showClasses: true,
                    showStructs: true,
                    showInterfaces: true,
                    showModules: true,
                    showProperties: true,
                    showEvents: true,
                    showOperators: true,
                    showUnits: true,
                    showValues: true,
                    showConstants: true,
                    showEnums: true,
                    showEnumMembers: true,
                    showColors: true,
                    showFiles: true,
                    showReferences: true,
                    showFolders: true,
                    showTypeParameters: true,
                    showIssues: true,
                    showUsers: true,
                    showWords: true
                    },
                    stickyScroll: { enabled: stickyScrollEnabled }
            });
            this.updatePreprocessorLineDecorations(
                editor,
                unifiedPreprocessorColor,
                syntaxOverride.colors.preprocessor
            );
            try {
                monaco.editor.setTheme(monacoTheme);
                this.updateIndentGuideTone(monacoTheme);
            } catch (_) {}
            this._installMarkerWidgetInterceptor(editor);
            
            if (autoCompletionEnabled) {
                this.registerEnhancedCompletionProvider(editor);
            }

            try {
                const model = editor.getModel ? editor.getModel() : null;
                if (model) {
                    await this.openLspDocument(model, filePath, fileName);
                } else {
                    logWarn('[LSP] 无法获取编辑器模型，跳过 LSP 文档同步');
                }
            } catch (err) {
                logWarn('[LSP] 打开 LSP 文档失败 (文件:', fileName, '):', (err as { message?: string } | null | undefined)?.message || err);
            }

            try {
                const markdownPreviewKey = this.toMonacoKeybinding('markdownPreview') || (monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyV);
                const previewContextExpr = monaco.ContextKeyExpr ? monaco.ContextKeyExpr.equals('oicppIsMarkdown', true) : 'oicppIsMarkdown';
                editor.addAction({
                    id: 'markdown-preview-split',
                    label: '打开 Markdown 预览',
                    keybindings: markdownPreviewKey ? [markdownPreviewKey] : [],
                    precondition: previewContextExpr,
                    keybindingContext: null,
                    contextMenuGroupId: 'navigation',
                    contextMenuOrder: 1.5,
                    run: function(ed: unknown) {
                        if (window.tabManager) {
                            window.tabManager.toggleMarkdownSplitView();
                        }
                    }
                });
            } catch (e) {
                logWarn('Failed to register markdown action:', e);
            }

            try {
                const formatKeybinding = this.toMonacoKeybinding('formatCode') || (monaco.KeyMod.Alt | monaco.KeyMod.Shift | monaco.KeyCode.KeyS);
                editor.addCommand(formatKeybinding, async () => {
                    try {
                        await this.formatCode();
                        logInfo('已通过快捷键触发格式化');
                    } catch (e) {
                        logError('格式化失败:', e);
                    }
                });
            } catch (e) {
                logWarn('注册格式化快捷键失败:', e);
            }

            try {
                const gotoSymbolKey = this.toMonacoKeybinding('showFunctionPicker') || (monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyG);
                editor.addCommand(gotoSymbolKey, () => {
                    this.showFunctionPicker();
                });
            } catch (e) { logWarn('注册 Ctrl+Shift+G 失败:', e); }
            try {
                const renameKey = this.toMonacoKeybinding('renameSymbol') || monaco.KeyCode.F2;
                editor.addCommand(renameKey, () => {
                    this.renameIdentifierAtCursor();
                });
            } catch (e) { logWarn('注册 F2 重命名 失败:', e); }

            const copyKeybinding = this.toMonacoKeybinding('copy') || (monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyC);
            editor.addCommand(copyKeybinding, () => {
                const activeEditor = this.currentEditor;
                if (activeEditor) {
                    logInfo('复制命令被触发 - 使用当前活动编辑器:', this.currentFileName);
                    const selection = activeEditor.getSelection() as { isEmpty(): boolean; startLineNumber: number; endLineNumber: number; startColumn: number; endColumn: number } | null;
                    if (selection && !selection.isEmpty()) {
                        const model = activeEditor.getModel ? activeEditor.getModel() : null;
                        if (model) {
                            const selectedText = (model as MonacoITextModel).getValueInRange(selection);
                            if (selectedText) {
                                this.copyToClipboard(selectedText);
                            }
                        }
                    } else {
                        logInfo('没有选中文本');
                    }
                } else {
                    logInfo('没有当前活动编辑器');
                }
            });
            
            try {
                const deleteKeybinding = this.toMonacoKeybinding('deleteLine') || (monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyD);
                editor.addCommand(deleteKeybinding, () => {
                    const ed = (this.currentEditor || editor) as EditorLike & { executeEdits(source: string, edits: unknown[], endOfLine?: unknown): unknown };
                    if (!ed) return;
                    const sel = ed.getSelection() as { startLineNumber: number; endLineNumber: number } | null;
                    if (!sel) return;
                    const startLine = Math.min(sel.startLineNumber, sel.endLineNumber);
                    const endLine = Math.max(sel.startLineNumber, sel.endLineNumber);
                    const model = (ed.getModel as () => MonacoITextModel)();
                    const maxCol = model.getLineMaxColumn(endLine);
                    const range = new monaco.Range(startLine, 1, endLine, maxCol);
                    const isLastLine = endLine >= model.getLineCount();
                    const finalRange = isLastLine ? range : new monaco.Range(startLine, 1, endLine + 1, 1);
                    ed.executeEdits('delete-line', [{ range: finalRange, text: '' }]);
                });
            } catch (e) { logWarn('注册 Ctrl+D 删除行 失败:', e); }

            try {
                const duplicateKeybinding = this.toMonacoKeybinding('duplicateLine') || (monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyE);
                editor.addCommand(duplicateKeybinding, () => {
                    const ed = (this.currentEditor || editor) as EditorLike & { executeEdits(source: string, edits: unknown[], endOfLine?: unknown): unknown };
                    if (!ed) return;
                    const sel = ed.getSelection() as { startLineNumber: number; endLineNumber: number } | null;
                    const model = ed.getModel() as MonacoITextModel | null;
                    if (!sel || !model) return;
                    const startLine = Math.min(sel.startLineNumber, sel.endLineNumber);
                    const endLine = Math.max(sel.startLineNumber, sel.endLineNumber);
                    const maxCol = model.getLineMaxColumn(endLine);
                    const text = model.getValueInRange(new monaco.Range(startLine, 1, endLine, maxCol));
                    const insertPos = new monaco.Position(endLine, maxCol);
                    const insertText = '\n' + text;
                    ed.executeEdits('duplicate-line', [{ range: new monaco.Range(insertPos.lineNumber, insertPos.column, insertPos.lineNumber, insertPos.column), text: insertText }]);
                });
            } catch (e) { logWarn('注册 Ctrl+E 复制行 失败:', e); }

            try {
                const moveUpKey = this.toMonacoKeybinding('moveLineUp') || (monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.UpArrow);
                editor.addCommand(moveUpKey, () => {
                    const ed = this.currentEditor || editor;
                    if (!ed) return;
                    (ed as MonacoIStandaloneCodeEditor).trigger('keyboard', 'editor.action.moveLinesUpAction', null);
                });
            } catch (e) { logWarn('注册 Ctrl+Shift+Up 移动行 失败:', e); }

            try {
                const moveDownKey = this.toMonacoKeybinding('moveLineDown') || (monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.DownArrow);
                editor.addCommand(moveDownKey, () => {
                    const ed = this.currentEditor || editor;
                    if (!ed) return;
                    (ed as MonacoIStandaloneCodeEditor).trigger('keyboard', 'editor.action.moveLinesDownAction', null);
                });
            } catch (e) { logWarn('注册 Ctrl+Shift+Down 移动行 失败:', e); }

            const pasteKeybinding = this.toMonacoKeybinding('paste') || (monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyV);
            editor.addCommand(pasteKeybinding, async () => {
                await this.executeCustomPaste();
            });
            editor.addCommand(monaco.KeyMod.Shift | monaco.KeyCode.Insert, async () => {
                await this.executeCustomPaste();
            });
            
            const cutKeybinding = this.toMonacoKeybinding('cut') || (monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyX);
            editor.addCommand(cutKeybinding, () => {
                const activeEditor = this.currentEditor as EditorLike & { executeEdits(source: string, edits: unknown[], endOfLine?: unknown): unknown; setPosition(position: { lineNumber: number; column: number }): void; };
                if (activeEditor) {
                    logInfo('剪切命令被触发 - 使用当前活动编辑器:', this.currentFileName);
                    const selection = activeEditor.getSelection() as { isEmpty(): boolean; startLineNumber: number; endLineNumber: number; startColumn: number; endColumn: number } | null;
                    
                    if (selection && !selection.isEmpty()) {
                        const model = activeEditor.getModel() || null;
                        if (model) {
                            const selectedText = (model as MonacoITextModel).getValueInRange(selection);
                            if (selectedText) {
                                this.copyToClipboard(selectedText);

                                activeEditor.executeEdits('cut', [{
                                    range: selection,
                                    text: ''
                                }]);

                                activeEditor.setPosition({
                                    lineNumber: selection.startLineNumber,
                                    column: selection.startColumn
                                });

                                logInfo('剪切操作成功:', selectedText.substring(0, 50) + (selectedText.length > 50 ? '...' : ''));
                            }
                        }
                    } else {
                        logInfo('剪切：没有选中任何文本');
                    }
                } else {
                    logInfo('没有当前活动编辑器');
                }
            });

            this.setupSelectionGuards(editor);
            this.setupCtrlClickNavigation(editor);

            const resolvedFilePath = filePath || this.currentFilePath || null;
            editor.filePath = resolvedFilePath;
            editor.fileName = fileName;
            editor.getFilePath = () => {
                return editor.filePath || this.currentFilePath || null;
            };
            try {
                const model = editor.getModel ? editor.getModel() : null;
                if (model) {
                    model.__oicppFilePath = resolvedFilePath;
                }
            } catch (_) {}
            this.updateMarkdownPreviewContextKey(editor, resolvedFilePath, fileName);

            this.currentEditor = editor;
            this.editors.set(tabId, editor);
            this.tabIdToGroupId.set(tabId, groupId);
            this.tabIdToContainer.set(tabId, monacoContainer);
            this.groupActiveTab.set(groupId, tabId);
            
            if (filePath) {
                this.tabIdToFilePath.set(tabId, filePath);
                this.currentFilePath = filePath;
            } else {
                this.currentFilePath = fileName; // 临时设置，后续会被正确的文件路径覆盖
            }
            this.currentFileName = fileName;
            
            setTimeout(() => {
                (editor.layout as () => void)();
            }, 100);
            
            monacoContainer.addEventListener('click', (e) => {
                const findWidget = (e.target as Element).closest('.find-widget');
                const suggestionWidget = (e.target as Element).closest('.suggest-widget');
                const contextMenu = (e.target as Element).closest('.context-view');
                const parameterHints = (e.target as Element).closest('.parameter-hints-widget');
                
                if (findWidget || suggestionWidget || contextMenu || parameterHints) {
                    return;
                }
                
                if (editor && editor.focus) {
                    editor.focus();
                }
            });

            monacoContainer.addEventListener('contextmenu', () => {
                try {
                    this.currentEditor = editor;
                    if (editor.filePath) {
                        this.currentFilePath = editor.filePath as string;
                        this.currentFileName = this.getFileNameFromPath(editor.filePath);
                    } else if (editor.fileName) {
                        this.currentFileName = editor.fileName as string | null;
                    }
                } catch (_) {}
            });
            
            this.addWheelZoomListener(editor, monacoContainer);
            
            try {
                if (editor && editor.onDidFocusEditorWidget) {
                    editor.onDidFocusEditorWidget(() => {
                        try {
                            this.currentEditor = editor;
                            if (editor.filePath) {
                                this.currentFilePath = editor.filePath as string;
                                this.currentFileName = this.getFileNameFromPath(editor.filePath);
                            } else if (editor.fileName) {
                                this.currentFileName = editor.fileName as string | null;
                            }
                        } catch (_) {}
                    });
                }
            } catch (_) {}
            
            
            const isStructLikeDefinition = (model: MonacoITextModel, braceLineNumber: number, requireBraceLineMatch = false, startLineNumber = braceLineNumber) => {
                try {
                    for (let line = startLineNumber, scanned = 0; line >= 1 && scanned < 200; line--, scanned++) {
                        const raw = model.getLineContent(line);
                        const content = raw.trim();
                        if (!content) continue;

                        if (/;\s*$/.test(content) && !content.includes('{')) break;

                        if (/\b(struct|class|union|enum)\b/.test(content)) {
                            const prevLineRaw = model.getLineContent(line - 1) || '';
                            if (/\btypedef\b/.test(content) || /\btypedef\b/.test(prevLineRaw)) {
                                continue;
                            }
                            const hasOpeningBraceSameLine = content.includes('{');
                            const nextLineRaw = model.getLineContent(line + 1) || '';
                            const nextLineHasBrace = (!hasOpeningBraceSameLine && /{/.test(nextLineRaw));
                            const isDefinition = hasOpeningBraceSameLine || nextLineHasBrace;
                            if (!isDefinition) {
                                continue;
                            }

                            if (!requireBraceLineMatch) return true;
                            if (hasOpeningBraceSameLine && line === braceLineNumber) return true;
                            if (!hasOpeningBraceSameLine && nextLineHasBrace && line + 1 === braceLineNumber) return true;
                        }

                        if (content.includes('}')) break;
                    }
                } catch (_) {}
                return false;
            };

            const tryAutoSemicolonAtLine = (model: MonacoITextModel, lineNumber: number) => {
                try {
                    if (!lineNumber || lineNumber < 1 || lineNumber > model.getLineCount()) return false;
                    const lineText = model.getLineContent(lineNumber);
                    const trimmed = lineText.trim();
                    if (trimmed !== '}') return false;
                    const braceIndex = lineText.indexOf('}');
                    if (braceIndex < 0) return false;
                    const afterCloseRaw = lineText.slice(braceIndex + 1);
                    if (afterCloseRaw.trimStart().startsWith(';')) return false;
                    if (!isStructLikeDefinition(model, lineNumber, false, Math.max(1, lineNumber - 1))) return false;
                    const insertRange = new monaco.Range(lineNumber, braceIndex + 2, lineNumber, braceIndex + 2);
                    (editor as { executeEdits(source: string, edits: unknown[], endOfLine?: unknown): unknown }).executeEdits('auto-semicolon', [{ range: insertRange, text: ';' }]);
                    return true;
                } catch (_) {}
                return false;
            };

            editor.onDidType((text: string) => {
                try {
                    const model = (editor.getModel() || null) as MonacoITextModel | null;
                    if (!model) return;
                    const languageId = model.getLanguageId() || 'cpp';
                    if (languageId !== 'cpp' && languageId !== 'c') return;
                    const pos = editor.getPosition();
                    if (!pos) return;

                    if (text === '{') {
                        if (!isStructLikeDefinition(model, pos.lineNumber, true)) return;
                        setTimeout(() => {
                            const afterPos = editor.getPosition();
                            if (!afterPos) return;
                            const lineTextNow = model.getLineContent(afterPos.lineNumber) || '';
                            const closeIndex = afterPos.column - 1;
                            if (lineTextNow[closeIndex] !== '}') return;
                            const afterCloseRaw = lineTextNow.slice(closeIndex + 1);
                            if (afterCloseRaw.trimStart().startsWith(';')) return;
                            const insertRange = new monaco.Range(afterPos.lineNumber, closeIndex + 2, afterPos.lineNumber, closeIndex + 2);
                            (editor as { executeEdits(source: string, edits: unknown[], endOfLine?: unknown): unknown }).executeEdits('auto-semicolon', [{ range: insertRange, text: ';' }]);
                        }, 0);
                        return;
                    }

                    if (text !== '}') return;

                    const currentLineContent = model.getLineContent(pos.lineNumber) || '';
                    const afterBrace = currentLineContent.slice(pos.column - 1).trim();
                    if (afterBrace.startsWith(';')) return;

                    if (!isStructLikeDefinition(model, pos.lineNumber, false, Math.max(1, pos.lineNumber - 1))) return;

                    setTimeout(() => {
                        const afterPos = editor.getPosition();
                        if (!afterPos) return;
                        const lineTextNow = model.getLineContent(afterPos.lineNumber) || '';
                        const afterNow = lineTextNow.slice(afterPos.column - 1).trim();
                        if (afterNow.startsWith(';')) return;
                        const insertRange = new monaco.Range(afterPos.lineNumber, afterPos.column, afterPos.lineNumber, afterPos.column);
                        (editor as { executeEdits(source: string, edits: unknown[], endOfLine?: unknown): unknown }).executeEdits('auto-semicolon', [{ range: insertRange, text: ';' }]);
                    }, 0);
                } catch (_) {}
            });

            editor.onDidChangeModelContent((event: { isFlush?: boolean; changes?: Array<{ text?: string; range?: { endLineNumber?: number; startLineNumber?: number } }> }) => {
                if (event?.isFlush) {
                    return;
                }
                try {
                    const model = (editor.getModel() || null) as MonacoITextModel | null;
                    if (model) {
                        const languageId = model.getLanguageId() || 'cpp';
                        if (languageId === 'cpp' || languageId === 'c') {
                            const changes = event?.changes || [];
                            const seenLines = new Set();
                            let shouldCheckAroundCursor = false;
                            let seenDeletion = false;
                            changes.forEach(change => {
                                const text = change?.text || '';
                                const isDeletion = text === '';
                                if (isDeletion) {
                                    seenDeletion = true;
                                }
                                if (text.includes('\n') || text.includes('{') || text.includes('}')) {
                                    shouldCheckAroundCursor = true;
                                }
                                const lineNumber = change.range?.endLineNumber || change.range?.startLineNumber;
                                if (!lineNumber || seenLines.has(lineNumber)) return;
                                seenLines.add(lineNumber);
                                if (isDeletion) {
                                    const lineText = model.getLineContent(lineNumber) || '';
                                    if (lineText.includes('}') && !lineText.includes(';')) {
                                        return;
                                    }
                                }
                                tryAutoSemicolonAtLine(model, lineNumber);
                            });

                            if (shouldCheckAroundCursor && !seenDeletion) {
                                setTimeout(() => {
                                    const pos = editor.getPosition();
                                    if (!pos) return;
                                    const lines = [pos.lineNumber - 2, pos.lineNumber - 1, pos.lineNumber, pos.lineNumber + 1, pos.lineNumber + 2];
                                    for (const ln of lines) {
                                        if (tryAutoSemicolonAtLine(model, ln)) break;
                                    }
                                }, 0);
                            }
                        }
                    }
                } catch (_) {}
                this.markEditorModified(tabId);
            });

            window.addEventListener('resize', () => {
                if (editor && (editor.getModel as (() => unknown) | undefined) && editor.getModel()) {
                    try {
                        (editor.layout as () => void)();
                    } catch (e) {
                        logWarn('编辑器布局更新失败:', e);
                    }
                }
            });
            
            if (window.ResizeObserver) {
                const resizeObserver = new ResizeObserver(() => {
                    if (editor && (editor.getModel as (() => unknown) | undefined) && editor.getModel()) {
                        try {
                            (editor.layout as () => void)();
                        } catch (e) {
                            logWarn('编辑器布局更新失败:', e);
                        }
                    }
                });
                resizeObserver.observe(monacoContainer as Element);
            }

            logInfo('Monaco编辑器创建成功:', fileName);
            try { this._initBreakpointSupport(editor, monacoContainer, tabId); } catch (e) { logWarn('初始化断点支持失败:', e); }
            return editor;
        } catch (error) {
            logError('创建Monaco编辑器失败:', error);
            return null;
        }
    }


    getCurrentEditor() {
        return this.currentEditor;
    }

    clearAllExecHighlights() {
        try {
            if (!this.editors) return;
            for (const [, ed] of this.editors.entries()) {
                try { ed?.clearExecHighlight?.(); } catch (_) {}
            }
        } catch (_) {}
    }

    breakpointFile(editor: EditorLike, tabId: string): string | null {
        const file = (editor.getFilePath as (() => unknown) | undefined)?.() || editor.filePath || this.tabIdToFilePath.get(tabId);
        if (!file || !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(file as string)) return null;
        return (window.process?.platform === 'win32' ? (file as string).replace(/\\/g, '/') : file) as string;
    }

    rememberEditorBreakpoints(editor: EditorLike, tabId: string) {
        const file = this.breakpointFile(editor, tabId);
        const model = (editor.getModel as (() => MonacoITextModel | null) | undefined)?.();
        if (!file || !model || !Array.isArray(editor.__breakpointDecos)) return;
        this.debugBreakpointsByFile ||= new Map();
        const lines = (editor.__breakpointDecos as unknown[])
            .map(id => (model.getDecorationRange as (id: unknown) => { startLineNumber?: number } | null)(id)?.startLineNumber)
            .filter((n): n is number => Number.isInteger(n));
        if (lines.length) this.debugBreakpointsByFile.set(file, new Set(lines));
        else this.debugBreakpointsByFile.delete(file);
    }

    getAllBreakpoints() {
        for (const [tabId, editor] of this.editors.entries()) {
            if (editor) this.rememberEditorBreakpoints(editor as EditorLike, tabId);
        }
        const points = [] as unknown[];
        for (const [file, lines] of this.debugBreakpointsByFile as Map<string, Set<number>>) {
            for (const line of lines) points.push({ file, line });
        }
        return points;
    }

    applyDiagnostics(diagnostics: unknown[] = []) {
        try {
            if (typeof monaco === 'undefined') return;
            const editor = this.getCurrentEditor();
            const model = (editor?.getModel ? editor.getModel() : null) as MonacoITextModel | null;
            this.clearCompilerErrorDecorations();
            const markers = [] as unknown[];
            const errorLines = new Set<number>();
            const lineCount = model?.getLineCount?.() || Number.MAX_SAFE_INTEGER;

            if (!Array.isArray(diagnostics)) diagnostics = [];

            for (const d of diagnostics) {
                const dd = d as Record<string, unknown> | undefined;
                const sev = dd?.severity;
                const severity = sev === 'warning'
                    ? monaco.MarkerSeverity.Warning
                    : (sev === 'note' ? monaco.MarkerSeverity.Info : monaco.MarkerSeverity.Error);
                const parsedLine = parseInt((dd?.line || 1) as string, 10);
                const line = Math.min(lineCount, Math.max(1, Number.isFinite(parsedLine) ? parsedLine : 1));
                const parsedColumn = parseInt((dd?.column || 1) as string, 10);
                const col = Math.max(1, Number.isFinite(parsedColumn) ? parsedColumn : 1);
                if (severity === monaco.MarkerSeverity.Error) {
                    errorLines.add(line);
                }
                markers.push({
                    severity,
                    message: (dd?.message as string) || (dd?.raw as string) || '',
                    startLineNumber: line,
                    startColumn: col,
                    endLineNumber: line,
                    endColumn: col + 1
                });
            }

            if (model) {
                monaco.editor.setModelMarkers(model, this.markerOwner as unknown[], markers);
                if (editor?.deltaDecorations && errorLines.size > 0) {
                    const decorations = Array.from(errorLines, (line) => ({
                        range: new monaco.Range(line as number, 1, line as number, 1),
                        options: {
                            isWholeLine: true,
                            className: 'compiler-error-line'
                        }
                    }));
                    const ids = editor.deltaDecorations([], decorations);
                    if (Array.isArray(ids) && ids.length > 0) {
                        this._compilerErrorDecorations.set(editor, ids);
                    }
                }
            }
        } catch (err) {
            logWarn('applyDiagnostics 失败:', err);
        }
    }

    clearCompilerErrorDecorations() {
        if (!(this._compilerErrorDecorations instanceof Map)) return;
        for (const [editor, decorationIds] of this._compilerErrorDecorations) {
            try {
                if (editor?.deltaDecorations && Array.isArray(decorationIds) && decorationIds.length > 0) {
                    editor.deltaDecorations(decorationIds, []);
                }
            } catch (err) {
                logWarn('清理编译错误行装饰失败:', err);
            }
        }
        this._compilerErrorDecorations.clear();
    }

    clearDiagnostics() {
        try {
            if (typeof monaco === 'undefined') return;
            this.clearCompilerErrorDecorations();
            const editor = this.getCurrentEditor();
            const model = editor?.getModel ? editor.getModel() : null;
            if (model) {
                monaco.editor.setModelMarkers(model, this.markerOwner as unknown[], []);
            }
        } catch (err) {
            logWarn('clearDiagnostics 失败:', err);
        }
    }

    applyLspDiagnostics(uri: string, diagnostics: unknown[] = []) {
        try {
            if (typeof monaco === 'undefined' || !monaco.editor) return;
            if (!uri || typeof uri !== 'string') return;
            if (!this._syntaxCheckEnabled) return;

            const isWin = !!(typeof window !== 'undefined' && window.process && window.process.platform === 'win32');
            const normalizeFilePath = (rawUri: string) => {
                try {
                    let pathStr = rawUri;
                    // 去掉 file:// 前缀
                    if (pathStr.startsWith('file://')) {
                        pathStr = pathStr.slice('file://'.length);
                    } else if (pathStr.startsWith('file:')) {
                        pathStr = pathStr.slice('file:'.length);
                    }
                    // URL 解码（处理 %3A 等）
                    pathStr = decodeURIComponent(pathStr);
                    // Windows: 去掉驱动器号前的 /
                    if (/^\/[a-zA-Z]:[/\\]/.test(pathStr) || /^\/[a-zA-Z]:$/.test(pathStr)) {
                        pathStr = pathStr.slice(1);
                    }
                    if (isWin) {
                        pathStr = pathStr.replace(/\//g, '\\');
                    }
                    return pathStr;
                } catch (_) {
                    return rawUri;
                }
            };

            const targetPath = normalizeFilePath(uri);
            const targetPathLower = targetPath.toLowerCase();

            let model = monaco.editor.getModel(monaco.Uri.parse(uri));

            if (!model) {
                const allModels = monaco.editor.getModels() || [];
                for (const m of allModels) {
                    const mUri = m.uri as { fsPath?: string; path?: string } | undefined;
                    const mFsPath = (mUri?.fsPath || mUri?.path || '').replace(/\//g, '\\');
                    if (mFsPath.toLowerCase() === targetPathLower) {
                        model = m;
                        break;
                    }

                    const lspUri = m.__oicppLspUri;
                    if (lspUri) {
                        const lspPath = normalizeFilePath(lspUri);
                        if (lspPath.toLowerCase() === targetPathLower) {
                            model = m;
                            break;
                        }
                    }

                    const mUriStr = ((m.uri as { toString: () => string } | null | undefined)?.toString() || '').toLowerCase();
                    const decodedUri = decodeURIComponent(uri).toLowerCase();
                    if (mUriStr === uri.toLowerCase() || mUriStr === decodedUri) {
                        model = m;
                        break;
                    }
                }
            }

            if (!model) {
                logWarn('[LSP] 无法找到诊断对应的模型, uri:', uri, 'targetPath:', targetPath);
                return;
            }

            const markers = [] as unknown[];
            let errorCount = 0, warningCount = 0, infoCount = 0;
            for (const d of diagnostics || []) {
                const dd = d as Record<string, unknown>;
                const range = (dd.range as Record<string, unknown>) || {};
                const start = (range.start as Record<string, unknown>) || { line: 0, character: 0 };
                const end = (range.end as Record<string, unknown>) || start;
                const severity = dd.severity === 2
                    ? monaco.MarkerSeverity.Warning
                    : (dd.severity === 3
                        ? monaco.MarkerSeverity.Info
                        : (dd.severity === 4 ? monaco.MarkerSeverity.Hint : monaco.MarkerSeverity.Error));
                if (severity === monaco.MarkerSeverity.Error) errorCount++;
                else if (severity === monaco.MarkerSeverity.Warning) warningCount++;
                else infoCount++;
                markers.push({
                    severity,
                    message: (dd.message as string) || '',
                    startLineNumber: ((start.line as number) || 0) + 1,
                    startColumn: ((start.character as number) || 0) + 1,
                    endLineNumber: ((end.line as number) || 0) + 1,
                    endColumn: ((end.character as number) || 0) + 1,
                    source: (dd.source as string) || 'clangd',
                    code: dd.code ? String(dd.code) : undefined
                });
            }
            const fileName = uri.replace(/^file:\/\//, '').split(/[\\/]/).pop() || '';
            logInfo('[LSP] 更新诊断: ' + fileName + ' 错误=' + errorCount + ' 警告=' + warningCount + ' 信息=' + infoCount);
            monaco.editor.setModelMarkers(model, this.lspMarkerOwner as unknown[], markers);
        } catch (err) {
            logWarn('[LSP] applyLspDiagnostics 失败:', err);
        }
    }
    _installMarkerWidgetInterceptor(editor: EditorLike) {
        try {
            if (!editor || editor.__oicppMarkerWidgetInstalled) return;
            const container = editor.getDomNode?.();
            if (!container) return;

            // 收集所有可能的观察目标：编辑器自身、父容器、overflowWidgetsDomNode
            const watchNodes = [container];
            if (container.parentElement) watchNodes.push(container.parentElement);
            try {
                const overflowNode = editor.getOverflowWidgetsDomNode?.();
                if (overflowNode) watchNodes.push(overflowNode);
            } catch (_) {}

            const tryRedirect = () => {
                try {
                    // 在整个文档范围查找 marker widget（ZoneWidget + marker-widget 结构）
                    const doc = container.ownerDocument || document;
                    const markerWidget = doc.querySelector('.zone-widget .marker-widget');
                    if (!markerWidget) return false;

                    logInfo('[MarkerWidget] 检测到 marker zone widget，准备拦截重定向');
                    const widget = markerWidget.closest('.zone-widget');
                    if (widget && widget.parentElement) {
                        const closeBtn = widget.querySelector('.codicon-close');
                        if (closeBtn) {
                            (closeBtn as HTMLElement).click();
                        } else {
                            widget.remove();
                        }
                    }
                    // 转到我方分析面板
                    if (window.compilerManager &&
                        typeof window.compilerManager.showCurrentEditorProblems === 'function') {
                        window.compilerManager.showCurrentEditorProblems();
                    }
                    return true;
                } catch (_) {
                    return false;
                }
            };

            const observer = new MutationObserver(() => {
                // 立即尝试一次
                if (!tryRedirect()) {
                    // 如果没找到，延迟再试一次（widget 内容可能异步渲染）
                    setTimeout(() => tryRedirect(), 150);
                }
            });

            for (const node of watchNodes) {
                if (node && node.nodeType === 1) {
                    observer.observe(node, { childList: true, subtree: true });
                }
            }

            editor.__oicppMarkerWidgetInstalled = true;
            editor.__oicppMarkerWidgetObserver = observer;
            // 支持主动调用的快捷方式
            editor.__oicppTryRedirectMarkerWidget = tryRedirect;

            // 编辑器销毁时自动断开 observer
            if (typeof editor.onDidDispose === 'function') {
                editor.onDidDispose(() => {
                    try { observer.disconnect(); } catch (_) {}
                });
            }
        } catch (err) {
            logWarn('安装 marker widget 拦截器失败:', err);
        }
    }

    clearLspDiagnostics(model: MonacoITextModel | null) {
        try {
            if (typeof monaco === 'undefined' || !monaco.editor) return;
            if (!model) return;
            monaco.editor.setModelMarkers(model, this.lspMarkerOwner as unknown[], []);
        } catch (err) {
            logWarn('[LSP] clearLspDiagnostics 失败:', err);
        }
    }

    _initBreakpointSupport(editor: EditorLike, container: HTMLElement, tabId: string) {
        if (!editor || editor.__bpInited) return;
        editor.__bpInited = true;
        editor.__breakpointDecos = [];
        editor.__execDeco = null;

        const decoration = (line: number) => ({
            range: new monaco.Range(line, 1, line, 1),
            options: { isWholeLine: true, glyphMarginClassName: 'breakpoint-glyph', glyphMargin: true }
        });
        const file = this.breakpointFile(editor, tabId);
        const saved = file && (this.debugBreakpointsByFile as Map<string, Set<number>> | undefined)?.get(file);
        if (saved) {
            const count = (editor.getModel as () => { getLineCount: () => number })().getLineCount();
            editor.__breakpointDecos = (editor.deltaDecorations as (o: unknown[], n: unknown[]) => unknown[])([], [...saved].filter(line => line <= count).map(decoration));
        }
        (editor.onDidChangeModelContent as ((fn: () => void) => unknown) | undefined)?.(() => this.rememberEditorBreakpoints(editor, tabId));

        const toggleAt = (line: number | undefined) => {
            try {
                if (!Number.isInteger(line) || (line as number) <= 0) return;
                const model = (editor.getModel as () => MonacoITextModel | null)();
                if (!model) return;
                const index = (editor.__breakpointDecos as unknown[]).findIndex(id => (model.getDecorationRange as (id: unknown) => { startLineNumber?: number } | null)(id)?.startLineNumber === line);
                if (index >= 0) {
                    (editor.deltaDecorations as (o: unknown[], n: unknown[]) => unknown[])((editor.__breakpointDecos as unknown[]).splice(index, 1), []);
                } else {
                    (editor.__breakpointDecos as unknown[]).push(...(editor.deltaDecorations as (o: unknown[], n: unknown[]) => unknown[])([], [decoration(line as number)]));
                }
                this.rememberEditorBreakpoints(editor, tabId);
                const filePath = this.breakpointFile(editor, tabId);
                if (filePath && typeof require !== 'undefined' && (((window.oicppApp || window.app) as { isDebugging?: boolean } | undefined)?.isDebugging)) {
                    const { ipcRenderer } = require('electron');
                    ipcRenderer.send(index >= 0 ? 'debug-remove-breakpoint' : 'debug-add-breakpoint', { file: filePath, line });
                }
            } catch (error) { logWarn('切换断点失败:', error); }
        };

        (editor.onMouseDown as (h: (e: MonacoMouseEventLike) => void) => unknown)((e: MonacoMouseEventLike) => {
            try {
                const t = e?.target;
                const type = t?.type;
                const L = monaco.editor.MouseTargetType;
                if (type !== L.GUTTER_GLYPH_MARGIN) return;
                if (t?.element?.className && /fold/gi.test(t.element.className as string)) return;
                const line = t?.position?.lineNumber;
                toggleAt(line);
            } catch (_) {}
        });

        editor.getBreakpoints = () => {
            const res = [] as unknown[];
            try {
                const model = (editor.getModel as () => MonacoITextModel | null)();
                const file = editor.filePath || editor.fileName;
                for (const id of (editor.__breakpointDecos as unknown[])) {
                    const r = (model as MonacoITextModel).getDecorationRange(id);
                    if (r) res.push({ file, line: r.startLineNumber });
                }
            } catch (_) {}
            return res;
        };
        editor.getBreakpointLines = () => {
            const res = [] as unknown[];
            try {
                const model = (editor.getModel as () => MonacoITextModel | null)();
                for (const id of (editor.__breakpointDecos as unknown[])) {
                    const r = (model as MonacoITextModel).getDecorationRange(id);
                    if (r) res.push(r.startLineNumber);
                }
            } catch (_) {}
            return res;
        };

        editor.highlightLine = (line: number) => {
            try {
                const remove = editor.__execDeco ? [editor.__execDeco] : [];
                const add = [{
                    range: new monaco.Range(line as number, 1, line as number, 1),
                    options: { isWholeLine: true, className: 'debug-exec-line' }
                }];
                const [id] = (editor.deltaDecorations as (o: unknown[], n: unknown[]) => unknown[])(remove, add);
                editor.__execDeco = id;
                if (typeof editor.revealLineInCenterIfOutsideViewport === 'function') {
                    (editor.revealLineInCenterIfOutsideViewport as (line: number) => void)(line);
                } else {
                    (editor.revealLineInCenter as (line: number, scrollType?: unknown) => void)(line, monaco.editor.ScrollType.Smooth);
                }
            } catch (e) { logWarn('高亮执行行失败:', e); }
        };
        editor.clearExecHighlight = () => {
            try {
                if (editor.__execDeco) {
                    (editor.deltaDecorations as (o: unknown[], n: unknown[]) => unknown[])([editor.__execDeco], []);
                    editor.__execDeco = null;
                }
            } catch (_) {}
        };
    }

    getCurrentContent() {
        const editor = this.currentEditor;
        if (editor) {
            try {
                return (editor as { getValue(): string }).getValue();
            } catch (error) {
                logError('获取编辑器内容失败:', error);
                return null;
            }
        }
        return null;
    }

    getFileNameFromPath(filePath: string | null | undefined): string {
        if (!filePath) return 'untitled';
        const parts = filePath.split(/[\\/]/);
        return parts[parts.length - 1];
    }

    isMarkdownFile(filePathOrName: unknown) {
        if (!filePathOrName || typeof filePathOrName !== 'string') return false;
        return filePathOrName.toLowerCase().endsWith('.md');
    }

    updateMarkdownPreviewContextKey(editor: EditorLike | null, filePath: string | null = null, fileName: string | null = null) {
        if (!editor) return;
        const candidate = (typeof filePath === 'string' && filePath)
            ? filePath
            : ((typeof fileName === 'string' && fileName) ? fileName : (editor.filePath || editor.fileName || ''));
        const isMarkdown = this.isMarkdownFile(candidate);
        try {
            if (!editor.__markdownPreviewContextKey && typeof editor.createContextKey === 'function') {
                editor.__markdownPreviewContextKey = editor.createContextKey('oicppIsMarkdown', isMarkdown);
            } else if (editor.__markdownPreviewContextKey && typeof (editor.__markdownPreviewContextKey as { set?: unknown }).set === 'function') {
                (editor.__markdownPreviewContextKey as { set: (v: boolean) => void }).set(isMarkdown);
            }
        } catch (_) { }
    }

    getLanguageFromFileName(fileName: unknown) {
        const normalizedFileName = String(fileName || '').trim();
        if (normalizedFileName && !normalizedFileName.includes('.')) {
            return 'cpp';
        }
        const ext = normalizedFileName.split('.').pop()?.toLowerCase() || '';
        switch (ext) {
            case 'cpp':
            case 'cc':
            case 'cxx':
            case 'c++':
                return 'cpp';
            case 'c':
                return 'c';
            case 'h':
            case 'hpp':
                return 'cpp';
            case 'js':
                return 'javascript';
            case 'ts':
                return 'typescript';
            case 'py':
                return 'python';
            case 'java':
                return 'java';
            case 'html':
                return 'html';
            case 'css':
                return 'css';
            case 'json':
                return 'json';
            case 'xml':
                return 'xml';
            case 'md':
                return 'markdown';
            default:
                return 'plaintext';
        }
    }

    async switchTab(tabId: string) {
        const groupId = this.tabIdToGroupId.get(tabId) || 'group-1';
        const editorArea = this.getGroupContainer(groupId);
        if (!editorArea) return;

        const containers = editorArea.querySelectorAll('.monaco-editor-container');
        containers.forEach((c) => this.setEditorContainerVisible(c as HTMLElement, false));

        let targetContainer = this.tabIdToContainer.get(tabId) || null;
        if (targetContainer && targetContainer.parentElement !== editorArea) {
            editorArea.appendChild(targetContainer);
        }
        if (!targetContainer) {
            targetContainer = (editorArea.querySelector as (selector: string) => Element | null)(`[data-tab-id="${tabId}"]`) as HTMLElement | null;
            if (targetContainer) {
                this.tabIdToContainer.set(tabId, targetContainer);
            }
        }

        if (targetContainer) {
            this.setEditorContainerVisible(targetContainer, true);
            const editor = this.editors.get(tabId);
            if (editor) {
                const isDiff = !!editor.__isDiffEditor;
                this.currentEditor = (isDiff && editor.getModifiedEditor) ? editor.getModifiedEditor() : editor;

                const filePath = this.tabIdToFilePath.get(tabId) || (isDiff ? ((editor as { __diffMeta?: { modifiedPath?: string | null; originalPath?: string | null; label?: string | null } }).__diffMeta?.modifiedPath || (editor as { __diffMeta?: { modifiedPath?: string | null; originalPath?: string | null; label?: string | null } }).__diffMeta?.originalPath) : null);
                if (filePath) {
                    this.currentFilePath = filePath;
                    this.currentFileName = this.getFileNameFromPath(filePath);
                } else {
                    this.currentFilePath = null;
                    this.currentFileName = isDiff ? ((editor as { __diffMeta?: { modifiedPath?: string | null; originalPath?: string | null; label?: string | null } }).__diffMeta?.label || editor.fileName || 'diff') : (editor.fileName || 'untitled');
                }

                this.updateMarkdownPreviewContextKey(this.currentEditor, this.currentFilePath, this.currentFileName);

                (editor.layout as () => void)();
                this.groupActiveTab.set(groupId, tabId);
            } else {
                logError('未在 editors Map 中找到对应的编辑器实例:', tabId);
            }
        } else {
            logError('未找到目标编辑器容器:', tabId);
        }
    }

    generateTabId(fileName: string | null, filePath: string | null): string {
        try {
            if (filePath) {
                const normalized = filePath.replace(/\\/g, '/');
                // 已移动的编辑器保留原 tabId；按当前路径定位，防止重新打开旧路径时复用错误的编辑器。
                for (const [id, currentPath] of this.tabIdToFilePath) {
                    const editor = this.editors.get(id);
                    if (editor && !editor.__isDiffEditor && currentPath?.replace(/\\/g, '/') === normalized) {
                        return id;
                    }
                }
                let hash = 0x811c9dc5;
                for (let i = 0; i < normalized.length; i++) {
                    hash ^= normalized.charCodeAt(i);
                    hash = (hash >>> 0) * 0x01000193; // FNV prime
                }
                const hex = (hash >>> 0).toString(16).padStart(8, '0');
                const baseName = this.getFileNameFromPath(normalized) || fileName || 'untitled';
                const readable = baseName
                    .replace(/[\r\n\t]/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim()
                    .replace(/["'`<>]/g, '_')
                    .slice(0, 40);
                const baseId = `${readable}__${hex}`;
                let id = baseId;
                let suffix = 1;
                while (this.editors.has(id) || this.tabIdToFilePath.has(id)) {
                    id = `${baseId}_${suffix++}`;
                }
                return id;
            }
            const rand = Math.random().toString(36).slice(2, 8);
            const safeName = (fileName || 'untitled')
                .replace(/[\r\n\t]/g, ' ')
                .replace(/\s+/g, ' ')
                .trim()
                .replace(/["'`<>]/g, '_')
                .slice(0, 30);
            return `${safeName}__${rand}`;
        } catch (_) { return fileName || 'untitled'; }
    }

    markEditorModified(tabId: string) {
        const manager = window.tabManager;
        // tabId 在移动和重命名后不变，不能使用创建编辑器时捕获的旧文件路径。
        const tab = manager?.getTabDataByTabId?.(tabId);
        if (tab) manager.markTabAsModifiedByUniqueKey(tab.uniqueKey);
    }

    updateTabFilePath(tabId: string, newPath: string) {
        try {
            if (!tabId || !newPath) return;
            const ed = this.editors.get(tabId);
            const previousFile = ed && this.breakpointFile(ed as EditorLike, tabId);
            this.tabIdToFilePath.set(tabId, newPath);
            if (ed) {
                ed.filePath = newPath;
                ed.fileName = this.getFileNameFromPath(newPath);
                ed.getFilePath = () => ed.filePath || newPath;
                if (previousFile && previousFile !== this.breakpointFile(ed as EditorLike, tabId)) {
                    (this.debugBreakpointsByFile as Map<string, Set<number>> | undefined)?.delete(previousFile);
                }
                this.rememberEditorBreakpoints(ed as EditorLike, tabId);
                try {
                    const model = ed.getModel ? ed.getModel() : null;
                    if (model) {
                        model.__oicppFilePath = newPath;
                        try { delete model.__oicppLspUri; } catch (_) {}
                        this.closeLspDocument(model);
                        this.openLspDocument(model, newPath, ed.fileName);
                    }
                } catch (_) {}
                this.updateMarkdownPreviewContextKey(ed, newPath, ed.fileName);
            }
            if (ed && this.currentEditor === ed) {
                this.currentFilePath = newPath;
                this.currentFileName = this.getFileNameFromPath(newPath);
            }
        } catch (e) { logWarn('updateTabFilePath 失败:', e); }
    }

    getSelectedText(fileName: unknown) {
        const editor = this.currentEditor;
        if (editor) {
            const selection = editor.getSelection();
            const model = editor.getModel();
            if (selection && model) {
                return (model as MonacoITextModel).getValueInRange(selection) || '';
            }
        }
        return '';
    }

    insertText(fileName: unknown, text: string) {
        const editor = this.currentEditor as EditorLike & { executeEdits(source: string, edits: unknown[], endOfLine?: unknown): unknown };
        if (editor) {
            const position = editor.getPosition();
            if (position) {
                editor.executeEdits('insert-text', [{
                    range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column),
                    text: text
                }]);
            }
        }
    }

    async saveFile(fileName: unknown) {
        const editor = this.currentEditor;
        if (editor) {
            const content = (editor.getValue as () => string)();
            let filePath = editor.filePath || this.currentFilePath;
            if (filePath && window.electronIPC) {
                try {
                    const model = editor.getModel ? editor.getModel() : null;
                    const uri = model ? await this.getDocumentUriForModel(model, filePath, this.currentFileName) : '';
                    if (uri && this.lspClient) {
                        await this.lspClient.notify('textDocument/didSave', {
                            textDocument: { uri },
                            text: content
                        });
                    }
                } catch (_) {}
                // LSP 通知等待期间可能移动了文件，写入前使用该编辑器当前的路径。
                filePath = editor.filePath || filePath;
                return await new Promise((resolve) => {
                    let settled = false;
                    let offFileSaved: (() => void) | null = null;
                    const finish = (result: { success: boolean; error?: string; timeout?: boolean }) => {
                        if (settled) return;
                        settled = true;
                        clearTimeout(timer);
                        try { if (typeof offFileSaved === 'function') offFileSaved(); } catch (_) { }
                        resolve(result);
                    };
                    const handleFileSaved = (event: unknown, savedPath: unknown, error: unknown) => {
                        if (savedPath !== filePath) return;
                        if (error) {
                            logError('保存失败:', error);
                            finish({ success: false, error: (error as { message?: string })?.message || String(error) });
                        } else {
                            this.markFileSaved(filePath);
                            finish({ success: true });
                        }
                    };
                    offFileSaved = window.electronIPC.on('file-saved', handleFileSaved);
                    // 主进程未回复时不能永久挂起；超时必须视为失败，避免清除未保存标记。
                    const timer = setTimeout(() => {
                        logWarn('等待保存确认超时:', filePath);
                        finish({ success: false, timeout: true, error: '保存确认超时' });
                    }, 10000);
                    window.electronIPC.send('save-file', filePath, content);
                });
            } else {
                logWarn('无法保存: 无文件路径或非Electron环境');
                return { success: false, error: 'no-path' };
            }
        }
        return { success: false, error: 'no-editor' };
    }

    markFileSaved(filePath: unknown) {
        if (window.tabManager) {
            const key = String(filePath || '').replace(/\\/g, '/');
            if (key && typeof window.tabManager.markTabAsSavedByUniqueKey === 'function') {
                window.tabManager.markTabAsSavedByUniqueKey(key);
                return;
            }
            const fileName = this.getFileNameFromPath(filePath as string | null);
            window.tabManager.markTabAsSaved(fileName);
        }
    }

    cleanupEditor(tabId: string) {
        logInfo('清理编辑器:', tabId);
        
        const editor = this.editors.get(tabId);
        if (editor) {
            try {
                const model = editor.getModel ? editor.getModel() : null;
                if (model) {
                    this.closeLspDocument(model);
                }
            } catch (_) {}
            editor.dispose();
            this.editors.delete(tabId);
        }
        
        const container = this.tabIdToContainer.get(tabId);
        if (container && container.parentNode) {
            container.parentNode.removeChild(container);
        }
        
        this.tabIdToFilePath.delete(tabId);
        const groupId = this.tabIdToGroupId.get(tabId);
        if (groupId && this.groupActiveTab.get(groupId) === tabId) {
            this.groupActiveTab.set(groupId, null);
        }
        this.tabIdToGroupId.delete(tabId);
        this.tabIdToContainer.delete(tabId);

        const diffEntry = this.diffEditors.get(tabId);
        if (diffEntry) {
            try { this.closeLspDocument(diffEntry.modifiedModel as LspModel | null); } catch (_) { }
            try { this.closeLspDocument(diffEntry.originalModel as LspModel | null); } catch (_) { }
            try { (diffEntry.originalModel as { dispose?: () => void })?.dispose?.(); } catch (_) { }
            try { (diffEntry.modifiedModel as { dispose?: () => void })?.dispose?.(); } catch (_) { }
            this.diffEditors.delete(tabId);
        }
        
        const modifiedEditor = editor?.getModifiedEditor ? editor.getModifiedEditor() : null;
        if (this.currentEditor === editor || this.currentEditor === modifiedEditor) {
            this.currentEditor = null;
            this.currentFilePath = null;
            this.currentFileName = null;
        }
    }

    async createDiffEditor(tabId: string, options: Record<string, unknown> = {}): Promise<MonacoIDiffEditor | null> {
        let container: HTMLDivElement | null = null;
        let originalModel: MonacoITextModel | null = null;
        let modifiedModel: MonacoITextModel | null = null;
        let diffEditor: MonacoIDiffEditor | null = null;
        try {
            const existing = this.editors.get(tabId);
            if (existing && existing.__isDiffEditor) {
                return this.showDiffEditor(tabId, options) as Promise<MonacoIDiffEditor | null>;
            }

            const groupId = (options.groupId || options.targetGroupId || 'group-1') as string;
            const editorArea = this.getGroupContainer(groupId);
            if (!editorArea) {
                logError('未找到编辑器区域，无法创建 Diff 视图');
                return null;
            }

            editorArea.querySelectorAll('.monaco-editor-container').forEach((c) => this.setEditorContainerVisible(c as HTMLElement, false));

            container = document.createElement('div');
            container.className = 'monaco-editor-container diff-editor-container';
            (container.dataset).tabId = tabId;
            (container.dataset).groupId = groupId;
            container.style.width = '100%';
            container.style.height = '100%';
            editorArea.appendChild(container);

            if (typeof monaco === 'undefined') {
                await this.waitForMonaco();
            }
            await this.ensureLspReady();
            this.registerCppSemanticHighlightingProviders();

            const originalPath = (options.originalPath as string || '');
            const modifiedPath = (options.modifiedPath as string || '');
            const originalFileName = this.getFileNameFromPath(originalPath) || options.label as string || 'original';
            const modifiedFileName = this.getFileNameFromPath(modifiedPath) || options.label as string || 'modified';
            const originalLanguage = this.getLanguageFromFileName(originalFileName);
            const modifiedLanguage = this.getLanguageFromFileName(modifiedFileName);

            const originalUri = monaco.Uri.parse(`inmemory://diff/${tabId}/original`);
            const modifiedUri = monaco.Uri.parse(`inmemory://diff/${tabId}/modified`);

            originalModel = monaco.editor.createModel((options.originalContent as string || ''), originalLanguage, originalUri);
            modifiedModel = monaco.editor.createModel((options.modifiedContent as string || ''), modifiedLanguage, modifiedUri);

            diffEditor = monaco.editor.createDiffEditor(container, {
                renderSideBySide: true,
                automaticLayout: true,
                'semanticHighlighting.enabled': true,
                readOnly: false,
                originalEditable: false,
                enableSplitViewResizing: true,
                renderIndicators: true,
                diffCodeLens: true,
                useInlineViewWhenSpaceIsLimited: false,
                renderMarginRevertIcon: false
            });

            diffEditor.setModel({ original: originalModel, modified: modifiedModel });

            try {
                await this.openLspDocument(modifiedModel, modifiedPath, modifiedFileName);
            } catch (_) {}

            diffEditor.__isDiffEditor = true;
            diffEditor.__diffMeta = {
                originalPath,
                modifiedPath,
                label: options.label || modifiedFileName || originalFileName
            };
            diffEditor.filePath = modifiedPath || originalPath || null;
            diffEditor.fileName = options.label || `${originalFileName} vs ${modifiedFileName}`;

            const diffEditorForClosure = diffEditor;
            diffEditor.getValue = () => {
                try {
                    const model = diffEditorForClosure.getModel?.();
                    return model?.modified?.getValue?.() || '';
                } catch (_) { return ''; }
            };

            diffEditor.setValue = (val: string) => {
                try {
                    const model = diffEditorForClosure.getModel?.();
                    if (model?.modified?.setValue) {
                        model.modified.setValue(val);
                    }
                } catch (_) { }
            };

            this.editors.set(tabId, diffEditor as unknown as EditorLike);
            this.diffEditors.set(tabId, { originalModel, modifiedModel } as unknown as EditorLike);
            this.tabIdToContainer.set(tabId, container);
            this.tabIdToGroupId.set(tabId, groupId);
            this.tabIdToFilePath.set(tabId, String(diffEditor.filePath || ''));
            this.groupActiveTab.set(groupId, tabId);

            this.currentEditor = (diffEditor.getModifiedEditor ? diffEditor.getModifiedEditor() : diffEditor) as unknown as EditorLike;
            this.currentFilePath = String(diffEditor.filePath || '');
            this.currentFileName = String(diffEditor.fileName || 'diff');

            return diffEditor;
        } catch (error) {
            logError('创建 Diff 编辑器失败:', error);
            // 失败时回滚已创建的容器与模型，避免出现打不开的空白 diff 标签和资源泄漏。
            try { if (diffEditor) diffEditor.dispose(); } catch (_) { }
            try { if (originalModel) originalModel.dispose(); } catch (_) { }
            try { if (modifiedModel) modifiedModel.dispose?.(); } catch (_) { }
            try { if (container && container.parentNode) container.parentNode.removeChild(container); } catch (_) { }
            return null;
        }
    }

    async showDiffEditor(tabId: string, options: Record<string, unknown> = {}): Promise<MonacoIDiffEditor | EditorLike | null> {
        try {
            const editor = this.editors.get(tabId);
            if (!editor || !editor.__isDiffEditor) {
                if (options && Object.keys(options).length > 0) {
                    return await this.createDiffEditor(tabId, options);
                }
                return null;
            }

            const groupId = (options.groupId || this.tabIdToGroupId.get(tabId) || 'group-1') as string;
            const editorArea = this.getGroupContainer(groupId);
            if (!editorArea) {
                logError('未找到目标编辑器区域，无法显示 Diff 视图');
                return null;
            }

            editorArea.querySelectorAll('.monaco-editor-container').forEach((c) => this.setEditorContainerVisible(c as HTMLElement, false));

            const container = this.tabIdToContainer.get(tabId) || null;
            if (container) {
                if (container.parentElement !== editorArea) {
                    editorArea.appendChild(container);
                }
                this.setEditorContainerVisible(container, true);
            }

            (editor.layout as () => void)();
            this.currentEditor = editor.getModifiedEditor ? editor.getModifiedEditor() : editor;
            const diffMeta = (editor.__diffMeta as { modifiedPath?: string | null; originalPath?: string | null; label?: string | null }) || {};
            this.currentFilePath = diffMeta.modifiedPath || diffMeta.originalPath || this.tabIdToFilePath.get(tabId) || null;
            this.currentFileName = diffMeta.label || this.getFileNameFromPath(this.currentFilePath) || 'diff';
            this.tabIdToGroupId.set(tabId, groupId);
            this.groupActiveTab.set(groupId, tabId);
            return editor;
        } catch (error) {
            logError('显示 Diff 编辑器失败:', error);
            return null;
        }
    }

    updateSettings(settings: Record<string, unknown> | null | undefined) {
        if (settings && Object.prototype.hasOwnProperty.call(settings, 'syntaxColorsByTheme')) {
            this.syntaxColorsByTheme = this.normalizeSyntaxColorsByTheme(settings.syntaxColorsByTheme);
        }
        if (settings && Object.prototype.hasOwnProperty.call(settings, 'syntaxFontStyles')) {
            this.syntaxStyles = this.normalizeSyntaxStyles(settings.syntaxFontStyles);
        }
        this.updateFormatterSettings(settings);
        this.updateClangFormatSettings(settings);

        if (this.currentEditor && settings) {
            const updateOptions: Record<string, unknown> = {};
            updateOptions['semanticHighlighting.enabled'] = true;
            let targetFontSize: number | null = null;
            if (settings.fontSize !== undefined) {
                const fontSize = parseInt(settings.fontSize as string, 10);
                if (!Number.isNaN(fontSize)) {
                    updateOptions.fontSize = fontSize;
                    targetFontSize = fontSize;
                }
            } else {
                try {
                    targetFontSize = (this.currentEditor.getOptions().get(monaco.editor.EditorOption.fontSize) || null) as number | null;
                } catch (_) { }
            }

            if (settings.lineHeight !== undefined) {
                const parsedLineHeight = parseInt(settings.lineHeight as string, 10);
                this.lineHeightSetting = !Number.isNaN(parsedLineHeight) && parsedLineHeight > 0 ? parsedLineHeight : 0;
            }

            if (targetFontSize !== null || settings.lineHeight !== undefined) {
                updateOptions.lineHeight = this.getLineHeightValue(targetFontSize, this.lineHeightSetting);
            }
            
            if (settings.fontFamily) {
                if (window.fontDetector) {
                    updateOptions.fontFamily = window.fontDetector.validateFont(settings.fontFamily as string);
                } else {
                    updateOptions.fontFamily = settings.fontFamily;
                }
            } else if (settings.font) {
                if (window.fontDetector) {
                    updateOptions.fontFamily = window.fontDetector.validateFont(settings.font as string);
                } else {
                    updateOptions.fontFamily = settings.font;
                }
            }

            if (settings.tabSize !== undefined) {
                const parsedTabSize = parseInt(settings.tabSize as string, 10);
                if (!Number.isNaN(parsedTabSize) && parsedTabSize > 0) {
                    updateOptions.tabSize = parsedTabSize;
                }
            }
            
            if (settings.wordWrap !== undefined) {
                updateOptions.wordWrap = settings.wordWrap ? 'on' : 'off';
            }
            if (settings.foldingEnabled !== undefined) {
                updateOptions.folding = !!settings.foldingEnabled;
            }
            if (settings.stickyScrollEnabled !== undefined) {
                updateOptions.stickyScroll = { enabled: !!settings.stickyScrollEnabled };
            }
            if (settings.fontLigaturesEnabled !== undefined) {
                updateOptions.fontLigatures = !!settings.fontLigaturesEnabled;
            }
            if (settings.fontLigaturesEnabled !== undefined) {
                updateOptions.fontLigatures = !!settings.fontLigaturesEnabled;
            }

            if (settings.syntaxCheckEnabled !== undefined) {
                this.setSyntaxCheckEnabled(settings.syntaxCheckEnabled);
            }

            if (settings.enableAutoCompletion !== undefined) {
                const enabled = settings.enableAutoCompletion !== false;
                this._lspCompletionEnabled = enabled;
                updateOptions.quickSuggestions = enabled ? true : false;
                updateOptions.suggestOnTriggerCharacters = enabled ? true : false;
                updateOptions.wordBasedSuggestions = enabled ? 'currentDocument' : 'off';
                updateOptions.tabCompletion = enabled ? 'on' : 'off';
                updateOptions.acceptSuggestionOnEnter = enabled ? 'on' : 'off';
                updateOptions.parameterHints = { enabled };

                if (!enabled) {
                    this.disableEnhancedCompletionProviders();
                } else {
                    this.registerEnhancedCompletionProvider(this.currentEditor);
                }
            }
            
            this.currentEditor.updateOptions?.(updateOptions);
            setTimeout(() => {
                if (this.currentEditor && this.currentEditor.layout) {
                    const editorForZoom = this.currentEditor as EditorLike & { layout(): void; trigger(s: string, a: string, p?: unknown): unknown };
                    editorForZoom.layout();
                    setTimeout(() => {
                        editorForZoom.layout();
                        editorForZoom.trigger('source', 'editor.action.fontZoomReset');
                    }, 50);
                }
            }, 100);
        }
    }

    updateFormatterSettings(settings: Record<string, unknown> | null | undefined = {}) {
        if (!settings || typeof settings !== 'object') {
            return;
        }
        if (Object.prototype.hasOwnProperty.call(settings, 'formatterIndentStyle')) {
            const style = String(settings.formatterIndentStyle || 'editor').trim().toLowerCase();
            this.formatterIndentStyle = ['editor', 'spaces', 'tabs'].includes(style) ? style : 'editor';
        }
    }

    getDefaultClangFormatStyle() {
        return {
            BasedOnStyle: 'LLVM',
            IndentWidth: 4,
            TabWidth: 4,
            UseTab: 'Never',
            ColumnLimit: 0,
            BreakBeforeBraces: 'Attach',
            AllowShortIfStatementsOnASingleLine: 'Never',
            AllowShortFunctionsOnASingleLine: 'Empty',
            IndentCaseLabels: false,
            PointerAlignment: 'Left',
            SpaceBeforeParens: 'ControlStatements',
            SortIncludes: true,
            AlignConsecutiveAssignments: false,
            AlignConsecutiveDeclarations: false
        };
    }

    normalizeClangFormatStyle(raw: Record<string, unknown> | null = null) {
        const defaults = this.getDefaultClangFormatStyle();
        const normalized = { ...defaults };
        if (!raw || typeof raw !== 'object') {
            return normalized;
        }

        const toInt = (value: unknown, fallback: number): number => {
            const parsed = parseInt(value as string, 10);
            return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
        };
        const toBool = (value: unknown, fallback: boolean): boolean => {
            if (typeof value === 'boolean') return value;
            if (typeof value === 'string') {
                const lowered = value.trim().toLowerCase();
                if (['true', 'yes', 'on'].includes(lowered)) return true;
                if (['false', 'no', 'off'].includes(lowered)) return false;
            }
            return fallback;
        };
        const toEnum = (value: unknown, allowed: string[], fallback: string): string => {
            const rawValue = String(value || '').trim();
            if (!rawValue) return fallback;
            const matched = allowed.find((item) => item.toLowerCase() === rawValue.toLowerCase());
            return matched || fallback;
        };

        normalized.BasedOnStyle = toEnum(raw.BasedOnStyle, ['LLVM', 'Google', 'Mozilla', 'Chromium', 'Microsoft', 'WebKit'], defaults.BasedOnStyle);
        normalized.IndentWidth = toInt(raw.IndentWidth, defaults.IndentWidth);
        normalized.TabWidth = toInt(raw.TabWidth, normalized.IndentWidth);
        normalized.UseTab = toEnum(raw.UseTab, ['Never', 'ForIndentation', 'ForContinuationAndIndentation', 'Always'], defaults.UseTab);
        normalized.ColumnLimit = toInt(raw.ColumnLimit, defaults.ColumnLimit);
        normalized.BreakBeforeBraces = toEnum(raw.BreakBeforeBraces, ['Attach', 'LLVM', 'Stroustrup', 'Allman', 'GNU', 'Mozilla', 'WebKit', 'Custom'], defaults.BreakBeforeBraces);
        normalized.AllowShortIfStatementsOnASingleLine = toEnum(raw.AllowShortIfStatementsOnASingleLine, ['Never', 'WithoutElse', 'OnlyFirstIf', 'AllIfsAndElse', 'Always'], defaults.AllowShortIfStatementsOnASingleLine);
        normalized.AllowShortFunctionsOnASingleLine = toEnum(raw.AllowShortFunctionsOnASingleLine, ['None', 'Empty', 'Inline', 'All'], defaults.AllowShortFunctionsOnASingleLine);
        normalized.IndentCaseLabels = toBool(raw.IndentCaseLabels, defaults.IndentCaseLabels);
        normalized.PointerAlignment = toEnum(raw.PointerAlignment, ['Left', 'Right', 'Middle'], defaults.PointerAlignment);
        normalized.SpaceBeforeParens = toEnum(raw.SpaceBeforeParens, ['Never', 'ControlStatements', 'Always', 'Custom'], defaults.SpaceBeforeParens);
        normalized.SortIncludes = toBool(raw.SortIncludes, defaults.SortIncludes);
        normalized.AlignConsecutiveAssignments = toBool(raw.AlignConsecutiveAssignments, defaults.AlignConsecutiveAssignments);
        normalized.AlignConsecutiveDeclarations = toBool(raw.AlignConsecutiveDeclarations, defaults.AlignConsecutiveDeclarations);

        if (Object.prototype.hasOwnProperty.call(raw, 'formatterIndentStyle') && !Object.prototype.hasOwnProperty.call(raw, 'UseTab')) {
            const legacyStyle = String(raw.formatterIndentStyle || '').trim().toLowerCase();
            if (legacyStyle === 'tabs') {
                normalized.UseTab = 'Always';
            } else if (legacyStyle === 'spaces') {
                normalized.UseTab = 'Never';
            }
        }

        return normalized;
    }

    updateClangFormatSettings(settings: Record<string, unknown> | null | undefined = {}) {
        if (!settings || typeof settings !== 'object') {
            return;
        }

        const source = (settings.clangFormatStyle || settings.clangFormat || settings.clangFormatSettings || null) as Record<string, unknown> | null;
        if (source && typeof source === 'object') {
            this.clangFormatStyle = this.normalizeClangFormatStyle(source);
            return;
        }

        if (Object.prototype.hasOwnProperty.call(settings, 'formatterIndentStyle')) {
            const legacyStyle = String(settings.formatterIndentStyle || '').trim().toLowerCase();
            this.clangFormatStyle = this.normalizeClangFormatStyle({
                ...this.getDefaultClangFormatStyle(),
                UseTab: legacyStyle === 'tabs' ? 'Always' : 'Never'
            });
            return;
        }

        if (!this.clangFormatStyle) {
            this.clangFormatStyle = this.getDefaultClangFormatStyle();
        }
    }
    
    
    async newFile(fileName: string | null) {
        logInfo('MonacoEditorManager: 创建新文件:', fileName);
        
        if (!fileName) {
            fileName = this.generateNewFileName();
        }
        
        let defaultContent = '';
        if (fileName.endsWith('.cpp') || fileName.endsWith('.cc') || fileName.endsWith('.cxx')) {
            try {
                if (window.electronAPI && window.electronAPI.getAllSettings) {
                    const settings = await window.electronAPI.getAllSettings();
                    if (settings && settings.cppTemplate) {
                        defaultContent = settings.cppTemplate as string;
                    } else {
                        defaultContent = '';
                    }
                }
            } catch (error) {
                logWarn('获取设置模板失败，新建空文件。', error);
                defaultContent = '';
            }
        }
        
        if (window.tabManager) {
            await window.tabManager.openFile(fileName, defaultContent, true, null);
        } else {
            const tabId = this.generateTabId(fileName, null);
            await this.createNewEditor(tabId, fileName, defaultContent);
        }
        
        logInfo('新文件创建完成:', fileName);
    }
    
    generateNewFileName() {
        let counter = 1;
        let fileName = `untitled-${counter}.cpp`;
        
        while (window.tabManager && window.tabManager.tabs && window.tabManager.tabs.has(fileName)) {
            counter++;
            fileName = `untitled-${counter}.cpp`;
        }
        
        return fileName;
    }

    addWheelZoomListenerToEditorArea(editor: unknown) {
    const editorArea = (document.querySelector as (selector: string) => Element | null)('.editor-groups') as HTMLElement | null;
        if (!editorArea || editorArea.hasGlobalWheelZoomListener) {
            return;
        }
                
        editorArea.addEventListener('wheel', (e: WheelEvent) => {
            
            if (e.ctrlKey) {
                const ed = this.currentEditor;
                if (!ed) return;
                e.preventDefault();
                e.stopPropagation();

                try {
                    const currentOptions = ed.getOptions();
                    if (!currentOptions) return;
                    const currentFontSize = Number(currentOptions.get(monaco.editor.EditorOption.fontSize) || 14);
                    let newFontSize = currentFontSize;
                    if (e.deltaY < 0) {
                        newFontSize = Math.min(currentFontSize + 1, 72);
                    } else {
                        newFontSize = Math.max(currentFontSize - 1, 8);
                    }

                    if (newFontSize !== currentFontSize) {
                        (ed.updateOptions as (o: unknown) => void)({
                            fontSize: newFontSize,
                            lineHeight: this.getLineHeightValue(newFontSize, this.lineHeightSetting)
                        });
                        
                        if (window.electronAPI && window.electronAPI.updateSettings) {
                            window.electronAPI.updateSettings({ fontSize: newFontSize }).then(() => {
                            }).catch(err => {
                            });
                        } else {
                        }
                        
                        document.documentElement.style.setProperty('--editor-font-size', newFontSize + 'px');

                        setTimeout(() => {
                            (ed.layout as () => void)();
                        }, 50);
                    } else {
                    }
                } catch (error) {
                }
            } else {
            }
        }, true); // 使用事件捕获模式
        
    editorArea.hasGlobalWheelZoomListener = true;
    }

    addWheelZoomListener(editor: EditorLike | null, container: HTMLElement | null) {
        if (!container || container.hasWheelZoomListener) {
            return; // 避免重复添加
        }
        // 触控板捏合（Ctrl+wheel）会以极高频率发出很小的 deltaY，
        // 逐事件直接 ±1 档会造成明显抖动。这里把 deltaY 累积到阈值后才缩放一档，
        // 并按帧合并，既保证平滑又保留鼠标滚轮的“一格一档”手感。
        const WHEEL_ZOOM_UNIT = 100; // 累积多少 deltaY 缩放一档
        const MAX_STEPS_PER_FRAME = 3; // 单帧最多缩放档数，避免惯性滚动时跳变
        let wheelRAF: number | null = null;
        let wheelAccum = 0;

        const persistFontSize = (newFontSize: number) => {
            if (this._pendingFontSizeSave) {
                clearTimeout(this._pendingFontSizeSave);
            }
            // 缩放过程中频繁写设置会阻塞主进程，这里延后合并保存
            this._pendingFontSizeSave = setTimeout(() => {
                this._pendingFontSizeSave = null;
                try {
                    window.electronAPI?.updateSettings?.({ fontSize: newFontSize })?.catch?.((err) => {
                        logError('[字体调整] 更新字体大小设置失败:', err);
                    });
                } catch (err) {
                    logError('[字体调整] 更新字体大小设置失败:', err);
                }
            }, 400);
        };

        const wheelHandler = (e: WheelEvent) => {
            if (!e.ctrlKey) {
                return;
            }
            if (e.__oicppZoomHandled) {
                return; // 同一事件可能在多个节点上被监听，避免重复累加
            }
            e.__oicppZoomHandled = true;
            e.preventDefault();
            e.stopPropagation();

            let delta = e.deltaY;
            if (e.deltaMode === 1) { // 以行为单位
                delta *= 16;
            } else if (e.deltaMode === 2) { // 以页为单位
                delta *= 100;
            }
            wheelAccum += delta;

            if (wheelRAF) return;
            wheelRAF = requestAnimationFrame(() => {
                wheelRAF = null;
                let magnitude = Math.round(Math.abs(wheelAccum) / WHEEL_ZOOM_UNIT);
                if (magnitude === 0) return; // 尚未达到阈值，继续累积，避免抖动
                magnitude = Math.min(magnitude, MAX_STEPS_PER_FRAME);
                const steps = wheelAccum < 0 ? -magnitude : magnitude;
                wheelAccum -= steps * WHEEL_ZOOM_UNIT;
                try {
                    const currentFontSize = ((editor as Required<EditorLike>).getOptions()?.get(monaco.editor.EditorOption.fontSize) || 8) as number;
                    // deltaY > 0（向下/捏合缩小）时降低字号
                    const newFontSize = Math.max(8, Math.min(72, currentFontSize - steps));
                    if (newFontSize !== currentFontSize) {
                        (editor as Required<EditorLike>).updateOptions({
                            fontSize: newFontSize,
                            lineHeight: this.getLineHeightValue(newFontSize, this.lineHeightSetting)
                        });
                        persistFontSize(newFontSize);
                        document.documentElement.style.setProperty('--editor-font-size', newFontSize + 'px');
                        (editor as Required<EditorLike>).layout();
                    }
                } catch (error) {
                    logError('[字体调整] 调整字体大小时发生错误:', error);
                    wheelAccum = 0;
                }
            });
        };
        container.addEventListener('wheel', wheelHandler, { capture: true, passive: false });
        try {
            const dom = (editor as Required<EditorLike>).getDomNode && (editor as Required<EditorLike>).getDomNode();
            if (dom && !dom._wheelZoomHooked) {
                dom.addEventListener('wheel', wheelHandler, { capture: true, passive: false });
                dom._wheelZoomHooked = true;
            }
        } catch (_) {}

    container.hasWheelZoomListener = true;
    }

    updateAllEditorsSettings(settings: Record<string, unknown>) {
               
        this.updateSettings(settings);
        this.updateFormatterSettings(settings);
        
    this.editors.forEach((editor, fileName) => {
            if (editor && editor !== this.currentEditor) {
                const updateOptions: Record<string, unknown> = {};
                updateOptions['semanticHighlighting.enabled'] = true;
                let targetFontSize: number | null = null;
                if (settings.fontSize !== undefined) {
                    const fontSize = parseInt(settings.fontSize as string, 10);
                    if (!Number.isNaN(fontSize)) {
                        updateOptions.fontSize = fontSize;
                        targetFontSize = fontSize;
                    }
                } else {
                    try {
                        targetFontSize = (editor.getOptions()?.get(monaco.editor.EditorOption.fontSize) || null) as number | null;
                    } catch (_) { }
                }

                if (settings.lineHeight !== undefined) {
                    const parsedLineHeight = parseInt(settings.lineHeight as string, 10);
                    this.lineHeightSetting = !Number.isNaN(parsedLineHeight) && parsedLineHeight > 0 ? parsedLineHeight : 0;
                }

                if (targetFontSize !== null || settings.lineHeight !== undefined) {
                    updateOptions.lineHeight = this.getLineHeightValue(targetFontSize, this.lineHeightSetting);
                }
                if (settings.fontFamily || settings.font) {
                    const fontToValidate = settings.fontFamily || settings.font;
                    if (window.fontDetector) {
                        updateOptions.fontFamily = window.fontDetector.validateFont(fontToValidate as string);
                    } else {
                        updateOptions.fontFamily = fontToValidate;
                    }
                }
                if (settings.tabSize !== undefined) {
                    const parsedTabSize = parseInt(settings.tabSize as string, 10);
                    if (!Number.isNaN(parsedTabSize) && parsedTabSize > 0) {
                        updateOptions.tabSize = parsedTabSize;
                    }
                }
                if (settings.wordWrap !== undefined) {
                    updateOptions.wordWrap = settings.wordWrap ? 'on' : 'off';
                }
                if (settings.foldingEnabled !== undefined) {
                    updateOptions.folding = !!settings.foldingEnabled;
                }
                if (settings.stickyScrollEnabled !== undefined) {
                    updateOptions.stickyScroll = { enabled: !!settings.stickyScrollEnabled };
                }
                if (settings.fontLigaturesEnabled !== undefined) {
                    updateOptions.fontLigatures = !!settings.fontLigaturesEnabled;
                }

                if (settings.syntaxCheckEnabled !== undefined) {
                    this.setSyntaxCheckEnabled(settings.syntaxCheckEnabled);
                }

                if (settings.enableAutoCompletion !== undefined) {
                    const enabled = settings.enableAutoCompletion !== false;
                    this._lspCompletionEnabled = enabled;
                    updateOptions.quickSuggestions = enabled ? true : false;
                    updateOptions.suggestOnTriggerCharacters = enabled ? true : false;
                    updateOptions.wordBasedSuggestions = enabled ? 'currentDocument' : 'off';
                    updateOptions.tabCompletion = enabled ? 'on' : 'off';
                    updateOptions.acceptSuggestionOnEnter = enabled ? 'on' : 'off';
                    updateOptions.parameterHints = { enabled };
                }

                
                try {
                    (editor.updateOptions as (o: unknown) => void)(updateOptions);
                    const editorContainer = (document.querySelector as (selector: string) => Element | null)(`[data-tab-id="${fileName}"]`);
                    if (editorContainer) {
                        this.addWheelZoomListener(editor, editorContainer as HTMLElement);
                    }
                    
                    setTimeout(() => {
                        if (editor && editor.layout) {
                            editor.layout();
                                                        
                            setTimeout(() => {
                                (editor.layout as () => void)();
                                (editor.trigger as (source: string, kind: unknown) => void)('source', 'editor.action.fontZoomReset');
                            }, 50);
                        }
                    }, 100);
                } catch (error) {
                    logError(`更新编辑器 ${fileName} 设置失败:`, error);
                }
            }
        });

        if (settings && settings.enableAutoCompletion !== undefined) {
            const enabled = settings.enableAutoCompletion !== false;
            this._lspCompletionEnabled = enabled;
            if (!enabled) {
                this.disableEnhancedCompletionProviders();
            } else {
                try {
                    if (this.currentEditor) {
                        this.registerEnhancedCompletionProvider(this.currentEditor);
                    }
                } catch (_) {}
            }
        }
        
        if ((settings.theme !== undefined || settings.syntaxColorsByTheme !== undefined || settings.syntaxFontStyles !== undefined || settings.syntaxColors !== undefined) && typeof monaco !== 'undefined' && monaco.editor) {
            const fallbackTheme = document?.body?.getAttribute('data-theme') || 'dark';
            const selectedTheme = settings.theme !== undefined ? settings.theme : fallbackTheme;
            const resolvedTheme = this.resolveMonacoTheme(selectedTheme, settings);
            try {
                monaco.editor.setTheme(resolvedTheme);
                this.updateIndentGuideTone(resolvedTheme);
            } catch (e) {
                logWarn('切换主题失败:', e);
            }
        }

        if (settings && (
            settings.unifiedPreprocessorColor !== undefined
            || settings.theme !== undefined
            || settings.syntaxColorsByTheme !== undefined
            || settings.syntaxColors !== undefined
        )) {
            if (settings.unifiedPreprocessorColor !== undefined) {
                this.unifiedPreprocessorColor = !!settings.unifiedPreprocessorColor;
            }
            const selectedTheme = settings.theme || document?.body?.getAttribute('data-theme') || 'dark';
            const syntaxOverride = this.getThemeSyntaxOverride(selectedTheme, settings);
            this.editors.forEach((value) => {
                const editor = value?.getModifiedEditor ? value.getModifiedEditor() : value;
                this.updatePreprocessorLineDecorations(
                    editor,
                    this.unifiedPreprocessorColor,
                    syntaxOverride.colors.preprocessor
                );
            });
        }
    }

    setSyntaxCheckEnabled(enabled: unknown) {
        const nextEnabled = enabled !== false;
        const changed = this._syntaxCheckEnabled !== nextEnabled;
        this._syntaxCheckEnabled = nextEnabled;

        if (!nextEnabled) {
            this.clearAllLspDiagnostics();
            return;
        }

        if (changed) {
            this.refreshAllLspDiagnostics();
        }
    }

    clearAllLspDiagnostics() {
        try {
            if (typeof monaco === 'undefined' || !monaco.editor) return;
            const models = monaco.editor.getModels ? monaco.editor.getModels() : [];
            for (const model of models) {
                try {
                    monaco.editor.setModelMarkers(model, this.lspMarkerOwner as unknown[], []);
                } catch (_) { }
            }
        } catch (err) {
            logWarn('[LSP] 清理语法检查标记失败:', (err as { message?: string })?.message || err);
        }
    }

    refreshAllLspDiagnostics() {
        try {
            for (const model of this._lspDocuments.keys()) {
                if (model) {
                    this.sendLspDidChange(model as LspModel);
                }
            }
        } catch (err) {
            logWarn('[LSP] 刷新语法检查失败:', (err as { message?: string })?.message || err);
        }
    }

    disableEnhancedCompletionProviders() {
        try {
            if (this._lspProviders instanceof Map) {
                for (const [key, disp] of this._lspProviders.entries()) {
                    try { disp?.dispose?.(); } catch (_) { }
                    this._lspProviders.delete(key);
                }
            }
            this._lspProvidersReady = false;
            if (this.completionProviders instanceof Map) {
                for (const [lang, disp] of this.completionProviders.entries()) {
                    try { disp?.dispose?.(); } catch (_) { }
                    this.completionProviders.delete(lang);
                }
            }
        } catch (_) {
        }
    }

    async copyToClipboard(text: string) {
        let success = false;
        
        if (!success && window.electronAPI && typeof window.electronAPI.clipboardWriteText === 'function') {
            try {
                const result = await window.electronAPI.clipboardWriteText(text);
                if (result && result.success) {
                    logInfo('使用IPC API复制成功');
                    success = true;
                } else {
                    logWarn('IPC API复制失败:', result ? result.error : '未知错误');
                }
            } catch (ipcErr) {
                logWarn('IPC剪贴板写入失败:', ipcErr);
            }
        }
        
        if (!success && navigator.clipboard && navigator.clipboard.writeText) {
            try {
                await navigator.clipboard.writeText(text);
                logInfo('使用Clipboard API复制成功');
                success = true;
            } catch (clipboardErr) {
                logWarn('Clipboard API写入失败:', clipboardErr);
            }
        }
        
        if (!success) {
            try {
                const textarea = document.createElement('textarea');
                textarea.value = text;
                textarea.style.position = 'fixed';
                textarea.style.left = '-9999px';
                textarea.style.top = '-9999px';
                textarea.style.opacity = '0';
                textarea.setAttribute('readonly', '');
                document.body.appendChild(textarea);
                
                textarea.select();
                textarea.setSelectionRange(0, text.length);
                
                const successful = document.execCommand('copy');
                document.body.removeChild(textarea);
                
                if (successful) {
                    logInfo('使用execCommand复制成功');
                    success = true;
                } else {
                    logWarn('execCommand复制失败');
                }
            } catch (execErr) {
                logError('execCommand复制出错:', execErr);
            }
        }
        
        if (!success) {
            logError('所有复制方法都失败了');
        }
        
        return success;
    }
    
    async readFromClipboard() {
        let text: string | null = null;
        
        if (!text && window.electronAPI && typeof window.electronAPI.clipboardReadText === 'function') {
            try {
                const result = await window.electronAPI.clipboardReadText();
                const r = result as { success?: boolean; text?: string; error?: string } | undefined;
                if (r && r.success && r.text) {
                    logInfo('使用IPC API读取剪贴板成功');
                    return r.text;
                } else {
                    logWarn('IPC API读取失败:', r ? r.error : '未知错误');
                }
            } catch (ipcErr) {
                logWarn('IPC剪贴板读取失败:', ipcErr);
            }
        }
        
        if (navigator.clipboard && navigator.clipboard.readText) {
            try {
                text = await navigator.clipboard.readText();
                if (text) {
                    logInfo('使用Clipboard API读取剪贴板成功');
                    return text;
                }
            } catch (clipboardErr) {
                logWarn('Clipboard API读取失败:', clipboardErr);
            }
        }
        
        try {
            const textarea = document.createElement('textarea');
            textarea.style.position = 'fixed';
            textarea.style.left = '-9999px';
            textarea.style.top = '-9999px';
            textarea.style.opacity = '0';
            document.body.appendChild(textarea);
            
            textarea.focus();
            const successful = document.execCommand('paste');
            
            if (successful && textarea.value) {
                text = textarea.value;
                logInfo('使用execCommand读取剪贴板成功');
            }
            
            document.body.removeChild(textarea);
        } catch (execErr) {
            logWarn('execCommand读取剪贴板失败:', execErr);
        }
        
        if (!text) {
            logWarn('所有剪贴板读取方法都失败了');
        }
        
        return text || '';
    }

    async formatCode(): Promise<boolean | void> {
        if (this.currentEditor && (this.currentEditor as unknown as { getModel?: unknown }).getModel) {
            try {
                logInfo('开始格式化代码...');
                
                const model = (this.currentEditor.getModel as () => MonacoITextModel)();
                const language = (model.getLanguageId as () => string)();
                logInfo('当前文件语言:', language);
                
                if (language === 'cpp' || language === 'c') {
                    return await this.formatCppCode();
                }
                
                const formatAction = ((this.currentEditor as MonacoIStandaloneCodeEditor).getAction as (id: string) => { run: () => Promise<void> } | undefined)('editor.action.formatDocument');
                if (formatAction) {
                    await formatAction.run();
                    logInfo('代码格式化完成');
                    return true;
                } 
                return false;
            } catch (error) {
                logError('代码格式化失败:', error);
            }
        } else {
            logWarn('当前没有可用的编辑器实例');
            return false;
        }
    }

    async formatCppCode() {
        try {
            const model = (this.currentEditor as unknown as { getModel: () => MonacoITextModel }).getModel();
            const content = (model.getValue as () => string)();

            const opts = (this.currentEditor as unknown as { getOptions: () => { get: (k: unknown) => number | undefined } }).getOptions();
            const editorTabSize = opts.get(monaco.editor.EditorOption.tabSize) || 4;
            const style = this.normalizeClangFormatStyle(this.clangFormatStyle);
            const tabSize = style.IndentWidth || editorTabSize;
            const insertSpaces = style.UseTab === 'Never';

            let formattedContent = content;
            if (window.cppFormatter && typeof window.cppFormatter.format === 'function') {
                formattedContent = (window.cppFormatter.format as unknown as (text: string, opts: unknown) => string)(content, {
                    tabSize,
                    insertSpaces: !!insertSpaces,
                    clangFormatStyle: style
                });
            } else {
                formattedContent = content;
            }

            // Formatting must never introduce invisible trailing blanks. They
            // are especially confusing when a line is selected or copied.
            formattedContent = formattedContent.replace(/[\t ]+(?=\r?\n|$)/g, '');
            
            if (formattedContent !== content) {
                const range = (model as { getFullModelRange: () => unknown }).getFullModelRange();
                const edit = {
                    range: range,
                    text: formattedContent
                };
                
                ((this.currentEditor as unknown) as { executeEdits: (s: string, e: unknown[]) => void }).executeEdits('format', [edit]);
                return true;
            } else {
                return true;
            }
        } catch (error) {
            logError('C++代码格式化失败:', error);
            return false;
        }
    }

    
    registerEnhancedCompletionProvider(editor: EditorLike | null) {
        this.registerAllLspProviders();
    }

    isInComment(model: MonacoITextModel, position: { lineNumber: number; column: number }): boolean {
        const lineContent = model.getLineContent(position.lineNumber);
        const beforeCursor = lineContent.substring(0, position.column - 1);
        
        const singleLineCommentIndex = beforeCursor.indexOf('//');
        if (singleLineCommentIndex !== -1) {
            return true;
        }
        
        const fullText = model.getValue();
        const offset = model.getOffsetAt(position);
        
        let inMultiLineComment = false;
        let i = 0;
        while (i < offset) {
            if (fullText.substring(i, i + 2) === '/*') {
                inMultiLineComment = true;
                i += 2;
            } else if (fullText.substring(i, i + 2) === '*/' && inMultiLineComment) {
                inMultiLineComment = false;
                i += 2;
            } else {
                i++;
            }
        }
        
        return inMultiLineComment;
    }

    parseFunctionsWithLocations(model: MonacoITextModel) {
        const text = model.getValue();
        const regex = /(^|\n)\s*([\w:\<\>\~\*&\s]+?)\s+([A-Za-z_~][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*(?:const\s*)?(?:\{|;)/gm;
        const list = [] as unknown[];
        let m;
        while ((m = regex.exec(text)) !== null) {
            const signatureRet = (m[2] || '').trim();
            const name = (m[3] || '').trim();
            if (!name || ['if','while','for','switch','catch'].includes(name)) continue;
            const idx = m.index + (m[1] ? m[1].length : 0);
            const pos = model.getPositionAt(idx);
            list.push({
                name,
                returnType: signatureRet,
                params: (m[4] || '').trim() || 'void',
                position: pos,
                detail: `${signatureRet} ${name}(${(m[4]||'').trim()})`
            });
        }
        return list;
    }

    showFunctionPicker() {
        try {
            const editor = this.currentEditor;
            const model = editor?.getModel?.();
            if (!editor || !model) return;
            const funcs = this.parseFunctionsWithLocations(model);
            if (!funcs.length) {
                return;
            }

            let overlay = document.getElementById('oicpp-func-picker');
            if (!overlay) {
                overlay = document.createElement('div');
                overlay.id = 'oicpp-func-picker';
                overlay.style.position = 'fixed';
                overlay.style.left = '50%';
                overlay.style.top = '20%';
                overlay.style.transform = 'translateX(-50%)';
                overlay.style.zIndex = '10000';
                overlay.style.background = 'var(--bg, #1e1e1e)';
                overlay.style.color = '#ddd';
                overlay.style.border = '1px solid #555';
                overlay.style.borderRadius = '6px';
                overlay.style.boxShadow = '0 6px 24px rgba(0,0,0,.4)';
                overlay.style.width = 'min(700px, 90vw)';
                overlay.style.maxHeight = '60vh';
                overlay.style.display = 'flex';
                overlay.style.flexDirection = 'column';
                overlay.style.overflow = 'hidden';

                const input = document.createElement('input');
                input.type = 'text';
                input.placeholder = '输入函数名过滤，回车跳转，Esc关闭';
                input.style.padding = '10px 12px';
                input.style.fontSize = '14px';
                input.style.border = 'none';
                input.style.outline = 'none';
                input.style.background = 'transparent';
                input.style.color = 'inherit';
                input.style.borderBottom = '1px solid #444';

                const listEl = document.createElement('div');
                listEl.style.overflow = 'auto';
                listEl.style.maxHeight = '50vh';
                listEl.style.padding = '6px 0';

                overlay.appendChild(input);
                overlay.appendChild(listEl);
                document.body.appendChild(overlay);

                overlay._input = input;
                overlay._list = listEl;

                let active = 0;
                let filtered: { name: string; detail: string; position: { lineNumber: number; column: number } }[] = [];
                const render = () => {
                    listEl.innerHTML = '';
                    filtered.forEach((f, idx) => {
                        const row = document.createElement('div');
                        row.style.padding = '6px 12px';
                        row.style.cursor = 'pointer';
                        row.style.whiteSpace = 'nowrap';
                        row.style.textOverflow = 'ellipsis';
                        row.style.overflow = 'hidden';
                        row.style.background = idx === active ? 'rgba(128,128,128,.25)' : 'transparent';
                        row.textContent = `${f.name}  —  ${f.detail}`;
                        row.addEventListener('mouseenter', () => { active = idx; render(); });
                        row.addEventListener('click', () => choose(idx));
                        listEl?.appendChild(row);
                    });
                };
                const choose = (idx: number) => {
                    const item = filtered[idx];
                    if (!item) return;
                    this.goToFunctionPosition(item.position);
                    close();
                };
                const close = () => {
                    if (overlay?.parentNode) overlay.parentNode.removeChild(overlay);
                    document.removeEventListener('keydown', keyHandler, true);
                };
                const keyHandler = (e: KeyboardEvent) => {
                    if (!document.body.contains(overlay)) return;
                    if (e.key === 'Escape') { e.preventDefault(); close(); }
                    if (e.key === 'Enter') { e.preventDefault(); choose(active); }
                    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(active + 1, filtered.length - 1); render(); const listElDiv = listEl as HTMLDivElement | null; const children = listElDiv?.children; const el = children ? (children[active] as HTMLElement | undefined) : undefined; el?.scrollIntoView({ block: 'nearest' }); }
                    if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); render(); const listElDiv = listEl as HTMLDivElement | null; const children = listElDiv?.children; const el = children ? (children[active] as HTMLElement | undefined) : undefined; el?.scrollIntoView({ block: 'nearest' }); }
                };
                document.addEventListener('keydown', keyHandler, true);

                input.addEventListener('input', () => {
                    const q = input.value.trim().toLowerCase();
                    filtered = q ? (funcs as { name: string; detail: string; position: { lineNumber: number; column: number } }[]).filter(f => f.name.toLowerCase().includes(q)) : (funcs as { name: string; detail: string; position: { lineNumber: number; column: number } }[]).slice();
                    active = filtered.length ? 0 : -1;
                    render();
                });

                filtered = (funcs as { name: string; detail: string; position: { lineNumber: number; column: number } }[]).slice();
                render();
                setTimeout(() => input.focus(), 0);
            } else {
                const input = (overlay as HTMLDivElement)._input as HTMLInputElement | null;
                const listEl = (overlay as HTMLDivElement)._list as HTMLDivElement | null;
                let active = 0;
                let filtered: { name: string; detail: string; position: { lineNumber: number; column: number } }[] = (funcs as { name: string; detail: string; position: { lineNumber: number; column: number } }[]).slice();
                const render = () => {
                    if (listEl) listEl.innerHTML = '';
                    filtered.forEach((f, idx) => {
                        const row = document.createElement('div');
                        row.style.padding = '6px 12px';
                        row.style.cursor = 'pointer';
                        row.style.whiteSpace = 'nowrap';
                        row.style.textOverflow = 'ellipsis';
                        row.style.overflow = 'hidden';
                        row.style.background = idx === active ? 'rgba(128,128,128,.25)' : 'transparent';
                        row.textContent = `${f.name}  —  ${f.detail}`;
                        row.addEventListener('mouseenter', () => { active = idx; render(); });
                        row.addEventListener('click', () => choose(idx));
                        listEl?.appendChild(row);
                    });
                };
                const choose = (idx: number) => {
                    const item = filtered[idx];
                    if (!item) return;
                    this.goToFunctionPosition(item.position);
                    if (overlay?.parentNode) overlay.parentNode.removeChild(overlay);
                };
                if (input) input.value = '';
                render();
                if (overlay) document.body.appendChild(overlay);
                setTimeout(() => (input as HTMLElement).focus(), 0);
            }
        } catch (e) {
            logWarn('显示函数跳转面板失败:', e);
        }
    }

    goToFunctionPosition(position: { lineNumber: number; column: number }) {
        try {
            const editor = this.currentEditor as EditorLike & { setPosition(position: { lineNumber: number; column: number }): void; focus(): void; };
            if (!editor) return;
            editor.revealPositionInCenter?.(position, monaco.editor.ScrollType.Smooth);
            editor.setPosition(position);
            editor.focus();
        } catch (e) { logWarn('跳转函数失败:', e); }
    }

    async renameIdentifierAtCursor() {
        try {
            const editor = this.currentEditor as EditorLike & { executeEdits(source: string, edits: unknown[], endOfLine?: unknown): unknown };
            const model = editor?.getModel?.();
            if (!editor || !model) return;
            const pos = editor.getPosition();
            if (!pos) return;
            const word = ((model as { getWordAtPosition?: (pos: { lineNumber: number; column: number }) => { word: string; startColumn: number; endColumn: number } | null }).getWordAtPosition?.(pos));
            const name = word?.word || '';
            if (!name) return;

            let newName: string | null = null;
            try {
                if (window.dialogManager?.showInputDialog) {
                    newName = await (window.dialogManager.showInputDialog('重命名标识符', name, '输入新的名称') as Promise<string | null>);
                } else {
                    newName = window.prompt('重命名为:', name);
                }
            } catch (_) {}
            if (!newName || newName === name) return;

            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(newName)) {
                (window.logWarn||console.warn)('非法的标识符名称');
                return;
            }

            const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const matches = (((model as MonacoITextModel).findMatches as (...a: unknown[]) => unknown[])?.(`\\b${escaped}\\b`, true, true, true, null, true)) || [];
            const edits = [] as unknown[];
            for (const m of matches) {
                const range = (m as { range?: { getStartPosition?: () => { lineNumber: number; column: number } } }).range;
                const centerPos = range?.getStartPosition?.();
                if (!centerPos || this.isInComment(model, centerPos)) continue;
                edits.push({ range, text: newName });
            }
            if (!edits.length) return;
            editor.executeEdits('rename-identifier', edits);
        } catch (e) {
            logWarn('重命名失败:', e);
        }
    }

    hasTextSelection(editor: EditorLike | null | undefined) {
        try {
            const selection = editor?.getSelection?.();
            return !!selection && !(selection.isEmpty as () => boolean)();
        } catch (_) {
            return false;
        }
    }

    setupSelectionGuards(editor: EditorLike) {
        try {
            if (!editor || editor.__oicppSelectionGuardsBound) return;
            editor.__oicppSelectionGuardsBound = true;

            const updateTabCompletion = () => {
                const hasSelection = this.hasTextSelection(editor);
                (editor.updateOptions as (o: unknown) => void)({
                    tabCompletion: hasSelection || this._lspCompletionEnabled === false ? 'off' : 'on'
                });
                if (hasSelection) {
                    (editor.trigger as (source: string, kind: unknown, position: unknown) => void)('oicpp-selection', 'hideSuggestWidget', null);
                }
            };

            editor.onDidChangeCursorSelection?.(updateTabCompletion);
            updateTabCompletion();
        } catch (error) {
            logWarn('注册编辑器选区保护失败:', error);
        }
    }

    setupCtrlClickNavigation(editor: EditorLike) {
        try {
            if (!editor || editor.__oicppCtrlNavBound) return;
            editor.__oicppCtrlNavBound = true;
            const domNode = typeof editor.getDomNode === 'function' ? editor.getDomNode() : null;
            const MouseTargetType = monaco?.editor?.MouseTargetType;
            let hoverDecorations = [] as unknown[];
            let hoverKey: string | null = null;

            const clearHover = () => {
                try {
                    if (hoverDecorations.length) {
                        hoverDecorations = (editor.deltaDecorations as (o: unknown[], n: unknown[]) => unknown[])(hoverDecorations, []);
                    }
                } catch (_) {}
                if (domNode) {
                    domNode.classList.remove('oicpp-ctrl-hover');
                }
                hoverKey = null;
            };

            (editor.onMouseMove as (h: (e: MonacoMouseEventLike) => void) => unknown)((e: MonacoMouseEventLike) => {
                try {
                    if (!e || !e.event) {
                        clearHover();
                        return;
                    }
                    if (!(e.event.ctrlKey || e.event.metaKey) || this.hasTextSelection(editor)) {
                        clearHover();
                        return;
                    }
                    if (MouseTargetType && e.target && ![MouseTargetType.CONTENT_TEXT, MouseTargetType.CONTENT_EMPTY].includes(e.target.type as number)) {
                        clearHover();
                        return;
                    }
                    const candidate = this.getCtrlClickCandidate(editor, e.target?.position);
                    if (!candidate || !candidate.range) {
                        clearHover();
                        return;
                    }
                    if (domNode) {
                        domNode.classList.add('oicpp-ctrl-hover');
                    }
                    const range = candidate.range;
                    const key = `${range.startLineNumber}:${range.startColumn}:${range.endLineNumber}:${range.endColumn}`;
                    if (hoverKey !== key) {
                        hoverDecorations = (editor.deltaDecorations as (o: unknown[], n: unknown[]) => unknown[])(hoverDecorations, [{
                            range: range as MonacoRange,
                            options: { inlineClassName: 'oicpp-ctrl-link' }
                        }]);
                        hoverKey = key;
                    }
                } catch (_) {
                    clearHover();
                }
            });

            (editor.onMouseLeave as (l: () => void) => void)(() => clearHover());
            (editor.onDidBlurEditorWidget as (l: () => void) => void)(() => clearHover());
            if (typeof editor.onKeyUp === 'function') {
                editor.onKeyUp((e) => {
                    if (!e.ctrlKey && !e.metaKey) {
                        clearHover();
                    }
                });
            }
            (editor.onDidDispose as (l: () => void) => void)(() => clearHover());

            (editor.onMouseDown as (h: (e: MonacoMouseEventLike) => void) => unknown)((e: MonacoMouseEventLike) => {
                try {
                    if (!e || !e.event) return;
                    if (!(e.event.ctrlKey || e.event.metaKey)) return;
                    if (!e.event.leftButton) return;
                    if (this.hasTextSelection(editor)) return;
                    const pos = e.target?.position;
                    if (!pos) return;
                    (e.event as { preventDefault?: () => void }).preventDefault?.();
                    (e.event as { stopPropagation?: () => void }).stopPropagation?.();
                    setTimeout(() => {
                        Promise.resolve(this.handleCtrlClickNavigation(editor, pos))
                            .catch(() => {})
                            .finally(() => clearHover());
                    }, 0);
                } catch (_) {}
            });
        } catch (err) {
            logWarn('注册 Ctrl+单击跳转失败:', err);
        }
    }

    getCtrlClickCandidate(editor: EditorLike | null, position: { lineNumber: number; column: number } | null | undefined) {
        try {
            if (!editor || !position) return null;
            const model = editor.getModel ? editor.getModel() : null;
            if (!model) return null;
            const symbol = this.identifySymbolAtPosition(model, position);
            if (!symbol || !symbol.range) return null;
            return { range: symbol.range, symbol };
        } catch (err) {
            logWarn('获取 Ctrl+单击候选失败:', err);
            return null;
        }
    }

    identifySymbolAtPosition(model: MonacoITextModel | null, position: { lineNumber: number; column: number } | null): SymbolInfo {
        try {
            if (!model || !position) return null;
            const lineText = model.getLineContent(position.lineNumber) || '';
            const urlSymbol = this.identifyUrlAtPosition(lineText, position);
            if (urlSymbol) return urlSymbol;
            const trimmedLine = lineText.trimStart();
            if (trimmedLine.startsWith('#')) {
                const directiveMatch = trimmedLine.match(/^#\s*([A-Za-z_]+)/);
                if (directiveMatch) {
                    const directive = directiveMatch[1];
                    const directiveLower = directive.toLowerCase();
                    const leadingWhitespace = lineText.length - trimmedLine.length;
                    const directiveIndex = trimmedLine.indexOf(directive);
                    const directiveStartColumn = leadingWhitespace + directiveIndex + 1;
                    const directiveEndColumn = directiveStartColumn + directive.length;
                    if (position.column >= directiveStartColumn && position.column <= directiveEndColumn + 1) {
                        return null;
                    }
                    if (this.getPreprocessorKeywordSet().has(directiveLower)) {
                        const wordRange = new monaco.Range(position.lineNumber, directiveStartColumn, position.lineNumber, directiveEndColumn);
                        if (wordRange.containsPosition?.(position)) {
                            return null;
                        }
                    }
                }
            }
            const includeMatch = lineText.match(/#\s*include\s*([<"])([^>"]+)[>"]/);
            if (includeMatch) {
                const header = includeMatch[2];
                const startIndex = lineText.indexOf(header);
                if (startIndex >= 0) {
                    const startColumn = startIndex + 1;
                    const endColumn = startColumn + header.length;
                    if (position.column >= startColumn && position.column <= endColumn + 1) {
                        const range = new monaco.Range(position.lineNumber, startColumn, position.lineNumber, endColumn);
                        return { kind: 'include', path: header, isAngle: includeMatch[1] === '<', range, lineText };
                    }
                }
            }
            const wordInfo = model.getWordAtPosition(position);
            if (!wordInfo || !wordInfo.word) return null;
            const word = wordInfo.word;
            if (!word || /^[0-9]+$/.test(word)) return null;
            const wordLower = word.toLowerCase();
            const disallowed = [
                'if','while','for','switch','case','return','else','break','continue','sizeof','static','const','struct','class','enum','typedef',
                'using','namespace','std','auto','void','int','long','short','char','float','double','bool','signed','unsigned','template','typename',
                'this','new','delete','public','private','protected','virtual','override','final','constexpr','inline','operator','friend','volatile',
                'mutable','alignas','alignof','nullptr','true','false','goto','do','default','try','catch','throw',
                'define','include','ifdef','ifndef','endif','elif','pragma','undef','line','error','warning'
            ];
            if (disallowed.includes(wordLower)) return null;
            const range = new monaco.Range(position.lineNumber, wordInfo.startColumn, position.lineNumber, wordInfo.endColumn);
            return { kind: 'symbol', word, range, lineText };
        } catch (err) {
            logWarn('identifySymbolAtPosition 失败:', err);
            return null;
        }
    }

    identifyUrlAtPosition(lineText: string, position: { lineNumber: number; column: number }): SymbolInfo | null {
        try {
            if (!lineText || !position || !Number.isFinite(position.column)) return null;
            const urlPattern = /\b(?:https?:\/\/|www\.)[^\s<>"'()\[\]{}]+/gi;
            for (const match of lineText.matchAll(urlPattern)) {
                const rawText = String(match[0] || '').replace(/[).,!?;:]+$/, '');
                if (!rawText) {
                    continue;
                }

                const startIndex = match.index || 0;
                const endIndex = startIndex + rawText.length;
                const startColumn = startIndex + 1;
                const endColumn = endIndex + 1;
                if (position.column < startColumn || position.column > endColumn) {
                    continue;
                }

                return {
                    kind: 'url',
                    url: this.normalizeExternalUrl(rawText),
                    range: new monaco.Range(position.lineNumber, startColumn, position.lineNumber, endColumn),
                    lineText
                };
            }
        } catch (err) {
            logWarn('identifyUrlAtPosition 失败:', err);
        }
        return null;
    }

    normalizeExternalUrl(value: unknown): string {
        const text = String(value || '').trim();
        if (!text) return '';

        if (/^www\./i.test(text)) {
            try {
                return new URL(`https://${text}`).href;
            } catch (_) {
                return '';
            }
        }

        try {
            const parsedUrl = new URL(text);
            if (['http:', 'https:', 'mailto:', 'file:'].includes(parsedUrl.protocol)) {
                return parsedUrl.href;
            }
        } catch (_) {
        }

        return '';
    }

    async openExternalUrl(url: string) {
        const targetUrl = String(url || '').trim();
        if (!targetUrl) return;

        try {
            if (window.electronAPI && typeof window.electronAPI.openExternal === 'function') {
                await window.electronAPI.openExternal(targetUrl);
            } else if (window.electron && window.electron.shell && typeof window.electron.shell.openExternal === 'function') {
                window.electron.shell.openExternal(targetUrl);
            } else if (typeof window.open === 'function') {
                window.open(targetUrl, '_blank', 'noopener');
            }
        } catch (err) {
            logWarn('打开外部链接失败:', err);
        }
    }

    findDefinitionInModel(model: MonacoITextModel | null, word: string | null, options: Record<string, unknown> = {}) {
        try {
            if (!model || !word) return null;
            const lines = model.getLinesContent();
            const def = this.findDefinitionInLines(lines, word, options);
            if (def) {
                const position = new monaco.Position(def.lineNumber, def.column);
                const range = new monaco.Range(def.lineNumber, def.column, def.lineNumber, def.column + word.length);
                return { position, range, kind: def.kind };
            }

            const fallback = this.findFallbackOccurrence(model, word, options);
            if (fallback) {
                return fallback;
            }

            return null;
        } catch (err) {
            logWarn('findDefinitionInModel 失败:', err);
            return null;
        }
    }

    findDefinitionInLines(lines: string[], word: string, options: Record<string, unknown> = {}) {
        try {
            if (!Array.isArray(lines) || !word) return null;

            const skip = options.skipLine;
            const skipSet = new Set();
            if (Array.isArray(skip)) {
                skip.forEach(n => {
                    const num = Number(n);
                    if (!Number.isNaN(num)) skipSet.add(num);
                });
            } else if (Number.isFinite(skip)) {
                skipSet.add(Number(skip));
            }

            const content = lines.join('\n');
            if (!content || !content.includes(word)) return null;
            const masked = this.maskCommentsAndStrings(content);
            const lineOffsets = this.buildLineOffsets(lines);
            const wordLength = word.length;
            const occurrences = [] as { index: number; lineNumber: number; column: number; kind: string; priority: number }[];

            let index = masked.indexOf(word);
            while (index !== -1) {
                if (!this.isWordBoundary(masked, index, wordLength)) {
                    index = masked.indexOf(word, index + wordLength);
                    continue;
                }

                const location = this.indexToLineColumn(index, lineOffsets);
                if (location && !skipSet.has(location.lineNumber)) {
                    const classification = this.classifyOccurrence(masked, index, wordLength, options);
                    if (classification) {
                        occurrences.push({
                            index,
                            lineNumber: location.lineNumber,
                            column: location.column,
                            kind: classification.kind,
                            priority: classification.priority
                        });
                    }
                }

                index = masked.indexOf(word, index + wordLength);
            }

            if (!occurrences.length) return null;

            occurrences.sort((a, b) => {
                if (a.priority !== b.priority) return a.priority - b.priority;
                return a.index - b.index;
            });

            const best = occurrences[0];
            return best ? { lineNumber: best.lineNumber, column: best.column, kind: best.kind } : null;
        } catch (err) {
            logWarn('findDefinitionInLines 失败:', err);
            return null;
        }
    }

    findFallbackOccurrence(model: MonacoITextModel | null, word: string | null, options: Record<string, unknown> = {}) {
        try {
            if (!model || !word) return null;
            const escaped = this.escapeRegExp(word);
            if (!escaped) return null;

            const skipSet = new Set();
            const skip = options.skipLine;
            if (Array.isArray(skip)) {
                skip.forEach((n) => {
                    const num = Number(n);
                    if (!Number.isNaN(num)) {
                        skipSet.add(num);
                    }
                });
            } else if (Number.isFinite(skip)) {
                skipSet.add(Number(skip));
            }

            const matches = model.findMatches(`\\b${escaped}\\b`, false, true, true, null, false);
            if (!Array.isArray(matches) || !matches.length) {
                return null;
            }

            for (const match of matches) {
                if (!match || !(match as { range?: unknown }).range) {
                    continue;
                }
                const range = (match as { range: MonacoRange & { getStartPosition?: () => { lineNumber: number; column: number } } }).range;
                const line = range.startLineNumber;
                if (skipSet.has(line)) {
                    continue;
                }
                const startPos = range.getStartPosition ? range.getStartPosition() : new monaco.Position(line, range.startColumn);
                if (this.isInComment(model, startPos)) {
                    continue;
                }
                return {
                    position: startPos,
                    range: new monaco.Range(range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn),
                    kind: 'fallback'
                };
            }

            return null;
        } catch (err) {
            logWarn('findFallbackOccurrence 失败:', err);
            return null;
        }
    }

    maskCommentsAndStrings(text: unknown): string {
        if (typeof text !== 'string' || !text.length) return '';
        const chars = Array.from(text);
        let i = 0;
        let inBlockComment = false;
        let stringDelimiter: string | null = null;

        while (i < chars.length) {
            const ch = chars[i];

            if (inBlockComment) {
                if (ch === '*' && chars[i + 1] === '/') {
                    chars[i] = ' ';
                    chars[i + 1] = ' ';
                    inBlockComment = false;
                    i += 2;
                    continue;
                }
                if (ch !== '\n') {
                    chars[i] = ' ';
                }
                i += 1;
                continue;
            }

            if (stringDelimiter) {
                if (ch === '\\') {
                    if ((ch as string) !== '\n') chars[i] = ' ';
                    if (i + 1 < chars.length && chars[i + 1] !== '\n') chars[i + 1] = ' ';
                    i += 2;
                    continue;
                }
                if (ch === stringDelimiter) {
                    chars[i] = ' ';
                    stringDelimiter = null;
                    i += 1;
                    continue;
                }
                if (ch !== '\n') {
                    chars[i] = ' ';
                }
                i += 1;
                continue;
            }

            if (ch === '/' && chars[i + 1] === '*') {
                chars[i] = ' ';
                chars[i + 1] = ' ';
                inBlockComment = true;
                i += 2;
                continue;
            }

            if (ch === '/' && chars[i + 1] === '/') {
                chars[i] = ' ';
                chars[i + 1] = ' ';
                i += 2;
                while (i < chars.length && chars[i] !== '\n') {
                    chars[i] = ' ';
                    i += 1;
                }
                continue;
            }

            if (ch === '"' || ch === '\'') {
                stringDelimiter = ch;
                chars[i] = ' ';
                i += 1;
                continue;
            }

            i += 1;
        }

        return chars.join('');
    }

    buildLineOffsets(lines: string[]): number[] {
        const offsets = [] as number[];
        if (!Array.isArray(lines)) return offsets;
        let total = 0;
        for (const line of lines) {
            offsets.push(total);
            total += (line ? line.length : 0) + 1;
        }
        return offsets;
    }

    indexToLineColumn(index: number, offsets: number[]) {
        if (!Array.isArray(offsets) || index < 0) return null;
        let low = 0;
        let high = offsets.length - 1;
        let lineIndex = offsets.length - 1;

        while (low <= high) {
            const mid = (low + high) >> 1;
            const offset = offsets[mid];
            if (offset <= index) {
                lineIndex = mid;
                low = mid + 1;
            } else {
                high = mid - 1;
            }
        }

        const lineOffset = offsets[lineIndex] || 0;
        return {
            lineNumber: lineIndex + 1,
            column: index - lineOffset + 1
        };
    }

    isIdentifierChar(ch: string) {
        if (!ch) return false;
        return /[0-9A-Za-z_]/.test(ch);
    }

    isWordBoundary(text: string, index: number, length: number) {
        const prev = index > 0 ? text[index - 1] : '';
        const next = text[index + length] || '';
        return !this.isIdentifierChar(prev) && !this.isIdentifierChar(next);
    }

    skipWhitespace(text: string, index: number) {
        let i = index || 0;
        while (i < text.length) {
            const ch = text[i];
            if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
                i += 1;
            } else {
                break;
            }
        }
        return i;
    }

    findMatchingParen(text: string, openIndex: number) {
        if (!text || openIndex < 0 || text[openIndex] !== '(') return -1;
        let depth = 0;
        for (let i = openIndex; i < text.length; i++) {
            const ch = text[i];
            if (ch === '(') depth += 1;
            else if (ch === ')') {
                depth -= 1;
                if (depth === 0) {
                    return i;
                }
            }
        }
        return -1;
    }

    findMatchingAngles(text: string, openIndex: number) {
        if (!text || openIndex < 0 || text[openIndex] !== '<') return -1;
        let depth = 0;
        for (let i = openIndex; i < text.length; i++) {
            const ch = text[i];
            if (ch === '<') depth += 1;
            else if (ch === '>') {
                depth -= 1;
                if (depth === 0) {
                    return i;
                }
            }
        }
        return -1;
    }

    skipAttributes(text: string, index: number) {
        if (!text || index < 0 || text[index] !== '[' || text[index + 1] !== '[') return index;
        let i = index + 2;
        while (i < text.length) {
            if (text[i] === '[' && text[i + 1] === '[') {
                i = this.skipAttributes(text, i);
                continue;
            }
            if (text[i] === ']' && text[i + 1] === ']') {
                return i + 2;
            }
            i += 1;
        }
        return i;
    }

    skipArrowReturnType(text: string, index: number) {
        let i = this.skipWhitespace(text, index);
        while (i < text.length) {
            const ch = text[i];
            if (ch === '{' || ch === ';' || ch === ':' || ch === '=') {
                return i;
            }
            if (ch === '(') {
                const match = this.findMatchingParen(text, i);
                if (match === -1) return i;
                i = match + 1;
                continue;
            }
            if (ch === '<') {
                const match = this.findMatchingAngles(text, i);
                if (match === -1) return i;
                i = match + 1;
                continue;
            }
            i += 1;
        }
        return i;
    }

    skipTrailingQualifiers(text: string, index: number) {
        let i = this.skipWhitespace(text, index);
        while (i < text.length) {
            if (this.startsWithWord(text, i, 'const')) {
                i = this.skipWhitespace(text, i + 5);
                continue;
            }
            if (this.startsWithWord(text, i, 'volatile')) {
                i = this.skipWhitespace(text, i + 8);
                continue;
            }
            if (this.startsWithWord(text, i, 'constexpr')) {
                i = this.skipWhitespace(text, i + 9);
                continue;
            }
            if (this.startsWithWord(text, i, 'noexcept')) {
                i = this.skipWhitespace(text, i + 8);
                continue;
            }
            if (this.startsWithWord(text, i, 'override')) {
                i = this.skipWhitespace(text, i + 8);
                continue;
            }
            if (this.startsWithWord(text, i, 'final')) {
                i = this.skipWhitespace(text, i + 5);
                continue;
            }
            if (this.startsWithWord(text, i, 'requires')) {
                i = this.skipWhitespace(text, i + 8);
                while (i < text.length && text[i] !== '{' && text[i] !== ';' && text[i] !== ':' && text[i] !== '=') {
                    if (text[i] === '(') {
                        const match = this.findMatchingParen(text, i);
                        if (match === -1) break;
                        i = match + 1;
                        continue;
                    }
                    if (text[i] === '[' && text[i + 1] === '[') {
                        i = this.skipAttributes(text, i);
                        continue;
                    }
                    if (text[i] === '<') {
                        const match = this.findMatchingAngles(text, i);
                        if (match === -1) break;
                        i = match + 1;
                        continue;
                    }
                    i += 1;
                }
                continue;
            }
            if (text[i] === '[' && text[i + 1] === '[') {
                i = this.skipAttributes(text, i);
                i = this.skipWhitespace(text, i);
                continue;
            }
            if (text[i] === '-' && text[i + 1] === '>') {
                i = this.skipArrowReturnType(text, i + 2);
                i = this.skipWhitespace(text, i);
                continue;
            }
            break;
        }
        return i;
    }

    startsWithWord(text: string, index: number, word: string) {
        if (!text || typeof word !== 'string' || !word.length) return false;
        if (!text.startsWith(word, index)) return false;
        const before = index > 0 ? text[index - 1] : '';
        const after = text[index + word.length] || '';
        return !this.isIdentifierChar(before) && !this.isIdentifierChar(after);
    }

    getPreprocessorKeywordSet() {
        if (!this._preprocessorKeywordSet) {
            this._preprocessorKeywordSet = new Set([
                'define','include','ifdef','ifndef','endif','elif','pragma','undef','line','error','warning'
            ]);
        }
        return this._preprocessorKeywordSet;
    }

    getControlKeywordSet() {
        if (!this._controlKeywordSet) {
            this._controlKeywordSet = new Set([
                'return','if','else','switch','case','for','while','do','goto','break','continue','throw','catch',
                'try','co_return','co_await','co_yield'
            ]);
        }
        return this._controlKeywordSet;
    }

    getTypeKeywordRegex() {
        if (!this._typeKeywordRegex) {
            this._typeKeywordRegex = /\b(?:auto|void|int|long|short|signed|unsigned|float|double|char|bool|wchar_t|char16_t|char32_t|size_t|ssize_t|ptrdiff_t|constexpr|inline|static|extern|friend|virtual|typename|class|struct|enum|using|mutable|volatile|template|decltype|union)\b/;
        }
        return this._typeKeywordRegex;
    }

    extractBeforeSegment(text: string, index: number) {
        const windowStart = Math.max(0, index - 400);
        const snippet = text.slice(windowStart, index);
        let delimiter = -1;
        [';', '{', '}', '\n'].forEach(token => {
            const pos = snippet.lastIndexOf(token);
            if (pos > delimiter) delimiter = pos;
        });
        return snippet.slice(delimiter + 1).trim();
    }

    hasTypeBefore(text: string, index: number) {
        const segment = this.extractBeforeSegment(text, index);
        if (!segment) return false;

        if (this.getTypeKeywordRegex().test(segment)) {
            return true;
        }

        if (/[*&>)]\s*$/.test(segment)) {
            return true;
        }

        const identifierMatch = segment.match(/([A-Za-z_][A-Za-z0-9_:<>]*)\s*$/);
        if (identifierMatch) {
            const candidate = identifierMatch[1];
            if (!this.getControlKeywordSet().has(candidate.toLowerCase())) {
                return true;
            }
        }

        if (segment.endsWith('::')) {
            const beforeScope = segment.slice(0, -2).trim();
            if (!beforeScope) {
                return false;
            }
            if (this.getTypeKeywordRegex().test(beforeScope)) {
                return true;
            }
            const scopeIdentifierMatch = beforeScope.match(/([A-Za-z_][A-Za-z0-9_:<>]*)\s*$/);
            if (scopeIdentifierMatch) {
                const scopeCandidate = scopeIdentifierMatch[1];
                if (!this.getControlKeywordSet().has(scopeCandidate.toLowerCase())) {
                    return true;
                }
            }
            if (this.getControlKeywordSet().has(beforeScope.toLowerCase())) {
                return false;
            }
            if (/\b[A-Za-z_][A-Za-z0-9_:<>]*\s+$/.test(beforeScope)) {
                return true;
            }
            return false;
        }

        return false;
    }

    prefixIndicatesCall(prefix: string, hasTypeContext: boolean) {
        const trimmed = (prefix || '').trim();
        if (!trimmed) {
            return !hasTypeContext;
        }
        if (trimmed.endsWith('.')) {
            return true;
        }
        if (trimmed.endsWith('->')) {
            return true;
        }
        if (trimmed.endsWith('::')) {
            return !hasTypeContext;
        }
        return false;
    }

    classifyOccurrence(masked: string, index: number, wordLength: number, options: Record<string, unknown> = {}) {
        const lineStart = masked.lastIndexOf('\n', index - 1) + 1;
        const lineEndRaw = masked.indexOf('\n', index);
        const lineEnd = lineEndRaw === -1 ? masked.length : lineEndRaw;
        const lineText = masked.slice(lineStart, lineEnd);
        const prefix = lineText.slice(0, index - lineStart);

        if (/^\s*#\s*define\b/.test(lineText)) {
            return { kind: 'macro', priority: 15 };
        }

        if (/\b(struct|class|enum)\b/.test(prefix)) {
            return { kind: 'struct', priority: 5 };
        }

        if (!options.skipTypedef) {
            const typedefSlice = masked.slice(Math.max(0, index - 200), index);
            if (/\btypedef\b/.test(typedefSlice)) {
                return { kind: 'typedef', priority: 7 };
            }
        }

        let pos = this.skipWhitespace(masked, index + wordLength);
        if (masked[pos] === '(') {
            const closing = this.findMatchingParen(masked, pos);
            if (closing !== -1) {
                let after = this.skipWhitespace(masked, closing + 1);
                after = this.skipTrailingQualifiers(masked, after);
                const charAfter = masked[after];

                if (charAfter === '{' || charAfter === ':') {
                    return { kind: 'function', priority: 0 };
                }

                if (charAfter === '=') {
                    const eqNext = this.skipWhitespace(masked, after + 1);
                    if (this.startsWithWord(masked, eqNext, 'default') || this.startsWithWord(masked, eqNext, 'delete')) {
                        return { kind: 'function', priority: 0 };
                    }
                    if (this.startsWithWord(masked, eqNext, '0')) {
                        const hasTypeContext = this.hasTypeBefore(masked, index);
                        if (hasTypeContext) {
                            return { kind: 'function-declaration', priority: 9 };
                        }
                        return null;
                    }
                }

                if (charAfter === ';' || charAfter === ',' || charAfter === ')') {
                    const hasTypeContext = this.hasTypeBefore(masked, index);
                    const callLike = this.prefixIndicatesCall(prefix, hasTypeContext);
                    if (callLike) {
                        return null;
                    }
                    if (hasTypeContext) {
                        return { kind: 'function-declaration', priority: 9 };
                    }
                    return null;
                }

                if (typeof charAfter === 'undefined') {
                    return { kind: 'function', priority: 0 };
                }
            }
        }

        if (masked[pos] === '[' && masked[pos + 1] === '[') {
            pos = this.skipAttributes(masked, pos);
        }

        const segment = this.extractBeforeSegment(masked, index);

        const nextChar = masked[pos];
        if (nextChar === '{') {
            if (!this.hasTypeBefore(masked, index)) {
                return null;
            }
            if (/\bextern\b/.test(segment)) {
                return { kind: 'variable-declaration', priority: 12 };
            }
            return { kind: 'variable', priority: 11 };
        }

        if (nextChar === '[') {
            if (!this.hasTypeBefore(masked, index)) {
                return null;
            }
            if (/\bextern\b/.test(segment)) {
                return { kind: 'variable-declaration', priority: 12 };
            }
            return { kind: 'variable', priority: 11 };
        }

        if (nextChar === ':' && masked[pos + 1] !== ':') {
            if (/\bextern\b/.test(segment)) {
                return { kind: 'variable-declaration', priority: 12 };
            }
            if (!this.hasTypeBefore(masked, index)) {
                return null;
            }
            return { kind: 'variable', priority: 11 };
        }

        if (nextChar === '=' || nextChar === ';' || nextChar === ',') {
            if (/\bextern\b/.test(segment)) {
                return { kind: 'variable-declaration', priority: 12 };
            }
            return { kind: 'variable', priority: 11 };
        }

        return null;
    }

    escapeRegExp(text: unknown): string {
        return typeof text === 'string' ? text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
    }

    async getIncludedFilePaths(model: MonacoITextModel | null): Promise<string[]> {
        try {
            if (!model) return [];
            const versionId = typeof model.getVersionId === 'function' ? model.getVersionId() : null;
            const cache = model.__oicppIncludeCache;
            if (cache && cache.versionId === versionId && cache.token === this._includeCacheToken && Array.isArray(cache.paths)) {
                return cache.paths;
            }

            const lines = typeof model.getLinesContent === 'function' ? model.getLinesContent() : [];
            if (!Array.isArray(lines) || !lines.length) {
                model.__oicppIncludeCache = { versionId, token: this._includeCacheToken, paths: [] };
                return [];
            }

            const includePaths = new Set<string>();
            const modelFilePath = this.getModelFilePath(model);
            const modelDir = modelFilePath ? await this.safeDirname(modelFilePath) : null;
            for (const line of lines) {
                if (!line || typeof line !== 'string' || !line.includes('#include')) continue;
                const regex = /#\s*include\s*([<"])([^>"]+)[>"]/g;
                let match;
                while ((match = regex.exec(line)) !== null) {
                    const delimiter = match[1];
                    const header = (match[2] || '').trim();
                    if (!header) continue;
                    let resolved: string | null = null;
                    if (delimiter === '"') {
                        resolved = await this.resolveIncludeTarget(
                            { path: header, isAngle: false },
                            {
                                baseDir: modelDir || undefined,
                                filePath: modelFilePath || undefined,
                                cacheKey: modelDir ? `local::${modelDir}::${header}` : undefined
                            }
                        );
                    } else {
                        resolved = await this.resolveSystemHeader(header);
                    }
                    if (resolved) {
                        includePaths.add(resolved);
                    }
                }
            }

            const paths = Array.from(includePaths);
            model.__oicppIncludeCache = { versionId, token: this._includeCacheToken, paths };
            return paths;
        } catch (err) {
            logWarn('getIncludedFilePaths 失败:', err);
            return [];
        }
    }

    getTabIdByFilePath(filePath: unknown): string | null {
        if (!filePath || typeof filePath !== 'string') return null;
        try {
            for (const [tabId, storedPath] of this.tabIdToFilePath.entries()) {
                if (storedPath === filePath) {
                    return tabId;
                }
            }
        } catch (_) {}
        return null;
    }

    async findDefinitionInFile(word: string | null, filePath: string | null) {
        try {
            if (!word || !filePath) return null;
            const tabId = this.getTabIdByFilePath(filePath);
            if (tabId) {
                const editor = this.editors.get(tabId);
                const model = editor?.getModel?.();
                if (model) {
                    const def = this.findDefinitionInModel(model, word, {});
                    if (def?.position) {
                        return { filePath, position: def.position };
                    }
                }
            }

            if (window.electronAPI?.readFileContent) {
                const content = await window.electronAPI.readFileContent(filePath);
                if (typeof content === 'string' && content.includes(word)) {
                    const lines = content.split(/\r?\n/);
                    const def = this.findDefinitionInLines(lines, word);
                    if (def) {
                        const position = new monaco.Position(def.lineNumber, def.column);
                        return { filePath, position };
                    }
                }
            }
            return null;
        } catch (err) {
            logWarn('findDefinitionInFile 失败:', err);
            return null;
        }
    }

    async findDefinitionInIncludes(symbol: { kind: string; word: string }, model: MonacoITextModel | null, includePaths: Record<string, unknown> = {}) {
        try {
            if (!symbol || symbol.kind !== 'symbol') return null;
            const word = symbol.word;
            if (!word) return null;
            const initialPaths = Array.isArray(includePaths) && includePaths.length
                ? includePaths
                : await this.getIncludedFilePaths(model);
            if (!initialPaths || !initialPaths.length) return null;

            const visited = new Set<string>();
            const queue: { filePath: string; depth: number }[] = [];
            const maxDepth = 5;

            for (const filePath of initialPaths) {
                if (!filePath) continue;
                queue.push({ filePath, depth: 0 });
            }

            while (queue.length) {
                const { filePath, depth } = queue.shift() as { filePath: string; depth: number };
                if (!filePath || visited.has(filePath)) continue;
                visited.add(filePath);

                const result = await this.findDefinitionInFile(word, filePath);
                if (result && result.position) {
                    return result;
                }

                if (depth >= maxDepth) continue;
                const includes = await this.getIncludesFromFile(filePath);
                if (!includes || !includes.length) continue;

                const baseDir = await this.safeDirname(filePath);
                for (const inc of includes) {
                    let resolved: string | null = null;
                    if (inc.isAngle) {
                        resolved = await this.resolveSystemHeader(inc.path);
                    } else {
                        resolved = await this.resolveIncludeTarget(
                            { path: inc.path, isAngle: false },
                            {
                                baseDir: baseDir || undefined,
                                filePath,
                                cacheKey: baseDir ? `local::${baseDir}::${inc.path}` : undefined,
                                allowWorkspaceScan: false
                            }
                        );
                    }
                    if (resolved && !visited.has(resolved)) {
                        queue.push({ filePath: resolved, depth: depth + 1 });
                    }
                }
            }
            return null;
        } catch (err) {
            logWarn('findDefinitionInIncludes 失败:', err);
            return null;
        }
    }

    async handleCtrlClickNavigation(editor: EditorLike | null, position: { lineNumber: number; column: number } | null) {
        try {
            if (!editor || (typeof editor.isDisposed === 'function' && editor.isDisposed())) {
                return;
            }
            const model = editor?.getModel?.();
            if (!model || (typeof model.isDisposed === 'function' && model.isDisposed())) return;
            const symbol = this.identifySymbolAtPosition(model, position);
            if (!symbol) return;

            if (symbol.kind === 'url') {
                if (symbol.url) {
                    await this.openExternalUrl(symbol.url);
                }
                return;
            }
            const modelFilePath = this.getModelFilePath(model);
            const modelDir = modelFilePath ? await this.safeDirname(modelFilePath) : null;

            if (symbol.kind === 'include') {
                let targetPath: string | null = null;
                if (symbol.isAngle) {
                    targetPath = await this.resolveSystemHeader(symbol.path);
                } else {
                    targetPath = await this.resolveIncludeTarget(symbol, {
                        baseDir: modelDir || undefined,
                        filePath: modelFilePath || undefined
                    });
                }
                if (targetPath) {
                    await this.openFileAtPosition(targetPath, new monaco.Position(1, 1));
                } else {
                    logWarn('未找到头文件:', symbol.path);
                }
                return;
            }

            const local = this.findDefinitionInModel(model, symbol.word, { skipLine: (position as { lineNumber: number }).lineNumber });
            if (local) {
                this.goToMonacoPosition(editor, local.position);
                return;
            }

            const includeDef = await this.findDefinitionInIncludes(symbol, model);
            if (includeDef && includeDef.filePath && includeDef.position) {
                await this.openFileAtPosition(includeDef.filePath, includeDef.position);
                return;
            }

            logWarn('未找到符号定义:', symbol.word);
        } catch (err) {
            logWarn('Ctrl+单击跳转失败:', err);
        }
    }

    async resolveSystemHeader(header: string): Promise<string | null> {
        try {
            if (!header) return null;
            if (!(this._includePathCache instanceof Map)) {
                this._includePathCache = new Map();
            }
            const cacheKey = `sys::${header}`;
            if (this._includePathCache.has(cacheKey)) {
                return this._includePathCache.get(cacheKey) || null;
            }

            const includeDirs = await this.getCompilerIncludeDirs();
            if (!Array.isArray(includeDirs) || !includeDirs.length) {
                this._includePathCache.set(cacheKey, null);
                return null;
            }

            const normalized = String(header).trim().replace(/\\/g, '/').replace(/^\/+/g, '');
            if (!normalized) {
                this._includePathCache.set(cacheKey, null);
                return null;
            }
            const parts = normalized.split('/').filter(Boolean);
            if (!parts.length) {
                this._includePathCache.set(cacheKey, null);
                return null;
            }

            const candidateRoots = new Set<string>();
            for (const dir of includeDirs) {
                if (!dir) continue;
                const roots = await this.getIncludeSearchRoots(dir);
                for (const root of roots) {
                    if (!root) continue;
                    candidateRoots.add(root);
                    const direct = await this.joinPath(root, ...parts);
                    if (direct && await this.pathExists(direct)) {
                        this._includePathCache.set(cacheKey, direct);
                        return direct;
                    }
                }
            }

            const fileName = parts[parts.length - 1];
            if (fileName) {
                for (const root of candidateRoots) {
                    const located = await this.searchHeaderByFileName(root, fileName, parts);
                    if (located) {
                        this._includePathCache.set(cacheKey, located);
                        return located;
                    }
                }
            }

            this._includePathCache.set(cacheKey, null);
            return null;
        } catch (err) {
            logWarn('resolveSystemHeader 失败:', err);
            return null;
        }
    }

    async getCompilerIncludeDirs() {
        try {
            const { compilerPath, compilerArgs } = await this.getCompilerSettingsSnapshot();
            if (!compilerPath) {
                return [];
            }

            if (this._compilerIncludeDirsCache && this._compilerIncludeDirsCache.compilerPath === compilerPath && Array.isArray(this._compilerIncludeDirsCache.dirs) && this._compilerIncludeDirsCache.dirs.length) {
                return this._compilerIncludeDirsCache.dirs;
            }

            if (this._compilerIncludeDirsPromise) {
                return await this._compilerIncludeDirsPromise;
            }

            const promise = this.buildCompilerIncludeDirs(compilerPath, compilerArgs)
                .then((dirs: string[]) => {
                    const unique = Array.from(new Set(dirs.filter(Boolean)));
                    this._compilerIncludeDirsCache = { compilerPath, dirs: unique };
                    this._compilerIncludeDirsPromise = null;
                    return unique;
                })
                .catch((error) => {
                    logWarn('获取编译器头文件目录失败:', error);
                    this._compilerIncludeDirsPromise = null;
                    return [];
                });

            this._compilerIncludeDirsPromise = promise;
            return await promise;
        } catch (err) {
            logWarn('getCompilerIncludeDirs 异常:', err);
            return [];
        }
    }

    async buildCompilerIncludeDirs(compilerPath: string, compilerArgs: string): Promise<string[]> {
        try {
            const dirs = new Set<string>();
            const visited = new Set();
            const addDir = async (dir: string | null) => {
                if (!dir || typeof dir !== 'string') return;
                if (visited.has(dir)) return;
                visited.add(dir);
                if (await this.pathExists(dir)) {
                    dirs.add(dir);
                }
            };

            const compilerDir = await this.safeDirname(compilerPath);
            const rootDir = compilerDir ? await this.safeDirname(compilerDir) : null;
            const filesPanel = window.sidebarManager?.panels?.files as { workspacePath?: string | null; currentPath?: string | null } | undefined;
            const workspaceRoot = filesPanel?.workspacePath || '';

            const includeArgDirs = await this.extractIncludeDirsFromArgs(compilerArgs, compilerDir, rootDir, workspaceRoot);
            for (const dir of includeArgDirs) {
                await addDir(dir);
            }

            if (compilerDir) {
                await addDir(await this.joinPath(compilerDir, 'include'));
                await addDir(await this.joinPath(compilerDir, '..', 'include'));
            }
            if (rootDir) {
                await addDir(await this.joinPath(rootDir, 'include'));
                await addDir(await this.joinPath(rootDir, 'include', 'c++'));
            }
            if (workspaceRoot) {
                await addDir(workspaceRoot);
            }

            const gccRoots = [] as (string | null)[];
            if (rootDir) {
                gccRoots.push(await this.joinPath(rootDir, 'lib', 'gcc'));
            }
            if (compilerDir) {
                gccRoots.push(await this.joinPath(compilerDir, '..', 'lib', 'gcc'));
            }
            for (const gccRoot of gccRoots) {
                await this.collectGccIncludeDirs(gccRoot, addDir);
            }

            const clangRoots = [] as (string | null)[];
            if (rootDir) {
                clangRoots.push(await this.joinPath(rootDir, 'lib', 'clang'));
            }
            if (compilerDir) {
                clangRoots.push(await this.joinPath(compilerDir, '..', 'lib', 'clang'));
            }
            for (const clangRoot of clangRoots) {
                if (!clangRoot) continue;
                if (!(await this.pathExists(clangRoot))) continue;
                const clangVersions = await this.listSubdirectories(clangRoot);
                for (const clangDir of clangVersions) {
                    await addDir(await this.joinPath(clangDir, 'include'));
                }
            }

            if (rootDir) {
                const tripletDirs = await this.listSubdirectories(rootDir);
                for (const triplet of tripletDirs) {
                    const name = (triplet.split(/[\\\/]/).pop() || '').toLowerCase();
                    if (!name) continue;
                    if (name.includes('mingw') || name.includes('msys') || name.includes('w64') || /^[a-z0-9_-]+-[a-z0-9_-]+-[a-z0-9_-]+$/.test(name)) {
                        await addDir(await this.joinPath(triplet, 'include'));
                        const tripletCxxRoot = await this.joinPath(triplet, 'include', 'c++');
                        await addDir(tripletCxxRoot);
                        const cxxDirs = await this.listSubdirectories(tripletCxxRoot as string);
                        for (const cxxDir of cxxDirs) {
                            await addDir(cxxDir);
                        }
                    }
                }
            }

            const platform = (window.process && typeof window.process.platform === 'string') ? window.process.platform : (await window.electronAPI?.getPlatform?.());
            if (platform === 'linux' || platform === 'darwin') {
                await addDir('/usr/include');
                await addDir('/usr/local/include');
            }
            if (platform === 'darwin') {
                await addDir('/Library/Developer/CommandLineTools/usr/include/c++/v1');
                await addDir('/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/include/c++/v1');
            }

            return Array.from(dirs);
        } catch (err) {
            logWarn('buildCompilerIncludeDirs 失败:', err);
            return [];
        }
    }

    async collectGccIncludeDirs(gccRoot: unknown, addDir: (dir: string | null) => unknown) {
        try {
            if (!gccRoot || typeof addDir !== 'function') return;
            if (!(await this.pathExists(gccRoot as string))) return;
            const targetDirs = await this.listSubdirectories(gccRoot as string);
            for (const targetDir of targetDirs) {
                const versionDirs = await this.listSubdirectories(targetDir);
                for (const versionDir of versionDirs) {
                    await addDir(await this.joinPath(versionDir, 'include'));
                    await addDir(await this.joinPath(versionDir, 'include-fixed'));
                    const cxxRoot = await this.joinPath(versionDir, 'include', 'c++');
                    await addDir(cxxRoot);
                    const cxxVersionDirs = await this.listSubdirectories(cxxRoot as string);
                    for (const cxxDir of cxxVersionDirs) {
                        await addDir(cxxDir);
                    }
                }
            }
        } catch (err) {
            logWarn('collectGccIncludeDirs 失败:', err);
        }
    }

    async extractIncludeDirsFromArgs(compilerArgs: unknown, compilerDir: string | null, rootDir: string | null, workspaceRoot: string | null): Promise<string[]> {
        try {
            if (!compilerArgs || typeof compilerArgs !== 'string') return [];
            const tokens = this.tokenizeCompilerArgs(compilerArgs);
            if (!tokens.length) return [];
            const result = [] as string[];
            const baseCandidates = [compilerDir, rootDir, workspaceRoot].filter(Boolean) as string[];

            const pushPath = async (rawPath: string) => {
                const trimmed = this.stripQuotes(rawPath);
                if (!trimmed) return;
                if (this.isAbsolutePath(trimmed)) {
                    if (await this.pathExists(trimmed)) {
                        result.push(trimmed);
                    }
                    return;
                }
                for (const base of baseCandidates) {
                    const joined = await this.joinPath(base, trimmed);
                    if (joined && await this.pathExists(joined)) {
                        result.push(joined);
                        return;
                    }
                }
            };

            for (let i = 0; i < tokens.length; i++) {
                const token = tokens[i];
                if (token === '-I' || token === '-isystem') {
                    if (i + 1 < tokens.length) {
                        i++;
                        await pushPath(tokens[i]);
                    }
                    continue;
                }
                if (token.startsWith('-I') && token.length > 2) {
                    await pushPath(token.slice(2));
                    continue;
                }
                if (token.startsWith('-isystem') && token.length > 8) {
                    await pushPath(token.slice(8));
                    continue;
                }
            }

            return result;
        } catch (err) {
            logWarn('解析编译器包含目录失败:', err);
            return [];
        }
    }

    tokenizeCompilerArgs(argString: unknown): string[] {
        if (typeof argString !== 'string' || !argString.trim()) return [];
        const matches = argString.match(/"[^"]+"|\S+/g);
        if (!Array.isArray(matches)) return [];
        return matches.map(token => token.trim()).filter(Boolean);
    }

    stripQuotes(value: string): string {
        if (typeof value !== 'string') return '';
        const trimmed = value.trim();
        if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
            return trimmed.slice(1, -1);
        }
        return trimmed;
    }

    isAbsolutePath(p: string): boolean {
        if (typeof p !== 'string' || !p) return false;
        if (p.startsWith('/') || p.startsWith('\\')) return true;
        return /^[a-zA-Z]:[\\/]/.test(p);
    }

    async joinPath(...segments: string[]): Promise<string | null> {
        try {
            if (!Array.isArray(segments)) return null;
            const filtered = segments.filter(seg => typeof seg === 'string' && seg.length);
            if (!filtered.length) return null;
            if (window.electronAPI?.pathJoin) {
                return (await window.electronAPI.pathJoin(...filtered)) as string;
            }
            return filtered.join('/');
        } catch (_) {
            return null;
        }
    }

    async safeDirname(filePath: string): Promise<string | null> {
        try {
            if (!filePath || typeof filePath !== 'string' || !window.electronAPI?.pathDirname) return null;
            return await window.electronAPI.pathDirname(filePath);
        } catch (_) {
            return null;
        }
    }

    getModelFilePath(model: { __oicppFilePath?: string | null; getValue?: () => string } | null | undefined): string | null {
        try {
            if (!model) return null;
            if (typeof model.__oicppFilePath === 'string' && model.__oicppFilePath.length) {
                return model.__oicppFilePath;
            }
            if (!(this.editors instanceof Map)) return null;
            for (const [tabId, editor] of this.editors.entries()) {
                if (!editor || typeof editor.getModel !== 'function') continue;
                const editorModel = editor.getModel();
                if (!editorModel || editorModel !== model) continue;
                const filePath = editor.filePath || this.tabIdToFilePath.get(tabId) || null;
                if (filePath) {
                    try {
                        editorModel.__oicppFilePath = filePath;
                    } catch (_) {}
                    return filePath;
                }
            }
            return null;
        } catch (_) {
            return null;
        }
    }

    async pathExists(filePath: string): Promise<boolean> {
        try {
            if (!filePath || typeof filePath !== 'string' || !window.electronAPI?.checkFileExists) return false;
            return !!(await window.electronAPI.checkFileExists(filePath));
        } catch (_) {
            return false;
        }
    }

    async readDirectorySafe(dirPath: string): Promise<DirEntry[]> {
        try {
            if (!dirPath || typeof dirPath !== 'string' || !window.electronAPI?.readDirectory) return [];
            if (!(await this.pathExists(dirPath))) return [];
            const entries = await window.electronAPI.readDirectory(dirPath);
            return Array.isArray(entries) ? (entries as DirEntry[]) : [];
        } catch (_) {
            return [];
        }
    }

    async listSubdirectories(dirPath: string): Promise<string[]> {
        try {
            const entries = await this.readDirectorySafe(dirPath);
            if (!Array.isArray(entries) || !entries.length) return [];
            return entries.filter(item => item && item.type === 'folder' && typeof item.path === 'string').map(item => String(item.path));
        } catch (_) {
            return [];
        }
    }

    async tryResolveHeaderInDir(baseDir: string, parts: string[]) {
        try {
            if (!baseDir || !Array.isArray(parts) || !parts.length) return null;
            let current = baseDir;
            for (const part of parts) {
                if (!part) return null;
                if (!(await this.pathExists(current))) {
                    return null;
                }
                const entries = await this.readDirectorySafe(current);
                if (!Array.isArray(entries) || !entries.length) {
                    return null;
                }
                const lower = part.toLowerCase();
                const match = entries.find(item => item && typeof item.name === 'string' && item.name.toLowerCase() === lower);
                if (!match || !match.path) {
                    return null;
                }
                current = match.path;
            }
            return await this.pathExists(current) ? current : null;
        } catch (_) {
            return null;
        }
    }

    async getIncludeSearchRoots(baseDir: string | null): Promise<string[]> {
        try {
            if (!baseDir || typeof baseDir !== 'string') return [];
            if (!(this._includeRootsCache instanceof Map)) {
                this._includeRootsCache = new Map();
            }
            const cached = this._includeRootsCache.get(baseDir);
            if (cached && cached.token === this._includeCacheToken && Array.isArray(cached.roots)) {
                return cached.roots;
            }

            const roots = new Set<string>();
            if (await this.pathExists(baseDir)) {
                roots.add(baseDir);
                const immediate = await this.listSubdirectories(baseDir);
                for (const sub of immediate) {
                    roots.add(sub);
                }
                for (const sub of immediate) {
                    const name = (sub.split(/[\\\/]/).pop() || '').toLowerCase();
                    if (name === 'c++') {
                        const level1 = await this.listSubdirectories(sub);
                        for (const dir1 of level1) {
                            roots.add(dir1);
                            const level2 = await this.listSubdirectories(dir1);
                            for (const dir2 of level2) {
                                roots.add(dir2);
                            }
                        }
                    }
                }
            }

            const result = Array.from(roots);
            this._includeRootsCache.set(baseDir, { token: this._includeCacheToken, roots: result } as unknown as EditorLike);
            return result;
        } catch (err) {
            logWarn('getIncludeSearchRoots 失败:', err);
            return [];
        }
    }

    async searchHeaderByFileName(root: string, targetName: string, parts: string[]) {
        try {
            if (!root || !targetName) return null;
            const normalizedTarget = targetName.toLowerCase();
            const maxDepth = 4;
            const maxVisited = 200;
            const visited = new Set();
            const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
            let processed = 0;

            while (queue.length) {
                const { dir, depth } = queue.shift() as { dir: string; depth: number };
                if (!dir || visited.has(dir)) continue;
                visited.add(dir);
                processed += 1;
                if (processed > maxVisited) break;

                const entries = await this.readDirectorySafe(dir);
                if (!Array.isArray(entries) || !entries.length) continue;

                for (const entry of entries) {
                    if (!entry || typeof entry.name !== 'string') continue;
                    const nameLower = entry.name.toLowerCase();
                    if (entry.type === 'file' && nameLower === normalizedTarget) {
                        const candidatePath = entry.path;
                        if (!candidatePath) continue;
                        if (Array.isArray(parts) && parts.length > 1) {
                            const lowerPath = candidatePath.toLowerCase();
                            let matchedSegments = 0;
                            for (const segment of parts) {
                                if (lowerPath.includes(String(segment).toLowerCase())) {
                                    matchedSegments += 1;
                                }
                            }
                            if (matchedSegments < Math.min(parts.length, 2)) {
                                continue;
                            }
                        }
                        if (await this.pathExists(candidatePath)) {
                            return candidatePath;
                        }
                    } else if (entry.type === 'folder' && depth < maxDepth) {
                        queue.push({ dir: entry.path, depth: depth + 1 });
                    }
                }
            }
            return null;
        } catch (_) {
            return null;
        }
    }

    async getIncludesFromFile(filePath: unknown): Promise<{ path: string; isAngle: boolean }[]> {
        try {
            if (!filePath || typeof filePath !== 'string' || !window.electronAPI?.readFileContent) return [];
            if (!(this._fileIncludeCache instanceof Map)) {
                this._fileIncludeCache = new Map();
            }
            const cached = this._fileIncludeCache.get(filePath);
            if (cached && cached.token === this._includeCacheToken && Array.isArray(cached.includes)) {
                return cached.includes;
            }

            const content = await window.electronAPI.readFileContent(filePath);
            if (typeof content !== 'string' || !content.includes('#include')) {
                this._fileIncludeCache.set(filePath, { token: this._includeCacheToken || 0, includes: [] });
                return [];
            }

            const includes: { path: string; isAngle: boolean }[] = [];
            const regex = /^\s*#\s*include\s*([<"])([^>"]+)[>"]/gm;
            let match;
            while ((match = regex.exec(content)) !== null) {
                const includePath = (match[2] || '').trim();
                if (!includePath) continue;
                includes.push({ path: includePath, isAngle: match[1] === '<' });
            }

            this._fileIncludeCache.set(filePath, { token: this._includeCacheToken || 0, includes });
            return includes;
        } catch (err) {
            logWarn('getIncludesFromFile 失败:', err);
            return [];
        }
    }

    async getCompilerSettingsSnapshot() {
        const result = { compilerPath: '', compilerArgs: '' };
        try {
            if (window.electronAPI?.getAllSettings) {
                const all = await window.electronAPI.getAllSettings();
                result.compilerPath = (all?.compilerPath as string) || '';
                result.compilerArgs = (all?.compilerArgs as string) || '';
            }
        } catch (_) {}

        const needRemote = (!result.compilerPath || !result.compilerPath.length) || (!result.compilerArgs || !result.compilerArgs.length);
        if (needRemote && window.electronAPI?.getSettings) {
            try {
                const remote = await window.electronAPI.getSettings();
                if (remote && typeof remote === 'object') {
                    if (!result.compilerPath && typeof remote.compilerPath === 'string') {
                        result.compilerPath = remote.compilerPath;
                    }
                    if (!result.compilerArgs && typeof remote.compilerArgs === 'string') {
                        result.compilerArgs = remote.compilerArgs;
                    }
                }
            } catch (_) {}
        }

        result.compilerPath = typeof result.compilerPath === 'string' ? result.compilerPath.trim() : '';
        if (typeof result.compilerArgs !== 'string') {
            result.compilerArgs = '';
        }
        return result;
    }

    async resolveIncludeTarget(symbol: { path: string; isAngle: boolean }, options: Record<string, unknown> = {}): Promise<string | null> {
        try {
            if (!symbol || !symbol.path || symbol.isAngle) return null;
            const header = String(symbol.path || '').trim();
            if (!header) return null;

            if (!(this._includePathCache instanceof Map)) {
                this._includePathCache = new Map();
            }

            const baseDir = typeof options.baseDir === 'string' && options.baseDir.length ? options.baseDir : null;
            const filePathHint = typeof options.filePath === 'string' && options.filePath.length
                ? options.filePath
                : (this.currentEditor?.filePath || this.currentFilePath || null);
            const cacheKey = typeof options.cacheKey === 'string' ? options.cacheKey : (baseDir ? `local::${baseDir}::${header}` : `local::${header}`);
            if (options.useCache !== false && this._includePathCache.has(cacheKey)) {
                const cached = this._includePathCache.get(cacheKey);
                if (cached) {
                    return cached;
                }
            }

            const candidates = new Set<string>();
            const preferredDir = baseDir || (filePathHint ? await this.safeDirname(filePathHint) : null);
            if (preferredDir) {
                const direct = await this.joinPath(preferredDir, header);
                if (direct) candidates.add(direct);
            }

            const filesPanelForRoot = window.sidebarManager?.panels?.files as { workspacePath?: string | null; currentPath?: string | null } | undefined;
            const root = filesPanelForRoot?.workspacePath || '';
            if (root) {
                const workspaceCandidate = await this.joinPath(root, header);
                if (workspaceCandidate) candidates.add(workspaceCandidate);
            }

            if (this._headerCache && this._headerCache.root === root && Array.isArray(this._headerCache.files)) {
                const match = this._headerCache.files.find(f => f.name === header || (f.path && f.path.endsWith(header)));
                if (match?.path) {
                    candidates.add(match.path);
                }
            }

            for (const candidate of candidates) {
                if (!candidate) continue;
                if (await this.pathExists(candidate)) {
                    if (options.useCache !== false) {
                        this._includePathCache.set(cacheKey, candidate);
                    }
                    return candidate;
                }
            }

            const allowWorkspaceScan = options.allowWorkspaceScan !== false;
            if (allowWorkspaceScan && root && window.electronAPI?.walkDirectory) {
                try {
                    const walkKey = `${root}::${header}`;
                    if (this._includePathCache.has(walkKey)) {
                        return this._includePathCache.get(walkKey) || null;
                    }
                    const res = await window.electronAPI.walkDirectory(root, {
                        includeExts: ['.h', '.hpp', '.hh', '.hxx', '.c', '.cc', '.cpp', '.cxx'],
                        excludeGlobs: ['node_modules', '.git', '.oicpp', '.vscode'],
                        maxFiles: 5000
                    });
                    if (res && res.success && Array.isArray(res.files)) {
                        const hit = res.files.find(f => f && (f.name === header || (f.path && f.path.endsWith(header))));
                        if (hit?.path && await this.pathExists(hit.path)) {
                            this._includePathCache.set(walkKey, hit.path);
                            if (options.useCache !== false) {
                                this._includePathCache.set(cacheKey, hit.path);
                            }
                            return hit.path;
                        }
                    }
                    this._includePathCache.set(walkKey, null);
                } catch (err) {
                    logWarn('resolveIncludeTarget 遍历失败:', err);
                }
            }

            if (options.useCache !== false) {
                this._includePathCache.set(cacheKey, null);
            }
            return null;
        } catch (err) {
            logWarn('resolveIncludeTarget 失败:', err);
            return null;
        }
    }

    async openFileAtPosition(filePath: string | null, position: { lineNumber: number; column: number } | null) {
        try {
            if (!filePath) return;
            const fileName = this.getFileNameFromPath(filePath);
            const tabId = this.generateTabId(fileName, filePath);
            let targetEditor = this.editors.get(tabId);
            if (!targetEditor) {
                if (window.tabManager && window.electronAPI?.readFileContent) {
                    const content = await window.electronAPI.readFileContent(filePath);
                    if (typeof content === 'string') {
                        await window.tabManager.openFile(fileName, content, false, { filePath });
                    }
                } else if (window.electronAPI?.readFileContent) {
                    const content = await window.electronAPI.readFileContent(filePath);
                    if (typeof content === 'string') {
                        await this.createNewEditor(tabId, fileName, content, filePath);
                    }
                }
                targetEditor = this.editors.get(tabId);
            }

            if (!targetEditor) return;

            let normalizedKey: string | null = null;
            if (filePath && typeof filePath === 'string') {
                normalizedKey = filePath.replace(/\\/g, '/');
            }

            let activatedViaTabManager = false;
            if (normalizedKey && window.tabManager?.activateTabByUniqueKey) {
                try {
                    const activated = await window.tabManager.activateTabByUniqueKey(normalizedKey);
                    activatedViaTabManager = (activated as unknown) === true;
                    targetEditor = this.editors.get(tabId) || targetEditor;
                } catch (activationError) {
                    logWarn('TabManager.activateTabByUniqueKey 失败:', activationError);
                }
            }

            if (!activatedViaTabManager) {
                await this.switchTab(tabId);
            }

            const destinationEditor = this.editors.get(tabId) || this.currentEditor || targetEditor;
            if (position && destinationEditor) {
                this.goToMonacoPosition(destinationEditor, position);
            } else if (destinationEditor) {
                (destinationEditor as { focus(): void }).focus();
            }
        } catch (err) {
            logWarn('openFileAtPosition 失败:', err);
        }
    }

    goToMonacoPosition(editor: EditorLike | null, position: { lineNumber: number; column: number } | null) {
        try {
            if (!editor || !position) return;
            (editor.setPosition as (p: { lineNumber: number; column: number }) => void)(position);
            if (typeof editor.revealPositionInCenter === 'function') {
                editor.revealPositionInCenter(position, monaco.editor.ScrollType.Smooth);
            } else {
                (editor.revealPosition as (p: unknown) => void)(position);
            }
            (editor.focus as () => void)();
        } catch (err) {
            logWarn('goToMonacoPosition 失败:', err);
        }
    }
    
    parseFunctions(code: unknown) {
        const functions = [] as unknown[];
        const cleanCode = this.removeComments(code);
        
        const functionRegex = /(?:^|\n)\s*([\w:]+(?:\s*\*|\s*&)?)\s+([\w~]+)\s*\(([^)]*)\)\s*(?:const\s*)?(?:;|\{)/gm;
        
        let match;
        while ((match = functionRegex.exec(cleanCode)) !== null) {
            const returnType = match[1].trim();
            const name = match[2].trim();
            const params = match[3].trim();
            
            if (name && !['if', 'while', 'for', 'switch', 'catch'].includes(name)) {
                functions.push({
                    name: name,
                    returnType: returnType,
                    params: params || 'void',
                    description: `返回类型: ${returnType}`
                });
            }
        }
        
        return functions;
    }
    
    parseStructsAndClasses(code: unknown) {
        const structs = [] as unknown[];
        const cleanCode = this.removeComments(code);
        
        const structRegex = /(struct|class)\s+([\w]+)\s*(?:[^{]*)?\{([^}]*)\}/gm;
        
        let match;
        while ((match = structRegex.exec(cleanCode)) !== null) {
            const type = match[1];
            const name = match[2];
            const body = match[3];
            
            const members = [] as unknown[];
            const memberLines = body.split(';');
            memberLines.forEach(line => {
                const trimmed = line.trim();
                if (trimmed && !trimmed.startsWith('//') && !trimmed.startsWith('/*')) {
                    members.push(trimmed);
                }
            });
            
            structs.push({
                type: type,
                name: name,
                members: members.slice(0, 5), // 只显示前5个成员
                description: `${type === 'class' ? '类' : '结构体'}定义`
            });
        }
        
        return structs;
    }
    
    removeComments(code: unknown): string {
        let result = (code as string).replace(/\/\/.*$/gm, '');
        result = result.replace(/\/\*[\s\S]*?\*\//g, '');
        return result;
    }
}

window.MonacoEditorManager = MonacoEditorManager;
