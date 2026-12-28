/**
 * Nightly Universe Scan Service
 *
 * Runs after market close (~5:00 PM ET) to score the full stock universe with AI.
 * Results are stored in `daily_universe_analysis` and read the next morning by
 * precomputedUniverseService for fast, full-coverage market-hours scanning.
 *
 * Why this matters:
 *   - Covers ALL tickers (including AMD, emerging names, IPOs via velocity)
 *   - Market-hours scan uses pre-scored list (~100 candidates) vs 300-500 live
 *   - 3-5× faster live scans with zero reduction in universe coverage
 *   - Full audit trail: every stock's score + exclusion reason is persisted
 */

const { query }              = require('../config/database');
const marketScreenerService  = require('./marketScreenerService');
const marketRegimeService    = require('./marketRegimeService');
const alertService           = require('./telegramAlertService');
const precomputedSvc         = require('./precomputedUniverseService');
const { analyzeStockWithAI, getVixLevel, getSkipReasonFamily, SKIP_REASONS } = require('./enhancedAITradingBot');

// This scan's own two codes, part of the same taxonomy as enhancedAITradingBot.js's
// SKIP_REASONS but not exported from there — these describe the _analyzeWithRetry
// wrapper's own state (never got an onSkip call at all, or every retry attempt
// threw), not anything analyzeStockWithAI itself observed.
const SCAN_SKIP_REASONS = Object.freeze({
    UNKNOWN:         'UNKNOWN',
    RETRY_EXHAUSTED: 'RETRY_EXHAUSTED',
    // A successful analysis came back, but something in this loop's OWN post-processing
    // (smoothing, upsert) threw — genuinely different from analyzeStockWithAI/
    // _analyzeWithRetry never producing a result at all.
    SCAN_LOOP_ERROR: 'SCAN_LOOP_ERROR',
});

// The full set of real taxonomy codes — analyzeStockWithAI's own (imported above) plus
// this scan's own three. Used to tell a real code apart from a legacy category LABEL
// (e.g. 'weak_signal', 'analysis_null') that getExclusionSummary can also return for
// pre-taxonomy rows — those aren't in this set, and getSkipReasonFamily's fallback
// default ('RELIABILITY') must never apply to them.
const _KNOWN_SKIP_CODES = new Set([...Object.values(SKIP_REASONS), ...Object.values(SCAN_SKIP_REASONS)]);

/**
 * Found 2026-09-27: getExclusionSummary started returning the new taxonomy's exact
 * codes the same night it shipped (2026-09-26), and this "high error rate" check's
 * old string match on just 'api_rate_limit'/'error' didn't recognize any of them —
 * every one fell through to the generic fallback, producing a real false-alarm
 * ("High error rate: 261 error failures" when most of it was ordinary
 * WEINSTEIN_STAGE_4/RISK_FLAG_HARD_SKIP filtering, not errors). DATA/SYSTEM/
 * RELIABILITY families are genuine provider/infrastructure problems worth flagging;
 * STRATEGY/RISK are the system correctly filtering candidates, not a failure — and
 * a legacy category label that isn't a real taxonomy code (e.g. 'weak_signal') must
 * never go through the family lookup at all, since its fallback default would
 * wrongly count completely normal HOLD/SELL scores as errors too.
 */
const _ERROR_LIKE_FAMILIES = new Set(['DATA', 'SYSTEM', 'RELIABILITY']);
function _isErrorLikeCategory(category) {
    return category === 'api_rate_limit' || category === 'error' ||
        (_KNOWN_SKIP_CODES.has(category) && _ERROR_LIKE_FAMILIES.has(getSkipReasonFamily(category)));
}

// One symbol at a time with a 10-second pause — ~6 stocks/min.
// 10s (not 6s) gives Yahoo Finance headroom after a day of heavy usage
// and prevents 429 rate-limit cascades that produce 12-hour null loops.
const BATCH_SIZE     = 1;
const BATCH_DELAY_MS = 10_000;

// ── Internet-outage pause (2026-12-05, owner-approved) ─────────────────────────────
// WiFi drops kept breaking the scan: 12-02 an outage (4:36–11:37 PM ET) turned 796 stocks
// into NO_QUOTE/ENOTFOUND failures that needed a manual rescan; 12-04 one hit right at the
// scan's start. Now each stock first checks that DNS works; if not, the scan pauses (checks
// every minute) and carries on with the SAME stock once the connection is back. A stock that
// fails for a data/system reason is re-checked the same way, and re-analyzed once if the
// internet was down. Scores are untouched — only when a stock gets analyzed changes.
// A direct DNS query (not the OS lookup) so a cached answer can't hide an outage.
const _net = {
    hosts: ['data.alpaca.markets', 'api.polygon.io'],
    pollMs: 60_000,
    maxWaitMs: 3 * 60 * 60 * 1000, // after 3h continue anyway (rows then fail as before)
    async isUp() {
        if (process.env.NODE_ENV === 'test') return true; // tests replace this function
        const resolver = new (require('dns').promises.Resolver)({ timeout: 3000, tries: 2 });
        for (const h of this.hosts) {
            try { await resolver.resolve4(h); return true; } catch (_) { /* try the next host */ }
        }
        return false;
    },
};

/** Returns at once when the internet is up; otherwise waits until it is (or maxWaitMs). */
async function _waitForNetwork(symbol) {
    if (await _net.isUp()) return true;
    const t0 = Date.now();
    console.warn(`[NightlyScan] Internet looks down at ${symbol} — pausing the scan until it's back (checking every ${_net.pollMs / 1000}s)`);
    while (Date.now() - t0 < _net.maxWaitMs) {
        await new Promise(r => setTimeout(r, _net.pollMs));
        if (await _net.isUp()) {
            console.log(`[NightlyScan] Internet back after ${((Date.now() - t0) / 60000).toFixed(1)} min — resuming at ${symbol}`);
            return true;
        }
    }
    console.warn(`[NightlyScan] Internet still down after ${_net.maxWaitMs / 60000} min — continuing anyway`);
    return false;
}

/** _analyzeWithRetry, but a stock is never marked failed just because the internet was down. */
async function _analyzeNetworkAware(symbol, vixLevel, regime) {
    await _waitForNetwork(symbol);
    let res = await _analyzeWithRetry(symbol, vixLevel, regime);
    if (!res.analysis) {
        const family = getSkipReasonFamily(res.code);
        if (family !== 'STRATEGY' && family !== 'RISK' && !(await _net.isUp())) {
            await _waitForNetwork(symbol);
            res = await _analyzeWithRetry(symbol, vixLevel, regime);
        }
    }
    return res;
}

