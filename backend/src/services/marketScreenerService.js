const YahooFinance = require('yahoo-finance2').default;
const yahooFinance = new YahooFinance();
const rateLimiter = require('../utils/yahooFinanceRateLimiter');

/**
 * Market Screener Service
 * Scans ALL US stocks with market cap > $2B
 * Uses free Yahoo Finance API
 */


// ─── 5-TIER UNIVERSE CONSTANTS ──────────────────────────────
const TIER1_ETFS = [
    'SPY','QQQ','IWM','DIA','MDY',
    'XLK','XLF','XLE','XLV','XLI','XLB','XLU','XLP','XLY',
    'SMH','SOXX',
    'ARKK','ARKG','ARKF',
    'GLD','TLT','HYG','LQD',
    'TQQQ','SOXL',
];
const TIER5_SPECULATIVE = [
    'CRSP','BEAM','EDIT','NTLA','RXRX','RKLB','ACHR','ASTS',
    'JOBY','ARM','ALAB','SMCI','COIN','APP','TTD','SPCX'
];

// Cache for screened stocks (refresh daily)
let cachedStockUniverse = null;
let lastScreenTime = null;
let cachedUniverseDate = null; // ET date the cached list was built for
const CACHE_DURATION = 24 * 60 * 60 * 1000; // 24 hours

/**
 * A list built on a weekend or holiday is much smaller (~1,350 qualified vs ~13,400 on a
 * weekday — found 2026-11-23). It must not be reused on a trading day: the owner's Sunday
 * 21:17 restart built a weekend list, the 24h cache carried it through Monday, and Monday's
 * nightly scan covered 752 symbols instead of ~2,750 with no build of its own to fall back on.
 */
function _isCacheValid(now = Date.now(), todayET = _todayET()) {
    if (!cachedStockUniverse || !lastScreenTime || now - lastScreenTime >= CACHE_DURATION) return false;
    if (cachedUniverseDate && cachedUniverseDate !== todayET) {
        const { isTradingHoliday } = require('../utils/marketCalendar');
        const isTradingDay = (d) => {
            const dt = new Date(`${d}T12:00:00Z`);
            const dow = dt.getUTCDay();
            return dow !== 0 && dow !== 6 && !isTradingHoliday(new Date(`${d}T17:00:00Z`));
        };
        if (!isTradingDay(cachedUniverseDate) && isTradingDay(todayET)) return false;
    }
    return true;
}
// In-flight build, shared by every concurrent caller instead of each starting its own.
// Without this, a build slower than the calling interval (istPipelineScheduler alone
// calls getStockUniverse() from 3 places inside its own 60-second loop) means every
// caller during that window sees no valid cache yet and kicks off its own independent
// full rebuild — a classic cache stampede. Harmless when a rebuild was fast (small
// candidate pool), but the DB-driven pool now correctly resolves to ~13,000 symbols
// (fixed 2026-08-24 asset-universe date bug) instead of an ~800-symbol fallback, so a
// single build now takes many minutes — long enough for dozens of redundant concurrent
// rebuilds to pile up over a day, each competing for the same Yahoo/Alpaca/Polygon
// throughput as the nightly AI scan. Found 2026-08-25 diagnosing why the nightly scan's
// per-symbol rate degraded from ~4 min to ~50+ min over its run: 43 full rebuilds fired
// in one day (should be ~1 per 24h) with zero "Returning cached universe" hits between
// them — the cache was never once winning the race before another rebuild started.
let _buildingPromise = null;

// Per-call timeout for the two unbounded Yahoo calls inside the HERMES batch loop
// below. Root cause of the 2026-08-26 ~5.75h freeze: rateLimiter.execute() only
// throttles spacing, it never bounds how long a single yahooFinance.quote()/
// quoteSummary() call can hang — and Promise.allSettled() inside the batch loop
// will not settle until EVERY symbol in that batch of 10 has settled. One symbol
// stuck on a stalled Yahoo TCP connection therefore froze that batch forever, which
// froze _buildStockUniverse() forever, which left _buildingPromise permanently
// pending — silently stalling every other caller too (nightlyUniverseScanService's
// Promise.all has no timeout on this call either, and istPipelineScheduler's HERMES
// stage shares the same promise), with zero error/crash logged. Confirmed live:
// daily_universe_analysis had 0 rows for 2026-08-26 after 5h45m, current log had
// zero universe/IST-Pipeline lines of any kind in that window, yet the 5-min
// scheduler tick kept running fine — proof the hang was scoped to this one
// unbounded await, not a process-wide lockup.
function _withTimeout(promise, ms) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms))
    ]);
}

// Per-symbol HERMES read log — added 2026-08-27. daily_universe_analysis only ever gets
// a row for symbols that CLEAR this prescreen, so a symbol excluded by cap/volume leaves
// zero trace anywhere — "why didn't the app catch [stock X]?" couldn't be answered with
// certainty after the fact, only reconstructed by re-querying Yahoo live (which hits the
// same rate limits the app itself fights, and even then only gives the CURRENT read, not
// what HERMES actually saw that night). This persists the real cap/volume/pass-fail HERMES
// used for every symbol, so that question is a lookup instead of a re-investigation.
// Fire-and-forget: never blocks or fails the actual HERMES computation.
// Marks a HERMES build fully complete for a given ET date, once every candidate
// has been through the quote-fetch/filter loop below — added 2026-09-08 after a
// restart mid-scan was found forcing the ENTIRE ~13,000-symbol pool back through
// that same loop just to resume, since cachedStockUniverse/lastScreenTime above
// are in-memory only and a restart wipes them. Real cost of that rebuild: a large
// fraction of Alpaca's "active" pool is functionally dead (delisted-in-practice
// legacy tickers, SPAC units/warrants Alpaca still lists as tradable) and every
// quote lookup for one of those cascades through Alpaca→Polygon→Yahoo before
// failing, repeatedly tripping the shared Yahoo circuit breaker and blocking every
// OTHER Yahoo-dependent call process-wide for 60s at a time — including whatever
// the nightly scan needed next. nightlyUniverseScanService checks this marker
// before calling getStockUniverse() again same-day and, if a build already
// completed, rebuilds its candidate list straight from hermes_symbol_log instead
// (see its own comment) — skipping the expensive loop entirely on a resume.
async function _markHermesBuildComplete(universeDate, symbolCount) {
    try {
        const { query } = require('../config/database');
        await query(
            `CREATE TABLE IF NOT EXISTS hermes_build_status (
                 universe_date DATE PRIMARY KEY,
                 completed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                 symbol_count  INTEGER NOT NULL
             )`
        );
        await query(
            `INSERT INTO hermes_build_status (universe_date, completed_at, symbol_count)
             VALUES ($1, NOW(), $2)
             ON CONFLICT (universe_date) DO UPDATE SET
                 completed_at = NOW(), symbol_count = EXCLUDED.symbol_count`,
            [universeDate, symbolCount]
        );
    } catch (err) {
        console.warn('[HERMES] Could not persist build-complete marker (non-fatal):', err.message);
    }
}

/**
 * Same-day resume support for nightlyUniverseScanService — see
 * _markHermesBuildComplete's comment for why this exists. Returns the symbol
 * list straight from hermes_symbol_log's passed=true rows (already tier-sorted)
 * when a build for this ET date completed, without touching Alpaca/Polygon/
 * Yahoo again. Returns null when no completed build is on record for this
 * date, so the caller falls back to a normal getStockUniverse() build.
 */
async function getCompletedHermesSymbols(universeDate) {
    try {
        const { query } = require('../config/database');
        const marker = await query(
            `SELECT 1 FROM hermes_build_status WHERE universe_date = $1`,
            [universeDate]
        );
        if (marker.rows.length === 0) return null;

        const rows = await query(
            `SELECT symbol, tier FROM hermes_symbol_log
             WHERE universe_date = $1 AND passed = true
             ORDER BY tier ASC NULLS LAST, symbol ASC`,
            [universeDate]
        );
        return rows.rows.map(r => ({ symbol: r.symbol, tier: r.tier }));
    } catch (err) {
        console.warn('[HERMES] getCompletedHermesSymbols lookup failed, falling back to a fresh build:', err.message);
        return null;
    }
}

