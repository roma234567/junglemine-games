(function () {
    var G = window.JMG, C = G.C, $ = G.$;
    var go = $('whGo'), track = $('rcTrack'), lanes = [].slice.call(track.querySelectorAll('.rc-lane')), picks = [].slice.call(document.querySelectorAll('#rcPick button'));
    var COAST = 1500;
    var skew = null, best = 1e9, round = null, my = null, seen = 0, pick = 0, busy = false, lostNet = 0, plan = null, step = 0, key = '';
    var now = function () { return Date.now() + (skew || 0); };
    var phase = function () { return !round ? 'none' : now() < round.start ? 'wait' : now() < round.end ? 'run' : 'over'; };
    var esc = function (s) { return String(s).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); };
    var gem = '<img class="cr-gem" src="../assets/img/mc/sapphire.png" alt="сапфиров">';
    var mob = function (n) { return '<span class="rc-mini"><i class="rc-mob ' + C.mobs[n][0] + '"></i></span>'; };
    var held = function () { return my && (my.status === 'wait' || my.status === 'live'); };

    function seeded(a) { return function () { a = a + 0x6D2B79F5 | 0; var t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
    function makePlan(r) {
        var rnd = seeded(r.id * 7919);
        return lanes.map(function (_, i) {
            var win = i + 1 === r.winner;
            return { end: win ? 1 : .84 + rnd() * .125, a: .035 + rnd() * .03, f: 1 + rnd() * .7, p: rnd() * 6.28, b: .02 + rnd() * .015, g: 2.2 + rnd() };
        });
    }
    function along(q, u) {
        if (u >= 1) return Math.min(1.07, q.end + (u - 1) * .75);
        var e = Math.sin(Math.PI * u);
        return Math.max(0, q.end * u + e * (q.a * Math.sin(6.28 * q.f * u + q.p) + q.b * Math.sin(6.28 * q.g * u)));
    }

    function frame() {
        var p = phase(), u = 0;
        if (p === 'run' || p === 'over') {
            if (round.winner && (!plan || plan.id !== round.id)) { plan = makePlan(round); plan.id = round.id; }
            if (plan && plan.id === round.id) u = (Math.min(now(), round.end) - round.start) / (round.end - round.start - COAST);
        }
        var lead = -1, far = 0;
        lanes.forEach(function (l, i) {
            var v = u ? along(plan[i], u) : 0;
            if (v > far) { far = v; lead = i; }
            l.firstElementChild.style.setProperty('--v', v.toFixed(4));
        });
        track.className = 'rc-track ' + p;
        lanes.forEach(function (l, i) {
            l.classList.toggle('first', p === 'over' ? i + 1 === round.winner : u > .05 && i === lead);
            l.classList.toggle('mine', !!(my && round && my.round === round.id && my.param === i + 1 && my.status !== 'void'));
        });
        if (p === 'run' && my && my.round === round.id && Math.floor(now() / 170) !== step) { step = Math.floor(now() / 170); G.note(step % 2 ? 130 : 165, 0, .05, .09); }

        var t, s;
        if (!C.alive) { t = 'Пауза'; s = 'Сервер перезагружается'; }
        else if (p === 'none' || p === 'over' && now() > round.end + 9000) { t = '…'; s = 'Готовим забег'; }
        else if (p === 'wait') { t = Math.ceil((round.start - now()) / 1000) + ' с'; s = 'до старта, ставки открыты'; }
        else if (p === 'run') { t = 'Бегут!'; s = u > .05 && lead >= 0 ? (u >= 1 ? 'Финиш' : 'Впереди ' + C.mobs[lead + 1][1].toLowerCase()) : 'Старт'; }
        else { t = C.mobs[round.winner] ? C.mobs[round.winner][1] : '…'; s = round.winner ? 'на первом месте, ' + G.mult(round.odds[round.winner - 1]) : ''; }
        if ($('rcTime').textContent !== t) $('rcTime').textContent = t;
        if ($('rcSub').textContent !== s) $('rcSub').textContent = s;
        button();
        requestAnimationFrame(frame);
    }

    var label = '';
    function button() {
        var p = phase(), open = p === 'wait' && C.alive, hold = !!(busy || held()), t, dis = true;
        if (busy || my && my.status === 'wait') t = 'Принимаем ставку…';
        else if (held()) t = 'Вы за: ' + C.mobs[my.param][1];
        else if (!open) t = p === 'run' ? 'Ждём конца забега' : 'Ждём новый забег';
        else if (!pick) t = 'Выберите моба';
        else { t = 'Поставить ' + G.fmt(G.bet()); dis = false; }
        var k = [t, dis, hold, open, pick, round && round.id].join();
        if (k === label) return;
        label = k;
        if (go) { go.textContent = t; go.disabled = dis; G.lockBet(hold); }
        picks.forEach(function (b) {
            var n = +b.dataset.n;
            b.disabled = !go || hold || !open;
            b.setAttribute('aria-pressed', n === (held() ? my.param : pick));
            b.lastElementChild.textContent = round ? '×' + round.odds[n - 1] / 100 : '…';
        });
    }

    function gotMy(g) {
        if (!g || g.id < seen) return;
        var was = my;
        my = g;
        if (was && was.id === g.id && was.status === g.status) return;
        if (g.status === 'live') {
            G.setBalance(g.balance);
            G.say('Ставка ' + G.fmt(g.bet) + ' принята: ' + C.mobs[g.param][1]);
            return;
        }
        if (!was || was.id !== g.id || was.status !== 'live' && was.status !== 'wait') return;
        if (g.status === 'void') { G.setBalance(g.balance); G.say(g.error, 'bad'); }
        if (g.status === 'paid') { G.win(); G.history(g); G.say(C.mobs[g.param][1] + ' побеждает! Выигрыш ' + G.fmt(g.payout), 'good'); G.credited(g); }
        if (g.status === 'lost') { G.history(g); G.say('Победил не ваш моб. Ставка ' + G.fmt(g.bet) + ' ушла в пул', 'bad'); }
    }

    function lists(s) {
        var over = phase() === 'over', k = JSON.stringify([s.players, s.count, s.history, over]);
        if (k === key) return;
        key = k;
        $('rcHist').innerHTML = s.history.map(function (h) { return '<span>' + mob(h[0]) + '×' + h[1] / 100 + '</span>'; }).join('');
        $('crCount').textContent = s.count;
        $('crSum').textContent = G.fmt(s.sum);
        $('crPlayers').innerHTML = s.players.length ? s.players.map(function (p) {
            return '<div class="' + (p[2] ? 'won' : over ? 'lost' : '') + '">' + mob(p[5]) + '<span>' + (p[4] ? '<em style="--rk1:' + esc(p[4][1]) + ';--rk2:' + esc(p[4][2]) + '">' + esc(p[4][0]) + '</em>' : '') + '<u>' + esc(p[0]) + '</u></span><b>' + (p[2] ? '+' + G.fmt(p[3]) : G.fmt(p[1])) + gem + '</b></div>';
        }).join('') : '<p>На этот забег пока никто не поставил</p>';
    }

    async function pull() {
        var t0 = Date.now(), s = await fetch('/ajax/games.php?game=race', { credentials: 'same-origin' }).then(function (r) { return r.json(); });
        if (!('alive' in s)) throw new Error(s.error || '');
        var t1 = Date.now();
        C.alive = s.alive;
        if (s.now) {
            var d = t1 - t0, off = s.now - (t0 + t1) / 2;
            if (skew === null || d < best || Math.abs(off - skew) > 1500) { skew = off; best = d; }
        }
        round = s.round;
        $('whPool').textContent = G.fmt(s.pool);
        gotMy(s.my);
        lists(s);
    }
    async function loop() {
        for (;;) {
            if (!document.hidden || held()) {
                try { await pull(); lostNet = 0; } catch (e) { if (++lostNet === 6) G.say('Нет связи с сайтом. Если ставка принята, она сыграет и без страницы', 'bad'); }
            }
            var p = phase(), soon = p === 'run' && !round.winner || p === 'over' || p === 'wait' && round.start - now() < 1200;
            await G.sleep(soon ? 350 : 1000);
        }
    }

    picks.forEach(function (b) { b.onclick = function () { pick = +b.dataset.n; G.wake(); label = ''; }; });
    if (go) {
        go.onclick = async function () {
            if (busy || held() || !pick || phase() !== 'wait' || !G.takeBet()) return;
            G.wake();
            busy = true;
            G.say('Отправляем ставку на сервер…');
            try {
                var r = await G.post({ action: 'bet', bet: G.bet(), param: pick, round: round.id });
                if (!r.id) throw new Error(r.error);
                seen = r.id;
                my = { id: r.id, status: 'wait', bet: G.bet(), param: pick, round: round.id };
            } catch (e) { G.why(e); }
            busy = false;
        };
        G.onBet(function () { label = ''; });
    }
    requestAnimationFrame(frame);
    loop();
})();
