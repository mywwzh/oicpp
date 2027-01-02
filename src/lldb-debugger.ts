export {};
declare const require: (id: string) => any;
type LLDBOptions = { inferiorTTY?: string; debuggerPath?: string; env?: Record<string, string>; cwd?: string; [key: string]: unknown };
type LLDBReply = { id?: number; error?: string; result?: any; event?: string; body?: any };
type BreakpointPoint = { number: number; file: string; line: number; [key: string]: unknown };

const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { StringDecoder } = require('node:string_decoder');

const REQUEST_TIMEOUT = 10_000;
const BOOTSTRAP = 'script import base64, os; exec(compile(base64.b64decode(os.environ.pop("OICPP_LLDB_BRIDGE")), "oicpp-lldb-bridge", "exec"), {"__name__": "__main__"})';

class LLDBDebugger extends EventEmitter {
    isRunning: boolean = false;
    programExited: boolean = false;
    _inferiorRunning: boolean = false;
    started: boolean = false;
    pending: Map<number, (error: Error | null, result?: any) => void> = new Map();
    breakpoints: Map<number, BreakpointPoint> = new Map();
    watches: Set<string> = new Set();
    variables: any = { local: {}, global: {}, watches: {} };
    stack: any[] = [];
    sequence: number = 0;
    pauseRevision: number = 0;
    diagnostic: string = '';
    closing: boolean = false;
    ready: boolean = false;
    process: any = null;
    constructor() {
        super();
        this.isRunning = false;
        this.programExited = false;
        this._inferiorRunning = false;
        this.started = false;
        this.pending = new Map();
        this.breakpoints = new Map();
        this.watches = new Set();
        this.variables = { local: {}, global: {}, watches: {} };
        this.stack = [];
        this.sequence = 0;
        this.pauseRevision = 0;
        this.diagnostic = '';
    }

