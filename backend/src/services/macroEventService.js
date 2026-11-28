/**
 * Macro event preview + surprise tracker — REPORT ONLY (2026-11-28, owner request).
 *
 * For each jobs report (NFP), CPI release and Fed decision on utils/macroEventCalendar.js:
 *   PREVIEW (evening before, ~6 PM ET, and the morning of, ~8 AM ET):
 *     - what the market EXPECTS, from real-money Kalshi prediction markets (payrolls / unemployment /
 *       CPI ladders → expected value and 25–75% range; Fed meeting → hike / hold / cut odds)
 *     - the official recent trend (BLS API; Fed target range from FRED)
 *     - what the news says (Gemini + Google Search, sources listed; omitted if unavailable)
 *     - what would count as a surprise, how it would usually be read, and how the bot will behave
 *     - our own record so far: SPY's reaction after past hot / cold surprises (builds over time)
 *   OUTCOME (after the release):
 *     - official actual (BLS / Kalshi settlement / FRED), where it landed in the market's own
 *       distribution (percentile → HOT / IN LINE / COLD), SPY's first reaction, then the close.
 *
 * Nothing here trades or changes a score. Every result is stored in macro_event_log so that after
 * enough events we can test whether reacting to surprises would have helped — before anything is used.
 * Every external call fails soft: a missing piece is left out of the message, never guessed.
 */
const axios = require('axios');
const { query } = require('../config/database');
const { logger } = require('../utils/logger');
const cal = require('../utils/macroEventCalendar');

const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2';
const BLS = 'https://api.bls.gov/publicAPI/v2/timeseries/data/';
const SERIES = { payrolls: 'CES0000000001', unemployment: 'LNS14000000', cpi: 'CUSR0000SA0' };
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const BLS_MAX_TRIES = 12; // keyless BLS API allows 25 queries/day

