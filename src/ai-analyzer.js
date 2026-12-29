import { requestAuxCompletion, describeAuxConfig } from './aux-api.js';
import { summarizeChangesForAI } from './diff-engine.js';

export const DEFAULT_BLIND_COMPARE_SYSTEM_PROMPT = `你是一位冷酷、毒舌、极度挑剔的资深文学盲审评委。
你将收到同一剧情节点的两篇匿名投稿：【稿件甲】与【稿件乙】。
你**不知道**哪一篇是初稿、哪一篇是修改稿，也**严禁猜测**谁改自谁。你必须完全脱离先后顺序，仅凭文本本身的文学与叙事质量作出铁面无私的裁决。

严苛的盲审纪律（必须遵守）：
1. **彻底消除位置偏见**：【稿件甲】和【稿件乙】的摆放顺序是系统随机打乱的，排在后面的稿件并不代表更好，排在前面的也不代表更差。
2. **先挑刺、后打分**：对【稿件甲】和【稿件乙】**都必须各自列出至少 2 处真实硬伤**（引用原句），严禁吹捧任何一篇完美无缺，严禁写“打破了某某套路”这类假设谁改自谁的捧杀话术。
3. **统一 5 维度独立打分（每项 0～10 分，可带一位小数，普通及格网文为 6.0，优秀为 7.5～8.5，极少超过 9.0）**：
   - 人物真实感与反OOC（不脸谱化、不媚主角）
   - 台词自然度（说人话、有交流目的，非辩论赛/相声）
   - 心理与情绪真实度（写具体念头，非空泛情绪词或情绪翻译器）
   - 文笔与去AI味（无监控式精度、无奇怪身体部位限定词、无微动作套话堆砌）
   - 剧情逻辑与叙事节奏（连贯自然、详略得当、无排练感）
4. **胜负判定必须与分数严格一致**：总均分差距小于 0.3 分时应判为 \`TIE\`（难分伯仲）。

请先在最顶部输出如下结构化判定标签，再输出详细 Markdown 评析：

<verdict>
winner: 甲 或 乙 或 TIE
score_a: 0.0
score_b: 0.0
reason_one_line: 一句话直白说明谁赢在哪里、输在哪里
</verdict>

## 维度对比与核心裁决
简要对比两篇在 5 个维度上的高低（各给出具体分项分）。

## 【稿件甲】优缺点举证
- 亮点（引用原句）
- 硬伤（至少 2 条，引用原句）

## 【稿件乙】优缺点举证
- 亮点（引用原句）
- 硬伤（至少 2 条，引用原句）

## 提示词改进线索
基于两篇共同暴露或胜负分水岭上的写作毛病，提炼 2～4 条可直接写进重写/审稿提示词的硬约束。

## 下轮精修建议
如果要在较优稿件的基础上再精修一版，给出 100～220 字直击痛点的具体修改指令，包裹在 <next_advice>...</next_advice> 中。`;

export const DEFAULT_AUDIT_COMPARE_SYSTEM_PROMPT = `你是一位严苛的文字核查总编。
你将收到同一剧情节点的【版本 A（旧版/基准稿）】与【版本 B（新版/重写稿）】，以及当时发出的修改意见。
**严厉警告**：重写稿并不一定比旧版更好！很多时候模型重写反而会改丢原本鲜活的细节、为了执行规则而矫枉过正、或者换汤不换药。你必须实事求是，如果新版变差或没实质提升，直接判退步或持平，绝不粉饰太平！

请先在最顶部输出结构化判定标签，再输出 Markdown 核查报告：

<verdict>
winner: A 或 B 或 TIE
score_a: 0.0
score_b: 0.0
reason_one_line: 一句话客观结论（新版明显进步 / 略有提升 / 功过相抵 / 反而不如旧版）
</verdict>

## 综合核查结论
给出版本 A 与版本 B 的客观评分与真实变化评估。

## 修改意见落实核对
逐条核查：哪些要求真正改到位了？哪些要求表面换词实际漏改了？

## 改好之处 vs 改坏/矫枉过正之处
- 真正变好的细节（引原句对比）
- 改丢神韵、生硬反套路或新引入 AI 味的地方（引原句对比）

## 提示词改进线索
指出当前修改意见/审稿提示词为什么会导致上述漏改或矫枉过正，提出 2～4 条针对性修改建议。

## 下轮即时修改建议
用 100～220 字直奔痛点的指令，包裹在 <next_advice>...</next_advice> 标签内。`;

