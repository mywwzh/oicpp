class DebugPanel {
    isActive: boolean;
    root: HTMLElement | null;
    bound: boolean;
    expandedVars: Set<string>;
    loadingMore: Set<string>;
    variableCache: { local: Record<string, OicppVarData>; watches: Record<string, OicppVarData>; global: Record<string, OicppVarData> };
    pendingWatchRemovals: Set<string>;
    constructor() {
        this.isActive = false;
        this.root = null;
        this.bound = false;
        this.expandedVars = new Set();
        this.loadingMore = new Set();
        this.variableCache = { local: {}, watches: {}, global: {} };
        this.pendingWatchRemovals = new Set();
    }

    activate() {
        this.isActive = true;
        if (!this.root) this._mount();
        if (!this.bound) this._bind();
    }

    deactivate() {
        this.isActive = false;
    }

    _mount() {
        const host = document.querySelector('#debug-panel .debug-content');
        if (!host) return;
        host.innerHTML = '';
        const wrap = document.createElement('div');
        wrap.className = 'debug-mini-wrap';
        wrap.innerHTML = `
      <div class="debug-toolbar">
                <button id="dbg-start" class="icon-btn" data-i18n-title="debug.start" title="开始" aria-label="开始">
                    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
                        <path fill="currentColor" d="M5 3.5v9l7-4.5z"/>
                    </svg>
                </button>
                <button id="dbg-continue" class="icon-btn" data-i18n-title="debug.continue" title="继续(F6)" aria-label="继续">
                    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
                        <path fill="currentColor" d="M3 3h2v10H3V3zm4.5 0 6 5-6 5V3z"/>
                    </svg>
                </button>
                <button id="dbg-step-over" class="icon-btn" data-i18n-title="debug.stepOver" title="步过(F7)" aria-label="步过">
                    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
                        <path fill="currentColor" d="M2 3h1.4v10H2V3zm2.8 5 6.6-3.8v7.6L4.8 8z"/>
                    </svg>
                </button>
                <button id="dbg-step-into" class="icon-btn" data-i18n-title="debug.stepInto" title="步入(F8)" aria-label="步入">
                    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
                        <path fill="currentColor" d="M8 2v5H5l3 5 3-5H8V2zM3 13h10v1.5H3z"/>
                    </svg>
                </button>
                <button id="dbg-step-out" class="icon-btn" data-i18n-title="debug.stepOut" title="步出(Shift+F8)" aria-label="步出">
                    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
                        <path fill="currentColor" d="M8 14V9h3L8 4l-3 5h3v5zM3 2h10V3.5H3z"/>
                    </svg>
                </button>
                <button id="dbg-stop" class="icon-btn" data-i18n-title="debug.stop" title="停止" aria-label="停止">
                    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
                        <rect x="3" y="3" width="10" height="10" rx="1.2" fill="currentColor"/>
                    </svg>
                </button>
        <div class="flex-spacer"></div>
        <input id="dbg-watch-input" class="debug-watch-input" data-i18n-placeholder="debug.watchPlaceholder" placeholder="添加监视表达式..."/>
        <button id="dbg-add-watch" class="icon-btn" data-i18n-title="debug.addWatch" title="添加监视">＋</button>
      </div>
      <div class="debug-split">
        <div class="left">
          <div class="debug-section"><h4 class="debug-section-title" data-i18n="debug.variables">变量</h4>
            <div class="variables-panel">
              <div class="variable-category">
                <div class="category-header" data-cat="local"><span class="expand-arrow">▼</span> <span data-i18n="debug.localVariables">局部变量</span></div>
                <div class="category-content"><div id="local-variables"><div class="waiting-debug-message" data-i18n="debug.waitingDebug">等待开始调试...</div></div></div>
              </div>
              <div class="variable-category">
                <div class="category-header" data-cat="global"><span class="expand-arrow">▼</span> <span data-i18n="debug.globalVariables">全局变量</span></div>
                <div class="category-content"><div id="global-variables"><div class="no-debug-message" data-i18n="debug.noItems">暂无</div></div></div>
              </div>
              <div class="variable-category">
                <div class="category-header" data-cat="watch"><span class="expand-arrow">▼</span> <span data-i18n="debug.watch">监视</span></div>
                <div class="category-content"><div id="watch-variables"><div class="no-debug-message" data-i18n="debug.noItems">暂无</div></div></div>
              </div>
            </div>
          </div>
          <div class="debug-section"><h4 class="debug-section-title" data-i18n="debug.callStack">调用栈</h4>
            <div id="call-stack" class="call-stack"></div>
          </div>
        </div>
  </div>`;
        host.appendChild(wrap);
        this.root = wrap;
        this._setToolbarState((window.oicppApp as { _debugPhase?: string } | undefined)?._debugPhase || 'idle');
    }

    _bind() {
        this.bound = true;
        const $ = (id: string) => this.root?.querySelector(id) ?? null;
        const send = (ch: string, ...args: unknown[]) => this._ipcSend(ch, ...args);
        $('#dbg-start')?.addEventListener('click', () => ((window.oicppApp || (window as unknown as { app?: unknown }).app) as { startDebug?: () => void } | undefined)?.startDebug?.());
        $('#dbg-continue')?.addEventListener('click', () => send('debug-continue'));
        $('#dbg-step-over')?.addEventListener('click', () => send('debug-step-over'));
        $('#dbg-step-into')?.addEventListener('click', () => send('debug-step-into'));
        $('#dbg-step-out')?.addEventListener('click', () => send('debug-step-out'));
        $('#dbg-stop')?.addEventListener('click', () => send('stop-debug'));
        $('#dbg-add-watch')?.addEventListener('click', () => {
            const input = $('#dbg-watch-input');
            if (!input) return;
            const value = input.value;
            if (value) {
                const expr = value.trim();
                if (expr) { send('debug-add-watch', expr); input.value = ''; }
            }
        });
        $('#dbg-watch-input')?.addEventListener('keydown', (e: Event) => {
            if ((e as KeyboardEvent).key === 'Enter') {
                const input = $('#dbg-watch-input');
                if (!input) return;
                const value = input.value;
                if (value) {
                    const expr = value.trim();
                    if (expr) { send('debug-add-watch', expr); input.value = ''; }
                }
            }
        });

        const headers = this.root ? this.root.querySelectorAll('.category-header') : [];
        headers.forEach(el => {
            el.addEventListener('click', () => {
                const arrow = el.querySelector('.expand-arrow');
                const content = el.nextElementSibling;
                const hidden = (content as HTMLElement).style.display === 'none';
                (content as HTMLElement).style.display = hidden ? 'block' : 'none';
                (arrow as HTMLElement).textContent = hidden ? '▼' : '▶';
            });
        });

        try {
            const { ipcRenderer } = require('electron');
            ipcRenderer.on('debug-variables-updated', (_e: unknown, variables: { local?: unknown; global?: unknown; watches?: unknown; [key: string]: unknown } | null | undefined) => this._renderVariables(variables));
            ipcRenderer.on('debug-callstack-updated', (_e: unknown, stack: unknown) => this._renderStack(stack));
            ipcRenderer.on('debug-program-exited', () => this._setToolbarState('idle'));
            ipcRenderer.on('debug-stopped', (_e: unknown, data: { success?: unknown; reason?: unknown; [key: string]: unknown }) => {
                const ended = data?.success || /exit|manual-stop/.test(String(data?.reason || ''));
                this._setToolbarState(ended ? 'idle' : 'paused');
            });
            ipcRenderer.on('debug-started', () => this._setToolbarState('starting'));
            ipcRenderer.on('debug-ready-waiting', () => this._setToolbarState('ready'));
            ipcRenderer.on('debug-running', () => this._setToolbarState('running'));
            ipcRenderer.on('debug-variable-expanded', (_e: unknown, payload: { name?: unknown; scope?: unknown; path?: unknown[]; data?: unknown; [key: string]: unknown } | null | undefined) => this._handleVariableExpanded(payload));
            ipcRenderer.on('debug-error', (_e: unknown, msg: unknown) => {
                if ((msg as { fatal?: unknown } | null | undefined)?.fatal) this._setToolbarState('idle');

                if (this.loadingMore.size > 0) {
                    this.loadingMore.clear();
                    this._renderVariables(this.variableCache); 
                }
                console.error('Debug Error:', msg);
            });
        } catch (_) { }

        if (this.root) {
            this.root.addEventListener('click', (ev) => {
                const target = ev.target;
                const toggleBtn = target && target.closest ? target.closest('.expand-toggle-btn') : null;
                if (toggleBtn && this.root?.contains(toggleBtn)) {
                    this._handleToggleButtonClick(toggleBtn as HTMLElement, ev);
                    return;
                }

                const removeBtn = target && target.closest ? target.closest('.remove-watch-btn') : null;
                if (removeBtn && this.root?.contains(removeBtn)) {
                    this._handleRemoveWatchClick(removeBtn as HTMLElement, ev);
                    return;
                }
            });
        }
    }

    _normalizeScope(scope: unknown): string {
        const value = typeof scope === 'string' ? scope.toLowerCase() : '';
        if (value === 'watches') return 'watch';
        if (value === 'locals') return 'local';
        if (value === 'globals') return 'global';
        if (value) return value;
        return 'local';
    }

    _resolveBackendName(scope: unknown, rootName: unknown, data: OicppVarData | null | undefined): string {
        const normalizedScope = this._normalizeScope(scope);
        if (data && typeof data.backendName === 'string' && data.backendName) {
            return String(data.backendName);
        }
        if (data && typeof data.varObjectName === 'string' && data.varObjectName) {
            return String(data.varObjectName);
        }
        if (normalizedScope === 'watch') {
            if (data && typeof data.expression === 'string' && data.expression) {
                return String(data.expression);
            }
            if (data && typeof data.name === 'string' && data.name) {
                return String(data.name);
            }
        }
        if (data && typeof data.displayExpression === 'string' && data.displayExpression) {
            return String(data.displayExpression);
        }
        return rootName as string;
    }

    _makeNodeKey(scope: unknown, rootName: unknown, path: unknown[] = []): string {
        const normalizedScope = this._normalizeScope(scope);
        const safeName = encodeURIComponent(rootName as string || '');
        if (!Array.isArray(path) || path.length === 0) {
            return `${normalizedScope}:${safeName}`;
        }
        return `${normalizedScope}:${safeName}:${path.map((p: unknown) => String(p)).join('.')}`;
    }

    _getCacheRoot(scope: unknown) {
        scope = this._normalizeScope(scope);
        if (!this.variableCache) this.variableCache = { local: {}, watches: {}, global: {} };
        if (scope === 'watch') {
            this.variableCache.watches = this.variableCache.watches || {};
            return this.variableCache.watches;
        }
        if (scope === 'global') {
            this.variableCache.global = this.variableCache.global || {};
            return this.variableCache.global;
        }
        this.variableCache.local = this.variableCache.local || {};
        return this.variableCache.local;
    }

    _getVariableNode(scope: unknown, rootName: unknown, path: unknown[] = []) {
        scope = this._normalizeScope(scope);
        const cacheRoot = this._getCacheRoot(scope);
        const root = (cacheRoot ? cacheRoot[rootName as string] : null) as OicppVarData | null;
        if (!path || path.length === 0) return root || null;
        let node: OicppVarData | null = root;
        for (const segment of path) {
            const idx = Number(segment);
            if (!node || !Array.isArray(node.children) || idx < 0 || idx >= node.children.length) {
                return null;
            }
            node = node.children[idx];
        }
        return node || null;
    }

    _pruneExpandedKeys(scope: unknown, rootName: unknown) {
        scope = this._normalizeScope(scope);
        const prefix = `${scope}:${encodeURIComponent(rootName as string || '')}`;
        const expandedToDelete: string[] = [];
        this.expandedVars.forEach((key) => {
            if (key === prefix || key.startsWith(`${prefix}:`)) {
                expandedToDelete.push(key);
            }
        });
        expandedToDelete.forEach((key) => this.expandedVars.delete(key));

        const loadingToDelete: string[] = [];
        this.loadingMore.forEach((key) => {
            if (key === prefix || key.startsWith(`${prefix}:`)) {
                loadingToDelete.push(key);
            }
        });
        loadingToDelete.forEach((key) => this.loadingMore.delete(key));
    }

    _setToolbarState(state: string) {
        const controls: Record<string, boolean> = {
            '#dbg-start': state === 'idle',
            '#dbg-continue': state === 'ready' || state === 'paused',
            '#dbg-step-over': state === 'paused',
            '#dbg-step-into': state === 'paused',
            '#dbg-step-out': state === 'paused',
            '#dbg-stop': state !== 'idle'
        };
        for (const [selector, enabled] of Object.entries(controls)) {
            const button = this.root?.querySelector(selector);
            if (button) button.disabled = !enabled;
        }
    }

    _handleVariableExpanded(payload: { name?: unknown; scope?: unknown; path?: unknown[]; data?: unknown; [key: string]: unknown } | null | undefined) {
        if (!payload || !payload.name) return;
        if (!this.variableCache) return;
        let scope = 'local';
        if (payload.scope === 'watch') scope = 'watch';
        else if (payload.scope === 'global') scope = 'global';
        const cacheRoot = this._getCacheRoot(scope);
        if (payload.data) {
            if (payload.path && payload.path.length > 0) {
                let current = (cacheRoot[payload.name as string] as OicppVarData | null);
                if (current) {
                    for (let i = 0; i < payload.path.length - 1; i++) {
                        const idx = payload.path[i] as number;
                        if (current.children && current.children[idx]) {
                            current = current.children[idx];
                        } else {
                            current = null;
                            break;
                        }
                    }
                    if (current && current.children) {
                        const lastIdx = payload.path[payload.path.length - 1] as number;
                        if (current.children[lastIdx]) {
                            current.children[lastIdx] = payload.data as OicppVarData;
                        }
                    }
                }
            } else {
                cacheRoot[payload.name as string] = payload.data as OicppVarData;
            }

            if (scope === 'watch') {
                this.pendingWatchRemovals.delete(payload.name as string);
                const alias = (payload.data as OicppVarData | null | undefined)?.expression || (payload.data as OicppVarData | null | undefined)?.backendName || (payload.data as OicppVarData | null | undefined)?.varObjectName;
                if (alias) {
                    this.pendingWatchRemovals.delete(String(alias));
                }
            }
        }
        this._renderVariableGroup('#local-variables', this.variableCache.local, 'local');
        this._renderVariableGroup('#global-variables', this.variableCache.global, 'global');
        this._renderVariableGroup('#watch-variables', this.variableCache.watches, 'watch');
    }

    _renderVariables(v: { local?: unknown; watches?: unknown; global?: unknown; [key: string]: unknown } | null | undefined) {
        console.log('[DebugPanel] _renderVariables:', v);
        if (!this.root) return;
        this.loadingMore.clear();
        this.variableCache = {
            local: v?.local as Record<string, OicppVarData> || {},
            global: v?.global as Record<string, OicppVarData> || {},
            watches: v?.watches as Record<string, OicppVarData> || {}
        };

        if (this.pendingWatchRemovals.size > 0) {
            this.pendingWatchRemovals.forEach((name) => {
                if (this.variableCache.watches && this.variableCache.watches[name]) {
                    delete this.variableCache.watches[name];
                } else {
                    this.pendingWatchRemovals.delete(name);
                }
            });
        }

        this._renderVariableGroup('#local-variables', this.variableCache.local, 'local');
        this._renderVariableGroup('#global-variables', this.variableCache.global, 'global');
        this._renderVariableGroup('#watch-variables', this.variableCache.watches, 'watch');
    }

    _renderVariableGroup(selector: string, variables: unknown, scope: string) {
        scope = this._normalizeScope(scope);
        const root = this.root as HTMLElement;
        const container = root.querySelector(selector);
        if (!container) return;
        const names = Object.keys(variables || {});
        if (names.length === 0) {
            const emptyText = scope === 'watch' ? (window.i18n ? window.i18n.t('debug.noItems') : '暂无') : (window.i18n ? window.i18n.t('debug.none') : '无');
            container.innerHTML = `<div class="no-debug-message">${emptyText}</div>`;
            return;
        }

        const frag = document.createDocumentFragment();

        for (const name of names) {
            if (scope === 'watch' && this.pendingWatchRemovals.has(name)) {
                continue;
            }
            const data = (variables as Record<string, OicppVarData>)[name] || {};
            const nodeEl = this._renderVariableNode({
                scope,
                rootName: name,
                data,
                path: [],
                isRoot: true
            });
            if (nodeEl) frag.appendChild(nodeEl);
        }

        container.innerHTML = '';
        container.appendChild(frag);
    }

    _renderVariableNode({ scope, rootName, data = {}, path = [], isRoot = false }: { scope?: string; rootName?: string | undefined; data?: OicppVarData; path?: unknown[]; isRoot?: boolean }) {
        scope = this._normalizeScope(scope);
        const nodeKey = this._makeNodeKey(scope, rootName, path);
        const item = document.createElement('div');
        item.className = isRoot ? 'variable-item' : 'variable-item variable-child';
        item.dataset.scope = scope;
        item.dataset.name = isRoot ? rootName as string : (data?.name != null ? String(data.name) : '');
        item.dataset.root = rootName as string;
        const pathSegments = Array.isArray(path) ? path.map((seg) => String(seg)) : [];
        item.dataset.path = pathSegments.join(',');
        const backendName = this._resolveBackendName(scope, rootName, data);
        item.dataset.backendName = backendName || rootName || '';

        const header = document.createElement('div');
        header.className = 'variable-header';
        item.appendChild(header);
        (item as { __variableData?: unknown }).__variableData = data;

        const children = data?.children;
        const hasChildren = Array.isArray(children) && children.length > 0;
        const numericCount = Number(data?.elementCount);
        const elementCount = Number.isFinite(numericCount)
            ? numericCount
            : (hasChildren ? children.filter(ch => !ch?.isPlaceholder).length : null);
        const inferredExpandable = this._isExpandableVariable(data, elementCount, hasChildren);
        const extraExpandable = Number.isFinite(Number(data?.numchild)) && Number(data.numchild) > 0;
        const canExpand = inferredExpandable || !!data?.canExpand || extraExpandable;
        const isWatchScope = scope === 'watch';
        const isWatchRoot = isRoot && isWatchScope;
        let shouldShowToggle = canExpand || hasChildren || this._shouldForceToggle(scope, data, elementCount);
        if (isWatchRoot) {
            shouldShowToggle = true;
        }
        const needsLabel = (isRoot && scope === 'watch') || this._shouldEmphasizeToggle(data);
        const isExpanded = this.expandedVars.has(nodeKey);

        let toggleEl: HTMLButtonElement | null = null;
        if (isWatchRoot) {
            toggleEl = document.createElement('button');
            toggleEl.type = 'button';
            toggleEl.className = 'expand-toggle-btn force-visible';
            this._applyForceToggleStyles(toggleEl);
            toggleEl.style.zIndex = '100'; // Ensure on top
            toggleEl.style.position = 'relative';
            this._updateToggleButton(toggleEl, isExpanded);
            header.appendChild(toggleEl);
        }

        if (!toggleEl && shouldShowToggle) {
            toggleEl = document.createElement('button');
            toggleEl.type = 'button';
            toggleEl.className = 'expand-toggle-btn';
            if (needsLabel) toggleEl.classList.add('with-label');
            this._updateToggleButton(toggleEl, isExpanded);
            header.appendChild(toggleEl);
        }

        if (!toggleEl) {
            const spacer = document.createElement('span');
            spacer.className = 'expand-spacer';
            header.appendChild(spacer);
        } else {
            toggleEl.dataset.nodeKey = nodeKey;
            toggleEl.dataset.scope = scope;
            toggleEl.dataset.root = rootName as string;
            toggleEl.dataset.path = item.dataset.path || '';
            toggleEl.dataset.backendName = backendName || rootName || '';
        }

        const nameEl = document.createElement('span');
        nameEl.className = 'variable-name';
        const displayName = isRoot ? rootName : (data?.name != null ? String(data.name) : '');
        nameEl.textContent = displayName as string;
        if (data?.type) {
            nameEl.title = data.type;
        }
        header.appendChild(nameEl);

        const valueEl = document.createElement('span');
        valueEl.className = 'variable-value';
        const rawValue = data?.value != null ? String(data.value) : '';
        const valueText = isRoot ? this._formatValue(data) : rawValue;
        valueEl.textContent = valueText;
        if (rawValue) valueEl.title = rawValue;
        header.appendChild(valueEl);

        let removeBtn: HTMLButtonElement | null = null;
        if (isRoot && scope === 'watch') {
            const rm = document.createElement('button');
            rm.className = 'remove-watch-btn';
            rm.title = window.i18n ? window.i18n.t('debug.remove') : '移除';
            rm.textContent = '×';
            const watchExpression = (data && typeof data.expression === 'string' && data.expression)
                ? String(data.expression)
                : backendName || rootName;
            if (watchExpression) {
                rm.dataset.watchExpression = watchExpression;
            }
            rm.dataset.scope = scope;
            rm.dataset.root = rootName as string;
            rm.dataset.backendName = backendName || rootName || '';
            rm.addEventListener('mousedown', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
            });
            header.appendChild(rm);
            removeBtn = rm;
        }

        const childrenWrap = document.createElement('div');
        childrenWrap.className = 'variable-children';
        if (!isExpanded) {
            (childrenWrap as HTMLElement).style.display = 'none';
        }
        const cds = childrenWrap.dataset;
        cds.nodeKey = nodeKey;
        item.appendChild(childrenWrap);

        header.addEventListener('dblclick', (ev) => {
            if (!toggleEl) return;
            const target = ev.target as Node | null;
            if (removeBtn && (target === removeBtn || removeBtn.contains(target))) return;
            if (target === toggleEl || toggleEl.contains(target)) return;
            ev.preventDefault();
            ev.stopPropagation();
            toggleEl.click();
        });

        if (isExpanded) {
            const latestNode = this._getVariableNode(scope, rootName, path) || data;
            this._renderVariableChildren(childrenWrap, latestNode?.children, rootName, scope, path, latestNode);
        }

        return item;
    }

    _parsePathSegments(pathStr: unknown): Array<string | number> {
        if (!pathStr) return [];
        return (pathStr as string)
            .split(',')
            .filter(segment => segment.length > 0)
            .map((segment: string) => {
                const maybeNumber = Number(segment);
                return Number.isNaN(maybeNumber) ? segment : maybeNumber;
            });
    }

    _handleToggleButtonClick(button: HTMLElement | null | undefined, ev: MouseEvent | undefined) {
        if (!button) return;
        if (ev) {
            ev.preventDefault();
            ev.stopPropagation();
        }
        const item = button.closest('.variable-item');
        if (!item) return;
        const scope = this._normalizeScope(button.dataset.scope || item.dataset.scope);
        const rootName = button.dataset.root || item.dataset.root || item.dataset.name || '';
        const path = this._parsePathSegments(button.dataset.path || item.dataset.path || '');
        const nodeKey = button.dataset.nodeKey
            || item.querySelector('.variable-children')?.dataset.nodeKey
            || this._makeNodeKey(scope, rootName, path);
        const backendName = button.dataset.backendName || item.dataset.backendName || rootName;
        const childrenWrap = item.querySelector(`.variable-children[data-node-key="${nodeKey}"]`) || item.querySelector('.variable-children');
        if (!childrenWrap) return;

        const currentlyExpanded = this.expandedVars.has(nodeKey);
        if (currentlyExpanded) {
            this.expandedVars.delete(nodeKey);
            (childrenWrap as HTMLElement).style.display = 'none';
            this._updateToggleButton(button, false);
            const collapseTarget = backendName || rootName;
            this._ipcSend('debug-collapse-variable', collapseTarget, { scope, path, cacheKey: nodeKey });
            return;
        }

        this.expandedVars.add(nodeKey);
        this._updateToggleButton(button, true);
        (childrenWrap as HTMLElement).style.display = 'block';
        const latestNode = this._getVariableNode(scope, rootName, path);
        const candidate = latestNode || item.__variableData as OicppVarData | null || {} as OicppVarData;
        const childData = Array.isArray(candidate?.children) ? candidate.children : [];
        if (childData.length > 0) {
            this._renderVariableChildren(childrenWrap as HTMLElement, childData, rootName, scope, path, candidate as OicppVarData | null);
            return;
        }

        childrenWrap.innerHTML = '<div class="no-debug-message">' + (window.i18n ? window.i18n.t('debug.loading') : '加载中…') + '</div>';
        const payload: { scope: string; path: unknown; cacheKey: unknown; start: number; varObjectName?: string; expression?: string; count?: number } = {
            scope,
            path,
            cacheKey: nodeKey,
            start: 0
        };
        if (candidate?.varObjectName) payload.varObjectName = candidate.varObjectName;
        if (candidate?.expression) payload.expression = candidate.expression;
        if (candidate?.chunkSize && Number(candidate.chunkSize) > 0) {
            payload.count = Number(candidate.chunkSize);
        }
        const expandTarget = candidate?.expression || candidate?.varObjectName || backendName || rootName;
        this._ipcSend('debug-expand-variable', expandTarget, payload);
    }

    _handleRemoveWatchClick(button: HTMLElement | null | undefined, ev: MouseEvent | undefined) {
        if (!button) return;
        if (ev) {
            ev.preventDefault();
            ev.stopPropagation();
        }
        const item = button.closest('.variable-item');
        if (!item) return;
        const scope = this._normalizeScope(button.dataset.scope || item.dataset.scope);
        if (scope !== 'watch') return;
        const rootName = button.dataset.root || item.dataset.root || item.dataset.name || '';
        const removalKey = button.dataset.watchExpression
            || button.dataset.backendName
            || item.dataset.backendName
            || rootName;
        if (!removalKey) return;

        this._ipcSend('debug-remove-watch', removalKey);
        this._pruneExpandedKeys(scope, removalKey);
        if (removalKey !== rootName) {
            this._pruneExpandedKeys(scope, rootName);
        }
        this.pendingWatchRemovals.add(rootName);
        if (removalKey && removalKey !== rootName) {
            this.pendingWatchRemovals.add(removalKey);
        }
        const cacheRoot = this._getCacheRoot(scope);
        if (cacheRoot) {
            if (Object.prototype.hasOwnProperty.call(cacheRoot, rootName)) {
                delete cacheRoot[rootName];
            }
            if (removalKey && removalKey !== rootName && Object.prototype.hasOwnProperty.call(cacheRoot, removalKey)) {
                delete cacheRoot[removalKey];
            }
        }
        this._renderVariableGroup('#watch-variables', this._getCacheRoot(scope), scope);
        try { item.remove(); } catch (_) { }
    }

    _applyForceToggleStyles(button: HTMLElement | null | undefined) {
        if (!button) return;
        button.classList.add('force-visible');
    }

    _updateToggleButton(button: HTMLElement | null | undefined, expanded: boolean) {
        if (!button) return;
        const forceVisible = button.classList.contains('force-visible');
        const withLabel = button.classList.contains('with-label');
        const arrow = expanded ? '▼' : '▶';
        if (forceVisible) {
            button.textContent = arrow;
        } else if (withLabel) {
            const text = expanded ? (window.i18n ? window.i18n.t('debug.collapse') : '收起') : (window.i18n ? window.i18n.t('debug.expand') : '展开');
            button.innerHTML = `<span class="arrow">${arrow}</span><span class="label">${text}</span>`;
        } else {
            button.textContent = arrow;
        }
        button.setAttribute('aria-label', expanded ? (window.i18n ? window.i18n.t('debug.collapseVar') : '折叠变量') : (window.i18n ? window.i18n.t('debug.expandVar') : '展开变量'));
    }

    _shouldForceToggle(scope: unknown, data: OicppVarData | null | undefined, elementCount: unknown): boolean {
        if (this._normalizeScope(scope) !== 'watch') return false;
        if (!data) return false;
        if (data.isArray || data.isContainer) return true;
        if (Number.isFinite(elementCount as number) && (elementCount as number) > 0) return true;
        const hint = `${data.type || ''} ${data.value || ''}`.toLowerCase();
        if (/std::/.test(hint)) return true;
        const rawVal = String(data.value || '').trim();
        if (rawVal.startsWith('{') && rawVal.endsWith('}')) return true;
        return false;
    }

    _shouldEmphasizeToggle(data: OicppVarData | null | undefined): boolean {
        if (!data) return false;
        if (data.isArray || data.isContainer) return true;
        const hint = `${data.type || ''} ${data.value || ''}`.toLowerCase();
        return /std::/.test(hint);
    }

    _isExpandableVariable(data: OicppVarData | null | undefined, elementCount: unknown, hasChildren: boolean): boolean {
        if (!data) return false;
        if (hasChildren) return true;
        if (elementCount != null && (elementCount as number) > 0) return true;
        if (data.isContainer || data.isArray) return true;
        const typeStr = String(data.type || '');
        const valueStr = String(data.value || '');
        const stdContainerPattern = /std::(vector|array|deque|list|forward_list|basic_string|u8string|u16string|u32string|wstring|set|map|unordered_set|unordered_map|multiset|multimap|queue|stack)\b/;
        if (stdContainerPattern.test(typeStr) || stdContainerPattern.test(valueStr)) return true;
        const trimmed = valueStr.trim();
        if (/^\{.*\}$/.test(trimmed)) return true;
        if (trimmed.includes('{') && trimmed.includes('}')) return true;
        return false;
    }

    _extractChildrenData(scope: string, name: string): OicppVarData[] {
        const node = this._getVariableNode(scope, name, []);
        return Array.isArray(node?.children) ? node.children : [];
    }

    _renderVariableChildren(container: HTMLElement, children: OicppVarData[] | null | undefined, rootName: string | undefined, scope: string, parentPath: unknown[] = [], parentData: OicppVarData | null | undefined = null) {
        scope = this._normalizeScope(scope);
        if (!container) return;
        container.innerHTML = '';
        const list = Array.isArray(children) ? children : [];
        if (list.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'no-debug-message';
            empty.textContent = window.i18n ? window.i18n.t('debug.noChildren') : '无子项';
            container.appendChild(empty);
            return;
        }

        const loadedCount = list.filter(child => !child?.isPlaceholder).length;
        container.dataset.loadedCount = String(loadedCount);

        list.forEach((child, index) => {
            if (child && child.isPlaceholder) {
                const more = document.createElement('div');
                more.className = 'variable-item more-items';
                const label = document.createElement('span');
                label.className = 'variable-name';
                label.textContent = child.name || (window.i18n ? window.i18n.t('debug.more') : '更多…');
                const val = document.createElement('span');
                val.className = 'variable-value';
                val.textContent = child.value || (window.i18n ? window.i18n.t('debug.clickToLoad') : '点击加载更多');
                more.appendChild(label);
                more.appendChild(val);

                more.addEventListener('click', (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    const parentKey = this._makeNodeKey(scope, rootName, parentPath);
                    if (this.loadingMore.has(parentKey)) return;
                    this.loadingMore.add(parentKey);
                    val.textContent = window.i18n ? window.i18n.t('debug.loading') : '加载中…';
                    const latestParent = this._getVariableNode(scope, rootName, parentPath) || parentData;
                    const nextIndex = Number.isFinite(child.nextIndex) ? child.nextIndex : loadedCount;
                    const count = Number.isFinite(child.chunkSize) && (child.chunkSize as number) > 0 ? child.chunkSize : 100;
                    const payload: { scope: string; path: unknown[]; start: unknown; count: unknown; append: boolean; cacheKey: string; varObjectName?: string; expression?: string } = {
                        scope,
                        path: parentPath,
                        start: nextIndex,
                        count,
                        append: true,
                        cacheKey: parentKey
                    };
                    if (latestParent?.varObjectName) payload.varObjectName = latestParent.varObjectName;
                    if (latestParent?.expression) payload.expression = latestParent.expression;
                    const loadMoreTarget = latestParent?.expression || latestParent?.varObjectName || rootName;
                    this._ipcSend('debug-load-more-variable', loadMoreTarget, payload);
                    setTimeout(() => this.loadingMore.delete(parentKey), 800);
                });

                container.appendChild(more);
                return;
            }

            const childPath = parentPath.concat([index]);
            const nodeEl = this._renderVariableNode({
                scope,
                rootName,
                data: child,
                path: childPath,
                isRoot: false
            });
            if (nodeEl) container.appendChild(nodeEl);
        });
    }

    _ipcSend(channel: string, ...args: unknown[]) {
        console.log(`[DebugPanel] Sending IPC: ${channel}`, args);
        try {
            const { ipcRenderer } = require('electron');
            ipcRenderer.send(channel, ...args);
            return;
        } catch (_) { }
        try {
            window?.electron?.ipcRenderer?.send?.(channel, ...args);
            return;
        } catch (_) { }
        try {
            window?.electronAPI?.ipcRenderer?.send?.(channel, ...args);
        } catch (_) { }
    }

    _renderStack(stack: unknown) {
        const root = this.root as HTMLElement;
        const c = root.querySelector('#call-stack');
        if (!c) return;
        c.innerHTML = '';
        if (!Array.isArray(stack) || stack.length === 0) { c.innerHTML = '<div class="no-debug-message">' + (window.i18n ? window.i18n.t('debug.none') : '无') + '</div>'; return; }
        for (let i = 0; i < stack.length; i++) {
            const f = stack[i];
            const el = document.createElement('div');
            el.className = 'callstack-item';

            const info = document.createElement('div');
            info.className = 'frame-info';
            const idx = document.createElement('span');
            idx.className = 'frame-index';
            idx.textContent = `#${i}`;
            const fn = document.createElement('span');
            fn.className = 'frame-function';
            fn.textContent = f.function || (window.i18n ? window.i18n.t('debug.unknownFunction') : '未知函数');
            info.appendChild(idx);
            info.appendChild(document.createTextNode(' '));
            info.appendChild(fn);

            const loc = document.createElement('div');
            loc.className = 'frame-location';
            const fileEl = document.createElement('span');
            fileEl.className = 'frame-file';
            fileEl.textContent = f.file || (window.i18n ? window.i18n.t('debug.unknownFile') : '未知文件');
            loc.appendChild(fileEl);
            if (f.line) {
                const lineEl = document.createElement('span');
                lineEl.className = 'frame-line';
                lineEl.textContent = `:${f.line}`;
                loc.appendChild(lineEl);
            }

            el.appendChild(info);
            el.appendChild(loc);
            c.appendChild(el);
        }
    }

    _formatValue(data: OicppVarData | null | undefined): string {
        if (!data) return '';
        const rawValue = data.value != null ? String(data.value) : '';
        const rawType = data.type != null ? String(data.type) : '';
        let display = rawValue || '';

        const stdMatch = rawValue.match(/\bstd::([a-zA-Z_0-9]+)\b/)
            || rawType.match(/\bstd::([a-zA-Z_0-9]+)\b/);
        if (stdMatch && stdMatch[1]) {
            display = stdMatch[1];
        }
        if (data.isArray || data.isContainer) {
            const cnt = data.elementCount != null ? data.elementCount : '?';
            const typeLabel = data.isArray ? (window.i18n ? window.i18n.t('debug.array') : '数组') : (window.i18n ? window.i18n.t('debug.container') : '容器');
            display = `${typeLabel}[${cnt}] ${display}`;
        }
        if (display.length > 60) display = display.slice(0, 57) + '...';
        return display;
    }
}

if (typeof window !== 'undefined') {
    window.DebugPanel = DebugPanel;
}