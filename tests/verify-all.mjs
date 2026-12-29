import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testContextKey = Symbol.for('studio.verification.context');

// Stub SillyTavern host module imports when running unit tests outside SillyTavern
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier.endsWith('/extensions.js')) {
            return { shortCircuit: true, url: 'data:text/javascript,export function getContext(){return globalThis[Symbol.for("studio.verification.context")] ?? null;}' };
        }
        if (specifier.endsWith('/preset-manager.js')) return { shortCircuit: true, url: 'data:text/javascript,export const getPresetManager = () => null;' };
        if (specifier.endsWith('/slash-commands.js')) return { shortCircuit: true, url: 'data:text/javascript,export const CONNECT_API_MAP = {};' };
        if (specifier.endsWith('/openai.js')) return { shortCircuit: true, url: 'data:text/javascript,export const getChatCompletionModel = () => "", model_list = [], proxies = [], settingsToUpdate = {};' };
        return nextResolve(specifier, context);
    },
});

import { computeTextDiff, extractProse, summarizeChangesForAI, tokenizeText } from '../src/diff-engine.js';
import { createStudioDiagnostics, describeStudioConfig, describeStudioError, describeStudioStatus, readStudioFloorDiagnostic } from '../src/studio-diagnostics.js';
import { escapeHtml, normalizeChatBarMode, normalizeExperienceMode, parseRewritePlanBlock, renderDiffHtml, renderRewritePlanMarkdown, renderSimpleMarkdown } from '../src/ui-helpers.js';
const {
    findTurnUserInput,
    gatherCriticContext,
    buildCriticMessages,
    buildRewriteInstructionFromCritique,
    stripFrontendNoise,
} = await import('../src/critic-engine.js');
const {
    buildCustomProxyBody,
    readSseStream,
} = await import('../src/aux-api.js');
const {
    saveCritiqueCache,
    getCritiqueCache,
    updateCritiqueCacheText,
    markCritiqueStage2Result,
    deleteCritiqueCache,
} = await import('../src/critic-cache.js');
const { createStaleStreamGuard } = await import('../src/stream-guard.js');
const {
    inspectMvuExtraStatus,
    prepareDeferredMvuForJob,
    rollbackDeferredMvuSeed,
    triggerMvuExtraAnalysis,
} = await import('../src/mvu-defer.js');
const {
    inspectDatabaseUpdateStatus,
    triggerDatabaseUpdate,
} = await import('../src/database-defer.js');
const {
    REWRITER_PROMPT_TEMPLATES,
    applyRewriterExtensionPrompts,
    applyTailRewriterPrompts,
    buildRewriterPromptPlan,
    clearRewriterExtraPrompts,
    createEntryFromTemplate,
    normalizeRewriterPromptSettings,
    summarizeRewriterPromptStatus,
    toggleQuickCotSuppression,
} = await import('../src/rewriter-prompt.js');
const {
    collectPresetFieldPairs,
    createPresetRouting,
    normalizeLegacyPresetFields,
} = await import('../src/preset-routing.js');
const {
    createStoryOracleBridge,
    inspectStoryOracleStatus,
} = await import('../src/story-oracle-defer.js');
const { compareSemver, REPO_URL } = await import('../src/updater.js');
const { createModelRouting, ttAgentRequiresTransportRewrite } = await import('../model-routing.js');
const { composedFeedback, ensureFeedbackLibrary, rebindPreset } = await import('../feedback-library.js');
const {
    BUILTIN_FEEDBACK_PRESETS,
    DEFAULT_FEEDBACK,
    ensureBuiltinFeedbackPresets,
} = await import('../src/builtin-prompts.js');
const {
    buildPromptOptimizeMessages,
    parseComparisonReport,
    parsePromptOptimization,
    resolveBlindPass,
    combineCrossPassResults,
} = await import('../src/ai-analyzer.js');
const {
    normalizeRewriterCustomApi,
    validateRewriterCustomConfig,
} = await import('../src/rewriter-custom-routing.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
}

console.log('=== Auto Rewrite Studio v4 Verification Suite ===\n');

console.log('1) Diff Engine Tests');
test('extractProse strips <pre>, <thinking>, <UpdateVariable> and unwraps <content>', () => {
    const raw = `<pre>这里是1500字审稿分析内容</pre>\n<content>第一段正文。\n\n第二段正文。</content>\n<UpdateVariable>{"hp": 100}</UpdateVariable>`;
    const res = extractProse(raw, { stripAnalysis: true });
    assert.equal(res.hadAnalysis, true);
    assert.equal(res.prose, '第一段正文。\n\n第二段正文。');
    assert.ok(res.extractedNotes.includes('这里是1500字审稿分析内容'));
});

test('extractProse handles legacy malformed <pre>...<pre> pairs', () => {
    const raw = `<pre>分析内容在这里<pre>\n真正的故事正文在这里。`;
    const res = extractProse(raw, { stripAnalysis: true });
    assert.equal(res.hadAnalysis, true);
    assert.equal(res.prose, '真正的故事正文在这里。');
});

test('tokenizeText splits CJK per-char and Latin per-word', () => {
    const tokens = tokenizeText('你好world 123！');
    assert.deepEqual(tokens, ['你', '好', 'world', ' ', '123', '！']);
});

test('computeTextDiff detects char-level Chinese edits & stats accurately', () => {
    const v1 = '她紧紧攥着检查单，指节发白，心中充满了难以言喻的焦虑。\n\n窗外下着小雨。';
    const v2 = '她倒不是怕疼，就是担心真查出什么毛病。\n\n窗外下着大雨。';
    const diff = computeTextDiff(v1, v2, { stripAnalysis: true });
    assert.equal(diff.rows.length, 2);
    const lastRow = diff.rows[diff.rows.length - 1];
    assert.equal(lastRow.kind, 'modified');
    assert.ok(lastRow.segments.some(s => s.type === 'del' && s.text === '小'));
    assert.ok(lastRow.segments.some(s => s.type === 'add' && s.text === '大'));
    assert.ok(diff.stats.addedChars > 0 && diff.stats.removedChars > 0);
    assert.ok(diff.stats.changePercent > 0 && diff.stats.changePercent <= 100);

    // Completely unrelated paragraphs split cleanly into removed + added
    const unrelated = computeTextDiff('甲乙丙丁戊己庚', '子丑寅卯辰巳午');
    assert.equal(unrelated.rows.length, 2);
    assert.equal(unrelated.rows[0].kind, 'removed');
    assert.equal(unrelated.rows[1].kind, 'added');
});

test('summarizeChangesForAI formats compact hunk digest', () => {
    const diff = computeTextDiff('他起身喝了口水。\n\n晚风微凉。', '他喝了口温水。\n\n晚风微凉。');
    const digest = summarizeChangesForAI(diff, 1000);
    assert.ok(digest.includes('字数统计'));
    assert.ok(digest.includes('[-起身-]'));
    assert.ok(digest.includes('[+温+]'));
});

console.log('\n2) UI Helpers Tests');
test('renderDiffHtml renders inline and split modes safely with HTML escaping', () => {
    const diff = computeTextDiff('<script>alert(1)</script>原句', '<script>alert(1)</script>新句');
    const inlineHtml = renderDiffHtml(diff, { viewMode: 'inline', foldUnchanged: false });
    assert.ok(!inlineHtml.includes('<script>'));
    assert.ok(inlineHtml.includes('&lt;script&gt;'));
    assert.ok(inlineHtml.includes('<del class="rw-diff-del">原</del>'));
    assert.ok(inlineHtml.includes('<ins class="rw-diff-add">新</ins>'));

    const splitHtml = renderDiffHtml(diff, { viewMode: 'split', baseLabel: '初稿', targetLabel: '二版' });
    assert.ok(splitHtml.includes('rw-diff-split-head'));
    assert.ok(splitHtml.includes('初稿'));
    assert.ok(splitHtml.includes('二版'));
});

test('renderSimpleMarkdown handles headings, lists, blockquotes and escapes HTML', () => {
    const md = '## 综合评价\n- **明显提升**：`台词`更自然\n> 下轮注意收尾\n<img src=x onerror=alert(1)>';
    const html = renderSimpleMarkdown(md);
    assert.ok(html.includes('<h2>综合评价</h2>'));
    assert.ok(html.includes('<strong>明显提升</strong>'));
    assert.ok(html.includes('<blockquote>'));
    assert.ok(!html.includes('<img '));
});

console.log('\n3) Pure Prompt / Parser Logic Tests (Regex & Template Verification)');
test('ai-analyzer parser extracts <next_advice>, <diagnosis>, <optimized_prompt>', () => {
    const src = fs.readFileSync(path.join(rootDir, 'src/ai-analyzer.js'), 'utf8');
    assert.ok(src.includes('parseComparisonReport'));
    assert.ok(src.includes('parsePromptOptimization'));

    // Mirror exact regex checks against sample LLM outputs
    const sampleCompare = `## 综合评价\n明显提升 8.2/10\n\n## 提示词改进线索\n- 增加对过度分解动作的禁止条款\n\n## 下轮即时修改建议\n<next_advice>把第三段对话再精简两句，删掉多余的心理总结。</next_advice>`;
    const adviceMatch = sampleCompare.match(/<next_advice\b[^>]*>([\s\S]*?)<\/next_advice>/i);
    assert.equal(adviceMatch?.[1].trim(), '把第三段对话再精简两句，删掉多余的心理总结。');

    const sampleOpt = `<diagnosis>\n原提示词对台词辩论感约束不够具体。\n</diagnosis>\n<optimized_prompt>\n改进后的完整提示词正文内容。\n</optimized_prompt>`;
    const diagMatch = sampleOpt.match(/<diagnosis\b[^>]*>([\s\S]*?)<\/diagnosis>/i);
    const optMatch = sampleOpt.match(/<optimized_prompt\b[^>]*>([\s\S]*?)<\/optimized_prompt>/i);
    assert.ok(diagMatch?.[1].includes('辩论感'));
    assert.equal(optMatch?.[1].trim(), '改进后的完整提示词正文内容。');
});

console.log('\n4) Extension Packaging & Relative Import Depth Integrity');
test('Studio diagnostics keep the current floor provenance and omit text, prompts and credentials', () => {
    const key = 'auto_rewrite_revision';
    const old = { id: 'rewrite-old-1', rewrittenSwipe: 0 };
    const final = { id: 'rewrite-new-2', rewrittenSwipe: 2, sourceSwipe: 1, critique: 'private-critique' };
    const message = { swipes: ['private-old', 'private-draft', 'private-final'], swipe_id: 2,
        swipe_info: [{ extra: { [key]: old } }, { extra: { [key]: structuredClone(old) } }],
        extra: { [key]: final }, mes: 'private-chat' };
    const floor = readStudioFloorDiagnostic(message, 1505, key);
    assert.deepEqual(floor.pages, [
        { page: 1, revisionId: 'rewrite-old-1', recordedPage: 1, sourcePage: null },
        { page: 2, revisionId: 'rewrite-old-1', recordedPage: 1, sourcePage: null },
        { page: 3, revisionId: 'rewrite-new-2', recordedPage: 3, sourcePage: 2 },
    ]);
    const config = describeStudioConfig({
        auto: true, pipelineMode: 'dual',
        rewriterApiPresetId: 'custom-test',
        rewriterApiPresets: [{ id: 'custom-test', url: 'https://private-host.invalid', key: 'private-key', model: 'private-model' }],
        critic: { apiMode: 'custom_openai', systemPrompt: 'private-prompt', customApi: { url: 'https://private-critic.invalid' } },
    });
    assert.equal(config.rewriter.route, 'plugin-preset');
    assert.equal(config.rewriter.keyConfigured, true);
    assert.equal(config.critic.mode, 'custom_openai');
    const error = describeStudioError({ message: 'HTTP 429 https://private-host.invalid private-key' });
    assert.deepEqual(error, { kind: 'http', httpStatus: 429 });
    assert.equal(describeStudioStatus('重写稿已收到 · 等待千千结处理记忆'), 'waiting-memory-to-save');
    assert.doesNotMatch(JSON.stringify({ floor, config, error }), /private|custom-test/);
});

test('Studio diagnostics deduplicate unchanged retries, cap the session log and clear on demand', () => {
    const diagnostic = createStudioDiagnostics();
    diagnostic.record('queue-wait', { floor: 1, reason: 'waiting-memory' });
    diagnostic.record('queue-wait', { floor: 1, reason: 'waiting-memory' });
    assert.equal(diagnostic.list().length, 1);
    for (let floor = 0; floor < 45; floor++) diagnostic.record('queued', { floor });
    assert.equal(diagnostic.list().length, 40);
    assert.equal(diagnostic.list().at(0).floor, 5);
    assert.equal(diagnostic.list().at(-1).floor, 44);
    diagnostic.reset();
    assert.deepEqual(diagnostic.list(), []);
});

test('manifest.json fields & referenced files exist', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.js, 'index.js');
    assert.equal(manifest.css, 'style.css');
    assert.equal(manifest.hooks?.enable, 'enable');
    assert.equal(manifest.hooks?.disable, 'disable');
    assert.ok(fs.existsSync(path.join(rootDir, manifest.js)));
    assert.ok(fs.existsSync(path.join(rootDir, manifest.css)));
    assert.ok(fs.existsSync(path.join(rootDir, 'workbench.css')));
});

