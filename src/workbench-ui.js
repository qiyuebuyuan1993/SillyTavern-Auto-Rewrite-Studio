import {
    bindingCatalog,
    bindingContext,
    composedFeedback,
    entryId,
    matchEntry,
    moveEntry,
    normalizeEntry,
    presetKey,
    sortedEntries,
} from '../feedback-library.js';
import {
    describeAuxConfig,
    fetchAuxCustomModels,
    listAuxConnectionProfiles,
    testAuxConnection,
} from './aux-api.js';
import { computeTextDiff, summarizeChangesForAI } from './diff-engine.js';
import {
    resolveAnalyzerConfig,
    runAiPromptOptimization,
    runAiVersionComparison,
} from './ai-analyzer.js';
import {
    ICONS,
    escapeHtml,
    formatDuration,
    formatTimeShort,
    normalizeChatBarMode,
    normalizeExperienceMode,
    parseRewritePlanBlock,
    renderDiffHtml,
    renderRewritePlanMarkdown,
    renderSimpleMarkdown,
} from './ui-helpers.js';

import {
    CURRENT_VERSION,
    REPO_URL,
    checkRemoteUpdate,
    triggerStExtensionUpdate,
} from './updater.js';
import { detectEcosystemCompat, inspectCriticPayloadBudget } from './critic-engine.js';
import {
    createEntryFromTemplate,
    summarizeRewriterPromptStatus,
    toggleQuickCotSuppression,
} from './rewriter-prompt.js';
import { validateRewriterCustomConfig } from './rewriter-custom-routing.js';

const VERSION = CURRENT_VERSION;
const API_PRESET_FIELDS = ['name', 'url', 'key', 'model', 'reasoningEffort'];
const HOST_ID = 'starw-workbench-host';
const TOPBAR_BTN_ID = 'starw-topbar-button';
const MENU_ITEM_ID = 'starw-menu-item';
const LEGACY_MINI_LAUNCHER_ID = 'starw-mini-launcher';

const THEMES = [
    { id: 'ink', label: '墨韵夜校' },
    { id: 'ivory', label: '宣纸清样' },
];

const TAB_META = {
    overview: { title: '审校工作室概览', sub: '查看当前流水线模式、各模型通道状态与实时生效的修改意见', easySub: '奶人模式 · 选好模型/API 即可直接重写（复杂参数已自动托管）' },
    models: { title: '流水线与模型配置', sub: '自由切换一体化重写或双模型分离模式（独立审稿模型 → 重写模型）', easySub: '奶人模式 · 只需配置这里用到的模型 API 即可使用' },
    diff: { title: '多版本逐字对比与 AI 审析', sub: '对比初稿、二版、三版等任意版本字级增删，并调用 AI 评析改写质量', easySub: '奶人模式 · 对比初稿与重写稿正文差异' },
    promptlab: { title: '提示词迭代工坊', sub: '根据对比发现的不足，让 AI 诊断并优化修改意见或审稿提示词（支持 Diff 与回滚）' },
    library: { title: '修改意见条目仓库', sub: '多条目顺序组合，支持常驻与按预设 / 角色自动匹配，导入导出 JSON' },
    history: { title: '审校历史与界面外观', sub: '回溯历次重写的审稿批注与耗时，定制工作台主题与悬浮球' },
};

const INHERITED_RESET = {
    'font-family': "'MiSans','HarmonyOS Sans SC','PingFang SC','Microsoft YaHei',-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif",
    'font-size': '14px',
    'font-weight': '400',
    'font-style': 'normal',
    'line-height': '1.6',
    'letter-spacing': 'normal',
    'text-align': 'left',
    'text-transform': 'none',
    'text-shadow': 'none',
    'white-space': 'normal',
    color: '#f2ede4',
    direction: 'ltr',
};

function makeSwitchRow(id, title, sub = '') {
    return `
      <label class="rw-switch-row">
        <div class="rw-switch-text">
          <span class="rw-switch-title">${escapeHtml(title)}</span>
          ${sub ? `<span class="rw-switch-sub">${escapeHtml(sub)}</span>` : ''}
        </div>
        <span class="rw-switch">
          <input type="checkbox" id="${id}" />
          <span class="rw-switch-track"></span>
        </span>
      </label>`;
}

const draftRemovalSwitches = [
    ['remove_auto_draft', 'removeDraftAfterAutoRewrite', '自动重写成功后删除本轮初稿',
        '只删除新生成的初稿。重写正文不足初稿一半时保留两页。删除前会在本楼层保存可恢复的备份。'],
    ['remove_manual_draft', 'removeDraftAfterManualRewrite', '手动重写成功后删除本轮初稿',
        '只删除点击重写时选中的那一页。正文不足原稿一半时保留两页。删除前会在本楼层保存可恢复的备份。'],
];
function makeRewriteSwitches(prefix) {
    return draftRemovalSwitches.map(([id, , title, sub]) => makeSwitchRow(prefix + id, title, sub)).join('')
        + (prefix === 'rw_' ? makeSwitchRow(prefix + 'show_message_bar', '显示楼层下方的重写工具栏',
            '关闭后隐藏整排按钮，仍可从扩展菜单打开「正文重写工作台」。') : '');
}

function guardEditableArrowKeys(root) {
    const isEditable = el => el instanceof HTMLInputElement
        || el instanceof HTMLTextAreaElement
        || el instanceof HTMLSelectElement
        || el?.isContentEditable;
    const stopNavKeys = e => {
        // With appearance: base-select the open picker sends keys from an option.
        if (e.target instanceof HTMLOptionElement && e.target.closest('.rw-route-select')) {
            e.stopPropagation();
            return;
        }
        if (!isEditable(e.target)) return;
        // Dropdown extensions also handle Enter on the document.
        if (e.key === 'Enter' && e.target.matches('.rw-route-select')) return;
        if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter'].includes(e.key)) {
            e.stopPropagation();
        }
    };
    root.addEventListener('keydown', stopNavKeys, true);
}

