interface EditorManagerLike {
    moveEditorToGroup(tabId: string, groupId: string): void;
    switchTab(tabId: string): void;
    groupActiveTab: Map<string, unknown>;
    registerGroup(groupId: string, editorArea: unknown): void;
    unregisterGroup(groupId: string): void;
    showDiffEditor(tabId: string, options: Record<string, unknown>): Promise<unknown>;
    generateTabId(fileName: string, filePath: string | null): string;
    editors: Map<string, unknown>;
    currentEditor: { setValue(value: string, markAsSaved?: boolean): void; filePath?: string; getFilePath?: () => string | null; getValue?: () => string; updateFileName?: (name: string, modified: boolean) => void } | null;
    currentFilePath: string | null;
    currentFileName: string | null;
    createNewEditor(tabId: string, fileName: string, content?: string, filePath?: string | null, options?: Record<string, unknown>): Promise<unknown>;
    createDiffEditor(tabId: string, options: Record<string, unknown>): Promise<unknown>;
    getSelectedText(fileName: string): string;
    insertText(fileName: string, text: string): void;
    saveFile?(fileName: string): Promise<unknown>;
    updateTabFilePath?(tabId: string, path: string): void;
    updateAllEditorsSettings(settings: Record<string, unknown>): void;
    updateSettings(settings: Record<string, unknown>): void;
    cleanupEditor(tabId: string): void;
}

interface EditorScrollEvent {
    scrollTop: number;
    scrollHeight: number;
    viewHeight: number;
}

interface MonacoEditorApi {
    saveViewState?: () => unknown;
    restoreViewState?: (state: unknown) => void;
    pushUndoStop?: () => void;
    layout?: () => void;
    getValue?: () => string;
    _markdownListenerAttached?: boolean;
    _markdownPreviewSyncAttached?: boolean;
    onDidChangeModelContent?: (listener: (e: unknown) => void) => { dispose: () => void };
    onDidScrollChange?: (listener: (e: EditorScrollEvent) => void) => { dispose: () => void };
}

interface TabData {
    element: HTMLElement | null;
    fileName: string;
    modified: boolean;
    content: string | null;
    active: boolean;
    filePath: string | null;
    tabId: string | null;
    uniqueKey: string;
    groupId: string;
    viewType?: string;
    isTempFile?: boolean;
    externalModified?: boolean;
    externalChangeType?: string | null;
    externalPromptDismissed?: boolean;
    externalPromptInProgress?: boolean;
    pendingExternalPrompt?: boolean;
    externalChangeTimestamp?: number | null;
    browserUrl?: string;
    pdfBase64?: string | null;
    viewerContainer?: HTMLElement | null;
    viewerFrame?: HTMLIFrameElement | null;
    previewContainer?: HTMLElement | null;
    disposePreviewSync?: () => void;
    clientHeight?: number;
    isLoading?: boolean;
    sourceTabKey?: string;
    isPreviewTab?: boolean;
    diffMeta?: {
        originalPath: string;
        modifiedPath: string;
        originalName: string;
        modifiedName: string;
        originalContent: string;
        modifiedContent: string;
    };
    pdfViewerReady?: boolean;
    pdfViewerError?: string | null;
    pdfViewerScale?: number;
    isWelcome?: boolean;
}

interface GroupData {
    id: string;
    element: HTMLElement;
    tabBar: HTMLElement | null;
    editorArea: HTMLElement | null;
    tabs: Map<string, TabData>;
    tabOrder: string[];
    activeTabKey: string | null;
    size: number;
}

interface WatchEntry {
    path: string;
    tabs: Set<string>;
    lastChangeType: string | null;
}

class TabManager {
    tabs: Map<string, TabData>;
    groups: Map<string, GroupData>;
    groupOrder: string[];
    activeGroupId: string | null;
    activeTab: string | null;
    activeTabKey: string | null;
    tabOrder: string[];
    monacoEditorManager: EditorManagerLike | null;
    editorGroupsElement: HTMLElement | null;
    welcomeContainer: HTMLElement | null;
    splitOverlay: HTMLElement | null;
    groupCounter: number;
    draggedTab: HTMLElement | null;
    draggedTabInfo: { uniqueKey: string; groupId: string } | null;
    placeholder: HTMLElement | null;
    tabDragInProgress: boolean;
    lastTabDropInfo: { tabBar: HTMLElement; targetGroupId: string; targetIndex: number; beforeElement: HTMLElement | null } | null;
    dropHandled: boolean;
    _openingKeys: Set<string>;
    _watchedFiles: Map<string, WatchEntry>;
    _fileWatchListenerBound: boolean;
    _externalFileChangeUnsubscribe: (() => void) | null;
    _fileWatchCleanupBound: boolean;
    _tabContextMenu: HTMLElement | null;
    _altWheelListenerBound: boolean;
    _lastAltWheelSwitchTs: number;
    _isWindowsPlatform: boolean | undefined;
    constructor() {
        this.tabs = new Map();
        this.groups = new Map();
        this.groupOrder = [];
        this.activeGroupId = null;
        this.activeTab = null;
        this.activeTabKey = null;
        this.tabOrder = [];
        this.monacoEditorManager = null;
        this.editorGroupsElement = null;
        this.welcomeContainer = null;
        this.splitOverlay = null;
        this.groupCounter = 1;
        this.draggedTabInfo = null;
        this.draggedTab = null;
        this.placeholder = null;
        this.tabDragInProgress = false;
        this.lastTabDropInfo = null;
        this.dropHandled = false;
        this._openingKeys = new Set<string>();
        this._watchedFiles = new Map(); 
        this._fileWatchListenerBound = false;
        this._externalFileChangeUnsubscribe = null;
        this._fileWatchCleanupBound = false;
        this._tabContextMenu = null;
        this._altWheelListenerBound = false;
        this._lastAltWheelSwitchTs = 0;

        if (typeof window !== 'undefined') {
            this.handlePdfViewerMessage = this.handlePdfViewerMessage.bind(this);
            window.addEventListener('message', this.handlePdfViewerMessage, false);
        }

        this.init();
    }

    cacheDOM() {
        this.editorGroupsElement = document.getElementById('editor-groups');
        this.welcomeContainer = document.getElementById('welcome-container');
        if (!this.editorGroupsElement) {
            logError('TabManager: 未找到编辑器分组容器 #editor-groups');
        }
    }

    initializeGroups() {
        if (!this.editorGroupsElement) {
            this.cacheDOM();
        }

        const groupElements = Array.from(document.querySelectorAll('.editor-group'));
        if (groupElements.length === 0 && this.editorGroupsElement) {
            const defaultGroup = document.createElement('div');
            defaultGroup.className = 'editor-group';
            defaultGroup.dataset.groupId = 'group-1';

            const tabBar = document.createElement('div');
            tabBar.className = 'tab-bar';
            tabBar.dataset.groupId = 'group-1';

            const editorArea = document.createElement('div');
            editorArea.className = 'editor-area';
            editorArea.dataset.groupId = 'group-1';

            defaultGroup.appendChild(tabBar);
            defaultGroup.appendChild(editorArea);
            this.editorGroupsElement.appendChild(defaultGroup);
            groupElements.push(defaultGroup as Element);
        }

        groupElements.forEach((groupEl, index) => {
            let groupId = groupEl.dataset?.groupId;
            if (!groupId) {
                groupId = `group-${index + 1}`;
                (groupEl.dataset).groupId = groupId;
            }
            const numericId = parseInt(groupId.replace(/[^0-9]/g, ''), 10);
            if (!Number.isNaN(numericId)) {
                this.groupCounter = Math.max(this.groupCounter, numericId);
            }

            const tabBar = groupEl.querySelector('.tab-bar') as HTMLElement | null;
            const editorArea = groupEl.querySelector('.editor-area') as HTMLElement | null;
            if (tabBar) {
                (tabBar.dataset).groupId = groupId;
            }
            if (editorArea) {
                (editorArea.dataset).groupId = groupId;
                this.bindEditorAreaDnD(editorArea);
            }

            const groupData: GroupData = {
                id: groupId,
                element: groupEl as HTMLElement,
                tabBar,
                editorArea,
                tabs: new Map<string, TabData>(),
                tabOrder: [],
                activeTabKey: null,
                size: 1,
            };

            this.groups.set(groupId, groupData);
            if (!this.groupOrder.includes(groupId)) {
                this.groupOrder.push(groupId);
            }

            if (tabBar) {
                this.bindTabBarEvents(tabBar);
            }
        });

        if (!this.activeGroupId && this.groupOrder.length > 0) {
            this.activeGroupId = this.groupOrder[0];
        }

        this.ensureSplitOverlay();
        this.refreshGroupResizers();
    }

    bindEditorAreaDnD(editorArea: HTMLElement) {
        if (!editorArea || editorArea._editorDnDBound) return;
        const onDragOver = (e: DragEvent) => {
            try {
                e.preventDefault();
                e.stopPropagation();
                if (e.dataTransfer) {
                    e.dataTransfer.dropEffect = 'copy';
                }
            } catch (_) { }
        };
        const onDrop = async (e: DragEvent) => {
            try {
                e.preventDefault();
                e.stopPropagation();
                const groupId = editorArea.dataset?.groupId || this.activeGroupId || 'group-1';
                await this.processExternalDrop(e.dataTransfer, groupId);
            } catch (err) {
                logWarn('编辑区 drop 处理失败:', err);
            }
        };
        editorArea.addEventListener('dragover', onDragOver, true);
        editorArea.addEventListener('drop', onDrop, true);
        editorArea._editorDnDBound = true;
    }

    async processExternalDrop(dataTransfer: DataTransfer | null, groupId: string) {
        if (!dataTransfer) {
            return false;
        }

        if (this.tabDragInProgress) {
            return false;
        }

        if (this.isInternalTabDrag(dataTransfer)) {
            return false;
        }

        const entries: { fileName: string; filePath: string | null; fileObject: File | null; base64: string | null }[] = [];
        const text = typeof dataTransfer.getData === 'function' ? dataTransfer.getData('text/plain') || '' : '';
        if (text && text.trim().startsWith('{') && text.includes('files')) {
            try {
                const parsed = JSON.parse(text);
                if (parsed && Array.isArray(parsed.files)) {
                    parsed.files.forEach((f: { path?: string; name?: string; type?: string; base64?: string }) => {
                        if (!f || f.type !== 'file') {
                            return;
                        }
                        const filePathRaw = typeof f.path === 'string' ? f.path : null;
                        const filePath = this.normalizeDroppedPath(filePathRaw);
                        if (!filePath) {
                            return;
                        }
                        const fileName = f.name || (filePath.split(/[\\\/]/).pop()) || 'untitled';
                        const base64 = typeof f.base64 === 'string' && f.base64.trim() ? f.base64.trim() : null;
                        entries.push({
                            fileName,
                            filePath,
                            fileObject: null,
                            base64
                        });
                    });
                }
            } catch (error) {
                logWarn('解析拖拽数据失败:', error);
            }
        }

        if (entries.length === 0) {
            const fileList = Array.from(dataTransfer.files || []);
            fileList.forEach((file) => {
                if (!file) {
                    return;
                }
                const f = file as { path?: string; name?: string };
                const fpRaw = typeof f.path === 'string' ? f.path : null;
                const fp = this.normalizeDroppedPath(fpRaw);
                const name = f.name || (fp && fp.split(/[\\\/]/).pop()) || 'untitled';
                entries.push({
                    fileName: name,
                    filePath: fp,
                    fileObject: file,
                    base64: null
                });
            });
        }

        if (entries.length === 0) {
            const uriList = typeof dataTransfer.getData === 'function' ? dataTransfer.getData('text/uri-list') || '' : '';
            if (uriList && uriList.trim()) {
                uriList.split(/\r?\n/).forEach((line) => {
                    const uri = line.trim();
                    if (!uri || uri.startsWith('#')) {
                        return;
                    }
                    if (!/^file:/i.test(uri)) {
                        return;
                    }
                    const normalizedPath = this.normalizeDroppedPath(uri);
                    const fileName = normalizedPath
                        ? normalizedPath.split(/[\\\/]/).pop()
                        : uri.split('/').pop();
                    entries.push({
                        fileName: fileName || 'untitled',
                        filePath: normalizedPath,
                        fileObject: null,
                        base64: null
                    });
                });
            }
        }

        if (entries.length === 0) {
            return false;
        }

        return this.openDropEntries(entries, groupId);
    }

    isInternalTabDrag(dataTransfer: DataTransfer) {
        try {
            const types = Array.isArray(dataTransfer.types)
                ? dataTransfer.types
                : Array.from(dataTransfer.types || []);
            return types.includes('application/oicpp-tab');
        } catch (_) {
            return false;
        }
    }

    async openDropEntries(entries: { fileName: string; filePath: string | null; fileObject: File | null; base64: string | null }[], groupId: string) {
        if (!Array.isArray(entries) || entries.length === 0) {
            return false;
        }

        let opened = false;
        for (const entry of entries) {
            if (!entry || !entry.fileName) {
                continue;
            }
            const displayName = entry.fileName || (window.i18n ? window.i18n.t('panel.unknownFile') : '未知文件');
            try {
                if (entry.fileObject && window.oicppApp?.openDroppedFile) {
                    await window.oicppApp.openDroppedFile(entry.fileObject as { name?: string; path?: string; text?: () => Promise<string> }, {
                        groupId,
                        fileName: entry.fileName,
                        filePath: entry.filePath || null,
                        base64Data: entry.base64 || null
                    });
                    opened = true;
                    continue;
                }

                const filePath = this.normalizeDroppedPath(entry.filePath);
                const isPdf = this.isPdfFile(entry.fileName);

                if (isPdf) {
                    await this.openFile(entry.fileName, '', false, {
                        filePath: filePath || null,
                        groupId,
                        viewType: 'pdf',
                        pdfBase64: entry.base64 && entry.base64.trim() ? entry.base64.trim() : null
                    });
                    opened = true;
                    continue;
                }

                if (filePath && window.electronAPI?.readFileContent) {
                    const content = await window.electronAPI?.readFileContent(filePath);
                    if (typeof content === 'string') {
                        await this.openFile(entry.fileName, content, false, {
                            filePath,
                            groupId
                        });
                        opened = true;
                        continue;
                    }
                }

                if (entry.fileObject && typeof entry.fileObject.text === 'function') {
                    const content = await entry.fileObject.text();
                    await this.openFile(entry.fileName, content ?? '', false, {
                        filePath: filePath || null,
                        groupId
                    });
                    opened = true;
                    continue;
                }

                throw new Error(window.i18n ? window.i18n.t('panel.cannotReadFile') : '无法读取文件内容');
            } catch (error) {
                this.showDropError(displayName, error);
            }
        }

        return opened;
    }

    showDropError(displayName: string, error: unknown) {
        if (!window.dialogManager?.showError) {
            return;
        }
        const name = displayName || (window.i18n ? window.i18n.t('panel.unknownFile') : '未知文件');
        const message = (error as { message?: string } | null | undefined)?.message || String(error || (window.i18n ? window.i18n.t('panel.unknownError') : '未知错误'));
        window.dialogManager?.showError((window.i18n ? window.i18n.t('panel.cannotOpenFile', {name, message}) : `无法打开 ${name}\n${message}`));
    }

    ensureSplitOverlay() {
        if (this.splitOverlay) {
            return;
        }
        const container = this.editorGroupsElement?.parentElement;
        if (!container) {
            return;
        }
        const overlay = document.createElement('div');
        overlay.className = 'split-drop-overlay';
        const onDragOver = (event: DragEvent) => {
            if (!this.draggedTabInfo) {
                return;
            }
            event.preventDefault();
            if (event.dataTransfer) {
                event.dataTransfer.dropEffect = 'move';
            }
        };
        const onDragLeave = (event: DragEvent) => {
            if (event.relatedTarget && overlay.contains(event.relatedTarget as Node)) {
                return;
            }
        };
        const onDrop = (event: DragEvent) => {
            if (!this.draggedTabInfo) {
                return;
            }
            event.preventDefault();
            const tabKey = event.dataTransfer?.getData('application/oicpp-tab') || this.draggedTabInfo.uniqueKey;
            const sourceGroupId = this.draggedTabInfo.groupId || this.activeGroupId;
            if (tabKey && sourceGroupId) {
                this.handleSplitDrop(tabKey, sourceGroupId);
            }
            this.hideSplitOverlay();
        };

        overlay.addEventListener('dragover', onDragOver);
        overlay.addEventListener('dragleave', onDragLeave);
        overlay.addEventListener('drop', onDrop);

        container.appendChild(overlay);
        this.splitOverlay = overlay;
    }

    showSplitOverlay(sourceGroupId: string) {
        if (!this.splitOverlay) return;
        const groupId = sourceGroupId || this.activeGroupId || '';
        if (!this.canSplitGroup(groupId)) {
            this.hideSplitOverlay();
            return;
        }
        (this.splitOverlay.dataset).sourceGroupId = groupId;
        this.splitOverlay.classList.add('visible');
    }

    hideSplitOverlay() {
        if (!this.splitOverlay) return;
        this.splitOverlay.classList.remove('visible');
        const ds = this.splitOverlay.dataset;
        if (ds) {
            delete ds.sourceGroupId;
        }
    }

    getGroupTabCount(groupId: string) {
        if (!groupId) {
            return 0;
        }
        const group = this.groups.get(groupId);
        if (!group) {
            return 0;
        }
        if (group.tabBar && typeof group.tabBar.querySelectorAll === 'function') {
            return group.tabBar.querySelectorAll('.tab').length;
        }
        if (group.tabs instanceof Map) {
            return group.tabs.size;
        }
        return 0;
    }

    canSplitGroup(groupId: string) {
        return this.getGroupTabCount(groupId) > 1;
    }

    bindTabBarEvents(tabBar: HTMLElement) {
        if (!tabBar || tabBar._tabBarEventsBound) {
            return;
        }
        const groupId = tabBar.dataset?.groupId || tabBar.closest('.editor-group')?.dataset?.groupId || this.activeGroupId || 'group-1';
        (tabBar.dataset).groupId = groupId;
        this.ensureTabBarDragHandlers(tabBar);
        if (!tabBar._horizontalWheelHandlerBound) {
            tabBar.addEventListener('wheel', (event) => {
                if (event.altKey || event.ctrlKey || event.metaKey) {
                    return;
                }

                const deltaY = Number(event.deltaY) || 0;
                const deltaX = Number(event.deltaX) || 0;
                const scrollDelta = Math.abs(deltaY) >= 1 ? deltaY : deltaX;
                const maxScrollLeft = Math.max(0, tabBar.scrollWidth - tabBar.clientWidth);
                if (!scrollDelta || maxScrollLeft <= 0) {
                    return;
                }

                tabBar.scrollLeft += scrollDelta;
                event.preventDefault();
            }, { passive: false });
            tabBar._horizontalWheelHandlerBound = true;
        }
        tabBar._tabBarEventsBound = true;
    }

    ensureTabBarDragHandlers(tabBar: HTMLElement) {
        if (!tabBar || tabBar._dragHandlersBound) {
            return;
        }

        tabBar.addEventListener('dragover', (e) => {
            if (this.draggedTab && this.draggedTabInfo) {
                this.handleTabBarDragOver(e, tabBar);
            }
        });

        tabBar.addEventListener('drop', (e) => {
            if (this.draggedTab && this.draggedTabInfo) {
                this.handleTabBarDrop(e, tabBar);
            }
        });

        tabBar.addEventListener('dragleave', (e) => {
            if (this.placeholder && this.placeholder.parentNode === tabBar) {
                const rect = tabBar.getBoundingClientRect();
                const x = e.clientX;
                const y = e.clientY;

                if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
                    if (!tabBar.contains(e.relatedTarget as Node | null)) {
                    }
                }
            }
        });

