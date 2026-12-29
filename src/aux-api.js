import { getContext } from '../../../../extensions.js';

const ST_GENERATE_URL = '/api/backends/chat-completions/generate';
const ST_STATUS_URL = '/api/backends/chat-completions/status';
const DEFAULT_TIMEOUT_SEC = 120;
const INTERNAL_FETCH_SYM = Symbol.for('acu.internal-generation-fetch');

export class AuxApiError extends Error {
    constructor(message, status = undefined) {
        super(message);
        this.name = 'AuxApiError';
        this.status = status;
    }
}

export function normalizeBaseUrl(url) {
    const u = String(url ?? '').trim().replace(/\/+$/, '');
    if (!u) return '';
    if (/\/chat\/completions$/i.test(u)) return u.replace(/\/chat\/completions$/i, '');
    if (/\/models$/i.test(u)) return u.replace(/\/models$/i, '');
    if (/^https?:\/\/[^/?#]+$/i.test(u)) return `${u}/v1`;
    return u;
}

function alternateBaseUrl(url) {
    return /\/v1$/i.test(url) ? url.replace(/\/v1$/i, '') : `${url}/v1`;
}

export function extractModelIdsFromResponse(data) {
    const rawList = Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.models)
            ? data.models
            : Array.isArray(data)
                ? data
                : [];
    const seen = new Set();
    const ids = [];
    for (const item of rawList) {
        const id = typeof item === 'string'
            ? item.trim()
            : String(item?.id || item?.name || '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
    }
    ids.sort((a, b) => a.localeCompare(b));
    return ids;
}

export function listAuxConnectionProfiles() {
    const ctx = getContext?.();
    const profiles = ctx?.extensionSettings?.connectionManager?.profiles;
    if (!Array.isArray(profiles)) return [];
    return profiles
        .filter(p => p && typeof p.id === 'string' && p.id.trim())
        .map(p => ({
            id: p.id,
            name: String(p.name || p.id),
            api: String(p.api || ''),
            model: String(p.model || ''),
            mode: String(p.mode || ''),
        }))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

async function withTimeout(timeoutSec, externalSignal, label, task) {
    const sec = Number.isFinite(Number(timeoutSec)) && Number(timeoutSec) > 0
        ? Math.floor(Number(timeoutSec))
        : DEFAULT_TIMEOUT_SEC;

    const ctrl = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => ctrl.abort();
    if (externalSignal?.aborted) {
        onExternalAbort();
    } else {
        externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
    }, Math.max(3000, sec * 1000));

    try {
        return await task(ctrl.signal);
    } catch (err) {
        if (timedOut) throw new AuxApiError(`${label}超时 (>${sec}s)`);
        if (ctrl.signal.aborted) throw new AuxApiError(`${label}已取消`);
        throw err;
    } finally {
        clearTimeout(timer);
        externalSignal?.removeEventListener('abort', onExternalAbort);
    }
}

export function extractTextFromResponse(data) {
    if (typeof data === 'string') return data.trim();
    if (!data || typeof data !== 'object') return '';
    if (typeof data.content === 'string') return data.content.trim();
    if (typeof data.text === 'string') return data.text.trim();

    const choice = data.choices?.[0];
    if (choice) {
        if (typeof choice.message?.content === 'string') return choice.message.content.trim();
        if (Array.isArray(choice.message?.content)) {
            const joined = choice.message.content
                .map(part => (typeof part === 'string' ? part : part?.text ?? ''))
                .join('');
            if (joined.trim()) return joined.trim();
        }
        if (typeof choice.text === 'string') return choice.text.trim();
    }

    if (Array.isArray(data.content)) {
        const joined = data.content.map(c => c?.text ?? '').join('');
        if (joined.trim()) return joined.trim();
    }

    return '';
}

function extractDeltaText(json) {
    const choice = json?.choices?.[0];
    const candidates = [
        choice?.delta?.content,
        choice?.message?.content,
        choice?.text,
        json?.delta?.text,
    ];
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate) return candidate;
        if (Array.isArray(candidate)) {
            const joined = candidate.map(part => (typeof part === 'string' ? part : part?.text ?? '')).join('');
            if (joined) return joined;
        }
    }
    return '';
}

function formatApiErrorMessage(errObj, fallback) {
    if (typeof errObj === 'string' && errObj.trim()) return errObj.trim();
    if (errObj && typeof errObj === 'object' && typeof errObj.message === 'string' && errObj.message.trim()) {
        return errObj.message.trim();
    }
    return fallback;
}