// null = untested, false = extra columns missing (migration not run) → plain insert only.
let _hermesExtColsOk = null;

async function _logHermesSymbol(universeDate, symbol, marketCap, avgVol, capFloor, minVolume, passed, failReason, isVelocity, tier, extra = null) {
    // 2026-11-25: passed rows also store the quote fields the Blitz build needs. If that
    // insert fails for ANY reason, fall through to the original insert below so the row the
    // nightly scan depends on is still written exactly as before.
    if (extra && _hermesExtColsOk !== false) {
        try {
            const { query } = require('../config/database');
            const n = v => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
            await query(
                `INSERT INTO hermes_symbol_log
                     (universe_date, symbol, market_cap, avg_volume, cap_floor, volume_floor, passed, fail_reason, is_velocity, tier,
                      price, rs_score, week52_high, week52_low, sma50, sma200, sector, industry)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
                 ON CONFLICT (universe_date, symbol) DO UPDATE SET
                     market_cap = EXCLUDED.market_cap, avg_volume = EXCLUDED.avg_volume,
                     cap_floor = EXCLUDED.cap_floor, volume_floor = EXCLUDED.volume_floor,
                     passed = EXCLUDED.passed, fail_reason = EXCLUDED.fail_reason,
                     is_velocity = EXCLUDED.is_velocity, tier = EXCLUDED.tier,
                     price = EXCLUDED.price, rs_score = EXCLUDED.rs_score,
                     week52_high = EXCLUDED.week52_high, week52_low = EXCLUDED.week52_low,
                     sma50 = EXCLUDED.sma50, sma200 = EXCLUDED.sma200,
                     sector = EXCLUDED.sector, industry = EXCLUDED.industry`,
                [universeDate, symbol, marketCap, Math.round(Number(avgVol) || 0), capFloor, minVolume, passed, failReason, isVelocity, tier,
                 n(extra.price), n(extra.rsScore), n(extra.week52High), n(extra.week52Low), n(extra.sma50), n(extra.sma200),
                 extra.sector ? String(extra.sector).slice(0, 60) : null, extra.industry ? String(extra.industry).slice(0, 80) : null]
            );
            _hermesExtColsOk = true;
            return;
        } catch (err) {
            if (/column .* does not exist/i.test(err.message || '')) _hermesExtColsOk = false;
            // fall through to the original insert
        }
    }
    try {
        const { query } = require('../config/database');
        await query(
            `INSERT INTO hermes_symbol_log
                 (universe_date, symbol, market_cap, avg_volume, cap_floor, volume_floor, passed, fail_reason, is_velocity, tier)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             ON CONFLICT (universe_date, symbol) DO UPDATE SET
                 market_cap   = EXCLUDED.market_cap,
                 avg_volume   = EXCLUDED.avg_volume,
                 cap_floor    = EXCLUDED.cap_floor,
                 volume_floor = EXCLUDED.volume_floor,
                 passed       = EXCLUDED.passed,
                 fail_reason  = EXCLUDED.fail_reason,
                 is_velocity  = EXCLUDED.is_velocity,
                 tier         = EXCLUDED.tier`,
            [universeDate, symbol, marketCap, Math.round(Number(avgVol) || 0), capFloor, minVolume, passed, failReason, isVelocity, tier]
        );
    } catch (_) {
        // Diagnostic-only — never let a logging failure affect the actual HERMES build.
    }
}

// ── Relative Strength Score ───────────────────────────────────────────────────
// IBD-style RS proxy using live quote fields only (no extra API calls).
// Stocks in Stage 2 uptrends naturally score highest:
//   close to 52wk high + above 200MA + above 50MA + elevated volume
//
// Range: ~0.3 (beaten-down) → ~1.3 (at new highs with 3× volume)
// Used to sort the universe so breakout stocks rank above flat mega-caps.
function computeRS(quote) {
    const price  = quote.regularMarketPrice         || 0;
    const high52 = quote.fiftyTwoWeekHigh            || price || 1;
    const low52  = quote.fiftyTwoWeekLow             || 0;
    const ma200  = quote.twoHundredDayAverage        || price || 1;
    const ma50   = quote.fiftyDayAverage             || price || 1;
    const vol    = quote.regularMarketVolume         || 0;
    const avgVol = quote.averageDailyVolume3Month    || 1;

    // Proximity to 52wk high (0–1.15; >1 = new high territory)
    const prox52H  = Math.min(1.15, price / high52);
    // Recovery from 52wk low (0–1) — catches stocks recovering off the bottom
    const recovery = high52 > low52
        ? Math.min(1, (price - low52) / (high52 - low52))
        : 0.5;
    // Trend alignment
    const vs200MA  = Math.min(1.4, price / ma200);
    const vs50MA   = Math.min(1.25, price / ma50);
    // Volume interest (capped at 3× average to avoid distortion)
    const volScore = Math.min(1, (vol / avgVol) / 3);

    return (
        prox52H  * 0.35 +   // Stage 2 proximity — most important
        recovery * 0.20 +   // How far off the bottom (catches "SanDisk" scenario)
        vs200MA  * 0.25 +   // Long-term trend
        vs50MA   * 0.10 +   // Medium-term trend
        volScore * 0.10     // Institutional interest
    );
}

// ── Velocity Discovery — live breakout/trending symbols ───────────────────────
// Supplements the static S&P500/NASDAQ list with stocks Yahoo Finance flags as
// trending or making significant moves today. This catches stocks not on any
// static list that are suddenly active (earnings breakouts, FDA approvals, etc.)
//
// Returns a Set of uppercase symbols. Failures are silently ignored — the static
// list remains the stable backbone; velocity adds opportunistic coverage.
async function getVelocitySymbols() {
    const symbols = new Set();

    // 1. Yahoo trending symbols — real-time market buzz
    try {
        const res = await _withTimeout(rateLimiter.execute(() =>
            yahooFinance.trendingSymbols('US', { count: 40 })
        ), 15000);
        (res?.quotes || []).forEach(q => {
            const s = (q.symbol || '').toUpperCase();
            // Exclude options, forex, futures (contain -, =, ^, /)
            if (s && /^[A-Z]{1,5}$/.test(s)) symbols.add(s);
        });
        console.log(`[HERMES:Velocity] trendingSymbols: ${symbols.size} symbols`);
    } catch (e) {
        console.log(`[HERMES:Velocity] trendingSymbols unavailable: ${e.message}`);
    }

    // 2. Day gainers — stocks making the biggest % moves today.
    // Polygon first (verified live 2026-08-23, no crumb/rate-limit dependency),
    // Yahoo screener only as fallback if Polygon has no key or fails.
    try {
        const dataProvider = require('./dataProvider');
        const before = symbols.size;
        const gainers = await dataProvider.getGainers(30);
        gainers.forEach(s => { if (/^[A-Z]{1,5}$/.test(s)) symbols.add(s); });
        console.log(`[HERMES:Velocity] day_gainers (polygon): +${symbols.size - before} new symbols`);
    } catch (polyErr) {
        try {
            const res = await _withTimeout(rateLimiter.execute(() =>
                yahooFinance.screener({ scrIds: 'day_gainers', count: 30 })
            ), 15000);
            const before = symbols.size;
            (res?.quotes || []).forEach(q => {
                const s = (q.symbol || '').toUpperCase();
                if (s && /^[A-Z]{1,5}$/.test(s)) symbols.add(s);
            });
            console.log(`[HERMES:Velocity] day_gainers (yahoo fallback): +${symbols.size - before} new symbols`);
        } catch (e) {
            console.log(`[HERMES:Velocity] day_gainers unavailable: ${e.message}`);
        }
    }

    // 3. Most actives — highest volume today (institutional accumulation signal).
    // Polygon first, Yahoo screener only as fallback.
    try {
        const dataProvider = require('./dataProvider');
        const before = symbols.size;
        const mostActive = await dataProvider.getMostActive(30);
        mostActive.forEach(s => { if (/^[A-Z]{1,5}$/.test(s)) symbols.add(s); });
        console.log(`[HERMES:Velocity] most_actives (polygon): +${symbols.size - before} new symbols`);
    } catch (polyErr) {
        try {
            const res = await _withTimeout(rateLimiter.execute(() =>
                yahooFinance.screener({ scrIds: 'most_actives', count: 30 })
            ), 15000);
            const before = symbols.size;
            (res?.quotes || []).forEach(q => {
                const s = (q.symbol || '').toUpperCase();
                if (s && /^[A-Z]{1,5}$/.test(s)) symbols.add(s);
            });
            console.log(`[HERMES:Velocity] most_actives (yahoo fallback): +${symbols.size - before} new symbols`);
        } catch (e) {
            console.log(`[HERMES:Velocity] most_actives unavailable: ${e.message}`);
        }
    }

    return symbols;
}

