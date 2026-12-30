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
