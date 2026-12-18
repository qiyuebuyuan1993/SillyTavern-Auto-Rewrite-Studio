import * as core from '../../../../script.js';
import { getContext } from '../../../extensions.js';
import { SWIPE_DIRECTION, SWIPE_SOURCE } from '../../../constants.js';
import { restoreMvu, commitMvu, mergeSwipeVariables, syncMvuChat, mvuTransaction, finishMvu } from './mvu-compat.js';
import { shiftCritiqueCacheAfterSwipeDeletion } from './src/critic-cache.js';

export const REVISION = 'auto_rewrite_revision';
// Keep backups on the floor, outside swipe.extra (which the host copies to
// subsequent pages). Store no conversation prefix or recursive message copy.
const DRAFTS = 'auto_rewrite_drafts';
export function draftBackups(message) {
    return Array.isArray(message?.[DRAFTS]) ? message[DRAFTS] : [];
}
export const TEMP = 'auto_rewrite_temporary';
const RECEIPT = 'st.auto-rewrite.pending:';
export const keyOf = ctx => `${ctx.groupId ?? ''}|${ctx.characterId ?? ''}|${ctx.getCurrentChatId() ?? ''}`;

// Native swipes append to the right. A host deletion can instead move a
// genuine revision to the left without updating the stored page number.
function pointsToEarlierPage(record, page) {
    return Number.isInteger(record?.rewrittenSwipe) && record.rewrittenSwipe >= 0 && record.rewrittenSwipe < page;
}

export function revisionForSwipe(message, page = message?.swipe_id ?? 0) {
    if (!message || (message.swipes?.length && page === message.swipes.length)) return null;
    const saved = message.swipe_info?.[page]?.extra?.[REVISION];
    if (saved && !pointsToEarlierPage(saved, page)) return saved;
    const live = page === (message.swipe_id ?? 0) && message.extra?.[REVISION];
    return live && !pointsToEarlierPage(live, page) ? live : null;
}

// ST/TT can reuse the previous extra before cloning it into a new swipe.
// Only detach our marker, never mutate an extra shared with the original.
export function clearInheritedRevisions(message, { history = false } = {}) {
    if (!message || message.is_user || message.is_system || message.tt_swipe_cold
        || !Array.isArray(message.swipes) || !message.swipes.length) return;
    const current = message.swipe_id ?? 0;
    const info = message.swipe_info;
    const clean = (extra, page) => {
        const record = extra?.[REVISION];
        if (!record) return extra;
        // A not-yet-created slot cannot own a revision. On existing pages
        // require the same job ID on the recorded source of the copy.
        const opening = !history && page === current && current === message.swipes.length;
        const duplicate = pointsToEarlierPage(record, page) && record.id
            && info?.[record.rewrittenSwipe]?.extra?.[REVISION]?.id === record.id;
        if (!opening && !duplicate) return extra;
        const copy = { ...extra };
        delete copy[REVISION];
        return copy;
    };
    const cleanPage = page => {
        const item = info?.[page];
        if (!item?.extra) return;
        const extra = clean(item.extra, page);
        if (extra !== item.extra) info[page] = { ...item, extra };
    };
    if (history && Array.isArray(info)) info.forEach((_, page) => cleanPage(page));
    else cleanPage(current);
    const live = clean(message.extra, current);
    if (live !== message.extra) {
        const saved = info?.[current]?.extra?.[REVISION];
        if (saved && !pointsToEarlierPage(saved, current)) live[REVISION] = structuredClone(saved);
        message.extra = live;
    }
}

function fingerprint(text) {
    // Native swipe generation can temporarily expose an unfilled array slot.
    if (typeof text !== 'string') return null;
    let value = 2166136261;
    for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
    return `${text.length}:${value >>> 0}`;
}

// A rewrite is appended after its original. Prefer the recorded page when
// multiple swipes have identical text. Only fall back to a unique older match.
function originalPage(swipes, record, before) {
    if (!record) return null;
    const { originalSwipe: page, originalHash: hash } = record;
    if (Number.isInteger(page) && page >= 0 && page < before
        && (!hash || fingerprint(swipes[page]) === hash)) return page;
    if (!hash) return null;
    let match = null;
    for (let i = 0; i < before; i++) {
        if (fingerprint(swipes[i]) !== hash) continue;
        if (match !== null) return null;
        match = i;
    }
    return match;
}

