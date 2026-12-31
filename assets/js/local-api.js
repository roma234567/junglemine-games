/*
 * Local backend shim for the JungleMine games clone.
 * Loaded BEFORE the game scripts. Intercepts /ajax/games.php and /ajax/wheel.php
 * and keeps balance / history in localStorage. No network requests leave the browser.
 */
(function () {
    'use strict';

    var W = window;
    var KEY = 'jmclone.v1';
    var INITIAL_BALANCE = 3000;
    var MIN_BET = 250;
    var MAX_BET = Infinity; // bets have no ceiling at all: only the balance and MIN_BET matter
    var POOL_FAKE = 742000;
    // Luck ("удача"): percent 0..1000. Each outcome is re-rolled 1 + floor(luck/100) times
    // (the fractional part adds one more try with that probability) and the best one counts.
    var LUCK_MAX = 1000;

    // Wheel: multipliers (hundredths) and sector weights, RTP 81.75%
    var SECTORS = [30, 50, 70, 100, 130, 170, 250, 500, 1000, 2000, 5000];
    var SECTOR_W = [0.20, 0.27, 0.27, 0.11, 0.075, 0.04, 0.022, 0.009, 0.0028, 0.001, 0.0002];

    // Plinko: 12 rows, 13 slots; multipliers match JMGame.mult
    var PLINKO_MULT = {
        1: [930, 280, 145, 130, 100, 90, 45, 90, 100, 130, 145, 280, 930],
        2: [1500, 1000, 370, 185, 100, 55, 25, 55, 100, 185, 370, 1000, 1500],
        3: [1500, 1500, 860, 210, 70, 20, 20, 20, 70, 210, 860, 1500, 1500]
    };

    // Slots: symbols [tnt, iron_ingot, gold_ingot, sapphire, diamond, nether_star]
    var SLOT_CHANCE = [0.20, 0.24, 0.20, 0.16, 0.12, 0.08];
    var SLOT_PAIR = [0, 90, 135, 210, 330, 530];       // x0.9, x1.35, x2.1, x3.3, x5.3 (hundredths)
    var SLOT_TRIPLE = [0, 530, 940, 1600, 3300, 5000]; // x5.3, x9.4, x16, x33, x50

    // Mines: mine counts 1..4, cells per row, multipliers (hundredths)
    var MINES_MULT = {
        1: [118, 148, 185, 231, 289, 362, 452, 566, 707, 884],
        2: [158, 263, 439, 733, 1221, 2000],
        3: [190, 380, 760, 1520, 2000],
        4: [221, 517, 1206, 2000]
    };
    var MINES_CELLS = [5, 5, 6, 7];

    // Pig ("Свинка"): jars/wells on a road with TNT minecarts. Multipliers (hundredths);
    // "Тяжёлая" matches the real RubUP screenshot exactly, other modes are clone tuning.
    var PIG_MODES = {
        1: { name: 'Лёгкая', period: 4600, travel: 1900, hit: 240, land: 480,
            mult: [108, 116, 125, 135, 146, 158, 171, 185, 201, 218, 237, 257, 279, 303, 330, 359] },
        2: { name: 'Средняя', period: 3800, travel: 1600, hit: 210, land: 430,
            mult: [112, 126, 142, 160, 180, 203, 229, 258, 291, 328, 370, 418, 472, 533, 602] },
        3: { name: 'Тяжелая', period: 3100, travel: 1350, hit: 190, land: 400,
            mult: [119, 147, 184, 232, 297, 384, 505, 673, 913, 1265, 1792, 2607, 3911, 6084] },
        4: { name: 'Хардкор', period: 2500, travel: 1100, hit: 170, land: 360,
            mult: [140, 200, 290, 420, 610, 890, 1300, 1900, 2800, 4100, 6100, 9200] }
    };
    var PIG_FIRST_BASE = 1400;   // first cart passes lane 1 at created + 1400..1799 ms
    var PIG_FIRST_STEP = 520;    // each next lane's first cart is 520 ms later
    var PIG_FIRST_JITTER = 400;
    var PIG_LUCK_DODGE = 0.35;   // chance per luck attempt to dodge a TNT minecart
    var PIG_JUMP_CD = 300;       // ms between jumps (server-side anti-spam / jump animation)

    // Crash: fitted distribution (n=351): P(crash=1.00)=h, tail (1-h)*c^-alpha, cap x25
    var CRASH_H = 0.01425;
    var CRASH_ALPHA = 1.1292;
    var CRASH_CAP = 2500;
    var CRASH_GROWTH = 0.08;
    var CRASH_GAP = 12100;
    var CRASH_OVER = 4500;
    var CRASH_LOCK = 300;
    var CRASH_SEED_HIST = [278, 2500, 474, 578, 105, 178, 394, 155, 838, 155, 101, 104, 926, 103, 117, 127, 753, 1030, 227, 618];

    // Race: cycle 51s = wait 30s + run 14s + over 7s; P(lane) ~ d^-beta
    var RACE_BETA = 0.772;
    var RACE_CYCLE = 51000;
    var RACE_RUN = 14000;
    var RACE_OVER = 7000;
    var RACE_LOCK = 300;
    var RACE_RANKS = [[215, 264, 315], [295, 340, 455], [395, 480, 650], [525, 650, 920], [690, 845, 1205]];

    // Credits: banks, rates 0..45 (mostly 5..35), term depends on amount and rate
    var CREDIT_MIN = 500;
    var CREDIT_BANKS = [
        { id: 'start', name: 'Стартовый банк', min: 0, maxSum: 20000, rate: [25, 45], note: 'Первый кредит даже без истории' },
        { id: 'forest', name: 'Лесной банк', min: 1.5, maxSum: 60000, rate: [15, 45], note: 'Для тех, кто уже возвращал долги' },
        { id: 'emerald', name: 'Изумрудный банк', min: 3, maxSum: 150000, rate: [5, 40], note: 'Крупные суммы под разумный процент' },
        { id: 'diamond', name: 'Алмазный банк', min: 4, maxSum: 300000, rate: [2, 32], note: 'Низкие ставки для надёжных заёмщиков' },
        { id: 'nether', name: 'Незер-банк', min: 4.7, maxSum: 800000, rate: [0, 22], note: 'Лучшие условия для идеальной истории' }
    ];
    var CREDIT_BLOCK_MS = 3 * 3600 * 1000;
    var CREDIT_LATE_PCT = 0.15;
    var CREDIT_DEFAULT_PCT = 0.5;
    var CREDIT_EXTRA_MS = 3600 * 1000;
    var CREDIT_RATE_ONTIME = 5;
    var CREDIT_RATE_LATE = 2;
    var CREDIT_RATE_DEFAULT = 0;

    var NAMES = ['Steve', 'Alex', 'KiriLL_777', 'Danya', 'maksim2010', 'CraftMan', 'GreenLeaf', 'SapphireKing',
        'Emerald', 'xX_Danil_Xx', 'Tuman', 'Barsik', 'Kotik', 'Sema', 'Timur', 'Vlad', 'Masha', 'Sasha',
        'Dima', 'Artem', 'Egor', 'Bogdan', 'Roma', 'Denis', 'Petya', 'Kolya', 'Vanya', 'NoobMaster', 'ProGamer', 'shrek228'];

    // ---------- RNG ----------
    function hash32(x) {
        x = x >>> 0;
        x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
        x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
        x = x ^ (x >>> 16);
        return x >>> 0;
    }
    function mulberry(a) {
        a = a >>> 0;
        return function () {
            a = (a + 0x6D2B79F5) | 0;
            var t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }
    function seedOf(str) {
        var h = 2166136261;
        str = String(str);
        for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
        return h >>> 0;
    }
    function weightedPick(weights, rnd) {
        var x = rnd(), acc = 0;
        for (var i = 0; i < weights.length; i++) { acc += weights[i]; if (x < acc) return i; }
        return weights.length - 1;
    }
    function intOf(v) {
        if (typeof v === 'number') return isFinite(v) && Math.floor(v) === v ? v : NaN;
        var s = String(v == null ? '' : v).replace(/\s+/g, '');
        if (!/^-?\d+$/.test(s)) return NaN;
        return parseInt(s, 10);
    }
    function fmt(n) {
        n = Math.floor(+n || 0);
        if (Math.abs(n) >= 100000000) {
            return (n < 0 ? '-' : '') + String(Math.floor(Math.abs(n) / 1000000)).replace(/\B(?=(\d{3})+$)/g, ' ') + 'млн';
        }
        return String(n).replace(/\B(?=(\d{3})+$)/g, ' ');
    }

    // ---------- Luck (admin "удача" / "подкрутка") ----------
    function luckOf(s) {
        var l = +((s && s.luck) || 0);
        if (!isFinite(l) || l < 0) return 0;
        return l > LUCK_MAX ? LUCK_MAX : l;
    }
    // Best-of-N attempts: 1 + floor(luck/100), plus one extra with probability (luck % 100)/100.
    function luckAttempts(luck, fracRoll) {
        luck = +luck || 0;
        if (!isFinite(luck) || luck <= 0) return 1;
        if (luck > LUCK_MAX) luck = LUCK_MAX;
        var whole = Math.floor(luck / 100 + 1e-9);
        var frac = luck - whole * 100;
        var n = 1 + whole;
        if (frac > 0.0001 && (fracRoll == null ? Math.random() : fracRoll) < frac / 100) n += 1;
        return n;
    }

    // ---------- State ----------
    var mem = null;

    function defaults(now) {
        return {
            v: 1,
            balance: INITIAL_BALANCE,
            luck: 0,
            nextId: 10000 + (Math.floor(now / 1000) % 90000) * 10,
            hist: { wheel: [], plinko: [], slots: [], mines: [], crash: [], race: [], pig: [] },
            instant: {},
            wheelSpins: {},
            mines: null,
            pig: null,
            crashQueue: null,
            crashBets: {},
            crashSched: null,
            crashNextId: null,
            crashHist: null,
            crashLast: null,
            raceEpoch: 0,
            raceBaseId: 0,
            raceLast: null,
            raceBets: {},
            credit: null,
            creditSum: 0,
            creditCount: 0,
            creditBlockUntil: 0,
            creditOffers: {},
            creditLast: null,
            pendingNotices: []
        };
    }

    function normalize(raw, now) {
        var d = defaults(now);
        if (!raw || typeof raw !== 'object' || raw.v !== 1) return d;
        var s = d;
        for (var k in raw) if (Object.prototype.hasOwnProperty.call(raw, k)) s[k] = raw[k];
        s.balance = Math.max(0, Math.floor(+s.balance || 0));
        s.luck = Math.max(0, Math.min(LUCK_MAX, Math.round((+s.luck || 0) * 10) / 10));
        if (!isFinite(s.luck)) s.luck = 0;
        s.nextId = Math.max(1, Math.floor(+s.nextId || d.nextId));
        s.hist = s.hist && typeof s.hist === 'object' ? s.hist : {};
        var hk = ['wheel', 'plinko', 'slots', 'mines', 'crash', 'race', 'pig'];
        for (var i = 0; i < hk.length; i++) if (!Array.isArray(s.hist[hk[i]])) s.hist[hk[i]] = [];
        if (!s.instant || typeof s.instant !== 'object') s.instant = {};
        if (!s.wheelSpins || typeof s.wheelSpins !== 'object') s.wheelSpins = {};
        if (!s.crashBets || typeof s.crashBets !== 'object') s.crashBets = {};
        if (!s.raceBets || typeof s.raceBets !== 'object') s.raceBets = {};
        if (!s.crashSched || !Array.isArray(s.crashSched.rounds)) s.crashSched = null;
        if (s.mines && typeof s.mines !== 'object') s.mines = null;
        if (s.pig && typeof s.pig !== 'object') s.pig = null;
        if (s.crashQueue && typeof s.crashQueue !== 'object') s.crashQueue = null;
        if (!s.raceEpoch) s.raceEpoch = 0;
        if (!s.raceBaseId) s.raceBaseId = 0;
        if (!s.credit || typeof s.credit !== 'object') s.credit = null;
        if (typeof s.creditSum !== 'number' || !isFinite(s.creditSum)) s.creditSum = 0;
        if (typeof s.creditCount !== 'number' || !isFinite(s.creditCount) || s.creditCount < 0) s.creditCount = 0;
        if (typeof s.creditBlockUntil !== 'number' || !isFinite(s.creditBlockUntil)) s.creditBlockUntil = 0;
        if (!s.creditOffers || typeof s.creditOffers !== 'object') s.creditOffers = {};
        if (!Array.isArray(s.pendingNotices)) s.pendingNotices = [];
        if (!s.flash || typeof s.flash !== 'object' || !s.flash.text) s.flash = null;
        return s;
    }

    function load() {
        try {
            if (typeof localStorage !== 'undefined') {
                var raw = localStorage.getItem(KEY);
                if (!raw) return normalize(mem, Date.now());
                return normalize(JSON.parse(raw), Date.now());
            }
        } catch (e) { /* storage unavailable — use memory */ }
        return normalize(mem, Date.now());
    }
    var saveHooks = [];
    var resetHooks = [];
    function save(s) {
        s.savedAt = Date.now();
        mem = s;
        try { if (typeof localStorage !== 'undefined') localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) { /* ignore */ }
        for (var i = 0; i < saveHooks.length; i++) {
            try { saveHooks[i](s); } catch (e) { /* ignore */ }
        }
    }
    // Replace the state with an externally stored one (cloud sync); does not fire save hooks.
    function setState(raw) {
        var s = normalize(raw, Date.now());
        mem = s;
        try { if (typeof localStorage !== 'undefined') localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) { /* ignore */ }
        syncDomBalance(s);
        return s;
    }
    function newId(s) { return s.nextId++; }
    function trimMap(map, max) {
        var keys = Object.keys(map);
        if (keys.length <= max) return;
        keys.sort(function (a, b) { return (+a || 0) - (+b || 0); });
        for (var i = 0; i < keys.length - max; i++) delete map[keys[i]];
    }
    function recordPlay(s, game, mult, payout, bet) {
        var arr = s.hist[game] || (s.hist[game] = []);
        arr.unshift({ m: Math.round(mult), payout: Math.round(payout), bet: Math.round(bet) });
        if (arr.length > 8) arr.length = 8;
    }
    function betError(bet) {
        if (!(bet >= MIN_BET)) return 'Ставка от ' + fmt(MIN_BET) + ' сапфиров';
        return '';
    }

    // ---------- Credits (banks) ----------
    function durText(ms) {
        var totalSec = Math.max(0, Math.round(ms / 1000));
        if (totalSec < 60) return totalSec + ' с';
        var totalMin = Math.round(totalSec / 60);
        var d = Math.floor(totalMin / 1440), h = Math.floor(totalMin % 1440 / 60), m = totalMin % 60;
        if (d > 0) return d + ' д' + (h ? ' ' + h + ' ч' : '');
        if (h > 0) return h + ' ч' + (m ? ' ' + m + ' мин' : '');
        return totalMin + ' мин';
    }
    function whenText(ts, now) {
        var d = new Date(ts), p = function (n) { return (n < 10 ? '0' : '') + n; };
        var t = p(d.getHours()) + ':' + p(d.getMinutes());
        var now2 = new Date(now == null ? Date.now() : now);
        var same = d.getFullYear() === now2.getFullYear() && d.getMonth() === now2.getMonth() && d.getDate() === now2.getDate();
        return same ? t : p(d.getDate()) + '.' + p(d.getMonth() + 1) + ' ' + t;
    }
    function findBank(id) {
        for (var i = 0; i < CREDIT_BANKS.length; i++) if (CREDIT_BANKS[i].id === id) return CREDIT_BANKS[i];
        return null;
    }
    function creditScore(s) {
        return s.creditCount > 0 ? s.creditSum / s.creditCount : 0;
    }
    function bankLimit(s, bank) {
        var sc = Math.max(0, Math.min(5, creditScore(s)));
        var lim = bank.maxSum * (0.35 + 0.65 * sc / 5);
        return Math.max(CREDIT_MIN, Math.floor(lim / 500) * 500);
    }
    function creditFeePerBet(principal) {
        // +0.1% of the outstanding credit for every bet
        return Math.max(1, Math.round(principal * 0.001));
    }
    function creditTermBounds(amount, rate) {
        // Examples: 10 000 @ 10% -> 3..12 h; 10 000 @ 2% -> 1..6 h; 100 000 @ 40% -> 2..5 days
        var A = Math.max(0.01, amount / 10000), R = Math.max(0, Math.min(45, rate));
        var lo = Math.pow(A, 0.73) * (1 + R / 5);
        var hi = lo * (2 + 4 / (1 + A));
        lo = Math.max(1, lo);
        if (hi < lo + 1) hi = lo + 1;
        return { loH: lo, hiH: hi };
    }
    function rollRate(bank) {
        var x = Math.random(), v;
        if (x < 0.12) v = Math.random() * 5;                                  // 0..5
        else if (x < 0.90) v = 5 + 30 * (Math.random() + Math.random()) / 2;  // 5..35, mode ~20
        else v = 35 + Math.random() * 10;                                     // 35..45
        v = Math.round(v);
        v = Math.max(0, Math.min(45, v));
        if (v < bank.rate[0]) v = bank.rate[0];
        if (v > bank.rate[1]) v = bank.rate[1];
        return v;
    }
    function pushNotice(s, text, kind, now) {
        s.pendingNotices.push({ text: text, kind: kind || 'info', at: Math.round(now == null ? Date.now() : now) });
        if (s.pendingNotices.length > 10) s.pendingNotices.splice(0, s.pendingNotices.length - 10);
    }
    function closeCreditRecord(s, c, rating, how, now) {
        c.closedAt = now;
        c.how = how;
        s.creditSum += rating;
        s.creditCount += 1;
        s.creditLast = {
            id: c.id, bank: c.bank, bankName: c.bankName, principal: c.principal, rate: c.rate,
            due: c.due, rating: rating, how: how, at: Math.round(now)
        };
        s.credit = null;
    }
    // Applies the overdue penalties for a credit that is past its deadline.
    function creditTick(s, now) {
        var c = s.credit;
        if (!c) return false;
        var changed = false;
        if (c.stage === 0 && now >= c.deadline) {
            // Initial term is over: seize 15% of the current balance, extend by 1 hour, notify.
            var cut = Math.floor(s.balance * CREDIT_LATE_PCT);
            s.balance -= cut;
            c.stage = 1;
            c.penaltyLate = cut;
            c.deadline = c.deadline + CREDIT_EXTRA_MS;
            pushNotice(s, 'Просрочка по кредиту: списано 15% баланса (' + fmt(cut) + ' сапфиров), на погашение добавлен 1 час', 'warn', now);
            changed = true;
        }
        if (c.stage === 1 && now >= c.deadline) {
            // Still unpaid after the extra hour: seize 50% of the balance, default, block credits for 3 hours.
            var cut2 = Math.floor(s.balance * CREDIT_DEFAULT_PCT);
            s.balance -= cut2;
            c.penaltyDefault = cut2;
            closeCreditRecord(s, c, CREDIT_RATE_DEFAULT, 'default', now);
            s.creditBlockUntil = now + CREDIT_BLOCK_MS;
            pushNotice(s, 'Кредит не погашен: списано 50% баланса (' + fmt(cut2) + ' сапфиров), кредиты заблокированы на 3 часа', 'bad', now);
            changed = true;
        }
        return changed;
    }
    // Every bet adds +0.1% of the outstanding credit to the amount to repay.
    function creditBetFee(s) {
        if (!s.credit) return 0;
        var c = s.credit, fee = c.feePerBet;
        c.fees += fee;
        c.due += fee;
        return fee;
    }
    function creditView(c, s, now) {
        if (!c) return null;
        return {
            id: c.id, bank: c.bank, bankName: c.bankName, principal: c.principal, rate: c.rate,
            interest: c.interest, baseDue: c.baseDue, fees: c.fees, feePerBet: c.feePerBet, due: c.due,
            stage: c.stage, overdue: c.stage > 0, takenAt: c.takenAt, initialDeadline: c.initialDeadline,
            deadline: c.deadline, termMs: c.initialDeadline - c.takenAt, left: Math.max(0, c.deadline - now),
            balance: s.balance, canRepay: s.balance >= c.due
        };
    }
    function creditStatusView(s, now) {
        var sc = creditScore(s), blocked = s.creditBlockUntil > now;
        var banks = CREDIT_BANKS.map(function (b) {
            var ok = sc + 1e-9 >= b.min;
            return {
                id: b.id, name: b.name, min: b.min, maxSum: b.maxSum, rateMin: b.rate[0], rateMax: b.rate[1],
                note: b.note, limit: bankLimit(s, b), available: !blocked && ok,
                reason: blocked ? ('Заблокировано до ' + whenText(s.creditBlockUntil, now)) : (ok ? '' : 'Нужен рейтинг от ' + b.min.toFixed(1))
            };
        });
        return {
            now: Math.round(now), score: Math.round(sc * 100) / 100, scoreText: sc.toFixed(1), closed: s.creditCount,
            blockUntil: blocked ? Math.round(s.creditBlockUntil) : 0, blockLeft: blocked ? Math.max(0, s.creditBlockUntil - now) : 0,
            active: creditView(s.credit, s, now), banks: banks, minAmount: CREDIT_MIN, last: s.creditLast || null
        };
    }
    function creditApi(s, p, now) {
        var action = p.action || 'status';
        if (action === 'status') return creditStatusView(s, now);
        if (action === 'offer') {
            var bank = findBank(p.bank);
            if (!bank) return { error: 'Банк не найден' };
            if (s.credit) return { error: 'Сначала погасите текущий кредит' };
            if (s.creditBlockUntil > now) return { error: 'Кредиты заблокированы до ' + whenText(s.creditBlockUntil, now) };
            var sc = creditScore(s);
            if (sc + 1e-9 < bank.min) return { error: 'Нужен кредитный рейтинг от ' + bank.min.toFixed(1) + ', у вас ' + sc.toFixed(1) };
            var rate = rollRate(bank);
            var limit = bankLimit(s, bank);
            var id = newId(s);
            s.creditOffers[id] = { id: id, bank: bank.id, rate: rate, limit: limit, at: now };
            trimMap(s.creditOffers, 30);
            save(s);
            return {
                offer: id, bank: bank.id, bankName: bank.name, rate: rate, limit: limit, minAmount: CREDIT_MIN,
                score: Math.round(sc * 100) / 100, scoreText: sc.toFixed(1)
            };
        }
        if (action === 'take') {
            var offer = s.creditOffers[intOf(p.offer)];
            if (!offer) return { error: 'Предложение устарело, выберите банк заново' };
            if (s.credit) return { error: 'Сначала погасите текущий кредит' };
            if (s.creditBlockUntil > now) return { error: 'Кредиты заблокированы до ' + whenText(s.creditBlockUntil, now) };
            var bank2 = findBank(offer.bank);
            if (!bank2) return { error: 'Банк не найден' };
            var sc2 = creditScore(s);
            if (sc2 + 1e-9 < bank2.min) return { error: 'Нужен кредитный рейтинг от ' + bank2.min.toFixed(1) + ', у вас ' + sc2.toFixed(1) };
            var amount = intOf(p.amount);
            var lim = Math.min(bankLimit(s, bank2), offer.limit);
            if (!(amount >= CREDIT_MIN)) return { error: 'Минимальная сумма кредита ' + fmt(CREDIT_MIN) + ' сапфиров' };
            if (amount > lim) return { error: 'Максимальная сумма для вас ' + fmt(lim) + ' сапфиров' };
            var rate2 = offer.rate;
            var tb = creditTermBounds(amount, rate2);
            var loMs = Math.ceil(tb.loH * 3600e3 / 60000) * 60000, hiMs = Math.floor(tb.hiH * 3600e3 / 60000) * 60000;
            var termMs = Math.round((loMs + (hiMs - loMs) * Math.random()) / 300000) * 300000;
            if (termMs < loMs) termMs = loMs;
            if (termMs > hiMs) termMs = hiMs;
            delete s.creditOffers[offer.id];
            var interest = Math.round(amount * rate2 / 100);
            var c = {
                id: newId(s), bank: bank2.id, bankName: bank2.name, principal: amount, rate: rate2,
                interest: interest, baseDue: amount + interest, fees: 0, due: amount + interest,
                feePerBet: creditFeePerBet(amount), takenAt: now, initialDeadline: now + termMs,
                deadline: now + termMs, stage: 0
            };
            s.credit = c;
            s.balance += amount;
            var takeNotice = 'Кредит выдан: +' + fmt(amount) + ' сапфиров · ' + bank2.name + ', ставка ' + rate2 + '%, вернуть до ' + whenText(c.deadline, now);
            pushNotice(s, takeNotice, 'good', now);
            save(s);
            return { credit: creditView(c, s, now), balance: s.balance, termMs: termMs, notice: takeNotice };
        }
        if (action === 'repay') {
            var c2 = s.credit;
            if (!c2) return { error: 'Нет активного кредита' };
            if (s.balance < c2.due) return { error: 'Не хватает сапфиров: нужно ' + fmt(c2.due) + ', на балансе ' + fmt(s.balance) };
            var rating = c2.stage === 0 ? CREDIT_RATE_ONTIME : CREDIT_RATE_LATE;
            var paid = c2.due;
            s.balance -= paid;
            c2.paid = paid;
            closeCreditRecord(s, c2, rating, c2.stage === 0 ? 'repaid' : 'late', now);
            var sc3 = creditScore(s);
            var repayNotice = 'Кредит погашен: ' + fmt(paid) + ' сапфиров · оценка ' + rating + ' из 5 · рейтинг ' + sc3.toFixed(1);
            pushNotice(s, repayNotice, 'good', now);
            save(s);
            return { repaid: paid, balance: s.balance, rating: rating, score: Math.round(sc3 * 100) / 100, scoreText: sc3.toFixed(1), closed: s.creditCount, credit: null, notice: repayNotice };
        }
        return { error: 'Неизвестное действие' };
    }

    // ---------- Wheel ----------
    function wheelApi(s, method, p, now) {
        var action = p.action;
        if (action === 'balance') return { id: 'b' + (s.nextId++) };
        if (action === 'status') {
            var id = String(p.id == null ? '' : p.id);
            if (id.charAt(0) === 'b') return { status: 'done', id: id, balance: s.balance };
            var res = s.wheelSpins[id];
            if (!res) return { error: 'Ставка не найдена' };
            return { status: 'done', id: res.id, bet: res.bet, sector: res.sector, multiplier: res.multiplier, payout: res.payout, balance: res.balance };
        }
        if (action === 'spin') {
            var bet = intOf(p.bet);
            var err = betError(bet);
            if (err) return { error: err };
            if (s.balance < bet) return { error: 'Не хватает сапфиров' };
            var wAttempts = luckAttempts(luckOf(s), Math.random());
            var sector = 0, mult = 0;
            for (var wa = 0; wa < wAttempts; wa++) {
                var wSec = weightedPick(SECTOR_W, Math.random);
                if (SECTORS[wSec] > mult) { sector = wSec; mult = SECTORS[wSec]; }
            }
            var payout = Math.floor(bet * mult / 100);
            s.balance = s.balance - bet + payout;
            creditBetFee(s);
            var sid = newId(s);
            s.wheelSpins[sid] = { id: sid, bet: bet, sector: sector, multiplier: mult, payout: payout, balance: s.balance };
            trimMap(s.wheelSpins, 30);
            recordPlay(s, 'wheel', mult, payout, bet);
            save(s);
            return { id: sid };
        }
        return { error: 'Неизвестное действие' };
    }

    // ---------- Plinko / Slots (instant) ----------
    function slotsMultiplier(r) {
        if (r[0] === r[1] && r[1] === r[2]) return SLOT_TRIPLE[r[0]] || 0;
        var n = -1;
        if (r[0] === r[1] || r[0] === r[2]) n = r[0];
        else if (r[1] === r[2]) n = r[1];
        return n >= 0 ? (SLOT_PAIR[n] || 0) : 0;
    }

    function placeInstant(s, game, p, now) {
        var bet = intOf(p.bet);
        var err = betError(bet);
        if (err) return { error: err };
        if (game === 'plinko') {
            var risk = intOf(p.param);
            if (!(risk >= 1 && risk <= 3)) return { error: 'Неверный риск' };
        }
        if (s.balance < bet) return { error: 'Не хватает сапфиров' };
        var id = newId(s);
        var after = s.balance - bet;
        var rec = { id: id, game: game, bet: bet, status: 'paid', after: after };
        var iAttempts = luckAttempts(luckOf(s), Math.random());
        if (game === 'plinko') {
            var k = 0, path = '', bestMult = -1;
            for (var ia = 0; ia < iAttempts; ia++) {
                var kk = 0, pp = '';
                for (var i = 0; i < 12; i++) { var b = Math.random() < 0.5 ? 1 : 0; kk += b; pp += b; }
                if (PLINKO_MULT[risk][kk] > bestMult) { bestMult = PLINKO_MULT[risk][kk]; k = kk; path = pp; }
            }
            rec.param = risk;
            rec.multiplier = PLINKO_MULT[risk][k];
            rec.payout = Math.floor(bet * rec.multiplier / 100);
            rec.path = path;
        } else {
            var reels = [], bestSlot = -1;
            for (var sa = 0; sa < iAttempts; sa++) {
                var tr = [];
                for (var j = 0; j < 3; j++) tr.push(weightedPick(SLOT_CHANCE, Math.random));
                var tm = slotsMultiplier(tr);
                if (tm > bestSlot) { bestSlot = tm; reels = tr; }
            }
            rec.param = 0;
            rec.reels = reels;
            rec.multiplier = slotsMultiplier(reels);
            rec.payout = Math.floor(bet * rec.multiplier / 100);
        }
        s.balance = after + rec.payout;
        creditBetFee(s);
        s.instant[id] = rec;
        trimMap(s.instant, 40);
        recordPlay(s, game, rec.multiplier, rec.payout, bet);
        save(s);
        return { id: id };
    }

    function instantStatus(s, game, id) {
        var rec = s.instant[id];
        if (!rec || rec.game !== game) return { error: 'Игра не найдена' };
        // The real server answers with credited:"check" and no balance, which makes the
        // frontend overwrite the result line with "придёт, как только сервер ответит".
        // Locally the balance is already final, so report it as done to keep the result message.
        var out = {
            id: rec.id, status: rec.status, bet: rec.bet, param: rec.param, multiplier: rec.multiplier,
            payout: rec.payout, after: rec.after, balance: s.balance, credited: 'done'
        };
        if (rec.game === 'plinko') out.path = rec.path;
        else out.reels = rec.reels.slice();
        return out;
    }

    // ---------- Mines ----------
    function minesView(m, s) {
        var v = {
            id: m.id, status: m.status, bet: m.bet, param: m.param, picks: m.picks.slice(),
            mult: m.mult, cells: m.cells, games: undefined, balance: s.balance
        };
        if (m.status !== 'live') {
            v.multiplier = m.multiplier;
            v.payout = m.payout;
            v.mines = m.mines.map(function (a) { return a.slice(); });
            v.credited = 'done';
        }
        delete v.games;
        return v;
    }

    function randomRowMines(param, cells) {
        var pool = [];
        for (var c = 0; c < cells; c++) pool.push(c);
        var picked = [];
        for (var k = 0; k < param; k++) {
            var idx = Math.floor(Math.random() * pool.length);
            picked.push(pool.splice(idx, 1)[0]);
        }
        picked.sort(function (a, b) { return a - b; });
        return picked;
    }

    function randomMines(param) {
        var rows = MINES_MULT[param].length, cells = MINES_CELLS[param - 1], out = [];
        for (var r = 0; r < rows; r++) out.push(randomRowMines(param, cells));
        return out;
    }

    function minesBet(s, p, now) {
        var param = intOf(p.param);
        if (!(param >= 1 && param <= 4)) return { error: 'Неверное число мин' };
        var bet = intOf(p.bet);
        var err = betError(bet);
        if (err) return { error: err };
        // idempotent like the real server: an unfinished game is returned instead of a new one
        if (s.mines && s.mines.status === 'live') return { id: s.mines.id };
        if (s.balance < bet) return { error: 'Не хватает сапфиров' };
        var id = newId(s);
        s.balance -= bet;
        creditBetFee(s);
        s.mines = {
            id: id, bet: bet, param: param, picks: [], mines: randomMines(param), status: 'live',
            mult: MINES_MULT[param], cells: MINES_CELLS[param - 1], created: now
        };
        save(s);
        return { id: id };
    }

    function minesStatus(s, id) {
        if (!s.mines || String(s.mines.id) !== String(id)) return { error: 'Игра не найдена' };
        return minesView(s.mines, s);
    }

    function finishMines(s, m, multiplier) {
        m.multiplier = multiplier;
        m.payout = Math.floor(m.bet * multiplier / 100);
        s.balance += m.payout;
        m.status = 'paid';
        recordPlay(s, 'mines', multiplier, m.payout, m.bet);
    }

    function minesPick(s, p, now) {
        var m = s.mines;
        if (!m || String(m.id) !== String(p.id) || m.status !== 'live') {
            if (m && String(m.id) === String(p.id)) return minesView(m, s);
            return { error: 'Игра не найдена' };
        }
        var row = intOf(p.row), cell = intOf(p.cell);
        // invalid / duplicate moves are ignored, game stays as is
        if (!(row >= 0 && row === m.picks.length)) return minesView(m, s);
        if (!(cell >= 0 && cell < m.cells)) return minesView(m, s);
        if (m.mines[row].indexOf(cell) >= 0 && luckOf(s) > 0) {
            // Luck: extra "best of N" layouts for this row; if one of them keeps the cell safe, it is used.
            var mExtra = luckAttempts(luckOf(s), Math.random()) - 1;
            for (var ma = 0; ma < mExtra; ma++) {
                var rowMines = randomRowMines(m.param, m.cells);
                if (rowMines.indexOf(cell) < 0) { m.mines[row] = rowMines; break; }
            }
        }
        if (m.mines[row].indexOf(cell) >= 0) {
            m.status = 'lost';
            m.multiplier = 0;
            m.payout = 0;
            recordPlay(s, 'mines', 0, 0, m.bet);
            save(s);
            return minesView(m, s);
        }
        m.picks.push(cell);
        if (m.picks.length === m.mult.length) {
            finishMines(s, m, m.mult[m.mult.length - 1]);
        }
        save(s);
        return minesView(m, s);
    }

    function minesCash(s, p, now) {
        var m = s.mines;
        if (!m || String(m.id) !== String(p.id)) return { error: 'Игра не найдена' };
        if (m.status !== 'live') return minesView(m, s);
        if (!m.picks.length) return minesView(m, s); // cash with zero picks is ignored
        finishMines(s, m, m.mult[m.picks.length - 1]);
        save(s);
        return minesView(m, s);
    }

    // ---------- Pig ("Свинка") ----------
    // Pig stands on a well; a tap jumps to the next well. TNT minecarts drive down every
    // lane. The backend knows each lane's cart schedule: landing into a cart (or staying
    // on a well until the lane's next cart arrives) blows the pig up and loses the bet.
    function pigMode(param) { return PIG_MODES[param] || PIG_MODES[3]; }

    function pigJitter(seed, c) {
        return hash32((seed ^ Math.imul(c, 0x9e3779b1)) >>> 0) % PIG_FIRST_JITTER;
    }
    function pigFirstPass(g, c) {
        return g.created + PIG_FIRST_BASE + (c - 1) * PIG_FIRST_STEP + pigJitter(g.seed, c);
    }
    // First cart passage on lane c whose hit zone has not fully passed before time t.
    // Passages repeat every period in both directions: a lane may already have had carts
    // before the game started, so there is no "all lanes are free at the start" exploit.
    function pigNextPass(g, c, t) {
        var phase = pigFirstPass(g, c), from = t - g.hit;
        return phase + Math.ceil((from - phase) / g.period) * g.period;
    }
    // Luck: extra dodge attempts at 35% each (extra = attempts - 1 from the usual
    // 1 + floor(luck/100), fractional part adds one attempt with its probability).
    function pigLuckSave(s, fracRoll) {
        var l = luckOf(s);
        if (l <= 0) return false;
        var extra = luckAttempts(l, fracRoll == null ? Math.random() : fracRoll) - 1;
        for (var i = 0; i < extra; i++) if (Math.random() < PIG_LUCK_DODGE) return true;
        return false;
    }

    function pigView(g, s) {
        var first = [], c;
        for (c = 1; c <= g.max; c++) first.push(pigFirstPass(g, c));
        var v = {
            id: g.id, status: g.status, bet: g.bet, param: g.param, mode: g.param,
            modeName: pigMode(g.param).name, step: g.step, max: g.max, mult: g.mult.slice(),
            balance: s.balance, created: g.created, period: g.period, travel: g.travel,
            hit: g.hit, land: g.land, first: first, landedAt: g.landedAt, dangerAt: g.dangerAt,
            nextJumpAt: g.nextJumpAt || 0, saves: g.saves || 0, lastSaveAt: g.lastSaveAt || 0
        };
        if (g.status === 'live') {
            v.multiplier = g.step ? g.mult[g.step - 1] : 0;
            v.potential = g.step ? Math.floor(g.bet * g.mult[g.step - 1] / 100) : 0;
            v.payout = 0;
        } else {
            v.multiplier = g.multiplier;
            v.payout = g.payout;
            v.lostAt = g.lostAt || 0;
            v.finishedAt = g.finishedAt || 0;
        }
        return v;
    }

    function pigFinish(s, g, mult, now) {
        g.multiplier = mult;
        g.payout = Math.floor(g.bet * mult / 100);
        s.balance += g.payout;
        g.status = 'paid';
        g.finishedAt = now;
        recordPlay(s, 'pig', mult, g.payout, g.bet);
    }

    function pigLose(s, g, now, at) {
        g.status = 'lost';
        g.multiplier = 0;
        g.payout = 0;
        g.lostAt = at || g.step || 1;
        g.finishedAt = now;
        recordPlay(s, 'pig', 0, 0, g.bet);
    }

    // Settles a missed cart on the pig's current well (if the lane's hit time arrived).
    // Returns true when the state changed (saved by luck or lost).
    function pigSettle(s, g, now) {
        if (!g || g.status !== 'live' || !g.step) return false;
        var changed = false, guard = 0;
        while (now >= g.dangerAt && guard++ < 400) {
            if (pigLuckSave(s)) {
                g.saves = (g.saves || 0) + 1;
                g.lastSaveAt = now;
                g.dangerAt += g.period;
                changed = true;
            } else {
                pigLose(s, g, now, g.step);
                return true;
            }
        }
        if (now >= g.dangerAt) {
            var skip = Math.floor((now - g.dangerAt) / g.period) + 1;
            g.dangerAt += skip * g.period;
            g.saves = (g.saves || 0) + skip;
            g.lastSaveAt = now;
            changed = true;
        }
        return changed;
    }

    function pigBet(s, p, now) {
        var raw = (p.param == null || p.param === '') ? 3 : p.param;
        var param = intOf(raw);
        if (!(param >= 1 && param <= 4)) return { error: 'Неверная сложность' };
        var bet = intOf(p.bet);
        var err = betError(bet);
        if (err) return { error: err };
        // Idempotent: an unfinished game is returned instead of starting a new one.
        if (s.pig && s.pig.status === 'live') return pigView(s.pig, s);
        if (s.balance < bet) return { error: 'Не хватает сапфиров' };
        var mode = PIG_MODES[param], id = newId(s), created = Math.round(now);
        s.balance -= bet;
        creditBetFee(s);
        var seed = hash32((Math.imul(id, 2654435761) ^ (created & 0x7fffffff)) >>> 0);
        s.pig = {
            id: id, bet: bet, param: param, status: 'live', step: 0, max: mode.mult.length,
            mult: mode.mult.slice(), period: mode.period, travel: mode.travel, hit: mode.hit, land: mode.land,
            created: created, seed: seed, landedAt: 0, dangerAt: 0, nextJumpAt: 0,
            saves: 0, lastSaveAt: 0, lostAt: 0, multiplier: null, payout: 0
        };
        save(s);
        return pigView(s.pig, s);
    }

    function pigStatus(s, id, now) {
        var g = s.pig;
        if (!g || String(g.id) !== String(id)) return { error: 'Игра не найдена' };
        if (pigSettle(s, g, now)) save(s);
        return pigView(g, s);
    }

    function pigJump(s, p, now) {
        var g = s.pig;
        if (!g || String(g.id) !== String(p.id)) return { error: 'Игра не найдена' };
        if (g.status !== 'live') return pigView(g, s);
        // If the cart has already reached the current well, the pig is gone before the jump.
        if (pigSettle(s, g, now)) { save(s); return pigView(g, s); }
        if (now < (g.nextJumpAt || 0)) return pigView(g, s); // jump animation still in progress
        var next = g.step + 1;
        if (next > g.max) { pigFinish(s, g, g.mult[g.max - 1], now); save(s); return pigView(g, s); }
        var pass = pigNextPass(g, next, now);
        if (pass < now + g.hit + g.land) {
            // Landing under (or right in front of) a TNT minecart: only luck can save the pig.
            if (pigLuckSave(s)) {
                g.saves = (g.saves || 0) + 1;
                g.lastSaveAt = now;
                pass += g.period;
            } else {
                pigLose(s, g, now, next);
                save(s);
                return pigView(g, s);
            }
        }
        g.step = next;
        g.landedAt = now;
        g.dangerAt = pass - g.hit;
        g.nextJumpAt = now + PIG_JUMP_CD;
        if (g.step >= g.max) pigFinish(s, g, g.mult[g.max - 1], now);
        save(s);
        return pigView(g, s);
    }

    function pigCash(s, p, now) {
        var g = s.pig;
        if (!g || String(g.id) !== String(p.id)) return { error: 'Игра не найдена' };
        if (g.status !== 'live') return pigView(g, s);
        if (pigSettle(s, g, now)) { save(s); return pigView(g, s); }
        if (!g.step) return pigView(g, s); // nothing to cash out before the first jump
        pigFinish(s, g, g.mult[g.step - 1], now);
        save(s);
        return pigView(g, s);
    }

    // ---------- Crash ----------
    function crashDraw(rnd) {
        var u1 = rnd(), u2 = rnd();
        if (u1 < CRASH_H) return 100;
        // Conditional on not instant: P(C >= c) = c^-alpha (Pareto tail from 1x), capped at 25x.
        var c = Math.pow(1 / Math.max(1e-12, 1 - u2), 1 / CRASH_ALPHA);
        if (!isFinite(c) || c < 1) c = 1;
        if (c > 25) c = 25;
        return Math.max(100, Math.min(CRASH_CAP, Math.floor(c * 100)));
    }
    function crashFor(id) {
        return crashDraw(mulberry(hash32((Math.imul(id, 2654435761) ^ 0x5bd1e995) >>> 0)));
    }
    // Lucky crash: deterministic per round + luck; best (max) of N draws.
    function crashForLucky(id, luck) {
        luck = Math.max(0, Math.min(LUCK_MAX, +luck || 0));
        var best = crashFor(id);
        if (luck <= 0) return best;
        var fracRnd = mulberry(hash32((Math.imul(id, 40503) ^ 0x165667b1) >>> 0));
        var attempts = luckAttempts(luck, fracRnd());
        for (var i = 1; i < attempts; i++) {
            var rnd = mulberry(hash32((Math.imul(id, 2654435761) ^ Math.imul(i, 0x9e3779b1) ^ 0x85ebca6b) >>> 0));
            var v = crashDraw(rnd);
            if (v > best) best = v;
        }
        return best;
    }
    function crashFlightMs(crash) {
        if (crash <= 100) return 0;
        return Math.ceil(Math.log(crash / 100) / CRASH_GROWTH * 1000) + 1;
    }
    function crashAt(ms) {
        if (ms <= 0) return 100;
        return Math.min(CRASH_CAP, Math.floor(100 * Math.exp(CRASH_GROWTH * ms / 1000) + 1e-9));
    }
    function crashTimeTo(m) { return Math.log(m / 100) / CRASH_GROWTH * 1000; }

    function activeCrashIndex(rs, now) {
        for (var i = 0; i < rs.length; i++) if (now < rs[i].end + CRASH_OVER) return i;
        return rs.length;
    }
    function findCrashRound(rs, id) {
        for (var i = 0; i < rs.length; i++) if (rs[i].id === id) return rs[i];
        return null;
    }

    function ensureCrash(s, now) {
        if (!Array.isArray(s.crashHist)) s.crashHist = CRASH_SEED_HIST.slice();
        if (s.crashNextId == null) s.crashNextId = 1000 + (Math.floor(now / 1000) % 90000);
        if (!s.crashSched || !Array.isArray(s.crashSched.rounds)) s.crashSched = { rounds: [] };
        var rs = s.crashSched.rounds;

        function pushAt(start) {
            var id = s.crashNextId++;
            var lk = luckOf(s);
            var crash = crashForLucky(id, lk);
            var r = { id: id, start: Math.round(start), crash: crash, end: Math.round(start + crashFlightMs(crash)), logged: false, luck: lk };
            rs.push(r);
            return r;
        }

        if (!rs.length) pushAt(now + 8000);
        var last = rs[rs.length - 1];
        if (last.end + CRASH_OVER < now - 5000) {
            // stale schedule (tab was closed for a long time) — start a fresh one, keep history
            s.crashSched.rounds = rs = [];
            pushAt(now + 8000);
        }

        var guard = 0;
        while (guard++ < 600) {
            for (var i = 0; i < rs.length; i++) {
                var r = rs[i];
                if (!r.logged && now >= r.end) {
                    r.logged = true;
                    s.crashHist.unshift(r.crash);
                    if (s.crashHist.length > 20) s.crashHist.length = 20;
                }
            }
            var lastR = rs[rs.length - 1];
            if (lastR.end + CRASH_OVER >= now + 65000) break;
            pushAt(lastR.end + CRASH_GAP);
        }

        // Luck can change at any time (admin "подкрутка"): recompute rounds that have not locked bets yet.
        var curLuck = luckOf(s);
        for (var lr = 0; lr < rs.length; lr++) {
            var rnd0 = rs[lr];
            if (now < rnd0.start - CRASH_LOCK && rnd0.luck !== curLuck) {
                rnd0.luck = curLuck;
                rnd0.crash = crashForLucky(rnd0.id, curLuck);
                rnd0.end = rnd0.start + crashFlightMs(rnd0.crash);
            }
        }

        var ai = activeCrashIndex(rs, now);
        if (ai >= rs.length) ai = rs.length - 1;
        while (ai > 0) { rs.shift(); ai--; }
        return rs;
    }

    function crashRoundOf(id, start, logged, luck) {
        var lk = Math.max(0, Math.min(LUCK_MAX, +luck || 0));
        var crash = crashForLucky(id, lk);
        return { id: id, start: start, crash: crash, end: start + crashFlightMs(crash), logged: !!logged, luck: lk };
    }
    function trimActiveCrash(rs, now) {
        var ai = activeCrashIndex(rs, now);
        if (ai >= rs.length) ai = rs.length - 1;
        if (ai > 0) rs.splice(0, ai);
        return rs;
    }
    function attachCrashQueue(s, rs, now) {
        var b = s.crashQueue;
        if (!b) return;
        if (b.target == null) {
            // Legacy queued bet without a target: use the current open round or the next one.
            var ai0 = Math.min(activeCrashIndex(rs, now), rs.length - 1), cur = rs[ai0];
            if (!cur) return;
            if (now < cur.start - CRASH_LOCK && now < cur.end && !s.crashBets[cur.id]) {
                b.target = cur.id; b.targetStart = cur.start;
            } else {
                var nx = rs[ai0 + 1] || cur;
                b.target = nx.id; b.targetStart = nx.start;
            }
        }
        var r = findCrashRound(rs, b.target);
        var ri = r ? rs.indexOf(r) : -1;
        var synthetic = false;
        if (!r) {
            if (typeof b.targetStart !== 'number') { s.crashQueue = null; return; }
            // The round rolled out of the schedule while the tab was closed; rebuild its deterministic data.
            r = crashRoundOf(b.target, b.targetStart, true, b.targetLuck || 0);
            synthetic = true;
        }
        var ai = Math.min(activeCrashIndex(rs, now), rs.length - 1);
        var due = synthetic ? (now >= r.start - CRASH_LOCK) : (ri <= ai);
        if (!due) return;
        s.crashQueue = null;
        b.round = r.id;
        b._start = r.start;
        delete b.target;
        delete b.targetStart;
        if (!findCrashRound(rs, r.id)) {
            rs.push(r);
            rs.sort(function (x, y) { return x.start - y.start; });
        }
        s.crashBets[r.id] = b;
    }

    function crashLose(s, b) {
        b.status = 'lost';
        b.multiplier = 0;
        b.payout = 0;
        b.balance = s.balance;
        b.credited = 'done';
        s.crashLast = b.id;
        recordPlay(s, 'crash', 0, 0, b.bet);
    }
    function crashWin(s, b, m) {
        var payout = Math.floor(b.bet * m / 100);
        s.balance += payout;
        b.status = 'paid';
        b.multiplier = m;
        b.payout = payout;
        b.balance = s.balance;
        b.credited = 'done';
        s.crashLast = b.id;
        recordPlay(s, 'crash', m, payout, b.bet);
    }

    function settleCrash(s, rs, now) {
        for (var key in s.crashBets) {
            var b = s.crashBets[key];
            if (!b || b.status !== 'live' || !b.round) continue;
            var r = findCrashRound(rs, b.round);
            if (!r && typeof b._start === 'number') r = crashRoundOf(b.round, b._start, true, b.luck || 0);
            if (!r || now < r.start) continue;
            var auto = b.param > 0 && b.param < CRASH_CAP;
            if (auto && b.param < r.crash && now >= r.start + crashTimeTo(b.param)) {
                crashWin(s, b, b.param);
            } else if (now >= r.end) {
                crashLose(s, b);
            }
        }
    }
    function trimCrashBets(s) {
        var keys = Object.keys(s.crashBets);
        if (keys.length <= 40) return;
        keys.sort(function (a, b) { return (+b || 0) - (+a || 0); });
        for (var i = 40; i < keys.length; i++) {
            var b = s.crashBets[keys[i]];
            if (b && b.status === 'live') continue;
            delete s.crashBets[keys[i]];
        }
    }

    function crashMyView(b, s) {
        if (b.status === 'live') {
            return { id: b.id, status: 'live', bet: b.bet, param: b.param, round: b.round == null ? null : b.round, balance: s.balance };
        }
        return {
            id: b.id, status: b.status, bet: b.bet, param: b.param, round: b.round,
            multiplier: b.multiplier, payout: b.payout, balance: s.balance, credited: 'done'
        };
    }

    function crashFindBet(s, id) {
        if (s.crashQueue && s.crashQueue.id === id) return s.crashQueue;
        for (var key in s.crashBets) if (s.crashBets[key] && s.crashBets[key].id === id) return s.crashBets[key];
        return null;
    }

    function placeCrashBet(s, p, now) {
        var bet = intOf(p.bet), param = intOf(p.param);
        var err = betError(bet);
        if (err) return { error: err };
        if (param !== 0 && !(param >= 101 && param <= CRASH_CAP)) return { error: 'Автовывод от ×1.01 до ×25' };
        var rs = ensureCrash(s, now);
        attachCrashQueue(s, rs, now);
        settleCrash(s, rs, now);
        if (s.balance < bet) return { error: 'Не хватает сапфиров' };
        if (s.crashQueue) return { error: 'Ставка на следующий раунд уже сделана' };
        var ai = Math.min(activeCrashIndex(rs, now), rs.length - 1);
        var r = rs[ai];
        var ab = s.crashBets[r.id];
        var openWait = now < r.start - CRASH_LOCK && now < r.end;
        if (openWait && ab) return { error: 'Ставка на этот раунд уже сделана' };
        if (!openWait && ab && ab.status === 'live') return { error: 'Дождитесь окончания раунда' };
        var id = newId(s);
        s.balance -= bet;
        creditBetFee(s);
        var b = { id: id, bet: bet, param: param || CRASH_CAP, round: null, status: 'live', luck: luckOf(s) };
        if (openWait) {
            b.round = r.id;
            b._start = r.start;
            s.crashBets[r.id] = b;
        } else {
            var nxt = rs[ai + 1];
            b.target = nxt ? nxt.id : null;
            b.targetStart = nxt ? nxt.start : null;
            b.targetLuck = luckOf(s);
            s.crashQueue = b;
        }
        save(s);
        return { id: id };
    }

    function crashCash(s, p, now) {
        var id = intOf(p.id);
        var rs = ensureCrash(s, now);
        attachCrashQueue(s, rs, now);
        settleCrash(s, rs, now);
        var b = crashFindBet(s, id);
        if (!b) return { error: 'Ставка не найдена' };
        if (b.status !== 'live') return crashMyView(b, s);
        if (!b.round) return { error: 'Раунд ещё не начался' };
        var r = findCrashRound(rs, b.round) || (typeof b._start === 'number' ? crashRoundOf(b.round, b._start, true, b.luck || 0) : null);
        if (!r) return { error: 'Раунд не найден' };
        if (now < r.start) return { error: 'Раунд ещё не начался' };
        if (now >= r.end) { crashLose(s, b); save(s); return crashMyView(b, s); }
        var m = crashAt(now - r.start);
        if (m >= r.crash) { crashLose(s, b); save(s); return crashMyView(b, s); }
        crashWin(s, b, m);
        save(s);
        return crashMyView(b, s);
    }

    function fakeTarget(rnd) {
        var x = rnd();
        if (x < 0.5) return 105 + Math.floor(rnd() * 41);        // 1.05–1.45
        if (x < 0.8) return 145 + Math.floor(rnd() * 101);       // 1.45–2.45
        if (x < 0.93) return 245 + Math.floor(rnd() * 256);      // 2.45–5.00
        return Math.min(2500, 500 + Math.floor(rnd() * 1501));   // 5.00–20.00
    }

    function fakeCrashPlayers(r, now) {
        var rnd = mulberry(hash32((Math.imul(r.id, 2654435761) ^ 0x51ed270b) >>> 0));
        var n = 3 + Math.floor(rnd() * 6);
        var cur = (now >= r.start && now < r.end) ? crashAt(now - r.start) : 0;
        var over = now >= r.end;
        var list = [];
        for (var i = 0; i < n; i++) {
            var name = NAMES[(Math.floor(rnd() * NAMES.length) + i * 3) % NAMES.length];
            var bet = 250 + 50 * Math.floor(rnd() * 31);
            if (rnd() < 0.18) bet += 250 * Math.floor(rnd() * 9);
            var t = fakeTarget(rnd);
            var won = false;
            if (now >= r.start && t < r.crash) won = over || cur >= t;
            list.push([name, bet, won ? t : null, won ? Math.floor(bet * t / 100) : null, null]);
        }
        return list;
    }

    function crashFeed(s, now) {
        var rs = ensureCrash(s, now);
        attachCrashQueue(s, rs, now);
        settleCrash(s, rs, now);
        trimCrashBets(s);
        trimActiveCrash(rs, now);
        save(s);
        var ai = Math.min(activeCrashIndex(rs, now), rs.length - 1);
        var r = rs[ai];
        var phase = now >= r.end ? 'over' : (now < r.start ? 'wait' : 'fly');
        var round = { id: r.id, start: r.start };
        if (phase === 'over') { round.crash = r.crash; round.end = r.end; }
        var players = fakeCrashPlayers(r, now);
        var own = s.crashBets[r.id];
        if (own) players.push(['Вы', own.bet, own.status === 'paid' ? own.multiplier : null, own.status === 'paid' ? own.payout : null, null]);
        var count = players.length, sum = 0;
        for (var i = 0; i < players.length; i++) sum += players[i][1];
        var my = s.crashQueue || s.crashBets[r.id] || null;
        if (!my && s.crashLast != null) {
            for (var k in s.crashBets) {
                if (s.crashBets[k] && s.crashBets[k].id === s.crashLast) { my = s.crashBets[k]; break; }
            }
        }
        return {
            now: Math.round(now), alive: true, pool: POOL_FAKE, round: round, history: s.crashHist.slice(0, 20),
            count: count, sum: sum, players: players, my: my ? crashMyView(my, s) : null
        };
    }

    // ---------- Race ----------
    function triSample(rnd, lo, mode, hi) {
        var u = rnd();
        if (u <= 0) return lo;
        if (u >= 1) return hi;
        var c = (mode - lo) / (hi - lo);
        if (u < c) return lo + Math.sqrt(u * (hi - lo) * (mode - lo));
        return hi - Math.sqrt((1 - u) * (hi - lo) * (hi - mode));
    }

    function raceOutcome(id) {
        var rnd = mulberry(hash32((Math.imul(id, 7919) ^ 0x5f3759df) >>> 0));
        var vals = [], prev = 0, i;
        for (i = 0; i < 5; i++) {
            var R = RACE_RANKS[i];
            var v = 5 * Math.round(triSample(rnd, R[0], R[1], R[2]) / 5);
            if (v < prev + 5) v = prev + 5;
            v = Math.min(1205, v);
            vals.push(v);
            prev = v;
        }
        for (i = 4; i > 0; i--) {
            var j = Math.floor(rnd() * (i + 1));
            var tmp = vals[i]; vals[i] = vals[j]; vals[j] = tmp;
        }
        var w = [], sum = 0;
        for (i = 0; i < 5; i++) { w[i] = Math.pow(vals[i] / 100, -RACE_BETA); sum += w[i]; }
        var x = rnd() * sum, winner = 5;
        for (i = 0; i < 5; i++) { x -= w[i]; if (x < 0) { winner = i + 1; break; } }
        return { id: id, odds: vals, winner: winner };
    }

    // Race winner for the player's bet: with luck, extra winner draws are made ("best of N");
    // if any of them lands on the player's lane, that lane wins (the odds stay the same).
    function raceOutcomeFor(s, id) {
        var base = raceOutcome(id);
        var bet = s && s.raceBets ? s.raceBets[id] : null;
        var lane = bet ? +bet.param : 0;
        var lk = bet ? Math.max(0, Math.min(LUCK_MAX, +bet.luck || 0)) : 0;
        if (lane < 1 || lane > 5 || lk <= 0 || base.winner === lane) return base;
        var fracRnd = mulberry(hash32((Math.imul(id, 40503) ^ 0x51ed270b) >>> 0));
        var attempts = luckAttempts(lk, fracRnd());
        for (var i = 1; i < attempts; i++) {
            var rnd = mulberry(hash32((Math.imul(id, 2654435761) ^ Math.imul(i, 0x9e3779b1) ^ 0x1b873593) >>> 0));
            var sum = 0, w = [], k;
            for (k = 0; k < 5; k++) { w[k] = Math.pow(base.odds[k] / 100, -RACE_BETA); sum += w[k]; }
            var x = rnd() * sum, winner = 5;
            for (k = 0; k < 5; k++) { x -= w[k]; if (x < 0) { winner = k + 1; break; } }
            if (winner === lane) return { id: id, odds: base.odds, winner: lane };
        }
        return base;
    }

    function ensureRace(s, now) {
        if (!s.raceEpoch || !s.raceBaseId) {
            // First visit starts in the "wait" phase, ~30 s before the first race.
            s.raceEpoch = now + 30000;
            s.raceBaseId = 1000 + (Math.floor(now / 1000) % 90000);
        }
    }

    function raceVisible(s, now) {
        ensureRace(s, now);
        var epoch = s.raceEpoch;
        var k = Math.floor((now - epoch) / RACE_CYCLE);
        if (k < -1) k = -1;
        var start = epoch + k * RACE_CYCLE, end = start + RACE_RUN;
        var rk, rstart, rend;
        if (now < end + RACE_OVER) { rk = k; rstart = start; rend = end; }
        else { rk = k + 1; rstart = start + RACE_CYCLE; rend = rstart + RACE_RUN; }
        if (rk < 0) { rk = 0; rstart = epoch; rend = epoch + RACE_RUN; }
        var phase = now < rstart ? 'wait' : (now < rend ? 'run' : 'over');
        var id = s.raceBaseId + rk;
        var out = raceOutcomeFor(s, id);
        return { id: id, k: rk, start: rstart, end: rend, phase: phase, odds: out.odds, winner: out.winner };
    }

    function raceHistory(s, k) {
        var hist = [];
        for (var j = k - 1; j >= k - 15; j--) {
            var o = raceOutcomeFor(s, s.raceBaseId + j);
            hist.push([o.winner, o.odds[o.winner - 1]]);
        }
        return hist;
    }

    function raceMyView(b, s) {
        if (b.status === 'live') return { id: b.id, status: 'live', bet: b.bet, param: b.param, round: b.round, balance: s.balance };
        return {
            id: b.id, status: b.status, bet: b.bet, param: b.param, round: b.round,
            multiplier: b.multiplier, payout: b.payout, balance: s.balance, credited: 'done'
        };
    }

    function settleRaceBet(s, bet, v, now) {
        if (!bet || bet.status !== 'live' || now < v.end) return;
        if (bet.param === v.winner) {
            var mult = v.odds[bet.param - 1];
            var payout = Math.floor(bet.bet * mult / 100);
            s.balance += payout;
            bet.status = 'paid'; bet.multiplier = mult; bet.payout = payout;
        } else {
            bet.status = 'lost'; bet.multiplier = 0; bet.payout = 0;
        }
        bet.balance = s.balance;
        bet.credited = 'done';
        s.raceLast = bet.id;
        recordPlay(s, 'race', bet.multiplier, bet.payout, bet.bet);
    }

    function fakeRacePlayers(v, now) {
        var rnd = mulberry(hash32((Math.imul(v.id, 40503) ^ 0x2545f491) >>> 0));
        var n = 4 + Math.floor(rnd() * 6);
        var settled = now >= v.end;
        var list = [];
        for (var i = 0; i < n; i++) {
            var name = NAMES[(Math.floor(rnd() * NAMES.length) + i * 5) % NAMES.length];
            var bet = 250 + 50 * Math.floor(rnd() * 25);
            if (rnd() < 0.2) bet += 250 * Math.floor(rnd() * 8);
            var lane = 1 + Math.floor(rnd() * 5);
            var won = settled && lane === v.winner;
            list.push([name, bet, won ? 1 : 0, won ? Math.floor(bet * v.odds[lane - 1] / 100) : 0, null, lane]);
        }
        return list;
    }

    function raceFeed(s, now) {
        var v = raceVisible(s, now);
        var bet = s.raceBets[v.id] || null;
        if (bet) settleRaceBet(s, bet, v, now);
        // Settle bets from rounds that finished while the tab was closed.
        for (var key in s.raceBets) {
            var ob = s.raceBets[key], rid = +key;
            if (!ob || ob.status !== 'live' || rid === v.id || !(rid >= s.raceBaseId)) continue;
            var oend = s.raceEpoch + (rid - s.raceBaseId) * RACE_CYCLE + RACE_RUN;
            if (now < oend) continue;
            var oo = raceOutcomeFor(s, rid);
            settleRaceBet(s, ob, { id: rid, end: oend, winner: oo.winner, odds: oo.odds }, now);
            if (rid === v.id) bet = ob;
        }
        for (var dk in s.raceBets) if (+dk < v.id - 25) delete s.raceBets[dk];
        save(s);
        var round = { id: v.id, start: v.start, end: v.end, odds: v.odds.slice() };
        if (v.phase !== 'wait') round.winner = v.winner;
        var players = fakeRacePlayers(v, now);
        if (bet) {
            var won = bet.status === 'paid';
            players.push(['Вы', bet.bet, won ? 1 : 0, won ? bet.payout : 0, null, bet.param]);
        }
        var count = players.length, sum = 0;
        for (var i = 0; i < players.length; i++) sum += players[i][1];
        var myBet = bet;
        if (!myBet && s.raceLast != null) {
            for (var k in s.raceBets) if (s.raceBets[k] && s.raceBets[k].id === s.raceLast) { myBet = s.raceBets[k]; break; }
        }
        return {
            now: Math.round(now), alive: true, pool: POOL_FAKE, round: round, history: raceHistory(s, v.k),
            count: count, sum: sum, players: players, my: myBet ? raceMyView(myBet, s) : null
        };
    }

    function placeRaceBet(s, p, now) {
        var v = raceVisible(s, now);
        var bet = intOf(p.bet), param = intOf(p.param), rid = intOf(p.round);
        if (v.phase !== 'wait' || now >= v.start - RACE_LOCK) return { error: 'Приём ставок закрыт' };
        if (rid !== v.id) return { error: 'Забег уже сменился, обновите страницу' };
        if (!(param >= 1 && param <= 5)) return { error: 'Выберите моба' };
        var err = betError(bet);
        if (err) return { error: err };
        if (s.raceBets[v.id]) return { error: 'Ставка на этот забег уже сделана' };
        if (s.balance < bet) return { error: 'Не хватает сапфиров' };
        s.balance -= bet;
        creditBetFee(s);
        var id = newId(s);
        s.raceBets[v.id] = { id: id, bet: bet, param: param, round: v.id, status: 'live', luck: luckOf(s) };
        save(s);
        return { id: id };
    }

    // ---------- Router ----------
    function gamesPost(p, now) {
        var game = p.game, action = p.action;
        if (!game) return { error: 'Не указана игра' };
        var s = load();
        if (action === 'status') {
            if (game === 'plinko' || game === 'slots') return instantStatus(s, game, p.id);
            if (game === 'mines') return minesStatus(s, p.id);
            if (game === 'pig') return pigStatus(s, p.id, now);
            return { error: 'Неизвестное действие' };
        }
        if (action === 'bet') {
            if (game === 'plinko' || game === 'slots') return placeInstant(s, game, p, now);
            if (game === 'mines') return minesBet(s, p, now);
            if (game === 'pig') return pigBet(s, p, now);
            if (game === 'crash') return placeCrashBet(s, p, now);
            if (game === 'race') return placeRaceBet(s, p, now);
            return { error: 'Неизвестная игра' };
        }
        if (game === 'mines' && action === 'pick') return minesPick(s, p, now);
        if (game === 'mines' && action === 'cash') return minesCash(s, p, now);
        if (game === 'pig' && action === 'jump') return pigJump(s, p, now);
        if (game === 'pig' && action === 'cash') return pigCash(s, p, now);
        if (game === 'crash' && action === 'cash') return crashCash(s, p, now);
        return { error: 'Неизвестное действие' };
    }

    function handle(method, url, data, query, now) {
        data = data || {};
        query = query || {};
        if (now == null) now = Date.now();
        url = String(url || '');
        var s = load();
        // Overdue credit penalties are applied on every server interaction (and by the page timer).
        if (creditTick(s, now)) save(s);
        if (url.indexOf('wheel.php') !== -1) return wheelApi(s, method, data, now);
        if (url.indexOf('games.php') !== -1) {
            var g = data.game || query.game;
            if (g === 'credit') return creditApi(s, method === 'GET' ? Object.assign({}, query, data) : data, now);
            if (method === 'GET') {
                if (g === 'crash') return crashFeed(load(), now);
                if (g === 'race') return raceFeed(load(), now);
                return { error: 'Неизвестная игра' };
            }
            return gamesPost(data, now);
        }
        return { error: 'Неизвестный запрос' };
    }

    // ---------- fetch interception ----------
    function fakeResponse(obj) {
        var text = JSON.stringify(obj);
        return {
            ok: true, status: 200, statusText: 'OK',
            json: function () { return Promise.resolve(JSON.parse(text)); },
            text: function () { return Promise.resolve(text); },
            clone: function () { return fakeResponse(JSON.parse(text)); }
        };
    }
    function parseBody(body) {
        var out = {};
        if (!body) return out;
        if (typeof body === 'string') {
            new URLSearchParams(body).forEach(function (v, k) { out[k] = v; });
            return out;
        }
        if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
            body.forEach(function (v, k) { out[k] = v; });
            return out;
        }
        if (typeof body.forEach === 'function') {
            body.forEach(function (v, k) { out[k] = v; });
            return out;
        }
        if (typeof body === 'object') return Object.assign(out, body);
        return out;
    }
    function parseQuery(url) {
        var s = String(url || '');
        var i = s.indexOf('?');
        if (i < 0) return {};
        var out = {};
        new URLSearchParams(s.slice(i + 1)).forEach(function (v, k) { out[k] = v; });
        return out;
    }

    var realFetch = (typeof W.fetch === 'function') ? W.fetch.bind(W) : null;
    W.fetch = function (input, init) {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        if (String(url).indexOf('ajax/games.php') !== -1 || String(url).indexOf('ajax/wheel.php') !== -1) {
            try {
                var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
                var res = handle(method, url, parseBody(init && init.body), parseQuery(url), Date.now());
                flushNotices();
                return Promise.resolve(fakeResponse(res));
            } catch (e) {
                return Promise.resolve(fakeResponse({ error: 'Ошибка локального сервера: ' + (e && e.message ? e.message : e) }));
            }
        }
        if (realFetch) return realFetch(input, init);
        return Promise.reject(new Error('fetch is not available'));
    };

    // ---------- Config interception (injects csrf / alive / current) ----------
    var _jmGame = null, _jmWheel = null;
    try {
        Object.defineProperty(W, 'JMGame', {
            configurable: true,
            get: function () { return _jmGame; },
            set: function (v) {
                if (v && typeof v === 'object') {
                    v.csrf = 'local';
                    v.alive = true;
                    if (v.game === 'mines') {
                        var s = load();
                        if (s.mines && s.mines.status === 'live') {
                            v.current = minesView(s.mines, s);
                            v.count = s.mines.param;
                        } else {
                            v.current = null;
                        }
                    }
                    if (v.game === 'pig') {
                        var sp = load();
                        v.modes = PIG_MODES;
                        if (sp.pig && sp.pig.status === 'live') {
                            v.current = pigView(sp.pig, sp);
                            v.param = sp.pig.param;
                            v.bet = sp.pig.bet;
                        } else {
                            v.current = null;
                        }
                    }
                }
                _jmGame = v;
            }
        });
        Object.defineProperty(W, 'JMWheel', {
            configurable: true,
            get: function () { return _jmWheel; },
            set: function (v) {
                if (v && typeof v === 'object') { v.csrf = 'local'; v.alive = true; }
                _jmWheel = v;
            }
        });
    } catch (e) { /* non-configurable — should not happen in a normal page */ }

    // ---------- Avatars for fake players ----------
    var avatarCache = {};
    function avatarUrl(name) {
        name = String(name || 'Steve');
        if (avatarCache[name]) return avatarCache[name];
        var rnd = mulberry(seedOf(name));
        var skin = ['#c9976b', '#d7a97e', '#b97f52', '#e0b48c', '#8d5a3b'][Math.floor(rnd() * 5)];
        var hair = ['#2e1d12', '#53381f', '#171717', '#7a4a1f', '#b08a3e', '#3a3f4a'][Math.floor(rnd() * 6)];
        var eye = ['#3b5bdb', '#2f7a3e', '#6b3a2a'][Math.floor(rnd() * 3)];
        var px = [];
        for (var y = 0; y < 8; y++) {
            for (var x = 0; x < 8; x++) {
                var c = skin;
                if (y <= 1) c = hair;
                else if (y === 2 && (x === 0 || x === 7)) c = hair;
                else if (y === 3 && (x === 1 || x === 2 || x === 5 || x === 6)) c = (x === 2 || x === 5) ? eye : '#f4f4f4';
                else if (y === 4 && (x === 3 || x === 4)) c = '#8a5a3c';
                else if (y === 5 && x >= 2 && x <= 5) c = '#6b3a2a';
                else if (y === 6 && (x === 0 || x === 7)) c = hair;
                px.push('<rect x="' + x + '" y="' + y + '" width="1" height="1" fill="' + c + '"/>');
            }
        }
        var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" shape-rendering="crispEdges">' + px.join('') + '</svg>';
        avatarCache[name] = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
        return avatarCache[name];
    }
    W.JMAvatar = avatarUrl;

    // ---------- DOM: credit modal, toasts, balance sync, history hydration ----------
    var doc = (typeof document !== 'undefined') ? document : null;
    function $(id) { return doc ? doc.getElementById(id) : null; }
    function currentGameName() {
        if (_jmWheel) return 'wheel';
        if (_jmGame && _jmGame.game) return _jmGame.game;
        return null;
    }
    function histSpanHtml(h) {
        var cls = h.payout > h.bet ? 'up' : (h.payout < h.bet ? 'down' : '');
        return '<span class="' + cls + '" title="Ставка ' + fmt(h.bet) + '">×' + (h.m / 100) + '<i>' + fmt(h.payout) + '</i></span>';
    }
    function syncDomBalance(s) {
        if (!doc) return;
        var num = doc.querySelector('.cl-bal-num');
        if (num) num.textContent = fmt(s.balance);
        var mb = $('clCreditBal');
        if (mb) mb.textContent = fmt(s.balance);
        var wb = $('whBal');
        if (wb) wb.textContent = fmt(s.balance);
    }
    function hydrateHistory() {
        if (!doc) return;
        var s = load();
        var g = currentGameName();
        var el = $('whHist'), last = $('whLast');
        if (el && g && !el.children.length) {
            var arr = (s.hist[g] || []).slice(0, 8);
            if (arr.length) {
                el.innerHTML = arr.map(histSpanHtml).join('');
                if (last) last.hidden = false;
            }
        }
    }
    function observeBalance() {
        var el = $('whBal'), num = doc.querySelector('.cl-bal-num');
        if (!el || !num || typeof MutationObserver === 'undefined') return;
        var lastTxt = '';
        var mo = new MutationObserver(function () {
            var t = (el.textContent || '').trim();
            if (t && t !== lastTxt) { lastTxt = t; num.textContent = t; }
        });
        mo.observe(el, { childList: true, characterData: true, subtree: true });
    }

    var creditUi = { bank: null, offer: null, amount: '', error: '', busy: false, timer: 0 };

    function escHtml(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function creditCall(action, extra) {
        var res = handle('POST', '/ajax/games.php', Object.assign({ game: 'credit', action: action }, extra || {}), {}, Date.now());
        flushNotices();
        return res;
    }
    function showToast(text, kind) {
        if (!doc || !doc.body) return;
        var wrap = $('clToasts');
        if (!wrap) { wrap = doc.createElement('div'); wrap.id = 'clToasts'; wrap.className = 'cl-toasts'; doc.body.appendChild(wrap); }
        var el = doc.createElement('div');
        el.className = 'cl-toast ' + (kind || 'info');
        el.setAttribute('role', 'status');
        el.textContent = text;
        el.addEventListener('click', function () { if (el.parentNode) el.parentNode.removeChild(el); });
        wrap.appendChild(el);
        setTimeout(function () { el.classList.add('out'); }, 9000);
        setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 9600);
    }
    function flushNotices() {
        if (!doc) return;
        var s = load();
        if (!s.pendingNotices.length) return;
        var list = s.pendingNotices.splice(0, s.pendingNotices.length);
        save(s);
        for (var i = 0; i < list.length; i++) showToast(list[i].text, list[i].kind);
    }
    function updateCreditButton(s, now) {
        if (!doc) return;
        var btn = doc.querySelector('[data-credit]');
        if (!btn) return;
        if (s.credit) {
            btn.textContent = 'Долг ' + fmt(s.credit.due);
            btn.classList.add('debt');
            btn.title = 'Кредит · вернуть до ' + whenText(s.credit.deadline, now) + ' · осталось ' + durText(s.credit.deadline - now);
        } else {
            btn.textContent = 'Кредит';
            btn.classList.remove('debt');
            btn.title = s.creditBlockUntil > now ? 'Кредиты заблокированы до ' + whenText(s.creditBlockUntil, now) : 'Взять кредит в банке';
        }
    }

    function isCreditOpen() { var m = $('clCredit'); return !!(m && !m.hidden); }
    function closeCreditModal() {
        var m = $('clCredit');
        if (m) m.hidden = true;
        var other = ($('clAuth') && !$('clAuth').hidden) || ($('clAdmin') && !$('clAdmin').hidden);
        if (doc && doc.body && !other) doc.body.classList.remove('cl-modal-open');
    }
    function openCreditModal() {
        injectCreditModal();
        var m = $('clCredit');
        if (!m) return;
        creditUi.error = '';
        var s = load();
        if (!s.credit) { creditUi.bank = null; creditUi.offer = null; creditUi.amount = ''; }
        m.hidden = false;
        if (doc && doc.body) doc.body.classList.add('cl-modal-open');
        renderCreditModal();
    }

    function banksHtml(st) {
        return st.banks.map(function (b) {
            return '<button type="button" class="cl-bank' + (b.available ? '' : ' off') + '" data-bank="' + escHtml(b.id) + '"' + (b.available ? '' : ' disabled') + '>' +
                '<b>' + escHtml(b.name) + '</b><em>рейтинг от ' + b.min.toFixed(1) + '</em>' +
                '<span>до ' + fmt(b.maxSum) + ' сапфиров · ' + b.rateMin + '–' + b.rateMax + '%</span>' +
                '<u>' + (b.available ? 'Ваш лимит: ' + fmt(b.limit) + ' сапфиров' : escHtml(b.reason)) + '</u>' +
            '</button>';
        }).join('');
    }
    function banksListHtml(st) {
        var now = Date.now();
        var h = '';
        h += '<b class="cl-modal-title" id="clCreditTitle">Кредит из банка</b>';
        h += '<p class="cl-modal-sub">Кредитный рейтинг: <b class="cl-score">' + st.scoreText + '</b> из 5 · погашено кредитов: ' + st.closed + '</p>';
        if (st.blockLeft > 0) {
            h += '<div class="cl-credit-block">Кредиты заблокированы до ' + whenText(st.blockUntil, now) + ' · осталось ' + durText(st.blockLeft) + '</div>';
        }
        h += '<div class="cl-banks">' + banksHtml(st) + '</div>';
        h += '<p class="cl-credit-rules">Рейтинг — средняя оценка погашенных кредитов: 5 — вовремя, 2 — с просрочкой, 0 — не погашен. Он открывает банки и увеличивает лимит. Ставка 0–45%, за каждую ставку долг растёт на 0,1% суммы кредита.</p>';
        h += '<div class="cl-topup-note' + (creditUi.error ? ' bad' : '') + '" id="clCreditNote" role="status">' + escHtml(creditUi.error) + '</div>';
        return h;
    }
    function offerHtml(offer) {
        var bank = findBank(offer.bank);
        var lim = offer.limit;
        var presets = [1000, 5000, 10000, 25000, 50000, 100000, 250000, 500000].filter(function (v) { return v < lim && v >= CREDIT_MIN; });
        var ph = presets.map(function (v) { return '<button type="button" data-preset="' + v + '">' + fmt(v) + '</button>'; }).join('');
        return '<b class="cl-modal-title" id="clCreditTitle">Кредит · ' + escHtml(bank ? bank.name : offer.bankName) + '</b>' +
            '<p class="cl-modal-sub">' + escHtml(bank ? bank.note : '') + '. Ставка зафиксирована для этого предложения.</p>' +
            '<div class="cl-credit-card">' +
                '<div class="cl-crow"><span>Ставка банка</span><b>' + offer.rate + '%</b></div>' +
                '<div class="cl-crow"><span>Ваш лимит</span><b>' + fmt(lim) + ' сапфиров</b></div>' +
                '<div class="cl-crow"><span>Срок погашения</span><b id="clOfferTerm">—</b></div>' +
                '<div class="cl-crow"><span>За каждую ставку</span><b id="clOfferFee">—</b></div>' +
                '<div class="cl-crow"><span>К возврату</span><b id="clOfferDue">—</b></div>' +
            '</div>' +
            '<label class="cl-credit-label" for="clCreditAmount">Сумма кредита <small>от ' + fmt(CREDIT_MIN) + ' до ' + fmt(lim) + '</small></label>' +
            '<input class="cl-credit-amount" id="clCreditAmount" inputmode="numeric" autocomplete="off" maxlength="9" value="' + escHtml(creditUi.amount) + '" placeholder="' + fmt(Math.min(lim, 5000)) + '">' +
            '<div class="cl-credit-presets">' + ph + '<button type="button" data-preset="' + lim + '">Макс</button></div>' +
            '<button type="button" class="cl-take" id="clTakeBtn" data-take>Взять кредит</button>' +
            '<button type="button" class="cl-back" data-bank-back>← Другой банк</button>' +
            '<div class="cl-topup-note' + (creditUi.error ? ' bad' : '') + '" id="clCreditNote" role="status">' + escHtml(creditUi.error) + '</div>';
    }
    function activeCreditHtml(c) {
        var h = '';
        h += '<b class="cl-modal-title" id="clCreditTitle">Кредит · ' + escHtml(c.bankName) + '</b>';
        h += '<p class="cl-modal-sub">Пока кредит не погашен, взять новый нельзя.</p>';
        h += '<div class="cl-credit-card' + (c.overdue ? ' late' : '') + '">';
        h += '<div class="cl-crow"><span>Взято в долг</span><b>' + fmt(c.principal) + ' сапфиров</b></div>';
        h += '<div class="cl-crow"><span>Ставка</span><b>' + c.rate + '%</b></div>';
        h += '<div class="cl-crow"><span>Процент</span><b>' + fmt(c.interest) + ' сапфиров</b></div>';
        h += '<div class="cl-crow"><span>За ставки (' + (c.feePerBet > 0 ? Math.round(c.fees / c.feePerBet) : 0) + ' × ' + fmt(c.feePerBet) + ')</span><b>+' + fmt(c.fees) + '</b></div>';
        h += '<div class="cl-crow big"><span>К возврату</span><b>' + fmt(c.due) + ' сапфиров</b></div>';
        h += '<div class="cl-crow"><span>' + (c.overdue ? 'Просрочка · новый срок' : 'Вернуть до') + '</span><b>' + whenText(c.deadline, Date.now()) + '</b></div>';
        h += '<div class="cl-crow"><span>Осталось</span><b id="clCreditLeft">' + durText(c.left) + '</b></div>';
        h += '<div class="cl-crow"><span>За каждую ставку</span><b>+' + fmt(c.feePerBet) + ' к долгу</b></div>';
        h += '</div>';
        if (c.overdue) h += '<div class="cl-credit-warn">Срок вышел: уже списано 15% баланса, на погашение добавлен 1 час. Если не погасить и за это время — спишут 50% баланса и кредиты заблокируют на 3 часа.</div>';
        h += '<button type="button" class="cl-repay" data-repay' + (c.canRepay ? '' : ' disabled') + '>Погасить ' + fmt(c.due) + '</button>';
        if (!c.canRepay) h += '<div class="cl-credit-hint">Не хватает ' + fmt(c.due - c.balance) + ' сапфиров. Долг растёт на ' + fmt(c.feePerBet) + ' за каждую ставку.</div>';
        h += '<div class="cl-topup-note' + (creditUi.error ? ' bad' : '') + '" id="clCreditNote" role="status">' + escHtml(creditUi.error) + '</div>';
        return h;
    }

    function offerState() {
        var o = creditUi.offer;
        if (!o) return null;
        var amount = parseInt(String(creditUi.amount || '').replace(/\D/g, ''), 10) || 0;
        var lim = o.limit;
        var sample = amount > 0 ? Math.min(Math.max(amount, CREDIT_MIN), Math.max(lim, CREDIT_MIN)) : CREDIT_MIN;
        var tb = creditTermBounds(sample, o.rate);
        var ok = amount >= CREDIT_MIN && amount <= lim;
        var interest = Math.round(amount * o.rate / 100);
        return { amount: amount, lim: lim, ok: ok, rate: o.rate, loH: tb.loH, hiH: tb.hiH, fee: creditFeePerBet(sample), interest: interest, due: amount + interest };
    }
    function termRangeText(loH, hiH) {
        var lo = Math.ceil(loH * 2) / 2, hi = Math.floor(hiH * 2) / 2;
        if (hi < lo) hi = lo;
        return 'от ' + durText(lo * 3600e3) + ' до ' + durText(hi * 3600e3);
    }
    function updateOfferUi() {
        var st = offerState();
        if (!st) return;
        var set = function (id, text) { var el = $(id); if (el) el.textContent = text; };
        set('clOfferTerm', termRangeText(st.loH, st.hiH));
        set('clOfferFee', '+' + fmt(st.fee) + ' к долгу');
        set('clOfferDue', st.amount > 0 ? fmt(st.amount) + ' + ' + st.rate + '% = ' + fmt(st.due) : '—');
        var btn = $('clTakeBtn');
        if (btn) {
            btn.disabled = !st.ok || creditUi.busy;
            if (st.amount <= 0) btn.textContent = 'Взять кредит';
            else if (st.amount < CREDIT_MIN) btn.textContent = 'Минимум ' + fmt(CREDIT_MIN);
            else if (st.amount > st.lim) btn.textContent = 'Максимум ' + fmt(st.lim);
            else btn.textContent = 'Взять ' + fmt(st.amount);
        }
        var note = $('clCreditNote');
        if (note) {
            if (st.amount > 0 && st.amount < CREDIT_MIN) { note.textContent = 'Минимальная сумма — ' + fmt(CREDIT_MIN) + ' сапфиров'; note.className = 'cl-topup-note bad'; }
            else if (st.amount > st.lim) { note.textContent = 'Лимит банка для вас — ' + fmt(st.lim) + ' сапфиров'; note.className = 'cl-topup-note bad'; }
            else { note.textContent = ''; note.className = 'cl-topup-note'; }
        }
    }
    function renderCreditModal() {
        var body = $('clCreditBody');
        if (!body) return;
        var st = creditCall('status');
        if (!st || st.error) { body.innerHTML = '<b class="cl-modal-title">Кредит</b><p class="cl-modal-sub">' + escHtml((st && st.error) || 'Ошибка') + '</p>'; return; }
        if (!st.active && creditUi.bank && creditUi.offer && st.blockLeft > 0) { creditUi.bank = null; creditUi.offer = null; creditUi.amount = ''; }
        var html;
        if (st.active) html = activeCreditHtml(st.active);
        else if (creditUi.bank && creditUi.offer) html = offerHtml(creditUi.offer);
        else html = banksListHtml(st);
        body.innerHTML = html;
        var s = load();
        syncDomBalance(s);
        updateCreditButton(s, Date.now());
        if (creditUi.offer && !st.active) updateOfferUi();
        if (creditUi.busy) { var b = body.querySelector('[data-take],[data-repay]'); if (b) b.disabled = true; }
    }
    function selectBank(id) {
        creditUi.error = '';
        var r = creditCall('offer', { bank: id });
        if (r.error) { creditUi.error = r.error; renderCreditModal(); return; }
        creditUi.bank = id;
        creditUi.offer = r;
        creditUi.amount = String(Math.min(r.limit, 5000));
        renderCreditModal();
        var inp = $('clCreditAmount');
        if (inp) { try { inp.focus(); inp.select(); } catch (e) { /* ignore */ } }
    }
    function afterCreditChange(noticeText) {
        creditUi.bank = null; creditUi.offer = null; creditUi.amount = ''; creditUi.error = '';
        var s = load();
        syncDomBalance(s);
        updateCreditButton(s, Date.now());
        renderCreditModal();
        // Game scripts keep their own balance variable — reload so they pick up the new balance.
        // The toast is shown again after the reload via state.flash so it is not cut short.
        if ($('whBal')) {
            if (noticeText) { s = load(); s.flash = { text: noticeText, kind: 'good' }; save(s); }
            setTimeout(function () { try { location.reload(); } catch (e) { /* ignore */ } }, 150);
        }
    }
    function takeCredit() {
        if (creditUi.busy || !creditUi.offer) return;
        var st = offerState();
        if (!st || !st.ok) { updateOfferUi(); return; }
        creditUi.busy = true;
        var r = creditCall('take', { offer: creditUi.offer.offer, amount: st.amount });
        creditUi.busy = false;
        if (r.error) { creditUi.error = r.error; renderCreditModal(); return; }
        afterCreditChange(r.notice);
    }
    function repayCredit() {
        if (creditUi.busy) return;
        creditUi.busy = true;
        var r = creditCall('repay', {});
        creditUi.busy = false;
        if (r.error) { creditUi.error = r.error; renderCreditModal(); return; }
        afterCreditChange(r.notice);
    }
    function injectCreditModal() {
        if (!doc || $('clCredit')) return;
        var wrap = doc.createElement('div');
        wrap.innerHTML =
            '<div class="cl-modal" id="clCredit" hidden>' +
                '<div class="cl-modal-bg" data-close></div>' +
                '<div class="cl-modal-box cl-credit-box" role="dialog" aria-modal="true" aria-labelledby="clCreditTitle">' +
                    '<button type="button" class="cl-modal-x" data-close aria-label="Закрыть">×</button>' +
                    '<div id="clCreditBody"></div>' +
                    '<div class="cl-modal-foot">' +
                        '<span>Баланс: <b id="clCreditBal">0</b></span>' +
                        '<button type="button" class="cl-reset" data-reset>Сбросить прогресс</button>' +
                    '</div>' +
                '</div>' +
            '</div>';
        doc.body.appendChild(wrap.firstChild);
        var m = $('clCredit');
        m.addEventListener('click', function (e) {
            var t = e.target;
            if (!t || !t.closest) return;
            if (t.closest('[data-close]')) { closeCreditModal(); return; }
            var bank = t.closest('[data-bank]');
            if (bank) { selectBank(bank.getAttribute('data-bank')); return; }
            if (t.closest('[data-bank-back]')) { creditUi.bank = null; creditUi.offer = null; creditUi.amount = ''; creditUi.error = ''; renderCreditModal(); return; }
            var pre = t.closest('[data-preset]');
            if (pre) {
                var inp = $('clCreditAmount');
                creditUi.amount = String(parseInt(pre.getAttribute('data-preset'), 10) || '');
                if (inp) inp.value = creditUi.amount;
                updateOfferUi();
                return;
            }
            if (t.closest('[data-take]')) { takeCredit(); return; }
            if (t.closest('[data-repay]')) { repayCredit(); return; }
            if (t.closest('[data-reset]')) {
                if (W.confirm && W.confirm('Сбросить баланс к 3 000, кредиты, рейтинг и историю?')) {
                    resetAll();
                    try { location.reload(); } catch (e2) { /* ignore */ }
                }
            }
        });
        m.addEventListener('input', function (e) {
            var t = e.target;
            if (!t || t.id !== 'clCreditAmount') return;
            t.value = t.value.replace(/\D/g, '').slice(0, 9);
            creditUi.amount = t.value;
            updateOfferUi();
        });
        m.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' && e.target && e.target.id === 'clCreditAmount') {
                var b = $('clTakeBtn');
                if (b && !b.disabled) { e.preventDefault(); takeCredit(); }
            }
        });
    }
    function resetAll() {
        // Keep the cloud admin_rev marker: a reset clears progress but must still be
        // accepted by the cloud after an admin edited this player.
        var keepRev = null;
        try {
            var cur = load();
            if (cur && cur.adminRev != null && isFinite(+cur.adminRev)) keepRev = Math.round(+cur.adminRev);
        } catch (e) { keepRev = null; }
        mem = null;
        try { if (typeof localStorage !== 'undefined') localStorage.removeItem(KEY); } catch (e) { /* ignore */ }
        for (var i = 0; i < resetHooks.length; i++) {
            try { resetHooks[i](); } catch (e) { /* ignore */ }
        }
        if (keepRev != null) {
            var fresh = load();
            fresh.adminRev = keepRev;
            save(fresh);
        }
    }
    function domTick() {
        if (!doc) return;
        var s = load();
        var changed = creditTick(s, Date.now());
        if (changed) { save(s); syncDomBalance(s); }
        flushNotices();
        updateCreditButton(s, Date.now());
        if (isCreditOpen()) {
            var ae = doc.activeElement;
            if (ae && ae.id === 'clCreditAmount') updateOfferUi();
            else renderCreditModal();
        }
    }
    function initDom() {
        if (!doc) return;
        injectCreditModal();
        var s = load();
        var changed = creditTick(s, Date.now());
        if (changed) save(s);
        syncDomBalance(s);
        hydrateHistory();
        observeBalance();
        updateCreditButton(s, Date.now());
        flushNotices();
        if (s.flash && s.flash.text) {
            showToast(s.flash.text, s.flash.kind || 'good');
            s = load(); s.flash = null; save(s);
        }
        doc.addEventListener('click', function (e) {
            var t = e.target;
            if (!t || !t.closest) return;
            var b = t.closest('[data-credit]');
            if (b) { e.preventDefault(); openCreditModal(); }
        });
        doc.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeCreditModal(); });
        creditUi.timer = setInterval(domTick, 1000);
    }
    if (doc) {
        if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', initDom);
        else setTimeout(initDom, 0);
    }

    // small public surface for debugging / tests
    W.__JMClone = {
        KEY: KEY,
        handle: handle,
        load: load,
        save: save,
        setState: setState,
        onSave: function (fn) { if (typeof fn === 'function') saveHooks.push(fn); },
        onReset: function (fn) { if (typeof fn === 'function') resetHooks.push(fn); },
        reset: resetAll,
        fakeResponse: fakeResponse,
        parseBody: parseBody,
        parseQuery: parseQuery,
        fmt: fmt,
        avatar: avatarUrl,
        crashFor: crashFor,
        crashForLucky: crashForLucky,
        crashAt: crashAt,
        crashTimeTo: crashTimeTo,
        raceOutcome: raceOutcome,
        raceOutcomeFor: raceOutcomeFor,
        raceVisible: raceVisible,
        pigFirstPass: pigFirstPass,
        pigNextPass: pigNextPass,
        pigLuckSave: pigLuckSave,
        pigView: pigView,
        luckOf: luckOf,
        luckAttempts: luckAttempts,
        creditScore: creditScore,
        creditTermBounds: creditTermBounds,
        creditFeePerBet: creditFeePerBet,
        creditTick: creditTick,
        durText: durText,
        creditBanks: CREDIT_BANKS,
        constants: {
            CREDIT_MIN: CREDIT_MIN, CREDIT_BLOCK_MS: CREDIT_BLOCK_MS, CREDIT_LATE_PCT: CREDIT_LATE_PCT,
            CREDIT_DEFAULT_PCT: CREDIT_DEFAULT_PCT, CREDIT_EXTRA_MS: CREDIT_EXTRA_MS,
            CREDIT_RATE_ONTIME: CREDIT_RATE_ONTIME, CREDIT_RATE_LATE: CREDIT_RATE_LATE, CREDIT_RATE_DEFAULT: CREDIT_RATE_DEFAULT,
            INITIAL_BALANCE: INITIAL_BALANCE, SECTORS: SECTORS, SECTOR_W: SECTOR_W, PLINKO_MULT: PLINKO_MULT,
            SLOT_CHANCE: SLOT_CHANCE, SLOT_PAIR: SLOT_PAIR, SLOT_TRIPLE: SLOT_TRIPLE, MINES_MULT: MINES_MULT,
            MINES_CELLS: MINES_CELLS, CRASH_H: CRASH_H, CRASH_ALPHA: CRASH_ALPHA, CRASH_SEED_HIST: CRASH_SEED_HIST,
            CRASH_GAP: CRASH_GAP, CRASH_OVER: CRASH_OVER, RACE_BETA: RACE_BETA, RACE_CYCLE: RACE_CYCLE, RACE_RUN: RACE_RUN, RACE_OVER: RACE_OVER,
            PIG_MODES: PIG_MODES, PIG_FIRST_BASE: PIG_FIRST_BASE, PIG_FIRST_STEP: PIG_FIRST_STEP, PIG_FIRST_JITTER: PIG_FIRST_JITTER,
            PIG_LUCK_DODGE: PIG_LUCK_DODGE, PIG_JUMP_CD: PIG_JUMP_CD,
            LUCK_MAX: LUCK_MAX, MIN_BET: MIN_BET, MAX_BET: MAX_BET
        }
    };
})();
