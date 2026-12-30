const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

function renderer(file, className, window = {}) {
    const source = fs.readFileSync(path.join(__dirname, '../src/renderer/js', file), 'utf8');
    const context = vm.createContext({
        window, document: { addEventListener() {} }, crypto: webcrypto, TextEncoder,
        logInfo() {}, logWarn() {}, logError() {}
    });
    vm.runInContext(source, context);
    return vm.runInContext(className, context).prototype;
}

test('sample compilation keeps the captured file and preserves edits made while saving', async () => {
    let content = 'int main() {}';
    let finishSave;
    let markedFile;
    let compiledFile;
    const editor = { getFilePath: () => '/workspace/a.cpp', getValue: () => content };
    const window = {
        editorManager: { currentEditor: editor },
        tabManager: { markTabAsSavedByUniqueKey: file => { markedFile = file; } },
        electronAPI: {
            saveFile: (file, saved) => {
                assert.equal(file, '/workspace/a.cpp');
                assert.equal(saved, content);
                return new Promise(resolve => { finishSave = resolve; });
            },
            getAllSettings: async () => ({ compilerPath: 'g++' }),
            getPathInfo: async () => ({ dirname: '/workspace' }),
            getUserHome: async () => '/home/test',
            pathJoin: async (...parts) => path.join(...parts),
            ensureDirectory: async () => {},
            compileFile: async ({ inputFile }) => {
                compiledFile = inputFile;
                return { success: true };
            }
        }
    };
    const tester = Object.assign(Object.create(renderer('sidebar/sampleTester.js', 'SampleTester', window)), {
        currentFile: '/workspace/a.cpp', mainCompileCache: {}
    });
    const result = tester.compileCurrentFile();
    content = 'int main() { return 1; }';
    tester.currentFile = '/workspace/b.cpp';
    window.editorManager.currentEditor = { getFilePath: () => tester.currentFile };
    finishSave();
    await result;
    assert.equal(compiledFile, '/workspace/a.cpp');
    assert.equal(markedFile, undefined);
});

test('old sample settings are readable while colliding source paths save independently', async () => {
    const files = new Map([['/workspace/.oicpp/sampleTester/a_b.cpp.json', '{"samples":[{"input":"legacy"}]}']]);
    const window = {
        sidebarManager: { panels: { files: { workspacePath: '/workspace' } } },
        electronAPI: {
            ensureDirectory: async () => {},
            pathJoin: async (...parts) => path.join(...parts),
            checkFileExists: async file => files.has(file),
            readFileContent: async file => files.get(file),
            saveFile: async (file, value) => { files.set(file, value); return true; }
        }
    };
    const tester = Object.create(renderer('sidebar/sampleTester.js', 'SampleTester', window));
    tester.currentFile = '/workspace/a/b.cpp';
    await tester.updateSamplesFilePath();
    const first = tester.samplesFilePath;
    await tester.loadSamples();
    assert.equal(tester.samples[0].input, 'legacy');
    tester.samples[0].input = 'nested';
    await tester.saveSamples();
    tester.currentFile = '/workspace/a_b.cpp';
    await tester.updateSamplesFilePath();
    assert.notEqual(tester.samplesFilePath, first);
    await tester.loadSamples();
    assert.equal(tester.samples[0].input, 'legacy');
    tester.samples[0].input = 'flat';
    await tester.saveSamples();
    assert.equal(JSON.parse(files.get(first)).samples[0].input, 'nested');
});

test('freopen runs with the same sample ID keep separate files and clean their own directory', async () => {
    const removed = [];
    let sequence = 0;
    const window = { electronAPI: {
        createSampleRunDirectory: async () => '/tmp/run-' + (++sequence),
        removeSampleRunDirectory: async dir => { removed.push(dir); },
        pathJoin: async (...parts) => path.join(...parts),
        writeFile: async () => {}
    } };
    const tester = Object.create(renderer('sidebar/sampleTester.js', 'SampleTester', window));
    const sample = { id: 1, freopenInputFile: 'task.in', freopenOutputFile: 'task.out' };
    const [first, second] = await Promise.all([tester.prepareFreopenContext(sample, '1'), tester.prepareFreopenContext(sample, '2')]);
    assert.notEqual(first.outputFilePath, second.outputFilePath);
    await tester.cleanupFreopenContext(first);
    assert.deepEqual(removed, [first.workingDirectory]);
});

test('Markdown preview scrolls and reconnects live updates after being reopened', () => {
    const manager = Object.create(renderer('tabs.js', 'TabManager'));
    const handlers = {};
    const listen = event => callback => {
        handlers[event] = callback;
        return { dispose: () => { delete handlers[event]; } };
    };
    const editor = {
        getValue: () => '# test',
        onDidChangeModelContent: listen('content'),
        onDidScrollChange: listen('scroll')
    };
    manager.monacoEditorManager = { editors: new Map([['editor', editor]]) };
    const renders = [];
    manager.updateMarkdownPreview = container => renders.push(container);
    function open() {
        const tab = { previewContainer: { style: {}, scrollHeight: 500, clientHeight: 100 } };
        manager.setupMarkdownPreviewSync('editor', tab);
        return tab;
    }
    const old = open();
    handlers.scroll({ scrollTop: 100, scrollHeight: 300, viewHeight: 100 });
    assert.equal(old.previewContainer.scrollTop, 200);
    old.disposePreviewSync();
    assert.equal(handlers.content, undefined);
    const reopened = open();
    handlers.content();
    assert.deepEqual(renders, [reopened.previewContainer]);
});