export function originalForRewrite(message, sourceSwipe) {
    const parent = revisionForSwipe(message, sourceSwipe);
    const originalSwipe = originalPage(message.swipes, parent, sourceSwipe) ?? sourceSwipe;
    return { originalSwipe, originalHash: fingerprint(message.swipes[originalSwipe]) };
}

export function remember(job) {
    try { sessionStorage.setItem(RECEIPT + job.key, JSON.stringify({ id: job.id, index: job.index,
        sourceSwipe: job.attempt.swipeId, sourceHash: fingerprint(job.attempt.text) })); } catch { /* Storage is optional. */ }
}

export function forget(job) {
    try {
        const saved = JSON.parse(sessionStorage.getItem(RECEIPT + job.key) || 'null');
        if (saved?.id === job.id) sessionStorage.removeItem(RECEIPT + job.key);
    } catch { /* Storage is optional. */ }
}

export function ownsTail(job, ctx = getContext()) {
    return keyOf(ctx) === job.key && ctx.chat[job.index] === job.source
        && job.source.mes === job.attempt.text && (job.source.swipe_id ?? 0) === job.attempt.swipeId
        && job.prefix.every((message, i) => ctx.chat[i] === message)
        && ctx.chat[job.index + 1] === job.feedback && job.feedback?.extra?.[TEMP]?.id === job.id
        && ctx.chat.slice(job.index + 2).every(message => !message.is_user);
}

export function rememberStoppedFallback(job) {
    if (!ownsTail(job) || !job.stoppedDraft?.mes?.trim()) return;
    job.feedback.extra[TEMP].stopped = { draft: structuredClone(job.stoppedDraft),
        timing: structuredClone(job.timing), automatic: job.automatic };
}

export function liveReply(job) {
    if (!job || job.cancelled || !ownsTail(job)) return null;
    const ctx = getContext();
    for (let index = ctx.chat.length - 1; index > job.index + 1; index--) {
        const message = ctx.chat[index];
        if (!message.is_user && !message.is_system && document.querySelector(`#chat > .mes[mesid="${index}"]`)) {
            return { key: job.key, index, message, text: message.mes, swipeId: message.swipe_id ?? 0, preview: true };
        }
    }
    return null;
}

function revealOriginal(source) {
    source?.classList.remove('auto-rewrite-preview-covered');
    source?.querySelectorAll('.auto-rewrite-preview-old').forEach(node => node.classList.remove('auto-rewrite-preview-old'));
    source?.querySelectorAll('.auto-rewrite-preview-waiting').forEach(node => node.remove());
}

export function markStaging(job) {
    if (!job || !ownsTail(job)) return;
    const source = document.querySelector(`#chat > .mes[mesid="${job.index}"]`);
    const preview = liveReply(job);
    document.querySelectorAll('#chat > .mes').forEach(node => {
        const index = Number(node.getAttribute('mesid'));
        if (index > job.index) node.classList.toggle('auto-rewrite-staging', index !== preview?.index);
    });
    if (job.cancelled) { revealOriginal(source); return; }
    if (preview) {
        // Keep the actual native streaming message visible. No text copies,
        // alternate formatter, or changes to the request/history are involved.
        source?.classList.add('auto-rewrite-preview-covered');
        return;
    }
    // Before core creates its streaming message, show a blank rewrite page
    // instead of continuing to present the old draft as the current output.
    source?.classList.remove('auto-rewrite-preview-covered');
    const block = source?.querySelector('.mes_block');
    if (!block) return;
    for (const node of block.children) {
        if (!node.matches('.ch_name, .auto-rewrite-actions, .auto-rewrite-footer, .auto-rewrite-preview-waiting')) node.classList.add('auto-rewrite-preview-old');
    }
    if (!block.querySelector('.auto-rewrite-preview-waiting')) {
        const waiting = document.createElement('div');
        waiting.className = 'auto-rewrite-preview-waiting';
        waiting.setAttribute('role', 'status');
        waiting.innerHTML = '<span class="auto-rewrite-preview-label">重写中 · 新版本</span><p>正在等待上游返回内容…</p>';
        const footer = block.querySelector(':scope > .auto-rewrite-footer, :scope > .auto-rewrite-actions');
        if (footer) footer.before(waiting); else block.append(waiting);
    }
}