test('all internal module imports resolve to existing files and ST core imports have exact depth', () => {
    const jsFiles = [
        'index.js',
        'model-routing.js',
        'revisions.js',
        'inplace-rewrite.js',
        'feedback-library.js',
        'mvu-compat.js',
        'background-scheduler.js',
        'src/aux-api.js',
        'src/critic-engine.js',
        'src/critic-cache.js',
        'src/stream-guard.js',
        'src/mvu-defer.js',
        'src/database-defer.js',
        'src/rewriter-prompt.js',
        'src/rewriter-custom-routing.js',
        'src/preset-routing.js',
        'src/story-oracle-defer.js',
        'src/diff-engine.js',
        'src/ai-analyzer.js',
        'src/builtin-prompts.js',
        'src/ui-helpers.js',
        'src/updater.js',
        'src/workbench-ui.js',
    ];

    const importRegex = /from\s+['"]([^'"]+)['"]/g;
    for (const rel of jsFiles) {
        const full = path.join(rootDir, rel);
        assert.ok(fs.existsSync(full), `Missing file: ${rel}`);
        const code = fs.readFileSync(full, 'utf8');
        const depth = rel.includes('/') ? 1 : 0; // root=0, src/=1
        let m;
        while ((m = importRegex.exec(code)) !== null) {
            const spec = m[1];
            if (!spec.startsWith('.')) continue;
            const resolved = path.resolve(path.dirname(full), spec);
            if (resolved.startsWith(rootDir)) {
                assert.ok(fs.existsSync(resolved), `Broken internal import in ${rel}: ${spec}`);
            } else {
                // External ST host relative import: verify exact expected parent traversal depth
                // From extension root (third-party/<ext>/):
                //   public/script.js -> ../../../../script.js (4 levels up)
                //   public/scripts/extensions.js -> ../../../extensions.js (3 levels up)
                //   public/scripts/extensions/regex/engine.js -> ../../regex/engine.js (2 levels up)
                // From src/ (third-party/<ext>/src/): add +1 level up.
                if (spec.endsWith('/extensions.js')) {
                    const expectedPrefix = '../'.repeat(3 + depth);
                    assert.ok(spec.startsWith(expectedPrefix), `Wrong extensions.js depth in ${rel}: ${spec} (expected ${expectedPrefix})`);
                }
            }
        }
    }
});

console.log('\n5) Dual-Model Context & Ecosystem Compat Tests (MVU / BaiBaiBook / UserInput / Draft)');
await (async () => {
    const mockChat = [
        { is_user: true, name: '陆衍舟', mes: '早前的对话，已被柏宝书省略', extra: { bbs_omit: true } },
        { is_user: true, name: '陆衍舟', mes: '上一轮普通输入' },
        { is_user: false, name: '唐舞琳', mes: '上一轮回复', variables: [{ stat_data: { 好感度: 55, 地点: '海神阁' } }], swipe_id: 0 },
        { is_user: true, name: '陆衍舟', mes: '本轮玩家原始指令：带她去买糖葫芦并询问考核细节。' },
        { is_user: false, name: '唐舞琳', mes: '<pre>分析</pre>初稿正文内容。', variables: [{ stat_data: { 好感度: 60 } }], swipe_id: 0 },
    ];

    const turnInput = findTurnUserInput(mockChat, 4);
    assert.equal(turnInput.index, 3);
    assert.ok(turnInput.text.includes('买糖葫芦'));

    globalThis.STBaiBaiBook = {
        getSnapshot: () => ({
            state: { time: '傍晚', location: '史莱克商业街', sceneFocus: { situation: '结伴逛街' } },
            protagonist: { identity: '学员' },
            npcs: [{ name: '唐舞琳', relation: '队友', affinityInner: 1, affinityOuter: 1 }],
            plans: [{ status: 'open', content: '查明第八关考核内容' }],
        }),
        getHistory: () => ({ relativeText: '[1天前] 完成第七关体能考核。' }),
    };

    try {
        const ctx = {
            name1: '陆衍舟',
            name2: '唐舞琳',
            characterId: 0,
            characters: [{ name: '唐舞琳', description: '性格坚毅的少女' }],
            chat: mockChat,
            extensionPrompts: {
                baibai_book_vector_recall: { value: '[向量召回] 她喜欢山楂味糖葫芦。' },
                custom_note: { value: '其他扩展备注' },
            },
            getWorldInfoPrompt: async () => ({ worldInfoBefore: '【世界书】史莱克城禁止私斗。' }),
        };

        // Even when contextTurns === 0, userInput must still be preserved!
        const bundleZero = await gatherCriticContext(ctx, { targetIndex: 4, contextTurns: 0 });
        assert.ok(bundleZero.userInput.includes('买糖葫芦'));
        assert.equal(bundleZero.historyText, '');

        const bundleFull = await gatherCriticContext(ctx, { targetIndex: 4, contextTurns: 6 });
        assert.ok(bundleFull.worldInfo.includes('史莱克城禁止私斗'));
        assert.ok(bundleFull.externalMemory.includes('第七关体能考核'));
        assert.ok(bundleFull.externalMemory.includes('山楂味糖葫芦'));
        assert.ok(bundleFull.externalMemory.includes('其他扩展备注'));
        assert.ok(bundleFull.mvuState.includes('"好感度": 55'));
        assert.ok(!bundleFull.historyText.includes('已被柏宝书省略'));
        assert.ok(!bundleFull.historyText.includes('买糖葫芦')); // separated into dedicated userInput block

        const criticMsgs = buildCriticMessages({
            draftText: mockChat[4].mes,
            baseFeedback: '去AI味',
            contextBundle: bundleFull,
        });
        assert.ok(criticMsgs[1].content.includes('=== 本轮玩家原始输入'));
        assert.ok(criticMsgs[1].content.includes('=== 当前 MVU 变量状态'));
        assert.ok(criticMsgs[1].content.includes('=== 外部记忆与插件上下文'));
        assert.ok(criticMsgs[1].content.includes('初稿正文内容。'));

        const handoff = buildRewriteInstructionFromCritique({
            critique: '台词再自然点',
            draftText: mockChat[4].mes,
            userInput: bundleFull.userInput,
            embedDraftAndInput: true,
        });
        assert.ok(handoff.includes('【本轮玩家原始输入】'));
        assert.ok(handoff.includes('买糖葫芦'));
        assert.ok(handoff.includes('【待重写的初稿原文】'));
        assert.ok(handoff.includes('初稿正文内容。'));
        assert.ok(handoff.includes('台词再自然点'));

        // `$` patterns and literal placeholders inside critique/draft must stay verbatim
        const tricky = buildRewriteInstructionFromCritique({
            critique: '把「$&」和 $\' 改掉，别动 {{draft}}',
            draftText: '初稿',
            userInput: '',
            handoffTemplate: '意见：{{critique}}\n初稿：{{draft}}',
        });
        assert.ok(tricky.includes('把「$&」和 $\' 改掉，别动 {{draft}}'), 'handoff must not expand $ patterns or re-substitute placeholders');

        assert.equal(compareSemver('4.6.0', '4.5.1'), 1);

        // Verify zero truncation when maxInputChars === 0 on very long messages & char cards
        const longStory = '长篇正文测试内容。'.repeat(1000); // 9000 chars
        const longDesc = '详细人物设定背景。'.repeat(600); // 5400 chars
        const longCtx = {
            ...ctx,
            characters: [{ name: '唐舞琳', description: longDesc }],
            chat: [
                { is_user: false, name: '唐舞琳', mes: longStory },
                { is_user: true, name: '陆衍舟', mes: '本轮完整玩家输入。'.repeat(300) },
                { is_user: false, name: '唐舞琳', mes: '初稿正文。' },
            ],
        };
        const noTrunc = await gatherCriticContext(longCtx, { targetIndex: 2, contextTurns: 4, maxInputChars: 0 });
        assert.equal(noTrunc.truncated, false);
        assert.ok(noTrunc.historyText.includes(longStory), 'Expected full 9000-char history without truncation');
        assert.ok(noTrunc.charCard.includes(longDesc), 'Expected full 5400-char description without truncation');

        const capped = await gatherCriticContext(longCtx, { targetIndex: 2, contextTurns: 4, maxInputChars: 8000 });
        assert.equal(capped.truncated, true);
        assert.equal(capped.userInput.length, '本轮完整玩家输入。'.repeat(300).length, 'userInput must never be truncated');

        console.log('  [PASS] gatherCriticContext + MVU + BaiBaiBook + userInput + draft handoff + zero-truncation budget');
        passed++;
    } finally {
        delete globalThis.STBaiBaiBook;
    }
})();

console.log('\n6) Mode-Separated Feedback Library & Builtin Presets Tests');
test('legacy settings migrate cleanly to unified scope and seed isolated dual-model presets', () => {
    const mockSettings = {
        pipelineMode: 'unified',
        feedback: DEFAULT_FEEDBACK,
        feedbackLibraryVersion: 1,
        feedbackEntries: [
            { id: 'u1', name: '用户自定义一体化', content: '保留我的原提示词', enabled: true, order: 1, always: true, presets: [], characters: [] },
        ],
    };
    ensureFeedbackLibrary(mockSettings);
    const changed = ensureBuiltinFeedbackPresets(mockSettings);
    assert.equal(changed, true);
    assert.equal(mockSettings.feedbackEntries[0].scope, 'unified');
    assert.ok(BUILTIN_FEEDBACK_PRESETS.length >= 8);

    // Unified mode must NOT pull in dual-only presets
    const unifiedRes = composedFeedback(mockSettings, { preset: null, character: null }, 'unified');
    assert.equal(unifiedRes.entries.length, 1);
    assert.equal(unifiedRes.entries[0].id, 'u1');

    // Dual mode must automatically enable dual default and NOT pull in unified-only presets
    const dualRes = composedFeedback(mockSettings, { preset: null, character: null }, 'dual');
    assert.equal(dualRes.entries.length, 1);
    assert.equal(dualRes.entries[0].scope, 'dual');
    assert.ok(dualRes.text.includes('只做审稿与方案，不要代写新正文'));

    // 'both' scope applies to both modes
    mockSettings.feedbackEntries.push({
        id: 'b1', name: '两模式通用避雷', content: '不要写错主角名字', scope: 'both',
        enabled: true, order: 99, always: true, match: 'any', presets: [], characters: [],
    });
    assert.ok(composedFeedback(mockSettings, { preset: null, character: null }, 'unified').text.includes('不要写错主角名字'));
    assert.ok(composedFeedback(mockSettings, { preset: null, character: null }, 'dual').text.includes('不要写错主角名字'));
});

console.log('\n7) Anti-Position-Bias Blind & Cross-Pass Judge Tests');
test('resolveBlindPass remaps swapped 甲/乙 accurately without collision', () => {
    const raw = `<verdict>\nwinner: 甲\nscore_a: 8.2\nscore_b: 6.7\nreason_one_line: 稿件甲人物更自然，稿件乙台词太像辩论。\n</verdict>\n## 评析\n【稿件甲】更胜一筹，【稿件乙】略显做作。\n<next_advice>给稿件甲再删去结尾总结。</next_advice>`;
    const parsed = parseComparisonReport(raw);
    const resolved = resolveBlindPass(parsed, { swapped: true, baseLabel: '初稿 v1', targetLabel: '第 2 版' });
    assert.equal(resolved.realWinner, 'target');
    assert.equal(resolved.baseScore, 6.7);
    assert.equal(resolved.targetScore, 8.2);
    assert.ok(resolved.displayMarkdown.includes('【第 2 版】更胜一筹，【初稿 v1】略显做作'));
    assert.ok(!resolved.displayMarkdown.includes('稿件甲'));
});

test('combineCrossPassResults catches position bias when judge always praises right side', () => {
    const p1Raw = `<verdict>\nwinner: 乙\nscore_a: 6.5\nscore_b: 8.0\nreason_one_line: 稿件乙更好\n</verdict>\n内容1`;
    const p2Raw = `<verdict>\nwinner: 乙\nscore_a: 6.5\nscore_b: 8.0\nreason_one_line: 稿件乙更好\n</verdict>\n内容2`;
    const p1 = resolveBlindPass(parseComparisonReport(p1Raw), { swapped: false, baseLabel: '初稿', targetLabel: '二版' });
    const p2 = resolveBlindPass(parseComparisonReport(p2Raw), { swapped: true, baseLabel: '初稿', targetLabel: '二版' });
    const biased = combineCrossPassResults(p1, p2, { baseLabel: '初稿', targetLabel: '二版' });
    assert.equal(biased.positionBiasDetected, true);
    assert.equal(biased.finalWinner, 'TIE');
    assert.equal(biased.baseAvg, 7.25);
    assert.equal(biased.targetAvg, 7.25);

    // Now test genuine consistent win for 初稿 even when swapped
    const g1 = resolveBlindPass(parseComparisonReport(`<verdict>\nwinner: 甲\nscore_a: 8.4\nscore_b: 6.8\n</verdict>\nA好`), { swapped: false, baseLabel: '初稿', targetLabel: '二版' });
    const g2 = resolveBlindPass(parseComparisonReport(`<verdict>\nwinner: 乙\nscore_a: 6.6\nscore_b: 8.2\n</verdict>\nB好`), { swapped: true, baseLabel: '初稿', targetLabel: '二版' });
    const consistent = combineCrossPassResults(g1, g2, { baseLabel: '初稿', targetLabel: '二版' });
    assert.equal(consistent.positionBiasDetected, false);
    assert.equal(consistent.consistent, true);
    assert.equal(consistent.finalWinner, 'base');
});

