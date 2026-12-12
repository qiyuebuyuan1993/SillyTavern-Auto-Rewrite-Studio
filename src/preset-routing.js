const CONNECTION_ONLY_SETTINGS = new Set([
    'chat_completion_source',
    'reverse_proxy',
    'proxy_password',
    'vertexai_auth_mode',
    'vertexai_region',
    'vertexai_express_project_id',
    'azure_base_url',
    'azure_deployment_name',
    'azure_api_version',
    'group_models',
    'sort_models',
]);

const PROMPT_ONLY_KEYS = new Set([
    'prompts',
    'prompt_order',
    'names_behavior',
    'send_if_empty',
    'impersonation_prompt',
    'new_chat_prompt',
    'new_group_chat_prompt',
    'new_example_chat_prompt',
    'continue_nudge_prompt',
    'wi_format',
    'scenario_format',
    'personality_format',
    'group_nudge_prompt',
    'assistant_prefill',
    'assistant_impersonation',
    'use_sysprompt',
    'squash_system_messages',
    'continue_prefill',
    'continue_postfix',
    'custom_prompt_post_processing',
    'extensions',
]);

const FALLBACK_SETTINGS_TO_UPDATE = {
    temperature: ['', 'temp_openai', false, false],
    frequency_penalty: ['', 'freq_pen_openai', false, false],
    presence_penalty: ['', 'pres_pen_openai', false, false],
    top_p: ['', 'top_p_openai', false, false],
    top_k: ['', 'top_k_openai', false, false],
    top_a: ['', 'top_a_openai', false, false],
    min_p: ['', 'min_p_openai', false, false],
    repetition_penalty: ['', 'repetition_penalty_openai', false, false],
    max_context_unlocked: ['', 'max_context_unlocked', true, false],
    openai_max_context: ['', 'openai_max_context', false, false],
    openai_max_tokens: ['', 'openai_max_tokens', false, false],
    names_behavior: ['', 'names_behavior', false, false],
    send_if_empty: ['', 'send_if_empty', false, false],
    impersonation_prompt: ['', 'impersonation_prompt', false, false],
    new_chat_prompt: ['', 'new_chat_prompt', false, false],
    new_group_chat_prompt: ['', 'new_group_chat_prompt', false, false],
    new_example_chat_prompt: ['', 'new_example_chat_prompt', false, false],
    continue_nudge_prompt: ['', 'continue_nudge_prompt', false, false],
    bias_preset_selected: ['', 'bias_preset_selected', false, false],
    wi_format: ['', 'wi_format', false, false],
    scenario_format: ['', 'scenario_format', false, false],
    personality_format: ['', 'personality_format', false, false],
    group_nudge_prompt: ['', 'group_nudge_prompt', false, false],
    stream_openai: ['', 'stream_openai', true, false],
    prompts: ['', 'prompts', false, false],
    prompt_order: ['', 'prompt_order', false, false],
    assistant_prefill: ['', 'assistant_prefill', false, false],
    assistant_impersonation: ['', 'assistant_impersonation', false, false],
    use_sysprompt: ['', 'use_sysprompt', true, false],
    squash_system_messages: ['', 'squash_system_messages', true, false],
    media_inlining: ['', 'media_inlining', true, false],
    inline_image_quality: ['', 'inline_image_quality', false, false],
    continue_prefill: ['', 'continue_prefill', true, false],
    continue_postfix: ['', 'continue_postfix', false, false],
    function_calling: ['', 'function_calling', true, false],
    tool_call_recurse_limit: ['', 'tool_call_recurse_limit', false, false],
    tool_reasoning_mode: ['', 'tool_reasoning_mode', false, false],
    show_thoughts: ['', 'show_thoughts', true, false],
    reasoning_effort: ['', 'reasoning_effort', false, false],
    verbosity: ['', 'verbosity', false, false],
    enable_web_search: ['', 'enable_web_search', true, false],
    seed: ['', 'seed', false, false],
    n: ['', 'n', false, false],
    request_images: ['', 'request_images', true, false],
    request_image_aspect_ratio: ['', 'request_image_aspect_ratio', false, false],
    request_image_resolution: ['', 'request_image_resolution', false, false],
    custom_prompt_post_processing: ['', 'custom_prompt_post_processing', false, true],
    extensions: ['', 'extensions', false, false],
};

export function normalizeLegacyPresetFields(rawPreset) {
    const preset = structuredClone(rawPreset && typeof rawPreset === 'object' ? rawPreset : {});
    if (preset.names_in_completion === true) {
        preset.names_behavior = 2;
        delete preset.names_in_completion;
    }
    if (preset.claude_use_sysprompt === true || preset.use_makersuite_sysprompt === true) {
        preset.use_sysprompt = true;
    }
    delete preset.claude_use_sysprompt;
    delete preset.use_makersuite_sysprompt;
    for (const oldKey of ['image_inlining', 'video_inlining', 'audio_inlining']) {
        if (Object.hasOwn(preset, oldKey)) {
            if (typeof preset[oldKey] === 'boolean' && preset.media_inlining === undefined) {
                preset.media_inlining = preset[oldKey];
            }
            delete preset[oldKey];
        }
    }
    return preset;
}

