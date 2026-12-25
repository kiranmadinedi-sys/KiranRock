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
function checkLimit(limitPrice, quote, side = null, { passiveMax = null } = {}) {
    if (!(limitPrice > 0)) return 'Enter a limit price above $0.';
    if (!(quote > 0)) return 'No live price for this stock right now — try again in a minute.';
    const dev = Math.abs(limitPrice / quote - 1);
    // Multi-day orders (2026-12-24): a limit on the patient side (buy below / sell above the price) only waits —
    // "buy ANT if it dips to $135" is the point of a month-long order. The paying-up side keeps the 10% typo guard.
    const passive = passiveMax != null && ((side === 'buy' && limitPrice < quote) || (side === 'sell' && limitPrice > quote));
    const max = passive ? passiveMax : MAX_LIMIT_DEVIATION;
    if (dev > max) return `Limit $${limitPrice.toFixed(2)} is ${(dev * 100).toFixed(1)}% away from the live price $${quote.toFixed(2)} — keep it within ${Math.round(max * 100)}%${passive ? '' : ' on this side of the price'}.`;
    return null;
}
const PASSIVE_MAX_MULTIDAY = 0.5;

/** The "may not fill" hint: a multi-day order is sent again the next trading day, a one-day order is not. */
function _fillNote(where, multiDay) {
    return multiDay
        ? `Your limit is ${where} the current price — it may not fill on a given day. Whatever doesn't fill expires at that day's close and the app sends it again the next trading day, until the end date.`
        : `Your limit is ${where} the current price — it may not fill today. Unfilled shares expire at the close.`;
}

/**
 * How much to sell so the holding comes down to its target — never below it.
 * value = the core part's market value now; qty = shares held (core part).
 */
function planSell({ equity, targetPct, value, qty, limitPrice }) {
    if (!(targetPct > 0)) return { ok: false, code: 'HOLD_ONLY', reason: 'Target is 0% (hold-only). Set a target above 0% to sell down to it; selling a whole holding is done in Alpaca.' };
    if (!(equity > 0) || !(limitPrice > 0)) return { ok: false, code: 'NO_DATA', reason: 'Account value or price unavailable.' };
    const targetUsd = equity * targetPct / 100;
    const excessUsd = value - targetUsd;
    if (excessUsd < MIN_ORDER_USD) return { ok: false, code: 'AT_TARGET', reason: `Only $${Math.max(0, excessUsd).toFixed(2)} above target — below the $${MIN_ORDER_USD} minimum.`, targetUsd, excessUsd };
    // Size at the higher of the limit and the value per share, so a fill at a better price still can't
    // take the holding below target.
    const perShare = qty > 0 ? Math.max(limitPrice, value / qty) : limitPrice;
    let sellQty = round4(excessUsd / perShare);
    sellQty = Math.min(sellQty, round4(qty));
    if (!(sellQty > 0) || sellQty * limitPrice < MIN_ORDER_USD) return { ok: false, code: 'AT_TARGET', reason: `Order would be under the $${MIN_ORDER_USD} minimum.`, targetUsd, excessUsd };
    return { ok: true, qty: sellQty, estProceeds: +(sellQty * limitPrice).toFixed(2), targetUsd: +targetUsd.toFixed(2), excessUsd: +excessUsd.toFixed(2) };
}

/**
 * How much to buy toward target with the user's limit: capped by the gap, the cash above the reserve
 * (plus any cash set aside from sales), and the platform's per-order cap.
 */