const r1 = v => Math.round(v * 10) / 10;
const r2 = v => Math.round(v * 100) / 100;
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sign = (v, d = 1) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}`;

// ── Event list ────────────────────────────────────────────────────────────────

const LABEL = { NFP: 'Jobs report', CPI: 'CPI inflation', FOMC: 'Fed decision' };

function eventsOn(dateKey) {
    const out = [];
    if (cal.NFP_RELEASE_DATES.has(dateKey)) out.push({ type: 'NFP', date: dateKey });
    if (cal.CPI_RELEASE_DATES.has(dateKey)) out.push({ type: 'CPI', date: dateKey });
    if (cal.FOMC_DECISION_DATES.has(dateKey)) out.push({ type: 'FOMC', date: dateKey });
    return out;
}

/** The month a release covers: NFP / CPI report the previous month; the Fed decides in its own month. */
function referenceMonth(evt) {
    const [y, m] = evt.date.split('-').map(Number);
    if (evt.type === 'FOMC') return { year: y, month: m };
    return m === 1 ? { year: y - 1, month: 12 } : { year: y, month: m - 1 };
}
function kalshiCode(evt) {
    const { year, month } = referenceMonth(evt);
    return `${String(year).slice(2)}${MON[month - 1]}`;
}

// ── Kalshi (market expectations) ──────────────────────────────────────────────

async function _kalshiMarkets(eventTicker, deps) {
    if (deps.kalshi) return deps.kalshi(eventTicker);
    const r = await axios.get(`${KALSHI}/markets`, { params: { event_ticker: eventTicker, limit: 200 }, timeout: 15000 });
    return r.data?.markets || [];
}

function _mid(m) {
    const b = Number(m.yes_bid_dollars), a = Number(m.yes_ask_dollars);
    if (Number.isFinite(b) && Number.isFinite(a) && a > 0) return (b + a) / 2;
    const l = Number(m.last_price_dollars);
    return Number.isFinite(l) ? l : null;
}

/** "Above X" ladder → [{ x, p }] by strike ascending, P(above) forced non-increasing. */
function ladder(markets) {
    const pts = markets.map(m => {
        const x = Number.isFinite(Number(m.floor_strike)) ? Number(m.floor_strike)
            : Number(String(m.yes_sub_title || '').replace(/[^0-9.\-]/g, ''));
        return { x, p: _mid(m) };
    }).filter(v => Number.isFinite(v.x) && Number.isFinite(v.p)).sort((a, b) => a.x - b.x);
    let run = 1;
    for (const v of pts) { run = Math.min(run, v.p); v.p = run; }
    return pts;
}

/** Value where P(above) = q, by linear interpolation; null if the ladder doesn't reach it. */
function quantile(pts, q) {
    for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        if (a.p >= q && b.p <= q) return a.p === b.p ? (a.x + b.x) / 2 : a.x + (a.p - q) / (a.p - b.p) * (b.x - a.x);
    }
    return null;
}

/** Share of the market's expectations BELOW the actual value (0–100). */
function percentileOf(pts, x) {
    if (!pts.length) return null;
    if (x <= pts[0].x) return r1((1 - pts[0].p) * 100);
    if (x >= pts[pts.length - 1].x) return r1((1 - pts[pts.length - 1].p) * 100);
    for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        if (x >= a.x && x <= b.x) {
            const p = b.x === a.x ? a.p : a.p + (x - a.x) / (b.x - a.x) * (b.p - a.p);
            return r1((1 - p) * 100);
        }
    }
    return null;
}

async function expectations(evt, deps = {}) {
    const code = kalshiCode(evt);
    try {
        if (evt.type === 'FOMC') {
            const ms = await _kalshiMarkets(`KXFEDDECISION-${code}`, deps);
            const odds = {};
            for (const m of ms) odds[m.yes_sub_title] = _mid(m);
            const settled = ms.find(m => m.result === 'yes');
            return { source: `Kalshi KXFEDDECISION-${code}`, odds, settled: settled ? settled.yes_sub_title : null };
        }
        const one = async (series, unit) => {
            const pts = ladder(await _kalshiMarkets(`${series}-${code}`, deps));
            if (pts.length < 3) return null;
            return { unit, pts, p25: quantile(pts, 0.75), median: quantile(pts, 0.5), p75: quantile(pts, 0.25) };
        };
        if (evt.type === 'NFP') {
            return { source: `Kalshi KXPAYROLLS / KXU3 -${code}`,
                     payrolls: await one('KXPAYROLLS', 'jobs'), unemployment: await one('KXU3', '%') };
        }
        return { source: `Kalshi KXCPI -${code}`, cpi: await one('KXCPI', '% m/m') };
    } catch (err) {
        logger.warn('[MacroEvent] Kalshi read failed', { type: evt.type, error: err.message });
        return null;
    }
}

// ── Official data ─────────────────────────────────────────────────────────────

async function _bls(ids, deps) {
    if (deps.bls) return deps.bls(ids);
    const y = new Date().getUTCFullYear();
    const r = await axios.post(BLS, { seriesid: ids, startyear: String(y - 1), endyear: String(y) }, { timeout: 20000 });
    if (r.data?.status !== 'REQUEST_SUCCEEDED') throw new Error(`BLS ${r.data?.status}: ${(r.data?.message || []).join('; ')}`);
    const out = {};
    for (const s of r.data.Results.series) {
        out[s.seriesID] = s.data.filter(d => /^M(0[1-9]|1[0-2])$/.test(d.period))
            .map(d => ({ year: Number(d.year), month: Number(d.period.slice(1)), value: Number(d.value) }))
            .sort((a, b) => (b.year - a.year) || (b.month - a.month)); // newest first
    }
    return out;
}

/** Recent official prints, newest first: payroll change (k), unemployment %, CPI m/m %. */
async function officialRecent(type, deps = {}) {
    const ids = type === 'NFP' ? [SERIES.payrolls, SERIES.unemployment] : [SERIES.cpi];
    const raw = await _bls(ids, deps);
    const label = d => `${MONTH_NAMES[d.month - 1].slice(0, 3)} ${d.year}`;
    if (type === 'NFP') {
        const lv = raw[SERIES.payrolls] || [], ur = raw[SERIES.unemployment] || [];
        const changes = lv.slice(0, 4).map((d, i) => (lv[i + 1] ? { ...d, label: label(d), change: Math.round(d.value - lv[i + 1].value) } : null)).filter(Boolean);
        return { payrolls: changes, unemployment: ur.slice(0, 3).map(d => ({ ...d, label: label(d) })) };
    }
    const ix = raw[SERIES.cpi] || [];
    const mom = ix.slice(0, 4).map((d, i) => (ix[i + 1] ? { ...d, label: label(d), mom: r1((d.value / ix[i + 1].value - 1) * 100) } : null)).filter(Boolean);
    return { cpi: mom };
}

async function fedTarget(deps = {}) {
    if (deps.fred) return deps.fred();
    const get = async id => {
        const r = await axios.get('https://api.stlouisfed.org/fred/series/observations', {
            params: { series_id: id, api_key: process.env.FRED_API_KEY, file_type: 'json', sort_order: 'desc', limit: 1 }, timeout: 15000 });
        return Number(r.data?.observations?.[0]?.value);
    };
    return { lower: await get('DFEDTARL'), upper: await get('DFEDTARU') };
}

// ── News (Gemini + Google Search) ─────────────────────────────────────────────

async function newsContext(evt, deps = {}) {
    if (deps.news) return deps.news(evt);
    if (!process.env.GEMINI_API_KEY) return null;
    const { year, month } = referenceMonth(evt);
    const what = evt.type === 'NFP' ? `the US ${MONTH_NAMES[month - 1]} ${year} jobs report (nonfarm payrolls, unemployment rate) due ${evt.date}`
        : evt.type === 'CPI' ? `the US ${MONTH_NAMES[month - 1]} ${year} CPI inflation report due ${evt.date}`
        : `the Federal Reserve (FOMC) rate decision on ${evt.date}`;
    const prompt = `In at most 3 short bullet points, summarise what economists and major news outlets are saying this week about ${what}: the consensus forecast if reported, the main reasons given, and why markets care. Facts from your sources only — no predictions of your own, no investment advice.`;
    const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    try {
        const resp = await axios.post(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`,
            { contents: [{ parts: [{ text: prompt }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0.1, maxOutputTokens: 400 } },
            { timeout: 30000 });
        try { const ledger = require('./costLedgerService'); ledger.add('gemini:macro', ledger.geminiCost(resp.data?.usageMetadata)); } catch (_) {}
        const c = resp.data?.candidates?.[0];
        const text = (c?.content?.parts || []).map(p => p.text || '').join('').trim();
        const sources = [...new Set((c?.groundingMetadata?.groundingChunks || []).map(x => x.web?.title).filter(Boolean))].slice(0, 4);
        if (!text || !sources.length) return null; // ungrounded text is not news — leave it out
        return { text, sources };
    } catch (err) {
        logger.warn('[MacroEvent] News lookup failed', { type: evt.type, error: err.response?.status || err.message });
        return null;
    }
}

