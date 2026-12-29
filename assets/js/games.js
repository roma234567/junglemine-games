window.JMG = (function () {
    var C = window.JMGame;
    var $ = function (id) { return document.getElementById(id); };
    var fmt = function (n) {
        n = Math.floor(+n || 0);
        if (Math.abs(n) >= 100000000) {
            return (n < 0 ? '-' : '') + String(Math.floor(Math.abs(n) / 1000000)).replace(/\B(?=(\d{3})+$)/g, ' ') + 'млн';
        }
        return String(n).replace(/\B(?=(\d{3})+$)/g, ' ');
    };
    var mult = function (m) { return '×' + (m / 100).toFixed(2); };
    var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
    var input = $('whBet'), balance = null, locked = false;

    function send(url, data) {
        var f = new URLSearchParams(data);
        f.set('csrf', C.csrf);
        return fetch(url, { method: 'POST', body: f, credentials: 'same-origin' }).then(function (r) { return r.json(); });
    }
    function post(data) { return send('/ajax/games.php', Object.assign({ game: C.game }, data)); }

    async function sure(data, tries) {
        for (var i = 0; ; i++) {
            try { return await post(data); } catch (e) { if (i >= (tries || 4)) throw e; await sleep(250 + i * 250); }
        }
    }
    async function until(id, ready) {
        for (var end = Date.now() + 45000; Date.now() < end;) {
            await sleep(450);
            var g = await sure({ action: 'status', id: id }, 8);
            if (g.error && !g.status) throw new Error(g.error);
            if (ready(g)) return g;
        }
        return null;
    }

    function say(text, cls) { var m = $('whMsg'); if (m.textContent !== text) m.textContent = text; m.className = 'wh-msg' + (cls ? ' ' + cls : ''); }
    function setBalance(v) { if (typeof v === 'number' && $('whBal')) { balance = v; $('whBal').textContent = fmt(v); } }

    async function credited(g, keep) {
        var before = balance;
        if (g.status === 'paid' && !('balance' in g) && g.credited !== 'check') {
            if (!keep && before !== null) setBalance(before + g.payout);
            try { g = await until(g.id, function (x) { return x.credited === 'done' || x.credited === 'check'; }) || g; } catch (e) { }
        }
        if (g.error) say(g.error, 'bad');
        else if (g.status === 'paid' && !('balance' in g)) say('Выигрыш ' + fmt(g.payout) + ' записан и придёт, как только сервер ответит');
        if (!keep) setBalance('balance' in g ? g.balance : before);
    }

    function history(g) {
        if (!$('whHist')) return;
        var h = document.createElement('span');
        h.className = g.payout > g.bet ? 'up' : (g.payout < g.bet ? 'down' : '');
        h.title = 'Ставка ' + fmt(g.bet);
        h.innerHTML = '×' + g.multiplier / 100 + '<i>' + fmt(g.payout) + '</i>';
        $('whHist').prepend(h);
        while ($('whHist').children.length > 8) $('whHist').lastChild.remove();
        $('whLast').hidden = false;
    }

    var flying = 0;
    async function instant(param) {
        var bid = bet();
        say('Отправляем ставку на сервер…');
        var r = await post({ action: 'bet', bet: bid, param: param });
        if (!r.id) throw new Error(r.error);
        var g = await until(r.id, function (x) { return x.status !== 'wait' && x.status !== 'live'; });
        if (!g) throw new Error('Нет ответа от сервера. Обновите страницу и проверьте баланс');
        if (g.status === 'void') { setBalance(g.balance); throw new Error(g.error); }
        setBalance(g.after - flying);
        flying += g.payout;
        return g;
    }
    function landed(g) {
        flying -= g.payout;
        if (balance !== null) setBalance(balance + g.payout);
        history(g);
        if (g.payout > g.bet) { say('Выигрыш ' + fmt(g.payout) + ', множитель ' + mult(g.multiplier), 'good'); win(); }
        else say(g.payout ? 'Вернулось ' + fmt(g.payout) + ', множитель ' + mult(g.multiplier) : 'Не повезло. Ставка ' + fmt(g.bet) + ' ушла в пул', g.payout === g.bet ? '' : 'bad');
        if (g.status === 'paid') credited(g, true);
    }
    function why(e) { say(e instanceof TypeError || e instanceof SyntaxError || !e.message ? 'Нет связи с сайтом. Проверьте баланс и попробуйте ещё раз' : e.message, 'bad'); }

    var audio = null, sound = true, btn = $('whSound');
    try { sound = localStorage.getItem('jm-wheel-sound') !== 'off'; } catch (e) { }
    function wake() {
        if (!sound) return;
        try {
            audio = audio || new (window.AudioContext || window.webkitAudioContext)();
            if (audio.state === 'suspended') audio.resume();
        } catch (e) { audio = null; }
    }
    function can() { return sound && audio && audio.state === 'running'; }
    function note(freq, at, len, vol) {
        if (!can()) return;
        var t = audio.currentTime + at, o = audio.createOscillator(), g = audio.createGain();
        o.type = 'triangle';
        o.frequency.setValueAtTime(freq, t);
        g.gain.setValueAtTime(vol, t);
        g.gain.exponentialRampToValueAtTime(.0001, t + len);
        o.connect(g).connect(audio.destination);
        o.start(t);
        o.stop(t + len);
    }
    function boom() {
        if (!can()) return;
        var len = audio.sampleRate * .6, b = audio.createBuffer(1, len, audio.sampleRate), d = b.getChannelData(0);
        for (var i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.5);
        var s = audio.createBufferSource(), f = audio.createBiquadFilter(), g = audio.createGain();
        s.buffer = b;
        f.type = 'lowpass';
        f.frequency.value = 700;
        g.gain.value = .5;
        s.connect(f).connect(g).connect(audio.destination);
        s.start();
    }
    function win() { [523, 659, 784, 1047].forEach(function (f, i) { note(f, i * .1, .35, .16); }); }
    if (btn) {
        btn.setAttribute('aria-pressed', sound);
        btn.onclick = function () {
            sound = !sound;
            btn.setAttribute('aria-pressed', sound);
            try { localStorage.setItem('jm-wheel-sound', sound ? 'on' : 'off'); } catch (e) { }
            wake();
        };
    }

    function bet() { return parseInt(input.value.replace(/\D/g, ''), 10) || 0; }
    function clamp(v) { v = Math.floor(+v || 0); return Math.max(C.min, v); }
    var changed = function () { };
    function setBet(v) { if (locked) return; input.value = clamp(v); changed(); }
    function lockBet(on) {
        locked = on;
        document.querySelectorAll('#whBet, .wh-bet button, .wh-quick button').forEach(function (b) { b.disabled = on; });
    }
    function takeBet() {
        input.value = clamp(bet());
        changed();
        if (balance !== null && balance < bet()) { say('Не хватает сапфиров', 'bad'); return 0; }
        return bet();
    }
    if (input) {
        input.oninput = function () { input.value = input.value.replace(/\D/g, ''); changed(); };
        input.onchange = function () { setBet(bet()); };
        input.onkeydown = function (e) { if (e.key === 'Enter') $('whGo').click(); };
        document.querySelectorAll('.wh-bet button').forEach(function (b) {
            b.onclick = function () { var v = bet(), s = v < 100 ? 10 : v < 1000 ? 50 : v < 10000 ? 500 : 5000; setBet(v + s * b.dataset.step); };
        });
        document.querySelectorAll('.wh-quick button').forEach(function (b) {
            b.onclick = function () {
                var v = bet(), max = balance === null ? C.max : balance;
                setBet({ min: C.min, half: v / 2, double: v * 2, max: max }[b.dataset.set]);
            };
        });
        if (C.alive) (async function () {
            var r = await send('/ajax/wheel.php', { action: 'balance' });
            for (var i = 0; r.id && i < 25; i++) {
                await sleep(500);
                var s = await send('/ajax/wheel.php', { action: 'status', id: r.id });
                if (s.status === 'wait') continue;
                if (s.status === 'done' && balance === null) setBalance(s.balance);
                return;
            }
        })().catch(function () { });
    }

    return { C: C, instant: instant, landed: landed, why: why, $: $, fmt: fmt, mult: mult, sleep: sleep, post: post, sure: sure, until: until, say: say, setBalance: setBalance, credited: credited,
        history: history, wake: wake, note: note, boom: boom, win: win, bet: bet, takeBet: takeBet, lockBet: lockBet, input: input,
        onBet: function (f) { changed = f; f(); } };
})();
