/**
 * Core manual orders (2026-12-23, the owner's request): "Sell down to target" and "Buy up to target"
 * buttons on the Core page, with the user's own limit price. Design: docs/DESIGN_CORE_SELL_DOWN_2026-12.md.
 *
 * Core still never trades on its own initiative for a SELL. A sale happens only when the account's own
 * logged-in user previews it and confirms it. The server recomputes everything from live broker data at
 * confirm time and never sells below target. It refuses if the numbers moved more than 5% from what the
 * user saw.
 */
const axios = require('axios');
const { query } = require('../config/database');
const { logger } = require('../utils/logger');

const MIN_ORDER_USD = 50;       // same floor as Core's daily buy
const MAX_LIMIT_DEVIATION = 0.10; // fat-finger guard: limit within ±10% of the live quote
const MAX_QTY_DRIFT = 0.05;     // confirm refused if the server's qty differs >5% from the preview
const DAY_MS = 86400000;

// ── Pure helpers (unit-tested) ────────────────────────────────────────────────

const round4 = x => Math.floor(x * 10000 + 1e-9) / 10000;
/** Valid price tick: whole cents at $1+, 4 decimals below $1 (Alpaca rejects sub-penny prices at $1+). */
const roundPrice = x => (x >= 1 ? Math.round(x * 100) / 100 : Math.round(x * 10000) / 10000);

/** Suggested limit: 0.5% through the quote, the same as the bot's own orders. */
function suggestedLimit(side, quote) {
    return roundPrice(quote * (side === 'sell' ? 0.995 : 1.005));
}

/** null when OK, else the reason the limit price is refused. */
function checkLimit(limitPrice, quote) {
    if (!(limitPrice > 0)) return 'Enter a limit price above $0.';
    if (!(quote > 0)) return 'No live price for this stock right now — try again in a minute.';
    const dev = Math.abs(limitPrice / quote - 1);
    if (dev > MAX_LIMIT_DEVIATION) return `Limit $${limitPrice.toFixed(2)} is ${(dev * 100).toFixed(1)}% away from the live price $${quote.toFixed(2)} — keep it within ${MAX_LIMIT_DEVIATION * 100}%.`;
    return null;
}

/**
 * How much to sell so the holding comes down to its target — never below it.
 * value = the core part's market value now; qty = shares held (core part).
 */
function planSell({ equity, targetPct, value, qty, limitPrice }) {
    if (!(targetPct > 0)) return { ok: false, reason: 'Target is 0% (hold-only). Set a target above 0% to sell down to it; selling a whole holding is done in Alpaca.' };
    if (!(equity > 0) || !(limitPrice > 0)) return { ok: false, reason: 'Account value or price unavailable.' };
    const targetUsd = equity * targetPct / 100;
    const excessUsd = value - targetUsd;
    if (excessUsd < MIN_ORDER_USD) return { ok: false, reason: `Only $${Math.max(0, excessUsd).toFixed(2)} above target — below the $${MIN_ORDER_USD} minimum.`, targetUsd, excessUsd };
    // Size at the higher of the limit and the value per share, so a fill at a better price still can't
    // take the holding below target.
    const perShare = qty > 0 ? Math.max(limitPrice, value / qty) : limitPrice;
    let sellQty = round4(excessUsd / perShare);
    sellQty = Math.min(sellQty, round4(qty));
    if (!(sellQty > 0) || sellQty * limitPrice < MIN_ORDER_USD) return { ok: false, reason: `Order would be under the $${MIN_ORDER_USD} minimum.`, targetUsd, excessUsd };
    return { ok: true, qty: sellQty, estProceeds: +(sellQty * limitPrice).toFixed(2), targetUsd: +targetUsd.toFixed(2), excessUsd: +excessUsd.toFixed(2) };
}

/**
 * How much to buy toward target with the user's limit: capped by the gap, the cash above the reserve
 * (plus any cash set aside from sales), and the platform's per-order cap.
 */
function planBuy({ equity, targetPct, value, cash, reservePct, heldCashUsd = 0, limitPrice, maxOrderUsd = Infinity }) {
    if (!(targetPct > 0)) return { ok: false, reason: 'Target is 0% (hold-only) — raise the target to buy.' };
    if (!(equity > 0) || !(limitPrice > 0)) return { ok: false, reason: 'Account value or price unavailable.' };
    const targetUsd = equity * targetPct / 100;
    const gapUsd = targetUsd - value;
    if (gapUsd < MIN_ORDER_USD) return { ok: false, reason: `Only $${Math.max(0, gapUsd).toFixed(2)} below target — below the $${MIN_ORDER_USD} minimum.`, targetUsd, gapUsd };
    const reserveUsd = equity * reservePct / 100 + Math.max(0, heldCashUsd);
    const freeUsd = Math.max(0, (cash || 0) - reserveUsd);
    const spend = Math.min(gapUsd, freeUsd, maxOrderUsd);
    const qty = round4(spend / limitPrice);
    if (!(qty > 0) || qty * limitPrice < MIN_ORDER_USD) {
        return { ok: false, reason: `Not enough free cash: $${(cash || 0).toFixed(2)} cash, $${reserveUsd.toFixed(2)} kept as reserve${heldCashUsd > 0 ? ' (incl. cash set aside from sales)' : ''}.`, targetUsd, gapUsd, freeUsd };
    }
    return { ok: true, qty, estCost: +(qty * limitPrice).toFixed(2), targetUsd: +targetUsd.toFixed(2), gapUsd: +gapUsd.toFixed(2), freeUsd: +freeUsd.toFixed(2), limitedByCash: freeUsd < gapUsd };
}