let _scanRunning = false;
let _scanStartTime = null; // exposed via getScanStartTime() — see enhancedAIScheduler.js's runScanHealthCheck for why
// 2026-10-01: the actual analysis_date a run is writing under — set once per run (like
// _scanStartTime) but, unlike it, never reset to null on completion. The scheduler's
// trigger/health-check need to know which date a long-running scan is using even after
// isScanRunning() flips back to false (see enhancedAIScheduler.js's _effectiveScanDay —
// without this, a scan that starts at 4:15 PM ET and runs past midnight gets
// date-stamped under the evening it started, but the scheduler's own fresh _getETNow()
// call on the next tick already reads "tomorrow", permanently losing track of which
// date's rows to check and blocking the FOLLOWING evening's scan from starting until
// the calendar rolls over again — the exact bug that made this run near midnight every
// night instead of ~5 PM as intended).
let _lastScanTargetDate = null;

function _combineReason(code, detail) {
    return detail ? `${code} (${detail})` : code;
}

/**
 * Calls analyzeStockWithAI with retry on null result, 429 rate-limits, or any transient error.
 *
 * Retry schedule (maxRetries = 1 → up to 2 total attempts):
 *   null result  → wait 15s  (soft failure — data not ready yet)
 *   429 error    → wait 45s  (rate limit — needs longer cool-down)
 *   other error  → wait 15s  (transient — network blip, timeout, etc.)
 *
 * Kept at 1 retry (not 2) so rate-limited tickers fail fast (~15-45s) rather
 * than burning 90s per ticker and causing 12-hour null loops.
 *
 * Returns { analysis: null, code, detail, reason } once all retries are exhausted,
 * instead of a bare null — found 2026-09-25: every null case (a real fraud-risk
 * hard-skip, a genuine Weinstein-downtrend skip, a missing quote, and an actual
 * internal error) all collapsed into the identical generic "analyzeStockWithAI
 * returned null" exclusion_reason, with no way to tell them apart short of
 * re-running the analysis live with extra instrumentation — which is how
 * AVGO/GOOGL/NFLX were actually diagnosed that day. analyzeStockWithAI's own
 * onSkip callback now reports the real code + detail separately (2026-09-26,
 * extending the initial 2026-09-25 fix which combined them into one string);
 * `code` and `detail` are kept apart here too for storing in metadata, and
 * `reason` is the combined display string, kept for the exclusion_reason TEXT
 * column so existing readers of that field see no format change.
 */
async function _analyzeWithRetry(symbol, vixLevel, regime, maxRetries = 1, liveMode = false) {
    let lastCode = SCAN_SKIP_REASONS.UNKNOWN, lastDetail = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const result = await analyzeStockWithAI(symbol, vixLevel, null, regime, liveMode, (code, detail) => { lastCode = code; lastDetail = detail; });

            if (result != null) return { analysis: result, code: null, detail: null, reason: null }; // success

            // analyzeStockWithAI returned null — retry with a pause, but only when a retry could
            // change the answer. A downtrend (STRATEGY) or risk-flag (RISK) skip is decided from the
            // same data a second later; retrying it cost 15s + a full second analysis per stock
            // (12-02: ~50% of names in some ranges were Stage 4 once the 200-day SMA was fixed,
            // which pushed the scan from ~12s to ~21s per stock).
            const family = getSkipReasonFamily(lastCode);
            if (attempt < maxRetries && family !== 'STRATEGY' && family !== 'RISK') {
                const waitMs = 15_000;
                console.warn(`[NightlyScan] null result for ${symbol} (${_combineReason(lastCode, lastDetail)}) — retrying in ${waitMs / 1000}s (attempt ${attempt + 1}/${maxRetries})`);
                await new Promise(r => setTimeout(r, waitMs));
                continue;
            }
            return { analysis: null, code: lastCode, detail: lastDetail, reason: _combineReason(lastCode, lastDetail) }; // all retries exhausted

        } catch (err) {
            if (attempt >= maxRetries) {
                console.warn(`[NightlyScan] ${symbol} failed after ${maxRetries + 1} attempts: ${err.message}`);
                const detail = err.message.slice(0, 150);
                // convert to null so the loop continues rather than crashing the whole scan
                return { analysis: null, code: SCAN_SKIP_REASONS.RETRY_EXHAUSTED, detail, reason: _combineReason(SCAN_SKIP_REASONS.RETRY_EXHAUSTED, detail) };
            }

            const is429 = /429|too many requests/i.test(err.message || '');
            const waitMs = is429 ? 45_000 : 15_000;
            const label  = is429 ? '429 rate-limit' : `error (${err.message.slice(0, 60)})`;
            console.warn(`[NightlyScan] ${label} on ${symbol} — retrying in ${waitMs / 1000}s (attempt ${attempt + 1}/${maxRetries})`);
            await new Promise(r => setTimeout(r, waitMs));
        }
    }
    return { analysis: null, code: lastCode, detail: lastDetail, reason: _combineReason(lastCode, lastDetail) };
}

function _todayET() {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

function _isMarketHours() {
    const et = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
    const t  = et.getHours() * 60 + et.getMinutes();
    const d  = et.getDay();
    return d >= 1 && d <= 5 && t >= 9 * 60 + 30 && t < 16 * 60;
}

let _nonTradingSkipLogged = null;
/** Weekend or listed NYSE holiday, by today's ET date. */
function _isNonTradingDayET(now = new Date()) {
    const dow = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(now);
    return dow === 'Sat' || dow === 'Sun' || require('../utils/marketCalendar').isTradingHoliday(now);
}

function _etHourNow() {
    return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })).getHours();
}

function _addDaysToDateString(dateStr, delta) {
    const d = new Date(dateStr + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + delta);
    return d.toISOString().slice(0, 10);
}

/**
 * Derive recommendation label from a numeric score.
 * Must match the thresholds in analyzeStockWithAI (≥75=STRONG BUY, ≥65=BUY, ≤25=STRONG SELL, ≤35=SELL).
 */
function _deriveRecommendation(score) {
    if (score == null) return 'HOLD';
    if (score >= 75) return 'STRONG BUY';
    if (score >= 65) return 'BUY';
    if (score <= 25) return 'STRONG SELL';
    if (score <= 35) return 'SELL';
    return 'HOLD';
}

/**
 * Compute 3-day EMA of a raw daily score using the two most recent prior days.
 * Weights: today 50%, yesterday 30%, day-before-yesterday 20%.
 * Returns rawScore unchanged when there is no prior history (new stock).
 * Logs a warning when the smoothed score moves >15 points from yesterday.
 */
