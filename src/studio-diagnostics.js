const EVENT_LIMIT = 40;
export const TT_QUEUE_SAMPLE_MS = 100;
const TT_REQUEST_INDEX_WAIT_MS = 1000;
const TIMING_NUMBERS = ['startedAt', 'finishedAt', 'runMs', 'floor',
    'inputThroughFloor', 'attempts', 'attemptStartedAt', 'attemptEndedAt'];
const TIMING_LABELS = ['operation', 'phase', 'source', 'generationType', 'outcome'];
const SAVE_FIELD_LIMIT = 12;
const SAVE_FIELD_NAMES = new Set([
    'mes', 'is_user', 'is_system', 'name', 'role', 'title', 'force_avatar', 'send_date', 'gen_started', 'gen_finished',
    'swipes', 'swipe_id', 'swipe_info', 'extra', 'display_text', 'reasoning', 'reasoning_signature', 'reasoning_duration',
    'token_count', 'api', 'model', 'image', 'image_swipes', 'media', 'tool_invocations',
    'variables', 'stat_data', 'display_data', 'extensions', 'tainted', 'integrity', 'lastInContextMessageId',
    'memory', 'qianqianjie', 'qqj_v3_recall_receipt', 'auto_rewrite_revision',
    'id', 'sourceSwipe', 'originalSwipe', 'rewrittenSwipe',
    '__blai_diff_branch_meta', 'originalMes', 'aiMes', 'programMes', 'reverted', 'aiUnchanged', 'message',
]);
const GENERATION_TYPES = ['normal', 'swipe', 'regenerate', 'continue', 'quiet', 'impersonate'];
const MESSAGE_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool', 'function']);
const STATUS_PREFIXES = [
    ['重写稿已收到 · 千千结', 'waiting-memory-to-save'],
    ['重写稿已收到 · 等待千千结', 'waiting-memory-to-save'],
    ['千千结', 'waiting-memory'],
    ['等待千千结', 'waiting-memory'],
    ['正在保存聊天', 'waiting-chat-save'],
    ['等待酒馆完成首轮生成', 'waiting-host-generation'],
    ['等待其他插件完成消息写入', 'waiting-plugin-write'],
    ['正在切换回复版本', 'waiting-swipe'],
    ['正在编辑消息', 'waiting-edit'],
    ['正在生成', 'waiting-host-generation'],
    ['正在完成回复收尾', 'waiting-host-generation'],
    ['正在解析 MVU', 'waiting-mvu'],
    ['等待 MVU', 'waiting-mvu'],
    ['正在整理重写稿的 MVU', 'waiting-mvu'],
    ['阶段 1/2 独立审稿', 'critic'],
    ['等待确认审稿意见', 'critic-confirmation'],
    ['已加载保存的审稿意见', 'critic-reused'],
    ['阶段 2/2 准备重写', 'preparing'],
    ['正在准备重写', 'preparing'],
    ['阶段 2/2 正在重写', 'rewriting'],
    ['正在自动重写', 'rewriting'],
    ['正在重写', 'rewriting'],
    ['正文已收到', 'reply-received'],
    ['正在保存重写稿', 'saving'],
    ['当前没有生效的修改意见', 'missing-feedback'],
    ['无法加载当前楼层', 'swipes-unavailable'],
    ['未能确认初稿已保存', 'draft-save-failed'],
    ['回复版本已保留，保存或界面更新未完成', 'finalize-failed'],
    ['重写未完成', 'failed'],
    ['重写正文仅', 'rewrite-too-short'],
    ['无法核对初稿或重写稿', 'rewrite-length-unknown'],
    ['收到的正文与保存内容不一致', 'reply-changed'],
    ['初稿已恢复至楼层', 'draft-restored'],
    ['已由其他生成流程接管', 'taken-over'],
    ['已取消', 'cancelled'],
    ['重写已取消', 'cancelled'],
    ['已停止', 'stopped'],
    ['上下文已切换', 'context-changed'],
    ['自动重写已关闭', 'auto-disabled'],
    ['重写已完成', 'finished'],
    ['双模型审校重写已完成', 'finished'],
    ['已复用保存的审稿意见完成重写', 'finished'],
    ['等待下一次生成', 'idle'],
];

const present = value => typeof value === 'string' && Boolean(value.trim());
const pageNumber = value => Number.isInteger(value) && value >= 0 ? value + 1 : null;

export function describeStudioStatus(status) {
    return STATUS_PREFIXES.find(([prefix]) => status?.startsWith?.(prefix))?.[1] ?? null;
}

