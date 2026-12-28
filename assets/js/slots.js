(function () {
    var G = window.JMG, C = G.C, $ = G.$;
    var cv = $('smCanvas'), ctx = cv.getContext('2d'), go = $('whGo'), W = 0, H = 0, busy = false, last = 0, won = null;
    var SPEED = 24;
    var imgs = C.symbols.map(function (s) { var i = new Image(); i.src = '../assets/img/mc/' + s + '.png'; i.onload = function () { if (!busy) draw(); }; return i; });
    var rand = function () { for (var x = Math.random(), i = 0; i < C.chance.length; i++) { x -= C.chance[i]; if (x < 0) return i; } return 1; };
    var reels = [4, 3, 4].map(function (mid) { return { pos: 0, cells: { 0: mid }, stop: null, ticked: 0 }; });
    var cell = function (r, i) { return i in r.cells ? r.cells[i] : r.cells[i] = rand(); };

    function size() {
        var d = Math.min(2, window.devicePixelRatio || 1);
        W = cv.clientWidth; H = cv.clientHeight;
        cv.width = W * d; cv.height = H * d;
        ctx.setTransform(d, 0, 0, d, 0, 0);
        if (!busy) draw();
    }
    function draw() {
        var gap = W * .025, w = (W - gap * 2) / 3, h = H / 2.5, z = Math.min(w, h) * .68, t = performance.now();
        ctx.clearRect(0, 0, W, H);
        ctx.imageSmoothingEnabled = false;
        reels.forEach(function (r, k) {
            var x = k * (w + gap), base = Math.floor(r.pos), hit = won && won.indexOf(k) >= 0;
            ctx.save();
            ctx.beginPath();
            if (ctx.roundRect) ctx.roundRect(x, 0, w, H, 16); else ctx.rect(x, 0, w, H);
            ctx.clip();
            ctx.fillStyle = '#1d2330';
            ctx.fillRect(x, 0, w, H);
            ctx.fillStyle = hit ? '#2f7a12' : '#2a3242';
            ctx.fillRect(x, H / 2 - h / 2, w, h);
            for (var i = base - 2; i <= base + 3; i++) {
                var y = H / 2 - (i - r.pos) * h, m = imgs[cell(r, i)];
                var s = hit && i === Math.round(r.pos) ? z * (1 + .06 * Math.sin(t / 130)) : z;
                ctx.globalAlpha = Math.abs(y - H / 2) < h / 2 || busy ? 1 : .45;
                if (m.complete && m.naturalWidth) ctx.drawImage(m, x + w / 2 - s / 2, y - s / 2, s, s);
            }
            ctx.globalAlpha = 1;
            ctx.restore();
        });
    }
    function step(t) {
        var dt = Math.min(.05, (t - last) / 1000), moving = false;
        last = t;
        reels.forEach(function (r, k) {
            if (r.stop) {
                var u = Math.min(1, (t - r.stop.t) / r.stop.ms);
                r.pos = r.stop.from + (r.stop.to - r.stop.from) * (1 - Math.pow(1 - u, 3));
                if (u < 1) moving = true;
                else if (!r.stop.done) { r.stop.done = true; G.note(240 + 90 * k, 0, .16, .2); }
            } else { r.pos += SPEED * dt; moving = true; }
        });
        if (Math.floor(reels[2].pos) !== reels[2].ticked && moving) { reels[2].ticked = Math.floor(reels[2].pos); G.note(330, 0, .025, .03); }
        draw();
        if (moving) requestAnimationFrame(step); else done();
    }
    var game = null, error = null;
    function halt(symbols) {
        var t = performance.now();
        reels.forEach(function (r, k) {
            var to = Math.floor(r.pos) + 12 + k * 7, from = r.pos;
            if (symbols) r.cells[to] = symbols[k];
            r.stop = { t: t, from: from, to: to, ms: 3 * (to - from) / SPEED * 1000 };
        });
    }
    function done() {
        busy = false;
        if (game) {
            var r = game.reels, n = r.filter(function (s) { return r.filter(function (q) { return q === s; }).length > 1; })[0];
            if (game.payout) {
                won = [0, 1, 2].filter(function (k) { return r[k] === n; });
                var row = document.querySelector('#smPay [data-n="' + n + '"]');
                if (row) row.classList.add('hit');
                glow();
            }
            G.landed(game);
        } else G.why(error);
        reels.forEach(function (r) { var c = {}, p = Math.round(r.pos); for (var i = -3; i < 4; i++) if (p + i in r.cells) c[i] = r.cells[p + i]; r.cells = c; r.pos = 0; r.ticked = 0; r.stop = null; });
        draw();
        button();
    }
    function glow() { if (!won || busy) return; draw(); requestAnimationFrame(glow); }
    function button() { if (!go) return; go.disabled = busy || !C.alive; $('whCost').textContent = G.fmt(G.bet()); G.lockBet(busy); }

    if (go) go.onclick = async function () {
        if (busy || !C.alive || !G.takeBet()) return;
        G.wake();
        busy = true;
        won = game = error = null;
        document.querySelectorAll('#smPay .hit').forEach(function (e) { e.classList.remove('hit'); });
        button();
        last = performance.now();
        requestAnimationFrame(step);
        try { game = await G.instant(0); G.say('Крутим…'); } catch (e) { error = e; }
        halt(game && game.reels);
    };
    new ResizeObserver(size).observe(cv);
    size();
    if (G.input) G.onBet(button);
})();
