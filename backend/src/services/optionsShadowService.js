/**
 * Options income SHADOW LOG (2026-12-01, owner-approved) — no orders, data only.
 *
 * Why: the paper options bot needs 20 clean trades under the 2026-11-14 rules before bull put spreads,
 * but cash limits it to ~3 open puts (2 clean trades in 2 weeks). This log records every put the
 * SAME selection rules would sell each day (up to SHADOW_MAX_PER_DAY underlyings, same ranking, same
 * earnings check), with the real quote, and grades each one the way the bot manages it:
 *   - take profit when the ask ≤ 50% of the entry premium (bought back at the ask),
 *   - otherwise held to expiry: expired worthless, or assigned and marked at the expiry-day close.
 * Two entry prices are kept: mid (what the bot asks first) and bid (the worst it steps down to),
 * so the result is shown optimistic and conservative. Portfolio limits (slots, cash, sector cap,
 * owned/core names) are NOT applied — this measures the rules, not the account's capacity.
 */
const axios = require('axios');
const { query } = require('../config/database');
const { logger } = require('../utils/logger');
const opt = require('./optionsIncomeService');

const DATA = 'https://data.alpaca.markets';
const MAX_PER_DAY = () => parseInt(process.env.OPTIONS_SHADOW_MAX_PER_DAY || '25', 10);
const GRADE_EVERY_MS = 15 * 60 * 1000;

let _ready = false;
async function ensureTable() {
    if (_ready) return;
    await query(`CREATE TABLE IF NOT EXISTS options_shadow (
        id SERIAL PRIMARY KEY,
        d DATE NOT NULL,
        underlying TEXT NOT NULL,
        contract TEXT NOT NULL,
        strike NUMERIC NOT NULL,
        expiry DATE NOT NULL,
        stock_price NUMERIC,
        score NUMERIC,
        sector TEXT,
        bid NUMERIC NOT NULL,
        ask NUMERIC NOT NULL,
        mid NUMERIC NOT NULL,
        delta NUMERIC,
        dte INT,
        status TEXT NOT NULL DEFAULT 'open',      -- open | take_profit | expired | assigned
        max_ask NUMERIC,
        exit_ask NUMERIC,
        exit_at TIMESTAMPTZ,
        stock_at_expiry NUMERIC,
        pnl_mid NUMERIC,                          -- per contract, entry at mid
        pnl_bid NUMERIC,                          -- per contract, entry at bid
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (d, underlying)
    )`);
    _ready = true;
}

/** Data-only keys: the first options paper user. Refuses a live account. */
async function _client() {
    const id = (process.env.OPTIONS_INCOME_USER_IDS || '').split(',')[0].trim();
    if (!id) return null;
    const c = await require('./userDatabaseService').getUserAlpacaCredentials(id);
    if (c.isPaper !== true) throw new Error('options shadow reads data with paper keys only');
    return { headers: { 'APCA-API-KEY-ID': c.keyId, 'APCA-API-SECRET-KEY': c.secretKey } };
}

/** Pure: P&L per contract for a take-profit buyback or an expiry outcome. Exported for tests. */
function gradePnl({ entry, exitAsk = null, strike, stockAtExpiry = null }) {
    if (exitAsk != null) return Math.round((entry - exitAsk) * 100 * 100) / 100;
    if (stockAtExpiry == null) return null;
    return Math.round((entry - Math.max(0, strike - stockAtExpiry)) * 100 * 100) / 100;
}

/** Once a trading day: record what the rules would sell. */
async function recordEntries(now = new Date()) {
    await ensureTable();
    const client = await _client();
    if (!client) return { recorded: 0, reason: 'no options paper user' };
    const today = opt.etToday(now);
    const open = new Set((await query(`SELECT underlying FROM options_shadow WHERE status = 'open'`)).rows.map(r => r.underlying));
    let recorded = 0, tried = 0;
    // Cap on puts RECORDED (most top-ranked names have no liquid put in range: 12-02 only 3 of the first 25 did),
    // with a separate cap on names checked so the API calls stay bounded.
    for (const u of await opt.candidateUnderlyings()) {
        if (recorded >= MAX_PER_DAY() || tried >= MAX_PER_DAY() * 6) break;
        if (open.has(u.symbol)) continue;           // one live shadow put per underlying, like the bot
        tried++;
        let pick;
        try { pick = await opt.pickPut(client, u.symbol, u.price, now); } catch (_) { continue; }
        if (!pick) continue;
        const nextEarn = await opt.nextEarnings(u.symbol, now);
        if (nextEarn === undefined || (nextEarn && nextEarn <= pick.expiry)) continue;
        const r = await query(`INSERT INTO options_shadow (d, underlying, contract, strike, expiry, stock_price, score, sector, bid, ask, mid, delta, dte, max_ask)
                               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$10) ON CONFLICT (d, underlying) DO NOTHING`,
            [today, u.symbol, pick.contract, pick.strike, pick.expiry, u.price, u.score, u.sector, pick.bid, pick.ask, pick.mid, pick.delta, pick.dte]);
        recorded += r.rowCount || 0;
    }
    logger.info('[OptionsShadow] Entries recorded (shadow only, no orders)', { day: today, recorded, underlyingsChecked: tried });
    return { recorded };
}

