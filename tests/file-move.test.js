const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

function setup(windows = false) {
    const window = {};
    const document = { addEventListener() {}, querySelector() { return null; } };
    const context = vm.createContext({
        window, self: window, document, navigator: { platform: windows ? 'Win32' : 'Linux' },
        console, logInfo() {}, logWarn() {}, logError() {},
        setTimeout, clearTimeout
    });
    for (const file of ['tabs.js', 'monaco-editor-manager.js', 'sidebar/fileExplorer.js']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/renderer/js', file), 'utf8'), context);
    }
    const manager = vm.runInContext('Object.create(TabManager.prototype)', context);
    const editorManager = Object.create(window.MonacoEditorManager.prototype);
    const explorer = Object.create(window.FileExplorer.prototype);
    Object.assign(manager, {
        tabs: new Map(), groups: new Map(), groupOrder: ['group-1', 'group-2'],
        tabOrder: [], _watchedFiles: new Map(), monacoEditorManager: editorManager,
        refreshTabLabels() {}, isDiscardCloseInProgress() { return false; }
    });
    Object.assign(editorManager, {
        editors: new Map(), tabIdToFilePath: new Map(),
        closeLspDocument() {}, openLspDocument() {}, updateMarkdownPreviewContextKey() {}
    });
    window.tabManager = manager;
    window.monacoEditorManager = editorManager;
    const watched = [];
    const unwatched = [];
    window.electronAPI = {
        async watchFile(file) { watched.push(file); return { success: true }; },
        async unwatchFile(file) { unwatched.push(file); },
        async saveFile(file, content) { fs.writeFileSync(file, content); return true; }
    };
    for (const id of manager.groupOrder) {
        const elements = [];
        manager.groups.set(id, {
            tabs: new Map(), tabOrder: [], activeTabKey: null, elements,
            tabBar: { querySelectorAll() { return elements; } }
        });
    }
    function addTab(file, content, groupId = 'group-1', active = false) {
        const key = file.replace(/\\/g, '/');
        const filename = key.split('/').pop();
        const element = { dataset: { uniqueKey: key, file: filename } };
        const tab = { uniqueKey: key, filePath: file, fileName: filename, tabId: editorManager.generateTabId(filename, file),
            content, modified: true, element, groupId, viewType: 'code' };
        const model = { __oicppFilePath: file };
        const editor = { filePath: file, fileName: filename,
            getValue: () => content, getModel: () => model, getFilePath: () => editor.filePath };
        manager.tabs.set(key, tab);
        editorManager.editors.set(tab.tabId, editor);
        editorManager.tabIdToFilePath.set(tab.tabId, file);
        const group = manager.groups.get(groupId);
        group.elements.push(element);
        manager.syncGroupTabs(groupId);
        manager._watchedFiles.set(manager.normalizeWatchKey(file), { path: file, tabs: new Set([tab.tabId]) });
        if (active) {
            manager.activeTabKey = key;
            manager.activeTab = filename;
            manager.activeGroupId = groupId;
            group.activeTabKey = key;
            editorManager.currentEditor = editor;
            editorManager.currentFilePath = file;
            editorManager.currentFileName = filename;
        }
        return { tab, editor, model };
    }
    const emitter = new EventEmitter();
    window.electronIPC = {
        ipcRenderer: emitter,
        on: emitter.on.bind(emitter),
        async invoke(channel, file) {
            assert.equal(channel, 'check-file-exists');
            return fs.existsSync(file);
        },
        send(channel, from, to) {
            if (channel === 'move-file') {
                try {
                    fs.renameSync(from, to);
                    queueMicrotask(() => emitter.emit('file-moved', {}, from, to));
                } catch (error) {
                    queueMicrotask(() => emitter.emit('file-move-error', {}, from, error.message));
                }
            } else if (channel === 'paste-file') {
                const dest = path.join(to, path.basename(from));
                fs.renameSync(from, dest);
                queueMicrotask(() => emitter.emit('file-pasted', {}, from, dest, 'cut', null));
            } else if (channel === 'rename-file') {
                const dest = path.join(path.dirname(from), to);
                fs.renameSync(from, dest);
                queueMicrotask(() => emitter.emit('file-renamed', {}, from, dest, null));
            } else if (channel === 'save-file') {
                fs.writeFileSync(from, to);
                queueMicrotask(() => emitter.emit('file-saved', {}, from, null));
            } else {
                assert.fail('Unexpected IPC: ' + channel);
            }
        }
    };
    explorer.refresh = () => {};
    explorer.showError = (message) => assert.fail(message);
    explorer.confirmOperation = async () => true;
    return { window, manager, editorManager, explorer, addTab, watched, unwatched };
}

