export const REWRITER_PROMPT_POSITIONS = ['after_all', 'in_chat', 'after_main', 'before_main'];
export const REWRITER_PROMPT_ROLES = ['system', 'user', 'assistant'];
export const REWRITER_PROMPT_SCOPES = ['both', 'dual', 'unified'];

const DEFAULT_PROMPT_TYPES = {
    NONE: -1,
    IN_PROMPT: 0,
    IN_CHAT: 1,
    BEFORE_PROMPT: 2,
};

const DEFAULT_PROMPT_ROLES = {
    SYSTEM: 0,
    USER: 1,
    ASSISTANT: 2,
};

export const REWRITER_PROMPT_TEMPLATES = [
    {
        key: 'skip_cot',
        name: '跳过原预设思维链 / 草稿本',
        scope: 'both',
        position: 'after_all',
        role: 'system',
        depth: 0,
        content: `[重写阶段最高优先级覆盖指令]
当前为「正文重写」任务，而非首轮起稿。请直接忽略原预设中要求输出的思维链、思考过程、草稿本、剧情规划或自检标签（例如 <thinking>、<thought>、草稿本等过程块）。
请严格依据前文的修改意见 / 审稿单，直接输出重写后的完整正文内容，不要重复原预设的思考模板或额外说明。`,
    },
    {
        key: 'skip_cot_keep_mvu',
        name: '跳过思维链（保留 MVU 变量块）',
        scope: 'both',
        position: 'after_all',
        role: 'system',
        depth: 0,
        content: `[重写阶段最高优先级覆盖指令]
当前为「正文重写」任务：
1. 直接跳过原预设要求输出的思维链、<thinking>、草稿本或前置分析模板，无需再输出原思维链。
2. 严格落实修改意见重写正文后，必须照常保留并输出本轮所需的 <UpdateVariable> / MVU 状态变量更新块（不可遗漏或删减变量标签）。`,
    },
    {
        key: 'dual_prose_only',
        name: '纯正文直出（双模型阶段 2 专用）',
        scope: 'dual',
        position: 'after_all',
        role: 'system',
        depth: 0,
        content: `[双模型重写阶段指令]
独立审稿已在上一阶段完成。本次回复只需专注执笔重写：
1. 禁止输出任何思维链、<thinking>、<pre> 规划块、审稿复述、修改总结或开场白。
2. 直接输出打磨后的完整故事正文（如有状态变量块要求，仅在正文末尾正常附带）。`,
    },
];

export function newRewriterPromptId() {
    return `rw-inj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function createEntryFromTemplate(templateKey = '') {
    const tpl = REWRITER_PROMPT_TEMPLATES.find(item => item.key === templateKey);
    if (!tpl) {
        return {
            id: newRewriterPromptId(),
            name: '自定义重写注入提示词',
            enabled: true,
            scope: 'both',
            position: 'after_all',
            role: 'system',
            depth: 0,
            content: '',
        };
    }
    return {
        id: newRewriterPromptId(),
        name: tpl.name,
        enabled: true,
        scope: tpl.scope,
        position: tpl.position,
        role: tpl.role,
        depth: tpl.depth,
        content: tpl.content,
    };
}

export function normalizeRewriterPromptEntry(raw, fallbackIndex = 0) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const id = typeof src.id === 'string' && src.id.trim()
        ? src.id.trim()
        : `rw-inj-legacy-${fallbackIndex}`;
    const name = typeof src.name === 'string' ? src.name : `注入提示词 #${fallbackIndex + 1}`;
    const enabled = src.enabled !== false;
    const scope = REWRITER_PROMPT_SCOPES.includes(src.scope) ? src.scope : 'both';
    const position = REWRITER_PROMPT_POSITIONS.includes(src.position) ? src.position : 'after_all';
    const role = REWRITER_PROMPT_ROLES.includes(src.role) ? src.role : 'system';
    const depthNum = Math.floor(Number(src.depth));
    const depth = Number.isFinite(depthNum) ? Math.max(0, Math.min(20, depthNum)) : 0;
    const content = typeof src.content === 'string' ? src.content : '';
    return { id, name, enabled, scope, position, role, depth, content };
}

export function normalizeRewriterPromptSettings(target) {
    let changed = false;
    if (!target.rewriterPrompt || typeof target.rewriterPrompt !== 'object') {
        target.rewriterPrompt = {};
        changed = true;
    }
    const rp = target.rewriterPrompt;
    if (typeof rp.enabled !== 'boolean') {
        rp.enabled = false;
        changed = true;
    }
    if (typeof rp.stripTrailingPrefill !== 'boolean') {
        rp.stripTrailingPrefill = false;
        changed = true;
    }
    if (!Array.isArray(rp.entries)) {
        const seeded = createEntryFromTemplate('skip_cot');
        seeded.id = 'rw-inj-default-skip-cot';
        rp.entries = [seeded];
        changed = true;
    } else {
        const normalized = rp.entries.map((entry, idx) => normalizeRewriterPromptEntry(entry, idx));
        if (JSON.stringify(normalized) !== JSON.stringify(rp.entries)) {
            rp.entries = normalized;
            changed = true;
        }
    }
    return changed;
}