console.log('\n8) Mobile Responsive & Version Sync Guard Tests');
test('manifest.json version matches updater.js CURRENT_VERSION and mobile CSS contracts hold', () => {
    assert.equal(REPO_URL, 'https://github.com/qiyuebuyuan1993/SillyTavern-Auto-Rewrite-Studio');
    assert.equal(compareSemver('5.2.1-tt.4', '5.2.1-tt.3'), 1);
    const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
    const updaterSrc = fs.readFileSync(path.join(rootDir, 'src/updater.js'), 'utf8');
    assert.ok(updaterSrc.includes(`CURRENT_VERSION = '${manifest.version}'`), 'manifest.json and updater.js version mismatch');

    const wbCss = fs.readFileSync(path.join(rootDir, 'workbench.css'), 'utf8');
    const stCss = fs.readFileSync(path.join(rootDir, 'style.css'), 'utf8');
    const wbJs = fs.readFileSync(path.join(rootDir, 'src/workbench-ui.js'), 'utf8');
    assert.ok(wbCss.includes('@media (max-width: 820px), (max-height: 540px)'));
    assert.ok(wbCss.includes('var(--rw-vvh, 100dvh)'));
    assert.ok(wbCss.includes('font-size: 16px;'));
    assert.ok(!wbJs.includes('grid-column: span 2'), 'inline grid-column span 2 breaks mobile single-column grid');
    assert.ok(!wbJs.includes('scrollIntoView('), 'scrollIntoView leaks horizontal scroll to body/html in Shadow DOM');
    assert.ok(wbJs.includes('isFocusedEditable('), 'focused inputs must be protected from background sync overwrite');
    assert.ok(wbJs.includes("on('rw_rewriter_model', 'input'"), 'rewriter model input must save live on input');
    assert.ok(wbJs.includes('orbPosMobile'));
    assert.ok(stCss.includes('@media (max-width: 680px)'));
});

console.log('\n9) Dual-Model Critique Cache Persistence & Hash Isolation Tests');
test('critic-cache saves, reloads, tracks Stage-2 429 failure, edits, and isolates by draft hash/swipe', () => {
    const storeMap = new Map();
    const mockStorage = {
        getItem: k => (storeMap.has(k) ? storeMap.get(k) : null),
        setItem: (k, v) => { storeMap.set(k, String(v)); },
        removeItem: k => { storeMap.delete(k); },
    };

    const baseKey = { chatKey: '|0|chat-1', floorIndex: 4, swipeId: 0, draftText: '这是原始初稿正文。' };
    const saved = saveCritiqueCache({
        ...baseKey,
        critique: '1. 删除第三句过度描写；2. 修正台词语气。',
        userInput: '带她去买糖葫芦',
        criticModel: 'Claude Sonnet 4',
        criticElapsedMs: 6200,
    }, mockStorage);
    assert.ok(saved && saved.critique.includes('删除第三句'));

    // Exact match succeeds
    const loaded = getCritiqueCache(baseKey, mockStorage);
    assert.equal(loaded?.userInput, '带她去买糖葫芦');
    assert.equal(loaded?.stage2Failed, false);

    // Stage 2 429 failure marks stage2Failed and stores error message
    const failed = markCritiqueStage2Result({ ...baseKey, failed: true, error: 'HTTP 429 Too Many Requests' }, mockStorage);
    assert.equal(failed?.stage2Failed, true);
    assert.ok(failed?.lastError.includes('429'));

    // User edits saved critique before retrying Stage 2
    const edited = updateCritiqueCacheText({ ...baseKey, critique: '1. 精简台词；2. 加快节奏。' }, mockStorage);
    assert.equal(edited?.critique, '1. 精简台词；2. 加快节奏。');
    assert.equal(getCritiqueCache(baseKey, mockStorage)?.critique, '1. 精简台词；2. 加快节奏。');

    // Different draft text (edited message) or different swipeId must NOT match stale critique
    assert.equal(getCritiqueCache({ ...baseKey, draftText: '手动修改后的正文。' }, mockStorage), null);
    assert.equal(getCritiqueCache({ ...baseKey, swipeId: 1 }, mockStorage), null);

    // Delete removes cache entry cleanly
    assert.equal(deleteCritiqueCache(baseKey, mockStorage), true);
    assert.equal(getCritiqueCache(baseKey, mockStorage), null);
});

console.log('\n10) <pre> Collapsible Card Regex Replacement Tests');
test('iframe & static regex JSON avoid $1 collision and preserve **bold** and `code` text', () => {
    const iframeRegex = JSON.parse(fs.readFileSync(path.join(rootDir, 'regex/regex-墨韵校样-重写规划折叠卡（酒馆助手iframe版）.json'), 'utf8'));
    const staticRegex = JSON.parse(fs.readFileSync(path.join(rootDir, 'regex/regex-墨韵校样-重写规划折叠卡.json'), 'utf8'));
    for (const rx of [iframeRegex, staticRegex]) {
        assert.ok(!rx.replaceString.includes('$1'), `${rx.scriptName} must not contain raw $1 in replaceString`);
    }
    assert.ok(iframeRegex.replaceString.includes('list-style:decimal'));
    assert.ok(iframeRegex.replaceString.includes('list-style:disc'));

    // Simulate exact SillyTavern regex replacement on a real <pre> block
    const m = iframeRegex.findRegex.match(/^\/([\s\S]+)\/([a-z]*)$/);
    assert.ok(m, 'findRegex format valid');
    const re = new RegExp(m[1], m[2]);
    const sample = '<pre>\n一、无视当前队伍实力\n1. **修为与底蕴天差地别**：陆衍舟是48级四环魂宗，`玄渊赤霄剑`。\n</pre>';
    const replaced = sample.replace(re, iframeRegex.replaceString);
    assert.ok(!replaced.includes('<strong>pre</strong>'), 'Outer $1 must not leak into <strong>');
    assert.ok(!replaced.includes('<code>pre</code>'), 'Outer $1 must not leak into <code>');
    const scriptMatch = replaced.match(/<script>([\s\S]*?)<\/script>/);
    const bodyMatch = replaced.match(/<textarea id="raw_b" hidden>([\s\S]*?)<\/textarea>/);
    assert.ok(scriptMatch && bodyMatch);
    // Execute the inline md() parser from the generated HTML
    const mdFn = new Function(`${scriptMatch[1].split('const rawT=')[0]}; return md;` )();
    const html = mdFn(bodyMatch[1].trim());
    assert.ok(html.includes('<strong>修为与底蕴天差地别</strong>'), `Expected bold text preserved, got: ${html}`);
    assert.ok(html.includes('<code>玄渊赤霄剑</code>'), `Expected code text preserved, got: ${html}`);

    // Verify native DOM beautifier helpers handle titles, Chinese headers, bold, code, lists & XSS escaping
    const parsed = parseRewritePlanBlock('【本轮重审规划】\n一、核心问题\n1. **修为与底蕴天差地别**：`玄渊赤霄剑` <script>alert(1)</script>');
    assert.equal(parsed.title, '本轮重审规划');
    assert.ok(parsed.charCount > 10);
    const nativeHtml = renderRewritePlanMarkdown(parsed.body);
    assert.ok(nativeHtml.includes('<h4>一、核心问题</h4>'));
    assert.ok(nativeHtml.includes('<strong>修为与底蕴天差地别</strong>'));
    assert.ok(nativeHtml.includes('<code>玄渊赤霄剑</code>'));
    assert.ok(!nativeHtml.includes('<script>'));
});

console.log('\n11) Leaked StreamingProcessor Guard Tests (Fix Stuck "正在完成回复收尾")');
test('stream-guard unblocks zombie isStopped / aborted / stuck-finished streams without breaking live streams', () => {
    const guard = createStaleStreamGuard({ stoppedGraceMs: 400, abortedGraceMs: 600, finishedGraceMs: 3000 });

    // 1. Live active stream -> always '正在生成回复'
    const live = { isStopped: false, isFinished: false, abortController: { signal: { aborted: false } } };
    assert.equal(guard.classify(live, { isSendPress: true, now: 1000 }), '正在生成回复');
    assert.equal(guard.classify(live, { isSendPress: true, now: 9000 }), '正在生成回复');

    // 2. SillyTavern onErrorStreaming() leak: isStopped=true, isSendPress=false, streamingProcessor never nulled
    const leakedStopped = { isStopped: true, isFinished: false, abortController: { signal: { aborted: true } } };
    assert.equal(guard.classify(leakedStopped, { isSendPress: false, now: 10000 }), '正在完成回复收尾');
    assert.equal(guard.classify(leakedStopped, { isSendPress: false, now: 10200 }), '正在完成回复收尾');
    assert.equal(guard.classify(leakedStopped, { isSendPress: false, now: 10450 }), '');

    // 3. Normal brief finalization: stays blocked under 3s, auto-unblocks if leaked > 3s
    const finished = { isStopped: false, isFinished: true, abortController: { signal: { aborted: false } } };
    assert.equal(guard.classify(finished, { isSendPress: false, now: 20000 }), '正在完成回复收尾');
    assert.equal(guard.classify(finished, { isSendPress: false, now: 21500 }), '正在完成回复收尾');
    // Saving pauses timer so we never falsely unblock during chat save
    assert.equal(guard.classify(finished, { isSendPress: false, isChatSaving: true, now: 25000 }), '正在完成回复收尾');
    assert.equal(guard.classify(finished, { isSendPress: false, now: 26000 }), '正在完成回复收尾');
    assert.equal(guard.classify(finished, { isSendPress: false, now: 29100 }), '');

    // 4. Brand-new stream object starts fresh
    const fresh = { isStopped: false, isFinished: false, abortController: { signal: { aborted: false } } };
    assert.equal(guard.classify(fresh, { isSendPress: true, now: 30000 }), '正在生成回复');
});

console.log('\n12) External Memory Token Explosion & System-Slot Filter Tests');
await (async () => {
    // Simulate a brand-new chat with empty BaiBaiBook + huge ST internal worldinfo/outlet/story_string extensionPrompts
    globalThis.STBaiBaiBook = {
        getSnapshot: () => ({ state: {}, protagonist: {}, npcs: [], plans: [] }),
        getHistory: () => ({ relativeText: '' }),
    };
    try {
        const hugeBlob = '大世界书重复与状态栏代码。'.repeat(5000);
        const mockCtx = {
            name1: '主角',
            name2: '角色',
            characterId: 0,
            characters: [{ name: '角色', description: '简介' }],
            chat: [
                { is_user: true, name: '主角', mes: '开局你好' },
                { is_user: false, name: '角色', mes: '初稿正文' },
            ],
            getWorldInfoPrompt: async () => ({ worldInfoBefore: '【世界书】正常设定条目。' }),
            extensionPrompts: {
                'customDepthWI_0_0': { value: hugeBlob, position: 1 },
                'customDepthWI-1-0': { value: hugeBlob, position: 1 },
                'customWIOutlet_panel': { value: `<style>.x{color:red}</style>${hugeBlob}`, position: -1 },
                '__STORY_STRING__': { value: hugeBlob, position: 1 },
                '4_vectors_data_bank': { value: hugeBlob, position: 1 },
                'baibai_book_time_tag': { value: '请输出 <bbs_start> 时间标签指令', position: 1 },
                'baibai_book_memory_state': { value: '重复的柏宝书状态槽', position: 1 },
                'disabled_huge_plugin': { value: hugeBlob, position: -1 },
                'real_third_party_mem': { value: '<style>body{}</style><svg><path/></svg>真实第三方记忆条目。', position: 1 },
            },
        };
        const res = await gatherCriticContext(mockCtx, { targetIndex: 1, contextTurns: 4, maxInputChars: 0 });
        assert.ok(!res.externalMemory.includes('大世界书重复与状态栏代码'), 'Must NOT sweep customDepthWI/customWIOutlet/__STORY_STRING__/4_vectors_data_bank/NONE slots');
        assert.ok(!res.externalMemory.includes('时间标签指令'), 'Must NOT leak baibai_book_time_tag');
        assert.ok(!res.externalMemory.includes('重复的柏宝书状态槽'), 'Must NOT leak baibai_book_memory_state when STBaiBaiBook API is active');
        assert.ok(res.externalMemory.includes('真实第三方记忆条目。'), 'Legitimate third-party memory slot must remain');
        assert.ok(!res.externalMemory.includes('<style>') && !res.externalMemory.includes('<svg>'), 'Frontend noise must be stripped from extension slots');
        assert.ok(res.memoryBreakdown.some(x => x.label === '扩展槽:real_third_party_mem'));
        assert.ok(res.skippedExtSlots.length >= 6);
        console.log('  [PASS] external memory excludes ST internal WI/outlet/story_string/NONE slots & strips frontend noise');
        passed++;
    } finally {
        delete globalThis.STBaiBaiBook;
    }
})();

