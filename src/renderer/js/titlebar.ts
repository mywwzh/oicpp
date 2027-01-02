export default class TitlebarManager {
    titlebar: HTMLElement | null = null;
    currentTitle: string = 'OICPP IDE';
    isMaximized: boolean = false;
    _closeConfirmInProgress: boolean = false;
    isMacPlatform: boolean = false;

    constructor() {
        this.titlebar = null;
        this.currentTitle = 'OICPP IDE';
        this.isMaximized = false;
        this._closeConfirmInProgress = false;
        this.isMacPlatform = this.detectMacPlatform();
        this.init();
    }

    init() {
        this.setupTitlebar();
        this.applyPlatformLayout();
        this.setupWindowControls();
        this.setupElectronEvents();
        logInfo('标题栏管理器已初始化');
    }

    detectMacPlatform() {
        try {
            const platform = String(window.process?.platform || navigator?.platform || '').toLowerCase();
            return platform.includes('darwin') || platform.includes('mac');
        } catch (_) {
            return false;
        }
    }

    applyPlatformLayout() {
        if (this.isMacPlatform) {
            try {
                document.body.classList.add('platform-macos');
            } catch (_) { }
        }
    }

    setupTitlebar() {
        this.titlebar = document.querySelector('.titlebar') as HTMLElement | null;
        if (!this.titlebar) {
            this.titlebar = document.createElement('div');
            this.titlebar.className = 'titlebar';
            this.titlebar.innerHTML = `
                <div class="titlebar-left">
                    <div class="titlebar-title">${this.currentTitle}</div>
                </div>
                <div class="titlebar-right">
                    <div class="titlebar-controls">
                        <button class="titlebar-button minimize" data-i18n-title="titlebar.minimize" title="最小化">
                            <span class="icon">&#x2212;</span>
                        </button>
                        <button class="titlebar-button maximize" data-i18n-title="titlebar.maximize" title="最大化">
                            <span class="icon">&#x2610;</span>
                        </button>
                        <button class="titlebar-button close" data-i18n-title="titlebar.close" title="关闭">
                            <span class="icon">&#x2715;</span>
                        </button>
                    </div>
                </div>
            `;
            document.body.insertBefore(this.titlebar as Node, document.body.firstChild);
        }
    }

    setupWindowControls() {
    if (!window.electronIPC && typeof require === 'undefined') {
            logWarn('不在 Electron 环境中，跳过窗口控制设置');
            return;
        }

        if (this.isMacPlatform) {
            return;
        }

        setTimeout(() => {
            const minimizeBtn = document.getElementById('minimize-btn');
            if (minimizeBtn) {
                minimizeBtn.addEventListener('click', () => {
                    logInfo('点击最小化按钮');
                    if (window.electronIPC) {
                        window.electronIPC.send('window-minimize');
                    }
                });
            }

            const maximizeBtn = document.getElementById('maximize-btn');
            if (maximizeBtn) {
                maximizeBtn.addEventListener('click', () => {
                    logInfo('点击最大化按钮, 当前状态:', this.isMaximized);
                    if (window.electronIPC) {
                        if (this.isMaximized) {
                            window.electronIPC.send('window-unmaximize');
                        } else {
                            window.electronIPC.send('window-maximize');
                        }
                    }
                });
            }

            const closeBtn = document.getElementById('close-btn');
            if (closeBtn) {
                closeBtn.addEventListener('click', async () => {
                    logInfo('点击关闭按钮');
                    await this.requestClose();
                });
            }
        }, 100);
    }

    _escapeHtml(text: unknown) {
        try {
            const div = document.createElement('div');
            div.textContent = String(text ?? '');
            return div.innerHTML;
        } catch (_) {
            return String(text ?? '');
        }
    }

    async requestClose() {
        return this._requestCloseInternal({ source: 'button' });
    }

    async _requestCloseInternal({ source }: { source: string } = { source: 'button' }) {
        if (this._closeConfirmInProgress) return;
        if (!window.electronIPC) return;

        // 立即占位，避免在多个 await 期间重复进入。
        // 连点关闭否则会弹出多个对话框，且 DialogManager 单槽位会把前一个 Promise 永久挂起。
        this._closeConfirmInProgress = true;
        try {
            // 关闭前先持久化当前打开的标签页。标签页状态平时靠 2s 防抖保存，
            // 快速关闭时可能来不及写入，导致下次启动恢复成更早的旧会话。
            try {
                if (window.oicppApp && typeof window.oicppApp.saveCurrentOpenTabs === 'function') {
                    await window.oicppApp.saveCurrentOpenTabs();
                }
            } catch (err) {
                logWarn('关闭前保存标签页失败:', err);
            }

            const tempFilesHandled = await this._confirmTemporaryFilesBeforeClose();
            if (!tempFilesHandled) {
                if (source === 'system') {
                    window.electronIPC.send('app-close-cancelled');
                }
                return;
            }

            const unsavedFiles = (() => {
                try {
                    if (window.tabManager && typeof window.tabManager.getUnsavedFiles === 'function') {
                        return window.tabManager.getUnsavedFiles() || [];
                    }
                } catch (_) { }
                return [];
            })() as string[];

            if (!unsavedFiles || unsavedFiles.length === 0) {
                if (source === 'system') {
                    window.electronIPC.send('app-close-confirmed');
                } else {
                    window.electronIPC.send('window-close');
                }
                return;
            }

            if (!window.dialogManager || typeof window.dialogManager.showActionDialog !== 'function') {
                logWarn('dialogManager 不可用，已阻止关闭以避免无提示自动保存');
                if (source === 'system') {
                    try { window.electronIPC.send('app-close-cancelled'); } catch (_) { }
                }
                return;
            }

            const maxShow = 8;
            const shown = unsavedFiles.slice(0, maxShow);
            const moreCount = Math.max(0, unsavedFiles.length - shown.length);

            const listHtml = shown
                .map(name => `- ${String(name ?? '')}`)
                .join('\n');
            const moreHtml = moreCount > 0 ? `\n${window.i18n ? window.i18n.t('dialog.unsavedFilesMore', { count: moreCount }) : '... 还有 ' + moreCount + ' 个文件'}` : '';

            const message = window.i18n ? window.i18n.t('dialog.unsavedFiles', { count: unsavedFiles.length, list: listHtml, more: moreHtml }) : `检测到 ${unsavedFiles.length} 个未保存文件：\n${listHtml}${moreHtml}\n\n请选择如何处理这些修改。`;
            const result = await window.dialogManager.showActionDialog(window.i18n ? window.i18n.t('dialog.confirmQuit') : '确认退出', message, [
                { id: 'save', label: window.i18n ? window.i18n.t('dialog.save') : '保存', className: 'dialog-btn-confirm' },
                { id: 'discard', label: window.i18n ? window.i18n.t('dialog.discard') : '丢弃', className: 'dialog-btn-cancel' },
                { id: 'cancel', label: window.i18n ? window.i18n.t('dialog.cancel') : '取消' }
            ]);

            if (result === 'save') {
                if (source === 'system') {
                    window.electronIPC.send('app-close-confirmed');
                } else {
                    window.electronIPC.send('window-close');
                }
                return;
            }

            if (result === 'discard') {
                try { window.__oicppDiscardClose = true; } catch (_) { }
                if (source === 'system') {
                    window.electronIPC.send('app-close-discard');
                } else {
                    window.electronIPC.send('window-close-discard');
                }
                return;
            }

            if (source === 'system') {
                window.electronIPC.send('app-close-cancelled');
            }
        } finally {
            this._closeConfirmInProgress = false;
        }
    }

    async _confirmTemporaryFilesBeforeClose() {
        const tempFiles = Array.from(window.tabManager?.tabs?.values?.() || [])
            .filter((tab) => { const t = tab as { isTempFile?: boolean; viewType?: string }; return t?.isTempFile && t?.viewType !== 'pdf'; });
        for (const tab of tempFiles) {
            const fileName = (tab as { fileName?: string }).fileName || '临时文件';
            const result = await window.dialogManager?.showActionDialog?.(
                '确认丢弃临时文件',
                `临时文件“${fileName}”未保存。\n\n请选择如何处理临时文件。`,
                [
                    { id: 'save', label: '保存', className: 'dialog-btn-confirm' },
                    { id: 'discard', label: '丢弃', className: 'dialog-btn-cancel' },
                    { id: 'cancel', label: '取消' }
                ]
            );
            if (result === 'cancel' || !result) return false;
            if (result === 'save') {
                const content = window.tabManager.getTabContentForSave?.(tab);
                const savedPath = await window.electronAPI?.saveAsFile?.(content as string);
                if (!savedPath) return false;
            }
        }
        return true;
    }

    setupElectronEvents() {
        if (window.electronIPC) {
            window.electronIPC.on('window-maximized', () => {
                logInfo('窗口已最大化');
                this.isMaximized = true;
                this.updateMaximizeButton();
            });

            window.electronIPC.on('window-unmaximized', () => {
                logInfo('窗口已还原');
                this.isMaximized = false;
                this.updateMaximizeButton();
            });

            window.electronIPC.on('app-close-requested', async () => {
                try {
                    await this._requestCloseInternal({ source: 'system' });
                } catch (e) {
                    try {
                        logWarn('处理 app-close-requested 失败，已取消关闭:', e);
                        window.electronIPC.send('app-close-cancelled');
                    } catch (_) { }
                }
            });
        }
    }

    updateMaximizeButton() {
        const maximizeBtn = document.getElementById('maximize-btn');
        if (maximizeBtn) {
            const svg = maximizeBtn.querySelector('svg path');
            if (svg) {
                if (this.isMaximized) {
                    svg.setAttribute('d', 'M2 2h6v6H2V2zM4 4h6v6H4V4z');
                    maximizeBtn.title = window.i18n ? window.i18n.t('titlebar.restore') : '还原';
                } else {
                    svg.setAttribute('d', 'M2 2h8v8H2V2z');
                    maximizeBtn.title = window.i18n ? window.i18n.t('titlebar.maximize') : '最大化';
                }
            }
        }
    }

    setTitle(title: string) {
        this.currentTitle = title;
        const titleElement = (this.titlebar as HTMLElement).querySelector('.titlebar-title');
        if (titleElement) {
            titleElement.textContent = title;
        }
    }
}


(window as { TitlebarManager?: typeof TitlebarManager }).TitlebarManager = TitlebarManager;
