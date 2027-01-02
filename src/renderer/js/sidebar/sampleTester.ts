interface SampleResult {
    status?: string | undefined;
    output?: string | undefined;
    rawOutput?: string | undefined;
    expectedOutput?: string | undefined;
    stderr?: string | undefined;
    spjOutput?: string | undefined;
    time?: number | undefined;
    memoryBytes?: number | undefined;
    outputSizeBytes?: number | undefined;
    outputExpanded?: boolean | undefined;
    outputTruncated?: boolean | undefined;
    usedSpj?: boolean | undefined;
    interactive?: boolean | undefined;
    contestantExitCode?: number | null | undefined;
    graderExitCode?: number | null | undefined;
    [key: string]: unknown;
}

interface Sample {
    id: number;
    title?: string;
    input?: string;
    output?: string;
    timeLimit?: number;
    memoryLimit?: number;
    showInput?: boolean;
    showOutput?: boolean;
    inputType?: 'userinput' | 'file';
    outputType?: 'userinput' | 'file';
    freopenInputFile?: string;
    freopenOutputFile?: string;
    useTestlib?: boolean;
    spjPath?: string;
    type?: string;
    result?: SampleResult | null;
    [key: string]: unknown;
}

class SampleTester {
    samples: Sample[];
    currentFile: string | null;
    samplesFilePath: string | null;
    nextId: number;
    mainCompileCache: { key: string | null; executablePath: string | null };
    spjCompileCache: { key: string | null; executablePath: string | null };
    graderCompileCache: { key: string | null; executablePath: string | null };
    spjTempFiles: Set<string>;
    spjTempSequence: number;
    interactiveTempSequence: number;
    deferSpjTempCleanup: boolean;
    isRunningAll: boolean;
    isOperating: boolean;
    editorChangeInterval: ReturnType<typeof setInterval> | null;
    statusFilter: string | null;
    globalSettings: {
        useTestlib: boolean;
        useInteractive: boolean;
        spjPath: string;
        graderPath: string;
        freopenInputFile: string;
        freopenOutputFile: string;
        defaultTimeLimit: number;
        defaultMemoryLimit: number;
        [key: string]: unknown;
    };
    globalSettingsPanelHeight: number | null;
    globalSettingsCollapsed: boolean;
    constructor() {
        this.samples = [];
        this.currentFile = null;
        this.samplesFilePath = null;
        this.nextId = 1;
        this.mainCompileCache = {
            key: null,
            executablePath: null
        };
        this.spjCompileCache = {
            key: null,
            executablePath: null
        };
        this.graderCompileCache = {
            key: null,
            executablePath: null
        };
        this.spjTempFiles = new Set();
        this.spjTempSequence = 0;
        this.interactiveTempSequence = 0;
        this.deferSpjTempCleanup = false;
        this.isRunningAll = false;
        this.isOperating = false;
        this.editorChangeInterval = null;
        this.statusFilter = null;
        this.globalSettings = {
            useTestlib: false,
            useInteractive: false,
            spjPath: '',
            graderPath: '',
            freopenInputFile: '',
            freopenOutputFile: '',
            defaultTimeLimit: 1000,
            defaultMemoryLimit: 0
        };
        this.globalSettingsPanelHeight = this.loadGlobalSettingsPanelHeight();
        this.globalSettingsCollapsed = true;
        try {
            this.globalSettingsCollapsed = window.localStorage?.getItem('oicpp.sampleTester.globalSettingsCollapsed') !== 'false';
        } catch (_) {}

        this.setupEventListeners();

        try {
            if (window.electronAPI && window.electronAPI.onSampleTesterCreateProblem) {
                window.electronAPI.onSampleTesterCreateProblem((data) => {
                    try {
                        logInfo('[样例测试器] 收到外部 createNewProblem:', data?.problemName);
                        if (!data || !Array.isArray(data.samples) || data.samples.length === 0) return;
                        const workspacePathRaw = (window.sidebarManager?.panels?.files as { workspacePath?: string } | undefined)?.workspacePath;
                        const workspacePath = typeof workspacePathRaw === 'string' ? workspacePathRaw : null;
                        if (!workspacePath) {
                            logWarn('[样例测试器] 未打开工作区，无法创建题目文件');
                            try { window.sidebarManager?.showPanel?.('files'); } catch (_) { }
                            window.alert?.(window.i18n ? window.i18n.t('tester.openWorkspaceFirst') : '请先打开工作区，然后重新发送题目。');
                            return;
                        }
                        const nameRaw = ((data as { problemName?: string }).problemName || '').trim();
                        const fileName = this.buildProblemFileName(nameRaw, data.OJ);
                        this.isOperating = true;
                        (async () => {
                            try {
                                const targetPath = await window.electronAPI.pathJoin(workspacePath, fileName);
                                let created = false;
                                if (!(await window.electronAPI.checkFileExists(targetPath))) {
                                    let template = '';
                                    try { const all = await window.electronAPI.getAllSettings(); if (all?.cppTemplate) template = all.cppTemplate + '\n'; } catch (_) { }
                                    if (!template) template = '';
                                    await window.electronAPI.createFile(targetPath, template);
                                    created = true;
                                }
                                try {
                                    const content = await window.electronAPI.readFileContent(targetPath);
                                    window.tabManager?.openFile?.(fileName, content, false, targetPath);
                                } catch (e) { logWarn('[样例测试器] 打开题目文件失败', e); }
                                const waitEditor = async () => {
                                    for (let i = 0; i < 20; i++) {
                                        const cur = window.editorManager?.currentEditor;
                                        const p = cur?.getFilePath ? cur.getFilePath() : cur?.filePath;
                                        if (p === targetPath) return true;
                                        await new Promise(r => setTimeout(r, 100));
                                    }
                                    return false;
                                };
                                await waitEditor();
                                this.currentFile = targetPath;
                                await this.updateSamplesFilePath();
                                let existing: Sample[] = [];
                                try {
                                    const oldData = await this.readSamplesData(this.samplesFilePath, targetPath) as { samples?: unknown } | null;
                                    existing = Array.isArray(oldData?.samples) ? oldData.samples : [];
                                } catch (_) { }
                                const baseId = existing.length;
                                const newSamples: Sample[] = (data as { samples: Array<{ input?: string; output?: string; timeLimit?: number }> }).samples.map((s, idx) => ({
                                    id: baseId + idx + 1,
                                    title: `样例 ${baseId + idx + 1}`,
                                    input: s.input || '',
                                    output: s.output || '',
                                    timeLimit: s.timeLimit && Number.isInteger(s.timeLimit) ? s.timeLimit : 1000,
                                    memoryLimit: this.sanitizeMemoryLimit(this.globalSettings.defaultMemoryLimit, 0),
                                    showInput: true,
                                    showOutput: true,
                                    inputType: 'userinput',
                                    outputType: 'userinput',
                                    freopenInputFile: '',
                                    freopenOutputFile: ''
                                }));
                                this.samples = existing.concat(newSamples);
                                this.nextId = this.samples.length + 1;
                                await this.saveSamples();
                                this.updateUI();
                                setTimeout(() => this.expandAllSamples(), 120);
                                try { window.sidebarManager?.showPanel?.('samples'); } catch (_) { }
                                logInfo('[样例测试器] 题目处理完成 文件:', targetPath, '新增样例数:', newSamples.length, '创建新文件:', created);
                            } catch (e) { logError('[样例测试器] 处理外部题目失败', e); }
                            finally {
                                this.isOperating = false;
                            }
                        })();
                    } catch (e) { logError('[样例测试器] 处理外部样例失败(外层)', e); }
                });
            }
        } catch (e) { logWarn('[样例测试器] 注册外部 API 监听失败', e); }
    }

    buildProblemFileName(nameRaw: unknown, ojRaw: unknown): string {
        const normalizedName = this.normalizeProblemFileName(nameRaw);
        if (normalizedName) {
            return normalizedName;
        }
        const ojPart = (ojRaw as string || 'OJ').replace(/[^A-Za-z0-9]/g, '') || 'OJ';
        const idPart = this.extractProblemIdToken(nameRaw);
        return `${ojPart}_${idPart}.cpp`;
    }