/**
 * Get all US stocks with market cap > $2B
 * @returns {Promise<Array>} Array of stock symbols with metadata
 */
async function getStockUniverse() {
    // Return cache if still valid
    if (_isCacheValid()) {
        console.log(`[Market Screener] Returning cached universe (${cachedStockUniverse.length} stocks)`);
        return cachedStockUniverse;
    }

    // A build is already in flight — share it instead of starting a redundant one.
    // See the _buildingPromise declaration above for why this matters now.
    if (_buildingPromise) {
        return _buildingPromise;
    }

    console.log('[Market Screener] Fetching fresh stock universe...');
    _buildingPromise = _buildStockUniverse().finally(() => { _buildingPromise = null; });
    return _buildingPromise;
}

// Safe ET-date computation — matches the fix applied elsewhere 2026-08-26
// (enhancedAIScheduler.js's _getETNow()). Deliberately NOT
// new Date(new Date().toLocaleString(...)).toISOString() — that pattern
// re-parses into local machine time and then normalizes to UTC regardless,
// which reads tomorrow's date for hours every evening.
function _todayET() {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date());
    const get = (type) => parts.find(p => p.type === type).value;
    return `${get('year')}-${get('month')}-${get('day')}`;
}

async function _buildStockUniverse() {
    const universeDate = _todayET();
    try {
        const desired = (process.env.STOCK_UNIVERSE || 'ALL').toUpperCase();
        let staticSymbols = [];
        let tierMap = new Map();

        // --- Tier 1: ETFs ---
        const etfSymbols = TIER1_ETFS.slice();
        etfSymbols.forEach(sym => tierMap.set(sym, 1));

        // --- Tier 2: Mega-cap (S&P500 + NASDAQ) ---
        let sp500Symbols = await getSP500Symbols();
        let nasdaqTop = await getTopNasdaqSymbols();
        sp500Symbols.forEach(sym => tierMap.set(sym, 2));
        nasdaqTop.forEach(sym => tierMap.set(sym, 2));

        // --- Tier 4: Mid-cap ---
        let midCapSymbols = getMidCapSymbols();
        midCapSymbols.forEach(sym => tierMap.set(sym, 4));

        // --- Tier 5: Speculative ---
        TIER5_SPECULATIVE.forEach(sym => tierMap.set(sym, 5));

        // --- Tier 3: Earnings watch (tagged later) ---

        // Build static symbol list
        staticSymbols = [...new Set([...etfSymbols, ...sp500Symbols, ...nasdaqTop, ...midCapSymbols, ...TIER5_SPECULATIVE])];
        // 2026-09-20: the hardcoded lists above go stale (acquired/delisted names like ANSS, JNPR,
        // DFS, K, MRO, HOLX kept being scored every night and returned null). Drop anything Alpaca
        // no longer lists as an active, tradable asset. Fail-open if the asset table is unhealthy.
        staticSymbols = await dropInactiveTickers(staticSymbols);

        // ── DB-driven universe (opt-in, graceful fallback) ────────────────────
        // Merges Alpaca-sourced symbols from asset_universe_daily into the pool.
        // If the table is empty (service never ran yet), this is a silent no-op
        // and the static lists above remain the sole input.
        let dbUniverseSymbols = [];
        try {
            const assetUniverseService = require('./assetUniverseService');
            dbUniverseSymbols = await assetUniverseService.getDailyUniverseSymbols();
            if (dbUniverseSymbols.length > 0) {
                // Tier 6, not 3 — deliberately distinct from the curated "Tier 3: earnings
                // watch" bucket below. This pool is now Alpaca's full ~13,000-symbol active
                // list (fixed 2026-08-24), and the earnings-check block a few lines down
                // does a per-symbol Yahoo quoteSummary call for every tier that isn't 2/4/
                // ETF/speculative — at ~12,400 DB-driven symbols against the shared 30/min
                // Yahoo throttle, that alone is 400+ minutes per build even with zero
                // failures, which is what actually made a single getStockUniverse() build
                // take many hours (found 2026-08-25, right after fixing the cache-stampede
                // that was compounding it). Tier 6 is still scored by HERMES like any other —
                // it just skips the earnings-proximity refinement, which was only ever a
                // meaningful signal for the small curated list, not a 12k-symbol bulk pool.
                dbUniverseSymbols.forEach(sym => { if (!tierMap.has(sym)) tierMap.set(sym, 6); });
                staticSymbols = [...new Set([...staticSymbols, ...dbUniverseSymbols])];
                console.log(`[HERMES] DB universe: +${dbUniverseSymbols.length} Alpaca symbols merged (total static: ${staticSymbols.length})`);
            }
        } catch (_) {
            // Always optional — never block the pipeline
        }

        // Velocity Discovery
        const velocitySymbols = await getVelocitySymbols();
        const allSymbols = [...new Set([...staticSymbols, ...velocitySymbols])];
        console.log(`[HERMES] Symbol pool: ${staticSymbols.length} static + ${velocitySymbols.size} velocity = ${allSymbols.length} unique`);
        const staticSymbolSet = new Set(staticSymbols); // O(1) lookup below, not O(n) per symbol over ~13k
        // One query for the whole pool's consolidated 20-day average volume (see avgVol below).
        const realAvgVolumes = await loadRealAvgVolumes(allSymbols);
        // Polygon volume prefilter (docs/UNIVERSE_BUILD_POLYGON_PREFILTER.md). Fails open:
        // any problem → inactive → every symbol goes to Yahoo exactly as before. In 'shadow'
        // (default) decisions are only recorded; the Yahoo call still happens for every symbol.
        let prefilter = { mode: 'off', active: false, reason: 'not loaded', avgVol: new Map() };
        let prefilterSvc = null;
        try {
            prefilterSvc = require('./universePrefilterService');
            prefilter = await prefilterSvc.prepareHermesPrefilter(universeDate);
        } catch (e) {
            prefilter = { mode: 'off', active: false, reason: e.message, avgVol: new Map() };
        }
        if (prefilter.mode !== 'off') {
            console.log(`[HERMES] Polygon prefilter mode=${prefilter.mode} ${prefilter.active ? `active (${prefilter.goodDays} days)` : `OFF — ${prefilter.reason}; full Yahoo build`}`);
        }
        const prefilterWouldSkip = new Set();
        let prefilteredCount = 0;

        // HERMES filters
        const qualified  = [];
        const batchSize  = 10;
        const minCap     = parseInt(process.env.HERMES_MIN_MARKET_CAP  || '2000000000', 10);
        const minCapVel  = parseInt(process.env.HERMES_MIN_CAP_VELOCITY|| '1000000000', 10);
        const minVolume  = parseInt(process.env.HERMES_MIN_AVG_VOLUME  || '300000',     10);
        const maxStocks  = parseInt(process.env.HERMES_MAX_STOCKS      || '500',        10); // raised to 500
        const fallbackCap = 10000000000;

        // Diagnostic counters — added 2026-08-26 to answer "why does only ~427 of ~13,000
        // qualify?" with real numbers instead of guessing. Tracks exactly why each
        // non-velocity symbol was excluded so a future threshold change (if any) is
        // evidence-based rather than a blind guess.
        const excludeStats = { capFail: 0, volumeFail: 0, bothFail: 0, quoteErrorFallback: 0, velocityExcluded: 0 };
        const volumeBuckets = { '250k-300k': 0, '200k-250k': 0, '150k-200k': 0, '100k-150k': 0, '50k-100k': 0, 'under-50k': 0 };

        for (let i = 0; i < allSymbols.length; i += batchSize) {
            const batch = allSymbols.slice(i, i + batchSize);
            const results = await Promise.allSettled(
                batch.map(async symbol => {
                    const isVelocity = velocitySymbols.has(symbol);
                    const capFloor   = isVelocity ? minCapVel : minCap;
                    const isETF = TIER1_ETFS.includes(symbol);
                    const isSpec = TIER5_SPECULATIVE.includes(symbol);
                    let tier = tierMap.get(symbol) || 3; // default to 3 (earnings watch, tagged below)
                    if (prefilter.active) {
                        let skip = false;
                        try {
                            skip = prefilterSvc.shouldSkip({
                                tier, isVelocity, poly: prefilter.avgVol.get(symbol),
                                realAvg: realAvgVolumes.get(symbol), hermesFloor: minVolume,
                            });
                        } catch { skip = false; }
                        if (skip) {
                            prefilterWouldSkip.add(symbol);
                            if (prefilter.mode === 'on') {
                                prefilteredCount++;
                                _logHermesSymbol(universeDate, symbol, null, prefilter.avgVol.get(symbol).avg, capFloor, minVolume, false, 'volume_prefilter', false, tier);
                                return null;
                            }
                        }
                    }
                    try {
                        const quote = await _withTimeout(rateLimiter.execute(() => yahooFinance.quote(symbol)), 15000);
                        const rawCap   = quote.marketCap || quote?.price?.marketCap || 0;
                        // A symbol that's ALSO in the vetted static pool (~13k Alpaca-tradable
                        // universe) isn't "unknown" just because it showed up in today's
                        // gainers/most-actives feed too — it's a known, already-tracked name
                        // whose quote fetch happened to not return marketCap this cycle, and
                        // deserves the same safe fallbackCap treatment as any other static-list
                        // symbol. Only a symbol found EXCLUSIVELY via velocity (never in the
                        // static pool at all — the genuinely-unvetted case this strict branch
                        // was written for) should be assumed small/unknown on a missing quote.
                        // Found 2026-09-01: NVDA and AMZN — both trivially mega-cap, both
                        // members of the static pool — got marketCap forced to 0 and wrongly
                        // excluded (fail_reason: "cap") purely because they also appeared as
                        // today's movers and their quote.marketCap came back empty. 27 symbols
                        // excluded on "cap" today, all with market_cap=0 in hermes_symbol_log.
                        const isVelocityOnly = isVelocity && !staticSymbolSet.has(symbol);
                        const marketCap = rawCap > 0 ? rawCap : (isVelocityOnly ? 0 : fallbackCap);
                        // 2026-09-21: the quote's volume comes from a partial (IEX-only) feed —
                        // a median ~22x smaller than the real consolidated figure. ARM (real
                        // ~4.4M/day, +17% today) was recorded at 147,659 and cut on "volume",
                        // along with PG, ANET, SNOW, COF, STX...: 79% of the pool failed this
                        // floor, ~570 of them names that actually clear it. Use the larger of
                        // the quote and our own 20-day average from daily_bars (consolidated
                        // volume). Fail-open: no bars for a symbol -> the quote value stands.
                        const quoteAvgVol = quote.averageDailyVolume3Month || quote.regularMarketVolume || 0;
                        const avgVol = Math.round(Math.max(quoteAvgVol, realAvgVolumes.get(symbol) || 0));
                        let week52High = quote.fiftyTwoWeekHigh || null;
                        let week52Low = quote.fiftyTwoWeekLow || null;
                        let price = quote.regularMarketPrice || null;
                        let rsScore = computeRS(quote);
                        let sector = quote.sector || 'Unknown';
                        let industry = quote.industry || 'Unknown';

                        // --- Tier 3: Earnings watch (within 20 days) ---
                        // Excludes tier 6 (bulk DB-driven pool, ~12,400 symbols) — see the
                        // tier-6 assignment comment above for why this one check alone made
                        // a full build take 400+ minutes against the shared Yahoo throttle.
                        let daysToEarnings = null;
                        if (!isETF && !isSpec && tier !== 4 && tier !== 2 && tier !== 6) {
                            try {
                                // Only check for non-ETF, non-speculative, non-midcap, non-megacap, non-bulk-DB
                                const summary = await _withTimeout(yahooFinance.quoteSummary(symbol, { modules: ['calendarEvents'] }), 15000);
                                const earningsDate = summary?.calendarEvents?.earnings?.earningsDate?.[0];
                                if (earningsDate) {
                                    daysToEarnings = Math.ceil((new Date(earningsDate) - new Date()) / (1000 * 60 * 60 * 24));
                                    if (daysToEarnings >= 5 && daysToEarnings <= 20) {
                                        tier = 3;
                                    }
                                }
                            } catch {}
                        }

                        if (marketCap >= capFloor && avgVol >= minVolume) {
                            _logHermesSymbol(universeDate, symbol, marketCap, avgVol, capFloor, minVolume, true, null, isVelocity, tier, {
                                // Stored so the Blitz pre-market build can reuse this row instead of
                                // re-quoting Yahoo. rs_score NULL when the cap is the placeholder, so
                                // Blitz never trusts a fake $10B cap (classifyCached → Yahoo).
                                price, rsScore: rawCap > 0 ? rsScore : null, week52High, week52Low,
                                sma50: quote.fiftyDayAverage || null, sma200: quote.twoHundredDayAverage || null,
                                sector, industry,
                            });
                            return {
                                symbol,
                                marketCap,
                                marketCapFormatted: formatMarketCap(marketCap),
                                price,
                                volume: quote.regularMarketVolume || 0,
                                avgVolume: avgVol,
                                week52High,
                                week52Low,
                                sma50: quote.fiftyDayAverage || null,
                                sma200: quote.twoHundredDayAverage || null,
                                sector,
                                industry,
                                rsScore,
                                isVelocity,
                                tier,
                                isETF,
                                isSpeculative: isSpec,
                                daysToEarnings,
                            };
                        }
                        const capOk = marketCap >= capFloor;
                        const volOk = avgVol >= minVolume;
                        const failReason = (!capOk && !volOk) ? 'both' : (!capOk ? 'cap' : 'volume');
                        if (!capOk && !volOk) excludeStats.bothFail++;
                        else if (!capOk) excludeStats.capFail++;
                        else excludeStats.volumeFail++;
                        _logHermesSymbol(universeDate, symbol, marketCap, avgVol, capFloor, minVolume, false, failReason, isVelocity, tier);
                        // Bucket cap-passing, volume-failing symbols by their actual avgVol —
                        // added 2026-08-26 alongside the exclusion breakdown so a future
                        // HERMES_MIN_AVG_VOLUME change is picked from a real gain/threshold
                        // curve instead of guessing a number and burning a restart to find out.
                        // Only counted when cap already passes: a symbol failing on cap too
                        // wouldn't newly qualify just from lowering the volume floor.
                        if (capOk && !volOk) {
                            if      (avgVol >= 250000) volumeBuckets['250k-300k']++;
                            else if (avgVol >= 200000) volumeBuckets['200k-250k']++;
                            else if (avgVol >= 150000) volumeBuckets['150k-200k']++;
                            else if (avgVol >= 100000) volumeBuckets['100k-150k']++;
                            else if (avgVol >= 50000)  volumeBuckets['50k-100k']++;
                            else                       volumeBuckets['under-50k']++;
                        }
                        return null;
                    } catch (error) {
                        console.log(`[Market Screener] Error fetching ${symbol}: ${error.message}`);
                        if (!isVelocity) {
                            excludeStats.quoteErrorFallback++;
                            _logHermesSymbol(universeDate, symbol, fallbackCap, 0, capFloor, minVolume, true, 'quote_error_fallback', false, tier);
                            return {
                                symbol,
                                marketCap: fallbackCap,
                                marketCapFormatted: formatMarketCap(fallbackCap),
                                price: null, volume: 0, avgVolume: 0,
                                week52High: null, week52Low: null,
                                sma50: null, sma200: null,
                                sector: 'Unknown', industry: 'Unknown',
                                rsScore: 0.5,
                                isVelocity: false,
                                tier,
                                isETF,
                                isSpeculative: isSpec,
                                daysToEarnings: null,
                            };
                        }
                        excludeStats.velocityExcluded++;
                        _logHermesSymbol(universeDate, symbol, null, null, capFloor, minVolume, false, 'velocity_quote_error', true, tier);
                        return null;
                    }
                })
            );
            results.forEach(r => {
                if (r.status === 'fulfilled' && r.value) qualified.push(r.value);
            });
            if (i + batchSize < allSymbols.length) {
                await new Promise(resolve => setTimeout(resolve, 2000));
            }
        }

        // --- Sort: tier priority, then rsScore ---
        qualified.sort((a, b) => {
            if ((a.tier || 3) !== (b.tier || 3)) return (a.tier || 3) - (b.tier || 3);
            return b.rsScore - a.rsScore;
        });
        const selected = qualified.slice(0, maxStocks);
        const velocityCount = selected.filter(s => s.isVelocity).length;
        cachedStockUniverse = selected;
        lastScreenTime = Date.now();
        cachedUniverseDate = universeDate;
        console.log(
            `[HERMES] ✓ Universe: ${selected.length} stocks | ` +
            `${selected.length - velocityCount} static + ${velocityCount} velocity breakouts | ` +
            `sorted by Tier + Relative Strength`
        );
        console.log(
            `[HERMES] Exclusion breakdown (of ${allSymbols.length} candidates): ` +
            `capFail=${excludeStats.capFail} volumeFail=${excludeStats.volumeFail} ` +
            `bothFail=${excludeStats.bothFail} quoteErrorFallback=${excludeStats.quoteErrorFallback} ` +
            `velocityExcluded=${excludeStats.velocityExcluded} qualified=${qualified.length} ` +
            `(cap floor $${(minCap / 1e9).toFixed(1)}B, volume floor ${minVolume.toLocaleString()})`
        );
        // Cumulative gain curve: how many MORE symbols would qualify if the volume floor
        // were lowered to each level, given the current $2B cap floor stays fixed (cap
        // barely constrains anything — see capFail/bothFail above). Reads directly as
        // "lower to 200K -> +N tickers" without needing a separate restart to find out.
        let cumulative = 0;
        const gainCurve = ['250k-300k', '200k-250k', '150k-200k', '100k-150k', '50k-100k', 'under-50k']
            .map(bucket => {
                cumulative += volumeBuckets[bucket];
                const floorLabel = bucket.split('-')[0];
                return `${floorLabel}:+${cumulative}`;
            })
            .join(' ');
        console.log(`[HERMES] Volume-floor gain curve (lowering from current ${minVolume.toLocaleString()}): ${gainCurve}`);
        if (prefilter.active) {
            try {
                // Shadow: every would-skip symbol was still quoted, so `lost` = qualified stocks the
                // prefilter WOULD have dropped. Placeholder-cap passes are listed separately.
                const lost = qualified.filter(s => prefilterWouldSkip.has(s.symbol));
                const realCapLost = lost.filter(s => s.marketCap !== fallbackCap);
                const summary = {
                    mode: prefilter.mode, pool: allSymbols.length, goodDays: prefilter.goodDays,
                    cut: prefilterSvc.minVolume(), wouldSkip: prefilterWouldSkip.size,
                    prefiltered: prefilteredCount, qualified: qualified.length,
                    lost: lost.map(s => s.symbol), realCapLost: realCapLost.map(s => s.symbol),
                };
                console.log(
                    `[HERMES] Prefilter ${prefilter.mode}: ${prefilter.mode === 'on' ? 'skipped' : 'would skip'} ` +
                    `${prefilterWouldSkip.size} of ${allSymbols.length} Yahoo calls (prefiltered=${prefilteredCount}) | ` +
                    `qualified stocks affected: ${lost.length} (real cap: ${realCapLost.length}${realCapLost.length ? ' — ' + realCapLost.slice(0, 20).map(s => s.symbol).join(', ') : ''})`
                );
                prefilterSvc.recordShadow(universeDate, 'hermes', summary).catch(() => {});
            } catch (e) {
                console.warn('[HERMES] Prefilter summary failed (non-fatal):', e.message);
            }
        }
        _markHermesBuildComplete(universeDate, allSymbols.length).catch(() => {});
        return selected;
    } catch (error) {
        console.error('[Market Screener] Error:', error);
        return cachedStockUniverse || [];
    }
}