async function _computeSmoothedScore(symbol, rawScore, today) {
    if (rawScore == null) return rawScore;
    try {
        const res = await query(
            `SELECT ai_score
             FROM daily_universe_analysis
             WHERE symbol = $1
               AND analysis_date >= $2::date - INTERVAL '3 days'
               AND analysis_date <  $2::date
               AND ai_score IS NOT NULL
             ORDER BY analysis_date DESC
             LIMIT 2`,
            [symbol, today]
        );
        if (res.rows.length === 0) return rawScore; // no history — use raw as-is

        // ai_score in the DB is already the smoothed value from prior days
        const prev1 = parseFloat(res.rows[0].ai_score);
        const prev2 = res.rows.length > 1 ? parseFloat(res.rows[1].ai_score) : prev1;

        const smoothed = Math.round(rawScore * 0.5 + prev1 * 0.3 + prev2 * 0.2);

        const delta = smoothed - prev1;
        if (Math.abs(delta) > 15) {
            console.warn(
                `[NightlyScan] Score spike: ${symbol} raw=${rawScore} smoothed=${smoothed} prev=${prev1} (Δ${delta > 0 ? '+' : ''}${delta}) — manual review advised`
            );
        }
        return smoothed;
    } catch (_) {
        return rawScore; // fail-safe: never crash the scan over smoothing
    }
}

/**
 * Quality tier from market cap. Found 2026-09-05: daily_universe_analysis.tier
 * defaults to 3 in the schema and NEITHER write path in this file (nor
 * rescanSymbol's) ever set it explicitly — every single row in the table (2,894
 * checked across 7 days) was tier 3, mega-caps and speculative movers alike.
 * The live opportunity-ranking sort (enhancedAITradingBot.js) uses tier as its
 * primary key expecting it to mean something; with every row tied at 3 that
 * comparison was always a no-op, silently degrading to score-only ordering.
 * Not the demonstrated root cause of DELL going unbought (that trail went
 * cold — no rejection or buy-attempt log for DELL turned up at all, meaning it
 * likely never reached a live account's candidate list that day, for a reason
 * this investigation couldn't pin down further), but it's a real, separate gap:
 * the sort fix has nothing to differentiate on without this.
 */
function _computeTier(marketCap) {
    const cap = Number(marketCap) || 0;
    if (cap >= 200_000_000_000) return 1; // mega-cap
    if (cap >= 10_000_000_000)  return 2; // large-cap
    return 3;                              // everything else (unchanged default)
}

/**
 * Upserts one analysis row into daily_universe_analysis.
 *
 * skipInfo ({ code, detail }, optional) — added 2026-09-26 alongside the
 * code/detail split in analyzeStockWithAI's onSkip. exclusion_reason stays the
 * existing combined display string (no format change for existing readers of
 * that column); when there's no successful analysis, skipInfo's code/detail
 * are additionally stored as their own metadata fields so a report can group
 * by the stable code without re-parsing exclusion_reason's free text.
 */
// Stale-ticker guard. Measured against the NEWEST bar in daily_bars, not today's date, so a
// missed EOD ingestion (every symbol a few days old) can never mark the whole universe stale.
const STALE_BAR_DAYS = 7; // calendar days; covers a long holiday weekend
async function findStaleSymbols(symbols) {
    const stale = new Map();
    if (!symbols || symbols.length === 0) return { stale, newest: null };
    const nr = await query(`SELECT MAX(timestamp)::date::text AS newest FROM daily_bars WHERE timestamp > NOW() - INTERVAL '30 days'`);
    const newest = nr.rows[0]?.newest;
    if (!newest) return { stale, newest: null }; // table itself stale/empty: don't judge anyone
    const r = await query(
        `SELECT s.symbol, (SELECT MAX(b.timestamp)::date::text FROM daily_bars b
                            WHERE b.symbol = s.symbol AND b.timestamp > $2::date - INTERVAL '400 days') AS last
         FROM unnest($1::text[]) AS s(symbol)`, [symbols, newest]);
    for (const row of r.rows) {
        if (!row.last || isStale(row.last, newest)) stale.set(row.symbol, row.last);
    }
    return { stale, newest };
}
function isStale(lastDate, newestDate) {
    if (!lastDate) return true;
    const days = (Date.parse(newestDate + 'T00:00:00Z') - Date.parse(lastDate + 'T00:00:00Z')) / 86400000;
    return days > STALE_BAR_DAYS;
}

async function _upsert(symbol, date, analysis, passedPrescreen, exclusionReason, skipInfo = null) {
    const tier = _computeTier(analysis?.marketCap);
    const metadata = analysis ? analysis : (skipInfo ? { skipCode: skipInfo.code, skipDetail: skipInfo.detail } : {});
    await query(
        `INSERT INTO daily_universe_analysis
             (symbol, analysis_date, ai_score, recommendation, setup_family,
              sector, market_cap, passed_prescreen, exclusion_reason, metadata, tier)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (symbol, analysis_date) DO UPDATE SET
             ai_score         = COALESCE(EXCLUDED.ai_score, daily_universe_analysis.ai_score),
             recommendation   = COALESCE(EXCLUDED.recommendation, daily_universe_analysis.recommendation),
             setup_family     = COALESCE(EXCLUDED.setup_family, daily_universe_analysis.setup_family),
             sector           = COALESCE(EXCLUDED.sector, daily_universe_analysis.sector),
             market_cap       = COALESCE(EXCLUDED.market_cap, daily_universe_analysis.market_cap),
             passed_prescreen = CASE WHEN EXCLUDED.ai_score IS NOT NULL THEN EXCLUDED.passed_prescreen ELSE daily_universe_analysis.passed_prescreen END,
             exclusion_reason = CASE WHEN EXCLUDED.ai_score IS NOT NULL THEN EXCLUDED.exclusion_reason ELSE daily_universe_analysis.exclusion_reason END,
             metadata         = CASE WHEN EXCLUDED.ai_score IS NOT NULL THEN EXCLUDED.metadata ELSE daily_universe_analysis.metadata END,
             tier             = CASE WHEN EXCLUDED.ai_score IS NOT NULL THEN EXCLUDED.tier ELSE daily_universe_analysis.tier END,
             updated_at       = NOW()`,
        [
            symbol,
            date,
            analysis?.aiScore    ?? null,
            analysis?.recommendation ?? null,
            analysis?.setupFamily ?? null,
            analysis?.sector      ?? null,
            analysis?.realMarketCap || analysis?.marketCap || null, // display value; tier stays on scoring cap
            passedPrescreen,
            exclusionReason,
            JSON.stringify(metadata),
            tier
        ]
    );
}

/**
 * Returns true while a scan is running — used by the scheduler to avoid double-launches.
 */
function isScanRunning() { return _scanRunning; }
function getScanStartTime() { return _scanStartTime; }
function getScanTargetDate() { return _lastScanTargetDate; }

