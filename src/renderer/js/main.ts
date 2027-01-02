interface AppSettings {
    theme?: string;
    fontSize?: number;
    terminalFontSize?: number;
    syntaxCheckEnabled?: boolean;
    syntaxColorsByTheme?: Record<string, unknown>;
    syntaxFontStyles?: Record<string, unknown>;
    syntaxColors?: Record<string, unknown>;
    tabSize?: number;
    formatterIndentStyle?: string;
    clangFormatStyle?: string | null;
    clangFormatRaw?: string;
    wordWrap?: boolean;
    enableAutoCompletion?: boolean;
    glassEffectEnabled?: boolean;
    backgroundImage?: string;
    compilerPath?: string;
    compilerArgs?: string;
    runMode?: string;
    testlibPath?: string;
    debuggerPath?: string;
    gdbPath?: string;
    font?: string;
    terminalStartupCommand?: string;
    autoSave?: boolean;
    autoSaveInterval?: number;
    language?: string;
    lastOpen?: string;
    foldingEnabled?: boolean;
    stickyScrollEnabled?: boolean;
    cppTemplate?: string;
    keybindings?: Record<string, string>;
    [key: string]: unknown;
}

// DOM lib 的 Element/HTMLElement 在 TS 5.8.3 中 querySelector/style 等成员因 Node 与 ParentNode
// 冲突而推断为 unknown/不可调用。此处用于渲染层 DOM 操作的受控类型，避免在 main.ts 里反复断言。
interface DomLike {
    querySelector(selector: string): DomLike | null;
    closest(selector: string): DomLike | null;
    classList: DOMTokenList;
    className: string;
    style: CSSStyleDeclaration;
    dataset: { [key: string]: string };
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
    textContent: string | null;
    innerHTML: string;
    title: string;
    addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void;
    appendChild(node: Node): Node;
}

// document.querySelector 的调用在当前 TS/lib.dom 组合中会因 Element 与 Node/ParentNode 的成员冲突
// 被推断为 "possibly undefined"，因此通过此受控入口统一调用，返回 DomLike 以便安全访问
// querySelector/style/closest 等成员。
const domQuery = (selector: string): DomLike | null =>
    (document.querySelector as (selector: string) => DomLike | null)(selector);

// 捕获的错误在 strict 模式下为 unknown，统一提取 message 以避免反复断言。
function formatErrorForLog(error: unknown): unknown {
    return (error as { message?: string })?.message || error;
}

// Monaco EditorLike 在 monaco-editor-manager.ts 中仅声明了部分成员，渲染层仍会调用
// getValue / filePath 等运行期存在的方法，在此做受控补全以避免反复断言。
interface EditorEx extends EditorLike {
    getValue(): string;
    highlightLine(line: number): void;
    setValue(value: string): void;
}

interface AutoSaveController {
    timerId: ReturnType<typeof setTimeout> | null;
    enabled: boolean;
    intervalMs: number;
    running: boolean;
}

class OICPPApp {
    currentFile: unknown;
    files: Map<string, unknown>;
    settings: AppSettings;
    editorManager: MonacoEditorManager | null;
    compilerManager: CompilerManager | null;
    initialized: boolean;
    accountLoggedIn: boolean;
    accountInfo: unknown;
    _accountIpcBound: boolean;
    isDebugging: boolean;
    _debugPhase: string;
    _debugStarting: boolean;
    _autoContinueOnStart: boolean;
    _debugSessionId: number | null;
    _debugExited: boolean;
    _debugTerminalId: string | null;
    _debugTerminalBridgeEnabled: boolean;
    _debugSessionTerminalId: string | null;
    terminalPanel: IntegratedTerminalPanelInstance | null;
    editor: unknown;
    _origUpdateStatusBar: unknown;
    updateDownloadState: {
        autoChecking: boolean;
        downloading: boolean;
        version: string;
        progress: number;
        pendingInstall: boolean;
        pendingVersion: string;
    };
    autoSaveController: AutoSaveController;
    supportedDropTextExtensions: Set<string>;
    _isWindowsPlatform: boolean | undefined;
    _isMacPlatform: boolean | undefined;
    _pendingCtrlKFolderTimer: ReturnType<typeof setTimeout> | null;
    _ctrlKChordPending: boolean;
    constructor() {
        this.currentFile = null;
        this.files = new Map();
        this.settings = {
            theme: 'dark',
            fontSize: 14,
            terminalFontSize: 14,
            syntaxCheckEnabled: true,
            syntaxColorsByTheme: {},
            syntaxFontStyles: {},
            tabSize: 4,
            formatterIndentStyle: 'editor',
            clangFormatStyle: null,
            clangFormatRaw: '',
            wordWrap: false,
            enableAutoCompletion: true,
            glassEffectEnabled: false
        };
        this.editorManager = null;
        this.compilerManager = null;
        this.initialized = false;
        this.accountLoggedIn = false;
        this.accountInfo = null;
        this._accountIpcBound = false;
    this.isDebugging = false;
    this._debugPhase = 'idle';
    this._debugStarting = false;
    this._autoContinueOnStart = false;
    this._debugSessionId = null;
    this._debugExited = false;
    this._debugTerminalId = null;
    this._debugTerminalBridgeEnabled = false;
    this._debugSessionTerminalId = null;
        this.terminalPanel = null;
        this.updateDownloadState = {
            autoChecking: false,
            downloading: false,
            version: '',
            progress: 0,
            pendingInstall: false,
            pendingVersion: ''
        };
        this.autoSaveController = {
        timerId: null,
        enabled: true,
        intervalMs: 60000,
        running: false
    };
    this.supportedDropTextExtensions = new Set(['cpp', 'c', 'cc', 'cxx', 'h', 'hpp', 'hh', 'txt', 'in', 'out', 'ans', 'md', 'json']);
        this._isWindowsPlatform = undefined;
        this._isMacPlatform = undefined;
        this._pendingCtrlKFolderTimer = null;
        this._ctrlKChordPending = false;
    }

    t(key: string, params?: Record<string, unknown> | null, fallback?: string): string {
        return window.i18n?.t?.(key, params as Record<string, unknown> | undefined) || fallback || key;
    }

    async init() {
        try {
            logInfo('开始初始化 OICPP App...');
            if (typeof MonacoEditorManager !== 'undefined') {
                this.editorManager = new MonacoEditorManager();
                window.editorManager = this.editorManager;
                window.monacoEditorManager = this.editorManager;
            } else {
                logError('MonacoEditorManager 类未定义');
                return;
            }
            
            this.compilerManager = new CompilerManager();
            window.compilerManager = this.compilerManager;
            
            let attempts = 0;
            while (attempts < 100) {
                if (this.editorManager?.isInitialized) {
                    logInfo('编辑器管理器初始化完成');
                    break;
                }
                await new Promise(resolve => setTimeout(resolve, 50));
                attempts++;
            }
            
            if (attempts >= 100) {
                logWarn('编辑器管理器初始化超时，继续其他初始化...');
            }
            
            this.setupEventListeners();
            this.updateCheckUpdateMenuItem();
            this.setupIPC();
            await this.initAccountMenu();
            await this.loadSettings();
            const PanelClass = window.IntegratedTerminalPanel;
            if (typeof PanelClass !== 'undefined') {
                this.terminalPanel = new PanelClass({
                    getApp: () => this
                });
                await this.terminalPanel.init();
            }
            await this.restoreStartupWorkspaceIfNeeded();
            // 自动恢复上次打开的标签页
            await this.restoreLastOpenTabs();
            // 监听标签变化，保存打开的标签页列表
            this.setupTabStateSaver();
            this.configureAutoSave();
            this.loadDefaultFiles();
            this.updateStatusBar();
            this.setAppIcon();
            this.initialized = true;

            // 主动启动 LSP 语言服务器（设置已加载，可获得正确编译参数）
            this.startLspIfNeeded();

            // 监听 Monaco 标记变化，实时更新状态栏
            this._setupMarkerChangeListener();
            
            logInfo('OICPP App 初始化完成');
        } catch (error) {
            logError('OICPP App 初始化失败', error);
        }
    }

    setupEventListeners() {
        window.addEventListener('resize', () => {
            this.handleResize();
        });

        // Use capture phase so global shortcuts are still handled even if Monaco stops bubbling.
        document.addEventListener('keydown', (e) => {
            this.handleKeyDown(e);
        }, true);


        document.addEventListener('dragover', (e) => {
            e.preventDefault();
        });

        document.addEventListener('drop', (e) => {
            e.preventDefault();
            this.handleFileDrop(e);
        });

        document.addEventListener('contextmenu', (e) => {
            const target = e.target as Element | null;
            const isInEditor = target?.closest('.monaco-editor') ||
                              target?.closest('.monaco-editor-container') ||
                              target?.classList?.contains('monaco-editor') ||
                              target?.classList?.contains('monaco-editor-container');

            const isInCloudPanel = target?.closest('#cloud-panel') || target?.closest('.cloud-tree');
            if (isInCloudPanel) {
                return;
            }
            
            if (isInEditor) {
                return;
            }
            
            e.preventDefault();
            this.showContextMenu(e);
        });

        document.addEventListener('settings-changed', (e) => {
            const detail = (e as CustomEvent).detail;
            this.applySettings(detail.type, detail.settings);
        });

        this.setupMenuBarEvents();
    }

    setupMenuBarEvents() {
        document.addEventListener('click', (e) => {
            const target = e.target as Element | null;
            if (target?.classList?.contains('menu-dropdown-item') ||
                target?.closest('.menu-dropdown-item')) {
                
                const menuItem = target?.classList?.contains('menu-dropdown-item') ?
                    target : target?.closest('.menu-dropdown-item');
                if (!menuItem) {
                    return;
                }

                if (menuItem.classList?.contains('disabled') || menuItem.getAttribute('aria-disabled') === 'true') {
                    e.preventDefault();
                    const blockedAction = menuItem.dataset?.action;
                    if (blockedAction === 'check-update') {
                        if (this.updateDownloadState.pendingInstall) {
                            this.showMessage(window.i18n ? window.i18n.t('message.updatePendingInstall') : '已有更新等待安装，请先退出 OICPP 完成安装', 'info');
                            return;
                        }
                        if (this.updateDownloadState.autoChecking) {
                            this.showMessage(window.i18n ? window.i18n.t('message.updateAutoChecking') : '正在执行启动自动检查，请稍后再手动检查更新', 'info');
                        } else if (this.updateDownloadState.downloading) {
                            const versionSuffix = this.updateDownloadState.version ? ` (${this.updateDownloadState.version})` : '';
                            this.showMessage((window.i18n ? window.i18n.t('message.updateDownloading', {version: versionSuffix, progress: this.updateDownloadState.progress}) : `更新正在后台下载${versionSuffix}，当前进度 ${this.updateDownloadState.progress}%`), 'info');
                        }
                    }
                    return;
                }
                
                const action = menuItem.dataset?.action;
                if (action) {
                    this.handleMenuAction(action);
                }
            }
        });

        document.addEventListener('mouseover', (e) => {
            const target: HTMLElement | null = e.target as HTMLElement | null;
            if (target?.classList.contains('menu-item')) {
                document.querySelectorAll('.menu-dropdown.active').forEach(menu => {
                    menu.classList.remove('active');
                });
                const dropdown = (target as DomLike).querySelector('.menu-dropdown');
                if (dropdown) {
                    dropdown.classList.add('active');
                }
            }
        });

        document.addEventListener('click', (e) => {
            const target = e.target as Element | null;
            if (!(target as Element).closest('.menu-bar')) {
                document.querySelectorAll('.menu-dropdown.active').forEach(menu => {
                    menu.classList.remove('active');
                });
            }
        });
    }

    async handleMenuAction(action: string) {
        logInfo('菜单动作:', action);
        
        switch (action) {
            case 'new-file':
                this.createNewCppFile();
                break;
            case 'new-temp-file':
                await this.createNewTempFile();
                break;
            case 'open-file':
                this.openFile();
                break;
            case 'open-folder':
                this.openFolder();
                break;
            case 'save-file':
                this.saveFile();
                break;
            case 'save-as':
                this.saveFileAs();
                break;
            case 'compiler-settings':
                this.openCompilerSettings();
                break;
            case 'editor-settings':
                await this.openEditorSettings();
                break;
            case 'templates':
                this.openTemplateSettings();
                break;
            case 'template-settings':
                this.openTemplateSettings();
                break;
            case 'backup-settings':
                this.openBackupSettings();
                break;
            case 'debug':
                this.startDebug();
                break;
            case 'compile':
                this.compileCode();
                break;
            case 'run':
                this.runCode();
                break;
            case 'format-code':
                this.formatCode();
                break;
            case 'open-terminal':
                await this.openIntegratedTerminal();
                break;
            case 'cloud-compile':
                if (!this.ensureLocalFileForFeature(window.i18n ? window.i18n.t('message.cloudCompile') : '云端编译')) {
                    break;
                }
                if (this.compilerManager && typeof this.compilerManager.cloudCompileCurrentFile === 'function') {
                    this.compilerManager.cloudCompileCurrentFile();
                }
                break;
            case 'find-replace':
                this.showFindReplace();
                break;
            case 'compile-run':
                this.compileAndRun();
                break;
            case 'about':
                this.showAbout();
                break;
            case 'feedback':
                this.showFeedback();
                break;
            case 'upload-log':
                await this.uploadClientLogFromMenu();
                break;
            case 'check-update':
                this.checkForUpdates();
                break;
            case 'open-source-licenses':
                this.showOpenSourceLicenses();
                break;
            case 'open-file-history':
                this.openFileHistory();
                break;
            case 'open-browser':
                this.openBuiltinBrowser();
                break;
            case 'ide-login':
                await this.startIdeLogin();
                break;
            case 'ide-account':
                this.openIdeAccount();
                break;
            case 'ide-logout':
                await this.logoutIdeAccount();
                break;
            default:
                logInfo('未知的菜单动作:', action);
        }
    }

    async initAccountMenu() {
        await this.refreshAccountState();

        if (!window.electronAPI || this._accountIpcBound) {
            return;
        }

        this._accountIpcBound = true;

        if (typeof window.electronAPI.onIdeLoginUpdated === 'function') {
            window.electronAPI.onIdeLoginUpdated((payload) => {
                this.accountLoggedIn = !!payload?.loggedIn;
                this.accountInfo = payload?.user || null;
                this.updateAccountMenu();
                if (payload?.message) {
                    this.showMessage(payload.message, payload.loggedIn ? 'success' : 'info');
                }
            });
        }

        if (typeof window.electronAPI.onIdeLoginError === 'function') {
            window.electronAPI.onIdeLoginError((payload) => {
                const msg = payload?.message || (window.i18n ? window.i18n.t('message.loginFailed') : '登录失败');
                this.showMessage(msg, 'error');
            });
        }
    }

    async refreshAccountState() {
        if (!window.electronAPI || typeof window.electronAPI.getIdeLoginStatus !== 'function') {
            this.updateAccountMenu();
            return;
        }
        try {
            const status = await window.electronAPI.getIdeLoginStatus();
            this.accountLoggedIn = !!status?.loggedIn;
            this.accountInfo = status?.user || null;
            logInfo('[Account] 获取登录状态:', {
                loggedIn: this.accountLoggedIn,
                user: (this.accountInfo as { username?: string } | null)?.username || ''
            });
        } catch (error) {
            logWarn('获取登录状态失败:', formatErrorForLog(error));
        }
        this.updateAccountMenu();
    }

    updateAccountMenu() {
        const loginItem = domQuery('.menu-dropdown-item[data-action="ide-login"]') as DomLike | null;
        const accountItem = domQuery('.menu-dropdown-item[data-action="ide-account"]') as DomLike | null;
        const logoutItem = domQuery('.menu-dropdown-item[data-action="ide-logout"]') as DomLike | null;

        try {
            if (window.sidebarManager && typeof window.sidebarManager.setCloudPanelVisible === 'function') {
                window.sidebarManager.setCloudPanelVisible(this.accountLoggedIn);
            }
        } catch (error) {
            logWarn('更新云同步面板可见性失败:', error);
        }
        if (!loginItem || !accountItem || !logoutItem) return;

        const accountLabel = accountItem.querySelector('span') || accountItem;
        const username = (this.accountInfo as { username?: string } | null)?.username || '';

        if (this.accountLoggedIn) {
            loginItem.style.display = 'none';
            accountItem.style.display = '';
            logoutItem.style.display = '';
            if (accountLabel) {
                accountLabel.textContent = username ? `我的账户(${username})` : '我的账户';
            }
        } else {
            loginItem.style.display = '';
            accountItem.style.display = 'none';
            logoutItem.style.display = 'none';
            if (accountLabel) {
                accountLabel.textContent = '我的账户';
            }
        }

    }

    async startIdeLogin() {
        if (!window.electronAPI || typeof window.electronAPI.startIdeLogin !== 'function') {
            this.showMessage(this.t('message.loginUnavailable', null, 'Login is unavailable'), 'error');
            return;
        }
        try {
            const result = (await window.electronAPI.startIdeLogin()) as { ok?: boolean; message?: string } | null;
            if (result && result.ok === false && result.message) {
                this.showMessage(result.message, 'warning');
            } else {
                this.showMessage(this.t('message.browserOpenedForLogin', null, 'Browser opened. Please complete sign-in.'), 'info');
            }
        } catch (error) {
            this.showMessage(this.t('message.loginStartFailed', { error: formatErrorForLog(error) }, `Failed to start login: ${formatErrorForLog(error)}`), 'error');
        }
    }

    openIdeAccount() {
        if (!this.accountLoggedIn) {
            this.showMessage(this.t('message.loginRequired', null, 'Please log in first'), 'warning');
            return;
        }
        if (window.electronAPI && typeof window.electronAPI.openExternal === 'function') {
            window.electronAPI.openExternal('https://auth.mywwzh.top/account');
        }
    }

    async logoutIdeAccount() {
        if (!window.electronAPI || typeof window.electronAPI.logoutIdeAccount !== 'function') {
            this.showMessage(this.t('message.logoutUnavailable', null, 'Logout is unavailable'), 'error');
            return;
        }
        try {
            const result = (await window.electronAPI.logoutIdeAccount()) as { ok?: boolean } | null;
            if (result && result.ok) {
                this.showMessage(this.t('message.logoutSuccess', null, 'Logged out'), 'success');
            }
        } catch (error) {
            this.showMessage(this.t('message.logoutFailed', { error: formatErrorForLog(error) }, `Failed to log out: ${formatErrorForLog(error)}`), 'error');
        } finally {
            if (window.electronAPI && typeof window.electronAPI.openExternal === 'function') {
                try { window.electronAPI.openExternal('https://auth.mywwzh.top/logout'); } catch (_) { }
            }
        }
    }

    updateCheckUpdateMenuItem(state = this.updateDownloadState) {
        const menuItem = domQuery('.menu-dropdown-item[data-action="check-update"]') as DomLike | null;
        if (!menuItem) {
            return;
        }

        const labelNode = menuItem.querySelector('span') || menuItem;
        const autoChecking = !!state?.autoChecking;
        const downloading = !!state?.downloading;
        const pendingInstall = !!state?.pendingInstall;
        const progress = Number.isFinite(Number(state?.progress))
            ? Math.max(0, Math.min(100, Math.round(Number(state.progress))))
            : 0;
        const version = state?.version ? ` (${state.version})` : '';

        if (pendingInstall) {
            labelNode.textContent = this.t('menu.updatePendingInstall', null, 'Update ready to install');
        } else if (autoChecking) {
            labelNode.textContent = this.t('menu.updateAutoChecking', null, 'Checking for updates...');
        } else {
            labelNode.textContent = downloading
                ? this.t('menu.updateDownloading', { progress }, `Downloading update ${progress}%`)
                : this.t('menu.checkUpdate', null, 'Check for Updates');
        }

        if (autoChecking || downloading || pendingInstall) {
            menuItem.classList.add('disabled');
            menuItem.setAttribute('aria-disabled', 'true');
            if (pendingInstall) {
                menuItem.setAttribute('title', this.t('message.updatePendingInstall', null, 'An update is ready to install. Quit OICPP to finish installation.'));
            } else if (autoChecking) {
                menuItem.setAttribute('title', this.t('message.updateAutoChecking', null, 'The startup update check is in progress.'));
            } else {
                menuItem.setAttribute('title', this.t('message.updateDownloading', { version, progress }, `Downloading update${version}, ${progress}%`));
            }
        } else {
            menuItem.classList.remove('disabled');
            menuItem.removeAttribute('aria-disabled');
            menuItem.removeAttribute('title');
        }
    }

    applyUpdateDownloadStatus(payload: Record<string, unknown> = {}) {
        const progressRaw = Number(payload.progress);
        const progress = Number.isFinite(progressRaw)
            ? Math.max(0, Math.min(100, Math.round(progressRaw)))
            : 0;

        this.updateDownloadState = {
            autoChecking: !!payload.autoChecking,
            downloading: !!payload.downloading,
            version: (payload.version || '') as string,
            progress,
            pendingInstall: !!payload.pendingInstall,
            pendingVersion: (payload.pendingVersion || '') as string
        };

        this.updateCheckUpdateMenuItem(this.updateDownloadState);
    }

