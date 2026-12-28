(function () {
    var G = window.JMG, C = G.C, $ = G.$, PINS = 12;
    var cv = $('pkCanvas'), ctx = cv.getContext('2d'), slots = $('pkSlots'), go = $('whGo');
    var risk = 2, balls = [], hits = {}, busy = false, W = 0, H = 0, running = false, STEP = 230;
    var img = new Image();
    img.src = '../assets/img/mc/slime_ball.png';

    function short(m) { return String(m / 100); }
    function table() {
        slots.innerHTML = C.mult[risk].map(function (m) {
            return '<span class="' + (m >= 1000 ? 'top' : m >= 200 ? 'high' : m >= 100 ? 'mid' : '') + '">' + short(m) + '</span>';
        }).join('');
    }

    var gap = function () { return W / 14; }, rowY = function (r) { return H * (r + 1.2) / (PINS + 1.2); };
    function size() {
        var d = Math.min(2, window.devicePixelRatio || 1);
        W = cv.clientWidth; H = cv.clientHeight;
        cv.width = W * d; cv.height = H * d;
        ctx.setTransform(d, 0, 0, d, 0, 0);
        draw(performance.now());
    }
    function draw(t) {
        var s = gap(), pin = Math.max(2.2, s * .1), css = getComputedStyle(cv).getPropertyValue('--wh-text');
        ctx.clearRect(0, 0, W, H);
        for (var r = 0; r < PINS; r++) for (var j = -1; j <= r + 1; j++) {
            var k = r + ':' + j, lit = hits[k] ? Math.max(0, 1 - (t - hits[k]) / 350) : 0;
            ctx.beginPath();
            ctx.arc(W / 2 + (j - r / 2) * s, rowY(r), pin * (1 + lit * .7), 0, 7);
            ctx.fillStyle = lit ? '#72eb00' : css;
            ctx.globalAlpha = lit ? 1 : .8;
            ctx.fill();
        }
        ctx.globalAlpha = 1;
        balls.forEach(function (b) {
            var u = (t - b.t0) / STEP, i = Math.floor(u), f = u - i, x, y;
            if (i < 0) return;
            if (i === 0) { x = W / 2; y = rowY(0) - (1 - f * f) * (rowY(0) + s) - s * .4; }
            else {
                var n = Math.min(i, PINS), right = 0;
                for (var q = 0; q < n - 1; q++) right += +b.path[q];
                var x0 = right - (n - 1) / 2, x1 = x0 + (+b.path[n - 1] ? .5 : -.5), y0 = rowY(n - 1) - s * .4;
                var y1 = n < PINS ? rowY(n) - s * .4 : H + s * .2;
                f = Math.min(1, f);
                x = W / 2 + (x0 + (x1 - x0) * f) * s;
                y = y0 + (y1 - y0) * (1.8 * f * f - .8 * f);
            }
            if (i > b.hit && i <= PINS) {
                for (b.hit = i, q = 0, right = 0; q < i - 1; q++) right += +b.path[q];
                hits[(i - 1) + ':' + right] = t;
                G.note(520 + 45 * i, 0, .07, .07);
            }
            var z = Math.max(13, s * .95);
            ctx.save();
            ctx.translate(x, y);
            ctx.rotate(u * .9 * b.spin);
            ctx.imageSmoothingEnabled = false;
            if (img.complete && img.naturalWidth) ctx.drawImage(img, -z / 2, -z / 2, z, z);
            ctx.restore();
        });
    }
    function frame(t) {
        balls = balls.filter(function (b) {
            if (t - b.t0 < STEP * (PINS + 1)) return true;
            var e = b.risk === risk ? slots.children[b.path.split('1').length - 1] : null;
            if (e) { e.classList.remove('pop'); void e.offsetWidth; e.classList.add('pop'); }
            G.landed(b.g);
            return false;
        });
        draw(t);
        running = balls.length > 0 || Object.keys(hits).some(function (k) { return t - hits[k] < 350; });
        if (running) requestAnimationFrame(frame);
        buttons();
    }
    function start() { if (!running) { running = true; requestAnimationFrame(frame); } }

    function buttons() {
        if (go) {
            go.disabled = busy || !C.alive || balls.length > 4;
            $('whCost').textContent = G.fmt(G.bet());
        }
        document.querySelectorAll('#pkRisk button').forEach(function (b) { b.disabled = busy || balls.length > 0; b.setAttribute('aria-pressed', +b.dataset.n === risk); });
    }
    document.querySelectorAll('#pkRisk button').forEach(function (b) { b.onclick = function () { risk = +b.dataset.n; table(); buttons(); }; });
    if (go) go.onclick = async function () {
        if (busy || !C.alive || !G.takeBet()) return;
        G.wake();
        busy = true;
        buttons();
        try {
            var g = await G.instant(risk);
            balls.push({ g: g, path: g.path, risk: risk, t0: performance.now(), hit: 0, spin: Math.random() < .5 ? -1 : 1 });
            G.say('Шарик летит…');
            start();
        } catch (e) { G.why(e); }
        busy = false;
        buttons();
    };
    table();
    new ResizeObserver(size).observe(cv);
    size();
    if (G.input) G.onBet(buttons); else buttons();
})();