export function describeStudioError(error) {
    const message = typeof error?.message === 'string' ? error.message : '';
    const httpInMessage = message.match(/\bHTTP\s+([45]\d{2})\b/i)?.[1];
    const numeric = Number(error?.status || error?.statusCode || httpInMessage || 0);
    const status = Number.isInteger(numeric) && numeric >= 400 && numeric < 600 ? numeric : null;
    let kind = 'error';
    if (error?.name === 'AbortError' || /^(?:已取消|重写已取消|.*?已取消)$/.test(message)) kind = 'cancelled';
    else if (error?.name === 'TimeoutError' || /超时|timed?\s*out/i.test(message)) kind = 'timeout';
    else if (status) kind = 'http';
    else if (error?.name === 'TypeError' && /fetch|network|load failed/i.test(message)) kind = 'network';
    else if (/空内容|未收到可用|没有可用/.test(message)) kind = 'empty-response';
    else if (/已删除，请重新选择|请填写|配置不完整|需要将主对话设为/.test(message)) kind = 'configuration';
    else if (/新草稿或附件/.test(message)) kind = 'composer';
    else if (/聊天已变化|回复已变化/.test(message)) kind = 'target-changed';
    return { kind, ...(status ? { httpStatus: status } : {}) };
}

export function describeStudioGeneration(type) {
    return GENERATION_TYPES.includes(type) ? type : type == null || type === '' ? 'normal' : 'other';
}

export function readStudioFloorDiagnostic(message, floorIndex, revisionKey) {
    if (!message || message.is_user || message.is_system) return null;
    const swipeCount = message.swipes?.length || message.swipe_info?.length || 1;
    const current = Number.isInteger(message.swipe_id) ? message.swipe_id : 0;
    const pages = Array.from({ length: Math.min(swipeCount, EVENT_LIMIT) }, (_, index) => {
        const revision = message.swipe_info?.[index]?.extra?.[revisionKey]
            ?? (index === current ? message.extra?.[revisionKey] : null);
        const revisionId = /^rewrite-[a-z0-9]{1,32}-[a-z0-9]{1,32}$/i.test(revision?.id ?? '') ? revision.id : null;
        return {
            page: index + 1,
            revisionId,
            recordedPage: revisionId ? pageNumber(revision.rewrittenSwipe) : null,
            sourcePage: revisionId ? pageNumber(revision.sourceSwipe) : null,
        };
    });
    return { floor: floorIndex, swipeCount, currentPage: pageNumber(current), swipesLoaded: !message.tt_swipe_cold, pages };
}

export function describeStudioConfig(settings) {
    const rewriter = settings.rewriterApiPresets?.find(preset => preset?.id === settings.rewriterApiPresetId);
    const apiFields = config => ({
        urlConfigured: present(config?.url),
        keyConfigured: present(config?.key),
        modelConfigured: present(config?.model),
    });
    const auxiliary = config => ({
        mode: ['same_as_main', 'same_as_critic', 'connection_profile', 'custom_openai'].includes(config?.apiMode) ? config.apiMode : null,
        profileSelected: present(config?.profileId),
        ...apiFields(config?.customApi),
    });
    return {
        mode: settings.ui?.experienceMode === 'easy' ? 'easy' : 'pro',
        pipeline: settings.pipelineMode === 'dual' ? 'dual' : 'unified',
        autoRewrite: Boolean(settings.auto),
        removeDraft: Boolean(settings.removeDraftAfterAutoRewrite),
        removeManualDraft: Boolean(settings.removeDraftAfterManualRewrite),
        showMessageBar: settings.ui?.showMessageBar !== false,
        rewriter: {
            route: present(settings.rewriterApiPresetId) ? 'plugin-preset' : present(settings.profileId) ? 'host-profile' : 'host',
            presetFound: Boolean(rewriter),
            chatPresetSelected: present(settings.rewriterPreset),
            modelOverride: present(settings.model),
            ...apiFields(rewriter),
        },
        critic: auxiliary(settings.critic),
        analyzer: auxiliary(settings.analyzer),
        deferred: {
            mvu: Boolean(settings.deferMvuExtraAnalysis),
            database: Boolean(settings.deferDatabaseUpdate),
            storyOracle: Boolean(settings.deferStoryOracleDiagnose),
        },
    };
}

