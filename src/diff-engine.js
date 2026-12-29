// Pure zero-dependency diff engine tuned for Chinese + English fiction prose.

const ANALYSIS_TAG_PATTERNS = [
    /<prex\b[^>]*>[\s\S]*?<\/prex>/gi,
    /<pre\b[^>]*>[\s\S]*?<\/pre>/gi,
    /<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi,
    /<thought\b[^>]*>[\s\S]*?<\/thought>/gi,
    /<UpdateVariable\b[^>]*>[\s\S]*?<\/UpdateVariable>/gi,
    /<JSONPatch\b[^>]*>[\s\S]*?<\/JSONPatch>/gi,
    /<status_block\b[^>]*>[\s\S]*?<\/status_block>/gi,
];

/**
 * Separates story prose from analysis/thinking/variable wrapper tags.
 * Also handles unclosed leading <pre>...</pre> or malformed <pre>...<pre> pairs
 * that models sometimes emit.
 */
export function extractProse(rawText, { stripAnalysis = true, fallbackToRaw = true } = {}) {
    const raw = String(rawText ?? '');
    if (!stripAnalysis) {
        return { prose: raw.trim(), extractedNotes: '', hadAnalysis: false };
    }

    let working = raw;
    const notes = [];

    // Strip properly closed analysis/thinking/variable tags first so <pre>...<pre>...</pre>
    // does not leave orphaned closing tags in prose.
    for (const pattern of ANALYSIS_TAG_PATTERNS) {
        working = working.replace(pattern, match => {
            const inner = match.replace(/^<[^>]+>|<\/[^>]+>$/g, '').trim();
            if (inner) notes.push(inner);
            return '';
        });
    }

    // Handle the legacy <pre>...<pre> double opening tag quirk if still present
    let malformedPre;
    while ((malformedPre = working.match(/<pre\b[^>]*>([\s\S]*?)<pre\b[^>]*>/i)) !== null && !/<\/pre>/i.test(malformedPre[0])) {
        const inner = malformedPre[1].trim();
        if (inner) notes.push(inner);
        working = working.replace(malformedPre[0], '');
    }

    // Unwrap all <content>...</content> blocks cleanly without discarding text outside or in subsequent blocks
    working = working.replace(/<content\b[^>]*>([\s\S]*?)<\/content>/gi, (_, inner) => inner);
    working = working.replace(/<\/?content\b[^>]*>/gi, '');

    const prose = working.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return {
        prose: prose || (fallbackToRaw ? raw.trim() : ''),
        extractedNotes: notes.join('\n\n---\n\n'),
        hadAnalysis: notes.length > 0,
    };
}

/**
 * Splits prose into balanced tokens:
 * - CJK characters individually (so single-character edits highlight cleanly)
 * - Latin/number words as intact units
 * - Whitespace runs and punctuation individually
 */
export function tokenizeText(text) {
    if (!text) return [];
    const tokens = text.match(/[A-Za-z0-9_]+|[\u4e00-\u9fff\u3400-\u4dbf]|[\s]+|./gu);
    return tokens ?? [];
}

/**
 * Generic LCS diff with prefix/suffix trimming and size guard to keep UI snappy.
 * Returns array of { type: 'equal' | 'add' | 'del', value: T }.
 */
