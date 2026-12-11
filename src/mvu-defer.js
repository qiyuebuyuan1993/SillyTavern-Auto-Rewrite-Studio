const MVU_FIELDS = ['initialized_lorebooks', 'stat_data', 'schema', 'display_data', 'delta_data'];
export const MVU_RETRY_BUTTON_NAMES = ['重试额外模型解析', 'Retry extra-model parsing'];

function activeSlot(message) {
    if (!message || typeof message !== 'object') return null;
    return message.variables?.[message.swipe_id ?? 0] ?? null;
}

export function isMvuFloorData(data) {
    return Boolean(data && typeof data === 'object' && data.stat_data != null && data.schema != null);
}

function pickMvuFields(data) {
    const out = {};
    for (const field of MVU_FIELDS) {
        if (data && Object.hasOwn(data, field)) {
            out[field] = structuredClone(data[field]);
        }
    }
    return out;
}

/**
 * Finds MVU's official script button event ID for "重试额外模型解析" via Tavern Helper.
 */
export function findMvuRetryButtonId(tavernHelper = globalThis.TavernHelper) {
    try {
        const map = tavernHelper?.getAllEnabledScriptButtons?.();
        if (!map || typeof map !== 'object') return '';
        for (const buttons of Object.values(map)) {
            if (!Array.isArray(buttons)) continue;
            for (const btn of buttons) {
                if (btn && MVU_RETRY_BUTTON_NAMES.includes(String(btn.button_name || '').trim()) && btn.button_id) {
                    return String(btn.button_id);
                }
            }
        }
    } catch {
        // ignore TavernHelper probe failure
    }
    return '';
}

/**
 * Inspects current MVU extra-model configuration and readiness for deferred parsing.
 */
export function inspectMvuExtraStatus(ctx, { mvu = globalThis.Mvu, tavernHelper = globalThis.TavernHelper } = {}) {
    const loaded = Boolean(mvu);
    const mvuSettings = ctx?.extensionSettings?.mvu_settings || null;
    const updateMode = String(mvuSettings?.['更新方式'] || '');
    const isExtraMode = updateMode === '额外模型解析';
    const autoRequest = mvuSettings?.['额外模型解析配置']?.['启用自动请求'];
    const autoRequestEnabled = autoRequest !== false;
    const retryButtonId = findMvuRetryButtonId(tavernHelper);

    let state = 'no_mvu';
    let message = '未检测到 MVU 框架（开启后自动待机，不影响普通聊天）';
    if (loaded) {
        if (!isExtraMode) {
            state = 'inline_mode';
            message = `当前 MVU 更新方式为「${updateMode || '随AI输出'}」，变量随正文直接解析，本选项自动待机不介入。`;
        } else if (autoRequestEnabled) {
            state = 'need_disable_auto';
            message = '检测到 MVU 已选「额外模型解析」，但 MVU 内的「启用自动请求」仍开着！请先去 MVU 设置关闭「启用自动请求」，即可实现首稿零请求、重写完自动触发一次解析。';
        } else if (!retryButtonId) {
            state = 'no_button';
            message = '检测到 MVU 已选「额外模型解析」且已关闭自动请求，但未找到「重试额外模型解析」脚本按钮（请确认 MVU 脚本已启用）。重写时仍会自动跳过初稿校验，完成后需手动点 MVU 解析。';
        } else {
            state = 'ready';
            message = '已就绪：首轮初稿将跳过 MVU 额外模型请求，待重写正文完成后自动触发一次 MVU 额外模型解析！';
        }
    }

    return {
        loaded,
        updateMode,
        isExtraMode,
        autoRequestEnabled,
        retryButtonId,
        state,
        message,
    };
}

/**
 * Finds the nearest valid MVU baseline snapshot prior to `targetIndex`.
 */
export function findMvuBaselineBefore(chat, targetIndex) {
    if (!Array.isArray(chat)) return null;
    const end = Number.isInteger(targetIndex) ? Math.min(targetIndex, chat.length) : chat.length;
    for (let i = end - 1; i >= 0; i--) {
        const slot = activeSlot(chat[i]);
        if (isMvuFloorData(slot)) return pickMvuFields(slot);
    }
    return null;
}

/**
 * When deferred MVU extra-model parsing is enabled and MVU skipped the initial draft
 * (so `draft.variables[swipeId]` has no MVU snapshot yet), temporarily seeds the draft's
 * slot with the pre-turn baseline so untouched `mvu-compat.js::prepareMvu()` can proceed.
 */
export function prepareDeferredMvuForJob(ctx, job, { mvu = globalThis.Mvu } = {}) {
    if (!ctx || !job?.source || !mvu) return { active: false, seeded: false };
    const status = inspectMvuExtraStatus(ctx, { mvu });
    if (!status.isExtraMode) return { active: false, seeded: false };

    const current = activeSlot(job.source);
    if (isMvuFloorData(current)) {
        // Draft already has MVU data (e.g. user re-rewriting a floor that was already parsed).
        // Still mark active when autoRequest is disabled so Rewrite 2 gets parsed automatically.
        return { active: !status.autoRequestEnabled, seeded: false };
    }

    const baseline = findMvuBaselineBefore(ctx.chat, job.index);
    if (!baseline) return { active: false, seeded: false };

    const swipeId = job.source.swipe_id ?? 0;
    const hadVariablesArray = Array.isArray(job.source.variables);
    const prevSlotClone = hadVariablesArray && job.source.variables[swipeId] !== undefined
        ? structuredClone(job.source.variables[swipeId])
        : undefined;

    job.source.variables ??= [];
    job.source.variables[swipeId] = {
        ...(job.source.variables[swipeId] && typeof job.source.variables[swipeId] === 'object' ? job.source.variables[swipeId] : {}),
        ...baseline,
    };

    return {
        active: !status.autoRequestEnabled,
        seeded: true,
        rollbackInfo: { swipeId, hadVariablesArray, prevSlotClone },
    };
}

/**
 * Restores a draft's original empty variables slot if a deferred-MVU rewrite fails or is cancelled.
 */
export function rollbackDeferredMvuSeed(source, rollbackInfo) {
    if (!source || !rollbackInfo) return;
    const { swipeId, hadVariablesArray, prevSlotClone } = rollbackInfo;
    if (!hadVariablesArray) {
        delete source.variables;
        return;
    }
    if (Array.isArray(source.variables)) {
        if (prevSlotClone === undefined) {
            source.variables[swipeId] = {};
        } else {
            source.variables[swipeId] = structuredClone(prevSlotClone);
        }
    }
}

/**
 * Triggers MVU's official "重试额外模型解析" script button once after the final rewritten floor commits.
 */
export async function triggerMvuExtraAnalysis(ctx, { tavernHelper = globalThis.TavernHelper } = {}) {
    const buttonId = findMvuRetryButtonId(tavernHelper);
    if (!buttonId) {
        return { triggered: false, reason: '未找到 MVU「重试额外模型解析」脚本按钮' };
    }
    if (typeof ctx?.eventSource?.emit !== 'function') {
        return { triggered: false, reason: '酒馆 eventSource 不可用' };
    }
    await ctx.eventSource.emit(buttonId);
    return { triggered: true, buttonId };
}
