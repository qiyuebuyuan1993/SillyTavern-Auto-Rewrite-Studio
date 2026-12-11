/**
 * Post-rewrite workflow bridge for Story Oracle (故事神谕).
 *
 * Story Oracle's auto-diagnosis listens to SillyTavern's `MESSAGE_RECEIVED` event
 * and synchronously checks `extensionSettings.storyOracle.autoDiagnoseEnabled`
 * inside `maybePostReply()` before scheduling its post-reply timer.
 *
 * By bracketing `MESSAGE_RECEIVED` with `eventSource.makeFirst` (before) and
 * `eventSource.makeLast` (after), this bridge:
 *   1. Temporarily masks `autoDiagnoseEnabled` to `false` for initial drafts
 *      (1st version) and restores it synchronously right after dispatch — zero
 *      requests, zero toasts, zero disk writes, zero UI flicker.
 *   2. Lets rewritten 2nd-version replies pass through untouched to Story Oracle,
 *      with a temporary safe settle-delay floor so `commitInplace` (and optional
 *      deferred MVU extra-model parsing) always settle before diagnosis reads the floor.
 */

export const STORY_ORACLE_SETTINGS_KEY = 'storyOracle';
const DEFAULT_SAFE_DELAY_MS = 1500;
const MVU_DEFERRED_SAFE_DELAY_MS = 1800;
const FAILSAFE_RESTORE_MS = 15000;

function readStoryOracleSettings(ctx, api = globalThis.StoryOracleAPI) {
    try {
        const fromApi = api?.context?.getSettings?.();
        if (fromApi && typeof fromApi === 'object') return fromApi;
    } catch {
        // Fall back to extensionSettings
    }
    const fromCtx = ctx?.extensionSettings?.[STORY_ORACLE_SETTINGS_KEY];
    return fromCtx && typeof fromCtx === 'object' ? fromCtx : null;
}

export function detectStoryOracleInstalled(ctx, { api = globalThis.StoryOracleAPI, doc = globalThis.document } = {}) {
    if (api && typeof api === 'object') return true;
    if (ctx?.extensionSettings && Object.hasOwn(ctx.extensionSettings, STORY_ORACLE_SETTINGS_KEY)) return true;
    try {
        if (doc && typeof doc.getElementById === 'function' && doc.getElementById('so-window')) return true;
    } catch {
        // Ignore DOM access error
    }
    return false;
}

export function inspectStoryOracleStatus(ctx, { api = globalThis.StoryOracleAPI, doc = globalThis.document } = {}) {
    const loaded = detectStoryOracleInstalled(ctx, { api, doc });
    const soSettings = loaded ? readStoryOracleSettings(ctx, api) : null;
    const autoDiagnoseEnabled = Boolean(soSettings?.autoDiagnoseEnabled);
    const delayMs = Math.max(0, Number(soSettings?.autoDiagnoseDelayMs) || 1200);

    let state = 'no_so';
    let message = '未检测到「故事神谕（Story Oracle）」插件；开启后自动待机。';

    if (loaded) {
        if (!autoDiagnoseEnabled) {
            state = 'need_enable_auto';
            message = '已检测到故事神谕，但它的「每条新回复自动诊断」当前未勾选！请在故事神谕「诊断设置」中保持勾选「每条新回复自动诊断」，配合本开关即可跳过初稿、仅在重写（二版）出稿时自动诊断一次。';
        } else {
            state = 'ready';
            message = '已就绪：已保持故事神谕自动诊断开启；出初稿（一版）时自动静默跳过诊断，仅在重写正文（二版）落楼时放行诊断一次！';
        }
    }

    return {
        loaded,
        autoDiagnoseEnabled,
        delayMs,
        state,
        message,
    };
}

