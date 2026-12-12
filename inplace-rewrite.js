import * as core from '../../../../script.js';
import { getContext } from '../../../extensions.js';
import { SWIPE_DIRECTION, SWIPE_SOURCE } from '../../../constants.js';
import { getRegexedString, regex_placement } from '../../regex/engine.js';
import { REVISION, keyOf, saveCompletedRewrite, saveRewriteChat, prepareDraftRemoval, applyDraftRemoval,
    rollbackDraftRemoval, markDraftRemovalSaved, notifyDraftRemoval } from './revisions.js';
import { restoreMvu, commitMvu, mergeSwipeVariables, finishMvu, mvuTransaction } from './mvu-compat.js';
import { describeSavedFieldChanges } from './src/studio-diagnostics.js';
import { buildTtRewriteTask } from './src/rewriter-prompt.js';

const TRANSACTION = 'auto_rewrite_inplace';
const VERIDIS_DIFFS = '__blai_diff_branch_meta';
const clone = value => structuredClone(value);
const info = message => ({ send_date: message.send_date, gen_started: message.gen_started,
    gen_finished: message.gen_finished, extra: clone(message.extra ?? {}) });
const usable = message => message && !message.is_user && !message.is_system
    && Boolean(message.mes?.trim()) && message.mes.trim() !== '...';
const fingerprint = text => {
    if (typeof text !== 'string') return null;
    let value = 2166136261;
    for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
    return `${text.length}:${value >>> 0}`;
};

export const canRewriteInplace = () => getContext().mainApi === 'openai'
    && typeof getContext().setExtensionPrompt === 'function' && typeof getContext().swipe?.to === 'function';

function stripTransaction(message) {
    if (!message || typeof message !== 'object') return message;
    delete message.extra?.[TRANSACTION];
    delete message.extra?.auto_rewrite_mvu;
    if (Array.isArray(message.swipe_info)) {
        for (const entry of message.swipe_info) {
            delete entry?.extra?.[TRANSACTION];
            delete entry?.extra?.auto_rewrite_mvu;
        }
    }
    return message;
}

function rebuildOriginal(source, record) {
    if (record.original) return stripTransaction(clone(record.original));
    const original = stripTransaction(clone(source));
    const swipeId = Number.isInteger(record.swipeId) ? record.swipeId : 0;
    const count = Math.max(record.swipeCount || 0, swipeId + 1);
    if (record.hadSwipes === false) {
        delete original.swipes;
        delete original.swipe_info;
    } else {
        original.swipes = Array.isArray(original.swipes) ? original.swipes.slice(0, count) : [];
        original.swipes[swipeId] = record.draft.mes;
        original.swipe_info = Array.isArray(original.swipe_info) ? original.swipe_info.slice(0, count) : [];
        original.swipe_info[swipeId] = info(record.draft);
    }
    if (record.hadSwipeId === false) delete original.swipe_id;
    else original.swipe_id = swipeId;
    original.mes = record.draft.mes;
    original.send_date = record.draft.send_date;
    original.gen_started = record.draft.gen_started;
    original.gen_finished = record.draft.gen_finished;
    if (record.draft.title === undefined) delete original.title;
    else original.title = record.draft.title;
    original.extra = clone(record.draft.extra ?? {});
    if (Array.isArray(original.variables)) original.variables = original.variables.slice(0, count);
    return original;
}

function inplaceTransaction(message, id = null) {
    const direct = message?.extra?.[TRANSACTION];
    if (direct && (id == null || direct.id === id)) return direct;
    if (Array.isArray(message?.swipe_info)) {
        for (const entry of message.swipe_info) {
            const record = entry?.extra?.[TRANSACTION];
            if (record && (id == null || record.id === id)) return record;
        }
    }
    return null;
}