function workspace(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oicpp-file-move-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'A', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(root, 'B'));
    fs.mkdirSync(path.join(root, 'A-other'));
    return root;
}

test('dragging a directory moves every descendant tab and preserves editor buffers when saving', async t => {
    const root = workspace(t);
    const a = path.join(root, 'A');
    const b = path.join(root, 'B');
    const firstPath = path.join(a, 'main.cpp');
    const secondPath = path.join(a, 'nested', 'main.cpp');
    const unrelatedPath = path.join(root, 'A-other', 'main.cpp');
    for (const file of [firstPath, secondPath, unrelatedPath]) fs.writeFileSync(file, 'old content');
    const { manager, explorer, editorManager, addTab, watched, unwatched } = setup();
    const first = addTab(firstPath, 'unsaved first', 'group-1', true);
    const second = addTab(secondPath, 'unsaved second', 'group-2');
    const unrelated = addTab(unrelatedPath, 'unrelated');
    await explorer.moveFiles([{ name: 'A', path: a, type: 'folder' }], b);

    const firstNew = path.join(b, 'A', 'main.cpp');
    const secondNew = path.join(b, 'A', 'nested', 'main.cpp');
    for (const [entry, dest] of [[first, firstNew], [second, secondNew]]) {
        assert.equal(entry.tab.filePath, dest);
        assert.equal(entry.tab.fileName, 'main.cpp');
        assert.equal(entry.editor.getFilePath(), dest);
        assert.equal(entry.model.__oicppFilePath, dest);
        assert.equal(editorManager.tabIdToFilePath.get(entry.tab.tabId), dest);
        assert.equal(manager.tabs.get(dest), entry.tab);
        assert.equal(manager.groups.get(entry.tab.groupId).tabs.get(dest), entry.tab);
        assert.equal(entry.tab.modified, true);
    }
    assert.equal(manager.activeTabKey, firstNew);
    assert.equal(manager.groups.get('group-1').activeTabKey, firstNew);
    assert.equal(editorManager.currentFilePath, firstNew);
    assert.equal(unrelated.tab.filePath, unrelatedPath);
    assert.ok(watched.includes(firstNew) && watched.includes(secondNew));
    assert.ok(unwatched.includes(firstPath) && unwatched.includes(secondPath));
    assert.equal(await manager.autoSaveModifiedTabs(), 3);
    assert.equal(fs.readFileSync(firstNew, 'utf8'), 'unsaved first');
    assert.equal(fs.readFileSync(secondNew, 'utf8'), 'unsaved second');
    assert.equal(fs.existsSync(a), false);
    assert.equal(fs.statSync(path.join(b, 'A')).isDirectory(), true);
});

test('moving or renaming an unopened source never changes the active editor', async t => {
    const root = workspace(t);
    const { manager, explorer, addTab } = setup();
    const openPath = path.join(root, 'open.cpp');
    const active = addTab(openPath, 'important', 'group-1', true);
    const closed = path.join(root, 'closed.cpp');
    fs.writeFileSync(closed, 'closed');
    await explorer.moveFiles([{ name: 'closed.cpp', path: closed, type: 'file' }], path.join(root, 'B'));
    assert.equal(active.tab.filePath, openPath);
    assert.equal(active.editor.getFilePath(), openPath);
    manager.updateTabPathBySource(path.join(root, 'missing.cpp'), path.join(root, 'renamed.cpp'));
    assert.equal(manager.activeTabKey, openPath);
    assert.equal(active.tab.fileName, 'open.cpp');
});

test('Windows directory matching accepts mixed separators and letter case but not sibling prefixes', () => {
    const { manager, addTab } = setup(true);
    const first = addTab('D:/Root/a/子目录/main.cpp', 'first', 'group-1', true);
    const other = addTab('D:/Root/ab/main.cpp', 'other');
    manager.updateTabPathsUnderDirectory('d:\\root\\A', 'D:\\Root\\B\\A');
    assert.equal(first.tab.filePath.replace(/\\/g, '/'), 'D:/Root/B/A/子目录/main.cpp');
    assert.equal(first.tab.modified, true);
    assert.equal(other.tab.filePath, 'D:/Root/ab/main.cpp');
});