function renderWorkbenchMarkup() {
    return `
<div class="rw-root" id="rw_root" data-theme="ink" data-exp="pro">
  <button type="button" class="rw-orb" id="rw_orb" title="点击打开墨韵审校工作台 · 按住可自由拖动位置" style="display:none;">
    <span class="rw-orb-glyph">校</span>
    <span class="rw-orb-update-badge" id="rw_orb_update_badge"></span>
    <span class="rw-orb-dot" id="rw_orb_dot"></span>
  </button>

  <div class="rw-progress" id="rw_progress" style="display:none;">
    <span class="rw-pulse"></span>
    <span class="rw-progress-text" id="rw_progress_text">正在执行独立审稿…</span>
    <button type="button" class="rw-btn rw-btn-sm rw-btn-danger" id="rw_progress_cancel">取消</button>
  </div>

  <div class="rw-overlay" id="rw_overlay" tabindex="-1">
    <div class="rw-shell" role="dialog" aria-modal="true" aria-label="墨韵审校工作台">
      <header class="rw-masthead">
        <div class="rw-masthead-top">
          <div class="rw-brand">
            <div class="rw-seal" aria-hidden="true">校</div>
            <div class="rw-brand-copy">
              <div class="rw-brand-line">
                <span class="rw-brand-title">墨韵审校 · 正文重写工作台</span>
                <button type="button" class="rw-update-chip" id="rw_update_btn" title="点击检查并一键更新插件">v${VERSION} ↻</button>
                <button type="button" class="rw-update-chip" id="rw_diagnostics_btn" aria-controls="rw_diagnostics_panel" aria-expanded="false">诊断</button>
              </div>
              <div class="rw-brand-sub" id="rw_stage_sub">${TAB_META.overview.sub}</div>
            </div>
          </div>

          <div class="rw-head-controls">
            <div class="rw-exp-switch" id="rw_exp_switch" role="group" aria-label="工作台模式切换">
              <button type="button" class="rw-exp-btn" data-exp-mode="easy" title="奶人模式（傻瓜模式）：隐藏高级调参，只需配好 API 即可直接用">奶人模式</button>
              <button type="button" class="rw-exp-btn is-active" data-exp-mode="pro" title="高手模式：展开全部提示词工坊、修改意见仓库与精细参数">高手模式</button>
            </div>
            <label class="rw-auto-pill" title="每次新生成回复后自动执行一轮重写">
              <span class="rw-dot" id="rw_auto_dot"></span>
              <span id="rw_auto_text">自动重写</span>
              <span class="rw-switch">
                <input type="checkbox" id="rw_auto_toggle" />
                <span class="rw-switch-track"></span>
              </span>
            </label>
            <button type="button" class="rw-chip-btn" id="rw_theme_btn" title="切换墨韵夜校 / 宣纸清样主题">墨韵夜校</button>
            <button type="button" class="rw-btn rw-btn-sm rw-btn-primary rw-head-rewrite-desktop" id="rw_head_rewrite_btn">立即重写最新回复</button>
            <button type="button" class="rw-icon-btn" id="rw_close_btn" title="关闭 (ESC)">${ICONS.close}</button>
          </div>
        </div>

        <nav class="rw-pill-nav" id="rw_nav" aria-label="工作区导航">
          <button type="button" class="rw-nav-pill is-active" data-tab="overview">${ICONS.overview}<span id="rw_tab_label_overview">工作室概览</span></button>
          <button type="button" class="rw-nav-pill" data-tab="models">${ICONS.models}<span id="rw_tab_label_models">流水线与模型</span><span class="rw-nav-badge" id="rw_badge_mode">一体化</span></button>
          <button type="button" class="rw-nav-pill rw-pro-only" data-tab="diff">${ICONS.diff}<span>版本对比 / AI审析</span></button>
          <button type="button" class="rw-nav-pill rw-pro-only" data-tab="promptlab">${ICONS.promptlab}<span>提示词工坊</span></button>
          <button type="button" class="rw-nav-pill rw-pro-only" data-tab="library">${ICONS.library}<span>修改意见仓库</span><span class="rw-nav-badge" id="rw_badge_lib">0</span></button>
          <button type="button" class="rw-nav-pill rw-pro-only" data-tab="history">${ICONS.history}<span>审校历史与外观</span></button>
        </nav>
      </header>

      <main class="rw-body">
          <section class="rw-card" id="rw_diagnostics_panel" hidden aria-labelledby="rw_diagnostics_title">
            <div class="rw-card-head">
              <div class="rw-card-title" id="rw_diagnostics_title">状态诊断</div>
              <div class="rw-row">
                <button type="button" class="rw-btn rw-btn-sm" id="rw_diagnostics_refresh">刷新状态</button>
                <button type="button" class="rw-btn rw-btn-sm rw-btn-primary" id="rw_diagnostics_copy" disabled>复制状态诊断</button>
              </div>
            </div>
            <p class="rw-card-desc" id="rw_diagnostics_status" role="status"></p>
          </section>
          <!-- TAB 1: 概览 -->
          <section class="rw-page is-active" data-page="overview">
            <!-- 奶人模式极简主页 -->
            <div class="rw-card rw-easy-hero rw-easy-only" id="rw_easy_home_card">
              <div class="rw-card-head">
                <div>
                  <div class="rw-card-title">奶人模式 · 配好 API 就能直接用</div>
                  <div class="rw-card-desc">修改意见、上下文桥接与变量兼容已全部自动托管，无需复杂调参。</div>
                </div>
                <span class="rw-pill rw-pill-ok" id="rw_easy_mode_pill">一体化</span>
              </div>

              <div class="rw-easy-steps">
                <div class="rw-easy-step">
                  <div class="rw-easy-step-head">
                    <span class="rw-easy-step-title"><span class="rw-easy-num">1</span>选择重写方式</span>
                    <span class="rw-card-desc" style="margin:0;">新手推荐双模型先挑刺再写；想省额度选一体化</span>
                  </div>
                  <div class="rw-mode-grid">
                    <button type="button" class="rw-mode-card" id="rw_easy_mode_unified" data-easy-pipe="unified">
                      <div class="rw-mode-head">
                        <span class="rw-mode-name">一体化（单模型直接改）</span>
                        <span class="rw-pill">省额度</span>
                      </div>
                      <div class="rw-mode-desc">只用 1 个模型直接重写，配好重写模型（或留空用当前主 API）就能用。</div>
                    </button>
                    <button type="button" class="rw-mode-card" id="rw_easy_mode_dual" data-easy-pipe="dual">
                      <div class="rw-mode-head">
                        <span class="rw-mode-name">双模型（先审稿再重写）</span>
                        <span class="rw-pill rw-pill-accent">效果更好</span>
                      </div>
                      <div class="rw-mode-desc">第 1 个模型专门挑毛病，第 2 个模型专心写文笔。</div>
                    </button>
                  </div>
                </div>

                <div class="rw-easy-step">
                  <div class="rw-easy-step-head">
                    <span class="rw-easy-step-title"><span class="rw-easy-num">2</span>当前模型 / API 状态</span>
                    <button type="button" class="rw-btn rw-btn-sm rw-btn-primary" id="rw_easy_goto_api_btn">去配置 API →</button>
                  </div>
                  <div class="rw-easy-api-row" id="rw_easy_critic_row">
                    <span class="rw-easy-api-label">审稿模型（阶段 1 挑错）</span>
                    <span class="rw-easy-api-val" id="rw_easy_critic_val">-</span>
                  </div>
                  <div class="rw-easy-api-row">
                    <span class="rw-easy-api-label">重写模型（阶段 2 写正文）</span>
                    <span class="rw-easy-api-val" id="rw_easy_rewriter_val">-</span>
                  </div>
                  <div class="rw-easy-api-row">
                    <span class="rw-easy-api-label">重写对话补全预设</span>
                    <span class="rw-easy-api-val" id="rw_easy_preset_val">-</span>
                  </div>
                </div>

                <div class="rw-easy-step">
                  <div class="rw-easy-step-head">
                    <span class="rw-easy-step-title"><span class="rw-easy-num">3</span>常用快捷开关</span>
                  </div>
                  ${makeSwitchRow('rw_easy_auto_toggle', '每次生成新回复后自动重写', '打开后无需手动点按钮，每轮回复落楼自动重修一版')}
                  ${makeRewriteSwitches('rw_easy_')}
                  <details class="rw-details" id="rw_easy_drafts">
                    <summary>恢复已删除的初稿</summary>
                    <div class="rw-details-body"></div>
                  </details>
                  ${makeSwitchRow('rw_easy_skip_cot_toggle', '重写时跳过原预设思维链 / 草稿本（防重复输出）', '只对重写阶段生效，不影响首轮正常对话；避免重写再吐一遍 <thinking>')}
                  <div id="rw_easy_so_wrap" style="display:none;">
                    ${makeSwitchRow('rw_easy_so_toggle', '故事神谕：跳过初稿，仅在重写（二版）出稿时自动诊断', '保持故事神谕勾选「每条新回复自动诊断」即可，出初稿自动静默跳过、不用手动取消，二版落地再诊断一次')}
                  </div>
                  <div class="rw-field">
                    <label for="rw_easy_chat_bar_mode">聊天消息底部工具栏显示</label>
                    <select id="rw_easy_chat_bar_mode" class="rw-select">
                      <option value="expanded">完整展开（默认 · 消息底部显示全部重写按钮）</option>
                      <option value="collapsed">折叠收纳（仅留极简「校」胶囊，点一下展开）</option>
                      <option value="hidden">完全隐藏（消息底部零占位，从悬浮球 / 扩展菜单进入）</option>
                    </select>
                  </div>
                </div>
              </div>

              <div class="rw-row">
                <button type="button" class="rw-btn rw-btn-primary" id="rw_easy_rewrite_btn">立即重写最新回复</button>
                <button type="button" class="rw-btn rw-btn-ok" id="rw_easy_reuse_btn" style="display:none;">跳过审稿 · 直接复用上次审稿重写</button>
                <button type="button" class="rw-btn" id="rw_easy_switch_pro_btn">切到高手模式（全功能）</button>
              </div>
              <div class="rw-easy-banner" id="rw_easy_no_feedback_warn" style="display:none; border-color:rgba(240,101,101,0.45); background:var(--rw-danger-soft);">
                <span>检测到当前一体化模式未启用任何修改意见条目，点击右侧可一键恢复默认规则。</span>
                <button type="button" class="rw-btn rw-btn-sm rw-btn-primary" id="rw_easy_restore_feedback_btn">恢复默认修改意见</button>
              </div>
              <div class="rw-card-desc" id="rw_easy_status_line">当前状态：等待下一次生成</div>
            </div>

            <div class="rw-card rw-pro-only">
              <div class="rw-grid-3">
                <div class="rw-stat-box">
                  <span class="rw-stat-label">当前流水线模式</span>
                  <span class="rw-stat-value" id="rw_stat_mode">-</span>
                </div>
                <div class="rw-stat-box">
                  <span class="rw-stat-label">独立审稿模型（阶段 1）</span>
                  <span class="rw-stat-value" id="rw_stat_critic">-</span>
                </div>
                <div class="rw-stat-box">
                  <span class="rw-stat-label">重写执行模型（阶段 2）</span>
                  <span class="rw-stat-value" id="rw_stat_rewriter">-</span>
                </div>
              </div>
              <div class="rw-row">
                <button type="button" class="rw-btn rw-btn-primary" id="rw_ov_rewrite_btn">立即重写最新回复</button>
                <button type="button" class="rw-btn" id="rw_ov_toggle_mode_btn">切换一体化 / 双模型模式</button>
                <button type="button" class="rw-btn" id="rw_ov_goto_diff_btn">查看版本逐字对比</button>
                <button type="button" class="rw-btn" id="rw_ov_goto_lab_btn">打开提示词工坊</button>
              </div>
              <div class="rw-card-desc" id="rw_ov_status_line">状态：等待下一次生成</div>
              ${makeRewriteSwitches('rw_')}
              <div class="rw-row" id="rw_ov_compat_pills"></div>
            </div>

            <div class="rw-card rw-pro-only" id="rw_ov_saved_critique_card" style="display:none;">
              <div class="rw-card-head">
                <div>
                  <div class="rw-card-title">已暂存的独立审稿意见（免重跑第一轮）</div>
                  <div class="rw-card-desc" id="rw_ov_saved_critique_desc">阶段 2 遇到 429 / 报错或需要更换重写模型时，可直接复用此审稿意见执行重写。</div>
                </div>
                <div class="rw-row" id="rw_ov_saved_critique_pills"></div>
              </div>
              <div class="rw-row">
                <button type="button" class="rw-btn rw-btn-ok" id="rw_ov_reuse_btn">跳过审稿 · 直接执行阶段 2 重写</button>
                <button type="button" class="rw-btn rw-btn-sm" id="rw_ov_edit_critique_btn">查看 / 编辑审稿意见</button>
                <button type="button" class="rw-btn rw-btn-sm rw-btn-danger" id="rw_ov_clear_critique_btn">清除暂存</button>
              </div>
              <details class="rw-details">
                <summary><span>预览已保存的审稿意见</span><span class="rw-pill" id="rw_ov_saved_critique_chars">0 字</span></summary>
                <div class="rw-details-body">
                  <pre class="rw-pre" id="rw_ov_saved_critique_preview"></pre>
                </div>
              </details>
            </div>

            <div class="rw-card rw-pro-only">
              <div class="rw-card-head">
                <div>
                  <div class="rw-card-title">当前生效的修改意见组合</div>
                  <div class="rw-card-desc" id="rw_ov_context_desc">按当前写作预设与角色自动匹配生效条目</div>
                </div>
                <button type="button" class="rw-btn rw-btn-sm" id="rw_ov_goto_lib_btn">管理意见仓库</button>
              </div>
              <div class="rw-row" id="rw_ov_active_pills"></div>
              <pre class="rw-pre" id="rw_ov_feedback_preview"></pre>
            </div>
            <details class="rw-details">
              <summary><span>版本更新说明</span></summary>
              <div class="rw-details-body">
                <p><strong>5.3.2-tt.1</strong> 楼层工具栏可展开、折叠或隐藏。每套重写 API 可单独设置推理强度、复制审稿连接并测试连通。重写前会先检查模型和预设，配置有误时不会消耗审稿请求。</p>
                <p><strong>5.2.3-tt.6</strong> 修复重写失败回到原稿时，部分美化内容显示为代码块的问题。新版备份同时保留酒馆的显示文本，恢复后翻到该页时沿用酒馆排版。</p>
              </div>
            </details>
          </section>

          <!-- TAB 2: 流水线与模型 -->
          <section class="rw-page" data-page="models">
            <div class="rw-card">
              <div class="rw-card-head">
                <div>
                  <div class="rw-card-title">重写流水线模式</div>
                  <div class="rw-card-desc">选择由单模型一步到位，或拆分“独立审稿模型出批注 → 重写模型写正文”两阶段协作。</div>
                </div>
              </div>
              <div class="rw-mode-grid">
                <button type="button" class="rw-mode-card" id="rw_mode_unified" data-mode="unified">
                  <div class="rw-mode-head">
                    <span class="rw-mode-name">一体化模式（原版）</span>
                    <span class="rw-pill">单次请求</span>
                  </div>
                  <div class="rw-mode-desc">直接把修改意见发给重写模型，由重写模型先输出分析再写新正文。速度快、省额度。</div>
                </button>
                <button type="button" class="rw-mode-card" id="rw_mode_dual" data-mode="dual">
                  <div class="rw-mode-head">
                    <span class="rw-mode-name">双模型分离模式（独立审稿）</span>
                    <span class="rw-pill rw-pill-accent">强审强写</span>
                  </div>
                  <div class="rw-mode-desc">阶段 1 用擅长逻辑分析的独立审稿模型逐句挑刺出修改单；阶段 2 交给擅长文笔的重写模型专注写正文。</div>
                </button>
              </div>
            </div>

            <!-- 阶段 1: 独立审稿模型 -->
            <div class="rw-card" id="rw_critic_card">
              <div class="rw-easy-banner rw-easy-only">
                <span><b>奶人指引：</b>双模型第 1 步 · 选好用来「挑错审稿」的模型并点右侧测试连通，其余审稿参数已自动优化。</span>
              </div>
              <div class="rw-card-head">
                <div>
                  <div class="rw-card-title">阶段 1 · 独立审稿模型（Critic）</div>
                  <div class="rw-card-desc">在双模型分离模式下，此模型负责阅读前文、角色卡与初稿，输出具体修改清单。不污染主对话。</div>
                </div>
                <div class="rw-row">
                  <button type="button" class="rw-btn rw-btn-sm rw-pro-only" id="rw_critic_budget_btn">预览审稿输入体量（零消耗）</button>
                  <button type="button" class="rw-btn rw-btn-sm" id="rw_critic_test_btn">测试审稿模型连通</button>
                </div>
              </div>

              <div class="rw-grid-2">
                <div class="rw-field">
                  <label for="rw_critic_api_mode">审稿模型通道</label>
                  <select id="rw_critic_api_mode" class="rw-select">
                    <option value="connection_profile">酒馆连接配置（Connection Profile）</option>
                    <option value="custom_openai">独立 OpenAI 兼容 API（填 URL / Key）</option>
                    <option value="same_as_main">复用当前主 API（静默生成）</option>
                  </select>
                </div>
                <div class="rw-field" id="rw_critic_profile_wrap">
                  <label for="rw_critic_profile_id">选择连接配置</label>
                  <select id="rw_critic_profile_id" class="rw-select"></select>
                </div>
              </div>

              <div id="rw_critic_custom_wrap" style="display:none; flex-direction:column; gap:10px;">
                <div class="rw-grid-2">
                  <div class="rw-field">
                    <label for="rw_critic_url">API Base URL</label>
                    <input type="text" id="rw_critic_url" class="rw-input rw-mono" placeholder="https://api.example.com/v1" />
                  </div>
                  <div class="rw-field">
                    <label for="rw_critic_key">API Key</label>
                    <div class="rw-input-group">
                      <input type="password" id="rw_critic_key" class="rw-input rw-mono" placeholder="sk-..." />
                      <button type="button" class="rw-icon-btn" id="rw_critic_key_vis" title="显示/隐藏密钥">${ICONS.eye}</button>
                    </div>
                  </div>
                </div>
                <div class="rw-grid-3 rw-critic-custom-row3">
                  <div class="rw-field">
                    <label for="rw_critic_model">模型名称</label>
                    <div class="rw-input-group">
                      <input type="text" id="rw_critic_model" class="rw-input rw-mono" placeholder="例如 claude-sonnet-4 / gemini-2.5-pro" list="rw_critic_model_datalist" />
                      <datalist id="rw_critic_model_datalist"></datalist>
                      <button type="button" class="rw-btn rw-btn-sm" id="rw_critic_fetch_btn">拉取模型</button>
                    </div>
                  </div>
                  <div class="rw-field rw-pro-only">
                    <label for="rw_critic_effort">Reasoning Effort（可选）</label>
                    <select id="rw_critic_effort" class="rw-select">
                      <option value="">默认 / 不传</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                    </select>
                  </div>
                  <div class="rw-field rw-pro-only">
                    <label for="rw_critic_temp">温度 (Temperature)</label>
                    <input type="number" id="rw_critic_temp" class="rw-input" min="0" max="2" step="0.05" />
                  </div>
                </div>
              </div>

              <div class="rw-pro-only" style="display:flex; flex-direction:column; gap:12px;">
              <div class="rw-grid-2">
                <div class="rw-field">
                  <label for="rw_critic_turns">审稿前文参考轮数（不含本轮玩家输入，本轮必发）</label>
                  <input type="number" id="rw_critic_turns" class="rw-input" min="0" max="30" />
                </div>
                <div class="rw-field">
                  <label for="rw_critic_max_input">审稿输入上下文字符上限（0 = 不截断全文直发）</label>
                  <input type="number" id="rw_critic_max_input" class="rw-input" min="0" max="500000" step="2000" placeholder="0 表示不截断，推荐大窗口模型填 0" />
                </div>
              </div>
              <div class="rw-grid-2">
                <div class="rw-field">
                  <label for="rw_critic_common_max">最大输出 Tokens（max_tokens，仅控审稿回复长度）</label>
                  <input type="number" id="rw_critic_common_max" class="rw-input" min="512" max="128000" step="512" />
                </div>
                <div class="rw-field">
                  <label for="rw_critic_common_timeout">请求超时（秒）</label>
                  <input type="number" id="rw_critic_common_timeout" class="rw-input" min="15" max="600" step="10" />
                </div>
              </div>

              <div class="rw-field">
                <label for="rw_critic_draft_delivery">阶段 2 · 初稿原文与玩家输入如何交给重写模型</label>
                <select id="rw_critic_draft_delivery" class="rw-select">
                  <option value="in_chat">原生对话插入（推荐：前文+本轮玩家输入 → assistant 初稿原文 → user 审稿意见）</option>
                  <option value="both">双保险（既插入 assistant 初稿消息，又在审稿指令中内嵌原文与玩家输入）</option>
                  <option value="inline_text">仅内嵌到交接文本（适合会重排或屏蔽 IN_CHAT 助手消息的特殊预设）</option>
                </select>
              </div>

              ${makeSwitchRow('rw_critic_cache', '自动保存独立审稿意见（阶段 2 失败 / 429 可免重审重试）', '阶段 1 审稿完成后自动持久化暂存；阶段 2 重写报错或换模型时，可一键跳过第一轮直接重试')}
              ${makeSwitchRow('rw_critic_review_confirm', '审稿完成后先弹窗确认，再发给重写模型', '开启后可审阅、删改独立审稿模型给出的批注，确认满意再开始写新正文')}
              ${makeSwitchRow('rw_critic_inc_card', '审稿时附带角色卡与玩家人设摘要', '帮助审稿模型判断人物是否 OOC 或违背设定')}
              ${makeSwitchRow('rw_critic_inc_world', '审稿时附带当前激活世界书条目（蓝灯 + 命中绿灯）', '防止审稿模型误判世界观设定与剧情前提')}
              ${makeSwitchRow('rw_critic_inc_memory', '审稿时桥接外部记忆（柏宝书 / 千千结 / 数据库）', '自动读取 STBaiBaiBook、qqj_v3、AutoCardUpdaterAPI 公开只读记忆与召回')}
              ${makeSwitchRow('rw_critic_inc_mvu', '审稿时附带当前 MVU 状态变量（stat_data）', '让审稿模型核对数值/好感/物品一致性；变量更新块仍由重写模型负责维护')}
              ${makeSwitchRow('rw_critic_inc_base', '传递给重写模型时额外附上原始修改意见全文', '默认关闭：只传审稿模型浓缩后的具体批注，避免上下文过长')}

              <details class="rw-details">
                <summary>
                  <span>审稿人系统提示词与二阶段交接模板（展开编辑）</span>
                  <span class="rw-pill">支持 Prompt Lab 优化</span>
                </summary>
                <div class="rw-details-body">
                  <div class="rw-field">
                    <div class="rw-row-between">
                      <label for="rw_critic_sys_prompt">审稿人系统提示词（Critic System Prompt）</label>
                      <button type="button" class="rw-btn rw-btn-sm" id="rw_critic_reset_sys">恢复默认</button>
                    </div>
                    <textarea id="rw_critic_sys_prompt" class="rw-textarea" rows="8"></textarea>
                  </div>
                  <div class="rw-field">
                    <div class="rw-row-between">
                      <label for="rw_critic_handoff">审稿 → 重写交接模板（占位符：{{critique}}、{{draft}}、{{userInput}}、{{quickBlock}}）</label>
                      <button type="button" class="rw-btn rw-btn-sm" id="rw_critic_reset_handoff">恢复默认</button>
                    </div>
                    <textarea id="rw_critic_handoff" class="rw-textarea" rows="6"></textarea>
                  </div>
                </div>
              </details>
              </div>
            </div>

            <!-- 阶段 2: 重写执行模型 -->
            <div class="rw-card">
              <div class="rw-card-head">
                <div>
                  <div class="rw-card-title">阶段 2 · 重写执行模型（Rewriter）</div>
                  <div class="rw-card-desc">一体化和双模型模式的正文重写均使用此处选定的 API。插件预设支持 OpenAI 兼容接口。</div>
                </div>
                <div class="rw-row">
                  <button type="button" class="rw-btn rw-btn-sm" id="rw_rewriter_refresh_btn">刷新可用模型</button>
                  <button type="button" class="rw-btn rw-btn-sm" id="rw_rewriter_test_btn" style="display:none;">测试重写模型连通</button>
                </div>
              </div>
              <div class="rw-field">
                <label for="rw_rewriter_api_preset">重写 API 预设</label>
                <div class="rw-row">
                  <select id="rw_rewriter_api_preset" class="rw-select"></select>
                  <button type="button" class="rw-btn rw-btn-sm" id="rw_rewriter_api_add">新建预设</button>
                  <button type="button" class="rw-btn rw-btn-sm" id="rw_rewriter_api_remove">删除预设</button>
                </div>
              </div>
              <div class="rw-grid-2" id="rw_rewriter_api_fields" role="form" aria-label="重写 API 预设" style="display:none">
                <div class="rw-field">
                  <label for="rw_rewriter_api_name">预设名称</label>
                  <input type="text" id="rw_rewriter_api_name" class="rw-input" />
                </div>
                <div class="rw-field">
                  <label for="rw_rewriter_api_url">API Base URL</label>
                  <input type="url" id="rw_rewriter_api_url" class="rw-input rw-mono" placeholder="https://example.com/v1" />
                </div>
                <div class="rw-field">
                  <label for="rw_rewriter_api_key">API Key（免密接口可留空）</label>
                  <div class="rw-input-group">
                    <input type="password" id="rw_rewriter_api_key" class="rw-input rw-mono" autocomplete="off" />
                    <button type="button" class="rw-btn rw-btn-sm" id="rw_rewriter_custom_key_vis" aria-label="显示或隐藏密钥">${ICONS.eye}</button>
                  </div>
                </div>
                <div class="rw-field">
                  <label for="rw_rewriter_api_model">重写模型</label>
                  <div class="rw-route-picker rw-model-picker">
                    <input type="text" id="rw_rewriter_api_model" name="model" class="rw-input rw-mono" autocomplete="off" placeholder="填写或选择模型 ID" />
                    <slot name="rw_rewriter_api_model"></slot>
                    <span aria-hidden="true">列表</span>
                  </div>
                </div>
                  <div class="rw-field rw-pro-only">
                    <label for="rw_rewriter_api_reasoningEffort">Reasoning Effort（可选）</label>
                    <select id="rw_rewriter_api_reasoningEffort" class="rw-select">
                      <option value="">默认 / 不传</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                    </select>
                  </div>
                  <button type="button" class="rw-btn rw-btn-sm" id="rw_rewriter_copy_critic_btn">一键复制审稿模型 URL/Key</button>
              </div>
              <div class="rw-grid-2" id="rw_rewriter_connection_fields">
                <div class="rw-field">
                  <label for="rw_rewriter_profile">重写专用连接配置（聊天补全）</label>
                  <select id="rw_rewriter_profile" class="rw-select"></select>
                </div>
                <div class="rw-field">
                  <label for="rw_rewriter_model">重写专用模型型号（留空沿用配置默认）</label>
                  <div class="rw-route-picker rw-model-picker">
                    <input type="text" id="rw_rewriter_model" class="rw-input rw-mono" autocomplete="off" placeholder="留空沿用配置默认模型" />
                    <slot name="rw_rewriter_model"></slot>
                    <span aria-hidden="true">列表</span>
                  </div>
                </div>
              </div>
              <div class="rw-field">
                <label id="rw_rewriter_preset_label">重写专用「对话补全预设」（留空沿用正文当前预设）</label>
                <div class="rw-route-picker"><slot name="rw_rewriter_preset"></slot></div>
              </div>
              <div class="rw-pro-only">
                ${makeSwitchRow('rw_rewriter_preset_prompts_only', '仅借用该预设的提示词与排序，保留当前正文采样参数', '默认关闭：重写时完整切换为所选对话补全预设（含提示词 + 温度 / Top P / Max Tokens 等），结束后无感自动还原；开启后：只换提示词与后处理，沿用主对话采样设置')}
              </div>
              <div class="rw-card-desc" id="rw_rewriter_route_hint"></div>

              <!-- 重写阶段额外注入提示词 -->
              <div class="rw-inj-section rw-pro-only">
                <div class="rw-row-between">
                  <div>
                    <div class="rw-card-title" style="font-size:14px;">正文模型额外注入提示词（仅重写阶段临时生效）</div>
                    <div class="rw-card-desc" id="rw_rwprompt_status_desc">默认关闭，保持原版发包 100% 不变；开启后仅在执行正文重写时临时注入，绝不污染首轮正常对话。</div>
                  </div>
                  <span class="rw-pill" id="rw_rwprompt_status_pill">未开启</span>
                </div>

                ${makeSwitchRow('rw_rwprompt_enabled', '启用重写专用额外注入提示词', '仅在正文重写发包时临时注入（支持最末尾追加压制原预设思维链、对话内按深度注入或主提示词前后注入），结束后自动清除')}
                ${makeSwitchRow('rw_rwprompt_strip_prefill', '移除原预设末尾 assistant 预填（防强行拉起原思维链）', '仅在上方总开关开启且重写发包时生效：自动剥离原预设尾部自带的 assistant 引导头（如 <thinking> / 草稿本预填）')}

                <div class="rw-row">
                  <button type="button" class="rw-btn rw-btn-sm" id="rw_rwprompt_tpl_skip_cot">+ 跳过原预设思维链</button>
                  <button type="button" class="rw-btn rw-btn-sm" id="rw_rwprompt_tpl_skip_mvu">+ 跳过思维链(保留MVU)</button>
                  <button type="button" class="rw-btn rw-btn-sm" id="rw_rwprompt_tpl_dual_prose">+ 双模型纯正文直出</button>
                  <button type="button" class="rw-btn rw-btn-sm rw-btn-primary" id="rw_rwprompt_add_blank">+ 空白自定义条目</button>
                </div>

                <div class="rw-inj-list" id="rw_rwprompt_list"></div>
              </div>
            </div>

            <div class="rw-easy-banner rw-easy-only">
              <span>使用酒馆连接配置时，重写专用连接和型号均留空即可沿用主对话。</span>
              <div class="rw-row">
                <button type="button" class="rw-btn rw-btn-sm rw-btn-primary" id="rw_easy_back_home_btn">返回极简主页 →</button>
              </div>
            </div>

            <!-- 重写后置联动：MVU 额外模型解析 / 数据库自动更新 / 故事神谕自动诊断 -->
            <div class="rw-card rw-pro-only">
              <div class="rw-card-head">
                <div>
                  <div class="rw-card-title">重写后置联动（初稿跳过 · 重写完再触发）</div>
                  <div class="rw-card-desc">避免 MVU 额外模型解析、数据库插件或故事神谕自动诊断在初版正文和重写正文上各跑一次；按需开启，未启用相关插件时自动待机。</div>
                </div>
              </div>

              <div class="rw-field">
                <div class="rw-row-between">
                  <label>MVU 额外模型解析联动</label>
                  <span class="rw-pill" id="rw_defer_mvu_status_pill">未开启</span>
                </div>
                ${makeSwitchRow('rw_defer_mvu_extra', '延迟 MVU 额外模型解析（初稿跳过，重写完成后再解析）', '配合在 MVU 设置中关闭「启用自动请求」：正文 1 不白跑额外模型，待重写正文 2 落楼后自动触发一次「重试额外模型解析」')}
                <div class="rw-card-desc" id="rw_defer_mvu_status_desc"></div>
              </div>

              <div class="rw-field" style="padding-top:10px; border-top:1px solid var(--rw-line);">
                <div class="rw-row-between">
                  <label>数据库插件自动更新联动（AutoCardUpdaterAPI）</label>
                  <span class="rw-pill" id="rw_defer_db_status_pill">未开启</span>
                </div>
                ${makeSwitchRow('rw_defer_db_update', '重写完成后自动触发数据库更新（初版 → 重写 → 数据库填表）', '配合在数据库设置中关闭「自动更新」：初稿落地不重复填表，重写正文落楼后自动静默调用 AutoCardUpdaterAPI.triggerUpdate()')}
                <div class="rw-card-desc" id="rw_defer_db_status_desc"></div>
              </div>

              <div class="rw-field" style="padding-top:10px; border-top:1px solid var(--rw-line);">
                <div class="rw-row-between">
                  <label>故事神谕（Story Oracle）自动诊断联动</label>
                  <span class="rw-pill" id="rw_defer_so_status_pill">未开启</span>
                </div>
                ${makeSwitchRow('rw_defer_so_diagnose', '仅在重写（二版）出稿时触发故事神谕自动诊断（初稿静默跳过）', '保持故事神谕内勾选「每条新回复自动诊断」不动即可：初稿一版到达时自动静默屏蔽诊断（无需手动取消），待二版重写落楼后精准放行诊断一次')}
                <div class="rw-card-desc" id="rw_defer_so_status_desc"></div>
              </div>
            </div>

            <!-- AI 对比与提示词优化模型 -->
            <div class="rw-card rw-pro-only">
              <div class="rw-card-head">
                <div>
                  <div class="rw-card-title">AI 版本对比 & 提示词优化模型（Analyzer）</div>
                  <div class="rw-card-desc">用于「版本对比 AI 评析」与「提示词迭代工坊」。默认直接跟随独立审稿模型配置。</div>
                </div>
                <button type="button" class="rw-btn rw-btn-sm" id="rw_analyzer_test_btn">测试分析模型连通</button>
              </div>
              <div class="rw-grid-2">
                <div class="rw-field">
                  <label for="rw_analyzer_api_mode">分析模型通道</label>
                  <select id="rw_analyzer_api_mode" class="rw-select">
                    <option value="same_as_critic">跟随独立审稿模型（推荐）</option>
                    <option value="connection_profile">酒馆连接配置（Connection Profile）</option>
                    <option value="custom_openai">独立 OpenAI 兼容 API</option>
                    <option value="same_as_main">复用当前主 API</option>
                  </select>
                </div>
                <div class="rw-field" id="rw_analyzer_profile_wrap" style="display:none;">
                  <label for="rw_analyzer_profile_id">选择连接配置</label>
                  <select id="rw_analyzer_profile_id" class="rw-select"></select>
                </div>
              </div>
              <div id="rw_analyzer_custom_wrap" style="display:none; flex-direction:column; gap:10px;">
                <div class="rw-grid-2">
                  <div class="rw-field">
                    <label for="rw_analyzer_url">API Base URL</label>
                    <input type="text" id="rw_analyzer_url" class="rw-input rw-mono" placeholder="https://api.example.com/v1" />
                  </div>
                  <div class="rw-field">
                    <label for="rw_analyzer_key">API Key</label>
                    <div class="rw-input-group">
                      <input type="password" id="rw_analyzer_key" class="rw-input rw-mono" placeholder="sk-..." />
                      <button type="button" class="rw-icon-btn" id="rw_analyzer_key_vis" title="显示/隐藏密钥">${ICONS.eye}</button>
                    </div>
                  </div>
                </div>
                <div class="rw-grid-2">
                  <div class="rw-field">
                    <label for="rw_analyzer_model">模型名称</label>
                    <div class="rw-input-group">
                      <input type="text" id="rw_analyzer_model" class="rw-input rw-mono" list="rw_analyzer_model_datalist" placeholder="输入或拉取模型" />
                      <datalist id="rw_analyzer_model_datalist"></datalist>
                      <button type="button" class="rw-btn rw-btn-sm" id="rw_analyzer_fetch_btn">拉取模型</button>
                    </div>
                  </div>
                  <div class="rw-field">
                    <label for="rw_analyzer_temp">温度</label>
                    <input type="number" id="rw_analyzer_temp" class="rw-input" min="0" max="2" step="0.05" />
                  </div>
                </div>
              </div>
            </div>
          </section>

          <!-- TAB 3: 版本对比与 AI 审析 -->
          <section class="rw-page" data-page="diff">
            <div class="rw-easy-banner rw-easy-only">
              <span>当前处于「奶人模式」，为你展示初稿与重写版的逐字对比。想用 AI 盲审评析可切到高手模式。</span>
              <div class="rw-row">
                <button type="button" class="rw-btn rw-btn-sm" id="rw_easy_diff_back_btn">返回极简主页</button>
                <button type="button" class="rw-btn rw-btn-sm rw-btn-primary" id="rw_easy_diff_pro_btn">切到高手模式</button>
              </div>
            </div>
            <div class="rw-card">
              <div class="rw-row-between">
                <div class="rw-field rw-diff-floor-field">
                  <label for="rw_diff_floor">选择聊天楼层</label>
                  <select id="rw_diff_floor" class="rw-select"></select>
                </div>
                <div class="rw-row rw-diff-floor-actions">
                  <button type="button" class="rw-btn rw-btn-sm" id="rw_diff_refresh_btn">刷新楼层</button>
                  <button type="button" class="rw-btn rw-btn-sm" id="rw_diff_first_last_btn">初稿 vs 最新</button>
                  <button type="button" class="rw-btn rw-btn-sm" id="rw_diff_swap_btn">对调 A / B</button>
                </div>
              </div>

              <div class="rw-grid-2">
                <div class="rw-field">
                  <label for="rw_diff_base">基准稿（版本 A · 如初稿）</label>
                  <select id="rw_diff_base" class="rw-select"></select>
                </div>
                <div class="rw-field">
                  <label for="rw_diff_target">对比稿（版本 B · 如二版 / 三版）</label>
                  <select id="rw_diff_target" class="rw-select"></select>
                </div>
              </div>

              <div class="rw-row-between">
                <div class="rw-segmented" id="rw_diff_view_seg">
                  <button type="button" class="rw-seg-btn is-active" data-view="inline">合并高亮</button>
                  <button type="button" class="rw-seg-btn" data-view="split">双栏对照</button>
                </div>
                <div class="rw-row">
                  <label class="rw-chip-btn" style="display:inline-flex;align-items:center;gap:6px;">
                    <input type="checkbox" id="rw_diff_strip_analysis" checked />
                    <span>剥离 &lt;pre&gt;/思考标签只看正文</span>
                  </label>
                  <label class="rw-chip-btn" style="display:inline-flex;align-items:center;gap:6px;">
                    <input type="checkbox" id="rw_diff_fold_equal" />
                    <span>折叠未改动段落</span>
                  </label>
                </div>
              </div>

              <div class="rw-diff-stats" id="rw_diff_stats"></div>
              <div class="rw-diff-container" id="rw_diff_canvas"></div>

              <details class="rw-details" id="rw_diff_critique_box" style="display:none;">
                <summary>
                  <span id="rw_diff_critique_summary">查看本版关联的审稿意见 / 分析</span>
                  <span class="rw-pill rw-pill-info" id="rw_diff_critique_badge">审稿记录</span>
                </summary>
                <div class="rw-details-body">
                  <pre class="rw-pre" id="rw_diff_critique_text"></pre>
                </div>
              </details>
            </div>

            <!-- AI 深度对比评估 -->
            <div class="rw-card rw-pro-only">
              <div class="rw-card-head">
                <div>
                  <div class="rw-card-title">AI 深度对比评析（反位置偏见盲审）</div>
                  <div class="rw-card-desc">默认隐藏初稿/新版身份并随机打乱甲乙顺序，彻底杜绝 AI“无脑夸右边”的位置偏差；也支持双轮交换交叉验证或明牌核查修改意见。</div>
                </div>
                <span class="rw-pill rw-pill-info" id="rw_diff_ai_model_pill">分析模型</span>
              </div>

              <div class="rw-grid-2">
                <div class="rw-field">
                  <label for="rw_diff_ai_mode">评委评审模式</label>
                  <select id="rw_diff_ai_mode" class="rw-select">
                    <option value="blind">匿名随机盲评（推荐 · 隐藏版本身份并随机排布甲乙顺序）</option>
                    <option value="cross_blind">双轮交换交叉盲评（最严 · 正反互换跑 2 次，直接消除位置偏见并算均分）</option>
                    <option value="audit">修改意见落实核查（明牌对比，专门核对漏改与改坏处）</option>
                  </select>
                </div>
                <div class="rw-field">
                  <label for="rw_diff_ai_focus">本次评测侧重点（可选）</label>
                  <input type="text" id="rw_diff_ai_focus" class="rw-input" placeholder="例如：重点看人物台词是否自然、有没有过度描写细节、是否媚主角…" />
                </div>
              </div>

              <div class="rw-row">
                <button type="button" class="rw-btn rw-btn-primary" id="rw_diff_ai_run_btn">AI 深度对比这两版</button>
                <button type="button" class="rw-btn rw-btn-danger" id="rw_diff_ai_abort_btn" style="display:none;">中止分析</button>
                <button type="button" class="rw-btn rw-btn-ok" id="rw_diff_apply_advice_btn" style="display:none;">将下轮建议填入即时意见并再写一版</button>
                <button type="button" class="rw-btn" id="rw_diff_send_lab_btn" style="display:none;">带入提示词优化工坊 →</button>
              </div>

              <div id="rw_diff_ai_output">
                <div class="rw-empty">选好要对比的两版正文后，点击上方「AI 深度对比这两版」即可获得深度评析。</div>
              </div>
            </div>
          </section>

          <!-- TAB 4: 提示词迭代工坊 -->
          <section class="rw-page" data-page="promptlab">
            <div class="rw-card">
              <div class="rw-card-head">
                <div>
                  <div class="rw-card-title">基于对比发现 · AI 反哺优化重写提示词</div>
                  <div class="rw-card-desc">将版本对比中暴露的不足（或你的主观痛点）喂给 AI，精准修补修改意见条目或审稿系统提示词。</div>
                </div>
                <span class="rw-pill rw-pill-info" id="rw_lab_model_pill">优化模型</span>
              </div>

              <div class="rw-field">
                <label for="rw_lab_target">选择要改进的提示词目标</label>
                <select id="rw_lab_target" class="rw-select"></select>
              </div>

              <div class="rw-grid-2">
                <div class="rw-field">
                  <label for="rw_lab_report">版本对比发现的问题（可从对比页一键带入，也可手动粘贴）</label>
                  <textarea id="rw_lab_report" class="rw-textarea" rows="6" placeholder="在「版本对比 / AI审析」跑完对比后点“带入提示词优化工坊”会自动填充，也可直接粘贴对比发现…"></textarea>
                </div>
                <div class="rw-field">
                  <label for="rw_lab_complaints">你的额外吐槽 / 重点修正方向（可选）</label>
                  <textarea id="rw_lab_complaints" class="rw-textarea" rows="6" placeholder="例如：总是把台词改得太短太冷漠；还是反复出现喉结滚动、指节发白；希望能把心理活动写得更接地气…"></textarea>
                </div>
              </div>

              <details class="rw-details">
                <summary>
                  <span>查看当前目标提示词原文</span>
                  <span class="rw-pill" id="rw_lab_orig_chars">0 字</span>
                </summary>
                <div class="rw-details-body">
                  <pre class="rw-pre" id="rw_lab_orig_preview"></pre>
                </div>
              </details>

              <div class="rw-row">
                <button type="button" class="rw-btn rw-btn-primary" id="rw_lab_run_btn">AI 生成改进版提示词</button>
                <button type="button" class="rw-btn rw-btn-danger" id="rw_lab_abort_btn" style="display:none;">中止生成</button>
              </div>
            </div>

            <div class="rw-card" id="rw_lab_result_card" style="display:none;">
              <div class="rw-card-head">
                <div>
                  <div class="rw-card-title">优化方案与提示词 Diff 预览</div>
                  <div class="rw-card-desc">绿色为新增/补强规则，红色为删减/修正表述。满意后再点击采纳（覆盖前自动存快照可随时回滚）。</div>
                </div>
              </div>

              <div class="rw-md" id="rw_lab_diagnosis"></div>

              <div class="rw-field">
                <label>原提示词 vs 优化版提示词 · 逐字对比</label>
                <div class="rw-diff-container" id="rw_lab_diff_canvas" style="max-height:320px;"></div>
              </div>

              <div class="rw-field">
                <label for="rw_lab_opt_editor">优化版提示词全文（采纳前可直接手工微调）</label>
                <textarea id="rw_lab_opt_editor" class="rw-textarea" rows="10"></textarea>
              </div>

              <div class="rw-row">
                <button type="button" class="rw-btn rw-btn-primary" id="rw_lab_apply_overwrite_btn">覆盖更新原目标（自动备份快照）</button>
                <button type="button" class="rw-btn rw-btn-ok" id="rw_lab_apply_new_btn">另存为新意见条目并启用</button>
                <button type="button" class="rw-btn" id="rw_lab_copy_btn">复制全文</button>
              </div>
            </div>

            <div class="rw-card">
              <div class="rw-card-head">
                <div>
                  <div class="rw-card-title">提示词历史快照（随时回滚）</div>
                  <div class="rw-card-desc">每次通过工坊覆盖提示词前都会自动留档，可一键还原。</div>
                </div>
              </div>
              <div id="rw_lab_snapshots"></div>
            </div>
          </section>

          <!-- TAB 5: 修改意见仓库 -->
          <section class="rw-page" data-page="library">
            <div class="rw-card" style="padding:12px 16px; gap:8px;">
              <div class="rw-row-between">
                <div class="rw-segmented" id="rw_lib_scope_seg">
                  <button type="button" class="rw-seg-btn is-active" data-lib-scope="unified">一体化重写库</button>
                  <button type="button" class="rw-seg-btn" data-lib-scope="dual">双模型审稿库</button>
                  <button type="button" class="rw-seg-btn" data-lib-scope="all">全部条目</button>
                </div>
                <div class="rw-row">
                  <span class="rw-pill rw-pill-info" id="rw_lib_active_mode_pill">当前流水线：一体化</span>
                  <button type="button" class="rw-btn rw-btn-sm" id="rw_lib_restore_btn" title="补全缺失的内置提示词套组，不会覆盖你已修改或新建的条目">补全内置套组</button>
                </div>
              </div>
              <div class="rw-card-desc" id="rw_lib_scope_hint">一体化重写库直接发给执笔重写模型；双模型审稿库专供阶段 1 独立审稿模型挑刺，两套库彼此隔离互不打架，也可将单条设为「两模式通用」。</div>
            </div>

            <div class="rw-lib-layout">
              <div class="rw-lib-list-panel">
                <div class="rw-lib-list-head">
                  <input type="search" id="rw_lib_search" class="rw-input" placeholder="搜索条目名称或内容…" />
                  <div class="rw-row">
                    <button type="button" class="rw-btn rw-btn-sm rw-btn-primary" id="rw_lib_add_btn">+ 新建</button>
                    <button type="button" class="rw-btn rw-btn-sm" id="rw_lib_import_btn">导入</button>
                    <button type="button" class="rw-btn rw-btn-sm" id="rw_lib_export_btn">导出</button>
                    <input type="file" id="rw_lib_import_file" accept=".json,application/json" style="display:none;" />
                  </div>
                </div>
                <div class="rw-lib-items" id="rw_lib_list"></div>
              </div>

              <div class="rw-card" id="rw_lib_editor_card" style="min-height:0;">
                <div class="rw-empty" id="rw_lib_empty_hint">请在左侧选择一个修改意见条目进行编辑，或点击「+ 新建」。</div>
                <div id="rw_lib_editor_body" style="display:none; flex-direction:column; gap:12px;">
                  <div class="rw-row-between">
                    <div class="rw-row">
                      <button type="button" class="rw-btn rw-btn-sm" id="rw_lib_up_btn">上移</button>
                      <button type="button" class="rw-btn rw-btn-sm" id="rw_lib_down_btn">下移</button>
                      <button type="button" class="rw-btn rw-btn-sm" id="rw_lib_dup_btn">复制</button>
                      <button type="button" class="rw-btn rw-btn-sm rw-btn-danger" id="rw_lib_del_btn">删除</button>
                    </div>
                    <span class="rw-pill" id="rw_lib_match_pill">状态</span>
                  </div>

                  <div class="rw-grid-3">
                    <div class="rw-field rw-span-2">
                      <label for="rw_lib_name">条目名称</label>
                      <input type="text" id="rw_lib_name" class="rw-input" />
                    </div>
                    <div class="rw-field">
                      <label for="rw_lib_order">组合序号（越小越靠前）</label>
                      <input type="number" id="rw_lib_order" class="rw-input" min="-9999" max="9999" />
                    </div>
                  </div>

                  <div class="rw-field">
                    <label for="rw_lib_scope">适用重写模式</label>
                    <select id="rw_lib_scope" class="rw-select">
                      <option value="unified">一体化模式专用（单模型重写，可含 &lt;pre&gt; 分析与出正文指令）</option>
                      <option value="dual">双模型审稿专用（发给独立审稿模型，只做诊断批注不代写正文）</option>
                      <option value="both">两模式通用（例如角色专属人设补充、世界观避雷）</option>
                    </select>
                  </div>

                  <div class="rw-grid-2">
                    ${makeSwitchRow('rw_lib_enabled', '启用本条目', '停用后不参与任何组合')}
                    ${makeSwitchRow('rw_lib_always', '全局常驻生效', '关闭后仅在命中下方绑定的预设或角色时生效')}
                  </div>

                  <div id="rw_lib_bindings_wrap" style="display:flex; flex-direction:column; gap:10px;">
                    <div class="rw-field">
                      <label for="rw_lib_match_mode">绑定命中规则</label>
                      <select id="rw_lib_match_mode" class="rw-select">
                        <option value="any">任一命中（命中任意已绑定预设或角色即生效）</option>
                        <option value="all">同时命中（已绑定的预设与角色须同时匹配）</option>
                      </select>
                    </div>
                    <div class="rw-grid-2">
                      <div class="rw-field">
                        <label>绑定写作预设</label>
                        <div class="rw-input-group">
                          <select id="rw_lib_preset_select" class="rw-select"></select>
                          <button type="button" class="rw-btn rw-btn-sm" id="rw_lib_add_preset_btn">添加</button>
                        </div>
                        <div class="rw-chips-box" id="rw_lib_preset_chips"></div>
                      </div>
                      <div class="rw-field">
                        <label>绑定角色卡</label>
                        <div class="rw-input-group">
                          <select id="rw_lib_char_select" class="rw-select"></select>
                          <button type="button" class="rw-btn rw-btn-sm" id="rw_lib_add_char_btn">添加</button>
                        </div>
                        <div class="rw-chips-box" id="rw_lib_char_chips"></div>
                      </div>
                    </div>
                  </div>

                  <div class="rw-field">
                    <div class="rw-row-between">
                      <label for="rw_lib_content">修改意见正文内容</label>
                      <span class="rw-ver-tag" id="rw_lib_char_count">0 字</span>
                    </div>
                    <textarea id="rw_lib_content" class="rw-textarea" rows="11"></textarea>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <!-- TAB 6: 审校历史与外观 -->
          <section class="rw-page" data-page="history">
            <div class="rw-card">
              <div class="rw-card-head">
                <div>
                  <div class="rw-card-title">界面外观与悬浮球入口</div>
                  <div class="rw-card-desc">采用墨韵校样独立 Shadow DOM 工作台，彻底不占酒馆扩展抽屉空间；也可随时用 /rewrite 命令唤起。</div>
                </div>
                <div class="rw-row">
                  <button type="button" class="rw-btn rw-btn-sm rw-btn-primary" id="rw_ui_update_btn">检查并一键更新</button>
                  <button type="button" class="rw-btn rw-btn-sm" id="rw_ui_reset_orb_btn">重置悬浮球位置</button>
                </div>
              </div>
              <div class="rw-field">
                <label for="rw_ui_theme">工作台校样主题</label>
                <select id="rw_ui_theme" class="rw-select">
                  <option value="ink">墨韵夜校 · Editorial Ink（深暖炭黑 × 朱砂印红 × 松烟青）</option>
                  <option value="ivory">宣纸清样 · Ivory Proof（月白宣纸 × 墨黑 × 朱砂批注）</option>
                </select>
              </div>
              <div class="rw-field">
                <label for="rw_ui_chat_bar_mode">聊天消息底部工具栏显示</label>
                <select id="rw_ui_chat_bar_mode" class="rw-select">
                  <option value="expanded">完整展开（默认 · 消息底部显示全部重写按钮）</option>
                  <option value="collapsed">折叠收纳（仅留极简「校」胶囊，点一下展开）</option>
                  <option value="hidden">完全隐藏（消息底部零占位，从悬浮球 / 扩展菜单进入）</option>
                </select>
              </div>
              ${makeSwitchRow('rw_ui_orb', '显示可自由拖动的「校」印悬浮球（推荐）', '按住可拖动到屏幕任意位置并自动记忆坐标，轻点打开工作台')}
              ${makeSwitchRow('rw_ui_beautify_pre', '内置美化 <pre> 重写规划折叠卡（推荐，无需额外正则）', '直接把正文里的 <pre> 规划块折叠成「墨韵校样」卡片，自动从绘绘绘绘草稿本等预设折叠卡中剥离，不吞正文、全历史楼层生效')}
              ${makeSwitchRow('rw_ui_topbar', '同时在酒馆顶部设置栏显示羽毛笔图标（可选）', '默认关闭，开启后也可从顶栏打开工作台')}
              ${makeSwitchRow('rw_ui_auto_update', '启动时自动静默检测 GitHub 新版本', '检测到新版本时会在工作台顶栏与悬浮球右上角亮起红点提醒')}
            </div>

            <div class="rw-card">
              <div class="rw-card-head">
                <div>
                  <div class="rw-card-title">当前聊天的审校与重写记录</div>
                  <div class="rw-card-desc">每次同楼重写都会归档所用模式、模型、耗时与独立审稿模型的批注，随时可回看或跳转对比。</div>
                </div>
                <button type="button" class="rw-btn rw-btn-sm" id="rw_hist_refresh_btn">刷新记录</button>
              </div>
              <details class="rw-details" id="rw_hist_drafts">
                <summary>恢复已删除的初稿</summary>
                <div class="rw-details-body"></div>
              </details>
              <div id="rw_hist_list"></div>
            </div>
          </section>
        </main>
    </div>
  </div>

  <div id="rw_dialog_host"></div>
</div>`;
}