export function createStoryOracleBridge({
    getContext,
    isEnabled,
    isRewritingNow,
    isSingleChat = () => true,
    isMvuDeferred = () => false,
    getApi = () => globalThis.StoryOracleAPI,
} = {}) {
    let installed = false;
    let eventName = '';
    let snapshot = null;
    let failsafeTimer = null;
    const counters = { suppressed: 0, passed: 0 };

    function restore() {
        if (failsafeTimer) {
            clearTimeout(failsafeTimer);
            failsafeTimer = null;
        }
        if (!snapshot) return;
        const snap = snapshot;
        snapshot = null;
        try {
            if (snap.so && typeof snap.so === 'object') {
                if (snap.maskedAuto) {
                    snap.so.autoDiagnoseEnabled = snap.origAuto;
                }
                if (snap.adjustedDelay) {
                    if (snap.hadDelay) snap.so.autoDiagnoseDelayMs = snap.origDelay;
                    else delete snap.so.autoDiagnoseDelayMs;
                }
            }
        } catch (err) {
            console.warn('[Auto Rewrite Studio] Failed restoring Story Oracle flags:', err);
        }
    }

    function beforeMessageReceived(id, type) {
        if (!isEnabled?.()) return;
        if (type === 'first_message' || type === 'quiet') return;

        const ctx = getContext?.();
        if (!ctx || !isSingleChat(ctx)) return;

        const idx = Number(id);
        const msg = Array.isArray(ctx.chat) ? ctx.chat[idx] : null;
        if (!msg || msg.is_user || msg.is_system) return;

        // Restore any stale snapshot defensively only after confirming a new eligible AI event
        restore();

        const so = readStoryOracleSettings(ctx, getApi?.());
        if (!so || so.autoDiagnoseEnabled !== true) return;

        const allowRewrite = Boolean(isRewritingNow?.(idx, type));
        if (!allowRewrite) {
            snapshot = {
                so,
                idx,
                maskedAuto: true,
                origAuto: true,
                adjustedDelay: false,
            };
            so.autoDiagnoseEnabled = false;
            counters.suppressed++;
            failsafeTimer = setTimeout(restore, FAILSAFE_RESTORE_MS);
            return;
        }

        // Rewritten 2nd version: allow Story Oracle auto-diagnosis, ensuring enough settle time
        // for `commitInplace` and optional deferred MVU trigger to kick off first.
        counters.passed++;
        const minDelay = isMvuDeferred?.() ? MVU_DEFERRED_SAFE_DELAY_MS : DEFAULT_SAFE_DELAY_MS;
        const hadDelay = Object.hasOwn(so, 'autoDiagnoseDelayMs');
        const currentDelay = Number(so.autoDiagnoseDelayMs);
        const effectiveDelay = Number.isFinite(currentDelay) && currentDelay > 0 ? currentDelay : 1200;
        if (effectiveDelay < minDelay) {
            snapshot = {
                so,
                idx,
                maskedAuto: false,
                adjustedDelay: true,
                hadDelay,
                origDelay: so.autoDiagnoseDelayMs,
            };
            so.autoDiagnoseDelayMs = minDelay;
            failsafeTimer = setTimeout(restore, FAILSAFE_RESTORE_MS);
        }
    }

    function afterMessageReceived(id, type) {
        if (!snapshot) return;
        if (type === 'first_message' || type === 'quiet') return;
        if (id !== undefined && snapshot.idx !== undefined && Number(id) !== snapshot.idx) return;
        restore();
    }

    function ensureOrder(ctx = getContext?.()) {
        if (!installed || !ctx?.eventSource || !eventName) return;
        const es = ctx.eventSource;
        if (typeof es.makeFirst === 'function' && typeof es.makeLast === 'function') {
            es.makeFirst(eventName, beforeMessageReceived);
            es.makeLast(eventName, afterMessageReceived);
        }
    }

    function install(ctx = getContext?.()) {
        if (installed || !ctx?.eventSource) return;
        eventName = ctx.eventTypes?.MESSAGE_RECEIVED || 'message_received';
        const es = ctx.eventSource;
        if (typeof es.makeFirst === 'function' && typeof es.makeLast === 'function') {
            es.makeFirst(eventName, beforeMessageReceived);
            es.makeLast(eventName, afterMessageReceived);
        } else if (typeof es.on === 'function') {
            es.on(eventName, beforeMessageReceived);
            es.on(eventName, afterMessageReceived);
        }
        installed = true;
    }

    function dispose(ctx = getContext?.()) {
        restore();
        if (!installed) return;
        const es = ctx?.eventSource;
        if (es && typeof es.removeListener === 'function' && eventName) {
            es.removeListener(eventName, beforeMessageReceived);
            es.removeListener(eventName, afterMessageReceived);
        }
        installed = false;
        eventName = '';
    }

    return {
        install,
        ensureOrder,
        dispose,
        restore,
        getStats: () => ({ ...counters }),
    };
}
