import { getContext } from '../../../../extensions.js';

export const CURRENT_VERSION = '5.2.2';
export const REPO_URL = 'https://github.com/jgu75968-boop/SillyTavern-Auto-Rewrite-Studio';
const GITHUB_API_MANIFEST_URL = 'https://api.github.com/repos/jgu75968-boop/SillyTavern-Auto-Rewrite-Studio/contents/manifest.json';
const REMOTE_MANIFEST_URL = 'https://raw.githubusercontent.com/jgu75968-boop/SillyTavern-Auto-Rewrite-Studio/main/manifest.json';

export function compareSemver(a, b) {
    const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
    const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length, 3);
    for (let i = 0; i < len; i++) {
        const va = pa[i] || 0;
        const vb = pb[i] || 0;
        if (va > vb) return 1;
        if (va < vb) return -1;
    }
    return 0;
}

export function detectExtensionFolderName(moduleUrl = import.meta.url) {
    try {
        const u = new URL(moduleUrl);
        const match = u.pathname.match(/\/third-party\/([^/]+)\//i);
        if (match && match[1]) {
            return decodeURIComponent(match[1]);
        }
    } catch {
        // ignore URL parse failure
    }
    return 'SillyTavern-Auto-Rewrite-Studio';
}

export async function detectExtensionInstallScope(extensionName = detectExtensionFolderName(), signal) {
    try {
        const resp = await fetch('/api/extensions/discover', { method: 'GET', signal });
        if (!resp.ok) return null;
        const list = await resp.json();
        if (!Array.isArray(list)) return null;

        const targetSuffix = `third-party/${extensionName}`.toLowerCase();
        const matched = list.find(item => {
            const name = String(item?.name || '').toLowerCase();
            return name === targetSuffix || name === extensionName.toLowerCase();
        });
        if (!matched) return null;
        if (matched.type === 'global') return true;
        if (matched.type === 'local') return false;
        return null;
    } catch {
        return null;
    }
}

async function tryStVersionEndpoint(headers, extensionName, isGlobal, signal) {
    const resp = await fetch('/api/extensions/version', {
        method: 'POST',
        headers,
        body: JSON.stringify({ extensionName, global: isGlobal }),
        signal,
    });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => null);
    if (!data || !data.currentCommitHash) return null;
    return {
        scope: isGlobal ? 'global' : 'local',
        isUpToDate: Boolean(data.isUpToDate),
        currentCommitHash: String(data.currentCommitHash || ''),
        currentBranchName: String(data.currentBranchName || ''),
    };
}

