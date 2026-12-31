(function () {
    'use strict';

    var G = window.JMG, C = window.JMGame;
    if (!G || !C) return;
    var $ = function (id) { return document.getElementById(id); };
    var colsEl = $('pgCols'), world = $('pgWorld'), viewport = $('pgViewport'), pigEl = $('pgPig'), boomEl = $('pgBoom');
    var go = $('whGo'), stage = $('pgStage'), modeBox = $('pgModes');
    var modes = C.modes || {};

    var reduce = false;
    try { reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { }
    var JUMP_MS = reduce ? 110 : 280;
    var LOCK_MS = 330;

    var mode = 3;
    if (C.current && C.current.param && modes[C.current.param]) mode = +C.current.param;
    else if (C.param && modes[C.param]) mode = +C.param;
    if (!modes[mode]) { for (var mk in modes) { if (Object.prototype.hasOwnProperty.call(modes, mk)) { mode = +mk; break; } } }

    var game = null, busy = false, settling = false, lastSettleTry = 0, actionSeq = 0, lockUntil = 0, lockTimer = 0;
    var nodeByCol = [], cartRefs = [];
    var pig = { x: 0, y: 0, col: 0 };
    var pigAnim = null;
    var geo = { laneH: 0, hatchH: 0, cartH: 0, pigW: 0, pigH: 0, worldW: 0, viewW: 0, colW: 80, jumpH: 56 };
    var ambientEpoch = Date.now() - 1700;
    var mouseJumpAt = 0, resizeT = 0;

    function modeOf(p) {
        return modes[p] || modes[3] || { name: '', period: 3100, travel: 1350, hit: 190, land: 400, mult: [100] };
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
    function later(ms, seq, fn) {
        setTimeout(function () { if (seq === actionSeq) fn(); }, Math.max(0, ms));
    }

    // ---------- board layout ----------
    function stateClasses(c) {
        if (!game) return '';
        var cls = [];
        if (game.status === 'live') {
            if (c <= game.step) cls.push('passed');
            if (c === game.step && game.step > 0) cls.push('current');
            if (c === game.step + 1) cls.push('next');
        } else if (game.status === 'paid') {
            if (c <= game.step) cls.push('passed');
        } else if (game.status === 'lost') {
            var lostAt = game.lostAt || game.step || 1;
            if (c < lostAt) cls.push('passed');
            if (c === lostAt) cls.push('lost');
        }
        return cls.join(' ');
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
                '<div class="pg-lane"><span class="pg-cart"><i></i></span></div>' +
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
        measure();
        paintModes();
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

    function placePigAt(c, animate) {
        if (c == null) c = 0;
        var dest = pigPosFor(c), from = { x: pig.x, y: pig.y };
        pigEl.hidden = false;
        if (!animate) {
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
                try { pigAnim = pigEl.animate(frames, { duration: JUMP_MS, easing: 'linear' }); } catch (e) { pigAnim = null; }
            }
        }
        clearTimeout(placePigAt._t);
        placePigAt._t = setTimeout(function () { pigEl.classList.remove('walk'); }, JUMP_MS + 15);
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
                var has = game.step > 0;
                go.classList.toggle('cash', has);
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
            ? 'Можно забрать ' + G.fmt(game.potential) + ' или прыгнуть дальше — тап в любом месте'
            : 'Тапните в любом месте, чтобы прыгнуть на первый колодец';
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
        game = null;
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

    function unlockAfter(lockAt, seq) {
        clearTimeout(lockTimer);
        var wait = Math.max(0, lockAt - now());
        if (wait <= 0) {
            if (seq === actionSeq) { busy = false; lockUntil = 0; setButtons(); }
            return;
        }
        lockTimer = setTimeout(function () {
            if (seq === actionSeq && live()) { busy = false; lockUntil = 0; setButtons(); }
        }, wait);
    }

    // ---------- actions ----------
    async function start() {
        if (busy || live() || !C.alive) return;
        G.wake();
        var bet = G.takeBet();
        if (!bet) return;
        var seq = ++actionSeq;
        busy = true; lockUntil = 0;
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
            busy = false; lockUntil = 0;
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
            game = null; busy = false; lockUntil = 0;
            preview(false);
            G.say(errText(e), 'bad');
        }
    }

    async function jump() {
        if (!live() || busy || now() < lockUntil) return;
        G.wake();
        var prevGame = game, from = game.step, target = from + 1, id = game.id, seq = ++actionSeq;
        if (target > game.max) target = game.max;
        var startAt = now();
        lockUntil = startAt + LOCK_MS;
        busy = true;
        placePigAt(target, true);
        focusCamera(false);
        setButtons();
        G.note(540, 0, .08, .11);
        G.note(760, .045, .09, .09);
        try {
            var res = await G.sure({ action: 'jump', id: id });
            if (seq !== actionSeq) return;
            if (!res || !res.status) throw new Error((res && res.error) || 'Не получилось прыгнуть');
            var wasSaves = prevGame.saves || 0;
            var saved = (res.saves || 0) > wasSaves;
            G.setBalance(res.balance);
            if (res.status === 'live' && res.step === from) {
                // The jump was not applied: either the cart hit the pig right now (luck saved it)
                // or the server is still in jump cooldown. Snap the pig back to where it really stands.
                game = res;
                buildCols();
                placePigAt(from, false);
                pigEl.hidden = false;
                focusCamera(true);
                G.say(liveHint(saved), saved ? 'good' : '');
                setButtons();
                if (saved) { flashSaved(); saveSound(); }
                else lockUntil = Math.max(lockUntil, now() + 90);
                unlockAfter(lockUntil, seq);
                return;
            }
            game = res;
            buildCols();
            var remain = Math.max(0, startAt + JUMP_MS - now());
            if (res.status === 'live') {
                focusCamera(false);
                G.say(liveHint(saved), saved ? 'good' : '');
                setButtons();
                if (saved) later(remain, seq, function () { flashSaved(); saveSound(); });
                unlockAfter(lockUntil, seq);
            } else if (res.status === 'paid') {
                focusCamera(false);
                later(remain, seq, function () {
                    finish(res, { final: true });
                    busy = false; lockUntil = 0; setButtons();
                });
            } else {
                var lostCol = res.lostAt || target;
                if (lostCol === target) {
                    focusCamera(false);
                    later(remain, seq, function () {
                        pigEl.hidden = false;
                        showBoom(lostCol);
                        pigEl.hidden = true;
                        finish(res, {});
                        busy = false; lockUntil = 0; setButtons();
                    });
                } else {
                    placePigAt(lostCol, false);
                    pigEl.hidden = false;
                    focusCamera(true);
                    showBoom(lostCol);
                    pigEl.hidden = true;
                    finish(res, {});
                    busy = false; lockUntil = 0; setButtons();
                }
            }
        } catch (e) {
            if (seq !== actionSeq) return;
            game = prevGame;
            busy = false; lockUntil = 0;
            buildCols();
            placePigAt(from, false);
            focusCamera(true);
            setButtons();
            G.say(errText(e), 'bad');
        }
    }

    async function cash() {
        if (!live() || busy || game.step < 1) return;
        G.wake();
        var prevGame = game, id = game.id, seq = ++actionSeq;
        busy = true;
        setButtons();
        try {
            var res = await G.sure({ action: 'cash', id: id });
            if (seq !== actionSeq) return;
            if (!res || !res.status) throw new Error((res && res.error) || 'Не получилось забрать выигрыш');
            G.setBalance(res.balance);
            var wasSaves = prevGame.saves || 0;
            if (res.status === 'live') {
                game = res;
                buildCols();
                placePigAt(res.step || 0, false);
                pigEl.hidden = false;
                focusCamera(true);
                var saved = (res.saves || 0) > wasSaves;
                if (saved) { flashSaved(); saveSound(); }
                G.say(liveHint(saved), saved ? 'good' : '');
                busy = false; lockUntil = 0; setButtons();
            } else {
                game = res;
                buildCols();
                var lc = res.status === 'paid' ? res.step : (res.lostAt || res.step || 1);
                placePigAt(res.status === 'paid' ? res.step : lc, false);
                focusCamera(true);
                if (res.status === 'lost') {
                    pigEl.hidden = false;
                    showBoom(lc);
                    pigEl.hidden = true;
                }
                finish(res, {});
                busy = false; lockUntil = 0; setButtons();
            }
        } catch (e) {
            if (seq !== actionSeq) return;
            busy = false; lockUntil = 0;
            setButtons();
            G.say(errText(e), 'bad');
        }
    }

    // A cart has reached the well the pig is standing on: ask the server (it handles luck).
    async function settle() {
        if (!live() || busy || !game.step) return;
        var seq = actionSeq, id = game.id;
        settling = true; busy = true; lastSettleTry = now();
        setButtons();
        try {
            var res = await G.sure({ action: 'status', id: id });
            settling = false;
            if (seq !== actionSeq) return;
            if (!res || !res.status) throw new Error('status');
            G.setBalance(res.balance);
            if (res.status === 'live') {
                var saved = (res.saves || 0) > (game.saves || 0);
                game = res;
                if (saved) {
                    flashSaved(); saveSound();
                    G.say(liveHint(true), 'good');
                }
                busy = false; lockUntil = 0; setButtons();
            } else {
                game = res;
                buildCols();
                var lc = game.lostAt || game.step || 1;
                placePigAt(lc, false);
                pigEl.hidden = false;
                focusCamera(true);
                if (res.status === 'lost') {
                    showBoom(lc);
                    pigEl.hidden = true;
                }
                finish(res, {});
                busy = false; lockUntil = 0; setButtons();
            }
        } catch (e) {
            settling = false;
            if (seq !== actionSeq) return;
            busy = false;
            setButtons();
        }
    }

    // ---------- continuous cart animation & deadline checks ----------
    function visiblePass(c, t, first, per, hit, travel) {
        var k0 = Math.floor((t - first) / per), k, p;
        for (k = k0 - 1; k <= k0 + 1; k++) {
            p = first + k * per;
            if (t >= p - hit - travel && t <= p + hit) return p;
        }
        return null;
    }

    function cartPlacement(p, t, hit, travel) {
        var A = p - hit, laneH = geo.laneH, cartH = geo.cartH || 29, hatchH = geo.hatchH || 53;
        var arriveY = laneH - cartH * 0.35, exitY = laneH + hatchH * 0.45, y, op = 1;
        if (t <= A) {
            var u = Math.max(0, Math.min(1, (t - (A - travel)) / Math.max(1, travel)));
            y = -cartH + u * (arriveY + cartH);
        } else {
            var v = Math.max(0, Math.min(1, (t - A) / Math.max(1, 2 * hit)));
            y = arriveY + v * (exitY - arriveY);
            if (v > 0.78) op = Math.max(0, 1 - (v - 0.78) / 0.22 * 0.9);
        }
        return { y: y, o: op };
    }

    function updateCarts(t) {
        var isLive = live(), m = isLive ? null : modeOf(game ? game.param : mode);
        for (var i = 0; i < cartRefs.length; i++) {
            var ref = cartRefs[i], c = i + 1, p, hit, travel;
            if (isLive) {
                hit = game.hit; travel = game.travel;
                p = visiblePass(c, t, game.first[c - 1], game.period, hit, travel);
            } else {
                hit = m.hit; travel = m.travel;
                var first = ambientEpoch + ((c * 977 + 311) % m.period);
                p = visiblePass(c, t, first, m.period, hit, travel);
            }
            if (p == null) {
                if (ref.shown) { ref.cart.style.visibility = 'hidden'; ref.shown = false; }
                continue;
            }
            var pl = cartPlacement(p, t, hit, travel);
            ref.cart.style.transform = 'translate3d(0,' + (Math.round(pl.y * 10) / 10) + 'px,0)';
            ref.cart.style.opacity = pl.o >= 0.999 ? '' : String(pl.o);
            if (!ref.shown) { ref.cart.style.visibility = 'visible'; ref.shown = true; }
        }
    }

    function updateDanger(t) {
        if (!live()) return;
        var next = game.step + 1;
        if (next > game.max) return;
        var node = nodeByCol[next];
        if (!node) return;
        var first = game.first[next - 1];
        var pass = first + Math.ceil((t - game.hit - first) / game.period) * game.period;
        var danger = pass - game.hit < t + game.land;
        if (node.classList.contains('danger') !== danger) node.classList.toggle('danger', danger);
    }

    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(function () { fn(Date.now()); }, 40); };
    function frame() {
        var t = now();
        try {
            updateCarts(t);
            updateDanger(t);
            if (live() && !busy && !settling && game.step > 0 && t >= game.dangerAt + 22 && t - lastSettleTry >= 350) settle();
        } catch (e) { /* keep the animation loop alive */ }
        raf(frame);
    }

    // ---------- responsive relayout ----------
    function onResize() {
        if (!nodeByCol[1]) return;
        measure();
        if (busy) return; // don't snap the pig while a jump/action is animating
        if (live()) {
            placePigAt(game.step || 0, false);
            pigEl.hidden = false;
            focusCamera(true);
        } else if (game && game.status === 'paid') {
            placePigAt(game.step, false);
            focusCamera(true);
        } else if (game && game.status === 'lost') {
            focusCamera(true);
        } else {
            placePigAt(0, false);
            pigEl.hidden = false;
            focusCamera(true);
        }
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
        if (!live() || busy || now() < lockUntil) return;
        if (ignoredTarget(e.target)) return;
        mouseJumpAt = now();
        jump();
    });
    document.addEventListener('click', function (e) {
        if (now() - mouseJumpAt < 550) { mouseJumpAt = 0; return; }
        if (!live() || busy || now() < lockUntil) return;
        if (ignoredTarget(e.target)) return;
        jump();
    });
    document.addEventListener('keydown', function (e) {
        if (e.code !== 'Space' && e.key !== ' ' && e.key !== 'Spacebar') return;
        if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
        if (ignoredTarget(e.target)) return;
        if (!live() || busy || now() < lockUntil) return;
        e.preventDefault();
        jump();
    });
    document.addEventListener('visibilitychange', function () {
        if (!document.hidden) lastSettleTry = 0;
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
        buildCols();
        placePigAt(game.step || 0, false);
        pigEl.hidden = false;
        focusCamera(true);
        G.say(liveHint(false), '');
    } else {
        game = null;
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