function lcsDiff(a, b, equals = (x, y) => x === y, maxCells = 1_200_000) {
    let start = 0;
    let endA = a.length;
    let endB = b.length;

    while (start < endA && start < endB && equals(a[start], b[start])) start++;
    while (endA > start && endB > start && equals(a[endA - 1], b[endB - 1])) {
        endA--;
        endB--;
    }

    const prefix = a.slice(0, start).map(value => ({ type: 'equal', value }));
    const suffix = a.slice(endA).map(value => ({ type: 'equal', value }));
    const midA = a.slice(start, endA);
    const midB = b.slice(start, endB);

    if (!midA.length && !midB.length) return [...prefix, ...suffix];
    if (!midA.length) return [...prefix, ...midB.map(value => ({ type: 'add', value })), ...suffix];
    if (!midB.length) return [...prefix, ...midA.map(value => ({ type: 'del', value })), ...suffix];

    const m = midA.length;
    const n = midB.length;

    // Fallback to sentence/clause chunking when a single paragraph is extraordinarily huge
    if (m * n > maxCells) {
        return [
            ...prefix,
            ...midA.map(value => ({ type: 'del', value })),
            ...midB.map(value => ({ type: 'add', value })),
            ...suffix,
        ];
    }

    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);

    for (let i = m - 1; i >= 0; i--) {
        const row = i * stride;
        const nextRow = (i + 1) * stride;
        for (let j = n - 1; j >= 0; j--) {
            if (equals(midA[i], midB[j])) {
                dp[row + j] = dp[nextRow + j + 1] + 1;
            } else {
                const down = dp[nextRow + j];
                const right = dp[row + j + 1];
                dp[row + j] = down >= right ? down : right;
            }
        }
    }

    const mid = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
        if (equals(midA[i], midB[j])) {
            mid.push({ type: 'equal', value: midA[i] });
            i++;
            j++;
        } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
            mid.push({ type: 'del', value: midA[i] });
            i++;
        } else {
            mid.push({ type: 'add', value: midB[j] });
            j++;
        }
    }
    while (i < m) mid.push({ type: 'del', value: midA[i++] });
    while (j < n) mid.push({ type: 'add', value: midB[j++] });

    return [...prefix, ...mid, ...suffix];
}

function mergeSegments(ops) {
    const merged = [];
    for (const op of ops) {
        const prev = merged[merged.length - 1];
        if (prev && prev.type === op.type) {
            prev.text += op.value;
        } else {
            merged.push({ type: op.type, text: op.value });
        }
    }
    return merged;
}

function similarityScore(a, b) {
    if (!a && !b) return 1;
    if (!a || !b) return 0;
    const setA = new Set(tokenizeText(a));
    const setB = new Set(tokenizeText(b));
    let common = 0;
    for (const tok of setA) if (setB.has(tok)) common++;
    return (2 * common) / (setA.size + setB.size);
}

function splitParagraphs(text) {
    const normalized = String(text ?? '').replace(/\r\n/g, '\n').trim();
    if (!normalized) return [];
    return normalized.split(/\n+/).map(line => line.trim()).filter(Boolean);
}

function countVisibleChars(text) {
    return String(text ?? '').replace(/\s+/g, '').length;
}

/**
 * Computes paragraph-aligned, character/word-level diff between two versions.
 */
