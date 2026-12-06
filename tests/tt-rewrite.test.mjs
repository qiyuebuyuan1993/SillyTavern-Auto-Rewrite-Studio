import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const host = 'globalThis[Symbol.for("studio.tt.test.host")]';
const stubs = new Map([
    ['/script.js', `
        export let isChatSaving = false;
        export const setFixtureSaving = value => { isChatSaving = value; };
        export const extension_prompt_types = { IN_CHAT: 1 };
        export const extension_prompt_roles = { USER: 1, ASSISTANT: 2 };
        export const finalizeMessageContent = async () => {};
        export const enqueueChatSave = task => ${host}.enqueueChatSave(task);
        function readMetadata() {
            const { lastInContextMessageId, ...metadata } = ${host}.chatMetadata;
            return metadata;
        }
        export let persistedChatMetadata = readMetadata;
        export const setFixtureMetadataReader = available => {
            persistedChatMetadata = available ? readMetadata : undefined;
        };
    `],
    ['/extensions.js', `export const getContext = () => ${host};`],
    ['/preset-manager.js', 'export const getPresetManager = () => null;'],
    ['/openai.js', 'export const promptManager = {}, settingsToUpdate = {}, model_list = [], proxies = []; export const getChatCompletionModel = () => "";'],
    ['/constants.js', 'export const SWIPE_STATE = {}, SWIPE_DIRECTION = {}, SWIPE_SOURCE = {};'],
    ['/chats.js', 'export const hasPendingFileAttachment = () => false;'],
    ['/slash-commands.js', 'export const CONNECT_API_MAP = {};'],
    ['/regex/engine.js', 'export const getRegexedString = text => text; export const regex_placement = {};'],
    ['/src/workbench-ui.js', 'export const createWorkbenchUI = () => ({ install() {}, refresh() {}, sync() {}, dispose() {} });'],
]);
registerHooks({
    resolve(specifier, context, nextResolve) {
        for (const [suffix, source] of stubs) {
            if (specifier.endsWith(suffix)) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
        }
        return nextResolve(specifier, context);
    },
});

globalThis.document = Object.assign(new EventTarget(), {
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
});
globalThis.window = new EventTarget();
globalThis.dispatchEvent = window.dispatchEvent.bind(window);
globalThis.$ = () => ({ on() {}, off() {} });

const { enable, disable } = await import('../index.js');
const { prepareInplace, commitInplace, waitForPendingTtSave } = await import('../inplace-rewrite.js');
const { keyOf, REVISION } = await import('../revisions.js');
const { setFixtureSaving, setFixtureMetadataReader } = await import('./fixture-host/script.js');
const runtime = Symbol.for('st.auto-rewrite-studio.runtime');
const eventTypes = Object.fromEntries(['GENERATION_STARTED', 'MESSAGE_RECEIVED', 'CHARACTER_MESSAGE_RENDERED',
    'MESSAGE_UPDATED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED'].map(name => [name, name]));

function makeHost({ tt = true, saving = false, metadataReader = true } = {}) {
    const listeners = new Map();
    const source = { is_user: false, mes: '本轮首稿', swipes: ['既有成稿', '本轮首稿'], swipe_id: 1,
        swipe_info: [{ extra: { [REVISION]: { id: 'older', rewrittenSwipe: 0 } } }, { extra: {} }], extra: {} };
    const states = [];
    const emitted = [];
    const ctx = {
        characterId: 0, mainApi: 'openai', getCurrentChatId: () => 'fixture', eventTypes,
        chat: [{ is_user: true, mes: '原始输入' }, source], chatMetadata: {}, extensionPrompts: {},
        extensionSettings: { rewrite_writer: { auto: true, pipelineMode: 'unified' } },
        saveSettingsDebounced() {}, substituteParams: value => value, addOneMessage() {},
        setExtensionPrompt(key, value) { this.extensionPrompts[key] = value; },
        async saveChat() { states.push(structuredClone({ chat: this.chat, metadata: this.chatMetadata })); },
        eventSource: {
            on(name, listener) {
                if (!listeners.has(name)) listeners.set(name, new Set());
                listeners.get(name).add(listener);
            },
            removeListener(name, listener) { listeners.get(name)?.delete(listener); },
            async emit(name, ...args) {
                emitted.push([name, ...args]);
                for (const listener of listeners.get(name) ?? []) await listener(...args);
            },
        },
    };
    globalThis[Symbol.for('studio.tt.test.host')] = ctx;
    globalThis.__TAURITAVERN__ = tt ? {} : undefined;
    setFixtureSaving(saving);
    setFixtureMetadataReader(metadataReader);
    return { ctx, source, states, emitted };
}

