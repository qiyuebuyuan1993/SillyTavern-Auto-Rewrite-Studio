const EVENT_LIMIT = 40;
const GENERATION_TYPES = ['normal', 'swipe', 'regenerate', 'continue', 'quiet', 'impersonate'];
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

export function createStudioDiagnostics() {
    let events = [];
    return {
        record(event, details = {}) {
            const entry = { event, ...details };
            const previous = events.at(-1);
            if (previous && JSON.stringify(previous.entry) === JSON.stringify(entry)) return;
            events.push({ at: Date.now(), entry });
            if (events.length > EVENT_LIMIT) events.shift();
        },
        list: () => events.map(({ at, entry }) => ({ at, ...entry })),
        reset: () => { events = []; },
    };
}
