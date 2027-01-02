import { spawn, spawnSync, ChildProcess } from 'child_process';
import * as path from 'path';
import * as os from 'os';
import EventEmitter from 'events';
import * as fs from 'fs';
import {
    tokenizeGDBLocals,
    parseGDBWatchValue,
    tokenizeBacktrace
} from './gdb-utils';
const GDB_PROMPT = 'oicpp_gdb:';
const FULL_GDB_PROMPT = '>>>>>>' + GDB_PROMPT;
interface GDBVariable { name: string; value: string; type: string; children: GDBVariable[]; [key: string]: unknown; }
const reThreadSwitch = /^\[Switching to thread .*\]#0[ \t]+(0x[A-Fa-f0-9]+) in (.*) from (.*)/;
const reThreadSwitch2 = /^\[Switching to thread .*\]#0[ \t]+(0x[A-Fa-f0-9]+) in (.*) from (.*):(\d+)/;
const reBreak = /^(.+):(\d+):\d+:[begmidl]+:(0x[0-9A-Fa-f]+)\r?$/;
const reBreak2 = /^(0x[A-Fa-f0-9]+) in (.*) from (.*)/;
const reBreak3 = /^(0x[A-Fa-f0-9]+) in (.*)/;
const reCatchThrow = /^Catchpoint (\d+) \(exception thrown\), (0x[0-9a-f]+) in (.+) from (.+)$/;
const reCatchThrowNoFile = /^Catchpoint (\d+) \(exception thrown\), (0x[0-9a-f]+) in (.+)$/;
const rePendingFoundWin = /^Pending[ \t]+breakpoint[ \t]+["]+([A-Za-z]:)([^:]+):(\d+)".*/;
const rePendingFoundUnix = /^Pending[ \t]+breakpoint[ \t]+["]+([^:]+):(\d+)".*/;
const rePendingFound1 = /^Breakpoint[ \t]+(\d+),.*/;
const reTempBreakFound = /^[Tt]emporary[ \t]breakpoint[ \t](\d+),.*/;
const reChildPid1 = /Thread[ \t]+[xA-Fa-f0-9-]+[ \t]+\(LWP (\d+)\)\]/;
const reChildPid2 = /\[New [tT]hread[ \t]+\d+\.[xA-Fa-f0-9-]+\]/;
const reSignalStop = /^(?:Program|Thread \d+(?: "[^"]*")?) received signal (SIG[A-Z0-9]+)/;
const reInferiorExited = /^\[Inferior[ \t].+[ \t]exited normally\]$/;
const reInferiorExitedWithCode = /^\[[Ii]nferior[ \t].+[ \t]exited[ \t]with[ \t]code[ \t](\d+)\]$/;
class GDBDebugger extends EventEmitter {
    declare isRunning: boolean;
    declare programExited: boolean;
    declare gdbProcess: ChildProcess | null;
    declare _variables: { local: Record<string, unknown>; global: Record<string, unknown>; watches: Record<string, unknown> };
    declare _callStack: { function: string; file: string; line: number; level: number; address: string }[];
    declare _breakpoints: { number: number; file: string; line: number; address?: string; pending?: boolean }[];
    declare _watchExpressions: Set<string>;
    declare _inferiorRunning: boolean;
    declare _cmdQueue: { cmd: string; resolve: (value: unknown) => void; reject: (reason?: unknown) => void; parser: ((line: string) => void) | null; isContinue: boolean }[];
    declare _queueBusy: boolean;
    declare _currentCmd: { cmd: string; resolve: (value: unknown) => void; reject: (reason?: unknown) => void; parser: ((line: string) => void) | null; isContinue: boolean } | null;
    declare _cursor: { file: string; function: string; address: string; line: number; changed: boolean };
    declare _buffer: string;
    declare _programStopped: boolean;
    declare _isStarted: boolean;
    declare _manualBreakOnEntry: boolean;
    declare privateTerminal: boolean;
    declare _ttyProcess: ChildProcess | null;
    declare _ttyProcessPid: number;
    declare _ttyPath: string | null;
    declare _linuxTTYOptions: { shell?: string | undefined; args?: string[] | undefined; inferiorTTY?: string | undefined; noNewConsole?: boolean | undefined; consoleTerminalTemplate?: string | undefined };
    declare _ttyShellPid: number | null;
    declare _shortPathCache: Map<string, string>;
    constructor() {
        super();
        this.isRunning = false;
        this.programExited = false;
        this.gdbProcess = null;
        this._variables = { local: {}, global: {}, watches: {} };
        this._callStack = [];
        this._breakpoints = [];
        this._watchExpressions = new Set();
        this._inferiorRunning = false;
        this._cmdQueue = [];
        this._queueBusy = false;
        this._currentCmd = null;
        this._buffer = '';
        this._programStopped = true;
        this._isStarted = false;
        this._manualBreakOnEntry = false;
        this._cursor = { file: '', function: '', address: '', line: -1, changed: false };
        this._ttyProcess = null;
        this._ttyProcessPid = 0;
        this._ttyPath = null;
        this._linuxTTYOptions = {};
        this._ttyShellPid = null;
        this._shortPathCache = new Map();
    }
    _queueCommand(cmd: string, opts: { parser?: ((line: string) => void) | null; isContinue?: boolean; highPriority?: boolean } = {}) {
        return new Promise((resolve, reject) => {
            const entry = { cmd, resolve, reject, parser: opts.parser || null, isContinue: !!opts.isContinue };
            if (opts.highPriority) this._cmdQueue.unshift(entry);
            else this._cmdQueue.push(entry);
            this._runQueue();
        });
    }
    _runQueue() {
        if (this._queueBusy || this._cmdQueue.length === 0 || !this._programStopped) return;
        const entry = this._cmdQueue[0];
        if (!entry || !entry.cmd) {
            this._cmdQueue.shift();
            if (entry.resolve) entry.resolve(undefined);
            this._runQueue();
            return;
        }
        this._queueBusy = true;
        this._currentCmd = entry;
        if (entry.isContinue) {
            this._programStopped = false;
            this._inferiorRunning = true;
            this.emit('running');
        }
        const line = entry.cmd + '\n';
        try { global.logInfo?.('[GDB<<]', line.trim()); } catch (_) { }
        try {
            if (!this.gdbProcess || !this.gdbProcess.stdin || this.gdbProcess.stdin.destroyed) {
                throw new Error('GDB 进程已退出');
            }
            this.gdbProcess.stdin.write(line);
        } catch (error) {
            this._queueBusy = false;
            this._currentCmd = null;
            this._cmdQueue.shift();
            try { entry.reject?.(error); } catch (_) { }
            this._runQueue();
        }
    }
    _send(cmd: string, opts: { parser?: ((line: string) => void) | null; isContinue?: boolean } = {}): Promise<string> { return this._queueCommand(cmd, opts) as Promise<string>; }
    _sendContinue(cmd: string, opts: { parser?: ((line: string) => void) | null; isContinue?: boolean } = {}) { return this._queueCommand(cmd, { ...opts, isContinue: true }); }
    async start(executablePath: string, sourcePath: string, options: { parser?: ((line: string) => void) | null; isContinue?: boolean; relaxedInit?: boolean; env?: Record<string, string>; gdbPath?: string; disableInit?: boolean; [key: string]: unknown } = {}) {
        if (this.gdbProcess) await this.stop();
        this.programExited = false;
        this._inferiorRunning = false;
        this._programStopped = true;
        this._isStarted = false;
        this._cursor = { file: '', function: '', address: '', line: -1, changed: false };
        this._cmdQueue = [];
        this._queueBusy = false;
        const relaxedInit = !!options.relaxedInit;
        const env = options.env ? { ...process.env, ...options.env } : { ...process.env };
        const gdbExe = (options.debuggerPath as string) || options.gdbPath || 'gdb';
        const args = ['-fullname', '-quiet'];
        if (options.disableInit) args.unshift('-nx');
        this.gdbProcess = spawn(gdbExe, args, { stdio: ['pipe', 'pipe', 'pipe'], env, cwd: options.cwd as string | undefined, windowsHide: false });
        const proc = this.gdbProcess;
        (proc.stdout as NonNullable<ChildProcess["stdout"]>).setEncoding('utf8');
        (proc.stdout as NonNullable<ChildProcess["stdout"]>).on('data', (data) => this._onData(data as string));
        this.privateTerminal = !!options.privateTerminal;
        (proc.stderr as NonNullable<ChildProcess["stderr"]>).on('data', (d) => {
            const text = d.toString();
            if (text.includes('Failed to set controlling terminal')) return;
            if (process.platform === 'darwin' && /Mach task port|task_for_pid|not (?:properly )?code[- ]signed/i.test(text)) {
                this.emit('error', new Error('GDB 无法取得 macOS 调试权限。请检查 GDB 代码签名，或在编译器设置中改用系统 LLDB。'));
            }
            try { global.logWarn?.('[GDB-STDERR]', text); } catch (_) { }
        });
        this.gdbProcess.on('exit', (code, signal) => {
            if (this._buffer) { this._parseOutput(this._buffer); this._buffer = ''; }
            this.isRunning = false; this.programExited = true;
            this._programStopped = true; this._inferiorRunning = false;
            this.rejectPending(new Error('GDB 进程已退出'));
            this.emit('exited', { code, signal });
        });
        // spawn 失败（gdb 不存在/无权限）只会异步 emit 'error'。没有监听器时它是未捕获异常，
        // 且初始化命令永远等不到提示符，start() 会永久挂起。
        this.gdbProcess.on('error', (error) => {
            const err = new Error(`GDB 启动失败: ${error?.message || String(error)}`);
            this.isRunning = false;
            this.programExited = true;
            this._programStopped = true;
            this._inferiorRunning = false;
            const pending = this._cmdQueue.splice(0);
            this._queueBusy = false;
            this._currentCmd = null;
            for (const entry of pending) {
                try { entry.reject?.(err); } catch (_) { }
            }
            try { global.logError?.('[GDB]', err.message); } catch (_) { }
            try { this.emit('error', err); } catch (_) { }
        });
        const runInit = async (cmd: string) => {
            try { await this._send(cmd); } catch (e: unknown) { if (!relaxedInit) throw e; }
        };
        const initWatchdog = setTimeout(() => {
            if (this.isRunning) return;
            const err = new Error('GDB 启动超时');
            const pending = this._cmdQueue.splice(0);
            this._queueBusy = false;
            this._currentCmd = null;
            for (const entry of pending) {
                try { entry.reject?.(err); } catch (_) { }
            }
            try { this.gdbProcess?.kill(); } catch (_) { }
        }, 30000);
        try {
            await runInit(`set prompt ${FULL_GDB_PROMPT}`);
            await runInit('show version');
            await runInit('set confirm off');
            await runInit('set width 0');
            await runInit('set height 0');
            await runInit('set breakpoint pending on');
            await runInit('set print asm-demangle on');
            await runInit('set unwindonsignal on');
            await runInit(`set print elements ${options.printElements || 200}`);
            await runInit('set filename-display absolute');
            await runInit('set style enabled off');
            await runInit('set print pretty on');
            await runInit('set print array-indexes on');
            if (process.platform === 'win32') {
                await runInit(`set new-console ${options.noNewConsole ? 'off' : 'on'}`);
            } else if (process.platform === 'linux' || process.platform === 'darwin') {
                this._linuxTTYOptions = {
                    inferiorTTY: typeof options.inferiorTTY === 'string' ? options.inferiorTTY : undefined,
                    noNewConsole: !!options.noNewConsole,
                    consoleTerminalTemplate: typeof options.consoleTerminalTemplate === 'string' ? options.consoleTerminalTemplate : ''
                };
                await this._cleanupLinuxTTY();
                if (this._linuxTTYOptions.inferiorTTY) this._ttyPath = this._linuxTTYOptions.inferiorTTY;
            }
            await this._send(`file "${this._escapePath(executablePath)}"`);
            this.isRunning = true;
            this.emit('started', { executable: executablePath, sourceFile: sourcePath });
        } finally {
            clearTimeout(initWatchdog);
        }
    }
    async stop() {
        if (!this.gdbProcess) return;
        try {
            this.rejectPending(new Error('调试会话已停止'));
            if (this._inferiorRunning) {
                try { process.kill(this.gdbProcess.pid as number, 'SIGINT'); } catch (_) { }
                await new Promise(r => setTimeout(r, 200));
            }
            await this._quitGDB();
        } catch (_) { }
        try { this.gdbProcess.kill(); } catch (_) { }
        this.gdbProcess = null;
        this.isRunning = false;
        this._programStopped = true;
        this._inferiorRunning = false;
        this.rejectPending(new Error('调试会话已停止'));
        await this._cleanupLinuxTTY();
    }
    // gdb 收到 quit 会立即退出、不会打印自定义提示符，因此不能依赖 _send('quit')
    // （它等待返回提示符，会永不完成，导致 stop() 卡死）。改为「写入 quit 后等待进程退出（带超时兜底）」。
    _quitGDB() {
        return new Promise<void>((resolve) => {
            const p = this.gdbProcess;
            if (!p) { resolve(); return; }
            if (p.exitCode !== null || p.signalCode !== null) { resolve(); return; }
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                p.removeListener('exit', onExit);
                resolve();
            };
            const onExit = () => finish();
            const timer = setTimeout(finish, 1500);
            p.once('exit', onExit);
            try { (p.stdin as NodeJS.WriteStream).write('quit\n'); } catch (_) { finish(); }
        });
    }
    rejectPending(error: Error) {
        const pending = this._cmdQueue.splice(0);
        this._queueBusy = false;
        this._currentCmd = null;
        for (const entry of pending) entry.reject(error);
    }
    async run(): Promise<void> {
        if (this.programExited) throw new Error('Program has exited');
        if (this._inferiorRunning) throw new Error('The program is already running');
        if (this._isStarted && !this.programExited) return this.continue();
        if (process.platform === 'linux' || this._ttyPath) {
            try {
                const tty = await this._ensureLinuxTTY();
                if (tty && tty.ttyPath) await this._send(`set inferior-tty ${tty.ttyPath}`);
            } catch (e: unknown) { global.logWarn?.('[GDB] TTY 失败', e); }
        }
        this._isStarted = true;
        this._sendContinue('run').catch(e => global.logWarn?.('[GDB] run 失败:', e?.message || e));
        if (!this.privateTerminal && this._ttyPath) {
            this.emit('inferior-started', { pid: 0, ttyPath: this._ttyPath });
        }
    }
    async continue(): Promise<void> {
        if (this.programExited) throw new Error('Program has exited');
        if (this._inferiorRunning) throw new Error('The program is already running');
        if (!this._isStarted) return this.run();
        this._manualBreakOnEntry = false;
        this._sendContinue('cont').catch(e => global.logWarn?.('[GDB] cont 失败:', e?.message || e));
    }
    async stepOver() {
        if (this.programExited) throw new Error('Program has exited');
        if (this._inferiorRunning) throw new Error('The program is already running');
        this._manualBreakOnEntry = false;
        this._sendContinue('next').catch(e => global.logWarn?.('[GDB] next 失败:', e?.message || e));
    }
    async stepInto() {
        if (this.programExited) throw new Error('Program has exited');
        if (this._inferiorRunning) throw new Error('The program is already running');
        this._manualBreakOnEntry = false;
        this._sendContinue('step').catch(e => global.logWarn?.('[GDB] step 失败:', e?.message || e));
    }
    async stepOut() {
        if (this.programExited) throw new Error('Program has exited');
        if (this._inferiorRunning) throw new Error('The program is already running');
        this._manualBreakOnEntry = false;
        this._sendContinue('finish').catch(e => global.logWarn?.('[GDB] finish 失败:', e?.message || e));
    }
    async setBreakpoint(file: string, line: string | number) {
        const lineNum = Number.parseInt(line as string, 10);
        if (!Number.isInteger(lineNum) || lineNum <= 0) {
            throw new Error('无效的断点行号');
        }
        if (typeof file !== 'string' || !file.trim() || /[\r\n]/.test(file)) {
            throw new Error('无效的断点文件路径');
        }
        const loc = `${this._escapePath(file)}:${lineNum}`;
        const output = (await this._send(`break "${loc}"`)) as string;
        const m = /Breakpoint (\d+) at (0x[0-9A-Fa-f]+)/.exec(output || '');
        if (m) {
            const bp = { number: parseInt(m[1], 10), file: this._normalizePath(file), line: lineNum, address: m[2] };
            this._breakpoints.push(bp);
            this.emit('breakpoint-set', bp);
            return bp;
        }
        const mp = /Breakpoint (\d+)[ \t]\("(.+):(\d+)"\)[ \t]pending\./.exec(output || '');
        if (mp) {
            const bp = { number: parseInt(mp[1], 10), file: this._normalizePath(mp[2]), line: parseInt(mp[3], 10), pending: true };
            this._breakpoints.push(bp);
            this.emit('breakpoint-set', bp);
            return bp;
        }
        throw new Error(output || 'Failed to set breakpoint');
    }
    async removeBreakpoint(number: number) {
        await this._send(`delete breakpoints ${number}`);
        this._breakpoints = this._breakpoints.filter(b => b.number !== number);
        this.emit('breakpoint-removed', { number });
    }
    getBreakpoints() {
        return this._breakpoints.map(b => ({ ...b }));
    }
    async addWatchVariable(expr: string) { this._watchExpressions.add(expr); await this.updateVariables(); }
    async removeWatchVariable(expr: string) { this._watchExpressions.delete(expr); delete this._variables.watches[expr]; this.emit('variables-updated', this._variables); }
    async updateVariables() {
        if (!this.isRunning || this._inferiorRunning || this.programExited) return;
        let needsRetry = false;
        try {
            const out = await this._send('info locals');
            if (out && out !== 'No locals.') {
                const parsed = tokenizeGDBLocals(out);
                this._variables.local = {};
                for (const item of parsed as { name: string; value: string }[]) {
                    const e = { name: item.name, value: item.value, type: '', children: [] };
                    parseGDBWatchValue(e, item.value);
                    this._variables.local[item.name] = e;
                }
            }
        } catch (e: unknown) { global.logWarn?.('[GDB] 局部变量失败', e); needsRetry = true; }
        if (!this.isRunning || this._inferiorRunning || this.programExited) return;
        try {
            const out = await this._send('info args');
            if (out && out !== 'No arguments.') {
                for (const item of tokenizeGDBLocals(out) as { name: string; value: string }[]) {
                    const e = { name: item.name, value: item.value, type: '', children: [] };
                    parseGDBWatchValue(e, item.value);
                    this._variables.local[item.name] = e;
                }
            }
        } catch (e: unknown) { global.logWarn?.('[GDB] 参数失败', e); needsRetry = true; }
        if (!this.isRunning || this._inferiorRunning || this.programExited) return;
        this._variables.watches = {};
        for (const expr of this._watchExpressions) {
            try {
                let typeStr = '';
                try { const t = (await this._send(`whatis ${expr}`)) as string; if (t && t.startsWith('type = ')) typeStr = t.substring(7).trim(); } catch (_) { }
                const out = (await this._send(`output ${expr}`)) as string;
                const e = { name: expr, value: out || '', type: typeStr, children: [] };
                parseGDBWatchValue(e, out || '');
                this._variables.watches[expr] = e;
            } catch (_) { this._variables.watches[expr] = { name: expr, value: '<error>', children: [] }; }
        }
        this.emit('variables-updated', this._variables);
        if (needsRetry) setTimeout(() => { if (this.isRunning && !this._inferiorRunning && !this.programExited) this.updateVariables().catch(() => { }); }, 500);
    }
    async updateCallStack() {
        if (!this.isRunning || this._inferiorRunning || this.programExited) return;
        try {
            const out = await this._send('bt 30');
            this._callStack = tokenizeBacktrace(out || '').map(f => {
                const fr = f as { function: string; file: string; line: number; level: number; address: string };
                return { function: fr.function || '??', file: this._normalizePath(fr.file), line: fr.line, level: fr.level, address: fr.address };
            });
            this.emit('callstack-updated', this._callStack);
        } catch (e: unknown) { global.logWarn?.('[GDB] 堆栈失败', e); }
    }
    getVariables() { return this._variables; }
    getCallStack() { return this._callStack; }
    async expandVariable(name: string, options: { parser?: ((line: string) => void) | null; isContinue?: boolean; [key: string]: unknown } = {}) {
        let root: GDBVariable | null = null;
        const scope = options.scope || 'local';
        if (scope === 'watch' && this._variables.watches[name]) root = this._variables.watches[name] as GDBVariable;
        else if (scope === 'local' && this._variables.local[name]) root = this._variables.local[name] as GDBVariable;
        else if (scope === 'global' && this._variables.global[name]) root = this._variables.global[name] as GDBVariable;
        if (!root) {
            if (this._variables.watches[name]) root = this._variables.watches[name] as GDBVariable;
            else if (this._variables.local[name]) root = this._variables.local[name] as GDBVariable;
            else if (this._variables.global[name]) root = this._variables.global[name] as GDBVariable;
        }
        if (!root) throw new Error(`Variable ${name} not found`);
        const path = (options.path || []) as string[];
        if ((!path || path.length === 0) && (!root.children || root.children.length === 0)) {
            try { const out = await this._send(`output ${name}`); parseGDBWatchValue(root, out || ''); } catch (e: unknown) { global.logWarn?.(`[GDB] 无法获取 ${name} 子项`, e); }
        }
        let current = root;
        if (path) for (const p of path) { const idx = Number(p); if (current.children && current.children[idx]) current = current.children[idx]; else break; }
        return { name, scope, path: options.path, data: current };
    }
    async collapseVariable() { return {}; }
    interrupt() {
        if (this._inferiorRunning && this.gdbProcess?.pid) process.kill(this.gdbProcess.pid, 'SIGINT');
    }
    async sendInput(input: unknown) {
        if (!this.gdbProcess || !this.gdbProcess.stdin || !this._inferiorRunning) return false;
        try { const t = String(input ?? '').replace(/\r/g, '\n'); if (t) { this.gdbProcess.stdin.write(t); return true; } } catch (_) { }
        return false;
    }
    _onData(chunk: string) { this._buffer += chunk; this._parseBuffer(); }
    _parseBuffer() {
        // 关键：仅当缓冲区末尾出现「完整且其后无内容」的提示符时，才认定为真正的 GDB 提示符。
        // 这样可避免被调试程序自身输出中恰好包含 oicpp_gdb: / >>>>oicpp_gdb: 的文本干扰。
        let idx = -1;
        let searchFrom = 0;
        while (true) {
            const found = this._buffer.indexOf(FULL_GDB_PROMPT, searchFrom);
            if (found === -1) break;
            const after = this._buffer.substring(found + FULL_GDB_PROMPT.length);
            if (after.trim() === '') { idx = found; break; }
            searchFrom = found + 1;
        }
        if (idx === -1) {
            // 尚未到达提示符：运行中的程序输出需及时转发为目标输出，
            // 但绝不能把 GDB 自身的控制消息（断点命中/退出/信号等）也当作程序输出消费掉，
            // 否则 program-exited / stopped 事件会丢失，导致状态错乱、命令队列卡死。
            if (this._inferiorRunning && this._buffer.length > 0) {
                const safeEnd = this._safeDrainEnd();
                if (safeEnd > 0) {
                    this._emitTargetOutput(this._buffer.substring(0, safeEnd));
                    this._buffer = this._buffer.substring(safeEnd);
                }
            }
            return;
        }
        const content = this._buffer.substring(0, idx);
        this._buffer = this._buffer.substring(idx + FULL_GDB_PROMPT.length);
        const clean = content.replace(/^\n+/, '').replace(/\n+$/, '');
        this._parseOutput(clean);
        if (this._buffer.includes(FULL_GDB_PROMPT)) this._parseBuffer();
    }
    // 在运行态中，找到可以安全作为「程序输出」转发的子串末尾：
    // 从缓冲区开头逐个完整行扫描，遇到第一条 GDB 控制消息即停止（该行及之后留待提示符统一处理）。
    _safeDrainEnd() {
        const buf = this._buffer;
        let pos = 0;
        let safeEnd = -1;
        while (pos < buf.length) {
            const nl = buf.indexOf('\n', pos);
            if (nl === -1) break; // 不完整行，保留
            const line = buf.substring(pos, nl);
            if (this._isCriticalControlLine(line)) break;
            safeEnd = nl + 1;
            pos = nl + 1;
        }
        return safeEnd;
    }
    // 判断某一行是否属于「必须交给 _parseOutput 处理」的 GDB 控制消息。
    _isCriticalControlLine(line: string): boolean {
        if (!line) return false;
        if (line.charCodeAt(0) === 0x1A) return true; // -fullname 的源文件行标记
        const t = line.trim();
        if (!t) return false;
        if (reInferiorExited.test(t) || reInferiorExitedWithCode.test(t)) return true;
        if (reSignalStop.test(t)) return true;
        if (/^Program (exited|terminated with signal) /.test(t)) return true;
        if (/^During startup program exited/.test(t)) return true;
        if (/^Thread \d+ hit (Breakpoint|Catchpoint) \d+/.test(t)) return true;
        if (/^(Breakpoint|Temporary breakpoint) \d+/.test(t)) return true;
        if (/^Catchpoint \d+ /.test(t)) return true;
        if (/^\[Switching to thread /.test(t)) return true;
        return false;
    }
    _parseOutput(output: string) {
        this._queueBusy = false;
        const cmd = this._currentCmd;
        const wasContinueCmd = !!(cmd && cmd.isContinue);
        if (cmd) {
            this._cmdQueue.shift(); this._currentCmd = null;
            const result = cmd.parser && output ? cmd.parser(output) : (output || '');
            if (cmd.resolve) cmd.resolve(result);
        }
        if (!output) return;
        try { global.logInfo?.('[GDB>>]', output.substring(0, 500)); } catch (_) { }
        this._detectChildPid(output);
        const lines = output.split('\n');
        const targetLines = [] as unknown[];
        let stoppedSignal: string | undefined;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (line.startsWith('>>>>>>') || line === GDB_PROMPT) continue;
            if (line.startsWith('GNU gdb')) continue;
            if (line.startsWith('Error creating process') || line.startsWith('Program exited') ||
                line.startsWith('Program terminated with signal') || line.startsWith('During startup program exited') ||
                line.includes('program is not being run') || line.includes('Target detached') ||
                reInferiorExited.test(line) || reInferiorExitedWithCode.test(line)) {
                this._programStopped = true; this._isStarted = false;
                this._inferiorRunning = false; this._queueBusy = false;
                let ec; const mc = reInferiorExitedWithCode.exec(line); if (mc) ec = parseInt(mc[1], 10);
                this.emit('program-exited', { exitCode: ec });
                continue;
            }
            if (line.includes('(no debugging symbols found)')) continue;
            const signalStop = reSignalStop.exec(line);
            if (signalStop) {
                stoppedSignal = signalStop[1];
                this._programStopped = true; this._queueBusy = false; this._inferiorRunning = false;
                if (!['SIGINT', 'SIGTRAP', 'SIGSTOP'].includes(stoppedSignal)) this.emit('signal-received', { signal: line });
                continue;
            }
            if (line.startsWith('Error ') || line.startsWith('No such') || line.startsWith('Cannot evaluate')) continue;
            if (line.startsWith('Cannot find bounds of current function') || line.startsWith('No stack')) { this._programStopped = true; this._inferiorRunning = false; continue; }
            if (line.startsWith('Pending breakpoint ')) { this._handlePendingBreakpoint(line, lines, i); continue; }
            if (line.startsWith('Breakpoint ') && rePendingFound1.test(line)) continue;
            if (line.startsWith('Temporary breakpoint') && reTempBreakFound.test(line)) continue;
            if (line.length > 0 && line.charCodeAt(0) === 0x1A) { this._handleMainBreakpoint(line); continue; }
            if (this._handleOtherBreakInfo(line)) continue;
            if (this._isGDBInternalNoise(line)) continue;
            if (line.trim()) targetLines.push(line);
        }

        if (targetLines.length > 0 && wasContinueCmd) this._emitTargetOutput(targetLines.join('\n'));
        if (this._cmdQueue.length === 0 && !this._programStopped && !this._cursor.changed) {
            this._programStopped = true; this._inferiorRunning = false;
        }
        if (this._cursor.changed || stoppedSignal) {
            this._programStopped = true; this._inferiorRunning = false; this._queueBusy = false;
            const location = this._cursor.changed ? this._cursor : { file: '', line: -1, function: '', address: '' };
            this.emit('stopped', {
                reason: stoppedSignal || location.line < 0 ? 'signal-received' : 'breakpoint-hit',
                file: this._normalizePath(location.file),
                line: location.line, function: location.function, address: location.address
            });
            this._cursor.changed = false;
        } else if (this._programStopped) { this._inferiorRunning = false; }
        if (this._programStopped) this._runQueue();
    }
    _detectChildPid(output: string) {
        if (process.platform === 'win32') {
            const m = reChildPid2.exec(output);
            if (m) { const p = parseInt(m[0].substring(m[0].lastIndexOf(' ') + 1).split('.')[0], 10); if (p > 0) { this.emit('child-pid', p); } }
        } else {
            const m = reChildPid1.exec(output);
            if (m) {
                const p = parseInt(m[1], 10);
                if (p > 0) {
                    this.emit('child-pid', p);
                    const ttyPath = this._ttyPath || '';
                    if (ttyPath && !this.privateTerminal) {
                        this.emit('inferior-started', { pid: p, ttyPath: ttyPath });
                    }
                }
            }
        }
    }
    _handleMainBreakpoint(line: string): void {
        const m = reBreak.exec(line.replace(/^\x1a+/, ''));
        if (m) {
            this._manualBreakOnEntry = false;
            this._cursor.file = m[1] || '';
            this._cursor.line = parseInt(m[2], 10); this._cursor.address = m[3]; this._cursor.changed = true;
        } else { this._cursor.changed = true; }
    }
    _handleOtherBreakInfo(line: string): boolean {
        let m;
        if ((m = reBreak2.exec(line)) || (m = reThreadSwitch.exec(line))) {
            this._cursor.address = m[1]; this._cursor.function = m[2]; this._cursor.file = m[3]; this._cursor.line = -1; this._cursor.changed = true; return true;
        }
        if ((m = reThreadSwitch2.exec(line))) {
            this._cursor.address = m[1]; this._cursor.function = m[2]; this._cursor.file = m[3]; this._cursor.line = -1; this._cursor.changed = true; return true;
        }
        if ((m = reBreak3.exec(line))) { this._cursor.address = m[1]; this._cursor.function = m[2]; this._cursor.file = ''; this._cursor.line = -1; this._cursor.changed = true; return true; }
        if ((m = reCatchThrow.exec(line))) { this._cursor.address = m[2]; this._cursor.function = m[3]; this._cursor.file = m[4]; this._cursor.line = -1; this._cursor.changed = true; return true; }
        if ((m = reCatchThrowNoFile.exec(line))) { this._cursor.address = m[2]; this._cursor.function = m[3]; this._cursor.file = ''; this._cursor.line = -1; this._cursor.changed = true; return true; }
        return false;
    }
    _handlePendingBreakpoint(line: string, lines: string[], idx: number): void {
        const rePF = process.platform === 'win32' ? rePendingFoundWin : rePendingFoundUnix;
        const m = rePF.exec(line); if (!m) return;
        let nbp = ''; for (let j = idx + 1; j < lines.length; j++) { if (!lines[j].startsWith('[')) { nbp = lines[j]; break; } }
        if (nbp && rePendingFound1.test(nbp)) {
            const nm = rePendingFound1.exec(nbp); const ni = parseInt((nm as RegExpExecArray)[1], 10);
            let f, ls;
            if (process.platform === 'win32') { f = m[1] + m[2]; ls = m[3]; } else { f = m[1]; ls = m[2]; }
            const nl = parseInt(ls, 10);
            const bp = this._breakpoints.find(b => this._normalizePath(b.file) === this._normalizePath(f) && b.line === nl);
            if (bp) { bp.number = ni; bp.pending = false; this.emit('breakpoint-resolved', bp); }
        }
    }
    _emitTargetOutput(text: unknown) { const c = String(text || '').replace(/^>+/, '').trim(); if (c) this.emit('target-output', c); }
    _escapePath(p: string): string {
        const t = this._toDebuggerPath(p);
        const escaped = os.platform() === 'win32' ? t.replace(/\\/g, '/') : t;
        // 路径会放进 GDB 的双引号参数里，必须转义引号与换行。
        return String(escaped).replace(/"/g, '\\"').replace(/[\r\n]/g, '');
    }
    _normalizePath(p: string): string {
        if (!p) return p || '';
        if (os.platform() === 'win32') { try { const r = fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p); if (r) return r; } catch (_) { } return path.normalize(p); }
        return p;
    }
    _toDebuggerPath(p: string | null | undefined): string {
        if (!p || typeof p !== 'string') return p || '';
        if (os.platform() !== 'win32') return p;
        const n = path.normalize(p);
        if (!/[^\x00-\x7F]/.test(n)) return n;
        try { const s = this._getShortPath(n); if (s && s !== n) return s; } catch (_) { }
        return n;
    }
    _getShortPath(p: string): string {
        if (this._shortPathCache.has(p)) return this._shortPathCache.get(p) as string;
        let sp = p;
        try {
            const cmd = process.env.ComSpec || 'cmd.exe';
            const r = spawnSync(cmd, ['/c', `for %I in ("${p.replace(/"/g, '""')}") do @echo %~sI`], { encoding: 'utf8', windowsHide: true });
            const o = (r && r.stdout) ? String(r.stdout).trim() : '';
            if (o) sp = o;
        } catch (_) { }
        this._shortPathCache.set(p, sp);
        return sp;
    }
    async _cleanupLinuxTTY() {
        if (this._ttyProcessPid) { try { process.kill(this._ttyProcessPid, 'SIGTERM'); } catch (_) { } }
        if (this._ttyProcess) { try { this._ttyProcess.kill(); } catch (_) { } }
        if (this._ttyShellPid) { try { process.kill(this._ttyShellPid, 'SIGTERM'); } catch (_) { } }
        this._ttyProcess = null; this._ttyProcessPid = 0; this._ttyPath = null; this._ttyShellPid = null;
    }
    async _ensureLinuxTTY() {
        if (this._ttyPath) return { ttyPath: this._ttyPath };
        if (this._linuxTTYOptions.noNewConsole) return null;
        if (this._linuxTTYOptions.inferiorTTY) return { ttyPath: this._linuxTTYOptions.inferiorTTY };
        if (!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY || process.env.MIR_SOCKET)) return null;
        const tmpl = String(this._linuxTTYOptions.consoleTerminalTemplate || 'xterm -T \'$TITLE\' -e').trim() || 'xterm -T \'$TITLE\' -e';
        const token = 80000000 + Math.floor(Math.random() * 100000);
        const sleepCmd = `sleep ${token}`;
        let cmd = tmpl.replace(/\$TITLE/g, "'Program Console'");
        cmd = cmd.includes('$SCRIPT') ? cmd.replace(/\$SCRIPT/g, sleepCmd) : `${cmd} ${sleepCmd}`;
        try {
            this._ttyProcess = spawn('/bin/sh', ['-c', cmd], { detached: true, stdio: 'ignore', env: { ...process.env } });
            this._ttyProcessPid = this._ttyProcess.pid || 0; this._ttyProcess.unref();
        } catch (e: unknown) { return null; }
        for (let i = 0; i < 100; i++) {
            await new Promise(r => setTimeout(r, 200));
            let po = '';
            try { const ps = spawnSync('ps', ['x', '-o', 'tty,pid,command'], { encoding: 'utf8' }); if (ps && ps.status === 0) po = String(ps.stdout || ''); } catch (_) { }
            if (!po) continue;
            for (const pl of po.split(/\r?\n/)) {
                if (!pl || !pl.includes(sleepCmd) || pl.includes('ps x -o tty,pid,command')) continue;
                const m = pl.trim().match(/^(\S+)\s+(\d+)\s+(.+)$/); if (!m) continue;
                const tr = m[1]; const pid = parseInt(m[2], 10);
                if (!Number.isInteger(pid) || pid <= 0) continue;
                if (this._ttyProcessPid > 0 && pid === this._ttyProcessPid) continue;
                if (!tr || tr === '?' || tr === '-') continue;
                this._ttyPath = tr.startsWith('/dev/') ? tr : `/dev/${tr}`;
                this._ttyShellPid = pid;
                return { ttyPath: this._ttyPath };
            }
        }
        try { if (this._ttyProcessPid > 0) process.kill(this._ttyProcessPid, 'SIGTERM'); } catch (_) { }
        this._ttyProcessPid = 0; this._ttyShellPid = null; this._ttyPath = null;
        return null;
    }

    _isGDBInternalNoise(line: string): boolean {
        const s = line.trim();
        if (!s) return true;
        if (s.startsWith('Type "show configuration"')) return true;
        if (s.startsWith('For bug reporting')) return true;
        if (s.startsWith('Find the GDB manual')) return true;
        if (s.startsWith('For help, type')) return true;
        if (s.startsWith('Type "apropos word"')) return true;
        if (/^https?:\/\//.test(s) && s.length < 120 && !/\s/.test(s)) return true;
        if (s.startsWith('Reading symbols from')) return true;
        if (s.startsWith('Starting program:')) return true;
        if (/^Breakpoint\s+\d+\s+at\s+/.test(s) && !s.includes('pending')) return true;
        if (/^Thread\s+\d+\s+hit\s+(Breakpoint|Catchpoint)\s+\d+/.test(s)) return true;
        if (s === 'Continuing.') return true;
        if (s === 'No arguments.' || s === 'No locals.') return true;
        if (/^#\d+\s+/.test(s) && /\s+at\s+/.test(s)) return true;
        if (/^\$\d+\s*=/.test(s)) return true;
        if (/^\[New Thread\s/.test(s)) return true;
        if (/^\[Thread\s.*\sexited\]/.test(s)) return true;
        if (/^\[Thread\s.*\sexited\swith\scode/.test(s)) return true;
        if (/^\[Loading\s/.test(s)) return true;
        if (/^\[Switching to thread\s/.test(s)) return true;
        if (/^\d+\t/.test(line)) return true;
        return false;
    }
}
// 保持 base 的 CommonJS 导出契约：上游 tests/debugger.test.js 直接 require('../src/gdb-debugger') 构造实例。
export = GDBDebugger;
