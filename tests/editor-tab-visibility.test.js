const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup() {
    const window = {};
    const document = { querySelector() { return null; }, getElementById() { return null; }, addEventListener() {} };
    const context = vm.createContext({
        window, self: window, document, console, logInfo() {}, logWarn() {}, logError() {},
        setTimeout, clearTimeout
    });
    for (const file of ['tabs.js', 'monaco-editor-manager.js']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/renderer/js', file), 'utf8'), context);
    }
    const tabs = vm.runInContext('Object.create(TabManager.prototype)', context);
    const manager = Object.create(window.MonacoEditorManager.prototype);
    Object.assign(manager, {
        editors: new Map(), groupContainers: new Map(), tabIdToContainer: new Map(),
        tabIdToGroupId: new Map(), tabIdToFilePath: new Map(), groupActiveTab: new Map(),
        updateMarkdownPreviewContextKey() {}
    });
    Object.assign(tabs, { groups: new Map(), monacoEditorManager: manager });

    function group(id) {
        const children = [];
        const area = {
            children,
            appendChild(pane) {
                if (pane.parentElement) {
                    const old = pane.parentElement.children;
                    old.splice(old.indexOf(pane), 1);
                }
                children.push(pane);
                pane.parentElement = this;
            },
            querySelectorAll(selector) {
                return children.filter(pane => selector.split(',').some(s => pane.classList.contains(s.trim().slice(1))));
            }
        };
        manager.groupContainers.set(id, area);
        tabs.groups.set(id, { editorArea: area });
        return area;
    }

    function pane(area, type = 'monaco-editor-container') {
        const classes = new Set([type, 'active']);
        const element = {
            classList: {
                contains: c => classes.has(c),
                remove: c => classes.delete(c),
                toggle(c, force) { if (force) classes.add(c); else classes.delete(c); }
            },
            style: {}, inert: false
        };
        area.appendChild(element);
        return element;
    }

    function editor(id, groupId, diff = false) {
        const container = pane(manager.groupContainers.get(groupId));
        const instance = {
            fileName: id + '.cpp',
            layoutCount: 0,
            layout() {
                assert.notEqual(container.style.display, 'none');
                assert.equal(container.inert, false);
                assert.equal(container.classList.contains('monaco-editor-inactive'), false);
                this.layoutCount++;
            }
        };
        if (diff) {
            instance.__isDiffEditor = true;
            instance.__diffMeta = { modifiedPath: '/' + id + '.cpp' };
            instance.getModifiedEditor = () => instance;
        }
        manager.editors.set(id, instance);
        manager.tabIdToContainer.set(id, container);
        manager.tabIdToGroupId.set(id, groupId);
        manager.tabIdToFilePath.set(id, '/' + id + '.cpp');
        return { container, instance };
    }

    function assertHidden(container) {
        assert.notEqual(container.style.display, 'none', 'Monaco must retain measurable dimensions while hidden');
        assert.equal(container.classList.contains('monaco-editor-inactive'), true);
        assert.equal(container.inert, true);
    }
    function assertVisible(container) {
        assert.notEqual(container.style.display, 'none');
        assert.equal(container.classList.contains('monaco-editor-inactive'), false);
        assert.equal(container.inert, false);
    }

    return { manager, tabs, group, pane, editor, assertHidden, assertVisible };
}

test('switching between restored tabs retains the inactive editors layout and only activates the selected tab', async () => {
    const { manager, tabs, group, editor, assertHidden, assertVisible } = setup();
    group('group-1');
    group('group-2');
    const first = editor('first', 'group-1');
    const second = editor('second', 'group-1');
    const third = editor('third', 'group-1');
    const split = editor('split', 'group-2');
    for (const id of ['third', 'first', 'second', 'first']) {
        tabs.hideGroupViewContainers('group-1');
        await manager.switchTab(id);
        for (const [key, entry] of [['first', first], ['second', second], ['third', third]]) {
            (key === id ? assertVisible : assertHidden)(entry.container);
        }
        assertVisible(split.container);
        assert.equal(manager.currentFilePath, '/' + id + '.cpp');
        assert.equal(manager.groupActiveTab.get('group-1'), id);
    }
    assert.equal(first.instance.layoutCount, 2);
});

test('switching to non-code views does not collapse Monaco dimensions, while hiding other views normally', async () => {
    const { manager, tabs, group, pane, editor, assertHidden, assertVisible } = setup();
    const area = group('group-1');
    const source = editor('source', 'group-1');
    const pdf = pane(area, 'pdf-viewer-container');
    const preview = pane(area, 'markdown-preview-container');
    const browser = pane(area, 'browser-container');
    tabs.hideGroupViewContainers('group-1');
    assertHidden(source.container);
    for (const view of [pdf, preview, browser]) {
        assert.equal(view.style.display, 'none');
        assert.equal(view.classList.contains('active'), false);
    }
    await manager.switchTab('source');
    assertVisible(source.container);
});

test('moving editors between split groups and showing diff views uses the same visibility policy', async () => {
    const { manager, group, editor, assertHidden, assertVisible } = setup();
    group('group-1');
    const secondArea = group('group-2');
    const code = editor('code', 'group-1');
    const diff = editor('diff', 'group-2', true);
    await manager.switchTab('code');
    await manager.showDiffEditor('diff');
    manager.moveEditorToGroup('code', 'group-2');
    assert.equal(code.container.parentElement, secondArea);
    assertHidden(code.container);
    assertVisible(diff.container);
    await manager.switchTab('code');
    assertVisible(code.container);
    assertHidden(diff.container);
    await manager.showDiffEditor('diff');
    assertHidden(code.container);
    assertVisible(diff.container);
});

test('inactive Monaco containers are visually hidden without losing their layout box', () => {
    const css = fs.readFileSync(path.join(__dirname, '../src/renderer/css/editor.css'), 'utf8');
    const rule = css.match(/\.monaco-editor-container\.monaco-editor-inactive\s*\{([^}]+)\}/);
    assert.ok(rule);
    assert.match(rule[1], /position:\s*absolute/);
    assert.match(rule[1], /inset:\s*0/);
    assert.match(rule[1], /visibility:\s*hidden/);
    assert.match(rule[1], /opacity:\s*0/);
    assert.match(rule[1], /pointer-events:\s*none/);
    assert.doesNotMatch(rule[1], /display:\s*none/);
});
