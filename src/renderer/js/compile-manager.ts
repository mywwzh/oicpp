class CompilerManager {
    settings: { compilerPath: string; compilerArgs: string; runMode: string; workingDirectory: string };
    isCompiling: boolean;
    isRunning: boolean;
    compileOutput: HTMLElement | null;
    shouldRunAfterCompile: boolean;
    isCloudCompiling: boolean;
    cloudCompileTaskId: string | null;
    cloudCompilePollTimer: ReturnType<typeof setTimeout> | null;
    cloudCompileAbortController: AbortController | null;
    cloudProgressLine: HTMLElement | null;
    cloudQueueLastCount: number | null;
    cloudCompileStartTime: number | null;
    cloudCompileRunId: number;
    analysisList: HTMLElement | null;
    analysisEmptyState: HTMLElement | null;
    activePane: string;
    analysisHasContent: boolean;
    tabButtons: HTMLElement[];
    analysisHint: HTMLElement | null;
    analysisAvailable: boolean;

    t(key: string, params?: Record<string, unknown> | null, fallback?: string): string {
        return window.i18n?.t?.(key, params as Record<string, unknown> | undefined) || fallback || key;
    }

    constructor() {
        this.settings = {
            compilerPath: '',
            compilerArgs: '-std=c++14 -O2 -static',
            runMode: 'popup',
            workingDirectory: ''
        };
        
        this.isCompiling = false;
        this.isRunning = false;
        this.compileOutput = null;
        this.shouldRunAfterCompile = false;
        this.isCloudCompiling = false;
        this.cloudCompileTaskId = null;
        this.cloudCompilePollTimer = null;
        this.cloudCompileAbortController = null;
        this.cloudProgressLine = null;
        this.cloudQueueLastCount = null;
        this.cloudCompileStartTime = null;
        this.cloudCompileRunId = 0;
        this.analysisList = null;
        this.analysisEmptyState = null;
        this.activePane = 'raw';
        this.analysisHasContent = false;
        this.tabButtons = [];
        this.analysisHint = null;
        this.analysisAvailable = false;

        if (window.i18n?.onChange) {
            window.i18n.onChange(() => {
                if (!this.compileOutput) return;
                this.updateAnalysisVisibility();
            });
        }
    }

    init() {
        logInfo('编译管理器初始化...');
        this.createCompileOutputWindow();
        this.setupEventListeners();
        this.loadSettings();
    }

    createCompileOutputWindow() {
        const existingWindow = document.querySelector('.compile-output-window');
        if (existingWindow) {
            existingWindow.remove();
        }

        this.compileOutput = document.createElement('div');
        this.compileOutput.className = 'compile-output-window hidden';
        this.compileOutput.id = 'compile-output-panel';
        this.compileOutput.innerHTML = `
            <div class="compile-output-header">
                <div class="compile-output-title">
                    <span class="compile-status" id="compile-status-text">编译输出</span>
                </div>
                <div class="compile-output-controls">
                    <button class="compile-output-clear" id="clear-compile-output" data-i18n-title="panel.clearOutput" title="清空输出">
                        <i class="icon-clear">🗑️</i>
                    </button>
                    <button class="compile-output-close" id="close-compile-output" data-i18n-title="dialog.close" title="关闭">
                        <i class="icon-close">✕</i>
                    </button>
                </div>
            </div>
            <div class="compile-output-content">
                <div class="compile-output-toolbar">
                    <div class="compile-output-tabs" role="tablist" aria-label="${this.t('panel.compileOutputView', null, 'Toggle compile output view')}">
                        <button class="compile-tab-btn active" data-pane="raw" role="tab" aria-selected="true"><span data-i18n="panel.rawOutput">原始输出</span></button>
                        <button class="compile-tab-btn" data-pane="analysis" role="tab" aria-selected="false"><span data-i18n="panel.errorParsing">报错解析</span></button>
                    </div>
                    <div class="compile-output-hint" data-i18n="panel.autoSwitchInfo">Automatically switches to parse view when warnings/errors are detected</div>
                </div>
                <div class="compile-output-body">
                    <div class="compile-pane compile-pane-raw active" data-pane="raw">
                        <div class="compile-output-text" id="compile-output-messages">
                            <div id="compile-command-text" class="output-line output-command" style="display: none;"></div>
                        </div>
                    </div>
                    <div class="compile-pane compile-pane-analysis" data-pane="analysis">
                        <div class="analysis-empty" id="compile-analysis-empty">暂无可解析的内容，先查看原始输出或等待下一次编译。</div>
                        <div class="analysis-list" id="compile-analysis-list"></div>
                    </div>
                </div>
            </div>
            <div class="compile-output-resizer" data-i18n-title="panel.dragResize" title="拖拽调整高度"></div>
        `;

        const output = this.compileOutput;
        if (!output) return;

        const editorContainer = document.querySelector('.editor-container');
        if (editorContainer) {
            editorContainer.appendChild(output as Node);
        } else {
            document.body.appendChild(output as Node);
        }

        (output.querySelector('.compile-output-clear') as HTMLElement).addEventListener('click', () => {
            this.clearOutput();
        });

        (output.querySelector('.compile-output-close') as HTMLElement).addEventListener('click', () => {
            this.hideOutput();
        });

        this.analysisList = output.querySelector('#compile-analysis-list') as HTMLElement;
        this.analysisEmptyState = output.querySelector('#compile-analysis-empty') as HTMLElement;
        this.analysisHint = output.querySelector('.compile-output-hint') as HTMLElement;
        this.tabButtons = Array.from(output.querySelectorAll('.compile-tab-btn')) as HTMLElement[];
        this.tabButtons.forEach(btn => {
            btn.addEventListener('click', () => {
                const target = btn.dataset.pane === 'analysis' ? 'analysis' : 'raw';
                this.switchOutputPane(target);
            });
        });

        try {
            const savedH = localStorage.getItem('oicpp.compileOutput.height');
            this.setCompileOutputHeight(savedH as unknown as number || 300, Boolean(savedH));
        } catch {}

        const resizer = (this.compileOutput as HTMLElement).querySelector('.compile-output-resizer');
        if (resizer) {
            let startY = 0;
            let startH = 0;
            const onMove = (e: MouseEvent | TouchEvent) => {
                const dy = ((e as TouchEvent).touches ? (e as TouchEvent).touches[0].clientY : (e as MouseEvent).clientY) - startY;
                this.setCompileOutputHeight(startH - dy);
            };
            const onUp = () => {
                window.removeEventListener('mousemove', onMove as (e: MouseEvent) => void);
                window.removeEventListener('mouseup', onUp);
                window.removeEventListener('touchmove', onMove as (e: TouchEvent) => void);
                window.removeEventListener('touchend', onUp);
                this.persistCompileOutputHeight();
            };
            const onDown = (e: MouseEvent | TouchEvent) => {
                startY = (e as TouchEvent).touches ? (e as TouchEvent).touches[0].clientY : (e as MouseEvent).clientY;
                startH = output.getBoundingClientRect().height;
                window.addEventListener('mousemove', onMove as (e: MouseEvent) => void);
                window.addEventListener('mouseup', onUp);
                window.addEventListener('touchmove', onMove as (e: TouchEvent) => void);
                window.addEventListener('touchend', onUp);
            };
            resizer.addEventListener('mousedown', onDown as EventListener);
            resizer.addEventListener('touchstart', onDown as EventListener);
        }

        window.addEventListener('resize', () => {
            if (!this.compileOutput) return;
            const currentHeight = Number.parseFloat(this.compileOutput.style.height) || 300;
            this.setCompileOutputHeight(currentHeight, true);
        });

        this.switchOutputPane(this.activePane || 'raw');
        this.updateAnalysisVisibility();
    }

    getCompileOutputHeightBounds() {
        const hostHeight = this.compileOutput?.parentElement?.clientHeight || window.innerHeight || 300;
        const maxHeight = Math.max(1, Math.floor(hostHeight - 48));
        return {
            minHeight: Math.min(120, maxHeight),
            maxHeight
        };
    }

    setCompileOutputHeight(height: number, persist = false) {
        if (!this.compileOutput) return;

        const { minHeight, maxHeight } = this.getCompileOutputHeightBounds();
        const requestedHeight = Number.parseFloat(height as unknown as string);
        const fallbackHeight = Math.min(300, maxHeight);
        const nextHeight = Math.max(
            minHeight,
            Math.min(maxHeight, Number.isFinite(requestedHeight) ? Math.round(requestedHeight) : fallbackHeight)
        );
        this.compileOutput.style.height = `${nextHeight}px`;

        if (persist) this.persistCompileOutputHeight();
    }

    persistCompileOutputHeight() {
        if (!this.compileOutput) return;

        try {
            const inlineHeight = Number.parseFloat(this.compileOutput.style.height);
            const height = Math.round(
                Number.isFinite(inlineHeight)
                    ? inlineHeight
                    : this.compileOutput.getBoundingClientRect().height
            );
            localStorage.setItem('oicpp.compileOutput.height', String(height));
        } catch {}
    }

    setupEventListeners() {
        if (window.electron && window.electron.ipcRenderer) {
            const ipcRenderer = window.electron.ipcRenderer;

            ipcRenderer.on('compile-result', (result) => {
                this.handleCompileResult(result);
            });

            ipcRenderer.on('compile-error', (error) => {
                this.handleCompileError(error);
            });

            ipcRenderer.on('run-result', (result) => {
                this.handleRunResult(result);
            });

            ipcRenderer.on('run-error', (error) => {
                this.handleRunError(error);
            });

            ipcRenderer.on('settings-changed', (_event, _settingsType, newSettings) => {
                logInfo('编译管理器收到设置变化通知:', newSettings);
                const ns = newSettings as { compilerPath?: string; compilerArgs?: string; runMode?: string };
                if (ns && (ns.compilerPath !== undefined || ns.compilerArgs !== undefined || ns.runMode !== undefined)) {
                    this.updateSettings({
                        compilerPath: ns.compilerPath !== undefined ? ns.compilerPath : this.settings.compilerPath,
                        compilerArgs: ns.compilerArgs !== undefined ? ns.compilerArgs : this.settings.compilerArgs,
                        runMode: ns.runMode !== undefined ? ns.runMode : this.settings.runMode
                    });
                    logInfo('编译管理器设置已更新:', this.settings);
                }
            });

            logInfo('编译管理器 IPC 监听器已设置');
        } else {
            logWarn('Electron 环境不可用，跳过 IPC 监听器设置');
        }
    }

    async loadSettings() {
        try {
            const isIntegratedOnlyPlatform = !!(typeof window !== 'undefined' && window.process && (window.process.platform === 'darwin' || window.process.platform === 'linux'));
            const isMacPlatform = !!(typeof window !== 'undefined' && window.process && window.process.platform === 'darwin');
            if (window.electronAPI && window.electronAPI.getAllSettings) {
                const allSettings = await window.electronAPI.getAllSettings();
                if (allSettings) {
                    const s = allSettings as { compilerPath?: string; compilerArgs?: string; runMode?: string };
                    const loadedCompilerArgs = s.compilerArgs || (isMacPlatform ? '-std=c++14 -O2' : '-std=c++14 -O2 -static');
                    this.updateSettings({
                        compilerPath: s.compilerPath || '',
                        compilerArgs: isMacPlatform
                            ? (loadedCompilerArgs as string).replace(/\s-static\b/g, ' ').replace(/\s+/g, ' ').trim()
                            : loadedCompilerArgs,
                        runMode: isIntegratedOnlyPlatform ? 'integrated-terminal' : (s.runMode || 'popup')
                    });
                    logInfo('编译器设置已加载:', this.settings);
                }
            } else {
                logInfo('window.electronAPI 不可用，使用默认编译器设置');
                const savedSettings = localStorage.getItem('oicpp-settings');
                if (savedSettings) {
                    const parsed = JSON.parse(savedSettings);
                    const loadedCompilerArgs = parsed.compilerArgs || (isMacPlatform ? '-std=c++14 -O2' : '-std=c++14 -O2 -static');
                    this.updateSettings({
                        compilerPath: parsed.compilerPath || '',
                        compilerArgs: isMacPlatform
                            ? loadedCompilerArgs.replace(/\s-static\b/g, ' ').replace(/\s+/g, ' ').trim()
                            : loadedCompilerArgs,
                        runMode: isIntegratedOnlyPlatform ? 'integrated-terminal' : (parsed.runMode || 'popup')
                    });
                    logInfo('从本地存储加载编译器设置:', this.settings);
                }
            }
        } catch (error) {
            logError('加载编译器设置失败:', error);
        }
    }

    updateSettings(newSettings: Record<string, unknown>) {
        this.settings = { ...this.settings, ...newSettings };
    }

    async compileCurrentFile(options = {}) {
        if (this.isCompiling) {
            this.showMessage(this.t('message.compilingInProgress', null, '正在编译，请稍候'), 'info');
            return;
        }
        // 必须在任何 await 之前占位，避免 F9 连按并发启动多个编译器写同一输出文件。
        this.isCompiling = true;
        try {
            await this.autoSaveCurrentFile();
            logInfo('compileCurrentFile 被调用，自动保存当前文件');
            await this.loadSettings();
            logInfo('重新加载设置后的编译器设置:', this.settings);

            if (!this.settings.compilerPath) {
                logInfo('编译器路径为空，显示设置提示');
                this.showMessage(this.t('message.setCompilerFirst', null, 'Please configure the compiler first'), 'error');
                this.openCompilerSettings();
                return;
            }

            logInfo('使用编译器路径:', this.settings.compilerPath);

            const currentEditor = window.editorManager?.getCurrentEditor();
            if (!currentEditor) {
                this.showMessage(this.t('message.noOpenFile', null, 'No file is open'), 'error');
                return;
            }

            let filePath = currentEditor.filePath || (currentEditor.getFilePath && currentEditor.getFilePath());
            const content = (currentEditor as { getValue(): string }).getValue();

            logInfo('[编译管理器] 获取到的文件路径:', filePath);
            logInfo('[编译管理器] 文件路径类型:', typeof filePath);
            logInfo('[编译管理器] currentEditor.filePath:', currentEditor.filePath);
            if (!filePath || filePath === 'null' || filePath === 'undefined' || filePath.toString().startsWith('untitled')) {
                logInfo('[编译管理器] 文件路径无效，提示保存文件');
                this.showMessage(this.t('message.saveFileFirst', null, 'Please save the file first'), 'error');
                return;
            }

            if (filePath && typeof filePath === 'string') {
                 const isWin = (typeof window !== 'undefined' && window.process && window.process.platform === 'win32');
                 if (isWin) {
                     filePath = filePath.replace(/\//g, '\\');
                 }
            }

            this.isCompiling = true;
            this.isCompiling = true;
            this.showOutput();
            this.setStatus(this.t('compileOutput.compiling', null, 'Compiling...'));
            this.clearOutput();

            const inputFile = filePath;
            const outputFile = this.getExecutablePath(filePath);

            let compilerArgs = this.settings.compilerArgs;
            const isMacPlatform = !!(typeof window !== 'undefined' && window.process && window.process.platform === 'darwin');
            if (isMacPlatform && /\s-static\b/.test(` ${compilerArgs}`)) {
                compilerArgs = compilerArgs.replace(/\s-static\b/g, ' ').replace(/\s+/g, ' ').trim();
                this.appendOutput('检测到 macOS 平台，已自动移除不兼容参数 -static\n', 'warning');
            }
            if ((options as { forDebug?: boolean }).forDebug) {
                if (!compilerArgs.includes('-g')) {
                    compilerArgs = compilerArgs + ' -g';
                }
                compilerArgs = compilerArgs.replace(/\s*-O[^\s]*/gi, ' ');
                compilerArgs = compilerArgs.replace(/\s+/g, ' ').trim();
                if (!/\b-O0\b/.test(compilerArgs)) {
                    compilerArgs = `${compilerArgs} -O0`.trim();
                }
                compilerArgs = compilerArgs.replace(/-s\b/g, '');
                compilerArgs = compilerArgs.replace(/\s+/g, ' ').trim();
                this.appendOutput(this.t('compileOutput.modeDebug', null, 'Compilation mode: Debug (debug info, optimizations disabled)') + '\n', 'info');
            } else {
                if (!compilerArgs.includes('-g')) {
                    compilerArgs = compilerArgs + ' -g';
                    this.appendOutput(this.t('compileOutput.modeNormal', null, 'Compilation mode: Normal (with debug info)') + '\n', 'info');
                }
            }

            const compileCommand = this.buildCompileCommand(inputFile, outputFile, compilerArgs);

            logInfo(`源文件: ${inputFile}`);
            logInfo(`目标文件: ${outputFile}`);
            logInfo(`编译命令: ${compileCommand}`);

            this.appendOutput(this.t('compileOutput.command', { command: compileCommand }, `Compilation command: ${compileCommand}`) + '\n', 'command');
            this.appendOutput(this.t('compileOutput.targetFile', { file: outputFile }, `Output file: ${outputFile}`) + '\n', 'info');
            this.appendOutput(this.t('compileOutput.compiling', null, 'Compiling...') + '\n', 'info');

            if (typeof require !== 'undefined') {
                try {
                    const { ipcRenderer } = require('electron');
                    const result = await ipcRenderer.invoke('compile-file', {
                        inputFile,
                        outputFile,
                        compilerPath: this.settings.compilerPath,
                        compilerArgs: compilerArgs,
                        workingDirectory: this.getWorkingDirectory(filePath)
                    });
                    this.handleCompileResult(result);
                } catch (error) {
                    this.handleCompileError('IPC 调用失败: ' + (error as { message: string }).message);
                }
            } else {
                this.handleCompileError('Electron 环境不可用');
            }

        } catch (error) {
            logError('编译失败:', error);
            this.handleCompileError((error as { message: string }).message);
        } finally {
            this.isCompiling = false;
        }
    }

    async cloudCompileCurrentFile() {
        let runId: number | null = null;
        try {
            const currentEditor = window.editorManager?.getCurrentEditor();
            if (!currentEditor) {
                this.showMessage(this.t('message.noOpenFile', null, 'No file is open'), 'error');
                return;
            }

            const filePath = currentEditor.filePath || (currentEditor.getFilePath && currentEditor.getFilePath());
            if (!filePath || filePath === 'null' || filePath === 'undefined' || filePath.toString().startsWith('untitled')) {
                this.showMessage(this.t('message.saveFileFirst', null, 'Please save the file first'), 'error');
                return;
            }

            if (!/\.cpp$/i.test(filePath)) {
                this.showMessage(this.t('message.cloudCompileCppOnly', null, 'Cloud compilation currently supports only .cpp files'), 'error');
                return;
            }

            this.shouldRunAfterCompile = false;

            await this.autoSaveCurrentFile();

            const codeContent = (currentEditor as { getValue(): string }).getValue() ?? '';
            const encoder = new TextEncoder();
            const byteLength = encoder.encode(codeContent).length;

            if (byteLength > 20 * 1024) {
                this.showOutput();
                this.clearOutput();
                this.setStatus('云编译失败');
                const sizeText = this.formatByteSize(byteLength);
                this.appendOutput(`代码长度为 ${sizeText}，超出云编译 20KB 限制。`, 'error');
                return;
            }

            runId = ++this.cloudCompileRunId;
            this.cancelCloudCompilationPolling();
            if (this.cloudCompileAbortController) {
                try {
                    this.cloudCompileAbortController.abort();
                } catch (_) {}
            }
            this.cloudCompileAbortController = new AbortController();

            this.isCompiling = true;
            this.isCloudCompiling = true;
            this.cloudCompileTaskId = null;
            this.cloudQueueLastCount = null;
            this.cloudProgressLine = null;
            this.cloudCompileStartTime = Date.now();

            this.showOutput();
            this.clearOutput();
            this.setStatus('正在云编译...');
            this.appendOutput('正在将代码发送至 Linux 云编译服务...', 'info');

            let token = '';
            let loginToken = '';
            try {
                if (window.electronAPI && window.electronAPI.getEncodedToken) {
                    token = await window.electronAPI.getEncodedToken() as string;
                }
                if (window.electronAPI && window.electronAPI.getIdeLoginStatus) {
                    const status = await window.electronAPI.getIdeLoginStatus();
                    loginToken = (status as { loginToken?: string })?.loginToken || '';
                }
            } catch (e) { logWarn('获取编码 token 失败:', e); }

            const payload: { cpp: string; token: string; login_token?: string } = {
                cpp: codeContent,
                token: token || ''
            };

            if (loginToken) {
                payload.login_token = loginToken;
            }

            const response = await fetch(`https://oicppide.com/api/cloudCompilation`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload),
                signal: this.cloudCompileAbortController.signal
            });

            let data: { code?: number; task_id?: string; msg?: string; queueFrontCnt?: number } | null = null;
            try {
                data = await response.json();
            } catch (error) {
                logWarn('解析云编译响应失败:', error);
            }

            if (!data) {
                throw new Error(`云编译服务响应异常 (HTTP ${response.status})`);
            }

            // 等待响应期间可能已经启动了新一轮云编译，旧响应必须丢弃。
            if (runId !== this.cloudCompileRunId) return;

            if (data.code === 200 && data.task_id) {
                this.cloudCompileTaskId = data.task_id;
                this.appendOutput(`云编译任务创建成功，任务编号: ${data.task_id}`, 'info');
                this.setCloudProgressMessage('云编译任务已提交，正在等待排队结果...', 'info');
                this.pollCloudCompilationResult(data.task_id, 0, runId);
                return;
            }

            if (data.code === 400) {
                this.setStatus('云编译失败');
                if (data.msg) {
                    this.appendMultilineOutput(data.msg, 'error');
                }
                this.showMessage(data.msg || '云编译失败：代码长度超出限制', 'error');
                this.resetCloudCompileState();
                return;
            }

            if (data.code === 429) {
                this.setStatus('云编译受限');
                this.appendOutput('云编译请求过于频繁，请稍后再试。', 'warning');
                if (data.msg) {
                    this.appendMultilineOutput(data.msg, 'warning');
                }
                this.showMessage(data.msg || '云编译请求过于频繁，请稍后再试', 'warning');
                this.resetCloudCompileState();
                return;
            }

            const message = data.msg || `云编译服务返回未知状态: ${data.code}`;
            this.setStatus('云编译失败');
            this.appendOutput(message, 'error');
            this.showMessage(message, 'error');
            this.resetCloudCompileState();
        } catch (error) {
            if (runId === null || runId !== this.cloudCompileRunId) {
                return;
            }
            if ((error as { name?: string } | null | undefined)?.name === 'AbortError') {
                this.appendOutput('云编译请求已取消。', 'warning');
            } else {
                const message = (error as { message?: string } | null | undefined)?.message || '云编译请求失败';
                this.setStatus('云编译失败');
                this.appendOutput(message, 'error');
                this.showMessage(message, 'error');
            }
            this.resetCloudCompileState();
        }
    }

    async runCurrentFile() {
        try {
            await this.autoSaveCurrentFile();

            const currentEditor = window.editorManager?.getCurrentEditor();
            if (!currentEditor) {
                this.showMessage(this.t('message.noOpenFile', null, 'No file is open'), 'error');
                return;
            }

            const filePath = currentEditor.filePath || (currentEditor.getFilePath && currentEditor.getFilePath());
            if (!filePath || filePath.startsWith('untitled')) {
                this.showMessage(this.t('message.saveFileFirst', null, 'Please save the file first'), 'error');
                return;
            }

            const executablePath = this.getExecutablePath(filePath);
            logInfo(`检查可执行文件路径: ${executablePath}`);
            
            const exists = await this.checkFileExists(executablePath);
            logInfo(`可执行文件存在性检查结果: ${exists}`);
            
            if (!exists) {
                this.showMessage(this.t('message.compileBeforeRun', { file: executablePath }, `Please compile the program first (not found: ${executablePath})`), 'error');
                return;
            }

            this.isRunning = true;
            this.showOutput();
            this.appendOutput(this.t('compileOutput.startingProgram', { file: executablePath }, `Starting program: ${executablePath}`) + '\n', 'info');
            this.runExecutable(executablePath);

        } catch (error) {
            logError('运行失败:', error);
            this.showMessage(this.t('message.runFailed', { error: (error as { message: string }).message }, `Failed to run: ${(error as { message: string }).message}`), 'error');
        }
    }

    async compileAndRun() {
        try {
            this.shouldRunAfterCompile = true;
            await this.compileCurrentFile();
        } catch (error) {
            logError('编译并运行失败:', error);
            this.shouldRunAfterCompile = false;
        }
    }

    buildCompileCommand(inputFile: string, outputFile: string, customArgs: string | null = null) {
        const args = [
            `"${inputFile}"`,
            customArgs || this.settings.compilerArgs,
            `-o "${outputFile}"`
        ].filter(arg => arg.trim()).join(' ');
        
        return `"${this.settings.compilerPath}" ${args}`;
    }

    getExecutablePath(sourceFile: string): string {
        const isWin = (typeof window !== 'undefined' && window.process && window.process.platform === 'win32');
        
        let normalizedPath = sourceFile;
        if (isWin) {
            normalizedPath = sourceFile.replace(/\//g, '\\');
        } else {
            normalizedPath = sourceFile.replace(/\\/g, '/');
        }

        const sep = isWin ? '\\' : '/';
        const lastSlash = normalizedPath.lastIndexOf(sep);
        const dir = lastSlash >= 0 ? normalizedPath.substring(0, lastSlash) : '';
        const fileName = lastSlash >= 0 ? normalizedPath.substring(lastSlash + 1) : normalizedPath;
        
        const dot = fileName.lastIndexOf('.');
        const nameWithoutExt = dot >= 0 ? fileName.substring(0, dot) : fileName;
        
        const base = (dir ? (dir + (dir.endsWith(sep) ? '' : sep)) : '') + nameWithoutExt;
        return isWin ? base + '.exe' : base;
    }

    getWorkingDirectory(filePath: string): string {
        const lastSlash = filePath.lastIndexOf('/') > filePath.lastIndexOf('\\') ?
            filePath.lastIndexOf('/') : filePath.lastIndexOf('\\');
        return filePath.substring(0, lastSlash);
    }

    async checkFileExists(filePath: string): Promise<boolean> {
        try {
            if (window.electronAPI && window.electronAPI.checkFileExists) {
                return await window.electronAPI.checkFileExists(filePath);
            }

            logWarn('无法检查文件存在性，假设文件存在:', filePath);
            return true;
        } catch (error) {
            logError('检查文件存在性失败:', error);
            return true;
        }
    }

    runExecutable(executablePath: string) {
        if (typeof require !== 'undefined') {
            try {
                const { ipcRenderer } = require('electron') as { ipcRenderer: { invoke(channel: string, ...args: unknown[]): Promise<unknown> } };
                ipcRenderer.invoke('run-executable', {
                    executablePath,
                    workingDirectory: this.getWorkingDirectory(executablePath)
                }).then(result => {
                    this.handleRunResult(result as { mode?: unknown; executablePath?: unknown; [key: string]: unknown } | null | undefined);
                }).catch(error => {
                    this.handleRunError((error as { message?: string }).message || error);
                });
            } catch (error) {
                this.handleRunError('IPC 调用失败: ' + (error as { message: string }).message);
            }
        } else {
            this.handleRunError('Electron API 不可用');
        }
    }

    async pollCloudCompilationResult(taskId: string, attempt = 0, runId = this.cloudCompileRunId) {
        if (runId !== this.cloudCompileRunId) return;
        if (!taskId || !this.isCloudCompiling) return;
        if (attempt >= 300) {
            this.setStatus('云编译超时');
            this.setCloudProgressMessage('云编译等待超时，请稍后再试。', 'error');
            this.appendOutput('云编译等待超时，请稍后重试。', 'error');
            this.showMessage(this.t('message.cloudCompileTimeout', null, 'Cloud compilation timed out. Please try again later.'), 'error');
            this.resetCloudCompileState();
            return;
        }

        try {
            const response = await fetch(`https://oicppide.com/api/getCloudCompilationResult?task_id=${encodeURIComponent(taskId)}`, {
                method: 'GET',
                headers: {
                    'Accept': 'application/json'
                }
            });

            let data: { code?: number; task_id?: string; msg?: string; queueFrontCnt?: number } | null = null;
            try {
                data = await response.json();
            } catch (error) {
                logWarn('解析云编译结果失败:', error);
            }

            if (!data) {
                throw new Error(`云编译服务响应异常 (HTTP ${response.status})`);
            }

            if (runId !== this.cloudCompileRunId) return;

            switch (data.code) {
                case 200:
                    this.updateCloudQueueStatus(data.queueFrontCnt);
                    this.scheduleCloudCompilationPoll(taskId, attempt + 1, runId);
                    break;
                case 201:
                    this.handleCloudCompilationSuccess(data);
                    break;
                case 202:
                    this.handleCloudCompilationFailure(data);
                    break;
                default:
                    throw new Error(data.msg || `云编译服务返回未知状态: ${data.code}`);
            }
        } catch (error) {
            if (attempt + 1 >= 300) {
                const message = `云编译状态查询失败：${(error as { message?: string } | null | undefined)?.message || error}`;
                this.setStatus('云编译失败');
                this.setCloudProgressMessage('云编译状态查询失败，请稍后再试。', 'error');
                this.appendOutput(message, 'error');
                this.showMessage(this.t('message.cloudCompileStatusFailed', null, 'Failed to retrieve cloud compilation status. Please try again later.'), 'error');
                this.resetCloudCompileState();
                return;
            }

            this.appendOutput(`查询云编译状态失败 (${attempt + 1})：${(error as { message?: string } | null | undefined)?.message || error}`, 'warning');
            this.scheduleCloudCompilationPoll(taskId, attempt + 1, runId);
        }
    }

    scheduleCloudCompilationPoll(taskId: string, nextAttempt: number, runId = this.cloudCompileRunId) {
        if (runId !== this.cloudCompileRunId) return;
        this.cancelCloudCompilationPolling();
        this.cloudCompilePollTimer = setTimeout(() => {
            this.pollCloudCompilationResult(taskId, nextAttempt, runId);
        }, 2000);
    }

    updateCloudQueueStatus(queueFrontCnt: unknown) {
        if (!this.isCloudCompiling) return;
        if (typeof queueFrontCnt === 'number' && queueFrontCnt >= 0) {
            this.setStatus(`云编译排队中 (前方 ${queueFrontCnt} 人)`);
            if (this.cloudQueueLastCount !== queueFrontCnt) {
                this.setCloudProgressMessage(`云编译排队中，前方还有 ${queueFrontCnt} 人。`, 'info');
                this.cloudQueueLastCount = queueFrontCnt;
            }
        } else {
            this.setStatus('云编译排队中...');
            this.setCloudProgressMessage('云编译排队中，请稍候...', 'info');
            this.cloudQueueLastCount = null;
        }
    }

    setCloudProgressMessage(text: string, type = 'info') {
        if (!text) return;
        if (!this.compileOutput) this.createCompileOutputWindow();
        if (!this.compileOutput) return;
        if (!this.cloudProgressLine || !this.cloudProgressLine.parentElement) {
            this.cloudProgressLine = this.appendOutput(text, type);
        } else {
            this.cloudProgressLine.className = `output-line output-${type}`;
            this.cloudProgressLine.textContent = text;
        }
    }

    handleCloudCompilationSuccess(data: { msg?: unknown; [key: string]: unknown }) {
        const duration = this.cloudCompileStartTime ? ((Date.now() - this.cloudCompileStartTime) / 1000).toFixed(2) : null;
        const status = duration ? `云编译成功 (${duration}s)` : '云编译成功';
        this.setStatus(status);
        this.setCloudProgressMessage('云编译完成，结果：通过。', 'success');
        this.appendOutput('云编译通过!', 'success');
        if (data.msg) {
            this.appendOutput('编译器输出:', 'info');
            this.appendMultilineOutput(data.msg, 'info');
        }
        this.resetCloudCompileState();
    }

    handleCloudCompilationFailure(data: { msg?: unknown; [key: string]: unknown }) {
        const duration = this.cloudCompileStartTime ? ((Date.now() - this.cloudCompileStartTime) / 1000).toFixed(2) : null;
        const status = duration ? `云编译失败 (${duration}s)` : '云编译失败';
        this.setStatus(status);
        this.setCloudProgressMessage('云编译失败，请查看下方错误信息。', 'error');
        this.appendOutput('云编译失败!', 'error');
        if (data.msg) {
            this.appendOutput('编译错误信息:', 'error');
            this.appendMultilineOutput(data.msg, 'error');
        }
        this.resetCloudCompileState();
    }

    appendMultilineOutput(message: unknown, type = 'info') {
        if (!message) return;
        const lines = String(message).split(/\r?\n/);
        lines.forEach(line => {
            if (line.trim().length > 0) {
                this.appendOutput(line, type);
            }
        });
    }

    cancelCloudCompilationPolling() {
        if (this.cloudCompilePollTimer) {
            clearTimeout(this.cloudCompilePollTimer);
            this.cloudCompilePollTimer = null;
        }
    }

    resetCloudCompileState() {
        this.cancelCloudCompilationPolling();
        this.isCompiling = false;
        this.isCloudCompiling = false;
        this.cloudCompileTaskId = null;
        this.cloudCompileAbortController = null;
        this.cloudQueueLastCount = null;
        this.cloudCompileStartTime = null;
    }

    formatByteSize(bytes: number): string {
        if (bytes < 1024) return `${bytes} 字节`;
        const kb = bytes / 1024;
        if (kb < 1024) {
            return kb >= 100 ? `${Math.round(kb)} KB` : `${kb.toFixed(2)} KB`;
        }
        const mb = kb / 1024;
        return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(2)} MB`;
    }

    extractFileName(filePath: string): string {
        if (!filePath) return '';
        const segments = filePath.split(/[\\/]/);
        return segments.pop() || '';
    }

    switchOutputPane(pane: string) {
        if (!this.compileOutput) this.createCompileOutputWindow();
        if (!this.compileOutput) return;
        let target = pane === 'analysis' ? 'analysis' : 'raw';
        if (target === 'analysis' && (!this.analysisAvailable || !this.isSmartAnalysisEnabled())) {
            target = 'raw';
        }
        this.activePane = target;

        const panes = this.compileOutput.querySelectorAll('.compile-pane');
        panes.forEach((p) => {
            const isActive = p.dataset.pane === target;
            p.classList.toggle('active', isActive);
            if (isActive) {
                p.removeAttribute('aria-hidden');
            } else {
                p.setAttribute('aria-hidden', 'true');
            }
        });

        this.tabButtons.forEach((btn) => {
            const isActive = btn.dataset.pane === target;
            btn.classList.toggle('active', isActive);
            btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
        });

        if (target === 'analysis' && this.analysisList) {
            this.analysisList.scrollTop = 0;
        }
    }

    updateAnalysisVisibility() {
        const analysisEnabled = this.isSmartAnalysisEnabled();
        const shouldShowAnalysis = analysisEnabled && this.analysisAvailable;
        const toolbar = this.compileOutput?.querySelector('.compile-output-toolbar') as HTMLElement;
        if (toolbar) {
            toolbar.style.display = analysisEnabled ? '' : 'none';
        }
        const analysisBtn = this.tabButtons.find((btn) => btn.dataset.pane === 'analysis');
        if (analysisBtn) {
            analysisBtn.style.display = shouldShowAnalysis ? '' : 'none';
        }
        if (this.analysisHint) {
            this.analysisHint.style.display = shouldShowAnalysis ? '' : 'none';
        }

        if (!shouldShowAnalysis && this.activePane === 'analysis') {
            this.switchOutputPane('raw');
        }
    }

    isSmartAnalysisEnabled() {
        const language = window.i18n?.getCurrentLanguage?.() || document.documentElement.lang || 'zh-cn';
        return String(language).toLowerCase().startsWith('zh');
    }

    setAnalysisEmptyState(isEmpty: boolean) {
        if (this.analysisEmptyState) {
            this.analysisEmptyState.style.display = isEmpty ? '' : 'none';
        }
        if (this.analysisList) {
            this.analysisList.style.display = isEmpty ? 'none' : 'block';
        }
        this.analysisHasContent = !isEmpty;
        this.analysisAvailable = !isEmpty;
        this.updateAnalysisVisibility();
    }

    renderSmartAnalysis(payload = {}) {
        if (!this.analysisList) this.createCompileOutputWindow();
        if (!this.analysisList) return false;

        if (!this.isSmartAnalysisEnabled()) {
            this.analysisList.innerHTML = '';
            this.setAnalysisEmptyState(true);
            return false;
        }

        this.analysisList.innerHTML = '';
        const items = this.buildAnalysisItems(payload);

        if (!items.length) {
            this.setAnalysisEmptyState(true);
            this.analysisAvailable = false;
            this.updateAnalysisVisibility();
            return false;
        }

        this.setAnalysisEmptyState(false);
        this.analysisAvailable = true;
        this.updateAnalysisVisibility();

        items.forEach((item) => {
            const card = document.createElement('div');
            card.className = `analysis-card severity-${item.severity || 'info'}`;

            const header = document.createElement('div');
            header.className = 'analysis-card-header';

            const badge = document.createElement('span');
            badge.className = `analysis-badge severity-${item.severity || 'info'}`;
            badge.textContent = item.severity === 'warning' ? '警告' : (item.severity === 'error' ? '错误' : '提示');

            const location = document.createElement('span');
            location.className = 'analysis-location';
            location.textContent = item.location || '位置未知';

            header.appendChild(badge as Node);
            header.appendChild(location as Node);

            const message = document.createElement('div');
            message.className = 'analysis-message';
            message.textContent = item.message || '';

            const hint = document.createElement('div');
            hint.className = 'analysis-hint';
            hint.textContent = item.hint || '暂无更详细的提示，可查看原始输出。';

            card.appendChild(header as Node);
            card.appendChild(message as Node);
            card.appendChild(hint as Node);

            if (item.suggestion) {
                const suggestion = document.createElement('div');
                suggestion.className = 'analysis-suggestion';
                suggestion.textContent = item.suggestion;
                card.appendChild(suggestion as Node);
            }

            (this.analysisList as HTMLElement).appendChild(card as Node);
        });

        return true;
    }

    showCurrentEditorProblems() {
        try {
            if (typeof monaco === 'undefined' || !monaco.editor) return false;
            const editor = window.editorManager?.getCurrentEditor?.();
            const model = editor?.getModel ? (editor.getModel() as { uri?: { fsPath?: string; path?: string } }) : null;
            if (!model) return false;

            const markers = monaco.editor.getModelMarkers
                ? monaco.editor.getModelMarkers({ resource: model.uri })
                : [];

            const diagnostics = markers.map((marker) => ({
                severity: marker.severity === monaco.MarkerSeverity.Warning
                    ? 'warning'
                    : (marker.severity === monaco.MarkerSeverity.Info ? 'note' : 'error'),
                message: marker.message || '',
                raw: marker.message || '',
                file: editor?.filePath || model.uri?.fsPath || model.uri?.path || '',
                line: marker.startLineNumber || 1,
                column: marker.startColumn || 1
            }));

            const rendered = this.renderSmartAnalysis({ diagnostics });

            // 确保编译面板可见
            if (!this.compileOutput) {
                this.createCompileOutputWindow();
            }
            this.showOutput();
            this.analysisAvailable = rendered;
            this.updateAnalysisVisibility();
            this.switchOutputPane(rendered ? 'analysis' : 'raw');

            return rendered;
        } catch (err) {
            logWarn('显示当前编辑器问题失败:', err);
            return false;
        }
    }

    buildAnalysisItems(payload = {} as { diagnostics?: unknown[]; errors?: unknown[]; warnings?: unknown[]; stderr?: string; stdout?: string }) {
        const items: Array<{ severity: string; location: string; message: string; hint: string; suggestion?: string }> = [];
        const seen = new Set<string>();

        const diagnostics = Array.isArray(payload.diagnostics) ? payload.diagnostics : [];
        diagnostics.forEach((diag) => {
            const d = diag as { raw?: string; message?: string; file?: string; line?: number | string; column?: number | string; severity?: string };
            const rawMsg = d.raw || d.message || '';
            const hint = this.buildHintFromMessage(rawMsg);
            const translated = this.translateMessage(rawMsg);
            const locationParts: string[] = [];
            if (d.file) {
                locationParts.push(this.extractFileName(d.file));
            }
            if (d.line) {
                locationParts.push(`行 ${d.line}`);
            }
            if (d.column) {
                locationParts.push(`列 ${d.column}`);
            }
            const location = locationParts.join(' · ') || '位置未知';
            const key = `${location}|${d.message || d.raw}|${d.severity}`;
            if (seen.has(key)) return;
            seen.add(key);
            items.push({
                severity: d.severity === 'warning' ? 'warning' : (d.severity === 'error' ? 'error' : 'info'),
                location,
                message: rawMsg || '未知信息',
                hint: translated || hint.title,
                suggestion: hint.suggestion
            });
        });

        const rawLines = [...(payload.errors || []), ...(payload.warnings || [])];
        rawLines.forEach((line) => {
            const diag = this.parseLineToDiagnostic(line);
            const hint = this.buildHintFromMessage(diag.message);
            const translated = this.translateMessage(diag.message);
            const key = `${diag.location}|${diag.message}|${diag.severity}`;
            if (seen.has(key)) return;
            seen.add(key);
            items.push({
                severity: diag.severity,
                location: diag.location || (window.i18n ? window.i18n.t('compileOutput.title') : 'Compile Output'),
                message: diag.message,
                hint: translated || hint.title,
                suggestion: hint.suggestion
            });
        });

        if (!items.length && (payload.stderr || payload.stdout)) {
            const text = (payload.stderr || payload.stdout || '').trim();
            if (text) {
                const hint = this.buildHintFromMessage(text);
                items.push({
                    severity: 'error',
                    location: window.i18n ? window.i18n.t('compileOutput.title') : 'Compile Output',
                    message: this.translateMessage(text),
                    hint: hint.title,
                    suggestion: hint.suggestion
                });
            }
        }

        return items.slice(0, 50);
    }

    buildHintFromMessage(message = '') {
        const lower = String(message).toLowerCase();

        if (/expected\s+'?;/.test(message)) {
            return {
                title: '疑似缺少分号',
                suggestion: '在提示行或上一行末尾补一个分号 ; ，或检查语句是否提前换行。'
            };
        }

        if (/expected\s+['"`]?\)/i.test(message) || /expected\s+['"`]?\}/i.test(message) || /expected\s+['"`]?\]/i.test(message)) {
            return {
                title: '疑似缺少括号/花括号',
                suggestion: '检查成对的 (), {}, [] 是否匹配，尤其是 if/for/while 或函数声明的位置。'
            };
        }

        if (/no such file or directory/.test(lower)) {
            const compilerPath = typeof this.settings?.compilerPath === 'string' ? this.settings.compilerPath.trim() : '';
            return {
                title: compilerPath ? '包含的文件没找到' : '包含的文件没找到，请先设置编译器路径',
                suggestion: compilerPath
                    ? '确认 #include 的头文件路径是否正确，或源文件/编译器路径中是否包含空格导致识别失败。'
                    : '请先设置编译器路径，然后再确认 #include 的头文件路径是否正确。'
            };
        }

        if (/was not declared in this scope/.test(lower)) {
            return {
                title: '标识符未声明',
                suggestion: '检查变量/函数是否拼写错误、是否在使用前声明，或需要添加对应的头文件。'
            };
        }

        if (/redefinition of/.test(lower) || /has a previous declaration/.test(lower)) {
            return {
                title: '重复定义',
                suggestion: '同名的函数或变量被重复定义。检查是否在多个文件或多次包含头文件时缺少 include guard。'
            };
        }

        if (/cannot open output file/.test(lower) && (/permission denied/.test(lower) || /access is denied/.test(lower))) {
            return {
                title: '链接器无法写入输出文件',
                suggestion: '目标可执行文件可能正被运行或被占用。先关闭已打开的程序/终端窗口，再重新编译。'
            };
        }

        if (/undefined reference to [`'"]?main/.test(lower)) {
            return {
                title: '缺少 main 函数',
                suggestion: '确认是否正确定义了 int main() 函数，或文件是否保存为 C++ 源文件后再编译。'
            };
        }

        if (/undefined reference/.test(lower)) {
            return {
                title: '链接到未定义的符号',
                suggestion: '对应的函数/变量未实现或缺少链接的库。检查函数是否写错、源文件是否编译、或需补充链接参数。'
            };
        }

        if (/expected (class|struct|union)/i.test(lower)) {
            return {
                title: '类型/声明不完整',
                suggestion: '可能缺少头文件或写错模板语法，检查该行前后的类型声明和模板尖括号。'
            };
        }

        if (/control reaches end of non-void function/i.test(lower)) {
            return {
                title: '非 void 函数缺少返回值',
                suggestion: '确保每个分支都返回值，或将函数声明改为 void。'
            };
        }

        if (/maybe uninitialized/i.test(lower)) {
            return {
                title: '变量可能未初始化',
                suggestion: '在使用前给变量赋初值，或在所有分支中确保赋值。'
            };
        }

        return {
            title: '查看原始输出获取更多细节',
            suggestion: '跳转到对应行查看上下文，必要时打开原始输出获取完整信息。'
        };
    }

    translateMessage(message = '') {
        const text = String(message);
        if (/no such file or directory/.test(text)) {
            const compilerPath = typeof this.settings?.compilerPath === 'string' ? this.settings.compilerPath.trim() : '';
            return compilerPath
                ? '包含的文件没找到，请检查头文件路径是否正确。'
                : '包含的文件没找到，请先设置编译器路径，再检查 #include 的头文件路径是否正确。';
        }
        if (/expected\s+['"`]?;/.test(text) || /expected\s+['"`]?;\s+or/.test(text)) {
            return '可能缺少分号或冒号，检查报错位置前一行是否遗漏 ; 或语句被截断。';
        }
        const expectedBefore = text.match(/expected\s+(.+?)\s+before\s+(.+)/i);
        if (expectedBefore) {
            return `可能缺少 ${expectedBefore[1]}，编译器提示它应在 ${expectedBefore[2]} 之前出现。看看这一行前的语法是否写完整。`;
        }
        const notDeclared = text.match(/(.+?)\s+was not declared in this scope/i);
        if (notDeclared) {
            const name = notDeclared[1].replace(/[`'"\s]/g, '').trim();
            const suggest = (text.match(/did you mean\s+['"`]?(\w+)/i) || [])[1];
            if (name) {
                const suffix = suggest ? `，可能想写 ${suggest}` : '';
                return `未声明的标识符 ${name}${suffix}。检查拼写、是否包含对应头文件，或命名空间是否正确。`;
            }
            return '存在未声明的标识符。检查拼写、包含的头文件或作用域。';
        }
        return text;
    }

    parseLineToDiagnostic(line: unknown) {
        const raw = typeof line === 'string' ? line : this._stringifyError(line);
        if (!raw) {
            return { severity: 'info', location: '', message: '' };
        }

        const m = String(raw).match(/^(.+?):(\d+):(?:(\d+):)?\s*(fatal error|error|warning|note):\s*(.+)$/i);
        if (m) {
            const [, file, lineNum, colNum, sevRaw, msg] = m;
            const severity = /warning/i.test(sevRaw) ? 'warning' : (/error/i.test(sevRaw) || /fatal/i.test(sevRaw) ? 'error' : 'info');
            const locationParts = [] as unknown[];
            if (file) locationParts.push(this.extractFileName(file));
            if (lineNum) locationParts.push(`行 ${parseInt(lineNum, 10)}`);
            if (colNum) locationParts.push(`列 ${parseInt(colNum, 10)}`);
            return {
                severity,
                location: locationParts.join(' · '),
                message: msg?.trim() || raw,
                file,
                line: lineNum ? parseInt(lineNum, 10) : undefined,
                column: colNum ? parseInt(colNum, 10) : undefined
            };
        }

        const severity = /warning/i.test(raw) ? 'warning' : (/error|fatal/i.test(raw) ? 'error' : 'info');
        return {
            severity,
            location: '',
            message: raw
        };
    }

    handleCompileResult(result: { success?: unknown; warnings?: string[]; errors?: unknown[]; executablePath?: string; diagnostics?: unknown; [key: string]: unknown }) {
        this.isCompiling = false;
        
            if (result.success) {
            this.setStatus(this.t('compileOutput.successSimple', null, 'Compilation successful'));
            this.appendOutput(this.t('compileOutput.successSimple', null, 'Compilation successful') + '!\n', 'success');
            
            if (result.warnings && result.warnings.length > 0) {
                this.appendOutput(this.t('compileOutput.warningCount', { count: result.warnings.length }, `Found ${result.warnings.length} warnings:`) + '\n', 'warning');
                    result.warnings.forEach(warning => {
                        this.appendOutput(`${warning}\n`, 'warning');
                    });
            }

                if (window.editorManager && window.editorManager.clearDiagnostics) {
                    window.editorManager.clearDiagnostics();
                }

            window.dispatchEvent(new CustomEvent('compile-success', {
                detail: { result }
            }));

            if (this.shouldRunAfterCompile) {
                this.shouldRunAfterCompile = false;
                this.runCurrentFile();
            }
            } else {
            this.setStatus(this.t('compileOutput.failSimple', null, 'Compilation failed'));
            this.appendOutput(this.t('compileOutput.failSimple', null, 'Compilation failed') + '!\n', 'error');
            this.shouldRunAfterCompile = false;
            
            if (result.errors && result.errors.length > 0) {
                this.appendOutput(this.t('compileOutput.errorInfo', null, 'Error information:') + '\n', 'error');
                result.errors.forEach(error => {
                    this.appendOutput(`${this._stringifyError(error)}\n`, 'error');
                });
            }

                if (result.diagnostics && window.editorManager && window.editorManager.applyDiagnostics) {
                    window.editorManager.applyDiagnostics(result.diagnostics as unknown[]);
                }

            window.dispatchEvent(new CustomEvent('compile-error', {
                detail: { result }
            }));
        }

        const hasIssues = (result.errors && result.errors.length > 0) || (result.warnings && result.warnings.length > 0);
        const analysisRendered = this.renderSmartAnalysis({
            diagnostics: result.diagnostics,
            errors: result.errors,
            warnings: result.warnings,
            stderr: result.stderr,
            stdout: result.stdout
        });

        if (hasIssues && analysisRendered && this.analysisAvailable) {
            this.switchOutputPane('analysis');
        } else {
            this.switchOutputPane('raw');
        }
    }

    handleCompileError(error: unknown) {
        this.isCompiling = false;
        // “编译并运行”在失败后不能把标记留给下一次普通编译。
        this.shouldRunAfterCompile = false;
        this.setStatus(this.t('compileOutput.failSimple', null, 'Compilation failed'));
        const msg = this._stringifyError(error);
        this.appendOutput(`${this.t('compileOutput.failSimple', null, 'Compilation failed')}: ${msg}\n`, 'error');

        this.renderSmartAnalysis({ errors: [msg] });
        if (this.analysisHasContent && this.analysisAvailable) {
            this.switchOutputPane('analysis');
        }
        
        window.dispatchEvent(new CustomEvent('compile-error', {
            detail: { error }
        }));
    }

    showExternalCompileResult(result = {} as { success?: boolean; stdout?: string; stderr?: string; errors?: unknown[]; warnings?: unknown[]; diagnostics?: unknown[] }, options = {} as { title?: string }) {
        const title = options.title || '样例编译';
        this.showOutput();
        this.clearOutput();

        const success = !!result.success;
        this.setStatus(success ? `${title}成功` : `${title}失败`);

        if (result.stdout) {
            this.appendOutput(this.t('compileOutput.standardOutput', null, 'Standard output:') + '\n', 'info');
            this.appendOutput(`${result.stdout}\n`, 'info');
        }

        if (result.stderr) {
            this.appendOutput(this.t('compileOutput.standardError', null, 'Standard error:') + '\n', 'error');
            this.appendOutput(`${result.stderr}\n`, 'error');
        }

        if (result.errors && result.errors.length > 0) {
            this.appendOutput(this.t('compileOutput.errorInfo', null, 'Error information:') + '\n', 'error');
            result.errors.forEach((err) => {
                this.appendOutput(`${this._stringifyError(err)}\n`, 'error');
            });
        }

        if (result.warnings && result.warnings.length > 0) {
            this.appendOutput(this.t('compileOutput.warningCount', { count: result.warnings.length }, `Found ${result.warnings.length} warnings:`) + '\n', 'warning');
            result.warnings.forEach((warning) => {
                this.appendOutput(`${warning}\n`, 'warning');
            });
        }

        const analysisRendered = this.renderSmartAnalysis({
            diagnostics: result.diagnostics,
            errors: result.errors,
            warnings: result.warnings,
            stderr: result.stderr,
            stdout: result.stdout
        });

        if (!success && analysisRendered && this.analysisAvailable) {
            this.switchOutputPane('analysis');
        } else {
            this.switchOutputPane('raw');
        }
    }

    handleRunResult(result: { mode?: unknown; executablePath?: unknown; [key: string]: unknown } | null | undefined) {
        this.isRunning = false;
        if (result && result.mode === 'integrated-terminal') {
            this.runInIntegratedTerminal(result);
            return;
        }
        if ((result as { success?: unknown }).success) {
            const message = this.t('compileOutput.programStartedNewWindow', null, 'Program started in a new window');
            this.appendOutput(message + '\n', 'success');
            this.showMessage(message, 'success');
        }
        logInfo('程序运行完成:', result);
    }

    async runInIntegratedTerminal(result: { executablePath?: unknown; [key: string]: unknown }) {
        try {
            const executablePath = String(result?.executablePath || '').trim();
            if (!executablePath) {
                throw new Error('缺少可执行文件路径');
            }

            const app = window.oicppApp;
            if (!app || typeof app.openIntegratedTerminalAndRunExecutable !== 'function') {
                throw new Error('内置终端组件未就绪');
            }

            await app.openIntegratedTerminalAndRunExecutable(executablePath, {
                workingDirectory: result?.workingDirectory || undefined
            });

            this.hideOutput();
            const message = this.t('compileOutput.programStartedIntegratedTerminal', null, 'Program started in the integrated terminal');
            this.appendOutput(message + '\n', 'success');
            this.showMessage(message, 'success');
            logInfo('程序运行完成(内置终端):', result);
        } catch (error) {
            this.handleRunError((error as { message?: string } | null | undefined)?.message || error);
        }
    }

    handleRunError(error: unknown) {
        this.isRunning = false;
        this.appendOutput(`运行错误: ${error}\n`, 'error');
        this.showMessage(this.t('message.runError', { error }, `Run error: ${error}`), 'error');
    }

    showOutput() {
        if (!this.compileOutput) this.createCompileOutputWindow();
        if (!this.compileOutput) return;
        this.compileOutput.classList.remove('hidden');
        setTimeout(() => {
            if (!this.compileOutput) return;
            this.compileOutput.classList.add('show');
        }, 10);

        this.updateAnalysisVisibility();
    }

    hideOutput() {
        if (!this.compileOutput) return;
        this.compileOutput.classList.remove('show');
        setTimeout(() => {
            if (!this.compileOutput) return;
            this.compileOutput.classList.add('hidden');
        }, 300);
    }

    clearOutput() {
        if (!this.compileOutput) this.createCompileOutputWindow();
        if (!this.compileOutput) return;
        const outputText = this.compileOutput.querySelector('.compile-output-text');
        if (outputText) {
            outputText.innerHTML = '';
        }
        if (this.analysisList) {
            this.analysisList.innerHTML = '';
        }
        this.setAnalysisEmptyState(true);
        this.analysisAvailable = false;
        this.updateAnalysisVisibility();
        this.switchOutputPane('raw');
        this.cloudProgressLine = null;
        this.cloudQueueLastCount = null;
    }

    appendOutput(text: unknown, type = 'info') {
        if (!this.compileOutput) this.createCompileOutputWindow();
        if (!this.compileOutput) return null;
        const outputText = this.compileOutput.querySelector('.compile-output-text');
        let line: HTMLElement | null = null;
        if (outputText) {
            line = document.createElement('div');
            line.className = `output-line output-${type}`;
            line.textContent = text as string;
            try {
                const m = String(text).match(/^(.+?):(\d+):(?:(\d+):)?\s*(fatal error|error|warning|note):\s*(.+)$/i);
                if (m) {
                    line.classList.add('output-link');
                    line.style.cursor = 'pointer';
                    line.addEventListener('click', async () => {
                        const [, file, lineNum, colNum] = m;
                        const ln = parseInt(lineNum, 10) || 1;
                        const cn = colNum ? parseInt(colNum, 10) : 1;
                        const revealIn = (editor: EditorLike | null | undefined) => {
                            if (!editor || !editor.revealLineInCenter) return;
                            try { (editor.revealLineInCenter as (line: number) => void)(ln); } catch { }
                            try { (editor.setPosition as (p: { lineNumber: number; column: number }) => void)({ lineNumber: ln, column: cn }); } catch { }
                        };
                        const currentEditor = window.editorManager?.getCurrentEditor?.();
                        const norm = (p: unknown): string => String(p || '').replace(/\\/g, '/');
                        const currentPath = norm(currentEditor?.filePath || currentEditor?.getFilePath?.() || '');
                        const targetPath = norm(file);
                        const sameFile = !!currentPath && (
                            currentPath === targetPath ||
                            currentPath.endsWith('/' + targetPath.split('/').pop()) ||
                            targetPath.endsWith('/' + currentPath.split('/').pop())
                        );
                        if (sameFile) {
                            revealIn(currentEditor);
                            return;
                        }
                        // 跨文件错误：先打开错误所属文件，再定位。
                        try {
                            const content = await window.electronAPI?.readFileContent?.(file);
                            if (typeof content === 'string') {
                                const name = targetPath.split('/').pop() || file;
                                await window.tabManager?.openFile?.(name, content, false, file);
                                revealIn(window.editorManager?.getCurrentEditor?.());
                                return;
                            }
                        } catch (e) {
                            logWarn('[编译输出] 打开错误文件失败:', e);
                        }
                        revealIn(currentEditor);
                    });
                }
            } catch {}
            outputText.appendChild(line as Node);
            outputText.scrollTop = outputText.scrollHeight;
        }

        return line;
    }

    setStatus(status: string) {
        if (!this.compileOutput) this.createCompileOutputWindow();
        if (!this.compileOutput) return;

        const statusElement = this.compileOutput.querySelector('.compile-status');
        if (statusElement) {
            statusElement.textContent = status;
        }
    }

    showMessage(message: unknown, type = 'info') {
        const messageDiv = document.createElement('div');
        messageDiv.className = `message-popup message-${type}`;
        messageDiv.textContent = message as string;
        
        document.body.appendChild(messageDiv as Node);
        
        setTimeout(() => {
            messageDiv.classList.add('show');
        }, 10);
        
        setTimeout(() => {
            messageDiv.classList.remove('show');
            setTimeout(() => {
                if (messageDiv.parentElement) {
                    messageDiv.parentElement.removeChild(messageDiv as Node);
                }
            }, 300);
        }, 3000);
    }

    _stringifyError(err: unknown): string {
        try {
            if (!err) return '未知错误';
            if (typeof err === 'string') return err;
            if (err instanceof Error) return err.message || err.toString();
            if ((err as { detail?: unknown }).detail) return this._stringifyError((err as { detail?: unknown }).detail);
            if ((err as { result?: unknown }).result) {
                const r = (err as { result: Record<string, unknown> }).result;
                if (Array.isArray(r.errors) && r.errors.length) return (r.errors as string[]).join('\n');
                if (typeof r.stderr === 'string' && r.stderr.trim()) return r.stderr;
                if (typeof r.stdout === 'string' && r.stdout.trim()) return r.stdout;
                if (typeof r.message === 'string') return r.message;
            }
            if (typeof (err as { error?: unknown }).error === 'string') return (err as { error: string }).error;
            if ((err as { error?: unknown }).error) return this._stringifyError((err as { error?: unknown }).error);
            if (typeof (err as { message?: unknown }).message === 'string') return (err as { message: string }).message;
            return JSON.stringify(err);
        } catch (_) {
            try { return String(err); } catch { return '未知错误'; }
        }
    }

    async autoSaveCurrentFile() {
        try {
            const currentEditor = window.editorManager?.getCurrentEditor();
            if (!currentEditor) {
                logInfo('[自动保存] 没有当前编辑器');
                return;
            }

            const filePath = currentEditor.filePath || (currentEditor.getFilePath && currentEditor.getFilePath());
            if (!filePath || filePath.startsWith('untitled')) {
                logInfo('[自动保存] 文件未保存或为临时文件，跳过自动保存');
                return;
            }

            const content = (currentEditor as { getValue(): string | null | undefined }).getValue();
            if (content === null || content === undefined) {
                logInfo('[自动保存] 无法获取文件内容');
                return;
            }

            if (window.tabManager) {
                const fileName = filePath.split(/[\\/]/).pop() as string;
                const tab = window.tabManager.getTabByFileName && (window.tabManager.getTabByFileName(fileName) as { modified?: boolean });
                if (tab && !tab.modified) {
                    logInfo('[自动保存] 文件未修改，跳过保存');
                    return;
                }
            }

            logInfo('[自动保存] 开始保存文件:', filePath);
            
            if (window.electronAPI && window.electronAPI.saveFile) {
                await window.electronAPI.saveFile(filePath, content);
                logInfo('[自动保存] 文件保存成功');
                
                if (window.tabManager) {
                    const fileName = filePath.split(/[\\/]/).pop() as string;
                    if (window.tabManager.markTabAsSaved) {
                        window.tabManager.markTabAsSaved(fileName);
                    }
                    if (window.tabManager.markTabAsSavedByUniqueKey) {
                        window.tabManager.markTabAsSavedByUniqueKey(filePath);
                    }
                }
            } else {
                logWarn('[自动保存] electronAPI 不可用');
            }
        } catch (error) {
            logError('[自动保存] 保存文件失败:', error);
        }
    }

    openCompilerSettings() {
        if (typeof require !== 'undefined') {
            try {
                const { ipcRenderer } = require('electron') as { ipcRenderer: { invoke(channel: string, ...args: unknown[]): Promise<unknown> } };
                ipcRenderer.invoke('open-compiler-settings').catch(error => {
                    logError('打开编译器设置失败:', error);
                });
            } catch (error) {
                logError('IPC 调用失败:', error);
            }
        } else {
            logWarn('Electron API 不可用，无法打开编译器设置');
        }
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = CompilerManager;
} else {
    window.CompilerManager = CompilerManager;
}

