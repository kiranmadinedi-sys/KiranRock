/**
 * Dec 19 decision report (2026-12-20). READ ONLY: no orders, no settings.
 *
 * Built to the framework the owner approved on 2026-11-29: every strategy must prove it
 * deserves its capital, measured from the broker's own records.
 *
 * For each account:
 *   - Time-weighted return (TWR). Deposits, withdrawals and transfers-in (ACATS/ACATC) are
 *     taken out, so a deposit never counts as profit.
 *   - Max drawdown, compared with SPY over the same days.
 *   - SPY + cash blend: on each day, SPY return × the account's invested share the day
 *     before. This asks whether the bot beat simply holding the same amount of SPY,
 *     so sitting in cash doesn't count as skill.
 *   - Sharpe ratio: daily, annualised, risk-free rate 0. Noisy over a few months.
 *   - Average invested %.
 *   - Realized P&L per strategy, with profit factor and win rate, from the scoreboard's
 *     replay of broker fills.
 *
 * Invested share. Cash is rebuilt from the activities (fills, dividends, fees, interest,
 * deposits) and checked against the broker's cash today. If the gap is large, the
 * exposure-based figures are marked unreliable rather than shown as fact.
 *
 * Dates. Alpaca stamps the daily close at 8 PM ET, so each date is taken in New York time.
 * Returns are measured only on days SPY traded. Weekend crypto moves roll into Monday.
 */
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { query } = require('../config/database');
const sb = require('./brokerScoreboardService');

const VERSION = 'dec19-report v1.0 (2026-12-20)';
const FLOW_CASH = new Set(['CSD', 'CSW', 'JNLC', 'JNLS', 'ACATC']);
const OCC = /^([A-Z]{1,6})(\d{6})([CP])(\d{8})$/;
const nyDate = ms => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

// ── pure math ─────────────────────────────────────────────────────────────────────────

/**
 * Net outside money per date.
 *
 * Shares transferred in (ACATS) need care. Seen on a live account's transfer (2026-12-15):
 * Alpaca first books each share line on the day it arrives, at that day's market price
 * ("ACAT Share For …"). Two days later it cancels those records and books the shares
 * again in pieces at the OLD purchase prices from the other broker ("ACAT Share for transfer …").
 * The account's equity jumped by the market value on arrival day, so a transfer is valued
 * from its first records: earliest date, positive quantities, market price.
 * The later records are only used if those first ones don't exist.
 *
 * skip: optional Set of activity ids to leave out (a paper account's opening balance).
 */
function flowsByDate(acts, { skip = new Set() } = {}) {
    const m = new Map();
    const add = (d, amt) => { if (amt) m.set(d, (m.get(d) || 0) + amt); };
    const transfers = new Map(); // transfer number → ACATS records
    for (const a of acts) {
        if (skip.has(a.id)) continue;
        if (FLOW_CASH.has(a.activity_type)) add(a.date, +a.net_amount);
        else if (a.activity_type === 'ACATS') {
            const key = (/(\d{6,})@/.exec(a.description || '') || [])[1] || 'unknown';
            if (!transfers.has(key)) transfers.set(key, []);
            transfers.get(key).push(a);
        }
    }
    for (const recs of transfers.values()) {
        const first = recs.filter(a => /^ACAT Share For /.test(a.description || '') && +a.qty > 0);
        const use = first.length ? first : recs.filter(a => a.status !== 'canceled');
        if (!use.length) continue;
        const d = use.map(a => a.date).sort()[0];
        add(d, use.reduce((s, a) => s + (+a.qty || 0) * (+a.price || 0), 0));
    }
    return m;
}

/**
 * A paper account's opening balance: a deposit dated on or before the first trade that
 * (within 1%) equals the equity the history already showed. Alpaca dates it a day or
 * more after the history shows the money, so it isn't new money arriving.
 */
function openingBalanceIds(acts, firstEquity) {
    const firstFill = acts.find(a => a.activity_type === 'FILL');
    const cutoff = firstFill ? nyDate(Date.parse(firstFill.transaction_time)) : '9999';
    return new Set(acts.filter(a => FLOW_CASH.has(a.activity_type) && a.date <= cutoff
        && firstEquity > 0 && Math.abs(+a.net_amount - firstEquity) <= 0.01 * firstEquity).map(a => a.id));
}

