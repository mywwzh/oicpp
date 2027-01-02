export {};

interface CloudFileItem {
    name: string;
    type: string;
    path: string;
    size: number;
    updatedAt: string | null;
}

interface CloudFileItemRaw {
    name: string;
    type: string;
    path?: string;
    size?: number;
    updatedAt?: string | null;
    updated_at?: string | null;
}

const errorMessage = (error: unknown): string | undefined => {
    return (error as { message?: string })?.message;
};

class CloudSyncPanel {
    declare treeEl: HTMLElement | null;
    declare summaryEl: HTMLElement | null;
    declare remainingEl: HTMLElement | null;
    declare quotaHelpBtn: HTMLElement | null;
    declare uploadProgressEl: HTMLElement | null;
    declare uploadProgressTextEl: HTMLElement | null;
    declare uploadProgressFillEl: HTMLElement | null;
    declare _dismissContextMenu: () => void;
    rootPath: string;
    currentPath: string;
    itemsCache: Map<string, CloudFileItem[]>;
    expandedFolders: Set<string>;
    selectedItems: Map<string, CloudFileItem>;
    remainingFiles: number | null;
    allowedExtensions: Set<string>;
    maxFileSize: number;
    isLoading: boolean;
    _lastLoggedIn: boolean;
    _contextMenu: HTMLElement | null;
    constructor() {
        this.rootPath = '/';
        this.currentPath = '/';
        this.itemsCache = new Map();
        this.expandedFolders = new Set(['/']);
        this.selectedItems = new Map();
        this.remainingFiles = null;
        this.allowedExtensions = new Set(['.ans', '.in', '.out', '.cpp', '.py', '.txt', '.md', '.h', '.hpp']);
        this.maxFileSize = 50 * 1024;
        this.isLoading = false;
        this._lastLoggedIn = false;
        this._contextMenu = null;
        this.init();
    }

    init() {
        this.treeEl = document.getElementById('cloud-tree') as HTMLElement | null;
        this.summaryEl = document.getElementById('cloud-summary') as HTMLElement | null;
        this.remainingEl = document.getElementById('cloud-remaining') as HTMLElement | null;
        this.quotaHelpBtn = document.getElementById('cloud-quota-help-btn') as HTMLElement | null;
        this.uploadProgressEl = document.getElementById('cloud-upload-progress') as HTMLElement | null;
        this.uploadProgressTextEl = document.getElementById('cloud-upload-progress-text') as HTMLElement | null;
        this.uploadProgressFillEl = document.getElementById('cloud-upload-progress-fill') as HTMLElement | null;
        this.bindQuotaHelpAction();
        this.bindHeaderActions();
        this.setupTreeEvents();
        this.setupKeyboardShortcuts();
        this.renderEmptyState(window.i18n ? window.i18n.t('cloud.loginRequired') : '请先登录账户');
    }