/**
 * FIFO lots for one symbol from broker activities (oldest first), then what selling `sellQty` realizes.
 * events: [{ time, side:'buy'|'sell', qty, price|null }] — price null = transferred in, basis unknown.
 */
function fifoSale(events, sellQty, sellPrice, now = new Date()) {
    const lots = [];
    for (const e of [...events].sort((a, b) => (a.time < b.time ? -1 : 1))) {
        if (e.side === 'buy') { lots.push({ qty: e.qty, price: e.price, time: e.time }); continue; }
        let q = e.qty;
        while (q > 1e-9 && lots.length) { const take = Math.min(q, lots[0].qty); lots[0].qty -= take; q -= take; if (lots[0].qty <= 1e-9) lots.shift(); }
    }
    let left = sellQty, shortTerm = 0, longTerm = 0, unknownQty = 0, lossLots = 0, newestSoldBuy = null;
    const parts = [];
    for (const l of lots) {
        if (left <= 1e-9) break;
        const take = Math.min(left, l.qty);
        left -= take;
        if (l.price == null) { unknownQty += take; parts.push({ qty: take, bought: l.time, basis: null }); continue; }
        const pl = take * (sellPrice - l.price);
        const long = (now - new Date(l.time)) / DAY_MS > 365;
        if (long) longTerm += pl; else shortTerm += pl;
        if (pl < 0) lossLots++;
        if (!newestSoldBuy || l.time > newestSoldBuy) newestSoldBuy = l.time;
        parts.push({ qty: take, bought: l.time, basis: l.price, pl: +pl.toFixed(2), longTerm: long });
    }
    // Not enough history to cover the sale (e.g. shares that arrived before the activity window).
    if (left > 1e-6) unknownQty += left;
    let longTermFrom = null;
    if (newestSoldBuy) { const d = new Date(newestSoldBuy); d.setUTCFullYear(d.getUTCFullYear() + 1); d.setUTCDate(d.getUTCDate() + 1); longTermFrom = d.toISOString().slice(0, 10); }
    return { shortTerm: +shortTerm.toFixed(2), longTerm: +longTerm.toFixed(2), unknownQty: round4(unknownQty), lossLots, parts, longTermFrom };
}

// ── Scheduling (2026-12-24, the owner's request) ─────────────────────────────
// "Place the order any time; the app sends it in market hours." The order is kept in the app (status
// 'scheduled') and sent by the scheduler tick at its time, after re-running every check on live prices.
const OPEN_MIN = 9 * 60 + 30;
const OPEN_DELAY_MIN = 5;        // "at the open" = 9:35 ET: skip the jumpiest first minutes
const LAST_SEND_BEFORE_CLOSE_MIN = 15; // a chosen time must leave the order some time to fill

const _isTradingDay = dayStr => {
    const { NYSE_HOLIDAYS } = require('../utils/marketCalendar');
    const dow = new Date(`${dayStr}T12:00:00Z`).getUTCDay();
    return dow !== 0 && dow !== 6 && !NYSE_HOLIDAYS.has(dayStr);
};
const _closeMin = dayStr => require('../utils/marketCalendar').marketCloseMinutesET(new Date(`${dayStr}T17:00:00Z`));
const _etMinutes = now => {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(now);
    return (+p.find(x => x.type === 'hour').value % 24) * 60 + +p.find(x => x.type === 'minute').value;
};
/** A moment on an ET calendar day, `min` minutes after ET midnight. */
const _etAt = (dayStr, min) => new Date(require('../utils/marketCalendar').etMidnight(new Date(`${dayStr}T12:00:00Z`)).getTime() + min * 60000);
const _fmtMin = m => `${((Math.floor(m / 60) + 11) % 12) + 1}:${String(m % 60).padStart(2, '0')} ${m >= 720 ? 'PM' : 'AM'}`;

/** The session an order made now belongs to: today until today's close, else the next trading day. */
function nextSessionDay(now = new Date()) {
    let day = etDate(now);
    if (_isTradingDay(day) && _etMinutes(now) < _closeMin(day)) return day;
    const d = new Date(`${day}T12:00:00Z`);
    do { d.setUTCDate(d.getUTCDate() + 1); day = d.toISOString().slice(0, 10); } while (!_isTradingDay(day));
    return day;
}

/** Session facts for the dialog: which day, open/close (ET), early close. */
function sessionInfo(now = new Date()) {
    const day = nextSessionDay(now);
    const closeMin = _closeMin(day);
    return { day, openEt: _fmtMin(OPEN_MIN), closeEt: _fmtMin(closeMin), earlyClose: closeMin < 16 * 60,
        atOpenEt: _fmtMin(OPEN_MIN + OPEN_DELAY_MIN), latestEt: _fmtMin(closeMin - LAST_SEND_BEFORE_CLOSE_MIN) };
}

/**
 * When a scheduled order is sent. when = 'open' (9:35 ET of the session) or 'HH:MM' (24h, ET) within the
 * session and at least 15 minutes before its close. Returns { day, runAt } or { error }.
 */
function resolveRunAt(when, now = new Date()) {
    const day = nextSessionDay(now);
    const closeMin = _closeMin(day);
    let min;
    if (!when || when === 'open') min = OPEN_MIN + OPEN_DELAY_MIN;
    else {
        const m = /^(\d{1,2}):(\d{2})$/.exec(String(when));
        if (!m || +m[1] > 23 || +m[2] > 59) return { error: 'Pick a time like 10:30 (Eastern Time).' };
        min = +m[1] * 60 + +m[2];
        if (min < OPEN_MIN || min > closeMin - LAST_SEND_BEFORE_CLOSE_MIN) {
            return { error: `Pick a time between ${_fmtMin(OPEN_MIN)} and ${_fmtMin(closeMin - LAST_SEND_BEFORE_CLOSE_MIN)} ET${closeMin < 960 ? ' (early close that day)' : ''}.` };
        }
    }
    let runAt = _etAt(day, min);
    if (runAt < now) {
        if (when && when !== 'open') return { error: `${_fmtMin(min)} ET has already passed today — pick a later time.` };
        runAt = now; // "at the open" after 9:35 = right away (only reachable when the market is open)
    }
    return { day, runAt, runAtEt: _fmtMin(min) };
}

