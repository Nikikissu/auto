// Auto Retry - automatically retries failed replies and failed swipes in SillyTavern.
// Uses SillyTavern.getContext() so it doesn't depend on relative import paths.

(() => {
    'use strict';

    const MODULE = 'auto_retry';
    const LOG = '[Auto Retry]';
    const DEFAULTS = {
        enabled: true,
        maxRetries: 3,
        delayMode: 'increasing', // 'fixed' | 'increasing' | 'custom'
        baseDelaySec: 2,         // first retry delay (or the fixed delay)
        stepSec: 1,              // added on each further retry (increasing mode)
        maxDelaySec: 10,         // cap for increasing mode
        customDelays: '1, 2, 4', // per-retry delays (custom mode); last one repeats
        detectErrorMarker: true, // treat replies containing a marker as failures
        errorMarkers: '<!-- oai-proxy-error -->', // several markers can be separated with ||
        deleteErrorReplies: true, // remove the error reply/swipe before retrying
        debug: false,
    };
    const TRACKED_TYPES = new Set(['normal', 'swipe', 'regenerate']);

    let pending = null;       // the generation we are currently watching
    let retryCount = 0;       // retries used for the current failure streak
    let retryTimer = null;    // timer for a scheduled retry
    let retryingNow = false;  // true while a generation started by us is starting up
    let retryingNowTimer = null;
    let lastErrorSig = null;  // avoids handling the same error reply twice

    const ctx = () => SillyTavern.getContext();

    function getSettings() {
        const { extensionSettings } = ctx();
        if (!extensionSettings[MODULE]) extensionSettings[MODULE] = {};
        const s = extensionSettings[MODULE];
        for (const key of Object.keys(DEFAULTS)) {
            if (!(key in s)) s[key] = DEFAULTS[key];
        }
        return s;
    }

    function log(...args) {
        if (getSettings().debug) console.log(LOG, ...args);
    }

    // The stop button is only visible while a generation is running.
    function isGenerating() {
        return $('#mes_stop').is(':visible');
    }

    function resetState() {
        pending = null;
        retryCount = 0;
        clearTimeout(retryTimer);
        retryTimer = null;
    }

    // ---- Event handlers ----

    function onGenerationStarted(type, params, dryRun) {
        if (dryRun) return;
        const t = type || 'normal';
        if (!TRACKED_TYPES.has(t) || params?.quiet_prompt) return;
        if (!getSettings().enabled) return;

        if (retryingNow) {
            // This generation was started by our own retry: keep the counter.
            retryingNow = false;
            clearTimeout(retryingNowTimer);
        } else {
            // A fresh, user-initiated generation: start a new failure streak.
            retryCount = 0;
            clearTimeout(retryTimer);
            retryTimer = null;
        }

        lastErrorSig = null;
        pending = { type: t, startedAt: Date.now(), idleTicks: 0 };
        log('Generation started:', t);
    }

    function hasErrorMarker(text) {
        const s = getSettings();
        if (!s.detectErrorMarker) return false;
        const markers = String(s.errorMarkers)
            .split('||')
            .map((m) => m.trim())
            .filter(Boolean);
        return markers.some((m) => text.includes(m));
    }

    // Called whenever a reply arrives. A reply that contains an error marker
    // (e.g. from a proxy) counts as a failure, not a success.
    function onReply(messageId) {
        const c = ctx();
        const idx = Number.isInteger(messageId) ? messageId : c.chat.length - 1;
        const msg = c.chat[idx];

        if (msg && !msg.is_user && getSettings().enabled) {
            const text = String(msg.mes ?? '');
            if (hasErrorMarker(text)) {
                const sig = `${idx}:${msg.swipe_id ?? 0}:${text.length}`;
                if (sig === lastErrorSig) return; // second event for the same reply
                if (pending) {
                    lastErrorSig = sig;
                    log('Error marker found in reply, treating as a failure.');
                    const failed = pending;
                    pending = null;
                    scheduleRetry(failed, true);
                }
                return;
            }
        }
        onSuccess();
    }

    function onSuccess() {
        if (pending) log('Generation succeeded.');
        resetState();
    }

    function onStopped() {
        // GENERATION_STOPPED comes from the user pressing Stop, so don't retry.
        if (pending) log('Generation stopped by user, not retrying.');
        resetState();
    }

    // ---- Failure detection (watchdog) ----
    // If a generation was started, no success event arrived, and the UI has been
    // idle for a couple of ticks, the request must have failed or aborted.

    function watchdog() {
        if (!pending || !getSettings().enabled) return;
        if (Date.now() - pending.startedAt < 2500) return;

        if (isGenerating()) {
            pending.idleTicks = 0;
            return;
        }

        pending.idleTicks++;
        if (pending.idleTicks >= 2) handleFailure();
    }

    // Delay in seconds before retry number `attempt` (1-based).
    function computeDelaySec(attempt) {
        const s = getSettings();
        let sec;
        if (s.delayMode === 'custom') {
            const list = String(s.customDelays)
                .split(',')
                .map((x) => parseFloat(x.trim()))
                .filter((x) => Number.isFinite(x) && x >= 0);
            sec = list.length ? list[Math.min(attempt - 1, list.length - 1)] : s.baseDelaySec;
        } else if (s.delayMode === 'increasing') {
            sec = Math.min(s.baseDelaySec + s.stepSec * (attempt - 1), s.maxDelaySec);
        } else {
            sec = s.baseDelaySec;
        }
        return Math.max(0, sec);
    }

    function handleFailure() {
        const failed = pending;
        pending = null;
        if (!failed) return;
        scheduleRetry(failed, false);
    }

    function scheduleRetry(failed, isErrorReply) {
        const s = getSettings();
        if (retryCount >= s.maxRetries) {
            toastr.error(`Gave up after ${s.maxRetries} retries.`, 'Auto Retry');
            retryCount = 0;
            return;
        }

        retryCount++;
        const delayMs = Math.round(computeDelaySec(retryCount) * 1000);
        toastr.warning(
            `${isErrorReply ? 'Error reply received' : 'Generation failed'}. ` +
            `Retrying (${retryCount}/${s.maxRetries}) in ${Math.round(delayMs / 100) / 10}s...`,
            'Auto Retry',
        );
        log('Scheduling retry', retryCount, 'of type', failed.type, isErrorReply ? '(error reply)' : '');

        clearTimeout(retryTimer);
        retryTimer = setTimeout(async () => {
            retryTimer = null;
            if (isGenerating()) return; // user already started something themselves
            if (isErrorReply && getSettings().deleteErrorReplies) {
                await deleteErrorReply(failed.type);
            }
            doRetry(failed.type);
        }, delayMs);
    }

    // Removes the error reply (new message) or the error swipe, using slash commands.
    async function deleteErrorReply(type) {
        const c = ctx();
        const run = c.executeSlashCommandsWithOptions || c.executeSlashCommands;
        if (!run) {
            toastr.warning('Could not delete the error reply automatically.', 'Auto Retry');
            return;
        }

        try {
            if (type === 'swipe') {
                const names = ['swipes-del', 'swipedel'];
                const known = c.SlashCommandParser?.commands;
                const name = known ? names.find((n) => known[n]) : names[0];
                if (!name) {
                    toastr.warning('No swipe-delete command found; delete the error swipe manually.', 'Auto Retry');
                    return;
                }
                await run(`/${name}`);
            } else {
                await run('/del 1');
            }
            log('Deleted error reply.');
        } catch (err) {
            console.error(LOG, 'Failed to delete error reply:', err);
            toastr.warning('Could not delete the error reply automatically.', 'Auto Retry');
        }
    }

    function doRetry(type) {
        retryingNow = true;
        clearTimeout(retryingNowTimer);
        retryingNowTimer = setTimeout(() => { retryingNow = false; }, 5000);

        try {
            if (type === 'swipe') {
                const btn = $('#chat .last_mes .swipe_right');
                if (btn.length) {
                    btn.trigger('click');
                    return;
                }
            }
            // New replies and regenerates: reply to the last message again.
            Promise.resolve(ctx().generate('normal')).catch((err) => {
                console.error(LOG, 'Retry failed to start:', err);
            });
        } catch (err) {
            console.error(LOG, 'Retry error:', err);
        }
    }

    // ---- Settings UI ----

    function buildSettingsUi() {
        const s = getSettings();
        const html = `
        <div class="auto-retry-settings">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>Auto Retry</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <label class="checkbox_label" for="ar_enabled">
                        <input type="checkbox" id="ar_enabled">
                        <span>Enabled</span>
                    </label>
                    <label for="ar_max">Max retries</label>
                    <input type="number" id="ar_max" class="text_pole" min="1" max="10">
                    <label class="checkbox_label" for="ar_marker_on">
                        <input type="checkbox" id="ar_marker_on">
                        <span>Also retry when a reply contains an error marker</span>
                    </label>
                    <label for="ar_marker">Error marker text (separate several with ||)</label>
                    <input type="text" id="ar_marker" class="text_pole">
                    <label class="checkbox_label" for="ar_del">
                        <input type="checkbox" id="ar_del">
                        <span>Delete the error reply before retrying</span>
                    </label>
                    <label for="ar_mode">Delay mode</label>
                    <select id="ar_mode" class="text_pole">
                        <option value="fixed">Fixed (same delay every retry)</option>
                        <option value="increasing">Increasing (start + step, with a cap)</option>
                        <option value="custom">Custom list (one delay per retry)</option>
                    </select>
                    <div class="ar_row ar_base">
                        <label for="ar_delay">Delay / starting delay (seconds)</label>
                        <input type="number" id="ar_delay" class="text_pole" min="0" max="120" step="0.5">
                    </div>
                    <div class="ar_row ar_inc">
                        <label for="ar_step">Add per retry (seconds)</label>
                        <input type="number" id="ar_step" class="text_pole" min="0" max="60" step="0.5">
                        <label for="ar_cap">Maximum delay (seconds)</label>
                        <input type="number" id="ar_cap" class="text_pole" min="0" max="120" step="0.5">
                    </div>
                    <div class="ar_row ar_custom">
                        <label for="ar_custom">Delays in seconds, comma separated (the last one repeats)</label>
                        <input type="text" id="ar_custom" class="text_pole" placeholder="1, 2, 4">
                    </div>
                    <label class="checkbox_label" for="ar_debug">
                        <input type="checkbox" id="ar_debug">
                        <span>Debug logging (browser console)</span>
                    </label>
                </div>
            </div>
        </div>`;

        $('#extensions_settings2').append(html);

        $('#ar_enabled').prop('checked', s.enabled).on('change', function () {
            s.enabled = $(this).prop('checked');
            if (!s.enabled) resetState();
            ctx().saveSettingsDebounced();
        });
        $('#ar_max').val(s.maxRetries).on('input', function () {
            s.maxRetries = Math.max(1, Math.min(10, Number($(this).val()) || DEFAULTS.maxRetries));
            ctx().saveSettingsDebounced();
        });
        $('#ar_marker_on').prop('checked', s.detectErrorMarker).on('change', function () {
            s.detectErrorMarker = $(this).prop('checked');
            ctx().saveSettingsDebounced();
        });
        $('#ar_marker').val(s.errorMarkers).on('input', function () {
            s.errorMarkers = String($(this).val());
            ctx().saveSettingsDebounced();
        });
        $('#ar_del').prop('checked', s.deleteErrorReplies).on('change', function () {
            s.deleteErrorReplies = $(this).prop('checked');
            ctx().saveSettingsDebounced();
        });

        const num = (val, fallback, min, max) => {
            const n = parseFloat(val);
            return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
        };
        const updateVisibility = () => {
            $('.ar_inc').toggle(s.delayMode === 'increasing');
            $('.ar_custom').toggle(s.delayMode === 'custom');
            $('.ar_base').toggle(s.delayMode !== 'custom');
        };

        $('#ar_mode').val(s.delayMode).on('change', function () {
            s.delayMode = $(this).val();
            updateVisibility();
            ctx().saveSettingsDebounced();
        });
        $('#ar_delay').val(s.baseDelaySec).on('input', function () {
            s.baseDelaySec = num($(this).val(), DEFAULTS.baseDelaySec, 0, 120);
            ctx().saveSettingsDebounced();
        });
        $('#ar_step').val(s.stepSec).on('input', function () {
            s.stepSec = num($(this).val(), DEFAULTS.stepSec, 0, 60);
            ctx().saveSettingsDebounced();
        });
        $('#ar_cap').val(s.maxDelaySec).on('input', function () {
            s.maxDelaySec = num($(this).val(), DEFAULTS.maxDelaySec, 0, 120);
            ctx().saveSettingsDebounced();
        });
        $('#ar_custom').val(s.customDelays).on('input', function () {
            s.customDelays = String($(this).val());
            ctx().saveSettingsDebounced();
        });
        updateVisibility();
        $('#ar_debug').prop('checked', s.debug).on('change', function () {
            s.debug = $(this).prop('checked');
            ctx().saveSettingsDebounced();
        });
    }

    // ---- Init ----

    jQuery(() => {
        const { eventSource, event_types } = ctx();

        buildSettingsUi();

        eventSource.on(event_types.GENERATION_STARTED, onGenerationStarted);
        eventSource.on(event_types.MESSAGE_RECEIVED, onReply);
        eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, onReply);
        eventSource.on(event_types.GENERATION_STOPPED, onStopped);
        eventSource.on(event_types.CHAT_CHANGED, resetState);

        setInterval(watchdog, 1000);
        console.log(LOG, 'Loaded.');
    });
})();