export function ownsInplace(job, { expectedSwipe = null, expectedSwipeCount = null, checkDraft = false } = {}) {
    const ctx = getContext();
    if (keyOf(ctx) !== job.key || ctx.chat[job.index] !== job.source
        || !inplaceTransaction(job.source, job.id)
        || !job.prefix.every((message, i) => ctx.chat[i] === message)
        || ctx.chat.slice(job.index + 1).some(message => message.is_user)) {
        return false;
    }
    if (expectedSwipe !== null && (job.source.swipe_id ?? 0) !== expectedSwipe) {
        return false;
    }
    if (expectedSwipeCount !== null) {
        const count = Array.isArray(job.source.swipes) ? job.source.swipes.length : 1;
        if (count !== expectedSwipeCount) return false;
    }
    if (checkDraft && job.source.mes !== job.attempt?.text) {
        return false;
    }
    return true;
}

export function clearInplacePrompts(job) {
    for (const key of job?.injectionKeys ?? []) delete getContext().extensionPrompts[key];
}

export function updateInplacePrompts(job, type = 'swipe') {
    if (!job?.inplace || !ownsInplace(job)) return;
    // In a tool continuation the original draft and feedback must precede the
    // tool exchange, rather than being repeated after its results.
    const tail = getContext().chat.slice(job.index);
    const depth = type === 'swipe' ? 0 : tail.filter(m => !m.is_system || Array.isArray(m.extra?.tool_invocations)).length;
    const feedback = getRegexedString(job.inplaceFeedback, regex_placement.USER_INPUT, { isPrompt: true, depth });
    const draft = job.skipInplaceDraft ? '' : getRegexedString(job.original.mes,
        regex_placement.AI_OUTPUT, { isPrompt: true, depth: depth + 1 });
    if (job.preserveTtPreset) {
        job.ttRewriteTask = buildTtRewriteTask(job, { draft, feedback, substitute: text => getContext().substituteParams(text) });
        return;
    }
    if (job.skipInplaceDraft) {
        delete getContext().extensionPrompts[job.injectionKeys[0]];
    } else {
        // Native CC in-chat injection visits newest first (user, assistant), then
        // inserts at the start of chatHistory: assistant draft -> user feedback.
        getContext().setExtensionPrompt(job.injectionKeys[0], draft, core.extension_prompt_types.IN_CHAT,
            depth, true, core.extension_prompt_roles.ASSISTANT);
    }
    getContext().setExtensionPrompt(job.injectionKeys[1], feedback, core.extension_prompt_types.IN_CHAT,
        depth, true, core.extension_prompt_roles.USER);
}

export async function prepareInplace(job, feedback) {
    const ctx = getContext();
    job.inplaceFeedback = ctx.substituteParams(getRegexedString(feedback, regex_placement.USER_INPUT));
    if (!job.inplaceFeedback.trim()) throw new Error('修改意见被用户输入正则清空');
    job.inplace = true;
    job.injectionKeys = [`auto_rewrite_${job.id}_draft`, `auto_rewrite_${job.id}_feedback`];
    stripTransaction(job.original);
    const source = job.source;
    const hadSwipes = Array.isArray(job.original.swipes) && job.original.swipes.length > 0;
    const hadSwipeId = job.original.swipe_id !== undefined;
    source.swipes ??= [source.mes];
    if (!source.swipes.length) source.swipes.push(source.mes);
    source.swipe_id ??= 0;
    source.swipes[job.attempt.swipeId] = job.attempt.text;
    source.swipe_info ??= [];
    for (const entry of source.swipe_info) {
        delete entry?.extra?.[TRANSACTION];
        delete entry?.extra?.auto_rewrite_mvu;
    }
    const draftInfo = info(job.original);
    source.swipe_info[job.attempt.swipeId] = draftInfo;
    job.targetSwipe = source.swipes.length;
    source.extra ??= {};
    // Persist only the single draft swipe metadata (never a duplicate of all
    // swipes) so saving chat stays fast and cannot nest across retries.
    source.extra[TRANSACTION] = {
        id: job.id,
        index: job.index,
        swipeId: job.attempt.swipeId,
        swipeCount: source.swipes.length,
        hadSwipes,
        hadSwipeId,
        draft: {
            mes: job.attempt.text,
            send_date: draftInfo.send_date,
            gen_started: draftInfo.gen_started,
            gen_finished: draftInfo.gen_finished,
            title: job.original.title,
            extra: clone(draftInfo.extra),
        },
    };
    // Keep only a lightweight marker on the draft swipe_info entry: if native
    // swipe generation fails from a non-last swipe, core's endSwipe() clamps
    // to the last swipe and overwrites source.extra via syncSwipeToMes().
    source.swipe_info[job.attempt.swipeId].extra ??= {};
    source.swipe_info[job.attempt.swipeId].extra[TRANSACTION] = { id: job.id, index: job.index };
    if (job.mvu && source.extra.auto_rewrite_mvu) {
        source.swipe_info[job.attempt.swipeId].extra.auto_rewrite_mvu = clone(source.extra.auto_rewrite_mvu);
    }
    // Preserve the old swipe's MVU snapshot; native receive listeners will write
    // the rewritten state into the new slot using the prepared chat baseline.
    if (job.mvu && job.original.variables?.[job.attempt.swipeId]) {
        source.variables[job.attempt.swipeId] = clone(job.original.variables[job.attempt.swipeId]);
    }
    if (!job.preserveTtPreset) updateInplacePrompts(job);
    await ctx.saveChat();
}