/** Wash-sale warning: a sold lot at a loss AND a buy of the same stock in the last 30 days. */
function washSaleRisk(events, sale, now = new Date()) {
    if (!sale.lossLots) return false;
    return events.some(e => e.side === 'buy' && e.price != null && now - new Date(e.time) <= 30 * DAY_MS);
}

// ── I/O ───────────────────────────────────────────────────────────────────────

let _ready = false;
async function ensureTables() {
    if (_ready) return;
    await require('./coreHoldingsService').ensureTable();
    await query(`ALTER TABLE core_settings ADD COLUMN IF NOT EXISTS held_cash_usd NUMERIC NOT NULL DEFAULT 0`);
    await query(`
        CREATE TABLE IF NOT EXISTS core_manual_orders (
            id          SERIAL PRIMARY KEY,
            user_id     TEXT        NOT NULL,
            symbol      TEXT        NOT NULL,
            et_date     DATE        NOT NULL,
            side        TEXT        NOT NULL,
            qty         NUMERIC     NOT NULL,
            limit_price NUMERIC     NOT NULL,
            keep_cash   BOOLEAN     NOT NULL DEFAULT false,
            status      TEXT        NOT NULL,
            order_id    TEXT,
            filled_qty  NUMERIC,
            filled_price NUMERIC,
            detail      JSONB,
            credited_usd NUMERIC    NOT NULL DEFAULT 0,
            notified_status TEXT,
            created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (user_id, symbol, et_date)
        )`);
    await query(`ALTER TABLE core_manual_orders ADD COLUMN IF NOT EXISTS notified_status TEXT`);
    await query(`ALTER TABLE core_manual_orders ADD COLUMN IF NOT EXISTS run_at TIMESTAMPTZ`); // scheduled orders: when to send
    // Rows from before the watcher existed: their placing message already went out — start from their current state.
    await query(`UPDATE core_manual_orders SET notified_status = status WHERE notified_status IS NULL AND status <> 'submitting'`);
    _ready = true;
}

const etDate = (now = new Date()) => now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

async function getHeldCash(userId) {
    await ensureTables();
    const r = await query(`SELECT held_cash_usd::float AS v FROM core_settings WHERE user_id = $1`, [String(userId)]);
    return r.rows[0]?.v || 0;
}

async function _addHeldCash(userId, usd) {
    if (!(Math.abs(usd) > 0.005)) return;
    await query(`INSERT INTO core_settings (user_id, held_cash_usd) VALUES ($1, GREATEST(0, $2::numeric))
                 ON CONFLICT (user_id) DO UPDATE SET held_cash_usd = GREATEST(0, core_settings.held_cash_usd + $2::numeric), updated_at = NOW()`,
        [String(userId), usd]);
}

/** Broker headers for this user's OWN keys. Refuses the shared fallback account. */
async function _ownBroker(userId) {
    const cr = await require('./userDatabaseService').getUserAlpacaCredentials(userId);
    let allowed = cr.source === 'user' && !!cr.keyId;
    if (!allowed && cr.source === 'env' && cr.isPaper !== false && cr.keyId) {
        // The shared .env keys are the owner's paper account, traded as user CORE_MANUAL_SHARED_PAPER_USER
        // ('user'). Other keyless logins also fall back to those keys, so only that one account may use them here.
        const r = await query(`SELECT username FROM users WHERE id::text = $1`, [String(userId)]);
        allowed = r.rows[0]?.username === (process.env.CORE_MANUAL_SHARED_PAPER_USER || 'user');
    }
    if (!allowed) { const e = new Error('Connect your own Alpaca account first — manual Core orders only run on your own account.'); e.status = 400; throw e; }
    return { base: cr.isPaper === false ? 'https://api.alpaca.markets' : 'https://paper-api.alpaca.markets',
        headers: { 'APCA-API-KEY-ID': cr.keyId, 'APCA-API-SECRET-KEY': cr.secretKey } };
}

/**
 * "Keep as cash" uses REAL fill proceeds: a resting order adds cash as it fills; an unfilled or expired one
 * adds nothing. Brings set-aside cash in line with the broker for this user's recent keep-cash sales.
 */
async function syncKeepCash(userId) {
    await ensureTables();
    const rows = (await query(
        `SELECT id, order_id, credited_usd::float AS credited FROM core_manual_orders
         WHERE user_id = $1 AND side = 'sell' AND keep_cash AND order_id IS NOT NULL
           AND (status NOT IN ('filled','canceled','expired','rejected','failed') OR credited_usd = 0
                OR credited_usd < COALESCE(filled_qty * filled_price, 0) - 0.01)
           AND created_at > NOW() - INTERVAL '5 days'`,
        [String(userId)])).rows;
    if (!rows.length) return;
    const { base, headers } = await _ownBroker(userId);
    for (const r of rows) {
        const o = (await axios.get(`${base}/v2/orders/${r.order_id}`, { headers, timeout: 15000 })).data;
        const proceeds = (parseFloat(o.filled_qty) || 0) * (parseFloat(o.filled_avg_price) || 0);
        await _addHeldCash(userId, proceeds - r.credited);
        await query(`UPDATE core_manual_orders SET status = $2, filled_qty = $3, filled_price = $4, credited_usd = $5 WHERE id = $1`,
            [r.id, o.status, parseFloat(o.filled_qty) || 0, parseFloat(o.filled_avg_price) || null, proceeds]);
    }
}

