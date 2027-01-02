// monaco-editor 运行时全局（由 AMD loader 注入，无法 import）。
// 按代码实际使用面做结构化声明，避免使用 any。

// 全局 monaco 值（运行时由 AMD loader 注入）
declare const monaco: MonacoEnv;

interface MonacoEnv {
    editor: MonacoEditorApi;
    languages: MonacoLanguagesApi;
    Uri: MonacoUriStatic;
    Range: MonacoRangeConstructor;
    Position: MonacoPositionConstructor;
    KeyCode: MonacoKeyCode;
    KeyMod: MonacoKeyMod;
    MarkerSeverity: MonacoMarkerSeverity;
    ContextKeyExpr: MonacoContextKeyExpr;
    CancellationToken: MonacoCancellationToken;
    IDisposable: MonacoIDisposable;
}

interface MonacoMarker {
    severity: unknown;
    message?: string;
    source?: string;
    startLineNumber?: number;
    startColumn?: number;
    endLineNumber?: number;
    endColumn?: number;
    relatedInformation?: unknown[];
    [key: string]: unknown;
}

interface MonacoEditorApi {
    create(domElement: unknown, options?: unknown, override?: unknown): MonacoIStandaloneCodeEditor;
    createDiffEditor(domElement: unknown, options?: unknown, override?: unknown): MonacoIDiffEditor;
    defineTheme(themeName: string, definition: unknown): void;
    setTheme(themeName: string): void;
    setModelMarkers(resource: unknown, markers: unknown[], owner: unknown): void;
    getModel(resource?: unknown): MonacoITextModel | null;
    getModels(): MonacoITextModel[];
    createModel(value: string, language?: unknown, uri?: unknown): MonacoITextModel;
    getModelMarkers(resource?: unknown): MonacoMarker[];
    onDidChangeMarkers(listener: () => void): unknown;
    IStandaloneThemeRule: unknown;
    EditorOption: MonacoEditorOption;
    ScrollType: MonacoScrollType;
    MouseTargetType: MonacoMouseTargetType;
    ITextModel: MonacoITextModel;
    IStandaloneCodeEditor: MonacoIStandaloneCodeEditor;
    IStandaloneDiffEditor: MonacoIDiffEditor;
    IModelDeltaDecoration: unknown;
    IModelDecorationsChangeAccessor: unknown;
    [key: string]: unknown;
}

interface MonacoEditorOption {
    fontSize: number;
    tabSize: number;
    [key: string]: unknown;
}

interface MonacoScrollType {
    Smooth: number;
    [key: string]: unknown;
}

interface MonacoMouseTargetType {
    GUTTER_GLYPH_MARGIN: number;
    [key: string]: unknown;
}

interface MonacoLanguagesApi {
    registerCompletionItemProvider(language: unknown, provider: unknown): unknown;
    registerSignatureHelpProvider(language: unknown, provider: unknown): unknown;
    registerHoverProvider(language: unknown, provider: unknown): unknown;
    registerDocumentSymbolProvider(language: unknown, provider: unknown): unknown;
    registerDefinitionProvider(language: unknown, provider: unknown): unknown;
    registerDocumentSemanticTokensProvider(language: unknown, provider: unknown, legend?: unknown): unknown;
    registerDocumentFormattingEditProvider(language: unknown, provider: unknown): unknown;
    registerDocumentRangeFormattingEditProvider(language: unknown, provider: unknown): unknown;
    registerOnTypeFormattingEditProvider(language: unknown, provider: unknown): unknown;
    CompletionItem: unknown;
    CompletionItemKind: MonacoCompletionItemKind;
    CompletionItemInsertTextRule: MonacoCompletionItemInsertTextRule;
    SymbolKind: MonacoSymbolKind;
    MarkerSeverity: unknown;
    [key: string]: unknown;
}

interface MonacoSymbolKind {
    File: unknown;
    Module: unknown;
    Namespace: unknown;
    Package: unknown;
    Class: unknown;
    Method: unknown;
    Property: unknown;
    Field: unknown;
    Constructor: unknown;
    Enum: unknown;
    Interface: unknown;
    Function: unknown;
    Variable: unknown;
    Constant: unknown;
    String: unknown;
    Number: unknown;
    Boolean: unknown;
    Array: unknown;
    Object: unknown;
    Key: unknown;
    [key: string]: unknown;
}

interface MonacoCompletionItemKind {
    Text: unknown;
    Method: unknown;
    Function: unknown;
    Constructor: unknown;
    Field: unknown;
    Variable: unknown;
    Class: unknown;
    Interface: unknown;
    Module: unknown;
    Property: unknown;
    Unit: unknown;
    Value: unknown;
    Enum: unknown;
    Snippet: unknown;
    Color: unknown;
    File: unknown;
    Reference: unknown;
    Folder: unknown;
    EnumMember: unknown;
    Constant: unknown;
    Struct: unknown;
    Event: unknown;
    Operator: unknown;
    TypeParameter: unknown;
    Keyword: unknown;
}

interface MonacoCompletionItemInsertTextRule {
    InsertAsSnippet: unknown;
}

interface MonacoUriStatic {
    file(path: string): unknown;
    parse(value: string): unknown;
}

interface MonacoRangeConstructor {
    new (startLineNumber: number, startColumn: number, endLineNumber: number, endColumn: number): MonacoRange;
    (startLineNumber: number, startColumn: number, endLineNumber: number, endColumn: number): MonacoRange;
}
interface MonacoRange {
    startLineNumber: number;
    startColumn: number;
    endLineNumber: number;
    endColumn: number;
    containsPosition?: (position: { lineNumber: number; column: number }) => boolean;
}

interface MonacoPositionConstructor {
    new (lineNumber: number, column: number): MonacoPosition;
}
interface MonacoPosition {
    lineNumber: number;
    column: number;
}