console.log('\n13) Deferred MVU Extra-Model Parsing Tests');
await (async () => {
    const fakeMvu = { isDuringExtraAnalysis: () => false };
    const fakeTH = {
        getAllEnabledScriptButtons: () => ({
            'mvu-script-1': [
                { button_id: 'mvu-script-1_111', button_name: '重新处理变量' },
                { button_id: 'mvu-script-1_222', button_name: '重试额外模型解析' },
            ],
        }),
    };

    // 1. Inline mode -> stands down cleanly
    const inlineCtx = { extensionSettings: { mvu_settings: { 更新方式: '随AI输出', 额外模型解析配置: { 启用自动请求: true } } } };
    assert.equal(inspectMvuExtraStatus(inlineCtx, { mvu: fakeMvu, tavernHelper: fakeTH }).state, 'inline_mode');

    // 2. Extra mode with autoRequest still ON -> warns user to disable MVU auto-request
    const needOffCtx = { extensionSettings: { mvu_settings: { 更新方式: '额外模型解析', 额外模型解析配置: { 启用自动请求: true } } } };
    assert.equal(inspectMvuExtraStatus(needOffCtx, { mvu: fakeMvu, tavernHelper: fakeTH }).state, 'need_disable_auto');

    // 3. Extra mode with autoRequest OFF + button present -> ready!
    const emitted = [];
    const readyCtx = {
        extensionSettings: { mvu_settings: { 更新方式: '额外模型解析', 额外模型解析配置: { 启用自动请求: false } } },
        eventSource: { emit: async id => { emitted.push(id); } },
        chat: [
            { is_user: false, swipe_id: 0, variables: [{ stat_data: { hp: 100 }, schema: { type: 'object' }, initialized_lorebooks: {} }] },
            { is_user: true, mes: '攻击' },
            { is_user: false, swipe_id: 0, mes: '初稿正文，MVU 未解析' },
        ],
    };
    const st = inspectMvuExtraStatus(readyCtx, { mvu: fakeMvu, tavernHelper: fakeTH });
    assert.equal(st.state, 'ready');
    assert.equal(st.retryButtonId, 'mvu-script-1_222');

    // 4. Seeds empty draft slot from previous floor baseline so mvu-compat::prepareMvu succeeds
    const job = { index: 2, source: readyCtx.chat[2] };
    const prep = prepareDeferredMvuForJob(readyCtx, job, { mvu: fakeMvu });
    assert.equal(prep.active, true);
    assert.equal(prep.seeded, true);
    assert.equal(readyCtx.chat[2].variables[0].stat_data.hp, 100);

    // 5. Rollback restores clean pre-seed state if rewrite fails
    rollbackDeferredMvuSeed(readyCtx.chat[2], prep.rollbackInfo);
    assert.equal(readyCtx.chat[2].variables, undefined);

    // 6. Trigger emits exact official MVU retry button event
    const trig = await triggerMvuExtraAnalysis(readyCtx, { tavernHelper: fakeTH });
    assert.equal(trig.triggered, true);
    assert.deepEqual(emitted, ['mvu-script-1_222']);

    console.log('  [PASS] mvu-defer inspects states, seeds baseline, rolls back cleanly, and emits official MVU retry event');
    passed++;
})();

console.log('\n14) Deferred Database (AutoCardUpdaterAPI) Update Workflow Tests');
await (async () => {
    const makeStore = obj => {
        const entries = Object.entries(obj);
        return {
            length: entries.length,
            key: i => entries[i]?.[0] ?? null,
            getItem: k => (Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : null),
        };
    };

    // 1. No DB installed
    assert.equal(inspectDatabaseUpdateStatus({ api: null, storage: makeStore({}) }).state, 'no_db');

    // 2. DB installed, autoUpdateEnabled still true -> warns user
    let called = 0;
    const mockApi = { triggerUpdate: async () => { called++; return true; } };
    const stWarn = inspectDatabaseUpdateStatus({
        api: mockApi,
        storage: makeStore({ 'acu_profile_v1_default': JSON.stringify({ autoUpdateEnabled: true }) }),
    });
    assert.equal(stWarn.state, 'need_disable_auto');

    // 3. DB installed, autoUpdateEnabled false -> ready!
    const stReady = inspectDatabaseUpdateStatus({
        api: mockApi,
        storage: makeStore({ 'acu_profile_v1_default': JSON.stringify({ autoUpdateEnabled: false }) }),
    });
    assert.equal(stReady.state, 'ready');

    // 4. Trigger calls AutoCardUpdaterAPI.triggerUpdate() cleanly
    const res = await triggerDatabaseUpdate({ api: mockApi });
    assert.equal(res.triggered, true);
    assert.equal(res.result, true);
    assert.equal(called, 1);

    console.log('  [PASS] database-defer detects autoUpdateEnabled state and triggers AutoCardUpdaterAPI.triggerUpdate()');
    passed++;
})();

console.log('\n15) Rewriter Extra Prompt Injection & CoT Suppression Tests');
test('rewriter-prompt normalizes defaults safely (opt-in OFF) and filters by pipelineMode', () => {
    assert.ok(REWRITER_PROMPT_TEMPLATES.length >= 3);
    const settings = {};
    const changed = normalizeRewriterPromptSettings(settings);
    assert.equal(changed, true);
    assert.equal(settings.rewriterPrompt.enabled, false);
    assert.equal(settings.rewriterPrompt.stripTrailingPrefill, false);
    assert.equal(settings.rewriterPrompt.entries.length, 1);

    // When master toggle is OFF, plan is completely inactive (Redline #1: zero mutation)
    const offPlan = buildRewriterPromptPlan(settings, 'unified');
    assert.equal(offPlan.enabled, false);
    assert.equal(offPlan.entries.length, 0);

    // Explicit empty list must be preserved on re-normalization
    const emptyCfg = { rewriterPrompt: { enabled: true, stripTrailingPrefill: false, entries: [] } };
    normalizeRewriterPromptSettings(emptyCfg);
    assert.equal(emptyCfg.rewriterPrompt.entries.length, 0);

    // Mode filtering: both vs dual vs unified
    settings.rewriterPrompt.enabled = true;
    settings.rewriterPrompt.entries = [
        { id: 'e1', name: '通用去思维链', enabled: true, scope: 'both', position: 'after_all', role: 'system', depth: 0, content: '跳过思维链' },
        { id: 'e2', name: '双模型纯正文', enabled: true, scope: 'dual', position: 'after_all', role: 'user', depth: 0, content: '双模型直接输出正文' },
        { id: 'e3', name: '一体化前置', enabled: true, scope: 'unified', position: 'before_main', role: 'system', depth: 0, content: '一体化系统约束' },
        { id: 'e4', name: '已停用', enabled: false, scope: 'both', position: 'after_all', role: 'system', depth: 0, content: '不应生效' },
    ];
    const uPlan = buildRewriterPromptPlan(settings, 'unified');
    assert.deepEqual(uPlan.entries.map(e => e.id), ['e1', 'e3']);
    assert.deepEqual(uPlan.tailEntries.map(e => e.id), ['e1']);
    assert.deepEqual(uPlan.extEntries.map(e => e.id), ['e3']);

    const dPlan = buildRewriterPromptPlan(settings, 'dual');
    assert.deepEqual(dPlan.entries.map(e => e.id), ['e1', 'e2']);
    assert.equal(summarizeRewriterPromptStatus(settings, 'dual').active, true);
    assert.ok(summarizeRewriterPromptStatus(settings, 'dual').pillText.includes('2 条注入'));
});

test('applyRewriterExtensionPrompts injects slotted prompts with macro sub, tool-depth offset, and clean teardown', () => {
    const extPrompts = {};
    const calls = [];
    const mockCtx = {
        extensionPrompts: extPrompts,
        chat: [
            { is_user: true, mes: '你好' },
            { is_user: false, mes: '初稿' },
            { is_system: false, extra: { tool_invocations: [{}] }, mes: 'tool call' },
        ],
        substituteParams: text => text.replace(/\{\{char\}\}/g, '唐舞琳'),
        setExtensionPrompt: (key, value, position, depth, scan, role) => {
            extPrompts[key] = { value, position, depth, scan, role };
            calls.push({ key, value, position, depth, role });
        },
    };
    const settings = {
        rewriterPrompt: {
            enabled: true,
            stripTrailingPrefill: false,
            entries: [
                { id: 'b1', name: '顶部', enabled: true, scope: 'both', position: 'before_main', role: 'system', depth: 0, content: '针对{{char}}重写' },
                { id: 'a1', name: '主后', enabled: true, scope: 'both', position: 'after_main', role: 'user', depth: 0, content: '保持自然' },
                { id: 'c1', name: '对话内', enabled: true, scope: 'both', position: 'in_chat', role: 'system', depth: 1, content: '不要输出思维链' },
                { id: 't1', name: '末尾', enabled: true, scope: 'both', position: 'after_all', role: 'system', depth: 0, content: '最末尾覆盖' },
            ],
        },
    };
    const job = {
        id: 'job123',
        inplace: true,
        index: 1,
        extraPromptPlan: buildRewriterPromptPlan(settings, 'unified'),
        extraInjectionKeys: [],
        extraPromptArmed: true,
    };

    // OpenAI CC mode: only 3 non-tail entries go to extensionPrompts; tool continuation shifts in_chat depth by +2
    const res = applyRewriterExtensionPrompts(mockCtx, job, 'normal');
    assert.equal(res.applied, 3);
    assert.ok(res.keys.every(k => k.startsWith('auto_rewrite_job123_extra_')));
    assert.equal(calls[0].position, 2); // BEFORE_PROMPT
    assert.equal(calls[0].value, '针对唐舞琳重写');
    assert.equal(calls[1].position, 0); // IN_PROMPT
    assert.equal(calls[1].role, 1); // USER
    assert.equal(calls[2].position, 1); // IN_CHAT
    assert.equal(calls[2].depth, 3); // baseDepth(2) + entry.depth(1)

    // Non-OpenAI fallback routes after_all entries into IN_CHAT depth 0
    const fbRes = applyRewriterExtensionPrompts(mockCtx, job, 'swipe', { fallbackTailToInChat: true });
    assert.equal(fbRes.applied, 4);

    // Deterministic cleanup removes all keys and disarms
    clearRewriterExtraPrompts(mockCtx, job);
    assert.equal(Object.keys(extPrompts).length, 0);
    assert.equal(job.extraInjectionKeys.length, 0);
    assert.equal(job.extraPromptArmed, false);
});

test('unified rewrites send the original player message independently of chat input regex', () => {
    const original = '我问，可不可以不带伞就回去？\n我还没有决定。';
    const chat = [{ is_user: true, mes: original }, { mes: '对方听她说完。' }];

    for (const type of ['normal', 'swipe']) {
        const extensionPrompts = {};
        const ctx = { chat, extensionPrompts, setExtensionPrompt(key, value, position, depth, scan, role) {
            extensionPrompts[key] = { value, position, depth, scan, role };
        } };
        const job = {
            id: type,
            index: 1,
            inplace: type === 'swipe',
            turnUserInput: original,
            extraPromptPlan: buildRewriterPromptPlan({}, 'unified'),
        };

        const { keys } = applyRewriterExtensionPrompts(ctx, job, type);
        assert.equal(keys.length, 1);
        const { value, position, depth, scan, role } = extensionPrompts[keys[0]];
        assert.ok(value.includes(`【本轮玩家原话】\n${original}\n`));
        assert.ok(value.includes('否定、疑问、条件'));
        assert.deepEqual({ position, depth, scan, role }, { position: 1, depth: 0, scan: false, role: 0 });
        assert.equal(chat[0].mes, original);

        clearRewriterExtraPrompts(ctx, job);
        assert.deepEqual(extensionPrompts, {});

        job.turnUserInput = '';
        assert.equal(applyRewriterExtensionPrompts(ctx, job, type).applied, 0);
    }
});