export async function generateInplace(job) {
    job.awaitingNativeSwipe = true;
    // Use the arrow handler itself: it owns the new slot, busy state, streaming,
    // stop button and ordinary receive/swipe events on the existing message ID.
    await getContext().swipe.to(null, SWIPE_DIRECTION.RIGHT,
        { source: SWIPE_SOURCE.SWIPE_PICKER, forceMesId: job.index,
            forceSwipeId: job.targetSwipe, forceDuration: 0 });
    job.awaitingNativeSwipe = false;
    if (!job.nativeStarted || !ownsInplace(job)) throw new Error('原楼重写未开始或聊天已变化；请确认末页右箭头设为生成新版本');
    const result = getInplaceReply(job);
    if (result) return result;
    throw new Error('未收到可用的同楼重写正文');
}

export function getInplaceReply(job) {
    if (!job.nativeStarted || !ownsInplace(job)) return null;
    const ctx = getContext();
    for (let i = ctx.chat.length - 1; i > job.index; i--) {
        if (usable(ctx.chat[i])) return ctx.chat[i];
    }
    // The old message text can remain visible before the new slot receives data.
    // A populated target slot distinguishes a rewrite from the untouched draft.
    if (usable(job.source) && job.source.swipe_id === job.targetSwipe
        && typeof job.source.swipes?.[job.targetSwipe] === 'string'
        && job.source.swipes[job.targetSwipe].trim() && job.source.swipes[job.targetSwipe].trim() !== '...') return job.source;
    return null;
}

export function rememberStoppedInplace(job) {
    if (!ownsInplace(job) || !usable(job.stoppedDraft)) return;
    let record = job.source.extra?.[TRANSACTION];
    if (!record || record.id !== job.id || (!record.draft && !record.original)) {
        const marker = inplaceTransaction(job.source, job.id);
        if (!marker) return;
        const draftInfo = info(stripTransaction(clone(job.original)));
        job.source.extra ??= {};
        record = {
            id: job.id,
            index: job.index,
            swipeId: job.attempt.swipeId,
            swipeCount: Math.max(job.original?.swipes?.length || 0, job.attempt.swipeId + 1),
            hadSwipes: Array.isArray(job.original?.swipes) && job.original.swipes.length > 0,
            hadSwipeId: job.original?.swipe_id !== undefined,
            draft: {
                mes: job.attempt.text,
                send_date: draftInfo.send_date,
                gen_started: draftInfo.gen_started,
                gen_finished: draftInfo.gen_finished,
                title: job.original?.title,
                extra: clone(draftInfo.extra),
            },
        };
        job.source.extra[TRANSACTION] = record;
    }
    const draft = clone(job.stoppedDraft);
    delete draft.extra?.[TRANSACTION];
    delete draft.extra?.auto_rewrite_mvu;
    record.stopped = { draft, targetSwipe: job.targetSwipe, resultIndex: job.stoppedIndex,
        timing: clone(job.timing), automatic: job.automatic };
}