/**
 * Main entry point — call from scheduler or standalone script.
 * Safe to call concurrently: skips if a scan is already in progress.
 *
 * @param {{ missingOnly?: boolean, scanDate?: string }} opts
 *   missingOnly=true  → skip symbols already stored for the scan date (resume after crash)
 *   missingOnly=false → full scan of entire universe (default)
 *   scanDate='YYYY-MM-DD' → finish THAT evening's scan (rows, done-set and HERMES list all
 *     use this date). Callers that resume the previous evening's scan after midnight must
 *     pass it; without it the run uses today's ET date.
 * @returns {{ analyzed, passed, filtered, failed, date, elapsedMin }}
 */
async function runNightlyUniverseScan(opts = {}) {
    if (_scanRunning) {
        console.log('[NightlyScan] Scan already in progress — skipping duplicate trigger');
        return null;
    }

    // Never START a scan on a weekend or NYSE holiday (2026-11-26). Several launchers check only
    // Mon–Fri, so Thanksgiving launched a full scan at 4:15 PM ET: ~10 h of PC time + Gemini
    // re-scoring Wednesday's prices, stamped with the holiday date — and every reader that takes
    // raw MAX(analysis_date) (options bot, morning briefing, pages) would then read that partial
    // holiday scan on Friday. A run already in progress across midnight is unaffected; the next
    // trading morning's catch-up scan covers anything left unfinished.
    if (_isNonTradingDayET()) {
        const d = _todayET();
        if (_nonTradingSkipLogged !== d) {
            console.log(`[NightlyScan] ${d} is a weekend/market holiday — not starting a scan`);
            _nonTradingSkipLogged = d;
        }
        return null;
    }

    // Refuse to run during market hours — would compete with live trading for API quota
    if (_isMarketHours()) {
        console.log('[NightlyScan] Market is open — nightly scan deferred until after close');
        return null;
    }

    _scanRunning = true;
    const startTime = Date.now();
    _scanStartTime = startTime;
    // 2026-12-09: a Windows Update reboot at 03:29 CT killed Dec 8's scan 2,608/~2,618 done.
    // The trigger resumed "Dec 8" but this function used _todayET() (Dec 9): 0 done rows, no
    // HERMES list for Dec 9 -> 3 h HERMES rebuild + a full 3,085-symbol rescan that ran 14 h
    // into the trading day. Resumes now pass the date they are finishing.
    const _validScanDate = typeof opts.scanDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.scanDate);
    const today     = _validScanDate ? opts.scanDate : _todayET();
    // A run launched in the 00:00-09:25 ET early-morning segment is always finishing the
    // PREVIOUS evening's delayed work (the scheduler's 4:15 PM-midnight window that
    // overran past midnight), not starting a fresh one for today — even though its rows
    // are correctly stamped with today's date below (analysis_date must stay "today" for
    // the downstream candidate loader's "most recent scan <= today" lookup to work).
    // _lastScanTargetDate exists purely so enhancedAIScheduler.js's trigger can tell which
    // evening's obligation this run satisfies, so that evening's completion doesn't
    // incorrectly block TODAY's own 4:15 PM launch later tonight.
    _lastScanTargetDate = _validScanDate ? today
        : (_etHourNow() < 16 ? _addDaysToDateString(today, -1) : today);

    console.log(`[NightlyScan] ── ${opts.missingOnly ? 'Resuming' : 'Starting'} nightly universe scan for ${today} ──`);

    let analyzed = 0, passed = 0, filtered = 0, failed = 0;

    try {
        // Full market universe via getStockUniverse() — HERMES-filtered by real market cap
        // (≥$2B) and volume (≥300K avg) across the whole ~13,000-symbol Alpaca-tradable
        // pool, capped to the best HERMES_MAX_STOCKS by tier+relative-strength. Switched
        // from the hand-curated static list (getStockOnlySymbolList) on 2026-08-25 — that
        // list required someone to notice and manually add every individual company (RIG,
        // CBRS, and the other 2026-08-24/25 gap-hunting sessions found dozens missing this
        // way), when the actual reason it existed — getStockUniverse() flooding Yahoo's
        // rate limit before AI analysis even started — no longer applies after this
        // session's fixes (Polygon-first quotes, the cache-stampede fix, and excluding the
        // bulk DB-driven tier from the per-symbol earnings check). A cold getStockUniverse()
        // build now takes ~20-30 min (validated live), and it's shared/cached 24h across
        // every other caller (istPipelineScheduler ticks it every 60s all day), so in
        // practice this scan usually rides an already-warm cache instead of paying that
        // cost itself. The AI-analysis loop below is completely unchanged — same pacing
        // (BATCH_SIZE=1, 10s delay), same per-symbol cost — only the candidate SOURCE
        // changed, and the result stays bounded by HERMES_MAX_STOCKS either way, so this
        // does not turn into an unbounded flood of the ~13,000 raw pool.
        const _timeout = (p, ms, fallback) =>
            Promise.race([p, new Promise(r => setTimeout(() => r(fallback), ms))]);

        // getStockUniverse() itself now has per-call timeouts on its own internal Yahoo
        // calls (fixed 2026-08-26, see marketScreenerService.js's _withTimeout), but this
        // outer safety net stays too: it's the only thing standing between one unforeseen
        // unbounded await anywhere in that build chain and a repeat of the 2026-08-26
        // incident, where a single hung yahooFinance.quote() call — unbounded here — froze
        // this Promise.all forever, taking the nightly scan AND every other
        // getStockUniverse() caller (istPipelineScheduler's HERMES stage included, via the
        // shared _buildingPromise) down with it for 5h45m with zero error/crash logged.
        //
        // IMPORTANT: this was first shipped at 20 min and had to be corrected same night —
        // a real (non-hung) pass over the full ~13,000-symbol pool legitimately takes well
        // over an hour even with the per-call timeouts in place (batches of 10, 2s between
        // batches, individual calls that can each legitimately take up to 15s). 20 min fired
        // on every healthy build, aborted it, reset _scanRunning, and let the next 5-min
        // scheduler tick immediately retry against the SAME still-in-flight shared
        // _buildingPromise — an infinite "abort at 20min, retry, abort at 20min" loop that
        // never let missingOnly resume mode make any real progress (repeatedly observed
        // live: '+0 analyzed ... 0.0min' followed by the same 'Resuming (43 done...)'
        // checkpoint, over and over). 3h is comfortably above the realistic worst case and
        // this now only exists as a true last-resort backstop, not a normal-operation bound.
        // Same-day resume shortcut — added 2026-09-08. A restart mid-scan wipes
        // getStockUniverse()'s in-memory cache (cachedStockUniverse/lastScreenTime
        // live in marketScreenerService's module scope), so every resume was forcing
        // the FULL ~13,000-symbol pool back through HERMES's quote-fetch/filter loop
        // just to get back the same candidate list it already had. A large chunk of
        // Alpaca's "active" pool is functionally dead (delisted-in-practice legacy
        // tickers, SPAC units/warrants Alpaca still marks tradable), and every one of
        // those cascades through Alpaca→Polygon→Yahoo before failing — confirmed live
        // this same night: that flood kept tripping the shared Yahoo circuit breaker,
        // which blocks every OTHER Yahoo-dependent call process-wide for 60s at a
        // time, stalling this scan's own next symbol for a full hour across two
        // restarts with zero progress. If HERMES already finished building today's
        // pool (marked via hermes_build_status), skip straight to that list instead.
        let fullUniverse;
        const completedSymbols = await marketScreenerService.getCompletedHermesSymbols(today).catch(() => null);
        let vixLevel, regime;
        if (completedSymbols && completedSymbols.length > 0) {
            console.log(`[NightlyScan] HERMES build already completed today (${completedSymbols.length} qualified symbols) — resuming from hermes_symbol_log, skipping a full rebuild`);
            fullUniverse = completedSymbols.filter(s => s.tier !== 1).map(s => ({ symbol: s.symbol, isETF: false }));
            [vixLevel, regime] = await Promise.all([
                _timeout(getVixLevel(), 30000, 20),
                _timeout(marketRegimeService.getMarketRegime(), 15000, null)
            ]);
        } else {
            [fullUniverse, vixLevel, regime] = await Promise.all([
                _timeout(marketScreenerService.getStockUniverse(), 3 * 60 * 60 * 1000, []),
                _timeout(getVixLevel(), 30000, 20),                          // fallback VIX=20 (neutral) if every source hangs
                _timeout(marketRegimeService.getMarketRegime(), 15000, null) // fallback regime=null → NEUTRAL
            ]);
            // getStockUniverse() returns only the top HERMES_MAX_STOCKS (1000), while the resume
            // path above scans every qualified symbol (~2,750). Found 2026-10-30: restarts killed
            // the daytime build, the scan built it itself, and covered 978 symbols instead of
            // ~2,750. Scan the full qualified list here too. The build writes its completion
            // marker without awaiting it, so give it a few seconds.
            if (fullUniverse.length > 0) {
                let gotOwnList = false;
                for (let i = 0; i < 5; i++) {
                    const all = await marketScreenerService.getCompletedHermesSymbols(today).catch(() => null);
                    if (all && all.length > fullUniverse.length) {
                        console.log(`[NightlyScan] Fresh HERMES build: scanning all ${all.length} qualified symbols, not just the top ${fullUniverse.length}`);
                        fullUniverse = all.filter(s => s.tier !== 1).map(s => ({ symbol: s.symbol, isETF: false }));
                        gotOwnList = true;
                        break;
                    }
                    await new Promise(r => setTimeout(r, 2000));
                }
                // No build for this date at all. 2026-12-10: an evening restart rebuilt HERMES
                // under Dec 9's date, its 24h in-memory copy (top 1000) suppressed Dec 10's own
                // build, and the scan covered 978 of ~3,243 — then the trigger relaunched every
                // 5 min finding nothing left. Scan the latest weekday build's full list instead.
                if (!gotOwnList) {
                    const latest = await marketScreenerService.getLatestHermesSymbols(today).catch(() => null);
                    if (latest && latest.symbols.length > fullUniverse.length) {
                        console.log(`[NightlyScan] No HERMES build for ${today}: scanning all ${latest.symbols.length} qualified symbols from the ${latest.date} build, not just the cached top ${fullUniverse.length}`);
                        fullUniverse = latest.symbols.filter(s => s.tier !== 1).map(s => ({ symbol: s.symbol, isETF: false }));
                    }
                }
            }
        }
        if (fullUniverse.length === 0) {
            const elapsedMin = ((Date.now() - startTime) / 60000).toFixed(1);
            console.error(`[NightlyScan] getStockUniverse() timed out after 3h — aborting this run rather than scanning an empty universe (elapsed ${elapsedMin}min)`);
            return { analyzed: 0, passed: 0, filtered: 0, failed: 0, date: today, elapsedMin, error: 'universe_timeout' };
        }
        // ETFs excluded — analyzeStockWithAI returns null for them (no earnings/fundamentals)
        const symbolList = fullUniverse.filter(s => !s.isETF).map(s => s.symbol);

        let symbols = symbolList;

        // missingOnly mode: skip symbols already stored for today so retries are cheap
        //
        // Was `AND ai_score IS NOT NULL` — only treated a *successful* score as "done",
        // so a symbol that fails permanently (delisted, no data, etc.) never leaves the
        // remaining set. Found 2026-08-26: 17 symbols failed the main run, and the
        // automatic 5-min scheduler trigger (runNightlyScanTrigger in
        // enhancedAIScheduler.js) then re-attempted those same 17 forever — each attempt
        // ~9min (retry-with-backoff), no error, no progress, indefinitely across the whole
        // day, since the completion threshold check has the identical bug (fixed alongside
        // this one). Each symbol already gets 2 in-call attempts with backoff via
        // _analyzeWithRetry before its row is written, so "row exists at all" is a
        // reasonable stopping point for the *automatic* trigger — a deliberate one-time
        // retry later is still available via rescanFailedSymbols()/rescanFailedNightlySymbols.js.
        if (opts.missingOnly) {
            try {
                const doneRes = await query(
                    `SELECT symbol FROM daily_universe_analysis WHERE analysis_date = $1::date`,
                    [today]
                );
                const doneSet = new Set(doneRes.rows.map(r => r.symbol));
                const before  = symbols.length;
                symbols = symbols.filter(s => !doneSet.has(s));
                console.log(`[NightlyScan] Resume mode: ${doneSet.size} already done, ${symbols.length} remaining of ${before}`);
                if (symbols.length === 0) {
                    console.log('[NightlyScan] All symbols already analyzed — nothing to do');
                    return { analyzed: 0, passed: 0, filtered: 0, failed: 0, date: today, elapsedMin: '0.0' };
                }
            } catch (e) {
                console.warn('[NightlyScan] Could not load done-set, scanning full universe:', e.message);
            }
        }

        // Stale-ticker guard (2026-12-26): a delisted/acquired/halted stock keeps its last
        // daily bars, and scoring those frozen bars produced STRONG BUYs (KVUE 94 on bars
        // ending 10-29; 48 of 3,111 symbols on the 12-24 scan, 5 scored 80+).
        try {
            const { stale, newest } = await findStaleSymbols(symbols);
            if (stale.size > 0) {
                for (const [sym, last] of stale) {
                    await _upsert(sym, today, null, false,
                        `stale price data: last daily bar ${last || 'none'} (newest in table ${newest})`,
                        { code: SKIP_REASONS.STALE_PRICE_DATA, detail: `last bar ${last || 'none'}` }).catch(() => {});
                }
                symbols = symbols.filter(s => !stale.has(s));
                console.log(`[NightlyScan] Stale-ticker guard: skipped ${stale.size} symbols with no daily bar for ${STALE_BAR_DAYS}+ days (newest bar ${newest})`);
            }
        } catch (e) {
            console.warn('[NightlyScan] Stale-ticker guard unavailable, scanning without it:', e.message);
        }

        // Untradable guard (2026-12-28): Alpaca's asset list says the stock can't be traded
        // (inactive/delisted/acquired). BEPC scored 100 while inactive; the 12-24 scan held 63 such
        // symbols, 6 of them 80+. Symbols missing from the list are kept (no evidence either way).
        try {
            const r = await query(
                `SELECT symbol FROM asset_universe
                 WHERE symbol = ANY($1::text[]) AND NOT (tradable AND status = 'active')`, [symbols]);
            if (r.rows.length > 0) {
                const dead = new Set(r.rows.map(x => x.symbol));
                for (const sym of dead) {
                    await _upsert(sym, today, null, false, 'not tradable at Alpaca (inactive, delisted or acquired)',
                        { code: SKIP_REASONS.NOT_TRADABLE, detail: 'Alpaca asset inactive or not tradable' }).catch(() => {});
                }
                symbols = symbols.filter(s => !dead.has(s));
                console.log(`[NightlyScan] Untradable guard: skipped ${dead.size} symbols Alpaca no longer trades`);
            }
        } catch (e) {
            console.warn('[NightlyScan] Untradable guard unavailable, scanning without it:', e.message);
        }

        // Wrap as minimal objects so the rest of the loop only needs symbol strings
        const universe = symbols.map(sym => ({ symbol: sym }));

        console.log(`[NightlyScan] Universe: ${universe.length} symbols | VIX: ${typeof vixLevel === 'number' ? vixLevel.toFixed(1) : 'n/a'} | Regime: ${regime?.regime || 'NEUTRAL'}`);

        // Pre-load known symbols (last 14 days) for new-ticker detection
        let knownSymbols = new Set();
        try {
            const knownRes = await query(
                `SELECT DISTINCT symbol FROM daily_universe_analysis
                 WHERE analysis_date >= CURRENT_DATE - INTERVAL '14 days'
                   AND analysis_date < $1::date`,
                [today]
            );
            knownSymbols = new Set(knownRes.rows.map(r => r.symbol));
        } catch (_) {}

        const newTickers = [];

        for (let i = 0; i < universe.length; i += BATCH_SIZE) {
            const batch = universe.slice(i, i + BATCH_SIZE);

            await Promise.allSettled(
                batch.map(async stock => {
                    const isNewTicker = !knownSymbols.has(stock.symbol);
                    if (isNewTicker) newTickers.push(stock.symbol);

                    try {
                        const { analysis, reason, code, detail } = await _analyzeNetworkAware(stock.symbol, vixLevel, regime);

                        if (!analysis) {
                            await _upsert(stock.symbol, today, null, false, reason || 'analyzeStockWithAI returned null', { code, detail });
                            failed++;
                            return;
                        }

                        // Attach new-ticker flag so the market-hours loader can highlight it
                        if (isNewTicker) {
                            analysis.isNewTicker = true;
                        }

                        // Apply 3-day EMA smoothing to kill single-day whipsaws.
                        // Raw score is preserved in analysis.rawScore (written to metadata).
                        // Smoothed score replaces ai_score and is used for ranking + prescreen.
                        const rawScore = analysis.aiScore;
                        const smoothedScore = await _computeSmoothedScore(stock.symbol, rawScore, today);
                        if (smoothedScore !== rawScore) {
                            analysis.rawScore      = rawScore;
                            analysis.aiScore       = smoothedScore;
                            analysis.recommendation = _deriveRecommendation(smoothedScore);
                        }

                        // Pre-screen: accept STRONG BUY or BUY above an absolute floor.
                        // The live scan applies the user's minBuyScore; overnight we use a
                        // lower floor (70) so borderline candidates aren't lost prematurely.
                        const passedPrescreen =
                            (analysis.recommendation === 'STRONG BUY' || analysis.recommendation === 'BUY') &&
                            analysis.aiScore >= 70;

                        const exclusionReason = passedPrescreen
                            ? null
                            : `${analysis.recommendation} / score ${analysis.aiScore}${rawScore !== smoothedScore ? ` (raw ${rawScore})` : ''}`;

                        await _upsert(stock.symbol, today, analysis, passedPrescreen, exclusionReason);

                        if (passedPrescreen) { passed++; } else { filtered++; }
                        analyzed++;
                    } catch (err) {
                        const detail = (err.message || 'unknown error').slice(0, 200);
                        await _upsert(stock.symbol, today, null, false, detail, { code: SCAN_SKIP_REASONS.SCAN_LOOP_ERROR, detail }).catch(() => {});
                        failed++;
                    }
                })
            );

            // Throttle between batches
            if (i + BATCH_SIZE < universe.length) {
                await new Promise(r => setTimeout(r, BATCH_DELAY_MS));
            }

            // Progress every 50 symbols
            const done = Math.min(i + BATCH_SIZE, universe.length);
            if (done % 50 === 0 || done === universe.length) {
                console.log(`[NightlyScan] ${done}/${universe.length} | passed: ${passed} | filtered: ${filtered} | failed: ${failed}`);
            }
        }

        const elapsedMin = ((Date.now() - startTime) / 60_000).toFixed(1);

        // ── New ticker report ────────────────────────────────────────────────────
        if (newTickers.length > 0) {
            console.log(`[NightlyScan] 🆕 New tickers (${newTickers.length}): ${newTickers.slice(0, 20).join(', ')}${newTickers.length > 20 ? '...' : ''}`);
        }

        // ── Exclusion reason summary ─────────────────────────────────────────────
        const exclusionSummary = await precomputedSvc.getExclusionSummary(today);
        if (exclusionSummary.length > 0) {
            console.log('[NightlyScan] Exclusion breakdown:',
                exclusionSummary.map(r => `${r.category}: ${r.count}`).join(' | ')
            );
            // Flag if high error rate — likely a data provider issue.
            const errorCount = exclusionSummary.filter(r => _isErrorLikeCategory(r.category)).reduce((s, r) => s + r.count, 0);
            if (errorCount > universe.length * 0.10) {
                console.warn(`[NightlyScan] ⚠️ High error rate: ${errorCount} data/system/reliability failures`);
            }
        }

        // ── Coverage failure alert — Telegram if <85% coverage or >15% errors ───
        const coverageRate = universe.length > 0 ? analyzed / universe.length : 1;
        const failureRate  = universe.length > 0 ? failed  / universe.length : 0;
        if (coverageRate < 0.85 || failureRate > 0.15) {
            try {
                await alertService.alertNightlyScanFailure({
                    analyzed, universe: universe.length, failed,
                    reason: failureRate > 0.15 ? 'High error rate — check data provider' : 'Low coverage'
                });
            } catch (_) {}
        }

        // ── Weekly drift check (Mondays only — avoids noisy daily runs) ──────────
        const etDay = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })).getDay();
        if (etDay === 1) { // Monday
            const drift = await precomputedSvc.checkPrescreenDrift(7);
            if (drift) {
                console.log(`[NightlyScan] 📊 7-day drift: ${drift.prescreenCount} prescreened → ${drift.boughtCount} bought (${drift.conversionRate}%) | of those, ${drift.closedCount} closed so far — win rate: ${drift.winRate}% | avg P&L: $${drift.avgPnl}`);
                if (drift.conversionRate < 5 && drift.prescreenCount > 20) {
                    console.warn('[NightlyScan] ⚠️ Low conversion rate — prescreen threshold may be too strict or regime blocking entries');
                }
                if (drift.winRate < 40 && drift.closedCount >= 5) {
                    console.warn('[NightlyScan] ⚠️ Low win rate on prescreened stocks — consider raising ai_score threshold');
                }
            }
        }

        console.log(`[NightlyScan] ── Complete in ${elapsedMin} min | analyzed: ${analyzed} | passed: ${passed} | filtered: ${filtered} | failed: ${failed} | new: ${newTickers.length} ──`);

        // ── Score decay monitor ──────────────────────────────────────────────────
        // For every user with open holdings, look up today's nightly score.
        // If a position's score fell below 60, send a Telegram alert to review/exit.
        setImmediate(async () => {
            try {
                const usersRes = await query(
                    `SELECT id FROM users WHERE ai_trading_enabled = true AND telegram_chat_id IS NOT NULL`
                );
                for (const u of usersRes.rows) {
                    const holdingsRes = await query(
                        `SELECT h.symbol, h.average_price, h.gain_loss_percent
                         FROM holdings h
                         WHERE h.user_id = $1 AND h.quantity > 0`,
                        [u.id]
                    );
                    if (holdingsRes.rows.length === 0) continue;

                    const symbols = holdingsRes.rows.map(h => h.symbol);
                    const scoresRes = await query(
                        `SELECT symbol, ai_score, recommendation
                         FROM daily_universe_analysis
                         WHERE analysis_date = $1 AND symbol = ANY($2)`,
                        [today, symbols]
                    );
                    const scoreMap = {};
                    for (const r of scoresRes.rows) scoreMap[r.symbol] = r;

                    const decayed = [];
                    for (const h of holdingsRes.rows) {
                        const scan = scoreMap[h.symbol];
                        if (scan && scan.ai_score !== null && scan.ai_score < 60) {
                            decayed.push({
                                symbol: h.symbol,
                                score: scan.ai_score,
                                rec: scan.recommendation,
                                glPct: parseFloat(h.gain_loss_percent || 0).toFixed(1)
                            });
                        }
                    }

                    if (decayed.length > 0) {
                        const lines = decayed.map(d =>
                            `  • ${d.symbol}: score ${d.score} (${d.rec}) | P&L ${d.glPct >= 0 ? '+' : ''}${d.glPct}%`
                        );
                        const msg = [
                            '⚠️ *SCORE DECAY ALERT*',
                            '',
                            'The following open positions scored below 60 in tonight\'s scan.',
                            'Review these for tightened stop or early exit:',
                            '',
                            ...lines,
                            '',
                            '_Sent by PANTHEON nightly scan_'
                        ].join('\n');
                        await alertService.sendMessage(u.id, msg);
                        console.log(`[NightlyScan] Score decay alert sent for user ${u.id}: ${decayed.map(d => d.symbol).join(', ')}`);
                    }
                }
            } catch (err) {
                console.warn('[NightlyScan] Score decay monitor failed (non-fatal):', err.message);
            }
        });

        // ── Background bar backfill ───────────────────────────────────────────────
        // Store OHLCV bars for every analyzed symbol so future scans and backtests
        // are served entirely from local daily_bars (zero Yahoo calls for history).
        // Runs after scan returns — never blocks the scan completion signal.
        setImmediate(async () => {
            try {
                const dailyBarsService = require('./dailyBarsService');
                // Only backfill symbols missing recent data (cutoff: 3 calendar days)
                const cutoff = new Date(Date.now() - 3 * 86400000);
                const freshRes = await query(
                    `SELECT DISTINCT symbol FROM daily_bars WHERE timestamp > $1`,
                    [cutoff]
                );
                const alreadyFresh = new Set(freshRes.rows.map(r => r.symbol));
                const toBackfill   = universe
                    .map(s => s.symbol)
                    .filter(s => !alreadyFresh.has(s));

                if (toBackfill.length > 0) {
                    console.log(`[NightlyScan] Queueing bar backfill for ${toBackfill.length} symbols`);
                    // 365 days of history — feeds the full 200-day SMA window
                    await dailyBarsService.backfillSymbols(toBackfill, 365, 400);
                    console.log(`[NightlyScan] Bar backfill complete`);
                } else {
                    console.log(`[NightlyScan] Bar cache up-to-date — no backfill needed`);
                }
            } catch (err) {
                console.warn('[NightlyScan] Bar backfill failed (non-fatal):', err.message);
            }
        });

        return { analyzed, passed, filtered, failed, newTickers, date: today, elapsedMin };

    } catch (err) {
        console.error('[NightlyScan] Fatal error:', err.message);
        // Fatal error alert
        try {
            await alertService.alertNightlyScanFailure({
                analyzed, universe: 0, failed, reason: `Fatal: ${err.message.slice(0, 100)}`
            });
        } catch (_) {}
        return { analyzed, passed, filtered, failed, date: today, error: err.message };
    } finally {
        _scanRunning = false;
        _scanStartTime = null;
    }
}

