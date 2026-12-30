const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

const run = promisify(execFile);
const LLDB_PROBE = 'oicpp-lldb-python-ready';

function debuggerEnvironment(compilerPath, platform = process.platform, inherited = process.env) {
    const directories = [];
    if (typeof compilerPath === 'string' && path.isAbsolute(compilerPath)) {
        const directory = path.dirname(compilerPath);
        const root = path.dirname(directory);
        directories.push(directory, path.join(root, 'bin'));
        if (platform === 'win32') directories.push(path.join(root, 'mingw64', 'bin'), path.join(root, 'mingw32', 'bin'));
    }
    if (platform === 'darwin') directories.push('/opt/homebrew/bin', '/usr/local/bin');
    return {
        ...inherited,
        PATH: [...new Set([...directories.filter(directory => fs.existsSync(directory)), inherited.PATH || ''])]
            .filter(Boolean).join(path.delimiter),
        LC_ALL: 'C'
    };
}

function versionKind(output) {
    if (/^\s*GNU gdb\b/im.test(output)) return 'gdb';
    if (/^\s*lldb(?:\s+version\b|-[0-9])/im.test(output)) return 'lldb';
    return null;
}

async function resolveDebugger({
    debuggerPath, compilerPath, platform = process.platform, inherited = process.env, execute = run
} = {}) {
    const env = debuggerEnvironment(compilerPath, platform, inherited);
    const configured = typeof debuggerPath === 'string' ? debuggerPath.trim() : '';
    if (configured && !path.isAbsolute(configured)) throw new Error('请选择 LLDB 或 GDB 的可执行文件。');
    const executeProbe = (command, args) => execute(command, args, {
        env, timeout: 4000, maxBuffer: 64 * 1024, windowsHide: true
    });
    const candidates = new Set();
    if (configured) {
        candidates.add(configured);
    } else if (platform === 'darwin') {
        try {
            const { stdout } = await executeProbe('/usr/bin/xcrun', ['--find', 'lldb']);
            if (path.isAbsolute(stdout.trim())) candidates.add(stdout.trim());
        } catch (_) { }
        candidates.add('lldb');
        candidates.add('gdb');
    } else {
        candidates.add('gdb');
    }

    let lastError;
    for (const command of candidates) {
        try {
            const { stdout, stderr } = await executeProbe(command, ['--version']);
            const output = stdout + '\n' + stderr;
            const kind = versionKind(output);
            if (!kind) throw new Error('文件未报告可识别的 LLDB 或 GNU GDB 版本。');
            if (kind === 'lldb') {
                if (platform === 'win32') throw new Error('此平台的调试器预期为 GNU GDB。');
                const probe = await executeProbe(command, ['--no-lldbinit', '--batch', '-o',
                    'script import lldb; print("oicpp-lldb-" + "python-ready")']);
                if (!probe.stdout.split(/\r?\n/).some(line => line.trim() === LLDB_PROBE)) {
                    throw new Error('当前 LLDB 无法使用内置 Python 调试接口。');
                }
            }
            const version = output.split(/\r?\n/).find(line => versionKind(line))?.trim() || kind;
            return { command, kind, version, env };
        } catch (error) {
            lastError = error;
        }
    }
    if (configured) throw new Error(`所选调试器不可用：${lastError?.message || configured}`);
    if (platform === 'darwin') throw new Error('未找到可用的 LLDB 或 GDB。请安装 Xcode 命令行工具，或在编译器设置中选择调试器。');
    throw new Error('未找到可用的 GNU GDB。请安装 GDB 并确认 IDE 可在 PATH 中找到它。');
}

module.exports = { resolveDebugger, versionKind };