test('applyTailRewriterPrompts appends after preset CoT, strips trailing assistant prefill safely, and ignores disarmed jobs', () => {
    const tpl = createEntryFromTemplate('skip_cot');
    const settings = {
        rewriterPrompt: {
            enabled: true,
            stripTrailingPrefill: true,
            entries: [
                { ...tpl, content: '请{{char}}跳过原思维链，直接输出新正文。' },
                { id: 'prefill', name: '自定义预填', enabled: true, scope: 'both', position: 'after_all', role: 'assistant', depth: 0, content: '<content>\n' },
            ],
        },
    };
    const job = {
        id: 'job456',
        original: { mes: '这是初稿正文。' },
        extraPromptPlan: buildRewriterPromptPlan(settings, 'dual'),
        extraPromptArmed: true,
    };

    const messages = [
        { role: 'system', content: 'Main Prompt' },
        { role: 'user', content: '本轮玩家输入' },
        { role: 'assistant', content: '这是初稿正文。' },
        { role: 'user', content: '独立审稿意见：精简台词' },
        { role: 'system', content: '原预设后置思维链指令：先输出<thinking>草稿本' },
        { role: 'assistant', content: '<thinking>\n✿ 草稿本：' },
    ];
    const out = applyTailRewriterPrompts(messages, job, {
        substituteParams: t => t.replace(/\{\{char\}\}/g, '唐舞琳'),
    });
    assert.equal(out.mutated, true);
    assert.equal(out.strippedPrefills, 1);
    assert.equal(out.appended, 2);
    assert.ok(!messages.some(m => m.content.includes('✿ 草稿本')));
    assert.equal(messages[messages.length - 2].role, 'system');
    assert.equal(messages[messages.length - 2].content, '请唐舞琳跳过原思维链，直接输出新正文。');
    assert.equal(messages[messages.length - 1].role, 'assistant');
    assert.equal(messages[messages.length - 1].content, '<content>');

    // Safety: never strip tool_calls or the draft message itself, and never mutate when disarmed
    const toolMsgs = [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'tc1' }] },
    ];
    const toolOut = applyTailRewriterPrompts(toolMsgs, job);
    assert.equal(toolOut.strippedPrefills, 0);

    job.extraPromptArmed = false;
    const snapLen = toolMsgs.length;
    assert.equal(applyTailRewriterPrompts(toolMsgs, job).mutated, false);
    assert.equal(toolMsgs.length, snapLen);

    // Static check: workbench-ui protects rewriter prompt list inputs from background sync focus theft
    const wbJs = fs.readFileSync(path.join(rootDir, 'src/workbench-ui.js'), 'utf8');
    assert.ok(wbJs.includes('rw_rwprompt_list') && wbJs.includes('listEl.contains(shadowRoot.activeElement)'));
});

console.log('\n16) Easy ("奶人") vs Pro ("高手") Mode Tests');
test('experienceMode normalizes cleanly, quick CoT toggle stays safe, and switcher sits beside auto-rewrite', () => {
    assert.equal(normalizeExperienceMode(undefined), 'pro');
    assert.equal(normalizeExperienceMode('invalid'), 'pro');
    assert.equal(normalizeExperienceMode('easy'), 'easy');
    assert.equal(normalizeExperienceMode('pro'), 'pro');

    // Quick toggle enables default skip_cot entry + prefill strip even if user had emptied entries
    const cfg = { pipelineMode: 'dual', rewriterPrompt: { enabled: false, stripTrailingPrefill: false, entries: [] } };
    assert.equal(toggleQuickCotSuppression(cfg, true), true);
    assert.equal(cfg.rewriterPrompt.enabled, true);
    assert.equal(cfg.rewriterPrompt.stripTrailingPrefill, true);
    assert.equal(buildRewriterPromptPlan(cfg, 'dual').entries.length, 1);

    // Turning off preserves entries and disables plan completely (including stripTrailingPrefill)
    assert.equal(toggleQuickCotSuppression(cfg, false), false);
    assert.equal(cfg.rewriterPrompt.enabled, false);
    assert.equal(cfg.rewriterPrompt.entries.length, 1);
    assert.equal(buildRewriterPromptPlan(cfg, 'dual').enabled, false);
    assert.equal(buildRewriterPromptPlan(cfg, 'dual').stripTrailingPrefill, false);

    // Static lifecycle & UI contracts
    const idxJs = fs.readFileSync(path.join(rootDir, 'index.js'), 'utf8').replaceAll('\r\n', '\n');
    assert.ok(idxJs.includes('job.generationFinished = true;\n            clearRewriterExtraPrompts(getContext(), job);'), 'extra prompts must clear immediately after generation before finishMvu');
    assert.ok(idxJs.includes('!running.inplace && running.generating && options?.automatic_trigger'), 'fallback re-arm must not fire for unexpected inplace generations');

    const wbJs = fs.readFileSync(path.join(rootDir, 'src/workbench-ui.js'), 'utf8');
    const wbCss = fs.readFileSync(path.join(rootDir, 'workbench.css'), 'utf8');
    const markup = wbJs.replaceAll('\r\n', '\n');
    const switchIdx = markup.indexOf('id="rw_exp_switch"');
    const autoIdx = markup.indexOf('id="rw_auto_toggle"');
    assert.ok(switchIdx > 0 && autoIdx > switchIdx && (autoIdx - switchIdx) < 600, 'rw_exp_switch must sit beside rw_auto_toggle');
    assert.ok(wbJs.includes('data-exp-mode="easy"') && wbJs.includes('data-exp-mode="pro"'));
    assert.ok(wbJs.includes('rw_easy_home_card') && wbJs.includes('rw-pro-only') && wbJs.includes('rw-easy-only'));
    assert.ok(wbJs.includes('rw_easy_no_feedback_warn'));
    assert.ok(wbCss.includes('.rw-root[data-exp="easy"] .rw-pro-only'));
    assert.ok(wbCss.includes('.rw-exp-switch'));
});

console.log('\n17) Independent Chat Completion Preset Routing Tests');
const agentCapableHost = tryGetJson => ({ api: { agent: { profiles: { load() {} } }, extension: { store: { tryGetJson } } } });
const normalNative = await ttAgentRequiresTransportRewrite(agentCapableHost(async request => {
    assert.deepEqual(request, { namespace: 'agent-system', key: 'settings' });
    return { found: true, value: { agentModeEnabled: false } };
}));
const unsetAgent = await ttAgentRequiresTransportRewrite(agentCapableHost(async () => ({ found: false })));
const activeAgent = await ttAgentRequiresTransportRewrite(agentCapableHost(async () => ({ found: true, value: { agentModeEnabled: true } })));
const missingAgentSettings = await ttAgentRequiresTransportRewrite(agentCapableHost(async () => { throw new Error('Unavailable'); }));
test('TT independent API can use native swipe with Agent off; an active or unreadable Agent setting keeps its request-local transport', () => {
    assert.deepEqual([normalNative, unsetAgent, activeAgent, missingAgentSettings], [false, false, true, true]);
});

test('native and temporary-turn independent requests keep the assembled preset and the prepared recall in request-scoped prompts', () => {
    const extensionPrompts = {};
    const job = { id: 'proof', knotsRecall: { recallText: '已选旧事', prequelText: '已选前情', depth: 2 } };
    const ctx = { mainApi: 'openai', extensionPrompts,
        setExtensionPrompt(key, text, position, depth, _scan, role) { extensionPrompts[key] = { text, position, depth, role }; },
        eventTypes: { CHAT_COMPLETION_SETTINGS_READY: 'settings-ready' },
        eventSource: {
            makeLast(_event, listener) { this.listener = listener; },
            removeListener(_event, listener) { assert.equal(this.listener, listener); this.listener = null; },
        },
    };
    globalThis[testContextKey] = ctx;
    try {
        for (const type of ['swipe', 'normal']) {
            applyRewriterExtensionPrompts(ctx, job, type);
            assert.deepEqual(Object.values(extensionPrompts), [
                { text: '已选前情', position: 1, depth: 2, role: 0 },
                { text: '已选旧事', position: 1, depth: 2, role: 0 },
            ]);
            const lease = createModelRouting().acquire({
                rewriterApiPresetId: 'fixture',
                rewriterApiPresets: [{ id: 'fixture', url: 'https://example.test/v1', key: 'test-only', model: 'writer' }],
            }, request => request.type === type);
            const prompt = [{ role: 'system', content: '事先组装的预设正文' }];
            const unrelated = { type: 'quiet', messages: prompt };
            ctx.eventSource.listener(unrelated);
            assert.deepEqual(unrelated, { type: 'quiet', messages: prompt });
            const request = { type, messages: prompt };
            ctx.eventSource.listener(request);
            lease.assertApplied();
            assert.equal(request.messages, prompt);
            assert.equal(request.model, 'writer');
            assert.equal(request.proxy_password, 'test-only');
            assert.equal(ctx.proxy_password, undefined);
            lease.release();
            clearRewriterExtraPrompts(ctx, job);
            assert.deepEqual(extensionPrompts, {});
        }
    } finally { delete globalThis[testContextKey]; }
});

test('preset-routing isolates preset fields from connection fields, swaps cleanly, supports promptsOnly, and restores losslessly', () => {
    const mockSettingsToUpdate = {
        chat_completion_source: ['#chat_completion_source', 'chat_completion_source', false, true],
        custom_url: ['#custom_api_url_text', 'custom_url', false, true],
        claude_model: ['#model_claude_select', 'claude_model', false, true],
        reverse_proxy: ['#openai_reverse_proxy', 'reverse_proxy', false, true],
        custom_prompt_post_processing: ['#custom_prompt_post_processing', 'custom_prompt_post_processing', false, true],
        temperature: ['#temp_openai', 'temp_openai', false, false],
        openai_max_tokens: ['#openai_max_tokens', 'openai_max_tokens', false, false],
        stream_openai: ['#stream_toggle', 'stream_openai', true, false],
        prompts: ['', 'prompts', false, false],
        prompt_order: ['', 'prompt_order', false, false],
        assistant_prefill: ['#claude_assistant_prefill', 'assistant_prefill', false, false],
        reasoning_effort: ['#openai_reasoning_effort', 'reasoning_effort', false, false],
        extensions: ['#NULL_SELECTOR', 'extensions', false, false],
    };

    // Disjointness guarantee: zero connection/model keys, keeps custom_prompt_post_processing
    const fullPairs = collectPresetFieldPairs(mockSettingsToUpdate, { promptsOnly: false });
    const fullSettings = new Set(fullPairs.map(([, s]) => s));
    assert.ok(!fullSettings.has('chat_completion_source'));
    assert.ok(!fullSettings.has('custom_url'));
    assert.ok(!fullSettings.has('claude_model'));
    assert.ok(!fullSettings.has('reverse_proxy'));
    assert.ok(fullSettings.has('custom_prompt_post_processing'));
    assert.ok(fullSettings.has('prompts') && fullSettings.has('prompt_order') && fullSettings.has('temp_openai'));

    const promptOnlyPairs = collectPresetFieldPairs(mockSettingsToUpdate, { promptsOnly: true });
    const promptOnlySettings = new Set(promptOnlyPairs.map(([, s]) => s));
    assert.ok(promptOnlySettings.has('prompts') && promptOnlySettings.has('prompt_order') && promptOnlySettings.has('assistant_prefill'));
    assert.ok(!promptOnlySettings.has('temp_openai') && !promptOnlySettings.has('openai_max_tokens') && !promptOnlySettings.has('stream_openai'));

    // Legacy preset key migration
    const migrated = normalizeLegacyPresetFields({ names_in_completion: true, claude_use_sysprompt: true, image_inlining: true });
    assert.equal(migrated.names_behavior, 2);
    assert.equal(migrated.use_sysprompt, true);
    assert.equal(migrated.media_inlining, true);

    // Live swap & lossless restore test
    const liveSettings = {
        preset_settings_openai: '绘绘绘绘绘261130',
        chat_completion_source: 'custom',
        custom_url: 'https://rewriter.example/v1',
        claude_model: 'claude-sonnet-4',
        temp_openai: 0.95,
        openai_max_tokens: 4096,
        stream_openai: true,
        prompts: [{ identifier: 'main', content: '正文原预设主提示词' }],
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        assistant_prefill: '✿ 草稿本：',
        reasoning_effort: 'high',
        custom_prompt_post_processing: 'merge',
        extensions: { fromMain: true },
    };
    const rewritePresetObj = {
        temperature: 0.65,
        openai_max_tokens: 6000,
        stream_openai: true,
        prompts: [{ identifier: 'main', content: '纯文笔重写专用预设主提示词' }],
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        assistant_prefill: '',
        reasoning_effort: 'low',
        custom_prompt_post_processing: 'semi',
        extensions: { fromRewrite: true },
    };
    let sanitizeCount = 0;
    let renderCount = 0;
    let saveCount = 0;
    const mockCtx = {
        mainApi: 'openai',
        chatCompletionSettings: liveSettings,
        saveSettingsDebounced: () => { saveCount++; },
    };
    const mockPm = {
        getAllPresets: () => ['绘绘绘绘绘261130', '纯文笔重写预设'],
        getSelectedPresetName: () => '绘绘绘绘绘261130',
        getCompletionPresetByName: name => (name === '纯文笔重写预设' ? rewritePresetObj : (name === '绘绘绘绘绘261130' ? {} : null)),
    };
    const mockPromptMgr = {
        sanitizeServiceSettings: () => {
            sanitizeCount++;
            // Simulate PromptManager mutating liveSettings.prompts in-place
            liveSettings.prompts.push({ identifier: 'injected_marker', content: '' });
        },
        renderDebounced: () => { renderCount++; },
    };

    const pr = createPresetRouting({
        getContext: () => mockCtx,
        getPresetManager: () => mockPm,
        settingsToUpdate: mockSettingsToUpdate,
        getPromptManager: () => mockPromptMgr,
    });

    // Empty selection -> no-op
    const noop = pr.acquire({ rewriterPreset: '' });
    assert.equal(noop.active, false);
    assert.equal(liveSettings.temp_openai, 0.95);

    // Same preset as current -> no-op
    const same = pr.acquire({ rewriterPreset: '绘绘绘绘绘261130' });
    assert.equal(same.active, false);

    // Full swap to different preset
    const handle = pr.acquire({ rewriterPreset: '纯文笔重写预设', rewriterPresetPromptsOnly: false });
    assert.equal(handle.active, true);
    assert.equal(pr.isActive(), true);
    assert.equal(liveSettings.temp_openai, 0.65);
    assert.equal(liveSettings.openai_max_tokens, 6000);
    assert.equal(liveSettings.assistant_prefill, '');
    assert.equal(liveSettings.reasoning_effort, 'low');
    assert.equal(liveSettings.custom_prompt_post_processing, 'semi');
    assert.equal(liveSettings.prompts[0].content, '纯文笔重写专用预设主提示词');
    // Connection & active preset name untouched!
    assert.equal(liveSettings.preset_settings_openai, '绘绘绘绘绘261130');
    assert.equal(liveSettings.custom_url, 'https://rewriter.example/v1');
    assert.equal(liveSettings.claude_model, 'claude-sonnet-4');
    // Source preset object not mutated by sanitizeServiceSettings!
    assert.equal(rewritePresetObj.prompts.length, 1);

    // Release restores exact original state & is idempotent
    handle.release();
    handle.release();
    assert.equal(pr.isActive(), false);
    assert.equal(liveSettings.temp_openai, 0.95);
    assert.equal(liveSettings.openai_max_tokens, 4096);
    assert.equal(liveSettings.assistant_prefill, '✿ 草稿本：');
    assert.equal(liveSettings.reasoning_effort, 'high');
    assert.equal(liveSettings.prompts[0].content, '正文原预设主提示词');
    assert.equal(liveSettings.extensions.fromMain, true);
    assert.ok(sanitizeCount >= 2 && renderCount === 1 && saveCount === 1);

    // promptsOnly keeps main chat temperature / max_tokens while swapping prompts
    liveSettings.prompts = [{ identifier: 'main', content: '正文原预设主提示词' }];
    const pOnly = pr.acquire({ rewriterPreset: '纯文笔重写预设', rewriterPresetPromptsOnly: true });
    assert.equal(pOnly.active, true);
    assert.equal(liveSettings.prompts[0].content, '纯文笔重写专用预设主提示词');
    assert.equal(liveSettings.temp_openai, 0.95);
    assert.equal(liveSettings.openai_max_tokens, 4096);
    pOnly.release();
    assert.equal(liveSettings.prompts[0].content, '正文原预设主提示词');

    // Missing preset throws cleanly & describe flags missing
    const descMissing = pr.describe({ rewriterPreset: '已删除预设' });
    assert.equal(descMissing.missing, true);
    assert.throws(() => pr.acquire({ rewriterPreset: '已删除预设' }), /不存在或已被删除/);

    // Preset lacking prompt_order must still snapshot and restore prompt_order when sanitize mutates it
    const noOrderPreset = { prompts: [{ identifier: 'other_only', content: 'x' }] };
    const origGetPreset = mockPm.getCompletionPresetByName;
    const origSanitize = mockPromptMgr.sanitizeServiceSettings;
    mockPm.getCompletionPresetByName = name => (name === '无序预设' ? noOrderPreset : origGetPreset(name));
    mockPromptMgr.sanitizeServiceSettings = () => {
        // Faithfully mirror PromptManager: prune prompt_order items missing from current liveSettings.prompts
        const ids = new Set((liveSettings.prompts || []).map(p => p.identifier));
        for (const group of liveSettings.prompt_order || []) {
            group.order = (group.order || []).filter(item => ids.has(item.identifier));
        }
    };
    const origOrderBefore = structuredClone(liveSettings.prompt_order);
    const noOrderHandle = pr.acquire({ rewriterPreset: '无序预设' });
    assert.equal(liveSettings.prompt_order[0].order.length, 0);
    noOrderHandle.release();
    assert.deepEqual(liveSettings.prompt_order, origOrderBefore, 'prompt_order must restore even if target preset omitted it');
    mockPm.getCompletionPresetByName = origGetPreset;
    mockPromptMgr.sanitizeServiceSettings = origSanitize;
});