function supportsCombinedTtSave() {
    return Boolean(globalThis.__TAURITAVERN__)
        && (typeof core.enqueueChatSave === 'function' || typeof core.persistedChatMetadata === 'function');
}

export async function waitForPendingTtSave(job) {
    if (!supportsCombinedTtSave() || !job.removeDraftAfterAutoRewrite || job.stopRequested || job.cancelled
        || !core.isChatSaving || typeof core.enqueueChatSave !== 'function') return;
    const startedAt = performance.now();
    // Wait behind earlier saves without holding the host queue while saving ourselves.
    await core.enqueueChatSave(() => {});
    job.recordSaveStep?.('wait-tt-save-queue', startedAt);
}

function chatMetadataForSave(ctx) {
    if (typeof core.persistedChatMetadata === 'function') return core.persistedChatMetadata();
    const metadata = { ...ctx.chatMetadata };
    delete metadata.lastInContextMessageId;
    return metadata;
}

function captureSavedChat(ctx) {
    return {
        metadata: JSON.stringify(chatMetadataForSave(ctx)),
        messages: Array.from(ctx.chat, message => JSON.stringify(message)),
    };
}

function prepareVeridisDraftDiffRemoval(message, removed) {
    const table = message[VERIDIS_DIFFS];
    const branch = `swipe:${removed}`;
    if (!table || typeof table !== 'object' || Array.isArray(table)) return null;
    const keys = Object.keys(table);
    // With no branch to shift, the later Veridis deletion listener is a no-op.
    if (!keys.includes(branch) || keys.some(key => key !== branch && /^swipe:\d+$/.test(key) && Number(key.slice(6)) >= removed)) return null;
    const next = { ...table };
    delete next[branch];
    return { branch, entry: table[branch], next: keys.length === 1 ? undefined : next };
}

function describeChatChangesAfterSave(ctx, snapshot) {
    const metadata = describeSavedFieldChanges(snapshot.metadata, JSON.stringify(chatMetadataForSave(ctx)));
    const messages = [];
    let changedMessageCount = 0;
    for (let index = 0; index < Math.max(snapshot.messages.length, ctx.chat.length); index++) {
        const before = snapshot.messages[index];
        const after = JSON.stringify(ctx.chat[index]);
        if (before === after) continue;
        changedMessageCount++;
        if (messages.length < 8) messages.push({ floor: index, fields: describeSavedFieldChanges(before, after) });
    }
    return { metadata, messages, changedMessageCount, messageCountChanged: snapshot.messages.length !== ctx.chat.length };
}