export function showStaging() {
    document.querySelectorAll('.auto-rewrite-staging').forEach(node => node.classList.remove('auto-rewrite-staging'));
    document.querySelectorAll('.auto-rewrite-preview-covered').forEach(node => node.classList.remove('auto-rewrite-preview-covered'));
    document.querySelectorAll('.auto-rewrite-preview-old').forEach(node => node.classList.remove('auto-rewrite-preview-old'));
    document.querySelectorAll('.auto-rewrite-preview-waiting').forEach(node => node.remove());
}

function captureAnchor(index, preserve = false) {
    const viewport = document.getElementById('chat');
    if (!viewport) return null;
    const top = viewport.getBoundingClientRect().top;
    const anchor = [...viewport.querySelectorAll(':scope > .mes')]
        .find(node => !node.classList.contains('auto-rewrite-staging')
            && !node.classList.contains('auto-rewrite-preview-covered')
            && node.getBoundingClientRect().bottom > top);
    const anchorId = Number(anchor?.getAttribute('mesid'));
    const readingAbove = Number.isInteger(anchorId) && anchorId < index;
    const body = anchor?.querySelector('.mes_text') || anchor;
    const bodyOffset = body ? body.getBoundingClientRect().top - top : 12;
    return {
        viewport,
        targetId: readingAbove ? anchorId : index,
        useBody: !readingAbove,
        offset: readingAbove ? anchor.getBoundingClientRect().top - top : preserve && anchor ? Math.min(bodyOffset, 12) : 12,
    };
}

function applyAnchor(pin) {
    if (!pin?.viewport?.isConnected) return;
    const target = pin.viewport.querySelector(`.mes[mesid="${pin.targetId}"]`);
    if (!target) return;
    const el = pin.useBody ? target.querySelector('.mes_text') || target : target;
    pin.viewport.scrollTop += (el.getBoundingClientRect().top - pin.viewport.getBoundingClientRect().top) - pin.offset;
}

async function redraw(index, key, { preserve = false } = {}) {
    if (keyOf(getContext()) !== key) return null;
    const pin = captureAnchor(index, preserve);
    await core.redisplayChat({ startIndex: index, fade: false });
    if (keyOf(getContext()) !== key) return null;
    applyAnchor(pin);
    return pin;
}

function info(message) {
    return { send_date: message.send_date, gen_started: message.gen_started, gen_finished: message.gen_finished,
        extra: structuredClone(message.extra ?? {}) };
}

// Follow the native existing-swipe path. TT can still be preparing the visible
// content after addOneMessage. Notify swipe listeners only for that same page.
export async function finishRestoredSwipe(job, draw = false) {
    const { key, index, source } = job;
    const page = job.original?.swipe_id ?? job.attempt?.swipeId ?? 0;
    const text = job.original?.mes ?? job.attempt?.text;
    const current = () => {
        const ctx = getContext();
        return keyOf(ctx) === key && ctx.chat[index] === source
            && (source.swipe_id ?? 0) === page && source.mes === text;
    };
    if (!current()) return;
    const ctx = getContext();
    if (draw) ctx.addOneMessage(source, { type: 'swipe', forceId: index, scroll: false });
    await core.finalizeMessageContent?.(index);
    if (current() && ctx.eventTypes.MESSAGE_SWIPED) {
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_SWIPED, index);
    }
}

function shiftRevision(extra, removed, removedHash) {
    const record = extra?.[REVISION];
    const indices = ['originalSwipe', 'sourceSwipe', 'rewrittenSwipe'];
    if (!record || !indices.some(field => Number.isInteger(record[field]) && record[field] >= removed)) return extra;
    const revision = { ...record };
    for (const field of indices) {
        if (revision[field] === removed) revision[field] = null;
        else if (Number.isInteger(revision[field]) && revision[field] > removed) revision[field]--;
    }
    if (record.originalSwipe === removed && record.originalHash === removedHash) delete revision.originalHash;
    return { ...extra, [REVISION]: revision };
}