/**
 * Rescan a single symbol during market hours (news-triggered).
 * Unlike runNightlyUniverseScan, this is allowed during market hours.
 *
 * @param {string} symbol
 * @param {string} reason  — short description of why rescan was triggered
 * @returns {{ symbol, changed, prevRec, newRec, newScore, error }}
 */
async function rescanSymbol(symbol, reason = 'news') {
    const today = _todayET();
    try {
        const vixLevel = await getVixLevel().catch(() => 20);
        // liveMode: this runs during market hours, so use the fast model on the live
        // queue — the 27B here loaded 18 GB mid-session and timed out (JPM, 2026-11-02).
        const { analysis, reason: skipReason } = await _analyzeWithRetry(symbol, vixLevel, null, 1, true);
        if (!analysis) return { symbol, changed: false, reason: skipReason || 'no_analysis' };

        // Read previous recommendation before overwriting
        const prev = await query(
            `SELECT recommendation, ai_score FROM daily_universe_analysis
             WHERE symbol = $1 AND analysis_date = $2`,
            [symbol, today]
        );
        const prevRec   = prev.rows[0]?.recommendation ?? null;
        const prevScore = parseFloat(prev.rows[0]?.ai_score) ?? null;

        // Merge rescan metadata so existing nightly fields are preserved
        const rescanMeta = {
            rescanAt:          new Date().toISOString(),
            rescanReason:      reason.slice(0, 120),
            prevRecommendation: prevRec,
            prevScore
        };
        await query(
            `INSERT INTO daily_universe_analysis
                 (symbol, analysis_date, ai_score, recommendation, setup_family,
                  sector, market_cap, passed_prescreen, metadata, tier)
             VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8::jsonb,$9)
             ON CONFLICT (symbol, analysis_date) DO UPDATE SET
                 ai_score       = EXCLUDED.ai_score,
                 recommendation = EXCLUDED.recommendation,
                 setup_family   = EXCLUDED.setup_family,
                 sector         = EXCLUDED.sector,
                 market_cap     = EXCLUDED.market_cap,
                 passed_prescreen = true,
                 metadata       = COALESCE(daily_universe_analysis.metadata, '{}') || EXCLUDED.metadata,
                 tier           = EXCLUDED.tier,
                 updated_at     = NOW()`,
            [
                symbol, today,
                analysis.aiScore       ?? null,
                analysis.recommendation ?? null,
                analysis.setupFamily   ?? null,
                analysis.sector        ?? null,
                analysis.realMarketCap || analysis.marketCap || null,
                JSON.stringify(rescanMeta),
                _computeTier(analysis.marketCap)
            ]
        );

        const changed = !!(prevRec && prevRec !== analysis.recommendation);
        return { symbol, changed, prevRec, newRec: analysis.recommendation, newScore: analysis.aiScore };
    } catch (err) {
        return { symbol, changed: false, error: err.message };
    }
}