test('claims only the new swipe before and after the host renders it', async t => {
    const { ctx, source } = makeHost({ saving: true });
    enable();
    t.after(disable);
    const claim = () => globalThis[runtime].willAutoRewriteDraft(ctx.chat, 1, source);
    assert.equal(claim(), false, 'viewing an existing page is not a generation');
    source.swipe_id = source.swipes.length;
    await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'swipe', {}, false);
    source.mes = '新的右翻首稿';
    assert.equal(claim(), true, 'Veridis can receive the draft before its swipe is rendered');
    source.swipes.push(source.mes);
    await ctx.eventSource.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, 1, 'swipe');
    assert.equal(globalThis[runtime].hasRewriteWork(ctx.chat), true);
    assert.equal(claim(), true, 'the pending Studio job still owns that exact draft');
    source.swipe_id = 0;
    assert.equal(claim(), false, 'an old page does not consume the draft claim');
});

test('first replies and regenerated replies still respect their own generation identity', async t => {
    const { ctx, source } = makeHost({ saving: true });
    enable();
    t.after(disable);
    const previous = () => globalThis[runtime].willAutoRewriteDraft(ctx.chat, 1, source);
    await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'regenerate', {}, false);
    assert.equal(previous(), false);
    const regenerated = { is_user: false, mes: '重新生成', swipe_id: 0, swipes: ['重新生成'] };
    ctx.chat[1] = regenerated;
    assert.equal(globalThis[runtime].willAutoRewriteDraft(ctx.chat, 1, regenerated), true);

    ctx.chat.push({ is_user: true, mes: '下一轮' });
    await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'normal', {}, false);
    const first = { is_user: false, mes: '回复' };
    ctx.chat.push(first);
    assert.equal(globalThis[runtime].willAutoRewriteDraft(ctx.chat, 3, first), true);
    ctx.extensionSettings.rewrite_writer.auto = false;
    assert.equal(globalThis[runtime].willAutoRewriteDraft(ctx.chat, 3, first), false);
});

async function prepareJob(options) {
    const fixture = makeHost(options);
    const { ctx, source, states } = fixture;
    const job = {
        id: 'rewrite-test-result', index: 1, source, original: structuredClone(source),
        key: keyOf(ctx), prefix: [ctx.chat[0]], attempt: { swipeId: 1, text: source.mes },
        draftCleanupRequested: true, removeDraftAfterAutoRewrite: true, automatic: true,
        steps: [], recordSaveStep(step) { this.steps.push(step); },
        recordSavePlan(reason) { this.savePlan = reason; },
    };
    await prepareInplace(job, '修改意见');
    states.length = 0;
    return { ...fixture, job, result: { is_user: false, mes: 'Studio 成稿', extra: {} } };
}