export const DEFAULT_PROMPT_OPT_SYSTEM_PROMPT = `你是一位专门调试小说重写与审稿提示词（Prompt Engineering）的高级编辑架构师。
你会收到：
1. 当前正在使用的【目标提示词】原文；
2. 基于真实多版本正文盲评/核查得出的【问题诊断与对比报告】；
3. 用户的补充抱怨或调整方向（如有）；
4. 真实样本的改动对照摘录（如有）。

你的任务是**精准迭代这条提示词**，让它能直接解决对比中暴露出的漏洞（漏改、敷衍润色、矫枉过正、规则互相打架、表述太抽象导致模型不执行等），同时**保留原提示词中原本有效、优秀的规则与结构**，不要无故把整篇推倒重写成空洞的套话。

请严格按以下两个标签输出，不要在标签外输出多余废话：

<diagnosis>
用 3～6 条精炼要点说明：
- 原提示词为什么导致了对比中发现的不足；
- 本次具体做了哪些增补、删减、收紧或重排（让用户一眼看懂改了哪里、为什么这样改）。
</diagnosis>

<optimized_prompt>
输出完整、可直接替换保存的改进版提示词全文。
严禁使用“同上”“其余部分保持不变”“……”等任何省略写法！必须输出完整可用的全文。
</optimized_prompt>`;

function clip(text, maxChars) {
    const str = String(text ?? '').trim();
    if (!maxChars || str.length <= maxChars) return str;
    return `${str.slice(0, maxChars)}\n…（已截断）`;
}

export function resolveAnalyzerConfig(settings) {
    const analyzer = settings?.analyzer || {};
    if (!analyzer.apiMode || analyzer.apiMode === 'same_as_critic') {
        return settings?.critic || { apiMode: 'same_as_main' };
    }
    return analyzer;
}