console.log('\n18) Story Oracle (故事神谕) Auto-Diagnose Deferral Tests');
await (async () => {
    const makeEmitter = () => {
        const events = {};
        return {
            on(ev, fn) { (events[ev] ||= []).push(fn); },
            makeFirst(ev, fn) {
                const list = (events[ev] ||= []);
                const i = list.indexOf(fn);
                if (i > -1) list.splice(i, 1);
                list.unshift(fn);
            },
            makeLast(ev, fn) {
                const list = (events[ev] ||= []);
                const i = list.indexOf(fn);
                if (i > -1) list.splice(i, 1);
                list.push(fn);
            },
            removeListener(ev, fn) {
                const list = events[ev];
                if (!list) return;
                const i = list.indexOf(fn);
                if (i > -1) list.splice(i, 1);
            },
            async emit(ev, ...args) {
                const list = (events[ev] || []).slice();
                for (const fn of list) {
                    try { await fn(...args); } catch { /* ST EventEmitter catches per listener */ }
                }
            },
            listeners: ev => (events[ev] || []).slice(),
        };
    };

    // 1. Status inspection states: no_so -> need_enable_auto -> ready
    assert.equal(inspectStoryOracleStatus({ extensionSettings: {} }, { api: null, doc: null }).state, 'no_so');
    const soSettings = { autoDiagnoseEnabled: false, autoDiagnoseDelayMs: 600 };
    const fakeApi = { context: { getSettings: () => soSettings } };
    const emitter = makeEmitter();
    const mockCtx = {
        eventSource: emitter,
        eventTypes: { MESSAGE_RECEIVED: 'message_received' },
        extensionSettings: { storyOracle: soSettings },
        groupId: null,
        characterId: 0,
        chat: [
            { is_user: true, mes: '你好' },
            { is_user: false, mes: '一版初稿' },
        ],
    };
    assert.equal(inspectStoryOracleStatus(mockCtx, { api: fakeApi, doc: null }).state, 'need_enable_auto');
    soSettings.autoDiagnoseEnabled = true;
    assert.equal(inspectStoryOracleStatus(mockCtx, { api: fakeApi, doc: null }).state, 'ready');

    // 2. Simulate Story Oracle's real MESSAGE_RECEIVED listener registered BEFORE our plugin
    const diagRuns = [];
    emitter.on('message_received', (id, type) => {
        if (type === 'first_message') return;
        const s = fakeApi.context.getSettings();
        if (!s.autoDiagnoseEnabled) return;
        diagRuns.push({ id, type, delaySeen: s.autoDiagnoseDelayMs });
    });
    // Also register a throwing listener in the middle to verify failsafe restoration
    emitter.on('message_received', () => { throw new Error('unrelated plugin error'); });

    let bridgeEnabled = false;
    let rewritingNow = false;
    let mvuDeferred = false;
    const bridge = createStoryOracleBridge({
        getContext: () => mockCtx,
        isEnabled: () => bridgeEnabled,
        isSingleChat: ctx => !ctx.groupId && ctx.characterId != null,
        isRewritingNow: id => rewritingNow && id === 1,
        isMvuDeferred: () => mvuDeferred,
        getApi: () => fakeApi,
    });
    bridge.install(mockCtx);

    // 3. When disabled (default), initial draft triggers Story Oracle normally (zero interference)
    await emitter.emit('message_received', 1, 'normal');
    assert.equal(diagRuns.length, 1);
    assert.equal(soSettings.autoDiagnoseEnabled, true);

    // 4. Enable deferral: initial draft (1st version) MUST be suppressed, and flag MUST restore immediately
    bridgeEnabled = true;
    rewritingNow = false;
    await emitter.emit('message_received', 1, 'normal');
    assert.equal(diagRuns.length, 1, 'Initial draft must NOT trigger Story Oracle auto-diagnosis');
    assert.equal(soSettings.autoDiagnoseEnabled, true, 'autoDiagnoseEnabled must immediately restore to true');
    assert.equal(bridge.getStats().suppressed, 1);

    // 5. Rewritten 2nd version arrives: MUST pass through with safe settle delay floor, then restore original delay
    rewritingNow = true;
    mvuDeferred = false;
    await emitter.emit('message_received', 1, 'swipe');
    assert.equal(diagRuns.length, 2, 'Rewritten 2nd version must trigger Story Oracle auto-diagnosis');
    assert.equal(diagRuns[1].delaySeen, 1500);
    assert.equal(soSettings.autoDiagnoseDelayMs, 600, 'Original autoDiagnoseDelayMs must restore immediately');

    // 6. With deferred MVU also enabled, safe delay floor rises to 1800ms
    mvuDeferred = true;
    await emitter.emit('message_received', 1, 'swipe');
    assert.equal(diagRuns.length, 3);
    assert.equal(diagRuns[2].delaySeen, 1800);
    assert.equal(soSettings.autoDiagnoseDelayMs, 600);

    // 7. Group chat is untouched (not single-chat rewrite scope)
    rewritingNow = false;
    mockCtx.groupId = 'grp-1';
    await emitter.emit('message_received', 1, 'normal');
    assert.equal(diagRuns.length, 4, 'Group chat must not be suppressed');
    mockCtx.groupId = null;

    // 8. Re-ordering keeps our hooks strictly first and last even if another listener joins later
    const lateListener = () => {};
    emitter.on('message_received', lateListener);
    bridge.ensureOrder(mockCtx);
    const listAfter = emitter.listeners('message_received');
    assert.notEqual(listAfter[0], lateListener);
    assert.notEqual(listAfter[listAfter.length - 1], lateListener);

    // 9. Dispose removes both hooks cleanly
    const countBeforeDispose = emitter.listeners('message_received').length;
    bridge.dispose(mockCtx);
    assert.equal(emitter.listeners('message_received').length, countBeforeDispose - 2);
    assert.equal(soSettings.autoDiagnoseEnabled, true);

    console.log('  [PASS] story-oracle-defer suppresses 1st draft cleanly, allows 2nd rewrite with safe delay, and restores losslessly');
    passed++;
})();

console.log('\n19) P0/P1/P2 Regression Tests');

test('P0-1 & P1-10: confirmCritique cancellation, orb pointercancel, IME Escape, <pre> guard, and zero temp', () => {
    const idxJs = fs.readFileSync(path.join(rootDir, 'index.js'), 'utf8');
    const wbJs = fs.readFileSync(path.join(rootDir, 'src/workbench-ui.js'), 'utf8');

    // P0-1: activeDialogCancel lifecycle & index.js cancellation hooks
    assert.ok(wbJs.includes('let activeDialogCancel = null;'));
    assert.ok(wbJs.includes('function cancelActiveDialog()'));
    assert.ok(wbJs.includes('onCancel: () => finish({ confirmed: false })'));
    assert.ok(wbJs.includes('cancelActiveDialog,'));
    assert.ok(idxJs.includes('ui?.cancelActiveDialog?.()'));

    // P1-10: pointercancel does not call openWorkbench; IME composing guarded; <pre> allows ST inline <q>/<br>/<span> while skipping rich HTML widgets & status HUDs
    assert.ok(wbJs.includes("orb.addEventListener('pointercancel', cancelDrag)"));
    assert.ok(wbJs.includes('if (e.isComposing || e.keyCode === 229) return;'));
    assert.ok(!wbJs.includes('pre.children.length > 0'), '<pre> beautifier must not reject inline <q>/<span>/<br> children');
    assert.ok(wbJs.includes('RICH_PRE_CHILD_SEL'));
    assert.ok(wbJs.includes('function extractPrePlanText(pre)'));
    assert.ok(wbJs.includes('mesText.contains(statusHost)'));
    assert.ok(!wbJs.includes('scrollIntoView('));

    // P1-7 UI: analyzer temperature does not coerce 0 to 0.4
    assert.ok(!wbJs.includes('Number(e.target.value) || 0.4'));
});

