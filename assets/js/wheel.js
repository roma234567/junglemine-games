(function () {
    var C = window.JMWheel, box = document.getElementById('whWheel');
    if (!C || !box) return;
    var $ = function (id) { return document.getElementById(id); };
    var N = C.sectors.length, A = 360 / N, R = 200;
    var colors = ['#3b414d', '#4d5766', '#2f6fd6', '#2352c4', '#5b57e0', '#8449e6', '#a93fe0', '#dc3f93', '#e08a00', '#ef6210', '#e02f2f'];
    var fmt = function (n) {
        n = Math.floor(+n || 0);
        if (Math.abs(n) >= 100000000) {
            return (n < 0 ? '-' : '') + String(Math.floor(Math.abs(n) / 1000000)).replace(/\B(?=(\d{3})+$)/g, ' ') + 'млн';
        }
        return String(n).replace(/\B(?=(\d{3})+$)/g, ' ');
    };
    var calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var input = $('whBet'), go = $('whGo'), msg = $('whMsg');
    var angle = 0, busy = false, balance = null;

    var pt = function (deg, r) { var a = (deg - 90) * Math.PI / 180; return (r * Math.cos(a)).toFixed(2) + ' ' + (r * Math.sin(a)).toFixed(2); };
    var svg = '<svg viewBox="-216 -216 432 432" aria-hidden="true"><circle r="212" class="wh-rim"/><g id="whSpin">';
    for (var i = 0; i < N; i++) {
        var col = colors[Math.round(i * (colors.length - 1) / Math.max(1, N - 1))];
        svg += '<path d="M0 0L' + pt(i * A, R) + 'A' + R + ' ' + R + ' 0 0 1 ' + pt((i + 1) * A, R) + 'Z" fill="' + col + '"/>';
    }
    for (i = 0; i < N; i++) svg += '<text transform="rotate(' + ((i + .5) * A - 90) + ')" x="' + (R - 27) + '" y="0" text-anchor="end" dominant-baseline="central"></text>';
    svg += '</g><path d="M-15 -214H15L0 -180Z" class="wh-arrow"/></svg><button type="button" class="wh-hub" id="whHub">Крутить</button>';
    box.innerHTML = svg;
    var spinEl = $('whSpin'), texts = box.querySelectorAll('text'), hub = $('whHub');

    function bet() { return parseInt((input ? input.value : '100').replace(/\D/g, ''), 10) || 0; }
    function paint() {
        var b = bet();
        texts.forEach(function (t, i) { t.textContent = fmt(b * C.sectors[i] / 100); });
        if ($('whCost')) $('whCost').textContent = fmt(b);
    }
    function clamp(v) { v = Math.floor(+v || 0); return Math.max(C.min, v); }
    function setBet(v) { if (busy) return; input.value = clamp(v); paint(); }
    function say(text, cls) { msg.textContent = text; msg.className = 'wh-msg' + (cls ? ' ' + cls : ''); }
    function setBalance(v) { if (typeof v === 'number') { balance = v; $('whBal').textContent = fmt(v); } }
    paint();

    if (!input) { hub.onclick = function () { location.href = '/page/cabinet'; }; hub.textContent = 'Войти'; return; }

    function post(data) {
        var f = new URLSearchParams(data);
        f.set('csrf', C.csrf);
        return fetch('/ajax/wheel.php', { method: 'POST', body: f, credentials: 'same-origin' }).then(function (r) {
            return r.json();
        });
    }
    var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

    var audio = null, sound = true, soundBtn = $('whSound');
    try { sound = localStorage.getItem('jm-wheel-sound') !== 'off'; } catch (e) { }
    function wake() {
        if (!sound) return;
        try {
            audio = audio || new (window.AudioContext || window.webkitAudioContext)();
            if (audio.state === 'suspended') audio.resume();
        } catch (e) { audio = null; }
    }
    function note(freq, at, len, vol, type) {
        if (!sound || !audio || audio.state !== 'running') return;
        var t = audio.currentTime + at, o = audio.createOscillator(), g = audio.createGain();
        o.type = type;
        o.frequency.setValueAtTime(freq, t);
        g.gain.setValueAtTime(vol, t);
        g.gain.exponentialRampToValueAtTime(.0001, t + len);
        o.connect(g).connect(audio.destination);
        o.start(t);
        o.stop(t + len);
    }
    function finale(r) {
        if (r.payout > r.bet) [523, 659, 784, 1047].forEach(function (f, i) { note(f, i * .11, .35, .16, 'triangle'); });
        else if (r.payout < r.bet) { note(294, 0, .22, .12, 'triangle'); note(220, .15, .35, .12, 'triangle'); }
        else note(523, 0, .3, .14, 'triangle');
    }
    soundBtn.setAttribute('aria-pressed', sound);
    soundBtn.onclick = function () {
        sound = !sound;
        soundBtn.setAttribute('aria-pressed', sound);
        try { localStorage.setItem('jm-wheel-sound', sound ? 'on' : 'off'); } catch (e) { }
        wake();
    };

    async function wait(id) {
        var errors = 0;
        for (var end = Date.now() + 45000; Date.now() < end;) {
            await sleep(500);
            try {
                var r = await post({ action: 'status', id: id });
                if (r.status && r.status !== 'wait') return r;
                if (r.error) return { status: 'fail', error: r.error };
                errors = 0;
            } catch (e) { if (++errors > 8) break; }
        }
        return { status: 'fail', error: 'Нет ответа. Обновите страницу: итог будет в списке спинов' };
    }

    function turn(sector) {
        var stop = 360 - (sector + .5 + (Math.random() - .5) * .7) * A;
        var next = angle - (angle % 360) + 360 * (calm ? 2 : 6) + stop;
        if (next <= angle) next += 360;
        var from = angle, way = next - from, ms = calm ? 3500 : 5200, start = performance.now(), last = null, heard = 0;
        angle = next;
        return new Promise(function (done) {
            var ended = false;
            function draw(now) {
                if (ended) return;
                var t = Math.min(1, Math.max(0, (now - start) / ms)), a = from + way * (1 - Math.pow(1 - t, 4));
                spinEl.setAttribute('transform', 'rotate(' + a.toFixed(2) + ')');
                var s = Math.floor((a % 360) / A);
                if (last !== null && s !== last && now - heard > 45) { note(1150, 0, .035, .16, 'triangle'); heard = now; }
                last = s;
                if (t < 1) requestAnimationFrame(draw); else finish();
            }
            function finish() {
                if (ended) return;
                ended = true;
                spinEl.setAttribute('transform', 'rotate(' + next.toFixed(2) + ')');
                setTimeout(done, 80);
            }
            requestAnimationFrame(draw);
            setTimeout(finish, ms + 400);
        });
    }

    function lock(on) {
        busy = on;
        [go, hub, input].forEach(function (e) { e.disabled = on || !C.alive; });
        document.querySelectorAll('.wh-bet button, .wh-quick button').forEach(function (b) { b.disabled = on; });
    }

    async function spin() {
        if (busy || !C.alive) return;
        input.value = clamp(bet()); paint();
        var b = bet();
        if (balance !== null && balance < b) { say('Не хватает сапфиров', 'bad'); return; }
        lock(true);
        wake();
        texts.forEach(function (t) { t.classList.remove('hit'); });
        say('Отправляем ставку на сервер…');
        try {
            var r = await post({ action: 'spin', bet: b });
            if (!r.id) { say(r.error || 'Не получилось, попробуйте ещё раз', 'bad'); return; }
            r = await wait(r.id);
            if (r.status !== 'done') { setBalance(r.balance); say(r.error, 'bad'); return; }
            if (r.bet !== b) { input.value = r.bet; paint(); }
            if (C.sectors[r.sector] !== r.multiplier) { setBalance(r.balance); say('Вернулось ' + fmt(r.payout) + '. Секторы колеса обновились, обновите страницу'); return; }
            if (balance !== null) $('whBal').textContent = fmt(Math.max(0, r.balance - r.payout));
            say('Крутим…');
            await turn(r.sector);
            texts[r.sector].classList.add('hit');
            finale(r);
            setBalance(r.balance);
            if (r.payout > r.bet) say('Выигрыш! Вернулось ' + fmt(r.payout), 'good');
            else if (r.payout === r.bet) say('Ставка вернулась: ' + fmt(r.payout));
            else say('Вернулось ' + fmt(r.payout) + ', остальное ушло в пул');
            var h = document.createElement('span');
            h.className = r.payout > r.bet ? 'up' : (r.payout < r.bet ? 'down' : '');
            h.innerHTML = '×' + r.multiplier / 100 + '<i>' + fmt(r.payout) + '</i>';
            $('whHist').prepend(h);
            while ($('whHist').children.length > 8) $('whHist').lastChild.remove();
            $('whLast').hidden = false;
        } catch (e) {
            say('Нет связи с сайтом. Обновите страницу и проверьте последние спины', 'bad');
        } finally {
            lock(false);
        }
    }

    go.onclick = hub.onclick = spin;
    input.oninput = function () { input.value = input.value.replace(/\D/g, ''); paint(); };
    input.onchange = function () { setBet(bet()); };
    input.onkeydown = function (e) { if (e.key === 'Enter') spin(); };
    document.querySelectorAll('.wh-bet button').forEach(function (b) {
        b.onclick = function () { var v = bet(), s = v < 100 ? 10 : v < 1000 ? 50 : v < 10000 ? 500 : 5000; setBet(v + s * b.dataset.step); };
    });
    document.querySelectorAll('.wh-quick button').forEach(function (b) {
        b.onclick = function () {
            var v = bet(), max = balance === null ? C.max : balance;
            setBet({ min: C.min, half: v / 2, double: v * 2, max: max }[b.dataset.set]);
        };
    });

    lock(false);
    if (C.alive) post({ action: 'balance' }).then(function (r) { return r.id ? wait(r.id) : r; }).then(function (r) {
        if (r.status === 'done' && !busy) setBalance(r.balance);
        else if (r.error && !busy) say(r.error, 'bad');
    }).catch(function () { });
})();
