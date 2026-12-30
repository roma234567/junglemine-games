/*
 * Offline strategy research page. Simulates the real-site Mines rules
 * (param=3: 5 rows x 6 cells, 3 mines per row, p_safe = 1/2, multipliers
 * x1.9 / x3.8 / x7.6 / x15.2 / x20, bet 250..10 000, payout floor(bet*M/100)).
 * Does not touch the local-api balance or make any network requests.
 */
(function () {
    'use strict';

    var W = window;
    var MINB = 250;
    var MAXB = 10000;
    var M = [190, 380, 760, 1520, 2000];

    var STRATS = {
        bold4: { label: 'Bold-4 — оптимум', kind: 'bold', k: 4 },
        bold3: { label: 'Bold-3', kind: 'bold', k: 3 },
        bold2: { label: 'Bold-2 (лучшая для 2 клеток)', kind: 'bold', k: 2 },
        allin3: { label: 'Один выстрел ×7,6 (3 клетки)', kind: 'allin', k: 3 },
        bold1: { label: 'Bold-1', kind: 'bold', k: 1 },
        bold5: { label: 'Bold-5', kind: 'bold', k: 5 },
        frac50_2: { label: '50% баланса (2 клетки)', kind: 'frac', k: 2, f: 0.50 },
        frac25_2: { label: '25% баланса (2 клетки)', kind: 'frac', k: 2, f: 0.25 },
        prev: { label: 'Как в попытке №1 (25%, затем под цель)', kind: 'prev', k: 2 },
        mart2: { label: 'Мартингейл ×2 (2 клетки)', kind: 'mart', k: 2 },
        flat4: { label: 'Флэт 250 (4 клетки)', kind: 'flat', k: 4 }
    };

    function needBet(B, target, k) {
        var c = M[k - 1] - 100;
        return Math.ceil((target - B) * 100 / c);
    }

    function betFor(st, B, target, state) {
        var cap = Math.min(MAXB, B), b;
        if (st.kind === 'bold') {
            b = Math.max(MINB, needBet(B, target, st.k));
        } else if (st.kind === 'allin') {
            b = cap;
        } else if (st.kind === 'frac') {
            b = Math.floor(B * st.f / 10) * 10;
            if (b < MINB) b = MINB;
        } else if (st.kind === 'flat') {
            b = MINB;
        } else if (st.kind === 'prev') {
            if (B < 12000) {
                b = Math.floor(B * 0.25 / 10) * 10;
                if (b < MINB) b = MINB;
            } else {
                b = Math.max(MINB, needBet(B, target, 2));
            }
        } else if (st.kind === 'mart') {
            b = state.prev;
        } else {
            b = MINB;
        }
        if (b > cap) b = cap;
        if (b < MINB || b > B) return 0;
        return b;
    }

    function oneRun(st, start, target, rnd) {
        var B = start, r = 0, state = { prev: MINB };
        while (B >= MINB && B < target && r < 100000) {
            var b = betFor(st, B, target, state);
            if (b < MINB || b > B) break;
            r++;
            var ok = true, j;
            for (j = 0; j < st.k; j++) {
                if (rnd() < 0.5) { ok = false; break; }
            }
            if (ok) {
                B = B - b + Math.floor(b * M[st.k - 1] / 100);
                if (st.kind === 'mart') state.prev = MINB;
            } else {
                B -= b;
                if (st.kind === 'mart') state.prev = Math.min(b * 2, MAXB);
            }
        }
        return { win: B >= target, rounds: r, balance: B };
    }

    function simulate(opts, onDone, onProgress) {
        var st = typeof opts.strategy === 'string' ? STRATS[opts.strategy] : opts.strategy;
        var start = Math.floor(opts.start), target = Math.floor(opts.target);
        var trials = Math.max(1, Math.floor(opts.trials));
        var rnd = Math.random;
        var wins = 0, sumRounds = 0, list = new Array(trials);
        var i = 0;
        var chunk = (st.kind === 'flat' || st.kind === 'prev') ? 500 : 2000;

        function step() {
            var end = Math.min(trials, i + chunk), res;
            for (; i < end; i++) {
                res = oneRun(st, start, target, rnd);
                if (res.win) wins++;
                sumRounds += res.rounds;
                list[i] = res.rounds;
            }
            if (i < trials) {
                if (onProgress) onProgress(i, trials);
                setTimeout(step, 0);
                return;
            }
            list.sort(function (a, b) { return a - b; });
            onDone({
                trials: trials,
                wins: wins,
                hit: wins / trials,
                avgRounds: sumRounds / trials,
                medianRounds: list[Math.floor(trials / 2)]
            });
        }
        setTimeout(step, 0);
    }

    function fmtInt(n) {
        return String(Math.floor(+n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    }
    function fmtPct(x) {
        return (x * 100).toFixed(2).replace('.', ',') + '%';
    }
    function fmtRounds(x) {
        if (x >= 100) return String(Math.round(x));
        if (x >= 10) return x.toFixed(1).replace('.', ',');
        return x.toFixed(2).replace('.', ',');
    }

    function init() {
        var doc = document;
        var byId = function (id) { return doc.getElementById(id); };
        var btn = byId('stRunBtn');
        if (!btn) return;
        var startEl = byId('stStart'), targetEl = byId('stTarget');
        var stratEl = byId('stStrategy'), runsEl = byId('stRuns');
        var outHit = byId('stHit'), outAvg = byId('stAvg'), outMed = byId('stMed');
        var note = byId('stOutNote'), bar = byId('stBarFill');
        var busy = false;

        btn.addEventListener('click', function () {
            if (busy) return;
            var start = parseInt(String(startEl.value).replace(/\s+/g, ''), 10);
            var target = parseInt(String(targetEl.value).replace(/\s+/g, ''), 10);
            if (!isFinite(start) || start < MINB) {
                note.textContent = 'Старт — целое число от 250.';
                return;
            }
            if (!isFinite(target) || target <= start) {
                note.textContent = 'Цель должна быть больше старта.';
                return;
            }
            var trials = parseInt(runsEl.value, 10) || 20000;
            busy = true;
            btn.disabled = true;
            btn.textContent = 'Считаем…';
            note.textContent = 'Симуляция без ставок: баланс клона не тратится.';
            if (bar) bar.style.width = '0%';
            simulate({ start: start, target: target, strategy: stratEl.value, trials: trials }, function (r) {
                busy = false;
                btn.disabled = false;
                btn.textContent = 'Прогнать ' + fmtInt(trials) + ' попыток';
                outHit.textContent = fmtPct(r.hit);
                outAvg.textContent = fmtRounds(r.avgRounds);
                outMed.textContent = fmtRounds(r.medianRounds);
                note.textContent = 'Успех ' + fmtInt(r.wins) + ' из ' + fmtInt(r.trials) + ' попыток. ' +
                    'Старт ' + fmtInt(start) + ' → цель ' + fmtInt(target) + ' · ' + STRATS[stratEl.value].label + '.';
                if (bar) bar.style.width = Math.min(100, r.hit * 100 * 4).toFixed(1) + '%';
            }, function (done, total) {
                var p = Math.round(done / total * 100);
                btn.textContent = 'Считаем… ' + p + '%';
                if (bar) bar.style.width = p + '%';
            });
        });
    }

    W.JMStrategies = {
        STRATS: STRATS,
        simulate: simulate,
        oneRun: oneRun,
        betFor: betFor,
        needBet: needBet,
        fmtPct: fmtPct,
        fmtInt: fmtInt
    };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