test('updating a file path keeps the same editor and supports untitled save-as', () => {
    const { manager, editorManager, addTab } = setup();
    const entry = addTab('/tmp/a.cpp', 'content', 'group-1', true);
    manager.updateTabPathBySource('/tmp/a.cpp', '/tmp/b.cpp');
    assert.equal(entry.tab.fileName, 'b.cpp');
    assert.equal(entry.editor.fileName, 'b.cpp');
    assert.equal(editorManager.currentFileName, 'b.cpp');
    assert.equal(entry.editor.getValue(), 'content');
    const untitled = addTab('untitled.cpp', 'new');
    untitled.tab.filePath = null;
    manager.updateTabPathBySource(null, '/tmp/new.cpp', null, 'untitled.cpp');
    assert.equal(untitled.tab.filePath, '/tmp/new.cpp');
    assert.equal(manager.activeTabKey, '/tmp/b.cpp');
    manager.updateTabPathBySource(null, '/tmp/wrong.cpp', null, 'missing-tab');
    assert.equal(manager.activeTabKey, '/tmp/b.cpp');
});

test('a moved editor remains dirty on subsequent edits and does not share its ID with a new file at the original path', async t => {
    const root = workspace(t);
    const source = path.join(root, 'main.cpp');
    const target = path.join(root, 'B', 'main.cpp');
    fs.writeFileSync(source, 'original disk');
    const { manager, explorer, editorManager, addTab } = setup();
    const original = addTab(source, 'original editor', 'group-1', true);
    const id = original.tab.tabId;
    await explorer.moveFiles([{ name: 'main.cpp', path: source, type: 'file' }], path.join(root, 'B'));
    assert.equal(editorManager.generateTabId('main.cpp', target), id);
    assert.equal(await manager.autoSaveModifiedTabs(), 1);
    assert.equal(original.tab.modified, false);

    fs.writeFileSync(source, 'new disk');
    const recreated = addTab(source, 'new editor');
    assert.notEqual(recreated.tab.tabId, id);
    assert.equal(editorManager.generateTabId('main.cpp', source), recreated.tab.tabId);
    assert.equal(editorManager.editors.get(id), original.editor);
    assert.equal(editorManager.editors.get(recreated.tab.tabId), recreated.editor);
    assert.equal(await manager.autoSaveModifiedTabs(), 1);

    original.editor.getValue = () => 'edited after move';
    editorManager.markEditorModified(id);
    assert.equal(original.tab.modified, true);
    assert.equal(recreated.tab.modified, false);
    editorManager.markFileSaved(path.join(root, 'unopened', 'main.cpp'));
    assert.equal(original.tab.modified, true);
    assert.equal(await manager.autoSaveModifiedTabs(), 1);
    assert.equal(fs.readFileSync(target, 'utf8'), 'edited after move');
    assert.equal(fs.readFileSync(source, 'utf8'), 'new editor');
});

test('cut/paste and rename use the same recursive tab rebinding', async t => {
    const root = workspace(t);
    const sourceDir = path.join(root, 'A');
    const source = path.join(sourceDir, 'nested', 'code.cpp');
    fs.writeFileSync(source, 'disk');
    const { window, manager, explorer, addTab } = setup();
    const entry = addTab(source, 'unsaved', 'group-1', true);
    explorer.hasWorkspace = true;
    explorer.currentPath = root;
    explorer.clipboard = { files: [{ name: 'A', path: sourceDir, type: 'folder' }], operation: 'cut' };
    explorer.pasteFile({ type: 'folder', path: path.join(root, 'B') });
    await new Promise(resolve => setImmediate(resolve));
    const pasted = path.join(root, 'B', 'A', 'nested', 'code.cpp');
    assert.equal(entry.tab.filePath, pasted);
    window.dialogManager = { async showInputDialog() { return 'C'; } };
    await explorer.renameFile({ path: path.join(root, 'B', 'A'), name: 'A', type: 'folder' });
    await new Promise(resolve => setImmediate(resolve));
    const renamed = path.join(root, 'B', 'C', 'nested', 'code.cpp');
    assert.equal(entry.tab.filePath, renamed);
    assert.equal(entry.editor.filePath, renamed);
    assert.equal(await manager.autoSaveModifiedTabs(), 1);
    assert.equal(fs.readFileSync(renamed, 'utf8'), 'unsaved');
});

test('failed move and overwrite of another open editor do not change or discard tabs', async t => {
    const root = workspace(t);
    const source = path.join(root, 'main.cpp');
    const destination = path.join(root, 'B', 'main.cpp');
    fs.writeFileSync(source, 'source disk');
    fs.writeFileSync(destination, 'destination disk');
    const { manager, explorer, addTab } = setup();
    const first = addTab(source, 'source buffer', 'group-1', true);
    const second = addTab(destination, 'destination buffer', 'group-2');
    const errors = [];
    explorer.showError = message => errors.push(message);
    await explorer.moveFiles([{ name: 'main.cpp', path: source, type: 'file' }], path.join(root, 'B'));
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes('已打开'));
    assert.equal(manager.tabs.get(source), first.tab);
    assert.equal(manager.tabs.get(destination), second.tab);
    assert.equal(fs.readFileSync(source, 'utf8'), 'source disk');
    assert.equal(fs.readFileSync(destination, 'utf8'), 'destination disk');

    await explorer.moveFiles([{ name: 'main.cpp', path: source, type: 'file' }], path.join(root, 'missing-directory'));
    assert.equal(errors.length, 2);
    assert.equal(first.tab.filePath, source);
    assert.equal(first.tab.modified, true);
    assert.equal(second.tab.modified, true);
});