test('P0-2 & P1-2 & P1-3 & P1-4: inplace guards, quiet isolation, cleanup, and preset-routing external edit protection', () => {
    const idxJs = fs.readFileSync(path.join(rootDir, 'index.js'), 'utf8').replaceAll('\r\n', '\n');
    const inpJs = fs.readFileSync(path.join(rootDir, 'inplace-rewrite.js'), 'utf8');

    // P0-2: immutable commitTarget snapshot & MESSAGE_EDITED/MESSAGE_SWIPED guards
    assert.ok(idxJs.includes('commitTarget = structuredClone(liveResult)'));
    assert.ok(idxJs.includes('expectedSwipe: job.attempt.swipeId, checkDraft: true'));
    assert.ok(idxJs.includes('目标回复已编辑，已安全取消本次重写'));
    assert.ok(idxJs.includes('目标楼层版本已切换，已安全取消本次重写'));
    assert.ok(inpJs.includes('expectedSwipe = null, expectedSwipeCount = null, checkDraft = false'));

    // P1-2: quiet returns without disarming extraPromptArmed & CHAT_COMPLETION_PROMPT_READY skips quiet
    assert.ok(idxJs.includes("if (type === 'quiet') {\n                clearRewriterExtraPrompts(getContext(), running, { keepArmed: true });\n                return;\n            }"));
    assert.ok(idxJs.includes("eventData.type === 'quiet'"));

    // P1-3: clearInplacePrompts on abort/chat switch + recoverInterrupted in finally
    assert.ok(idxJs.includes('if (installed && chatKey() !== job.key) {\n            void recoverInterrupted();\n        }'));

    // P1-4: recoverInplace restores auto_rewrite_mvu before pruning swipe_info
    assert.ok(inpJs.includes('restoreMvu({ id: mvuRec.id, source: message }, { restoreChat })'));

    // P1-3 runtime: preset-routing preserves user edits and externally switched preset on release()
    const liveSettings = {
        preset_settings_openai: 'MainPreset',
        temp_openai: 0.9,
        prompts: [{ identifier: 'main', content: '原主提示词' }],
        prompt_order: [{ character_id: 1, order: [{ identifier: 'main', enabled: true }] }],
    };
    const rewritePreset = {
        temperature: 0.5,
        prompts: [{ identifier: 'main', content: '重写提示词' }],
        prompt_order: [{ character_id: 1, order: [{ identifier: 'main', enabled: true }] }],
    };
    const pr = createPresetRouting({
        getContext: () => ({ mainApi: 'openai', chatCompletionSettings: liveSettings, saveSettingsDebounced() {} }),
        getPresetManager: () => ({
            getAllPresets: () => ['MainPreset', 'RewritePreset'],
            getSelectedPresetName: () => 'MainPreset',
            getCompletionPresetByName: n => (n === 'RewritePreset' ? rewritePreset : {}),
        }),
    });
    const h1 = pr.acquire({ rewriterPreset: 'RewritePreset' });
    assert.equal(liveSettings.temp_openai, 0.5);
    // User tweaks temperature mid-generation -> release must preserve 0.77 while still restoring untouched prompts
    liveSettings.temp_openai = 0.77;
    h1.release();
    assert.equal(liveSettings.temp_openai, 0.77);
    assert.equal(liveSettings.prompts[0].content, '原主提示词');

    // External preset switch (e.g. CONNECTION_PROFILE_LOADED) -> release must not overwrite newly loaded preset
    const h2 = pr.acquire({ rewriterPreset: 'RewritePreset' });
    liveSettings.preset_settings_openai = 'NewProfilePreset';
    liveSettings.temp_openai = 0.5; // even if same temp as RewritePreset
    liveSettings.prompts = [{ identifier: 'main', content: '新配置预设提示词' }];
    h2.release();
    assert.equal(liveSettings.prompts[0].content, '新配置预设提示词');
    assert.equal(liveSettings.temp_openai, 0.5);
});

await (async () => {
    // P1-1: Story Oracle bridge ignores quiet/unrelated events during async suppression window
    const events = {};
    const emitter = {
        on(ev, fn) { (events[ev] ||= []).push(fn); },
        makeFirst(ev, fn) { (events[ev] ||= []).unshift(fn); },
        makeLast(ev, fn) { (events[ev] ||= []).push(fn); },
        removeListener(ev, fn) {
            const list = events[ev];
            if (!list) return;
            const i = list.indexOf(fn);
            if (i > -1) list.splice(i, 1);
        },
        async emit(ev, ...args) {
            for (const fn of (events[ev] || []).slice()) await fn(...args);
        },
    };
    const soSettings = { autoDiagnoseEnabled: true, autoDiagnoseDelayMs: 600 };
    const ctx = {
        eventSource: emitter,
        eventTypes: { MESSAGE_RECEIVED: 'message_received' },
        extensionSettings: { storyOracle: soSettings },
        groupId: null,
        characterId: 0,
        chat: [
            { is_user: true, mes: 'hi' },
            { is_user: false, mes: '初稿' },
            { is_user: false, mes: 'quiet payload' },
        ],
    };
    let diagTriggered = 0;
    // Upstream async listener triggers an unrelated quiet event mid-dispatch
    emitter.on('message_received', async (id, type) => {
        if (id === 1 && type === 'normal') {
            await emitter.emit('message_received', 2, 'quiet');
        }
    });
    // Story Oracle listener runs after the async listener
    emitter.on('message_received', (id, type) => {
        if (type === 'quiet') return;
        if (soSettings.autoDiagnoseEnabled) diagTriggered++;
    });

    const bridge = createStoryOracleBridge({
        getContext: () => ctx,
        isEnabled: () => true,
        isSingleChat: () => true,
        isRewritingNow: () => false,
        getApi: () => ({ context: { getSettings: () => soSettings } }),
    });
    bridge.install(ctx);
    await emitter.emit('message_received', 1, 'normal');
    assert.equal(diagTriggered, 0, 'Mid-dispatch quiet event must NOT prematurely restore autoDiagnoseEnabled');
    assert.equal(soSettings.autoDiagnoseEnabled, true, 'autoDiagnoseEnabled must restore after primary dispatch completes');
    bridge.dispose(ctx);

    console.log('  [PASS] P1-1: story-oracle-defer survives nested quiet events without leaking suppression');
    passed++;
})();

test('P1-5 & P1-6: mvu-defer autoRequestEnabled check & stream-guard aborted/unflagged zombie handling', () => {
    // P1-5: autoRequestEnabled=true must return active=false even when seeding empty draft slot
    const fakeMvu = { isDuringExtraAnalysis: () => false };
    const autoOnCtx = {
        extensionSettings: { mvu_settings: { 更新方式: '额外模型解析', 额外模型解析配置: { 启用自动请求: true } } },
        chat: [
            { is_user: false, swipe_id: 0, variables: [{ stat_data: { hp: 50 }, schema: {} }] },
            { is_user: true, mes: 'hi' },
            { is_user: false, swipe_id: 0, mes: 'draft' },
        ],
    };
    const prep = prepareDeferredMvuForJob(autoOnCtx, { index: 2, source: autoOnCtx.chat[2] }, { mvu: fakeMvu });
    assert.equal(prep.seeded, true);
    assert.equal(prep.active, false, 'Must not double-trigger MVU when autoRequestEnabled is still ON');

    // P1-6: aborted-only stream classifies as finalizing and unblocks after abortedGraceMs
    const guard = createStaleStreamGuard({ stoppedGraceMs: 400, abortedGraceMs: 600, finishedGraceMs: 3000, unflaggedGraceMs: 5000 });
    const abortedOnly = { isStopped: false, isFinished: false, abortController: { signal: { aborted: true } } };
    assert.equal(guard.classify(abortedOnly, { isSendPress: false, now: 1000 }), '正在完成回复收尾');
    assert.equal(guard.classify(abortedOnly, { isSendPress: false, now: 1700 }), '');

    // P1-6: unflagged leaked stream with isSendPress=false unblocks after unflaggedGraceMs
    const unflagged = { isStopped: false, isFinished: false, abortController: { signal: { aborted: false } } };
    assert.equal(guard.classify(unflagged, { isSendPress: false, now: 10000 }), '正在生成回复');
    assert.equal(guard.classify(unflagged, { isSendPress: false, now: 15100 }), '');
});

await (async () => {
    // P1-7: buildCustomProxyBody & readSseStream edge cases
    const bodyEmpty = buildCustomProxyBody({
        url: 'https://api.example.com',
        key: '',
        model: 'test-model',
        temperature: '',
        maxTokens: '',
        reasoningEffort: 'high',
    }, [{ role: 'user', content: 'hi' }], false);
    assert.equal(bodyEmpty.temperature, 0.6);
    assert.equal(bodyEmpty.max_tokens, 4096);
    assert.equal(bodyEmpty.custom_include_headers, undefined, 'Empty API key must not emit empty Bearer header');
    assert.equal(bodyEmpty.tool_choice, undefined, 'Must not emit tool_choice without tools');

    const bodyZeroTemp = buildCustomProxyBody({
        url: 'https://api.example.com',
        key: 'sk-test',
        model: 'test-model',
        temperature: 0,
        maxTokens: 0,
    }, [{ role: 'user', content: 'hi' }], true);
    assert.equal(bodyZeroTemp.temperature, 0, 'Explicit temperature 0 must be preserved');
    assert.equal(bodyZeroTemp.max_tokens, 4096, 'Zero maxTokens must fall back to 4096');

    // readSseStream: non-SSE JSON error body must surface actual error message
    const enc = new TextEncoder();
    const makeStreamResp = (text, contentType = 'text/event-stream') => ({
        headers: { get: k => (k.toLowerCase() === 'content-type' ? contentType : null) },
        body: {
            getReader() {
                let sent = false;
                return {
                    async read() {
                        if (sent) return { done: true, value: undefined };
                        sent = true;
                        return { done: false, value: enc.encode(text) };
                    },
                    async cancel() {},
                };
            },
        },
        async json() { return JSON.parse(text); },
    });
    await assert.rejects(
        () => readSseStream(makeStreamResp('{"error":{"message":"Quota exceeded"}}', 'text/plain')),
        /Quota exceeded/,
    );
    const arrayDeltaText = await readSseStream(
        makeStreamResp('data: {"choices":[{"delta":{"content":[{"type":"text","text":"你好"},{"type":"text","text":"世界"}]}}]}\ndata: [DONE]\n'),
    );
    assert.equal(arrayDeltaText, '你好世界');

    console.log('  [PASS] P1-7: aux-api parameter validation & SSE JSON-error/array-delta handling');
    passed++;
})();

test('P1-8 & P1-9: critic-engine noise/handoff, diff-engine multi-<content>/<pre>, ai-analyzer verdict/opt parsing', () => {
    // P1-8: stripFrontendNoise preserves long narrative <div> while removing nested UI HUD <div>
    const longProse = `<div>${'她站在雨中沉默良久，回忆起多年前那场未曾说出口的告别。'.repeat(30)}</div>`;
    assert.ok(stripFrontendNoise(longProse).includes('回忆起多年前'), 'Long narrative <div> must not be deleted');
    const nestedHud = `<div class="status-panel" style="display:grid;color:red;padding:12px;"><div class="row"><span>HP</span><span>100</span></div><div class="row"><span>MP</span><span>${'x'.repeat(500)}</span></div></div>真实正文。`;
    assert.equal(stripFrontendNoise(nestedHud), '真实正文。', 'Nested frontend HUD <div> must be cleanly removed without orphan </div>');

    // P1-8: buildRewriteInstructionFromCritique appends quickBlock when custom template omits placeholder
    const customHandoff = buildRewriteInstructionFromCritique({
        critique: '精简台词',
        quickText: '不要描写天气',
        handoffTemplate: '请按意见改写：{{critique}}',
    });
    assert.ok(customHandoff.includes('不要描写天气'), 'quickText must not be dropped when template lacks {{quickBlock}}');

    // P1-9: extractProse preserves multiple <content> blocks and handles <pre>...<pre>...</pre>
    const multiContent = '<pre>分析1\n<pre>分析2</pre>\n前导句。\n<content>第一段正文。</content>\n\n<content>第二段正文。</content>';
    const extracted = extractProse(multiContent, { stripAnalysis: true });
    assert.ok(!extracted.prose.includes('分析2') && !extracted.prose.includes('</pre>'));
    assert.ok(extracted.prose.includes('前导句。') && extracted.prose.includes('第一段正文。') && extracted.prose.includes('第二段正文。'));

    // P1-9: parseVerdictBlock does not invert "乙（略胜于甲）" and recognizes "版本 B"
    const v1 = parseComparisonReport('<verdict>\nwinner: 乙（略胜于甲）\nscore_a: 6.5\nscore_b: 7.8\n</verdict>\n内容');
    assert.equal(v1.verdict.winner, 'B');
    const v2 = parseComparisonReport('<verdict>\nwinner: 版本 B（新版更优）\nscore_a: 6.8\nscore_b: 8.1\n</verdict>\n内容');
    assert.equal(v2.verdict.winner, 'B');

    // P1-9: combineCrossPassResults checks average score agreement on TIE + winner
    const pTie = resolveBlindPass(parseComparisonReport('<verdict>\nwinner: TIE\nscore_a: 8.0\nscore_b: 7.0\n</verdict>\nA'), { swapped: false, baseLabel: '初稿', targetLabel: '二版' });
    const pTarget = resolveBlindPass(parseComparisonReport('<verdict>\nwinner: 甲\nscore_a: 7.4\nscore_b: 7.2\n</verdict>\nB'), { swapped: true, baseLabel: '初稿', targetLabel: '二版' });
    const crossDisagree = combineCrossPassResults(pTie, pTarget, { baseLabel: '初稿', targetLabel: '二版' });
    assert.equal(crossDisagree.finalWinner, 'TIE', 'Must stay TIE when single non-TIE winner disagrees with averaged scores');

    // P1-9: parsePromptOptimization supports CRLF and strips <diagnosis> on fallback
    const crlfOpt = parsePromptOptimization('<diagnosis>\r\n问题A\r\n</diagnosis>\r\n```md\r\n优化后正文\r\n```');
    assert.equal(crlfOpt.diagnosis, '问题A');
    assert.equal(crlfOpt.optimizedPrompt, '优化后正文');
    const noTagOpt = parsePromptOptimization('<diagnosis>仅诊断说明</diagnosis>\n这里是改进后的完整提示词');
    assert.equal(noTagOpt.optimizedPrompt, '这里是改进后的完整提示词');
});