    bindQuotaHelpAction() {
        if (!this.quotaHelpBtn) return;
        this.quotaHelpBtn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            const faqUrl = 'https://oicppide.com/faqs.html';
            try {
                await window.electronAPI?.openExternal?.(faqUrl);
            } catch (_) {
                try { window.open(faqUrl, '_blank'); } catch (_) { }
            }
        });
    }

    bindHeaderActions() {
        const panel = document.getElementById('cloud-panel');
        if (!panel) return;
        panel.querySelectorAll('.icon-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const action = btn.getAttribute('data-action');
                switch (action) {
                    case 'cloud-new-file':
                        this.createNewFile();
                        break;
                    case 'cloud-new-folder':
                        this.createNewFolder();
                        break;
                    case 'cloud-upload':
                        this.uploadLocalFile();
                        break;
                    case 'cloud-upload-folder':
                        this.uploadLocalFolder();
                        break;
                    case 'cloud-refresh':
                        this.refresh();
                        break;
                }
            });
        });
    }

    setupTreeEvents() {
        if (!this.treeEl) return;
        this.treeEl.addEventListener('click', (e) => {
            const item = (e.target as HTMLElement).closest('.tree-item') as HTMLElement | null;
            if (!item) return;
            const path = item.dataset.path;
            const type = item.dataset.kind;
            const name = item.dataset.name;
            const file = { path, type, name, extension: this.getExtension(name) } as unknown as CloudFileItem;
            this.selectItem(file, { toggle: e.ctrlKey || e.metaKey });
            if (type === 'folder') {
                this.toggleFolder(item, file);
            } else if (type === 'file') {
                this.openCloudFile(file);
            }
        });

        this.treeEl.addEventListener('dblclick', (e) => {
            const item = (e.target as HTMLElement).closest('.tree-item') as HTMLElement | null;
            if (!item) return;
            const path = item.dataset.path;
            const type = item.dataset.kind;
            const name = item.dataset.name;
            const file = { path, type, name, extension: this.getExtension(name) } as unknown as CloudFileItem;
            this.selectItem(file);
            if (type === 'folder') {
                this.toggleFolder(item, file);
            } else if (type === 'file') {
                this.openCloudFile(file);
            }
        });

        this.treeEl.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const item = (e.target as HTMLElement).closest('.tree-item') as HTMLElement | null;
            if (!item) {
                this.clearSelection();
                this.showEmptyAreaContextMenu(e);
                return;
            }
            const path = item.dataset.path;
            const type = item.dataset.kind;
            const name = item.dataset.name;
            const file = { path, type, name, extension: this.getExtension(name) } as unknown as CloudFileItem;
            if (!this.selectedItems.has(path)) {
                this.selectItem(file);
            }
            this.showItemContextMenu(e, file);
        });

        this.treeEl.addEventListener('click', (e) => {
            if (e.target === this.treeEl) {
                this.clearSelection();
            }
        });

        this.setupDragAndDrop();
    }

    setupDragAndDrop() {
        const treeEl = this.treeEl;
        if (!treeEl) return;
        const clearDragState = () => {
            document.querySelectorAll('.tree-item.drag-over').forEach(node => node.classList.remove('drag-over'));
            treeEl.classList.remove('drag-over-root');
        };

        treeEl.addEventListener('dragstart', (e) => {
            const item = (e.target as HTMLElement).closest('.tree-item') as HTMLElement | null;
            if (!item) return;
            const path = item.dataset.path;
            const type = item.dataset.kind;
            const name = item.dataset.name;
            if (!path || !type) return;
            const payload = JSON.stringify({ path, type, name });
            e.dataTransfer?.setData('text/plain', payload);
            if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
            item.classList.add('dragging');
        });

        treeEl.addEventListener('dragend', (e) => {
            const item = (e.target as HTMLElement).closest('.tree-item') as HTMLElement | null;
            if (item) item.classList.remove('dragging');
            clearDragState();
        });

        treeEl.addEventListener('dragover', (e) => {
            e.preventDefault();
            clearDragState();
            const item = (e.target as HTMLElement).closest('.tree-item') as HTMLElement | null;
            if (!item) {
                treeEl.classList.add('drag-over-root');
                return;
            }
            const type = item.dataset.kind;
            if (type === 'folder') {
                item.classList.add('drag-over');
            }
        });

        treeEl.addEventListener('drop', async (e) => {
            e.preventDefault();
            clearDragState();
            const data = e.dataTransfer?.getData('text/plain');
            if (!data) return;
            let payload;
            try { payload = JSON.parse(data); } catch (_) { return; }
            if (!payload?.path || !payload?.type) return;

            const item = (e.target as HTMLElement).closest('.tree-item') as HTMLElement | null;
            let targetFolder = '/';
            if (item && item.dataset.kind === 'folder') {
                targetFolder = item.dataset.path;
            }

            await this.moveItem(payload, targetFolder);
        });
    }

    setupKeyboardShortcuts() {
        document.addEventListener('keydown', async (e) => {
            const currentPanel = window.sidebarManager?.getCurrentPanel?.();
            if (currentPanel !== 'cloud') return;
            const activeElement = document.activeElement;
            const tag = (activeElement && activeElement.tagName) ? activeElement.tagName.toLowerCase() : '';
            const isTyping = tag === 'input' || tag === 'textarea' || !!activeElement?.isContentEditable;
            if (isTyping) return;

            const target = this.getPrimarySelection();
            if (!target) return;

            if (e.key === 'Delete') {
                e.preventDefault();
                await this.deleteItem(target);
            }
            if (e.key === 'F2') {
                e.preventDefault();
                await this.renameItem(target);
            }
        }, true);
    }

    setLoggedInState(loggedIn: unknown) {
        this._lastLoggedIn = !!loggedIn;
        if (!loggedIn) {
            this.itemsCache.clear();
            this.expandedFolders = new Set(['/']);
            this.selectedItems.clear();
            this.updateRemaining(null as unknown as number);
            this.renderEmptyState(window.i18n ? window.i18n.t('cloud.loginRequired') : '请先登录账户');
            return;
        }
        this.refresh({ silent: true });
    }

    async activate() {
        try {
            if (window.electronAPI?.getIdeLoginStatus) {
                const status = await window.electronAPI.getIdeLoginStatus();
                this._lastLoggedIn = !!status?.loggedIn;
            }
        } catch (_) { }

        if (!this._lastLoggedIn) {
            this.renderEmptyState(window.i18n ? window.i18n.t('cloud.loginRequired') : '请先登录账户');
            return;
        }
        this.refresh();
    }

    async refresh(options = {} as { silent?: boolean }) {
        const silent = options && options.silent === true;
        if (this.isLoading) return;
        if (!this._lastLoggedIn) {
            this.renderEmptyState(window.i18n ? window.i18n.t('cloud.loginRequired') : '请先登录账户');
            return;
        }
        this.isLoading = true;
        try {
            await this.loadDirectory('/');
            this.renderTree();
        } catch (error) {
            const message = errorMessage(error) || (window.i18n ? window.i18n.t('cloud.refreshFail') : '刷新失败');
            // 自动刷新（启动/登录状态变更）失败时只记日志，避免弹出无意义的错误提示
            if (silent) {
                try { logWarn('[云空间] 自动刷新失败:', message); } catch (_) { }
            } else {
                this.showMessage(message, 'error');
            }
        } finally {
            this.isLoading = false;
        }
    }

    async loadDirectory(dirPath: string) {
        const data = await this.request<{ items: CloudFileItemRaw[]; remainingFiles?: number }>('GET', '/cloudSync/list', { path: dirPath });
        if (!data) return;
        const items = Array.isArray(data.items) ? data.items : [];
        const normalized = items.map(item => ({
            name: item.name,
            type: item.type,
            path: this.normalizePath(item.path || this.joinPath(dirPath, item.name)),
            size: item.size || 0,
            updatedAt: item.updated_at || item.updatedAt || null
        }));
        const filtered = normalized.filter(item => !this.isHiddenSettingsBackupName(item.name));
        this.itemsCache.set(this.normalizePath(dirPath), filtered);
        if (typeof data.remainingFiles === 'number') {
            this.updateRemaining(data.remainingFiles);
        }
    }

    renderTree() {
        if (!this.treeEl) return;
        const rootItems = this.itemsCache.get('/') || [];
        if (rootItems.length === 0) {
            this.renderEmptyState(window.i18n ? window.i18n.t('cloud.noFiles') : '云空间还没有文件');
            return;
        }
        this.treeEl.innerHTML = '';
        const fragment = document.createDocumentFragment();
        this.renderItemsRecursive('/', 0, fragment);
        this.treeEl.appendChild(fragment);
    }

    renderItemsRecursive(dirPath: string, level: number, container: HTMLElement | DocumentFragment) {
        const items = this.itemsCache.get(this.normalizePath(dirPath)) || [];
        const sorted = [...items].sort((a, b) => {
            if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
            return a.name.localeCompare(b.name, 'zh-CN');
        });

        for (const item of sorted) {
            const node = this.createTreeItem(item, level);
            container.appendChild(node);
            if (item.type === 'folder' && this.expandedFolders.has(item.path)) {
                this.renderItemsRecursive(item.path, level + 1, container);
            }
        }
    }

    createTreeItem(item: CloudFileItem, level: number): HTMLElement {
        const node = document.createElement('div');
        node.className = 'tree-item';
        const nodeDataset = node.dataset;
        nodeDataset.path = item.path;
        nodeDataset.kind = item.type;
        if (item.type === 'folder') {
            nodeDataset.type = 'folder';
        } else {
            const ext = this.getExtension(item.name);
            nodeDataset.type = ext ? ext.replace(/^\./, '') : 'file';
        }
        nodeDataset.name = item.name;
        node.style.paddingLeft = `${level * 16 + 8}px`;
        node.setAttribute('draggable', 'true');

        const content = document.createElement('div');
        content.className = 'tree-item-content';

        if (item.type === 'folder') {
            const arrow = document.createElement('span');
            arrow.className = 'tree-item-arrow';
            arrow.textContent = this.expandedFolders.has(item.path) ? '▼' : '▶';
            content.appendChild(arrow);
        }

        const icon = document.createElement('span');
        icon.className = 'tree-item-icon';
        const iconName = this.getFileIcon(item);
        if (window.uiIcons && typeof window.uiIcons.svg === 'function') {
            icon.innerHTML = window.uiIcons.svg(iconName);
        }
        const label = document.createElement('span');
        label.className = 'tree-item-label';
        label.textContent = item.name;

        content.appendChild(icon);
        content.appendChild(label);
        node.appendChild(content);

        if (this.selectedItems.has(item.path)) {
            node.classList.add('selected');
        }

        return node;
    }

    async moveItem(payload: CloudFileItem, targetFolder: string) {
        const sourcePath = this.normalizePath(payload.path);
        const sourceType = payload.type;
        const name = payload.name || this.getBaseName(sourcePath);
        const targetPath = this.joinPath(targetFolder, name);

        if (sourcePath === targetPath) return;
        if (sourceType === 'folder' && this.isDescendantPath(targetPath, sourcePath)) {
            this.showMessage(window.i18n ? window.i18n.t('cloud.moveSelf') : '不能将文件夹移动到自身或子目录中', 'warning');
            return;
        }

        const ok = await window.dialogManager?.showConfirmDialog?.(window.i18n ? window.i18n.t('cloud.moveConfirm') : '移动确认', window.i18n ? window.i18n.t('cloud.moveConfirmMsg', {name, targetFolder}) : `确定移动 ${name} 到 ${targetFolder} 吗？`);
        if (ok === false) return;

        try {
            if (sourceType === 'file') {
                const fileData = await this.request<{ content: string }>('GET', '/cloudSync/download', { path: sourcePath });
                const content = typeof fileData?.content === 'string' ? fileData.content : '';
                await this.request('POST', '/cloudSync/upload', { path: targetPath, content });
                await this.request('POST', '/cloudSync/delete', { path: sourcePath });
            } else if (sourceType === 'folder') {
                await this.copyFolderRecursive(sourcePath, targetPath);
                await this.request('POST', '/cloudSync/delete', { path: sourcePath });
            }
            const sourceParent = this.getParentPath(sourcePath);
            const targetParent = this.getParentPath(targetPath);
            await this.loadDirectory(sourceParent);
            if (targetParent !== sourceParent) {
                await this.loadDirectory(targetParent);
            }
            if (sourceType === 'folder') {
                if (this.itemsCache.has(sourcePath)) {
                    const cached = this.itemsCache.get(sourcePath);
                    if (cached) {
                        this.itemsCache.delete(sourcePath);
                        this.itemsCache.set(targetPath, cached);
                    }
                }
                if (this.expandedFolders.has(sourcePath)) {
                    this.expandedFolders.delete(sourcePath);
                    this.expandedFolders.add(targetPath);
                }
            }
            this.renderTree();
            this.showMessage(window.i18n ? window.i18n.t('cloud.moveSuccess') : '移动完成', 'success');
        } catch (error) {
            this.showMessage(errorMessage(error) || (window.i18n ? window.i18n.t('cloud.moveFail') : '移动失败'), 'error');
        }
    }

    async copyFolderRecursive(sourcePath: string, targetPath: string) {
        await this.request('POST', '/cloudSync/createFolder', { path: targetPath });
        const data = await this.request<{ items: CloudFileItem[] }>('GET', '/cloudSync/list', { path: sourcePath });
        const items = Array.isArray(data?.items) ? data.items : [];
        for (const item of items) {
            const itemPath = this.normalizePath(item.path || this.joinPath(sourcePath, item.name));
            const destPath = this.joinPath(targetPath, item.name);
            if (item.type === 'folder') {
                await this.copyFolderRecursive(itemPath, destPath);
                await this.request('POST', '/cloudSync/delete', { path: itemPath });
            } else {
                const fileData = await this.request<{ content: string }>('GET', '/cloudSync/download', { path: itemPath });
                const content = typeof fileData?.content === 'string' ? fileData.content : '';
                await this.request('POST', '/cloudSync/upload', { path: destPath, content });
                await this.request('POST', '/cloudSync/delete', { path: itemPath });
            }
        }
    }

    isDescendantPath(target: string, source: string): boolean {
        const src = this.normalizePath(source);
        const tgt = this.normalizePath(target);
        return tgt.startsWith(src + '/');
    }

    getBaseName(p: string): string {
        const norm = this.normalizePath(p);
        const parts = norm.split('/').filter(Boolean);
        return parts.length ? parts[parts.length - 1] : '';
    }

    getFileIcon(item: CloudFileItem) {
        if (item.type === 'folder') return 'folder';
        const ext = this.getExtension(item.name);
        switch (ext) {
            case '.cpp':
                return 'fileCode';
            case '.py':
                return 'fileCode';
            case '.txt':
                return 'fileText';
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

    isHiddenSettingsBackupName(name: unknown): boolean {
        const raw = String(name || '').trim();
        const base = raw.split('/').filter(Boolean).pop() || raw;
        return /^OICPP_user_\d{8}_\d{6}_.+_settings\.cpp$/i.test(base);
    }

    toggleFolder(node: HTMLElement, folder: CloudFileItem) {
        if (folder.type !== 'folder') return;
        const path = folder.path;
        if (this.expandedFolders.has(path)) {
            this.expandedFolders.delete(path);
            this.renderTree();
            return;
        }
        this.expandedFolders.add(path);
        if (!this.itemsCache.has(path)) {
            this.loadDirectory(path).then(() => this.renderTree()).catch(err => {
                this.showMessage(err?.message || (window.i18n ? window.i18n.t('cloud.loadFolderFail') : '加载文件夹失败'), 'error');
                this.renderTree();
            });
        } else {
            this.renderTree();
        }
    }

    selectItem(item: CloudFileItem, options = {} as { toggle?: boolean }) {
        const toggle = !!options.toggle;
        if (!toggle) {
            this.selectedItems.clear();
        }
        if (this.selectedItems.has(item.path) && toggle) {
            this.selectedItems.delete(item.path);
        } else {
            this.selectedItems.set(item.path, item);
        }
        this.renderTree();
    }

    clearSelection() {
        if (this.selectedItems.size === 0) return;
        this.selectedItems.clear();
        this.renderTree();
    }

    getPrimarySelection() {
        for (const item of this.selectedItems.values()) {
            return item;
        }
        return null;
    }

    async openCloudFile(file: CloudFileItem) {
        try {
            const data = await this.request<{ content: string }>('GET', '/cloudSync/download', { path: file.path });
            const content = typeof data?.content === 'string' ? data.content : '';
            const fileName = file.name;
            if (window.tabManager && typeof window.tabManager.openFile === 'function') {
                await window.tabManager.openFile(fileName, content, false, { filePath: `cloud://${file.path}` });
                if (window.tabManager.markTabAsSavedByUniqueKey) {
                    window.tabManager.markTabAsSavedByUniqueKey(`cloud://${file.path}`);
                }
            }
        } catch (error) {
            this.showMessage(errorMessage(error) || (window.i18n ? window.i18n.t('cloud.openFileFail') : '打开文件失败'), 'error');
        }
    }

    async saveCloudFile(cloudPath: string, content: string) {
        if (!this._lastLoggedIn) {
            this.showMessage(window.i18n ? window.i18n.t('cloud.loginRequired') : '请先登录账户', 'warning');
            return false;
        }
        const bytes = new TextEncoder().encode(content || '').length;
        if (bytes > this.maxFileSize) {
            this.showMessage(window.i18n ? window.i18n.t('cloud.fileSizeExceeded') : '文件大小超过 50KB，无法上传', 'error');
            return false;
        }
        const ext = this.getExtension(cloudPath);
        if (!this.allowedExtensions.has(ext)) {
            this.showMessage(window.i18n ? window.i18n.t('cloud.fileTypeNotSupported') : '仅支持 .ans .in .out .cpp .py .txt .md .h .hpp', 'error');
            return false;
        }
        try {
            await this.request('POST', '/cloudSync/upload', {
                path: cloudPath,
                content: content || ''
            });
            await this.loadDirectory(this.getParentPath(cloudPath));
            this.renderTree();
            return true;
        } catch (error) {
            this.showMessage(errorMessage(error) || (window.i18n ? window.i18n.t('cloud.saveFail') : '保存失败'), 'error');
            return false;
        }
    }

    async createNewFile() {
        if (!this._lastLoggedIn) {
            this.showMessage(window.i18n ? window.i18n.t('cloud.loginRequired') : '请先登录账户', 'warning');
            return;
        }
        const name = await window.dialogManager?.showInputDialog('新建云端文件', 'untitled.cpp', '请输入文件名');
        if (!name) return;
        const check = this.validateFileName(name);
        if (!check.valid) {
            this.showMessage(check.error as string, 'error');
            return;
        }
        const ext = this.getExtension(name as string);
        if (!this.allowedExtensions.has(ext)) {
            this.showMessage(window.i18n ? window.i18n.t('cloud.fileTypeNotSupported') : '仅支持 .ans .in .out .cpp .py .txt .md .h .hpp', 'error');
            return;
        }
        if (!this.checkRemainingCapacity()) return;
        const targetDir = this.getActionTargetFolder();
        await this.ensureDirectoryLoaded(targetDir);
        if (this.hasNameInDirectory(targetDir, name as string)) {
            this.showMessage(window.i18n ? window.i18n.t('cloud.fileExists') : '已存在同名文件或文件夹，请更换名称', 'warning');
            return;
        }
        const fullPath = this.joinPath(targetDir, name as string);
        try {
            await this.request('POST', '/cloudSync/upload', { path: fullPath, content: '' });
            await this.loadDirectory(targetDir);
            this.renderTree();
            this.openCloudFile({ path: fullPath, name, type: 'file' } as CloudFileItem);
        } catch (error) {
            this.showMessage(errorMessage(error) || (window.i18n ? window.i18n.t('cloud.newFileFail') : '新建文件失败'), 'error');
        }
    }

    async createNewFolder() {
        if (!this._lastLoggedIn) {
            this.showMessage(window.i18n ? window.i18n.t('cloud.loginRequired') : '请先登录账户', 'warning');
            return;
        }
        const name = await window.dialogManager?.showInputDialog('新建云端文件夹', 'new-folder', '请输入文件夹名');
        if (!name) return;
        const check = this.validateFileName(name);
        if (!check.valid) {
            this.showMessage(check.error as string, 'error');
            return;
        }
        if (!this.checkRemainingCapacity()) return;
        const targetDir = this.getActionTargetFolder();
        await this.ensureDirectoryLoaded(targetDir);
        if (this.hasNameInDirectory(targetDir, name as string)) {
            this.showMessage(window.i18n ? window.i18n.t('cloud.fileExists') : '已存在同名文件或文件夹，请更换名称', 'warning');
            return;
        }
        const fullPath = this.joinPath(targetDir, name as string);
        try {
            await this.request('POST', '/cloudSync/createFolder', { path: fullPath });
            await this.loadDirectory(targetDir);
            this.renderTree();
        } catch (error) {
            this.showMessage(errorMessage(error) || (window.i18n ? window.i18n.t('cloud.newFolderFail') : '新建文件夹失败'), 'error');
        }
    }

    async uploadLocalFile() {
        if (!this._lastLoggedIn) {
            this.showMessage(window.i18n ? window.i18n.t('cloud.loginRequired') : '请先登录账户', 'warning');
            return;
        }
        if (!window.electronAPI?.showOpenDialog) {
            this.showMessage(window.i18n ? window.i18n.t('cloud.uploadUnavailable') : '上传功能不可用', 'error');
            return;
        }
        try {
            const result = await window.electronAPI.showOpenDialog({
                title: window.i18n ? window.i18n.t('dialog.selectUploadFile') : '选择要上传的文件',
                properties: ['openFile'],
                filters: [
                    {
                        name: window.i18n ? window.i18n.t('cloud.supportedFileTypes') : 'Supported Files',
                        extensions: Array.from(this.allowedExtensions, (extension) => extension.slice(1))
                    }
                ]
            });
            const filePath = result?.filePaths?.[0];
            if (!filePath) return;
            const info = await window.electronAPI.getPathInfo(filePath);
            const ext = ((info?.extname as string) || '').toLowerCase();
            if (!this.allowedExtensions.has(ext)) {
                this.showMessage('仅支持 .ans .in .out .cpp .py .txt .md .h .hpp', 'error');
                return;
            }
            const buffer = await window.electronAPI.readFileBuffer(filePath);
            const byteLength = (buffer as { byteLength?: number; length?: number } | null | undefined)?.byteLength ?? (buffer as { byteLength?: number; length?: number } | null | undefined)?.length ?? 0;
            if (byteLength > this.maxFileSize) {
                this.showMessage(window.i18n ? window.i18n.t('cloud.fileSizeExceeded') : '文件大小超过 50KB，无法上传', 'error');
                return;
            }
            const content = await window.electronAPI.readFileContent(filePath);
            if (!this.checkRemainingCapacity()) return;
            const targetDir = this.getActionTargetFolder();
            const fileName = info?.basename || (filePath as string).split(/[\\/]/).pop() as string;
            const conflictAction = await this.resolveUploadConflict(targetDir, fileName, 'file');
            if (conflictAction === 'cancel' || conflictAction === 'skip') {
                return;
            }
            const fullPath = this.joinPath(targetDir, fileName);
            await this.request('POST', '/cloudSync/upload', { path: fullPath, content: content || '' });
            await this.loadDirectory(targetDir);
            this.renderTree();
            this.showMessage((window.i18n ? window.i18n.t('cloud.uploadSuccessSimple') : '上传成功'), 'success');
        } catch (error) {
            this.showMessage(errorMessage(error) || (window.i18n ? window.i18n.t('cloud.uploadFailSimple') : '上传失败'), 'error');
        }
    }

    async uploadLocalFolder() {
        if (!this._lastLoggedIn) {
            this.showMessage('请先登录账户', 'warning');
            return;
        }
        if (!window.electronAPI?.showOpenDialog || !window.electronAPI?.walkDirectory) {
            this.showMessage(window.i18n ? window.i18n.t('cloud.uploadUnavailable') : '上传功能不可用', 'error');
            return;
        }
        try {
            const result = await window.electronAPI.showOpenDialog({
                title: window.i18n ? window.i18n.t('dialog.selectUploadFolder') : '选择要上传的文件夹',
                properties: ['openDirectory']
            });
            const folderPath = result?.filePaths?.[0];
            if (!folderPath) return;

            const info = await window.electronAPI.getPathInfo(folderPath);
            const folderName = info?.basename || folderPath.split(/[\\/]/).pop() || 'folder';
            const targetDir = this.getActionTargetFolder();
            const rootConflict = await this.resolveUploadConflict(targetDir, folderName, 'folder');
            if (rootConflict === 'cancel' || rootConflict === 'skip') {
                return;
            }
            const cloudRoot = this.joinPath(targetDir, folderName);

            const walkResult = await window.electronAPI.walkDirectory(folderPath, {
                includeExts: Array.from(this.allowedExtensions)
            });
            if (!walkResult?.success) {
                throw new Error(walkResult?.error || '读取文件夹失败');
            }
            const rawFiles = Array.isArray(walkResult.files) ? walkResult.files : [];
            if (rawFiles.length === 0) {
                this.showMessage('文件夹内没有可上传的文件', 'warning');
                return;
            }

            const rootNorm = this.normalizeLocalPath(folderPath);
            const entries: { path: string; rel: string }[] = [];
            for (const file of rawFiles) {
                const ext = (file.ext || this.getExtension(file.name)).toLowerCase();
                if (!this.allowedExtensions.has(ext)) {
                    continue;
                }
                const rel = this.getRelativeLocalPath(file.path, rootNorm);
                if (!rel) continue;
                entries.push({ path: file.path, rel });
            }

            if (entries.length === 0) {
                this.showMessage('文件夹内没有可上传的文件', 'warning');
                return;
            }

            if (typeof this.remainingFiles === 'number' && entries.length > this.remainingFiles) {
                this.showMessage(`待上传文件 ${entries.length} 个，超过云端剩余数量 ${this.remainingFiles}`, 'warning');
                return;
            }

            await this.tryCreateCloudFolder(cloudRoot);
            const folders = new Set<string>();
            for (const entry of entries) {
                const relDir = this.getRelativeDir(entry.rel);
                if (!relDir) continue;
                const parts = relDir.split('/').filter(Boolean);
                for (let i = 1; i <= parts.length; i++) {
                    folders.add(parts.slice(0, i).join('/'));
                }
            }
            const folderList = Array.from(folders).sort((a, b) => a.split('/').length - b.split('/').length);
            for (const relDir of folderList) {
                const cloudPath = this.joinPath(cloudRoot, relDir);
                await this.tryCreateCloudFolder(cloudPath);
            }

            let uploaded = 0;
            let skippedSize = 0;
            let processed = 0;
            this.showUploadProgress(0, entries.length, `上传中: 0/${entries.length}`);
            for (const entry of entries) {
                const content = await window.electronAPI.readFileContent(entry.path);
                const bytes = new TextEncoder().encode(content || '').length;
                if (bytes > this.maxFileSize) {
                    skippedSize += 1;
                    processed += 1;
                    this.updateUploadProgress(processed, entries.length);
                    continue;
                }
                const cloudPath = this.joinPath(cloudRoot, entry.rel);
                const parentDir = this.getParentPath(cloudPath);
                const baseName = this.getBaseName(cloudPath);
                const action = await this.resolveUploadConflict(parentDir, baseName, 'file');
                if (action === 'cancel') {
                    this.hideUploadProgress();
                    return;
                }
                if (action === 'skip') {
                    processed += 1;
                    this.updateUploadProgress(processed, entries.length);
                    continue;
                }
                await this.request('POST', '/cloudSync/upload', { path: cloudPath, content: content || '' });
                uploaded += 1;
                processed += 1;
                this.updateUploadProgress(processed, entries.length);
            }

            await this.loadDirectory(targetDir);
            if (cloudRoot !== targetDir) {
                await this.loadDirectory(cloudRoot);
            }
            this.expandedFolders.add(cloudRoot);
            this.renderTree();

            let message = `上传完成：${uploaded} 个文件`;
            if (skippedSize > 0) {
                message += `，跳过 ${skippedSize} 个超出 50KB 的文件`;
            }
            this.showUploadProgress(entries.length, entries.length, message);
            this.hideUploadProgress(2000);
            this.showMessage(message, uploaded > 0 ? 'success' : 'warning');
        } catch (error) {
            this.hideUploadProgress();
            this.showMessage(errorMessage(error) || (window.i18n ? window.i18n.t('cloud.uploadFailSimple') : '上传失败'), 'error');
        }
    }

    async downloadFile(file: CloudFileItem) {
        if (!window.electronAPI?.showSaveDialog) {
            this.showMessage('下载功能不可用', 'error');
            return;
        }
        try {
            const data = await this.request<{ content: string }>('GET', '/cloudSync/download', { path: file.path });
            if (typeof data?.content !== 'string') {
                throw new Error('云端返回数据格式异常');
            }
            const content = data.content;
            const result = await window.electronAPI.showSaveDialog({
                title: '保存云端文件',
                defaultPath: file.name
            });
            const targetPath = result?.filePath;
            if (!targetPath) return;
            const writeResult = await window.electronAPI.writeFile(targetPath, content);
            if (writeResult?.success === false) {
                throw new Error(writeResult?.error || '写入失败');
            }
            this.showMessage('保存成功', 'success');
        } catch (error) {
            this.showMessage(errorMessage(error) || '下载失败', 'error');
        }
    }

    async renameItem(file: CloudFileItem) {
        if (!this._lastLoggedIn) {
            this.showMessage('请先登录账户', 'warning');
            return;
        }
        const newName = await window.dialogManager?.showInputDialog('重命名', file.name, '请输入新名称');
        if (!newName || newName === file.name) return;
        const check = this.validateFileName(newName);
        if (!check.valid) {
            this.showMessage(check.error as string, 'error');
            return;
        }
        if (file.type === 'file') {
            const ext = this.getExtension(newName as string);
            if (!this.allowedExtensions.has(ext)) {
                this.showMessage('仅支持 .ans .in .out .cpp .py .txt', 'error');
                return;
            }
        }
        try {
            await this.request('POST', '/cloudSync/rename', {
                path: file.path,
                new_name: newName as string
            });
            const parent = this.getParentPath(file.path);
            const newPath = this.joinPath(parent, newName as string);

            if (window.tabManager) {
                if (file.type === 'file') {
                    window.tabManager.updateTabPathBySource?.(`cloud://${file.path}`, `cloud://${newPath}`, newName as string);
                } else if (file.type === 'folder') {
                    this.updateOpenedCloudTabsForFolderRename(file.path, newPath);
                }
            }

            await this.loadDirectory(parent);
            if (file.type === 'folder') {
                this.itemsCache.delete(this.normalizePath(file.path));
                this.expandedFolders.delete(this.normalizePath(file.path));
            }
            this.renderTree();
        } catch (error) {
            this.showMessage(errorMessage(error) || '重命名失败', 'error');
        }
    }

    updateOpenedCloudTabsForFolderRename(oldFolderPath: string, newFolderPath: string) {
        const tabManager = window.tabManager;
        if (!tabManager || !tabManager.tabs || typeof tabManager.tabs.entries !== 'function') {
            return;
        }

        const oldPrefix = `cloud://${this.normalizePath(oldFolderPath)}`;
        const newPrefix = `cloud://${this.normalizePath(newFolderPath)}`;
        const updates: { oldKey: string; newKey: string; newName: string }[] = [];

        for (const [uniqueKey, tabData] of tabManager.tabs.entries()) {
            const key = typeof uniqueKey === 'string' ? uniqueKey : '';
            if (!key.startsWith(oldPrefix)) continue;
            const suffix = key.slice(oldPrefix.length);
            const nextPath = `${newPrefix}${suffix}`;
            const nextName = this.getBaseName(nextPath.replace(/^cloud:\/\//, ''));
            updates.push({ oldKey: key, newKey: nextPath, newName: nextName });
        }

        updates.forEach((item) => {
            tabManager.updateTabPathBySource?.(item.oldKey, item.newKey, item.newName);
        });
    }

    async deleteItem(file: CloudFileItem) {
        if (!this._lastLoggedIn) {
            this.showMessage('请先登录账户', 'warning');
            return;
        }
        const ok = await window.dialogManager?.showConfirmDialog('删除确认', `确定删除 ${file.name} 吗？`);
        if (!ok) return;
        try {
            await this.request('POST', '/cloudSync/delete', { path: file.path });
            const parent = this.getParentPath(file.path);
            await this.loadDirectory(parent);
            this.renderTree();
        } catch (error) {
            this.showMessage(errorMessage(error) || '删除失败', 'error');
        }
    }

    showItemContextMenu(e: MouseEvent, file: CloudFileItem) {
        const items = [] as unknown[];
        if (file.type === 'file') {
            items.push({ label: '打开', action: () => this.openCloudFile(file) });
            items.push({ label: '下载到本地', action: () => this.downloadFile(file) });
        }
        items.push({ label: '重命名', action: () => this.renameItem(file) });
        items.push({ label: '删除', action: () => this.deleteItem(file) });
        items.push({ separator: true });
        items.push({ label: '新建文件', action: () => this.createNewFile() });
        items.push({ label: '新建文件夹', action: () => this.createNewFolder() });
        items.push({ label: '上传文件', action: () => this.uploadLocalFile() });
        items.push({ label: '上传文件夹', action: () => this.uploadLocalFolder() });
        items.push({ label: '刷新', action: () => this.refresh() });
        this.showContextMenu(items as Array<CloudFileItem | { label: string; action: () => void; separator?: boolean }>, e.clientX, e.clientY);
    }

    showEmptyAreaContextMenu(e: MouseEvent) {
        const items = [
            { label: '新建文件', action: () => this.createNewFile() },
            { label: '新建文件夹', action: () => this.createNewFolder() },
            { label: '上传文件', action: () => this.uploadLocalFile() },
            { label: '上传文件夹', action: () => this.uploadLocalFolder() },
            { separator: true },
            { label: '刷新', action: () => this.refresh() }
        ];
        this.showContextMenu(items as Array<CloudFileItem | { label: string; action: () => void; separator?: boolean }>, e.clientX, e.clientY);
    }

    showContextMenu(items: Array<CloudFileItem | { label: string; action: () => void; separator?: boolean }>, x: number, y: number) {
        this.clearContextMenu();
        const menu = document.createElement('div');
        menu.className = 'context-menu';
        menu.style.position = 'fixed';
        menu.style.zIndex = '10000';
        items.forEach(item => {
            if ((item as { separator?: boolean }).separator) {
                const sep = document.createElement('div');
                sep.className = 'context-menu-item';
                sep.dataset.separator = 'true';
                menu.appendChild(sep);
                return;
            }
            const entry = document.createElement('div');
            entry.className = 'context-menu-item';
            entry.textContent = (item as { label: string }).label;
            entry.addEventListener('click', () => {
                this.clearContextMenu();
                (item as { action?: () => void }).action?.();
            });
            menu.appendChild(entry);
        });
        document.body.appendChild(menu);

        const menuRect = menu.getBoundingClientRect();
        const windowWidth = window.innerWidth;
        const windowHeight = window.innerHeight;

        let left = x;
        let top = y;

        if (left + menuRect.width > windowWidth) {
            left = windowWidth - menuRect.width - 10;
        }
        if (top + menuRect.height > windowHeight) {
            top = windowHeight - menuRect.height - 10;
        }

        left = Math.max(10, left);
        top = Math.max(10, top);

        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
        this._contextMenu = menu;
        setTimeout(() => {
            document.addEventListener('click', this._dismissContextMenu, { once: true });
        }, 0);
    }

    clearContextMenu() {
        if (this._contextMenu) {
            this._contextMenu.remove();
            this._contextMenu = null;
        }
    }

    renderEmptyState(message: string) {
        if (!this.treeEl) return;
        this.treeEl.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-icon" data-ui-icon="cloud"></div>
                <div class="empty-state-title">${message}</div>
                <div class="empty-state-subtitle">云空间文件将在此显示</div>
            </div>
        `;
        if (window.uiIcons?.hydrate) {
            window.uiIcons.hydrate(this.treeEl);
        }
    }

    updateRemaining(value: number) {
        this.remainingFiles = typeof value === 'number' ? value : null;
        if (this.remainingEl) {
            this.remainingEl.textContent = typeof value === 'number'
                ? `剩余文件数量: ${value}`
                : '剩余文件数量: --';
        }
    }

    showUploadProgress(current: number, total: number, text: string) {
        if (!this.uploadProgressEl) return;
        this.uploadProgressEl.style.display = 'block';
        this.updateUploadProgress(current, total, true, text);
    }

    updateUploadProgress(current: number, total: number, force = false, text?: string) {
        if (!this.uploadProgressEl || !this.uploadProgressFillEl) return;
        if (!force && current > 0 && current < total && current % 3 !== 0) return;
        const safeTotal = total > 0 ? total : 1;
        const percent = Math.min(100, Math.round((current / safeTotal) * 100));
        this.uploadProgressFillEl.style.width = `${percent}%`;
        if (this.uploadProgressTextEl) {
            this.uploadProgressTextEl.textContent = text || `上传中: ${current}/${total}`;
        }
    }

    hideUploadProgress(delayMs = 0) {
        if (!this.uploadProgressEl) return;
        const hide = () => {
            if (!this.uploadProgressEl) return;
            this.uploadProgressEl.style.display = 'none';
            if (this.uploadProgressFillEl) this.uploadProgressFillEl.style.width = '0%';
        };
        if (delayMs > 0) {
            setTimeout(hide, delayMs);
        } else {
            hide();
        }
    }

    checkRemainingCapacity() {
        if (typeof this.remainingFiles !== 'number') return true;
        if (this.remainingFiles <= 0) {
            this.showMessage('云端剩余文件数量不足', 'warning');
            return false;
        }
        return true;
    }

    getActionTargetFolder(): string {
        const primary = this.getPrimarySelection();
        if (!primary) return '/';
        if (primary.type === 'folder') return primary.path;
        return this.getParentPath(primary.path);
    }

    async ensureDirectoryLoaded(dirPath: string) {
        const norm = this.normalizePath(dirPath);
        if (this.itemsCache.has(norm)) return;
        try {
            await this.loadDirectory(norm);
        } catch (_) {
        }
    }

    hasNameInDirectory(dirPath: string, name: string): boolean {
        const norm = this.normalizePath(dirPath);
        const items = this.itemsCache.get(norm) || [];
        return items.some(item => item.name === name);
    }

    getItemInDirectory(dirPath: string, name: string) {
        const norm = this.normalizePath(dirPath);
        const items = this.itemsCache.get(norm) || [];
        return items.find(item => item.name === name) || null;
    }

    async resolveUploadConflict(dirPath: string, name: string, targetKind: string) {
        await this.ensureDirectoryLoaded(dirPath);
        const existing = this.getItemInDirectory(dirPath, name);
        if (!existing) return 'none';

        const existingKind = existing.type === 'folder' ? '文件夹' : '文件';
        const targetLabel = targetKind === 'folder' ? '文件夹' : '文件';

        if (existing.type === 'folder' && targetKind === 'file') {
            const action = await window.dialogManager?.showActionDialog?.(
                '上传冲突',
                `云端已存在同名文件夹: ${name}，无法用${targetLabel}覆盖。`,
                [
                    { id: 'skip', label: '跳过' },
                    { id: 'cancel', label: '取消', className: 'dialog-btn-cancel' }
                ]
            );
            return action || 'cancel';
        }

        const action = await window.dialogManager?.showActionDialog?.(
            '上传冲突',
            `云端已存在同名${existingKind}: ${name}，是否覆盖该${existingKind}？`,
            [
                { id: 'overwrite', label: '覆盖', className: 'dialog-btn-confirm' },
                { id: 'skip', label: '跳过' },
                { id: 'cancel', label: '取消', className: 'dialog-btn-cancel' }
            ]
        );

        if (action === 'overwrite' && existing.type === 'file' && targetKind === 'folder') {
            try {
                await this.request('POST', '/cloudSync/delete', { path: existing.path });
                await this.loadDirectory(dirPath);
            } catch (_) {
                return 'cancel';
            }
        }

        return action || 'cancel';
    }

    validateFileName(name: unknown): { valid: boolean; error: string | null } {
        if (!name || typeof name !== 'string') {
            return { valid: false, error: '名称不能为空' };
        }
        const trimmedName = name.trim();
        if (trimmedName.length === 0) {
            return { valid: false, error: '名称不能为空' };
        }
        const illegalChars = /[<>:"/\\|?*]/;
        if (illegalChars.test(trimmedName)) {
            return { valid: false, error: '文件名不能包含以下字符: < > : " / \\ | ? *' };
        }
        return { valid: true, error: null };
    }

    getExtension(name: string): string {
        if (!name) return '';
        const idx = name.lastIndexOf('.');
        return idx >= 0 ? name.slice(idx).toLowerCase() : '';
    }

    normalizePath(p: string): string {
        if (!p) return '/';
        let out = String(p).replace(/\\/g, '/');
        if (!out.startsWith('/')) out = '/' + out;
        if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
        return out;
    }

    normalizeLocalPath(p: string): string {
        if (!p) return '';
        return String(p).replace(/\\/g, '/').replace(/\/+$/g, '');
    }

    getRelativeLocalPath(filePath: string, rootPath: string): string {
        const fileNorm = this.normalizeLocalPath(filePath);
        const rootNorm = this.normalizeLocalPath(rootPath);
        // 必须带路径分隔符比较，否则 proj-evil 会被当成 proj 的子目录。
        if (!rootNorm) return '';
        if (fileNorm !== rootNorm && !fileNorm.startsWith(rootNorm + '/')) return '';
        let rel = fileNorm.slice(rootNorm.length);
        if (rel.startsWith('/')) rel = rel.slice(1);
        return rel;
    }

    getRelativeDir(relPath: string): string {
        if (!relPath) return '';
        const parts = relPath.split('/').filter(Boolean);
        if (parts.length <= 1) return '';
        parts.pop();
        return parts.join('/');
    }

    joinPath(parent: string, name: string): string {
        const base = this.normalizePath(parent);
        if (base === '/') return `/${name}`;
        return `${base}/${name}`;
    }

    getParentPath(p: string): string {
        const norm = this.normalizePath(p);
        if (norm === '/') return '/';
        const parts = norm.split('/').filter(Boolean);
        parts.pop();
        return '/' + parts.join('/');
    }

    async tryCreateCloudFolder(path: string) {
        try {
            await this.request('POST', '/cloudSync/createFolder', { path });
        } catch (error) {
            const msg = errorMessage(error) || '';
            if (/已存在|exists/i.test(msg)) return;
            throw error;
        }
    }

    showMessage(message: string, type = 'info') {
        if (window.oicppApp?.showMessage) {
            window.oicppApp.showMessage(message, type);
        } else {
            try {
                logWarn('[CloudSyncMessageSuppressed]', { type, message: String(message) });
            } catch (_) { }
        }
    }

    async request<T = unknown>(method: string, path: string, params?: unknown): Promise<T> {
        if (!window.electronAPI?.cloudSyncRequest) {
            throw new Error('云同步接口不可用');
        }
        const payload = {
            method: method,
            path: path,
            query: method === 'GET' ? params : undefined,
            body: method !== 'GET' ? params : undefined
        };
        const response = await window.electronAPI.cloudSyncRequest(payload);
        if (!response?.ok) {
            if (response?.status === 401) {
                try { await window.electronAPI.logoutIdeAccount?.(); } catch (_) { }
                this.setLoggedInState(false);
                throw new Error('登录已过期，请重新登录');
            }
            const msg = response?.data?.msg || response?.error || '请求失败';
            // 底层 fetch 失败时只会返回 "fetch failed" 这类晦涩文案，统一换成可读提示
            const friendly = /fetch failed|failed to fetch|network|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|请求超时/i.test(String(msg))
                ? '网络连接失败，请检查网络后重试'
                : msg;
            throw new Error(friendly);
        }
        const data = (response as { data?: { msg?: string; code?: number; } })?.data;
        if (data && data.code && data.code !== 200) {
            throw new Error(data.msg || '服务器返回错误');
        }
        return ((data as { data?: unknown } | null | undefined)?.data ?? data) as T;
    }
}

if (typeof window !== 'undefined') {
    window.CloudSyncPanel = CloudSyncPanel;
}
