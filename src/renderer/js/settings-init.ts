(function () {
    'use strict';
    document.addEventListener('DOMContentLoaded', async function () {
        try {
            await new Promise(resolve => setTimeout(resolve, 100));

            const i18n = window.i18n as { init: () => Promise<void>; t: (key: string, params?: Record<string, unknown>) => string; _applyToDOM?: () => void; };
            // Initialize i18n for settings pages
            if (i18n && typeof i18n.init === 'function') {
                await i18n.init();
            }

            if (window.electronAPI && window.electronAPI.getAllSettings) {
                const settings = await window.electronAPI.getAllSettings();
                logInfo('启动时加载的设置:', settings);

                applySettingsToUI(settings);

                if (window.electronIPC && window.electronIPC.on) {
                    window.electronIPC.on('settings-changed', (event, settingsType, newSettings) => {
                        logInfo('收到设置变化通知:', newSettings);
                        applySettingsToUI(newSettings as Record<string, unknown>);
                    });

                    window.electronIPC.on('settings-loaded', (event, allSettings) => {
                        logInfo('收到设置加载完成通知:', allSettings);
                        applySettingsToUI(allSettings as Record<string, unknown>);
                    });

                    window.electronIPC.on('settings-reset', (event, allSettings) => {
                        logInfo('收到设置重置通知:', allSettings);
                        applySettingsToUI(allSettings as Record<string, unknown>);
                    });

                    window.electronIPC.on('settings-imported', (event, allSettings) => {
                        logInfo('收到设置导入通知:', allSettings);
                        applySettingsToUI(allSettings as Record<string, unknown>);
                    });
                }
            }
        } catch (error) {
            logError('设置初始化失败:', error);
        }
    });

    function applySettingsToUI(settings: Record<string, unknown>) {
        if (!settings) return;

        if (settings.theme) {
            logInfo('应用主题到设置页面:', settings.theme);
            document.body.setAttribute('data-theme', settings.theme as string);
            document.documentElement.setAttribute('data-theme', settings.theme as string);
            const normalizedTheme = String(settings.theme || '').toLowerCase();
            const tone = normalizedTheme.includes('light') ? 'light' : 'dark';
            document.body.setAttribute('data-editor-theme', tone);
            document.documentElement.setAttribute('data-editor-theme', tone);
            document.body.classList.remove('theme-light', 'theme-dark', 'light-theme', 'dark-theme');
            document.documentElement.classList.remove('theme-light', 'theme-dark', 'light-theme', 'dark-theme');
            if (tone === 'light') {
                document.body.classList.add('theme-light', 'light-theme');
                document.documentElement.classList.add('theme-light', 'light-theme');
            } else {
                document.body.classList.add('theme-dark', 'dark-theme');
                document.documentElement.classList.add('theme-dark', 'dark-theme');
            }
        }

        if (settings.language) {
            if (window.i18n && typeof window.i18n.t === 'function') {
                // Re-apply translations to DOM elements with data-i18n attributes
                if (typeof window.i18n._applyToDOM === 'function') {
                    window.i18n._applyToDOM();
                }
            }
        }

        if (settings.font || settings.fontSize) {
            let fontFamily = settings.font || 'Consolas';
            const fontSize = settings.fontSize || 14;

            if (window.fontDetector && settings.font) {
                const validatedFont = window.fontDetector.validateFont(settings.font as string);
                if (validatedFont !== settings.font) {
                    fontFamily = validatedFont;
                    if (window.electronAPI && window.electronAPI.updateSettings) {
                        window.electronAPI.updateSettings({ font: validatedFont }).catch(err => {
                            logError('更新字体设置失败:', err);
                        });
                    }
                }
            }

            const editorElements = document.querySelectorAll('.monaco-editor, .monaco-editor-container');
            editorElements.forEach(element => {
                if (settings.font) (element as HTMLElement).style.fontFamily = fontFamily as string;
                if (settings.fontSize) (element as HTMLElement).style.fontSize = fontSize as number + 'px';
            });

            const breadcrumbEls = document.querySelectorAll('.folder-picker-breadcrumb');
            breadcrumbEls.forEach(el => {
                if (settings.fontSize) (el as HTMLElement).style.fontSize = fontSize as number + 'px';
                if (settings.font) (el as HTMLElement).style.fontFamily = fontFamily as string;
            });

            document.documentElement.style.setProperty('--editor-font-family', fontFamily as string);
            document.documentElement.style.setProperty('--editor-font-size', fontSize as number + 'px');
        }

        if (settings.backgroundImage !== undefined) {
            if (settings.backgroundImage) {
                let bgPath = (settings.backgroundImage as string).replace(/\\/g, '/');
                if (!bgPath.startsWith('http') && !bgPath.startsWith('file://')) {
                    if (bgPath.startsWith('/')) {
                        bgPath = 'file://' + bgPath;
                    } else {
                        bgPath = 'file:///' + bgPath;
                    }
                }
                
                document.body.style.backgroundImage = `url('${bgPath}')`;
                document.body.style.backgroundSize = 'cover';
                document.body.style.backgroundRepeat = 'no-repeat';
                document.body.style.backgroundPosition = 'center';
                document.body.classList.add('has-custom-bg');

                let styleEl = document.getElementById('custom-bg-style');
                if (!styleEl) {
                    styleEl = document.createElement('style');
                    styleEl.id = 'custom-bg-style';
                    document.head.appendChild(styleEl as Node);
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
            } else {
                document.body.style.backgroundImage = '';
                document.body.classList.remove('has-custom-bg');
                const styleEl = document.getElementById('custom-bg-style');
                if (styleEl) styleEl.remove();
            }
        }

        const event = new CustomEvent('settings-applied', {
            detail: settings
        });
        document.dispatchEvent(event);
    }

    window.applySettings = applySettingsToUI;
    window.getCurrentSettings = async function () {
        try {
            if (window.electronAPI && window.electronAPI.getAllSettings) {
                return await window.electronAPI.getAllSettings();
            }
            return {};
        } catch (error) {
            logError('获取当前设置失败:', error);
            return {};
        }
    };

    window.updateSettings = async function (newSettings) {
        try {
            if (window.electronAPI && window.electronAPI.updateSettings) {
                const result = await window.electronAPI.updateSettings(newSettings) as { success?: boolean; error?: string };
                if (result.success) {
                    logInfo('设置更新成功');
                    return true;
                } else {
                    logError('设置更新失败:', result.error);
                    return false;
                }
            }
            return false;
        } catch (error) {
            logError('更新设置失败:', error);
            return false;
        }
    };

    logInfo('设置初始化脚本已加载');
})();