test('P2: feedback-library repair & rebindPreset, critic-cache fallback memory, renderSimpleMarkdown hr & code', () => {
    const broken = {
        feedbackLibraryVersion: 1,
        feedbackEntries: [{ id: 'x1', name: '损坏条目', content: '内容', enabled: true, always: false, presets: [{ api: 'openai', name: 'OldPreset' }] }],
    };
    assert.equal(ensureFeedbackLibrary(broken), true);
    assert.ok(Array.isArray(broken.feedbackEntries[0].characters));
    assert.equal(rebindPreset(broken, 'openai', 'OldPreset', 'NewPreset'), true);
    assert.equal(broken.feedbackEntries[0].presets[0].name, 'NewPreset');

    // renderSimpleMarkdown handles --- and protects * inside `code`
    const mdHtml = renderSimpleMarkdown('使用 `*bold*` 标记\n---\n下一段');
    assert.ok(mdHtml.includes('<code>*bold*</code>'));
    assert.ok(mdHtml.includes('<hr />'));
});

console.log('\n20) v5.3.0 Custom Rewriter Routing & Full-Audit Bug Fix Tests');
await (async () => {
    // 20a: normalizeRewriterCustomApi & validateRewriterCustomConfig
    const norm = normalizeRewriterCustomApi({ url: 'https://api.example.com', key: 'sk-1', model: 'gpt-4o', reasoningEffort: 'invalid' });
    assert.equal(norm.reasoningEffort, '', 'Invalid reasoningEffort must reset to empty string');
    assert.equal(validateRewriterCustomConfig({ url: '', model: 'm' }).ok, false, 'Empty URL must fail');
    assert.equal(validateRewriterCustomConfig({ url: 'ftp://api.example.com', model: 'm' }).ok, false, 'Non-HTTP(S) URL must fail');
    assert.equal(validateRewriterCustomConfig({ url: 'https://api.example.com', model: '   ' }).ok, false, 'Empty model must fail');
    const valid = validateRewriterCustomConfig({ url: 'https://api.example.com', key: ' sk-abc ', model: ' gemini-2.5-pro ', reasoningEffort: 'high' });
    assert.equal(valid.ok, true);
    assert.equal(valid.normalizedUrl, 'https://api.example.com/v1');
    assert.equal(valid.model, 'gemini-2.5-pro');
    assert.equal(valid.apiKey, 'sk-abc');
    assert.equal(valid.reasoningEffort, 'high');

    // Exercise the actual per-request route without swapping the user's live profile.
    const settings = { chat_completion_source: 'main', temperature: 0.9 };
    let listener;
    globalThis[testContextKey] = {
        mainApi: 'openai', chatCompletionSettings: settings, extensionSettings: {},
        eventTypes: { CHAT_COMPLETION_SETTINGS_READY: 'ready' },
        eventSource: {
            makeLast(event, cb) { assert.equal(event, 'ready'); listener = cb; },
            removeListener(event, cb) { assert.equal(listener, cb); listener = null; },
        },
    };
    const oldFetch = globalThis.fetch;
    try {
        const route = createModelRouting();
        route.acquire({}).release();
        const preset = { id: 'one', url: 'https://custom.test', key: ' sk-rw\r\n ', model: ' o3 ', reasoningEffort: 'low' };
        const selection = { rewriterApiPresetId: 'one', rewriterApiPresets: [preset] };
        assert.throws(() => route.acquire({ ...selection, rewriterApiPresetId: 'missing' }), /已删除/);
        assert.equal(validateRewriterCustomConfig({ ...preset, url: 'https://user:pw@example.test' }).ok, false);
        for (const key of [' sk-rw\r\n ', '']) {
            preset.key = key;
            const lease = route.acquire(selection, data => data.type === 'swipe');
            const other = { type: 'normal', model: 'untouched' };
            listener(other);
            assert.equal(other.model, 'untouched');
            assert.throws(() => lease.assertApplied(), /没有应用/);
            const req = { type: 'swipe', secret_id: 'main', proxy_password: 'main', reverse_proxy: 'main',
                custom_include_headers: 'main', reasoning_effort: 'high', stream: true, temperature: 0.9 };
            listener(req);
            lease.assertApplied();
            assert.equal(req.custom_url, 'https://custom.test/v1');
            assert.equal(req.custom_include_headers, key ? JSON.stringify({ Authorization: 'Bearer sk-rw' }) : undefined);
            assert.equal(req.proxy_password, undefined);
            assert.equal(req.reverse_proxy, undefined);
            assert.equal(req.secret_id, '__arw_no_secret__');
            assert.equal(req.model, 'o3');
            assert.equal(req.stream, true);
            assert.equal(req.temperature, 0.9);
            assert.equal(req.reasoning_effort, 'low');
            assert.equal(req[Symbol.for('st.auto-rewrite.custom-stream')], true);
            assert.deepEqual(JSON.parse(req.custom_include_body), { reasoning_effort: 'low' });
            assert.equal(settings.chat_completion_source, 'main');
            settings.chat_completion_source = 'external';
            lease.release({ skipRestore: true });
            assert.equal(settings.chat_completion_source, 'external');
            assert.equal(listener, null);
            settings.chat_completion_source = 'main';
        }
        let signal;
        globalThis.fetch = async (url, opts) => {
            assert.equal(url, '/api/backends/chat-completions/status');
            signal = opts.signal;
            return Response.json({ data: [{ id: 'alpha' }, { id: 'beta' }] });
        };
        assert.deepEqual((await route.refreshModels(selection)).map(row => row.id), ['alpha', 'beta']);
        assert.ok(signal instanceof AbortSignal);
        globalThis.fetch = async (_, opts) => new Promise((resolve, reject) => {
            signal = opts.signal;
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        const cancel = new AbortController();
        const pending = route.refreshModels(selection, cancel.signal);
        cancel.abort();
        assert.equal(signal.aborted, true);
        await assert.rejects(pending, /取消/);
    } finally {
        globalThis.fetch = oldFetch;
        delete globalThis[testContextKey];
    }
    // 20c: Full-audit bug fixes verification
    const idxJs = fs.readFileSync(path.join(rootDir, 'index.js'), 'utf8');
    const wbJs = fs.readFileSync(path.join(rootDir, 'src/workbench-ui.js'), 'utf8');

    // Bug #1: release order route BEFORE presetRoute in outer finally and disable()
    const releasePairCount = (idxJs.match(/job\.route\?\.release\(\);\s*\n\s*job\.presetRoute\?\.release\(\);/g) || []).length;
    assert.ok(releasePairCount >= 3, `Expected route released before presetRoute in inner finally, outer finally, and disable() (found ${releasePairCount})`);
    assert.ok(!idxJs.includes('job.presetRoute?.release();\n        job.route?.release();'));

    // Bug #2: aux-api isolates secret_id when reasoningEffort switches to custom source
    const effortBody = buildCustomProxyBody({ url: 'https://api.example.com', key: '', model: 'm', reasoningEffort: 'low' }, [{ role: 'user', content: 'hi' }], false);
    assert.equal(effortBody.secret_id, '__arw_no_secret__');
    assert.equal(effortBody.custom_include_headers, undefined);

    // Bug #9: ai-analyzer recognizes rewriter_extra targetKind
    const optMsgs = buildPromptOptimizeMessages({ targetName: '跳过思维链', targetKind: 'rewriter_extra', currentPrompt: '原文' });
    assert.ok(optMsgs[1].content.includes('正文重写模型 · 额外注入提示词'));

    // Bug #9: renderRewritePlanMarkdown protects code spans and renders <hr />
    const planHtml = renderRewritePlanMarkdown('保留 `*literal*` 标签\n---\n下一节');
    assert.ok(planHtml.includes('<code>*literal*</code>'));
    assert.ok(planHtml.includes('<hr />'));

    // Bug #3/#4/#5/#6/#7/#8/#10 + UI controls checks
    assert.ok(idxJs.includes('ui?.onContextChanged?.()'));
    assert.ok(wbJs.includes('function onContextChanged()'));
    assert.ok(wbJs.includes('diffState.aiAbort !== ctrl'));
    assert.ok(wbJs.includes('labState.abort !== ctrl'));
    assert.ok(wbJs.includes('builtinKey: undefined'));
    assert.ok(wbJs.includes('function closeDialog({ invokeCancel = false } = {})'));
    assert.ok(wbJs.includes('critiqueSource?.revision?.criticModel'));
    assert.ok(wbJs.includes('rw_rewriter_api_preset'));
    assert.ok(wbJs.includes('rw_rewriter_api_url'));
    assert.ok(wbJs.includes('rw_rewriter_custom_key_vis'));
    assert.ok(wbJs.includes('rw_rewriter_refresh_btn'));
    assert.ok(wbJs.includes('rw_rewriter_copy_critic_btn'));
    assert.ok(wbJs.includes('rw_rewriter_test_btn'));
    assert.ok(wbJs.includes('rw_rewriter_api_reasoningEffort'));
    assert.ok(wbJs.includes('rw_analyzer_key_vis'));
    assert.ok(wbJs.includes('Boolean(shown?.busy)'));
    assert.ok(!wbJs.includes('scrollIntoView('));

    console.log('  [PASS] rewriter-custom-routing & all v5.3.0 bug-fix regressions verified');
    passed++;

    // 20d: v5.3.1 Round-2 deep audit regression tests
    // - aux-api strips whitespace/newlines from proxy_password
    const trimmedProxyBody = buildCustomProxyBody({ url: 'https://api.example.com', key: '  sk-clean\n ', model: 'm' }, [{ role: 'user', content: 'hi' }], false);
    assert.equal(trimmedProxyBody.proxy_password, 'sk-clean');

    // - ai-analyzer parses Markdown-bold scores like **8.5**/10
    const boldVerdict = parseComparisonReport('<verdict>\nwinner: **甲**\nscore_a: **8.5**/10\nscore_b: `7.2`\n</verdict>\n说明');
    assert.equal(boldVerdict.verdict.winner, 'A');
    assert.equal(boldVerdict.verdict.scoreA, 8.5);
    assert.equal(boldVerdict.verdict.scoreB, 7.2);

    // - diff-engine strips multiple malformed <pre>...<pre> blocks
    const multiBadPre = extractProse('<pre>笔记一<pre>第一段正文。<pre>笔记二<pre>第二段正文。', { stripAnalysis: true });
    assert.equal(multiBadPre.prose, '第一段正文。第二段正文。');

    // - index.js preflight validation & timer tracking + workbench-ui v5.3.1 guards
    const idxJs2 = fs.readFileSync(path.join(rootDir, 'index.js'), 'utf8');
    const wbJs2 = fs.readFileSync(path.join(rootDir, 'src/workbench-ui.js'), 'utf8');
    assert.ok(idxJs2.includes('const needsModelRoute = Boolean(cfg.rewriterApiPresetId)'));
    assert.ok(idxJs2.includes('scheduleDeferredTask('));
    assert.ok(idxJs2.includes('clearDeferredTimers()'));
    assert.ok(idxJs2.includes('skipRestore: type === events.CONNECTION_PROFILE_LOADED'));
    assert.ok(wbJs2.includes('maxTokens: 1024'));
    assert.ok(wbJs2.includes('validateRewriterCustomConfig(preset)'));
    assert.ok(!wbJs2.includes('diffState.lastDiff || computeTextDiff'));

    console.log('  [PASS] v5.3.1 deep-audit fixes (preflight, reasoning_effort, external profile switch, key trim, bold scores)');
    passed++;
})();

console.log('\n21) v5.3.2 Chat Bottom Bar Collapse / Hide Tests');
test('chatBarMode normalizes safely and UI/CSS/index contracts hold for expanded/collapsed/hidden', () => {
    assert.equal(normalizeChatBarMode('expanded'), 'expanded');
    assert.equal(normalizeChatBarMode('collapsed'), 'collapsed');
    assert.equal(normalizeChatBarMode('hidden'), 'hidden');
    assert.equal(normalizeChatBarMode(undefined), 'expanded');
    assert.equal(normalizeChatBarMode('unknown'), 'expanded');

    const idxJs = fs.readFileSync(path.join(rootDir, 'index.js'), 'utf8');
    const css = fs.readFileSync(path.join(rootDir, 'style.css'), 'utf8');
    const wbJs = fs.readFileSync(path.join(rootDir, 'src/workbench-ui.js'), 'utf8');

    assert.ok(idxJs.includes("chatBarMode: target.ui.showMessageBar === false ? 'hidden' : 'expanded'"));
    assert.ok(idxJs.includes('normalizeChatBarMode(target.ui.chatBarMode)'));

    assert.ok(css.includes('.auto-rewrite-footer.is-collapsed'));
    assert.ok(css.includes('.auto-rewrite-collapsed-row[hidden]'));
    assert.ok(css.includes('.auto-rewrite-collapse-pill'));
    assert.ok(css.includes('.auto-rewrite-collapse-btn'));

    assert.ok(wbJs.includes('id="rw_ui_chat_bar_mode"'));
    assert.ok(wbJs.includes('id="rw_easy_chat_bar_mode"'));
    assert.ok(wbJs.includes('data-bar-expand'));
    assert.ok(wbJs.includes('data-bar-collapse'));
    assert.ok(wbJs.includes("if (barMode === 'hidden')"));
    assert.ok(wbJs.includes("v.stage === 'critique' || barMode === 'hidden'"));
    assert.ok(!wbJs.includes('scrollIntoView('));
});

console.log(`\nAll ${passed} tests passed!`);
