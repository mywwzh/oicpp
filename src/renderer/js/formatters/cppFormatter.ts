(function () {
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

    function normalizeClangFormatStyle(raw: { [key: string]: unknown }) {
        const defaults = getDefaultClangFormatStyle();
        const normalized = { ...defaults };
        if (!raw || typeof raw !== 'object') {
            return normalized;
        }

        const toInt = (value: unknown, fallback: number): number => {
            const parsed = parseInt(value as string, 10);
            return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
        };
        const toBool = (value: unknown, fallback: boolean): boolean => {
            if (typeof value === 'boolean') return value;
            if (typeof value === 'string') {
                const lowered = value.trim().toLowerCase();
                if (['true', 'yes', 'on'].includes(lowered)) return true;
                if (['false', 'no', 'off'].includes(lowered)) return false;
            }
            return fallback;
        };
        const toEnum = (value: unknown, allowed: string[], fallback: string): string => {
            const rawValue = String(value || '').trim();
            if (!rawValue) return fallback;
            const matched = allowed.find((item) => item.toLowerCase() === rawValue.toLowerCase());
            return matched || fallback;
        };

        normalized.BasedOnStyle = toEnum(raw.BasedOnStyle, ['LLVM', 'Google', 'Mozilla', 'Chromium', 'Microsoft', 'WebKit'], defaults.BasedOnStyle);
        normalized.IndentWidth = toInt(raw.IndentWidth, defaults.IndentWidth);
        normalized.TabWidth = toInt(raw.TabWidth, normalized.IndentWidth);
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

    function formatCpp(code: string | null | undefined, options: { clangFormatStyle?: unknown; clangFormat?: unknown; tabSize?: number } = {}) {
        if (!code || typeof code !== 'string') return code || '';

        const clangFormatStyle = normalizeClangFormatStyle((options.clangFormatStyle || options.clangFormat || {}) as { [key: string]: unknown });
        const indentWidth = Number.isFinite(clangFormatStyle.IndentWidth) && clangFormatStyle.IndentWidth > 0
            ? clangFormatStyle.IndentWidth
            : (Number.isFinite(options.tabSize as number) && (options.tabSize as number) > 0 ? options.tabSize as number : 4);
        const insertSpaces = clangFormatStyle.UseTab === 'Never';
        const breakBeforeBraces = String(clangFormatStyle.BreakBeforeBraces || 'Attach');
        const indentCaseLabels = clangFormatStyle.IndentCaseLabels !== false;

        const EOL = '\n';
        const src = code.replace(/\r\n?|\u2028|\u2029/g, '\n');

        const rawLines = src.split('\n');

        let inBlockComment = false;
        let indentLevel = 0;
        let blankCount = 0;
        let inPreprocessorContinuation = false;
        // 跨行原始字符串：遇到 R"(" 未在同一行闭合时记录结束符，后续行原样保留。
        let rawStringTerminator: string | null = null;

        const mkIndent = (level: number) => insertSpaces ? ' '.repeat(level * indentWidth) : '\t'.repeat(level);

        const out = [] as unknown[];

        function processLine(line: string, nextLine: string) {
            const trimmedLeft = line.replace(/^[\t ]+/, '');
            if (trimmedLeft.startsWith('#')) {
                const keep = line.replace(/[ \t]+$/g, '');
                return { segments: [keep], open: 0, close: 0, noIndent: true };
            }

            let open = 0, close = 0;
            let i = 0, s = line;
            let out = '';
            let segments = [] as string[];

            let templateDepth = 0;
            let inlineBraceDepth = 0;
            let parenDepth = 0; // 括号深度，用于判定是否允许在分号处换行

            const isSpace = (ch: string) => ch === ' ' || ch === '\t';

            // 字符串/字符/注释等字面量原样保留：扫描时用占位符代替，行尾统一还原，
            // 避免后续的正则规范化改到字面量内部（见 issue #385）
            const literals = [] as string[];
            const pushLiteral = (text: string) => {
                literals.push(text);
                out += '\u0001' + String(literals.length - 1) + '\u0002';
            };
            const restoreLiterals = (text: string): string => text.replace(/\u0001(\d+)\u0002/g, (m: string, n: string) => literals[Number(n)]);

            let pendingSpace = false; // 记录遇到的空白，按需输出
            const addPendingSpace = () => {
                if (!pendingSpace) return;
                pendingSpace = false;
                if (!out || /\s$/.test(out)) return;
                const prevCh = out.slice(-1);
                if (prevCh === '(' || prevCh === '[' || prevCh === '{') return;
                out += ' ';
            };
            const emitPendingSpaceIfNeeded = (nextCharCategory: string) => {
                if (!pendingSpace) return;
                const prev = out.replace(/\s+$/g, '').slice(-1);
                const noSpaceBefore = new Set([')', ']', '}', ',', ';', ':']);
                const noSpaceAfterPrev = new Set(['(', '[', '{']);
                if (prev && !noSpaceAfterPrev.has(prev) && nextCharCategory !== 'rb') {
                    if (!/\s$/.test(out)) out += ' ';
                }
                pendingSpace = false;
            };

            while (i < s.length) {
                const ch = s[i];
                const next = i + 1 < s.length ? s[i + 1] : '';
                const three = i + 2 < s.length ? s.substring(i, i + 3) : '';

                if (inBlockComment) {
                    const end = s.indexOf('*/', i);
                    if (end === -1) {
                        pushLiteral(s.substring(i));
                        i = s.length;
                    } else {
                        pushLiteral(s.substring(i, end + 2));
                        i = end + 2;
                        inBlockComment = false;
                    }
                    continue;
                }
                if (ch === '/' && next === '*') {
                    addPendingSpace();
                    const end = s.indexOf('*/', i + 2);
                    if (end === -1) {
                        pushLiteral(s.substring(i));
                        inBlockComment = true;
                        i = s.length;
                    } else {
                        pushLiteral(s.substring(i, end + 2));
                        i = end + 2;
                    }
                    continue;
                }
                if (ch === '/' && next === '/') {
                    addPendingSpace();
                    pushLiteral(s.substring(i));
                    i = s.length;
                    break;
                }

                if (ch === '\'') {
                    addPendingSpace();
                    let end = i + 1;
                    while (end < s.length) {
                        if (s[end] === '\\') { end += 2; continue; }
                        if (s[end] === '\'') { end++; break; }
                        end++;
                    }
                    end = Math.min(end, s.length);
                    pushLiteral(s.substring(i, end));
                    i = end;
                    continue;
                }
                if (ch === '"') {
                    const prev = s[i - 1] || '';
                    if (prev === 'R' && s[i + 1] === '(') {
                        // 原始字符串 R"delim( ... )delim" —— 内容必须完全保持原样
                        let prefixStart = i - 1;
                        if (prefixStart >= 1 && 'uUL'.includes(s[prefixStart - 1])) {
                            prefixStart--;
                            if (s[prefixStart - 1] === '8') prefixStart--;
                        }
                        const prefix = s.substring(prefixStart, i);
                        if (out.endsWith(prefix)) out = out.slice(0, out.length - prefix.length);
                        // 当前分支已经确认前缀是 R"(，空定界符从括号前开始。
                        const delimEnd = i + 1;
                        const delimiter = s.substring(i + 1, delimEnd);
                        const terminator = ')' + delimiter + '"';
                        const closeIdx = s.indexOf(terminator, delimEnd + 1);
                        if (closeIdx === -1) {
                            rawStringTerminator = terminator;
                        }
                        const stop = closeIdx === -1 ? s.length : closeIdx + terminator.length;
                        pushLiteral(prefix + s.substring(i, stop));
                        i = stop;
                        continue;
                    }
                    addPendingSpace();
                    let end = i + 1;
                    while (end < s.length) {
                        if (s[end] === '\\') { end += 2; continue; }
                        if (s[end] === '"') { end++; break; }
                        end++;
                    }
                    end = Math.min(end, s.length);
                    pushLiteral(s.substring(i, end));
                    i = end;
                    continue;
                }

                if (ch === '{') open++;
                if (ch === '}') close++;

                if (isSpace(ch)) { pendingSpace = true; i++; continue; }

                const two = ch + next;
                const spacedThree = ['>>=', '<<='];
                if (spacedThree.includes(three)) {
                    emitPendingSpaceIfNeeded('op');
                    out = out.replace(/[ ]+$/g, '');
                    if (out && out[out.length - 1] !== ' ') out += ' ';
                    out += three + ' ';
                    i += 3; continue;
                }
                if (two === '++' || two === '--') {
                    emitPendingSpaceIfNeeded('op');
                    const prevNonSpace = out.replace(/\s+$/g, '').slice(-1);
                    const shouldStripSpace = /[A-Za-z0-9_\)\]\}]/.test(prevNonSpace || ''); // i++、x)++ 等去掉前空格
                    if (shouldStripSpace) {
                        out = out.replace(/[ ]+$/g, '');
                    }
                    out += two;
                    i += 2; continue;
                }
                if (two === '->' || two === '::') {
                    out = out.replace(/[ ]+$/g, '');
                    out += two;
                    i += 2; continue;
                }
                if (two === '>>' && templateDepth > 0) {
                    out = out.replace(/[ ]+$/g, '');
                    out += '>>';
                    templateDepth = Math.max(0, templateDepth - 2);
                    i += 2; continue;
                }
                const spacedTwo = ['==', '!=', '<=', '>=', '&&', '||', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>'];
                if (spacedTwo.includes(two)) {
                    emitPendingSpaceIfNeeded('op');
                    out = out.replace(/[ ]+$/g, '');
                    if (out && out[out.length - 1] !== ' ') out += ' ';
                    out += two + ' ';
                    i += 2; continue;
                }

                if (ch === ',') {
                    pendingSpace = false;
                    out = out.replace(/[ ]+$/g, '');
                    out += ',';
                    const after = s.substring(i + 1).trimStart();
                    if (after && !after.startsWith(')') && !after.startsWith(';')) out += ' ';
                    i++; continue;
                }

                if (ch === ';') {
                    pendingSpace = false;
                    out = out.replace(/[ ]+$/g, '');
                    out += ';';
                    const afterRaw = s.substring(i + 1);
                    const after = afterRaw.trimStart();
                    if (parenDepth === 0 && after.length > 0) {
                        segments.push(out);
                        out = '';
                        i++;
                        while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
                        continue;
                    } else {
                        if (after && !after.startsWith(')') && !after.startsWith('}') && !after.startsWith(';')) {
                            out += ' ';
                        }
                        i++; continue;
                    }
                }

                if (ch === '?') {
                    emitPendingSpaceIfNeeded('op');
                    out = out.replace(/[ ]+$/g, '');
                    if (out && out[out.length - 1] !== ' ') out += ' ';
                    out += '? ';
                    i++; continue;
                }
                if (ch === ':') {
                    emitPendingSpaceIfNeeded('op');
                    out = out.replace(/[ ]+$/g, '');
                    if (out && out[out.length - 1] !== ' ') out += ' ';
                    out += ': ';
                    i++; continue;
                }

                if ((ch === '-' || ch === '+') && /[0-9]/.test(next) && !pendingSpace &&
                    /(?:^|[^\w.])(?:(?:\d+(?:\.\d*)?|\.\d+)[eE]|0[xX](?:[\da-fA-F]+(?:\.[\da-fA-F]*)?|\.[\da-fA-F]+)[pP])$/.test(out)) {
                    pendingSpace = false;
                    out = out.replace(/[ ]+$/g, '');
                    out += ch;
                    i++;
                    continue;
                }

                if ('=+-*/%<>&|^'.includes(ch)) {
                    const prev = out.replace(/\s+$/g, '').slice(-1);
                    const afterPrefixKeyword = /\b(?:return|co_return|throw|case)$/.test(out.trimEnd());
                    const afterPostfixOperator = /(?:[\w)\]}]|\u0002)(?:\+\+|--)$/.test(out.trimEnd());
                    const unary = (ch === '*' || ch === '&' || ch === '+' || ch === '-') && !afterPostfixOperator && (!prev || '([,{;=+-*/%&|^!~?:<>'.includes(prev) || afterPrefixKeyword);
                    const isTemplateStart = () => {
                        if (ch !== '<') return false;
                        const prevNonSpace = out.replace(/\s+$/g, '').slice(-1);
                        const prevLooksLikeName = /[A-Za-z0-9_>]/.test(prevNonSpace || '');
                        if (!prevLooksLikeName) return false;
                        let depth = 1;
                        let k = i + 1;
                        let content = '';
                        while (k < s.length) {
                            const c = s[k];
                            if (c === '<') { depth++; content += c; }
                            else if (c === '>') { depth--; if (depth === 0) break; content += c; }
                            else if (c === '"' || c === '\'') break; // 字符串/字符开始则放弃
                            else if (/[^\sA-Za-z0-9_,:<>&*]/.test(c)) { // 出现不被允许的字符
                                return false;
                            } else {
                                content += c;
                            }
                            k++;
                        }
                        if (!(k < s.length && depth === 0)) return false;
                        // 比较表达式（如 a < b && c > d）不能当成模板
                        if (/&&|\|\||[;{}(=+\-\/%^|!?~]/.test(content)) return false;
                        return true;
                    };
                    if (isTemplateStart()) {
                        emitPendingSpaceIfNeeded('op');
                        out = out.replace(/[ ]+$/g, '');
                        out += '<';
                        templateDepth++;
                        i++;
                        continue;
                    }
                    if (ch === '>' && templateDepth > 0) {
                        emitPendingSpaceIfNeeded('op');
                        out = out.replace(/[ ]+$/g, '');
                        out += '>';
                        templateDepth = Math.max(0, templateDepth - 1);
                        i++; continue;
                    }
                    if (unary) {
                        emitPendingSpaceIfNeeded('op');
                        // 保留二元运算符后的空格，不把 - -、+ +、/ * 等合并为其他记号。
                        if ((afterPrefixKeyword || (ch === '*' && prev === '/')) && !out.endsWith(' ')) out += ' ';
                        out += ch;
                        i++;
                        let operandStart = i;
                        while (operandStart < s.length && isSpace(s[operandStart])) operandStart++;
                        if (!'+-&*/'.includes(s[operandStart] || ' ')) i = operandStart;
                        continue;
                    }
                    emitPendingSpaceIfNeeded('op');
                    out = out.replace(/[ ]+$/g, '');
                    if (out && out[out.length - 1] !== ' ') out += ' ';
                    out += ch + ' ';
                    i++; continue;
                }

                if (ch === '(') {
                    const prevNonSpace = out.replace(/\s+$/g, '').slice(-1);
                    const keepTrailingSpace = prevNonSpace && /[=+\-*/%<>&|^!?~,:]/.test(prevNonSpace);
                    if (!keepTrailingSpace) {
                        out = out.replace(/[ ]+$/g, '');
                    }
                    out += '(';
                    parenDepth++;
                    i++;
                    while (i < s.length && isSpace(s[i])) i++;
                    continue;
                }
                if (ch === ')') {
                    pendingSpace = false;
                    out = out.replace(/[ ]+$/g, '');
                    out += ')';
                    parenDepth = Math.max(0, parenDepth - 1);
                    i++;
                    continue;
                }
                if (ch === '{') {
                    emitPendingSpaceIfNeeded('op');
                    const prevNonSpace = out.replace(/\s+$/g, '').slice(-1);
                    const trimmedOut = out.replace(/\s+$/g, '');
                    const blockKeywordRegex = /\b(if|for|while|switch|else|do|try|catch|class|struct|namespace|union|enum|case|default)\b[^{}]*$/;
                    const endsWithControl = /[\)\]]$/.test(trimmedOut);
                    const isInitializerBrace = parenDepth > 0 || (!endsWithControl && !blockKeywordRegex.test(trimmedOut));
                    const shouldBreakBeforeBrace = breakBeforeBraces === 'Allman' || breakBeforeBraces === 'GNU';
                    let shouldAddSpace = prevNonSpace && !/[\s{[(]/.test(prevNonSpace);
                    if (isInitializerBrace) {
                        const lastWordMatch = trimmedOut.match(/([A-Za-z_][A-Za-z0-9_]*)$/);
                        const lastWord = lastWordMatch ? lastWordMatch[1] : '';
                        const keywordsNeedingSpace = new Set(['return', 'co_return', 'throw', 'new']);
                        const prevRequiresSpace = prevNonSpace && /[=,:]/.test(prevNonSpace);
                        shouldAddSpace = keywordsNeedingSpace.has(lastWord) || prevRequiresSpace;
                    }
                    if (shouldAddSpace) {
                        out = out.replace(/[ ]+$/g, '');
                        out += ' ';
                    } else {
                        out = out.replace(/[ ]+$/g, '');
                    }
                    if (shouldBreakBeforeBrace && !isInitializerBrace && out.trim()) {
                        segments.push(out.replace(/[ ]+$/g, ''));
                        out = '';
                    }
                    out += ch;
                    if (isInitializerBrace) {
                        inlineBraceDepth++;
                        i++;
                        continue;
                    }
                    const afterBrace = s.substring(i + 1).trim();
                    if (afterBrace && !afterBrace.startsWith('}')) {
                        segments.push(out);
                        out = '';
                        i++;
                        while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
                        continue;
                    }
                    i++; continue;
                }

                if (ch === '}') {
                    if (inlineBraceDepth > 0) {
                        inlineBraceDepth--;
                        emitPendingSpaceIfNeeded('op');
                        out = out.replace(/[ ]+$/g, '');
                        out += ch;
                        i++;
                        continue;
                    }
                    if (out.trim()) {
                        segments.push(out);
                        out = '';
                    }
                    emitPendingSpaceIfNeeded('op');
                    out += ch;
                    let j = i + 1;
                    while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++;
                    if (s[j] === ';') {
                        out += ';';
                        j++;
                        while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++;
                        if (j < s.length) {
                            segments.push(out);
                            out = '';
                            i = j;
                            continue;
                        } else {
                            i = j;
                            continue; // 行结束
                        }
                    }
                    const afterBrace = s.substring(i + 1).trim();
                    if (afterBrace) {
                        const varDeclPattern = /^[A-Za-z_\*\&\:\<\>\[\]\,\s0-9]+;\s*$/;
                        if (varDeclPattern.test(afterBrace) && !/\{/.test(afterBrace) && !/\}/.test(afterBrace) && !/\s/.test(afterBrace.replace(/;\s*$/, ''))) {
                            out += ' ' + afterBrace.replace(/\s+$/, '');
                            segments.push(out);
                            out = '';
                            i = s.length; // 跳到行尾
                            continue;
                        }
                        segments.push(out);
                        out = '';
                        i++;
                        while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
                        continue;
                    }
                    i++;
                    continue;
                }

                if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(ch)) {
                    emitPendingSpaceIfNeeded('id');
                    out += ch; i++; continue;
                }

                emitPendingSpaceIfNeeded('op');
                out += ch; i++;
            }

            // 对每个输出片段做统一规范化（片段可能已在扫描阶段被切开）
            const normalize = (text: string): string => {
                let t = text;
                t = t.replace(/\b(if|for|while|switch|catch)\s*\(/g, '$1 (');
                // 不能用 [^:]+?，否则 case Color::Red: 会被拆成 case Color: :Red :
                t = t.replace(/\bcase\s+(.+?)\s*(?<!:):(?!:)\s*/g, 'case $1: ');
                t = t.replace(/\bdefault\s*:\s*/g, 'default: ');
                const kw = new Set(['if', 'for', 'while', 'switch', 'catch']);
                t = t.replace(/\b([A-Za-z_][A-Za-z0-9_]*)\s+\(/g, (m: string, name: string) => {
                    return kw.has(name) ? `${name} (` : `${name}(`;
                });
                t = t.replace(/([\]\>])\s+\(/g, '$1(');
                t = t.replace(/[ \t]+$/g, '');
                t = t.replace(/}\n\s*;/g, '};');
                // 保留占位符：缩进统计必须基于占位文本，否则字面量里的 {} 会污染缩进。
                return t;
            };

            if (out.length > 0) segments.push(out);

            // 规范化后若片段内部被拆成多行（如 case 标签与语句），展开为独立片段
            const expanded = [] as string[];
            segments.forEach((seg) => {
                normalize(seg).split('\n').forEach((part: string) => {
                    if (part.length > 0) expanded.push(part);
                });
            });

            return { segments: expanded, open, close, noIndent: false, restore: restoreLiterals };
        }

        for (let idx = 0; idx < rawLines.length; idx++) {
            let line = rawLines[idx];
            line = line.replace(/[ \t]+$/g, '');

            // 跨行原始字符串内部的行必须原样保留（任何 trim/缩进都会改变字符串内容）。
            if (rawStringTerminator) {
                out.push(line);
                blankCount = 0;
                if (line.includes(rawStringTerminator)) {
                    rawStringTerminator = null;
                }
                continue;
            }

            const trimmedLeft = line.replace(/^[\t ]+/, '');
            if (inPreprocessorContinuation || trimmedLeft.startsWith('#')) {
                out.push(line);
                inPreprocessorContinuation = /\\$/.test(line);
                blankCount = 0;
                continue;
            }

            if (line.trim() === '') {
                if (blankCount < 1) out.push('');
                blankCount++;
                continue;
            }
            blankCount = 0;

            const res = processLine(line, rawLines[idx + 1] || '');

            if (!res.noIndent && res.segments && res.segments.length > 0) {
                const lastSeg = res.segments[res.segments.length - 1];
                if (lastSeg && lastSeg.trim() === '}' && rawLines[idx + 1]) {
                    const nextRaw = rawLines[idx + 1].trim();
                    const nextBody = nextRaw.replace(/;\s*$/, '');
                    if (/^[A-Za-z_\*\&\<\[]/.test(nextRaw) && /;\s*$/.test(nextRaw) && !/=/.test(nextRaw) && !/\s/.test(nextBody)) {
                        res.segments[res.segments.length - 1] = lastSeg + ' ' + nextRaw;
                        idx++;
                        blankCount = 0;
                    }
                }
            }

            if (res.noIndent) {
                res.segments.forEach((seg, sidx) => {
                    out.push(seg);
                });
            } else {
                let tempLevel = indentLevel;
                res.segments.forEach((seg, idxInLine) => {
                    let text = seg.trimStart();
                    const startsClose = text.startsWith('}');
                    const isCaseLine = /^case\s+[^:]+:\s*$/.test(text) || /^default:\s*$/.test(text);
                    let segLevel = Math.max(0, tempLevel - (startsClose ? 1 : 0));
                    if (isCaseLine) {
                        if (!indentCaseLabels && segLevel > 0) segLevel -= 1;
                        text = text.trimEnd();
                    }
                    out.push(mkIndent(segLevel) + (typeof res.restore === 'function' ? res.restore(text) : text));

                    const opens = (seg.match(/\{/g) || []).length;
                    const closes = (seg.match(/\}/g) || []).length;
                    tempLevel = Math.max(0, tempLevel + opens - closes);
                    if (isCaseLine) {
                        const nextSeg = res.segments[idxInLine + 1];
                        if (nextSeg && !/^\s*(case\s+|default:|})/.test(nextSeg)) {
                            tempLevel = tempLevel + 1; // 暂时加一层
                        }
                    }
                });
                indentLevel = tempLevel;
            }

        }

        return out.join(EOL);
    }

    if (!window.cppFormatter) {
        window.cppFormatter = { format: formatCpp };
    }
})();
