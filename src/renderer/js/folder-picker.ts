(function () {
    if (window.folderPicker) return;
    const E = (t: string, c?: string | null, txt?: string | null) => { const e = document.createElement(t); if (c) e.className = c; if (txt !== undefined) e.textContent = txt; return e; };
    const norm = (...ps: string[]) => ps.join('/').replace(/\\/g, '/').replace(/\/+/g, '/');

    function buildBreadcrumb(path: string, bar: HTMLElement, onChange: (p: string) => void) {
        bar.innerHTML = '';
        const upBtn = E('button', 'folder-picker-up', '⬆');
        upBtn.title = window.i18n ? window.i18n.t('folderPicker.parentDir') : 'Parent Directory';
        upBtn.onclick = () => {
            if (path === '/' || /^[A-Za-z]:\/$/.test(path)) return;
            const parent = path.replace(/[\\/]+$/, '').replace(/[/\\][^/\\]+$/, '') || '/';
            onChange(parent);
        };
        bar.appendChild(upBtn);
        const parts = path.split(/\/+?/).filter(Boolean);
        let acc = path.startsWith('/') ? '/' : '';
        if (path.startsWith('/')) {
            const root = E('div', 'folder-picker-breadcrumb', '/');
            root.onclick = () => { if (path !== '/') onChange('/'); };
            bar.appendChild(root);
        } else if (/^[A-Za-z]:\\?$/.test(path)) {
            const drv = path.slice(0, 2);
            const root = E('div', 'folder-picker-breadcrumb', drv);
            root.onclick = () => onChange(drv + '/');
            bar.appendChild(root);
        }
        for (const seg of parts) {
            if (seg === '') continue;
            acc = acc === '/' ? ('/' + seg) : (acc ? acc + '/' + seg : seg);
            const c = E('div', 'folder-picker-breadcrumb', seg);
            const targetPath = acc;
            c.onclick = () => onChange(targetPath);
            bar.appendChild(c);
        }
    }

    function getQuickAccess() {
        const list = [] as unknown[];
        const home = (process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME) || '';
        if (home) list.push({ name: '主目录', path: home.replace(/\\/g, '/') });
        if (process.platform !== 'win32') list.push({ name: '/ (根目录)', path: '/' });
        return list;
    }

    window.folderPicker = {
        show(opts: { startPath?: string } = {}) {
            return new Promise(resolve => {
                const theme = (window.oicppApp?.settings?.theme) || 'dark';
                const isLightTheme = String(theme).toLowerCase().includes('light');
                let cur = (opts.startPath || window.oicppApp?.settings?.lastOpen || ((process.platform === 'win32') ? (process.env.USERPROFILE || 'C:/') : '/')) as string;
                if (!cur) cur = '/';
                const backdrop = E('div', 'folder-picker-backdrop');
                const panel = E('div', 'folder-picker ' + (isLightTheme ? 'light' : ''));
                backdrop.appendChild(panel);
                const header = E('div', 'folder-picker-header');
                header.appendChild(E('span', null, '选择工作区文件夹'));
                const close = E('span', 'folder-picker-close', '✕');
                close.onclick = () => { clean(); resolve(null); };
                header.appendChild(close);
                panel.appendChild(header);
                const bar = E('div', 'folder-picker-pathbar');
                panel.appendChild(bar);
                const body = E('div', 'folder-picker-body');
                panel.appendChild(body);
                const side = E('div', 'folder-picker-side');
                body.appendChild(side);
                const treeWrap = E('div', 'folder-picker-tree');
                body.appendChild(treeWrap);

                const quick = E('div', 'folder-picker-quick');
                quick.appendChild(E('div', 'folder-picker-quick-title', window.i18n ? window.i18n.t('folderPicker.quickAccess') : 'Quick Access'));
                const quickList = E('div', 'folder-picker-quick-list');
                getQuickAccess().forEach((q: unknown) => {
                    const item = q as { name: string; path: string };
                    const it = E('div', 'folder-picker-quick-item', item.name);
                    it.title = item.path;
                    it.onclick = () => { cur = item.path; reload(); };
                    quickList.appendChild(it);
                });
                quick.appendChild(quickList);
                side.appendChild(quick);

                const search = E('input', 'folder-picker-search');
                search.placeholder = window.i18n ? window.i18n.t('folderPicker.filterDir') : '过滤当前目录';
                side.appendChild(search);

                const createWrap = E('div', 'folder-picker-create');
                const createInput = E('input');
                createInput.placeholder = window.i18n ? window.i18n.t('folderPicker.createFolder') : '新建文件夹';
                const createBtn = E('button', null, window.i18n ? window.i18n.t('folderPicker.create') : 'Create');
                createBtn.onclick = async () => {
                    const name = (createInput.value as string).trim();
                    if (!name) return;
                    await window.electronAPI.ensureDirectory(norm(cur, name));
                    createInput.value = '';
                    reload();
                };
                createWrap.appendChild(createInput);
                createWrap.appendChild(createBtn);
                side.appendChild(createWrap);

                const footer = E('div', 'folder-picker-footer');
                const tip = E('div', null, '选择后点击 “选择此目录”');
                tip.style.fontSize = '12px';
                tip.style.opacity = '.7';
                tip.style.flex = '1';
                const actions = E('div', 'folder-picker-actions');
                const cancel = E('button', 'folder-picker-btn secondary', window.i18n ? window.i18n.t('folderPicker.cancel') : 'Cancel');
                const choose = E('button', 'folder-picker-btn', window.i18n ? window.i18n.t('folderPicker.selectThis') : 'Choose This Directory');
                cancel.onclick = () => { clean(); resolve(null); };
                choose.onclick = () => { clean(); resolve(cur); };
                actions.appendChild(cancel);
                actions.appendChild(choose);
                footer.appendChild(tip);
                footer.appendChild(actions);
                panel.appendChild(footer);
                document.body.appendChild(backdrop);
                let destroyed = false;
                function clean() { if (destroyed) return; destroyed = true; backdrop.remove(); }

                async function reload() {
                    choose.disabled = true;
                    buildBreadcrumb(cur, bar, p => { cur = p; reload(); });
                    treeWrap.innerHTML = '<div class="folder-picker-loading">' + (window.i18n ? window.i18n.t('folderPicker.loading') : 'Loading...') + '</div>';
                    let entries: { path?: string; name?: string; type?: string; ext?: string }[] | null = null, error: unknown = null;
                    try {
                        entries = await window.electronAPI.readDirectory(cur) as { path?: string; name?: string; type?: string; ext?: string }[] | null;
                    } catch (e) { error = e; }
                    const folders = (entries || []).filter(i => i.type === 'folder');
                    const f = (search.value as string).trim().toLowerCase();
                    treeWrap.innerHTML = '';
                    if (error) {
                        const err = E('div', 'folder-picker-error');
                        err.innerHTML = '<div>无法访问该目录 (可能没有权限)</div>';
                        const backBtn = E('button', 'folder-picker-btn secondary', '返回上一级');
                        backBtn.onclick = () => {
                            const parent = cur.replace(/[\\/]+$/, '').replace(/[/\\][^/\\]+$/, '') || '/';
                            cur = parent; reload();
                        };
                        err.appendChild(backBtn);
                        treeWrap.appendChild(err);
                        choose.disabled = true;
                        return;
                    }
                    const list = folders.filter(d => !f || (d as { name: string }).name.toLowerCase().includes(f));
                    if (list.length === 0) {
                        treeWrap.appendChild(E('div', 'folder-picker-empty', '(空目录)'));
                    }
                    list.forEach(d => {
                        const item = E('div', 'folder-picker-item folder');
                        item.innerHTML = '<span class="folder-picker-icon" data-ui-icon="folder" aria-hidden="true"></span><span>' + (d as { name: string }).name + '</span>';
                        item.onclick = (ev: MouseEvent) => {
                            selectItem(item, d);
                        };
                        item.ondblclick = () => { cur = d.path as string; reload(); };
                        treeWrap.appendChild(item);
                    });
                    if (window.uiIcons && typeof window.uiIcons.hydrate === 'function') {
                        window.uiIcons.hydrate(treeWrap);
                    }
                    choose.disabled = false;
                }

                function clearActive() { treeWrap.querySelectorAll('.folder-picker-item.active').forEach(i => i.classList.remove('active')); }
                function selectItem(el: HTMLElement, d: { path?: string | null }) { clearActive(); el.classList.add('active'); cur = d.path as string; }

                search.oninput = () => reload();
                reload();
            });
        }
    };
})();
