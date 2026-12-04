/* shell-server.js — Self-hosted Slider integration:
 *  - Auto-downloads the server's GameCube Animal Crossing (GAFE01 Rev 0)
 *    CISO disc image into IDBFS (/orig/user-rom.iso) with ETag caching.
 *  - Replaces browser-local save slots with server-persisted save slots
 *    that can be switched, created, renamed, duplicated, imported, exported,
 *    and synced automatically whenever Animal Crossing writes to memory card.
 */
(function () {
    'use strict';

    var ROM_PATH = '/orig/user-rom.iso';
    var ROM_ETAG_KEY = 'slider:server-rom-etag';
    var CARD_A_DIR = '/save/card_a';
    var CARD_B_DIR = '/save/card_b';
    var CARD_A_GCI = 'DobutsunomoriP_MURA.gci';

    var state = {
        user: null,
        rom: null,
        romLoadedInFs: false,
        romSyncing: false,
        slots: [],
        activeSlotId: null,
        bootedSlotId: null,
        gameRunning: false,
        launching: false,
        uploadQueue: Promise.resolve(),
        toastTimer: null,
        romPollTimer: null,
    };

    // ----- DOM helpers -----
    function $(id) { return document.getElementById(id); }

    function escapeHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function fmtBytes(n) {
        if (!n) return '0 B';
        if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
        if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
        if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
        return n + ' B';
    }

    function fmtRelative(iso) {
        if (!iso) return '';
        var ts = Date.parse(iso);
        if (!isFinite(ts)) return '';
        var diff = Math.max(0, Date.now() - ts);
        var sec = Math.floor(diff / 1000);
        if (sec < 60) return 'just now';
        var min = Math.floor(sec / 60);
        if (min < 60) return min + 'm ago';
        var hr = Math.floor(min / 60);
        if (hr < 24) return hr + 'h ago';
        var day = Math.floor(hr / 24);
        if (day < 14) return day + 'd ago';
        try { return new Date(ts).toLocaleDateString(); } catch (e) { return ''; }
    }

    function showToast(msg, kind) {
        var el = $('server-save-toast');
        if (!el) return;
        el.textContent = msg;
        el.className = 'visible' + (kind ? ' ' + kind : '');
        if (state.toastTimer) clearTimeout(state.toastTimer);
        state.toastTimer = setTimeout(function () {
            el.className = '';
        }, kind === 'error' ? 5000 : 2800);
    }

    function setPickerSlotStatus(msg, kind) {
        var el = $('server-slots-status');
        if (!el) return;
        el.textContent = msg || '';
        el.className = 'rom-saves-status' + (kind ? ' ' + kind : '');
    }

    function setSettingsSlotStatus(msg, kind) {
        var el = $('settings-server-slots-status');
        if (!el) return;
        el.textContent = msg || '';
        el.className = 'rom-saves-status' + (kind ? ' ' + kind : '');
    }

    function setBothSlotStatus(msg, kind) {
        setPickerSlotStatus(msg, kind);
        setSettingsSlotStatus(msg, kind);
    }

    function confirmSafe(msg) {
        if (typeof window.withAudioSilenced === 'function') {
            return window.withAudioSilenced(function () { return window.confirm(msg); });
        }
        return window.confirm(msg);
    }

    function promptSafe(msg, defVal) {
        if (typeof window.withAudioSilenced === 'function') {
            return window.withAudioSilenced(function () { return window.prompt(msg, defVal); });
        }
        return window.prompt(msg, defVal);
    }

    // ----- API helpers -----
    async function apiJson(url, opts) {
        var res = await fetch(url, Object.assign({ credentials: 'same-origin' }, opts || {}));
        if (res.status === 401) {
            window.location.href = '/auth/login?next=' + encodeURIComponent(window.location.pathname);
            throw new Error('Sign-in required');
        }
        var data = null;
        try { data = await res.json(); } catch (e) {}
        if (!res.ok) {
            throw new Error((data && data.error) || ('HTTP ' + res.status));
        }
        return data;
    }

    function getActiveSlot() {
        for (var i = 0; i < state.slots.length; i++) {
            if (state.slots[i].id === state.activeSlotId) return state.slots[i];
        }
        return state.slots[0] || null;
    }

    // ----- Emscripten FS helpers -----
    function fsReady() {
        return typeof FS !== 'undefined' && typeof Module !== 'undefined';
    }

    function syncFsPromise(populate) {
        return new Promise(function (resolve, reject) {
            if (!fsReady()) { resolve(); return; }
            FS.syncfs(!!populate, function (err) {
                if (err) reject(err);
                else resolve();
            });
        });
    }

    function clearDirGcis(dir) {
        try { FS.mkdir(dir); } catch (e) {}
        try {
            var names = FS.readdir(dir);
            for (var i = 0; i < names.length; i++) {
                var n = names[i];
                if (/\.gci$/i.test(n) && n !== '.' && n !== '..') {
                    try { FS.unlink(dir + '/' + n); } catch (e) {}
                }
            }
        } catch (e) {}
    }

    function readCardFromMemfs(card) {
        if (!fsReady()) return null;
        var dir = card === 'a' ? CARD_A_DIR : CARD_B_DIR;
        try {
            var names = FS.readdir(dir).filter(function (n) {
                return /\.gci$/i.test(n) && n !== '.' && n !== '..';
            });
            if (names.length === 0) return null;
            var fname = (card === 'a' && names.indexOf(CARD_A_GCI) >= 0) ? CARD_A_GCI : names[0];
            var bytes = FS.readFile(dir + '/' + fname);
            return { filename: fname, bytes: bytes };
        } catch (e) {
            return null;
        }
    }

    // ----- Server ROM sync -----
    function updateStartButton() {
        var ready = state.romLoadedInFs && !!state.activeSlotId && !state.launching &&
                    fsReady() && !!Module.__rom_ready && !!Module.__save_ready;
        if (typeof window.setStartEnabled === 'function') {
            window.setStartEnabled(ready);
        } else {
            var btn = $('rom-start');
            if (btn) btn.disabled = !ready;
        }
        var btn = $('rom-start');
        var active = getActiveSlot();
        if (btn && active && !state.launching) {
            var town = active.cardA && active.cardA.townName ? ' · ' + active.cardA.townName : ' · New Town';
            btn.textContent = 'Play (' + active.name + town + ')';
        }
    }

    function renderRomCard() {
        var box = $('server-rom-box');
        var textEl = $('server-rom-text');
        var hintEl = $('server-rom-hint');
        var retryBtn = $('server-rom-retry');
        if (!box || !textEl) return;

        var rom = state.rom;
        if (!rom) {
            textEl.textContent = 'Checking server disc image…';
            if (hintEl) hintEl.textContent = '';
            if (retryBtn) retryBtn.style.display = 'none';
            return;
        }
        if (rom.preparing) {
            textEl.textContent = 'Server is compressing ' + (rom.filename || 'disc image') + ' to CISO…';
            if (hintEl) hintEl.textContent = 'This happens once per ISO and caches on underscore.';
            if (retryBtn) retryBtn.style.display = 'none';
            return;
        }
        if (!rom.available) {
            textEl.textContent = rom.error || 'No Animal Crossing (GAFE01 Rev 0) ISO found on underscore.';
            if (hintEl) hintEl.textContent = rom.hint || '';
            if (retryBtn) retryBtn.style.display = '';
            if (typeof window.setRomStatus === 'function') {
                window.setRomStatus(rom.error || 'Disc image missing on server.', 'error');
            }
            return;
        }
        if (retryBtn) retryBtn.style.display = 'none';
        if (hintEl) {
            hintEl.textContent = rom.filename + ' · ' + fmtBytes(rom.cisoSize) + ' CISO (hosted on underscore)';
        }
        if (state.romLoadedInFs) {
            textEl.textContent = 'Disc image ready';
        } else if (state.romSyncing) {
            textEl.textContent = 'Downloading disc image from underscore…';
        } else {
            textEl.textContent = 'Waiting for WASM runtime…';
        }
    }

    async function ensureRomInIdbfs() {
        if (state.romSyncing) return;
        if (!state.rom || !state.rom.available) {
            state.romLoadedInFs = false;
            renderRomCard();
            updateStartButton();
            return;
        }
        if (!fsReady() || !Module.__rom_ready) {
            renderRomCard();
            updateStartButton();
            return;
        }

        // Check if matching ROM is already cached in IDBFS.
        var cachedEtag = null;
        try { cachedEtag = localStorage.getItem(ROM_ETAG_KEY); } catch (e) {}
        if (cachedEtag && cachedEtag === state.rom.etag) {
            try {
                var st = FS.stat(ROM_PATH);
                if (st && st.size === state.rom.cisoSize) {
                    state.romLoadedInFs = true;
                    if (typeof window.setRomStatus === 'function') {
                        window.setRomStatus('ROM ready (cached · ' + fmtBytes(st.size) + ')', 'ok');
                    }
                    renderRomCard();
                    updateStartButton();
                    return;
                }
            } catch (e) { /* not cached yet */ }
        }

        // Download CISO from server with progress reporting.
        state.romSyncing = true;
        renderRomCard();
        updateStartButton();
        if (typeof window.setRomStatus === 'function') {
            window.setRomStatus('Downloading ROM from underscore… 0%', 'loading');
        }

        try {
            var res = await fetch('/api/rom', { credentials: 'same-origin' });
            if (res.status === 401) {
                window.location.href = '/auth/login';
                return;
            }
            if (!res.ok) throw new Error('ROM download failed (HTTP ' + res.status + ')');

            var total = parseInt(res.headers.get('content-length') || '0', 10) || state.rom.cisoSize || 0;
            var bytes;
            if (res.body && typeof res.body.getReader === 'function') {
                var reader = res.body.getReader();
                var chunks = [];
                var received = 0;
                while (true) {
                    var step = await reader.read();
                    if (step.done) break;
                    chunks.push(step.value);
                    received += step.value.byteLength;
                    if (total > 0 && typeof window.setRomStatus === 'function') {
                        var pct = Math.min(100, Math.round((received / total) * 100));
                        window.setRomStatus('Downloading ROM from underscore… ' + pct + '% (' + fmtBytes(received) + ' / ' + fmtBytes(total) + ')', 'loading');
                    }
                }
                bytes = new Uint8Array(received);
                var offset = 0;
                for (var i = 0; i < chunks.length; i++) {
                    bytes.set(chunks[i], offset);
                    offset += chunks[i].byteLength;
                }
            } else {
                bytes = new Uint8Array(await res.arrayBuffer());
            }

            try { FS.mkdir('/orig'); } catch (e) {}
            FS.writeFile(ROM_PATH, bytes);
            if (typeof window.setRomStatus === 'function') {
                window.setRomStatus('Caching ROM locally…', 'loading');
            }
            try {
                await syncFsPromise(false);
                try { localStorage.setItem(ROM_ETAG_KEY, state.rom.etag); } catch (e) {}
            } catch (syncErr) {
                // Non-fatal: MEMFS still has the ROM for this session even if IDB quota is tight.
                console.warn('[server-rom] IDBFS cache failed (continuing in memory):', syncErr);
            }

            state.romLoadedInFs = true;
            if (typeof window.setRomStatus === 'function') {
                window.setRomStatus('ROM ready (' + fmtBytes(bytes.byteLength) + ')', 'ok');
            }
        } catch (err) {
            state.romLoadedInFs = false;
            console.error('[server-rom] download failed:', err);
            if (typeof window.setRomStatus === 'function') {
                window.setRomStatus('ROM download failed: ' + (err && err.message || err), 'error');
            }
            var retryBtn = $('server-rom-retry');
            if (retryBtn) retryBtn.style.display = '';
        } finally {
            state.romSyncing = false;
            renderRomCard();
            updateStartButton();
        }
    }

    function scheduleRomPoll() {
        if (state.romPollTimer) clearTimeout(state.romPollTimer);
        state.romPollTimer = setTimeout(async function () {
            try {
                var info = await apiJson('/api/rom/info');
                state.rom = info;
                renderRomCard();
                if (info.preparing) {
                    scheduleRomPoll();
                } else if (info.available) {
                    ensureRomInIdbfs();
                }
            } catch (e) {
                // ignore transient poll error
            }
        }, 1500);
    }

    // ----- Server Save Sync (MEMFS <-> Server) -----
    async function hydrateActiveSlotToMemfs() {
        var slot = getActiveSlot();
        if (!slot) throw new Error('No active save slot selected.');
        if (!fsReady() || !Module.__save_ready) {
            throw new Error('Save filesystem not ready yet.');
        }

        clearDirGcis(CARD_A_DIR);
        clearDirGcis(CARD_B_DIR);

        if (slot.cardA && slot.cardA.present) {
            var resA = await fetch('/api/slots/' + encodeURIComponent(slot.id) + '/card/a', {
                credentials: 'same-origin',
                cache: 'no-store',
            });
            if (resA.status === 401) {
                window.location.href = '/auth/login';
                throw new Error('Unauthorized');
            }
            if (!resA.ok) throw new Error('Failed to load Card A (HTTP ' + resA.status + ')');
            var bytesA = new Uint8Array(await resA.arrayBuffer());
            FS.writeFile(CARD_A_DIR + '/' + CARD_A_GCI, bytesA);
        }

        if (slot.cardB && slot.cardB.present) {
            var resB = await fetch('/api/slots/' + encodeURIComponent(slot.id) + '/card/b', {
                credentials: 'same-origin',
                cache: 'no-store',
            });
            if (resB.ok) {
                var fnameB = decodeURIComponent(resB.headers.get('x-gci-filename') || 'visit.gci');
                var bytesB = new Uint8Array(await resB.arrayBuffer());
                FS.writeFile(CARD_B_DIR + '/' + fnameB, bytesB);
            }
        }

        await syncFsPromise(false);
        state.bootedSlotId = slot.id;
    }

    function uploadMemfsCardToServer(card, opts) {
        opts = opts || {};
        var targetSlotId = opts.slotId || state.bootedSlotId || state.activeSlotId;
        if (!targetSlotId) return Promise.resolve(false);
        var data = readCardFromMemfs(card);
        if (!data || !data.bytes || data.bytes.length < 0x40) return Promise.resolve(false);

        var bytesCopy = new Uint8Array(data.bytes);
        var attempt = function (triesLeft) {
            return fetch('/api/slots/' + encodeURIComponent(targetSlotId) + '/card/' + card, {
                method: 'PUT',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/octet-stream' },
                body: bytesCopy,
                keepalive: !!opts.keepalive && bytesCopy.byteLength < 60000,
            }).then(function (res) {
                if (!res.ok) return res.json().catch(function () { return {}; }).then(function (j) {
                    throw new Error(j.error || ('HTTP ' + res.status));
                });
                return res.json();
            }).then(function (payload) {
                if (payload && payload.slots) {
                    state.slots = payload.slots;
                    state.activeSlotId = payload.activeSlotId;
                    renderAllSlotLists();
                }
                var slot = payload && payload.slot;
                var label = slot ? slot.name : targetSlotId;
                var town = slot && card === 'a' && slot.cardA && slot.cardA.townName
                    ? ' (' + slot.cardA.townName + ')' : '';
                if (!opts.silent) showToast('Saved to ' + label + town, 'ok');
                return true;
            }).catch(function (err) {
                if (triesLeft > 0) {
                    return new Promise(function (r) { setTimeout(r, 2000); })
                        .then(function () { return attempt(triesLeft - 1); });
                }
                console.error('[server-saves] upload failed:', err);
                if (!opts.silent) showToast('Save sync failed: ' + (err && err.message || err), 'error');
                return false;
            });
        };

        state.uploadQueue = state.uploadQueue.then(function () {
            return attempt(1);
        });
        return state.uploadQueue;
    }

    // Hook window._stampSave so every in-game save (from pc_web_sync_save in C)
    // automatically persists to underscore!
    var _origStampSave = window._stampSave;
    window._stampSave = function (slot) {
        if (typeof _origStampSave === 'function') {
            try { _origStampSave(slot); } catch (e) {}
        }
        if (state.gameRunning && (slot === 'a' || slot === 'b')) {
            uploadMemfsCardToServer(slot);
        }
    };

    // ----- Slot actions -----
    async function refreshStatusFromServer() {
        var data = await apiJson('/api/status');
        state.user = data.user || null;
        state.rom = data.rom || null;
        if (data.saves) {
            state.slots = data.saves.slots || [];
            state.activeSlotId = data.saves.activeSlotId || null;
        }
        renderUserBar();
        renderRomCard();
        renderAllSlotLists();
        if (state.rom && state.rom.preparing) {
            scheduleRomPoll();
        } else if (state.rom && state.rom.available) {
            ensureRomInIdbfs();
        }
        updateStartButton();
    }

    async function selectOrSwitchSlot(slotId, inGame) {
        if (slotId === state.activeSlotId && !inGame) return;
        if (inGame && slotId === state.bootedSlotId) return;

        if (inGame) {
            var target = state.slots.find(function (s) { return s.id === slotId; });
            var label = target ? target.name : slotId;
            var ok = confirmSafe(
                'Switch to "' + label + '"?\n\n' +
                'Your current save will be synced to underscore and the game will reload.'
            );
            if (!ok) return;
            setSettingsSlotStatus('Syncing current save and switching…', 'loading');
            try {
                await uploadMemfsCardToServer('a', { silent: true });
                await uploadMemfsCardToServer('b', { silent: true });
                await apiJson('/api/slots/' + encodeURIComponent(slotId) + '/activate', { method: 'POST' });
                window._skipBeforeUnload = true;
                window.location.reload();
            } catch (err) {
                setSettingsSlotStatus('Switch failed: ' + (err && err.message || err), 'error');
            }
            return;
        }

        try {
            var res = await apiJson('/api/slots/' + encodeURIComponent(slotId) + '/activate', { method: 'POST' });
            state.slots = res.slots;
            state.activeSlotId = res.activeSlotId;
            renderAllSlotLists();
            updateStartButton();
            setPickerSlotStatus('');
        } catch (err) {
            setPickerSlotStatus('Could not switch slot: ' + (err && err.message || err), 'error');
        }
    }

    async function createNewSlot() {
        var name = promptSafe('Name for new save slot:', 'Slot ' + (state.slots.length + 1));
        if (name === null) return;
        name = name.trim();
        if (!name) return;
        try {
            var res = await apiJson('/api/slots', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ name: name }),
            });
            state.slots = res.slots;
            state.activeSlotId = res.activeSlotId;
            renderAllSlotLists();
            updateStartButton();
            setBothSlotStatus('Created "' + name + '".', 'ok');
        } catch (err) {
            setBothSlotStatus('Create failed: ' + (err && err.message || err), 'error');
        }
    }

    async function renameSlot(slotId) {
        var cur = state.slots.find(function (s) { return s.id === slotId; });
        if (!cur) return;
        var name = promptSafe('Rename save slot:', cur.name);
        if (name === null) return;
        name = name.trim();
        if (!name || name === cur.name) return;
        try {
            var res = await apiJson('/api/slots/' + encodeURIComponent(slotId), {
                method: 'PATCH',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ name: name }),
            });
            state.slots = res.slots;
            state.activeSlotId = res.activeSlotId;
            renderAllSlotLists();
            updateStartButton();
            setBothSlotStatus('Renamed to "' + name + '".', 'ok');
        } catch (err) {
            setBothSlotStatus('Rename failed: ' + (err && err.message || err), 'error');
        }
    }

    async function duplicateSlot(slotId) {
        var cur = state.slots.find(function (s) { return s.id === slotId; });
        if (!cur) return;
        var name = promptSafe('Name for duplicated slot:', cur.name + ' (Copy)');
        if (name === null) return;
        name = name.trim();
        if (!name) return;
        try {
            var res = await apiJson('/api/slots/' + encodeURIComponent(slotId) + '/duplicate', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ name: name }),
            });
            state.slots = res.slots;
            state.activeSlotId = res.activeSlotId;
            renderAllSlotLists();
            updateStartButton();
            setBothSlotStatus('Duplicated "' + cur.name + '" to "' + name + '".', 'ok');
        } catch (err) {
            setBothSlotStatus('Duplicate failed: ' + (err && err.message || err), 'error');
        }
    }

    async function deleteSlot(slotId) {
        var cur = state.slots.find(function (s) { return s.id === slotId; });
        if (!cur) return;
        if (state.slots.length <= 1) {
            setBothSlotStatus('You must keep at least one save slot.', 'error');
            return;
        }
        var town = cur.cardA && cur.cardA.townName ? ' (Town: ' + cur.cardA.townName + ')' : '';
        if (!confirmSafe('Delete save slot "' + cur.name + '"' + town + '?')) return;
        try {
            var res = await apiJson('/api/slots/' + encodeURIComponent(slotId), { method: 'DELETE' });
            state.slots = res.slots;
            state.activeSlotId = res.activeSlotId;
            renderAllSlotLists();
            updateStartButton();
            setBothSlotStatus('Deleted "' + cur.name + '".', 'ok');
        } catch (err) {
            setBothSlotStatus('Delete failed: ' + (err && err.message || err), 'error');
        }
    }

    async function clearCard(slotId, card) {
        var cur = state.slots.find(function (s) { return s.id === slotId; });
        if (!cur) return;
        var label = card === 'a' ? 'Card A' : 'Card B';
        if (!confirmSafe('Clear ' + label + ' in "' + cur.name + '"? (A backup is kept on the server.)')) return;
        try {
            var res = await apiJson('/api/slots/' + encodeURIComponent(slotId) + '/card/' + card, {
                method: 'DELETE',
            });
            state.slots = res.slots;
            state.activeSlotId = res.activeSlotId;
            renderAllSlotLists();
            updateStartButton();
            setBothSlotStatus('Cleared ' + label + ' in "' + cur.name + '".', 'ok');
        } catch (err) {
            setBothSlotStatus('Clear failed: ' + (err && err.message || err), 'error');
        }
    }

    async function exportCard(slotId, card) {
        var cur = state.slots.find(function (s) { return s.id === slotId; });
        if (!cur) return;
        try {
            var res = await fetch('/api/slots/' + encodeURIComponent(slotId) + '/card/' + card, {
                credentials: 'same-origin',
                cache: 'no-store',
            });
            if (!res.ok) throw new Error('No save data on Card ' + card.toUpperCase());
            var blob = await res.blob();
            var town = decodeURIComponent(res.headers.get('x-town-name') || '').replace(/[^A-Za-z0-9_-]/g, '_');
            var prefix = town || cur.name.replace(/[^A-Za-z0-9_-]/g, '_');
            var d = new Date();
            var stamp = d.getFullYear() + ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2);
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = prefix + '-card_' + card + '-' + stamp + '.gci';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
            setBothSlotStatus('Exported Card ' + card.toUpperCase() + ' from "' + cur.name + '".', 'ok');
        } catch (err) {
            setBothSlotStatus('Export failed: ' + (err && err.message || err), 'error');
        }
    }

    function triggerImportGci(slotId, card) {
        var input = $('server-gci-file');
        if (!input) return;
        input.value = '';
        input.dataset.slotId = slotId;
        input.dataset.card = card;
        input.click();
    }

    async function loadOtherSlotIntoCardB(targetSlotId) {
        var candidates = state.slots.filter(function (s) {
            return s.id !== targetSlotId && s.cardA && s.cardA.present;
        });
        if (candidates.length === 0) {
            setBothSlotStatus('No other save slot has a town to visit yet.', 'error');
            return;
        }
        var lines = candidates.map(function (s, idx) {
            var t = s.cardA.townName ? ' (Town: ' + s.cardA.townName + ')' : '';
            return (idx + 1) + '. ' + s.name + t;
        }).join('\n');
        var pick = promptSafe('Enter number of the slot to load into Card B (for visiting by train):\n\n' + lines, '1');
        if (pick === null) return;
        var num = parseInt(pick, 10);
        if (!isFinite(num) || num < 1 || num > candidates.length) {
            setBothSlotStatus('Invalid selection.', 'error');
            return;
        }
        var source = candidates[num - 1];
        try {
            var res = await apiJson('/api/slots/' + encodeURIComponent(targetSlotId) + '/copy-to-card-b', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sourceSlotId: source.id }),
            });
            state.slots = res.slots;
            state.activeSlotId = res.activeSlotId;
            renderAllSlotLists();
            setBothSlotStatus('Loaded "' + source.name + '" into Card B.', 'ok');
        } catch (err) {
            setBothSlotStatus('Failed: ' + (err && err.message || err), 'error');
        }
    }

    // ----- Rendering -----
    function renderUserBar() {
        var pickerUser = $('server-user-info');
        var settingsUser = $('settings-user-info');
        var text = state.user ? (state.user.name || state.user.username || state.user.email || 'Signed in') : '';
        if (pickerUser) pickerUser.textContent = text;
        if (settingsUser) settingsUser.textContent = text;
    }

    function renderSlotListInto(container, inGame) {
        if (!container) return;
        container.innerHTML = '';

        state.slots.forEach(function (slot) {
            var isSelected = inGame ? (slot.id === state.bootedSlotId) : (slot.id === state.activeSlotId);
            var card = document.createElement('div');
            card.className = 'server-slot-card' + (isSelected ? ' is-active' : '');

            var aInfo = slot.cardA && slot.cardA.present
                ? ((slot.cardA.townName ? 'Town: ' + slot.cardA.townName + ' · ' : '') +
                   fmtBytes(slot.cardA.size) +
                   (slot.cardA.updatedAt ? ' · saved ' + fmtRelative(slot.cardA.updatedAt) : ''))
                : 'Empty (new town)';

            var bInfo = slot.cardB && slot.cardB.present
                ? ('Card B: ' + (slot.cardB.townName || slot.cardB.filename) + ' (' + fmtBytes(slot.cardB.size) + ')')
                : 'Card B: empty';

            var primaryBtnHtml = isSelected
                ? '<span class="server-slot-badge">' + (inGame ? 'Playing' : 'Active') + '</span>'
                : '<button type="button" class="rom-saves-btn server-slot-select" data-action="select">' +
                  (inGame ? 'Switch & Reload' : 'Select') + '</button>';

            card.innerHTML =
                '<div class="server-slot-top">' +
                    '<div class="server-slot-title">' +
                        '<span class="server-slot-name">' + escapeHtml(slot.name) + '</span>' +
                        (isSelected ? '' : '') +
                    '</div>' +
                    '<div class="server-slot-primary">' + primaryBtnHtml + '</div>' +
                '</div>' +
                '<div class="server-slot-meta">' + escapeHtml(aInfo) + '</div>' +
                '<div class="server-slot-meta secondary">' + escapeHtml(bInfo) + '</div>' +
                '<div class="server-slot-actions">' +
                    '<button type="button" class="rom-saves-btn rom-saves-btn-secondary" data-action="rename">Rename</button>' +
                    '<button type="button" class="rom-saves-btn rom-saves-btn-secondary" data-action="duplicate">Duplicate</button>' +
                    '<button type="button" class="rom-saves-btn rom-saves-btn-secondary" data-action="import-a">Import A…</button>' +
                    (slot.cardA && slot.cardA.present
                        ? '<button type="button" class="rom-saves-btn rom-saves-btn-secondary" data-action="export-a">Export A</button>'
                        : '') +
                    '<button type="button" class="rom-saves-btn rom-saves-btn-secondary" data-action="visit-b">Visit Slot (B)…</button>' +
                    '<button type="button" class="rom-saves-btn rom-saves-btn-secondary" data-action="import-b">Import B…</button>' +
                    (slot.cardB && slot.cardB.present
                        ? '<button type="button" class="rom-saves-btn rom-saves-btn-secondary" data-action="clear-b">Clear B</button>'
                        : '') +
                    (state.slots.length > 1 && !(inGame && isSelected)
                        ? '<button type="button" class="rom-saves-btn rom-saves-btn-secondary" data-action="delete">Delete</button>'
                        : '') +
                '</div>';

            if (!inGame && !isSelected) {
                card.addEventListener('click', function (ev) {
                    if (ev.target && ev.target.closest && ev.target.closest('button')) return;
                    selectOrSwitchSlot(slot.id, false);
                });
            }

            card.addEventListener('click', function (ev) {
                var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-action]') : null;
                if (!btn) return;
                ev.stopPropagation();
                var act = btn.dataset.action;
                if (act === 'select') selectOrSwitchSlot(slot.id, inGame);
                else if (act === 'rename') renameSlot(slot.id);
                else if (act === 'duplicate') duplicateSlot(slot.id);
                else if (act === 'import-a') triggerImportGci(slot.id, 'a');
                else if (act === 'export-a') exportCard(slot.id, 'a');
                else if (act === 'import-b') triggerImportGci(slot.id, 'b');
                else if (act === 'visit-b') loadOtherSlotIntoCardB(slot.id);
                else if (act === 'clear-b') clearCard(slot.id, 'b');
                else if (act === 'delete') deleteSlot(slot.id);
            });

            container.appendChild(card);
        });
    }

    function renderAllSlotLists() {
        renderSlotListInto($('server-slots-list'), false);
        renderSlotListInto($('settings-server-slots-list'), true);
    }

    // ----- Launch hook called by shell.html Start button -----
    window._prepareServerLaunch = async function () {
        if (state.launching) return false;
        state.launching = true;
        updateStartButton();
        try {
            if (!state.romLoadedInFs) {
                await ensureRomInIdbfs();
            }
            if (!state.romLoadedInFs) {
                throw new Error('Server ROM is not loaded yet.');
            }
            if (typeof window.setRomStatus === 'function') {
                window.setRomStatus('Loading save slot from underscore…', 'loading');
            }
            await hydrateActiveSlotToMemfs();
            state.gameRunning = true;
            return true;
        } catch (err) {
            console.error('[server-launch] failed:', err);
            if (typeof window.setRomStatus === 'function') {
                window.setRomStatus('Launch failed: ' + (err && err.message || err), 'error');
            }
            return false;
        } finally {
            state.launching = false;
            updateStartButton();
        }
    };

    // ----- Wire hooks into shell.html runtime lifecycle -----
    var _prevOnRomReady = window._onRomReady;
    window._onRomReady = function () {
        if (typeof _prevOnRomReady === 'function') {
            try { _prevOnRomReady(); } catch (e) {}
        }
        if (typeof window.setRomDropVisible === 'function') window.setRomDropVisible(false);
        ensureRomInIdbfs();
        updateStartButton();
    };

    var _prevOnSaveReady = window._onSaveReady;
    window._onSaveReady = function () {
        if (typeof _prevOnSaveReady === 'function') {
            try { _prevOnSaveReady(); } catch (e) {}
        }
        updateStartButton();
    };

    window._onSettingsMenuOpen = function () {
        setSettingsSlotStatus('');
        apiJson('/api/slots').then(function (data) {
            state.slots = data.slots || [];
            state.activeSlotId = data.activeSlotId || null;
            renderAllSlotLists();
        }).catch(function () {});
    };

    // ----- Wire static buttons -----
    var gciInput = $('server-gci-file');
    if (gciInput) {
        gciInput.addEventListener('change', async function () {
            var f = this.files && this.files[0];
            if (!f) return;
            var slotId = this.dataset.slotId;
            var card = this.dataset.card || 'a';
            setBothSlotStatus('Uploading .gci to underscore…');
            try {
                var buf = await f.arrayBuffer();
                var res = await fetch('/api/slots/' + encodeURIComponent(slotId) + '/card/' + card, {
                    method: 'PUT',
                    credentials: 'same-origin',
                    headers: { 'content-type': 'application/octet-stream' },
                    body: buf,
                });
                var json = await res.json().catch(function () { return {}; });
                if (!res.ok) throw new Error(json.error || ('HTTP ' + res.status));
                state.slots = json.slots;
                state.activeSlotId = json.activeSlotId;
                renderAllSlotLists();
                updateStartButton();
                setBothSlotStatus(
                    'Imported ' + f.name + ' to Card ' + card.toUpperCase() +
                    (state.gameRunning && slotId === state.bootedSlotId ? ' (reload to apply in-game).' : '.'),
                    'ok'
                );
            } catch (err) {
                setBothSlotStatus('Import failed: ' + (err && err.message || err), 'error');
            }
        });
    }

    var btnNewPicker = $('server-slot-new');
    if (btnNewPicker) btnNewPicker.addEventListener('click', createNewSlot);

    var btnNewSettings = $('settings-server-slot-new');
    if (btnNewSettings) btnNewSettings.addEventListener('click', createNewSlot);

    var btnSyncNow = $('settings-server-sync-now');
    if (btnSyncNow) {
        btnSyncNow.addEventListener('click', async function () {
            setSettingsSlotStatus('Syncing active slot to underscore…');
            var okA = await uploadMemfsCardToServer('a', { silent: true });
            var okB = await uploadMemfsCardToServer('b', { silent: true });
            if (okA || okB) {
                setSettingsSlotStatus('Synced active save to underscore.', 'ok');
            } else {
                setSettingsSlotStatus('No in-memory save data yet (save in-game first).');
            }
        });
    }

    var btnRetryRom = $('server-rom-retry');
    if (btnRetryRom) {
        btnRetryRom.addEventListener('click', function () {
            refreshStatusFromServer();
        });
    }

    // Hide manual ROM drop zone in server mode.
    if (typeof window.setRomDropVisible === 'function') {
        window.setRomDropVisible(false);
    }

    // Boot initial fetch.
    refreshStatusFromServer().catch(function (err) {
        console.error('[server] initial status failed:', err);
        if (typeof window.setRomStatus === 'function') {
            window.setRomStatus('Could not reach Slider server: ' + (err && err.message || err), 'error');
        }
    });
})();
