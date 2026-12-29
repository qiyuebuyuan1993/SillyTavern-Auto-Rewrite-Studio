import * as core from '../../../../script.js';
import { getContext } from '../../../extensions.js';
import { getPresetManager } from '../../../preset-manager.js';
import * as chatCompletion from '../../../openai.js';
import * as promptManagerTypes from '../../../PromptManager.js';
import { IGNORE_SYMBOL, SWIPE_STATE } from '../../../constants.js';
import { hasPendingFileAttachment } from '../../../chats.js';
import { getRegexedString, regex_placement } from '../../regex/engine.js';
import { createWorkbenchUI } from './src/workbench-ui.js';
import { createModelRouting, ttAgentRequiresTransportRewrite } from './model-routing.js';
import { normalizeEntry, ensureFeedbackLibrary, composedFeedback, rebindCharacter, rebindPreset } from './feedback-library.js';
import { backgroundDelay, createBackgroundScheduler, disposeBackgroundDelays } from './background-scheduler.js';
import { mvuBusy, mvuFeedback, prepareMvu, resetMvuFeedback, finishMvu, syncMvuChat, waitMvuWindow } from './mvu-compat.js';
import { canRewriteInplace, prepareInplace, generateInplace, commitInplace, restoreInplace,
    recoverInplace, ownsInplace, updateInplacePrompts, clearInplacePrompts, getInplaceReply, rememberStoppedInplace,
    waitForPendingTtSave } from './inplace-rewrite.js';
import { REVISION, TEMP, remember, collapse, restore, recover, markStaging, liveReply, showStaging, versionLink, jumpVersion,
    ownsTail, rememberStoppedFallback, revisionForSwipe, clearInheritedRevisions, draftBackups, restoreDraftPage } from './revisions.js';
import { DEFAULT_CRITIC_SYSTEM_PROMPT, DEFAULT_DUAL_HANDOFF_TEMPLATE, buildRewriteInstructionFromCritique, findTurnUserInput, runCriticStage, rewriteProseLength } from './src/critic-engine.js';
import {
    deleteCritiqueCache,
    getCritiqueCache,
    markCritiqueStage2Result,
    saveCritiqueCache,
    updateCritiqueCacheText,
} from './src/critic-cache.js';
import { createStaleStreamGuard, rewriteResponseError } from './src/stream-guard.js';
import {
    inspectMvuExtraStatus,
    prepareDeferredMvuForJob,
    rollbackDeferredMvuSeed,
    triggerMvuExtraAnalysis,
} from './src/mvu-defer.js';
import {
    inspectDatabaseUpdateStatus,
    triggerDatabaseUpdate,
} from './src/database-defer.js';
import {
    createStoryOracleBridge,
    inspectStoryOracleStatus,
} from './src/story-oracle-defer.js';
import {
    applyRewriterExtensionPrompts,
    applyTailRewriterPrompts,
    buildRewriterPromptPlan,
    clearRewriterExtraPrompts,
    inspectTtSkipCotInstruction,
    isTtRewriteAnchor,
    normalizeRewriterPromptSettings,
    TT_REWRITE_TASK_END,
} from './src/rewriter-prompt.js';
import { createPresetRouting } from './src/preset-routing.js';
import { describeAuxConfig } from './src/aux-api.js';
import { normalizeChatBarMode } from './src/ui-helpers.js';
import {
    compareTtRequestStructure,
    createStudioDiagnostics,
    createTtSaveQueueObserver,
    readTtRequestStructure,
    readTtRequestTimings,
    readTimingFields,
    TT_QUEUE_SAMPLE_MS,
    describeStudioConfig,
    describeStudioError,
    describeStudioGeneration,
    describeStudioStatus,
    readStudioFloorDiagnostic,
} from './src/studio-diagnostics.js';
import { CURRENT_VERSION } from './src/updater.js';
import {
    DEFAULT_FEEDBACK,
    DEFAULT_FEEDBACK_NAME,
    EXTENDED_FEEDBACK,
    EXTENDED_FEEDBACK_NAME,
    ensureBuiltinFeedbackPresets,
} from './src/builtin-prompts.js';

const KEY = 'rewrite_writer';
const STUDIO_RUNTIME = Symbol.for('st.auto-rewrite-studio.runtime');
const LEGACY_RUNTIME = Symbol.for('st.auto-rewrite.standalone');
const LEGACY_FEEDBACK_SIGNATURE = '先谈谈你的分析，1500字左右，使用<pre>...<pre> 标签包裹';

let installed = false;
let ui;
let cycle;
let normalRewriteCseHold;
let lastRecordedKnotsBlocker;
let pending;
let starting;
let restoringDraft = false;
let running;
let scheduler;
let storyOracleBridge;
let sequence = 0;
let mvuReadyAt = 0;
let status = '等待下一次生成';
let diagnosticStatus = 'idle';
let observedTtGeneration;
let observedKnotsWrite = false;
const diagnostics = createStudioDiagnostics(512);
const ttSaveQueue = createTtSaveQueueObserver({
    readBusy: () => core.isChatSaving,
    isActive: () => Boolean(observedTtGeneration || pending || starting || running || observedKnotsWrite),
    record: (details, at) => diagnostics.record('tt-save-queue', details, at),
});
const subscriptions = [];
const registeredCommands = [];
const deferredTimers = new Set();
const quickDrafts = new Map();

function scheduleDeferredTask(fn, delayMs) {
    const id = setTimeout(() => {
        deferredTimers.delete(id);
        fn();
    }, delayMs);
    deferredTimers.add(id);
    return id;
}

function clearDeferredTimers() {
    for (const id of deferredTimers) clearTimeout(id);
    deferredTimers.clear();
}
const routing = createModelRouting();
const presetRouting = createPresetRouting({
    getContext,
    getPresetManager,
    settingsToUpdate: chatCompletion.settingsToUpdate,
    getPromptManager: () => chatCompletion.promptManager,
});
const streamGuard = createStaleStreamGuard();

function defaultAuxCustomApi(temp = 0.5) {
    return {
        url: '',
        key: '',
        model: '',
        temperature: temp,
        maxTokens: 4096,
        timeoutSec: 120,
        stream: false,
        reasoningEffort: '',
        excludeParams: '',
    };
}

function getQuickDraft(key = chatKey()) {
    let draft = quickDrafts.get(key);
    if (!draft) {
        draft = { text: '', mode: 'append', open: false };
        quickDrafts.set(key, draft);
    }
    return draft;
}

function updateQuickDraft(patch = {}) {
    const draft = getQuickDraft();
    if (typeof patch.text === 'string') draft.text = patch.text;
    if (patch.mode === 'append' || patch.mode === 'replace') draft.mode = patch.mode;
    if (typeof patch.open === 'boolean') draft.open = patch.open;
    ui?.refresh();
}

export function normalizeSettings(raw) {
    const target = raw && typeof raw === 'object' ? raw : {};
    let changed = false;

    if (typeof target.auto !== 'boolean') { target.auto = false; changed = true; }
    if (typeof target.removeDraftAfterAutoRewrite !== 'boolean') { target.removeDraftAfterAutoRewrite = false; changed = true; }
    if (typeof target.removeDraftAfterManualRewrite !== 'boolean') { target.removeDraftAfterManualRewrite = false; changed = true; }
    if (typeof target.feedback !== 'string' || !target.feedback.trim()) {
        target.feedback = DEFAULT_FEEDBACK;
        changed = true;
    }
    if (typeof target.profileId !== 'string') { target.profileId = ''; changed = true; }
    if (typeof target.model !== 'string') { target.model = ''; changed = true; }
    if (typeof target.rewriterApiPresetId !== 'string') { target.rewriterApiPresetId = ''; changed = true; }
    if (!Array.isArray(target.rewriterApiPresets)) { target.rewriterApiPresets = []; changed = true; }
    if (typeof target.rewriterPreset !== 'string') { target.rewriterPreset = ''; changed = true; }
    if (typeof target.rewriterPresetPromptsOnly !== 'boolean') { target.rewriterPresetPromptsOnly = false; changed = true; }

    if (ensureFeedbackLibrary(target, target.feedback === DEFAULT_FEEDBACK ? DEFAULT_FEEDBACK_NAME : undefined)) {
        changed = true;
    }

    for (const entry of target.feedbackEntries ?? []) {
        if (typeof entry?.content === 'string' && entry.content.includes(LEGACY_FEEDBACK_SIGNATURE)) {
            entry.content = entry.content.replace(LEGACY_FEEDBACK_SIGNATURE, '先谈谈你的分析，1500字左右，使用<pre>...</pre> 标签包裹');
            changed = true;
        }
    }
    if (ensureBuiltinFeedbackPresets(target)) {
        changed = true;
    }

    // v4 Studio fields
    if (target.pipelineMode !== 'unified' && target.pipelineMode !== 'dual') {
        target.pipelineMode = 'unified';
        changed = true;
    }
    if (typeof target.deferMvuExtraAnalysis !== 'boolean') {
        target.deferMvuExtraAnalysis = false;
        changed = true;
    }
    if (typeof target.deferDatabaseUpdate !== 'boolean') {
        target.deferDatabaseUpdate = false;
        changed = true;
    }
    if (typeof target.deferStoryOracleDiagnose !== 'boolean') {
        target.deferStoryOracleDiagnose = false;
        changed = true;
    }

    if (!target.critic || typeof target.critic !== 'object') {
        target.critic = {};
        changed = true;
    }
    const criticDefaults = {
        apiMode: 'connection_profile',
        profileId: '',
        maxTokens: 8192,
        maxInputChars: 0,
        timeoutSec: 120,
        contextTurns: 6,
        includeCharCard: true,
        includeWorldInfo: true,
        includeExternalMemory: true,
        includeMvuState: true,
        draftDelivery: 'in_chat',
        includeBaseFeedbackInHandoff: false,
        reviewBeforeRewrite: false,
        cacheCritique: true,
        systemPrompt: DEFAULT_CRITIC_SYSTEM_PROMPT,
        handoffTemplate: DEFAULT_DUAL_HANDOFF_TEMPLATE,
    };
    for (const [k, v] of Object.entries(criticDefaults)) {
        if (target.critic[k] === undefined) { target.critic[k] = v; changed = true; }
    }
    if (!target.critic.customApi || typeof target.critic.customApi !== 'object') {
        target.critic.customApi = defaultAuxCustomApi(0.5);
        changed = true;
    } else {
        for (const [k, v] of Object.entries(defaultAuxCustomApi(0.5))) {
            if (target.critic.customApi[k] === undefined) { target.critic.customApi[k] = v; changed = true; }
        }
    }

    if (!target.analyzer || typeof target.analyzer !== 'object') {
        target.analyzer = {};
        changed = true;
    }
    const analyzerDefaults = {
        apiMode: 'same_as_critic',
        profileId: '',
        maxTokens: 4096,
        timeoutSec: 120,
    };
    for (const [k, v] of Object.entries(analyzerDefaults)) {
        if (target.analyzer[k] === undefined) { target.analyzer[k] = v; changed = true; }
    }
    if (!target.analyzer.customApi || typeof target.analyzer.customApi !== 'object') {
        target.analyzer.customApi = defaultAuxCustomApi(0.4);
        changed = true;
    } else {
        for (const [k, v] of Object.entries(defaultAuxCustomApi(0.4))) {
            if (target.analyzer.customApi[k] === undefined) { target.analyzer.customApi[k] = v; changed = true; }
        }
    }

    if (!target.ui || typeof target.ui !== 'object') {
        target.ui = {};
        changed = true;
    }
    const uiDefaults = {
        theme: 'ink',
        experienceMode: 'pro',
        showTopbarButton: false,
        showFloatingOrb: true,
        showMessageBar: true,
        orbPos: null,
        orbPosMobile: null,
        autoCheckUpdate: true,
        beautifyPrePlan: true,
        chatBarMode: target.ui.showMessageBar === false ? 'hidden' : 'expanded',
    };
    for (const [k, v] of Object.entries(uiDefaults)) {
        if (target.ui[k] === undefined) { target.ui[k] = v; changed = true; }
    }
    if (target.ui.experienceMode !== 'easy' && target.ui.experienceMode !== 'pro') {
        target.ui.experienceMode = 'pro';
        changed = true;
    }
    const normChatBarMode = target.ui.showMessageBar === false ? 'hidden' : normalizeChatBarMode(target.ui.chatBarMode);
    if (target.ui.chatBarMode !== normChatBarMode || target.ui.showMessageBar !== (normChatBarMode !== 'hidden')) {
        target.ui.chatBarMode = normChatBarMode;
        target.ui.showMessageBar = normChatBarMode !== 'hidden';
        changed = true;
    }
    // Migrate legacy v4.0-alpha theme names to Editorial Ink themes
    if (target.ui.theme === 'studio' || target.ui.theme === 'slate') {
        target.ui.theme = 'ink';
        changed = true;
    } else if (target.ui.theme === 'paper') {
        target.ui.theme = 'ivory';
        changed = true;
    }

    if (normalizeRewriterPromptSettings(target)) {
        changed = true;
    }

    if (!Array.isArray(target.promptSnapshots)) {
        target.promptSnapshots = [];
        changed = true;
    }

    return { settings: target, changed };
}

function settings() {
    const all = getContext().extensionSettings;
    if (!all[KEY] || typeof all[KEY] !== 'object') all[KEY] = {};
    const { settings: normalized, changed } = normalizeSettings(all[KEY]);
    all[KEY] = normalized;
    if (changed) getContext().saveSettingsDebounced();
    return all[KEY];
}

function saveSettings() {
    getContext().saveSettingsDebounced();
}