test('a rename during a pending LSP save writes to the new path, not the old path', async t => {
    const root = workspace(t);
    const source = path.join(root, 'main.cpp');
    const { explorer, editorManager, addTab } = setup();
    fs.writeFileSync(source, 'disk');
    addTab(source, 'buffer', 'group-1', true);
    let resume;
    editorManager.getDocumentUriForModel = () => new Promise(resolve => { resume = resolve; });
    const save = editorManager.saveFile('main.cpp');
    await explorer.moveFiles([{ name: 'main.cpp', path: source, type: 'file' }], path.join(root, 'B'));
    resume(null);
    assert.equal((await save).success, true);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(path.join(root, 'B', 'main.cpp'), 'utf8'), 'buffer');
});

test('moving a Markdown source preserves its independent preview key', () => {
    const { manager, addTab } = setup();
    const source = addTab('/tmp/A/readme.md', 'text', 'group-1', true);
    const group = manager.groups.get('group-2');
    const key = source.tab.uniqueKey + '::preview';
    const preview = { uniqueKey: key, sourceTabKey: source.tab.uniqueKey, fileName: 'readme.md (预览)',
        filePath: source.tab.filePath, tabId: 'preview', viewType: 'markdown-preview',
        groupId: 'group-2', element: { dataset: { uniqueKey: key } } };
    manager.tabs.set(key, preview);
    group.elements.push(preview.element);
    manager.syncGroupTabs('group-2');
    manager.updateTabPathsUnderDirectory('/tmp/A', '/tmp/B/A');
    assert.equal(manager.tabs.get('/tmp/B/A/readme.md'), source.tab);
    assert.equal(manager.tabs.get('/tmp/B/A/readme.md::preview'), preview);
    assert.equal(preview.sourceTabKey, source.tab.uniqueKey);
    assert.equal(preview.filePath, source.tab.filePath);
    assert.equal(preview.fileName, 'readme.md (预览)');
});

test('main-process local moves suppress old file watcher deletion events and roll back on failure', async t => {
    const root = workspace(t);
    const sourcePath = path.join(root, 'A');
    const targetPath = path.join(root, 'B', 'A');
    const filePath = path.join(sourcePath, 'nested', 'code.cpp');
    fs.writeFileSync(filePath, 'code');

    const main = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
    const slice = (from, to) => main.slice(main.indexOf(from), main.indexOf(to, main.indexOf(from)));
    const callbacks = new Map();
    const watchers = new Map();
    const context = vm.createContext({
        fs, path, process, fileWatchRegistry: watchers, assertWriteAllowed() {},
        ipcMain: { on: (channel, callback) => callbacks.set(channel, callback) },
        logInfo() {}, logError() {}, logWarn() {}
    });
    vm.runInContext(slice('function normalizeWatchKey(', 'function buildContentFingerprint('), context);
    vm.runInContext(slice('function markLocalDeletion(', 'function scheduleWatcherEvent('), context);
    vm.runInContext(slice("    ipcMain.on('move-file',", "    ipcMain.handle('export-settings',"), context);
    const entry = { resolvedPath: filePath, lastLocalSave: 0, lastKnownExists: true,
        lastKnownFingerprint: 'fingerprint', lastObservedMtime: 42, lastEventSignature: 'original' };
    watchers.set(filePath, entry);

    const replies = [];
    const event = { reply: (...args) => replies.push(args) };
    // Renaming a directory into its own subdirectory must fail; the watcher state must be restored.
    await callbacks.get('move-file')(event, sourcePath, path.join(sourcePath, 'nested', 'A'));
    assert.equal(replies[0][0], 'file-move-error');
    assert.equal(entry.lastKnownExists, true);
    assert.equal(entry.lastKnownFingerprint, 'fingerprint');
    assert.equal(entry.lastLocalSave, 0);
    assert.equal(entry.lastEventSignature, 'original');

    await callbacks.get('move-file')(event, sourcePath, targetPath);
    assert.equal(replies[1][0], 'file-moved');
    assert.equal(entry.lastKnownExists, false);
    assert.equal(entry.lastKnownFingerprint, null);
    assert.ok(entry.lastLocalSave > 0);
    assert.equal(fs.readFileSync(path.join(targetPath, 'nested', 'code.cpp'), 'utf8'), 'code');
});