async function releaseHeldCash(userId) {
    await ensureTables();
    await query(`UPDATE core_settings SET held_cash_usd = 0, updated_at = NOW() WHERE user_id = $1`, [String(userId)]);
    logger.info('[CoreManual] Held cash released', { userId });
    return { heldCashUsd: 0 };
}

/** This account's FILL + ACATS history for one symbol, as FIFO events. Paged; bounded. */
async function _symbolEvents(userId, symbol) {
    const { base, headers } = await _ownBroker(userId);
    const out = [];
    let token = null;
    for (let page = 0; page < 60; page++) {
        const params = { activity_types: 'FILL,ACATS', page_size: 100, direction: 'desc', ...(token ? { page_token: token } : {}) };
        const rows = (await axios.get(`${base}/v2/account/activities`, { params, headers, timeout: 15000 })).data || [];
        for (const a of rows) {
            if (String(a.symbol || '').toUpperCase() !== symbol) continue;
            if (a.activity_type === 'FILL') {
                out.push({ time: a.transaction_time, side: a.side === 'buy' ? 'buy' : 'sell', qty: Math.abs(+a.qty), price: +a.price });
            } else if (a.activity_type === 'ACATS' && +a.qty > 0 && /^ACAT Share For /i.test(a.description || '')) {
                out.push({ time: `${a.date}T12:00:00Z`, side: 'buy', qty: +a.qty, price: null }); // transferred in: basis unknown here
            }
        }
        if (rows.length < 100) break;
        token = rows[rows.length - 1].id;
    }
    return out;
}

/** Live numbers for one Core symbol of this user's own account. */
async function _context(userId, symbol) {
    await _ownBroker(userId); // never the shared fallback account
    const core = require('./coreHoldingsService');
    const broker = require('./brokerService');
    const rows = await core.getCoreRows(userId);
    const row = rows.find(r => r.symbol === symbol);
    if (!row) { const e = new Error(`${symbol} is not in your Core list.`); e.status = 400; throw e; }
    const [acct, positions, settings, heldCashUsd] = await Promise.all([
        broker.getAccountInfo(userId), broker.getPositions(userId), core.getSettings(userId), getHeldCash(userId)]);
    const pos = positions.find(p => String(p.symbol).toUpperCase() === symbol);
    let qty = pos ? parseFloat(pos.qty) || 0 : 0;
    let value = pos ? parseFloat(pos.marketValue) || 0 : 0;
    // Paper cash-sweep shares share the symbol but aren't core (same rule as rebalanceCore).
    const addons = require('./coreAddonsService');
    const { sweepQty } = await addons.getAddonSettings(userId).catch(() => ({ sweepQty: 0 }));
    if (symbol === addons.SWEEP_SYMBOL && sweepQty > 0 && qty > 0) {
        const px = value / qty; qty = Math.max(0, qty - sweepQty); value = qty * px;
    }
    const quote = await require('./dataProvider').getQuote(symbol).catch(() => null);
    return { row, equity: acct.portfolioValue, cash: acct.cashBalance, qty, value, settings, heldCashUsd,
        quote: quote?.price || (qty > 0 ? value / qty : 0) };
}

/** Below-target holdings Core would reinvest freed cash into (for the confirmation text). */
async function _reinvestList(userId, equity) {
    const core = require('./coreHoldingsService');
    const positions = await require('./brokerService').getPositions(userId);
    const mv = Object.fromEntries(positions.map(p => [String(p.symbol).toUpperCase(), parseFloat(p.marketValue) || 0]));
    return (await core.getCoreRows(userId))
        .filter(r => r.targetPct > 0)
        .map(r => ({ symbol: r.symbol, gapUsd: +(equity * r.targetPct / 100 - (mv[r.symbol] || 0)).toFixed(2) }))
        .filter(r => r.gapUsd >= MIN_ORDER_USD)
        .sort((a, b) => b.gapUsd - a.gapUsd);
}