/**
 * Collects [presetKey, liveSettingKey] pairs that belong strictly to a Chat Completion preset
 * and are 100% disjoint from model-routing's CONNECTION_FIELDS.
 */
export function collectPresetFieldPairs(settingsToUpdate = FALLBACK_SETTINGS_TO_UPDATE, { promptsOnly = false } = {}) {
    const source = settingsToUpdate && typeof settingsToUpdate === 'object'
        ? settingsToUpdate
        : FALLBACK_SETTINGS_TO_UPDATE;
    const pairs = [];
    const seenSettings = new Set();

    for (const [presetKey, meta] of Object.entries(source)) {
        if (!Array.isArray(meta) || typeof meta[1] !== 'string') continue;
        const settingKey = meta[1];
        const isConnection = Boolean(meta[3]);
        // Match model-routing.js exclusion complement: keep custom_prompt_post_processing, drop all connection fields
        if (isConnection && presetKey !== 'custom_prompt_post_processing') continue;
        if (CONNECTION_ONLY_SETTINGS.has(settingKey) || CONNECTION_ONLY_SETTINGS.has(presetKey)) continue;
        if (promptsOnly && !PROMPT_ONLY_KEYS.has(presetKey) && !PROMPT_ONLY_KEYS.has(settingKey)) continue;
        if (seenSettings.has(settingKey)) continue;
        seenSettings.add(settingKey);
        pairs.push([presetKey, settingKey]);
    }

    return pairs;
}