export async function commitInplace(job, result) {
    if (!ownsInplace(job, {
        expectedSwipe: job.expectedResultSwipe ?? null,
        expectedSwipeCount: job.expectedResultSwipeCount ?? null,
    })) throw new Error('聊天已变化，未覆盖新的聊天内容');
    const ctx = getContext();
    const original = stripTransaction(clone(job.original));
    original.swipes ??= [original.mes];
    if (!original.swipes.length) original.swipes.push(original.mes);
    original.swipes[job.attempt.swipeId] = job.attempt.text;
    original.swipe_info = original.swipes.map((_, i) => clone(original.swipe_info?.[i] ?? {}));
    original.swipe_info[job.attempt.swipeId] = info(job.original);
    const final = { ...original, ...clone(result), name: original.name, is_user: false, is_system: false };
    final.extra = clone(result.extra ?? {});
    delete final.extra[TRANSACTION];
    delete final.extra.auto_rewrite_mvu;
    const parent = original.extra?.[REVISION];
    let originalSwipe = parent?.originalHash ? original.swipes.findIndex(text => fingerprint(text) === parent.originalHash)
        : Number.isInteger(parent?.originalSwipe) ? parent.originalSwipe : job.attempt.swipeId;
    if (originalSwipe < 0 || originalSwipe >= original.swipes.length) originalSwipe = job.attempt.swipeId;
    final.extra[REVISION] = { id: job.id, originalSwipe, originalHash: fingerprint(original.swipes[originalSwipe]),
        sourceSwipe: job.attempt.swipeId, rewrittenSwipe: original.swipes.length,
        automatic: job.automatic, timing: { ...job.timing }, inplace: true,
        pipelineMode: job.pipelineMode || 'unified',
        critique: job.critique || '',
        criticModel: job.criticModel || '',
        criticElapsedMs: job.criticElapsedMs || 0,
        rewriteModel: job.route?.label || '',
        feedbackUsed: job.feedbackSummary || '',
        stopped: Boolean(job.stopRequested), mvuPending: Boolean(job.mvuPending) };
    // Preserve any native tool-continuation records as an archive on this swipe.
    // Never copy tool invocations into prose or silently discard plugin records.
    const intermediates = ctx.chat.slice(job.index + 1).filter((m, offset) => m !== result
        && (job.resultIndex == null || job.index + 1 + offset !== job.resultIndex)
        && (!job.stopRequested || job.index + 1 + offset !== job.stoppedIndex));
    if (intermediates.length) final.extra[REVISION].intermediates = clone(intermediates);
    final.swipes = [...original.swipes, final.mes];
    final.swipe_id = original.swipes.length;
    final.swipe_info = [...original.swipe_info, info(final)];
    const draftInfo = final.swipe_info[job.attempt.swipeId];
    mergeSwipeVariables(original, result, final);
    commitMvu(job, final);
    // Keep the original message object and ID. Subscribers see an update/swipe,
    // not a newly received ordinary chat turn followed by a deletion.
    for (const key of Object.keys(job.source)) if (!Object.hasOwn(final, key)) delete job.source[key];
    Object.assign(job.source, final);
    if (ctx.chat.length > job.index + 1) ctx.chat.splice(job.index + 1);
    job.settled = true;
    clearInplacePrompts(job);
    const isCurrent = () => {
        const active = getContext();
        return keyOf(active) === job.key && active.chat === ctx.chat && active.chat[job.index] === job.source;
    };
    const addMessage = () => ctx.addOneMessage(job.source, { type: 'swipe', forceId: job.index, scroll: false });
    // TT publishes the whole chat as one transaction. Include a proven removal
    // in that transaction and save again only if the notification hooks changed it.
    let removal = null;
    let saveReason = job.draftCleanupRequested ? 'draft-not-proven' : 'not-requested';
    if (job.removeDraftAfterAutoRewrite) {
        if (!supportsCombinedTtSave()) saveReason = 'host-save-api-unavailable';
        else if (core.isChatSaving) saveReason = 'tt-save-queue-busy';
        else {
            removal = prepareDraftRemoval(job, job.source, draftInfo);
            saveReason = removal ? 'combined' : job.draftCleanupResult;
        }
    }
    job.recordSavePlan?.(saveReason);
    const veridisDiff = removal && prepareVeridisDraftDiffRemoval(job.source, removal.removed);
    let snapshot;
    try {
        if (removal) {
            applyDraftRemoval(ctx, job.source, removal);
            if (veridisDiff) {
                if (veridisDiff.next) job.source[VERIDIS_DIFFS] = veridisDiff.next;
                else delete job.source[VERIDIS_DIFFS];
            }
            snapshot = captureSavedChat(ctx);
        } else {
            addMessage();
        }
        await saveRewriteChat(ctx, job, removal ? 'save-rewrite-and-remove-draft' : 'save-rewrite');
    } catch (error) {
        if (removal && rollbackDraftRemoval(job.source, removal) && veridisDiff
            && job.source[VERIDIS_DIFFS] === veridisDiff.next) {
            job.source[VERIDIS_DIFFS] = { ...veridisDiff.next, [veridisDiff.branch]: veridisDiff.entry };
        }
        throw error;
    }
    if (removal) markDraftRemovalSaved(job, removal);
    const displayStartedAt = performance.now();
    if (!isCurrent()) return;
    const phases = [];
    let previousMetadata = snapshot?.metadata;
    let previousMessage = snapshot?.messages[job.index];
    const recordPhase = phase => {
        if (!snapshot || !job.recordSaveChanges) return;
        const metadata = JSON.stringify(chatMetadataForSave(ctx));
        const message = JSON.stringify(job.source);
        const metadataFields = describeSavedFieldChanges(previousMetadata, metadata);
        const messageFields = describeSavedFieldChanges(previousMessage, message);
        if (metadataFields.length || messageFields.length) phases.push({ phase, metadata: metadataFields, message: messageFields });
        previousMetadata = metadata;
        previousMessage = message;
    };
    recordPhase('during-first-save');
    if (removal) addMessage();
    if (typeof core.finalizeMessageContent === 'function') {
        await core.finalizeMessageContent(job.index);
        if (!isCurrent()) return;
    }
    recordPhase('render-message');
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_UPDATED, job.index);
    if (!isCurrent()) return;
    recordPhase('MESSAGE_UPDATED');
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_SWIPED, job.index);
    if (!isCurrent()) return;
    recordPhase('MESSAGE_SWIPED');
    if (removal) {
        await notifyDraftRemoval(ctx, job, job.source, removal, false);
        if (!isCurrent()) return;
        recordPhase('MESSAGE_SWIPE_DELETED');
    }
    job.source.swipes[job.source.swipe_id] = job.source.mes;
    job.source.swipe_info[job.source.swipe_id] = info(job.source);
    recordPhase('studio-sync-current-swipe');
    job.recordSaveStep?.('render-and-notify', displayStartedAt);
    if (!snapshot) return saveCompletedRewrite(ctx, job, job.source, draftInfo);
    const pending = describeChatChangesAfterSave(ctx, snapshot);
    const supplementalSave = Boolean(pending.metadata.length || pending.changedMessageCount || pending.messageCountChanged);
    job.recordSaveChanges?.({
        supplementalSave, phases, pending,
        ...(veridisDiff ? { includedInFirstSave: [`$.${VERIDIS_DIFFS}[${JSON.stringify(veridisDiff.branch)}]`] } : {}),
    });
    if (supplementalSave) await saveRewriteChat(ctx, job, 'save-final-swipes');
}

