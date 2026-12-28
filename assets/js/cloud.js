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
        if (syncTimer || loggingOut) return;
        syncTimer = W.setTimeout(function () { syncTimer = 0; syncNow(false); }, ms || 1200);
    }
    function syncNow(keepalive) {
        if (loggingOut) return;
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
                    if (ok) clearDirtyIf(String(st.savedAt || ''));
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
     *  UI
     * ------------------------------------------------------------------ */

    var ICO_USER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21a8 8 0 0 0-16 0"/><circle cx="12" cy="8" r="4"/></svg>';
    var ICO_LOCK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/><circle cx="12" cy="15.5" r="1.3" fill="currentColor" stroke="none"/></svg>';
    var ICO_EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
    var ICO_EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/><path d="m4 4 16 16"/></svg>';
    var ICO_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
    var ICO_CLOUD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 9.5a4 4 0 0 1 .5 8H7Z"/><path d="m9 13.5 2 2 4-4"/></svg>';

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
            if (t.closest('[data-auth-logout]')) {
                if (authUi.busy) return;
                if (W.confirm && !W.confirm('Выйти из аккаунта? Гостевой прогресс на этом устройстве начнётся заново.')) return;
                authUi.busy = true;
                doLogout();
                return;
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
        return '<div class="cl-auth-profile">' +
            '<div class="cl-auth-ava">' + ch + '</div>' +
            '<div class="cl-auth-badge ok"><i></i>Аккаунт сохранён</div>' +
            '<span class="cl-modal-title" id="clAuthTitle">Личный кабинет</span>' +
            '<p class="cl-modal-sub">Вы вошли как <b id="clAuthEmail" class="cl-auth-email"></b></p>' +
            '<div class="cl-auth-cloud">' + ICO_CLOUD + '<span>Баланс, кредиты и история игр синхронизируются с облаком и доступны с любого устройства.</span></div>' +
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
    }
    function closeAuthModal() {
        var m = byId('clAuth');
        if (!m || m.hidden) return;
        if (authUi.busy && authUi.view === 'form' && !isSaved()) {
            // don't close silently while a request is in flight
            return;
        }
        m.hidden = true;
        var credit = byId('clCredit');
        if (!credit || credit.hidden) doc.body.classList.remove('cl-modal-open');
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
            if (doc.visibilityState === 'hidden' && bootDone && lsGet(DIRTY_KEY)) syncNow(true);
        });
        doc.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && isAuthOpen() && !authUi.busy) closeAuthModal();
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
        refreshToken: function () { return validSession(true); },
        syncNow: function () { syncNow(false); },
        state: function () { return { session: curSession(), bootDone: bootDone, dirty: lsGet(DIRTY_KEY) }; }
    };
})();