    normalizeProblemFileName(nameRaw: unknown): string {
        if (!nameRaw || typeof nameRaw !== 'string') {
            return '';
        }

        let cleaned = nameRaw
            .replace(/[\x00-\x1F]/g, '')
            .replace(/[<>:"/\\|?*]/g, '_')
            .replace(/\s+/g, ' ')
            .trim();

        cleaned = cleaned.replace(/[. ]+$/g, '').trim();
        if (!cleaned) {
            return '';
        }

        const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
        // Windows 保留设备名带任何扩展名仍然非法（con.cpp / nul.txt）。
        const stem = cleaned.replace(/\.[^.]*$/, '');
        if (reserved.test(stem)) {
            cleaned = `_${cleaned}`;
        }

        const hasCppExt = /\.(cpp|cc|cxx)$/i.test(cleaned);
        if (!hasCppExt) {
            cleaned = `${cleaned}.cpp`;
        }

        return cleaned;
    }

    extractProblemIdToken(nameRaw: unknown): string {
        const raw = typeof nameRaw === 'string' ? nameRaw.trim() : '';
        let firstTokenMatch = raw.match(/[A-Za-z0-9_\-]+/);
        let idPart = firstTokenMatch ? firstTokenMatch[0] : raw.replace(/[^A-Za-z0-9_\-]/g, '_');
        if (!idPart) idPart = 'problem';
        if (idPart.length > 32) idPart = idPart.slice(0, 32);
        return idPart;
    }

    async activate() {
        logInfo('激活样例测试器面板');
        await this.updateCurrentFile();
        await this.loadSamples();
        this.updateUI();

        setTimeout(() => {
            this.expandAllSamples();
        }, 100);
    }

    async refresh() {
        await this.updateCurrentFile();
        await this.loadSamples();
        this.updateUI();
    }

    setupEditorChangeListener() {
        if (this.editorChangeInterval) {
            clearInterval(this.editorChangeInterval);
            logInfo('[样例测试器] 清理旧的编辑器变化监听定时器');
        }

        let lastFilePath: string | null = null;
        let lastEditor: typeof window.editorManager.currentEditor = null;

        const checkEditorChange = async () => {
            if (this.isOperating) {
                logInfo('[样例测试器] 正在操作中，跳过编辑器变化检查');
                return;
            }

            const currentEditor = window.editorManager?.currentEditor;

            if (currentEditor === lastEditor) {
                return;
            }

            lastEditor = currentEditor;
            const currentFilePath = (currentEditor?.getFilePath ? currentEditor.getFilePath() : currentEditor?.filePath) || null;

            if (currentFilePath === lastFilePath) {
                return;
            }

            this.isOperating = true;

            try {
                lastFilePath = currentFilePath;

                this.samples = [];
                this.samplesFilePath = null;

                // 始终根据当前活动编辑器更新 currentFile / samplesFilePath，
                // 避免样例关联到「上一个文件」。
                await this.updateCurrentFile();

                // 仅在样例面板为活动面板时才刷新 UI，减少不必要的渲染。
                if (window.sidebarManager?.getCurrentPanel() === 'samples') {
                    await this.loadSamples();
                    this.updateUI();

                    setTimeout(() => {
                        if (this.samples.length > 0) {
                            this.expandAllSamples();
                        }
                    }, 100);
                }
            } finally {
                this.isOperating = false;
            }
        };

        this.editorChangeInterval = setInterval(checkEditorChange, 1000);
        logInfo('[样例测试器] 创建新的编辑器变化监听定时器');

        setTimeout(checkEditorChange, 100);
    }

    setupEventListeners() {
        const addBtn = document.getElementById('add-sample-btn');
        if (addBtn) {
            const newAddBtn = addBtn.cloneNode(true);
            (addBtn.parentNode as Node).replaceChild(newAddBtn, addBtn);

            newAddBtn.addEventListener('click', () => {
                logInfo('[样例测试器] 添加按钮被点击');
                this.addSample();
            });
        }

        const importZipBtn = document.getElementById('import-samples-zip-btn');
        if (importZipBtn) {
            const newImportZipBtn = importZipBtn.cloneNode(true);
            (importZipBtn.parentNode as Node).replaceChild(newImportZipBtn, importZipBtn);

            newImportZipBtn.addEventListener('click', () => {
                logInfo('[样例测试器] 压缩包导入按钮被点击');
                this.importSamplesFromZip();
            });
        }

        const runAllBtn = document.getElementById('run-all-samples-btn');
        if (runAllBtn) {
            const newRunAllBtn = runAllBtn.cloneNode(true);
            (runAllBtn.parentNode as Node).replaceChild(newRunAllBtn, runAllBtn);

            newRunAllBtn.addEventListener('click', () => {
                logInfo('[样例测试器] 运行所有样例按钮被点击');
                this.runAllSamples().catch((error) => {
                    logError('[样例测试器] 运行所有样例失败:', error);
                });
            });
        }

        this.setupEditorChangeListener();

        const globalUseTestlib = document.getElementById('global-use-testlib');
        if (globalUseTestlib) {
            globalUseTestlib.addEventListener('change', (e) => {
                this.updateGlobalSetting('useTestlib', (e.target as HTMLInputElement).checked);
            });
        }

        const globalUseInteractive = document.getElementById('global-use-interactive');
        if (globalUseInteractive) {
            globalUseInteractive.addEventListener('change', (e) => {
                this.updateGlobalSetting('useInteractive', (e.target as HTMLInputElement).checked);
                this.updateGlobalSettingsUI();
            });
        }

        const browseGlobalGraderBtn = document.getElementById('browse-global-grader-btn');
        if (browseGlobalGraderBtn) {
            browseGlobalGraderBtn.addEventListener('click', () => {
                this.selectGlobalGraderFile();
            });
        }

        const browseGlobalSpjBtn = document.getElementById('browse-global-spj-btn');
        if (browseGlobalSpjBtn) {
            browseGlobalSpjBtn.addEventListener('click', () => {
                this.selectGlobalSpjFile();
            });
        }

        const globalSpjPath = document.getElementById('global-spj-path');
        if (globalSpjPath) {
            globalSpjPath.addEventListener('change', (e) => {
                this.updateGlobalSetting('spjPath', (e.target as HTMLInputElement).value);
            });
        }

        const globalFreopenInputFile = document.getElementById('global-freopen-input-file');
        if (globalFreopenInputFile) {
            globalFreopenInputFile.addEventListener('change', (e) => {
                const normalized = this.normalizeFreopenFileName((e.target as HTMLInputElement).value);
                (e.target as HTMLInputElement).value = normalized;
                this.updateGlobalSetting('freopenInputFile', normalized);
            });
        }

        const globalFreopenOutputFile = document.getElementById('global-freopen-output-file');
        if (globalFreopenOutputFile) {
            globalFreopenOutputFile.addEventListener('change', (e) => {
                const normalized = this.normalizeFreopenFileName((e.target as HTMLInputElement).value);
                (e.target as HTMLInputElement).value = normalized;
                this.updateGlobalSetting('freopenOutputFile', normalized);
            });
        }

        const globalTimeLimit = document.getElementById('global-time-limit');
        if (globalTimeLimit) {
            globalTimeLimit.addEventListener('change', (e) => {
                const parsed = this.sanitizeTimeLimit((e.target as HTMLInputElement).value, this.globalSettings.defaultTimeLimit);
                (e.target as HTMLInputElement).value = parsed as unknown as string;
                this.updateGlobalSetting('defaultTimeLimit', parsed);
            });
        }

        const globalMemoryLimit = document.getElementById('global-memory-limit');
        if (globalMemoryLimit) {
            globalMemoryLimit.addEventListener('change', (e) => {
                const parsed = this.sanitizeMemoryLimit((e.target as HTMLInputElement).value, this.globalSettings.defaultMemoryLimit);
                (e.target as HTMLInputElement).value = parsed as unknown as string;
                this.updateGlobalSetting('defaultMemoryLimit', parsed);
            });
        }

        const applyFileIoAllBtn = document.getElementById('apply-fileio-all-btn');
        if (applyFileIoAllBtn) {
            applyFileIoAllBtn.addEventListener('click', () => {
                this.applyFreopenToAllSamples();
            });
        }

        const applyTimeLimitAllBtn = document.getElementById('apply-time-limit-all-btn');
        if (applyTimeLimitAllBtn) {
            applyTimeLimitAllBtn.addEventListener('click', () => {
                this.applyTimeLimitToAllSamples();
            });
        }

        const applyMemoryLimitAllBtn = document.getElementById('apply-memory-limit-all-btn');
        if (applyMemoryLimitAllBtn) {
            applyMemoryLimitAllBtn.addEventListener('click', () => {
                this.applyMemoryLimitToAllSamples();
            });
        }

        const summaryEl = document.getElementById('samples-summary');
        if (summaryEl) {
            summaryEl.addEventListener('click', (event) => {
                const pill = (event.target as HTMLElement).closest('.summary-pill[data-status]');
                if (!pill) return;
                const status = pill.getAttribute('data-status');
                this.toggleStatusFilter(status);
            });
        }

        this.setupGlobalSettingsResizer();
        const toggle = document.getElementById('global-settings-toggle');
        toggle?.addEventListener('click', () => {
            this.globalSettingsCollapsed = !this.globalSettingsCollapsed;
            try {
                window.localStorage?.setItem('oicpp.sampleTester.globalSettingsCollapsed', String(this.globalSettingsCollapsed));
            } catch (_) {}
            this.updateGlobalSettingsPanel();
        });
    }

    updateGlobalSettingsPanel() {
        const settings = document.getElementById('global-settings');
        const toggle = document.getElementById('global-settings-toggle');
        const resizer = document.getElementById('global-settings-resizer');
        if (!settings) return;
        settings.classList.toggle('is-collapsed', this.globalSettingsCollapsed);
        toggle?.setAttribute('aria-expanded', String(!this.globalSettingsCollapsed));
        if (resizer) resizer.style.display = this.currentFile && !this.globalSettingsCollapsed ? 'block' : 'none';
        if (this.globalSettingsCollapsed) {
            settings.style.removeProperty('height');
        } else if (this.currentFile && this.globalSettingsPanelHeight) {
            this.applyGlobalSettingsPanelHeight(this.globalSettingsPanelHeight);
        }
    }

    loadGlobalSettingsPanelHeight() {
        try {
            const height = Number(window.localStorage?.getItem('oicpp.sampleTester.globalSettingsHeight'));
            return Number.isFinite(height) && height > 0 ? height : null;
        } catch (_) {
            return null;
        }
    }

    saveGlobalSettingsPanelHeight(height: unknown) {
        try {
            window.localStorage?.setItem('oicpp.sampleTester.globalSettingsHeight', String(Math.round(height as number)));
        } catch (_) {}
    }

    getGlobalSettingsHeightBounds() {
        const panel = document.getElementById('samples-panel');
        const settings = document.getElementById('global-settings');
        const resizer = document.getElementById('global-settings-resizer');
        if (!panel || !settings || !resizer || !this.currentFile || this.globalSettingsCollapsed || !panel.getClientRects().length) return null;

        const panelRect = panel.getBoundingClientRect();
        const settingsRect = settings.getBoundingClientRect();
        const minHeight = 80;
        const maxHeight = Math.max(minHeight, panelRect.bottom - settingsRect.top - resizer.offsetHeight - 120);
        return { minHeight, maxHeight };
    }

    applyGlobalSettingsPanelHeight(height: number) {
        const settings = document.getElementById('global-settings');
        const bounds = this.getGlobalSettingsHeightBounds();
        if (!settings || !bounds || !Number.isFinite(height)) return;
        const clampedHeight = Math.max(bounds.minHeight, Math.min(height, bounds.maxHeight));
        settings.style.height = `${Math.round(clampedHeight)}px`;
        this.globalSettingsPanelHeight = clampedHeight;
    }

    setupGlobalSettingsResizer() {
        const resizer = document.getElementById('global-settings-resizer');
        const settings = document.getElementById('global-settings');
        if (!resizer || !settings || resizer.__oicppResizeBound) return;
        resizer.__oicppResizeBound = true;

        let dragState: { startY: number; startHeight: number } | null = null;
        const finishDrag = () => {
            if (!dragState) return;
            this.saveGlobalSettingsPanelHeight(this.globalSettingsPanelHeight);
            dragState = null;
            resizer.classList.remove('is-dragging');
            document.body.style.removeProperty('cursor');
            document.body.style.removeProperty('user-select');
        };

        resizer.addEventListener('pointerdown', (event) => {
            if (event.button !== 0) return;
            const bounds = this.getGlobalSettingsHeightBounds();
            if (!bounds) return;
            event.preventDefault();
            dragState = {
                startY: event.clientY,
                startHeight: settings.getBoundingClientRect().height
            };
            resizer.setPointerCapture?.(event.pointerId);
            resizer.classList.add('is-dragging');
            document.body.style.cursor = 'row-resize';
            document.body.style.userSelect = 'none';
        });

        resizer.addEventListener('pointermove', (event) => {
            if (!dragState) return;
            this.applyGlobalSettingsPanelHeight(dragState.startHeight + event.clientY - dragState.startY);
        });
        resizer.addEventListener('pointerup', finishDrag);
        resizer.addEventListener('pointercancel', finishDrag);
        window.addEventListener('resize', () => {
            if (this.globalSettingsPanelHeight) {
                this.applyGlobalSettingsPanelHeight(this.globalSettingsPanelHeight);
            }
        });
    }

    async updateCurrentFile() {
        if (window.editorManager && window.editorManager.currentEditor) {
            const currentEditor = window.editorManager.currentEditor;

            let filePath: string | null = null;
            if (currentEditor.getFilePath) {
                filePath = currentEditor.getFilePath();
            } else if (currentEditor.filePath) {
                filePath = currentEditor.filePath;
            } else if (currentEditor.fileName) {
                filePath = currentEditor.fileName;
            }

            if (filePath &&
                !filePath.startsWith('untitled') &&
                (filePath.endsWith('.cpp') || filePath.endsWith('.c') || filePath.endsWith('.cc') || filePath.endsWith('.cxx'))) {
                this.currentFile = filePath;
                try {
                    await this.updateSamplesFilePath();
                } catch (error) {
                    logError('[样例测试器] 更新样例文件路径失败:', error);
                }
            } else {
                this.currentFile = null;
                this.samplesFilePath = null;
                this.samples = [];
            }
        } else {
            this.currentFile = null;
            this.samplesFilePath = null;
            this.samples = [];
        }
    }

    async updateSamplesFilePath() {
        if (!this.currentFile) {
            this.samplesFilePath = null;
            return;
        }

        try {
            const filePath = this.currentFile;
            const samplesPath = await this.computeSamplesFilePathForFile(filePath);
            if (this.currentFile !== filePath) return;
            this.samplesFilePath = samplesPath;

            logInfo('[样例测试器] 样例文件路径:', this.samplesFilePath);
        } catch (error) {
            logError('[样例测试器] 更新样例文件路径失败:', error);
            this.samplesFilePath = null;
        }
    }

    async computeSamplesFilePathForFile(filePath: string, { legacy = false }: { legacy?: boolean } = {}) {
        if (!filePath) return null;
        const fileExplorer = window.sidebarManager?.panels?.files as { workspacePath?: string } | undefined;
        const workspaceRoot = fileExplorer?.workspacePath;
        if (!fileExplorer || !workspaceRoot) {
            return null;
        }

        if (!legacy) {
            const normalize = (value: string) => {
                const pathname = window.process?.platform === 'win32' ? value.replace(/\\/g, '/').toLowerCase() : value;
                return pathname.replace(/\/$/, '');
            };
            const root = normalize(workspaceRoot) + '/';
            const normalized = normalize(filePath);
            const identity = normalized.startsWith(root)
                ? JSON.stringify(['workspace', normalized.slice(root.length)]) : JSON.stringify(['absolute', normalized]);
            const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
            const key = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
            const directory = await window.electronAPI.pathJoin(workspaceRoot, '.oicpp', 'sampleTester', 'by-source');
            await window.electronAPI.ensureDirectory(directory);
            return window.electronAPI.pathJoin(directory, key + '.json');
        }

        let relativePath: string;
        if (filePath.startsWith(workspaceRoot)) {
            relativePath = filePath.substring(workspaceRoot.length);
            if (relativePath.startsWith('\\') || relativePath.startsWith('/')) {
                relativePath = relativePath.substring(1);
            }
        } else {
            relativePath = filePath.replace(/[:\\]/g, '_');
        }

        const oicppDir = await window.electronAPI.pathJoin(workspaceRoot, '.oicpp');
        const sampleTesterDir = await window.electronAPI.pathJoin(oicppDir, 'sampleTester');

        await window.electronAPI.ensureDirectory(oicppDir);
        await window.electronAPI.ensureDirectory(sampleTesterDir);

        const safeRelativePath = relativePath.replace(/[\\/]/g, '_').replace(/[<>:"|?*]/g, '_');
        return await window.electronAPI.pathJoin(sampleTesterDir, `${safeRelativePath}.json`);
    }

    async handleFileRenamed(oldPath: string | null, newPath: string | null) {
        try {
            if (!oldPath || !newPath) return;
            const oldSamplesPath = await this.computeSamplesFilePathForFile(oldPath);
            const newSamplesPath = await this.computeSamplesFilePathForFile(newPath);
            if (!oldSamplesPath || !newSamplesPath) return;

            if (oldSamplesPath !== newSamplesPath && !await window.electronAPI.checkFileExists(newSamplesPath)) {
                if (await window.electronAPI.checkFileExists(oldSamplesPath)) {
                    const newFileName = newSamplesPath.split(/[\\/]/).pop();
                    await new Promise<void>((resolve, reject) => {
                        const handleRenameResult = (_event: unknown, renamedOldPath: unknown, _renamedNewPath: unknown, error: unknown) => {
                            if (renamedOldPath !== oldSamplesPath) return;
                            window.electronIPC.ipcRenderer.removeListener('file-renamed', handleRenameResult);
                            if (error) reject(new Error(error as string));
                            else resolve();
                        };
                        window.electronIPC.on('file-renamed', handleRenameResult);
                        window.electronIPC.send('rename-file', oldSamplesPath, newFileName);
                    });
                } else {
                    const legacyPath = await this.computeSamplesFilePathForFile(oldPath, { legacy: true });
                    if (legacyPath && legacyPath !== newSamplesPath && await window.electronAPI.checkFileExists(legacyPath)) {
                        const data = await window.electronAPI.readFileContent(legacyPath);
                        await window.electronAPI.saveFile(newSamplesPath, data);
                    }
                }
            }

            if (this.currentFile === oldPath) {
                this.currentFile = newPath;
                this.samplesFilePath = newSamplesPath;
            }
        } catch (error) {
            logWarn('[样例测试器] 重命名样例配置失败:', error);
        }
    }

    async handleFileDeleted(filePath: string | null) {
        try {
            if (!filePath) return;
            const samplesPath = await this.computeSamplesFilePathForFile(filePath);
            if (!samplesPath) return;

            const legacyPath = await this.computeSamplesFilePathForFile(filePath, { legacy: true });
            if (legacyPath && legacyPath !== samplesPath && await window.electronAPI.checkFileExists(legacyPath)) {
                await window.electronAPI.saveFile(samplesPath, JSON.stringify({ samples: [] }));
            } else if (await window.electronAPI.checkFileExists(samplesPath)) {
                const result = await window.electronAPI.deleteFile(samplesPath) as { success?: boolean; error?: string } | undefined;
                if (!result?.success) throw new Error(result?.error || '删除样例配置失败');
            }

            if (this.currentFile === filePath) {
                this.currentFile = null;
                this.samplesFilePath = null;
                this.samples = [];
                this.nextId = 1;
                this.statusFilter = null;
                this.updateUI();
            }

            logInfo('[样例测试器] 已删除样例配置:', samplesPath);
        } catch (error) {
            logWarn('[样例测试器] 删除样例配置失败:', error);
        }
    }

    async readSamplesData(samplesPath: string | null, filePath: string) {
        if (!samplesPath) return null;
        let source = samplesPath;
        if (!await window.electronAPI.checkFileExists(source)) {
            source = await this.computeSamplesFilePathForFile(filePath, { legacy: true }) as string;
            if (!source || !await window.electronAPI.checkFileExists(source)) return null;
        }
        return JSON.parse(await window.electronAPI.readFileContent(source));
    }

    async loadSamples() {
        if (!this.samplesFilePath) {
            this.samples = [];
            logInfo('[样例测试器] 没有样例文件路径，清空样例列表');
            return;
        }

        const samplesPath = this.samplesFilePath;
        const filePath = this.currentFile as string;
        try {
            const parsed = await this.readSamplesData(samplesPath, filePath) as { samples?: Sample[]; globalSettings?: Record<string, unknown> } | null;
            if (!this.isCurrentSamplesContext(samplesPath, filePath)) return;
            if (parsed) {
                logInfo('[样例测试器] 加载样例:', samplesPath);
                this.samples = parsed.samples || [];

                this.loadGlobalSettings(parsed);

                logInfo('[样例测试器] 加载到样例数量:', this.samples.length);

                this.samples.forEach((sample, index) => {
                    sample.id = index + 1;

                    if (sample.type) {
                        if (!sample.inputType) {
                            sample.inputType = sample.type as 'file' | 'userinput';
                        }
                        if (!sample.outputType) {
                            sample.outputType = sample.type as 'file' | 'userinput';
                        }
                        delete sample.type;
                    }

                    if (!sample.inputType) {
                        sample.inputType = 'userinput';
                    }
                    if (!sample.outputType) {
                        sample.outputType = 'userinput';
                    }
                    if (typeof sample.freopenInputFile !== 'string') {
                        sample.freopenInputFile = '';
                    }
                    if (typeof sample.freopenOutputFile !== 'string') {
                        sample.freopenOutputFile = '';
                    }
                    sample.memoryLimit = this.sanitizeMemoryLimit(sample.memoryLimit, 0);

                    if (sample.hasOwnProperty('useTestlib')) {
                        delete sample.useTestlib;
                    }
                    if (sample.hasOwnProperty('spjPath')) {
                        delete sample.spjPath;
                    }
                    if (sample.result && typeof sample.result === 'object') {
                        if (typeof sample.result.outputExpanded !== 'boolean') {
                            sample.result.outputExpanded = false;
                        }
                        const existingSize = sample.result.outputSizeBytes;
                        if (!Number.isFinite(existingSize || 0) || (existingSize || 0) <= 0) {
                            sample.result.outputSizeBytes = this.getOutputSizeBytes(sample.result.rawOutput ?? sample.result.output ?? '');
                        }
                    }
                });
                const maxId = this.samples.length > 0 ? Math.max(...this.samples.map(s => s.id)) : 0;
                this.nextId = maxId + 1;
            } else {
                logInfo('[样例测试器] 样例文件不存在，使用空列表');
                this.samples = [];
            }
        } catch (error) {
            logError('加载样例失败:', error);
            if (this.isCurrentSamplesContext(samplesPath, filePath)) this.samples = [];
        }
    }

    serializeSamplesForSave(samples: unknown): unknown[] {
        const MAX_PERSIST_CHARS = 64 * 1024;
        return (Array.isArray(samples) ? samples : []).map(sample => {
            const s = { ...sample };
            if (s.result) {
                const fullOutput = String(s.result.rawOutput ?? s.result.output ?? '');
                const { rawOutput, ...restResult } = s.result;
                // 完整输出最大可达 256MB，绝不能写进样例 JSON（每次输入都会同步保存）。
                const persistedOutput = fullOutput.length > MAX_PERSIST_CHARS
                    ? fullOutput.slice(0, MAX_PERSIST_CHARS) + '\n... [输出过长，已截断]'
                    : fullOutput;
                s.result = {
                    ...restResult,
                    output: persistedOutput,
                    outputTruncated: fullOutput.length > MAX_PERSIST_CHARS,
                    outputExpanded: false,
                    outputSizeBytes: Number.isFinite(s.result.outputSizeBytes) && s.result.outputSizeBytes > 0
                        ? s.result.outputSizeBytes
                        : this.getOutputSizeBytes(fullOutput)
                };
            }
            return s;
        });
    }

    isCurrentSamplesContext(samplesFilePath: unknown, currentFile: unknown): boolean {
        return this.samplesFilePath === samplesFilePath && this.currentFile === currentFile;
    }

    async saveSamplesToPath(samplesFilePath: string | null, samples = this.samples, globalSettings = this.globalSettings) {
        if (!samplesFilePath) return;

        try {
            const data = {
                samples: this.serializeSamplesForSave(samples),
                globalSettings
            };
            await window.electronAPI.saveFile(samplesFilePath, JSON.stringify(data));
        } catch (error) {
            logError('保存样例失败:', error);
        }
    }

    async saveSamples() {
        await this.saveSamplesToPath(this.samplesFilePath, this.samples, this.globalSettings);
    }

    updateUI() {
        const noFileMessage = document.getElementById('no-file-message') as HTMLElement;
        const noSamplesMessage = document.getElementById('no-samples-message') as HTMLElement;
        const samplesList = document.getElementById('samples-list') as HTMLElement;
        const addBtn = document.getElementById('add-sample-btn') as HTMLElement;
        const runAllBtn = document.getElementById('run-all-samples-btn') as HTMLElement;
        const globalSettings = document.getElementById('global-settings') as HTMLElement;
        const globalSettingsResizer = document.getElementById('global-settings-resizer');

        if (!this.currentFile) {
            noFileMessage.style.display = 'flex';
            noSamplesMessage.style.display = 'none';
            samplesList.style.display = 'none';
            globalSettings.style.display = 'none';
            if (globalSettingsResizer) globalSettingsResizer.style.display = 'none';
            addBtn.disabled = true;
            runAllBtn.disabled = true;
            this.updateSummary();
            return;
        }

        noFileMessage.style.display = 'none';
        globalSettings.style.display = 'flex';
        this.updateGlobalSettingsPanel();
        addBtn.disabled = false;
        runAllBtn.disabled = this.samples.length === 0;

        this.updateGlobalSettingsUI();

        if (this.samples.length === 0) {
            noSamplesMessage.style.display = 'flex';
            samplesList.style.display = 'none';
        } else {
            noSamplesMessage.style.display = 'none';
            samplesList.style.display = 'block';
            this.renderSamples();
        }

        this.updateSummary();
    }

    updateSummary() {
        const summaryEl = document.getElementById('samples-summary');
        if (!summaryEl) return;

        if (!this.currentFile || this.samples.length === 0) {
            summaryEl.style.display = 'none';
            return;
        }

        const total = this.samples.length;
        const counts: Record<string, number> = {
            AC: 0,
            WA: 0,
            TLE: 0,
            RE: 0,
            CE: 0,
            MLE: 0,
            OLE: 0,
            PENDING: 0
        };

        this.samples.forEach(sample => {
            const status = sample?.result?.status;
            if (status && counts.hasOwnProperty(status)) {
                counts[status] += 1;
            } else if (status) {
                counts.PENDING += 1;
            } else {
                counts.PENDING += 1;
            }
        });

        let overallLabel = window.i18n ? window.i18n.t('tester.notRun') : '未运行';
        let overallClass = 'status-pending';
        if (counts.PENDING === 0) {
            if (counts.AC === total) {
                overallLabel = 'AC';
                overallClass = 'status-ac';
            } else {
                const priority = ['CE', 'MLE', 'RE', 'TLE', 'WA', 'OLE', 'AC'];
                const found = priority.find(s => counts[s] > 0);
                if (found) {
                    overallLabel = found;
                    overallClass = `status-${found.toLowerCase()}`;
                }
            }
        } else if (counts.PENDING < total) {
            overallLabel = window.i18n ? window.i18n.t('tester.running') : '运行中';
        }

        const badgeOrder = ['AC', 'WA', 'MLE', 'TLE', 'RE', 'CE', 'OLE', 'PENDING'];
        const badges = badgeOrder
            .filter(status => counts[status] > 0)
            .map(status => {
                const label = status === 'PENDING' ? '未运行' : status;
                const klass = status === 'PENDING' ? 'status-pending' : `status-${status.toLowerCase()}`;
                const isActive = this.statusFilter === status;
                const activeClass = isActive ? ' is-active' : '';
                const title = isActive ? '点击取消筛选' : '点击筛选该状态';
                return `<span class="summary-pill ${klass}${activeClass}" data-status="${status}" title="${title}">${label} ${counts[status]}</span>`;
            })
            .join('');

        summaryEl.innerHTML = `
            <div class="summary-left">
                <span class="summary-label">总览</span>
                <span class="status-badge ${overallClass}">${overallLabel}</span>
                <span class="summary-label">${total} 组</span>
            </div>
            <div class="summary-right">
                ${badges}
            </div>
        `;
        summaryEl.style.display = 'flex';
        const summaryLabel = summaryEl.querySelector('.summary-label');
        if (summaryLabel && window.i18n) summaryLabel.textContent = window.i18n.t('tester.overview');
    }

    renderSamples() {
        const samplesList = document.getElementById('samples-list') as HTMLElement;
        samplesList.innerHTML = '';

        const filteredSamples = this.getFilteredSamples();
        if (filteredSamples.length === 0) {
            if (this.statusFilter) {
                samplesList.innerHTML = '<div class="samples-filter-empty" data-i18n="tester.filterEmpty">当前筛选无样例，点击总览状态可取消筛选。</div>';
            }
            return;
        }

        filteredSamples.forEach(sample => {
            const sampleElement = this.createSampleElement(sample);
            samplesList.appendChild(sampleElement);
        });

        setTimeout(() => {
            const textareas = samplesList.querySelectorAll('.sample-textarea');
            textareas.forEach(textarea => {
                this.autoResizeTextarea(textarea as HTMLTextAreaElement);
            });

            const programOutputs = samplesList.querySelectorAll('.program-output');
            programOutputs.forEach(textarea => {
                this.autoResizeProgramOutput(textarea as HTMLTextAreaElement);
            });
        }, 0);
        this.applyDynamicTranslations();
    }

    applyDynamicTranslations() {
        const t = (key: string, params?: Record<string, unknown> | null, fallback?: string) => window.i18n?.t?.(key, params as Record<string, unknown> | undefined) || fallback || key;
        document.querySelectorAll('.sample-title').forEach((el) => {
            const id = (el.closest('.sample-group') as HTMLElement | null)?.dataset.sampleId || '';
            el.textContent = t('tester.testGroup', { i: id }, `Test ${id}`);
        });
        document.querySelectorAll('.sample-run-btn').forEach((el) => {
            el.textContent = t('tester.run', null, 'Run');
            el.title = t('tester.runSample', null, 'Run Sample');
        });
        document.querySelectorAll('.sample-delete-btn').forEach((el) => el.title = t('tester.deleteSample', null, 'Delete Sample'));
        document.querySelectorAll('.sample-io-label [data-i18n]').forEach((el) => el.textContent = t(el.getAttribute('data-i18n') || '', null, el.textContent || ''));
        document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => el.placeholder = t(el.getAttribute('data-i18n-placeholder') || '', null, el.placeholder as string));
        document.querySelectorAll('.sample-io-group .file-btn').forEach((el) => {
            const key = el.classList.contains('switch-btn') ? 'tester.manualInput' : 'tester.readFromFile';
            el.textContent = t(key, null, (el.textContent as string).trim());
            el.title = t(key, null, el.title);
        });
        document.querySelectorAll('.export-output-btn').forEach((el) => {
            if (el.classList.contains('expand-output-btn')) {
                el.textContent = t('tester.expand', null, 'Expand');
            } else {
                el.textContent = t('tester.export', null, 'Export');
            }
        });
    }

    createSampleElement(sample: Sample) {
        const div = document.createElement('div');
        div.className = 'sample-group';
        div.setAttribute('data-sample-id', String(sample.id));

        let statusBadge = '';
        if (sample.result) {
            const safeStatus = this.escapeHtml(String((sample.result.status as string | null | undefined) ?? ''));
            statusBadge = `<span class="status-badge status-${safeStatus.toLowerCase()}">${safeStatus}</span>`;
            if (sample.result.time) {
                statusBadge += `<span style="color: #858585; font-size: 11px;">${Number(sample.result.time) || 0}ms</span>`;
            }
        }

        const inputDisplay = this.getDisplayContent(sample, 'input');
        const outputDisplay = this.getDisplayContent(sample, 'output');
        const outputIsTruncated = sample.result ? this.isOutputTruncated(sample.result) : false;
        const outputIsExpanded = !!sample.result?.outputExpanded;
        const processedProgramOutput = sample.result
            ? this.processOutputForDisplay(sample.result.output || '', sample.result, sample.id)
            : '';

        div.innerHTML = `
            <div class="sample-header" onclick="sampleTester.toggleSample(${sample.id})">
                <span class="sample-title">样例 ${sample.id}</span>
                <div class="sample-status">
                    ${statusBadge}
                </div>
                <div class="sample-controls" onclick="event.stopPropagation()">
                    <button class="sample-run-btn" id="run-btn-${sample.id}" onclick="sampleTester.runSample(${sample.id})" data-i18n-title="tester.runSample" title="运行此样例">
                        运行
                    </button>
                    <button class="sample-delete-btn" onclick="sampleTester.deleteSample(${sample.id}).catch(logError)" data-i18n-title="tester.deleteSample" title="删除样例">
                        <svg width="12" height="12" viewBox="0 0 12 12">
                            <path d="M2 2l8 8M2 10l8-8" stroke="currentColor" stroke-width="1.5"/>
                        </svg>
                    </button>
                </div>
            </div>
            <div class="sample-content">
                <div class="sample-content-grid">
                    <div class="sample-io-group">
                        <div class="sample-io-header">
                            <span class="sample-io-label"><span data-i18n="tester.input">输入</span></span>
                            <div class="file-actions">
                                ${sample.inputType === 'file' ?
                `<button class="file-btn switch-btn" onclick="sampleTester.switchToManualInput(${sample.id})" data-i18n-title="tester.manualInput"><span data-i18n="tester.manualInput">切换手动输入</span></button>` :
                `<button class="file-btn" onclick="sampleTester.selectInputFile(${sample.id})" data-i18n-title="tester.readFromFile"><span data-i18n="tester.readFromFile">从文件读取</span></button>`
            }
                            </div>
                        </div>
                        ${inputDisplay}
                    </div>
                    <div class="sample-io-group">
                        <div class="sample-io-header">
                            <span class="sample-io-label"><span data-i18n="tester.expectedOutput">期望输出</span></span>
                            <div class="file-actions">
                                ${sample.outputType === 'file' ?
                `<button class="file-btn switch-btn" onclick="sampleTester.switchToManualOutput(${sample.id})" title="切换到手动输入">切换手动输入</button>` :
                `<button class="file-btn" onclick="sampleTester.selectOutputFile(${sample.id})" title="从文件读取">从文件读取</button>`
            }
                            </div>
                        </div>
                        ${outputDisplay}
                    </div>
                    <div class="program-output-group">
                        <div class="sample-io-header">
                            <span class="sample-io-label"><span data-i18n="tester.programOutput">程序输出</span></span>
                            <span class="diff-info" id="diff-info-${sample.id}" style="display: none;"></span>
                            <div class="output-controls" style="display: ${sample.result?.output ? 'flex' : 'none'};">
                                <button class="export-output-btn expand-output-btn" style="display: ${outputIsTruncated ? 'inline-flex' : 'none'};" onclick="sampleTester.toggleExpandOutput(${sample.id})" title="${outputIsExpanded ? '收起输出' : '展开完整输出'}">${outputIsExpanded ? '收起' : '展开'}</button>
                                <button class="export-output-btn" onclick="sampleTester.exportSampleOutput(${sample.id})" data-i18n-title="tester.export" title="导出输出到文件">
                                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                                        <polyline points="7,10 12,15 17,10"></polyline>
                                        <line x1="12" y1="15" x2="12" y2="3"></line>
                                    </svg>
                                    导出
                                </button>
                            </div>
                        </div>
            <div class="program-output-container" id="output-container-${sample.id}">
                            <textarea class="program-output" readonly spellcheck="false" data-i18n-placeholder="tester.outputPlaceholder" placeholder="运行程序后显示输出..." id="output-${sample.id}">${this.escapeHtml(processedProgramOutput)}</textarea>
                        </div>
                    </div>
                    <div class="program-output-group stderr-output-group" style="display: ${sample.result?.stderr ? '' : 'none'};">
                        <div class="sample-io-header"><span class="sample-io-label">标准错误</span></div>
                        <div class="program-output-container"><textarea class="program-output" readonly spellcheck="false" placeholder="运行程序后显示标准错误..." id="stderr-${sample.id}">${this.escapeHtml(sample.result?.stderr || '')}</textarea></div>
                    </div>
                    <div class="program-output-group spj-output-group" style="display: ${sample.result?.spjOutput ? '' : 'none'};">
                        <div class="sample-io-header"><span class="sample-io-label">SPJ 返回信息</span></div>
                        <div class="program-output-container"><textarea class="program-output" readonly spellcheck="false" placeholder="SPJ 判题后显示返回信息..." id="spj-output-${sample.id}">${this.escapeHtml(sample.result?.spjOutput || '')}</textarea></div>
                    </div>
                </div>
                <div class="sample-settings">
                    <div class="sample-settings-pair">
                        <div class="setting-group">
                            <span class="setting-label"><span data-i18n="tester.timeLimit">时限:</span></span>
                            <input type="number" class="setting-input" value="${Number(sample.timeLimit) || 1000}" 
                                   onchange="sampleTester.updateSampleSetting(${sample.id}, 'timeLimit', this.value)">
                            <span class="setting-unit">ms</span>
                        </div>
                        <div class="setting-group">
                            <span class="setting-label"><span data-i18n="tester.memoryLimit">内存:</span></span>
                            <input type="number" class="setting-input" min="0" value="${this.sanitizeMemoryLimit(sample.memoryLimit, 0)}"
                                   onchange="sampleTester.updateSampleSetting(${sample.id}, 'memoryLimit', this.value)">
                            <span class="setting-unit" data-i18n="tester.mb">MB</span>
                        </div>
                    </div>
                    <div class="setting-group">
                        <span class="setting-label"><span data-i18n="tester.inputFile">输入文件:</span></span>
                        <input type="text" class="setting-input setting-input-wide" value="${this.escapeAttribute(sample.freopenInputFile || '')}"
                               data-i18n-placeholder="tester.freopenInputPlaceholder" placeholder="如 sample.in"
                               onchange="sampleTester.updateSampleSetting(${sample.id}, 'freopenInputFile', this.value)">
                    </div>
                    <div class="setting-group">
                        <span class="setting-label"><span data-i18n="tester.outputFile">输出文件:</span></span>
                        <input type="text" class="setting-input setting-input-wide" value="${this.escapeAttribute(sample.freopenOutputFile || '')}"
                               data-i18n-placeholder="tester.freopenOutputPlaceholder" placeholder="如 sample.out"
                               onchange="sampleTester.updateSampleSetting(${sample.id}, 'freopenOutputFile', this.value)">
                    </div>
                </div>
            </div>
        `;

        return div;
    }

    getSampleStatusKey(sample: Sample | null | undefined): string {
        const status = sample?.result?.status;
        const knownStatuses = ['AC', 'WA', 'MLE', 'TLE', 'RE', 'CE', 'OLE'];
        if (status && knownStatuses.includes(status)) {
            return status;
        }
        return 'PENDING';
    }

    getFilteredSamples() {
        if (!this.statusFilter) {
            return this.samples;
        }
        return this.samples.filter(sample => this.getSampleStatusKey(sample) === this.statusFilter);
    }

    toggleStatusFilter(status: string | null) {
        if (!status) return;
        this.statusFilter = this.statusFilter === status ? null : status;
        this.renderSamples();
        this.updateSummary();
    }

    getDisplayContent(sample: Sample, type: string) {
        const typeField = type === 'input' ? 'inputType' : 'outputType';
        const isFromFile = sample[typeField] === 'file';

        if (isFromFile) {
            const filePath = type === 'input' ? sample.input : sample.output;
            const abbreviatedPath = this.abbreviateFilePath(filePath);
            const icon = (window.uiIcons && typeof window.uiIcons.svg === 'function') ? window.uiIcons.svg('folder') : '';
            return `<div class="file-reference" title="${this.escapeAttribute(filePath || '')}"><span class="file-reference-icon" aria-hidden="true">${icon}</span><span>file: ${this.escapeHtml(abbreviatedPath || '')}</span></div>`;
        } else {
            const content = type === 'input' ? sample.input : sample.output;
            const lines = (content || '').split('\n').length;
            const autoHeight = lines <= 1 ? 'auto-height' : '';

            const placeholderKey = type === 'input' ? 'tester.inputPlaceholder' : 'tester.expectedOutputPlaceholder';
            const placeholderFallback = type === 'input' ? 'Enter test data...' : 'Enter expected output...';
            return `<textarea class="sample-textarea ${autoHeight}" spellcheck="false"
           data-i18n-placeholder="${placeholderKey}" placeholder="${this.escapeAttribute(window.i18n?.t?.(placeholderKey) || placeholderFallback)}"
           onfocus="sampleTester.expandTextarea(this)"
           onblur="sampleTester.collapseTextarea(this)"
           oninput="sampleTester.autoResizeTextarea(this); sampleTester.updateSampleContent(${sample.id}, '${type}', this.value)"
           onchange="sampleTester.updateSampleContent(${sample.id}, '${type}', this.value)">${this.escapeHtml(content || '')}</textarea>`;
        }
    }

    abbreviateFilePath(filePath: string | null | undefined, maxLength = 10): string | null | undefined {
        if (!filePath || filePath.length <= maxLength) {
            return filePath;
        }

        const fileName = (filePath.split(/[\\/]/).pop() as string);

        if (fileName.length > maxLength - 3) {
            return '...' + fileName.slice(-(maxLength - 3));
        }

        const availableLength = maxLength - fileName.length - 3;

        if (availableLength <= 0) {
            return '...' + fileName;
        }

        const pathPart = filePath.substring(0, filePath.length - fileName.length);

        if (pathPart.length <= availableLength) {
            return filePath;
        }

        const truncatedPath = pathPart.substring(0, availableLength);
        return truncatedPath + '...' + fileName;
    }

    detectSampleFileRole(filePath: unknown): string | null {
        const normalizedPath = String(filePath || '').replace(/\\/g, '/');
        const fileName = normalizedPath.split('/').pop() || '';
        const dot = fileName.lastIndexOf('.');
        const ext = dot >= 0 ? fileName.substring(dot).toLowerCase() : '';
        const baseName = dot >= 0 ? fileName.substring(0, dot) : fileName;
        const lowerBase = baseName.toLowerCase();

        if (ext === '.in' || ext === '.input') {
            return 'input';
        }
        if (ext === '.out' || ext === '.ans' || ext === '.output') {
            return 'output';
        }
        if (ext === '.txt') {
            if (/(^|[_.\-\s])(out|ans|answer|output|stdout|std)($|[_.\-\s])/i.test(lowerBase) || /(out|ans|answer|output|stdout)$/i.test(lowerBase)) {
                return 'output';
            }
            if (/(^|[_.\-\s])(in|input|stdin)($|[_.\-\s])/i.test(lowerBase) || /(in|input|stdin)$/i.test(lowerBase)) {
                return 'input';
            }
        }

        return null;
    }

    buildSamplePairKey(filePath: unknown, role: unknown): string {
        const normalizedPath = String(filePath || '').replace(/\\/g, '/');
        const lastSlash = normalizedPath.lastIndexOf('/');
        const dirPart = lastSlash >= 0 ? normalizedPath.substring(0, lastSlash).toLowerCase() : '';
        const fileName = lastSlash >= 0 ? normalizedPath.substring(lastSlash + 1) : normalizedPath;
        const dot = fileName.lastIndexOf('.');
        let stem = (dot >= 0 ? fileName.substring(0, dot) : fileName).toLowerCase();

        stem = stem
            .replace(/(sample|test|case)/g, '')
            .replace(/[\s._\-()\[\]{}]+/g, '');

        if (role === 'input') {
            stem = stem.replace(/(input|stdin|in)$/g, '');
        } else if (role === 'output') {
            stem = stem.replace(/(output|stdout|answer|ans|out)$/g, '');
        }

        if (!stem) {
            stem = (dot >= 0 ? fileName.substring(0, dot) : fileName).toLowerCase().replace(/[\s._\-()\[\]{}]+/g, '');
        }

        return `${dirPart}::${stem}`;
    }

    pairSamplesFromZipFiles(files: Array<{ path?: string; name?: string }>) {
        const grouped = new Map();
        let recognizedCount = 0;

        for (const file of files || []) {
            const filePath = file?.path;
            const role = this.detectSampleFileRole(filePath);
            if (!filePath || !role) continue;
            recognizedCount += 1;

            const key = this.buildSamplePairKey(filePath, role);
            if (!grouped.has(key)) {
                grouped.set(key, { inputs: [], outputs: [] });
            }
            const group = grouped.get(key);
            if (role === 'input') {
                group.inputs.push(file);
            } else {
                group.outputs.push(file);
            }
        }

        const pairs: Array<{ input: { path: string; content?: string }; output: { path: string; content?: string } }> = [];
        for (const group of grouped.values()) {
            if (!group.inputs.length || !group.outputs.length) continue;
            group.inputs.sort((a: { path?: string }, b: { path?: string }) => String(a.path).localeCompare(String(b.path)));
            group.outputs.sort((a: { path?: string }, b: { path?: string }) => String(a.path).localeCompare(String(b.path)));
            const pairCount = Math.min(group.inputs.length, group.outputs.length);
            for (let i = 0; i < pairCount; i++) {
                pairs.push({ input: group.inputs[i], output: group.outputs[i] });
            }
        }

        pairs.sort((a, b) => String(a.input.path).localeCompare(String(b.input.path)));
        return {
            pairs,
            recognizedCount,
            unmatchedCount: Math.max(0, recognizedCount - pairs.length * 2)
        };
    }

    async askFreopenOptionsForZipImport() {
        let enableFreopen = false;
        try {
            if (window.dialogManager?.showActionDialog) {
                const action = await window.dialogManager.showActionDialog(
                    (window.i18n ? window.i18n.t('dialog.importSettings') : '导入设置'),
                    (window.i18n ? window.i18n.t('dialog.importSettingsDesc') : '是否为本次导入样例启用文件读写（freopen）？'),
                    [
                        { id: 'skip', label: '不启用', className: 'dialog-btn-cancel' },
                        { id: 'enable', label: '启用并设置', className: 'dialog-btn-confirm' }
                    ]
                );
                enableFreopen = action === 'enable';
            } else if (window.dialogManager?.showConfirmDialog) {
                enableFreopen = (await window.dialogManager.showConfirmDialog('导入设置', '是否为本次导入样例启用文件读写（freopen）？')) as boolean;
            } else {
                enableFreopen = window.confirm('是否为本次导入样例启用文件读写（freopen）？');
            }
        } catch (_) {
            enableFreopen = false;
        }

        if (!enableFreopen) {
            return { canceled: false, freopenInputFile: '', freopenOutputFile: '' };
        }

        let inputName = '';
        let outputName = '';

        if (window.dialogManager?.showInputDialog) {
            const inputResult = await window.dialogManager.showInputDialog(
                (window.i18n ? window.i18n.t('dialog.freopenInputFile') : 'freopen 输入文件名'),
                '',
                (window.i18n ? window.i18n.t('dialog.freopenInputPlaceholder') : '留空表示不启用输入文件')
            );
            if (inputResult === null) {
                return { canceled: true };
            }
            inputName = this.normalizeFreopenFileName(inputResult);

            const outputResult = await window.dialogManager.showInputDialog(
                (window.i18n ? window.i18n.t('dialog.freopenOutputFile') : 'freopen 输出文件名'),
                '',
                (window.i18n ? window.i18n.t('dialog.freopenOutputPlaceholder') : '留空表示不启用输出文件')
            );
            if (outputResult === null) {
                return { canceled: true };
            }
            outputName = this.normalizeFreopenFileName(outputResult);
        } else {
            const inputRaw = window.prompt('请输入 freopen 输入文件名（留空不启用）', '') || '';
            const outputRaw = window.prompt('请输入 freopen 输出文件名（留空不启用）', '') || '';
            inputName = this.normalizeFreopenFileName(inputRaw);
            outputName = this.normalizeFreopenFileName(outputRaw);
        }

        return {
            canceled: false,
            freopenInputFile: inputName,
            freopenOutputFile: outputName
        };
    }

    getZipLargeSampleThresholdBytes() {
        return 10 * 1024;
    }

    getZipEntrySizeBytes(entry: { sizeBytes?: unknown; content?: unknown } | null | undefined): number {
        const sizeBytes = Number(entry?.sizeBytes);
        if (Number.isFinite(sizeBytes) && sizeBytes >= 0) {
            return Math.floor(sizeBytes);
        }
        return String(entry?.content || '').length;
    }

    sanitizeZipImportFileName(fileName: unknown, fallback = 'sample.txt'): string {
        const raw = String(fileName || '').trim();
        let safe = raw
            .replace(/[\x00-\x1F]/g, '')
            .replace(/[<>:"/\\|?*]/g, '_')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/[. ]+$/g, '');

        if (!safe) {
            safe = fallback;
        }

        const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
        const safeStem = safe.replace(/\.[^.]*$/, '');
        if (reserved.test(safeStem)) {
            safe = `_${safe}`;
        }

        if (!/\.[A-Za-z0-9]+$/.test(safe)) {
            const fallbackMatch = String(fallback || '').match(/\.[A-Za-z0-9]+$/);
            const fallbackExt = fallbackMatch ? fallbackMatch[0] : '.txt';
            safe += fallbackExt;
        }

        return safe;
    }

    async prepareZipLargeSampleImportDir(zipPath: string) {
        const workspacePathRaw = (window.sidebarManager?.panels?.files as { workspacePath?: string } | undefined)?.workspacePath;
        const workspacePath = typeof workspacePathRaw === 'string' ? workspacePathRaw : null;
        if (!workspacePath) {
            throw new Error((window.i18n ? window.i18n.t('tester.noWorkspaceForSample') : '未打开工作区，无法写入大样例文件'));
        }

        const rootDir = await window.electronAPI.pathJoin(workspacePath, '.oicpp', 'sampleTester', 'zip-imports');
        await window.electronAPI.ensureDirectory(rootDir);

        let zipBaseName = 'zip';
        try {
            const info = await window.electronAPI.getPathInfo(zipPath);
            zipBaseName = this.sanitizeZipImportFileName(info?.basenameWithoutExt || 'zip', 'zip').replace(/\.[A-Za-z0-9]+$/, '');
        } catch (_) {
            zipBaseName = 'zip';
        }

        const uniqueTag = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const targetDir = await window.electronAPI.pathJoin(rootDir, `${zipBaseName}_${uniqueTag}`);
        await window.electronAPI.ensureDirectory(targetDir);
        return targetDir;
    }

    async writeZipEntryToWorkspace(entry: { path?: unknown; content?: unknown; isLargeEntry?: boolean; entryName?: unknown } | null | undefined, targetDir: string, fallbackName: string, zipPath = '') {
        const entryPath = String(entry?.path || '');
        const rawName = entryPath.split(/[\\/]/).pop() || fallbackName;
        const fileName = this.sanitizeZipImportFileName(rawName, fallbackName);
        const targetPath = await window.electronAPI.pathJoin(targetDir, fileName);

        // 大样例条目在主进程只传了元数据（避免几十 MB 字符串走 IPC），
        // 这里直接让主进程把条目解压到工作区。
        const entrySize = this.getZipEntrySizeBytes(entry);
        const needsExtract = entry?.isLargeEntry === true
            || (!entry?.content && entrySize > this.getZipLargeSampleThresholdBytes() && !!zipPath);
        if (needsExtract) {
            const extractZipEntry = (window.electronAPI as { extractZipEntry?: (zipPath: string, entryName: string, targetPath: string) => Promise<{ success?: boolean; error?: string; filePath?: string } | null> }).extractZipEntry;
            if (typeof extractZipEntry !== 'function') {
                throw new Error(window.i18n ? window.i18n.t('tester.writeSampleFail', {name: fileName}) : `写入样例文件失败: ${fileName}`);
            }
            const extracted = await extractZipEntry(
                zipPath,
                String(entry?.entryName || entryPath),
                targetPath
            );
            if (!extracted || !extracted.success) {
                throw new Error(extracted?.error || (window.i18n ? window.i18n.t('tester.writeSampleFail', {name: fileName}) : `写入样例文件失败: ${fileName}`));
            }
            return extracted.filePath || targetPath;
        }

        const content = String(entry?.content || '');
        const created = await window.electronAPI.createFile(targetPath, content);
        if (!created || !created.success) {
            throw new Error(created?.error || (window.i18n ? window.i18n.t('tester.writeSampleFail', {name: fileName}) : `写入样例文件失败: ${fileName}`));
        }
        return created.filePath || targetPath;
    }

    async importSamplesFromZip() {
        if (!this.currentFile) {
            logWarn('[样例测试器] 无活动文件，无法导入压缩包样例');
            return;
        }

        try {
            const result = await window.electronAPI.showOpenDialog({
                title: window.i18n ? window.i18n.t('dialog.selectZip') : '选择样例压缩包',
                filters: [
                    { name: window.i18n ? window.i18n.t('dialog.zipFilter') : '压缩包', extensions: ['zip'] },
                    { name: window.i18n ? window.i18n.t('dialog.allFilter') : '所有文件', extensions: ['*'] }
                ],
                properties: ['openFile']
            });

            if ((result as { canceled?: boolean; filePaths?: string[] }).canceled || !(result as { filePaths?: string[] }).filePaths || (result as { filePaths: string[] }).filePaths.length === 0) {
                return;
            }

            const zipPath = (result as { filePaths: string[] }).filePaths[0];
            const zipReadResult = await window.electronAPI.readZipTextFiles(zipPath);
            if (!zipReadResult || !zipReadResult.success) {
                throw new Error(zipReadResult?.error || (window.i18n ? window.i18n.t('tester.readZipFail') : '读取压缩包失败'));
            }

            const importPlan = this.pairSamplesFromZipFiles(zipReadResult.files as Array<{ path?: string; name?: string }> || []);
            const pairs = importPlan.pairs || [];
            if (pairs.length === 0) {
                logWarn('[样例测试器] 压缩包中未识别到可配对的样例输入输出文件');
                return;
            }

            const thresholdBytes = this.getZipLargeSampleThresholdBytes();
            const largePairCount = pairs.filter((pair) => {
                const totalBytes = this.getZipEntrySizeBytes(pair?.input) + this.getZipEntrySizeBytes(pair?.output);
                return totalBytes > thresholdBytes;
            }).length;

            const previewMessage = `识别到 ${pairs.length} 组可导入样例。\n识别文件数：${importPlan.recognizedCount}，未配对文件：${importPlan.unmatchedCount}。\n大样例组（>${Math.floor(thresholdBytes / 1024)}KB）：${largePairCount}。\n\n是否继续导入？`;
            let shouldImport = true;
            if (window.dialogManager?.showActionDialog) {
                const action = await window.dialogManager.showActionDialog((window.i18n ? window.i18n.t('dialog.importPreview') : '导入样例预览'), previewMessage, [
                    { id: 'cancel', label: '取消', className: 'dialog-btn-cancel' },
                    { id: 'import', label: '继续导入', className: 'dialog-btn-confirm' }
                ]);
                shouldImport = action === 'import';
            } else if (window.dialogManager?.showConfirmDialog) {
                shouldImport = (await window.dialogManager.showConfirmDialog('导入样例预览', `识别到 ${pairs.length} 组可导入样例。识别文件数：${importPlan.recognizedCount}，未配对文件：${importPlan.unmatchedCount}。是否继续导入？`)) as boolean;
            }
            if (!shouldImport) {
                return;
            }

            const freopenOptions = await this.askFreopenOptionsForZipImport();
            if (freopenOptions?.canceled) {
                return;
            }

            let largeSamplesDir: string | null = null;
            let maxId = this.samples.length > 0 ? Math.max(...this.samples.map(s => s.id)) : 0;
            for (const pair of pairs) {
                maxId += 1;
                const inputBytes = this.getZipEntrySizeBytes(pair?.input);
                const outputBytes = this.getZipEntrySizeBytes(pair?.output);
                const shouldUseFileMode = (inputBytes + outputBytes) > thresholdBytes;

                if (shouldUseFileMode) {
                    if (!largeSamplesDir) {
                        largeSamplesDir = await this.prepareZipLargeSampleImportDir(zipPath);
                    }

                    const inputFilePath = await this.writeZipEntryToWorkspace(pair.input, largeSamplesDir, `sample_${maxId}.in`, zipPath);
                    const outputFilePath = await this.writeZipEntryToWorkspace(pair.output, largeSamplesDir, `sample_${maxId}.out`, zipPath);

                    this.samples.push({
                        id: maxId,
                        inputType: 'file',
                        outputType: 'file',
                        input: inputFilePath,
                        output: outputFilePath,
                        timeLimit: 1000,
                        memoryLimit: this.sanitizeMemoryLimit(this.globalSettings.defaultMemoryLimit, 0),
                        freopenInputFile: freopenOptions.freopenInputFile || '',
                        freopenOutputFile: freopenOptions.freopenOutputFile || '',
                        useTestlib: false,
                        spjPath: '',
                        result: null
                    });
                } else {
                    this.samples.push({
                        id: maxId,
                        inputType: 'userinput',
                        outputType: 'userinput',
                        input: pair.input?.content || '',
                        output: pair.output?.content || '',
                        timeLimit: 1000,
                        memoryLimit: this.sanitizeMemoryLimit(this.globalSettings.defaultMemoryLimit, 0),
                        freopenInputFile: freopenOptions.freopenInputFile || '',
                        freopenOutputFile: freopenOptions.freopenOutputFile || '',
                        useTestlib: false,
                        spjPath: '',
                        result: null
                    });
                }
            }

            this.nextId = maxId + 1;
            await this.saveSamples();
            this.statusFilter = null;
            this.updateUI();
            setTimeout(() => this.expandAllSamples(), 100);

            logInfo(`[样例测试器] 从压缩包导入样例成功，共 ${pairs.length} 组，其中大样例组 ${largePairCount} 组`);
        } catch (error) {
            logError('[样例测试器] 导入压缩包样例失败:', error);
        }
    }

    async addSample() {
        if (!this.currentFile) return;

        this.isOperating = true;
        try {
            const maxId = this.samples.length > 0 ? Math.max(...this.samples.map(s => s.id)) : 0;
            const newId = maxId + 1;

            const newSample: Sample = {
                id: newId,
                inputType: 'userinput',
                outputType: 'userinput',
                input: '',
                output: '',
                timeLimit: this.sanitizeTimeLimit(this.globalSettings.defaultTimeLimit, 1000),
                memoryLimit: this.sanitizeMemoryLimit(this.globalSettings.defaultMemoryLimit, 0),
                freopenInputFile: this.normalizeFreopenFileName(this.globalSettings.freopenInputFile || ''),
                freopenOutputFile: this.normalizeFreopenFileName(this.globalSettings.freopenOutputFile || ''),
                useTestlib: false,
                spjPath: '',
                result: null
            };

            this.samples.push(newSample);

            this.nextId = newId + 1;
            await this.saveSamples();
            this.updateUI();

            setTimeout(() => {
                const element = document.querySelector(`[data-sample-id="${newSample.id}"]`);
                if (element && !element.classList.contains('expanded')) {
                    element.classList.add('expanded');
                }
            }, 100);
        } finally {
            this.isOperating = false;
        }
    }

    async deleteSample(id: number) {
        this.isOperating = true;

        try {

            const sampleIndex = this.samples.findIndex(s => s.id === id);
            if (sampleIndex === -1) {
                logWarn('[样例测试器] 未找到要删除的样例:', id);
                return;
            }

            this.samples.splice(sampleIndex, 1);

            this.samples.forEach((sample, index) => {
                sample.id = index + 1;
            });

            const maxId = this.samples.length > 0 ? Math.max(...this.samples.map(s => s.id)) : 0;
            this.nextId = maxId + 1;
            await this.saveSamples();
            this.updateUI();
            logInfo('[样例测试器] 删除操作完成');
        } finally {
            this.isOperating = false;
        }
    }

    toggleSample(id: number) {
        const element = document.querySelector(`[data-sample-id="${id}"]`);
        if (element) {
            element.classList.toggle('expanded');
        }
    }

    expandAllSamples() {
        const sampleElements = document.querySelectorAll('.sample-group');
        sampleElements.forEach(element => {
            element.classList.add('expanded');
        });
    }

    updateSampleContent(id: number, type: string, value: unknown) {
        const sample = this.samples.find(s => s.id === id);
        if (sample) {
            sample[type] = value;
            this.saveSamples();
        }
    }

    updateSampleSetting(id: number, setting: string, value: unknown) {
        const sample = this.samples.find(s => s.id === id);
        if (sample) {
            if (setting === 'timeLimit') {
                sample[setting] = this.sanitizeTimeLimit(value, sample.timeLimit || this.globalSettings.defaultTimeLimit || 1000);
            } else if (setting === 'memoryLimit') {
                sample[setting] = this.sanitizeMemoryLimit(value, sample.memoryLimit || 0);
            } else if (setting === 'freopenInputFile' || setting === 'freopenOutputFile') {
                sample[setting] = this.normalizeFreopenFileName(value);
            } else if (setting === 'useTestlib') {
                sample[setting] = value as boolean;
            } else {
                sample[setting] = value;
            }
            this.saveSamples();
        }
    }

    sanitizeTimeLimit(value: unknown, fallback = 1000): number {
        const parsed = parseInt(value as string, 10);
        const safeFallback = Number.isFinite(fallback) && fallback > 0 ? Math.floor(fallback) : 1000;
        if (!Number.isFinite(parsed) || parsed <= 0) {
            return safeFallback;
        }
        return Math.floor(parsed);
    }

    sanitizeMemoryLimit(value: unknown, fallback = 0): number {
        const parsed = Number(value);
        const safeFallback = Number.isFinite(Number(fallback)) && Number(fallback) >= 0
            ? Math.round(Number(fallback) * 100) / 100
            : 0;
        if (!Number.isFinite(parsed) || parsed < 0) {
            return safeFallback;
        }
        return Math.round(parsed * 100) / 100;
    }

    applyFreopenToAllSamples() {
        if (this.samples.length === 0) return;

        const expandedSampleIds = this.getExpandedSampleIds();

        const inputName = this.normalizeFreopenFileName(this.globalSettings.freopenInputFile || '');
        const outputName = this.normalizeFreopenFileName(this.globalSettings.freopenOutputFile || '');

        this.globalSettings.freopenInputFile = inputName;
        this.globalSettings.freopenOutputFile = outputName;

        this.samples.forEach(sample => {
            sample.freopenInputFile = inputName;
            sample.freopenOutputFile = outputName;
        });

        this.saveSamples();
        this.updateUI();
        this.restoreExpandedSampleIds(expandedSampleIds);
    }

    applyTimeLimitToAllSamples() {
        if (this.samples.length === 0) return;

        const expandedSampleIds = this.getExpandedSampleIds();

        const timeLimit = this.sanitizeTimeLimit(this.globalSettings.defaultTimeLimit, 1000);
        this.globalSettings.defaultTimeLimit = timeLimit;

        this.samples.forEach(sample => {
            sample.timeLimit = timeLimit;
        });

        this.saveSamples();
        this.updateUI();
        this.restoreExpandedSampleIds(expandedSampleIds);
    }

    applyMemoryLimitToAllSamples() {
        if (this.samples.length === 0) return;

        const expandedSampleIds = this.getExpandedSampleIds();

        const memoryLimit = this.sanitizeMemoryLimit(this.globalSettings.defaultMemoryLimit, 0);
        this.globalSettings.defaultMemoryLimit = memoryLimit;

        this.samples.forEach(sample => {
            sample.memoryLimit = memoryLimit;
        });

        this.saveSamples();
        this.updateUI();
        this.restoreExpandedSampleIds(expandedSampleIds);
    }

    getExpandedSampleIds() {
        const expandedElements = document.querySelectorAll('.sample-group.expanded');
        const ids: number[] = [];
        expandedElements.forEach(element => {
            const sampleId = parseInt(element.dataset.sampleId, 10);
            if (Number.isFinite(sampleId)) {
                ids.push(sampleId);
            }
        });
        return ids;
    }

    restoreExpandedSampleIds(ids: unknown) {
        if (!Array.isArray(ids) || ids.length === 0) {
            return;
        }

        setTimeout(() => {
            ids.forEach(id => {
                const element = document.querySelector(`[data-sample-id="${id}"]`);
                if (element) {
                    element.classList.add('expanded');
                }
            });
        }, 0);
    }

    normalizeFreopenFileName(value: unknown): string {
        const raw = String(value || '').trim();
        if (!raw) return '';
        const normalized = raw.replace(/[\\/]/g, '').replace(/[<>:"|?*]/g, '').trim();
        return normalized;
    }

    async resolveProgramOutput(runResult: { output?: string; stdout?: string }, freopenContext: { outputFilePath?: string | null } | null | undefined): Promise<string> {
        if (!freopenContext?.outputFilePath) {
            return runResult.output || '';
        }

        try {
            const exists = await window.electronAPI.checkFileExists(freopenContext.outputFilePath);
            if (!exists) {
                return runResult.output || '';
            }
            return await window.electronAPI.readFileContent(freopenContext.outputFilePath);
        } catch (error) {
            try { logWarn('[样例测试器] 读取freopen输出文件失败:', error); } catch (_) { }
            return runResult.output || '';
        }
    }

    updateSampleDisplay(id: number) {
        const sample = this.samples.find(s => s.id === id);
        if (!sample) return;

        const element = document.querySelector(`[data-sample-id="${id}"]`);
        if (!element) return;

        const isExpanded = element.classList.contains('expanded');

        const newElement = this.createSampleElement(sample);

        if (isExpanded) {
            newElement.classList.add('expanded');
        }

        (element.parentNode as Node).replaceChild(newElement, element);

        setTimeout(() => {
            const textareas = newElement.querySelectorAll('.sample-textarea');
            textareas.forEach(textarea => {
                this.autoResizeTextarea(textarea as HTMLTextAreaElement);
            });

            const programOutput = newElement.querySelector('.program-output');
            if (programOutput) {
                this.autoResizeProgramOutput(programOutput as HTMLTextAreaElement);
            }
        }, 0);
    }

    expandTextarea(textarea: HTMLTextAreaElement) {
        textarea.classList.add('expanded');
        textarea.classList.remove('auto-height');
    }

    collapseTextarea(textarea: HTMLTextAreaElement) {
        textarea.classList.remove('expanded');
        this.autoResizeTextarea(textarea);
    }

    autoResizeTextarea(textarea: HTMLTextAreaElement) {
        if (textarea.classList.contains('expanded')) return;

        const content = textarea.value;
        const lines = content.split('\n').length;
        const isEmpty = !content.trim();

        if (isEmpty || lines === 1) {
            textarea.classList.add('auto-height');
            textarea.style.height = 'auto';
        } else {
            textarea.classList.remove('auto-height');
            const lineHeight = 16.8;
            const padding = 16;
            const minHeight = Math.min(lines * lineHeight + padding, 200);
            textarea.style.height = `${minHeight}px`;
        }
    }

    autoResizeProgramOutput(textarea: HTMLTextAreaElement) {
        const content = textarea.value;
        const lines = content.split('\n').length;
        const isEmpty = !content.trim();

        if (isEmpty) {
            textarea.style.height = '60px';
        } else {
            const lineHeight = 16.8;
            const padding = 16;
            const calculatedHeight = lines * lineHeight + padding;
            const minHeight = Math.max(60, Math.min(calculatedHeight, 200));
            textarea.style.height = `${minHeight}px`;
        }
    }

    switchToManualInput(id: number) {
        const sample = this.samples.find(s => s.id === id);
        if (sample) {
            sample.inputType = 'userinput';
            sample.input = '';
            this.saveSamples();
            this.updateSampleDisplay(id);
        }
    }

    switchToManualOutput(id: number) {
        const sample = this.samples.find(s => s.id === id);
        if (sample) {
            sample.outputType = 'userinput';
            sample.output = '';
            this.saveSamples();
            this.updateSampleDisplay(id);
        }
    }

    async selectInputFile(id: number) {
        const result = await window.electronAPI.showOpenDialog({
            title: window.i18n ? window.i18n.t('tester.selectInputFile') : '选择输入文件',
            filters: [
                { name: window.i18n ? window.i18n.t('tester.textFileFilter') : '文本文件', extensions: ['txt', 'in'] },
                { name: '所有文件', extensions: ['*'] }
            ],
            properties: ['openFile']
        });

        if (result && !result.canceled && result.filePaths && result.filePaths.length > 0) {
            const sample = this.samples.find(s => s.id === id);
            if (sample) {
                sample.inputType = 'file';
                sample.input = result.filePaths[0];
                await this.tryAutoMatchOutputFile(sample);
                this.saveSamples();
                this.updateSampleDisplay(id);
            }
        }
    }

    async selectOutputFile(id: number) {
        const result = await window.electronAPI.showOpenDialog({
            title: window.i18n ? window.i18n.t('tester.selectOutputFile') : '选择输出文件',
            filters: [
                { name: window.i18n ? window.i18n.t('tester.textFileFilter') : '文本文件', extensions: ['txt', 'out', 'ans'] },
                { name: '所有文件', extensions: ['*'] }
            ],
            properties: ['openFile']
        });

        if (result && !result.canceled && result.filePaths && result.filePaths.length > 0) {
            const sample = this.samples.find(s => s.id === id);
            if (sample) {
                sample.outputType = 'file';
                sample.output = result.filePaths[0];
                this.saveSamples();
                this.updateSampleDisplay(id);
            }
        }
    }

    async tryAutoMatchOutputFile(sample: Sample) {
        if (!sample || !sample.input) return false;

        try {
            const pathInfo = await window.electronAPI.getPathInfo(sample.input);
            if (!pathInfo || !pathInfo.dirname || !pathInfo.basenameWithoutExt) return false;

            const candidates = [`${pathInfo.basenameWithoutExt}.ans`, `${pathInfo.basenameWithoutExt}.out`];
            for (const name of candidates) {
                const candidatePath = await window.electronAPI.pathJoin(pathInfo.dirname, name);
                if (await window.electronAPI.checkFileExists(candidatePath)) {
                    sample.outputType = 'file';
                    sample.output = candidatePath;
                    try { logInfo('[样例测试器] 自动匹配输出文件:', candidatePath); } catch (_) { }
                    return true;
                }
            }
        } catch (error) {
            try { logWarn('[样例测试器] 自动匹配输出文件失败', error); } catch (_) { }
        }
        return false;
    }



    async prepareFreopenContext(sample: Sample | null | undefined, inputData: string | null) {
        const inputFileName = this.normalizeFreopenFileName(sample?.freopenInputFile);
        const outputFileName = this.normalizeFreopenFileName(sample?.freopenOutputFile);

        if (!inputFileName && !outputFileName) {
            return {
                runInput: inputData,
                workingDirectory: null,
                outputFilePath: null
            };
        }

        const runDir = await window.electronAPI.createSampleRunDirectory();
        try {
            if (inputFileName) {
                const inputFilePath = await window.electronAPI.pathJoin(runDir, inputFileName);
                await window.electronAPI.writeFile(inputFilePath, inputData || '');
            }
            const outputFilePath = outputFileName ? await window.electronAPI.pathJoin(runDir, outputFileName) : null;
            return { runInput: inputFileName ? '' : inputData, workingDirectory: runDir, outputFilePath };
        } catch (error) {
            await this.cleanupFreopenContext({ workingDirectory: runDir });
            throw error;
        }
    }

    async cleanupFreopenContext(context: { workingDirectory?: string | null; cleanupFiles?: Array<string | null | undefined>; outputFilePath?: string | null } | null | undefined) {
        if (context?.workingDirectory) {
            await (window.electronAPI.removeSampleRunDirectory as (dir: string) => Promise<void>)(context.workingDirectory).catch(logWarn);
        }
    }


    async runSample(id: number) {
        const runSamples = this.samples;
        const runSamplesFilePath = this.samplesFilePath;
        const runCurrentFile = this.currentFile;
        const globalSettings = { ...this.globalSettings };
        const sample = this.samples.find(s => s.id === id);
        if (!sample) return;

        const button = document.getElementById(`run-btn-${id}`);
        if (!button || button.disabled) return;

        // 必须在任何 await 之前占用按钮，否则双击会并发跑同一份样例。
        button.disabled = true;
        button.classList.add('running');

        try {
            const source = this.captureSampleSource(runCurrentFile);
            button.textContent = window.i18n ? window.i18n.t('tester.compileStatus') : '编译中';
            const result = await this.executeSample(sample, (status) => {
                if (status === 'compiling') {
                    button.textContent = window.i18n ? window.i18n.t('tester.compileStatus') : '编译中';
                } else if (status === 'cached-main') {
                    button.textContent = window.i18n ? window.i18n.t('tester.reuseCompile') : '复用编译';
                } else if (status === 'cached-spj') {
                    button.textContent = window.i18n ? window.i18n.t('tester.reuseSpj') : '复用SPJ';
                } else if (status === 'cached-grader') {
                    button.textContent = '复用 grader';
                } else if (status === 'running') {
                    button.textContent = window.i18n ? window.i18n.t('tester.running') : '运行中';
                }
            }, source, globalSettings);
            sample.result = result;
            const samplesToPersist = this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile) ? this.samples : runSamples;
            await this.saveSamplesToPath(runSamplesFilePath, samplesToPersist, globalSettings);
            if (this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile)) {
                this.updateSampleResult(id, result, sample);
            }
        } catch (error) {
            logError('运行样例失败:', error);
            sample.result = {
                status: 'CE',
                output: (error as { message: string }).message,
                time: 0
            };
            const samplesToPersist = this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile) ? this.samples : runSamples;
            await this.saveSamplesToPath(runSamplesFilePath, samplesToPersist, globalSettings);
            if (this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile)) {
                this.updateSampleResult(id, sample.result);
            }
        } finally {
            button.disabled = false;
            button.textContent = window.i18n ? window.i18n.t('tester.run') : '运行';
            button.classList.remove('running');
        }
    }

    async runAllSamples() {
        // 菜单/快捷键可绕过按钮禁用，因此必须在函数入口同步占位。
        if (this.isRunningAll) {
            logInfo('[样例测试器] 已有运行中的批次，忽略重复触发');
            return;
        }
        this.isRunningAll = true;

        const runSamples = this.samples;
        const runSamplesFilePath = this.samplesFilePath;
        const runCurrentFile = this.currentFile;
        const globalSettings = { ...this.globalSettings };

        if (runSamples.length === 0) {
            this.isRunningAll = false;
            return;
        }

        const runAllBtn = document.getElementById('run-all-samples-btn');
        if (runAllBtn) {
            runAllBtn.disabled = true;
            runAllBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" style="animation: spin 1s linear infinite;"><circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="31.416" stroke-dashoffset="31.416" stroke-linecap="round"/></svg>';
        }

        runSamples.forEach(sample => {
            const button = document.getElementById(`run-btn-${sample.id}`);
            if (button) {
                button.disabled = true;
                button.classList.add('running');
            }
        });

        let executablePath: string | null = null;
        let spjExecutablePath: string | null = null;
        let graderExecutablePath: string | null = null;
        this.deferSpjTempCleanup = true;

        try {
            const source = this.captureSampleSource(runCurrentFile);
            const useTestlib = globalSettings.useTestlib;
            const useInteractive = !!globalSettings.useInteractive;
            const spjPath = globalSettings.spjPath;
            const graderPath = globalSettings.graderPath;

            runSamples.forEach(sample => {
                const button = document.getElementById(`run-btn-${sample.id}`);
                if (button) {
                    button.textContent = window.i18n ? window.i18n.t('tester.compileStatus') : '编译中';
                }
            });

            const compileResult = (await this.compileCurrentFile(useTestlib, source)) as { cached?: boolean; executablePath?: string | null; success?: boolean; stderr?: string; stdout?: string; };
            if (!compileResult.success) {
                for (const sample of runSamples) {
                    sample.result = {
                        status: 'CE',
                        output: compileResult.stderr || compileResult.stdout || (window.i18n ? window.i18n.t('tester.compileFail') : '编译失败'),
                        time: 0
                    };
                    if (this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile)) {
                        this.updateSampleResult(sample.id, sample.result, sample);
                    }
                }
                const samplesToPersist = this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile) ? this.samples : runSamples;
                await this.saveSamplesToPath(runSamplesFilePath, samplesToPersist, globalSettings);
                return;
            }

            if (compileResult.cached) {
                this.notifyCompileCacheHit('样例程序');
                runSamples.forEach(sample => {
                    const button = document.getElementById(`run-btn-${sample.id}`);
                    if (button) {
                        button.textContent = '复用编译';
                    }
                });
            }

            executablePath = compileResult.executablePath as string | null;

            if (useInteractive) {
                if (!graderPath) {
                    for (const sample of runSamples) {
                        sample.result = {
                            status: 'CE',
                            output: window.i18n ? window.i18n.t('tester.graderPathEmpty') : 'grader.cpp 文件路径为空',
                            time: 0
                        };
                        if (this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile)) {
                            this.updateSampleResult(sample.id, sample.result, sample);
                        }
                    }
                    const samplesToPersist = this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile) ? this.samples : runSamples;
                    await this.saveSamplesToPath(runSamplesFilePath, samplesToPersist, globalSettings);
                    return;
                }

                const graderCompileResult = (await this.compileGraderFile(graderPath)) as { cached?: boolean; executablePath?: string | null; success?: boolean; stderr?: string; stdout?: string; };
                if (!graderCompileResult.success) {
                    for (const sample of runSamples) {
                        sample.result = {
                            status: 'CE',
                            output: 'grader 编译失败: ' + (graderCompileResult.stderr || graderCompileResult.stdout || (window.i18n ? window.i18n.t('tester.compileFail') : '编译失败')),
                            time: 0
                        };
                        if (this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile)) {
                            this.updateSampleResult(sample.id, sample.result, sample);
                        }
                    }
                    const samplesToPersist = this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile) ? this.samples : runSamples;
                    await this.saveSamplesToPath(runSamplesFilePath, samplesToPersist, globalSettings);
                    return;
                }