export async function readSseStream(resp, onChunk) {
    const contentType = String(resp.headers?.get?.('content-type') || '').toLowerCase();
    if (contentType.includes('application/json')) {
        const data = await resp.json().catch(() => null);
        if (data?.error) {
            throw new AuxApiError(formatApiErrorMessage(data.error, '副模型返回错误'));
        }
        return extractTextFromResponse(data);
    }

    const reader = resp.body?.getReader();
    if (!reader) {
        const data = await resp.json().catch(() => null);
        if (data?.error) {
            throw new AuxApiError(formatApiErrorMessage(data.error, '副模型返回错误'));
        }
        return extractTextFromResponse(data);
    }

    const decoder = new TextDecoder();
    let buf = '';
    let out = '';
    let sawDataLine = false;
    let rawFallback = '';

    const handleLine = line => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) return;
        sawDataLine = true;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') return;
        let json;
        try {
            json = JSON.parse(payload);
        } catch {
            return;
        }
        if (json?.error) {
            throw new AuxApiError(formatApiErrorMessage(json.error, '副模型流式返回错误'));
        }
        const delta = extractDeltaText(json);
        if (delta) {
            out += delta;
            try {
                onChunk?.(out, delta);
            } catch (err) {
                console.warn('[Auto Rewrite Studio] onChunk failed:', err);
            }
        }
    };

    let finished = false;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const decoded = decoder.decode(value, { stream: true });
            if (!sawDataLine && rawFallback.length < 32768) {
                rawFallback += decoded;
            }
            buf += decoded;
            const lines = buf.split('\n');
            buf = lines.pop() ?? '';
            for (const line of lines) handleLine(line);
        }
        const tail = decoder.decode();
        if (!sawDataLine && rawFallback.length < 32768) rawFallback += tail;
        buf += tail;
        if (buf) {
            for (const line of buf.split('\n')) handleLine(line);
        }
        finished = true;
    } finally {
        if (!finished) reader.cancel().catch(() => {});
    }

    if (!out.trim() && !sawDataLine && rawFallback.trim()) {
        let parsed = null;
        try {
            parsed = JSON.parse(rawFallback.trim());
        } catch {
            parsed = null;
        }
        if (parsed?.error) {
            throw new AuxApiError(formatApiErrorMessage(parsed.error, '副模型返回错误'));
        }
        const fallbackText = extractTextFromResponse(parsed);
        if (fallbackText) return fallbackText;
    }

    return out.trim();
}

function sanitizeApiKey(raw) {
    return String(raw ?? '').replace(/[\r\n]+/g, '').trim();
}

function assertValidHttpUrl(url, label = 'API Base URL') {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        throw new AuxApiError(`${label} 格式无效，请以 http:// 或 https:// 开头`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new AuxApiError(`${label} 格式无效，请以 http:// 或 https:// 开头`);
    }
}

export function customConnectionFields(customApi) {
    const reverseProxy = normalizeBaseUrl(customApi.url);
    const effort = String(customApi.reasoningEffort || '').trim();
    const apiKey = sanitizeApiKey(customApi.key);
    if (effort) {
        const fields = {
            chat_completion_source: 'custom',
            custom_url: reverseProxy,
            secret_id: '__arw_no_secret__',
            custom_include_body: JSON.stringify({ reasoning_effort: effort }),
        };
        if (apiKey) fields.custom_include_headers = JSON.stringify({ Authorization: `Bearer ${apiKey}` });
        return fields;
    }
    return { chat_completion_source: 'openai', reverse_proxy: reverseProxy, proxy_password: apiKey, secret_id: '__arw_no_secret__' };
}

export function buildCustomProxyBody(customApi, messages, stream) {
    const hasTemp = customApi.temperature !== '' && customApi.temperature != null && Number.isFinite(Number(customApi.temperature));
    const maxTokNum = customApi.maxTokens !== '' && customApi.maxTokens != null ? Number(customApi.maxTokens) : NaN;
    const common = {
        model: String(customApi.model || '').trim(),
        messages,
        temperature: hasTemp ? Number(customApi.temperature) : 0.6,
        max_tokens: Number.isFinite(maxTokNum) && maxTokNum > 0 ? Math.floor(maxTokNum) : 4096,
        stream: Boolean(stream),
    };
    if (Array.isArray(customApi.tools) && customApi.tools.length > 0) {
        common.tool_choice = 'none';
    }

    const body = { ...customConnectionFields(customApi), ...common };

    const excludeList = Array.isArray(customApi.excludeParams)
        ? customApi.excludeParams
        : String(customApi.excludeParams || '').split(/[,，\s]+/);
    for (const key of excludeList) {
        const k = String(key || '').trim();
        if (k && !['chat_completion_source', 'reverse_proxy', 'custom_url', 'secret_id', 'messages', 'model'].includes(k)) {
            delete body[k];
        }
    }

    return body;
}

