import { getContext } from '../../../../extensions.js';
import { describeAuxConfig, requestAuxCompletion } from './aux-api.js';
import { extractProse } from './diff-engine.js';

export const DEFAULT_CRITIC_SYSTEM_PROMPT = `你是一位严苛但极具洞察力的小说主审编辑。
你的唯一任务是：结合角色设定、世界观/外部记忆、前文剧情、**本轮玩家的原始输入**与用户的修改要求，对【待审初稿】进行逐项诊断，并给出一份**具体、可落地、不空泛的修改意见与重写方案**，交给下一位执笔作家执行重写。

必须遵守的审稿准则：
1. **只审稿、不代写全文**：不要直接输出完整的新正文，你的产物是给执笔作家看的审稿指令单。
2. **严格尊重本轮玩家输入与既定记忆**：【本轮玩家原始输入】是用户明确下达的行动/剧情指令，绝不可违背；同时需核对【MVU变量 / 外部记忆 / 世界书】，防止角色 OOC 或与已发生事件矛盾。
3. **指病根并举证原句**：指出具体哪一句台词尬、哪一段心理肤浅、哪处细节机械/AI味重、哪处人设OOC、逻辑漏洞或无依据媚{{user}}，直接引用初稿原句说明问题所在。
4. **区分“直接删 / 简化 / 重写 / 保留”**：
   - 原本写得自然、鲜活、有趣的细节和桥段明确列入【保留清单】，防止执笔作家一刀切改坏。
   - 冗余注水、多余的分解动作和翻译腔心理，直接指出删去即可，不必硬塞替代内容。
5. **防止矫枉过正**：不要为了反套路而强行制造性格反差、冲突或打压{{user}}；一切服从“此刻这个具体的人会怎么想、怎么说、怎么做”。
6. **输出结构清晰紧凑**（建议控制在 800～1600 字）：
   - 【总体诊断】：1～3 句点明初稿最大的核心毛病。
   - 【必须保留的亮点】：列出初稿中自然贴切、应延续的细节/桥段。
   - 【逐项修改清单】：按优先级分条列出问题（原句定位 → 病根 → 具体改法）。
   - 【重写执行提醒】：收束节奏、视角、台词和文风的最终把控要点（如启用了 MVU 等变量块格式，提示保留原格式要求但无需你在审稿阶段代写变量补丁）。`;

export const DEFAULT_DUAL_HANDOFF_TEMPLATE = `上一轮初稿（见上方最后一条助手回复）已经过独立主审编辑逐段审阅。请对照【本轮玩家原始输入】与【初稿原文】，严格落实以下审稿意见，彻底重写本轮正文（不要简单换词润色，也不要原样照搬有问题的桥段）。

【独立审稿意见】
{{critique}}
{{quickBlock}}
【执行要求】
1. 必须完整响应【本轮玩家原始输入】，并严格落实上述逐项修改清单，保留【必须保留的亮点】，修复指出的台词、心理、人设、逻辑与文风问题。
2. 只认此前正式确立的剧情事实、世界书、外部记忆与角色设定，不受初稿临时编造的不合理细节绑架。
3. 直接输出完整的新正文（如有 MVU / 状态更新块格式要求请照常在末尾输出），不要在正文中复述审稿意见、不要输出分析计划或额外说明。`;

const BAIBAI_KEYS = new Set([
    'baibai_book_memory',
    'baibai_book_vector_recall',
    'baibai_book_memory_history',
    'baibai_book_memory_state',
    'baibai_book_time_tag',
]);
const QQJ_KEYS = new Set(['qqj_v3_recalled_context', 'qqj_v3_prequel_context', 'myknots_story_clock']);
const SKIP_EXT_KEYS = new Set([
    '1_persona',
    '2_floating_prompt',
    '3_vectors',
    '4_vectors_data_bank',
    'QUIET_PROMPT',
    'STORY_STRING',
    '__STORY_STRING__',
    'PERSONA_DESCRIPTION',
    'TEMP_USER_MESSAGE',
    'baibai_book_time_tag',
    'baibai_book_memory',
    'myknots_story_clock',
]);
const SKIP_EXT_PREFIXES = [
    'auto_rewrite_',
    'DEPTH_PROMPT',
    'CUSTOM_WI_',
    'customDepthWI',
    'customWIOutlet',
    'xb_tavern_',
];