function savePromptSnapshot({ targetKind, targetId = '', targetName = '', previousContent = '', note = '' }) {
    const cfg = settings();
    const snap = {
        id: `snap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        createdAt: Date.now(),
        targetKind,
        targetId,
        targetName,
        previousContent: String(previousContent ?? ''),
        note: String(note || '').slice(0, 120),
    };
    cfg.promptSnapshots.unshift(snap);
    if (cfg.promptSnapshots.length > 25) cfg.promptSnapshots.length = 25;
    saveSettings();
    return snap;
}

function restorePromptSnapshot(snapshotId) {
    const cfg = settings();
    const idx = cfg.promptSnapshots.findIndex(s => s.id === snapshotId);
    if (idx < 0) return { ok: false, reason: '快照不存在' };
    const snap = cfg.promptSnapshots[idx];
    if (snap.targetKind === 'critic_system') {
        cfg.critic.systemPrompt = snap.previousContent;
    } else if (snap.targetKind === 'dual_handoff') {
        cfg.critic.handoffTemplate = snap.previousContent;
    } else if (snap.targetKind === 'feedback_entry') {
        const entry = cfg.feedbackEntries.find(e => e.id === snap.targetId);
        if (!entry) return { ok: false, reason: '原条目已被删除，无法原地恢复' };
        entry.content = snap.previousContent;
    } else if (snap.targetKind === 'rewriter_extra') {
        const entry = cfg.rewriterPrompt?.entries?.find(e => e.id === snap.targetId);
        if (!entry) return { ok: false, reason: '原重写注入条目已被删除，无法原地恢复' };
        entry.content = snap.previousContent;
    } else {
        return { ok: false, reason: '未知快照类型' };
    }
    saveSettings();
    return { ok: true, snapshot: snap };
}

function chatKey(ctx = getContext()) {
    return `${ctx.groupId ?? ''}|${ctx.characterId ?? ''}|${ctx.getCurrentChatId() ?? ''}`;
}

function isSingleChat(ctx) {
    return !ctx.groupId && ctx.characterId != null;
}

function composerBusy() {
    return Boolean(document.getElementById('send_textarea')?.value.trim()) || hasPendingFileAttachment();
}

function rewriteBlocker(ctx = getContext(), checkingRestore = false) {
    if (restoringDraft && !checkingRestore) return '正在恢复初稿';
    if (core.isChatSaving) return '正在保存聊天';
    const streamStatus = streamGuard.classify(ctx.streamingProcessor, {
        isSendPress: Boolean(core.is_send_press),
        isChatSaving: Boolean(core.isChatSaving),
        isSwiping: core.swipeState === SWIPE_STATE.SWIPING,
    });
    if (streamStatus) return streamStatus;
    if (core.swipeState === SWIPE_STATE.SWIPING) return '正在切换回复版本';
    if (core.swipeState === SWIPE_STATE.EDITING
        || document.querySelector('#chat :is(.edit_textarea, .reasoning_edit_textarea, .mes_edit_textarea)')) return '正在编辑消息';
    if (mvuBusy()) return '正在解析 MVU 变量';
    return '';
}

function isIdle(ctx = getContext()) {
    return !rewriteBlocker(ctx);
}

function knotsBusyReason() {
    return document.getElementById('qqj-fab-host')?.shadowRoot?.querySelector('button[aria-busy="true"]')
        ? '等待千千结处理记忆' : '';
}

function knotsRewriteBlocker(ctx, messageId, message) {
    const bridge = globalThis.qqj_v3_public_bridge_v1;
    if (!globalThis.__TAURITAVERN__ || typeof bridge?.getStudioRewriteBlocker !== 'function') return undefined;
    try {
        const reason = bridge.getStudioRewriteBlocker({ chat: ctx.chat, messageId, message });
        if (typeof reason === 'string') {
            if (!reason) lastRecordedKnotsBlocker = null;
            return reason;
        }
    } catch { /* Keep the existing busy check when the bridge cannot answer. */ }
    return knotsBusyReason();
}

function setStatus(text) {
    status = text;
    const code = describeStudioStatus(text);
    if (code) {
        diagnosticStatus = code;
        diagnostics.record('status', { floor: running?.index ?? pending?.index ?? null, code });
    }
    ui?.refresh();
}

async function readDiagnostics(floorIndex) {
    const ctx = getContext();
    const key = chatKey(ctx);
    const index = Number.isInteger(floorIndex) && floorIndex >= 0 ? floorIndex
        : running?.index ?? pending?.index ?? ctx.chat.findLastIndex(message => message && !message.is_user && !message.is_system);
    let message = ctx.chat[index];
    let swipeReadError = null;
    if (message?.tt_swipe_cold && typeof core.hydrateChatMessageSwipes === 'function') {
        try { await core.hydrateChatMessageSwipes(index); }
        catch (error) { swipeReadError = describeStudioError(error); }
        if (chatKey() !== key || ctx.chat[index] !== message) {
            message = null;
            swipeReadError = { kind: 'target-changed' };
        }
    }
    const current = getContext();
    const inChat = chatKey(current) === key;
    const task = inChat && running?.key === key ? running : null;
    const queued = inChat && pending?.key === key ? pending : null;
    const generation = inChat && cycle?.key === key ? cycle : null;
    ttSaveQueue.sample();
    const events = inChat ? diagnostics.list() : [];
    const at = Date.now();
    const isTt = Boolean(globalThis.__TAURITAVERN__);
    const latestManualRewrite = events.findLast(event => event.event === 'rewrite-started'
        && event.floor === index && event.automatic === false);
    const timingStart = Math.max(generation?.startedAt ?? 0, latestManualRewrite?.at ?? 0) || null;
    const snapshot = {
        formatVersion: 1,
        studioVersion: CURRENT_VERSION,
        capturedAt: new Date(at).toISOString(),
        host: {
            platform: isTt ? 'TT' : 'SillyTavern',
            chatCompletion: current.mainApi === 'openai',
            singleChat: isSingleChat(current),
            chatSaving: Boolean(core.isChatSaving),
            generating: Boolean(core.is_send_press),
            composerBusy: composerBusy(),
            generationIdleApi: typeof core.waitForGenerationIdle === 'function',
            ...(isTt && typeof core.isChatSaving === 'boolean' ? { queueSampleMs: TT_QUEUE_SAMPLE_MS } : {}),
            messageWriteCoordinator: globalThis[Symbol.for('st.message-write-coordinator.v1')]?.version === 1,
            knotsBridge: typeof globalThis.qqj_v3_public_bridge_v1?.getStudioRewriteBlocker === 'function',
            knotsBusyUi: Boolean(knotsBusyReason()),
            mvuBusy: mvuBusy(),
        },
        config: describeStudioConfig(current.extensionSettings?.[KEY] ?? {}),
        runtime: {
            status: diagnosticStatus,
            generation: generation ? { type: describeStudioGeneration(generation.type), eligible: generation.eligible,
                detectedNewPage: Number.isInteger(generation.newSwipeId) ? generation.newSwipeId + 1 : null,
                attempted: generation.attempted, startedAt: generation.startedAt } : null,
            queued: queued ? { floor: queued.index, sourcePage: queued.swipeId + 1, draftProven: queued.removableDraft,
                waiting: describeStudioStatus(queued.waitReason), writesSettled: Boolean(queued.writesSettled) } : null,
            active: task ? { floor: task.index, sourcePage: task.attempt.swipeId + 1, automatic: task.automatic,
                stage: task.stage, path: task.inplace ? 'native-swipe' : task.feedback ? 'feedback-turn' : 'preparing',
                replyReceived: Boolean(task.replyReceipt), cleanup: task.draftCleanupResult ?? null } : null,
        },
        floor: readStudioFloorDiagnostic(message, index, REVISION),
        ...(swipeReadError ? { swipeReadError } : {}),
        eventsDropped: inChat ? diagnostics.dropped() : 0,
        events,
    };
    if (isTt) snapshot.ttRequestTiming = await readTtRequestTimings(
        globalThis.__TAURITAVERN__?.api?.dev?.llmApiLogs, timingStart, at);
    return snapshot;
}

async function diagnoseOperation(event, run) {
    try {
        const result = await run();
        diagnostics.record(event, { result: 'ok' });
        return result;
    } catch (error) {
        diagnostics.record(event, { result: 'failed', error: describeStudioError(error) });
        throw error;
    }
}

function clearPending() {
    scheduler?.cancel();
    cycle?.notice?.finish(false);
    if (cycle) cycle.notice = null;
    const hadPending = Boolean(pending);
    pending = null;
    if (normalRewriteCseHold && !normalRewriteCseHold.attempted) setNormalRewriteCseHold(null);
    else if (hadPending) notifyRewriteActivity();
}

function notifyRewriteActivity() {
    if (!globalThis.__TAURITAVERN__) return;
    if (installed && (pending || starting || running)) ttSaveQueue.start();
    globalThis.dispatchEvent(new Event('auto-rewrite-studio:rewrite-activity'));
}

function setNormalRewriteCseHold(generation) {
    normalRewriteCseHold = generation;
    diagnostics.record('auto-cse-hold', { phase: generation ? 'started' : 'finished' });
    notifyRewriteActivity();
}

function defersAutomaticCharacterAnalysis(chat) {
    const hold = normalRewriteCseHold;
    if (!installed || !hold) return false;
    const ctx = getContext();
    if (ctx.chat !== chat || chatKey(ctx) !== hold.key) return false;
    return !(Number.isSafeInteger(hold.releasedCseFloor) && hold.preparedCseFloor === hold.releasedCseFloor);
}

function releaseEarlierDeferredCse(hold) {
    if (hold !== normalRewriteCseHold || !running?.generating || running.generationFinished || !sameJob(running)
        || hold.rewriteFloor == null || hold.releasedCseFloor != null
        || !Number.isSafeInteger(hold.deferredCseFloor) || hold.deferredCseFloor >= hold.rewriteFloor
        || hold.preparedCseFloor !== hold.deferredCseFloor) return;
    hold.releasedCseFloor = hold.deferredCseFloor;
    diagnostics.record('auto-cse-hold', { phase: 'resumed-during-stream', floor: hold.releasedCseFloor });
    notifyRewriteActivity();
}

function allowDeferredCseDuringRewrite(text) {
    const job = running;
    const hold = normalRewriteCseHold;
    const stream = getContext().streamingProcessor;
    if (!hold || hold.rewriteFloor != null || !job?.automatic || !job.inplace || !job.generating
        || hold.id !== job.attempt.cycleId || !job.nativeStarted || job.stopRequested
        || stream?.type !== 'swipe' || stream.messageId !== job.index || !text?.trim()
        || !sameJob(job) || !ownsInplace(job)) return;
    // The owned rewrite already has its model input. Knots still guards the final write.
    hold.rewriteFloor = job.index;
    releaseEarlierDeferredCse(hold);
}

function observeTtGeneration(type) {
    if (!globalThis.__TAURITAVERN__ || type === 'quiet') return;
    const generation = { generationType: describeStudioGeneration(type) };
    observedTtGeneration = generation;
    diagnostics.record('tt-host-event', { operation: 'generation-started', ...generation,
        source: running ? 'studio' : 'chat' });
    ttSaveQueue.start();
    if (typeof core.waitForGenerationIdle === 'function') {
        void core.waitForGenerationIdle().then(() => {
            if (observedTtGeneration !== generation) return;
            observedTtGeneration = null;
            diagnostics.record('tt-host-event', { operation: 'generation-idle', ...generation });
            ttSaveQueue.sample();
        });
    }
}

function stopTtObservation() {
    observedTtGeneration = null;
    observedKnotsWrite = false;
    ttSaveQueue.stop();
}

function recordKnotsTiming(chat, details) {
    if (!installed || !globalThis.__TAURITAVERN__) return;
    const ctx = getContext();
    if (ctx.chat !== chat) return;
    const timing = readTimingFields(details);
    const hold = normalRewriteCseHold;
    if (hold?.key === chatKey(ctx)) {
        if (timing.operation === 'cse-prepare' && timing.phase === 'finished') hold.preparedCseFloor = timing.floor;
        if (timing.operation === 'auto-cse-deferral' && timing.phase === 'deferred') {
            hold.deferredCseFloor = timing.floor;
            if (hold.rewriteFloor != null) queueMicrotask(() => releaseEarlierDeferredCse(hold));
        }
    }
    if (timing.operation === 'studio-rewrite-blocker') {
        const blocker = JSON.stringify([chatKey(ctx), timing.floor, timing.source]);
        if (blocker === lastRecordedKnotsBlocker) return;
        lastRecordedKnotsBlocker = blocker;
    }
    diagnostics.record('knots-step', timing);
    if (timing.operation === 'cse-verify-and-save') {
        observedKnotsWrite = timing.phase === 'started';
        if (observedKnotsWrite) ttSaveQueue.start();
        else ttSaveQueue.sample();
    }
}

function hasRewriteWork(chat) {
    if (!installed) return false;
    const ctx = getContext();
    if (ctx.chat !== chat) return false;
    const key = chatKey(ctx);
    return starting?.key === key || running?.key === key || Boolean(pending && matches(pending, ctx, false));
}

const beginNotice = () => globalThis[Symbol.for('st.generation-notifications.sequence.v1')]?.begin?.() ?? null;

function matches(attempt, ctx = getContext(), checkText = true) {
    const last = ctx.chat.at(-1);
    return chatKey(ctx) === attempt.key && isSingleChat(ctx)
        && last === attempt.message && !last.is_user && !last.is_system
        && ctx.chat.length - 1 === attempt.index
        && (last.swipe_id ?? 0) === attempt.swipeId && (!checkText || last.mes === attempt.text);
}

function latestReply(ctx = getContext()) {
    const message = ctx.chat.at(-1);
    if (!isSingleChat(ctx) || !message || message.is_user || message.is_system || !message.mes?.trim() || message.mes.trim() === '...') return null;
    return { key: chatKey(ctx), index: ctx.chat.length - 1, message, text: message.mes, swipeId: message.swipe_id ?? 0 };
}

function getMultiVersionFloors() {
    const ctx = getContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const floors = [];
    for (let i = chat.length - 1; i >= 0; i--) {
        const msg = chat[i];
        if (!msg || msg.is_user || msg.is_system) continue;
        const swipes = Array.isArray(msg.swipes) && msg.swipes.length
            ? msg.swipes.map(t => (typeof t === 'string' ? t : ''))
            : [String(msg.mes ?? '')];
        const currentSwipe = Number.isInteger(msg.swipe_id) ? msg.swipe_id : 0;
        if (currentSwipe >= 0 && currentSwipe < swipes.length && typeof msg.mes === 'string' && msg.mes) {
            swipes[currentSwipe] = msg.mes;
        }
        const versions = swipes.map((text, idx) => {
            const infoExtra = revisionForSwipe(msg, idx);
            const isOriginal = !infoExtra;
            const modeLabel = !infoExtra
                ? (idx === 0 ? '初稿' : `原稿 #${idx + 1}`)
                : (infoExtra.pipelineMode === 'dual' ? '双模型审校版' : '一体化重写版');
            return {
                swipeId: idx,
                label: `第 ${idx + 1} 版 · ${modeLabel}`,
                shortLabel: idx === 0 && isOriginal ? '初稿 v1' : `第 ${idx + 1} 版`,
                text,
                isOriginal,
                isCurrent: idx === currentSwipe,
                revision: infoExtra || null,
                sendDate: msg.swipe_info?.[idx]?.send_date || msg.send_date || '',
            };
        });
        floors.push({
            index: i,
            name: msg.name || ctx.name2 || 'Assistant',
            currentSwipe,
            versionCount: versions.length,
            hasMultiple: versions.length >= 2,
            preview: String(msg.mes || '').replace(/\s+/g, ' ').slice(0, 60),
            versions,
        });
    }
    return floors;
}