test('TT saves the final swipe and removes the proven draft in the same write', async () => {
    const { ctx, source, job, result, states, emitted } = await prepareJob();
    ctx.eventSource.on(eventTypes.MESSAGE_SWIPE_DELETED, () => {
        assert.deepEqual(states[0].chat[1].swipes, ['既有成稿', 'Studio 成稿']);
    });
    await commitInplace(job, result);
    assert.equal(states.length, 1);
    assert.deepEqual(source.swipes, ['既有成稿', 'Studio 成稿']);
    assert.equal(source.swipe_info[0].extra[REVISION].id, 'older');
    assert.equal(source.extra[REVISION].rewrittenSwipe, 1);
    assert.equal(source.extra[REVISION].sourceSwipe, null);
    assert.equal(job.draftCleanupResult, 'removed');
    assert.equal(job.savePlan, 'combined');
    assert.deepEqual(job.steps, ['save-rewrite-and-remove-draft', 'render-and-notify']);
    assert.deepEqual(emitted, [
        [eventTypes.MESSAGE_UPDATED, 1], [eventTypes.MESSAGE_SWIPED, 1],
        [eventTypes.MESSAGE_SWIPE_DELETED, { messageId: 1, swipeId: 1, newSwipeId: 1 }],
    ]);
});

test('a pending TT save can finish before the combined write without a metadata export', async () => {
    const { ctx, source, job, result, states } = await prepareJob({ saving: true, metadataReader: false });
    let finishEarlierWrite;
    const earlierWrite = new Promise(resolve => { finishEarlierWrite = resolve; });
    ctx.enqueueChatSave = async task => {
        await earlierWrite;
        const value = await task();
        setFixtureSaving(false);
        return value;
    };
    ctx.eventSource.on(eventTypes.MESSAGE_UPDATED, () => { ctx.chatMetadata.lastInContextMessageId = 1; });
    const ready = waitForPendingTtSave(job);
    await Promise.resolve();
    assert.deepEqual(source.swipes, ['既有成稿', '本轮首稿']);
    assert.equal(states.length, 0);
    finishEarlierWrite();
    await ready;
    await commitInplace(job, result);
    assert.equal(states.length, 1);
    assert.equal(job.savePlan, 'combined');
    assert.deepEqual(job.steps.slice(0, 2), ['wait-tt-save-queue', 'save-rewrite-and-remove-draft']);
});

test('TT saves real changes made by notification handlers, including earlier messages', async () => {
    const { ctx, job, result, states } = await prepareJob();
    ctx.eventSource.on(eventTypes.MESSAGE_UPDATED, () => {
        ctx.chat[0].extra = { editedByPlugin: true };
        ctx.chatMetadata.plugin = 'updated';
    });
    ctx.eventSource.on(eventTypes.MESSAGE_SWIPE_DELETED, () => { ctx.chat[1].mes += '（插件修正）'; });
    await commitInplace(job, result);
    assert.equal(states.length, 2);
    assert.equal(states[1].chat[0].extra.editedByPlugin, true);
    assert.equal(states[1].metadata.plugin, 'updated');
    assert.equal(states[1].chat[1].swipes[1], 'Studio 成稿（插件修正）');
    assert.equal(job.steps.at(-1), 'save-final-swipes');
});

test('a failed combined write keeps the draft and emits no deletion event', async () => {
    const { ctx, source, job, result, emitted } = await prepareJob();
    ctx.saveChat = async () => { throw new Error('write rejected'); };
    await assert.rejects(() => commitInplace(job, result), /write rejected/);
    assert.deepEqual(source.swipes, ['既有成稿', '本轮首稿', 'Studio 成稿']);
    assert.equal(source.extra[REVISION].rewrittenSwipe, 2);
    assert.equal(job.draftRemoved, undefined);
    assert.deepEqual(emitted, []);
});

for (const [label, options, reason] of [
    ['other hosts', { tt: false }, 'host-save-api-unavailable'],
    ['TT with a queued save at commit time', { saving: true }, 'tt-save-queue-busy'],
]) {
    test(`${label}: save the rewrite before a separate deletion`, async () => {
        const { job, result, states } = await prepareJob(options);
        await commitInplace(job, result);
        assert.equal(job.savePlan, reason);
        assert.deepEqual(states.map(state => state.chat[1].swipes), [
            ['既有成稿', '本轮首稿', 'Studio 成稿'], ['既有成稿', 'Studio 成稿'],
        ]);
    });
}