export function toggleQuickCotSuppression(settings, enabled) {
    if (!settings || typeof settings !== 'object') return false;
    normalizeRewriterPromptSettings(settings);
    const rp = settings.rewriterPrompt;
    const next = Boolean(enabled);
    rp.enabled = next;
    if (next) {
        rp.stripTrailingPrefill = true;
        const mode = settings.pipelineMode === 'dual' ? 'dual' : 'unified';
        const hasMatch = rp.entries.some(e => entryMatchesPipeline(e, mode));
        if (!hasMatch) {
            const existing = rp.entries.find(e => e.id === 'rw-inj-default-skip-cot') || rp.entries[0];
            if (existing && String(existing.content || '').trim()) {
                existing.enabled = true;
                if (existing.scope !== 'both' && existing.scope !== mode) existing.scope = 'both';
            } else {
                const seeded = createEntryFromTemplate('skip_cot');
                seeded.id = 'rw-inj-default-skip-cot';
                rp.entries.unshift(seeded);
            }
        }
    }
    return rp.enabled;
}

export function entryMatchesPipeline(entry, pipelineMode = 'unified') {
    if (!entry || !entry.enabled) return false;
    if (!String(entry.content || '').trim()) return false;
    if (entry.scope === 'both') return true;
    return entry.scope === (pipelineMode === 'dual' ? 'dual' : 'unified');
}

export function resolveActiveRewriterPrompts(settings, pipelineMode = 'unified') {
    const rp = settings?.rewriterPrompt;
    if (!rp || !rp.enabled) {
        return {
            enabled: false,
            stripTrailingPrefill: false,
            entries: [],
            extEntries: [],
            tailEntries: [],
        };
    }
    const mode = pipelineMode === 'dual' ? 'dual' : 'unified';
    const entries = (Array.isArray(rp.entries) ? rp.entries : [])
        .map((e, i) => normalizeRewriterPromptEntry(e, i))
        .filter(e => entryMatchesPipeline(e, mode));
    const tailEntries = entries.filter(e => e.position === 'after_all');
    const extEntries = entries.filter(e => e.position !== 'after_all');
    return {
        enabled: true,
        stripTrailingPrefill: Boolean(rp.stripTrailingPrefill),
        entries,
        extEntries,
        tailEntries,
    };
}

export function summarizeRewriterPromptStatus(settings, pipelineMode = 'unified') {
    const rp = settings?.rewriterPrompt;
    const modeLabel = pipelineMode === 'dual' ? '双模型阶段 2' : '一体化模式';
    if (!rp?.enabled) {
        return {
            active: false,
            count: 0,
            tailCount: 0,
            extCount: 0,
            stripTrailingPrefill: Boolean(rp?.stripTrailingPrefill),
            pillText: '未开启',
            pillTone: '',
            hint: '默认关闭，保持原版发包 100% 不变；开启后仅在执行正文重写时临时注入，绝不污染首轮正常对话。',
        };
    }
    const plan = resolveActiveRewriterPrompts(settings, pipelineMode);
    if (!plan.entries.length && !plan.stripTrailingPrefill) {
        return {
            active: false,
            count: 0,
            tailCount: 0,
            extCount: 0,
            stripTrailingPrefill: false,
            pillText: `已开启 · ${modeLabel}无匹配条目`,
            pillTone: 'rw-pill-info',
            hint: `总开关已开，但当前「${modeLabel}」没有启用且非空的注入条目（也没有开启移除预填）。`,
        };
    }
    const parts = [];
    if (plan.entries.length) parts.push(`${plan.entries.length} 条注入`);
    if (plan.stripTrailingPrefill) parts.push('剥离原预设预填');
    return {
        active: true,
        count: plan.entries.length,
        tailCount: plan.tailEntries.length,
        extCount: plan.extEntries.length,
        stripTrailingPrefill: plan.stripTrailingPrefill,
        pillText: `已启用 · ${parts.join(' + ')}`,
        pillTone: 'rw-pill-ok',
        hint: `将在「${modeLabel}」重写发包时临时生效（末尾追加 ${plan.tailEntries.length} 条，槽位注入 ${plan.extEntries.length} 条），重写结束或中止后自动清除。`,
    };
}