function draftTarget(ctx, index, message, entry) {
    return { key: chatKey(ctx), index, message, id: entry.id, page: entry.page,
        automatic: Boolean(entry.automatic), preview: entry.text.slice(0, 60).replace(/\s+/g, ' ') };
}

function getDeletedDrafts() {
    const ctx = getContext();
    const drafts = [];
    if (!isSingleChat(ctx)) return drafts;
    for (let index = ctx.chat.length - 1; index >= 0; index--) {
        const message = ctx.chat[index];
        if (!message || message.is_user || message.is_system) continue;
        const entries = draftBackups(message);
        for (let i = entries.length - 1; i >= 0; i--) {
            const entry = entries[i];
            if (entry?.id && typeof entry.text === 'string') drafts.push(draftTarget(ctx, index, message, entry));
        }
    }
    return drafts;
}

function getRevisionHistory() {
    const floors = getMultiVersionFloors();
    const records = [];
    for (const floor of floors) {
        for (let i = floor.versions.length - 1; i >= 0; i--) {
            const v = floor.versions[i];
            if (!v.revision) continue;
            records.push({
                floorIndex: floor.index,
                charName: floor.name,
                swipeId: v.swipeId,
                versionLabel: v.label,
                pipelineMode: v.revision.pipelineMode || 'unified',
                critique: v.revision.critique || '',
                criticModel: v.revision.criticModel || '',
                criticElapsedMs: v.revision.criticElapsedMs || 0,
                rewriteModel: v.revision.rewriteModel || '',
                feedbackUsed: v.revision.feedbackUsed || '',
                automatic: Boolean(v.revision.automatic),
                stopped: Boolean(v.revision.stopped),
                timing: v.revision.timing || null,
                // Deletion explicitly clears these indices. Page zero may be unrelated.
                sourceSwipe: v.revision.sourceSwipe === null ? null : Number(v.revision.sourceSwipe) || 0,
                originalSwipe: v.revision.originalSwipe === null ? null : Number(v.revision.originalSwipe) || 0,
                preview: v.text.replace(/\s+/g, ' ').slice(0, 120),
            });
        }
    }
    return records;
}

function getSavedCritiqueForReply(reply) {
    if (!reply?.key || typeof reply.text !== 'string') return null;
    return getCritiqueCache({
        chatKey: reply.key,
        floorIndex: reply.index,
        swipeId: reply.swipeId,
        draftText: reply.text,
    });
}

function saveCritiqueForReply(reply, payload = {}) {
    if (!reply?.key || typeof reply.text !== 'string') return null;
    return saveCritiqueCache({
        chatKey: reply.key,
        floorIndex: reply.index,
        swipeId: reply.swipeId,
        draftText: reply.text,
        ...payload,
    });
}

function view() {
    const ctx = getContext();
    const reply = running && chatKey(ctx) === running.key && ctx.chat[running.index] === running.source
        ? liveReply(running) ?? { ...running.attempt, message: running.source, preview: !running.cancelled && running.stage !== 'critique' }
        : latestReply(ctx);
    const saved = revisionForSwipe(reply?.message);
    const backup = saved?.id && draftBackups(reply.message).find(item => item?.id === saved.id && typeof item.text === 'string');
    const blocker = rewriteBlocker(ctx);
    const waiting = Boolean(manualWait && reply && manualWait.key === reply.key && manualWait.index === reply.index);
    const busyComposer = composerBusy();
    const queueBlocker = blocker === '正在保存聊天' && globalThis.__TAURITAVERN__ ? '等待 TT 保存聊天' : blocker;
    const queueReason = queueBlocker || (busyComposer ? '等待输入框空闲' : pending?.waitReason);
    const queueStatus = pending && !running && matches(pending, ctx, false)
        ? ['自动重写已排队', queueReason].filter(Boolean).join(' · ')
        : '';
    const swipeCount = reply?.message?.swipes?.length || 1;
    const activePipeline = running?.pipelineMode || settings().pipelineMode;
    const savedCritique = activePipeline === 'dual' && !running && reply
        ? getSavedCritiqueForReply(reply)
        : null;
    return {
        reply,
        link: running ? null : versionLink(reply),
        deletedDraft: !running && backup ? draftTarget(ctx, reply.index, reply.message, backup) : null,
        status: queueStatus || status,
        queueStatus,
        busy: Boolean(running),
        stage: running?.stage || '',
        pipelineMode: activePipeline,
        savedCritique,
        cancelled: Boolean(running?.cancelled),
        stopping: Boolean(running?.stopRequested),
        stopped: Boolean(saved?.stopped),
        networkLabelAtStart: running?.networkLabelAtStart,
        receiving: Boolean(running?.generating && !running.generationFinished && !running.replyReceipt && !running.stopRequested && !running.cancelled),
        canBrowse: Boolean(running && !running.cancelled && running.stage !== 'critique' && chatKey(ctx) === running.key && ctx.chat[running.index] === running.source),
        idle: !blocker,
        canRewrite: !running && !busyComposer && (!blocker || blocker === '正在保存聊天'),
        waiting,
        waitingReason: waiting ? manualWait.blocker : '',
        blocker,
        composerBusy: busyComposer,
        timing: running?.timing ?? saved?.timing,
        hasMultipleVersions: swipeCount >= 2,
        swipeCount,
        quick: { ...getQuickDraft(reply?.key ?? chatKey(ctx)) },
    };
}

async function openVersions() {
    const job = running;
    if (!job || !sameJob(job) || getContext().chat[job.index] !== job.source) return;
    try {
        const { openReadOnlySwipePicker } = await import('../../../swipe-picker.js');
        if (typeof openReadOnlySwipePicker !== 'function') {
            globalThis.toastr?.info('当前酒馆版本未提供生成期间的原生版本记录。');
            return;
        }
        if (!sameJob(job) || getContext().chat[job.index] !== job.source) return;
        const swipes = job.original.swipes?.length ? [...job.original.swipes] : [job.original.mes];
        swipes[job.attempt.swipeId] = job.attempt.text;
        await openReadOnlySwipePicker(job.index, { ...job.original, swipes, swipe_id: job.attempt.swipeId }, { depth: 0 });
    } catch (error) {
        console.warn('[Auto Rewrite] Opening version history', error);
        globalThis.toastr?.warning('未能打开原生版本记录。');
    }
}

let manualWaitId = 0;
let manualWait = null;

async function manualRewrite(attempt, options = {}) {
    if (!installed || running) return;
    const ctx = getContext();
    const reply = latestReply(ctx);
    if (!reply) {
        globalThis.toastr?.info('当前单人聊天暂无可重写的最新回复。');
        ui?.refresh();
        return;
    }
    if (attempt && !matches(attempt, ctx)) {
        ui?.refresh();
        return;
    }
    if (composerBusy()) {
        globalThis.toastr?.info('请先发送或清空输入框中的草稿与附件。');
        ui?.refresh();
        return;
    }
    if (manualWait && manualWait.key === reply.key && manualWait.index === reply.index && manualWait.swipeId === reply.swipeId) {
        return;
    }
    const waitId = ++manualWaitId;
    const transient = new Set(['正在保存聊天', '正在完成回复收尾', '正在切换回复版本']);
    let blocker = rewriteBlocker(ctx);
    const startedAt = Date.now();
    try {
        while (blocker && transient.has(blocker) && Date.now() - startedAt < (blocker === '正在保存聊天' ? 15000 : 4000)) {
            manualWait = { id: waitId, key: reply.key, index: reply.index, swipeId: reply.swipeId, blocker };
            ui?.refresh();
            await new Promise(resolve => setTimeout(resolve, 100));
            if (!installed || running || waitId !== manualWaitId) return;
            const nextCtx = getContext();
            // A manual action belongs to the exact page clicked, even across a pending save.
            if (!matches(reply, nextCtx) || composerBusy()) return;
            blocker = rewriteBlocker(nextCtx);
        }
    } finally {
        if (manualWait?.id === waitId) {
            manualWait = null;
            ui?.refresh();
        }
    }
    if (!installed || running || waitId !== manualWaitId) return;
    if (blocker) {
        globalThis.toastr?.info(`${blocker}，请稍后再试。`);
        ui?.refresh();
        return;
    }
    clearPending();
    if (cycle) cycle.attempted = true;
    void rewrite(reply, false, null, options);
}

async function reuseSavedCritiqueRewrite(attempt = null, overrideCritique = null) {
    if (!installed) return;
    if (settings().pipelineMode !== 'dual') {
        globalThis.toastr?.info('复用已保存审稿意见仅适用于「双模型分离（独立审稿）」模式。');
        return;
    }
    const reply = attempt || latestReply(getContext());
    if (!reply) {
        globalThis.toastr?.info('当前单人聊天暂无可重写的最新回复。');
        return;
    }
    if (typeof overrideCritique === 'string' && overrideCritique.trim()) {
        updateCritiqueCacheText({
            chatKey: reply.key,
            floorIndex: reply.index,
            swipeId: reply.swipeId,
            draftText: reply.text,
            critique: overrideCritique.trim(),
        });
    }
    const saved = getSavedCritiqueForReply(reply);
    if (!saved) {
        globalThis.toastr?.info('当前回复暂无已保存的独立审稿意见，请先执行一次审稿。');
        ui?.refresh();
        return;
    }
    await manualRewrite(reply, { reuseCritique: true });
}

function saveCritiqueEditForReply(attempt, newText) {
    const reply = attempt || latestReply(getContext());
    if (!reply) return null;
    const clean = String(newText ?? '').trim();
    if (!clean) return null;
    const updated = updateCritiqueCacheText({
        chatKey: reply.key,
        floorIndex: reply.index,
        swipeId: reply.swipeId,
        draftText: reply.text,
        critique: clean,
    });
    ui?.sync();
    ui?.refresh();
    return updated;
}

function clearSavedCritiqueForReply(attempt) {
    const reply = attempt || latestReply(getContext());
    if (!reply) return false;
    const ok = deleteCritiqueCache({
        chatKey: reply.key,
        floorIndex: reply.index,
        swipeId: reply.swipeId,
    });
    ui?.sync();
    ui?.refresh();
    return ok;
}

async function applyQuickAndRewrite(text, mode = 'append') {
    updateQuickDraft({ text: String(text || '').trim(), mode, open: true });
    ui?.closeWorkbench?.();
    await manualRewrite();
}

function cancelOngoingJob() {
    if (!running) return;
    if (running.stage === 'critique') {
        running.cancelled = true;
        running.criticAbort?.abort();
        ui?.cancelActiveDialog?.();
        setStatus('已取消独立审稿');
    } else if (running.generating) {
        getContext().stopGeneration?.();
    } else if (!running.generationFinished) {
        // Still waiting for MVU parse window before generation starts
        running.cancelled = true;
        ui?.cancelActiveDialog?.();
        setStatus('已取消重写');
    }
}

async function restoreDeletedDraft(target) {
    if (!target || restoringDraft) return false;
    const { key, index, message, id } = target;
    const available = () => {
        const ctx = getContext();
        return installed && isSingleChat(ctx) && key === chatKey(ctx) && ctx.chat[index] === message
            && !running && !starting && !pending && !manualWait && !rewriteBlocker(ctx, true)
            && !(knotsRewriteBlocker(ctx, index, message) ?? knotsBusyReason());
    };
    if (!available()) {
        globalThis.toastr?.warning('请在原聊天空闲时刷新记录后再恢复初稿。');
        return false;
    }
    restoringDraft = true;
    try {
        ui?.refresh();
        if (message.tt_swipe_cold && (!await core.hydrateChatMessageSwipes?.(index) || !available())) {
            globalThis.toastr?.warning('未能加载原楼层的全部版本，请刷新记录后再恢复。');
            return false;
        }
        const page = await restoreDraftPage(getContext(), index, message, id);
        if (page === null) {
            globalThis.toastr?.warning('初稿已恢复或楼层版本已变化，请刷新记录。');
            return false;
        }
        if (chatKey() === key && getContext().chat[index] === message) {
            const note = '初稿已恢复至楼层 #' + index + ' 的第 ' + (page + 1) + ' 页，当前版本保持不变。';
            setStatus(note);
            globalThis.toastr?.success(note);
            try {
                await core.updateSwipeCounter?.(index);
                if (chatKey() === key && getContext().chat[index] === message) core.refreshActiveSwipeButtons?.([index]);
            } catch { globalThis.toastr?.info('初稿已保存，刷新聊天后可查看新页。'); }
        }
        return true;
    } catch {
        globalThis.toastr?.warning('未能确认初稿恢复已保存，请刷新记录后重试。');
        return false;
    } finally {
        restoringDraft = false;
        ui?.refresh();
    }
}

async function jump(attempt, target) {
    if (!attempt || running || !isIdle() || !matches(attempt)) return;
    clearPending();
    try { await jumpVersion(attempt, target); }
    catch (error) { console.error('[Auto Rewrite] Version switch', error); globalThis.toastr?.warning('版本切换未完成，请等保存结束后重试。'); }
    finally { ui?.refresh(); }
}