async function _expiryClose(client, symbol, expiry) {
    const local = (await query(`SELECT close::float c FROM daily_bars WHERE symbol = $1 AND (timestamp AT TIME ZONE 'America/New_York')::date = $2`,
        [symbol, expiry])).rows[0];
    if (local?.c > 0) return local.c;
    const r = await axios.get(`${DATA}/v2/stocks/bars`, { headers: client.headers, timeout: 15000,
        params: { symbols: symbol, timeframe: '1Day', start: expiry, end: expiry, feed: 'iex' } }).catch(() => null);
    return r?.data?.bars?.[symbol]?.[0]?.c ?? null;
}

/** Every ~15 min in market hours: take profits on live quotes; settle expired puts. */
async function grade(now = new Date()) {
    await ensureTable();
    const client = await _client();
    if (!client) return;
    const today = opt.etToday(now);
    const rows = (await query(`SELECT id, underlying, contract, strike::float strike, expiry, mid::float mid, bid::float bid FROM options_shadow WHERE status = 'open'`)).rows;
    const live = rows.filter(r => opt.ymd(r.expiry) >= today);
    for (let i = 0; i < live.length; i += 100) {
        const batch = live.slice(i, i + 100);
        const snaps = (await axios.get(`${DATA}/v1beta1/options/snapshots`, { headers: client.headers, timeout: 15000,
            params: { symbols: batch.map(r => r.contract).join(','), feed: 'indicative' } }).catch(() => ({ data: {} }))).data?.snapshots || {};
        for (const r of batch) {
            const ask = snaps[r.contract]?.latestQuote?.ap;
            if (!(ask > 0)) continue;
            await query(`UPDATE options_shadow SET max_ask = GREATEST(COALESCE(max_ask, 0), $2) WHERE id = $1`, [r.id, ask]);
            // Same trigger as the bot: ask ≤ 50% of the premium it sold at (the bot's fill is near mid).
            if (ask <= r.mid * opt.CFG.takeProfitFrac) {
                await query(`UPDATE options_shadow SET status = 'take_profit', exit_ask = $2, exit_at = NOW(), pnl_mid = $3, pnl_bid = $4 WHERE id = $1`,
                    [r.id, ask, gradePnl({ entry: r.mid, exitAsk: ask }), gradePnl({ entry: r.bid, exitAsk: ask })]);
            }
        }
    }
    for (const r of rows.filter(x => opt.ymd(x.expiry) < today)) {
        const px = await _expiryClose(client, r.underlying, opt.ymd(r.expiry));
        if (!(px > 0)) continue;
        await query(`UPDATE options_shadow SET status = $2, stock_at_expiry = $3, exit_at = NOW(), pnl_mid = $4, pnl_bid = $5 WHERE id = $1`,
            [r.id, px < r.strike ? 'assigned' : 'expired', px,
             gradePnl({ entry: r.mid, strike: r.strike, stockAtExpiry: px }), gradePnl({ entry: r.bid, strike: r.strike, stockAtExpiry: px })]);
    }
}

let _enteredOn = null, _gradedAt = 0;
/** Scheduler tick (every 5 min). Market hours only. Entries once a day 11:00 ET → close−30. */
async function runTick(now = new Date()) {
    const { isMarketOpen, marketCloseMinutesET } = require('../utils/marketCalendar');
    if (!isMarketOpen(now)) return;
    const et = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(now);
    const m = parseInt(et.find(p => p.type === 'hour').value, 10) % 24 * 60 + parseInt(et.find(p => p.type === 'minute').value, 10);
    const today = opt.etToday(now);
    if (m >= 11 * 60 && m < marketCloseMinutesET(now) - 30 && _enteredOn !== today) {
        _enteredOn = today;
        await recordEntries(now).catch(err => logger.warn('[OptionsShadow] Entries failed', { error: err.message }));
    }
    if (now.getTime() - _gradedAt >= GRADE_EVERY_MS) {
        _gradedAt = now.getTime();
        await grade(now).catch(err => logger.warn('[OptionsShadow] Grade failed', { error: err.message }));
    }
}

/** Report: closed results (mid and bid entries), win rate, return on collateral vs T-bills. */
async function summary() {
    await ensureTable();
    const rows = (await query(`SELECT * FROM options_shadow ORDER BY d`)).rows;
    const closed = rows.filter(r => r.status !== 'open');
    const days = r => Math.max(1, Math.round((new Date(r.exit_at) - new Date(`${opt.ymd(r.d)}T16:00:00Z`)) / 86400000));
    const agg = key => {
        const pnl = closed.reduce((s, r) => s + Number(r[key] || 0), 0);
        const capDays = closed.reduce((s, r) => s + Number(r.strike) * 100 * days(r), 0);
        return { pnl: Math.round(pnl), annualReturnOnCollateralPct: capDays ? Math.round(pnl / capDays * 365 * 1000) / 10 : null,
                 winRatePct: closed.length ? Math.round(closed.filter(r => Number(r[key]) > 0).length / closed.length * 100) : null };
    };
    const by = s => closed.filter(r => r.status === s).length;
    return {
        recorded: rows.length, open: rows.length - closed.length, closed: closed.length,
        takeProfit: by('take_profit'), expired: by('expired'), assigned: by('assigned'),
        entryAtMid: agg('pnl_mid'), entryAtBid: agg('pnl_bid'),
        tbillPct: parseFloat(process.env.RISK_FREE_PCT || '4'),
    };
}

module.exports = { ensureTable, gradePnl, recordEntries, grade, runTick, summary };