function planBuy({ equity, targetPct, value, cash, reservePct, heldCashUsd = 0, limitPrice, maxOrderUsd = Infinity }) {
    if (!(targetPct > 0)) return { ok: false, code: 'HOLD_ONLY', reason: 'Target is 0% (hold-only) — raise the target to buy.' };
    if (!(equity > 0) || !(limitPrice > 0)) return { ok: false, code: 'NO_DATA', reason: 'Account value or price unavailable.' };
    const targetUsd = equity * targetPct / 100;
    const gapUsd = targetUsd - value;
    if (gapUsd < MIN_ORDER_USD) return { ok: false, code: 'AT_TARGET', reason: `Only $${Math.max(0, gapUsd).toFixed(2)} below target — below the $${MIN_ORDER_USD} minimum.`, targetUsd, gapUsd };
    const reserveUsd = equity * reservePct / 100 + Math.max(0, heldCashUsd);
    const freeUsd = Math.max(0, (cash || 0) - reserveUsd);
    const spend = Math.min(gapUsd, freeUsd, maxOrderUsd);
    const qty = round4(spend / limitPrice);
    if (!(qty > 0) || qty * limitPrice < MIN_ORDER_USD) {
        return { ok: false, code: 'NO_CASH', reason: `Not enough free cash: $${(cash || 0).toFixed(2)} cash, $${reserveUsd.toFixed(2)} kept as reserve${heldCashUsd > 0 ? ' (incl. cash set aside from sales)' : ''}.`, targetUsd, gapUsd, freeUsd };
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
const LAST_SEND_BEFORE_CLOSE_MIN = 20; // leave time to fill, and stay clear of the 15:44 ET EOD sweep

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
            created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    await query(`ALTER TABLE core_manual_orders ADD COLUMN IF NOT EXISTS notified_status TEXT`);
    await query(`ALTER TABLE core_manual_orders ADD COLUMN IF NOT EXISTS run_at TIMESTAMPTZ`); // scheduled orders: when to send
    // Multi-day orders (2026-12-24): the app re-sends a day order each trading day (fractional = day orders only at Alpaca).
    await query(`
        CREATE TABLE IF NOT EXISTS core_standing_orders (
            id          SERIAL PRIMARY KEY,
            user_id     TEXT        NOT NULL,
            symbol      TEXT        NOT NULL,
            side        TEXT        NOT NULL,
            limit_price NUMERIC     NOT NULL,
            keep_cash   BOOLEAN     NOT NULL DEFAULT false,
            when_mode   TEXT        NOT NULL DEFAULT 'open',
            start_day   DATE        NOT NULL,
            end_day     DATE        NOT NULL,
            status      TEXT        NOT NULL DEFAULT 'active',
            end_reason  TEXT,
            skip_streak INT         NOT NULL DEFAULT 0,
            sent_days   INT         NOT NULL DEFAULT 0,
            created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            ended_at    TIMESTAMPTZ
        )`);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS core_standing_one_active ON core_standing_orders (user_id, symbol) WHERE status = 'active'`);
    await query(`ALTER TABLE core_manual_orders ADD COLUMN IF NOT EXISTS parent_id INT`);
    await query(`ALTER TABLE core_manual_orders ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ`); // when 'submitting' began (crash recovery)
    // Whole-share orders held at Alpaca (2026-12-25): tif 'gtc' rows sit outside the one-order-per-stock-per-day rule.
    await query(`ALTER TABLE core_manual_orders ADD COLUMN IF NOT EXISTS tif TEXT NOT NULL DEFAULT 'day'`);
    await query(`ALTER TABLE core_manual_orders ADD COLUMN IF NOT EXISTS client_order_id TEXT`);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS core_manual_one_day_order ON core_manual_orders (user_id, symbol, et_date) WHERE tif = 'day'`);
    await query(`ALTER TABLE core_manual_orders DROP CONSTRAINT IF EXISTS core_manual_orders_user_id_symbol_et_date_key`);
    // mode: 'pending' (decided on the start day) | 'gtc' (whole shares held at Alpaca) | 'daily' (less than one share:
    // a day order each trading day). 'ending' = its held order is being canceled; it still owns the stock until then.
    await query(`ALTER TABLE core_standing_orders ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'daily'`);
    await query(`ALTER TABLE core_standing_orders ADD COLUMN IF NOT EXISTS gtc_seq INT NOT NULL DEFAULT 0`);
    await query(`ALTER TABLE core_standing_orders ADD COLUMN IF NOT EXISTS pending_status TEXT`);
    await query(`ALTER TABLE core_standing_orders ADD COLUMN IF NOT EXISTS cancel_fails INT NOT NULL DEFAULT 0`);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS core_standing_one_open ON core_standing_orders (user_id, symbol) WHERE status IN ('active','ending')`);
    await query(`DROP INDEX IF EXISTS core_standing_one_active`);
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
    if (!allowed) { const e = new Error('Connect your own Alpaca account first — manual Core orders only run on your own account.'); e.status = 400; e.code = 'NO_OWN_KEYS'; throw e; }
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
           AND (created_at > NOW() - INTERVAL '5 days' OR tif = 'gtc')`,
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

/**
 * Cash already promised to resting BUY orders in this account (any strategy). Alpaca's cash does not drop while a
 * limit buy waits, so without this two waiting buys and Core's daily run could all spend the same dollars
 * (cold review 2026-12-24). Throws if the broker can't be read — callers fail closed.
 */
async function openBuyNotional(userId) {
    const { base, headers } = await _ownBroker(userId);
    const list = (await axios.get(`${base}/v2/orders`, { headers, timeout: 15000, params: { status: 'open', limit: 500 } })).data || [];
    return require('../utils/openOrderCash').openBuyNotionalOf(list);
}

/** Live numbers for one Core symbol of this user's own account. */
async function _context(userId, symbol) {
    await _ownBroker(userId); // never the shared fallback account
    const core = require('./coreHoldingsService');
    const broker = require('./brokerService');
    const rows = await core.getCoreRows(userId);
    const row = rows.find(r => r.symbol === symbol);
    if (!row) { const e = new Error(`${symbol} is not in your Core list.`); e.status = 400; e.code = 'NOT_IN_CORE'; throw e; }
    const [acct, positions, settings, heldCashUsd, openBuyUsd] = await Promise.all([
        broker.getAccountInfo(userId), broker.getPositions(userId), core.getSettings(userId), getHeldCash(userId), openBuyNotional(userId)]);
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
    return { row, equity: acct.portfolioValue, cash: acct.cashBalance, openBuyUsd, qty, value, settings, heldCashUsd,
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
async function preview(userId, { symbol, side, limitPrice } = {}, now = new Date(), { excludeId = null, multiDay = false, parentId = null, quick = false } = {}) {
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
    // A multi-day order's daily send (parentId) was checked when it was created; the price moving through the limit
    // only means a better fill (cold review), so each day only needs a live price.
    const limitErr = parentId ? (ctx.quote > 0 ? null : 'No live price for this stock right now.')
        : checkLimit(limit, ctx.quote, side, multiDay ? { passiveMax: PASSIVE_MAX_MULTIDAY } : {});
    if (limitErr) return { ...base, ok: false, code: ctx.quote > 0 ? 'LIMIT_FAR' : 'NO_DATA', reason: limitErr };
    // An active multi-day order owns this stock until it ends (its own daily child passes parentId).
    const standing = await query(`SELECT id, side, status, end_day::text AS "endDay" FROM core_standing_orders WHERE user_id = $1 AND symbol = $2 AND status IN ('active','ending')`, [String(userId), symbol]);
    if (standing.rows.length && standing.rows[0].id !== parentId) {
        return { ...base, ok: false, code: 'STANDING_ACTIVE', reason: standing.rows[0].status === 'ending'
            ? `Your multi-day ${standing.rows[0].side} order for ${symbol} is being canceled at Alpaca — try again in a few minutes.`
            : `You have an active multi-day ${standing.rows[0].side} order for ${symbol} (until ${standing.rows[0].endDay}). Cancel it in Core orders first.` };
    }
    // One order per stock per trading day — the day the order runs in (tonight's order counts for the next session).
    const done = await query(`SELECT side, status FROM core_manual_orders WHERE user_id = $1 AND symbol = $2 AND et_date = $3 AND ($4::int IS NULL OR id <> $4::int) AND tif = 'day'
                                 AND NOT (order_id IS NULL AND status IN ('canceled','skipped','expired','failed'))`,
        [String(userId), symbol, session.day, excludeId]);
    if (done.rows.length) return { ...base, ok: false, code: 'DAY_TAKEN', reason: `There is already a Core ${done.rows[0].side} for ${symbol} on ${session.day} (${done.rows[0].status}). One manual order per stock per day.` };

    if (side === 'sell') {
        const plan = planSell({ equity: ctx.equity, targetPct: ctx.row.targetPct, value: ctx.value, qty: ctx.qty, limitPrice: limit });
        if (!plan.ok) return { ...base, ...plan };
        if (quick) return { ...base, ...plan };
        let tax = null, washSale = false;
        try {
            const events = await _symbolEvents(userId, symbol);
            tax = fifoSale(events, plan.qty, limit, now);
            washSale = washSaleRisk(events, tax, now);
        } catch (err) { tax = { error: 'Tax estimate unavailable right now.' }; logger.debug('[CoreManual] Lots lookup failed', { userId, symbol, error: err.message }); }
        const reinvest = await _reinvestList(userId, ctx.equity).catch(() => []);
        return { ...base, ...plan, tax, washSale, reinvestInto: reinvest.filter(r => r.symbol !== symbol),
            cancelNote: `Any open order on ${symbol} (for example a resting Core buy) is cancelled first, so the shares are free to sell.`,
            fillNote: limit > ctx.quote ? _fillNote('above', multiDay) : null };
    }
    const maxOrderUsd = parseFloat(process.env.MAX_BOT_INVESTMENT_USD || '5000') * 0.98;
    const plan = planBuy({ equity: ctx.equity, targetPct: ctx.row.targetPct, value: ctx.value, cash: Math.max(0, (ctx.cash || 0) - (ctx.openBuyUsd || 0)),
        reservePct: ctx.settings.cashReservePct, heldCashUsd: ctx.heldCashUsd, limitPrice: limit, maxOrderUsd });
    if (!plan.ok) return { ...base, ...plan };
    return { ...base, ...plan,
        fillNote: limit < ctx.quote ? _fillNote('below', multiDay) : null };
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
        rowId = (await query(`INSERT INTO core_manual_orders (user_id, symbol, et_date, side, qty, limit_price, keep_cash, status, detail, claimed_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, 'submitting', $8, NOW()) RETURNING id`,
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
async function _place(userId, p, { rowId, day, keepCash, scheduled = false, standing = null }) {
    const uid = String(userId), symbol = p.symbol, side = p.side;
    const fail = (msg, status = 400) => { const e = new Error(msg); e.status = status; throw e; };
    const broker = require('./brokerService');
    const meta = { executedBy: 'CORE', limitPrice: p.limitPrice, idempotencyKey: `core-manual:${uid}:${symbol}:${day}:${side}`,
        reason: side === 'sell' ? `Core sell-down to target (user ${scheduled ? 'scheduled' : 'confirmed'})` : `Core buy-up to target (user ${scheduled ? 'scheduled' : 'confirmed'})`,
        clientOrderId: `core-manual-${rowId}`, // find it at the broker after a crash; the EOD sweep spares it
        safetyOptions: { enforceNotionalLimit: false } };
    let res;
    try {
        res = side === 'sell' ? await broker.sellMarket(userId, symbol, p.qty, meta) : await broker.buyMarket(userId, symbol, p.qty, meta);
    } catch (err) {
        // The order may have reached the broker (even filled) and only the app's own bookkeeping failed afterwards.
        // Ask the broker before telling the user it failed.
        // Look it up by its own client_order_id only: another recent order on the symbol (e.g. a Core GTC order
        // held at Alpaca) must never be mistaken for this one (cold review 2026-12-25).
        let o = null;
        try {
            const { base, headers } = await _ownBroker(userId);
            o = (await axios.get(`${base}/v2/orders:by_client_order_id`, { headers, timeout: 15000,
                params: { client_order_id: meta.clientOrderId } })).data || null;
            if (o && (o.side !== side || !o.id)) o = null;
        } catch (_) { /* 404 = never reached the broker; other errors: unknown, treated as not placed */ }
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
    const lead = standing ? `multi-day ${side} (until ${standing.endDay}): today's order was sent. ` : scheduled ? 'your scheduled order was sent. ' : '';
    const msg = filledNow
        ? `🏛️ *Core* — ${lead}${verb} ${res.filledQty} ${symbol} @ $${Number(res.filledAvgPrice).toFixed(2)} (your limit $${p.limitPrice.toFixed(2)}).`
        : `🏛️ *Core* — ${lead}${side} order for ${p.qty} ${symbol} at limit $${p.limitPrice.toFixed(2)} submitted; not filled yet. It expires at today's close if it doesn't fill.`;
    // Multi-day orders: a message on the first day and on fills (watch tick), not for every quiet day.
    if (!standing || standing.first || filledNow) require('./telegramAlertService').sendMessage(userId, msg + (side === 'sell' && keepCash ? ` Proceeds are set aside as cash as the order fills (Core won't reinvest them).` : '')).catch(() => {});
    return { ok: true, orderId: res.orderId || null, symbol, side, qty: p.qty, limitPrice: p.limitPrice, status, filledQty: res.filledQty || 0, filledAvgPrice: res.filledAvgPrice || null, heldCashUsd,
        ...(res.bookkeepingError ? { note: 'The order reached the broker; the app will finish recording it within a few minutes.' } : {}) };
}

/**
 * Scheduler tick: send scheduled Core orders whose time has come, in market hours only. Each is claimed
 * atomically ('scheduled' → 'submitting'), re-checked on live prices (limit vs quote, never past the target,
 * cash reserve), and its share count recomputed. If it no longer makes sense it is marked 'skipped' with the
 * reason; if its trading day ended before it could be sent, 'expired'. Rows with a parent_id are one day of a
 * multi-day order: their outcome is reported to the parent (_parentOutcome) instead of a message per day.
 */
async function runScheduledTick(now = new Date()) {
    await ensureTables();
    const { isMarketOpen } = require('../utils/marketCalendar');
    const today = etDate(now);
    // Day over (app was down, or market closed all day): never send a stale order on a later day.
    const stale = (await query(
        `UPDATE core_manual_orders SET status = 'expired', notified_status = 'expired'
         WHERE status = 'scheduled' AND (et_date < $1::date OR (et_date = $1::date AND $2::boolean))
         RETURNING user_id, symbol, side, limit_price::float AS lim, et_date::text AS day, parent_id`,
        [today, _etMinutes(now) >= _closeMin(today)])).rows;
    for (const r of stale) {
        logger.warn('[CoreManual] Scheduled order expired unsent', r);
        if (!r.parent_id) _tell(r.user_id, `🏛️ *Core* — your scheduled ${r.side} for ${r.symbol} (limit $${r.lim.toFixed(2)}) was not sent: the app could not send it during ${r.day}'s session. Nothing was traded.`);
    }
    await _recoverSubmitting(now).catch(err => logger.warn('[CoreManual] Submitting-row recovery failed', { error: err.message }));
    if (!isMarketOpen(now)) return { sent: 0, skipped: 0, expired: stale.length };
    if (_etMinutes(now) > _closeMin(today) - LAST_SEND_BEFORE_CLOSE_MIN) {
        // Too close to the close (e.g. the app was down until 3:58 PM): don't send a day order that can't work.
        const late = (await query(`UPDATE core_manual_orders SET status = 'expired', notified_status = 'expired'
            WHERE status = 'scheduled' AND et_date = $1::date RETURNING user_id, symbol, side, limit_price::float AS lim, parent_id`, [today])).rows;
        for (const r of late) if (!r.parent_id) _tell(r.user_id, `🏛️ *Core* — your scheduled ${r.side} for ${r.symbol} (limit $${r.lim.toFixed(2)}) was not sent: it was too close to the close. Nothing was traded.`);
        return { sent: 0, skipped: 0, expired: stale.length + late.length };
    }
    const due = (await query(
        `SELECT id, user_id, symbol, side, limit_price::float AS lim, keep_cash, et_date::text AS day, parent_id
         FROM core_manual_orders WHERE status = 'scheduled' AND et_date = $1::date AND run_at <= $2 ORDER BY run_at, id`,
        [today, now.toISOString()])).rows;
    let sent = 0, skipped = 0;
    for (const r of due) {
        const out = await _sendRow(r, now);
        if (out === 'sent') sent++; else if (out === 'skipped') skipped++;
    }
    return { sent, skipped, expired: stale.length };
}

const _tell = (uid, msg) => require('./telegramAlertService').sendMessage(uid, msg).catch(() => {});

/**
 * A row stuck in 'submitting' (the app stopped mid-send) — find its order at the broker by its tag
 * (client_order_id core-manual-<id>). Found: record it so it is tracked (and the watch reports it). Not found: failed.
 */
async function _recoverSubmitting(now = new Date()) {
    const stuck = (await query(`SELECT id, user_id, symbol, side, parent_id, client_order_id FROM core_manual_orders
        WHERE status = 'submitting' AND COALESCE(claimed_at, created_at) < $1`, [new Date(now.getTime() - 3 * 60000).toISOString()])).rows;
    for (const r of stuck) {
        try {
            const { base, headers } = await _ownBroker(r.user_id);
            let o = null;
            try {
                o = (await axios.get(`${base}/v2/orders:by_client_order_id`, { headers, timeout: 15000, params: { client_order_id: r.client_order_id || `core-manual-${r.id}` } })).data;
            } catch (err) { if (err.response?.status !== 404) throw err; }
            if (o && o.id) {
                await query(`UPDATE core_manual_orders SET status = $2, order_id = $3, filled_qty = $4, filled_price = $5, notified_status = 'recovered' WHERE id = $1`,
                    [r.id, o.status, o.id, parseFloat(o.filled_qty) || 0, parseFloat(o.filled_avg_price) || null]);
                logger.warn('[CoreManual] Recovered an order sent before a restart', { userId: r.user_id, symbol: r.symbol, orderId: o.id, status: o.status });
            } else {
                await query(`UPDATE core_manual_orders SET status = 'failed', notified_status = 'failed' WHERE id = $1 AND status = 'submitting'`, [r.id]);
                logger.warn('[CoreManual] A send was interrupted and never reached the broker', { userId: r.user_id, symbol: r.symbol });
                if (!r.parent_id) _tell(r.user_id, `🏛️ *Core* — your ${r.side} order for ${r.symbol} did not reach the broker (the app restarted while sending). Nothing was traded.`);
            }
        } catch (err) { logger.warn('[CoreManual] Could not settle a stuck order yet', { id: r.id, error: err.message }); }
    }
}

/** Claim, re-check and send one scheduled row. Returns 'sent' | 'skipped' | 'failed' | 'gone'. */
async function _sendRow(r, now) {
    // Claim only while a multi-day parent is still active, so a Cancel can't lose the race to this tick (cold review #2).
    const claim = await query(`UPDATE core_manual_orders m SET status = 'submitting', claimed_at = NOW()
        WHERE m.id = $1 AND m.status = 'scheduled'
          AND (m.parent_id IS NULL OR EXISTS (SELECT 1 FROM core_standing_orders s WHERE s.id = m.parent_id AND s.status = 'active'))
        RETURNING id`, [r.id]);
    if (!claim.rows.length) {
        if (r.parent_id) await query(`UPDATE core_manual_orders SET status = 'canceled', notified_status = 'canceled' WHERE id = $1 AND status = 'scheduled'`, [r.id]);
        return 'gone'; // canceled, parent ended, or taken by another tick
    }
    let parent = null;
    if (r.parent_id) {
        parent = (await query(`SELECT id, status, end_day::text AS "endDay", sent_days, skip_streak FROM core_standing_orders WHERE id = $1`, [r.parent_id])).rows[0] || null;
        if (!parent || parent.status !== 'active') { // ended or canceled after today's row was made
            await query(`UPDATE core_manual_orders SET status = 'canceled', notified_status = 'canceled' WHERE id = $1`, [r.id]);
            return 'gone';
        }
    }
    let p;
    try {
        p = await preview(r.user_id, { symbol: r.symbol, side: r.side, limitPrice: r.lim }, now,
            { excludeId: r.id, multiDay: !!parent, parentId: parent ? parent.id : null });
    } catch (err) {
        // 400 = not in Core any more / not the user's own account → stop; anything else (network, data) → try later
        // Only a definite answer stops a multi-day order; network / database / data errors skip today only.
        p = { ok: false, code: ['NOT_IN_CORE', 'NO_OWN_KEYS'].includes(err.code) ? 'STOP' : 'NO_DATA', reason: err.message };
    }
    if (!p.ok) {
        await query(`UPDATE core_manual_orders SET status = 'skipped', notified_status = 'skipped', detail = detail || $2 WHERE id = $1`,
            [r.id, JSON.stringify({ skipped: p.reason || 'not possible', code: p.code || null })]);
        logger.info('[CoreManual] Scheduled order skipped', { userId: r.user_id, symbol: r.symbol, side: r.side, code: p.code, reason: p.reason });
        if (parent) await _parentOutcome(parent, r, p);
        else _tell(r.user_id, `🏛️ *Core* — your scheduled ${r.side} for ${r.symbol} (limit $${r.lim.toFixed(2)}) was NOT sent: ${p.reason || 'no longer possible'} Nothing was traded.`);
        return 'skipped';
    }
    try {
        var placed = await _place(r.user_id, p, { rowId: r.id, day: r.day, keepCash: !!r.keep_cash && r.side === 'sell', scheduled: true,
            standing: parent ? { first: !parent.sent_days, endDay: parent.endDay } : null });
        if (parent) {
            const after = (await query(`UPDATE core_standing_orders SET sent_days = sent_days + 1, skip_streak = 0 WHERE id = $1 RETURNING status`, [parent.id])).rows[0];
            if (after && after.status !== 'active' && placed.orderId) {
                // Canceled while this order was being sent: take it back at once.
                try {
                    const { base, headers } = await _ownBroker(r.user_id);
                    await axios.delete(`${base}/v2/orders/${placed.orderId}`, { headers, timeout: 15000 });
                    logger.warn('[CoreManual] Multi-day order canceled mid-send — broker order canceled', { userId: r.user_id, symbol: r.symbol, orderId: placed.orderId });
                } catch (err) { logger.error('[CoreManual] Could not cancel a mid-send order after its multi-day order was canceled', { userId: r.user_id, orderId: placed.orderId, error: err.message }); }
            }
        }
        return 'sent';
    } catch (err) {
        // _place already marked the row failed (or recorded a broker order) and logged it.
        _tell(r.user_id, `🏛️ *Core* — your ${parent ? 'multi-day' : 'scheduled'} ${r.side} for ${r.symbol} could not be sent today: ${err.message}${parent ? ' It will try again next trading day.' : ''}`);
        return 'failed';
    }
}

// ── Multi-day ("standing") orders, 2026-12-24 ────────────────────────────────

const MAX_STANDING_DAYS = 90;
const _addDays = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/** Last calendar day a multi-day order may run: '1w' = +7 days, '1m' = +1 month, 'date' = until (≤ 90 days). */
function standingEndDay(duration, startDay, until = null) {
    if (duration === '1w') return { endDay: _addDays(startDay, 7) };
    if (duration === '1m') {
        const d = new Date(`${startDay}T12:00:00Z`), dom = d.getUTCDate();
        d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 1);
        const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
        d.setUTCDate(Math.min(dom, last));
        return { endDay: d.toISOString().slice(0, 10) };
    }
    if (duration === 'date') {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(until || ''))) return { error: 'Pick an end date.' };
        if (until < startDay) return { error: `The end date must be on or after ${startDay}.` };
        if (until > _addDays(startDay, MAX_STANDING_DAYS)) return { error: `Pick an end date within ${MAX_STANDING_DAYS} days (by ${_addDays(startDay, MAX_STANDING_DAYS)}).` };
        return { endDay: until };
    }
    return { error: 'Pick how long to keep trying: 1 week, 1 month or until a date.' };
}

/** Send minute on a given day for when_mode 'open' | 'HH:MM', kept inside that day's session (early closes too). */
function standingRunMin(whenMode, day) {
    const closeMin = _closeMin(day);
    let min = OPEN_MIN + OPEN_DELAY_MIN;
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(whenMode || ''));
    if (m) min = +m[1] * 60 + +m[2];
    return Math.min(Math.max(min, OPEN_MIN), closeMin - LAST_SEND_BEFORE_CLOSE_MIN);
}

/** Total filled so far by a standing order's days. */
async function _standingFilled(id) {
    const r = (await query(`SELECT COALESCE(SUM(filled_qty), 0)::float AS qty,
                                   CASE WHEN SUM(filled_qty) > 0 THEN SUM(filled_qty * filled_price) / SUM(filled_qty) END::float AS avg
                            FROM core_manual_orders WHERE parent_id = $1`, [id])).rows[0];
    return { qty: round4(r.qty || 0), avg: r.avg || null };
}
const _filledTxt = f => (f.qty > 0 ? `${f.qty} filled in total @ avg $${Number(f.avg).toFixed(2)}` : 'nothing filled');

/**
 * End a multi-day order. A daily-mode one ends at once. One with a whole-share order held at Alpaca first goes to
 * 'ending' (still owns the stock: Core's daily buy and other orders stay off it), its held order is canceled, and it
 * is marked ended only once Alpaca confirms (design v2, cold review R4).
 */
async function _endStanding(id, status, reason) {
    const r = (await query(`UPDATE core_standing_orders SET status = CASE WHEN mode = 'gtc' THEN 'ending' ELSE $2 END, pending_status = $2,
                                   end_reason = $3, ended_at = CASE WHEN mode = 'gtc' THEN NULL ELSE NOW() END
                            WHERE id = $1 AND status = 'active'
                            RETURNING id, user_id, symbol, side, limit_price::float AS lim, mode`, [id, status, reason])).rows[0];
    if (!r) return null;
    logger.info('[CoreManual] Multi-day order ended', { id, userId: r.user_id, symbol: r.symbol, status, reason, mode: r.mode });
    if (r.mode === 'gtc') await _settleEnding(r.id).catch(err => logger.warn('[CoreManual] Held-order cancel failed — retried next tick', { id, error: err.message }));
    return r;
}

// ── Whole shares held at Alpaca (GTC), 2026-12-25 — docs/DESIGN_CORE_GTC_WHOLE_SHARES_2026-12.md ──────────────
const BROKER_FINAL = new Set(['filled', 'canceled', 'expired', 'rejected']);

/** Whole shares still needed to reach the target (buy) or to come down to it (sell). Cash is NOT a cap here (R2). */
function wholeSharesNeeded(side, { equity, targetPct, value, qty }, lim) {
    if (!(targetPct > 0) || !(equity > 0) || !(lim > 0)) return 0;
    const targetUsd = equity * targetPct / 100;
    if (side === 'buy') {
        const gap = targetUsd - value;
        return gap < MIN_ORDER_USD ? 0 : Math.floor(gap / lim + 1e-9);
    }
    const excess = value - targetUsd;
    if (excess < MIN_ORDER_USD) return 0;
    const perShare = qty > 0 ? Math.max(lim, value / qty) : lim;
    return Math.min(Math.floor(excess / perShare + 1e-9), Math.floor(qty + 1e-9));
}

/** Cancel a held order and wait for Alpaca's final state (real filled qty). 404 is never taken as canceled (R5). */
async function _cancelAndConfirm(userId, row) {
    const { base, headers } = await _ownBroker(userId);
    try { await axios.delete(`${base}/v2/orders/${row.order_id}`, { headers, timeout: 15000 }); }
    catch (err) { if (![404, 422].includes(err.response?.status)) throw err; } // 422: already final / being canceled
    for (let i = 0; i < 5; i++) {
        let o = null;
        try { o = (await axios.get(`${base}/v2/orders:by_client_order_id`, { headers, timeout: 15000, params: { client_order_id: row.client_order_id } })).data; }
        catch (err) { if (err.response?.status !== 404) throw err; }
        if (o && BROKER_FINAL.has(o.status)) {
            await query(`UPDATE core_manual_orders SET status = $2, filled_qty = $3, filled_price = $4 WHERE id = $1`,
                [row.id, o.status, parseFloat(o.filled_qty) || 0, parseFloat(o.filled_avg_price) || null]);
            return o;
        }
        await new Promise(r => setTimeout(r, _cancelAndConfirm.waitMs));
    }
    return null;
}
_cancelAndConfirm.waitMs = 1000;

/** Finish an 'ending' multi-day order: cancel its held order(s) at Alpaca, then mark it ended. Retried every tick. */
async function _settleEnding(id) {
    const s = (await query(`SELECT id, user_id, symbol, side, pending_status, cancel_fails FROM core_standing_orders WHERE id = $1 AND status = 'ending'`, [id])).rows[0];
    if (!s) return true;
    const open = (await query(`SELECT id, order_id, client_order_id, status FROM core_manual_orders
                               WHERE parent_id = $1 AND tif = 'gtc' AND status NOT IN ('filled','canceled','expired','rejected','failed')`, [id])).rows;
    let allFinal = true;
    for (const r of open) {
        if (r.status === 'submitting' || !r.order_id) { allFinal = false; continue; } // being placed — settled after that
        await query(`UPDATE core_manual_orders SET detail = COALESCE(detail, '{}'::jsonb) || '{"ourCancel": true}'::jsonb WHERE id = $1`, [r.id]);
        const fin = await _cancelAndConfirm(s.user_id, r).catch(err => { logger.warn('[CoreManual] Held-order cancel failed', { id, error: err.message }); return null; });
        if (!fin) allFinal = false;
    }
    if (!allFinal) {
        const k = (await query(`UPDATE core_standing_orders SET cancel_fails = cancel_fails + 1 WHERE id = $1 RETURNING cancel_fails`, [id])).rows[0];
        if (k && k.cancel_fails === 3) {
            _tell(s.user_id, `⚠️ *Core* — could not cancel your multi-day ${s.side} order for ${s.symbol} held at Alpaca (3 tries). The app keeps trying every 5 minutes; you can also cancel it in Alpaca. Core leaves ${s.symbol} alone until it is gone.`);
        }
        return false;
    }
    await query(`UPDATE core_standing_orders SET status = COALESCE(pending_status, 'canceled'), ended_at = NOW() WHERE id = $1 AND status = 'ending'`, [id]);
    logger.info('[CoreManual] Multi-day order ended — held order confirmed closed at Alpaca', { id, userId: s.user_id, symbol: s.symbol, status: s.pending_status });
    return true;
}

/** Any multi-day order of this user with an order held at Alpaca (or being canceled). Key changes are refused then. */
async function hasOpenGtc(userId) {
    await ensureTables();
    const r = await query(`SELECT 1 FROM core_standing_orders WHERE user_id = $1 AND (status = 'ending' OR (status = 'active' AND mode = 'gtc')) LIMIT 1`, [String(userId)]);
    return r.rows.length > 0;
}

/**
 * Place the whole-share order at Alpaca (first time on the start day, or again after a shrink / failed send).
 * capQty: never more than this (a shrink never grows). Less than one whole share: a pending order switches to daily
 * mode (fraction sent each day); a GTC one is done.
 */
async function _gtcPlace(s, now, capQty = null) {
    const g = await require('./tradingControlService').getGlobalTradingControl();
    if (!g.globalTradingEnabled) return 'wait'; // kill switch: place nothing, try later
    let p;
    try {
        p = await preview(s.user_id, { symbol: s.symbol, side: s.side, limitPrice: s.lim }, now, { multiDay: true, parentId: s.id, quick: true });
    } catch (err) {
        p = { ok: false, code: ['NOT_IN_CORE', 'NO_OWN_KEYS'].includes(err.code) ? 'STOP' : 'NO_DATA', reason: err.message };
    }
    if (!p.ok) {
        if (p.code === 'DAY_TAKEN' || p.code === 'NO_DATA') return 'wait'; // a one-day order on it today (R3) / data — later
        if (s.mode === 'pending' && p.code === 'NO_CASH') {
            await query(`UPDATE core_standing_orders SET mode = 'daily' WHERE id = $1 AND status = 'active'`, [s.id]);
            return 'daily';
        }
        if (s.mode === 'gtc' && p.code === 'NO_CASH') p = { ...p, code: 'STOP', reason: 'not enough free cash to place the rest at Alpaca' };
        await _parentOutcome({ id: s.id, endDay: s.endDay }, s, p);
        return 'ended';
    }
    let W = Math.floor(p.qty + 1e-9);
    if (capQty != null) W = Math.min(W, capQty);
    if (W < 1) {
        if (s.mode === 'pending') {
            await query(`UPDATE core_standing_orders SET mode = 'daily' WHERE id = $1 AND status = 'active'`, [s.id]);
            return 'daily';
        }
        const ended = await _endStanding(s.id, 'done', 'less than one whole share left');
        if (ended) _tell(s.user_id, `🏛️ *Core* — multi-day ${s.side} for ${s.symbol} is complete: less than one whole share left (${_filledTxt(await _standingFilled(s.id))}).`);
        return 'ended';
    }
    const seq = (await query(`UPDATE core_standing_orders SET gtc_seq = gtc_seq + 1, mode = 'gtc' WHERE id = $1 AND status = 'active' RETURNING gtc_seq`, [s.id])).rows[0]?.gtc_seq;
    if (!seq) return 'gone';
    const cid = `core-gtc-${s.id}-${seq}`;
    const row = (await query(`INSERT INTO core_manual_orders (user_id, symbol, et_date, side, qty, limit_price, keep_cash, status, notified_status, parent_id, tif, client_order_id, claimed_at, detail)
                              VALUES ($1, $2, $3::date, $4, $5, $6, $7, 'submitting', 'submitting', $8, 'gtc', $9, NOW(), $10) RETURNING id`,
        [String(s.user_id), s.symbol, etDate(now), s.side, W, s.lim, !!s.keep_cash && s.side === 'sell', s.id, cid,
         JSON.stringify({ standing: s.id, seq, plannedQty: p.qty })])).rows[0];
    const { base, headers } = await _ownBroker(s.user_id);
    let o = null, sendErr = null;
    try {
        o = (await axios.post(`${base}/v2/orders`, { symbol: s.symbol, qty: String(W), side: s.side, type: 'limit',
            limit_price: String(s.lim), time_in_force: 'gtc', client_order_id: cid }, { headers, timeout: 15000 })).data;
    } catch (err) {
        sendErr = err.response?.data?.message || err.message;
        try { o = (await axios.get(`${base}/v2/orders:by_client_order_id`, { headers, timeout: 15000, params: { client_order_id: cid } })).data; }
        catch (_) { o = null; }
    }
    if (!o || !o.id) {
        await query(`UPDATE core_manual_orders SET status = 'failed', notified_status = 'failed', detail = detail || $2 WHERE id = $1`, [row.id, JSON.stringify({ error: sendErr })]);
        logger.warn('[CoreManual] Held order not placed', { userId: s.user_id, symbol: s.symbol, error: sendErr });
        const k = (await query(`UPDATE core_standing_orders SET skip_streak = skip_streak + 1 WHERE id = $1 RETURNING skip_streak`, [s.id])).rows[0];
        if (k && k.skip_streak >= 3) {
            const ended = await _endStanding(s.id, 'stopped', `Alpaca refused the order 3 times: ${sendErr}`);
            if (ended) _tell(s.user_id, `🏛️ *Core* — multi-day ${s.side} for ${s.symbol} stopped: Alpaca refused the order 3 times (${sendErr}). Nothing is held at Alpaca.`);
        } else if (k && k.skip_streak === 1) {
            _tell(s.user_id, `🏛️ *Core* — multi-day ${s.side} for ${s.symbol}: Alpaca did not take the order (${sendErr}). The app tries again in 5 minutes.`);
        }
        return 'failed';
    }
    await query(`UPDATE core_manual_orders SET status = $2, order_id = $3, filled_qty = $4, filled_price = $5, notified_status = $2 WHERE id = $1`,
        [row.id, o.status, o.id, parseFloat(o.filled_qty) || 0, parseFloat(o.filled_avg_price) || null]);
    await query(`UPDATE core_standing_orders SET skip_streak = 0, sent_days = sent_days + 1 WHERE id = $1`, [s.id]);
    logger.info('[CoreManual] Whole-share order placed at Alpaca (GTC)', { userId: s.user_id, id: s.id, symbol: s.symbol, side: s.side, qty: W, limit: s.lim, orderId: o.id });
    const frac = +(p.qty - W).toFixed(4);
    _tell(s.user_id, `🏛️ *Core* — multi-day ${s.side}: ${W} ${s.symbol} shares now held at Alpaca at limit $${s.lim.toFixed(2)} until ${s.endDay} (good till canceled; fills in regular hours only).${capQty == null && frac > 0 ? ` The fraction (≈${frac} share) is left for Core's daily top-up.` : ''}`);
    // Canceled while this was being placed: take it back at once.
    const st = (await query(`SELECT status FROM core_standing_orders WHERE id = $1`, [s.id])).rows[0]?.status;
    if (st === 'ending') await _settleEnding(s.id).catch(() => {});
    return 'placed';
}

/** One multi-day order in 'pending' or 'gtc' mode, each tick. */
async function _gtcStep(s, now) {
    const today = etDate(now);
    const ctl = await require('./tradingControlService').getUserTradingControls(s.user_id).catch(() => null);
    if (ctl?.emergencyStopEnabled) {
        // Emergency stop: nothing of this user's may rest at the broker (R5).
        if (s.mode === 'gtc') {
            const ended = await _endStanding(s.id, 'stopped', 'emergency stop is on');
            if (ended) _tell(s.user_id, `🏛️ *Core* — emergency stop is on: your multi-day ${s.side} for ${s.symbol} held at Alpaca is canceled (${_filledTxt(await _standingFilled(s.id))}).`);
        }
        return 'estop';
    }
    if (s.mode === 'pending') {
        // First placement on the start day at its time; 'open' = as soon as the day starts (Alpaca holds it for the open).
        if (today === s.startDay && s.when_mode !== 'open' && _etMinutes(now) < standingRunMin(s.when_mode, today)) return 'wait';
        return _gtcPlace(s, now);
    }
    const last = (await query(`SELECT id, qty::float AS qty, status, order_id, client_order_id, filled_qty::float AS fq, detail
                               FROM core_manual_orders WHERE parent_id = $1 AND tif = 'gtc' ORDER BY id DESC LIMIT 1`, [s.id])).rows[0] || null;
    if (!last) return _gtcPlace(s, now);
    if (last.status === 'submitting') return 'wait'; // _recoverSubmitting settles it
    if (FINAL.has(last.status)) {
        const d = last.detail || {};
        if (d.replaced) return _gtcPlace(s, now, d.carryQty ?? 0);
        if (last.status === 'failed') return _gtcPlace(s, now);
        const f = await _standingFilled(s.id);
        if (last.status === 'filled') {
            const ended = await _endStanding(s.id, 'done', 'all whole shares filled');
            if (ended) _tell(s.user_id, `🏛️ *Core* — multi-day ${s.side} for ${s.symbol} is complete: all whole shares filled (${_filledTxt(f)}).`);
        } else {
            const ended = await _endStanding(s.id, 'stopped', `Alpaca ${last.status} the order held there`);
            if (ended) _tell(s.user_id, `🏛️ *Core* — multi-day ${s.side} for ${s.symbol} stopped: Alpaca ${last.status} the order held there (for example after a stock split). ${_filledTxt(f)}. Start a new one if you still want it.`);
        }
        return 'ended';
    }
    // Held and open: the shrink-only safety check, from 9:00 AM ET (before the open) to the close of a trading day.
    if (!_isTradingDay(today) || _etMinutes(now) < 9 * 60 || _etMinutes(now) >= _closeMin(today)) return 'held';
    const { base, headers } = await _ownBroker(s.user_id);
    const o = (await axios.get(`${base}/v2/orders/${last.order_id}`, { headers, timeout: 15000 })).data; // live, not the cached row (R8)
    const fq = parseFloat(o.filled_qty) || 0;
    await query(`UPDATE core_manual_orders SET status = $2, filled_qty = $3, filled_price = $4 WHERE id = $1`, [last.id, o.status, fq, parseFloat(o.filled_avg_price) || null]);
    if (BROKER_FINAL.has(o.status)) return 'held'; // next tick ends / reports it
    const remaining = Math.max(0, (parseFloat(o.qty) || last.qty) - fq);
    let ctx;
    try { ctx = await _context(s.user_id, s.symbol); } catch (err) { return 'held'; } // removed from Core: onCoreTargetsChanged ends it
    const need = wholeSharesNeeded(s.side, { equity: ctx.equity, targetPct: ctx.row.targetPct, value: ctx.value, qty: ctx.qty }, s.lim);
    if (need >= remaining) return 'held';
    // Shrink: cancel, confirm the real fills, then the next tick places the smaller rest (never a PATCH — R7).
    await query(`UPDATE core_manual_orders SET detail = COALESCE(detail, '{}'::jsonb) || $2 WHERE id = $1`, [last.id, JSON.stringify({ replaced: true, carryQty: need })]);
    const fin = await _cancelAndConfirm(s.user_id, last).catch(() => null);
    logger.info('[CoreManual] Held order reduced (target moved)', { userId: s.user_id, symbol: s.symbol, from: remaining, to: need, canceled: !!fin });
    if (fin) _tell(s.user_id, `🏛️ *Core* — multi-day ${s.side} for ${s.symbol}: your target or account changed, so the order held at Alpaca goes from ${remaining} to ${need} shares${need ? '' : ' (none needed now — it ends)'}.`);
    return 'shrunk';
}

/** Cancel open core-gtc- orders at Alpaca that no active multi-day order owns (crash leftovers). */
async function _sweepOrphanGtc() {
    const { isCoreGtcOrder } = require('../utils/coreOrderIds');
    const users = (await query(`SELECT DISTINCT user_id FROM core_manual_orders WHERE tif = 'gtc' AND created_at > NOW() - INTERVAL '100 days'`)).rows;
    for (const { user_id: uid } of users) {
        try {
            const { base, headers } = await _ownBroker(uid);
            const list = (await axios.get(`${base}/v2/orders`, { headers, timeout: 15000, params: { status: 'open', limit: 500 } })).data || [];
            for (const o of list.filter(isCoreGtcOrder)) {
                const own = (await query(`SELECT m.id FROM core_manual_orders m JOIN core_standing_orders s ON s.id = m.parent_id
                                           WHERE m.user_id = $1 AND m.client_order_id = $2 AND s.status IN ('active','ending')
                                             AND m.status NOT IN ('filled','canceled','expired','rejected','failed')`, [String(uid), o.client_order_id])).rows[0];
                if (own) continue;
                await axios.delete(`${base}/v2/orders/${o.id}`, { headers, timeout: 15000 }).catch(() => {});
                logger.warn('[CoreManual] Canceled a leftover Core order held at Alpaca', { userId: uid, symbol: o.symbol, orderId: o.id, clientOrderId: o.client_order_id });
                _tell(uid, `🏛️ *Core* — canceled a leftover multi-day order held at Alpaca: ${o.side} ${o.qty} ${o.symbol} at $${Number(o.limit_price).toFixed(2)}.`);
            }
        } catch (err) { logger.debug('[CoreManual] Leftover-order sweep skipped', { userId: uid, error: err.message }); }
    }
}

async function _runGtcOrders(now) {
    const today = etDate(now);
    const rows = (await query(`SELECT id, user_id, symbol, side, limit_price::float AS lim, keep_cash, when_mode, start_day::text AS "startDay",
                                      end_day::text AS "endDay", mode, skip_streak
                               FROM core_standing_orders WHERE status = 'active' AND mode IN ('pending','gtc')
                                 AND start_day <= $1::date AND end_day >= $1::date`, [today])).rows;
    for (const s of rows) {
        try { await _gtcStep(s, now); } catch (err) { logger.warn('[CoreManual] Held-order step failed', { id: s.id, symbol: s.symbol, error: err.message }); }
    }
    await _sweepOrphanGtc().catch(err => logger.warn('[CoreManual] Leftover-order sweep failed', { error: err.message }));
}

/** What one day's skipped check means for its multi-day order (see design rule 3). */
async function _parentOutcome(parent, r, p) {
    if (p.code === 'AT_TARGET' || p.code === 'HOLD_ONLY' || p.code === 'STOP') {
        const done = p.code === 'AT_TARGET';
        const ended = await _endStanding(parent.id, done ? 'done' : 'stopped', done ? 'target reached' : p.reason);
        if (ended) {
            const f = await _standingFilled(parent.id);
            _tell(r.user_id, done
                ? `🏛️ *Core* — multi-day ${r.side} for ${r.symbol} is complete: ${r.symbol} is at its target (${_filledTxt(f)}).`
                : `🏛️ *Core* — multi-day ${r.side} for ${r.symbol} stopped: ${p.reason} (${_filledTxt(f)}).`);
        }
        return;
    }
    // Price far from the limit, not enough free cash, data missing: skip today only.
    const s = (await query(`UPDATE core_standing_orders SET skip_streak = skip_streak + 1 WHERE id = $1 RETURNING skip_streak`, [parent.id])).rows[0];
    if (s && s.skip_streak === 1) {
        _tell(r.user_id, `🏛️ *Core* — multi-day ${r.side} for ${r.symbol} (limit $${r.lim.toFixed(2)}) skipped today: ${p.reason} It tries again each trading day until ${parent.endDay}; no more messages until something changes.`);
    }
}

/**
 * Scheduler tick (before runScheduledTick): end multi-day orders past their end date, and make today's
 * scheduled row for each active one (once per trading day, at its time).
 */
async function runStandingTick(now = new Date()) {
    await ensureTables();
    const today = etDate(now);
    const afterClose = _etMinutes(now) >= _closeMin(today);
    const ending = (await query(`SELECT id, user_id FROM core_standing_orders WHERE status = 'active'
                                 AND (end_day < $1::date OR (end_day = $1::date AND $2::boolean))`, [today, afterClose])).rows;
    for (const e of ending) {
        try { await _refreshOpen(e.user_id); } catch (_) { /* totals may lag a few minutes */ }
        const ended = await _endStanding(e.id, 'expired', 'end date reached');
        if (ended) {
            const f = await _standingFilled(e.id);
            _tell(ended.user_id, `🏛️ *Core* — multi-day ${ended.side} for ${ended.symbol} (limit $${ended.lim.toFixed(2)}) reached its end date: ${_filledTxt(f)}.`);
        }
    }
    // Being ended with an order held at Alpaca: cancel it there, then mark ended (retried each tick).
    for (const e of (await query(`SELECT id FROM core_standing_orders WHERE status = 'ending'`)).rows) {
        await _settleEnding(e.id).catch(err => logger.warn('[CoreManual] Held-order cancel failed', { id: e.id, error: err.message }));
    }
    await _runGtcOrders(now).catch(err => logger.warn('[CoreManual] Held-order tick failed', { error: err.message }));
    if (!_isTradingDay(today) || _etMinutes(now) > _closeMin(today) - LAST_SEND_BEFORE_CLOSE_MIN) return { ended: ending.length, created: 0 };
    const active = (await query(`SELECT id, user_id, symbol, side, limit_price::float AS lim, keep_cash, when_mode FROM core_standing_orders
                                 WHERE status = 'active' AND mode = 'daily' AND start_day <= $1::date AND end_day >= $1::date`, [today])).rows;
    let created = 0;
    for (const s of active) {
        let runAt = _etAt(today, standingRunMin(s.when_mode, today));
        if (runAt < now) runAt = now;
        // A one-day row for this stock today that never reached the broker doesn't block today's part (cold review #6).
        await query(`DELETE FROM core_manual_orders WHERE user_id = $1 AND symbol = $2 AND et_date = $3::date AND order_id IS NULL
                     AND status IN ('canceled','skipped','expired','failed') AND (parent_id IS NULL OR parent_id <> $4)`, [s.user_id, s.symbol, today, s.id]);
        // Inserted only while the parent is still active (a Cancel between the SELECT and here wins).
        const ins = await query(`INSERT INTO core_manual_orders (user_id, symbol, et_date, side, qty, limit_price, keep_cash, status, notified_status, run_at, parent_id, detail)
                                 SELECT $1, $2, $3::date, $4, 0, $5, $6, 'scheduled', 'scheduled', $7, $8, $9
                                 FROM core_standing_orders WHERE id = $8 AND status = 'active'
                                 ON CONFLICT (user_id, symbol, et_date) WHERE tif = 'day' DO NOTHING RETURNING id`,
            [s.user_id, s.symbol, today, s.side, s.lim, s.keep_cash, runAt.toISOString(), s.id, JSON.stringify({ standing: s.id })]);
        if (ins.rows.length) created++;
    }
    return { ended: ending.length, created };
}

/**
 * Start a multi-day order. Body: { symbol, side, limitPrice, keepCash, when: 'now'|'open'|'HH:MM', duration: '1w'|'1m'|'date', until }.
 * The plan must be valid now, except "not enough free cash" for a buy (it waits for cash). If today's one order
 * for the stock is already used, it starts on the next trading day.
 */
async function createStanding(userId, { symbol, side, limitPrice, keepCash = false, when = 'open', duration, until } = {}, now = new Date()) {
    await ensureTables();
    symbol = String(symbol || '').toUpperCase();
    const fail = (msg, status = 400) => { const e = new Error(msg); e.status = status; throw e; };
    if (!['sell', 'buy'].includes(side)) fail('side must be sell or buy');
    if (!(Number(limitPrice) > 0)) fail('Enter a limit price.');
    const { isMarketOpen } = require('../utils/marketCalendar');
    let startDay;
    if (when === 'now') {
        if (!isMarketOpen(now)) fail('The market is closed — pick "At the open" or a time.');
        startDay = etDate(now);
    } else {
        const t = resolveRunAt(when, now);
        if (t.error) fail(t.error);
        startDay = t.day;
    }
    const p = await preview(userId, { symbol, side, limitPrice: Number(limitPrice) }, now, { multiDay: true });
    let note = null;
    if (!p.ok) {
        if (p.code === 'DAY_TAKEN') {
            do { startDay = _addDays(startDay, 1); } while (!_isTradingDay(startDay));
            note = `Today's order for ${symbol} is already used, so this starts on ${startDay}.`;
        } else if (p.code === 'NO_CASH' && side === 'buy') {
            note = `Not enough free cash right now — each day it buys only what is free above your cash reserve.`;
        } else fail(p.reason || 'Order not possible right now.');
    }
    const e = standingEndDay(duration, startDay, until);
    if (e.error) fail(e.error);
    const whenMode = when === 'now' ? 'open' : when;
    let s;
    try {
        s = (await query(`INSERT INTO core_standing_orders (user_id, symbol, side, limit_price, keep_cash, when_mode, start_day, end_day, mode)
                          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending') RETURNING id`,
            [String(userId), symbol, side, p.limitPrice, !!keepCash && side === 'sell', whenMode, startDay, e.endDay])).rows[0];
    } catch (err) {
        if (err.code === '23505') fail(`There is already an active multi-day order for ${symbol}. Cancel it first.`, 409);
        throw err;
    }
    logger.info('[CoreManual] Multi-day order created', { userId, id: s.id, symbol, side, limit: p.limitPrice, startDay, endDay: e.endDay, whenMode });
    const timeTxt = /^\d/.test(whenMode) ? `${_fmtMin(standingRunMin(whenMode, startDay))} ET` : 'the open (9:35 AM ET)';
    // Whole shares → one order held at Alpaca; less than one share → a day order each trading day. Decided again with
    // live numbers on the start day; this is what today's numbers say.
    const wholeNow = p.ok ? Math.floor(p.qty + 1e-9) : 0;
    const howTxt = p.code === 'DAY_TAKEN'
        ? `from ${startDay} until ${e.endDay} (whole shares are held at Alpaca; less than one share is sent each trading day at ${timeTxt})`
        : wholeNow >= 1
        ? `${wholeNow} whole shares held at Alpaca (good till canceled, regular hours) from ${startDay} until ${e.endDay}${p.qty - wholeNow > 0.00005 ? `; the fraction (≈${+(p.qty - wholeNow).toFixed(4)} share) is left for Core's daily top-up` : ''}`
        : `sent each trading day at ${timeTxt} from ${startDay} until ${e.endDay}`;
    _tell(userId, `🏛️ *Core* — multi-day ${side} started: ${symbol} ${side === 'buy' ? 'up' : 'down'} to target at limit $${p.limitPrice.toFixed(2)}, ${howTxt}. You get a message on fills and when it ends.`);
    let first = null;
    if (when === 'now' && startDay === etDate(now)) {
        // Today's row right away instead of waiting for the next tick.
        await runStandingTick(now);
        const r = (await query(`SELECT id, user_id, symbol, side, limit_price::float AS lim, keep_cash, et_date::text AS day, parent_id
                                FROM core_manual_orders WHERE parent_id = $1 AND et_date = $2::date AND status = 'scheduled'`, [s.id, startDay])).rows[0];
        if (r) first = await _sendRow(r, now);
    }
    return { ok: true, standing: true, id: s.id, symbol, side, limitPrice: p.limitPrice, startDay, endDay: e.endDay, firstDay: first,
        message: `Multi-day ${side} for ${symbol} at limit $${p.limitPrice.toFixed(2)}: ${howTxt}, until ${symbol} reaches its target.${note ? ' ' + note : ''}${first === 'sent' ? ' Today\'s order was sent.' : ''}` };
}

/** Cancel one of this user's multi-day orders, and today's part of it (in the app, or at the broker if resting). */
async function cancelStanding(userId, id) {
    await ensureTables();
    const own = (await query(`SELECT id FROM core_standing_orders WHERE id = $1 AND user_id = $2`, [Number(id), String(userId)])).rows[0];
    if (!own) { const e = new Error('Order not found.'); e.status = 404; throw e; }
    const ended = await _endStanding(own.id, 'canceled', 'canceled by you');
    if (!ended) { const e = new Error('This multi-day order has already ended.'); e.status = 400; throw e; }
    const kids = (await query(`SELECT id, status FROM core_manual_orders WHERE parent_id = $1 AND tif = 'day' AND status NOT IN ('filled','canceled','expired','rejected','failed','skipped','done_for_day')`, [own.id])).rows;
    let note = '';
    for (const k of kids) {
        try { await cancelOrder(userId, k.id); } catch (err) { note = ` Today's order: ${err.message}`; }
    }
    const st = (await query(`SELECT status FROM core_standing_orders WHERE id = $1`, [own.id])).rows[0]?.status;
    if (st === 'ending') note += ' The order held at Alpaca is being canceled — the app keeps trying until Alpaca confirms.';
    return { ok: true, message: `Multi-day order for ${ended.symbol} canceled.${note}`, orders: await listOrders(userId), standing: await listStanding(userId) };
}

/** The Core page's multi-day orders, newest first, with totals. */
async function listStanding(userId) {
    await ensureTables();
    const rows = (await query(`SELECT s.id, s.symbol, s.side, s.limit_price::float AS "limitPrice", s.keep_cash AS "keepCash", s.when_mode AS "whenMode",
                                      s.start_day::text AS "startDay", s.end_day::text AS "endDay", s.status, s.end_reason AS "endReason",
                                      s.sent_days AS "sentDays", s.created_at AS "createdAt", s.mode,
                                      (SELECT qty FROM core_manual_orders c WHERE c.parent_id = s.id AND c.tif = 'gtc' ORDER BY c.id DESC LIMIT 1)::float AS "gtcQty",
                                      (SELECT status FROM core_manual_orders c WHERE c.parent_id = s.id AND c.tif = 'gtc' ORDER BY c.id DESC LIMIT 1) AS "gtcStatus",
                                      COALESCE((SELECT SUM(filled_qty) FROM core_manual_orders c WHERE c.parent_id = s.id), 0)::float AS "filledQty",
                                      (SELECT SUM(filled_qty * filled_price) / NULLIF(SUM(filled_qty), 0) FROM core_manual_orders c WHERE c.parent_id = s.id)::float AS "avgPrice"
                               FROM core_standing_orders s WHERE s.user_id = $1 ORDER BY (s.status IN ('active','ending')) DESC, s.created_at DESC LIMIT 30`, [String(userId)])).rows;
    return rows.map(r => ({ ...r, filledQty: round4(r.filledQty || 0) }));
}

/**
 * Symbols Core's automatic daily buy must leave alone (design rule 7): an active multi-day order on them (a limit buy —
 * Core would otherwise buy near the market and the limit wouldn't matter; or a sell — Core would buy back what the
 * user is selling down, cold review #15), or a one-day manual buy scheduled / resting today.
 */
async function coreSkipSymbols(userId, now = new Date()) {
    await ensureTables();
    const r = await query(`SELECT symbol FROM core_standing_orders WHERE user_id = $1 AND status IN ('active','ending')
                           UNION
                           SELECT symbol FROM core_manual_orders WHERE user_id = $1 AND side = 'buy' AND et_date = $2::date
                             AND status IN ('scheduled','submitting','new','accepted','pending_new','partially_filled','held')`,
        [String(userId), etDate(now)]);
    return new Set(r.rows.map(x => x.symbol));
}

/** The 5-minute tick: make today's parts of multi-day orders, then send whatever is due. */
async function runCoreOrderTicks(now = new Date()) {
    await runStandingTick(now).catch(err => logger.warn('[CoreManual] Multi-day tick failed', { error: err.message }));
    return runScheduledTick(now);
}

/**
 * Core targets were saved (cold review #12): a multi-day order on a stock that left Core or went to 0% stops now,
 * and today's resting part is canceled.
 */
async function onCoreTargetsChanged(userId, holdings) {
    await ensureTables();
    const keep = new Set((holdings || []).filter(h => Number(h.targetPct) > 0).map(h => String(h.symbol).toUpperCase()));
    const active = (await query(`SELECT id, symbol, side FROM core_standing_orders WHERE user_id = $1 AND status = 'active'`, [String(userId)])).rows;
    for (const a of active.filter(x => !keep.has(x.symbol))) {
        const ended = await _endStanding(a.id, 'stopped', `${a.symbol} was removed from Core or set to 0%`);
        if (!ended) continue;
        const kids = (await query(`SELECT id FROM core_manual_orders WHERE parent_id = $1 AND tif = 'day' AND status NOT IN ('filled','canceled','expired','rejected','failed','skipped','done_for_day')`, [a.id])).rows;
        for (const k of kids) await cancelOrder(userId, k.id).catch(() => {});
        _tell(userId, `🏛️ *Core* — multi-day ${a.side} for ${a.symbol} stopped: ${a.symbol} was removed from Core or set to 0%.`);
    }
}

const FINAL = new Set(['filled', 'canceled', 'expired', 'rejected', 'failed', 'done_for_day', 'skipped']);

/** Refresh not-yet-final rows of this user from the broker (status, filled qty/price). Returns rows that changed. */
async function _refreshOpen(userId) {
    await ensureTables();
    const rows = (await query(
        `SELECT id, symbol, side, qty::float AS qty, limit_price::float AS "limitPrice", status, order_id, notified_status
         FROM core_manual_orders WHERE user_id = $1 AND order_id IS NOT NULL
           AND status NOT IN ('filled','canceled','expired','rejected','failed') AND (created_at > NOW() - INTERVAL '10 days' OR tif = 'gtc')`,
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
                run_at AS "runAt", detail->>'skipped' AS "skipReason", parent_id AS "parentId", tif
         FROM core_manual_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`, [String(userId)]);
    return r.rows.map(x => ({ ...x, open: !FINAL.has(x.status) }));
}

/** Cancel one of this user's own open Core orders. */
async function cancelOrder(userId, id) {
    await ensureTables();
    const r = (await query(`SELECT id, symbol, side, status, order_id, tif, parent_id FROM core_manual_orders WHERE id = $1 AND user_id = $2`, [Number(id), String(userId)])).rows[0];
    if (!r) { const e = new Error('Order not found.'); e.status = 404; throw e; }
    if (r.tif === 'gtc' && r.parent_id && !FINAL.has(r.status)) return cancelStanding(userId, r.parent_id); // the held order IS the multi-day order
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

/** After a multi-day order's day fills: if the stock is now at its target, the multi-day order is complete. */
async function _checkStandingDone(uid, r) {
    const p = await preview(uid, { symbol: r.symbol, side: r.side, limitPrice: r.lim }, new Date(), { excludeId: r.id, parentId: r.parent_id, quick: true });
    if (p.ok || p.code !== 'AT_TARGET') return;
    const ended = await _endStanding(r.parent_id, 'done', 'target reached');
    if (ended) _tell(uid, `🏛️ *Core* — multi-day ${r.side} for ${r.symbol} is complete: ${r.symbol} is at its target (${_filledTxt(await _standingFilled(r.parent_id))}).`);
}

/**
 * Scheduler tick (every 5 min, 24/7 is fine — it only reads rows that are still open): tells each user by Telegram
 * when a resting Core order fills, partly fills, expires or is canceled, and tops up "keep as cash".
 */
async function runOrderWatchTick() {
    await ensureTables();
    const users = (await query(
        `SELECT DISTINCT user_id FROM core_manual_orders
         WHERE order_id IS NOT NULL AND (created_at > NOW() - INTERVAL '10 days' OR tif = 'gtc')
           AND (status NOT IN ('filled','canceled','expired','rejected','failed') OR COALESCE(notified_status,'') <> status)`)).rows;
    for (const { user_id: uid } of users) {
        try {
            await _refreshOpen(uid);
            await syncKeepCash(uid).catch(() => {});
            const rows = (await query(
                `SELECT id, symbol, side, qty::float AS qty, limit_price::float AS lim, status, filled_qty::float AS fq, filled_price::float AS fp, notified_status, parent_id, tif
                 FROM core_manual_orders WHERE user_id = $1 AND order_id IS NOT NULL AND (created_at > NOW() - INTERVAL '10 days' OR tif = 'gtc')
                   AND COALESCE(notified_status,'') <> status`, [uid])).rows;
            for (const r of rows) {
                let msg = null;
                if (r.status === 'filled') msg = `🏛️ *Core* — your ${r.side} order filled: ${r.fq} ${r.symbol} @ $${Number(r.fp).toFixed(2)} (limit $${r.lim.toFixed(2)}).`;
                else if (r.status === 'partially_filled') msg = `🏛️ *Core* — your ${r.side} order for ${r.symbol} is partly filled: ${r.fq} of ${r.qty} @ $${Number(r.fp).toFixed(2)}.`;
                else if (r.status === 'expired') msg = `🏛️ *Core* — your ${r.side} order for ${r.qty} ${r.symbol} at limit $${r.lim.toFixed(2)} expired at the close${r.fq > 0 ? ` (${r.fq} filled @ $${Number(r.fp).toFixed(2)})` : ' unfilled'}.`;
                else if (r.status === 'rejected') msg = `🏛️ *Core* — the broker rejected your ${r.side} order for ${r.symbol}. Nothing was traded.`;
                else if (r.status === 'canceled') msg = `🏛️ *Core* — your ${r.side} order for ${r.symbol} was canceled${r.fq > 0 ? ` (${r.fq} filled @ $${Number(r.fp).toFixed(2)} before that)` : ''}.`;
                if (r.tif === 'gtc') {
                    // A whole-share order held at Alpaca: fills are announced here; how it ended (canceled, expired…)
                    // is announced once by the multi-day tick.
                    if (['canceled', 'expired', 'rejected'].includes(r.status)) msg = null;
                    else if (msg) msg = msg.replace('🏛️ *Core* — your ', '🏛️ *Core* — multi-day (held at Alpaca): your ');
                } else if (r.parent_id) {
                    // One day of a multi-day order: quiet when nothing happened (unfilled expiry, or canceled), and
                    // a fill that brings the stock to its target ends the multi-day order right away (cold review #11).
                    if ((r.status === 'expired' && !(r.fq > 0)) || r.status === 'canceled') msg = null;
                    else if (msg) msg = msg.replace('🏛️ *Core* — your ', '🏛️ *Core* — multi-day: your ');
                }
                await query(`UPDATE core_manual_orders SET notified_status = $2 WHERE id = $1`, [r.id, r.status]); // quiet states (new, accepted…) just advance
                if (msg) require('./telegramAlertService').sendMessage(uid, msg).catch(() => {});
                if (r.parent_id && r.tif !== 'gtc' && r.status === 'filled') await _checkStandingDone(uid, r).catch(err => logger.warn('[CoreManual] Done-check failed', { error: err.message }));
            }
        } catch (err) {
            logger.warn('[CoreManual] Order watch failed', { userId: uid, error: err.message });
        }
    }
}

module.exports = {
    listOrders, cancelOrder, runOrderWatchTick, runScheduledTick, runCoreOrderTicks,
    preview, execute, schedule, createStanding, cancelStanding, listStanding, runStandingTick,
    coreSkipSymbols, openBuyNotional, onCoreTargetsChanged, releaseHeldCash, getHeldCash, syncKeepCash, ensureTables, hasOpenGtc,
    _cancelAndConfirm, wholeSharesNeeded, _gtcStep,
    // pure, for tests
    suggestedLimit, checkLimit, planSell, planBuy, fifoSale, washSaleRisk, roundPrice, MIN_ORDER_USD,
    nextSessionDay, sessionInfo, resolveRunAt, standingEndDay, standingRunMin, PASSIVE_MAX_MULTIDAY,
};