        tabBar._dragHandlersBound = true;
    }

    handleTabBarDragOver(e: DragEvent, tabBar: HTMLElement) {
        if (!this.draggedTab || !this.draggedTabInfo) {
            return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) {
            e.dataTransfer.dropEffect = 'move';
        }

        const afterElement = this.getDragAfterElement(tabBar, e.clientX);

        if (!this.placeholder) {
            this.placeholder = document.createElement('div');
            this.placeholder.className = 'tab-placeholder';
            const baseWidth = this.draggedTab.offsetWidth || 140;
            const baseHeight = this.draggedTab.offsetHeight || 35;
            Object.assign(this.placeholder.style, {
                width: `${baseWidth}px`,
                height: `${baseHeight}px`,
                backgroundColor: '#2a2d2e',
                border: '2px dashed #0e639c',
                opacity: '0.4',
                boxSizing: 'border-box',
                display: 'inline-block'
            });
        }

        const currentParent = this.placeholder.parentNode;
        if (currentParent && currentParent !== tabBar) {
            currentParent.removeChild(this.placeholder);
        }

        if (afterElement == null) {
            if (!currentParent || currentParent !== tabBar || this.placeholder.nextSibling !== null) {
                tabBar.appendChild(this.placeholder);
            }
        } else if (afterElement !== this.placeholder) {
            const nextSibling = this.placeholder.nextSibling;
            if (nextSibling !== afterElement) {
                tabBar.insertBefore(this.placeholder, afterElement);
            }
        }

        const dropInfo = this.getDropTargetInfo(tabBar, e);
        const targetGroupId = tabBar.dataset?.groupId || this.activeGroupId || 'group-1';
        this.lastTabDropInfo = {
            tabBar,
            targetGroupId,
            targetIndex: dropInfo.targetIndex,
            beforeElement: dropInfo.beforeElement || null
        };
    }

    handleTabBarDrop(e: DragEvent, tabBar: HTMLElement) {
        if (!this.draggedTabInfo) {
            return;
        }
        e.preventDefault();
        e.stopPropagation();

        const targetGroupId = tabBar.dataset?.groupId || this.activeGroupId || 'group-1';
        const { targetIndex, beforeElement } = this.getDropTargetInfo(tabBar, e);
        const applied = this.applyTabDrop({
            tabBar,
            targetGroupId,
            targetIndex,
            beforeElement: beforeElement || null
        });

        if (applied) {
            this.dropHandled = true;
        }

        this.cleanupTabDrag();
    }

    applyTabDrop({
        tabBar,
        targetGroupId,
        targetIndex,
        beforeElement
    }: {
        tabBar?: HTMLElement;
        targetGroupId: string;
        targetIndex?: number;
        beforeElement?: HTMLElement | null;
    }) {
        if (!this.draggedTabInfo || !tabBar) {
            return false;
        }

        const computed = this.getDropTargetInfo(tabBar);
        const finalIndex = typeof targetIndex === 'number' ? targetIndex : computed.targetIndex;
        const finalBefore = beforeElement || computed.beforeElement || null;

        const sameGroup = this.draggedTab && this.draggedTabInfo.groupId === targetGroupId;
        const uniqueKey = this.draggedTabInfo.uniqueKey;

        if (sameGroup) {
            this.reorderTabWithinGroup(tabBar, finalIndex, finalBefore);
        } else if (uniqueKey) {
            this.moveTabToGroup(uniqueKey, targetGroupId, finalIndex, finalBefore);
        } else {
            return false;
        }

        this.dropHandled = true;
        return true;
    }

    cleanupTabDrag(tabElement: HTMLElement | null = null) {
        const tab = tabElement || this.draggedTab;
        if (tab) {
            tab.classList.remove('dragging');
            tab.style.opacity = '';
        }

        if (this.placeholder && this.placeholder.parentNode) {
            this.placeholder.parentNode.removeChild(this.placeholder);
        }

        this.placeholder = null;
        this.draggedTab = null;
        this.draggedTabInfo = null;
        this.tabDragInProgress = false;
        this.hideSplitOverlay();
        this.lastTabDropInfo = null;
    }

    getPlaceholderIndex(tabBar: HTMLElement) {
        if (!tabBar || !this.placeholder) {
            return null;
        }
        let index = 0;
        for (const child of Array.from(tabBar.children || [])) {
            if (child === this.placeholder) {
                return index;
            }
            if (child.classList?.contains('tab') && child !== this.draggedTab) {
                index += 1;
            }
        }
        return null;
    }

    getDropTargetInfo(tabBar: HTMLElement, event: DragEvent | null = null) {
        const allTabs = Array.from(tabBar.querySelectorAll('.tab') || []) as HTMLElement[];
        const draggedTab = this.draggedTab;
        const otherTabs = draggedTab ? allTabs.filter((tab) => tab !== draggedTab) : allTabs.slice();

        let targetIndex = this.getPlaceholderIndex(tabBar);

        if (targetIndex == null && event && typeof event.clientX === 'number') {
            const afterElement = this.getDragAfterElement(tabBar, event.clientX);
            if (afterElement) {
                const idx = otherTabs.indexOf(afterElement);
                targetIndex = idx >= 0 ? idx : otherTabs.length;
            } else {
                targetIndex = otherTabs.length;
            }
        }

        if (targetIndex == null) {
            targetIndex = otherTabs.length;
        }

        if (targetIndex < 0) targetIndex = 0;
        if (targetIndex > otherTabs.length) targetIndex = otherTabs.length;

        const beforeElement = otherTabs[targetIndex] as HTMLElement | null;
        return { targetIndex, beforeElement };
    }

    reorderTabWithinGroup(tabBar: HTMLElement, targetIndex: number, beforeElement: HTMLElement | null = null) {
        if (!this.draggedTab) {
            return;
        }

        let referenceNode: Node | null = null;
        if (beforeElement && beforeElement.parentNode === tabBar) {
            referenceNode = beforeElement as Node;
        } else if (this.placeholder && this.placeholder.parentNode === tabBar) {
            referenceNode = this.placeholder as Node;
        } else if (typeof targetIndex === 'number') {
            const otherTabs = Array.from(tabBar.querySelectorAll('.tab')).filter((tab) => tab !== this.draggedTab);
            referenceNode = (otherTabs[targetIndex] || null) as Node | null;
        }

        const draggedTab = this.draggedTab;
        if (referenceNode === draggedTab) {
            referenceNode = (draggedTab?.nextSibling || null) as Node | null;
        }

        if (referenceNode) {
            tabBar.insertBefore(this.draggedTab, referenceNode);
        } else {
            tabBar.appendChild(this.draggedTab);
        }

        const groupId = tabBar.dataset?.groupId || '';
        const uniqueKey = this.draggedTab?.dataset?.uniqueKey;
        if (uniqueKey) {
            const tabData = this.tabs.get(uniqueKey);
            if (tabData) {
                tabData.groupId = groupId;
            }
        }
        if (this.draggedTab) {
            (this.draggedTab.dataset).groupId = groupId;
        }
        this.syncGroupTabs(groupId);
    }

    moveTabToGroup(uniqueKey: string, targetGroupId: string, dropIndex: number | null = null, beforeElement: HTMLElement | null = null) {
        if (!uniqueKey) {
            return;
        }
        const tabData = this.tabs.get(uniqueKey);
        if (!tabData) {
            return;
        }

        const sourceGroupId = tabData.groupId;
        let fallbackKey: string | null = null;
        if (sourceGroupId) {
            fallbackKey = this.getFallbackTabKeyWithinGroup(sourceGroupId, uniqueKey);
            const sourceGroup = this.groups.get(sourceGroupId);
            if (sourceGroup && sourceGroup.activeTabKey === uniqueKey) {
                sourceGroup.activeTabKey = null;
            }
        }
        if (sourceGroupId === targetGroupId && sourceGroupId) {
            const targetGroup = this.groups.get(targetGroupId);
            if (targetGroup?.tabBar) {
                this.draggedTab = tabData.element;
                const fallbackIndex = dropIndex ?? Array.from(targetGroup.tabBar.querySelectorAll('.tab')).length;
                this.reorderTabWithinGroup(targetGroup.tabBar, fallbackIndex, beforeElement || null);
            }
            return;
        }

        let targetGroup: GroupData | null | undefined = this.groups.get(targetGroupId);
        if (!targetGroup) {
            targetGroup = this.createGroup({ afterGroupId: sourceGroupId });
            targetGroupId = targetGroup?.id || targetGroupId;
        }
        if (!targetGroup || !targetGroup.tabBar) {
            return;
        }

        const tabElement = tabData.element;
        if (tabElement) {
            (tabElement.dataset).groupId = targetGroupId;
            let referenceNode: Node | null = null;
            if (beforeElement && beforeElement.parentNode === targetGroup.tabBar) {
                referenceNode = beforeElement as Node;
            } else if (this.placeholder && this.placeholder.parentNode === targetGroup.tabBar) {
                referenceNode = this.placeholder as Node;
            } else if (dropIndex != null && dropIndex >= 0) {
                const targetTabs = Array.from(targetGroup.tabBar.querySelectorAll('.tab')).filter((tab) => tab !== tabElement);
                referenceNode = (targetTabs[dropIndex] || null) as Node | null;
            }

            if (referenceNode === tabElement) {
                referenceNode = (tabElement?.nextSibling || null) as Node | null;
            }

            if (referenceNode) {
                targetGroup.tabBar.insertBefore(tabElement, referenceNode);
            } else {
                targetGroup.tabBar.appendChild(tabElement);
            }
        }

        if (sourceGroupId) {
            const sourceGroup = this.groups.get(sourceGroupId);
            sourceGroup?.tabs?.delete(uniqueKey);
            this.syncGroupTabs(sourceGroupId);
            this.ensureGroupHasActiveTab(sourceGroupId, { preferredUniqueKey: fallbackKey });
            this.handleGroupBecameEmpty(sourceGroupId);
        }

        targetGroup.tabs.set(uniqueKey, tabData);
        tabData.groupId = targetGroupId;

        if (tabData.viewType === 'pdf' && tabData.viewerContainer) {
            const newGroup = this.groups.get(targetGroupId);
            const targetArea = newGroup?.editorArea;
            if (targetArea) {
                targetArea.appendChild(tabData.viewerContainer);
                (tabData.viewerContainer.dataset).groupId = targetGroupId;
                tabData.viewerContainer.style.display = 'none';
            }
        } else if (tabData.viewType === 'markdown-preview' && tabData.previewContainer) {
            const newGroup = this.groups.get(targetGroupId);
            const targetArea = newGroup?.editorArea;
            if (targetArea) {
                targetArea.appendChild(tabData.previewContainer);
                (tabData.previewContainer.dataset).groupId = targetGroupId;
                tabData.previewContainer.style.display = 'none';
            }
        } else if (tabData.viewType === 'browser') {
            const newGroup = this.groups.get(targetGroupId);
            const targetArea = newGroup?.editorArea;
            if (targetArea && window.browserManager) {
                const container = window.browserManager?.moveContainerToGroup(uniqueKey, targetGroupId);
                if (container) {
                    // appendChild 会自动从旧父节点移除，保留 iframe 内容
                    targetArea.appendChild(container);
                    (container as HTMLElement).style.display = 'none';
                }
            }
        } else if (this.monacoEditorManager && tabData.tabId) {
            this.monacoEditorManager.moveEditorToGroup(tabData.tabId, targetGroupId);
        }

        this.activeGroupId = targetGroupId;
        targetGroup.activeTabKey = uniqueKey;
        this.activeTabKey = uniqueKey;
        this.activeTab = tabData.fileName;

        this.syncGroupTabs(targetGroupId);

        this.activateTabByUniqueKey(uniqueKey).catch(logError);
    }

    syncGroupTabs(groupId: string) {
        const group = this.groups.get(groupId);
        if (!group || !group.tabBar) {
            return;
        }
        const newMap = new Map();
        const tabElements = group.tabBar.querySelectorAll('.tab');
        tabElements.forEach((tabElement) => {
            const key = tabElement.dataset?.uniqueKey;
            if (!key) return;
            const tabData = this.tabs.get(key);
            if (tabData) {
                tabData.element = tabElement as HTMLElement;
                tabData.groupId = groupId;
                newMap.set(key, tabData);
            }
        });
        group.tabs = newMap;
        group.tabOrder = Array.from(newMap.keys());
        this.updateGlobalTabOrder();
    }

    updateGlobalTabOrder() {
        const orderedNames: string[] = [];
        if (Array.isArray(this.groupOrder)) {
            this.groupOrder.forEach((groupId) => {
                const group = this.groups.get(groupId);
                if (!group || !Array.isArray(group.tabOrder)) {
                    return;
                }
                group.tabOrder.forEach((key) => {
                    const tabData = this.tabs.get(key);
                    if (tabData) {
                        orderedNames.push(tabData.fileName);
                    }
                });
            });
        }
        this.tabOrder = orderedNames;
    }

    getFallbackTabKeyWithinGroup(groupId: string, removedKey: string | null = null) {
        const group = this.groups.get(groupId);
        if (!group?.tabBar) {
            return null;
        }
        const tabs = Array.from(group.tabBar.querySelectorAll('.tab'));
        if (tabs.length === 0) {
            return null;
        }
        if (removedKey) {
            const removedIndex = tabs.findIndex((tab) => (tab.dataset).uniqueKey === removedKey);
            if (removedIndex !== -1) {
                const right = tabs[removedIndex + 1];
                if (right?.dataset?.uniqueKey && right.dataset?.uniqueKey !== removedKey) {
                    return right.dataset?.uniqueKey || null;
                }
                const left = tabs[removedIndex - 1];
                if (left?.dataset?.uniqueKey && left.dataset?.uniqueKey !== removedKey) {
                    return left.dataset?.uniqueKey || null;
                }
            }
        }
        const first = tabs[0];
        if (first?.dataset?.uniqueKey && first.dataset?.uniqueKey !== removedKey) {
            return first.dataset?.uniqueKey || null;
        }
        if (tabs[1]?.dataset?.uniqueKey && tabs[1].dataset?.uniqueKey !== removedKey) {
            return tabs[1].dataset?.uniqueKey || null;
        }
        return null;
    }

    ensureGroupHasActiveTab(groupId: string, options: { preferredUniqueKey?: string | null; triggerEditor?: boolean } = {}) {
        const group = this.groups.get(groupId);
        if (!group?.tabBar) {
            return;
        }

        const { preferredUniqueKey = null, triggerEditor = true } = options;

        if (!group.tabs || group.tabs.size === 0) {
            group.activeTabKey = null;
            group.tabBar.querySelectorAll('.tab').forEach((tab) => tab.classList.remove('active'));
            return;
        }

        let candidateKey: string | null = null;
        if (preferredUniqueKey && group.tabs.has(preferredUniqueKey)) {
            candidateKey = preferredUniqueKey;
        } else if (group.activeTabKey && group.tabs.has(group.activeTabKey)) {
            candidateKey = group.activeTabKey;
        } else {
            const firstTab = group.tabBar.querySelector('.tab');
            candidateKey = firstTab?.dataset?.uniqueKey || Array.from(group.tabs.keys())[0] || null;
        }

        if (!candidateKey) {
            group.activeTabKey = null;
            group.tabBar.querySelectorAll('.tab').forEach((tab) => tab.classList.remove('active'));
            return;
        }

        group.activeTabKey = candidateKey;
        group.tabBar.querySelectorAll('.tab').forEach((tab) => {
            tab.classList.toggle('active', (tab.dataset).uniqueKey === candidateKey);
        });

        if (!triggerEditor) {
            return;
        }

        const tabData = this.tabs.get(candidateKey);
        // 非 Monaco 视图必须通过 TabManager 自己恢复。特别是浏览器标签
        // 被拖到新分组后，原分组的剩余浏览器标签不能交给 Monaco
        // switchTab，否则其容器会保持隐藏，造成空白分屏。
        if (tabData?.viewType === 'pdf' ||
            tabData?.viewType === 'markdown-preview' ||
            tabData?.viewType === 'browser') {
            this.activateTabByUniqueKey(candidateKey).catch(logError);
            return;
        }
        const tabId = tabData?.tabId;
        if (tabId && this.monacoEditorManager && typeof this.monacoEditorManager.switchTab === 'function') {
            const currentActive = this.monacoEditorManager.groupActiveTab?.get?.(groupId);
            if (currentActive !== tabId) {
                this.monacoEditorManager.switchTab(tabId);
            }
        }
    }

    handleSplitDrop(uniqueKey: string, sourceGroupId: string) {
        const tabKey = uniqueKey || this.draggedTabInfo?.uniqueKey;
        if (!tabKey) return;
        const sourceGroup = this.groups.get(sourceGroupId) || this.groups.get(this.activeGroupId || '');
        if (!sourceGroup) return;
        if (!this.canSplitGroup(sourceGroup.id)) {
            return;
        }

        const originalSize = sourceGroup.size || 1;
        const newSize = Math.max(originalSize / 2, 1);
        sourceGroup.size = newSize;
        const newGroup = this.createGroup({ afterGroupId: sourceGroup.id, size: newSize });
        this.updateGroupLayout();

        if (newGroup) {
            this.moveTabToGroup(tabKey, newGroup.id, 0, null);
        }
    }

    splitActiveTabToNewGroup() {
        const uniqueKey = this.activeTabKey || null;
        const groupId = this.activeGroupId || null;
        if (!uniqueKey || !groupId) {
            return false;
        }
        if (!this.canSplitGroup(groupId)) {
            return false;
        }
        this.handleSplitDrop(uniqueKey, groupId);
        return true;
    }

    createGroup({ afterGroupId = null, size = 1 }: { afterGroupId?: string | null; size?: number } = {}) {
        if (!this.editorGroupsElement) {
            return null;
        }
        const groupId = `group-${++this.groupCounter}`;
        const groupElement = document.createElement('div');
        groupElement.className = 'editor-group';
        (groupElement.dataset).groupId = groupId;

        const tabBar = document.createElement('div');
        tabBar.className = 'tab-bar';
        (tabBar.dataset).groupId = groupId;

        const editorArea = document.createElement('div');
        editorArea.className = 'editor-area';
        (editorArea.dataset).groupId = groupId;

        groupElement.appendChild(tabBar);
        groupElement.appendChild(editorArea);

        this.bindEditorAreaDnD(editorArea);

            if (afterGroupId && this.groups.has(afterGroupId)) {
            const afterGroup = this.groups.get(afterGroupId);
            if (afterGroup?.element?.parentNode === this.editorGroupsElement) {
                this.editorGroupsElement.insertBefore(groupElement, afterGroup.element.nextSibling as Node | null);
            } else {
                this.editorGroupsElement.appendChild(groupElement);
            }
            const insertIndex = this.groupOrder.indexOf(afterGroupId) + 1;
            this.groupOrder.splice(insertIndex, 0, groupId);
        } else {
            this.editorGroupsElement.appendChild(groupElement);
            this.groupOrder.push(groupId);
        }

        const groupData: GroupData = {
            id: groupId,
            element: groupElement,
            tabBar,
            editorArea,
            tabs: new Map(),
            tabOrder: [],
            activeTabKey: null,
            size: size || 1
        };

        this.groups.set(groupId, groupData);
        this.bindTabBarEvents(tabBar);

        if (this.monacoEditorManager) {
            this.monacoEditorManager.registerGroup(groupId, editorArea);
        }

        this.updateGroupLayout();
        this.refreshGroupResizers();

        return groupData;
    }

    updateGroupLayout() {
        const totalSize = this.groupOrder.reduce((sum, id) => {
            const group = this.groups.get(id);
            return sum + (group?.size || 1);
        }, 0);
        if (totalSize <= 0) {
            return;
        }
        this.groupOrder.forEach((id) => {
            const group = this.groups.get(id);
            if (!group) return;
            const weight = group.size || 1;
            group.element.style.flex = `${weight} 1 0`;
        });
    }

    handleGroupBecameEmpty(groupId: string) {
        const group = this.groups.get(groupId);
        if (!group) {
            return;
        }
        const hasTabs = group.tabBar && group.tabBar.querySelector('.tab');
        if (hasTabs) {
            return;
        }
        if (this.groups.size <= 1) {
            return;
        }

        const wasActiveGroup = this.activeGroupId === groupId;

        if (group.element && group.element.parentNode === this.editorGroupsElement) {
            this.editorGroupsElement?.removeChild(group.element);
        }
        this.groups.delete(groupId);
        this.groupOrder = this.groupOrder.filter((id) => id !== groupId);

        if (this.monacoEditorManager) {
            this.monacoEditorManager.unregisterGroup(groupId);
        }

        if (wasActiveGroup) {
            this.activeGroupId = this.groupOrder[0] || null;
            const firstGroup = this.groups.get(this.activeGroupId || '');
            if (firstGroup && firstGroup.activeTabKey) {
                this.activeTabKey = firstGroup.activeTabKey;
                this.activeTab = this.tabs.get(firstGroup.activeTabKey)?.fileName || null;
            }
        }

        if (this.groups.size === 1) {
            const remainingId = this.groupOrder[0];
            const remainingGroup = this.groups.get(remainingId);
            if (remainingGroup) {
                remainingGroup.size = 1;
            }
        }

        this.updateGroupLayout();
        this.refreshGroupResizers();

        if (wasActiveGroup && this.activeTabKey) {
            this.activateTabByUniqueKey(this.activeTabKey).catch(logError);
        }
        window.requestAnimationFrame?.(() => window.dispatchEvent(new Event('resize')));
    }

    refreshGroupResizers() {
        if (!this.editorGroupsElement) return;
        const oldResizers = Array.from(this.editorGroupsElement.querySelectorAll('.editor-group-resizer'));
        oldResizers.forEach(r => r.parentNode && r.parentNode.removeChild(r as Node));

        if (!this.groupOrder || this.groupOrder.length <= 1) return;

        for (let i = 0; i < this.groupOrder.length - 1; i++) {
            const leftId = this.groupOrder[i];
            const rightId = this.groupOrder[i + 1];
            const leftGroup = this.groups.get(leftId);
            const rightGroup = this.groups.get(rightId);
            if (!leftGroup?.element || !rightGroup?.element) continue;

            const resizer = document.createElement('div');
            resizer.className = 'editor-group-resizer';
            (resizer.dataset).leftGroupId = leftId;
            (resizer.dataset).rightGroupId = rightId;
            this.bindResizerEvents(resizer);
            this.editorGroupsElement.insertBefore(resizer, rightGroup.element);
        }
    }

    bindResizerEvents(resizer: HTMLElement) {
        if (!resizer || resizer._bound) return;
        const onMouseDown = (e: MouseEvent) => {
            try {
                e.preventDefault();
                e.stopPropagation();
                const leftId = resizer.dataset?.leftGroupId as string;
                const rightId = resizer.dataset?.rightGroupId as string;
                const leftGroup = this.groups.get(leftId);
                const rightGroup = this.groups.get(rightId);
                if (!leftGroup?.element || !rightGroup?.element) return;

                const leftEl = leftGroup.element;
                const rightEl = rightGroup.element;
                const leftStart = leftEl.getBoundingClientRect().width;
                const rightStart = rightEl.getBoundingClientRect().width;
                const totalPx = leftStart + rightStart;
                const startX = e.clientX;
                const minPx = 160;
                const leftSize0 = leftGroup.size || 1;
                const rightSize0 = rightGroup.size || 1;
                const sumSize0 = leftSize0 + rightSize0;

                const onMouseMove = (ev: MouseEvent) => {
                    let delta = ev.clientX - startX;
                    let newLeft = leftStart + delta;
                    let newRight = rightStart - delta;
                    if (newLeft < minPx) {
                        newLeft = minPx;
                        newRight = totalPx - newLeft;
                    }
                    if (newRight < minPx) {
                        newRight = minPx;
                        newLeft = totalPx - newRight;
                    }
                    if (newLeft < minPx || newRight < minPx) return;

                    const leftRatio = newLeft / (newLeft + newRight);
                    const rightRatio = 1 - leftRatio;
                    leftGroup.size = sumSize0 * leftRatio;
                    rightGroup.size = sumSize0 * rightRatio;
                    this.updateGroupLayout();
                };

                const onMouseUp = () => {
                    document.removeEventListener('mousemove', onMouseMove, true);
                    document.removeEventListener('mouseup', onMouseUp, true);
                    resizer.classList.remove('dragging');
                    document.body.style.cursor = '';
                    document.body.style.userSelect = '';
                };

                document.addEventListener('mousemove', onMouseMove, true);
                document.addEventListener('mouseup', onMouseUp, true);
                resizer.classList.add('dragging');
                document.body.style.cursor = 'col-resize';
                document.body.style.userSelect = 'none';
            } catch (err) { logWarn('分隔条拖拽初始化失败:', err); }
        };
        resizer.addEventListener('mousedown', onMouseDown);
        resizer._bound = true;
    }

    findUniqueKeyByFileName(fileName: string) {
        for (const [uniqueKey, tabData] of this.tabs.entries()) {
            if (tabData.fileName === fileName) {
                return uniqueKey;
            }
        }
        return null;
    }

    getTabByFileName(fileName: string) {
        const matchingTabs: { uniqueKey: string; tabData: TabData }[] = [];
        for (const [uniqueKey, tabData] of this.tabs) {
            if (tabData.fileName === fileName) {
                matchingTabs.push({ uniqueKey, tabData });
            }
        }

        if (matchingTabs.length === 0) {
            return null;
        }

        if (matchingTabs.length === 1) {
            return matchingTabs[0].tabData;
        }


        if (this.activeTab === fileName) {
            const activeMatch = matchingTabs.find(item => item.tabData.active);
            if (activeMatch) {
                return activeMatch.tabData;
            }
        }

        if (window.sidebarManager && window.sidebarManager?.panels && window.sidebarManager?.panels.files) {
            const fileExplorer = window.sidebarManager?.panels.files as { selectedFile?: { name?: string; path?: string } | null } | undefined;
            if (fileExplorer?.selectedFile?.name === fileName) {
                const contextPath = fileExplorer.selectedFile?.path;
                const contextMatch = matchingTabs.find(item => item.uniqueKey === contextPath);
                if (contextMatch) {
                    return contextMatch.tabData;
                }
            }
        }

        const activeMatch = matchingTabs.find(item =>
            item.tabData.element && item.tabData.element.classList.contains('active')
        );
        if (activeMatch) {
            return activeMatch.tabData;
        }

        return matchingTabs[0].tabData;
    }

    async activateTabByUniqueKey(uniqueKey: string) {
        const tabData = this.tabs.get(uniqueKey);
        if (!tabData) {
            logError('未找到uniqueKey对应的标签页:', uniqueKey);
            return;
        }
        this.saveCurrentEditorContent();

        this.activeTab = tabData.fileName;
        this.activeTabKey = uniqueKey;
        this.activeGroupId = tabData.groupId;

        const group = this.groups.get(tabData.groupId);
        if (group?.tabBar) {
            group.tabBar.querySelectorAll('.tab').forEach(tab => tab.classList.remove('active'));
            if (tabData.element && tabData.element.parentNode === group.tabBar) {
                tabData.element.classList.add('active');
            } else {
                const targetTab = group.tabBar.querySelector(`[data-unique-key="${uniqueKey}"]`) as HTMLElement | null;
                if (targetTab) {
                    targetTab.classList.add('active');
                    tabData.element = targetTab;
                } else {
                    logError('无法在目标分组中找到对应的DOM元素:', uniqueKey);
                }
            }
            group.activeTabKey = uniqueKey;
        }

        // 通知其它模块（例如对拍器）当前激活文件已变化。
        // 注意：uniqueKey在多数情况下就是文件路径；部分视图（如pdf）也会走这里。
        try {
            const filePath = tabData.filePath || tabData.uniqueKey || uniqueKey || '';
            window.dispatchEvent(new CustomEvent('oicpp:active-file-changed', {
                detail: {
                    filePath,
                    viewType: tabData.viewType || 'code',
                    uniqueKey
                }
            }));
        } catch (_) { }

        if (tabData.viewType === 'wysiwyg') {
            tabData.viewType = 'code';
            if (tabData.element) {
                (tabData.element.dataset).viewType = 'code';
            }
        }

        if (tabData.viewType === 'pdf') {
            this.hideGroupViewContainers(tabData.groupId);
            if (!tabData.viewerContainer || !tabData.viewerContainer.parentElement) {
                tabData.viewerContainer = this.createPdfViewerContainer({
                    groupId: tabData.groupId,
                    tabId: tabData.tabId || this.generatePdfTabId(tabData.uniqueKey),
                    filePath: tabData.filePath,
                    fileName: tabData.fileName
                });
                tabData.viewerFrame = tabData.viewerContainer?.querySelector('.pdf-viewer-frame') as HTMLIFrameElement | null || null;
            } else if (tabData.viewerContainer.dataset?.groupId !== tabData.groupId) {
                const targetGroup = this.groups.get(tabData.groupId);
                if (targetGroup?.editorArea) {
                    targetGroup.editorArea.appendChild(tabData.viewerContainer);
                    (tabData.viewerContainer.dataset).groupId = tabData.groupId;
                }
            }
            if (tabData.viewerContainer) {
                tabData.viewerContainer.style.display = 'flex';
                tabData.viewerContainer.classList.add('active');
                this.focusPdfViewer(tabData);
            }
            if (this.monacoEditorManager) {
                try {
                    this.monacoEditorManager.groupActiveTab.set(tabData.groupId, null);
                } catch (err) {
                    logWarn('切换到PDF视图时更新编辑器状态失败:', err);
                }
            }
        } else if (tabData.viewType === 'markdown-preview') {
            this.hideGroupViewContainers(tabData.groupId);
            if (!tabData.previewContainer || !tabData.previewContainer.parentElement) {
                tabData.previewContainer = this.createMarkdownPreviewContainer({
                    groupId: tabData.groupId,
                    tabId: tabData.tabId || '',
                    content: tabData.content,
                    filePath: tabData.filePath
                });
            } else if (tabData.previewContainer.dataset?.groupId !== tabData.groupId) {
                const targetGroup = this.groups.get(tabData.groupId);
                if (targetGroup?.editorArea) {
                    targetGroup.editorArea.appendChild(tabData.previewContainer);
                    (tabData.previewContainer.dataset).groupId = tabData.groupId;
                }
            }
            if (tabData.previewContainer) {
                tabData.previewContainer.style.display = 'block';
                tabData.previewContainer.style.width = '100%';
                tabData.previewContainer.style.left = '0';
                tabData.previewContainer.style.position = 'relative';
            }
            if (this.monacoEditorManager) {
                this.monacoEditorManager.groupActiveTab.set(tabData.groupId, null);
            }
        } else if (tabData.viewType === 'browser') {
            this.hideGroupViewContainers(tabData.groupId);
            if (!window.browserManager) {
                logError('BrowserManager 未初始化');
                return;
            }
            const targetGroup = this.groups.get(tabData.groupId);
            const state = window.browserManager?.getBrowserState(uniqueKey) as { container?: HTMLElement } | undefined;
            let container: HTMLElement | undefined = state?.container;
            if (!container) {
                // 创建新的浏览器容器
                container = window.browserManager?.getOrCreateContainer({
                    groupId: tabData.groupId,
                    uniqueKey,
                    url: tabData.browserUrl || 'about:blank'
                }) as HTMLElement;
                if (targetGroup?.editorArea) {
                    targetGroup.editorArea.appendChild(container);
                }
            } else if (container.dataset?.groupId !== tabData.groupId) {
                (container.dataset).groupId = tabData.groupId;
                if (targetGroup?.editorArea && container.parentNode !== targetGroup.editorArea) {
                    targetGroup.editorArea.appendChild(container);
                }
            }
            window.browserManager?.showBrowserContainer(uniqueKey);
            window.browserManager?.focusBrowserTab(uniqueKey);
            if (this.monacoEditorManager) {
                this.monacoEditorManager.groupActiveTab.set(tabData.groupId, null);
            }
        } else if (tabData.viewType === 'diff' && this.monacoEditorManager) {
            this.hideGroupViewContainers(tabData.groupId);
            await this.monacoEditorManager.showDiffEditor(tabData.tabId || '', {
                groupId: tabData.groupId,
                ...(tabData.diffMeta || {}),
                label: tabData.fileName
            });
        } else if (this.monacoEditorManager) {
            this.hideGroupViewContainers(tabData.groupId);
            const expectedTabId = this.monacoEditorManager.generateTabId(tabData.fileName, tabData.filePath || tabData.uniqueKey || null);
            const actualTabId = tabData.tabId || expectedTabId;
            const editorExists = this.monacoEditorManager.editors && this.monacoEditorManager.editors.has(actualTabId);
            if (editorExists) {
                await this.monacoEditorManager.switchTab(actualTabId);
                logInfo('编辑器已存在，切换到:', tabData.fileName, 'tabId:', actualTabId);
            } else {
                logInfo('编辑器不存在，重新加载文件:', tabData.fileName, '期望tabId:', expectedTabId);
                this.loadFileContentToEditor(tabData.fileName, tabData);
            }
        } else {
            this.hideGroupViewContainers(tabData.groupId);
            this.loadFileContentToEditor(tabData.fileName, tabData);
        }

        for (const [key, tab] of this.tabs) {
            tab.active = (key === uniqueKey);
        }

        if (this.welcomeContainer) {
            this.welcomeContainer.style.display = 'none';
        }
        if (this.editorGroupsElement) {
            this.editorGroupsElement.style.display = 'flex';
        }

        if (window.sidebarManager) {
            try {
                if (typeof window.sidebarManager?.showForEditor === 'function') {
                    window.sidebarManager?.showForEditor();
                } else if (typeof window.sidebarManager?.enableResize === 'function') {
                    window.sidebarManager?.enableResize();
                }
            } catch (e) {
                logWarn('恢复侧边栏状态失败:', e);
            }
        }

        if (tabData.externalModified) {
            const forcePrompt = !!tabData.pendingExternalPrompt || !tabData.externalPromptDismissed;
            this.maybePromptExternalReload(tabData, { force: forcePrompt }).catch(logWarn);
        }
    }

    closeTabByUniqueKey(uniqueKey: string, options: Record<string, unknown> = {}) {
        const tabData = this.tabs.get(uniqueKey);
        if (!tabData) {
            logError('标签页不存在 (uniqueKey):', uniqueKey);
            return;
        }
        return this.closeTab(tabData.fileName, {
            ...options,
            uniqueKeyOverride: uniqueKey
        });
    }

    setTabElementUniqueKey(tabElement: HTMLElement, uniqueKey: string) {
        if (tabElement) {
            (tabElement.dataset).uniqueKey = uniqueKey;
        }
    }

    attachTabEventHandlers(tabElement: HTMLElement) {
        if (!tabElement || tabElement._tabEventsBound) {
            return;
        }

        const getUniqueKey = () => tabElement.dataset?.uniqueKey;

        tabElement.addEventListener('click', (e) => {
            if (e.target?.classList?.contains('tab-close')) {
                return;
            }
            const uniqueKey = getUniqueKey();
            if (uniqueKey) {
                this.activateTabByUniqueKey(uniqueKey).catch(logError);
            }
        });

        const closeBtn = tabElement.querySelector('.tab-close');
        if (closeBtn) {
            closeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const uniqueKey = getUniqueKey();
                if (uniqueKey) {
                    this.closeTabByUniqueKey(uniqueKey);
                }
            });
        }

        tabElement.addEventListener('mouseup', (e) => {
            if (e.button === 1) {
                e.preventDefault();
                const uniqueKey = getUniqueKey();
                if (uniqueKey) {
                    this.closeTabByUniqueKey(uniqueKey);
                }
            }
        });

        tabElement._tabEventsBound = true;
    }

    init() {
        this.cacheDOM();
        this.initializeGroups();
        this.setupEventListeners();
        this.initializeTabs();

        this.initializeEditorManagerReference();
        this.bindExternalFileWatcher();
    }

    initializeEditorManagerReference() {
        this.tryGetEditorManagerReference();

        if (!this.monacoEditorManager) {
            let retryCount = 0;
            const maxRetries = 20; // 最多重试20次
            const retryInterval = 200; // 每200ms重试一次

            const retryTimer = setInterval(() => {
                retryCount++;
                logInfo(`TabManager: 第${retryCount}次尝试获取编辑器管理器引用`);

                this.tryGetEditorManagerReference();

                if (this.monacoEditorManager || retryCount >= maxRetries) {
                    clearInterval(retryTimer);
                    if (!this.monacoEditorManager) {
                        logError('TabManager: 无法获取编辑器管理器引用，updateSettings功能将不可用');
                    }
                }
            }, retryInterval);
        }
    }

    tryGetEditorManagerReference() {
        if (window.editorManager) {
            this.monacoEditorManager = window.editorManager as EditorManagerLike;
            logInfo('TabManager: 从全局变量获取到编辑器管理器引用');
            this.registerGroupsWithEditorManager();
            return true;
        }

        if (window.oicppApp && window.oicppApp?.editorManager) {
            this.monacoEditorManager = window.oicppApp?.editorManager as EditorManagerLike;
            logInfo('TabManager: 从oicppApp获取到编辑器管理器引用');
            this.registerGroupsWithEditorManager();
            return true;
        }

        if (window.app && window.app.editorManager) {
            this.monacoEditorManager = window.app?.editorManager as EditorManagerLike;
            logInfo('TabManager: 从app获取到编辑器管理器引用');
            this.registerGroupsWithEditorManager();
            return true;
        }

        return false;
    }

    registerGroupsWithEditorManager() {
        if (!this.monacoEditorManager) return;
        for (const groupId of this.groupOrder) {
            const group = this.groups.get(groupId);
            if (group && group.editorArea) {
                this.monacoEditorManager.registerGroup(groupId, group.editorArea);
            }
        }
    }

    bindExternalFileWatcher() {
        if (this._fileWatchListenerBound) {
            return;
        }
        const ea = window.electronAPI;
        if (ea?.onExternalFileChange) {
            try {
                const unsubscribe = ea.onExternalFileChange((payload) => {
                    this.handleExternalFileChange(payload as Record<string, unknown>);
                });
                if (typeof unsubscribe === 'function') {
                    this._externalFileChangeUnsubscribe = unsubscribe;
                }
                this._fileWatchListenerBound = true;
            } catch (error) {
                logWarn('TabManager: 绑定外部文件变更监听失败:', error);
            }
        }

        if (!this._fileWatchCleanupBound && typeof window !== 'undefined') {
            const beforeUnloadHandler = () => {
                try { this.disposeAllFileWatchers(); } catch (_) { }
                if (this._externalFileChangeUnsubscribe) {
                    try { this._externalFileChangeUnsubscribe(); } catch (_) { }
                    this._externalFileChangeUnsubscribe = null;
                }
            };
            window.addEventListener('beforeunload', beforeUnloadHandler, { once: true });
            this._fileWatchCleanupBound = true;
        }
    }

    normalizeWatchKey(filePath: string | null) {
        if (!filePath || typeof filePath !== 'string') {
            return '';
        }
        let normalized = filePath.replace(/\\/g, '/');
        if (this.isWindowsPlatform()) {
            normalized = normalized.toLowerCase();
        }
        return normalized;
    }

    async registerFileWatchForTab(tabData: TabData) {
        try {
            if (!tabData || tabData.viewType === 'pdf') {
                return;
            }
            const filePath = tabData.filePath;
            const tabId = tabData.tabId;
            const isCloudPath = (p: string) => {
                if (window.oicppApp && typeof window.oicppApp?.isCloudFilePath === 'function') {
                    return window.oicppApp?.isCloudFilePath(p);
                }
                return typeof p === 'string' && /^cloud:/i.test(p);
            };
            if (!filePath || !tabId || !window.electronAPI?.watchFile) {
                return;
            }
            if (isCloudPath(filePath)) {
                return;
            }
            const key = this.normalizeWatchKey(filePath);
            if (!key) {
                return;
            }

            let entry = this._watchedFiles.get(key);
            if (!entry) {
                entry = { path: filePath, tabs: new Set<string>(), lastChangeType: null };
                this._watchedFiles.set(key, entry);
                try {
                    const result = (await window.electronAPI?.watchFile(filePath)) as { success?: boolean; error?: string };
                    if (result && result.success === false) {
                        this._watchedFiles.delete(key);
                        logWarn('TabManager: 主进程拒绝监听文件', { filePath, error: result.error });
                        return;
                    }
                } catch (error) {
                    this._watchedFiles.delete(key);
                    logWarn('TabManager: 注册文件监听失败:', error);
                    return;
                }
            }

            entry.path = filePath;
            entry.tabs.add(tabId);
        } catch (error) {
            logWarn('TabManager: 注册文件监听时发生异常:', error);
        }
    }

    async unregisterFileWatchForTab(tabData: TabData) {
        try {
            if (!tabData) {
                return;
            }
            const filePath = tabData.filePath;
            const tabId = tabData.tabId;
            if (!filePath || !tabId) {
                return;
            }
            const key = this.normalizeWatchKey(filePath);
            if (!key) {
                return;
            }
            const entry = this._watchedFiles.get(key);
            if (!entry) {
                return;
            }
            entry.tabs.delete(tabId);
            if (entry.tabs.size === 0) {
                this._watchedFiles.delete(key);
                if (window.electronAPI?.unwatchFile) {
                    try {
                        await window.electronAPI?.unwatchFile(entry.path);
                    } catch (error) {
                        logWarn('TabManager: 取消文件监听失败:', error);
                    }
                }
            }
        } catch (error) {
            logWarn('TabManager: 取消文件监听时发生异常:', error);
        }
    }

    disposeAllFileWatchers() {
        if (!this._watchedFiles || this._watchedFiles.size === 0) {
            return;
        }
        const entries = Array.from(this._watchedFiles.values());
        this._watchedFiles.clear();
        if (window.electronAPI?.unwatchFile) {
            entries.forEach((entry) => {
                const e = entry as { path?: string };
                if (!e?.path) return;
                window.electronAPI?.unwatchFile(e.path).catch(() => { });
            });
        }
    }

    getTabDataByTabId(tabId: string) {
        if (!tabId) {
            return null;
        }
        for (const tabData of this.tabs.values()) {
            if (tabData && tabData.tabId === tabId) {
                return tabData;
            }
        }
        return null;
    }

    handleTabFileWatchRebind(oldPath: string | null, newPath: string | null, tabData: TabData) {
        if (!tabData || tabData.viewType === 'pdf' || tabData.viewType === 'markdown-preview') {
            return;
        }
        try {
            if (oldPath && oldPath !== newPath) {
                const oldKey = this.normalizeWatchKey(oldPath);
                if (oldKey) {
                    const oldEntry = this._watchedFiles.get(oldKey);
                    if (oldEntry) {
                        oldEntry.tabs.delete(tabData.tabId as string);
                        if (oldEntry.tabs.size === 0) {
                            this._watchedFiles.delete(oldKey);
                            if (window.electronAPI?.unwatchFile) {
                                (window.electronAPI.unwatchFile as (path: string) => Promise<void>)(oldEntry.path).catch(() => { });
                            }
                        }
                    }
                }
            }
            if (newPath && oldPath !== newPath) {
                Promise.resolve(this.registerFileWatchForTab(tabData)).catch((error) => {
                    logWarn('TabManager: 重新绑定文件监听失败:', error);
                });
            }
        } catch (error) {
            logWarn('TabManager: 处理文件监听重绑定失败:', error);
        }
    }

    handleExternalFileChange(payload: Record<string, unknown> = {}) {
        try {
            const key = this.normalizeWatchKey(typeof payload.filePath === 'string' ? payload.filePath : null);
            if (!key) {
                return;
            }
            const entry = this._watchedFiles.get(key);
            if (!entry) {
                return;
            }

            const tabIds = Array.from(entry.tabs);
            const affectedTabs: TabData[] = [];
            for (const tabId of tabIds) {
                const tabData = this.getTabDataByTabId(tabId);
                if (tabData) {
                    affectedTabs.push(tabData);
                } else {
                    entry.tabs.delete(tabId);
                }
            }

            if (affectedTabs.length === 0) {
                if (entry.tabs.size === 0) {
                    this._watchedFiles.delete(key);
                    if (window.electronAPI?.unwatchFile) {
                        window.electronAPI?.unwatchFile(entry.path).catch(() => { });
                    }
                }
                return;
            }

            const changeType = typeof payload.changeType === 'string' ? payload.changeType : 'modified';
            const timestamp = typeof payload.timestamp === 'number' ? payload.timestamp : Date.now();
            entry.lastChangeType = changeType;

            affectedTabs.forEach((tabData) => {
                tabData.externalModified = true;
                tabData.externalChangeType = changeType;
                tabData.externalChangeTimestamp = timestamp;
                tabData.externalPromptDismissed = false;
                tabData.pendingExternalPrompt = true;
            });

            this.refreshTabLabels();

            const activeTabData = affectedTabs.find(tab => tab.uniqueKey === this.activeTabKey);
            if (activeTabData) {
                this.maybePromptExternalReload(activeTabData, { force: true });
            }
        } catch (error) {
            logWarn('TabManager: 处理外部文件变更时发生异常:', error);
        }
    }

    triggerFileExplorerRefresh() {
        try {
            const sidebar = window.sidebarManager || null;
            let fileExplorer: unknown = null;
            if (sidebar?.getPanelManager) {
                try {
                    fileExplorer = sidebar.getPanelManager('files') || null;
                } catch (_) { }
            }
            if (!fileExplorer && sidebar?.panels?.files) {
                fileExplorer = sidebar.panels.files;
            }
            if (!fileExplorer && window.app?.fileExplorer) {
                fileExplorer = window.app.fileExplorer;
            }
            if (!fileExplorer && window.fileExplorer) {
                fileExplorer = window.fileExplorer;
            }
            if (fileExplorer && typeof fileExplorer === 'object') {
                const fe = fileExplorer as { refresh?: () => void };
                if (typeof fe.refresh === 'function') {
                    fe.refresh();
                }
            }
        } catch (error) {
            logWarn('TabManager: 刷新文件管理器失败:', error);
        }
    }

    async maybePromptExternalReload(tabData: TabData, options: { force?: boolean } = {}) {
        if (!tabData || tabData.viewType === 'pdf') {
            return;
        }
        if (!tabData.externalModified) {
            return;
        }
        if (tabData.externalPromptInProgress) {
            return;
        }

        const forcePrompt = !!options.force;
        if (!forcePrompt && tabData.externalPromptDismissed) {
            return;
        }

        tabData.pendingExternalPrompt = false;
        tabData.externalPromptInProgress = true;

        const changeType = tabData.externalChangeType || 'modified';
        const fileDisplay = tabData.fileName || tabData.filePath || '当前文件';
        const hasLocalChanges = !!tabData.modified;
        const shouldSuggestClose = changeType === 'deleted' || changeType === 'renamed';
        let message = '';

        if (changeType === 'deleted') {
            message = `文件 “${fileDisplay}” 已在外部被删除或移动。`;
        } else if (changeType === 'renamed') {
            message = `文件 “${fileDisplay}” 在外部可能被重命名或替换。`;
        } else {
            message = `文件 “${fileDisplay}” 已在外部被修改。`;
        }

        if (shouldSuggestClose) {
            message += '\n文件已不再可用，建议关闭该标签页并刷新文件管理器。';
            message += '\n关闭时不会保存当前编辑内容。';
        } else if (hasLocalChanges) {
            message += '\n重新加载将覆盖未保存的修改，是否继续？';
        } else {
            message += '\n是否重新加载以获取最新内容？';
        }

        let shouldReload = false;
        let shouldCloseTab = false;
        try {
            if (window.dialogManager?.showConfirmDialog) {
                const result = await window.dialogManager?.showConfirmDialog('外部修改检测', message);
                if (shouldSuggestClose) {
                    shouldCloseTab = !!result;
                } else {
                    shouldReload = !!result;
                }
            } else {
                if (shouldSuggestClose) {
                    shouldCloseTab = window.confirm(message);
                } else {
                    shouldReload = window.confirm(message);
                }
            }
        } catch (error) {
            logWarn('TabManager: 弹出外部修改对话框失败:', error);
        }

        if (shouldSuggestClose) {
            tabData.pendingExternalPrompt = false;
            tabData.externalPromptInProgress = false;
            if (shouldCloseTab) {
                tabData.externalModified = false;
                tabData.externalPromptDismissed = false;
                const uniqueKey = tabData.uniqueKey || null;
                try {
                    if (uniqueKey && typeof this.closeTabByUniqueKey === 'function') {
                        this.closeTabByUniqueKey(uniqueKey, { skipAutoSave: true });
                    } else if (tabData.fileName) {
                        this.closeTab(tabData.fileName, { skipAutoSave: true });
                    }
                } catch (closeError) {
                    logWarn('TabManager: 外部变更关闭标签页失败:', closeError);
                }
                this.triggerFileExplorerRefresh();
            } else {
                tabData.externalPromptDismissed = true;
                this.refreshTabLabels();
            }
            return;
        }

        if (shouldReload) {
            const success = await this.reloadTabFromDisk(tabData);
            if (!success) {
                tabData.externalModified = true;
                tabData.externalPromptDismissed = false;
            }
        } else {
            tabData.externalPromptDismissed = true;
        }

        tabData.externalPromptInProgress = false;
        this.refreshTabLabels();
    }

    async reloadTabFromDisk(tabData: TabData) {
        if (!tabData || tabData.viewType === 'pdf' || !tabData.filePath) {
            return false;
        }
        try {
            if (!window.electronAPI?.readFileContent) {
                throw new Error('读文件接口不可用');
            }
            const content = await window.electronAPI?.readFileContent(tabData.filePath);
            const editorManager = this.monacoEditorManager || window.monacoEditorManager || window.editorManager;
            let editor: MonacoEditorApi | null = null;
            if (editorManager && 'editors' in editorManager && editorManager.editors instanceof Map && tabData.tabId) {
                editor = editorManager.editors.get(tabData.tabId) as MonacoEditorApi | null;
            }
            if (!editor && editorManager?.currentEditor) {
                const currentPath = editorManager.currentEditor.getFilePath ? editorManager.currentEditor.getFilePath() : editorManager.currentEditor.filePath;
                if (this.normalizeWatchKey(currentPath || null) === this.normalizeWatchKey(tabData.filePath)) {
                    editor = editorManager.currentEditor as unknown as MonacoEditorApi | null;
                }
            }

            if (editor && editor.getModel) {
                const model = editor.getModel() as { setValue: (value: string) => void };
                const viewState = editor.saveViewState ? editor.saveViewState() : null;
                model.setValue(content);
                if (viewState && editor.restoreViewState) {
                    editor.restoreViewState(viewState);
                }
                editor.pushUndoStop?.();
                editor.layout?.();
            }

            tabData.content = content;
            tabData.modified = false;
            tabData.externalModified = false;
            tabData.externalChangeType = null;
            tabData.externalPromptDismissed = false;
            tabData.pendingExternalPrompt = false;
            if (typeof this.markTabAsSavedByUniqueKey === 'function') {
                this.markTabAsSavedByUniqueKey(tabData.uniqueKey);
            }
            this.refreshTabLabels();
            return true;
        } catch (error) {
            logError('重新加载文件失败:', error);
            if (window.dialogManager?.showError) {
                window.dialogManager?.showError(`重新加载文件失败：\n${(error as { message?: string } | null | undefined)?.message || String(error)}`);
            }
            return false;
        }
    }

    setupEventListeners() {
        const tabs = document.querySelectorAll('.tab');
        tabs.forEach(tab => {
            tab.addEventListener('click', (e) => {
                if (!e.target?.classList?.contains('tab-close')) {
                    this.activateTab(tab.dataset?.file as string).catch(logError);
                }
            });
        });

        const closeBtns = document.querySelectorAll('.tab-close');
        closeBtns.forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const tab = e.target?.closest('.tab');
                if (!tab) return;
                this.closeTab(tab.dataset?.file as string);
            });
        });


        document.addEventListener('mouseup', (e) => {
            if (e.button === 1 && e.target?.closest('.tab')) {
                const tab = e.target?.closest('.tab');
                if (!tab) return;
                this.closeTab(tab.dataset?.file as string);
            }
        });

        if (!this._altWheelListenerBound) {
            document.addEventListener('wheel', (e) => {
                this.handleAltWheelTabSwitch(e);
            }, { capture: true, passive: false });
            this._altWheelListenerBound = true;
        }

        document.addEventListener('keydown', (e) => {
            if (e.ctrlKey) {
                switch (e.key) {
                    case 'Tab':
                        e.preventDefault();
                        this.switchToNextTab();
                        break;
                    case 'w':
                        e.preventDefault();
                        try {
                            if (!this.activeTab) break;
                            const active = this.getTabByFileName(this.activeTab);
                            const mgr = window.monacoEditorManager || window.editorManager;
                            const ed = mgr?.currentEditor;
                            const content = ed?.getValue?.();
                            const filePath = ed?.getFilePath ? ed.getFilePath() : (active?.filePath || null);
                            if (content != null) {
                                if (filePath && window.electronAPI?.saveFile) {
                                    window.electronAPI?.saveFile(filePath, content)
                                        .then(() => {
                                            const uniq = (filePath || '').replace(/\\/g, '/');
                                            if (uniq && this.markTabAsSavedByUniqueKey) this.markTabAsSavedByUniqueKey(uniq);
                                            else if (active?.fileName) this.markTabAsSaved(active.fileName);
                                        })
                                        .catch((e) => { logError('关闭前保存失败:', e); });
                                } else if (window.electronAPI?.saveAsFile) {
                                    window.electronAPI?.saveAsFile(content || '')
                                        .then((newPath) => {
                                            if (newPath) {
                                                const uniq = (newPath as string).replace(/\\/g, '/');
                                                if (uniq && this.markTabAsSavedByUniqueKey) this.markTabAsSavedByUniqueKey(uniq);
                                            }
                                        })
                                        .catch((e) => { logError('关闭前另存为失败:', e); });
                                }
                            }
                        } catch (_) { }
                        this.closeActiveTab();
                        break;
                    case '=':
                    case '+':
                        if (this.tryHandlePdfShortcut('zoom-in')) {
                            e.preventDefault();
                        }
                        break;
                    case '-':
                    case '_':
                        if (this.tryHandlePdfShortcut('zoom-out')) {
                            e.preventDefault();
                        }
                        break;
                    case '0':
                        if (this.tryHandlePdfShortcut('zoom-reset')) {
                            e.preventDefault();
                        }
                        break;
                    case 'm':
                        if (this.splitActiveTabToNewGroup()) {
                            e.preventDefault();
                        }
                        break;
                    case 't':
                        e.preventDefault();
                        if (window.oicppApp && typeof window.oicppApp?.openTemplateSettings === 'function') {
                            window.oicppApp?.openTemplateSettings();
                        }
                        break;
                }
            }
        });
    }

    initializeTabs() {
        this.tabs.clear();
        this.tabOrder = [];
        this.groups.forEach((group) => {
            group.tabs = group.tabs || new Map();
            const tabElements = group.tabBar ? Array.from(group.tabBar.querySelectorAll('.tab')) as HTMLElement[] : [];
            tabElements.forEach((tabEl) => {
                const labelEl = tabEl.querySelector('.tab-label');
                const labelText = labelEl?.querySelector?.('.tab-label-text')?.textContent || labelEl?.textContent || '';
                const fileName = tabEl.dataset?.file || labelText.trim() || 'untitled';
                const uniqueKey = tabEl.dataset?.uniqueKey || tabEl.dataset?.filePath || fileName;
                const tabData = {
                    element: tabEl,
                    fileName,
                    modified: tabEl.classList.contains('modified') || false,
                    content: '',
                    active: tabEl.classList.contains('active'),
                    filePath: tabEl.dataset?.filePath || null,
                    tabId: tabEl.dataset?.tabId || null,
                    uniqueKey,
                    groupId: group.id,
                    externalModified: false,
                    externalChangeType: null,
                    externalPromptDismissed: false,
                    externalPromptInProgress: false,
                    pendingExternalPrompt: false,
                    externalChangeTimestamp: null
                };
                this.tabs.set(uniqueKey, tabData);
                group.tabs.set(uniqueKey, tabData);
                this.setTabElementUniqueKey(tabEl, uniqueKey);
                (tabEl.dataset).groupId = group.id;

                if (!(tabEl as HTMLElement).draggable) {
                    (tabEl as HTMLElement).draggable = true;
                }

                this.attachTabEventHandlers(tabEl);
                this.addTabDragListeners(tabEl);
                if (tabData.filePath) {
                    Promise.resolve(this.registerFileWatchForTab(tabData)).catch(() => { });
                }
                if (tabData.active) {
                    this.activeTab = fileName;
                    this.activeTabKey = uniqueKey;
                    group.activeTabKey = uniqueKey;
                    this.activeGroupId = group.id;
                }
            });
            group.tabOrder = Array.from(group.tabs.keys());
        });

        this.updateGlobalTabOrder();
    }

    async activateTab(fileName: string) {
        const uniqueKey = this.findUniqueKeyByFileName(fileName);
        if (uniqueKey) {
            await this.activateTabByUniqueKey(uniqueKey);
            return;
        }
        logError('activateTab: 无法根据文件名找到标签页', fileName);
    }

    isDiscardCloseInProgress() {
        try {
            return !!window.__oicppDiscardClose;
        } catch (_) {
            return false;
        }
    }

    saveCurrentEditorContent() {
        if (this.isDiscardCloseInProgress()) return;
        if (!this.activeTab) return;

        const currentTabKey = this.activeTabKey || this.findUniqueKeyByFileName(this.activeTab);
        const currentTab = currentTabKey ? this.tabs.get(currentTabKey) : this.getTabByFileName(this.activeTab);
        if (!currentTab) return;
        if (currentTab.externalModified) {
            logInfo('文件已被外部修改，跳过切标签前的自动保存:', currentTab.filePath);
            return;
        }

        const content = this.getTabContentForSave(currentTab);
        if (typeof content === 'string') {
            const isCloudPath = (p: string) => {
                if (window.oicppApp && typeof window.oicppApp?.isCloudFilePath === 'function') {
                    return window.oicppApp?.isCloudFilePath(p);
                }
                return typeof p === 'string' && /^cloud:/i.test(p);
            };
            if (currentTab.filePath && window.electronAPI?.saveFile && !isCloudPath(currentTab.filePath)) {
                window.electronAPI?.saveFile(currentTab.filePath, content)
                    .then(() => { logInfo('文件自动保存成功:', currentTab.filePath); })
                    .catch((e) => { logError('自动保存失败:', e); });
            }

            currentTab.content = content;
        }
    }

    getCurrentEditorContent() {
        const activeKey = this.activeTabKey || (this.activeTab ? this.findUniqueKeyByFileName(this.activeTab) : null);
        const tabData = activeKey ? this.tabs.get(activeKey) : (this.activeTab ? this.getTabByFileName(this.activeTab) : null);
        if (!tabData) return null;
        const content = this.getTabContentForSave(tabData);
        return typeof content === 'string' ? content : null;
    }

    getTabContentForSave(tabData: TabData) {
        if (!tabData) return null;
        if (tabData.viewType === 'pdf' || tabData.viewType === 'markdown-preview') {
            return null;
        }
        const editorMgr = this.monacoEditorManager || window.monacoEditorManager || window.editorManager;
        let editor: MonacoEditorApi | null = null;
        if (tabData.tabId && (editorMgr as { editors?: Map<string, MonacoEditorApi> } | null)?.editors?.get) {
            editor = (editorMgr as { editors: Map<string, MonacoEditorApi> }).editors.get(tabData.tabId) || null;
        }
        if (!editor && editorMgr?.currentEditor && tabData.filePath && (editorMgr.currentEditor as { filePath?: string | null }).filePath === tabData.filePath) {
            editor = editorMgr.currentEditor as unknown as MonacoEditorApi | null;
        }
        try {
            const value = editor?.getValue?.();
            if (typeof value === 'string') return value;
        } catch (error) {
            logError('获取编辑器内容失败:', error);
        }
        return typeof tabData.content === 'string' ? tabData.content : null;
    }



    loadFileContentToEditor(fileName: string, tab: TabData) {
        logInfo('加载文件内容到编辑器:', fileName);

        if (tab.isLoading) {
            logInfo('文件正在加载中，跳过重复调用:', fileName);
            return;
        }

        if (this.monacoEditorManager && this.monacoEditorManager.currentEditor) {
            const editor = this.monacoEditorManager.currentEditor;
            if (editor.updateFileName) {
                editor.updateFileName(fileName, tab.modified || false);
            }
        }

        if (tab.filePath && window.electronAPI?.readFileContent) {
            logInfo('从文件系统重新读取文件:', tab.filePath);
            tab.isLoading = true; // 设置加载标志
            window.electronAPI?.readFileContent(tab.filePath).then((content) => {
                tab.isLoading = false; // 清除加载标志
                logInfo('文件内容读取成功，直接设置到当前编辑器');
                this.setEditorContent(content, true); // 标记为已保存
                tab.content = content;
                tab.modified = false; // 从文件系统加载的内容标记为未修改

                if (this.monacoEditorManager && this.monacoEditorManager.currentEditor) {
                    const editor = this.monacoEditorManager.currentEditor;
                    if (editor.updateFileName) {
                        editor.updateFileName(fileName, false);
                    }
                }
            }).catch((error) => {
                tab.isLoading = false;
                logError('读取文件失败:', error);
                logWarn('[TabReadFileErrorSuppressed]', '无法读取文件: ' + (error?.message || error));
                if (tab.content !== undefined) {
                    this.setEditorContent(tab.content || '');
                }
            });
        } else {
            const content = tab.content || this.getDefaultContentForFile(fileName);
            this.setEditorContent(content, !tab.modified); // 根据修改状态决定是否标记为已保存
            logInfo('使用缓存或默认内容');
        }
    }

    setEditorContent(content: string, markAsSaved = false) {
        if (this.monacoEditorManager && this.monacoEditorManager.currentEditor) {
            this.monacoEditorManager.currentEditor.setValue(content, markAsSaved);
            logInfo('编辑器内容已更新，保存状态:', markAsSaved);
        } else {
            logWarn('编辑器管理器或当前编辑器不可用');
        }
    }

    getDefaultContentForFile(fileName: string) {
        const ext = (fileName.split('.').pop() || '').toLowerCase();

        if (ext === 'cpp' || ext === 'cc' || ext === 'cxx') {
            return '';
        } else if (ext === 'c') {
            return '';
        } else if (ext === 'h' || ext === 'hpp') {
            const guard = fileName.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase() + '_';
            return `#ifndef ${guard}
#define ${guard}


#endif // ${guard}`;
        }

        return '// 新文件\n';
    }

    closeTab(fileName: string, options: Record<string, unknown> = {}) {
        logInfo('关闭标签页:', fileName);
        const explicitKey = typeof options.uniqueKeyOverride === 'string' ? options.uniqueKeyOverride : undefined;
        let tabData: TabData | null = null;
        if (typeof explicitKey === 'string' && explicitKey && this.tabs.has(explicitKey)) {
            tabData = this.tabs.get(explicitKey) || null;
        }
        if (!tabData) {
            tabData = this.getTabByFileName(fileName);
        }
        if (!tabData) {
            logError('标签页不存在:', fileName);
            return;
        }

        if (!options.force && !options.skipCloseConfirm && tabData.viewType !== 'pdf' && (tabData.modified || tabData.isTempFile)) {
            const escapeHtml = (text: string) => {
                try {
                    const div = document.createElement('div');
                    div.textContent = String(text ?? '');
                    return div.innerHTML;
                } catch (_) {
                    return String(text ?? '');
                }
            };

            const safeName = tabData.fileName || fileName || '当前文件';
            const message = tabData.isTempFile
                ? `临时文件 “${safeName}” 未保存。\n\n请选择如何处理临时文件。`
                : `标签页 “${safeName}” 有未保存修改。\n\n请选择如何处理这些修改。`;

            const proceedSave = async () => {
                try {
                    const path = tabData.filePath || (explicitKey && typeof explicitKey === 'string' ? explicitKey : null);
                    const content = this.getTabContentForSave(tabData);
                    const isCloudPath = (p: string) => {
                        if (window.oicppApp && typeof window.oicppApp?.isCloudFilePath === 'function') {
                            return window.oicppApp?.isCloudFilePath(p);
                        }
                        return typeof p === 'string' && /^cloud:/i.test(p);
                    };

                    if (tabData.isTempFile) {
                        if (!window.electronAPI?.saveAsFile) {
                            throw new Error('临时文件保存接口不可用');
                        }
                        const savedPath = await window.electronAPI?.saveAsFile(content || '');
                        if (!savedPath) return;
                    } else if (path && typeof content === 'string') {
                        if (isCloudPath(path)) {
                            if (window.oicppApp && typeof window.oicppApp?.saveCloudFileToServer === 'function') {
                                const ok = await window.oicppApp?.saveCloudFileToServer(path, content);
                                if (!ok) throw new Error('云文件保存失败');
                            } else {
                                throw new Error('云文件保存接口不可用');
                            }
                        } else if (window.electronAPI?.saveFile) {
                            const result = await window.electronAPI?.saveFile(path, content) as { success?: boolean; error?: string } | undefined;
                            if (result?.success === false) {
                                throw new Error(result?.error || '写入失败');
                            }
                        } else {
                            throw new Error('文件保存接口不可用');
                        }
                    } else {
                        throw new Error(path ? '无法获取文件内容' : '文件路径不可用');
                    }
                } catch (e) {
                    const errorText = (e as { message?: string } | null | undefined)?.message || String(e);
                    logWarn('关闭前保存失败:', e);
                    const title = window.i18n ? window.i18n.t('message.saveFailed') : '保存失败';
                    const errorMessage = `${title}: ${errorText}`;
                    try {
                        if (window.dialogManager?.showConfirmDialog) {
                            await window.dialogManager?.showConfirmDialog(title, errorMessage);
                        } else if (typeof window.alert === 'function') {
                            window.alert(errorMessage);
                        }
                    } catch (_) { }
                    return;
                }
                this.closeTab(fileName, { ...options, skipCloseConfirm: true, skipAutoSave: true });
            };
            const proceedDiscard = () => this.closeTab(fileName, { ...options, skipCloseConfirm: true, skipAutoSave: true });

            try {
                if (window.dialogManager?.showActionDialog) {
                    window.dialogManager?.showActionDialog(tabData.isTempFile ? '确认丢弃临时文件' : '确认关闭标签页', message, [
                        { id: 'save', label: '保存', className: 'dialog-btn-confirm' },
                        { id: 'discard', label: '丢弃', className: 'dialog-btn-cancel' },
                        { id: 'cancel', label: '取消' }
                    ])
                        .then((result) => {
                            if (result === 'save') {
                                proceedSave();
                                return;
                            }
                            else if (result === 'discard') proceedDiscard();
                        })
                        .catch((e) => logWarn('关闭标签页确认弹窗失败:', e));
                } else if (window.dialogManager?.showConfirmDialog) {
                    window.dialogManager?.showConfirmDialog('确认关闭标签页', message)
                        .then((result) => {
                            if (result) proceedSave();
                        })
                        .catch((e) => logWarn('关闭标签页确认弹窗失败:', e));
                } else {
                    const result = window.confirm(`文件 “${tabData.fileName || fileName}” 有未保存修改。\n关闭将自动保存这些修改并关闭标签页，是否继续？`);
                    if (result) proceedSave();
                }
            } catch (e) {
                logWarn('关闭标签页确认异常:', e);
            }
            return;
        }

        Promise.resolve(this.unregisterFileWatchForTab(tabData)).catch((error) => {
            try { logWarn('TabManager: 移除文件监听失败:', error); } catch (_) { }
        });

        const groupId = tabData.groupId;
        const uniqueKey = explicitKey
            || tabData.uniqueKey
            || this.findUniqueKeyByFileName(fileName)
            || null;
        let fallbackKey: string | null = null;
        let relatedGroup: GroupData | null = null;
        let shouldTriggerFallback = false;
        if (groupId && uniqueKey) {
            relatedGroup = this.groups.get(groupId) || null;
            fallbackKey = this.getFallbackTabKeyWithinGroup(groupId, uniqueKey);
            if (relatedGroup && relatedGroup.activeTabKey === uniqueKey) {
                relatedGroup.activeTabKey = null;
                shouldTriggerFallback = true;
            } else if (tabData.element?.classList.contains('active')) {
                shouldTriggerFallback = true;
            }
        }

        if (!options.skipAutoSave && !this.isDiscardCloseInProgress() && !tabData.isTempFile && tabData.viewType !== 'pdf') {
            try {
                const path = tabData.filePath || (uniqueKey && uniqueKey.includes('/') ? uniqueKey : null);
                const content = this.getTabContentForSave(tabData);
                const isCloudPath = (p: string) => {
                    if (window.oicppApp && typeof window.oicppApp?.isCloudFilePath === 'function') {
                        return window.oicppApp?.isCloudFilePath(p);
                    }
                    return typeof p === 'string' && /^cloud:/i.test(p);
                };
                if (path && typeof content === 'string' && window.electronAPI?.saveFile && !isCloudPath(path)) {
                        window.electronAPI?.saveFile(path, content)
                            .then(() => {
                                if (this.markTabAsSavedByUniqueKey) {
                                    this.markTabAsSavedByUniqueKey(path.replace(/\\/g, '/'));
                                } else if (fileName) {
                                    this.markTabAsSaved(fileName);
                                }
                            })
                            .catch(e => logWarn('关闭前自动保存失败:', e));
                }
            } catch (e) { logWarn('关闭前自动保存异常:', e); }
        }

        let tabId = tabData.tabId;
        if (!tabId && uniqueKey) {
            try {
                if (this.monacoEditorManager && this.monacoEditorManager.generateTabId) {
                    const fname = tabData.fileName || fileName || uniqueKey.split('/').pop();
                    tabId = this.monacoEditorManager.generateTabId(fname || '', uniqueKey);
                } else {
                    tabId = uniqueKey.replace(/[\\/:]/g, '_');
                }
            } catch (_) {
                tabId = uniqueKey.replace(/[\\/:]/g, '_');
            }
        }

        if (tabData.viewType === 'pdf') {
            if (tabData.viewerContainer && tabData.viewerContainer.parentNode) {
                tabData.viewerContainer.parentNode.removeChild(tabData.viewerContainer);
            }
            tabData.viewerContainer = null;
        } else if (tabData.viewType === 'markdown-preview') {
            if (tabData.previewContainer && tabData.previewContainer.parentNode) {
                tabData.previewContainer.parentNode.removeChild(tabData.previewContainer);
            }
            (tabData.disposePreviewSync as (() => void) | undefined)?.();
            tabData.previewContainer = null;
        } else if (tabData.viewType === 'browser') {
            // 清理浏览器标签页
            const browserManager = window.browserManager as { destroyBrowserTab?: (key: string) => void } | undefined;
            if (window.browserManager && typeof window.browserManager.destroyBrowserTab === 'function') {
                (window.browserManager as { destroyBrowserTab: (key: string) => void }).destroyBrowserTab(uniqueKey as string);
            }
        } else if (tabId && window.monacoEditorManager) {
            window.monacoEditorManager?.cleanupEditor(tabId);
        }

        if (tabData.isTempFile && tabData.filePath && window.electronAPI?.deleteTempFile) {
            window.electronAPI?.deleteTempFile(tabData.filePath).catch((err) => logWarn('删除临时文件失败:', err));
        }

        if (tabData.element && tabData.element.parentNode) {
            tabData.element.parentNode.removeChild(tabData.element);
        }

        if (uniqueKey) {
            this.tabs.delete(uniqueKey);
        }

        if (groupId && uniqueKey) {
            relatedGroup?.tabs?.delete(uniqueKey);
            this.syncGroupTabs(groupId);
            this.ensureGroupHasActiveTab(groupId, {
                preferredUniqueKey: fallbackKey,
                triggerEditor: shouldTriggerFallback
            });
            this.handleGroupBecameEmpty(groupId);
        }

        if (this.activeTab === fileName) {
            this.activeTab = null;

            const remainingTabs = Array.from(this.tabs.keys());
            if (remainingTabs.length > 0) {
                const nextUniqueKey = remainingTabs[0];
                const firstTabData = this.tabs.get(nextUniqueKey);
                if (firstTabData) {
                    this.activateTabByUniqueKey(nextUniqueKey).catch(logError);
                }
            } else {
                this.showEmptyState();
            }
        }

        this.refreshTabLabels();
    }

    closeActiveTab() {
        if (this.activeTab) {
            this.closeTab(this.activeTab);
        }
    }

    createNewTab() {
        this.createNewCppFile();
    }

    generateNewFileName() {
        let counter = 1;
        let fileName = `untitled-${counter}.cpp`;

        while (this.tabs.has(fileName)) {
            counter++;
            fileName = `untitled-${counter}.cpp`;
        }

        return fileName;
    }

    isPdfFile(fileName: string = '') {
        if (!fileName || typeof fileName !== 'string') {
            return false;
        }
        const parts = fileName.split('.');
        if (parts.length < 2) {
            return false;
        }
        return (parts.pop() || '').toLowerCase() === 'pdf';
    }

    isLikelyFileObject(candidate: unknown) {
        if (!candidate || typeof candidate !== 'object') {
            return false;
        }

        if (typeof File !== 'undefined' && candidate instanceof File) {
            return true;
        }

        const fileLike = candidate as {
            arrayBuffer?: () => unknown;
            text?: () => unknown;
            stream?: () => unknown;
            name?: unknown;
            size?: unknown;
            path?: unknown;
            type?: unknown;
        };
        const hasArrayBuffer = typeof fileLike.arrayBuffer === 'function';
        const hasText = typeof fileLike.text === 'function';
        const hasStream = typeof fileLike.stream === 'function';
        const hasName = typeof fileLike.name === 'string';
        const hasSize = typeof fileLike.size === 'number';
        const hasPath = typeof fileLike.path === 'string';
        const hasType = typeof fileLike.type === 'string';

        if (hasName && (hasArrayBuffer || hasText || hasStream)) {
            return true;
        }

        if (hasName && hasSize && hasType) {
            return true;
        }

        if (hasPath && hasName) {
            return true;
        }

        return false;
    }

    base64ToUint8Array(base64: string) {
        if (!base64 || typeof base64 !== 'string') {
            return null;
        }
        try {
            const binaryString = atob(base64);
            const len = binaryString.length;
            const bytes = new Uint8Array(len);
            for (let i = 0; i < len; i += 1) {
                bytes[i] = binaryString.charCodeAt(i);
            }
            return bytes;
        } catch (error) {
            logWarn('解析 Base64 数据失败', error);
            return null;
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

    getWorkspaceRootPath() {
        try {
            return (window.sidebarManager?.panels?.files as { workspacePath?: string } | undefined)?.workspacePath || '';
        } catch (_) {
            return '';
        }
    }

    normalizePathSlashes(pathCandidate: string | null) {
        if (!pathCandidate || typeof pathCandidate !== 'string') {
            return '';
        }
        return pathCandidate.replace(/\\/g, '/');
    }

    isPathInsideWorkspace(filePath: string, workspacePath: string) {
        if (!filePath || !workspacePath) {
            return false;
        }
        const normalizedFile = this.normalizePathSlashes(filePath);
        let normalizedWorkspace = this.normalizePathSlashes(workspacePath);
        normalizedWorkspace = normalizedWorkspace.replace(/\/+$/g, '');
        if (!normalizedWorkspace) {
            return false;
        }
        if (this.isWindowsPlatform()) {
            const fileLower = normalizedFile.toLowerCase();
            const workspaceLower = normalizedWorkspace.toLowerCase();
            return fileLower === workspaceLower || fileLower.startsWith(`${workspaceLower}/`);
        }
        return normalizedFile === normalizedWorkspace || normalizedFile.startsWith(`${normalizedWorkspace}/`);
    }

    computeDisplayDirectory(filePath: string, workspacePath: string) {
        try {
            const normalizedFile = this.normalizePathSlashes(filePath);
            const workspaceNormalized = workspacePath ? this.normalizePathSlashes(workspacePath).replace(/\/+$/g, '') : '';
            const lastSlashIndex = normalizedFile.lastIndexOf('/');
            const directoryPart = lastSlashIndex >= 0 ? normalizedFile.slice(0, lastSlashIndex) : '';

            if (!directoryPart) {
                return '';
            }

            if (workspaceNormalized && this.isPathInsideWorkspace(normalizedFile, workspaceNormalized)) {
                let relative = normalizedFile.slice(workspaceNormalized.length);
                if (relative.startsWith('/')) {
                    relative = relative.slice(1);
                }
                const relativeDirEnd = relative.lastIndexOf('/');
                let relativeDir = relativeDirEnd >= 0 ? relative.slice(0, relativeDirEnd) : '';
                if (!relativeDir) {
                    const workspaceName = workspaceNormalized.split('/').pop();
                    return workspaceName || '.';
                }
                return relativeDir;
            }

            return directoryPart;
        } catch (err) {
            logWarn('计算标签路径失败:', err);
            return '';
        }
    }

    refreshTabLabels() {
        try {
            if (!this.tabs || this.tabs.size === 0) {
                return;
            }

            const workspacePath = this.getWorkspaceRootPath() as string;
            const normalizedWorkspace = workspacePath ? this.normalizePathSlashes(workspacePath).replace(/\/+$/g, '') : '';
            const groupedByName = new Map<string, TabData[]>();

            for (const [, tabData] of this.tabs.entries()) {
                if (!tabData || !tabData.element) {
                    continue;
                }
                const baseName = tabData.fileName || 'untitled';
                if (!groupedByName.has(baseName)) {
                    groupedByName.set(baseName, []);
                }
                groupedByName.get(baseName)?.push(tabData);
            }

            for (const tabsWithSameName of groupedByName.values()) {
                const hasDuplicates = tabsWithSameName.length > 1;
                tabsWithSameName.forEach((tabData) => {
                    const labelElement = tabData.element?.querySelector?.('.tab-label');
                    if (!labelElement) {
                        return;
                    }

                    const filePath = tabData.filePath || (tabData.uniqueKey && tabData.uniqueKey.includes('/') ? tabData.uniqueKey : null);
                    const normalizedFile = filePath ? this.normalizePathSlashes(filePath) : '';
                    const outsideWorkspace = normalizedFile && (!normalizedWorkspace || !this.isPathInsideWorkspace(normalizedFile, normalizedWorkspace));
                    const shouldAppendPath = normalizedFile && (hasDuplicates || outsideWorkspace);

                    let baseLabel = tabData.fileName || 'untitled';
                    if (shouldAppendPath) {
                        const dirText = this.computeDisplayDirectory(normalizedFile, normalizedWorkspace);
                        if (dirText) {
                            baseLabel = `${tabData.fileName} — ${dirText}`;
                        }
                    }

                    const prefixSvgs = [] as unknown[];
                    if (tabData.modified && window.uiIcons && typeof window.uiIcons.svg === 'function') {
                        prefixSvgs.push(window.uiIcons.svg('dot'));
                    }
                    if (tabData.externalModified && window.uiIcons && typeof window.uiIcons.svg === 'function') {
                        prefixSvgs.push(window.uiIcons.svg(tabData.externalChangeType === 'deleted' ? 'warning' : 'refresh'));
                    }

                    const textSpan = document.createElement('span');
                    textSpan.className = 'tab-label-text';
                    textSpan.textContent = baseLabel;

                    if (prefixSvgs.length) {
                        const prefixSpan = document.createElement('span');
                        prefixSpan.className = 'tab-label-prefixes';
                        prefixSpan.innerHTML = prefixSvgs.join('');
                        labelElement.replaceChildren(prefixSpan, textSpan);
                    } else {
                        labelElement.replaceChildren(textSpan);
                    }
                });
            }
        } catch (err) {
            logWarn('刷新标签标题失败:', err);
        }
    }

    normalizeDroppedPath(candidate: string | null) {
        if (!candidate) {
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
                logWarn('解析 file:// 路径失败，使用原值', error);
            }
        }

        normalized = normalized.replace(/\u0000/g, '');
        return normalized;
    }

    buildFileObjectFromDescriptor(descriptor: { base64?: string; name?: string; type?: string; lastModified?: number; path?: string; file?: File; fileObject?: File }, fallbackName = 'untitled') {
        if (!descriptor || typeof descriptor.base64 !== 'string' || !descriptor.base64.trim()) {
            return null;
        }
        const bytes = this.base64ToUint8Array(descriptor.base64.trim());
        if (!bytes) {
            return null;
        }
        const fileName = fallbackName || descriptor.name || 'untitled';
        const fileType = typeof descriptor.type === 'string' && descriptor.type
            ? descriptor.type
            : 'application/pdf';
        const lastModified = typeof descriptor.lastModified === 'number' && Number.isFinite(descriptor.lastModified)
            ? descriptor.lastModified
            : Date.now();
        try {
            if (typeof File === 'function') {
                return new File([bytes], fileName, { type: fileType, lastModified });
            }
        } catch (error) {
            logWarn('使用 File 构建文件对象失败，尝试退回 Blob', error);
        }
        try {
            const blob = new Blob([bytes], { type: fileType });
            return Object.assign(blob, {
                name: fileName,
                lastModified,
                size: bytes.length
            });
        } catch (error) {
            logWarn('构建 Blob 文件对象失败', error);
            return null;
        }
    }

    buildFileUrl(filePath: string) {
        if (!filePath || typeof filePath !== 'string') {
            return '';
        }
        let normalized = filePath.replace(/\\/g, '/');
        if (!normalized.startsWith('/')) {
            normalized = `/${normalized}`;
        }
        const url = `file://${normalized}`;
        try {
            return encodeURI(url);
        } catch (err) {
            logWarn('构建文件URL失败，使用未编码路径:', err);
            return url;
        }
    }

    generatePdfTabId(uniqueKey: string) {
        try {
            if (!uniqueKey) {
                return `pdf-${Date.now().toString(36)}`;
            }
            const normalized = uniqueKey.replace(/\\/g, '/');
            let hash = 0;
            for (let i = 0; i < normalized.length; i += 1) {
                hash = ((hash << 5) - hash) + normalized.charCodeAt(i);
                hash |= 0;
            }
            return `pdf-${Math.abs(hash).toString(36)}`;
        } catch (err) {
            logWarn('生成PDF标签ID失败，使用时间戳兜底:', err);
            return `pdf-${Date.now().toString(36)}`;
        }
    }

    createPdfViewerContainer({ groupId, tabId, filePath, fileName, inline = false }: { groupId: string; tabId: string; filePath?: string | null | undefined; fileName: string; inline?: boolean }) {
        const group = this.groups.get(groupId);
        const editorArea = group?.editorArea;
        if (!editorArea) {
            logError('创建PDF查看器失败：未找到目标编辑区域', groupId);
            return null;
        }

        const container = document.createElement('div');
        container.className = 'pdf-viewer-container';
        (container.dataset).tabId = tabId;
        (container.dataset).groupId = groupId;
        (container.dataset).filePath = filePath || '';
        container.style.display = 'none';
        if (!container.style.position) {
            container.style.position = 'relative';
        }

        const loader = document.createElement('div');
        loader.className = 'pdf-viewer-loading';
        loader.innerHTML = '<div class="spinner"></div><div>PDF 加载中…</div>';

        const iframe = document.createElement('iframe');
        iframe.className = 'pdf-viewer-frame';
        (iframe.dataset).tabId = tabId;
        iframe.setAttribute('loading', 'lazy');
        iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts allow-popups allow-downloads');
        iframe.title = fileName ? `${fileName} (PDF 查看器)` : 'PDF 查看器';

        const viewerSrc = this.buildPdfViewerSrc({ filePath: filePath || undefined, tabId, inline });
        if (viewerSrc) {
            iframe.src = viewerSrc;
        } else {
            loader.innerHTML = '<div class="spinner"></div><div>无法定位 PDF 文件</div>';
        }

        iframe.addEventListener('load', () => {
            loader.style.display = 'none';
            this.handlePdfViewerLoaded(tabId);
        });

        container.appendChild(loader);
        container.appendChild(iframe);
        this.attachPdfDropHandlers(container, groupId);
        editorArea.appendChild(container);
        return container;
    }

    buildPdfViewerSrc({ filePath, tabId, zoom, inline = false }: { filePath?: string | undefined; tabId?: string | undefined; zoom?: number | undefined; inline?: boolean } = {}) {
        if (!filePath && !inline) {
            return '';
        }
        try {
            const baseUrl = window.location?.href || document.baseURI;
            const viewerUrl = new URL('./pdf-viewer.html', baseUrl);
            if (inline) {
                viewerUrl.searchParams.set('file', 'inline');
            } else {
                const fileUrl = this.buildFileUrl(filePath || '');
                viewerUrl.searchParams.set('file', fileUrl);
            }
            if (tabId) {
                viewerUrl.searchParams.set('tabId', tabId);
            }
            viewerUrl.searchParams.set('zoom', String(zoom || 'page-width'));
            viewerUrl.searchParams.set('disableFullscreen', 'true');
            const theme = this.getCurrentTheme();
            if (theme) {
                viewerUrl.searchParams.set('theme', theme);
            }
            return viewerUrl.href;
        } catch (err) {
            logWarn('构建 PDF 查看地址失败:', err);
            return '';
        }
    }

    attachPdfDropHandlers(viewerContainer: HTMLElement, groupId: string) {
        if (!viewerContainer || viewerContainer._pdfDnDBound) {
            return;
        }

        if (!viewerContainer.style.position || viewerContainer.style.position === 'static') {
            viewerContainer.style.position = 'relative';
        }

        const existingOverlay = viewerContainer.querySelector('.pdf-drop-overlay');
        let overlay: Element;
        if (existingOverlay) {
            overlay = existingOverlay;
        } else {
            overlay = document.createElement('div') as Element;
            overlay.className = 'pdf-drop-overlay';
            const message = document.createElement('div');
            message.className = 'pdf-drop-message';
            message.textContent = '拖拽文件到此处打开';
            overlay.appendChild(message);
            viewerContainer.appendChild(overlay);
        }

        let hoverCounter = 0;

        const isTabDrag = (event: DragEvent) => {
            try {
                const types = Array.isArray(event?.dataTransfer?.types)
                    ? event.dataTransfer.types
                    : Array.from(event?.dataTransfer?.types || []);
                return types.includes('application/oicpp-tab');
            } catch (_) {
                return false;
            }
        };

        const showOverlay = (event: DragEvent) => {
            if (isTabDrag(event)) {
                return;
            }
            hoverCounter += 1;
            if (event?.dataTransfer) {
                event.dataTransfer.dropEffect = 'copy';
            }
            overlay.classList.add('visible');
        };

        const hideOverlay = () => {
            hoverCounter = 0;
            overlay.classList.remove('visible');
        };

        const decrementHover = (event: DragEvent) => {
            if (event && event.relatedTarget && viewerContainer.contains(event.relatedTarget as Node)) {
                return;
            }
            hoverCounter = Math.max(hoverCounter - 1, 0);
            if (hoverCounter === 0) {
                overlay.classList.remove('visible');
            }
        };

        viewerContainer.addEventListener('dragenter', (event) => {
            event.preventDefault();
            event.stopPropagation();
            showOverlay(event);
        });

        viewerContainer.addEventListener('dragover', (event) => {
            if (isTabDrag(event)) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            if (event.dataTransfer) {
                event.dataTransfer.dropEffect = 'copy';
            }
            overlay.classList.add('visible');
        });

        viewerContainer.addEventListener('dragleave', (event) => {
            event.stopPropagation();
            decrementHover(event);
        });

        viewerContainer.addEventListener('drop', async (event) => {
            if (isTabDrag(event)) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            hideOverlay();
            try {
                await this.processExternalDrop(event.dataTransfer, groupId);
            } catch (error) {
                logWarn('PDF 容器 drop 处理失败:', error);
            }
        });

        overlay.addEventListener('dragover', (event) => {
            event.preventDefault();
            event.stopPropagation();
            const ev = event as DragEvent;
            if (ev.dataTransfer) {
                ev.dataTransfer.dropEffect = 'copy';
            }
        });

        overlay.addEventListener('dragleave', (event) => {
            event.stopPropagation();
            const ev = event as DragEvent;
            if (ev.relatedTarget && overlay.contains(ev.relatedTarget as Node)) {
                return;
            }
            decrementHover(ev);
        });

        overlay.addEventListener('drop', async (event) => {
            event.preventDefault();
            event.stopPropagation();
            hideOverlay();
            try {
                await this.processExternalDrop((event as DragEvent).dataTransfer, groupId);
            } catch (error) {
                logWarn('PDF 覆盖层 drop 处理失败:', error);
            }
        });

        const frame = viewerContainer.querySelector('.pdf-viewer-frame') as HTMLIFrameElement | null;
        if (frame) {
            frame.addEventListener('dragenter', (event) => {
                event.preventDefault();
                event.stopPropagation();
                showOverlay(event);
            });
            frame.addEventListener('dragover', (event) => {
                if (isTabDrag(event)) {
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                if (event.dataTransfer) {
                    event.dataTransfer.dropEffect = 'copy';
                }
                overlay.classList.add('visible');
            });
            frame.addEventListener('dragleave', (event) => {
                event.stopPropagation();
                decrementHover(event);
            });
            frame.addEventListener('drop', async (event) => {
                if (isTabDrag(event)) {
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                hideOverlay();
                try {
                    await this.processExternalDrop(event.dataTransfer, groupId);
                } catch (error) {
                    logWarn('PDF 框架 drop 处理失败:', error);
                }
            });
        }

        viewerContainer._pdfDnDBound = true;
    }

    getCurrentTheme() {
        try {
            const body = document.body;
            if (!body) {
                return null;
            }
            const dataTheme = body.getAttribute('data-theme') || body.dataset?.theme;
            if (dataTheme) {
                return dataTheme;
            }
            if (body.classList.contains('theme-light') || body.classList.contains('light-theme')) {
                return 'light';
            }
            if (body.classList.contains('theme-dark') || body.classList.contains('dark-theme')) {
                return 'dark';
            }
        } catch (err) {
            logWarn('检测主题失败:', err);
        }
        return null;
    }

    handlePdfViewerLoaded(tabId: string) {
        if (!tabId) {
            return;
        }
        let targetTab: TabData | null = null;
        for (const tabData of this.tabs.values()) {
            if (tabData.tabId === tabId) {
                targetTab = tabData;
                break;
            }
        }
        if (!targetTab || targetTab.viewType !== 'pdf') {
            return;
        }
        targetTab.pdfViewerReady = true;
        const frame = targetTab.viewerFrame || targetTab.viewerContainer?.querySelector('.pdf-viewer-frame') as HTMLIFrameElement | null;
        if (frame) {
            try {
                frame.focus();
                frame.contentWindow?.focus();
            } catch (err) {
                logWarn('激活 PDF 查看器焦点失败:', err);
            }
            targetTab.viewerFrame = frame;
        }
        if (this.activeTabKey === targetTab.uniqueKey) {
            this.focusPdfViewer(targetTab);
        }
    }

    focusPdfViewer(tabData: TabData) {
        if (!tabData || tabData.viewType !== 'pdf') {
            return;
        }
        const frame = tabData.viewerFrame || tabData.viewerContainer?.querySelector('.pdf-viewer-frame') as HTMLIFrameElement | null;
        if (frame) {
            try {
                frame.focus();
                frame.contentWindow?.focus();
            } catch (err) {
                logWarn('设置 PDF 查看器焦点失败:', err);
            }
            tabData.viewerFrame = frame;
        }
    }

    tryHandlePdfShortcut(action: string) {
        if (!action) {
            return false;
        }
        const activeKey = this.activeTabKey;
        if (!activeKey) {
            return false;
        }
        const tabData = this.tabs.get(activeKey);
        if (!tabData || tabData.viewType !== 'pdf') {
            return false;
        }
        const frame = tabData.viewerFrame || tabData.viewerContainer?.querySelector('.pdf-viewer-frame') as HTMLIFrameElement | null;
        if (!frame) {
            return false;
        }
        try {
            const viewerWindow = frame.contentWindow;
            if (!viewerWindow) {
                return false;
            }
            const app = viewerWindow.PDFViewerApplication as {
                eventBus: { dispatch: (name: string, params?: unknown) => void };
            };
            if (!app) {
                return false;
            }
            switch (action) {
                case 'zoom-in':
                    app.eventBus.dispatch('zoomIn', { source: 'oicpp-tabs' });
                    return true;
                case 'zoom-out':
                    app.eventBus.dispatch('zoomOut', { source: 'oicpp-tabs' });
                    return true;
                case 'zoom-reset':
                    app.eventBus.dispatch('zoomReset', { source: 'oicpp-tabs' });
                    return true;
                default:
                    return false;
            }
        } catch (err) {
            logWarn('转发 PDF 快捷键失败:', err);
            return false;
        }
    }

    async handlePdfViewerMessage(event: MessageEvent) {
        if (!event || !event.data) {
            return;
        }
        const { source, tabId, type, detail } = event.data;
        if (source !== 'oicpp-pdf-viewer' || !tabId) {
            return;
        }
        let targetTab: TabData | null = null;
        for (const tabData of this.tabs.values()) {
            if (tabData.viewType === 'pdf' && tabData.tabId === tabId) {
                targetTab = tabData;
                break;
            }
        }
        if (!targetTab) {
            return;
        }
        try {
            switch (type) {
                case 'ready': {
                    targetTab.pdfViewerReady = true;
                    targetTab.pdfViewerError = null;
                    if (detail && typeof detail.scale === 'number' && Number.isFinite(detail.scale)) {
                        targetTab.pdfViewerScale = detail.scale;
                    }
                    const loader = targetTab.viewerContainer?.querySelector('.pdf-viewer-loading');
                    if (loader?.style) {
                        loader.style.display = 'none';
                    }
                    const errorBox = targetTab.viewerContainer?.querySelector('.pdf-viewer-error');
                    if (errorBox?.style) {
                        errorBox.style.display = 'none';
                        errorBox.innerHTML = '';
                    }
                    if (this.activeTabKey === targetTab.uniqueKey) {
                        this.focusPdfViewer(targetTab);
                    }
                    break;
                }
                case 'zoom-changed': {
                    if (detail && typeof detail.scale === 'number' && Number.isFinite(detail.scale)) {
                        targetTab.pdfViewerScale = detail.scale;
                    }
                    break;
                }
                case 'error': {
                    const message = detail?.message || '未知错误';
                    targetTab.pdfViewerError = message;
                    const loader = targetTab.viewerContainer?.querySelector('.pdf-viewer-loading');
                    if (loader?.style) {
                        loader.style.display = 'none';
                    }
                    const existingError = targetTab.viewerContainer?.querySelector('.pdf-viewer-error');
                    if (existingError && existingError.parentNode) {
                        existingError.parentNode.removeChild(existingError);
                    }
                    logError('PDF 查看器错误:', message);
                    break;
                }
                case 'external-drop': {
                    const files = Array.isArray(detail?.files) ? detail.files : [];
                    if (files.length > 0) {
                        const groupId = targetTab.groupId || this.activeGroupId || 'group-1';
                        const entries = files.map((descriptor: { name?: string; path?: string; file?: File; fileObject?: File; base64?: string }) => {
                            if (!descriptor) {
                                return null;
                            }
                            const fileName = descriptor.name
                                || (typeof descriptor.path === 'string' && descriptor.path.split(/[\\\/]/).pop())
                                || 'untitled';
                            const candidate = descriptor.file ?? descriptor.fileObject ?? descriptor;
                            let fileObject = this.isLikelyFileObject(candidate) ? candidate : null;
                            if (!fileObject) {
                                fileObject = this.buildFileObjectFromDescriptor(descriptor, fileName);
                            }
                            const fo = fileObject as { path?: string } | null;
                            const derivedPath = typeof descriptor.path === 'string'
                                ? descriptor.path
                                : (fo && typeof fo.path === 'string' ? fo.path : null);
                            const base64 = typeof descriptor.base64 === 'string' && descriptor.base64.trim()
                                ? descriptor.base64.trim()
                                : null;
                            const finalName = fileName || fileObject?.name || (derivedPath && derivedPath.split(/[\\\/]/).pop()) || 'untitled';
                            return {
                                fileName: finalName,
                                filePath: derivedPath,
                                fileObject,
                                base64
                            };
                        }).filter(Boolean);
                        if (entries.length > 0) {
                            await this.openDropEntries(entries, groupId);
                        }
                    }
                    break;
                }
                case 'request-file': {
                    this.respondToPdfFileRequest(targetTab, detail, tabId).catch(logError);
                    break;
                }
                default:
                    break;
            }
        } catch (err) {
            logWarn('处理 PDF 查看器消息失败', err);
        }
    }

    async respondToPdfFileRequest(tabData: TabData, detail: Record<string, unknown> | null, tabId: string) {
        if (!tabData || !tabData.viewerContainer) {
            return;
        }
        const requestId = detail?.requestId;
        if (!requestId) {
            return;
        }

        const frame = tabData.viewerFrame || tabData.viewerContainer.querySelector('.pdf-viewer-frame') as HTMLIFrameElement | null;
        const targetWindow = frame?.contentWindow;
        if (!targetWindow) {
            return;
        }

        const postResponse = (payload: Record<string, unknown>) => {
            try {
                targetWindow.postMessage({
                    source: 'oicpp-tabs',
                    tabId,
                    type: 'file-data',
                    requestId,
                    ...payload
                }, '*');
            } catch (error) {
                logWarn('向 PDF 查看器发送文件响应失败:', error);
            }
        };

        const filePath: string | null = tabData.filePath || (typeof detail?.filePath === 'string' ? detail?.filePath : null);
        if (!filePath) {
            if (tabData.pdfBase64) {
                postResponse({ base64: tabData.pdfBase64, filePath: null });
            } else {
                postResponse({ error: '无法确定 PDF 文件路径' });
            }
            return;
        }

        if (!window.electronAPI?.readFileBuffer) {
            postResponse({ error: '当前环境不支持读取二进制文件' });
            return;
        }

        try {
            const base64 = await window.electronAPI?.readFileBuffer(filePath);
            if (!base64) {
                postResponse({ error: '读取 PDF 文件失败：无数据' });
                return;
            }
            postResponse({ base64, filePath });
        } catch (error) {
            logError('读取 PDF 文件失败:', error);
            postResponse({ error: (error as { message?: string } | null | undefined)?.message || String(error) });
        }
    }

    hideGroupViewContainers(groupId: string) {
        const group = this.groups.get(groupId);
        const editorArea = group?.editorArea;
        if (!editorArea) {
            return;
        }
        const panes = editorArea.querySelectorAll('.monaco-editor-container, .pdf-viewer-container, .markdown-preview-container, .browser-container');
        panes.forEach((pane) => {
            if ((pane as HTMLElement).classList.contains('monaco-editor-container') && this.monacoEditorManager) {
                (this.monacoEditorManager as unknown as { setEditorContainerVisible: (c: HTMLElement, v: boolean) => void }).setEditorContainerVisible(pane as HTMLElement, false);
            } else {
                (pane as HTMLElement).style.display = 'none';
            }
            (pane as HTMLElement).classList.remove('active');
        });
        // 隐藏该分组的全部浏览器容器
        if (window.browserManager && typeof window.browserManager.hideGroupBrowserContainers === 'function') {
            window.browserManager.hideGroupBrowserContainers(groupId);
        }
    }

    async openPdfTab({ fileName, filePath, uniqueKey, targetGroupId, targetGroup, isTempFile = false, pdfBase64 = null }: { fileName: string; filePath?: string | null; uniqueKey: string; targetGroupId: string; targetGroup: GroupData; isTempFile?: boolean; pdfBase64?: string | null }) {
        if (!filePath && !pdfBase64) {
            logError('打开PDF失败：缺少文件路径或数据');
            this._openingKeys.delete(uniqueKey);
            return;
        }

        const tabId = this.generatePdfTabId(uniqueKey);
        const tabElement = this.createTabElement(fileName, tabId);

        (tabElement.dataset).groupId = targetGroupId;
        (tabElement.dataset).viewType = 'pdf';
        tabElement.classList.add('tab-type-pdf');
        this.addTabDragListeners(tabElement);

        const viewerContainer = this.createPdfViewerContainer({
            groupId: targetGroupId,
            tabId,
            filePath,
            fileName,
            inline: !!pdfBase64
        });
        if (!viewerContainer) {
            logError('创建 PDF 查看器容器失败');
            this._openingKeys.delete(uniqueKey);
            return;
        }

        const viewerFrame = viewerContainer.querySelector('.pdf-viewer-frame') as HTMLIFrameElement | null;

        const tabData: TabData = {
            element: tabElement,
            fileName,
            modified: false,
            content: null,
            active: true,
            filePath: filePath || null,
            tabId,
            uniqueKey,
            groupId: targetGroupId,
            viewType: 'pdf',
            isTempFile,
            pdfBase64,
            viewerContainer: null,
            viewerFrame: null
        };

        this.tabs.set(uniqueKey, tabData);
        targetGroup.tabs.set(uniqueKey, tabData);
        if (targetGroup.tabBar) {
            this.bindTabBarEvents(targetGroup.tabBar);
            targetGroup.tabBar.appendChild(tabElement);
        }
        targetGroup.activeTabKey = uniqueKey;

        this.activeTab = fileName;
        this.activeTabKey = uniqueKey;
        this.activeGroupId = targetGroupId;

        this.setTabElementUniqueKey(tabElement, uniqueKey);

        this.syncGroupTabs(targetGroupId);

        tabElement.classList.add('active');
        viewerContainer.style.display = 'flex';
        viewerContainer.classList.add('active');
        tabData.viewerContainer = viewerContainer;
        tabData.viewerFrame = viewerFrame;
        tabData.pdfBase64 = pdfBase64;

        await this.registerFileWatchForTab(tabData);
        await this.activateTabByUniqueKey(uniqueKey);
    }

    /**
     * 打开内置浏览器标签页
     * @param {object} options
     * @param {string} options.url - 要打开的 URL
     * @param {string} [options.groupId] - 目标分组 ID
     * @param {string} [options.title] - 标签标题
     */
    async openBrowserTab(options: Record<string, unknown> = {}) {
        if (this.tabs.has('Welcome')) {
            this.closeWelcomePage();
        }
        const url: string = typeof options.url === 'string' ? options.url : '';
        const targetGroupId = (typeof options.groupId === 'string' ? options.groupId : undefined) || this.activeGroupId || this.groupOrder[0] || 'group-1';
        const title: string = (typeof options.title === 'string' ? options.title : '') || (window.i18n ? window.i18n.t('browser.newTab') : '新建浏览器标签页');

        const uniqueKey = `browser:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;

        if (this.tabs.has(uniqueKey)) {
            await this.activateTabByUniqueKey(uniqueKey);
            return;
        }
        if (this._openingKeys.has(uniqueKey)) {
            return;
        }
        this._openingKeys.add(uniqueKey);

        try {
            let targetGroup: GroupData | null | undefined = this.groups.get(targetGroupId);
            if (!targetGroup) {
                targetGroup = this.createGroup({ afterGroupId: this.activeGroupId });
                if (!targetGroup) {
                    logError('无法创建目标分组，放弃打开浏览器标签页');
                    return;
                }
            }

            // 创建标签元素
            const tabElement = this.createTabElement(title, uniqueKey);
            (tabElement.dataset).groupId = targetGroupId;
            (tabElement.dataset).viewType = 'browser';
            tabElement.classList.add('tab-type-browser');

            // 添加浏览器图标
            const iconSpan = document.createElement('span');
            iconSpan.className = 'tab-icon-browser';
            iconSpan.innerHTML = [
                '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">',
                '<circle cx="12" cy="12" r="10"/>',
                '<ellipse cx="12" cy="12" rx="4" ry="10" transform="rotate(0)"/>',
                '<path d="M2 12h20"/>',
                '</svg>'
            ].join('');
            const label = tabElement.querySelector('.tab-label');
            if (label && label.parentNode) {
                label.parentNode.insertBefore(iconSpan, label);
            }

            this.addTabDragListeners(tabElement);

            const tabData = {
                element: tabElement,
                fileName: title,
                modified: false,
                content: null,
                active: true,
                filePath: null,
                tabId: uniqueKey,
                uniqueKey,
                groupId: targetGroupId,
                viewType: 'browser',
                isTempFile: false,
                browserUrl: url
            };

            this.tabs.set(uniqueKey, tabData);
            targetGroup.tabs.set(uniqueKey, tabData);

            if (targetGroup.tabBar) {
                this.bindTabBarEvents(targetGroup.tabBar);
                targetGroup.tabBar.querySelectorAll('.tab').forEach(tab => tab.classList.remove('active'));
                targetGroup.tabBar.appendChild(tabElement);
            }
            targetGroup.activeTabKey = uniqueKey;

            this.activeTab = title;
            this.activeTabKey = uniqueKey;
            this.activeGroupId = targetGroupId;
            tabElement.classList.add('active');

            this.setTabElementUniqueKey(tabElement, uniqueKey);
            this.syncGroupTabs(targetGroupId);

            // 创建浏览器容器并添加到编辑区
            if (window.browserManager) {
                const container = window.browserManager?.getOrCreateContainer({
                    groupId: targetGroupId,
                    uniqueKey,
                    url
                });
                if (container instanceof HTMLElement && targetGroup.editorArea) {
                    targetGroup.editorArea.appendChild(container);
                }
            }

            await this.activateTabByUniqueKey(uniqueKey);
            this.refreshTabLabels();
        } finally {
            this._openingKeys.delete(uniqueKey);
        }
    }

    createMarkdownPreviewContainer(options: { groupId: string; tabId: string; content: string | null; filePath: string | null }) {
        const { groupId, tabId, content, filePath } = options;
        const group = this.groups.get(groupId);
        if (!group || !group.editorArea) return null;

        let container: HTMLElement | null = group.editorArea.querySelector(`.markdown-preview-container[data-tab-id="${tabId}"]`) as HTMLElement | null;
        if (!container) {
            container = document.createElement('div');
            container.className = 'markdown-preview-container markdown-body';
            (container.dataset).tabId = tabId;
            (container.dataset).groupId = groupId;
            container.style.display = 'none';
            container.style.overflow = 'auto';
            container.style.backgroundColor = 'transparent';
            container.style.width = '100%';
            container.style.height = '100%';
            group.editorArea.appendChild(container);
        }

        this.updateMarkdownPreview(container, content, filePath);
        return container;
    }

    updateMarkdownPreview(container: HTMLElement, content: string | null, filePath: string | null) {
        if (window.markdownAPI) {
            container.innerHTML = window.markdownAPI.render(content || '', filePath || undefined);
        } else {
            container.textContent = 'Markdown API not available';
        }
    }

    setupMarkdownLiveUpdate(tabId: string, previewContainer: HTMLElement, filePath: string | null) {
        if (!this.monacoEditorManager) return;
        const editor = this.monacoEditorManager.editors.get(tabId) as MonacoEditorApi | null;
        if (editor && !editor._markdownListenerAttached) {
            (editor.onDidChangeModelContent as (fn: () => void) => void)(() => {
                const val = (editor.getValue as () => string)();
                this.updateMarkdownPreview(previewContainer, val || null, filePath);
            });
            editor._markdownListenerAttached = true;

            (editor.onDidScrollChange as (fn: (e: EditorScrollEvent) => void) => void)((e) => {
                if (!previewContainer || previewContainer.style.display === 'none') return;
                const percentage = e.scrollTop / (e.scrollHeight - e.viewHeight);
                if (!isNaN(percentage)) {
                    previewContainer.scrollTop = percentage * (previewContainer.scrollHeight - previewContainer.clientHeight);
                }
            });
        }
    }

    isMarkdownTab(tabData: TabData) {
        if (!tabData) return false;
        const filePath = String(tabData.filePath || '').toLowerCase();
        const fileName = String(tabData.fileName || '').toLowerCase();
        return filePath.endsWith('.md') || fileName.endsWith('.md');
    }

    resolveMarkdownSourceTabForPreviewToggle(initialTabData: TabData | null = null) {
        const normalizePath = (p: string | null) => String(p || '').replace(/\\/g, '/').toLowerCase();
        const isValidSourceTab = (tab: TabData | null | undefined) => !!tab && tab.viewType !== 'markdown-preview' && this.isMarkdownTab(tab);

        let tabData = initialTabData;
        if (tabData?.viewType === 'markdown-preview' && tabData.sourceTabKey) {
            const sourceTab = this.tabs.get(tabData.sourceTabKey);
            if (isValidSourceTab(sourceTab)) {
                return sourceTab;
            }
        }
        if (isValidSourceTab(tabData)) {
            return tabData;
        }

        const mm = this.monacoEditorManager || window.monacoEditorManager;
        const currentPath = normalizePath(mm?.currentEditor?.filePath || mm?.currentFilePath || '');
        const currentName = String((mm?.currentEditor as { fileName?: string } | null | undefined)?.fileName || mm?.currentFileName || '').toLowerCase();

        if (currentPath) {
            for (const tab of this.tabs.values()) {
                if (!isValidSourceTab(tab)) continue;
                if (normalizePath(tab.filePath) === currentPath) {
                    return tab;
                }
            }
        }

        if (currentName && currentName.endsWith('.md')) {
            for (const tab of this.tabs.values()) {
                if (!isValidSourceTab(tab)) continue;
                if (String(tab.fileName || '').toLowerCase() === currentName) {
                    return tab;
                }
            }
        }

        const activeGroup = this.groups.get(this.activeGroupId || '');
        if (activeGroup?.activeTabKey) {
            const activeGroupTab = this.tabs.get(activeGroup.activeTabKey);
            if (isValidSourceTab(activeGroupTab)) {
                return activeGroupTab;
            }
        }

        for (const tab of this.tabs.values()) {
            if (isValidSourceTab(tab)) {
                return tab;
            }
        }

        return null;
    }

    toggleMarkdownSplitView() {
        const initialTabData = this.activeTabKey ? this.tabs.get(this.activeTabKey) : null;
        const tabData = this.resolveMarkdownSourceTabForPreviewToggle(initialTabData);
        if (!tabData) return;

        this.activeTabKey = tabData.uniqueKey;
        this.activeTab = tabData.fileName;
        this.activeGroupId = tabData.groupId || this.activeGroupId;

        const previewUniqueKey = `${tabData.uniqueKey}::preview`;
        const existingPreviewTab = this.tabs.get(previewUniqueKey);

        if (existingPreviewTab) {
            const previewGroup = this.groups.get(existingPreviewTab.groupId);
            const hasValidGroup = !!previewGroup;
            const hasValidElement = !!(existingPreviewTab.element && existingPreviewTab.element.isConnected);

            if (!hasValidGroup || !hasValidElement) {
                try {
                    if (existingPreviewTab.previewContainer?.parentNode) {
                        existingPreviewTab.previewContainer.parentNode.removeChild(existingPreviewTab.previewContainer);
                    }
                } catch (_) { }
                (existingPreviewTab.disposePreviewSync as (() => void) | undefined)?.();
                this.tabs.delete(previewUniqueKey);
            } else {
                this.closeTabByUniqueKey(previewUniqueKey);
                return;
            }
        }

        this.openMarkdownPreviewInNewGroup(tabData);
    }

    async openMarkdownPreviewInNewGroup(sourceTabData: TabData) {
        const sourceGroupId = sourceTabData.groupId;
        const sourceGroup = this.groups.get(sourceGroupId);
        if (!sourceGroup) return;

        const newGroup = this.createGroup({ afterGroupId: sourceGroupId });
        if (!newGroup) return;

        const previewUniqueKey = `${sourceTabData.uniqueKey}::preview`;
        const previewFileName = `${sourceTabData.fileName} (预览)`;
        const previewTabId = `preview-${sourceTabData.tabId}`;

        let content = sourceTabData.content || '';
        if (this.monacoEditorManager) {
            const editor = this.monacoEditorManager.editors.get(sourceTabData.tabId || '') as MonacoEditorApi | null;
            if (editor) {
                content = (editor.getValue as () => string)() || '';
            }
        }

        const tabElement = this.createTabElement(previewFileName, previewTabId);
        (tabElement.dataset).viewType = 'markdown-preview';
        (tabElement.dataset).groupId = newGroup.id;
        this.addTabDragListeners(tabElement);

        const previewTabData: TabData = {
            element: tabElement,
            fileName: previewFileName,
            modified: false,
            content: content,
            active: true,
            filePath: sourceTabData.filePath,
            tabId: previewTabId,
            uniqueKey: previewUniqueKey,
            groupId: newGroup.id,
            viewType: 'markdown-preview',
            isTempFile: false,
            isPreviewTab: true,
            sourceTabKey: sourceTabData.uniqueKey,
            previewContainer: null
        };

        this.tabs.set(previewUniqueKey, previewTabData);
        newGroup.tabs.set(previewUniqueKey, previewTabData);

        if (newGroup.tabBar) {
            newGroup.tabBar.appendChild(tabElement);
        }
        newGroup.activeTabKey = previewUniqueKey;

        tabElement.classList.add('active');
        this.setTabElementUniqueKey(tabElement, previewUniqueKey);

        previewTabData.previewContainer = this.createMarkdownPreviewContainer({
            groupId: newGroup.id,
            tabId: previewTabId,
            content: content,
            filePath: sourceTabData.filePath
        });

        if (previewTabData.previewContainer) {
            previewTabData.previewContainer.style.display = 'block';
            previewTabData.previewContainer.style.width = '100%';
        }

        this.setupMarkdownPreviewSync(sourceTabData.tabId || '', previewTabData);

        this.syncGroupTabs(newGroup.id);
        this.refreshTabLabels();

        this.activateTabByUniqueKey(previewUniqueKey).catch(logError);
    }

    setupMarkdownPreviewSync(sourceTabId: string, previewTabData: TabData) {
        const editor = this.monacoEditorManager?.editors.get(sourceTabId) as MonacoEditorApi | undefined;
        if (!editor) return;
        (previewTabData.disposePreviewSync as (() => void) | undefined)?.();
        const content = (editor.onDidChangeModelContent as (fn: () => void) => { dispose: () => void })(() => {
            const container = previewTabData.previewContainer;
            if (container) this.updateMarkdownPreview(container, (editor.getValue as () => string)(), previewTabData.filePath);
        });
        const scroll = (editor.onDidScrollChange as (fn: (e: { scrollTop: number; scrollHeight: number; viewHeight: number }) => void) => { dispose: () => void })(({ scrollTop, scrollHeight, viewHeight }) => {
            const container = previewTabData.previewContainer;
            if (!container || container.style.display === 'none') return;
            const maxScroll = scrollHeight - viewHeight;
            const fraction = maxScroll > 0 ? scrollTop / maxScroll : 0;
            container.scrollTop = fraction * Math.max(0, container.scrollHeight - container.clientHeight);
        });
        previewTabData.disposePreviewSync = () => {
            content.dispose();
            scroll.dispose();
        };
    }

    async openFile(fileName: string, content = '', isNew = false, filePath: unknown = null) {
        if (this.tabs && typeof this.tabs.has === 'function' && this.tabs.has('Welcome')) {
            try {
                this.closeWelcomePage();
            } catch (e) {
                logWarn('关闭欢迎页面失败:', e);
            }
        }
        let openOptions: Record<string, unknown> = {};
        let pdfBase64: string | null = null;
        if (filePath && typeof filePath === 'object' && !Array.isArray(filePath)) {
            openOptions = filePath as Record<string, unknown>;
            filePath = openOptions.filePath || null;
        }
        if (openOptions && typeof openOptions === 'object' && typeof openOptions.pdfBase64 === 'string' && openOptions.pdfBase64.trim()) {
            pdfBase64 = openOptions.pdfBase64.trim();
        }

        let uniqueKey = fileName;
        if (filePath && typeof filePath === 'string' && !isNew) {
            uniqueKey = (filePath as string).replace(/\\/g, '/');
        }

        if (this.tabs.has(uniqueKey)) {
            await this.activateTabByUniqueKey(uniqueKey);
            this.refreshTabLabels();
            return;
        }
        if (this._openingKeys.has(uniqueKey)) {
            return;
        }
        this._openingKeys.add(uniqueKey);

        try {
            let tabId;
            let targetGroupId = this.activeGroupId || this.groupOrder[0] || 'group-1';
            if (openOptions && typeof openOptions === 'object') {
                targetGroupId = (typeof openOptions.groupId === 'string' ? openOptions.groupId : typeof openOptions.targetGroupId === 'string' ? openOptions.targetGroupId : targetGroupId);
            }

            // If the active group is a markdown preview group, open regular files in the source code group by default.
            if (!openOptions?.groupId && !openOptions?.targetGroupId && this.activeTabKey) {
                const activeTabData = this.tabs.get(this.activeTabKey);
                if (activeTabData?.viewType === 'markdown-preview' && activeTabData.sourceTabKey) {
                    const sourceTab = this.tabs.get(activeTabData.sourceTabKey);
                    if (sourceTab?.groupId && this.groups.has(sourceTab.groupId)) {
                        targetGroupId = sourceTab.groupId;
                    }
                }
            }

            const requestedViewType = (openOptions && typeof openOptions === 'object' && openOptions.viewType)
                ? String(openOptions.viewType).toLowerCase()
                : null;
            const isPdf = requestedViewType === 'pdf' || (this.isPdfFile(fileName) && !isNew);
            const isMarkdown = fileName.toLowerCase().endsWith('.md');
            let initialViewType = 'code';
            const explicitMarkdownSplit = requestedViewType === 'markdown-split' || requestedViewType === 'markdown-preview';

            if (isMarkdown) {
                initialViewType = explicitMarkdownSplit ? 'markdown-split' : 'code';
            }

            const isTempFile = !!(openOptions && typeof openOptions === 'object' && openOptions.isTempFile);
            let targetGroup: GroupData | null | undefined = this.groups.get(targetGroupId);
            if (!targetGroup) {
                targetGroup = this.createGroup({ afterGroupId: this.activeGroupId });
                targetGroupId = targetGroup?.id || targetGroupId;
            }
            if (!targetGroup) {
                logError('无法创建或找到目标分组，放弃打开文件:', targetGroupId);
                return;
            }

            if (isPdf) {
                const effectiveFilePath = typeof filePath === 'string' && filePath.trim() ? filePath : null;
                if (!effectiveFilePath && !pdfBase64) {
                    logError('打开PDF失败：缺少文件路径或数据');
                    return;
                }
                await this.openPdfTab({
                    fileName,
                    filePath: effectiveFilePath,
                    uniqueKey,
                    targetGroupId,
                    targetGroup,
                    isTempFile,
                    pdfBase64
                });
                return;
            }

            if (isMarkdown && initialViewType !== 'markdown-split') {
                try {
                    const previewUniqueKey = `${uniqueKey}::preview`;
                    if (this.tabs.has(previewUniqueKey)) {
                        this.closeTabByUniqueKey(previewUniqueKey, { force: true });
                    }
                } catch (e) {
                    logWarn('清理遗留 Markdown 预览标签失败:', e);
                }
            }

            if (this.monacoEditorManager) {
                tabId = this.monacoEditorManager.generateTabId(fileName, filePath as string | null);
                if (filePath) {
                    this.monacoEditorManager.currentFilePath = filePath as string;
                    this.monacoEditorManager.currentFileName = fileName;
                }
                await this.monacoEditorManager.createNewEditor(tabId, fileName, content, filePath as string | null, { groupId: targetGroupId });
            } else {
                tabId = `fallback-${Date.now()}`;
            }

            const tabElement = this.createTabElement(fileName, tabId);
            (tabElement.dataset).viewType = initialViewType;

            (tabElement.dataset).groupId = targetGroupId;
            this.addTabDragListeners(tabElement);

            const tabData = {
                element: tabElement,
                fileName: fileName,
                modified: isNew,
                content: content,
                active: true,
                filePath: filePath as string | null,
                tabId: tabId,
                uniqueKey: uniqueKey,
                groupId: targetGroupId,
                viewType: initialViewType,
                isTempFile,
                externalModified: false,
                externalChangeType: null,
                externalPromptDismissed: false,
                externalPromptInProgress: false,
                pendingExternalPrompt: false,
                externalChangeTimestamp: null
            };
            this.tabs.set(uniqueKey, tabData);

            if (targetGroup) {
                targetGroup.tabs.set(uniqueKey, tabData);
                if (targetGroup.tabBar) {
                    this.bindTabBarEvents(targetGroup.tabBar);
                    targetGroup.tabBar.querySelectorAll('.tab').forEach(tab => tab.classList.remove('active'));
                    targetGroup.tabBar.appendChild(tabElement);
                }
                targetGroup.activeTabKey = uniqueKey;
            }

            this.activeTab = fileName;
            this.activeTabKey = uniqueKey;
            this.activeGroupId = targetGroupId;
            tabElement.classList.add('active');

            this.setTabElementUniqueKey(tabElement, uniqueKey);

            this.syncGroupTabs(targetGroupId);

            if (tabData.filePath) {
                await this.registerFileWatchForTab(tabData);
            }

            await this.activateTabByUniqueKey(uniqueKey);
            this.refreshTabLabels();

            if (initialViewType === 'markdown-split') {
                tabData.viewType = 'code';
                (tabElement.dataset).viewType = 'code';
                setTimeout(() => {
                    this.openMarkdownPreviewInNewGroup(tabData);
                }, 100);
            }
        } finally {
            this._openingKeys.delete(uniqueKey);
        }
    }

    async openDiff(files: File[]) {
        const candidates = Array.isArray(files)
            ? (files as { path?: string; name?: string; type?: string }[]).filter((f) => f && f.type === 'file' && f.path)
            : [];
        if (candidates.length !== 2) {
            logWarn('openDiff 需要正好两个有效文件');
            return;
        }

        if (!this.monacoEditorManager) {
            logError('打开对比失败: 未初始化编辑器管理器');
            return;
        }

        const [original, modified] = candidates;
        const normalizePath = (p: string | undefined) => (typeof p === 'string' ? p.replace(/\\/g, '/') : '');
        const originalPath = normalizePath(original.path);
        const modifiedPath = normalizePath(modified.path);
        const uniqueKey = `diff:${originalPath}::${modifiedPath}`;

        if (this.tabs.has(uniqueKey)) {
            await this.activateTabByUniqueKey(uniqueKey);
            this.refreshTabLabels();
            return;
        }
        if (this._openingKeys.has(uniqueKey)) {
            return;
        }
        this._openingKeys.add(uniqueKey);

        try {
            const label = `${original.name || '原文件'} vs ${modified.name || '新文件'}`;
            let targetGroupId = this.activeGroupId || this.groupOrder[0] || 'group-1';
            let targetGroup: GroupData | null | undefined = this.groups.get(targetGroupId);
            if (!targetGroup) {
                targetGroup = this.createGroup({ afterGroupId: this.activeGroupId });
                targetGroupId = targetGroup?.id || targetGroupId;
            }

            const readContent = async (file: { path?: string }) => {
                if (window.electronAPI?.readFileContent && file?.path) {
                    try {
                        return await window.electronAPI?.readFileContent(file.path);
                    } catch (error) {
                        logWarn('读取文件内容失败:', error);
                    }
                }
                return '';
            };

            const [originalContent, modifiedContent] = await Promise.all([
                readContent(original),
                readContent(modified)
            ]);

            const tabId = this.monacoEditorManager.generateTabId(label, uniqueKey);
            const tabElement = this.createTabElement(label, tabId);
            (tabElement.dataset).viewType = 'diff';
            (tabElement.dataset).groupId = targetGroupId;
            tabElement.classList.add('tab-type-diff');
            this.addTabDragListeners(tabElement);

            const tabData: TabData = {
                element: tabElement,
                fileName: label,
                modified: false,
                content: modifiedContent,
                active: true,
                filePath: modified.path || null,
                tabId,
                uniqueKey,
                groupId: targetGroupId,
                viewType: 'diff',
                diffMeta: {
                    originalPath,
                    modifiedPath,
                    originalName: original.name || '',
                    modifiedName: modified.name || '',
                    originalContent,
                    modifiedContent
                }
            };

            this.tabs.set(uniqueKey, tabData);

            if (targetGroup) {
                targetGroup.tabs.set(uniqueKey, tabData);
                if (targetGroup.tabBar) {
                    this.bindTabBarEvents(targetGroup.tabBar);
                    targetGroup.tabBar.querySelectorAll('.tab').forEach(tab => tab.classList.remove('active'));
                    targetGroup.tabBar.appendChild(tabElement);
                }
                targetGroup.activeTabKey = uniqueKey;
            }

            this.activeTab = label;
            this.activeTabKey = uniqueKey;
            this.activeGroupId = targetGroupId;
            tabElement.classList.add('active');

            this.setTabElementUniqueKey(tabElement, uniqueKey);

            this.syncGroupTabs(targetGroupId);

            await this.monacoEditorManager.createDiffEditor(tabId, {
                groupId: targetGroupId,
                originalPath,
                modifiedPath,
                originalContent,
                modifiedContent,
                label
            });

            await this.activateTabByUniqueKey(uniqueKey);
            this.refreshTabLabels();
        } catch (error) {
            logError('打开文件对比失败:', error);
            try {
                logWarn('[TabOpenCompareErrorSuppressed]', (error as { message?: string } | null | undefined)?.message || '打开文件对比失败');
            } catch (e) {
                logWarn('显示错误提示失败:', e);
            }
        } finally {
            this._openingKeys.delete(uniqueKey);
        }
    }

    syncTabDOMWithMap(fileName: string, filePath: string | null) {
        logInfo(`同步标签页DOM: ${fileName}`);

        const allTabs = document.querySelectorAll('.tab');
        for (const tabEl of allTabs) {
            const tabLabel = tabEl.querySelector('.tab-label');
            const datasetFileName = typeof tabEl.dataset?.file === 'string' ? tabEl.dataset?.file : '';
            const labelText = tabLabel?.querySelector?.('.tab-label-text')?.textContent || tabLabel?.textContent || '';
            const strippedLabel = labelText.split(' — ')[0].trim();
            const candidateName = datasetFileName || strippedLabel;

            if (candidateName === fileName) {
                if (!tabEl.dataset?.tabId && this.monacoEditorManager && this.monacoEditorManager.generateTabId) {
                    const tabId = this.monacoEditorManager.generateTabId(fileName, filePath);
                    (tabEl.dataset).tabId = tabId;
                    logInfo(`为标签页 ${fileName} 设置 tabId: ${tabId}`);
                }
                break;
            }
        }
    }

    createTabElement(fileName: string, tabId: string) {
        const tab = document.createElement('div');
        tab.className = 'tab';
        (tab.dataset).file = fileName;
        (tab.dataset).tabId = tabId;
        tab.draggable = true;  // 启用拖拽

        const label = document.createElement('span');
        label.className = 'tab-label';
        const labelText = document.createElement('span');
        labelText.className = 'tab-label-text';
        labelText.textContent = fileName;
        label.appendChild(labelText);

        const closeBtn = document.createElement('span');
        closeBtn.className = 'tab-close';
        closeBtn.textContent = '×';

        tab.appendChild(label);
        tab.appendChild(closeBtn);

        tab.addEventListener('click', (e) => {
            if (!e.target?.classList?.contains('tab-close')) {
                const uniqueKey = tab.dataset?.uniqueKey;
                logInfo('标签页点击:', fileName, 'DOM uniqueKey:', uniqueKey);
                if (uniqueKey && this.tabs.has(uniqueKey)) {
                    this.activateTabByUniqueKey(uniqueKey).catch(logError);
                } else {
                    this.activateTab(fileName).catch(logError);
                }
            }
        });

        closeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const uniqueKey = tab.dataset?.uniqueKey;
            logInfo('关闭标签页:', fileName, 'DOM uniqueKey:', uniqueKey);
            if (uniqueKey && this.tabs.has(uniqueKey)) {
                this.closeTabByUniqueKey(uniqueKey);
            } else {
                this.closeTab(fileName);
            }
        });

        tab.addEventListener('mouseup', (e) => {
            if (e.button === 1) {
                e.preventDefault();
                const uniqueKey = tab.dataset?.uniqueKey;
                logInfo('中键关闭标签页:', fileName, 'DOM uniqueKey:', uniqueKey);
                if (uniqueKey && this.tabs.has(uniqueKey)) {
                    this.closeTabByUniqueKey(uniqueKey);
                } else {
                    this.closeTab(fileName);
                }
            }
        });

        tab.addEventListener('contextmenu', (e) => {
            this.showTabContextMenu(e, tab);
        });


        return tab;
    }

    showTabContextMenu(event: MouseEvent, tabElement: HTMLElement) {
        if (!event || !tabElement) return;
        event.preventDefault();
        event.stopPropagation();

        this.hideTabContextMenu();

        const uniqueKey = tabElement.dataset?.uniqueKey;
        const tabData = uniqueKey ? this.tabs.get(uniqueKey) : null;
        if (!uniqueKey || !tabData) return;

        const menu = document.createElement('div');
        menu.className = 'context-menu tab-context-menu';
        menu.style.position = 'fixed';
        menu.style.zIndex = '10000';

        const filePath = this.getTabFilePath(tabData, uniqueKey);
        const menuItems = [
            {
                label: '在资源管理器中打开',
                action: () => {
                    if (!filePath) {
                        window.oicppApp?.showMessage?.('该文件尚未保存，无法在资源管理器中打开。', 'warning');
                        return;
                    }
                    this.openInSystemExplorer(filePath);
                }
            },
            { label: '---' },
            {
                label: '关闭此文件',
                action: () => this.closeTabByUniqueKey(uniqueKey)
            },
            {
                label: '关闭除此以外的所有',
                action: () => this.closeOtherTabsByUniqueKey(uniqueKey)
            },
            {
                label: '关闭右侧的所有标签页',
                action: () => this.closeTabsToRightByUniqueKey(uniqueKey)
            }
        ];

        menuItems.forEach((menuItem) => {
            const item = document.createElement('div');
            item.className = 'context-menu-item';
            if (menuItem.label === '---') {
                item.setAttribute('data-separator', 'true');
            } else {
                item.textContent = menuItem.label;
                item.addEventListener('click', () => {
                    menuItem.action?.();
                    this.hideTabContextMenu();
                });
            }
            menu.appendChild(item);
        });

        document.body.appendChild(menu);
        this._tabContextMenu = menu;

        const menuRect = menu.getBoundingClientRect();
        const windowWidth = window.innerWidth;
        const windowHeight = window.innerHeight;
        let left = event.clientX;
        let top = event.clientY;

        if (left + menuRect.width > windowWidth) {
            left = windowWidth - menuRect.width - 10;
        }
        if (top + menuRect.height > windowHeight) {
            top = windowHeight - menuRect.height - 10;
        }
        menu.style.left = `${Math.max(0, left)}px`;
        menu.style.top = `${Math.max(0, top)}px`;

        const hideMenu = (e: MouseEvent) => {
            if (!e.target || !menu.contains(e.target as Node)) {
                this.hideTabContextMenu();
                document.removeEventListener('click', hideMenu);
                document.removeEventListener('contextmenu', hideMenu, true);
            }
        };
        document.addEventListener('click', hideMenu);
        document.addEventListener('contextmenu', hideMenu, true);
    }

    hideTabContextMenu() {
        if (this._tabContextMenu) {
            this._tabContextMenu.remove();
            this._tabContextMenu = null;
        }
    }

    getTabFilePath(tabData: TabData | null, uniqueKey: string | null) {
        if (!tabData && !uniqueKey) return null;
        const raw = tabData?.filePath || tabData?.uniqueKey || uniqueKey || '';
        if (typeof raw !== 'string' || !raw.trim()) return null;
        if (raw.includes('/') || raw.includes('\\')) {
            return raw;
        }
        return null;
    }

    openInSystemExplorer(filePath: string) {
        try {
            if (!filePath) return;
            if (window.electronAPI?.openPath) {
                window.electronAPI?.openPath(filePath, { reveal: true });
            } else if (window.electronAPI?.showItemInFolder) {
                window.electronAPI?.showItemInFolder(filePath);
            } else if (window.electron?.shell?.showItemInFolder) {
                window.electron.shell.showItemInFolder(filePath);
            } else if (window.electron?.shell?.openPath) {
                window.electron.shell.openPath(filePath);
            }
        } catch (error) {
            logWarn('打开资源管理器失败:', error);
        }
    }

    closeOtherTabsByUniqueKey(uniqueKey: string) {
        if (!uniqueKey) return;
        const tabData = this.tabs.get(uniqueKey);
        if (!tabData) return;
        const groupId = tabData.groupId || this.activeGroupId;
        const group = groupId ? this.groups.get(groupId) : null;
        let tabsToClose: string[] = [];
        if (group && Array.isArray(group.tabOrder)) {
            tabsToClose = group.tabOrder.filter(key => key !== uniqueKey);
        } else {
            tabsToClose = Array.from(this.tabs.keys()).filter(key => key !== uniqueKey);
        }

        const modifiedTabs = tabsToClose.filter(key => this.tabs.get(key)?.modified);
        if (modifiedTabs.length > 0) {
            const result = confirm(`有 ${modifiedTabs.length} 个文件未保存，确定要关闭其他标签页吗？`);
            if (!result) return;
        }

        tabsToClose.forEach(key => {
            this.closeTabByUniqueKey(key, { skipCloseConfirm: true });
        });
    }

    closeTabsToRightByUniqueKey(uniqueKey: string) {
        if (!uniqueKey) return;
        const tabData = this.tabs.get(uniqueKey);
        if (!tabData) return;
        const groupId = tabData.groupId || this.activeGroupId;
        const group = groupId ? this.groups.get(groupId) : null;
        if (!group || !Array.isArray(group.tabOrder)) return;
        const index = group.tabOrder.indexOf(uniqueKey);
        if (index === -1) return;
        const tabsToClose = group.tabOrder.slice(index + 1);
        if (!tabsToClose.length) return;

        const modifiedTabs = tabsToClose.filter(key => this.tabs.get(key)?.modified);
        if (modifiedTabs.length > 0) {
            const result = confirm(`有 ${modifiedTabs.length} 个文件未保存，确定要关闭右侧标签页吗？`);
            if (!result) return;
        }

        tabsToClose.forEach(key => {
            this.closeTabByUniqueKey(key, { skipCloseConfirm: true });
        });
    }

    addTabDragListeners(tab: HTMLElement) {
        if (!tab || tab._dragListenersBound) {
            return;
        }

        if (!tab.draggable) {
            tab.draggable = true;
        }

        const ensureTabBar = () => {
            const parent = tab.parentNode;
            if (parent instanceof HTMLElement) {
                this.bindTabBarEvents(parent);
                return parent;
            }
            return null;
        };

        const tabBar = ensureTabBar();

        const forwardDragHover = (event: DragEvent) => {
            if (!event) {
                return;
            }
            const hostBar = ensureTabBar();
            if (!hostBar || !this.draggedTab) {
                return;
            }
            this.handleTabBarDragOver(event, hostBar);
            event.stopPropagation();
        };

        tab.addEventListener('dragstart', (e) => {
            this.draggedTab = tab;
            const uniqueKey = tab.dataset?.uniqueKey as string;
            const groupId = (tab.dataset?.groupId || tab.parentElement?.dataset?.groupId || tab.closest('.editor-group')?.dataset?.groupId || this.activeGroupId || '') as string;
            this.draggedTabInfo = { uniqueKey, groupId };
            this.dropHandled = false;
            this.lastTabDropInfo = null;

            tab.classList.add('dragging');
            tab.style.opacity = '0.5';
            this.tabDragInProgress = true;

            if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'move';
                if (uniqueKey) {
                    e.dataTransfer.setData('application/oicpp-tab', uniqueKey);
                }
                e.dataTransfer.setData('text/plain', uniqueKey || '');
            }

            try {
                const rect = tab.getBoundingClientRect();
                const canvas = document.createElement('canvas');
                canvas.width = rect.width;
                canvas.height = rect.height;
                const ctx = canvas.getContext('2d');
                if (ctx) {
                    const tabEl = tab as Element;
                    ctx.fillStyle = getComputedStyle(tabEl).backgroundColor || '#2d2d30';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);

                    ctx.fillStyle = getComputedStyle(tabEl).color || '#cccccc';
                    ctx.font = getComputedStyle(tabEl).font || '13px "Segoe UI", sans-serif';
                    const label = tab.querySelector('.tab-label');
                    if (label) {
                        ctx.fillText(label.textContent || '', 10, canvas.height / 2 + 5);
                    }
                }

                const dataUrl = canvas.toDataURL('image/png');
                if (dataUrl && dataUrl.startsWith('data:')) {
                    const img = new Image();
                    img.onload = () => {
                        if (e.dataTransfer) {
                            e.dataTransfer.setDragImage(img as Element, rect.width / 2, rect.height / 2);
                        }
                    };
                    img.src = dataUrl;
                } else {
                    throw new Error('Failed to generate drag image data URL');
                }
            } catch (err) {
                const dragImage = new Image();
                dragImage.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=';
                if (e.dataTransfer) {
                    e.dataTransfer.setDragImage(dragImage as Element, 0, 0);
                }
            }

            if (this.canSplitGroup(groupId)) {
                this.showSplitOverlay(groupId);
            } else {
                this.hideSplitOverlay();
            }

        });
        tab.addEventListener('dragend', (e) => {
            const shouldFallback = !this.dropHandled && this.lastTabDropInfo && this.draggedTabInfo;
            if (shouldFallback) {
                const fallbackInfo = { ...this.lastTabDropInfo } as { tabBar?: HTMLElement; targetGroupId: string; targetIndex?: number; beforeElement?: HTMLElement | null };
                const applied = this.applyTabDrop(fallbackInfo);
            }

            this.cleanupTabDrag(tab);
            this.dropHandled = false;
        });

        tab.addEventListener('dragenter', (event) => {
            event.preventDefault();
            forwardDragHover(event);
        });
        tab.addEventListener('dragover', (event) => {
            event.preventDefault();
            forwardDragHover(event);
        });
        tab.addEventListener('drop', (event) => {
            const hostBar = ensureTabBar();
            if (!hostBar) {
                return;
            }
            this.handleTabBarDrop(event, hostBar);
            event.stopPropagation();
        });

        tab._dragListenersBound = true;
    }

    getDragAfterElement(container: HTMLElement, x: number) {
        const draggableElements = [...container.querySelectorAll('.tab:not(.dragging):not(.tab-placeholder)')];

        return draggableElements.reduce<{ offset: number; element: HTMLElement } | null>((closest, child) => {
            const box = child.getBoundingClientRect();
            const offset = x - box.left - box.width / 2;
            const closestOffset = closest?.offset || Number.NEGATIVE_INFINITY;
            if (offset < 0 && offset > closestOffset) {
                return { offset, element: child as HTMLElement };
            }
            return closest;
        }, null)?.element || null;
    }

    reorderTabs(draggedTab: HTMLElement, targetTab: HTMLElement) {
        const tabBar = draggedTab.parentNode as HTMLElement | null;
        if (!tabBar) return;
        const children = Array.from(tabBar.children as unknown as HTMLElement[]);
        const draggedIndex = children.indexOf(draggedTab);
        const targetIndex = children.indexOf(targetTab);

        if (draggedIndex < targetIndex) {
            tabBar.insertBefore(draggedTab, targetTab.nextSibling);
        } else {
            tabBar.insertBefore(draggedTab, targetTab);
        }

        const groupId = tabBar.dataset?.groupId || null;
        this.syncTabOrder(groupId);
    }


    syncTabOrder(groupId: string | null = null) {
        if (groupId) {
            this.syncGroupTabs(groupId);
        } else {
            this.groups.forEach((_, id) => this.syncGroupTabs(id));
        }
    }

    createEditorPane(fileName: string, content = '') {
        return null;
    }

    async switchToNextTab() {
        if (this.tabOrder.length <= 1) return;

        const currentIndex = this.tabOrder.indexOf(this.activeTab || '');
        const nextIndex = (currentIndex + 1) % this.tabOrder.length;
        const nextTab = this.tabOrder[nextIndex];

        await this.activateTab(nextTab);
    }

    async switchToPreviousTab() {
        if (this.tabOrder.length <= 1) return;

        const currentIndex = this.tabOrder.indexOf(this.activeTab || '');
        const prevIndex = (currentIndex - 1 + this.tabOrder.length) % this.tabOrder.length;
        const prevTab = this.tabOrder[prevIndex];

        await this.activateTab(prevTab);
    }

    isAltWheelTabSwitchTarget(target: EventTarget) {
        if (!(target instanceof Element)) {
            return false;
        }

        if (target.closest('input, textarea, select, [contenteditable="true"]')) {
            return false;
        }

        if (target.closest('.dialog-overlay, .quick-open-overlay, .menu-dropdown, .global-settings, .integrated-terminal-panel, .sidebar')) {
            return false;
        }

        return Boolean(target.closest('#editor-groups, .editor-groups, .editor-group, .editor-area, .tab-bar, .tab, .monaco-editor, .monaco-editor-container'));
    }

    handleAltWheelTabSwitch(event: WheelEvent) {
        if (!event?.altKey) {
            return;
        }

        if (!event.target || !this.isAltWheelTabSwitchTarget(event.target)) {
            return;
        }

        if (Math.abs(Number(event.deltaY) || 0) < 1) {
            return;
        }

        const now = Date.now();
        if (now - this._lastAltWheelSwitchTs < 80) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }
        this._lastAltWheelSwitchTs = now;

        event.preventDefault();
        event.stopPropagation();

        if (event.deltaY > 0) {
            this.switchToNextTab().catch((error) => {
                logWarn('Alt+滚轮切换到下一个标签失败:', error);
            });
            return;
        }

        this.switchToPreviousTab().catch((error) => {
            logWarn('Alt+滚轮切换到上一个标签失败:', error);
        });
    }

    markTabAsModified(fileName: string) {
        const tabData = this.getTabByFileName(fileName);
        if (tabData && !tabData.modified) {
            tabData.modified = true;
            this.refreshTabLabels();
        }
    }

    markTabAsModifiedByUniqueKey(uniqueKey: string) {
        const tabData = this.tabs.get(uniqueKey);
        if (tabData && !tabData.modified) {
            tabData.modified = true;
            this.refreshTabLabels();
        }
    }

    markTabAsSaved(fileName: string) {
        const tabData = this.getTabByFileName(fileName);
        if (tabData && tabData.modified) {
            tabData.modified = false;
            this.refreshTabLabels();
        }
    }

    markTabAsSavedByUniqueKey(uniqueKey: string) {
        const tabData = this.tabs.get(uniqueKey);
        if (tabData && tabData.modified) {
            tabData.modified = false;
            this.refreshTabLabels();
        }
    }

    getActiveTab() {
        return this.activeTab;
    }

    getTabCount() {
        return this.tabs.size;
    }

    getAllTabs() {
        return Array.from(this.tabs.keys());
    }

    getModifiedTabs() {
        return Array.from(this.tabs.values())
            .filter(tab => tab.modified)
            .map(tab => tab.fileName);
    }

    async autoSaveModifiedTabs() {
        if (this.isDiscardCloseInProgress()) {
            return 0;
        }
        if (!window.electronAPI || typeof window.electronAPI?.saveFile !== 'function') {
            logWarn('[TabManager][自动保存] saveFile API 不可用，跳过自动保存');
            return 0;
        }

        if (!this.monacoEditorManager) {
            this.tryGetEditorManagerReference();
        }

        const modifiedEntries = Array.from(this.tabs.entries()).filter(([, tabData]) => {
            return tabData && tabData.modified && !tabData.isTempFile && tabData.viewType !== 'pdf' && !tabData.externalModified;
        });

        if (modifiedEntries.length === 0) {
            return 0;
        }

        let savedCount = 0;

        for (const [uniqueKey, tabData] of modifiedEntries) {
            const filePath = tabData.filePath;
            if (!filePath || typeof filePath !== 'string') {
                continue;
            }
            if ((window.oicppApp && typeof window.oicppApp?.isCloudFilePath === 'function' && window.oicppApp?.isCloudFilePath(filePath)) || /^cloud:/i.test(filePath)) {
                continue;
            }

            const content = this.getTabContentForSave(tabData);
            if (typeof content !== 'string') {
                continue;
            }

            try {
                await window.electronAPI?.saveFile(filePath, content);
                if (typeof this.markTabAsSavedByUniqueKey === 'function') {
                    this.markTabAsSavedByUniqueKey(uniqueKey);
                } else if (typeof this.markTabAsSaved === 'function') {
                    this.markTabAsSaved(tabData.fileName);
                }
                savedCount += 1;
            } catch (error) {
                logError('[TabManager][自动保存] 保存失败:', { filePath, error });
            }
        }

        return savedCount;
    }

    closeAllTabs() {
        const modifiedTabs = this.getModifiedTabs();
        if (modifiedTabs.length > 0) {
            const result = confirm(`有 ${modifiedTabs.length} 个文件未保存，确定要关闭所有标签页吗？`);
            if (!result) return;
        }

        // this.tabs 的 key 是 uniqueKey（文件路径），必须用 closeTabByUniqueKey 关闭。
        const tabsToClose = [...this.tabs.keys()];
        tabsToClose.forEach(key => {
            this.closeTabByUniqueKey(key, { skipCloseConfirm: true });
        });
    }

    closeOtherTabs() {
        const currentKey = this.activeTabKey || (this.activeTab ? this.findUniqueKeyByFileName(this.activeTab) : null);
        if (!currentKey) return;

        const tabsToClose = [...this.tabs.keys()].filter(key => key !== currentKey);

        const modifiedTabs = tabsToClose.filter(key => this.tabs.get(key)?.modified);
        if (modifiedTabs.length > 0) {
            const result = confirm(`有 ${modifiedTabs.length} 个文件未保存，确定要关闭其他标签页吗？`);
            if (!result) return;
        }

        tabsToClose.forEach(key => {
            this.closeTabByUniqueKey(key, { skipCloseConfirm: true });
        });
    }

    showWelcomePage() {
        logInfo('显示欢迎页面');

        const welcomeContainer = document.getElementById('welcome-container');
        const editorArea = document.querySelector('.editor-area');

        if (!welcomeContainer) {
            logError('欢迎页面容器未找到');
            return;
        }

        if (editorArea) {
            if (editorArea.style) {
                editorArea.style.display = 'none';
            }
        }
        welcomeContainer.style.display = 'block';

        if (window.sidebarManager) {
            try {
                if (typeof window.sidebarManager?.hideForWelcome === 'function') {
                    window.sidebarManager?.hideForWelcome();
                } else if (typeof window.sidebarManager?.disableResize === 'function') {
                    window.sidebarManager?.disableResize();
                }
            } catch (e) { logWarn('隐藏侧边栏(欢迎页)失败:', e); }
        }

        welcomeContainer.innerHTML = this.getWelcomePageContent();

        if (window.uiIcons && typeof window.uiIcons.hydrate === 'function') {
            window.uiIcons.hydrate(welcomeContainer);
        }

        this.setupWelcomeEventListeners(welcomeContainer);

        const welcomeTab = {
            fileName: 'Welcome',
            content: this.getWelcomePageContent(),
            modified: false,
            isWelcome: true
        } as unknown as TabData;

        this.tabs.set('Welcome', welcomeTab);
        this.activeTab = 'Welcome';
    }

    showWelcomeContent() {
        const editorArea = document.querySelector('.editor-area');
        if (editorArea) {
            if (editorArea.style) {
                editorArea.style.display = 'none';
            }
        }

        let welcomeContainer = document.getElementById('welcome-container');
        if (!welcomeContainer) {
            welcomeContainer = document.createElement('div');
            welcomeContainer.id = 'welcome-container';
            welcomeContainer.innerHTML = this.getWelcomePageContent();

            if (window.uiIcons && typeof window.uiIcons.hydrate === 'function') {
                window.uiIcons.hydrate(welcomeContainer);
            }

            const editorTerminalContainer = document.querySelector('.editor-terminal-container');
            if (editorTerminalContainer) {
                editorTerminalContainer.appendChild(welcomeContainer);
            } else {
                logError('未找到编辑器容器');
                return;
            }

            this.setupWelcomeEventListeners(welcomeContainer);
        }

        if (window.sidebarManager) {
            try {
                if (typeof window.sidebarManager?.hideForWelcome === 'function') {
                    window.sidebarManager?.hideForWelcome();
                } else if (typeof window.sidebarManager?.disableResize === 'function') {
                    window.sidebarManager?.disableResize();
                }
            } catch (e) { logWarn('隐藏侧边栏(欢迎页)失败:', e); }
        }

        welcomeContainer.style.display = 'block';
    }

    setupWelcomeEventListeners(container: HTMLElement) {
        const actions = container.querySelectorAll('.welcome-action');
        actions.forEach(action => {
            action.addEventListener('click', (e) => {
                e.preventDefault();
                const actionType = (e.currentTarget as HTMLElement)?.dataset?.action;
                if (!actionType) return;
                this.handleWelcomeAction(actionType);
            });
        });

        this.loadRecentFiles(container);
        this.updateWelcomeLogo(container);
    }

    async updateWelcomeLogo(container: HTMLElement) {
        const img = container.querySelector('.welcome-logo-image');
        if (!img) return;

        let logoPath = '';
        if (window.electronAPI && typeof window.electronAPI?.getUserIconPath === 'function') {
            try {
                logoPath = await window.electronAPI?.getUserIconPath();
            } catch (_) {
                logoPath = '';
            }
        }

        if (logoPath) {
            const normalized = String(logoPath).replace(/\\/g, '/');
            const encoded = encodeURI(normalized);
            const prefix = encoded.startsWith('/') ? 'file://' : 'file:///';
            img.src = `${prefix}${encoded}`;
        } else {
            img.src = '../../build/icons/png/128x128.png';
        }
    }

    async loadRecentFiles(container: HTMLElement) {
        try {
            const recentFiles = (await window.electronAPI?.getRecentFiles()) as Array<{ path?: string; name?: string }>;
            const recentContainer = container.querySelector('#welcome-recent');

            if (!recentContainer) return;

            if (!recentFiles || recentFiles.length === 0) {
                recentContainer.innerHTML = `
                    <div class="welcome-recent-item">
                        <span class="icon" data-ui-icon="file" aria-hidden="true"></span>
                        <span>暂无最近文件</span>
                    </div>
                `;
                if (window.uiIcons && typeof window.uiIcons.hydrate === 'function') {
                    window.uiIcons.hydrate(recentContainer as HTMLElement);
                }
                return;
            }

            const limitedRecent = recentFiles.slice(0, 5);
            recentContainer.innerHTML = limitedRecent.map(file => `
                <div class="welcome-recent-item" data-path="${file.path}">
                    <span class="icon" data-ui-icon="folder" aria-hidden="true"></span>
                    <div class="file-info">
                        <span class="file-name">${file.name}</span>
                        <span class="file-path">${file.path}</span>
                    </div>
                </div>
            `).join('');

            if (window.uiIcons && typeof window.uiIcons.hydrate === 'function') {
                window.uiIcons.hydrate(recentContainer as HTMLElement);
            }

            const recentItems = recentContainer.querySelectorAll('.welcome-recent-item[data-path]');
            recentItems.forEach(item => {
                item.addEventListener('click', async (e) => {
                    const filePath = (e.currentTarget as HTMLElement)?.dataset?.path;
                    if (filePath) {
                        const success = await window.electronAPI?.openRecentFile(filePath);
                        if (!success) {
                            logWarn('[RecentFileOpenErrorSuppressed]', '无法打开文件，文件可能已被删除或移动。');
                        }
                    }
                });
            });
        } catch (error) {
            logError('加载最近文件失败:', error);
        }
    }

    handleWelcomeAction(actionType: string) {
        logInfo('欢迎页面操作:', actionType);

        switch (actionType) {
            case 'new-file':
                this.createNewCppFile();
                break;
            case 'open-file':
                if (window.oicppApp && window.oicppApp.openFile) {
                    window.oicppApp.openFile();
                }
                break;
            case 'open-folder':
                if (window.oicppApp && window.oicppApp.openFolder) {
                    window.oicppApp.openFolder();
                }
                break;
            case 'open-template':
                logInfo('从模板创建功能待实现');
                break;
            default:
                logInfo('未知的欢迎页面操作:', actionType);
        }
    }

    closeWelcomePage() {
        logInfo('关闭欢迎页面');

        const welcomeContainer = document.getElementById('welcome-container');
        const editorArea = document.querySelector('.editor-area');

        if (welcomeContainer) {
            welcomeContainer.style.display = 'none';
        }

        if (editorArea) {
            if (editorArea.style) {
                editorArea.style.display = 'block';
            }
        }

        if (window.sidebarManager) {
            try {
                if (typeof window.sidebarManager?.showForEditor === 'function') {
                    window.sidebarManager?.showForEditor();
                } else if (typeof window.sidebarManager?.enableResize === 'function') {
                    window.sidebarManager?.enableResize();
                }
            } catch (e) { logWarn('恢复侧边栏(退出欢迎页)失败:', e); }
        }

        this.tabs.delete('Welcome');
        // 仅当欢迎页正处于激活状态时才清空 activeTab。
        // 否则会误伤当前打开的文件标签，导致 Ctrl+W 等依赖 activeTab 的功能失效。
        if (this.activeTab === 'Welcome' || !this.activeTab) {
            this.activeTab = null;
        }
    }



    getSelectedText() {
        const activeTab = this.activeTab ? this.getTabByFileName(this.activeTab) : null;
        if (activeTab && this.monacoEditorManager) {
            return this.monacoEditorManager.getSelectedText(activeTab.fileName);
        }
        return '';
    }

    insertText(text: string) {
        const activeTab = this.activeTab ? this.getTabByFileName(this.activeTab) : null;
        if (activeTab && this.monacoEditorManager) {
            this.monacoEditorManager.insertText(activeTab.fileName, text);
        }
    }

    getAllFileNames() {
        return Array.from(this.tabs.values()).map(tabData => tabData.fileName);
    }

    getUnsavedFiles() {
        const unsavedFiles = [] as unknown[];
        for (const [uniqueKey, tabData] of this.tabs.entries()) {
            if (this.isNonFileTab(tabData)) continue;
            if (tabData.modified) {
                unsavedFiles.push(tabData.fileName);
            }
        }
        return unsavedFiles;
    }

    // 欢迎页、PDF、Markdown 预览等标签不是可写入磁盘的文档，
    // 关闭/保存全部时必须跳过，否则欢迎页会被当成未命名文件要求另存（issue #548）。
    isNonFileTab(tab: TabData | null) {
        if (!tab) return true;
        if (tab.isWelcome) return true;
        if (tab.fileName === 'Welcome') return true;
        if (tab.viewType === 'welcome' || tab.viewType === 'pdf' || tab.viewType === 'markdown-preview') return true;
        return false;
    }

    async saveFile(fileName: string) {
        const tab = this.getTabByFileName(fileName);
        if (!tab) return false;
        const uniqueKey = tab.uniqueKey || this.findUniqueKeyByFileName(fileName);
        try {
            const result = await this.monacoEditorManager?.saveFile?.(fileName) as { success?: boolean; error?: string } | undefined;
            if (result && result.success === false) {
                throw new Error(result.error || '保存失败');
            }
            if (uniqueKey) {
                this.markTabAsSavedByUniqueKey(uniqueKey);
            } else {
                this.markTabAsSaved(fileName);
            }
            return true;
        } catch (e) {
            logError('保存文件失败:', e);
            return false;
        }
    }

    async saveAllFiles() {
        if (this.isDiscardCloseInProgress()) {
            return { success: true, failures: [] };
        }
        const failures = [] as unknown[];
        const tasks = [] as unknown[];
        const isCloudPath = (p: string) => {
            if (window.oicppApp && typeof window.oicppApp?.isCloudFilePath === 'function') {
                return window.oicppApp?.isCloudFilePath(p);
            }
            return typeof p === 'string' && /^cloud:/i.test(p);
        };

        for (const [uniqueKey, tab] of this.tabs.entries()) {
            // 欢迎页没有文件路径，绝不能进入“另存为”流程，否则关闭窗口时会弹“未选择保存位置”并阻止退出（issue #548）。
            if (this.isNonFileTab(tab)) {
                continue;
            }
            try {
                const filePath = tab.filePath;
                const content = this.getTabContentForSave(tab);
                if (typeof content !== 'string') continue;

                // 未命名/临时标签不能静默跳过，否则用户选择“保存并退出”时会丢内容。
                if (!filePath) {
                    if (typeof window.electronAPI?.saveAsFile !== 'function') {
                        failures.push({ fileName: tab.fileName, error: '保存接口不可用' });
                        continue;
                    }
                    tasks.push((async () => {
                        try {
                            const savedPath = await window.electronAPI?.saveAsFile(content || '');
                            if (!savedPath) {
                                failures.push({ fileName: tab.fileName, error: '未选择保存位置' });
                                return;
                            }
                            try {
                                this.updateTabPathBySource(null, savedPath as string, null, uniqueKey);
                            } catch (_) { }
                            this.markTabAsSavedByUniqueKey(String(savedPath).replace(/\\/g, '/'));
                        } catch (e) {
                            failures.push({ fileName: tab.fileName, error: (e as { message?: string } | null | undefined)?.message || String(e) });
                        }
                    })());
                    continue;
                }

                if (isCloudPath(filePath)) {
                    tasks.push((async () => {
                        try {
                            if (window.oicppApp && typeof window.oicppApp?.saveCloudFileToServer === 'function') {
                                const ok = await window.oicppApp?.saveCloudFileToServer(filePath, content);
                                if (!ok) throw new Error('云文件保存失败');
                                this.markTabAsSavedByUniqueKey(uniqueKey);
                            }
                        } catch (e) {
                            failures.push({ fileName: tab.fileName, error: (e as { message?: string } | null | undefined)?.message || String(e) });
                        }
                    })());
                    continue;
                }

                if (typeof window.electronAPI?.saveFile === 'function') {
                    tasks.push(
                        window.electronAPI?.saveFile(filePath, content).then((result) => {
                            const res = result as { success?: boolean; error?: string } | undefined;
                            if (res?.success === false) {
                                throw new Error(res?.error || '写入失败');
                            }
                            this.markTabAsSavedByUniqueKey(uniqueKey);
                        }).catch((e) => {
                            failures.push({ fileName: tab.fileName, error: (e as { message?: string } | null | undefined)?.message || String(e) });
                            (window.logWarn || console.warn)('保存文件失败:', filePath, e);
                        })
                    );
                } else {
                    failures.push({ fileName: tab.fileName, error: '保存接口不可用' });
                }
            } catch (e) {
                failures.push({ fileName: tab?.fileName, error: (e as { message?: string } | null | undefined)?.message || String(e) });
                (window.logWarn || console.warn)('保存标签失败:', tab?.fileName, e);
            }
        }
        try { await Promise.allSettled(tasks); } catch (_) { }
        return { success: failures.length === 0, failures };
    }

    openFileDialog() {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.cpp,.h,.txt,.in,.out,.ans,.py';
        input.style.display = 'none';

        document.body.appendChild(input);
        input.click();

        input.addEventListener('change', (e) => {
            const files = (e.target as HTMLInputElement).files as FileList;
            if (files.length > 0) {
                const file = files[0];
                const fileName = file.name;

                const reader = new FileReader();
                reader.onload = (e) => {
                    const content = (e.target as FileReader).result as string;
                    this.openFile(fileName, content);
                };
                reader.readAsText(file);
            }

            document.body.removeChild(input);
        });
    }

    openFolderDialog() {
        const input = document.createElement('input');
        input.type = 'file';
        input.webkitdirectory = true;
        input.style.display = 'none';

        document.body.appendChild(input);
        input.click();

        input.addEventListener('change', (e) => {
            const files = (e.target as HTMLInputElement).files as FileList;
            const fileNames = Array.from(files).map(file => file.webkitRelativePath.split('/').pop() as string);

            fileNames.forEach(fileName => {
                const file = Array.from(files).find(f => f.webkitRelativePath.endsWith(fileName)) as File;
                const reader = new FileReader();
                reader.onload = (e) => {
                    const content = (e.target as FileReader).result as string;
                    this.openFile(fileName, content);
                };
                reader.readAsText(file);
            });

            document.body.removeChild(input);
        });
    }

    createFileFromTemplate(templateName: string) {
        let content = '';
        switch (templateName) {
            case 'cpp':
                content = `#include <iostream>
using namespace std;

int main() {
    cout << "Hello, World!" << endl;
    return 0;
}
`;
                break;
            case 'header':
                content = `#ifndef _TEMPLATE_H
#define _TEMPLATE_H

void hello();

#endif
`;
                break;
            case 'source':
                content = `#include "template.h"
#include <iostream>
using namespace std;

void hello() {
    cout << "Hello from template!" << endl;
}
`;
                break;
            default:
                break;
        }

        const fileName = this.generateNewFileName();
        this.openFile(fileName, content, true);
    }

    displayWelcomePage() {
        if (this.tabs.has('Welcome')) {
            this.activateTab('Welcome');
            return;
        }

        const welcomeTab = {
            fileName: 'Welcome',
            content: this.getWelcomePageContent(),
            modified: false,
            isWelcome: true
        } as unknown as TabData;

        this.tabs.set('Welcome', welcomeTab);

        this.updateTabsUI();

        this.activateTab('Welcome');
    }

    getWelcomePageContent() {
        return `
            <div class="welcome-page">
                <div class="welcome-header">
                    <img class="welcome-logo-image" alt="OICPP Logo">
                    <div class="welcome-logo">OICPP IDE</div>
                    <div class="welcome-subtitle">为 OIer 优化的 C++ 编程环境</div>
                    <div class="welcome-version">版本 1.6.2 (v54)</div>
                </div>
                
                <div class="welcome-content">
                    <div class="welcome-section">
                        <h3>开始</h3>
                        <div class="welcome-actions">
                            <a href="#" class="welcome-action" data-action="open-folder">
                                <span class="icon" data-ui-icon="folder" aria-hidden="true"></span>
                                <span>打开文件夹</span>
                                <span class="shortcut">Ctrl+K</span>
                            </a>
                        </div>
                    </div>
                    
                    <div class="welcome-section">
                        <h3>最近打开</h3>
                        <div class="welcome-recent" id="welcome-recent">
                            <div class="welcome-recent-item">
                                <span class="icon" data-ui-icon="file" aria-hidden="true"></span>
                                <span>暂无最近文件</span>
                            </div>
                        </div>
                    </div>
                </div>
                
                <div class="welcome-footer">
                    <p>OICPP IDE - 为 OIer 优化的 C++ 编程环境</p>
                    <p>版本 1.6.2 (v54), Copyright (C) 2025 mywwzh.</p>
                </div>
            </div>
        `;
    }

    updateTabsUI() {
        this.groups.forEach((group) => {
            const tabBar = group.tabBar;
            if (!tabBar) {
                return;
            }
            tabBar.innerHTML = '';
            group.tabs?.forEach((tab) => {
                if (tab?.element instanceof Element) {
                    tabBar.appendChild(tab.element);
                    (tab.element.dataset).groupId = group.id;
                }
            });
        });
    }

    updateTabTitle(oldName: string, newName: string) {
        const tab = this.getTabByFileName(oldName);
        if (!tab) {
            return;
        }

        const uniqueKey = this.findUniqueKeyByFileName(oldName);
        const usesFileNameKey = !tab.filePath && uniqueKey === oldName;
        const newUniqueKey = usesFileNameKey ? newName : uniqueKey;

        if (uniqueKey) {
            this.tabs.delete(uniqueKey);
        }

        tab.fileName = newName;

        if (tab.element) {
            (tab.element.dataset).file = newName;
            if (usesFileNameKey && newUniqueKey) {
                (tab.element.dataset).uniqueKey = newUniqueKey;
            }
        }

        if (newUniqueKey) {
            tab.uniqueKey = newUniqueKey;
            this.tabs.set(newUniqueKey, tab);
        }

        const index = this.tabOrder.indexOf(oldName);
        if (index !== -1) {
            this.tabOrder[index] = newName;
        }

        if (this.activeTab === oldName) {
            this.activeTab = newName;
        }

        if (usesFileNameKey && this.activeTabKey === uniqueKey) {
            this.activeTabKey = newUniqueKey;
        }

        if (usesFileNameKey && tab.groupId) {
            const group = this.groups.get(tab.groupId);
            if (group && group.tabs) {
                group.tabs.delete(uniqueKey);
                if (newUniqueKey) {
                    group.tabs.set(newUniqueKey, tab);
                }
                if (group.activeTabKey === uniqueKey) {
                    group.activeTabKey = newUniqueKey;
                }
            }
        }

        this.refreshTabLabels();
        logInfo('标签页标题已更新:', oldName, '->', newName);
    }

    closeTabByFileName(fileName: string, options: Record<string, unknown> = {}) {
        const tab = this.getTabByFileName(fileName);
        if (tab) {
            this.closeTab(fileName, options);
            logInfo('已关闭标签页:', fileName);
        }
    }

    updateTabPath(fileName: string, newPath: string) {
        const tab = this.getTabByFileName(fileName);
        if (tab) {
            tab.filePath = newPath;
            logInfo('标签页路径已更新:', fileName, '->', newPath);
            this.refreshTabLabels();
        }
    }


    updateTabPathBySource(oldPath: string | null, newPath: string, newFileName: string | null = null, targetUniqueKey: string | null = null) {
        try {
            if (!newPath) return;
            const norm = (p: unknown) => String(p || '').replace(/\\/g, '/');
            const oldKey = norm(oldPath);
            const newPathKey = norm(newPath);

            let tabData: TabData | null = null;
            let actualOldKey: string | null = oldKey;
            if (targetUniqueKey != null) {
                actualOldKey = norm(targetUniqueKey);
                tabData = this.tabs.get(actualOldKey) || null;
            } else if (oldKey) {
                // 移动/重命名必须匹配源文件，未打开的文件不能影响当前标签页。
                const sourceKey = this.normalizeWatchKey(oldPath);
                const exactTab = this.tabs.get(oldKey);
                if (exactTab && exactTab.viewType !== 'markdown-preview' && this.normalizeWatchKey(exactTab.filePath) === sourceKey) {
                    tabData = exactTab;
                } else {
                    for (const [key, tab] of this.tabs.entries()) {
                        if (tab.viewType !== 'markdown-preview' && this.normalizeWatchKey(tab.filePath) === sourceKey) {
                            tabData = tab;
                            actualOldKey = key;
                            break;
                        }
                    }
                }
            } else if (oldPath === null) {
                // 仅未命名文件另存为允许按当前激活标签定位。
                actualOldKey = this.activeTabKey;
                const active = this.tabs.get(actualOldKey as string);
                if (active && !active.filePath && !this.isNonFileTab(active)) {
                    tabData = active;
                }
            }
            if (!tabData) return;

            const isPreview = tabData.viewType === 'markdown-preview';
            const newKey = isPreview ? newPathKey + '::preview' : newPathKey;
            if (!newFileName || typeof newFileName !== 'string') {
                newFileName = newPathKey.split('/').pop() || tabData.fileName;
                if (isPreview) newFileName += ' (预览)';
            }

            if (this.tabs.has(newKey) && newKey !== actualOldKey) {
                const dup = this.tabs.get(newKey);
                try {
                    if (dup && dup.element && dup.element.parentNode) {
                        dup.element.parentNode.removeChild(dup.element);
                    }
                } catch (_) { }
                this.tabs.delete(newKey);
            }

            this.tabs.delete(actualOldKey as string);
            const previousPath = tabData.filePath;
            tabData.filePath = newPath;
            tabData.uniqueKey = newKey;
            if (newFileName && typeof newFileName === 'string') {
                tabData.fileName = newFileName;
            }
            this.tabs.set(newKey, tabData);

            // 保持所有指向旧 key 的引用同步，否则切换标签时取不到当前 tab，自动保存静默失效。
            if (this.activeTabKey === actualOldKey) {
                this.activeTabKey = newKey;
            }
            try {
                const groupId = tabData.groupId;
                const group = groupId ? this.groups.get(groupId) : null;
                if (group) {
                    if (group.activeTabKey === actualOldKey) {
                        group.activeTabKey = newKey;
                    }
                    if (group.tabs && group.tabs.has(actualOldKey as string)) {
                        group.tabs.delete(actualOldKey as string);
                        group.tabs.set(newKey, tabData);
                    }
                    if (Array.isArray(group.tabOrder)) {
                        const idx = group.tabOrder.indexOf(actualOldKey as string);
                        if (idx !== -1) group.tabOrder[idx] = newKey;
                    }
                }
            } catch (e) { logWarn('同步分组标签引用失败:', e); }

            try {
                let tabEl = tabData.element;
                if (!tabEl && tabData.tabId) {
                    tabEl = document.querySelector(`.tab[data-tab-id="${tabData.tabId}"]`) as HTMLElement | null;
                }
                if (tabEl) {
                    tabEl.dataset.uniqueKey = newKey;
                    tabEl.dataset.filePath = newPath;
                    if (newFileName && typeof newFileName === 'string') {
                        tabEl.dataset.file = newFileName;
                    }
                    tabData.element = tabEl;
                }
            } catch (e) { logWarn('更新标签 DOM uniqueKey 失败:', e); }

            try {
                if (tabData.groupId) this.syncGroupTabs(tabData.groupId);
            } catch (e) { logWarn('同步分组标签失败:', e); }

            if (newFileName && typeof newFileName === 'string') {
                if (this.activeTabKey === newKey || this.activeTabKey === actualOldKey) {
                    this.activeTab = newFileName;
                }
            }

            try {
                // The manager can be injected on TabManager or exposed only globally,
                // depending on initialization order. Keep the active editor in sync in
                // both cases so subsequent saves and compiles use the renamed file.
                const editorManager = this.monacoEditorManager || window.monacoEditorManager || window.editorManager;
                if (editorManager && tabData.tabId && !isPreview) {
                    const mm = editorManager as { updateTabFilePath?: (tabId: string, path: string) => void; tabIdToFilePath?: Map<string, string>; editors?: Map<string, { filePath?: string; fileName?: string }> };
                    if (typeof mm.updateTabFilePath === 'function') {
                        mm.updateTabFilePath(tabData.tabId, newPath);
                    } else {
                        try { mm.tabIdToFilePath && mm.tabIdToFilePath.set(tabData.tabId, newPath); } catch (_) { }
                        try {
                            const ed = mm.editors && mm.editors.get(tabData.tabId);
                            if (ed) {
                                ed.filePath = newPath;
                                ed.fileName = newFileName;
                            }
                        } catch (_) { }
                    }
                }
            } catch (e) { logWarn('同步 Monaco 文件路径失败:', e); }

            logInfo('标签页路径已重新绑定:', { oldPath, newPath, tabId: tabData.tabId, uniqueKey: newKey });
            this.refreshTabLabels();
            this.handleTabFileWatchRebind(previousPath, newPath, tabData);

            // Markdown 预览与源文件共用路径，但拥有独立的标签 key。
            if (!isPreview) {
                const previewKey = (actualOldKey as string) + '::preview';
                const preview = this.tabs.get(previewKey);
                if (preview && preview.viewType === 'markdown-preview') {
                    preview.sourceTabKey = newKey;
                    this.updateTabPathBySource(previousPath, newPath, null, previewKey);
                }
            }
        } catch (err) {
            logError('updateTabPathBySource 失败:', err);
        }
    }



    updateTabPathsUnderDirectory(oldDir: string, newDir: string) {
        if (!oldDir || !newDir) return;
        const oldPrefix = this.normalizePathSlashes(oldDir).replace(/\/+$/, '') + '/';
        const newPrefix = this.normalizePathSlashes(newDir).replace(/\/+$/, '') + '/';
        const matchPrefix = this.normalizeWatchKey(oldPrefix);
        const entries = Array.from(this.tabs.entries());
        for (const [key, tab] of entries) {
            if (tab.viewType === 'markdown-preview') continue;
            const oldPath = this.normalizePathSlashes(tab.filePath);
            if (!this.normalizeWatchKey(oldPath).startsWith(matchPrefix)) continue;
            const newPath = newPrefix + oldPath.slice(oldPrefix.length);
            this.updateTabPathBySource(tab.filePath, newPath, null, key);
        }
    }

    setFilePath(fileName: string, filePath: string) {
        const tab = this.getTabByFileName(fileName);
        if (tab) {
            tab.filePath = filePath;
            logInfo('文件路径已设置:', fileName, '->', filePath);
            this.refreshTabLabels();
        }
    }

    async createNewCppFile() {
        this.closeWelcomePage();

        if (window.sidebar && window.sidebar.panels && window.sidebar.panels.files) {
            const fileExplorer = window.sidebar.panels.files as { createNewFile?: () => void } | undefined;
            if (fileExplorer && typeof fileExplorer.createNewFile === 'function') {
                await fileExplorer.createNewFile();
                return;
            }
        }

        logError('TabManager: 文件管理器不可用，无法创建新文件');
        if (window.dialogManager) {
            try { logError('[DialogError]', { message: '请先打开一个工作区文件夹', from: 'TabManager.createNewCppFile' }); } catch (_) { }
            window.dialogManager?.showError('请先打开一个工作区文件夹');
        }
    }

    updateAllEditorsSettings(settings: Record<string, unknown>) {
        if (!this.monacoEditorManager) {
            this.tryGetEditorManagerReference();
        }

        if (this.monacoEditorManager) {
            if (typeof this.monacoEditorManager.updateAllEditorsSettings === 'function') {
                try {
                    this.monacoEditorManager.updateAllEditorsSettings(settings);
                } catch (error) {
                    logError('TabManager: 通过 monacoEditorManager.updateAllEditorsSettings 更新设置失败:', error);
                }
            }
            else if (typeof this.monacoEditorManager.updateSettings === 'function') {
                try {
                    this.monacoEditorManager.updateSettings(settings);
                } catch (error) {
                    logError('TabManager: 通过 monacoEditorManager.updateSettings 更新设置失败:', error);
                }
            }
            else {
                logWarn('TabManager: monacoEditorManager 不支持 updateSettings 或 updateAllEditorsSettings 方法');
            }
        } else {
            logWarn('TabManager: monacoEditorManager 仍然不可用，无法更新编辑器设置');
            setTimeout(() => {
                if (this.tryGetEditorManagerReference()) {
                    logInfo('TabManager: 延迟重试成功，重新调用updateAllEditorsSettings');
                    this.updateAllEditorsSettings(settings);
                }
            }, 500);
        }


    }

    getCurrentTab() {
        return this.activeTab;
    }

    showEmptyState() {
        const welcomeContainer = document.getElementById('welcome-container');
        if (welcomeContainer) {
            welcomeContainer.style.display = 'none';
        }

        const editorArea = document.querySelector('.editor-area');
        if (editorArea) {
            if (editorArea.style) {
                editorArea.style.display = 'block';
            }
            editorArea.innerHTML = '';
        }

        if (this.monacoEditorManager) {
            this.monacoEditorManager.currentEditor = null;
            this.monacoEditorManager.currentFilePath = null;
            this.monacoEditorManager.currentFileName = null;
        }

        if (window.sidebarManager && window.sidebarManager?.enableResize) {
            window.sidebarManager?.enableResize();
        }
    }
}

let tabManager;
document.addEventListener('DOMContentLoaded', () => {
    tabManager = new TabManager();
    const tm: unknown = tabManager;
    window.tabManager = tm as Window['tabManager'];
    logInfo('标签页管理器已初始化');
});
