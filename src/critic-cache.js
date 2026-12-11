const STORAGE_KEY = 'st.auto-rewrite-studio.critic-cache.v1';
const MAX_CACHE_ENTRIES = 24;

let memoryCache = null;

export function fingerprintDraft(text) {
    if (typeof text !== 'string') return '';
    let value = 2166136261;
    for (let i = 0; i < text.length; i++) {
        value = Math.imul(value ^ text.charCodeAt(i), 16777619);
    }
    return `${text.length}:${value >>> 0}`;
}

export function makeCritiqueCacheKey({ chatKey = '', floorIndex = 0, swipeId = 0 } = {}) {
    return `${String(chatKey)}::${Number(floorIndex) || 0}::${Number(swipeId) || 0}`;
}

function resolveStorage(customStorage) {
    if (customStorage) return customStorage;
    try {
        return globalThis.localStorage ?? null;
    } catch {
        return null;
    }
}

function readAll(customStorage) {
    const store = resolveStorage(customStorage);
    if (!customStorage && memoryCache) return memoryCache;
    let map = {};
    if (store) {
        try {
            const raw = store.getItem(STORAGE_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    map = parsed;
                }
            }
        } catch {
            map = {};
        }
    }
    if (!customStorage) memoryCache = map;
    return map;
}

function pruneMap(map, maxEntries = MAX_CACHE_ENTRIES) {
    const keys = Object.keys(map);
    if (keys.length <= maxEntries) return map;
    const sorted = keys.sort((a, b) => (Number(map[b]?.savedAt) || 0) - (Number(map[a]?.savedAt) || 0));
    const trimmed = {};
    for (const key of sorted.slice(0, maxEntries)) {
        trimmed[key] = map[key];
    }
    return trimmed;
}

function writeAll(map, customStorage) {
    const pruned = pruneMap(map);
    if (!customStorage) memoryCache = pruned;
    const store = resolveStorage(customStorage);
    if (!store) return;
    try {
        store.setItem(STORAGE_KEY, JSON.stringify(pruned));
    } catch {
        // Quota exceeded fallback: persist only the 6 newest critiques without shrinking memoryCache if storage fails
        const compact = pruneMap(pruned, 6);
        try {
            store.setItem(STORAGE_KEY, JSON.stringify(compact));
            if (!customStorage) memoryCache = compact;
        } catch {
            // Keep full pruned in-memory cache even if storage is unavailable
        }
    }
}

export function saveCritiqueCache({
    chatKey,
    floorIndex,
    swipeId = 0,
    draftText = '',
    critique = '',
    userInput = '',
    criticModel = '',
    criticElapsedMs = 0,
    baseFeedback = '',
    quickText = '',
    stage2Failed = false,
    lastError = '',
} = {}, customStorage = null) {
    const cleanCritique = String(critique ?? '').trim();
    if (!chatKey || !cleanCritique) return null;
    const key = makeCritiqueCacheKey({ chatKey, floorIndex, swipeId });
    const entry = {
        key,
        chatKey: String(chatKey),
        floorIndex: Number(floorIndex) || 0,
        swipeId: Number(swipeId) || 0,
        draftHash: fingerprintDraft(draftText),
        critique: cleanCritique,
        userInput: String(userInput ?? ''),
        criticModel: String(criticModel ?? ''),
        criticElapsedMs: Number(criticElapsedMs) || 0,
        baseFeedback: String(baseFeedback ?? ''),
        quickText: String(quickText ?? ''),
        savedAt: Date.now(),
        stage2Failed: Boolean(stage2Failed),
        lastError: String(lastError ?? ''),
    };
    const all = { ...readAll(customStorage), [key]: entry };
    writeAll(all, customStorage);
    return entry;
}

export function getCritiqueCache({ chatKey, floorIndex, swipeId = 0, draftText = '' } = {}, customStorage = null) {
    if (!chatKey || typeof draftText !== 'string') return null;
    const key = makeCritiqueCacheKey({ chatKey, floorIndex, swipeId });
    const entry = readAll(customStorage)[key];
    if (!entry || !String(entry.critique || '').trim()) return null;
    if (entry.draftHash !== fingerprintDraft(draftText)) return null;
    return { ...entry };
}

export function updateCritiqueCacheText({ chatKey, floorIndex, swipeId = 0, draftText = '', critique = '' } = {}, customStorage = null) {
    const clean = String(critique ?? '').trim();
    if (!chatKey || !clean) return null;
    const existing = getCritiqueCache({ chatKey, floorIndex, swipeId, draftText }, customStorage);
    if (!existing) {
        return saveCritiqueCache({ chatKey, floorIndex, swipeId, draftText, critique: clean }, customStorage);
    }
    const updated = {
        ...existing,
        critique: clean,
        savedAt: Date.now(),
    };
    const all = { ...readAll(customStorage), [existing.key]: updated };
    writeAll(all, customStorage);
    return updated;
}

export function markCritiqueStage2Result({ chatKey, floorIndex, swipeId = 0, draftText = '', failed = false, error = '' } = {}, customStorage = null) {
    const existing = getCritiqueCache({ chatKey, floorIndex, swipeId, draftText }, customStorage);
    if (!existing) return null;
    const updated = {
        ...existing,
        stage2Failed: Boolean(failed),
        lastError: failed ? String(error ?? '').slice(0, 240) : '',
        savedAt: Date.now(),
    };
    const all = { ...readAll(customStorage), [existing.key]: updated };
    writeAll(all, customStorage);
    return updated;
}

export function deleteCritiqueCache({ chatKey, floorIndex, swipeId = 0 } = {}, customStorage = null) {
    if (!chatKey) return false;
    const key = makeCritiqueCacheKey({ chatKey, floorIndex, swipeId });
    const all = { ...readAll(customStorage) };
    if (!Object.prototype.hasOwnProperty.call(all, key)) return false;
    delete all[key];
    writeAll(all, customStorage);
    return true;
}

export function shiftCritiqueCacheAfterSwipeDeletion({ chatKey, floorIndex, swipeId }) {
    const all = { ...readAll() };
    const entries = Object.values(all).filter(entry => entry?.chatKey === chatKey
        && entry.floorIndex === floorIndex && entry.swipeId >= swipeId);
    if (!entries.length) return;
    for (const entry of entries) delete all[entry.key];
    for (const entry of entries) {
        if (entry.swipeId === swipeId) continue;
        const shifted = { ...entry, swipeId: entry.swipeId - 1 };
        shifted.key = makeCritiqueCacheKey(shifted);
        all[shifted.key] = shifted;
    }
    writeAll(all);
}

export function clearAllCritiqueCache(customStorage = null) {
    if (!customStorage) memoryCache = {};
    const store = resolveStorage(customStorage);
    try {
        store?.removeItem(STORAGE_KEY);
    } catch {
        // ignore
    }
}