/**
 * Re-attempts analysis for a specific list of symbols against a specific
 * historical analysis_date (not always "today" like rescanSymbol/missingOnly),
 * using the same retry + prescreen logic as the main scan loop. For backfilling
 * a night's symbols that came back null — usually a transient data-provider
 * blip rather than genuinely missing data — without re-running the full universe.
 * Reuses the main scan's one-at-a-time, 10s-apart pacing to avoid re-triggering
 * the exact rate-limit cascade that caused the original failures.
 */
async function rescanFailedSymbols(date, symbols) {
    const vixLevel = await getVixLevel().catch(() => 20);
    const regime   = await marketRegimeService.getMarketRegime().catch(() => null);
    let analyzed = 0, passed = 0, filtered = 0, stillFailed = 0;
    const results = [];

    for (let i = 0; i < symbols.length; i++) {
        const symbol = symbols[i];
        try {
            const { analysis, reason, code, detail } = await _analyzeNetworkAware(symbol, vixLevel, regime);
            if (!analysis) {
                await _upsert(symbol, date, null, false, reason ? `${reason} (rescan)` : 'analyzeStockWithAI returned null (rescan)', { code, detail });
                stillFailed++;
                results.push({ symbol, ok: false });
            } else {
                const passedPrescreen =
                    (analysis.recommendation === 'STRONG BUY' || analysis.recommendation === 'BUY') &&
                    analysis.aiScore >= 70;
                const exclusionReason = passedPrescreen ? null : `${analysis.recommendation} / score ${analysis.aiScore}`;
                await _upsert(symbol, date, analysis, passedPrescreen, exclusionReason);
                if (passedPrescreen) { passed++; } else { filtered++; }
                analyzed++;
                results.push({ symbol, ok: true, score: analysis.aiScore, recommendation: analysis.recommendation });
            }
        } catch (err) {
            const detail = (err.message || 'unknown error').slice(0, 200);
            await _upsert(symbol, date, null, false, detail, { code: SCAN_SKIP_REASONS.SCAN_LOOP_ERROR, detail }).catch(() => {});
            stillFailed++;
            results.push({ symbol, ok: false, error: err.message });
        }

        console.log(`[NightlyScan] Rescan ${i + 1}/${symbols.length} | analyzed: ${analyzed} | passed: ${passed} | filtered: ${filtered} | stillFailed: ${stillFailed}`);
        if (i < symbols.length - 1) {
            await new Promise(r => setTimeout(r, BATCH_DELAY_MS));
        }
    }

    return { date, attempted: symbols.length, analyzed, passed, filtered, stillFailed, results };
}