// ── Market reaction (SPY) ─────────────────────────────────────────────────────

async function _spyBars(dateKey, deps) {
    if (deps.spyBars) return deps.spyBars(dateKey);
    const Alpaca = require('@alpacahq/alpaca-trade-api');
    const c = new Alpaca({ keyId: process.env.ALPACA_KEY_ID, secretKey: process.env.ALPACA_SECRET_KEY, paper: true });
    const prev = require('../utils/marketCalendar').previousTradingDay(dateKey);
    const daily = [];
    for await (const b of c.getBarsV2('SPY', { start: prev, end: dateKey, timeframe: '1Day', feed: 'iex' })) daily.push(b);
    const intra = [];
    for await (const b of c.getBarsV2('SPY', { start: `${dateKey}T13:00:00Z`, end: `${dateKey}T21:30:00Z`, timeframe: '5Min', feed: 'iex' })) intra.push(b);
    const prevBar = daily.find(b => String(b.Timestamp).startsWith(prev));
    return { prevClose: prevBar ? (prevBar.ClosePrice ?? prevBar.c) : null,
             bars: intra.map(b => ({ t: new Date(b.Timestamp), c: b.ClosePrice ?? b.c })) };
}

/** SPY move from the base to `untilEtMin` (ET minutes) on the event day. */
async function spyReaction(evt, untilEtMin, deps = {}) {
    try {
        const { prevClose, bars } = await _spyBars(evt.date, deps);
        const at = m => { let last = null; for (const b of bars) { if (etMin(b.t) <= m) last = b; } return last?.c ?? null; };
        const base = evt.type === 'FOMC' ? at(13 * 60 + 55) : prevClose; // Fed: just before 2 PM; 8:30 releases: prior close
        const now = at(untilEtMin);
        if (!(base > 0 && now > 0)) return null;
        return { base: r2(base), price: r2(now), pct: r2((now / base - 1) * 100) };
    } catch (err) {
        logger.warn('[MacroEvent] SPY reaction read failed', { error: err.message });
        return null;
    }
}
function etMin(d) {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(d);
    return (parseInt(p.find(x => x.type === 'hour').value, 10) % 24) * 60 + parseInt(p.find(x => x.type === 'minute').value, 10);
}