/**
 * Quality mid-cap symbols ($2B–$15B) not covered by the S&P500/NASDAQ-100 lists.
 * Organised by sector so each cycle has broad diversification.
 */
function getMidCapSymbols() {
    return [
        // Technology — SaaS / Cloud
        'APPN', 'PCOR', 'DOMO', 'ZUO', 'SPT', 'NCNO', 'BRZE', 'NTNX', 'JAMF', 'TOST',
        'GLOB', 'DOCN', 'WK', 'CWAN', 'RDWR', 'TASK', 'AZEK', 'KD', 'PAR', 'ALTR',
        // Semiconductors (mid-tier)
        'ACLS', 'ONTO', 'COHU', 'UCTT', 'AMBA', 'ACMR', 'LSCC', 'WOLF', 'PI', 'FORM',
        // Healthcare & Biotech
        'ACAD', 'PTCT', 'ALKS', 'ITCI', 'ARVN', 'AUPH', 'PRAX', 'ARQT', 'IMVT', 'ENSG',
        'LNTH', 'IONS', 'KROS', 'MDXG', 'PRTA', 'RXDX', 'ACRS', 'NKTR', 'INVA', 'TMDX',
        // Financials — Insurance, specialty finance, regional banks
        'PIPR', 'SF', 'ESNT', 'NMIH', 'PFSI', 'AGO', 'RDN', 'WTFC', 'CATY', 'FNB',
        'TFIN', 'BANF', 'CVBF', 'PPBI', 'WSBC', 'HMN', 'UWMC', 'GHLD', 'AMSF', 'IBCP',
        // Consumer — Restaurants, apparel, specialty retail
        'WING', 'TXRH', 'SFM', 'CAVA', 'SHAK', 'BROS', 'LEVI', 'CROX', 'SKX', 'BOOT',
        'EAT', 'BJ', 'ARMK', 'UNFI', 'CHUY', 'CAKE', 'BJRI', 'PLAY', 'USFD', 'PFGC',
        // Industrials, defense, construction
        'DRS', 'TRMB', 'MYRG', 'IESC', 'AWI', 'ATKR', 'BECN', 'IBP', 'CSWI', 'TREX',
        'UFPI', 'NWPX', 'HXL', 'TDG', 'KFRC', 'RXO', 'GXO', 'XPO', 'SAIA', 'ARCB',
        // Energy — oil & gas, clean energy
        'ENPH', 'SEDG', 'ARRY', 'BE', 'PLUG', 'RUN', 'CEIX', 'CHRD', 'CIVI', 'SM',
        'MTDR', 'CRGY', 'VTLE', 'GPRE', 'RES', 'NGL', 'PUMP', 'PTEN', 'NINE', 'KOS',
        // Offshore drilling — distinct sub-segment from the upstream E&P names above
        // (XOM/CVX/OXY etc. in the S&P 500 list). RIG (Transocean, $6.6B, Swiss-domiciled
        // so not S&P 500 eligible) found missing 2026-08-25.
        'RIG',
        // REITs — specialty mid-cap
        'COLD', 'IIPR', 'STAG', 'EGP', 'REXR', 'NNN', 'RHP', 'DEA', 'PLYM', 'ROIC',
        // Materials — gold/silver/precious-metals miners, industrial metals (not S&P 500,
        // so absent from getSP500Symbols' Materials section above — added here specifically
        // for gold-sector exposure, since GLD/GDX (the ETF route) never scored, ever).
        // 'GOLD' was a mistake here (2026-08-24): Barrick Gold renamed to "Barrick Mining
        // Corporation" and moved to ticker B ($78B market cap) — the vacated GOLD ticker
        // was picked up by an unrelated $1.3B company, "Gold.com, Inc.". Found and fixed
        // 2026-08-25 auditing for other misses like CBRS. VALE (Vale SA, major iron-ore
        // miner) added alongside — same category, was also missing.
        'B', 'AEM', 'KGC', 'AU', 'HL', 'CDE', 'PAAS', 'SSRM', 'RGLD', 'WPM',
        'AA', 'CLF', 'X', 'CMC', 'RS', 'SCCO', 'TECK', 'MP', 'VALE',
        // Uranium/nuclear — zero prior coverage despite being one of the more actively
        // trending momentum themes (AI datacenter power demand), and crypto miners as
        // their own high-beta category distinct from COIN (found 2026-08-24).
        'CCJ', 'SMR', 'OKLO', 'NNE', 'LEU', 'UUUU', 'DNN', 'UEC',
        'MARA', 'RIOT', 'CLSK', 'CIFR',
        // AI-datacenter power & cooling infrastructure — a whole theme with zero prior
        // coverage despite being directly adjacent to the uranium/nuclear one above (that's
        // power generation; this is delivery, grid buildout, and cooling). Found 2026-08-25
        // ranking the full market by dollar volume and diffing against this list — GEV, VRT,
        // and CEG all placed in the top ~150 most actively-traded US stocks that day.
        'GEV', 'VRT', 'CEG', 'VST', 'PWR', 'FIX', 'TT', 'CMI', 'HWM',
        // AI-optical-networking hardware — extends the ANET/CIEN/FFIV coverage already in
        // the S&P 500 list above with names not yet index-eligible.
        'LITE', 'COHR', 'CRDO', 'AAOI', 'APH',
        // Major global ADRs — not S&P 500 eligible (foreign-domiciled) but among the most
        // heavily-traded US-listed names, full stop. SHOP (Canada) and SPOT (Luxembourg)
        // grouped here too for the same reason, despite being large/well-known.
        'TSM', 'BABA', 'PDD', 'SHOP', 'SPOT',
        // Crypto-finance ecosystem — extends the crypto-miner coverage above with the
        // adjacent categories (Bitcoin-treasury proxy, stablecoin issuer, mining/AI pivot).
        'MSTR', 'CRCL', 'IREN', 'BMNR',
        // AI infrastructure / compute — cloud GPU, AI inference, quantum, automation.
        'NBIS', 'CRWV', 'IONQ', 'TEM', 'PATH',
        // Memory — SanDisk, spun off from Western Digital in 2025; WDC/STX/MU already
        // covered memory/storage broadly, this was the one clear remaining gap.
        'SNDK',
        // Individually notable large caps that turned up missing in the same dollar-volume
        // sweep — no unifying theme, just real gaps (Carvana, SoFi, AXT).
        'CVNA', 'SOFI', 'AXTI',
        // Smaller airlines (majors DAL/UAL/AAL/LUV are in the S&P 500 list above)
        'ALK', 'JBLU',
    ];
}