/** What a sell-down / buy-up would do right now. Places nothing. */
async function preview(userId, { symbol, side, limitPrice } = {}, now = new Date(), { excludeId = null } = {}) {
    await ensureTables();
    symbol = String(symbol || '').toUpperCase();
    if (!['sell', 'buy'].includes(side)) { const e = new Error('side must be sell or buy'); e.status = 400; throw e; }
    const { isMarketOpen } = require('../utils/marketCalendar');
    const ctx = await _context(userId, symbol);
    const limit = roundPrice(limitPrice != null && limitPrice !== '' ? Number(limitPrice) : suggestedLimit(side, ctx.quote));
    const session = sessionInfo(now);
    const base = { symbol, side, quote: ctx.quote, limitPrice: limit, suggestedLimit: suggestedLimit(side, ctx.quote),
        marketOpen: isMarketOpen(now), session, equity: ctx.equity, targetPct: ctx.row.targetPct, valueNow: +ctx.value.toFixed(2),
        qtyHeld: ctx.qty, currentPct: ctx.equity ? +(ctx.value / ctx.equity * 100).toFixed(2) : null, heldCashUsd: ctx.heldCashUsd };
    const limitErr = checkLimit(limit, ctx.quote);
    if (limitErr) return { ...base, ok: false, reason: limitErr };
    // One order per stock per trading day — the day the order runs in (tonight's order counts for the next session).
    const done = await query(`SELECT side, status FROM core_manual_orders WHERE user_id = $1 AND symbol = $2 AND et_date = $3 AND ($4::int IS NULL OR id <> $4::int)
                                 AND NOT (order_id IS NULL AND status IN ('canceled','skipped','expired','failed'))`,
        [String(userId), symbol, session.day, excludeId]);
    if (done.rows.length) return { ...base, ok: false, reason: `There is already a Core ${done.rows[0].side} for ${symbol} on ${session.day} (${done.rows[0].status}). One manual order per stock per day.` };

    if (side === 'sell') {
        const plan = planSell({ equity: ctx.equity, targetPct: ctx.row.targetPct, value: ctx.value, qty: ctx.qty, limitPrice: limit });
        if (!plan.ok) return { ...base, ...plan };
        let tax = null, washSale = false;
        try {
            const events = await _symbolEvents(userId, symbol);
            tax = fifoSale(events, plan.qty, limit, now);
            washSale = washSaleRisk(events, tax, now);
        } catch (err) { tax = { error: 'Tax estimate unavailable right now.' }; logger.debug('[CoreManual] Lots lookup failed', { userId, symbol, error: err.message }); }
        const reinvest = await _reinvestList(userId, ctx.equity).catch(() => []);
        return { ...base, ...plan, tax, washSale, reinvestInto: reinvest.filter(r => r.symbol !== symbol),
            cancelNote: `Any open order on ${symbol} (for example a resting Core buy) is cancelled first, so the shares are free to sell.`,
            fillNote: limit > ctx.quote ? 'Your limit is above the current price — it may not fill today. Unfilled shares expire at the close.' : null };
    }
    const maxOrderUsd = parseFloat(process.env.MAX_BOT_INVESTMENT_USD || '5000') * 0.98;
    const plan = planBuy({ equity: ctx.equity, targetPct: ctx.row.targetPct, value: ctx.value, cash: ctx.cash,
        reservePct: ctx.settings.cashReservePct, heldCashUsd: ctx.heldCashUsd, limitPrice: limit, maxOrderUsd });
    if (!plan.ok) return { ...base, ...plan };
    return { ...base, ...plan,
        fillNote: limit < ctx.quote ? 'Your limit is below the current price — it may not fill today. Unfilled shares expire at the close.' : null };
}

/**
 * Place the confirmed order. Body: { symbol, side, limitPrice, expectedQty, keepCash }.
 * Recomputes from live data; refuses if closed, if the plan is no longer valid, or if the quantity moved >5%.
 */
async function execute(userId, { symbol, side, limitPrice, expectedQty, keepCash = false } = {}, now = new Date()) {
    symbol = String(symbol || '').toUpperCase();
    const fail = (msg, status = 400) => { const e = new Error(msg); e.status = status; throw e; };
    if (!(Number(limitPrice) > 0)) fail('Enter a limit price.');
    const p = await preview(userId, { symbol, side, limitPrice: Number(limitPrice) }, now);
    if (!p.marketOpen) fail('The market is closed — use "Schedule" to send this order when the market opens.');
    if (!p.ok) fail(p.reason || 'Order not possible right now.');
    const exp = Number(expectedQty);
    if (!(exp > 0) || Math.abs(p.qty - exp) / exp > MAX_QTY_DRIFT) {
        fail(`Prices moved — the order is now ${p.qty} shares instead of ${exp}. Please review it again.`, 409);
    }
    const uid = String(userId), day = p.session.day;
    // Claim the day's slot first (unique key) so a double-click can never place two orders.
    // An order that never reached the broker (canceled before sending, not sent, failed) does not use up the day.
    await query(`DELETE FROM core_manual_orders WHERE user_id = $1 AND symbol = $2 AND et_date = $3 AND order_id IS NULL AND status IN ('canceled','skipped','expired','failed')`, [uid, symbol, day]);
    let rowId;
    try {
        rowId = (await query(`INSERT INTO core_manual_orders (user_id, symbol, et_date, side, qty, limit_price, keep_cash, status, detail)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, 'submitting', $8) RETURNING id`,
            [uid, symbol, day, side, p.qty, p.limitPrice, !!keepCash && side === 'sell', JSON.stringify({ preview: { qty: p.qty, quote: p.quote, targetPct: p.targetPct, valueNow: p.valueNow } })])).rows[0].id;
    } catch (err) {
        if (err.code === '23505') fail(`A Core order for ${symbol} was already placed today.`, 409);
        throw err;
    }
    return _place(userId, p, { rowId, day, keepCash: !!keepCash && side === 'sell' });
}

/**
 * Keep an order in the app and send it in market hours (2026-12-24). Body: { symbol, side, limitPrice,
 * keepCash, when: 'open' | 'HH:MM' (ET) }. The plan must be valid now; it is checked again on live prices
 * when it is sent, and the share count is recomputed then so it still lands on the target.
 */