/** How each activity changed cash, per date. FILLs have no net_amount, so it is computed. ACATS moves shares, not cash. */
function cashByDate(acts) {
    const m = new Map();
    for (const a of acts) {
        let amt, d;
        if (a.activity_type === 'FILL') {
            const mult = OCC.test(String(a.symbol).replace('/', '')) ? 100 : 1;
            amt = (a.side === 'buy' ? -1 : 1) * (+a.qty) * (+a.price) * mult;
            d = nyDate(Date.parse(a.transaction_time));
        } else if (a.activity_type === 'ACATS') {
            continue;
        } else {
            amt = +a.net_amount || 0;
            d = a.date || nyDate(Date.parse(a.transaction_time));
        }
        if (amt) m.set(d, (m.get(d) || 0) + amt);
    }
    return m;
}

/**
 * Daily series on SPY trading days.
 * hist: [{d, equity}] ascending; spy: [{d, c}] ascending; flows/cash: Map(date→amount); cash0 = cash before the first activity.
 * Returns [{ d, equity, flow, r, rSpy, w }]: r and rSpy are that day's returns; w is the invested share at that day's close.
 */
function dailySeries({ hist, spy, flows, cash, cash0 = 0 }) {
    const out = [];
    let hi = 0, lastEq = null, prevSpy = null;
    const flowDates = [...flows.keys()].sort(), cashDates = [...cash.keys()].sort();
    let fi = 0, ci = 0, cashRun = cash0;
    for (const bar of spy) {
        while (hi < hist.length && hist[hi].d <= bar.d) { if (hist[hi].equity > 0) lastEq = hist[hi].equity; hi++; }
        let flow = 0;
        while (fi < flowDates.length && flowDates[fi] <= bar.d) { flow += flows.get(flowDates[fi]); fi++; }
        while (ci < cashDates.length && cashDates[ci] <= bar.d) { cashRun += cash.get(cashDates[ci]); ci++; }
        if (lastEq == null) { prevSpy = bar.c; continue; }
        const prev = out[out.length - 1];
        const r = prev && prev.equity > 0 ? (lastEq - flow) / prev.equity - 1 : null;
        const rSpy = prevSpy ? bar.c / prevSpy - 1 : null;
        out.push({ d: bar.d, equity: lastEq, flow, r, rSpy, w: lastEq > 0 ? (lastEq - cashRun) / lastEq : null });
        prevSpy = bar.c;
    }
    return out;
}

function maxDrawdown(rets) {
    let v = 1, peak = 1, dd = 0;
    for (const r of rets) { v *= 1 + r; peak = Math.max(peak, v); dd = Math.min(dd, v / peak - 1); }
    return dd;
}

function sharpe(rets) {
    if (rets.length < 20) return null;
    const m = rets.reduce((s, x) => s + x, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((s, x) => s + (x - m) ** 2, 0) / (rets.length - 1));
    return sd > 0 ? (m / sd) * Math.sqrt(252) : null;
}

const compound = rets => rets.reduce((v, r) => v * (1 + r), 1) - 1;

/** Metrics for days in (from, to]. Blend = previous day's invested share × SPY's return. */
function metrics(series, { from = '', to = '9999' } = {}) {
    const acc = [], spy = [], blend = [], ws = [];
    for (let i = 1; i < series.length; i++) {
        const s = series[i];
        if (s.d <= from || s.d > to || s.r == null || s.rSpy == null) continue;
        const wPrev = series[i - 1].w;
        acc.push(s.r); spy.push(s.rSpy);
        if (wPrev != null) { const w = Math.max(0, Math.min(wPrev, 2)); blend.push(w * s.rSpy); ws.push(w); }
    }
    if (!acc.length) return null;
    return {
        days: acc.length,
        twr: compound(acc), spy: compound(spy), blend: blend.length === acc.length ? compound(blend) : null,
        ddAcc: maxDrawdown(acc), ddSpy: maxDrawdown(spy), ddBlend: blend.length === acc.length ? maxDrawdown(blend) : null,
        sharpeAcc: sharpe(acc), sharpeSpy: sharpe(spy),
        avgInvested: ws.length ? ws.reduce((s, x) => s + x, 0) / ws.length : null,
    };
}