/**
 * Get S&P 500 symbols
 */
async function getSP500Symbols() {
    return [
        // Technology (60)
        'AAPL', 'MSFT', 'GOOGL', 'GOOG', 'AMZN', 'NVDA', 'META', 'TSLA', 'AVGO', 'ORCL',
        'ADBE', 'CRM', 'CSCO', 'ACN', 'AMD', 'INTC', 'IBM', 'QCOM', 'TXN', 'INTU',
        'NOW', 'AMAT', 'MU', 'ADI', 'LRCX', 'KLAC', 'SNPS', 'CDNS', 'MCHP', 'FTNT',
        'PANW', 'CRWD', 'DDOG', 'NET', 'ZS', 'OKTA', 'PLTR', 'SNOW', 'MDB', 'TEAM',
        'WDAY', 'VEEV', 'ANSS', 'ADSK', 'ROP', 'KEYS', 'PTC', 'GDDY', 'VRSN', 'AKAM',
        'GLW', 'JNPR', 'HPQ', 'HPE', 'WDC', 'STX', 'NTAP', 'PSTG', 'DELL', 'SMCI',
        // Financials (40)
        'JPM', 'V', 'MA', 'BAC', 'WFC', 'MS', 'GS', 'BLK', 'SPGI', 'C',
        'AXP', 'SCHW', 'CB', 'MMC', 'PGR', 'AON', 'TFC', 'USB', 'PNC', 'BK',
        'MCO', 'ICE', 'CME', 'NDAQ', 'CBOE', 'FIS', 'FI', 'PYPL', 'SQ', 'HOOD',
        'COF', 'DFS', 'ALLY', 'SYF', 'MTB', 'HBAN', 'RF', 'CFG', 'KEY', 'FITB',
        // Healthcare (40)
        'UNH', 'JNJ', 'LLY', 'ABBV', 'MRK', 'TMO', 'ABT', 'DHR', 'PFE', 'AMGN',
        'BMY', 'ISRG', 'VRTX', 'GILD', 'CVS', 'CI', 'ELV', 'HCA', 'BSX', 'MDT',
        'REGN', 'ZBH', 'EW', 'DXCM', 'IDXX', 'MTD', 'WAT', 'A', 'IQV', 'CRL',
        'BIO', 'HOLX', 'PODD', 'INSP', 'ALGN', 'NVCR', 'EXAS', 'NVST', 'TNDM', 'IRTC',
        // Consumer Discretionary + Staples (40)
        'WMT', 'HD', 'MCD', 'NKE', 'COST', 'SBUX', 'TGT', 'LOW', 'TJX', 'BKNG',
        'CMG', 'MAR', 'ABNB', 'DIS', 'NFLX', 'PG', 'KO', 'PEP', 'PM', 'MO',
        'CL', 'MDLZ', 'GIS', 'K', 'SYY', 'ADM', 'MNST', 'ORLY', 'AZO', 'ULTA',
        'LULU', 'YUM', 'DPZ', 'EL', 'KMB', 'CHD', 'CLX', 'HRL', 'CAG', 'MKC',
        // Industrials (30)
        'UNP', 'CAT', 'HON', 'UPS', 'RTX', 'BA', 'GE', 'LMT', 'DE', 'MMM',
        'EMR', 'ETN', 'PH', 'ROK', 'AME', 'FDX', 'FAST', 'CTAS', 'PCAR', 'ODFL',
        'NSC', 'CSX', 'WAB', 'GWW', 'MSI', 'XYL', 'GNRC', 'CPRT', 'VRSK', 'CARR',
        // Energy (20)
        'XOM', 'CVX', 'COP', 'SLB', 'EOG', 'MPC', 'PSX', 'VLO', 'OXY', 'HES',
        'DVN', 'FANG', 'PXD', 'APA', 'MRO', 'HAL', 'BKR', 'NOV', 'LNG', 'WMB',
        // Communication (15)
        'CMCSA', 'T', 'VZ', 'TMUS', 'CHTR', 'FOX', 'FOXA', 'PARA', 'WBD', 'OMC',
        'IPG', 'TTWO', 'EA', 'MTCH', 'ZG',
        // Utilities + REITs (15)
        'NEE', 'DUK', 'SO', 'AEP', 'EXC', 'SRE', 'PEG', 'AMT', 'PLD', 'CCI',
        'EQIX', 'PSA', 'WELL', 'SPG', 'O',
        // Materials — chemicals, industrial metals, gold miners (S&P 500 constituents).
        // Previously the ONLY sector with no dedicated names at all: the sole coverage was
        // GLD/XLB (ETFs, not individual stocks), and both scored ai_score=NULL every single
        // day going back to at least May and dropped out of the scan universe entirely after
        // 2026-06-01 — Materials/Gold had effectively zero working coverage (found 2026-08-24).
        'LIN', 'SHW', 'ECL', 'APD', 'FCX', 'NEM', 'NUE', 'DOW', 'DD', 'PPG',
        'VMC', 'MLM', 'ALB', 'CTVA', 'IFF', 'CF', 'MOS', 'AVY', 'PKG', 'IP',
        'BALL', 'STLD', 'AMCR', 'LYB', 'CE', 'EMN',
        // Airlines, homebuilders, defense, insurance, gaming, AI-networking hardware —
        // each had zero dedicated coverage (found auditing sector gaps 2026-08-24, same
        // sweep that found Materials/Gold). LMT/RTX/BA already covered defense partially;
        // this fills in the rest of that sector plus five others with none at all.
        'DAL', 'UAL', 'AAL', 'LUV',
        'DHI', 'LEN', 'PHM', 'NVR',
        'GD', 'NOC', 'LHX', 'LDOS', 'HII', 'TXT',
        'TRV', 'MET', 'PRU', 'AFL', 'HIG',
        'LVS', 'WYNN', 'MGM', 'CZR', 'DKNG',
        'ANET', 'CIEN', 'FFIV', 'DLR',
        // True S&P 500 constituents that turned up missing in the same dollar-volume sweep
        // (2026-08-25) — Berkshire Hathaway is a top-10 index weight, this was a notable gap.
        'BRK.B', 'F', 'SYK', 'HUM', 'DKS',
    ];
}