async function fetchModelsAtBaseUrl(ctx, baseUrl, key, signal) {
    const headers = typeof ctx?.getRequestHeaders === 'function'
        ? ctx.getRequestHeaders()
        : { 'Content-Type': 'application/json' };

    const resp = await fetch(ST_STATUS_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            chat_completion_source: 'openai',
            reverse_proxy: baseUrl,
            proxy_password: sanitizeApiKey(key),
            secret_id: '__arw_no_secret__',
        }),
        signal,
    });

    if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new AuxApiError(`拉取模型失败 (${resp.status}): ${errText.slice(0, 200)}`, resp.status);
    }

    const data = await resp.json();
    if (data?.error) {
        const msg = typeof data.error === 'string' ? data.error : data.error.message || '接口返回错误';
        throw new AuxApiError(`拉取模型失败：${msg}`);
    }
    return extractModelIdsFromResponse(data);
}

export async function fetchAuxCustomModels({ url, key, timeoutSec = 30, signal: externalSignal } = {}) {
    const ctx = getContext?.();
    if (!ctx) throw new AuxApiError('SillyTavern 上下文尚未就绪');
    const baseUrl = normalizeBaseUrl(url);
    if (!baseUrl) throw new AuxApiError('请先填写 API Base URL 再拉取模型列表');
    assertValidHttpUrl(baseUrl, 'API Base URL');

    return withTimeout(timeoutSec, externalSignal, '拉取模型列表', async signal => {
        try {
            const models = await fetchModelsAtBaseUrl(ctx, baseUrl, key, signal);
            if (models.length) return models;
            const alt = alternateBaseUrl(baseUrl);
            if (alt !== baseUrl) {
                const altModels = await fetchModelsAtBaseUrl(ctx, alt, key, signal).catch(() => []);
                if (altModels.length) return altModels;
            }
            throw new AuxApiError('接口连通但未返回模型，请确认支持 /models 或手动填写模型名');
        } catch (err) {
            if (err instanceof AuxApiError && (err.status === 404 || err.status === 405)) {
                const alt = alternateBaseUrl(baseUrl);
                if (alt !== baseUrl) {
                    const altModels = await fetchModelsAtBaseUrl(ctx, alt, key, signal);
                    if (altModels.length) return altModels;
                    throw new AuxApiError('接口连通但未返回模型，请确认支持 /models 或手动填写模型名');
                }
            }
            throw err;
        }
    });
}

async function callViaConnectionProfile(ctx, config, messages, { signal, label = '副模型请求' } = {}) {
    const service = ctx?.ConnectionManagerRequestService;
    if (!service || typeof service.sendRequest !== 'function') {
        throw new AuxApiError('当前 SillyTavern 未提供 Connection Manager 服务，请改用「独立 OpenAI API」或「复用主 API」');
    }

    const profileId = String(config.profileId || '').trim();
    if (!profileId) {
        throw new AuxApiError('请先选择一个酒馆连接配置（Connection Profile）');
    }

    const maxTokens = Number(config.maxTokens) || 4096;
    const timeoutSec = Number(config.timeoutSec) || DEFAULT_TIMEOUT_SEC;

    return withTimeout(timeoutSec, signal, label, async reqSignal => {
        const res = await service.sendRequest(
            profileId,
            messages,
            maxTokens,
            {
                stream: false,
                signal: reqSignal,
                extractData: true,
                includePreset: false,
                includeInstruct: false,
            },
            { tool_choice: 'none' },
        );
        const content = extractTextFromResponse(res);
        if (!content) throw new AuxApiError(`${label}返回了空内容`);
        return content;
    });
}