    async start(executable: string, sourceFile: string, options: LLDBOptions = {}) {
        if (!options.inferiorTTY) throw new Error('LLDB 需要独立的调试终端。');
        this.closing = false;
        this.ready = false;
        this.started = false;
        this.programExited = false;
        const bridge = fs.readFileSync(path.join(__dirname, 'lldb-bridge.py')).toString('base64');
        const child = spawn(options.debuggerPath || 'lldb',
            ['--no-lldbinit', '--batch', '-o', BOOTSTRAP],
            { env: { ...process.env, ...options.env, OICPP_LLDB_BRIDGE: bridge },
                stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });
        this.process = child;
        // The bridge reads/writes its own descriptors. LLDB CLI diagnostics do
        // not become either protocol messages or output from the user's program.
        const decoder = new StringDecoder('utf8');
        child.stderr.on('data', (chunk: Buffer | string) => { this.diagnostic = (this.diagnostic + decoder.write(chunk)).slice(-3000); });
        child.stdout.resume();
        const input = child.stdio[3];
        const output = child.stdio[4];
        const lines = readline.createInterface({ input: output, crlfDelay: Infinity });
        const startup = new AbortController();
        const ready = once(this, 'ready', { signal: startup.signal });
        const failed = (error?: unknown) => {
            const message = this.diagnostic.trim();
            this.fail((error as Error) || new Error(message || 'LLDB 已退出。'));
        };
        lines.on('line', (line: string) => this.receive(line));
        child.once('error', failed);
        child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
            failed();
            this.emit('exited', { code, signal });
        });
        input.on('error', failed);
        output.on('error', failed);
        const timer = setTimeout(() => startup.abort(), REQUEST_TIMEOUT);
        try {
            await ready;
            await this.request('load', { executable, cwd: options.cwd || path.dirname(executable), tty: options.inferiorTTY });
            this.isRunning = true;
            this.emit('started', { executable, sourceFile });
        } catch (error) {
            await this.stop();
            if ((error as Error).name === 'AbortError') throw new Error('LLDB 调试接口启动超时，请检查所选 LLDB 的 Python 支持。');
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    fail(error: Error) {
        const wasReady = this.ready;
        this.ready = false;
        this.isRunning = false;
        this._inferiorRunning = false;
        this.programExited = true;
        for (const complete of this.pending.values()) complete(error);
        if (!this.closing && (wasReady || this.listenerCount('error'))) {
            this.closing = true;
            this.emit('error', error);
        }
    }

    request(method: string, args: Record<string, unknown> = {}): Promise<any> {
        if (!this.ready) return Promise.reject(new Error('LLDB 调试接口不可用。'));
        const id = ++this.sequence;
        return new Promise((resolve, reject) => {
            const complete = (error: Error | null, result?: any) => {
                if (!this.pending.delete(id)) return;
                clearTimeout(timer);
                if (error) reject(error);
                else resolve(result);
            };
            const timer = setTimeout(() => complete(new Error(`LLDB 操作超时：${method}`)), REQUEST_TIMEOUT);
            this.pending.set(id, complete);
            this.process.stdio[3].write(JSON.stringify({ id, method, args }) + '\n',
                (error: Error | null) => { if (error) complete(error); });
        });
    }

    receive(line: string) {
        let reply: LLDBReply;
        try {
            reply = JSON.parse(line);
        } catch (_) {
            this.fail(new Error('LLDB 返回了无效的调试消息。'));
            this.process?.kill();
            return;
        }
        if (reply.id !== undefined) {
            this.pending.get(reply.id)?.(reply.error ? new Error(reply.error) : null, reply.result);
        } else if (reply.event === 'ready') {
            this.ready = true;
            this.emit('ready');
        } else if (reply.event === 'stopped' || reply.event === 'program-exited') {
            this._inferiorRunning = false;
            this.programExited = reply.event === 'program-exited';
            this.pauseRevision++;
            this.emit(reply.event, reply.body);
        }
    }

    async resume(method: string) {
        if (this.programExited || this._inferiorRunning) throw new Error('The program is not stopped.');
        this.pauseRevision++;
        this._inferiorRunning = true;
        this.emit('running');
        try {
            await this.request(method);
        } catch (error) {
            this._inferiorRunning = false;
            if (this.isRunning && !this.programExited) this.emit('stopped', { reason: 'command-failed' });
            throw error;
        }
    }

    async run() {
        if (this.started) return this.continue();
        this.started = true;
        try {
            await this.resume('run');
        } catch (error) {
            this.started = false;
            throw error;
        }
    }

    continue() { return this.resume('continue'); }
    stepOver() { return this.resume('next'); }
    stepInto() { return this.resume('step'); }
    stepOut() { return this.resume('finish'); }
    interrupt() { return this.request('interrupt'); }

    async setBreakpoint(file: string, line: number): Promise<BreakpointPoint> {
        const normalized = path.resolve(file);
        if (!Number.isSafeInteger(line) || line < 1) throw new Error('无效的断点行号');
        const existing = this.getBreakpoints().find(point => point.file === normalized && point.line === line);
        if (existing) return existing;
        const reply = await this.request('addBreakpoint', { file: normalized, line });
        const point = { ...(reply as object), file: normalized, line } as BreakpointPoint;
        this.breakpoints.set(point.number, point);
        this.emit('breakpoint-set', point);
        return point;
    }

    async removeBreakpoint(number: number) {
        await this.request('removeBreakpoint', { number });
        this.breakpoints.delete(number);
        this.emit('breakpoint-removed', { number });
    }

    getBreakpoints(): BreakpointPoint[] { return Array.from(this.breakpoints.values(), point => ({ ...point })); }

    async addWatchVariable(expression: string) {
        this.watches.add(expression);
        await this.updateVariables();
    }

    async removeWatchVariable(expression: string) {
        this.watches.delete(expression);
        delete this.variables.watches[expression];
        await this.updateVariables();
    }

    async updateVariables() {
        if (!this.isPaused()) return;
        const revision = this.pauseRevision;
        const variables = await this.request('variables', { watches: [...this.watches] });
        if (revision !== this.pauseRevision) return;
        this.variables = variables;
        this.emit('variables-updated', this.variables);
    }

    async updateCallStack() {
        if (!this.isPaused()) return;
        const revision = this.pauseRevision;
        const stack = await this.request('stack');
        if (revision !== this.pauseRevision) return;
        this.stack = stack;
        this.emit('callstack-updated', this.stack);
    }

    getVariables() { return this.variables; }
    getCallStack() { return this.stack; }
    isPaused() { return this.isRunning && this.started && !this._inferiorRunning && !this.programExited; }

    async expandVariable(name: string, options: { scope?: string; path?: unknown[] } = {}) {
        if (!this.isPaused()) throw new Error('程序暂停后才能展开变量。');
        const scope = options.scope || 'local';
        const indices = (options.path || []).map(Number);
        const revision = this.pauseRevision;
        const data = await this.request('expand', { name, scope, path: indices });
        if (revision !== this.pauseRevision) throw new Error('调试位置已改变，请在暂停后重试。');
        return { name, scope, path: options.path, data };
    }

    async collapseVariable() { return {}; }

    async stop() {
        const child = this.process;
        if (!child) return;
        this.closing = true;
        try {
            const controller = new AbortController();
            try {
                await Promise.race([
                    this.request('quit'),
                    delay(1000, undefined, { signal: controller.signal })
                ]);
            } finally {
                controller.abort();
            }
        } catch (_) { }
        child.stdio[3].end();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1000);
        try {
            if (child.exitCode === null && !child.signalCode) await once(child, 'exit', { signal: controller.signal });
        } catch (_) {
            child.kill();
        } finally {
            clearTimeout(timer);
        }
        this.fail(new Error('调试已停止。'));
        this.process = null;
    }
}
module.exports = LLDBDebugger;