export function createPresetRouting({
    getContext,
    getPresetManager,
    settingsToUpdate = FALLBACK_SETTINGS_TO_UPDATE,
    getPromptManager = () => null,
} = {}) {
    let active = null;

    function getOpenAiManager() {
        try {
            return typeof getPresetManager === 'function' ? getPresetManager('openai') : null;
        } catch {
            return null;
        }
    }

    function listPresets(pm = getOpenAiManager()) {
        if (!pm || typeof pm.getAllPresets !== 'function') return [];
        const raw = pm.getAllPresets();
        if (!Array.isArray(raw)) return [];
        const seen = new Set();
        const names = [];
        for (const item of raw) {
            const name = String(item ?? '').trim();
            if (!name || seen.has(name)) continue;
            seen.add(name);
            names.push(name);
        }
        return names;
    }

    function getCurrentPresetName(pm = getOpenAiManager(), ctx = getContext?.()) {
        const fromMgr = typeof pm?.getSelectedPresetName === 'function' ? String(pm.getSelectedPresetName() || '').trim() : '';
        if (fromMgr) return fromMgr;
        return String(ctx?.chatCompletionSettings?.preset_settings_openai || '').trim();
    }

    function describe(selection = {}) {
        const ctx = getContext?.();
        const supported = ctx?.mainApi === 'openai';
        const pm = getOpenAiManager();
        const presets = listPresets(pm);
        const currentPreset = getCurrentPresetName(pm, ctx);
        const selected = String(selection?.rewriterPreset || '').trim();
        const promptsOnly = Boolean(selection?.rewriterPresetPromptsOnly);

        if (!selected) {
            return {
                supported,
                presets,
                currentPreset,
                selected: '',
                promptsOnly,
                active: false,
                missing: false,
                label: currentPreset ? `沿用正文当前预设（${currentPreset}）` : '沿用正文当前预设',
                error: '',
            };
        }

        const exists = Boolean(
            (typeof pm?.getCompletionPresetByName === 'function' && pm.getCompletionPresetByName(selected))
            || presets.includes(selected),
        );
        if (!exists) {
            return {
                supported,
                presets,
                currentPreset,
                selected,
                promptsOnly,
                active: false,
                missing: true,
                label: `${selected}（已删除）`,
                error: `所选重写对话补全预设「${selected}」已不存在，请重新选择或切回沿用当前预设`,
            };
        }

        const sameAsCurrent = Boolean(currentPreset && selected === currentPreset);
        const suffix = promptsOnly ? ' · 仅提示词' : '';
        return {
            supported,
            presets,
            currentPreset,
            selected,
            promptsOnly,
            active: supported && !sameAsCurrent,
            missing: false,
            label: sameAsCurrent ? `${selected}（与当前正文预设相同）` : `${selected}${suffix}`,
            error: supported ? '' : '重写专用对话补全预设仅支持聊天补全（Chat Completion）API',
        };
    }

    function acquire(selection = {}) {
        const targetName = String(selection?.rewriterPreset || '').trim();
        if (!targetName) {
            return { active: false, name: '', label: '沿用正文当前预设', release() {} };
        }
        const ctx = getContext?.();
        if (ctx?.mainApi !== 'openai') {
            throw new Error('选择重写专用对话补全预设需要使用聊天补全（Chat Completion）API');
        }
        if (active) {
            throw new Error('上一轮对话补全预设切换尚未结束');
        }

        const pm = getOpenAiManager();
        const currentName = getCurrentPresetName(pm, ctx);
        if (currentName && targetName === currentName) {
            return { active: false, name: targetName, label: `${targetName}（与当前相同）`, release() {} };
        }

        const rawPreset = typeof pm?.getCompletionPresetByName === 'function'
            ? pm.getCompletionPresetByName(targetName)
            : null;
        if (!rawPreset || typeof rawPreset !== 'object') {
            throw new Error(`所选重写对话补全预设「${targetName}」不存在或已被删除，请在工作台重新选择`);
        }

        const live = ctx.chatCompletionSettings;
        if (!live || typeof live !== 'object') {
            throw new Error('无法读取酒馆 chatCompletionSettings，预设切换未执行');
        }

        const promptsOnly = Boolean(selection?.rewriterPresetPromptsOnly);
        const preset = normalizeLegacyPresetFields(rawPreset);
        const pairs = collectPresetFieldPairs(settingsToUpdate, { promptsOnly });

        const saved = new Map();
        const recordBefore = settingKey => {
            if (saved.has(settingKey)) return;
            saved.set(settingKey, {
                had: Object.hasOwn(live, settingKey),
                value: Object.hasOwn(live, settingKey) ? structuredClone(live[settingKey]) : undefined,
            });
        };

        for (const [presetKey, settingKey] of pairs) {
            if (presetKey === 'extensions') {
                recordBefore(settingKey);
                live[settingKey] = structuredClone(preset.extensions && typeof preset.extensions === 'object' ? preset.extensions : {});
                continue;
            }
            if (preset[presetKey] === undefined) continue;
            recordBefore(settingKey);
            live[settingKey] = structuredClone(preset[presetKey]);
        }

        // Always snapshot both prompts and prompt_order before sanitizeServiceSettings(),
        // which splices orphaned order entries in-place when a preset swaps prompts only.
        recordBefore('prompts');
        recordBefore('prompt_order');

        const promptMgr = typeof getPromptManager === 'function' ? getPromptManager() : null;
        try {
            promptMgr?.sanitizeServiceSettings?.();
        } catch (err) {
            console.warn('[Auto Rewrite Studio] sanitizeServiceSettings on preset acquire failed:', err);
        }

        const initialPresetName = live.preset_settings_openai;
        const applied = new Map();
        for (const settingKey of saved.keys()) {
            const had = Object.hasOwn(live, settingKey);
            let sig;
            if (had) {
                try { sig = JSON.stringify(live[settingKey]); } catch { sig = undefined; }
            }
            applied.set(settingKey, { had, sig });
        }

        active = { targetName, saved };
        let released = false;

        return {
            active: true,
            name: targetName,
            label: promptsOnly ? `${targetName}（仅提示词）` : targetName,
            release({ preserveExternal = true, skipRestore = false } = {}) {
                if (released) return;
                released = true;
                const presetSwitchedExternally = preserveExternal && live.preset_settings_openai !== initialPresetName;
                if (!skipRestore && !presetSwitchedExternally) {
                    for (const [settingKey, snap] of saved.entries()) {
                        if (preserveExternal) {
                            const app = applied.get(settingKey);
                            const curHad = Object.hasOwn(live, settingKey);
                            let curSig;
                            if (curHad) {
                                try { curSig = JSON.stringify(live[settingKey]); } catch { curSig = undefined; }
                            }
                            if (app && (curHad !== app.had || (app.sig !== undefined && curSig !== app.sig))) {
                                continue;
                            }
                        }
                        if (snap.had) live[settingKey] = snap.value;
                        else delete live[settingKey];
                    }
                }
                active = null;
                if (!skipRestore && !presetSwitchedExternally) {
                    try {
                        const pmgr = typeof getPromptManager === 'function' ? getPromptManager() : null;
                        pmgr?.sanitizeServiceSettings?.();
                        pmgr?.renderDebounced?.();
                    } catch (err) {
                        console.warn('[Auto Rewrite Studio] PromptManager restore render failed:', err);
                    }
                    getContext?.()?.saveSettingsDebounced?.();
                }
            },
        };
    }

    function isActive() {
        return Boolean(active);
    }

    return { describe, acquire, isActive };
}
