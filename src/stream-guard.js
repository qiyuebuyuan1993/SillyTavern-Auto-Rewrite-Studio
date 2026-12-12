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