async function schedule(userId, { symbol, side, limitPrice, keepCash = false, when = 'open' } = {}, now = new Date()) {
    symbol = String(symbol || '').toUpperCase();
    const fail = (msg, status = 400) => { const e = new Error(msg); e.status = status; throw e; };
    if (!(Number(limitPrice) > 0)) fail('Enter a limit price.');
    const t = resolveRunAt(when, now);
    if (t.error) fail(t.error);
    const p = await preview(userId, { symbol, side, limitPrice: Number(limitPrice) }, now);
    if (!p.ok) fail(p.reason || 'Order not possible right now.');
    const uid = String(userId);
    await query(`DELETE FROM core_manual_orders WHERE user_id = $1 AND symbol = $2 AND et_date = $3 AND order_id IS NULL AND status IN ('canceled','skipped','expired','failed')`, [uid, symbol, t.day]);
    let rowId;
    try {
        rowId = (await query(`INSERT INTO core_manual_orders (user_id, symbol, et_date, side, qty, limit_price, keep_cash, status, notified_status, run_at, detail)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, 'scheduled', 'scheduled', $8, $9) RETURNING id`,
            [uid, symbol, t.day, side, p.qty, p.limitPrice, !!keepCash && side === 'sell', t.runAt.toISOString(),
                JSON.stringify({ schedule: { when, runAtEt: t.runAtEt, day: t.day }, preview: { qty: p.qty, quote: p.quote, targetPct: p.targetPct, valueNow: p.valueNow } })])).rows[0].id;
    } catch (err) {
        if (err.code === '23505') fail(`There is already a Core order for ${symbol} on ${t.day}.`, 409);
        throw err;
    }
    logger.info('[CoreManual] Order scheduled', { userId, symbol, side, qty: p.qty, limit: p.limitPrice, day: t.day, runAt: t.runAt.toISOString() });
    const dayTxt = new Date(`${t.day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
    return { ok: true, scheduled: true, id: rowId, symbol, side, qty: p.qty, limitPrice: p.limitPrice, day: t.day, runAt: t.runAt.toISOString(),
        message: `Scheduled: ${side} about ${p.qty} ${symbol} at limit $${p.limitPrice.toFixed(2)}, sent ${dayTxt} at ${t.runAtEt} ET. The share count is rechecked then; you can cancel it until it is sent.` };
}

/** Send a claimed order (row status 'submitting') to the broker and record it. Shared by execute and the scheduler. */
async function _place(userId, p, { rowId, day, keepCash, scheduled = false }) {
    const uid = String(userId), symbol = p.symbol, side = p.side;
    const fail = (msg, status = 400) => { const e = new Error(msg); e.status = status; throw e; };
    const broker = require('./brokerService');
    const meta = { executedBy: 'CORE', limitPrice: p.limitPrice, idempotencyKey: `core-manual:${uid}:${symbol}:${day}:${side}`,
        reason: side === 'sell' ? `Core sell-down to target (user ${scheduled ? 'scheduled' : 'confirmed'})` : `Core buy-up to target (user ${scheduled ? 'scheduled' : 'confirmed'})`,
        safetyOptions: { enforceNotionalLimit: false } };
    let res;
    const startedAt = new Date(Date.now() - 5000).toISOString();
    try {
        res = side === 'sell' ? await broker.sellMarket(userId, symbol, p.qty, meta) : await broker.buyMarket(userId, symbol, p.qty, meta);
    } catch (err) {
        // The order may have reached the broker (even filled) and only the app's own bookkeeping failed afterwards.
        // Ask the broker before telling the user it failed.
        let o = null;
        try {
            const { base, headers } = await _ownBroker(userId);
            const list = (await axios.get(`${base}/v2/orders`, { headers, timeout: 15000,
                params: { status: 'all', symbols: symbol, after: startedAt, limit: 10, direction: 'desc' } })).data || [];
            o = list.find(x => x.side === side) || null;
        } catch (_) { /* fall through: unknown */ }
        if (!o) {
            await query(`UPDATE core_manual_orders SET status = 'failed', notified_status = 'failed', detail = detail || $2 WHERE id = $1`,
                [rowId, JSON.stringify({ error: err.message })]);
            logger.warn('[CoreManual] Order failed', { userId, symbol, side, error: err.message });
            fail(`The order was not placed: ${err.message}`, 502);
        }
        logger.warn('[CoreManual] Order reached the broker but app bookkeeping failed — reconciler will record it', { userId, symbol, side, orderId: o.id, error: err.message });
        res = { orderId: o.id, status: o.status, filledQty: parseFloat(o.filled_qty) || 0, filledAvgPrice: parseFloat(o.filled_avg_price) || null, bookkeepingError: err.message };
    }
    const status = res.status || 'submitted';
    // From here on the order EXISTS at the broker: bookkeeping problems are logged, never reported as a failed order.
    let heldCashUsd = p.heldCashUsd;
    try {
        await query(`UPDATE core_manual_orders SET status = $2, order_id = $3, filled_qty = $4, filled_price = $5, notified_status = $2, qty = $6 WHERE id = $1`,
            [rowId, status, res.orderId || null, res.filledQty || 0, res.filledAvgPrice || null, p.qty]);
        if (side === 'sell' && keepCash) {
            // Only real fill proceeds are set aside; a resting order is topped up by syncKeepCash as it fills.
            const proceeds = (res.filledQty || 0) * (res.filledAvgPrice || 0);
            await _addHeldCash(uid, proceeds);
            await query(`UPDATE core_manual_orders SET credited_usd = $2 WHERE id = $1`, [rowId, proceeds]);
        }
        heldCashUsd = await getHeldCash(uid);
    } catch (err) {
        logger.error('[CoreManual] Order placed but bookkeeping failed — syncKeepCash will retry', { userId, symbol, side, orderId: res.orderId, error: err.message });
    }
    logger.info('[CoreManual] Order placed', { userId, symbol, side, qty: p.qty, limit: p.limitPrice, status, filledQty: res.filledQty, keepCash: !!keepCash, scheduled });
    const filledNow = (res.filledQty || 0) > 0;
    const verb = side === 'sell' ? 'Sold' : 'Bought';
    const lead = scheduled ? 'your scheduled order was sent. ' : '';
    const msg = filledNow
        ? `🏛️ *Core* — ${lead}${verb} ${res.filledQty} ${symbol} @ $${Number(res.filledAvgPrice).toFixed(2)} (your limit $${p.limitPrice.toFixed(2)}).`
        : `🏛️ *Core* — ${lead}${side} order for ${p.qty} ${symbol} at limit $${p.limitPrice.toFixed(2)} submitted; not filled yet. It expires at today's close if it doesn't fill.`;
    require('./telegramAlertService').sendMessage(userId, msg + (side === 'sell' && keepCash ? ` Proceeds are set aside as cash as the order fills (Core won't reinvest them).` : '')).catch(() => {});
    return { ok: true, symbol, side, qty: p.qty, limitPrice: p.limitPrice, status, filledQty: res.filledQty || 0, filledAvgPrice: res.filledAvgPrice || null, heldCashUsd,
        ...(res.bookkeepingError ? { note: 'The order reached the broker; the app will finish recording it within a few minutes.' } : {}) };
}

/**
 * Scheduler tick: send scheduled Core orders whose time has come, in market hours only. Each is claimed
 * atomically ('scheduled' → 'submitting'), re-checked on live prices (limit within 10% of the quote, never
 * past the target, cash reserve), and its share count recomputed. If it no longer makes sense it is
 * marked 'skipped' with the reason; if its trading day ended before it could be sent, 'expired'.
 */
async function runScheduledTick(now = new Date()) {
    await ensureTables();
    const { isMarketOpen } = require('../utils/marketCalendar');
    const today = etDate(now);
    const tell = (uid, msg) => require('./telegramAlertService').sendMessage(uid, msg).catch(() => {});
    // Day over (app was down, or market closed all day): never send a stale order on a later day.
    const stale = (await query(
        `UPDATE core_manual_orders SET status = 'expired', notified_status = 'expired'
         WHERE status = 'scheduled' AND (et_date < $1::date OR (et_date = $1::date AND $2::boolean))
         RETURNING user_id, symbol, side, limit_price::float AS lim, et_date::text AS day`,
        [today, _etMinutes(now) >= _closeMin(today)])).rows;
    for (const r of stale) {
        logger.warn('[CoreManual] Scheduled order expired unsent', r);
        tell(r.user_id, `🏛️ *Core* — your scheduled ${r.side} for ${r.symbol} (limit $${r.lim.toFixed(2)}) was not sent: the app could not send it during ${r.day}'s session. Nothing was traded.`);
    }
    if (!isMarketOpen(now)) return { sent: 0, skipped: 0, expired: stale.length };
    const due = (await query(
        `SELECT id, user_id, symbol, side, limit_price::float AS lim, keep_cash, et_date::text AS day
         FROM core_manual_orders WHERE status = 'scheduled' AND et_date = $1::date AND run_at <= $2 ORDER BY run_at, id`,
        [today, now.toISOString()])).rows;
    let sent = 0, skipped = 0;
    for (const r of due) {
        const claim = await query(`UPDATE core_manual_orders SET status = 'submitting' WHERE id = $1 AND status = 'scheduled' RETURNING id`, [r.id]);
        if (!claim.rows.length) continue; // canceled or taken by another tick
        let p;
        try {
            p = await preview(r.user_id, { symbol: r.symbol, side: r.side, limitPrice: r.lim }, now, { excludeId: r.id });
        } catch (err) {
            p = { ok: false, reason: err.message };
        }
        if (!p.ok) {
            skipped++;
            await query(`UPDATE core_manual_orders SET status = 'skipped', notified_status = 'skipped', detail = detail || $2 WHERE id = $1`,
                [r.id, JSON.stringify({ skipped: p.reason || 'not possible' })]);
            logger.info('[CoreManual] Scheduled order skipped', { userId: r.user_id, symbol: r.symbol, side: r.side, reason: p.reason });
            tell(r.user_id, `🏛️ *Core* — your scheduled ${r.side} for ${r.symbol} (limit $${r.lim.toFixed(2)}) was NOT sent: ${p.reason || 'no longer possible'} Nothing was traded.`);
            continue;
        }
        try {
            await _place(r.user_id, p, { rowId: r.id, day: r.day, keepCash: !!r.keep_cash && r.side === 'sell', scheduled: true });
            sent++;
        } catch (err) {
            // _place already marked the row failed (or recorded a broker order) and logged it.
            tell(r.user_id, `🏛️ *Core* — your scheduled ${r.side} for ${r.symbol} could not be sent: ${err.message}`);
        }
    }
    return { sent, skipped, expired: stale.length };
}

const FINAL = new Set(['filled', 'canceled', 'expired', 'rejected', 'failed', 'done_for_day', 'skipped']);

/** Refresh not-yet-final rows of this user from the broker (status, filled qty/price). Returns rows that changed. */
async function _refreshOpen(userId) {
    await ensureTables();
    const rows = (await query(
        `SELECT id, symbol, side, qty::float AS qty, limit_price::float AS "limitPrice", status, order_id, notified_status
         FROM core_manual_orders WHERE user_id = $1 AND order_id IS NOT NULL
           AND status NOT IN ('filled','canceled','expired','rejected','failed') AND created_at > NOW() - INTERVAL '10 days'`,
        [String(userId)])).rows;
    if (!rows.length) return [];
    const { base, headers } = await _ownBroker(userId);
    const changed = [];
    for (const r of rows) {
        const o = (await axios.get(`${base}/v2/orders/${r.order_id}`, { headers, timeout: 15000 })).data;
        const fq = parseFloat(o.filled_qty) || 0, fp = parseFloat(o.filled_avg_price) || null;
        await query(`UPDATE core_manual_orders SET status = $2, filled_qty = $3, filled_price = $4 WHERE id = $1`, [r.id, o.status, fq, fp]);
        if (o.status !== r.status) changed.push({ ...r, status: o.status, filledQty: fq, filledPrice: fp });
    }
    return changed;
}

/** The Core page's order list: open orders (live status) and history, newest first. */
async function listOrders(userId) {
    await ensureTables();
    try { await _refreshOpen(userId); } catch (err) { logger.debug('[CoreManual] Live refresh failed', { userId, error: err.message }); }
    const r = await query(
        `SELECT id, symbol, side, qty::float AS qty, limit_price::float AS "limitPrice", keep_cash AS "keepCash", status,
                filled_qty::float AS "filledQty", filled_price::float AS "filledPrice", created_at AS "createdAt", et_date::text AS "etDate",
                run_at AS "runAt", detail->>'skipped' AS "skipReason"
         FROM core_manual_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`, [String(userId)]);
    return r.rows.map(x => ({ ...x, open: !FINAL.has(x.status) }));
}

/** Cancel one of this user's own open Core orders. */
async function cancelOrder(userId, id) {
    await ensureTables();
    const r = (await query(`SELECT id, symbol, side, status, order_id FROM core_manual_orders WHERE id = $1 AND user_id = $2`, [Number(id), String(userId)])).rows[0];
    if (!r) { const e = new Error('Order not found.'); e.status = 404; throw e; }
    if (r.status === 'scheduled') {
        // Not sent yet: cancel in the app. The WHERE guards the race with the scheduler claiming it.
        const c = await query(`UPDATE core_manual_orders SET status = 'canceled', notified_status = 'canceled' WHERE id = $1 AND status = 'scheduled' RETURNING id`, [r.id]);
        if (c.rows.length) {
            logger.info('[CoreManual] Scheduled order canceled before sending', { userId, symbol: r.symbol, side: r.side });
            return { ok: true, orders: await listOrders(userId) };
        }
        const e = new Error('It is being sent to the broker right now — refresh in a few seconds and cancel it there if it is still open.'); e.status = 409; throw e;
    }
    if (!r.order_id || FINAL.has(r.status)) { const e = new Error(`This order is already ${r.status}.`); e.status = 400; throw e; }
    const { base, headers } = await _ownBroker(userId);
    try {
        await axios.delete(`${base}/v2/orders/${r.order_id}`, { headers, timeout: 15000 });
    } catch (err) {
        // 422 = no longer cancelable (it just filled or expired) — refresh and report the real state.
        await _refreshOpen(userId).catch(() => {});
        const now = (await query(`SELECT status FROM core_manual_orders WHERE id = $1`, [r.id])).rows[0]?.status;
        const e = new Error(`Could not cancel — the order is now ${now || 'unknown'}.`); e.status = 409; throw e;
    }
    await _refreshOpen(userId).catch(() => {});
    logger.info('[CoreManual] Order cancel requested', { userId, symbol: r.symbol, side: r.side, orderId: r.order_id });
    return { ok: true, orders: await listOrders(userId) };
}

/**
 * Scheduler tick (every 5 min, 24/7 is fine — it only reads rows that are still open): tells each user by Telegram
 * when a resting Core order fills, partly fills, expires or is canceled, and tops up "keep as cash".
 */
async function runOrderWatchTick() {
    await ensureTables();
    const users = (await query(
        `SELECT DISTINCT user_id FROM core_manual_orders
         WHERE order_id IS NOT NULL AND created_at > NOW() - INTERVAL '10 days'
           AND (status NOT IN ('filled','canceled','expired','rejected','failed') OR COALESCE(notified_status,'') <> status)`)).rows;
    for (const { user_id: uid } of users) {
        try {
            await _refreshOpen(uid);
            await syncKeepCash(uid).catch(() => {});
            const rows = (await query(
                `SELECT id, symbol, side, qty::float AS qty, limit_price::float AS lim, status, filled_qty::float AS fq, filled_price::float AS fp, notified_status
                 FROM core_manual_orders WHERE user_id = $1 AND order_id IS NOT NULL AND created_at > NOW() - INTERVAL '10 days'
                   AND COALESCE(notified_status,'') <> status`, [uid])).rows;
            for (const r of rows) {
                let msg = null;
                if (r.status === 'filled') msg = `🏛️ *Core* — your ${r.side} order filled: ${r.fq} ${r.symbol} @ $${Number(r.fp).toFixed(2)} (limit $${r.lim.toFixed(2)}).`;
                else if (r.status === 'partially_filled') msg = `🏛️ *Core* — your ${r.side} order for ${r.symbol} is partly filled: ${r.fq} of ${r.qty} @ $${Number(r.fp).toFixed(2)}.`;
                else if (r.status === 'expired') msg = `🏛️ *Core* — your ${r.side} order for ${r.qty} ${r.symbol} at limit $${r.lim.toFixed(2)} expired at the close${r.fq > 0 ? ` (${r.fq} filled @ $${Number(r.fp).toFixed(2)})` : ' unfilled'}.`;
                else if (r.status === 'rejected') msg = `🏛️ *Core* — the broker rejected your ${r.side} order for ${r.symbol}. Nothing was traded.`;
                else if (r.status === 'canceled') msg = `🏛️ *Core* — your ${r.side} order for ${r.symbol} was canceled${r.fq > 0 ? ` (${r.fq} filled @ $${Number(r.fp).toFixed(2)} before that)` : ''}.`;
                await query(`UPDATE core_manual_orders SET notified_status = $2 WHERE id = $1`, [r.id, r.status]); // quiet states (new, accepted…) just advance
                if (msg) require('./telegramAlertService').sendMessage(uid, msg).catch(() => {});
            }
        } catch (err) {
            logger.warn('[CoreManual] Order watch failed', { userId: uid, error: err.message });
        }
    }
}

module.exports = {
    listOrders, cancelOrder, runOrderWatchTick, runScheduledTick,
    preview, execute, schedule, releaseHeldCash, getHeldCash, syncKeepCash, ensureTables,
    // pure, for tests
    suggestedLimit, checkLimit, planSell, planBuy, fifoSale, washSaleRisk, roundPrice, MIN_ORDER_USD,
    nextSessionDay, sessionInfo, resolveRunAt,
};