/**
 * Get top NASDAQ + growth stocks
 */
async function getTopNasdaqSymbols() {
    return [
        // NASDAQ-100 core
        'AAPL', 'MSFT', 'GOOGL', 'AMZN', 'NVDA', 'META', 'TSLA', 'AVGO', 'COST', 'ASML',
        'PEP', 'AZN', 'CSCO', 'TMUS', 'AMD', 'ADBE', 'NFLX', 'INTU', 'HON', 'AMGN',
        'AMAT', 'ISRG', 'BKNG', 'SBUX', 'ADI', 'GILD', 'VRTX', 'MDLZ', 'REGN', 'ADP',
        'MU', 'LRCX', 'PANW', 'MELI', 'SNPS', 'KLAC', 'CDNS', 'MNST', 'ORLY', 'CRWD',
        'MAR', 'CTAS', 'MRVL', 'FTNT', 'ADSK', 'ABNB', 'WDAY', 'NXPI', 'DASH', 'TEAM',
        'PCAR', 'PAYX', 'ROST', 'MCHP', 'QCOM', 'TXN', 'INTC',
        // High-growth / breakout candidates
        'COIN', 'PLTR', 'SNOW', 'DDOG', 'ZS', 'OKTA', 'NET', 'RBLX', 'UBER', 'APP',
        'TTD', 'TWLO', 'HUBS', 'BILL', 'ZI', 'SMAR', 'ESTC', 'MDB', 'GTLB', 'CFLT',
        'IOT', 'AEHR', 'ASTS', 'RKLB', 'ACHR', 'JOBY', 'EVTL', 'LIDR', 'LUNR', 'RDW',
        // AI / Semiconductor cycle
        // CBRS (Cerebras Systems, $46.6B mkt cap, IPO'd 2026-05-14, AI training/inference
        // hardware) was missing — the recent-IPO auto-catch (getRecentIPOSymbols) exists
        // and does fire, but 95% of asset_universe's rows carry a placeholder
        // first_added_at (2000-01-01) instead of a real date, so it can never match the
        // 90-day window. That's a real, systemic bug (found 2026-08-25) — flagged, not
        // fixed here: a blanket "set every placeholder to NOW()" would make it worse,
        // flooding the recent-IPO list with thousands of unrelated old symbols all tied
        // for "most recent" instead of surfacing genuinely new ones. Added CBRS directly.
        'ARM', 'SMCI', 'ALAB', 'NVDA', 'AMD', 'AVGO', 'QCOM', 'MRVL', 'MCHP', 'ON',
        'TER', 'MKSI', 'ENTG', 'IPGP', 'CEVA', 'SLAB', 'DIOD', 'SITM', 'ALGM', 'MPWR', 'CBRS',
        // Biotech momentum
        'MRNA', 'BNTX', 'RXRX', 'SANA', 'BEAM', 'EDIT', 'CRSP', 'NTLA', 'FATE', 'KYMR',
    ];
}