// ── Storage ───────────────────────────────────────────────────────────────────

let _ready = false;
async function ensureTable() {
    if (_ready) return;
    await query(`CREATE TABLE IF NOT EXISTS macro_event_log (
        key         TEXT PRIMARY KEY,              -- '<type>:<date>:<kind>'
        event_type  TEXT NOT NULL,
        event_date  DATE NOT NULL,
        kind        TEXT NOT NULL,                 -- preview_eve | preview_day | outcome | close | attempt_<n>
        data        JSONB,
        text        TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    _ready = true;
}
async function _done(key) { return (await query(`SELECT 1 FROM macro_event_log WHERE key = $1`, [key])).rows.length > 0; }
async function _save(evt, kind, data, text) {
    await query(`INSERT INTO macro_event_log (key, event_type, event_date, kind, data, text) VALUES ($1, $2, $3, $4, $5, $6)
                 ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, text = EXCLUDED.text`,
        [`${evt.type}:${evt.date}:${kind}`, evt.type, evt.date, kind, JSON.stringify(data ?? null), text ?? null]);
}

/** Our own record: SPY's first reaction after past HOT / IN LINE / COLD prints of this type. */
async function history(type) {
    const rows = (await query(`SELECT data FROM macro_event_log WHERE event_type = $1 AND kind = 'outcome' ORDER BY event_date`, [type])).rows;
    const by = {};
    for (const { data } of rows) {
        const v = data?.verdict, m = data?.reaction?.pct;
        if (!v || !Number.isFinite(m)) continue;
        (by[v] = by[v] || []).push(m);
    }
    return { n: rows.length, by: Object.fromEntries(Object.entries(by).map(([k, a]) => [k, { n: a.length, avgSpyPct: r2(a.reduce((s, x) => s + x, 0) / a.length) }])) };
}

// ── Message building ──────────────────────────────────────────────────────────

function _rangeLine(e, fmt) {
    if (!e || e.median == null) return null;
    const lo = e.p25 != null ? fmt(e.p25) : '?', hi = e.p75 != null ? fmt(e.p75) : '?';
    return `${fmt(e.median)} (middle half of bets: ${lo} to ${hi})`;
}
const fmtJobs = v => `${v >= 0 ? '+' : '−'}${Math.round(Math.abs(v) / 1000)}k`;
const fmtPct = d => v => `${v.toFixed(d)}%`;

/** Rate-path context from the next Fed meeting's odds → which way a hot print usually cuts. */
function ratePathRead(fedOdds) {
    if (!fedOdds) return null;
    const p = k => Object.entries(fedOdds).filter(([t]) => new RegExp(k, 'i').test(t)).reduce((s, [, v]) => s + (v || 0), 0);
    const hike = p('hike'), cut = p('cut'), hold = p('maintain');
    const pct = v => `${Math.round(v * 100)}%`;
    const read = hike > cut + 0.15 ? 'the market is leaning toward HIKES, so hot data usually hurts stocks (more hikes) and cool data helps'
        : cut > hike + 0.15 ? 'the market is leaning toward CUTS, so cool data usually helps (more cuts) unless it looks like recession, and hot data hurts'
        : 'the market is split, so the reaction can go either way';
    return { hike, cut, hold, text: `Next Fed meeting odds: hike ${pct(hike)} · hold ${pct(hold)} · cut ${pct(cut)} — ${read}.` };
}

/** Plain-English warning when the market's expected print is far from the last 3 official prints. */
function trendBreak(type, exp, official) {
    const avg = a => a.reduce((s, x) => s + x, 0) / a.length;
    if (type === 'CPI' && exp?.cpi?.median != null && official?.cpi?.length >= 3) {
        const recent = avg(official.cpi.slice(0, 3).map(d => d.mom));
        if (Math.abs(exp.cpi.median - recent) >= 0.3) {
            return `The market expects ${exp.cpi.median.toFixed(2)}%, far ${exp.cpi.median < recent ? 'below' : 'above'} the last 3 months' average of ${sign(recent, 2)}%. A big one-month move like this usually comes from energy or another volatile item, so check the news for why before relying on it.`;
        }
    }
    if (type === 'NFP' && exp?.payrolls?.median != null && official?.payrolls?.length >= 3) {
        const recent = avg(official.payrolls.slice(0, 3).map(d => d.change * 1000));
        if (Math.abs(exp.payrolls.median - recent) >= 75000) {
            return `The market expects ${fmtJobs(exp.payrolls.median)}, far ${exp.payrolls.median < recent ? 'below' : 'above'} the last 3 months' average of ${fmtJobs(recent)}.`;
        }
    }
    return null;
}

