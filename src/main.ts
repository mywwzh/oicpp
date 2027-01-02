import { app, BrowserWindow, Menu, dialog, shell as electronShell, clipboard as electronClipboard, webContents, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
// 与 base 一致：ipcMain 通过 require 解构（上游 tests/file-move.test.js 按裸 `ipcMain.on(` 切片加载主进程代码）。
const { ipcMain } = require('electron') as typeof import('electron');
import type { MenuItemConstructorOptions, BaseWindow } from 'electron';
import * as http from 'http';
import * as https from 'https';
import * as crypto from 'crypto';
import { URL } from 'url';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { spawn, spawnSync, execSync, type ChildProcess } from 'child_process';
import StreamZip from 'node-stream-zip';
import extractZip from 'extract-zip';
import logger from './utils/logger';
import CONSOLE_PAUSER_SOURCE from './utils/consolepauser-source';
import IntegratedTerminalManager from './terminal-manager';
// 保持 base 的 CommonJS 导出形态：发射 `const GDBDebugger = require('./gdb-debugger');`，兼容上游 tests/debugger.test.js 的 require 构造。
import GDBDebugger = require('./gdb-debugger');
const LLDBDebugger = require('./lldb-debugger') as new () => GDBDebugger;
const { resolveDebugger } = require('./debugger-launch') as {
    resolveDebugger: (opts: { debuggerPath?: string; compilerPath?: string }) => Promise<{ kind: string; command: string; version: string; env: Record<string, string> }>;
};
const { breakpointKey, breakpointSnapshot, synchronizeBreakpoints } = require('./debug-breakpoints') as {
    breakpointKey: (file: string, line: number | string) => string;
    breakpointSnapshot: (points: unknown, currentFile?: string | null) => Array<{ file: string; line: number }>;
    synchronizeBreakpoints: (session: GDBDebugger, desired: Array<{ file: string; line: number }>) => Promise<string[]>;
};
import MultiThreadDownloader from './utils/multi-thread-downloader';

declare function require(id: string): unknown;
declare function decodeBufferAuto(buffer: Buffer): string;

let sevenBinPath: string | null = null;
try {
    sevenBinPath = (require('7zip-bin') as { path7za: string }).path7za;
} catch (_) {
    sevenBinPath = null;
}

// 版本号必须跟随 package.json（发版时只改 package.json / version.txt）。
// 曾经硬编码为 '1.6.2-beta1' 而没有随发版同步，导致 beta2 的安装包仍把自己
// 当成 beta1，于是每次检查更新都认为有新版本，退出时反复提示安装（issue #547）。
function resolveAppVersion() {
    try {
        const pkg = require('../package.json') as { version?: string };
        if (pkg && pkg.version) return String(pkg.version).trim();
    } catch (_) { }
    try {
        const buildInfoPath = path.join(__dirname, 'build-info.json');
        if (fs.existsSync(buildInfoPath)) {
            const info = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
            if (info && info.version) return String(info.version).trim();
        }
    } catch (_) { }
    try {
        const version = app.getVersion();
        if (version) return String(version).trim();
    } catch (_) { }
    return '0.0.0';
}

const APP_VERSION = resolveAppVersion();
const SAVE_ALL_TIMEOUT = 4000;
const EXTERNAL_OPEN_DEDUP_WINDOW_MS = 800;
const recentExternalOpens = new Map<string, number>();
// Compiler probing starts child processes and filesystem scans. Results depend
// on the compiler installation, so reuse them for this application session.
const compilerInfoCache = new Map<string, { includePaths: string[]; target: string }>();
const compilerIncludeCache = new Map<string, { probedStdCxxIncludeDir?: string; stdCxxIncludeDirs?: string[]; searchedStdCxxIncludeDirs?: string[] }>();

// 终止进程树。Windows 上 child.kill() 只结束直接子进程（g++ 的 cc1plus 会残留），
// POSIX 上若 spawn 时设置了 detached，则可以用负 PID 结束整个进程组。
function killProcessTree(child: { pid?: number | undefined; kill: (signal?: NodeJS.Signals | number) => boolean | void }, signal: NodeJS.Signals | number = 'SIGKILL') {
    if (!child) return;
    const pid = child.pid;
    if (!pid) {
        try { child.kill(signal); } catch (_) { }
        return;
    }
    if (process.platform === 'win32') {
        try {
            const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
            killer.on('error', () => { try { child.kill(signal); } catch (_) { } });
            return;
        } catch (_) { }
    } else {
        try {
            process.kill(-pid, signal);
            return;
        } catch (_) { }
    }
    try { child.kill(signal); } catch (_) { }
}

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

// 经用户文件对话框/另存为选中的路径，允许写入工作区外的位置。
const approvedWritePaths = new Set<string>();
function registerApprovedPath(targetPath: string) {
    if (!targetPath || typeof targetPath !== 'string') return;
    try {
        approvedWritePaths.add(path.resolve(targetPath));
        // 允许在同一目录下保存/编译（例如单独打开一个文件后的输出）。
        try {
            const stat = fs.existsSync(targetPath) ? fs.statSync(targetPath) : null;
            if (stat && stat.isFile()) {
                approvedWritePaths.add(path.dirname(path.resolve(targetPath)));
            }
        } catch (_) { }
        if (approvedWritePaths.size > 200) {
            const first = approvedWritePaths.values().next().value as string;
            approvedWritePaths.delete(first);
        }
    } catch (_) { }
}

function isSameOrWithin(childPath: string, rootPath: string) {
    try {
        const child = path.resolve(childPath);
        const root = path.resolve(rootPath);
        const rel = path.relative(root, child);
        return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    } catch (_) {
        return false;
    }
}

function getWorkspaceRoot() {
    return (typeof currentExternalWorkspacePath === 'string' && currentExternalWorkspacePath.trim())
        ? currentExternalWorkspacePath.trim()
        : null;
}

function isPathInWorkspace(targetPath: string) {
    const root = getWorkspaceRoot();
    if (!root) return false;
    return isSameOrWithin(targetPath, root);
}

function assertPathInWorkspace(targetPath: string, action = '操作') {
    if (!targetPath || typeof targetPath !== 'string') {
        throw new Error(`无效的路径（${action}）`);
    }
    if (!isPathInWorkspace(targetPath)) {
        throw new Error(`拒绝在工作区外${action}: ${targetPath}`);
    }
}

function assertWriteAllowed(targetPath: string) {
    if (!targetPath || typeof targetPath !== 'string') {
        throw new Error('无效的文件路径');
    }
    if (isPathInWorkspace(targetPath)) return;
    const oicppDir = path.join(os.homedir(), '.oicpp');
    if (isSameOrWithin(targetPath, oicppDir)) return;
    if (isSameOrWithin(targetPath, os.tmpdir())) return;
    for (const approved of approvedWritePaths) {
        if (isSameOrWithin(targetPath, approved)) return;
    }
    throw new Error(`拒绝写入工作区外未经用户选择的路径: ${targetPath}`);
}

function getPublicSettingsSnapshot() {
    const settingsObj = (settings || {}) as Record<string, unknown>;
    const clone = { ...settingsObj } as { account?: { loginToken?: string; loggedIn?: boolean; [key: string]: unknown } };
    if (settingsObj && (settingsObj as { account?: unknown }).account) {
        clone.account = { ...((settingsObj as { account?: { loginToken?: string } }).account as { loginToken?: string } | undefined) };
        clone.account.loggedIn = !!(settingsObj as { account?: { loginToken?: string } }).account?.loginToken;
        delete clone.account.loginToken;
    }
    return clone;
}

const SETTINGS_ALLOWED_KEYS = new Set([
    'compilerPath', 'debuggerPath', 'pythonInterpreterPath', 'compilerArgs', 'runMode', 'testlibPath', 'font',
    'fontSize', 'terminalFontSize', 'terminalStartupCommand', 'syntaxCheckEnabled', 'lineHeight',
    'theme', 'syntaxColorsByTheme', 'syntaxFontStyles', 'unifiedPreprocessorColor', 'syntaxColors',
    'enableAutoCompletion', 'foldingEnabled', 'stickyScrollEnabled', 'fontLigaturesEnabled',
    'cppTemplate', 'tabSize', 'formatterIndentStyle', 'clangFormatStyle', 'clangFormatRaw',
    'autoSave', 'autoSaveInterval', 'codeSnippets', 'windowOpacity', 'glassEffectEnabled',
    'backgroundImage', 'markdownMode', 'keybindings', 'fileHistory', 'lastOpenTabs',
    'autoOpenLastWorkspace', 'language', 'autoBackupSettings', 'receiveBetaUpdates', 'runAllSamples'
]);

function sanitizeIncomingSettings(payload: Record<string, unknown>) {
    const result: Record<string, unknown> = {};
    const rejected: string[] = [];
    for (const key of Object.keys(payload || {})) {
        if (SETTINGS_ALLOWED_KEYS.has(key)) {
            result[key] = payload[key];
        } else {
            rejected.push(key);
        }
    }
    if (rejected.length > 0) {
        try { logWarn('[设置] 拒绝写入未白名单的键:', rejected); } catch (_) { }
    }
    return result;
}

function assertExecutableAllowed(targetPath: string) {
    if (!targetPath || typeof targetPath !== 'string') {
        throw new Error('无效的可执行文件路径');
    }
    const resolved = path.resolve(targetPath);
    if (isPathInWorkspace(resolved)) return;
    const oicppDir = path.join(os.homedir(), '.oicpp');
    if (isSameOrWithin(resolved, oicppDir) || isSameOrWithin(resolved, os.tmpdir())) return;
    for (const approved of approvedWritePaths) {
        if (isSameOrWithin(resolved, approved)) return;
    }
    const configured = [
        settings?.compilerPath,
        settings?.pythonInterpreterPath,
        settings?.testlibPath,
        settings?.gdbPath
    ];
    if (configured.some((item) => item && isSameOrWithin(resolved, path.resolve(item)))) return;
    throw new Error(`拒绝运行工作区外的可执行文件: ${targetPath}`);
}

function getTempRoots() {
    return [
        path.join(os.homedir(), '.oicpp', 'codeTemp'),
        path.join(os.homedir(), '.oicpp', 'compare')
    ];
}

function resolveTempPath(targetPath: string) {
    const value = String(targetPath || '');
    if (!value) return null;
    for (const root of getTempRoots()) {
        const resolved = path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value);
        if (isSameOrWithin(resolved, root)) {
            return resolved;
        }
    }
    return null;
}

function normalizeExternalOpenUrl(url: string) {
    const value = String(url || '').trim();
    if (!value) {
        return '';
    }

    try {
        return new URL(value).href;
    } catch (_) {
        return value;
    }
}

async function openExternalOnce(url: string) {
    const targetUrl = normalizeExternalOpenUrl(url);
    if (!targetUrl) {
        return false;
    }

    try {
        const parsed = new URL(targetUrl);
        if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
            logWarn('[外部打开] 已阻止不安全协议:', parsed.protocol, targetUrl);
            return false;
        }
    } catch (_) {
        return false;
    }

    const now = Date.now();
    const lastOpenedAt = recentExternalOpens.get(targetUrl) || 0;
    if (now - lastOpenedAt < EXTERNAL_OPEN_DEDUP_WINDOW_MS) {
        return false;
    }

    recentExternalOpens.set(targetUrl, now);
    for (const [key, openedAt] of recentExternalOpens.entries()) {
        if (now - openedAt > EXTERNAL_OPEN_DEDUP_WINDOW_MS * 4) {
            recentExternalOpens.delete(key);
        }
    }

    await electronShell.openExternal(targetUrl);
    return true;
}

function getUserIconPath() {
    const userIconPath = path.join(os.homedir(), '.oicpp', 'oicpp.ico');
    if (fs.existsSync(userIconPath)) {
        return userIconPath;
    }
    return path.join(__dirname, '../oicpp.ico');
}

function getClangdPlatformKey() {
    if (process.platform === 'win32') return 'win32';
    if (process.platform === 'darwin') return 'darwin';
    return 'linux';
}

function getClangdExecutableName() {
    return process.platform === 'win32' ? 'clangd.exe' : 'clangd';
}

let cachedWindowsAnsiCodePage: number | null = null;
let cachedWindowsAnsiEncoding: string | null | undefined = undefined;

function getWindowsAnsiEncodingName() {
    if (process.platform !== 'win32') {
        return null;
    }

    if (cachedWindowsAnsiEncoding !== undefined) {
        return cachedWindowsAnsiEncoding;
    }

    try {
        const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-Command', '[System.Text.Encoding]::Default.CodePage'], {
            encoding: 'utf8',
            timeout: 2000,
            windowsHide: true
        });
        const codePage = parseInt(String(result.stdout || '').trim(), 10);
        cachedWindowsAnsiCodePage = Number.isFinite(codePage) ? codePage : null;
    } catch (_) {
        cachedWindowsAnsiCodePage = null;
    }

    switch (cachedWindowsAnsiCodePage) {
        case 65001:
            cachedWindowsAnsiEncoding = 'utf8';
            break;
        case 936:
            cachedWindowsAnsiEncoding = 'gbk';
            break;
        case 950:
            cachedWindowsAnsiEncoding = 'big5';
            break;
        case 932:
            cachedWindowsAnsiEncoding = 'shift_jis';
            break;
        case 949:
            cachedWindowsAnsiEncoding = 'cp949';
            break;
        case 1250:
            cachedWindowsAnsiEncoding = 'windows-1250';
            break;
        case 1251:
            cachedWindowsAnsiEncoding = 'windows-1251';
            break;
        case 1252:
            cachedWindowsAnsiEncoding = 'windows-1252';
            break;
        case 1253:
            cachedWindowsAnsiEncoding = 'windows-1253';
            break;
        case 1254:
            cachedWindowsAnsiEncoding = 'windows-1254';
            break;
        case 1255:
            cachedWindowsAnsiEncoding = 'windows-1255';
            break;
        case 1256:
            cachedWindowsAnsiEncoding = 'windows-1256';
            break;
        case 1257:
            cachedWindowsAnsiEncoding = 'windows-1257';
            break;
        case 1258:
            cachedWindowsAnsiEncoding = 'windows-1258';
            break;
        default:
            cachedWindowsAnsiEncoding = null;
            break;
    }

    return cachedWindowsAnsiEncoding;
}

function shouldUseAsciiTempCompileFile(inputFile: string) {
    if (process.platform !== 'win32' || typeof inputFile !== 'string' || !inputFile) {
        return false;
    }
    if (!/[^\x00-\x7F]/.test(inputFile)) {
        return false;
    }

    const encoding = getWindowsAnsiEncodingName();
    if (!encoding) {
        return false;
    }

    try {
        const iconv = require('iconv-lite') as { encode: (s: string, encoding: string) => Buffer; decode: (buffer: Buffer, encoding: string) => string };
        const encoded = iconv.encode(inputFile, encoding);
        return iconv.decode(encoded, encoding) !== inputFile;
    } catch (_) {
        return false;
    }
}

function resolveClangdRootFromBundle() {
    const platformKey = getClangdPlatformKey();
    const bundled = app.isPackaged
        ? path.join(process.resourcesPath, 'clangd')
        : path.join(__dirname, '..', 'build', 'clangd', platformKey);
    if (bundled && fs.existsSync(bundled)) {
        return bundled;
    }
    return null;
}

function getUserClangdRoot() {
    return path.join(os.homedir(), '.oicpp', 'LSP');
}

function resolveClangdExecutable(rootDir: string) {
    if (!rootDir) return null;
    const exeName = getClangdExecutableName();
    const candidate = path.join(rootDir, 'bin', exeName);
    return fs.existsSync(candidate) ? candidate : null;
}

function addSystemIncludeDir(flags: string[], includeDir: string) {
    if (!Array.isArray(flags) || !includeDir) {
        return false;
    }

    const normalizedIncludeDir = path.resolve(includeDir);
    if (!fs.existsSync(normalizedIncludeDir)) {
        return false;
    }

    const alreadyAdded = flags.some((flag, index) => {
        if (flag !== '-isystem') {
            return false;
        }
        const currentDir = flags[index + 1];
        return currentDir && path.resolve(currentDir) === normalizedIncludeDir;
    });

    if (alreadyAdded) {
        return false;
    }

    flags.push('-isystem', normalizedIncludeDir);
    return true;
}

function addStdCxxIncludeBundle(flags: string[], includeDir: string) {
    if (!addSystemIncludeDir(flags, includeDir)) {
        return false;
    }

    let currentDir = path.dirname(path.resolve(includeDir));
    let safetyDepth = 0;
    while (currentDir && safetyDepth < 6) {
        const cassertPath = path.join(currentDir, 'cassert');
        if (fs.existsSync(cassertPath)) {
            addSystemIncludeDir(flags, currentDir);
            break;
        }

        const parentDir = path.dirname(currentDir);
        if (!parentDir || parentDir === currentDir) {
            break;
        }

        currentDir = parentDir;
        safetyDepth += 1;
    }

    return true;
}

function collectStdCxxIncludeDirs(compilerPath: string) {
    const candidateRoots: string[] = [];

    if (compilerPath && fs.existsSync(compilerPath)) {
        const compilerDir = path.dirname(compilerPath);
        const compilerRoot = path.dirname(compilerDir);
        candidateRoots.push(
            path.join(compilerRoot, 'include', 'c++'),
            path.join(compilerRoot, 'lib', 'gcc'),
            path.join(compilerRoot, 'lib64', 'gcc'),
            path.join(compilerRoot, 'mingw64', 'include', 'c++'),
            path.join(compilerRoot, 'mingw32', 'include', 'c++')
        );
    }

    const result: string[] = [];
    const seen = new Set<string>();

    const pushIfValid = (dir: string) => {
        if (!dir) return;
        const headerPath = path.join(dir, 'bits', 'stdc++.h');
        if (!fs.existsSync(headerPath)) {
            return;
        }
        const normalized = path.resolve(dir);
        if (seen.has(normalized)) {
            return;
        }
        seen.add(normalized);
        result.push(normalized);
    };

    const scanDirTree = (rootDir: string, maxDepth: number) => {
        if (!rootDir || !fs.existsSync(rootDir)) {
            return;
        }
        const queue: { dir: string; depth: number }[] = [{ dir: rootDir, depth: 0 }];
        while (queue.length > 0) {
            const current = queue.shift();
            if (!current) continue;
            pushIfValid(current.dir);
            if (current.depth >= maxDepth) {
                continue;
            }
            let entries: fs.Dirent[] = [];
            try {
                entries = fs.readdirSync(current.dir, { withFileTypes: true });
            } catch (_) {
                continue;
            }
            for (const entry of entries) {
                if (!entry.isDirectory() || entry.name.startsWith('.')) {
                    continue;
                }
                queue.push({
                    dir: path.join(current.dir, entry.name),
                    depth: current.depth + 1
                });
            }
        }
    };

    for (const rootDir of candidateRoots) {
        if (!fs.existsSync(rootDir)) {
            continue;
        }
        const depth = rootDir.endsWith(path.join('include', 'c++')) ? 4 : 4;
        scanDirTree(rootDir, depth);
    }

    return result;
}

function queryCompilerHeaderIncludeDir(compilerPath: string, headerName = 'bits/stdc++.h') {
    return new Promise<string>((resolve) => {
        if (!compilerPath || !fs.existsSync(compilerPath)) {
            resolve('');
            return;
        }

        const args = ['-print-file-name=' + headerName];
        logInfo('[LSP] 正在查询编译器头文件位置:', compilerPath, args.join(' '));

        let stdout = '';
        let stderr = '';

        const proc = spawn(compilerPath, args, {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true
        });

        const timer = setTimeout(() => {
            try { proc.kill(); } catch (_) {}
        }, 8000);

        proc.stdout.on('data', (data) => {
            stdout += data.toString('utf8');
        });

        proc.stderr.on('data', (data) => {
            stderr += data.toString('utf8');
        });

        proc.on('close', () => {
            clearTimeout(timer);

            const rawOutput = (stdout || stderr).trim().split(/\r?\n/).filter(Boolean).pop() || '';
            if (!rawOutput || rawOutput === headerName) {
                resolve('');
                return;
            }

            const normalizedHeaderPath = path.resolve(rawOutput.trim());
            if (!fs.existsSync(normalizedHeaderPath)) {
                resolve('');
                return;
            }

            const includeDir = path.dirname(path.dirname(normalizedHeaderPath));
            if (fs.existsSync(includeDir)) {
                resolve(includeDir);
                return;
            }

            resolve('');
        });

        proc.on('error', () => {
            clearTimeout(timer);
            resolve('');
        });
    });
}

function searchCompilerTreeForStdCxxIncludeDir(compilerPath: string, headerName = 'bits/stdc++.h') {
    const result: string[] = [];
    const seen = new Set<string>();

    if (!compilerPath || !fs.existsSync(compilerPath)) {
        return result;
    }

    const compilerDir = path.dirname(compilerPath);
    const compilerRoot = path.dirname(compilerDir);
    const searchRoots = [compilerRoot, compilerDir].filter((root, index, array) => root && array.indexOf(root) === index);

    const pushIfValid = (dir: string) => {
        if (!dir) return;
        const headerPath = path.join(dir, headerName);
        if (!fs.existsSync(headerPath)) {
            return;
        }
        const normalized = path.resolve(dir);
        if (seen.has(normalized)) {
            return;
        }
        seen.add(normalized);
        result.push(normalized);
    };

    const scanDirTree = (rootDir: string, maxDepth: number) => {
        if (!rootDir || !fs.existsSync(rootDir)) {
            return;
        }

        const queue: { dir: string; depth: number }[] = [{ dir: rootDir, depth: 0 }];
        while (queue.length > 0) {
            const current = queue.shift();
            if (!current) continue;
            pushIfValid(current.dir);
            if (current.depth >= maxDepth) {
                continue;
            }

            let entries: fs.Dirent[] = [];
            try {
                entries = fs.readdirSync(current.dir, { withFileTypes: true });
            } catch (_) {
                continue;
            }

            for (const entry of entries) {
                if (!entry.isDirectory() || entry.name.startsWith('.')) {
                    continue;
                }
                queue.push({
                    dir: path.join(current.dir, entry.name),
                    depth: current.depth + 1
                });
            }
        }
    };

    for (const rootDir of searchRoots) {
        scanDirTree(rootDir, 5);
    }

    return result;
}

function ensureClangdUserBundle() {
    try {
        const userRoot = getUserClangdRoot();
        const userExe = resolveClangdExecutable(userRoot);
        if (userExe) {
            logInfo('[LSP] clangd 已存在于用户目录:', userExe);
            return { ok: true, root: userRoot };
        }

        const bundledRoot = resolveClangdRootFromBundle();
        if (!bundledRoot) {
            logWarn('[LSP] 未找到打包的 clangd，用户可能不会获得 LSP 支持');
            return { ok: false, error: 'clangd bundle not found' };
        }

        logInfo('[LSP] 从安装包复制 clangd 到用户目录:', bundledRoot, '->', userRoot);
        fs.mkdirSync(userRoot, { recursive: true });
        fs.cpSync(bundledRoot, userRoot, { recursive: true });
        const copiedExe = resolveClangdExecutable(userRoot);
        logInfo('[LSP] clangd 已复制到用户目录:', copiedExe || userRoot);
        return { ok: true, root: userRoot };
    } catch (error: unknown) {
        logWarn('[LSP] 无法复制 clangd 到用户目录:', (error as { message?: string } | null | undefined)?.message || error);
        return { ok: false, error: (error as { message?: string } | null | undefined)?.message || String(error) };
    }
}

/**
 * 运行编译器获取其内置 include 路径 和 target triple
 * 执行 g++ -E -x c++ - -v 并解析输出
 * @param {string} compilerPath - 编译器完整路径
 * @param {string[]} extraArgs - 额外的编译参数（如 -std=c++14）
 * @returns {Promise<{includePaths: string[], target: string}>}
 */
function queryCompilerInfo(compilerPath: string, extraArgs: string[] = []) {
    return new Promise<{ includePaths: string[]; target: string }>((resolve) => {
        const result = { includePaths: [] as string[], target: '' };

        if (!compilerPath || !fs.existsSync(compilerPath)) {
            resolve(result);
            return;
        }

        const args = ['-E', '-x', 'c++', '-', '-v'];
        for (const arg of extraArgs) {
            if (arg && (arg.startsWith('-std=') || arg.startsWith('-m'))) {
                args.push(arg);
            }
        }

        logInfo('[LSP] 正在查询编译器信息:', compilerPath, args.join(' '));

        const runtimeBinPaths = getCompilerRuntimeBinPaths(compilerPath);
        const compilerEnv = {
            ...process.env
        };
        if (runtimeBinPaths.length > 0) {
            compilerEnv.PATH = [...runtimeBinPaths, process.env.PATH || ''].join(path.delimiter);
        }

        let stdout = '';
        let stderr = '';
        let timedOut = false;

        const proc = spawn(compilerPath, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: compilerEnv,
            windowsHide: true
        });

        const timer = setTimeout(() => {
            timedOut = true;
            try { proc.kill(); } catch (_) {}
        }, 10000);

        proc.stderr.on('data', (data) => {
            stderr += data.toString('utf8');
        });

        proc.stdout.on('data', (data) => {
            stdout += data.toString('utf8');
        });

        proc.on('close', (code) => {
            clearTimeout(timer);
            if (timedOut) {
                logWarn('[LSP] 查询编译器信息超时');
                resolve(result);
                return;
            }

            const output = [stderr, stdout].filter(Boolean).join('\n');

            const targetMatch = output.match(/^Target:\s*(\S+)/m);
            if (targetMatch) {
                result.target = targetMatch[1];
                logInfo('[LSP] 从编译器获取 target:', result.target);
            }

            const lines = output.split(/\r?\n/);
            let inSearchList = false;

            for (const line of lines) {
                if (line.includes('search starts here:')) {
                    inSearchList = true;
                    continue;
                }
                if (inSearchList) {
                    if (line.includes('End of search list')) {
                        break;
                    }
                    const trimmed = line.trim();
                    if (trimmed && !trimmed.startsWith('#')) {
                        const cleanPath = trimmed.replace(/\s+$/, '');
                        const normalized = path.resolve(cleanPath);
                        if (fs.existsSync(normalized)) {
                            result.includePaths.push(normalized);
                        } else if (fs.existsSync(cleanPath)) {
                            result.includePaths.push(cleanPath);
                        }
                    }
                }
            }

            if (result.includePaths.length > 0) {
                logInfo('[LSP] 从编译器获取到 ' + result.includePaths.length + ' 个 include 路径');
            } else {
                logWarn('[LSP] 未能从编译器提取 include 路径 (code=' + code + ')');
            }

            resolve(result);
        });

        proc.on('error', (err) => {
            clearTimeout(timer);
            logWarn('[LSP] 查询编译器信息失败:', (err as { message?: string } | null | undefined)?.message || err);
            resolve(result);
        });

        if (proc.stdin) {
            proc.stdin.end();
        }
    });
}

class ClangdLspManager {
    proc: ChildProcess | null;
    buffer: Buffer;
    pending: Map<number, { resolve: (value: unknown) => void; reject: (reason?: unknown) => void; method?: string }>;
    nextId: number;
    procGeneration: number;
    constructor() {
        this.proc = null;
        this.buffer = Buffer.alloc(0);
        this.pending = new Map();
        this.nextId = 1;
        this.procGeneration = 0;
    }

    isRunning() {
        return !!this.proc;
    }

    async start(options: { [key: string]: unknown } = {}) {
        if (this.proc) {
            logInfo('[LSP] clangd 已在运行中，复用了现有进程');
            return { ok: true, alreadyRunning: true };
        }

        const ensured = ensureClangdUserBundle();
        if (!ensured.ok) {
            logError('[LSP] 启动 clangd 失败:', ensured.error || 'clangd bundle missing');
            return { ok: false, error: ensured.error || 'clangd missing' };
        }

        const clangdRoot = ensured.root || getUserClangdRoot();
        const clangdPath = resolveClangdExecutable(clangdRoot);
        if (!clangdPath) {
            logError('[LSP] 未找到 clangd 可执行文件，路径:', clangdRoot);
            return { ok: false, error: 'clangd executable not found' };
        }

        const args = [
            '--offset-encoding=utf-16',
            '--background-index',
            '--completion-style=detailed',
            '--header-insertion=iwyu',
            '--pch-storage=memory'
        ];
        const compilerPath = (options.compilerPath as string) || '';
        if (compilerPath && typeof compilerPath === 'string' && fs.existsSync(compilerPath)) {
            const normalized = compilerPath.replace(/\\/g, '/');
            const dir = path.dirname(normalized);
            const baseName = path.basename(normalized, path.extname(normalized));
            const driverGlob = `${dir}/${baseName}*`;
            args.push(`--query-driver=${driverGlob}`);
            logInfo('[LSP] 配置 query-driver:', driverGlob, '(编译器路径:', compilerPath, ')');
        } else if (compilerPath) {
            logWarn('[LSP] 编译器路径不存在，跳过 --query-driver:', compilerPath);
        }

        // 回退编译参数
        let fallbackFlags = Array.isArray(options.fallbackFlags) ? options.fallbackFlags.filter(Boolean) : [];

        // 如果提供了编译器路径，运行编译器获取真实的 include 路径和 target
        if (compilerPath && fs.existsSync(compilerPath)) {
            try {
                const compilerCacheKey = path.resolve(compilerPath);
                let compilerInfo = compilerInfoCache.get(compilerCacheKey);
                if (!compilerInfo) {
                    compilerInfo = await queryCompilerInfo(compilerPath, fallbackFlags);
                    compilerInfoCache.set(compilerCacheKey, compilerInfo);
                }

                if (compilerInfo.target && compilerInfo.target !== 'x86_64-pc-windows-msvc') {
                    const hasTarget = fallbackFlags.some(f => f.startsWith('--target='));
                    if (!hasTarget) {
                        fallbackFlags.unshift('--target=' + compilerInfo.target);
                        logInfo('[LSP] 设置 target triple:', compilerInfo.target);
                    }
                }

                // 将 include 路径添加为 -isystem 参数
                if (compilerInfo.includePaths.length > 0) {
                    for (const incPath of compilerInfo.includePaths) {
                        addSystemIncludeDir(fallbackFlags, incPath);
                    }
                    logInfo('[LSP] 已将 ' + compilerInfo.includePaths.length + ' 个编译器 include 路径添加到回退参数');
                }

                let compilerIncludes = compilerIncludeCache.get(compilerCacheKey);
                if (!compilerIncludes) {
                    const probedStdCxxIncludeDir = await queryCompilerHeaderIncludeDir(compilerPath, 'bits/stdc++.h');
                    const stdCxxIncludeDirs = collectStdCxxIncludeDirs(compilerPath);
                    const searchedStdCxxIncludeDirs = stdCxxIncludeDirs.length > 0
                        ? []
                        : searchCompilerTreeForStdCxxIncludeDir(compilerPath, 'bits/stdc++.h');
                    compilerIncludes = {
                        probedStdCxxIncludeDir,
                        stdCxxIncludeDirs,
                        searchedStdCxxIncludeDirs
                    };
                    compilerIncludeCache.set(compilerCacheKey, compilerIncludes);
                }

                const { probedStdCxxIncludeDir, stdCxxIncludeDirs, searchedStdCxxIncludeDirs } = compilerIncludes as { probedStdCxxIncludeDir?: string | null; stdCxxIncludeDirs: string[]; searchedStdCxxIncludeDirs: string[] };
                if (probedStdCxxIncludeDir) {
                    addStdCxxIncludeBundle(fallbackFlags, probedStdCxxIncludeDir);
                    logInfo('[LSP] 通过编译器直接探测到标准 C++ 头文件路径:', probedStdCxxIncludeDir);
                }

                if (!fallbackFlags.includes('-Wno-system-headers')) {
                    fallbackFlags.push('-Wno-system-headers');
                }

                if (stdCxxIncludeDirs.length > 0) {
                    for (const includeDir of stdCxxIncludeDirs) {
                        addStdCxxIncludeBundle(fallbackFlags, includeDir);
                    }
                    logInfo('[LSP] 已补充标准 C++ 头文件路径:', stdCxxIncludeDirs.join('; '));
                } else {
                    if (searchedStdCxxIncludeDirs.length > 0) {
                        for (const includeDir of searchedStdCxxIncludeDirs) {
                            addStdCxxIncludeBundle(fallbackFlags, includeDir);
                        }
                        logInfo('[LSP] 已从编译器目录递归搜索到标准 C++ 头文件路径:', searchedStdCxxIncludeDirs.join('; '));
                    }
                }
            } catch (err) {
                logWarn('[LSP] 查询编译器信息时出错:', (err as { message?: string } | null | undefined)?.message || err);
            }
        }

        if (fallbackFlags.length > 0) {
            logInfo('[LSP] 回退编译参数:', fallbackFlags.join(' '));
        }

        if (Array.isArray(options.clangdArgs)) {
            args.push(...options.clangdArgs.filter(Boolean));
        }

        logInfo('[LSP] 正在启动 clangd:', clangdPath, args.join(' '));
        const proc = spawn(clangdPath, args, { stdio: 'pipe' });
        const generation = ++this.procGeneration;
        this.proc = proc;
        proc.stdout.on('data', (data) => this._handleData(data));
        proc.stderr.on('data', (data) => {
            try { logWarn('[clangd]', data.toString('utf8').trim()); } catch (_) {}
        });
        proc.on('exit', (code, signal) => {
            if (generation !== this.procGeneration) {
                logInfo('[LSP] clangd 进程已退出, 但已被新的进程替换, code=' + (code ?? 'null') + (signal ? ', signal=' + signal : ''));
                return;
            }
            logInfo('[LSP] clangd 进程已退出, code=' + (code ?? 'null') + (signal ? ', signal=' + signal : ''));
            this.proc = null;
            this.buffer = Buffer.alloc(0);
            const err = new Error(`clangd exited (${code || '0'})${signal ? ` signal=${signal}` : ''}`);
            this.pending.forEach((entry) => {
                try { entry.reject(err); } catch (_) {}
            });
            this.pending.clear();
        });
        proc.on('error', (err) => {
            logError('[LSP] clangd 进程启动失败:', (err as { message?: string } | null | undefined)?.message || err);
        });
        logInfo('[LSP] clangd 已启动, PID:', proc.pid);
        return { ok: true, clangdPath, args, fallbackFlags };
    }

    async stop() {
        const proc = this.proc;
        if (!proc) {
            return { ok: true };
        }
        logInfo('[LSP] 正在停止 clangd (PID:', proc.pid, ')');
        this.procGeneration += 1;
        this.proc = null;
        this.buffer = Buffer.alloc(0);
        this.pending.forEach((entry) => {
            try { entry.reject(new Error('clangd stopped')); } catch (_) {}
        });
        this.pending.clear();

        await new Promise<void>((resolve) => {
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                resolve();
            };
            const timeout = setTimeout(() => {
                logWarn('[LSP] 停止 clangd 超时，继续重启流程');
                finish();
            }, 2000);
            const onExit = () => {
                clearTimeout(timeout);
                finish();
            };
            proc.once('exit', onExit);
            try {
                proc.kill();
            } catch (_) {
                clearTimeout(timeout);
                finish();
            }
        });

        logInfo('[LSP] clangd 已停止');
        return { ok: true };
    }

    request(method: string, params: Record<string, unknown>) {
        if (!this.proc) {
            return Promise.reject(new Error('clangd not running'));
        }
        const id = this.nextId++;
        const payload = { jsonrpc: '2.0', id, method, params: params || {} };
        this._send(payload);
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject, method });
        });
    }

    notify(method: string, params: Record<string, unknown>) {
        if (!this.proc) {
            return { ok: false, error: 'clangd not running' };
        }
        const payload = { jsonrpc: '2.0', method, params: params || {} };
        this._send(payload);
        return { ok: true };
    }

    _send(payload: Record<string, unknown>) {
        if (!this.proc || !this.proc.stdin) return;
        const json = JSON.stringify(payload);
        const header = `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n`;
        this.proc.stdin.write(header + json, 'utf8');
    }

    _handleData(chunk: Buffer) {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        while (true) {
            const headerEnd = this.buffer.indexOf('\r\n\r\n');
            if (headerEnd === -1) return;
            const headerText = this.buffer.slice(0, headerEnd).toString('utf8');
            const lengthMatch = headerText.match(/content-length:\s*(\d+)/i);
            if (!lengthMatch) {
                this.buffer = this.buffer.slice(headerEnd + 4);
                continue;
            }
            const length = parseInt(lengthMatch[1], 10);
            const messageStart = headerEnd + 4;
            const messageEnd = messageStart + length;
            if (this.buffer.length < messageEnd) {
                return;
            }
            const body = this.buffer.slice(messageStart, messageEnd).toString('utf8');
            this.buffer = this.buffer.slice(messageEnd);
            let payload: Record<string, unknown> | null = null;
            try { payload = JSON.parse(body); } catch (_) { continue; }
            if (payload) this._dispatchMessage(payload);
        }
    }

    _dispatchMessage(message: Record<string, unknown>) {
        if (!message) return;
        if (Object.prototype.hasOwnProperty.call(message, 'id')) {
            const entry = this.pending.get(message.id as number);
            if (!entry) return;
            this.pending.delete(message.id as number);
            if (message.error) {
                logWarn('[LSP] 请求失败, id=' + message.id + ', 方法=' + (entry.method || '?'), (message.error as { message?: string } | null | undefined)?.message || JSON.stringify(message.error));
                entry.reject(new Error((message.error as { message?: string } | null | undefined)?.message || 'clangd error'));
            } else {
                entry.resolve(message.result);
            }
            return;
        }
        if (message.method) {
            if (message.method === 'textDocument/publishDiagnostics') {
                const diagCount = (message.params as { diagnostics?: unknown[] } | undefined)?.diagnostics?.length || 0;
                if (diagCount > 0) {
                    const uri = ((message.params as { uri?: string } | undefined)?.uri || '').replace(/^file:\/\//, '').split('/').pop();
                    logInfo('[LSP] 收到诊断: ' + diagCount + ' 条, 文件: ' + uri);
                }
            }
            if (mainWindow && !mainWindow?.isDestroyed()) {
                mainWindow?.webContents.send('lsp-notification', {
                    method: message.method,
                    params: message.params || null
                });
            }
        }
    }
}

const clangdLspManager = new ClangdLspManager();

let mainWindow: BrowserWindow | null = null;
let sampleTesterServer: http.Server | null = null; // HTTP 服务实例
let competitiveCompanionServer: http.Server | null = null; // Competitive Companion
const terminalManager = new IntegratedTerminalManager({
    sendToRenderer: (channel, payload) => {
        if (!mainWindow || mainWindow?.isDestroyed()) {
            return;
        }
        try {
            mainWindow?.webContents.send(channel, payload);
        } catch (_) { }
    }
});

const AUTH_BASE = 'https://auth.mywwzh.top';
const AUTH_LOGIN_PATH = '/oicpp_ide_login';
const AUTH_VERIFY_PATH = '/api/verify_token';
const AUTH_SERVICE = 'oicpp-ide';
const IDE_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

let ideLoginServer: http.Server | null = null;
let ideLoginState: string | null = null;
let ideLoginTimeout: NodeJS.Timeout | null = null;

let allowMainWindowClose = false;
let allowMainWindowCloseTimer: NodeJS.Timeout | null = null;
let closeRequestInProgress = false;
let closeRequestInProgressTimer: NodeJS.Timeout | null = null;

function armAllowMainWindowClose(timeoutMs = 15000) {
    allowMainWindowClose = true;
    if (allowMainWindowCloseTimer) {
        try { clearTimeout(allowMainWindowCloseTimer); } catch (_) { }
    }
    allowMainWindowCloseTimer = setTimeout(() => {
        allowMainWindowClose = false;
        allowMainWindowCloseTimer = null;
    }, timeoutMs);
}

function resetCloseGuards() {
    allowMainWindowClose = false;
    closeRequestInProgress = false;
    if (allowMainWindowCloseTimer) {
        try { clearTimeout(allowMainWindowCloseTimer); } catch (_) { }
        allowMainWindowCloseTimer = null;
    }
    if (closeRequestInProgressTimer) {
        try { clearTimeout(closeRequestInProgressTimer); } catch (_) { }
        closeRequestInProgressTimer = null;
    }
}

function requestRendererCloseConfirmation(context = '关闭窗口') {
    if (!mainWindow || mainWindow?.isDestroyed()) return;
    if (closeRequestInProgress) return;
    closeRequestInProgress = true;
    if (closeRequestInProgressTimer) {
        try { clearTimeout(closeRequestInProgressTimer); } catch (_) { }
    }
    closeRequestInProgressTimer = setTimeout(() => {
        closeRequestInProgress = false;
        closeRequestInProgressTimer = null;
    }, 10000);

    try {
        mainWindow?.webContents.send('app-close-requested', { context });
    } catch (e: unknown) {
        try { logWarn(`[${context}] 无法通知渲染进程弹出关闭确认:`, (e as { message?: string } | null | undefined)?.message || String(e)); } catch (_) { }
        closeRequestInProgress = false;
    }
}

function isLocalAddress(address: string) {
    const addr = String(address || '');
    return addr === '127.0.0.1' || addr === '::1' || addr.startsWith('::ffff:127.0.0.1');
}

function clearIdeLoginServer() {
    if (ideLoginTimeout) {
        try { clearTimeout(ideLoginTimeout); } catch (_) { }
        ideLoginTimeout = null;
    }
    if (ideLoginServer) {
        try { ideLoginServer.close(); } catch (_) { }
        ideLoginServer = null;
    }
    ideLoginState = null;
}

function broadcastIdeLoginState(payload: Record<string, unknown>) {
    if (mainWindow && !mainWindow?.isDestroyed()) {
        try { mainWindow?.webContents.send('ide-login-updated', payload); } catch (_) { }
    }
}

function broadcastIdeLoginError(message: string) {
    if (mainWindow && !mainWindow?.isDestroyed()) {
        try { mainWindow?.webContents.send('ide-login-error', { message }); } catch (_) { }
    }
}

function sendLoginHtml(res: { writeHead: (code: number, headers: Record<string, string>) => void; end: (data: string) => void }, title: string, message: string, statusCode = 200) {
    const escapeHtml = (input: string) => String(input || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    const safeTitle = escapeHtml(title);
    const safeMsg = escapeHtml(message);
    const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>${safeTitle}</title></head><body style="font-family: sans-serif; padding: 24px;"><h2>${safeTitle}</h2><p>${safeMsg}</p><p>你可以关闭此页面。</p></body></html>`;
    try {
        res.writeHead(statusCode, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
    } catch (_) {
        try { res.end(''); } catch (_) { }
    }
}

function verifyIdeLoginToken(payload: Record<string, unknown>) {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify(payload || {});
        const req = https.request(`${AUTH_BASE}${AUTH_VERIFY_PATH}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body)
            },
            timeout: 10000
        }, (res) => {
            let data = '';
            res.on('data', (chunk: Buffer) => { data += chunk; });
            res.on('end', () => {
                try {
                    const json = JSON.parse(data || '{}');
                    resolve(json);
                } catch (err) {
                    reject(err);
                }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => {
            try { req.destroy(new Error('请求超时')); } catch (_) { }
        });
        req.write(body);
        req.end();
    });
}

async function handleIdeLoginCallback(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!req || !res) return;

    if (!isLocalAddress(req.socket?.remoteAddress || '')) {
        logWarn('[登录] 回调来源非法:', { remoteAddress: req.socket?.remoteAddress || '' });
        sendLoginHtml(res, '登录失败', '非法回调来源。', 403);
        clearIdeLoginServer();
        return;
    }

    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    if (reqUrl.pathname !== '/callback') {
        logWarn('[登录] 回调路径无效:', { path: reqUrl.pathname || '' });
        sendLoginHtml(res, '未找到', '回调路径无效。', 404);
        return;
    }

    const params = reqUrl.searchParams;
    const uid = params.get('uid');
    const username = params.get('username');
    const timestamp = params.get('timestamp');
    const token = params.get('token');
    const accessToken = params.get('access_token');
    const service = params.get('service');
    const state = params.get('state');

    if (!state || state !== ideLoginState) {
        logWarn('[登录] 状态校验失败:', { hasState: !!state, match: state === ideLoginState });
        sendLoginHtml(res, '登录失败', '状态校验失败。');
        broadcastIdeLoginError('状态校验失败');
        clearIdeLoginServer();
        return;
    }

    if (!uid || !username || !timestamp || !token || service !== AUTH_SERVICE) {
        logWarn('[登录] 回调参数校验失败:', {
            hasUid: !!uid,
            hasUsername: !!username,
            hasTimestamp: !!timestamp,
            hasToken: !!token,
            service: service || ''
        });
        sendLoginHtml(res, '登录失败', '回调参数不完整或服务标识不匹配。');
        broadcastIdeLoginError('回调参数不完整');
        clearIdeLoginServer();
        return;
    }

    try {
        const verifyResult = (await verifyIdeLoginToken({ uid, username, timestamp, token, service })) as { success?: boolean; user?: { username?: string }; code?: string; error?: string; message?: string; access_token?: string; login_token?: string; token?: string } | null;
        if (!verifyResult || verifyResult.success !== true || !verifyResult.user) {
            logWarn('[登录] 验证失败:', {
                success: verifyResult?.success,
                code: verifyResult?.code,
                error: verifyResult?.error || verifyResult?.message || ''
            });
            sendLoginHtml(res, '登录失败', verifyResult?.error || '验证失败。');
            broadcastIdeLoginError(verifyResult?.error || '验证失败');
            clearIdeLoginServer();
            return;
        }

        const resolvedToken = accessToken
            || verifyResult?.access_token
            || verifyResult?.login_token
            || verifyResult?.token
            || '';
        if (!resolvedToken) {
            logWarn('[登录] 未获取到登录凭证:', {
                hasAccessToken: !!accessToken,
                hasVerifyAccessToken: !!verifyResult?.access_token,
                hasVerifyLoginToken: !!verifyResult?.login_token,
                hasVerifyToken: !!verifyResult?.token
            });
            sendLoginHtml(res, '登录失败', '未获取到登录凭证。');
            broadcastIdeLoginError('未获取到登录凭证');
            clearIdeLoginServer();
            return;
        }

        (settings as Record<string, unknown>).account = {
            user: verifyResult.user,
            loginToken: resolvedToken,
            loggedInAt: Date.now()
        };
        saveSettings();
        try {
            logInfo('[登录] 登录信息已保存:', ((settings as Record<string, unknown>)?.account as { user?: { username?: string } } | undefined)?.user?.username || 'unknown');
        } catch (_) { }

        try {
            sendHeartbeat('start', verifyResult.user?.username || '');
        } catch (_) { }

        sendLoginHtml(res, '登录成功', '已完成登录。');
        broadcastIdeLoginState({ loggedIn: true, user: verifyResult.user, message: '登录成功' });
        clearIdeLoginServer();
    } catch (err: unknown) {
        logError('[登录] 验证请求失败:', (err as { message?: string } | null | undefined)?.message || err);
        sendLoginHtml(res, '登录失败', '验证请求失败。');
        broadcastIdeLoginError('验证请求失败');
        clearIdeLoginServer();
    }
}

function startIdeLoginFlow() {
    if (ideLoginServer) {
        return Promise.resolve({ ok: false, message: '登录流程正在进行，请稍候完成。' });
    }

    return new Promise((resolve) => {
        const state = crypto.randomBytes(16).toString('hex');
        ideLoginState = state;

        ideLoginServer = http.createServer((req, res) => {
            handleIdeLoginCallback(req, res);
        });

        ideLoginServer.on('error', (err) => {
            logError('[登录] 本地回调服务失败:', (err as { message?: string } | null | undefined)?.message || err);
            broadcastIdeLoginError('本地回调服务启动失败');
            clearIdeLoginServer();
        });

        (ideLoginServer as http.Server).listen(0, '127.0.0.1', async () => {
            try {
                const port = ((ideLoginServer as http.Server).address() as { port: number }).port;
                const redirect = `http://127.0.0.1:${port}/callback`;
                const loginUrl = `${AUTH_BASE}${AUTH_LOGIN_PATH}?redirect=${encodeURIComponent(redirect)}&service=${encodeURIComponent(AUTH_SERVICE)}&state=${encodeURIComponent(state)}`;
                await electronShell.openExternal(loginUrl);
                ideLoginTimeout = setTimeout(() => {
                    broadcastIdeLoginError('登录超时，请重试');
                    clearIdeLoginServer();
                }, IDE_LOGIN_TIMEOUT_MS);
                resolve({ ok: true });
            } catch (err: unknown) {
                logError('[登录] 打开浏览器失败:', (err as { message?: string } | null | undefined)?.message || err);
                broadcastIdeLoginError('打开浏览器失败');
                clearIdeLoginServer();
                resolve({ ok: false, message: '打开浏览器失败' });
            }
        });
    });
}

logger.init();
logger.logInfo('OICPP IDE 启动');

process.on('uncaughtException', (err) => {
    try { logger.logerror('[uncaughtException]', err); } catch (_) { }
});
process.on('unhandledRejection', (reason, p) => {
    try { logger.logerror('[unhandledRejection]', { reason, promise: String(p) }); } catch (_) { }
});

(global as unknown as Record<string, (...args: unknown[]) => void>).logInfo = (...args: unknown[]) => { try { logger.logInfo(...args); } catch (_) { } };
(global as unknown as Record<string, (...args: unknown[]) => void>).logwarn = (...args: unknown[]) => { try { logger.logwarn(...args); } catch (_) { } };
(global as unknown as Record<string, (...args: unknown[]) => void>).logerror = (...args: unknown[]) => { try { logger.logerror(...args); } catch (_) { } };
(global as unknown as Record<string, (...args: unknown[]) => void>).logWarn = (global as unknown as Record<string, (...args: unknown[]) => void>).logwarn;
(global as unknown as Record<string, (...args: unknown[]) => void>).logError = (global as unknown as Record<string, (...args: unknown[]) => void>).logerror;

function validateFileName(name: string) {
    if (!name || typeof name !== 'string') {
        return { valid: false, error: '名称不能为空' };
    }

    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
        return { valid: false, error: '名称不能为空' };
    }
    const illegalCharsWin = /[<>:"/\\|?*]/;
    const illegalCharsUnix = /\//;
    
    const illegalChars = process.platform === 'win32' ? illegalCharsWin : illegalCharsUnix;
    
    if (illegalChars.test(trimmedName)) {
        const platformMsg = process.platform === 'win32' 
            ? '文件名不能包含以下字符: < > : " / \\ | ? *'
            : '文件名不能包含字符: /';
        return { valid: false, error: platformMsg };
    }

    if (process.platform === 'win32') {
        const reservedNames = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;
        if (reservedNames.test(trimmedName)) {
            return { valid: false, error: '该名称为系统保留名称，不能使用' };
        }
    }

    if (process.platform === 'win32' && /[\s.]$/.test(name)) {
        return { valid: false, error: '文件名不能以空格或句点结尾' };
    }

    return { valid: true, error: null };
}

interface FileWatchEntry {
    key: string;
    resolvedPath: string;
    watcher: fs.FSWatcher;
    subscribers: Map<string, { count: number }>;
    lastLocalSave: number;
    lastEventSignature: string | null;
    lastObservedMtime: number | null;
    lastKnownExists: boolean;
    lastKnownFingerprint: string | null;
    pendingEventType: string | null;
    eventTimer: NodeJS.Timeout | null;
}

const fileWatchRegistry = new Map<string, FileWatchEntry>();
// A watcher is cheap in isolation, but a bulk rename can generate several events
// for every open file.  Do not let that burst monopolize Electron's main process:
// it also delivers save and child-process stdout IPC messages.
const FILE_WATCH_EVENT_DEBOUNCE_MS = 120;
const MAX_ACTIVE_FILE_WATCHERS = 512;

function normalizeWatchKey(filePath: string) {
    if (!filePath || typeof filePath !== 'string') {
        return null;
    }
    try {
        const resolved = path.resolve(filePath);
        const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        return { key, resolved };
    } catch (error: unknown) {
        try { logger.logwarn('[FileWatch] 规范化路径失败', { filePath, error: (error as { message?: string } | null | undefined)?.message || String(error) }); } catch (_) { }
        return null;
    }
}

function buildContentFingerprint(content: unknown) {
    const text = typeof content === 'string' ? content : String(content ?? '');
    const size = Buffer.byteLength(text, 'utf8');
    const hash = crypto.createHash('sha1').update(text, 'utf8').digest('hex');
    return `${size}:${hash}`;
}

function readFileContentFingerprint(filePath: string) {
    try {
        const content = fs.readFileSync(filePath, 'utf8');
        return buildContentFingerprint(content);
    } catch (_) {
        return null;
    }
}

function writeUtf8FileIfChanged(filePath: string, content: unknown) {
    const nextContent = typeof content === 'string' ? content : String(content ?? '');
    const nextFingerprint = buildContentFingerprint(nextContent);
    let currentFingerprint: string | null = null;

    if (fs.existsSync(filePath)) {
        currentFingerprint = readFileContentFingerprint(filePath);
    }

    if (currentFingerprint && currentFingerprint === nextFingerprint) {
        return {
            changed: false,
            fingerprint: nextFingerprint,
            mtimeMs: null
        };
    }

    fs.writeFileSync(filePath, nextContent, 'utf8');
    let mtimeMs: number | null = null;
    try {
        mtimeMs = fs.statSync(filePath).mtimeMs;
    } catch (_) { }

    return {
        changed: true,
        fingerprint: nextFingerprint,
        mtimeMs
    };
}

function getSubscriberCount(entry: { subscribers?: Map<string, { count: number }> }) {
    if (!entry || !entry.subscribers) return 0;
    let total = 0;
    for (const info of entry.subscribers.values()) {
        if (info && typeof info.count === 'number') {
            total += info.count;
        }
    }
    return total;
}

function disposeWatcher(entry: { eventTimer?: NodeJS.Timeout | null; watcher?: { close: () => void } }, key: string) {
    if (!entry) return;
    if (entry.eventTimer) {
        try { clearTimeout(entry.eventTimer); } catch (_) { }
        entry.eventTimer = null;
    }
    try { entry.watcher?.close(); } catch (_) { }
    if (key) {
        fileWatchRegistry.delete(key);
    }
}

function broadcastExternalChange(entry: { subscribers?: Map<string, { count: number }> }, payload: unknown) {
    if (!entry || !entry.subscribers) return;
    for (const [contentsId, info] of entry.subscribers.entries()) {
        if (!info || info.count <= 0) continue;
        try {
            const target = webContents.fromId(Number(contentsId));
            if (target && !target.isDestroyed()) {
                target.send('external-file-changed', payload);
            } else {
                entry.subscribers.delete(contentsId);
            }
        } catch (error: unknown) {
            try { logger.logwarn('[FileWatch] 推送变更失败', { contentsId, error: (error as { message?: string } | null | undefined)?.message || String(error) }); } catch (_) { }
        }
    }
}

async function handleWatcherEvent(key: string, eventType: string) {
    const entry = fileWatchRegistry.get(key);
    if (!entry) return;

    const now = Date.now();
    if (entry.lastLocalSave && now - entry.lastLocalSave < 750) {
        return;
    }

    let exists = false;
    let mtimeMs: number | null = null;
    let fingerprint: string | null = null;
    try {
        const stat = await fs.promises.stat(entry.resolvedPath);
        exists = true;
        mtimeMs = stat.mtimeMs;
    } catch (_) {
        exists = false;
    }

    if (exists) {
        try {
            const content = await fs.promises.readFile(entry.resolvedPath, 'utf8');
            fingerprint = buildContentFingerprint(content);
        } catch (_) {
            // The file may have disappeared between stat() and readFile() during
            // a move. Treat it as deleted and wait for the next watcher event.
            exists = false;
            mtimeMs = null;
        }
        if (fingerprint && entry.lastKnownExists !== false && entry.lastKnownFingerprint === fingerprint) {
            entry.lastKnownExists = true;
            entry.lastObservedMtime = mtimeMs ?? null;
            return;
        }
    } else if (entry.lastKnownExists === false) {
        return;
    }

    // 异步读文件期间可能已经执行了移动/重命名或取消了监听，不再推送过期事件。
    if (fileWatchRegistry.get(key) !== entry || (entry.lastLocalSave && entry.lastLocalSave >= now)) {
        return;
    }

    let changeType = 'modified';
    if (!exists) {
        changeType = 'deleted';
    } else if (eventType === 'rename') {
        changeType = 'renamed';
    }

    const signature = `${changeType}:${mtimeMs ?? 'NA'}:${fingerprint ?? 'NA'}`;
    if (signature === entry.lastEventSignature) {
        return;
    }
    entry.lastEventSignature = signature;
    entry.lastObservedMtime = mtimeMs ?? null;
    entry.lastKnownExists = exists;
    entry.lastKnownFingerprint = exists ? fingerprint : null;

    const payload = {
        filePath: entry.resolvedPath,
        changeType,
        eventType,
        exists,
        mtimeMs,
        timestamp: now
    };

    broadcastExternalChange(entry, payload);

    if (getSubscriberCount(entry) === 0) {
        disposeWatcher(entry as { eventTimer?: NodeJS.Timeout; watcher?: { close: () => void } }, key);
    }
}

function markLocalSave(filePath: string, state: Record<string, unknown> = {}) {
    const normalized = normalizeWatchKey(filePath);
    if (!normalized) return;
    const entry = fileWatchRegistry.get(normalized.key);
    if (!entry) return;
    entry.lastLocalSave = Date.now();
    entry.lastEventSignature = null;
    entry.lastKnownExists = state.exists !== false;
    if (typeof state.fingerprint === 'string') {
        entry.lastKnownFingerprint = state.fingerprint;
    }
    if (typeof state.mtimeMs === 'number') {
        entry.lastObservedMtime = state.mtimeMs;
    }
}

function markLocalDeletion(filePath: string) {
    const normalized = normalizeWatchKey(filePath);
    if (!normalized) return [];

    const now = Date.now();
    const previousStates = [] as unknown[];
    for (const entry of fileWatchRegistry.values()) {
        if (!entry?.resolvedPath) continue;

        let isDeletedTarget = false;
        try {
            const relative = path.relative(normalized.resolved, entry.resolvedPath);
            isDeletedTarget = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
        } catch (_) { }

        if (!isDeletedTarget) continue;
        previousStates.push({
            entry,
            lastLocalSave: entry.lastLocalSave,
            lastEventSignature: entry.lastEventSignature,
            lastKnownExists: entry.lastKnownExists,
            lastKnownFingerprint: entry.lastKnownFingerprint,
            lastObservedMtime: entry.lastObservedMtime
        });
        entry.lastLocalSave = now;
        entry.lastEventSignature = null;
        entry.lastKnownExists = false;
        entry.lastKnownFingerprint = null;
        entry.lastObservedMtime = null;
    }
    return previousStates;
}

function restoreFileWatchStates(previousStates: unknown[] | undefined) {
    for (const state of previousStates || []) {
        const s = state as { entry?: { lastLocalSave?: number | undefined; lastEventSignature?: string | null | undefined; lastKnownExists?: boolean | undefined; lastKnownFingerprint?: string | null | undefined; lastObservedMtime?: number | null | undefined } | null; lastLocalSave?: number | undefined; lastEventSignature?: string | null | undefined; lastKnownExists?: boolean | undefined; lastKnownFingerprint?: string | null | undefined; lastObservedMtime?: number | null | undefined } | null | undefined;
        if (!s?.entry) continue;
        s.entry.lastLocalSave = s.lastLocalSave;
        s.entry.lastEventSignature = s.lastEventSignature;
        s.entry.lastKnownExists = s.lastKnownExists;
        s.entry.lastKnownFingerprint = s.lastKnownFingerprint;
        s.entry.lastObservedMtime = s.lastObservedMtime;
    }
}

function scheduleWatcherEvent(key: string, eventType: string) {
    const entry = fileWatchRegistry.get(key);
    if (!entry) return;

    // A rename is more informative than a change event on Windows. Coalesce the
    // complete burst into one asynchronous filesystem read.
    entry.pendingEventType = eventType === 'rename' ? 'rename' : (entry.pendingEventType || eventType);
    if (entry.eventTimer) return;
    entry.eventTimer = setTimeout(() => {
        const current = fileWatchRegistry.get(key);
        if (!current || current !== entry) return;
        const pendingEventType = current.pendingEventType || 'change';
        current.pendingEventType = null;
        current.eventTimer = null;
        handleWatcherEvent(key, pendingEventType).catch((error: unknown) => {
            try { logger.logwarn('[FileWatch] 异步事件处理失败', { filePath: current.resolvedPath, error: (error as { message?: string } | null | undefined)?.message || String(error) }); } catch (_) { }
        });
    }, FILE_WATCH_EVENT_DEBOUNCE_MS);
}

function removeRendererWatchers(contentsId: number) {
    if (!contentsId) return;
    for (const [key, entry] of Array.from(fileWatchRegistry.entries())) {
        if (!entry?.subscribers || !entry.subscribers.has(String(contentsId))) continue;
        entry.subscribers.delete(String(contentsId));
        if (getSubscriberCount(entry) === 0) {
            disposeWatcher(entry as { eventTimer?: NodeJS.Timeout; watcher?: { close: () => void } }, key);
        }
    }
}

function disposeAllFileWatchers() {
    for (const [key, entry] of Array.from(fileWatchRegistry.entries())) {
        disposeWatcher(entry as { eventTimer?: NodeJS.Timeout; watcher?: { close: () => void } }, key);
    }
}

const EXTERNAL_OPEN_SUPPORTED_EXTENSIONS = new Set<string>(['.cpp', '.c', '.cc', '.cxx', '.h', '.hpp']);
const pendingExternalOpenQueue: string[] = [];
const pendingExternalFolderQueue: string[] = [];
let rendererReadyForExternalOpens = false;
let processingExternalOpenQueue = false;
let skipAutoOpenWorkspace = false;
let pendingStartupWorkspaceToOpen: string | null = null;
// Tracks the currently open workspace (folder) as reported by the renderer.
// Used to avoid forcibly changing the workspace when an external file is opened
// while a workspace is already open (e.g. double-clicking a .cpp file in Explorer).
let currentExternalWorkspacePath: string | null = null;

function getDefaultSettings() {
    let compilerArgs = '-std=c++14 -O2 -static';
    let cppTemplate = '';
    const compileAndRunShortcut = process.platform === 'darwin' ? 'Ctrl+F11' : 'F11';

    return {
        compilerPath: '',
        debuggerPath: '',
        pythonInterpreterPath: '',
        compilerArgs,
        runMode: normalizeRunModeForPlatform('popup'),
        testlibPath: '', // testlib库路径
        font: 'Consolas',
        fontSize: 14,
        terminalFontSize: 14,
        terminalStartupCommand: '',
        syntaxCheckEnabled: true,
        lineHeight: 0,
        theme: 'dark',
        syntaxColorsByTheme: {},
        syntaxFontStyles: {},
        unifiedPreprocessorColor: false,
        syntaxColors: {
            keyword: '#c586c0',
            string: '#ce9178',
            number: '#b5cea8',
            type: '#4ec9b0',
            function: '#dcdcaa',
            class: '#4ec9b0',
            comment: '#6a9955'
        },
        tabSize: 4,
        formatterIndentStyle: 'editor',
        clangFormatStyle: null,
        clangFormatRaw: '',
        fontLigaturesEnabled: true, // 是否启用编程字体连字（Fira Code 等）
        foldingEnabled: true,
        stickyScrollEnabled: true,
        enableAutoCompletion: true,
        autoSave: true,
        autoSaveInterval: 60000,
        language: 'zh-cn',
        autoBackupSettings: false,
        receiveBetaUpdates: false,
        markdownMode: 'split',
        lastUpdateCheck: '1970-01-01',
        pendingUpdate: null as Record<string, unknown> | null, // 待安装的更新信息
        postInstallNotice: null as Record<string, unknown> | null, // 待展示的更新完成提示
        lastOpen: '', // 最后打开的工作区路径
        autoOpenLastWorkspace: true,
        recentFiles: [] as { path: string; name: string; lastAccessed: string }[], // 最近使用的文件列表
        fileHistory: [] as { path: string; name: string; lastOpened: string }[], // 最近打开的文件历史（按打开时间排序）
        lastOpenTabs: [] as { filePath: string }[], // 上次会话打开的标签页列表（用于自动恢复）
        codeSnippets: [],
        windowOpacity: 1.0,
        glassEffectEnabled: false,
        backgroundImage: '',
        cppTemplate,
        account: null,
        keybindings: {
            formatCode: 'Alt+Shift+S',
            showFunctionPicker: 'Ctrl+Shift+G',
            markdownPreview: 'Ctrl+Shift+V',
            renameSymbol: 'F2',
            deleteLine: 'Ctrl+D',
            duplicateLine: 'Ctrl+E',
            moveLineUp: 'Ctrl+Shift+Up',
            moveLineDown: 'Ctrl+Shift+Down',
            copy: 'Ctrl+C',
            paste: 'Ctrl+V',
            cut: 'Ctrl+X',
            compileCode: 'F9',
            runCode: 'F10',
            compileAndRun: compileAndRunShortcut,
            toggleDebug: 'F5',
            debugContinue: 'F6',
            debugStepOver: 'F7',
            debugStepInto: 'F8',
            debugStepOut: 'Shift+F8',
            cloudCompile: 'F12',
            openTerminal: 'Ctrl+`',
            runAllSamples: process.platform === 'darwin' ? 'Ctrl+Shift+F11' : 'Ctrl+F11'
        }
    };
}

function getDefaultClangFormatStyle() {
    return {
        BasedOnStyle: 'LLVM',
        IndentWidth: 4,
        TabWidth: 4,
        UseTab: 'Never',
        ColumnLimit: 0,
        BreakBeforeBraces: 'Attach',
        AllowShortIfStatementsOnASingleLine: 'Never',
        AllowShortFunctionsOnASingleLine: 'Empty',
        IndentCaseLabels: false,
        PointerAlignment: 'Left',
        SpaceBeforeParens: 'ControlStatements',
        SortIncludes: true,
        AlignConsecutiveAssignments: false,
        AlignConsecutiveDeclarations: false
    };
}

function normalizeClangFormatStyle(raw: Record<string, unknown> | null = null) {
    const defaults = getDefaultClangFormatStyle();
    const normalized: Record<string, unknown> = { ...defaults };
    if (!raw || typeof raw !== 'object') {
        return normalized;
    }

    const toInt = (value: unknown, fallback: number) => {
        const parsed = parseInt(value as string, 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    };
    const toBool = (value: unknown, fallback: boolean) => {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'string') {
            const lowered = value.trim().toLowerCase();
            if (['true', 'yes', 'on'].includes(lowered)) return true;
            if (['false', 'no', 'off'].includes(lowered)) return false;
        }
        return fallback;
    };
    const toEnum = (value: unknown, allowed: string[], fallback: string) => {
        const rawValue = String(value || '').trim();
        if (!rawValue) return fallback;
        const matched = allowed.find((item) => item.toLowerCase() === rawValue.toLowerCase());
        return matched || fallback;
    };

    normalized.BasedOnStyle = toEnum(raw.BasedOnStyle, ['LLVM', 'Google', 'Mozilla', 'Chromium', 'Microsoft', 'WebKit'], defaults.BasedOnStyle);
    normalized.IndentWidth = toInt(raw.IndentWidth, defaults.IndentWidth);
    normalized.TabWidth = toInt(raw.TabWidth, Number(normalized.IndentWidth));
    normalized.UseTab = toEnum(raw.UseTab, ['Never', 'ForIndentation', 'ForContinuationAndIndentation', 'Always'], defaults.UseTab);
    normalized.ColumnLimit = toInt(raw.ColumnLimit, defaults.ColumnLimit);
    normalized.BreakBeforeBraces = toEnum(raw.BreakBeforeBraces, ['Attach', 'LLVM', 'Stroustrup', 'Allman', 'GNU', 'Mozilla', 'WebKit', 'Custom'], defaults.BreakBeforeBraces);
    normalized.AllowShortIfStatementsOnASingleLine = toEnum(raw.AllowShortIfStatementsOnASingleLine, ['Never', 'WithoutElse', 'OnlyFirstIf', 'AllIfsAndElse', 'Always'], defaults.AllowShortIfStatementsOnASingleLine);
    normalized.AllowShortFunctionsOnASingleLine = toEnum(raw.AllowShortFunctionsOnASingleLine, ['None', 'Empty', 'Inline', 'All'], defaults.AllowShortFunctionsOnASingleLine);
    normalized.IndentCaseLabels = toBool(raw.IndentCaseLabels, defaults.IndentCaseLabels);
    normalized.PointerAlignment = toEnum(raw.PointerAlignment, ['Left', 'Right', 'Middle'], defaults.PointerAlignment);
    normalized.SpaceBeforeParens = toEnum(raw.SpaceBeforeParens, ['Never', 'ControlStatements', 'Always', 'Custom'], defaults.SpaceBeforeParens);
    normalized.SortIncludes = toBool(raw.SortIncludes, defaults.SortIncludes);
    normalized.AlignConsecutiveAssignments = toBool(raw.AlignConsecutiveAssignments, defaults.AlignConsecutiveAssignments);
    normalized.AlignConsecutiveDeclarations = toBool(raw.AlignConsecutiveDeclarations, defaults.AlignConsecutiveDeclarations);

    if (Object.prototype.hasOwnProperty.call(raw, 'formatterIndentStyle') && !Object.prototype.hasOwnProperty.call(raw, 'UseTab')) {
        const legacyStyle = String(raw.formatterIndentStyle || '').trim().toLowerCase();
        if (legacyStyle === 'tabs') {
            normalized.UseTab = 'Always';
        } else if (legacyStyle === 'spaces') {
            normalized.UseTab = 'Never';
        }
    }

    return normalized;
}

function normalizeSettingsRuntimeShape(nextSettings: Record<string, unknown>) {
    if (!nextSettings || typeof nextSettings !== 'object') {
        return nextSettings;
    }
    const style = normalizeClangFormatStyle((nextSettings.clangFormatStyle as Record<string, unknown> | null) || (nextSettings.clangFormat as Record<string, unknown> | null) || null);
    nextSettings.clangFormatStyle = style;
    if (typeof nextSettings.clangFormatRaw !== 'string' || !nextSettings.clangFormatRaw.trim()) {
        nextSettings.clangFormatRaw = [
            `BasedOnStyle: ${style.BasedOnStyle}`,
            `IndentWidth: ${style.IndentWidth}`,
            `TabWidth: ${style.TabWidth}`,
            `UseTab: ${style.UseTab}`,
            `ColumnLimit: ${style.ColumnLimit}`,
            `BreakBeforeBraces: ${style.BreakBeforeBraces}`,
            `AllowShortIfStatementsOnASingleLine: ${style.AllowShortIfStatementsOnASingleLine}`,
            `AllowShortFunctionsOnASingleLine: ${style.AllowShortFunctionsOnASingleLine}`,
            `IndentCaseLabels: ${style.IndentCaseLabels ? 'true' : 'false'}`,
            `PointerAlignment: ${style.PointerAlignment}`,
            `SpaceBeforeParens: ${style.SpaceBeforeParens}`,
            `SortIncludes: ${style.SortIncludes ? 'true' : 'false'}`,
            `AlignConsecutiveAssignments: ${style.AlignConsecutiveAssignments ? 'true' : 'false'}`,
            `AlignConsecutiveDeclarations: ${style.AlignConsecutiveDeclarations ? 'true' : 'false'}`
        ].join('\n');
    }
    if (!nextSettings.formatterIndentStyle) {
        nextSettings.formatterIndentStyle = style.UseTab === 'Always' ? 'tabs' : 'editor';
    }
    return nextSettings;
}

let settings: ReturnType<typeof getDefaultSettings> & { gdbPath?: string } = getDefaultSettings();

let isUpdateDownloading = false; // 是否正在下载更新
let currentDownloadingVersion: string | null = null; // 正在下载的版本
let currentUpdateDownloadProgress = 0; // 更新下载进度(0-100)
let isAutoUpdateCheckInProgress = false; // 启动自动检查更新是否进行中
let pendingInstallerLaunch: { installerPath: string; installerArgs: string[]; requestedAt: number } | null = null; // 退出后待启动的安装程序
let pendingInstallerLaunchArmed = false;
let pendingUpdateQuitPromptInProgress = false;
let allowQuitForPendingUpdateInstall = false;
let quitAbortedForUpdatePrompt = false;
let installerLaunchOnQuitHooked = false;

function hasPendingUpdateToInstall() {
    const pending = (settings as { pendingUpdate?: { installerPath?: string } | null })?.pendingUpdate;
    if (!pending || !pending.installerPath) {
        return false;
    }
    return fs.existsSync(pending.installerPath);
}

function buildWindowsSilentInstallArgs() {
    const args = ['/S', '/UPDATE_SILENT=1'];
    try {
        const installDir = path.dirname(process.execPath || '');
        if (installDir) {
            args.push(`/UPDATE_DIR=${installDir}`);
        }
    } catch (_) { }
    return args;
}

// 安装包文件名里带版本号（OICPP-1.6.2-Setup.exe / OICPP-1.6.2-beta2-Setup.exe）。
// 服务器 filelist 与 checkUpdate 的版本字段曾经出现过不一致，结果把 beta 包当成
// 正式版下发（用户升到 1.6.2 后实际装的仍是 1.6.2-beta1）。
function extractVersionFromInstallerName(fileName: string) {
    const match = String(fileName || '').match(/^OICPP-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)-Setup\.[A-Za-z0-9]+$/i);
    return match ? match[1] : '';
}

function normalizeVersionText(version: string) {
    return String(version || '').trim().replace(/^v/i, '').toLowerCase();
}

function versionsEqual(a: string, b: string) {
    const na = normalizeVersionText(a);
    const nb = normalizeVersionText(b);
    return !!na && na === nb;
}

// 根据用户所在通道挑选要比较的版本：
// - 正式通道只能接受稳定版，绝不能用 latestVersion（服务器可能返回 beta）
// - Beta 通道在稳定版与预览版中取更高的那个，避免永远停在旧 beta
function pickUpdateTargetVersion(updateInfo: Record<string, unknown>) {
    if (!updateInfo || typeof updateInfo !== 'object') return '';

    const stable = String(updateInfo.latestStableVersion || '').trim();
    const preview = String(updateInfo.latestPreviewVersion || '').trim();
    const generic = String(updateInfo.latestVersion || '').trim();
    const isPreRelease = (version: string) => /-[0-9A-Za-z]/.test(String(version || '').trim());

    const candidates = settings?.receiveBetaUpdates === true
        ? [stable, preview, generic]
        : [stable, generic].filter((version) => version && !isPreRelease(version));

    let best = '';
    for (const candidate of candidates) {
        if (!candidate) continue;
        if (!best || compareVersions(best, candidate, true)) {
            best = candidate;
        }
    }
    return best;
}

function isValidPendingUpdate(pending: unknown) {
    if (!pending || typeof pending !== 'object') return false;
    const p = pending as Record<string, unknown>;
    const installerPath = p.installerPath;
    if (!installerPath || typeof installerPath !== 'string') return false;
    const installerDir = path.join(os.homedir(), '.oicpp');
    const base = path.basename(installerPath);
    if (!isSameOrWithin(installerPath, installerDir)) return false;
    if (!/^OICPP-\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?-Setup\.(exe|deb|rpm|dmg|pkg|zip)$/i.test(base)) return false;

    // 文件名里的版本必须与记录的待安装版本一致，否则拒绝安装：
    // 旧记录可能把 OICPP-1.6.2-beta1-Setup.exe 记成“1.6.2”，导致降级/回滚。
    const fileVersion = extractVersionFromInstallerName(base);
    if (fileVersion && p.version && !versionsEqual(fileVersion, String(p.version))) {
        return false;
    }
    return true;
}

function armPendingUpdateSilentInstallOnQuit(reason = '退出应用') {
    if (process.platform !== 'win32') return;
    const pending = (settings as { pendingUpdate?: { installerPath?: string; autoInstallOnQuit?: boolean; installAttempts?: unknown; version?: string; description?: string } | null })?.pendingUpdate;
    if (!pending || !pending.installerPath || !pending.autoInstallOnQuit) return;
    if (!isValidPendingUpdate(pending)) {
        logWarn('[更新] 忽略非法安装包路径:', pending.installerPath);
        delete (settings as { pendingUpdate?: Record<string, unknown> | null }).pendingUpdate;
        saveSettings();
        return;
    }
    if (!fs.existsSync(pending.installerPath)) return;

    // 记录尝试次数：安装器如果因为文件占用等原因没真正升级，下次启动能识别出来。
    pending.installAttempts = (Number(pending.installAttempts) || 0) + 1;
    settings.pendingUpdate = pending;

    settings.postInstallNotice = {
        targetVersion: pending.version || '',
        description: pending.description || '',
        source: reason,
        armedAt: new Date().toISOString()
    };
    saveSettings();

    armInstallerLaunchOnQuit(String(pending.installerPath), buildWindowsSilentInstallArgs());
}

function showPostInstallNoticeIfNeeded() {
    const notice = settings?.postInstallNotice;
    if (!notice || !notice.targetVersion) {
        return;
    }

    const targetVersion = String(notice.targetVersion).trim();
    if (!versionsEqual(targetVersion, APP_VERSION)) {
        // 启动后版本号仍不是目标版本，说明静默安装没有生效
        // （旧版安装器在应用未完全退出时复制文件，被锁定的 app.asar 会静默跳过）。
        if (compareVersions(APP_VERSION, targetVersion, true)) {
            const attempts = Number(settings.pendingUpdate?.installAttempts) || 0;
            logWarn('[更新] 静默安装未生效:', { currentVersion: APP_VERSION, targetVersion, attempts });
            if (attempts >= 2) {
                if (settings.pendingUpdate && versionsEqual(String((settings.pendingUpdate as Record<string, unknown>).version), targetVersion)) {
                    delete (settings as { pendingUpdate?: Record<string, unknown> | null }).pendingUpdate;
                }
                setTimeout(() => {
                    try {
                        dialog.showMessageBox(mainWindow as BrowserWindow, {
                            type: 'warning',
                            title: '更新未完成',
                            message: `更新到 ${targetVersion} 未成功`,
                            detail: `当前版本仍为 ${APP_VERSION}。请手动运行下载的安装包完成升级，或重新检查更新。`
                        }).catch(() => { });
                    } catch (_) { }
                }, 1500);
                notifyUser('更新未完成', `仍为 ${APP_VERSION}，新版本 ${targetVersion} 多次未能安装，请手动运行安装包。`, 'error');
            } else {
                notifyUser('更新未完成', `仍为 ${APP_VERSION}，新版本 ${targetVersion} 未能安装，将在下次退出时重试。`, 'error');
            }
        }
        delete (settings as { postInstallNotice?: Record<string, unknown> | null }).postInstallNotice;
        saveSettings();
        return;
    }

    const desc = String(notice.description || '').replace(/\\n/g, '\n').trim();
    const detail = desc || '本次更新未提供额外更新说明。';
    setTimeout(() => {
        try {
            dialog.showMessageBox(mainWindow as BrowserWindow, {
                type: 'info',
                title: '更新完成',
                message: `OICPP IDE 已更新到 ${APP_VERSION}`,
                detail
            });
        } catch (_) { }
    }, 1200);

    // 安装程序在升级后会被删除。若本次启动的版本已匹配，必须同时撤销
    // 启动阶段可能已注册的旧安装包启动任务，避免下次退出时再次尝试运行它。
    pendingInstallerLaunch = null;
    pendingInstallerLaunchArmed = false;
    delete (settings as { postInstallNotice?: Record<string, unknown> | null }).postInstallNotice;
    if (settings.pendingUpdate && versionsEqual(String((settings.pendingUpdate as Record<string, unknown>).version), APP_VERSION)) {
        delete (settings as { pendingUpdate?: Record<string, unknown> | null }).pendingUpdate;
    }
    saveSettings();
    broadcastUpdateDownloadState();
}

function promptForPendingUpdateInstallQuit() {
    if (process.platform !== 'win32') {
        return;
    }
    if (!hasPendingUpdateToInstall() || pendingUpdateQuitPromptInProgress) {
        return;
    }

    pendingUpdateQuitPromptInProgress = true;
    const ownerWindow = (mainWindow && !mainWindow?.isDestroyed()) ? mainWindow : undefined;
    dialog.showMessageBox(ownerWindow as BrowserWindow, {
        type: 'info',
        title: '即将安装更新',
        message: 'OICPP 将在退出后自动安装更新',
        detail: '请不要关闭电脑，安装过程将自动完成，预计需要 1-2 分钟。',
        buttons: ['继续退出并安装', '取消'],
        defaultId: 0,
        cancelId: 1,
        noLink: true
    }).then((result: { response: number }) => {
        pendingUpdateQuitPromptInProgress = false;
        if (result.response !== 0) {
            handleCancelledUpdateQuitPrompt();
            return;
        }
        quitForPendingUpdateInstall('更新安装');
    }).catch(() => {
        pendingUpdateQuitPromptInProgress = false;
        handleCancelledUpdateQuitPrompt();
    });
}

// 用户取消“退出并安装更新”时必须让应用回到可用状态。
// 旧实现只把退出流程 preventDefault 掉，窗口早已关闭、进程却留在后台，
// 还继续占用单实例锁，导致再次双击图标毫无反应（issue #547）。
function handleCancelledUpdateQuitPrompt() {
    allowQuitForPendingUpdateInstall = false;

    if (mainWindow && !mainWindow?.isDestroyed()) {
        try {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow?.show();
            mainWindow?.focus();
        } catch (_) { }
        return;
    }

    // 已经没有窗口可恢复，继续留着进程只会变成后台僵尸，直接退出（不安装更新）。
    pendingInstallerLaunch = null;
    pendingInstallerLaunchArmed = false;
    allowQuitForPendingUpdateInstall = true;
    try { logWarn('[更新] 已取消退出安装且无可用窗口，直接退出应用'); } catch (_) { }
    try { app.quit(); } catch (_) { }
}

// 确认退出安装：先让渲染进程保存，再退出触发 will-quit 启动安装程序；
// 同时加一层兜底，避免退出流程被卡住时进程残留在后台。
function quitForPendingUpdateInstall(reason = '更新安装') {
    allowQuitForPendingUpdateInstall = true;
    pendingUpdateQuitPromptInProgress = false;

    if (mainWindow && !mainWindow?.isDestroyed()) {
        armAllowMainWindowClose(SAVE_ALL_TIMEOUT + 10000);
        requestSaveAllAndClose(reason);
    } else {
        try { app.quit(); } catch (_) { }
    }

    setTimeout(() => {
        try {
            logWarn('[更新] 退出超时，强制结束进程以完成更新安装');
            flushPendingInstallerLaunch();
            app.exit(0);
        } catch (_) { }
    }, SAVE_ALL_TIMEOUT + 15000);
}

function notifyUser(title: string, body: string, level = 'info') {
    const safeTitle = String(title || 'OICPP IDE');
    const safeBody = String(body || '');
    if (mainWindow && !mainWindow?.isDestroyed()) {
        try {
            mainWindow?.webContents.send('app-toast', {
                type: level,
                message: safeBody ? `${safeTitle}: ${safeBody}` : safeTitle
            });
        } catch (_) { }
    }
}

function getUpdateDownloadState() {
    return {
        autoChecking: !!isAutoUpdateCheckInProgress,
        downloading: !!isUpdateDownloading,
        version: currentDownloadingVersion || '',
        progress: Number.isFinite(currentUpdateDownloadProgress) ? Math.max(0, Math.min(100, Math.round(currentUpdateDownloadProgress))) : 0,
        pendingInstall: hasPendingUpdateToInstall(),
        pendingVersion: settings?.pendingUpdate?.version || ''
    };
}

function buildUpdateMenuLabel(state = getUpdateDownloadState()) {
    if (state.pendingInstall) {
        return '等待安装更新';
    }
    if (state.autoChecking) {
        return '自动检查更新中...';
    }
    if (!state.downloading) {
        return '检查更新';
    }
    const progressText = Number.isFinite(state.progress) ? `${Math.max(0, Math.min(100, Math.round(state.progress)))}%` : '0%';
    return `下载更新中 ${progressText}`;
}

function refreshNativeUpdateMenuState() {
    try {
        const menu = Menu.getApplicationMenu();
        if (!menu || typeof menu.getMenuItemById !== 'function') {
            return;
        }
        const item = menu.getMenuItemById('check-update');
        if (!item) {
            return;
        }

        const state = getUpdateDownloadState();
        item.label = buildUpdateMenuLabel(state);
        item.enabled = !state.downloading && !state.autoChecking && !state.pendingInstall;
    } catch (error) {
        try { logWarn('[更新] 刷新原生菜单状态失败:', (error as { message?: string } | null | undefined)?.message || error); } catch (_) { }
    }
}

function broadcastUpdateDownloadState(extra = {}) {
    const state = { ...getUpdateDownloadState(), ...extra };
    if (mainWindow && !mainWindow?.isDestroyed()) {
        try { mainWindow?.webContents.send('update-download-status', state); } catch (_) { }
    }
    refreshNativeUpdateMenuState();
}

function setUpdateDownloadState({ downloading = false, version = '', progress = 0 } = {}) {
    isUpdateDownloading = !!downloading;
    currentDownloadingVersion = version || null;
    currentUpdateDownloadProgress = Number.isFinite(progress) ? Math.max(0, Math.min(100, Number(progress))) : 0;
    broadcastUpdateDownloadState();
}

function setAutoUpdateCheckInProgress(inProgress = false) {
    isAutoUpdateCheckInProgress = !!inProgress;
    broadcastUpdateDownloadState();
}

function normalizeCompilerArgsForPlatform(inputArgs: unknown, platform = process.platform) {
    const raw = typeof inputArgs === 'string' ? inputArgs : String(inputArgs || '');
    if (platform !== 'darwin') {
        return raw;
    }
    return raw.replace(/\s-static\b/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizeRunModeForPlatform(inputRunMode: unknown, platform = process.platform) {
    if (platform === 'darwin' || platform === 'linux') {
        return 'integrated-terminal';
    }
    return String(inputRunMode || '').toLowerCase() === 'integrated-terminal'
        ? 'integrated-terminal'
        : 'popup';
}

function resolveLinuxConsoleTerminalTemplate() {
    const envTemplate = String(process.env.OICPP_DEBUG_CONSOLE_TEMPLATE || '').trim();
    if (envTemplate) {
        return envTemplate;
    }

    const settingsTemplate = String(
        (settings as { consoleTerminalTemplate?: string }).consoleTerminalTemplate
        || (settings as { debugConsoleTerminal?: string }).debugConsoleTerminal
        || ''
    ).trim();
    if (settingsTemplate) {
        return settingsTemplate;
    }

    return 'xterm -T $TITLE -e';
}

let debugProcess: ChildProcess | null = null;
let debugSession: unknown | null = null;
let breakpoints = new Map<string, unknown>();
let currentOpenFile: string | null = null;
let isDebugging = false;
let debugSessionRootDir: string | null = null;
let lastDebugCommand: string | null = null;
let autoSkipInternalCounter = 0;
let _debugShellPid = 0;
let _debugInferiorPid = 0;
let _debugTTYPath = '';
const AUTO_SKIP_INTERNAL_LIMIT = 8;
const AUTO_SKIP_ELIGIBLE_COMMANDS = new Set(['continue', 'step', 'stepi', 'finish']);

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
    app.quit();
} else {
    app.on('second-instance', (_event, commandLine, workingDirectory) => {
        try {
            const targets = extractOpenTargetsFromArgs(
                Array.isArray(commandLine) ? commandLine.slice(1) : [],
                { workingDirectory }
            );
            if (targets.folders.length > 0) {
                targets.folders.forEach(queueExternalFolderOpen);
            }
            if (targets.files.length > 0) {
                targets.files.forEach(queueExternalFileOpen);
            }
            if (targets.folders.length > 0 || targets.files.length > 0) {
                processExternalOpenQueue();
            }
        } catch (err) {
            logWarn('处理 second-instance 参数失败:', (err as { message?: string } | null | undefined)?.message || err);
        }

        if (mainWindow) {
            if (mainWindow.isMinimized()) {
                mainWindow.restore();
            }
            mainWindow.focus();
        }
    });
}

function broadcastCurrentVariablesSnapshot(targetEvent: { reply?: (channel: string, ...args: unknown[]) => void } | null = null) {
    if (!gdbDebugger || !gdbDebugger?.isRunning) return;
    try {
        const snapshot = gdbDebugger && gdbDebugger.getVariables ? gdbDebugger.getVariables() : null;
        if (!snapshot) return;
        const payload = {
            local: snapshot.local || {},
            global: snapshot.global || {},
            watches: snapshot.watches || {}
        };
        if (targetEvent && typeof targetEvent.reply === 'function') {
            try { targetEvent.reply('debug-variables-updated', payload); } catch (_) { }
        }
        if (mainWindow && !mainWindow?.isDestroyed()) {
            try { mainWindow?.webContents.send('debug-variables-updated', payload); } catch (_) { }
        }
    } catch (err) {
        try { logWarn('[主进程] 广播变量快照失败:', (err as { message?: string } | null | undefined)?.message || err); } catch (_) { }
    }
}

function normalizePathLowerCase(p: string | null) {
    try {
        return path.resolve(p as string).replace(/\\/g, '/').toLowerCase();
    } catch (_) {
        return String(p || '').replace(/\\/g, '/').toLowerCase();
    }
}

function isFrameOutsideUserCode(frameFile: string) {
    const raw = String(frameFile || '').trim();
    if (!raw || raw === '??' || raw.startsWith('<') || raw.startsWith('[')) {
        return true;
    }
    if (!debugSessionRootDir) {
        return false;
    }
    try {
        const root = normalizePathLowerCase(debugSessionRootDir);
        const resolved = normalizePathLowerCase(path.isAbsolute(raw) ? raw : path.join(debugSessionRootDir, raw));
        const rootPrefix = root.endsWith('/') ? root : `${root}/`;
        return !(resolved === root || resolved.startsWith(rootPrefix));
    } catch (_) {
        return true;
    }
}

function findConsolePauser() {
    const consolePauserPath = getConsolePauserTargetPath();

    if (fs.existsSync(consolePauserPath)) {
        return consolePauserPath;
    }
    return null;
}

function getConsolePauserTargetPath() {
    return path.join(os.homedir(), '.oicpp', 'consolepauser.exe');
}

function getCompilerRuntimeBinPaths(compilerPath: string) {
    if (!compilerPath || !fs.existsSync(compilerPath)) {
        return [];
    }
    const compilerDir = path.dirname(compilerPath);
    const compilerRoot = path.dirname(compilerDir);
    return [
        compilerDir,
        path.join(compilerRoot, 'bin'),
        path.join(compilerRoot, 'mingw64', 'bin'),
        path.join(compilerRoot, 'mingw32', 'bin')
    ].filter(p => fs.existsSync(p));
}

async function ensureConsolePauserExecutable(compilerPath: string) {
    if (process.platform !== 'win32') {
        return null;
    }

    const consolePauserPath = getConsolePauserTargetPath();
    if (fs.existsSync(consolePauserPath)) {
        return consolePauserPath;
    }

    if (!compilerPath || !fs.existsSync(compilerPath)) {
        throw new Error('编译器不可用，无法自动构建consolepauser.exe');
    }

    const oicppDir = path.dirname(consolePauserPath);
    fs.mkdirSync(oicppDir, { recursive: true });

    const sourcePath = path.join(oicppDir, 'consolepauser.cpp');



    const decodeBufferAuto = (buffer: Buffer) => {
        if (!buffer || buffer.length === 0) return '';
        try {
            const encoding = detectEncoding(buffer);
            if (encoding === 'utf8') return buffer.toString('utf8');
        } catch (_) { }
        try {
            const iconv = require('iconv-lite') as { encode: (s: string, encoding: string) => Buffer; decode: (buffer: Buffer, encoding: string) => string };
            return iconv.decode(buffer, 'gbk');
        } catch (_) {
            return buffer.toString('utf8');
        }
    };

    const writeSource = (mode: string) => {
        if (mode === 'gbk') {
            const iconv = require('iconv-lite') as { encode: (s: string, encoding: string) => Buffer; decode: (buffer: Buffer, encoding: string) => string };
            const gbkBuffer = iconv.encode(CONSOLE_PAUSER_SOURCE, 'gbk');
            fs.writeFileSync(sourcePath, gbkBuffer);
            return;
        }
        fs.writeFileSync(sourcePath, CONSOLE_PAUSER_SOURCE, 'utf8');
    };

    const compileOnce = async (extraArgs: string[] = []): Promise<{ code: number; stdout: string; stderr: string }> => {
        const baseArgs = ['-O2', '-o', consolePauserPath, sourcePath];
        const args = [...extraArgs, ...baseArgs];
        const env = {
            ...process.env,
            PATH: [...getCompilerRuntimeBinPaths(compilerPath), process.env.PATH || ''].join(path.delimiter)
        };

        return new Promise((resolve) => {
            const child = spawn(compilerPath, args, {
                cwd: oicppDir,
                stdio: ['ignore', 'pipe', 'pipe'],
                env,
                shell: false
            });

            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];

            child.stdout.on('data', (data: Buffer) => {
                stdoutChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
            });

            child.stderr.on('data', (data: Buffer) => {
                stderrChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
            });

            child.on('close', (code: number | null) => {
                resolve({
                    code: code as number,
                    stdout: decodeBufferAuto(Buffer.concat(stdoutChunks)),
                    stderr: decodeBufferAuto(Buffer.concat(stderrChunks))
                });
            });

            child.on('error', (error: Error) => {
                resolve({
                    code: -1,
                    stdout: '',
                    stderr: String((error as { message?: string } | null | undefined)?.message || error || '')
                });
            });
        });
    };

    let iconvAvailable = true;
    try {
        require('iconv-lite');
    } catch (_) {
        iconvAvailable = false;
    }

    const strategies = [
        { name: 'utf8', sourceMode: 'utf8', args: [] },
        { name: 'gbk-finput-charset', sourceMode: 'gbk', args: ['-finput-charset=gbk'] },
        { name: 'gbk-default', sourceMode: 'gbk', args: [] }
    ];

    const failures = [] as unknown[];
    for (const strategy of strategies) {
        if (strategy.sourceMode === 'gbk' && !iconvAvailable) {
            continue;
        }
        writeSource(strategy.sourceMode);
        const result = await compileOnce(strategy.args);
        if (result.code === 0 && fs.existsSync(consolePauserPath)) {
            logInfo('[ConsolePauser] 自动构建成功:', { strategy: strategy.name, path: consolePauserPath });
            return consolePauserPath;
        }

        failures.push(`[${strategy.name}] exit=${result.code} stderr=${(result.stderr || '').trim()}`);
    }

    throw new Error(`自动构建consolepauser.exe失败。${failures.join(' | ')}`);
}

function findCompilerExecutable(baseDir: string) {
    logInfo('[查找编译器] 开始在目录中查找:', baseDir);

    const commonPaths = [
        'bin/g++.exe',
        'bin/gcc.exe',
        'mingw64/bin/g++.exe',
        'mingw32/bin/g++.exe',
        'x86_64-w64-mingw32/bin/g++.exe',
        'i686-w64-mingw32/bin/g++.exe'
    ];

    logInfo('[查找编译器] 检查常见路径...');
    for (const relativePath of commonPaths) {
        const fullPath = path.join(baseDir, relativePath);
        logInfo('[查找编译器] 检查路径:', fullPath);
        if (fs.existsSync(fullPath)) {
            logInfo('[查找编译器] 找到编译器:', fullPath);
            return fullPath;
        }
    }

    logInfo('[查找编译器] 常见路径未找到，开始递归搜索...');

    try {
        const files = walkDir(baseDir);
        logInfo('[查找编译器] 搜索到的所有文件数量:', files.length);

        const gppFiles = files.filter(file =>
            file.endsWith('g++.exe') || file.endsWith('gcc.exe')
        );

        logInfo('[查找编译器] 找到的编译器文件:', gppFiles);

        if (gppFiles.length > 0) {
            logInfo('[查找编译器] 使用第一个找到的编译器:', gppFiles[0]);
            return gppFiles[0];
        }
    } catch (error) {
        logError('[查找编译器] 搜索编译器可执行文件失败:', error);
    }

    logInfo('[查找编译器] 未找到任何编译器可执行文件');
    return null;
}

function walkDir(dir: string) {
    const files: string[] = [];
    function walk(currentDir: string) {
        try {
            const items = fs.readdirSync(currentDir);
            for (const item of items) {
                if (item.toLowerCase().endsWith('.dsym')) continue;
                const fullPath = path.join(currentDir, item);
                try {
                    const stat = fs.statSync(fullPath);
                    if (stat.isDirectory()) {
                        walk(fullPath);
                    } else {
                        files.push(fullPath);
                    }
                } catch (error: unknown) {
                    logInfo('[查找编译器] 跳过无法访问的文件:', fullPath, (error as Error).message);
                }
            }
        } catch (error: unknown) {
            logInfo('[查找编译器] 无法读取目录:', currentDir, (error as Error).message);
        }
    }
    walk(dir);
    return files;
}

ipcMain.on('open-folder', openFolder);

ipcMain.handle('get-user-icon-path', () => {
    return getUserIconPath();
});

ipcMain.handle('get-build-info', () => {
    try {
        const buildInfoPath = path.join(__dirname, 'build-info.json');
        if (fs.existsSync(buildInfoPath)) {
            const buildInfo = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
            return buildInfo;
        }
    } catch (error) {
        logger.logwarn('读取构建信息失败:', error);
    }
    return { version: `${APP_VERSION} (v50)`, buildTime: '未知', author: 'mywwzh' };
});

function requestSaveAllAndClose(context = '关闭窗口') {
    if (!mainWindow || mainWindow?.isDestroyed()) {
        return;
    }
    
    try {
        const onComplete = () => {
            clearTimeout(timeout);
            cleanup();
            if (mainWindow && !mainWindow?.isDestroyed()) {
                mainWindow.close();
            }
        };
        const onFailed = () => {
            clearTimeout(timeout);
            cleanup();
            // 保存失败时不能关窗，否则用户选择的“保存并退出”会静默丢掉修改。
            try { logWarn(`[${context}] 保存失败，已取消关闭`); } catch (_) { }
        };
        const cleanup = () => {
            try { ipcMain.removeListener('save-all-complete', onComplete); } catch (_) { }
            try { ipcMain.removeListener('save-all-failed', onFailed); } catch (_) { }
        };
        const timeout = setTimeout(() => {
            cleanup();
            // 不再超时强制关闭：宁可保持窗口打开，也不静默丢弃未保存的修改。
            try { logWarn(`[${context}] 等待保存完成超时，窗口保持打开`); } catch (_) { }
        }, SAVE_ALL_TIMEOUT);

        mainWindow?.webContents.send('request-save-all');
        ipcMain.once('save-all-complete', onComplete);
        ipcMain.once('save-all-failed', onFailed);
    } catch (e: unknown) {
        try { logWarn(`[${context}] 发送保存请求失败，直接关闭:`, (e as { message?: string } | null | undefined)?.message || String(e)); } catch (_) { }
        if (mainWindow && !mainWindow?.isDestroyed()) {
            mainWindow.close();
        }
    }
}

function requestCloseWithoutSave(context = '关闭窗口') {
    if (!mainWindow || mainWindow?.isDestroyed()) {
        return;
    }
    try {
        armAllowMainWindowClose();
        mainWindow.close();
    } catch (e: unknown) {
        try { logWarn(`[${context}] 丢弃保存关闭失败:`, (e as { message?: string } | null | undefined)?.message || String(e)); } catch (_) { }
    }
}

function applyMacWindowButtonPosition(targetWindow: BrowserWindow) {
    if (process.platform !== 'darwin' || !targetWindow || targetWindow.isDestroyed()) {
        return;
    }

    const win = targetWindow as { setWindowButtonPosition?: (position: { x: number; y: number }) => void; setTrafficLightPosition?: (position: { x: number; y: number }) => void };
    const setButtonPosition = typeof win.setWindowButtonPosition === 'function'
        ? win.setWindowButtonPosition.bind(targetWindow)
        : (typeof win.setTrafficLightPosition === 'function'
            ? win.setTrafficLightPosition.bind(targetWindow)
            : null);

    if (!setButtonPosition) {
        return;
    }

    try {
        const [contentWidth] = targetWindow.getContentSize();
        const clusterWidth = 64;
        const rightInset = 12;
        const x = Math.max(0, contentWidth - clusterWidth - rightInset);
        setButtonPosition({ x, y: 8 });
    } catch (_) {
    }
}

function createWindow() {
    loadSettings();
    pendingStartupWorkspaceToOpen = null;
    const isMacPlatform = process.platform === 'darwin';
    mainWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        minWidth: 800,
        minHeight: 600,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false, // 出于安全原因，建议禁用
            contextIsolation: true,
            sandbox: false,
            webSecurity: true,
            webviewTag: true,
            devTools: process.argv.includes('--dev')
        },
        icon: getUserIconPath(),
        frame: false,
        titleBarStyle: 'hidden',
        trafficLightPosition: isMacPlatform ? { x: 1124, y: 8 } : undefined as { x: number; y: number } | undefined,
        opacity: settings.windowOpacity || 1.0,
        show: false
    } as ConstructorParameters<typeof BrowserWindow>[0]);

    if (isMacPlatform && mainWindow) {
        const mw = mainWindow;
        applyMacWindowButtonPosition(mw);
        mw.on('resize', () => {
            applyMacWindowButtonPosition(mw);
        });
    }

    // 不修改远程响应的 X-Frame-Options/CSP，避免降低整个会话的安全边界。
    try {
        mainWindow.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => {
            const allowed = permission === 'clipboard-read' || permission === 'clipboard-sanitized-write' || permission === 'fullscreen';
            callback(!!allowed);
        });
    } catch (_) { }

    mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
        const src = String(params?.src || '');
        let allowed = false;
        try {
            const parsed = new URL(src);
            // 新标签页由 renderer 生成受控的 data:text/html 欢迎页。
            // webview 本身没有 preload、Node 集成和不安全内容权限，允许该页不会扩大外部页面能力。
            const isInternalDataPage = parsed.protocol === 'data:'
                && /^text\/html(?:[;,]|$)/i.test(parsed.pathname || '')
                && src.length <= 1024 * 1024;
            if (isInternalDataPage || parsed.protocol === 'about:') {
                allowed = true;
            } else if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                allowed = true;
            } else if (parsed.protocol === 'file:') {
                const rawPath = decodeURIComponent(parsed.pathname || '');
                const filePath = process.platform === 'win32' ? rawPath.replace(/^\//, '') : rawPath;
                allowed = isSameOrWithin(filePath, __dirname);
            }
        } catch (_) {
            allowed = false;
        }
        if (!allowed) {
            event.preventDefault();
            logWarn('[WebView] 已阻止不安全的 webview src:', src);
            return;
        }
        try {
            delete webPreferences.preload;
            webPreferences.nodeIntegration = false;
            webPreferences.contextIsolation = true;
            webPreferences.webSecurity = true;
            webPreferences.allowRunningInsecureContent = false;
        } catch (_) { }
    });

    mainWindow.loadFile('src/renderer/index.html');

    // 阻止主窗口被导航到远程页面：preload 桥接在新页面中仍然生效，后果等同 RCE。
    const isAllowedAppUrl = (targetUrl: string) => {
        try {
            const parsed = new URL(targetUrl);
            if (parsed.protocol !== 'file:') return false;
            const rawPath = decodeURIComponent(parsed.pathname || '');
            const filePath = process.platform === 'win32' ? rawPath.replace(/^\//, '') : rawPath;
            return isSameOrWithin(filePath, __dirname);
        } catch (_) {
            return false;
        }
    };
    mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
        if (isAllowedAppUrl(targetUrl)) return;
        event.preventDefault();
        if (/^https?:/i.test(targetUrl)) void openExternalOnce(targetUrl);
    });
    mainWindow.webContents.on('will-redirect', (event, targetUrl) => {
        if (isAllowedAppUrl(targetUrl)) return;
        event.preventDefault();
        if (/^https?:/i.test(targetUrl)) void openExternalOnce(targetUrl);
    });

    let initialExternalReadyTriggered = false;
    mainWindow.webContents.on('did-finish-load', () => {
        if (!initialExternalReadyTriggered) {
            initialExternalReadyTriggered = true;
            setTimeout(() => {
                rendererReadyForExternalOpens = true;
                processExternalOpenQueue();
            }, 400);
        } else {
            rendererReadyForExternalOpens = true;
            processExternalOpenQueue();
        }
        broadcastUpdateDownloadState();
    });

    if (process.argv.includes('--dev')) {
        mainWindow.webContents.openDevTools();
    }

    mainWindow.once('ready-to-show', () => {
        mainWindow?.show();

        mainWindow?.webContents.send('settings-loaded', getPublicSettingsSnapshot());

        (function autoOpenWorkspace() {
            if (skipAutoOpenWorkspace) {
                logInfo('[启动] 检测到外部文件打开请求，跳过自动恢复工作区');
                return;
            }
            let target: string | null = null;
            if (settings.autoOpenLastWorkspace === false) {
                logInfo('[启动] 已关闭自动恢复工作区');
                return;
            }
            if (settings.lastOpen && fs.existsSync(settings.lastOpen)) {
                target = settings.lastOpen;
            } else if (Array.isArray(settings.recentFiles) && settings.recentFiles.length > 0) {
                for (const rf of settings.recentFiles) {
                    const p = typeof rf === 'string' ? rf : (rf as { path?: string }).path;
                    if (p && fs.existsSync(p)) { target = p; break; }
                }
            }
            if (target) {
                pendingStartupWorkspaceToOpen = target;
                currentExternalWorkspacePath = target;
                logInfo('[启动] 已准备自动恢复工作区:', target);
            }
        })();

        // 先处理已完成更新：它会清除旧的 pendingUpdate。否则 checkPendingUpdate()
        // 会把旧安装包注册到 will-quit，导致下一次退出再次启动已被安装器删除的文件。
        showPostInstallNoticeIfNeeded();
        checkPendingUpdate();

        setAutoUpdateCheckInProgress(true);
        checkDailyUpdate()
            .catch((err: unknown) => logError('启动时检查更新失败:', err))
            .finally(() => {
                setAutoUpdateCheckInProgress(false);
            });
        
        // 清理启动时可能遗留的旧安装包（延迟执行，避免影响启动速度）
        setTimeout(async () => {
            try {
                // 如果有待处理的更新，保留其安装包
                const keepFile: string | null = (settings as { pendingUpdate?: { installerPath?: string } | null })?.pendingUpdate?.installerPath || null;
                await cleanupOldInstallers(keepFile as string | null | undefined);
            } catch (err) {
                logWarn('[启动] 清理旧安装包失败:', err);
            }
        }, 5000);

        try { restoreSettingsBackupLinux(); ensureUserIconForLinux(); } catch (_) { }
    });

    mainWindow?.on('close', (e) => {
        try {
            if (allowMainWindowClose) {
                return;
            }
            e.preventDefault();

            // 有待安装更新时，在窗口还存活的情况下询问是否退出安装，
            // 这样用户选择“取消”可以直接继续使用，不会留下后台僵尸进程（#547）。
            const needsInstallPrompt = process.platform === 'win32'
                && !allowQuitForPendingUpdateInstall
                && settings?.pendingUpdate?.autoInstallOnQuit === true
                && hasPendingUpdateToInstall();
            if (needsInstallPrompt) {
                promptForPendingUpdateInstallQuit();
                return;
            }

            requestRendererCloseConfirmation('关闭窗口');
        } catch (err) {
            try { logWarn('[关闭窗口] close 事件拦截失败，已阻止关闭:', (err as { message?: string } | null | undefined)?.message || String(err)); } catch (_) { }
            try { e.preventDefault(); } catch (_) { }
        }
    });

    mainWindow?.on('closed', () => {
        mainWindow = null;
        resetCloseGuards();
    });

    createMenuBar();

    setupWindowControls();

    setupIPC();


    ipcMain.handle('open-external', async (_event, url: string) => {
        try {
            if (!url || typeof url !== 'string') {
                throw new Error('Invalid URL');
            }
            await openExternalOnce(url);
            return { ok: true };
        } catch (err: unknown) {
            logError('open-external 失败:', (err as { message?: string } | null | undefined)?.message || err);
            throw err;
        }
    });

    ipcMain.handle('get-update-download-status', () => {
        return getUpdateDownloadState();
    });

    // === Browser (内置浏览器) IPC ===
    ipcMain.handle('browser-resolve-url', async (_event, url) => {
        try {
            if (!url || typeof url !== 'string') return '';
            const trimmed = url.trim();
            if (!trimmed) return '';
            // 如果用户输入了完整的 URL，直接使用
            if (/^https?:\/\//i.test(trimmed)) return trimmed;
            // 识别域名、IPv4、带方括号的 IPv6 和 localhost
            if (!/\s/.test(trimmed)) {
                try {
                    const candidate = new URL('https://' + trimmed);
                    const hostname = candidate.hostname.replace(/^\[|\]$/g, '');
                    const ipv4Parts = hostname.split('.');
                    const isIpv4 = ipv4Parts.length === 4
                        && ipv4Parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
                    const isIpv6 = hostname.includes(':');
                    const isLocalhost = hostname.toLowerCase() === 'localhost';
                    const isDomain = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(hostname);
                    if (isIpv4 || isIpv6 || isLocalhost || isDomain) {
                        return candidate.href;
                    }
                } catch (_) { }
            }
            // 否则作为搜索词
            return 'https://www.google.com/search?q=' + encodeURIComponent(trimmed);
        } catch (_) {
            return '';
        }
    });

    ipcMain.handle('browser-get-page-title', async (_event, url) => {
        return new Promise((resolve) => {
            if (!url || typeof url !== 'string') { resolve(''); return; }
            try {
                const parsedUrl = new URL(url);
                const hostname = parsedUrl.hostname || '';
                if (!hostname) { resolve(''); return; }
                // 去掉 www. 前缀作为默认标题
                const title = hostname.replace(/^www\./i, '');
                resolve(title || '');
            } catch (_) {
                resolve('');
            }
        });
    });

    startSampleTesterServer();
}


function createMenuBar() {
    const defaultKeybindings = (getDefaultSettings().keybindings || {}) as Record<string, string>;
    const activeKeybindings = (settings && settings.keybindings && typeof settings.keybindings === 'object')
        ? settings.keybindings
        : {};
    const resolveRunMenuAccelerator = (key: string, fallback: string) => {
        const candidate = (activeKeybindings as Record<string, unknown>)[key];
        if (typeof candidate === 'string' && candidate.trim()) {
            return candidate.trim();
        }
        if (typeof defaultKeybindings[key] === 'string' && defaultKeybindings[key].trim()) {
            return defaultKeybindings[key].trim();
        }
        return fallback;
    };
    const normalizeAcceleratorForMenu = (value: unknown, fallback: string) => {
        const source = typeof value === 'string' && value.trim() ? value.trim() : fallback;
        if (!source) {
            return fallback;
        }
        return source
            .replace(/^Ctrl\+/i, 'CmdOrCtrl+')
            .replace(/^Control\+/i, 'CmdOrCtrl+');
    };

    // 检测是否有另一个快捷键使用 Ctrl/Cmd/Alt+裸 Fn 键（如 runAllSamples 用 Ctrl+F11
    // 而 compileAndRun 用 F11），避免 Electron 同时触发两个动作。
    // 仅检查 Ctrl/Cmd/Meta/Alt 修饰符，排除 Shift（Shift+F8 不会误触 F8）。
    const hasConflictingModifiedKey = (bareAccelerator: string) => {
        if (!bareAccelerator) return false;
        const bareMatch = /^(F\d{1,2})$/i.exec(bareAccelerator.trim());
        if (!bareMatch) return false;
        const bareKey = bareMatch[1].toUpperCase();
        for (const bindingKey of Object.keys(defaultKeybindings)) {
            const combo = resolveRunMenuAccelerator(bindingKey, '');
            if (!combo) continue;
            if (new RegExp(`^(Ctrl|Cmd|CmdOrCtrl|Control|Meta|Alt)\\+${bareKey}$`, 'i').test(combo)) {
                return true;
            }
        }
        return false;
    };

    const debugAccelerator = resolveRunMenuAccelerator('toggleDebug', 'F5');
    const compileAccelerator = resolveRunMenuAccelerator('compileCode', 'F9');
    const runAccelerator = resolveRunMenuAccelerator('runCode', 'F10');
    const compileRunAccelerator = resolveRunMenuAccelerator('compileAndRun', defaultKeybindings.compileAndRun || 'F11');
    const openTerminalAccelerator = normalizeAcceleratorForMenu(resolveRunMenuAccelerator('openTerminal', 'Ctrl+`'), 'CmdOrCtrl+`');

    // 移除与带修饰符快捷键冲突的裸 Fn 菜单加速器，
    // 避免 Electron 同时触发两个动作（如 Ctrl+F11 触发 F11）
    const compileRunAcceleratorFinal = hasConflictingModifiedKey(compileRunAccelerator) ? undefined : compileRunAccelerator;
    const menuTemplate: MenuItemConstructorOptions[] = [
        {
            label: '文件',
            submenu: [
                {
                    label: '新建文件',
                    accelerator: 'CmdOrCtrl+N',
                    click: () => {
                        mainWindow?.webContents.send('menu-new-cpp-file');
                    }
                },
                {
                    label: '新建临时文件',
                    accelerator: 'CmdOrCtrl+Shift+N',
                    click: () => {
                        mainWindow?.webContents.send('menu-new-temp-file');
                    }
                },
                {
                    label: '打开文件',
                    accelerator: 'CmdOrCtrl+O',
                    click: () => {
                        openFile();
                    }
                },
                {
                    label: '打开文件夹',
                    accelerator: 'CmdOrCtrl+K',
                    click: () => {
                        openFolder();
                    }
                },
                { type: 'separator' },
                {
                    label: '保存',
                    accelerator: 'CmdOrCtrl+S',
                    click: () => {
                        mainWindow?.webContents.send('menu-save-file');
                    }
                },
                {
                    label: '另存为',
                    accelerator: 'CmdOrCtrl+Shift+S',
                    click: () => {
                        saveAsFile();
                    }
                },
                { type: 'separator' },
                {
                    label: '历史...',
                    click: () => {
                        mainWindow?.webContents.send('menu-open-file-history');
                    }
                },
                { type: 'separator' },
                {
                    label: '设置',
                    accelerator: 'CmdOrCtrl+,',
                    click: () => {
                        mainWindow?.webContents.send('menu-open-settings');
                    }
                },
                {
                    label: '模板设置',
                    accelerator: 'CmdOrCtrl+T',
                    click: () => {
                        openCodeTemplates();
                    }
                }
            ]
        },
        {
            label: '编辑',
            submenu: [
                { label: '撤销', accelerator: 'CmdOrCtrl+Z', role: 'undo' },
                { label: '重做', accelerator: 'CmdOrCtrl+Shift+Z', role: 'redo' },
                { type: 'separator' },
                { label: '剪切', accelerator: 'CmdOrCtrl+X', role: 'cut' },
                { label: '复制', accelerator: 'CmdOrCtrl+C', role: 'copy' },
                { label: '粘贴', accelerator: 'CmdOrCtrl+V', role: 'paste' },
                { type: 'separator' },
                { label: '全选', accelerator: 'CmdOrCtrl+A', role: 'selectAll' }
            ]
        },
        {
            label: '运行',
            submenu: [
                {
                    label: '调试',
                    accelerator: debugAccelerator,
                    click: () => {
                        if (mainWindow && !mainWindow?.isDestroyed()) {
                            mainWindow?.webContents.send('menu-debug');
                        }
                    }
                },
                {
                    label: '编译',
                    accelerator: compileAccelerator,
                    click: () => {
                        mainWindow?.webContents.send('menu-compile');
                    }
                },
                {
                    label: '运行',
                    accelerator: runAccelerator,
                    click: () => {
                        mainWindow?.webContents.send('menu-run');
                    }
                },
                {
                    label: '编译运行',
                    accelerator: compileRunAcceleratorFinal as string,
                    click: () => {
                        mainWindow?.webContents.send('menu-compile-run');
                    }
                }
            ]
        },
        {
            label: '工具',
            submenu: [
                {
                    label: '打开内置终端',
                    accelerator: openTerminalAccelerator,
                    click: () => {
                        if (mainWindow && !mainWindow?.isDestroyed()) {
                            mainWindow?.webContents.send('menu-open-terminal');
                        }
                    }
                },
                {
                    label: '打开内置浏览器',
                    accelerator: 'CmdOrCtrl+Shift+I',
                    click: () => {
                        if (mainWindow && !mainWindow?.isDestroyed()) {
                            mainWindow?.webContents.send('menu-open-browser');
                        }
                    }
                },
                {
                    label: '新建浏览器标签页',
                    accelerator: 'CmdOrCtrl+Shift+B',
                    click: () => {
                        if (mainWindow && !mainWindow?.isDestroyed()) {
                            mainWindow?.webContents.send('menu-new-browser-tab');
                        }
                    }
                }
            ]
        },
        {
            label: '帮助',
            submenu: [
                {
                    id: 'check-update',
                    label: '检查更新',
                    click: () => {
                        if (isUpdateDownloading || isAutoUpdateCheckInProgress) {
                            return;
                        }
                        checkForUpdates(true); // true 表示手动检查
                    }
                }
            ]
        }
    ];

    const menu = Menu.buildFromTemplate(menuTemplate);
    Menu.setApplicationMenu(menu);
    refreshNativeUpdateMenuState();
}

function writeJson(res: http.ServerResponse, statusCode: number, payload: unknown) {
    res.writeHead(statusCode, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'POST, OPTIONS'
    });
    res.end(JSON.stringify(payload));
}

function getRequestPath(req: http.IncomingMessage) {
    try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        let pathname = url.pathname || '/';
        if (pathname.length > 1 && pathname.endsWith('/')) {
            pathname = pathname.slice(0, -1);
        }
        return pathname || '/';
    } catch (_) {
        return req.url || '/';
    }
}

function readJsonBody(req: http.IncomingMessage, res: http.ServerResponse, callback: (data: unknown) => void) {
    const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2MB 限制（按字节计算）
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    let settled = false;

    const rejectTooLarge = () => {
        if (settled) return;
        settled = true;
        try { req.pause(); } catch (_) { }
        try { writeJson(res, 413, { code: 413, message: 'Payload too large' }); } catch (_) { }
        try { res.once('finish', () => { try { req.destroy(); } catch (_) { } }); } catch (_) { }
    };

    req.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        receivedBytes += buf.length;
        if (receivedBytes > MAX_BODY_BYTES) {
            rejectTooLarge();
            return;
        }
        chunks.push(buf);
    });
    req.on('error', () => { settled = true; });
    req.on('end', () => {
        if (settled) return;
        settled = true;
        const body = Buffer.concat(chunks).toString('utf8');
        let data: unknown = null;
        try { data = JSON.parse(body || '{}'); } catch (_) { }
        if (!data || typeof data !== 'object') {
            return writeJson(res, 400, { code: 400, message: 'Invalid JSON body' });
        }
        callback(data);
    });
}

// 部分 OJ（如某些中文题库）会把样例写成「见附件中的 zoo/zoo3.in」，
// Competitive Companion 会把这段说明当作样例内容抓取下来。这里识别这类附件引用占位样例。
const PLACEHOLDER_SAMPLE_PATTERN = /(?:见|参见|参阅)\s*附\s*件|附\s*件\s*中|see\s+(?:the\s+)?attach|refer(?:s|red)?\s+to\s+(?:the\s+)?attach/i;

function isPlaceholderCompanionSample(input: string, output: string) {
    const text = `${input || ''}\n${output || ''}`;
    return PLACEHOLDER_SAMPLE_PATTERN.test(text);
}

function normalizeCompetitiveCompanionPayload(data: Record<string, unknown>) {
    if (!data || typeof data !== 'object') {
        return { ok: false, message: 'body must be JSON object', invalidField: 'body' };
    }

    const titleRaw = (typeof data.title === 'string' && data.title.trim())
        ? data.title.trim()
        : (typeof data.name === 'string' && data.name.trim())
            ? data.name.trim()
            : (typeof data.problemName === 'string' && data.problemName.trim())
                ? data.problemName.trim()
                : '';

    if (!titleRaw) {
        return { ok: false, message: 'problem title missing', invalidField: 'title' };
    }

    if (!Array.isArray(data.tests) || data.tests.length === 0) {
        return { ok: false, message: 'tests must not be empty', invalidField: 'tests' };
    }
    const tests = data.tests as { input?: string; output?: string }[];

    let ojName = 'Competitive Companion';
    if (typeof data.group === 'string' && data.group.trim()) {
        ojName = data.group.trim();
    } else if (typeof data.source === 'string' && data.source.trim()) {
        ojName = data.source.trim();
    } else if (typeof data.url === 'string' && data.url.trim()) {
        try {
            const host = new URL(data.url.trim()).hostname;
            if (host) ojName = host;
        } catch (_) { }
    }

    let timeLimitMs: number | undefined;
    if (typeof data.timeLimit === 'number' && Number.isFinite(data.timeLimit) && data.timeLimit > 0) {
        timeLimitMs = data.timeLimit <= 50 ? Math.round(data.timeLimit * 1000) : Math.round(data.timeLimit);
    }

    const rawSamples = tests.map((t) => ({
        input: typeof t?.input === 'string' ? t.input : '',
        output: typeof t?.output === 'string' ? t.output : '',
        timeLimit: timeLimitMs
    }));

    // 过滤掉「见附件中的 zoo/zoo3.in」这类附件引用样例：
    // 它们只是指向附件的占位文本，并没有真正的输入/输出，导入后无法运行。
    const filteredSamples = rawSamples.filter((s) => !isPlaceholderCompanionSample(s.input, s.output));
    const usableSamples = filteredSamples.length > 0 ? filteredSamples : rawSamples;
    if (usableSamples.length !== rawSamples.length) {
        try { logger.logInfo(`[CompetitiveCompanion] 已自动过滤 ${rawSamples.length - usableSamples.length} 个附件引用占位样例`); } catch (_) { }
    }

    const samples = usableSamples.map((s, idx) => ({
        id: idx + 1,
        input: s.input,
        output: s.output,
        timeLimit: s.timeLimit
    }));

    const payload = {
        OJ: ojName,
        problemName: titleRaw,
        samples
    };

    return { ok: true, payload };
}

function createCompetitiveCompanionServer(port: number, tagLabel: string) {
    const label = tagLabel || 'CompetitiveCompanion';
    const server = http.createServer(async (req, res) => {
        const requestPath = getRequestPath(req);
        const acceptPaths = new Set(['/', '/competitive-companion', '/add', '/receive', '/companion']);
        if (req.method === 'OPTIONS') {
            return writeJson(res, 204, { code: 204, message: 'No Content' });
        }
        if (req.method === 'POST' && acceptPaths.has(requestPath)) {
            readJsonBody(req, res, (data) => {
                const normalized = normalizeCompetitiveCompanionPayload(data as Record<string, unknown>);
                if (!normalized.ok) {
                    const resp = { code: 400, message: 'Invalid parameters: ' + normalized.message, invalidField: normalized.invalidField };
                    return writeJson(res, 400, resp);
                }

                const result = validateSampleTesterPayload(normalized.payload as Record<string, unknown>);
                if (!result.valid) {
                    const resp = { code: 400, message: 'Invalid parameters: ' + result.message, invalidField: result.invalidField };
                    return writeJson(res, 400, resp);
                }

                try {
                    const payload = normalized.payload as { problemName: string; samples: { input: string; output: string; timeLimit?: number }[] };
                    logger.logInfo(`[${label}] 收到题目:`, payload.problemName, '样例数:', payload.samples?.length || 0);
                    if (mainWindow && !mainWindow?.isDestroyed()) {
                        mainWindow?.webContents.send('sample-tester-create-problem', payload);
                    }
                } catch (e: unknown) { logger.logerror(`发送 ${label} 样例创建事件失败`, e); }

                return writeJson(res, 200, { code: 200, message: 'Problem created successfully' });
            });
            return;
        }
        return writeJson(res, 404, { code: 404, message: 'Not Found' });
    });

    server.on('request', (req) => {
        try {
            const requestPath = getRequestPath(req);
            logger.logInfo(`[${label}] 请求:`, req.method, requestPath, '来自', req.socket?.remoteAddress || 'unknown');
        } catch (_) { }
    });

    server.on('error', (err) => {
        const errnoErr = err as { code?: string };
        if (errnoErr && errnoErr.code === 'EADDRINUSE') {
            try { logWarn(`[${label}] 端口 ${port} 被占用，可能被其他工具占用（如 cph）。可在 Competitive Companion 中添加 http://127.0.0.1:${port}/ 作为自定义端口。`); } catch (_) { }
            return;
        }
        try { logger.logerror(`[${label}] 服务出错`, err); } catch (_) { }
    });

    server.listen(port, '127.0.0.1', () => {
        logger.logInfo(`[${label}] 服务已启动 http://127.0.0.1:${port}`);
    });

    return server;
}

function startSampleTesterServer() {
    try {
        if (sampleTesterServer) return; // 已启动
        const PORT = 20030;
        sampleTesterServer = http.createServer(async (req, res) => {
            const requestPath = getRequestPath(req);
            if (req.method === 'OPTIONS') {
                return writeJson(res, 204, { code: 204, message: 'No Content' });
            }
            if (req.method === 'POST' && requestPath === '/createNewProblem') {
                readJsonBody(req, res, (data) => {
                    const result = validateSampleTesterPayload(data as Record<string, unknown>);
                    if (!result.valid) {
                        const resp = { code: 400, message: 'Invalid parameters: ' + result.message, invalidField: result.invalidField };
                        return writeJson(res, 400, resp);
                    }
                    try {
                        const reqData = data as { problemName: string; samples: { input: string; output: string; timeLimit?: number }[] };
                        logger.logInfo('[SampleTesterAPI] 收到题目:', reqData.problemName, '样例数:', reqData.samples?.length || 0);
                        if (mainWindow && !mainWindow?.isDestroyed()) {
                            mainWindow?.webContents.send('sample-tester-create-problem', reqData);
                        }
                    } catch (e: unknown) { logger.logerror('发送样例创建事件失败', e); }
                    return writeJson(res, 200, { code: 200, message: 'Problem created successfully' });
                });
                return;
            }
            return writeJson(res, 404, { code: 404, message: 'Not Found' });
        });
        sampleTesterServer.on('request', (req) => {
            try {
                const requestPath = getRequestPath(req);
                logger.logInfo('[SampleTesterAPI] 请求:', req.method, requestPath, '来自', req.socket?.remoteAddress || 'unknown');
            } catch (_) { }
        });
        sampleTesterServer.on('error', (err) => {
            // 端口占用等错误必须被捕获，否则会变成未捕获异常，且服务永久不可用。
            try {
                if (err && err.code === 'EADDRINUSE') {
                    logWarn(`[SampleTesterAPI] 端口 ${PORT} 被占用，样例测试器服务不可用`);
                } else {
                    logger.logerror('[SampleTesterAPI] 服务出错', err);
                }
            } catch (_) { }
            sampleTesterServer = null;
        });
        sampleTesterServer.listen(PORT, '127.0.0.1', () => {
            logger.logInfo(`[SampleTesterAPI] 服务已启动 http://127.0.0.1:${PORT}`);
        });
    } catch (err) {
        try { logger.logerror('[SampleTesterAPI] 启动失败', err); } catch (_) { }
    }

    startCompetitiveCompanionServer();
}

function startCompetitiveCompanionServer() {
    try {
        if (competitiveCompanionServer) return; // 已启动
        competitiveCompanionServer = createCompetitiveCompanionServer(10043, 'CompetitiveCompanion');
    } catch (err) {
        try { logger.logerror('[CompetitiveCompanion] 启动失败', err); } catch (_) { }
    }
}

function validateSampleTesterPayload(data: Record<string, unknown> | null | undefined) {
    if (!data || typeof data !== 'object') return { valid: false, message: 'body must be JSON object', invalidField: 'body' };
    if (!data.problemName || typeof data.problemName !== 'string') return { valid: false, message: 'problemName missing.', invalidField: 'problemName' };
    if (!Array.isArray(data.samples) || data.samples.length === 0) return { valid: false, message: 'samples must not be empty.', invalidField: 'samples' };
    const ids = new Set();
    for (const s of data.samples) {
        if (!s || typeof s !== 'object') return { valid: false, message: 'sample must be object', invalidField: 'samples' };
        if (!Number.isInteger(s.id) || s.id <= 0) return { valid: false, message: 'sample id invalid', invalidField: 'id' };
        if (ids.has(s.id)) return { valid: false, message: 'duplicate sample id', invalidField: 'id' };
        ids.add(s.id);
        if (typeof s.input !== 'string') return { valid: false, message: 'input must be string', invalidField: 'input' };
        if (typeof s.output !== 'string') return { valid: false, message: 'output must be string', invalidField: 'output' };
        if (s.timeLimit !== undefined && (!Number.isInteger(s.timeLimit) || s.timeLimit <= 0)) return { valid: false, message: 'timeLimit must be positive integer', invalidField: 'timeLimit' };
    }
    return { valid: true };
}

app.on('before-quit', (event) => {
    const shouldPromptForInstallQuit = process.platform === 'win32'
        && hasPendingUpdateToInstall()
        && settings?.pendingUpdate?.autoInstallOnQuit === true;

    if (shouldPromptForInstallQuit && !allowQuitForPendingUpdateInstall) {
        try { event?.preventDefault(); } catch (_) { }
        quitAbortedForUpdatePrompt = true;
        if (!pendingUpdateQuitPromptInProgress) {
            // 不再调用 app.hide()：窗口已被关闭时隐藏操作只是把进程变成后台
            // 僵尸，用户无法再把它叫出来（issue #547）。
            promptForPendingUpdateInstallQuit();
        }
        return;
    }

    quitAbortedForUpdatePrompt = false;
    allowQuitForPendingUpdateInstall = false;
    pendingUpdateQuitPromptInProgress = false;

    try { if (sampleTesterServer) { sampleTesterServer.close(); sampleTesterServer = null; } } catch (_) { }
    try { if (competitiveCompanionServer) { competitiveCompanionServer.close(); competitiveCompanionServer = null; } } catch (_) { }
    try { terminalManager.disposeAll(); } catch (_) { }
});

function setupWindowControls() {
    ipcMain.on('window-minimize', () => {
        if (mainWindow) {
            mainWindow.minimize();
        }
    });

    ipcMain.on('window-maximize', () => {
        if (mainWindow) {
            if (mainWindow.isMaximized()) {
                mainWindow.unmaximize();
            } else {
                mainWindow.maximize();
            }
        }
    });

    ipcMain.on('window-unmaximize', () => {
        if (mainWindow) {
            mainWindow.unmaximize();
        }
    });

    ipcMain.on('window-close', () => {
        // 标题栏关闭按钮已在渲染进程侧确认，这里直接进入保存并关闭，同时避免 close 事件二次拦截
        armAllowMainWindowClose();
        requestSaveAllAndClose('关闭窗口');
    });

    ipcMain.on('window-close-discard', () => {
        // 丢弃未保存修改并关闭
        armAllowMainWindowClose();
        requestCloseWithoutSave('关闭窗口');
    });

    // 系统级关闭确认回传（Alt+F4 等）
    ipcMain.on('app-close-confirmed', () => {
        closeRequestInProgress = false;
        if (closeRequestInProgressTimer) {
            try { clearTimeout(closeRequestInProgressTimer); } catch (_) { }
            closeRequestInProgressTimer = null;
        }
        armAllowMainWindowClose();
        requestSaveAllAndClose('关闭窗口');
    });

    ipcMain.on('app-close-discard', () => {
        closeRequestInProgress = false;
        if (closeRequestInProgressTimer) {
            try { clearTimeout(closeRequestInProgressTimer); } catch (_) { }
            closeRequestInProgressTimer = null;
        }
        armAllowMainWindowClose();
        requestCloseWithoutSave('关闭窗口');
    });

    ipcMain.on('app-close-cancelled', () => {
        closeRequestInProgress = false;
        if (closeRequestInProgressTimer) {
            try { clearTimeout(closeRequestInProgressTimer); } catch (_) { }
            closeRequestInProgressTimer = null;
        }
    });

    ipcMain.handle('window-is-maximized', () => {
        return mainWindow ? mainWindow.isMaximized() : false;
    });

    if (mainWindow) {
        mainWindow?.on('maximize', () => {
            mainWindow?.webContents.send('window-maximized');
        });

        mainWindow?.on('unmaximize', () => {
            mainWindow?.webContents.send('window-unmaximized');
        });
    }
}

function setupIPC() {
    ipcMain.handle('get-app-path', () => {
        return app.getAppPath();
    });
    ipcMain.on('request-new-file', (event, fileType) => {
        logInfo(`新建文件: ${fileType}`);
    });

    ipcMain.on('request-open-file', (event, filePath) => {
        logInfo(`打开文件: ${filePath}`);
    });

    ipcMain.on('request-save-file', (event, filePath, content) => {
        logInfo(`保存文件: ${filePath}`);
    });

    ipcMain.on('settings-preview', (event, previewSettings) => {
        if (mainWindow && !mainWindow?.isDestroyed()) {
            logInfo('接收到预览设置并转发给主窗口:', previewSettings);
            mainWindow?.webContents.send('apply-settings-preview', previewSettings);
        }
    });

    ipcMain.handle('consume-startup-workspace-to-open', () => {
        if (!pendingStartupWorkspaceToOpen) {
            return null;
        }
        const target = pendingStartupWorkspaceToOpen;
        pendingStartupWorkspaceToOpen = null;
        logInfo('[启动] 渲染进程请求自动恢复工作区:', target);
        return target;
    });

    // The renderer reports the currently open workspace (folder) via this channel.
    // It is the source of truth for clearing / updating the workspace (e.g. when
    // the user closes the workspace or restores it from startup).
    ipcMain.on('workspace-path-report', (_event, folderPath) => {
        currentExternalWorkspacePath = (typeof folderPath === 'string' && folderPath.trim())
            ? folderPath
            : null;
    });

    ipcMain.on('logger-log', (event, payload) => {
        try {
            const { level = 'info', args = [], meta } = payload || {};
            if (meta) {
                const wrapped = [
                    '[renderer]',
                    ...args,
                    { __meta: meta }
                ];
                if (level === 'error') logger.logerror(...wrapped);
                else if (level === 'warn') logger.logwarn(...wrapped);
                else logger.logInfo(...wrapped);
            } else {
                if (level === 'error') logger.logerror(...args);
                else if (level === 'warn') logger.logwarn(...args);
                else logger.logInfo(...args);
            }
        } catch (e: unknown) {
        }
    });

    ipcMain.handle('update-settings', async (event, newSettings) => {
        try {
            const incomingRaw = { ...(newSettings || {}) };
            const incomingSettings = sanitizeIncomingSettings(incomingRaw);
            if (Object.prototype.hasOwnProperty.call(incomingSettings, 'runMode')) {
                incomingSettings.runMode = normalizeRunModeForPlatform(incomingSettings.runMode);
            }
            if (Object.prototype.hasOwnProperty.call(incomingSettings, 'compilerArgs')) {
                incomingSettings.compilerArgs = normalizeCompilerArgsForPlatform(incomingSettings.compilerArgs);
            }

            const previousSettings = settings;
            settings = { ...settings, ...incomingSettings };
            
            if (mainWindow && !mainWindow?.isDestroyed()) {
                if (typeof incomingSettings.windowOpacity === 'number') {
                    mainWindow.setOpacity(incomingSettings.windowOpacity);
                }
            }

            if (!saveSettings()) {
                settings = previousSettings;
                return { success: false, error: '设置写入磁盘失败' };
            }
            scheduleAutoSettingsBackup('update-settings');
            if (incomingSettings && Object.prototype.hasOwnProperty.call(incomingSettings, 'keybindings')) {
                createMenuBar();
            }
            if (mainWindow && !mainWindow?.isDestroyed()) {
                mainWindow?.webContents.send('settings-applied', getPublicSettingsSnapshot());
            }

            return { success: true };
        } catch (error) {
            logError('保存设置失败:', error);
            return { success: false, error: (error as Error).message };
        }
    });



    ipcMain.handle('get-settings', (event, settingsType) => {
        return getPublicSettingsSnapshot();
    });



    ipcMain.handle('get-all-settings', () => {
        return getPublicSettingsSnapshot();
    });

    ipcMain.handle('get-language', () => {
        return settings.language || 'zh-cn';
    });

    ipcMain.handle('get-language-file', (_event, langCode) => {
        try {
            const code = String(langCode || settings.language || 'zh-cn');
            if (!/^[a-z]{2}(-[a-z]{2,4})?$/i.test(code)) {
                logWarn('[语言] 拒绝非法语言代码:', code);
                return null;
            }
            const langPath = path.join(__dirname, 'lang', `${code}.json`);
            if (fs.existsSync(langPath)) {
                return JSON.parse(fs.readFileSync(langPath, 'utf8'));
            }
            return null;
        } catch (e: unknown) {
            logError('[语言] 加载语言文件失败:', e);
            return null;
        }
    });

    ipcMain.handle('get-available-languages', () => {
        try {
            const langDir = path.join(__dirname, 'lang');
            const languages = [] as unknown[];
            if (fs.existsSync(langDir)) {
                const files = fs.readdirSync(langDir);
                for (const file of files) {
                    if (!file.endsWith('.json') || file === 'index.js') continue;
                    try {
                        const content = JSON.parse(fs.readFileSync(path.join(langDir, file), 'utf8'));
                        if (content.meta && content.meta.code) {
                            languages.push({
                                code: content.meta.code,
                                name: content.meta.name,
                                nameEn: content.meta.nameEn
                            });
                        }
                    } catch (_) {}
                }
            }
            return languages;
        } catch (e: unknown) {
            logError('[语言] 获取可用语言列表失败:', e);
            return [];
        }
    });

    ipcMain.handle('terminal-feature-status', () => {
        return terminalManager.getStatus();
    });

    ipcMain.handle('terminal-create', (_event, options: { [key: string]: unknown } = {}) => {
        try {
            const terminal = terminalManager.createSession(options || {});
            return {
                ok: true,
                ...terminal
            };
        } catch (error) {
            logWarn('[终端] 创建失败:', (error as { message?: string } | null | undefined)?.message || error);
            return {
                ok: false,
                error: (error as { message?: string } | null | undefined)?.message || String(error)
            };
        }
    });

    ipcMain.handle('terminal-write', (_event, terminalId, data) => {
        const ok = terminalManager.write(terminalId, data);
        return { ok };
    });

    ipcMain.handle('terminal-resize', (_event, terminalId, cols, rows) => {
        const ok = terminalManager.resize(terminalId, cols, rows);
        if (ok && (gdbDebugger as { terminalId?: string; debugTerminal?: { resize: (c: number, r: number) => void } } | null)?.terminalId === terminalId) {
            (gdbDebugger as { debugTerminal?: { resize: (c: number, r: number) => void } } | null)?.debugTerminal?.resize(cols, rows);
        }
        return { ok };
    });

    ipcMain.handle('terminal-kill', async (_event, terminalId) => {
        if (terminalId && (gdbDebugger as { terminalId?: string } | null)?.terminalId === terminalId) {
            await stopDebugSession();
            mainWindow?.webContents.send('debug-stopped', { success: true });
        }
        const ok = terminalManager.kill(terminalId);
        return { ok };
    });

    ipcMain.handle('terminal-list', () => {
        return terminalManager.listSessions();
    });

    ipcMain.handle('terminal-get-tty', (_event, terminalId) => {
        try {
            const tty = terminalManager.getSessionTTY(terminalId);
            return {
                ok: !!tty,
                tty: tty || null
            };
        } catch (error) {
            logWarn('[终端] 获取 TTY 失败:', (error as { message?: string } | null | undefined)?.message || error);
            return {
                ok: false,
                tty: null,
                error: (error as { message?: string } | null | undefined)?.message || String(error)
            };
        }
    });

    ipcMain.handle('lsp-start', async (_event, options: { [key: string]: unknown } = {}) => {
        logInfo('[LSP] 渲染进程请求启动 LSP, options:', JSON.stringify(options));
        const result = await clangdLspManager.start(options || {});
        if (result.ok) {
            logInfo('[LSP] 启动成功:', result.clangdPath || 'already running');
        } else {
            logError('[LSP] 启动失败:', result.error);
        }
        return result;
    });

    ipcMain.handle('lsp-stop', () => {
        logInfo('[LSP] 渲染进程请求停止 LSP');
        return clangdLspManager.stop();
    });

    ipcMain.handle('lsp-restart', async (_event, options: { [key: string]: unknown } = {}) => {
        logInfo('[LSP] 渲染进程请求重启 LSP, options:', JSON.stringify(options));
        const stopResult = await clangdLspManager.stop();
        if (!stopResult || stopResult.ok !== true) {
            return stopResult || { ok: false, error: 'clangd stop failed' };
        }

        const result = await clangdLspManager.start(options || {});
        if (result.ok) {
            logInfo('[LSP] 重启成功:', result.clangdPath || 'already running');
        } else {
            logError('[LSP] 重启失败:', result.error);
        }
        return result;
    });

    ipcMain.handle('lsp-request', async (_event, method, params) => {
        logInfo('[LSP] 请求: ' + method);
        try {
            const result = await clangdLspManager.request(method, params || {}) as { capabilities?: unknown; serverInfo?: { version?: string; name?: string } } | null;
            if (method === 'initialize') {
                const caps = result?.capabilities as { semanticTokensProvider?: { legend?: { tokenTypes?: unknown[]; tokenModifiers?: unknown[] } } } | undefined;
                const version = result?.serverInfo?.version || '?';
                logInfo('[LSP] 初始化完成, 服务器:', result?.serverInfo?.name || 'clangd', '版本:', version);
                if (caps?.semanticTokensProvider) {
                    const legend = caps.semanticTokensProvider.legend;
                    logInfo('[LSP] 语义令牌支持: ' + (legend?.tokenTypes?.length || 0) + ' 种类型, ' + (legend?.tokenModifiers?.length || 0) + ' 种修饰符');
                }
            }
            return result;
        } catch (err) {
            logError('[LSP] 请求 ' + method + ' 失败:', (err as { message?: string } | null | undefined)?.message || err);
            throw err;
        }
    });

    ipcMain.handle('lsp-notify', (_event, method, params) => {
        logInfo('[LSP] 通知: ' + method);
        return clangdLspManager.notify(method, params || {});
    });

    ipcMain.handle('ide-login-start', async () => {
        return startIdeLoginFlow();
    });

    ipcMain.handle('ide-login-status', (event: IpcMainInvokeEvent) => {
        const user = getLoggedInUser();
        const loginToken = getLoginToken();
        const isMainWindow = !!(mainWindow && !mainWindow?.isDestroyed() && event?.sender === mainWindow.webContents);
        return { loggedIn: !!user && !!loginToken, user, loginToken: isMainWindow ? loginToken : undefined };
    });

    ipcMain.handle('cloud-sync-request', async (_event, payload) => {
        return callCloudSyncApi(payload || {});
    });

    ipcMain.handle('backup-settings-to-cloud', async () => {
        return backupSettingsToCloud({ manual: true });
    });

    ipcMain.handle('get-settings-backup-info', async () => {
        return getLatestSettingsBackupInfo();
    });

    ipcMain.handle('sync-settings-from-cloud', async () => {
        return syncSettingsFromCloud();
    });

    ipcMain.handle('ide-logout', () => {
        settings.account = null;
        saveSettings();
        broadcastIdeLoginState({ loggedIn: false, user: null, message: '已退出登录' });
        return { ok: true };
    });

    ipcMain.handle('get-top-level-settings', () => {
        return getPublicSettingsSnapshot();
    });

    ipcMain.handle('update-top-level-settings', (event, newSettings) => {
        return updateSettings(null, newSettings);
    });

    ipcMain.handle('updateSettings', (event, newSettings) => {
        return updateSettings(null, newSettings);
    });

    ipcMain.handle('reset-settings', (_event, settingsType) => {
        return resetSettings(settingsType);
    });

    ipcMain.handle('get-system-info', () => {
        const base = {
            platform: process.platform,
            arch: process.arch,
            nodeVersion: process.version,
            homedir: os.homedir(),
            tmpdir: os.tmpdir(),
            osRelease: os.release()
        };
        let systemVersion = '';
        let distro = '';
        try {

            if (process.platform === 'win32') {
                try {
                    const prodNameRaw = execSync('reg query "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion" /v ProductName', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });
                    const matchName = prodNameRaw.match(/ProductName\s+REG_[A-Z_]+\s+(.+)/i);
                    if (matchName) distro = matchName[1].trim();
                } catch (_) { }
                try {
                    const buildRaw = execSync('reg query "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion" /v CurrentBuild', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });
                    const matchBuild = buildRaw.match(/CurrentBuild\s+REG_[A-Z_]+\s+(\d+)/i);
                    const ubrRaw = execSync('reg query "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion" /v UBR', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });
                    const matchUbr = ubrRaw.match(/UBR\s+REG_[A-Z_]+\s+(\d+)/i);
                    const build = matchBuild ? matchBuild[1] : '';
                    const ubr = matchUbr ? matchUbr[1] : '';
                    if (build) systemVersion = `Build ${build}${ubr ? '.' + ubr : ''}`;
                } catch (_) { }
                if (!distro) distro = 'Windows';
            } else if (process.platform === 'linux') {
                try {
                    const osReleaseContent = fs.readFileSync('/etc/os-release', 'utf8');
                    const pretty = osReleaseContent.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
                    if (pretty) {
                        distro = pretty[1];
                        systemVersion = distro; // 通常已经包含版本
                    }
                    const nameM = osReleaseContent.match(/^NAME="?([^"\n]+)"?/m);
                    const verM = osReleaseContent.match(/^VERSION="?([^"\n]+)"?/m);
                    if (!systemVersion && (nameM || verM)) {
                        systemVersion = [nameM ? nameM[1] : '', verM ? verM[1] : ''].filter(Boolean).join(' ');
                    }
                } catch (_) { }
                if (!distro) distro = 'Linux';
                if (!systemVersion) systemVersion = `Kernel ${base.osRelease}`;
            } else {
                if (!distro) distro = 'Unknown';
                if (!systemVersion) systemVersion = base.osRelease || '';
            }
        } catch (e: unknown) {
        }
        return { ...base, systemVersion, distro };
    });

    ipcMain.handle('show-open-dialog', async (event, options) => {
        try {
            const bw = BrowserWindow.fromWebContents(event.sender) || mainWindow;
            const result = await dialog.showOpenDialog(bw as unknown as BaseWindow, options);
            if (result && !result.canceled) {
                (result.filePaths || []).forEach(registerApprovedPath);
            }
            return result;
        } catch (e: unknown) {
            logError('show-open-dialog 失败:', e);
            return { canceled: true, filePaths: [], error: (e as Error).message };
        }
    });

    ipcMain.handle('show-save-dialog', async (event, options) => {
        try {
            const bw = BrowserWindow.fromWebContents(event.sender) || mainWindow;
            const result = await dialog.showSaveDialog(bw as unknown as BaseWindow, options);
            if (result && !result.canceled) {
                registerApprovedPath(result.filePath);
            }
            return result;
        } catch (e: unknown) {
            logError('show-save-dialog 失败:', e);
            return { canceled: true, filePath: undefined, error: (e as Error).message };
        }
    });

    ipcMain.handle('show-message-box', async (event, options) => {
        try {
            const bw = BrowserWindow.fromWebContents(event.sender) || mainWindow;
            return await dialog.showMessageBox(bw as BrowserWindow, options);
        } catch (e: unknown) {
            logError('show-message-box 失败:', e);
            return { response: -1, checkboxChecked: false, error: (e as Error).message };
        }
    });

    ipcMain.handle('open-path', async (_event, targetPath, options: { [key: string]: unknown } = {}) => {
        try {
            if (!targetPath || typeof targetPath !== 'string') {
                throw new Error('无效的路径');
            }
            const normalized = path.normalize(targetPath);
            let stat: fs.Stats | null = null;
            try {
                stat = fs.existsSync(normalized) ? fs.statSync(normalized) : null;
            } catch (_) {
                stat = null;
            }

            if (stat && stat.isFile() && (options?.reveal || options?.highlight)) {
                electronShell.showItemInFolder(normalized);
                return { success: true, action: 'reveal' };
            }

            if (stat && stat.isFile()) {
                electronShell.showItemInFolder(normalized);
                return { success: true, action: 'reveal' };
            }

            const result = await electronShell.openPath(normalized);
            if (result) {
                throw new Error(result);
            }
            return { success: true, action: 'open' };
        } catch (error) {
            logWarn('open-path 失败:', (error as { message?: string } | null | undefined)?.message || error);
            return { success: false, error: (error as { message?: string } | null | undefined)?.message || String(error) };
        }
    });

    ipcMain.handle('start-debug', (event: IpcMainInvokeEvent, filePath: string, options: { [key: string]: unknown }) => {
        if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) {
            throw new Error('请在 IDE 主窗口启动调试。');
        }
        return startDebugSession(filePath, options);
    });

    ipcMain.handle('debug-sync-breakpoints', (event: IpcMainInvokeEvent, points: unknown) => {
        if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) {
            throw new Error('请在 IDE 主窗口管理断点。');
        }
        const desired = breakpointSnapshot(points, currentOpenFile);
        return enqueueBreakpointChange(async session => {
            const failed = await synchronizeBreakpoints(session, desired);
            if (failed.length) throw new Error(`部分断点无法同步：${failed.join('；')}`);
        });
    });

    ipcMain.on('stop-debug', (event: IpcMainEvent) => {
        stopDebugSession().then((result: unknown) => {
            event.reply('debug-stopped', result);
        }).catch((error: unknown) => {
            event.reply('debug-error', (error as { message: string }).message);
        });
    });

    ipcMain.on('debug-step-over', (event: IpcMainEvent) => {
        sendDebugCommand('step').then((result: unknown) => {
            event.reply('debug-output', { message: '步过执行', type: 'debug' });
        }).catch((error: unknown) => {
            event.reply('debug-error', (error as { message: string }).message);
        });
    });

    ipcMain.on('debug-step-into', (event: IpcMainEvent) => {
        sendDebugCommand('stepi').then((result: unknown) => {
            event.reply('debug-output', { message: '步入执行', type: 'debug' });
        }).catch((error: unknown) => {
            event.reply('debug-error', (error as { message: string }).message);
        });
    });

    ipcMain.on('debug-step-out', (event: IpcMainEvent) => {
        sendDebugCommand('finish').then((result: unknown) => {
            event.reply('debug-output', { message: '步出执行', type: 'debug' });
        }).catch((error: unknown) => {
            event.reply('debug-error', (error as { message: string }).message);
        });
    });

    ipcMain.on('debug-continue', (event: IpcMainEvent) => {
        logInfo('[主进程] 收到继续执行命令');
        sendDebugCommand('continue').then((result: unknown) => {
            logInfo('[主进程] 继续执行命令发送成功');
            event.reply('debug-output', { message: '继续执行', type: 'debug' });
        }).catch((error: unknown) => {
            logError('[主进程] 继续执行命令失败:', error);
            event.reply('debug-error', (error as { message: string }).message);
        });
    });

    ipcMain.on('debug-run', (event: IpcMainEvent) => {
        logInfo('[主进程] 收到手动启动程序命令');
        if (gdbDebugger && gdbDebugger?.isRunning) {
            gdbDebugger?.run().then(() => {
                logInfo('[主进程] 程序手动启动成功');
                event.reply('debug-output', { message: '程序已启动', type: 'debug' });

                if (mainWindow) {
                    mainWindow?.webContents.send('debug-running');
                }
            }).catch((error: unknown) => {
                logError('[主进程] 手动启动程序失败:', error);
                event.reply('debug-error', (error as { message: string }).message);
            });
        } else {
            event.reply('debug-error', '调试器未运行');
        }
    });

    ipcMain.on('debug-send-input', (event, input) => {
        sendDebugInput(input).then((result: unknown) => {
            void result;
        }).catch((error: unknown) => {
            event.reply('debug-error', (error as { message: string }).message);
        });
    });

    ipcMain.on('debug-add-breakpoint', (event, breakpoint) => {
        logInfo('[主进程] 收到添加断点请求:', breakpoint);
        addBreakpoint(breakpoint).then((result: unknown) => {
            logInfo('[主进程] 断点添加成功:', result);
            event.reply('debug-output', { message: `断点已设置: ${breakpoint.file}:${breakpoint.line}`, type: 'info' });
            event.reply('debug-breakpoint-set', {
                file: breakpoint.file,
                line: breakpoint.line,
                success: true
            });
        }).catch((error: unknown) => {
            logError('[主进程] 断点添加失败:', error);
            event.reply('debug-error', (error as { message: string }).message);
            event.reply('debug-breakpoint-set', {
                file: breakpoint.file,
                line: breakpoint.line,
                success: false,
                error: (error as Error).message
            });
        });
    });

    ipcMain.on('debug-remove-breakpoint', (event, breakpoint) => {
        logInfo('[主进程] 收到移除断点请求:', breakpoint);
        removeBreakpoint(breakpoint).then((result: unknown) => {
            logInfo('[主进程] 断点移除成功:', result);
            event.reply('debug-output', { message: `断点已移除: ${breakpoint.file}:${breakpoint.line}`, type: 'info' });
            event.reply('debug-breakpoint-removed', {
                file: breakpoint.file,
                line: breakpoint.line,
                success: true
            });
        }).catch((error: unknown) => {
            logError('[主进程] 断点移除失败:', error);
            event.reply('debug-error', (error as { message: string }).message);
            event.reply('debug-breakpoint-removed', {
                file: breakpoint.file,
                line: breakpoint.line,
                success: false,
                error: (error as Error).message
            });
        });
    });

    ipcMain.on('debug-request-variables', (event: IpcMainEvent) => {
        getDebugVariables().then(variables => {
            event.reply('debug-variables-updated', variables);
        }).catch((error: unknown) => {
            event.reply('debug-error', (error as { message: string }).message);
        });
    });

    ipcMain.on('debug-request-callstack', (event: IpcMainEvent) => {
        getDebugCallStack().then(callStack => {
            event.reply('debug-callstack-updated', callStack);
        }).catch((error: unknown) => {
            event.reply('debug-error', (error as { message: string }).message);
        });
    });

    ipcMain.on('debug-goto-frame', (event, frame) => {
        if (mainWindow) {
            mainWindow?.webContents.send('goto-source-location', frame);
        }
    });

    ipcMain.on('debug-add-watch', (event, variableName) => {
        const expr = String(variableName || '').trim();
        if (!expr) {
            event.reply?.('debug-error', '监视表达式不能为空');
            return;
        }

        try { pendingWatchExprs.add(expr); } catch (_) { }

        if (gdbDebugger && gdbDebugger?.isRunning) {
            gdbDebugger?.addWatchVariable(expr).then(() => {
                event.reply('debug-output', { message: `已添加监视变量: ${expr}`, type: 'info' });
                try {
                    const isInferiorRunning = !!gdbDebugger?._inferiorRunning;
                    if (isInferiorRunning) {
                        broadcastPendingWatchSnapshot(event as { reply?: (channel: string, ...args: unknown[]) => void }, '(运行中，等待暂停)');
                        return;
                    }

                    gdbDebugger?.updateVariables().then(() => {
                        const vars = (gdbDebugger as GDBDebugger).getVariables();
                        if (mainWindow && !mainWindow?.isDestroyed()) {
                            mainWindow?.webContents.send('debug-variables-updated', {
                                local: vars.local || {},
                                global: vars.global || {},
                                watches: vars.watches || {}
                            });
                        } else {
                            event.reply('debug-variables-updated', {
                                local: vars.local || {},
                                global: vars.global || {},
                                watches: vars.watches || {}
                            });
                        }
                    }).catch(() => { });
                } catch (_) { }
            }).catch((error: unknown) => {
                try { pendingWatchExprs.delete(expr); } catch (_) { }
                event.reply('debug-error', (error as { message: string }).message);
            });
        } else {
            broadcastPendingWatchSnapshot(event as { reply?: (channel: string, ...args: unknown[]) => void });
            event.reply('debug-output', { message: `已添加监视待处理: ${expr}`, type: 'info' });
        }
    });

    ipcMain.on('debug-remove-watch', (event, variableName) => {
        const expr = String(variableName || '').trim();
        if (!expr) return;

        const removeFromCache = () => { try { pendingWatchExprs.delete(expr); } catch (_) { } };

        if (gdbDebugger && gdbDebugger?.isRunning) {
            gdbDebugger?.removeWatchVariable(expr).then(() => {
                removeFromCache();
                event.reply('debug-output', { message: `已移除监视变量: ${expr}`, type: 'info' });
                try {
                    gdbDebugger?.updateVariables().then(() => {
                        const vars = (gdbDebugger as GDBDebugger).getVariables();
                        if (mainWindow && !mainWindow?.isDestroyed()) {
                            mainWindow?.webContents.send('debug-variables-updated', {
                                local: vars.local || {},
                                global: vars.global || {},
                                watches: vars.watches || {}
                            });
                        } else {
                            event.reply('debug-variables-updated', {
                                local: vars.local || {},
                                global: vars.global || {},
                                watches: vars.watches || {}
                            });
                        }
                    }).catch(() => { });
                } catch (_) { }
            }).catch((error: unknown) => {
                event.reply('debug-error', (error as { message: string }).message);
            });
        } else {
            removeFromCache();
            broadcastPendingWatchSnapshot(event as { reply?: (channel: string, ...args: unknown[]) => void });
            event.reply('debug-output', { message: `已移除监视待处理: ${expr}`, type: 'info' });
        }
    });

    ipcMain.on('debug-refresh-variables', (event: IpcMainEvent) => {
        if (gdbDebugger && gdbDebugger?.isRunning) {
            gdbDebugger?.updateVariables().then((result: unknown) => {
                const variables = (gdbDebugger as GDBDebugger).getVariables();
                const payload = {
                    local: variables.local || {},
                    global: variables.global || {},
                    watches: variables.watches || {}
                };
                event.reply('debug-variables-updated', payload);
                if (mainWindow && !mainWindow?.isDestroyed()) {
                    mainWindow?.webContents.send('debug-variables-updated', payload);
                }
            }).catch((error: unknown) => {
                event.reply('debug-error', (error as { message: string }).message);
            });
        } else {
            event.reply('debug-error', '调试器未运行');
        }
    });

    ipcMain.on('debug-expand-variable', (event, variableName, options: { [key: string]: unknown } = {}) => {
        if (gdbDebugger && gdbDebugger?.isRunning) {
            gdbDebugger?.expandVariable(variableName, options).then((result: unknown) => {
                event.reply('debug-output', { message: `已展开变量: ${variableName}`, type: 'info' });
                broadcastCurrentVariablesSnapshot(event);
                const r = result as { scope?: string; path?: unknown[]; cacheKey?: string; data?: unknown } | null;
                const payload = {
                    name: variableName,
                    scope: r?.scope || ((gdbDebugger as GDBDebugger).getVariables()?.watches?.[variableName] ? 'watch' : 'local'),
                    path: Array.isArray(r?.path) ? r.path : (Array.isArray(options.path) ? options.path : []),
                    cacheKey: r?.cacheKey || options.cacheKey || null,
                    options,
                    data: r?.data || null
                };
                try { event.reply('debug-variable-expanded', payload); } catch (_) { }
                if (mainWindow && !mainWindow?.isDestroyed() && mainWindow.webContents !== event.sender) {
                    try { mainWindow?.webContents.send('debug-variable-expanded', payload); } catch (_) { }
                }
            }).catch((error: unknown) => {
                event.reply('debug-error', (error as { message: string }).message);
            });
        } else {
            event.reply('debug-error', '调试器未运行');
        }
    });

    ipcMain.on('debug-load-more-variable', (event, variableName, options: { [key: string]: unknown } = {}) => {
        if (gdbDebugger && gdbDebugger?.isRunning) {
            const nextOptions = { ...options, append: true };
            gdbDebugger?.expandVariable(variableName, nextOptions).then((result: unknown) => {
                event.reply('debug-output', { message: `已加载更多: ${variableName}`, type: 'info' });
                broadcastCurrentVariablesSnapshot(event);
                const r = result as { scope?: string; path?: unknown[]; cacheKey?: string; data?: unknown } | null;
                const payload = {
                    name: variableName,
                    scope: r?.scope || ((gdbDebugger as GDBDebugger).getVariables()?.watches?.[variableName] ? 'watch' : 'local'),
                    path: Array.isArray(r?.path) ? r.path : (Array.isArray((nextOptions as { path?: unknown[] }).path) ? (nextOptions as { path?: unknown[] }).path : []),
                    cacheKey: r?.cacheKey || (nextOptions as { cacheKey?: string }).cacheKey || null,
                    options: nextOptions,
                    append: true,
                    data: r?.data || null
                };
                try { event.reply('debug-variable-expanded', payload); } catch (_) { }
                if (mainWindow && !mainWindow?.isDestroyed() && mainWindow.webContents !== event.sender) {
                    try { mainWindow?.webContents.send('debug-variable-expanded', payload); } catch (_) { }
                }
            }).catch((error: unknown) => {
                event.reply('debug-error', (error as { message: string }).message);
            });
        } else {
            event.reply('debug-error', '调试器未运行');
        }
    });

    ipcMain.on('debug-collapse-variable', (event, variableName, options: { [key: string]: unknown } = {}) => {
        if (gdbDebugger && gdbDebugger?.isRunning) {
            (gdbDebugger.collapseVariable as (v: unknown, o: unknown) => Promise<unknown>)(variableName, options).then(() => {
                event.reply('debug-output', { message: `已折叠变量: ${variableName}`, type: 'info' });
                broadcastCurrentVariablesSnapshot(event);
            }).catch((error: unknown) => {
                event.reply('debug-error', (error as { message: string }).message);
            });
        } else {
            event.reply('debug-error', '调试器未运行');
        }
    });

    ipcMain.handle('get-current-file', () => {
        return currentOpenFile;
    });

    ipcMain.handle('get-breakpoints', () => {
        return Array.from(breakpoints.entries());
    });

    ipcMain.on('open-file-dialog', () => {
        openFile();
    });

    ipcMain.on('open-folder-dialog', () => {
        openFolder();
    });

    ipcMain.on('save-file', (event, filePath, content) => {
        try {
            if (!filePath || typeof filePath !== 'string') {
                throw new Error('无效的文件路径');
            }
            if (/^cloud:/i.test(filePath)) {
                throw new Error('云端文件不支持本地保存');
            }
            assertWriteAllowed(filePath);
            const writeResult = writeUtf8FileIfChanged(filePath, content);
            if (writeResult.changed) {
                markLocalSave(filePath, { exists: true, fingerprint: writeResult.fingerprint, mtimeMs: writeResult.mtimeMs });
                logInfo('文件保存成功(事件):', filePath);
            } else {
                logInfo('文件内容未变化，跳过写入(事件):', filePath);
            }
            try { event.reply('file-saved', filePath, null); } catch (_) { }
            try { if (mainWindow && !mainWindow?.isDestroyed()) mainWindow?.webContents.send('file-saved', filePath); } catch (_) { }
        } catch (error) {
            logError('保存文件失败(事件):', error);
            try { event.reply('file-saved', filePath || '', (error as { message?: string } | null | undefined)?.message || String(error)); } catch (_) { }
        }
    });

    ipcMain.on('save-file-as', (event, content) => {
        saveAsFile();
    });

    const tempDir = path.join(os.homedir(), '.oicpp', 'codeTemp');
    if (!fs.existsSync(tempDir)) {
        fs.mkdirSync(tempDir, { recursive: true });
    }

    ipcMain.handle('save-temp-file', async (event, filePath, content) => {
        try {
            const rawName = String(filePath || '');
            const safeName = path.basename(rawName);
            if (!safeName || safeName === '.' || safeName === '..' || /[\\/]/.test(rawName)) {
                throw new Error('非法临时文件名');
            }
            const tempRoot = path.join(os.homedir(), '.oicpp', 'codeTemp');
            const tempPath = path.join(tempRoot, safeName);
            if (!isSameOrWithin(tempPath, tempRoot)) {
                throw new Error('非法临时文件路径');
            }
            if (!fs.existsSync(tempRoot)) {
                fs.mkdirSync(tempRoot, { recursive: true });
            }

            fs.writeFileSync(tempPath, content, 'utf8');
            logInfo('临时文件保存成功:', tempPath);
            return tempPath; // 返回完整的文件路径
        } catch (error) {
            logError('保存临时文件失败:', error);
            throw error;
        }
    });

    ipcMain.handle('save-binary-temp-file', async (_event, fileName, base64Data) => {
        try {
            if (!base64Data || typeof base64Data !== 'string') {
                throw new Error('缺少文件数据');
            }
            const tempDirPath = path.join(os.homedir(), '.oicpp', 'codeTemp');
            if (!fs.existsSync(tempDirPath)) {
                fs.mkdirSync(tempDirPath, { recursive: true });
            }
            const safeName = fileName ? path.basename(fileName) : `temp-${Date.now()}.bin`;
            let targetPath = path.join(tempDirPath, safeName);
            if (fs.existsSync(targetPath)) {
                targetPath = getUniquePath(tempDirPath, safeName);
            }
            const buffer = Buffer.from(base64Data, 'base64');
            fs.writeFileSync(targetPath, buffer);
            logInfo('二进制临时文件保存成功:', targetPath);
            return targetPath;
        } catch (error) {
            logError('保存二进制临时文件失败:', error);
            throw error;
        }
    });

    ipcMain.handle('load-temp-file', async (event, filePath) => {
        try {
            const tempPath = resolveTempPath(filePath);
            if (!tempPath) {
                throw new Error('拒绝读取临时目录之外的文件');
            }
            if (fs.existsSync(tempPath)) {
                const content = fs.readFileSync(tempPath, 'utf8');
                logInfo('临时文件加载成功:', tempPath);
                return content;
            } else {
                logInfo('临时文件不存在:', tempPath);
                return null;
            }
        } catch (error) {
            logError('加载临时文件失败:', error);
            throw error;
        }
    });

    ipcMain.handle('delete-temp-file', async (event, filePath) => {
        try {
            const tempPath = resolveTempPath(filePath);
            if (!tempPath) {
                throw new Error('拒绝删除临时目录之外的文件');
            }

            if (fs.existsSync(tempPath)) {
                fs.unlinkSync(tempPath);
            } else {
                logInfo('临时文件不存在，无需删除:', tempPath);
            }
            return true;
        } catch (error) {
            logError('删除临时文件失败:', error);
            throw error;
        }
    });

    ipcMain.handle('save-file', async (event, filePath, content) => {
        try {
            if (!filePath || typeof filePath !== 'string') {
                throw new Error('无效的文件路径');
            }
            if (/^cloud:/i.test(filePath)) {
                throw new Error('云端文件不支持本地保存');
            }
            assertWriteAllowed(filePath);
            const writeResult = writeUtf8FileIfChanged(filePath, content);
            if (writeResult.changed) {
                markLocalSave(filePath, { exists: true, fingerprint: writeResult.fingerprint, mtimeMs: writeResult.mtimeMs });
                logInfo('文件保存成功:', filePath);
            } else {
                logInfo('文件内容未变化，跳过写入:', filePath);
            }
            try { if (mainWindow && !mainWindow?.isDestroyed()) mainWindow?.webContents.send('file-saved', filePath); } catch (_) { }
            return true;
        } catch (error) {
            logError('保存文件失败:', error);
            throw error;
        }
    });

    ipcMain.handle('save-as-file', async (event, content) => {
        try {
            const result = await dialog.showSaveDialog(mainWindow as BrowserWindow, {
                title: '另存为',
                defaultPath: 'untitled.cpp',
                filters: [
                    { name: 'C++ Files', extensions: ['cpp', 'cc', 'cxx', 'c++'] },
                    { name: 'C Files', extensions: ['c'] },
                    { name: 'Header Files', extensions: ['h', 'hpp', 'hxx'] },
                    { name: 'All Files', extensions: ['*'] }
                ]
            });

            if (!result.canceled && result.filePath) {
                const writeResult = writeUtf8FileIfChanged(result.filePath, content);
                if (writeResult.changed) {
                    markLocalSave(result.filePath, { exists: true, fingerprint: writeResult.fingerprint, mtimeMs: writeResult.mtimeMs });
                    logInfo('文件另存为成功:', result.filePath);
                } else {
                    logInfo('文件内容未变化，另存为目标无需重写:', result.filePath);
                }
                try { if (mainWindow && !mainWindow?.isDestroyed()) mainWindow?.webContents.send('file-saved', result.filePath); } catch (_) { }
                return result.filePath;
            }
            return null;
        } catch (error) {
            logError('另存为文件失败:', error);
            throw error;
        }
    });

    ipcMain.on('read-directory', async (event, dirPath) => {
        try {
            const items = await readDirectory(dirPath);
            event.reply('directory-read', dirPath, items);
        } catch (error) {
            logError('读取目录失败 (event):', error);
            event.reply('directory-read-error', dirPath, (error as Error).message);
        }
    });
    ipcMain.handle('read-directory', async (event, dirPath) => {
        try {
            return await readDirectory(dirPath);
        } catch (error) {
            logError('读取目录失败 (invoke):', error);
            throw error;
        }
    });

    ipcMain.handle('read-file-content', async (event, filePath) => {
        try {
            const content = await readFileContent(filePath);
            return content;
        } catch (error) {
            logError('读取文件失败:', error);
            throw error;
        }
    });

    ipcMain.handle('read-zip-text-files', async (event, zipPath) => {
        let zip: { entries(): Promise<Record<string, unknown>>; close(): void; extract(entry: string, outPath: string, callback: (err?: unknown) => void): void; entryData(entry: string): Promise<Buffer> } | null = null;
        try {
            if (!zipPath || typeof zipPath !== 'string') {
                return { success: false, error: '无效的压缩包路径' };
            }
            if (!fs.existsSync(zipPath)) {
                return { success: false, error: '压缩包不存在' };
            }

            zip = new StreamZip.async({ file: zipPath });
            const entries = await zip.entries() as Record<string, { isDirectory: boolean; size: number }>;
            const allowedExts = new Set(['.in', '.out', '.ans', '.txt', '.input', '.output']);
            const files: { path: string; entryName?: string; content: string; sizeBytes: number; isLargeEntry?: boolean }[] = [];
            // 超过 8MB 的样例不再整体读入内存（20MB 的 .in 会把 IPC 和渲染进程拖垮），
            // 但也不能像旧实现那样直接 continue：被丢掉的条目会让大样例永远配对不上
            // （issue #551：bean3.in 20MB + bean3.out，结果只识别到 2 组）。
            // 这里改为返回条目元数据，由渲染进程按需调用 extract-zip-entry 解压到磁盘。
            const MAX_TEXT_ENTRY_BYTES = 8 * 1024 * 1024;
            const MAX_ENTRY_BYTES = 512 * 1024 * 1024;
            const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
            const MAX_ENTRIES = 10000;
            let totalBytes = 0;
            let entryCount = 0;

            for (const [entryName, entry] of Object.entries(entries)) {
                if (!entry || entry.isDirectory) continue;
                entryCount += 1;
                if (entryCount > MAX_ENTRIES) {
                    return { success: false, error: '压缩包条目过多' };
                }

                const normalizedEntryName = String(entryName || '').replace(/\\/g, '/');
                if (!normalizedEntryName || normalizedEntryName.includes('__MACOSX/')) continue;

                const baseName = path.basename(normalizedEntryName);
                if (!baseName || baseName.startsWith('.')) continue;

                const ext = path.extname(baseName).toLowerCase();
                if (!allowedExts.has(ext)) continue;

                const declaredSize = Number.isFinite(entry?.size) ? Math.max(0, Number(entry.size)) : 0;
                if (declaredSize > MAX_ENTRY_BYTES) continue;
                if (declaredSize > MAX_TEXT_ENTRY_BYTES) {
                    // 大样例只回传元数据，避免几十 MB 的字符串经由 IPC 进入渲染进程。
                    files.push({
                        path: normalizedEntryName,
                        entryName,
                        content: '',
                        sizeBytes: declaredSize,
                        isLargeEntry: true
                    });
                    continue;
                }
                totalBytes += declaredSize;
                if (totalBytes > MAX_TOTAL_BYTES) {
                    return { success: false, error: '压缩包内文本文件总大小超过限制' };
                }

                let content = '';
                try {
                    const buffer = await zip.entryData(entryName);
                    const encoding = detectEncoding(buffer);
                    if (encoding === 'utf8') {
                        content = buffer.toString('utf8');
                    } else {
                        const iconv = require('iconv-lite') as { encode: (s: string, encoding: string) => Buffer; decode: (buffer: Buffer, encoding: string) => string };
                        content = iconv.decode(buffer, 'gbk');
                    }
                } catch (decodeError) {
                    try {
                        const buffer = await zip.entryData(entryName);
                        content = buffer.toString('utf8');
                    } catch (_) {
                        continue;
                    }
                }

                files.push({
                    path: normalizedEntryName,
                    content,
                    sizeBytes: Number.isFinite(entry?.size) ? Math.max(0, Number(entry.size)) : Buffer.byteLength(content || '', 'utf8')
                });
            }

            return { success: true, files };
        } catch (error) {
            logError('读取压缩包样例失败:', error);
            return { success: false, error: (error as Error).message || '读取压缩包失败' };
        } finally {
            if (zip) {
                try { await zip.close(); } catch (_) { }
            }
        }
    });

    // 把压缩包内的大样例条目直接解压到工作区（按字节原样写出，不做文本解码）。
    ipcMain.handle('extract-zip-entry', async (event, zipPath, entryName, targetPath) => {
        let zip: { entries(): Promise<Record<string, unknown>>; close(): void; extract(entry: string, outPath: string, callback: (err?: unknown) => void): void; entryData(entry: string): Promise<Buffer> } | null = null;
        try {
            if (!zipPath || typeof zipPath !== 'string' || !fs.existsSync(zipPath)) {
                return { success: false, error: '压缩包不存在' };
            }
            if (!entryName || typeof entryName !== 'string' || !targetPath || typeof targetPath !== 'string') {
                return { success: false, error: '无效的压缩包条目或目标路径' };
            }

            await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
            const zipInstance = new StreamZip.async({ file: zipPath });
            zip = zipInstance;
            await zipInstance.extract(entryName, targetPath);
            return { success: true, filePath: targetPath };
        } catch (error) {
            logError('解压压缩包条目失败:', error);
            return { success: false, error: (error as Error).message || '解压失败' };
        } finally {
            if (zip) {
                try { await zip.close(); } catch (_) { }
            }
        }
    });

    ipcMain.handle('watch-file', async (event, filePath) => {
        const normalized = normalizeWatchKey(filePath);
        if (!normalized) {
            return { success: false, error: 'invalid-path' };
        }

        if (!fs.existsSync(normalized.resolved)) {
            return { success: false, error: 'not-found' };
        }

        let entry = fileWatchRegistry.get(normalized.key);
        let created = false;
        if (!entry) {
            if (fileWatchRegistry.size >= MAX_ACTIVE_FILE_WATCHERS) {
                // External-change prompts are optional. Keeping the main process
                // responsive is more important than opening an unbounded number
                // of native handles when a workspace contains hundreds of tabs.
                try { logger.logwarn('[FileWatch] 已达到监听上限，跳过额外文件监听', { limit: MAX_ACTIVE_FILE_WATCHERS, filePath: normalized.resolved }); } catch (_) { }
                return { success: true, reason: 'limit-reached' };
            }
            try {
                const watcher = fs.watch(normalized.resolved, { persistent: false }, (eventType) => {
                    try {
                        scheduleWatcherEvent(normalized.key, eventType);
                    } catch (error) {
                        try { logger.logwarn('[FileWatch] 事件处理失败', { filePath: normalized.resolved, error: (error as { message?: string } | null | undefined)?.message || String(error) }); } catch (_) { }
                    }
                });
                watcher.on('error', (error) => {
                    try { logger.logwarn('[FileWatch] 监听出错', { filePath: normalized.resolved, error: (error as { message?: string } | null | undefined)?.message || String(error) }); } catch (_) { }
                });
                let initialFingerprint: string | null = null;
                try {
                    const initialContent = await fs.promises.readFile(normalized.resolved, 'utf8');
                    initialFingerprint = buildContentFingerprint(initialContent);
                } catch (_) { }
                entry = {
                    key: normalized.key,
                    resolvedPath: normalized.resolved,
                    watcher,
                    subscribers: new Map(),
                    lastLocalSave: 0,
                    lastEventSignature: null,
                    lastObservedMtime: null,
                    lastKnownExists: true,
                    lastKnownFingerprint: initialFingerprint,
                    pendingEventType: null,
                    eventTimer: null
                };
                fileWatchRegistry.set(normalized.key, entry as FileWatchEntry);
                created = true;
            } catch (error) {
                try { logger.logwarn('[FileWatch] 创建监听失败', { filePath: normalized.resolved, error: (error as { message?: string } | null | undefined)?.message || String(error) }); } catch (_) { }
                return { success: false, error: (error as { message?: string } | null | undefined)?.message || String(error) };
            }
        } else {
            entry.resolvedPath = normalized.resolved;
        }

        const contentsId = String(event.sender.id);
        const info = entry.subscribers.get(contentsId) || { count: 0 };
        info.count += 1;
        entry.subscribers.set(contentsId, info);

        return { success: true, reason: created ? 'started' : 'updated' };
    });

    ipcMain.handle('unwatch-file', async (event, filePath) => {
        const normalized = normalizeWatchKey(filePath);
        if (!normalized) {
            return { success: false, error: 'invalid-path' };
        }

        const entry = fileWatchRegistry.get(normalized.key);
        if (!entry) {
            return { success: true };
        }

        const contentsId = String(event.sender.id);
        if (entry.subscribers.has(contentsId)) {
            const info = entry.subscribers.get(contentsId);
            if (info && info.count > 1) {
                info.count -= 1;
                entry.subscribers.set(contentsId, info);
            } else {
                entry.subscribers.delete(contentsId);
            }
        }

        if (getSubscriberCount(entry) === 0) {
            disposeWatcher(entry as { eventTimer?: NodeJS.Timeout; watcher?: { close: () => void } }, normalized.key);
        }

        return { success: true };
    });

    ipcMain.handle('read-file-buffer', async (_event, filePath) => {
        try {
            const normalizedPath = normalizeDroppedPath(filePath);
            if (!normalizedPath) {
                throw new Error('缺少文件路径');
            }
            if (!fs.existsSync(normalizedPath)) {
                throw new Error('文件不存在');
            }
            const stat = fs.statSync(normalizedPath);
            if (!stat.isFile()) {
                throw new Error('目标不是文件');
            }
            const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
            if (stat.size > MAX_BUFFER_BYTES) {
                throw new Error('文件过大，无法读取（限制 32MB）');
            }
            const buffer = fs.readFileSync(normalizedPath);
            return buffer.toString('base64');
        } catch (error) {
            logError('读取二进制文件失败:', error);
            throw error;
        }
    });

    ipcMain.handle('walk-directory', async (event, dirPath, options: { [key: string]: unknown } = {}) => {
        const {
            includeExts = ['.cpp', '.c', '.h', '.hpp', '.cc', '.cxx', '.txt', '.md', '.json', '.in', '.out', '.ans', '.py'],
            excludeGlobs = ['node_modules', '.git', '.oicpp', '.vscode', '.dsym'],
            maxFiles = 5000
        } = (options || {}) as { includeExts?: string[]; excludeGlobs?: string[]; maxFiles?: number };
        const effectiveMaxFiles = Math.max(1, Math.min(Number(maxFiles) || 5000, 20000));

        const results = [] as unknown[];
        try {
            const shouldExclude = (name: string) => {
                const lower = name.toLowerCase();
                if (lower.endsWith('.dsym')) return true; // 强制忽略 *.dSYM 目录
                return excludeGlobs.some(g => lower.includes(g.toLowerCase()));
            };
            const walk = (p: string, depth = 0) => {
                if (results.length >= effectiveMaxFiles) return;
                if (depth > 32) return;
                let entries: fs.Dirent[] = [];
                try { entries = fs.readdirSync(p, { withFileTypes: true }); } catch { return; }
                for (const entry of entries) {
                    if (results.length >= effectiveMaxFiles) break;
                    const full = path.join(p, entry.name);
                    if (entry.name.startsWith('.') || shouldExclude(full)) continue;
                    try {
                        if (entry.isDirectory()) {
                            walk(full, depth + 1);
                        } else if (entry.isFile()) {
                            const ext = path.extname(entry.name).toLowerCase();
                            if (includeExts.length === 0 || includeExts.includes(ext) || !ext) {
                                results.push({ name: entry.name, path: full, ext });
                            }
                        }
                    } catch (_) { }
                }
            };
            walk(dirPath);
            return { success: true, files: results };
        } catch (error) {
            try { logError('[walk-directory] 失败:', error); } catch (_) { }
            return { success: false, error: (error as { message?: string } | null | undefined)?.message || String(error) };
        }
    });

    ipcMain.on('rename-file', async (event, oldPath, newName) => {
        let previousWatchStates = [] as unknown[];
        try {
            // Validate the new file name
            const validation = validateFileName(newName);
            if (!validation.valid) {
                event.reply('file-renamed', oldPath, null, validation.error);
                logWarn('文件重命名失败 - 非法名称:', newName, '-', validation.error);
                return;
            }

            const dir = path.dirname(oldPath);
            let newPath = path.join(dir, newName);
            assertWriteAllowed(oldPath);
            assertWriteAllowed(newPath);
            if (fs.existsSync(newPath)) {
                newPath = getUniquePath(dir, newName);
            }

            previousWatchStates = markLocalDeletion(oldPath);
            fs.renameSync(oldPath, newPath);
            event.reply('file-renamed', oldPath, newPath, null);
            logInfo('文件重命名成功:', oldPath, '->', newPath);
        } catch (error) {
            restoreFileWatchStates(previousWatchStates);
            logError('重命名文件失败:', error);
            event.reply('file-renamed', oldPath, null, (error as Error).message);
        }
    });

    ipcMain.on('delete-file', async (event, filePath) => {
        let previousWatchStates = [] as unknown[];
        try {
            assertWriteAllowed(filePath);
            const stat = fs.statSync(filePath);
            previousWatchStates = markLocalDeletion(filePath);
            if (stat.isDirectory()) {
                fs.rmSync(filePath, { recursive: true, force: true });
            } else {
                fs.unlinkSync(filePath);
            }
            event.reply('file-deleted', filePath, null);
        } catch (error) {
            restoreFileWatchStates(previousWatchStates);
            logError('删除文件失败:', error);
            event.reply('file-deleted', filePath, (error as Error).message);
        }
    });

    ipcMain.on('create-file', async (event, filePath, content = '') => {
        try {
            // Validate the file name
            const fileName = path.basename(filePath);
            const validation = validateFileName(fileName);
            if (!validation.valid) {
                event.reply('file-created', filePath, validation.error);
                logWarn('文件创建失败 - 非法名称:', fileName, '-', validation.error);
                return;
            }

            const dir = path.dirname(filePath);
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }

            assertWriteAllowed(filePath);
            if (fs.existsSync(filePath)) {
                const base = path.basename(filePath);
                const parent = path.dirname(filePath);
                filePath = getUniquePath(parent, base);
            }

            markLocalSave(filePath);
            fs.writeFileSync(filePath, content, 'utf8');
            event.reply('file-created', filePath, null);
            logInfo('文件创建成功:', filePath);
        } catch (error) {
            logError('创建文件失败:', error);
            event.reply('file-created', filePath, (error as Error).message);
        }
    });

    ipcMain.handle('create-file', async (_event, filePath, content = '') => {
        try {
            if (!filePath || typeof filePath !== 'string') throw new Error('无效文件路径');
            
            // Validate the file name
            const fileName = path.basename(filePath);
            const validation = validateFileName(fileName);
            if (!validation.valid) {
                logWarn('文件创建失败(invoke) - 非法名称:', fileName, '-', validation.error);
                return { success: false, error: validation.error };
            }

            const dir = path.dirname(filePath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            assertWriteAllowed(filePath);
            let finalPath = filePath;
            if (fs.existsSync(finalPath)) {
                finalPath = getUniquePath(path.dirname(finalPath), path.basename(finalPath));
            }
            markLocalSave(finalPath);
            fs.writeFileSync(finalPath, content, 'utf8');
            try { if (mainWindow && !mainWindow?.isDestroyed()) mainWindow?.webContents.send('file-created', finalPath, null); } catch (_) { }
            logInfo('文件创建成功(invoke):', finalPath);
            return { success: true, filePath: finalPath };
        } catch (error) {
            logError('创建文件失败(invoke):', error);
            return { success: false, error: (error as Error).message };
        }
    });

    ipcMain.on('create-folder', async (event, folderPath) => {
        try {
            // Validate the folder name
            const folderName = path.basename(folderPath);
            const validation = validateFileName(folderName);
            if (!validation.valid) {
                event.reply('folder-created', folderPath, validation.error);
                logWarn('文件夹创建失败 - 非法名称:', folderName, '-', validation.error);
                return;
            }

            if (fs.existsSync(folderPath)) {
                const base = path.basename(folderPath);
                const parent = path.dirname(folderPath);
                folderPath = getUniquePath(parent, base);
            }

            assertPathInWorkspace(folderPath, '创建文件夹');
            fs.mkdirSync(folderPath, { recursive: true });
            event.reply('folder-created', folderPath, null);
            logInfo('文件夹创建成功:', folderPath);
        } catch (error) {
            logError('创建文件夹失败:', error);
            event.reply('folder-created', folderPath, (error as Error).message);
        }
    });

    ipcMain.on('paste-file', async (event, sourcePath, targetDir, operation) => {
        let previousWatchStates = [] as unknown[];
        try {
            const fileName = path.basename(sourcePath);
            let targetPath = path.join(targetDir, fileName);

            assertWriteAllowed(sourcePath);
            assertWriteAllowed(targetPath);

            if (fs.existsSync(targetPath)) {
                targetPath = getUniquePath(targetDir, fileName);
            }

            if (operation === 'copy') {
                const stat = fs.statSync(sourcePath);
                if (stat.isDirectory()) {
                    copyDirectorySync(sourcePath, targetPath);
                } else {
                    fs.copyFileSync(sourcePath, targetPath);
                }
            } else if (operation === 'cut') {
                previousWatchStates = markLocalDeletion(sourcePath);
                fs.renameSync(sourcePath, targetPath);
            }

            event.reply('file-pasted', sourcePath, targetPath, operation, null);
            logInfo(`文件${operation === 'copy' ? '复制' : '移动'}成功:`, sourcePath, '->', targetPath);
        } catch (error) {
            restoreFileWatchStates(previousWatchStates);
            logError(`${operation === 'copy' ? '复制' : '移动'}文件失败:`, error);
            event.reply('file-pasted', sourcePath, null, operation, (error as Error).message);
        }
    });


    ipcMain.on('move-file', async (event, sourcePath, targetPath) => {
        let previousWatchStates = [] as unknown[];
        try {
            if (!fs.existsSync(sourcePath)) {
                throw new Error('源文件不存在');
            }

            assertWriteAllowed(sourcePath);
            assertWriteAllowed(targetPath);

            const targetDir = path.dirname(targetPath);
            if (!fs.existsSync(targetDir)) {
                fs.mkdirSync(targetDir, { recursive: true });
            }

            previousWatchStates = markLocalDeletion(sourcePath);
            fs.renameSync(sourcePath, targetPath);

            event.reply('file-moved', sourcePath, targetPath);
            logInfo('文件移动成功:', sourcePath, '->', targetPath);
        } catch (error) {
            restoreFileWatchStates(previousWatchStates);
            logError('移动文件失败:', error);
            event.reply('file-move-error', sourcePath, (error as Error).message);
        }
    });


    ipcMain.handle('export-settings', async () => {
        try {
            const result = await dialog.showSaveDialog(mainWindow as BrowserWindow, {
                title: '导出设置',
                defaultPath: 'oicpp-settings.json',
                filters: [
                    { name: 'JSON文件', extensions: ['json'] },
                    { name: '所有文件', extensions: ['*'] }
                ]
            });

            if (!result.canceled && result.filePath) {
                fs.writeFileSync(result.filePath, JSON.stringify(settings, null, 2), 'utf8');
                return { success: true, filePath: result.filePath };
            }

            return { success: false, message: '用户取消操作' };
        } catch (error) {
            logError('导出设置失败:', error);
            return { success: false, error: (error as Error).message };
        }
    });

    ipcMain.handle('import-settings', async () => {
        try {
            const result = await dialog.showOpenDialog(mainWindow as BrowserWindow, {
                title: '导入设置',
                filters: [
                    { name: 'JSON文件', extensions: ['json'] },
                    { name: '所有文件', extensions: ['*'] }
                ],
                properties: ['openFile']
            });

            if (!result.canceled && result.filePaths.length > 0) {
                const filePath = result.filePaths[0];
                const importedSettings = JSON.parse(fs.readFileSync(filePath, 'utf8'));

                const defaultSettings = getDefaultSettings();
                settings = mergeSettings(defaultSettings, importedSettings);

                saveSettings();

                if (mainWindow) {
                    mainWindow?.webContents.send('settings-imported', getPublicSettingsSnapshot());
                }

                return { success: true, settings: getPublicSettingsSnapshot() };
            }

            return { success: false, message: '用户取消操作' };
        } catch (error) {
            logError('导入设置失败:', error);
            return { success: false, error: (error as Error).message };
        }
    });

    ipcMain.handle('relaunch-app', () => {
        app.relaunch();
        app.exit();
    });

    ipcMain.handle('compile-file', async (event, options) => {
        try {
            if (options && typeof options === 'object' && options.outputFile) {
                assertWriteAllowed(options.outputFile);
            }
            const result = await compileFile(options);
            return result;
        } catch (error) {
            throw error;
        }
    });

    ipcMain.handle('run-executable', async (event, options) => {
        try {
            if (options && typeof options === 'object') {
                assertExecutableAllowed(options.executablePath);
            }
            const result = await runExecutable(options);
            if (result && typeof result === 'object') {
                return result;
            }
            return { success: true };
        } catch (error) {
            throw error;
        }
    });

    ipcMain.handle('run-program', async (event, executablePathOrOptions, input, timeLimit, memoryLimit) => {


        let executablePath, args = [], workingDirectory = null;
        let skipPreKill = false;
        if (typeof executablePathOrOptions === 'object' && executablePathOrOptions && executablePathOrOptions.executablePath) {
            executablePath = executablePathOrOptions.executablePath;
            args = executablePathOrOptions.args || [];
            workingDirectory = executablePathOrOptions.workingDirectory;
            skipPreKill = !!executablePathOrOptions.skipPreKill;
            if (executablePathOrOptions.memoryLimit !== undefined) {
                memoryLimit = executablePathOrOptions.memoryLimit;
            }
        } else {
            executablePath = executablePathOrOptions;
        }

        assertExecutableAllowed(executablePath);

        const compilerPath = settings.compilerPath || '';
        let runtimeEnv = { ...process.env };

        if (compilerPath && fs.existsSync(compilerPath)) {
            const compilerDir = path.dirname(compilerPath);
            const compilerRoot = path.dirname(compilerDir);

            let mingwBinPaths = [
                compilerDir,
                path.join(compilerRoot, 'bin'),
                path.join(compilerRoot, 'mingw64', 'bin'),
                path.join(compilerRoot, 'mingw32', 'bin')
            ];

            mingwBinPaths = mingwBinPaths.filter(p => fs.existsSync(p));

            if (mingwBinPaths.length > 0) {
                const envPath = [...mingwBinPaths, process.env.PATH].join(path.delimiter);
                runtimeEnv.PATH = envPath;
                logInfo('[运行时环境] 已添加编译器路径到PATH，路径数量:', mingwBinPaths.length);
            }
        }

        function decodeBufferAuto(buffer: Buffer | null | undefined) {
            if (!buffer || buffer.length === 0) return '';
            try {
                const encoding = detectEncoding(buffer);
                if (encoding === 'utf8') return buffer.toString('utf8');
            } catch (_) { }
            try {
                const iconv = require('iconv-lite') as { encode: (s: string, encoding: string) => Buffer; decode: (buffer: Buffer, encoding: string) => string };
                return iconv.decode(buffer, 'gbk');
            } catch (_) {
                return buffer.toString('utf8');
            }
        }

        try {
            if (!skipPreKill && process.platform === 'win32') {
                const target = typeof executablePath === 'string' ? executablePath : '';
                if (target) {
                    await killByExePathWindows(path.resolve(target));
                    await killConsolePauserForTargetWindows(path.resolve(target));
                }
            }
        } catch (_) { }

        try {
            logInfo('[运行程序][准备]', {
                exec: typeof executablePath === 'string' ? executablePath : String(executablePath),
                args,
                cwd: workingDirectory || null,
                timeLimitMs: Number(timeLimit) || 0,
                memoryLimitMb: Number(memoryLimit) || 0,
                inputBytes: input ? Buffer.byteLength(input, 'utf8') : 0
            });
        } catch (_) { }

        return new Promise((resolve) => {
            let childProcess;

            if (executablePath.startsWith('cmd /c ')) {
                const actualCommand = executablePath.substring(7); // 去掉"cmd /c "
                childProcess = spawn('cmd', ['/c', actualCommand], {
                    stdio: ['pipe', 'pipe', 'pipe'],
                    env: runtimeEnv,
                    shell: true,
                    cwd: workingDirectory,
                    detached: process.platform !== 'win32'
                });
            } else if (Array.isArray(args) && args.length > 0) {
                childProcess = spawn(executablePath, args, {
                    stdio: ['pipe', 'pipe', 'pipe'],
                    env: runtimeEnv,
                    shell: false, // SPJ不需要shell
                    cwd: workingDirectory,
                    detached: process.platform !== 'win32'
                });
            } else {
                const absoluteExePath = path.resolve(executablePath);
                childProcess = spawn(absoluteExePath, [], {
                    stdio: ['pipe', 'pipe', 'pipe'],
                    env: runtimeEnv,
                    cwd: workingDirectory,
                    detached: process.platform !== 'win32'
                });
            }

            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];
            const OUTPUT_LIMIT_BYTES = 256 * 1024 * 1024;
            const limitLabel = `${Math.floor(OUTPUT_LIMIT_BYTES / (1024 * 1024))} MB`;
            let combinedOutputBytes = 0;
            let observedOutputBytes = 0;
            let outputLimitExceeded = false;
            let outputLimitTriggered = false;
            let peakMemoryBytes = 0;
            let memoryLimitExceeded = false;
            let memoryLimitTriggered = false;
            let memoryTimer: NodeJS.Timeout | null = null;
            let memorySamplePromise: Promise<unknown> | null = null;
            let timeout = false;
            let startTime: number | null = null;

            const parsedMemoryLimit = Number(memoryLimit);
            const effectiveMemoryLimitMb = Number.isFinite(parsedMemoryLimit) && parsedMemoryLimit > 0
                ? parsedMemoryLimit
                : 0;
            const memoryLimitBytes = effectiveMemoryLimitMb > 0
                ? effectiveMemoryLimitMb * 1024 * 1024
                : 0;

            const readMemoryBytes = () => new Promise((resolve) => {
                const pid = childProcess?.pid;
                if (!pid) return resolve(0);
                if (process.platform === 'linux') {
                    fs.readFile(`/proc/${pid}/status`, 'utf8', (error, content) => {
                        if (error) return resolve(0);
                        const match = content.match(/^VmRSS:\s+(\d+)\s+kB$/m);
                        resolve(match ? Number(match[1]) * 1024 : 0);
                    });
                    return;
                }
                if (process.platform === 'win32') {
                    const tasklist = spawn('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true });
                    let output = '';
                    tasklist.stdout.on('data', chunk => { output += chunk.toString(); });
                    tasklist.on('close', () => {
                        const match = output.match(/"([\d,.]+)\s*K"/i);
                        resolve(match ? Number(match[1].replace(/[^\d]/g, '')) * 1024 : 0);
                    });
                    tasklist.on('error', () => resolve(0));
                    return;
                }
                const ps = spawn('ps', ['-o', 'rss=', '-p', String(pid)]);
                let output = '';
                ps.stdout.on('data', chunk => { output += chunk.toString(); });
                ps.on('close', () => resolve((Number(output.trim()) || 0) * 1024));
                ps.on('error', () => resolve(0));
            });

            const sampleMemory = () => {
                if (memorySamplePromise) {
                    return memorySamplePromise;
                }
                memorySamplePromise = (readMemoryBytes() as Promise<number>)
                    .then((bytes) => {
                        peakMemoryBytes = Math.max(peakMemoryBytes, bytes);
                        if (memoryLimitBytes > 0 && bytes > memoryLimitBytes && !memoryLimitTriggered) {
                            memoryLimitTriggered = true;
                            memoryLimitExceeded = true;
                            if (tleTimer) {
                                clearTimeout(tleTimer);
                            }
                            if (killTimer) {
                                clearTimeout(killTimer);
                            }
                            try {
                                logWarn('[运行程序][MLE触发]', {
                                    limitBytes: memoryLimitBytes,
                                    observedBytes: bytes
                                });
                            } catch (_) { }
                            try {
                                if (childProcess && !childProcess.killed) {
                                    killProcessTree(childProcess, 'SIGKILL');
                                }
                            } catch (e: unknown) {
                                logError('[主进程-程序调试] 终止进程(内存限制)出错:', (e as { message?: string } | null | undefined)?.message || String(e));
                            }
                        }
                    })
                    .finally(() => {
                        memorySamplePromise = null;
                    });
                return memorySamplePromise;
            };

            let effectiveTimeLimit = Number(timeLimit);
            const useTimeouts = Number.isFinite(effectiveTimeLimit) && effectiveTimeLimit > 0;
            if (!useTimeouts) {
                effectiveTimeLimit = 0;
            }

            const tleTimer: NodeJS.Timeout | null = useTimeouts ? setTimeout(() => {
                timeout = true;
                try { logWarn('[运行程序][超时触发]', { limitMs: effectiveTimeLimit }); } catch (_) { }
            }, effectiveTimeLimit) : null;

            const killTimer: NodeJS.Timeout | null = useTimeouts ? setTimeout(() => {
                try {
                    if (childProcess && !childProcess.killed) {
                        killProcessTree(childProcess, 'SIGKILL');
                    }
                } catch (e: unknown) {
                    logError('[主进程-程序调试] 尝试终止进程时出错:', (e as Error).message);
                }
            }, Math.floor(effectiveTimeLimit * 1.1)) : null; // 110%时杀进程

            const handleOutputLimit = (streamName: string) => {
                if (outputLimitTriggered || memoryLimitExceeded) {
                    return;
                }
                outputLimitTriggered = true;
                timeout = false;
                if (tleTimer) {
                    clearTimeout(tleTimer);
                }
                if (killTimer) {
                    clearTimeout(killTimer);
                }
                try {
                    logWarn('[运行程序][OLE触发]', { limitBytes: OUTPUT_LIMIT_BYTES, stream: streamName });
                } catch (_) { }
                try {
                    if (childProcess && !childProcess.killed) {
                        killProcessTree(childProcess, 'SIGKILL');
                    }
                } catch (e: unknown) {
                    logError('[主进程-程序调试] 终止进程(输出限制)出错:', (e as { message?: string } | null | undefined)?.message || String(e));
                }
            };

            const pushChunkWithLimit = (chunk: Buffer | string | null | undefined, target: unknown[], streamName: string) => {
                if (chunk == null) {
                    return;
                }
                const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                observedOutputBytes += buffer.length;
                if (outputLimitExceeded) {
                    return;
                }
                const available = OUTPUT_LIMIT_BYTES - combinedOutputBytes;
                if (available <= 0) {
                    outputLimitExceeded = true;
                    handleOutputLimit(streamName);
                    return;
                }
                if (buffer.length <= available) {
                    target.push(buffer);
                    combinedOutputBytes += buffer.length;
                    return;
                }
                if (available > 0) {
                    target.push(buffer.slice(0, available));
                    combinedOutputBytes += available;
                }
                outputLimitExceeded = true;
                handleOutputLimit(streamName);
            };

            childProcess.on('spawn', () => {
                startTime = performance.now();
                sampleMemory();
                memoryTimer = setInterval(sampleMemory, 200);
                try { logInfo('[运行程序][启动] 子进程已启动'); } catch (_) { }
            });

            childProcess.stdout.on('data', (data) => {
                pushChunkWithLimit(data, stdoutChunks, 'stdout');
            });

            childProcess.stderr.on('data', (data) => {
                pushChunkWithLimit(data, stderrChunks, 'stderr');
            });

            childProcess.on('close', async (code) => {
                if (tleTimer) clearTimeout(tleTimer);
                if (killTimer) clearTimeout(killTimer);
                if (memoryTimer) clearInterval(memoryTimer);
                if (memorySamplePromise) {
                    try { await memorySamplePromise; } catch (_) { }
                }
                const endTime = performance.now();

                let executionTime = 0;
                if (startTime !== null) {
                    executionTime = Math.round(endTime - startTime);
                } else if (useTimeouts && timeout) {
                    executionTime = effectiveTimeLimit;
                }
                const stdoutBuf = Buffer.concat(stdoutChunks);
                const stderrBuf = Buffer.concat(stderrChunks);
                const output = decodeBufferAuto(stdoutBuf);
                const errorOutput = decodeBufferAuto(stderrBuf);

                let finalOutput = '';
                if (code !== 0 && code !== null) {
                    finalOutput = errorOutput || output || `程序异常退出，退出码: ${code}`;
                } else if (code === null) {
                    finalOutput = errorOutput || output || '程序被强制终止或异常退出';
                } else {
                    finalOutput = output;
                }

                if (outputLimitExceeded) {
                    const notice = `输出超过限制 (${limitLabel})，程序已被终止。`;
                    if (finalOutput) {
                        finalOutput = finalOutput.endsWith('\n') ? `${finalOutput}${notice}` : `${finalOutput}\n${notice}`;
                    } else {
                        finalOutput = notice;
                    }
                }
                if (memoryLimitExceeded) {
                    const notice = '内存超过限制 (' + effectiveMemoryLimitMb + ' MB)，程序已被终止。';
                    if (finalOutput) {
                        finalOutput = finalOutput.endsWith('\n') ? finalOutput + notice : finalOutput + '\n' + notice;
                    } else {
                        finalOutput = notice;
                    }
                }

                const effectiveExitCode = outputLimitExceeded ? (code ?? -3) : code;
                const measuredTime = useTimeouts ? Math.max(0, Math.min(executionTime, effectiveTimeLimit + 100)) : Math.max(0, executionTime);
                const timedOut = outputLimitExceeded ? false : (useTimeouts ? timeout : false);

                const result = {
                    output: finalOutput,
                    time: measuredTime,
                    timeout: timedOut,
                    exitCode: effectiveExitCode,
                    stdout: output,
                    stderr: errorOutput,
                    outputLimitExceeded,
                    memoryLimitExceeded,
                    memoryLimitBytes,
                    memoryBytes: peakMemoryBytes,
                    outputLimitBytes: OUTPUT_LIMIT_BYTES,
                    capturedOutputBytes: combinedOutputBytes,
                    observedOutputBytes
                };

                try {
                    const sizes = {
                        stdoutBytes: Buffer.byteLength(output || '', 'utf8'),
                        stderrBytes: Buffer.byteLength(errorOutput || '', 'utf8'),
                        capturedBytes: combinedOutputBytes,
                        observedBytes: observedOutputBytes
                    };
                    if (outputLimitExceeded) {
                        logWarn('[运行程序][结束][OLE]', { durationMs: result.time, limitBytes: OUTPUT_LIMIT_BYTES, exitCode: effectiveExitCode, ...sizes });
                    } else if (result.timeout) {
                        logWarn('[运行程序][结束][TLE]', { durationMs: result.time, limitMs: effectiveTimeLimit, exitCode: effectiveExitCode, ...sizes });
                    } else if (effectiveExitCode !== 0) {
                        logWarn('[运行程序][结束][RE]', { durationMs: result.time, exitCode: effectiveExitCode, ...sizes });
                    } else {
                        logInfo('[运行程序][结束][OK]', { durationMs: result.time, ...sizes });
                    }
                } catch (_) { }

                resolve(result);
            });

            childProcess.on('error', (error) => {
                if (tleTimer) clearTimeout(tleTimer);
                if (killTimer) clearTimeout(killTimer);

                const errorResult = {
                    output: (error as Error).message,
                    time: 0,
                    timeout: false,
                    exitCode: -1,
                    stdout: '',
                    stderr: (error as Error).message,
                    outputLimitExceeded: false,
                    memoryLimitExceeded: false,
                    memoryLimitBytes,
                    outputLimitBytes: OUTPUT_LIMIT_BYTES,
                    capturedOutputBytes: combinedOutputBytes,
                    observedOutputBytes
                };
                try { logError('[运行程序][异常]', (error as { message?: string } | null | undefined)?.message || String(error)); } catch (_) { }

                resolve(errorResult);
            });

            // 即使传了 args（SPJ 模式），被测程序仍可能需要从 stdin 读取数据。
            if (input !== undefined && input !== null) {
                childProcess.stdin.write(input);
            }
            childProcess.stdin.end();
        });
    });

    ipcMain.handle('run-interactive', async (event, options: { [key: string]: unknown } = {}) => {

        const contestantPath = options?.contestantExecutablePath as string | undefined;
        const graderPath = options?.graderExecutablePath as string | undefined;
        const inputFilePath = options?.inputFilePath as string | undefined;
        const timeLimit = Number(options?.timeLimit);
        const memoryLimit = Number(options?.memoryLimit);
        if (!contestantPath || !graderPath || !inputFilePath || !fs.existsSync(inputFilePath)) {
            throw new Error('交互题运行参数不完整');
        }

        const runtimeEnv = { ...process.env };
        const compilerPath = settings.compilerPath || '';
        if (compilerPath && fs.existsSync(compilerPath)) {
            const compilerDir = path.dirname(compilerPath);
            const compilerRoot = path.dirname(compilerDir);
            const compilerPaths = [
                compilerDir,
                path.join(compilerRoot, 'bin'),
                path.join(compilerRoot, 'mingw64', 'bin'),
                path.join(compilerRoot, 'mingw32', 'bin')
            ].filter(p => fs.existsSync(p));
            if (compilerPaths.length > 0) {
                runtimeEnv.PATH = [...compilerPaths, process.env.PATH].join(path.delimiter);
            }
        }

        const spawnChild = (target: string, args: string[], cwd: string) => spawn(
            path.resolve(target),
            Array.isArray(args) ? args : [],
            {
                stdio: ['pipe', 'pipe', 'pipe'],
                env: {
                    ...runtimeEnv,
                    OICPP_INTERACTIVE_INPUT: inputFilePath,
                    OICPP_CONTESTANT_EXECUTABLE: contestantPath
                },
                cwd: cwd || undefined
            }
        );

        return new Promise((resolve) => {
            let contestant;
            let grader;
            try {
                contestant = spawnChild(
                    contestantPath as string,
                    [],
                    options?.contestantWorkingDirectory as string || path.dirname(path.resolve(contestantPath as string))
                );
                grader = spawnChild(
                    graderPath as string,
                    [inputFilePath],
                    options?.graderWorkingDirectory as string || path.dirname(path.resolve(graderPath as string))
                );
            } catch (error) {
                resolve({
                    output: (error as { message?: string } | null | undefined)?.message || String(error),
                    time: 0,
                    timeout: false,
                    exitCode: -1,
                    contestantExitCode: -1,
                    graderExitCode: -1,
                    stdout: '',
                    stderr: (error as { message?: string } | null | undefined)?.message || String(error),
                    outputLimitExceeded: false,
                    memoryLimitExceeded: false,
                    memoryBytes: 0
                });
                return;
            }

            const contestantOut = [] as Buffer[];
            const contestantErr = [] as Buffer[];
            const graderOut = [] as Buffer[];
            const graderErr = [] as Buffer[];
            const outputLimitBytes = 256 * 1024 * 1024;
            let capturedBytes = 0;
            let observedBytes = 0;
            let outputLimitExceeded = false;
            let memoryLimitExceeded = false;
            let peakMemoryBytes = 0;
            let timeout = false;
            let contestantClosed = false;
            let graderClosed = false;
            let contestantExitCode: number | null = null;
            let graderExitCode: number | null = null;
            let memoryTimer: NodeJS.Timeout | null = null;
            let memoryPromise: Promise<unknown> | null = null;
            let timeoutTimer: NodeJS.Timeout | null = null;
            let killTimer: NodeJS.Timeout | null = null;
            let settled = false;
            let processError = '';
            const startTime = performance.now();

            const closeInput: (stream: { destroyed?: boolean; writableEnded?: boolean; end(): void } | null) => void = stream => {
                try {
                    if (stream && !stream.destroyed && !stream.writableEnded) stream.end();
                } catch (_) { }
            };
            const kill: (child: { killed?: boolean; exitCode?: number | null; kill(signal?: unknown): boolean } | null) => void = child => {
                try {
                    if (child && !child.killed && child.exitCode === null) child.kill('SIGKILL');
                } catch (_) { }
            };
            const terminate = () => {
                closeInput(contestant?.stdin);
                closeInput(grader?.stdin);
                kill(contestant);
                kill(grader);
            };
            const clearTimers = () => {
                if (memoryTimer) clearInterval(memoryTimer);
                if (timeoutTimer) clearTimeout(timeoutTimer);
                if (killTimer) clearTimeout(killTimer);
                memoryTimer = null;
                timeoutTimer = null;
                killTimer = null;
            };

            const readMemory = () => new Promise((done) => {
                const pid = contestant?.pid;
                if (!pid) return done(0);
                if (process.platform === 'linux') {
                    fs.readFile('/proc/' + pid + '/status', 'utf8', (error, content) => {
                        if (error) return done(0);
                        const match = content.match(/^VmRSS:\s+(\d+)\s+kB$/m);
                        done(match ? Number(match[1]) * 1024 : 0);
                    });
                    return;
                }
                if (process.platform === 'win32') {
                    const tasklist = spawn('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'], { windowsHide: true });
                    let output = '';
                    tasklist.stdout.on('data', chunk => { output += chunk.toString(); });
                    tasklist.on('close', () => {
                        const match = output.match(/([\d,.]+)\s*K/i);
                        done(match ? Number(match[1].replace(/[^\d]/g, '')) * 1024 : 0);
                    });
                    tasklist.on('error', () => done(0));
                    return;
                }
                const ps = spawn('ps', ['-o', 'rss=', '-p', String(pid)]);
                let output = '';
                ps.stdout.on('data', chunk => { output += chunk.toString(); });
                ps.on('close', () => done((Number(output.trim()) || 0) * 1024));
                ps.on('error', () => done(0));
            });

            const memoryLimitBytes = Number.isFinite(memoryLimit) && memoryLimit > 0
                ? memoryLimit * 1024 * 1024
                : 0;
            const sampleMemory = () => {
                if (memoryPromise) return memoryPromise;
                memoryPromise = (readMemory() as Promise<number>).then((bytes) => {
                    peakMemoryBytes = Math.max(peakMemoryBytes, bytes);
                    if (memoryLimitBytes > 0 && bytes > memoryLimitBytes && !memoryLimitExceeded) {
                        memoryLimitExceeded = true;
                        if (timeoutTimer) clearTimeout(timeoutTimer);
                        if (killTimer) clearTimeout(killTimer);
                        terminate();
                    }
                }).finally(() => {
                    memoryPromise = null;
                });
                return memoryPromise;
            };

            const append = (chunk: Buffer | string, target: unknown[]) => {
                const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                observedBytes += buffer.length;
                if (outputLimitExceeded) return;
                const available = outputLimitBytes - capturedBytes;
                if (available <= 0) {
                    outputLimitExceeded = true;
                    terminate();
                    return;
                }
                target.push(buffer.slice(0, available));
                capturedBytes += Math.min(buffer.length, available);
                if (buffer.length > available) {
                    outputLimitExceeded = true;
                    terminate();
                }
            };
            const forward = (data: Buffer | string, targetProcess: { stdin?: { destroyed?: boolean; writableEnded?: boolean; write(data: Buffer | string): boolean } | null } | null | undefined, targetChunks: unknown[]) => {
                append(data, targetChunks);
                if (outputLimitExceeded) return;
                try {
                    if (targetProcess?.stdin && !targetProcess.stdin.destroyed && !targetProcess.stdin.writableEnded) {
                        targetProcess.stdin.write(data);
                    }
                } catch (_) { }
            };
            const decode: (chunks: Buffer[]) => string = chunks => decodeBufferAuto(Buffer.concat(chunks));

            const finish = async () => {
                if (settled || !contestantClosed || !graderClosed) return;
                settled = true;
                clearTimers();
                if (memoryPromise) {
                    try { await memoryPromise; } catch (_) { }
                }
                const contestantStdout = decode(contestantOut);
                const contestantStderr = decode(contestantErr);
                const graderStdout = decode(graderOut);
                const graderStderr = decode(graderErr);
                const parts = [] as unknown[];
                if (graderStdout) parts.push('[grader stdout]\n' + graderStdout);
                if (contestantStdout) parts.push('[contestant stdout]\n' + contestantStdout);
                if (graderStderr) parts.push('[grader stderr]\n' + graderStderr);
                if (contestantStderr) parts.push('[contestant stderr]\n' + contestantStderr);
                if (processError) parts.push(processError);
                const elapsed = Math.round(performance.now() - startTime);
                resolve({
                    output: parts.join('\n'),
                    time: elapsed,
                    timeout: outputLimitExceeded || memoryLimitExceeded ? false : timeout,
                    exitCode: contestantExitCode,
                    contestantExitCode,
                    graderExitCode,
                    stdout: contestantStdout,
                    stderr: [graderStderr, contestantStderr].filter(Boolean).join('\n'),
                    graderStdout,
                    graderStderr,
                    outputLimitExceeded,
                    outputLimitBytes,
                    capturedOutputBytes: capturedBytes,
                    observedOutputBytes: observedBytes,
                    memoryLimitExceeded,
                    memoryLimitBytes,
                    memoryBytes: peakMemoryBytes
                });
            };

            if (Number.isFinite(timeLimit) && timeLimit > 0) {
                timeoutTimer = setTimeout(() => { timeout = true; }, timeLimit);
                killTimer = setTimeout(terminate, Math.floor(timeLimit * 1.1));
            }

            contestant.stdout.on('data', (data: Buffer) => forward(data, grader, contestantOut));
            contestant.stderr.on('data', (data: Buffer) => append(data, contestantErr));
            grader.stdout.on('data', (data: Buffer) => forward(data, contestant, graderOut));
            grader.stderr.on('data', (data: Buffer) => append(data, graderErr));
            contestant.stdin.on('error', () => { });
            grader.stdin.on('error', () => { });
            contestant.on('error', (error: Error) => {
                processError = (error as { message?: string } | null | undefined)?.message || String(error);
                terminate();
            });
            grader.on('error', (error: Error) => {
                processError = (error as { message?: string } | null | undefined)?.message || String(error);
                terminate();
            });
            contestant.on('close', (code: number | null) => {
                contestantClosed = true;
                contestantExitCode = code;
                closeInput(grader.stdin);
                finish();
            });
            grader.on('close', (code: number | null) => {
                graderClosed = true;
                graderExitCode = code;
                closeInput(contestant.stdin);
                if (code !== 0 && !timeout && !memoryLimitExceeded && !outputLimitExceeded) {
                    kill(contestant);
                }
                finish();
            });

            memoryTimer = setInterval(sampleMemory, 200);
            sampleMemory();
        });
    });

    ipcMain.handle('check-file-exists', async (event, filePath) => {
        try {
            await fs.promises.access(filePath, fs.constants.F_OK);
            return true;
        } catch (error) {
            logInfo(`[主进程] 文件不存在: ${filePath}, 错误: ${(error as Error).message}`);
            try {
                const exists = fs.existsSync(filePath);
                return exists;
            } catch (syncError) {
                logInfo(`[主进程] 同步检查也失败: ${(syncError as Error).message}`);
                return false;
            }
        }
    });

    ipcMain.handle('path-join', async (event, ...paths) => {
        return path.join(...paths);
    });

    ipcMain.handle('path-dirname', async (event, filePath) => {
        return path.dirname(filePath);
    });

    ipcMain.handle('get-home-dir', async (event: IpcMainInvokeEvent) => {
        return os.homedir();
    });

    ipcMain.handle('ensure-dir', async (event, dirPath) => {
        try {
            if (!fs.existsSync(dirPath)) {
                fs.mkdirSync(dirPath, { recursive: true });
            }
            return true;
        } catch (error) {
            throw error;
        }
    });

    ipcMain.handle('write-file', async (event, filePath, content) => {
        try {
            assertWriteAllowed(filePath);
            const writeResult = writeUtf8FileIfChanged(filePath, content);
            if (writeResult.changed) {
                markLocalSave(filePath, { exists: true, fingerprint: writeResult.fingerprint, mtimeMs: writeResult.mtimeMs });
            }
            return { success: true };
        } catch (error) {
            logError(`[主进程] 写入文件失败: ${filePath}`, error);
            return { success: false, error: (error as Error).message };
        }
    });

    const sampleRunRoot = path.join(os.homedir(), '.oicpp', 'sampleTester', 'freopen_runs');
    ipcMain.handle('create-sample-run-directory', async () => {
        await fs.promises.mkdir(sampleRunRoot, { recursive: true });
        return fs.promises.mkdtemp(path.join(sampleRunRoot, 'run-'));
    });

    ipcMain.handle('remove-sample-run-directory', async (_event, dirPath: unknown) => {
        if (typeof dirPath !== 'string' || path.dirname(dirPath) !== sampleRunRoot
            || !/^run-[A-Za-z0-9]{6}$/.test(path.basename(dirPath))) {
            throw new Error('无效的样例运行目录');
        }
        await fs.promises.rm(dirPath, { recursive: true, force: true });
    });

    ipcMain.handle('delete-file', async (event, filePath) => {
        let previousWatchStates = [] as unknown[];
        try {
            assertWriteAllowed(filePath);
            previousWatchStates = markLocalDeletion(filePath);
            await fs.promises.unlink(filePath);
            return { success: true };
        } catch (error) {
            restoreFileWatchStates(previousWatchStates);
            logError(`[主进程] 删除文件失败: ${filePath}`, error);
            return { success: false, error: (error as Error).message };
        }
    });

    // 清空指定目录下的所有文件和子目录（保留该目录本身）。
    ipcMain.handle('clear-directory-contents', async (event, dirPath) => {
        let previousWatchStates = [] as unknown[];
        try {
            if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) {
                return { success: false, error: '路径无效' };
            }
            const resolved = path.resolve(String(dirPath).trim());
            let stat: fs.Stats | null = null;
            try {
                stat = fs.statSync(resolved);
            } catch (_) {
                stat = null;
            }
            if (!stat || !stat.isDirectory()) {
                return { success: false, error: '指定路径不是目录' };
            }
            // 安全保护：只允许清空当前工作区内的目录，避免误删用户目录。
            if (path.dirname(resolved) === resolved) {
                return { success: false, error: '不允许清空根目录' };
            }
            if (!isPathInWorkspace(resolved)) {
                return { success: false, error: '不允许清空工作区外的目录' };
            }
            previousWatchStates = markLocalDeletion(resolved);
            const entries = fs.readdirSync(resolved);
            for (const entry of entries) {
                fs.rmSync(path.join(resolved, entry), { recursive: true, force: true });
            }
            return { success: true, removed: entries.length };
        } catch (error) {
            restoreFileWatchStates(previousWatchStates);
            logError(`[主进程] 清空目录失败: ${dirPath}`, error);
            return { success: false, error: (error as Error).message };
        }
    });

    ipcMain.handle('get-path-info', async (event, filePath) => {
        try {
            return {
                dirname: path.dirname(filePath),
                basename: path.basename(filePath),
                extname: path.extname(filePath),
                basenameWithoutExt: path.basename(filePath, path.extname(filePath))
            };
        } catch (error) {
            throw error;
        }
    });

    ipcMain.handle('ensure-directory', async (event, dirPath) => {
        try {
            if (!fs.existsSync(dirPath)) {
                fs.mkdirSync(dirPath, { recursive: true });
            }
            return true;
        } catch (error) {
            throw error;
        }
    });

    ipcMain.handle('open-compiler-settings', async (event: IpcMainInvokeEvent) => {
        openCompilerSettings();
        return { success: true };
    });

    ipcMain.handle('open-editor-settings', async (event: IpcMainInvokeEvent) => {
        openEditorSettings();
        return { success: true };
    });

    ipcMain.handle('open-backup-settings', async () => {
        openBackupSettings();
        return { success: true };
    });

    ipcMain.on('open-template-settings', () => {
        openCodeTemplates();
    });

    ipcMain.on('check-updates-manual', () => {
        logInfo('[IPC] 收到渲染进程的手动检查更新请求');
        checkForUpdates(true); // true 表示手动检查
    });

    ipcMain.handle('check-gdb-availability', (_event) => checkDebuggerAvailability());
    ipcMain.handle('check-debugger-selection', (event: IpcMainInvokeEvent, debuggerPath: unknown) => {
        if (event.sender !== compilerSettingsWindow?.webContents || event.senderFrame !== event.sender.mainFrame) {
            throw new Error('请在编译器设置中选择调试器。');
        }
        return checkDebuggerAvailability(debuggerPath as string);
    });

    ipcMain.handle('get-platform', async () => {
        if (process.platform === 'win32') return 'windows';
        if (process.platform === 'darwin') return 'macos';
        return 'linux';
    });

    ipcMain.handle('get-user-home', async () => {
        return os.homedir();
    });

    ipcMain.handle('get-downloaded-compilers', async () => {
        logInfo('[获取已下载编译器] 开始获取已下载编译器列表');
        try {
            const userHome = os.homedir();
            const compilersDir = path.join(userHome, '.oicpp', 'Compilers');
            logInfo('[获取已下载编译器] 编译器目录:', compilersDir);

            if (!fs.existsSync(compilersDir)) {
                logInfo('[获取已下载编译器] 编译器目录不存在，返回空列表');
                return [];
            }

            const versions = fs.readdirSync(compilersDir).filter(item => {
                const itemPath = path.join(compilersDir, item);
                return fs.statSync(itemPath).isDirectory();
            });

            logInfo('[获取已下载编译器] 找到的版本:', versions);
            return versions;
        } catch (error) {
            logError('[获取已下载编译器] 获取已下载编译器失败:', error);
            return [];
        }
    });

    ipcMain.handle('download-compiler', async (event, { url, version, name }) => {
        if (process.platform !== 'win32') {
            return { success: false, error: '非 Windows 平台已禁用内置编译器下载，请访问官网获取: https://oicppide.com/' };
        }
        logInfo('[编译器下载] 开始下载请求:', { version, name });

        if (!url || !version || !name) {
            logError('[编译器下载] 缺少必要参数:', { url, version, name });
            return { success: false, error: '缺少必要的下载参数' };
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(version))) {
            return { success: false, error: '非法的版本号' };
        }

        return new Promise(async (resolve) => {

        function updateProgress(message: string, percent: number | null = null, speed: string | null = null) {
            try {
                if (!backgroundDownload && progressWindow && !progressWindow?.isDestroyed()) {
                    progressWindow?.webContents.executeJavaScript(`
        (function() {
          try {
            const statusElement = document.getElementById('status');
            const progressBar = document.getElementById('progress-bar');
            const progressText = document.getElementById('progress-text');
            const speedElement = document.getElementById('speed');

            if (statusElement) {
              statusElement.textContent = ${JSON.stringify(message)};
            }

            if (progressBar && progressText && ${percent !== null}) {
              const percentValue = Math.max(0, Math.min(100, Math.round(${percent})));
              progressBar.style.width = percentValue + '%';
              progressText.textContent = percentValue + '%';
            }

            if (speedElement && ${speed !== null}) {
              speedElement.textContent = ${JSON.stringify(speed)};
            }

            return true;
          } catch (error) {
            return false;
          }
        })()
              `).catch(() => {
                    });
                }
            } catch (error) {
            }
        }

            const userHome = os.homedir();
            const compilersDir = path.join(userHome, '.oicpp', 'Compilers');
            const versionDir = path.join(compilersDir, version);

            logInfo('[编译器下载] 目录路径:', { compilersDir, versionDir });

            if (!fs.existsSync(compilersDir)) {
                fs.mkdirSync(compilersDir, { recursive: true });
                logInfo('[编译器下载] 创建编译器目录:', compilersDir);
            }

            if (fs.existsSync(versionDir)) {
                logInfo('[编译器下载] 版本目录已存在:', versionDir);
                resolve({ success: false, error: '该版本已存在' });
                return;
            }

            let backgroundDownload = false;
            let downloadCompleted = false;
            let progressWindow: BrowserWindow | null = null;
            let downloader: MultiThreadDownloader | null = null;

            try {
                logInfo('[编译器下载] 创建进度窗口...');

                const tmpDir = path.join(os.tmpdir(), 'oicpp-compiler-download');
                if (!fs.existsSync(tmpDir)) {
                    fs.mkdirSync(tmpDir, { recursive: true });
                }

                const htmlFile = path.join(tmpDir, 'compiler-progress.html');
                const htmlContent = `
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <title>下载编译器</title>
    <style>
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
            margin: 0;
            padding: 30px;
            background: #252526;
            color: #cccccc;
            font-size: 14px;
            line-height: 1.5;
        }
        h3 {
            color: #4fc3f7;
            margin-bottom: 30px;
            font-weight: 400;
            font-size: 18px;
        }
        #status {
            font-size: 14px;
            margin-bottom: 20px;
            color: #cccccc;
            min-height: 20px;
        }
        #progress-container {
            background: #3c3c3c;
            border-radius: 4px;
            padding: 2px;
            margin: 20px 0;
            border: 1px solid #464647;
        }
        #progress-bar {
            background: linear-gradient(90deg, #0e639c, #1177bb);
            height: 16px;
            border-radius: 2px;
            width: 0%;
            transition: width 0.2s ease;
            position: relative;
        }
        #progress-text {
            position: absolute;
            top: 50%;
            left: 50%;
            transform: translate(-50%, -50%);
            color: white;
            font-size: 11px;
            font-weight: 500;
            text-shadow: 0 1px 2px rgba(0,0,0,0.8);
        }
        #speed {
            font-size: 12px;
            color: #9cdcfe;
            margin-top: 10px;
            text-align: center;
        }
    </style>
</head>
<body>
    <h3>正在下载编译器: ${name} ${version}</h3>
    <div id="status">准备开始下载...</div>
    <div id="progress-container">
        <div id="progress-bar">
            <div id="progress-text">0%</div>
        </div>
    </div>
    <div id="speed"></div>
</body>
</html>`;

                fs.writeFileSync(htmlFile, htmlContent, 'utf8');
                logInfo('[编译器下载] HTML文件已创建:', htmlFile);

                progressWindow = new BrowserWindow({
                    width: 500,
                    height: 400,
                    show: false,
                    resizable: false,
                    autoHideMenuBar: true,
                    parent: BrowserWindow.getFocusedWindow() || undefined as BrowserWindow | undefined,
                    modal: false,
                    webPreferences: {
                        nodeIntegration: false,
                        contextIsolation: true
                    }
                } as ConstructorParameters<typeof BrowserWindow>[0]);

                logInfo('[编译器下载] 进度窗口已创建');

                progressWindow?.setMenuBarVisibility(false);
                progressWindow?.setMenu(null);

                progressWindow?.on('close', (event) => {
                    logInfo('[编译器下载] 进度窗口关闭事件, downloadCompleted:', downloadCompleted);

                    if (!backgroundDownload && !downloadCompleted) {
                        event.preventDefault();

                        const mbOptions = {
                            type: 'question' as const,
                            title: '后台下载',
                            message: '是否在后台继续下载编译器？',
                            detail: '关闭此窗口后，下载将在后台继续进行。',
                            buttons: ['后台下载', '取消下载'],
                            defaultId: 0
                        };
                        const choice = progressWindow
                            ? dialog.showMessageBoxSync(progressWindow, mbOptions)
                            : dialog.showMessageBoxSync(mbOptions);

                        if (choice === 0) {
                            backgroundDownload = true;
                            logInfo('[编译器下载] 用户选择后台下载编译器');
                            progressWindow?.destroy();
                            bringMainWindowToFront();
                        } else {
                            logInfo('[编译器下载] 用户取消编译器下载');
                            if (downloader) {
                                downloader.cancel();
                            }
                            resolve({ success: false, error: '用户取消下载' });
                            progressWindow?.destroy();
                            return;
                        }
                    } else {
                        try {
                            if (fs.existsSync(htmlFile)) {
                                fs.unlinkSync(htmlFile);
                                logInfo('[编译器下载] 临时HTML文件已清理');
                            }
                        } catch (error) {
                            logInfo('[编译器下载] 清理临时文件失败:', (error as Error).message);
                        }
                    }
                });

                progressWindow?.loadFile(htmlFile);

                progressWindow?.webContents.once('did-finish-load', () => {
                    progressWindow?.show();
                    updateProgress('开始下载编译器...');
                });

                progressWindow?.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
                    logError('[编译器下载] 页面加载失败:', errorCode, errorDescription);
                });
                updateProgress(`开始下载编译器: ${name} ${version}`);

                if (typeof url !== 'string' || !url.includes('.')) {
                    throw new Error('无效的下载URL格式');
                }

                let fileExtension = '';
                try {
                    const u = new URL(url);
                    const ext = path.extname(u.pathname).toLowerCase();
                    fileExtension = ext ? ext.slice(1) : '';
                } catch (_) {
                    const urlParts = url.split('.');
                    fileExtension = urlParts[urlParts.length - 1].toLowerCase();
                }
                if (!fileExtension) throw new Error('无法识别下载文件类型');
                const tempFile = path.join(compilersDir, `${version}.${fileExtension}`);

                downloader = new MultiThreadDownloader({
                    maxConcurrency: 16,
                    chunkSize: 1024 * 1024 * 2,
                    timeout: 45000,
                    retryCount: 8,
                    minMultiThreadSize: 1024 * 1024 * 2,
                    progressCallback: (progress: { type: string; progress?: number; speed?: number; downloadedBytes?: number; totalBytes?: number; activeChunks?: number }) => {
                        let percent: number | null = null;
                        let speedText: string | null = null;
                        let receivedMB: string | null = null;
                        let totalMB: string | null = null;
                        if (progress.type === 'single' || progress.type === 'multi') {
                            percent = progress.progress as number;
                            speedText = (progress.speed as number) > 1024 * 1024
                                ? `${((progress.speed as number) / 1024 / 1024).toFixed(1)} MB/s`
                                : `${((progress.speed as number) / 1024).toFixed(0)} KB/s`;
                            receivedMB = ((progress.downloadedBytes as number) / 1024 / 1024).toFixed(1);
                            totalMB = (progress.totalBytes as number) > 0 ? ((progress.totalBytes as number) / 1024 / 1024).toFixed(1) : '未知';
                            const prefix = progress.type === 'multi' ? `多线程下载中` : '下载中';
                            const threadInfo = progress.type === 'multi' ? ` (${(progress.activeChunks as number)}线程)` : '';
                            updateProgress(`${prefix}${threadInfo}: ${receivedMB}MB / ${totalMB}MB`, percent, speedText);
                        }
                    }
                });

                await downloader.download(url, tempFile);

                updateProgress('下载完成，开始解压...', 100);
                logInfo('[编译器下载] 开始解压缩:', { archive: tempFile, targetDir: versionDir });

                if (!fs.existsSync(versionDir)) {
                    fs.mkdirSync(versionDir, { recursive: true });
                }

                if (fileExtension === 'zip') {
                    await extractZip(tempFile, { dir: versionDir });
                } else if (fileExtension === '7z') {
                    if (!sevenBinPath || !fs.existsSync(sevenBinPath)) {
                        throw new Error('7z 解压工具不可用，请联网安装依赖或改用zip包');
                    }
                    await new Promise<void>((resolve, reject) => {

                        const args = ['x', '-y', `-o${versionDir}`, tempFile];
                        const proc = spawn(sevenBinPath, args, { windowsHide: true });
                        let stderr = '';
                        proc.stderr.on('data', (d) => { stderr += d.toString(); });
                        proc.on('close', (code) => {
                            if (code === 0) resolve();
                            else reject(new Error(`7z 解压失败(code=${code}): ${stderr || ''}`));
                        });
                        proc.on('error', (err) => reject(err));
                    });
                } else {
                    throw new Error(`不支持的文件格式: ${fileExtension}`);
                }

                fs.unlinkSync(tempFile);

                updateProgress('解压完成，查找编译器可执行文件...');

                const compilerPath = findCompilerExecutable(versionDir);
                logInfo('[编译器下载] 编译器探测结果:', Boolean(compilerPath));

                downloadCompleted = true;
                updateProgress('编译器安装完成！');

                const result = {
                    success: true,
                    compilerPath: compilerPath || path.join(versionDir, 'bin', 'g++.exe')
                };

                if (backgroundDownload) {
                    notifyUser('编译器下载完成', `${name} ${version} 已下载并安装完成。`, 'success');
                }

                if (!backgroundDownload && progressWindow && !progressWindow?.isDestroyed()) {
                    setTimeout(() => {
                        if (progressWindow && !progressWindow?.isDestroyed()) {
                            progressWindow?.close();
                        }
                    }, 2000); // 2秒后关闭
                }

                resolve(result);

            } catch (error) {
                downloadCompleted = true;

                const isCancelledError = (error as Error).message.includes('下载已取消') || (error as Error).message.includes('用户取消');
                const errorMessage = isCancelledError ? '下载已取消' : `下载失败: ${(error as Error).message}`;

                logError('[编译器下载] 下载过程出错:', (error as Error).message);

                if (backgroundDownload && !isCancelledError) {
                    notifyUser('编译器下载失败', `${name} ${version} 下载失败: ${(error as Error).message}`, 'error');
                }

                if (!backgroundDownload && progressWindow && !progressWindow?.isDestroyed()) {
                    updateProgress(errorMessage);
                    setTimeout(() => {
                        if (progressWindow && !progressWindow?.isDestroyed()) {
                            progressWindow?.close();
                        }
                    }, isCancelledError ? 1000 : 3000); // 取消时更快关闭
                }

                resolve({ success: false, error: errorMessage });
            }
        });
    });

    ipcMain.handle('select-compiler', async (event, version) => {
        logInfo('[选择编译器] 开始选择编译器，版本:', version);
        try {
            const userHome = os.homedir();
            const versionDir = path.join(userHome, '.oicpp', 'Compilers', version);

            if (!fs.existsSync(versionDir)) {
                return { success: false, error: '编译器版本不存在' };
            }

            const compilerPath = findCompilerExecutable(versionDir);

            if (!compilerPath) {
                return { success: false, error: '未找到编译器可执行文件' };
            }

            settings.compilerPath = compilerPath;
            saveSettings();
            return { success: true, compilerPath };
        } catch (error) {
            return { success: false, error: (error as { message?: string } | null | undefined)?.message || String(error) };
        }
    });



    ipcMain.handle('get-downloaded-testlibs', async (event: IpcMainInvokeEvent) => {
        try {
            const userHome = os.homedir();
            const testlibsDir = path.join(userHome, '.oicpp', 'Testlibs');

            if (!fs.existsSync(testlibsDir)) {
                return [];
            }

            const dirs = fs.readdirSync(testlibsDir, { withFileTypes: true })
                .filter(dirent => dirent.isDirectory())
                .map(dirent => dirent.name);

            return dirs;
        } catch (error) {
            logError('[获取已下载testlib] 获取已下载testlib失败:', error);
            return [];
        }
    });

    ipcMain.handle('download-testlib', async (event, { url, version, name }) => {
        logInfo('[testlib下载] 开始下载请求:', { version, name });

        if (!url || !version || !name) {
            logError('[testlib下载] 缺少必要参数:', { url, version, name });
            return { success: false, error: '缺少必要的下载参数' };
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(version))) {
            return { success: false, error: '非法的版本号' };
        }

        return new Promise(async (resolve) => {

                function updateProgress(message: string, percent: number | null = null, speed: string | null = null) {
                    try {
                        if (!backgroundDownload && progressWindow && !progressWindow?.isDestroyed()) {
                    progressWindow?.webContents.executeJavaScript(`
        (function() {
          try {
            const statusElement = document.getElementById('status');
            const progressBar = document.getElementById('progress-bar');
            const progressText = document.getElementById('progress-text');
            const speedElement = document.getElementById('speed');

            if (statusElement) {
              statusElement.textContent = ${JSON.stringify(message)};
            }

            if (progressBar && progressText && ${percent !== null}) {
              const percentValue = Math.max(0, Math.min(100, Math.round(${percent})));
              progressBar.style.width = percentValue + '%';
              progressText.textContent = percentValue + '%';
            }

            if (speedElement && ${speed !== null}) {
              speedElement.textContent = ${JSON.stringify(speed)};
            }

            return true;
          } catch (error) {
            return false;
          }
        })()
              `).catch(() => {
                            });
                        }
                    } catch (error) {
                    }
                }

            const userHome = os.homedir();
            const testlibsDir = path.join(userHome, '.oicpp', 'Testlibs');
            const versionDir = path.join(testlibsDir, version);

            logInfo('[testlib下载] 目录路径:', { testlibsDir, versionDir });

            if (!fs.existsSync(testlibsDir)) {
                fs.mkdirSync(testlibsDir, { recursive: true });
                logInfo('[testlib下载] 创建testlib目录:', testlibsDir);
            }

            if (fs.existsSync(versionDir)) {
                logInfo('[testlib下载] 版本目录已存在:', versionDir);
                resolve({ success: false, error: '该版本已存在' });
                return;
            }

            let backgroundDownload = false;
            let downloadCompleted = false;
            let progressWindow: BrowserWindow | null = null;
            let downloader: MultiThreadDownloader | null = null;

            try {
                logInfo('[testlib下载] 创建进度窗口...');

                const tmpDir = path.join(os.tmpdir(), 'oicpp-testlib-download');
                if (!fs.existsSync(tmpDir)) {
                    fs.mkdirSync(tmpDir, { recursive: true });
                }

                const htmlFile = path.join(tmpDir, 'testlib-progress.html');
                const htmlContent = `
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <title>下载testlib</title>
    <style>
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
            margin: 0;
            padding: 30px;
            background: #252526;
            color: #cccccc;
            font-size: 14px;
            line-height: 1.5;
        }
        h3 {
            color: #4fc3f7;
            margin-bottom: 30px;
            font-weight: 400;
            font-size: 18px;
        }
        #status {
            font-size: 14px;
            margin-bottom: 20px;
            color: #cccccc;
            min-height: 20px;
        }
        #progress-container {
            background: #3c3c3c;
            border-radius: 4px;
            padding: 2px;
            margin: 20px 0;
            border: 1px solid #464647;
        }
        #progress-bar {
            background: linear-gradient(90deg, #0e639c, #1177bb);
            height: 16px;
            border-radius: 2px;
            width: 0%;
            transition: width 0.2s ease;
            position: relative;
        }
        #progress-text {
            position: absolute;
            top: 50%;
            left: 50%;
            transform: translate(-50%, -50%);
            color: white;
            font-size: 11px;
            font-weight: 500;
            text-shadow: 0 1px 2px rgba(0,0,0,0.8);
        }
        #speed {
            font-size: 12px;
            color: #9cdcfe;
            margin-top: 10px;
            text-align: center;
        }
    </style>
</head>
<body>
    <h3>正在下载testlib: ${name} ${version}</h3>
    <div id="status">准备开始下载...</div>
    <div id="progress-container">
        <div id="progress-bar">
            <div id="progress-text">0%</div>
        </div>
    </div>
    <div id="speed"></div>
</body>
</html>`;

                fs.writeFileSync(htmlFile, htmlContent, 'utf8');
                logInfo('[testlib下载] HTML文件已创建:', htmlFile);

                progressWindow = new BrowserWindow({
                    width: 500,
                    height: 400,
                    show: false,
                    resizable: false,
                    autoHideMenuBar: true,
                    parent: BrowserWindow.getFocusedWindow() || undefined as BrowserWindow | undefined,
                    modal: false,
                    webPreferences: {
                        nodeIntegration: false,
                        contextIsolation: true
                    }
                } as ConstructorParameters<typeof BrowserWindow>[0]);

                logInfo('[testlib下载] 进度窗口已创建');

                progressWindow?.setMenuBarVisibility(false);
                progressWindow?.setMenu(null);

                progressWindow?.on('close', (event) => {
                    logInfo('[testlib下载] 进度窗口关闭事件, downloadCompleted:', downloadCompleted);

                    if (!backgroundDownload && !downloadCompleted) {
                        event.preventDefault();

                        const mbOptions = {
                            type: 'question' as const,
                            title: '后台下载',
                            message: '是否在后台继续下载testlib？',
                            detail: '关闭此窗口后，下载将在后台继续进行。',
                            buttons: ['后台下载', '取消下载'],
                            defaultId: 0
                        };
                        const choice = progressWindow
                            ? dialog.showMessageBoxSync(progressWindow, mbOptions)
                            : dialog.showMessageBoxSync(mbOptions);

                        if (choice === 0) {
                            backgroundDownload = true;
                            logInfo('[testlib下载] 用户选择后台下载testlib');
                            progressWindow?.destroy();
                            bringMainWindowToFront();
                        } else {
                            logInfo('[testlib下载] 用户取消testlib下载');
                            if (downloader) {
                                downloader.cancel();
                            }
                            resolve({ success: false, error: '用户取消下载' });
                            progressWindow?.destroy();
                            return;
                        }
                    } else {
                        try {
                            if (fs.existsSync(htmlFile)) {
                                fs.unlinkSync(htmlFile);
                                logInfo('[testlib下载] 临时HTML文件已清理');
                            }
                        } catch (error) {
                            logInfo('[testlib下载] 清理临时文件失败:', (error as Error).message);
                        }
                    }
                });

                progressWindow?.loadFile(htmlFile);

                progressWindow?.webContents.once('did-finish-load', () => {
                    progressWindow?.show();
                    updateProgress('开始下载testlib...');
                });

                progressWindow?.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
                    logError('[testlib下载] 页面加载失败:', errorCode, errorDescription);
                });
                updateProgress(`开始下载testlib: ${name} ${version}`);

                if (typeof url !== 'string' || !url.includes('.')) {
                    throw new Error('无效的下载URL格式');
                }

                let fileExtension = '';
                try {
                    const u = new URL(url);
                    const ext = path.extname(u.pathname).toLowerCase();
                    fileExtension = ext ? ext.slice(1) : '';
                } catch (_) {
                    const urlParts = url.split('.');
                    fileExtension = urlParts[urlParts.length - 1].toLowerCase();
                }
                if (!fileExtension) throw new Error('无法识别下载文件类型');
                const tempFile = path.join(testlibsDir, `${version}.${fileExtension}`);

                downloader = new MultiThreadDownloader({
                    maxConcurrency: 16,
                    chunkSize: 1024 * 1024 * 2,
                    timeout: 45000,
                    retryCount: 8,
                    minMultiThreadSize: 1024 * 1024 * 2,
                    progressCallback: (progress: { type: string; progress?: number; speed?: number; downloadedBytes?: number; totalBytes?: number; activeChunks?: number }) => {
                        if (progress.type === 'single' || progress.type === 'multi') {
                            const percent = progress.progress as number;
                            const speedText = (progress.speed as number) > 1024 * 1024
                                ? `${((progress.speed as number) / 1024 / 1024).toFixed(1)} MB/s`
                                : `${((progress.speed as number) / 1024).toFixed(0)} KB/s`;
                            const receivedMB = ((progress.downloadedBytes as number) / 1024 / 1024).toFixed(1);
                            const totalMB = (progress.totalBytes as number) > 0 ? ((progress.totalBytes as number) / 1024 / 1024).toFixed(1) : '未知';
                            const prefix = progress.type === 'multi' ? `多线程下载中` : '下载中';
                            const threadInfo = progress.type === 'multi' ? ` (${(progress.activeChunks as number)}线程)` : '';
                            updateProgress(`${prefix}${threadInfo}: ${receivedMB}MB / ${totalMB}MB`, percent, speedText);
                        }
                    }
                });

                await downloader.download(url, tempFile);

                updateProgress('下载完成，开始解压...', 100);

                if (!fs.existsSync(versionDir)) {
                    fs.mkdirSync(versionDir, { recursive: true });
                }

                if (fileExtension === 'zip') {
                    await extractZip(tempFile, { dir: versionDir });
                } else if (fileExtension === '7z') {
                    if (!sevenBinPath || !fs.existsSync(sevenBinPath)) {
                        throw new Error('7z 解压工具不可用，请联网安装依赖或改用zip包');
                    }
                    await new Promise<void>((resolve, reject) => {

                        const args = ['x', '-y', `-o${versionDir}`, tempFile];
                        const proc = spawn(sevenBinPath, args, { windowsHide: true });
                        let stderr = '';
                        proc.stderr.on('data', (d) => { stderr += d.toString(); });
                        proc.on('close', (code) => {
                            if (code === 0) resolve();
                            else reject(new Error(`7z 解压失败(code=${code}): ${stderr || ''}`));
                        });
                        proc.on('error', (err) => reject(err));
                    });
                } else {
                    throw new Error(`不支持的文件格式: ${fileExtension}`);
                }

                fs.unlinkSync(tempFile);

                updateProgress('解压完成，查找testlib文件...');

                const testlibPath = findTestlibFile(versionDir);

                downloadCompleted = true;
                updateProgress('testlib安装完成！');

                const result = {
                    success: true,
                    testlibPath: testlibPath || path.join(versionDir, 'testlib.h')
                };

                if (backgroundDownload) {
                    notifyUser('testlib 下载完成', `${name} ${version} 已下载并安装完成。`, 'success');
                }

                if (!backgroundDownload && progressWindow && !progressWindow?.isDestroyed()) {
                    setTimeout(() => {
                        if (progressWindow && !progressWindow?.isDestroyed()) {
                            progressWindow?.close();
                        }
                    }, 2000); // 2秒后关闭
                }

                resolve(result);

            } catch (error) {
                downloadCompleted = true;

                const isCancelledError = (error as Error).message.includes('下载已取消') || (error as Error).message.includes('用户取消');
                const errorMessage = isCancelledError ? '下载已取消' : `下载失败: ${(error as Error).message}`;

                logError('[testlib下载] 下载过程出错:', (error as Error).message);

                if (backgroundDownload && !isCancelledError) {
                    notifyUser('testlib 下载失败', `${name} ${version} 下载失败: ${(error as Error).message}`, 'error');
                }

                if (!backgroundDownload && progressWindow && !progressWindow?.isDestroyed()) {
                    updateProgress(errorMessage);
                    setTimeout(() => {
                        if (progressWindow && !progressWindow?.isDestroyed()) {
                            progressWindow?.close();
                        }
                    }, isCancelledError ? 1000 : 3000); // 取消时更快关闭
                }

                resolve({ success: false, error: errorMessage });
            }
        });
    });

    ipcMain.handle('select-testlib', async (event, version) => {
        logInfo('[选择testlib] 开始选择testlib，版本:', version);
        try {
            const userHome = os.homedir();
            const versionDir = path.join(userHome, '.oicpp', 'Testlibs', version);
            logInfo('[选择testlib] 检查版本目录:', versionDir);

            if (!fs.existsSync(versionDir)) {
                logInfo('[选择testlib] 版本目录不存在');
                return { success: false, error: 'testlib版本不存在' };
            }

            logInfo('[选择testlib] 版本目录存在，查找testlib文件');
            const testlibPath = findTestlibFile(versionDir);
            logInfo('[选择testlib] 查找结果:', testlibPath);

            if (!testlibPath) {
                logInfo('[选择testlib] 未找到testlib文件');
                return { success: false, error: '未找到testlib文件' };
            }

            settings.testlibPath = testlibPath;
            saveSettings();

            logInfo('[选择testlib] 选择成功，已更新设置，testlib路径:', testlibPath);
            return { success: true, testlibPath };
        } catch (error) {
            logError('[选择testlib] 发生错误:', error);
            return { success: false, error: (error as Error).message };
        }
    });

    ipcMain.handle('test-compiler', async (event, compilerPath) => {
        try {
            if (!compilerPath || !fs.existsSync(compilerPath)) {
                return { success: false, message: '编译器路径无效或不存在。' };
            }

            const testDir = path.join(os.tmpdir(), 'oicpp-test');
            if (!fs.existsSync(testDir)) {
                fs.mkdirSync(testDir, { recursive: true });
            }

            const testCppFile = path.join(testDir, 'test.cpp');
            const testExeFile = path.join(testDir, 'test.exe');
            const cppContent = '#include <iostream>\nint main() { std::cout << "oicpp-test-success"; return 0; }';

            fs.writeFileSync(testCppFile, cppContent, 'utf8');

            let compilerArgs = '-std=c++17';

            const compileResult = await compileFile({
                inputFile: testCppFile,
                outputFile: testExeFile,
                compilerPath: compilerPath,
                compilerArgs: compilerArgs,
                workingDirectory: testDir
            });

            const compileResultTyped = compileResult as { success: boolean; stderr: string };
            if (!compileResultTyped.success) {
                return { success: false, message: '编译测试代码失败。', details: compileResultTyped.stderr };
            }

            const runResult = await new Promise<{ success: boolean; message?: string; details?: string }>((resolve) => {


                let testEnv = { ...process.env };
                if (compilerPath && fs.existsSync(compilerPath)) {
                    const compilerDir = path.dirname(compilerPath);
                    const compilerRoot = path.dirname(compilerDir);

                    let mingwBinPaths = [
                        compilerDir,
                        path.join(compilerRoot, 'bin'),
                        path.join(compilerRoot, 'mingw64', 'bin'),
                        path.join(compilerRoot, 'mingw32', 'bin')
                    ];

                    mingwBinPaths = mingwBinPaths.filter(p => fs.existsSync(p));

                    if (mingwBinPaths.length > 0) {
                        const envPath = [process.env.PATH, ...mingwBinPaths].join(path.delimiter);
                        testEnv.PATH = envPath;
                    }
                }

                const proc = spawn(testExeFile, [], {
                    env: testEnv,
                    timeout: 10000  // 10秒超时
                });
                let output = '';
                let stderr = '';

                proc.stdout.on('data', (data) => output += data.toString());
                proc.stderr.on('data', (data) => stderr += data.toString());

                proc.on('close', (code) => {
                    if (code === 0 && output.includes('oicpp-test-success')) {
                        resolve({ success: true });
                    } else {
                        resolve({
                            success: false,
                            message: `测试程序运行失败 (退出码: ${code})`,
                            details: stderr || output || '程序无输出'
                        });
                    }
                });

                proc.on('error', (error) => {
                    let errorMessage = `运行测试程序失败: ${(error as Error).message}`;
                    resolve({ success: false, message: errorMessage });
                });
            });

            try {
                fs.unlinkSync(testCppFile);
                if (fs.existsSync(testExeFile)) {
                    fs.unlinkSync(testExeFile);
                }
            } catch (cleanupError) {
                logWarn('清理测试文件失败:', cleanupError);
            }

            return runResult;
        } catch (error) {
            return { success: false, message: (error as Error).message };
        }
    });

    ipcMain.handle('test-testlib', async (event, testlibPath) => {
        try {
            if (!testlibPath || !fs.existsSync(testlibPath)) {
                return { success: false, message: 'testlib路径无效或不存在。' };
            }

            const fileName = path.basename(testlibPath).toLowerCase();
            if (fileName !== 'testlib.h') {
                return { success: false, message: '所选文件不是testlib.h文件。' };
            }

            const content = fs.readFileSync(testlibPath, 'utf8');
            if (!content.includes('This file contains testlib library')) {
                return { success: false, message: '所选文件不是有效的testlib库文件。' };
            }

            return { success: true, message: 'testlib测试成功！' };
        } catch (error) {
            return { success: false, message: '测试testlib时发生未知错误。', details: (error as Error).message };
        }
    });

    function findTestlibFile(baseDir: string): string | null {
        try {
            const rootTestlib = path.join(baseDir, 'testlib.h');
            if (fs.existsSync(rootTestlib)) {
                return rootTestlib;
            }

            const files = walkDir(baseDir);
            const testlibFile = files.find(file => path.basename(file).toLowerCase() === 'testlib.h');

            return testlibFile || null;
        } catch (error) {
            logError('[查找testlib] 查找testlib文件失败:', error);
            return null;
        }
    }
}

function normalizeDroppedPath(filePath: unknown): string {
    if (filePath == null) {
        return '';
    }
    let normalized = typeof filePath === 'string' ? filePath : String(filePath);
    normalized = normalized.trim();
    if (!normalized) {
        return '';
    }

    if ((normalized.startsWith('"') && normalized.endsWith('"')) || (normalized.startsWith('\'') && normalized.endsWith('\''))) {
        normalized = normalized.slice(1, -1);
    }

    if (/^file:\/\//i.test(normalized)) {
        try {
            const fileUrl = new URL(normalized);
            if (fileUrl.protocol.toLowerCase() === 'file:') {
                let pathname = fileUrl.pathname || '';
                pathname = decodeURIComponent(pathname);
                if (process.platform === 'win32' && pathname.startsWith('/')) {
                    pathname = pathname.slice(1);
                }
                normalized = pathname;
            }
        } catch (error) {
            try {
                if (typeof logWarn === 'function') {
                    logWarn('文件路径解析失败，使用原值:', error);
                } else {
                    console.warn('[normalizeDroppedPath] 文件路径解析失败，使用原值:', error);
                }
            } catch (_) { }
        }
    }

    normalized = normalized.replace(/\u0000/g, '');

    if (process.platform === 'win32') {
        normalized = normalized.replace(/\//g, '\\');
    }

    try {
        normalized = path.normalize(normalized);
    } catch (_) { }

    return normalized;
}

async function readFileContent(filePath: string) {
    try {
        const normalizedPath = normalizeDroppedPath(filePath);
        if (!normalizedPath || !fs.existsSync(normalizedPath)) {
            throw new Error('文件不存在');
        }

        const buffer = fs.readFileSync(normalizedPath);

        const isBinary = buffer.some(byte => byte === 0 || (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13));

        if (isBinary) {
            throw new Error('不支持的二进制文件');
        }

        const encoding = detectEncoding(buffer);
        if (encoding === 'gbk' || encoding === 'gb2312') {
            const iconv = require('iconv-lite') as { encode: (s: string, encoding: string) => Buffer; decode: (buffer: Buffer, encoding: string) => string };
            return iconv.decode(buffer, 'gbk');
        } else {
            // UTF-8 BOM 不应出现在文本内容里，否则样例比较会多出一个不可见字符。
            return buffer.toString('utf8').replace(/^\uFEFF/, '');
        }
    } catch (error) {
        throw error;
    }
}

function detectEncoding(buffer: Buffer): string {
    if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
        return 'utf8';
    }

    if (buffer.length >= 2) {
        if ((buffer[0] === 0xFF && buffer[1] === 0xFE) || (buffer[0] === 0xFE && buffer[1] === 0xFF)) {
            return 'utf16';
        }
    }

    let isValidUTF8 = true;
    for (let i = 0; i < buffer.length; i++) {
        const byte = buffer[i];
        if (byte > 127) {
            if ((byte & 0xE0) === 0xC0) {
                if (i + 1 >= buffer.length || (buffer[i + 1] & 0xC0) !== 0x80) {
                    isValidUTF8 = false;
                    break;
                }
                i++;
            } else if ((byte & 0xF0) === 0xE0) {
                if (i + 2 >= buffer.length || (buffer[i + 1] & 0xC0) !== 0x80 || (buffer[i + 2] & 0xC0) !== 0x80) {
                    isValidUTF8 = false;
                    break;
                }
                i += 2;
            } else if ((byte & 0xF8) === 0xF0) {
                if (i + 3 >= buffer.length || (buffer[i + 1] & 0xC0) !== 0x80 || (buffer[i + 2] & 0xC0) !== 0x80 || (buffer[i + 3] & 0xC0) !== 0x80) {
                    isValidUTF8 = false;
                    break;
                }
                i += 3;
            } else {
                isValidUTF8 = false;
                break;
            }
        }
    }

    if (isValidUTF8) {
        return 'utf8';
    }

    return 'gbk';
}

async function readDirectory(dirPath: string) {
    type DirItem = { name: string; type: 'folder'; path: string; children: never[] } | { name: string; type: 'file'; path: string; extension: string };
    const items = [] as DirItem[];

    try {
        const entries = fs.readdirSync(dirPath, { withFileTypes: true });

        for (const entry of entries) {
            const fullPath = path.join(dirPath, entry.name);

            if (entry.name.startsWith('.')) {
                continue;
            }
            if (entry.name.toLowerCase().endsWith('.dsym')) {
                continue;
            }

            if (entry.isDirectory()) {
                items.push({
                    name: entry.name,
                    type: 'folder',
                    path: fullPath,
                    children: [] // 延迟加载子目录
                });
            } else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                const supportedExts = ['.cpp', '.c', '.h', '.hpp', '.cc', '.cxx', '.py', '.txt', '.md', '.json', '.in', '.out', '.ans', '.pdf'];

                if (supportedExts.includes(ext) || !ext) {
                    items.push({
                        name: entry.name,
                        type: 'file',
                        path: fullPath,
                        extension: ext
                    });
                }
            }
        }

        items.sort((a, b) => {
            if (a.type !== b.type) {
                return a.type === 'folder' ? -1 : 1;
            }
            return a.name.localeCompare(b.name);
        });

    } catch (error) {
        logError('读取目录失败:', error);
        throw error;
    }

    return items;
}

function copyDirectorySync(src: string, dest: string) {
    // 目标位于源目录内部时，遍历会不断把新建的目标目录也读进来，导致无限递归。
    const rel = path.relative(path.resolve(src), path.resolve(dest));
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
        throw new Error('不能把文件夹复制到自身或其子目录');
    }

    if (!fs.existsSync(dest)) {
        fs.mkdirSync(dest, { recursive: true });
    }

    const entries = fs.readdirSync(src, { withFileTypes: true });

    for (const entry of entries) {
        const srcPath = path.join(src, entry.name);
        const destPath = path.join(dest, entry.name);

        if (entry.isDirectory()) {
            copyDirectorySync(srcPath, destPath);
        } else {
            fs.copyFileSync(srcPath, destPath);
        }
    }
}

function getUniquePath(targetDir: string, fileName: string): string {
    const ext = path.extname(fileName);
    const base = path.basename(fileName, ext);
    let index = 1;
    let candidate = path.join(targetDir, `${base} (${index})${ext}`);
    while (fs.existsSync(candidate)) {
        index++;
        candidate = path.join(targetDir, `${base} (${index})${ext}`);
    }
    return candidate;
}

async function openFile() {
    try { logInfo('[打开文件] 打开对话框'); } catch (_) { }
    const result = await dialog.showOpenDialog(mainWindow as BrowserWindow, {
        properties: ['openFile'],
        filters: [
            { name: 'C++ Files', extensions: ['cpp', 'cxx', 'cc', 'c'] },
            { name: 'Text Files', extensions: ['txt', 'in', 'out'] },
            { name: 'All Files', extensions: ['*'] }
        ]
    });

    if (!result.canceled && result.filePaths.length > 0) {
        const filePath = result.filePaths[0];
        registerApprovedPath(filePath);
        try {
            logInfo('[打开文件] 选择路径:', filePath);
            const buffer = fs.readFileSync(filePath);
            try { logInfo('[打开文件] 文件大小(bytes):', buffer.length); } catch (_) { }
            const isBinary = buffer.some(byte => byte === 0 || (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13));

            if (isBinary) {
                logWarn('[打开文件] 检测到二进制文件，发送提示，文件名:', path.basename(filePath));
                mainWindow?.webContents.send('file-open-binary', path.basename(filePath));
            } else {
                const content = buffer.toString('utf8');
                try { logInfo('[打开文件] 文本文件读取成功，内容长度:', content.length); } catch (_) { }
                mainWindow?.webContents.send('file-opened', {
                    fileName: path.basename(filePath),
                    filePath: filePath,
                    content: content
                });
                try { logInfo('[打开文件] 已发送 file-opened 事件'); } catch (_) { }
            }
        } catch (error) {
            logError('打开文件失败:', error);
            dialog.showErrorBox('错误', `无法打开文件: ${(error as Error).message}`);
        }
    } else {
        try { logInfo('[打开文件] 用户取消或未选择文件'); } catch (_) { }
    }
}

function updateRecentFiles(filePath: string) {
    if (!settings.recentFiles) {
        settings.recentFiles = [];
    }

    try {
        if (filePath && fs.existsSync(filePath)) {
            const stat = fs.statSync(filePath);
            if (stat.isFile()) {
                const dir = path.dirname(filePath);
                logInfo('[最近列表] 传入为文件路径，已转换为目录:', filePath, '->', dir);
                filePath = dir;
            }
        }
    } catch (e: unknown) {
        logWarn('[最近列表] 检测/转换路径失败，原样使用:', filePath, (e as Error).message);
    }

    settings.recentFiles = (settings.recentFiles as { path: string; name: string; lastAccessed: string }[]).filter(item => item.path !== filePath);

    settings.recentFiles.unshift({
        path: filePath,
        name: path.basename(filePath),
        lastAccessed: new Date().toISOString()
    });

    if (settings.recentFiles.length > 10) {
        settings.recentFiles = settings.recentFiles.slice(0, 10);
    }
}

async function openFolder() {
    const result = await dialog.showOpenDialog(mainWindow as BrowserWindow, {
        properties: ['openDirectory', 'createDirectory']
    });

    if (!result.canceled && result.filePaths.length > 0) {
        let selectedPath = result.filePaths[0];
        if (selectedPath) {
            registerApprovedPath(selectedPath);
            try {
                const stat = fs.statSync(selectedPath);
                if (stat.isFile()) {
                    selectedPath = path.dirname(selectedPath);
                    logInfo('[打开工作区] 选择为文件，已自动转换为目录:', selectedPath);
                }
            } catch (e: unknown) {
                logWarn('[打开工作区] 读取选中路径信息失败，将直接尝试作为目录:', (e as Error).message);
            }

            settings.lastOpen = selectedPath;

            updateRecentFiles(selectedPath);

            saveSettings();

            currentExternalWorkspacePath = selectedPath;

            mainWindow?.webContents.send('folder-opened', selectedPath);
        }
    }
}

async function saveAsFile() {
    const result = await dialog.showSaveDialog(mainWindow as BrowserWindow, {
        filters: [
            { name: 'C++ Files', extensions: ['cpp'] },
            { name: 'Text Files', extensions: ['txt'] },
            { name: 'All Files', extensions: ['*'] }
        ]
    });

    if (!result.canceled) {
        registerApprovedPath(result.filePath);
        mainWindow?.webContents.send('file-save-as', result.filePath);
    }
}

let compilerSettingsWindow: BrowserWindow | null = null;
let editorSettingsWindow: BrowserWindow | null = null;
let codeTemplatesWindow: BrowserWindow | null = null;
let backupSettingsWindow: BrowserWindow | null = null;

function localizedSettingWindowTitle(key: string): string {
    const lang = String(settings?.language || 'zh-cn').toLowerCase();
    const en = lang.startsWith('en');
    const titles = {
        compiler: en ? 'Compiler Settings' : '编译器设置',
        editor: en ? 'Editor Settings' : '编辑器设置',
        templates: en ? 'Code Template Settings' : '代码模板设置',
        backup: en ? 'Settings Backup' : '设置备份设置'
    };
    return (titles as Record<string, string>)[key] || '';
}

function lockSettingsWindowTitle(win: BrowserWindow | null, key: string) {
    if (!win) return;
    const title = localizedSettingWindowTitle(key);
    if (title) win.setTitle(title);
    // 页面 <title> 会覆盖窗口标题；阻止它，避免英文环境下闪现中文标题。
    (win as unknown as { on(event: string, listener: (event: Event) => void): void }).on('page-title-updated', (event: Event) => event.preventDefault());
    win.webContents.on('did-finish-load', () => {
        if (title && !win.isDestroyed()) win.setTitle(title);
    });
}

function openCompilerSettings() {
    if (compilerSettingsWindow) {
        compilerSettingsWindow.focus();
        return;
    }

    compilerSettingsWindow = new BrowserWindow({
        width: 800,
        height: 600,
        parent: mainWindow || undefined as BrowserWindow | undefined,
        modal: true,
        resizable: false,
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: false,
            webSecurity: false
        },
        title: localizedSettingWindowTitle('compiler'),
        icon: getUserIconPath()
    } as ConstructorParameters<typeof BrowserWindow>[0]);
    lockSettingsWindowTitle(compilerSettingsWindow, 'compiler');

    compilerSettingsWindow.loadFile('src/renderer/settings/compiler.html');

    compilerSettingsWindow.on('closed', () => {
        compilerSettingsWindow = null;
    });
}

function openEditorSettings() {

    if (editorSettingsWindow) {
        logInfo('编辑器设置窗口已存在，聚焦窗口');
        editorSettingsWindow.focus();
        return;
    }

    logInfo('创建新的编辑器设置窗口');
    editorSettingsWindow = new BrowserWindow({
        width: 900,
        height: 700,
        parent: mainWindow || undefined as BrowserWindow | undefined,
        modal: true,
        resizable: true,
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: false,
            webSecurity: false
        },
        title: localizedSettingWindowTitle('editor'),
        icon: getUserIconPath()
    } as ConstructorParameters<typeof BrowserWindow>[0]);
    lockSettingsWindowTitle(editorSettingsWindow, 'editor');

    editorSettingsWindow.loadFile('src/renderer/settings/editor.html', { query: { theme: settings.theme } });

    editorSettingsWindow.on('closed', () => {
        logInfo('编辑器设置窗口已关闭');
        editorSettingsWindow = null;
    });

    editorSettingsWindow.webContents.on('did-finish-load', () => {
        logInfo('编辑器设置页面加载完成');
    });

    editorSettingsWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
        logError('编辑器设置页面加载失败:', errorCode, errorDescription);
    });
}

function openCodeTemplates() {
    if (codeTemplatesWindow) {
        codeTemplatesWindow.focus();
        return;
    }

    codeTemplatesWindow = new BrowserWindow({
        width: 800,
        height: 650,
        parent: mainWindow || undefined as BrowserWindow | undefined,
        modal: true,
        resizable: true,
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: false,
            webSecurity: false
        },
        title: localizedSettingWindowTitle('templates'),
        icon: getUserIconPath()
    } as ConstructorParameters<typeof BrowserWindow>[0]);
    lockSettingsWindowTitle(codeTemplatesWindow, 'templates');

    codeTemplatesWindow.loadFile('src/renderer/settings/templates.html');

    codeTemplatesWindow.on('closed', () => {
        codeTemplatesWindow = null;
    });
}

function openBackupSettings() {
    if (backupSettingsWindow) {
        backupSettingsWindow.focus();
        return;
    }

    backupSettingsWindow = new BrowserWindow({
        width: 780,
        height: 560,
        parent: mainWindow || undefined as BrowserWindow | undefined,
        modal: true,
        resizable: false,
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: false,
            webSecurity: false
        },
        title: localizedSettingWindowTitle('backup'),
        icon: getUserIconPath()
    } as ConstructorParameters<typeof BrowserWindow>[0]);
    lockSettingsWindowTitle(backupSettingsWindow, 'backup');

    backupSettingsWindow.loadFile('src/renderer/settings/backup.html', { query: { theme: settings.theme } });

    backupSettingsWindow.on('closed', () => {
        backupSettingsWindow = null;
    });
}

async function checkForUpdates(isManual = false) {
    try {
        if (hasPendingUpdateToInstall()) {
            if (isManual) {
                dialog.showMessageBox(mainWindow as BrowserWindow, {
                    type: 'info',
                    title: '检查更新',
                    message: '已有更新等待安装',
                    detail: '请先退出 OICPP 完成当前更新安装，安装完成后再检查更新。'
                });
            }
            return;
        }

        if (isManual && isAutoUpdateCheckInProgress) {
            dialog.showMessageBox(mainWindow as BrowserWindow, {
                type: 'info',
                title: '检查更新',
                message: '正在执行启动自动检查',
                detail: '请等待自动检查完成后，再进行手动检查更新。'
            });
            return;
        }

        if (isUpdateDownloading) {
            if (isManual) {
                const state = getUpdateDownloadState();
                const versionSuffix = state.version ? ` (${state.version})` : '';
                dialog.showMessageBox(mainWindow as BrowserWindow, {
                    type: 'info',
                    title: '检查更新',
                    message: '更新下载进行中',
                    detail: `当前正在后台下载更新${versionSuffix}，进度 ${state.progress}%。`
                });
            }
            return;
        }

        logInfo('开始检查更新...');
        logInfo('检查类型:', isManual ? '手动检查' : '自动检查');

        const response = await fetch('https://oicppide.com/api/checkUpdate');
        logInfo('请求更新API状态码:', response.status);

        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        const updateInfo = await response.json();

        const currentVersion = APP_VERSION; // 当前程序版本
        const latestVersion = pickUpdateTargetVersion(updateInfo);
        // 服务器 description 只对应 latestVersion，切到稳定版时不要展示 beta 的更新说明。
        const description = versionsEqual(latestVersion, updateInfo.latestVersion) ? (updateInfo.description || '') : '';

        logInfo('[更新] 检查完成:', {
            channel: settings.receiveBetaUpdates === true ? 'beta' : 'stable',
            currentVersion,
            targetVersion: latestVersion || '(无)',
            rawLatest: updateInfo.latestVersion || '',
            rawStable: updateInfo.latestStableVersion || '',
            rawPreview: updateInfo.latestPreviewVersion || ''
        });

        try {
            settings.lastUpdateCheck = new Date().toISOString();
            saveSettings();
        } catch (_) { }

        const hasUpdate = compareVersions(currentVersion, latestVersion, settings.receiveBetaUpdates === true);

        if (hasUpdate) {
            logInfo('发现新版本:', latestVersion);

            const formattedDescription = description.replace(/\\n/g, '\n');
            if (isManual) {
                const channelLabel = settings.receiveBetaUpdates === true ? '（Beta 通道）' : '';
                dialog.showMessageBox(mainWindow as BrowserWindow, {
                    type: 'info',
                    title: '发现新版本',
                    message: `发现新版本 ${latestVersion}${channelLabel}`,
                    detail: formattedDescription || '已开始后台下载更新包。'
                }).catch(() => { });
            }
            downloadAndInstallUpdate(updateInfo, { isManual });
        } else {
            logInfo('当前已是最新版本');
            if (isManual) {
                // 关闭 beta 更新时如果服务器已有更新的预览版，顺便告知用户去哪里开启，
                // 避免用户以为“预览版永远收不到”。
                let detail = `您当前使用的版本 ${currentVersion} 已是最新版本。`;
                if (settings.receiveBetaUpdates === true) {
                    detail += '\n\n当前使用 Beta 通道，开启期间的预览版也会作为可用更新。';
                } else {
                    const previewVersion = String(updateInfo.latestPreviewVersion || updateInfo.latestVersion || '').trim();
                    if (/-[0-9A-Za-z]/.test(previewVersion) && compareVersions(currentVersion, previewVersion, true)) {
                        detail += `\n\n如需体验预览版 ${previewVersion}，可在“编辑器设置 → 编辑器行为 → 接收 beta 更新”中开启。`;
                    }
                }
                dialog.showMessageBox(mainWindow as BrowserWindow, {
                    type: 'info',
                    title: '检查更新',
                    message: '当前已是最新版本',
                    detail
                });
            }
        }
    } catch (error) {
        logError('检查更新失败:', error);
        if (isManual) {
            dialog.showMessageBox(mainWindow as BrowserWindow, {
                type: 'error',
                title: '检查更新失败',
                message: '无法连接到更新服务器',
                detail: '请检查网络连接或稍后重试。'
            });
        }
    }
}

async function cleanupOldInstallers(keepFile: string | null | undefined = null) {
    try {
        const userOicppDir = path.join(os.homedir(), '.oicpp');
        if (!fs.existsSync(userOicppDir)) {
            return;
        }

        logInfo('[更新] 开始清理旧的安装包...');
        const files = await fs.promises.readdir(userOicppDir);
        
        // 匹配安装包文件名模式: OICPP-x.y.z-Setup.exe/.deb/.rpm/.dmg/.pkg/.zip
        // 使用更严格的版本号格式：主版本.次版本.修订号
        const installerPattern = /^OICPP-\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?-Setup\.(exe|deb|rpm|dmg|pkg|zip)$/i;
        
        const deletePromises = [] as Promise<{ file: string; success: boolean; error?: unknown }>[];
        
        for (const file of files) {
            if (installerPattern.test(file)) {
                const filePath = path.join(userOicppDir, file);
                
                // 如果指定了要保留的文件，跳过该文件
                if (keepFile && filePath === keepFile) {
                    logInfo('[更新] 保留当前安装包:', file);
                    continue;
                }
                
                // 异步删除文件，收集所有 promise，确保错误也被捕获
                deletePromises.push(
                    fs.promises.unlink(filePath)
                        .then(() => ({ file, success: true }))
                        .catch((error: unknown) => ({ file, success: false, error }))
                );
            }
        }
        
        // 等待所有删除操作完成，使用 allSettled 确保所有操作都执行
        const results = await Promise.allSettled(deletePromises);
        
        let cleanedCount = 0;
        for (const result of results) {
            if (result.status === 'fulfilled') {
                if (result.value.success) {
                    logInfo('[更新] 已删除旧安装包:', result.value.file);
                    cleanedCount++;
                } else {
                    logWarn('[更新] 无法删除旧安装包:', result.value.file, (result.value.error as { message?: string } | null | undefined)?.message || result.value.error);
                }
            } else {
                logWarn('[更新] 删除操作失败:', (result.reason as { message?: string } | null | undefined)?.message || result.reason);
            }
        }
        
        if (cleanedCount > 0) {
            logInfo(`[更新] 共清理了 ${cleanedCount} 个旧安装包`);
        } else {
            logInfo('[更新] 没有发现需要清理的旧安装包');
        }
    } catch (error) {
        logWarn('[更新] 清理旧安装包时出错:', (error as Error).message);
    }
}

function promptLinuxManualInstall(pendingUpdate: { installerPath?: string; description?: string; version?: string } | null | undefined) {
    if (!pendingUpdate || !pendingUpdate.installerPath) return;
    const updateDesc = String(pendingUpdate.description || '').replace(/\\n/g, '\n').trim();
    const detailParts = [
        `安装包已下载到：\n${pendingUpdate.installerPath}`,
        '请手动运行安装包完成更新。'
    ];
    if (updateDesc) {
        detailParts.push('\n更新内容：');
        detailParts.push(updateDesc);
    }

    dialog.showMessageBox(mainWindow as BrowserWindow, {
        type: 'info',
        title: '更新包已下载',
        message: `版本 ${pendingUpdate.version || ''} 已下载完成`,
        detail: detailParts.join('\n'),
        buttons: ['打开所在目录', '知道了'],
        defaultId: 0
    }).then((result: { response: number }) => {
        if (result.response === 0) {
            try { electronShell.showItemInFolder(pendingUpdate.installerPath as string); } catch (_) { }
        }
    }).catch(() => { });
}

async function downloadAndInstallUpdate(updateInfo: { description?: string; latestVersion?: string } | null = null, options: { [key: string]: unknown } = {}) {
    try {
        logInfo('=== 开始下载安装程序(静默) ===');
        const isManual = !!options.isManual;

        if (isUpdateDownloading) {
            logInfo('[更新] 已有静默下载进行中，忽略本次调用');
            return;
        }

        let latestVersion = updateInfo ? pickUpdateTargetVersion(updateInfo) : '';
        let updateDescription = updateInfo?.description || '';
        if (!latestVersion) {
            try {
                const versionResponse = await fetch('https://oicppide.com/api/checkUpdate');
                if (versionResponse.ok) {
                    const versionInfo = await versionResponse.json();
                    latestVersion = pickUpdateTargetVersion(versionInfo);
                    updateDescription = versionsEqual(latestVersion, versionInfo.latestVersion)
                        ? (versionInfo.description || '')
                        : '';
                }
            } catch (e: unknown) {
                logWarn('[更新] 获取远程版本失败，放弃下载');
                return;
            }
        }
        if (!latestVersion) return;

        if (updateInfo && !versionsEqual(latestVersion, updateInfo.latestVersion || '')) {
            updateDescription = '';
        }

        if (!compareVersions(APP_VERSION, latestVersion, settings.receiveBetaUpdates === true)) {
            logInfo('[更新] 目标版本不高于当前版本，跳过下载:', {
                latestVersion,
                appVersion: APP_VERSION
            });
            return;
        }

        if (currentDownloadingVersion === latestVersion) {
            logInfo('[更新] 同版本正在下载，跳过');
            return;
        }

        const systemCandidates = process.platform === 'win32'
            ? ['win']
            : (process.platform === 'darwin' ? ['mac', 'macos', 'darwin'] : ['linux']);

        let filelist: { files: { name: string; downloadUrl: string }[] } | null = null;
        for (const sysParam of systemCandidates) {
            try {
                const filelistResp = await fetch(`https://oicppide.com/api/getUpdateFilelist?version=${encodeURIComponent(latestVersion)}&sys=${sysParam}`);
                if (!filelistResp.ok) {
                    continue;
                }
                const data = await filelistResp.json();
                if (data && Array.isArray(data.files) && data.files.length > 0) {
                    filelist = data;
                    break;
                }
            } catch (_) { }
        }

        if (!filelist || !filelist.files || filelist.files.length === 0) {
            logWarn('[更新] 文件列表为空');
            return;
        }

        let installerFile: { name: string; downloadUrl: string } | null = null;
        if (process.platform === 'win32') {
            installerFile = filelist.files.find(f => /\.exe$/i.test(f.name)) || null;
        } else if (process.platform === 'linux') {
            installerFile = filelist.files.find(f => /\.deb$/i.test(f.name)) || filelist.files.find(f => /\.rpm$/i.test(f.name)) || null;
        } else if (process.platform === 'darwin') {
            installerFile = filelist.files.find(f => /\.dmg$/i.test(f.name))
                || filelist.files.find(f => /\.pkg$/i.test(f.name))
                || filelist.files.find(f => /\.zip$/i.test(f.name)) || null;
        }
        if (!installerFile || !installerFile.downloadUrl) {
            logWarn('[更新] 未找到可用安装包');
            return;
        }

        // 防御服务器把其它版本的安装包归到当前版本下（issue：升级 1.6.2 实际装了 1.6.2-beta1）。
        const installerFileVersion = extractVersionFromInstallerName(installerFile.name);
        if (installerFileVersion && !versionsEqual(installerFileVersion, latestVersion)) {
            logError('[更新] 安装包版本与目标版本不一致，已取消自动安装:', {
                targetVersion: latestVersion,
                installerFile: installerFile.name
            });
            notifyUser(
                '更新已取消',
                `更新服务器提供的安装包为 ${installerFileVersion}，与目标版本 ${latestVersion} 不一致，已停止自动安装。`,
                'error'
            );
            return;
        }

        const userOicppDir = path.join(os.homedir(), '.oicpp');
        if (!fs.existsSync(userOicppDir)) fs.mkdirSync(userOicppDir, { recursive: true });
        
        // 在下载新安装包之前，清理旧的安装包
        await cleanupOldInstallers();
        
        const installerPath = path.join(userOicppDir, installerFile.name);

        if (fs.existsSync(installerPath)) {
            logInfo('[更新] 安装程序已存在，复用已有文件');
        } else {
            setUpdateDownloadState({ downloading: true, version: latestVersion, progress: 0 });
            notifyUser('更新下载已开始', `正在后台下载 ${latestVersion}，可继续正常使用。`, 'info');
            const downloader = new MultiThreadDownloader({
                maxConcurrency: 16,
                chunkSize: 1024 * 1024 * 2,
                timeout: 45000,
                retryCount: 8,
                progressCallback: (progress) => {
                    if (!progress || (progress.type !== 'single' && progress.type !== 'multi')) {
                        return;
                    }
                    const next = Number(progress.progress);
                    if (!Number.isFinite(next)) {
                        return;
                    }
                    const rounded = Math.max(0, Math.min(100, Math.round(next)));
                    if (rounded !== Math.round(currentUpdateDownloadProgress || 0)) {
                        currentUpdateDownloadProgress = rounded;
                        broadcastUpdateDownloadState();
                    }
                }
            });
            try {
                await downloader.download(installerFile.downloadUrl, installerPath);
                logInfo('[更新] 静默下载完成');
                if (process.platform === 'win32') {
                    notifyUser('更新下载完成', `版本 ${latestVersion} 已下载完成，关闭 OICPP 后将自动安装。`, 'success');
                } else {
                    notifyUser('更新下载完成', `版本 ${latestVersion} 已下载完成，请手动运行安装包完成更新。`, 'success');
                }
            } catch (e: unknown) {
                logError('[更新] 静默下载失败:', (e as Error).message);
                setUpdateDownloadState({ downloading: false, version: '', progress: 0 });
                notifyUser('更新下载失败', `后台下载失败: ${(e as Error).message || '请稍后重试'}`, 'error');
                dialog.showMessageBox(mainWindow as BrowserWindow, {
                    type: 'error',
                    title: '更新下载失败',
                    message: '更新下载安装程序失败',
                    detail: (e as Error).message || '请稍后重试'
                });
                return;
            } finally {
                setUpdateDownloadState({ downloading: false, version: '', progress: 0 });
            }
        }

        settings.pendingUpdate = {
            version: latestVersion,
            installerPath,
            installerName: installerFile.name,
            description: updateDescription || '',
            autoInstallOnQuit: process.platform === 'win32',
            downloadTime: new Date().toISOString()
        };
        saveSettings();
        broadcastUpdateDownloadState();

        if (process.platform === 'win32') {
            armPendingUpdateSilentInstallOnQuit(isManual ? '手动检查更新' : '启动自动检查更新');
        } else {
            promptLinuxManualInstall(settings.pendingUpdate);
        }
    } catch (error) {
        setUpdateDownloadState({ downloading: false, version: '', progress: 0 });
        logError('[更新] 更新流程异常:', (error as Error).message);
        dialog.showMessageBox(mainWindow as BrowserWindow, {
            type: 'error',
            title: '更新失败',
            message: '获取更新或下载时出现错误',
            detail: (error as Error).message || ''
        });
    }
}

function launchInstallerDetached(installerPath: string, installerArgs: string[] = []) {

    const child = spawn(installerPath, Array.isArray(installerArgs) ? installerArgs : [], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
    });
    child.on('error', (err) => {
        try { logError('[更新] 启动安装程序失败:', (err as { message?: string } | null | undefined)?.message || err); } catch (_) { }
        try {
            const shell = electronShell;
            shell.openPath(installerPath).catch(() => { });
        } catch (_) { }
    });
    child.unref();
}

function armInstallerLaunchOnQuit(installerPath: string, installerArgs: string[] = []) {
    if (!installerPath || process.platform !== 'win32') return;
    pendingInstallerLaunch = { installerPath, installerArgs, requestedAt: Date.now() };
    pendingInstallerLaunchArmed = true;
    ensureInstallerLaunchOnQuitHook();
}

function ensureInstallerLaunchOnQuitHook() {
    if (installerLaunchOnQuitHooked) return;
    installerLaunchOnQuitHooked = true;
    app.on('will-quit', () => {
        flushPendingInstallerLaunch();
    });
}

function flushPendingInstallerLaunch() {
    const launchInfo = pendingInstallerLaunch;
    pendingInstallerLaunch = null;
    pendingInstallerLaunchArmed = false;
    if (!launchInfo || !launchInfo.installerPath) return;
    if (!fs.existsSync(launchInfo.installerPath)) {
        try { logWarn('[更新] 安装程序已不存在，跳过自动安装:', launchInfo.installerPath); } catch (_) { }
        return;
    }
    try {
        launchInstallerDetached(launchInfo.installerPath, launchInfo.installerArgs || []);
        logInfo('[更新] 应用退出后已尝试启动安装程序');
    } catch (err) {
        logError('[更新] 退出后启动安装程序失败:', (err as { message?: string } | null | undefined)?.message || err);
    }
}

function runInstaller(installerPath: string) {
    try {
        logInfo('准备运行安装程序:', installerPath);
        if (!fs.existsSync(installerPath)) throw new Error('安装程序文件不存在');
        const isWindows = process.platform === 'win32';

        if (!isWindows) {
            const shell = electronShell;
            const openPromise = (process.platform === 'linux' || process.platform === 'darwin')
                ? shell.openPath(installerPath)
                : shell.openExternal(installerPath);
            openPromise.catch(() => { });
            return;
        }

        try {
            dialog.showMessageBoxSync({
                type: 'info',
                title: '即将安装更新',
                message: 'OICPP 将在退出后自动安装更新',
                detail: '请不要关闭电脑，安装过程将自动完成，预计需要 1-2 分钟。',
                buttons: ['确定'],
                defaultId: 0
            });
        } catch (_) { }

        allowQuitForPendingUpdateInstall = true;
        armInstallerLaunchOnQuit(installerPath);

        if (mainWindow && !mainWindow?.isDestroyed()) {
            armAllowMainWindowClose(SAVE_ALL_TIMEOUT + 10000);
            requestSaveAllAndClose('更新安装');
        } else {
            app.quit();
        }

        setTimeout(() => {
            try { app.quit(); } catch (_) { }
        }, SAVE_ALL_TIMEOUT + 8000);
    } catch (error) {
        logError('运行安装程序失败:', error);
        let errorDetail = `错误信息: ${(error as Error).message}\n\n安装程序位置: ${installerPath}\n\n您可以手动运行安装程序来完成更新。`;
        dialog.showMessageBox(mainWindow as BrowserWindow, {
            type: 'error',
            title: '无法启动安装程序',
            message: '自动启动安装程序失败',
            detail: errorDetail,
            buttons: ['打开安装程序所在文件夹', '确定']
        }).then(res => { if (res.response === 0) electronShell.showItemInFolder(installerPath); });
    }
}

function restoreSettingsBackupLinux() {
    if (process.platform !== 'linux') return;
    try {
        const backupFile = path.join(os.tmpdir(), 'oicpp_backup', 'settings.json');
        if (!fs.existsSync(backupFile)) return;
        const settingsPath = getSettingsPath();
        let needRestore = !fs.existsSync(settingsPath);
        if (!needRestore) {
            try {
                const stat = fs.statSync(settingsPath);
                if (stat.size < 10) needRestore = true; // 基本空文件
            } catch (_) { needRestore = true; }
        }
        if (needRestore) {
            const targetDir = path.dirname(settingsPath);
            if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
            fs.copyFileSync(backupFile, settingsPath);
            logInfo('[启动] 已从临时备份恢复 settings.json');
        }
        try { fs.unlinkSync(backupFile); } catch (_) { }
    } catch (e: unknown) { logWarn('[启动] 恢复 Linux 设置备份失败(可忽略):', (e as Error).message); }
}

function ensureUserIconForLinux() {
    if (process.platform !== 'linux') return;
    try {
        const userIcon = path.join(os.homedir(), '.oicpp', 'oicpp.ico');
        if (!fs.existsSync(userIcon)) {
            const srcIcon = path.join(__dirname, '../oicpp.ico');
            if (fs.existsSync(srcIcon)) {
                const dir = path.dirname(userIcon);
                if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
                fs.copyFileSync(srcIcon, userIcon);
                logInfo('[启动] 已复制图标到用户目录 (Linux)');
            }
        }
    } catch (e: unknown) { logWarn('[启动] 复制 Linux 图标失败(可忽略):', (e as Error).message); }
}

function checkPendingUpdate() {
    if (settings.pendingUpdate) {
        const pendingUpdate = settings.pendingUpdate;
        if (!isValidPendingUpdate(pendingUpdate)) {
            logWarn('[更新] 已丢弃非法待安装更新记录:', pendingUpdate?.installerPath || pendingUpdate);
            delete (settings as { pendingUpdate?: Record<string, unknown> | null }).pendingUpdate;
            saveSettings();
            return;
        }

        // 正式通道不允许安装预发布包（历史记录可能残留 beta，或在 beta 通道下载后关闭了 beta）。
        const pendingIsPreRelease = /-[0-9A-Za-z]/.test(String(pendingUpdate.version || '').trim());
        if (pendingIsPreRelease && settings.receiveBetaUpdates !== true) {
            logWarn('[更新] 正式通道丢弃预发布安装包:', pendingUpdate.version);
            const stalePreviewInstaller = (pendingUpdate.installerPath as string) || '';
            delete (settings as { pendingUpdate?: Record<string, unknown> | null }).pendingUpdate;
            delete (settings as { postInstallNotice?: Record<string, unknown> | null }).postInstallNotice;
            saveSettings();
            try {
                if (stalePreviewInstaller && fs.existsSync(stalePreviewInstaller)) {
                    fs.unlinkSync(stalePreviewInstaller);
                    logInfo('[更新] 已删除预发布安装包:', stalePreviewInstaller);
                }
            } catch (err) {
                logWarn('[更新] 删除预发布安装包失败:', (err as { message?: string } | null | undefined)?.message || err);
            }
            broadcastUpdateDownloadState();
            return;
        }

        // 安装包版本不比当前版本新（例如刚完成升级、或版本号写错）时，
        // 继续保留它只会让每次退出都提示“安装更新”（issue #547）。
        if (!compareVersions(APP_VERSION, pendingUpdate.version, true)) {
            logInfo('[更新] 待安装更新版本不高于当前版本，已丢弃:', {
                pendingVersion: pendingUpdate.version,
                appVersion: APP_VERSION
            });
            const staleInstaller = typeof pendingUpdate.installerPath === 'string' ? pendingUpdate.installerPath : '';
            delete (settings as { pendingUpdate?: Record<string, unknown> | null }).pendingUpdate;
            delete (settings as { postInstallNotice?: Record<string, unknown> | null }).postInstallNotice;
            saveSettings();
            try {
                if (staleInstaller && fs.existsSync(staleInstaller)) {
                    fs.unlinkSync(staleInstaller);
                    logInfo('[更新] 已删除过期的安装包:', staleInstaller);
                }
            } catch (err) {
                logWarn('[更新] 删除过期安装包失败:', (err as { message?: string } | null | undefined)?.message || err);
            }
            broadcastUpdateDownloadState();
            return;
        }

        logInfo('发现待安装的更新:', pendingUpdate);

        if (process.platform === 'win32' && pendingUpdate.autoInstallOnQuit !== true) {
            pendingUpdate.autoInstallOnQuit = true;
            settings.pendingUpdate = pendingUpdate;
            saveSettings();
        }

        if (typeof pendingUpdate.installerPath === 'string' && fs.existsSync(pendingUpdate.installerPath)) {
            if (process.platform === 'win32') {
                armPendingUpdateSilentInstallOnQuit('启动恢复待安装更新');
                notifyUser('更新已准备就绪', `版本 ${pendingUpdate.version || ''} 将在退出 OICPP 时自动安装。`, 'info');
            } else {
                setTimeout(() => {
                    promptLinuxManualInstall(pendingUpdate);
                }, 1500);
            }
        } else {

            delete (settings as { pendingUpdate?: Record<string, unknown> | null }).pendingUpdate;
            saveSettings();
            broadcastUpdateDownloadState();
        }
    }
}

const UPDATE_CHECK_INTERVAL_MS = 3 * 60 * 60 * 1000;
let updateCheckTimerId: NodeJS.Timeout | null = null;

function getLastUpdateCheckTimestamp() {
    const value = settings.lastUpdateCheck;
    if (!value) {
        return 0;
    }

    const timestamp = new Date(value).getTime();
    return Number.isFinite(timestamp) ? timestamp : 0;
}

function scheduleNextUpdateCheck(delayMs = UPDATE_CHECK_INTERVAL_MS) {
    if (updateCheckTimerId) {
        clearTimeout(updateCheckTimerId);
    }

    updateCheckTimerId = setTimeout(() => {
        updateCheckTimerId = null;
        checkDailyUpdate().catch(err => logError('定时检查更新失败:', err));
    }, delayMs);
}

async function checkDailyUpdate(): Promise<void> {
    if (hasPendingUpdateToInstall()) {
        logInfo('已有待安装更新，停止自动检查更新直到安装完成');
        return;
    }

    const lastCheckTimestamp = getLastUpdateCheckTimestamp();
    const now = Date.now();
    const elapsed = lastCheckTimestamp > 0 ? now - lastCheckTimestamp : Number.POSITIVE_INFINITY;
    const remainingMs = lastCheckTimestamp > 0 ? Math.max(0, UPDATE_CHECK_INTERVAL_MS - elapsed) : 0;

    logInfo('启动时检查更新...');
    logInfo('上次检查时间:', lastCheckTimestamp > 0 ? new Date(lastCheckTimestamp).toISOString() : '从未检查');

    return new Promise<void>(resolve => {
        setTimeout(async () => {
            try {
                if (lastCheckTimestamp > 0 && elapsed < UPDATE_CHECK_INTERVAL_MS) {
                    logInfo('距离上次检查不足 3 小时，本次自动检查已跳过');
                } else {
                    logInfo('开始执行启动时自动检查更新');
                    await checkForUpdates(false); // false 表示自动检查
                }
            } catch (err) {
                logError('启动时检查更新失败:', err);
            } finally {
                scheduleNextUpdateCheck(lastCheckTimestamp > 0 && elapsed < UPDATE_CHECK_INTERVAL_MS ? remainingMs : UPDATE_CHECK_INTERVAL_MS);
                resolve();
            }
        }, 5000);
    });
}

function getSettingsPath() {
    const settingsDir = path.join(os.homedir(), '.oicpp');
    if (!fs.existsSync(settingsDir)) {
        fs.mkdirSync(settingsDir, { recursive: true });
    }
    return path.join(settingsDir, 'settings.json');
}

function loadSettings() {
    try {
        const settingsPath = getSettingsPath();

        settings = getDefaultSettings();

        if (fs.existsSync(settingsPath)) {
            const savedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
            const validKeys = ['compilerPath', 'debuggerPath', 'pythonInterpreterPath', 'compilerArgs', 'runMode', 'testlibPath', 'font', 'fontSize', 'terminalFontSize', 'terminalStartupCommand', 'syntaxCheckEnabled', 'lineHeight', 'theme', 'syntaxColorsByTheme', 'syntaxFontStyles', 'unifiedPreprocessorColor', 'syntaxColors', 'tabSize', 'formatterIndentStyle', 'clangFormatStyle', 'clangFormatRaw', 'fontLigaturesEnabled', 'enableAutoCompletion', 'foldingEnabled', 'stickyScrollEnabled', 'autoSave', 'autoSaveInterval', 'language', 'autoBackupSettings', 'receiveBetaUpdates', 'markdownMode', 'cppTemplate', 'codeSnippets', 'lastOpen', 'recentFiles', 'fileHistory', 'lastOpenTabs', 'lastUpdateCheck', 'pendingUpdate', 'postInstallNotice', 'windowOpacity', 'glassEffectEnabled', 'backgroundImage', 'keybindings', 'autoOpenLastWorkspace', 'account', 'runAllSamples'];
            let needsSaveAfterMigration = false;

            for (const key of validKeys) {
                if ((savedSettings as Record<string, unknown>)[key] !== undefined) {
                    (settings as Record<string, unknown>)[key] = (savedSettings as Record<string, unknown>)[key];
                }
            }
            normalizeSettingsRuntimeShape(settings);

            if (settings.pendingUpdate && !isValidPendingUpdate(settings.pendingUpdate)) {
                logWarn('[设置] 丢弃非法的 pendingUpdate 记录:', settings.pendingUpdate?.installerPath || settings.pendingUpdate);
                delete (settings as { pendingUpdate?: Record<string, unknown> | null }).pendingUpdate;
                needsSaveAfterMigration = true;
            }

            if (
                (!settings.syntaxColorsByTheme || Object.keys(settings.syntaxColorsByTheme).length === 0) &&
                settings.syntaxColors &&
                typeof settings.syntaxColors === 'object'
            ) {
                const currentTheme = typeof settings.theme === 'string' && settings.theme.trim() ? settings.theme.trim() : 'dark';
                settings.syntaxColorsByTheme = {
                    [currentTheme]: settings.syntaxColors
                };
                needsSaveAfterMigration = true;
            }
            if (needsSaveAfterMigration) {
                saveSettings();
            }

        } else {
            logInfo('设置文件不存在，使用默认设置');
            saveSettings();
        }
        if (process.platform !== 'win32' && !settings.compilerPath) {
            try {
                if (process.platform === 'darwin') {
                    if (fs.existsSync('/usr/bin/clang++')) {
                        settings.compilerPath = '/usr/bin/clang++';
                        logInfo('[设置] macOS 默认使用 /usr/bin/clang++');
                    } else if (fs.existsSync('/opt/homebrew/opt/llvm/bin/clang++')) {
                        settings.compilerPath = '/opt/homebrew/opt/llvm/bin/clang++';
                        logInfo('[设置] macOS 回退使用 /opt/homebrew/opt/llvm/bin/clang++');
                    } else if (fs.existsSync('/usr/bin/g++')) {
                        settings.compilerPath = '/usr/bin/g++';
                        logInfo('[设置] macOS 回退使用 /usr/bin/g++');
                    } else if (fs.existsSync('/bin/g++')) {
                        settings.compilerPath = '/bin/g++';
                        logInfo('[设置] macOS 回退使用 /bin/g++');
                    }
                } else if (fs.existsSync('/usr/bin/g++')) {
                    settings.compilerPath = '/usr/bin/g++';
                    logInfo('[设置] 非 Windows 平台默认使用 /usr/bin/g++');
                } else if (fs.existsSync('/bin/g++')) {
                    settings.compilerPath = '/bin/g++';
                    logInfo('[设置] 非 Windows 平台回退使用 /bin/g++');
                } else if (fs.existsSync('/usr/bin/clang++')) {
                    settings.compilerPath = '/usr/bin/clang++';
                    logInfo('[设置] 非 Windows 平台进一步回退使用 /usr/bin/clang++');
                }
                if (settings.compilerPath) saveSettings();
            } catch (e: unknown) {
                logWarn('[设置] 检测系统编译器失败:', (e as Error).message);
            }
        }

        const isIntegratedOnlyPlatform = process.platform === 'darwin' || process.platform === 'linux';
        if (isIntegratedOnlyPlatform) {
            const normalizedRunMode = normalizeRunModeForPlatform(settings.runMode, process.platform);
            const normalizedCompilerArgs = process.platform === 'darwin'
                ? normalizeCompilerArgsForPlatform(settings.compilerArgs, 'darwin')
                : settings.compilerArgs;
            const normalizedCompileAndRunShortcut = 'Ctrl+F11';
            const existingKeybindings = (settings.keybindings && typeof settings.keybindings === 'object'
                ? settings.keybindings
                : {}) as Record<string, string>;
            const existingCompileAndRun = typeof existingKeybindings.compileAndRun === 'string'
                ? existingKeybindings.compileAndRun.trim()
                : '';
            const shouldMigrateCompileAndRun = process.platform === 'darwin'
                && (!existingCompileAndRun || existingCompileAndRun.toUpperCase() === 'F11');

            if (shouldMigrateCompileAndRun) {
                settings.keybindings = {
                    ...existingKeybindings,
                    compileAndRun: normalizedCompileAndRunShortcut
                } as typeof settings.keybindings;
            }

            if (settings.runMode !== normalizedRunMode || settings.compilerArgs !== normalizedCompilerArgs || shouldMigrateCompileAndRun) {
                settings.runMode = normalizedRunMode;
                settings.compilerArgs = normalizedCompilerArgs;
                saveSettings();
            }
        }

        normalizeSettingsRuntimeShape(settings);

    } catch (error) {
        logError('加载设置失败:', error);
        settings = getDefaultSettings();
        normalizeSettingsRuntimeShape(settings);
        saveSettings();
    }
}

function mergeSettings(defaultSettings: Record<string, unknown>, userSettings: Record<string, unknown>) {
    const result = JSON.parse(JSON.stringify(defaultSettings));
    const validKeys = ['compilerPath', 'debuggerPath', 'pythonInterpreterPath', 'compilerArgs', 'runMode', 'testlibPath', 'font', 'fontSize', 'terminalFontSize', 'terminalStartupCommand', 'syntaxCheckEnabled', 'lineHeight', 'theme', 'syntaxColorsByTheme', 'syntaxFontStyles', 'unifiedPreprocessorColor', 'syntaxColors', 'tabSize', 'formatterIndentStyle', 'clangFormatStyle', 'clangFormatRaw', 'fontLigaturesEnabled', 'enableAutoCompletion', 'foldingEnabled', 'stickyScrollEnabled', 'autoSave', 'autoSaveInterval', 'language', 'autoBackupSettings', 'receiveBetaUpdates', 'markdownMode', 'cppTemplate', 'codeSnippets', 'windowOpacity', 'glassEffectEnabled', 'backgroundImage', 'keybindings', 'autoOpenLastWorkspace', 'account', 'runAllSamples'];

    for (const key of validKeys) {
        if (userSettings[key] !== undefined) {
            result[key] = userSettings[key];
        } else {
            result[key] = defaultSettings[key];
        }
    }

    return result;
}

function saveSettings() {
    try {
        const settingsPath = getSettingsPath();
        fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
        return true;
    } catch (error) {
        logError('保存设置失败:', error);
        return false;
    }
}

function updateSettings(settingsType: string | null, newSettings: Record<string, unknown>) {
    const previousSettings = settings;
    try {

        const validKeys = [
            'compilerPath', 'debuggerPath', 'pythonInterpreterPath', 'compilerArgs', 'runMode', 'testlibPath', 'font', 'fontSize', 'terminalFontSize', 'terminalStartupCommand', 'syntaxCheckEnabled', 'lineHeight', 'theme',
            'syntaxColorsByTheme', 'syntaxFontStyles', 'unifiedPreprocessorColor', 'syntaxColors', 'enableAutoCompletion', 'foldingEnabled', 'stickyScrollEnabled', 'fontLigaturesEnabled', 'cppTemplate', 'tabSize', 'formatterIndentStyle', 'clangFormatStyle', 'clangFormatRaw', 'autoSave', 'autoSaveInterval',
            'codeSnippets', 'windowOpacity', 'glassEffectEnabled', 'backgroundImage', 'markdownMode', 'keybindings',
            'fileHistory', 'lastOpenTabs', 'autoOpenLastWorkspace', 'language', 'autoBackupSettings', 'receiveBetaUpdates',
            'runAllSamples'
        ];

        for (const key in newSettings) {
            if (SETTINGS_ALLOWED_KEYS.has(key)) {
                let normalizedValue = newSettings[key];
                if (key === 'runMode') {
                    normalizedValue = normalizeRunModeForPlatform(newSettings[key]);
                } else if (key === 'compilerArgs') {
                    normalizedValue = normalizeCompilerArgsForPlatform(newSettings[key]);
                }
                logInfo(`更新设置键: ${key} = ${normalizedValue}`);
                (settings as Record<string, unknown>)[key] = normalizedValue;
            } else {
                logInfo(`忽略无效键: ${key}`);
            }
        }

        normalizeSettingsRuntimeShape(settings);

        if (!saveSettings()) {
            settings = previousSettings;
            throw new Error('设置写入磁盘失败');
        }
        scheduleAutoSettingsBackup('update-top-level-settings');

        if (newSettings && Object.prototype.hasOwnProperty.call(newSettings, 'keybindings')) {
            createMenuBar();
        }

        if (mainWindow) {
            mainWindow?.webContents.send('settings-changed', null, getPublicSettingsSnapshot());
        }

        if (newSettings.theme) {
            if (compilerSettingsWindow) {
                compilerSettingsWindow.webContents.send('theme-changed', newSettings.theme);
            }
            if (editorSettingsWindow) {
                editorSettingsWindow.webContents.send('theme-changed', newSettings.theme);
            }
            if (codeTemplatesWindow) {
                codeTemplatesWindow.webContents.send('theme-changed', newSettings.theme);
            }
            if (backupSettingsWindow) {
                backupSettingsWindow.webContents.send('theme-changed', newSettings.theme);
            }
        }

        if (newSettings.language) {
            if (editorSettingsWindow) {
                editorSettingsWindow.webContents.send('language-changed', newSettings.language);
            }
            if (compilerSettingsWindow) {
                compilerSettingsWindow.webContents.send('language-changed', newSettings.language);
            }
            if (codeTemplatesWindow) {
                codeTemplatesWindow.webContents.send('language-changed', newSettings.language);
            }
            if (backupSettingsWindow) {
                backupSettingsWindow.webContents.send('language-changed', newSettings.language);
            }
        }

        logInfo('设置已更新:', settings);
        return { success: true };
    } catch (error) {
        logError('更新设置失败:', error);
        return { success: false, error: (error as Error).message };
    }
}

function getResettableSettingsKeys() {
    return [
        'compilerPath', 'debuggerPath', 'pythonInterpreterPath', 'compilerArgs', 'runMode', 'testlibPath',
        'font', 'fontSize', 'terminalFontSize', 'terminalStartupCommand', 'syntaxCheckEnabled', 'lineHeight', 'theme', 'syntaxColorsByTheme', 'syntaxFontStyles', 'unifiedPreprocessorColor', 'syntaxColors',
        'tabSize', 'fontLigaturesEnabled', 'enableAutoCompletion', 'foldingEnabled', 'stickyScrollEnabled',
        'autoSave', 'autoSaveInterval', 'language', 'autoBackupSettings', 'receiveBetaUpdates', 'markdownMode', 'cppTemplate', 'codeSnippets',
        'windowOpacity', 'glassEffectEnabled', 'backgroundImage', 'keybindings', 'autoOpenLastWorkspace'
    ];
}

function resetSettings(settingsType = null) {
    try {
        const defaultSettings = getDefaultSettings();
        const resettableKeys = getResettableSettingsKeys();

        for (const key of resettableKeys) {
            if (Object.prototype.hasOwnProperty.call(defaultSettings, key)) {
                (settings as Record<string, unknown>)[key] = JSON.parse(JSON.stringify((defaultSettings as Record<string, unknown>)[key]));
            }
        }

        normalizeSettingsRuntimeShape(settings);

        saveSettings();

        if (mainWindow) {

            mainWindow?.webContents.send('settings-reset', getPublicSettingsSnapshot());
        }

        logInfo('所有设置已重置为默认值');
        return { success: true, settings: getPublicSettingsSnapshot() };
    } catch (error) {
        logError('重置设置失败:', error);
        return { success: false, error: (error as Error).message };
    }
}

function exportSettings(filePath: string) {
    try {
        const exportData = {
            version: APP_VERSION,
            timestamp: new Date().toISOString(),
            settings: settings
        };

        fs.writeFileSync(filePath, JSON.stringify(exportData, null, 2), 'utf8');
        logInfo('设置已导出到:', filePath);
        return { success: true };
    } catch (error) {
        logError('导出设置失败:', error);
        return { success: false, error: (error as Error).message };
    }
}

function importSettings(filePath: string) {
    try {
        if (!fs.existsSync(filePath)) {
            throw new Error('设置文件不存在');
        }

        const importData = JSON.parse(fs.readFileSync(filePath, 'utf8'));

        if (!importData.settings) {
            throw new Error('无效的设置文件格式');
        }

        const validKeys = ['compilerPath', 'compilerArgs', 'testlibPath', 'font', 'fontSize', 'terminalFontSize', 'terminalStartupCommand', 'syntaxCheckEnabled', 'lineHeight', 'theme', 'syntaxColorsByTheme', 'syntaxFontStyles', 'unifiedPreprocessorColor', 'syntaxColors', 'tabSize', 'formatterIndentStyle', 'clangFormatStyle', 'clangFormatRaw', 'fontLigaturesEnabled', 'enableAutoCompletion', 'foldingEnabled', 'stickyScrollEnabled', 'autoSave', 'autoSaveInterval', 'language', 'autoBackupSettings', 'receiveBetaUpdates', 'cppTemplate', 'codeSnippets', 'windowOpacity', 'glassEffectEnabled', 'backgroundImage', 'keybindings', 'runAllSamples'];
        const defaultSettings = getDefaultSettings();

        for (const key of validKeys) {
            if ((importData.settings as Record<string, unknown>)[key] !== undefined) {
                (settings as Record<string, unknown>)[key] = (importData.settings as Record<string, unknown>)[key];
            } else {
                (settings as Record<string, unknown>)[key] = (defaultSettings as Record<string, unknown>)[key];
            }
        }

        normalizeSettingsRuntimeShape(settings);

        saveSettings();

        if (mainWindow) {
            mainWindow?.webContents.send('settings-imported', getPublicSettingsSnapshot());
        }

        logInfo('设置已导入自:', filePath);
        return { success: true, settings: getPublicSettingsSnapshot() };
    } catch (error) {
        logError('导入设置失败:', error);
        return { success: false, error: (error as Error).message };
    }
}

let compilerSystemPathCache = {
    value: process.env.PATH || '',
    loadedAt: 0
};

function getCompilerSystemPathCached() {
    if (process.platform !== 'win32') {
        return process.env.PATH || '';
    }

    const now = Date.now();
    if (compilerSystemPathCache.value && (now - compilerSystemPathCache.loadedAt) < 5 * 60 * 1000) {
        return compilerSystemPathCache.value;
    }

    try {

        const systemPathCmd = 'reg query "HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment" /v PATH';
        const userPathCmd = 'reg query "HKEY_CURRENT_USER\\Environment" /v PATH';

        const systemPathOutput = execSync(systemPathCmd, {
            encoding: 'utf8',
            timeout: 3000
        });

        let userPathOutput = '';
        try {
            userPathOutput = execSync(userPathCmd, {
                encoding: 'utf8',
                timeout: 3000
            });
        } catch (_) { }

        const systemMatch = systemPathOutput.match(/PATH\s+REG_EXPAND_SZ\s+(.+)/i);
        const userMatch = userPathOutput.match(/PATH\s+REG_EXPAND_SZ\s+(.+)/i);
        const systemPathValue = systemMatch ? systemMatch[1].trim() : '';
        const userPathValue = userMatch ? userMatch[1].trim() : '';

        const merged = systemPathValue
            ? (userPathValue ? `${userPathValue};${systemPathValue}` : systemPathValue)
            : (process.env.PATH || '');

        compilerSystemPathCache = {
            value: merged,
            loadedAt: now
        };
        return merged;
    } catch (_) {
        const fallback = process.env.PATH || '';
        compilerSystemPathCache = {
            value: fallback,
            loadedAt: now
        };
        logInfo('[编译环境] 读取系统PATH失败，回退到当前进程PATH');
        return fallback;
    }
}

async function compileFile(options: Record<string, unknown>) {



    const { inputFile, outputFile, compilerPath, compilerArgs, workingDirectory } = options as { inputFile: string; outputFile: string; compilerPath: string; compilerArgs: string; workingDirectory: string; [key: string]: unknown };


    function parseArgsPreservingQuotes(argString: string): string[] {
        if (!argString || typeof argString !== 'string') return [];
        const args: string[] = [];
        let current = '';
        let inQuotes = false;
        let quoteChar: string | null = null; // ' or "
        for (let i = 0; i < argString.length; i++) {
            const ch = argString[i];
            if ((ch === '"' || ch === "'") && (!inQuotes || ch === quoteChar)) {
                if (!inQuotes) {
                    inQuotes = true;
                    quoteChar = ch;
                } else {
                    inQuotes = false;
                    quoteChar = null;
                }
                continue;
            }
            if (!inQuotes && /\s/.test(ch)) {
                if (current.length > 0) {
                    args.push(current);
                    current = '';
                }
            } else {
                current += ch;
            }
        }
        if (current.length > 0) args.push(current);
        return args;
    }

    function decodeBufferAuto(buffer: Buffer | null | undefined) {
        if (!buffer || buffer.length === 0) return '';
        try {
            const encoding = detectEncoding(buffer);
            if (encoding === 'utf8') return buffer.toString('utf8');
        } catch (_) { }
        try {
            const iconv = require('iconv-lite') as { encode: (s: string, encoding: string) => Buffer; decode: (buffer: Buffer, encoding: string) => string };
            return iconv.decode(buffer, 'gbk');
        } catch (_) {
            return buffer.toString('utf8');
        }
    }

    try {
        if (process.platform === 'win32') {
            // These checks spawn PowerShell processes.  Run the two target-specific
            // cleanups together so recompiling after a program run does not pay for
            // two sequential process-table scans.  Do not kill every gdb.exe here:
            // it is unrelated to a normal build and made every compilation wait for
            // an additional process launch.
            if (outputFile) {
                await Promise.all([
                    killByExePathWindows(outputFile),
                    killConsolePauserForTargetWindows(outputFile)
                ]);
            }
            try {
                await ensureConsolePauserExecutable(compilerPath);
            } catch (ensureErr) {
                logWarn('[ConsolePauser] 自动构建失败，将继续编译当前代码:', (ensureErr as { message?: string } | null | undefined)?.message || ensureErr);
            }
        }
    } catch (_) { }

    return new Promise((resolve, reject) => {
        const t0 = Date.now();
        logInfo('开始编译文件:', inputFile);
        logInfo('编译器路径:', compilerPath);
        logInfo('编译参数:', compilerArgs);
        logInfo('输出文件:', outputFile);
        logInfo('工作目录:', workingDirectory);

        if (!fs.existsSync(compilerPath)) {
            logError('编译器文件不存在:', compilerPath);
            logError('当前工作目录:', process.cwd());
            logError('编译器路径是否为绝对路径:', path.isAbsolute(compilerPath));
            reject(new Error(`编译器不存在: ${compilerPath}`));
            return;
        }

        try {
            const stats = fs.statSync(compilerPath);
            logInfo('编译器文件信息:', {
                size: stats.size,
                isFile: stats.isFile(),
                mode: stats.mode.toString(8)
            });
        } catch (statError) {
            logError('无法获取编译器文件信息:', statError);
        }

        const compilerDir = path.dirname(compilerPath);
        const compilerRoot = path.dirname(compilerDir);

        if (!fs.existsSync(inputFile)) {
            reject(new Error(`源文件不存在: ${inputFile}`));
            return;
        }

        let userArgsStr = String(compilerArgs || '');
        try {
            if (process.platform !== 'win32' && /(^|\s)-static(\s|$)/.test(userArgsStr)) {
                userArgsStr = userArgsStr.replace(/(^|\s)-static(\s|$)/g, ' ').replace(/\s{2,}/g, ' ').trim();
                logInfo('[编译参数] 已在非 Windows 平台移除 -static');
            }
        } catch (_) { }
        const parsedUserArgs = parseArgsPreservingQuotes(userArgsStr).filter(a => a && a.trim());
    const compileCacheVersion = 2;
    const cacheMetadataPath = outputFile ? `${path.resolve(outputFile)}.oicpp-cache` : '';
    let compileCacheRecord: { inputMtimeMs: number; signature: string } | null = null;

    const createCompileCacheRecord = () => {
        if (!inputFile || !outputFile || !compilerPath) return null;
        const inputStats = fs.statSync(inputFile);
        const compilerAbsolutePath = path.resolve(compilerPath);
        const compilerStats = fs.statSync(compilerAbsolutePath);
        const payload = {
            cacheVersion: compileCacheVersion,
            inputFile: path.resolve(inputFile),
            inputSize: inputStats.size,
            inputMtimeMs: inputStats.mtimeMs,
            outputFile: path.resolve(outputFile),
            compilerPath: compilerAbsolutePath,
            compilerSize: compilerStats.size,
            compilerMtimeMs: compilerStats.mtimeMs,
            compilerArgs: parsedUserArgs,
            workingDirectory: path.resolve(workingDirectory || process.cwd()),
            // testlib 会作为 include 目录参与编译，切换 testlib 后必须重新编译。
            testlibPath: settings.testlibPath || '',
            testlibMtimeMs: (() => {
                try {
                    return settings.testlibPath && fs.existsSync(settings.testlibPath)
                        ? fs.statSync(settings.testlibPath).mtimeMs
                        : null;
                } catch (_) {
                    return null;
                }
            })()
        };
        const signature = crypto.createHash('sha256')
            .update(JSON.stringify(payload))
            .digest('hex');
        return { ...payload, signature };
    };

    try {
        if (inputFile && outputFile && compilerPath && fs.existsSync(inputFile)
            && fs.existsSync(compilerPath)) {
            compileCacheRecord = createCompileCacheRecord();
            const outputStats = fs.existsSync(outputFile) ? fs.statSync(outputFile) : null;
            if (compileCacheRecord && outputStats && outputStats.mtimeMs >= compileCacheRecord.inputMtimeMs
                && fs.existsSync(cacheMetadataPath)) {
                const cached = JSON.parse(fs.readFileSync(cacheMetadataPath, 'utf8'));
                if (cached?.cacheVersion === compileCacheVersion
                    && cached.signature === compileCacheRecord.signature) {
                    logInfo('[编译缓存] 编译器、参数和源文件签名均未变化，跳过编译:', inputFile);
                    resolve({ success: true, cached: true, exitCode: 0, stdout: '', stderr: '', warnings: [], errors: [], diagnostics: [] });
                    return;
                }
            }
        }
    } catch (cacheError) {
        logWarn('[编译缓存] 签名检查失败，将正常编译:', (cacheError as { message?: string } | null | undefined)?.message || cacheError);
    }


        const outputDir = path.dirname(outputFile);
        if (!fs.existsSync(outputDir)) {
            logInfo('输出目录不存在，尝试创建:', outputDir);
            try {
                fs.mkdirSync(outputDir, { recursive: true });
                logInfo('输出目录创建成功');
            } catch (mkdirError) {
                logError('创建输出目录失败:', mkdirError);
                reject(new Error(`无法创建输出目录: ${outputDir}`));
                return;
            }
        }

        // Only fall back to an ASCII-safe temp copy when the current Windows ANSI code page cannot
        // represent the source path.
        let actualInputFile = inputFile;
        let tempInputFile: string | null = null;
        if (shouldUseAsciiTempCompileFile(inputFile)) {
            const hash = crypto.createHash('md5').update(inputFile).digest('hex').substring(0, 8);
            const ext = path.extname(inputFile);
            tempInputFile = path.join(outputDir, `_oicpp_native_${hash}${ext}`);
            try {
                fs.copyFileSync(inputFile, tempInputFile);
                actualInputFile = tempInputFile;
                logInfo('[编译] 路径无法被当前 ANSI 代码页表示，已创建临时文件:', tempInputFile);
            } catch (copyErr) {
                logWarn('[编译] 无法创建临时文件，使用原始路径（可能编译失败）:', (copyErr as Error).message);
                tempInputFile = null;
                actualInputFile = inputFile;
            }
        }

        const args = [
            actualInputFile,
            ...parsedUserArgs,
            '-o', outputFile
        ];

        if (tempInputFile) {
            const originalDir = path.dirname(inputFile);
            args.splice(1, 0, '-iquote', originalDir);
        }

        logInfo('编译命令:', compilerPath, args.join(' '));

        let mingwBinPaths = [
            compilerDir,
            path.join(compilerRoot, 'bin'),
            path.join(compilerRoot, 'mingw64', 'bin'),
            path.join(compilerRoot, 'mingw32', 'bin')
        ];

        mingwBinPaths = mingwBinPaths.filter(p => fs.existsSync(p));

        const systemPath = getCompilerSystemPathCached();

        const envPath = [...mingwBinPaths, systemPath].join(path.delimiter);

        let includePaths: string[] = [];

        if (settings.testlibPath && fs.existsSync(settings.testlibPath)) {
            const testlibDir = path.dirname(settings.testlibPath);
            if (!includePaths.includes(testlibDir)) {
                includePaths.unshift(testlibDir); // 添加到开头，优先级更高
            }
        }

        const ensureExistingDirs = (paths: string[] = []): string[] => {
            const existing: string[] = [];
            for (const pth of paths) {
                if (!pth) continue;
                try {
                    if (fs.existsSync(pth)) {
                        existing.push(pth);
                    }
                } catch (_) { }
            }
            return existing;
        };

        const mergeEnvPathValue = (extras: string[] = [], existingRaw = '') => {
            const result: string[] = [];
            const seen = new Set<string>();
            const push = (raw: string) => {
                if (!raw) return;
                const trimmed = raw.trim();
                if (!trimmed) return;
                const key = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
                if (seen.has(key)) return;
                seen.add(key);
                result.push(trimmed);
            };
            extras.forEach(push);
            if (existingRaw) {
                existingRaw.split(path.delimiter).forEach(push);
            }
            return result.join(path.delimiter);
        };

        includePaths = ensureExistingDirs(includePaths);

        const includeEnvValue = mergeEnvPathValue(includePaths, process.env.C_INCLUDE_PATH);
        const cplusIncludeEnvValue = mergeEnvPathValue(includePaths, process.env.CPLUS_INCLUDE_PATH);
        const cpathEnvValue = mergeEnvPathValue(includePaths, process.env.CPATH);
        const libraryCandidates = ensureExistingDirs([
            path.join(compilerRoot, 'lib'),
            path.join(compilerRoot, 'lib64')
        ]);
        const libraryEnvValue = mergeEnvPathValue(libraryCandidates, process.env.LIBRARY_PATH);

        const compilerEnv = {
            ...process.env,
            PATH: envPath,
            MINGW_PREFIX: compilerRoot
        } as NodeJS.ProcessEnv;

        if (includeEnvValue) {
            compilerEnv.C_INCLUDE_PATH = includeEnvValue;
        }
        if (cplusIncludeEnvValue) {
            compilerEnv.CPLUS_INCLUDE_PATH = cplusIncludeEnvValue;
        }
        if (cpathEnvValue) {
            compilerEnv.CPATH = cpathEnvValue;
        }
        if (libraryEnvValue) {
            compilerEnv.LIBRARY_PATH = libraryEnvValue;
        }

        logInfo('[编译环境] PATH路径数量:', mingwBinPaths.length);
        logInfo('[编译环境] C_INCLUDE_PATH:', compilerEnv.C_INCLUDE_PATH);
        logInfo('[编译环境] CPLUS_INCLUDE_PATH:', compilerEnv.CPLUS_INCLUDE_PATH);
        logInfo('[编译环境] LIBRARY_PATH:', compilerEnv.LIBRARY_PATH);

        const compiler = spawn(compilerPath, args, {
            cwd: workingDirectory,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: compilerEnv,
            shell: false, // 禁用shell模式以避免路径解析问题
            detached: process.platform !== 'win32'
        });

        let timedOut = false;
        const compilationTimeout = setTimeout(() => {
            timedOut = true;
            logWarn('[编译] 超过 120 秒，正在终止编译器进程:', inputFile);
            killProcessTree(compiler, 'SIGKILL');
        }, 120000);

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];

        compiler.stdout.on('data', (data) => {
            stdoutChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
        });

        compiler.stderr.on('data', (data) => {
            stderrChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
        });

        compiler.on('close', (code) => {
            clearTimeout(compilationTimeout);
            const stdoutBuf = Buffer.concat(stdoutChunks);
            const stderrBuf = Buffer.concat(stderrChunks);
            const stdout = decodeBufferAuto(stdoutBuf);
            const stderr = decodeBufferAuto(stderrBuf);
            logInfo('编译完成，退出码:', code);
            logInfo('标准输出长度:', stdout.length);
            logInfo('标准错误长度:', stderr.length);
            if (stderr.length > 0) {
                logInfo('标准错误内容:', stderr);
            }
            const elapsed = Date.now() - t0;
            logInfo('编译耗时(ms):', elapsed);

            const outputExists = fs.existsSync(outputFile);

            const result = {
                success: code === 0 && !timedOut,
                exitCode: code,
                stdout: stdout,
                stderr: stderr,
                warnings: [] as string[],
                errors: [] as string[],
                diagnostics: [] as { file: string; line: number; column: number; severity: string; message: string; raw: string }[]
            };

            if (timedOut) {
                result.errors.push('编译超时（120 秒），已终止编译器进程。');
            }

            if (code !== 0 && !stderr.trim() && !stdout.trim()) {
                result.errors.push('编译失败，但编译器未提供错误信息。可能的原因：');
                result.errors.push('1. 编译器路径不正确');
                result.errors.push('2. 编译器版本不兼容');
                result.errors.push('3. 系统环境变量配置问题');
                result.errors.push('4. 权限不足');
                result.errors.push(`退出码: ${code}`);
            }

            if (stderr) {
                const lines = stderr.split(/\r?\n/).filter(line => line.trim());

                const parseDiagnostic = (line: string) => {
                    const m = line.match(/^(.+?):(\d+):(?:(\d+):)?\s*(fatal error|error|warning|note):\s*(.+)$/i);
                    if (m) {
                        const [, file, lineNum, colNum, sevRaw, msg] = m;
                        const sev = /fatal error|error/i.test(sevRaw) ? 'error' : (/warning/i.test(sevRaw) ? 'warning' : 'note');
                        return {
                            file: file,
                            line: parseInt(lineNum, 10) || 1,
                            column: colNum ? parseInt(colNum, 10) : 1,
                            severity: sev,
                            message: msg.trim(),
                            raw: line
                        };
                    }
                    const noteMatch = line.match(/^(.+?):(\d+):(?:(\d+):)?\s*(.+)$/);
                    if (noteMatch && !/error|warning/i.test(line)) {
                        const [, file, lineNum, colNum, msg] = noteMatch;
                        return {
                            file: file,
                            line: parseInt(lineNum, 10) || 1,
                            column: colNum ? parseInt(colNum, 10) : 1,
                            severity: 'note',
                            message: String(msg).trim(),
                            raw: line
                        };
                    }
                    return null;
                };

                for (const line of lines) {
                    const diag = parseDiagnostic(line);
                    if (diag) {
                        result.diagnostics.push(diag);
                        if (diag.severity === 'warning') {
                            result.warnings.push(line);
                        } else if (diag.severity === 'error') {
                            result.errors.push(line);
                        }
                    } else {
                        if (line.toLowerCase().includes('warning')) {
                            result.warnings.push(line);
                        } else if (line.toLowerCase().includes('error') || code !== 0) {
                            result.errors.push(line);
                        }
                    }
                }
            }

            if (process.platform !== 'win32') {
                try {
                    if (fs.existsSync(outputFile)) {
                        const beforeMode = (fs.statSync(outputFile).mode & 0o777).toString(8);
                        let changed = false;
                        if (code === 0) {
                            try {
                                const st = fs.statSync(outputFile);
                                if ((st.mode & 0o111) !== 0o111) { // 任意执行位缺失则赋 755
                                    fs.chmodSync(outputFile, 0o755);
                                    changed = true;
                                }
                            } catch (chmodErr) {
                                logWarn('[编译后] chmod 尝试失败:', (chmodErr as Error).message);
                            }
                        } else {
                            logInfo('[编译后] 编译失败，跳过自动 chmod');
                        }
                        const afterMode = fs.existsSync(outputFile) ? (fs.statSync(outputFile).mode & 0o777).toString(8) : 'missing';
                        logInfo('[编译后][权限]', { before: beforeMode, after: afterMode, changed });
                    } else {
                        logWarn('[编译后] 输出文件不存在，无法设置权限');
                    }
                } catch (permErr) {
                    logWarn('[编译后] 权限处理异常:', (permErr as Error).message);
                }
            }

            if (result.success && outputExists && compileCacheRecord && cacheMetadataPath) {
                try {
                    const latestRecord = createCompileCacheRecord();
                    if (latestRecord?.signature === compileCacheRecord.signature) {
                        fs.writeFileSync(cacheMetadataPath, JSON.stringify(latestRecord), 'utf8');
                    } else {
                        logWarn('[编译缓存] 编译期间源文件或编译环境发生变化，跳过写入签名');
                    }
                } catch (cacheError) {
                    logWarn('[编译缓存] 写入签名失败:', (cacheError as { message?: string } | null | undefined)?.message || cacheError);
                }
            }

            if (code === 0) {
                resolve(result);
            } else {
                resolve(result); // 不要reject，让前端处理编译错误
            }
        });

        compiler.on('error', (error) => {
            clearTimeout(compilationTimeout);
            logError('编译进程启动失败:', error);
            logError('错误代码:', error.code);
            logError('错误路径:', error.path);
            logError('系统错误号:', error.errno);
            logError('系统调用:', error.syscall);

            let errorMessage = `编译器启动失败: ${(error as Error).message}`;
            if (error.code === 'ENOENT') {
                errorMessage += ' (编译器文件不存在或路径错误)';
            } else if (error.code === 'EACCES') {
                errorMessage += ' (权限不足，无法执行编译器)';
            } else if (error.code === 'EPERM') {
                errorMessage += ' (操作被拒绝)';
            }

            reject(new Error(errorMessage));
        });
    });
}

async function runExecutable(options: Record<string, unknown>) {



    const { executablePath, workingDirectory } = options as { executablePath: string; workingDirectory: string; [key: string]: unknown };
    assertExecutableAllowed(executablePath);
    const normalizedRunMode = normalizeRunModeForPlatform(settings?.runMode, process.platform);

    function decodeBufferAuto(buffer: Buffer | null | undefined) {
        if (!buffer || buffer.length === 0) return '';
        try {
            const encoding = detectEncoding(buffer);
            if (encoding === 'utf8') return buffer.toString('utf8');
        } catch (_) { }
        try {
            const iconv = require('iconv-lite') as { encode: (s: string, encoding: string) => Buffer; decode: (buffer: Buffer, encoding: string) => string };
            return iconv.decode(buffer, 'gbk');
        } catch (_) {
            return buffer.toString('utf8');
        }
    }

    try {
        if (process.platform === 'win32') {
            const abs = path.resolve(executablePath);
            await killByExePathWindows(abs);
            await killConsolePauserForTargetWindows(abs);
        }
    } catch (_) { }

    return new Promise((resolve, reject) => {
        logInfo('运行可执行文件:', executablePath);
        logInfo('工作目录:', workingDirectory);

        if (!fs.existsSync(executablePath)) {
            reject(new Error(`可执行文件不存在: ${executablePath}`));
            return;
        }

        if (normalizedRunMode === 'integrated-terminal') {
            const absoluteExePath = path.resolve(executablePath);
            const resolvedCwd = workingDirectory
                ? path.resolve(workingDirectory)
                : path.dirname(absoluteExePath);
            resolve({
                success: true,
                mode: 'integrated-terminal',
                executablePath: absoluteExePath,
                workingDirectory: resolvedCwd,
                message: '程序已转交内置终端运行'
            });
            return;
        }

        logInfo('可执行文件路径:', executablePath);
        logInfo('工作目录:', workingDirectory);

        if (process.platform !== 'win32') {
            try {
                const st = fs.statSync(executablePath);
                const modeOct = (st.mode & 0o777).toString(8);
                const hasExec = (st.mode & 0o111) === 0o111;
                logInfo('[运行前][权限]', { mode: modeOct, executableBitsAll: hasExec });
                if (!hasExec) {
                    try {
                        fs.chmodSync(executablePath, 0o755);
                        const after = fs.statSync(executablePath).mode & 0o777;
                        logInfo('[运行前] 已补授执行权限 ->', after.toString(8));
                    } catch (chmodErr) {
                        logWarn('[运行前] 自动 chmod 失败:', (chmodErr as Error).message);
                    }
                }
            } catch (preErr) {
                logWarn('[运行前] 权限诊断失败:', (preErr as Error).message);
            }
        }

        let command, args, spawnOptions: import('child_process').SpawnOptions;
        if (process.platform === 'win32') {
            const consolePauserPath = findConsolePauser();

            if (!consolePauserPath) {
                logInfo('错误: 未找到consolepauser.exe');
                reject(new Error('未找到consolepauser.exe，无法启动程序。请确保%userprofile%/.oicpp/consolepauser.exe已正确生成。'));
                return;
            }
            command = 'cmd';
            const absoluteExePath = path.resolve(executablePath);
            const absoluteConsolePauserPath = path.resolve(consolePauserPath);

            logInfo('绝对路径 - ConsolePauser:', absoluteConsolePauserPath);
            logInfo('绝对路径 - 可执行文件:', absoluteExePath);

            args = ['/c', `start "Program Running" "${absoluteConsolePauserPath}" "${absoluteExePath}"`];

            let runEnv = { ...process.env };
            const compilerPath = settings && settings.compilerPath;
            if (compilerPath && fs.existsSync(compilerPath)) {
                const compilerDir = path.dirname(compilerPath);
                const compilerRoot = path.dirname(compilerDir);

                let mingwBinPaths = [
                    compilerDir,
                    path.join(compilerRoot, 'bin'),
                    path.join(compilerRoot, 'mingw64', 'bin'),
                    path.join(compilerRoot, 'mingw32', 'bin')
                ].filter(p => fs.existsSync(p));

                if (mingwBinPaths.length > 0) {
                    runEnv.PATH = [...mingwBinPaths, process.env.PATH].join(path.delimiter);
                }
            }

            spawnOptions = {
                cwd: workingDirectory,
                detached: true,
                stdio: 'ignore',
                shell: true,
                env: runEnv
            };
        } else {
            const which = (bin: string) => {
                try {

                    execSync(`command -v ${bin}`, { stdio: 'pipe' });
                    return true;
                } catch (_) { return false; }
            };
            const candidates = [
                'gnome-terminal',
                'konsole',
                'xfce4-terminal',
                'x-terminal-emulator',
                'xterm'
            ];
            const picked = candidates.find(c => which(c));
            if (!picked) {
                reject(new Error('未找到可用的终端模拟器（gnome-terminal/konsole/xfce4-terminal/x-terminal-emulator/xterm）'));
                return;
            }
            command = picked;
            const absExe = path.resolve(executablePath);
            const cwd = workingDirectory ? path.resolve(workingDirectory) : path.dirname(absExe);
            const quoteForBash = (value: unknown): string => `'${String(value).replace(/'/g, `'\\''`)}'`;
            const bashCmd = [
                `cd ${quoteForBash(cwd)}`,
                `${quoteForBash(absExe)}`,
                `printf '\\n程序执行完成，按回车键继续...\\n'`,
                'read -r'
            ].join('; ');
            if (picked === 'gnome-terminal') {
                args = ['--', 'bash', '-lc', bashCmd];
            } else if (picked === 'konsole') {
                args = ['-e', 'bash', '-lc', bashCmd];
            } else if (picked === 'xfce4-terminal') {
                args = ['-x', 'bash', '-lc', bashCmd];
            } else if (picked === 'x-terminal-emulator') {
                args = ['-e', 'bash', '-lc', bashCmd];
            } else { // xterm 或其他
                args = ['-e', 'bash', '-lc', bashCmd];
            }
            spawnOptions = {
                cwd,
                detached: true,
                stdio: 'ignore'
            };
        }

        logInfo('执行命令:', command);
        logInfo('命令参数:', args);

        try {
            const child = spawn(command, args, spawnOptions);

            child.unref(); // 允许父进程退出而不等待子进程
            child.on('error', (error) => {
                try {
                    let diag: Record<string, unknown> = { message: (error as Error).message, code: error.code, errno: error.errno, syscall: error.syscall };
                    try {
                        if (fs.existsSync(executablePath)) {
                            const st = fs.statSync(executablePath);
                            diag.targetMode = (st.mode & 0o777).toString(8);
                            diag.size = st.size;
                        } else {
                            diag.targetExists = false;
                        }
                    } catch (_) { }
                    diag.command = command;
                    diag.args = args;
                    diag.cwd = spawnOptions?.cwd;
                    logError('[运行][spawn-error]', diag);
                } catch (_) { }
                reject(new Error(`启动程序失败: ${(error as Error).message}`));
            });

            child.on('spawn', () => {
                logInfo('程序启动成功！');
                resolve({ success: true, message: '程序已在新窗口启动' });
            });

            setTimeout(() => {
                if (!child.killed) {
                    logInfo('程序启动中...');
                    resolve({ success: true, message: '程序启动中...' });
                }
            }, 1000);

        } catch (error) {
            logInfo('创建子进程失败:', (error as Error).message);
            reject(new Error(`创建子进程失败: ${(error as Error).message}`));
        }
    });
}

function compareVersions(currentVersion: unknown, latestVersion: unknown, allowBetaUpdates = false) {
    if (!latestVersion || !currentVersion) return false;

    const semverRank = (id: unknown): number => {
        if (id == null) return 0;
        const s = String(id).toLowerCase();
        if (s === 'alpha' || s === 'a') return 1;
        if (s === 'beta' || s === 'b') return 2;
        if (s === 'rc') return 3;
        return 10; // 其他未知标识放在后面，按字典序再比较
    };

    const tokenizePre = (pre: string): Array<string | number> => {
        if (!pre) return [];
        const parts = pre.split('.').flatMap(p => {
            const tokens = p.match(/[a-zA-Z]+|\d+/g);
            return tokens ? tokens : [p];
        });
        return parts.map(tok => (/^\d+$/.test(tok) ? Number(tok) : String(tok)));
    };

    const parse = (v: unknown) => {
        const vs = String(v).trim().replace(/^v/i, '');
        const [preBuildSplit] = vs.split('+', 1);
        const coreAndPre = preBuildSplit || vs;
        const hy = coreAndPre.indexOf('-');
        const core = hy >= 0 ? coreAndPre.slice(0, hy) : coreAndPre;
        const pre = hy >= 0 ? coreAndPre.slice(hy + 1) : '';
        const [maj, min, pat] = core.split('.').map(x => parseInt(x, 10) || 0);
        return { core: [maj || 0, min || 0, pat || 0], pre: tokenizePre(pre) };
    };

    const latestParsed = parse(latestVersion);
    if (!allowBetaUpdates && latestParsed.pre.length > 0) {
        return false;
    }

    const cmpId = (a: string | number, b: string | number) => {
        const aNum = typeof a === 'number';
        const bNum = typeof b === 'number';
        if (aNum && bNum) return a === b ? 0 : (a < b ? -1 : 1);
        if (aNum && !bNum) return -1; // 数字标识优先级低于非数字
        if (!aNum && bNum) return 1;
        const ra = semverRank(a);
        const rb = semverRank(b);
        if (ra !== rb) return ra < rb ? -1 : 1;
        const as = String(a).toLowerCase();
        const bs = String(b).toLowerCase();
        if (as === bs) return 0;
        return as < bs ? -1 : 1;
    };

    const cmp = (a: unknown, b: unknown) => {
        const A = parse(a);
        const B = parse(b);
        for (let i = 0; i < 3; i++) {
            if (A.core[i] !== B.core[i]) return A.core[i] < B.core[i] ? -1 : 1;
        }
        const AhasPre = A.pre.length > 0;
        const BhasPre = B.pre.length > 0;
        if (!AhasPre && !BhasPre) return 0;
        if (!AhasPre && BhasPre) return 1;  // A 为正式版，新于带预发布的 B
        if (AhasPre && !BhasPre) return -1; // A 为预发布，旧于正式版 B
        const len = Math.max(A.pre.length, B.pre.length);
        for (let i = 0; i < len; i++) {
            const ai = A.pre[i];
            const bi = B.pre[i];
            if (ai === undefined) return -1; // A 较短，优先级更低
            if (bi === undefined) return 1;  // B 较短
            const r = cmpId(ai, bi);
            if (r !== 0) return r;
        }
        return 0;
    };

    return cmp(latestVersion, currentVersion) > 0;
}

app.whenReady().then(() => {
    app.commandLine.appendSwitch('charset', 'utf-8');
    try {
        const clangdStatus = ensureClangdUserBundle();
        if (clangdStatus.ok) {
            logInfo('[LSP] 启动时 clangd 就绪:', clangdStatus.root);
        } else {
            logWarn('[LSP] 启动时 clangd 未就绪:', clangdStatus.error || 'unknown');
        }
    } catch (_) { }
    createWindow();

    handleCommandLineArgs();

    startHeartbeatService();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

app.on('window-all-closed', () => {
    stopHeartbeatService();
    app.quit();
});

app.on('before-quit', () => {
    // 退出流程被“安装更新”确认框拦住时，不做任何清理，应用继续运行。
    if (quitAbortedForUpdatePrompt) {
        return;
    }

    stopHeartbeatService();
    disposeAllFileWatchers();
    try { terminalManager.disposeAll(); } catch (_) { }
    try { clangdLspManager.stop(); } catch (_) { }
    try {
        const tempDir = path.join(os.homedir(), '.oicpp', 'codeTemp');
        fs.rmSync(tempDir, { recursive: true, force: true });
        logInfo('[退出] 已清理临时目录及编译产物:', tempDir);
    } catch (error) {
        logWarn('[退出] 清理临时目录失败:', (error as { message?: string } | null | undefined)?.message || error);
    }
});

app.on('web-contents-created', (event, contents) => {
    if (typeof contents.setWindowOpenHandler === 'function') {
        contents.setWindowOpenHandler(({ url, disposition }) => {
            try {
                const parsedUrl = new URL(url);

                // Links opened from the built-in browser (target="_blank",
                // window.open, middle click, etc.) belong in another built-in
                // browser tab rather than the operating system's browser.
                if (contents.getType() === 'webview'
                    && (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:')) {
                    const hostContents = contents.hostWebContents;
                    if (hostContents && !hostContents.isDestroyed()) {
                        hostContents.send('browser-open-new-tab', {
                            url: parsedUrl.href,
                            disposition: disposition || 'default',
                            sourceWebContentsId: contents.id
                        });
                    }
                    return { action: 'deny' };
                }

                if (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'mailto:') {
                    void openExternalOnce(parsedUrl.href);
                    return { action: 'deny' };
                }
                logWarn('[窗口打开] 已阻止不安全协议:', parsedUrl.protocol, url);
            } catch (_) {
                return { action: 'deny' };
            }
            return { action: 'deny' };
        });
    }

    contents.on('destroyed', () => {
        try { removeRendererWatchers(contents.id); } catch (_) { }
    });
});
function handleCommandLineArgs(argv = process.argv) {
    try {
        const args = Array.isArray(argv) ? argv.slice(1) : [];
        const targets = extractOpenTargetsFromArgs(args);
        if (targets.folders.length > 0) {
            targets.folders.forEach(queueExternalFolderOpen);
        }
        if (targets.files.length > 0) {
            targets.files.forEach(queueExternalFileOpen);
        }
        if (targets.folders.length > 0 || targets.files.length > 0) {
            processExternalOpenQueue();
        }
    } catch (error) {
        logWarn('处理启动参数失败:', (error as { message?: string } | null | undefined)?.message || error);
    }
}

function isSupportedExternalFile(filePath: unknown) {
    if (!filePath || typeof filePath !== 'string') {
        return false;
    }
    try {
        const ext = path.extname(filePath).toLowerCase();
        return EXTERNAL_OPEN_SUPPORTED_EXTENSIONS.has(ext);
    } catch (_) {
        return false;
    }
}

function extractSupportedFilesFromArgs(args: string[] = [], options: { [key: string]: unknown } = {}) {
    const results: string[] = [];
    if (!Array.isArray(args)) {
        return results;
    }

    const baseDir = (() => {
        if (options && typeof options.workingDirectory === 'string' && options.workingDirectory.trim()) {
            return options.workingDirectory;
        }
        return process.cwd();
    })();

    const normalizeArgPath = (p: unknown): string => {
        try {
            return path.resolve(p as string).replace(/\\/g, '/').toLowerCase();
        } catch (_) {
            return String(p || '').replace(/\\/g, '/').toLowerCase();
        }
    };

    const intrinsicLaunchPaths = new Set([
        normalizeArgPath(process.execPath),
        normalizeArgPath(app.getAppPath()),
        normalizeArgPath(process.cwd())
    ]);

    for (const raw of args) {
        if (!raw || typeof raw !== 'string') {
            continue;
        }

        const trimmed = raw.trim();
        if (!trimmed || trimmed === '.' || trimmed.startsWith('--') || trimmed.startsWith('-psn')) {
            continue;
        }

        const cleaned = trimmed.replace(/^['"]|['"]$/g, '');
        if (!cleaned) {
            continue;
        }

        let candidate = cleaned;
        if (candidate.startsWith('file://')) {
            try {
                const fileUrl = new URL(candidate);
                candidate = fileUrl.pathname || candidate;
            } catch (_) {
            }
        }

        const normalized = normalizeDroppedPath(candidate);
        if (!normalized) {
            continue;
        }

        let resolved = normalized;
        try {
            resolved = path.isAbsolute(normalized)
                ? normalized
                : path.resolve(baseDir, normalized);
        } catch (_) {
            resolved = path.isAbsolute(normalized)
                ? normalized
                : path.join(baseDir, normalized);
        }

        const resolvedNorm = normalizeArgPath(resolved);
        if (intrinsicLaunchPaths.has(resolvedNorm)) {
            continue;
        }

        if (!fs.existsSync(resolved)) {
            continue;
        }

        if (!isSupportedExternalFile(resolved)) {
            continue;
        }

        if (!results.includes(resolved)) {
            results.push(resolved);
        }
    }

    return results;
}

function extractOpenTargetsFromArgs(args: string[] = [], options: { [key: string]: unknown } = {}) {
    const targets: { files: string[]; folders: string[] } = { files: [], folders: [] };
    if (!Array.isArray(args)) {
        return targets;
    }

    const baseDir = (() => {
        if (options && typeof options.workingDirectory === 'string' && options.workingDirectory.trim()) {
            return options.workingDirectory;
        }
        return process.cwd();
    })();

    const normalizeArgPath = (p: unknown): string => {
        try {
            return path.resolve(p as string).replace(/\\/g, '/').toLowerCase();
        } catch (_) {
            return String(p || '').replace(/\\/g, '/').toLowerCase();
        }
    };

    const intrinsicLaunchPaths = new Set([
        normalizeArgPath(process.execPath),
        normalizeArgPath(app.getAppPath()),
        normalizeArgPath(process.cwd())
    ]);

    for (const raw of args) {
        if (!raw || typeof raw !== 'string') {
            continue;
        }

        const trimmed = raw.trim();
        if (!trimmed || trimmed === '.' || trimmed.startsWith('--') || trimmed.startsWith('-psn')) {
            continue;
        }

        const cleaned = trimmed.replace(/^['"]|['"]$/g, '');
        if (!cleaned) {
            continue;
        }

        let candidate = cleaned;
        if (candidate.startsWith('file://')) {
            try {
                const fileUrl = new URL(candidate);
                candidate = fileUrl.pathname || candidate;
            } catch (_) {
            }
        }

        const normalized = normalizeDroppedPath(candidate);
        if (!normalized) {
            continue;
        }

        let resolved = normalized;
        try {
            resolved = path.isAbsolute(normalized)
                ? normalized
                : path.resolve(baseDir, normalized);
        } catch (_) {
            resolved = path.isAbsolute(normalized)
                ? normalized
                : path.join(baseDir, normalized);
        }

        const resolvedNorm = normalizeArgPath(resolved);
        if (intrinsicLaunchPaths.has(resolvedNorm)) {
            continue;
        }

        if (!fs.existsSync(resolved)) {
            continue;
        }

        let stat: fs.Stats | null = null;
        try {
            stat = fs.statSync(resolved);
        } catch (_) {
            stat = null;
        }
        if (stat?.isDirectory()) {
            if (!targets.folders.includes(resolved)) {
                targets.folders.push(resolved);
            }
            continue;
        }

        if (!isSupportedExternalFile(resolved)) {
            continue;
        }

        if (!targets.files.includes(resolved)) {
            targets.files.push(resolved);
        }
    }

    return targets;
}

function queueExternalFileOpen(filePath: string) {
    try {
        if (!filePath) {
            return false;
        }

        const normalizedPath = normalizeDroppedPath(filePath);
        if (!normalizedPath || !fs.existsSync(normalizedPath)) {
            logWarn('外部文件不存在，已忽略:', filePath);
            return false;
        }

        if (!isSupportedExternalFile(normalizedPath)) {
            logWarn('外部文件类型不受支持，已忽略:', normalizedPath);
            return false;
        }

        let resolvedPath = normalizedPath;
        try {
            resolvedPath = path.resolve(normalizedPath);
        } catch (_) { }

        if (!pendingExternalOpenQueue.includes(resolvedPath)) {
            pendingExternalOpenQueue.push(resolvedPath);
        }

        skipAutoOpenWorkspace = true;
        processExternalOpenQueue();
        return true;
    } catch (error) {
        logWarn('队列外部文件失败:', (error as { message?: string } | null | undefined)?.message || error);
        return false;
    }
}

function queueExternalFolderOpen(folderPath: string) {
    try {
        if (!folderPath) {
            return false;
        }

        const normalizedPath = normalizeDroppedPath(folderPath);
        if (!normalizedPath || !fs.existsSync(normalizedPath)) {
            logWarn('外部文件夹不存在，已忽略:', folderPath);
            return false;
        }

        let stat: fs.Stats | null = null;
        try {
            stat = fs.statSync(normalizedPath);
        } catch (_) {
            stat = null;
        }
        if (!stat?.isDirectory()) {
            logWarn('外部路径不是文件夹，已忽略:', normalizedPath);
            return false;
        }

        let resolvedPath = normalizedPath;
        try {
            resolvedPath = path.resolve(normalizedPath);
        } catch (_) { }

        if (!pendingExternalFolderQueue.includes(resolvedPath)) {
            pendingExternalFolderQueue.push(resolvedPath);
        }

        skipAutoOpenWorkspace = true;
        processExternalOpenQueue();
        return true;
    } catch (error) {
        logWarn('队列外部文件夹失败:', (error as { message?: string } | null | undefined)?.message || error);
        return false;
    }
}

async function processExternalOpenQueue() {
    if (processingExternalOpenQueue) {
        return;
    }
    if (!rendererReadyForExternalOpens || !mainWindow || mainWindow?.isDestroyed()) {
        return;
    }

    processingExternalOpenQueue = true;
    try {
        while (pendingExternalFolderQueue.length > 0) {
            const nextFolder = pendingExternalFolderQueue.shift();
            await openFolderFromExternalQueue(nextFolder as string);
        }
        while (pendingExternalOpenQueue.length > 0) {
            const nextFile = pendingExternalOpenQueue.shift();
            await openFileFromExternalQueue(nextFile as string);
        }
    } finally {
        processingExternalOpenQueue = false;
    }
}

async function openFileFromExternalQueue(filePath: string) {
    if (!filePath) {
        return;
    }

    try {
        if (!fs.existsSync(filePath)) {
            logWarn('外部文件已不存在，跳过:', filePath);
            return;
        }

        if (mainWindow) {
            if (mainWindow.isMinimized()) {
                mainWindow.restore();
            }
            mainWindow?.focus();
        }

        const folderPath = path.dirname(filePath);
        // Only establish the file's folder as the workspace when there is no
        // workspace currently open. Opening an external file (e.g. from Explorer)
        // while a workspace is already open should open the file in the current
        // workspace instead of forcibly switching the workspace.
        if (folderPath && fs.existsSync(folderPath) && !currentExternalWorkspacePath) {
            settings.lastOpen = folderPath;
            updateRecentFiles(folderPath);
            saveSettings();
            if (mainWindow && !mainWindow?.isDestroyed()) {
                mainWindow?.webContents.send('folder-opened', folderPath);
            }
            currentExternalWorkspacePath = folderPath;
            await delay(250);
        } else if (folderPath && fs.existsSync(folderPath) && currentExternalWorkspacePath) {
            logInfo('[外部打开文件] 已存在工作区，保留现有工作区并直接打开文件:', {
                filePath,
                workspace: currentExternalWorkspacePath
            });
        }

        const content = await readFileContent(filePath);
        if (mainWindow && !mainWindow?.isDestroyed()) {
            mainWindow?.webContents.send('file-opened-from-args', {
                path: filePath,
                fileName: path.basename(filePath),
                content
            });
        }
    } catch (error) {
        logError('通过外部请求打开文件失败:', error);
        if (mainWindow && !mainWindow?.isDestroyed()) {
            try {
                dialog.showErrorBox('打开文件失败', `${path.basename(filePath)}\n${(error as { message?: string } | null | undefined)?.message || error}`);
            } catch (_) { }
        }
    }
}

async function openFolderFromExternalQueue(folderPath: string) {
    if (!folderPath) {
        return;
    }

    try {
        if (!fs.existsSync(folderPath)) {
            logWarn('外部文件夹已不存在，跳过:', folderPath);
            return;
        }

        const stat = fs.statSync(folderPath);
        if (!stat.isDirectory()) {
            logWarn('外部路径不是文件夹，跳过:', folderPath);
            return;
        }

        if (mainWindow) {
            if (mainWindow.isMinimized()) {
                mainWindow.restore();
            }
            mainWindow?.focus();
        }

        settings.lastOpen = folderPath;
        updateRecentFiles(folderPath);
        saveSettings();
        currentExternalWorkspacePath = folderPath;
        if (mainWindow && !mainWindow?.isDestroyed()) {
            mainWindow?.webContents.send('folder-opened', folderPath);
        }
        await delay(200);
    } catch (error) {
        logError('通过外部请求打开文件夹失败:', error);
    }
}

function delay(ms = 0) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function bringMainWindowToFront() {
    if (!mainWindow || mainWindow?.isDestroyed()) return;
    try {
        if (mainWindow.isMinimized()) {
            mainWindow.restore();
        }
        mainWindow?.show();
        // Temporarily raise the window so focus reliably returns on Windows.
        mainWindow.setAlwaysOnTop(true, 'screen-saver');
        mainWindow?.focus();
        setTimeout(() => {
            try {
                if (mainWindow && !mainWindow?.isDestroyed()) {
                    mainWindow.setAlwaysOnTop(false);
                }
            } catch (_) { }
        }, 300);
    } catch (err) {
        try { logWarn('[窗口] 主窗口前置失败:', (err as { message?: string } | null | undefined)?.message || String(err)); } catch (_) { }
    }
}

app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (queueExternalFileOpen(filePath)) {
        processExternalOpenQueue();
    }
});

logInfo('OICPP IDE 主进程启动完成');



let heartbeatInterval: NodeJS.Timeout | null = null;
let deviceInfo: { deviceName: string; cpuId: string } | null = null;

function getLoggedInUser() {
    return (settings as { account?: { user?: { username?: string } } | null })?.account?.user || null;
}

function getLoggedInUsername() {
    return (settings as { account?: { user?: { username?: string } } | null })?.account?.user?.username || '';
}

function getLoginToken() {
    return (settings as { account?: { loginToken?: string } | null })?.account?.loginToken || '';
}

function getDeviceInfo() {
    if (!deviceInfo) {
        const cpus = os.cpus();
        const cpuId = cpus.length > 0 ? `CPU-${cpus[0].model.replace(/\s+/g, '-').substring(0, 50)}` : 'CPU-Unknown';
        const deviceName = (process.platform === 'win32' && process.env.COMPUTERNAME)
            ? process.env.COMPUTERNAME
            : (os.hostname() || 'Unknown-Device');

        deviceInfo = {
            deviceName: deviceName,
            cpuId: cpuId
        };
    }
    return deviceInfo;
}

function generateEncodedToken(username = '') {
    const device = getDeviceInfo();
    const sys = process.platform === 'win32'
        ? 'win'
        : (process.platform === 'darwin' ? 'mac' : 'linux');
    const tokenData = `${username}&${device.deviceName}&${device.cpuId}&${sys}`;
    return Buffer.from(tokenData).toString('base64');
}

const CLOUD_SYNC_BASE = 'https://oicppide.com/api';
const CLIENT_LOG_UPLOAD_URL = 'https://oicppide.com/api/uploadClientLog';
const SETTINGS_BACKUP_PATTERN = /^OICPP_user_(\d{8}_\d{6})_(.+?)_settings\.cpp$/i;
const SETTINGS_BACKUP_DIR = '';
const AUTO_BACKUP_COOLDOWN_MS = 15000;

let autoBackupInFlight = false;
let lastAutoBackupAt = 0;
let suppressAutoBackup = false;

function buildCloudSyncSignature({ loginToken, method, path, timestamp, nonce, bodyString }: { loginToken?: string; method?: string; path?: string; timestamp?: string; nonce?: string; bodyString?: string }) {
    const bodyHash = bodyString ? crypto.createHash('sha256').update(bodyString).digest('hex') : '';
    const payload = [
        String(method || 'GET').toUpperCase(),
        String(path || '/'),
        String(timestamp || ''),
        String(nonce || ''),
        bodyHash
    ].join('\n');
    return crypto.createHmac('sha256', loginToken as string).update(payload).digest('hex');
}

async function callCloudSyncApi(options: { [key: string]: unknown } = {}) {
    const loginToken = getLoginToken();
    if (!loginToken) {
        return { ok: false, status: 401, error: '未登录' };
    }

    const method = String(options.method || 'GET').toUpperCase();
    const pathRaw = (options.path as string) || '/cloudSync/list';
    const pathPart = pathRaw.startsWith('/') ? pathRaw : `/${pathRaw}`;
    const url = new URL(`${CLOUD_SYNC_BASE}${pathPart}`);
    if (options.query && typeof options.query === 'object') {
        const entries = Object.entries(options.query)
            .filter(([, value]) => value !== undefined && value !== null)
            .map(([key, value]) => [String(key), String(value)]);
        entries.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
        for (const [key, value] of entries) {
            url.searchParams.append(key, value);
        }
    }

    let bodyPayload = options.body || {};
    if (method !== 'GET' && method !== 'HEAD') {
        if (typeof bodyPayload !== 'object' || Array.isArray(bodyPayload) || bodyPayload === null) {
            bodyPayload = { data: bodyPayload };
        }
    }

    const bodyString = (method === 'GET' || method === 'HEAD')
        ? ''
        : JSON.stringify(bodyPayload);

    const timestamp = Date.now().toString();
    const nonce = crypto.randomBytes(16).toString('hex');
    const canonicalPath = `/api${pathPart}`;
    const signature = buildCloudSyncSignature({
        loginToken,
        method,
        path: canonicalPath,
        timestamp,
        nonce,
        bodyString
    });

    const headers = {
        'Authorization': `Bearer ${loginToken}`,
        'X-OICPP-Token': generateEncodedToken(getLoggedInUsername()),
        'X-OICPP-Timestamp': timestamp,
        'X-OICPP-Nonce': nonce,
        'X-OICPP-Signature': signature
    };
    if (bodyString) {
        headers['Content-Type' as keyof typeof headers] = 'application/json';
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => {
        try { controller.abort(); } catch (_) { }
    }, 15000);

    try {
        const response = await fetch(url.toString(), {
            method,
            headers,
            body: bodyString || undefined,
            signal: controller.signal
        } as RequestInit);
        const text = await response.text();
        let data: string | null = null;
        try {
            data = text ? JSON.parse(text) : null;
        } catch (_) {
            data = text;
        }
        return { ok: response.ok, status: response.status, data };
    } catch (error) {
        return { ok: false, status: 0, error: (error as { message?: string } | null | undefined)?.message || String(error) };
    } finally {
        clearTimeout(timeout);
    }
}

function padNumber(value: number): string {
    return String(value).padStart(2, '0');
}

function formatBackupTimestamp(date: unknown): string {
    const d = date instanceof Date ? date : new Date();
    const year = d.getFullYear();
    const month = padNumber(d.getMonth() + 1);
    const day = padNumber(d.getDate());
    const hour = padNumber(d.getHours());
    const minute = padNumber(d.getMinutes());
    const second = padNumber(d.getSeconds());
    return `${year}${month}${day}_${hour}${minute}${second}`;
}

function formatBackupDisplayTime(rawTimestamp: unknown): string {
    const input = String(rawTimestamp || '');
    const match = input.match(/^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/);
    if (!match) return input;
    return `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}:${match[6]}`;
}

function sanitizeBackupDeviceName(name: unknown): string {
    const raw = String(name || '').trim() || 'Unknown-Device';
    let safe = raw.replace(/[^A-Za-z0-9._-]+/g, '-');
    safe = safe.replace(/-{2,}/g, '-').replace(/^[.-]+|[.-]+$/g, '');
    return safe || 'Unknown-Device';
}

function parseSettingsBackupName(name: unknown) {
    const raw = String(name || '').trim();
    const base = raw.split('/').filter(Boolean).pop() || raw;
    const match = String(base || '').match(SETTINGS_BACKUP_PATTERN);
    if (!match) return null;
    const timestampRaw = match[1];
    const deviceName = match[2];
    return {
        timestampRaw,
        deviceName,
        displayTime: formatBackupDisplayTime(timestampRaw)
    };
}

function parseBackupTimeToMillis(rawTimestamp: string) {
    const match = String(rawTimestamp || '').match(/^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/);
    if (!match) return 0;
    const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`;
    const parsed = Date.parse(iso);
    return Number.isNaN(parsed) ? 0 : parsed;
}

async function listCloudSyncDir(dirPath: string) {
    const response = await callCloudSyncApi({
        method: 'GET',
        path: '/cloudSync/list',
        query: { path: dirPath }
    });

    const normalized = normalizeCloudSyncResponse(response);
    if (!normalized.ok) {
        const status = normalized.status || 0;
        const error = normalized.error || 'LIST_FAILED';
        logWarn('[设置备份] 列表请求失败:', { path: dirPath, status, error });
        return { success: false, error };
    }

    const payload = normalized.data || {};
    const items = Array.isArray((payload as { items?: unknown }).items) ? (payload as { items: unknown[] }).items : [];
    return { success: true, items };
}

async function listSettingsBackupFiles() {
    const dirPath = '/';
    const dirResult = await listCloudSyncDir(dirPath);
    if (!dirResult.success) {
        return { success: false, error: dirResult.error };
    }

    const items = dirResult.items as Array<{ type?: unknown; name?: unknown; path?: unknown; updated_at?: unknown; updatedAt?: unknown }>;
    const files: { name: string; path: string; updatedAt: string | null; timestampRaw: string; displayTime: string; deviceName: string }[] = [];
    for (const item of items) {
        const type = String(item?.type || '').toLowerCase();
        if (type && type !== 'file') continue;
        const candidateName = item?.name || item?.path || '';
        const info = parseSettingsBackupName(candidateName);
        if (!info) {
            continue;
        }
        files.push({
            name: (item.name as string) || (String(candidateName || '').split('/').pop() || ''),
            path: (item.path as string) || `/${item.name}`,
            updatedAt: item.updated_at as string | null || item.updatedAt as string | null || null,
            ...info
        });
    }

    logInfo('[设置备份] 匹配到备份数量:', files.length, 'path:', dirPath);

    return { success: true, files };
}

async function deleteSettingsBackupFiles(files: Array<{ path: string }>) {
    const list = Array.isArray(files) ? files : [];
    for (const file of list) {
        if (!file?.path) continue;
        try {
            await callCloudSyncApi({
                method: 'POST',
                path: '/cloudSync/delete',
                body: { path: file.path }
            });
        } catch (error) {
            logWarn('[设置备份] 删除旧备份失败:', (error as { message?: string } | null | undefined)?.message || error);
        }
    }
}

async function backupSettingsToCloud(options: { [key: string]: unknown } = {}) {
    if (!getLoginToken()) {
        return { success: false, error: 'NOT_LOGGED_IN' };
    }

    try {
        const settingsPath = getSettingsPath();
        if (!fs.existsSync(settingsPath)) {
            saveSettings();
        }

        const settingsContent = fs.readFileSync(settingsPath, 'utf8');
        if (!settingsContent) {
            return { success: false, error: 'NO_SETTINGS' };
        }

        const backupPayload = JSON.parse(settingsContent);
        // 登录凭据只属于当前设备，不应进入云端设置备份。
        delete backupPayload.account;
        const content = JSON.stringify(backupPayload, null, 2);

        const listResult = await listSettingsBackupFiles();
        if (!listResult.success) {
            return { success: false, error: listResult.error || 'LIST_FAILED' };
        }

        if (Array.isArray(listResult.files) && listResult.files.length > 0) {
            await deleteSettingsBackupFiles(listResult.files);
        }

        const timestampRaw = formatBackupTimestamp(new Date());
        const deviceName = sanitizeBackupDeviceName(getDeviceInfo().deviceName);
        const fileName = `OICPP_user_${timestampRaw}_${deviceName}_settings.cpp`;
        const cloudPath = `/${fileName}`;

        logInfo('[设置备份] 准备上传:', { fileName, cloudPath, bytes: Buffer.byteLength(content, 'utf8') });

        const uploadResult = await callCloudSyncApi({
            method: 'POST',
            path: '/cloudSync/upload',
            body: {
                path: cloudPath,
                content: content
            }
        });

        const normalized = normalizeCloudSyncResponse(uploadResult);
        if (!normalized.ok) {
            logWarn('[设置备份] 上传失败:', { status: normalized.status, error: normalized.error });
            return { success: false, error: normalized.error || 'UPLOAD_FAILED' };
        }

        logInfo('[设置备份] 上传成功:', { fileName, cloudPath });

        return {
            success: true,
            info: {
                fileName,
                path: cloudPath,
                timestampRaw,
                displayTime: formatBackupDisplayTime(timestampRaw),
                deviceName
            }
        };
    } catch (error) {
        logError('[设置备份] 备份失败:', error);
        return { success: false, error: (error as { message?: string } | null | undefined)?.message || String(error) };
    }
}

async function getLatestSettingsBackupInfo() {
    if (!getLoginToken()) {
        return { success: false, error: 'NOT_LOGGED_IN' };
    }

    const listResult = await listSettingsBackupFiles();
    if (!listResult.success) {
        return listResult;
    }

    const files: { name: string; path: string; updatedAt: string | null; timestampRaw: string; displayTime: string; deviceName: string }[] = Array.isArray(listResult.files) ? listResult.files : [];
    if (files.length === 0) {
        return { success: false, error: 'NO_BACKUP' };
    }

    files.sort((a, b) => {
        const timeA = parseBackupTimeToMillis(a.timestampRaw) || Date.parse(a.updatedAt || '') || 0;
        const timeB = parseBackupTimeToMillis(b.timestampRaw) || Date.parse(b.updatedAt || '') || 0;
        return timeB - timeA;
    });

    const selected = files[0];
    return {
        success: true,
        info: {
            fileName: selected.name,
            path: selected.path,
            timestampRaw: selected.timestampRaw,
            displayTime: selected.displayTime,
            deviceName: selected.deviceName
        }
    };
}

function normalizeCloudSyncResponse(response: unknown) {
    const status = (response as { status?: number } | null | undefined)?.status || 0;
    const payload = (response as { data?: { msg?: string; error?: string; code?: number; data?: unknown } | null | undefined })?.data;
    if (!(response as { ok?: boolean } | null | undefined)?.ok) {
        const error = status === 401
            ? 'NOT_LOGGED_IN'
            : ((response as { error?: string } | null | undefined)?.error || payload?.msg || payload?.error || 'REQUEST_FAILED');
        return { ok: false, status, error, data: payload };
    }
    const code = payload?.code;
    if (code && code !== 200) {
        const error = payload?.msg || payload?.error || `CODE_${code}`;
        return { ok: false, status, error, data: payload };
    }
    return { ok: true, status, data: payload?.data ?? payload };
}

function broadcastSettingsRefresh() {
    if (mainWindow && !mainWindow?.isDestroyed()) {
        mainWindow?.webContents.send('settings-imported', getPublicSettingsSnapshot());
    }
    if (compilerSettingsWindow && !compilerSettingsWindow.isDestroyed()) {
        compilerSettingsWindow.webContents.send('settings-imported', getPublicSettingsSnapshot());
    }
    if (editorSettingsWindow && !editorSettingsWindow.isDestroyed()) {
        editorSettingsWindow.webContents.send('settings-imported', getPublicSettingsSnapshot());
    }
    if (codeTemplatesWindow && !codeTemplatesWindow.isDestroyed()) {
        codeTemplatesWindow.webContents.send('settings-imported', getPublicSettingsSnapshot());
    }
    if (backupSettingsWindow && !backupSettingsWindow.isDestroyed()) {
        backupSettingsWindow.webContents.send('settings-imported', getPublicSettingsSnapshot());
    }
}

async function syncSettingsFromCloud() {
    if (!getLoginToken()) {
        return { success: false, error: 'NOT_LOGGED_IN' };
    }

    const infoResult = await getLatestSettingsBackupInfo();
    if (!infoResult.success) {
        return infoResult;
    }

    const info = (infoResult as { info: { fileName: string; path: string; timestampRaw: string; displayTime: string; deviceName: string } }).info;
    const downloadResult = await callCloudSyncApi({
        method: 'GET',
        path: '/cloudSync/download',
        query: { path: info.path }
    });

    const normalized = normalizeCloudSyncResponse(downloadResult);
    if (!normalized.ok) {
        return { success: false, error: normalized.error || 'DOWNLOAD_FAILED' };
    }

    const payload = normalized.data || {};
    const content = typeof (payload as { content?: unknown }).content === 'string' ? (payload as { content: string }).content : '';
    if (!content) {
        return { success: false, error: 'EMPTY_BACKUP' };
    }

    let parsed = null;
    try {
        parsed = JSON.parse(content);
    } catch (error) {
        return { success: false, error: 'INVALID_BACKUP' };
    }

    const prevSuppress = suppressAutoBackup;
    suppressAutoBackup = true;
    try {
        const defaults = getDefaultSettings();
        const currentAccount = settings?.account || null;
        settings = mergeSettings(defaults, parsed);
        // 云端备份可能没有 account，或包含其他设备的旧凭据；始终保留本机登录态。
        settings.account = currentAccount;
        normalizeSettingsRuntimeShape(settings);
        saveSettings();
        if (mainWindow && !mainWindow?.isDestroyed() && typeof settings.windowOpacity === 'number') {
            mainWindow.setOpacity(settings.windowOpacity);
        }
        broadcastSettingsRefresh();
        if (mainWindow && !mainWindow?.isDestroyed()) {
            mainWindow?.webContents.send('settings-applied', getPublicSettingsSnapshot());
        }
    } finally {
        suppressAutoBackup = prevSuppress;
    }

    return { success: true, info };
}

function scheduleAutoSettingsBackup(reason = 'auto') {
    if (suppressAutoBackup) return;
    if (!settings?.autoBackupSettings) return;
    const now = Date.now();
    if (autoBackupInFlight) return;
    if (now - lastAutoBackupAt < AUTO_BACKUP_COOLDOWN_MS) return;
    autoBackupInFlight = true;
    backupSettingsToCloud({ reason })
        .then((result: unknown) => {
            const r = result as { success?: boolean; info?: { fileName?: string; path?: string }; error?: string } | null;
            if (r?.success) {
                lastAutoBackupAt = Date.now();
                logInfo('[设置备份] 自动备份成功:', { fileName: r?.info?.fileName || '', path: r?.info?.path || '' });
            } else if (r?.error && r.error !== 'NOT_LOGGED_IN') {
                logWarn('[设置备份] 自动备份失败:', r.error);
            }
        })
        .finally(() => {
            autoBackupInFlight = false;
        });
}

async function uploadClientLogFile(filePath: string) {
    if (!filePath || typeof filePath !== 'string') {
        return { success: false, message: '日志路径无效' };
    }

    const normalizedPath = path.normalize(filePath);
    const ext = path.extname(normalizedPath).toLowerCase();
    if (ext !== '.log') {
        return { success: false, message: '仅支持上传 .log 文件' };
    }

    // 只允许上传 OICPP 自己的日志目录，避免被利用上传任意 .log 文件。
    const logDir = path.join(os.homedir(), '.oicpp', 'logs');
    if (!isSameOrWithin(normalizedPath, logDir)) {
        return { success: false, message: '仅允许上传 OICPP 日志目录下的文件' };
    }

    let stat;
    try {
        stat = fs.statSync(normalizedPath);
    } catch (_) {
        return { success: false, message: '日志文件不存在或不可读取' };
    }

    if (!stat.isFile()) {
        return { success: false, message: '请选择有效的日志文件' };
    }

    const maxBytes = 5 * 1024 * 1024;
    if (stat.size > maxBytes) {
        return { success: false, message: '日志文件超过 5MB 限制' };
    }

    if (typeof FormData === 'undefined' || typeof Blob === 'undefined') {
        return { success: false, message: '当前运行环境不支持日志上传' };
    }

    try {
        const buffer = fs.readFileSync(normalizedPath);
        const device = getDeviceInfo();
        const loginToken = getLoginToken();
        const currentUser = getLoggedInUser() as { username?: string; uid?: string | number } | null;

        const systemName = (() => {
            if (process.platform === 'win32') return `Windows ${os.release()}`;
            if (process.platform === 'linux') return `Linux ${os.release()}`;
            if (process.platform === 'darwin') return `macOS ${os.release()}`;
            return `${os.type()} ${os.release()}`;
        })();

        const form = new FormData();
        form.append('file', new Blob([buffer], { type: 'text/plain' }), path.basename(normalizedPath));
        form.append('version', typeof app.getVersion === 'function' ? (app.getVersion() || APP_VERSION) : APP_VERSION);
        form.append('system', systemName);
        form.append('device_name', device.deviceName || 'Unknown-Device');
        form.append('cpu_id', device.cpuId || 'CPU-Unknown');

        if (currentUser?.username) {
            form.append('username', currentUser.username);
        }
        if (currentUser?.uid !== undefined && currentUser?.uid !== null) {
            form.append('uid', String(currentUser.uid));
        }
        if (loginToken) {
            form.append('login_token', loginToken);
        }

        const headers = {
            'X-OICPP-Token': generateEncodedToken(getLoggedInUsername())
        };
        if (loginToken) {
            headers['Authorization' as keyof typeof headers] = `Bearer ${loginToken}`;
            headers['X-Login-Token' as keyof typeof headers] = loginToken;
        }

        const response = await fetch(CLIENT_LOG_UPLOAD_URL, {
            method: 'POST',
            headers,
            body: form
        });

        const text = await response.text();
        let data: { message?: string; trace_code?: string; uploaded_at?: string } | null = null;
        try {
            data = text ? JSON.parse(text) : null;
        } catch (_) {
            data = null;
        }

        if (!response.ok) {
            return {
                success: false,
                message: data?.message || `上传失败（HTTP ${response.status}）`
            };
        }

        const traceCode = data?.trace_code || '';
        if (!traceCode) {
            return { success: false, message: '上传成功但未返回追踪码，请稍后重试' };
        }

        return {
            success: true,
            traceCode,
            uploadedAt: data?.uploaded_at || '',
            message: data?.message || '日志上传成功'
        };
    } catch (error) {
        logWarn('上传客户端日志失败:', (error as { message?: string } | null | undefined)?.message || error);
        return { success: false, message: (error as { message?: string } | null | undefined)?.message || '日志上传失败' };
    }
}

function listClientLogFiles() {
    const logDir = path.join(os.homedir(), '.oicpp', 'logs');
    try {
        if (!fs.existsSync(logDir)) {
            return { success: true, logs: [] };
        }

        const logs = fs.readdirSync(logDir)
            .filter((name) => path.extname(name).toLowerCase() === '.log')
            .map((name) => {
                const fullPath = path.join(logDir, name);
                let stat: fs.Stats | null = null;
                try {
                    stat = fs.statSync(fullPath);
                } catch (_) {
                    stat = null;
                }
                return {
                    name,
                    path: fullPath,
                    size: stat?.isFile() ? stat.size : 0,
                    mtimeMs: stat?.isFile() ? stat.mtimeMs : 0
                };
            })
            .filter((item) => !!item.path)
            .sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));

        return { success: true, logs };
    } catch (error) {
        logWarn('读取日志列表失败:', (error as { message?: string } | null | undefined)?.message || error);
        return { success: false, logs: [], message: (error as { message?: string } | null | undefined)?.message || '读取日志列表失败' };
    }
}

async function sendHeartbeat(type = 'heartbeat', username = '') {
    try {
        const actualUsername = (typeof username === 'string' && username.trim()) ? username.trim() : getLoggedInUsername();
        const token = generateEncodedToken(actualUsername || '');
        const device = getDeviceInfo();
        const loginToken = getLoginToken();
        let currentVersion = APP_VERSION;
        try {
            if (app && typeof app.getVersion === 'function') {
                const v = app.getVersion();
                if (typeof v === 'string' && v.length > 0) currentVersion = v;
            }
        } catch (_) { }

        const data: Record<string, unknown> = {
            type: type,
            token: token,
            version: currentVersion
        };

        if (loginToken) {
            data.login_token = loginToken;
        }

        if (type === 'start') {
            data.username = actualUsername || '';
            data.device_name = device.deviceName;
            data.cpu_id = device.cpuId;
        }

        const response = await fetch('https://oicppide.com/api/heartbeat', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(data),
            timeout: 10000 // 10秒超时
        } as RequestInit & { timeout?: number });

        const result = await response.json();
        return result;
    } catch (error) {
        return null;
    }
}

function startHeartbeatService() {
    sendHeartbeat('start', getLoggedInUsername());

    if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
    }

    heartbeatInterval = setInterval(() => {
        sendHeartbeat('heartbeat', getLoggedInUsername());
    }, 30 * 60 * 1000); // 30分钟

}

function stopHeartbeatService() {
    if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
    }
}

ipcMain.handle('get-encoded-token', () => {
    try {
        return generateEncodedToken(getLoggedInUsername());
    } catch (e: unknown) {
        return '';
    }
});

ipcMain.handle('get-device-info', () => {
    return getDeviceInfo();
});

ipcMain.handle('upload-client-log', async (_event, filePath) => {
    return uploadClientLogFile(filePath);
});

ipcMain.handle('list-client-logs', () => {
    return listClientLogFiles();
});

ipcMain.handle('get-cpu-threads', () => {
    try {
        const cpus = os.cpus();
        const count = Array.isArray(cpus) && cpus.length > 0 ? cpus.length : 2;
        return Math.max(1, count);
    } catch (_) {
        return 2;
    }
});

ipcMain.handle('get-recent-files', () => {
    try {
        if (!Array.isArray(settings.recentFiles)) settings.recentFiles = [];
        let changed = false;
        const seen = new Set();
        const migrated: { path: string; name: string; lastAccessed: string }[] = [];
        for (const item of settings.recentFiles) {
            if (!item || !item.path) continue;
            let p = item.path;
            let exists = false;
            try {
                if (fs.existsSync(p)) {
                    exists = true;
                    const st = fs.statSync(p);
                    if (st.isFile()) {
                        const dir = path.dirname(p);
                        logInfo('[最近列表迁移] 文件路径转换为目录:', p, '->', dir);
                        p = dir; changed = true;
                    }
                } else {
                    logInfo('[最近列表] 路径不存在，已移除:', p);
                    changed = true;
                }
            } catch (_) { 
                logInfo('[最近列表] 路径检查失败，已移除:', p);
                changed = true;
            }
            if (!exists) continue; // 跳过不存在的路径
            if (seen.has(p)) continue; // 去重
            seen.add(p);
            migrated.push({ ...item, path: p, name: path.basename(p) });
        }
        if (changed || migrated.length !== settings.recentFiles.length) {
            settings.recentFiles = migrated;
            saveSettings();
        }
        return settings.recentFiles;
    } catch (e: unknown) {
        logWarn('[获取最近文件] 处理失败:', (e as Error).message);
        return settings.recentFiles || [];
    }
});

ipcMain.handle('open-recent-file', async (event, filePath) => {
    try {
        if (!filePath || !fs.existsSync(filePath)) return false;
        let targetPath = filePath;
        try {
            const st = fs.statSync(filePath);
            if (st.isFile()) {
                const dir = path.dirname(filePath);
                logInfo('[打开最近] 选择为文件，转换为目录:', filePath, '->', dir);
                targetPath = dir;
            }
        } catch (e: unknown) {
            logWarn('[打开最近] stat 失败，直接尝试作为目录:', (e as Error).message);
        }
        updateRecentFiles(targetPath);
        saveSettings();
        currentExternalWorkspacePath = targetPath;
        mainWindow?.webContents.send('folder-opened', targetPath);
        return true;
    } catch (err) {
        logError('[打开最近] 失败:', err);
        return false;
    }
});

ipcMain.handle('add-to-file-history', async (event, filePath) => {
    try {
        if (!filePath || typeof filePath !== 'string') return false;
        const resolved = path.resolve(filePath);
        if (!fs.existsSync(resolved)) return false;

        if (!Array.isArray(settings.fileHistory)) {
            settings.fileHistory = [];
        }

        // 移除以存在的相同路径（去重）
        const existingIndex = settings.fileHistory.findIndex(item => {
            try { return path.resolve(item.path) === resolved; } catch (_) { return item.path === filePath; }
        });
        if (existingIndex !== -1) {
            settings.fileHistory.splice(existingIndex, 1);
        }

        // 添加到最前面
        settings.fileHistory.unshift({
            path: resolved,
            name: path.basename(resolved),
            lastOpened: new Date().toISOString()
        });

        // 最多保留 50 条记录
        if (settings.fileHistory.length > 50) {
            settings.fileHistory = settings.fileHistory.slice(0, 50);
        }

        saveSettings();
        return true;
    } catch (err) {
        logError('[文件历史] 添加失败:', err);
        return false;
    }
});

ipcMain.handle('get-file-history', () => {
    try {
        if (!Array.isArray(settings.fileHistory)) {
            settings.fileHistory = [];
        }

        // 清理不存在的文件
        let changed = false;
        const seen = new Set();
        const valid: { path: string; name: string; lastOpened: string }[] = [];
        for (const item of settings.fileHistory) {
            if (!item || !item.path) continue;
            let p = item.path;
            let exists = false;
            try {
                exists = fs.existsSync(p);
            } catch (_) { }
            if (!exists) {
                changed = true;
                continue;
            }
            const normalized = path.resolve(p);
            if (seen.has(normalized)) {
                changed = true;
                continue;
            }
            seen.add(normalized);
            valid.push({
                ...item,
                path: normalized,
                name: path.basename(normalized)
            });
        }
        if (changed || valid.length !== settings.fileHistory.length) {
            settings.fileHistory = valid;
            saveSettings();
        }
        return settings.fileHistory;
    } catch (err) {
        logError('[文件历史] 获取失败:', err);
        return [];
    }
});

ipcMain.handle('open-file-from-history', async (event, filePath) => {
    try {
        if (!filePath || typeof filePath !== 'string') return false;
        const resolved = path.resolve(filePath);
        if (!fs.existsSync(resolved)) return false;

        // 发送到渲染进程打开文件
        if (mainWindow && !mainWindow?.isDestroyed()) {
            const content = fs.readFileSync(resolved, 'utf8');
            const fileName = path.basename(resolved);
            mainWindow?.webContents.send('file-opened', {
                filePath: resolved,
                fileName: fileName,
                content: content
            });

            // 更新历史记录时间
            const existingIndex = settings.fileHistory.findIndex(item => {
                try { return path.resolve(item.path) === resolved; } catch (_) { return item.path === filePath; }
            });
            if (existingIndex !== -1) {
                settings.fileHistory[existingIndex].lastOpened = new Date().toISOString();
                saveSettings();
            }
        }
        return true;
    } catch (err) {
        logError('[文件历史] 打开失败:', err);
        return false;
    }
});

ipcMain.handle('save-last-open-tabs', async (event, tabs) => {
    try {
        if (!Array.isArray(tabs)) return false;
        settings.lastOpenTabs = tabs.filter(t => t && t.filePath && typeof t.filePath === 'string');
        if (settings.lastOpenTabs.length > 20) {
            settings.lastOpenTabs = settings.lastOpenTabs.slice(0, 20);
        }
        saveSettings();
        return true;
    } catch (err) {
        logError('[标签页保存] 失败:', err);
        return false;
    }
});

ipcMain.handle('get-last-open-tabs', () => {
    try {
        if (!Array.isArray(settings.lastOpenTabs)) return [];

        // 过滤掉已经不存在的文件
        const valid = settings.lastOpenTabs.filter(t => {
            try { return t && t.filePath && fs.existsSync(t.filePath); } catch (_) { return false; }
        });
        if (valid.length !== settings.lastOpenTabs.length) {
            settings.lastOpenTabs = valid;
            saveSettings();
        }
        return settings.lastOpenTabs;
    } catch (err) {
        logError('[标签页获取] 失败:', err);
        return [];
    }
});

ipcMain.handle('clear-file-history', async () => {
    try {
        settings.fileHistory = [];
        saveSettings();
        return true;
    } catch (err) {
        logError('[文件历史] 清除失败:', err);
        return false;
    }
});

ipcMain.handle('clipboard-write-text', async (event, text) => {
    try {
        const clipboard = electronClipboard;
        clipboard.writeText(text);
        return { success: true };
    } catch (error) {
        logError('主进程剪贴板写入失败:', error);
        return { success: false, error: (error as Error).message };
    }
});

ipcMain.handle('clipboard-read-text', async (event: IpcMainInvokeEvent) => {
    try {
        const clipboard = electronClipboard;
        const text = clipboard.readText();
        return { success: true, text };
    } catch (error) {
        logError('主进程剪贴板读取失败:', error);
        return { success: false, error: (error as Error).message };
    }
});

ipcMain.handle('save-setting', async (event, key, value) => {
    try {
        if (typeof key !== 'string' || !SETTINGS_ALLOWED_KEYS.has(key)) {
            return { success: false, error: '不允许的设置键' };
        }
        (settings as Record<string, unknown>)[key] = value;
        if (!saveSettings()) {
            return { success: false, error: '设置写入磁盘失败' };
        }
        return { success: true };
    } catch (error) {
        logError('保存设置失败:', error);
        return { success: false, error: (error as Error).message };
    }
});

function runCommandVersionProbe(command: string, args: string[] = [], options: { [key: string]: unknown } = {}) {

    const env = options.env ? { ...process.env, ...options.env } : { ...process.env };
    try {
        const result = spawnSync(command, args, {
            stdio: ['ignore', 'pipe', 'pipe'],
            env,
            encoding: 'utf8',
            timeout: Number.isFinite(options.timeoutMs as number) ? options.timeoutMs as number : 5000,
            windowsHide: true
        });
        if (result.error) {
            return {
                ok: false,
                output: '',
                message: (result.error as Error).message || String(result.error)
            };
        }
        const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
        if (result.status === 0) {
            return {
                ok: true,
                output,
                message: output
            };
        }
        return {
            ok: false,
            output,
            message: output || `退出码: ${result.status}`
        };
    } catch (error) {
        return {
            ok: false,
            output: '',
            message: (error as { message?: string } | null | undefined)?.message || String(error)
        };
    }
}

function configuredDebuggerPath() {
    return process.platform === 'darwin' ? settings.debuggerPath : '';
}

async function checkDebuggerAvailability(debuggerPath: unknown = configuredDebuggerPath()) {
    try {
        const config = await resolveDebugger({ debuggerPath: debuggerPath as string, compilerPath: settings.compilerPath });
        return { available: true, debugger: config.kind, version: config.version, message: config.version };
    } catch (error) {
        return { available: false, message: (error as Error).message };
    }
}


let gdbDebugger: GDBDebugger | null = null;
let debugStartController: AbortController | null = null;
let debugStopTask: Promise<unknown> = Promise.resolve();
let breakpointChanges: Promise<unknown> = Promise.resolve();
let pendingWatchExprs = new Set();
let lastDebugInputRejectedNoticeTs = 0;

function buildPendingWatchPayload(message = '(等待调试开始)') {
    const watchesObj: Record<string, unknown> = {};
    try {
        pendingWatchExprs.forEach((expr) => {
            const key = String(expr);
            if (!key) return;
            watchesObj[key] = {
                type: '',
                value: message,
                isArray: false,
                isContainer: false,
                elementCount: null,
                children: []
            };
        });
    } catch (_) { }
    return {
        local: {},
        global: {},
        watches: watchesObj
    };
}

function broadcastPendingWatchSnapshot(event: { reply?: (channel: string, ...args: unknown[]) => void } | null = null, message = '(等待调试开始)') {
    const payload = buildPendingWatchPayload(message);
    try {
        if (event && typeof event.reply === 'function') {
            event.reply('debug-variables-updated', payload);
        }
    } catch (_) { }
    try {
        if (mainWindow && !mainWindow?.isDestroyed()) {
            mainWindow?.webContents.send('debug-variables-updated', payload);
        }
    } catch (_) { }
}

async function killImageWindows(imageName: string) {
    if (process.platform !== 'win32') return;
    try {

        await new Promise<void>((resolve) => {
            const p = spawn('taskkill', ['/F', '/IM', imageName], { stdio: 'ignore', windowsHide: true });
            const to = setTimeout(resolve, 1500);
            p.on('close', () => { clearTimeout(to); resolve(); });
            p.on('error', () => { clearTimeout(to); resolve(); });
        });
    } catch (_) { }
}

async function killByExePathWindows(exePath: string) {
    if (process.platform !== 'win32') return;
    if (!exePath) return;
    try {

        const escaped = String(exePath).replace(/'/g, "''");
        const ps = `Try { Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${escaped}' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force } } Catch {}`;
        await new Promise<void>((resolve) => {
            const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { stdio: 'ignore', windowsHide: true });
            const to = setTimeout(resolve, 2000);
            p.on('close', () => { clearTimeout(to); resolve(); });
            p.on('error', () => { clearTimeout(to); resolve(); });
        });
    } catch (_) { }
}

async function killConsolePauserForTargetWindows(targetExePath: string) {
    if (process.platform !== 'win32') return;
    if (!targetExePath) return;
    try {

        const escaped = String(targetExePath).replace(/`/g, '``').replace(/'/g, "''");
        const ps = `Try { Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -match 'consolepauser\\.exe$' -and $_.CommandLine -like '*${escaped}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force } } Catch {}`;
        await new Promise<void>((resolve) => {
            const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { stdio: 'ignore', windowsHide: true });
            const to = setTimeout(resolve, 2000);
            p.on('close', () => { clearTimeout(to); resolve(); });
            p.on('error', () => { clearTimeout(to); resolve(); });
        });
    } catch (_) { }
}

async function startDebugSession(filePath: string, options: { [key: string]: unknown } = {}) {
    if (debugStartController) throw new Error('正在启动调试，请稍候。');
    const controller = new AbortController();
    debugStartController = controller;
    const { signal } = controller;
    try {
        logInfo('[主进程] 开始调试会话:', filePath);
        logInfo('[主进程] 调试选项:', options);

        const requestedInferiorTTY = typeof options?.inferiorTTY === 'string'
            ? options.inferiorTTY.trim()
            : '';
        const useInputBridge = !!options?.useInputBridge;
        const normalizedRunMode = normalizeRunModeForPlatform(
            options?.runMode !== undefined ? options.runMode : settings?.runMode,
            process.platform
        );
        const shouldUseIntegratedTerminal = normalizedRunMode === 'integrated-terminal';
        if (process.platform === 'linux' && shouldUseIntegratedTerminal && !requestedInferiorTTY && !useInputBridge) {
            throw new Error('Linux 内置终端调试初始化失败：未获取到终端 TTY，请先重试调试启动。');
        }
        if (process.platform === 'linux') {
            logInfo('[主进程] Linux 调试运行模式:', normalizedRunMode);
            if (requestedInferiorTTY) {
                logInfo('[主进程] Linux 调试绑定 TTY:', requestedInferiorTTY);
            }
            if (useInputBridge) {
                logInfo('[主进程] Linux 调试输入桥接模式已启用');
            }
        }

        const supportedPlatforms = new Set(['win32', 'linux', 'darwin']);
        if (!supportedPlatforms.has(process.platform)) {
            const platformName = process.platform === 'darwin' ? 'macOS' : '当前平台';
            const errorMsg = `调试功能暂未在 ${platformName} 上提供支持。`;
            logWarn(`[主进程] ${errorMsg}`);

            if (mainWindow) {
                mainWindow?.webContents.send('debug-error', errorMsg);
            }

            throw new Error(errorMsg);
        }

        await stopDebugSession({ cancelStart: false });
        signal.throwIfAborted();

        if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !fs.existsSync(filePath)) {
            throw new Error(`源文件不存在: ${filePath}`);
        }

        const isWinPlatform = process.platform === 'win32';
        const base = filePath.replace(/\.(cpp|cc|cxx|c)$/i, '');
        let executablePath = isWinPlatform ? base + '.exe' : base;
        if (!isWinPlatform && executablePath.endsWith('.exe')) {
            const noExt = executablePath.slice(0, -4);
            try {
                if (fs.existsSync(noExt) && fs.statSync(noExt).isFile()) {
                    logWarn('[主进程] 发现非 Windows 平台带 .exe 的路径，自动改为无扩展:', noExt);
                    executablePath = noExt;
                }
            } catch (_) { }
        }
        logInfo('[主进程] 可执行文件预期路径:', executablePath);
        if (!isWinPlatform) {
            if (!fs.existsSync(executablePath)) {
                try {
                    const stat = fs.statSync(base);
                    if (stat && stat.isFile()) {
                        executablePath = base; // 已存在无扩展名文件
                    }
                } catch (_) { }
            }
        }

        try {
            await killImageWindows('gdb.exe');
            await killByExePathWindows(executablePath);
            await killConsolePauserForTargetWindows(executablePath);
        } catch (_) { }

        if (!fs.existsSync(executablePath)) {
            throw new Error(`可执行文件不存在: ${executablePath}。请先编译代码（需要包含 -g 参数）。`);
        }

        const config = await resolveDebugger({ debuggerPath: configuredDebuggerPath(), compilerPath: settings.compilerPath });
        signal.throwIfAborted();
        const privateTerminal = process.platform === 'darwin' || config.kind === 'lldb';
        if (privateTerminal && (!useInputBridge
            || !terminalManager.listSessions().some(terminal => terminal.terminalId === options.terminalId))) {
            throw new Error('内置调试终端已关闭，请重新启动调试。');
        }

        const session = config.kind === 'lldb' ? new LLDBDebugger() : new GDBDebugger();
        gdbDebugger = session;
        (session as { terminalId?: string | null }).terminalId = (options.terminalId as string | undefined) || null;
        breakpointChanges = Promise.resolve();
        setupDebuggerEvents();

        if (privateTerminal) {
            const dbgSession = session;
            (dbgSession as { debugTerminal?: unknown }).debugTerminal = terminalManager.createDebuggerTerminal(text => {
                if (gdbDebugger === dbgSession && mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('debug-terminal-output', {
                        terminalId: (dbgSession as { terminalId?: string | null }).terminalId, data: text, raw: true
                    });
                }
            }, error => {
                if (gdbDebugger === dbgSession) dbgSession.emit('error', error);
            });
        }
        await session.start(executablePath, filePath, {
            debuggerPath: config.command,
            env: config.env,
            cwd: path.dirname(executablePath),
            noNewConsole: shouldUseIntegratedTerminal,
            disableInit: process.platform === 'darwin',
            privateTerminal,
            inferiorTTY: (session as { debugTerminal?: { path?: string } } | null)?.debugTerminal?.path || (!useInputBridge ? requestedInferiorTTY : ''),
            ...(process.platform === 'linux' ? { consoleTerminalTemplate: resolveLinuxConsoleTerminalTemplate() } : {})
        });

        signal.throwIfAborted();
        const failedBreakpoints = await synchronizeBreakpoints(session, breakpointSnapshot(options.breakpoints, filePath));
        signal.throwIfAborted();

        if (gdbDebugger !== session || !session.isRunning) throw new Error('调试会话已结束。');
        isDebugging = true;
        currentOpenFile = filePath;
        debugSessionRootDir = path.dirname(filePath);
        autoSkipInternalCounter = 0;
        lastDebugCommand = null;
        mainWindow?.webContents.send('debug-started', { executable: executablePath, sourceFile: filePath, debugger: config.kind });
        if (failedBreakpoints.length) {
            mainWindow?.webContents.send('debug-error', `部分断点无法设置：${failedBreakpoints.join('；')}`);
        }
        const hasBreakpoints = session.getBreakpoints().length > 0;
        mainWindow?.webContents.send('debug-ready-waiting', { hasBreakpoints });

        logInfo('[主进程] 调试会话启动成功');
        return {
            success: true,
            file: filePath,
            executable: executablePath,
            process: ((session as unknown as { process?: ChildProcess; gdbProcess?: ChildProcess }).process || session.gdbProcess)?.pid || null,
            mode: normalizedRunMode
        };

    } catch (error) {
        logError('[主进程] 启动调试会话失败:', error);
        await stopDebugSession({ cancelStart: false }).catch(logWarn);
        if (signal.aborted) throw new Error('已取消启动调试。');
        throw error;
    } finally {
        debugStartController = null;
    }
}

/**
 * 通过 fuser 命令（回退到 /proc 扫描）找到实际打开了指定 TTY 设备的所有 PID。
 * 不能用 ps -t，因为 GDB 的 set inferior-tty 只重定向 fd，不改变控制终端。
 */
function _resolvePidsOnTTY(ttyPath: string): Set<number> {
    const pids = new Set<number>();
    if (!ttyPath) return pids;
    try {
        // 优先用 fuser，速度快且不受进程数限制
        let output = '';
        const fuserResult = spawnSync('fuser', [ttyPath], { encoding: 'utf8', timeout: 2000 });
        if (fuserResult.status === 0 && fuserResult.stdout) {
            // fuser 输出格式: "/dev/pts/2: 6844 6855"
            output = String(fuserResult.stdout || '');
        }
        if (output) {
            const match = output.match(/:\s*([0-9\s]+)$/m);
            if (match) {
                for (const token of match[1].trim().split(/\s+/)) {
                    const pid = parseInt(token, 10);
                    if (pid > 0) pids.add(pid);
                }
            }
        }
        // 回退方案：扫描 /proc/[pid]/fd/（用 find 避免 glob 展开超限）
        if (pids.size === 0) {
            const cmd = `find /proc -maxdepth 2 -name fd -type d 2>/dev/null | while read d; do ls -l "$d" 2>/dev/null; done | grep -F '${ttyPath}' | awk -F/ '{print $3}' | sort -n | uniq`;
            const result = spawnSync('sh', ['-c', cmd], { encoding: 'utf8', timeout: 5000 });
            output = String(result.stdout || '').trim();
            if (output) {
                for (const line of output.split(/\r?\n/)) {
                    const pid = parseInt(line.trim(), 10);
                    if (pid > 0) pids.add(pid);
                }
            }
        }
    } catch (_) { }
    return pids;
}

function _restoreTTYShell() {
    if (process.platform !== 'linux' && process.platform !== 'darwin') return;
    const shellPid = _debugShellPid;
    const ttyPath = _debugTTYPath;
    _debugShellPid = 0;
    _debugInferiorPid = 0;
    _debugTTYPath = '';
    if (!shellPid || !ttyPath) return;

    try {
        // 1. 恢复 shell 前台进程组（必须在 SIGCONT 之前，避免 shell 醒来后收到 SIGTTIN）
        const tcsetScript = `import os, termios; fd = os.open('${ttyPath}', os.O_RDONLY); termios.tcsetpgrp(fd, ${shellPid}); os.close(fd)`;
        spawnSync('python3', ['-c', tcsetScript], { encoding: 'utf8', timeout: 3000 });

        // 2. SIGCONT 恢复 shell
        process.kill(shellPid, 'SIGCONT');
        logInfo('[主进程] TTY 已恢复: shell PID=', shellPid);
    } catch (e: unknown) {
        logWarn('[主进程] TTY 恢复异常:', (e as { message?: string } | null | undefined)?.message || String(e));
    }
}

async function stopDebugSession({ cancelStart = true }: { cancelStart?: boolean } = {}) {
    if (cancelStart) debugStartController?.abort();
    const session = gdbDebugger;
    gdbDebugger = null;
    isDebugging = false;
    currentOpenFile = null;
    debugSessionRootDir = null;
    lastDebugCommand = null;
    autoSkipInternalCounter = 0;
    breakpointChanges = Promise.resolve();
    _restoreTTYShell();
    if (session) {
        const task = debugStopTask.then(async () => {
            try {
                await session.stop();
            } finally {
                (session as { debugTerminal?: { close: () => void } }).debugTerminal?.close();
            }
        });
        debugStopTask = task.catch(() => { });
        await task;
    } else {
        await debugStopTask;
    }
    if (!gdbDebugger) broadcastPendingWatchSnapshot();
    return { success: true };
}

function setupDebuggerEvents() {
    const session = gdbDebugger;
    if (!session) return;
    const on = (name: string, handler: (data: unknown) => void) => session.on(name, (data: unknown) => {
        if (gdbDebugger === session) handler(data);
    });

    logInfo('[主进程] 设置调试器事件监听...');

    on('started', (data) => {
        logInfo('[主进程] 调试器已启动:', data);
        if (pendingWatchExprs && pendingWatchExprs.size > 0) {
            const toApply = Array.from(pendingWatchExprs);
            (async () => {
                for (const expr of toApply) {
                    if (gdbDebugger !== session) return;
                    try { await session.addWatchVariable(expr as string); } catch (e: unknown) { try { logWarn('[主进程] 应用缓冲监视失败:', expr, (e as { message?: string } | null | undefined)?.message || String(e)); } catch (_) { } }
                }
                try {
                    if (gdbDebugger !== session) return;
                    await session.updateVariables();
                    if (gdbDebugger !== session) return;
                    const vars = session.getVariables();
                    if (mainWindow && !mainWindow?.isDestroyed()) mainWindow?.webContents.send('debug-variables-updated', vars);
                } catch (_) { }
            })();
        }
    });

    let lastUpdateAt = 0;
    let refreshChain = Promise.resolve();

    const queueDebuggerRefresh = () => {
        if (!gdbDebugger || !gdbDebugger?.isRunning || gdbDebugger?.programExited) {
            return;
        }
        const targetDebugger = gdbDebugger;
        refreshChain = refreshChain.then(async () => {
            if (!targetDebugger || targetDebugger !== gdbDebugger) return;
            if (!targetDebugger.isRunning || targetDebugger.programExited) return;
            const now = Date.now();
            const gap = now - lastUpdateAt;
            const delay = gap >= 250 ? 0 : (250 - gap);
            if (delay > 0) {
                await new Promise(resolve => setTimeout(resolve, delay));
            }
            if (targetDebugger !== gdbDebugger || (targetDebugger as { _inferiorRunning?: boolean })._inferiorRunning) return;
            lastUpdateAt = Date.now();
            let variables: { local: Record<string, unknown>; global: Record<string, unknown>; watches: Record<string, unknown> } | null = null;
            try {
                variables = await getDebugVariables();
            } catch (e: unknown) {
                logWarn('[主进程] 获取变量失败:', e);
            }
            if (targetDebugger !== gdbDebugger || (targetDebugger as { _inferiorRunning?: boolean })._inferiorRunning) return;
            if (variables) {
                if (mainWindow && !mainWindow?.isDestroyed()) {
                    try { mainWindow?.webContents.send('debug-variables-updated', variables); } catch (_) { }
                }
            } else {
                broadcastCurrentVariablesSnapshot();
            }
            let callStack: { function: string; file: string; line: number; level: number; address: string }[] | null = null;
            try {
                callStack = await getDebugCallStack();
            } catch (e: unknown) {
                logWarn('[主进程] 获取调用栈失败:', e);
            }
            if (targetDebugger === gdbDebugger && !(targetDebugger as { _inferiorRunning?: boolean })._inferiorRunning && callStack && mainWindow && !mainWindow?.isDestroyed()) {
                try { mainWindow?.webContents.send('debug-callstack-updated', callStack); } catch (_) { }
            }
        }).catch((err) => {
            logWarn('[主进程] 调试刷新链执行失败:', (err as { message?: string } | null | undefined)?.message || err);
        });
    };

    on('stopped', (data) => {
        logInfo('[主进程] 程序已停止:', data);
        const stopData = data as { reason?: string; frame?: { file?: string } } | null | undefined;
        const reason = String(stopData?.reason || '').toLowerCase();
        const frameFile = stopData?.frame?.file || '';
        const eligible = lastDebugCommand && AUTO_SKIP_ELIGIBLE_COMMANDS.has(lastDebugCommand);
        const autoSkipReason = reason === 'end-stepping-range' || reason === 'location-reached' || reason === 'function-finished';
        const outsideUserCode = isFrameOutsideUserCode(frameFile);

        if (eligible && autoSkipReason && outsideUserCode && autoSkipInternalCounter < AUTO_SKIP_INTERNAL_LIMIT) {
            const retryCommand = lastDebugCommand as string;
            autoSkipInternalCounter += 1;
            logInfo(`[主进程] 检测到内部暂停(${reason})，frame=${frameFile || '未知'}，自动重试 ${retryCommand} (${autoSkipInternalCounter}/${AUTO_SKIP_INTERNAL_LIMIT})`);
            setTimeout(() => {
                if (gdbDebugger !== session || !session.isRunning || session.programExited) {
                    return;
                }
                sendDebugCommand(retryCommand).catch((err) => {
                    logWarn(`[主进程] 自动重试命令 ${retryCommand} 失败: ${(err as { message?: string } | null | undefined)?.message || err}`);
                });
            }, 0);
            return;
        }

        if (eligible && autoSkipReason && outsideUserCode && autoSkipInternalCounter >= AUTO_SKIP_INTERNAL_LIMIT) {
            logWarn(`[主进程] 自动跳过达到上限，保留暂停状态。reason=${reason}, frame=${frameFile || '未知'}`);
        }

        autoSkipInternalCounter = 0;
        lastDebugCommand = null;
        if (mainWindow) {
            mainWindow?.webContents.send('debug-stopped', data);

            const isPaused = !reason.includes('exit');
            if (isPaused) {
                logInfo('[主进程] 程序暂停，更新变量和调用栈');
                queueDebuggerRefresh();
            } else {
                logInfo('[主进程] 程序已退出，跳过变量和调用栈更新');
            }
        }
    });

    on('running', () => {
        logInfo('[主进程] 程序正在运行...');
        if (mainWindow) {
            mainWindow?.webContents.send('debug-running');
        }
    });

    on('target-output', (text) => {
        if (!mainWindow || mainWindow?.isDestroyed()) return;
        try {
            mainWindow?.webContents.send('debug-terminal-output', {
                data: typeof text === 'string' ? text : String(text ?? '')
            });
        } catch (_) { }
    });

    // Linux / macOS TTY 接管：将被调试进程设为终端前台进程组
    _debugShellPid = 0;
    _debugInferiorPid = 0;
    _debugTTYPath = '';

    on('inferior-started', async (data) => {
        // Linux / macOS TTY 接管：将被调试进程设为终端前台进程组
        if ((session as { debugTerminal?: unknown }).debugTerminal || process.platform !== 'linux') return;
        const inferiorData = data as { ttyPath?: string; pid?: number } | null | undefined;
        const ttyPath = inferiorData?.ttyPath;
        if (!ttyPath) return;
        let inferiorPid = inferiorData?.pid || 0;

        // 保存 TTY 路径，即使接管失败也能用于后续恢复
        _debugTTYPath = ttyPath;

        // 如果 PID 未知，通过扫描 /proc 中实际打开了该 TTY 的进程来查找
        // 不能用 ps -t，因为 GDB 的 set inferior-tty 不会改变被调试进程的控制终端
        if (!inferiorPid) {
            // 先记录当前 TTY 上的 PID（shell 等）
            const beforePids = _resolvePidsOnTTY(ttyPath);
            // 短暂延迟等待 inferior 启动
            await new Promise(r => setTimeout(r, 120));
            if (gdbDebugger !== session) return;
            const afterPids = _resolvePidsOnTTY(ttyPath);
            // 找出新出现的 PID
            for (const pid of afterPids) {
                if (!beforePids.has(pid)) {
                    inferiorPid = pid;
                    break;
                }
            }
            if (!inferiorPid) {
                logWarn('[主进程] TTY接管: 无法通过 /proc 扫描找到 inferior PID（程序可能已快速退出），跳过接管');
                // 记录最小的 shell PID 以备恢复
                if (beforePids.size > 0) {
                    _debugShellPid = Math.min(...beforePids);
                    logInfo('[主进程] TTY接管: 已记录 shell PID=', _debugShellPid, '（未暂停 shell）');
                }
                return;
            }
        }

        _debugInferiorPid = inferiorPid;

        try {
            // 获取终端 shell 的 PID：取 TTY 上最小的 PID（排除 inferior 自身）
            const allPids = _resolvePidsOnTTY(ttyPath);
            let shellPid = 0;
            for (const pid of allPids) {
                if (pid !== inferiorPid && (!shellPid || pid < shellPid)) {
                    shellPid = pid;
                }
            }
            if (!shellPid || shellPid <= 0) {
                logWarn('[主进程] TTY接管失败: 无法获取 shell PID, TTY上的PID:', [...allPids]);
                return;
            }
            _debugShellPid = shellPid;
            logInfo(`[主进程] TTY接管: shell PID=${shellPid}, inferior PID=${inferiorPid}, TTY=${ttyPath}`);

            // 步骤1: tcsetpgrp 将 inferior 设为前台进程组
            const tcsetScript = `import os, termios; fd = os.open('${ttyPath}', os.O_RDONLY); termios.tcsetpgrp(fd, ${inferiorPid}); os.close(fd)`;
            const tcsetResult = spawnSync('python3', ['-c', tcsetScript], { encoding: 'utf8', timeout: 3000 });
            if (tcsetResult.status !== 0) {
                logWarn('[主进程] tcsetpgrp 失败:', tcsetResult.stderr?.trim() || 'unknown');
            } else {
                logInfo('[主进程] tcsetpgrp 成功, inferior 已是终端前台进程组');
            }

            // 步骤2: SIGSTOP 暂停 shell，防止争抢终端输入
            process.kill(shellPid, 'SIGSTOP');
            logInfo('[主进程] 已发送 SIGSTOP 到 shell PID:', shellPid);
        } catch (e: unknown) {
            logWarn('[主进程] TTY接管异常:', (e as { message?: string } | null | undefined)?.message || String(e));
        }
    });

    on('error', error => {
        logError('[主进程] 调试器错误:', error);
        if (debugStartController) return;
        mainWindow?.webContents.send('debug-error', { message: (error as Error).message, fatal: true });
        void stopDebugSession().catch(logWarn);
    });

    on('exited', (data) => {
        const { code, signal } = data as { code?: number | null; signal?: string | null };
        if (debugStartController) return;
        mainWindow?.webContents.send('debug-stopped', { reason: 'program-exited', exitCode: code, signal });
        void stopDebugSession().catch(logWarn);
    });

    on('breakpoint-set', (data) => {
        logInfo('[主进程] 断点已设置:', data);
        if (mainWindow) {
            mainWindow?.webContents.send('debug-breakpoint-set', data);
        }
    });

    on('breakpoint-removed', (data) => {
        logInfo('[主进程] 断点已移除:', data);
        if (mainWindow) {
            mainWindow?.webContents.send('debug-breakpoint-removed', data);
        }
    });

    on('breakpoint-hit', (data) => {
        logInfo('[主进程] 断点命中:', data);
        if (mainWindow) {
            mainWindow?.webContents.send('debug-breakpoint-hit', data);
            try {
                if (!mainWindow?.isDestroyed()) {
                    mainWindow.setAlwaysOnTop(true, 'screen-saver');
                    mainWindow?.show();
                    mainWindow?.focus();
                    setTimeout(() => {
                        try { if (!mainWindow?.isDestroyed()) mainWindow?.setAlwaysOnTop(false); } catch (_) { }
                    }, 600);
                }
            } catch (e: unknown) { try { logWarn('[主进程] 置顶聚焦失败:', (e as { message?: string } | null | undefined)?.message || String(e)); } catch (_) { } }
        }
    });

    on('variables-updated', (data) => {
        logInfo('[主进程] 变量已更新');
        if (mainWindow) {
            mainWindow?.webContents.send('debug-variables-updated', data);
        }
    });

    on('callstack-updated', (data) => {
        logInfo('[主进程] 调用栈已更新');
        if (mainWindow) {
            mainWindow?.webContents.send('debug-callstack-updated', data);
        }
    });

    on('program-exited', data => {
        logInfo('[主进程] 程序退出事件:', data);
        mainWindow?.webContents.send('debug-program-exited', data);
        // Let the final PTY output reach the terminal before closing it.
        setTimeout(() => {
            if (gdbDebugger === session) void stopDebugSession().catch(logWarn);
        }, 100);
    });

    logInfo('[主进程] 调试器事件监听已设置完成');
}

async function sendDebugCommand(command: string) {
    if (!gdbDebugger || !gdbDebugger?.isRunning) {
        throw new Error('调试器未运行');
    }
    if (gdbDebugger?.programExited) {
        throw new Error('程序已结束');
    }
    try {
        const session = gdbDebugger;
        if ((session as { _inferiorRunning?: boolean })._inferiorRunning) return { success: true };
        await breakpointChanges;
        if (gdbDebugger !== session || !session.isRunning || session.programExited || (session as { _inferiorRunning?: boolean })._inferiorRunning) {
            return { success: false };
        }
        lastDebugCommand = command;
        logInfo(`[主进程] 执行调试命令: ${command}`);

        switch (command) {
            case 'continue':
                try { await gdbDebugger?.run(); logInfo('[主进程] 程序已启动'); }
                catch (error) {
                    if (!(gdbDebugger as { _inferiorRunning?: boolean } | null)?._inferiorRunning) throw error;
                }
                break;
            case 'step':
                await gdbDebugger?.stepOver();
                break;
            case 'stepi':
                await gdbDebugger?.stepInto();
                break;
            case 'finish':
                await gdbDebugger?.stepOut();
                break;
            default:
                throw new Error(`未知的调试命令: ${command}`);
        }

        return { success: true };

    } catch (error) {
        logError('[主进程] 发送调试命令失败:', error);
        lastDebugCommand = null;
        throw error;
    }
}

async function sendDebugInput(input: string) {
    if (!gdbDebugger || !gdbDebugger?.isRunning) {
        throw new Error('调试器未运行');
    }

    try {
        const session = gdbDebugger;
        if ((session as { debugTerminal?: unknown }).debugTerminal) {
            const dbg = session as unknown as { debugTerminal: { write: (s: string) => Promise<boolean> }; programExited: boolean; interrupt: () => Promise<void> };
            if (input === '\x03' && (session as { _inferiorRunning?: boolean })._inferiorRunning) {
                await dbg.interrupt();
                return { success: true, accepted: true };
            }
            const accepted = !dbg.programExited && await dbg.debugTerminal.write(input);
            return { success: accepted, accepted };
        }
        const accepted = await session.sendInput(input);
        if (!accepted && mainWindow && !mainWindow?.isDestroyed()) {
            const now = Date.now();
            if (now - lastDebugInputRejectedNoticeTs > 1200) {
                lastDebugInputRejectedNoticeTs = now;
                try {
                    mainWindow?.webContents.send('debug-terminal-output', {
                        data: '\r\n[调试] 当前处于暂停态，请点击继续运行后再输入\r\n'
                    });
                } catch (_) { }
            }
        }
        return { success: true, accepted };

    } catch (error) {
        logError('发送调试输入失败:', error);
        throw error;
    }
}

function enqueueBreakpointChange(change: (session: GDBDebugger) => Promise<unknown>) {
    const session = gdbDebugger;
    const task = breakpointChanges.then(() => {
        if (!session || session !== gdbDebugger || !session.isRunning || session.programExited) {
            throw new Error('调试器未运行');
        }
        return change(session);
    });
    breakpointChanges = task.catch(() => { });
    return task;
}

function changeDebugBreakpoint(breakpoint: { file?: string; line?: string | number }, add: boolean) {
    const { file, line } = breakpoint || {};
    if (typeof file !== 'string' || !path.isAbsolute(file) || !Number.isSafeInteger(line) || (line as number) <= 0) {
        return Promise.reject(new Error('无效的断点位置。'));
    }
    return enqueueBreakpointChange(async session => {
        const key = breakpointKey(file, line as number);
        const active = session.getBreakpoints().filter(point => breakpointKey(point.file, point.line) === key);
        if (add && !active.length) await session.setBreakpoint(file, line as number);
        if (!add) {
            for (const point of active) await session.removeBreakpoint(point.number);
        }
        return { success: true, file, line };
    });
}

function addBreakpoint(breakpoint: { file?: string; line?: string | number }) { return changeDebugBreakpoint(breakpoint, true); }
function removeBreakpoint(breakpoint: { file?: string; line?: string | number }) { return changeDebugBreakpoint(breakpoint, false); }

async function getDebugVariables() {
    if (!gdbDebugger || !gdbDebugger?.isRunning) {
        throw new Error('调试器未运行');
    }

    try {
        const updated = await gdbDebugger?.updateVariables();
        const variables = (gdbDebugger as GDBDebugger).getVariables();
        return {
            local: variables.local || {},
            global: variables.global || {},
            watches: variables.watches || {}
        };
    } catch (error) {
        logError('获取调试变量失败:', error);
        throw error;
    }
}

async function getDebugCallStack() {
    if (!gdbDebugger || !gdbDebugger?.isRunning) {
        throw new Error('调试器未运行');
    }

    try {
        await gdbDebugger?.updateCallStack();
        return gdbDebugger?.getCallStack();

    } catch (error) {
        logError('获取调用堆栈失败:', error);
        throw error;
    }
}