/**
 * "Is it learning?" (owner request 2026-12-20). If the bot were learning, later blocks of
 * swing trades should do better than earlier ones.
 *
 * - Fixed blocks of `size` closes, oldest first, each with profit factor, win rate and net $.
 * - Trend: least-squares slope of block profit factor against block number. It's shown only
 *   with at least 3 full blocks, and even then it's a hint, not proof: block profit factor is noisy.
 * - Monthly: the same figures per calendar month (UTC date of the close).
 */
function learningCheck(events, { strategy = 'swing', size = 60 } = {}) {
    const ev = events.filter(e => e.strategy === strategy).sort((a, b) => (a.time < b.time ? -1 : 1));
    const summarize = list => {
        const g = list.filter(e => e.pnl > 0).reduce((s, e) => s + e.pnl, 0);
        const l = -list.filter(e => e.pnl <= 0).reduce((s, e) => s + e.pnl, 0);
        return { closes: list.length, net: g - l, winRate: list.length ? list.filter(e => e.pnl > 0).length / list.length : null, profitFactor: l > 0 ? g / l : null };
    };
    const blocks = [];
    for (let i = 0; i + size <= ev.length; i += size) {
        const b = ev.slice(i, i + size);
        blocks.push({ from: b[0].time.slice(0, 10), to: b[b.length - 1].time.slice(0, 10), ...summarize(b) });
    }
    const rest = ev.length % size;
    const partial = rest ? { from: ev[ev.length - rest].time.slice(0, 10), to: ev[ev.length - 1].time.slice(0, 10), ...summarize(ev.slice(-rest)) } : null;
    let trend = null;
    const pts = blocks.map((b, i) => [i, b.profitFactor]).filter(p => p[1] != null);
    if (pts.length >= 3) {
        const mx = pts.reduce((s, p) => s + p[0], 0) / pts.length, my = pts.reduce((s, p) => s + p[1], 0) / pts.length;
        const num = pts.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0), den = pts.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
        trend = den > 0 ? num / den : null;
    }
    const byMonth = new Map();
    for (const e of ev) { const m = e.time.slice(0, 7); if (!byMonth.has(m)) byMonth.set(m, []); byMonth.get(m).push(e); }
    const monthly = [...byMonth.entries()].map(([month, list]) => ({ month, ...summarize(list) }));
    return { strategy, size, blocks, partial, trend, monthly };
}

/** The approved Nov 29 decision table. */
function verdict(m, { closedTrades, minDays = 60, minTrades = 30 }) {
    if (!m || m.days < minDays || closedTrades < minTrades) return 'TOO FEW DAYS OR TRADES: keep measuring, declare nothing';
    const beatSpy = m.twr > m.spy, beatBlend = m.blend != null && m.twr > m.blend;
    if (beatSpy && beatBlend) return 'BEATS SPY AND SPY+CASH: evidence to continue (encouraging, not proof)';
    if (beatSpy) return 'BEATS SPY ONLY: lower exposure (cash) may explain it';
    if (beatBlend) return 'LOSES TO SPY, BEATS SPY+CASH: the invested part did well; cash held it back';
    return 'LOSES TO BOTH: reduce allocation or reconsider';
}

/** Realized results per strategy from the scoreboard's replay events. */
function strategyStats(events) {
    const out = {};
    for (const e of events) {
        const s = out[e.strategy] || (out[e.strategy] = { closes: 0, wins: 0, gains: 0, losses: 0, net: 0 });
        s.closes++; s.net += e.pnl;
        if (e.pnl > 0) { s.wins++; s.gains += e.pnl; } else s.losses += -e.pnl;
    }
    for (const s of Object.values(out)) { s.winRate = s.closes ? s.wins / s.closes : null; s.profitFactor = s.losses > 0 ? s.gains / s.losses : null; }
    return out;
}

// ── broker reads ──────────────────────────────────────────────────────────────────────

async function _client(userId) {
    const c = await require('./userDatabaseService').getUserAlpacaCredentials(userId);
    const base = c.isPaper ? 'https://paper-api.alpaca.markets/v2' : 'https://api.alpaca.markets/v2';
    return { base, isPaper: c.isPaper === true, headers: { 'APCA-API-KEY-ID': c.keyId, 'APCA-API-SECRET-KEY': c.secretKey } };
}