interface MonacoKeyCode {
    Backspace: number;
    Delete: number;
    DownArrow: number;
    End: number;
    Enter: number;
    Escape: number;
    Home: number;
    LeftArrow: number;
    PageDown: number;
    PageUp: number;
    RightArrow: number;
    Space: number;
    Tab: number;
    UpArrow: number;
    KeyV: number;
    KeyS: number;
    KeyG: number;
    KeyC: number;
    KeyD: number;
    KeyE: number;
    KeyX: number;
    Insert: number;
    [key: string]: unknown;
}

interface MonacoKeyMod {
    CtrlCmd: number;
    Shift: number;
    Alt: number;
    WinCmd: number;
    [key: string]: unknown;
}

interface MonacoMarkerSeverity {
    Error: number;
    Warning: number;
    Info: number;
    Hint: number;
    [key: string]: unknown;
}

interface MonacoContextKeyExpr {
    equals(...args: unknown[]): unknown;
    [key: string]: unknown;
}

interface MonacoCancellationToken {
    [key: string]: unknown;
}

interface MonacoIDisposable {
    dispose(): void;
    [key: string]: unknown;
}

interface MonacoIStandaloneCodeEditor {
    filePath?: string | null;
    fileName?: string | null;
    getModel: (resource?: unknown) => MonacoITextModel | null;
    layout?: () => void;
    focus?: () => void;
    dispose: () => void;
    updateOptions?: (opts: unknown) => void;
    getPosition: () => { lineNumber: number; column: number };
    setPosition?: (position: { lineNumber: number; column: number }) => void;
    getSelection: () => MonacoSelectionLike | null;
    executeEdits: (versionId: unknown, edits: unknown[], endOfLine?: unknown) => unknown;
    deltaDecorations?: (oldDecorations: unknown[], newDecorations: unknown[]) => unknown[];
    addCommand: (keybinding: unknown, handler: unknown, context?: unknown) => unknown;
    createDecorationsCollection?: () => unknown;
    getScrollTop?: () => number;
    setScrollTop?: (top: number) => void;
    getScrollLeft?: () => number;
    setScrollLeft?: (left: number) => void;
    getScrollHeight?: () => number;
    getValue: () => string;
    setValue: (value: string) => void;
    getLineNumber?: (position: unknown) => number;
    getColumn?: (position: unknown) => number;
    getModelLineCount?: () => number;
    getLineContent?: (lineNumber: number) => string;
    getLineMaxColumn?: (lineNumber: number) => number;
    revealPositionInCenter?: (position: unknown, scrollType?: unknown) => void;
    revealLineInCenter?: (lineNumber: number, scrollType?: unknown) => void;
    trigger: (char: string, kind: unknown, position: unknown) => void;
    addAction: (action: unknown) => unknown;
    getOptions: () => { get: (key: unknown) => unknown; [key: string]: unknown };
    onDidType: (listener: unknown) => unknown;
    onDidChangeModelContent: (listener: unknown) => unknown;
    onDidFocusEditorWidget?: (listener: unknown) => unknown;
    onDidBlurEditorText?: (listener: unknown) => unknown;
    onDidFocusEditorText?: (listener: unknown) => unknown;
    onMouseDown?: (listener: unknown) => unknown;
    onKeyDown?: (listener: unknown) => unknown;
    onKeyUp?: (listener: unknown) => unknown;
    onDidChangeCursorSelection?: (listener: unknown) => unknown;
    getAction?: (name: string) => { run: () => unknown } | null | undefined;
    [key: string]: unknown;
}

interface MonacoITextModel {
    getValue(): string;
    setValue(value: string): void;
    getLanguageId(): string;
    setLanguageId?(languageId: string): void;
    onDidChangeContent(listener: () => void): { dispose?(): void };
    onWillDispose(listener: () => void): { dispose?(): void };
    uri?: { toString?: () => string } | null;
    __oicppFilePath?: string | null;
    __oicppLspUri?: string;
    __oicppLspCompletionFallbackUntil?: number;
    getLineMaxColumn(lineNumber: number): number;
    getLineContent(lineNumber: number): string;
    getLineCount(): number;
    getValueInRange(range: unknown): string;
    getVersionId(): number;
    getDecorationRange(id: unknown): { startLineNumber?: number; startColumn?: number; endLineNumber?: number; endColumn?: number } | null;
    getWordUntilPosition(position: { lineNumber: number; column: number }): { word: string; startColumn: number; endColumn: number };
    getWordAtPosition(position: { lineNumber: number; column: number }): { word: string; startColumn: number; endColumn: number } | null;
    getOffsetAt(position: { lineNumber: number; column: number }): number;
    getPositionAt(offset: number): { lineNumber: number; column: number };
    getLinesContent(): string[];
    __oicppIncludeCache?: { versionId?: unknown; token?: number | null; paths?: string[] };
    findMatches(search: string, searchOnlyEditableRange: boolean, isRegex: boolean, matchCase: boolean, wordSeparators: string | null, captureMatches: boolean): unknown[];
    deltaDecorations?: (oldDecorations: unknown[], newDecorations: unknown[]) => unknown[];
    dispose: () => void;
    isDisposed?: () => boolean;
    getFullModelRange?: () => { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };
    [key: string]: unknown;
}

interface MonacoIDiffEditor {
    getModel?: () => { modified?: MonacoITextModel } | null;
    getModifiedEditor?: () => MonacoIStandaloneCodeEditor;
    getOriginalEditor?: () => MonacoIStandaloneCodeEditor;
    dispose: () => void;
    setModel(models: { original: MonacoITextModel; modified: MonacoITextModel }): void;
    [key: string]: unknown;
}
