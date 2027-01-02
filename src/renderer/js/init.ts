document.addEventListener('DOMContentLoaded', function() {
    logInfo('DOM 加载完成，开始初始化应用...');
    setUserIconPath();
    // Initialize i18n before app
    if (window.i18n && typeof window.i18n.init === 'function') {
        window.i18n.init().then(() => {
            if (typeof window.i18n.enableAutoTranslate === 'function') {
                window.i18n.enableAutoTranslate();
            }
        }).catch(err => logError('i18n 初始化失败:', err));
    }
    initializeApp();
    setTimeout(() => {
        try {
            const now = new Date();
            const isNewYearDay = (now.getMonth() === 0 && now.getDate() === 1);
            const isSpringFestivalDay = (now.getMonth() === 1 && now.getDate() === 17);

            if (!window.dialogManager) return;

            if (isNewYearDay && typeof window.dialogManager.showNewYearGreeting === 'function') {
                window.dialogManager.showNewYearGreeting(now);
                return;
            }

            if (isSpringFestivalDay && typeof window.dialogManager.showSpringFestivalGreeting === 'function') {
                window.dialogManager.showSpringFestivalGreeting(now);
            }
        } catch (e) {
            try { logWarn('新年弹窗触发失败:', e); } catch (_) { }
        }
    }, 350);
});

async function setUserIconPath() {
    try {
        const userIconPath = await window.electronAPI.getUserIconPath();
        const appIcon = document.getElementById('app-icon');
        if (appIcon) {
            appIcon.src = userIconPath;
        }
    } catch (error) {
        logWarn('无法加载用户目录中的图标，使用默认图标:', error);
    }
}
async function initializeApp() {
    try {
        logInfo('初始化标题栏管理器...');
        window.titlebarManager = new (window.TitlebarManager as new () => InstanceType<typeof import('./titlebar').default>)();
  
        logInfo('初始化侧边栏管理器...');
        window.sidebarManager = new SidebarManager();
        window.sampleTester = window.sidebarManager.getPanelManager('samples') as SampleTester;
        window.codeComparer = window.sidebarManager.getPanelManager('compare') as CodeComparer;
        window.cloudSyncPanel = window.sidebarManager.getPanelManager('cloud') as CloudSyncPanel;

        setTimeout(() => {
            window.sidebarManager.updateFileExplorerButtons();
        }, 100);
        logInfo('侧边栏管理器已初始化');
        window.checkSidebarResize = () => {
            if (window.sidebarManager && window.sidebarManager.checkResizeStatus) {
                return window.sidebarManager.checkResizeStatus();
            } else {
                logInfo('侧边栏管理器未找到');
                return null;
            }
        };
        
        logInfo('初始化标签页管理器...');
        window.tabManager = new TabManager() as Window['tabManager'];

        logInfo('初始化主应用...');
        window.oicppApp = new window.OICPPApp();
        logInfo('OICPPApp 实例已创建');
        await window.oicppApp.init();
   
        setupDefaultContent();
        
        logInfo('应用初始化完成！');
        try {
            if (window.electronAPI && window.electronAPI.onRequestSaveAll) {
                window.electronAPI.onRequestSaveAll(async () => {
                    let result: { success: boolean; failures: { fileName: string; error: string }[] } = { success: true, failures: [] };
                    try {
                        if (window.tabManager && typeof window.tabManager.saveAllFiles === 'function') {
                            result = (await window.tabManager.saveAllFiles()) as { success: boolean; failures: { fileName: string; error: string }[] };
                        } else if (window.oicppApp?.saveCurrentFile) {
                            await window.oicppApp.saveCurrentFile();
                        }
                    } catch (e) {
                        const errMsg = (e as { message?: string } | null | undefined)?.message || String(e);
                        result = { success: false, failures: [{ fileName: '', error: errMsg }] };
                    }
                    if (result && result.success === false) {
                        const failures = Array.isArray(result.failures) ? result.failures : [];
                        const detail = failures.slice(0, 8)
                            .map(f => `- ${f.fileName || '未命名文件'}：${f.error || '保存失败'}`)
                            .join('\n');
                        const message = `以下文件保存失败，窗口保持打开，请处理后重试：\n${detail || '未知错误'}`;
                        logError('[关闭前保存]', message);
                        try {
                            if (window.dialogManager?.showConfirmDialog) {
                                window.dialogManager.showConfirmDialog('保存失败', message).catch(() => { });
                            }
                        } catch (_) { }
                        try { window.electronAPI.notifySaveAllFailed({ failures }); } catch (_) { }
                    } else {
                        window.electronAPI.notifySaveAllComplete();
                    }
                });
            }
        } catch (e) { logWarn('注册关闭前保存监听失败:', e); }
        
    } catch (error) {
        logError('应用初始化失败:', error);
        const errMsg = (error as { message: string }).message;
        showErrorMessage((window.i18n ? window.i18n.t('app.appInitFailed', {msg: errMsg}) : '应用初始化失败: ' + errMsg));
    }
}

function setupDefaultContent() {
    setTimeout(function() {
        try {
            const fileExplorer = window.sidebarManager?.getPanelManager?.('files') as { hasWorkspace?: boolean } | undefined;
            const hasWorkspace = !!(fileExplorer && fileExplorer.hasWorkspace);
            if (hasWorkspace) {
                logInfo('检测到已打开工作区，跳过欢迎页面');
                return;
            }

            if (window.tabManager && typeof window.tabManager.getTabCount === 'function' && window.tabManager.getTabCount() === 0) {
                logInfo('显示欢迎页面...');
                if (typeof window.tabManager.showWelcomePage === 'function') {
                    window.tabManager.showWelcomePage();
                } else {
                    logError('showWelcomePage 方法不存在');
                }
            }
        } catch (error) {
            logError('显示欢迎页面时出错:', error);
            if (window.tabManager && typeof (window.tabManager as { createNewCppFile?: () => void }).createNewCppFile === 'function') {
                (window.tabManager as { createNewCppFile: () => void }).createNewCppFile();
            }
        }
    }, 1000); 
}

function showErrorMessage(message: string) {
    const safeMessage = String(message ?? '').split(/\r?\n/)[0].trim() || '发生错误，请稍后重试';
    try {
        logWarn('[RendererErrorToastSuppressed]', safeMessage);
    } catch (_) {}
}

window.addEventListener('error', function(e) {
    try {
        const info = {
            message: e?.error?.message || e?.message,
            filename: e?.filename,
            lineno: e?.lineno,
            colno: e?.colno,
            stack: e?.error?.stack
        };
        logError('[RendererGlobalError]', info);
    } catch (_) {}
});

window.addEventListener('unhandledrejection', function(e) {
    try {
        const reason = e?.reason;
        const info = reason instanceof Error ? { message: reason.message, stack: reason.stack } : { reason };
        logError('[RendererUnhandledRejection]', info);
        const message = String(reason?.message || reason || '');
        const stack = String(reason?.stack || '');
        if (message === 'Model not found' && stack.includes('startFindDefinition')) {
            return;
        }
    } catch (_) {}
});

window.initializeApp = initializeApp;