async function callViaCustomOpenAi(ctx, config, messages, { signal, onChunk, label = '独立 API 请求' } = {}) {
    const customApi = config.customApi || {};
    const reverseProxy = normalizeBaseUrl(customApi.url);
    if (!reverseProxy || !String(customApi.model || '').trim()) {
        throw new AuxApiError('独立 API 配置不完整，请填写 API Base URL 和模型名称');
    }
    assertValidHttpUrl(reverseProxy, '独立 API Base URL');

    const stream = Boolean(customApi.stream);
    const body = buildCustomProxyBody({
        ...customApi,
        maxTokens: (config.maxTokens !== '' && config.maxTokens != null) ? config.maxTokens : customApi.maxTokens,
        temperature: (config.temperature !== '' && config.temperature != null) ? config.temperature : customApi.temperature,
    }, messages, stream);

    const headers = typeof ctx?.getRequestHeaders === 'function'
        ? ctx.getRequestHeaders()
        : { 'Content-Type': 'application/json' };

    return withTimeout(config.timeoutSec ?? customApi.timeoutSec, signal, label, async reqSignal => {
        const resp = await fetch(ST_GENERATE_URL, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: reqSignal,
            [INTERNAL_FETCH_SYM]: true,
        });

        if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            throw new AuxApiError(`${label}失败 (${resp.status}): ${errText.slice(0, 300)}`, resp.status);
        }

        if (stream) {
            const content = await readSseStream(resp, onChunk);
            if (!content) throw new AuxApiError(`${label}流式返回空内容`);
            return content;
        }

        const data = await resp.json();
        if (data?.error) {
            throw new AuxApiError(formatApiErrorMessage(data.error, `${label}返回错误`));
        }

        const content = extractTextFromResponse(data);
        if (!content) throw new AuxApiError(`${label}返回了空内容`);
        return content;
    });
}

async function callViaCurrentMainApi(ctx, messages, { label = '主 API 请求' } = {}) {
    if (typeof ctx?.generateRaw !== 'function') {
        throw new AuxApiError('当前酒馆上下文不支持 generateRaw，请改用 Connection Profile 或独立 OpenAI API');
    }
    const systemParts = [];
    const promptParts = [];
    for (const m of messages) {
        if (m.role === 'system') systemParts.push(m.content);
        else if (m.role === 'assistant') promptParts.push(`[Assistant]\n${m.content}`);
        else promptParts.push(m.content);
    }

    const content = await ctx.generateRaw({
        systemPrompt: systemParts.join('\n\n'),
        prompt: promptParts.join('\n\n'),
        quietToLoud: false,
        skipWIAN: true,
    });

    const text = String(content || '').trim();
    if (!text) throw new AuxApiError(`${label}返回了空内容`);
    return text;
}

export function describeAuxConfig(config) {
    if (!config || typeof config !== 'object') return '未配置';
    const mode = config.apiMode || 'connection_profile';
    if (mode === 'same_as_critic') return '跟随审稿模型';
    if (mode === 'same_as_main') return '复用当前主 API';
    if (mode === 'custom_openai') {
        const model = String(config.customApi?.model || '').trim();
        const url = String(config.customApi?.url || '').trim();
        return model ? `独立 API · ${model}` : (url ? '独立 API（未填模型）' : '独立 API（未配置）');
    }
    const profiles = listAuxConnectionProfiles();
    const matched = profiles.find(p => p.id === config.profileId);
    if (matched) return `${matched.name}${matched.model ? ` · ${matched.model}` : ''}`;
    return config.profileId ? '已失效的连接配置' : '连接配置（未选择）';
}

export async function requestAuxCompletion(config, messages, { signal, onChunk, label = '副模型请求' } = {}) {
    const ctx = getContext?.();
    if (!ctx) throw new AuxApiError('SillyTavern 上下文尚未就绪');

    const mode = config?.apiMode || 'connection_profile';
    if (mode === 'connection_profile') {
        return callViaConnectionProfile(ctx, config, messages, { signal, label });
    }
    if (mode === 'custom_openai') {
        return callViaCustomOpenAi(ctx, config, messages, { signal, onChunk, label });
    }
    return withTimeout(config?.timeoutSec, signal, label, reqSignal => new Promise((resolve, reject) => {
        const onAbort = () => reject(new AuxApiError(`${label}已取消`));
        if (reqSignal.aborted) return onAbort();
        reqSignal.addEventListener('abort', onAbort, { once: true });
        callViaCurrentMainApi(ctx, messages, { label })
            .then(resolve, reject)
            .finally(() => reqSignal.removeEventListener('abort', onAbort));
    }));
}

export async function testAuxConnection(config, label = '连通测试', signal) {
    const testMessages = [
        { role: 'system', content: '你是连接测试助手，请只回复 OK 两个字母。' },
        { role: 'user', content: 'ping' },
    ];
    const startedAt = Date.now();
    const reply = await requestAuxCompletion(config, testMessages, { label, signal });
    return {
        ok: true,
        elapsedMs: Date.now() - startedAt,
        preview: reply.slice(0, 80),
    };
}
