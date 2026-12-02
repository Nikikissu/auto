// Auto Retry - automatically retries failed replies and failed swipes in SillyTavern.
// Uses SillyTavern.getContext() so it doesn't depend on relative import paths.

(() => {
    'use strict';

    const MODULE = 'auto_retry';
    const LOG = '[Auto Retry]';
    const DEFAULTS = { enabled: true, maxRetries: 3, baseDelaySec: 3, debug: false };
    const TRACKED_TYPES = new Set(['normal', 'swipe', 'regenerate']);

    let pending = null;       // the generation we are currently watching
    let retryCount = 0;       // retries used for the current failure streak
    let retryTimer = null;    // timer for a scheduled retry
    let retryingNow = false;  // true while a generation started by us is starting up
    let retryingNowTimer = null;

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

        pending = { type: t, startedAt: Date.now(), idleTicks: 0 };
        log('Generation started:', t);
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

    function handleFailure() {
        const failed = pending;
        pending = null;
        if (!failed) return;

        const s = getSettings();
        if (retryCount >= s.maxRetries) {
            toastr.error(`Gave up after ${s.maxRetries} retries.`, 'Auto Retry');
            retryCount = 0;
            return;
        }

        retryCount++;
        const delayMs = s.baseDelaySec * 1000 * retryCount; // 3s, 6s, 9s...
        toastr.warning(
            `Generation failed. Retrying (${retryCount}/${s.maxRetries}) in ${delayMs / 1000}s...`,
            'Auto Retry',
        );
        log('Failure detected, scheduling retry', retryCount, 'of type', failed.type);

        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
            retryTimer = null;
            if (isGenerating()) return; // user already started something themselves
            doRetry(failed.type);
        }, delayMs);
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
                    <label for="ar_delay">Base delay (seconds, multiplied on each retry)</label>
                    <input type="number" id="ar_delay" class="text_pole" min="1" max="60">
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
        $('#ar_delay').val(s.baseDelaySec).on('input', function () {
            s.baseDelaySec = Math.max(1, Math.min(60, Number($(this).val()) || DEFAULTS.baseDelaySec));
            ctx().saveSettingsDebounced();
        });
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
        eventSource.on(event_types.MESSAGE_RECEIVED, onSuccess);
        eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, onSuccess);
        eventSource.on(event_types.GENERATION_STOPPED, onStopped);
        eventSource.on(event_types.CHAT_CHANGED, resetState);

        setInterval(watchdog, 1000);
        console.log(LOG, 'Loaded.');
    });
})();