export function parseVerdictBlock(rawText) {
    const raw = String(rawText ?? '').trim();
    const m = raw.match(/<verdict\b[^>]*>([\s\S]*?)<\/verdict>/i);
    const body = m ? m[1] : '';

    let winner = null;
    const wMatch = body.match(/winner\s*[:：]\s*([^\r\n]+)/i);
    if (wMatch) {
        const rawToken = wMatch[1].trim().replace(/^[\s【\[「『"'*`]+/, '');
        if (/^(?:TIE\b|平局|持平|难分伯仲)/i.test(rawToken)) {
            winner = 'TIE';
        } else if (/^(?:(?:稿件|版本)\s*)?(?:甲|A(?![A-Za-z0-9_]))/i.test(rawToken)) {
            winner = 'A';
        } else if (/^(?:(?:稿件|版本)\s*)?(?:乙|B(?![A-Za-z0-9_]))/i.test(rawToken)) {
            winner = 'B';
        }
    }

    const parseScore = key => {
        const sm = body.match(new RegExp(`${key}\\s*[:：]\\s*[*_\`"'【\\[（(\\s]*([0-9]+(?:\\.[0-9]+)?)`, 'i'));
        if (!sm) return null;
        const n = Number(sm[1]);
        return Number.isFinite(n) ? Math.max(0, Math.min(10, n)) : null;
    };
    const scoreA = parseScore('score_a');
    const scoreB = parseScore('score_b');
    const rMatch = body.match(/reason_one_line\s*[:：]\s*([^\r\n]+)/i);
    const reason = rMatch ? rMatch[1].trim() : '';

    // Enforce consistency if scores exist and winner was missing or unparseable
    if (!winner && scoreA != null && scoreB != null) {
        if (scoreA - scoreB >= 0.3) winner = 'A';
        else if (scoreB - scoreA >= 0.3) winner = 'B';
        else winner = 'TIE';
    }
    if (!winner) winner = 'TIE';

    const stripped = raw.replace(/<verdict\b[^>]*>[\s\S]*?<\/verdict>/gi, '').trim();
    return { winner, scoreA, scoreB, reason, stripped };
}

export function parseComparisonReport(rawText) {
    const verdict = parseVerdictBlock(rawText);
    const body = verdict.stripped;
    const adviceMatch = body.match(/<next_advice\b[^>]*>([\s\S]*?)<\/next_advice>/i);
    const nextAdvice = adviceMatch ? adviceMatch[1].trim() : '';
    const displayMarkdown = body
        .replace(/<next_advice\b[^>]*>([\s\S]*?)<\/next_advice>/gi, (_, inner) => `\n> ${inner.trim().replace(/\n/g, '\n> ')}\n`)
        .trim();

    const clueMatch = body.match(/##\s*提示词改进线索[\r\n]+([\s\S]*?)(?=\n##\s|$)/);
    const promptClues = clueMatch ? clueMatch[1].trim() : '';

    return {
        raw: String(rawText ?? '').trim(),
        verdict: {
            winner: verdict.winner,
            scoreA: verdict.scoreA,
            scoreB: verdict.scoreB,
            reason: verdict.reason,
        },
        displayMarkdown,
        nextAdvice,
        promptClues,
    };
}

/**
 * Replaces anonymous 稿件甲 / 稿件乙 labels with revealed real version names without collisions.
 */
export function remapBlindLabels(text, { labelForSlotA, labelForSlotB }) {
    const tokenA = '__RW_REVEAL_SLOT_A__';
    const tokenB = '__RW_REVEAL_SLOT_B__';
    return String(text ?? '')
        .replace(/【稿件甲】|稿件甲/g, tokenA)
        .replace(/【稿件乙】|稿件乙/g, tokenB)
        .replaceAll(tokenA, `【${labelForSlotA}】`)
        .replaceAll(tokenB, `【${labelForSlotB}】`);
}

export function buildBlindComparisonMessages({
    slotAText = '',
    slotBText = '',
    customFocus = '',
    systemPrompt = DEFAULT_BLIND_COMPARE_SYSTEM_PROMPT,
}) {
    const sections = [];
    if (customFocus?.trim()) {
        sections.push(`=== 评委重点考察维度（同等适用于两篇匿名稿） ===\n${customFocus.trim()}`);
    }
    sections.push(`=== 【稿件甲】 ===\n${String(slotAText ?? '').trim()}`);
    sections.push(`=== 【稿件乙】 ===\n${String(slotBText ?? '').trim()}`);
    return [
        { role: 'system', content: String(systemPrompt || DEFAULT_BLIND_COMPARE_SYSTEM_PROMPT).trim() },
        { role: 'user', content: sections.join('\n\n') },
    ];
}

export function buildAuditComparisonMessages({
    baseLabel = '版本 A',
    baseText = '',
    targetLabel = '版本 B',
    targetText = '',
    diffResult = null,
    feedbackUsed = '',
    critiqueUsed = '',
    customFocus = '',
    systemPrompt = DEFAULT_AUDIT_COMPARE_SYSTEM_PROMPT,
}) {
    const diffSummary = diffResult ? summarizeChangesForAI(diffResult, 4000) : '';
    const sections = [
        `=== 核查对象 ===\n版本 A（旧版/基准稿）：${baseLabel}\n版本 B（新版/改稿）：${targetLabel}`,
    ];
    if (diffSummary) sections.push(`=== 字面变动量化与摘录 ===\n${diffSummary}`);
    if (feedbackUsed?.trim()) sections.push(`=== 当时使用的修改意见 ===\n${feedbackUsed.trim()}`);
    if (critiqueUsed?.trim()) sections.push(`=== 独立审稿模型当时的批注 ===\n${critiqueUsed.trim()}`);
    if (customFocus?.trim()) sections.push(`=== 用户本次重点关注的核查维度 ===\n${customFocus.trim()}`);
    sections.push(`=== 【版本 A：${baseLabel}】 ===\n${String(baseText ?? '').trim()}`);
    sections.push(`=== 【版本 B：${targetLabel}】 ===\n${String(targetText ?? '').trim()}`);

    return [
        { role: 'system', content: String(systemPrompt || DEFAULT_AUDIT_COMPARE_SYSTEM_PROMPT).trim() },
        { role: 'user', content: sections.join('\n\n') },
    ];
}

/**
 * Maps a single blind pass result (slots A/B) back to real `base` vs `target`.
 */
export function resolveBlindPass(parsed, { swapped, baseLabel, targetLabel }) {
    const labelForSlotA = swapped ? targetLabel : baseLabel;
    const labelForSlotB = swapped ? baseLabel : targetLabel;

    let realWinner = 'TIE';
    if (parsed.verdict.winner === 'A') realWinner = swapped ? 'target' : 'base';
    else if (parsed.verdict.winner === 'B') realWinner = swapped ? 'base' : 'target';

    const baseScore = swapped ? parsed.verdict.scoreB : parsed.verdict.scoreA;
    const targetScore = swapped ? parsed.verdict.scoreA : parsed.verdict.scoreB;

    return {
        swapped,
        slotWinner: parsed.verdict.winner,
        realWinner,
        baseScore,
        targetScore,
        reason: remapBlindLabels(parsed.verdict.reason, { labelForSlotA, labelForSlotB }),
        displayMarkdown: remapBlindLabels(parsed.displayMarkdown, { labelForSlotA, labelForSlotB }),
        nextAdvice: remapBlindLabels(parsed.nextAdvice, { labelForSlotA, labelForSlotB }),
        promptClues: remapBlindLabels(parsed.promptClues, { labelForSlotA, labelForSlotB }),
        raw: parsed.raw,
    };
}

/**
 * Combines two swapped blind passes (Pass 1: base=甲,target=乙; Pass 2: target=甲,base=乙)
 * to mathematically detect and cancel LLM position bias.
 */
export function combineCrossPassResults(pass1Resolved, pass2Resolved, { baseLabel, targetLabel }) {
    const avg = (x, y) => {
        if (x != null && y != null) return Number(((x + y) / 2).toFixed(2));
        return x ?? y ?? null;
    };
    const baseAvg = avg(pass1Resolved.baseScore, pass2Resolved.baseScore);
    const targetAvg = avg(pass1Resolved.targetScore, pass2Resolved.targetScore);

    const w1 = pass1Resolved.realWinner;
    const w2 = pass2Resolved.realWinner;
    const positionBiasDetected = (w1 === 'base' && w2 === 'target') || (w1 === 'target' && w2 === 'base');
    const consistent = w1 === w2;

    let finalWinner = 'TIE';
    if (consistent) {
        finalWinner = w1;
    } else if (positionBiasDetected) {
        // Model flipped solely because position swapped -> check averaged score delta with stricter margin
        if (baseAvg != null && targetAvg != null && Math.abs(baseAvg - targetAvg) >= 0.4) {
            finalWinner = baseAvg > targetAvg ? 'base' : 'target';
        } else {
            finalWinner = 'TIE';
        }
    } else {
        // One pass TIE, one pass clear winner -> lean to winner only if average score agrees
        const candidate = w1 !== 'TIE' ? w1 : w2;
        if (baseAvg != null && targetAvg != null) {
            const agrees = (candidate === 'base' && baseAvg > targetAvg)
                || (candidate === 'target' && targetAvg > baseAvg);
            finalWinner = agrees ? candidate : 'TIE';
        } else {
            finalWinner = candidate;
        }
    }

    const winnerName = finalWinner === 'base' ? baseLabel : (finalWinner === 'target' ? targetLabel : '难分伯仲（平局）');
    const scoreLine = (baseAvg != null && targetAvg != null)
        ? `${baseLabel} 均分 **${baseAvg}/10** ｜ ${targetLabel} 均分 **${targetAvg}/10**`
        : '';

    const summaryBanner = positionBiasDetected
        ? `⚠️ **检出评委位置偏差**：正反两轮互换顺序后，模型分别判给了不同稿件（说明该模型存在顺序偏好，两版实际水平接近）。已自动取双轮均分中和偏差。`
        : consistent && finalWinner !== 'TIE'
            ? `✅ **双轮交换盲评高度一致**：无论放在甲位还是乙位，评委均一致裁定 **【${winnerName}】** 胜出！`
            : `⚖️ **双轮交换盲评结论**：${winnerName}。`;

    const combinedMarkdown = [
        `## 双轮交换交叉盲评汇总`,
        summaryBanner,
        scoreLine,
        `- **第 1 轮（甲=${baseLabel}，乙=${targetLabel}）**：判 ${pass1Resolved.realWinner === 'base' ? baseLabel : pass1Resolved.realWinner === 'target' ? targetLabel : '平局'}（${pass1Resolved.baseScore ?? '-'} vs ${pass1Resolved.targetScore ?? '-'}）${pass1Resolved.reason ? ` — ${pass1Resolved.reason}` : ''}`,
        `- **第 2 轮（甲=${targetLabel}，乙=${baseLabel}）**：判 ${pass2Resolved.realWinner === 'base' ? baseLabel : pass2Resolved.realWinner === 'target' ? targetLabel : '平局'}（${pass2Resolved.baseScore ?? '-'} vs ${pass2Resolved.targetScore ?? '-'}）${pass2Resolved.reason ? ` — ${pass2Resolved.reason}` : ''}`,
        `---`,
        `## 详细评析（第 1 轮）`,
        pass1Resolved.displayMarkdown,
        `---`,
        `## 反向复核评析（第 2 轮）`,
        pass2Resolved.displayMarkdown,
    ].filter(Boolean).join('\n\n');

    return {
        finalWinner,
        winnerName,
        baseAvg,
        targetAvg,
        positionBiasDetected,
        consistent,
        displayMarkdown: combinedMarkdown,
        nextAdvice: pass1Resolved.nextAdvice || pass2Resolved.nextAdvice || '',
        promptClues: [pass1Resolved.promptClues, pass2Resolved.promptClues].filter(Boolean).join('\n\n'),
        raw: combinedMarkdown,
    };
}

export async function runAiVersionComparison({
    apiConfig,
    compareMode = 'blind', // 'blind' | 'cross_blind' | 'audit'
    baseLabel,
    baseText,
    targetLabel,
    targetText,
    diffResult,
    feedbackUsed = '',
    critiqueUsed = '',
    customFocus = '',
    signal,
    onProgress,
}) {
    const startedAt = Date.now();
    const modelLabel = describeAuxConfig(apiConfig);

    if (compareMode === 'audit') {
        onProgress?.('正在进行修改意见落实核查…');
        const messages = buildAuditComparisonMessages({
            baseLabel, baseText, targetLabel, targetText, diffResult, feedbackUsed, critiqueUsed, customFocus,
        });
        const raw = await requestAuxCompletion(apiConfig, messages, { signal, label: 'AI 改稿核查' });
        const parsed = parseComparisonReport(raw);
        const realWinner = parsed.verdict.winner === 'A' ? 'base' : (parsed.verdict.winner === 'B' ? 'target' : 'TIE');
        const winnerName = realWinner === 'base' ? baseLabel : (realWinner === 'target' ? targetLabel : '持平 / 难分伯仲');
        return {
            compareMode: 'audit',
            finalWinner: realWinner,
            winnerName,
            baseScore: parsed.verdict.scoreA,
            targetScore: parsed.verdict.scoreB,
            positionBiasDetected: false,
            blindOrderLabel: '明牌核查（含修改意见）',
            displayMarkdown: parsed.displayMarkdown,
            nextAdvice: parsed.nextAdvice,
            promptClues: parsed.promptClues,
            raw,
            elapsedMs: Date.now() - startedAt,
            modelLabel,
        };
    }

    if (compareMode === 'cross_blind') {
        onProgress?.('交叉盲评 1/2：正向匿名盲审中…');
        const msg1 = buildBlindComparisonMessages({ slotAText: baseText, slotBText: targetText, customFocus });
        const raw1 = await requestAuxCompletion(apiConfig, msg1, { signal, label: 'AI 交叉盲评 (1/2)' });
        const p1 = resolveBlindPass(parseComparisonReport(raw1), { swapped: false, baseLabel, targetLabel });

        onProgress?.('交叉盲评 2/2：互换甲乙位置反向复核中…');
        const msg2 = buildBlindComparisonMessages({ slotAText: targetText, slotBText: baseText, customFocus });
        const raw2 = await requestAuxCompletion(apiConfig, msg2, { signal, label: 'AI 交叉盲评 (2/2)' });
        const p2 = resolveBlindPass(parseComparisonReport(raw2), { swapped: true, baseLabel, targetLabel });

        const combined = combineCrossPassResults(p1, p2, { baseLabel, targetLabel });
        return {
            compareMode: 'cross_blind',
            finalWinner: combined.finalWinner,
            winnerName: combined.winnerName,
            baseScore: combined.baseAvg,
            targetScore: combined.targetAvg,
            positionBiasDetected: combined.positionBiasDetected,
            consistent: combined.consistent,
            blindOrderLabel: combined.positionBiasDetected
                ? '⚠️ 检出位置偏差（已取双轮均分）'
                : (combined.consistent ? '✅ 双轮交换一致通过' : '双轮交换均分裁决'),
            displayMarkdown: combined.displayMarkdown,
            nextAdvice: combined.nextAdvice,
            promptClues: combined.promptClues,
            raw: combined.raw,
            elapsedMs: Date.now() - startedAt,
            modelLabel,
        };
    }

    // Default: single-pass randomized blind evaluation
    const swapped = Math.random() < 0.5;
    onProgress?.('正在隐藏版本身份并随机排布甲乙顺序进行盲审…');
    const messages = buildBlindComparisonMessages({
        slotAText: swapped ? targetText : baseText,
        slotBText: swapped ? baseText : targetText,
        customFocus,
    });
    const raw = await requestAuxCompletion(apiConfig, messages, { signal, label: 'AI 匿名盲评' });
    const resolved = resolveBlindPass(parseComparisonReport(raw), { swapped, baseLabel, targetLabel });
    const winnerName = resolved.realWinner === 'base' ? baseLabel : (resolved.realWinner === 'target' ? targetLabel : '难分伯仲（平局）');

    const revealNote = `> **盲评揭晓**：本轮系统已隐藏初稿/新版身份并随机排布顺序（甲位 = ${swapped ? targetLabel : baseLabel}，乙位 = ${swapped ? baseLabel : targetLabel}）。评委真实裁定：**${winnerName}**${resolved.baseScore != null && resolved.targetScore != null ? `（${baseLabel} ${resolved.baseScore}/10 vs ${targetLabel} ${resolved.targetScore}/10）` : ''}。`;

    return {
        compareMode: 'blind',
        finalWinner: resolved.realWinner,
        winnerName,
        baseScore: resolved.baseScore,
        targetScore: resolved.targetScore,
        positionBiasDetected: false,
        blindOrderLabel: swapped ? '随机盲评（已对调顺序）' : '随机盲评（正序匿名）',
        displayMarkdown: `${revealNote}\n\n${resolved.displayMarkdown}`,
        nextAdvice: resolved.nextAdvice,
        promptClues: resolved.promptClues,
        raw: resolved.raw,
        elapsedMs: Date.now() - startedAt,
        modelLabel,
    };
}

export function buildPromptOptimizeMessages({
    targetName = '修改意见条目',
    targetKind = 'feedback_entry',
    currentPrompt = '',
    comparisonReport = '',
    userComplaints = '',
    diffDigest = '',
    systemPrompt = DEFAULT_PROMPT_OPT_SYSTEM_PROMPT,
}) {
    const kindLabel = targetKind === 'critic_system'
        ? '独立审稿模型 · 系统提示词'
        : targetKind === 'dual_handoff'
            ? '双模型模式 · 审稿转重写交接模板（必须保留 {{critique}} 与 {{quickBlock}} 占位符）'
            : targetKind === 'rewriter_extra'
                ? '正文重写模型 · 额外注入提示词（仅重写阶段临时生效）'
                : '修改意见仓库条目';

    const sections = [
        `=== 优化目标 ===\n目标类型：${kindLabel}\n目标名称：${targetName}`,
        `=== 当前【目标提示词】原文 ===\n${String(currentPrompt ?? '').trim()}`,
    ];
    if (comparisonReport?.trim()) {
        sections.push(`=== AI 版本盲评/对比报告（暴露出的问题与遗漏） ===\n${clip(comparisonReport, 4000)}`);
    }
    if (diffDigest?.trim()) {
        sections.push(`=== 对应版本改动摘要参考 ===\n${clip(diffDigest, 2000)}`);
    }
    if (userComplaints?.trim()) {
        sections.push(`=== 用户补充的痛点与优化要求 ===\n${userComplaints.trim()}`);
    }

    return [
        { role: 'system', content: String(systemPrompt || DEFAULT_PROMPT_OPT_SYSTEM_PROMPT).trim() },
        { role: 'user', content: sections.join('\n\n') },
    ];
}

export function parsePromptOptimization(rawText) {
    const raw = String(rawText ?? '').trim();
    const diagMatch = raw.match(/<diagnosis\b[^>]*>([\s\S]*?)<\/diagnosis>/i);
    const optMatch = raw.match(/<optimized_prompt\b[^>]*>([\s\S]*?)<\/optimized_prompt>/i);

    let diagnosis = diagMatch ? diagMatch[1].trim() : '';
    let optimizedPrompt = optMatch ? optMatch[1].trim() : '';

    if (!optimizedPrompt) {
        const withoutDiag = raw.replace(/<diagnosis\b[^>]*>[\s\S]*?<\/diagnosis>/gi, '').trim();
        const fence = withoutDiag.match(/```(?:\w+)?\r?\n([\s\S]*?)```/);
        if (fence && fence[1].trim()) {
            optimizedPrompt = fence[1].trim();
            if (!diagnosis) diagnosis = withoutDiag.replace(fence[0], '').trim();
        } else {
            optimizedPrompt = withoutDiag;
        }
    }

    return { raw, diagnosis, optimizedPrompt };
}

export async function runAiPromptOptimization({
    apiConfig,
    targetName,
    targetKind,
    currentPrompt,
    comparisonReport = '',
    userComplaints = '',
    diffDigest = '',
    signal,
    onChunk,
}) {
    const messages = buildPromptOptimizeMessages({
        targetName,
        targetKind,
        currentPrompt,
        comparisonReport,
        userComplaints,
        diffDigest,
    });
    const startedAt = Date.now();
    const raw = await requestAuxCompletion(apiConfig, messages, {
        signal,
        onChunk,
        label: 'AI 提示词迭代优化',
    });
    const parsed = parsePromptOptimization(raw);
    return {
        ...parsed,
        elapsedMs: Date.now() - startedAt,
        modelLabel: describeAuxConfig(apiConfig),
    };
}
