(function () {
    'use strict';

    var G = window.JMG, C = window.JMGame;
    if (!G || !C) return;
    var $ = function (id) { return document.getElementById(id); };
    var colsEl = $('pgCols'), world = $('pgWorld'), viewport = $('pgViewport'), pigEl = $('pgPig'), boomEl = $('pgBoom');
    var go = $('whGo'), stage = $('pgStage'), modeBox = $('pgModes');
    var beatEl = $('pgBeat'), beatTxt = $('pgBeatTxt'), beatBar = $('pgBeatBar');
    var modes = C.modes || {};

    var reduce = false;
    try { reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { }

    // Rhythm mirrors local-api.js: 500 ms cycles aligned to Unix time; the first 300 ms is
    // the active window (carts burst out on random lanes, the pig may jump), the rest is
    // the wait phase (nothing moves, a tap is queued for the next window).
    var TICK = 500, WINDOW = 300, OFF_MAX = 40, TRAVEL = 130, LINGER = 90;
    var SALT_RAID = 0x27d4eb2f, SALT_OFF = 0x165667b1;
    var ambientSeed = ((Date.now() ^ 0x9e3779b9) >>> 0) || 1;

    var mode = 3;
    if (C.current && C.current.param && modes[C.current.param]) mode = +C.current.param;
    else if (C.param && modes[C.param]) mode = +C.param;
    if (!modes[mode]) { for (var mk in modes) { if (Object.prototype.hasOwnProperty.call(modes, mk)) { mode = +mk; break; } } }

    var game = null, busy = false, actionSeq = 0;
    var pending = null; // queued or running jump: { seq, res, from, col, lost, saved, at, land, hop, timer }
    var shownCol = 0;   // column the pig visually stands on (lags behind server step while queued)
    var nodeByCol = [], cartRefs = [];
    var pig = { x: 0, y: 0, col: 0 };
    var pigAnim = null;
    var geo = { laneH: 0, hatchH: 0, cartH: 0, pigW: 0, pigH: 0, worldW: 0, viewW: 0, colW: 80, jumpH: 56 };
    var mouseJumpAt = 0, resizeT = 0, lastBlockCol = -1, lastBeatOn = null;

    function modeOf(p) {
        return modes[p] || modes[3] || { name: '', land: 150, travel: 130, raid: 420, mult: [100] };
    }
    function live() { return !!(game && game.status === 'live'); }
    function curBet() { return Math.max(Number(C.min) || 0, G.bet()); }
    function now() { return Date.now(); }
    function tr(p) {
        return 'translate3d(' + (Math.round(p.x * 10) / 10) + 'px,' + (Math.round(p.y * 10) / 10) + 'px,0)';
    }
    function errText(e) {
        if (e && e.message && !(e instanceof TypeError) && !(e instanceof SyntaxError)) return e.message;
        return 'Нет связи с сайтом. Проверьте баланс и попробуйте ещё раз';
    }
    function winMs() { return (game && game.window) || WINDOW; }
    function tickMs() { return (game && game.tick) || TICK; }
    function jumpMs() { return (game && game.land) || modeOf(mode).land || 150; }
    function travelMs() { return (game && game.travel) || TRAVEL; }

    // Must match pigRaidAt / pigOffAt in local-api.js: the client draws exactly the carts
    // the server used to judge the jump.
    function hash32(x) {
        x = x >>> 0;
        x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
        x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
        return (x ^ (x >>> 16)) >>> 0;
    }
    function pigHash(seed, c, k, salt) {
        return hash32((seed ^ Math.imul(c, 0x9e3779b1) ^ Math.imul(k >>> 0, 0x85ebca6b) ^ salt) >>> 0);
    }
    function raidAt(seed, c, k, raid) { return (pigHash(seed, c, k, SALT_RAID) % 1000) < raid; }
    function offAt(seed, c, k, offMax) { return pigHash(seed, c, k, SALT_OFF) % (offMax || OFF_MAX); }

    // ---------- board layout ----------
    function stateClasses(c) {
        if (!game) return '';
        var cls = [];
        if (game.status === 'live') {
            var vc = shownCol;
            if (c <= vc) cls.push('passed');
            if (c === vc && vc > 0) cls.push('current');
            if (c === vc + 1) cls.push('next');
        } else if (game.status === 'paid') {
            if (c <= game.step) cls.push('passed');
        } else if (game.status === 'lost') {
            var lostAt = game.lostAt || game.step || 1;
            if (c < lostAt) cls.push('passed');
            if (c === lostAt) cls.push('lost');
        }
        return cls.join(' ');
    }

    // The lane under the pig gets her block and never carries carts. While a jump is
    // queued she still blocks the old lane; in the air / after landing the block is on
    // the new lane (or gone when the cart already smashed her).
    function blockCol() {
        if (pending) {
            if (!pending.hop) return pending.from;
            return pending.lost ? 0 : pending.col;
        }
        if (live()) return game.step;
        if (game && game.status === 'paid') return game.step;
        return 0;
    }

    function applyBlock() {
        var b = blockCol();
        if (b === lastBlockCol) return;
        lastBlockCol = b;
        for (var i = 0; i < cartRefs.length; i++) {
            var nd = nodeByCol[i + 1];
            if (nd) nd.classList.toggle('blocked', i + 1 === b);
        }
    }

    function updateBoardClasses() {
        var maxC = game ? game.max : modeOf(mode).mult.length;
        for (var c = 1; c <= maxC; c++) {
            var nd = nodeByCol[c];
            if (!nd) continue;
            var cls = stateClasses(c);
            nd.className = 'pg-col' + (cls ? ' ' + cls : '');
        }
        lastBlockCol = -1;
        applyBlock();
        updateDanger(now());
    }

    function buildCols() {
        pigEl.hidden = false;
        var m = game ? modeOf(game.param) : modeOf(mode);
        var mults = game ? game.mult : m.mult;
        var bet = game ? game.bet : curBet();
        var html = '<div class="pg-col pg-walk" data-c="0">' +
            '<span class="pg-well pg-ghost"></span>' +
            '<span class="pg-pay pg-ghost"><b>0</b></span>' +
            '<div class="pg-lane pg-ghost"></div>' +
            '<span class="pg-hatch start"></span>' +
            '<span class="pg-mult pg-ghost">×0</span>' +
            '</div>';
        for (var c = 1; c <= mults.length; c++) {
            var cls = stateClasses(c), payout = Math.floor(bet * mults[c - 1] / 100), txt = G.fmt(payout);
            html += '<div class="pg-col' + (cls ? ' ' + cls : '') + '" data-c="' + c + '">' +
                '<span class="pg-well"><img src="../assets/img/mc/sapphire.png" alt=""></span>' +
                '<span class="pg-pay' + (txt.length >= 6 ? ' long' : '') + '"><img src="../assets/img/mc/sapphire.png" alt=""><b>' + txt + '</b></span>' +
                '<div class="pg-lane"><span class="pg-cart"><i></i></span><span class="pg-block"><i></i></span></div>' +
                '<span class="pg-hatch"></span>' +
                '<span class="pg-mult">' + G.mult(mults[c - 1]) + '</span>' +
                '</div>';
        }
        colsEl.innerHTML = html;
        nodeByCol = [];
        cartRefs = [];
        var nodes = colsEl.querySelectorAll('.pg-col');
        for (var i = 0; i < nodes.length; i++) {
            var nd = nodes[i], cn = +nd.dataset.c;
            nodeByCol[cn] = nd;
            if (cn >= 1) cartRefs.push({ cart: nd.querySelector('.pg-cart'), shown: false });
        }
        lastBlockCol = -1;
        measure();
        paintModes();
        applyBlock();
        updateDanger(now());
    }

    function measure() {
        var c1 = nodeByCol[1];
        geo.viewW = viewport ? (viewport.clientWidth || 0) : 0;
        if (!c1) { geo.worldW = 0; return; }
        var lane = c1.querySelector('.pg-lane'), hatch = c1.querySelector('.pg-hatch'), cart = c1.querySelector('.pg-cart');
        geo.laneH = lane.offsetHeight;
        geo.hatchH = hatch.offsetHeight;
        geo.cartH = cart.offsetHeight || 29;
        geo.pigW = pigEl.offsetWidth;
        geo.pigH = pigEl.offsetHeight;
        geo.worldW = colsEl.offsetWidth || colsEl.scrollWidth || 0;
        geo.colW = c1.offsetWidth || 80;
        geo.jumpH = Math.max(42, Math.min(74, geo.colW * 0.78));
    }

    function hatchPoint(c) {
        var col = nodeByCol[c];
        if (!col) return { x: 0, y: 0 };
        var h = col.querySelector('.pg-hatch');
        return { x: col.offsetLeft + h.offsetLeft + h.offsetWidth / 2, y: col.offsetTop + h.offsetTop + h.offsetHeight * 0.7 };
    }
    function pigPosFor(c) {
        var p = hatchPoint(c);
        return { x: p.x - geo.pigW / 2, y: p.y - geo.pigH + Math.max(2, geo.pigH * 0.04) };
    }

    function stopPigAnim() {
        if (pigAnim) { try { pigAnim.cancel(); } catch (e) { } pigAnim = null; }
    }

    function placePigAt(c, animate, ms) {
        if (c == null) c = 0;
        var dest = pigPosFor(c), from = { x: pig.x, y: pig.y };
        var dur = Math.max(60, Number(ms) || jumpMs());
        pigEl.hidden = false;
        if (!animate || reduce) {
            stopPigAnim();
            pig.col = c; pig.x = dest.x; pig.y = dest.y;
            pigEl.style.transform = tr(dest);
            pigEl.classList.remove('walk');
            return;
        }
        pig.col = c; pig.x = dest.x; pig.y = dest.y;
        var h = geo.jumpH, dx = dest.x - from.x, baseY = Math.min(from.y, dest.y);
        var frames = [
            { transform: tr(from) },
            { transform: tr({ x: from.x + dx * 0.3, y: baseY - h * 0.72 }), offset: 0.3 },
            { transform: tr({ x: from.x + dx * 0.5, y: baseY - h }), offset: 0.5 },
            { transform: tr({ x: from.x + dx * 0.7, y: baseY - h * 0.72 }), offset: 0.7 },
            { transform: tr(dest) }
        ];
        stopPigAnim();
        pigEl.style.transform = tr(dest);
        pigEl.classList.remove('walk');
        if (!reduce) {
            void pigEl.offsetWidth;
            pigEl.classList.add('walk');
            if (pigEl.animate) {
                try { pigAnim = pigEl.animate(frames, { duration: dur, easing: 'linear' }); } catch (e) { pigAnim = null; }
            }
        }
        clearTimeout(placePigAt._t);
        placePigAt._t = setTimeout(function () { pigEl.classList.remove('walk'); }, dur + 15);
    }

    function focusCamera(instant) {
        var targetX = 0, ratio = geo.viewW < 540 ? 0.32 : 0.4;
        if (live() || (game && game.status === 'paid')) {
            var c = pig.col || game.step || 0;
            var center = c ? hatchPoint(c).x : (hatchPoint(0).x + geo.colW * 0.6);
            targetX = center - geo.viewW * ratio;
        } else if (game && game.status === 'lost') {
            var lc = game.lostAt || game.step || 1;
            targetX = hatchPoint(lc).x - geo.viewW * (geo.viewW < 540 ? 0.45 : 0.5);
        }
        var maxX = Math.max(0, geo.worldW - geo.viewW);
        targetX = Math.max(0, Math.min(maxX, targetX));
        var t = 'translate3d(' + (-Math.round(targetX)) + 'px,0,0)';
        if (instant) {
            world.style.transition = 'none';
            world.style.transform = t;
            void world.offsetWidth;
            world.style.transition = '';
        } else world.style.transform = t;
    }

    // ---------- side controls & messages ----------
    function paintModes() {
        if (!modeBox) return;
        var btns = modeBox.querySelectorAll('button');
        for (var i = 0; i < btns.length; i++) {
            btns[i].disabled = busy || live();
            btns[i].setAttribute('aria-pressed', +btns[i].dataset.mode === mode ? 'true' : 'false');
        }
    }

    function setButtons() {
        if (go) {
            if (live()) {
                var has = game.step > 0 && !pending;
                go.classList.toggle('cash', game.step > 0);
                go.textContent = 'Забрать ' + G.fmt(game.potential || 0);
                go.disabled = busy || !has;
            } else {
                go.classList.remove('cash');
                go.innerHTML = 'Играть за <span id="whCost">' + G.fmt(curBet()) + '</span>';
                go.disabled = busy || !C.alive;
            }
        }
        G.lockBet(busy || live());
        paintModes();
    }

    function liveHint(saved) {
        if (!live()) return '';
        var base = game.step > 0
            ? 'Можно забрать ' + G.fmt(game.potential) + ' или прыгнуть дальше — тап в окне ХОД'
            : 'Тапните в окне ХОД — свинка прыгнет на первый колодец';
        return saved ? 'Удача спасла свинку! ' + base : base;
    }

    function flashSaved() {
        pigEl.classList.remove('saved');
        void pigEl.offsetWidth;
        pigEl.classList.add('saved');
        clearTimeout(flashSaved._t);
        flashSaved._t = setTimeout(function () { pigEl.classList.remove('saved'); }, 950);
    }
    function saveSound() {
        G.note(920, 0, .1, .13);
        G.note(1220, .07, .16, .13);
    }

    function showBoom(c) {
        var p = hatchPoint(c);
        clearTimeout(showBoom._t);
        boomEl.hidden = true;
        boomEl.classList.remove('go');
        boomEl.style.transform = 'translate3d(' + Math.round(p.x) + 'px,' + Math.round(p.y) + 'px,0)';
        void boomEl.offsetWidth;
        boomEl.hidden = false;
        boomEl.classList.add('go');
        stage.classList.remove('shake');
        void stage.offsetWidth;
        stage.classList.add('shake');
        showBoom._t = setTimeout(function () {
            boomEl.hidden = true;
            boomEl.classList.remove('go');
            stage.classList.remove('shake');
        }, 650);
    }

    function finish(g, opts) {
        G.setBalance(g.balance);
        G.history(g);
        if (g.status === 'paid') {
            G.win();
            G.say(((opts && opts.final) ? 'Свинка на финише! ' : '') + 'Выигрыш ' + G.fmt(g.payout) + ', множитель ' + G.mult(g.multiplier), 'good');
        } else {
            G.boom();
            G.say('Вагонетка с ТНТ! Ставка ' + G.fmt(g.bet) + ' ушла в пул', 'bad');
        }
    }

    function preview(showHint) {
        if (busy || live()) { setButtons(); return; }
        if (pending) clearTimeout(pending.timer);
        pending = null; game = null; shownCol = 0;
        pigEl.classList.remove('waiting');
        buildCols();
        placePigAt(0, false);
        pigEl.hidden = false;
        clearTimeout(showBoom._t);
        boomEl.hidden = true; boomEl.classList.remove('go');
        stage.classList.remove('shake');
        focusCamera(true);
        setButtons();
        if (showHint) G.say('Свинка ждёт на старте. Нажмите «Играть за ' + G.fmt(curBet()) + '»', '');
    }

    // ---------- actions ----------
    async function start() {
        if (busy || live() || !C.alive) return;
        G.wake();
        var bet = G.takeBet();
        if (!bet) return;
        var seq = ++actionSeq;
        busy = true;
        setButtons();
        if (go) { go.disabled = true; go.textContent = 'Начинаем…'; }
        G.say('Отправляем ставку на сервер…');
        try {
            var res = await G.sure({ action: 'bet', bet: bet, param: mode });
            if (seq !== actionSeq) return;
            if (!res || !res.status) throw new Error((res && res.error) || 'Не получилось начать игру');
            game = res;
            if (modes[res.param]) mode = +res.param;
            if (G.input) G.input.value = res.bet;
            G.setBalance(res.balance);
            busy = false;
            pending = null; shownCol = game.step || 0;
            buildCols();
            placePigAt(game.step > 0 ? game.step : 0, false);
            pigEl.hidden = false;
            focusCamera(true);
            G.say(liveHint(false), '');
            setButtons();
            if (document.activeElement && document.activeElement.blur) {
                try { document.activeElement.blur(); } catch (e) { }
            }
        } catch (e) {
            if (seq !== actionSeq) return;
            game = null; busy = false;
            preview(false);
            G.say(errText(e), 'bad');
        }
    }

    async function jump() {
        if (!live() || busy) return;
        if (game.step >= game.max) return;
        G.wake();
        var prev = game, from = game.step, target = from + 1, id = game.id, seq = ++actionSeq;
        if (target > game.max) target = game.max;
        var tapAt = now();
        busy = true;
        setButtons();
        G.note(540, 0, .08, .11);
        G.note(760, .045, .09, .09);
        try {
            var res = await G.sure({ action: 'jump', id: id });
            if (seq !== actionSeq) return;
            if (!res || !res.status) throw new Error((res && res.error) || 'Не получилось прыгнуть');
            G.setBalance(res.balance);
            if (res.status === 'live' && res.step === prev.step) {
                // The server ignored the tap (a jump for this window was already booked).
                game = res; busy = false; pending = null;
                updateBoardClasses();
                setButtons();
                G.say(liveHint(false), '');
                return;
            }
            var saved = (res.saves || 0) > (prev.saves || 0);
            var at = Number(res.jumpAt) || tapAt;
            var land = Number(res.land) || jumpMs();
            pending = { seq: seq, res: res, from: from, col: target, lost: res.status === 'lost', saved: saved, at: at, land: land, hop: false, timer: 0 };
            var wait = Math.max(0, at - now());
            if (wait > 12) {
                // The wait phase: the pig stands with her block and jumps when the window opens.
                pigEl.classList.add('waiting');
                G.say('Ждём окно ХОД… свинка прыгнет, когда можно ходить', '');
            }
            updateBoardClasses();
            setButtons();
            if (wait > 12) {
                pending.timer = setTimeout(function () {
                    if (seq === actionSeq && pending && pending.seq === seq && !pending.hop) startHop();
                }, wait);
            } else {
                startHop();
            }
        } catch (e) {
            if (seq !== actionSeq) return;
            busy = false; pending = null;
            game = prev;
            updateBoardClasses();
            setButtons();
            G.say(errText(e), 'bad');
        }
    }

    function startHop() {
        if (!pending || pending.hop) return;
        var p = pending;
        p.hop = true;
        clearTimeout(p.timer);
        pigEl.classList.remove('waiting');
        shownCol = p.col;
        updateBoardClasses();
        placePigAt(p.col, true, p.land);
        focusCamera(false);
        p.timer = setTimeout(function () {
            if (p.seq === actionSeq && pending === p) landHop();
        }, Math.max(0, p.land));
    }

    function landHop() {
        var p = pending;
        if (!p) return;
        pending = null;
        game = p.res;
        busy = false;
        shownCol = game.step || 0;
        if (game.status === 'paid') {
            buildCols();
            placePigAt(game.step, false);
            pigEl.hidden = false;
            focusCamera(true);
            finish(game, { final: true });
            setButtons();
        } else if (game.status === 'lost') {
            var lc = game.lostAt || p.col;
            buildCols();
            placePigAt(lc, false);
            pigEl.hidden = false;
            focusCamera(true);
            showBoom(lc);
            pigEl.hidden = true;
            finish(game, {});
            setButtons();
        } else {
            buildCols();
            placePigAt(game.step, false);
            pigEl.hidden = false;
            focusCamera(false);
            if (p.saved) { flashSaved(); saveSound(); }
            G.say(p.saved ? 'Удача спасла свинку! ' + liveHint(false) : liveHint(false), p.saved ? 'good' : '');
            setButtons();
        }
    }

    async function cash() {
        if (!live() || busy || game.step < 1) return;
        G.wake();
        var id = game.id, seq = ++actionSeq;
        busy = true;
        setButtons();
        try {
            var res = await G.sure({ action: 'cash', id: id });
            if (seq !== actionSeq) return;
            if (!res || !res.status) throw new Error((res && res.error) || 'Не получилось забрать выигрыш');
            G.setBalance(res.balance);
            if (res.status === 'live') {
                game = res;
                busy = false; shownCol = game.step;
                updateBoardClasses();
                setButtons();
                G.say(liveHint(false), '');
                return;
            }
            game = res;
            busy = false; pending = null;
            pigEl.classList.remove('waiting');
            shownCol = res.step || 0;
            buildCols();
            if (res.status === 'paid') {
                placePigAt(res.step, false);
                pigEl.hidden = false;
                focusCamera(true);
                finish(res, {});
            } else {
                var lc = res.lostAt || res.step || 1;
                placePigAt(lc, false);
                pigEl.hidden = false;
                focusCamera(true);
                showBoom(lc);
                pigEl.hidden = true;
                finish(res, {});
            }
            setButtons();
        } catch (e) {
            if (seq !== actionSeq) return;
            busy = false;
            setButtons();
            G.say(errText(e), 'bad');
        }
    }

    // ---------- rhythm: beat indicator, carts, danger ring ----------
    function updateBeat(t) {
        if (!beatEl) return;
        var tk = tickMs(), ph = ((t % tk) + tk) % tk;
        var on = ph < winMs();
        if (on !== lastBeatOn) {
            lastBeatOn = on;
            beatEl.classList.toggle('on', on);
            if (beatTxt) beatTxt.textContent = on ? 'ХОД' : 'ЖДЁМ ОКНО';
        }
        if (beatBar) beatBar.style.width = (Math.round(Math.max(0, Math.min(1, ph / tk)) * 1000) / 10) + '%';
    }

    function sceneInfo() {
        if (live()) {
            return { seed: game.seed >>> 0, raid: game.raid, offMax: game.offMax || OFF_MAX, travel: game.travel || TRAVEL, blocked: blockCol() };
        }
        var m = modeOf((game && game.param) || mode);
        return { seed: ambientSeed, raid: m.raid, offMax: OFF_MAX, travel: m.travel || TRAVEL, blocked: blockCol() };
    }

    function setCart(ref, vis, y, op, scale) {
        if (!vis) {
            if (ref.shown) { ref.cart.style.visibility = 'hidden'; ref.shown = false; }
            return;
        }
        ref.cart.style.transform = 'translate3d(0,' + (Math.round(y * 10) / 10) + 'px,0)' +
            (scale && scale < 0.999 ? ' scale(' + (Math.round(scale * 100) / 100) + ')' : '');
        ref.cart.style.opacity = op >= 0.999 ? '' : String(Math.max(0, Math.round(op * 100) / 100));
        if (!ref.shown) { ref.cart.style.visibility = 'visible'; ref.shown = true; }
    }

    function burst(x) { x = Math.max(0, Math.min(1, x)); return 1 - (1 - x) * (1 - x); }

    function updateCarts(t) {
        if (!cartRefs.length) return;
        var tk = tickMs(), w = winMs(), k = Math.floor(t / tk), ph = t - k * tk;
        var info = sceneInfo();
        var laneH = geo.laneH, cartH = geo.cartH || 29, hatchH = geo.hatchH || 53;
        var travel = info.travel, linger = LINGER;
        var arriveY = laneH - cartH * 0.35, exitY = laneH + hatchH * 0.6;
        var killer = pending && pending.lost ? pending : null;
        var hitAt = killer && killer.hop ? killer.at + killer.land : 0;
        for (var i = 0; i < cartRefs.length; i++) {
            var ref = cartRefs[i], c = i + 1;
            if (killer && c === killer.col) {
                // The cart that kills the pig is timed to slam the platform exactly at landing.
                var uk = killer.hop ? t - (hitAt - travel) : -1;
                if (uk >= 0 && uk <= travel + linger) {
                    if (uk <= travel) {
                        setCart(ref, true, -cartH + (arriveY + cartH) * burst(uk / travel), 1, 0.72 + 0.28 * Math.min(1, uk / 25));
                    } else {
                        var vk = Math.min(1, (uk - travel) / linger);
                        setCart(ref, true, arriveY + vk * (exitY - arriveY) * 0.5, 1 - vk, 1);
                    }
                } else setCart(ref, false);
                continue;
            }
            if (ph >= w || c === info.blocked || !raidAt(info.seed, c, k, info.raid)) { setCart(ref, false); continue; }
            var s = k * tk + offAt(info.seed, c, k, info.offMax);
            var u = t - s;
            if (u < 0 || u > travel + linger) { setCart(ref, false); continue; }
            if (u <= travel) {
                // Sharp burst out of the pipe: fast at the start, pops in over ~25 ms.
                setCart(ref, true, -cartH + (arriveY + cartH) * burst(u / travel), 1, 0.72 + 0.28 * Math.min(1, u / 25));
            } else {
                var v = Math.min(1, (u - travel) / linger);
                setCart(ref, true, arriveY + v * (exitY - arriveY), 1 - v, 1);
            }
        }
    }

    // Next lane's ring turns red while that lane is raided in the current window.
    function updateDanger(t) {
        if (!nodeByCol[1]) return;
        var dangerCol = 0;
        if (live() && !pending) {
            var next = shownCol + 1;
            if (next <= game.max) {
                var tk = tickMs(), k = Math.floor(t / tk), ph = t - k * tk;
                if (ph < winMs() && next !== blockCol() && raidAt(game.seed, next, k, game.raid)) dangerCol = next;
            }
        }
        for (var i = 0; i < cartRefs.length; i++) {
            var nd = nodeByCol[i + 1];
            if (!nd) continue;
            var d = i + 1 === dangerCol;
            if (nd.classList.contains('danger') !== d) nd.classList.toggle('danger', d);
        }
    }

    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(function () { fn(Date.now()); }, 40); };
    function frame() {
        var t = now();
        try {
            updateBeat(t);
            updateCarts(t);
            updateDanger(t);
        } catch (e) { /* keep the animation loop alive */ }
        raf(frame);
    }

    // ---------- responsive relayout ----------
    function onResize() {
        if (!nodeByCol[1]) return;
        measure();
        if (busy) return; // don't snap the pig while a jump/action is animating
        if (live() || (game && game.status === 'paid')) {
            var c = game.step || 0;
            shownCol = c;
            placePigAt(c, false);
            pigEl.hidden = false;
            focusCamera(true);
        } else if (game && game.status === 'lost') {
            focusCamera(true);
        } else {
            shownCol = 0;
            placePigAt(0, false);
            pigEl.hidden = false;
            focusCamera(true);
        }
        lastBlockCol = -1;
        applyBlock();
    }
    window.addEventListener('resize', function () {
        clearTimeout(resizeT);
        resizeT = setTimeout(onResize, 80);
    });
    if (window.ResizeObserver) {
        try {
            new ResizeObserver(function () {
                clearTimeout(resizeT);
                resizeT = setTimeout(onResize, 60);
            }).observe(viewport);
        } catch (e) { /* ignore */ }
    }

    // ---------- input ----------
    function ignoredTarget(t) {
        if (!t || !t.closest) return false;
        return !!t.closest('button, a, input, textarea, select, label, summary, [contenteditable="true"], [role="button"], .cl-modal, .cl-toast, .cl-abuse-msg, .cl-abuse-poll, [data-nojump]');
    }

    document.addEventListener('pointerdown', function (e) {
        if (e.pointerType && e.pointerType !== 'mouse') return;
        if (e.button && e.button !== 0) return;
        if (!live() || busy) return;
        if (ignoredTarget(e.target)) return;
        mouseJumpAt = now();
        jump();
    });
    document.addEventListener('click', function (e) {
        if (now() - mouseJumpAt < 550) { mouseJumpAt = 0; return; }
        if (!live() || busy) return;
        if (ignoredTarget(e.target)) return;
        jump();
    });
    document.addEventListener('keydown', function (e) {
        if (e.code !== 'Space' && e.key !== ' ' && e.key !== 'Spacebar') return;
        if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
        if (ignoredTarget(e.target)) return;
        if (!live() || busy) return;
        e.preventDefault();
        jump();
    });

    if (modeBox) modeBox.addEventListener('click', function (e) {
        var b = e.target && e.target.closest ? e.target.closest('button[data-mode]') : null;
        if (!b || b.disabled || busy || live()) return;
        var m = +b.dataset.mode;
        if (!modes[m]) return;
        mode = m;
        preview(true);
    });
    if (go) go.addEventListener('click', function () {
        if (busy) return;
        G.wake();
        if (live()) { cash(); return; }
        if (!C.alive) return;
        start();
    });

    // ---------- boot ----------
    if (C.current && C.current.status === 'live') {
        game = C.current;
        if (modes[game.param]) mode = +game.param;
        if (G.input) G.input.value = game.bet;
        shownCol = game.step || 0;
        buildCols();
        placePigAt(game.step || 0, false);
        pigEl.hidden = false;
        focusCamera(true);
        G.say(liveHint(false), '');
    } else {
        game = null; shownCol = 0;
        buildCols();
        placePigAt(0, false);
        focusCamera(true);
    }
    G.onBet(function () {
        if (busy || live()) return;
        preview(true);
    });
    setButtons();
    frame();
})();