                if (graderCompileResult.cached) {
                    this.notifyCompileCacheHit('grader');
                    runSamples.forEach(sample => {
                        const button = document.getElementById('run-btn-' + sample.id);
                        if (button) {
                            button.textContent = '复用 grader';
                        }
                    });
                }
                graderExecutablePath = graderCompileResult.executablePath as string | null;
            } else if (useTestlib && spjPath) {
                const spjCompileResult = (await this.compileSpjFile(spjPath)) as { cached?: boolean; executablePath?: string | null; success?: boolean; stderr?: string; stdout?: string; };
                if (!spjCompileResult.success) {
                    for (const sample of runSamples) {
                        sample.result = {
                            status: 'CE',
                            output: `SPJ编译失败: ${spjCompileResult.stderr || spjCompileResult.stdout || (window.i18n ? window.i18n.t('tester.compileFail') : '编译失败')}`,
                            time: 0
                        };
                        if (this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile)) {
                            this.updateSampleResult(sample.id, sample.result, sample);
                        }
                    }
                    const samplesToPersist = this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile) ? this.samples : runSamples;
                    await this.saveSamplesToPath(runSamplesFilePath, samplesToPersist, globalSettings);
                    return;
                }

                if (spjCompileResult.cached) {
                    this.notifyCompileCacheHit('SPJ程序');
                    runSamples.forEach(sample => {
                        const button = document.getElementById(`run-btn-${sample.id}`);
                        if (button) {
                            button.textContent = '复用SPJ';
                        }
                    });
                }
                spjExecutablePath = spjCompileResult.executablePath as string | null;
            }

            runSamples.forEach(sample => {
                const button = document.getElementById(`run-btn-${sample.id}`);
                if (button) {
                    button.textContent = window.i18n ? window.i18n.t('tester.running') : '运行中';
                }
            });

            const logicalCores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : 2;
            const maxParallel = Math.max(1, Math.floor(logicalCores / 2));
            const workerCount = Math.min(maxParallel, runSamples.length);

            logInfo('[样例测试器] 并行运行样例', { logicalCores, workerCount, sampleCount: runSamples.length });

            let currentIndex = 0;
            const worker = async () => {
                while (true) {
                    const index = currentIndex++;
                    if (index >= runSamples.length) return;

                    const sample = runSamples[index];
                    try {
                        const result = await this.executeSampleWithCompiledProgram(sample, executablePath, spjExecutablePath, graderExecutablePath, source, globalSettings);
                        sample.result = result;
                        if (this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile)) {
                            this.updateSampleResult(sample.id, result, sample);
                        }
                    } catch (error) {
                        logError(`运行样例 ${sample.id} 失败:`, error);
                        sample.result = {
                            status: 'RE',
                            output: (error as { message: string }).message,
                            time: 0
                        };
                        if (this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile)) {
                            this.updateSampleResult(sample.id, sample.result, sample);
                        }
                    }
                }
            };

            const workers = Array.from({ length: workerCount }, worker);
            await Promise.all(workers);

            const samplesToPersist = this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile) ? this.samples : runSamples;
            await this.saveSamplesToPath(runSamplesFilePath, samplesToPersist, globalSettings);

        } catch (error) {
            logError('[样例测试器] 运行所有样例失败:', error);
            const message = (error as { message?: string } | null | undefined)?.message || String(error);
            for (const sample of runSamples) {
                sample.result = { status: 'CE', output: message, time: 0 };
                if (this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile)) {
                    this.updateSampleResult(sample.id, sample.result, sample);
                }
            }
            try {
                const samplesToPersist = this.isCurrentSamplesContext(runSamplesFilePath, runCurrentFile) ? this.samples : runSamples;
                await this.saveSamplesToPath(runSamplesFilePath, samplesToPersist, globalSettings);
            } catch (_) { }
            this.showCompileOutputForResult('样例运行', { success: false, stderr: message });
        } finally {
            this.isRunningAll = false;
            this.deferSpjTempCleanup = false;
            await this.cleanupSpjTempFiles();
            // 主程序编译结果会被缓存复用，这里不删除可执行文件。
            // SPJ 编译结果同样会被缓存复用，这里不删除可执行文件。

            if (runAllBtn) {
                runAllBtn.disabled = false;
                runAllBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14"><path d="M4 2l8 5-8 5V2z" fill="currentColor"/></svg>';
            }

            runSamples.forEach(sample => {
                const button = document.getElementById(`run-btn-${sample.id}`);
                if (button) {
                    button.disabled = false;
                    button.textContent = window.i18n ? window.i18n.t('tester.run') : '运行';
                    button.classList.remove('running');
                }
            });
        }
    }

    async executeInteractiveSample(sample: Sample, executablePath: string, graderExecutablePath: string, filePath: string, graderPath: string) {
        if (!graderExecutablePath) {
            return {
                status: 'CE',
                output: window.i18n ? window.i18n.t('tester.graderPathEmpty') : 'grader.cpp 文件路径为空',
                rawOutput: '',
                expectedOutput: '',
                stderr: '',
                outputSizeBytes: 0,
                outputExpanded: false,
                time: 0,
                interactive: true
            };
        }

        let inputData = '';
        if (sample.inputType === 'file') {
            try {
                inputData = await window.electronAPI.readFileContent(sample.input as string);
            } catch (error) {
                throw new Error((window.i18n ? window.i18n.t('tester.cannotReadInputFile', {msg: (error as { message: string }).message}) : '无法读取输入文件: ' + (error as { message: string }).message));
            }
        } else {
            inputData = sample.input || '';
        }

        const suffix = Date.now() + '_' + (++this.interactiveTempSequence) + '_' + (sample.id || 'x');
        const inputFilePath = await window.electronAPI.saveTempFile(
            'interactive_input_' + suffix + '.txt',
            inputData
        );

        try {
            const contestantWorkingDirectory = await window.electronAPI.pathDirname(filePath);
            const graderWorkingDirectory = graderPath ? await window.electronAPI.pathDirname(graderPath) : null;
            const runResult = (await window.electronAPI.runInteractive({
                contestantExecutablePath: executablePath,
                graderExecutablePath,
                inputFilePath,
                contestantWorkingDirectory,
                graderWorkingDirectory,
                timeLimit: sample.timeLimit,
                memoryLimit: sample.memoryLimit,
                skipPreKill: true
            })) as NonNullable<Awaited<ReturnType<typeof window.electronAPI.runInteractive>>>;

            let status;
            if (runResult.outputLimitExceeded) {
                status = 'OLE';
            } else if (runResult.memoryLimitExceeded) {
                status = 'MLE';
            } else if (runResult.timeout) {
                status = 'TLE';
            } else if (runResult.contestantExitCode !== 0 && runResult.contestantExitCode !== null) {
                status = 'RE';
            } else if (runResult.graderExitCode !== 0 && runResult.graderExitCode !== null) {
                status = 'WA';
            } else if (runResult.contestantExitCode === 0 && runResult.graderExitCode === 0) {
                status = 'AC';
            } else {
                status = 'RE';
            }

            const output = runResult.output || '';
            return {
                status,
                output: this.truncateOutput(output),
                rawOutput: output,
                expectedOutput: '',
                stderr: runResult.stderr || '',
                outputSizeBytes: this.getOutputSizeBytes(output),
                outputExpanded: false,
                time: runResult.time,
                memoryBytes: runResult.memoryBytes,
                usedSpj: false,
                spjOutput: '',
                interactive: true,
                contestantExitCode: runResult.contestantExitCode,
                graderExitCode: runResult.graderExitCode
            };
        } finally {
            try {
                await window.electronAPI.deleteTempFile(inputFilePath);
            } catch (_) { }
        }
    }

    async executeSampleWithCompiledProgram(sample: Sample, executablePath: string | null, spjExecutablePath: string | null, graderExecutablePath: string | null, source: { filePath: string }, settings: { useInteractive?: boolean; useTestlib?: boolean; spjPath?: string; graderPath?: string }) {
        const useInteractive = !!settings.useInteractive;
        if (useInteractive) {
            return await this.executeInteractiveSample(sample, executablePath as string, graderExecutablePath as string, source.filePath, settings.graderPath as string);
        }

        const useTestlib = settings.useTestlib;
        const spjPath = settings.spjPath as string;

        try {
            let inputData = '';
            if (sample.inputType === 'file') {
                try {
                    inputData = await window.electronAPI.readFileContent(sample.input as string);
                } catch (error) {
                    throw new Error((window.i18n ? window.i18n.t('tester.cannotReadInputFile', {msg: (error as { message: string }).message}) : `无法读取输入文件: ${(error as { message: string }).message}`));
                }
            } else {
                inputData = sample.input || '';
            }


            let expectedOutput = '';
            if (sample.outputType === 'file') {
                try {
                    expectedOutput = await window.electronAPI.readFileContent(sample.output as string);
                } catch (error) {
                    throw new Error((window.i18n ? window.i18n.t('tester.cannotReadOutputFile', {msg: (error as { message: string }).message}) : `无法读取输出文件: ${(error as { message: string }).message}`));
                }
            } else {
                expectedOutput = sample.output || '';
            }

            const freopenContext = await this.prepareFreopenContext(sample, inputData);
            let runResult;
            let actualOutput = '';
            try {
                const runOptions = freopenContext.workingDirectory
                    ? { executablePath, workingDirectory: freopenContext.workingDirectory }
                    : executablePath;
                runResult = await this.runProgram(runOptions, freopenContext.runInput, sample.timeLimit as number, sample.memoryLimit as number);
                actualOutput = await this.resolveProgramOutput(runResult, freopenContext);
            } finally {
                await this.cleanupFreopenContext(freopenContext);
            }

            let status;
            let spjUsed = false;
            let spjOutput = '';

            if (runResult.outputLimitExceeded) {
                status = 'OLE';
                try {
                    logWarn('[样例测试器][OLE]', {
                        sampleId: sample.id,
                        limitBytes: runResult.outputLimitBytes,
                        capturedBytes: runResult.capturedOutputBytes,
                        observedBytes: runResult.observedOutputBytes
                    });
                } catch (_) { }
            } else if (runResult.memoryLimitExceeded) {
                status = 'MLE';
                try { logWarn('[样例测试器][MLE]', { sampleId: sample.id, durationMs: runResult.time, limitMb: sample.memoryLimit, memoryBytes: runResult.memoryBytes }); } catch (_) { }
            } else if (runResult.timeout) {
                status = 'TLE';
                try { logInfo('[样例测试器][TLE]', { sampleId: sample.id, durationMs: runResult.time, limitMs: sample.timeLimit }); } catch (_) { }
            } else if (runResult.exitCode !== 0) {
                status = 'RE';
                try { logWarn('[样例测试器][RE]', { sampleId: sample.id, exitCode: runResult.exitCode, stderrBytes: (runResult.stderr || '').length, durationMs: runResult.time }); } catch (_) { }
            } else {
                if (useTestlib && spjExecutablePath) {
                    const normalizedActual = actualOutput.trimEnd();
                    const normalizedExpected = expectedOutput.trimEnd();

                    const spjExists = await window.electronAPI.checkFileExists(spjExecutablePath);

                    if (!spjExists) {
                        status = 'WA';
                    } else {
                        const spjJudgeResult = await this.judgeWithSpj(spjExecutablePath, inputData, normalizedActual, normalizedExpected);
                        status = spjJudgeResult.status;
                        spjOutput = spjJudgeResult.output;
                    }
                    spjUsed = true;
                } else {
                    status = this.compareOutput(actualOutput, expectedOutput) as string;
                    if (status === 'WA') {
                        const diff = this.getDifferenceInfo((actualOutput || '').trimEnd(), (expectedOutput || '').trimEnd());
                        try {
                            const diffText = diff ? `${diff.line}:${diff.char}` : 'none';
                            const inputSource = sample.inputType === 'file' ? `file:${sample.input}` : 'manual';
                            const expectedSource = sample.outputType === 'file' ? `file:${sample.output}` : 'manual';
                            logInfo(`[样例测试器][WA] sampleId=${sample.id} inputSource=${inputSource} expectedSource=${expectedSource} actualLen=${(actualOutput || '').length} expectedLen=${(expectedOutput || '').length} firstDiff=${diffText}`);
                        } catch (_) { }
                    }
                }
            }

            return {
                status: status,
                output: this.truncateOutput(actualOutput),
                rawOutput: actualOutput,
                expectedOutput,
                stderr: runResult.stderr || '',
                outputSizeBytes: this.getOutputSizeBytes(actualOutput),
                outputExpanded: false,
                time: runResult.time,
                memoryBytes: runResult.memoryBytes,
                usedSpj: spjUsed
                ,spjOutput
            };
        } catch (error) {
            throw error;
        }
    }

    async executeSample(sample: Sample, statusCallback: ((status: string) => void) | null, source: { filePath: string; editorPath?: unknown; editor: { getFilePath?: () => unknown; filePath?: unknown; getValue: () => string } | null; content: string }, settings: { useInteractive?: boolean; useTestlib?: boolean; spjPath?: string; graderPath?: string }) {
        const useInteractive = !!settings.useInteractive;
        const useTestlib = sample.useTestlib !== undefined ? sample.useTestlib : settings.useTestlib;

        const spjPath = sample.spjPath || settings.spjPath;
        const graderPath = settings.graderPath;

        logInfo('[样例测试器] 执行样例调试信息:');
        logInfo('- 样例ID:', sample.id);
        logInfo('- 使用testlib:', useTestlib);
        logInfo('- SPJ路径:', spjPath);
        logInfo('- 全局设置:', settings);

        if (statusCallback) statusCallback('compiling');

        const compileResult = (await this.compileCurrentFile(useTestlib, source)) as { cached?: boolean; executablePath?: string | null; success?: boolean; stderr?: string; stdout?: string; };
        if (!compileResult.success) {
            return {
                status: 'CE',
                output: compileResult.stderr || compileResult.stdout || '编译失败',
                time: 0
            };
        }
        if (compileResult.cached) {
            this.notifyCompileCacheHit('样例程序');
            if (statusCallback) statusCallback('cached-main');
        }

        let executablePath = compileResult.executablePath;
        let spjExecutablePath: string | null = null;
        let graderExecutablePath: string | null = null;

        try {
            if (useInteractive) {
                if (!graderPath) {
                    return {
                        status: 'CE',
                        output: window.i18n ? window.i18n.t('tester.graderPathEmpty') : 'grader.cpp 文件路径为空',
                        time: 0
                    };
                }

                const graderCompileResult = (await this.compileGraderFile(graderPath)) as { cached?: boolean; executablePath?: string | null; success?: boolean; stderr?: string; stdout?: string; };
                if (!graderCompileResult.success) {
                    return {
                        status: 'CE',
                        output: 'grader 编译失败: ' + (graderCompileResult.stderr || graderCompileResult.stdout || (window.i18n ? window.i18n.t('tester.compileFail') : '编译失败')),
                        time: 0
                    };
                }
                if (graderCompileResult.cached) {
                    this.notifyCompileCacheHit('grader');
                    if (statusCallback) statusCallback('cached-grader');
                }
                graderExecutablePath = graderCompileResult.executablePath as string | null;
            } else if (useTestlib && spjPath) {
                logInfo('[样例测试器] 开始编译SPJ程序:', spjPath);
                const spjCompileResult = (await this.compileSpjFile(spjPath)) as { cached?: boolean; executablePath?: string | null; success?: boolean; stderr?: string; stdout?: string; };

                if (!spjCompileResult.success) {
                    return {
                        status: 'CE',
                        output: `SPJ编译失败: ${spjCompileResult.stderr || spjCompileResult.stdout || '编译失败'}`,
                        time: 0
                    };
                }
                if (spjCompileResult.cached) {
                    this.notifyCompileCacheHit('SPJ程序');
                    if (statusCallback) statusCallback('cached-spj');
                }
                spjExecutablePath = spjCompileResult.executablePath as string | null;

            } else {

            }

            let inputData = '';
            if (sample.inputType === 'file') {
                try {
                    inputData = await window.electronAPI.readFileContent(sample.input as string);
                } catch (error) {
                    throw new Error(`无法读取输入文件: ${(error as { message: string }).message}`);
                }
            } else {
                inputData = sample.input || '';
            }

            if (useInteractive) {
                if (statusCallback) statusCallback('running');
                return await this.executeInteractiveSample(sample, executablePath as string, graderExecutablePath as string, source.filePath, settings.graderPath as string);
            }

            let expectedOutput = '';
            if (sample.outputType === 'file') {
                try {
                    expectedOutput = await window.electronAPI.readFileContent(sample.output as string);
                } catch (error) {
                    throw new Error(`无法读取输出文件: ${(error as { message: string }).message}`);
                }
            } else {
                expectedOutput = sample.output || '';
            }

            if (statusCallback) {
                statusCallback('running');
            }
            const freopenContext = await this.prepareFreopenContext(sample, inputData);
            let runResult;
            let actualOutput = '';
            try {
                const runOptions = freopenContext.workingDirectory
                    ? { executablePath, workingDirectory: freopenContext.workingDirectory }
                    : executablePath;
                runResult = await this.runProgram(runOptions, freopenContext.runInput, sample.timeLimit as number, sample.memoryLimit as number);
                actualOutput = await this.resolveProgramOutput(runResult, freopenContext);
            } finally {
                await this.cleanupFreopenContext(freopenContext);
            }

            let status;
            let spjUsed = false;
            let spjOutput = '';

            try {
                if (runResult.outputLimitExceeded) {
                    status = 'OLE';
                    try {
                        logWarn('[样例测试器][OLE]', {
                            sampleId: sample.id,
                            limitBytes: runResult.outputLimitBytes,
                            capturedBytes: runResult.capturedOutputBytes,
                            observedBytes: runResult.observedOutputBytes
                        });
                    } catch (_) { }
                } else if (runResult.memoryLimitExceeded) {
                    status = 'MLE';
                    try { logWarn('[样例测试器][MLE]', { sampleId: sample.id, durationMs: runResult.time, limitMb: sample.memoryLimit, memoryBytes: runResult.memoryBytes }); } catch (_) { }
                } else if (runResult.timeout) {
                    status = 'TLE';
                    try { logInfo('[样例测试器][TLE]', { sampleId: sample.id, durationMs: runResult.time, limitMs: sample.timeLimit }); } catch (_) { }
                } else if (runResult.exitCode !== 0) {
                    status = 'RE';
                    try { logWarn('[样例测试器][RE]', { sampleId: sample.id, exitCode: runResult.exitCode, stderrBytes: (runResult.stderr || '').length, durationMs: runResult.time }); } catch (_) { }
                } else {
                    if (useTestlib && spjExecutablePath) {
                        const normalizedActual = actualOutput.trimEnd();
                        const normalizedExpected = expectedOutput.trimEnd();

                        const spjExists = await window.electronAPI.checkFileExists(spjExecutablePath);

                        if (!spjExists) {

                            status = 'WA';
                        } else {
                            const spjJudgeResult = await this.judgeWithSpj(spjExecutablePath, inputData, normalizedActual, normalizedExpected);
                            status = spjJudgeResult.status;
                            spjOutput = spjJudgeResult.output;

                        }
                        spjUsed = true;
                    } else {
                        status = this.compareOutput(actualOutput, expectedOutput) as string;
                        if (status === 'WA') {
                            const diff = this.getDifferenceInfo((actualOutput || '').trimEnd(), (expectedOutput || '').trimEnd());
                            try {
                                const diffText = diff ? `${diff.line}:${diff.char}` : 'none';
                                const inputSource = sample.inputType === 'file' ? `file:${sample.input}` : 'manual';
                                const expectedSource = sample.outputType === 'file' ? `file:${sample.output}` : 'manual';
                                logInfo(`[样例测试器][WA] sampleId=${sample.id} inputSource=${inputSource} expectedSource=${expectedSource} actualLen=${(actualOutput || '').length} expectedLen=${(expectedOutput || '').length} firstDiff=${diffText}`);
                            } catch (_) { }
                        }
                    }
                }
            } finally {
            }

            return {
                status: status,
                output: this.truncateOutput(actualOutput),
                rawOutput: actualOutput,
                expectedOutput,
                stderr: runResult.stderr || '',
                outputSizeBytes: this.getOutputSizeBytes(actualOutput),
                outputExpanded: false,
                time: runResult.time,
                memoryBytes: runResult.memoryBytes,
                usedSpj: spjUsed
                ,spjOutput
            };
        } finally {
            // 主程序编译结果会被缓存复用，这里不删除可执行文件。
        }
    }

    computeStableHash(text: string): string {
        const str = String(text || '');
        let hash = 2166136261;
        for (let i = 0; i < str.length; i++) {
            hash ^= str.charCodeAt(i);
            hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
        }
        return (hash >>> 0).toString(16).padStart(8, '0');
    }

    buildMainCompileCacheKey({
        content,
        currentFile,
        compilerPath,
        compilerArgs,
        useTestlib,
        testlibIncludePath
    }: { content?: string; currentFile?: string; compilerPath?: string; compilerArgs?: string; useTestlib?: boolean; testlibIncludePath?: string }) {
        const payload = [
            currentFile || '',
            compilerPath || '',
            compilerArgs || '',
            useTestlib ? '1' : '0',
            testlibIncludePath || '',
            content || ''
        ].join('\n<oicpp-sample-cache>\n');
        return this.computeStableHash(payload);
    }

    buildSpjCompileCacheKey({
        spjPath,
        spjContent,
        compilerPath,
        compilerArgs,
        testlibIncludePath
    }: { spjPath?: string; spjContent?: string; compilerPath?: string; compilerArgs?: string; testlibIncludePath?: string }) {
        const payload = [
            spjPath || '',
            compilerPath || '',
            compilerArgs || '',
            testlibIncludePath || '',
            spjContent || ''
        ].join('\n<oicpp-spj-cache>\n');
        return this.computeStableHash(payload);
    }

    buildGraderCompileCacheKey({
        graderPath,
        graderContent,
        compilerPath,
        compilerArgs,
        testlibIncludePath
    }: { graderPath?: string; graderContent?: string; compilerPath?: string; compilerArgs?: string; testlibIncludePath?: string }) {
        const payload = [
            graderPath || '',
            compilerPath || '',
            compilerArgs || '',
            testlibIncludePath || '',
            graderContent || ''
        ].join('\n<oicpp-grader-cache>\n');
        return this.computeStableHash(payload);
    }

    notifyCompileCacheHit(targetName: string) {
        const brief = (window.i18n ? window.i18n.t('tester.compileCacheHit', {target: targetName}) : `${targetName}已复用上次的编译结果`);
        const msg = `[样例测试器] ${brief}`;
        try { logInfo(msg); } catch (_) { }

        try {
            window.oicppApp?.showMessage?.(brief, 'info');
        } catch (_) { }

        const manager = window.compilerManager;
        if (!manager) return;
        try {
            manager.setStatus?.(brief);
            manager.appendOutput?.(`${msg}\n`, 'info');
        } catch (_) { }
    }

    captureSampleSource(filePath: string | null) {
        const editor = window.editorManager?.currentEditor;
        const editorPath = editor?.getFilePath?.() || editor?.filePath;
        const normalize = (value: unknown) => String(value || '').replace(/\\/g, '/');
        if (!filePath || normalize(editorPath) !== normalize(filePath)) {
            throw new Error('当前编辑器文件已切换，请等待样例面板刷新后重试');
        }
        const content = (editor as { getValue: () => string }).getValue();
        if (!content.trim()) {
            throw new Error(window.i18n ? window.i18n.t('tester.fileEmpty') : '文件内容为空');
        }
        return { filePath, editorPath, editor, content };
    }

    async compileCurrentFile(useTestlib = false, source: { filePath: string; editorPath?: unknown; editor: { getFilePath?: () => unknown; filePath?: unknown; getValue: () => string } | null; content: string } = this.captureSampleSource(this.currentFile)) {
        const { filePath, editorPath, editor, content } = source;
        if (!window.electronAPI?.saveFile) throw new Error('保存文件接口不可用');
        await window.electronAPI.saveFile(filePath, content);
        if ((editor?.getFilePath?.() || editor?.filePath) === editorPath && editor?.getValue() === content) {
            window.tabManager?.markTabAsSavedByUniqueKey?.(filePath.replace(/\\/g, '/'));
        }

        const settings = await window.electronAPI.getAllSettings();
        const compilerPath = settings.compilerPath;
        let compilerArgs = settings.compilerArgs || '-std=c++14 -O2';
        let testlibIncludePath = '';

        if (!compilerPath) {
            throw new Error(window.i18n ? window.i18n.t('tester.setCompilerFirst') : '请先设置编译器路径');
        }

        if (useTestlib) {
            if (settings.testlibPath) {
                const pathInfo = await window.electronAPI.getPathInfo(settings.testlibPath as string) as { dirname: string };
                testlibIncludePath = pathInfo.dirname;
            } else {
                const pathInfo = await window.electronAPI.getPathInfo(compilerPath as string) as { dirname: string };
                testlibIncludePath = await window.electronAPI.pathJoin(pathInfo.dirname, '..', 'include');
            }
            compilerArgs += ` -I"${testlibIncludePath}"`;
        }

        const cacheKey = this.buildMainCompileCacheKey({
            content,
            currentFile: filePath,
            compilerPath,
            compilerArgs,
            useTestlib,
            testlibIncludePath
        });

        const isWin = (typeof window !== 'undefined' && window.process && window.process.platform === 'win32');
        const cachedExeName = `sample_${cacheKey}${isWin ? '.exe' : ''}`;

        if (
            this.mainCompileCache.key === cacheKey &&
            this.mainCompileCache.executablePath &&
            await window.electronAPI.checkFileExists(this.mainCompileCache.executablePath)
        ) {
            logInfo('[样例测试器] 命中编译缓存，跳过编译');
            return {
                success: true,
                cached: true,
                executablePath: this.mainCompileCache.executablePath,
                stdout: '',
                stderr: '',
                warnings: [],
                errors: [],
                diagnostics: []
            };
        }

        const currentFilePathInfo = await window.electronAPI.getPathInfo(filePath);
        const tempDir = await window.electronAPI.pathJoin(await window.electronAPI.getUserHome(), '.oicpp', 'codeTemp');
        await window.electronAPI.ensureDirectory(tempDir);
        const executableFile = await window.electronAPI.pathJoin(tempDir, cachedExeName);

        const result = await window.electronAPI.compileFile({
            inputFile: filePath,
            outputFile: executableFile,
            compilerPath: compilerPath,
            compilerArgs,
            workingDirectory: currentFilePathInfo?.dirname || tempDir
        }) as { success?: boolean; executablePath?: string | null; diagnostics?: unknown; stderr?: string; output?: string; error?: unknown };

            if (result.success) {
                this.mainCompileCache = {
                    key: cacheKey,
                    executablePath: executableFile
                };
                result.executablePath = executableFile;
                if (window.editorManager && window.editorManager.clearDiagnostics) {
                    window.editorManager.clearDiagnostics();
                }
            } else {
                this.mainCompileCache = {
                    key: null,
                    executablePath: null
                };
            }
            if (!result.success && result.diagnostics && window.editorManager && window.editorManager.applyDiagnostics) {
                window.editorManager.applyDiagnostics(Array.isArray(result.diagnostics) ? result.diagnostics : []);
            }

            if (!result.success) {
                this.showCompileOutputForResult('样例编译', result);
            }

        return result;
    }

    async runProgram(executablePath: unknown, input: unknown, timeLimit: number, memoryLimit: number): Promise<{ success?: boolean; outputLimitExceeded?: boolean; output?: string; stdout?: string; stderr?: string; expectedOutput?: string; exitCode?: number; graderExitCode?: number; contestantExitCode?: number; time?: number; memoryBytes?: number; outputLimitBytes?: number; capturedOutputBytes?: number; observedOutputBytes?: number; timeout?: boolean; memoryLimitExceeded?: boolean; error?: unknown }> {
        const execOptions: { skipPreKill: boolean; executablePath?: unknown; memoryLimit?: number; timeLimit?: number } = typeof executablePath === 'object'
            ? { ...(executablePath as Record<string, unknown>), skipPreKill: true }
            : { executablePath, skipPreKill: true };
        if (memoryLimit !== undefined) {
            execOptions.memoryLimit = memoryLimit;
        }
        return await window.electronAPI.runProgram(execOptions, input, timeLimit, memoryLimit) as { success?: boolean; outputLimitExceeded?: boolean; output?: string; stdout?: string; stderr?: string; expectedOutput?: string; exitCode?: number; graderExitCode?: number; contestantExitCode?: number; time?: number; memoryBytes?: number; outputLimitBytes?: number; capturedOutputBytes?: number; observedOutputBytes?: number; timeout?: boolean; memoryLimitExceeded?: boolean; error?: unknown };
    }

    compareOutput(actual: unknown, expected: unknown): string {
        const normalize = (str: unknown): string => {
            return String(str || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
                .map(line => line.trimEnd())
                .join('\n')
                .replace(/\n+$/, '');
        };

        const normalizedActual = normalize(actual || '');
        const normalizedExpected = normalize(expected || '');

        return normalizedActual === normalizedExpected ? 'AC' : 'WA';
    }

    truncateOutput(output: unknown): string {
        if (!output) return '';
        if ((output as string).length > 1000) {
            return (output as string).substring(0, 1000) + '\n... [输出过长，已截断]';
        }
        return output as string;
    }

    getOutputSizeBytes(output: unknown): number {
        const safeOutput = output == null ? '' : String(output);
        try {
            return new TextEncoder().encode(safeOutput).length;
        } catch (_) {
            return safeOutput.length;
        }
    }

    getOutputSizeMbText(result: SampleResult | null | undefined): string {
        const fullOutput = result?.rawOutput ?? result?.output ?? '';
        const bytes = (result && Number.isFinite(result.outputSizeBytes) && (result.outputSizeBytes as number) > 0)
            ? (result.outputSizeBytes as number)
            : this.getOutputSizeBytes(fullOutput);
        return (bytes / (1024 * 1024)).toFixed(2);
    }

    isOutputTruncated(result: SampleResult | null | undefined): boolean {
        if (!result) return false;
        const compactOutput = result.output || '';
        const fullOutput = result.rawOutput || compactOutput;
        if (fullOutput.length > 1000) {
            return true;
        }
        if (fullOutput.length > compactOutput.length) {
            return true;
        }
        return fullOutput.split('\n').length > 100;
    }

    processOutputForDisplay(output: string | null | undefined, result: SampleResult | null | undefined, sampleId: number): string {
        const fullOutput = result?.rawOutput || output || '';

        if (result?.outputExpanded) {
            return fullOutput;
        }

        const charLimitedOutput = this.truncateOutput(fullOutput);
        const displayBase = charLimitedOutput || fullOutput;

        const lines = displayBase.split('\n');
        const maxLines = 100;

        if (lines.length > maxLines) {
            const truncatedOutput = lines.slice(0, maxLines).join('\n');
            return truncatedOutput + '\n[输出过大，已省略]';
        }
        return displayBase;
    }

    getDifferenceInfo(actual: unknown, expected: unknown): { line?: number; char?: number } | null {
        const actualLines = (actual as string).split('\n');
        const expectedLines = (expected as string).split('\n');

        const maxCompareLines = Math.max(actualLines.length, expectedLines.length);

        for (let i = 0; i < maxCompareLines; i++) {
            const actualLine = actualLines[i] || '';
            const expectedLine = expectedLines[i] || '';
            if (actualLine.trimEnd() !== expectedLine.trimEnd()) {
                let diffChar = 0;
                const minLength = Math.min(actualLine.length, expectedLine.length);
                while (diffChar < minLength && actualLine[diffChar] === expectedLine[diffChar]) {
                    diffChar++;
                }
                return {
                    line: i + 1,
                    char: diffChar + 1
                };
            }
        }

        return null;
    }


    escapeHtml(text: unknown): string {
        const div = document.createElement('div');
        div.textContent = text as string | null;
        return div.innerHTML || '';
    }

    escapeAttribute(text: unknown): string {
        return this.escapeHtml(String(text ?? ''))
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    createHighlightedOutput(actual: unknown, expected: unknown): string {
        const actualLines = String(actual || '').split('\n');
        const expectedLines = String(expected || '').split('\n');
        const maxLines = 100;

        let result = '';
        const maxCompareLines = Math.max(actualLines.length, expectedLines.length);
        const displayLines = Math.min(maxLines, maxCompareLines);

        for (let i = 0; i < displayLines; i++) {
            const actualLine = actualLines[i] || '';
            const expectedLine = expectedLines[i] || '';

            if (i < expectedLines.length && actualLine.trimEnd() !== expectedLine.trimEnd()) {
                let diffChar = 0;
                const minLength = Math.min(actualLine.length, expectedLine.length);
                while (diffChar < minLength && actualLine[diffChar] === expectedLine[diffChar]) {
                    diffChar++;
                }

                const beforeDiff = this.escapeHtml(actualLine.substring(0, diffChar));
                const diffCharacter = actualLine.length > diffChar ? this.escapeHtml(actualLine.substring(diffChar, diffChar + 1)) : '';
                const afterDiff = actualLine.length > diffChar + 1 ? this.escapeHtml(actualLine.substring(diffChar + 1)) : '';

                if (diffCharacter) {
                    result += beforeDiff + `<span class="diff-highlight">${diffCharacter}</span>` + afterDiff;
                } else {
                    const icon = (window.uiIcons && typeof window.uiIcons.svg === 'function') ? window.uiIcons.svg('emptyBox') : '';
                    result += beforeDiff + `<span class="diff-highlight">${icon}</span>`;
                }
            } else {
                result += this.escapeHtml(actualLine);
            }

            if (i < displayLines - 1) {
                result += '\n';
            }
        }

        if (actualLines.length > maxLines) {
            result += '\n[输出过大，已省略]';
        }

        return result;
    }

    updateSampleResult(id: number, result: SampleResult, sample: Sample | null = null) {
        const stderrTextarea = document.getElementById(`stderr-${id}`);
        if (stderrTextarea) {
            stderrTextarea.value = result?.stderr || '';
            (stderrTextarea.closest('.stderr-output-group') as HTMLElement).style.display = result?.stderr ? '' : 'none';
        }
        const spjOutputTextarea = document.getElementById(`spj-output-${id}`);
        if (spjOutputTextarea) {
            spjOutputTextarea.value = result?.spjOutput || '';
            (spjOutputTextarea.closest('.spj-output-group') as HTMLElement).style.display = result?.spjOutput ? '' : 'none';
        }
        const element = document.querySelector(`[data-sample-id="${id}"]`);
        if (!element) return;

        const statusContainer = element.querySelector('.sample-status') as HTMLElement;
        let statusBadge = `<span class="status-badge status-${(result.status as string).toLowerCase()}">${result.status}</span>`;

        if (result.time !== undefined) {
            statusBadge += `<span style="color: #858585; font-size: 11px; margin-left: 8px;">${result.time}ms</span>`;
        }
        if (Number.isFinite(result.memoryBytes)) {
            statusBadge += `<span style="color: #858585; font-size: 11px; margin-left: 8px;">${((result.memoryBytes as number) / (1024 * 1024)).toFixed(1)}MB</span>`;
        }

        statusContainer.innerHTML = statusBadge;

        const outputContainer = element.querySelector('.program-output-container');
        const outputTextarea = element.querySelector('.program-output');
        const diffInfo = element.querySelector('.diff-info');
        const expandBtn = element.querySelector('.expand-output-btn');
        const truncated = this.isOutputTruncated(result);
        const isExpanded = !!result.outputExpanded;

        if (expandBtn) {
            (expandBtn as HTMLElement).style.display = truncated ? 'inline-flex' : 'none';
            expandBtn.textContent = isExpanded ? (window.i18n ? window.i18n.t('tester.collapse') : '收起') : (window.i18n ? window.i18n.t('tester.expand') : '展开');
            expandBtn.title = isExpanded ? (window.i18n ? window.i18n.t('tester.collapse') + ' ' + window.i18n.t('tester.actualOutput') : '收起输出') : (window.i18n ? window.i18n.t('tester.expand') + ' ' + window.i18n.t('tester.actualOutput') : '展开完整输出');
        }

        if (outputTextarea && outputContainer) {
            const processedOutput = this.processOutputForDisplay(result.output || '', result, id);

            const usedSpj = result.usedSpj || false;

            if (result.status === 'WA' && !usedSpj && !isExpanded) {
                if (!sample) {
                    sample = this.samples.find(s => s.id === id) || null;
                }
                if (sample) {
                    // For file-backed samples, sample.output is the file path rather
                    // than the expected text.  Use the exact content read during the
                    // test run so the rendered first-difference location matches the
                    // comparison result.
                    const expectedOutput = Object.prototype.hasOwnProperty.call(result, 'expectedOutput')
                        ? result.expectedOutput
                        : (sample.output || '');
                    const actualOutput = result.rawOutput || result.output || '';

                    const diffPosition = this.getDifferenceInfo(actualOutput, expectedOutput);
                    if (diffPosition && diffInfo) {
                        diffInfo.textContent = window.i18n ? window.i18n.t('compare.diffPosition', {line: diffPosition.line, char: diffPosition.char}) : `(第 ${diffPosition.line} 行第 ${diffPosition.char} 字符有差异)`;
                        (diffInfo as HTMLElement).style.display = 'inline';
                    }

                    // 高亮使用未截断的原始输出（但限制总量防止极端输出卡死界面）。
                    const highlightSource = String(actualOutput || '').slice(0, 20000);
                    const highlightedOutput = this.createHighlightedOutput(highlightSource, expectedOutput);

                    (outputTextarea as HTMLElement).style.display = 'none';

                    let highlightDiv = outputContainer.querySelector('.highlighted-output') as HTMLElement | null;
                    if (!highlightDiv) {
                        highlightDiv = document.createElement('div');
                        highlightDiv.className = 'highlighted-output';
                        outputContainer.appendChild(highlightDiv);
                    }
                    highlightDiv.innerHTML = highlightedOutput;
                    highlightDiv.style.display = 'block';
                }
            } else {
                outputTextarea.value = processedOutput;
                (outputTextarea as HTMLElement).style.display = 'block';

                if (diffInfo) {
                    (diffInfo as HTMLElement).style.display = 'none';
                }

                const highlightDiv = outputContainer.querySelector('.highlighted-output') as HTMLElement | null;
                if (highlightDiv) {
                    highlightDiv.style.display = 'none';
                }

                this.autoResizeProgramOutput(outputTextarea as HTMLTextAreaElement);
            }
        }

        const outputControls = element.querySelector('.output-controls');
        if (outputControls) {
            const hasOutput = !!(result.rawOutput || result.output);
            (outputControls as HTMLElement).style.display = hasOutput ? 'flex' : 'none';
        }

        element.classList.remove('success', 'error');
        if (result.status === 'AC') {
            element.classList.add('success');
            element.classList.remove('expanded');
        } else {
            element.classList.add('error');
        }

        this.updateSummary();
    }

    async exportSampleOutput(sampleId: number) {
        try {
            const sample = this.samples.find(s => s.id === sampleId);
            if (!sample || !sample.result || !sample.result.output) {
                logWarn('没有可导出的输出数据');
                return;
            }

            const result = await window.electronAPI.showSaveDialog({
                title: window.i18n ? window.i18n.t('tester.exportOutput') : '导出样例输出',
                defaultPath: `sample_${sampleId}_output.txt`,
                filters: [
                    { name: '文本文件', extensions: ['txt'] },
                    { name: '所有文件', extensions: ['*'] }
                ]
            });

            if (result && !result.canceled && result.filePath) {
                await window.electronAPI.saveFile(result.filePath, sample.result.rawOutput || sample.result.output);

                const statusContainer = document.querySelector(`[data-sample-id="${sampleId}"] .sample-status`);
                if (statusContainer) {
                    const originalContent = statusContainer.innerHTML;
                    statusContainer.innerHTML = '<span style="color: #4CAF50; font-size: 11px;">' + (window.i18n ? window.i18n.t('tester.exported') : '已导出') + '</span>';
                    setTimeout(() => {
                        statusContainer.innerHTML = originalContent;
                    }, 2000);
                }
            }
        } catch (error) {
            logError('导出样例输出失败:', error);
        }
    }

    async toggleExpandOutput(sampleId: number) {
        const sample = this.samples.find(s => s.id === sampleId);
        if (!sample || !sample.result) {
            return;
        }

        const result = sample.result;
        if (!this.isOutputTruncated(result)) {
            return;
        }

        if (result.outputExpanded) {
            result.outputExpanded = false;
            this.updateSampleResult(sampleId, result, sample);
            this.saveSamples();
            return;
        }

        const sizeMbText = this.getOutputSizeMbText(result);
        const message = `${window.i18n ? window.i18n.t('tester.expandConfirmMsg', {size: sizeMbText}) : `当前输出大小约 ${sizeMbText} MB。<br><br>过大的输出可能导致界面或进程无响应，是否仍要展开完整输出？`}`;

        let shouldExpand = false;
        try {
            if (window.dialogManager?.showActionDialog) {
                const action = await window.dialogManager.showActionDialog((window.i18n ? window.i18n.t('tester.expandConfirmTitle') : '展开完整输出确认'), message, [
                    { id: 'cancel', label: '取消', className: 'dialog-btn-cancel' },
                    { id: 'expand', label: '仍要展开', className: 'dialog-btn-confirm' }
                ]);
                shouldExpand = action === 'expand';
            } else if (window.dialogManager?.showConfirmDialog) {
                shouldExpand = (await window.dialogManager.showConfirmDialog('展开完整输出确认', `当前输出大小约 ${sizeMbText} MB。\n\n过大的输出可能导致界面或进程无响应，是否仍要展开完整输出？`)) as boolean;
            } else {
                shouldExpand = window.confirm(`当前输出大小约 ${sizeMbText} MB。\n\n过大的输出可能导致界面或进程无响应，是否仍要展开完整输出？`);
            }
        } catch (error) {
            logWarn('展开输出确认失败，已取消展开:', error);
            shouldExpand = false;
        }

        if (!shouldExpand) {
            return;
        }

        result.outputExpanded = true;
        this.updateSampleResult(sampleId, result, sample);
        this.saveSamples();
    }

    async compileSpjFile(spjPath: string) {
        if (!spjPath) {
            throw new Error(window.i18n ? window.i18n.t('tester.spjPathEmpty') : 'SPJ文件路径为空');
        }

        let spjContent;
        try {
            spjContent = await window.electronAPI.readFileContent(spjPath);
        } catch (error) {
            throw new Error(`无法读取SPJ文件: ${(error as { message: string }).message}`);
        }

        if (!spjContent.trim()) {
            throw new Error(window.i18n ? window.i18n.t('tester.spjContentEmpty') : 'SPJ文件内容为空');
        }

        const settings = await window.electronAPI.getAllSettings();
        const compilerPath = settings.compilerPath;
        let compilerArgs = settings.compilerArgs || '-std=c++14 -O2';
        let testlibIncludePath = '';

        if (!compilerPath) {
            throw new Error('请先设置编译器路径');
        }

        if (settings.testlibPath) {
            const testlibPathInfo = await window.electronAPI.getPathInfo(settings.testlibPath as string) as { dirname: string };
            testlibIncludePath = testlibPathInfo.dirname;
            compilerArgs += ` -I"${testlibIncludePath}"`;
        } else {
            const pathInfo = await window.electronAPI.getPathInfo(compilerPath as string) as { dirname: string };
            testlibIncludePath = await window.electronAPI.pathJoin(pathInfo.dirname, '..', 'include');
            compilerArgs += ` -I"${testlibIncludePath}"`;
        }

        const cacheKey = this.buildSpjCompileCacheKey({
            spjPath,
            spjContent,
            compilerPath,
            compilerArgs,
            testlibIncludePath
        });

        if (
            this.spjCompileCache.key === cacheKey &&
            this.spjCompileCache.executablePath &&
            await window.electronAPI.checkFileExists(this.spjCompileCache.executablePath)
        ) {
            return {
                success: true,
                cached: true,
                executablePath: this.spjCompileCache.executablePath,
                stdout: '',
                stderr: '',
                warnings: [],
                errors: [],
                diagnostics: []
            };
        }

        const isWin2 = (typeof window !== 'undefined' && window.process && window.process.platform === 'win32');
        const tempDir = await window.electronAPI.pathJoin(await window.electronAPI.getUserHome(), '.oicpp', 'codeTemp');
        await window.electronAPI.ensureDirectory(tempDir);
        const executableFile = await window.electronAPI.pathJoin(tempDir, `spj_${cacheKey}${isWin2 ? '.exe' : ''}`);
        const spjPathInfo = await window.electronAPI.getPathInfo(spjPath);

        const result = await window.electronAPI.compileFile({
            inputFile: spjPath,
            outputFile: executableFile,
            compilerPath: compilerPath,
            compilerArgs,
            workingDirectory: spjPathInfo?.dirname || tempDir
        }) as { success?: boolean; executablePath?: string | null; diagnostics?: unknown; stderr?: string; output?: string; error?: unknown };

            if (result.success) {
                if (
                    this.spjCompileCache.executablePath &&
                    this.spjCompileCache.executablePath !== executableFile
                ) {
                    try {
                        await window.electronAPI.deleteTempFile(this.spjCompileCache.executablePath);
                    } catch (_) { }
                }

                this.spjCompileCache = {
                    key: cacheKey,
                    executablePath: executableFile
                };
                result.executablePath = executableFile;
            } else {
                this.spjCompileCache = {
                    key: null,
                    executablePath: null
                };
            }

            if (!result.success) {
                this.showCompileOutputForResult('SPJ编译', result);
            }

        return result;
    }

    async compileGraderFile(graderPath: string) {
        if (!graderPath) {
            throw new Error(window.i18n ? window.i18n.t('tester.graderPathEmpty') : 'grader.cpp 文件路径为空');
        }

        let graderContent;
        try {
            graderContent = await window.electronAPI.readFileContent(graderPath);
        } catch (error) {
            throw new Error('无法读取 grader.cpp 文件: ' + (error as { message: string }).message);
        }

        if (!graderContent.trim()) {
            throw new Error(window.i18n ? window.i18n.t('tester.graderContentEmpty') : 'grader.cpp 文件内容为空');
        }

        const settings = await window.electronAPI.getAllSettings();
        const compilerPath = settings.compilerPath;
        let compilerArgs = settings.compilerArgs || '-std=c++14 -O2';
        let testlibIncludePath = '';

        if (!compilerPath) {
            throw new Error(window.i18n ? window.i18n.t('tester.setCompilerFirst') : '请先设置编译器路径');
        }

        if (this.globalSettings.useTestlib) {
            if (settings.testlibPath) {
                const testlibPathInfo = await window.electronAPI.getPathInfo(settings.testlibPath as string) as { dirname: string };
                testlibIncludePath = testlibPathInfo.dirname;
            } else {
                const pathInfo = await window.electronAPI.getPathInfo(compilerPath as string) as { dirname: string };
                testlibIncludePath = await window.electronAPI.pathJoin(pathInfo.dirname, '..', 'include');
            }
            compilerArgs += ' -I"' + testlibIncludePath + '"';
        }

        const cacheKey = this.buildGraderCompileCacheKey({
            graderPath,
            graderContent,
            compilerPath,
            compilerArgs,
            testlibIncludePath
        });

        if (
            this.graderCompileCache.key === cacheKey &&
            this.graderCompileCache.executablePath &&
            await window.electronAPI.checkFileExists(this.graderCompileCache.executablePath)
        ) {
            return {
                success: true,
                cached: true,
                executablePath: this.graderCompileCache.executablePath,
                stdout: '',
                stderr: '',
                warnings: [],
                errors: [],
                diagnostics: []
            };
        }

        const isWin = (typeof window !== 'undefined' && window.process && window.process.platform === 'win32');
        const tempDir = await window.electronAPI.pathJoin(await window.electronAPI.getUserHome(), '.oicpp', 'codeTemp');
        await window.electronAPI.ensureDirectory(tempDir);
        const executableFile = await window.electronAPI.pathJoin(
            tempDir,
            'grader_' + cacheKey + (isWin ? '.exe' : '')
        );
        const graderPathInfo = await window.electronAPI.getPathInfo(graderPath);

        const result = await window.electronAPI.compileFile({
            inputFile: graderPath,
            outputFile: executableFile,
            compilerPath,
            compilerArgs,
            workingDirectory: graderPathInfo?.dirname || tempDir
        }) as { success?: boolean; executablePath?: string | null; diagnostics?: unknown; stderr?: string; output?: string; error?: unknown };

        if (result.success) {
            if (
                this.graderCompileCache.executablePath &&
                this.graderCompileCache.executablePath !== executableFile
            ) {
                try {
                    await window.electronAPI.deleteTempFile(this.graderCompileCache.executablePath);
                } catch (_) { }
            }

            this.graderCompileCache = {
                key: cacheKey,
                executablePath: executableFile
            };
            result.executablePath = executableFile;
        } else {
            this.graderCompileCache = {
                key: null,
                executablePath: null
            };
        }

        if (!result.success) {
            this.showCompileOutputForResult('grader 编译', result);
        }

        return result;
    }

    async judgeWithSpj(spjExecutablePath: string, inputData: string | null, actualOutput: string, expectedOutput: string): Promise<{ status: string; output: string }> {
        try {
            const suffix = `${Date.now()}_${++this.spjTempSequence}`;
            const inputFile = await window.electronAPI.saveTempFile(`spj_input_${suffix}.txt`, inputData as string);
            if (inputFile) this.spjTempFiles.add(inputFile);
            const actualFile = await window.electronAPI.saveTempFile(`spj_actual_${suffix}.txt`, actualOutput);
            if (actualFile) this.spjTempFiles.add(actualFile);
            const expectedFile = await window.electronAPI.saveTempFile(`spj_expected_${suffix}.txt`, expectedOutput);
            if (expectedFile) this.spjTempFiles.add(expectedFile);
            const tempFiles = [inputFile, actualFile, expectedFile].filter(Boolean);

            try {
                const workingDir = await window.electronAPI.pathDirname(spjExecutablePath);
                const spjParams = {
                    executablePath: spjExecutablePath,
                    args: [inputFile, actualFile, expectedFile],
                    timeLimit: 5000,
                    workingDirectory: workingDir,
                    skipPreKill: true
                };

                const spjResult = (await window.electronAPI.runProgram(spjParams)) as { stdout?: string; stderr?: string; outputLimitExceeded?: boolean; timeout?: boolean; exitCode?: number };
                const output = [spjResult.stdout, spjResult.stderr].filter(Boolean).join(spjResult.stdout && spjResult.stderr ? '\n' : '');

                if (spjResult.outputLimitExceeded) {
                    return { status: 'OLE', output };
                } else if (spjResult.timeout) {
                    return { status: 'TLE', output };
                } else if (spjResult.exitCode === 0) {
                    return { status: 'AC', output };
                } else {
                    return { status: 'WA', output };
                }
            } finally {
                if (!this.deferSpjTempCleanup) {
                    await this.cleanupSpjTempFiles(tempFiles);
                }
            }
        } catch (error) {
            logError('SPJ判题失败:', error);
            return { status: 'RE', output: `SPJ判题失败: ${(error as { message?: string } | null | undefined)?.message || String(error)}` };
        }
    }

    async cleanupSpjTempFiles(files: string[] | null = null) {
        const targets = files || Array.from(this.spjTempFiles);
        await Promise.all(targets.map(async (file) => {
            try {
                await window.electronAPI.deleteTempFile(file);
            } catch (_) { }
            this.spjTempFiles.delete(file);
        }));
    }

    showCompileOutputForResult(title: string, result: { success?: boolean; output?: string; error?: unknown; stderr?: string; stdout?: string } | null | undefined) {
        const manager = window.compilerManager;
        if (!manager) return;
        if (typeof manager.showExternalCompileResult === 'function') {
            manager.showExternalCompileResult(result as { success?: boolean; stdout?: string; stderr?: string; errors?: unknown[]; warnings?: unknown[]; diagnostics?: unknown[] }, { title });
            return;
        }

        try {
            manager.showOutput?.();
            manager.clearOutput?.();
            if (result?.success) {
                manager.setStatus?.(`${title}成功`);
            } else {
                manager.setStatus?.(`${title}失败`);
            }
            if (result?.stderr) {
                manager.appendOutput?.('标准错误:\n', 'error');
                manager.appendOutput?.(`${result.stderr}\n`, 'error');
            }
            if (result?.stdout) {
                manager.appendOutput?.('标准输出:\n', 'info');
                manager.appendOutput?.(`${result.stdout as string}\n`, 'info');
            }
        } catch (error) {
            logWarn('[样例测试器] 推送编译输出失败', error);
        }
    }

    updateGlobalSettingsUI() {
        const globalUseTestlib = document.getElementById('global-use-testlib');
        const globalUseInteractive = document.getElementById('global-use-interactive');
        const globalSpjPath = document.getElementById('global-spj-path');
        const globalGraderPath = document.getElementById('global-grader-path');
        const globalGraderGroup = document.getElementById('global-grader-group');
        const globalFreopenInputFile = document.getElementById('global-freopen-input-file');
        const globalFreopenOutputFile = document.getElementById('global-freopen-output-file');
        const globalTimeLimit = document.getElementById('global-time-limit');
        const globalMemoryLimit = document.getElementById('global-memory-limit');

        if (globalUseTestlib) {
            globalUseTestlib.checked = this.globalSettings.useTestlib;
        }
        if (globalUseInteractive) {
            globalUseInteractive.checked = !!this.globalSettings.useInteractive;
        }
        if (globalGraderGroup) {
            globalGraderGroup.style.display = this.globalSettings.useInteractive ? '' : 'none';
        }
        if (globalGraderPath) {
            globalGraderPath.value = this.globalSettings.graderPath || '';
            this.updateGraderFileDisplay(this.globalSettings.graderPath || '');
        }
        if (globalSpjPath) {
            globalSpjPath.value = this.globalSettings.spjPath || '';
            this.updateSpjFileDisplay(this.globalSettings.spjPath || '');
        }
        if (globalFreopenInputFile) {
            globalFreopenInputFile.value = this.globalSettings.freopenInputFile || '';
        }
        if (globalFreopenOutputFile) {
            globalFreopenOutputFile.value = this.globalSettings.freopenOutputFile || '';
        }
        if (globalTimeLimit) {
            globalTimeLimit.value = String(this.sanitizeTimeLimit(this.globalSettings.defaultTimeLimit, 1000));
        }
        if (globalMemoryLimit) {
            globalMemoryLimit.value = String(this.sanitizeMemoryLimit(this.globalSettings.defaultMemoryLimit, 0));
        }
    }

    updateGlobalSetting(setting: string, value: unknown) {
        logInfo('[样例测试器] 更新全局设置:', setting, '=', value);
        if (setting === 'freopenInputFile' || setting === 'freopenOutputFile') {
            this.globalSettings[setting] = this.normalizeFreopenFileName(value);
        } else if (setting === 'defaultTimeLimit') {
            this.globalSettings[setting] = this.sanitizeTimeLimit(value, this.globalSettings.defaultTimeLimit);
        } else if (setting === 'defaultMemoryLimit') {
            this.globalSettings[setting] = this.sanitizeMemoryLimit(value, this.globalSettings.defaultMemoryLimit);
        } else {
            this.globalSettings[setting] = value;
        }
        logInfo('[样例测试器] 更新后的全局设置:', this.globalSettings);
        this.saveGlobalSettings();
    }

    async selectGlobalSpjFile() {
        try {
            const result = await window.electronAPI.showOpenDialog({
                title: '选择SPJ代码文件',
                filters: [
                    { name: 'C++ Files', extensions: ['cpp', 'cc', 'cxx'] },
                    { name: 'All Files', extensions: ['*'] }
                ],
                properties: ['openFile']
            });

            if (result && !result.canceled && result.filePaths && result.filePaths.length > 0) {
                const spjPath = result.filePaths[0];
                this.globalSettings.spjPath = spjPath;
                const spjPathEl = document.getElementById('global-spj-path');
                if (spjPathEl) spjPathEl.value = spjPath;
                this.updateSpjFileDisplay(spjPath);
                this.saveGlobalSettings();
            }
        } catch (error) {
            logError('选择SPJ文件失败:', error);
        }
    }

    clearGlobalSpjFile() {
        this.globalSettings.spjPath = '';
        const spjPathEl = document.getElementById('global-spj-path');
        if (spjPathEl) spjPathEl.value = '';
        this.updateSpjFileDisplay('');
        this.saveGlobalSettings();
    }

    async selectGlobalGraderFile() {
        try {
            const result = await window.electronAPI.showOpenDialog({
                title: '选择 grader.cpp 文件',
                filters: [
                    { name: 'C++ Files', extensions: ['cpp', 'cc', 'cxx'] },
                    { name: 'All Files', extensions: ['*'] }
                ],
                properties: ['openFile']
            });

            if (result && !result.canceled && result.filePaths && result.filePaths.length > 0) {
                const graderPath = result.filePaths[0];
                this.globalSettings.graderPath = graderPath;
                const graderPathEl = document.getElementById('global-grader-path');
                if (graderPathEl) graderPathEl.value = graderPath;
                this.updateGraderFileDisplay(graderPath);
                this.saveGlobalSettings();
            }
        } catch (error) {
            logError('选择 grader 文件失败:', error);
        }
    }

    clearGlobalGraderFile() {
        this.globalSettings.graderPath = '';
        const graderPathEl = document.getElementById('global-grader-path');
        if (graderPathEl) graderPathEl.value = '';
        this.updateGraderFileDisplay('');
        this.saveGlobalSettings();
    }

    updateGraderFileDisplay(graderPath: string | null | undefined) {
        const display = document.getElementById('grader-file-display');
        const fileName = document.getElementById('grader-file-name');

        if (!display || !fileName) return;
        if (graderPath) {
            fileName.textContent = graderPath.split(/[\\\\\\/]/).pop() as string;
            fileName.title = graderPath;
            display.style.display = 'flex';
        } else {
            display.style.display = 'none';
        }
    }

    updateSpjFileDisplay(spjPath: string | null | undefined) {
        const spjFileDisplay = document.getElementById('spj-file-display');
        const spjFileName = document.getElementById('spj-file-name');

        if (spjPath && spjFileName && spjFileDisplay) {
            const fileName = spjPath.split(/[\\\/]/).pop() || '';
            spjFileName.textContent = fileName;
            spjFileName.title = spjPath;
            spjFileDisplay.style.display = 'flex';
        } else if (spjFileDisplay) {
            spjFileDisplay.style.display = 'none';
        }
    }

    saveGlobalSettings() {
        if (this.currentFile && this.samplesFilePath) {
            this.saveSamples();
        }
    }

    loadGlobalSettings(data: { globalSettings?: Record<string, unknown> } | null | undefined) {
        if (data && data.globalSettings) {
            this.globalSettings = { ...this.globalSettings, ...data.globalSettings };
        } else {
            this.globalSettings = {
                useTestlib: false,
                useInteractive: false,
                spjPath: '',
                graderPath: '',
                freopenInputFile: '',
                freopenOutputFile: '',
                defaultTimeLimit: 1000,
                defaultMemoryLimit: 0
            };
        }

        this.globalSettings.freopenInputFile = this.normalizeFreopenFileName(this.globalSettings.freopenInputFile || '');
        this.globalSettings.freopenOutputFile = this.normalizeFreopenFileName(this.globalSettings.freopenOutputFile || '');
        this.globalSettings.defaultTimeLimit = this.sanitizeTimeLimit(this.globalSettings.defaultTimeLimit, 1000);
        this.globalSettings.defaultMemoryLimit = this.sanitizeMemoryLimit(this.globalSettings.defaultMemoryLimit, 0);
        this.globalSettings.useInteractive = !!this.globalSettings.useInteractive;
        this.globalSettings.graderPath = typeof this.globalSettings.graderPath === 'string' ? this.globalSettings.graderPath : '';
    }
}

if (typeof window !== 'undefined') {
    window.SampleTester = SampleTester;
}
