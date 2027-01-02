(function () {
    let allFiles: { name: string; path: string }[] = [];
    let indexedRoot = '';
    let indexDirty = true;
    const overlay = document.getElementById('quick-open-overlay') as HTMLElement;
    const input = document.getElementById('quick-open-input') as HTMLInputElement;
    const results = document.getElementById('quick-open-results') as HTMLElement;
    const titleTrigger = document.getElementById('titlebar-quickopen') as HTMLElement | null;
    let activeIndex = -1;

    if (!overlay || !input || !results) return;

    function fuzzyScore(query: string, fullPath: string) {
        if (!query) return 0;
        const q = query.toLowerCase();
        const p = fullPath.toLowerCase();
        const lastSlash = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
        const base = p.slice(lastSlash + 1);
        if (base === q) return 10_000;
        if (p === q) return 9_000;
        if (base.endsWith(q)) return 8_000 - base.length; // 越短越靠前
        if (base.startsWith(q)) return 7_000 - base.length;
        if (base.includes(q)) return 6_000 - base.indexOf(q);
        let qi = 0, score = 0;
        for (let i = 0; i < p.length && qi < q.length; i++) {
            if (p[i] === q[qi]) { score += 2; qi++; }
            else if (q.includes(p[i])) { score += 1; }
        }
        if (qi === q.length) score += 5;
        return score;
    }

    function render(list: { name: string; path: string }[]) {
        results.innerHTML = '';
        if (list.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'quick-open-empty';
            empty.textContent = window.i18n ? window.i18n.t('panel.noMatch') : '未找到匹配项';
            results.appendChild(empty as Node);
            return;
        }
        list.forEach((item: { name: string; path: string }, idx: number) => {
            const row = document.createElement('div');
            row.className = 'quick-open-item';
            if (idx === activeIndex) row.classList.add('active');
            const name = document.createElement('div');
            name.className = 'name';
            name.textContent = item.name;
            const sub = document.createElement('div');
            sub.className = 'sub';
            sub.textContent = item.path;
            row.appendChild(name as Node);
            row.appendChild(sub as Node);
            row.addEventListener('click', () => openFile(item));
            results.appendChild(row as Node);
        });
    }

    let lastList: { name: string; path: string }[] = [];
    function markIndexDirty() {
        indexDirty = true;
    }

    function search(query: string) {
        if (!query) {
            lastList = allFiles.slice(0, 100);
            activeIndex = lastList.length ? 0 : -1;
            render(lastList);
            return;
        }
        const ranked = allFiles.map(f => ({ ...f, __s: fuzzyScore(query, f.path) }))
            .filter(x => x.__s > 0)
            .sort((a, b) => b.__s - a.__s || a.path.length - b.path.length);
        // 渲染与键盘导航必须使用同一份截断后的列表，否则会越界或打开不可见项。
        lastList = ranked.slice(0, 200);
        activeIndex = lastList.length ? 0 : -1;
        render(lastList);
    }

    async function ensureIndex() {
        const fileExplorer = window.sidebarManager?.panels?.files as { currentPath?: string; workspacePath?: string } | undefined;
        const root = fileExplorer?.currentPath || fileExplorer?.workspacePath || '';
        if (!root) return false;
        if (!indexDirty && indexedRoot === root && allFiles.length > 0) return true;
        indexedRoot = root;
        try {
            const res = await window.electronAPI.walkDirectory(root, { excludeGlobs: ['node_modules', '.git', '.oicpp', '.vscode'] });
            if (res && res.success) {
                allFiles = res.files || [];
                indexDirty = false;
                return true;
            }
        } catch (e) {
            (window.logWarn || console.warn)('walkDirectory 失败:', e);
        }
        return false;
    }

    function open() {
        overlay.classList.add('open');
        input.value = '';
        input.focus();
        lastList = allFiles.slice(0, 100);
        activeIndex = lastList.length ? 0 : -1;
        render(lastList);
    }

    function close() {
        overlay.classList.remove('open');
    }

    async function openFile(item: { name: string; path: string }) {
        try {
            const isPdf = item?.name?.toLowerCase?.().endsWith('.pdf');
            if (isPdf) {
                if (window.tabManager?.openFile) {
                    await window.tabManager.openFile(item.name, '', false, { filePath: item.path, viewType: 'pdf' });
                } else {
                    (window.logWarn || console.warn)('tabManager 不可用，无法打开PDF:', item?.path);
                }
                close();
                return;
            }
            const content = await window.electronAPI.readFileContent(item.path);
            const fileName = item.name;
            const tabManager = window.tabManager as { openFile?: (name: string, content: string, flag: boolean, path: string) => void } | null | undefined;
            const editorManager = window.editorManager as { openFile?: (path: string, content: string) => void } | null | undefined;
            if (tabManager?.openFile) {
                tabManager.openFile(fileName, content, false, item.path);
            } else if (editorManager?.openFile) {
                editorManager.openFile(item.path, content);
            }
            close();
        } catch (e) {
            (window.logError || console.error)('打开文件失败:', e);
        }
    }
    input.addEventListener('input', () => search(input.value.trim()));
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { (e as { preventDefault: () => void }).preventDefault(); close(); }
        if (e.key === 'Enter') {
            const list = lastList;
            if (list.length > 0) {
                const idx = activeIndex >= 0 && activeIndex < list.length ? activeIndex : 0;
                openFile(list[idx]);
            }
        }
        if (e.key === 'ArrowDown') {
            (e as KeyboardEvent).preventDefault();
            const list = lastList;
            if (list.length) {
                activeIndex = Math.min((activeIndex < 0 ? -1 : activeIndex) + 1, list.length - 1);
                render(list);
                ensureActiveVisible();
            }
        }
        if (e.key === 'ArrowUp') {
            (e as KeyboardEvent).preventDefault();
            const list = lastList;
            if (list.length) {
                activeIndex = Math.max((activeIndex < 0 ? 0 : activeIndex) - 1, 0);
                render(list);
                ensureActiveVisible();
            }
        }
    });

    function ensureActiveVisible() {
        const items = results.querySelectorAll('.quick-open-item');
        if (!items || !items.length || activeIndex < 0) return;
        const el = items[activeIndex] as HTMLElement;
        if (!el) return;
        const rTop = results.scrollTop;
        const rBottom = rTop + results.clientHeight;
        const eTop = el.offsetTop;
        const eBottom = eTop + el.offsetHeight;
        if (eTop < rTop) results.scrollTop = eTop;
        else if (eBottom > rBottom) results.scrollTop = eBottom - results.clientHeight;
    }

    document.addEventListener('keydown', async (e) => {
        const isInEditor = (e.target as Element).closest?.('.monaco-editor');
        if ((e.ctrlKey || e.metaKey) && (e.key === 'p' || e.key === 'P')) {
            (e as KeyboardEvent).preventDefault();
            const ok = await ensureIndex();
            if (ok) open();
        }
    });

    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

    window.quickOpen = { open, close, ensureIndex };

    if (window.electronIPC?.on) {
        window.electronIPC.on('file-renamed', (_event, _oldPath, _newPath, error) => {
            if (!error) markIndexDirty();
        });
        window.electronIPC.on('file-created', (_event, _filePath, error) => {
            if (!error) markIndexDirty();
        });
        window.electronIPC.on('folder-created', (_event, _folderPath, error) => {
            if (!error) markIndexDirty();
        });
        window.electronIPC.on('file-deleted', (_event, _filePath, error) => {
            if (!error) markIndexDirty();
        });
        window.electronIPC.on('file-pasted', (_event, _sourcePath, _targetPath, _operation, error) => {
            if (!error) markIndexDirty();
        });
    }

    document.addEventListener('workspace-opened', () => {
        markIndexDirty();
    });

    if (titleTrigger) {
        titleTrigger.addEventListener('click', async (e) => {
            e.preventDefault();
            const ok = await ensureIndex();
            if (ok) open();
        });
    }
})();
