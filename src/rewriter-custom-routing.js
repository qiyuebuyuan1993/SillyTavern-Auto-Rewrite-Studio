import { normalizeBaseUrl } from './aux-api.js';

const ALLOWED_EFFORTS = new Set(['', 'low', 'medium', 'high']);

export function normalizeRewriterCustomApi(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const url = typeof src.url === 'string' ? src.url : '';
    const key = typeof src.key === 'string' ? src.key : '';
    const model = typeof src.model === 'string' ? src.model : '';
    const effortRaw = typeof src.reasoningEffort === 'string' ? src.reasoningEffort.trim() : '';
    const reasoningEffort = ALLOWED_EFFORTS.has(effortRaw) ? effortRaw : '';
    return { url, key, model, reasoningEffort };
}

function sanitizeKey(raw) {
    return String(raw ?? '').replace(/[\r\n]+/g, '').trim();
}

export function validateRewriterCustomConfig(raw, { requireModel = true } = {}) {
    const cfg = normalizeRewriterCustomApi(raw);
    const normalizedUrl = normalizeBaseUrl(cfg.url);
    const apiKey = sanitizeKey(cfg.key);
    if (!normalizedUrl) {
        return { ok: false, normalizedUrl: '', model: cfg.model.trim(), apiKey, reasoningEffort: cfg.reasoningEffort, error: '请填写自定义重写 API 的 Base URL' };
    }
    let parsed;
    try {
        parsed = new URL(normalizedUrl);
    } catch {
        return { ok: false, normalizedUrl, model: cfg.model.trim(), apiKey, reasoningEffort: cfg.reasoningEffort, error: '自定义重写 API Base URL 格式无效，请以 http:// 或 https:// 开头' };
    }
    if (parsed.username || parsed.password || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        return { ok: false, normalizedUrl, model: cfg.model.trim(), apiKey, reasoningEffort: cfg.reasoningEffort, error: '自定义重写 API Base URL 格式无效，请以 http:// 或 https:// 开头' };
    }
    const model = cfg.model.trim();
    if (requireModel && !model) {
        return { ok: false, normalizedUrl, model: '', apiKey, reasoningEffort: cfg.reasoningEffort, error: '请填写或拉取自定义重写模型名称' };
    }
    return {
        ok: true,
        normalizedUrl,
        model,
        apiKey,
        reasoningEffort: cfg.reasoningEffort,
        error: '',
    };
}