function subscribe(type, handler, { first = false } = {}) {
    if (!type) return;
    const { eventSource } = getContext();
    if (first && typeof eventSource.makeFirst === 'function') eventSource.makeFirst(type, handler);
    else eventSource.on(type, handler);
    subscriptions.push([type, handler]);
}

function queue() {
    if (!installed || !settings().auto || !pending || running) return;
    scheduler?.request();
}

function drainQueue() {
    if (!installed || !settings().auto || !pending || running) return;
    const attempt = pending;
    const ctx = getContext();
    if (!cycle || cycle.id !== attempt.cycleId || cycle.attempted || !matches(attempt, ctx, false)) {
        clearPending();
        setStatus('聊天或回复已变化，已取消本次自动重写');
        return;
    }
    const blockedBy = rewriteBlocker(ctx);
    if (blockedBy || composerBusy()) {
        lastRecordedKnotsBlocker = null;
        diagnostics.record('queue-wait', { floor: attempt.index, reason: blockedBy ? describeStudioStatus(blockedBy) : 'composer' });
        ui?.refresh();
        scheduler?.retry();
        return;
    }
    if (attempt.waitingForWrites) return;
    if (!attempt.writesSettled) {
        attempt.waitingForWrites = true;
        void waitForReplyWrites(ctx, attempt).then(() => {
            if (pending !== attempt) return;
            attempt.waitingForWrites = false;
            attempt.writesSettled = true;
            attempt.waitReason = '';
            queue();
        }).catch(error => {
            if (pending !== attempt) return;
            diagnostics.record('draft-save-failed', { floor: attempt.index, error: describeStudioError(error) });
            clearPending();
            setStatus(`未能确认初稿已保存：${error?.message || error}`);
        });
        return;
    }
    const knotsBlocker = knotsRewriteBlocker(ctx, attempt.index, attempt.message) ?? knotsBusyReason();
    if (knotsBlocker) {
        attempt.waitReason = knotsBlocker;
        diagnostics.record('queue-wait', { floor: attempt.index, reason: 'waiting-memory' });
        ui?.refresh();
        scheduler?.retry(500);
        return;
    }
    attempt.text = attempt.message.mes;
    if (!attempt.text?.trim() || attempt.text.trim() === '...') { clearPending(); ui?.refresh(); return; }
    cycle.attempted = true;
    const notice = cycle.notice;
    cycle.notice = null;
    clearPending();
    void rewrite(attempt, true, notice).finally(() => {
        if (normalRewriteCseHold?.id === attempt.cycleId) setNormalRewriteCseHold(null);
    });
}

async function waitForReplyWrites(ctx, attempt) {
    // TT can emit GENERATION_ENDED before final rendering and saving the reply.
    if (typeof core.waitForGenerationIdle === 'function') {
        attempt.waitReason = '等待酒馆完成首轮生成';
        diagnostics.record('queue-wait', { floor: attempt.index, reason: 'waiting-host-generation' });
        ui?.refresh();
    }
    await core.waitForGenerationIdle?.();
    if (pending !== attempt || !matches(attempt, getContext(), false)) return;
    const writes = globalThis[Symbol.for('st.message-write-coordinator.v1')];
    // Only drain earlier writes. Generating while holding this lock would deadlock
    // extensions that write from the host's awaited message events.
    if (writes?.version === 1) {
        attempt.waitReason = '等待其他插件完成消息写入';
        diagnostics.record('queue-wait', { floor: attempt.index, reason: 'waiting-plugin-write' });
        ui?.refresh();
        await writes.run(ctx.chat, 'auto-rewrite-studio', () => {});
    }
}

function isNewAutomaticDraft(attempt, generation) {
    if (generation.firstReply) return attempt.index >= generation.startLength && attempt.swipeId === 0;
    if (generation.type === 'regenerate') {
        return attempt.message !== generation.startTail && attempt.index >= generation.startLength - 1
            && attempt.swipeId === 0 && (attempt.message.swipes?.length ?? 0) <= 1;
    }
    return attempt.message === generation.startTail && attempt.swipeId === generation.newSwipeId;
}

function captureAutomaticReply(id, type) {
    if (pending || running || !settings().auto || !cycle?.eligible || cycle.attempted
        || type === 'first_message' || type === 'quiet') return;
    const ctx = getContext();
    const attempt = latestReply(ctx);
    if (!attempt || attempt.key !== cycle.key || Number(id) !== attempt.index) return;
    if (rewriteResponseError(attempt.text, apiErrorLabel(ctx))) return;
    const stream = ctx.streamingProcessor;
    if (stream?.messageId === attempt.index && (stream.isStopped || stream.abortController?.signal?.aborted)) return;
    pending = { ...attempt, cycleId: cycle.id, removableDraft: isNewAutomaticDraft(attempt, cycle) };
    notifyRewriteActivity();
    diagnostics.record('queued', { floor: attempt.index, sourcePage: attempt.swipeId + 1, draftProven: pending.removableDraft });
    cycle.notice ??= beginNotice();
    ui?.refresh();
    queue();
}

// Veridis can ask before dispatching automatic AI cleanup of this exact draft.
function willAutoRewriteDraft(chat, messageIndex, message) {
    if (!installed || running || !cycle?.eligible || cycle.attempted) return false;
    const ctx = getContext();
    const cfg = ctx.extensionSettings[KEY];
    if (!cfg?.auto || ctx.chat !== chat || chatKey(ctx) !== cycle.key
        || messageIndex !== chat.length - 1 || !message || chat[messageIndex] !== message
        || message.is_user || message.is_system || (pending && !matches(pending, ctx, false))) return false;
    const attempt = { index: messageIndex, message, swipeId: message.swipe_id ?? 0 };
    if (cycle.firstReply ? attempt.index < cycle.startLength : !isNewAutomaticDraft(attempt, cycle)) return false;
    return hasAutomaticRewriteInput(cfg, cycle.key);
}

function hasAutomaticRewriteInput(cfg, key) {
    if (!cfg?.auto || (cfg.rewriterApiPresetId && routing.describe(cfg).error)) return false;
    return cfg.pipelineMode === 'dual' || Boolean(quickDrafts.get(key)?.text.trim() || composedFeedback(cfg).text);
}

function sameJob(job) {
    return installed && running === job && !job.cancelled && chatKey() === job.key;
}

function captureTtRewritePrompt(chat, _contextSize, abort, type) {
    const job = running;
    if (!job?.preserveTtPreset || !job.generating || type !== job.rewriteRequestType
        || !sameJob(job) || !ownsInplace(job)) return;
    const hasAnchor = () => isTtRewriteAnchor(chat, job.turnUserIndex, chatCompletion.CHAT_MESSAGE_ID, IGNORE_SYMBOL);
    if (!hasAnchor()) {
        job.ttRewriteError = 'TT 本轮请求缺少对应的玩家原话，无法附入重写任务';
        abort(true);
        return;
    }

    job.restoreTtPromptCollection?.();
    const manager = chatCompletion.promptManager;
    const original = manager.getPromptCollection;
    const restore = () => {
        if (manager.getPromptCollection === getPromptCollection) manager.getPromptCollection = original;
    };
    function getPromptCollection(requestType) {
        if (requestType !== type) return original.call(this, requestType);
        restore();
        const owned = sameJob(job) && ownsInplace(job);
        job.validateTtRewritePrompt = owned;
        const collection = original.call(this, requestType);
        if (owned && hasAnchor() && collection.has('chatHistory')) {
            collection.add(new promptManagerTypes.Prompt({
                identifier: `studio-${job.id}`, role: 'user', content: job.ttRewriteTask.text,
                injection_position: promptManagerTypes.INJECTION_POSITION.ATTACH_EXISTING,
                attach_role: 'user', attach_index: -1, attach_side: 'end',
            }));
        }
        return collection;
    }
    manager.getPromptCollection = getPromptCollection;
    job.restoreTtPromptCollection = restore;
}

function observeTtRequestStructure(data) {
    if (!Array.isArray(data?.messages)) return;
    const job = running;
    const manager = chatCompletion.promptManager;
    try {
        if (!job) {
            const ctx = getContext();
            if (cycle?.eligible && !cycle.attempted && !cycle.draftRequestStructure && ctx.extensionSettings?.[KEY]?.auto
                && data.type === describeStudioGeneration(cycle.type) && cycle.key === chatKey(ctx)) {
                cycle.draftRequestStructure = readTtRequestStructure(data, manager);
            }
            return;
        }
        if (!job.ttRequestReady || job.generationFinished || job.requestStructure
            || data.type !== job.rewriteRequestType || !sameJob(job)) return;
        job.requestStructure = {
            ...compareTtRequestStructure(job.draftRequestStructure, readTtRequestStructure(data, manager)),
            skipCotInstruction: inspectTtSkipCotInstruction(data.messages, job.ttRewriteTask),
        };
        job.draftRequestStructure = null;
    } catch {
        // This observer must never interrupt the request.
    }
}

async function waitForKnotsWriteWindow(job, ownsTarget, prefix = '', write = null) {
    while (sameJob(job) && ownsTarget()) {
        const reason = knotsRewriteBlocker(getContext(), job.index, job.source);
        if (!reason) return write?.();
        const waiting = `${prefix}${reason}`;
        if (status !== waiting) setStatus(waiting);
        await backgroundDelay(300);
    }
    throw new Error('重写已取消或聊天已变化');
}

function isRewriteOutputPending(chat, messageIndex, message) {
    const job = running;
    if (!job?.automatic || !job.generating || job.completed || !sameJob(job)) return false;
    const ctx = getContext();
    if (ctx.chat !== chat || messageIndex !== chat.length - 1 || chat[messageIndex] !== message
        || !message || message.is_user || message.is_system) return false;
    if (messageIndex === job.index && revisionForSwipe(message)?.id === job.id) return true;
    if (job.inplace) {
        const targetSwipe = messageIndex === job.index && message.swipe_id === job.targetSwipe;
        return ownsInplace(job) && ((job.awaitingNativeSwipe && targetSwipe)
            || (job.nativeStarted && (targetSwipe || messageIndex > job.index)));
    }
    return messageIndex > job.index + 1 && ownsTail(job, ctx);
}

function usesPreparedKnotsRecall(chat, type) {
    const job = running;
    if (!job?.reuseKnotsRecall || !job.inplace || !job.generating || job.generationFinished
        || !sameJob(job) || getContext().chat !== chat || !ownsInplace(job)) return false;
    return type === undefined || (type === 'swipe' && job.awaitingNativeSwipe)
        || (type === 'normal' && job.rewriteRequestType === 'normal' && job.nativeStarted);
}

async function notifySavedRewrite(ctx, job) {
    if (!job.automatic || job.stopRequested || !sameJob(job)
        || ctx.chat !== getContext().chat || job.index !== ctx.chat.length - 1) return;
    const message = ctx.chat[job.index];
    const revision = message?.extra?.[REVISION];
    if (revision?.id !== job.id || message.swipe_id !== revision.rewrittenSwipe) return;
    await ctx.eventSource.emit('auto-rewrite-studio:rewrite-saved', {
        chat: ctx.chat, messageId: job.index, message, swipeId: message.swipe_id, revisionId: revision.id,
    });
    diagnostics.record('rewrite-handoff', { floor: job.index, page: message.swipe_id + 1 });
}

function apiErrorLabel(ctx) {
    return typeof ctx.t === 'function' ? `[${ctx.t`API Error`}]` : '[API Error]';
}

function replyStream(job, ctx, index) {
    const stream = ctx.streamingProcessor ?? core.streamingProcessor;
    return stream && stream !== job.previousStream && stream.messageId === index ? stream : null;
}

// A native swipe can resolve after a rejected request. A new page, text,
// GENERATION_ENDED and even a successful host save are not success receipts.
function confirmRewrite(job, last) {
    const ctx = getContext();
    const receipt = job.replyReceipt;
    const index = ctx.chat.length - 1;
    const page = last.swipe_id ?? 0;
    const failure = job.responseError || rewriteResponseError(last.mes, job.apiErrorLabel)
        || rewriteResponseError(last.swipes?.[page], job.apiErrorLabel);
    if (failure) throw new Error(failure);
    if (job.stopRequested) return;
    if (receipt?.message !== last || receipt.index !== index || receipt.page !== page
        || ctx.chat[index] !== last || (job.inplace && last === job.source && page !== job.targetSwipe)) {
        throw new Error('未收到本轮重写目标页的完成确认');
    }
    for (const stream of [receipt.stream, replyStream(job, ctx, index)]) {
        if (stream?.isStopped || stream?.abortController?.signal?.aborted || stream?.isFinished === false) {
            throw new Error('重写响应中断，未确认完整正文');
        }
    }
    if (job.removeSourceDraft) {
        const savedPage = last.swipes?.[page];
        const before = rewriteProseLength(job.attempt.text);
        const after = rewriteProseLength(last.mes);
        if (receipt.body !== last.mes || (savedPage != null && savedPage !== last.mes)) {
            job.unconfirmed = '收到的正文与保存内容不一致';
        } else if (!before || !after) {
            job.unconfirmed = '无法核对初稿或重写稿的正文长度';
        } else if (after * 2 < before) {
            job.unconfirmed = '重写正文仅 ' + after + ' 字，初稿 ' + before + ' 字，可能被截断';
        }
        if (!job.unconfirmed) job.confirmedText = receipt.body;
    }
}

function stoppedReply(job) {
    if (job.inplace) return getInplaceReply(job);
    if (!ownsTail(job)) return null;
    const ctx = getContext();
    for (let index = ctx.chat.length - 1; index > job.index + 1; index--) {
        const message = ctx.chat[index];
        if (!message.is_user && !message.is_system && message.mes?.trim() && message.mes.trim() !== '...') return message;
    }
    return null;
}

