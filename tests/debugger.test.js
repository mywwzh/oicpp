const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const { resolveDebugger } = require('../src/debugger-launch');
const { breakpointSnapshot, synchronizeBreakpoints } = require('../src/debug-breakpoints');
const { openDebuggerTerminal } = require('../src/debugger-terminal');
const GDBDebugger = require('../src/gdb-debugger');
const LLDBDebugger = require('../src/lldb-debugger');

test('macOS prefers the LLDB found by Xcode and recognizes an explicitly selected debugger by its version', async () => {
    const systemLLDB = '/Developer/Toolchains/usr/bin/lldb';
    const selectedGDB = '/chosen/tool-with-a-custom-name';
    const selectedLLDB = '/chosen/another-custom-name';
    const calls = [];
    async function execute(command, args) {
        calls.push([command, args[0]]);
        if (command === '/usr/bin/xcrun') return { stdout: systemLLDB + '\n' };
        if (command === selectedGDB) return { stdout: 'GNU gdb (GDB) 16.3' };
        if (args[0] === '--version') return { stdout: 'lldb-1600.0.20\nApple Swift version' };
        return { stdout: 'oicpp-lldb-python-ready\n' };
    }
    const options = { platform: 'darwin', execute };
    assert.equal((await resolveDebugger(options)).command, systemLLDB);
    assert.equal((await resolveDebugger({ ...options, debuggerPath: selectedGDB })).kind, 'gdb');
    assert.equal((await resolveDebugger({ ...options, debuggerPath: selectedLLDB })).kind, 'lldb');
    assert.deepEqual(calls, [
        ['/usr/bin/xcrun', '--find'], [systemLLDB, '--version'], [systemLLDB, '--no-lldbinit'],
        [selectedGDB, '--version'], [selectedLLDB, '--version'], [selectedLLDB, '--no-lldbinit']
    ]);
});

test('an explicit unusable debugger is reported and automatic selection can fall back to GNU GDB', async () => {
    async function execute(command, args) {
        if (command === 'gdb') return { stdout: 'GNU gdb (GDB) 16.3' };
        if (command === '/usr/bin/xcrun') return { stdout: '/tools/lldb\n' };
        if (args[0] === '--version') return { stdout: 'lldb version 19.1.7' };
        return { stdout: 'script could not be executed\n' };
    }
    const options = { platform: 'darwin', execute };
    assert.equal((await resolveDebugger(options)).kind, 'gdb');
    await assert.rejects(resolveDebugger({ ...options, debuggerPath: '/tools/lldb' }), /内置 Python/);
});

test('breakpoint synchronization preserves separate source files and is idempotent', async () => {
    const a = path.resolve('first.cpp');
    const b = path.resolve('second.hpp');
    const c = path.resolve('third.hpp');
    let sequence = 3;
    const points = [
        { number: 1, file: a, line: 8, resolvedLine: 9 },
        { number: 2, file: a, line: 8, resolvedLine: 9 },
        { number: 3, file: c, line: 8 }
    ];
    const session = {
        getBreakpoints: () => points.slice(),
        async setBreakpoint(file, line) { points.push({ number: ++sequence, file, line }); },
        async removeBreakpoint(number) { points.splice(points.findIndex(point => point.number === number), 1); }
    };
    const desired = breakpointSnapshot([{ file: a, line: 8 }, { file: b, line: 8 }, { file: b, line: 8 }], a);
    assert.deepEqual(await synchronizeBreakpoints(session, desired), []);
    assert.deepEqual(points.map(point => [point.number, point.file, point.line]), [[1, a, 8], [4, b, 8]]);
    assert.deepEqual(await synchronizeBreakpoints(session, desired), []);
    assert.equal(sequence, 4);
});