export async function saveRewriteChat(ctx, job, step) {
    const startedAt = performance.now();
    try { return await ctx.saveChat(); }
    finally { job.recordSaveStep?.(step, startedAt); }
}

export function prepareDraftRemoval(job, message, draftInfo) {
    const removed = job.attempt.swipeId;
    const current = message.swipe_id;
    const revision = message.extra?.[REVISION];
    const text = message.mes?.trim();
    // Only remove the exact draft slot assembled in this transaction, even when
    // another version has identical text.
    if (!job.removeSourceDraft) {
        job.draftCleanupResult = job.draftCleanupRequested ? 'draft-not-proven' : 'not-requested';
        return null;
    }
    if (job.stopRequested || job.cancelled) {
        job.draftCleanupResult = 'stopped';
        return null;
    }
    if (!job.confirmedText || job.confirmedText !== message.mes) {
        job.draftCleanupResult = 'rewrite-not-confirmed';
        return null;
    }
    if (!(removed < current) || revision?.id !== job.id || revision.rewrittenSwipe !== current || !text || text === '...') {
        job.draftCleanupResult = 'rewrite-target-changed';
        return null;
    }
    if (message.swipe_info?.[removed] !== draftInfo || message.swipes?.[removed] !== job.attempt.text) {
        job.draftCleanupResult = 'draft-changed';
        return null;
    }
    if ((message[DRAFTS] != null && !Array.isArray(message[DRAFTS]))
        || draftBackups(message).some(entry => entry?.id === job.id)) {
        job.draftCleanupResult = 'backup-conflict';
        return null;
    }
    const previous = { swipes: message.swipes, swipe_info: message.swipe_info, swipe_id: current, extra: message.extra };
    if (Object.hasOwn(message, DRAFTS)) previous[DRAFTS] = message[DRAFTS];
    const backup = {
        id: job.id, text: job.attempt.text, page: removed, automatic: job.automatic,
        info: { send_date: draftInfo.send_date, gen_started: draftInfo.gen_started, gen_finished: draftInfo.gen_finished,
            extra: { api: draftInfo.extra?.api, model: draftInfo.extra?.model } },
    };
    // The host formats display_text in preference to mes. Keep the input to
    // that formatter, never rendered HTML, tool state or a revision marker.
    if (typeof draftInfo.extra?.display_text === 'string') {
        backup.info.extra.display_text = draftInfo.extra.display_text;
    }
    const removedHash = fingerprint(job.attempt.text);
    const swipes = [...previous.swipes];
    const swipeInfo = [...previous.swipe_info];
    swipes.splice(removed, 1);
    swipeInfo.splice(removed, 1);
    const next = {
        [DRAFTS]: [...draftBackups(message), backup],
        swipes,
        swipe_info: swipeInfo.map(entry => {
            const extra = shiftRevision(entry?.extra, removed, removedHash);
            return extra === entry?.extra ? entry : { ...entry, extra };
        }),
        swipe_id: current - 1,
        extra: shiftRevision(previous.extra, removed, removedHash),
    };
    if (Array.isArray(message.variables)) {
        backup.variables = structuredClone(message.variables[removed]);
        previous.variables = message.variables;
        next.variables = [...message.variables];
        next.variables.splice(removed, 1);
    }
    return { removed, previous, next };
}

export function applyDraftRemoval(ctx, message, removal) {
    Object.assign(message, removal.next);
    if (ctx.chatMetadata) ctx.chatMetadata.tainted = true;
}

export function rollbackDraftRemoval(message, { next, previous }) {
    if (message.swipes !== next.swipes || message.swipe_id !== next.swipe_id) return false;
    if (!Object.hasOwn(previous, DRAFTS)) delete message[DRAFTS];
    Object.assign(message, previous);
    return true;
}