const GATE_TEXT = {
    NFP: 'Swing bot: min buy score +4 the day before, +7 on the day. Blitz: no new entries 9:30–10:00 AM ET.',
    CPI: 'Swing bot: min buy score +4 the day before, +7 on the day. Blitz: no new entries 9:30–10:00 AM ET.',
    FOMC: 'Swing bot: min buy score +5 the day before, +10 on the day. Blitz: no new entries 1:30–3:00 PM ET.',
};

async function buildPreview(evt, deps = {}) {
    const exp = await expectations(evt, deps);
    const official = evt.type === 'FOMC' ? null : await officialRecent(evt.type, deps).catch(err => { logger.warn('[MacroEvent] BLS read failed', { error: err.message }); return null; });
    const target = evt.type === 'FOMC' ? await fedTarget(deps).catch(() => null) : null;
    let fedOdds = null;
    if (evt.type !== 'FOMC') {
        const next = [...cal.FOMC_DECISION_DATES].filter(d => d >= evt.date).sort()[0];
        if (next) fedOdds = (await expectations({ type: 'FOMC', date: next }, deps))?.odds || null;
    } else fedOdds = exp?.odds || null;
    const news = await newsContext(evt, deps);
    const hist = await history(evt.type).catch(() => ({ n: 0, by: {} }));
    const { year, month } = referenceMonth(evt);

    const L = [`📅 <b>${LABEL[evt.type]} — ${evt.date}</b> ${evt.type === 'FOMC' ? '(statement 2:00 PM ET, press conference 2:30)' : `(${MONTH_NAMES[month - 1]} ${year} data, 8:30 AM ET)`}`, ''];
    L.push('<b>What the market expects</b> (real-money Kalshi prices):');
    if (evt.type === 'NFP') {
        const a = _rangeLine(exp?.payrolls, fmtJobs), b = _rangeLine(exp?.unemployment, fmtPct(2));
        L.push(a ? `  Payrolls: ${a}` : '  Payrolls: n/a');
        L.push(b ? `  Unemployment: ${b}` : '  Unemployment: n/a');
    } else if (evt.type === 'CPI') {
        const a = _rangeLine(exp?.cpi, fmtPct(2));
        L.push(a ? `  CPI month-on-month: ${a}` : '  CPI: n/a');
    } else if (exp?.odds) {
        const pct = v => `${Math.round((v || 0) * 100)}%`;
        for (const [k, v] of Object.entries(exp.odds).sort((x, y) => (y[1] || 0) - (x[1] || 0))) L.push(`  ${esc(k)}: ${pct(v)}`);
    } else L.push('  n/a');

    if (official?.payrolls?.length) L.push('', `<b>Recent official prints</b> (BLS): payrolls ${official.payrolls.slice(0, 3).map(d => `${d.label} ${fmtJobs(d.change * 1000)}`).join(', ')}; unemployment ${official.unemployment.map(d => `${d.label} ${d.value}%`).join(', ')}`);
    if (official?.cpi?.length) L.push('', `<b>Recent official prints</b> (BLS): CPI m/m ${official.cpi.slice(0, 3).map(d => `${d.label} ${sign(d.mom)}%`).join(', ')}`);
    // Flag when the market expects a sharp break from the recent trend (11-28: Nov CPI priced at −0.14%
    // after +0.4/+0.6/+0.4 — the news summary talked about year-on-year and missed it).
    const brk = trendBreak(evt.type, exp, official);
    if (brk) L.push(`⚠️ ${brk}`);
    if (target && Number.isFinite(target.upper)) L.push('', `<b>Fed target range now:</b> ${target.lower.toFixed(2)}–${target.upper.toFixed(2)}% (FRED)`);

    L.push('', '<b>What would be a surprise</b>');
    if (evt.type === 'NFP' && exp?.payrolls?.p25 != null) L.push(`  HOT: payrolls above ${fmtJobs(exp.payrolls.p75)} · COLD: below ${fmtJobs(exp.payrolls.p25)} (outside the middle half of bets)`);
    else if (evt.type === 'CPI' && exp?.cpi?.p25 != null) L.push(`  HOT: CPI above ${exp.cpi.p75.toFixed(2)}% · COOL: below ${exp.cpi.p25.toFixed(2)}%`);
    else if (evt.type === 'FOMC' && exp?.odds) {
        const top = Object.entries(exp.odds).sort((x, y) => (y[1] || 0) - (x[1] || 0))[0];
        L.push(`  "${esc(top[0])}" is ${Math.round(top[1] * 100)}% priced in, so that outcome alone should move little. Any other decision is the surprise; the statement, the projections (December has the dot plot) and the press conference matter most.`);
    }
    const rp = ratePathRead(fedOdds);
    if (rp && evt.type !== 'FOMC') L.push(`  ${rp.text}`);

    if (news) L.push('', '<b>What the news says</b> (Gemini + Google Search):', esc(news.text), `<i>Sources: ${esc(news.sources.join(' · '))}</i>`);

    L.push('', '<b>Our record so far</b> (SPY first reaction after past prints):');
    const hv = Object.entries(hist.by);
    L.push(hv.length ? '  ' + hv.map(([k, v]) => `${k}: ${sign(v.avgSpyPct, 2)}% avg (n ${v.n})`).join(' · ') : '  none yet; this event will be the first data point.');
    L.push('', `<b>Bot today:</b> ${GATE_TEXT[evt.type]}`, '<i>Report only: nothing here places trades or changes scores.</i>');

    const data = { exp, // ladders kept: the outcome is judged against these PRE-release prices (settled markets read 0 / 100)
                   official, target, fedOdds, news: news ? { sources: news.sources } : null };
    return { data, text: L.join('\n'), exp };
}

