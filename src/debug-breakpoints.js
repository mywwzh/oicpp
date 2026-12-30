const fs = require('node:fs');
const path = require('node:path');

function breakpointKey(file, line) {
    let normalized = path.resolve(file);
    try { normalized = fs.realpathSync.native(normalized); } catch (_) { }
    if (process.platform === 'win32') normalized = normalized.toLowerCase();
    return `${normalized}:${line}`;
}

function breakpointSnapshot(points, sourceFile) {
    const desired = new Map();
    for (const point of Array.isArray(points) ? points : []) {
        const file = typeof point?.file === 'string' ? point.file : sourceFile;
        const line = typeof point === 'number' ? point : point?.line;
        if (typeof file === 'string' && path.isAbsolute(file) && Number.isSafeInteger(line) && line > 0) {
            desired.set(breakpointKey(file, line), { file, line });
        }
    }
    return desired;
}

async function synchronizeBreakpoints(session, desired) {
    const active = new Set();
    const failures = [];
    async function apply(point, action) {
        try {
            await action();
        } catch (error) {
            failures.push(`${path.basename(point.file)}:${point.line} ${error.message}`);
        }
    }

    for (const point of session.getBreakpoints()) {
        const key = breakpointKey(point.file, point.line);
        if (!desired.has(key) || active.has(key)) {
            await apply(point, () => session.removeBreakpoint(point.number));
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
