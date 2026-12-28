(function () {
    var G = window.JMG, C = G.C, $ = G.$;
    var board = $('mnBoard'), go = $('whGo'), game = null, busy = false, count = C.count, shown = 0;
    var live = function () { return game && game.status === 'live'; };

    function table() { return game ? game.mult || C.mult[game.param] : C.mult[count]; }

    function width() { return game && game.cells || C.cells[(game ? game.param : count) - 1] || 5; }

    function draw() {
        var t = table(), cells = width(), picks = game && game.picks || [], html = '';
        for (var r = 0; r < t.length; r++) {
            var now = live() && r === picks.length, done = r < picks.length;
            html += '<div class="mn-row' + (now ? ' now' : !done ? '' : game.mines && game.mines[r].indexOf(picks[r]) >= 0 ? ' lost' : ' done') + '">';
            for (var c = 0; c < cells; c++) {
                var mine = game && game.mines && game.mines[r].indexOf(c) >= 0, mineHit = done && picks[r] === c && mine;
                var cls = mineHit ? 'hit' : done && picks[r] === c ? 'gem' : mine ? 'tnt' : '';
                var name = 'Ряд ' + (r + 1) + ', клетка ' + (c + 1) + (cls ? cls === 'gem' ? ', чисто' : ', мина' : '');
                html += '<button type="button" class="mn-cell ' + cls + (r === shown - 1 && cls && cls !== 'tnt' ? ' pop' : '') + '" data-r="' + r + '" data-c="' + c + '" aria-label="' + name + '"' + (now && !busy ? '' : ' disabled') + '></button>';
            }
            html += '<b>' + G.mult(t[r]) + '</b></div>';
        }
        board.style.setProperty('--cells', cells);
        board.innerHTML = html;
        board.classList.toggle('over', !!(game && game.mines));
    }

    function button() {
        if (!go) return;
        var on = live(), n = on ? game.picks.length : 0;
        go.classList.toggle('cash', on);
        if (on) go.textContent = n ? 'Забрать ' + G.fmt(game.bet * game.mult[n - 1] / 100) : 'Откройте клетку';
        else go.innerHTML = 'Играть за <span id="whCost">' + G.fmt(G.bet()) + '</span>';
        go.disabled = busy || (on ? !n : !C.alive);
        G.lockBet(busy || on);
        document.querySelectorAll('#mnCount button').forEach(function (b) {
            b.disabled = busy || on;
            b.setAttribute('aria-pressed', +b.dataset.n === count);
        });
    }
    function paint() { draw(); button(); }
    function hint() {
        var n = game.picks.length;
        G.say(n ? 'Можно забрать ' + G.fmt(game.bet * game.mult[n - 1] / 100) + ' или идти дальше' : 'Выберите клетку в первом ряду');
    }

    function finish() {
        G.history(game);
        if (game.status === 'paid') {
            G.win();
            G.say('Выигрыш ' + G.fmt(game.payout) + ', множитель ' + G.mult(game.multiplier), 'good');
            G.credited(game);
        } else {
            G.boom();
            G.say('Мина! Ставка ' + G.fmt(game.bet) + ' ушла в пул', 'bad');
        }
    }

    function apply(g) {
        if (!g.status) { G.say(g.error || 'Не получилось, попробуйте ещё раз', 'bad'); return; }
        var was = live(), before = game ? game.picks.length : 0;
        game = g;
        shown = g.picks.length > before ? g.picks.length : 0;
        if (g.status === 'live') {
            hint();
            if (shown) G.note(440 * Math.pow(1.12, g.picks.length), 0, .22, .15);
        } else if (was) finish();
    }

    async function move(data) {
        if (busy || !live()) return;
        busy = true;
        button();
        board.classList.add('wait');
        G.wake();
        try {
            apply(await G.sure(Object.assign({ id: game.id }, data)));
        } catch (e) {
            G.say('Нет связи с сайтом. Обновите страницу: игра продолжится с этого места', 'bad');
        }
        busy = false;
        board.classList.remove('wait');
        paint();
    }

    async function begin(id) {
        busy = true;
        button();
        G.say('Отправляем ставку на сервер…');
        try {
            if (!id) {
                var r = await G.post({ action: 'bet', bet: G.bet(), param: count });
                if (!r.id) throw new Error(r.error);
                id = r.id;
            }
            var g = await G.until(id, function (x) { return x.status !== 'wait'; });
            if (!g) throw new Error('Нет ответа. Обновите страницу: если ставка списана, игра продолжится');
            G.setBalance(g.balance);
            if (g.status === 'void') throw new Error(g.error);
            game = g;
            shown = 0;
            count = g.param;
            G.input.value = g.bet;
            if (g.status === 'live') hint();
        } catch (e) {
            G.say(e instanceof TypeError || e instanceof SyntaxError || !e.message ? 'Нет связи с сайтом. Обновите страницу' : e.message, 'bad');
        }
        busy = false;
        paint();
    }

    board.onclick = function (e) {
        var b = e.target.closest('.mn-cell');
        if (b && !b.disabled) { b.classList.add('ask'); move({ action: 'pick', row: b.dataset.r, cell: b.dataset.c }); }
    };
    if (go) go.onclick = function () {
        if (busy) return;
        G.wake();
        if (live()) { move({ action: 'cash' }); return; }
        if (!C.alive || !G.takeBet()) return;
        game = null;
        draw();
        begin();
    };
    document.querySelectorAll('#mnCount button').forEach(function (b) {
        b.onclick = function () { if (busy || live()) return; count = +b.dataset.n; game = null; if (go) paint(); else { draw(); document.querySelectorAll('#mnCount button').forEach(function (x) { x.setAttribute('aria-pressed', x === b); }); } };
    });
    if (G.input) G.onBet(button);

    if (C.current && C.current.status === 'live') { game = C.current; hint(); }
    paint();
    if (C.current && C.current.status === 'wait') begin(C.current.id);
})();