/**
 * Format market cap for display
 */
function formatMarketCap(marketCap) {
    if (marketCap >= 1e12) {
        return `$${(marketCap / 1e12).toFixed(2)}T`;
    } else if (marketCap >= 1e9) {
        return `$${(marketCap / 1e9).toFixed(2)}B`;
    } else if (marketCap >= 1e6) {
        return `$${(marketCap / 1e6).toFixed(2)}M`;
    }
    return `$${marketCap}`;
}

/**
 * Get stocks by sector
 */
async function getStocksBySector(sector) {
    const universe = await getStockUniverse();
    return universe.filter(stock => stock.sector === sector);
}

/**
 * Get top liquid stocks for options trading
 */
async function getTopLiquidStocks(limit = 50) {
    const universe = await getStockUniverse();
    return universe
        .sort((a, b) => b.volume - a.volume)
        .slice(0, limit);
}

/**
 * Minervini Trend Template quick pre-filter.
 *
 * Eliminates stocks that clearly don't meet swing-trade setup criteria
 * BEFORE expensive full AI analysis runs on them.
 * Returns true if the stock passes (should be analyzed further).
 *
 * Criteria (relaxed vs strict SEPA — designed for pre-screening):
 *   1. Price > 50-day SMA proxy (regularMarketPrice > 50-day estimate)
 *   2. Price within 25% of 52-week high (not deep in base)
 *   3. Volume ratio ≥ 0.8 (not dead/thin)
 *   4. Price > $5 (avoid penny stocks)
 *   5. Average daily volume ≥ 200k (minimum liquidity)
 */
function passesQuickFilter(stock) {
    if (!stock) return false;
    // Minimum price guard
    if (stock.price && stock.price < 5) return false;
    // Minimum liquidity
    const avgVol = stock.avgVolume || stock.volume || 0;
    if (avgVol < 200000) return false;
    // Volume ratio — not completely dead
    if (stock.volume && stock.avgVolume && stock.avgVolume > 0) {
        const volRatio = stock.volume / stock.avgVolume;
        if (volRatio < 0.3) return false;
    }
    // ETFs (tier 1) do NOT need to be near 52wk high — they track indices
    if (!stock.isETF && stock.week52High && stock.price) {
        const prox = stock.price / stock.week52High;
        if (prox < 0.60) return false;
    }
    return true;
}

/**
 * Manual refresh of stock universe
 */
function refreshCache() {
    cachedStockUniverse = null;
    lastScreenTime = null;
    cachedUniverseDate = null;
    console.log('[Market Screener] Cache cleared, will refresh on next request');
}

/**
 * Returns stocks that appeared in the Alpaca asset universe within the last 90 days.
 * The asset_universe table is refreshed nightly from Alpaca — any new IPO that
 * Alpaca makes tradable will have first_added_at set to the night it was discovered.
 * Returns [] silently if the column doesn't exist yet (pre-migration fallback).
 *
 * shortable=true is the filter that actually matters here (2026-07-20 fix): Alpaca's
 * asset-listing endpoint marks tons of SPAC-unit/thinly-traded recent listings as
 * "tradable"/"active" even though its IEX market-data feed has no real snapshot for
 * them (guaranteed 404 on every quote call). Every junk ticker checked from a scan
 * that fell over on this (RECI, PTACW, RNMN, NTAL, DRMY, QJL, SCJL, SHOTR, CTJL, CJUL,
 * NQLT, IDJL, HJLY, EMFI, DVVY, ZCBB) had shortable=false — real, liquid recent IPOs
 * get marked shortable quickly once there's actual trading interest. This filter alone
 * cut the recent-IPO pool from 368 candidates to 13 on the current asset_universe data.
 */
async function getRecentIPOSymbols() {
    try {
        const { query } = require('../config/database');
        const result = await query(`
            SELECT symbol FROM asset_universe
            WHERE tradable = true
              AND status = 'active'
              AND shortable = true
              AND exchange IN ('NYSE', 'NASDAQ', 'ARCA', 'BATS', 'AMEX')
              AND first_added_at > NOW() - INTERVAL '90 days'
              AND symbol ~ '^[A-Z]{1,5}$'
            ORDER BY first_added_at DESC
            LIMIT 100
        `);
        const symbols = result.rows.map(r => r.symbol);
        if (symbols.length > 0) {
            console.log(`[HERMES:IPO] New listings last 90d (Alpaca): ${symbols.length} — ${symbols.slice(0, 8).join(', ')}${symbols.length > 8 ? '…' : ''}`);
        }
        return symbols;
    } catch {
        return []; // column not yet added — graceful no-op
    }
}

