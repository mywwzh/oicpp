export {};
declare const require: (id: string) => any;
interface BreakpointPoint { file?: string; line: number; number?: number; }
interface BreakpointSession { getBreakpoints(): BreakpointPoint[]; setBreakpoint(file: string, line: number): Promise<unknown>; removeBreakpoint(number: number): Promise<unknown>; }
const fs = require('node:fs');
const path = require('node:path');

function breakpointKey(file: string, line: number): string {
    let normalized = path.resolve(file);
    try { normalized = fs.realpathSync.native(normalized); } catch (_) { }
    if (process.platform === 'win32') normalized = normalized.toLowerCase();
    return `${normalized}:${line}`;
}

function breakpointSnapshot(points: unknown, sourceFile: string): Map<string, { file: string; line: number }> {
    const desired = new Map<string, { file: string; line: number }>();
    for (const point of (Array.isArray(points) ? points : []) as Array<BreakpointPoint | number>) {
        const file = typeof (point as BreakpointPoint)?.file === 'string' ? (point as BreakpointPoint).file : sourceFile;
        const line = typeof point === 'number' ? point : (point as BreakpointPoint)?.line;
        if (typeof file === 'string' && path.isAbsolute(file) && Number.isSafeInteger(line) && line > 0) {
            desired.set(breakpointKey(file, line), { file, line });
        }
    }
    return desired;
}

async function synchronizeBreakpoints(session: BreakpointSession, desired: Map<string, { file: string; line: number }>): Promise<string[]> {
    const active = new Set<string>();
    const failures: string[] = [];
    async function apply(point: { file: string; line: number }, action: () => Promise<unknown>) {
        try {
            await action();
        } catch (error) {
            failures.push(`${path.basename(point.file)}:${point.line} ${(error as Error).message}`);
        }
    }

    for (const point of session.getBreakpoints()) {
        const key = breakpointKey(point.file as string, point.line);
        if (!desired.has(key) || active.has(key)) {
            await apply(point as { file: string; line: number }, () => session.removeBreakpoint(point.number as number));
        } else {
            active.add(key);
        }
    }
    for (const [key, point] of desired) {
        if (!active.has(key)) await apply(point, () => session.setBreakpoint(point.file, point.line));
    }
    return failures;
}

module.exports = { breakpointKey, breakpointSnapshot, synchronizeBreakpoints };