async function checkStGitVersion(timeoutMs) {
    const ctx = getContext?.();
    if (!ctx) return null;
    const headers = typeof ctx.getRequestHeaders === 'function'
        ? ctx.getRequestHeaders()
        : { 'Content-Type': 'application/json' };
    const extensionName = detectExtensionFolderName();

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const scopeGlobal = await detectExtensionInstallScope(extensionName, ctrl.signal);
        if (scopeGlobal === true) {
            return await tryStVersionEndpoint(headers, extensionName, true, ctrl.signal).catch(() => null);
        }
        if (scopeGlobal === false) {
            return await tryStVersionEndpoint(headers, extensionName, false, ctrl.signal).catch(() => null);
        }
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function fetchWithTimeout(url, options, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: ctrl.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function fetchRemoteManifestVersion(timeoutMs) {
    const perReqMs = Math.max(2500, Math.floor(timeoutMs / 2));
    try {
        const apiResp = await fetchWithTimeout(GITHUB_API_MANIFEST_URL, {
            method: 'GET',
            headers: { Accept: 'application/vnd.github.raw+json' },
            cache: 'no-store',
        }, perReqMs).catch(() => null);

        if (apiResp && apiResp.ok) {
            const manifest = await apiResp.json().catch(() => null);
            const ver = String(manifest?.version || '').trim();
            if (ver) return { ok: true, remoteVersion: ver, error: '' };
        }

        const rawResp = await fetchWithTimeout(`${REMOTE_MANIFEST_URL}?t=${Date.now()}`, {
            method: 'GET',
            cache: 'no-store',
        }, perReqMs);
        if (!rawResp.ok) {
            return { ok: false, remoteVersion: '', error: `HTTP ${rawResp.status}` };
        }
        const manifest = await rawResp.json();
        const remoteVersion = String(manifest?.version || '').trim();
        return { ok: true, remoteVersion, error: '' };
    } catch (err) {
        return {
            ok: false,
            remoteVersion: '',
            error: err?.name === 'AbortError' ? '连接 GitHub 超时' : String(err?.message || err),
        };
    }
}

/**
 * Checks GitHub manifest (and optionally local ST git status) for newer versions.
 */
export async function checkRemoteUpdate({ timeoutMs = 8000, includeGitCheck = true } = {}) {
    const [gitStatus, manifestRes] = await Promise.all([
        includeGitCheck ? checkStGitVersion(timeoutMs).catch(() => null) : Promise.resolve(null),
        fetchRemoteManifestVersion(timeoutMs),
    ]);

    const remoteVersion = manifestRes.remoteVersion || '';
    const semverNewer = Boolean(remoteVersion && compareSemver(remoteVersion, CURRENT_VERSION) > 0);
    const gitHasNewCommits = Boolean(gitStatus && gitStatus.isUpToDate === false);
    const hasUpdate = semverNewer || gitHasNewCommits;

    if (manifestRes.ok || gitStatus) {
        return {
            ok: true,
            currentVersion: CURRENT_VERSION,
            remoteVersion: remoteVersion || (gitHasNewCommits ? '新提交' : CURRENT_VERSION),
            hasUpdate,
            gitHasNewCommits,
            error: '',
        };
    }

    return {
        ok: false,
        currentVersion: CURRENT_VERSION,
        remoteVersion: '',
        hasUpdate: false,
        gitHasNewCommits: false,
        error: manifestRes.error || '无法连接更新源',
    };
}

async function tryStUpdateEndpoint(headers, extensionName, isGlobal, timeoutMs = 30000) {
    try {
        const resp = await fetchWithTimeout('/api/extensions/update', {
            method: 'POST',
            headers,
            body: JSON.stringify({ extensionName, global: isGlobal }),
        }, timeoutMs);
        if (!resp.ok) {
            const text = await resp.text().catch(() => '');
            return { ok: false, status: resp.status, text: text || resp.statusText };
        }
        const data = await resp.json().catch(() => ({}));
        return { ok: true, data };
    } catch (err) {
        return {
            ok: false,
            status: 0,
            text: err?.name === 'AbortError' ? '拉取更新超时，请检查酒馆后端网络或重试' : String(err?.message || err),
        };
    }
}

/**
 * Triggers SillyTavern's native `/api/extensions/update` endpoint on the discovered scope.
 */
export async function triggerStExtensionUpdate() {
    const ctx = getContext?.();
    const headers = typeof ctx?.getRequestHeaders === 'function'
        ? ctx.getRequestHeaders()
        : { 'Content-Type': 'application/json' };
    const extensionName = detectExtensionFolderName();
    const discoveredGlobal = await detectExtensionInstallScope(extensionName);

    const scopesToTry = discoveredGlobal === true
        ? [true]
        : discoveredGlobal === false
            ? [false]
            : [false, true];

    let lastErr = '';
    for (const isGlobal of scopesToTry) {
        const res = await tryStUpdateEndpoint(headers, extensionName, isGlobal);
        if (res.ok) {
            return {
                ok: true,
                scope: isGlobal ? 'global' : 'local',
                isUpToDate: Boolean(res.data?.isUpToDate),
                shortCommitHash: String(res.data?.shortCommitHash || ''),
                extensionName,
            };
        }
        lastErr = res.text || '更新接口返回失败';
    }

    const likelyManualInstall = /not a git|git repository|ENOENT|404|exist/i.test(lastErr);
    return {
        ok: false,
        likelyManualInstall,
        error: lastErr || '更新接口返回失败',
        extensionName,
    };
}