function readTtPresetEntries(manager, type) {
    if (!manager?.activeCharacter || typeof manager.getPromptOrderForCharacter !== 'function'
        || typeof manager.getPromptById !== 'function' || typeof manager.shouldTrigger !== 'function') return null;
    return manager.getPromptOrderForCharacter(manager.activeCharacter).map(({ identifier, enabled }) => {
        const prompt = manager.getPromptById(identifier);
        return JSON.stringify([identifier, Boolean(enabled), Boolean(prompt),
            Boolean(prompt && enabled && manager.shouldTrigger(prompt, type)),
            prompt?.role, prompt?.position, prompt?.injection_position, prompt?.injection_depth,
            prompt?.injection_order, prompt?.attach_role, prompt?.attach_index, prompt?.attach_side]);
    });
}

function readTtTrailingPrefill(data) {
    const tail = data.messages.at(-1);
    const parameter = data.assistant_prefill ?? '';
    if (tail?.role !== 'assistant') return [parameter, false];
    const content = tail.content;
    if (!Array.isArray(content)) return [parameter, true, tail.reasoning_content ?? '', content ?? ''];
    if (content.some(part => part?.type !== 'text' || typeof part.text !== 'string')) return null;
    return [parameter, true, tail.reasoning_content ?? '', ...content.map(part => part.text)];
}

// Only the comparison is exported in diagnostics. The draft prefill is held in memory for this turn.
export function readTtRequestStructure(data, manager) {
    return {
        presetEntries: readTtPresetEntries(manager, data.type),
        messageRoleOrder: data.messages.map(message => message?.role),
        trailingPrefill: readTtTrailingPrefill(data),
    };
}

function compareTtMessageRoles(before, after) {
    if (!before || !after) return { messageRoleOrder: 'unverified' };
    const sharedLength = Math.min(before.length, after.length);
    let index = 0;
    while (index < sharedLength && before[index] === after[index]) index++;
    if (index === before.length && index === after.length) return { messageRoleOrder: 'unchanged' };

    const roleAt = roles => {
        if (index >= roles.length) return null;
        return MESSAGE_ROLES.has(roles[index]) ? roles[index] : 'other';
    };
    return {
        messageRoleOrder: 'changed',
        messageRoleDifference: {
            position: index + 1,
            beforeRole: roleAt(before),
            afterRole: roleAt(after),
            beforeCount: before.length,
            afterCount: after.length,
        },
    };
}

export function compareTtRequestStructure(draft, rewrite) {
    const compare = (before, after) => {
        if (!before || !after) return 'unverified';
        return before.length === after.length && before.every((value, index) => value === after[index])
            ? 'unchanged' : 'changed';
    };
    return {
        reference: draft ? 'same-turn-draft' : 'unavailable',
        presetEntries: compare(draft?.presetEntries, rewrite?.presetEntries),
        ...compareTtMessageRoles(draft?.messageRoleOrder, rewrite?.messageRoleOrder),
        trailingPrefill: compare(draft?.trailingPrefill, rewrite?.trailingPrefill),
    };
}

export function describeSavedFieldChanges(before, after) {
    if (before === after) return [];
    const fields = [];
    const add = (path, change) => {
        if (fields.length >= SAVE_FIELD_LIMIT) {
            if (fields.length === SAVE_FIELD_LIMIT) fields.push({ path: '$', change: 'more-fields' });
        } else if (!fields.some(field => field.path === path && field.change === change)) {
            fields.push({ path, change });
        }
    };
    const inspect = (left, right, path = '$', depth = 0) => {
        if (left === right || fields.length > SAVE_FIELD_LIMIT) return;
        if (!left || !right || typeof left !== 'object' || typeof right !== 'object'
            || Array.isArray(left) !== Array.isArray(right) || depth >= 5) {
            if (JSON.stringify(left) !== JSON.stringify(right)) {
                add(path, left === undefined ? 'added' : right === undefined ? 'removed' : 'changed');
            }
            return;
        }
        const oldKeys = Object.keys(left);
        const newKeys = Object.keys(right);
        const previousCount = fields.length;
        for (const key of new Set([...oldKeys, ...newKeys])) {
            if (fields.length > SAVE_FIELD_LIMIT) break;
            const oldValue = Object.hasOwn(left, key) ? left[key] : undefined;
            const newValue = Object.hasOwn(right, key) ? right[key] : undefined;
            if (Array.isArray(left)) inspect(oldValue, newValue, `${path}[${key}]`, depth + 1);
            else if (path.endsWith('.__blai_diff_branch_meta') && /^swipe:\d{1,6}$/.test(key)) {
                inspect(oldValue, newValue, `${path}[${JSON.stringify(key)}]`, depth + 1);
            } else if (SAVE_FIELD_NAMES.has(key)) inspect(oldValue, newValue, `${path}.${key}`, depth + 1);
            // Dynamic keys (for example memory names) can contain private text.
            else if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) add(`${path}.<field>`, 'changed');
        }
        if (fields.length === previousCount && oldKeys.length === newKeys.length
            && oldKeys.every(key => Object.hasOwn(right, key))
            && oldKeys.some((key, index) => key !== newKeys[index])) add(path, 'field-order');
    };
    inspect(before === undefined ? undefined : JSON.parse(before), after === undefined ? undefined : JSON.parse(after));
    return fields.length ? fields : [{ path: '$', change: 'changed' }];
}