// Append without changing the active reply, other page numbers or live MVU state.
// Consume the backup in the same save, so a retry cannot append it twice.
export async function restoreDraftPage(ctx, index, message, id) {
    const backups = draftBackups(message);
    const matches = backups.filter(item => item?.id === id);
    const draft = matches[0];
    if (ctx.chat[index] !== message || message.tt_swipe_cold || message.is_user || message.is_system
        || !id || matches.length !== 1 || typeof draft?.text !== 'string' || !draft.text.trim()
        || !Array.isArray(message.swipes) || !Array.isArray(message.swipe_info)
        || message.swipe_info.length > message.swipes.length) return null;
    const page = message.swipes.length;
    const previous = { swipes: message.swipes, swipe_info: message.swipe_info, [DRAFTS]: backups };
    const next = { swipes: [...message.swipes, draft.text], swipe_info: message.swipe_info.slice(),
        [DRAFTS]: backups.filter(item => item !== draft) };
    next.swipe_info[page] = structuredClone(draft.info ?? { extra: {} });
    if (Array.isArray(message.variables) || draft.variables != null) {
        if (message.variables != null && !Array.isArray(message.variables)) return null;
        if (message.variables?.length > page) return null;
        if (Object.hasOwn(message, 'variables')) previous.variables = message.variables;
        next.variables = message.variables?.slice() ?? [];
        next.variables[page] = structuredClone(draft.variables ?? {});
    }
    Object.assign(message, next);
    if (!next[DRAFTS].length) delete message[DRAFTS];
    if (ctx.chatMetadata) ctx.chatMetadata.tainted = true;
    try {
        await ctx.saveChat();
    } catch (error) {
        if (message.swipes === next.swipes && message.swipe_info === next.swipe_info
            && message.swipes.length === page + 1 && message.swipes[page] === draft.text
            && (message.swipe_id ?? 0) < page) {
            if (next.variables && !Object.hasOwn(previous, 'variables')) delete message.variables;
            Object.assign(message, previous);
        }
        throw error;
    }
    return page;
}

export function markDraftRemovalSaved(job, { removed }) {
    job.draftRemoved = true;
    job.draftCleanupResult = 'removed';
    shiftCritiqueCacheAfterSwipeDeletion({ chatKey: job.key, floorIndex: job.index, swipeId: removed });
}

export async function notifyDraftRemoval(ctx, job, message, { removed, next }, render = true) {
    if (keyOf(getContext()) !== job.key || ctx.chat[job.index] !== message) return;
    const displayStartedAt = performance.now();
    const deletionEvent = ctx.eventTypes.MESSAGE_SWIPE_DELETED;
    if (deletionEvent) {
        await ctx.eventSource.emit(deletionEvent, { messageId: job.index, swipeId: removed, newSwipeId: next.swipe_id });
    }
    if (!render || keyOf(getContext()) !== job.key || ctx.chat[job.index] !== message) return;
    if (globalThis.__TAURITAVERN__ && typeof core.finalizeMessageContent === 'function') {
        // TT prepares the displayed content per swipe ID, so a counter update cannot finish it.
        if (message.swipe_id === next.swipe_id && document.querySelector(`#chat > .mes[mesid="${job.index}"]`)) {
            ctx.addOneMessage(message, { type: 'swipe', forceId: job.index, scroll: false });
            await core.finalizeMessageContent(job.index);
        }
    } else if (typeof core.updateSwipeCounter === 'function') {
        await core.updateSwipeCounter(job.index);
        if (keyOf(getContext()) === job.key && ctx.chat[job.index] === message) {
            core.refreshActiveSwipeButtons?.([job.index]);
        }
    } else {
        ctx.addOneMessage(message, { type: 'swipe', forceId: job.index, scroll: false });
    }
    job.recordSaveStep?.('render-after-draft-removal', displayStartedAt);
}

export async function saveCompletedRewrite(ctx, job, message, draftInfo) {
    const removal = prepareDraftRemoval(job, message, draftInfo);
    if (!removal) return saveRewriteChat(ctx, job, 'save-final-swipes');
    applyDraftRemoval(ctx, message, removal);
    try {
        await saveRewriteChat(ctx, job, 'save-draft-removal');
    } catch (error) {
        rollbackDraftRemoval(message, removal);
        job.draftRemovalFailed = true;
        job.draftCleanupResult = 'save-failed';
        console.warn('[Auto Rewrite] Could not save removal of the initial reply swipe:', error);
        return;
    }
    markDraftRemovalSaved(job, removal);
    await notifyDraftRemoval(ctx, job, message, removal);
}