    setupIPC() {
        if (!window.electronAPI) {
            logWarn('Electron IPC 不可用');
            return;
        }
        try {
            window.electronAPI.onMenuSaveFile(() => {
                this.saveCurrentFile();
            });

            if (typeof window.electronAPI.onMenuNewTempFile === 'function') {
                window.electronAPI.onMenuNewTempFile(() => {
                    this.createNewTempFile();
                });
            }

            window.electronAPI.onMenuFormatCode(() => {
                this.formatCode();
            });

            window.electronAPI.onMenuFindReplace(() => {
                this.showFindReplace();
            });

            window.electronAPI.onMenuCompile(() => {
                this.compileCode();
            });

            window.electronAPI.onMenuCompileRun(() => {
                this.compileAndRun();
            });

            if (typeof window.electronAPI.onMenuOpenTerminal === 'function') {
                window.electronAPI.onMenuOpenTerminal(() => {
                    this.openIntegratedTerminal();
                });
            }

            if (typeof window.electronAPI.onMenuOpenFileHistory === 'function') {
                window.electronAPI.onMenuOpenFileHistory(() => {
                    this.openFileHistory();
                });
            }

            if (typeof window.electronAPI.onMenuOpenBrowser === 'function') {
                window.electronAPI.onMenuOpenBrowser(() => {
                    this.openBuiltinBrowser();
                });
            }

            if (typeof window.electronAPI.onMenuNewBrowserTab === 'function') {
                window.electronAPI.onMenuNewBrowserTab(() => {
                    this.openBuiltinBrowser();
                });
            }

            window.electronAPI.onMenuDebug(() => {
                if (this.isDebugging) this.handleDebugContinue();
                else this.startDebug();
            });

            window.electronAPI.onShowDebugDevelopingMessage(() => {
                if (this.isDebugging) this.handleDebugContinue();
                else this.startDebug();
            });

            window.electronAPI.onSettingsChanged((_event, settingsType, newSettings) => {
                logInfo(`收到设置变化通知: ${settingsType}`, newSettings);
                this.applySettings(settingsType as string | null, newSettings);
                if (newSettings && Object.prototype.hasOwnProperty.call(newSettings, 'codeSnippets')) {
                    try { window.monacoEditorManager?.refreshUserSnippets?.(); } catch (_) {}
                }
            });
            
            if (window.electronAPI.onThemeChanged) {
                window.electronAPI.onThemeChanged((theme) => {
                    logInfo('收到主题变更通知:', theme);
                    this.settings.theme = theme;
                    this.applyThemeSettings();
                    this.notifyThemeChange(theme);
                });
            }

            window.electronAPI.onSettingsReset((allSettings) => {
                logInfo('收到设置重置通知:', allSettings);
                this.settings = allSettings;
                this.applySettings();
                try { window.monacoEditorManager?.refreshUserSnippets?.(); } catch (_) {}
            });

            window.electronAPI.onSettingsImported((allSettings) => {
                logInfo('收到设置导入通知:', allSettings);
                this.settings = allSettings;
                this.applySettings();
                try { window.monacoEditorManager?.refreshUserSnippets?.(); } catch (_) {}
            });

            window.electronAPI.onFileOpened((event, data) => {
                const fileData = typeof data === 'string' ? { filePath: data, content: '' } : (data as { filePath?: string; content?: string; fileName?: string } | null);
                try { logInfo('[渲染进程] 收到 file-opened:', { fileName: fileData?.fileName, filePath: fileData?.filePath, contentBytes: (fileData?.content || '').length }); } catch (_) {}
                if (fileData && fileData.filePath !== undefined && fileData.content !== undefined) {
                    this.openFile(fileData.filePath, fileData.content);
                } else if (typeof data === 'string') {
                    this.openFile(data, '');
                }
            });

            window.electronAPI.onFileSaved((filePath, error) => {
                try { logInfo('[渲染进程] 收到 file-saved:', { filePath, error }); } catch (_) {}
                if (error) {
                    this.showMessage(this.t('message.saveFailed', { error }, `Save failed: ${error}`), 'error');
                    return;
                }
                this.onFileSaved(filePath);
            });

            window.electronAPI.onFolderOpened((folderPath) => {
                this.onFolderOpened(folderPath);
            });

            window.electronAPI.onFileOpenedFromArgs((data) => {
                const openData = data as { path: string; fileName?: string; content?: string; viewType?: string };
                logInfo('收到命令行文件打开请求:', openData);
                if (!openData || !openData.path) {
                    return;
                }

                const fileName = openData.fileName || (openData.path.split(/[\\/]/).pop() || 'untitled.cpp');
                const content = openData.content ?? '';
                const openOptions: { filePath: string; viewType?: string } = { filePath: openData.path };
                if (openData.viewType) {
                    openOptions.viewType = openData.viewType;
                }

                const tryOpenWithTabManager = () => {
                    if (window.tabManager && typeof window.tabManager.openFile === 'function') {
                        window.tabManager.openFile(fileName, content, false, openOptions);
                        return true;
                    }
                    return false;
                };

                if (tryOpenWithTabManager()) {
                    return;
                }

                let attempts = 0;
                const maxAttempts = 25;
                const interval = setInterval(() => {
                    attempts += 1;
                    if (tryOpenWithTabManager()) {
                        clearInterval(interval);
                        return;
                    }
                    if (attempts >= maxAttempts) {
                        clearInterval(interval);
                        if (this.editorManager && typeof this.editorManager.openFile === 'function') {
                            this.editorManager.openFile(fileName, content);
                        }
                    }
                }, 200);
            });

            window.electronAPI.onApplySettingsPreview((previewSettings) => {
                this.applySettings('editor', previewSettings as Record<string, unknown>);
            });

            window.electronAPI.onSettingsApplied((finalSettings) => {;
                this.applySettings('editor', finalSettings as Record<string, unknown>);
                this.forceRefreshEditor(); // 强制刷新以应用字体等
                try { window.monacoEditorManager?.refreshUserSnippets?.(); } catch (_) {}
            });

            if (typeof window.electronAPI.onUpdateDownloadStatus === 'function') {
                window.electronAPI.onUpdateDownloadStatus((payload) => {
                    this.applyUpdateDownloadStatus((payload || {}) as Record<string, unknown>);
                });
            }

            if (typeof window.electronAPI.getUpdateDownloadStatus === 'function') {
                window.electronAPI.getUpdateDownloadStatus()
                    .then((payload) => this.applyUpdateDownloadStatus((payload || {}) as Record<string, unknown>))
                    .catch((error) => logWarn('读取更新下载状态失败:', formatErrorForLog(error)));
            }

            if (typeof window.electronAPI.onAppToast === 'function') {
                window.electronAPI.onAppToast((payload) => {
                    if (!payload || !payload.message) {
                        return;
                    }
                    this.showMessage(payload.message, payload.type || 'info');
                });
            }

            logInfo('IPC 事件监听器已设置');
        } catch (error) {
            logError('设置IPC失败:', error);
        }
    }

    async restoreStartupWorkspaceIfNeeded() {
        try {
            if (!window.electronAPI || typeof window.electronAPI.consumeStartupWorkspaceToOpen !== 'function') {
                return;
            }
            const folderPath = await window.electronAPI.consumeStartupWorkspaceToOpen();
            if (!folderPath || typeof folderPath !== 'string') {
                return;
            }
            logInfo('[启动] 渲染进程拉取自动恢复工作区:', folderPath);
            this.onFolderOpened(folderPath);
        } catch (error) {
            logWarn('启动时恢复工作区失败:', formatErrorForLog(error));
        }
    }

    async loadSettings() {
        try {
            if (window.electronAPI && window.electronAPI.getAllSettings) {
                const allSettings = await window.electronAPI.getAllSettings();
                if (allSettings) {
                    this.settings = allSettings;
                    localStorage.removeItem('oicpp-settings');
                } else {
                    logWarn('主进程返回空设置，使用默认设置');
                }
            } else {
                logWarn('electronAPI不可用，使用默认设置');
            }
            this.applySettings();
            
            if (this.compilerManager) {
                this.compilerManager.updateSettings({
                    compilerPath: this.settings.compilerPath || '',
                    compilerArgs: this.settings.compilerArgs || '-std=c++14 -O2 -static'
                });
            }
            
        } catch (error) {
            logError('加载设置失败:', error);
            this.applySettings();
        }
    }

    applySettings(settingsType: string | null = null, newSettings: Record<string, unknown> | null = null) {
        const previousCompilerPath = this.settings.compilerPath || '';
        if (newSettings) {
            this.settings = { ...this.settings, ...(newSettings || {}) };
        }
        
        if (window.monacoEditorManager && typeof window.monacoEditorManager.loadKeybindingsFromSettings === 'function') {
            try {
                window.monacoEditorManager.loadKeybindingsFromSettings(this.settings);
            } catch (err) {
                logWarn('应用快捷键设置失败，将使用默认快捷键', err);
            }
        }

        this.updateEditorSettings();
        
        this.applyTheme(this.settings.theme as string);
        this.applyGlassEffectSetting();
        this.applyBackgroundImageSetting();
        
        if (newSettings && (newSettings.fontSize !== undefined || newSettings.font !== undefined)) {
            this.forceRefreshEditor();
        }
        
        if (this.compilerManager && (newSettings?.compilerPath !== undefined || newSettings?.compilerArgs !== undefined || !settingsType)) {
            this.compilerManager.updateSettings({
                compilerPath: this.settings.compilerPath || '',
                compilerArgs: this.settings.compilerArgs || '-std=c++14 -O2 -static'
            });
        }     

        const currentCompilerPath = this.settings.compilerPath || '';
        if (newSettings && Object.prototype.hasOwnProperty.call(newSettings, 'compilerPath') && previousCompilerPath !== currentCompilerPath) {
            logInfo('[LSP] 编译器路径发生更改，正在重启LSP:', previousCompilerPath, '->', currentCompilerPath);
            try {
                const restartPromise = window.monacoEditorManager?.restartLspWithCompiler?.(currentCompilerPath) as { catch?: (onRejected: (err: unknown) => void) => void } | null;
                if (restartPromise && typeof restartPromise.catch === 'function') {
                    restartPromise.catch((err) => {
                        const e = err as { message?: string } | undefined;
                        logWarn('[LSP] 触发重启失败:', e?.message || err);
                    });
                }
            } catch (err) {
                const e = err as { message?: string } | undefined;
                logWarn('[LSP] 触发重启失败:', e?.message || err);
            }
        }

        if (!newSettings || newSettings.autoSave !== undefined || newSettings.autoSaveInterval !== undefined) {
            this.configureAutoSave();
        }

        this.updateMenuShortcutHints();

        // Apply language change to UI
        if (newSettings && newSettings.language && window.i18n) {
            if (typeof window.i18n._applyToDOM === 'function') {
                window.i18n._applyToDOM();
            }
        }

        if (this.terminalPanel && typeof this.terminalPanel.applyTerminalFontSettings === 'function') {
            this.terminalPanel.applyTerminalFontSettings();
        }
        if (this.terminalPanel && typeof this.terminalPanel.applyThemeSettings === 'function') {
            this.terminalPanel.applyThemeSettings();
        }
    }