/**
 * Returns the full curated symbol list (ETFs + S&P500 + NASDAQ + midcap + speculative)
 * with NO Yahoo Finance calls — safe to use during off-hours batch jobs.
 * The nightly universe scan uses this instead of getStockUniverse() to avoid
 * hammering Yahoo before the AI analysis phase.
 */
async function getStaticSymbolList() {
    const [sp500, nasdaq, midcap, recentIPOs] = await Promise.all([
        getSP500Symbols(),
        getTopNasdaqSymbols(),
        Promise.resolve(getMidCapSymbols()),
        getRecentIPOSymbols(),
    ]);
    const all = [
        ...TIER1_ETFS,
        ...sp500,
        ...nasdaq,
        ...midcap,
        ...TIER5_SPECULATIVE,
        ...recentIPOs,
    ];
    return [...new Set(all)];
}

/**
 * Same as getStaticSymbolList but excludes ETFs.
 * ETFs have no earnings/fundamentals so analyzeStockWithAI always returns null for them.
 * Use this for the nightly AI scan to avoid wasting slots.
 */
async function getStockOnlySymbolList() {
    const etfSet = new Set(TIER1_ETFS);
    const all = await getStaticSymbolList();
    return all.filter(sym => !etfSet.has(sym));
}

/**
 * Removes symbols that Alpaca no longer lists as active+tradable, using the asset_universe
 * table refreshed daily by assetUniverseService. Fail-OPEN: if the table is empty/unhealthy
 * or the query fails, the list is returned untouched so a bad table can never shrink the
 * trading universe. A symbol is dropped only when it is absent from the table, marked
 * inactive/non-tradable, or was last seen well before the latest refresh (fell off Alpaca's
 * list while its old row lingered).
 */
async function dropInactiveTickers(symbols, deps = {}) {
    try {
        const runQuery = deps.query || require('../config/database').query;
        const health = await runQuery(`SELECT COUNT(*)::int AS n, MAX(last_refreshed_at) AS latest FROM asset_universe`);
        const { n, latest } = health.rows[0] || {};
        if (!n || n < 5000 || !latest) return symbols; // table not healthy enough to judge by
        const res = await runQuery(
            `SELECT symbol FROM asset_universe
             WHERE symbol = ANY($1) AND tradable = true AND status = 'active'
               AND last_refreshed_at >= $2::timestamp - INTERVAL '3 days'`,
            [symbols, latest]
        );
        const alive = new Set(res.rows.map(r => r.symbol));
        // Class-share tickers with a dot (BRK.B, BF.B) are not stored in asset_universe (its ingest
        // filters them out), so absence there says nothing about them — never drop those. Found
        // 2026-09-21: BRK.B was wrongly dropped though Alpaca lists it active and tradable.
        symbols.filter(sym => sym.includes('.')).forEach(sym => alive.add(sym));
        const kept = symbols.filter(sym => alive.has(sym));
        const dropped = symbols.filter(sym => !alive.has(sym));
        if (dropped.length > 0) {
            console.log(`[HERMES] Dropped ${dropped.length} inactive/delisted ticker(s) from the static pool: ${dropped.slice(0, 40).join(', ')}${dropped.length > 40 ? '...' : ''}`);
        }
        // Safety valve: if this would remove an implausible share of the list, distrust it.
        if (dropped.length > symbols.length * 0.25) {
            console.warn('[HERMES] Inactive-ticker filter would drop >25% of the pool — ignoring it (asset table likely out of sync)');
            return symbols;
        }
        return kept;
    } catch (_) {
        return symbols;
    }
}

/**
 * 20-day average DAILY volume per symbol from daily_bars (consolidated volume — the quote
 * feed's volume is a partial-feed figure, median ~22x too small; see the avgVol comment in
 * getStockUniverse). Fail-open: any error returns an empty map, so the screener falls back
 * to exactly its previous behavior.
 */
async function loadRealAvgVolumes(symbols, deps = {}) {
    try {
        const runQuery = deps.query || require('../config/database').query;
        const res = await runQuery(
            `SELECT symbol, AVG(volume)::float AS av
             FROM daily_bars
             WHERE symbol = ANY($1) AND timestamp >= NOW() - INTERVAL '20 days' AND volume > 0
             GROUP BY symbol`,
            [symbols]
        );
        return new Map(res.rows.map(r => [r.symbol, Math.round(r.av)])); // whole shares — hermes_symbol_log.avg_volume is BIGINT
    } catch (_) {
        return new Map();
    }
}

/**
 * How many symbols a complete nightly scan for `etDate` should cover (qualified, non-ETF).
 * Uses that date's own HERMES log; if the date has none (no build that day — e.g. the
 * Monday after a weekend restart, 2026-11-23), falls back to the most recent WEEKDAY
 * build on or before it, never a weekend one (weekend builds qualify ~1,350, not ~2,750).
 * Before this, callers fell back to a fixed 420 and accepted a 752-symbol scan as complete.
 */
async function getScanTargetSize(etDate, deps = {}) {
    const runQuery = deps.query || require('../config/database').query;
    const count = async (d) => parseInt((await runQuery(
        `SELECT COUNT(*) AS n FROM hermes_symbol_log WHERE universe_date = $1 AND passed = true AND (tier != 1 OR tier IS NULL)`,
        [d])).rows[0]?.n || 0, 10);
    try {
        const own = await count(etDate);
        if (own > 0) return own;
        const prev = await runQuery(
            `SELECT universe_date::text AS d FROM hermes_build_status
             WHERE universe_date <= $1::date AND EXTRACT(DOW FROM universe_date) NOT IN (0, 6)
             ORDER BY universe_date DESC LIMIT 1`, [etDate]);
        return prev.rows[0]?.d ? await count(prev.rows[0].d) : 0;
    } catch {
        return 0;
    }
}

/**
 * The full qualified list to scan on `etDate` when that date has no build of its own: the most
 * recent WEEKDAY build in the 7 days up to it (same choice as getScanTargetSize, so the scan
 * and its completion target agree). Returns { date, symbols } or null.
 */
async function getLatestHermesSymbols(etDate, deps = {}) {
    const runQuery = deps.query || require('../config/database').query;
    try {
        const prev = await runQuery(
            `SELECT universe_date::text AS d FROM hermes_build_status
             WHERE universe_date <= $1::date AND universe_date >= $1::date - 7
               AND EXTRACT(DOW FROM universe_date) NOT IN (0, 6)
             ORDER BY universe_date DESC LIMIT 1`, [etDate]);
        const date = prev.rows[0]?.d;
        if (!date) return null;
        const rows = await runQuery(
            `SELECT symbol, tier FROM hermes_symbol_log
             WHERE universe_date = $1 AND passed = true
             ORDER BY tier ASC NULLS LAST, symbol ASC`, [date]);
        return rows.rows.length > 0 ? { date, symbols: rows.rows.map(r => ({ symbol: r.symbol, tier: r.tier })) } : null;
    } catch (err) {
        console.warn('[HERMES] getLatestHermesSymbols lookup failed:', err.message);
        return null;
    }
}

/** Test hook: seed the in-memory cache. */
function _setCacheForTest({ list, builtAt, universeDate }) {
    cachedStockUniverse = list; lastScreenTime = builtAt; cachedUniverseDate = universeDate;
}

module.exports = {
    getScanTargetSize,
    getLatestHermesSymbols,
    _isCacheValid,
    _setCacheForTest,
    loadRealAvgVolumes, // exported 2026-09-21 for testability
    dropInactiveTickers, // exported 2026-09-20 for testability
    getStockUniverse,
    getStaticSymbolList,
    getStockOnlySymbolList,
    getStocksBySector,
    getTopLiquidStocks,
    passesQuickFilter,
    refreshCache,
    formatMarketCap,
    computeRS,
    getCompletedHermesSymbols,
};