async function _get(cl, p, params) {
    for (let attempt = 1; ; attempt++) {
        try { return (await axios.get(cl.base + p, { headers: cl.headers, params, timeout: 30000 })).data; }
        catch (e) { if (attempt >= 3) throw e; await new Promise(r => setTimeout(r, 3000 * attempt)); }
    }
}

async function _activities(cl) {
    const all = [];
    let token;
    for (let i = 0; i < 600; i++) {
        const r = await _get(cl, '/account/activities', { after: '2025-01-01T00:00:00Z', direction: 'asc', page_size: 100, page_token: token });
        if (!r.length) break;
        all.push(...r);
        token = r[r.length - 1].id;
        if (r.length < 100) break;
    }
    return all;
}

async function _spy(cl, from) {
    const bars = [];
    let token;
    for (const feed of ['sip', 'iex']) {
        try {
            bars.length = 0; token = undefined;
            do {
                const r = (await axios.get('https://data.alpaca.markets/v2/stocks/SPY/bars', { headers: cl.headers, timeout: 20000,
                    params: { timeframe: '1Day', start: from, adjustment: 'all', feed, limit: 10000, page_token: token } })).data;
                bars.push(...(r.bars || []).map(b => ({ d: nyDate(Date.parse(b.t) + 12 * 3600e3), c: b.c })));
                token = r.next_page_token;
            } while (token);
            if (bars.length) return { bars, feed };
        } catch (_) { /* try next feed */ }
    }
    throw new Error('SPY bars unavailable');
}

async function _ctx(userId) {
    const bear = await query(`SELECT long_contract, short_contract, entry_order_id, stop_order_id, exit_order_id, meta FROM bear_positions WHERE user_id = $1`, [userId]).catch(() => ({ rows: [] }));
    const bearOrders = new Set(), bearSymbols = new Set();
    for (const r of bear.rows) {
        [r.entry_order_id, r.stop_order_id, r.exit_order_id].filter(Boolean).forEach(id => bearOrders.add(id));
        Object.values(r.meta || {}).filter(v => typeof v === 'string' && /^[0-9a-f-]{36}$/.test(v)).forEach(id => bearOrders.add(id));
        [r.long_contract, r.short_contract].filter(Boolean).forEach(s => bearSymbols.add(String(s).replace('/', '')));
    }
    const sl = await query(`SELECT symbol, sleeve FROM core_holdings WHERE user_id = $1 AND sleeve IN ('core','satellite','options')`, [userId]).catch(() => ({ rows: [] }));
    return { bearOrders, bearSymbols, sleeves: new Map(sl.rows.map(r => [String(r.symbol).replace('/', '').toUpperCase(), r.sleeve])) };
}

