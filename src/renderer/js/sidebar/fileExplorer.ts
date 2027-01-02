interface FileItem {
    path: string;
    name: string;
    type: string;
    extension?: string;
}

interface ClipboardData {
    files: FileItem[];
    operation: 'copy' | 'cut';
}

class FileExplorer {
    currentPath: string;
    workspacePath: string;
    files: FileItem[];
    selectedFile: FileItem | null;
    selectedFiles: Map<string, FileItem>;
    hasWorkspace: boolean;
    clipboard: ClipboardData | null;
    expandedFolders: Set<string>;
    _directoryReadRequests: Map<string, Promise<FileItem[]>>;
    _treeItemsByPath: Map<string, HTMLElement>;
    _draggingItems: Set<HTMLElement>;
    _dragOverItem: HTMLElement | null;
    _pendingDragOverTarget: HTMLElement | null;
    _pendingDragOverRoot: boolean;
    _dragHoverFrame: number | null;
    isDragging: boolean;
    constructor() {
        this.currentPath = '';
        this.workspacePath = '';
        this.files = [];
        this.selectedFile = null;
        this.selectedFiles = new Map();
        this.hasWorkspace = false;
        this.clipboard = null;
        this.expandedFolders = new Set();
        this._directoryReadRequests = new Map();
        this._treeItemsByPath = new Map();
        this._draggingItems = new Set();
        this._dragOverItem = null;
        this._pendingDragOverTarget = null;
        this._pendingDragOverRoot = false;
        this._dragHoverFrame = null;
        this.isDragging = false;

        this.setupKeyboardShortcuts();
    }