export function createStudioDiagnostics(eventLimit = EVENT_LIMIT) {
    let events = [];
    let droppedEvents = 0;
    return {
        record(event, details = {}, at = Date.now()) {
            const entry = { event, ...details };
            const previous = events.at(-1);
            if (previous && JSON.stringify(previous.entry) === JSON.stringify(entry)) return;
            events.push({ at, entry });
            if (events.length > eventLimit) {
                events.shift();
                droppedEvents += 1;
            }
        },
        list: () => events.map(({ at, entry }) => ({ at, ...entry })),
        dropped: () => droppedEvents,
        reset: () => { events = []; droppedEvents = 0; },
    };
}

export function readTimingFields(detail) {
    const safe = {};
    for (const name of TIMING_NUMBERS) {
        if (Number.isSafeInteger(detail?.[name]) && detail[name] >= 0) safe[name] = detail[name];
    }
    for (const name of TIMING_LABELS) {
        if (typeof detail?.[name] === 'string' && /^[\w.:-]{1,100}$/.test(detail[name])) safe[name] = detail[name];
    }
    return safe;
}

// Record busy intervals from the queue flag exposed by stock TT.
export function createTtSaveQueueObserver({ readBusy, isActive, record }) {
    let timer;
    let wasBusy;
    let busySince;

    function stop() {
        clearInterval(timer);
        timer = undefined;
        wasBusy = undefined;
        busySince = undefined;
    }

    function sample() {
        if (timer === undefined) return;
        const busy = Boolean(readBusy());
        if (busy !== wasBusy) {
            const at = Date.now();
            if (busy) {
                busySince = at;
                record({ phase: 'busy', startedAt: at, ...(wasBusy === undefined ? { alreadyBusy: true } : {}) }, at);
            } else {
                record({ phase: 'idle', ...(busySince === undefined ? {} : {
                    startedAt: busySince, finishedAt: at, runMs: at - busySince,
                }) }, at);
                busySince = undefined;
            }
            wasBusy = busy;
        }
        if (!busy && !isActive()) stop();
    }

    return {
        start() {
            if (timer === undefined) timer = setInterval(sample, TT_QUEUE_SAMPLE_MS);
            sample();
        },
        sample,
        stop,
    };
}

export async function readTtRequestTimings(logs, fromAt, throughAt) {
    if (!Number.isSafeInteger(fromAt)) return { status: 'no-window' };
    if (typeof logs?.index !== 'function') return { status: 'unavailable', fromAt, throughAt };
    let timeout;
    try {
        const entries = await Promise.race([
            logs.index({ limit: 128 }),
            new Promise(resolve => { timeout = setTimeout(() => resolve(undefined), TT_REQUEST_INDEX_WAIT_MS); }),
        ]);
        if (entries === undefined) return { status: 'timed-out', fromAt, throughAt };
        const requests = entries.flatMap(entry => {
            const { id, timestampMs, durationMs, source, ok, stream } = entry;
            if (!Number.isSafeInteger(timestampMs) || !Number.isSafeInteger(durationMs) || durationMs < 0) return [];
            const finishedAt = timestampMs + durationMs;
            if (finishedAt > throughAt || finishedAt < fromAt) return [];
            return [{
                id: Number.isSafeInteger(id) ? id : undefined,
                startedAt: timestampMs, finishedAt, durationMs,
                source: typeof source === 'string' && /^[a-z][a-z0-9_-]{0,31}$/i.test(source) ? source : undefined,
                ok: typeof ok === 'boolean' ? ok : undefined,
                stream: typeof stream === 'boolean' ? stream : undefined,
            }];
        }).sort((left, right) => left.startedAt - right.startedAt);
        return { status: 'observed', fromAt, throughAt, requests };
    } catch {
        return { status: 'read-failed', fromAt, throughAt };
    } finally {
        clearTimeout(timeout);
    }
}
