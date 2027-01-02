export {};
declare const require: (id: string) => any;
type ExecResult = { stdout: string; stderr: string };
type ExecuteFn = (command: string, args: string[], options?: Record<string, unknown>) => Promise<{ stdout: string; stderr: string }>;
interface ResolveOptions { debuggerPath?: string; compilerPath?: string; platform?: NodeJS.Platform; inherited?: NodeJS.ProcessEnv; execute?: ExecuteFn; }
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

const run: ExecuteFn = promisify(execFile) as unknown as ExecuteFn;
const LLDB_PROBE = 'oicpp-lldb-python-ready';

function debuggerEnvironment(compilerPath: string | undefined, platform: NodeJS.Platform = process.platform, inherited: NodeJS.ProcessEnv = process.env) {
    const directories: string[] = [];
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

function versionKind(output: string): 'gdb' | 'lldb' | null {
    if (/^\s*GNU gdb\b/im.test(output)) return 'gdb';
    if (/^\s*lldb(?:\s+version\b|-[0-9])/im.test(output)) return 'lldb';
    return null;
}

async function resolveDebugger({
    debuggerPath, compilerPath, platform = process.platform, inherited = process.env, execute = run
}: ResolveOptions = {}): Promise<{ command: string; kind: 'gdb' | 'lldb'; version: string; env: NodeJS.ProcessEnv }> {
    const env = debuggerEnvironment(compilerPath, platform, inherited);
    const configured = typeof debuggerPath === 'string' ? debuggerPath.trim() : '';
    if (configured && !path.isAbsolute(configured)) throw new Error('请选择 LLDB 或 GDB 的可执行文件。');
    const execFn: (command: string, args: string[], options?: Record<string, unknown>) => Promise<{ stdout: string; stderr: string }> = execute;
    const executeProbe = (command: string, args: string[]): Promise<ExecResult> => execFn(command, args, {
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

    let lastError: Error | undefined;
    for (const command of Array.from(candidates) as string[]) {
        try {
            const { stdout, stderr } = await executeProbe(command as string, ['--version']);
            const output = String(stdout) + '\n' + String(stderr);
            const kind = versionKind(output);
            if (!kind) throw new Error('文件未报告可识别的 LLDB 或 GNU GDB 版本。');
            if (kind === 'lldb') {
                if (platform === 'win32') throw new Error('此平台的调试器预期为 GNU GDB。');
                const probe = await executeProbe(command as string, ['--no-lldbinit', '--batch', '-o',
                    'script import lldb; print("oicpp-lldb-" + "python-ready")']);
                if (!String(probe.stdout).split(/\r?\n/).some((line: string) => line.trim() === LLDB_PROBE)) {
                    throw new Error('当前 LLDB 无法使用内置 Python 调试接口。');
                }
            }
            const version: string = output.split(/\r?\n/).find((line: string) => versionKind(line))?.trim() || (kind as string);
            return { command, kind, version, env };
        } catch (error) {
            lastError = error as Error;
        }
    }
    if (configured) throw new Error(`所选调试器不可用：${lastError?.message || configured}`);
    if (platform === 'darwin') throw new Error('未找到可用的 LLDB 或 GDB。请安装 Xcode 命令行工具，或在编译器设置中选择调试器。');
    throw new Error('未找到可用的 GNU GDB。请安装 GDB 并确认 IDE 可在 PATH 中找到它。');
}

module.exports = { resolveDebugger, versionKind };