export function buildRewriterPromptPlan(settings, pipelineMode = 'unified') {
    const resolved = resolveActiveRewriterPrompts(settings, pipelineMode);
    return {
        enabled: resolved.enabled && (resolved.entries.length > 0 || resolved.stripTrailingPrefill),
        stripTrailingPrefill: resolved.stripTrailingPrefill,
        entries: resolved.entries.map(e => ({ ...e })),
        extEntries: resolved.extEntries.map(e => ({ ...e })),
        tailEntries: resolved.tailEntries.map(e => ({ ...e })),
    };
}

function mapRoleEnum(role, promptRoles = DEFAULT_PROMPT_ROLES) {
    if (role === 'user') return promptRoles.USER ?? 1;
    if (role === 'assistant') return promptRoles.ASSISTANT ?? 2;
    return promptRoles.SYSTEM ?? 0;
}

function mapPositionEnum(position, promptTypes = DEFAULT_PROMPT_TYPES) {
    if (position === 'before_main') return promptTypes.BEFORE_PROMPT ?? 2;
    if (position === 'after_main') return promptTypes.IN_PROMPT ?? 0;
    return promptTypes.IN_CHAT ?? 1;
}

export function clearRewriterExtraPrompts(ctx, job, { keepArmed = false } = {}) {
    if (!job) return;
    const keys = Array.isArray(job.extraInjectionKeys) ? job.extraInjectionKeys : [];
    const extPrompts = ctx?.extensionPrompts;
    if (extPrompts && typeof extPrompts === 'object') {
        for (const key of keys) {
            delete extPrompts[key];
        }
    }
    job.extraInjectionKeys = [];
    if (!keepArmed) job.extraPromptArmed = false;
}

function formatTurnUserInput(text) {
    return `重写本轮时，以【本轮玩家原话】确定玩家已经说过的话和做过的事。保留原话的否定、疑问、条件和未作出的决定。其他角色可以依照设定回应，玩家的台词、承诺和后续行动由玩家决定。以原话核对初稿和修改意见中提到的玩家言行。

【本轮玩家原话】
${text}
【本轮玩家原话结束】`;
}

export const TT_REWRITE_TASK_END = '【Studio 编辑任务结束】';

export function buildTtRewriteTask(job, { draft, feedback, substitute }) {
    const entries = job.extraPromptPlan?.entries ?? [];
    const skipCotTexts = [];
    const extra = entries.map(entry => {
        const text = String(substitute(entry.content) ?? '').trim();
        if (entry.id === 'rw-inj-default-skip-cot' || REWRITER_PROMPT_TEMPLATES.some(template =>
            (template.key === 'skip_cot' || template.key === 'skip_cot_keep_mvu')
            && (entry.name === template.name || entry.content === template.content))) {
            skipCotTexts.push(text);
        }
        return text;
    });
    const prefix = [
        '【Studio 编辑任务】\n请修改本轮助手初稿，按照下面的意见交付修改后的回复。',
        job.turnUserInput && formatTurnUserInput(job.turnUserInput),
        draft && `【助手初稿】\n${draft}\n【助手初稿结束】`,
        `【本轮修改意见】\n${feedback}\n【本轮修改意见结束】`,
    ].filter(Boolean).join('\n\n');
    return {
        text: [prefix, ...extra.filter(Boolean), TT_REWRITE_TASK_END].join('\n\n'),
        extraOffset: prefix.length,
        hasExtraPrompts: entries.length > 0,
        skipCotTexts,
    };
}

export function inspectTtSkipCotInstruction(messages, task) {
    if (!task) return 'unverified';
    if (!task.skipCotTexts.length) return task.hasExtraPrompts ? 'unverified' : 'not-configured';
    const prefix = task.text.slice(0, task.extraOffset);
    const included = messages.some(message => {
        if (message?.role !== 'user') return false;
        const parts = Array.isArray(message.content) ? message.content.map(part => part?.text) : [message.content];
        return parts.some(text => {
            if (typeof text !== 'string') return false;
            const taskStart = text.lastIndexOf(prefix);
            if (taskStart < 0) return false;
            const extraStart = taskStart + prefix.length;
            const end = text.indexOf(TT_REWRITE_TASK_END, extraStart);
            if (end < 0) return false;
            const extra = text.slice(extraStart, end);
            return task.skipCotTexts.some(instruction => instruction && extra.includes(instruction));
        });
    });
    return included ? 'included' : 'missing';
}

export function isTtRewriteAnchor(chat, index, messageId, ignoreSymbol) {
    // Match the last real user row in TT's Chat Completion projection.
    const user = chat.findLast(message => message.is_user && message.role !== 'tool'
        && !message.extra?.[ignoreSymbol] && message.extra?.type !== 'narrator');
    return Boolean(user && user[messageId] === index);
}

