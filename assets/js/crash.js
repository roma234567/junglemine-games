(function () {
    var G = window.JMG, C = G.C, $ = G.$;
    var cv = $('crCanvas'), box = $('crPlot'), ctx = cv.getContext('2d'), go = $('whGo'), auto = $('crAuto');
    var calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var skew = null, round = null, my = null, seen = 0, mine = 0, busy = false, lostNet = 0, booms = 0, lastTick = 0, listKey = '', reached = 0, sent = 0, taken = 0;
    var rocket = new Image();
    rocket.src = '../assets/img/mc/rocket.png';

    var now = function () { return Date.now() + (skew || 0); };
    var at = function (ms) { return ms <= 0 ? 100 : Math.min(C.cap, Math.floor(100 * Math.exp(C.growth * ms / 1000) + 1e-9)); };
    var phase = function () { return !round ? 'none' : round.crash ? 'over' : now() < round.start ? 'wait' : 'fly'; };
    var inFlight = function () { return my && my.status === 'live' && round && my.round === round.id && phase() === 'fly'; };
    var esc = function (s) { return String(s).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); };
    var gem = '<img class="cr-gem" src="../assets/img/mc/sapphire.png" alt="сапфиров">';

    var W = 0, H = 0;
    function size() {
        var d = Math.min(2, window.devicePixelRatio || 1);
        W = box.clientWidth; H = box.clientHeight;
        cv.width = W * d; cv.height = H * d;
        ctx.setTransform(d, 0, 0, d, 0, 0);
    }
    function frame() {
        var p = phase(), css = getComputedStyle(cv), line = css.getPropertyValue('--wh-line'), mute = css.getPropertyValue('--wh-mute');
        ctx.clearRect(0, 0, W, H);
        var L = 44, B = 26, T = 18, R = 34, over = p === 'over';
        var ms = p === 'fly' ? now() - round.start : over ? round.end - round.start : 0;
        var m = over ? round.crash : p === 'fly' ? at(ms) : 100;
        var tMax = Math.max(8000, ms * 1.08), yMax = Math.max(1.8, 1 + (m / 100 - 1) * 1.25);
        var X = function (t) { return L + (W - L - R) * t / tMax; }, Y = function (v) { return H - B - (H - B - T) * (v - 1) / (yMax - 1); };

        ctx.font = '600 11px Unbounded, sans-serif';
        ctx.lineWidth = 1;
        ctx.strokeStyle = line;
        ctx.fillStyle = mute;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        for (var i = 0; i <= 4; i++) {
            var v = 1 + (yMax - 1) * i / 4, y = Y(v);
            ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(W - 8, y); ctx.stroke();
            ctx.fillText('×' + v.toFixed(v < 10 ? 1 : 0), L - 8, y);
        }
        ctx.textAlign = 'center';
        var step = [2, 5, 10, 20].find(function (s) { return tMax / 1000 / s <= 6; }) || 30;
        for (i = step; i * 1000 <= tMax; i += step) ctx.fillText(i + ' с', X(i * 1000), H - 9);

        if (p === 'fly' || over) {
            var col = over ? '#ff4d4d' : '#72eb00', n = 60;
            ctx.beginPath();
            ctx.moveTo(X(0), Y(1));
            for (i = 1; i <= n; i++) ctx.lineTo(X(ms * i / n), Y(Math.exp(C.growth * ms * i / n / 1000)));
            var x = X(ms), yy = Y(Math.exp(C.growth * ms / 1000));
            ctx.lineWidth = 4;
            ctx.lineJoin = ctx.lineCap = 'round';
            ctx.strokeStyle = col;
            ctx.stroke();
            ctx.lineTo(x, Y(1)); ctx.lineTo(X(0), Y(1)); ctx.closePath();
            var gr = ctx.createLinearGradient(0, T, 0, H - B);
            gr.addColorStop(0, over ? 'rgba(255,77,77,.38)' : 'rgba(114,235,0,.38)');
            gr.addColorStop(1, 'rgba(0,0,0,0)');
            ctx.fillStyle = gr;
            ctx.fill();
            if (!over) {
                var a = Math.atan2(Y(Math.exp(C.growth * ms / 1000)) - Y(Math.exp(C.growth * Math.max(0, ms - 200) / 1000)), X(ms) - X(Math.max(0, ms - 200))) || 0;
                ctx.save();
                ctx.translate(x, yy);
                ctx.rotate(a + Math.PI / 2);
                ctx.imageSmoothingEnabled = false;
                if (rocket.complete && rocket.naturalWidth) ctx.drawImage(rocket, -22, -22, 44, 44);
                ctx.restore();
            } else {
                var e = calm ? 1 : Math.min(1, (performance.now() - booms) / 600);
                for (i = 0; i < 12; i++) {
                    var an = i * Math.PI / 6 + .2, d = 10 + e * 34, s = 7 * (1 - e) + 3;
                    ctx.fillStyle = i % 2 ? '#ffb02e' : '#ff4d4d';
                    ctx.fillRect(x + Math.cos(an) * d - s / 2, yy + Math.sin(an) * d - s / 2, s, s);
                }
            }
        }

        var big = $('crMult'), sub = $('crSub'), t, st;
        if (!C.alive) { t = '×1.00'; st = 'Сервер перезагружается'; }
        else if (p === 'none') { t = '×1.00'; st = 'Готовим раунд…'; }
        else if (p === 'wait') { t = ((round.start - now()) / 1000).toFixed(1); st = 'секунд до взлёта, ставки открыты'; }
        else if (over) { t = G.mult(round.crash); st = round.crash >= C.cap ? 'Долетела до потолка!' : 'Взрыв! Новый раунд через несколько секунд'; }
        else { t = G.mult(m); st = m >= C.cap ? 'Потолок!' : 'Летим'; }
        if (big.textContent !== t) big.textContent = t;
        if (sub.textContent !== st) sub.textContent = st;
        box.className = 'cr-plot ' + p;
        if (p === 'fly' && mine === round.id && performance.now() - lastTick > 500) { lastTick = performance.now(); G.note(260 + Math.min(700, m), 0, .05, .06); }
        button();
        requestAnimationFrame(frame);
    }

    async function claim(id) {
        reached = id;
        for (var i = 0; i < 8 && my && my.id === id && my.status === 'live'; i++) {
            try { await pull(); } catch (e) { }
            if (my.status === 'live') await G.sleep(150);
        }
    }
    function due() { return inFlight() && my.param < C.cap && at(now() - round.start) >= my.param; }

    var label = '';
    function button() {
        if (!go) return;
        var t, dis = false, cash = false;
        if (busy === 'bet' || (my && my.status === 'wait')) { t = 'Принимаем ставку…'; dis = true; }
        else if (due()) { t = 'Автовывод ' + G.mult(my.param) + '…'; dis = true; if (reached !== my.id) claim(my.id); }
        else if (inFlight()) { cash = true; t = busy ? 'Забираем…' : 'Забрать ' + G.fmt(my.bet * Math.min(my.param, at(now() - round.start)) / 100); dis = !!busy; }
        else if (my && my.status === 'live') { t = my.round && round && my.round === round.id ? 'Ждём взлёта' : 'Ждём новый раунд'; dis = true; }
        else { t = phase() === 'fly' ? 'В следующий раунд ' + G.fmt(G.bet()) : 'Поставить ' + G.fmt(G.bet()); dis = !C.alive; }
        if (label !== t + dis) { label = t + dis; go.textContent = t; go.disabled = dis; go.classList.toggle('cash', cash); }
        var hold = !!busy || !!(my && (my.status === 'live' || my.status === 'wait'));
        if (auto.disabled !== hold) { auto.disabled = hold; G.lockBet(hold); }
    }

    function gotMy(g) {
        if (!g) return;
        var was = my, ended = function (s) { return s !== 'live' && s !== 'wait'; };
        if (was && was.id === g.id && ended(was.status) && !ended(g.status)) return;
        my = g;
        if (g.id < seen) return;
        if (g.status === 'live' && g.round) mine = g.round;
        if (was && was.id === g.id && was.status === g.status && was.round === g.round) return;
        if (g.status === 'live') {
            if (!was || was.id !== g.id || was.status === 'wait') G.setBalance(g.balance);
            G.say(g.round ? 'Ставка ' + G.fmt(g.bet) + ' принята' + (g.param < C.cap ? ', автовывод ' + G.mult(g.param) : '') : 'Раунд уже летит, ваша ставка ' + G.fmt(g.bet) + ' сыграет в следующем');
            return;
        }
        if (!was || was.id !== g.id || (was.status !== 'live' && was.status !== 'wait')) return;
        if (g.status === 'void') { G.setBalance(g.balance); G.say(g.error, 'bad'); }
        if (g.status === 'paid') { G.win(); G.history(g); G.say('Забрали ' + G.fmt(g.payout) + ' на ' + G.mult(g.multiplier), 'good'); G.credited(g); }
        if (g.status === 'lost') { G.history(g); G.say('Не успели. Ставка ' + G.fmt(g.bet) + ' ушла в пул', 'bad'); }
    }

    function lists(s) {
        $('crHist').innerHTML = s.history.map(function (m) { return '<span class="' + (m >= Math.min(1000, C.cap) ? 'top' : m < 200 ? 'low' : '') + '">' + G.mult(m) + '</span>'; }).join('');
        var key = JSON.stringify([s.players, s.count, round && round.crash]);
        if (key === listKey) return;
        listKey = key;
        $('crCount').textContent = s.count;
        $('crSum').textContent = G.fmt(s.sum);
        $('crPlayers').innerHTML = s.players.length ? s.players.map(function (p) {
            return '<div class="' + (p[2] ? 'won' : round && round.crash ? 'lost' : '') + '"><img src="' + (window.JMAvatar ? window.JMAvatar(p[0]) : '../assets/img/mc/steve_head.png') + '" alt=""><span>' + (p[4] ? '<em style="--rk1:' + esc(p[4][1]) + ';--rk2:' + esc(p[4][2]) + '">' + esc(p[4][0]) + '</em>' : '') + '<u>' + esc(p[0]) + '</u></span><b>' + (p[2] ? G.mult(p[2]) : G.fmt(p[1]) + gem) + '</b>' + (p[2] ? '<i>+' + G.fmt(p[3]) + gem + '</i>' : '') + '</div>';
        }).join('') : '<p>В этом раунде пока никто не поставил</p>';
    }

    async function pull() {
        var n = ++sent, t0 = Date.now(), s = await fetch('/ajax/games.php?game=crash', { credentials: 'same-origin' }).then(function (r) { return r.json(); });
        if (!('alive' in s)) throw new Error(s.error || '');
        if (n < taken) return;
        taken = n;
        var t1 = Date.now();
        C.alive = s.alive;
        if (s.now) {
            var d = t1 - t0, off = s.now - (t0 + t1) / 2;
            if (skew === null || d < pull.best || Math.abs(off - skew) > 1500) { skew = off; pull.best = d; }
        }
        var fresh = !round || !s.round || round.id !== s.round.id, wasOver = !fresh && round.crash;
        if (s.round && s.round.crash && !wasOver) { booms = fresh ? 0 : performance.now(); if (!fresh && mine === s.round.id) G.boom(); }
        round = s.round;
        $('whPool').textContent = G.fmt(s.pool);
        gotMy(s.my);
        lists(s);
    }
    pull.best = 1e9;
    async function loop() {
        for (;;) {
            if (!document.hidden || (my && my.status === 'live')) {
                try { await pull(); lostNet = 0; } catch (e) { if (++lostNet === 6) G.say('Нет связи с сайтом. Ставка в игре, автовывод сработает и без страницы', 'bad'); }
            }
            await G.sleep(phase() === 'fly' ? 450 : 650);
        }
    }

    async function place() {
        var a = 0, txt = auto.value.replace(',', '.').trim();
        if (txt) {
            a = Math.round(parseFloat(txt) * 100);
            if (!/^\d+(\.\d*)?$/.test(txt) || a < 101 || a > C.cap) { G.say('Автовывод от ×1.01 до ×' + C.cap / 100, 'bad'); auto.focus(); return; }
        }
        if (!G.takeBet()) return;
        busy = 'bet';
        G.say('Отправляем ставку на сервер…');
        try {
            var r = await G.post({ action: 'bet', bet: G.bet(), param: a });
            if (!r.id) throw new Error(r.error);
            seen = r.id;
            my = { id: r.id, status: 'wait', bet: G.bet(), param: a || C.cap };
        } catch (e) {
            G.say(e instanceof TypeError || e instanceof SyntaxError || !e.message ? 'Нет связи с сайтом. Проверьте, принята ли ставка, через пару секунд' : e.message, 'bad');
        }
        busy = false;
    }
    async function cash() {
        busy = 'cash';
        try {
            var g = await G.sure({ action: 'cash', id: my.id }, 5);
            if (g.status) gotMy(g); else G.say(g.error, 'bad');
        } catch (e) { G.say('Нет связи с сайтом. Итог появится, когда она вернётся', 'bad'); }
        busy = false;
    }

    if (go) {
        go.onclick = function () { if (busy) return; G.wake(); if (inFlight()) cash(); else if (C.alive && !(my && (my.status === 'live' || my.status === 'wait'))) place(); };
        auto.oninput = function () { auto.value = auto.value.replace(/[^\d.,]/g, ''); };
        auto.onkeydown = function (e) { if (e.key === 'Enter') go.click(); };
        G.onBet(function () { });
    }
    new ResizeObserver(size).observe(box);
    size();
    requestAnimationFrame(frame);
    loop();
})();