function loadRenderer(file, className, globals) {
    const context = vm.createContext({
        ...globals, self: { MonacoEnvironment: {} }, logInfo() {}, logWarn() {}, logError() {},
        document: { addEventListener() {} }
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/renderer/js', file), 'utf8'), context);
    return vm.runInContext(className, context);
}

test('an editor reopened during a session restores breakpoint decorations without confusing execution highlights', () => {
    const range = class { constructor(line) { this.startLineNumber = line; } };
    const mouse = { GUTTER_GLYPH_MARGIN: 1 };
    const Manager = loadRenderer('monaco-editor-manager.js', 'MonacoEditorManager', {
        window: { process: { platform: 'darwin' } }, monaco: { Range: range, editor: { MouseTargetType: mouse } }
    });
    const manager = Object.assign(Object.create(Manager.prototype), {
        debugBreakpointsByFile: new Map(), tabIdToFilePath: new Map(), editors: new Map()
    });
    function open(file, tabId) {
        const decorations = new Map();
        let sequence = 0;
        let click;
        const model = { getLineCount: () => 10, getDecorationRange: id => decorations.get(id) };
        const editor = {
            getModel: () => model, getFilePath: () => file, filePath: file,
            onMouseDown: handler => { click = line => handler({ target: { type: 1, position: { lineNumber: line } } }); },
            deltaDecorations(remove, add) {
                remove.forEach(id => decorations.delete(id));
                return add.map(entry => { decorations.set(++sequence, entry.range); return sequence; });
            }
        };
        manager.editors.set(tabId, editor);
        manager._initBreakpointSupport(editor, null, tabId);
        return { click, editor };
    }
    const file = '/tmp/test.cpp';
    const first = open(file, 'first');
    first.click(4);
    first.editor.highlightLine(6);
    manager.editors.delete('first');
    const second = open(file, 'second');
    assert.deepEqual(Array.from(second.editor.getBreakpoints(), point => point.line), [4]);
    second.click(4);
    assert.equal(manager.getAllBreakpoints().length, 0);
});

test('the toolbar follows debugger state and a recoverable panel error keeps terminal input connected', () => {
    const Panel = loadRenderer('sidebar/debugPanel.js', 'DebugPanel', { window: {} });
    const controls = new Map();
    const panel = Object.create(Panel.prototype);
    panel.root = { querySelector(id) {
        if (!controls.has(id)) controls.set(id, {});
        return controls.get(id);
    } };
    for (const [state, start, resume, step, stop] of [
        ['idle', true, false, false, false],
        ['starting', false, false, false, true],
        ['ready', false, true, false, true],
        ['running', false, false, false, true],
        ['paused', false, true, true, true]
    ]) {
        panel._setToolbarState(state);
        assert.deepEqual(['#dbg-start', '#dbg-continue', '#dbg-step-into', '#dbg-stop']
            .map(id => !controls.get(id).disabled), [start, resume, step, stop]);
    }

    const App = loadRenderer('main.js', 'OICPPApp', { window: {} });
    let unbound = 0;
    const app = Object.assign(Object.create(App.prototype), {
        _debugPhase: 'paused', isDebugging: true,
        unbindDebugTerminalBridge() { unbound++; },
        updateDebugControlsState() {}, showMessage() {}, t(_key, _args, fallback) { return fallback; }
    });
    app.onDebugError('变量已经失效');
    assert.equal(unbound, 0);
    assert.equal(app.isDebugging, true);
    app.onDebugError({ message: '调试器连接已结束', fatal: true });
    assert.equal(unbound, 1);
    assert.equal(app.isDebugging, false);
});

const eventAfter = async (session, name, action) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    const event = once(session, name, { signal: controller.signal });
    event.catch(() => {});
    try {
        await action();
        return (await event)[0];
    } finally {
        clearTimeout(timer);
        controller.abort();
    }
};

for (const [name, Backend, command] of [
    ['GDB', GDBDebugger, process.env.OICPP_TEST_GDB],
    ['LLDB', LLDBDebugger, process.env.OICPP_TEST_LLDB]
]) {
    test(`${name}: multi-file breakpoints, steps, watches and input buffered across a stop`, {
        skip: !command && 'set the debugger executable path in OICPP_TEST_GDB or OICPP_TEST_LLDB',
        timeout: 30_000
    }, async t => {
        const { native } = require('node-pty');
        const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'oicpp-debugger-test-'));
        t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
        const project = path.join(workspace, 'debug fixtures');
        fs.mkdirSync(project);
        const source = path.join(project, 'main.cpp');
        const header = path.join(project, 'increment.hpp');
        const executable = path.join(project, 'program');
        fs.writeFileSync(header, [
            'inline int increment(int number) {',
            '    struct Pair { int first; int second; } values{number, number + 1};',
            '    return values.second;',
            '}'
        ].join('\n') + '\n');
        fs.writeFileSync(source, [
            '#include <iostream>',
            '#include "increment.hpp"',
            'int main() {',
            '    int value = 0;',
            '    std::cout << "READY" << std::endl;',
            '    std::cin >> value;',
            '    int result = increment(value);',
            '    std::cout << "RESULT " << result << std::endl;',
            '    return result == 42 ? 0 : 1;',
            '}'
        ].join('\n') + '\n');
        const compile = spawnSync(process.env.CXX || (process.platform === 'darwin' ? 'clang++' : 'g++'),
            ['-g', '-O0', source, '-o', executable], { encoding: 'utf8' });
        assert.equal(compile.status, 0, compile.stderr);

        const session = new Backend();
        let output = '';
        const terminal = openDebuggerTerminal(native.open, text => { output += text; }, error => { throw error; });
        t.after(async () => {
            await session.stop();
            terminal.close();
        });
        const options = { debuggerPath: command, disableInit: true, cwd: project,
            privateTerminal: true, noNewConsole: true, inferiorTTY: terminal.path };
        await session.start(executable, source, options);
        const desired = breakpointSnapshot([{ file: source, line: 5 }, { file: header, line: 3 }]);
        assert.deepEqual(await synchronizeBreakpoints(session, desired), []);
        assert.deepEqual(await synchronizeBreakpoints(session, desired), []);
        assert.equal(session.getBreakpoints().length, 2);

        const inputStop = await eventAfter(session, 'stopped', () => session.run());
        assert.equal(fs.realpathSync(inputStop.file), fs.realpathSync(source));
        assert.equal(inputStop.line, 5);
        assert.equal(await terminal.write('41\r'), true);
        const headerStop = await eventAfter(session, 'stopped', () => session.run());
        assert.equal(fs.realpathSync(headerStop.file), fs.realpathSync(header));
        assert.equal(headerStop.line, 3);
        await session.addWatchVariable('number');
        assert.equal(session.getVariables().watches.number.value, '41');
        const expanded = await session.expandVariable('values', { scope: 'local' });
        assert.deepEqual(expanded.data.children.map(child => child.value), ['41', '42']);
        await session.updateCallStack();
        assert.deepEqual(session.getCallStack().slice(0, 2).map(frame => frame.function.split('(')[0].trim()),
            ['increment', 'main']);
        assert.deepEqual(await synchronizeBreakpoints(session, breakpointSnapshot([])), []);
        assert.equal(session.getBreakpoints().length, 0);
        await eventAfter(session, 'stopped', () => session.stepOut());
        await eventAfter(session, 'stopped', () => session.stepOver());
        const exit = await eventAfter(session, 'program-exited', () => session.run());
        assert.equal(exit.exitCode ?? 0, 0);
        for (let retry = 0; retry < 30 && !output.includes('RESULT 42'); retry++) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.match(output, /READY\r?\n/);
        assert.match(output, /RESULT 42\r?\n/);
        assert.equal(output.split(/\r?\n/).filter(line => line === '41').length, 1);

        await session.stop();
        terminal.close();
        const restarted = new Backend();
        let markReady;
        const waitingForInput = new Promise(resolve => { markReady = resolve; });
        const nextTerminal = openDebuggerTerminal(native.open, text => {
            if (text.includes('READY')) markReady();
        }, error => { throw error; });
        t.after(async () => {
            await restarted.stop();
            nextTerminal.close();
        });
        await restarted.start(executable, source, { ...options, inferiorTTY: nextTerminal.path });
        assert.equal(restarted.getBreakpoints().length, 0);
        await restarted.run();
        await waitingForInput;
        const interrupted = await eventAfter(restarted, 'stopped', () => restarted.interrupt());
        assert.match(interrupted.reason, /signal|paused/);
        await restarted.stop();
        assert.equal(restarted.isRunning, false);
    });
}