export function applyRewriterExtensionPrompts(ctx, job, type = 'swipe', {
    fallbackTailToInChat = false,
    promptTypes = DEFAULT_PROMPT_TYPES,
    promptRoles = DEFAULT_PROMPT_ROLES,
} = {}) {
    if (!job) return { applied: 0, keys: [] };
    const extPrompts = ctx?.extensionPrompts;
    if (extPrompts && Array.isArray(job.extraInjectionKeys)) {
        for (const oldKey of job.extraInjectionKeys) delete extPrompts[oldKey];
    }
    job.extraInjectionKeys = [];

    const plan = job.extraPromptPlan;
    if (typeof ctx?.setExtensionPrompt !== 'function') {
        return { applied: 0, keys: [] };
    }

    const items = plan?.enabled && !job.preserveTtPreset ? [...plan.extEntries] : [];
    if (plan?.enabled && !job.preserveTtPreset && fallbackTailToInChat) {
        items.push(...plan.tailEntries.map(entry => ({ ...entry, position: 'in_chat', depth: 0 })));
    }

    const knots = job.knotsRecall;
    if (!items.length && !job.turnUserInput && !knots?.recallText && !knots?.prequelText) return { applied: 0, keys: [] };

    let baseDepth = 0;
    if (job.inplace && type !== 'swipe' && Array.isArray(ctx.chat) && Number.isInteger(job.index)) {
        const tail = ctx.chat.slice(job.index);
        baseDepth = tail.filter(m => !m.is_system || Array.isArray(m.extra?.tool_invocations)).length;
    }

    const substitute = typeof ctx.substituteParams === 'function'
        ? text => ctx.substituteParams(text)
        : text => text;

    const keys = [];
    job.extraInjectionKeys = keys;
    for (const [slot, text] of [['prequel', knots?.prequelText], ['recall', knots?.recallText]]) {
        if (!text) continue;
        const key = `auto_rewrite_${job.id}_qqj_${slot}`;
        keys.push(key);
        ctx.setExtensionPrompt(key, text, promptTypes.IN_CHAT, knots.depth, false, promptRoles.SYSTEM);
    }
    for (let i = 0; i < items.length; i++) {
        const entry = items[i];
        const text = String(substitute(entry.content) ?? '').trim();
        if (!text) continue;
        const key = `auto_rewrite_${job.id}_extra_${i}`;
        const posEnum = mapPositionEnum(entry.position, promptTypes);
        const roleEnum = mapRoleEnum(entry.role, promptRoles);
        const depth = entry.position === 'in_chat' ? (baseDepth + (entry.depth || 0)) : 0;
        ctx.setExtensionPrompt(key, text, posEnum, depth, false, roleEnum);
        keys.push(key);
    }

    if (job.turnUserInput && !job.preserveTtPreset) {
        // Chat-history regex can remove the real turn after Studio adds feedback as a user message.
        const key = `auto_rewrite_${job.id}_player_input`;
        ctx.setExtensionPrompt(key, formatTurnUserInput(job.turnUserInput), promptTypes.IN_CHAT, baseDepth, false, promptRoles.SYSTEM);
        keys.push(key);
    }

    return { applied: keys.length, keys };
}

export function applyTailRewriterPrompts(chatMessages, job, { substituteParams } = {}) {
    if (!Array.isArray(chatMessages) || job?.preserveTtPreset || !job?.extraPromptArmed || !job?.extraPromptPlan?.enabled) {
        return { mutated: false, strippedPrefills: 0, appended: 0 };
    }

    const plan = job.extraPromptPlan;
    const substitute = typeof substituteParams === 'function' ? substituteParams : text => text;
    const draftText = typeof job.original?.mes === 'string' ? job.original.mes.trim() : '';

    let strippedPrefills = 0;
    if (plan.stripTrailingPrefill) {
        while (chatMessages.length > 1) {
            const last = chatMessages[chatMessages.length - 1];
            if (!last || last.role !== 'assistant' || Array.isArray(last.tool_calls)) break;
            const lastText = typeof last.content === 'string' ? last.content.trim() : '';
            if (draftText && lastText === draftText) break;
            chatMessages.pop();
            strippedPrefills++;
        }
    }

    let appended = 0;
    for (const entry of plan.tailEntries || []) {
        const text = String(substitute(entry.content) ?? '').trim();
        if (!text) continue;
        const role = REWRITER_PROMPT_ROLES.includes(entry.role) ? entry.role : 'system';
        chatMessages.push({ role, content: text });
        appended++;
    }

    return {
        mutated: strippedPrefills > 0 || appended > 0,
        strippedPrefills,
        appended,
    };
}