    getDefaultKeybindings() {
        const compileAndRunShortcut = this.isMacPlatform() ? 'Ctrl+F11' : 'F11';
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
            compileAndRun: compileAndRunShortcut,
            toggleDebug: 'F5',
            debugContinue: 'F6',
            debugStepOver: 'F7',
            debugStepInto: 'F8',
            debugStepOut: 'Shift+F8',
            cloudCompile: 'F12',
            openTerminal: 'Ctrl+`',
            runAllSamples: this.isMacPlatform() ? 'Ctrl+Shift+F11' : 'Ctrl+F11'
        };
    }

    resolveShortcutLabel(keybindingKey: string): string {
        const defaults = this.getDefaultKeybindings();
        const fromSettings = this.settings?.keybindings?.[keybindingKey];
        if (typeof fromSettings === 'string' && fromSettings.trim()) {
            return fromSettings.trim();
        }
        return (defaults as Record<string, string>)[keybindingKey] || '';
    }

    updateMenuShortcutHints() {
        const mappings = [
            { action: 'cloud-compile', key: 'cloudCompile' },
            { action: 'open-terminal', key: 'openTerminal' },
            { action: 'format-code', key: 'formatCode' },
            { action: 'compile', key: 'compileCode' },
            { action: 'run', key: 'runCode' },
            { action: 'compile-run', key: 'compileAndRun' },
            { action: 'debug', key: 'toggleDebug' }
        ];

        mappings.forEach((item) => {
            const node = domQuery(`.menu-dropdown-item[data-action="${item.action}"] .menu-shortcut`);
            if (!node) {
                return;
            }
            node.textContent = this.resolveShortcutLabel(item.key);
        });
    }
    
    configureAutoSave() {
        if (!this.autoSaveController) {
            this.autoSaveController = {
                timerId: null,
                enabled: true,
                intervalMs: 60000,
                running: false
            };
        }

        const intervalCandidate = Number(this.settings.autoSaveInterval);
        const intervalMs = Number.isFinite(intervalCandidate) && intervalCandidate > 0 ? intervalCandidate : 60000;
        const enabled = this.settings.autoSave !== false;

        this.autoSaveController.intervalMs = Math.max(5000, intervalMs);
        this.autoSaveController.enabled = enabled;

        if (this.autoSaveController.timerId) {
            clearTimeout(this.autoSaveController.timerId);
            this.autoSaveController.timerId = null;
        }

        if (enabled) {
            this.scheduleAutoSave();
        }
    }

    scheduleAutoSave() {
        if (!this.autoSaveController?.enabled) {
            return;
        }

        if (this.autoSaveController.timerId) {
            clearTimeout(this.autoSaveController.timerId);
        }

        this.autoSaveController.timerId = setTimeout(() => this.handleAutoSaveTick(), this.autoSaveController.intervalMs);
    }

    async handleAutoSaveTick() {
        if (!this.autoSaveController?.enabled) {
            return;
        }

        if (this.autoSaveController.running) {
            this.scheduleAutoSave();
            return;
        }

        this.autoSaveController.running = true;
        try {
            const savedCount = await this.performAutoSave();
            if (savedCount > 0) {
                logInfo(`[自动保存] 已保存 ${savedCount} 个文件`);
            }
        } catch (error) {
            logError('[自动保存] 执行失败:', error);
        } finally {
            this.autoSaveController.running = false;
            this.scheduleAutoSave();
        }
    }

    async performAutoSave() {
        try {
            if (window.__oicppDiscardClose) {
                return 0;
            }
        } catch (_) { }
        if (!window.tabManager || typeof window.tabManager.autoSaveModifiedTabs !== 'function') {
            return 0;
        }
        try {
            const count = await window.tabManager.autoSaveModifiedTabs();
            return Number.isFinite(count) ? count : 0;
        } catch (error) {
            logError('[自动保存] TabManager 自动保存失败:', error);
            return 0;
        }
    }

    forceRefreshEditor() {
        try {
            if (window.monacoEditorManager) {
                const settings = {
                    fontSize: this.settings.fontSize,
                    font: this.settings.font,
                    theme: this.settings.theme
                };
                window.monacoEditorManager.updateAllEditorsSettings(settings);
            }
            
            if (window.tabManager && window.tabManager.updateAllEditorsSettings) {
                const settings = {
                    fontSize: this.settings.fontSize,
                    font: this.settings.font,
                    theme: this.settings.theme
                };
                window.tabManager.updateAllEditorsSettings(settings);
            }
        } catch (error) {
            logError('强制刷新编辑器失败:', error);
        }
    }

    applyTheme(theme: string) {
        const resolvedTheme = typeof theme === 'string' && theme.trim().length > 0 ? theme.trim() : 'dark';
        const body = document.body;
        if (!body) {
            return;
        }

        const root = document.documentElement;
        const titlebar = domQuery('.titlebar');
        const normalized = resolvedTheme.toLowerCase();
        const isLightTheme = normalized.includes('light');
        const tone = isLightTheme ? 'light' : 'dark';

        body.setAttribute('data-theme', resolvedTheme);
        body.setAttribute('data-editor-theme', tone);
        body.style.setProperty('color-scheme', tone);
        root?.setAttribute('data-theme', resolvedTheme);
        root?.setAttribute('data-editor-theme', tone);

        const classNames = ['theme-light', 'theme-dark', 'light-theme', 'dark-theme'];
        body.classList.remove(...classNames);
        root?.classList.remove(...classNames);
        const bodyClass = isLightTheme ? 'theme-light' : 'theme-dark';
        const compatClass = isLightTheme ? 'light-theme' : 'dark-theme';
        body.classList.add(bodyClass, compatClass);
        root?.classList.add(bodyClass, compatClass);

        if (titlebar) {
            titlebar.setAttribute('data-theme', resolvedTheme);
        }

        const event = new CustomEvent('theme-changed', {
            detail: { theme: resolvedTheme, tone }
        });
        document.dispatchEvent(event);
    }
    
    applyThemeSettings() {
        this.applyTheme(this.settings.theme as string);
        this.applyGlassEffectSetting();
    }

    applyGlassEffectSetting() {
        const enabled = this.settings?.glassEffectEnabled === true;
        const body = document.body;
        const root = document.documentElement;
        if (!body) {
            return;
        }
        body.classList.toggle('glass-effect-enabled', enabled);
        root?.classList.toggle('glass-effect-enabled', enabled);
        body.setAttribute('data-glass-effect', enabled ? 'true' : 'false');
        root?.setAttribute('data-glass-effect', enabled ? 'true' : 'false');
    }

    applyBackgroundImageSetting() {
        const body = document.body;
        if (!body) {
            return;
        }

        const rawBackgroundImage = typeof this.settings?.backgroundImage === 'string'
            ? this.settings.backgroundImage.trim()
            : '';

        const styleElementId = 'custom-bg-style';

        if (!rawBackgroundImage) {
            body.style.backgroundImage = '';
            body.classList.remove('has-custom-bg');
            const styleEl = document.getElementById(styleElementId);
            if (styleEl) {
                styleEl.remove();
            }
            return;
        }

        let bgPath = rawBackgroundImage.replace(/\\/g, '/');
        if (!bgPath.startsWith('http') && !bgPath.startsWith('file://')) {
            if (bgPath.startsWith('/')) {
                bgPath = 'file://' + bgPath;
            } else {
                bgPath = 'file:///' + bgPath;
            }
        }

        body.style.backgroundImage = `url('${bgPath}')`;
        body.style.backgroundSize = 'cover';
        body.style.backgroundRepeat = 'no-repeat';
        body.style.backgroundPosition = 'center';
        body.classList.add('has-custom-bg');

        let styleEl = document.getElementById(styleElementId);
        if (!styleEl) {
            styleEl = document.createElement('style');
            styleEl.id = styleElementId;
            document.head.appendChild(styleEl);
        }
        styleEl.textContent = `
            body.has-custom-bg .main-container,
            body.has-custom-bg .editor-container,
            body.has-custom-bg .monaco-editor-container,
            body.has-custom-bg .editor-group,
            body.has-custom-bg .editor-area,
            body.has-custom-bg .monaco-editor,
            body.has-custom-bg .monaco-editor-background,
            body.has-custom-bg .monaco-editor .margin {
                background-color: transparent !important;
            }

            body.has-custom-bg .main-container {
                background-color: transparent !important;
            }
            body.has-custom-bg[data-editor-theme="light"] .main-container {
                background-color: transparent !important;
            }

            body.has-custom-bg .editor-container {
                background-color: rgba(30, 30, 30, 0.62) !important;
            }
            body.has-custom-bg[data-editor-theme="light"] .editor-container {
                background-color: rgba(255, 255, 255, 0.78) !important;
            }

            body.has-custom-bg.glass-effect-enabled .editor-container {
                background-color: var(--glass-surface, rgba(16, 19, 27, 0.42)) !important;
            }
            body.has-custom-bg.glass-effect-enabled[data-editor-theme="light"] .editor-container {
                background-color: rgba(255, 255, 255, 0.56) !important;
            }

            body.has-custom-bg .sidebar {
                background-color: rgba(37, 37, 38, 0.4) !important;
            }
            body.has-custom-bg[data-editor-theme="light"] .sidebar {
                background-color: rgba(243, 243, 243, 0.4) !important;
            }

            body.has-custom-bg .sidebar-icons,
            body.has-custom-bg .sidebar-panel,
            body.has-custom-bg .panel-content,
            body.has-custom-bg .panel-header,
            body.has-custom-bg .file-tree,
            body.has-custom-bg .sidebar-resizer {
                background-color: transparent !important;
                background: transparent !important;
            }

            body.has-custom-bg .samples-content,
            body.has-custom-bg .compare-content,
            body.has-custom-bg .debug-content {
                background-color: transparent !important;
                background: transparent !important;
            }

            body.has-custom-bg .debug-sidebar,
            body.has-custom-bg .debug-header,
            body.has-custom-bg .debug-toolbar,
            body.has-custom-bg .debug-section,
            body.has-custom-bg .debug-section h4,
            body.has-custom-bg .debug-mini-wrap,
            body.has-custom-bg .variables-panel,
            body.has-custom-bg .variable-item:hover {
                background-color: transparent !important;
                background: transparent !important;
            }

            body.has-custom-bg .markdown-preview-container,
            body.has-custom-bg .markdown-body {
                background-color: transparent !important;
                background: transparent !important;
            }

            body.has-custom-bg .titlebar {
                background-color: rgba(50, 50, 51, 0.8) !important;
            }
            body.has-custom-bg[data-editor-theme="light"] .titlebar {
                background-color: rgba(243, 243, 243, 0.8) !important;
            }
        `;
    }
    
    notifyThemeChange(theme: string) {
        logInfo('通知主题变更:', theme);
    }

    forceUIRerender() {
        const forceReflow = () => {
            document.body.style.display = 'none';
            void document.body.offsetHeight;
            document.body.style.display = '';

            document.body.style.animation = 'none';
            void document.body.offsetHeight;
            document.body.style.animation = '';
            window.dispatchEvent(new Event('resize'));
        };

        forceReflow();
        setTimeout(forceReflow, 100);
        setTimeout(forceReflow, 500);
        const componentsToUpdate = [
            '.welcome-container',
            '.welcome-page',
            '.welcome-recent-item',
            '.sidebar',
            '.file-item',
            '.folder-item'
        ];

        componentsToUpdate.forEach(selector => {
            const elements = document.querySelectorAll(selector);
            elements.forEach(element => {
                const el = element as DomLike;
                el.style.display = 'none';
                void element.offsetHeight;
                el.style.display = '';
            });
        });
    }
    updateEditorSettings() {
        const editorSettings = {
            font: this.settings.font || 'Consolas',
            fontSize: this.settings.fontSize || 14,
            theme: this.settings.theme || 'dark',
            syntaxCheckEnabled: this.settings.syntaxCheckEnabled !== false,
            syntaxColorsByTheme: this.settings.syntaxColorsByTheme,
            syntaxFontStyles: this.settings.syntaxFontStyles,
            syntaxColors: this.settings.syntaxColors,
            enableAutoCompletion: this.settings.enableAutoCompletion !== false,
            tabSize: this.settings.tabSize || 4,
            formatterIndentStyle: this.settings.formatterIndentStyle || 'editor',
            clangFormatStyle: this.settings.clangFormatStyle || null,
            clangFormatRaw: this.settings.clangFormatRaw || '',
            wordWrap: this.settings.wordWrap || false,
            foldingEnabled: this.settings.foldingEnabled !== false,
            stickyScrollEnabled: this.settings.stickyScrollEnabled !== false
        };
        
        if (window.monacoEditorManager && typeof window.monacoEditorManager.updateAllEditorsSettings === 'function') {
            try {
                window.monacoEditorManager.updateAllEditorsSettings(editorSettings);
            } catch (error) {
                logError('通过 Monaco编辑器管理器 更新所有编辑器设置失败:', error);
            }
        }
        if (window.tabManager && typeof window.tabManager.updateAllEditorsSettings === 'function') {
            try {
                window.tabManager.updateAllEditorsSettings(editorSettings);
            } catch (error) {
                logError('通过 tabManager 更新所有编辑器设置失败:', error);
            }
        }
        this.updateEditorCSSVariables(editorSettings);
    }
    
    updateEditorCSSVariables(settings: Record<string, unknown>) {
        const root = document.documentElement;
        
        if (settings.font) {
            root.style.setProperty('--editor-font-family', settings.font as string);
        }
        if (settings.fontSize) {
            root.style.setProperty('--editor-font-size', (settings.fontSize as string) + 'px');
        }
    }

    loadDefaultFiles() {
        logInfo('跳过默认文件创建，显示欢迎页面');
    }

    handleResize() {
        if (this.editorManager && this.editorManager.currentEditor) {
            (this.editorManager.currentEditor.focus as () => void)();
        }
    }

    clearPendingCtrlKFolder() {
        if (this._pendingCtrlKFolderTimer !== null) {
            clearTimeout(this._pendingCtrlKFolderTimer);
            this._pendingCtrlKFolderTimer = null;
        }
        this._ctrlKChordPending = false;
    }

    scheduleCtrlKFolderOpen() {
        this.clearPendingCtrlKFolder();
        this._ctrlKChordPending = true;
        this._pendingCtrlKFolderTimer = setTimeout(() => {
            this._pendingCtrlKFolderTimer = null;
            this._ctrlKChordPending = false;
            this.openFolder();
        }, 600);
    }

    handleKeyDown(e: KeyboardEvent) {
        const key = (e.key || '').toLowerCase();
        if (this._ctrlKChordPending && !((e.ctrlKey || e.metaKey) && !e.altKey && key === 'k')) {
            this.clearPendingCtrlKFolder();
        }
        const activeElement = document.activeElement;
        const isInTerminal = !!(
            e.target?.closest?.('#integrated-terminal-panel') ||
            e.target?.closest?.('.xterm') ||
            activeElement?.closest?.('#integrated-terminal-panel') ||
            activeElement?.closest?.('.xterm')
        );
        const isInEditor = (e.target as HTMLElement).closest('.monaco-editor') ||
                          (e.target as HTMLElement).closest('.monaco-editor-container') ||
                          (e.target as HTMLElement).classList.contains('monaco-editor') ||
                          (e.target as HTMLElement).classList.contains('monaco-editor-container');
        const matches = (action: string) => {
            return this.editorManager && typeof this.editorManager.doesEventMatchShortcut === 'function'
                ? this.editorManager.doesEventMatchShortcut(e, action)
                : false;
        };
        const isInputLike = this.editorManager && typeof this.editorManager.isInputLikeTarget === 'function'
            ? this.editorManager.isInputLikeTarget(e.target)
            : false;
        const handle = (fn: () => void) => {
            e.preventDefault();
            e.stopPropagation();
            fn();
        };

        if (isInTerminal) {
            // Keep terminal-native key handling (history, completion, readline shortcuts).
            return;
        }

        if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && key === 'i') {
            e.preventDefault();
            this.openBuiltinBrowser();
            return;
        }

        if (isInEditor) {
            if ((e.ctrlKey || e.metaKey) && !e.altKey) {
                if (e.shiftKey && key === 's') {
                    e.preventDefault();
                    this.saveFileAs();
                    return;
                }
                if (e.shiftKey && key === 'n') {
                    e.preventDefault();
                    this.createNewTempFile();
                    return;
                }
                if (!e.shiftKey && key === 'k') {
                    // Ctrl+K 先交给 Monaco 识别组合键；没有后续按键时再打开文件夹。
                    this.scheduleCtrlKFolderOpen();
                    return;
                }
                switch (key) {
                    case 'n':
                        e.preventDefault();
                        this.createNewCppFile();
                        return;
                    case 's':
                        e.preventDefault();
                        this.saveCurrentFile();
                        return;
                }
            }

            if (matches('toggleDebug')) return handle(() => { this.isDebugging ? this.handleDebugContinue() : this.startDebug(); });
            if (matches('debugContinue') && this.isDebugging) return handle(() => this.handleDebugContinue());
            if (matches('debugStepOver') && this.isDebugging) return handle(() => this.handleDebugStepOver());
            if (matches('debugStepInto') && this.isDebugging) return handle(() => this.handleDebugStepInto());
            if (matches('debugStepOut') && this.isDebugging) return handle(() => this.handleDebugStepOut());
            if (matches('compileAndRun') && !this.isDebugging) return handle(() => this.compileAndRun());
            if (matches('runCode') && !this.isDebugging) return handle(() => this.runCode());
            if (matches('compileCode')) return handle(() => this.compileCode());
            if (matches('runAllSamples')) return handle(() => this.runAllSamples());
            if (matches('cloudCompile') && this.compilerManager && typeof this.compilerManager.cloudCompileCurrentFile === 'function') {
                const cm = this.compilerManager;
                return handle(() => cm.cloudCompileCurrentFile());
            }
            if (matches('openTerminal')) return handle(() => this.openIntegratedTerminal());

            if (e.shiftKey && e.altKey && e.key === 'F') {
                e.preventDefault();
                this.formatCode();
                return;
            }
            return;
        }
        
        if (e.ctrlKey && key === 'z') {
            const target = e.target;
            const currentEditor = this.editorManager ? this.editorManager.currentEditor : null;
            const targetInfo = {
                tagName: target?.tagName || null,
                id: target?.id || null,
                className: typeof target?.className === 'string' ? target.className : null,
                role: typeof target?.getAttribute === 'function' ? ((target as HTMLElement).getAttribute('role') || null) : null,
                isContentEditable: !!target?.isContentEditable
            };
            const currentEditorInfo = {
                exists: !!currentEditor,
                hasGetValue: typeof currentEditor?.getValue === 'function',
                hasGetFilePath: typeof currentEditor?.getFilePath === 'function',
                filePath: typeof currentEditor?.getFilePath === 'function' ? (currentEditor.getFilePath() || null) : null
            };
            logInfo(`全局Ctrl+Z事件被检测到，目标元素:`, targetInfo);
            logInfo(`当前活跃编辑器:`, currentEditorInfo);
            logInfo(`当前标签页ID:`, (this.editorManager as { currentTabId?: string | null })?.currentTabId || '无');
        }
        
        if ((e.ctrlKey || e.metaKey) && !e.altKey) {
            if (e.shiftKey && key === 's') {
                e.preventDefault();
                this.saveFileAs();
                return;
            }
            if (e.shiftKey && key === 'n') {
                e.preventDefault();
                this.createNewTempFile();
                return;
            }
            switch (key) {
                case 'n':
                    e.preventDefault();
                    this.createNewCppFile();
                    break;
                case 's':
                    e.preventDefault();
                    this.saveCurrentFile();
                    break;
                case 'k':
                    e.preventDefault();
                    this.openFolder();
                    break;
            }
        }

        if (!isInputLike) {
            if (matches('toggleDebug')) return handle(() => { this.isDebugging ? this.handleDebugContinue() : this.startDebug(); });
            if (matches('debugContinue') && this.isDebugging) return handle(() => this.handleDebugContinue());
            if (matches('debugStepOver') && this.isDebugging) return handle(() => this.handleDebugStepOver());
            if (matches('debugStepInto') && this.isDebugging) return handle(() => this.handleDebugStepInto());
            if (matches('debugStepOut') && this.isDebugging) return handle(() => this.handleDebugStepOut());
            if (matches('compileAndRun') && !this.isDebugging) return handle(() => this.compileAndRun());
            if (matches('runCode') && !this.isDebugging) return handle(() => this.runCode());
            if (matches('compileCode')) return handle(() => this.compileCode());
            if (matches('runAllSamples')) return handle(() => this.runAllSamples());
            if (matches('cloudCompile') && this.compilerManager && typeof this.compilerManager.cloudCompileCurrentFile === 'function') {
                const cm = this.compilerManager;
                return handle(() => cm.cloudCompileCurrentFile());
            }
            if (matches('openTerminal')) return handle(() => this.openIntegratedTerminal());
        }
    }

    async handleFileDrop(e: DragEvent) {
        const types = Array.from(e?.dataTransfer?.types || []);
        const isTabDrag = types.includes('application/oicpp-tab') || Boolean(window.tabManager?.tabDragInProgress);
        if (isTabDrag) {
            return;
        }

        const files = Array.from(e?.dataTransfer?.files || []);
        if (!files.length) {
            return;
        }

        for (const file of files) {
            const droppedFile = file as { name?: string; path?: string };
            try {
                await this.openDroppedFile(droppedFile);
            } catch (error) {
                logError('打开拖拽文件失败:', error);
                if (window.dialogManager?.showError) {
                    const displayName = droppedFile?.name || '未知文件';
                    window.dialogManager.showError(`无法打开 ${displayName}\n${formatErrorForLog(error)}`);
                }
            }
        }
    }

    async openDroppedFile(file: { name?: string; path?: string; text?: () => Promise<string> } | null, options: Record<string, unknown> = {}) {
        if (!file && !options?.filePath) {
            return;
        }


        let fileName: string | null = null;
        const overrideName = typeof options?.fileName === 'string' && options.fileName.trim()
            ? options.fileName.trim()
            : null;

        if (overrideName) {
            fileName = overrideName;
        } else if (file?.name) {
            fileName = file.name;
        } else if (typeof options?.filePath === 'string' && options.filePath.trim()) {
            const pathParts = options.filePath.trim().split(/[\\\/]/);
            fileName = pathParts.pop() || 'untitled';
        } else {
            fileName = 'untitled';
        }

        const extension = (fileName.split('.').pop() || '').toLowerCase();
        const isPdf = extension === 'pdf';
        const isTextCandidate = this.isSupportedTextFileExtension(extension);

        if (!isPdf && !isTextCandidate) {
            logWarn('拖入的文件类型暂不支持直接打开:', fileName);
            return;
        }

        const base64Override = typeof options?.base64Data === 'string' && options.base64Data.trim()
            ? options.base64Data.trim()
            : null;

        const tabManager = window.tabManager;
        const preferredGroupId = (options?.groupId as string | undefined) || null;
        const activeGroupId = preferredGroupId || tabManager?.activeGroupId || tabManager?.groupOrder?.[0] || 'group-1';

        const overrideRawPath = typeof options?.filePath === 'string' && options.filePath.trim()
            ? options.filePath.trim()
            : null;
        const normalizedOverridePath = overrideRawPath ? this.normalizeFilePathCandidate(overrideRawPath) : null;
        const fileRawPath = typeof file?.path === 'string' && file.path.trim() ? file.path.trim() : null;
        const normalizedFilePath = fileRawPath ? this.normalizeFilePathCandidate(fileRawPath) : null;

        const candidatePathSet = new Set<string>();
        if (normalizedOverridePath) {
            candidatePathSet.add(normalizedOverridePath);
        }
        if (normalizedFilePath) {
            candidatePathSet.add(normalizedFilePath);
        }
        const candidatePaths = Array.from(candidatePathSet);

        let normalizedPath: string | null = null;
        for (const candidate of candidatePaths) {
            if (await this.checkFileExistsSafe(candidate)) {
                normalizedPath = candidate;
                break;
            }
        }
        const fallbackPaths = candidatePaths;

        if (tabManager) {
            if (isPdf) {
                const resolution = await this.ensurePdfFilePath(file, fileName, normalizedPath, base64Override);
                let pdfPath = resolution?.filePath || null;
                let base64Data = resolution?.base64Data || null;
                let isTempFile = Boolean(resolution?.isTempFile);

                if (!pdfPath && !base64Data && base64Override) {
                    base64Data = base64Override;
                }

                if (!pdfPath && !base64Data && fallbackPaths.length > 0 && window.electronAPI?.readFileBuffer) {
                    for (const candidate of fallbackPaths) {
                        const candidatePath = typeof candidate === 'string' ? candidate : String(candidate || '');
                        if (!candidatePath) {
                            continue;
                        }
                        try {
                            const fetched = await window.electronAPI.readFileBuffer(candidatePath);
                            const trimmed = typeof fetched === 'string' ? fetched.trim() : '';
                            if (trimmed) {
                                base64Data = trimmed;
                                const persisted = await this.tryPersistPdfToTemp(fileName, base64Data);
                                if (persisted?.filePath) {
                                    pdfPath = persisted.filePath;
                                    isTempFile = Boolean(persisted.isTempFile);
                                    base64Data = null;
                                }
                                break;
                            }
                        } catch (error) {
                            logWarn('通过主进程读取 PDF 数据失败:', error);
                        }
                    }
                }

                if (!pdfPath && base64Data) {
                    const persisted = await this.tryPersistPdfToTemp(fileName, base64Data);
                    if (persisted?.filePath) {
                        pdfPath = persisted.filePath;
                        isTempFile = Boolean(persisted.isTempFile);
                        base64Data = null;
                    }
                }

                if (!pdfPath && !base64Data) {
                    throw new Error('无法获取 PDF 文件数据');
                }

                await tabManager.openFile(String(fileName || ''), '', false, {
                    filePath: pdfPath,
                    groupId: activeGroupId,
                    viewType: 'pdf',
                    isTempFile,
                    pdfBase64: base64Data || null
                });
                logInfo('已打开拖拽的 PDF 文件:', fileName);
                return;
            }

            let content: string | null = null;
            if (normalizedPath && window.electronAPI?.readFileContent) {
                try {
                    content = await window.electronAPI.readFileContent(normalizedPath);
                } catch (error) {
                    logWarn('通过文件路径读取拖拽内容失败，准备使用浏览器接口:', error);
                    content = null;
                }
            }

            if (typeof content !== 'string' && file && typeof file.text === 'function') {
                content = await file.text();
            }

            await tabManager.openFile(fileName, content ?? '', false, {
                filePath: normalizedPath || null as string | null,
                groupId: activeGroupId
            });
            logInfo('已打开拖拽的文件:', fileName);
            return;
        }

        if (file && typeof file.text === 'function') {
            const fallbackContent = await file.text();
            if (this.editorManager) {
                this.editorManager.openFile(fileName, fallbackContent ?? '');
                logInfo('通过备用方案打开拖拽的文件:', fileName);
            }
        } else if (normalizedPath && this.editorManager && window.electronAPI?.readFileContent) {
            const fallbackContent = await window.electronAPI.readFileContent(normalizedPath);
            this.editorManager.openFile(fileName, fallbackContent ?? '');
            logInfo('通过备用方案打开拖拽的文件:', fileName);
        } else if (this.editorManager) {
            this.editorManager.openFile(fileName, '');
            logInfo('通过备用方案打开拖拽的文件:', fileName);
        }
    }

    isSupportedTextFileExtension(ext: unknown): boolean {
        if (!ext || !this.supportedDropTextExtensions) {
            return false;
        }
        return this.supportedDropTextExtensions.has(ext as string);
    }

    async checkFileExistsSafe(filePath: string): Promise<boolean> {
        if (!filePath || !window.electronAPI?.checkFileExists) {
            return false;
        }
        try {
            const safePath = this.normalizeFilePathCandidate(filePath);
            if (!safePath) {
                return false;
            }
            return await window.electronAPI.checkFileExists(safePath);
        } catch (error) {
            logWarn('检查文件存在性失败:', error);
            return false;
        }
    }

    async ensurePdfFilePath(file: unknown, fileName: string, existingPath: string | null, base64Override: string | null = null) {
        if (existingPath) {
            const sanitized = this.normalizeFilePathCandidate(existingPath);
            return { filePath: sanitized || existingPath, isTempFile: false, base64Data: null };
        }

        let inlineBase64 = typeof base64Override === 'string' && base64Override.trim()
            ? base64Override.trim()
            : null;

        if (inlineBase64) {
            const persisted = await this.tryPersistPdfToTemp(fileName, inlineBase64);
            if (persisted?.filePath) {
                return { filePath: persisted.filePath, isTempFile: Boolean(persisted.isTempFile), base64Data: null };
            }
        }

        if (!inlineBase64 && file) {
            try {
                inlineBase64 = await this.readFileAsBase64(file);
                if (inlineBase64) {
                    const persisted = await this.tryPersistPdfToTemp(fileName, inlineBase64);
                    if (persisted?.filePath) {
                        return { filePath: persisted.filePath, isTempFile: Boolean(persisted.isTempFile), base64Data: null };
                    }
                }
            } catch (error) {
                logWarn('获取拖拽 PDF 数据失败:', error);
            }
        }

        if (inlineBase64) {
            return { filePath: null, isTempFile: false, base64Data: inlineBase64 };
        }

        return { filePath: existingPath || null, isTempFile: false, base64Data: null };
    }

    async tryPersistPdfToTemp(fileName: string, base64Data: string) {
        if (!window.electronAPI?.saveBinaryTempFile) {
            return null;
        }
        const sanitizedData = typeof base64Data === 'string' ? base64Data.trim() : '';
        if (!sanitizedData) {
            return null;
        }
        try {
            const tempPath = await window.electronAPI.saveBinaryTempFile(fileName, sanitizedData);
            if (tempPath) {
                const normalizedTemp = this.normalizeFilePathCandidate(tempPath);
                return { filePath: normalizedTemp || tempPath, isTempFile: true };
            }
        } catch (error) {
            logWarn('保存 PDF 临时文件失败，准备回退到内联数据:', error);
        }
        return null;
    }

    arrayBufferToBase64(arrayBuffer: ArrayBuffer | Buffer): string {
        try {
            if (!arrayBuffer) {
                return '';
            }
            if (typeof window.Buffer !== 'undefined') {
                return window.Buffer.from(arrayBuffer as unknown as Uint8Array).toString('base64');
            }
            const bytes = new Uint8Array(arrayBuffer);
            let binary = '';
            for (let i = 0; i < bytes.length; i += 1) {
                binary += String.fromCharCode(bytes[i]);
            }
            return btoa(binary);
        } catch (error) {
            logWarn('二进制数据转换 Base64 失败:', error);
            return '';
        }
    }

    isWindowsPlatform() {
        if (this._isWindowsPlatform !== undefined) {
            return this._isWindowsPlatform;
        }
        try {
            const platform = (window.process?.platform || navigator?.platform || '').toLowerCase();
            this._isWindowsPlatform = platform.includes('win');
        } catch (_) {
            this._isWindowsPlatform = false;
        }
        return this._isWindowsPlatform;
    }

    isMacPlatform() {
        if (this._isMacPlatform !== undefined) {
            return this._isMacPlatform;
        }
        try {
            const platform = (window.process?.platform || navigator?.platform || '').toLowerCase();
            this._isMacPlatform = platform.includes('darwin') || platform.includes('mac');
        } catch (_) {
            this._isMacPlatform = false;
        }
        return this._isMacPlatform;
    }

    normalizeFilePathCandidate(candidate: unknown) {
        if (candidate == null) {
            return '';
        }
        let normalized = typeof candidate === 'string' ? candidate : String(candidate);
        normalized = normalized.trim();
        if (!normalized) {
            return '';
        }

        if ((normalized.startsWith('"') && normalized.endsWith('"')) || (normalized.startsWith('\'') && normalized.endsWith('\''))) {
            normalized = normalized.slice(1, -1);
        }

        if (/^file:\/\//i.test(normalized)) {
            try {
                const fileUrl = new URL(normalized);
                if (fileUrl.protocol.toLowerCase() === 'file:') {
                    const isWindows = this.isWindowsPlatform();
                    const host = fileUrl.hostname || '';
                    let pathname = decodeURIComponent(fileUrl.pathname || '');
                    if (host) {
                        if (isWindows) {
                            pathname = `\\\\${host}${pathname.replace(/\//g, '\\')}`;
                        } else {
                            pathname = `//${host}${pathname}`;
                        }
                    } else if (isWindows && pathname.startsWith('/')) {
                        pathname = pathname.slice(1);
                    }
                    normalized = pathname || '';
                }
            } catch (error) {
                logWarn('解析 file:// 路径失败，使用原始值', error);
            }
        }

        normalized = normalized.replace(/\u0000/g, '');
        return normalized;
    }

    async readFileAsArrayBuffer(file: File) {
        if (!file) {
            return null;
        }
        if (typeof file.arrayBuffer === 'function') {
            try {
                return await file.arrayBuffer();
            } catch (error) {
                logWarn('file.arrayBuffer 读取失败，尝试使用 FileReader', error);
            }
        }

        if (typeof FileReader !== 'undefined') {
            try {
                return await new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result);
                    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
                    reader.readAsArrayBuffer(file);
                });
            } catch (error) {
                logWarn('FileReader 读取拖拽文件失败', error);
            }
        }

        return null;
    }

    async readFileAsBase64(file: { arrayBuffer?: () => Promise<ArrayBufferLike> } | { text?: () => Promise<string> } | null): Promise<string> {
        if (!file) {
            return '';
        }
        try {
            if ('arrayBuffer' in file && typeof file.arrayBuffer === 'function' && typeof window.Buffer !== 'undefined') {
                const buffer = await file.arrayBuffer();
                return window.Buffer.from(buffer).toString('base64');
            }
        } catch (error) {
            logWarn('通过 arrayBuffer 转 Base64 失败，尝试使用 FileReader:', error);
        }

        if (typeof FileReader !== 'undefined') {
            try {
                return await new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => {
                        const result = reader.result;
                        if (typeof result === 'string') {
                            const commaIndex = result.indexOf(',');
                            resolve(commaIndex >= 0 ? result.slice(commaIndex + 1) : result);
                        } else {
                            resolve('');
                        }
                    };
                    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
                    reader.readAsDataURL(file as Blob);
                });
            } catch (error) {
                logWarn('通过 readAsDataURL 读取拖拽文件失败:', error);
            }
        }

        const buffer = await this.readFileAsArrayBuffer(file as File);
        return this.arrayBufferToBase64(buffer as ArrayBuffer);
    }

    showContextMenu(e: MouseEvent) {
        logInfo('显示右键菜单');
    }

    async createNewCppFile() {
        logInfo('创建新的C++文件');
        const fileExplorer = window.sidebarManager?.panels?.files as unknown as { hasWorkspace: boolean; createNewFile?: () => void } | null;
        if (!fileExplorer || !fileExplorer.hasWorkspace) {
            logWarn('没有打开的工作区，无法创建新文件');
            if (window.dialogManager) {
                window.dialogManager.showError('请先打开一个工作区文件夹');
            }
            return;
        }
        
        if (fileExplorer.createNewFile) {
            await fileExplorer.createNewFile();
        } else {
            logError('文件管理器不可用，无法创建新文件');
            if (window.dialogManager) {
                window.dialogManager.showError('文件管理器不可用，无法创建新文件');
            }
        }
    }

    generateTempCppFileName() {
        const now = new Date();
        const pad = (n: number) => String(n).padStart(2, '0');
        const datePart = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
        const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        return `temp_${datePart}_${timePart}_${Date.now().toString().slice(-4)}.cpp`;
    }

    async createNewTempFile() {
        if (!window.electronAPI?.saveTempFile) {
            this.showMessage(this.t('message.tempFileUnavailable', null, 'Temporary files are unavailable'), 'error');
            return;
        }

        try {
            let content = '';
            if (window.electronAPI?.getAllSettings) {
                const allSettings = await window.electronAPI.getAllSettings();
                if (allSettings?.cppTemplate && typeof allSettings.cppTemplate === 'string') {
                    content = allSettings.cppTemplate.endsWith('\n')
                        ? allSettings.cppTemplate
                        : `${allSettings.cppTemplate}\n`;
                }
            }

            const fileName = this.generateTempCppFileName();
            const tempPath = await window.electronAPI.saveTempFile(fileName, content);
            if (!tempPath || typeof tempPath !== 'string') {
                throw new Error('主进程未返回临时文件路径');
            }

            if (window.tabManager && typeof window.tabManager.openFile === 'function') {
                await window.tabManager.openFile(fileName, content, false, {
                    filePath: tempPath,
                    isTempFile: true
                });
            } else if (this.editorManager && typeof this.editorManager.openFile === 'function') {
                this.editorManager.openFile(fileName, content);
            }

            this.showMessage(this.t('message.tempFileCreated', null, 'Temporary file created. It will be deleted when the IDE exits.'), 'success');
        } catch (error) {
            logError('新建临时文件失败:', error);
            this.showMessage(this.t('message.tempFileCreateFailed', { error: formatErrorForLog(error) }, `Failed to create temporary file: ${formatErrorForLog(error)}`), 'error');
        }
    }

    openFile(filePath?: string, content?: string) {
        if (typeof filePath === 'string' && typeof content === 'string') {
            try { logInfo('[渲染进程] 直接打开指定文件内容（不弹窗）:', { filePath, contentBytes: content.length }); } catch (_) {}
            const fileName = (filePath.split(/[\\\/]/).pop()) || filePath;
            if (window.tabManager) {
                window.tabManager.openFile(fileName, content, false, { filePath });
            } else if (this.editorManager) {
                this.editorManager.openFile(filePath, content);
            } else {
                logWarn('没有可用的编辑器管理器，无法打开文件');
            }
            return;
        }

        if (window.electronAPI) {
            window.electronAPI.openFile();
        } else {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = '.cpp,.c,.h,.hpp,.cc,.cxx,.txt,.in,.out,.ans,.py';
            input.onchange = (e) => {
                const target = e.target as HTMLInputElement | null;
                const file = target?.files?.[0];
                if (file) {
                    const reader = new FileReader();
                    reader.onload = (event) => {
                        const result = (event.target as FileReader | null)?.result;
                        if (this.editorManager && typeof result === 'string') {
                            this.editorManager.openFile(file.name, result);
                        }
                    };
                    reader.readAsText(file);
                }
            };
            input.click();
        }
    }

    async openFolder(): Promise<void> {
    const isLinux = (window.process && window.process.platform === 'linux');
    if (isLinux && window.folderPicker) {
            (window.folderPicker as { show: (opts: { startPath: string }) => Promise<string | null> }).show({ startPath: this.settings.lastOpen || '/' }).then(sel => {
                if (sel) {
                    if (window.electronAPI) {
            window.electronAPI.openRecentFile ? window.electronAPI.openRecentFile(sel) : this.onFolderOpened(sel);
                    } else {
                        this.onFolderOpened(sel);
                    }
                }
            });
            return;
        }
        if (window.electronAPI) return window.electronAPI.openFolder();
        alert('打开文件夹功能需要在 Electron 环境中运行');
    }

    setWorkspace(path: string | null) {
        logInfo('设置工作区:', path);
        if (window.sidebarManager) {
            const fileExplorer = window.sidebarManager.getPanelManager('files') as { setWorkspace?: (path: string) => void; clearWorkspace?: () => void } | null;
            if (fileExplorer?.setWorkspace) {
                fileExplorer.setWorkspace(path as string);
            }
        }
        // 工作区根目录变化后重新计算标签页路径
        if (window.tabManager && typeof window.tabManager.refreshTabLabels === 'function') {
            try { window.tabManager.refreshTabLabels(); } catch (err) { logWarn('刷新标签页路径失败:', err); }
        }
    }

    clearWorkspace() {
        logInfo('清除工作区');
        if (window.sidebarManager) {
            const fileExplorer = window.sidebarManager.getPanelManager('files') as { setWorkspace?: (path: string) => void; clearWorkspace?: () => void } | null;
            if (fileExplorer?.clearWorkspace) {
                fileExplorer.clearWorkspace();
            }
        }
        if (window.tabManager && typeof window.tabManager.refreshTabLabels === 'function') {
            try { window.tabManager.refreshTabLabels(); } catch (err) { logWarn('刷新标签页路径失败:', err); }
        }
    }

    getActiveFilePath() {
        try {
            const editor = this.editorManager?.currentEditor;
            if (!editor) return null;
            return editor.getFilePath ? editor.getFilePath() : editor.filePath || null;
        } catch (_) {
            return null;
        }
    }

    isCloudFilePath(filePath: unknown): boolean {
        if (typeof filePath !== 'string') return false;
        return /^cloud:/i.test(filePath);
    }

    ensureLocalFileForFeature(featureLabel = '该功能') {
        const filePath = this.getActiveFilePath();
        if (this.isCloudFilePath(filePath)) {
            this.showMessage(this.t('message.cloudFileLocalOnly', { feature: featureLabel }, `Cloud files support only basic editing and manual saving. Download the file locally before using ${featureLabel}.`), 'warning');
            return false;
        }
        return true;
    }

    async openIntegratedTerminal(options: Record<string, unknown> = {}) {
        if (!this.terminalPanel) {
            this.showMessage(this.t('message.terminalUninitialized', null, 'The integrated terminal is not initialized'), 'error');
            return;
        }
        return await this.terminalPanel.open({
            createIfNone: true,
            forceCreate: !!options.forceCreate
        });
    }

    async openIntegratedTerminalAndRunExecutable(executablePath: string, options: Record<string, unknown> = {}) {
        if (!this.terminalPanel) {
            throw new Error('内置终端组件未初始化');
        }
        return this.terminalPanel.runExecutableInNewTerminal(executablePath, options);
    }

    bindDebugTerminalBridge(terminalId: string, { echo = true }: { echo?: boolean } = {}) {
        if (!this.terminalPanel || !terminalId || typeof require === 'undefined') {
            return false;
        }

        try {
            const { ipcRenderer } = require('electron');
            const ok = this.terminalPanel.setInputBridge(terminalId, (data) => {
                ipcRenderer.send('debug-send-input', data);
            }, { echo });
            if (!ok) {
                return false;
            }

            this.terminalPanel.setRemoteOutputMuted(terminalId, true);
            this._debugTerminalId = terminalId;
            this._debugTerminalBridgeEnabled = true;
            this.terminalPanel.activateTerminal(terminalId);
            this.terminalPanel.focusTerminal?.(terminalId);
            return true;
        } catch (_) {
            return false;
        }
    }

    sanitizeDebugTerminalOutput(data: unknown): string {
        let text = String(data ?? '');
        if (!text) {
            return '';
        }

        // Hide common GDB runtime noise while keeping user program output (all platforms).
        text = text
            .replace(/\[(?:New Thread [^\]\r\n]*)\]\r?\n?/g, '')
            .replace(/\[(?:Thread [^\]\r\n]* exited(?: with code [^\]\r\n]*)?)\]\r?\n?/g, '')
            .replace(/\[(?:Inferior [^\]\r\n]* exited[^\]\r\n]*)\]\r?\n?/g, '')
            .replace(/\[(?:Switching to thread [^\]\r\n]*)\]\r?\n?/g, '')
            .replace(/^Type\s+"show\s+configuration".*\r?\n?/gm, '')
            .replace(/^For\s+bug\s+reporting\s+instructions.*\r?\n?/gm, '')
            .replace(/^Find\s+the\s+GDB\s+manual.*\r?\n?/gm, '')
            .replace(/^For\s+help,\s+type\s+"help".*\r?\n?/gm, '')
            .replace(/^Type\s+"apropos\s+word".*\r?\n?/gm, '')
            .replace(/^https?:\/\/[^\s]+\r?\n?/gm, '')
            .replace(/^Reading\s+symbols\s+from\s+.*\r?\n?/gm, '')
            .replace(/^Starting\s+program:\s+.*\r?\n?/gm, '')
            .replace(/^Breakpoint\s+\d+\s+at\s+.*\r?\n?/gm, '')
            .replace(/^Thread\s+\d+\s+hit\s+(?:Breakpoint|Catchpoint)\s+\d+.*\r?\n?/gm, '')
            .replace(/^Continuing\.\r?\n?/gm, '')
            .replace(/^No\s+arguments\.\r?\n?/gm, '')
            .replace(/^No\s+locals\.\r?\n?/gm, '')
            .replace(/^#\d+\s+.*\s+at\s+.*\r?\n?/gm, '')
            .replace(/^\$\d+\s*=.*\r?\n?/gm, '')
            .replace(/^\[Loading\s+[^\]]*\]\r?\n?/gm, '');

        return text;
    }

    unbindDebugTerminalBridge() {
        const terminalId = this._debugTerminalId || this._debugSessionTerminalId;

        // 清除输入桥接（如果存在）
        if (this._debugTerminalId && this.terminalPanel) {
            this.terminalPanel.clearInputBridge(this._debugTerminalId);
            this.terminalPanel.setRemoteOutputMuted(this._debugTerminalId, false);
        }

        // 恢复终端：发送换行以强制 shell 打印新提示符
        if (terminalId && this.terminalPanel) {
            // 先尝试通过 IPC 写入 PTY
            try {
                if (window.electronAPI && typeof window.electronAPI.writeTerminal === 'function') {
                    window.electronAPI.writeTerminal(terminalId, '\n');
                }
            } catch (_) { }
            // 同时直接写入 xterm.js 显示层，确保用户能看到换行
            try {
                this.terminalPanel.writeTerminalOutput(terminalId, '\r\n');
            } catch (_) { }
        }

        this._debugTerminalBridgeEnabled = false;
        this._debugTerminalId = null;
        this._debugSessionTerminalId = null;
    }

    appendDebugTerminalOutput(data: unknown, terminalId?: string | null, raw = false) {
        if (!this.terminalPanel) {
            return;
        }

        const text = raw ? (data as string) : this.sanitizeDebugTerminalOutput(data);
        if (!text) {
            return;
        }

        let targetTerminalId = (terminalId as string | undefined) || this._debugTerminalId;
        if (!targetTerminalId && this.terminalPanel.activeId) {
            targetTerminalId = this.terminalPanel.activeId;
        }
        if (!targetTerminalId) {
            return;
        }

        this.terminalPanel.writeTerminalOutput(targetTerminalId, text);
    }

    resolveRunModeForCurrentPlatform() {
        const platform = String((typeof process !== 'undefined' ? process.platform : '') || '').toLowerCase();
        if (platform === 'darwin' || platform === 'linux') {
            return 'integrated-terminal';
        }
        return String(this.settings?.runMode || '').toLowerCase() === 'integrated-terminal'
            ? 'integrated-terminal'
            : 'popup';
    }

    isLinuxPlatform() {
        return !!(typeof process !== 'undefined' && process.platform === 'linux');
    }

    isUnixLikePlatform() {
        return !!(typeof process !== 'undefined' && (process.platform === 'linux' || process.platform === 'darwin'));
    }

    async resolveTerminalTTYForDebug(terminalId: string) {
        if (!this.isUnixLikePlatform()) {
            return null;
        }
        if (!terminalId || !window.electronAPI || typeof window.electronAPI.getTerminalTTY !== 'function') {
            return null;
        }

        const maxAttempts = 12;
        let lastResult: { tty?: string } | null = null;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            try {
                const result = await window.electronAPI.getTerminalTTY(terminalId);
                lastResult = result || null;
                const tty = String(result?.tty || '').trim();
                if (tty) {
                    logInfo(`[调试] 已获取内置终端TTY: ${tty} (terminalId=${terminalId})`);
                    return tty;
                }
            } catch (_) {
            }

            await new Promise((resolve) => setTimeout(resolve, 120));
        }

        logWarn('[调试] 获取内置终端TTY失败:', {
            terminalId,
            lastResult
        });

        return null;
    }

    async resolveLinuxTerminalTTYForDebug(terminalId: string) {
        return this.resolveTerminalTTYForDebug(terminalId);
    }

    async saveFile() {
        if (this.editorManager && this.editorManager.currentEditor) {
            const editor = this.editorManager.currentEditor;
            const content = (editor as EditorEx).getValue();
            const filePath = editor.getFilePath ? editor.getFilePath() : null;
            
            logInfo('保存文件 - 文件路径:', filePath, '内容长度:', content ? content.length : 'undefined');
            if (window.electronAPI) {
                if (filePath) {
                    if (this.isCloudFilePath(String(filePath))) {
                        const ok = await this.saveCloudFileToServer(filePath, content);
                        if (ok && window.tabManager?.markTabAsSavedByUniqueKey) {
                            window.tabManager.markTabAsSavedByUniqueKey(filePath as string);
                        }
                        return;
                    }
                    logInfo('调用 electronAPI.saveFile 保存到:', filePath);
                    try {
                        await window.electronAPI.saveFile(filePath, content);
                        if (window.tabManager) {
                            if (window.tabManager.markTabAsSavedByUniqueKey) {
                                window.tabManager.markTabAsSavedByUniqueKey(filePath.replace(/\\/g, '/'));
                            } else {
                                const fileName = (filePath.split(/[\\/]/).pop() as string);
                                window.tabManager.markTabAsSaved(fileName);
                            }
                        }
                    } catch (e) {
                        logError('保存失败:', e);
                    }
                } else {
                    logInfo('调用 electronAPI.saveAsFile 另存为新文件');
                    try {
                        const manager = window.tabManager;
                        const sourceTab = Array.from(manager?.tabs?.values() || []).find(tab =>
                            (this.editorManager as MonacoEditorManager).editors?.get(tab.tabId as string) === editor);
                        const newPath = (await window.electronAPI.saveAsFile(content)) as string | null;
                        if (newPath) {
                            // 对话框打开期间可能切换标签页，另存为只绑定发起保存的编辑器。
                            if (sourceTab && manager.getTabDataByTabId(sourceTab.tabId as string) === sourceTab) {
                                manager.updateTabPathBySource(null, newPath, null, sourceTab.uniqueKey);
                            } else if (!sourceTab) {
                                editor.filePath = newPath;
                                editor.getFilePath = () => editor.filePath as string | null;
                            }
                            if (window.tabManager) {
                                if (window.tabManager.markTabAsSavedByUniqueKey) {
                                    window.tabManager.markTabAsSavedByUniqueKey(newPath.replace(/\\/g, '/'));
                                } else {
                                    const fileName = (newPath.split(/[\\/]/).pop() as string);
                                    window.tabManager.markTabAsSaved(fileName);
                                }
                            }
                        }
                    } catch (e) {
                        logError('另存为失败:', e);
                    }
                }
            } else {
                const blob = new Blob([content], { type: 'text/plain' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = 'untitled.cpp';
                a.click();
                URL.revokeObjectURL(url);
            }
        } else {
            logWarn('保存文件失败: 没有编辑器管理器或当前编辑器');
        }
    }

    saveFileAs() {
        if (this.editorManager && this.editorManager.currentEditor) {
            const content = (this.editorManager.currentEditor as EditorEx).getValue();
            if (window.electronAPI) {
                window.electronAPI.saveAsFile(content);
            } else {
                this.saveFile(); // 浏览器环境下等同于保存
            }
        }
    }

    async saveCurrentFile() {

        if (this.editorManager && this.editorManager.currentEditor) {
            const content = this.editorManager.getCurrentContent();
            const filePath = this.editorManager.currentEditor.getFilePath ? 
                            this.editorManager.currentEditor.getFilePath() : null;
            
            if (window.electronAPI && filePath && content !== null) {
                try {
                    if (this.isCloudFilePath(String(filePath))) {
                        const ok = await this.saveCloudFileToServer(filePath, content);
                        if (ok && window.tabManager?.markTabAsSavedByUniqueKey) {
                            window.tabManager.markTabAsSavedByUniqueKey(filePath as string);
                        }
                        return;
                    }
                    await window.electronAPI.saveFile(filePath, content);
                    if (window.tabManager) {
                        if (window.tabManager.markTabAsSavedByUniqueKey) {
                            window.tabManager.markTabAsSavedByUniqueKey(filePath.replace(/\\/g, '/'));
                        } else {
                            const fileName = (filePath.split(/[\\/]/).pop()) || '';
                            window.tabManager.markTabAsSaved(fileName);
                        }
                    }
                } catch (e) {
                    logError('保存失败:', e);
                }
            } else {
                const event = new CustomEvent('saveFile', {
                    detail: { 
                        content: content,
                        filePath: filePath
                    }
                });
                document.dispatchEvent(event);
            }
        } else {
            logWarn('保存文件失败: 没有编辑器管理器或当前编辑器');
        }
    }

    openCompilerSettings() {
        if (window.electronAPI && window.electronAPI.openCompilerSettings) {
            window.electronAPI.openCompilerSettings();
        } else if (typeof require !== 'undefined') {
            try {
                const { ipcRenderer } = require('electron') as { ipcRenderer: { invoke(channel: string, ...args: unknown[]): Promise<unknown> } };
                ipcRenderer.invoke('open-compiler-settings').catch(error => {
                    logError('打开编译器设置失败:', error);
                });
            } catch (error) {
                logError('IPC 调用失败:', error);
            }
        } else {
            logWarn('无法打开编译器设置：API不可用');
        }
    }

    async openEditorSettings() {
        logInfo('=== openEditorSettings 被调用 ===');
        logInfo('electronAPI 可用性:', !!window.electronAPI);
        logInfo('openEditorSettings 方法可用性:', !!(window.electronAPI && window.electronAPI.openEditorSettings));
        
        if (window.electronAPI && window.electronAPI.openEditorSettings) {
            logInfo('使用 electronAPI.openEditorSettings');
            window.electronAPI.openEditorSettings();
        } else if (typeof require !== 'undefined') {
            logInfo('使用 ipcRenderer.send');
            const { ipcRenderer } = require('electron');
            ipcRenderer.send('open-editor-settings');
        } else {
            logWarn('无法打开编辑器设置：Electron API 不可用');
        }
    }

    async saveCloudFileToServer(filePath: string, content: string) {
        try {
            const cloudPanel = (window.sidebarManager?.getPanelManager?.('cloud') || window.cloudSyncPanel) as { saveCloudFile?: (path: string, content: string) => Promise<boolean> } | null;
            if (!cloudPanel || typeof cloudPanel.saveCloudFile !== 'function') {
                this.showMessage(this.t('message.cloudSyncNotReady', null, 'Cloud sync panel is not ready'), 'error');
                return false;
            }
            const cloudPath = String(filePath).replace(/^cloud:\/\//, '/').replace(/^cloud:/i, '/');
            const ok = await cloudPanel.saveCloudFile(cloudPath, content || '');
            if (ok) {
                this.showMessage(this.t('message.cloudSaveSuccess', null, 'Saved to cloud'), 'success');
            }
            return ok;
        } catch (error) {
            this.showMessage(this.t('message.cloudSaveFailed', { error: formatErrorForLog(error) }, `Failed to save to cloud: ${formatErrorForLog(error)}`), 'error');
            return false;
        }
    }

    openTemplateSettings() {
        if (window.electronAPI && window.electronAPI.openTemplateSettings) {
            window.electronAPI.openTemplateSettings();
        } else if (typeof require !== 'undefined') {
            const { ipcRenderer } = require('electron');
            ipcRenderer.send('open-template-settings');
        } else {
            logWarn('无法打开模板设置：Electron API 不可用');
        }
    }

    openBackupSettings() {
        if (window.electronAPI && window.electronAPI.openBackupSettings) {
            window.electronAPI.openBackupSettings();
        } else if (typeof require !== 'undefined') {
            const { ipcRenderer } = require('electron') as { ipcRenderer: { invoke(channel: string, ...args: unknown[]): Promise<unknown> } };
            ipcRenderer.invoke('open-backup-settings').catch(error => {
                logError('打开设置备份设置失败:', error);
            });
        } else {
            logWarn('无法打开设置备份设置：Electron API 不可用');
        }
    }

    getDefaultCppTemplate() {
        return '';
    }
    startDebug() {
        if (!this.ensureLocalFileForFeature('调试')) {
            return;
        }
        logInfo('开始调试');
        if (window.sidebarManager) {
            window.sidebarManager.showPanel('debug');
        }
        
        this.initializeDebugFeatures();
        
        setTimeout(() => {
            this.handleDebugStart();
        }, 100);
    }

    initializeDebugFeatures() {
        if (!window.debugUIInitialized) {
            window.debugUIInitialized = true;
        }
        
        this.setupDebugEventListeners();
        
        this.setupDebugIPC();
    }

    loadDebugUI() {
        logInfo('调试UI采用侧边栏 DebugPanel，跳过外部脚本加载');
        window.debugUIInitialized = true;
    }

    initializeDebugUI() {
        this.setupSimplifiedDebugUI();
    }

    setupSimplifiedDebugUI() {
        logInfo('设置简化版调试UI');
        
        const waitingMessages = document.querySelectorAll('.waiting-debug-message');
        waitingMessages.forEach(msg => {
            msg.textContent = '调试器就绪，等待开始调试...';
        });
        
        this.setupDebugEventListeners();
    }

    setupDebugEventListeners() {
        if (window.debugUI) {
            logInfo('DebugUI已存在，跳过简化版事件监听器设置');
            return;
        }
        
        logInfo('设置简化版调试事件监听器');
        
        const startBtn = document.getElementById('debug-start');
        if (startBtn && !startBtn.hasAttribute('data-debug-listener')) {
            startBtn.addEventListener('click', () => {
                this.handleDebugStart();
            });
            startBtn.setAttribute('data-debug-listener', 'true');
        }

        const debugControls = {
            'debug-continue': () => this.handleDebugContinue(),
            'debug-step-over': () => this.handleDebugStepOver(),
            'debug-step-into': () => this.handleDebugStepInto(),
            'debug-step-out': () => this.handleDebugStepOut(),
            'debug-stop': () => this.handleDebugStop()
        };

        Object.entries(debugControls).forEach(([id, handler]) => {
            const btn = document.getElementById(id);
            if (btn && !btn.hasAttribute('data-debug-listener')) {
                btn.addEventListener('click', handler);
                btn.setAttribute('data-debug-listener', 'true');
            }
        });
    }

    setupDebugIPC() {
        if (typeof require === 'undefined') {
            logWarn('Electron IPC 不可用');
            return;
        }

        try {
            const { ipcRenderer } = require('electron');
            
            if (!window.debugIPCInitialized) {
            ipcRenderer.on('debug-started', (event: unknown, data: { executable?: unknown; sourceFile?: unknown; [key: string]: unknown }) => {
                logInfo('[前端] 收到debug-started事件:', data);
                this.onDebugStarted(data);
            });
            ipcRenderer.on('debug-stopped', (event: unknown, data: { reason?: unknown; success?: unknown; [key: string]: unknown }) => {
                logInfo('[前端] 收到debug-stopped事件:', data);
                this.onDebugStopped(data);
            });
            ipcRenderer.on('debug-running', (event: unknown) => {
                logInfo('[前端] 收到debug-running事件');
                this.onDebugRunning();
                try { window.monacoEditorManager?.clearAllExecHighlights?.(); } catch (_) {}
            });

            ipcRenderer.on('debug-program-exited', (event: unknown, data: { exitCode?: unknown; [key: string]: unknown }) => {
                this.onProgramExited(data);
            });

            ipcRenderer.on('debug-ready-waiting', (event: unknown, data: { message?: unknown; hasBreakpoints?: unknown; [key: string]: unknown }) => {
                this.onDebugReadyWaiting(data);
            });

            ipcRenderer.removeAllListeners('debug-breakpoint-hit');
            ipcRenderer.on('debug-breakpoint-hit', (event: unknown, data: { file?: unknown; line?: unknown; frame?: { file?: unknown; line?: unknown }; [key: string]: unknown }) => {
                this.onBreakpointHit(data);
            });

            ipcRenderer.on('debug-error', (event: unknown, error: unknown) => {
                this.onDebugError(error);
            });

                ipcRenderer.on('debug-variables-updated', (event: unknown, variables: { local?: unknown; global?: unknown; watches?: unknown; [key: string]: unknown }) => {
                    this.onVariablesUpdated(variables);
                });

                ipcRenderer.on('debug-callstack-updated', (event: unknown, callStack: unknown) => {
                    this.onCallStackUpdated(callStack);
                });

                ipcRenderer.on('debug-terminal-output', (_event: unknown, payload: string | { data?: unknown }) => {
                    const text = typeof payload === 'string'
                        ? payload
                        : String(payload?.data ?? '');
                    if (!text) return;
                    this.appendDebugTerminalOutput(text, (payload as { terminalId?: string } | null)?.terminalId, (payload as { raw?: boolean } | null)?.raw);
                });


                ipcRenderer.on('goto-source-location', async (event: unknown, frame: unknown) => {
                    try {
                        const frameData = frame as { file?: string; line?: number } | null;
                        const file = frameData?.file;
                        const line = Number(frameData?.line) || 1;
                        if (!file) return;
                        const tabMgr = window.tabManager as { openFileByPath?: (path: string) => void } | null;
                        if (tabMgr && typeof tabMgr.openFileByPath === 'function') {
                            await tabMgr.openFileByPath(file);
                        }
                        const ed = window.monacoEditorManager?.getCurrentEditor?.();
                        if (ed && typeof ed.highlightLine === 'function') {
                            ed.highlightLine(line);
                        }
                    } catch (_) {}
                });

                window.debugIPCInitialized = true;
                logInfo('调试IPC监听器已设置');
            }
        } catch (error) {
            logError('设置调试IPC失败:', error);
        }
    }

    async handleDebugStart() {
        if (this._debugStarting || this.isDebugging) return;
        this._debugStarting = true;
        try {
            await this.prepareDebugStart();
        } finally {
            this._debugStarting = false;
        }
    }

    async prepareDebugStart() {
        logInfo('开始调试会话');
        let debuggerStatus: { available: boolean; message: string; debugger?: string } | undefined;
        try {
            this.showMessage(this.t('debug.checkingEnvironment', null, 'Checking debug environment...'), 'info');
            debuggerStatus = await this.checkGDBAvailability() as { available: boolean; message: string; debugger?: string };
            
            if (!debuggerStatus.available) {
                this.showMessage(debuggerStatus.message, 'error');
                this.showDebugStatus(debuggerStatus.message);
                return;
            }
            
            logInfo('调试环境检查通过:', debuggerStatus.message);
        } catch (error) {
            logError('调试环境检查失败:', error);
            this.showMessage(this.t('debug.environmentCheckFailed', null, 'Unable to check the debug environment. Make sure the debugger is installed correctly.'), 'error');
            return;
        }
        
        const currentFile = this.getCurrentFilePath();
        logInfo('当前文件路径:', currentFile);
        
        if (!currentFile) {
            this.showMessage(this.t('debug.noDebugFile', null, 'No file is open for debugging. Open a C++ source file first.'), 'warning');
            return;
        }

        if (!currentFile.match(/\.(cpp|cc|cxx|c)$/i)) {
            this.showMessage(this.t('debug.debugCppOnly', null, 'Open a C++ source file to debug. The current file is not a C++ source file.'), 'warning');
            return;
        }

        this.showMessage(this.t('debug.compilingForDebug', null, 'Compiling code for debugging...'), 'info');
        
        try {
            if (!this.compilerManager) {
                this.showMessage(this.t('debug.compilerUnavailable', null, 'The compiler is not initialized and cannot be used for debugging'), 'error');
                return;
            }

            logInfo('开始编译代码...');
            await this.compileBeforeDebug();
            if (this.getCurrentFilePath() !== currentFile) throw new Error('当前文件已切换，请在要调试的标签页重新开始。');

            const debugRunMode = this.resolveRunModeForCurrentPlatform();
            let inferiorTTY: string = '';
            let useInputBridge = false;
            let terminalId = '';
            if (debugRunMode === 'integrated-terminal') {
                try {
                    this.compilerManager?.hideOutput?.();
                } catch (_) { }
                const openedTerminalId = await this.openIntegratedTerminal({ forceCreate: true });
                terminalId = openedTerminalId || this.terminalPanel?.activeId || '';
                this.unbindDebugTerminalBridge();
                this._debugSessionTerminalId = terminalId || null;
                const isUnixLike = this.isUnixLikePlatform();

                if (!terminalId) {
                    throw new Error('内置终端创建失败：未获取到终端会话ID');
                }

                const privateTerminal = window.process?.platform === 'darwin' || debuggerStatus?.debugger === 'lldb';
                useInputBridge = this.bindDebugTerminalBridge(terminalId, { echo: !privateTerminal });
                if (this.isLinuxPlatform() && !privateTerminal && !useInputBridge) {
                    inferiorTTY = (await this.resolveTerminalTTYForDebug(terminalId)) || '';
                }

                if (!inferiorTTY && !useInputBridge) {
                    throw new Error('调试终端初始化失败：无法建立TTY绑定或输入桥接');
                }

                if (isUnixLike) {
                    logInfo('[调试] Unix 调试终端会话:', {
                        openedTerminalId,
                        activeTerminalId: this.terminalPanel?.activeId || null,
                        resolvedTerminalId: terminalId,
                        inferiorTTY,
                        useInputBridge
                    });
                }
            }
            
            const isWin = navigator.platform.toLowerCase().includes('win');
            let executablePath = currentFile.replace(/\.(cpp|cc|cxx|c)$/i, isWin ? '.exe' : '');
            if (!isWin && executablePath.endsWith('.exe')) {
                const noExt = executablePath.slice(0, -4);
                executablePath = noExt;
            }
            logInfo('检查可执行文件:', executablePath);
            
            this._autoContinueOnStart = true;
            await this.startDebugSession(currentFile, {
                runMode: debugRunMode,
                useInputBridge,
                terminalId: terminalId || '',
                ...(inferiorTTY ? { inferiorTTY } : {})
            });
            
        } catch (error) {
            this._autoContinueOnStart = false;
            this.unbindDebugTerminalBridge();
            logError('启动调试准备失败:', error);
            this.showMessage(`${this.t('debug.startFailed', null, 'Failed to start debugging')}: ${this.stringifyError(error)}`, 'warning');
        }
    }

    async checkGDBAvailability() {
        if (typeof require !== 'undefined') {
            try {
                const { ipcRenderer } = require('electron');
                return await ipcRenderer.invoke('check-gdb-availability');
            } catch (error) {
                logError('检查GDB可用性失败:', error);
                throw error;
            }
        } else {
            throw new Error('Electron环境不可用');
        }
    }

    showDebugStatus(message: unknown) {
        const container = document.getElementById('debug-variables');
        if (container) {
            container.innerHTML = `
                <div class="debug-status-message" style="padding: 12px 16px; color: #cccccc; font-size: 13px;">
                    <p>${message}</p>
                </div>
            `;
        }
    }

    async compileBeforeDebug() {
        return new Promise<void>((resolve, reject) => {
            logInfo('开始为调试编译代码...');
            
            if (!this.compilerManager) {
                reject(new Error('编译器未初始化'));
                return;
            }
            
            if (!this.settings.compilerPath) {
                if (process.platform !== 'win32') {
                    try {
                        const fs = require('fs');
                        if (process.platform === 'darwin' && fs.existsSync('/usr/bin/clang++')) {
                            this.settings.compilerPath = '/usr/bin/clang++';
                            logInfo('[调试编译] macOS 自动使用 /usr/bin/clang++');
                        } else if (process.platform === 'darwin' && fs.existsSync('/opt/homebrew/opt/llvm/bin/clang++')) {
                            this.settings.compilerPath = '/opt/homebrew/opt/llvm/bin/clang++';
                            logInfo('[调试编译] macOS 自动使用 /opt/homebrew/opt/llvm/bin/clang++');
                        } else if (fs.existsSync('/usr/bin/g++')) {
                            this.settings.compilerPath = '/usr/bin/g++';
                            logInfo('[调试编译] 自动使用 /usr/bin/g++');
                        } else if (fs.existsSync('/bin/g++')) {
                            this.settings.compilerPath = '/bin/g++';
                            logInfo('[调试编译] 自动使用 /bin/g++');
                        }
                    } catch (_) {}
                }
                if (!this.settings.compilerPath) {
                    this.showMessage(this.t('message.setCompilerFirst', null, 'Please configure the compiler first'), 'warning');
                    try { require('electron').ipcRenderer.send('menu-open-settings'); } catch(_) {}
                    reject(new Error('请先设置编译器路径'));
                    return;
                }
            }
            
            let resolved = false;
            
            const handleCompileResult = (success: boolean, error: string | null = null) => {
                if (resolved) return;
                resolved = true;
                
                window.removeEventListener('compile-success', handleSuccess);
                window.removeEventListener('compile-error', handleError);
                
                if (success) {
                    logInfo('编译成功，准备启动调试');
                    resolve();
                } else {
                    const msg = this.stringifyError(error);
                    logInfo('编译失败，无法启动调试:');
                    reject(new Error(msg || '编译失败'));
                }
            };
            
            const handleSuccess = (event: Event) => {
                logInfo('收到编译成功事件:', (event as CustomEvent).detail);
                handleCompileResult(true);
            };
            
            const handleError = (event: Event) => {
                logInfo('收到编译失败事件:', (event as CustomEvent).detail);
                handleCompileResult(false, (event as CustomEvent).detail as string | null);
            };
            
            window.addEventListener('compile-success', handleSuccess);
            window.addEventListener('compile-error', handleError);
            
            logInfo('调用编译管理器编译当前文件（调试模式）');
            try {
                this.compilerManager.compileCurrentFile({ forDebug: true });
            } catch (error) {
                handleCompileResult(false, formatErrorForLog(error) as string | null | undefined);
                return;
            }
            
            setTimeout(() => {
                if (!resolved) {
                    handleCompileResult(false, '编译超时');
                }
            }, 30000); // 30秒超时
        });
    }

    async startDebugSession(currentFile: string, options: Record<string, unknown> = {}) {
        const { ipcRenderer } = require('electron');
        const starting = this.t('debug.startingSession', null, 'Starting debug session...');
        this.updateDebugStatus(starting);
        return ipcRenderer.invoke('start-debug', currentFile, { ...options, breakpoints: this.getBreakpoints() });
    }

    getBreakpoints() {
        try {
            if (window.monacoEditorManager && typeof window.monacoEditorManager.getAllBreakpoints === 'function') {
                const list = window.monacoEditorManager.getAllBreakpoints();
                logInfo('[前端] 当前断点列表:', list);
                return Array.isArray(list) ? list : [];
            }
        } catch (e) {
            logWarn('[前端] 获取断点失败:', e);
        }
        return [];
    }

    getCurrentFilePath(): string | null {
        if (window.editorManager) {
            const currentEditor = window.editorManager.getCurrentEditor();
            if (currentEditor && currentEditor.filePath) {
                return currentEditor.filePath;
            }
        }
        
        if (this.editor && this.currentFile) {
            return this.currentFile as string | null;
        }
        
        return null;
    }


    updateDebugControlsState(_isDebugging: unknown) {
        const ids = [
            'debug-start', 'debug-continue', 'debug-step-over', 'debug-step-into',
            'debug-step-out', 'debug-stop', 'debug-add-watch', 'debug-refresh-vars'
        ];
        ids.forEach((id) => {
            const btn = document.getElementById(id);
            if (btn) btn.disabled = false;
        });
    }

    onDebugStarted(data: { executable?: unknown; sourceFile?: unknown; [key: string]: unknown }) {
        logInfo('[前端] 调试已启动:', data);
        this.updateDebugControlsState(true);
        this._debugPhase = 'starting';
    this.isDebugging = true;
    this._debugSessionId = (this._debugSessionId || 0) + 1;
    this._debugExited = false;
        
        this.updateAllDebugPanels(this.t('debug.sessionStarted', null, 'Debug session started; program loaded'));
        
        this.updateDebugStatus('调试器已启动，程序准备运行');
    this.showDebugInfo(`调试会话已启动
        
程序已加载: ${data.executable || data.sourceFile}
状态: 等待运行或断点命中

提示:
- 点击行号设置断点
- 使用F6继续执行
- 使用F7单步执行
- 查看右侧变量面板`);
    }

    onDebugStopped(data: { reason?: unknown; success?: unknown; exitCode?: unknown; code?: unknown; file?: unknown; line?: unknown; frame?: { file?: unknown; line?: unknown }; [key: string]: unknown }) {
        logInfo('[前端] 调试已停止(原始事件):', data);
        const reason = String(data?.reason || '').toLowerCase();
        const isExit = reason.includes('program-exited') || reason === 'exited' || reason.includes('exit');
        const isManualStop = data?.success === true || reason === 'stopped' || reason === 'manual-stop';

        if (isExit) {
            this._autoContinueOnStart = false;
            this._debugPhase = 'idle';
            this.isDebugging = false;
            this._debugExited = true;
            this.unbindDebugTerminalBridge();
            this.updateDebugControlsState(false);
            this.updateDebugStatus(`程序运行完成，退出码: ${data.exitCode ?? data.code ?? 0}`);
            this.showDebugInfo(`程序运行完成，退出码: ${data.exitCode ?? data.code ?? 0}\n\n程序输出应该在终端窗口中显示。`);
            this.showWaitingMessages();
            try { window.monacoEditorManager?.clearAllExecHighlights?.(); } catch (_) {}
            return;
        }

        if (isManualStop) {
            this._autoContinueOnStart = false;
            this._debugPhase = 'idle';
            this.isDebugging = false;
            this._debugExited = true;
            this.unbindDebugTerminalBridge();
            this.updateDebugControlsState(false);
            this.updateDebugStatus('调试已停止');
            this.showDebugInfo('调试已停止。');
            this.showWaitingMessages();
            try { window.monacoEditorManager?.clearAllExecHighlights?.(); } catch (_) {}
            return;
        }

        if (this._debugExited || !this.isDebugging) {
            logInfo('[前端] 忽略迟到的非退出 stopped 事件');
            return;
        }

        this.isDebugging = true;
        this._debugPhase = 'paused';
        this.updateDebugControlsState(true);

        const file = data?.file || data?.frame?.file || '';
        const line = Number(data?.line || data?.frame?.line || '') || '';
        const fileName = file ? String(file).split(/[\\/]/).pop() : '';
        const where = fileName && line ? ` 在 ${fileName}:${line}` : '';

        const prettyReason = reason.includes('breakpoint') ? '断点处暂停'
                             : reason.includes('end-stepping-range') ? '单步结束已暂停'
                             : reason.includes('signal') ? '收到信号已暂停'
                             : '程序已暂停';

        this.updateDebugStatus(`${prettyReason}${where}`);
        this.showDebugInfo(`${prettyReason}${where}\n\n您可以继续执行(F6)或步过(F7)/步入(F8)/步出(Shift+F8)。`);

        if (file && line) {
            try { this.highlightCurrentLine(file as string | null, line); } catch (_) {}
        }
    }

    onDebugRunning() {
        this._debugPhase = 'running';
        logInfo('[前端] 程序正在运行');
        this.updateDebugStatus('程序正在运行...');
        this.showDebugInfo('程序正在运行，请等待程序执行或命中断点\n\n如果程序需要输入，请在控制台或弹出的终端窗口中输入');
        
        this.clearContinueButtonHighlight();
    }

    clearContinueButtonHighlight() {
        const continueBtn = document.getElementById('debug-continue');
        if (continueBtn) {
            continueBtn.style.animation = '';
            continueBtn.style.background = '';
            continueBtn.style.transform = '';
            continueBtn.title = '继续执行 (F6)';
        }
    }

    onProgramExited(data: { exitCode?: unknown; [key: string]: unknown }) {
        this._autoContinueOnStart = false;
        this._debugPhase = 'idle';
        this._debugExited = true;
        try { window.monacoEditorManager?.clearAllExecHighlights?.(); } catch (_) { }
        logInfo('[前端] 程序已退出:', data);
        this.updateDebugStatus(`程序执行完成，退出码: ${data.exitCode}`);
        this.showDebugInfo(`程序执行完成，退出码: ${data.exitCode}`);
    this.unbindDebugTerminalBridge();
    this.isDebugging = false;
    }

    async onDebugReadyWaiting(data: { message?: unknown; hasBreakpoints?: unknown; [key: string]: unknown }) {
        const sessionId = this._debugSessionId;
        const { ipcRenderer } = require('electron');
        try {
            await ipcRenderer.invoke('debug-sync-breakpoints', this.getBreakpoints());
        } catch (error) {
            if (this.isDebugging && this._debugSessionId === sessionId) this.onDebugError(error);
        }
        if (!this.isDebugging || this._debugSessionId !== sessionId) return;
        const waitingToRun = this._debugPhase === 'starting';
        if (waitingToRun) this._debugPhase = 'ready';
        logInfo('[前端] 调试器就绪等待:', data);
        this.updateDebugStatus('调试器已就绪，等待启动程序');
        
    const message = `调试器已成功启动并准备就绪！

${data.message || '程序已加载，等待开始执行'}

操作提示:
- 点击 "继续执行" 按钮 (▶️) 或按 F6 开始运行程序
- 如果设置了断点，程序会在断点处停止
- 如果没有断点，程序会正常运行到结束

当前状态: ${data.hasBreakpoints ? '已设置断点' : '未设置断点'}`;
        
        this.showDebugInfo(message);
        
        this.highlightContinueButton();

        if (this._autoContinueOnStart) {
            this._autoContinueOnStart = false;
            if (waitingToRun) this.handleDebugContinue();
        }
    }

    highlightContinueButton() {
        const continueBtn = document.getElementById('debug-continue');
        if (continueBtn) {
            this.addPulseAnimation();
            
            continueBtn.style.animation = 'debug-pulse 2s infinite';
            continueBtn.style.background = '#0078d4';
            continueBtn.style.transform = 'scale(1.05)';
            continueBtn.title = '点击开始运行程序 (F6)';
            
            setTimeout(() => {
                continueBtn.style.animation = '';
                continueBtn.style.background = '';
                continueBtn.style.transform = '';
                continueBtn.title = '继续执行 (F6)';
            }, 5000);
        }
    }

    addPulseAnimation() {
        if (!document.getElementById('debug-pulse-animation')) {
            const style = document.createElement('style');
            style.id = 'debug-pulse-animation';
            style.textContent = `
                @keyframes debug-pulse {
                    0% { 
                        transform: scale(1); 
                        box-shadow: 0 0 0 0 rgba(0, 120, 212, 0.7); 
                    }
                    50% { 
                        transform: scale(1.05); 
                        box-shadow: 0 0 0 10px rgba(0, 120, 212, 0); 
                    }
                    100% { 
                        transform: scale(1); 
                        box-shadow: 0 0 0 0 rgba(0, 120, 212, 0); 
                    }
                }
            `;
            document.head.appendChild(style);
        }
    }

    updateAllDebugPanels(message: unknown) {
        const containers = ['local-variables', 'global-variables', 'watch-variables', 'call-stack'];
        containers.forEach(id => {
            const container = document.getElementById(id);
            if (container) {
                container.innerHTML = `<div class="debug-panel-message" style="padding: 8px; color: #cccccc; font-size: 12px;">${message}</div>`;
            }
        });

        this.showDebugInfo(message);
    }

    onDebugError(error: unknown) {
        const msg = this.stringifyError(error) || '';
        const lower = msg.toLowerCase();
    if (/running|not\s*stopped|already\s*running|already\s*started|target\s+is\s+executing|debugger\s+not\s+running|调试器未运行/.test(lower)) {
            logInfo('收到良性调试提示:', msg);
            this.updateDebugStatus('程序正在运行...');
            return;
        }
        if ((error as { fatal?: boolean } | null | undefined)?.fatal) {
            this._debugPhase = 'idle';
            this.isDebugging = false;
            this._debugExited = true;
            this._autoContinueOnStart = false;
            this.unbindDebugTerminalBridge();
            this.updateDebugControlsState(false);
            try { window.monacoEditorManager?.clearAllExecHighlights?.(); } catch (_) { }
        }
        logError('调试错误:', error);
        this.showMessage(this.t('debug.error', { error: msg }, `Debug error: ${msg}`), 'error');
    }

    onVariablesUpdated(variables: { local?: unknown; global?: unknown; watches?: unknown; [key: string]: unknown }) {
        logInfo('变量已更新');
        if (this.isModernDebugPanelMounted()) {
            return;
        }
        this.updateVariablesDisplay(variables);
    }

    onCallStackUpdated(callStack: unknown) {
        logInfo('调用堆栈已更新');
        if (this.isModernDebugPanelMounted()) {
            return;
        }
        this.updateCallStackDisplay(callStack);
    }

    isModernDebugPanelMounted() {
        try {
            const panelManager = window.sidebarManager?.getPanelManager?.('debug') as { root?: { isConnected?: boolean } } | null;
            return Boolean(panelManager?.root && panelManager.root.isConnected);
        } catch (_) {
            return false;
        }
    }

    onBreakpointHit(breakpoint: { file?: unknown; line?: unknown; [key: string]: unknown }) {
        logInfo('[前端] 断点命中');
        try {
            const overlays = Array.from(document.querySelectorAll('.settings-dialog-overlay, .about-dialog-overlay, .update-dialog-overlay'));
            overlays.forEach(el => {
                const hasDialog = !!((el as DomLike).querySelector('.settings-dialog, .about-dialog, .update-dialog'));
                if (!hasDialog) el.remove();
            });
        } catch (_) {}

        const fileName = breakpoint.file ? (breakpoint.file as string).split(/[\\/]/).pop() : '未知文件';
        this.updateDebugStatus(`断点命中: ${fileName}:${breakpoint.line} (${breakpoint.function || '未知函数'})`);
        
    const debugInfo = `断点命中！

文件: ${fileName}
行号: ${breakpoint.line}
函数: ${breakpoint.function || '未知函数'}

程序已暂停，您可以：
- 查看右侧变量面板中的当前变量值
- 使用F6继续执行
- 使用F7单步执行
- 使用F8步入函数`;
        
        this.showDebugInfo(debugInfo);
        
        this.clearWaitingMessages();
        
        this.highlightCurrentLine(breakpoint.file as string | null, breakpoint.line as number | null);
        try {
            document.querySelectorAll('.message-toast').forEach(n => ((n as DomLike).style.pointerEvents = 'none'));
        } catch (_) {}
    }

    highlightCurrentLine(file: string | null, line: number | null) {
        try {
            if (window.editorManager && window.editorManager.currentEditor) {
                const currentEditor = window.editorManager.currentEditor as EditorEx | null;
                if (currentEditor?.highlightLine) {
                    currentEditor.highlightLine(line as number);
                }
            }
        } catch (error) {
            logWarn('[前端] 高亮当前行失败:', error);
        }
    }

    clearWaitingMessages() {
        const containers = ['local-variables', 'global-variables', 'watch-variables', 'call-stack'];
        containers.forEach(id => {
            const container = document.getElementById(id);
            if (container) {
                const waitingMsg = (container as DomLike).querySelector('.waiting-debug-message');
                if (waitingMsg) {
                    waitingMsg.style.display = 'none';
                }
            }
        });
    }

    showWaitingMessages() {
        const containers = ['local-variables', 'global-variables', 'watch-variables', 'call-stack'];
        containers.forEach(id => {
            const container = document.getElementById(id);
            if (container) {
                container.innerHTML = '<div class="waiting-debug-message">等待开始调试...</div>';
            }
        });
    }

    updateDebugStatus(message: unknown) {
        const statusElement = domQuery('.debug-status');
        if (statusElement) {
            statusElement.textContent = message as string;
        }
        
        logInfo('[调试状态]', message);
    }

    showDebugInfo(message: unknown) {
        const container = document.getElementById('debug-variables');
        if (container) {
            let infoElement = (container as DomLike).querySelector('.debug-info-message');
            if (!infoElement) {
                infoElement = document.createElement('div') as DomLike;
                infoElement.className = 'debug-info-message';
                infoElement.style.cssText = `
                    padding: 16px; 
                    color: #cccccc; 
                    background: #252526; 
                    border: 1px solid #464647; 
                    border-radius: 4px; 
                    margin: 8px;
                    font-size: 14px;
                    line-height: 1.5;
                `;
                container.insertBefore(infoElement as unknown as Node, container.firstChild);
            }
            
            infoElement.innerHTML = `
                <h4 style="margin: 0 0 8px 0; color: #4fc3f7;">调试状态</h4>
                <p style="margin: 0; white-space: pre-line;">${message}</p>
            `;
        }
    }

    updateVariablesDisplay(variables: { local?: unknown; global?: unknown; watches?: unknown; [key: string]: unknown }) {
        if (this.isModernDebugPanelMounted()) {
            return;
        }
        if (variables.local) {
            this.renderVariables('local-variables', variables.local as Record<string, unknown>, 'local');
        }
        
        if (variables.global) {
            this.renderVariables('global-variables', variables.global as Record<string, unknown>, 'global');
        }
        
        if (variables.watches) {
            this.renderVariables('watch-variables', variables.watches as Record<string, unknown>, 'watch');
        }
    }

    renderVariables(containerId: string, variables: Record<string, unknown>, scope: string) {
        if (this.isModernDebugPanelMounted()) {
            return;
        }
        const container = document.getElementById(containerId);
        if (!container) return;

        container.innerHTML = '';
        
        if (Object.keys(variables).length === 0) {
            container.innerHTML = '<div class="no-debug-message">没有变量</div>';
            return;
        }

        Object.entries(variables).forEach(([name, data]) => {
            const variableElement = this.createVariableElement(name, data as Record<string, unknown>, scope);
            container.appendChild(variableElement);
        });
    }

    createVariableElement(name: string, data: Record<string, unknown>, scope: string) {
        const element = document.createElement('div');
        element.className = 'variable-item';
        
        const hasChildren = data.children && (data.children as unknown[]).length > 0;
        
        element.innerHTML = `
            <div class="variable-header">
                ${hasChildren ? '<span class="expand-toggle">▶</span>' : '<span class="expand-spacer"></span>'}
                <span class="variable-name" title="${data.type || 'unknown'}">${name}</span>
                <span class="variable-value" title="${data.value || ''}">${this.formatVariableValue(data)}</span>
                ${scope === 'watch' ? '<button class="remove-watch-btn" title="移除监视">×</button>' : ''}
            </div>
        `;
        
        return element;
    }

    formatVariableValue(data: Record<string, unknown>) {
        if (!data.value) return '';
        
        let displayValue = (data.value as { toString(): string }).toString();
        
        if (data.isContainer || data.isArray) {
            const count = data.elementCount !== null ? data.elementCount : '?';
            const type = data.isArray ? '数组' : '容器';
            displayValue = `${type}[${count}] ${displayValue}`;
        }
        
        if (displayValue.length > 50) {
            displayValue = displayValue.substring(0, 47) + '...';
        }
        
        return displayValue;
    }

    updateCallStackDisplay(callStack: unknown) {
        if (this.isModernDebugPanelMounted()) {
            return;
        }
        const container = document.getElementById('call-stack');
        if (!container) return;

        if (!callStack || (callStack as unknown[]).length === 0) {
            container.innerHTML = '<div class="no-debug-message">没有调用堆栈信息</div>';
            return;
        }

        container.innerHTML = '';
        
        (callStack as Array<{ function?: unknown; file?: unknown; line?: unknown }>).forEach((frame, index: number) => {
            const frameElement = document.createElement('div');
            frameElement.className = 'callstack-item';

            const info = document.createElement('div');
            info.className = 'frame-info';
            const idx = document.createElement('span');
            idx.className = 'frame-index';
            idx.textContent = `#${index}`;
            const fn = document.createElement('span');
            fn.className = 'frame-function';
            fn.textContent = frame.function as string || '未知函数';
            info.appendChild(idx);
            info.appendChild(document.createTextNode(' '));
            info.appendChild(fn);

            const loc = document.createElement('div');
            loc.className = 'frame-location';
            const fileEl = document.createElement('span');
            fileEl.className = 'frame-file';
            fileEl.textContent = frame.file as string || '未知文件';
            loc.appendChild(fileEl);
            if (frame.line) {
                const lineEl = document.createElement('span');
                lineEl.className = 'frame-line';
                lineEl.textContent = `:${frame.line}`;
                loc.appendChild(lineEl);
            }

            frameElement.appendChild(info);
            frameElement.appendChild(loc);
            container.appendChild(frameElement);
        });
    }

    showDebugError(message: unknown) {
        const container = document.getElementById('debug-variables');
        if (container) {
            container.innerHTML = `
                <div class="debug-error-message" style="padding: 16px; color: #f44747;">
                    <p><strong>调试功能错误</strong></p>
                    <p>${message}</p>
                    <p style="margin-top: 8px; font-size: 11px; color: #cccccc;">
                        请检查编译器设置中的调试器，以及代码是否已使用 -g 编译。
                    </p>
                </div>
            `;
        }
    }

    stringifyError(err: unknown): string {
        try {
            if (!err) return '未知错误';
            if (typeof err === 'string') return err;
            if (err instanceof Error) return err.message || err.toString();
            if ((err as { detail?: unknown }).detail) return this.stringifyError((err as { detail?: unknown }).detail);
            if ((err as { result?: unknown }).result) {
                const r = (err as { result: Record<string, unknown> }).result;
                if (Array.isArray(r.errors) && r.errors.length) return (r.errors as string[]).join('\n');
                if (typeof r.stderr === 'string' && r.stderr.trim()) return r.stderr;
                if (typeof r.stdout === 'string' && r.stdout.trim()) return r.stdout;
                if (typeof r.message === 'string') return r.message;
            }
            if (typeof (err as { error?: unknown }).error === 'string') return (err as { error: string }).error;
            if ((err as { error?: unknown }).error) return this.stringifyError((err as { error?: unknown }).error);
            const errMsg = (err as { message?: string })?.message;
            if (typeof errMsg === 'string') return errMsg;
            return JSON.stringify(err);
        } catch (_) {
            try { return String(err); } catch { return '未知错误'; }
        }
    }

    handleDebugContinue() {
        if (this._debugPhase !== 'ready' && this._debugPhase !== 'paused') return;
        logInfo('继续执行调试');
        if (typeof require !== 'undefined') {
            const { ipcRenderer } = require('electron');
            ipcRenderer.send('debug-continue');
        }
    }

    handleDebugStepOver() {
        if (typeof require !== 'undefined') {
            const { ipcRenderer } = require('electron');
            ipcRenderer.send('debug-step-over');
        }
    }

    handleDebugStepInto() {
        if (typeof require !== 'undefined') {
            const { ipcRenderer } = require('electron');
            ipcRenderer.send('debug-step-into');
        }
    }

    handleDebugStepOut() {
        if (typeof require !== 'undefined') {
            const { ipcRenderer } = require('electron');
            ipcRenderer.send('debug-step-out');
        }
    }

    handleDebugStop() {
        if (typeof require !== 'undefined') {
            const { ipcRenderer } = require('electron');
            ipcRenderer.send('stop-debug');
        }
    }

    handleAddWatch() {
        const variableName = prompt('请输入要监视的变量名或表达式：\n例如：myVar, array[0], obj.member');
        if (variableName && variableName.trim()) {
            if (typeof require !== 'undefined') {
                const { ipcRenderer } = require('electron');
                ipcRenderer.send('debug-add-watch', variableName.trim());
                this.showMessage(this.t('debug.watchAdded', { name: variableName.trim() }, `Watch added: ${variableName.trim()}`), 'info');
            }
        }
    }

    handleRefreshVariables() {
        if (typeof require !== 'undefined') {
            const { ipcRenderer } = require('electron');
            ipcRenderer.send('debug-request-variables');
        }
    }

    toggleCategory(header: HTMLElement) {
        const arrow = header.querySelector('.expand-arrow');
        const content = header.nextElementSibling;
        
        if (content && arrow) {
            if ((content as HTMLElement).style.display === 'none') {
                (content as HTMLElement).style.display = 'block';
                arrow.textContent = '▼';
            } else {
                (content as HTMLElement).style.display = 'none';
                arrow.textContent = '▶';
            }
        }
    }

    compileCode() {
        if (!this.ensureLocalFileForFeature('编译')) {
            return;
        }
        if (this.compilerManager) {
            this.compilerManager.compileCurrentFile();
        }
    }

    runCode() {
        if (!this.ensureLocalFileForFeature('运行')) {
            return;
        }
        if (this.compilerManager) {
            this.compilerManager.runCurrentFile();
        }
    }

    showFeedback() {
        const t = this.t.bind(this);
        const dialog = document.createElement('div');
        dialog.className = 'about-dialog-overlay';
        dialog.innerHTML = `
            <div class="about-dialog">
                <div class="about-header">
                    <div class="about-logo">
                        <img id="feedback-dialog-icon" src="" width="48" height="48" alt="OICPP IDE">
                    </div>
                    <h2>${t('feedback.title', null, 'Feedback')}</h2>
                </div>
                <div class="about-content">
                    <div class="feedback-section">
                        <p class="feedback-description">${t('feedback.description', null, 'Click the button to open GitHub Issues.')}</p>
                        <div class="feedback-actions">
                            <button id="open-github-btn" class="feedback-btn primary">${t('feedback.openIssues', null, 'Open GitHub Issues')}</button>
                        </div>
                    </div>
                </div>
                <div class="about-footer">
                    <button id="feedback-close-btn">${t('dialog.close', null, 'Close')}</button>
                </div>
            </div>
        `;
        document.body.appendChild(dialog);
        
        this.setFeedbackDialogIcon();
        
        this.setupFeedbackDialogListeners(dialog);
    }

    async uploadClientLogFromMenu() {
        if (!window.electronAPI) {
            this.showMessage(this.t('feedback.logUnavailable', null, 'Log upload is unavailable'), 'error');
            return;
        }

        if (typeof window.electronAPI.listClientLogs !== 'function' || typeof window.electronAPI.uploadClientLog !== 'function') {
            this.showMessage(this.t('feedback.logUnsupported', null, 'This version does not support log upload'), 'error');
            return;
        }

        try {
            const listResult = await window.electronAPI.listClientLogs();
            if (!listResult || listResult.success !== true) {
                this.showMessage(listResult?.message || this.t('feedback.logListFailed', null, 'Failed to read the log list'), 'error');
                return;
            }

            const logs = Array.isArray(listResult.logs) ? listResult.logs : [];
            if (logs.length === 0) {
                this.showMessage(this.t('feedback.noLogs', null, 'There are no log files to upload'), 'info');
                return;
            }

            this.showUploadLogPickerDialog(logs);
        } catch (error) {
            logError('上传日志失败:', error);
            this.showMessage(this.t('feedback.logUploadFailed', { error: formatErrorForLog(error) }, `Log upload failed: ${formatErrorForLog(error)}`), 'error');
        }
    }

    showUploadLogPickerDialog(logs: Array<{ name?: string; size?: number; date?: string; path?: string; mtimeMs?: number }>) {
        const t = this.t.bind(this);
        const dialog = document.createElement('div');
        dialog.className = 'about-dialog-overlay';

        const formatBytes = (value: unknown): string => {
            const n = Number(value) || 0;
            if (n < 1024) return `${n} B`;
            if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
            return `${(n / (1024 * 1024)).toFixed(2)} MB`;
        };

        const formatTime = (ms: unknown): string => {
            const date = new Date(Number(ms) || 0);
            if (Number.isNaN(date.getTime())) return t('feedback.unknownTime', null, 'Unknown time');
            const pad = (v: unknown) => String(v).padStart(2, '0');
            return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
        };

        const escapeHtml = (value: unknown) => String(value || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');

        const rows = logs.map((item, index) => {
            const safeName = String(item?.name || `Log ${index + 1}`)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;');
            const safePath = escapeHtml(item?.path || '');
            return `
                <button class="log-picker-item" data-log-path="${safePath}">
                    <div class="log-picker-item-name">${safeName}</div>
                    <div class="log-picker-item-meta">${formatTime(item?.mtimeMs)} · ${formatBytes(item?.size)}</div>
                </button>
            `;
        }).join('');

        dialog.innerHTML = `
            <div class="about-dialog log-picker-dialog">
                <div class="about-header">
                    <h2>${t('feedback.selectLogTitle', null, 'Select a log to upload')}</h2>
                </div>
                <div class="about-content">
                    <div class="feedback-section">
                        <p class="feedback-description">${t('feedback.selectLogDescription', null, 'Click a log to start uploading.')}</p>
                        <div class="log-picker-list">
                            ${rows}
                        </div>
                    </div>
                </div>
                <div class="about-footer">
                    <button id="pick-log-close-btn">${t('dialog.cancel', null, 'Cancel')}</button>
                </div>
            </div>
        `;

        document.body.appendChild(dialog);

        const closeDialog = () => dialog.remove();
        const closeBtn = (dialog as DomLike).querySelector('#pick-log-close-btn');
        if (closeBtn) {
            closeBtn.addEventListener('click', closeDialog);
        }

        dialog.addEventListener('click', (e) => {
            if (e.target === dialog) {
                closeDialog();
            }
        });

        dialog.querySelectorAll('[data-log-path]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const logPath = btn.getAttribute('data-log-path') || '';
                if (!logPath) {
                    this.showMessage(t('feedback.invalidLogPath', null, 'Invalid log path'), 'error');
                    return;
                }

                try {
                    this.showMessage(t('feedback.uploadingLog', null, 'Uploading log, please wait...'), 'info');
                    const result = await window.electronAPI.uploadClientLog(logPath);
                    if (!result || result.success !== true) {
                        this.showMessage(result?.message || t('feedback.logUploadFailed', { error: '' }, 'Log upload failed'), 'error');
                        return;
                    }

                    closeDialog();
                    this.showTraceCodeDialog(result.traceCode || '', result.uploadedAt || '');
                } catch (error) {
                    logError('上传日志失败:', error);
                    this.showMessage(t('feedback.logUploadFailed', { error: formatErrorForLog(error) }, `Log upload failed: ${formatErrorForLog(error)}`), 'error');
                }
            });
        });
    }

    showTraceCodeDialog(traceCode: unknown, uploadedAt: unknown) {
        const t = this.t.bind(this);
        const dialog = document.createElement('div');
        dialog.className = 'about-dialog-overlay';

        const safeTraceCode = String(traceCode || '').trim() || t('feedback.traceCodeMissing', null, 'No trace code returned');
        const uploadedAtText = String(uploadedAt || '').trim();

        dialog.innerHTML = `
            <div class="about-dialog trace-code-dialog">
                <div class="about-header">
                    <h2>${t('feedback.uploadSuccessTitle', null, 'Log uploaded successfully')}</h2>
                </div>
                <div class="about-content">
                    <div class="feedback-section">
                        <p class="feedback-description">${t('feedback.traceDescription', null, 'Please include the trace code below when reporting an issue.')}</p>
                        <div class="about-info">
                            <p><strong>${t('feedback.traceCode', null, 'Trace code:')}</strong> <span id="trace-code-value" class="trace-code-value"></span></p>
                            ${uploadedAtText ? `<p><strong>${t('feedback.uploadedAt', null, 'Uploaded at:')}</strong> ${uploadedAtText}</p>` : ''}
                        </div>
                        <div class="feedback-actions">
                            <button id="copy-trace-code-btn" class="feedback-btn primary">${t('feedback.copyTraceCode', null, 'Copy Trace Code')}</button>
                            <button id="open-issue-from-trace-btn" class="feedback-btn">${t('feedback.openFeedback', null, 'Open Feedback')}</button>
                        </div>
                    </div>
                </div>
                <div class="about-footer">
                    <button id="trace-close-btn">${t('dialog.close', null, 'Close')}</button>
                </div>
            </div>
        `;

        document.body.appendChild(dialog);

        const traceNode = (dialog as DomLike).querySelector('#trace-code-value');
        if (traceNode) {
            traceNode.textContent = safeTraceCode;
        }

        const closeDialog = () => dialog.remove();
        const closeBtn = (dialog as DomLike).querySelector('#trace-close-btn');
        if (closeBtn) {
            closeBtn.addEventListener('click', closeDialog);
        }

        dialog.addEventListener('click', (e) => {
            if (e.target === dialog) {
                closeDialog();
            }
        });

        const copyBtn = (dialog as DomLike).querySelector('#copy-trace-code-btn');
        if (copyBtn) {
            copyBtn.addEventListener('click', async () => {
                try {
                    if (window.electronAPI && typeof window.electronAPI.clipboardWriteText === 'function') {
                        await window.electronAPI.clipboardWriteText(safeTraceCode);
                        this.showMessage(t('feedback.traceCodeCopied', null, 'Trace code copied'), 'success');
                    } else {
                        this.showMessage(t('feedback.copyUnavailable', null, 'Copy is unavailable; please copy the trace code manually'), 'warning');
                    }
                } catch (error) {
                    logWarn('复制追踪码失败:', error);
                    this.showMessage(t('feedback.copyFailed', null, 'Copy failed; please copy the trace code manually'), 'error');
                }
            });
        }

        const openIssueBtn = (dialog as DomLike).querySelector('#open-issue-from-trace-btn');
        if (openIssueBtn) {
            openIssueBtn.addEventListener('click', async () => {
                const url = 'https://github.com/mywwzh/oicpp/issues';
                try {
                    if (window.electronAPI && typeof window.electronAPI.openExternal === 'function') {
                        await window.electronAPI.openExternal(url);
                    }
                } catch (error) {
                    logWarn('打开反馈页失败:', error);
                }
                this.showMessage(t('feedback.includeTraceCode', { code: safeTraceCode }, `Please include this trace code in your feedback: ${safeTraceCode}`), 'info');
                closeDialog();
            });
        }
    }

    async setFeedbackDialogIcon() {
        try {
            if (window.electronAPI && window.electronAPI.getUserIconPath) {
                const iconPath = await window.electronAPI.getUserIconPath();
                const iconElement = domQuery('#feedback-dialog-icon') as HTMLImageElement | null;
                if (iconElement && iconPath) {
                    iconElement.src = iconPath;
                }
            }
        } catch (error) {
            logInfo('无法获取应用图标路径，使用默认图标');
        }
    }

    setupFeedbackDialogListeners(dialog: HTMLElement) {
        const t = this.t.bind(this);
        const closeBtn = (dialog as DomLike).querySelector('#feedback-close-btn');
        closeBtn?.addEventListener('click', () => {
            dialog.remove();
        });

        dialog.addEventListener('click', (e: MouseEvent) => {
            if (e.target === dialog) {
                dialog.remove();
            }
        });

        const openGithubBtn = (dialog as DomLike).querySelector('#open-github-btn');
        openGithubBtn?.addEventListener('click', async () => {
            const url = 'https://github.com/mywwzh/oicpp/issues';
            try {
                logInfo('[主进程] 检查 window.electron:', typeof window.electron);
                logInfo('[主进程] 检查 window.electron.shell:', typeof window.electron?.shell);
                logInfo('[主进程] 检查 window.electron.shell.openExternal:', typeof window.electron?.shell?.openExternal);

                if (window.electronAPI && typeof window.electronAPI.openExternal === 'function') {
                    await window.electronAPI.openExternal(url);
                } else if (window.electron && window.electron.shell && typeof window.electron.shell.openExternal === 'function') {
                    window.electron.shell.openExternal(url);
                } else if (typeof window.open === 'function') {
                    window.open(url, '_blank');
                } else {
                    alert('无法自动打开外部链接。请访问：\n' + url);
                }
            } catch (error) {
                logError('[主进程] 打开GitHub Issues时出错:', error || {});
                alert('无法打开外部链接。请访问：\n' + url);
            }
            dialog.remove();
        });
    }



    async showAbout() {
        const fallbackBuildInfo = { version: '1.6.2 (v54)', buildTime: '未知', author: 'mywwzh' };
        let buildInfo: Record<string, unknown> = { ...fallbackBuildInfo };
        try {
            const buildInfoData = window.electronAPI ? await window.electronAPI.getBuildInfo() : null;
            if (buildInfoData) {
                buildInfo = buildInfoData;
            }
        } catch (error) {
            logWarn('无法读取构建信息:', error);
        }

        let versionLabel = typeof buildInfo.version === 'string' && buildInfo.version.trim()
            ? buildInfo.version.trim()
            : fallbackBuildInfo.version;

        if (!/\(v[^)]+\)/i.test(versionLabel)) {
            const tag = buildInfo.buildTag || buildInfo.buildVersion || buildInfo.buildNo;
            if (typeof tag === 'string' && tag.trim()) {
                const normalizedTag = tag.trim().startsWith('v') ? tag.trim() : `v${tag.trim()}`;
                versionLabel = `${versionLabel} (${normalizedTag})`;
            } else {
                const fallbackMatch = fallbackBuildInfo.version.match(/\(v[^)]+\)/i);
                if (fallbackMatch && fallbackMatch[0]) {
                    versionLabel = `${versionLabel} ${fallbackMatch[0]}`;
                }
            }
        }

        const dialog = document.createElement('div');
        dialog.className = 'about-dialog-overlay';
        dialog.innerHTML = `
            <div class="about-dialog">
                <div class="about-header">
                    <div class="about-logo">
                        <img id="about-dialog-icon" src="" width="48" height="48" alt="OICPP IDE">
                    </div>
                    <h2>${this.t('app.about', null, 'About OICPP IDE')}</h2>
                </div>
                <div class="about-content">
                    <div class="about-info">
                        <p><strong>${this.t('app.version', null, 'Version')}:</strong> ${versionLabel}</p>
                        <p><strong>${this.t('app.buildTime', null, 'Build Time')}:</strong> ${buildInfo.buildTime}</p>
                        <p><strong>${this.t('app.developer', null, 'Developer')}:</strong> ${buildInfo.author}</p>
                        <p><strong>${this.t('app.description', null, 'Description')}:</strong> ${this.t('app.descriptionText', null, 'C++ development environment optimized for OI competitors')}</p>
                        <p><strong>${this.t('app.qqGroup', null, 'QQ Group')}:</strong> 931577836</p>
                        <p><strong>${this.t('app.website', null, 'Website')}:</strong> https://oicppide.com</p>
                    </div>
                </div>
                <div  class="about-footer">
                    <button id="about-close-btn">${this.t('dialog.close', null, 'Close')}</button>
                </div>
            </div>
        `;
        document.body.appendChild(dialog);
        
        this.setAboutDialogIcon();
        this.setFeedbackDialogIcon();
        this.setupAboutDialogListeners(dialog);
        
    }

    showOpenSourceLicenses() {
        const t = this.t.bind(this);
        const openSourceLibs = [
            { name: 'Electron', license: 'MIT', url: 'https://github.com/electron/electron' },
            { name: 'Monaco Editor', license: 'MIT', url: 'https://github.com/microsoft/monaco-editor' },
            { name: 'clangd', license: 'Apache-2.0', url: 'https://github.com/llvm/llvm-project' },
            { name: 'xterm.js', license: 'MIT', url: 'https://github.com/xtermjs/xterm.js' },
            { name: 'xterm-addon-fit', license: 'MIT', url: 'https://github.com/xtermjs/xterm.js' },
            { name: 'node-pty', license: 'MIT', url: 'https://github.com/nicely-bot/node-pty' },
            { name: 'markdown-it', license: 'MIT', url: 'https://github.com/markdown-it/markdown-it' },
            { name: 'markdown-it-katex', license: 'MIT', url: 'https://github.com/iktakahiro/markdown-it-katex' },
            { name: 'markdown-it-task-lists', license: 'ISC', url: 'https://github.com/revin/markdown-it-task-lists' },
            { name: 'markdown-it-image-figures', license: 'MIT', url: 'https://github.com/Antonio-Laguna/markdown-it-image-figures' },
            { name: 'highlight.js', license: 'BSD-3-Clause', url: 'https://github.com/highlightjs/highlight.js' },
            { name: 'KaTeX', license: 'MIT', url: 'https://github.com/KaTeX/KaTeX' },
            { name: 'PDF.js (pdfjs-dist)', license: 'Apache-2.0', url: 'https://github.com/mozilla/pdf.js' },
            { name: 'axios', license: 'MIT', url: 'https://github.com/axios/axios' },
            { name: 'sharp', license: 'Apache-2.0', url: 'https://github.com/lovell/sharp' },
            { name: 'webpack', license: 'MIT', url: 'https://github.com/webpack/webpack' },
            { name: 'webpack-cli', license: 'MIT', url: 'https://github.com/webpack/webpack-cli' },
            { name: 'electron-builder', license: 'MIT', url: 'https://github.com/electron-userland/electron-builder' },
            { name: 'html-webpack-plugin', license: 'MIT', url: 'https://github.com/jantimon/html-webpack-plugin' },
            { name: 'iconv-lite', license: 'MIT', url: 'https://github.com/ashtuchkin/iconv-lite' },
            { name: 'turndown', license: 'MIT', url: 'https://github.com/mixmark-io/turndown' },
            { name: 'extract-zip', license: 'BSD-2-Clause', url: 'https://github.com/maxogden/extract-zip' },
            { name: 'node-stream-zip', license: 'MIT', url: 'https://github.com/antelle/node-stream-zip' },
            { name: '7zip-bin', license: 'MIT', url: 'https://github.com/develar/7zip-bin' },
            { name: 'winreg', license: 'BSD-2-Clause', url: 'https://github.com/fresc81/node-winreg' },
            { name: 'monaco-editor-webpack-plugin', license: 'MIT', url: 'https://github.com/microsoft/monaco-editor' },
            { name: 'icojs', license: 'MIT', url: 'https://github.com/nicely-bot/icojs' }
        ];

        const libRows = openSourceLibs.map(lib => `
            <tr>
                <td class="oss-lib-name">${lib.name}</td>
                <td class="oss-lib-license">${lib.license}</td>
                <td class="oss-lib-url">${lib.url}</td>
            </tr>
        `).join('');

        const dialog = document.createElement('div');
        dialog.className = 'about-dialog-overlay';
        dialog.innerHTML = `
            <div class="about-dialog oss-dialog">
                <div class="about-header">
                    <h2>${t('openSource.title', null, 'Open Source Licenses')}</h2>
                </div>
                <div class="about-content oss-content">
                    <p class="oss-intro">${t('openSource.intro', null, 'OICPP IDE uses the following open-source software. We thank their developers and contributors.')}</p>
                    <div class="oss-table-wrap">
                        <table class="oss-table">
                            <thead>
                                <tr>
                                    <th>${t('openSource.name', null, 'Name')}</th>
                                    <th>${t('openSource.license', null, 'License')}</th>
                                    <th>${t('openSource.projectUrl', null, 'Project URL')}</th>
                                </tr>
                            </thead>
                            <tbody>
                                ${libRows}
                            </tbody>
                        </table>
                    </div>
                </div>
                <div class="about-footer">
                    <button id="oss-close-btn">${t('dialog.close', null, 'Close')}</button>
                </div>
            </div>
        `;
        document.body.appendChild(dialog);

        const closeBtn = (dialog as DomLike).querySelector('#oss-close-btn');
        if (closeBtn) {
            closeBtn.addEventListener('click', () => {
                dialog.remove();
            });
        }

        dialog.addEventListener('click', (e) => {
            if (e.target === dialog) {
                dialog.remove();
            }
        });

        const escHandler = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                dialog.remove();
                document.removeEventListener('keydown', escHandler);
            }
        };
        document.addEventListener('keydown', escHandler);
    }

    async setAboutDialogIcon() {
        try {
            const userIconPath = await window.electronAPI.getUserIconPath();
            const aboutIcon = document.getElementById('about-dialog-icon');
            if (aboutIcon) {
                aboutIcon.src = userIconPath;
            }
        } catch (error) {
            logWarn('无法设置关于对话框图标:', error);
        }
    }

    async setAppIcon() {
        try {
            const userIconPath = await window.electronAPI.getUserIconPath();
            const appIcon = document.getElementById('app-icon');
            if (appIcon) {
                appIcon.src = userIconPath;
            }
        } catch (error) {
            logWarn('无法设置应用图标:', error);
        }
    }

    setupAboutDialogListeners(dialog: HTMLElement) {
        const closeBtn = (dialog as DomLike).querySelector('#about-close-btn');
        if (closeBtn) {
            closeBtn.addEventListener('click', () => {
                dialog.remove();
            });
        }

        dialog.addEventListener('click', (e: MouseEvent) => {
            if (e.target === dialog) {
                dialog.remove();
            }
        });
    }

    checkForUpdates() {
        if (this.updateDownloadState.autoChecking) {
            this.showMessage(this.t('message.updateAutoChecking', null, 'Auto check in progress.'), 'info');
            return;
        }

        if (this.updateDownloadState.downloading) {
            const versionSuffix = this.updateDownloadState.version ? ` (${this.updateDownloadState.version})` : '';
            this.showMessage(this.t('message.updateDownloading', { version: versionSuffix, progress: this.updateDownloadState.progress }, `Downloading update${versionSuffix}, ${this.updateDownloadState.progress}%`), 'info');
            return;
        }

        if (typeof require !== 'undefined') {
            try {
                const { ipcRenderer } = require('electron');
                logInfo('[渲染进程] 触发手动检查更新');
                
                ipcRenderer.send('check-updates-manual');
                
                this.showUpdateCheckingDialog();
            } catch (error) {
                logError('[渲染进程] 检查更新失败:', error);
                alert(this.t('message.updateUnavailable', null, 'Update checking is temporarily unavailable'));
            }
        } else {
            logWarn('[渲染进程] Electron环境不可用，无法检查更新');
            alert(this.t('message.updateElectronOnly', null, 'Update checking is available only in the Electron application'));
        }
    }

    showUpdateCheckingDialog() {
        const dialog = document.createElement('div');
        dialog.className = 'update-dialog-overlay';
        dialog.id = 'update-checking-dialog';
        dialog.innerHTML = `
            <div class="update-dialog">
                <div class="update-header">
                    <h3>${this.t('menu.checkUpdate', null, 'Check for Updates')}</h3>
                </div>
                <div class="update-content">
                    <div class="update-spinner"></div>
                    <p>${this.t('message.updateChecking', null, 'Checking for updates, please wait...')}</p>
                </div>
                <div class="update-footer">
                    <button onclick="this.parentElement.parentElement.parentElement.remove()">${this.t('dialog.cancel', null, 'Cancel')}</button>
                </div>
            </div>
        `;
        document.body.appendChild(dialog);
        
        setTimeout(() => {
            const dialogElement = document.getElementById('update-checking-dialog');
            if (dialogElement) {
                dialogElement.remove();
            }
        }, 3000);
    }

    showMessage(message: unknown, type = 'info', durationMs = 3000) {
        const messageDiv = document.createElement('div');
        messageDiv.className = `message-toast ${type}`;
        messageDiv.textContent = message as string;
        messageDiv.setAttribute('role', 'alert');
        messageDiv.style.cssText = `
            position: fixed;
            top: 20px;
            right: 20px;
            padding: 12px 20px;
            border-radius: 4px;
            color: white;
            font-size: 14px;
            z-index: 10000;
            animation: slideIn 0.3s ease-out;
            pointer-events: none; /* 不拦截点击，避免阻塞交互 */
            max-width: 380px;
            box-shadow: 0 4px 12px rgba(0,0,0,0.25);
        `;
        
        if (type === 'success') {
            messageDiv.style.backgroundColor = '#4CAF50';
        } else if (type === 'error') {
            messageDiv.style.backgroundColor = '#f44336';
        } else if (type === 'warning') {
            messageDiv.style.backgroundColor = '#ff9800';
            messageDiv.style.color = '#111';
        } else {
            messageDiv.style.backgroundColor = '#2196F3';
        }
        
        try {
            if (type === 'error') {
                const errObj = message instanceof Error ? message : new Error(String(message));
                logError('[UIToastError]', { message: String(message), stack: errObj.stack });
            }
        } catch (_) {}
        document.body.appendChild(messageDiv);
        
        const duration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 3000;
        setTimeout(() => {
            messageDiv.remove();
        }, duration);
    }

    updateStatusBar() {
        const statusBar = domQuery('.status-bar');
        if (statusBar) {
            const cursor = statusBar.querySelector('.cursor-position');
            const encoding = statusBar.querySelector('.encoding');
            const language = statusBar.querySelector('.language');
            
            if (this.editorManager && this.editorManager.currentEditor) {
                const editor = this.editorManager.currentEditor;
                const pos = (editor.cursorPosition as { line: number; column: number }) || { line: 1, column: 1 };
                
                if (cursor) cursor.textContent = `行 ${pos.line}, 列 ${pos.column}`;
                if (encoding) encoding.textContent = 'UTF-8';
                if (language) language.textContent = 'C++';
            }

            // 更新 LSP 状态
            this.updateLspStatusBar();

            // 更新错误/警告计数
            this.updateMarkerStatusBar();
        }
    }

    updateLspStatusBar() {
        const lspItem = document.getElementById('lsp-status-item') as DomLike | null;
        if (!lspItem) return;

        const icon = lspItem.querySelector('.lsp-status-icon') as DomLike | null;
        if (!icon) return;
        const label = lspItem.querySelector('.lsp-status-label') as DomLike | null;

        try {
            const guardedInfo = this.editorManager?.getCurrentLspGuardInfo?.();
            lspItem.classList.remove('warning', 'error', 'success');
            if (guardedInfo) {
                icon.textContent = '⊘';
                icon.style.color = '#111';
                if (label) label.textContent = this.t('lsp.disabledLabel', null, 'LSP 已禁用');
                lspItem.classList.add('warning');
                lspItem.title = (guardedInfo as { message?: string }).message || this.t('lsp.largeArrayDisabled', null, '当前文件包含潜在超大静态数组，已禁用 clangd LSP。');
                return;
            }

            if (label) label.textContent = 'clangd';
            const status = this.editorManager?.getLspStatus?.() || 'idle';
            switch (status) {
                case 'ready':
                    icon.textContent = '✓';
                    icon.style.color = '#4ec9b0';
                    lspItem.title = 'clangd 语言服务器已就绪';
                    break;
                case 'starting':
                    icon.textContent = '⟳';
                    icon.style.color = '#dcdcaa';
                    lspItem.title = 'clangd 语言服务器正在启动...';
                    break;
                case 'unavailable':
                    icon.textContent = '✗';
                    icon.style.color = '#f44747';
                    lspItem.title = 'clangd 语言服务器不可用';
                    break;
                default:
                    icon.textContent = '◌';
                    icon.style.color = '#808080';
                    lspItem.title = 'clangd 语言服务器空闲';
                    break;
            }
        } catch (_) {
            icon.textContent = '◌';
        }
    }

    updateMarkerStatusBar() {
        const summaryItem = document.getElementById('marker-summary-item');
        const errorsEl = document.getElementById('marker-errors-count');
        const warningsEl = document.getElementById('marker-warnings-count');

        if (!summaryItem || !errorsEl || !warningsEl) return;

        try {
            const counts = this.editorManager?.getCurrentMarkerCounts?.() || { errors: 0, warnings: 0, infos: 0 };
            
            if (counts.errors === 0 && counts.warnings === 0) {
                summaryItem.style.display = 'none';
                return;
            }

            summaryItem.style.display = '';
            
            if (counts.errors > 0) {
                errorsEl.textContent = `✗ ${counts.errors}`;
                errorsEl.style.color = '#f44747';
                errorsEl.style.display = '';
            } else {
                errorsEl.style.display = 'none';
            }

            if (counts.warnings > 0) {
                warningsEl.textContent = `⚠ ${counts.warnings}`;
                warningsEl.style.color = '#dcdcaa';
                warningsEl.style.display = '';
            } else {
                warningsEl.style.display = 'none';
            }

            summaryItem.title = `${counts.errors} 个错误, ${counts.warnings} 个警告`;
        } catch (_) {
            summaryItem.style.display = 'none';
        }
    }

    onFileSaved(filePath: unknown) {
        logInfo('文件已保存:', filePath);
        if (this.editorManager) {
            this.editorManager.markFileSaved(filePath);
        }
        
        if (window.tabManager) {
            if (window.tabManager.markTabAsSavedByUniqueKey) {
                window.tabManager.markTabAsSavedByUniqueKey(filePath as string);
            } else {
                const fileName = typeof filePath === 'string' ? filePath.split(/[\\/]/).pop() : '';
                if (fileName) window.tabManager.markTabAsSaved(fileName);
            }
        }
    }

    startLspIfNeeded() {
        if (!this.editorManager) return;
        try {
            // 仅在 LSP 客户端可用时启动
            if (this.editorManager.lspClient || window.lspClient) {
                this.editorManager.ensureLspReady().then(() => {
                    logInfo('[LSP] 应用初始化后 LSP 已就绪');
                    this.updateLspStatusBar();
                }).catch(err => {
                    logWarn('[LSP] 应用初始化后 LSP 启动失败（将在打开文件时重试）:', err?.message || err);
                    this.updateLspStatusBar();
                });
                // 定时更新 LSP 状态（状态可能在异步中变化）
                setTimeout(() => this.updateLspStatusBar(), 3000);
                setTimeout(() => this.updateLspStatusBar(), 8000);
            }
        } catch (err) {
            logWarn('[LSP] startLspIfNeeded 出错:', formatErrorForLog(err));
        }
    }

    _setupMarkerChangeListener() {
        try {
            if (typeof monaco === 'undefined' || !monaco.editor) return;

            // 监听 Monaco 标记变化
            if (monaco.editor.onDidChangeMarkers) {
                monaco.editor.onDidChangeMarkers(() => {
                    this.updateMarkerStatusBar();
                });
            }

            // 监听编辑器切换
            const origUpdateStatusBar = this.updateStatusBar.bind(this);
            this._origUpdateStatusBar = origUpdateStatusBar;

            // 定期更新状态栏（作为备用）
            setInterval(() => {
                if (this.initialized) {
                    this.updateMarkerStatusBar();
                    this.updateLspStatusBar();
                }
            }, 3000);
        } catch (err) {
            logWarn('设置标记变化监听失败:', formatErrorForLog(err));
        }
    }

    onFolderOpened(folderPath: unknown) {
        logInfo('文件夹已打开:', folderPath);
        
        // 关闭欢迎页：它同时负责恢复编辑器区域与侧边栏的显示，
        // 因此即使当前没有欢迎标签页也必须调用，否则会卡在欢迎页模式。
        // closeWelcomePage 内部已保证不会误清空已激活文件标签的 activeTab。
        if (window.tabManager && typeof window.tabManager.closeWelcomePage === 'function') {
            logInfo('自动关闭欢迎页面');
            window.tabManager.closeWelcomePage();
        }
        
        if (window.sidebarManager) {
            const fileExplorer = window.sidebarManager.getPanelManager('files') as { setWorkspace?: (path: string) => void } | null;
            if (fileExplorer?.setWorkspace) {
                fileExplorer.setWorkspace(folderPath as string);
            }
            
            window.sidebarManager.showPanel('files');
        }

        // 工作区根目录变化后重新计算标签页路径，
        // 让工作区外的文件重新显示完整路径。
        if (window.tabManager && typeof window.tabManager.refreshTabLabels === 'function') {
            try { window.tabManager.refreshTabLabels(); } catch (err) { logWarn('刷新标签页路径失败:', err); }
        }
        
        const event = new CustomEvent('workspace-opened', {
            detail: { folderPath: folderPath }
        });
        document.dispatchEvent(event);
    }

    async formatCode() {
        if (!this.ensureLocalFileForFeature('格式化')) {
            return;
        }
        if (this.editorManager && this.editorManager.formatCode) {
            try {
                const success = await this.editorManager.formatCode();
                if (success) {
                    logInfo('代码格式化成功');
                } else {
                    logInfo('代码格式化失败');
                }
            } catch (error) {
                logError('代码格式化出错:', error);
            }
        } else {
            logInfo('编辑器管理器不可用或不支持代码格式化功能');
        }
    }

    showFindReplace() {
        if (this.editorManager && this.editorManager.currentEditor) {
            (this.editorManager.currentEditor.trigger as (src: string, kind: unknown) => void)('keyboard', 'actions.find');
        }
    }

    compileAndRun() {
        if (!this.ensureLocalFileForFeature('编译并运行')) {
            return;
        }
        if (this.compilerManager) {
            this.compilerManager.compileAndRun();
        }
    }

    runAllSamples() {
        // 切换到样例测试器面板并触发运行所有样例
        if (window.sidebarManager) {
            window.sidebarManager.showPanel('samples');
        }
        if ((window.sampleTester as { runAllSamples?: () => void } | undefined)?.runAllSamples) {
            (window.sampleTester as { runAllSamples: () => void }).runAllSamples();
        }
    }

    // ========== 文件历史记录 ==========

    setupTabStateSaver() {
        // 监听标签页变化（打开/关闭/切换）以保存状态
        const debouncedSave = this.debounce(() => {
            this.saveCurrentOpenTabs();
        }, 2000);

        // 通过 MutationObserver 监听标签栏变化
        try {
            const editorGroups = document.getElementById('editor-groups');
            if (editorGroups) {
                const observer = new MutationObserver(() => {
                    debouncedSave();
                });
                observer.observe(editorGroups, {
                    childList: true,
                    subtree: true,
                    attributes: false,
                    characterData: false
                });
            }
        } catch (err) {
            logWarn('标签状态监听器设置失败:', err);
        }

        // Hook TabManager.openFile 以记录文件历史并保存标签状态
        if (window.tabManager && typeof window.tabManager.openFile === 'function') {
            const originalOpenFile = window.tabManager.openFile.bind(window.tabManager);
            const self = this;
            window.tabManager.openFile = async function (fileName, content, isNew, filePath) {
                await originalOpenFile(fileName, content, isNew, filePath);

                // 记录文件历史
                let actualPath: string | null = null;
                if (filePath && typeof filePath === 'object' && !Array.isArray(filePath)) {
                    actualPath = (filePath as { filePath?: string | null }).filePath || null;
                } else if (typeof filePath === 'string') {
                    actualPath = filePath;
                }
                if (actualPath && !isNew && window.electronAPI && typeof window.electronAPI.addToFileHistory === 'function') {
                    try {
                        await window.electronAPI.addToFileHistory(actualPath);
                    } catch (_) {}
                }
                debouncedSave();
            };
        }
    }

    debounce(fn: (...args: unknown[]) => void, delay: number) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const debounced = function (...args: unknown[]) {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                fn(...args);
                timer = null;
            }, delay);
        };
        debounced.cancel = function () {
            if (timer) clearTimeout(timer);
            timer = null;
        };
        return debounced;
    }

    async openBuiltinBrowser() {
        if (window.tabManager && typeof window.tabManager.openBrowserTab === 'function') {
            window.tabManager.openBrowserTab({});
        } else {
            logError('TabManager 未就绪，无法打开浏览器');
            this.showMessage?.(window.i18n?.t?.('browser.title') || '浏览器功能不可用', 'error');
        }
    }

    async openFileHistory() {
        if (!window.electronAPI || typeof window.electronAPI.getFileHistory !== 'function') {
            this.showMessage(this.t('message.fileHistoryUnavailable', null, 'File history is unavailable'), 'error');
            return;
        }
        try {
            const history = await window.electronAPI.getFileHistory();
            this.showFileHistoryDialog(Array.isArray(history) ? history : []);
        } catch (error) {
            logError('获取文件历史失败:', error);
            this.showMessage(this.t('message.fileHistoryLoadFailed', null, 'Failed to load file history'), 'error');
        }
    }

    showFileHistoryDialog(history: Array<{ path?: unknown; name?: unknown; lastOpened?: unknown }>) {
        // 移除已存在的对话框
        const existing = document.getElementById('file-history-overlay');
        if (existing) existing.remove();

        const overlay = document.createElement('div');
        overlay.id = 'file-history-overlay';
        overlay.className = 'dialog-overlay';

        const dialog = document.createElement('div');
        dialog.className = 'file-history-dialog';

        // 标题栏
        const titleBar = document.createElement('div');
        titleBar.className = 'file-history-titlebar';

        const titleEl = document.createElement('span');
        titleEl.className = 'file-history-title';
        titleBar.appendChild(titleEl);

        const closeBtn = document.createElement('button');
        closeBtn.className = 'file-history-close-btn';
        closeBtn.innerHTML = '&times;';
        closeBtn.addEventListener('click', () => overlay.remove());
        titleBar.appendChild(closeBtn);
        dialog.appendChild(titleBar);

        // 统计信息
        if (history.length > 0) {
            const stats = document.createElement('div');
            stats.className = 'file-history-stats';
            dialog.appendChild(stats);
        }

        // 列表容器
        const listContainer = document.createElement('div');
        listContainer.className = 'file-history-list';

        if (history.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'file-history-empty';
            listContainer.appendChild(empty);
        } else {
            for (const item of history) {
                const row = document.createElement('div');
                row.className = 'file-history-item';
                row.setAttribute('data-path', item.path as string);

                const icon = document.createElement('span');
                icon.className = 'file-history-icon';
                icon.textContent = '📄';

                const info = document.createElement('div');
                info.className = 'file-history-info';

                const name = document.createElement('div');
                name.className = 'file-history-name';
                name.title = item.name as string || '';

                const pathEl = document.createElement('div');
                pathEl.className = 'file-history-path';
                pathEl.textContent = item.path as string || '';
                pathEl.title = item.path as string || '';

                info.appendChild(name);
                info.appendChild(pathEl);

                const time = document.createElement('div');
                time.className = 'file-history-time';

                row.appendChild(icon);
                row.appendChild(info);
                row.appendChild(time);

                row.addEventListener('click', async () => {
                    overlay.remove();
                    await window.electronAPI.openFileFromHistory(item.path as string);
                });

                listContainer.appendChild(row);
            }
        }

        dialog.appendChild(listContainer);

        // 底部操作栏
        if (history.length > 0) {
            const footer = document.createElement('div');
            footer.className = 'file-history-footer';

            const clearBtn = document.createElement('button');
            clearBtn.className = 'file-history-clear-btn';
            clearBtn.addEventListener('click', async () => {
                const confirmText = this.t('fileHistory.confirmClear', null, 'Are you sure you want to clear all file history?');
                if (!window.dialogManager || typeof window.dialogManager.showConfirm !== 'function') {
                    if (!confirm(confirmText)) return;
                } else {
                    const confirmed = await window.dialogManager.showConfirm(confirmText);
                    if (!confirmed) return;
                }
                await window.electronAPI.clearFileHistory();
                overlay.remove();
                this.showMessage(this.t('message.fileHistoryCleared', null, 'File history cleared'), 'success');
            });

            footer.appendChild(clearBtn);
            dialog.appendChild(footer);
        }

        overlay.appendChild(dialog);
        document.body.appendChild(overlay);

        // 应用文案（含动态参数的文本无法由 data-i18n 自动更新，统一在此处理）
        this.applyFileHistoryDialogTexts(overlay, history);

        // 语言切换时刷新对话框文案
        if (window.i18n && typeof window.i18n.onChange === 'function') {
            const unsubscribe = window.i18n.onChange(() => {
                if (!document.body.contains(overlay)) {
                    unsubscribe();
                    return;
                }
                this.applyFileHistoryDialogTexts(overlay, history);
            });
        }

        // 点击外部关闭
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) overlay.remove();
        });
    }

    applyFileHistoryDialogTexts(root: HTMLElement, history: Array<{ path?: unknown; name?: unknown; lastOpened?: unknown }>) {
        const setText = (selector: string, text: string) => {
            const el = root.querySelector(selector);
            if (el) el.textContent = text;
        };

        setText('.file-history-title', this.t('fileHistory.title', null, 'File History'));

        const closeBtn = root.querySelector('.file-history-close-btn');
        if (closeBtn) {
            closeBtn.setAttribute('aria-label', this.t('fileHistory.close', null, 'Close'));
        }

        if (history.length > 0) {
            setText('.file-history-stats', this.t('fileHistory.stats', { count: history.length }, `${history.length} files`));
        } else {
            setText('.file-history-empty', this.t('fileHistory.empty', null, 'No file history yet'));
        }

        setText('.file-history-clear-btn', this.t('fileHistory.clear', null, 'Clear History'));

        root.querySelectorAll('.file-history-item').forEach((row, index) => {
            const item = history[index];
            if (!item) return;

            const nameEl = row.querySelector('.file-history-name');
            if (nameEl) {
                nameEl.textContent = item.name as string || this.t('fileHistory.unknownFile', null, 'Unknown file');
            }

            const timeEl = row.querySelector('.file-history-time');
            if (timeEl) {
                try {
                    timeEl.textContent = this.formatHistoryTime(new Date(item.lastOpened as string));
                } catch (_) {
                    timeEl.textContent = '';
                }
            }
        });
    }

    formatHistoryTime(date: Date) {
        try {
            const now = new Date();
            const diffMs = now.getTime() - date.getTime();
            const diffMin = Math.floor(diffMs / 60000);
            const diffHour = Math.floor(diffMs / 3600000);
            const diffDay = Math.floor(diffMs / 86400000);

            if (diffMin < 1) return this.t('fileHistory.justNow', null, 'Just now');
            if (diffMin < 60) return this.t('fileHistory.minutesAgo', { count: diffMin }, `${diffMin} min ago`);
            if (diffHour < 24) return this.t('fileHistory.hoursAgo', { count: diffHour }, `${diffHour} h ago`);
            if (diffDay < 7) return this.t('fileHistory.daysAgo', { count: diffDay }, `${diffDay} d ago`);

            const year = date.getFullYear();
            const month = String(date.getMonth() + 1).padStart(2, '0');
            const day = String(date.getDate()).padStart(2, '0');
            const hour = String(date.getHours()).padStart(2, '0');
            const min = String(date.getMinutes()).padStart(2, '0');

            if (year === now.getFullYear()) {
                return `${month}-${day} ${hour}:${min}`;
            }
            return `${year}-${month}-${day} ${hour}:${min}`;
        } catch (_) {
            return '';
        }
    }

    // ========== 自动恢复标签页 ==========

    async saveCurrentOpenTabs() {
        if (!window.electronAPI || typeof window.electronAPI.saveLastOpenTabs !== 'function') return;
        try {
            if (!window.tabManager) return;
            const tabs = [] as unknown[];
            for (const [key, tabData] of window.tabManager.tabs) {
                if (!tabData || tabData.isWelcome || tabData.isTempFile) continue;
                const filePath = typeof tabData.filePath === 'string' ? tabData.filePath : '';
                // 云端文件无法在下次启动时从磁盘恢复，跳过以免产生恢复失败
                if (!filePath || /^cloud:/i.test(filePath)) continue;
                tabs.push({
                    filePath,
                    fileName: tabData.fileName || '',
                    groupId: tabData.groupId || '',
                    viewType: tabData.viewType || 'code'
                });
            }
            // 即使列表为空也要保存：否则关闭所有标签后重启会恢复上一次的旧会话
            await window.electronAPI.saveLastOpenTabs(tabs);
        } catch (err) {
            logWarn('保存打开标签页失败:', err);
        }
    }

    async restoreLastOpenTabs() {
        if (!window.electronAPI || typeof window.electronAPI.getLastOpenTabs !== 'function') return;
        try {
            const tabs = await window.electronAPI.getLastOpenTabs();
            if (!Array.isArray(tabs) || tabs.length === 0) return;

            logInfo(`[自动恢复] 正在恢复 ${tabs.length} 个标签页`);
            for (const tab of tabs) {
                if (!tab || !tab.filePath) continue;
                try {
                    const content = await window.electronAPI.readFileContent(tab.filePath);
                    if (typeof content === 'string') {
                        const fileName = tab.fileName || tab.filePath.split(/[\\/]/).pop() || 'untitled';
                        if (window.tabManager && typeof window.tabManager.openFile === 'function') {
                            await window.tabManager.openFile(fileName, content, false, {
                                filePath: tab.filePath,
                                viewType: tab.viewType || 'code',
                                groupId: tab.groupId || undefined
                            });
                        }
                    }
                } catch (err) {
                    logWarn(`[自动恢复] 无法恢复文件: ${tab.filePath}`, err);
                }
            }
        } catch (err) {
            logWarn('[自动恢复] 恢复标签页失败:', err);
        }
    }
}

window.OICPPApp = OICPPApp;