    /**
     * Validates file or folder name for illegal characters
     * @param {string} name - The file or folder name to validate
     * @returns {Object} - { valid: boolean, error: string }
     */
    validateFileName(name: unknown): { valid: boolean; error?: string | null } {
        if (!name || typeof name !== 'string') {
            return { valid: false, error: window.i18n ? window.i18n.t('fileExplorer.nameRequired') : '名称不能为空' };
        }

        const trimmedName = name.trim();
        if (trimmedName.length === 0) {
            return { valid: false, error: window.i18n ? window.i18n.t('fileExplorer.nameRequired') : '名称不能为空' };
        }

        // Check for illegal characters
        // Windows: < > : " / \ | ? *
        // Unix/Linux/macOS: /
        const illegalCharsWin = /[<>:"/\\|?*]/;
        const illegalCharsUnix = /\//;
        
        // Detect platform from userAgent or assume Windows if unclear
        const isWindows = navigator.platform?.toLowerCase().includes('win') || 
                          navigator.userAgent?.toLowerCase().includes('windows');
        
        const illegalChars = isWindows ? illegalCharsWin : illegalCharsUnix;
        
        if (illegalChars.test(trimmedName)) {
            const platformMsg = isWindows 
                ? '文件名不能包含以下字符: < > : " / \\ | ? *'
                : '文件名不能包含字符: /';
            return { valid: false, error: platformMsg };
        }

        // Check for reserved names on Windows
        if (isWindows) {
            const reservedNames = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;
            if (reservedNames.test(trimmedName)) {
                return { valid: false, error: window.i18n ? window.i18n.t('fileExplorer.reservedName') : '该名称为系统保留名称，不能使用' };
            }
        }

        // Check if the original name (before trim) ends with space or period (Windows restriction)
        // Note: We check the original 'name' not 'trimmedName' because Windows does not allow
        // trailing spaces or periods, even though String.trim() would remove them
        if (isWindows && /[\s.]$/.test(name)) {
            return { valid: false, error: window.i18n ? window.i18n.t('fileExplorer.nameEndDot') : '文件名不能以空格或句点结尾' };
        }

        return { valid: true, error: null as string | null };
    }

    hasFileExtension(fileName: unknown): boolean {
        const baseName = String(fileName || '').replace(/^.*[\\/]/, '');
        const lastDot = baseName.lastIndexOf('.');
        return lastDot > 0 && lastDot < baseName.length - 1;
    }

    async confirmOperation(title: string, message: string): Promise<boolean> {
        try {
            if (window.dialogManager?.showConfirmDialog) {
                const result = await window.dialogManager.showConfirmDialog(title, message);
                return result !== null && result !== undefined && result !== false;
            }
        } catch (error) {
            logWarn('confirmOperation 调用 showConfirmDialog 失败，回退到原生 confirm', error);
        }
        return window.confirm?.(message) ?? true;
    }

    showError(message: unknown) {
        const text = typeof message === 'string' ? message : ((message as { message?: unknown })?.message ? String((message as { message?: unknown }).message) : String(message));
        try {
            if (window.dialogManager?.showError) {
                window.dialogManager.showError(text);
                return;
            }
        } catch (error) {
            logWarn('showError 调用自定义对话框失败', error);
        }
        logWarn('[FileExplorerErrorSuppressed]', text);
    }

    refocusSelectedFile() {
        try {
            const anchor = this.getPrimarySelection();
            if (anchor?.path) {
                const item = this._queryItemByPath(anchor.path, document);
                if (item) {
                    item.setAttribute('tabindex', '0');
                    item.focus();
                    return;
                }
            }
        } catch (error) {
            logWarn('refocusSelectedFile 定位选中项失败', error);
        }
        const fileTree = document.querySelector('#file-tree') as HTMLElement | null;
        if (fileTree) {
            fileTree.setAttribute('tabindex', '0');
            fileTree.focus();
        }
    }

    activate() {
        this.loadFiles();
    }

    applyTheme(theme: string) {
        logInfo('文件管理器应用主题:', theme);

        const fileTree = document.getElementById('file-tree');
        if (fileTree) {
            fileTree.classList.remove('theme-light', 'theme-dark');
            fileTree.classList.add(`theme-${theme}`);
            fileTree.setAttribute('data-theme', theme);
        }

        const fileItems = document.querySelectorAll('.file-item');
        fileItems.forEach(item => {
            item.classList.remove('theme-light', 'theme-dark');
            item.classList.add(`theme-${theme}`);
            item.setAttribute('data-theme', theme);
        });

        const emptyState = document.querySelector('.empty-state') as HTMLElement | null;
        if (emptyState) {
            emptyState.classList.remove('theme-light', 'theme-dark');
            emptyState.classList.add(`theme-${theme}`);
            emptyState.setAttribute('data-theme', theme);
        }
    }

    setupKeyboardShortcuts() {
        document.addEventListener('keydown', async (e) => {
            const currentPanel = window.sidebarManager?.getCurrentPanel?.();
            if (currentPanel !== 'files') return;

            const activeElement = document.activeElement;
            const isInEditor = !!(activeElement && (
                activeElement.closest?.('.monaco-editor') ||
                activeElement.closest?.('.editor-area') ||
                activeElement.classList?.contains?.('monaco-editor') ||
                activeElement.closest?.('.tab-content')
            ));
            const tag = (activeElement && activeElement.tagName) ? activeElement.tagName.toLowerCase() : '';
            const isTypingElement = tag === 'input' || tag === 'textarea' || !!activeElement?.isContentEditable;
            if (isInEditor || isTypingElement) {
                return;
            }

            const isInCompileOutput = (node: unknown) => {
                if (!node) return false;
                if ((node as { closest?: unknown }).closest) {
                    return !!(node as { closest: (sel: string) => Element | null }).closest('.compile-output-window');
                }
                if ((node as { parentElement?: unknown }).parentElement && (node as { parentElement: { closest?: unknown } }).parentElement.closest) {
                    return !!(node as { parentElement: { closest: (sel: string) => Element | null } }).parentElement.closest('.compile-output-window');
                }
                return false;
            };

            if (isInCompileOutput(e.target) || isInCompileOutput(activeElement)) {
                return;
            }

            const selection = window.getSelection ? window.getSelection() : null;
            if (selection && selection.toString?.()) {
                const anchorNode = selection.anchorNode;
                const focusNode = selection.focusNode;
                const getElement = (node: unknown) => {
                    if (!node) return null;
                    try {
                        if (typeof Node !== 'undefined' && (node as { nodeType?: number }).nodeType === Node.ELEMENT_NODE) {
                            return node;
                        }
                    } catch (_) { }
                    return (node as { parentElement?: unknown }).parentElement || null;
                };
                const anchorElement = getElement(anchorNode);
                const focusElement = getElement(focusNode);
                if (isInCompileOutput(anchorElement) || isInCompileOutput(focusElement)) {
                    return;
                }
            }

            if (!this.getPrimarySelection()) {
                const firstItem = document.querySelector('.file-tree .tree-item');
                if (firstItem) {
                    const p = firstItem.getAttribute('data-path');
                    const t = firstItem.getAttribute('data-type');
                    const n = firstItem.querySelector('.tree-item-label')?.textContent || '';
                    if (p && t) {
                        this.selectFile({ path: p, type: t, name: n, extension: '' });
                    }
                }
            }


            switch (e.key) {
                case 'Delete':
                    e.preventDefault();
                    try {
                        const deleteTargets = this.getActionSelection(this.getPrimarySelection());
                        if (!deleteTargets.length) { logInfo('[文件管理器快捷键] Delete 被按下但没有选中文件'); return; }
                        if (deleteTargets.length === 1) {
                            await this.deleteFile(deleteTargets[0]);
                        } else {
                            await this.deleteFiles(deleteTargets);
                        }
                    } catch (error) {
                        logError('删除文件快捷键执行失败:', error);
                    }
                    break;

                case 'F2':
                    e.preventDefault();
                    logInfo('执行重命名文件:', this.getPrimarySelection()?.name, '路径:', this.getPrimarySelection()?.path);
                    try {
                        const renameTarget = this.getPrimarySelection();
                        if (!renameTarget) { logInfo('[文件管理器快捷键] F2 被按下但没有选中文件'); return; }
                        this.renameFile(renameTarget);
                        logInfo('重命名文件方法调用成功');
                    } catch (error) {
                        logError('重命名文件时发生错误:', error);
                    }
                    break;

                case 'c':
                    if (e.ctrlKey) {
                        e.preventDefault();
                        try {
                            const copyTargets = this.getActionSelection(this.getPrimarySelection());
                            if (!copyTargets.length) { logInfo('[文件管理器快捷键] Ctrl+C 被按下但没有选中文件'); return; }
                            this.copyFile(copyTargets);
                            logInfo('复制文件方法调用成功，数量:', copyTargets.length);
                        } catch (error) {
                            logError('复制文件时发生错误:', error);
                        }
                    } else {
                    }
                    break;

                case 'x':
                    if (e.ctrlKey) {
                        e.preventDefault();
                        try {
                            const cutTargets = this.getActionSelection(this.getPrimarySelection());
                            if (!cutTargets.length) { logInfo('[文件管理器快捷键] Ctrl+X 被按下但没有选中文件'); return; }
                            this.cutFile(cutTargets);
                        } catch (error) {
                            logError('剪切文件时发生错误:', error);
                        }
                    } else {
                    }
                    break;

                case 'v':
                    if (e.ctrlKey && this.clipboard) {
                        e.preventDefault();
                        logInfo('执行粘贴文件，剪贴板内容:', this.clipboard);
                        const targetFolder = this.getPasteTargetFolder();
                        logInfo('粘贴目标文件夹:', targetFolder);
                        try {
                            this.pasteFile(targetFolder);
                            logInfo('粘贴文件方法调用成功');
                        } catch (error) {
                            logError('粘贴文件时发生错误:', error);
                        }
                    } else if (e.ctrlKey && !this.clipboard) {
                        logInfo('Ctrl+V被按下但剪贴板为空');
                    } else {
                        logInfo('v键被按下但没有Ctrl键，跳过处理');
                    }
                    break;

                default:
                    break;
            }

        }, true);
    }

    isFileExplorerFocused() {
        const activeElement = document.activeElement;
        const filesPanel = document.querySelector('#files-panel');
        const fileTree = document.querySelector('#file-tree');

        const isInFilesPanel = activeElement && filesPanel && (
            filesPanel.contains(activeElement) || activeElement === filesPanel
        );

        const isInFileTree = activeElement && fileTree && (
            fileTree.contains(activeElement) || activeElement === fileTree
        );

        const isFileItem = activeElement && activeElement.hasAttribute('data-path');
        const result = isInFilesPanel || isInFileTree || isFileItem;
        return result;
    }



    findFileByPath(path: string) {
        return this.files.find(file => file.path === path);
    }

    loadFiles() {
        if (!this.hasWorkspace || !this.currentPath) {
            this.showEmptyState();
            return;
        }

        this.loadWorkspaceFiles();
    }

    showEmptyState() {
        const fileTree = document.querySelector('.file-tree');
        if (!fileTree) return;
        this._treeItemsByPath.clear();
        this._clearDragState(fileTree as HTMLElement);
        this.setupFileTreeEvents(fileTree as HTMLElement);

        fileTree.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-icon" data-ui-icon="folder"></div>
                <div class="empty-state-title">没有打开的文件夹</div>
                <div class="empty-state-subtitle">您还没有打开文件夹</div>
                <button class="empty-state-button" onclick="window.oicppApp.openFolder()">
                    打开文件夹
                </button>
            </div>
        `;

        if (window.uiIcons && typeof window.uiIcons.hydrate === 'function') {
            window.uiIcons.hydrate(fileTree as HTMLElement);
        }
    }

    _readDirectory(dirPath: string): Promise<FileItem[]> {
        if (!dirPath) return Promise.resolve([]);
        const existing = this._directoryReadRequests.get(dirPath);
        if (existing) return existing;

        let request;
        if (window.electronAPI?.readDirectory) {
            request = Promise.resolve().then(() => window.electronAPI.readDirectory(dirPath));
        } else if (window.electronIPC) {
            request = new Promise((resolve, reject) => {
                let settled = false;
                const cleanup = () => {
                    window.electronIPC.ipcRenderer?.removeListener?.('directory-read', onRead);
                    window.electronIPC.ipcRenderer?.removeListener?.('directory-read-error', onError);
                };
                const onRead = (_event: unknown, returnedPath: unknown, files: unknown) => {
                    if (settled || returnedPath !== dirPath) return;
                    settled = true;
                    cleanup();
                    resolve(Array.isArray(files) ? files : []);
                };
                const onError = (_event: unknown, returnedPath: unknown, error: unknown) => {
                    if (settled || returnedPath !== dirPath) return;
                    settled = true;
                    cleanup();
                    reject(new Error((error as string) || '读取目录失败'));
                };
                window.electronIPC.on('directory-read', onRead);
                window.electronIPC.on('directory-read-error', onError);
                try {
                    window.electronIPC.send('read-directory', dirPath);
                } catch (error) {
                    settled = true;
                    cleanup();
                    reject(error);
                }
            });
        } else {
            request = Promise.reject(new Error('Electron IPC 不可用'));
        }

        const tracked = Promise.resolve(request)
            .then(files => Array.isArray(files) ? files : [])
            .finally(() => {
                if (this._directoryReadRequests.get(dirPath) === tracked) {
                    this._directoryReadRequests.delete(dirPath);
                }
            });
        this._directoryReadRequests.set(dirPath, tracked);
        return tracked;
    }

    async loadWorkspaceFiles(): Promise<void> {
        logInfo('加载工作区文件:', this.currentPath);

        if (!this.currentPath) {
            this.showEmptyState();
            return;
        }

        const requestedPath = this.currentPath;
        await this._readDirectory(requestedPath)
            .then(files => {
                if (!this.hasWorkspace || this.currentPath !== requestedPath) return;
                this.files = files;
                this.renderFileTree();
            })
            .catch(error => {
                if (this.currentPath === requestedPath) {
                    logWarn('读取工作区文件失败:', (error as { message?: string })?.message || error);
                }
            });
    }
    setWorkspace(path: string | null) {
        this.currentPath = path as string;
        this.workspacePath = path as string;
        this.hasWorkspace = !!path;
        this.clearSelection();
        logInfo('设置工作区:', path, '状态:', this.hasWorkspace);
        this.loadFiles();

        if (window.sidebarManager) {
            window.sidebarManager.updateFileExplorerButtons();
        }

        // Report the workspace to the main process so external file opens don't
        // forcibly switch the workspace when one is already open.
        if (window.electronAPI && typeof window.electronAPI.reportWorkspacePath === 'function') {
            window.electronAPI.reportWorkspacePath(path as string);
        }
    }

    clearWorkspace() {
        this.currentPath = '';
        this.workspacePath = '';
        this.hasWorkspace = false;
        this.files = [];
        this.selectedFile = null;
        this.selectedFiles.clear();
        this.expandedFolders.clear();
        this.showEmptyState();

        if (window.sidebarManager) {
            window.sidebarManager.updateFileExplorerButtons();
        }

        // Notify the main process that no workspace is currently open.
        if (window.electronAPI && typeof window.electronAPI.reportWorkspacePath === 'function') {
            window.electronAPI.reportWorkspacePath('');
        }
    }

    renderFileTree() {
        const fileTree = document.querySelector('.file-tree');
        if (!fileTree) return;

        if (!this.hasWorkspace) {
            this.showEmptyState();
            return;
        }

        this._clearDragState(fileTree as HTMLElement);
        fileTree.innerHTML = '';
        this._treeItemsByPath.clear();
        const fragment = document.createDocumentFragment();
        this.files.forEach(file => {
            fragment.appendChild(this.createFileTreeItem(file));
        });
        fileTree.appendChild(fragment);

        this.setupFileTreeEvents(fileTree as HTMLElement);

        this.applySelectionStyles();

        try {
            const restorePromise = this._restoreExpandedFolders();
            if (restorePromise && typeof restorePromise.then === 'function') {
                restorePromise.then(() => this.applySelectionStyles()).catch((e) => logWarn('恢复展开状态失败', e));
            }
        } catch (e) { logWarn('恢复展开状态调度失败', e); }
    }

    async expandFolderSilent(item: HTMLElement | null, folder: { path?: string; name?: string; type?: string; children?: unknown[] }) {
        if (!item || !folder?.path) return;
        const arrow = item.querySelector('.tree-item-arrow');
        if (arrow) arrow.textContent = '▼';
        let next = item.nextElementSibling;
        while (next) {
            const p = next.dataset?.path;
            if (p && (p.startsWith(folder.path + '/') || p.startsWith(folder.path + '\\'))) return;
            if (!(p && p.startsWith(folder.path))) break;
            next = next.nextElementSibling;
        }
        try {
            const files = await this._readDirectory(folder.path);
            if (!item.isConnected || !this.expandedFolders.has(folder.path)) return;
            this.insertChildItems(item, files, folder.path);
        } catch (error) {
            logWarn('恢复展开目录失败:', folder.path, (error as { message?: string })?.message || error);
        }
    }

    async _restoreExpandedFolders() {
        if (!this.expandedFolders || this.expandedFolders.size === 0) return;
        const fileTree = document.querySelector('.file-tree');
        if (!fileTree) return;
        const paths = Array.from(this.expandedFolders).sort((a, b) => a.length - b.length);
        for (const path of paths) {
            let item = this._queryItemByPath(path, fileTree);
            if (!item) {
                for (let i = 0; i < 5 && !item; i++) {
                    await new Promise(r => setTimeout(r, 80));
                    item = this._queryItemByPath(path, fileTree);
                }
            }
            if (item && item.dataset.type === 'folder') {
                await this.expandFolderSilent(item, { path, type: 'folder' });
            }
        }
    }

    _queryItemByPath(path: string, root: Element | Document | null) {
        try {
            if (!root || !path) return null;
            const cached = this._treeItemsByPath.get(path);
            if (cached) {
                const isInRoot = root === cached || root.contains?.(cached);
                const isConnected = cached.isConnected === undefined ? isInRoot : cached.isConnected;
                if (isConnected && isInRoot) return cached;
                this._treeItemsByPath.delete(path);
            }
            const esc = (s: string) => { if (typeof window.CSS?.escape === 'function') return CSS.escape(s); return s.replace(/["\\]/g, m => '\\' + m); };
            const selector = `.tree-item[data-path="${esc(path)}"]`;
            const el = root.querySelector?.(selector);
            if (el) {
                this._treeItemsByPath.set(path, el as HTMLElement);
                return el as HTMLElement;
            }
            const fallback = Array.from(root.querySelectorAll('.tree-item')).find(n => n.dataset?.path === path) || null;
            if (fallback) this._treeItemsByPath.set(path, fallback as HTMLElement);
            return fallback as HTMLElement;
        } catch (_) { return null; }
    }

    getSelectedFilesArray(): FileItem[] {
        return Array.from(this.selectedFiles.values());
    }

    getPrimarySelection(): FileItem | null {
        const selected = this.getSelectedFilesArray();
        if (selected.length) return selected[selected.length - 1];
        return null;
    }

    isFileSelected(path: string): boolean {
        return !!(path && this.selectedFiles.has(path));
    }

    getActionSelection(targetFile: FileItem | null): FileItem[] {
        const selected = this.getSelectedFilesArray();
        if (selected.length > 1 && targetFile && this.isFileSelected(targetFile.path)) {
            return selected;
        }
        if (!targetFile && selected.length > 0) {
            return selected;
        }
        if (targetFile) {
            return [targetFile];
        }
        if (selected.length === 1) {
            return selected;
        }
        return [];
    }

    applySelectionStyles() {
        try {
            const selectedPaths = new Set(this.selectedFiles.keys());
            const fileTree = document.querySelector('.file-tree');
            if (!fileTree) return;
            fileTree.querySelectorAll('.tree-item').forEach(item => {
                const itemPath = item.dataset?.path;
                const isSelected = itemPath != null && selectedPaths.has(itemPath);
                item.classList.toggle('selected', isSelected);
            });
        } catch (error) {
            logWarn('应用多选样式失败', error);
        }
    }

    async refreshFolder(path: string) {
        try {
            if (!path || !this.expandedFolders.has(path)) return;
            const fileTree = document.querySelector('.file-tree');
            const item = this._queryItemByPath(path, fileTree);
            if (!item) return;
            const files = await this._readDirectory(path);
            if (!item.isConnected || !this.expandedFolders.has(path)) return;
            this.removeChildItems(item, path);
            this.insertChildItems(item, files, path);
        } catch (e) { logWarn('refreshFolder 失败', e); }
    }

    setupFileTreeEvents(fileTree: HTMLElement) {
        if (!fileTree || fileTree.__oicppFileTreeEventsBound) return;
        fileTree.__oicppFileTreeEventsBound = true;

        const getItem = (event: MouseEvent) => {
            const item = event.target?.closest?.('.tree-item');
            return item && fileTree.contains(item) ? item as HTMLElement : null;
        };
        const activate = (event: MouseEvent, doubleClick = false) => {
            const item = getItem(event);
            if (!item) {
                if (!doubleClick && event.target === fileTree) this.clearSelection();
                return;
            }
            const file = item.__oicppFile as FileItem;
            if (!file) return;
            event.stopPropagation();
            if (doubleClick && (event.ctrlKey || event.metaKey)) return;
            const toggle = !doubleClick && (event.ctrlKey || event.metaKey);
            this.selectFile(file, { toggle });
            if (toggle) return;

            if (file.type === 'folder') {
                this.toggleFolder(item, file);
            } else if (file.type === 'file') {
                this.openFile(file);
                setTimeout(() => this.refocusSelectedFile(), 10);
            }
        };

        fileTree.addEventListener('click', activate);
        fileTree.addEventListener('dblclick', (event: MouseEvent) => activate(event, true));

        fileTree.addEventListener('contextmenu', (event: MouseEvent) => {
            const item = getItem(event);
            if (!item) {
                if (event.target === fileTree) {
                    event.preventDefault();
                    this.clearSelection();
                    this.showEmptyAreaContextMenu(event);
                }
                return;
            }
            const file = item.__oicppFile as FileItem;
            if (!file) return;
            event.preventDefault();
            event.stopPropagation();
            if (!this.isFileSelected(file.path)) this.selectFile(file);
            this.showContextMenu(event, file);
        });

        fileTree.addEventListener('dragstart', (event: DragEvent) => {
            const item = getItem(event);
            const file = item?.__oicppFile as FileItem | undefined;
            if (file) this.handleDragStart(event, file);
        });

        this.setupDragAndDrop(fileTree);
    }

    createFileTreeItem(file: FileItem, level = 0): HTMLElement {
        const item = document.createElement('div');
        item.className = 'tree-item';
        Object.assign(item.dataset, { path: file.path });
        item.__oicppFile = file;
        this._treeItemsByPath.set(file.path, item);
        if (file.type === 'folder') {
            Object.assign(item.dataset, { type: 'folder' });
        } else {
            const ext = (file.extension || '').toLowerCase();
            Object.assign(item.dataset, { type: ext ? ext.replace(/^\./, '') : 'file' });
        }
        item.style.paddingLeft = `${level * 16 + 8}px`;

        const content = document.createElement('div');
        content.className = 'tree-item-content';

        if (file.type === 'folder') {
            const arrow = document.createElement('span');
            arrow.className = 'tree-item-arrow';
            arrow.textContent = '▶';
            content.appendChild(arrow);
        }

        const icon = document.createElement('span');
        icon.className = 'tree-item-icon';
        const iconName = this.getFileIcon(file);
        if (window.uiIcons && typeof window.uiIcons.svg === 'function') {
            icon.innerHTML = window.uiIcons.svg(iconName);
        } else {
            icon.textContent = '';
        }

        const label = document.createElement('span');
        label.className = 'tree-item-label';
        label.textContent = file.name;

        content.appendChild(icon);
        content.appendChild(label);
        item.appendChild(content);
        content.draggable = true;


        return item;
    }

    getFileIcon(file: { type?: string; name?: string; extension?: string }) {
        if (file.type === 'folder') {
            return 'folder';
        }

        const ext = (file.extension || '').toLowerCase();
        switch (ext) {
            case '.cpp':
            case '.cc':
            case '.cxx':
            case '.c':
                return 'fileCode';
            case '.h':
            case '.hpp':
                return 'fileHeader';
            case '.md':
                return 'fileMarkdown';
            case '.txt':
                return 'fileText';
            case '.pdf':
                return 'filePdf';
            case '.json':
                return 'fileJson';
            case '.in':
                return 'fileIn';
            case '.out':
                return 'fileOut';
            case '.ans':
                return 'check';
            default:
                return 'file';
        }
    }


    async toggleFolder(item: HTMLElement, folder: FileItem) {
        const arrow = item.querySelector('.tree-item-arrow');
        const isExpanded = this.expandedFolders.has(folder.path);

        if (isExpanded) {
            (arrow as HTMLElement).textContent = '▶';
            this.expandedFolders.delete(folder.path);
            this.removeChildItems(item, folder.path);
        } else {
            (arrow as HTMLElement).textContent = '▼';
            this.expandedFolders.add(folder.path);
            try {
                const files = await this._readDirectory(folder.path);
                if (!item.isConnected || !this.expandedFolders.has(folder.path)) return;
                this.insertChildItems(item, files, folder.path);
            } catch (error) {
                logWarn('展开目录失败:', folder.path, (error as { message?: string })?.message || error);
            }
        }

    }
    removeChildItems(parentItem: HTMLElement, parentPath: string) {
        let nextSibling = parentItem.nextElementSibling;
        const toRemove: Element[] = [];

        while (nextSibling) {
            const itemPath = nextSibling.dataset.path;
            if (itemPath && (itemPath.startsWith(parentPath + '/') || itemPath.startsWith(parentPath + '\\'))) {
                toRemove.push(nextSibling);
                this._treeItemsByPath.delete(itemPath);
                if (nextSibling.dataset.type === 'folder') {
                    this.expandedFolders.delete(itemPath);
                }
                nextSibling = nextSibling.nextElementSibling;
            } else {
                break;
            }
        }

        toRemove.forEach(item => item.remove());
    }

    insertChildItems(parentItem: HTMLElement, files: FileItem[], parentPath: string) {
        const currentLevel = this.getItemLevel(parentItem);

        const existingChildren: Element[] = [];
        let nextSibling = parentItem.nextElementSibling;
        while (nextSibling) {
            const itemPath = nextSibling.dataset.path;
            if (itemPath && (itemPath.startsWith(parentPath + '/') || itemPath.startsWith(parentPath + '\\'))) {
                existingChildren.push(nextSibling);
                nextSibling = nextSibling.nextElementSibling;
            } else {
                break;
            }
        }

        if (existingChildren.length > 0) {
            logInfo('检测到重复渲染，跳过插入子项:', parentPath);
            return;
        }

        const fragment = document.createDocumentFragment();
        files.forEach(subFile => {
            const subItem = this.createFileTreeItem(subFile, currentLevel + 1);
            fragment.appendChild(subItem);
        });
        parentItem.parentNode?.insertBefore(fragment, parentItem.nextElementSibling);
    }

    getItemLevel(item: HTMLElement): number {
        const paddingLeft = parseInt(item.style.paddingLeft) || 8;
        return Math.floor((paddingLeft - 8) / 16);
    }

    showContextMenu(event: MouseEvent, file: { name?: string; path?: string; type?: string }) {
        this.hideContextMenu();

        const menu = document.createElement('div');
        menu.className = 'context-menu';
        menu.style.position = 'fixed';
        menu.style.zIndex = '10000';

        const menuItems = this.getContextMenuItems(file as FileItem);
        menuItems.forEach(menuItem => {
            const item = document.createElement('div');
            item.className = 'context-menu-item';
            item.textContent = menuItem.label;
            item.addEventListener('click', () => {
                menuItem.action();
                this.hideContextMenu();
            });
            menu.appendChild(item);
        });

        document.body.appendChild(menu);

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

        left = Math.max(10, left);
        top = Math.max(10, top);

        menu.style.left = left + 'px';
        menu.style.top = top + 'px';

        const hideMenu = (e: Event) => {
            if (!menu.contains(e.target as Node | null)) {
                this.hideContextMenu();
                document.removeEventListener('click', hideMenu);
            }
        };

        setTimeout(() => {
            document.addEventListener('click', hideMenu);
        }, 0);
    }

    getContextMenuItems(file: FileItem) {
        const items: { label: string; action: () => void }[] = [];

        if (file.type === 'file') {
            items.push({ label: '打开', action: () => this.openFile(file) });
            const compareTargets = this.getActionSelection(file).filter(f => f?.type === 'file');
            if (compareTargets.length === 2) {
                items.push({ label: '对比文件差异', action: () => this.compareFiles(compareTargets) });
            }
            items.push({ label: '重命名', action: () => this.renameFile(file) });
            items.push({ label: '复制', action: () => this.copyFile(this.getActionSelection(file)) });
            items.push({ label: '剪切', action: () => this.cutFile(this.getActionSelection(file)) });
            items.push({ label: '删除', action: () => this.deleteFiles(this.getActionSelection(file)) });
            items.push({ label: '在资源管理器中显示', action: () => this.openInSystemExplorer(file) });
        } else {
            items.push({ label: '新建文件', action: () => this.createNewFileInFolder(file) });
            items.push({ label: '新建文件夹', action: () => this.createNewFolderInFolder(file) });
            items.push({ label: '重命名', action: () => this.renameFile(file) });
            items.push({ label: '复制', action: () => this.copyFile(this.getActionSelection(file)) });
            items.push({ label: '剪切', action: () => this.cutFile(this.getActionSelection(file)) });
            items.push({ label: '删除', action: () => this.deleteFiles(this.getActionSelection(file)) });
            items.push({ label: '在资源管理器中打开', action: () => this.openInSystemExplorer(file) });
        }

        if (this.clipboard) {
            items.push({ label: '粘贴', action: () => this.pasteFile(file) });
        }

        return items;
    }

    hideContextMenu() {
        const menus = document.querySelectorAll('.context-menu');
        menus.forEach(menu => {
            menu.remove();
        });
    }

    showEmptyAreaContextMenu(event: MouseEvent) {
        if (!this.hasWorkspace) {
            return;
        }

        this.hideContextMenu();

        const menu = document.createElement('div');
        menu.className = 'context-menu';
        menu.style.position = 'fixed';
        menu.style.zIndex = '10000';

        const menuItems = this.getEmptyAreaContextMenuItems();
        menuItems.forEach(menuItem => {
            const item = document.createElement('div');
            item.className = 'context-menu-item';

            if (menuItem.label === '---') {
                item.setAttribute('data-separator', 'true');
                item.textContent = '';
            } else {
                item.textContent = menuItem.label;
                item.addEventListener('click', () => {
                    menuItem.action();
                    this.hideContextMenu();
                });
            }

            menu.appendChild(item);
        });

        document.body.appendChild(menu);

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

        left = Math.max(10, left);
        top = Math.max(10, top);

        menu.style.left = left + 'px';
        menu.style.top = top + 'px';

        const hideMenu = (e: Event) => {
            if (!menu.contains(e.target as Node | null)) {
                this.hideContextMenu();
                document.removeEventListener('click', hideMenu);
            }
        };

        setTimeout(() => {
            document.addEventListener('click', hideMenu);
        }, 0);
    }

    getEmptyAreaContextMenuItems() {
        const items: { label: string; action: () => void }[] = [];

        items.push({ label: '新建文件', action: () => this.createNewFile() });

        items.push({ label: '新建文件夹', action: () => this.createNewFolder() });

        items.push({ label: '---', action: () => { } });

        items.push({ label: '刷新', action: () => this.refresh() });

        if (this.workspacePath || this.currentPath) {
            items.push({ label: '在资源管理器中打开工作区', action: () => this.openWorkspaceInExplorer() });
        }

        if (this.clipboard) {
            items.push({ label: '粘贴', action: () => this.pasteFile() });
        }

        return items;
    }

    copyFile(fileOrFiles: FileItem | FileItem[]) {
        const files = Array.isArray(fileOrFiles)
            ? fileOrFiles.filter(f => f?.path)
            : (fileOrFiles ? [fileOrFiles] : []);
        if (!files.length) {
            logWarn('copyFile 调用时未提供有效文件');
            return;
        }

        this.clipboard = { files, operation: 'copy' };
        logInfo('复制文件:', files.map(f => f.name));
    }

    openInSystemExplorer(target: FileItem | string) {
        try {
            if (!target || !(target as FileItem).path) {
                logWarn('openInSystemExplorer: 无有效目标');
                return;
            }
            const isFolder = (target as FileItem).type === 'folder';
            const path = (target as FileItem).path;
            if (isFolder) {
                if (window.electronAPI?.openPath) {
                    window.electronAPI.openPath(path);
                } else if (window.electron?.shell?.openPath) {
                    window.electron.shell.openPath(path);
                } else if (window.electron?.shell?.showItemInFolder) {
                    window.electron.shell.showItemInFolder(path);
                }
            } else {
                if (window.electronAPI?.openPath) {
                    window.electronAPI.openPath(path, { reveal: true });
                } else if (window.electron?.shell?.showItemInFolder) {
                    window.electron.shell.showItemInFolder(path);
                } else if (window.electron?.shell?.openPath) {
                    window.electron.shell.openPath(path);
                }
            }
        } catch (error) {
            logWarn('打开资源管理器失败:', error);
        }
    }

    openWorkspaceInExplorer() {
        try {
            const root = this.workspacePath || this.currentPath;
            if (!root) {
                logWarn('openWorkspaceInExplorer: 当前无工作区路径');
                return;
            }
            if (window.electronAPI?.openPath) {
                window.electronAPI.openPath(root);
            } else if (window.electron?.shell?.openPath) {
                window.electron.shell.openPath(root);
            } else if (window.electron?.shell?.showItemInFolder) {
                window.electron.shell.showItemInFolder(root);
            }
        } catch (error) {
            logWarn('打开工作区所在目录失败:', error);
        }
    }

    cutFile(fileOrFiles: FileItem | FileItem[]) {
        const files = Array.isArray(fileOrFiles)
            ? fileOrFiles.filter(f => f?.path)
            : (fileOrFiles ? [fileOrFiles] : []);
        if (!files.length) {
            logWarn('cutFile 调用时未提供有效文件');
            return;
        }

        this.clipboard = { files, operation: 'cut' };
        logInfo('剪切文件:', files.map(f => f.name));
    }



    getPasteTargetFolder(): FileItem | null {
        const selected = this.getSelectedFilesArray();
        for (let i = selected.length - 1; i >= 0; i--) {
            if (selected[i]?.type === 'folder') {
                return selected[i];
            }
        }
        if (this.currentPath) {
            return { path: this.currentPath, name: '', type: 'folder' };
        }
        return null;
    }

    pasteFile(targetFolder: FileItem | null = null) {
        if (!this.clipboard) {
            logWarn('尝试粘贴但剪贴板为空');
            return;
        }
        if (!this.hasWorkspace || !this.currentPath) {
            logWarn('尝试粘贴但当前没有有效工作区');
            return;
        }

        if (!targetFolder) {
            targetFolder = this.getPasteTargetFolder();
            logInfo('未提供 targetFolder，自动推断为:', targetFolder);
        }

        if (!targetFolder || !targetFolder.path) {
            logError('粘贴失败：无法确定目标文件夹', targetFolder);
            return;
        }

        const targetPath = targetFolder.type === 'folder' ? targetFolder.path : this.currentPath;
        logInfo('粘贴文件到:', targetPath);
        logInfo('粘贴的文件:', this.clipboard.files.map(f => f.name));
        logInfo('操作类型:', this.clipboard.operation);

        if (window.electronIPC) {
            this.clipboard.files.forEach(file => {
                const operation = this.clipboard?.operation;
                const normPath = (p: unknown): string => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
                const srcNorm = normPath(file.path);
                const tgtNorm = normPath(targetPath);
                // 复制/移动到自身或其子目录会无限递归（目录会在遍历时把新建的目标也读进来）。
                if (file.type === 'folder' && (tgtNorm === srcNorm || tgtNorm.startsWith(srcNorm + '/'))) {
                    this.showError('不能把文件夹粘贴到自身或其子目录');
                    return;
                }
                window.electronIPC.send('paste-file', file.path, targetPath, operation);

                const handleFilePasted = async (event: unknown, sourcePath: unknown, destPath: unknown, operation: unknown, error: unknown) => {
                    if (sourcePath === file.path) {
                        if (error) {
                            logError(`${operation === 'copy' ? '复制' : '移动'}文件失败:`, file.name, error);
                            this.showError(`${operation === 'copy' ? '复制' : '移动'}失败: ${error}`);
                        } else {
                            logInfo(`文件${operation === 'copy' ? '复制' : '移动'}成功:`, file.name, '->', destPath);

                            if (operation === 'cut' && window.tabManager) {
                                try {
                                    if (file.type === 'folder') {
                                        window.tabManager.updateTabPathsUnderDirectory?.(sourcePath as string, destPath as string);
                                    } else {
                                        window.tabManager.updateTabPathBySource(sourcePath as string, destPath as string);
                                    }
                                } catch (e) { logWarn('更新标签页路径失败:', e); }
                            }

                            if (operation === 'cut') {
                                try {
                                    const samplePanel = window.sidebarManager?.panels?.samples as SampleTester | undefined;
                                    if (samplePanel && typeof samplePanel.handleFileRenamed === 'function') {
                                        await samplePanel.handleFileRenamed(sourcePath as string, destPath as string);
                                    }
                                } catch (e) {
                                    logWarn('[文件管理器] 粘贴移动后同步样例配置失败:', e);
                                }
                            }
                        }
                        window.electronIPC.ipcRenderer.removeListener('file-pasted', handleFilePasted);
                    }
                };

                window.electronIPC.on('file-pasted', handleFilePasted);
            });

            setTimeout(() => this.refresh(), 1000);
        } else {
            this.showError('文件粘贴功能需要在完整应用环境中运行');
        }

        if (this.clipboard.operation === 'cut') {
            this.clipboard = null;
        }
    }

    async renameFile(file: FileItem) {
        try {
            const name = file?.name || '';
            let selectStart = 0;
            let selectEnd = name.length;
            if (file?.type !== 'folder') {
                const lastDot = name.lastIndexOf('.');
                if (lastDot > 0) {
                    selectEnd = lastDot;
                }
            }
            const dm = window.dialogManager || (typeof dialogManager !== 'undefined' ? (dialogManager as NonNullable<typeof window.dialogManager>) : null);
            if (!dm || typeof dm.showInputDialog !== 'function') {
                this.showError('对话框不可用，无法重命名');
                return;
            }
            const newName = await dm.showInputDialog('重命名', name, '请输入新名称', {
                selectStart,
                selectEnd
            });
            const trimmedName = typeof newName === 'string' ? newName.trim() : newName;
            if (trimmedName && trimmedName !== file.name) {
                // Validate the new name before sending to backend
                const validation = this.validateFileName(trimmedName);
                if (!validation.valid) {
                    this.showError(validation.error);
                    logWarn('重命名文件失败 - 非法名称:', newName, '-', validation.error);
                    return;
                }

                logInfo('重命名文件:', file.name, '->', trimmedName);

                if (window.electronIPC) {
                    window.electronIPC.send('rename-file', file.path, trimmedName);

                    const handleRenameResult = (event: unknown, oldPath: unknown, newPath: unknown, error: unknown) => {
                        if (oldPath === file.path) {
                            if (error) {
                                logError('重命名文件失败:', error);
                                this.showError(`重命名失败: ${error}`);
                            } else {
                                logInfo('文件重命名成功:', oldPath, '->', newPath);
                                this.refresh();

                                if (window.tabManager) {
                                    if (file.type === 'folder') {
                                        window.tabManager.updateTabPathsUnderDirectory?.(oldPath as string, newPath as string);
                                    } else {
                                        const sep = (newPath as string).includes('\\') ? '\\' : '/';
                                        const newTitle = (newPath as string).substring((newPath as string).lastIndexOf(sep) + 1);
                                        // Keep the tab title, file path, and editor path in one update.
                                        try { window.tabManager.updateTabPathBySource(oldPath as string, newPath as string, newTitle); } catch (_) { }
                                    }
                                }

                                try {
                                    const samplePanel = window.sidebarManager?.panels?.samples as SampleTester | undefined;
                                    if (samplePanel && typeof samplePanel.handleFileRenamed === 'function') {
                                        samplePanel.handleFileRenamed(oldPath as string, newPath as string);
                                    }
                                } catch (e) {
                                    logWarn('[文件管理器] 同步样例配置失败:', e);
                                }
                            }
                            window.electronIPC.ipcRenderer.removeListener('file-renamed', handleRenameResult);
                        }
                    };

                    window.electronIPC.on('file-renamed', handleRenameResult);
                } else {
                    this.showError('文件重命名功能需要在完整应用环境中运行');
                }
            }
        } catch (error) {
            logError('重命名文件时出错:', error);
        }
    }

    handleDragStart(event: DragEvent, file: FileItem) {
        const filesToDrag = this.getActionSelection(file);
        const dragData = {
            files: filesToDrag.length ? filesToDrag : [file],
            action: 'move'
        };
        (event.dataTransfer as DataTransfer).setData('text/plain', JSON.stringify(dragData));
        (event.dataTransfer as DataTransfer).effectAllowed = 'move';

        dragData.files.forEach((f) => {
            const dragItem = this._queryItemByPath(f.path, document);
            if (dragItem) {
                dragItem.classList.add('dragging');
                this._draggingItems.add(dragItem);
            }
        });

        logInfo('开始拖拽:', dragData.files.map(f => f.name));
    }

    _clearDraggingItems() {
        for (const item of this._draggingItems) {
            item?.classList.remove('dragging');
        }
        this._draggingItems.clear();
    }

    _applyDragHover(fileTree: HTMLElement) {
        const target = this._pendingDragOverTarget;
        const nextItem = target?.dataset?.type === 'folder' && fileTree.contains(target) ? target : null;
        if (this._dragOverItem !== nextItem) {
            this._dragOverItem?.classList.remove('drag-over');
            nextItem?.classList.add('drag-over');
            this._dragOverItem = nextItem;
        }
        fileTree.classList.toggle('drag-over-root', this._pendingDragOverRoot && !nextItem);
    }

    _scheduleDragHover(fileTree: HTMLElement, targetItem: HTMLElement | null) {
        this._pendingDragOverTarget = targetItem;
        this._pendingDragOverRoot = !targetItem;
        if (this._dragHoverFrame !== null) return;
        const requestFrame = typeof window.requestAnimationFrame === 'function'
            ? window.requestAnimationFrame.bind(window)
            : (callback: () => void) => setTimeout(callback, 0);
        this._dragHoverFrame = requestFrame(() => {
            this._dragHoverFrame = null;
            this._applyDragHover(fileTree);
        }) as number;
    }

    _clearDragIndicators(fileTree: HTMLElement) {
        if (this._dragHoverFrame !== null) {
            if (typeof window.cancelAnimationFrame === 'function') {
                window.cancelAnimationFrame(this._dragHoverFrame);
            } else {
                clearTimeout(this._dragHoverFrame);
            }
            this._dragHoverFrame = null;
        }
        this._dragOverItem?.classList.remove('drag-over');
        this._dragOverItem = null;
        this._pendingDragOverTarget = null;
        this._pendingDragOverRoot = false;
        fileTree?.classList.remove('drag-over-root');
    }

    _clearDragState(fileTree: HTMLElement) {
        this._clearDragIndicators(fileTree);
        this._clearDraggingItems();
        this.isDragging = false;
    }
    setupDragAndDrop(fileTree: HTMLElement) {
        if (!fileTree || fileTree.__oicppDragAndDropBound) return;
        fileTree.__oicppDragAndDropBound = true;

        fileTree.addEventListener('dragover', (e) => {
            e.preventDefault();
            (e.dataTransfer as DataTransfer).dropEffect = 'move';
            const targetItem = e.target?.closest?.('.tree-item');
            this._scheduleDragHover(fileTree, targetItem && fileTree.contains(targetItem) ? (targetItem as HTMLElement) : null);
        });

        fileTree.addEventListener('dragleave', (e) => {
            if (!fileTree.contains(e.relatedTarget as Node | null)) this._clearDragIndicators(fileTree);
        });

        fileTree.addEventListener('drop', (e) => {
            e.preventDefault();
            e.stopPropagation();

            if (this.isDragging) {
                logInfo('拖拽操作正在进行中，忽略重复事件');
                return;
            }

            this.isDragging = true;

            this._clearDragIndicators(fileTree);
            this._clearDraggingItems();

            try {
                const dragData = JSON.parse((e.dataTransfer as DataTransfer).getData('text/plain'));
                const targetItem = (e.target as HTMLElement).closest('.tree-item');

                let targetPath;
                if (targetItem) {
                    const targetType = targetItem.dataset.type;
                    if (targetType === 'folder') {
                        targetPath = targetItem.dataset.path;
                    } else {
                        const itemPath = targetItem.dataset.path;
                        const lastSeparator = Math.max(itemPath.lastIndexOf('\\'), itemPath.lastIndexOf('/'));
                        targetPath = itemPath.substring(0, lastSeparator);
                    }
                } else {
                    targetPath = this.currentPath;
                }

                this.moveFiles(dragData.files, targetPath).finally(() => {
                    this.isDragging = false;
                });

            } catch (error) {
                logError('处理拖拽数据时出错:', error);
                this.isDragging = false;
            }
        });

        fileTree.addEventListener('dragend', (e) => {
            this._clearDragState(fileTree);
        });
    }

    async moveFiles(files: FileItem[], targetPath: string) {
        logInfo('移动文件:', files.map(f => f.name), '到:', targetPath);

        if (!window.electronIPC) {
            logError('Electron IPC 不可用');
            return;
        }

        try {
            const norm = (p: unknown) => {
                const normalized = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
                return navigator.platform?.toLowerCase().includes('win') ? normalized.toLowerCase() : normalized;
            };
            const separator = targetPath.includes('\\') ? '\\' : '/';
            const moves = files.map(file => ({
                file,
                newPath: targetPath.replace(/[\\/]+$/, '') + separator + file.name
            })).filter(({ file, newPath }) => norm(file.path) !== norm(newPath));

            for (const { file, newPath } of moves) {
                if (file.type === 'folder' && norm(newPath).startsWith(norm(file.path) + '/')) {
                    this.showError('不能把文件夹移动到自身或其子目录');
                    return;
                }

                const exists = await window.electronIPC.invoke('check-file-exists', newPath);
                const destination = norm(newPath);
                const openTarget = Array.from(window.tabManager?.tabs?.values() || []).some(tab => {
                    const tabPath = norm(tab.filePath);
                    return tabPath === destination || (file.type === 'folder' && tabPath.startsWith(destination + '/'));
                });
                if (openTarget) {
                    this.showError('目标位置存在已打开的文件，请先关闭相应标签页再移动');
                    return;
                }

                if (exists) {
                    const shouldOverwrite = await this.confirmOperation('覆盖文件确认', `文件 "${file.name}" 已存在于目标位置。是否要覆盖？`);
                    if (!shouldOverwrite) {
                        logInfo('用户取消了文件移动操作');
                        return;
                    }
                }
            }

            for (const { file, newPath } of moves) {
                logInfo(`移动文件: ${file.path} -> ${newPath}`);

                await new Promise((resolve, reject) => {
                    let resolved = false;

                    const successHandler = async (event: unknown, oldPath: unknown, movedNewPath: unknown) => {
                        if (oldPath === file.path && movedNewPath === newPath && !resolved) {
                            resolved = true;
                            window.electronIPC.ipcRenderer.removeListener('file-moved', successHandler);
                            window.electronIPC.ipcRenderer.removeListener('file-move-error', errorHandler);
                            logInfo(`文件移动成功: ${oldPath} -> ${movedNewPath}`);
                            try {
                                if (file.type === 'folder') {
                                    window.tabManager?.updateTabPathsUnderDirectory?.(oldPath as string, movedNewPath as string);
                                } else {
                                    window.tabManager?.updateTabPathBySource?.(oldPath as string, movedNewPath as string);
                                }
                            } catch (e) { logWarn('移动后更新标签页路径失败:', e); }
                            try {
                                const samplePanel = window.sidebarManager?.panels?.samples as SampleTester | undefined;
                                if (samplePanel && typeof samplePanel.handleFileRenamed === 'function') {
                                    await samplePanel.handleFileRenamed(oldPath, movedNewPath);
                                }
                            } catch (e) {
                                logWarn('[文件管理器] 拖拽移动后同步样例配置失败:', e);
                            }
                            resolve(undefined);
                        }
                    };

                    const errorHandler = (event: unknown, oldPath: unknown, error: unknown) => {
                        if (oldPath === file.path && !resolved) {
                            resolved = true;
                            window.electronIPC.ipcRenderer.removeListener('file-moved', successHandler);
                            window.electronIPC.ipcRenderer.removeListener('file-move-error', errorHandler);
                            logError(`文件移动失败: ${oldPath}, 错误: ${error}`);
                            reject(new Error(error as string));
                        }
                    };

                    window.electronIPC.ipcRenderer.on('file-moved', successHandler);
                    window.electronIPC.ipcRenderer.on('file-move-error', errorHandler);

                    window.electronIPC.send('move-file', file.path, newPath);
                });
            }

            this.refresh();
            logInfo('文件移动完成');

        } catch (error) {
            logError('移动文件时出错:', error);
            this.showError(`移动文件时出错: ${(error as { message?: string })?.message || error}`);
        }
    }

    selectFile(file: FileItem, options: { toggle?: boolean; append?: boolean; focus?: boolean } = {}) {
        const { toggle = false, append = false, focus = true } = options;
        if (!file || !file.path) return;

        if (!toggle && !append) {
            this.clearSelection();
        }

        const item = this._queryItemByPath(file.path, document);
        const alreadySelected = this.selectedFiles.has(file.path);

        if (toggle && alreadySelected) {
            this.selectedFiles.delete(file.path);
            if (item) item.classList.remove('selected');
        } else {
            this.selectedFiles.set(file.path, file);
            if (item) item.classList.add('selected');
        }

        this.selectedFile = this.getPrimarySelection();

        if (focus) {
            const target = (item || document.querySelector('#file-tree')) as HTMLElement | null;
            if (target) {
                target.setAttribute('tabindex', '0');
                target.focus();
            }
        }

        logInfo('选择文件:', file.name, '当前已选数量:', this.selectedFiles.size);
    }



    clearSelection() {
        const fileTree = document.querySelector('.file-tree');
        const selected = fileTree?.querySelectorAll('.tree-item.selected') || [];
        selected.forEach(item => item.classList.remove('selected'));
        this.selectedFiles.clear();
        this.selectedFile = null;
    }



    async openFile(file: FileItem) {
        if (file.type === 'file') {
            logInfo('打开文件:', file.name);

            try {
                const isPdf = typeof file.name === 'string' && file.name.toLowerCase().endsWith('.pdf');
                if (isPdf) {
                    if (window.tabManager?.openFile) {
                        await window.tabManager.openFile(file.name, '', false, { filePath: file.path, viewType: 'pdf' });
                    } else {
                        logWarn('tabManager不可用，无法打开PDF文件');
                    }
                    return;
                }

                if (window.electronAPI && window.electronAPI.readFileContent) {
                    const content = await window.electronAPI.readFileContent(file.path);
                    if (window.tabManager) {
                        window.tabManager.openFile(file.name, content, false, { filePath: file.path });
                    }
                } else {
                    logError('electronAPI不可用');
                    this.showError('无法读取文件: electronAPI不可用');
                }
            } catch (error) {
                logError('读取文件失败:', error);
                this.showError(`无法读取文件: ${(error as { message?: string })?.message || error}`);
            }
        }
    }

    async compareFiles(fileList: unknown) {
        const files = Array.isArray(fileList) ? fileList.filter(f => f && f.type === 'file' && f.path) : [];
        if (files.length !== 2) {
            logWarn('compareFiles 需要正好两个文件');
            return;
        }

        if (!window.tabManager || typeof window.tabManager.openDiff !== 'function') {
            this.showError('当前环境不支持文件对比');
            return;
        }

        try {
            await window.tabManager.openDiff(files);
        } catch (error) {
            logError('打开文件对比失败:', error);
            this.showError(`无法对比文件: ${(error as { message?: string })?.message || error}`);
        }
    }

    async createNewFile() {
        if (!this.hasWorkspace) {
            logInfo('没有工作区，无法创建文件');
            return;
        }

        try {
            let fileName: string | null;
            let attempts = 0;
            const maxAttempts = 10;
            let errorMessage = '';

            const computeDefaultName = async () => {
                let baseName = 'untitled';
                let ext = '.cpp';
                let candidate = baseName + ext;
                const sep = '/';
                let idx = 0;
                for (let i = 0; i < 100; i++) {
                    const checkPath = this.currentPath + sep + candidate;
                    const exists = await this.checkFileExists(checkPath);
                    if (!exists) return candidate;
                    idx++;
                    candidate = baseName + String(idx) + ext;
                }
                return 'untitled-' + Date.now() + ext;
            };

            let defaultName = await computeDefaultName();

            do {
                fileName = await window.dialogManager.showNewFileDialog(errorMessage, defaultName) as string | null;
                if (!fileName) {
                    return;
                }

                // Validate the file name for illegal characters
                const validation = this.validateFileName(fileName);
                if (!validation.valid) {
                    errorMessage = validation.error || '';
                    logWarn('文件创建失败 - 非法名称:', fileName, '-', validation.error);
                    attempts++;
                    continue;
                }

                try {
                    if (!this.hasFileExtension(fileName)) {
                        fileName = fileName + '.cpp';
                    }
                } catch (_) { }

                const filePath = this.currentPath + '/' + fileName;
                const fileExists = await this.checkFileExists(filePath);

                if (!fileExists) {
                    break;
                }

                errorMessage = `文件 "${fileName}" 已存在，请选择其他名称`;
                logWarn(errorMessage);
                attempts++;
                const m = fileName.match(/^(.*?)(\d+)(\.[^.]+)$/);
                if (m) {
                    defaultName = `${m[1]}${parseInt(m[2], 10) + 1}${m[3]}`;
                } else {
                    const dot = fileName.lastIndexOf('.');
                    if (dot > 0) {
                        defaultName = fileName.slice(0, dot) + '1' + fileName.slice(dot);
                    } else {
                        defaultName = fileName + '1';
                    }
                }

            } while (attempts < maxAttempts);

            if (attempts >= maxAttempts) {
                logError('创建文件失败：尝试次数过多');
                return;
            }

            if (fileName) {
                let defaultContent = '';
                const ext = fileName.substring(fileName.lastIndexOf('.')).toLowerCase();

                if (['.cpp', '.cc', '.cxx'].includes(ext)) {
                    try {
                        if (window.electronAPI && window.electronAPI.getAllSettings) {
                            const settings = await window.electronAPI.getAllSettings();
                            if (settings && settings.cppTemplate) {
                                defaultContent = String(settings.cppTemplate);
                            } else {
                                defaultContent = '';
                            }
                        }
                    } catch (error) {
                        logWarn('获取设置模板失败，新建空文件。', error);
                        defaultContent = '';
                    }
                }

                if (window.electronIPC) {
                    const filePath = this.currentPath + '/' + fileName;
                    logInfo('创建文件:', filePath);

                    window.electronIPC.send('create-file', filePath, defaultContent);

                    const handleFileCreated: { (event: unknown, createdPath: string, error: unknown): void; _handled: boolean } = Object.assign(
                        (event: unknown, createdPath: string, error: unknown) => {
                            if (!handleFileCreated._handled && createdPath && createdPath.startsWith(this.currentPath + '/')) {
                                handleFileCreated._handled = true;
                                if (error) {
                                    logError('创建文件失败:', error);
                                    this.showError(`创建文件失败: ${error}`);
                                } else {
                                    logInfo('文件创建成功:', createdPath);
                                    this.refresh();

                                    if (window.tabManager) {
                                        const createdName = createdPath.substring(createdPath.lastIndexOf('/') + 1).replace(/^.*\\/, '');
                                        window.tabManager.openFile(createdName, defaultContent, false, { filePath: createdPath });
                                    }
                                }
                                window.electronIPC.ipcRenderer.removeListener('file-created', handleFileCreated);
                            }
                        },
                        { _handled: false }
                    );

                    window.electronIPC.on('file-created', handleFileCreated);
                } else {
                    this.showError('文件创建功能需要在完整应用环境中运行');
                }
            }
        } catch (error) {
            logError('创建文件时出错:', error);
        }
    }

    async createNewFolder() {
        logInfo('创建新文件夹');

        if (!this.hasWorkspace) {
            logInfo('没有工作区，无法创建文件夹');
            return;
        }

        try {
            const folderName = await window.dialogManager.showNewFolderDialog();
            if (folderName) {
                // Validate the folder name before sending to backend
                const validation = this.validateFileName(folderName);
                if (!validation.valid) {
                    this.showError(validation.error);
                    logWarn('文件夹创建失败 - 非法名称:', folderName, '-', validation.error);
                    return;
                }

                if (window.electronIPC) {
                    const folderPath = this.currentPath + '/' + folderName;
                    window.electronIPC.send('create-folder', folderPath);

                    const handleFolderCreated = (event: unknown, createdPath: unknown, error: unknown) => {
                        if (createdPath && (createdPath as string).startsWith(this.currentPath)) {
                            if (error) {
                                logError('创建文件夹失败:', error);
                                this.showError(`创建文件夹失败: ${error}`);
                            } else {
                                logInfo('文件夹创建成功:', createdPath);
                                this.refresh();
                            }
                            window.electronIPC.ipcRenderer.removeListener('folder-created', handleFolderCreated);
                        }
                    };

                    window.electronIPC.on('folder-created', handleFolderCreated);
                } else {
                    this.showError('文件夹创建功能需要在完整应用环境中运行');
                }
            }
        } catch (error) {
            logError('创建文件夹时出错:', error);
        }
    }

    async createNewFileInFolder(folder: FileItem) {
        logInfo('在文件夹中创建新文件:', folder.name);

        try {
            const computeDefaultName = async () => {
                let baseName = 'untitled';
                let ext = '.cpp';
                let candidate = baseName + ext;
                for (let i = 0; i < 100; i++) {
                    const checkPath = folder.path + '/' + candidate;
                    const exists = await this.checkFileExists(checkPath);
                    if (!exists) return candidate;
                    candidate = baseName + String(i + 1) + ext;
                }
                return 'untitled-' + Date.now() + ext;
            };
            const defaultName = await computeDefaultName();

            let fileName = await window.dialogManager.showNewFileDialog('', defaultName);
            if (fileName) {
                // Validate the file name before sending to backend
                const validation = this.validateFileName(fileName);
                if (!validation.valid) {
                    this.showError(validation.error);
                    logWarn('文件创建失败 - 非法名称:', fileName, '-', validation.error);
                    return;
                }

                try {
                    if (!this.hasFileExtension(fileName)) {
                        fileName = fileName + '.cpp';
                    }
                } catch (_) { }
                let defaultContent = '';
                try {
                    const ext = (fileName as string).substring((fileName as string).lastIndexOf('.')).toLowerCase();
                    if (['.cpp', '.cc', '.cxx', '.c', '.hpp', '.h'].includes(ext)) {
                        if (window.electronAPI && window.electronAPI.getAllSettings) {
                            const settings = await window.electronAPI.getAllSettings();
                            if (settings && settings.cppTemplate) {
                                defaultContent = String(settings.cppTemplate);
                            }
                        }
                        if (!defaultContent) {
                            defaultContent = '';
                        }
                    }
                } catch (e) { logWarn('获取模板失败, 使用默认空内容', e); }

                if (window.electronIPC) {
                    const filePath = folder.path + '/' + fileName;
                    window.electronIPC.send('create-file', filePath, defaultContent);

                    const handleFileCreated = (event: unknown, createdPath: string, error: unknown) => {
                        if (createdPath === filePath) {
                            if (error) {
                                logError('创建文件失败:', error);
                                this.showError(`创建文件失败: ${error}`);
                            } else {
                                logInfo('在文件夹', folder.name, '中创建文件:', fileName);
                                this.refresh();
                                if (window.tabManager) {
                                    window.tabManager.openFile(fileName as string, defaultContent, false, { filePath: createdPath });
                                }
                            }
                            window.electronIPC.ipcRenderer.removeListener('file-created', handleFileCreated);
                        }
                    };

                    window.electronIPC.on('file-created', handleFileCreated);
                } else {
                    this.showError('文件创建功能需要在完整应用环境中运行');
                }
            }
        } catch (error) {
            logError('在文件夹中创建文件时出错:', error);
        }
    }

    async createNewFolderInFolder(parentFolder: FileItem) {
        logInfo('在文件夹中创建新文件夹:', parentFolder.name);

        try {
            const folderName = await window.dialogManager.showNewFolderDialog();
            if (folderName) {
                // Validate the folder name before sending to backend
                const validation = this.validateFileName(folderName);
                if (!validation.valid) {
                    this.showError(validation.error);
                    logWarn('文件夹创建失败 - 非法名称:', folderName, '-', validation.error);
                    return;
                }

                if (window.electronIPC) {
                    const folderPath = parentFolder.path + '/' + folderName;
                    window.electronIPC.send('create-folder', folderPath);

                    const handleFolderCreated = (event: unknown, createdPath: unknown, error: unknown) => {
                        if (createdPath === folderPath) {
                            if (error) {
                                logError('创建文件夹失败:', error);
                                this.showError(`创建文件夹失败: ${error}`);
                            } else {
                                logInfo('在文件夹', parentFolder.name, '中创建文件夹:', folderName);
                                this.refresh();
                            }
                            window.electronIPC.ipcRenderer.removeListener('folder-created', handleFolderCreated);
                        }
                    };

                    window.electronIPC.on('folder-created', handleFolderCreated);
                } else {
                    this.showError('文件夹创建功能需要在完整应用环境中运行');
                }
            }
        } catch (error) {
            logError('在文件夹中创建文件夹时出错:', error);
        }
    }

    refresh() {
        logInfo('刷新文件管理器');
        this.loadFiles();
    }

    async checkFileExists(filePath: string) {
        try {
            if (window.electronAPI && window.electronAPI.checkFileExists) {
                return await window.electronAPI.checkFileExists(filePath);
            }
            return this.findFileByPath(filePath) !== null;
        } catch (error) {
            logError('检查文件是否存在时出错:', error);
            return false;
        }
    }

    async deleteFiles(files: FileItem[]): Promise<void> {
        const validFiles = Array.isArray(files) ? files.filter(f => f?.path) : [];
        const uniqueFiles: FileItem[] = [];
        const seen = new Set();
        for (const f of validFiles) {
            if (!seen.has(f.path)) {
                seen.add(f.path);
                uniqueFiles.push(f);
            }
        }

        if (uniqueFiles.length === 0) {
            logWarn('deleteFiles 调用时文件列表为空');
            return;
        }

        if (uniqueFiles.length === 1) {
            return this.deleteFile(uniqueFiles[0]);
        }

        const preview = uniqueFiles.slice(0, 3).map(f => `"${f.name}"`).join('、');
        const moreHint = uniqueFiles.length > 3 ? ' 等' : '';
        const message = `确定要删除这 ${uniqueFiles.length} 个项目吗？${preview}${moreHint}`;
        const confirmed = await this.confirmOperation('删除文件', message);
        if (!confirmed) {
            this.refocusSelectedFile();
            return;
        }

        for (const file of uniqueFiles) {
            try {
                await this.deleteFile(file, { skipConfirm: true, skipRefresh: true, suppressFocus: true });
            } catch (error) {
                logError('批量删除文件时出错:', error);
            }
        }

        this.refresh();
        setTimeout(() => this.refocusSelectedFile(), 50);
        return;
    }

    async deleteFile(file: FileItem, options: { skipConfirm?: boolean; skipRefresh?: boolean; suppressFocus?: boolean } = {}): Promise<void> {
        if (!file) {
            logWarn('deleteFile 调用时未提供有效文件');
            return;
        }

        const { skipConfirm = false, skipRefresh = false, suppressFocus = false } = options;

        logInfo('删除文件:', file.name);

        if (!skipConfirm) {
            const confirmed = await this.confirmOperation('删除文件', `确定要删除 "${file.name}" 吗？`);
            if (!confirmed) {
                if (!suppressFocus) this.refocusSelectedFile();
                return;
            }
        }

        logInfo('用户确认删除文件:', file.name);

        if (window.electronIPC) {
            return await new Promise((resolve) => {
                window.electronIPC.send('delete-file', file.path);

                const handleFileDeleted = async (event: unknown, deletedPath: unknown, error: unknown) => {
                    if (deletedPath === file.path) {
                        if (error) {
                            logError('删除文件失败:', error);
                            this.showError(`删除失败: ${error}`);
                            if (!suppressFocus) setTimeout(() => this.refocusSelectedFile(), 0);
                        } else {
                            this.selectedFiles.delete(file.path);
                            if (this.selectedFile && this.selectedFile.path === file.path) {
                                this.selectedFile = this.getPrimarySelection();
                            }

                            const samplePanel = window.sidebarManager?.panels?.samples as SampleTester | undefined;
                            if (samplePanel && typeof samplePanel.handleFileDeleted === 'function') {
                                await samplePanel.handleFileDeleted(file.path);
                            }

                            if (window.tabManager) {
                                if (file.type === 'folder') {
                                    this._closeTabsUnderPath(file.path);
                                } else {
                                    const normalizedPath = typeof file.path === 'string' ? file.path.replace(/\\/g, '/') : '';
                                    if (normalizedPath && typeof window.tabManager.closeTabByUniqueKey === 'function') {
                                        window.tabManager.closeTabByUniqueKey(normalizedPath, { skipAutoSave: true });
                                    } else if (typeof window.tabManager.closeTabByFileName === 'function') {
                                        window.tabManager.closeTabByFileName(file.name, { skipAutoSave: true });
                                    }
                                }
                            }

                            if (!skipRefresh) {
                                this.refresh();
                            }
                            if (!suppressFocus) {
                                setTimeout(() => this.refocusSelectedFile(), 50);
                            }
                        }
                        window.electronIPC.ipcRenderer.removeListener('file-deleted', handleFileDeleted);
                        resolve(undefined);
                    }
                };

                window.electronIPC.on('file-deleted', handleFileDeleted);
            });
        }

        this.showError('文件删除功能需要在完整应用环境中运行');
        if (!suppressFocus) this.refocusSelectedFile();
    }

    async batchDelete() {
        if (!this.hasWorkspace) {
            this.showError('没有打开的工作区');
            return;
        }
        const selected = this.getSelectedFilesArray();
        if (selected.length === 0) {
            await this.batchDeleteByPath();
            return;
        }

        const dm = window.dialogManager;
        if (dm && typeof dm.showActionDialog === 'function') {
            const actions = [
                { id: 'selected', label: `删除选中的 ${selected.length} 个项目` },
                { id: 'path', label: '删除指定路径下的所有文件' },
                { id: 'cancel', label: window.i18n ? window.i18n.t('dialog.cancel') : '取消', className: 'dialog-btn-cancel' }
            ];
            const choice = await dm.showActionDialog('批量删除', '请选择批量删除方式：', actions);
            if (choice === 'selected') {
                await this.deleteFiles(selected);
            } else if (choice === 'path') {
                await this.batchDeleteByPath();
            }
        } else {
            await this.deleteFiles(selected);
        }
    }

    async batchDeleteByPath() {
        if (!this.hasWorkspace) return;

        let targetPath = '';
        if (window.electronAPI && typeof window.electronAPI.showOpenDialog === 'function') {
            const result = await window.electronAPI.showOpenDialog({
                title: '选择要清空的目录',
                properties: ['openDirectory']
            });
            if (!result || result.canceled || !result.filePaths || result.filePaths.length === 0) {
                return;
            }
            targetPath = result.filePaths[0];
        } else if (typeof window.prompt === 'function') {
            targetPath = window.prompt('请输入要清空的目录路径:') || '';
        }

        if (!targetPath || !String(targetPath).trim()) return;
        targetPath = String(targetPath).trim();

        const confirmed = await this.confirmOperation(
            '批量删除',
            `确定要清空 ${targetPath} 下的所有文件和子目录吗？\n该操作不可恢复。`
        );
        if (!confirmed) return;

        try {
            if (window.electronAPI && typeof window.electronAPI.clearDirectoryContents === 'function') {
                const result = await window.electronAPI.clearDirectoryContents(targetPath);
                if (!result || !result.success) {
                    this.showError(`清空目录失败: ${result?.error || '未知错误'}`);
                    return;
                }
                this._closeTabsUnderPath(targetPath);
                this.refresh();
                const successMsg = `已删除 ${targetPath} 下的 ${result.removed ?? 0} 个顶层项目`;
                if (window.oicppApp && typeof window.oicppApp.showMessage === 'function') {
                    window.oicppApp.showMessage(successMsg, 'success');
                } else {
                    logInfo(successMsg);
                }
            } else {
                this.showError('批量删除功能需要在完整应用环境中运行');
            }
        } catch (error) {
            this.showError(`批量删除失败: ${(error as { message?: string })?.message || error}`);
        }
    }

    _closeTabsUnderPath(dirPath: unknown) {
        try {
            const tabManager = window.tabManager;
            if (!tabManager || typeof tabManager.getAllTabs !== 'function') return;
            const normDir = String(dirPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
            const keys = tabManager.getAllTabs();
            for (const key of keys) {
                const tabData = tabManager.tabs && typeof tabManager.tabs.get === 'function' ? tabManager.tabs.get(key) : null;
                const filePath = tabData?.filePath || '';
                if (!filePath) continue;
                const normFile = String(filePath).replace(/\\/g, '/');
                if (normFile === normDir || normFile.startsWith(normDir + '/')) {
                    if (typeof tabManager.closeTabByUniqueKey === 'function') {
                        tabManager.closeTabByUniqueKey(key, { skipAutoSave: true });
                    } else if (typeof tabManager.closeTab === 'function') {
                        tabManager.closeTab(key, { skipCloseConfirm: true });
                    }
                }
            }
        } catch (error) {
            logWarn('关闭被删除路径下的标签页失败:', (error as { message?: string })?.message || error);
        }
    }
}

if (typeof window !== 'undefined') {
    window.FileExplorer = FileExplorer;
}