/** One account. rawDir: where to save the raw broker data for re-runs. */
async function buildAccount({ userId, username }, { rawDir } = {}) {
    const cl = await _client(userId);
    const [account, positions, acts, histRaw] = await Promise.all([
        _get(cl, '/account'), _get(cl, '/positions'), _activities(cl),
        _get(cl, '/account/portfolio/history', { period: 'all', timeframe: '1D' }),
    ]);
    const hist = histRaw.timestamp.map((t, i) => ({ d: nyDate(t * 1000), equity: histRaw.equity[i] }))
        .filter(h => h.equity != null);
    const firstD = hist.find(h => h.equity > 0)?.d;
    if (!firstD) return { username, skipped: 'no equity history' };
    const { bars: spy, feed } = await _spy(cl, firstD);

    // A paper account's starting cash may have no activity behind it; if so, use the first equity before any fill.
    // When the starting money IS recorded as a deposit (both paper accounts, checked 12-20), it's already counted.
    const firstFill = acts.find(a => a.activity_type === 'FILL');
    const hasFunding = acts.some(a => FLOW_CASH.has(a.activity_type) && +a.net_amount > 0);
    const cash0 = cl.isPaper && !hasFunding ? (hist.find(h => h.equity > 0 && (!firstFill || h.d <= nyDate(Date.parse(firstFill.transaction_time))))?.equity ?? 0) : 0;
    // Opening balance: counted as cash from the first day, not as a deposit on the day Alpaca dates it.
    const skip = cl.isPaper ? openingBalanceIds(acts, hist.find(h => h.equity > 0).equity) : new Set();
    const opening = acts.filter(a => skip.has(a.id)).reduce((s, a) => s + +a.net_amount, 0);
    const flows = flowsByDate(acts, { skip });
    const cash = cashByDate(acts.filter(a => !skip.has(a.id)));
    const series = dailySeries({ hist, spy, flows, cash, cash0: skip.size ? opening : cash0 });
    // A day where money arrived and the account still "moved" over 20% means a flow was mis-valued.
    const suspectFlowDays = series.filter(s => s.flow && s.r != null && Math.abs(s.r) > 0.2).map(s => `${s.d} (${(s.r * 100).toFixed(0)}%)`);

    const cashRebuilt = (skip.size ? opening : cash0) + [...cash.values()].reduce((s, v) => s + v, 0);
    const cashGap = cashRebuilt - +account.cash;
    const exposureOk = Math.abs(cashGap) <= Math.max(50, 0.02 * +account.equity);

    // Measure from the last close before the first trade: idle months before the bot
    // traded say nothing about it. Then skip past any paper reset (equity jumps with no deposit).
    const ff = firstFill ? nyDate(Date.parse(firstFill.transaction_time)) : null;
    let start = (ff && series.filter(s => s.d < ff).pop()?.d) || series[0]?.d || '';
    for (let i = 1; i < series.length; i++) if (series[i].d > start && series[i].r != null && Math.abs(series[i].r) > 0.25 && !series[i].flow) start = series[i].d;

    const ctx = await _ctx(userId);
    const fills = acts.filter(a => a.activity_type === 'FILL')
        .map(a => ({ time: a.transaction_time, symbol: a.symbol, side: a.side === 'buy' ? 'buy' : 'sell', rawSide: a.side, qty: +a.qty, price: +a.price,
            strategy: sb.classify({ symbol: a.symbol, orderId: a.order_id }, ctx) }))
        .sort((a, b) => (a.time < b.time ? -1 : 1));
    const today = nyDate(Date.now());
    const { events, unknownBasis } = sb.replay(fills, { today, heldSymbols: new Set(positions.map(p => String(p.symbol).replace('/', ''))) });
    const stats = strategyStats(events.filter(e => e.time.slice(0, 10) > start));
    const unreal = {};
    for (const p of positions) { const s = sb.classify({ symbol: p.symbol }, ctx); unreal[s] = (unreal[s] || 0) + +p.unrealized_pl; }
    const dividends = acts.filter(a => a.activity_type === 'DIV' && a.date > start).reduce((s, a) => s + +a.net_amount, 0);
    const fees = acts.filter(a => ['FEE', 'CFEE'].includes(a.activity_type) && !a.symbol && a.date > start).reduce((s, a) => s + +a.net_amount, 0);
    const interest = acts.filter(a => a.activity_type === 'INT' && a.date > start).reduce((s, a) => s + +a.net_amount, 0);

    const last = series[series.length - 1]?.d;
    const months = [];
    for (let i = 1; i < series.length; i++) {
        const mo = series[i].d.slice(0, 7);
        if (series[i].d > start && !months.includes(mo)) months.push(mo);
    }
    const monthly = months.map(mo => {
        const prevMonthEnd = series.filter(s => s.d < `${mo}-01`).pop()?.d || '';
        return { month: mo, ...metrics(series, { from: prevMonthEnd > start ? prevMonthEnd : start, to: `${mo}-31` }) };
    });
    const d90 = series.filter(s => s.d <= last).slice(-64)[0]?.d;
    const closedSince = Object.values(stats).reduce((s, x) => s + x.closes, 0);
    const full = metrics(series, { from: start });
    const swingCloses = stats.swing?.closes || 0;

    if (rawDir) {
        fs.mkdirSync(rawDir, { recursive: true });
        fs.writeFileSync(path.join(rawDir, `${username}.json`), JSON.stringify({ version: VERSION, username, account: { equity: account.equity, cash: account.cash },
            positions: positions.map(p => ({ symbol: p.symbol, qty: p.qty, market_value: p.market_value, unrealized_pl: p.unrealized_pl })),
            activities: acts, history: histRaw, spy, spyFeed: feed }, null, 1));
    }

    // Deposits-into-SPY dollar check (live accounts with outside money).
    let dollars = null;
    const flowList = [...flows.entries()].sort().map(([date, amount]) => ({ date, amount }));
    if (!cl.isPaper && flowList.length) dollars = require('./depositBenchmarkService').simulate(flowList, spy, +account.equity);

    return {
        username, isPaper: cl.isPaper, equity: +account.equity, start, end: last, spyFeed: feed,
        full, last3m: metrics(series, { from: d90 > start ? d90 : start }), monthly,
        verdict: verdict(full, { closedTrades: swingCloses || closedSince }),
        strategies: stats, unrealized: unreal, dividends, fees, interest, dollars,
        learning: learningCheck(events.filter(e => e.time.slice(0, 10) > start)),
        checks: { cashRebuilt, brokerCash: +account.cash, cashGap, exposureOk, unknownBasis, suspectFlowDays, fills: fills.length, activities: acts.length, closedSince },
    };
}

