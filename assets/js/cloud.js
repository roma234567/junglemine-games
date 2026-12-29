/*
 * Cloud players for the JungleMine clone (Supabase).
 *
 *  - On first visit an anonymous player is created automatically (no login needed):
 *    games stay fully playable as a guest, progress is kept in localStorage.
 *  - State is mirrored to Supabase table `players` (own row only, RLS).
 *  - "Войти" button in the header opens the account window: e-mail + password
 *    registration converts the guest in place (same player id, progress kept);
 *    existing accounts can sign in to load their balance/credits/history.
 *  - If Supabase is unreachable the game keeps working locally and syncs later.
 */
(function () {
    'use strict';

    var W = window, C = W.__JMClone;
    if (!C) return;
    var doc = (typeof document !== 'undefined') ? document : null;

    var SUPA = 'https://vxyvkwhuqgplvawohwwj.supabase.co';
    var ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZ4eXZrd2h1cWdwbHZhd29od3dqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTg0NjUxOTcsImV4cCI6MjExNDA0MTE5N30.ADoAOvbEezlJMakcdxTwmDlmCyJJQ4vOgaS4ij1aXJY';
    var AUTH_KEY = 'jmclone.auth.v1';
    var DIRTY_KEY = 'jmclone.dirty';
    var HINT_KEY = 'jmclone.authHint';
    var ABUSE_CONF_KEY = 'jmclone.abuse.confetti';
    var ADMIN_REV_KEY = 'jmclone.adminRev.v1';

    var ls = null;
    try { ls = W.localStorage; } catch (e) { ls = null; }
    function lsGet(k) { try { return ls ? ls.getItem(k) : null; } catch (e) { return null; } }
    function lsSet(k, v) { try { if (ls) ls.setItem(k, v); } catch (e) { /* ignore */ } }
    function lsDel(k) { try { if (ls) ls.removeItem(k); } catch (e) { /* ignore */ } }

    // Snapshot of the local state as it was BEFORE local-api's initDom touched it.
    var bootRaw = lsGet(C.KEY);
    var bootDirty = lsGet(DIRTY_KEY);

    /* ------------------------------------------------------------------ *
     *  HTTP + Supabase auth helpers
     * ------------------------------------------------------------------ */

    function jfetch(method, url, body, headers, keepalive) {
        var h = {};
        for (var k in (headers || {})) h[k] = headers[k];
        var opt = { method: method, headers: h };
        if (body !== undefined) {
            h['Content-Type'] = 'application/json';
            opt.body = JSON.stringify(body);
        }
        if (keepalive) opt.keepalive = true;
        var timer = 0;
        if (typeof AbortController !== 'undefined') {
            var ctl = new AbortController();
            opt.signal = ctl.signal;
            if (!keepalive) timer = W.setTimeout(function () { try { ctl.abort(); } catch (e) { /* ignore */ } }, 20000);
        }
        function clear() { if (timer) { W.clearTimeout(timer); timer = 0; } }
        return W.fetch(url, opt).then(function (r) {
            return r.text().then(function (t) {
                clear();
                var d = null;
                try { d = t ? JSON.parse(t) : null; } catch (e) { /* ignore */ }
                return { ok: r.ok, status: r.status, data: d };
            });
        }, function (err) {
            clear();
            throw { code: 'network', status: 0, msg: String(err && err.message || err) };
        });
    }
    function baseHeaders(token) {
        var h = { apikey: ANON_KEY };
        if (token) h['Authorization'] = 'Bearer ' + token;
        return h;
    }
    function authCall(method, path, body, token) {
        return jfetch(method, SUPA + '/auth/v1' + path, body, baseHeaders(token));
    }
    function errInfo(res) {
        var d = (res && res.data) || {};
        var code = d.error_code || d.code || '';
        var msg = d.msg || d.error_description || d.message || d.error || ('HTTP ' + (res ? res.status : '?'));
        return { code: String(code), msg: String(msg), status: res ? res.status : 0 };
    }
    function isInvalidRefresh(err) {
        var st = err && err.status;
        var code = String((err && err.code) || '').toLowerCase();
        return st === 400 || st === 401 || st === 403 || code === 'invalid_session' ||
            code === 'refresh_token_not_found' || code === 'refresh_token_already_used' || code === 'invalid_grant';
    }

    var sess = null;
    var refreshPromise = null;
    var sessionPromise = null;

    function readSession() {
        var raw = lsGet(AUTH_KEY);
        if (!raw) return null;
        try {
            var s = JSON.parse(raw);
            if (!s || !s.access_token || !s.user || !s.user.id) return null;
            return s;
        } catch (e) { return null; }
    }
    function writeSession(s) {
        if (s) lsSet(AUTH_KEY, JSON.stringify(s));
        else lsDel(AUTH_KEY);
    }
    function curSession() { return sess || readSession(); }
    function saveSession(s) {
        sess = s || null;
        writeSession(s);
    }
    function makeSession(d) {
        if (!d || !d.access_token || !d.user || !d.user.id) return null;
        return {
            access_token: d.access_token,
            refresh_token: d.refresh_token || '',
            expires_at: d.expires_at || (Math.floor(Date.now() / 1000) + (+d.expires_in || 3600)),
            user: {
                id: d.user.id,
                email: d.user.email || null,
                is_anonymous: !!d.user.is_anonymous && !d.user.email
            }
        };
    }
    function isSaved() {
        var s = curSession();
        return !!(s && s.user && !s.user.is_anonymous && s.user.email);
    }
    function anonSignup() {
        return authCall('POST', '/signup', {}).then(function (res) {
            if (!res.ok) throw errInfo(res);
            var s = makeSession(res.data);
            if (!s) throw { code: 'no_session', msg: 'No session in signup response' };
            s.user.is_anonymous = true;
            s.user.email = s.user.email || null;
            return s;
        });
    }
    function refreshOnce(s) {
        if (!refreshPromise) {
            var p = authCall('POST', '/token?grant_type=refresh_token', { refresh_token: s.refresh_token }).then(function (res) {
                if (!res.ok) {
                    var e = errInfo(res);
                    if (isInvalidRefresh(e)) { saveSession(null); return null; }
                    throw e;
                }
                var ns = makeSession(res.data);
                if (!ns) { var e2 = { code: 'invalid_session', status: 401 }; saveSession(null); throw e2; }
                // keep the old user flags if the refresh response is terse
                if (!ns.user.email && s.user && s.user.email) { ns.user.email = s.user.email; ns.user.is_anonymous = false; }
                saveSession(ns);
                return ns;
            });
            refreshPromise = p;
            p.then(function () { if (refreshPromise === p) refreshPromise = null; },
                   function () { if (refreshPromise === p) refreshPromise = null; });
        }
        return refreshPromise;
    }
    function validSession(force) {
        return Promise.resolve().then(function () {
            var s = curSession();
            if (!s) return null;
            sess = s;
            var now = Math.floor(Date.now() / 1000);
            if (!force && (+s.expires_at || 0) - 60 > now) return s;
            if (!s.refresh_token) { saveSession(null); return null; }
            return refreshOnce(s).then(function (ns) { return ns || null; });
        });
    }
    function getSession() {
        if (sessionPromise) return sessionPromise;
        var p = validSession(false).then(function (s) {
            if (s) return s;
            return anonSignup().then(function (ns) { saveSession(ns); return ns; });
        });
        sessionPromise = p;
        p.then(function () { if (sessionPromise === p) sessionPromise = null; },
               function () { if (sessionPromise === p) sessionPromise = null; });
        return p;
    }

    // REST call authorized as the current player; refreshes the token once on 401.
    function rest(method, path, body, extraHeaders, keepalive) {
        function send(s) {
            var h = baseHeaders(s.access_token);
            for (var k in (extraHeaders || {})) h[k] = extraHeaders[k];
            return jfetch(method, SUPA + '/rest/v1' + path, body, h, keepalive);
        }
        return validSession(false).then(function (s) {
            if (!s) throw { code: 'no_session' };
            return send(s).then(function (res) {
                if (res.status !== 401) return res;
                return validSession(true).then(function (s2) {
                    if (!s2) throw { code: 'no_session' };
                    return send(s2);
                });
            });
        });
    }
    function fetchRow() {
        var s = curSession();
        if (!s) return Promise.reject({ code: 'no_session' });
        return rest('GET', '/players?id=eq.' + encodeURIComponent(s.user.id) + '&select=state').then(function (res) {
            if (!res.ok) throw errInfo(res);
            var rows = Array.isArray(res.data) ? res.data : [];
            return rows[0] || null;
        });
    }
    function pushState(state, keepalive) {
        var s = curSession();
        if (!s || !s.user || !s.user.id) return Promise.resolve(false);
        var body = { id: s.user.id, state: state, updated_at: new Date().toISOString() };
        if (s.user.email && !s.user.is_anonymous) body.email = s.user.email;
        return rest('POST', '/players?on_conflict=id', body,
            { 'Prefer': 'resolution=merge-duplicates,return=minimal' }, keepalive)
            .then(function (res) { return !!res.ok; },
                  function () { return false; });
    }

    /* ------------------------------------------------------------------ *
     *  Sync: localStorage -> Supabase
     * ------------------------------------------------------------------ */

    var bootDone = false, bootRunning = false, retryTimer = 0, loggingOut = false;
    var syncTimer = 0, syncing = false, syncQueued = false;
    var remoteLock = false, metaBusy = false, metaNextAt = 0;

    C.onSave(function (s) {
        if (loggingOut) return;
        lsSet(DIRTY_KEY, String((s && s.savedAt) || Date.now()));
        guestHintTick();
        if (bootDone) scheduleSync(1100);
    });
    C.onReset(function () {
        lsDel(DIRTY_KEY);
    });

    function clearDirtyIf(stamp) {
        if (lsGet(DIRTY_KEY) === String(stamp)) lsDel(DIRTY_KEY);
    }
    function scheduleSync(ms) {
        if (syncTimer || loggingOut || remoteLock) return;
        syncTimer = W.setTimeout(function () { syncTimer = 0; syncNow(false); }, ms || 1200);
    }
    function syncNow(keepalive) {
        if (loggingOut || remoteLock) return;
        if (!bootDone && !keepalive) return;
        if (!curSession()) return;
        if (syncing) { syncQueued = true; return; }
        var raw = lsGet(C.KEY);
        if (!raw) return;
        var st = null;
        try { st = JSON.parse(raw); } catch (e) { return; }
        var stamp = String(st.savedAt || '');
        syncing = true;
        pushState(st, keepalive).then(function (ok) {
            syncing = false;
            if (ok) {
                clearDirtyIf(stamp);
                if (lsGet(DIRTY_KEY)) scheduleSync(500);
            } else if (!keepalive) {
                scheduleSync(7000);
            }
            if (syncQueued) { syncQueued = false; scheduleSync(300); }
        });
    }


    /* ------------------------------------------------------------------ *
     *  Admin edits: pull the row when admin_patch_player bumps admin_rev
     * ------------------------------------------------------------------ */

    function readRevMark() {
        var raw = lsGet(ADMIN_REV_KEY);
        if (!raw) return null;
        try {
            var m = JSON.parse(raw);
            if (!m || typeof m !== 'object' || !m.uid) return null;
            return { uid: String(m.uid), rev: (+m.rev) || 0 };
        } catch (e) { return null; }
    }
    function writeRevMark(uid, rev) {
        if (!uid) return;
        lsSet(ADMIN_REV_KEY, JSON.stringify({ uid: String(uid), rev: (+rev) || 0 }));
    }
    function fetchMeta() {
        return rpc('player_meta', {});
    }
    function applyRemoteState(uid, rev) {
        remoteLock = true;
        if (syncTimer) { W.clearTimeout(syncTimer); syncTimer = 0; }
        return fetchRow().then(function (row) {
            var remote = row && row.state && typeof row.state === 'object' ? row.state : null;
            if (!remote) { remoteLock = false; return; }
            C.setState(remote);
            lsDel(DIRTY_KEY);
            if (uid) writeRevMark(uid, rev);
            if (isAdminOpen()) { remoteLock = false; return; }
            try { W.location.reload(); } catch (e) { /* ignore */ }
        }, function (e) {
            remoteLock = false;
            throw e;
        });
    }
    function adminRevAtBoot() {
        var s = curSession();
        if (!s || !s.user || !s.user.id) return Promise.resolve(false);
        var uid = s.user.id;
        return fetchMeta().then(function (data) {
            var rev = (data && +data.admin_rev) || 0;
            var mark = readRevMark();
            if (mark && mark.uid === uid && rev > (+mark.rev || 0)) {
                return applyRemoteState(uid, rev).then(function () { return true; }, function () { return false; });
            }
            writeRevMark(uid, rev);
            return false;
        }, function () { return false; });
    }
    function adminRevTick() {
        if (!bootDone || loggingOut || remoteLock || metaBusy) return;
        if (doc && doc.visibilityState === 'hidden') return;
        var s = curSession();
        if (!s || !s.user || !s.user.id) return;
        if (Date.now() < metaNextAt) return;
        metaBusy = true;
        var uid = s.user.id;
        fetchMeta().then(function (data) {
            metaBusy = false;
            metaNextAt = 0;
            var cur = curSession();
            if (!cur || !cur.user || cur.user.id !== uid) return;
            var rev = (data && +data.admin_rev) || 0;
            var mark = readRevMark();
            if (!mark || mark.uid !== uid) { writeRevMark(uid, rev); return; }
            if (rev > (+mark.rev || 0)) {
                applyRemoteState(uid, rev).then(function () { }, function () { /* retry next tick */ });
            } else if (rev < (+mark.rev || 0)) {
                writeRevMark(uid, rev);
            }
        }, function () {
            metaBusy = false;
            metaNextAt = Date.now() + 9000;
        });
    }

    // Cloud <-> local reconciliation, once per page load.
    function reconcile() {
        return fetchRow().then(function (row) {
            var remote = row && row.state && typeof row.state === 'object' ? row.state : null;
            var boot = null;
            try { boot = bootRaw ? JSON.parse(bootRaw) : null; } catch (e) { boot = null; }
            var bootSaved = (boot && +boot.savedAt) || 0;
            var remoteSaved = (remote && +remote.savedAt) || 0;

            function pushLocal() {
                var st = C.load();
                return pushState(st, false).then(function (ok) {
                    if (ok) { clearDirtyIf(String(st.savedAt || '')); return; }
                    // Rejected because an admin edited this player (admin_rev bumped):
                    // pull the edited cloud row instead of keeping unsynced local state.
                    var su = curSession();
                    if (!su || !su.user || !su.user.id) return;
                    return fetchMeta().then(function (meta) {
                        var rev = (meta && +meta.admin_rev) || 0;
                        if (rev > (+(st.adminRev) || 0)) {
                            return applyRemoteState(su.user.id, rev).then(function () { return 'reloaded'; }, function () { });
                        }
                    }, function () { });
                });
            }

            // No local state at all (fresh visit or "reset progress"): seed the cloud from local default.
            if (!bootRaw) return pushLocal();
            // Local changes from the last session were never uploaded: local wins.
            if (bootDirty) return pushLocal();
            // Nothing in the cloud for this player yet: upload local.
            if (!remote) return pushLocal();
            // Cloud is newer (played on another device / after login): apply it.
            if (remoteSaved > bootSaved) {
                C.setState(remote);
                lsDel(DIRTY_KEY);
                try { W.location.reload(); } catch (e) { /* ignore */ }
                return;
            }
            if (remoteSaved < bootSaved) return pushLocal();
            // Same stamp: already in sync.
        });
    }

    function afterBoot() {
        updateAuthBtn();
        if (isAuthOpen() && !authUi.busy && authUi.view !== 'done' && authUi.renderedSaved !== isSaved()) {
            renderAuthModal();
        }
        if (lsGet(DIRTY_KEY)) scheduleSync(250);
        if (isSaved()) verifyAdmin();
        abuseTick();
        adminRevTick();
    }
    function scheduleBootRetry() {
        if (retryTimer) return;
        retryTimer = W.setTimeout(function () {
            retryTimer = 0;
            bootDone = false;
            boot();
        }, 12000);
    }
    function boot() {
        if (!ls || !W.fetch) { bootDone = true; afterBoot(); return; }
        if (bootRunning || bootDone) return;
        bootRunning = true;
        getSession().then(function () {
            return adminRevAtBoot();
        }).then(function (forced) {
            if (forced) return null;
            return reconcile();
        }).then(function () {
            bootRunning = false;
            bootDone = true;
            afterBoot();
        }, function () {
            // offline / server unreachable: stay local, retry in background
            bootRunning = false;
            bootDone = false;
            updateAuthBtn();
            scheduleBootRetry();
        });
    }

    /* ------------------------------------------------------------------ *
     *  Account actions
     * ------------------------------------------------------------------ */

    function doRegister(email, pw) {
        return getSession().then(function (s) {
            if (!s) throw { code: 'no_session' };
            return authCall('PUT', '/user', { email: email, password: pw }, s.access_token);
        }).then(function (res) {
            if (!res.ok) throw errInfo(res);
            var u = res.data || {};
            sess.user.id = u.id || sess.user.id;
            sess.user.email = u.email || email;
            sess.user.is_anonymous = false;
            saveSession(sess);
            var st = C.load();
            return pushState(st, false).then(function (ok) {
                if (ok) clearDirtyIf(String(st.savedAt || ''));
            });
        });
    }
    function doLogin(email, pw) {
        var prev = curSession();
        return authCall('POST', '/token?grant_type=password', { email: email, password: pw }).then(function (res) {
            if (!res.ok) throw errInfo(res);
            var ns = makeSession(res.data);
            if (!ns) throw { code: 'bad_session', status: 500 };
            saveSession(ns);
            return fetchRow().then(function (row) {
                var remote = row && row.state && typeof row.state === 'object' ? row.state : null;
                if (remote) {
                    C.setState(remote);
                    lsDel(DIRTY_KEY);
                    try { W.location.reload(); } catch (e) { /* ignore */ }
                    return;
                }
                // Account exists but has no state yet: start it clean (3 000) and upload.
                C.setState({});
                var st = C.load();
                return pushState(st, false).then(function (ok) {
                    if (ok) clearDirtyIf(String(st.savedAt || ''));
                    try { W.location.reload(); } catch (e) { /* ignore */ }
                });
            });
        }).catch(function (err) {
            // Login succeeded on the server but the account state could not be loaded:
            // keep the guest session so the page stays usable, the user can retry.
            if (prev && curSession() && curSession().user && prev.user && curSession().user.id !== prev.user.id) {
                saveSession(prev);
            }
            throw err;
        });
    }
    function doLogout() {
        var s = curSession();
        loggingOut = true;
        saveSession(null);
        lsDel(C.KEY);
        lsDel(DIRTY_KEY);
        var reloaded = false;
        function done() {
            if (reloaded) return;
            reloaded = true;
            try { W.location.reload(); } catch (e) { /* ignore */ }
        }
        if (s && s.access_token) {
            authCall('POST', '/logout', {}, s.access_token).then(done, done);
            W.setTimeout(done, 900);
        } else {
            done();
        }
    }
    function ensureForAuth() {
        return getSession();
    }

    /* ------------------------------------------------------------------ *
     *  Admin panel + promo codes
     *  The admin button is shown only for the admin e-mail; every right is
     *  enforced on the server (SECURITY DEFINER RPCs check is_admin()).
     * ------------------------------------------------------------------ */

    var ADMIN_EMAIL = 'dastatromashka@gmail.com';
    var promoUi = { busy: false };
    var adminUi = {
        tab: 'promo',
        msg: '', msgKind: '',
        players: null, promos: null,
        abuse: { current: undefined, json: '', loading: false, busy: false, reload: false, gen: 0 },
        playerQuery: '', editPlayer: null,
        busy: false, opening: false,
        verified: false, verifiedFor: ''
    };
    var ERR_RU = {
        forbidden: 'Нет доступа: это действие только для администратора.',
        account_required: 'Промокоды доступны только для зарегистрированных аккаунтов.',
        auth_required: 'Войдите в аккаунт.',
        no_session: 'Войдите в аккаунт.',
        promo_not_found: 'Промокод не найден. Проверьте код.',
        promo_inactive: 'Промокод отключён.',
        promo_expired: 'Срок действия промокода истёк.',
        promo_exhausted: 'Промокод уже закончился.',
        promo_used: 'Вы уже активировали этот промокод.',
        promo_bad_code: 'Код должен быть от 3 до 32 символов: буквы, цифры, _ и -.',
        promo_empty: 'Укажите сапфиры или удачу.',
        promo_bad_amount: 'Некорректное количество сапфиров.',
        promo_bad_luck: 'Удача должна быть от 0 до 1000.',
        promo_bad_uses: 'Лимит активаций — от 1 до 1 000 000.',
        promo_bad_expires: 'Срок действия должен быть в будущем.',
        promo_exists: 'Такой промокод уже существует.',
        abuse_bad_text: 'Введите текст от 1 до 300 символов.',
        abuse_bad_options: 'Ответы для опроса: от 2 до 6 вариантов через запятую, каждый до 60 символов, без повторов.',
        abuse_bad_kind: 'Неизвестный тип рассылки.',
        abuse_not_found: 'Опрос уже удалён.',
        abuse_not_poll: 'Это не опрос.',
        abuse_not_active: 'Опрос уже завершён.',
        abuse_already_voted: 'Вы уже проголосовали.',
        abuse_bad_option: 'Такого варианта ответа нет.',
        abuse_bad_amount: 'Введите число сапфиров от 1 до 9 000 000 000 000 000.',
        player_not_found: 'Игрок не найден — возможно, аккаунт уже удалён.',
        cannot_delete_self: 'Нельзя удалить собственный аккаунт.'
    };

    function isAdminEmail() {
        var s = curSession();
        return !!(s && s.user && !s.user.is_anonymous && s.user.email &&
            String(s.user.email).toLowerCase() === ADMIN_EMAIL);
    }
    // The button in the account window is shown for the admin e-mail right away;
    // for any other server-confirmed admin (admin_users) it appears after is_admin().
    function showAdminBtn() {
        if (!isSaved()) return false;
        if (isAdminEmail()) return true;
        var s = curSession();
        var em = s && s.user && s.user.email ? String(s.user.email).toLowerCase() : '';
        return !!(adminUi.verified && em && adminUi.verifiedFor === em);
    }
    function verifyAdmin() {
        if (!isSaved()) return;
        var s = curSession();
        var em = s && s.user && s.user.email ? String(s.user.email).toLowerCase() : '';
        if (!em || adminUi.verifiedFor === em || adminUi.verifiedFor === ('*' + em)) return;
        rpc('is_admin', {}).then(function (ok) {
            adminUi.verified = ok === true;
            adminUi.verifiedFor = ok === true ? em : ('*' + em);
            if (!ok) return;
            if (isAuthOpen() && isSaved() && authUi.view !== 'done' && !authUi.busy) {
                var body = doc ? doc.querySelector('.cl-auth-profile') : null;
                if (body && !body.querySelector('[data-admin-open]')) renderAuthModal();
            }
        }, function () {
            adminUi.verifiedFor = '';
        });
    }
    function escH(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;';
        });
    }
    function fmtInt(n) {
        n = Math.floor(+n || 0);
        if (Math.abs(n) >= 100000000) {
            return (n < 0 ? '-' : '') + String(Math.floor(Math.abs(n) / 1000000)).replace(/\B(?=(\d{3})+$)/g, ' ') + 'млн';
        }
        return String(n).replace(/\B(?=(\d{3})+$)/g, ' ');
    }
    function fmtLuck(v) {
        var x = Math.round((+v || 0) * 10) / 10;
        return (x > 0 ? '+' : '') + x;
    }
    function fmtAgo(iso) {
        var t = iso ? Date.parse(iso) : 0;
        if (!t || !isFinite(t)) return 'давно';
        var sec = Math.max(0, Math.floor((Date.now() - t) / 1000));
        if (sec < 20) return 'только что';
        if (sec < 60) return sec + ' с назад';
        var m = Math.floor(sec / 60);
        if (m < 60) return m + ' мин назад';
        var h = Math.floor(m / 60);
        if (h < 24) return h + ' ч назад';
        return Math.floor(h / 24) + ' дн назад';
    }
    function fmtDate(iso) {
        var t = iso ? Date.parse(iso) : 0;
        if (!t || !isFinite(t)) return '';
        var d = new Date(t);
        function p2(x) { return (x < 10 ? '0' : '') + x; }
        return p2(d.getDate()) + '.' + p2(d.getMonth() + 1) + '.' + d.getFullYear() + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
    }
    function rpc(fn, args) {
        return rest('POST', '/rpc/' + fn, args || {}).then(function (res) {
            if (res.ok) return res.data;
            var e = errInfo(res);
            if (res.data && (res.data.message || res.data.msg)) e.msg = res.data.message || res.data.msg;
            throw e;
        });
    }
    function rpcErrText(err) {
        var raw = String((err && err.msg) || '');
        var first = raw.split('\n')[0].trim().toLowerCase();
        if (ERR_RU[first]) return ERR_RU[first];
        var code = String((err && err.code) || '').toLowerCase();
        if (code === 'no_session' || code === 'auth_required') return ERR_RU.auth_required;
        if (code === 'network' || (err && err.status === 0)) return 'Нет соединения с сервером. Проверьте интернет.';
        if (code === '42501') return ERR_RU.forbidden;
        return 'Не получилось: ' + (raw ? raw.split('\n')[0] : 'попробуйте ещё раз');
    }
    function toast(text, kind) {
        if (!doc || !doc.body) return;
        var wrap = byId('clToasts');
        if (!wrap) {
            wrap = doc.createElement('div');
            wrap.id = 'clToasts';
            wrap.className = 'cl-toasts';
            doc.body.appendChild(wrap);
        }
        var el = doc.createElement('div');
        el.className = 'cl-toast ' + (kind || 'info');
        el.textContent = text;
        el.addEventListener('click', function () { if (el.parentNode) el.parentNode.removeChild(el); });
        wrap.appendChild(el);
        W.setTimeout(function () {
            el.classList.add('out');
            W.setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 450);
        }, 6000);
    }


    /* ------------------------------------------------------------------ *
     *  Admin abuse: global confetti, messages and polls (player side)
     * ------------------------------------------------------------------ */

    var ABUSE_POLL_MS = 2500;
    var abuseUi = {
        busy: false, failCount: 0, nextAt: 0,
        confettiSeen: (+lsGet(ABUSE_CONF_KEY)) || 0,
        msgId: 0, msgSeen: {}, msgTimer: 0, grantSyncId: 0,
        poll: null, pollVoting: false, pollHideTimer: 0
    };

    function capFirst(v) {
        var s = String(v == null ? '' : v);
        return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
    }

    function injectAbuseOverlay() {
        if (!doc || byId('clAbuseRoot')) return;
        var wrap = doc.createElement('div');
        wrap.id = 'clAbuseRoot';
        wrap.innerHTML =
            '<div class="cl-abuse-msg" id="clAbuseMsg" hidden role="status" aria-live="polite">' +
                '<div class="cl-abuse-msg-card">' +
                    '<button type="button" class="cl-abuse-x" data-abuse-msg-close aria-label="Скрыть">×</button>' +
                    '<div class="cl-abuse-msg-text" id="clAbuseMsgText"></div>' +
                '</div>' +
            '</div>' +
            '<div class="cl-abuse-poll" id="clAbusePoll" hidden>' +
                '<div class="cl-abuse-poll-card" role="dialog" aria-modal="false" aria-labelledby="clAbusePollText">' +
                    '<div class="cl-abuse-poll-badge" id="clAbusePollBadge">Опрос</div>' +
                    '<div class="cl-abuse-poll-text" id="clAbusePollText"></div>' +
                    '<div class="cl-abuse-poll-opts" id="clAbusePollOpts"></div>' +
                    '<div class="cl-abuse-poll-foot" id="clAbusePollFoot"></div>' +
                '</div>' +
            '</div>';
        doc.body.appendChild(wrap);
        wrap.addEventListener('click', function (e) {
            var t = e.target;
            if (!t || !t.closest) return;
            if (t.closest('[data-abuse-msg-close]')) { hideAbuseMessage(); return; }
            var vb = t.closest('[data-abuse-vote]');
            if (vb) {
                var idx = parseInt(vb.getAttribute('data-abuse-vote'), 10);
                if (idx >= 0) voteAbuse(idx);
            }
        });
    }

    function showAbuseMessage(ev) {
        if (!doc || !ev) return;
        if (abuseUi.msgSeen[ev.id]) return;
        abuseUi.msgSeen[ev.id] = 1;
        var box = byId('clAbuseMsg'), txt = byId('clAbuseMsgText');
        if (!box || !txt) return;
        abuseUi.msgId = ev.id;
        txt.textContent = capFirst(ev.text);
        box.hidden = false;
        if (abuseUi.msgTimer) W.clearTimeout(abuseUi.msgTimer);
        abuseUi.msgTimer = W.setTimeout(function () {
            abuseUi.msgTimer = 0;
            if (abuseUi.msgId === ev.id) hideAbuseMessage();
        }, 9000);
    }
    function hideAbuseMessage() {
        if (abuseUi.msgTimer) { W.clearTimeout(abuseUi.msgTimer); abuseUi.msgTimer = 0; }
        abuseUi.msgId = 0;
        var box = byId('clAbuseMsg');
        if (box) box.hidden = true;
    }

    function hideAbusePoll() {
        if (abuseUi.pollHideTimer) { W.clearTimeout(abuseUi.pollHideTimer); abuseUi.pollHideTimer = 0; }
        abuseUi.poll = null;
        abuseUi.pollVoting = false;
        var box = byId('clAbusePoll');
        if (box) box.hidden = true;
    }

    function abuseEventText(ev) {
        if (ev && ev.kind === 'grant') {
            return 'Раздача сапфиров: +' + fmtInt(ev.amount) + ' каждому!';
        }
        return (ev && ev.text) || '';
    }

    function onAbuseEvent(ev) {
        if (!ev || typeof ev !== 'object') {
            hideAbuseMessage();
            if (abuseUi.poll) hideAbusePoll();
            return;
        }
        if (ev.kind === 'message' || ev.kind === 'grant') {
            if (!ev.active) return;
            hideAbusePoll();
            showAbuseMessage({ id: ev.id, kind: ev.kind, text: abuseEventText(ev), amount: ev.amount });
            if (ev.kind === 'grant' && abuseUi.grantSyncId !== ev.id) {
                abuseUi.grantSyncId = ev.id;
                // Balance was credited server-side: pull the fresh row right away.
                adminRevTick();
            }
            return;
        }
        if (ev.kind !== 'poll') return;
        hideAbuseMessage();
        var cur = abuseUi.poll;
        if (ev.active) {
            if (cur && cur.id === ev.id) {
                if (cur.endedShown) return;
                var same = cur.my_vote === ev.my_vote &&
                    JSON.stringify(cur.counts) === JSON.stringify(ev.counts) &&
                    cur.total === ev.total && cur.active === ev.active;
                if (same || abuseUi.pollVoting) return;
                abuseUi.poll = ev;
                renderAbusePoll();
                return;
            }
            if (abuseUi.pollHideTimer) { W.clearTimeout(abuseUi.pollHideTimer); abuseUi.pollHideTimer = 0; }
            abuseUi.poll = ev;
            renderAbusePoll();
            return;
        }
        // Poll just ended: show final results only to players who saw the poll.
        if (cur && cur.id === ev.id) {
            if (cur.endedShown) return;
            ev.endedShown = true;
            abuseUi.poll = ev;
            renderAbusePoll();
            if (abuseUi.pollHideTimer) W.clearTimeout(abuseUi.pollHideTimer);
            abuseUi.pollHideTimer = W.setTimeout(function () {
                abuseUi.pollHideTimer = 0;
                if (abuseUi.poll && abuseUi.poll.id === ev.id && !abuseUi.poll.active) hideAbusePoll();
            }, 7000);
        }
    }

    function renderAbusePoll() {
        var p = abuseUi.poll;
        var box = byId('clAbusePoll'), optsEl = byId('clAbusePollOpts'), textEl = byId('clAbusePollText'),
            footEl = byId('clAbusePollFoot'), badge = byId('clAbusePollBadge');
        if (!box) return;
        if (!p) { box.hidden = true; return; }
        box.hidden = false;
        var active = !!p.active;
        var voted = p.my_vote != null;
        var showRes = !active || voted;
        var options = Array.isArray(p.options) ? p.options : [];
        var counts = Array.isArray(p.counts) ? p.counts : [];
        var total = 0;
        for (var k = 0; k < counts.length; k++) total += (+counts[k]) || 0;
        if (p.total != null) total = +p.total || total;
        if (textEl) textEl.textContent = capFirst(p.text);
        if (badge) {
            badge.textContent = active ? 'Опрос' : 'Опрос завершён';
            badge.className = 'cl-abuse-poll-badge' + (active ? '' : ' ended');
        }
        var html = '';
        for (var i = 0; i < options.length; i++) {
            var c = (+counts[i]) || 0;
            var pct = total > 0 ? Math.round(c * 100 / total) : 0;
            var mine = voted && +p.my_vote === i;
            var canVote = active && !voted && !abuseUi.pollVoting;
            var cls = 'cl-abuse-opt' + (mine ? ' mine' : '') + (showRes ? ' has-res' : '') + (canVote ? ' can-vote' : '');
            html += '<button type="button" class="' + cls + '"' +
                (canVote ? ' data-abuse-vote="' + i + '"' : ' disabled') + '>' +
                '<span class="cl-abuse-opt-bar" style="width:' + (showRes ? pct : 0) + '%"></span>' +
                '<span class="cl-abuse-opt-label">' + escH(options[i]) + '</span>' +
                (showRes ? '<span class="cl-abuse-opt-count">' + c + '</span>' : '') +
            '</button>';
        }
        if (optsEl) optsEl.innerHTML = html;
        var foot = '';
        if (!active) foot = 'Голосов: ' + total;
        else if (voted) foot = 'Ваш ответ: ' + String(options[+p.my_vote] != null ? options[+p.my_vote] : '') + ' · Голосов: ' + total;
        else foot = abuseUi.pollVoting ? 'Отправляем…' : 'Выберите один вариант';
        if (footEl) footEl.textContent = foot;
    }

    function voteAbuse(idx) {
        var p = abuseUi.poll;
        if (!p || !p.active || p.my_vote != null || abuseUi.pollVoting) return;
        var options = Array.isArray(p.options) ? p.options : [];
        if (idx < 0 || idx >= options.length) return;
        abuseUi.pollVoting = true;
        renderAbusePoll();
        rpc('abuse_vote', { p_id: p.id, p_option: idx }).then(function (data) {
            abuseUi.pollVoting = false;
            if (data && typeof data === 'object' && data.id && abuseUi.poll && abuseUi.poll.id === data.id) {
                abuseUi.poll = data;
            }
            renderAbusePoll();
        }, function (err) {
            abuseUi.pollVoting = false;
            var raw = String((err && err.msg) || '').toLowerCase();
            if (raw.indexOf('abuse_already_voted') >= 0) toast('Вы уже проголосовали.', 'info');
            else if (raw.indexOf('abuse_not_active') >= 0 || raw.indexOf('abuse_not_found') >= 0) toast('Опрос уже завершён.', 'info');
            else toast(rpcErrText(err), 'bad');
            renderAbusePoll();
            abuseTick();
        });
    }

    function handleAbuse(data) {
        if (!data || typeof data !== 'object') return;
        var seen = abuseUi.confettiSeen || 0;
        var pending = [];
        var i, eid, kind;
        if (Array.isArray(data.effects)) {
            for (i = 0; i < data.effects.length; i++) {
                var e = data.effects[i];
                if (!e || typeof e !== 'object') continue;
                eid = (+e.id) || 0;
                kind = String(e.kind || 'confetti');
                if (eid > seen) pending.push({ id: eid, kind: kind });
            }
        } else if (Array.isArray(data.confetti)) {
            for (i = 0; i < data.confetti.length; i++) {
                eid = (+data.confetti[i]) || 0;
                if (eid > seen) pending.push({ id: eid, kind: 'confetti' });
            }
        }
        if (pending.length) {
            pending.sort(function (a, b) { return a.id - b.id; });
            var maxId = seen;
            for (i = 0; i < pending.length; i++) if (pending[i].id > maxId) maxId = pending[i].id;
            if (maxId > abuseUi.confettiSeen) abuseUi.confettiSeen = maxId;
            lsSet(ABUSE_CONF_KEY, String(abuseUi.confettiSeen));
            for (i = 0; i < pending.length; i++) fireEffect(pending[i].kind);
        }
        onAbuseEvent(data.event && typeof data.event === 'object' ? data.event : null);
    }

    function abuseTick() {
        if (!bootDone || loggingOut || !curSession()) return;
        if (doc && doc.visibilityState === 'hidden') return;
        if (abuseUi.busy) return;
        if (Date.now() < abuseUi.nextAt) return;
        abuseUi.busy = true;
        var after = Math.max((+lsGet(ABUSE_CONF_KEY)) || 0, abuseUi.confettiSeen || 0);
        rpc('abuse_poll', { p_confetti_after: after }).then(function (data) {
            abuseUi.busy = false;
            abuseUi.failCount = 0;
            abuseUi.nextAt = 0;
            handleAbuse(data);
        }, function () {
            abuseUi.busy = false;
            abuseUi.failCount = Math.min(5, abuseUi.failCount + 1);
            abuseUi.nextAt = Date.now() + Math.min(30000, ABUSE_POLL_MS * Math.pow(2, abuseUi.failCount));
        });
    }

    function fireConfetti() {
        if (!doc || !doc.body) return;
        try {
            var vw = W.innerWidth || (doc.documentElement && doc.documentElement.clientWidth) || 360;
            var vh = W.innerHeight || (doc.documentElement && doc.documentElement.clientHeight) || 640;
            var cv = doc.createElement('canvas');
            cv.className = 'cl-confetti-canvas';
            var dpr = Math.min(2, W.devicePixelRatio || 1);
            cv.width = Math.floor(vw * dpr);
            cv.height = Math.floor(vh * dpr);
            cv.style.width = vw + 'px';
            cv.style.height = vh + 'px';
            doc.body.appendChild(cv);
            var ctx = cv.getContext('2d');
            if (!ctx) { if (cv.parentNode) cv.parentNode.removeChild(cv); return; }
            ctx.scale(dpr, dpr);
            var colors = ['#9dff3c', '#5fcf00', '#ffd23c', '#ff7a45', '#4fa8ff', '#c86bff', '#ff5a8a', '#ffffff'];
            var count = vw < 500 ? 130 : 200;
            var parts = [];
            for (var i = 0; i < count; i++) {
                var ang = Math.random() * Math.PI * 2;
                var spd = 240 + Math.random() * 560;
                parts.push({
                    x: vw / 2, y: vh / 2,
                    vx: Math.cos(ang) * spd,
                    vy: Math.sin(ang) * spd - 140,
                    w: 5 + Math.random() * 6,
                    h: 8 + Math.random() * 8,
                    rot: Math.random() * Math.PI * 2,
                    vr: (Math.random() - 0.5) * 14,
                    color: colors[(Math.random() * colors.length) | 0],
                    round: Math.random() < 0.25,
                    drag: 0.985 + Math.random() * 0.012
                });
            }
            var started = 0, last = 0, dur = 3600;
            function frame(ts) {
                if (!started) { started = ts; last = ts; }
                var dt = Math.min(0.05, Math.max(0, (ts - last) / 1000));
                last = ts;
                var t = ts - started;
                ctx.clearRect(0, 0, vw, vh);
                for (var i = 0; i < parts.length; i++) {
                    var p = parts[i];
                    p.vy += 640 * dt;
                    p.vx *= Math.pow(p.drag, dt * 60);
                    p.vy *= Math.pow(0.992, dt * 60);
                    p.x += p.vx * dt;
                    p.y += p.vy * dt;
                    p.rot += p.vr * dt;
                    var alpha = t > dur - 700 ? Math.max(0, (dur - t) / 700) : 1;
                    if (p.y > vh + 40) alpha = 0;
                    if (alpha <= 0) continue;
                    ctx.save();
                    ctx.globalAlpha = alpha;
                    ctx.translate(p.x, p.y);
                    ctx.rotate(p.rot);
                    ctx.fillStyle = p.color;
                    if (p.round) {
                        ctx.beginPath();
                        ctx.arc(0, 0, p.w * 0.62, 0, Math.PI * 2);
                        ctx.fill();
                    } else {
                        var sc = Math.abs(Math.cos(p.rot * 1.3));
                        ctx.fillRect(-p.w / 2, -p.h / 2 * sc, p.w, p.h * sc + 0.6);
                    }
                    ctx.restore();
                }
                if (t < dur) {
                    W.requestAnimationFrame(frame);
                } else if (cv.parentNode) {
                    cv.parentNode.removeChild(cv);
                }
            }
            if (W.requestAnimationFrame) W.requestAnimationFrame(frame);
            else W.setTimeout(function () { frame(16); }, 16);
        } catch (e) { /* ignore */ }
    }

    var effectTimers = { prank: 0, screamer: 0 };
    var screamerAudio = null;

    function getScreamerAudio() {
        if (screamerAudio) {
            try { if (screamerAudio.state !== 'closed') return screamerAudio; } catch (e) { /* ignore */ }
        }
        var AC = W.AudioContext || W.webkitAudioContext;
        if (!AC) return null;
        try { screamerAudio = new AC(); } catch (e) { screamerAudio = null; }
        return screamerAudio;
    }

    // Scary, but not loud: dissonant rising/falling voices + a band-passed noise burst, 2 seconds.
    function playScreamerSound() {
        try {
            var ac = getScreamerAudio();
            if (!ac) return;
            if (ac.state === 'suspended' && ac.resume) { try { ac.resume(); } catch (e) { /* ignore */ } }
            var t0 = (+ac.currentTime) || 0;
            var dur = 2.0;
            var master = ac.createGain();
            master.gain.setValueAtTime(0.0001, t0);
            master.gain.exponentialRampToValueAtTime(0.16, t0 + 0.05);
            master.gain.setValueAtTime(0.16, t0 + dur - 0.35);
            master.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
            master.connect(ac.destination);

            function voice(type, f0, f1, gainVal) {
                var osc = ac.createOscillator();
                var g = ac.createGain();
                osc.type = type;
                osc.frequency.setValueAtTime(f0, t0);
                osc.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
                if (osc.detune) osc.detune.setValueAtTime(12, t0);
                g.gain.setValueAtTime(0.0001, t0);
                g.gain.exponentialRampToValueAtTime(gainVal, t0 + 0.06);
                g.gain.setValueAtTime(gainVal, t0 + dur - 0.4);
                g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
                osc.connect(g);
                g.connect(master);
                osc.start(t0);
                osc.stop(t0 + dur + 0.05);
            }
            voice('sawtooth', 920, 1350, 0.34);
            voice('sawtooth', 1380, 860, 0.2);
            voice('square', 118, 62, 0.24);

            if (ac.createBuffer && ac.createBufferSource && ac.createBiquadFilter) {
                var sr = 22050, len = Math.floor(sr * dur);
                var buf = ac.createBuffer(1, len, sr);
                var data = buf.getChannelData(0);
                for (var i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
                var src = ac.createBufferSource();
                src.buffer = buf;
                var filt = ac.createBiquadFilter();
                filt.type = 'bandpass';
                filt.frequency.setValueAtTime(1300, t0);
                filt.frequency.linearRampToValueAtTime(1900, t0 + dur);
                filt.Q.setValueAtTime(0.7, t0);
                var ng = ac.createGain();
                ng.gain.setValueAtTime(0.0001, t0);
                ng.gain.exponentialRampToValueAtTime(0.22, t0 + 0.06);
                ng.gain.setValueAtTime(0.22, t0 + dur - 0.4);
                ng.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
                src.connect(filt);
                filt.connect(ng);
                ng.connect(master);
                src.start(t0);
                src.stop(t0 + dur + 0.05);
            }
        } catch (e) { /* ignore */ }
    }

    // Browsers only allow sound after a user gesture: warm up the shared AudioContext on the first tap/key.
    function unlockScreamerAudio() {
        try {
            var ac = getScreamerAudio();
            if (ac && ac.state === 'suspended' && ac.resume) { try { ac.resume(); } catch (e) { /* ignore */ } }
        } catch (e) { /* ignore */ }
    }
    if (doc && doc.addEventListener) {
        try {
            doc.addEventListener('pointerdown', unlockScreamerAudio, { passive: true });
            doc.addEventListener('touchstart', unlockScreamerAudio, { passive: true });
            doc.addEventListener('keydown', unlockScreamerAudio, { passive: true });
        } catch (e) { /* ignore */ }
    }

    function firePrank() {
        if (!doc || !doc.body) return;
        var old = doc.querySelector('.cl-abuse-prank');
        if (old && old.parentNode) old.parentNode.removeChild(old);
        if (effectTimers.prank) { W.clearTimeout(effectTimers.prank); effectTimers.prank = 0; }
        var el = doc.createElement('div');
        el.className = 'cl-abuse-prank';
        el.innerHTML = '<div class="cl-abuse-prank-img" role="img" aria-label="Прикол"></div>';
        doc.body.appendChild(el);
        effectTimers.prank = W.setTimeout(function () {
            effectTimers.prank = 0;
            if (el.parentNode) el.parentNode.removeChild(el);
        }, 1600);
    }

    function stopScreamer() {
        var el = doc.querySelector('.cl-abuse-screamer');
        if (el && el.parentNode) el.parentNode.removeChild(el);
        if (doc && doc.body) doc.body.classList.remove('cl-abuse-shaking');
    }

    function fireScreamer() {
        if (!doc || !doc.body) return;
        stopScreamer();
        if (effectTimers.screamer) { W.clearTimeout(effectTimers.screamer); effectTimers.screamer = 0; }
        var el = doc.createElement('div');
        el.className = 'cl-abuse-screamer';
        el.innerHTML = '<div class="cl-abuse-screamer-img" role="img" aria-label="Скример"></div>';
        doc.body.appendChild(el);
        doc.body.classList.add('cl-abuse-shaking');
        playScreamerSound();
        effectTimers.screamer = W.setTimeout(function () {
            effectTimers.screamer = 0;
            stopScreamer();
        }, 2000);
    }

    function fireEffect(kind) {
        if (kind === 'prank') firePrank();
        else if (kind === 'screamer') fireScreamer();
        else fireConfetti();
    }

    function promoMsg(text, kind) {
        var el = byId('clPromoMsg');
        if (!el) return;
        if (!text) { el.hidden = true; el.textContent = ''; return; }
        el.textContent = text;
        el.className = 'cl-promo-msg' + (kind === 'bad' ? ' bad' : (kind === 'ok' ? ' ok' : ''));
        el.hidden = false;
    }
    function promoSetBusy(b) {
        var btn = byId('clPromoBtn'), inp = byId('clPromoInput');
        if (btn) { btn.disabled = b; btn.textContent = b ? 'Активируем…' : 'Активировать'; }
        if (inp) inp.disabled = b;
    }
    function redeemPromo() {
        if (!doc || promoUi.busy) return;
        var inp = byId('clPromoInput');
        var code = String((inp && inp.value) || '').trim().toUpperCase().replace(/\s+/g, '');
        promoMsg('', '');
        if (!code) { promoMsg('Введите промокод.', 'bad'); if (inp) { try { inp.focus(); } catch (e) { /* ignore */ } } return; }
        if (!/^[A-Z0-9_-]{3,32}$/.test(code)) { promoMsg('Код: 3–32 символа, буквы, цифры, _ и -.', 'bad'); return; }
        if (!isSaved()) { promoMsg('Промокоды доступны только для зарегистрированных аккаунтов.', 'bad'); return; }
        promoUi.busy = true;
        promoSetBusy(true);
        rpc('redeem_promo', { p_code: code }).then(function (data) {
            promoUi.busy = false;
            promoSetBusy(false);
            data = data || {};
            var addS = Math.max(0, Math.floor(+data.sapphires || 0));
            var addL = Math.max(0, Math.min(1000, +data.luck || 0));
            var st = C.load();
            if (addS > 0) st.balance = Math.max(0, Math.floor((+st.balance || 0) + addS));
            if (addL > 0) st.luck = Math.max(0, Math.min(1000, Math.round(((+st.luck || 0) + addL) * 10) / 10));
            C.setState(st);
            C.save(st);
            var parts = [];
            if (addS > 0) parts.push('+' + fmtInt(addS) + ' сапфиров');
            if (addL > 0) parts.push('+' + addL + ' удачи');
            var text = 'Промокод ' + (data.code || code) + ' активирован: ' + (parts.join(', ') || 'награда получена') + '.';
            if (inp) inp.value = '';
            promoMsg(text, 'ok');
            toast(text, 'good');
            if (lsGet(DIRTY_KEY)) scheduleSync(250);
        }, function (err) {
            promoUi.busy = false;
            promoSetBusy(false);
            promoMsg(rpcErrText(err), 'bad');
        });
    }

    function parseLuckInput(v) {
        var s = String(v == null ? '' : v).trim().replace(',', '.');
        if (!s) return null;
        var n = Number(s);
        if (!isFinite(n) || n < 0 || n > 1000) return null;
        return Math.round(n * 10) / 10;
    }
    function parseAmount(v) {
        var s = String(v == null ? '' : v).trim().replace(/[\s\u00a0]/g, '').replace(',', '.');
        if (!s) return null;
        var n = Number(s);
        if (!isFinite(n)) return null;
        n = Math.floor(n);
        if (n <= 0 || n > 1000000000) return null;
        return n;
    }
    function flushLocalState() {
        if (!lsGet(DIRTY_KEY)) return Promise.resolve();
        var st = C.load();
        return pushState(st, false).then(function (ok) { if (ok) clearDirtyIf(String(st.savedAt || '')); });
    }
    // Apply a change to the admin's own cloud state, pull it back and reload so
    // the game scripts pick up the new balance / luck / credit values.
    function adminSelfPatch(patch) {
        var s = curSession();
        if (!s || !s.user || !s.user.id) { toast('Войдите в аккаунт.', 'bad'); return; }
        if (adminUi.busy) return;
        adminUi.busy = true;
        setAdminMsg('Применяем…', 'good');
        var uid = s.user.id;
        flushLocalState().then(function () {
            return fetchRow();
        }).then(function (row) {
            var st = (row && row.state && typeof row.state === 'object') ? row.state : C.load();
            var args = { p_id: uid };
            if (patch.addBalance != null) args.p_balance = Math.max(0, Math.floor((+st.balance || 0) + patch.addBalance));
            if (patch.setBalance != null) args.p_balance = Math.max(0, Math.floor(patch.setBalance));
            if (patch.luck != null) args.p_luck = Math.max(0, Math.min(1000, +patch.luck || 0));
            if (patch.clearCredit) args.p_clear_credit = true;
            if (patch.resetRating) args.p_reset_rating = true;
            return rpc('admin_patch_player', args);
        }).then(function () {
            return fetchRow();
        }).then(function (row) {
            var remote = row && row.state && typeof row.state === 'object' ? row.state : null;
            adminUi.busy = false;
            if (remote) {
                C.setState(remote);
                lsDel(DIRTY_KEY);
                var su = curSession();
                if (su && su.user && su.user.id && remote.adminRev != null) writeRevMark(su.user.id, +remote.adminRev || 0);
            }
            toast('Готово! Перезагружаем страницу…', 'good');
            W.setTimeout(function () { try { W.location.reload(); } catch (e) { /* ignore */ } }, 350);
        }, function (err) {
            adminUi.busy = false;
            setAdminMsg(rpcErrText(err), 'bad');
        });
    }

    /* ------------------------------------------------------------------ *
     *  UI
     * ------------------------------------------------------------------ */

    var ICO_USER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21a8 8 0 0 0-16 0"/><circle cx="12" cy="8" r="4"/></svg>';
    var ICO_LOCK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/><circle cx="12" cy="15.5" r="1.3" fill="currentColor" stroke="none"/></svg>';
    var ICO_EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
    var ICO_EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/><path d="m4 4 16 16"/></svg>';
    var ICO_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
    var ICO_CLOUD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 9.5a4 4 0 0 1 .5 8H7Z"/><path d="m9 13.5 2 2 4-4"/></svg>';
    var ICO_GEAR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.09a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.09a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1Z"/></svg>';

    var authUi = {
        tab: 'register',
        view: 'form',        // 'form' | 'done'
        busy: false,
        error: '',
        email: '',
        renderedSaved: false
    };

    function byId(id) { return doc ? doc.getElementById(id) : null; }
    function isAuthOpen() { var m = byId('clAuth'); return !!(m && !m.hidden); }

    function updateAuthBtn() {
        var b = byId('clAuthBtn');
        if (!b) return;
        var s = curSession();
        var saved = isSaved();
        b.classList.toggle('saved', saved);
        var txt = b.querySelector('.cl-auth-txt');
        if (txt) txt.textContent = saved ? s.user.email : 'Войти';
        var label = saved ? ('Аккаунт: ' + (s && s.user.email || '')) : 'Сохранить аккаунт или войти';
        b.setAttribute('aria-label', label);
        b.title = label;
    }

    function injectUI() {
        if (!doc) return;
        var right = doc.querySelector('.cl-head-right');
        if (right && !byId('clAuthBtn')) {
            var b = doc.createElement('button');
            b.type = 'button';
            b.id = 'clAuthBtn';
            b.className = 'cl-auth-btn';
            b.setAttribute('data-auth-open', '');
            b.innerHTML = ICO_USER + '<span class="cl-auth-txt">Войти</span><i class="cl-auth-dot"></i>';
            right.appendChild(b);
        }
        injectAuthModal();
        injectAdminModal();
        injectAbuseOverlay();
        updateAuthBtn();
    }
    function injectAuthModal() {
        if (!doc || byId('clAuth')) return;
        var wrap = doc.createElement('div');
        wrap.innerHTML =
            '<div class="cl-modal" id="clAuth" hidden>' +
                '<div class="cl-modal-bg" data-auth-close></div>' +
                '<div class="cl-modal-box cl-auth-box" role="dialog" aria-modal="true" aria-labelledby="clAuthTitle">' +
                    '<button type="button" class="cl-modal-x" data-auth-close aria-label="Закрыть">×</button>' +
                    '<div id="clAuthBody"></div>' +
                '</div>' +
            '</div>';
        doc.body.appendChild(wrap.firstChild);
        var m = byId('clAuth');
        m.addEventListener('click', function (e) {
            var t = e.target;
            if (!t || !t.closest) return;
            if (t.closest('[data-auth-close]')) { closeAuthModal(); return; }
            var tab = t.closest('[data-auth-tab]');
            if (tab) {
                if (authUi.busy) return;
                var want = tab.getAttribute('data-auth-tab') === 'login' ? 'login' : 'register';
                if (authUi.tab !== want) {
                    var ei = byId('clAuthEmailInput');
                    if (ei) authUi.email = ei.value;
                    authUi.tab = want;
                    authUi.error = '';
                    authUi.busy = false;
                    renderAuthModal();
                    focusFirst();
                }
                return;
            }
            var eye = t.closest('[data-auth-eye]');
            if (eye) {
                var inp = byId('clAuthPassInput');
                if (inp) {
                    var show = inp.type === 'password';
                    inp.type = show ? 'text' : 'password';
                    eye.innerHTML = show ? ICO_EYE_OFF : ICO_EYE;
                    eye.setAttribute('aria-label', show ? 'Скрыть пароль' : 'Показать пароль');
                }
                return;
            }
            if (t.closest('[data-promo-redeem]')) {
                redeemPromo();
                return;
            }
            if (t.closest('[data-admin-open]')) {
                openAdminModal();
                return;
            }
            if (t.closest('[data-auth-logout]')) {
                if (authUi.busy) return;
                if (W.confirm && !W.confirm('Выйти из аккаунта? Гостевой прогресс на этом устройстве начнётся заново.')) return;
                authUi.busy = true;
                doLogout();
                return;
            }
        });
        m.addEventListener('keydown', function (e) {
            var t = e.target;
            if (t && t.id === 'clPromoInput' && (e.key === 'Enter' || e.keyCode === 13)) {
                e.preventDefault();
                redeemPromo();
            }
        });
        m.addEventListener('submit', function (e) {
            var form = e.target;
            if (!form || form.id !== 'clAuthForm') return;
            e.preventDefault();
            onAuthSubmit(form);
        });
        m.addEventListener('input', function (e) {
            var t = e.target;
            if (!t || !t.name) return;
            if (authUi.error) { authUi.error = ''; hideAuthError(); }
        });
    }

    function showAuthError(msg) {
        authUi.error = msg;
        var box = byId('clAuthErr'), txt = byId('clAuthErrTxt');
        if (box && txt) { txt.textContent = msg; box.hidden = false; }
    }
    function hideAuthError() {
        var box = byId('clAuthErr');
        if (box) box.hidden = true;
    }
    function setBusy(b) {
        authUi.busy = b;
        var btn = byId('clAuthSubmit');
        if (btn) {
            btn.disabled = b;
            btn.textContent = b ? (authUi.tab === 'register' ? 'Создаём аккаунт…' : 'Входим…')
                                : (authUi.tab === 'register' ? 'Создать аккаунт' : 'Войти');
        }
        var form = byId('clAuthForm');
        if (form) {
            var ins = form.querySelectorAll('input');
            for (var i = 0; i < ins.length; i++) ins[i].disabled = b;
        }
    }
    function focusFirst() {
        // On phones don't pop the keyboard automatically: the window stays fully visible.
        if (W.matchMedia && W.matchMedia('(max-width: 560px)').matches) return;
        W.setTimeout(function () {
            var m = byId('clAuth');
            if (!m || m.hidden) return;
            var saved = isSaved();
            if (saved || authUi.view === 'done') return;
            var el = byId(authUi.tab === 'login' && authUi.email ? 'clAuthPassInput' : 'clAuthEmailInput');
            if (el) { try { el.focus(); } catch (e) { /* ignore */ } }
        }, 80);
    }

    function formHtml() {
        var reg = authUi.tab !== 'login';
        return '<div class="cl-auth-head">' +
                '<div class="cl-auth-hero">' + ICO_LOCK + '</div>' +
                '<div class="cl-auth-state"><i></i>Гостевой режим — прогресс пока не сохранён</div>' +
                '<span class="cl-modal-title" id="clAuthTitle">Сохраните аккаунт</span>' +
                '<p class="cl-modal-sub">Баланс, кредиты и рейтинг хранятся только в этом браузере. Создайте аккаунт, чтобы не потерять прогресс и заходить с других устройств.</p>' +
            '</div>' +
            '<div class="cl-auth-tabs" role="tablist">' +
                '<button type="button" class="' + (reg ? 'on' : '') + '" data-auth-tab="register" role="tab" aria-selected="' + reg + '">Регистрация</button>' +
                '<button type="button" class="' + (!reg ? 'on' : '') + '" data-auth-tab="login" role="tab" aria-selected="' + (!reg) + '">Вход</button>' +
            '</div>' +
            '<form id="clAuthForm" novalidate>' +
                '<label class="cl-auth-field"><span>Email</span>' +
                    '<div class="cl-auth-input-wrap">' +
                        '<input class="cl-auth-input" id="clAuthEmailInput" name="email" type="email" inputmode="email" autocomplete="email" autocapitalize="none" spellcheck="false" placeholder="you@example.com" maxlength="120">' +
                    '</div>' +
                '</label>' +
                '<label class="cl-auth-field"><span>Пароль</span>' +
                    '<div class="cl-auth-input-wrap">' +
                        '<input class="cl-auth-input has-eye" id="clAuthPassInput" name="password" type="password" autocomplete="' + (reg ? 'new-password' : 'current-password') + '" placeholder="' + (reg ? 'Минимум 6 символов' : 'Ваш пароль') + '" maxlength="72">' +
                        '<button type="button" class="cl-auth-eye" data-auth-eye aria-label="Показать пароль" tabindex="-1">' + ICO_EYE + '</button>' +
                    '</div>' +
                '</label>' +
                (reg
                    ? '<label class="cl-auth-field"><span>Повторите пароль</span>' +
                        '<div class="cl-auth-input-wrap">' +
                            '<input class="cl-auth-input" id="clAuthPass2Input" name="password2" type="password" autocomplete="new-password" placeholder="Ещё раз" maxlength="72">' +
                        '</div>' +
                      '</label>'
                    : '') +
                '<div class="cl-auth-err" id="clAuthErr" hidden><span class="cl-auth-err-ico">!</span><span id="clAuthErrTxt"></span></div>' +
                '<button type="submit" class="cl-auth-submit" id="clAuthSubmit">' + (reg ? 'Создать аккаунт' : 'Войти') + '</button>' +
                '<p class="cl-auth-note">' + (reg
                    ? 'Аккаунт создаётся сразу, без писем и подтверждений. Прогресс гостя перенесётся автоматически.'
                    : 'Загрузим сохранённый баланс, кредиты и рейтинг аккаунта на это устройство.') + '</p>' +
            '</form>';
    }
    function profileHtml() {
        var s = curSession();
        var ch = s && s.user.email ? s.user.email.charAt(0).toUpperCase() : '?';
        var admin = showAdminBtn();
        return '<div class="cl-auth-profile">' +
            '<div class="cl-auth-ava">' + ch + '</div>' +
            '<div class="cl-auth-badge ok"><i></i>Аккаунт сохранён</div>' +
            '<span class="cl-modal-title" id="clAuthTitle">Личный кабинет</span>' +
            '<p class="cl-modal-sub">Вы вошли как <b id="clAuthEmail" class="cl-auth-email"></b></p>' +
            '<div class="cl-auth-cloud">' + ICO_CLOUD + '<span>Баланс, кредиты и история игр синхронизируются с облаком и доступны с любого устройства.</span></div>' +
            '<div class="cl-promo" id="clPromoBox">' +
                '<div class="cl-promo-row">' +
                    '<input class="cl-auth-input cl-promo-input" id="clPromoInput" type="text" placeholder="Промокод" maxlength="32" autocapitalize="characters" autocomplete="off" spellcheck="false" aria-label="Промокод">' +
                    '<button type="button" class="cl-promo-btn" id="clPromoBtn" data-promo-redeem>Активировать</button>' +
                '</div>' +
                '<p class="cl-promo-msg" id="clPromoMsg" hidden></p>' +
            '</div>' +
            (admin ? '<button type="button" class="cl-admin-open" data-admin-open>' + ICO_GEAR + '<span>Админ-панель</span></button>' : '') +
            '<button type="button" class="cl-auth-submit" data-auth-close>Продолжить игру</button>' +
            '<button type="button" class="cl-auth-logout" data-auth-logout>Выйти из аккаунта</button>' +
        '</div>';
    }
    function doneHtml() {
        return '<div class="cl-auth-done">' +
            '<div class="cl-auth-hero ok"><i class="cl-auth-check">' + ICO_CHECK + '</i>' + ICO_LOCK + '</div>' +
            '<div class="cl-auth-badge ok"><i></i>Готово</div>' +
            '<span class="cl-modal-title" id="clAuthTitle">Аккаунт сохранён!</span>' +
            '<p class="cl-modal-sub">Прогресс привязан к <b id="clAuthEmail" class="cl-auth-email"></b>. Теперь баланс, кредиты и рейтинг не потеряются и откроются с любого устройства.</p>' +
            '<div class="cl-auth-cloud">' + ICO_CLOUD + '<span>Автосохранение в облако уже включено.</span></div>' +
            '<button type="button" class="cl-auth-submit" data-auth-close>Продолжить игру</button>' +
        '</div>';
    }
    function fillEmails() {
        var s = curSession();
        var em = s && s.user.email || '';
        var els = doc ? doc.querySelectorAll('.cl-auth-email') : [];
        for (var i = 0; i < els.length; i++) els[i].textContent = em;
    }
    function renderAuthModal() {
        var body = byId('clAuthBody');
        if (!body) return;
        var saved = isSaved();
        authUi.renderedSaved = saved;
        if (authUi.view === 'done') {
            body.innerHTML = doneHtml();
            fillEmails();
            return;
        }
        if (saved) {
            body.innerHTML = profileHtml();
            fillEmails();
            return;
        }
        var prev = '';
        var pe = byId('clAuthEmailInput');
        if (pe) prev = pe.value;
        body.innerHTML = formHtml();
        var ei = byId('clAuthEmailInput');
        if (ei) ei.value = prev || authUi.email || '';
        if (authUi.error) showAuthError(authUi.error);
    }
    function openAuthModal() {
        if (!doc) return;
        if (isAuthOpen()) return;
        authUi.error = '';
        authUi.busy = false;
        if (authUi.view === 'done') authUi.view = 'form';
        renderAuthModal();
        var m = byId('clAuth');
        if (m) m.hidden = false;
        doc.body.classList.add('cl-modal-open');
        focusFirst();
        if (isSaved()) verifyAdmin();
    }
    function closeAuthModal() {
        var m = byId('clAuth');
        if (!m || m.hidden) return;
        if (authUi.busy && authUi.view === 'form' && !isSaved()) {
            // don't close silently while a request is in flight
            return;
        }
        m.hidden = true;
        var credit = byId('clCredit'), admin = byId('clAdmin');
        if ((!credit || credit.hidden) && (!admin || admin.hidden)) doc.body.classList.remove('cl-modal-open');
        var btn = byId('clAuthBtn');
        if (btn && btn.focus) { try { btn.focus(); } catch (e) { /* ignore */ } }
    }

    function mapAuthError(err) {
        var c = String((err && err.code) || '').toLowerCase();
        var m = String((err && err.msg) || '').toLowerCase();
        var st = err && err.status;
        if (c === 'email_exists' || c === 'user_already_exists' ||
            m.indexOf('already been registered') >= 0 || m.indexOf('already exists') >= 0 || m.indexOf('already been registered') >= 0) {
            return 'EMAIL_EXISTS';
        }
        if (c === 'invalid_credentials' || c === 'invalid_grant' || m.indexOf('invalid login credentials') >= 0) {
            return 'Неверный email или пароль.';
        }
        if (c === 'weak_password' || m.indexOf('password should be') >= 0 || m.indexOf('password is too weak') >= 0) {
            return 'Пароль слишком простой. Используйте минимум 6 символов, буквы и цифры.';
        }
        if (c === 'email_not_confirmed') {
            return 'Email не подтверждён.';
        }
        if (c.indexOf('rate_limit') >= 0 || st === 429) {
            return 'Слишком много попыток. Попробуйте через пару минут.';
        }
        if (c === 'validation_failed' || c === 'email_address_invalid' || c === 'email_address_not_authorized' ||
            m.indexOf('invalid format') >= 0 || m.indexOf('unable to validate email') >= 0 || m.indexOf('invalid email') >= 0) {
            return 'Проверьте правильность email.';
        }
        if (!err || (!err.code && !err.status) || c === 'network') {
            return 'Нет соединения с сервером. Проверьте интернет и попробуйте ещё раз.';
        }
        return 'Не удалось выполнить запрос. Попробуйте ещё раз.';
    }

    function onAuthSubmit(form) {
        if (!form || authUi.busy) return;
        var emailEl = form.elements.email, pwEl = form.elements.password;
        var email = String((emailEl && emailEl.value) || '').trim().toLowerCase();
        var pw = String((pwEl && pwEl.value) || '');
        authUi.error = '';
        hideAuthError();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            showAuthError('Введите корректный email, например you@example.com.');
            if (emailEl) { try { emailEl.focus(); } catch (e) { /* ignore */ } }
            return;
        }
        if (pw.length < 6) {
            showAuthError('Пароль должен быть не короче 6 символов.');
            if (pwEl) { try { pwEl.focus(); } catch (e) { /* ignore */ } }
            return;
        }
        if (authUi.tab === 'register') {
            var pw2El = form.elements.password2;
            var pw2 = String((pw2El && pw2El.value) || '');
            if (pw !== pw2) {
                showAuthError('Пароли не совпадают.');
                if (pw2El) { try { pw2El.focus(); } catch (e) { /* ignore */ } }
                return;
            }
            runRegister(email, pw);
        } else {
            runLogin(email, pw);
        }
    }
    function runRegister(email, pw) {
        authUi.email = email;
        setBusy(true);
        ensureForAuth().then(function () {
            return doRegister(email, pw);
        }).then(function () {
            authUi.busy = false;
            authUi.view = 'done';
            authUi.error = '';
            renderAuthModal();
            updateAuthBtn();
            if (lsGet(DIRTY_KEY)) scheduleSync(200);
        }, function (err) {
            authUi.busy = false;
            setBusy(false);
            var msg = mapAuthError(err);
            if (msg === 'EMAIL_EXISTS') {
                authUi.tab = 'login';
                authUi.email = email;
                authUi.error = 'Этот email уже зарегистрирован. Войдите в аккаунт.';
                renderAuthModal();
                var pp = byId('clAuthPassInput');
                if (pp) { try { pp.focus(); } catch (e) { /* ignore */ } }
                return;
            }
            showAuthError(msg);
        });
    }
    function runLogin(email, pw) {
        authUi.email = email;
        setBusy(true);
        doLogin(email, pw).then(function () {
            authUi.busy = false;
            setBusy(false);
        }, function (err) {
            authUi.busy = false;
            setBusy(false);
            showAuthError(mapAuthError(err));
        });
    }

    /* ---------------------------- Admin UI ---------------------------- */

    function injectAdminModal() {
        if (!doc || byId('clAdmin')) return;
        var wrap = doc.createElement('div');
        wrap.innerHTML =
            '<div class="cl-modal" id="clAdmin" hidden>' +
                '<div class="cl-modal-bg" data-admin-close></div>' +
                '<div class="cl-modal-box cl-admin-box" role="dialog" aria-modal="true" aria-labelledby="clAdminTitle">' +
                    '<button type="button" class="cl-modal-x" data-admin-close aria-label="Закрыть">×</button>' +
                    '<div id="clAdminBody"></div>' +
                '</div>' +
            '</div>';
        doc.body.appendChild(wrap.firstChild);
        var m = byId('clAdmin');
        m.addEventListener('click', onAdminClick);
        m.addEventListener('submit', onAdminSubmit);
        m.addEventListener('input', function (e) {
            var t = e.target;
            if (t && t.id === 'clAdminPlayerSearch') {
                adminUi.playerQuery = t.value || '';
                filterPlayersDom();
            }
        });
    }
    function isAdminOpen() { var m = byId('clAdmin'); return !!(m && !m.hidden); }
    function setAdminMsg(text, kind) {
        adminUi.msg = text || '';
        adminUi.msgKind = kind || '';
        var el = byId('clAdminMsg');
        if (!el) return;
        if (kind === 'bad') el.classList.add('bad'); else el.classList.remove('bad');
        el.textContent = adminUi.msg;
        el.hidden = !adminUi.msg;
    }
    function adminHeaderHtml() {
        var s = curSession();
        var em = s && s.user && s.user.email ? s.user.email : '';
        return '<div class="cl-admin-head">' +
                '<div class="cl-admin-badge"><i></i>Администратор</div>' +
                '<span class="cl-modal-title" id="clAdminTitle">Админ-панель</span>' +
                '<p class="cl-modal-sub">Вы вошли как <b>' + escH(em) + '</b>. Права проверяются на сервере при каждом действии.</p>' +
            '</div>' +
            '<div class="cl-admin-tabs" role="tablist">' +
                '<button type="button" role="tab" data-admin-tab="promo" class="' + (adminUi.tab === 'promo' ? 'on' : '') + '">Промокоды</button>' +
                '<button type="button" role="tab" data-admin-tab="players" class="' + (adminUi.tab === 'players' ? 'on' : '') + '">Игроки</button>' +
                '<button type="button" role="tab" data-admin-tab="abuse" class="' + (adminUi.tab === 'abuse' ? 'on' : '') + '">Абьюз</button>' +
                '<button type="button" role="tab" data-admin-tab="self" class="' + (adminUi.tab === 'self' ? 'on' : '') + '">Подкрутка</button>' +
            '</div>' +
            '<div class="cl-admin-msg' + (adminUi.msgKind === 'bad' ? ' bad' : '') + '" id="clAdminMsg"' + (adminUi.msg ? '' : ' hidden') + '>' + escH(adminUi.msg) + '</div>';
    }
    function renderAdminModal() {
        var body = byId('clAdminBody');
        if (!body) return;
        var inner;
        if (adminUi.tab === 'players') inner = playersTabHtml();
        else if (adminUi.tab === 'self') inner = selfTabHtml();
        else if (adminUi.tab === 'abuse') inner = abuseTabHtml();
        else inner = promoTabHtml();
        body.innerHTML = adminHeaderHtml() + '<div class="cl-admin-tabbody">' + inner + '</div>';
    }

    function promoTabHtml() {
        return '<form class="cl-admin-form" id="clAdminPromoForm" novalidate>' +
                '<div class="cl-admin-grid">' +
                    '<label class="cl-auth-field cl-admin-span2"><span>Код</span>' +
                        '<input class="cl-auth-input" name="code" maxlength="32" placeholder="Автоматически" autocapitalize="characters" autocomplete="off" spellcheck="false">' +
                    '</label>' +
                    '<label class="cl-auth-field"><span>Сапфиры</span>' +
                        '<input class="cl-auth-input" name="sapphires" type="number" inputmode="numeric" min="0" step="1" placeholder="0">' +
                    '</label>' +
                    '<label class="cl-auth-field"><span>Удача (0–1000)</span>' +
                        '<input class="cl-auth-input" name="luck" type="number" inputmode="decimal" min="0" max="1000" step="10" placeholder="0">' +
                    '</label>' +
                    '<label class="cl-auth-field"><span>Активаций</span>' +
                        '<input class="cl-auth-input" name="uses" type="number" inputmode="numeric" min="1" step="1" placeholder="без лимита">' +
                    '</label>' +
                    '<label class="cl-auth-field"><span>Срок, часов</span>' +
                        '<input class="cl-auth-input" name="hours" type="number" inputmode="decimal" min="1" step="1" placeholder="бессрочно">' +
                    '</label>' +
                '</div>' +
                '<button type="submit" class="cl-auth-submit cl-admin-submit" id="clAdminPromoSubmit">Создать промокод</button>' +
            '</form>' +
            '<div class="cl-admin-section-title">Выданные промокоды</div>' +
            '<div id="clAdminPromoList" class="cl-admin-list">' + promoListHtml() + '</div>';
    }
    function promoListHtml() {
        var list = adminUi.promos;
        if (!list) return '<p class="cl-admin-note">Загружаем…</p>';
        if (!list.length) return '<p class="cl-admin-note">Промокодов пока нет. Создайте первый — игроки смогут активировать его в личном кабинете.</p>';
        return list.map(promoCardHtml).join('');
    }
    function promoCardHtml(p) {
        var parts = [];
        if (+p.sapphires > 0) parts.push(fmtInt(p.sapphires) + ' сапфиров');
        if (+p.luck > 0) parts.push('+' + p.luck + ' удачи');
        var useTxt = (p.max_uses == null)
            ? ('активаций: ' + fmtInt(p.redeemed))
            : ('использовано ' + fmtInt(p.redeemed) + ' из ' + fmtInt(p.max_uses));
        var st = 'ok', stTxt = 'активен';
        if (!p.active) { st = 'off'; stTxt = 'выключен'; }
        else if (p.expires_at && Date.parse(p.expires_at) < Date.now()) { st = 'off'; stTxt = 'истёк'; }
        else if (p.uses_left != null && +p.uses_left <= 0) { st = 'off'; stTxt = 'закончился'; }
        return '<div class="cl-admin-card">' +
            '<div class="cl-admin-card-top"><b class="cl-promo-code">' + escH(p.code) + '</b><i class="cl-admin-chip ' + st + '">' + stTxt + '</i></div>' +
            '<div class="cl-admin-card-meta">' + escH(parts.join(' · ') || '—') + ' · ' + useTxt + (p.expires_at ? ' · до ' + escH(fmtDate(p.expires_at)) : '') + '</div>' +
            (p.note ? '<div class="cl-admin-card-note">' + escH(p.note) + '</div>' : '') +
            '<div class="cl-admin-card-actions">' +
                '<button type="button" class="cl-admin-btn" data-promo-copy="' + escH(p.code) + '">Копировать</button>' +
                '<button type="button" class="cl-admin-btn danger" data-promo-del="' + escH(p.code) + '">Удалить</button>' +
            '</div>' +
        '</div>';
    }
    function playersSummaryText(shown, q) {
        var list = adminUi.players || [];
        var online = 0;
        for (var i = 0; i < list.length; i++) if (list[i].online) online++;
        var txt = 'Всего: ' + fmtInt(list.length) + ' · онлайн: ' + online;
        if (q) txt += ' · показано: ' + shown;
        return txt;
    }
    function playerCardHtml(p, hay, show) {
        var s = curSession();
        var self = !!(s && s.user && s.user.id === p.id);
        var name = p.email ? p.email : 'Гость';
        var ch = (p.email ? p.email.charAt(0) : 'Г').toUpperCase();
        var meta = [];
        meta.push('Баланс: <b>' + fmtInt(p.balance) + '</b>');
        meta.push('Удача: <b>' + fmtLuck(p.luck) + '</b>');
        if (p.credit_active) meta.push('Кредит: <b>' + fmtInt(p.credit_due) + '</b>');
        var chips = '<i class="cl-admin-chip ' + (p.online ? 'online' : 'off') + '">' + (p.online ? 'онлайн' : 'офлайн') + '</i>';
        if (!p.online) chips += '<i class="cl-admin-chip off">' + escH(fmtAgo(p.updated_at)) + '</i>';
        if (p.is_guest) chips += '<i class="cl-admin-chip guest">гость</i>';
        if (self) chips += '<i class="cl-admin-chip you">это вы</i>';
        return '<div class="cl-admin-card cl-player-card" data-psearch="' + escH(hay) + '" data-p-edit="' + escH(p.id) + '"' + (show ? '' : ' hidden') + '>' +
            '<div class="cl-admin-card-top">' +
                '<span class="cl-player-ava">' + escH(ch) + '</span>' +
                '<div class="cl-player-who"><b>' + escH(name) + '</b><div class="cl-admin-chips">' + chips + '</div></div>' +
            '</div>' +
            '<div class="cl-admin-card-meta">' + meta.join(' · ') + '</div>' +
            '<div class="cl-admin-card-actions">' +
                '<button type="button" class="cl-admin-btn" data-p-edit-btn="' + escH(p.id) + '">Изменить баланс и удачу</button>' +
                (!self ? '<button type="button" class="cl-admin-btn danger" data-p-del="' + escH(p.id) + '" data-p-label="' + escH(name) + '">Удалить аккаунт</button>' : '') +
            '</div>' +
        '</div>';
    }
    function playersWrapHtml() {
        var list = adminUi.players;
        if (!list) return '<div class="cl-admin-summary">Загружаем игроков…</div><div class="cl-admin-list"><p class="cl-admin-note">Секунду…</p></div>';
        var q = String(adminUi.playerQuery || '').trim().toLowerCase();
        var cards = '', shown = 0;
        for (var i = 0; i < list.length; i++) {
            var p = list[i];
            var hay = (String(p.email || '') + ' ' + p.id).toLowerCase();
            var ok = !q || hay.indexOf(q) >= 0;
            if (ok) shown++;
            cards += playerCardHtml(p, hay, ok);
        }
        var emptyHtml;
        if (!list.length) emptyHtml = '<p class="cl-admin-note">Игроков пока нет. Как только кто-то зайдёт в игру, он появится здесь.</p>';
        else emptyHtml = '<p class="cl-admin-note" id="clAdminPlayersEmpty"' + (shown ? ' hidden' : '') + '>Никого не нашли.</p>';
        return '<div class="cl-admin-summary" id="clAdminPlayersSum">' + playersSummaryText(shown, q) + '</div>' +
               '<div class="cl-admin-list" id="clAdminPlayersList">' + cards + emptyHtml + '</div>';
    }
    function findPlayer(id) {
        var list = adminUi.players || [];
        for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
        return null;
    }
    function playerEditHtml(p) {
        var s = curSession();
        var self = !!(s && s.user && s.user.id === p.id);
        var name = p.email ? p.email : 'Гость';
        var bal = Math.max(0, Math.floor(+p.balance || 0));
        var luck = Math.max(0, Math.min(1000, Math.round((+p.luck || 0) * 10) / 10));
        var presets = [0, 100, 250, 500, 1000];
        var presetBtns = '';
        for (var i = 0; i < presets.length; i++) {
            presetBtns += '<button type="button" class="cl-admin-btn' + (luck === presets[i] ? ' on' : '') + '" data-p-luck="' + presets[i] + '">' + presets[i] + '</button>';
        }
        return '<div class="cl-admin-toolbar">' +
                '<button type="button" class="cl-admin-btn" data-p-edit-back>← Все игроки</button>' +
                '<button type="button" class="cl-admin-btn" data-admin-refresh>Обновить</button>' +
            '</div>' +
            '<div class="cl-admin-selfcard">' +
                '<div class="cl-crow big"><span>Игрок</span><b class="cl-pedit-name">' + escH(name) + (self ? ' (вы)' : '') + '</b></div>' +
                '<div class="cl-crow big"><span>Баланс</span><b>' + fmtInt(p.balance) + '</b></div>' +
                '<div class="cl-crow big"><span>Удача</span><b>' + fmtLuck(p.luck) + '</b></div>' +
            '</div>' +
            '<form class="cl-admin-form" id="clAdminPlayerEditForm" novalidate>' +
                '<label class="cl-auth-field"><span>Баланс сапфиров</span>' +
                    '<input class="cl-auth-input" name="balance" type="number" inputmode="numeric" min="0" step="1" value="' + escH(bal) + '" autocomplete="off">' +
                '</label>' +
                '<div class="cl-admin-quick"><span>Начислить:</span>' +
                    '<button type="button" class="cl-admin-btn" data-p-give="1000">+1 000</button>' +
                    '<button type="button" class="cl-admin-btn" data-p-give="10000">+10 000</button>' +
                    '<button type="button" class="cl-admin-btn" data-p-give="100000">+100 000</button>' +
                    '<button type="button" class="cl-admin-btn" data-p-give="1000000">+1 000 000</button>' +
                '</div>' +
                '<label class="cl-auth-field"><span>Удача (0–1000)</span>' +
                    '<input class="cl-auth-input" name="luck" type="number" inputmode="decimal" min="0" max="1000" step="10" value="' + escH(luck) + '" autocomplete="off">' +
                '</label>' +
                '<div class="cl-admin-quick"><span>Пресеты:</span>' + presetBtns + '</div>' +
                '<button type="submit" class="cl-auth-submit cl-admin-submit" id="clAdminPlayerEditSubmit">Сохранить</button>' +
            '</form>' +
            '<p class="cl-admin-note">Изменения применятся у игрока автоматически: его страница обновится в течение нескольких секунд (баланс и удача подтянутся из облака).</p>';
    }
    function playersTabHtml() {
        if (adminUi.editPlayer) {
            var ed = findPlayer(adminUi.editPlayer);
            if (ed) return playerEditHtml(ed);
            adminUi.editPlayer = null;
        }
        return '<div class="cl-admin-toolbar">' +
                '<input class="cl-auth-input cl-admin-search" id="clAdminPlayerSearch" type="search" placeholder="Поиск по email или id" value="' + escH(adminUi.playerQuery || '') + '" autocomplete="off" spellcheck="false" aria-label="Поиск игрока">' +
                '<button type="button" class="cl-admin-btn" data-admin-refresh>Обновить</button>' +
            '</div>' +
            '<div id="clAdminPlayersWrap">' + playersWrapHtml() + '</div>';
    }
    function filterPlayersDom() {
        var q = String(adminUi.playerQuery || '').trim().toLowerCase();
        var wrap = byId('clAdminPlayersList');
        if (!wrap) return;
        var cards = wrap.querySelectorAll('[data-psearch]');
        var shown = 0;
        for (var i = 0; i < cards.length; i++) {
            var ok = !q || cards[i].getAttribute('data-psearch').indexOf(q) >= 0;
            cards[i].hidden = !ok;
            if (ok) shown++;
        }
        var noEl = byId('clAdminPlayersEmpty');
        if (noEl) noEl.hidden = shown > 0 || !(adminUi.players && adminUi.players.length);
        var sumEl = byId('clAdminPlayersSum');
        if (sumEl) sumEl.textContent = playersSummaryText(shown, q);
    }
    function selfTabHtml() {
        var s = C.load();
        var luck = Math.max(0, Math.min(1000, Math.round((+s.luck || 0) * 10) / 10));
        var creditLine = '';
        var cr = s.credit;
        if (cr && typeof cr === 'object') {
            var due = cr.due != null ? cr.due : (cr.principal != null ? cr.principal : 0);
            creditLine = '<div class="cl-crow big"><span>Кредит</span><b>' + fmtInt(due) + '</b></div>';
        }
        var presets = [0, 100, 250, 500, 1000];
        var presetBtns = '';
        for (var i = 0; i < presets.length; i++) {
            presetBtns += '<button type="button" class="cl-admin-btn' + (luck === presets[i] ? ' on' : '') + '" data-self-luck="' + presets[i] + '">' + presets[i] + '</button>';
        }
        return '<div class="cl-admin-selfcard">' +
                '<div class="cl-crow big"><span>Баланс</span><b>' + fmtInt(s.balance) + '</b></div>' +
                '<div class="cl-crow big"><span>Удача</span><b>' + fmtLuck(luck) + '</b></div>' +
                creditLine +
            '</div>' +
            '<form class="cl-admin-form" id="clAdminGiveForm" novalidate>' +
                '<div class="cl-admin-field-label">Начислить себе сапфиры</div>' +
                '<div class="cl-admin-give">' +
                    '<input class="cl-auth-input" name="amount" type="number" inputmode="numeric" min="1" step="1" placeholder="Например, 100000" aria-label="Сколько сапфиров начислить">' +
                    '<button type="submit" class="cl-admin-btn accent">Выдать</button>' +
                '</div>' +
            '</form>' +
            '<div class="cl-admin-quick"><span>Быстро:</span>' +
                '<button type="button" class="cl-admin-btn" data-self-give="1000">+1 000</button>' +
                '<button type="button" class="cl-admin-btn" data-self-give="10000">+10 000</button>' +
                '<button type="button" class="cl-admin-btn" data-self-give="100000">+100 000</button>' +
                '<button type="button" class="cl-admin-btn" data-self-give="1000000">+1 000 000</button>' +
            '</div>' +
            '<div class="cl-admin-section-title">Подкрутка удачи</div>' +
            '<p class="cl-admin-note">Удача 0–1000: каждые +100 дают ещё одну попытку, из которых берётся лучший результат — колесо, слоты, плинко, мины, краш и гонка. <b>0</b> — обычная игра.</p>' +
            '<div class="cl-admin-give">' +
                '<input class="cl-auth-input" id="clAdminLuckInput" type="number" inputmode="decimal" min="0" max="1000" step="10" value="' + escH(luck) + '" aria-label="Удача от 0 до 1000">' +
                '<button type="button" class="cl-admin-btn accent" data-self-luck-set>Применить</button>' +
            '</div>' +
            '<div class="cl-admin-quick"><span>Пресеты:</span>' + presetBtns + '</div>' +
            '<div class="cl-admin-section-title">Аккаунт</div>' +
            '<div class="cl-admin-card-actions">' +
                '<button type="button" class="cl-admin-btn" data-self-clear-credit>Списать кредит и блокировку</button>' +
                '<button type="button" class="cl-admin-btn" data-self-reset-rating>Сбросить кредитный рейтинг</button>' +
            '</div>';
    }


    /* ------------------------- Admin abuse tab ------------------------- */

    function abuseCurrentHtml() {
        var cur = adminUi.abuse.current;
        if (cur === undefined) return '<p class="cl-admin-note">Загружаем…</p>';
        if (!cur) return '<p class="cl-admin-note">Сейчас игрокам ничего не показывается.</p>';
        if (cur.kind === 'poll') {
            var opts = Array.isArray(cur.options) ? cur.options : [];
            var counts = Array.isArray(cur.counts) ? cur.counts : [];
            var total = +cur.total || 0;
            var rows = '';
            for (var i = 0; i < opts.length; i++) {
                var c = (+counts[i]) || 0;
                var pct = total > 0 ? Math.round(c * 100 / total) : 0;
                rows += '<div class="cl-abuse-res">' +
                    '<div class="cl-abuse-res-top"><span>' + escH(opts[i]) + '</span><b>' + c + '</b></div>' +
                    '<div class="cl-abuse-res-bar"><i style="width:' + pct + '%"></i></div>' +
                '</div>';
            }
            return '<div class="cl-admin-card">' +
                '<div class="cl-admin-card-top"><b class="cl-abuse-q">' + escH(capFirst(cur.text)) + '</b><i class="cl-admin-chip online">опрос идёт</i></div>' +
                '<div class="cl-admin-card-meta">Голосов: <b>' + total + '</b></div>' +
                '<div class="cl-abuse-res-list">' + rows + '</div>' +
                '<div class="cl-admin-card-actions">' +
                    '<button type="button" class="cl-admin-btn danger" data-abuse-end="' + cur.id + '">Завершить опрос</button>' +
                '</div>' +
            '</div>';
        }
        if (cur.kind === 'message') {
            return '<div class="cl-admin-card">' +
                '<div class="cl-admin-card-top"><b class="cl-abuse-q">' + escH(capFirst(cur.text)) + '</b><i class="cl-admin-chip ok">сообщение</i></div>' +
                '<div class="cl-admin-card-meta">Показывается игрокам онлайн (до 30 секунд).</div>' +
                '<div class="cl-admin-card-actions">' +
                    '<button type="button" class="cl-admin-btn danger" data-abuse-end="' + cur.id + '">Убрать сообщение</button>' +
                '</div>' +
            '</div>';
        }
        if (cur.kind === 'grant') {
            var amt = +cur.amount || 0;
            return '<div class="cl-admin-card">' +
                '<div class="cl-admin-card-top"><b class="cl-abuse-q">Раздача сапфиров: +' + escH(fmtInt(amt)) + ' каждому</b><i class="cl-admin-chip ok">раздача</i></div>' +
                '<div class="cl-admin-card-meta">Сапфиры уже начислены всем игрокам. Объявление показывается онлайн (до 30 секунд).</div>' +
                '<div class="cl-admin-card-actions">' +
                    '<button type="button" class="cl-admin-btn danger" data-abuse-end="' + cur.id + '">Убрать объявление</button>' +
                '</div>' +
            '</div>';
        }
        return '';
    }

    function abuseTabHtml() {
        return '<div class="cl-admin-section-title cl-abuse-first">Эффекты</div>' +
            '<p class="cl-admin-note">Сработают у всех игроков онлайн: конфети, прикол с фото или скример на 2 секунды.</p>' +
            '<div class="cl-admin-fx-grid">' +
                '<button type="button" class="cl-admin-btn accent" data-abuse-effect="confetti" data-abuse-confetti>Конфети</button>' +
                '<button type="button" class="cl-admin-btn accent" data-abuse-effect="prank">Прикол</button>' +
                '<button type="button" class="cl-admin-btn accent" data-abuse-effect="screamer">Скример</button>' +
            '</div>' +
            '<div class="cl-admin-section-title">Раздача сапфиров</div>' +
            '<form class="cl-admin-form" id="clAdminGrantForm" novalidate>' +
                '<div class="cl-admin-give">' +
                    '<input class="cl-auth-input" name="amount" inputmode="numeric" autocomplete="off" maxlength="24" placeholder="Сколько сапфиров каждому" aria-label="Сколько сапфиров раздать каждому">' +
                    '<button type="submit" class="cl-admin-btn accent">Раздать</button>' +
                '</div>' +
                '<p class="cl-admin-note">Например, 100000000 — всем игрокам сразу придёт 100млн сапфиров и объявление.</p>' +
            '</form>' +
            '<div class="cl-admin-section-title">Сообщение или опрос</div>' +
            '<form class="cl-admin-form" id="clAdminAbuseForm" novalidate>' +
                '<label class="cl-auth-field"><span>Текст</span>' +
                    '<input class="cl-auth-input" name="text" maxlength="300" placeholder="Например: Привет" autocomplete="off">' +
                '</label>' +
                '<label class="cl-auth-field"><span>Ответы для опроса (через запятую)</span>' +
                    '<input class="cl-auth-input" name="answers" maxlength="300" placeholder="Например: да, нет" autocomplete="off">' +
                '</label>' +
                '<p class="cl-admin-note">Ответы пустые — игроки увидят сообщение. Ответы заполнены — появится опрос: игроки выберут вариант, а вы завершите его кнопкой.</p>' +
                '<button type="submit" class="cl-auth-submit cl-admin-submit" id="clAdminAbuseSubmit">Отправить</button>' +
            '</form>' +
            '<div class="cl-admin-section-title">Сейчас у игроков</div>' +
            '<div id="clAdminAbuseCurrent" class="cl-admin-list">' + abuseCurrentHtml() + '</div>';
    }

    function setAbuseCurrent(ev) {
        var ab = adminUi.abuse;
        ab.current = ev || null;
        var json = JSON.stringify(ab.current);
        if (ab.json === json) return;
        ab.json = json;
        var el = byId('clAdminAbuseCurrent');
        if (el) el.innerHTML = abuseCurrentHtml();
        else if (adminUi.tab === 'abuse') renderAdminModal();
    }

    function loadAbuseAdmin() {
        var ab = adminUi.abuse;
        if (ab.loading) { ab.reload = true; return; }
        ab.loading = true;
        var gen = ab.gen;
        rpc('admin_abuse_state', {}).then(function (data) {
            ab.loading = false;
            if (ab.gen === gen && !ab.busy) setAbuseCurrent(data && data.event ? data.event : null);
            if (ab.reload) { ab.reload = false; loadAbuseAdmin(); }
        }, function (err) {
            ab.loading = false;
            if (ab.gen === gen) {
                if (ab.current === undefined) setAbuseCurrent(null);
                setAdminMsg(rpcErrText(err), 'bad');
            }
            if (ab.reload) { ab.reload = false; loadAbuseAdmin(); }
        });
    }

    function sendAbuseEffect(kind) {
        if (kind !== 'prank' && kind !== 'screamer') kind = 'confetti';
        var ab = adminUi.abuse;
        if (ab.busy) return;
        ab.busy = true;
        setAdminMsg('', '');
        rpc('admin_abuse_send', { p_kind: kind }).then(function (data) {
            ab.busy = false;
            ab.gen++;
            var cid = data && data.id ? +data.id : 0;
            if (cid > 0) {
                if (cid > abuseUi.confettiSeen) abuseUi.confettiSeen = cid;
                lsSet(ABUSE_CONF_KEY, String(Math.max(cid, abuseUi.confettiSeen)));
                fireEffect(kind);
            }
            setAdminMsg(kind === 'prank' ? 'Прикол запущен у всех игроков онлайн.' :
                (kind === 'screamer' ? 'Скример запущен у всех игроков онлайн.' : 'Конфети запущены у всех игроков онлайн.'), 'good');
        }, function (err) {
            ab.busy = false;
            setAdminMsg(rpcErrText(err), 'bad');
        });
    }

    function parseGrantAmount(v) {
        var s = String(v == null ? '' : v).replace(/[\s\u00a0]/g, '');
        if (!s || !/^\d+$/.test(s)) return null;
        var n = Number(s);
        if (!isFinite(n) || n <= 0 || n > 9000000000000000) return null;
        return Math.floor(n);
    }

    function submitGrant(form) {
        var ab = adminUi.abuse;
        if (ab.busy) return;
        var inp = form.elements.amount;
        var amount = parseGrantAmount(inp && inp.value);
        if (amount == null) { setAdminMsg('Введите число сапфиров от 1 до 9 000 000 000 000 000.', 'bad'); return; }
        ab.busy = true;
        var btn = form.querySelector('button[type="submit"]');
        if (btn) { btn.disabled = true; btn.textContent = 'Раздаём…'; }
        setAdminMsg('', '');
        rpc('admin_abuse_send', { p_kind: 'grant', p_amount: amount }).then(function (data) {
            ab.busy = false;
            ab.gen++;
            if (btn) { btn.disabled = false; btn.textContent = 'Раздать'; }
            try { form.reset(); } catch (e) { /* ignore */ }
            var credited = data && data.credited != null ? (+data.credited || 0) : null;
            setAdminMsg('Сапфиры начислены всем игрокам: +' + fmtInt(amount) + ' каждому' +
                (credited != null ? ' (' + credited + ' чел.)' : '') + '.', 'good');
            loadAbuseAdmin();
        }, function (err) {
            ab.busy = false;
            if (btn) { btn.disabled = false; btn.textContent = 'Раздать'; }
            setAdminMsg(rpcErrText(err), 'bad');
        });
    }

    function parseAbuseAnswers(raw) {
        var txt = String(raw == null ? '' : raw).trim();
        if (!txt) return { list: [], empty: true };
        var parts = txt.split(/[,;\n\r]+/);
        var list = [];
        for (var i = 0; i < parts.length; i++) {
            var part = parts[i].trim();
            if (part) list.push(part);
        }
        return { list: list, empty: false };
    }

    function submitAbuse(form) {
        var ab = adminUi.abuse;
        if (ab.busy) return;
        var text = String((form.elements.text && form.elements.text.value) || '').trim();
        var answersRaw = String((form.elements.answers && form.elements.answers.value) || '');
        if (!text) { setAdminMsg('Введите текст сообщения или вопроса.', 'bad'); return; }
        if (text.length > 300) { setAdminMsg('Текст: не больше 300 символов.', 'bad'); return; }
        var parsed = parseAbuseAnswers(answersRaw);
        var kind = 'message', opts = null;
        if (!parsed.empty) {
            if (parsed.list.length < 2) { setAdminMsg('Для опроса укажите минимум два ответа через запятую: например, «да, нет».', 'bad'); return; }
            if (parsed.list.length > 6) { setAdminMsg('Для опроса можно не больше 6 ответов.', 'bad'); return; }
            var seen = {};
            for (var i = 0; i < parsed.list.length; i++) {
                if (parsed.list[i].length > 60) { setAdminMsg('Каждый ответ — не длиннее 60 символов.', 'bad'); return; }
                var key = parsed.list[i].toLowerCase();
                if (seen[key]) { setAdminMsg('Ответы не должны повторяться.', 'bad'); return; }
                seen[key] = 1;
            }
            kind = 'poll';
            opts = parsed.list;
        }
        ab.busy = true;
        var btn = byId('clAdminAbuseSubmit');
        if (btn) { btn.disabled = true; btn.textContent = kind === 'poll' ? 'Запускаем опрос…' : 'Отправляем…'; }
        setAdminMsg('', '');
        var args = { p_kind: kind, p_text: text };
        if (opts) args.p_options = opts;
        rpc('admin_abuse_send', args).then(function () {
            ab.busy = false;
            ab.gen++;
            if (btn) { btn.disabled = false; btn.textContent = 'Отправить'; }
            try { form.reset(); } catch (e) { /* ignore */ }
            setAdminMsg(kind === 'poll' ? 'Опрос запущен у всех игроков онлайн.' : 'Сообщение отправлено всем игрокам онлайн.', 'good');
            loadAbuseAdmin();
        }, function (err) {
            ab.busy = false;
            if (btn) { btn.disabled = false; btn.textContent = 'Отправить'; }
            setAdminMsg(rpcErrText(err), 'bad');
        });
    }

    function endAbuse(id) {
        var ab = adminUi.abuse;
        if (ab.busy) return;
        ab.busy = true;
        var args = {};
        if (id) args.p_id = id;
        rpc('admin_abuse_end', args).then(function (data) {
            ab.busy = false;
            ab.gen++;
            var ev = data && data.event ? data.event : null;
            if (ev && ev.kind === 'poll') {
                var opts = Array.isArray(ev.options) ? ev.options : [];
                var cnt = Array.isArray(ev.counts) ? ev.counts : [];
                var parts = [];
                for (var i = 0; i < opts.length; i++) parts.push(opts[i] + ' — ' + ((+cnt[i]) || 0));
                setAdminMsg('Опрос завершён. Голосов: ' + (+ev.total || 0) + (parts.length ? ' (' + parts.join(', ') + ')' : '') + '.', 'good');
            } else if (ev && ev.kind === 'message') {
                setAdminMsg('Сообщение убрано.', 'good');
            } else if (ev && ev.kind === 'grant') {
                setAdminMsg('Объявление о раздаче убрано.', 'good');
            } else {
                setAdminMsg('Уже неактивно.', 'good');
            }
            setAbuseCurrent(null);
            loadAbuseAdmin();
        }, function (err) {
            ab.busy = false;
            setAdminMsg(rpcErrText(err), 'bad');
        });
    }

    function loadPromos() {
        return rpc('admin_list_promos', {}).then(function (rows) {
            adminUi.promos = Array.isArray(rows) ? rows : [];
            var listEl = byId('clAdminPromoList');
            if (listEl) listEl.innerHTML = promoListHtml();
            else if (adminUi.tab === 'promo') renderAdminModal();
        }, function (err) {
            if (!adminUi.promos) adminUi.promos = [];
            setAdminMsg(rpcErrText(err), 'bad');
            var listEl = byId('clAdminPromoList');
            if (listEl) listEl.innerHTML = promoListHtml();
        });
    }
    function loadPlayers() {
        return rpc('admin_list_players', {}).then(function (rows) {
            adminUi.players = Array.isArray(rows) ? rows : [];
            var wrap = byId('clAdminPlayersWrap');
            if (wrap) wrap.innerHTML = playersWrapHtml();
            else if (adminUi.tab === 'players' && adminUi.editPlayer) renderAdminModal();
        }, function (err) {
            if (!adminUi.players) adminUi.players = [];
            setAdminMsg(rpcErrText(err), 'bad');
            var wrap = byId('clAdminPlayersWrap');
            if (wrap) wrap.innerHTML = playersWrapHtml();
        });
    }
    function setAdminTab(tab) {
        if (tab !== 'promo' && tab !== 'players' && tab !== 'self' && tab !== 'abuse') tab = 'promo';
        adminUi.tab = tab;
        adminUi.msg = ''; adminUi.msgKind = '';
        setAdminMsg('', '');
        if (tab === 'abuse') {
            adminUi.abuse = { current: undefined, json: '', loading: false, busy: false, reload: false, gen: (adminUi.abuse.gen || 0) + 1 };
        }
        renderAdminModal();
        if (tab === 'promo') loadPromos();
        else if (tab === 'players') loadPlayers();
        else if (tab === 'abuse') loadAbuseAdmin();
    }
    function adminRefreshTab() {
        if (adminUi.tab === 'players') loadPlayers();
        else if (adminUi.tab === 'promo') loadPromos();
        else if (adminUi.tab === 'abuse') loadAbuseAdmin();
        else renderAdminModal();
    }
    function openAdminModal() {
        if (!doc) return;
        if (!showAdminBtn()) return;
        if (adminUi.opening || isAdminOpen()) return;
        adminUi.opening = true;
        var btn = doc.querySelector('[data-admin-open]');
        var lbl = btn ? btn.querySelector('span') : null;
        function resetBtn() {
            if (btn) btn.disabled = false;
            if (lbl) lbl.textContent = 'Админ-панель';
        }
        if (btn) btn.disabled = true;
        if (lbl) lbl.textContent = 'Проверяем доступ…';
        rpc('is_admin', {}).then(function (ok) {
            adminUi.opening = false;
            resetBtn();
            if (ok !== true) { toast('Нет доступа к админ-панели.', 'bad'); return; }
            closeAuthModal();
            adminUi.tab = 'promo';
            adminUi.msg = ''; adminUi.msgKind = '';
            adminUi.players = null; adminUi.promos = null;
            adminUi.playerQuery = '';
            adminUi.editPlayer = null;
            adminUi.abuse = { current: undefined, json: '', loading: false, busy: false, reload: false, gen: (adminUi.abuse.gen || 0) + 1 };
            renderAdminModal();
            var m = byId('clAdmin');
            if (m) m.hidden = false;
            if (doc.body) doc.body.classList.add('cl-modal-open');
            adminRefreshTab();
        }, function (err) {
            adminUi.opening = false;
            resetBtn();
            toast(rpcErrText(err), 'bad');
        });
    }
    function closeAdminModal() {
        var m = byId('clAdmin');
        if (!m || m.hidden) return;
        m.hidden = true;
        if (!doc || !doc.body) return;
        var a = byId('clAuth'), c = byId('clCredit');
        if (!(a && !a.hidden) && !(c && !c.hidden)) doc.body.classList.remove('cl-modal-open');
    }
    function copyText(text) {
        text = String(text || '');
        if (!text) return;
        function ok() { toast('Скопировано: ' + text, 'good'); }
        function fail() { toast('Не удалось скопировать. Код: ' + text, 'info'); }
        try {
            if (W.navigator && W.navigator.clipboard && W.navigator.clipboard.writeText) {
                W.navigator.clipboard.writeText(text).then(ok, fail);
                return;
            }
        } catch (e) { /* fall through */ }
        try {
            var ta = doc.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            doc.body.appendChild(ta);
            ta.select();
            var done = doc.execCommand && doc.execCommand('copy');
            doc.body.removeChild(ta);
            if (done) ok(); else fail();
        } catch (e2) { fail(); }
    }
    function delPromo(code) {
        if (!code || adminUi.busy) return;
        if (W.confirm && !W.confirm('Удалить промокод ' + code + '? Выданные по нему награды останутся у игроков.')) return;
        adminUi.busy = true;
        rpc('admin_delete_promo', { p_code: code }).then(function () {
            adminUi.busy = false;
            setAdminMsg('Промокод ' + code + ' удалён.', 'good');
            loadPromos();
        }, function (err) {
            adminUi.busy = false;
            setAdminMsg(rpcErrText(err), 'bad');
        });
    }
    function delPlayer(id, label) {
        if (!id || adminUi.busy) return;
        if (W.confirm && !W.confirm('Удалить аккаунт ' + (label || 'игрока') + '? Весь прогресс, баланс и история будут стёрты без возможности восстановления.')) return;
        adminUi.busy = true;
        rpc('admin_delete_player', { p_id: id }).then(function () {
            adminUi.busy = false;
            if (adminUi.players) {
                var out = [];
                for (var i = 0; i < adminUi.players.length; i++) {
                    if (adminUi.players[i].id !== id) out.push(adminUi.players[i]);
                }
                adminUi.players = out;
            }
            setAdminMsg('Аккаунт ' + (label || '') + ' удалён.', 'good');
            if (adminUi.editPlayer === id) {
                adminUi.editPlayer = null;
                if (adminUi.tab === 'players') renderAdminModal();
                return;
            }
            var wrap = byId('clAdminPlayersWrap');
            if (wrap) wrap.innerHTML = playersWrapHtml();
        }, function (err) {
            adminUi.busy = false;
            setAdminMsg(rpcErrText(err), 'bad');
        });
    }
    function submitPromo(form) {
        if (adminUi.busy) return;
        var code = String((form.elements.code && form.elements.code.value) || '').trim().toUpperCase().replace(/\s+/g, '');
        var sRaw = String((form.elements.sapphires && form.elements.sapphires.value) || '').trim().replace(/\s+/g, '').replace(',', '.');
        var lRaw = String((form.elements.luck && form.elements.luck.value) || '').trim().replace(',', '.');
        var uRaw = String((form.elements.uses && form.elements.uses.value) || '').trim();
        var hRaw = String((form.elements.hours && form.elements.hours.value) || '').trim().replace(',', '.');
        var sapphires = sRaw === '' ? 0 : Number(sRaw);
        var luck = lRaw === '' ? 0 : Number(lRaw);
        if (!isFinite(sapphires) || sapphires < 0 || Math.floor(sapphires) !== sapphires) { setAdminMsg('Сапфиры: целое число от 0.', 'bad'); return; }
        if (!isFinite(luck) || luck < 0 || luck > 1000) { setAdminMsg('Удача: число от 0 до 1000.', 'bad'); return; }
        if (sapphires === 0 && luck === 0) { setAdminMsg('Укажите сапфиры или удачу — хотя бы что-то одно.', 'bad'); return; }
        if (code && !/^[A-Z0-9_-]{3,32}$/.test(code)) { setAdminMsg('Код: 3–32 символа, буквы A–Z, цифры, _ и -.', 'bad'); return; }
        if (!code) {
            var abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', r = 'JM';
            for (var i = 0; i < 6; i++) r += abc.charAt(Math.floor(Math.random() * abc.length));
            code = r;
        }
        var uses = null;
        if (uRaw !== '') {
            uses = Number(uRaw);
            if (!isFinite(uses) || Math.floor(uses) !== uses || uses < 1 || uses > 1000000) { setAdminMsg('Активаций: целое от 1 (или пусто — без лимита).', 'bad'); return; }
        }
        var expires = null;
        if (hRaw !== '') {
            var hrs = Number(hRaw);
            if (!isFinite(hrs) || hrs <= 0 || hrs > 87600) { setAdminMsg('Срок: число часов больше 0.', 'bad'); return; }
            expires = new Date(Date.now() + Math.round(hrs * 3600000)).toISOString();
        }
        adminUi.busy = true;
        var btn = byId('clAdminPromoSubmit');
        if (btn) { btn.disabled = true; btn.textContent = 'Создаём…'; }
        setAdminMsg('', '');
        rpc('admin_create_promo', { p_code: code, p_sapphires: sapphires, p_luck: luck, p_uses: uses, p_expires: expires, p_note: null }).then(function (data) {
            adminUi.busy = false;
            var made = (data && data.code) || code;
            if (btn) { btn.disabled = false; btn.textContent = 'Создать промокод'; }
            form.reset();
            setAdminMsg('Промокод ' + made + ' создан. Его можно активировать в личном кабинете.', 'good');
            loadPromos();
        }, function (err) {
            adminUi.busy = false;
            if (btn) { btn.disabled = false; btn.textContent = 'Создать промокод'; }
            setAdminMsg(rpcErrText(err), 'bad');
        });
    }

    function submitPlayerEdit(form) {
        if (adminUi.busy) return;
        var id = adminUi.editPlayer;
        var p = findPlayer(id);
        if (!p) { setAdminMsg('Игрок не найден — обновите список.', 'bad'); return; }
        var bRaw = String((form.elements.balance && form.elements.balance.value) || '').trim().replace(/[\s\u00a0]/g, '').replace(',', '.');
        var lRaw = String((form.elements.luck && form.elements.luck.value) || '').trim().replace(',', '.');
        var bal = Number(bRaw);
        if (bRaw === '' || !isFinite(bal) || bal < 0 || Math.floor(bal) !== bal || bal > 9000000000000000) {
            setAdminMsg('Баланс: целое число от 0.', 'bad');
            return;
        }
        var luck = Number(lRaw);
        if (lRaw === '' || !isFinite(luck) || luck < 0 || luck > 1000) {
            setAdminMsg('Удача: число от 0 до 1000.', 'bad');
            return;
        }
        luck = Math.round(luck * 10) / 10;
        adminUi.busy = true;
        var btn = byId('clAdminPlayerEditSubmit');
        if (btn) { btn.disabled = true; btn.textContent = 'Сохраняем…'; }
        setAdminMsg('', '');
        var s = curSession();
        var isSelf = !!(s && s.user && s.user.id === id);
        rpc('admin_patch_player', { p_id: id, p_balance: bal, p_luck: luck }).then(function () {
            adminUi.busy = false;
            if (btn) { btn.disabled = false; btn.textContent = 'Сохранить'; }
            var name = p.email || 'Гость';
            setAdminMsg('Сохранено: ' + name + ' — баланс ' + fmtInt(bal) + ', удача ' + fmtLuck(luck) + '.', 'good');
            if (isSelf) {
                adminSelfPatch({ setBalance: bal, luck: luck });
                return;
            }
            loadPlayers().then(function () {
                if (adminUi.tab === 'players' && adminUi.editPlayer === id) renderAdminModal();
            });
        }, function (err) {
            adminUi.busy = false;
            if (btn) { btn.disabled = false; btn.textContent = 'Сохранить'; }
            setAdminMsg(rpcErrText(err), 'bad');
        });
    }
    function onAdminSubmit(e) {
        var form = e.target;
        if (!form) return;
        if (form.id === 'clAdminPromoForm') {
            e.preventDefault();
            submitPromo(form);
        } else if (form.id === 'clAdminAbuseForm') {
            e.preventDefault();
            submitAbuse(form);
        } else if (form.id === 'clAdminGrantForm') {
            e.preventDefault();
            submitGrant(form);
        } else if (form.id === 'clAdminPlayerEditForm') {
            e.preventDefault();
            submitPlayerEdit(form);
        } else if (form.id === 'clAdminGiveForm') {
            e.preventDefault();
            var amount = parseAmount(form.elements.amount && form.elements.amount.value);
            if (amount == null) { setAdminMsg('Введите сумму от 1 до 1 000 000 000.', 'bad'); return; }
            adminSelfPatch({ addBalance: amount });
        }
    }
    function onAdminClick(e) {
        var t = e.target;
        if (!t || !t.closest) return;
        if (t.closest('[data-admin-close]')) { closeAdminModal(); return; }
        var tabBtn = t.closest('[data-admin-tab]');
        if (tabBtn) { if (!adminUi.busy) setAdminTab(tabBtn.getAttribute('data-admin-tab')); return; }
        if (t.closest('[data-admin-refresh]')) { setAdminMsg('', ''); loadPlayers(); return; }
        var fxBtn = t.closest('[data-abuse-effect]');
        if (fxBtn) { sendAbuseEffect(fxBtn.getAttribute('data-abuse-effect')); return; }
        if (t.closest('[data-abuse-confetti]')) { sendAbuseEffect('confetti'); return; }
        var abEnd = t.closest('[data-abuse-end]');
        if (abEnd) { endAbuse(parseInt(abEnd.getAttribute('data-abuse-end'), 10)); return; }
        var cp = t.closest('[data-promo-copy]');
        if (cp) { copyText(cp.getAttribute('data-promo-copy')); return; }
        var pd = t.closest('[data-promo-del]');
        if (pd) { delPromo(pd.getAttribute('data-promo-del')); return; }
        var del = t.closest('[data-p-del]');
        if (del) { delPlayer(del.getAttribute('data-p-del'), del.getAttribute('data-p-label')); return; }
        if (t.closest('[data-p-edit-back]')) { adminUi.editPlayer = null; setAdminMsg('', ''); renderAdminModal(); return; }
        var editBtn = t.closest('[data-p-edit]');
        if (editBtn) {
            var pid = editBtn.getAttribute('data-p-edit');
            if (adminUi.players && findPlayer(pid)) {
                adminUi.editPlayer = pid;
                setAdminMsg('', '');
                renderAdminModal();
            }
            return;
        }
        var pGive = t.closest('[data-p-give]');
        if (pGive) {
            var balInput = doc.querySelector('#clAdminPlayerEditForm input[name="balance"]');
            var add = parseInt(pGive.getAttribute('data-p-give'), 10) || 0;
            if (balInput) {
                var cur = Math.floor(Number(String(balInput.value || '').replace(/[\s\u00a0]/g, '').replace(',', '.')));
                if (!isFinite(cur) || cur < 0) cur = 0;
                balInput.value = String(Math.min(9000000000000000, cur + add));
            }
            return;
        }
        var pLuck = t.closest('[data-p-luck]');
        if (pLuck) {
            var luckInput = doc.querySelector('#clAdminPlayerEditForm input[name="luck"]');
            if (luckInput) luckInput.value = pLuck.getAttribute('data-p-luck');
            return;
        }
        var giveBtn = t.closest('[data-self-give]');
        if (giveBtn) { adminSelfPatch({ addBalance: parseInt(giveBtn.getAttribute('data-self-give'), 10) || 0 }); return; }
        var luckBtn = t.closest('[data-self-luck]');
        if (luckBtn) { adminSelfPatch({ luck: parseFloat(luckBtn.getAttribute('data-self-luck')) || 0 }); return; }
        if (t.closest('[data-self-luck-set]')) {
            var li = byId('clAdminLuckInput');
            var lv = parseLuckInput(li && li.value);
            if (lv == null) { setAdminMsg('Удача должна быть числом от 0 до 1000.', 'bad'); return; }
            adminSelfPatch({ luck: lv });
            return;
        }
        if (t.closest('[data-self-clear-credit]')) {
            if (W.confirm && !W.confirm('Списать кредит и снять блокировку?')) return;
            adminSelfPatch({ clearCredit: true });
            return;
        }
        if (t.closest('[data-self-reset-rating]')) {
            if (W.confirm && !W.confirm('Сбросить кредитный рейтинг (оценки 5/2/0) в ноль?')) return;
            adminSelfPatch({ resetRating: true });
            return;
        }
    }

    /* guest nudge: after a couple of played rounds show a clickable hint */
    var hintSaves = 0;
    function guestHintTick() {
        if (!bootDone || isSaved()) return;
        if (lsGet(HINT_KEY)) return;
        hintSaves++;
        if (hintSaves < 2) return;
        lsSet(HINT_KEY, '1');
        showGuestHint();
    }
    function showGuestHint() {
        if (!doc || !doc.body || byId('clAuthHintToast')) return;
        var wrap = byId('clToasts');
        if (!wrap) {
            wrap = doc.createElement('div');
            wrap.id = 'clToasts';
            wrap.className = 'cl-toasts';
            doc.body.appendChild(wrap);
        }
        var el = doc.createElement('div');
        el.id = 'clAuthHintToast';
        el.className = 'cl-toast info cl-auth-hint';
        el.textContent = 'Вы играете как гость. Нажмите, чтобы сохранить баланс и аккаунт.';
        el.addEventListener('click', function () {
            if (el.parentNode) el.parentNode.removeChild(el);
            openAuthModal();
        });
        wrap.appendChild(el);
        W.setTimeout(function () {
            el.classList.add('out');
            W.setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 450);
        }, 9000);
    }

    /* ------------------------------------------------------------------ *
     *  Events + init
     * ------------------------------------------------------------------ */

    W.addEventListener('pagehide', function () {
        if (bootDone && lsGet(DIRTY_KEY)) syncNow(true);
    });
    if (doc) {
        doc.addEventListener('visibilitychange', function () {
            if (doc.visibilityState === 'hidden') {
                if (bootDone && lsGet(DIRTY_KEY)) syncNow(true);
            } else if (bootDone) {
                abuseTick();
                adminRevTick();
                if (isAdminOpen() && adminUi.tab === 'abuse') loadAbuseAdmin();
            }
        });
        doc.addEventListener('keydown', function (e) {
            if (e.key !== 'Escape') return;
            if (isAdminOpen()) { closeAdminModal(); return; }
            if (isAuthOpen() && !authUi.busy) closeAuthModal();
        });
        doc.addEventListener('click', function (e) {
            var t = e.target;
            if (!t || !t.closest) return;
            if (t.closest('[data-auth-open]')) { e.preventDefault(); openAuthModal(); }
        });
    }
    W.addEventListener('online', function () {
        if (!bootDone) { if (retryTimer) { W.clearTimeout(retryTimer); retryTimer = 0; } boot(); }
        else if (lsGet(DIRTY_KEY)) scheduleSync(300);
    });
    W.setInterval(function () {
        if (bootDone && !syncing && !syncTimer && lsGet(DIRTY_KEY) && curSession() && !loggingOut) syncNow(false);
    }, 4000);
    W.setInterval(function () {
        if (!bootDone || loggingOut || !curSession()) return;
        if (doc && doc.visibilityState === 'hidden') return;
        abuseTick();
    }, ABUSE_POLL_MS);
    W.setInterval(function () {
        if (!bootDone || loggingOut) return;
        if (isAdminOpen() && adminUi.tab === 'abuse' && !adminUi.abuse.busy) loadAbuseAdmin();
    }, 2000);
    W.setInterval(function () {
        if (!bootDone || loggingOut || remoteLock) return;
        adminRevTick();
    }, 5000);

    function init() {
        injectUI();
        boot();
    }
    if (doc) {
        if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', init);
        else W.setTimeout(init, 0);
    }

    // Debug / test surface
    W.__JMCloud = {
        isSaved: isSaved,
        isAdminEmail: isAdminEmail,
        refreshToken: function () { return validSession(true); },
        syncNow: function () { syncNow(false); },
        redeemPromo: redeemPromo,
        adminState: function () {
            return { tab: adminUi.tab, msg: adminUi.msg, msgKind: adminUi.msgKind, players: adminUi.players, promos: adminUi.promos, abuse: adminUi.abuse.current };
        },
        abuseState: function () {
            return { msgId: abuseUi.msgId, poll: abuseUi.poll, confettiSeen: abuseUi.confettiSeen, failCount: abuseUi.failCount, grantSyncId: abuseUi.grantSyncId };
        },
        abuseTick: abuseTick,
        handleAbuse: handleAbuse,
        fireConfetti: fireConfetti,
        fireEffect: fireEffect,
        firePrank: firePrank,
        fireScreamer: fireScreamer,
        playScreamerSound: playScreamerSound,
        parseGrantAmount: parseGrantAmount,
        adminRevTick: adminRevTick,
        state: function () { return { session: curSession(), bootDone: bootDone, dirty: lsGet(DIRTY_KEY) }; }
    };
})();