/**
 * "Why did we miss N candidates today" — added 2026-09-26 alongside the code/detail
 * split. Groups every filtered-out symbol's stored skip code by both the exact code
 * and its coarser family (DATA/STRATEGY/RISK/SYSTEM/RELIABILITY), so a report can
 * answer either "how many failed for WEINSTEIN_STAGE_4 specifically" or the higher-
 * level "how much of today's miss rate was data problems vs. genuine strategy
 * filtering vs. infrastructure." Reads the skipCode/skipDetail fields _upsert began
 * writing into metadata the same day — nothing here is retroactive over older rows
 * that only have the old combined exclusion_reason string.
 */
async function getSkipReasonBreakdown(date = _todayET()) {
    const { rows } = await query(
        `SELECT metadata->>'skipCode' AS code, COUNT(*) AS n
         FROM daily_universe_analysis
         WHERE analysis_date = $1 AND passed_prescreen = false AND metadata->>'skipCode' IS NOT NULL
         GROUP BY metadata->>'skipCode'
         ORDER BY n DESC`,
        [date]
    );
    const byCode = rows.map(r => ({ code: r.code, count: parseInt(r.n, 10) }));
    const byFamily = {};
    for (const { code, count } of byCode) {
        const family = getSkipReasonFamily(code);
        byFamily[family] = (byFamily[family] || 0) + count;
    }
    const total = byCode.reduce((s, r) => s + r.count, 0);
    return { date, total, byCode, byFamily };
}

function formatSkipReasonBreakdown({ date, total, byCode, byFamily }) {
    const lines = [`📋 *Skip Reason Breakdown* — ${date}`, '', `Total skipped: ${total}`, ''];
    const familyOrder = ['DATA', 'STRATEGY', 'RISK', 'UNIVERSE', 'SYSTEM', 'RELIABILITY'];
    lines.push('*By family:*');
    for (const family of familyOrder) {
        if (byFamily[family]) lines.push(`  ${family.padEnd(11)} ${byFamily[family]}`);
    }
    lines.push('', '*By exact code:*');
    for (const { code, count } of byCode) lines.push(`  ${code.padEnd(24)} ${count}`);
    return lines.join('\n');
}

module.exports = { findStaleSymbols, isStale, STALE_BAR_DAYS, _net, runNightlyUniverseScan, rescanSymbol, rescanFailedSymbols, isScanRunning, getScanStartTime, getScanTargetDate, getSkipReasonBreakdown, formatSkipReasonBreakdown, _isErrorLikeCategory, _isNonTradingDayET };