// ── text ──────────────────────────────────────────────────────────────────────────────

const pct = (v, dp = 1) => (v == null ? 'n/a' : `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(dp)}%`);
const usd = v => (v == null ? 'n/a' : `${v < 0 ? '−' : '+'}$${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`);
const num = (v, dp = 2) => (v == null ? 'n/a' : v.toFixed(dp));

function formatMarkdown(results, { generatedAt }) {
    const L = [`# Dec 19 decision report`, ``, `${VERSION} · generated ${generatedAt} · read-only, from Alpaca's records`, ``,
        `Returns are time-weighted: deposits and transfers are removed. "SPY+cash" means SPY held at the account's own invested % each day, with cash earning 0.`, ``];
    L.push(`## Summary`, ``, `| Account | Period | Days | Return | SPY | SPY+cash | Max drop | SPY max drop | Avg invested | Verdict |`, `|---|---|---|---|---|---|---|---|---|---|`);
    for (const r of results) {
        if (r.skipped || r.error) { L.push(`| ${r.username} | ${r.skipped || 'error: ' + r.error} |||||||||`); continue; }
        const f = r.full || {};
        L.push(`| ${r.username}${r.isPaper ? ' (paper)' : ''} | ${r.start} → ${r.end} | ${f.days ?? 0} | ${pct(f.twr)} | ${pct(f.spy)} | ${r.checks.exposureOk ? pct(f.blend) : 'unreliable'} | ${pct(f.ddAcc)} | ${pct(f.ddSpy)} | ${r.checks.exposureOk ? pct(f.avgInvested, 0) : 'n/a'} | ${r.verdict} |`);
    }
    for (const r of results) {
        if (r.skipped || r.error) continue;
        const f = r.full || {};
        L.push(``, `## ${r.username}${r.isPaper ? ' (paper)' : ' (LIVE)'}`, ``,
            `Equity $${r.equity.toLocaleString('en-US', { maximumFractionDigits: 0 })} · measured ${r.start} → ${r.end} (${f.days} trading days) · SPY data: ${r.spyFeed}`, ``,
            `| | Account | SPY | SPY+cash |`, `|---|---|---|---|`,
            `| Return | ${pct(f.twr)} | ${pct(f.spy)} | ${r.checks.exposureOk ? pct(f.blend) : 'unreliable'} |`,
            `| Max drop | ${pct(f.ddAcc)} | ${pct(f.ddSpy)} | ${r.checks.exposureOk ? pct(f.ddBlend) : 'unreliable'} |`,
            `| Sharpe (noisy) | ${num(f.sharpeAcc)} | ${num(f.sharpeSpy)} | |`,
            `| Last ~3 months | ${pct(r.last3m?.twr)} | ${pct(r.last3m?.spy)} | ${r.checks.exposureOk ? pct(r.last3m?.blend) : 'unreliable'} |`, ``);
        if (r.dollars) L.push(`Same deposits put into SPY on the day they arrived: account ${usd(r.dollars.appPnl)} vs SPY ${usd(r.dollars.spyPnl)} → app ${r.dollars.appVsSpy >= 0 ? 'ahead' : 'behind'} by ${usd(Math.abs(r.dollars.appVsSpy)).slice(1)}.`, ``);
        L.push(`**By month**`, ``, `| Month | Days | Return | SPY | SPY+cash | Invested |`, `|---|---|---|---|---|---|`);
        for (const m of r.monthly) if (m.days) L.push(`| ${m.month} | ${m.days} | ${pct(m.twr)} | ${pct(m.spy)} | ${r.checks.exposureOk ? pct(m.blend) : '–'} | ${r.checks.exposureOk ? pct(m.avgInvested, 0) : '–'} |`);
        L.push(``, `**Strategies (closed trades in the period; open = unrealized today)**`, ``, `| Strategy | Closes | Win rate | Profit factor | Realized | Open |`, `|---|---|---|---|---|---|`);
        const names = new Set([...Object.keys(r.strategies), ...Object.keys(r.unrealized)]);
        for (const s of names) {
            const x = r.strategies[s] || { closes: 0 };
            L.push(`| ${s} | ${x.closes} | ${x.winRate == null ? '–' : pct(x.winRate, 0).replace('+', '')} | ${num(x.profitFactor)} | ${usd(x.net ?? 0)} | ${usd(r.unrealized[s] ?? 0)} |`);
        }
        const lc = r.learning;
        if (lc && (lc.blocks.length || lc.monthly.length)) {
            L.push(``, `**Is it learning? (swing, closed trades only)**`, ``,
                `If the bot were learning, later rows should do better than earlier ones.`, ``,
                `| Block of ${lc.size} closes | Dates | Win rate | Profit factor | Net |`, `|---|---|---|---|---|`);
            lc.blocks.forEach((b, i) => L.push(`| ${i + 1} | ${b.from} → ${b.to} | ${pct(b.winRate, 0).replace('+', '')} | ${num(b.profitFactor)} | ${usd(b.net)} |`));
            if (lc.partial) L.push(`| latest ${lc.partial.closes} (partial) | ${lc.partial.from} → ${lc.partial.to} | ${pct(lc.partial.winRate, 0).replace('+', '')} | ${num(lc.partial.profitFactor)} | ${usd(lc.partial.net)} |`);
            L.push(``, lc.trend == null
                ? `Trend: not enough full blocks yet (needs 3).`
                : `Trend in profit factor per block: ${lc.trend >= 0 ? '+' : '−'}${Math.abs(lc.trend).toFixed(2)} per block (${lc.trend > 0.05 ? 'improving' : lc.trend < -0.05 ? 'getting worse' : 'flat'}). A hint, not proof: block results are noisy.`);
            L.push(``, `| Month | Closes | Win rate | Profit factor | Net |`, `|---|---|---|---|---|`);
            for (const m of lc.monthly) L.push(`| ${m.month} | ${m.closes} | ${pct(m.winRate, 0).replace('+', '')} | ${num(m.profitFactor)} | ${usd(m.net)} |`);
        }
        L.push(``, `Dividends ${usd(r.dividends)} · fees ${usd(r.fees)} · interest ${usd(r.interest)}`, ``,
            `Checks: cash rebuilt from activities $${r.checks.cashRebuilt.toFixed(0)} vs broker $${r.checks.brokerCash.toFixed(0)} (gap ${usd(r.checks.cashGap)}${r.checks.exposureOk ? ', OK' : ': exposure figures NOT reliable'}) · ${r.checks.fills} fills · ${r.checks.unknownBasis} sales with no recorded buy` +
            (r.checks.suspectFlowDays.length ? ` · ⚠ deposit days that still moved >20%: ${r.checks.suspectFlowDays.join(', ')}` : ' · deposit days check OK'));
    }
    L.push(``, `## Notes`, ``,
        `- A stock held in Core and also traded by swing counts as Core (scoreboard rule).`,
        `- Profit factor counts each closing fill separately, so a partial exit is its own entry.`,
        `- Short puts: cash includes the premium and the collateral isn't subtracted, so invested % reads low for options accounts.`,
        `- Deposit timing: a deposit counts as arriving at that day's close. When an account was small and deposits were large, this moves the result. Check accounts with large early deposits: the result can differ by about a point under other timing conventions.`,
        `- SGOV (a Treasury-bill fund) counts as invested, so SPY+cash gives it SPY's return. Treating it as cash makes SPY+cash somewhat higher in a falling market.`,
        `- Raw broker data is saved with this version string, so a re-run on the same inputs gives the same numbers.`);
    return L.join('\n');
}

module.exports = { VERSION, flowsByDate, openingBalanceIds, cashByDate, dailySeries, maxDrawdown, sharpe, metrics, verdict, strategyStats, learningCheck, buildAccount, formatMarkdown };