function appendFeedback(ctx, text, job) {
    const message = {
        name: ctx.name1,
        is_user: true,
        is_system: false,
        send_date: new Date().toISOString(),
        mes: ctx.substituteParams(getRegexedString(text, regex_placement.USER_INPUT)),
        extra: { [TEMP]: { id: job.id, sourceIndex: job.index, kind: 'studio-feedback' } },
    };
    if (!message.mes.trim()) throw new Error('修改意见被用户输入正则清空');
    remember(job);
    const avatar = core.user_avatar;
    if (avatar && Object.hasOwn(ctx.powerUserSettings?.personas ?? {}, avatar)) {
        message.force_avatar = ctx.getThumbnailUrl('persona', avatar);
    }
    const index = ctx.chat.length;
    ctx.chat.push(message);
    if (ctx.chatMetadata) ctx.chatMetadata.tainted = true;
    ctx.addOneMessage(message, { scroll: false });
    return { message, index };
}

async function rewrite(attempt, automatic = true, notice = null, options = {}) {
    if (running || starting) { notice?.finish(false); return; }
    const ctx = getContext();
    const cfg = settings();
    const quick = getQuickDraft(attempt.key);
    const quickText = quick.text.trim();
    const quickMode = quick.mode === 'replace' ? 'replace' : 'append';
    const baseFeedback = composedFeedback(cfg).text;
    const feedback = quickText
        ? (quickMode === 'replace' || !baseFeedback
            ? quickText
            : `${baseFeedback}\n\n【本轮即时修改意见（最高优先级）】\n${quickText}`)
        : baseFeedback;

    if (!feedback && cfg.pipelineMode !== 'dual') {
        notice?.finish(false);
        setStatus('当前没有生效的修改意见，请启用条目或填写即时意见');
        ui?.openWorkbench?.('library');
        return;
    }
    const targetMatches = matches(attempt, ctx);
    const blockedBy = targetMatches ? rewriteBlocker(ctx) : '';
    if (!targetMatches || blockedBy || composerBusy()) {
        diagnostics.record('rewrite-skipped', { floor: attempt.index,
            reason: !targetMatches ? 'target-changed' : blockedBy ? describeStudioStatus(blockedBy) : 'composer' });
        notice?.finish(false);
        return;
    }

    // Pre-flight validation: catch broken Stage 2 custom API / profile / preset config BEFORE
    // spending Stage 1 Critic tokens or mutating chat / saving to disk.
    const needsModelRoute = Boolean(cfg.rewriterApiPresetId) || Boolean(cfg.profileId) || Boolean(cfg.model?.trim());
    if (needsModelRoute) {
        const routeCheck = routing.describe(cfg);
        if (routeCheck?.error) {
            notice?.finish(false);
            setStatus(`重写模型配置异常：${routeCheck.error}`);
            globalThis.toastr?.warning(`无法开始重写：${routeCheck.error}`, '墨韵审校');
            ui?.openWorkbench?.('models');
            return;
        }
    }
    if (cfg.rewriterPreset?.trim()) {
        const presetCheck = presetRouting.describe(cfg);
        if (presetCheck?.error) {
            notice?.finish(false);
            setStatus(`重写预设配置异常：${presetCheck.error}`);
            globalThis.toastr?.warning(`无法开始重写：${presetCheck.error}`, '墨韵审校');
            ui?.openWorkbench?.('models');
            return;
        }
    }

    if (attempt.message.tt_swipe_cold && typeof core.hydrateChatMessageSwipes === 'function') {
        starting = attempt;
        notifyRewriteActivity();
        let loaded = false;
        try {
            loaded = await core.hydrateChatMessageSwipes(attempt.index);
        } catch (error) {
            diagnostics.record('swipe-load-failed', { floor: attempt.index, error: describeStudioError(error) });
            console.error('[Auto Rewrite] Load swipe versions', error);
            setStatus('无法加载当前楼层的滑动版本，已暂缓重写');
        } finally {
            starting = null;
            notifyRewriteActivity();
        }
        if (!loaded || !installed || running || !matches(attempt)
            || !isIdle() || composerBusy()) {
            notice?.finish(false);
            return;
        }
    }

    clearInheritedRevisions(attempt.message, { history: true });
    const now = Date.now();
    const firstStarted = Date.parse(attempt.message.gen_started);
    const isDual = cfg.pipelineMode === 'dual';
    const turnUserIndex = findTurnUserInput(ctx.chat, attempt.index).index;
    const turnUser = ctx.chat[turnUserIndex];
    const reuseRequested = isDual && Boolean(options?.reuseCritique);
    const draftCleanupRequested = automatic ? cfg.removeDraftAfterAutoRewrite : cfg.removeDraftAfterManualRewrite;
    // Automatic rewrites need a new generation. For manual rewrites the user
    // selected a specific page, already checked by matches() after hydration.
    const { message, swipeId, text } = attempt;
    const draftProven = automatic ? attempt.removableDraft === true
        : !message.tt_swipe_cold && Number.isInteger(swipeId) && swipeId >= 0
            && (message.swipes?.length ? message.swipes[swipeId] === text : swipeId === 0);
    const sourceCycle = automatic && cycle && cycle.id === attempt.cycleId ? cycle : null;
    const job = {
        id: `rewrite-${now.toString(36)}-${Math.random().toString(36).slice(2)}`,
        key: attempt.key,
        index: attempt.index,
        attempt,
        source: attempt.message,
        original: structuredClone(attempt.message),
        prefix: ctx.chat.slice(0, attempt.index),
        cancelled: false,
        savedOnlyCancel: false,
        generating: false,
        automatic,
        draftCleanupRequested,
        removeSourceDraft: draftCleanupRequested && draftProven,
        pipelineMode: isDual ? 'dual' : 'unified',
        stage: isDual && !reuseRequested ? 'critique' : 'rewrite',
        reusedCritique: reuseRequested,
        critiqueSaved: false,
        critique: '',
        criticModel: '',
        criticElapsedMs: 0,
        feedbackSummary: feedback,
        turnUserIndex,
        turnUserInput: !isDual && !turnUser?.extra?.[TEMP] && turnUser?.mes?.trim() ? turnUser.mes : '',
        draftRequestStructure: attempt.removableDraft ? sourceCycle?.draftRequestStructure : null,
        extraPromptPlan: buildRewriterPromptPlan(cfg, isDual ? 'dual' : 'unified'),
        extraInjectionKeys: [],
        extraPromptArmed: false,
        notice: notice ?? beginNotice(),
        quickUsedText: quickText,
        recordSaveStep(step, startedAt) {
            diagnostics.record('rewrite-save-step', { floor: attempt.index, step, elapsedMs: Math.round(performance.now() - startedAt) });
        },
        recordSavePlan(reason) {
            diagnostics.record('rewrite-save-plan', { floor: attempt.index, reason });
        },
        recordSaveChanges(changes) {
            diagnostics.record('rewrite-save-changes', { floor: attempt.index, ...changes });
        },
        timing: {
            startedAt: automatic && Number.isFinite(firstStarted) ? Math.min(firstStarted, now) : now,
            rewriteStartedAt: now,
        },
    };
    if (sourceCycle) sourceCycle.draftRequestStructure = null;
    running = job;
    notifyRewriteActivity();
    diagnostics.record('rewrite-started', { floor: job.index, sourcePage: attempt.swipeId + 1, automatic,
        stage: job.stage, draftCleanupRequested, draftProven });

    try {
        let finalFeedbackToRewriter = feedback;

        // ===== Stage 1 (Dual Mode): Independent Critic Model (or Reuse Saved Critique) =====
        if (isDual) {
            let acceptedCritique = '';
            let criticModelLabel = '';
            let criticElapsedMs = 0;
            let resolvedUserInput = '';

            if (reuseRequested) {
                const cached = typeof options.reuseCritique === 'object'
                    ? options.reuseCritique
                    : getSavedCritiqueForReply(attempt);
                if (!cached || !String(cached.critique || '').trim()) {
                    throw new Error('未找到当前回复对应的已保存审稿意见，请先执行一次独立审稿');
                }
                acceptedCritique = String(cached.critique).trim();
                criticModelLabel = cached.criticModel
                    ? (cached.criticModel.includes('已保存复用') ? cached.criticModel : `${cached.criticModel}（已保存复用）`)
                    : '已保存审稿意见';
                criticElapsedMs = Number(cached.criticElapsedMs) || 0;
                resolvedUserInput = cached.userInput || findTurnUserInput(ctx.chat, attempt.index).text;
                job.critiqueSaved = true;
                setStatus('已加载保存的审稿意见，直接进入阶段 2/2 重写');
            } else {
                job.criticAbort = new AbortController();
                const criticLabel = describeAuxConfig(cfg.critic);
                setStatus(`阶段 1/2 独立审稿 · ${criticLabel}`);
                const criticRes = await runCriticStage({
                    draftText: attempt.text,
                    targetIndex: attempt.index,
                    baseFeedback,
                    quickText,
                    quickMode,
                    criticConfig: cfg.critic,
                    signal: job.criticAbort.signal,
                });
                job.criticAbort = null;
                if (!sameJob(job)) throw new Error('审稿已取消或聊天已变化');

                acceptedCritique = String(criticRes.critique || '').trim();
                criticModelLabel = criticRes.modelLabel;
                criticElapsedMs = criticRes.elapsedMs;
                resolvedUserInput = criticRes.userInput;

                // Persist Stage 1 critique immediately so a Stage 2 429/timeout/error never loses it
                if (cfg.critic.cacheCritique !== false && acceptedCritique) {
                    saveCritiqueForReply(attempt, {
                        critique: acceptedCritique,
                        userInput: resolvedUserInput,
                        criticModel: criticModelLabel,
                        criticElapsedMs,
                        baseFeedback,
                        quickText,
                        stage2Failed: false,
                        lastError: '',
                    });
                    job.critiqueSaved = true;
                }

                if (cfg.critic.reviewBeforeRewrite && typeof ui?.confirmCritique === 'function') {
                    setStatus('等待确认审稿意见…');
                    const decision = await ui.confirmCritique({
                        critique: acceptedCritique,
                        modelLabel: criticModelLabel,
                        elapsedMs: criticElapsedMs,
                        draftText: attempt.text,
                        canSaveOnly: cfg.critic.cacheCritique !== false,
                    });
                    const editedText = String(decision?.critique ?? '').trim();
                    if (cfg.critic.cacheCritique !== false && editedText) {
                        saveCritiqueForReply(attempt, {
                            critique: editedText,
                            userInput: resolvedUserInput,
                            criticModel: criticModelLabel,
                            criticElapsedMs,
                            baseFeedback,
                            quickText,
                            stage2Failed: false,
                            lastError: '',
                        });
                        job.critiqueSaved = true;
                    }
                    if (!decision?.confirmed || !sameJob(job)) {
                        job.cancelled = true;
                        if (decision?.savedOnly) {
                            job.savedOnlyCancel = true;
                            throw new Error('审稿意见已暂存');
                        }
                        throw new Error('已取消本次审稿重写');
                    }
                    acceptedCritique = editedText || acceptedCritique;
                }
            }

            job.critique = acceptedCritique;
            job.criticModel = criticModelLabel;
            job.criticElapsedMs = criticElapsedMs;

            const delivery = cfg.critic.draftDelivery || 'in_chat';
            job.skipInplaceDraft = delivery === 'inline_text';
            finalFeedbackToRewriter = buildRewriteInstructionFromCritique({
                critique: acceptedCritique,
                draftText: attempt.text,
                userInput: resolvedUserInput,
                baseFeedback,
                quickText,
                handoffTemplate: cfg.critic.handoffTemplate,
                includeBaseFeedback: Boolean(cfg.critic.includeBaseFeedbackInHandoff),
                embedDraftAndInput: delivery === 'inline_text' || delivery === 'both',
            });

            // Re-verify chat remained intact while critic ran
            if (!sameJob(job) || !matches(attempt, getContext())) {
                throw new Error('审稿期间聊天或回复已变化，已安全保留原稿');
            }
            if (composerBusy()) {
                throw new Error('输入框中出现了新草稿或附件，本次重写已停止');
            }
            job.stage = 'rewrite';
        }

        // ===== Stage 2: Native Rewriter Execution =====
        await waitForKnotsWriteWindow(job, () => matches(attempt));
        if (composerBusy()) throw new Error('输入框中出现了新草稿或附件，本次重写已停止');
        setStatus(isDual ? '阶段 2/2 准备重写正文' : '正在准备重写');
        if (cfg.deferMvuExtraAnalysis) {
            const deferRes = prepareDeferredMvuForJob(ctx, job);
            job.mvuDeferred = deferRes.active;
            job.mvuSeedRollback = deferRes.seeded ? deferRes.rollbackInfo : null;
        }
        prepareMvu(job);
        const instruction = finalFeedbackToRewriter + (job.mvu?.active ? mvuFeedback : '');
        const routeSelection = { ...settings() };
        const independentApi = Boolean(routeSelection.rewriterApiPresetId);
        // Active TT Agent runs use a frozen model connection instead of the transport hook.
        const canUseNative = canRewriteInplace();
        const ttAgent = canUseNative && await ttAgentRequiresTransportRewrite();
        const nativeRewrite = canUseNative && !(independentApi && ttAgent);
        job.preserveTtPreset = Boolean(nativeRewrite && !ttAgent && globalThis.__TAURITAVERN__
            && typeof chatCompletion.CHAT_MESSAGE_ID === 'symbol'
            && promptManagerTypes.INJECTION_POSITION?.ATTACH_EXISTING != null
            && typeof chatCompletion.promptManager?.getPromptCollection === 'function');
        if (job.preserveTtPreset) {
            if (turnUserIndex < 0 || turnUser?.extra?.[TEMP]) throw new Error('找不到触发本轮回复的玩家消息，无法附入重写任务');
            job.turnUserInput = turnUser.mes;
        }
        if (globalThis.__TAURITAVERN__) {
            const bridge = globalThis.qqj_v3_public_bridge_v1;
            job.reuseKnotsRecall = typeof bridge?.readStudioRewriteRecall === 'function';
            try {
                job.knotsRecall = await waitForKnotsWriteWindow(job, () => matches(attempt), '', () =>
                    bridge?.readStudioRewriteRecall?.({ chat: ctx.chat, messageId: job.index, message: job.source }));
                const recall = Boolean(job.knotsRecall?.recallText);
                const prequel = Boolean(job.knotsRecall?.prequelText);
                const result = !job.reuseKnotsRecall ? 'bridge-unavailable' : recall || prequel ? 'reused' : 'unavailable';
                diagnostics.record('rewrite-recall', { floor: job.index, result, recall, prequel });
            } catch (error) {
                diagnostics.record('rewrite-recall', { floor: job.index, result: 'failed', error: describeStudioError(error) });
            }
        }
        await waitForKnotsWriteWindow(job, () => matches(attempt));
        if (composerBusy()) throw new Error('输入框中出现了新草稿或附件，本次重写已停止');
        if (nativeRewrite) {
            await prepareInplace(job, instruction);
        } else {
            const { message, index } = appendFeedback(ctx, instruction, job);
            job.feedback = message;
            resetMvuFeedback(job);
            markStaging(job);
            await ctx.saveChat();
            if (!sameJob(job) || getContext().chat.at(-1) !== message) throw new Error('重写已取消或聊天已变化');
            await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_SENT, index);
            if (!sameJob(job) || getContext().chat.at(-1) !== message) throw new Error('重写已取消或聊天已变化');
            await ctx.eventSource.emit(ctx.eventTypes.USER_MESSAGE_RENDERED, index);
            if (!sameJob(job) || getContext().chat.at(-1) !== message) throw new Error('重写已取消或聊天已变化');
            resetMvuFeedback(job);
        }
        if (!sameJob(job)) throw new Error('重写已取消或聊天已变化');
        if (composerBusy()) throw new Error('输入框中出现了新草稿或附件，本次重写已停止');
        if (job.mvu?.active && (!job.mvuDeferred || mvuBusy())) {
            setStatus('等待 MVU 解析窗口');
            await waitMvuWindow(mvuReadyAt, () => sameJob(job) && (job.inplace
                ? ownsInplace(job, { expectedSwipe: job.attempt.swipeId, checkDraft: true })
                : getContext().chat.at(-1) === job.feedback));
            if (composerBusy()) throw new Error('输入框中出现了新草稿或附件，本次重写已停止');
        }

        const ownsStagedReply = () => job.inplace
            ? ownsInplace(job, { expectedSwipe: job.attempt.swipeId, checkDraft: true })
            : ownsTail(job);
        await waitForKnotsWriteWindow(job, ownsStagedReply);
        if (composerBusy()) throw new Error('输入框中出现了新草稿或附件，本次重写已停止');
        job.route = routing.acquire(routeSelection, data => sameJob(job) && job.generating
            && (independentApi ? Boolean(job.rewriteRequestType) && data?.type === job.rewriteRequestType : !mvuBusy()));
        job.presetRoute = presetRouting.acquire({ ...settings() });
        job.networkLabelAtStart = document.querySelector('#generation_network_status > [role="status"]');
        const liveCtx = getContext();
        job.extraPromptPlan = buildRewriterPromptPlan(settings(), job.pipelineMode);
        applyRewriterExtensionPrompts(liveCtx, job, job.inplace ? 'swipe' : 'normal', {
            fallbackTailToInChat: liveCtx.mainApi !== 'openai',
            promptTypes: core.extension_prompt_types,
            promptRoles: core.extension_prompt_roles,
        });
        job.extraPromptArmed = Boolean(job.extraPromptPlan?.enabled);
        job.apiErrorLabel = apiErrorLabel(liveCtx);
        job.previousStream = liveCtx.streamingProcessor ?? core.streamingProcessor;
        job.generating = true;
        const presetSuffix = job.presetRoute?.active ? ` · 预设：${job.presetRoute.label}` : '';
        setStatus(`${isDual ? '阶段 2/2 正在重写' : (automatic ? '正在自动重写' : '正在重写')} · ${job.route.label}${presetSuffix}`);
        let last;
        try {
            if (job.inplace) last = await generateInplace(job);
            else { await getContext().generate('normal', { automatic_trigger: true }); last = getContext().chat.at(-1); }
        } catch (error) {
            if (job.ttRewriteError) throw new Error(job.ttRewriteError, { cause: error });
            if (!job.stopRequested || !job.stoppedDraft || !sameJob(job)) throw error;
        } finally {
            job.generationFinished = true;
            clearRewriterExtraPrompts(getContext(), job);
            job.restoreTtPromptCollection?.();
            // Release connection route before presetRoute triggers saveSettingsDebounced()
            // so MVU waiting periods never persist temporary rewrite connection settings.
            job.route?.release();
            job.presetRoute?.release();
            if (job.replyReceivedAt != null) job.recordSaveStep('host-generation-tail', job.replyReceivedAt);
        }
        if (job.ttRewriteError) throw new Error(job.ttRewriteError);
        if (job.stopRequested && job.stoppedDraft) last = job.stoppedDraft;
        if (!sameJob(job)) throw new Error('重写已取消或聊天已变化');
        job.route?.assertApplied?.();
        if (!last || (!job.inplace && last === job.source) || last.is_user || last.is_system || !last.mes?.trim() || last.mes.trim() === '...') {
            throw new Error('未收到可用的重写正文');
        }
        confirmRewrite(job, last);
        const liveResult = last;
        let commitTarget = last;
        if (job.inplace) {
            const liveChat = getContext().chat;
            job.resultIndex = liveChat.indexOf(liveResult);
            job.expectedResultSwipe = job.source.swipe_id ?? job.targetSwipe;
            job.expectedResultSwipeCount = Array.isArray(job.source.swipes) ? job.source.swipes.length : 1;
            commitTarget = structuredClone(liveResult);
            if (job.mvu) {
                if (!Array.isArray(liveResult.variables)) liveResult.variables = [];
                commitTarget.variables = liveResult.variables;
            }
        }
        const ownsResult = () => job.inplace
            ? ownsInplace(job, {
                expectedSwipe: job.expectedResultSwipe ?? null,
                expectedSwipeCount: job.expectedResultSwipeCount ?? null,
            }) && (job.resultIndex < 0 || (getContext().chat[job.resultIndex] === liveResult
                && liveResult.mes === commitTarget.mes))
            : ownsStagedReply() && (job.stopRequested || getContext().chat.at(-1) === last);
        await waitForKnotsWriteWindow(job, ownsResult, '重写稿已收到 · ');
        if (!job.stopRequested) setStatus(job.mvu?.active ? '正在整理重写稿的 MVU 变量' : '正在保存重写稿');
        await finishMvu(job, commitTarget, () => sameJob(job) && ownsResult());
        if (job.inplace) await waitForPendingTtSave(job);
        await waitForKnotsWriteWindow(job, ownsResult, '重写稿已收到 · ', () => {
            if (!job.stopRequested) setStatus('正在保存重写稿');
            if (job.inplace && job.mvu && Array.isArray(liveResult.variables) && liveResult.variables !== commitTarget.variables) {
                commitTarget.variables = liveResult.variables;
            }
            job.timing.finishedAt ??= Date.now();
            return job.inplace ? commitInplace(job, commitTarget) : collapse(job, last);
        });
        if (job.unconfirmed) {
            const note = job.unconfirmed + '，已保留初稿和候选页，请核对正文。';
            setStatus(note);
            globalThis.toastr?.info(note);
            return;
        }
        job.completed = true;
        void notifySavedRewrite(ctx, job).catch(error => {
            diagnostics.record('rewrite-handoff-failed', { floor: job.index, error: describeStudioError(error) });
            console.warn('[Auto Rewrite] Saved rewrite notification', error);
        });
        if (isDual && job.critiqueSaved && !job.draftRemoved) {
            markCritiqueStage2Result({
                chatKey: job.key,
                floorIndex: job.index,
                swipeId: job.attempt.swipeId,
                draftText: job.attempt.text,
                failed: false,
                error: '',
            });
        }
        if (!job.stopRequested && !job.cancelled && job.quickUsedText) {
            const currentQuick = getQuickDraft(job.key);
            if (currentQuick.text.trim() === job.quickUsedText) {
                currentQuick.text = '';
                currentQuick.open = false;
            }
        }
        const completionStatus = job.stopRequested
            ? '已停止，当前重写稿已保留，原稿仍在上一版'
            : job.draftRemoved ? '重写已完成，已删除本轮初稿，可从工作台恢复'
            : job.draftRemovalFailed ? '重写已保存，初稿删除未保存，已保留初稿'
            : (isDual
                ? (job.reusedCritique ? '已复用保存的审稿意见完成重写，可在工作台查看字级对比' : '双模型审校重写已完成，可在工作台查看字级对比')
                : '重写已完成，原稿已保存为上一版');
        setStatus(completionStatus);
        if (job.mvuDeferred && !job.stopRequested && !job.cancelled) {
            setStatus(cfg.deferDatabaseUpdate ? '重写已完成，正在触发 MVU 额外模型解析与数据库更新…' : '重写已完成，正在触发 MVU 额外模型解析…');
            scheduleDeferredTask(() => {
                const liveCtx = getContext();
                if (!installed || running || !isIdle(liveCtx) || chatKey(liveCtx) !== job.key || liveCtx.chat[job.index] !== job.source) return;
                void triggerMvuExtraAnalysis(liveCtx).then(res => {
                    if (!installed || running || chatKey() !== job.key) return;
                    if (res.triggered) {
                        if (!cfg.deferDatabaseUpdate) setStatus('重写已完成，已触发 MVU 额外模型解析');
                    } else {
                        setStatus(completionStatus);
                        globalThis.toastr?.info(`重写稿已保留；未能自动触发 MVU 额外模型解析（${res.reason}），请手动点击 MVU 按钮解析。`, '墨韵审校');
                    }
                }).catch(err => {
                    console.warn('[Auto Rewrite] Deferred MVU extra analysis failed:', err);
                });
            }, 150);
        } else if (job.mvuPending) {
            globalThis.toastr?.info(job.stopRequested
                ? '重写稿已保留；变量尚未解析完成，暂沿用本轮初始状态，请在正文完整后重新解析变量。'
                : '重写稿已保留；未收到新的 MVU 变量快照，已暂沿用本轮初始变量，如需更新请手动重新解析变量。');
        }
        if (cfg.deferDatabaseUpdate && !job.stopRequested && !job.cancelled) {
            if (!job.mvuDeferred) setStatus('重写已完成，正在触发数据库增量更新…');
            scheduleDeferredTask(() => {
                const liveCtx = getContext();
                if (!installed || running || !isIdle(liveCtx) || chatKey(liveCtx) !== job.key || liveCtx.chat[job.index] !== job.source) return;
                void triggerDatabaseUpdate().then(res => {
                    if (!installed || running || chatKey() !== job.key) return;
                    if (res.triggered) {
                        setStatus(job.mvuDeferred ? '重写已完成，已触发 MVU 解析与数据库更新' : '重写已完成，已触发数据库增量更新');
                    } else {
                        setStatus(completionStatus);
                        globalThis.toastr?.info(`重写稿已保留；未能自动触发数据库更新（${res.reason}）。`, '墨韵审校');
                    }
                }).catch(err => {
                    console.warn('[Auto Rewrite] Deferred database update failed:', err);
                });
            }, job.mvuDeferred ? 450 : 200);
        }
    } catch (error) {
        diagnostics.record('rewrite-failed', { floor: job.index, stage: job.stage,
            status: diagnosticStatus, error: describeStudioError(error) });
        job.timing.finishedAt ??= Date.now();
        if (isDual && job.critiqueSaved && !job.savedOnlyCancel && !job.completed) {
            markCritiqueStage2Result({
                chatKey: job.key,
                floorIndex: job.index,
                swipeId: job.attempt.swipeId,
                draftText: job.attempt.text,
                failed: true,
                error: error?.message || '阶段 2 重写未完成',
            });
        }
        if (!job.settled && job.stopRequested && job.stoppedDraft && sameJob(job)) {
            setStatus('已停止，重写稿已保留，收尾未完成；请保留正文并刷新恢复');
            globalThis.toastr?.warning(status);
        } else if (!job.settled) {
            const restored = (job.inplace || job.feedback || job.mvu)
                ? await (job.inplace ? restoreInplace(job) : restore(job)).catch(cleanupError => { console.error('[Auto Rewrite] Cleanup', cleanupError); return false; })
                : true;
            if (job.mvuSeedRollback && chatKey() === job.key && getContext().chat[job.index] === job.source) {
                rollbackDeferredMvuSeed(job.source, job.mvuSeedRollback);
                void getContext().saveChat?.().catch(() => {});
            }
            if (installed && chatKey() === job.key) {
                if (job.savedOnlyCancel) {
                    setStatus('审稿意见已保存，点「复用审稿重写」可免重审直接重写');
                    globalThis.toastr?.success('审稿意见已暂存！切好模型或随时点击「复用审稿重写」即可直接执行阶段 2。', '墨韵审校');
                } else {
                    const savedHint = isDual && job.critiqueSaved ? '（审稿意见已保存，点「复用审稿重试」免重跑第一轮）' : '';
                    setStatus(job.preserveExternalSwipe
                        ? '重写已取消，已保留当前编辑或版本'
                        : restored
                        ? (job.cancelled
                            ? (isDual && job.critiqueSaved ? '重写已取消，原稿与审稿意见均已保留' : '重写已取消，原稿已恢复')
                            : `重写未完成，原稿已保留${savedHint}`)
                        : '聊天已变化，保留记录供检查，未覆盖新内容');
                    if (!job.cancelled) globalThis.toastr?.warning(`${status}：${error.message}`);
                }
            }
        } else if (installed && chatKey() === job.key) {
            setStatus('回复版本已保留，保存或界面更新未完成');
            globalThis.toastr?.warning(status);
        }
        if (!job.cancelled) console.error('[Auto Rewrite]', error);
    } finally {
        if (chatKey() === job.key) {
            const requestStructure = job.preserveTtPreset && (job.requestStructure ?? {
                ...compareTtRequestStructure(job.draftRequestStructure, null),
                skipCotInstruction: 'unverified',
            });
            diagnostics.record('rewrite-ended', { floor: job.index,
                result: job.completed ? 'saved' : job.cancelled ? 'cancelled' : 'incomplete',
                stopped: Boolean(job.stopRequested), cleanup: job.draftCleanupResult ?? null,
                ...(requestStructure && { sourcePage: job.attempt.swipeId + 1, requestStructure }),
            });
        }
        job.criticAbort?.abort();
        if (job.cancelled) ui?.cancelActiveDialog?.();
        clearInplacePrompts(job);
        clearRewriterExtraPrompts(getContext(), job);
        job.route?.release();
        job.presetRoute?.release();
        job.notice?.finish(Boolean(job.completed && !job.cancelled && !job.stopRequested));
        showStaging();
        if (running === job) running = null;
        notifyRewriteActivity();
        ui?.sync();
        ui?.refresh();
        if (installed && chatKey() !== job.key) {
            void recoverInterrupted();
        }
    }
}