/** Official actual for the event, or null if not published yet. */
async function officialActual(evt, deps = {}) {
    const { year, month } = referenceMonth(evt);
    if (evt.type === 'FOMC') {
        const exp = await expectations(evt, deps);
        if (exp?.settled) return { decision: exp.settled, source: 'Kalshi settlement' };
        return null;
    }
    const off = await officialRecent(evt.type, deps);
    if (evt.type === 'NFP') {
        const p = off.payrolls[0], u = off.unemployment[0];
        if (!p || p.year !== year || p.month !== month) return null;
        return { payrollsChange: p.change * 1000, unemployment: u && u.year === year && u.month === month ? u.value : null, source: 'BLS' };
    }
    const c = off.cpi[0];
    if (!c || c.year !== year || c.month !== month) return null;
    return { cpiMoM: c.mom, source: 'BLS' };
}

function verdictFromPercentile(pct, inverse = false) {
    if (pct == null) return null;
    const v = inverse ? 100 - pct : pct;
    return v >= 75 ? 'HOT' : v <= 25 ? 'COLD' : 'IN LINE';
}

async function buildOutcome(evt, actual, deps = {}) {
    const exp = await expectations(evt, deps); // fallback only — after settlement these prices read 0 / 100
    const pre = (await query(`SELECT data FROM macro_event_log WHERE key IN ($1, $2) ORDER BY (kind = 'preview_day') DESC LIMIT 1`,
        [`${evt.type}:${evt.date}:preview_day`, `${evt.type}:${evt.date}:preview_eve`])).rows[0]?.data?.exp || null;
    const reactAt = evt.type === 'FOMC' ? 14 * 60 + 30 : 10 * 60;
    const reaction = await spyReaction(evt, reactAt, deps);
    const L = [`📣 <b>${LABEL[evt.type]} result — ${evt.date}</b>`, ''];
    let verdict = null; const detail = {};
    if (evt.type === 'NFP') {
        const pts = pre?.payrolls?.pts || exp?.payrolls?.pts || [];
        const pc = percentileOf(pts, actual.payrollsChange);
        verdict = verdictFromPercentile(pc);
        const med = pre?.payrolls?.median ?? exp?.payrolls?.median;
        L.push(`Payrolls: <b>${fmtJobs(actual.payrollsChange)}</b> vs expected ${med != null ? fmtJobs(med) : 'n/a'} — stronger than ${pc ?? '?'}% of market expectations → <b>${verdict || 'n/a'}</b>`);
        if (actual.unemployment != null) {
            const upc = percentileOf(pre?.unemployment?.pts || exp?.unemployment?.pts || [], actual.unemployment);
            const umed = pre?.unemployment?.median ?? exp?.unemployment?.median;
            L.push(`Unemployment: <b>${actual.unemployment}%</b> vs expected ${umed != null ? umed.toFixed(2) + '%' : 'n/a'} (higher than ${upc ?? '?'}% of bets; higher = weaker)`);
            detail.unemploymentPct = upc;
        }
        detail.payrollsPct = pc;
    } else if (evt.type === 'CPI') {
        const pc = percentileOf(pre?.cpi?.pts || exp?.cpi?.pts || [], actual.cpiMoM);
        verdict = verdictFromPercentile(pc);
        const med = pre?.cpi?.median ?? exp?.cpi?.median;
        L.push(`CPI m/m: <b>${sign(actual.cpiMoM)}%</b> vs expected ${med != null ? med.toFixed(2) + '%' : 'n/a'} — higher than ${pc ?? '?'}% of market expectations → <b>${verdict || 'n/a'}</b>`);
        detail.cpiPct = pc;
    } else {
        const odds = pre?.odds || exp?.odds || {};
        const p = odds[actual.decision];
        verdict = p == null ? null : p >= 0.6 ? 'IN LINE' : 'SURPRISE';
        L.push(`Decision: <b>${esc(actual.decision)}</b> — the market had given it ${p != null ? Math.round(p * 100) + '%' : 'n/a'} → <b>${verdict || 'n/a'}</b>`);
    }
    if (reaction) L.push(`SPY first reaction: <b>${sign(reaction.pct, 2)}%</b> (${evt.type === 'FOMC' ? '1:55 → 2:30 PM ET' : 'prior close → 10:00 AM ET'})`);
    L.push('', '<i>Stored for the surprise study. Report only.</i>');
    return { data: { actual, verdict, detail, reaction }, text: L.join('\n') };
}

