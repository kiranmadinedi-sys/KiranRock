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

// Liquidity of a Kalshi market as it stood at the snapshot: quotes, contracts traded, open interest.
function _book(m) {
    const n = v => (Number.isFinite(Number(v)) ? Number(v) : null);
    return { ticker: m.ticker || null, bid: n(m.yes_bid_dollars), ask: n(m.yes_ask_dollars), vol: n(m.volume_fp ?? m.volume), oi: n(m.open_interest_fp ?? m.open_interest) };
}
function liquidity(points) {
    const vols = points.map(p => p.vol).filter(Number.isFinite), ois = points.map(p => p.oi).filter(Number.isFinite);
    const spreads = points.filter(p => Number.isFinite(p.bid) && Number.isFinite(p.ask) && p.ask > 0).map(p => p.ask - p.bid);
    return { contracts: vols.length ? Math.round(vols.reduce((a, b) => a + b, 0)) : null,
             openInterest: ois.length ? Math.round(ois.reduce((a, b) => a + b, 0)) : null,
             avgSpreadCents: spreads.length ? r1(spreads.reduce((a, b) => a + b, 0) / spreads.length * 100) : null,
             markets: points.length };
}

/** "Above X" ladder → [{ x, p }] by strike ascending, P(above) forced non-increasing. */
function ladder(markets) {
    const pts = markets.map(m => {
        const x = Number.isFinite(Number(m.floor_strike)) ? Number(m.floor_strike)
            : Number(String(m.yes_sub_title || '').replace(/[^0-9.\-]/g, ''));
        return { x, p: _mid(m), ...(_book(m)) };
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
            const book = {};
            for (const m of ms) { odds[m.yes_sub_title] = _mid(m); book[m.yes_sub_title] = _book(m); }
            const settled = ms.find(m => m.result === 'yes');
            return { source: `Kalshi KXFEDDECISION-${code}`, snapshotAt: new Date().toISOString(), odds, book,
                     liquidity: liquidity(Object.values(book)), settled: settled ? settled.yes_sub_title : null };
        }
        const one = async (series, unit) => {
            const pts = ladder(await _kalshiMarkets(`${series}-${code}`, deps));
            if (pts.length < 3) return null;
            return { unit, source: `Kalshi ${series}-${code}`, snapshotAt: new Date().toISOString(), liquidity: liquidity(pts),
                     pts, p25: quantile(pts, 0.75), median: quantile(pts, 0.5), p75: quantile(pts, 0.25) };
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

// ── Market reaction (SPY, QQQ, VIXY) ──────────────────────────────────────────
// Measured from the release itself (8:30 AM ET for jobs / CPI, 2:00 PM ET for the Fed), not from the
// prior close — that mixed in the overnight move (review 2026-11-28). Before 9:30 our IEX feed trades
// thinly, so every window records whether a bar actually printed after the release; with no fresh
// pre-release bar an 8:30 event falls back to the prior close and says so. VIXY (VIX-futures ETF) is
// the intraday fear proxy: live VIX is not available to us (CBOE 403); FRED's daily VIX close is added
// the next day with the 2-year yield.

const REACT_SYMBOLS = ['SPY', 'QQQ', 'VIXY'];
const WINDOWS = [5, 15, 30, 60];

function eventMinute(evt) { return evt.type === 'FOMC' ? 14 * 60 : 8 * 60 + 30; }

async function _bars(dateKey, deps) {
    if (deps.bars) return deps.bars(dateKey);
    const Alpaca = require('@alpacahq/alpaca-trade-api');
    const c = new Alpaca({ keyId: process.env.ALPACA_KEY_ID, secretKey: process.env.ALPACA_SECRET_KEY, paper: true });
    const prev = require('../utils/marketCalendar').previousTradingDay(dateKey);
    const daily = await c.getMultiBarsV2(REACT_SYMBOLS, { start: prev, end: dateKey, timeframe: '1Day', feed: 'iex' });
    const intra = await c.getMultiBarsV2(REACT_SYMBOLS, { start: `${dateKey}T11:30:00Z`, end: `${dateKey}T21:30:00Z`, timeframe: '5Min', feed: 'iex' });
    const out = {};
    for (const sym of REACT_SYMBOLS) {
        const p = (daily.get(sym) || []).find(b => String(b.Timestamp).startsWith(prev));
        out[sym] = { prevClose: p ? (p.ClosePrice ?? p.c) : null,
                     bars: (intra.get(sym) || []).map(b => ({ t: new Date(b.Timestamp), c: b.ClosePrice ?? b.c })) };
    }
    return out;
}

/**
 * Reaction of one symbol. 5-min bars are stamped at their start, so the price at event+w is the close
 * of the last bar starting at or before event+w−5; it only counts if that bar started after the release.
 */
function symbolReaction({ prevClose, bars }, evMin, extra = {}) {
    const startMin = b => etMin(b.t);
    const lastAtOrBefore = m => { let last = null; for (const b of bars) if (startMin(b) <= m) last = b; return last; };
    const pre = lastAtOrBefore(evMin - 5);
    let base = null, baseFrom = null;
    if (pre && startMin(pre) >= evMin - 60) { base = pre.c; baseFrom = `last trade before the release (${_hhmm(startMin(pre) + 5)} ET)`; }
    else if (evMin < 9 * 60 + 30 && prevClose > 0) { base = prevClose; baseFrom = 'prior close (no pre-market trades before the release)'; }
    if (!(base > 0)) return null;
    const at = m => { const b = lastAtOrBefore(m - 5); return b && startMin(b) >= evMin ? { price: r2(b.c), pct: r2((b.c / base - 1) * 100) } : null; };
    const windows = Object.fromEntries(WINDOWS.map(w => [w, at(evMin + w)]));
    const named = Object.fromEntries(Object.entries(extra).map(([k, m]) => [k, at(m)]));
    return { base: r2(base), baseFrom, barsAfterRelease: bars.filter(b => startMin(b) >= evMin && startMin(b) < evMin + 60).length, windows, ...named };
}
const _hhmm = m => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;

/** All symbols; for 8:30 releases also 'by10' (10:00 AM ET); 'close' when asked. */
async function marketReaction(evt, deps = {}, { close = false } = {}) {
    try {
        const raw = await _bars(evt.date, deps);
        const evMin = eventMinute(evt);
        const extra = {};
        if (evt.type !== 'FOMC') extra.by10 = 10 * 60;
        if (close) extra.close = 16 * 60;
        const out = { eventEt: _hhmm(evMin), symbols: {} };
        for (const sym of REACT_SYMBOLS) if (raw[sym]) out.symbols[sym] = symbolReaction(raw[sym], evMin, extra);
        // One number for the running record: SPY +30 min, else (thin pre-market) SPY by 10:00 AM ET.
        const spy = out.symbols.SPY;
        out.primary = spy?.windows?.[30] ? { pct: spy.windows[30].pct, basis: 'SPY +30 min' }
            : spy?.by10 ? { pct: spy.by10.pct, basis: 'SPY by 10:00 AM ET (thin pre-market)' } : null;
        return out;
    } catch (err) {
        logger.warn('[MacroEvent] Market reaction read failed', { error: err.message });
        return null;
    }
}

// ── Next-day official dailies: 2-year Treasury yield and VIX close (FRED) ──────

async function fredDailyChange(seriesId, dateKey, deps = {}) {
    if (deps.fredSeries) return deps.fredSeries(seriesId, dateKey);
    const r = await axios.get('https://api.stlouisfed.org/fred/series/observations', {
        params: { series_id: seriesId, api_key: process.env.FRED_API_KEY, file_type: 'json', sort_order: 'desc', limit: 12, observation_end: dateKey }, timeout: 15000 });
    const obs = (r.data?.observations || []).filter(o => o.value !== '.' && Number.isFinite(Number(o.value)));
    const day = obs.find(o => o.date === dateKey);
    const prev = obs.find(o => o.date < dateKey);
    if (!day || !prev) return null; // not published yet
    return { prev: Number(prev.value), day: Number(day.value), change: r2(Number(day.value) - Number(prev.value)) };
}

/**
 * Which way stocks "should" move if the usual reading holds: hot data down / cool data up while the
 * market leans to hikes or cuts; a Fed decision more dovish than the favourite up, more hawkish down.
 * null = no expectation (in-line print, split market, unknown).
 */
const FED_RANK = t => /cut >|cut >25|cut&gt;/i.test(t) ? 0 : /cut/i.test(t) ? 1 : /maintain|hold/i.test(t) ? 2 : /hike >|hike&gt;/i.test(t) ? 4 : /hike/i.test(t) ? 3 : null;
function expectedDirection(evt, verdict, { fedLean = null, decision = null, favourite = null } = {}) {
    if (evt.type === 'FOMC') {
        if (verdict !== 'SURPRISE' || !decision || !favourite) return null;
        const a = FED_RANK(decision), f = FED_RANK(favourite);
        return a == null || f == null || a === f ? null : (a < f ? 1 : -1);
    }
    if (!fedLean || fedLean === 'split') return null;
    return verdict === 'HOT' ? -1 : verdict === 'COLD' ? 1 : null;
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
// Pre-release snapshots (preview_*) are WRITE-ONCE: an expectation is never revised after the fact,
// or a later study would grade surprises against numbers nobody had before the release.
async function _save(evt, kind, data, text) {
    await query(`INSERT INTO macro_event_log (key, event_type, event_date, kind, data, text) VALUES ($1, $2, $3, $4, $5, $6)
                 ON CONFLICT (key) DO ${kind.startsWith('preview') ? 'NOTHING' : 'UPDATE SET data = EXCLUDED.data, text = EXCLUDED.text'}`,
        [`${evt.type}:${evt.date}:${kind}`, evt.type, evt.date, kind, JSON.stringify(data ?? null), text ?? null]);
}

/** Our own record: SPY's first reaction after past HOT / IN LINE / COLD prints of this type. */
async function history(type) {
    const rows = (await query(`SELECT data FROM macro_event_log WHERE event_type = $1 AND kind = 'outcome' ORDER BY event_date`, [type])).rows;
    const by = {};
    for (const { data } of rows) {
        const v = data?.verdict, m = data?.reaction?.primary?.pct ?? data?.reaction?.pct;
        if (!v || !Number.isFinite(m)) continue;
        (by[v] = by[v] || []).push(m);
    }
    const tested = rows.filter(r => r.data?.direction?.expected != null && r.data?.direction?.actual != null);
    const direction = { tested: tested.length, matched: tested.filter(r => r.data.direction.expected === r.data.direction.actual).length };
    return { n: rows.length, direction, by: Object.fromEntries(Object.entries(by).map(([k, a]) => [k, { n: a.length, avgSpyPct: r2(a.reduce((s, x) => s + x, 0) / a.length) }])) };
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
    const lean = hike > cut + 0.15 ? 'hikes' : cut > hike + 0.15 ? 'cuts' : 'split';
    return { hike, cut, hold, lean, text: `Next Fed meeting odds: hike ${pct(hike)} · hold ${pct(hold)} · cut ${pct(cut)} — ${read}.` };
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

    const liqs = [exp?.payrolls, exp?.unemployment, exp?.cpi, exp].map(e => e?.liquidity).filter(l => l && l.contracts != null);
    if (liqs.length) {
        const l = liqs[0];
        L.push(`  <i>Market depth: ${l.contracts.toLocaleString('en-US')} contracts traded, open interest ${(l.openInterest ?? 0).toLocaleString('en-US')}, average bid-ask ${l.avgSpreadCents ?? '?'}¢ across ${l.markets} prices${l.contracts < 5000 ? ' — ⚠️ thin market, treat with care' : ''}.</i>`);
    }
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
    if (hist.direction?.tested) L.push(`  Market moved the usual way after a surprise: ${hist.direction.matched} of ${hist.direction.tested} (descriptive only: with this few events it is not proof of an edge, and a right direction is not a profitable trade after costs)`);
    L.push(`  <i>Study milestones: 10 events collect · 20 check accuracy · 30 consider a shadow test. Now: ${hist.n}.</i>`);
    L.push('', `<b>Bot today:</b> ${GATE_TEXT[evt.type]}`, '<i>Report only: nothing here places trades or changes scores.</i>');

    const data = { exp, // ladders kept: the outcome is judged against these PRE-release prices (settled markets read 0 / 100)
                   official, target, fedOdds, fedLean: rp?.lean || null, news: news ? { sources: news.sources } : null, takenAt: new Date().toISOString() };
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
    // Graded ONLY against the pre-release snapshot. Never against prices read after the release:
    // settled Kalshi markets read 0 / 100 and would make every print look like an extreme surprise.
    const snap = (await query(`SELECT data FROM macro_event_log WHERE key IN ($1, $2) ORDER BY (kind = 'preview_day') DESC LIMIT 1`,
        [`${evt.type}:${evt.date}:preview_day`, `${evt.type}:${evt.date}:preview_eve`])).rows[0]?.data || null;
    const pre = snap?.exp || null;
    const reaction = await marketReaction(evt, deps);
    const L = [`📣 <b>${LABEL[evt.type]} result — ${evt.date}</b>`, ''];
    let verdict = null; const detail = {};
    if (!pre) L.push('⚠️ No pre-release market snapshot was saved, so this print is recorded but not graded (prices after the release would be misleading).');
    if (evt.type === 'NFP') {
        const pc = pre ? percentileOf(pre.payrolls?.pts || [], actual.payrollsChange) : null;
        verdict = verdictFromPercentile(pc);
        const med = pre?.payrolls?.median;
        L.push(`Payrolls: <b>${fmtJobs(actual.payrollsChange)}</b> vs expected ${med != null ? fmtJobs(med) : 'n/a'}${pc != null ? ` — stronger than ${pc}% of market expectations` : ''} → <b>${verdict || 'not graded'}</b>`);
        if (actual.unemployment != null) {
            const upc = pre ? percentileOf(pre.unemployment?.pts || [], actual.unemployment) : null;
            const umed = pre?.unemployment?.median;
            L.push(`Unemployment: <b>${actual.unemployment}%</b> vs expected ${umed != null ? umed.toFixed(2) + '%' : 'n/a'}${upc != null ? ` (higher than ${upc}% of bets; higher = weaker)` : ''}`);
            detail.unemploymentPct = upc;
        }
        detail.payrollsPct = pc;
    } else if (evt.type === 'CPI') {
        const pc = pre ? percentileOf(pre.cpi?.pts || [], actual.cpiMoM) : null;
        verdict = verdictFromPercentile(pc);
        const med = pre?.cpi?.median;
        L.push(`CPI m/m: <b>${sign(actual.cpiMoM)}%</b> vs expected ${med != null ? med.toFixed(2) + '%' : 'n/a'}${pc != null ? ` — higher than ${pc}% of market expectations` : ''} → <b>${verdict || 'not graded'}</b>`);
        detail.cpiPct = pc;
    } else {
        const odds = pre?.odds || null;
        const p = odds ? odds[actual.decision] : null;
        verdict = p == null ? null : p >= 0.6 ? 'IN LINE' : 'SURPRISE';
        L.push(`Decision: <b>${esc(actual.decision)}</b>${p != null ? ` — the market had given it ${Math.round(p * 100)}%` : ''} → <b>${verdict || 'not graded'}</b>`);
        if (odds) detail.favourite = Object.entries(odds).sort((a, b) => (b[1] || 0) - (a[1] || 0))[0]?.[0] || null;
    }

    if (reaction) {
        const f = w => (w ? `${sign(w.pct, 2)}%` : '—');
        L.push('', `<b>Market reaction</b> from the ${reaction.eventEt} ET release (— = no trade yet on our feed):`);
        for (const sym of ['SPY', 'QQQ', 'VIXY']) {
            const r = reaction.symbols[sym]; if (!r) continue;
            if (!Object.values(r.windows).some(Boolean) && !r.by10) continue; // no trades on our feed yet
            const by10 = r.by10 !== undefined ? ` · by 10:00 ${f(r.by10)}` : '';
            L.push(`  ${sym}${sym === 'VIXY' ? ' (fear gauge)' : ''}: 5m ${f(r.windows[5])} · 15m ${f(r.windows[15])} · 30m ${f(r.windows[30])} · 60m ${f(r.windows[60])}${by10}`);
        }
        const spy = reaction.symbols.SPY;
        if (spy) L.push(`  <i>Base: ${esc(spy.baseFrom)}; ${spy.barsAfterRelease} SPY bars in the first hour.</i>`);
    }
    const expDir = expectedDirection(evt, verdict, { fedLean: snap?.fedLean, decision: actual.decision, favourite: detail.favourite });
    const actDir = reaction?.primary ? Math.sign(reaction.primary.pct) || null : null;
    if (expDir != null && actDir != null) L.push(`Usual reading said stocks ${expDir > 0 ? 'UP' : 'DOWN'}; ${reaction.primary.basis} went ${actDir > 0 ? 'UP' : 'DOWN'} → ${expDir === actDir ? '✅ matched' : '❌ did not match'}`);
    L.push('', '<i>2-year yield and VIX close are added tomorrow from FRED. Stored for the surprise study. Report only.</i>');
    return { data: { actual, verdict, detail, reaction, direction: { expected: expDir, actual: actDir }, graded: !!pre }, text: L.join('\n') };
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
        // release + 65 min, so the 60-minute window exists (jobs / CPI 9:35 AM ET, Fed 3:05 PM ET)
        const outcomeFrom = eventMinute(evt) + 65;
        if (m >= outcomeFrom && m < 16 * 60 + 30) await _outcome(evt, deps);
        if (m >= 16 * 60 + 10 && m < 20 * 60) await _close(evt, deps);
    }
    // Official daily 2-year yield + VIX close (FRED posts them the next business day): no message.
    for (const evt of _recentEvents(today, 10)) { await _dailies(evt, deps); await _followUps(evt, today, deps); }
}

function _recentEvents(today, days) {
    const out = [];
    const d = new Date(`${today}T12:00:00Z`);
    for (let i = 0; i <= days; i++) { out.push(...eventsOn(d.toISOString().slice(0, 10))); d.setUTCDate(d.getUTCDate() - 1); }
    return out;
}

const _dailyTried = new Map();
async function _dailies(evt, deps) {
    const key = `${evt.type}:${evt.date}:outcome`;
    const row = (await query(`SELECT data FROM macro_event_log WHERE key = $1`, [key])).rows[0];
    if (!row?.data || row.data.dailies) return;
    const last = _dailyTried.get(key) || 0;
    if (Date.now() - last < 60 * 60 * 1000 && !deps.noWait) return; // at most hourly
    _dailyTried.set(key, Date.now());
    try {
        const dgs2 = await fredDailyChange('DGS2', evt.date, deps);
        const vix = await fredDailyChange('VIXCLS', evt.date, deps);
        if (!dgs2 && !vix) return; // not published yet
        const dailies = { twoYearYield: dgs2 && { ...dgs2, changeBp: Math.round(dgs2.change * 100) }, vixClose: vix };
        await query(`UPDATE macro_event_log SET data = data || $2::jsonb WHERE key = $1`, [key, JSON.stringify({ dailies })]);
        logger.info('[MacroEvent] Dailies added', { key, dailies });
    } catch (err) {
        logger.warn('[MacroEvent] Dailies failed (retries)', { key, error: err.message });
    }
}

// 1- and 3-trading-day follow-ups from the release base (reactions can reverse): SPY + QQQ closes.
async function _dailyCloses(fromKey, deps) {
    if (deps.dailyCloses) return deps.dailyCloses(fromKey);
    const Alpaca = require('@alpacahq/alpaca-trade-api');
    const c = new Alpaca({ keyId: process.env.ALPACA_KEY_ID, secretKey: process.env.ALPACA_SECRET_KEY, paper: true });
    const end = new Date(`${fromKey}T12:00:00Z`); end.setUTCDate(end.getUTCDate() + 10);
    const r = await c.getMultiBarsV2(['SPY', 'QQQ'], { start: fromKey, end: end.toISOString().slice(0, 10), timeframe: '1Day', feed: 'iex' });
    const out = {};
    for (const sym of ['SPY', 'QQQ']) out[sym] = (r.get(sym) || []).map(b => ({ d: String(b.Timestamp).slice(0, 10), c: b.ClosePrice ?? b.c }));
    return out;
}
const _followTried = new Map();
async function _followUps(evt, today, deps) {
    const key = `${evt.type}:${evt.date}:outcome`;
    const row = (await query(`SELECT data FROM macro_event_log WHERE key = $1`, [key])).rows[0];
    if (!row?.data || row.data.followUp?.d3Done) return;
    const d1 = _nextTradingDay(evt.date), d3 = _nextTradingDay(_nextTradingDay(d1));
    if (!(today > d1 || (today === d1 && etMin(new Date()) >= 16 * 60 + 15) || deps.noWait)) return;
    const last = _followTried.get(key) || 0;
    if (Date.now() - last < 60 * 60 * 1000 && !deps.noWait) return;
    _followTried.set(key, Date.now());
    try {
        const closes = await _dailyCloses(evt.date, deps);
        const followUp = { ...(row.data.followUp || {}) };
        for (const sym of ['SPY', 'QQQ']) {
            const base = row.data.reaction?.symbols?.[sym]?.base;
            if (!(base > 0)) continue;
            const at = d => closes[sym]?.find(b => b.d === d)?.c;
            const c1 = at(d1), c3 = at(d3);
            followUp[sym] = { ...(followUp[sym] || {}),
                ...(c1 ? { d1: { date: d1, price: r2(c1), pct: r2((c1 / base - 1) * 100) } } : {}),
                ...(c3 ? { d3: { date: d3, price: r2(c3), pct: r2((c3 / base - 1) * 100) } } : {}) };
        }
        followUp.d3Done = !!followUp.SPY?.d3;
        await query(`UPDATE macro_event_log SET data = data || $2::jsonb WHERE key = $1`, [key, JSON.stringify({ followUp })]);
    } catch (err) {
        logger.warn('[MacroEvent] Follow-up failed (retries)', { key, error: err.message });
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
    const rx = await marketReaction(evt, deps, { close: true });
    const close = rx?.symbols?.SPY?.close;
    if (!close) return;
    const qqq = rx.symbols.QQQ?.close, vixy = rx.symbols.VIXY?.close;
    await _save(evt, 'close', { close: rx }, null);
    await query(`UPDATE macro_event_log SET data = data || $2::jsonb WHERE key = $1`, [`${evt.type}:${evt.date}:outcome`, JSON.stringify({ closeReaction: { SPY: close, QQQ: qqq || null, VIXY: vixy || null } })]);
    await _send(`📊 <b>${LABEL[evt.type]} ${evt.date}</b> — from the release to the close: SPY <b>${sign(close.pct, 2)}%</b>${qqq ? ` · QQQ ${sign(qqq.pct, 2)}%` : ''}${vixy ? ` · VIXY ${sign(vixy.pct, 2)}%` : ''} (verdict ${out.verdict || 'not graded'}; first reaction ${out.reaction?.primary ? sign(out.reaction.primary.pct, 2) + '% (' + out.reaction.primary.basis + ')' : 'n/a'})`,
        `${LABEL[evt.type]} close — ${evt.date}`, deps);
}

module.exports = {
    runTick, buildPreview, buildOutcome, officialActual, expectations, history, ensureTable,
    eventsOn, referenceMonth, kalshiCode, ladder, quantile, percentileOf, verdictFromPercentile, ratePathRead, trendBreak,
    symbolReaction, marketReaction, expectedDirection, fredDailyChange, liquidity,
};
