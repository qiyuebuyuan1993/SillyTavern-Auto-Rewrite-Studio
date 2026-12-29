import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const host = 'globalThis[Symbol.for("studio.tt.test.host")]';
const stubs = new Map([
    ['/script.js', `
        export let isChatSaving = false;
        export const swipeState = 0;
        export const setFixtureSaving = value => { isChatSaving = value; };
        export const extension_prompt_types = { IN_CHAT: 1 };
        export const extension_prompt_roles = { USER: 1, ASSISTANT: 2 };
        export let finalizeMessageContent;
        export const setFixtureFinalizer = available => {
            finalizeMessageContent = available ? async index => ${host}.finalizeMessageContent?.(index) : undefined;
        };
        export const redisplayChat = async opts => ${host}.redisplayChat?.(opts);
        export const enqueueChatSave = task => ${host}.enqueueChatSave(task);
        export const waitForGenerationIdle = () => ${host}.waitForGenerationIdle();
        export const hydrateChatMessageSwipes = index => ${host}.hydrateChatMessageSwipes(index);
        export const stopGeneration = () => ${host}.stopGeneration();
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
    ['/openai.js', `export const CHAT_MESSAGE_ID = Symbol('fixture-message-id');
        export const promptManager = {
            activeCharacter: { id: 100001 },
            getPromptCollection: type => ${host}.getPromptCollection(type),
            getPromptOrderForCharacter: () => ${host}.presetOrder ?? [],
            getPromptById: id => ${host}.presetPrompts?.get(id),
            shouldTrigger: (prompt, type) => !prompt.injection_trigger || prompt.injection_trigger.includes(type),
        };
        export const settingsToUpdate = {}, model_list = [], proxies = []; export const getChatCompletionModel = () => '';`],
    ['/PromptManager.js', `export class Prompt { constructor(fields) { Object.assign(this, fields); } }
        export const INJECTION_POSITION = { ATTACH_EXISTING: 2 };`],
    ['/constants.js', 'export const IGNORE_SYMBOL = Symbol(), SWIPE_STATE = { SWIPING: 1, EDITING: 2 }, SWIPE_DIRECTION = {}, SWIPE_SOURCE = {};'],
    ['/chats.js', 'export const hasPendingFileAttachment = () => false;'],
    ['/slash-commands.js', 'export const CONNECT_API_MAP = {};'],
    ['/regex/engine.js', 'export const getRegexedString = text => text; export const regex_placement = {};'],
    ['/src/workbench-ui.js', `export const createWorkbenchUI = ({ readDiagnostics, onRewrite, getView, getRevisionHistory, getDeletedDrafts, onRestoreDraft }) => {
        ${host}.getDeletedDrafts = getDeletedDrafts;
        ${host}.onRestoreDraft = onRestoreDraft;
        ${host}.readDiagnostics = readDiagnostics;
        ${host}.onRewrite = onRewrite;
        ${host}.getView = getView;
        ${host}.getRevisionHistory = getRevisionHistory;
        return { install() {}, refresh() {}, sync() {}, dispose() {} };
    };`],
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
globalThis.HTMLSelectElement = class {};
globalThis.HTMLInputElement = class {};
globalThis.HTMLTextAreaElement = class {};
globalThis.dispatchEvent = window.dispatchEvent.bind(window);
globalThis.$ = () => ({ on() {}, off() {} });

const { enable, disable, normalizeSettings } = await import('../index.js');
const { prepareInplace, commitInplace, restoreInplace, waitForPendingTtSave } = await import('../inplace-rewrite.js');
const { keyOf, REVISION, TEMP, restore } = await import('../revisions.js');
const { setFixtureSaving, setFixtureMetadataReader, setFixtureFinalizer } = await import('./fixture-host/script.js');
const { CHAT_MESSAGE_ID, promptManager } = await import('./fixture-host/openai.js');
const { buildTtRewriteTask, createEntryFromTemplate, inspectTtSkipCotInstruction } = await import('../src/rewriter-prompt.js');
const { compareTtRequestStructure, readTtRequestStructure } = await import('../src/studio-diagnostics.js');
const runtime = Symbol.for('st.auto-rewrite-studio.runtime');
const veridisDiffs = '__blai_diff_branch_meta';
const eventTypes = Object.fromEntries(['GENERATION_STARTED', 'GENERATION_ENDED', 'GENERATION_STOPPED', 'MESSAGE_RECEIVED', 'CHARACTER_MESSAGE_RENDERED',
    'MESSAGE_UPDATED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED', 'STREAM_TOKEN_RECEIVED', 'CHAT_LOADED', 'CHAT_CHANGED',
    'GENERATE_AFTER_DATA', 'CHAT_COMPLETION_PROMPT_READY', 'CHAT_COMPLETION_SETTINGS_READY'].map(name => [name, name]));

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
        waitForGenerationIdle: async () => {},
        setExtensionPrompt(key, value) { this.extensionPrompts[key] = value; },
        async saveChat() { states.push(structuredClone({ chat: this.chat, metadata: this.chatMetadata })); },
        eventSource: {
            on(name, listener) {
                if (!listeners.has(name)) listeners.set(name, new Set());
                listeners.get(name).add(listener);
            },
            makeFirst(name, listener) { listeners.set(name, new Set([listener, ...(listeners.get(name) ?? [])])); },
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
    setFixtureFinalizer(tt);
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

test('reserves the next automatic normal rewrite through host finalization and releases an abandoned draft', async t => {
    const { ctx } = makeHost({ saving: true });
    let idle = Promise.withResolvers();
    ctx.waitForGenerationIdle = () => idle.promise;
    enable();
    t.after(disable);
    const held = () => globalThis[runtime].defersAutomaticCharacterAnalysis(ctx.chat);
    await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'swipe', {}, false);
    assert.equal(held(), false);
    await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'normal', {}, false);
    assert.equal(held(), true);
    assert.equal(globalThis[runtime].defersAutomaticCharacterAnalysis([]), false);
    await ctx.eventSource.emit(eventTypes.GENERATION_ENDED);
    assert.equal(held(), true, 'the early TT event precedes rendering and saving');
    idle.resolve();
    await idle.promise;
    assert.equal(held(), false, 'an idle generation without a draft releases the reservation');

    idle = Promise.withResolvers();
    ctx.chat.push({ is_user: true, mes: '新输入' });
    await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'normal', {}, false);
    ctx.chat.push({ is_user: false, mes: '新首稿' });
    await ctx.eventSource.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, 3, 'normal');
    idle.resolve();
    await idle.promise;
    assert.equal(held(), true, 'a queued draft retains the reservation after host finalization');
    await ctx.eventSource.emit(eventTypes.GENERATION_STOPPED);
    assert.equal(held(), false);

    ctx.extensionSettings.rewrite_writer.auto = false;
    await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'normal', {}, false);
    assert.equal(held(), false, 'disabled automatic rewriting never reserves the normal reply');
});

test('owned TT rewrite appends to the request user row and resumes only the earlier deferred CSE', { timeout: 3000 }, async t => {
    const { ctx } = makeHost();
    const originalCollection = promptManager.getPromptCollection;
    const preset = Object.freeze(['main', 'chatHistory', 'prefill']);
    ctx.getPromptCollection = () => ({ rows: [...preset], has: id => preset.includes(id), add(prompt) { this.rows.push(prompt); } });
    ctx.presetOrder = preset.map(identifier => ({ identifier, enabled: true }));
    ctx.presetPrompts = new Map(preset.map(identifier => [identifier, {
        role: identifier === 'prefill' ? 'assistant' : 'system', content: '私密预设正文',
    }]));
    const prefill = '原有预填';
    const skipCot = createEntryFromTemplate('skip_cot');
    const result = Promise.withResolvers();
    const saved = Promise.withResolvers();
    const knotsChecked = Promise.withResolvers();
    let knotsBusy = false;
    let savedRewriteCount = 0;
    globalThis.qqj_v3_public_bridge_v1 = {
        getStudioRewriteBlocker() {
            if (!knotsBusy) return '';
            knotsChecked.resolve();
            return 'fixture: Knots is writing';
        },
    };
    t.after(() => { delete globalThis.qqj_v3_public_bridge_v1; });
    const firstReply = { is_user: false, mes: '本轮初稿', swipe_id: 0, swipes: ['本轮初稿'], swipe_info: [{ extra: {} }], extra: {} };
    ctx.eventSource.on('auto-rewrite-studio:rewrite-saved', event => {
        savedRewriteCount++;
        saved.resolve(event);
    });
    ctx.stopGeneration = () => { result.reject(new Error('TT unexpectedly stopped')); };
    ctx.swipe = { async to() {
        try {
            firstReply.swipe_id = 1;
            await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'swipe', {}, false);
            const projected = ctx.chat.slice(0, 3).map((row, index) => ({ ...row, [CHAT_MESSAGE_ID]: index }));
            globalThis.autoRewriteStudioCaptureTtPrompt(projected, 1024, () => assert.fail('anchor was not accepted'), 'swipe');
            assert.deepEqual(promptManager.getPromptCollection('quiet').rows, preset);
            const collection = promptManager.getPromptCollection('swipe');
            assert.equal(promptManager.getPromptCollection, originalCollection);
            assert.deepEqual(collection.rows.slice(0, -1), preset);
            const task = collection.rows.at(-1);
            assert.deepEqual([task.injection_position, task.attach_role, task.attach_index], [2, 'user', -1]);
            assert.match(task.content, /输入原话[\s\S]*本轮初稿[\s\S]*额外提示/);
            assert.equal(projected.at(-1).mes, '输入原话');
            const prompt = [{ role: 'user', content: `${projected.at(-1).mes}\n\n${task.content}` }, { role: 'assistant', content: prefill }];
            await ctx.eventSource.emit(eventTypes.CHAT_COMPLETION_PROMPT_READY, { chat: prompt });
            assert.deepEqual(prompt.map(row => row.role), ['user', 'assistant']);
            await ctx.eventSource.emit(eventTypes.GENERATE_AFTER_DATA, { prompt }, false);
            const request = { type: 'swipe', messages: prompt };
            const beforeDiagnostics = structuredClone(request);
            await ctx.eventSource.emit(eventTypes.CHAT_COMPLETION_SETTINGS_READY, request);
            assert.deepEqual(request, beforeDiagnostics, 'diagnostics must leave the outgoing request intact');

            const bridge = globalThis[runtime];
            const held = () => bridge.defersAutomaticCharacterAnalysis(ctx.chat);
            assert.equal(held(), true, 'prompt assembly does not release CSE');
            ctx.streamingProcessor = { type: 'swipe', messageId: 2 };
            await ctx.eventSource.emit(eventTypes.STREAM_TOKEN_RECEIVED, '非本楼');
            ctx.streamingProcessor.messageId = 3;
            await ctx.eventSource.emit(eventTypes.STREAM_TOKEN_RECEIVED, '');
            assert.equal(held(), true);
            await ctx.eventSource.emit(eventTypes.STREAM_TOKEN_RECEIVED, 'Studio 成稿');
            assert.equal(held(), false);
            bridge.recordKnotsTiming(ctx.chat, { operation: 'cse-prepare', phase: 'finished', floor: 3 });
            assert.equal(held(), true, 'CSE for the current floor still waits');
            ctx.streamingProcessor = null;
            firstReply.mes = 'Studio 成稿';
            firstReply.swipes.push(firstReply.mes);
            firstReply.swipe_info.push({ extra: {} });
            await ctx.eventSource.emit(eventTypes.MESSAGE_RECEIVED, 3, 'swipe');
            knotsBusy = true;
            result.resolve();
        } catch (error) {
            result.reject(error);
            throw error;
        }
    } };
    ctx.extensionSettings.rewrite_writer.rewriterPrompt = {
        enabled: true, stripTrailingPrefill: true,
        entries: [skipCot, { enabled: true, position: 'after_all', role: 'system', scope: 'both', content: '额外提示' }],
    };
    const idle = Promise.withResolvers();
    ctx.waitForGenerationIdle = () => idle.promise;
    enable();
    t.after(disable);
    ctx.chat.push({ is_user: true, mes: '输入原话' });
    await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'normal', {}, false);
    await ctx.eventSource.emit(eventTypes.CHAT_COMPLETION_SETTINGS_READY, { type: 'quiet', messages: [] });
    await ctx.eventSource.emit(eventTypes.CHAT_COMPLETION_SETTINGS_READY, {
        type: 'normal', messages: [{ role: 'user', content: '输入原话' }, { role: 'assistant', content: prefill }],
    });
    const bridge = globalThis[runtime];
    bridge.recordKnotsTiming(ctx.chat, { operation: 'cse-prepare', phase: 'finished', floor: 1 });
    bridge.recordKnotsTiming(ctx.chat, { operation: 'auto-cse-deferral', phase: 'deferred', floor: 1 });
    ctx.chat.push(firstReply);
    await ctx.eventSource.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, 3, 'normal');
    idle.resolve();
    await result.promise;
    await knotsChecked.promise;
    assert.equal(firstReply.extra[REVISION], undefined, 'Studio must not overwrite Knots during its write');
    assert.equal(savedRewriteCount, 0, 'Veridis is notified only after the guarded save');
    knotsBusy = false;
    assert.equal((await saved.promise).messageId, 3);
    assert.equal(savedRewriteCount, 1);
    await new Promise(setImmediate);
    assert.equal(bridge.defersAutomaticCharacterAnalysis(ctx.chat), false, 'holding ends with the rewrite');
    assert.deepEqual(preset, ['main', 'chatHistory', 'prefill']);
    assert.deepEqual(ctx.extensionPrompts, {});
    assert.equal(ctx.chat[2].mes, '输入原话');
    const diagnostic = await ctx.readDiagnostics();
    const ended = diagnostic.events.findLast(event => event.event === 'rewrite-ended');
    assert.deepEqual([ended.floor, ended.sourcePage, ended.result], [3, 1, 'saved']);
    assert.deepEqual(ended.requestStructure, {
        reference: 'same-turn-draft', presetEntries: 'unchanged', messageRoleOrder: 'unchanged',
        trailingPrefill: 'unchanged', skipCotInstruction: 'included',
    });
    assert.doesNotMatch(JSON.stringify(diagnostic), /私密预设正文|输入原话|本轮初稿|原有预填|额外提示|请直接忽略/);
});

test('TT request structure detects changed entries, roles, and prefill independently', () => {
    const { ctx } = makeHost();
    ctx.presetOrder = [{ identifier: 'main', enabled: true }];
    ctx.presetPrompts = new Map([['main', { role: 'system' }]]);
    const request = { type: 'normal', assistant_prefill: 'Separate prefill', messages: [
        { role: 'system', content: 'Preset' }, { role: 'user', content: 'Draft request' }, { role: 'assistant', content: 'Tail' },
    ] };
    const draft = readTtRequestStructure(request, promptManager);
    const shape = overrides => readTtRequestStructure({ ...request, ...overrides }, promptManager);
    assert.equal(compareTtRequestStructure(draft, shape({ assistant_prefill: 'Different prefill' })).trailingPrefill, 'changed');
    const reordered = [request.messages[1], request.messages[0], request.messages[2]];
    assert.deepEqual(compareTtRequestStructure(draft, shape({ messages: reordered })), {
        reference: 'same-turn-draft', presetEntries: 'unchanged', messageRoleOrder: 'changed',
        messageRoleDifference: { position: 1, beforeRole: 'system', afterRole: 'user', beforeCount: 3, afterCount: 3 },
        trailingPrefill: 'unchanged',
    });
    const shorter = shape({ messages: request.messages.slice(0, -1) });
    assert.deepEqual(compareTtRequestStructure(draft, shorter).messageRoleDifference,
        { position: 3, beforeRole: 'assistant', afterRole: null, beforeCount: 3, afterCount: 2 });
    assert.deepEqual(compareTtRequestStructure(shorter, draft).messageRoleDifference,
        { position: 3, beforeRole: null, afterRole: 'assistant', beforeCount: 2, afterCount: 3 });
    const unknownRole = shape({ messages: [request.messages[0], { role: 'private preset text' }, request.messages[2]] });
    assert.deepEqual(compareTtRequestStructure(draft, unknownRole).messageRoleDifference,
        { position: 2, beforeRole: 'user', afterRole: 'other', beforeCount: 3, afterCount: 3 });
    ctx.presetOrder[0].enabled = false;
    assert.deepEqual(compareTtRequestStructure(draft, shape({ type: 'swipe' })), {
        reference: 'same-turn-draft', presetEntries: 'changed', messageRoleOrder: 'unchanged', trailingPrefill: 'unchanged',
    });
    assert.deepEqual(compareTtRequestStructure(null, shape({})), {
        reference: 'unavailable', presetEntries: 'unverified', messageRoleOrder: 'unverified', trailingPrefill: 'unverified',
    });
});

test('TT diagnostics check the configured skip instruction inside the outgoing edit task', () => {
    const entry = createEntryFromTemplate('skip_cot_keep_mvu');
    const build = entries => buildTtRewriteTask({ extraPromptPlan: { entries } }, {
        draft: 'Draft', feedback: entry.content, substitute: text => text,
    });
    const task = build([entry]);
    const parts = [{ type: 'text', text: entry.content }, { type: 'text', text: task.text }];
    assert.equal(inspectTtSkipCotInstruction([{ role: 'user', content: parts }], task), 'included');
    parts[1].text = task.text.slice(0, task.extraOffset) + '\n\n【Studio 编辑任务结束】';
    assert.equal(inspectTtSkipCotInstruction([{ role: 'user', content: parts }], task), 'missing');
    assert.equal(inspectTtSkipCotInstruction([], build([])), 'not-configured');
    assert.equal(inspectTtSkipCotInstruction([], build([{ name: '自定义', content: '自定义文本' }])), 'unverified');
});

test('copies the stock TT queue, API timings and Knots stages together', async t => {
    const start = 1_800_000_000_000;
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: start });
    const { ctx } = makeHost();
    const idle = Promise.withResolvers();
    ctx.waitForGenerationIdle = () => idle.promise;
    const makeLog = (id, timestampMs, durationMs) => ({
        id, timestampMs, durationMs, ok: true, source: 'openai', stream: id === 1,
        model: 'fixture private model', endpoint: 'fixture private endpoint', body: 'fixture private request',
    });
    globalThis.__TAURITAVERN__.api = { dev: { llmApiLogs: {
        index: async () => [makeLog(3, start + 80, 150), makeLog(9, start + 700, 1),
            makeLog(1, start - 50, 250), makeLog(8, start - 200, 20)],
        getRaw: () => assert.fail('status export must use the timing index'),
    } } };
    enable();
    t.after(disable);
    await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'normal', {}, false);
    t.mock.timers.tick(100);
    setFixtureSaving(true);
    t.mock.timers.tick(100);
    await ctx.eventSource.emit(eventTypes.GENERATION_ENDED);
    t.mock.timers.tick(300);
    setFixtureSaving(false);
    t.mock.timers.tick(100);
    idle.resolve();
    await idle.promise;

    const blocker = { operation: 'studio-rewrite-blocker', phase: 'waiting', source: 'foundation', floor: 1 };
    globalThis[runtime].recordKnotsTiming(ctx.chat, blocker);
    globalThis[runtime].recordKnotsTiming(ctx.chat, { operation: 'recall', phase: 'finished' });
    globalThis[runtime].recordKnotsTiming(ctx.chat, blocker);
    globalThis[runtime].recordKnotsTiming(ctx.chat, { operation: 'auto-cse-deferral', phase: 'deferred', floor: 1,
        prompt: 'fixture private prompt' });
    const diagnosis = await ctx.readDiagnostics(1);
    assert.equal(diagnosis.host.queueSampleMs, 100);
    assert.equal(diagnosis.events.filter(row => row.operation === 'studio-rewrite-blocker').length, 1);
    const generation = diagnosis.events.findLast(row => row.event === 'host-generation');
    const current = diagnosis.events.filter(row => row.at >= start);
    const save = current.findLast(row => row.event === 'tt-save-queue');
    const memory = current.at(-1);
    assert.equal(generation.event, 'host-generation');
    assert.equal(generation.type, 'normal');
    assert.equal(save.phase, 'idle');
    assert.equal(save.startedAt, start + 200);
    assert.equal(save.finishedAt, start + 600);
    assert.equal(save.runMs, 400);
    assert.ok(current.find(row => row.operation === 'generation-ended-signal').at
        < current.find(row => row.operation === 'generation-idle').at);
    assert.equal(diagnosis.ttRequestTiming.status, 'observed');
    assert.deepEqual(diagnosis.ttRequestTiming.requests.map(row => row.id), [1, 3]);
    assert.equal(diagnosis.ttRequestTiming.requests[0].finishedAt, start + 200);
    assert.equal(memory.event, 'knots-step');
    assert.equal(memory.operation, 'auto-cse-deferral');
    assert.doesNotMatch(JSON.stringify(diagnosis), /fixture private/);

    globalThis.__TAURITAVERN__.api.dev.llmApiLogs.index = () => new Promise(() => {});
    const withoutIndex = ctx.readDiagnostics(1);
    t.mock.timers.tick(1000);
    const partial = await withoutIndex;
    assert.equal(partial.ttRequestTiming.status, 'timed-out');
    assert.ok(partial.events.some(row => row.event === 'tt-save-queue' && row.runMs === 400));
});

test('existing settings keep the toolbar and do not opt in to manual deletion', () => {
    const { settings } = normalizeSettings({ removeDraftAfterAutoRewrite: true });
    assert.equal(settings.removeDraftAfterAutoRewrite, true);
    assert.equal(settings.removeDraftAfterManualRewrite, false);
    assert.equal(settings.ui.showMessageBar, true);
    assert.equal(settings.ui.chatBarMode, 'expanded');
    assert.equal(normalizeSettings({ ui: { showMessageBar: false } }).settings.ui.chatBarMode, 'hidden');
    assert.equal(normalizeSettings({ ui: { chatBarMode: 'collapsed' } }).settings.ui.chatBarMode, 'collapsed');
    settings.ui.showMessageBar = false;
    settings.removeDraftAfterManualRewrite = true;
    assert.equal(normalizeSettings(settings).settings.ui.showMessageBar, false);
    assert.equal(settings.removeDraftAfterManualRewrite, true);
    assert.equal(normalizeSettings({ removeDraftAfterManualRewrite: 'false' }).settings.removeDraftAfterManualRewrite, false);
});

function setupRewrite(t, flags, { tt = true, stop = false, reply } = {}) {
    const host = makeHost({ tt });
    const { ctx, source } = host;
    Object.assign(ctx.extensionSettings.rewrite_writer, flags);
    ctx.getPromptCollection = () => ({ rows: [], has: id => id === 'chatHistory', add(row) { this.rows.push(row); } });
    ctx.swipe = { async to(_event, _direction, { forceSwipeId }) {
        source.swipe_id = forceSwipeId;
        await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'swipe', {}, false);
        let task = Object.values(ctx.extensionPrompts).join('\n');
        if (tt) {
            const projected = [{ ...ctx.chat[0], [CHAT_MESSAGE_ID]: 0 }];
            globalThis.autoRewriteStudioCaptureTtPrompt(projected, 1024, () => assert.fail('anchor rejected'), 'swipe');
            task = promptManager.getPromptCollection('swipe').rows.at(-1).content;
            const prompt = [{ role: 'user', content: projected[0].mes + '\n\n' + task }];
            await ctx.eventSource.emit(eventTypes.CHAT_COMPLETION_PROMPT_READY, { chat: prompt });
            await ctx.eventSource.emit(eventTypes.GENERATE_AFTER_DATA, { prompt }, false);
        }
        host.task = task;
        source.mes = reply ? reply() : '手动成稿';
        source.swipes.push(source.mes);
        source.swipe_info.push({ extra: {} });
        if (stop) await ctx.eventSource.emit(eventTypes.GENERATION_STOPPED);
        else await ctx.eventSource.emit(eventTypes.MESSAGE_RECEIVED, 1, 'swipe');
    } };
    enable();
    t.after(disable);
    return host;
}

async function finishRewrite(ctx) {
    while (globalThis[runtime].hasRewriteWork(ctx.chat)) await new Promise(setImmediate);
}

test('a missing independent route stops before critic, swipe and chat save', async t => {
    const { ctx, states, source } = setupRewrite(t, {
        pipelineMode: 'dual', rewriterApiPresetId: 'removed', rewriterApiPresets: [],
    });
    const draft = structuredClone(source);
    ctx.generateRaw = () => assert.fail('unexpected critic request');
    await ctx.onRewrite();
    await finishRewrite(ctx);
    assert.match(ctx.getView().status, /重写模型配置异常/);
    assert.deepEqual(source, draft);
    assert.equal(states.length, 0);
});

async function rewriteThirdPage(t, tt = true) {
    const host = setupRewrite(t, { auto: false }, { tt });
    const { ctx, source } = host;
    source.swipes = ['第一版', '第二版', '第三版'];
    source.swipe_info = source.swipes.map(() => ({ extra: {} }));
    source.swipe_id = 2;
    source.mes = source.swipes[2];
    await ctx.onRewrite(ctx.getView().reply);
    await finishRewrite(ctx);
    assert.doesNotMatch(host.task, /STUDIO_OK_|完成校验/);
    assert.equal(source.swipe_id, 3);
    assert.equal(source.extra[REVISION].sourceSwipe, 2);
    return host;
}

for (const tt of [true, false]) {
    test(`${tt ? 'TT' : 'ST'} rewriting page 3 marks only page 4, never the next native swipes`,
        { timeout: 2500 }, async t => {
        const { ctx, source, states } = await rewriteThirdPage(t, tt);
        const fourth = structuredClone(source.swipe_info[3]);
        const saved = states.length;
        const received = [];
        ctx.eventSource.on(eventTypes.MESSAGE_RECEIVED, () => received.push(source.extra[REVISION]?.id));
        // Overswipe keeps the previous extra until the host copies it into the new slot.
        source.extra = source.swipe_info[3].extra;
        for (const page of [4, 5]) {
            source.swipe_id = source.swipes.length;
            if (tt) await ctx.eventSource.emit(eventTypes.MESSAGE_SWIPED, 1);
            await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'swipe', {}, false);
            assert.equal(source.extra[REVISION], undefined);
            source.mes = page === 4 ? source.swipes[3] : source.swipes[2];
            source.swipes.push(source.mes);
            if (tt) source.swipe_info[page] = { extra: structuredClone(source.extra) };
            await ctx.eventSource.emit(eventTypes.MESSAGE_RECEIVED, 1, 'swipe');
            await ctx.eventSource.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, 1, 'swipe');
            source.swipe_info[page] = { extra: structuredClone(source.extra) };
            assert.equal(ctx.getView().link, null);
            assert.equal(ctx.getView().timing, undefined);
        }
        assert.deepEqual(received, [undefined, undefined]);
        assert.deepEqual(ctx.getRevisionHistory().map(r => r.swipeId), [3]);
        assert.deepEqual(source.swipe_info[3], fourth);
        assert.equal(states.length, saved);
        for (const page of [3, 2]) {
            source.swipe_id = page;
            source.mes = source.swipes[page];
            source.extra = structuredClone(source.swipe_info[page].extra);
            await ctx.eventSource.emit(eventTypes.MESSAGE_SWIPED, 1);
            assert.equal(ctx.getView().link.target, page === 3 ? 2 : 3);
        }
    });
}

test('an inherited page 4 marker in an existing save never becomes the parent of a page 5 rewrite',
    { timeout: 2500 }, async t => {
    const { ctx, source, states } = await rewriteThirdPage(t);
    const saved = states.length;
    const fourth = structuredClone(source.swipe_info[3]);
    source.swipe_id = 4;
    source.mes = source.swipes[2]; // Same text as page 3, but an independent draft.
    source.swipes.push(source.mes);
    source.extra.foreign = { keep: true };
    source.swipe_info.push({ extra: structuredClone(source.extra) });
    assert.deepEqual(ctx.getRevisionHistory().map(r => r.swipeId), [3]);
    assert.equal(ctx.getView().link, null);
    await ctx.eventSource.emit(eventTypes.CHAT_LOADED);
    assert.equal(states.length, saved);
    assert.equal(source.extra[REVISION], undefined);
    assert.equal(source.swipe_info[4].extra[REVISION], undefined);
    assert.deepEqual(source.swipe_info[4].extra.foreign, { keep: true });
    await ctx.onRewrite(ctx.getView().reply);
    await finishRewrite(ctx);
    assert.equal(source.swipe_id, 5);
    assert.equal(source.extra[REVISION].sourceSwipe, 4);
    assert.equal(source.extra[REVISION].originalSwipe, 4);
    assert.equal(ctx.getView().link.target, 4);
    assert.deepEqual(source.swipe_info[3], fourth);
    assert.deepEqual(ctx.getRevisionHistory().map(r => r.swipeId), [5, 3]);
});

test('a late copy in a rendered swipe is cleared before other message listeners', async t => {
    const { ctx, source } = makeHost();
    ctx.extensionSettings.rewrite_writer.auto = false;
    const received = [];
    ctx.eventSource.on(eventTypes.MESSAGE_RECEIVED, () => received.push(source.extra[REVISION]?.id));
    enable();
    t.after(disable);
    source.swipe_info[1] = source.swipe_info[0];
    source.extra = source.swipe_info[1].extra;
    await ctx.eventSource.emit(eventTypes.MESSAGE_RECEIVED, 1, 'swipe');
    assert.deepEqual(received, [undefined]);
    assert.equal(source.swipe_info[1].extra[REVISION], undefined);
    assert.equal(source.swipe_info[0].extra[REVISION].id, 'older');
});

test('a genuine rewrite moved left by host deletion survives, but a new swipe never inherits it', async t => {
    const { ctx, source } = makeHost();
    const moved = { id: 'rewrite-moved-1', rewrittenSwipe: 2, sourceSwipe: 0, originalSwipe: 0 };
    source.extra[REVISION] = moved;
    source.swipe_info[1].extra = structuredClone(source.extra);
    enable();
    t.after(disable);
    await ctx.eventSource.emit(eventTypes.MESSAGE_SWIPED, 1);
    assert.equal(source.extra[REVISION].id, moved.id);
    source.swipe_id = 2;
    await ctx.eventSource.emit(eventTypes.MESSAGE_SWIPED, 1);
    assert.equal(source.extra[REVISION], undefined);
    assert.deepEqual(source.swipe_info[1].extra[REVISION], moved);
});

test('a real second rewrite has its own ID and keeps the original chain', { timeout: 2500 }, async t => {
    const { ctx, source } = await rewriteThirdPage(t);
    const fourth = structuredClone(source.swipe_info[3]);
    await ctx.onRewrite(ctx.getView().reply);
    await finishRewrite(ctx);
    assert.equal(source.swipe_id, 4);
    assert.notEqual(source.extra[REVISION].id, fourth.extra[REVISION].id);
    assert.equal(source.extra[REVISION].originalSwipe, 2);
    assert.equal(source.extra[REVISION].sourceSwipe, 3);
    assert.equal(source.extra[REVISION].rewrittenSwipe, 4);
    assert.deepEqual(source.swipe_info[3], fourth);
    assert.deepEqual(ctx.getRevisionHistory().map(r => r.swipeId), [4, 3]);
});

test('automatic rewrite of page 5 hands off only its own page 6 after saving', { timeout: 2500 }, async t => {
    const { ctx, source, states } = await rewriteThirdPage(t);
    const fourth = structuredClone(source.swipe_info[3]);
    const handoffs = [];
    ctx.eventSource.on('auto-rewrite-studio:rewrite-saved', ({ swipeId, revisionId }) => {
        handoffs.push({ swipeId, revisionId, saved: states.at(-1).chat[1].extra[REVISION]?.id });
    });
    ctx.extensionSettings.rewrite_writer.auto = true;
    source.swipe_id = 4;
    await ctx.eventSource.emit(eventTypes.MESSAGE_SWIPED, 1);
    await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'swipe', {}, false);
    source.mes = '第五页初稿';
    source.swipes.push(source.mes);
    source.swipe_info.push({ extra: structuredClone(source.extra) });
    await ctx.eventSource.emit(eventTypes.MESSAGE_RECEIVED, 1, 'swipe');
    assert.equal(globalThis[runtime].willAutoRewriteDraft(ctx.chat, 1, source), true);
    await ctx.eventSource.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, 1, 'swipe');
    await finishRewrite(ctx);
    const result = source.extra[REVISION];
    assert.deepEqual(handoffs, [{ swipeId: 5, revisionId: result.id, saved: result.id }]);
    assert.notEqual(result.id, fourth.extra[REVISION].id);
    assert.equal(result.originalSwipe, 4);
    assert.deepEqual(source.swipe_info[3], fourth);
    assert.equal(source.swipe_info[4].extra[REVISION], undefined);
});

test('unloaded or unconfirmed historical metadata is not erased', async t => {
    const { ctx, source, states } = makeHost();
    const copy = structuredClone(source.swipe_info[0].extra);
    source.tt_swipe_cold = { record: 1 };
    source.extra = copy;
    source.swipe_info[1].extra = copy;
    enable();
    t.after(disable);
    assert.equal(source.extra, copy);
    delete source.tt_swipe_cold;
    source.swipe_info[0].extra = {};
    await ctx.eventSource.emit(eventTypes.CHAT_CHANGED);
    assert.equal(source.extra, copy);
    assert.equal(source.swipe_info[1].extra, copy);
    assert.equal(ctx.getRevisionHistory().length, 0);
    assert.equal(states.length, 0);
});

for (const tt of [true, false]) {
    test(`${tt ? 'TT' : 'ST'} manual cleanup removes only the selected middle page, including with identical text`,
        { timeout: 2500 }, async t => {
        const { ctx, source, states, emitted } = setupRewrite(t, {
            auto: false, removeDraftAfterManualRewrite: true, removeDraftAfterAutoRewrite: false,
        }, { tt });
        source.swipes[0] = source.mes;
        source.swipes.push('后续版本');
        source.swipe_info.push({ extra: { keep: true } });
        source.variables = [{ mark: 0 }, { mark: 1 }, { mark: 2 }];
        await ctx.onRewrite(ctx.getView().reply);
        await finishRewrite(ctx);
        assert.deepEqual(source.swipes, ['本轮首稿', '后续版本', '手动成稿']);
        assert.equal(source.swipe_info[0].extra[REVISION].id, 'older');
        assert.equal(source.swipe_info[1].extra.keep, true);
        assert.deepEqual(source.variables.slice(0, 2), [{ mark: 0 }, { mark: 2 }]);
        assert.equal(source.extra[REVISION].automatic, false);
        assert.equal(source.extra[REVISION].sourceSwipe, null);
        assert.equal(ctx.getRevisionHistory()[0].originalSwipe, null);
        assert.equal(ctx.getRevisionHistory()[0].sourceSwipe, null);
        assert.equal(source.swipe_id, 2);
        assert.deepEqual(states.at(-1).chat[1].swipes, source.swipes);
        assert.deepEqual(emitted.filter(([name]) => name === eventTypes.MESSAGE_SWIPE_DELETED),
            [[eventTypes.MESSAGE_SWIPE_DELETED, { messageId: 1, swipeId: 1, newSwipeId: 2 }]]);
    });
}

test('manual rewrite of a single reply without a swipe array keeps the saved result at index zero',
    { timeout: 2500 }, async t => {
    const { ctx, source } = setupRewrite(t, { removeDraftAfterManualRewrite: true });
    delete source.swipes;
    delete source.swipe_info;
    delete source.swipe_id;
    await ctx.onRewrite();
    await finishRewrite(ctx);
    assert.deepEqual(source.swipes, ['手动成稿']);
    assert.equal(source.swipe_id, 0);
    assert.equal(ctx.getView().link, null);
});

for (const stop of [false, true]) {
    test(stop ? 'stopping a manual rewrite retains the source' : 'automatic deletion never opts in a manual rewrite',
        { timeout: 2500 }, async t => {
        const { ctx, source, emitted } = setupRewrite(t, {
            removeDraftAfterAutoRewrite: true, removeDraftAfterManualRewrite: stop,
        }, { stop });
        await ctx.onRewrite();
        await finishRewrite(ctx);
        assert.deepEqual(source.swipes, ['既有成稿', '本轮首稿', '手动成稿']);
        assert.equal(source.extra[REVISION].stopped, stop);
        assert.equal(ctx.getRevisionHistory()[0].originalSwipe, 1);
        assert.ok(!emitted.some(([name]) => name === eventTypes.MESSAGE_SWIPE_DELETED));
    });
}

test('failed manual TT save restores the selected draft without notifying deletion', { timeout: 2500 }, async t => {
    const { ctx, source, emitted } = setupRewrite(t, { removeDraftAfterManualRewrite: true });
    const error = new Error('manual write rejected');
    const log = t.mock.method(console, 'error', () => {});
    const save = ctx.saveChat.bind(ctx);
    ctx.saveChat = async () => {
        if (!source.swipes.includes('本轮首稿')) throw error;
        await save();
    };
    await ctx.onRewrite();
    await finishRewrite(ctx);
    assert.equal(log.mock.callCount(), 1);
    assert.equal(log.mock.calls[0].arguments[1], error);
    assert.deepEqual(source.swipes.slice(0, 2), ['既有成稿', '本轮首稿']);
    assert.ok(!emitted.some(([name]) => name === eventTypes.MESSAGE_SWIPE_DELETED));
});

for (const [reason, text, signal] of [
    ['swallowed 502 with partial text', '未完成的开头', 'aborted'],
    ['no receipt despite generation end', '残留文本', 'none'],
    ['aborted stream with a receive event', '中途断开', 'abort-received'],
    ['gateway response', '502 Bad Gateway', 'received'],
    ['TT saved Markdown error', '**[API 错误]**\\\n**Custom OpenAI endpoint failed with status 503: 分组 demo 下模型 [Test]example-model 无可用渠道**  ', 'saved'],
    ['TT appended error', '半截正文[API 错误]\nCustom OpenAI endpoint failed with status 502: Bad Gateway', 'saved'],
    ['TT translated error', '[API Error]\nGeneration request failed', 'saved'],
    ['TT error normalized by a listener', '[API 错误]\n网络连接超时', 'changed'],
    ['proxy error page', '<html><head><title>502 Bad Gateway</title></head></html>', 'received'],
    ['API error response', '{"error":{"code":502,"message":"Bad Gateway"}}', 'received'],
    ['receipt for the previous page', '残留的部分输出', 'wrong-swipe'],
]) {
    test(`automatic cleanup protects the first draft on ${reason}`, { timeout: 2500 }, async t => {
        const { ctx, states, emitted } = setupRewrite(t, { auto: true, removeDraftAfterAutoRewrite: true });
        const log = t.mock.method(console, 'error', () => {});
        ctx.chat.push({ is_user: true, mes: '新的输入' });
        await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'normal', {}, false);
        const draft = { is_user: false, mes: '完整初稿', swipe_id: 0, swipes: ['完整初稿'],
            extra: { keep: true }, swipe_info: [{ extra: { keep: true } }] };
        ctx.chat.push(draft);
        const original = structuredClone(draft);
        ctx.swipe.to = async (_event, _direction, { forceSwipeId }) => {
            draft.swipe_id = forceSwipeId;
            await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'swipe', {}, false);
            if (signal === 'wrong-swipe') {
                draft.swipe_id = 0;
                await ctx.eventSource.emit(eventTypes.MESSAGE_RECEIVED, 3, 'swipe');
                draft.swipe_id = forceSwipeId;
            }
            draft.mes = text;
            draft.swipes.push(text);
            draft.swipe_info.push({ extra: {} });
            if (signal.startsWith('abort')) {
                const abortController = new AbortController();
                abortController.abort();
                ctx.streamingProcessor = { messageId: 3, isStopped: true, abortController };
            }
            if (signal.endsWith('received') || signal === 'saved' || signal === 'changed') {
                await ctx.eventSource.emit(eventTypes.MESSAGE_RECEIVED, 3, 'swipe');
            }
            if (signal === 'saved' || signal === 'changed') {
                if (signal === 'changed') draft.swipes[forceSwipeId] = draft.mes = '被格式化过的错误页';
                await ctx.eventSource.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, 3, 'swipe');
                await ctx.saveChat();
            }
            if (signal === 'abort-received') ctx.streamingProcessor = null;
            await ctx.eventSource.emit(eventTypes.GENERATION_ENDED);
            // Native endSwipe can resolve despite the failed HTTP request.
        };
        await ctx.eventSource.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, 3, 'normal');
        await finishRewrite(ctx);
        assert.deepEqual(draft.swipes, original.swipes);
        assert.deepEqual(draft, original);
        assert.deepEqual(states.at(-1).chat[3], original);
        assert.ok(states.every(state => state.chat[3].swipes.includes('完整初稿')));
        assert.ok(!emitted.some(([event]) => [eventTypes.MESSAGE_SWIPE_DELETED, 'auto-rewrite-studio:rewrite-saved'].includes(event)));
        assert.equal(log.mock.callCount(), 1);
        assert.match(ctx.getView().status, /原稿已保留/);
        if (reason === 'TT saved Markdown error') {
            const diagnostic = await ctx.readDiagnostics();
            assert.equal(diagnostic.events.findLast(row => row.event === 'rewrite-failed').error.httpStatus, 503);
            assert.doesNotMatch(JSON.stringify(diagnostic), /无可用渠道|example-model/);
        }
    });
}

test('a localized error page does not start a second automatic generation', { timeout: 2500 }, async t => {
    const { ctx, source, states } = setupRewrite(t, { auto: true, removeDraftAfterAutoRewrite: true });
    ctx.t = () => 'Erreur API';
    source.swipe_id = source.swipes.length;
    await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'swipe', {}, false);
    source.mes = '[Erreur API]\nService indisponible';
    source.swipes.push(source.mes);
    source.swipe_info.push({ extra: {} });
    await ctx.eventSource.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, 1, 'swipe');
    await ctx.eventSource.emit(eventTypes.GENERATION_ENDED);
    await finishRewrite(ctx);
    assert.equal(states.length, 0);
    assert.equal(source.swipes.length, 3);
});

for (const [before, after, padding = ''] of [
    [10000, 2000], [10000, 3000], [1200, 500], [1201, 600],
    [1200, 500, '<thinking>' + '字'.repeat(900) + '</thinking><UpdateVariable>变量</UpdateVariable>'],
    [1200, 500, '<think>' + '字'.repeat(900) + '</think><status_block>状态</status_block>'],
    [1200, 500, '\n '.repeat(600) + '<JSONPatch>' + '字'.repeat(900) + '</JSONPatch>'],
    [1200, 0, '<thinking>' + '字'.repeat(900) + '</thinking>'],
    [1200, 400, '<UpdateVariable>' + '字'.repeat(900)],
]) {
    test('TT saved short automatic reply keeps both pages ' + before + '/' + after + ' ' + padding.slice(0, 12).trim(), { timeout: 2500 }, async t => {
        const text = '正'.repeat(after) + padding;
        const host = setupRewrite(t, { auto: true, removeDraftAfterAutoRewrite: true }, { reply: () => text });
        const { ctx, source, states, emitted } = host;
        const generate = ctx.swipe.to;
        ctx.swipe.to = async (...args) => {
            await generate(...args);
            await ctx.eventSource.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, 1, 'swipe');
            await ctx.saveChat();
            await ctx.eventSource.emit(eventTypes.GENERATION_ENDED);
        };
        source.swipe_id = source.swipes.length;
        await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'swipe', {}, false);
        const draft = '稿'.repeat(before);
        source.mes = draft;
        source.swipes.push(source.mes);
        source.swipe_info.push({ extra: {} });
        await ctx.eventSource.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, 1, 'swipe');
        await finishRewrite(ctx);
        assert.doesNotMatch(host.task, /STUDIO_OK_|完成校验/);
        assert.deepEqual(source.swipes, ['既有成稿', '本轮首稿', draft, text]);
        assert.ok(states.every(state => state.chat[1].swipes.includes(draft)));
        assert.equal(source.extra[REVISION], undefined);
        assert.equal(source.swipe_info.at(-1).extra[REVISION], undefined);
        assert.equal(ctx.getDeletedDrafts().length, 0);
        assert.ok(!emitted.some(([event]) => [eventTypes.MESSAGE_SWIPE_DELETED, 'auto-rewrite-studio:rewrite-saved'].includes(event)));
        assert.match(ctx.getView().status, /保留初稿和候选页/);
        if (after) assert.ok(ctx.getView().status.includes(after + ' 字，初稿 ' + before + ' 字'));
    });
}

for (const tt of [true, false]) {
    test((tt ? 'TT' : 'ST') + ' manual cleanup keeps short output and accepts half-length prose without a marker', async t => {
        let text = '字'.repeat(500);
        const host = setupRewrite(t, { removeDraftAfterManualRewrite: true }, { tt, reply: () => text });
        const { ctx, source } = host;
        const draft = '<thinking>' + '注'.repeat(1200) + '</thinking>' + '稿'.repeat(1200);
        source.mes = source.swipes[1] = draft;
        await ctx.onRewrite();
        await finishRewrite(ctx);
        assert.deepEqual(source.swipes, ['既有成稿', draft, text]);
        const short = text;
        source.mes = draft;
        source.swipe_id = 1;
        source.extra = {};
        text = '她走进502号房。'.padEnd(600, '字');
        await ctx.onRewrite();
        await finishRewrite(ctx);
        assert.doesNotMatch(host.task, /STUDIO_OK_|完成校验/);
        assert.deepEqual(source.swipes, ['既有成稿', short, text]);
        assert.equal(ctx.getDeletedDrafts().length, 1);
    });
}

for (const tt of [true, false]) {
    test((tt ? 'TT' : 'ST') + ' restores a deleted middle page after reload without switching versions', async t => {
        const { ctx, source, emitted, states } = setupRewrite(t, { removeDraftAfterManualRewrite: true }, { tt });
        source.swipes.push('后来的版本');
        source.swipe_info.push({ extra: { keep: true } });
        source.variables = [{ n: 0 }, { n: 1 }, { n: 2 }];
        source.extra = { model: 'writer', api: 'openai', other: true };
        await ctx.onRewrite();
        await finishRewrite(ctx);
        assert.deepEqual(source.swipes, ['既有成稿', '后来的版本', '手动成稿']);
        const old = ctx.getView().deletedDraft;
        assert.equal(old.id, source.extra[REVISION].id);
        ctx.chat = JSON.parse(JSON.stringify(states.at(-1).chat));
        assert.equal(await ctx.onRestoreDraft(old), false);
        const current = ctx.chat[1];
        const saved = structuredClone(current);
        const target = ctx.getDeletedDrafts()[0];
        assert.equal(target.id, old.id);
        assert.equal(target.page, 1);
        assert.equal(target.preview, '本轮首稿');
        const count = emitted.length;
        assert.equal(await ctx.onRestoreDraft(target), true);
        assert.equal(await ctx.onRestoreDraft(target), false);
        assert.deepEqual(current.swipes, [...saved.swipes, '本轮首稿']);
        assert.deepEqual(current.swipe_info.slice(0, 3), saved.swipe_info);
        assert.deepEqual(current.swipe_info.at(-1).extra, { model: 'writer', api: 'openai' });
        assert.deepEqual(current.variables, [...saved.variables, { n: 1 }]);
        assert.equal(current.swipe_id, saved.swipe_id);
        assert.equal(current.mes, saved.mes);
        assert.deepEqual(current.extra, saved.extra);
        assert.equal(ctx.getDeletedDrafts().length, 0);
        assert.equal(ctx.getView().deletedDraft, null);
        assert.equal(emitted.length, count);
        assert.deepEqual(states.at(-1).chat[1], current);
        assert.equal('auto_rewrite_drafts' in current, false);
    });
}

test('a restored backup retains the original display text separately from raw fenced code', async t => {
    const { ctx, source, states, emitted } = setupRewrite(t, { removeDraftAfterManualRewrite: true },
        { reply: () => '新稿保留正常的独立正文，不借用原稿显示内容。' });
    const raw = '```html\n<div>原始内容</div>\n```';
    const display = '<div>酒馆显示内容</div>';
    source.mes = source.swipes[1] = raw;
    source.extra = { display_text: display, unrelated: true };
    await ctx.onRewrite();
    await finishRewrite(ctx);
    assert.equal(source.swipes.length, 2);
    ctx.chat = JSON.parse(JSON.stringify(states.at(-1).chat));
    const current = ctx.chat[1];
    const count = emitted.length;
    assert.equal(await ctx.onRestoreDraft(ctx.getView().deletedDraft), true);
    assert.equal(emitted.length, count, 'an inactive page must not trigger a swipe on the current reply');
    const restored = JSON.parse(JSON.stringify(states.at(-1).chat[1]));
    assert.equal(restored.swipes.at(-1), raw);
    assert.deepEqual(restored.swipe_info.at(-1).extra, { display_text: display });
    assert.equal(current.swipe_id, 1);
    assert.notEqual(current.mes, raw);
});

test('restore is exclusive, rolls back on save failure and permits a retry', async t => {
    const { ctx, source } = setupRewrite(t, { removeDraftAfterManualRewrite: true });
    await ctx.onRewrite();
    await finishRewrite(ctx);
    const snapshot = structuredClone(source);
    const target = ctx.getView().deletedDraft;
    const save = ctx.saveChat;
    const gate = Promise.withResolvers();
    ctx.saveChat = () => gate.promise;
    const restoring = ctx.onRestoreDraft(target);
    assert.equal(await ctx.onRestoreDraft(target), false);
    gate.reject(new Error('failed'));
    assert.equal(await restoring, false);
    assert.deepEqual(source, snapshot);
    ctx.saveChat = save;
    assert.equal(await ctx.onRestoreDraft(target), true);
    assert.deepEqual(source.swipes, ['既有成稿', '手动成稿', '本轮首稿']);
});

test('a delayed cold swipe load cannot restore into another chat', async t => {
    const { ctx, source, states } = setupRewrite(t, { removeDraftAfterManualRewrite: true });
    await ctx.onRewrite();
    await finishRewrite(ctx);
    source.tt_swipe_cold = { record: 1 };
    const target = ctx.getDeletedDrafts()[0];
    const gate = Promise.withResolvers();
    ctx.hydrateChatMessageSwipes = async index => {
        assert.equal(index, 1);
        await gate.promise;
        delete source.tt_swipe_cold;
        return true;
    };
    const saved = states.length;
    const restoring = ctx.onRestoreDraft(target);
    assert.equal(await ctx.onRestoreDraft(target), false);
    const oldChat = ctx.chat;
    ctx.chat = structuredClone(oldChat);
    gate.resolve();
    assert.equal(await restoring, false);
    assert.equal(states.length, saved);
    assert.deepEqual(ctx.chat[1].swipes, ['既有成稿', '手动成稿']);
    assert.deepEqual(source.swipes, ctx.chat[1].swipes);
    ctx.chat = oldChat;
    assert.equal(await ctx.onRestoreDraft(target), true);
});

test('a backup is saved with deletion and never appears in diagnostics', async t => {
    const { ctx, source, states } = setupRewrite(t, { removeDraftAfterManualRewrite: true });
    source.swipes[1] = source.mes = '私密初稿甲乙丙丁';
    await ctx.onRewrite();
    await finishRewrite(ctx);
    const removed = states.map(state => state.chat[1]).filter(row => !row.swipes.includes('私密初稿甲乙丙丁'));
    assert.ok(removed.length > 0);
    for (const row of removed) assert.equal(row.auto_rewrite_drafts[0].text, '私密初稿甲乙丙丁');
    assert.doesNotMatch(JSON.stringify(await ctx.readDiagnostics()), /私密初稿/);
});

test('automatic draft backups follow their original floor and survive multiple rewrites', async t => {
    const { ctx, source } = setupRewrite(t, { auto: true, removeDraftAfterAutoRewrite: true, removeDraftAfterManualRewrite: true });
    source.swipe_id = source.swipes.length;
    await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'swipe', {}, false);
    source.mes = '自动初稿';
    source.swipes.push(source.mes);
    source.swipe_info.push({ extra: {} });
    await ctx.eventSource.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, 1, 'swipe');
    await finishRewrite(ctx);
    const target = ctx.getView().deletedDraft;
    assert.equal(target.automatic, true);
    await ctx.onRewrite();
    await finishRewrite(ctx);
    assert.equal(ctx.getDeletedDrafts().length, 2);
    const latest = { is_user: false, mes: '另一楼' };
    ctx.chat.push({ is_user: true, mes: '继续' }, latest);
    assert.equal(await ctx.onRestoreDraft(target), true);
    assert.equal(source.swipes.at(-1), '自动初稿');
    assert.equal(ctx.getDeletedDrafts().length, 1);
    assert.deepEqual(latest, { is_user: false, mes: '另一楼' });
});

test('a different body substituted after a valid completion cannot authorize manual cleanup', async t => {
    const { ctx, source } = setupRewrite(t, { removeDraftAfterManualRewrite: true });
    ctx.eventSource.on(eventTypes.MESSAGE_RECEIVED, () => {
        source.swipes[source.swipe_id] = source.mes = '替换掉的内容';
    });
    await ctx.onRewrite();
    await finishRewrite(ctx);
    assert.deepEqual(source.swipes, ['既有成稿', '本轮首稿', '替换掉的内容']);
    assert.equal(source.extra[REVISION], undefined);
});

for (const remove of [false, true]) {
    test(remove ? 'automatic cleanup still removes new drafts with manual cleanup off'
        : 'manual cleanup never authorizes automatic draft removal', { timeout: 2500 }, async t => {
        const { ctx, source } = setupRewrite(t, {
            auto: true, removeDraftAfterAutoRewrite: remove, removeDraftAfterManualRewrite: !remove,
        });
        source.swipe_id = source.swipes.length;
        await ctx.eventSource.emit(eventTypes.GENERATION_STARTED, 'swipe', {}, false);
        source.mes = '新首稿';
        source.swipes.push(source.mes);
        source.swipe_info.push({ extra: {} });
        await ctx.eventSource.emit(eventTypes.CHARACTER_MESSAGE_RENDERED, 1, 'swipe');
        await finishRewrite(ctx);
        assert.equal(source.extra[REVISION].automatic, true);
        assert.deepEqual(source.swipes, remove ? ['既有成稿', '本轮首稿', '手动成稿']
            : ['既有成稿', '本轮首稿', '新首稿', '手动成稿']);
    });
}

test('manual rewrite cannot follow a swipe while waiting for an earlier save', async t => {
    const { ctx, source, states } = setupRewrite(t, { removeDraftAfterManualRewrite: true });
    setFixtureSaving(true);
    const clicked = ctx.getView().reply;
    const waiting = ctx.onRewrite(clicked);
    source.swipe_id = 0;
    source.mes = source.swipes[0];
    setFixtureSaving(false);
    await waiting;
    await ctx.onRewrite(clicked);
    assert.equal(globalThis[runtime].hasRewriteWork(ctx.chat), false);
    assert.equal(states.length, 0);
    assert.deepEqual(source.swipes, ['既有成稿', '本轮首稿']);
});

async function prepareJob(options) {
    const fixture = makeHost(options);
    const { ctx, source, states } = fixture;
    const job = {
        id: 'rewrite-test-result', index: 1, source, original: structuredClone(source),
        key: keyOf(ctx), prefix: [ctx.chat[0]], attempt: { swipeId: 1, text: source.mes },
        draftCleanupRequested: true, removeSourceDraft: true, confirmedText: 'Studio 成稿', automatic: true,
        steps: [], recordSaveStep(step) { this.steps.push(step); },
        recordSavePlan(reason) { this.savePlan = reason; },
        recordSaveChanges(changes) { this.saveChanges = changes; },
    };
    await prepareInplace(job, '修改意见');
    states.length = 0;
    return { ...fixture, job, result: { is_user: false, mes: 'Studio 成稿', extra: {} } };
}

test('the final write refuses to remove a draft with no matching confirmation', async () => {
    const { source, job, result, emitted } = await prepareJob();
    result.mes = '保存前被更改的回复';
    await commitInplace(job, result);
    assert.equal(job.draftCleanupResult, 'rewrite-not-confirmed');
    assert.deepEqual(source.swipes, ['既有成稿', '本轮首稿', result.mes]);
    assert.ok(!emitted.some(([name]) => name === eventTypes.MESSAGE_SWIPE_DELETED));
});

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
    ctx.chatMetadata.extensions = { qianqianjie: { memory: {} } };
    ctx.eventSource.on(eventTypes.MESSAGE_UPDATED, () => {
        ctx.chat[0].extra = { editedByPlugin: true };
        ctx.chatMetadata.extensions.qianqianjie.memory['剧透人物名'] = '私有记忆文本';
    });
    ctx.eventSource.on(eventTypes.MESSAGE_SWIPE_DELETED, () => { ctx.chat[1].mes += '（插件修正）'; });
    await commitInplace(job, result);
    assert.equal(states.length, 2);
    assert.equal(states[1].chat[0].extra.editedByPlugin, true);
    assert.equal(states[1].metadata.extensions.qianqianjie.memory['剧透人物名'], '私有记忆文本');
    assert.equal(states[1].chat[1].swipes[1], 'Studio 成稿（插件修正）');
    assert.equal(job.steps.at(-1), 'save-final-swipes');
    const diagnostic = job.saveChanges;
    assert.equal(diagnostic.supplementalSave, true);
    assert.deepEqual(diagnostic.phases.map(({ phase }) => phase), [
        'MESSAGE_UPDATED', 'MESSAGE_SWIPE_DELETED', 'studio-sync-current-swipe',
    ]);
    assert.deepEqual(diagnostic.phases[0].metadata, [{ path: '$.extensions.qianqianjie.memory.<field>', change: 'changed' }]);
    assert.deepEqual(diagnostic.phases[1].message, [{ path: '$.mes', change: 'changed' }]);
    assert.deepEqual(diagnostic.pending.messages.map(({ floor }) => floor), [0, 1]);
    const copied = JSON.stringify(diagnostic);
    for (const privateText of ['剧透人物名', '私有记忆文本', 'Studio 成稿']) assert.ok(!copied.includes(privateText));
});

for (const retainedDiff of [false, true]) {
    test(`TT removes the exact Veridis draft diff in the first write (retained diff: ${retainedDiff})`, async () => {
        const { ctx, source, job, result, states, emitted } = await prepareJob();
        const older = { originalMes: '保留版本', programMes: '保留版本', aiMes: null, reverted: false };
        const draft = { originalMes: '删除的差异原文', programMes: '删除的程序净化结果', aiMes: null, reverted: false };
        job.original[veridisDiffs] = { ...(retainedDiff ? { 'swipe:0': older } : {}), 'swipe:1': draft };
        ctx.eventSource.on(eventTypes.MESSAGE_SWIPE_DELETED, () => {
            assert.equal(Object.hasOwn(source[veridisDiffs] ?? {}, 'swipe:1'), false);
        });
        await commitInplace(job, result);
        assert.equal(states.length, 1);
        if (retainedDiff) assert.deepEqual(states[0].chat[1][veridisDiffs], { 'swipe:0': older });
        else assert.equal(Object.hasOwn(states[0].chat[1], veridisDiffs), false);
        assert.equal(emitted.at(-1)[0], eventTypes.MESSAGE_SWIPE_DELETED);
        assert.equal(job.saveChanges.supplementalSave, false);
        assert.deepEqual(job.saveChanges.includedInFirstSave, ['$.__blai_diff_branch_meta["swipe:1"]']);
    });
}

test('a higher Veridis diff branch can still be shifted and saved by the deletion hook', async () => {
    const { ctx, source, job, result, states } = await prepareJob();
    job.original[veridisDiffs] = { 'swipe:1': { programMes: '首稿' }, 'swipe:2': { programMes: '后一个分支' } };
    ctx.eventSource.on(eventTypes.MESSAGE_SWIPE_DELETED, () => {
        const table = source[veridisDiffs];
        table['swipe:1'] = table['swipe:2'];
        delete table['swipe:2'];
    });
    await commitInplace(job, result);
    assert.equal(states.length, 2);
    assert.deepEqual(states[0].chat[1][veridisDiffs], job.original[veridisDiffs]);
    assert.deepEqual(states[1].chat[1][veridisDiffs], { 'swipe:1': { programMes: '后一个分支' } });
    assert.equal(job.saveChanges.phases[0].phase, 'MESSAGE_SWIPE_DELETED');
    assert.ok(job.saveChanges.phases[0].message.some(({ path }) => path === '$.__blai_diff_branch_meta["swipe:2"]'));
});

test('a failed combined write keeps the draft and emits no deletion event', async () => {
    const { ctx, source, job, result, emitted } = await prepareJob();
    const table = { 'swipe:1': { programMes: '仍可恢复的差异' } };
    job.original[veridisDiffs] = table;
    ctx.saveChat = async () => { throw new Error('write rejected'); };
    await assert.rejects(() => commitInplace(job, result), /write rejected/);
    assert.deepEqual(source.swipes, ['既有成稿', '本轮首稿', 'Studio 成稿']);
    assert.equal(source.extra[REVISION].rewrittenSwipe, 2);
    assert.deepEqual(source[veridisDiffs], table);
    assert.equal(job.draftRemoved, undefined);
    assert.equal('auto_rewrite_drafts' in source, false);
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

test('TT rejects a stale target swipe without saving over another page', async () => {
    const { source, job, result, states } = await prepareJob();
    job.expectedResultSwipe = source.swipe_id;
    job.expectedResultSwipeCount = source.swipes.length;
    source.swipe_id = 0;
    source.mes = source.swipes[0];
    const selected = source.mes;
    await assert.rejects(commitInplace(job, result));
    assert.equal(states.length, 0);
    assert.equal(source.swipe_id, 0);
    assert.equal(source.mes, selected);
});

for (const tt of [true, false]) {
    test((tt ? 'TT' : 'ST') + ' error rollback renders before notifying swipe beautifiers', async t => {
        const { ctx, source, states, emitted } = setupRewrite(t, { removeDraftAfterManualRewrite: true },
            { tt, reply: () => '[API Error]\nNo available channel' });
        t.mock.method(console, 'error', () => {});
        const raw = '```html\n<div>原稿</div>\n```';
        source.mes = source.swipes[1] = raw;
        const trace = [];
        ctx.addOneMessage = (message, options) => trace.push(['draw', message.mes, options.forceId]);
        ctx.finalizeMessageContent = async index => {
            await new Promise(setImmediate);
            trace.push(['ready', index]);
        };
        ctx.eventSource.on(eventTypes.MESSAGE_SWIPED, index => trace.push(['swipe', index, ctx.chat[index].mes]));
        await ctx.onRewrite();
        await finishRewrite(ctx);
        assert.deepEqual(trace, [['draw', raw, 1], ...(tt ? [['ready', 1]] : []), ['swipe', 1, raw]]);
        assert.equal(states.at(-1).chat[1].mes, raw);
        assert.equal(emitted.filter(([type]) => type === eventTypes.MESSAGE_RECEIVED).length, 1);
        assert.ok(!emitted.some(([name]) => ['auto-rewrite-studio:rewrite-saved', eventTypes.CHARACTER_MESSAGE_RENDERED].includes(name)));
    });
}

test('rollback never sends the swipe event to a replacement page during asynchronous formatting', async () => {
    const { ctx, source, job, emitted } = await prepareJob();
    ctx.finalizeMessageContent = async () => {
        source.swipe_id = 0;
        source.mes = source.swipes[0];
    };
    await restoreInplace(job);
    assert.equal(source.swipe_id, 0);
    assert.ok(!emitted.some(([name]) => name === eventTypes.MESSAGE_SWIPED));
});

test('a failed feedback turn also completes native display preparation for the restored floor', async t => {
    const { ctx, source } = makeHost();
    const feedback = { is_user: true, extra: { [TEMP]: { id: 'feedback' } } };
    ctx.chat.push(feedback);
    const trace = [];
    globalThis.requestAnimationFrame = callback => callback();
    t.after(() => { delete globalThis.requestAnimationFrame; });
    ctx.redisplayChat = ({ startIndex }) => trace.push(['redraw', startIndex]);
    ctx.finalizeMessageContent = index => trace.push(['ready', index]);
    ctx.eventSource.on(eventTypes.MESSAGE_SWIPED, index => trace.push(['swipe', index]));
    await restore({ id: 'feedback', key: keyOf(ctx), index: 1, prefix: [ctx.chat[0]],
        source, feedback, attempt: { text: source.mes, swipeId: 1 } });
    assert.deepEqual(trace, [['redraw', 1], ['ready', 1], ['swipe', 1]]);
});

test('a failed display hook cannot prevent saving a rollback', async () => {
    const { ctx, source, job, states } = await prepareJob();
    source.swipe_id = 2;
    source.mes = '报错页';
    source.swipes.push(source.mes);
    ctx.eventSource.on(eventTypes.MESSAGE_SWIPED, () => { throw new Error('display failed'); });
    await assert.rejects(restoreInplace(job), /display failed/);
    assert.equal(states.at(-1).chat[1].mes, job.original.mes);
    assert.deepEqual(states.at(-1).chat[1].swipes, job.original.swipes);
});

test('TT cancelled restore never undoes a host edit or selected page', async () => {
    for (const page of [0, 1]) {
        const { source, job, states } = await prepareJob();
        source.swipe_id = page;
        source.mes = 'Edited by the host';
        source.swipes[page] = source.mes;
        job.preserveExternalSwipe = true;
        await restoreInplace(job);
        assert.equal(states.length, 1);
        assert.equal(source.swipe_id, page);
        assert.equal(source.swipes[page], 'Edited by the host');
        assert.equal(source.mes, 'Edited by the host');
        const extra = [source.extra, ...source.swipe_info.map(entry => entry.extra)];
        assert.ok(extra.every(value => Object.values(value).every(item => item?.id !== job.id)));
    }
});