export function createWorkbenchUI({
    getSettings,
    saveSettings,
    getView,
    getMvuExtraStatus,
    getDatabaseUpdateStatus,
    getStoryOracleStatus,
    getMultiVersionFloors,
    getRevisionHistory,
    getDeletedDrafts = () => [],
    onRestoreDraft,
    readDiagnostics,
    onDiagnosticError,
    savePromptSnapshot,
    restorePromptSnapshot,
    onVersions,
    onRewrite,
    onReuseCritiqueRewrite,
    onSaveCritiqueEdit,
    onClearSavedCritique,
    onCancelJob,
    onApplyQuickAndRewrite,
    onJump,
    getRouting,
    onRoute,
    getPresetRouting,
    onPresetRoute,
    onRefreshModels,
    onAuto,
    onQuickChange,
    onLibraryChange,
    onRestoreBuiltins,
    onMutation,
    getDefaults,
}) {
    let shadowRoot = null;
    let isOpen = false;
    let activeTab = 'overview';
    let diagnosticRead = 0;
    let diagnosticText = '';
    let disposed = false;
    let rewriterOperations = new AbortController();
    let displayedApiId = '';
    function resetRewriterOperations() {
        rewriterOperations.abort();
        rewriterOperations = new AbortController();
        const input = q('rw_rewriter_api_key');
        if (input) input.type = 'password';
        const button = q('rw_rewriter_custom_key_vis');
        if (button) button.innerHTML = ICONS.eye;
    }
    let pressedOnOverlay = false;
    let activeDialogCancel = null;

    let topbarTimer = null;
    let menuTimer = null;
    let updateTimer = null;
    let escHandler = null;
    let orbResizeHandler = null;
    let observer = null;
    let latestRemoteVersion = '';
    let updateCheckDone = false;
    let chatResizeObserver = null;
    let bar = null;
    let shown = null;
    let clock = null;
    let poll = null;
    let frame = null;
    let inlineNetworkLabel = null;
    let wasBusy = false;
    let tempExpandedFloorKey = '';

    // Diff & AI Analyzer state
    let diffState = {
        floorIndex: null,
        baseSwipe: 0,
        targetSwipe: 1,
        viewMode: 'inline',
        stripAnalysis: true,
        foldUnchanged: false,
        lastDiff: null,
        lastReport: null,
        lastDigest: '',
        aiAbort: null,
    };

    // Prompt Lab state
    let labState = {
        targetKey: '',
        optimizedText: '',
        diagnosis: '',
        originalText: '',
        abort: null,
    };

    // Library editor state
    let selectedLibId = '';
    let lastRenderedLibId = '';
    let libScopeFilter = null; // null => auto-follow current pipelineMode

    const q = id => shadowRoot?.getElementById(id) ?? shadowRoot?.host.children.namedItem(id) ?? null;

    function isFocusedEditable(el) {
        if (!el) return false;
        const isText = el instanceof HTMLTextAreaElement
            || (el instanceof HTMLInputElement && !['checkbox', 'radio', 'button', 'submit', 'file'].includes(el.type));
        return isText && (shadowRoot?.activeElement === el || document.activeElement === el);
    }

    function setInputValueSafe(id, val, { force = false } = {}) {
        const el = q(id);
        if (!el) return;
        if (!force && isFocusedEditable(el)) return;
        const next = String(val ?? '');
        if (el.value !== next) el.value = next;
    }

    function setSelectOptionsIfChanged(selectEl, html, value) {
        if (!selectEl) return;
        if (selectEl.dataset.optSig !== html) {
            selectEl.innerHTML = html;
            selectEl.dataset.optSig = html;
        }
        const next = String(value ?? '');
        if (selectEl.value !== next) selectEl.value = next;
    }

    function applyTheme(themeId) {
        const theme = THEMES.find(t => t.id === themeId) || THEMES[0];
        const root = q('rw_root');
        if (root) root.dataset.theme = theme.id;
        const btn = q('rw_theme_btn');
        if (btn) btn.textContent = theme.label;
        const sel = q('rw_ui_theme');
        if (sel && sel.value !== theme.id) sel.value = theme.id;
    }

    function applyExperienceMode(mode) {
        const exp = normalizeExperienceMode(mode);
        const root = q('rw_root');
        if (root) root.dataset.exp = exp;
        const isEasy = exp === 'easy';

        q('rw_exp_switch')?.querySelectorAll('.rw-exp-btn').forEach(btn => {
            btn.classList.toggle('is-active', btn.dataset.expMode === exp);
        });

        const ovLabel = q('rw_tab_label_overview');
        if (ovLabel) ovLabel.textContent = isEasy ? '极简主页' : '工作室概览';
        const modLabel = q('rw_tab_label_models');
        if (modLabel) modLabel.textContent = isEasy ? '配置 API' : '流水线与模型';

        const sub = q('rw_stage_sub');
        const meta = TAB_META[activeTab] || TAB_META.overview;
        if (sub) sub.textContent = isEasy ? (meta.easySub || meta.sub) : meta.sub;
    }

    function isMobileViewport() {
        const vw = window.visualViewport?.width || window.innerWidth || 1024;
        const vh = window.visualViewport?.height || window.innerHeight || 768;
        return vw <= 820 || vh <= 540;
    }

    function syncVisualViewportVars() {
        const root = q('rw_root');
        if (!root) return;
        const hasDialog = Boolean(q('rw_dialog_host')?.children.length);
        if (isMobileViewport() && (isOpen || hasDialog) && window.visualViewport?.height) {
            root.style.setProperty('--rw-vvh', `${Math.round(window.visualViewport.height)}px`);
        } else {
            root.style.removeProperty('--rw-vvh');
        }
    }

    function switchTab(tab) {
        if (!TAB_META[tab]) tab = 'overview';
        if (activeTab === 'models' && tab !== activeTab) dismissRouteDropdown();
        const exp = normalizeExperienceMode(getSettings().ui?.experienceMode);
        if (exp === 'easy' && ['promptlab', 'library', 'history'].includes(tab)) {
            tab = 'overview';
        }
        activeTab = tab;
        shadowRoot?.querySelectorAll('.rw-nav-pill').forEach(btn => {
            btn.classList.toggle('is-active', btn.dataset.tab === tab);
        });
        shadowRoot?.querySelectorAll('.rw-page').forEach(page => {
            page.classList.toggle('is-active', page.dataset.page === tab);
        });
        const nav = q('rw_nav');
        const activePill = nav?.querySelector(`.rw-nav-pill[data-tab="${tab}"]`);
        if (nav && activePill && nav.scrollWidth > nav.clientWidth + 2 && typeof nav.scrollTo === 'function') {
            const targetLeft = activePill.offsetLeft - (nav.clientWidth - activePill.offsetWidth) / 2;
            nav.scrollTo({ left: Math.max(0, targetLeft), behavior: 'smooth' });
        }
        const sub = q('rw_stage_sub');
        if (sub) {
            const meta = TAB_META[tab];
            sub.textContent = exp === 'easy' ? (meta.easySub || meta.sub) : meta.sub;
        }

        if (tab === 'overview') renderOverview();
        else if (tab === 'models') renderModelsTab();
        else if (tab === 'diff') renderDiffTab();
        else if (tab === 'promptlab') renderPromptLabTab();
        else if (tab === 'library') renderLibraryTab();
        else if (tab === 'history') renderHistoryTab();
    }

    function openWorkbench(tab = null, opts = {}) {
        ensureShadowWorkbench();
        const exp = normalizeExperienceMode(getSettings().ui?.experienceMode);
        if (tab) {
            activeTab = tab;
        } else if (exp === 'easy' && !['overview', 'models'].includes(activeTab)) {
            activeTab = 'overview';
        }
        if (opts.floorIndex != null) {
            diffState.floorIndex = opts.floorIndex;
            diffState.baseSwipe = opts.baseSwipe ?? 0;
            diffState.targetSwipe = opts.targetSwipe ?? null;
        }
        isOpen = true;
        shadowRoot.host.setAttribute('data-workbench-open', '');
        syncVisualViewportVars();
        const overlay = q('rw_overlay');
        if (overlay) {
            overlay.style.visibility = '';
            overlay.style.pointerEvents = '';
            overlay.classList.add('is-open');
        }
        sync();
        switchTab(activeTab);
    }

    function dismissRouteDropdown() {
        const host = shadowRoot?.host;
        if (!host) return;
        // A native picker can outlive a hidden overlay. Reattaching the same
        // control closes it without losing its options, value or listeners.
        const open = CSS.supports('selector(:open)') && host.querySelector('select.rw-route-select:open');
        if (open) {
            host.append(open);
            return open;
        }
        // 千机伞 owns a document-level popup. Use its backdrop handler so it
        // also removes its scroll listeners, and leave other plugins' menus alone.
        const popup = document.getElementById('gr-global-dropdown-container');
        const label = popup?.getAttribute('aria-label');
        if (!label) return;
        const owner = [...host.children].find(el =>
            el.matches('select.rw-route-select') && el.getAttribute('aria-label') === label);
        if (!owner) return;
        popup.dispatchEvent(new MouseEvent('mousedown', { cancelable: true }));
        if (!popup.isConnected) return owner;
    }

    function closeWorkbench() {
        dismissRouteDropdown();
        for (const id of ['rw_easy_drafts', 'rw_hist_drafts']) {
            const drafts = q(id);
            if (drafts) drafts.open = false;
        }
        isOpen = false;
        shadowRoot?.host.removeAttribute('data-workbench-open');
        setDiagnosticsOpen(false);
        syncVisualViewportVars();
        const overlay = q('rw_overlay');
        if (overlay) {
            overlay.classList.remove('is-open');
            setTimeout(() => {
                if (!isOpen && overlay) {
                    overlay.style.visibility = 'hidden';
                    overlay.style.pointerEvents = 'none';
                }
            }, 220);
        }
    }

    function cancelActiveDialog() {
        closeDialog({ invokeCancel: true });
    }

    function closeDialog({ invokeCancel = false } = {}) {
        const cancel = activeDialogCancel;
        activeDialogCancel = null;
        const host = q('rw_dialog_host');
        if (host) host.innerHTML = '';
        syncVisualViewportVars();
        if (invokeCancel && cancel) {
            try { cancel(); } catch {}
        }
    }

    function openDialog(title, bodyHtml, buttons = [], { onCancel = null } = {}) {
        ensureShadowWorkbench();
        if (activeDialogCancel) {
            const prevCancel = activeDialogCancel;
            activeDialogCancel = null;
            try { prevCancel(); } catch {}
        }
        const host = q('rw_dialog_host');
        if (!host) return;
        activeDialogCancel = typeof onCancel === 'function' ? onCancel : null;
        host.innerHTML = `
          <div class="rw-dialog-backdrop" id="rw_dialog_backdrop">
            <div class="rw-dialog" role="dialog" aria-modal="true">
              <div class="rw-dialog-head">
                <span>${escapeHtml(title)}</span>
                <button type="button" class="rw-icon-btn rw-dialog-close" id="rw_dialog_x">${ICONS.close}</button>
              </div>
              <div class="rw-dialog-body">${bodyHtml}</div>
              <div class="rw-dialog-foot" id="rw_dialog_foot"></div>
            </div>
          </div>`;
        syncVisualViewportVars();
        const foot = q('rw_dialog_foot');
        const cancelAction = buttons.find(b => b.isCancel)?.onClick ?? closeDialog;
        q('rw_dialog_x')?.addEventListener('click', () => cancelAction());
        for (const def of buttons) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `rw-btn ${def.className || ''}`.trim();
            btn.textContent = def.label;
            btn.addEventListener('click', () => def.onClick?.());
            foot?.appendChild(btn);
        }
    }

    /**
     * Interactive review modal used in dual-model mode when `reviewBeforeRewrite` is enabled.
     */
    function confirmCritique({ critique, modelLabel, elapsedMs, draftText, canSaveOnly = true }) {
        return new Promise(resolve => {
            let settled = false;
            const finish = res => {
                if (settled) return;
                settled = true;
                closeDialog();
                resolve(res);
            };
            const body = `
              <div class="rw-row-between">
                <span class="rw-pill rw-pill-accent">审稿模型：${escapeHtml(modelLabel || '独立审稿')}</span>
                <span class="rw-pill">审稿耗时 ${escapeHtml(formatDuration(elapsedMs))}</span>
              </div>
              <div class="rw-card-desc">你可以直接删改下方审稿意见，点击「按此意见开始重写」后将交给阶段 2 重写模型执行同楼重写。</div>
              <textarea id="rw_confirm_critique_ta" class="rw-textarea" rows="13">${escapeHtml(critique)}</textarea>
              <details class="rw-details">
                <summary><span>展开对照原初稿</span><span class="rw-pill">${String(draftText || '').length} 字</span></summary>
                <div class="rw-details-body"><pre class="rw-pre">${escapeHtml(draftText || '')}</pre></div>
              </details>`;
            const buttons = [
                { label: '取消本次重写', isCancel: true, onClick: () => finish({ confirmed: false }) },
            ];
            if (canSaveOnly) {
                buttons.push({
                    label: '仅保存审稿，稍后重写',
                    onClick: () => {
                        const text = q('rw_confirm_critique_ta')?.value ?? critique;
                        finish({ confirmed: false, savedOnly: true, critique: text });
                    },
                });
            }
            buttons.push({
                label: '按此意见开始重写',
                className: 'rw-btn-primary',
                onClick: () => {
                    const text = q('rw_confirm_critique_ta')?.value ?? critique;
                    finish({ confirmed: true, critique: text });
                },
            });
            openDialog('独立审稿意见确认（阶段 1 → 阶段 2）', body, buttons, {
                onCancel: () => finish({ confirmed: false }),
            });
        });
    }

    function openSavedCritiqueDialog(reply = null, saved = null) {
        const v = getView();
        const targetReply = reply || v.reply;
        const entry = saved || v.savedCritique;
        if (!targetReply || !entry) {
            globalThis.toastr?.info('当前回复暂无已保存的独立审稿意见。');
            return;
        }
        const failPill = entry.stage2Failed
            ? `<span class="rw-pill rw-pill-danger">上次阶段 2 未完成：${escapeHtml(entry.lastError || '请求失败')}</span>`
            : '<span class="rw-pill rw-pill-ok">已暂存，可直接跳过第一轮审稿</span>';
        const body = `
          <div class="rw-row">
            ${failPill}
            <span class="rw-pill rw-pill-info">审稿模型：${escapeHtml(entry.criticModel || '独立审稿')}</span>
            ${entry.savedAt ? `<span class="rw-pill">保存于 ${escapeHtml(formatTimeShort(entry.savedAt))}</span>` : ''}
          </div>
          <div class="rw-card-desc">你可以直接编辑下方已保存的审稿意见；点击「直接执行阶段 2 重写」将跳过独立审稿模型，直接用这份意见调用重写模型。</div>
          <textarea id="rw_saved_critique_ta" class="rw-textarea" rows="13">${escapeHtml(entry.critique || '')}</textarea>
          <details class="rw-details">
            <summary><span>展开对照当前待重写稿件</span><span class="rw-pill">${String(targetReply.text || '').length} 字</span></summary>
            <div class="rw-details-body"><pre class="rw-pre">${escapeHtml(targetReply.text || '')}</pre></div>
          </details>`;
        openDialog(`已保存的独立审稿意见（楼层 #${targetReply.index} · 第 ${(targetReply.swipeId ?? 0) + 1} 版）`, body, [
            {
                label: '清除已存审稿',
                className: 'rw-btn-danger',
                onClick: () => {
                    onClearSavedCritique?.(targetReply);
                    closeDialog();
                    globalThis.toastr?.info('已清除本稿暂存的审稿意见。');
                },
            },
            {
                label: '关闭',
                isCancel: true,
                onClick: () => closeDialog(),
            },
            {
                label: '仅保存修改',
                onClick: () => {
                    const edited = (q('rw_saved_critique_ta')?.value || '').trim();
                    if (!edited) {
                        globalThis.toastr?.warning('审稿意见不能为空。');
                        return;
                    }
                    onSaveCritiqueEdit?.(targetReply, edited);
                    closeDialog();
                    globalThis.toastr?.success('已更新暂存的审稿意见。');
                },
            },
            {
                label: '直接执行阶段 2 重写',
                className: 'rw-btn-primary',
                onClick: () => {
                    const edited = (q('rw_saved_critique_ta')?.value || '').trim();
                    if (!edited) {
                        globalThis.toastr?.warning('审稿意见不能为空。');
                        return;
                    }
                    closeDialog();
                    closeWorkbench();
                    void onReuseCritiqueRewrite?.(targetReply, edited);
                },
            },
        ]);
    }

    // ========== TAB 1: OVERVIEW ==========
    function renderOverview() {
        const cfg = getSettings();
        const v = getView();
        const route = getRouting();
        const presetRoute = getPresetRouting?.() || { label: '沿用正文当前预设', selected: '', missing: false, active: false, error: '' };
        const isDual = cfg.pipelineMode === 'dual';

        const statMode = q('rw_stat_mode');
        if (statMode) statMode.textContent = isDual ? '双模型分离（独立审稿 → 重写）' : '一体化模式（单模型直改）';
        const statCritic = q('rw_stat_critic');
        if (statCritic) statCritic.textContent = isDual ? describeAuxConfig(cfg.critic) : '未启用（当前为一体化模式）';
        const statRewriter = q('rw_stat_rewriter');
        if (statRewriter) {
            const modelPart = route.error || `${route.label} · ${route.model || '默认模型'}`;
            statRewriter.textContent = presetRoute.selected ? `${modelPart} ｜ 预设：${presetRoute.label}` : modelPart;
        }

        const statusLine = q('rw_ov_status_line');
        if (statusLine) statusLine.textContent = `当前状态：${v.status}`;

        const compatBox = q('rw_ov_compat_pills');
        const soStatus = getStoryOracleStatus?.() || { loaded: false, state: 'no_so', autoDiagnoseEnabled: false, message: '' };
        if (compatBox) {
            const eco = detectEcosystemCompat();
            const rwpStatus = summarizeRewriterPromptStatus(cfg, cfg.pipelineMode);
            const soPillTone = soStatus.loaded
                ? (cfg.deferStoryOracleDiagnose && soStatus.state === 'need_enable_auto' ? 'rw-pill-danger' : 'rw-pill-ok')
                : '';
            const soPillText = !soStatus.loaded
                ? '故事神谕：未检测到'
                : (cfg.deferStoryOracleDiagnose
                    ? (soStatus.state === 'ready' ? '故事神谕：仅二版诊断' : '故事神谕：待开自动诊断')
                    : '故事神谕：已连接');
            const tags = [
                `<span class="rw-pill ${eco.mvu ? 'rw-pill-ok' : ''}">MVU 变量：${eco.mvu ? '已连接' : '未启用'}</span>`,
                `<span class="rw-pill ${eco.baibai ? 'rw-pill-ok' : ''}">柏宝书：${eco.baibai ? '已连接' : '未检测到'}</span>`,
                `<span class="rw-pill ${eco.qqj ? 'rw-pill-ok' : ''}">千千结：${eco.qqj ? '已连接' : '未检测到'}</span>`,
                `<span class="rw-pill ${eco.acu ? 'rw-pill-ok' : ''}">数据库：${eco.acu ? '已连接' : '未检测到'}</span>`,
                `<span class="rw-pill ${soPillTone}">${soPillText}</span>`,
            ];
            if (presetRoute.selected) {
                const pTone = presetRoute.missing ? 'rw-pill-danger' : (presetRoute.active ? 'rw-pill-ok' : 'rw-pill-info');
                tags.push(`<span class="rw-pill ${pTone}">重写预设：${escapeHtml(presetRoute.label)}</span>`);
            }
            if (cfg.rewriterPrompt?.enabled) {
                tags.push(`<span class="rw-pill ${rwpStatus.pillTone || 'rw-pill-info'}">正文额外注入：${escapeHtml(rwpStatus.pillText)}</span>`);
            }
            compatBox.innerHTML = tags.join('');
        }

        const savedCard = q('rw_ov_saved_critique_card');
        if (savedCard) {
            const sc = isDual ? v.savedCritique : null;
            if (sc) {
                savedCard.style.display = '';
                const pillsEl = q('rw_ov_saved_critique_pills');
                if (pillsEl) {
                    pillsEl.innerHTML = [
                        sc.stage2Failed
                            ? `<span class="rw-pill rw-pill-danger">阶段 2 上次失败：${escapeHtml(sc.lastError || '可重试')}</span>`
                            : '<span class="rw-pill rw-pill-ok">可跳过阶段 1 直接重写</span>',
                        sc.criticModel ? `<span class="rw-pill rw-pill-info">${escapeHtml(sc.criticModel)}</span>` : '',
                        sc.savedAt ? `<span class="rw-pill">${escapeHtml(formatTimeShort(sc.savedAt))}</span>` : '',
                    ].filter(Boolean).join('');
                }
                const reuseBtn = q('rw_ov_reuse_btn');
                if (reuseBtn) {
                    reuseBtn.disabled = v.busy || v.waiting || !v.canRewrite;
                    reuseBtn.textContent = sc.stage2Failed ? '复用审稿 · 直接重试阶段 2 重写' : '跳过审稿 · 直接执行阶段 2 重写';
                }
                const charsEl = q('rw_ov_saved_critique_chars');
                if (charsEl) charsEl.textContent = `${(sc.critique || '').length} 字`;
                const prevEl = q('rw_ov_saved_critique_preview');
                if (prevEl) prevEl.textContent = sc.critique || '';
            } else {
                savedCard.style.display = 'none';
            }
        }

        const composed = composedFeedback(cfg, undefined, cfg.pipelineMode);
        const ctxDesc = q('rw_ov_context_desc');
        if (ctxDesc) {
            const p = composed.context.preset?.name || '未检测到预设';
            const c = composed.context.character?.name || '未进入单人角色聊';
            const libLabel = isDual ? '双模型审稿库' : '一体化重写库';
            ctxDesc.textContent = `当前读取：${libLabel} ｜ 写作预设：${p} ｜ 角色：${c} ｜ 共命中 ${composed.entries.length} 条意见`;
        }
        const pills = q('rw_ov_active_pills');
        if (pills) {
            pills.innerHTML = composed.entries.length
                ? composed.entries.map(e => `<span class="rw-pill rw-pill-accent">#${e.order} ${escapeHtml(e.name)}</span>`).join('')
                : '<span class="rw-pill rw-pill-danger">当前没有生效的修改意见条目</span>';
        }
        const preview = q('rw_ov_feedback_preview');
        if (preview) {
            preview.textContent = composed.text || '（无生效修改意见，请前往「修改意见仓库」启用至少一条条目）';
        }

        // Easy ("奶人") mode summary card sync
        const easyModePill = q('rw_easy_mode_pill');
        if (easyModePill) easyModePill.textContent = isDual ? '双模型（先审后写）' : '一体化（单模型）';
        q('rw_easy_mode_unified')?.classList.toggle('is-selected', !isDual);
        q('rw_easy_mode_dual')?.classList.toggle('is-selected', isDual);
        const easyCriticRow = q('rw_easy_critic_row');
        if (easyCriticRow) easyCriticRow.style.display = isDual ? '' : 'none';
        const easyCriticVal = q('rw_easy_critic_val');
        if (easyCriticVal) easyCriticVal.textContent = describeAuxConfig(cfg.critic);
        const easyRewriterVal = q('rw_easy_rewriter_val');
        if (easyRewriterVal) {
            easyRewriterVal.textContent = route.error || `${route.label} · ${route.model || '沿用主对话默认模型'}`;
        }
        const easyPresetVal = q('rw_easy_preset_val');
        if (easyPresetVal) {
            easyPresetVal.textContent = presetRoute.error || presetRoute.label;
        }
        const easyAuto = q('rw_easy_auto_toggle');
        if (easyAuto) easyAuto.checked = Boolean(cfg.auto);
        const easySkipCot = q('rw_easy_skip_cot_toggle');
        if (easySkipCot) easySkipCot.checked = Boolean(cfg.rewriterPrompt?.enabled);
        const easySoWrap = q('rw_easy_so_wrap');
        if (easySoWrap) easySoWrap.style.display = (soStatus.loaded || cfg.deferStoryOracleDiagnose) ? '' : 'none';
        const easySoToggle = q('rw_easy_so_toggle');
        if (easySoToggle) easySoToggle.checked = Boolean(cfg.deferStoryOracleDiagnose);
        const easyBarMode = q('rw_easy_chat_bar_mode');
        const barMode = normalizeChatBarMode(cfg.ui?.chatBarMode);
        if (easyBarMode && easyBarMode.value !== barMode) easyBarMode.value = barMode;
        const easyStatus = q('rw_easy_status_line');
        if (easyStatus) easyStatus.textContent = `当前状态：${v.status}`;
        const easyNoFb = q('rw_easy_no_feedback_warn');
        if (easyNoFb) easyNoFb.style.display = (!isDual && composed.entries.length === 0) ? 'flex' : 'none';
        const easyReuseBtn = q('rw_easy_reuse_btn');
        if (easyReuseBtn) {
            const sc = isDual ? v.savedCritique : null;
            easyReuseBtn.style.display = sc ? '' : 'none';
            easyReuseBtn.disabled = v.busy || v.waiting || !v.canRewrite;
            if (sc) {
                easyReuseBtn.textContent = sc.stage2Failed ? '复用审稿 · 直接重试重写' : '跳过审稿 · 直接执行重写';
            }
        }
    }

    // ========== TAB 2: MODELS & PIPELINE ==========
    function populateAuxProfileSelect(selectEl, currentId) {
        if (!selectEl) return;
        const profiles = listAuxConnectionProfiles();
        const html = `<option value="">-- 请选择酒馆连接配置 --</option>`
            + profiles.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}${p.model ? ` (${escapeHtml(p.model)})` : ''}</option>`).join('');
        setSelectOptionsIfChanged(selectEl, html, currentId || '');
    }

    function updateRewriterRouteHint(route = getRouting(), presetRoute = getPresetRouting?.()) {
        const rwHint = q('rw_rewriter_route_hint');
        if (!rwHint) return;
        const modelText = route.error
            ? `模型注意：${route.error}`
            : `当前重写解析目标：${route.label} · ${route.model || '默认模型'}（主对话 API：${route.mainSource || '未知'} / ${route.mainModel || '默认'}）`;
        const presetText = presetRoute
            ? (presetRoute.error
                ? ` ｜ 预设注意：${presetRoute.error}`
                : ` ｜ 对话补全预设：${presetRoute.label}`)
            : '';
        rwHint.textContent = `${modelText}${presetText}`;
    }

    function updateRewriterPromptStatusHeader(cfg = getSettings()) {
        const st = summarizeRewriterPromptStatus(cfg, cfg.pipelineMode);
        const pill = q('rw_rwprompt_status_pill');
        const desc = q('rw_rwprompt_status_desc');
        if (pill) {
            pill.className = `rw-pill${st.pillTone ? ` ${st.pillTone}` : ''}`;
            pill.textContent = st.pillText;
        }
        if (desc) desc.textContent = st.hint;
    }

    function renderRewriterPromptSection(cfg = getSettings(), { forceRebuild = false } = {}) {
        const rp = cfg.rewriterPrompt || { enabled: false, stripTrailingPrefill: false, entries: [] };
        const enEl = q('rw_rwprompt_enabled');
        if (enEl) enEl.checked = Boolean(rp.enabled);
        const stripEl = q('rw_rwprompt_strip_prefill');
        if (stripEl) stripEl.checked = Boolean(rp.stripTrailingPrefill);

        updateRewriterPromptStatusHeader(cfg);

        const listEl = q('rw_rwprompt_list');
        if (!listEl) return;

        const entries = Array.isArray(rp.entries) ? rp.entries : [];
        const sig = entries.map(e => e.id).join('|');
        const activeInside = Boolean(shadowRoot?.activeElement && listEl.contains(shadowRoot.activeElement));
        if (!forceRebuild && activeInside && listEl.dataset.sig === sig) {
            return;
        }

        if (forceRebuild || listEl.dataset.sig !== sig) {
            listEl.dataset.sig = sig;
            if (!entries.length) {
                listEl.innerHTML = '<div class="rw-empty">暂无重写额外注入条目。点击上方模板按钮或「+ 空白自定义条目」即可添加。</div>';
                return;
            }
            listEl.innerHTML = entries.map((entry, idx) => `
              <div class="rw-inj-item${entry.enabled ? '' : ' is-disabled'}" data-rwp-id="${escapeHtml(entry.id)}">
                <div class="rw-inj-head">
                  <label class="rw-switch" title="启用或停用本条注入提示词">
                    <input type="checkbox" data-rwp-field="enabled" ${entry.enabled ? 'checked' : ''} />
                    <span class="rw-switch-track"></span>
                  </label>
                  <input type="text" class="rw-input rw-inj-name" data-rwp-field="name" value="${escapeHtml(entry.name || '')}" placeholder="条目名称，例如：跳过原预设思维链" />
                  <div class="rw-row">
                    <button type="button" class="rw-btn rw-btn-sm" data-rwp-action="up" ${idx === 0 ? 'disabled' : ''}>上移</button>
                    <button type="button" class="rw-btn rw-btn-sm" data-rwp-action="down" ${idx === entries.length - 1 ? 'disabled' : ''}>下移</button>
                    <button type="button" class="rw-btn rw-btn-sm rw-btn-danger" data-rwp-action="delete">删除</button>
                  </div>
                </div>
                <div class="rw-grid-3">
                  <div class="rw-field">
                    <label>适用模式</label>
                    <select class="rw-select" data-rwp-field="scope">
                      <option value="both" ${entry.scope === 'both' ? 'selected' : ''}>一体化 + 双模型均生效</option>
                      <option value="dual" ${entry.scope === 'dual' ? 'selected' : ''}>仅双模型阶段 2 生效</option>
                      <option value="unified" ${entry.scope === 'unified' ? 'selected' : ''}>仅一体化模式生效</option>
                    </select>
                  </div>
                  <div class="rw-field">
                    <label>注入位置</label>
                    <select class="rw-select" data-rwp-field="position">
                      <option value="after_all" ${entry.position === 'after_all' ? 'selected' : ''}>最末尾追加（压制原预设思维链推荐）</option>
                      <option value="in_chat" ${entry.position === 'in_chat' ? 'selected' : ''}>对话内按深度注入（IN_CHAT）</option>
                      <option value="after_main" ${entry.position === 'after_main' ? 'selected' : ''}>主提示词之后（IN_PROMPT）</option>
                      <option value="before_main" ${entry.position === 'before_main' ? 'selected' : ''}>主提示词之前（BEFORE_PROMPT）</option>
                    </select>
                  </div>
                  <div class="rw-field">
                    <label>注入角色</label>
                    <select class="rw-select" data-rwp-field="role">
                      <option value="system" ${entry.role === 'system' ? 'selected' : ''}>system（指令权重最高·推荐）</option>
                      <option value="user" ${entry.role === 'user' ? 'selected' : ''}>user（作为用户补充指令）</option>
                      <option value="assistant" ${entry.role === 'assistant' ? 'selected' : ''}>assistant（可作重写预填）</option>
                    </select>
                  </div>
                </div>
                <div class="rw-field" data-rwp-depth-wrap style="${entry.position === 'in_chat' ? '' : 'display:none;'}">
                  <label>对话内注入深度（0 = 最新回复/修改意见处，数字越大越靠前）</label>
                  <input type="number" class="rw-input" data-rwp-field="depth" min="0" max="20" value="${Number(entry.depth) || 0}" />
                </div>
                <div class="rw-field">
                  <div class="rw-row-between">
                    <label>注入提示词内容（支持 {{user}} / {{char}} 等酒馆宏）</label>
                    <span class="rw-ver-tag" data-rwp-chars>${(entry.content || '').length} 字</span>
                  </div>
                  <textarea class="rw-textarea" rows="4" data-rwp-field="content" placeholder="输入要在重写阶段注入给正文模型的额外提示词，例如要求跳过原预设思维链…">${escapeHtml(entry.content || '')}</textarea>
                </div>
              </div>`).join('');
            return;
        }

        // In-place safe sync for non-focused controls when structure is unchanged
        for (const entry of entries) {
            const card = listEl.querySelector(`[data-rwp-id="${CSS.escape(entry.id)}"]`);
            if (!card) continue;
            card.classList.toggle('is-disabled', !entry.enabled);
            const chk = card.querySelector('[data-rwp-field="enabled"]');
            if (chk) chk.checked = Boolean(entry.enabled);
            const nameEl = card.querySelector('[data-rwp-field="name"]');
            if (nameEl && !isFocusedEditable(nameEl) && nameEl.value !== (entry.name || '')) nameEl.value = entry.name || '';
            const contentEl = card.querySelector('[data-rwp-field="content"]');
            if (contentEl && !isFocusedEditable(contentEl) && contentEl.value !== (entry.content || '')) contentEl.value = entry.content || '';
            const charsEl = card.querySelector('[data-rwp-chars]');
            if (charsEl) charsEl.textContent = `${(entry.content || '').length} 字`;
            const depthEl = card.querySelector('[data-rwp-field="depth"]');
            if (depthEl && !isFocusedEditable(depthEl) && depthEl.value !== String(Number(entry.depth) || 0)) depthEl.value = String(Number(entry.depth) || 0);
            const depthWrap = card.querySelector('[data-rwp-depth-wrap]');
            if (depthWrap) depthWrap.style.display = entry.position === 'in_chat' ? '' : 'none';
            for (const f of ['scope', 'position', 'role']) {
                const sel = card.querySelector(`[data-rwp-field="${f}"]`);
                if (sel && shadowRoot?.activeElement !== sel && sel.value !== entry[f]) sel.value = entry[f];
            }
        }
    }

    function renderRewriterModels(route, useApi) {
        const list = q('rw_rewriter_model_list');
        if (!list) return;
        const slot = useApi ? 'rw_rewriter_api_model' : 'rw_rewriter_model';
        if (list.slot !== slot) list.slot = slot;
        const current = q(list.slot).value.trim();
        const models = route.models || [];
        const empty = useApi
            ? (models.length || current ? '手动填写模型 ID' : '请点「刷新可用模型」或手填 ID')
            : '沿用所选配置的默认模型';
        const options = [`<option value="">${empty}</option>`];
        if (current && !models.some(m => m.id === current)) {
            options.push(`<option value="${escapeHtml(current)}">${escapeHtml(current)}</option>`);
        }
        for (const { id, label } of models) {
            const text = label && label !== id ? `${label}（${id}）` : id;
            options.push(`<option value="${escapeHtml(id)}">${escapeHtml(text)}</option>`);
        }
        setSelectOptionsIfChanged(list, options.join(''), current);
    }

    function renderModelsTab() {
        const cfg = getSettings();
        const isDual = cfg.pipelineMode === 'dual';
        const isEasy = normalizeExperienceMode(cfg.ui?.experienceMode) === 'easy';
        q('rw_mode_unified')?.classList.toggle('is-selected', !isDual);
        q('rw_mode_dual')?.classList.toggle('is-selected', isDual);
        const criticCard = q('rw_critic_card');
        if (criticCard) criticCard.style.display = (isEasy && !isDual) ? 'none' : '';

        // Critic config
        const c = cfg.critic;
        const cMode = q('rw_critic_api_mode');
        if (cMode) cMode.value = c.apiMode || 'connection_profile';
        populateAuxProfileSelect(q('rw_critic_profile_id'), c.profileId);

        const cProfileWrap = q('rw_critic_profile_wrap');
        const cCustomWrap = q('rw_critic_custom_wrap');
        if (cProfileWrap) cProfileWrap.style.display = c.apiMode === 'connection_profile' ? '' : 'none';
        if (cCustomWrap) cCustomWrap.style.display = c.apiMode === 'custom_openai' ? 'flex' : 'none';

        const setVal = (id, val) => setInputValueSafe(id, val);
        const setChk = (id, val) => { const el = q(id); if (el) el.checked = Boolean(val); };

        setVal('rw_critic_url', c.customApi?.url || '');
        setVal('rw_critic_key', c.customApi?.key || '');
        setVal('rw_critic_model', c.customApi?.model || '');
        setVal('rw_critic_effort', c.customApi?.reasoningEffort || '');
        setVal('rw_critic_temp', c.customApi?.temperature ?? 0.5);
        setVal('rw_critic_turns', c.contextTurns ?? 6);
        setVal('rw_critic_max_input', c.maxInputChars ?? 0);
        setVal('rw_critic_common_max', c.maxTokens ?? 8192);
        setVal('rw_critic_common_timeout', c.timeoutSec ?? 120);
        setVal('rw_critic_draft_delivery', c.draftDelivery || 'in_chat');
        setChk('rw_critic_cache', c.cacheCritique !== false);
        setChk('rw_critic_review_confirm', c.reviewBeforeRewrite);
        setChk('rw_critic_inc_card', c.includeCharCard !== false);
        setChk('rw_critic_inc_world', c.includeWorldInfo !== false);
        setChk('rw_critic_inc_memory', c.includeExternalMemory !== false);
        setChk('rw_critic_inc_mvu', c.includeMvuState !== false);
        setChk('rw_critic_inc_base', Boolean(c.includeBaseFeedbackInHandoff));
        setVal('rw_critic_sys_prompt', c.systemPrompt || '');
        setVal('rw_critic_handoff', c.handoffTemplate || '');

        // Rewriter routing
        const route = getRouting();
        const apiPreset = cfg.rewriterApiPresets.find(item => item.id === cfg.rewriterApiPresetId);
        if (displayedApiId !== cfg.rewriterApiPresetId) {
            displayedApiId = cfg.rewriterApiPresetId;
            resetRewriterOperations();
        }
        const apiSelect = q('rw_rewriter_api_preset');
        if (apiSelect) {
            const options = ['<option value="">使用下方酒馆连接配置</option>'];
            for (const item of cfg.rewriterApiPresets) {
                options.push(`<option value="${escapeHtml(item.id)}">${escapeHtml(item.name?.trim() || '插件 API 预设')}</option>`);
            }
            if (cfg.rewriterApiPresetId && !apiPreset) {
                options.push(`<option value="${escapeHtml(cfg.rewriterApiPresetId)}">预设已删除，请重新选择</option>`);
            }
            setSelectOptionsIfChanged(apiSelect, options.join(''), cfg.rewriterApiPresetId);
            q('rw_rewriter_api_fields').style.display = apiPreset ? '' : 'none';
            q('rw_rewriter_connection_fields').style.display = cfg.rewriterApiPresetId ? 'none' : '';
            q('rw_rewriter_api_remove').disabled = !apiPreset;
        }
        for (const field of API_PRESET_FIELDS) setVal(`rw_rewriter_api_${field}`, apiPreset?.[field] || '');
        q('rw_rewriter_test_btn').style.display = apiPreset ? '' : 'none';
        const rwProf = q('rw_rewriter_profile');
        if (rwProf) {
            const profHtml = `<option value="">沿用当前主对话 API</option>`
                + (route.profiles || []).map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.api)})</option>`).join('');
            setSelectOptionsIfChanged(rwProf, profHtml, cfg.profileId || '');
        }
        setVal('rw_rewriter_model', cfg.model || '');
        renderRewriterModels(route, Boolean(apiPreset));
        const presetRoute = getPresetRouting?.() || { presets: [], currentPreset: '', selected: '', promptsOnly: false, missing: false, label: '沿用正文当前预设', error: '' };
        const rwPresetSel = q('rw_rewriter_preset');
        if (rwPresetSel) {
            const curHint = presetRoute.currentPreset ? `（当前：${presetRoute.currentPreset}）` : '';
            const opts = [`<option value="">沿用正文当前对话补全预设${escapeHtml(curHint)}</option>`];
            for (const name of presetRoute.presets || []) {
                const tag = name === presetRoute.currentPreset ? '（当前正文）' : '';
                opts.push(`<option value="${escapeHtml(name)}">${escapeHtml(name)}${tag}</option>`);
            }
            if (presetRoute.selected && !(presetRoute.presets || []).includes(presetRoute.selected)) {
                opts.push(`<option value="${escapeHtml(presetRoute.selected)}">${escapeHtml(presetRoute.selected)}（已删除，请重选）</option>`);
            }
            setSelectOptionsIfChanged(rwPresetSel, opts.join(''), cfg.rewriterPreset || '');
        }
        setChk('rw_rewriter_preset_prompts_only', Boolean(cfg.rewriterPresetPromptsOnly));
        updateRewriterRouteHint(route, presetRoute);
        renderRewriterPromptSection(cfg);

        // Deferred MVU extra-model parsing card
        const deferOn = Boolean(cfg.deferMvuExtraAnalysis);
        setChk('rw_defer_mvu_extra', deferOn);
        const mvuPill = q('rw_defer_mvu_status_pill');
        const mvuDesc = q('rw_defer_mvu_status_desc');
        if (mvuPill && mvuDesc) {
            const st = getMvuExtraStatus?.() || { state: 'no_mvu', message: '未检测到 MVU 框架' };
            if (!deferOn) {
                mvuPill.className = 'rw-pill';
                mvuPill.textContent = st.isExtraMode ? '未开启（当前将按 MVU 原时序解析）' : '未开启';
                mvuDesc.textContent = st.isExtraMode
                    ? '检测到你当前使用 MVU「额外模型解析」：如需首稿不触发 MVU、仅在重写后解析一次，请打开上方开关并关闭 MVU 的「启用自动请求」。'
                    : '使用 MVU「随AI输出」或未启用 MVU 时保持关闭即可。';
            } else if (st.state === 'ready') {
                mvuPill.className = 'rw-pill rw-pill-ok';
                mvuPill.textContent = '已就绪 · 重写后自动解析';
                mvuDesc.textContent = st.message;
            } else if (st.state === 'need_disable_auto') {
                mvuPill.className = 'rw-pill rw-pill-danger';
                mvuPill.textContent = '待关闭 MVU「启用自动请求」';
                mvuDesc.textContent = st.message;
            } else {
                mvuPill.className = 'rw-pill rw-pill-info';
                mvuPill.textContent = st.state === 'inline_mode' ? '自动待机（随正文模式）' : '自动待机';
                mvuDesc.textContent = st.message;
            }
        }

        // Deferred database update card
        const deferDbOn = Boolean(cfg.deferDatabaseUpdate);
        setChk('rw_defer_db_update', deferDbOn);
        const dbPill = q('rw_defer_db_status_pill');
        const dbDesc = q('rw_defer_db_status_desc');
        if (dbPill && dbDesc) {
            const dst = getDatabaseUpdateStatus?.() || { state: 'no_db', message: '未检测到数据库插件（AutoCardUpdaterAPI）' };
            if (!deferDbOn) {
                dbPill.className = 'rw-pill';
                dbPill.textContent = dst.hasTriggerApi ? '未开启（已检测到数据库）' : '未开启';
                dbDesc.textContent = dst.hasTriggerApi
                    ? '检测到数据库插件：如需「初版跳过 → 重写完自动填表」，请打开上方开关并在数据库面板关闭「自动更新」。'
                    : '未安装或未启用数据库插件时保持关闭即可。';
            } else if (dst.state === 'ready') {
                dbPill.className = 'rw-pill rw-pill-ok';
                dbPill.textContent = '已就绪 · 重写后自动填表';
                dbDesc.textContent = dst.message;
            } else if (dst.state === 'need_disable_auto') {
                dbPill.className = 'rw-pill rw-pill-danger';
                dbPill.textContent = '待关闭数据库「自动更新」';
                dbDesc.textContent = dst.message;
            } else if (dst.state === 'ready_remind') {
                dbPill.className = 'rw-pill rw-pill-ok';
                dbPill.textContent = '已连接 · 请确认已关自动更新';
                dbDesc.textContent = dst.message;
            } else {
                dbPill.className = 'rw-pill rw-pill-info';
                dbPill.textContent = '自动待机';
                dbDesc.textContent = dst.message;
            }
        }

        // Deferred Story Oracle auto-diagnose card
        const deferSoOn = Boolean(cfg.deferStoryOracleDiagnose);
        setChk('rw_defer_so_diagnose', deferSoOn);
        const soPill = q('rw_defer_so_status_pill');
        const soDesc = q('rw_defer_so_status_desc');
        if (soPill && soDesc) {
            const sst = getStoryOracleStatus?.() || { loaded: false, state: 'no_so', autoDiagnoseEnabled: false, message: '未检测到故事神谕插件' };
            if (!deferSoOn) {
                soPill.className = 'rw-pill';
                soPill.textContent = sst.loaded ? '未开启（已检测到故事神谕）' : '未开启';
                soDesc.textContent = sst.loaded
                    ? '检测到故事神谕：如需「出初稿不诊断、只在重写二版出稿时自动诊断」，请打开上方开关（并保持故事神谕内勾选「每条新回复自动诊断」）。'
                    : '未安装或未启用故事神谕插件时保持关闭即可。';
            } else if (sst.state === 'ready') {
                soPill.className = 'rw-pill rw-pill-ok';
                soPill.textContent = '已就绪 · 初稿跳过 / 二版诊断';
                soDesc.textContent = sst.message;
            } else if (sst.state === 'need_enable_auto') {
                soPill.className = 'rw-pill rw-pill-danger';
                soPill.textContent = '待开启故事神谕「自动诊断」';
                soDesc.textContent = sst.message;
            } else {
                soPill.className = 'rw-pill rw-pill-info';
                soPill.textContent = '自动待机';
                soDesc.textContent = sst.message;
            }
        }

        // Analyzer config
        const a = cfg.analyzer;
        const aMode = q('rw_analyzer_api_mode');
        if (aMode) aMode.value = a.apiMode || 'same_as_critic';
        populateAuxProfileSelect(q('rw_analyzer_profile_id'), a.profileId);
        const aProfileWrap = q('rw_analyzer_profile_wrap');
        const aCustomWrap = q('rw_analyzer_custom_wrap');
        if (aProfileWrap) aProfileWrap.style.display = a.apiMode === 'connection_profile' ? '' : 'none';
        if (aCustomWrap) aCustomWrap.style.display = a.apiMode === 'custom_openai' ? 'flex' : 'none';
        setVal('rw_analyzer_url', a.customApi?.url || '');
        setVal('rw_analyzer_key', a.customApi?.key || '');
        setVal('rw_analyzer_model', a.customApi?.model || '');
        setVal('rw_analyzer_temp', a.customApi?.temperature ?? 0.4);
    }

    // ========== TAB 3: MULTI-VERSION DIFF & AI COMPARISON ==========
    function renderDiffTab() {
        const floors = getMultiVersionFloors();
        const floorSel = q('rw_diff_floor');
        const baseSel = q('rw_diff_base');
        const targetSel = q('rw_diff_target');
        const statsEl = q('rw_diff_stats');
        const canvas = q('rw_diff_canvas');
        const aiModelPill = q('rw_diff_ai_model_pill');
        if (aiModelPill) aiModelPill.textContent = `分析模型：${describeAuxConfig(resolveAnalyzerConfig(getSettings()))}`;

        if (!floors.length) {
            diffState.lastDiff = null;
            diffState.lastDigest = '';
            if (floorSel) floorSel.innerHTML = '<option value="">当前聊天暂无 AI 回复楼层</option>';
            if (baseSel) baseSel.innerHTML = '';
            if (targetSel) targetSel.innerHTML = '';
            if (statsEl) statsEl.innerHTML = '<span class="rw-pill">暂无版本数据</span>';
            if (canvas) canvas.innerHTML = '<div class="rw-empty">进入单人角色聊天并生成至少一条回复后，即可在此对比初稿、二版、三版等所有版本。</div>';
            const critiqueBox = q('rw_diff_critique_box');
            const critiqueTextEl = q('rw_diff_critique_text');
            if (critiqueBox) critiqueBox.style.display = 'none';
            if (critiqueTextEl) critiqueTextEl.textContent = '';
            return;
        }

        // Pick default floor: preserve current selection if still valid, else latest multi-version floor, else latest floor
        let floor = floors.find(f => f.index === diffState.floorIndex);
        if (!floor) {
            floor = floors.find(f => f.hasMultiple) || floors[0];
            diffState.floorIndex = floor.index;
        }

        if (floorSel) {
            floorSel.innerHTML = floors.map(f =>
                `<option value="${f.index}">#${f.index} ${escapeHtml(f.name)}（共 ${f.versionCount} 版${f.hasMultiple ? ' · 可对比' : ''}）— ${escapeHtml(f.preview)}</option>`,
            ).join('');
            floorSel.value = String(floor.index);
        }

        const vCount = floor.versions.length;
        if (diffState.baseSwipe == null || diffState.baseSwipe >= vCount) diffState.baseSwipe = 0;
        if (diffState.targetSwipe == null || diffState.targetSwipe >= vCount) {
            diffState.targetSwipe = vCount >= 2 ? vCount - 1 : 0;
        }
        if (vCount >= 2 && diffState.baseSwipe === diffState.targetSwipe) {
            diffState.baseSwipe = 0;
            diffState.targetSwipe = vCount - 1;
        }

        const versionOptions = floor.versions.map(v =>
            `<option value="${v.swipeId}">${escapeHtml(v.label)}${v.isCurrent ? ' [当前显示]' : ''}（${v.text.length}字）</option>`,
        ).join('');
        if (baseSel) { baseSel.innerHTML = versionOptions; baseSel.value = String(diffState.baseSwipe); }
        if (targetSel) { targetSel.innerHTML = versionOptions; targetSel.value = String(diffState.targetSwipe); }

        const baseV = floor.versions[diffState.baseSwipe];
        const targetV = floor.versions[diffState.targetSwipe];
        const diffResult = computeTextDiff(baseV?.text || '', targetV?.text || '', {
            stripAnalysis: diffState.stripAnalysis,
        });
        diffState.lastDiff = diffResult;
        diffState.lastDigest = summarizeChangesForAI(diffResult, 2200);

        const s = diffResult.stats;
        if (statsEl) {
            const deltaText = `${s.charDelta >= 0 ? '+' : ''}${s.charDelta} 字`;
            statsEl.innerHTML = `
              <span class="rw-pill">字数：${s.baseChars} → ${s.targetChars}（${deltaText}）</span>
              <span class="rw-pill rw-pill-ok">新增 +${s.addedChars} 字</span>
              <span class="rw-pill rw-pill-danger">删去 -${s.removedChars} 字</span>
              <span class="rw-pill rw-pill-accent">综合改写率 ${s.changePercent}%</span>
              <span class="rw-pill">变动段落 ${s.changedParagraphs}/${s.totalParagraphs}</span>
              ${diffResult.hadAnalysis ? '<span class="rw-pill rw-pill-info">已剥离分析标签</span>' : ''}`;
        }

        if (canvas) {
            canvas.innerHTML = renderDiffHtml(diffResult, {
                viewMode: diffState.viewMode,
                foldUnchanged: diffState.foldUnchanged,
                baseLabel: baseV?.shortLabel || '基准稿',
                targetLabel: targetV?.shortLabel || '新版稿',
            });
        }

        // Associated critique / extracted notes box
        const critiqueBox = q('rw_diff_critique_box');
        const critiqueTextEl = q('rw_diff_critique_text');
        const critiqueSumEl = q('rw_diff_critique_summary');
        const critiqueBadge = q('rw_diff_critique_badge');
        const critiqueSource = targetV?.revision?.critique ? targetV : (baseV?.revision?.critique ? baseV : null);
        const assocCritique = critiqueSource?.revision?.critique || '';
        const assocNotes = diffResult.targetNotes || diffResult.baseNotes || '';
        if (critiqueBox && critiqueTextEl) {
            if (assocCritique || assocNotes) {
                critiqueBox.style.display = '';
                const parts = [];
                if (assocCritique) {
                    parts.push(`【独立审稿模型批注（${critiqueSource?.revision?.criticModel || '审稿模型'}）】\n${assocCritique}`);
                }
                if (assocNotes) {
                    parts.push(`【正文前附带分析块 (<pre> / <thinking>)】\n${assocNotes}`);
                }
                critiqueTextEl.textContent = parts.join('\n\n====================\n\n');
                if (critiqueSumEl) critiqueSumEl.textContent = assocCritique ? '查看本版独立审稿模型的完整修改意见' : '查看从正文剥离的 <pre> 分析块';
                if (critiqueBadge) critiqueBadge.textContent = assocCritique ? '双模型审稿单' : '分析块';
            } else {
                critiqueBox.style.display = 'none';
            }
        }
    }

    async function handleRunAiComparison() {
        const floors = getMultiVersionFloors();
        const floor = floors.find(f => f.index === diffState.floorIndex);
        if (!floor) {
            globalThis.toastr?.warning('当前没有可供对比的楼层正文。');
            return;
        }
        const baseV = floor.versions[diffState.baseSwipe];
        const targetV = floor.versions[diffState.targetSwipe];
        if (!baseV || !targetV) return;
        if (baseV.swipeId === targetV.swipeId) {
            globalThis.toastr?.info('请选择两个不同的版本进行对比（例如初稿 vs 二版）。');
            return;
        }

        const runBtn = q('rw_diff_ai_run_btn');
        const abortBtn = q('rw_diff_ai_abort_btn');
        const outEl = q('rw_diff_ai_output');
        const applyBtn = q('rw_diff_apply_advice_btn');
        const labBtn = q('rw_diff_send_lab_btn');

        diffState.aiAbort?.abort();
        const ctrl = new AbortController();
        diffState.aiAbort = ctrl;

        if (runBtn) { runBtn.disabled = true; runBtn.textContent = 'AI 正在深度比对…'; }
        if (abortBtn) abortBtn.style.display = '';
        if (applyBtn) applyBtn.style.display = 'none';
        if (labBtn) labBtn.style.display = 'none';
        if (outEl) outEl.innerHTML = '<div class="rw-empty">正在调用分析模型阅读两版正文与字级变动，请稍候…</div>';

        try {
            const diffResult = computeTextDiff(baseV.text, targetV.text, { stripAnalysis: diffState.stripAnalysis });
            diffState.lastDiff = diffResult;
            diffState.lastDigest = summarizeChangesForAI(diffResult, 2200);
            const apiConfig = resolveAnalyzerConfig(getSettings());
            const compareMode = q('rw_diff_ai_mode')?.value || 'blind';
            const res = await runAiVersionComparison({
                apiConfig,
                compareMode,
                baseLabel: baseV.label,
                baseText: diffResult.baseProse,
                targetLabel: targetV.label,
                targetText: diffResult.targetProse,
                diffResult,
                feedbackUsed: targetV.revision?.feedbackUsed || composedFeedback(getSettings()).text,
                critiqueUsed: targetV.revision?.critique || '',
                customFocus: q('rw_diff_ai_focus')?.value || '',
                signal: ctrl.signal,
                onProgress: msg => {
                    if (disposed || diffState.aiAbort !== ctrl) return;
                    if (outEl) outEl.innerHTML = `<div class="rw-empty">${escapeHtml(msg)}</div>`;
                },
            });
            if (disposed || diffState.aiAbort !== ctrl) return;
            diffState.lastReport = res;
            if (outEl) {
                const winnerCls = res.positionBiasDetected
                    ? 'rw-pill-danger'
                    : (res.finalWinner === 'TIE' ? 'rw-pill-info' : 'rw-pill-accent');
                const scoreBadge = (res.baseScore != null && res.targetScore != null)
                    ? `<span class="rw-pill">${escapeHtml(baseV.shortLabel)} ${res.baseScore} 分 vs ${escapeHtml(targetV.shortLabel)} ${res.targetScore} 分</span>`
                    : '';
                outEl.innerHTML = `
                  <div class="rw-row" style="margin-bottom:8px;">
                    <span class="rw-pill ${winnerCls}">裁决：${escapeHtml(res.winnerName)}</span>
                    ${scoreBadge}
                    <span class="rw-pill rw-pill-ok">${escapeHtml(res.blindOrderLabel || '评析完成')} · ${escapeHtml(formatDuration(res.elapsedMs))}</span>
                    <span class="rw-pill">${escapeHtml(res.modelLabel)}</span>
                  </div>
                  <div class="rw-md">${renderSimpleMarkdown(res.displayMarkdown)}</div>`;
            }
            if (applyBtn && res.nextAdvice) applyBtn.style.display = '';
            if (labBtn) labBtn.style.display = '';
        } catch (err) {
            if (disposed || diffState.aiAbort !== ctrl) return;
            onDiagnosticError?.('analysis-failed', err);
            if (outEl) outEl.innerHTML = `<div class="rw-empty" style="color:var(--rw-danger);">AI 对比失败：${escapeHtml(err.message)}</div>`;
            globalThis.toastr?.error(`AI 对比失败：${err.message}`);
        } finally {
            if (diffState.aiAbort === ctrl) {
                diffState.aiAbort = null;
                if (runBtn) { runBtn.disabled = false; runBtn.textContent = 'AI 深度对比这两版'; }
                if (abortBtn) abortBtn.style.display = 'none';
            }
        }
    }

    // ========== TAB 4: PROMPT LAB ==========
    function listOptimizationTargets() {
        const cfg = getSettings();
        const items = [];
        for (const entry of sortedEntries(cfg)) {
            const scopeTag = entry.scope === 'dual' ? '双模型审稿' : (entry.scope === 'both' ? '通用' : '一体化');
            items.push({
                key: `entry:${entry.id}`,
                kind: 'feedback_entry',
                id: entry.id,
                name: entry.name || '未命名条目',
                label: `[${scopeTag}] #${entry.order} ${entry.name}${entry.enabled ? '' : '（已停用）'}`,
                content: entry.content || '',
            });
        }
        items.push({
            key: 'critic_system',
            kind: 'critic_system',
            id: '',
            name: '独立审稿模型 · 系统提示词',
            label: '[双模型] 独立审稿模型 · 系统提示词',
            content: cfg.critic.systemPrompt || '',
        });
        items.push({
            key: 'dual_handoff',
            kind: 'dual_handoff',
            id: '',
            name: '双模型 · 审稿转重写交接模板',
            label: '[双模型] 审稿转重写交接模板',
            content: cfg.critic.handoffTemplate || '',
        });
        for (const entry of cfg.rewriterPrompt?.entries || []) {
            items.push({
                key: `rewriter_extra:${entry.id}`,
                kind: 'rewriter_extra',
                id: entry.id,
                name: entry.name || '未命名正文注入提示词',
                label: `[正文额外注入] ${entry.name || '未命名'}${entry.enabled ? '' : '（已停用）'}`,
                content: entry.content || '',
            });
        }
        return items;
    }

    function renderPromptLabTab() {
        const cfg = getSettings();
        const pill = q('rw_lab_model_pill');
        if (pill) pill.textContent = `优化模型：${describeAuxConfig(resolveAnalyzerConfig(cfg))}`;

        const targets = listOptimizationTargets();
        const sel = q('rw_lab_target');
        if (sel) {
            sel.innerHTML = targets.map(t => `<option value="${escapeHtml(t.key)}">${escapeHtml(t.label)}</option>`).join('');
            if (!labState.targetKey || !targets.some(t => t.key === labState.targetKey)) {
                const activeFirst = composedFeedback(cfg).entries[0];
                labState.targetKey = activeFirst ? `entry:${activeFirst.id}` : (targets[0]?.key || '');
            }
            sel.value = labState.targetKey;
        }

        const current = targets.find(t => t.key === labState.targetKey) || targets[0];
        const origPreview = q('rw_lab_orig_preview');
        const origChars = q('rw_lab_orig_chars');
        if (origPreview) origPreview.textContent = current?.content || '';
        if (origChars) origChars.textContent = `${(current?.content || '').length} 字`;

        const newBtn = q('rw_lab_apply_new_btn');
        if (newBtn) newBtn.style.display = current?.kind === 'feedback_entry' ? '' : 'none';

        renderSnapshotsList();
    }

    function renderSnapshotsList() {
        const box = q('rw_lab_snapshots');
        if (!box) return;
        const snaps = getSettings().promptSnapshots || [];
        if (!snaps.length) {
            box.innerHTML = '<div class="rw-empty">暂无历史快照。每次覆盖更新提示词时都会自动保留一份备份。</div>';
            return;
        }
        box.innerHTML = snaps.map(s => `
          <details class="rw-details" style="margin-bottom:8px;">
            <summary>
              <span>${escapeHtml(s.targetName)} · ${escapeHtml(formatTimeShort(s.createdAt))}</span>
              <span class="rw-row">
                <span class="rw-pill">${s.previousContent.length} 字</span>
                <button type="button" class="rw-btn rw-btn-sm rw-btn-ok" data-restore-snap="${escapeHtml(s.id)}">恢复此版本</button>
              </span>
            </summary>
            <div class="rw-details-body">
              ${s.note ? `<div class="rw-card-desc">备注：${escapeHtml(s.note)}</div>` : ''}
              <pre class="rw-pre">${escapeHtml(s.previousContent)}</pre>
            </div>
          </details>`).join('');

        box.querySelectorAll('[data-restore-snap]').forEach(btn => {
            btn.addEventListener('click', e => {
                e.preventDefault();
                e.stopPropagation();
                const res = restorePromptSnapshot(btn.dataset.restoreSnap);
                if (res.ok) {
                    globalThis.toastr?.success(`已还原「${res.snapshot.targetName}」至备份版本。`);
                    onLibraryChange?.();
                    renderPromptLabTab();
                } else {
                    globalThis.toastr?.warning(res.reason || '恢复失败');
                }
            });
        });
    }

    async function handleRunPromptOptimize() {
        const targets = listOptimizationTargets();
        const current = targets.find(t => t.key === labState.targetKey);
        if (!current) {
            globalThis.toastr?.warning('请先选择一个需要优化的目标提示词。');
            return;
        }
        const report = q('rw_lab_report')?.value?.trim() || '';
        const complaints = q('rw_lab_complaints')?.value?.trim() || '';
        if (!report && !complaints) {
            globalThis.toastr?.info('请先带入一份版本对比报告，或在右侧写明你想改进的问题。');
            return;
        }

        const runBtn = q('rw_lab_run_btn');
        const abortBtn = q('rw_lab_abort_btn');
        const resultCard = q('rw_lab_result_card');

        labState.abort?.abort();
        const ctrl = new AbortController();
        labState.abort = ctrl;
        if (runBtn) { runBtn.disabled = true; runBtn.textContent = 'AI 正在诊断并优化提示词…'; }
        if (abortBtn) abortBtn.style.display = '';

        try {
            const apiConfig = resolveAnalyzerConfig(getSettings());
            const res = await runAiPromptOptimization({
                apiConfig,
                targetName: current.name,
                targetKind: current.kind,
                currentPrompt: current.content,
                comparisonReport: report,
                userComplaints: complaints,
                diffDigest: diffState.lastDigest || '',
                signal: ctrl.signal,
            });
            if (disposed || labState.abort !== ctrl) return;
            labState.originalText = current.content;
            labState.diagnosis = res.diagnosis;
            labState.optimizedText = res.optimizedPrompt;

            if (resultCard) resultCard.style.display = '';
            const diagEl = q('rw_lab_diagnosis');
            if (diagEl) {
                diagEl.innerHTML = renderSimpleMarkdown(res.diagnosis || 'AI 已生成改进版提示词，请结合下方逐字对比审阅。');
            }
            const editor = q('rw_lab_opt_editor');
            if (editor) editor.value = res.optimizedPrompt;

            const promptDiff = computeTextDiff(current.content, res.optimizedPrompt, { stripAnalysis: false });
            const diffCanvas = q('rw_lab_diff_canvas');
            if (diffCanvas) {
                diffCanvas.innerHTML = renderDiffHtml(promptDiff, {
                    viewMode: 'inline',
                    foldUnchanged: false,
                    baseLabel: '原提示词',
                    targetLabel: '优化版',
                });
            }
            globalThis.toastr?.success(`提示词优化草案已生成 (${formatDuration(res.elapsedMs)})`);
        } catch (err) {
            if (disposed || labState.abort !== ctrl) return;
            onDiagnosticError?.('prompt-optimization-failed', err);
            globalThis.toastr?.error(`提示词优化失败：${err.message}`);
        } finally {
            if (labState.abort === ctrl) {
                labState.abort = null;
                if (runBtn) { runBtn.disabled = false; runBtn.textContent = 'AI 生成改进版提示词'; }
                if (abortBtn) abortBtn.style.display = 'none';
            }
        }
    }

    function applyOptimizedPrompt(mode = 'overwrite') {
        const cfg = getSettings();
        const targets = listOptimizationTargets();
        const current = targets.find(t => t.key === labState.targetKey);
        const nextText = (q('rw_lab_opt_editor')?.value || '').trim();
        if (!current || !nextText) {
            globalThis.toastr?.warning('优化版提示词内容为空。');
            return;
        }

        if (mode === 'new' && current.kind === 'feedback_entry') {
            const origEntry = cfg.feedbackEntries.find(e => e.id === current.id);
            const created = normalizeEntry({
                ...(origEntry ? structuredClone(origEntry) : {}),
                id: entryId(),
                builtinKey: undefined,
                name: `${current.name}（AI迭代版）`,
                content: nextText,
                enabled: true,
            });
            cfg.feedbackEntries.push(created);
            if (origEntry) origEntry.enabled = false;
            saveSettings();
            onLibraryChange?.();
            globalThis.toastr?.success(`已另存为「${created.name}」并自动启用（旧条目已停用）。`);
            renderPromptLabTab();
            return;
        }

        savePromptSnapshot({
            targetKind: current.kind,
            targetId: current.id,
            targetName: current.name,
            previousContent: current.content,
            note: 'Prompt Lab AI 迭代前自动备份',
        });

        if (current.kind === 'critic_system') {
            cfg.critic.systemPrompt = nextText;
        } else if (current.kind === 'dual_handoff') {
            cfg.critic.handoffTemplate = nextText;
        } else if (current.kind === 'feedback_entry') {
            const entry = cfg.feedbackEntries.find(e => e.id === current.id);
            if (entry) entry.content = nextText;
        } else if (current.kind === 'rewriter_extra') {
            const entry = cfg.rewriterPrompt?.entries?.find(e => e.id === current.id);
            if (entry) entry.content = nextText;
        }
        saveSettings();
        onLibraryChange?.();
        globalThis.toastr?.success(`已更新「${current.name}」（原版已存入下方历史快照）。`);
        renderPromptLabTab();
    }

    // ========== TAB 5: FEEDBACK LIBRARY ==========
    function renderLibraryTab() {
        const cfg = getSettings();
        const activePipeline = cfg.pipelineMode === 'dual' ? 'dual' : 'unified';
        const scopeView = libScopeFilter || activePipeline;

        const unifiedCount = sortedEntries(cfg, 'unified').length;
        const dualCount = sortedEntries(cfg, 'dual').length;
        const allCount = (cfg.feedbackEntries ?? []).length;

        const seg = q('rw_lib_scope_seg');
        if (seg) {
            seg.querySelectorAll('[data-lib-scope]').forEach(btn => {
                const sc = btn.dataset.libScope;
                btn.classList.toggle('is-active', sc === scopeView);
                if (sc === 'unified') btn.textContent = `一体化重写库 (${unifiedCount})`;
                else if (sc === 'dual') btn.textContent = `双模型审稿库 (${dualCount})`;
                else btn.textContent = `全部 (${allCount})`;
            });
        }
        const modePill = q('rw_lib_active_mode_pill');
        if (modePill) {
            modePill.textContent = `当前流水线：${activePipeline === 'dual' ? '双模型分离' : '一体化'}`;
            modePill.className = `rw-pill ${activePipeline === 'dual' ? 'rw-pill-accent' : 'rw-pill-info'}`;
        }

        const ordered = sortedEntries(cfg, scopeView === 'all' ? null : scopeView);
        const query = (q('rw_lib_search')?.value || '').trim().toLowerCase();
        const ctx = bindingContext();
        const evalMode = scopeView === 'all' ? activePipeline : scopeView;
        const filtered = query
            ? ordered.filter(e => `${e.name} ${e.content}`.toLowerCase().includes(query))
            : ordered;

        if (!selectedLibId || !ordered.some(e => e.id === selectedLibId)) {
            selectedLibId = filtered[0]?.id || ordered[0]?.id || '';
        }

        const listEl = q('rw_lib_list');
        if (listEl) {
            if (!filtered.length) {
                listEl.innerHTML = '<div class="rw-empty">当前仓库下暂无匹配的意见条目，可点击「+ 新建」或「补全内置套组」。</div>';
            } else {
                listEl.innerHTML = filtered.map(e => {
                    const m = matchEntry(e, ctx, evalMode);
                    const pillCls = m.active ? 'rw-pill-ok' : (e.enabled ? '' : 'rw-pill-danger');
                    const scopeBadge = e.scope === 'both' ? '通用' : (e.scope === 'dual' ? '双模型' : '一体化');
                    return `
                      <div class="rw-lib-item ${e.id === selectedLibId ? 'is-selected' : ''}" data-lib-id="${escapeHtml(e.id)}">
                        <div class="rw-lib-item-top">
                          <span class="rw-lib-item-name">${escapeHtml(e.name || '未命名')}</span>
                          <span class="rw-pill ${pillCls}">${escapeHtml(m.reason)}</span>
                        </div>
                        <div class="rw-lib-item-meta">
                          <span>${scopeBadge}</span>
                          <span>·</span>
                          <span>序号 #${e.order}</span>
                          <span>·</span>
                          <span>${(e.content || '').length} 字</span>
                        </div>
                      </div>`;
                }).join('');

                listEl.querySelectorAll('[data-lib-id]').forEach(el => {
                    el.addEventListener('click', () => {
                        selectedLibId = el.dataset.libId;
                        renderLibraryTab();
                        if (isMobileViewport()) {
                            requestAnimationFrame(() => {
                                const bodyEl = shadowRoot?.querySelector('.rw-body');
                                const card = q('rw_lib_editor_card');
                                if (bodyEl && card && typeof bodyEl.scrollTo === 'function') {
                                    const top = card.offsetTop - bodyEl.offsetTop - 8;
                                    bodyEl.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
                                }
                            });
                        }
                    });
                });
            }
        }

        const entry = ordered.find(e => e.id === selectedLibId);
        const emptyHint = q('rw_lib_empty_hint');
        const body = q('rw_lib_editor_body');
        if (!entry) {
            if (emptyHint) emptyHint.style.display = '';
            if (body) body.style.display = 'none';
            return;
        }
        if (emptyHint) emptyHint.style.display = 'none';
        if (body) body.style.display = 'flex';

        const m = matchEntry(entry, ctx, activePipeline);
        const pill = q('rw_lib_match_pill');
        if (pill) {
            pill.textContent = m.active ? `当前模式生效 · ${m.reason}` : `当前模式未生效 · ${m.reason}`;
            pill.className = `rw-pill ${m.active ? 'rw-pill-ok' : ''}`;
        }

        const switchedEntry = entry.id !== lastRenderedLibId;
        lastRenderedLibId = entry.id;
        const setV = (id, val) => setInputValueSafe(id, val, { force: switchedEntry });
        setV('rw_lib_name', entry.name);
        setV('rw_lib_order', entry.order);
        setV('rw_lib_scope', entry.scope || 'unified');
        const en = q('rw_lib_enabled'); if (en) en.checked = entry.enabled !== false;
        const alw = q('rw_lib_always'); if (alw) alw.checked = entry.always === true;
        const bWrap = q('rw_lib_bindings_wrap'); if (bWrap) bWrap.style.display = entry.always ? 'none' : 'flex';
        setV('rw_lib_match_mode', entry.match === 'all' ? 'all' : 'any');
        setV('rw_lib_content', entry.content);
        const cc = q('rw_lib_char_count'); if (cc) cc.textContent = `${(entry.content || '').length} 字`;

        const catalog = bindingCatalog();
        const pSel = q('rw_lib_preset_select');
        if (pSel) {
            const pHtml = `<option value="">选择预设…</option>`
                + catalog.presets.map(p => `<option value="${escapeHtml(presetKey(p))}">${escapeHtml(p.name)}</option>`).join('');
            setSelectOptionsIfChanged(pSel, pHtml, pSel.value || '');
        }
        const cSel = q('rw_lib_char_select');
        if (cSel) {
            const cHtml = `<option value="">选择角色卡…</option>`
                + catalog.characters.map(c => `<option value="${escapeHtml(c.avatar)}">${escapeHtml(c.name)}</option>`).join('');
            setSelectOptionsIfChanged(cSel, cHtml, cSel.value || '');
        }

        const pChips = q('rw_lib_preset_chips');
        if (pChips) {
            pChips.innerHTML = entry.presets.length
                ? entry.presets.map(p => `<span class="rw-bind-chip">${escapeHtml(p.name)}<button type="button" data-rm-preset="${escapeHtml(presetKey(p))}">×</button></span>`).join('')
                : '<span class="rw-ver-tag">未绑定预设</span>';
            pChips.querySelectorAll('[data-rm-preset]').forEach(btn => {
                btn.addEventListener('click', () => {
                    entry.presets = entry.presets.filter(p => presetKey(p) !== btn.dataset.rmPreset);
                    onLibraryChange?.();
                    renderLibraryTab();
                });
            });
        }

        const cChips = q('rw_lib_char_chips');
        if (cChips) {
            cChips.innerHTML = entry.characters.length
                ? entry.characters.map(c => `<span class="rw-bind-chip">${escapeHtml(c.name)}<button type="button" data-rm-char="${escapeHtml(c.avatar)}">×</button></span>`).join('')
                : '<span class="rw-ver-tag">未绑定角色</span>';
            cChips.querySelectorAll('[data-rm-char]').forEach(btn => {
                btn.addEventListener('click', () => {
                    entry.characters = entry.characters.filter(c => c.avatar !== btn.dataset.rmChar);
                    onLibraryChange?.();
                    renderLibraryTab();
                });
            });
        }
    }

    // ========== TAB 6: HISTORY & APPEARANCE ==========
    function renderDeletedDrafts(details) {
        if (!details) return;
        const body = details.querySelector('.rw-details-body');
        body.replaceChildren();
        if (!details.open) return;
        const drafts = getDeletedDrafts();
        const hint = document.createElement('div');
        hint.className = 'rw-card-desc';
        hint.textContent = drafts.length ? '恢复到原楼层末尾的新页，保留当前重写稿。备份随本聊天保存，恢复后移出此列表。'
            : '本聊天暂无可恢复的初稿。仅能恢复从 5.2.3-tt.5 起由 Studio 删稿时保存的备份。';
        body.append(hint);
        for (const draft of drafts) {
            const row = document.createElement('div');
            row.className = 'rw-row';
            const preview = document.createElement('span');
            preview.className = 'rw-card-desc';
            preview.textContent = '楼层 #' + draft.index + ' · 原第 ' + (draft.page + 1) + ' 页 · ' + draft.preview;
            const restore = document.createElement('button');
            restore.type = 'button';
            restore.className = 'rw-btn rw-btn-sm';
            restore.textContent = '恢复初稿';
            restore.addEventListener('click', async () => {
                restore.disabled = true;
                try { await onRestoreDraft(draft); }
                finally { renderDeletedDrafts(details); }
            });
            row.append(preview, restore);
            body.append(row);
        }
    }

    function renderHistoryTab() {
        renderDeletedDrafts(q('rw_hist_drafts'));
        const cfg = getSettings();
        const topChk = q('rw_ui_topbar'); if (topChk) topChk.checked = Boolean(cfg.ui.showTopbarButton);
        const orbChk = q('rw_ui_orb'); if (orbChk) orbChk.checked = cfg.ui.showFloatingOrb !== false;
        const preChk = q('rw_ui_beautify_pre'); if (preChk) preChk.checked = cfg.ui.beautifyPrePlan !== false;
        const updChk = q('rw_ui_auto_update'); if (updChk) updChk.checked = cfg.ui.autoCheckUpdate !== false;
        const barModeSel = q('rw_ui_chat_bar_mode');
        const barMode = normalizeChatBarMode(cfg.ui?.chatBarMode);
        if (barModeSel && barModeSel.value !== barMode) barModeSel.value = barMode;
        applyTheme(cfg.ui.theme);
        renderUpdateBadge();

        const list = q('rw_hist_list');
        if (!list) return;
        const records = getRevisionHistory();
        if (!records.length) {
            list.innerHTML = '<div class="rw-empty">当前聊天暂无重写记录。完成一轮重写后，审稿批注与耗时将自动归档在此。</div>';
            return;
        }
        list.innerHTML = records.map(r => {
            const elapsed = r.timing?.finishedAt && r.timing?.rewriteStartedAt
                ? formatDuration(r.timing.finishedAt - r.timing.rewriteStartedAt)
                : '-';
            return `
              <details class="rw-details" style="margin-bottom:9px;">
                <summary>
                  <span>楼层 #${r.floorIndex} · ${escapeHtml(r.versionLabel)}</span>
                  <span class="rw-row">
                    <span class="rw-pill ${r.pipelineMode === 'dual' ? 'rw-pill-accent' : ''}">${r.pipelineMode === 'dual' ? '双模型审校' : '一体化'}</span>
                    <span class="rw-pill">耗时 ${escapeHtml(elapsed)}</span>
                    ${r.originalSwipe === null
                        ? '<span class="rw-pill">原稿已删除</span>'
                        : `<button type="button" class="rw-btn rw-btn-sm" data-goto-diff="${Number(r.floorIndex) || 0}" data-orig="${Number(r.originalSwipe) || 0}" data-target="${Number(r.swipeId) || 0}">对比此版</button>`}
                  </span>
                </summary>
                <div class="rw-details-body">
                  <div class="rw-row">
                    ${r.criticModel ? `<span class="rw-pill rw-pill-info">审稿模型：${escapeHtml(r.criticModel)} (${escapeHtml(formatDuration(r.criticElapsedMs))})</span>` : ''}
                    ${r.rewriteModel ? `<span class="rw-pill">重写模型：${escapeHtml(r.rewriteModel)}</span>` : ''}
                    <span class="rw-pill">${r.automatic ? '自动触发' : '手动触发'}</span>
                  </div>
                  ${r.critique ? `<div class="rw-field"><label>独立审稿批注</label><pre class="rw-pre">${escapeHtml(r.critique)}</pre></div>` : ''}
                  <div class="rw-field"><label>重写正文预览</label><div class="rw-card-desc">${escapeHtml(r.preview)}…</div></div>
                </div>
              </details>`;
        }).join('');

        list.querySelectorAll('[data-goto-diff]').forEach(btn => {
            btn.addEventListener('click', e => {
                e.preventDefault();
                e.stopPropagation();
                openWorkbench('diff', {
                    floorIndex: Number(btn.dataset.gotoDiff),
                    baseSwipe: Number(btn.dataset.orig) || 0,
                    targetSwipe: Number(btn.dataset.target) || 1,
                });
            });
        });
    }

    // ========== BIND ALL WORKBENCH EVENTS ==========
    function setDiagnosticsOpen(open) {
        const panel = q('rw_diagnostics_panel');
        if (!panel) return;
        panel.hidden = !open;
        q('rw_diagnostics_btn')?.setAttribute('aria-expanded', String(open));
        if (open) {
            panel.scrollIntoView?.({ block: 'nearest' });
            void refreshDiagnostics();
        } else {
            diagnosticRead++;
            diagnosticText = '';
        }
    }

    async function refreshDiagnostics() {
        const currentRead = ++diagnosticRead;
        const copy = q('rw_diagnostics_copy');
        const label = q('rw_diagnostics_status');
        if (!copy || !label) return;
        diagnosticText = '';
        copy.disabled = true;
        label.textContent = '正在读取状态…';
        try {
            const data = await readDiagnostics(activeTab === 'diff' ? diffState.floorIndex : null);
            if (currentRead !== diagnosticRead) return;
            diagnosticText = JSON.stringify(data, null, 2);
            copy.disabled = false;
            label.textContent = data.floor
                ? '已读取现场状态和第 ' + data.floor.floor + ' 楼的版本。'
                : '已读取现场状态。';
        } catch (error) {
            if (currentRead !== diagnosticRead) return;
            onDiagnosticError?.('diagnostic-failed', error);
            label.textContent = '读取状态失败，请刷新诊断后重试。';
        }
    }

    function bindWorkbenchEvents() {
        const on = (id, evt, fn) => q(id)?.addEventListener(evt, fn);

        // Close / overlay click
        const overlay = q('rw_overlay');
        overlay?.addEventListener('pointerdown', e => { pressedOnOverlay = e.target === overlay; });
        overlay?.addEventListener('pointerup', e => {
            if (pressedOnOverlay && e.target === overlay) closeWorkbench();
            pressedOnOverlay = false;
        });
        on('rw_close_btn', 'click', closeWorkbench);
        on('rw_progress_cancel', 'click', () => onCancelJob?.());

        // Draggable Floating Orb (Pointer Events: mouse + touch, click vs drag guard, persists pos)
        const orb = q('rw_orb');
        if (orb) {
            let drag = null;
            orb.addEventListener('pointerdown', e => {
                if (e.button !== 0 && e.pointerType === 'mouse') return;
                const rect = orb.getBoundingClientRect();
                drag = {
                    pointerId: e.pointerId,
                    startX: e.clientX,
                    startY: e.clientY,
                    originLeft: rect.left,
                    originTop: rect.top,
                    moved: false,
                };
                try { orb.setPointerCapture(e.pointerId); } catch {}
            });
            orb.addEventListener('pointermove', e => {
                if (!drag || e.pointerId !== drag.pointerId) return;
                const dx = e.clientX - drag.startX;
                const dy = e.clientY - drag.startY;
                const threshold = e.pointerType === 'mouse' ? 5 : 10;
                if (!drag.moved && Math.hypot(dx, dy) > threshold) {
                    drag.moved = true;
                    orb.classList.add('is-dragging');
                }
                if (!drag.moved) return;
                const pos = clampOrbPos(drag.originLeft + dx, drag.originTop + dy);
                orb.style.left = `${pos.x}px`;
                orb.style.top = `${pos.y}px`;
            });
            const finishDrag = e => {
                if (!drag || e.pointerId !== drag.pointerId) return;
                const wasDragged = drag.moved;
                drag = null;
                orb.classList.remove('is-dragging');
                try { orb.releasePointerCapture(e.pointerId); } catch {}
                if (wasDragged) {
                    const rect = orb.getBoundingClientRect();
                    const pos = clampOrbPos(rect.left, rect.top);
                    orb.style.left = `${pos.x}px`;
                    orb.style.top = `${pos.y}px`;
                    getSettings().ui[orbPosKey()] = pos;
                    saveSettings();
                } else {
                    openWorkbench();
                }
            };
            const cancelDrag = e => {
                if (!drag || e.pointerId !== drag.pointerId) return;
                drag = null;
                orb.classList.remove('is-dragging');
                try { orb.releasePointerCapture(e.pointerId); } catch {}
            };
            orb.addEventListener('pointerup', finishDrag);
            orb.addEventListener('pointercancel', cancelDrag);
        }

        // Top pill nav
        q('rw_nav')?.querySelectorAll('.rw-nav-pill').forEach(btn => {
            btn.addEventListener('click', () => switchTab(btn.dataset.tab));
        });

        // Theme cycle & select
        const cycleTheme = () => {
            const cfg = getSettings();
            const idx = THEMES.findIndex(t => t.id === cfg.ui.theme);
            const next = THEMES[(idx + 1) % THEMES.length];
            cfg.ui.theme = next.id;
            saveSettings();
            applyTheme(next.id);
        };
        on('rw_theme_btn', 'click', cycleTheme);
        on('rw_ui_theme', 'change', e => {
            getSettings().ui.theme = e.target.value;
            saveSettings();
            applyTheme(e.target.value);
        });
        const setChatBarMode = nextMode => {
            const mode = normalizeChatBarMode(nextMode);
            const cfg = getSettings();
            cfg.ui.chatBarMode = mode;
            cfg.ui.showMessageBar = mode !== 'hidden';
            tempExpandedFloorKey = '';
            saveSettings();
            const proSel = q('rw_ui_chat_bar_mode');
            const easySel = q('rw_easy_chat_bar_mode');
            if (proSel && proSel.value !== mode) proSel.value = mode;
            if (easySel && easySel.value !== mode) easySel.value = mode;
            sync();
            refresh();
        };
        on('rw_ui_chat_bar_mode', 'change', e => setChatBarMode(e.target.value));
        on('rw_easy_chat_bar_mode', 'change', e => setChatBarMode(e.target.value));
        on('rw_ui_topbar', 'change', e => {
            getSettings().ui.showTopbarButton = e.target.checked;
            saveSettings();
            syncTopBarButton(e.target.checked);
        });
        on('rw_ui_orb', 'change', e => {
            getSettings().ui.showFloatingOrb = e.target.checked;
            saveSettings();
            syncOrbVisibility(e.target.checked);
        });
        on('rw_ui_beautify_pre', 'change', e => {
            getSettings().ui.beautifyPrePlan = e.target.checked;
            saveSettings();
            if (e.target.checked) refreshMessage(null);
            else globalThis.toastr?.info('已关闭内置 <pre> 美化，刷新楼层或页面后恢复原始显示。');
        });
        on('rw_ui_reset_orb_btn', 'click', () => {
            getSettings().ui.orbPos = null;
            getSettings().ui.orbPosMobile = null;
            saveSettings();
            applyOrbPosition();
            globalThis.toastr?.info('已将悬浮球重置到右下角默认位置。');
        });
        on('rw_ui_auto_update', 'change', e => {
            getSettings().ui.autoCheckUpdate = e.target.checked;
            saveSettings();
        });
        on('rw_diagnostics_btn', 'click', () => setDiagnosticsOpen(Boolean(q('rw_diagnostics_panel')?.hidden)));
        on('rw_diagnostics_refresh', 'click', () => void refreshDiagnostics());
        on('rw_diagnostics_copy', 'click', async () => {
            if (!diagnosticText) return;
            const currentRead = diagnosticRead;
            const label = q('rw_diagnostics_status');
            try {
                await navigator.clipboard.writeText(diagnosticText);
            } catch {
                if (currentRead === diagnosticRead) label.textContent = '复制失败，请允许剪贴板访问后重试。';
                return;
            }
            if (currentRead !== diagnosticRead || disposed) return;
            label.textContent = '已复制状态诊断。';
            globalThis.toastr?.success?.('已复制');
        });
        on('rw_update_btn', 'click', () => void handleUpdateButtonClick());
        on('rw_ui_update_btn', 'click', () => void handleUpdateButtonClick());

        // Auto rewrite sidebar switch
        on('rw_auto_toggle', 'change', e => {
            onAuto(e.target.checked);
            sync();
            refresh();
        });
        for (const prefix of ['rw_easy_', 'rw_']) {
            for (const [id, key] of draftRemovalSwitches) {
                on(prefix + id, 'change', e => {
                    getSettings()[key] = e.target.checked;
                    saveSettings();
                    syncEntryIndicators();
                });
            }
            on(prefix + 'show_message_bar', 'change', e => {
                setChatBarMode(e.target.checked ? 'expanded' : 'hidden');
            });
        }

        // Experience mode switch (奶人模式 vs 高手模式) right beside auto-rewrite
        const setExperienceMode = nextMode => {
            const cfg = getSettings();
            const exp = normalizeExperienceMode(nextMode);
            if (cfg.ui.experienceMode === exp) return;
            cfg.ui.experienceMode = exp;
            saveSettings();
            applyExperienceMode(exp);
            if (exp === 'easy' && !['overview', 'models'].includes(activeTab)) {
                switchTab('overview');
            } else {
                sync();
                switchTab(activeTab);
            }
            globalThis.toastr?.info(
                exp === 'easy'
                    ? '已切换至「奶人模式」：隐藏复杂参数，配好 API 即可直接用。'
                    : '已切换至「高手模式」：已展开全部高级设置与工具页签。',
                '墨韵审校',
            );
        };
        q('rw_exp_switch')?.querySelectorAll('[data-exp-mode]').forEach(btn => {
            btn.addEventListener('click', () => setExperienceMode(btn.dataset.expMode));
        });

        // Header & Overview actions
        const triggerRewrite = () => { closeWorkbench(); void onRewrite(); };
        on('rw_head_rewrite_btn', 'click', triggerRewrite);
        on('rw_ov_rewrite_btn', 'click', triggerRewrite);
        on('rw_easy_rewrite_btn', 'click', triggerRewrite);
        on('rw_easy_reuse_btn', 'click', () => {
            closeWorkbench();
            void onReuseCritiqueRewrite?.();
        });
        on('rw_easy_goto_api_btn', 'click', () => switchTab('models'));
        on('rw_easy_back_home_btn', 'click', () => switchTab('overview'));
        on('rw_easy_diff_back_btn', 'click', () => switchTab('overview'));
        on('rw_easy_switch_pro_btn', 'click', () => setExperienceMode('pro'));
        on('rw_easy_diff_pro_btn', 'click', () => setExperienceMode('pro'));
        on('rw_easy_restore_feedback_btn', 'click', () => {
            onRestoreBuiltins?.();
            const cfg = getSettings();
            const defaults = getDefaults?.() || {};
            const entries = Array.isArray(cfg.feedbackEntries) ? cfg.feedbackEntries : (cfg.feedbackEntries = []);
            const hasText = e => Boolean(String(e?.content || '').trim());
            let unifiedEntry = entries.find(e => e.builtinKey === 'unified_default' && hasText(e))
                // Legacy v3.5.1 migrated default entry has no builtinKey; only touch unbound entries matching default name
                || entries.find(e => !e.builtinKey && e.name === defaults.DEFAULT_FEEDBACK_NAME && hasText(e)
                    && !(e.presets?.length) && !(e.characters?.length))
                || entries.find(e => e.builtinKey && (e.scope === 'unified' || e.scope === 'both') && hasText(e));
            if (!unifiedEntry && defaults.DEFAULT_FEEDBACK) {
                unifiedEntry = normalizeEntry({
                    name: defaults.DEFAULT_FEEDBACK_NAME || '默认修改意见',
                    content: defaults.DEFAULT_FEEDBACK,
                    scope: 'unified',
                    order: 1,
                    enabled: true,
                    always: true,
                    builtinKey: 'unified_default',
                });
                entries.unshift(unifiedEntry);
            }
            if (unifiedEntry) {
                unifiedEntry.enabled = true;
                unifiedEntry.always = true;
                saveSettings();
                onLibraryChange?.();
            }
            renderOverview();
            globalThis.toastr?.success('已恢复并启用默认修改意见。');
        });
        on('rw_easy_auto_toggle', 'change', e => {
            onAuto(e.target.checked);
            sync();
            refresh();
        });
        on('rw_easy_skip_cot_toggle', 'change', e => {
            const cfg = getSettings();
            toggleQuickCotSuppression(cfg, e.target.checked);
            saveSettings();
            renderOverview();
            renderModelsTab();
            globalThis.toastr?.info(
                e.target.checked
                    ? '已开启：重写时自动跳过原预设思维链 / 草稿本。'
                    : '已关闭：重写时恢复跟随原预设输出格式。',
            );
        });
        on('rw_easy_so_toggle', 'change', e => {
            getSettings().deferStoryOracleDiagnose = e.target.checked;
            saveSettings();
            renderOverview();
            renderModelsTab();
            globalThis.toastr?.info(
                e.target.checked
                    ? '已开启故事神谕适配：初稿将静默跳过自动诊断，仅在二版重写落楼时自动诊断。'
                    : '已关闭故事神谕适配，恢复默认行为。',
            );
        });
        for (const id of ['rw_easy_mode_unified', 'rw_easy_mode_dual']) {
            on(id, 'click', e => {
                const mode = e.currentTarget.dataset.easyPipe;
                getSettings().pipelineMode = mode;
                saveSettings();
                sync();
                renderOverview();
                refresh();
            });
        }
        on('rw_ov_toggle_mode_btn', 'click', () => {
            const cfg = getSettings();
            cfg.pipelineMode = cfg.pipelineMode === 'dual' ? 'unified' : 'dual';
            saveSettings();
            sync();
            renderOverview();
            refresh();
            globalThis.toastr?.info(`已切换至：${cfg.pipelineMode === 'dual' ? '双模型分离模式（独立审稿 → 重写）' : '一体化重写模式'}`);
        });
        on('rw_ov_goto_diff_btn', 'click', () => switchTab('diff'));
        on('rw_ov_goto_lab_btn', 'click', () => switchTab('promptlab'));
        on('rw_ov_goto_lib_btn', 'click', () => switchTab('library'));
        on('rw_ov_reuse_btn', 'click', () => {
            closeWorkbench();
            void onReuseCritiqueRewrite?.();
        });
        on('rw_ov_edit_critique_btn', 'click', () => openSavedCritiqueDialog());
        on('rw_ov_clear_critique_btn', 'click', () => {
            onClearSavedCritique?.();
            globalThis.toastr?.info('已清除当前暂存的审稿意见。');
        });

        // Mode cards
        for (const id of ['rw_mode_unified', 'rw_mode_dual']) {
            on(id, 'click', e => {
                const mode = e.currentTarget.dataset.mode;
                getSettings().pipelineMode = mode;
                saveSettings();
                sync();
                renderModelsTab();
                refresh();
            });
        }

        // Critic config bindings
        on('rw_critic_api_mode', 'change', e => {
            getSettings().critic.apiMode = e.target.value;
            saveSettings();
            renderModelsTab();
        });
        on('rw_critic_profile_id', 'change', e => {
            getSettings().critic.profileId = e.target.value;
            saveSettings();
        });
        on('rw_critic_key_vis', 'click', () => {
            const inp = q('rw_critic_key');
            const btn = q('rw_critic_key_vis');
            if (!inp) return;
            const show = inp.type === 'password';
            inp.type = show ? 'text' : 'password';
            if (btn) btn.innerHTML = show ? ICONS.eyeOff : ICONS.eye;
        });
        const bindCriticCustom = (id, key, isNum = false) => {
            on(id, 'input', e => {
                const raw = e.target.value;
                const num = Number(raw);
                const val = isNum ? (raw === '' ? '' : (Number.isFinite(num) ? num : '')) : raw;
                getSettings().critic.customApi[key] = val;
                if (key === 'maxTokens') getSettings().critic.maxTokens = val;
                if (key === 'timeoutSec') getSettings().critic.timeoutSec = val;
                saveSettings();
            });
        };
        bindCriticCustom('rw_critic_url', 'url');
        bindCriticCustom('rw_critic_key', 'key');
        bindCriticCustom('rw_critic_model', 'model');
        bindCriticCustom('rw_critic_temp', 'temperature', true);
        for (const [id, key] of [['rw_critic_url', 'url'], ['rw_critic_key', 'key'], ['rw_critic_model', 'model']]) {
            on(id, 'change', e => {
                const cleaned = e.target.value.replace(/[\r\n]+/g, '').trim();
                if (e.target.value !== cleaned) e.target.value = cleaned;
                getSettings().critic.customApi[key] = cleaned;
                saveSettings();
            });
        }
        on('rw_critic_effort', 'change', e => {
            getSettings().critic.customApi.reasoningEffort = e.target.value;
            saveSettings();
        });
        on('rw_critic_turns', 'input', e => { getSettings().critic.contextTurns = Math.max(0, Math.min(30, Number(e.target.value) || 0)); saveSettings(); });
        on('rw_critic_max_input', 'input', e => { getSettings().critic.maxInputChars = Math.max(0, Math.floor(Number(e.target.value) || 0)); saveSettings(); });
        on('rw_critic_common_max', 'input', e => {
            const val = Math.max(256, Math.floor(Number(e.target.value) || 8192));
            getSettings().critic.maxTokens = val;
            getSettings().critic.customApi.maxTokens = val;
            saveSettings();
        });
        on('rw_critic_common_timeout', 'input', e => {
            const val = Math.max(15, Math.floor(Number(e.target.value) || 120));
            getSettings().critic.timeoutSec = val;
            getSettings().critic.customApi.timeoutSec = val;
            saveSettings();
        });
        on('rw_critic_budget_btn', 'click', async e => {
            const btn = e.currentTarget;
            btn.disabled = true;
            try {
                const v = getView();
                const cfg = getSettings();
                const feedback = composedFeedback(cfg, undefined, 'dual').text;
                const info = await inspectCriticPayloadBudget({
                    draftText: v.reply?.text || '',
                    targetIndex: v.reply?.index,
                    baseFeedback: feedback,
                    criticConfig: cfg.critic,
                });
                const rows = info.slots.map(s =>
                    `<div class="rw-row-between" style="padding:6px 0; border-bottom:1px solid var(--rw-line);"><span>${escapeHtml(s.label)}</span><span class="rw-ver-tag">${s.chars.toLocaleString()} 字</span></div>`,
                ).join('');
                const memBreakdownHtml = (info.memoryBreakdown?.length || info.skippedExtSlots?.length)
                    ? `<details class="rw-details" style="margin-top:8px;">
                        <summary>
                          <span>查看「外部记忆」来源明细${info.skippedExtSlots?.length ? `（已自动过滤 ${info.skippedExtSlots.length} 个系统/重复/前端噪声槽）` : ''}</span>
                          <span class="rw-pill">${(info.memoryBreakdown?.length || 0)} 项注入</span>
                        </summary>
                        <div class="rw-details-body">
                          ${info.memoryBreakdown?.length
                            ? info.memoryBreakdown.map(m =>
                                `<div class="rw-row-between" style="padding:4px 0; border-bottom:1px solid var(--rw-line);"><span>${escapeHtml(m.label)}</span><span class="rw-ver-tag">${m.chars.toLocaleString()} 字</span></div>`,
                              ).join('')
                            : '<div class="rw-card-desc">当前无外部记忆子项注入。</div>'}
                          ${info.skippedExtSlots?.length
                            ? `<div class="rw-card-desc" style="margin-top:6px;">已自动跳过不注入：${info.skippedExtSlots.map(x => `${escapeHtml(x.key)}（${escapeHtml(x.reason)} · ${x.chars.toLocaleString()}字）`).join('；')}</div>`
                            : ''}
                        </div>
                      </details>`
                    : '';
                const statusBadge = info.maxInputChars === 0
                    ? '<span class="rw-pill rw-pill-ok">当前模式：不截断全文直发</span>'
                    : (info.truncated
                        ? `<span class="rw-pill rw-pill-danger">已按上限 ${info.maxInputChars.toLocaleString()} 字触发裁剪</span>`
                        : `<span class="rw-pill rw-pill-ok">未触发截断（上限 ${info.maxInputChars.toLocaleString()} 字）</span>`);
                openDialog(
                    '独立审稿模型 · 实际输入体量体检',
                    `<div class="rw-row">${statusBadge}<span class="rw-pill">合计约 ${info.totalChars.toLocaleString()} 字（估算 ~${info.estTokens.toLocaleString()} Tokens）</span></div>`
                    + `<div style="margin-top:6px;">${rows}</div>${memBreakdownHtml}`,
                    [{ label: '关闭', className: 'rw-btn-primary', isCancel: true, onClick: () => closeDialog() }],
                );
            } catch (err) {
                globalThis.toastr?.error(`体检失败：${err.message}`);
            } finally {
                btn.disabled = false;
            }
        });
        on('rw_critic_draft_delivery', 'change', e => { getSettings().critic.draftDelivery = e.target.value; saveSettings(); });
        on('rw_critic_cache', 'change', e => { getSettings().critic.cacheCritique = e.target.checked; saveSettings(); });
        on('rw_critic_review_confirm', 'change', e => { getSettings().critic.reviewBeforeRewrite = e.target.checked; saveSettings(); });
        on('rw_critic_inc_card', 'change', e => { getSettings().critic.includeCharCard = e.target.checked; saveSettings(); });
        on('rw_critic_inc_world', 'change', e => { getSettings().critic.includeWorldInfo = e.target.checked; saveSettings(); });
        on('rw_critic_inc_memory', 'change', e => { getSettings().critic.includeExternalMemory = e.target.checked; saveSettings(); });
        on('rw_critic_inc_mvu', 'change', e => { getSettings().critic.includeMvuState = e.target.checked; saveSettings(); });
        on('rw_critic_inc_base', 'change', e => { getSettings().critic.includeBaseFeedbackInHandoff = e.target.checked; saveSettings(); });
        on('rw_critic_sys_prompt', 'input', e => { getSettings().critic.systemPrompt = e.target.value; saveSettings(); });
        on('rw_critic_handoff', 'input', e => { getSettings().critic.handoffTemplate = e.target.value; saveSettings(); });
        on('rw_critic_reset_sys', 'click', () => {
            getSettings().critic.systemPrompt = getDefaults().DEFAULT_CRITIC_SYSTEM_PROMPT;
            saveSettings();
            renderModelsTab();
            globalThis.toastr?.info('已恢复默认审稿人系统提示词');
        });
        on('rw_critic_reset_handoff', 'click', () => {
            getSettings().critic.handoffTemplate = getDefaults().DEFAULT_DUAL_HANDOFF_TEMPLATE;
            saveSettings();
            renderModelsTab();
            globalThis.toastr?.info('已恢复默认二阶段交接模板');
        });

        on('rw_critic_fetch_btn', 'click', async e => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = '拉取中…';
            try {
                const c = getSettings().critic.customApi;
                const models = await fetchAuxCustomModels({ url: c.url, key: c.key });
                if (disposed) return;
                const dl = q('rw_critic_model_datalist');
                if (dl) dl.innerHTML = models.map(m => `<option value="${escapeHtml(m)}"></option>`).join('');
                globalThis.toastr?.success(`成功拉取 ${models.length} 个审稿可用模型`);
            } catch (err) {
                if (disposed) return;
                onDiagnosticError?.('critic-models-failed', err);
                globalThis.toastr?.error(err.message);
            } finally {
                if (!disposed) {
                    btn.disabled = false;
                    btn.textContent = '拉取模型';
                }
            }
        });

        on('rw_critic_test_btn', 'click', async e => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = '测试中…';
            try {
                const res = await testAuxConnection(getSettings().critic, '审稿模型连通测试');
                if (disposed) return;
                globalThis.toastr?.success(`审稿模型连通成功 (${formatDuration(res.elapsedMs)})：${res.preview}`);
            } catch (err) {
                if (disposed) return;
                onDiagnosticError?.('critic-connection-failed', err);
                globalThis.toastr?.error(`审稿模型测试失败：${err.message}`);
            } finally {
                if (!disposed) {
                    btn.disabled = false;
                    btn.textContent = '测试审稿模型连通';
                }
            }
        });

        // Rewriter routing
        on('rw_rewriter_api_preset', 'change', e => {
            const next = e.target.value;
            // A beautifier can prevent the native blur. Commit the focused
            // input to the old preset before rendering the newly chosen one.
            const active = shadowRoot.activeElement;
            if (active?.closest('#rw_rewriter_api_fields, #rw_rewriter_connection_fields')) active.blur();
            onRoute({ rewriterApiPresetId: next });
            renderModelsTab();
            renderOverview();
        });
        on('rw_rewriter_api_add', 'click', () => {
            const cfg = getSettings();
            const id = `api-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            const preset = { id, name: `重写 API ${cfg.rewriterApiPresets.length + 1}`, url: '', key: '', model: '' };
            onRoute({ rewriterApiPresets: [...cfg.rewriterApiPresets, preset], rewriterApiPresetId: id });
            renderModelsTab();
            q('rw_rewriter_api_name')?.focus();
        });
        on('rw_rewriter_api_remove', 'click', () => {
            const cfg = getSettings();
            onRoute({ rewriterApiPresets: cfg.rewriterApiPresets.filter(item => item.id !== cfg.rewriterApiPresetId), rewriterApiPresetId: '' });
            renderModelsTab();
            renderOverview();
        });
        const saveApiPreset = () => {
            const cfg = getSettings();
            const preset = cfg.rewriterApiPresets.find(item => item.id === cfg.rewriterApiPresetId);
            if (!preset) return;
            // API Manager sets all inputs before dispatching their change events.
            // Save the whole form before a render reads the preset back into it.
            const values = Object.fromEntries(API_PRESET_FIELDS.map(field => [field, q(`rw_rewriter_api_${field}`).value]));
            if (API_PRESET_FIELDS.every(field => (preset[field] || '') === values[field])) return;
            resetRewriterOperations();
            if (preset.url !== values.url || preset.key !== values.key) {
                const next = { ...preset, ...values };
                onRoute({ rewriterApiPresets: cfg.rewriterApiPresets.map(item => item === preset ? next : item) });
            } else {
                Object.assign(preset, values);
                saveSettings();
            }
            renderModelsTab();
            renderOverview();
        };
        for (const field of API_PRESET_FIELDS) {
            on(`rw_rewriter_api_${field}`, 'change', saveApiPreset);
        }
        on('rw_rewriter_profile', 'change', e => {
            onRoute({ profileId: e.target.value });
            renderModelsTab();
        });
        on('rw_rewriter_model_list', 'change', e => {
            const list = e.currentTarget;
            const input = q(list.slot);
            input.value = list.value;
            // Keep the existing per-route save paths, including API Manager's whole-form fill.
            input.dispatchEvent(new Event('change', { bubbles: true }));
            if (!list.value && list.slot === 'rw_rewriter_api_model') input.focus();
        });
        on('rw_rewriter_model', 'input', e => {
            onRoute({ model: e.target.value.trim() });
            updateRewriterRouteHint();
        });
        on('rw_rewriter_model', 'change', e => {
            const trimmed = e.target.value.trim();
            if (e.target.value !== trimmed) e.target.value = trimmed;
            onRoute({ model: trimmed });
            const route = getRouting();
            renderRewriterModels(route, false);
            updateRewriterRouteHint(route);
        });
        on('rw_rewriter_preset_label', 'click', () => q('rw_rewriter_preset').focus());
        on('rw_rewriter_custom_key_vis', 'click', () => {
            const inp = q('rw_rewriter_api_key');
            const btn = q('rw_rewriter_custom_key_vis');
            if (!inp) return;
            const show = inp.type === 'password';
            inp.type = show ? 'text' : 'password';
            if (btn) btn.innerHTML = show ? ICONS.eyeOff : ICONS.eye;
        });
        on('rw_rewriter_copy_critic_btn', 'click', () => {
            const cfg = getSettings();
            const srcUrl = String(cfg.critic?.customApi?.url || '');
            const srcKey = String(cfg.critic?.customApi?.key || '');
            if (!srcUrl.trim() && !srcKey.trim()) {
                globalThis.toastr?.info('阶段 1 审稿模型尚未填写自定义 API 的 URL 或 Key。');
                return;
            }
            q('rw_rewriter_api_url').value = srcUrl;
            q('rw_rewriter_api_key').value = srcKey;
            saveApiPreset();
            globalThis.toastr?.success('已复制审稿模型的 API Base URL 与 Key。');
        });
        on('rw_rewriter_test_btn', 'click', async e => {
            saveApiPreset();
            const { signal } = rewriterOperations;
            const cfg = getSettings();
            const preset = cfg.rewriterApiPresets.find(item => item.id === cfg.rewriterApiPresetId);
            const check = validateRewriterCustomConfig(preset);
            if (!check.ok) {
                globalThis.toastr?.warning(check.error);
                return;
            }
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = '测试中…';
            try {
                const res = await testAuxConnection({
                    apiMode: 'custom_openai',
                    maxTokens: 1024,
                    timeoutSec: 45,
                    customApi: {
                        ...(preset || {}),
                        temperature: 0.2,
                        stream: false,
                    },
                }, '重写模型连通测试', signal);
                if (disposed || signal.aborted) return;
                globalThis.toastr?.success(`重写模型连通成功 (${formatDuration(res.elapsedMs)})：${res.preview}`);
            } catch (err) {
                if (!disposed && !signal.aborted) globalThis.toastr?.error(`重写模型测试失败：${err.message}`);
            } finally {
                if (!disposed) {
                    btn.disabled = false;
                    btn.textContent = '测试重写模型连通';
                }
            }
        });
        on('rw_rewriter_preset', 'change', e => {
            onPresetRoute?.({ rewriterPreset: e.target.value });
            updateRewriterRouteHint();
            renderOverview();
        });
        on('rw_rewriter_preset_prompts_only', 'change', e => {
            onPresetRoute?.({ rewriterPresetPromptsOnly: e.target.checked });
            updateRewriterRouteHint();
            renderOverview();
        });

        // Rewriter extra prompt injection bindings
        on('rw_rwprompt_enabled', 'change', e => {
            const cfg = getSettings();
            cfg.rewriterPrompt.enabled = e.target.checked;
            saveSettings();
            updateRewriterPromptStatusHeader(cfg);
            renderOverview();
        });
        on('rw_rwprompt_strip_prefill', 'change', e => {
            const cfg = getSettings();
            cfg.rewriterPrompt.stripTrailingPrefill = e.target.checked;
            saveSettings();
            updateRewriterPromptStatusHeader(cfg);
            renderOverview();
        });
        const addRewriterPromptTemplate = tplKey => {
            const cfg = getSettings();
            const created = createEntryFromTemplate(tplKey);
            cfg.rewriterPrompt.entries.push(created);
            saveSettings();
            renderRewriterPromptSection(cfg, { forceRebuild: true });
            renderOverview();
            globalThis.toastr?.success(`已添加「${created.name}」${cfg.rewriterPrompt.enabled ? '' : '（记得开启上方总开关生效）'}`);
        };
        on('rw_rwprompt_tpl_skip_cot', 'click', () => addRewriterPromptTemplate('skip_cot'));
        on('rw_rwprompt_tpl_skip_mvu', 'click', () => addRewriterPromptTemplate('skip_cot_keep_mvu'));
        on('rw_rwprompt_tpl_dual_prose', 'click', () => addRewriterPromptTemplate('dual_prose_only'));
        on('rw_rwprompt_add_blank', 'click', () => addRewriterPromptTemplate(''));

        const rwPromptList = q('rw_rwprompt_list');
        if (rwPromptList) {
            rwPromptList.addEventListener('click', e => {
                const btn = e.target.closest?.('[data-rwp-action]');
                if (!btn) return;
                const card = btn.closest('[data-rwp-id]');
                const id = card?.dataset?.rwpId;
                if (!id) return;
                const cfg = getSettings();
                const list = cfg.rewriterPrompt?.entries;
                if (!Array.isArray(list)) return;
                const idx = list.findIndex(item => item.id === id);
                if (idx < 0) return;
                const action = btn.dataset.rwpAction;
                if (action === 'up' && idx > 0) {
                    [list[idx - 1], list[idx]] = [list[idx], list[idx - 1]];
                } else if (action === 'down' && idx < list.length - 1) {
                    [list[idx], list[idx + 1]] = [list[idx + 1], list[idx]];
                } else if (action === 'delete') {
                    list.splice(idx, 1);
                } else {
                    return;
                }
                saveSettings();
                renderRewriterPromptSection(cfg, { forceRebuild: true });
                renderOverview();
            });

            rwPromptList.addEventListener('input', e => {
                const target = e.target;
                const field = target?.dataset?.rwpField;
                if (!field || !['name', 'content', 'depth'].includes(field)) return;
                const card = target.closest?.('[data-rwp-id]');
                const id = card?.dataset?.rwpId;
                if (!id) return;
                const cfg = getSettings();
                const entry = cfg.rewriterPrompt?.entries?.find(item => item.id === id);
                if (!entry) return;
                if (field === 'depth') {
                    entry.depth = Math.max(0, Math.min(20, Math.floor(Number(target.value) || 0)));
                } else {
                    entry[field] = target.value;
                    if (field === 'content') {
                        const charsEl = card.querySelector('[data-rwp-chars]');
                        if (charsEl) charsEl.textContent = `${target.value.length} 字`;
                    }
                }
                saveSettings();
                updateRewriterPromptStatusHeader(cfg);
            });

            rwPromptList.addEventListener('change', e => {
                const target = e.target;
                const field = target?.dataset?.rwpField;
                if (!field || !['enabled', 'scope', 'position', 'role', 'depth'].includes(field)) return;
                const card = target.closest?.('[data-rwp-id]');
                const id = card?.dataset?.rwpId;
                if (!id) return;
                const cfg = getSettings();
                const entry = cfg.rewriterPrompt?.entries?.find(item => item.id === id);
                if (!entry) return;
                if (field === 'enabled') {
                    entry.enabled = Boolean(target.checked);
                    card.classList.toggle('is-disabled', !entry.enabled);
                } else if (field === 'depth') {
                    const v = Math.max(0, Math.min(20, Math.floor(Number(target.value) || 0)));
                    entry.depth = v;
                    target.value = String(v);
                } else {
                    entry[field] = target.value;
                    if (field === 'position') {
                        const depthWrap = card.querySelector('[data-rwp-depth-wrap]');
                        if (depthWrap) depthWrap.style.display = entry.position === 'in_chat' ? '' : 'none';
                    }
                }
                saveSettings();
                updateRewriterPromptStatusHeader(cfg);
                renderOverview();
            });
        }
        on('rw_defer_mvu_extra', 'change', e => {
            getSettings().deferMvuExtraAnalysis = e.target.checked;
            saveSettings();
            renderModelsTab();
        });
        on('rw_defer_db_update', 'change', e => {
            getSettings().deferDatabaseUpdate = e.target.checked;
            saveSettings();
            renderModelsTab();
        });
        on('rw_defer_so_diagnose', 'change', e => {
            getSettings().deferStoryOracleDiagnose = e.target.checked;
            saveSettings();
            renderOverview();
            renderModelsTab();
        });
        on('rw_rewriter_refresh_btn', 'click', async e => {
            const { signal } = rewriterOperations;
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = '刷新中…';
            try {
                await onRefreshModels(signal);
                if (disposed || signal.aborted) return;
                renderModelsTab();
                globalThis.toastr?.success('已刷新重写模型列表');
            } catch (err) {
                if (!disposed && !signal.aborted) globalThis.toastr?.warning(err.message);
            } finally {
                if (!disposed) {
                    btn.disabled = false;
                    btn.textContent = '刷新可用模型';
                }
            }
        });

        // Analyzer config
        on('rw_analyzer_api_mode', 'change', e => {
            getSettings().analyzer.apiMode = e.target.value;
            saveSettings();
            renderModelsTab();
        });
        on('rw_analyzer_profile_id', 'change', e => {
            getSettings().analyzer.profileId = e.target.value;
            saveSettings();
        });
        on('rw_analyzer_url', 'input', e => { getSettings().analyzer.customApi.url = e.target.value; saveSettings(); });
        on('rw_analyzer_key', 'input', e => { getSettings().analyzer.customApi.key = e.target.value; saveSettings(); });
        on('rw_analyzer_model', 'input', e => { getSettings().analyzer.customApi.model = e.target.value; saveSettings(); });
        for (const [id, key] of [['rw_analyzer_url', 'url'], ['rw_analyzer_key', 'key'], ['rw_analyzer_model', 'model']]) {
            on(id, 'change', e => {
                const cleaned = e.target.value.replace(/[\r\n]+/g, '').trim();
                if (e.target.value !== cleaned) e.target.value = cleaned;
                getSettings().analyzer.customApi[key] = cleaned;
                saveSettings();
            });
        }
        on('rw_analyzer_temp', 'input', e => {
            const raw = e.target.value;
            const num = raw === '' ? 0.4 : Number(raw);
            getSettings().analyzer.customApi.temperature = Number.isFinite(num) ? num : 0.4;
            saveSettings();
        });
        on('rw_analyzer_key_vis', 'click', () => {
            const inp = q('rw_analyzer_key');
            const btn = q('rw_analyzer_key_vis');
            if (!inp) return;
            const show = inp.type === 'password';
            inp.type = show ? 'text' : 'password';
            if (btn) btn.innerHTML = show ? ICONS.eyeOff : ICONS.eye;
        });
        on('rw_analyzer_fetch_btn', 'click', async e => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = '拉取中…';
            try {
                const a = getSettings().analyzer.customApi;
                const models = await fetchAuxCustomModels({ url: a.url, key: a.key });
                if (disposed) return;
                const dl = q('rw_analyzer_model_datalist');
                if (dl) dl.innerHTML = models.map(m => `<option value="${escapeHtml(m)}"></option>`).join('');
                globalThis.toastr?.success(`成功拉取 ${models.length} 个分析模型`);
            } catch (err) {
                if (disposed) return;
                onDiagnosticError?.('analyzer-models-failed', err);
                globalThis.toastr?.error(err.message);
            } finally {
                if (!disposed) {
                    btn.disabled = false;
                    btn.textContent = '拉取模型';
                }
            }
        });
        on('rw_analyzer_test_btn', 'click', async e => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = '测试中…';
            try {
                const res = await testAuxConnection(resolveAnalyzerConfig(getSettings()), '分析模型连通测试');
                if (disposed) return;
                globalThis.toastr?.success(`分析模型连通成功 (${formatDuration(res.elapsedMs)})：${res.preview}`);
            } catch (err) {
                if (disposed) return;
                onDiagnosticError?.('analyzer-connection-failed', err);
                globalThis.toastr?.error(`分析模型测试失败：${err.message}`);
            } finally {
                if (!disposed) {
                    btn.disabled = false;
                    btn.textContent = '测试分析模型连通';
                }
            }
        });

        // Diff controls
        on('rw_diff_floor', 'change', e => {
            diffState.floorIndex = Number(e.target.value);
            diffState.baseSwipe = 0;
            diffState.targetSwipe = null;
            renderDiffTab();
        });
        on('rw_diff_base', 'change', e => { diffState.baseSwipe = Number(e.target.value); renderDiffTab(); });
        on('rw_diff_target', 'change', e => { diffState.targetSwipe = Number(e.target.value); renderDiffTab(); });
        on('rw_diff_refresh_btn', 'click', () => renderDiffTab());
        on('rw_diff_first_last_btn', 'click', () => {
            diffState.baseSwipe = 0;
            diffState.targetSwipe = null;
            renderDiffTab();
        });
        on('rw_diff_swap_btn', 'click', () => {
            const baseVal = q('rw_diff_base')?.value;
            const targetVal = q('rw_diff_target')?.value;
            const curBase = baseVal !== undefined && baseVal !== '' ? Number(baseVal) : diffState.baseSwipe;
            const curTarget = targetVal !== undefined && targetVal !== '' ? Number(targetVal) : diffState.targetSwipe;
            if (!Number.isFinite(curBase) || !Number.isFinite(curTarget)) return;
            diffState.baseSwipe = curTarget;
            diffState.targetSwipe = curBase;
            renderDiffTab();
        });
        q('rw_diff_view_seg')?.querySelectorAll('.rw-seg-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                diffState.viewMode = btn.dataset.view;
                q('rw_diff_view_seg')?.querySelectorAll('.rw-seg-btn').forEach(b => b.classList.toggle('is-active', b === btn));
                renderDiffTab();
            });
        });
        on('rw_diff_strip_analysis', 'change', e => { diffState.stripAnalysis = e.target.checked; renderDiffTab(); });
        on('rw_diff_fold_equal', 'change', e => { diffState.foldUnchanged = e.target.checked; renderDiffTab(); });
        on('rw_diff_ai_run_btn', 'click', () => void handleRunAiComparison());
        on('rw_diff_ai_abort_btn', 'click', () => diffState.aiAbort?.abort());
        on('rw_diff_apply_advice_btn', 'click', () => {
            const advice = diffState.lastReport?.nextAdvice;
            if (!advice) return;
            void onApplyQuickAndRewrite?.(advice, 'append');
        });
        on('rw_diff_send_lab_btn', 'click', () => {
            const rep = diffState.lastReport;
            const reportTa = q('rw_lab_report');
            if (reportTa && rep) {
                reportTa.value = rep.displayMarkdown || rep.raw;
            }
            switchTab('promptlab');
        });

        // Prompt Lab controls
        on('rw_lab_target', 'change', e => {
            labState.targetKey = e.target.value;
            renderPromptLabTab();
        });
        on('rw_lab_run_btn', 'click', () => void handleRunPromptOptimize());
        on('rw_lab_abort_btn', 'click', () => labState.abort?.abort());
        on('rw_lab_apply_overwrite_btn', 'click', () => applyOptimizedPrompt('overwrite'));
        on('rw_lab_apply_new_btn', 'click', () => applyOptimizedPrompt('new'));
        on('rw_lab_copy_btn', 'click', async () => {
            const txt = q('rw_lab_opt_editor')?.value || '';
            try {
                await navigator.clipboard.writeText(txt);
                globalThis.toastr?.success('已复制优化版提示词全文');
            } catch {
                globalThis.toastr?.info('请手动从编辑框全选复制');
            }
        });
        on('rw_lab_opt_editor', 'input', e => {
            if (!labState.originalText) return;
            const diff = computeTextDiff(labState.originalText, e.target.value, { stripAnalysis: false });
            const canvas = q('rw_lab_diff_canvas');
            if (canvas) canvas.innerHTML = renderDiffHtml(diff, { viewMode: 'inline', foldUnchanged: false });
        });

        // Feedback Library controls
        q('rw_lib_scope_seg')?.querySelectorAll('[data-lib-scope]').forEach(btn => {
            btn.addEventListener('click', () => {
                libScopeFilter = btn.dataset.libScope;
                selectedLibId = '';
                renderLibraryTab();
            });
        });
        on('rw_lib_restore_btn', 'click', () => {
            const changed = onRestoreBuiltins?.();
            renderLibraryTab();
            if (changed) globalThis.toastr?.success('已补全缺失的内置提示词套组（你原有的自定义与修改均完好保留）。');
            else globalThis.toastr?.info('所有内置提示词套组均已存在。');
        });
        on('rw_lib_search', 'input', () => renderLibraryTab());
        on('rw_lib_add_btn', 'click', () => {
            const cfg = getSettings();
            const targetScope = libScopeFilter === 'dual'
                ? 'dual'
                : (libScopeFilter === 'unified' ? 'unified' : (cfg.pipelineMode === 'dual' ? 'dual' : 'unified'));
            const sameScopeCount = sortedEntries(cfg, targetScope).length;
            const created = normalizeEntry({
                name: targetScope === 'dual' ? '新双模型审稿意见' : '新修改意见',
                content: '',
                scope: targetScope,
                order: sameScopeCount + 1,
                always: true,
                enabled: true,
            });
            cfg.feedbackEntries.push(created);
            selectedLibId = created.id;
            onLibraryChange?.();
            renderLibraryTab();
        });
        on('rw_lib_export_btn', 'click', () => {
            const blob = new Blob([JSON.stringify({ version: 2, entries: getSettings().feedbackEntries }, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `auto-rewrite-feedback-library-${Date.now()}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        });
        on('rw_lib_import_btn', 'click', () => q('rw_lib_import_file')?.click());
        on('rw_lib_import_file', 'change', async e => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            try {
                const parsed = JSON.parse(await file.text());
                const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.entries) ? parsed.entries : []);
                if (!list.length) throw new Error('JSON 中未找到有效的 entries 数组');
                const cfg = getSettings();
                const fallbackScope = libScopeFilter === 'dual' ? 'dual' : 'unified';
                let imported = 0;
                for (const raw of list) {
                    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
                    const normalized = normalizeEntry({ scope: fallbackScope, ...raw, id: entryId(), builtinKey: undefined });
                    cfg.feedbackEntries.push(normalized);
                    imported++;
                }
                if (!imported) throw new Error('JSON 中未找到可导入的有效意见条目');
                onLibraryChange?.();
                renderLibraryTab();
                globalThis.toastr?.success(`成功追加导入 ${imported} 条修改意见`);
            } catch (err) {
                globalThis.toastr?.error(`导入失败：${err.message}`);
            }
        });

        const getSelectedEntry = () => getSettings().feedbackEntries.find(e => e.id === selectedLibId);
        on('rw_lib_up_btn', 'click', () => {
            const scopeArg = libScopeFilter && libScopeFilter !== 'all' ? libScopeFilter : (getSettings().pipelineMode || 'unified');
            moveEntry(getSettings(), selectedLibId, -1, libScopeFilter === 'all' ? null : scopeArg);
            onLibraryChange?.();
            renderLibraryTab();
        });
        on('rw_lib_down_btn', 'click', () => {
            const scopeArg = libScopeFilter && libScopeFilter !== 'all' ? libScopeFilter : (getSettings().pipelineMode || 'unified');
            moveEntry(getSettings(), selectedLibId, 1, libScopeFilter === 'all' ? null : scopeArg);
            onLibraryChange?.();
            renderLibraryTab();
        });
        on('rw_lib_dup_btn', 'click', () => {
            const cur = getSelectedEntry();
            if (!cur) return;
            const copy = normalizeEntry({ ...structuredClone(cur), id: entryId(), builtinKey: undefined, name: `${cur.name}（副本）` });
            getSettings().feedbackEntries.push(copy);
            selectedLibId = copy.id;
            onLibraryChange?.();
            renderLibraryTab();
        });
        on('rw_lib_del_btn', 'click', () => {
            const cfg = getSettings();
            const idx = cfg.feedbackEntries.findIndex(e => e.id === selectedLibId);
            if (idx < 0) return;
            cfg.feedbackEntries.splice(idx, 1);
            selectedLibId = '';
            onLibraryChange?.();
            renderLibraryTab();
        });
        on('rw_lib_name', 'input', e => { const cur = getSelectedEntry(); if (cur) { cur.name = e.target.value; onLibraryChange?.(); renderLibraryTab(); } });
        on('rw_lib_order', 'input', e => { const cur = getSelectedEntry(); if (cur) { cur.order = Math.max(-9999, Math.min(9999, Math.trunc(Number(e.target.value) || 0))); onLibraryChange?.(); renderLibraryTab(); } });
        on('rw_lib_scope', 'change', e => {
            const cur = getSelectedEntry();
            if (cur) {
                cur.scope = ['unified', 'dual', 'both'].includes(e.target.value) ? e.target.value : 'unified';
                onLibraryChange?.();
                renderLibraryTab();
            }
        });
        on('rw_lib_enabled', 'change', e => { const cur = getSelectedEntry(); if (cur) { cur.enabled = e.target.checked; onLibraryChange?.(); renderLibraryTab(); } });
        on('rw_lib_always', 'change', e => { const cur = getSelectedEntry(); if (cur) { cur.always = e.target.checked; onLibraryChange?.(); renderLibraryTab(); } });
        on('rw_lib_match_mode', 'change', e => { const cur = getSelectedEntry(); if (cur) { cur.match = e.target.value === 'all' ? 'all' : 'any'; onLibraryChange?.(); renderLibraryTab(); } });
        on('rw_lib_content', 'input', e => {
            const cur = getSelectedEntry();
            if (cur) {
                cur.content = e.target.value;
                const cc = q('rw_lib_char_count');
                if (cc) cc.textContent = `${cur.content.length} 字`;
                onLibraryChange?.();
            }
        });
        on('rw_lib_add_preset_btn', 'click', () => {
            const cur = getSelectedEntry();
            const key = q('rw_lib_preset_select')?.value;
            if (!cur || !key) return;
            const found = bindingCatalog().presets.find(p => presetKey(p) === key);
            if (found && !cur.presets.some(p => presetKey(p) === key)) {
                cur.presets.push({ api: found.api, name: found.name });
                onLibraryChange?.();
                renderLibraryTab();
            }
        });
        on('rw_lib_add_char_btn', 'click', () => {
            const cur = getSelectedEntry();
            const avatar = q('rw_lib_char_select')?.value;
            if (!cur || !avatar) return;
            const found = bindingCatalog().characters.find(c => c.avatar === avatar);
            if (found && !cur.characters.some(c => c.avatar === avatar)) {
                cur.characters.push({ avatar: found.avatar, name: found.name });
                onLibraryChange?.();
                renderLibraryTab();
            }
        });

        // History refresh
        for (const id of ['rw_easy_drafts', 'rw_hist_drafts']) {
            on(id, 'toggle', event => renderDeletedDrafts(event.currentTarget));
        }
        on('rw_hist_refresh_btn', 'click', () => renderHistoryTab());
    }

    // ========== SHADOW DOM & HOST LAUNCHERS ==========
    function ensureShadowWorkbench() {
        let host = document.getElementById(HOST_ID);
        if (host && shadowRoot) return;
        if (!host) {
            host = document.createElement('div');
            host.id = HOST_ID;
            document.body.appendChild(host);
        }
        host.style.setProperty('display', 'contents', 'important');
        for (const [prop, val] of Object.entries(INHERITED_RESET)) {
            host.style.setProperty(prop, val, 'important');
        }
        shadowRoot = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
        shadowRoot.textContent = '';
        guardEditableArrowKeys(shadowRoot);

        const link = document.createElement('link');
        link.rel = 'stylesheet';
        const cssUrl = new URL('../workbench.css', import.meta.url);
        cssUrl.searchParams.set('v', VERSION);
        link.href = cssUrl.href;
        shadowRoot.appendChild(link);

        const wrapper = document.createElement('div');
        wrapper.innerHTML = renderWorkbenchMarkup();
        shadowRoot.appendChild(wrapper);

        // Slotted native controls keep the actual <select> as event.target for
        // document-level dropdown beautifiers. All API inputs stay in the shadow tree.
        host.querySelectorAll(':scope > select.rw-route-select').forEach(el => el.remove());
        for (const [id, slot, label] of [
            ['rw_rewriter_model_list', 'rw_rewriter_api_model', '选择重写模型'],
            ['rw_rewriter_preset', 'rw_rewriter_preset', '重写专用对话补全预设'],
        ]) {
            const select = document.createElement('select');
            select.id = id;
            select.slot = slot;
            select.className = 'rw-route-select';
            select.setAttribute('aria-label', label);
            host.appendChild(select);
        }

        const overlay = q('rw_overlay');
        if (overlay && !isOpen) {
            overlay.style.visibility = 'hidden';
            overlay.style.pointerEvents = 'none';
        }
        bindWorkbenchEvents();
    }

    function orbPosKey() {
        return isMobileViewport() ? 'orbPosMobile' : 'orbPos';
    }

    function clampOrbPos(x, y) {
        const mobile = isMobileViewport();
        const margin = mobile ? 8 : 10;
        const bottomClearance = mobile ? 14 : 10;
        const size = mobile ? 44 : 48;
        const vw = window.visualViewport?.width || window.innerWidth || 1024;
        const vh = window.visualViewport?.height || window.innerHeight || 768;
        const maxX = Math.max(margin, vw - size - margin);
        const maxY = Math.max(margin, vh - size - bottomClearance);
        return {
            x: Math.round(Math.min(maxX, Math.max(margin, Number(x) || 0))),
            y: Math.round(Math.min(maxY, Math.max(margin, Number(y) || 0))),
        };
    }

    function applyOrbPosition() {
        const orb = q('rw_orb');
        if (!orb) return;
        const saved = getSettings().ui?.[orbPosKey()];
        if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
            const pos = clampOrbPos(saved.x, saved.y);
            orb.style.left = `${pos.x}px`;
            orb.style.top = `${pos.y}px`;
        } else {
            const vw = window.visualViewport?.width || window.innerWidth || 1024;
            const vh = window.visualViewport?.height || window.innerHeight || 768;
            const mobile = isMobileViewport();
            const def = mobile
                ? clampOrbPos(vw - 54, Math.max(72, vh - 164))
                : clampOrbPos(vw - 66, vh - 148);
            orb.style.left = `${def.x}px`;
            orb.style.top = `${def.y}px`;
        }
    }

    function syncOrbVisibility(show) {
        const orb = q('rw_orb');
        if (!orb) return;
        orb.style.display = show ? 'flex' : 'none';
        if (show) applyOrbPosition();
    }

    function syncEntryIndicators(cfg = getSettings(), v = getView()) {
        const active = Boolean(cfg.auto);
        const topBtn = document.getElementById(TOPBAR_BTN_ID);
        if (topBtn) {
            topBtn.classList.toggle('starw-active', active);
            topBtn.classList.toggle('starw-busy', v.busy);
        }

        const orb = q('rw_orb');
        if (orb) orb.classList.toggle('is-busy', v.busy);
        const orbDot = q('rw_orb_dot');
        if (orbDot) orbDot.classList.toggle('is-on', active);

        const autoToggle = q('rw_auto_toggle');
        if (autoToggle) autoToggle.checked = active;
        const easyAutoToggle = q('rw_easy_auto_toggle');
        if (easyAutoToggle) easyAutoToggle.checked = active;
        for (const prefix of ['rw_easy_', 'rw_']) {
            for (const [id, key] of draftRemovalSwitches) {
                const toggle = q(prefix + id);
                if (toggle) toggle.checked = Boolean(cfg[key]);
            }
            const showBar = q(prefix + 'show_message_bar');
            if (showBar) showBar.checked = cfg.ui.showMessageBar !== false;
        }
        const autoDot = q('rw_auto_dot');
        if (autoDot) autoDot.classList.toggle('is-on', active);
        const autoText = q('rw_auto_text');
        if (autoText) autoText.textContent = active ? '自动重写开' : '自动重写';

        const modeBadge = q('rw_badge_mode');
        if (modeBadge) modeBadge.textContent = cfg.pipelineMode === 'dual' ? '双模型' : '一体化';
        const libBadge = q('rw_badge_lib');
        if (libBadge) libBadge.textContent = String(composedFeedback(cfg).entries.length);

        // Progress capsule for independent critic stage, or fallback when bottom bar is hidden
        const barMode = normalizeChatBarMode(cfg.ui?.chatBarMode);
        const prog = q('rw_progress');
        const progText = q('rw_progress_text');
        if (prog && progText) {
            const showProg = v.busy && (v.stage === 'critique' || barMode === 'hidden');
            prog.style.display = showProg ? 'flex' : 'none';
            if (showProg) progText.textContent = v.status || (v.stage === 'critique' ? '正在执行独立审稿…' : '正在重写正文…');
        }
    }

    function syncTopBarButton(enabled) {
        if (topbarTimer) { clearInterval(topbarTimer); topbarTimer = null; }
        if (!enabled) {
            document.getElementById(TOPBAR_BTN_ID)?.remove();
            return;
        }
        const tryInject = () => {
            const holder = document.getElementById('top-settings-holder');
            if (!holder) return false;
            if (document.getElementById(TOPBAR_BTN_ID)) { syncEntryIndicators(); return true; }
            const btn = document.createElement('div');
            btn.id = TOPBAR_BTN_ID;
            btn.className = 'drawer';
            btn.innerHTML = `<div class="drawer-toggle"><div class="drawer-icon fa-solid fa-feather-pointed fa-fw closedIcon" title="正文重写 · 审校工作台"></div></div>`;
            btn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); openWorkbench(); });
            const personaBtn = document.getElementById('persona-management-button');
            if (personaBtn) personaBtn.before(btn);
            else holder.appendChild(btn);
            syncEntryIndicators();
            return true;
        };
        if (tryInject()) return;
        let attempts = 0;
        topbarTimer = setInterval(() => {
            if (tryInject() || ++attempts > 60) { clearInterval(topbarTimer); topbarTimer = null; }
        }, 500);
    }

    function injectWandMenuEntry() {
        if (menuTimer) { clearInterval(menuTimer); menuTimer = null; }
        const tryInject = () => {
            const menu = document.getElementById('extensionsMenu');
            if (!menu) return false;
            if (document.getElementById(MENU_ITEM_ID)) return true;
            const item = document.createElement('div');
            item.id = MENU_ITEM_ID;
            item.className = 'list-group-item flex-container flexGap5 interactable';
            item.tabIndex = 0;
            item.setAttribute('role', 'button');
            item.title = '打开墨韵审校 · 正文重写工作台';
            item.innerHTML = `<i class="fa-solid fa-feather-pointed extensionsMenuExtensionButton" aria-hidden="true"></i><span>正文重写工作台</span>`;
            item.addEventListener('click', e => {
                e.preventDefault();
                e.stopPropagation();
                openWorkbench();
                if (window.jQuery) window.jQuery('#extensionsMenu').hide();
            });
            menu.appendChild(item);
            return true;
        };
        if (tryInject()) return;
        let attempts = 0;
        menuTimer = setInterval(() => {
            if (tryInject() || ++attempts > 60) { clearInterval(menuTimer); menuTimer = null; }
        }, 500);
    }

    // ========== COMPACT CHAT MESSAGE BOTTOM BAR ==========
    function currentBarFloorKey(viewState) {
        const reply = viewState?.reply;
        return reply ? `${reply.key}::${reply.index}` : '';
    }

    function makeBar() {
        const root = document.createElement('div');
        root.className = 'auto-rewrite-footer';
        root.innerHTML = `
          <div class="auto-rewrite-collapsed-row" data-collapsed-row hidden>
            <button type="button" class="auto-rewrite-btn auto-rewrite-collapse-pill" data-bar-expand title="展开正文重写工具栏">
              <span class="auto-rewrite-pill-seal">校</span>
              <span data-collapsed-label>审校工具</span>
              <span class="auto-rewrite-pill-dot" data-collapsed-dot hidden></span>
              <i class="fa-solid fa-chevron-down" aria-hidden="true"></i>
            </button>
            <span class="auto-rewrite-meta" data-collapsed-meta hidden>
              <span class="auto-rewrite-indicator" data-collapsed-indicator hidden></span>
              <span data-collapsed-caption></span>
              <span data-collapsed-time hidden></span>
            </span>
          </div>
          <div class="auto-rewrite-bar-row" data-expanded-row>
            <button type="button" class="auto-rewrite-btn is-reuse" data-reuse-rewrite hidden title="跳过阶段 1 独立审稿，直接复用已保存的审稿意见执行阶段 2 重写"><i class="fa-solid fa-bolt"></i><span>复用审稿重写</span></button>
            <button type="button" class="auto-rewrite-btn is-primary" data-rewrite><i class="fa-solid fa-pen-nib"></i><span>重写正文</span></button>
            <button type="button" class="auto-rewrite-btn" data-view-critique hidden title="查看、编辑或清除本楼已保存的独立审稿意见"><i class="fa-solid fa-file-lines"></i><span>审稿单</span></button>
            <button type="button" class="auto-rewrite-btn" data-quick-toggle title="临时输入本轮即时修改意见"><i class="fa-solid fa-comment-dots"></i><span>即时意见</span><span class="auto-rewrite-quick-dot" data-quick-dot hidden></span></button>
            <button type="button" class="auto-rewrite-btn" data-jump hidden><i class="fa-solid fa-clock-rotate-left"></i><span>查看原稿</span></button>
            <button type="button" class="auto-rewrite-btn" data-restore-draft hidden title="将初稿恢复到本楼层末尾，不切换当前版本"><i class="fa-solid fa-rotate-left"></i><span>恢复初稿</span></button>
            <button type="button" class="auto-rewrite-btn" data-diff hidden title="打开多版本逐字对比与 AI 审析"><i class="fa-solid fa-code-compare"></i><span>对比</span></button>
            <span class="auto-rewrite-mode-badge" data-mode-badge title="点击进入流水线与模型配置">一体化</span>
            <label class="auto-rewrite-auto-label" title="开启后每轮新回复自动重写"><input type="checkbox" data-auto /><span>自动重写</span></label>
            <button type="button" class="auto-rewrite-btn" data-studio title="打开正文重写独立工作台"><i class="fa-solid fa-sliders"></i><span>工作台</span></button>
            <button type="button" class="auto-rewrite-btn auto-rewrite-collapse-btn" data-bar-collapse title="折叠底部工具栏（也可在工作台外观设为完全隐藏）"><i class="fa-solid fa-chevron-up" aria-hidden="true"></i><span>收起</span></button>
            <span class="auto-rewrite-meta" data-meta hidden>
              <span class="auto-rewrite-indicator" data-indicator hidden></span>
              <span data-caption></span>
              <span data-time hidden></span>
            </span>
          </div>
          <div class="auto-rewrite-quick-box" data-quick-box hidden>
            <button type="button" class="auto-rewrite-btn" data-quick-mode>追加</button>
            <textarea class="auto-rewrite-quick-input" data-quick-input rows="1" placeholder="输入即时修改意见…（Ctrl+Enter 立即重写）"></textarea>
            <button type="button" class="auto-rewrite-btn is-primary" data-quick-run>立即重写</button>
          </div>`;

        const quickInput = root.querySelector('[data-quick-input]');
        const resizeQuick = () => {
            quickInput.style.height = 'auto';
            quickInput.style.height = `${Math.min(quickInput.scrollHeight + 2, 96)}px`;
        };

        root.querySelector('[data-bar-expand]').addEventListener('click', () => {
            tempExpandedFloorKey = currentBarFloorKey(shown);
            renderBar();
        });
        root.querySelector('[data-bar-collapse]').addEventListener('click', () => {
            const cfg = getSettings();
            const curMode = normalizeChatBarMode(cfg.ui?.chatBarMode);
            if (curMode === 'collapsed') {
                tempExpandedFloorKey = '';
                renderBar();
                return;
            }
            cfg.ui.chatBarMode = 'collapsed';
            tempExpandedFloorKey = '';
            saveSettings();
            sync();
            renderBar();
            globalThis.toastr?.info('已折叠消息底部栏（点「校」胶囊可随时展开，或在工作台外观中设为完全隐藏）', '墨韵审校');
        });
        root.querySelector('[data-reuse-rewrite]').addEventListener('click', () => void onReuseCritiqueRewrite?.(shown?.reply));
        root.querySelector('[data-view-critique]').addEventListener('click', () => openSavedCritiqueDialog(shown?.reply, shown?.savedCritique));
        root.querySelector('[data-rewrite]').addEventListener('click', () => onRewrite(shown?.reply));
        root.querySelector('[data-quick-toggle]').addEventListener('click', () => {
            const nextOpen = !shown?.quick?.open;
            onQuickChange?.({ open: nextOpen });
            if (nextOpen) requestAnimationFrame(() => { resizeQuick(); quickInput.focus(); });
        });
        quickInput.addEventListener('input', () => { resizeQuick(); onQuickChange?.({ text: quickInput.value }); });
        quickInput.addEventListener('keydown', e => {
            e.stopPropagation();
            if (e.isComposing || e.keyCode === 229) return;
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                if (!root.querySelector('[data-quick-run]').disabled) onRewrite(shown?.reply);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                onQuickChange?.({ open: false });
            }
        });
        root.querySelector('[data-quick-mode]').addEventListener('click', () => {
            onQuickChange?.({ mode: shown?.quick?.mode === 'replace' ? 'append' : 'replace' });
        });
        root.querySelector('[data-quick-run]').addEventListener('click', () => onRewrite(shown?.reply));
        root.querySelector('[data-restore-draft]').addEventListener('click', () => onRestoreDraft(shown?.deletedDraft));
        root.querySelector('[data-jump]').addEventListener('click', () => {
            if (shown?.busy) void onVersions();
            else onJump(shown?.reply, shown?.link?.target);
        });
        root.querySelector('[data-diff]').addEventListener('click', () => {
            const idx = shown?.reply?.index;
            openWorkbench('diff', { floorIndex: idx, baseSwipe: 0, targetSwipe: null });
        });
        root.querySelector('[data-mode-badge]').addEventListener('click', () => openWorkbench('models'));
        root.querySelector('[data-mode-badge]').style.cursor = 'pointer';
        root.querySelector('[data-auto]').addEventListener('change', e => { onAuto(e.target.checked); sync(); refresh(); });
        root.querySelector('[data-studio]').addEventListener('click', () => openWorkbench('overview'));
        return root;
    }

    function ensureBarVisible(forceBottom = false) {
        if (!bar?.isConnected || bar.hidden) return;
        const chat = document.getElementById('chat');
        if (!chat) return;
        const chatRect = chat.getBoundingClientRect();
        const barRect = bar.getBoundingClientRect();
        if (barRect.height <= 0) return;
        const clippedBottom = barRect.bottom - (chatRect.bottom - 10);
        const partiallyVisible = barRect.top < chatRect.bottom && clippedBottom > 1;
        const nearBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight <= 180;
        if (partiallyVisible || (forceBottom && nearBottom && clippedBottom > 1)) {
            chat.scrollTop += Math.ceil(clippedBottom);
        }
    }

    // ========== AUTO-CHECK & ONE-CLICK SELF-UPDATE ==========
    function setUpdateButtonsState({ disabled, text }) {
        for (const id of ['rw_update_btn', 'rw_ui_update_btn']) {
            const btn = q(id);
            if (!btn) continue;
            if (disabled !== undefined) btn.disabled = Boolean(disabled);
            if (text !== undefined) btn.textContent = text;
        }
    }

    const formatVersionTag = v => (/^\d/.test(String(v || '')) ? `v${v}` : String(v || ''));

    function renderUpdateBadge() {
        const topBtn = q('rw_update_btn');
        const pageBtn = q('rw_ui_update_btn');
        const orb = q('rw_orb');
        const hasNew = Boolean(latestRemoteVersion);
        const verTag = formatVersionTag(latestRemoteVersion);
        if (orb) {
            orb.classList.toggle('has-update', hasNew);
            orb.title = hasNew
                ? `发现新版本 ${verTag}！点击打开工作台一键更新 · 按住可拖动位置`
                : '点击打开墨韵审校工作台 · 按住可自由拖动位置';
        }
        if (topBtn) {
            topBtn.classList.toggle('has-update', hasNew);
            topBtn.textContent = hasNew ? `更新 ${verTag}` : `v${VERSION} ↻`;
            topBtn.title = hasNew
                ? `发现新版本 ${verTag}（当前 v${VERSION}），点击一键更新`
                : '点击检查并一键更新插件';
        }
        if (pageBtn) {
            pageBtn.textContent = hasNew ? `立即更新至 ${verTag}` : '检查并一键更新';
        }
    }

    async function runSilentUpdateCheck() {
        if (updateCheckDone || disposed) return;
        if (getSettings().ui?.autoCheckUpdate === false) return;
        updateCheckDone = true;
        const res = await checkRemoteUpdate({ timeoutMs: 8000, includeGitCheck: false });
        if (disposed) return;
        if (res.ok && res.hasUpdate) {
            latestRemoteVersion = res.remoteVersion;
            renderUpdateBadge();
            globalThis.toastr?.info(`发现新版本 ${formatVersionTag(res.remoteVersion)}（当前 v${VERSION}），可在工作台顶栏一键更新。`, '墨韵审校');
        }
    }

    async function executeSelfUpdateFlow() {
        setUpdateButtonsState({ disabled: true, text: '正在更新…' });
        try {
            const res = await triggerStExtensionUpdate();
            if (disposed) return;
            if (res.ok) {
                if (res.isUpToDate) {
                    globalThis.toastr?.info(`本地扩展（${res.extensionName}）已是仓库最新提交。如界面仍是旧版，请 Ctrl+F5 强制刷新页面。`, '墨韵审校');
                } else {
                    latestRemoteVersion = '';
                    renderUpdateBadge();
                    openDialog(
                        '插件更新成功',
                        `<div class="rw-card-desc">已将 <b>${escapeHtml(res.extensionName)}</b> 更新至最新提交 <code>${escapeHtml(res.shortCommitHash || 'latest')}</code>。<br>点击下方按钮立即刷新页面即可加载新版（所有设置、意见仓库与历史快照均会自动保留）。</div>`,
                        [
                            { label: '立即刷新页面生效', className: 'rw-btn-primary', onClick: () => window.location.reload() },
                            { label: '稍后手动刷新', isCancel: true, onClick: () => closeDialog() },
                        ],
                    );
                }
                return;
            }

            const hint = res.likelyManualInstall
                ? `检测到本地目录 <b>${escapeHtml(res.extensionName)}</b> 不是通过 Git 克隆安装的（例如手动解压了 zip），因此酒馆无法直接执行 git pull。<br><br>建议：移走旧目录后，在酒馆「扩展 → 安装扩展」粘贴下方 GitHub 仓库链接安装，以后即可在工作台内一键更新：`
                : `调用酒馆更新接口失败：${escapeHtml(res.error)}<br><br>也可以直接在酒馆「管理扩展」中更新，或粘贴下方链接重新安装：`;

            openDialog(
                '无法直接拉取更新',
                `<div class="rw-card-desc">${hint}</div><input type="text" class="rw-input rw-mono" readonly value="${escapeHtml(REPO_URL)}" />`,
                [
                    {
                        label: '复制 GitHub 链接',
                        className: 'rw-btn-primary',
                        onClick: async () => {
                            try {
                                await navigator.clipboard.writeText(REPO_URL);
                                globalThis.toastr?.success('已复制 GitHub 仓库链接。', '墨韵审校');
                            } catch {
                                globalThis.toastr?.info(REPO_URL, '请手动复制链接');
                            }
                        },
                    },
                    { label: '关闭', isCancel: true, onClick: () => closeDialog() },
                ],
            );
        } finally {
            if (!disposed) {
                setUpdateButtonsState({ disabled: false });
                renderUpdateBadge();
            }
        }
    }

    async function handleUpdateButtonClick() {
        setUpdateButtonsState({ disabled: true, text: '检查中…' });
        let check;
        try {
            check = await checkRemoteUpdate({ timeoutMs: 8000, includeGitCheck: true });
        } finally {
            if (!disposed) {
                setUpdateButtonsState({ disabled: false });
                renderUpdateBadge();
            }
        }
        if (disposed) return;

        if (!check.ok) onDiagnosticError?.('update-check-failed', new Error(check.error || '更新检查失败'));
        if (check.ok && check.hasUpdate) {
            latestRemoteVersion = check.remoteVersion;
            renderUpdateBadge();
            const verTag = formatVersionTag(check.remoteVersion);
            openDialog(
                `发现新版本 ${verTag}`,
                `<div class="rw-card-desc">当前本地版本：<b>v${escapeHtml(VERSION)}</b> → GitHub 最新版本：<b>${escapeHtml(verTag)}</b>。<br>是否立即调用 SillyTavern 原生更新接口一键拉取新版？</div>`,
                [
                    {
                        label: '立即一键更新',
                        className: 'rw-btn-primary',
                        onClick: () => {
                            closeDialog();
                            void executeSelfUpdateFlow();
                        },
                    },
                    { label: '暂不更新', isCancel: true, onClick: () => closeDialog() },
                ],
            );
            return;
        }

        if (check.ok && !check.hasUpdate) {
            openDialog(
                '当前已是最新版本',
                `<div class="rw-card-desc">本地版本 <b>v${escapeHtml(VERSION)}</b> 与 GitHub 最新版本 <b>v${escapeHtml(check.remoteVersion || VERSION)}</b> 一致。<br>如果仓库刚刚推送了热修提交，你也可以直接强制同步一次。</div>`,
                [
                    {
                        label: '仍然强制同步',
                        onClick: () => {
                            closeDialog();
                            void executeSelfUpdateFlow();
                        },
                    },
                    { label: '关闭', className: 'rw-btn-primary', isCancel: true, onClick: () => closeDialog() },
                ],
            );
            return;
        }

        openDialog(
            '检查远端版本失败',
            `<div class="rw-card-desc">浏览器直连 GitHub 检测失败（${escapeHtml(check.error || '网络不可达')}）。<br>你仍可直接调用酒馆后端尝试拉取更新（走酒馆服务端网络）：</div>`,
            [
                {
                    label: '直接尝试酒馆后端更新',
                    className: 'rw-btn-primary',
                    onClick: () => {
                        closeDialog();
                        void executeSelfUpdateFlow();
                    },
                },
                { label: '取消', isCancel: true, onClick: () => closeDialog() },
            ],
        );
    }

    function renderBar() {
        if (disposed) return;
        const v = getView();
        const cfg = getSettings();
        shown = v;
        syncEntryIndicators(cfg, v);

        const barMode = normalizeChatBarMode(cfg.ui?.chatBarMode);
        if (barMode === 'hidden') {
            bar?.remove();
            inlineNetworkLabel?.classList.remove('auto-rewrite-inline-network');
            inlineNetworkLabel = null;
            wasBusy = v.busy;
            if (v.busy && !clock) clock = setInterval(refresh, 1000);
            if (!v.busy && clock) { clearInterval(clock); clock = null; }
            if (!v.idle && !v.busy && !poll) poll = setTimeout(() => { poll = null; refresh(); }, 250);
            return;
        }

        const host = v.reply && document.querySelector(`#chat > .mes[mesid="${v.reply.index}"]`);
        const mountTarget = host?.querySelector('.mes_block') || host;
        if (bar?.parentElement && bar.parentElement !== mountTarget) bar.remove();
        if (!mountTarget) {
            inlineNetworkLabel?.classList.remove('auto-rewrite-inline-network');
            inlineNetworkLabel = null;
            clearInterval(clock);
            clock = null;
            clearTimeout(poll);
            poll = null;
            return;
        }
        if (!bar) bar = makeBar();
        const mountedNew = bar.parentElement !== mountTarget;
        if (mountedNew) mountTarget.append(bar);

        const enteredBusy = v.busy && !wasBusy;
        wasBusy = v.busy;
        if (enteredBusy || mountedNew) {
            requestAnimationFrame(() => ensureBarVisible(true));
        }

        const isDual = v.pipelineMode === 'dual';
        const hasSavedCritique = isDual && !v.busy && Boolean(v.savedCritique);
        const quick = v.quick ?? { text: '', mode: 'append', open: false };
        const hasQuickText = Boolean(quick.text.trim());
        const caption = v.busy
            ? (v.status || '正在重写…')
            : v.waiting
                ? '等待保存后自动重写…'
                : v.queueStatus || v.blocker || (v.link?.original ? '原稿' : v.stopped ? '已停止，重写稿已保留' : v.link ? `第 ${v.reply.swipeId + 1}/${v.swipeCount} 版` : '');
        const elapsed = v.timing && v.busy ? formatDuration(Date.now() - v.timing.rewriteStartedAt) : '';

        const floorKey = currentBarFloorKey(v);
        const isCollapsed = barMode === 'collapsed' && tempExpandedFloorKey !== floorKey;
        bar.classList.toggle('is-collapsed', isCollapsed);
        bar.querySelector('[data-collapsed-row]').hidden = !isCollapsed;
        bar.querySelector('[data-expanded-row]').hidden = isCollapsed;

        if (isCollapsed) {
            bar.querySelector('[data-quick-box]').hidden = true;
            const labelText = hasSavedCritique
                ? '审校 · 可复用审稿'
                : (v.link ? `审校 · 第 ${v.reply.swipeId + 1}/${v.swipeCount} 版` : '审校工具');
            bar.querySelector('[data-collapsed-label]').textContent = labelText;
            bar.querySelector('[data-collapsed-dot]').hidden = !(v.busy || hasSavedCritique || hasQuickText || cfg.auto);
            const cCaption = (v.busy || v.waiting || Boolean(v.queueStatus || v.blocker)) ? caption : '';
            bar.querySelector('[data-collapsed-meta]').hidden = !cCaption;
            bar.querySelector('[data-collapsed-indicator]').hidden = (!v.busy && !v.waiting) || v.cancelled || v.stopping;
            bar.querySelector('[data-collapsed-caption]').textContent = cCaption;
            const cTime = bar.querySelector('[data-collapsed-time]');
            cTime.hidden = !elapsed;
            if (elapsed) cTime.textContent = elapsed;

            if (v.busy && !clock) clock = setInterval(refresh, 1000);
            if (!v.busy && clock) { clearInterval(clock); clock = null; }
            if (!v.idle && !v.busy && !poll) poll = setTimeout(() => { poll = null; refresh(); }, 250);
            return;
        }

        const collapseBtn = bar.querySelector('[data-bar-collapse]');
        if (collapseBtn) {
            collapseBtn.title = barMode === 'collapsed'
                ? '收起回「校」极简胶囊'
                : '折叠底部工具栏（也可在工作台外观设为完全隐藏）';
        }

        const modeBadge = bar.querySelector('[data-mode-badge]');
        modeBadge.textContent = isDual ? '双模型审校' : '一体化';
        modeBadge.classList.toggle('is-dual', isDual);

        const reuseBtn = bar.querySelector('[data-reuse-rewrite]');
        reuseBtn.hidden = !hasSavedCritique;
        reuseBtn.disabled = v.busy || v.waiting || !v.canRewrite;
        reuseBtn.querySelector('span').textContent = v.savedCritique?.stage2Failed ? '复用审稿重试' : '复用审稿重写';

        const viewCritiqueBtn = bar.querySelector('[data-view-critique]');
        viewCritiqueBtn.hidden = !hasSavedCritique;
        viewCritiqueBtn.classList.toggle('is-active', Boolean(v.savedCritique?.stage2Failed));

        const btn = bar.querySelector('[data-rewrite]');
        btn.hidden = v.busy;
        btn.disabled = v.busy || v.waiting || !v.canRewrite;
        btn.classList.toggle('is-primary', !hasSavedCritique);
        btn.title = hasSavedCritique ? '忽略已存审稿单，重新调用独立审稿模型并重写' : '';
        btn.querySelector('span').textContent = hasSavedCritique
            ? '重新审稿'
            : (v.link ? '再写一版' : '重写正文');

        const diffBtn = bar.querySelector('[data-diff]');
        diffBtn.hidden = v.busy || !v.hasMultipleVersions;

        const jumpBtn = bar.querySelector('[data-jump]');
        const restoreBtn = bar.querySelector('[data-restore-draft]');
        restoreBtn.hidden = !v.deletedDraft || v.busy;
        restoreBtn.disabled = !v.idle || v.waiting;
        jumpBtn.hidden = v.busy ? !v.canBrowse : !v.link;
        jumpBtn.disabled = !v.busy && !v.idle;
        jumpBtn.querySelector('span').textContent = v.busy ? '版本' : (v.link?.label ?? '查看原稿');

        bar.querySelector('[data-auto]').checked = cfg.auto;

        const quickOpen = Boolean(quick.open) && !v.busy;
        const quickToggle = bar.querySelector('[data-quick-toggle]');
        quickToggle.hidden = v.busy;
        quickToggle.classList.toggle('is-active', quickOpen || hasQuickText);
        bar.querySelector('[data-quick-dot]').hidden = !hasQuickText;
        const quickBox = bar.querySelector('[data-quick-box]');
        quickBox.hidden = !quickOpen;
        const quickInput = bar.querySelector('[data-quick-input]');
        if (quickInput.value !== quick.text && document.activeElement !== quickInput) quickInput.value = quick.text;
        quickInput.disabled = v.busy;
        const quickModeBtn = bar.querySelector('[data-quick-mode]');
        const isReplace = quick.mode === 'replace';
        quickModeBtn.textContent = isReplace ? '仅用' : '追加';
        quickModeBtn.disabled = v.busy;
        const quickRunBtn = bar.querySelector('[data-quick-run]');
        quickRunBtn.disabled = v.busy || v.waiting || !v.canRewrite || (isReplace && !hasQuickText);

        const meta = bar.querySelector('[data-meta]');
        meta.hidden = !caption;
        bar.querySelector('[data-indicator]').hidden = !(v.busy || v.waiting || v.queueStatus) || v.cancelled || v.stopping;
        bar.querySelector('[data-caption]').textContent = caption;
        const timeEl = bar.querySelector('[data-time]');
        timeEl.hidden = !elapsed;
        if (elapsed) timeEl.textContent = elapsed;

        if (v.busy && !clock) clock = setInterval(refresh, 1000);
        if (!v.busy && clock) { clearInterval(clock); clock = null; }
        if (!v.idle && !v.busy && !poll) poll = setTimeout(() => { poll = null; refresh(); }, 250);
    }

    function trimLeadingEmptyNodes(container) {
        if (!container) return;
        while (container.firstChild) {
            const node = container.firstChild;
            if (node.nodeType === Node.TEXT_NODE) {
                const trimmed = (node.textContent || '').replace(/^\s+/, '');
                if (!trimmed) {
                    node.remove();
                    continue;
                }
                node.textContent = trimmed;
                break;
            }
            if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'BR') {
                node.remove();
                continue;
            }
            if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'P' && !node.textContent.trim() && !node.querySelector('img,svg,iframe,details')) {
                node.remove();
                continue;
            }
            break;
        }
    }

    function hoistOutOfOuterDetails(card, mesText) {
        let outerDetails = card?.parentElement?.closest('details');
        if (!outerDetails || !mesText.contains(outerDetails)) return;
        while (outerDetails.parentElement?.closest('details') && mesText.contains(outerDetails.parentElement.closest('details'))) {
            outerDetails = outerDetails.parentElement.closest('details');
        }
        const formerParent = card.parentElement;
        outerDetails.before(card);
        trimLeadingEmptyNodes(formerParent);
    }

    function buildNativeRewritePlanCard(rawText) {
        const parsed = parseRewritePlanBlock(rawText);
        const titleText = parsed.title || '墨韵校样 · 重写规划与审视';
        const bodyHtml = renderRewritePlanMarkdown(parsed.body);
        const wrap = document.createElement('div');
        wrap.setAttribute('data-arw-plan', '1');
        wrap.setAttribute('data-arw-native', '1');
        wrap.innerHTML = `<details><summary>`
            + `<span data-arw-seal="1">校</span>`
            + `<span data-arw-meta="1">`
            + `<span data-arw-tag="1">重写规划</span>`
            + `<span data-arw-title="1">${escapeHtml(titleText)}</span>`
            + `<span data-arw-count="1">${parsed.charCount} 字</span>`
            + `</span>`
            + `<span data-arw-act="1"><span data-arw-open-lbl="1">展开规划 ▾</span><span data-arw-close-lbl="1">收起规划 ▴</span></span>`
            + `</summary><div data-arw-body="1">${bodyHtml}</div></details>`;
        return wrap;
    }

    function extractPrePlanText(pre) {
        if (!pre) return '';
        if (!pre.querySelector('br, p')) return pre.textContent || '';
        const walk = node => {
            if (!node) return '';
            if (node.nodeType === Node.TEXT_NODE) return node.nodeValue || '';
            if (node.nodeType !== Node.ELEMENT_NODE) return '';
            const tag = node.tagName;
            if (tag === 'BR') return '\n';
            let inner = '';
            for (const child of node.childNodes) inner += walk(child);
            return tag === 'P' ? `${inner}\n` : inner;
        };
        return walk(pre);
    }

    // Keep the existing chat observer shallow. Only scan history on initial
    // mount, chat replacement, history pagination or re-enabling decoration.
    let scanHistory = true;
    const changedMessages = new Set();
    function refreshMessage(id) {
        if (disposed) return;
        if (id == null || !Number.isInteger(Number(id))) scanHistory = true;
        else if (!scanHistory) changedMessages.add(Number(id));
        refresh();
    }

    function decorateRewritePlanCards() {
        if (disposed || getSettings().ui?.beautifyPrePlan === false) {
            changedMessages.clear();
            scanHistory = true;
            return;
        }
        const chat = document.getElementById('chat');
        if (!chat) return;
        const isGenerating = document.body?.dataset?.generating === 'true' || Boolean(shown?.busy);
        const RICH_PRE_CHILD_SEL = 'code, div, table, form, input, button, select, textarea, iframe, style, script, svg, canvas, img, video, audio, details, summary, nav, section, article, aside';
        const STATUS_CONTAINER_SEL = '[class*="status"], [id*="status"], [class*="hud"], [class*="mvu"], [class*="bbs"], [data-mvu], [data-bbs]';

        const messages = scanHistory ? chat.querySelectorAll(':scope > .mes') : new Set();
        if (!scanHistory) {
            for (const id of changedMessages) {
                const node = chat.querySelector(`:scope > .mes[mesid="${id}"]`);
                if (node) messages.add(node);
            }
            const last = chat.lastElementChild;
            if (last?.matches('.mes')) messages.add(last);
        }
        scanHistory = false;
        changedMessages.clear();
        for (const mes of messages) {
            if (mes.getAttribute('is_user') === 'true' || mes.getAttribute('is_system') === 'true') continue;
            if (isGenerating && mes.classList.contains('last_mes')) continue;
            const mesText = mes.querySelector('.mes_text');
            if (!mesText) continue;

            // 1) Convert bare/inline-formatted <pre> blocks (allowing ST <q>/<br>/<span>/<strong>/<em>,
            //    while excluding Markdown <pre><code> blocks, rich HTML widgets, and in-message status HUDs)
            const pres = [...mesText.querySelectorAll('pre')];
            for (const pre of pres) {
                if (pre.closest('[data-arw-plan]')) continue;
                if (pre.querySelector(RICH_PRE_CHILD_SEL)) continue;
                const statusHost = pre.closest(STATUS_CONTAINER_SEL);
                if (statusHost && mesText.contains(statusHost) && statusHost !== mesText) continue;
                const rawText = extractPrePlanText(pre);
                if (rawText.trim().length < 24) continue;
                const card = buildNativeRewritePlanCard(rawText);
                pre.replaceWith(card);
                hoistOutOfOuterDetails(card, mesText);
            }

            // 2) Hoist any [data-arw-plan] card swallowed inside a preset <details> (e.g. 绘绘绘绘 草稿本)
            const existingCards = [...mesText.querySelectorAll('[data-arw-plan]')];
            for (const card of existingCards) {
                hoistOutOfOuterDetails(card, mesText);
            }
        }
    }

    function refresh() {
        if (disposed || frame) return;
        frame = requestAnimationFrame(() => {
            frame = null;
            renderBar();
            decorateRewritePlanCards();
            if (isOpen && activeTab === 'overview') renderOverview();
        });
    }

    function sync() {
        if (disposed) return;
        const cfg = getSettings();
        applyTheme(cfg.ui.theme);
        applyExperienceMode(cfg.ui.experienceMode);
        syncOrbVisibility(cfg.ui.showFloatingOrb !== false);
        syncTopBarButton(Boolean(cfg.ui.showTopbarButton));
        const barMode = normalizeChatBarMode(cfg.ui?.chatBarMode);
        const proBarSel = q('rw_ui_chat_bar_mode');
        const easyBarSel = q('rw_easy_chat_bar_mode');
        if (proBarSel && proBarSel.value !== barMode) proBarSel.value = barMode;
        if (easyBarSel && easyBarSel.value !== barMode) easyBarSel.value = barMode;
        syncEntryIndicators();
        if (isOpen) {
            renderDeletedDrafts(q('rw_easy_drafts'));
            renderDeletedDrafts(q('rw_hist_drafts'));
            if (activeTab === 'overview') renderOverview();
            else if (activeTab === 'models') renderModelsTab();
            else if (activeTab === 'library') renderLibraryTab();
        }
    }

    function install() {
        scanHistory = true;
        ensureShadowWorkbench();
        // Clean up any legacy extensions-drawer entries so we never occupy the extensions drawer
        document.getElementById(LEGACY_MINI_LAUNCHER_ID)?.remove();
        document.getElementById('auto-rewrite-settings-entry')?.remove();

        const cfg = getSettings();
        applyTheme(cfg.ui.theme);
        applyExperienceMode(cfg.ui.experienceMode);
        syncTopBarButton(Boolean(cfg.ui.showTopbarButton));
        syncOrbVisibility(cfg.ui.showFloatingOrb !== false);
        injectWandMenuEntry();

        if (!escHandler) {
            escHandler = e => {
                if (e.isComposing || e.keyCode === 229) return;
                if (e.key !== 'Escape') return;
                const picker = isOpen && dismissRouteDropdown();
                if (picker) {
                    picker.focus({ preventScroll: true });
                    return;
                }
                if (q('rw_dialog_host')?.children.length) {
                    q('rw_dialog_host')?.querySelector('.rw-dialog-close')?.click();
                } else if (isOpen) {
                    closeWorkbench();
                }
            };
            window.addEventListener('keydown', escHandler);
        }

        if (!orbResizeHandler) {
            orbResizeHandler = () => {
                applyOrbPosition();
                syncVisualViewportVars();
            };
            window.addEventListener('resize', orbResizeHandler);
            window.visualViewport?.addEventListener('resize', orbResizeHandler);
        }

        const chat = document.getElementById('chat');
        if (!observer && chat) {
            observer = new MutationObserver(records => {
                for (const record of records) {
                    for (const node of record.addedNodes) {
                        if (node.matches?.('.mes')) refreshMessage(node.getAttribute('mesid'));
                    }
                }
                onMutation?.();
                refresh();
            });
            observer.observe(chat, { childList: true });
        }
        if (!chatResizeObserver && chat) {
            chatResizeObserver = new ResizeObserver(() => ensureBarVisible(Boolean(shown?.busy)));
            chatResizeObserver.observe(chat);
        }

        sync();
        refresh();
        renderUpdateBadge();
        if (!updateTimer && !updateCheckDone) {
            updateTimer = setTimeout(() => {
                updateTimer = null;
                void runSilentUpdateCheck();
            }, 4000);
        }
    }

    function dispose() {
        disposed = true;
        rewriterOperations.abort();
        changedMessages.clear();
        dismissRouteDropdown();
        diagnosticRead++;
        diagnosticText = '';
        cancelActiveDialog();
        diffState.aiAbort?.abort();
        labState.abort?.abort();
        if (topbarTimer) { clearInterval(topbarTimer); topbarTimer = null; }
        if (menuTimer) { clearInterval(menuTimer); menuTimer = null; }
        if (updateTimer) { clearTimeout(updateTimer); updateTimer = null; }
        if (escHandler) { window.removeEventListener('keydown', escHandler); escHandler = null; }
        if (orbResizeHandler) {
            window.removeEventListener('resize', orbResizeHandler);
            window.visualViewport?.removeEventListener('resize', orbResizeHandler);
            orbResizeHandler = null;
        }
        observer?.disconnect(); observer = null;
        chatResizeObserver?.disconnect(); chatResizeObserver = null;
        if (frame) { cancelAnimationFrame(frame); frame = null; }
        clearTimeout(poll); clearInterval(clock);
        inlineNetworkLabel?.classList.remove('auto-rewrite-inline-network');
        document.getElementById(TOPBAR_BTN_ID)?.remove();
        document.getElementById(MENU_ITEM_ID)?.remove();
        document.getElementById(LEGACY_MINI_LAUNCHER_ID)?.remove();
        document.getElementById(HOST_ID)?.remove();
        bar?.remove();
        shadowRoot = null;
        isOpen = false;
    }

    function onContextChanged() {
        resetRewriterOperations();
        scanHistory = true;
        changedMessages.clear();
        tempExpandedFloorKey = '';
        diffState.aiAbort?.abort();
        diffState.aiAbort = null;
        labState.abort?.abort();
        labState.abort = null;
        diffState.floorIndex = null;
        diffState.baseSwipe = 0;
        diffState.targetSwipe = null;
        diffState.lastDiff = null;
        diffState.lastReport = null;
        diffState.lastDigest = '';
        const critiqueBox = q('rw_diff_critique_box');
        if (critiqueBox) critiqueBox.style.display = 'none';
        const critiqueTextEl = q('rw_diff_critique_text');
        if (critiqueTextEl) critiqueTextEl.textContent = '';
        const aiRunBtn = q('rw_diff_ai_run_btn');
        if (aiRunBtn) { aiRunBtn.disabled = false; aiRunBtn.textContent = 'AI 深度对比这两版'; }
        const aiAbortBtn = q('rw_diff_ai_abort_btn');
        if (aiAbortBtn) aiAbortBtn.style.display = 'none';
        const outEl = q('rw_diff_ai_output');
        if (outEl) outEl.innerHTML = '<div class="rw-empty">选好要对比的两版正文后，点击上方「AI 深度对比这两版」即可获得深度评析。</div>';
        const applyBtn = q('rw_diff_apply_advice_btn');
        if (applyBtn) applyBtn.style.display = 'none';
        const labBtn = q('rw_diff_send_lab_btn');
        if (labBtn) labBtn.style.display = 'none';
        const labRunBtn = q('rw_lab_run_btn');
        if (labRunBtn) { labRunBtn.disabled = false; labRunBtn.textContent = 'AI 生成改进版提示词'; }
        const labAbortBtn = q('rw_lab_abort_btn');
        if (labAbortBtn) labAbortBtn.style.display = 'none';
        if (isOpen) {
            if (activeTab === 'diff') renderDiffTab();
            else if (activeTab === 'history') renderHistoryTab();
        }
    }

    return {
        install,
        sync,
        refresh,
        refreshMessage,
        onContextChanged,
        openWorkbench,
        closeWorkbench,
        confirmCritique,
        cancelActiveDialog,
        openSettings: () => openWorkbench('overview'),
        openLibrary: () => openWorkbench('library'),
        dispose,
    };
}