// ── Delivery + scheduler ──────────────────────────────────────────────────────

async function _send(text, title, deps) {
    if (deps.send) return deps.send(text, title);
    await require('./telegramAlertService').sendAdminMessage(text, 'HTML').catch(() => {});
    await require('./reportArchiveService').save({ kind: 'macro_event', title, body: text, format: 'html', adminOnly: true }).catch(() => {});
}

/** Every scheduler tick (5 min). Each step runs once per event, tracked in macro_event_log (survives restarts). */
async function runTick(now = new Date(), deps = {}) {
    await ensureTable();
    const today = cal.etDateKey(now);
    const m = etMin(now);
    const nextTrading = _nextTradingDay(today);

    // Evening preview (6 PM ET) for tomorrow's / the next trading day's events
    if (m >= 18 * 60 && m < 23 * 60) {
        const target = nextTrading;
        for (const evt of eventsOn(target)) await _step(evt, 'preview_eve', async () => buildPreview(evt, deps), deps);
    }
    for (const evt of eventsOn(today)) {
        if (m >= 8 * 60 && m < 8 * 60 + 25) await _step(evt, 'preview_day', async () => buildPreview(evt, deps), deps);
        const outcomeFrom = evt.type === 'FOMC' ? 14 * 60 + 35 : 10 * 60 + 5;
        if (m >= outcomeFrom && m < 16 * 60 + 30) await _outcome(evt, deps);
        if (m >= 16 * 60 + 10 && m < 20 * 60) await _close(evt, deps);
    }
}