export function computeTextDiff(rawBase, rawTarget, { stripAnalysis = true } = {}) {
    const baseExtracted = extractProse(rawBase, { stripAnalysis });
    const targetExtracted = extractProse(rawTarget, { stripAnalysis });
    const baseParas = splitParagraphs(baseExtracted.prose);
    const targetParas = splitParagraphs(targetExtracted.prose);

    const paraOps = lcsDiff(baseParas, targetParas);
    const rows = [];

    // Pair adjacent del/add blocks into modified rows when they align cleanly
    let idx = 0;
    while (idx < paraOps.length) {
        const op = paraOps[idx];
        if (op.type === 'equal') {
            rows.push({
                kind: 'equal',
                baseText: op.value,
                targetText: op.value,
                segments: [{ type: 'equal', text: op.value }],
            });
            idx++;
            continue;
        }

        const dels = [];
        const adds = [];
        while (idx < paraOps.length && paraOps[idx].type !== 'equal') {
            if (paraOps[idx].type === 'del') dels.push(paraOps[idx].value);
            else adds.push(paraOps[idx].value);
            idx++;
        }

        const pairCount = Math.min(dels.length, adds.length);
        for (let k = 0; k < pairCount; k++) {
            const bText = dels[k];
            const tText = adds[k];
            const sim = similarityScore(bText, tText);
            if (sim >= 0.16) {
                const tokenOps = lcsDiff(tokenizeText(bText), tokenizeText(tText));
                rows.push({
                    kind: 'modified',
                    baseText: bText,
                    targetText: tText,
                    segments: mergeSegments(tokenOps),
                    similarity: sim,
                });
            } else {
                rows.push({
                    kind: 'removed',
                    baseText: bText,
                    targetText: '',
                    segments: [{ type: 'del', text: bText }],
                });
                rows.push({
                    kind: 'added',
                    baseText: '',
                    targetText: tText,
                    segments: [{ type: 'add', text: tText }],
                });
            }
        }
        for (let k = pairCount; k < dels.length; k++) {
            rows.push({
                kind: 'removed',
                baseText: dels[k],
                targetText: '',
                segments: [{ type: 'del', text: dels[k] }],
            });
        }
        for (let k = pairCount; k < adds.length; k++) {
            rows.push({
                kind: 'added',
                baseText: '',
                targetText: adds[k],
                segments: [{ type: 'add', text: adds[k] }],
            });
        }
    }

    let addedChars = 0;
    let removedChars = 0;
    let unchangedChars = 0;
    let changedParagraphs = 0;

    for (const row of rows) {
        if (row.kind !== 'equal') changedParagraphs++;
        for (const seg of row.segments) {
            const len = countVisibleChars(seg.text);
            if (seg.type === 'add') addedChars += len;
            else if (seg.type === 'del') removedChars += len;
            else unchangedChars += len;
        }
    }

    const baseChars = countVisibleChars(baseExtracted.prose);
    const targetChars = countVisibleChars(targetExtracted.prose);
    const denom = Math.max(1, baseChars + targetChars);
    const changeRatio = Math.min(1, (addedChars + removedChars) / denom);

    return {
        baseProse: baseExtracted.prose,
        targetProse: targetExtracted.prose,
        baseNotes: baseExtracted.extractedNotes,
        targetNotes: targetExtracted.extractedNotes,
        hadAnalysis: baseExtracted.hadAnalysis || targetExtracted.hadAnalysis,
        rows,
        stats: {
            baseChars,
            targetChars,
            charDelta: targetChars - baseChars,
            addedChars,
            removedChars,
            unchangedChars,
            changeRatio,
            changePercent: Math.round(changeRatio * 100),
            changedParagraphs,
            totalParagraphs: rows.length,
        },
    };
}

/**
 * Generates a compact human/LLM-readable digest of concrete textual changes
 * for feeding into the AI Version Comparison analyzer.
 */
export function summarizeChangesForAI(diffResult, maxChars = 3200) {
    if (!diffResult?.rows) return '';
    const { stats, rows } = diffResult;
    const header = [
        `字数统计：基准稿 ${stats.baseChars} 字 → 新版 ${stats.targetChars} 字（净变化 ${stats.charDelta >= 0 ? '+' : ''}${stats.charDelta} 字）`,
        `改动量化：新增 ${stats.addedChars} 字，删去 ${stats.removedChars} 字，保留 ${stats.unchangedChars} 字，综合改写幅度约 ${stats.changePercent}%（改动段落 ${stats.changedParagraphs}/${stats.totalParagraphs}）`,
    ];

    const hunks = [];
    let used = 0;
    let hunkNo = 0;
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (row.kind === 'equal') continue;
        hunkNo++;
        let entry = '';
        if (row.kind === 'removed') {
            entry = `[删段#${hunkNo}] - ${row.baseText}`;
        } else if (row.kind === 'added') {
            entry = `[增段#${hunkNo}] + ${row.targetText}`;
        } else {
            const inline = row.segments.map(seg => {
                if (seg.type === 'del') return `[-${seg.text}-]`;
                if (seg.type === 'add') return `[+${seg.text}+]`;
                return seg.text;
            }).join('');
            entry = `[改段#${hunkNo}] ${inline}`;
        }
        if (used + entry.length > maxChars) {
            hunks.push(`…（其余 ${rows.slice(i).filter(r => r.kind !== 'equal').length} 处改动已省略）`);
            break;
        }
        hunks.push(entry);
        used += entry.length;
    }

    if (!hunks.length) hunks.push('两版正文几乎无字面差异。');
    return `${header.join('\n')}\n\n具体变更摘录：\n${hunks.join('\n')}`;
}