function clipText(text, maxChars) {
    const str = String(text ?? '').trim();
    if (!maxChars || str.length <= maxChars) return str;
    return `${str.slice(0, maxChars)}\n…（内容过长，已截断至 ${maxChars} 字）`;
}

function oneLine(str) {
    return String(str ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function isFrontendDivNoise(block) {
    if (block.length <= 500) return false;
    const openEnd = block.indexOf('>');
    const openTag = openEnd >= 0 ? block.slice(0, openEnd + 1) : '';
    const hasInlineStyle = /\bstyle\s*=\s*["'][^"']{12,}/i.test(openTag);
    const hasUiAttr = /\b(?:class|id|data-[\w-]+)\s*=\s*["'][^"']*(?:status|panel|hud|widget|card|sidebar|modal|overlay|dashboard|statusbar|theme|arw|mvu|bbs|wrapper|container|grid|flex)/i.test(openTag);
    const textOnly = block.replace(/<[^>]+>/g, '').replace(/\s+/g, '');
    const tagCount = (block.match(/<[^>]+>/g) || []).length;
    const tagRatio = block.length > 0 ? (block.length - textOnly.length) / block.length : 0;
    if (tagRatio >= 0.45 && tagCount >= 6) return true;
    if ((hasInlineStyle || hasUiAttr) && (tagCount >= 4 || tagRatio >= 0.25)) return true;
    return false;
}

function stripFrontendDivBlocks(text) {
    if (!/<div\b/i.test(text)) return text;
    const tokenRe = /<\/?div\b[^>]*>/gi;
    let out = '';
    let cursor = 0;
    let depth = 0;
    let blockStart = -1;
    let m;
    while ((m = tokenRe.exec(text)) !== null) {
        const isClose = m[0].startsWith('</');
        if (!isClose) {
            if (depth === 0) {
                out += text.slice(cursor, m.index);
                blockStart = m.index;
            }
            depth++;
        } else if (depth > 0) {
            depth--;
            if (depth === 0 && blockStart >= 0) {
                const blockEnd = m.index + m[0].length;
                const block = text.slice(blockStart, blockEnd);
                if (!isFrontendDivNoise(block)) {
                    out += block;
                }
                cursor = blockEnd;
                blockStart = -1;
            }
        }
    }
    out += text.slice(depth > 0 && blockStart >= 0 ? blockStart : cursor);
    return out;
}

export function stripFrontendNoise(text) {
    const stripped = String(text ?? '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '')
        .replace(/<!doctype\s+html[\s\S]*?<\/html>/gi, m => (m.length > 600 ? '' : m))
        .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{64,}/g, '[image-base64]');
    return stripFrontendDivBlocks(stripped).trim();
}

// Measure both saved replies the same way. Analysis-only text must stay
// empty here, even though the diff viewer falls back to showing the raw input.
export function rewriteProseLength(text) {
    const { prose } = extractProse(text, { fallbackToRaw: false });
    const visible = stripFrontendNoise(prose)
        .replace(/<(think|analysis|statusbar|status_bar)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/<(?:prex?|think|thinking|thought|analysis|UpdateVariable|JSONPatch|status_block|statusbar|status_bar)\b[^>]*>[\s\S]*$/i, '')
        .replace(/<\/?[a-z][^<>\n]*>|\s+/gi, '');
    return Array.from(visible).length;
}

function cleanHistoryText(text) {
    return stripFrontendNoise(extractProse(text, { stripAnalysis: true }).prose);
}

/**
 * Finds the user input message that triggered the draft at `targetIndex`.
 */
export function findTurnUserInput(chat, targetIndex) {
    const list = Array.isArray(chat) ? chat : [];
    const end = Number.isInteger(targetIndex) ? Math.min(targetIndex, list.length) : list.length;
    for (let i = end - 1; i >= 0; i--) {
        const msg = list[i];
        if (!msg || msg.is_system) continue;
        if (msg.is_user) {
            const text = cleanHistoryText(msg.mes);
            return {
                index: i,
                name: msg.name || 'User',
                text,
            };
        }
        // Stop once we hit an earlier assistant floor without finding a user turn in between
        break;
    }
    return { index: -1, name: 'User', text: '' };
}

export function detectEcosystemCompat() {
    const mvu = Boolean(globalThis.Mvu);
    const baibai = Boolean(globalThis.STBaiBaiBook && typeof globalThis.STBaiBaiBook.getSnapshot === 'function');
    let qqj = false;
    try {
        qqj = globalThis.qqj_v3_public_bridge_v1?.getStatus?.()?.status === 'ready';
    } catch {
        qqj = false;
    }
    const acu = Boolean(globalThis.AutoCardUpdaterAPI && typeof globalThis.AutoCardUpdaterAPI.exportTableAsJson === 'function');
    return { mvu, baibai, qqj, acu };
}

function collectMvuSummary(ctx, targetIndex, mvuBaseline = null, maxChars = 0) {
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    let statData = mvuBaseline?.stat_data;
    if (!statData) {
        for (let i = (Number.isInteger(targetIndex) ? targetIndex - 1 : chat.length - 1); i >= 0; i--) {
            const msg = chat[i];
            const d = msg?.variables?.[msg.swipe_id ?? 0]?.stat_data;
            if (d != null) { statData = d; break; }
        }
    }
    if (!statData && Number.isInteger(targetIndex) && chat[targetIndex]) {
        const msg = chat[targetIndex];
        statData = msg.variables?.[msg.swipe_id ?? 0]?.stat_data;
    }
    if (!statData) statData = ctx?.chatMetadata?.variables?.stat_data;
    if (!statData || typeof statData !== 'object') return '';

    try {
        const json = JSON.stringify(statData, null, 2);
        return maxChars > 0 ? clipText(json, maxChars) : json;
    } catch {
        return '';
    }
}

function formatBaiBaiSnapshotCompact(snapshot, userName = '主角') {
    if (!snapshot || typeof snapshot !== 'object') return '';
    const blocks = [];
    const st = snapshot.state || {};
    const meta = [];
    if (oneLine(st.time)) meta.push(`时间:${oneLine(st.time)}`);
    if (oneLine(st.location)) meta.push(`地点:${oneLine(st.location)}`);
    if (st.sceneFocus && typeof st.sceneFocus === 'object') {
        const sf = st.sceneFocus;
        if (oneLine(sf.situation)) meta.push(`局势:${oneLine(sf.situation)}`);
        if (Array.isArray(sf.participants) && sf.participants.length) meta.push(`在场:${sf.participants.join('、')}`);
        if (oneLine(sf.currentFocus)) meta.push(`焦点:${oneLine(sf.currentFocus)}`);
    }
    if (meta.length) blocks.push(`[柏宝书·时空与局势]\n${meta.join('；')}`);

    const p = snapshot.protagonist || {};
    const pFields = [['身份', p.identity], ['外貌', p.appearance], ['着装', p.outfit], ['状态', p.condition]]
        .filter(([, v]) => oneLine(v))
        .map(([k, v]) => `${k}:${oneLine(v)}`);
    if (pFields.length) blocks.push(`[柏宝书·主角(${userName})]\n${pFields.join('；')}`);

    if (Array.isArray(snapshot.npcs) && snapshot.npcs.length) {
        const npcs = snapshot.npcs.map(n => {
            const details = [];
            if (oneLine(n.relation)) details.push(`关系:${oneLine(n.relation)}`);
            if (n.affinityInner != null || n.affinityOuter != null) {
                details.push(`好感(内${n.affinityInner ?? '?'}/外${n.affinityOuter ?? '?'})`);
            }
            if (n.follow) details.push('随行');
            else if (oneLine(n.location)) details.push(`位置:${oneLine(n.location)}`);
            if (oneLine(n.condition)) details.push(`状态:${oneLine(n.condition)}`);
            return `- ${oneLine(n.name)}${details.length ? `：${details.join('，')}` : ''}`;
        });
        blocks.push(`[柏宝书·NPC 名册]\n${npcs.join('\n')}`);
    }

    if (Array.isArray(snapshot.plans) && snapshot.plans.length) {
        const open = snapshot.plans.filter(x => x?.status === 'open');
        if (open.length) {
            blocks.push(`[柏宝书·未了结伏笔与计划]\n${open.map(x => `- ${oneLine(x.content)}`).join('\n')}`);
        }
    }

    return blocks.join('\n\n');
}

function formatDatabaseTablesCompact(tableJson, maxChars = 0) {
    if (!tableJson || typeof tableJson !== 'object') return '';
    const blocks = [];
    for (const [key, sheet] of Object.entries(tableJson)) {
        if (!sheet || typeof sheet !== 'object' || key === 'mate') continue;
        const name = oneLine(sheet.name);
        const content = Array.isArray(sheet.content) ? sheet.content : [];
        if (!name || content.length <= 1) continue;
        const headers = Array.isArray(content[0]) ? content[0].slice(1) : [];
        const rows = content.slice(1).map((row, idx) => {
            const cells = [];
            const r = Array.isArray(row) ? row.slice(1) : [];
            for (let c = 0; c < Math.max(headers.length, r.length); c++) {
                const v = oneLine(r[c]);
                if (!v) continue;
                cells.push(`${oneLine(headers[c]) || `列${c + 1}`}:${v}`);
            }
            return cells.length ? `- [${idx + 1}] ${cells.join(' | ')}` : '';
        }).filter(Boolean);
        if (rows.length) blocks.push(`## ${name}\n${rows.join('\n')}`);
    }
    if (!blocks.length) return '';
    const full = `[数据库·结构化表格]\n${blocks.join('\n\n')}`;
    return maxChars > 0 ? clipText(full, maxChars) : full;
}

async function collectExternalMemorySummary(ctx, targetIndex, maxChars = 0, { worldInfo = '', charCard = '', mvuState = '' } = {}) {
    const sections = [];
    const breakdown = [];
    const skippedExtSlots = [];
    let excludeBaiBai = false;
    let excludeQqj = false;

    const pushSection = (label, rawText) => {
        const cleaned = stripFrontendNoise(rawText);
        if (!cleaned) return;
        sections.push(`[${label}]\n${cleaned}`);
        breakdown.push({ label, chars: cleaned.length });
    };

    const qqj = globalThis.qqj_v3_public_bridge_v1;
    try {
        if (qqj?.getStatus?.()?.status === 'ready') {
            excludeQqj = true;
            let recallText = '';
            let prequelText = '';
            if (typeof qqj.getPromptSnapshot === 'function') {
                const ps = qqj.getPromptSnapshot();
                if (ps?.status === 'ready') {
                    recallText = String(ps.recall?.text || '').trim();
                    prequelText = String(ps.prequel?.text || '').trim();
                }
            }
            if (!prequelText) prequelText = String(ctx?.extensionPrompts?.qqj_v3_prequel_context?.value || '').trim();
            if (!recallText) recallText = String(ctx?.extensionPrompts?.qqj_v3_recalled_context?.value || '').trim();
            if (prequelText) pushSection('千千结·前情材料', prequelText);
            if (recallText) pushSection('千千结·本轮召回与人物状态', recallText);
        }
    } catch { /* ignore qqj error */ }

    const bbs = globalThis.STBaiBaiBook;
    try {
        if (bbs && typeof bbs.getSnapshot === 'function') {
            excludeBaiBai = true;
            if (typeof bbs.getHistory === 'function') {
                const before = Number.isInteger(targetIndex) ? targetIndex : undefined;
                const hist = before !== undefined ? bbs.getHistory({ before }) : bbs.getHistory();
                const histText = String(hist?.relativeText || hist?.text || '').trim();
                if (histText) pushSection('柏宝书·历史事件概览', histText);
            }
            const snapText = formatBaiBaiSnapshotCompact(bbs.getSnapshot(), ctx?.name1 || '主角');
            if (snapText) {
                sections.push(snapText);
                breakdown.push({ label: '柏宝书·当前状态与人物快照', chars: snapText.length });
            }
            const recall = String(ctx?.extensionPrompts?.baibai_book_vector_recall?.value || '').trim();
            if (recall) pushSection('柏宝书·本轮向量召回', recall);
        }
    } catch { /* ignore baibai error */ }

    const acu = globalThis.AutoCardUpdaterAPI;
    try {
        const wiHasAcuTables = typeof worldInfo === 'string' && worldInfo.includes('st-memory-enhancement插件保存的全部表格数据');
        if (acu && typeof acu.exportTableAsJson === 'function' && !wiHasAcuTables) {
            const tbl = formatDatabaseTablesCompact(acu.exportTableAsJson(), 0);
            if (tbl) {
                sections.push(tbl);
                breakdown.push({ label: '数据库·结构化表格', chars: tbl.length });
            }
        }
    } catch { /* ignore database error */ }

    if (ctx?.extensionPrompts && typeof ctx.extensionPrompts === 'object') {
        for (const [key, entry] of Object.entries(ctx.extensionPrompts)) {
            if (!entry || typeof entry.value !== 'string' || !entry.value.trim()) continue;
            // Skip SillyTavern NONE-position (disabled / outlet-only) prompts that ST does not inject
            if (entry.position === -1) {
                skippedExtSlots.push({ key, chars: entry.value.length, reason: '未激活/出口槽' });
                continue;
            }
            if (SKIP_EXT_KEYS.has(key) || SKIP_EXT_PREFIXES.some(prefix => key.startsWith(prefix))) {
                skippedExtSlots.push({ key, chars: entry.value.length, reason: '系统/世界书内置槽' });
                continue;
            }
            if (excludeBaiBai && BAIBAI_KEYS.has(key)) continue;
            if (excludeQqj && QQJ_KEYS.has(key)) continue;

            const cleaned = stripFrontendNoise(entry.value);
            if (!cleaned) {
                skippedExtSlots.push({ key, chars: entry.value.length, reason: '纯前端样式/脚本噪声' });
                continue;
            }
            // Skip duplicate text already included in World Info / Char Card / MVU / earlier sections
            if ((worldInfo && worldInfo.includes(cleaned))
                || (charCard && charCard.includes(cleaned))
                || (mvuState && mvuState.includes(cleaned))
                || sections.some(s => s.includes(cleaned))) {
                skippedExtSlots.push({ key, chars: cleaned.length, reason: '与已有上下文重复' });
                continue;
            }
            sections.push(`[扩展槽:${key}]\n${cleaned}`);
            breakdown.push({ label: `扩展槽:${key}`, chars: cleaned.length });
        }
    }

    const joined = sections.join('\n\n');
    return {
        text: maxChars > 0 ? clipText(joined, maxChars) : joined,
        breakdown,
        skippedExtSlots,
    };
}

async function collectActiveWorldInfo(ctx, recentTexts = [], maxChars = 0) {
    if (!ctx || typeof ctx.getWorldInfoPrompt !== 'function') return '';
    try {
        const chatForWI = recentTexts.length ? [...recentTexts].reverse() : [''];
        const fields = typeof ctx.getCharacterCardFields === 'function' ? ctx.getCharacterCardFields() : {};
        const wiBudget = Math.max(16384, Number(ctx.maxContext) || 65536);
        const res = await ctx.getWorldInfoPrompt(chatForWI, wiBudget, true, {
            personaDescription: fields?.persona || '',
            characterDescription: fields?.description || '',
            characterPersonality: fields?.personality || '',
            characterDepthPrompt: fields?.charDepthPrompt || '',
            scenario: fields?.scenario || '',
            creatorNotes: fields?.creatorNotes || '',
            trigger: 'normal',
        });
        const chunks = [];
        const add = raw => {
            const c = stripFrontendNoise(raw);
            if (c && !chunks.includes(c)) chunks.push(c);
        };
        add(res?.worldInfoBefore);
        add(res?.worldInfoAfter);
        if (Array.isArray(res?.worldInfoDepth)) {
            for (const d of res.worldInfoDepth) {
                for (const t of d?.entries ?? []) add(t);
            }
        }
        const joined = chunks.join('\n\n');
        return maxChars > 0 ? clipText(joined, maxChars) : joined;
    } catch {
        return '';
    }
}

export async function gatherCriticContext(ctx, {
    targetIndex,
    contextTurns = 6,
    includeCharCard = true,
    includeWorldInfo = true,
    includeExternalMemory = true,
    includeMvuState = true,
    mvuBaseline = null,
    maxInputChars = 0,
} = {}) {
    if (!ctx) return { charCard: '', worldInfo: '', externalMemory: '', mvuState: '', userInput: '', userInputName: 'User', historyText: '', truncated: false };

    const limit = Number.isFinite(Number(maxInputChars)) && Number(maxInputChars) > 0
        ? Math.floor(Number(maxInputChars))
        : 0;
    // When maxInputChars === 0 (default), send full context without arbitrary truncation!
    const capCard = limit > 0 ? Math.max(1200, Math.floor(limit * 0.12)) : 0;
    const capWorld = limit > 0 ? Math.max(1600, Math.floor(limit * 0.22)) : 0;
    const capMem = limit > 0 ? Math.max(2000, Math.floor(limit * 0.24)) : 0;
    const capMvu = limit > 0 ? Math.max(1000, Math.floor(limit * 0.08)) : 0;
    const capHist = limit > 0 ? Math.max(2000, Math.floor(limit * 0.34)) : 0;

    let charCard = '';
    if (includeCharCard && ctx.characterId != null && ctx.characters?.[ctx.characterId]) {
        const ch = ctx.characters[ctx.characterId];
        const parts = [];
        if (ch.name) parts.push(`角色名：${ch.name}`);
        if (ch.description) parts.push(`角色描述：\n${ch.description}`);
        if (ch.personality) parts.push(`性格摘要：${ch.personality}`);
        if (ch.scenario) parts.push(`场景背景：${ch.scenario}`);
        const persona = ctx.powerUserSettings?.persona_description || ctx.extensionPrompts?.['1_persona']?.value;
        if (persona) parts.push(`玩家({{user}})设定：${persona}`);
        const rawCard = parts.join('\n');
        charCard = capCard > 0 ? clipText(rawCard, capCard) : rawCard;
    }

    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    const end = Number.isInteger(targetIndex) ? Math.min(targetIndex, chat.length) : chat.length;
    const turnInput = findTurnUserInput(chat, end);

    const historyEnd = turnInput.index >= 0 ? turnInput.index : end;
    const turns = Math.max(0, Math.min(30, Number(contextTurns) || 0));
    const historyLines = [];
    const scanTexts = [];
    if (turns > 0 && historyEnd > 0) {
        const slice = chat.slice(Math.max(0, historyEnd - turns * 2), historyEnd);
        for (const msg of slice) {
            if (!msg || msg.is_system || msg.extra?.bbs_omit === true) continue;
            const text = cleanHistoryText(msg.mes);
            if (!text) continue;
            scanTexts.push(text);
            const role = msg.is_user ? (msg.name || ctx.name1 || 'User') : (msg.name || ctx.name2 || 'Assistant');
            historyLines.push(`【${role}】\n${text}`);
        }
    }
    if (turnInput.text) scanTexts.push(turnInput.text);

    const rawHistory = historyLines.join('\n\n');
    const historyText = capHist > 0 && rawHistory.length > capHist
        ? `…（较早前文已按预算裁剪，保留最近 ${capHist} 字）…\n${rawHistory.slice(rawHistory.length - capHist)}`
        : rawHistory;
    const worldInfo = includeWorldInfo ? await collectActiveWorldInfo(ctx, scanTexts, capWorld) : '';
    const mvuState = includeMvuState ? collectMvuSummary(ctx, targetIndex, mvuBaseline, capMvu) : '';
    const extMemRes = includeExternalMemory
        ? await collectExternalMemorySummary(ctx, end, capMem, { worldInfo, charCard, mvuState })
        : { text: '', breakdown: [], skippedExtSlots: [] };
    const externalMemory = extMemRes.text;

    return {
        charCard,
        worldInfo,
        externalMemory,
        memoryBreakdown: extMemRes.breakdown,
        skippedExtSlots: extMemRes.skippedExtSlots,
        mvuState,
        userInput: turnInput.text,
        userInputName: turnInput.name || ctx.name1 || 'User',
        historyText,
        truncated: limit > 0 && (
            charCard.includes('已截断') || worldInfo.includes('已截断')
            || externalMemory.includes('已截断') || mvuState.includes('已截断')
            || historyText.includes('已按预算裁剪')
        ),
    };
}

export function buildCriticMessages({
    draftText,
    baseFeedback = '',
    quickText = '',
    quickMode = 'append',
    criticSystemPrompt = DEFAULT_CRITIC_SYSTEM_PROMPT,
    contextBundle = {},
}) {
    const cleanDraft = extractProse(draftText, { stripAnalysis: true }).prose;
    const sections = [];

    if (contextBundle.charCard) {
        sections.push(`=== 角色与人物设定参考 ===\n${contextBundle.charCard}`);
    }
    if (contextBundle.worldInfo) {
        sections.push(`=== 当前激活世界书条目 ===\n${contextBundle.worldInfo}`);
    }
    if (contextBundle.externalMemory) {
        sections.push(`=== 外部记忆与插件上下文（柏宝书 / 千千结 / 数据库等） ===\n${contextBundle.externalMemory}`);
    }
    if (contextBundle.mvuState) {
        sections.push(`=== 当前 MVU 变量状态（本轮开始前基准） ===\n${contextBundle.mvuState}`);
    }
    if (contextBundle.historyText) {
        sections.push(`=== 近期前文剧情（本轮输入之前） ===\n${contextBundle.historyText}`);
    }
    if (contextBundle.userInput) {
        sections.push(`=== 本轮玩家原始输入（${contextBundle.userInputName || 'User'} · 初稿基于此生成，不可违背其中明确要求） ===\n${contextBundle.userInput}`);
    }

    const rubricParts = [];
    if (quickText && quickMode === 'replace') {
        rubricParts.push(`【本轮用户指定审稿要求（仅以此为准）】\n${quickText}`);
    } else {
        if (baseFeedback) rubricParts.push(`【常驻/生效审稿标准】\n${baseFeedback}`);
        if (quickText) rubricParts.push(`【本轮用户追加的最高优先级要求】\n${quickText}`);
    }
    if (rubricParts.length) {
        sections.push(`=== 审稿标准与修改要求 ===\n${rubricParts.join('\n\n')}`);
    }

    sections.push(`=== 待审初稿（请针对本稿输出具体审稿与修改方案） ===\n${cleanDraft}`);

    return [
        { role: 'system', content: String(criticSystemPrompt || DEFAULT_CRITIC_SYSTEM_PROMPT).trim() },
        { role: 'user', content: sections.join('\n\n') },
    ];
}

export function buildRewriteInstructionFromCritique({
    critique,
    draftText = '',
    userInput = '',
    baseFeedback = '',
    quickText = '',
    handoffTemplate = DEFAULT_DUAL_HANDOFF_TEMPLATE,
    includeBaseFeedback = false,
    embedDraftAndInput = false,
}) {
    const cleanCritique = String(critique ?? '').trim();
    const cleanDraft = extractProse(draftText, { stripAnalysis: true }).prose;
    const cleanInput = String(userInput ?? '').trim();
    const quickBlock = quickText?.trim()
        ? `\n【用户本轮即时补充要求（最高优先级）】\n${quickText.trim()}\n`
        : '';
    const baseBlock = includeBaseFeedback && baseFeedback?.trim()
        ? `\n【补充参考：基础修改要求】\n${baseFeedback.trim()}\n`
        : '';

    const tpl = String(handoffTemplate || DEFAULT_DUAL_HANDOFF_TEMPLATE);
    const values = {
        critique: cleanCritique,
        draft: cleanDraft,
        userInput: cleanInput,
        quickBlock,
        quickFeedback: quickText?.trim() || '',
        baseFeedback: baseFeedback?.trim() || '',
    };
    let out = tpl.replace(/\{\{(critique|draft|userInput|quickBlock|quickFeedback|baseFeedback)\}\}/g,
        (_, key) => values[key]);

    if (!tpl.includes('{{critique}}')) {
        out = `${out.trim()}\n\n【独立审稿意见】\n${cleanCritique}`;
    }
    if (embedDraftAndInput) {
        const extraBlocks = [];
        if (cleanInput && !tpl.includes('{{userInput}}')) {
            extraBlocks.push(`【本轮玩家原始输入】\n${cleanInput}`);
        }
        if (cleanDraft && !tpl.includes('{{draft}}')) {
            extraBlocks.push(`【待重写的初稿原文】\n${cleanDraft}`);
        }
        if (extraBlocks.length) {
            out = `${extraBlocks.join('\n\n')}\n\n${out}`;
        }
    }
    if (quickBlock && !tpl.includes('{{quickBlock}}') && !tpl.includes('{{quickFeedback}}')) {
        out = `${out.trim()}\n${quickBlock.trim()}`;
    }
    if (baseBlock && !tpl.includes('{{baseFeedback}}')) {
        out += baseBlock;
    }
    return out.trim();
}

export async function inspectCriticPayloadBudget({ draftText = '', targetIndex, baseFeedback = '', criticConfig } = {}) {
    const ctx = getContext?.();
    const bundle = await gatherCriticContext(ctx, {
        targetIndex,
        contextTurns: criticConfig?.contextTurns ?? 6,
        includeCharCard: criticConfig?.includeCharCard !== false,
        includeWorldInfo: criticConfig?.includeWorldInfo !== false,
        includeExternalMemory: criticConfig?.includeExternalMemory !== false,
        includeMvuState: criticConfig?.includeMvuState !== false,
        maxInputChars: criticConfig?.maxInputChars ?? 0,
    });
    const cleanDraft = extractProse(draftText, { stripAnalysis: true }).prose;
    const slots = [
        { label: '角色卡与玩家人设', chars: bundle.charCard.length },
        { label: '当前激活世界书', chars: bundle.worldInfo.length },
        { label: '外部记忆（柏宝书/千千结/数据库）', chars: bundle.externalMemory.length },
        { label: 'MVU 变量状态', chars: bundle.mvuState.length },
        { label: '近期前文剧情', chars: bundle.historyText.length },
        { label: '本轮玩家原始输入', chars: bundle.userInput.length },
        { label: '生效审稿意见标准', chars: String(baseFeedback || '').length },
        { label: '待审初稿正文', chars: cleanDraft.length },
    ];
    const totalChars = slots.reduce((sum, s) => sum + s.chars, 0);
    return {
        slots,
        memoryBreakdown: bundle.memoryBreakdown || [],
        skippedExtSlots: bundle.skippedExtSlots || [],
        totalChars,
        estTokens: Math.ceil(totalChars * 0.7),
        truncated: bundle.truncated,
        maxInputChars: Number(criticConfig?.maxInputChars) || 0,
    };
}

export async function runCriticStage({
    draftText,
    targetIndex,
    baseFeedback = '',
    quickText = '',
    quickMode = 'append',
    criticConfig,
    mvuBaseline = null,
    signal,
    onChunk,
}) {
    const ctx = getContext?.();
    const contextBundle = await gatherCriticContext(ctx, {
        targetIndex,
        contextTurns: criticConfig?.contextTurns ?? 6,
        includeCharCard: criticConfig?.includeCharCard !== false,
        includeWorldInfo: criticConfig?.includeWorldInfo !== false,
        includeExternalMemory: criticConfig?.includeExternalMemory !== false,
        includeMvuState: criticConfig?.includeMvuState !== false,
        maxInputChars: criticConfig?.maxInputChars ?? 0,
        mvuBaseline,
    });

    const substitute = text => (typeof ctx?.substituteParams === 'function' ? ctx.substituteParams(text) : text);
    const substitutedBundle = {
        ...contextBundle,
        charCard: contextBundle.charCard ? substitute(contextBundle.charCard) : '',
        worldInfo: contextBundle.worldInfo ? substitute(contextBundle.worldInfo) : '',
        externalMemory: contextBundle.externalMemory ? substitute(contextBundle.externalMemory) : '',
    };
    const messages = buildCriticMessages({
        draftText,
        baseFeedback: substitute(baseFeedback),
        quickText: substitute(quickText),
        quickMode,
        criticSystemPrompt: substitute(criticConfig?.systemPrompt || DEFAULT_CRITIC_SYSTEM_PROMPT),
        contextBundle: substitutedBundle,
    });

    const startedAt = Date.now();
    const critique = await requestAuxCompletion(criticConfig, messages, {
        signal,
        onChunk,
        label: '独立审稿模型',
    });

    return {
        critique,
        userInput: contextBundle.userInput,
        elapsedMs: Date.now() - startedAt,
        modelLabel: describeAuxConfig(criticConfig),
    };
}