function _nextTradingDay(key) {
    const mc = require('../utils/marketCalendar');
    const d = new Date(`${key}T17:00:00Z`);
    for (let i = 0; i < 7; i++) {
        d.setUTCDate(d.getUTCDate() + 1);
        const dow = d.getUTCDay();
        if (dow !== 0 && dow !== 6 && !mc.isTradingHoliday(d)) return d.toISOString().slice(0, 10);
    }
    return null;
}

async function _step(evt, kind, build, deps) {
    const key = `${evt.type}:${evt.date}:${kind}`;
    if (await _done(key)) return;
    try {
        const { data, text } = await build();
        await _save(evt, kind, data, text);
        await _send(text, `${LABEL[evt.type]} ${kind === 'preview_eve' ? 'preview (eve)' : 'preview'} — ${evt.date}`, deps);
        logger.info('[MacroEvent] Sent', { key });
    } catch (err) {
        logger.warn('[MacroEvent] Step failed (retries next tick)', { key, error: err.message });
    }
}

let _lastAttempt = {};
async function _outcome(evt, deps) {
    const key = `${evt.type}:${evt.date}:outcome`;
    if (await _done(key)) return;
    // keyless BLS: at most BLS_MAX_TRIES polls, 10+ minutes apart
    const tries = (await query(`SELECT COUNT(*)::int n FROM macro_event_log WHERE event_type = $1 AND event_date = $2 AND kind LIKE 'attempt_%'`, [evt.type, evt.date])).rows[0].n;
    if (tries >= BLS_MAX_TRIES) return;
    if (_lastAttempt[key] && Date.now() - _lastAttempt[key] < 10 * 60 * 1000 && !deps.noWait) return;
    _lastAttempt[key] = Date.now();
    await _save(evt, `attempt_${tries + 1}`, { at: new Date().toISOString() }, null);
    try {
        const actual = await officialActual(evt, deps);
        if (!actual) return;
        const { data, text } = await buildOutcome(evt, actual, deps);
        await _save(evt, 'outcome', data, text);
        await _send(text, `${LABEL[evt.type]} result — ${evt.date}`, deps);
        logger.info('[MacroEvent] Outcome sent', { key, verdict: data.verdict });
    } catch (err) {
        logger.warn('[MacroEvent] Outcome failed (retries)', { key, error: err.message });
    }
}

async function _close(evt, deps) {
    const key = `${evt.type}:${evt.date}:close`;
    if (await _done(key)) return;
    const out = (await query(`SELECT data FROM macro_event_log WHERE key = $1`, [`${evt.type}:${evt.date}:outcome`])).rows[0]?.data;
    if (!out) return;
    const close = await spyReaction(evt, 16 * 60, deps);
    if (!close) return;
    await _save(evt, 'close', { close }, null);
    await query(`UPDATE macro_event_log SET data = data || $2::jsonb WHERE key = $1`, [`${evt.type}:${evt.date}:outcome`, JSON.stringify({ closeReaction: close })]);
    await _send(`📊 <b>${LABEL[evt.type]} ${evt.date}</b> — SPY by the close: <b>${sign(close.pct, 2)}%</b> (verdict was ${out.verdict || 'n/a'}; first reaction ${out.reaction ? sign(out.reaction.pct, 2) + '%' : 'n/a'})`,
        `${LABEL[evt.type]} close — ${evt.date}`, deps);
}

module.exports = {
    runTick, buildPreview, buildOutcome, officialActual, expectations, history, ensureTable,
    eventsOn, referenceMonth, kalshiCode, ladder, quantile, percentileOf, verdictFromPercentile, ratePathRead, trendBreak,
};