export async function restoreInplace(job) {
    clearInplacePrompts(job);
    const ctx = getContext();
    if (keyOf(ctx) !== job.key || ctx.chat[job.index] !== job.source) return false;
    if (job.preserveExternalSwipe) {
        // A host edit or explicit swipe took ownership. Clear only our recovery
        // markers; restoring the old message object here would undo that action.
        for (const extra of [job.source.extra, ...(job.source.swipe_info ?? []).map(entry => entry?.extra)]) {
            if (extra?.[TRANSACTION]?.id === job.id) delete extra[TRANSACTION];
            if (extra?.auto_rewrite_mvu?.id === job.id) delete extra.auto_rewrite_mvu;
        }
        job.settled = true;
        await ctx.saveChat();
        return false;
    }
    const record = inplaceTransaction(job.source, job.id);
    if (!record && job.mvu) {
        restoreMvu(job);
        await ctx.saveChat();
        return true;
    }
    if (!record) return false;
    const owned = ownsInplace(job);
    restoreMvu(job, { restoreChat: owned });
    const original = stripTransaction(clone(job.original));
    for (const key of Object.keys(job.source)) if (!Object.hasOwn(original, key)) delete job.source[key];
    Object.assign(job.source, original);
    if (owned && !job.recovering) ctx.chat.splice(job.index + 1);
    job.settled = true;
    ctx.addOneMessage(job.source, { type: 'swipe', forceId: job.index, scroll: false });
    await ctx.saveChat();
    return owned;
}