async function recoverInterrupted() {
    if (!installed || running || !isIdle()) return;
    try {
        const inplace = await recoverInplace();
        const recovered = inplace || await recover();
        if (recovered === 'stopped') setStatus('已恢复停止时保留的重写稿，原稿仍在上一版');
        else if (recovered) setStatus('已清理中断的重写，原稿已恢复');
    } catch (error) {
        console.error('[Auto Rewrite] Recovery', error);
    }
    ui?.refresh();
}

function registerSlashCommands(ctx) {
    const Parser = ctx?.SlashCommandParser;
    const Cmd = ctx?.SlashCommand;
    if (!Parser || typeof Parser.addCommandObject !== 'function' || !Cmd || typeof Cmd.fromProps !== 'function') return;
    const commands = [
        { name: 'rewrite', helpString: '打开「正文重写 · 审校工作台」独立界面。', callback: async () => { ui?.openWorkbench?.('overview'); return ''; } },
        { name: 'rewrite-diff', helpString: '打开「正文重写 · 审校工作台」的多版本对比与 AI 审析页。', callback: async () => { ui?.openWorkbench?.('diff'); return ''; } },
        { name: 'rewrite-now', helpString: '立即重写当前最新一条 AI 回复。', callback: async () => { await manualRewrite(); return ''; } },
        { name: 'rewrite-reuse', helpString: '双模型模式下跳过阶段 1，直接复用本楼已保存的审稿意见执行阶段 2 重写。', callback: async () => { await reuseSavedCritiqueRewrite(); return ''; } },
    ];
    for (const def of commands) {
        try {
            Parser.addCommandObject(Cmd.fromProps({ ...def, returns: '空字符串' }));
            if (!registeredCommands.includes(def.name)) registeredCommands.push(def.name);
        } catch (err) {
            console.warn(`[Auto Rewrite] Slash command /${def.name} skipped:`, err);
        }
    }
}

