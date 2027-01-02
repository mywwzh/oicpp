export {};
declare const require: (id: string) => any;
type OpenPtyFn = (cols: number, rows: number) => { master: number; slave: number; pty: string };
type ResizePtyFn = (fd: number, cols: number, rows: number) => void;
const fs = require('node:fs');
const { ReadStream } = require('node:tty');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const write = promisify(fs.write);
const MAX_BUFFERED_INPUT = 1024 * 1024;

// Keep stdin and stdout on a PTY with no shell reading from its slave. This
// also keeps typed input out of the debugger's command stream while paused.
function openDebuggerTerminal(openPty: OpenPtyFn, onOutput: (text: string) => void, onError: (error: unknown) => void, resizePty?: ResizePtyFn) {
    const { master, slave, pty } = openPty(100, 32);
    let reader: import('node:tty').ReadStream;
    try {
        reader = new ReadStream(master);
    } catch (error) {
        fs.closeSync(master);
        fs.closeSync(slave);
        throw error;
    }
    let closed = false;
    let writes = Promise.resolve();
    let buffered = 0;
    reader.setEncoding('utf8');
    reader.on('data', onOutput);
    reader.on('error', error => { if (!closed) onError(error); });

    return {
        path: pty,
        resize(cols: number, rows: number) {
            if (!closed && resizePty && Number.isInteger(cols) && cols >= 20 && cols <= 1024
                && Number.isInteger(rows) && rows >= 6 && rows <= 1024) resizePty(master, cols, rows);
        },
        write(input: string): Promise<boolean> {
            if (closed) return Promise.resolve(false);
            const buffer = Buffer.from(String(input), 'utf8');
            if (buffered + buffer.length > MAX_BUFFERED_INPUT) {
                return Promise.reject(new Error('调试终端还有过多待发送输入，请继续运行后重试。'));
            }
            buffered += buffer.length;
            const task = writes.then(async () => {
                let offset = 0;
                while (offset < buffer.length && !closed) {
                    try {
                        const { bytesWritten } = await write(master, buffer, offset, Math.min(4096, buffer.length - offset), null);
                        offset += bytesWritten;
                        if (!bytesWritten) await delay(10);
                    } catch (error) {
                        if (closed) return false;
                        if (!['EAGAIN', 'EINTR'].includes((error as NodeJS.ErrnoException).code as string)) throw error;
                        await delay(10);
                    }
                }
                return offset === buffer.length && !closed;
            }).finally(() => { buffered -= buffer.length; });
            writes = task.catch(() => {}) as Promise<void>;
            return task as Promise<boolean>;
        },
        close() {
            if (closed) return;
            closed = true;
            // Let any libuv write release the descriptor before closing it.
            writes.finally(() => {
                reader.destroy();
                fs.close(slave, () => {});
            }).catch(() => {});
        }
    };
}
module.exports = { openDebuggerTerminal };