export async function recoverInplace() {
    const ctx = getContext();
    const index = ctx.chat.findIndex(m => m.extra?.[TRANSACTION]?.original || m.extra?.[TRANSACTION]?.draft);
    if (index < 0) {
        // Recover any stopped draft or MVU snapshot left solely on swipe_info when
        // native swipe failure overwrote message.extra via syncSwipeToMes().
        for (let msgIdx = 0; msgIdx < ctx.chat.length; msgIdx++) {
            const message = ctx.chat[msgIdx];
            if (message?.extra?.[TRANSACTION] || !Array.isArray(message?.swipe_info)) continue;
            for (let sIdx = 0; sIdx < message.swipe_info.length; sIdx++) {
                const entry = message.swipe_info[sIdx];
                const marker = entry?.extra?.[TRANSACTION];
                if (marker && usable(marker.stopped?.draft) && typeof message.swipes?.[sIdx] === 'string') {
                    const fallbackRecord = {
                        ...marker,
                        swipeId: sIdx,
                        swipeCount: Math.max(sIdx + 1, Number.isInteger(marker.stopped.targetSwipe) ? marker.stopped.targetSwipe : message.swipes.length),
                        hadSwipes: true,
                        hadSwipeId: true,
                        draft: {
                            mes: message.swipes[sIdx],
                            send_date: entry.send_date ?? message.send_date,
                            gen_started: entry.gen_started ?? message.gen_started,
                            gen_finished: entry.gen_finished ?? message.gen_finished,
                            title: message.title,
                            extra: clone(entry.extra ?? {}),
                        },
                    };
                    const original = rebuildOriginal(message, fallbackRecord);
                    const job = { id: marker.id, index: msgIdx, source: message, original,
                        key: keyOf(ctx), prefix: ctx.chat.slice(0, msgIdx),
                        attempt: { swipeId: sIdx, text: original.mes },
                        targetSwipe: marker.stopped.targetSwipe, stoppedIndex: marker.stopped.resultIndex,
                        timing: marker.stopped.timing, automatic: marker.stopped.automatic,
                        stopRequested: true, mvu: mvuTransaction(message, marker.id) };
                    const result = clone(marker.stopped.draft);
                    await finishMvu(job, result, () => ownsInplace(job));
                    await commitInplace(job, result);
                    return 'stopped';
                }
            }
        }
        // Restore orphaned MVU transactions before pruning stale swipe_info markers.
        let pruned = false;
        for (let msgIdx = 0; msgIdx < ctx.chat.length; msgIdx++) {
            const message = ctx.chat[msgIdx];
            if (message?.extra?.[TRANSACTION] || !Array.isArray(message?.swipe_info)) continue;
            for (const entry of message.swipe_info) {
                if (entry?.extra && Object.hasOwn(entry.extra, 'auto_rewrite_mvu') && !message.extra?.auto_rewrite_mvu) {
                    const mvuRec = entry.extra.auto_rewrite_mvu;
                    if (mvuRec && typeof mvuRec === 'object' && mvuRec.original && Number.isInteger(mvuRec.swipe)) {
                        const restoreChat = msgIdx === ctx.chat.length - 1 && (message.swipe_id ?? 0) === mvuRec.swipe;
                        restoreMvu({ id: mvuRec.id, source: message }, { restoreChat });
                    }
                    if (Object.hasOwn(entry.extra, 'auto_rewrite_mvu')) delete entry.extra.auto_rewrite_mvu;
                    pruned = true;
                }
                if (entry?.extra && Object.hasOwn(entry.extra, TRANSACTION)) {
                    delete entry.extra[TRANSACTION];
                    pruned = true;
                }
            }
        }
        if (pruned) await ctx.saveChat();
        return false;
    }
    const source = ctx.chat[index], record = source.extra[TRANSACTION];
    const original = rebuildOriginal(source, record);
    if (usable(record.stopped?.draft)) {
        const job = { id: record.id, index, source, original,
            key: keyOf(ctx), prefix: ctx.chat.slice(0, index),
            attempt: { swipeId: original.swipe_id ?? 0, text: original.mes },
            targetSwipe: record.stopped.targetSwipe, stoppedIndex: record.stopped.resultIndex, timing: record.stopped.timing,
            automatic: record.stopped.automatic, stopRequested: true, mvu: mvuTransaction(source) };
        const result = clone(record.stopped.draft);
        await finishMvu(job, result, () => ownsInplace(job));
        await commitInplace(job, result);
        return 'stopped';
    }
    return restoreInplace({ id: record.id, index, source, original,
        key: keyOf(ctx), prefix: ctx.chat.slice(0, index), recovering: true, mvu: mvuTransaction(source, record.id) });
}
