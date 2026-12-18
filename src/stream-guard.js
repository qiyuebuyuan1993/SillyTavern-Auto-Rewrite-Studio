// TT reports some provider errors as normally finished swipes. Only a reply
// ending with the current task's unique line can authorize draft removal.
export function takeCompletionLine(message, mark) {
    if (!mark || typeof message.mes !== 'string') return '';
    const raw = message.mes.trimEnd();
    const start = raw.indexOf(mark);
    if (start < 0) return '';
    const complete = start === raw.length - mark.length && /\n[ \t]*$/.test(raw.slice(0, start));
    const strip = text => typeof text === 'string' && text.includes(mark) ? text.replaceAll(mark, '').trimEnd() : text;
    message.mes = strip(raw);
    const page = message.swipe_id ?? 0;
    if (typeof message.swipes?.[page] === 'string') message.swipes[page] = strip(message.swipes[page]);
    if (message.extra?.display_text) message.extra.display_text = strip(message.extra.display_text);
    return complete && message.mes.trim() && message.mes.trim() !== '...' ? message.mes : '';
}

// TT can deliver a provider failure as an ordinary assistant message, even
// appending its localized label to the last partial token of a working stream.
// Only return a safe description. Provider details can contain private data.
export function rewriteResponseError(text, localizedLabel) {
    if (typeof text !== 'string' || !text) return '';
    const value = text.trim();
    const header = value.replace(/^(?:\*\*|__)/, '');
    const labeled = /^\[\s*API\s*(?:错误|錯誤|Error)\s*\]/i.test(header)
        || /\[\s*API\s*(?:错误|錯誤|Error)\s*\](?:\*\*|__)?\\?[ \t]*(?:\r?\n|<br\s*\/?>)/i.test(value)
        || (localizedLabel && (header.startsWith(localizedLabel) || value.includes(localizedLabel + '\n')));
    const endpoint = /endpoint failed with status\s+([45]\d\d)\b/i;
    const status = (labeled && (value.match(endpoint) || value.match(/\bHTTP\s+([45]\d\d)\b/i)))
        || header.match(/^[\w .-]{1,80}endpoint failed with status\s+([45]\d\d)\b/i)
        || header.match(/^(?:HTTP(?:\/[\d.]+)?\s+)([45]\d\d)\b/i)
        || header.match(/^([45]\d\d)\s+(?:Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error|Too Many Requests|Unauthorized|Forbidden)\b/i)
        || (/^(?:<!doctype html|<html|<head|<title|<h1)[\s>]/i.test(value)
            && value.match(/<(?:title|h1)>\s*([45]\d\d)\b/i));
    if (status) return '重写接口返回 HTTP ' + status[1];
    if (labeled) return '酒馆返回了 API 错误提示';
    if (value.startsWith('{') && value.endsWith('}')) {
        try {
            const data = JSON.parse(value);
            const code = data?.error?.status ?? data?.error?.code ?? data?.status;
            if (/^[45]\d\d$/.test(String(code)) && (data.error || data.message)) return '重写接口返回 HTTP ' + code;
            if (data.error && (typeof data.error === 'string' || data.error.message)) return '重写接口返回了错误响应';
        } catch { /* A passage in braces is not necessarily JSON. */ }
    }
    return '';
}

/**
 * Guards against SillyTavern core's leaked `streamingProcessor` bug:
 * When a stream errors/disconnects mid-generation, `StreamingProcessor.onErrorStreaming()`
 * sets `isStopped = true` and unlocks the UI (`is_send_press = false`), then `finishGenerating()`
 * returns `undefined` and `onSuccess(undefined)` returns early WITHOUT setting `streamingProcessor = null`.
 * Without this guard, `rewriteBlocker()` sees `stream.isStopped === true` forever and locks
 * the extension on "正在完成回复收尾" until a full page refresh.
 */
export function createStaleStreamGuard({
    stoppedGraceMs = 400,
    abortedGraceMs = 600,
    finishedGraceMs = 3000,
    unflaggedGraceMs = 10000,
} = {}) {
    let trackedStream = null;
    let idleSince = 0;
    let unflaggedIdleSince = 0;

    function reset() {
        trackedStream = null;
        idleSince = 0;
        unflaggedIdleSince = 0;
    }

    /**
     * Returns true when `stream` is provably a dead/leaked StreamingProcessor left behind
     * after SillyTavern already unlocked generation (`isSendPress === false`).
     */
    function isStale(stream, {
        isSendPress = false,
        isChatSaving = false,
        isSwiping = false,
        now = Date.now(),
    } = {}) {
        if (!stream || typeof stream !== 'object') {
            reset();
            return false;
        }
        if (stream !== trackedStream) {
            trackedStream = stream;
            idleSince = 0;
            unflaggedIdleSince = 0;
        }
        // Never treat a stream as stale while ST core still reports active generation, saving, or swiping
        if (isSendPress || isChatSaving || isSwiping) {
            idleSince = 0;
            unflaggedIdleSince = 0;
            return false;
        }

        const isStopped = Boolean(stream.isStopped);
        const isAborted = Boolean(stream.abortController?.signal?.aborted);
        const isFinishing = Boolean(stream.isFinished || stream.isFinalizing);

        if (!isStopped && !isAborted && !isFinishing) {
            idleSince = 0;
            if (!unflaggedIdleSince) {
                unflaggedIdleSince = now;
                return false;
            }
            return (now - unflaggedIdleSince) >= unflaggedGraceMs;
        }

        unflaggedIdleSince = 0;
        if (!idleSince) {
            idleSince = now;
            return false;
        }

        const elapsed = now - idleSince;
        if (isStopped) return elapsed >= stoppedGraceMs;
        if (isAborted) return elapsed >= abortedGraceMs;
        return elapsed >= finishedGraceMs;
    }

    /**
     * Classifies the current streaming state for `rewriteBlocker()`.
     * Returns '' (idle), '正在完成回复收尾', or '正在生成回复'.
     */
    function classify(stream, state = {}) {
        if (stream && isStale(stream, state)) {
            return '';
        }
        if (stream?.isFinished || stream?.isFinalizing || stream?.isStopped || stream?.abortController?.signal?.aborted) {
            return '正在完成回复收尾';
        }
        if (state.isSendPress || stream) {
            return '正在生成回复';
        }
        return '';
    }

    return { isStale, classify, reset };
}