export async function collapse(job, result) {
    const ctx = getContext();
    if (!ownsTail(job, ctx)) throw new Error('聊天或原稿已变化，未覆盖新的聊天内容');
    const original = structuredClone(job.original);
    const sourceSwipe = job.attempt.swipeId;
    if (!Array.isArray(original.swipes) || !original.swipes.length) original.swipes = [original.mes];
    original.swipes[sourceSwipe] = job.attempt.text;
    original.swipe_info = original.swipes.map((_, i) => structuredClone(original.swipe_info?.[i] ?? {}));
    original.swipe_info[sourceSwipe] = info(original);
    const final = { ...original, ...structuredClone(result), name: original.name, is_user: false, is_system: false };
    final.extra = structuredClone(result.extra ?? {});
    delete final.extra[TEMP];
    const rewrittenSwipe = original.swipes.length;
    final.extra[REVISION] = { id: job.id, ...originalForRewrite(original, sourceSwipe), sourceSwipe, rewrittenSwipe,
        automatic: job.automatic, timing: { ...job.timing },
        pipelineMode: job.pipelineMode || 'unified',
        critique: job.critique || '',
        criticModel: job.criticModel || '',
        criticElapsedMs: job.criticElapsedMs || 0,
        rewriteModel: job.route?.label || '',
        feedbackUsed: job.feedbackSummary || '',
        stopped: Boolean(job.stopRequested), mvuPending: Boolean(job.mvuPending) };
    if (job.unconfirmed) delete final.extra[REVISION];
    final.swipes = [...original.swipes, final.mes];
    final.swipe_id = rewrittenSwipe;
    final.swipe_info = [...original.swipe_info, info(final)];
    const draftInfo = final.swipe_info[sourceSwipe];
    mergeSwipeVariables(original, result, final);
    ctx.chat.splice(job.index, ctx.chat.length - job.index, final);
    commitMvu(job, final);
    job.settled = true;
    await saveRewriteChat(ctx, job, 'save-rewrite');
    forget(job);
    const displayStartedAt = performance.now();
    const pin = await redraw(job.index, job.key, { preserve: true });
    if (keyOf(getContext()) !== job.key) return;
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_DELETED, ctx.chat.length);
    if (keyOf(getContext()) !== job.key) return;
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_UPDATED, job.index);
    if (keyOf(getContext()) !== job.key) return;
    await ctx.eventSource.emit(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, job.index, 'swipe');
    requestAnimationFrame(() => { if (keyOf(getContext()) === job.key) applyAnchor(pin); });
    if (keyOf(getContext()) !== job.key || ctx.chat[job.index] !== final) return;
    final.swipes[final.swipe_id] = final.mes;
    final.swipe_info[final.swipe_id] = info(final);
    job.recordSaveStep?.('render-and-notify', displayStartedAt);
    await saveCompletedRewrite(ctx, job, final, draftInfo);
}

export async function restore(job) {
    const ctx = getContext();
    if (!job.feedback) {
        if (keyOf(ctx) === job.key && ctx.chat[job.index] === job.source && mvuTransaction(job.source)) {
            restoreMvu(job);
            await ctx.saveChat();
        }
        forget(job); return true;
    }
    if (!ownsTail(job, ctx)) {
        // Another turn may have taken over. Undo our source snapshot without
        // rolling back newer messages or their current chat-variable mirror.
        if (keyOf(ctx) === job.key && ctx.chat[job.index] === job.source && mvuTransaction(job.source)) {
            restoreMvu(job, { restoreChat: false });
            await ctx.saveChat();
        }
        return false;
    }
    restoreMvu(job);
    ctx.chat.splice(job.index + 1);
    job.settled = true;
    await ctx.saveChat();
    forget(job);
    const pin = await redraw(job.index, job.key, { preserve: true });
    if (keyOf(getContext()) !== job.key) return true;
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_DELETED, ctx.chat.length);
    await finishRestoredSwipe(job);
    requestAnimationFrame(() => { if (keyOf(getContext()) === job.key) applyAnchor(pin); });
    if (keyOf(getContext()) === job.key) await ctx.saveChat();
    return true;
}