function suppressLegacyAutoRewrite(notify = false) {
    const legacy = globalThis[LEGACY_RUNTIME];
    if (legacy && typeof legacy.disable === 'function') {
        try {
            legacy.disable();
            delete globalThis[LEGACY_RUNTIME];
            if (notify) {
                globalThis.toastr?.warning(
                    '检测到同时安装了旧版「正文重写」，已自动接管停用旧版；建议在「管理扩展」中卸载或禁用旧版以免冲突。',
                    '墨韵审校',
                );
            }
            return true;
        } catch (err) {
            console.warn('[Auto Rewrite Studio] Failed suppressing legacy extension:', err);
        }
    }
    return false;
}

export function enable() {
    if (installed) return;
    globalThis[STUDIO_RUNTIME]?.disable?.();
    const tookOverLegacy = suppressLegacyAutoRewrite(false);
    installed = true;
    scheduler = createBackgroundScheduler(drainQueue);
    globalThis[STUDIO_RUNTIME] = {
        disable, willAutoRewriteDraft, isRewriteOutputPending, hasRewriteWork, usesPreparedKnotsRecall,
        defersAutomaticCharacterAnalysis, recordKnotsTiming,
    };
    globalThis.autoRewriteStudioCaptureTtPrompt = captureTtRewritePrompt;
    const ctx = getContext();
    const { eventTypes: events } = ctx;
    const cleanCurrentPage = id => clearInheritedRevisions(getContext().chat[Number(id)]);
    const cleanLatestFloor = () => clearInheritedRevisions(getContext().chat.at(-1), { history: true });
    // Clear a carried marker before other plugins inspect the generation.
    // Some hosts populate swipe_info only after the message is received.
    for (const type of new Set([events.MESSAGE_SWIPED, events.MESSAGE_RECEIVED, events.CHARACTER_MESSAGE_RENDERED])) {
        subscribe(type, cleanCurrentPage, { first: true });
    }
    subscribe(events.CHAT_CHANGED, cleanLatestFloor, { first: true });
    subscribe(events.CHAT_LOADED, cleanLatestFloor, { first: true });
    cleanLatestFloor();
    if (globalThis.__TAURITAVERN__) {
        for (const [eventName, operation] of [
            [events.MESSAGE_SENT, 'message-sent'],
            [events.MESSAGE_RECEIVED, 'message-received'],
            [events.CHARACTER_MESSAGE_RENDERED, 'character-message-rendered'],
            [events.ITEMIZED_PROMPTS_SAVED, 'itemized-prompts-saved'],
            [events.CHAT_COMPLETION_PROMPT_READY, 'chat-completion-prompt-ready'],
            [events.GENERATE_AFTER_COMBINE_PROMPTS, 'combined-prompts'],
            [events.GENERATE_AFTER_DATA, 'prepared-generation-data'],
            [events.CHAT_COMPLETION_SETTINGS_READY, 'chat-completion-settings-ready'],
        ]) {
            subscribe(eventName, (floor, type) => {
                ttSaveQueue.sample();
                diagnostics.record('tt-host-event', readTimingFields({
                    operation, floor, generationType: typeof type === 'string' ? describeStudioGeneration(type) : undefined,
                }));
            });
        }
        subscribe(events.GENERATION_AFTER_COMMANDS, (type, _options, dryRun) => {
            if (!dryRun) diagnostics.record('tt-host-event', {
                operation: 'generation-after-commands', generationType: describeStudioGeneration(type),
            });
        });
        subscribe(events.CHAT_COMPLETION_SETTINGS_READY, observeTtRequestStructure);
    }
    if (tookOverLegacy) {
        setTimeout(() => {
            globalThis.toastr?.warning(
                '检测到同时安装了旧版「正文重写」，已自动停用旧版由审校工作台接管；建议在「管理扩展」中卸载旧版。',
                '墨韵审校',
            );
        }, 1800);
    }

    ui = createWorkbenchUI({
        getSettings: settings,
        saveSettings,
        getView: view,
        getMvuExtraStatus: () => inspectMvuExtraStatus(getContext()),
        getDatabaseUpdateStatus: () => inspectDatabaseUpdateStatus(),
        getStoryOracleStatus: () => inspectStoryOracleStatus(getContext()),
        getMultiVersionFloors,
        getRevisionHistory,
        getDeletedDrafts,
        onRestoreDraft: restoreDeletedDraft,
        readDiagnostics,
        onDiagnosticError: (event, error) => diagnostics.record(event, { error: describeStudioError(error) }),
        savePromptSnapshot,
        restorePromptSnapshot,
        onVersions: openVersions,
        onRewrite: manualRewrite,
        onReuseCritiqueRewrite: reuseSavedCritiqueRewrite,
        onSaveCritiqueEdit: saveCritiqueEditForReply,
        onClearSavedCritique: clearSavedCritiqueForReply,
        onCancelJob: cancelOngoingJob,
        onApplyQuickAndRewrite: applyQuickAndRewrite,
        onJump: jump,
        getRouting: () => routing.describe(settings()),
        onRoute: value => { Object.assign(settings(), value); saveSettings(); },
        getPresetRouting: () => presetRouting.describe(settings()),
        onPresetRoute: value => { Object.assign(settings(), value); saveSettings(); },
        onRefreshModels: signal => diagnoseOperation('rewriter-models', () => routing.refreshModels({ ...settings() }, signal)),
        onMainProfile: id => { routing.setMainProfile(id); ui?.sync(); ui?.refresh(); },
        onMainModel: model => { routing.setMainModel(model); ui?.sync(); ui?.refresh(); },
        onRefreshMainModels: signal => diagnoseOperation('host-models', () => routing.refreshModels({ profileId: '', model: '' }, signal)),
        onMutation: () => markStaging(running),
        onAuto: value => {
            settings().auto = value;
            saveSettings();
            if (!value) clearPending();
            if (!running) setStatus(value ? '等待下一次生成' : '自动重写已关闭');
        },
        onQuickChange: updateQuickDraft,
        onLibraryChange: () => { saveSettings(); ui?.sync(); ui?.refresh(); },
        onRestoreBuiltins: () => {
            const changed = ensureBuiltinFeedbackPresets(settings(), { forceRestore: true });
            if (changed) saveSettings();
            ui?.sync();
            ui?.refresh();
            return changed;
        },
        getDefaults: () => ({
            DEFAULT_FEEDBACK_NAME,
            DEFAULT_FEEDBACK,
            EXTENDED_FEEDBACK_NAME,
            EXTENDED_FEEDBACK,
            DEFAULT_CRITIC_SYSTEM_PROMPT,
            DEFAULT_DUAL_HANDOFF_TEMPLATE,
        }),
    });

    ui.install();
    registerSlashCommands(ctx);

    storyOracleBridge = createStoryOracleBridge({
        getContext,
        isEnabled: () => Boolean(settings().deferStoryOracleDiagnose),
        isSingleChat,
        isMvuDeferred: () => Boolean(running?.mvuDeferred || settings().deferMvuExtraAnalysis),
        isRewritingNow: id => {
            if (!running || !running.generating || running.cancelled || running.stopRequested || running.stage !== 'rewrite') {
                return false;
            }
            const numId = Number(id);
            if (running.inplace) {
                return ownsInplace(running) && numId >= running.index;
            }
            return ownsTail(running) && numId > running.index + 1;
        },
    });
    storyOracleBridge.install(ctx);

    subscribe(events.APP_READY, () => {
        suppressLegacyAutoRewrite(true);
        storyOracleBridge?.ensureOrder(getContext());
        ui?.install();
        void recoverInterrupted();
    });
    subscribe(events.SETTINGS_LOADED, () => { ui?.sync(); ui?.refresh(); });
    for (const type of [
        events.CONNECTION_PROFILE_CREATED, events.CONNECTION_PROFILE_UPDATED,
        events.CONNECTION_PROFILE_DELETED, events.CONNECTION_PROFILE_LOADED,
        events.CHATCOMPLETION_MODEL_CHANGED, events.SETTINGS_UPDATED,
        events.OAI_PRESET_CHANGED_AFTER, events.PRESET_CHANGED, events.PRESET_DELETED,
        events.CHARACTER_DELETED,
    ]) {
        if (type) subscribe(type, () => { ui?.sync(); ui?.refresh(); });
    }
    subscribe(events.PRESET_RENAMED, data => {
        let changed = false;
        if (data?.apiId === 'openai' && data.oldName && settings().rewriterPreset === data.oldName) {
            settings().rewriterPreset = String(data.newName || '');
            changed = true;
        }
        if (data?.apiId && data.oldName && data.newName) {
            if (rebindPreset(settings(), data.apiId, data.oldName, data.newName)) changed = true;
        }
        if (changed) saveSettings();
        ui?.sync(); ui?.refresh();
    });
    subscribe(events.CHARACTER_RENAMED, (oldAvatar, newAvatar) => {
        if (rebindCharacter(settings(), oldAvatar, newAvatar)) saveSettings();
        ui?.sync(); ui?.refresh();
    });
    subscribe(events.GENERATION_STARTED, (type, options, dryRun) => {
        if (dryRun) return;
        if (type === 'swipe') clearInheritedRevisions(getContext().chat.at(-1));
        observeTtGeneration(type);
        storyOracleBridge?.ensureOrder(getContext());
        if (running && mvuBusy()) {
            if (running?.inplace) clearInplacePrompts(running);
            clearRewriterExtraPrompts(getContext(), running);
            return;
        }
        if (running) {
            if (running.stage === 'critique') {
                // Allow aux API (e.g. same_as_main generateRaw / quiet) during critique stage without self-cancelling
                if (type === 'quiet') return;
                running.cancelled = true;
                running.criticAbort?.abort();
                ui?.cancelActiveDialog?.();
                running.timing.finishedAt ??= Date.now();
                setStatus('已由其他生成流程接管');
                return;
            }
            if (running.inplace) {
                if (type === 'quiet') {
                    clearInplacePrompts(running);
                    clearRewriterExtraPrompts(getContext(), running, { keepArmed: true });
                    return;
                }
                const rootSwipe = running.awaitingNativeSwipe && !running.nativeStarted && type === 'swipe';
                const toolContinuation = running.nativeStarted && type === 'normal' && ownsInplace(running)
                    && getContext().chat.slice(running.index + 1).some(m => Array.isArray(m.extra?.tool_invocations));
                if (rootSwipe || toolContinuation) {
                    running.replyReceipt = null;
                    running.nativeStarted = true;
                    running.rewriteRequestType = type;
                    running.validateTtRewritePrompt = false;
                    running.ttRequestReady = false;
                    updateInplacePrompts(running, type);
                    const curCtx = getContext();
                    applyRewriterExtensionPrompts(curCtx, running, type, {
                        fallbackTailToInChat: curCtx.mainApi !== 'openai',
                        promptTypes: core.extension_prompt_types,
                        promptRoles: core.extension_prompt_roles,
                    });
                    running.extraPromptArmed = Boolean(running.extraPromptPlan?.enabled);
                    return;
                }
                running.cancelled = true;
                ui?.cancelActiveDialog?.();
                clearRewriterExtraPrompts(getContext(), running);
                clearInplacePrompts(running);
                running.route?.release();
                running.presetRoute?.release();
                running.timing.finishedAt ??= Date.now();
                setStatus('已由其他生成流程接管');
                return;
            }
            if (type === 'quiet') {
                clearRewriterExtraPrompts(getContext(), running, { keepArmed: true });
                return;
            } else if (!running.inplace && running.generating && options?.automatic_trigger) {
                running.replyReceipt = null;
                running.rewriteRequestType = type || 'normal';
                const curCtx = getContext();
                applyRewriterExtensionPrompts(curCtx, running, type || 'normal', {
                    fallbackTailToInChat: curCtx.mainApi !== 'openai',
                    promptTypes: core.extension_prompt_types,
                    promptRoles: core.extension_prompt_roles,
                });
                running.extraPromptArmed = Boolean(running.extraPromptPlan?.enabled);
                return;
            }
            if (!running.generating || !options?.automatic_trigger) {
                running.cancelled = true;
                ui?.cancelActiveDialog?.();
                clearRewriterExtraPrompts(getContext(), running);
                if (running.inplace) clearInplacePrompts(running);
                running.route?.release();
                running.presetRoute?.release();
                running.timing.finishedAt ??= Date.now();
                setStatus('已由其他生成流程接管');
            }
            return;
        }
        // Background extensions can start a quiet request while the original
        // reply is still being finalized. That isn't a new visible reply.
        if (type === 'quiet') return;
        clearPending();
        const ctx = getContext();
        const startTail = ctx.chat.at(-1);
        // TT selects the next index before it puts the new swipe in the array.
        const newSwipeId = type === 'swipe' && Array.isArray(startTail?.swipes) && startTail.swipe_id === startTail.swipes.length
            ? startTail.swipe_id
            : null;
        cycle = {
            id: ++sequence,
            startedAt: Date.now(),
            key: chatKey(ctx),
            startLength: ctx.chat.length,
            startTail,
            newSwipeId,
            type,
            firstReply: type == null || type === '' || type === 'normal',
            attempted: false,
            eligible: [undefined, null, '', 'normal', 'regenerate', 'swipe'].includes(type) && isSingleChat(ctx),
        };
        diagnostics.record('host-generation', { type: describeStudioGeneration(type),
            eligible: cycle.eligible, auto: Boolean(settings().auto) });
        if (globalThis.__TAURITAVERN__ && typeof core.waitForGenerationIdle === 'function'
            && cycle.firstReply && cycle.eligible && hasAutomaticRewriteInput(settings(), cycle.key)) {
            const generation = cycle;
            setNormalRewriteCseHold(generation);
            // TT can signal GENERATION_ENDED before rendering the draft. Release here only if it never queued.
            void core.waitForGenerationIdle().then(() => {
                if (normalRewriteCseHold === generation && !generation.attempted && pending?.cycleId !== generation.id) {
                    setNormalRewriteCseHold(null);
                }
            });
        }
        ui?.refresh();
    });
    subscribe(events.MESSAGE_RECEIVED, (id, type) => {
        if (running?.generating && !running.generationFinished && !running.stopRequested
            && type !== 'quiet' && sameJob(running) && Number(id) === getContext().chat.length - 1
            && (running.inplace ? ownsInplace(running) : ownsTail(running))) {
            const ctx = getContext();
            const index = Number(id);
            const message = ctx.chat[index];
            const page = message.swipe_id ?? 0;
            if (message.is_user || message.is_system || (running.inplace && message === running.source
                && (!running.nativeStarted || page !== running.targetSwipe))) return;
            running.replyReceipt = { message, index, page, stream: replyStream(running, ctx, index), body: message.mes };
            running.responseError ||= rewriteResponseError(message.mes, running.apiErrorLabel);
            running.replyReceivedAt ??= performance.now();
            setStatus(mvuBusy() ? '正文已收到，正在解析 MVU 变量' : '正文已收到，正在完成酒馆收尾');
        }
        markStaging(running);
        ui?.refresh();
    }, { first: true });
    subscribe(events.CHARACTER_MESSAGE_RENDERED || events.MESSAGE_RECEIVED, captureAutomaticReply);
    subscribe(events.GENERATION_ENDED, () => {
        if (globalThis.__TAURITAVERN__ && observedTtGeneration) {
            diagnostics.record('tt-host-event', { operation: 'generation-ended-signal', ...observedTtGeneration });
            if (typeof core.waitForGenerationIdle !== 'function') observedTtGeneration = null;
            ttSaveQueue.sample();
        }
        storyOracleBridge?.restore?.();
        if (!running) mvuReadyAt = Date.now() + 3100;
        ui?.refresh();
        queue();
    });
    subscribe('generation-notifications:finished', queue);
    const cancelEditedRewrite = job => {
        if (job.inplace) job.preserveExternalSwipe = true;
        job.cancelled = true;
        job.criticAbort?.abort();
        ui?.cancelActiveDialog?.();
        if (job.inplace) clearInplacePrompts(job);
        clearRewriterExtraPrompts(getContext(), job);
        job.route?.release();
        job.presetRoute?.release();
        job.timing.finishedAt ??= Date.now();
    };
    subscribe(events.MESSAGE_EDITED, id => {
        const numId = Number(id);
        if (pending && numId === pending.index) {
            clearPending();
            cycle = null;
            setStatus('回复已编辑，已取消本次自动重写');
        }
        if (running && !running.settled && numId === running.index) {
            cancelEditedRewrite(running);
            setStatus('目标回复已编辑，已安全取消本次重写');
        }
    });
    subscribe(events.MESSAGE_SWIPE_DELETED, data => {
        const id = Number(data?.messageId);
        if (pending && id === pending.index) {
            clearPending();
            cycle = null;
            setStatus('回复版本已变化，已取消本次自动重写');
        }
        if (running?.inplace && !running.settled && id === running.index) {
            cancelEditedRewrite(running);
            setStatus('目标回复的版本已删除，已取消重写');
        }
    });
    subscribe(events.MESSAGE_SWIPED, async id => {
        const currentCtx = getContext();
        const numId = Number(id);
        if (running) {
            if (!running.settled && numId === running.index && currentCtx.chat[numId] === running.source) {
                const curSwipe = running.source.swipe_id ?? 0;
                const allowedSwipes = new Set([running.attempt?.swipeId]);
                if (running.inplace && Number.isInteger(running.targetSwipe)) allowedSwipes.add(running.targetSwipe);
                if (Number.isInteger(running.expectedResultSwipe)) allowedSwipes.add(running.expectedResultSwipe);
                const deviatedAfterGen = running.generationFinished && Number.isInteger(running.expectedResultSwipe)
                    && curSwipe !== running.expectedResultSwipe;
                const deviatedBeforeGen = !running.generating && curSwipe !== running.attempt?.swipeId;
                if (deviatedAfterGen || deviatedBeforeGen || !allowedSwipes.has(curSwipe)) {
                    cancelEditedRewrite(running);
                    setStatus('目标楼层版本已切换，已安全取消本次重写');
                }
            }
            return;
        }
        if (numId !== currentCtx.chat.length - 1) return;
        if (syncMvuChat(currentCtx.chat[numId])) await currentCtx.saveChat();
    });
    subscribe(events.STREAM_TOKEN_RECEIVED, allowDeferredCseDuringRewrite);
    subscribe(events.GENERATE_AFTER_DATA, (data, dryRun) => {
        const job = running;
        if (dryRun || !job?.validateTtRewritePrompt || !sameJob(job)) return;
        job.validateTtRewritePrompt = false;
        const delivered = Array.isArray(data?.prompt) && data.prompt.some(message => message.role === 'user'
            && (Array.isArray(message.content) ? message.content.some(part => part?.text?.includes(TT_REWRITE_TASK_END))
                : message.content?.includes(TT_REWRITE_TASK_END)));
        if (delivered) {
            job.ttRequestReady = true;
            return;
        }
        job.ttRewriteError = 'TT 请求未能容纳本轮重写任务，已保留原稿';
        core.stopGeneration();
    });
    subscribe(events.CHAT_COMPLETION_PROMPT_READY, eventData => {
        if (!eventData || eventData.dryRun || eventData.type === 'quiet' || !Array.isArray(eventData.chat)) return;
        if (!running || !running.generating || running.cancelled || running.stage !== 'rewrite' || !running.extraPromptArmed) return;
        if (mvuBusy()) return;
        const curCtx = getContext();
        applyTailRewriterPrompts(eventData.chat, running, {
            substituteParams: typeof curCtx?.substituteParams === 'function' ? text => curCtx.substituteParams(text) : undefined,
        });
    });
    subscribe(events.GENERATION_STOPPED, generationId => {
        if (globalThis.__TAURITAVERN__ && observedTtGeneration) {
            diagnostics.record('tt-host-event', { operation: 'generation-stopped', ...observedTtGeneration });
            if (typeof core.waitForGenerationIdle !== 'function') observedTtGeneration = null;
            ttSaveQueue.sample();
        }
        if (typeof generationId === 'string' && generationId) return;
        storyOracleBridge?.restore?.();
        if (running?.ttRewriteError) return;
        clearPending();
        cycle = null;
        const job = running;
        if (job && !job.cancelled) {
            if (job.stage === 'critique') {
                job.cancelled = true;
                job.criticAbort?.abort();
                ui?.cancelActiveDialog?.();
                job.timing.finishedAt ??= Date.now();
                setStatus('已停止独立审稿');
                return;
            }
            const draft = stoppedReply(job);
            job.timing.finishedAt ??= Date.now();
            if (draft || job.settled) {
                job.stopRequested = true;
                if (draft && !job.settled) {
                    job.stoppedIndex = getContext().chat.indexOf(draft);
                    job.stoppedDraft = structuredClone(draft);
                    if (job.inplace) rememberStoppedInplace(job);
                    else rememberStoppedFallback(job);
                    clearInplacePrompts(job);
                    clearRewriterExtraPrompts(getContext(), job);
                    job.route?.release();
                    job.presetRoute?.release();
                    void getContext().saveChat().catch(error => console.error('[Auto Rewrite] Save stopped draft', error));
                }
            } else {
                job.cancelled = true;
                ui?.cancelActiveDialog?.();
                if (job.inplace) clearInplacePrompts(job);
                clearRewriterExtraPrompts(getContext(), job);
                job.route?.release();
                job.presetRoute?.release();
            }
        }
        markStaging(running);
        setStatus(job?.stopRequested ? '已停止接收，正在保存当前重写稿' : running ? '未收到重写正文，正在恢复原稿' : '已停止生成');
    });
    for (const type of [
        events.CHAT_CHANGED, events.MAIN_API_CHANGED, events.OAI_PRESET_CHANGED_BEFORE,
        events.CONNECTION_PROFILE_LOADED,
    ]) {
        subscribe(type, () => {
            if (type === events.CHAT_CHANGED) {
                stopTtObservation();
                diagnostics.reset();
            }
            storyOracleBridge?.restore?.();
            clearDeferredTimers();
            clearPending();
            cycle = null;
            if (running) {
                running.cancelled = true;
                running.criticAbort?.abort();
                ui?.cancelActiveDialog?.();
                if (running.inplace) clearInplacePrompts(running);
                clearRewriterExtraPrompts(getContext(), running);
                running.route?.release({ skipRestore: type === events.CONNECTION_PROFILE_LOADED });
                running.presetRoute?.release();
                running.timing.finishedAt ??= Date.now();
            }
            setStatus('上下文已切换，等待下一次生成');
            if (type === events.CHAT_CHANGED) ui?.onContextChanged?.();
            ui?.sync();
            void recoverInterrupted();
        });
    }
    subscribe(events.CHAT_LOADED, () => { ui?.install(); void recoverInterrupted(); });
    for (const type of [
        events.MESSAGE_SWIPED, events.MESSAGE_UPDATED, events.MESSAGE_EDITED, events.MESSAGE_DELETED,
        events.CHARACTER_MESSAGE_RENDERED, events.MORE_MESSAGES_LOADED,
    ]) {
        subscribe(type, id => ui?.refreshMessage?.(type === events.MORE_MESSAGES_LOADED ? null : id));
    }
    subscribe(events.MESSAGE_SENT, id => {
        if (running && getContext().chat[Number(id)] !== running.feedback) {
            running.cancelled = true;
            running.criticAbort?.abort();
            ui?.cancelActiveDialog?.();
            if (running.inplace) clearInplacePrompts(running);
            clearRewriterExtraPrompts(getContext(), running);
            running.route?.release();
            running.presetRoute?.release();
            running.timing.finishedAt ??= Date.now();
            showStaging();
        }
    });
    $(document).on('input.autoRewriteComposer change.autoRewriteComposer', '#send_textarea, #file_form_input', () => ui?.refresh());
    document.addEventListener('visibilitychange', resumeBackgroundWork);
    window.addEventListener('pageshow', resumeBackgroundWork);
    void recoverInterrupted();
}

