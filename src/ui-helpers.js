export const EXPERIENCE_MODES = ['easy', 'pro'];

export function normalizeExperienceMode(mode) {
    return mode === 'easy' ? 'easy' : 'pro';
}

export const CHAT_BAR_MODES = ['expanded', 'collapsed', 'hidden'];

export function normalizeChatBarMode(mode) {
    if (mode === 'collapsed' || mode === 'hidden') return mode;
    return 'expanded';
}

export function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '0s';
    const sec = ms / 1000;
    return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
}

export function formatTimeShort(ts) {
    if (!ts) return '';
    try {
        const d = new Date(ts);
        const pad = n => String(n).padStart(2, '0');
        return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } catch {
        return '';
    }
}

/**
 * Lightweight, safe Markdown-to-HTML renderer for AI comparison reports & diagnoses.
 */
export function renderSimpleMarkdown(md) {
    const lines = String(md ?? '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let inUl = false;
    let inOl = false;
    let inQuote = false;

    const closeLists = () => {
        if (inUl) { out.push('</ul>'); inUl = false; }
        if (inOl) { out.push('</ol>'); inOl = false; }
        if (inQuote) { out.push('</blockquote>'); inQuote = false; }
    };

    const inline = raw => {
        const codes = [];
        let s = escapeHtml(raw).replace(/`([^`]+)`/g, (_, code) => {
            const idx = codes.length;
            codes.push(`<code>${code}</code>`);
            return `\u0000CODE${idx}\u0000`;
        });
        s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
        s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
        return s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codes[Number(i)]);
    };

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
            closeLists();
            continue;
        }
        if (/^-{3,}$/.test(line)) {
            closeLists();
            out.push('<hr />');
            continue;
        }
        if (/^#{1,3}\s+/.test(line)) {
            closeLists();
            const level = line.startsWith('###') ? 'h3' : 'h2';
            out.push(`<${level}>${inline(line.replace(/^#{1,3}\s+/, ''))}</${level}>`);
            continue;
        }
        if (/^>\s?/.test(line)) {
            if (inUl) { out.push('</ul>'); inUl = false; }
            if (inOl) { out.push('</ol>'); inOl = false; }
            if (!inQuote) { out.push('<blockquote>'); inQuote = true; }
            out.push(`<p>${inline(line.replace(/^>\s?/, ''))}</p>`);
            continue;
        }
        if (/^[-*•]\s+/.test(line)) {
            if (inOl) { out.push('</ol>'); inOl = false; }
            if (inQuote) { out.push('</blockquote>'); inQuote = false; }
            if (!inUl) { out.push('<ul>'); inUl = true; }
            out.push(`<li>${inline(line.replace(/^[-*•]\s+/, ''))}</li>`);
            continue;
        }
        if (/^\d+[.)、]\s+/.test(line)) {
            if (inUl) { out.push('</ul>'); inUl = false; }
            if (inQuote) { out.push('</blockquote>'); inQuote = false; }
            if (!inOl) { out.push('<ol>'); inOl = true; }
            out.push(`<li>${inline(line.replace(/^\d+[.)、]\s+/, ''))}</li>`);
            continue;
        }
        closeLists();
        out.push(`<p>${inline(line)}</p>`);
    }
    closeLists();
    return out.join('');
}

/**
 * Extracts an optional first-line title (### Title or 【Title】) and body from a <pre> rewrite plan.
 */
export function parseRewritePlanBlock(rawText) {
    const normalized = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
    if (!normalized) return { title: '', body: '', charCount: 0 };
    const lines = normalized.split('\n');
    const first = lines[0].trim();
    let title = '';
    let body = normalized;

    const headingMatch = first.match(/^#{1,6}\s+(.+)$/);
    const bracketMatch = !headingMatch ? first.match(/^【([^】]{1,80})】\s*$/) : null;
    if (headingMatch && lines.length > 1) {
        title = headingMatch[1].trim();
        body = lines.slice(1).join('\n').trim();
    } else if (bracketMatch && lines.length > 1) {
        title = bracketMatch[1].trim();
        body = lines.slice(1).join('\n').trim();
    }

    const charCount = (body || normalized).replace(/\s+/g, '').length;
    return { title, body: body || normalized, charCount };
}

/**
 * Renders <pre> rewrite planning notes into safe editorial HTML (supports Chinese section headers & lists).
 */
export function renderRewritePlanMarkdown(src) {
    const lines = String(src ?? '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let inUl = false;
    let inOl = false;
    let inQuote = false;

    const closeLists = () => {
        if (inUl) { out.push('</ul>'); inUl = false; }
        if (inOl) { out.push('</ol>'); inOl = false; }
        if (inQuote) { out.push('</blockquote>'); inQuote = false; }
    };

    const inline = raw => {
        const codes = [];
        let s = escapeHtml(raw).replace(/`([^`]+)`/g, (_, code) => {
            const idx = codes.length;
            codes.push(`<code>${code}</code>`);
            return `\u0000CODE${idx}\u0000`;
        });
        s = s.replace(/\*\*(.+?)\*\*/g, (_, g) => `<strong>${g}</strong>`);
        s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, (_, pre, g) => `${pre}<em>${g}</em>`);
        return s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codes[Number(i)]);
    };

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
            closeLists();
            continue;
        }
        if (/^-{3,}$/.test(line)) {
            closeLists();
            out.push('<hr />');
            continue;
        }
        if (/^#{1,3}\s+/.test(line)) {
            closeLists();
            out.push(`<h3>${inline(line.replace(/^#{1,3}\s+/, ''))}</h3>`);
            continue;
        }
        if (/^#{4,6}\s+/.test(line)) {
            closeLists();
            out.push(`<h4>${inline(line.replace(/^#{4,6}\s+/, ''))}</h4>`);
            continue;
        }
        if (/^[一二三四五六七八九十]+[、.]/.test(line) && line.length < 56) {
            closeLists();
            out.push(`<h4>${inline(line)}</h4>`);
            continue;
        }
        if (/^>\s?/.test(line)) {
            if (inUl) { out.push('</ul>'); inUl = false; }
            if (inOl) { out.push('</ol>'); inOl = false; }
            if (!inQuote) { out.push('<blockquote>'); inQuote = true; }
            out.push(`<p>${inline(line.replace(/^>\s?/, ''))}</p>`);
            continue;
        }
        if (/^[-*•]\s+/.test(line)) {
            if (inOl) { out.push('</ol>'); inOl = false; }
            if (inQuote) { out.push('</blockquote>'); inQuote = false; }
            if (!inUl) { out.push('<ul>'); inUl = true; }
            out.push(`<li>${inline(line.replace(/^[-*•]\s+/, ''))}</li>`);
            continue;
        }
        if (/^\d+[.)、]\s+/.test(line)) {
            if (inUl) { out.push('</ul>'); inUl = false; }
            if (inQuote) { out.push('</blockquote>'); inQuote = false; }
            if (!inOl) { out.push('<ol>'); inOl = true; }
            out.push(`<li>${inline(line.replace(/^\d+[.)、]\s+/, ''))}</li>`);
            continue;
        }
        closeLists();
        out.push(`<p>${inline(line)}</p>`);
    }
    closeLists();
    return out.join('');
}

function renderSegments(segments, filterType = null) {
    return segments
        .filter(seg => !filterType || seg.type === 'equal' || seg.type === filterType)
        .map(seg => {
            const text = escapeHtml(seg.text);
            if (seg.type === 'add') return `<ins class="rw-diff-add">${text}</ins>`;
            if (seg.type === 'del') return `<del class="rw-diff-del">${text}</del>`;
            return text;
        })
        .join('');
}

/**
 * Renders diff rows into either Inline Highlight or Split Side-by-Side HTML.
 */
export function renderDiffHtml(diffResult, { viewMode = 'inline', foldUnchanged = false, baseLabel = '基准稿', targetLabel = '新版稿' } = {}) {
    if (!diffResult || !Array.isArray(diffResult.rows) || !diffResult.rows.length) {
        return '<div class="rw-empty">当前所选版本暂无可对比的正文内容。</div>';
    }

    const parts = [];
    if (viewMode === 'split') {
        parts.push(`<div class="rw-diff-split-head"><div>${escapeHtml(baseLabel)}（红底为删去）</div><div>${escapeHtml(targetLabel)}（绿底为新增）</div></div>`);
    }

    let equalRun = 0;
    const flushFold = () => {
        if (equalRun > 0) {
            parts.push(`<div class="rw-diff-fold">已折叠 ${equalRun} 段未改动正文</div>`);
            equalRun = 0;
        }
    };

    for (const row of diffResult.rows) {
        if (foldUnchanged && row.kind === 'equal') {
            equalRun++;
            continue;
        }
        flushFold();

        if (viewMode === 'split') {
            const leftHtml = row.kind === 'added'
                ? '<span class="is-empty">（新增段落）</span>'
                : renderSegments(row.segments, 'del');
            const rightHtml = row.kind === 'removed'
                ? '<span class="is-empty">（已删去该段）</span>'
                : renderSegments(row.segments, 'add');
            parts.push(
                `<div class="rw-diff-split-row is-${row.kind}">` +
                `<div class="rw-diff-split-cell ${row.kind === 'added' ? 'is-empty' : ''}">${leftHtml}</div>` +
                `<div class="rw-diff-split-cell ${row.kind === 'removed' ? 'is-empty' : ''}">${rightHtml}</div>` +
                `</div>`,
            );
        } else {
            parts.push(`<div class="rw-diff-row is-${row.kind}">${renderSegments(row.segments)}</div>`);
        }
    }
    flushFold();

    return parts.join('');
}

export const ICONS = {
    feather: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.24 12.24a6 6 0 0 0-8.49-8.49L5 10.5V19h8.5z"/><line x1="16" x2="2" y1="8" y2="22"/><line x1="17.5" x2="9" y1="15" y2="15"/></svg>`,
    close: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`,
    eye: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`,
    eyeOff: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`,
    overview: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/></svg>`,
    models: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/></svg>`,
    diff: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><line x1="12" x2="12" y1="3" y2="21"/><path d="M7 9h2"/><path d="M15 9h2"/><path d="M16 8v2"/></svg>`,
    promptlab: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.8L20 10l-6.1 1.2L12 17l-1.9-5.8L4 10l6.1-1.2z"/><path d="M5 19l1 2 1-2"/><path d="M18 3l.8 2 .8-2"/></svg>`,
    library: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/></svg>`,
    history: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>`,
};