export async function recover() {
    const ctx = getContext();
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem(RECEIPT + keyOf(ctx)) || 'null'); } catch { /* Use the persisted MVU transaction below. */ }
    if (!saved) {
        const index = ctx.chat.findIndex((message, i) => {
            const transaction = mvuTransaction(message);
            return transaction && ctx.chat[i + 1]?.extra?.[TEMP]?.id === transaction.id;
        });
        if (index >= 0) {
            const transaction = mvuTransaction(ctx.chat[index]);
            saved = { id: transaction.id, index, sourceSwipe: transaction.swipe, sourceHash: fingerprint(ctx.chat[index].mes ?? '') };
        }
    }
    if (!saved || !Number.isInteger(saved.index)) return false;
    const source = ctx.chat[saved.index];
    const feedback = ctx.chat[saved.index + 1];
    if (!source || source.is_user || source.is_system || fingerprint(source.mes ?? '') !== saved.sourceHash || feedback?.extra?.[TEMP]?.id !== saved.id) return false;
    const stopped = feedback.extra[TEMP].stopped;
    if (stopped?.draft?.mes?.trim() && stopped.draft.mes.trim() !== '...') {
        const job = { ...saved, key: keyOf(ctx), source, feedback,
            prefix: ctx.chat.slice(0, saved.index), mvu: mvuTransaction(source),
            attempt: { text: source.mes, swipeId: saved.sourceSwipe },
            stopRequested: true, timing: stopped.timing, automatic: stopped.automatic };
        restoreMvu(job);
        job.original = structuredClone(source);
        const result = structuredClone(stopped.draft);
        await finishMvu(job, result, () => ownsTail(job));
        await collapse(job, result);
        return 'stopped';
    }
    return restore({ ...saved, key: keyOf(ctx), source, feedback, prefix: ctx.chat.slice(0, saved.index),
        attempt: { text: source.mes, swipeId: saved.sourceSwipe } });
}

export function versionLink(reply) {
    const message = reply?.message;
    if (!message || !Array.isArray(message.swipes)) return null;
    const current = message.swipe_id ?? 0;
    if (!Number.isInteger(current) || current < 0 || current >= message.swipes.length
        || typeof message.swipes[current] !== 'string') return null;
    const record = revisionForSwipe(message);
    const originalSwipe = originalPage(message.swipes, record, current);
    if (originalSwipe !== null) {
        return { target: originalSwipe, label: '查看原稿', original: false };
    }
    let currentHash;
    for (let i = message.swipes.length - 1; i > current; i--) {
        const item = revisionForSwipe(message, i);
        if (!item) continue;
        if (item.originalHash) {
            currentHash ??= fingerprint(message.swipes[current]);
            if (item.originalHash !== currentHash) continue;
        }
        if (originalPage(message.swipes, item, i) === current) return { target: i, label: '返回重写版', original: true };
    }
    return null;
}

export async function jumpVersion(reply, target) {
    const ctx = getContext();
    const message = ctx.chat[reply.index];
    if (keyOf(ctx) !== reply.key || message !== reply.message || (message.swipe_id ?? 0) !== reply.swipeId
        || !Number.isInteger(target) || target < 0 || target >= (message.swipes?.length ?? 0)) return;
    // This action is on the message footer. Keep that edge at its on-screen position.
    const chat = document.getElementById('chat');
    const selector = `.mes[mesid="${reply.index}"]`;
    const bottom = chat?.querySelector(selector)?.getBoundingClientRect().bottom;
    await ctx.swipe.to(null, target < reply.swipeId ? SWIPE_DIRECTION.LEFT : SWIPE_DIRECTION.RIGHT,
        { source: SWIPE_SOURCE.SWIPE_PICKER, forceMesId: reply.index, forceSwipeId: target, forceDuration: 0 });
    if (keyOf(getContext()) === reply.key) {
        syncMvuChat(message);
        const block = chat?.querySelector(selector);
        if (block && Number.isFinite(bottom)) chat.scrollTop += block.getBoundingClientRect().bottom - bottom;
        await ctx.saveChat();
    }
}