function resumeBackgroundWork() {
    if (!installed) return;
    ui?.sync();
    ui?.refresh();
    queue();
    if (!document.hidden) void recoverInterrupted();
}

export function disable() {
    installed = false;
    if (globalThis.autoRewriteStudioCaptureTtPrompt === captureTtRewritePrompt) delete globalThis.autoRewriteStudioCaptureTtPrompt;
    normalRewriteCseHold = null;
    lastRecordedKnotsBlocker = null;
    notifyRewriteActivity();
    stopTtObservation();
    streamGuard.reset();
    clearDeferredTimers();
    clearPending();
    cycle = null;
    scheduler?.dispose();
    scheduler = null;
    disposeBackgroundDelays();
    document.removeEventListener('visibilitychange', resumeBackgroundWork);
    window.removeEventListener('pageshow', resumeBackgroundWork);
    const job = running;
    if (job) {
        job.cancelled = true;
        job.restoreTtPromptCollection?.();
        job.criticAbort?.abort();
        ui?.cancelActiveDialog?.();
        clearInplacePrompts(job);
        clearRewriterExtraPrompts(getContext(), job);
        job.route?.release();
        job.presetRoute?.release();
        if (job.generating) getContext().stopGeneration();
    }
    const ctx = getContext();
    storyOracleBridge?.dispose(ctx);
    storyOracleBridge = null;
    for (const [type, handler] of subscriptions.splice(0)) ctx.eventSource.removeListener(type, handler);
    const slashCommands = ctx?.SlashCommandParser?.commands;
    if (slashCommands && typeof slashCommands === 'object') {
        for (const name of registeredCommands.splice(0)) {
            delete slashCommands[name];
        }
    } else {
        registeredCommands.length = 0;
    }
    $(document).off('.autoRewriteComposer');
    ui?.dispose();
    ui = null;
    showStaging();
}

if (typeof window !== 'undefined' && typeof window.jQuery === 'function') {
    window.jQuery(enable);
}
