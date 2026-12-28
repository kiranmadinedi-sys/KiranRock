const YahooFinance = require('yahoo-finance2').default;
const yahooFinance = new YahooFinance();
const marketScreenerService  = require('./marketScreenerService');
const dynamicUniverseService = require('./dynamicUniverseService');
const sectorMetadata         = require('./sectorMetadataService');
const tradingServiceDB = require('./tradingServiceDB');
const userDb = require('./userDatabaseService');
const accountDb = require('./tradingAccountDatabaseService');
const holdingsDb = require('./holdingsDatabaseService');
const tradesDb = require('./tradesDatabaseService');
const { query } = require('../config/database');
const { logger, aiTradingLogger } = require('../utils/logger');
const liquidityGate = require('../utils/liquidityGate');

// Persist live PANTHEON scores to live_score_cache after each scan cycle.
// Signals page reads these and overlays them on the nightly scan scores during market hours.
async function _saveLiveScores(analyzed) {
    if (!analyzed.length) return;
    const today = new Date().toISOString().slice(0, 10);
    // Bulk upsert — one query per stock but runs async after trading logic completes
    await Promise.all(analyzed.map(s =>
        query(
            `INSERT INTO live_score_cache (symbol, scan_date, ai_score, recommendation, live_scored_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (symbol, scan_date) DO UPDATE
             SET ai_score = EXCLUDED.ai_score,
                 recommendation = EXCLUDED.recommendation,
                 live_scored_at = NOW()`,
            [s.symbol, today, s.aiScore ?? null, s.recommendation ?? null]
        ).catch(() => {})
    ));
}
const alertService = require('./telegramAlertService');
const performanceService = require('./performanceMetricsService');
const indicators = require('./technicalIndicators');
const marketRegimeService = require('./marketRegimeService');
const newsSentimentService = require('./newsSentimentService');
const tradeIntelligenceService = require('./tradeIntelligenceService');
const cacheService = require('./cacheService');
// Broker + data abstraction — switch provider/broker via .env without code changes
const brokerService = require('./brokerService');
const stopOrderLock = require('../utils/stopOrderLock');
const selectionExperiment = require('./selectionExperimentService');
const coreHoldings = require('./coreHoldingsService');
const dataProvider  = require('./dataProvider');
const { ensurePhase0Schema, getGlobalTradingControl, getUserTradingControls } = require('./tradingControlService');
const { evaluateGates }   = require('./activationGateService');
const compassService      = require('./compassService');

const precomputedUniverseService = require('./precomputedUniverseService');
const sonarService              = require('./sonarService');
const positionSizingService     = require('./positionSizingService');
const macroRiskService          = require('./macroRiskService');
const geminiPulseService        = require('./geminiPulseService');
const fredMacroService          = require('./fredMacroService');
const redditAltDataService      = require('./redditAltDataService');
const prophetService            = require('./prophetService');
const { detectOraclePatterns }  = require('./patternDetectionService');
const sageService               = require('./sageService');
const vixMonitor                = require('./vixSpikeMonitorService');
const scoreCalibratorService    = require('./scoreCalibratorService');
const oracleService             = require('./oracleService');
const visionService             = require('./visionService');
const agentHealth               = require('./agentHealthService');
const localBrain                = require('./localBrainService');
const scoreSwitch               = require('../utils/scoreComponentSwitch');
const evolveService             = require('./evolveService');
const globalSentimentService    = require('./globalSentimentService');
const platformSettings          = require('./platformSettingsService');

const AI_NEWS_SCORING_ENABLED = (process.env.AI_NEWS_SCORING_ENABLED || 'true').toLowerCase() === 'true';
const SHORT_INTEREST_ENABLED = (process.env.SHORT_INTEREST_ENABLED || 'false').toLowerCase() === 'true';
const MARKET_CAP_SCORING = (process.env.MARKET_CAP_SCORING || 'false').toLowerCase() === 'true';
const _stopMonotonicityLogged = new Map(); // `${userId}:${sym}` → `${day}:${existingStop}` last logged
const AI_NEWS_SCORE_WEIGHT = Math.max(0, Math.min(1, parseFloat(process.env.AI_NEWS_SCORE_WEIGHT || '1')));
const AI_NEWS_MAX_IMPACT = Math.max(0, parseFloat(process.env.AI_NEWS_MAX_IMPACT || '8'));

// ─── REGIME SHIFT TRACKER ─────────────────────────────────────────────────────
// Tracks the last known regime per user so we can detect and alert on transitions.
// key: userId → { regime, regimeType, seenAt }
const _lastRegimePerUser = new Map();

// On a regime downgrade, holds userId → timestamp until which extra defensive
// measures apply (temporary trailing-stop tightening beyond the standard regime scaling,
// which already recomputes every cycle from the *current* regime).
const _regimeDowngradeUntil = new Map();

// Ordinal rank used to detect regime *downgrades* (not just any change).
// Higher = more bullish/risk-on. Ties (e.g. unrecognized labels) default to NEUTRAL.
function _regimeRank(regimeType) {
    const t = (regimeType || '').toUpperCase();
    if (t.includes('BULL_STRONG')) return 4;
    if (t.includes('BULL') || t === 'RISK_ON' || t === 'TRENDING_UP') return 3;
    if (t.includes('BEAR_MILD') || t.includes('BEAR_QUIET')) return 1;
    if (t.includes('BEAR') || t === 'RISK_OFF' || t === 'PANIC') return 0;
    return 2; // NEUTRAL / CHOPPY / unrecognized
}

// ─── SECTOR ROTATION CACHE ────────────────────────────────────────────────────
// Built after each market scan; applied as a score modifier in the next cycle.
// hot  = sectors whose average AI score ≥ 62 (rotating in — tailwind)
// cold = sectors whose average AI score ≤ 42 (rotating out — headwind)
let _sectorRotation = { hot: new Set(), cold: new Set(), scores: {}, updatedAt: 0 };

function refreshSectorRotationCache(allAnalyzed) {
    const buckets = {};
    for (const s of allAnalyzed) {
        const sec = s.sector || 'Unknown';
        if (sec === 'Unknown') continue;
        if (!buckets[sec]) buckets[sec] = [];
        buckets[sec].push(s.aiScore || 50);
    }
    const avgScores = {};
    for (const [sec, scores] of Object.entries(buckets)) {
        avgScores[sec] = scores.reduce((a, b) => a + b, 0) / scores.length;
    }
    const hot  = new Set(Object.entries(avgScores).filter(([, avg]) => avg >= 62).map(([s]) => s));
    const cold = new Set(Object.entries(avgScores).filter(([, avg]) => avg <= 42).map(([s]) => s));
    _sectorRotation = { hot, cold, scores: avgScores, updatedAt: Date.now() };
    if (hot.size > 0 || cold.size > 0) {
        logger.info('[SectorRotation] Cache refreshed', {
            rotating_in:  [...hot],
            rotating_out: [...cold],
            sectorAvg: Object.fromEntries(Object.entries(avgScores).map(([s, v]) => [s, Math.round(v)]))
        });
    }
}

// ─── WEINSTEIN STAGE HELPERS ─────────────────────────────────────────────────
function computeSMA(prices, period) {
    if (!prices || prices.length < period) return null;
    return prices.slice(-period).reduce((a, b) => a + b, 0) / period;
}

/**
 * Determine Weinstein stage from moving averages.
 * Stage 2 = Uptrend (tradeable). Stage 3/4 = Topping/Downtrend (skip).
 * Stage 1 = Basing (watch but no entry).
 */
function deriveWeinSteinStage(price, sma50, sma150, sma200, sma200Rising) {
    if (!sma200) return 1; // insufficient history — treat as neutral
    if (price > sma200 && sma200Rising && (!sma50 || sma50 > sma200)) return 2;
    if (price < sma200 && !sma200Rising) return 4;
    if (sma50 && price < sma50 && price > sma200 && sma200Rising) return 3;
    return 1;
}

/**
 * Enhanced AI Trading Bot Service - PostgreSQL Version
 * Automatically analyzes ALL available stocks and trades autonomously
 */

// Per-cycle ORACLE budget — limits local-LLM (Ollama) calls per scheduler tick to
// control both cost and Ollama queue contention. HERMES RS sort guarantees only the
// highest-momentum stocks use these slots. Cached results (15-min window per symbol,
// shared across users — see ollamaService.js) don't count toward the cap.
//
// This is a GLOBAL budget across the whole tick, not per-user — was previously reset
// to 0 at the top of scanMarketForOpportunities(userId, ...), which enhancedAIScheduler.js
// calls once per user via Promise.all(activeUsers.map(processUser)), i.e. concurrently
// for all active users every tick. Each user's reset wiped out whatever the OTHER
// users' concurrent scans had already spent, so the "budget" never actually limited
// anything under real conditions — it just kept getting replenished mid-flight.
// Confirmed live 2026-09-17/18: 205 of 210 Ollama queue-wait events that day were
// live-vs-live (accounts competing with each other, not batch bleed-through), with
// this single-lane CPU-bound server (no GPU offload — see ollamaService.js) unable to
// do anything but serialize them, up to 7+ minutes of wait for one request. Fixed by
// moving the reset to resetOracleCycleBudget(), called once per tick from
// enhancedAIScheduler.js before dispatching to users, and lowering the default from
// 25 (which, per user, could never really have been enforced anyway) to a real global
// ceiling across however many users are active this tick.
const ORACLE_MAX_PER_CYCLE = Math.max(5, parseInt(process.env.ORACLE_MAX_PER_CYCLE || '15', 10));
let _oracleCycleCount = 0;

// Time budget for the live entry scan, measured from the start of the cycle (the scheduler
// abandons waiting at 4 min — CYCLE_TIMEOUT_MS in enhancedAIScheduler.js). The call-count
// budget above caps HOW MANY ORACLE calls run, but on this single-lane CPU-bound Ollama
// (~60s per generation) even a handful serialize into minutes: 2026-10-05, a 5-symbol batch's
// ORACLE calls waited 20s/78s/114s/175s/235s in the queue, and the zero-holdings account
// (Parvataneni — the only one that ever reaches the full scan) timed out 24 of 25 cycles,
// ~90% every trading day since 2026-09-18, zero trades. Past LIVE_ORACLE_CUTOFF_MS a candidate
// is scored without ORACLE (same degrade as an exhausted budget); an ORACLE call already
// waiting gives up at that same cutoff; past LIVE_SCAN_CUTOFF_MS no new batches start. The
// remaining ~60-90s covers one in-flight generation plus order placement.
const LIVE_ORACLE_CUTOFF_MS = parseInt(process.env.LIVE_ORACLE_CUTOFF_MS || '120000', 10);
const LIVE_SCAN_CUTOFF_MS   = parseInt(process.env.LIVE_SCAN_CUTOFF_MS   || '150000', 10);

// Event-loop delay probe (2026-11-03, observability only): if this process is CPU-starved,
// every await — timeouts included — runs late, which would explain slow data gathering.
// Logs at most once a minute, only when the loop was delayed by more than 1s.
if (process.env.NODE_ENV !== 'test') {
    let _lagMax = 0, _lagTick = Date.now(), _lagLogAt = Date.now();
    setInterval(() => {
        const now = Date.now();
        _lagMax = Math.max(_lagMax, now - _lagTick - 500);
        _lagTick = now;
        if (now - _lagLogAt >= 60000) {
            if (_lagMax > 1000) logger.info('[EventLoop] Delayed', { maxLagMs: _lagMax });
            _lagMax = 0; _lagLogAt = now;
        }
    }, 500).unref();
}

// Candidate rotation (2026-10-31). Each cycle runs out of time after ~8 of its 40 candidates,
// and every cycle restarts at the top of the same score-ordered list, so kmadined analyzed only
// 8-18 distinct stocks a day (414 analyses on 14 symbols on 10-26) and never looked at the rest.
// With rotation, the top SCAN_ROTATION_KEEP_TOP are still re-checked every cycle, and the rest
// continue from where the previous cycle stopped, so the whole list is covered every few cycles.
// Opt-in per account: SCAN_ROTATION_USER_IDS (paper), or strategy_settings.scan_rotation, which a
// live account gets only through an approved scan_rotation request (approvalService).
const SCAN_ROTATION_KEEP_TOP = parseInt(process.env.SCAN_ROTATION_KEEP_TOP || '5', 10);
const _scanCursor = new Map(); // userId -> position in the rotating tail
const scanRotationEnabled = (userId) => (process.env.SCAN_ROTATION_USER_IDS || '')
    .split(',').map(s => s.trim()).filter(Boolean).includes(String(userId));
/** Pure: keep the first keepTop in place, rotate the rest to start at cursor. */
function rotateScanList(list, cursor, keepTop = SCAN_ROTATION_KEEP_TOP) {
    const top = list.slice(0, keepTop), rest = list.slice(keepTop);
    if (!rest.length) return list.slice();
    const off = ((cursor % rest.length) + rest.length) % rest.length;
    return [...top, ...rest.slice(off), ...rest.slice(0, off)];
}

/** Pure: equal sizing (2026-10-31) — the swing sleeve split into slots, scaled by market-wide
 *  risk, never more than the cash still unspent this cycle. */
function equalPositionSize({ sleeve, slots, riskMult = 1, remainingCapital = Infinity }) {
    if (!(sleeve > 0) || !(slots >= 1)) return 0;
    return Math.max(0, Math.min((sleeve / slots) * riskMult, remainingCapital));
}

/** Call once per scheduler tick, before dispatching to users — see ORACLE_MAX_PER_CYCLE comment. */
function resetOracleCycleBudget() {
    _oracleCycleCount = 0;
}

// ─── FOMC / CPI / JOBS-REPORT CALENDAR ────────────────────────────────────────
// Moved to utils/macroEventCalendar.js 2026-11-28 (shared with Blitz). That move also fixed
// December CPI (Dec 10, not Dec 9) and computes "today" in New York time, not UTC.
const { checkFomcWindow, checkMacroReleaseWindow } = require('../utils/macroEventCalendar');

// ─── US MARKET HOLIDAY CALENDAR ───────────────────────────────────────────────
// Moved to utils/marketCalendar.js 2026-09-06 — isMarketOpen() below (and 4 other
// independent reimplementations across the codebase) never actually checked this
// list, only weekday + time-of-day. Now the single source of truth every consumer
// should import instead of re-deriving. First trading day AFTER a holiday has
// lower liquidity, wider spreads, and gap-fill volatility — raise minBuyScore +5.
const { NYSE_HOLIDAYS, isMarketOpen: _isMarketOpenCalendar, marketCloseMinutesET } = require('../utils/marketCalendar');

/**
 * Returns true if today is the first trading day back after a market holiday.
 * Checks the 4 previous calendar days for a holiday (covers Fri holiday → Mon return).
 */
function isPostHolidayReturnDay() {
    const toKey = (d) => d.toISOString().slice(0, 10);
    const today = new Date();
    const dayOfWeek = today.getDay(); // 0=Sun, 1=Mon ... 6=Sat
    // Only relevant on Monday (return from Fri holiday + weekend) or Tuesday (Mon holiday)
    if (dayOfWeek !== 1 && dayOfWeek !== 2) return false;
    // Check the 4 preceding calendar days for a holiday
    for (let i = 1; i <= 4; i++) {
        const d = new Date(today);
        d.setDate(today.getDate() - i);
        if (NYSE_HOLIDAYS.has(toKey(d))) return true;
    }
    return false;
}



/**
 * Options Expiration (OPEX) — 3rd Friday of each month.
 * Gamma unwinding causes violent intraday reversals; swing setups unreliable.
 * Returns { isOpex, isOpexEve, date }.
 */
function checkOpexWindow() {
    const toKey = (d) => d.toISOString().slice(0, 10);

    function thirdFriday(year, month) {
        // month is 0-indexed (JS Date)
        const d = new Date(year, month, 1);
        const firstFriday = ((5 - d.getDay() + 7) % 7) + 1; // day-of-month for first Friday
        return new Date(year, month, firstFriday + 14);       // +14 = third Friday
    }

    const today    = new Date();
    const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1);

    // Check current month and next (handles month boundaries)
    const candidates = [
        thirdFriday(today.getFullYear(), today.getMonth()),
        thirdFriday(today.getFullYear(), today.getMonth() + 1),
    ];

    const todayKey    = toKey(today);
    const tomorrowKey = toKey(tomorrow);

    for (const opexDate of candidates) {
        const opexKey = toKey(opexDate);
        if (opexKey === todayKey)    return { isOpex: true,  isOpexEve: false, date: opexKey };
        if (opexKey === tomorrowKey) return { isOpex: false, isOpexEve: true,  date: opexKey };
    }
    return { isOpex: false, isOpexEve: false, date: null };
}

// ─── GEOPOLITICAL RISK KEYWORDS ──────────────────────────────────────────────
// Matched against individual stock headlines. Keywords indicate macro-level
// shock events that render technical signals unreliable for that symbol.
const GEO_RISK_KEYWORDS = [
    'war', 'invasion', 'military strike', 'sanctions', 'tariff', 'trade war',
    'default', 'debt ceiling', 'government shutdown', 'martial law',
    'terrorist', 'assassination', 'nuclear', 'embargo', 'nationali',
];

// Default risk management configuration
const DEFAULT_RISK_CONFIG = {
    // Position sizing
    maxPositionSize: 0.10,        // Max 10% per stock (was 15% — reduced after June 16 over-deployment)
    minPositionSize: 0.02,        // Min 2% per position
    maxPortfolioRisk: 0.60,       // Max 60% invested (40% cash reserve)

    // Entry/Exit rules
    minBuyScore: 88,              // Quality floor: 88+ required; DB per-user value overrides this default
    stopLoss: -0.05,              // Hard stop at -5% from entry (was -7% — tightened 2026-07-02)
    trailingStopPercent: 0.06,    // Base trailing stop — overridden dynamically by getDynamicTrailingStop()
    takeProfitPercent: 0.20,      // Swing: full exit at 20% gain
    partialTakeProfitPercent: 0.08, // Swing: first 50% exit at 8% gain (reverted — 12% threshold never fired)
    earlyPartialProfitPercent: 0.05, // Swing: early 25% exit at 5% gain (aligns with 1:1 R:R at typical stop distances)

    // Risk limits
    maxOpenPositions: 4,          // Max 4 concurrent positions (was 8 — scale-appropriate for <$10K account)
    minMarketCap: 2000000000,     // Min $2B — covers mega cap + mid cap
    maxDailyTrades: 5,            // Max 5 trades per day (was 10)

    // Volatility management
    maxVix: 30,                   // Don't buy if VIX > 30
    reducePositionsVix: 25,       // Reduce exposure if VIX > 25

    // Diversification
    maxSectorAllocation: 0.20,    // Default fallback cap for unlisted sectors
    maxPositionsPerSector: 1,     // PANTHEON: max 1 position per sector — prevents mass stop-outs when one sector pulls back
    maxGrossExposurePct: 0.75,    // PANTHEON: max 75% of portfolio in open positions
    maxPortfolioBeta: 1.5,        // PANTHEON: halt new buys if weighted beta > 1.5
    dailyLossLimit: -300,         // Stop automation after $300 daily loss (was $1,000 — scale-appropriate)
    maxOrderNotional: 500,        // Hard cap per order: $500 (was $5,000 — prevents runaway buys)
    maxRiskPerTrade: 15,          // Risk-based sizing: cap so no trade risks more than $15 (0.3% of $5K)
    emergencyStopEnabled: false,
    preferredSectors: ['Technology', 'Healthcare', 'Financials', 'Consumer']
};

// ─── SECTOR TRADE PROFILES ────────────────────────────────────────────────────
// Each profile controls stop/target ATR multipliers and the minimum aiScore a stock
// in that sector must reach before it's promoted to a trade opportunity.
//
// AGGRESSIVE — tech/growth names move fast and far; wider stop geometry prevents
//              being shaken out on normal intraday noise, bigger targets capture the move.
// DEFENSIVE  — utilities, staples, REITs are slow-moving, rate-sensitive, and rarely
//              produce Weinstein Stage-2 / momentum signals. minScore of 78 means they
//              almost never pass — eliminating wasted ORACLE budget — without hard-coding
//              any symbol exclusion list that would need manual maintenance.
// STANDARD   — everything else uses the default ATR×1.5/×4.5 geometry.
//
// targetMult values below were widened 2026-09-03 (were 4.0/2.0/3.0) after finding the
// Jones R/R gate (~line 3819, requires >= 2.5) was structurally close to unpassable for
// any stock at/above its 52-week high with a non-floor-capped ATR stop: for that case,
// riskReward = (price + atr*targetMult - price) / (price - (price - atr*stopMult))
//            = targetMult / stopMult  — the ATR and VIX scale both cancel out entirely,
// collapsing to a fixed ratio determined purely by these two constants. The OLD values
// gave exactly 2.0 for AGGRESSIVE (4.0/2.0) and STANDARD (3.0/1.5) — both BELOW the 2.5
// gate — and ~1.67 for DEFENSIVE (2.0/1.2), even worse. Confirmed live 2026-09-03:
// anilboddu1's cycle found 8 real candidates (score up to 100), 6 of 8 rejected for
// "R/R below minimum" with riskReward logged as exactly 2.00 — the gate's own comment
// says it was "raised from 2.0 -> 2.5 for tighter selectivity" without anyone
// correspondingly widening the achievable ceiling, making it near-unpassable system-wide
// (not account-specific) for exactly the new-high breakout setups this system's own
// scoring is designed to prefer. stopMult (real risk/stop distance) is untouched —
// only targetMult (profit-target distance) widened, giving each profile a genuine ~3.0
// ceiling with real margin above the 2.5 gate instead of sitting at or under it.
const SECTOR_TRADE_PROFILES = {
    AGGRESSIVE: {
        name: 'AGGRESSIVE',
        sectors: new Set(['Technology', 'Information Technology', 'Consumer Discretionary', 'Communication Services']),
        stopMult:   2.0,    // ATR × 2.0 — high-beta stocks need breathing room
        targetMult: 6.0,    // ATR × 6.0 — big momentum moves justify wider targets (ceiling 3.0, was 4.0 -> 2.0)
        minScore:   65,
        minVolume:  500000, // liquid names only (high-beta micro-caps are noise)
        maxStopPct: 0.075   // cap: 7.5% max stop — ATR×2.0 on a 3.5% ATR stock = 7%, must allow this room
    },
    DEFENSIVE: {
        name: 'DEFENSIVE',
        sectors: new Set(['Utilities', 'Consumer Staples', 'Consumer Defensive', 'Real Estate']),
        stopMult:   1.2,    // ATR × 1.2 — tight, small ATR stocks
        targetMult: 3.6,    // ATR × 3.6 — limited momentum upside (ceiling 3.0, was 2.0 -> ~1.67)
        minScore:   78,     // high bar → effectively opt-out of momentum scanner
        minVolume:  150000, // utilities naturally trade lower volume
        maxStopPct: 0.04    // 4% max — low-vol defensive; more than enough for ATR×1.2
    },
    STANDARD: {
        name: 'STANDARD',
        sectors: null,      // fallback for all other sectors
        stopMult:   1.5,
        targetMult: 4.5,    // ceiling 3.0, was 3.0 -> 2.0
        minScore:   65,
        minVolume:  200000,
        maxStopPct: 0.06    // 6% max — ATR×1.5 on a 3.5% ATR stock = 5.25%, need some headroom
    }
};

function getSectorTradeProfile(sector) {
    if (!sector || sector === 'Unknown') return SECTOR_TRADE_PROFILES.STANDARD;
    if (SECTOR_TRADE_PROFILES.AGGRESSIVE.sectors.has(sector)) return SECTOR_TRADE_PROFILES.AGGRESSIVE;
    if (SECTOR_TRADE_PROFILES.DEFENSIVE.sectors.has(sector))  return SECTOR_TRADE_PROFILES.DEFENSIVE;
    return SECTOR_TRADE_PROFILES.STANDARD;
}

// Per-sector max portfolio allocation (fraction of total portfolio value).
// Tech capped tighter because AAPL/MSFT/NVDA/AMD/AVGO move together — 1 rally = 5 "signals".
// Utilities capped tightest — single macro driver (rates), no diversification benefit within sector.
// Falls back to DEFAULT_RISK_CONFIG.maxSectorAllocation for any sector not listed here.
const SECTOR_MAX_ALLOCATION = {
    'Technology':             0.25,
    'Information Technology': 0.25,
    'Utilities':              0.10,
    'Healthcare':             0.15,
    'Health Care':            0.15,
    'Financials':             0.15,
    'Financial Services':     0.15,
    'Energy':                 0.15,
    'Consumer Discretionary': 0.20,
    'Consumer Staples':       0.20,
    'Consumer':               0.20,
    'Industrials':            0.20,
    'Communication Services': 0.20,
    'Real Estate':            0.15,
    'Materials':              0.15,
    'Basic Materials':        0.15,
};

/**
 * Get user's risk configuration from database
 */
async function getUserRiskConfig(userId) {
    try {
        await ensurePhase0Schema();
        const result = await query(
            'SELECT * FROM risk_configs WHERE user_id = $1',
            [userId]
        );
        
        if (result.rows[0]) {
            const dbConfig = result.rows[0];
            return {
                maxPositionSize: parseFloat(dbConfig.max_position_size),
                minPositionSize: parseFloat(dbConfig.min_position_size),
                maxPortfolioRisk: parseFloat(dbConfig.max_portfolio_risk),
                minBuyScore: dbConfig.min_buy_score,
                stopLoss: parseFloat(dbConfig.stop_loss),
                trailingStopPercent: parseFloat(dbConfig.trailing_stop_percent),
                takeProfitPercent: parseFloat(dbConfig.take_profit_percent),
                partialTakeProfitPercent: parseFloat(dbConfig.partial_take_profit_percent),
                maxOpenPositions: dbConfig.max_open_positions,
                minMarketCap: dbConfig.min_market_cap,
                maxDailyTrades: dbConfig.max_daily_trades,
                maxVix: parseFloat(dbConfig.max_vix),
                reducePositionsVix: parseFloat(dbConfig.reduce_positions_vix),
                maxSectorAllocation: parseFloat(dbConfig.max_sector_allocation),
                dailyLossLimit: parseFloat(dbConfig.daily_loss_limit),
                maxOrderNotional: parseFloat(dbConfig.max_order_notional),
                maxRiskPerTrade: dbConfig.max_risk_per_trade != null ? parseFloat(dbConfig.max_risk_per_trade) : DEFAULT_RISK_CONFIG.maxRiskPerTrade,
                maxGrossExposurePct: parseFloat(dbConfig.max_gross_exposure_pct ?? 0.75),
                emergencyStopEnabled: dbConfig.emergency_stop_enabled === true,
                extendedHoursEnabled: dbConfig.extended_hours_enabled === true
            };
        }

        return DEFAULT_RISK_CONFIG;
    } catch (err) {
        logger.error('Error getting risk config', { error: err.message, userId });
        return DEFAULT_RISK_CONFIG;
    }
}

// ─── BLEEDING SYMBOL GATE ─────────────────────────────────────────────────────
/**
 * Returns the set of symbols that are consistently losing for this user
 * over the last 30 days. A symbol is "bleeding" when:
 *   - It has ≥ 3 completed sell trades in 30 days, AND
 *   - Its loss rate is ≥ 60%  (more than 3 losses per 5 trades)
 *
 * Cached per-user for 4 hours so this doesn't hit DB on every scan cycle.
 * @param {string} userId
 * @returns {Set<string>} — set of blocked symbol strings (uppercase)
 */
const _bleedingSymbolsCache = new Map(); // userId → { symbols: Set, fetchedAt: Date }
// Prevents duplicate sell executions when position manager runs concurrently.
// Key format: `${userId}:${symbol}`
const _sellInProgress = new Set();

// ─── ORDER RATE LIMITER ───────────────────────────────────────────────────────
// Tracks how many buy orders have been submitted today per symbol and per account.
// Resets automatically when the calendar date changes (checked on each access).
// Configurable via .env:
//   MAX_ORDERS_PER_SYMBOL_PER_DAY=1   (default: 1 — one entry attempt per ticker per day)
//   MAX_ORDERS_PER_ACCOUNT_PER_DAY=20 (default: 20 — caps total daily order volume)
const _orderCountBySymbol  = new Map(); // `${userId}:${symbol}` → { date, count }
const _orderCountByAccount = new Map(); // userId → { date, count }

function _getRateLimitDate() { return new Date().toISOString().slice(0, 10); }

function _incrementOrderCount(userId, symbol) {
    const today = _getRateLimitDate();
    const symKey = `${userId}:${symbol}`;
    const symEntry = _orderCountBySymbol.get(symKey);
    _orderCountBySymbol.set(symKey, {
        date: today,
        count: (symEntry?.date === today ? symEntry.count : 0) + 1
    });
    const accEntry = _orderCountByAccount.get(userId);
    _orderCountByAccount.set(userId, {
        date: today,
        count: (accEntry?.date === today ? accEntry.count : 0) + 1
    });
}

function _checkOrderRateLimit(userId, symbol) {
    const today = _getRateLimitDate();
    const maxPerSymbol  = parseInt(process.env.MAX_ORDERS_PER_SYMBOL_PER_DAY  || '1',  10);
    const maxPerAccount = parseInt(process.env.MAX_ORDERS_PER_ACCOUNT_PER_DAY || '20', 10);

    const symEntry = _orderCountBySymbol.get(`${userId}:${symbol}`);
    if (symEntry?.date === today && symEntry.count >= maxPerSymbol) {
        return { allowed: false, reason: `symbol daily limit (${maxPerSymbol})`, count: symEntry.count };
    }
    const accEntry = _orderCountByAccount.get(userId);
    if (accEntry?.date === today && accEntry.count >= maxPerAccount) {
        return { allowed: false, reason: `account daily limit (${maxPerAccount})`, count: accEntry.count };
    }
    return { allowed: true };
}
// Rate-limits "AI TRADING STARTED" Telegram alert to once per hour per user.
// Key: userId, value: timestamp of last send
const _tradingStartedLastSent = new Map();
// Persists exit-pending state ACROSS cycles so that a position that was just
// sold (but may still appear in DB while broker settles) doesn't re-trigger.
// Key: `${userId}:${symbol}`, Value: expiry timestamp (ms)
const _exitPending = new Map();

// ─── SYSTEM HEALTH MULTIPLIER CACHE ──────────────────────────────────────────
// 30-min TTL; aggregates win-rate trend + alpha decay signal into a size multiplier.
// userId → { multiplier: number, fetchedAt: number }
const _systemHealthCache = new Map();

// ─── DISTRESS MODE TRACKER ────────────────────────────────────────────────────
// Tracks whether distress mode was active last cycle so we can alert on recovery.
// userId → boolean
const _distressActiveCache = new Map();

// ─── GATE TRIGGER STATS ───────────────────────────────────────────────────────
// Per-user daily counters for each gate — reset when the date changes.
// Used by EOD digest to report how often each gate blocked trading.
// userId → { date: string, edgeGate: number, volumeGate: number, regimeCap: number, distressMode: number }
const _gateStats = new Map();

// ─── INTRADAY VOLUME PACE ─────────────────────────────────────────────────────
// quote.volume is today's volume SO FAR; quote.avgVolume is a FULL day. Before 2026-11-09 the
// VolumeGate compared them directly, so in NEUTRAL/CHOPPY/BEAR it blocked nearly every buy until
// late afternoon (11-06: 38/39 rejections; 11-09 +2% day: median ratio 0.12 by 9:30 CT).
// Typical cumulative share of a day's volume by minutes after the 9:30 ET open (U-shaped day).
const _VOLUME_CURVE = [[0, 0], [30, 0.13], [60, 0.21], [120, 0.33], [180, 0.43], [240, 0.52], [300, 0.62], [360, 0.78], [390, 1]];
const _MIN_VOLUME_FRACTION = 0.10;   // first ~20 min: don't let a handful of prints read as a surge

/** Expected fraction of a full day's volume traded by `now`; 1 outside regular hours (= raw ratio). */
function _sessionVolumeFraction(now = new Date()) {
    const et = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
    const mins = et.getHours() * 60 + et.getMinutes() - 570;
    if (mins <= 0 || mins >= 390) return 1;
    for (let i = 1; i < _VOLUME_CURVE.length; i++) {
        const [m1, f1] = _VOLUME_CURVE[i], [m0, f0] = _VOLUME_CURVE[i - 1];
        if (mins <= m1) return Math.max(_MIN_VOLUME_FRACTION, f0 + (f1 - f0) * (mins - m0) / (m1 - m0));
    }
    return 1;
}

function _bumpGateStat(userId, gate) {
    const today = new Date().toDateString();
    let s = _gateStats.get(userId);
    if (!s || s.date !== today) {
        s = { date: today, edgeGate: 0, volumeGate: 0, regimeCap: 0, distressMode: 0 };
        _gateStats.set(userId, s);
    }
    s[gate] = (s[gate] || 0) + 1;
}

/** Returns today's gate trigger counts for a user (null if no data yet). */
function getGateStats(userId) {
    const s = _gateStats.get(userId);
    if (!s) return null;
    const today = new Date().toDateString();
    return s.date === today ? { ...s } : null;
}

// ─── TRADE REJECTION LOG — shadow-portfolio groundwork ────────────────────────
// Records which gate blocked a candidate that had already cleared the score
// threshold (a real opportunity, not just noise). Global (not per-user) — last
// gate to reject a symbol on a given day wins via upsert. Fire-and-forget: never
// let logging a rejection reason block or slow down the buy loop itself.
//
// SHADOW-TRADE EXTENSION (2026-09-07): the log above answers "why was this
// rejected" but never "what happened to the price afterward" — the actual
// question that tells you whether a gate is protecting the account or costing
// it real money. For any rejection with a genuinely tradeable score, also hand
// off to shadowTradeService, which tracks forward MFE/MAE/N-day return as if
// the trade had been taken. Gated by score so routine, low-conviction
// rejections (most of them) don't get tracked — only ones worth asking
// "should this gate have let it through?" about.
//
// LOWERED 85 -> 65 (2026-09-08) building Gate Alpha Attribution: the report
// compares actual BUYs against rejected STRONG BUY/BUY candidates, but BUY
// itself starts at score 65 (STRONG BUY at 75) — the old 85 floor silently
// excluded the entire 65-84 range from ever being tracked, which is most of
// the population the report needs. Logging-threshold only; does not change
// any actual gate/scoring/execution decision.
const SHADOW_TRADE_MIN_SCORE = 65;

// Broker-rejected buys (2026-12-28, BEPC): Alpaca marked BEPC inactive/not
// tradable, the first buy got a 422, and every later cycle picked it again and
// hit the duplicate-order block — ~30 wasted attempts on the live account.
// After a broker rejection the symbol is skipped for that account for the rest
// of the trading day (ET). In memory only: a restart clears it, which is fine.
const _brokerRejectedBuys = new Map(); // `${userId}:${SYMBOL}` -> ET date
function _etDay() { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); }
function _isBrokerRejection(msg) {
    return /status code 4(03|22)|Duplicate order blocked|not tradable|not active|asset .* (is )?not/i.test(String(msg || ''));
}
function _markBrokerRejected(userId, symbol) {
    _brokerRejectedBuys.set(`${userId}:${String(symbol).toUpperCase()}`, _etDay());
}
function _wasBrokerRejectedToday(userId, symbol) {
    return _brokerRejectedBuys.get(`${userId}:${String(symbol).toUpperCase()}`) === _etDay();
}

function _recordRejection(opportunity, userId, reason, detail) {
    const symbol = opportunity.symbol;
    const today  = new Date().toISOString().slice(0, 10);
    query(`
        INSERT INTO trade_rejection_log (rejection_date, symbol, reason, detail)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (rejection_date, symbol) DO UPDATE SET
            reason     = EXCLUDED.reason,
            detail     = EXCLUDED.detail,
            updated_at = NOW()
    `, [today, symbol, reason, detail || null]).catch(err => {
        logger.debug('[RejectionLog] Failed to record rejection', { symbol, reason, error: err.message });
    });

    const score = opportunity.aiScore || opportunity.confidence || 0;
    if (score >= SHADOW_TRADE_MIN_SCORE) {
        try {
            require('./shadowTradeService').recordShadowTrade(opportunity, userId, reason, detail)
                .catch(err => logger.debug('[ShadowTrade] Failed to record', { symbol, reason, error: err.message }));
        } catch (_) { /* never let this block the buy loop */ }
    }
}

async function getBleedingSymbols(userId) {
    const cached = _bleedingSymbolsCache.get(userId);
    if (cached && (Date.now() - cached.fetchedAt) < 4 * 60 * 60 * 1000) {
        return cached.symbols;
    }
    try {
        const since = new Date();
        since.setDate(since.getDate() - 30);
        const res = await query(`
            WITH buy_avg AS (
                SELECT user_id, symbol, AVG(price) AS avg_buy_price
                FROM trades WHERE action = 'BUY' AND trade_date >= $2
                GROUP BY user_id, symbol
            ),
            pnl_trades AS (
                SELECT s.symbol,
                       CASE WHEN (s.total - b.avg_buy_price * s.quantity) > 0 THEN 1 ELSE 0 END AS win,
                       CASE WHEN (s.total - b.avg_buy_price * s.quantity) <= 0 THEN 1 ELSE 0 END AS loss
                FROM trades s
                JOIN buy_avg b ON s.user_id = b.user_id AND s.symbol = b.symbol
                WHERE s.action = 'SELL' AND s.user_id = $1 AND s.trade_date >= $2
            )
            SELECT symbol,
                   SUM(win)  AS wins,
                   SUM(loss) AS losses,
                   COUNT(*)  AS total
            FROM pnl_trades
            GROUP BY symbol
            HAVING COUNT(*) >= 3 AND SUM(loss)::float / COUNT(*) >= 0.6
        `, [userId, since.toISOString().split('T')[0]]);

        const blocked = new Set(res.rows.map(r => r.symbol.toUpperCase()));
        _bleedingSymbolsCache.set(userId, { symbols: blocked, fetchedAt: Date.now() });
        if (blocked.size > 0) {
            logger.warn('[BleedingGate] Blocking chronically losing symbols', {
                userId, symbols: [...blocked]
            });
        }
        return blocked;
    } catch (err) {
        logger.error('[BleedingGate] Error fetching bleeding symbols', { error: err.message });
        return new Set();
    }
}

/**
 * Meta-strategy health multiplier (30-min cache).
 *
 * Reads recent trade outcomes and alpha-decay signals to produce a position-size
 * multiplier between 0.5 (system under stress) and 1.0 (fully healthy).
 *
 * Signal scoring:
 *   -0.15  recent 7-day WR < 40% AND prior 7-day WR >= 50%   (short-term decline)
 *   -0.15  overall 14-day WR < 35%                            (prolonged weakness)
 *   -0.20  ≥2 setup families with alpha decay (30d WR drops >15 pts vs prior 60d)
 *
 * Scores sum; multiplier = max(0.5, 1.0 + total_penalty).
 *
 * 2026-09-19: both queries below filtered `decision_phase = 'EXIT'`, a value
 * that has never existed in trade_decision_journal's CHECK constraint
 * (CANDIDATE/EXECUTED/CLOSED only) — present since the table and this
 * function were introduced together on 2026-06-05. Every query silently
 * matched zero rows, so `multiplier` never left its 1.0 default: this
 * position-size safety brake has never actually engaged for any account,
 * including through kmadined's Sept losing stretch. Fixed to 'CLOSED'.
 */
async function getSystemHealthMultiplier(userId) {
    const cached = _systemHealthCache.get(userId);
    if (cached && (Date.now() - cached.fetchedAt) < 30 * 60 * 1000) {
        return cached.multiplier;
    }

    let multiplier = 1.0;
    try {
        const { query } = require('../config/database');

        // Recent win-rate trend: last 7 days vs prior 7 days
        const wrRes = await query(`
            SELECT
                ROUND(AVG(CASE WHEN created_at >= NOW() - INTERVAL '7 days'  AND pnl IS NOT NULL
                               THEN CASE WHEN pnl > 0 THEN 100.0 ELSE 0 END END)::numeric, 1) AS wr_recent,
                ROUND(AVG(CASE WHEN created_at <  NOW() - INTERVAL '7 days'
                               AND  created_at >= NOW() - INTERVAL '14 days' AND pnl IS NOT NULL
                               THEN CASE WHEN pnl > 0 THEN 100.0 ELSE 0 END END)::numeric, 1) AS wr_prior,
                ROUND(AVG(CASE WHEN created_at >= NOW() - INTERVAL '14 days' AND pnl IS NOT NULL
                               THEN CASE WHEN pnl > 0 THEN 100.0 ELSE 0 END END)::numeric, 1) AS wr_14d,
                COUNT(CASE WHEN created_at >= NOW() - INTERVAL '7 days' AND pnl IS NOT NULL THEN 1 END) AS n_recent
            FROM trade_decision_journal
            WHERE user_id = $1 AND decision_phase = 'CLOSED'
        `, [userId]);

        const { wr_recent, wr_prior, wr_14d, n_recent } = wrRes.rows[0] || {};
        const wrRecent = parseFloat(wr_recent);
        const wrPrior  = parseFloat(wr_prior);
        const wr14d    = parseFloat(wr_14d);
        const nRecent  = parseInt(n_recent) || 0;

        if (nRecent >= 3 && !isNaN(wrRecent) && !isNaN(wrPrior) && wrPrior >= 50 && wrRecent < 40) {
            multiplier -= 0.15; // short-term decline
        }
        if (nRecent >= 3 && !isNaN(wr14d) && wr14d < 35) {
            multiplier -= 0.15; // prolonged weakness
        }

        // Alpha decay across setup families (30d vs prior 60d)
        const decayRes = await query(`
            SELECT
                COALESCE(setup_family, 'unknown') AS setup_family,
                SUM(CASE WHEN created_at >= NOW() - INTERVAL '30 days' THEN 1 ELSE 0 END)               AS n_30d,
                SUM(CASE WHEN created_at >= NOW() - INTERVAL '30 days' AND pnl > 0 THEN 1 ELSE 0 END)   AS w_30d,
                SUM(CASE WHEN created_at <  NOW() - INTERVAL '30 days' THEN 1 ELSE 0 END)               AS n_prior,
                SUM(CASE WHEN created_at <  NOW() - INTERVAL '30 days' AND pnl > 0 THEN 1 ELSE 0 END)   AS w_prior
            FROM trade_decision_journal
            WHERE user_id = $1 AND decision_phase = 'CLOSED' AND pnl IS NOT NULL
              AND created_at >= NOW() - INTERVAL '90 days'
            GROUP BY 1
        `, [userId]);

        let decayingFamilies = 0;
        for (const r of decayRes.rows) {
            const n30 = parseInt(r.n_30d) || 0;
            const nPr = parseInt(r.n_prior) || 0;
            if (n30 < 3 || nPr < 3) continue;
            const wr30 = Math.round(parseInt(r.w_30d) / n30 * 100);
            const wrPr = Math.round(parseInt(r.w_prior) / nPr * 100);
            if (wr30 < wrPr - 15) decayingFamilies++;
        }
        if (decayingFamilies >= 2) {
            multiplier -= 0.20; // broad alpha decay
        }

        multiplier = Math.max(0.5, multiplier);
        if (multiplier < 1.0) {
            logger.warn('[HealthMultiplier] System under stress — reducing position size', {
                userId, multiplier, wrRecent, wrPrior, wr14d, decayingFamilies
            });
        }
    } catch (err) {
        logger.warn('[HealthMultiplier] Error computing multiplier — defaulting to 1.0', { error: err.message });
        multiplier = 1.0;
    }

    _systemHealthCache.set(userId, { multiplier, fetchedAt: Date.now() });
    return multiplier;
}

// ─── KELLY CRITERION POSITION SIZING ─────────────────────────────────────────
/**
 * Calculate optimal position size using half-Kelly Criterion.
 *
 * Kelly fraction  = W - (1-W)/R   where W = win rate, R = avg win / avg loss
 * Half-Kelly      = Kelly * 0.5   (standard safety factor)
 * Result is capped at maxPct of bankroll (default 20%).
 *
 * Returns null if insufficient data — caller should fall back to default sizing.
 *
 * @param {number} winRate    — historical win rate as percentage (e.g. 55)
 * @param {number} avgWin     — average dollar gain per winning trade (positive)
 * @param {number} avgLoss    — average dollar loss per losing trade  (negative)
 * @param {number} bankroll   — total account value in dollars
 * @param {number} maxPct     — hard cap on position as fraction of bankroll
 * @returns {number|null}     — position size in dollars, or null
 */
function kellyPositionSize(winRate, avgWin, avgLoss, bankroll, maxPct = 0.20) {
    if (winRate == null || avgWin == null || avgLoss == null || bankroll <= 0) return null;
    const W = winRate / 100;
    const absLoss = Math.abs(avgLoss);
    if (absLoss === 0) return null;
    const R = avgWin / absLoss;           // reward-to-risk ratio
    const kelly = W - (1 - W) / R;       // Kelly fraction
    const halfKelly = kelly * 0.5;        // half-Kelly for robustness
    const fraction = Math.max(0, Math.min(halfKelly, maxPct));
    return bankroll * fraction;
}

function deriveStockSetupFamily({ momentum, relativeStrength, highProximity, rsi, stochRSI, macdSignal, newsSentiment, distFromSma20Pct }) {
    if (relativeStrength > 8 && highProximity >= 0.95) {
        return 'breakout_leader';
    }

    if (rsi < 35 || (stochRSI !== null && stochRSI < 20)) {
        // Oversold AND pulled back to SMA20 zone → cleaner mean reversion setup
        if (distFromSma20Pct !== undefined && distFromSma20Pct <= -3 && distFromSma20Pct >= -15) {
            return 'mean_reversion_bounce';
        }
        return 'oversold_reversal';
    }

    if (momentum > 0.01 && macdSignal === 'Bullish') {
        return 'trend_following';
    }

    if (newsSentiment >= 35 && momentum > 0) {
        return 'news_momentum';
    }

    return 'quality_continuation';
}

// ─── CONSECUTIVE LOSS CIRCUIT BREAKER ────────────────────────────────────────
/**
 * Planned liquidations are not stop-losses (2026-11-30): the owner-decided satellite wind-down
 * sold 8 names at a loss and the daily breaker counted them as "8 stop-losses fired", halting
 * paper entries for the day. Matched on the trades.notes text these exits are recorded with.
 */
const PLANNED_LIQUIDATION_SQL = `COALESCE(notes, '') ILIKE 'Satellite%'`;

/** Daily-breaker alert goes out once per account per ET day; returns true the first time. */
const _breakerAlertSent = new Map();
function shouldSendBreakerAlert(userId, now = new Date()) {
    const day = now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    if (_breakerAlertSent.get(String(userId)) === day) return false;
    _breakerAlertSent.set(String(userId), day);
    return true;
}

/**
 * Check for consecutive losses and return a size multiplier and halt flag.
 * Rules (env-configurable fallbacks):
 *   streak >= CIRCUIT_HALT_STREAK (default 5) → halt new buys
 *   streak >= CIRCUIT_REDUCE_STREAK (default 3) → halve position sizes
 *
 * @returns {{ multiplier: number, halt: boolean, streak: number }}
 */
async function checkLossStreakBreaker(userId) {
    const haltAt   = parseInt(process.env.CIRCUIT_HALT_STREAK   || '5');
    const reduceAt = parseInt(process.env.CIRCUIT_REDUCE_STREAK || '3');

    const streak = await performanceService.getConsecutiveLosses(userId);

    if (streak >= haltAt) {
        logger.warn('[CircuitBreaker] HALT — consecutive losses reached halt threshold', {
            userId, streak, haltAt
        });
        return { multiplier: 0, halt: true, streak };
    }
    if (streak >= reduceAt) {
        logger.warn('[CircuitBreaker] REDUCE — consecutive losses, halving position sizes', {
            userId, streak, reduceAt
        });
        return { multiplier: 0.5, halt: false, streak };
    }
    return { multiplier: 1.0, halt: false, streak };
}

// ─── CORRELATION RISK MATRIX ──────────────────────────────────────────────────
/**
 * Compute Pearson correlation between two return series of equal length.
 */
function pearsonCorrelation(a, b) {
    const n = a.length;
    if (n < 10) return 0;
    const meanA = a.reduce((s, v) => s + v, 0) / n;
    const meanB = b.reduce((s, v) => s + v, 0) / n;
    let num = 0, denomA = 0, denomB = 0;
    for (let i = 0; i < n; i++) {
        const da = a[i] - meanA;
        const db = b[i] - meanB;
        num    += da * db;
        denomA += da * da;
        denomB += db * db;
    }
    const denom = Math.sqrt(denomA * denomB);
    return denom === 0 ? 0 : num / denom;
}

/**
 * Fetch 60-day daily returns for a symbol (cached 4 hours).
 * Returns array of log-returns or empty array on failure.
 */
async function getReturns60d(symbol) {
    const cacheKey = `returns60d_${symbol}`;
    const cached = cacheService.get(cacheKey);
    if (cached) return cached;

    try {
        const bars = await dataProvider.getBars(symbol, '1d', 70);
        const closes = bars.map(b => b.close).filter(Boolean);
        const returns = [];
        for (let i = 1; i < closes.length; i++) {
            returns.push((closes[i] - closes[i - 1]) / closes[i - 1]);
        }
        cacheService.set(cacheKey, returns, 4 * 60 * 60 * 1000);
        return returns;
    } catch {
        return [];
    }
}

/**
 * Fetch 60-day SPY return series (cached 15 min — shared with beta computations).
 */
async function getSPYReturns60d() {
    const cacheKey = 'spy_returns_60d';
    const cached = cacheService.get(cacheKey);
    if (cached) return cached;

    try {
        const bars = await dataProvider.getBars('SPY', '1d', 70);
        const closes = bars.map(b => b.close).filter(Boolean);
        const returns = [];
        for (let i = 1; i < closes.length; i++) returns.push((closes[i] - closes[i - 1]) / closes[i - 1]);
        cacheService.set(cacheKey, returns, 15 * 60 * 1000);
        return returns;
    } catch {
        return [];
    }
}

/** Compute beta of stock returns relative to market returns. Returns 1.0 on insufficient data. */
function computeBeta(stockReturns, marketReturns) {
    const len = Math.min(stockReturns.length, marketReturns.length);
    if (len < 10) return 1.0;

    const s = stockReturns.slice(-len);
    const m = marketReturns.slice(-len);
    const meanS = s.reduce((a, b) => a + b, 0) / len;
    const meanM = m.reduce((a, b) => a + b, 0) / len;

    let cov = 0, varM = 0;
    for (let i = 0; i < len; i++) {
        cov  += (s[i] - meanS) * (m[i] - meanM);
        varM += (m[i] - meanM) * (m[i] - meanM);
    }
    return varM === 0 ? 1.0 : Math.max(0, Math.min(4, cov / varM)); // clamp 0-4
}

/**
 * Compute portfolio-level beta (weighted by market value) relative to SPY.
 * Caps at 10 holdings to avoid excessive API calls.
 */
async function computePortfolioBeta(holdings, totalPortfolioValue) {
    if (holdings.length === 0 || totalPortfolioValue <= 0) return 0;

    const spyReturns = await getSPYReturns60d().catch(() => []);
    if (spyReturns.length < 10) return 1.0;

    const tracked = holdings.slice(0, 10);
    const stockReturnsList = await Promise.all(tracked.map(h => getReturns60d(h.symbol)));

    let weightedBeta = 0;
    tracked.forEach((h, i) => {
        const weight = (h.marketValue || 0) / totalPortfolioValue;
        const beta   = computeBeta(stockReturnsList[i], spyReturns);
        weightedBeta += weight * beta;
    });
    return Number(weightedBeta.toFixed(2));
}

/**
 * Returns true if newSymbol is correlated (> threshold) with too many existing holdings.
 * Prevents over-concentration in stocks that move together.
 *
 * @param {string[]} heldSymbols    — symbols currently in portfolio
 * @param {string}   newSymbol      — candidate to buy
 * @param {number}   threshold      — correlation threshold (default 0.70)
 * @param {number}   maxCorrelated  — max holdings that can be correlated with new (default 3)
 */
async function isTooCorrelated(heldSymbols, newSymbol, threshold = 0.70, maxCorrelated = 3) {
    if (heldSymbols.length === 0) return false;

    try {
        const [newReturns, ...heldReturns] = await Promise.all([
            getReturns60d(newSymbol),
            ...heldSymbols.slice(0, 15).map(s => getReturns60d(s)) // cap at 15 to limit calls
        ]);

        if (newReturns.length < 10) return false;

        let correlatedCount = 0;
        for (let i = 0; i < heldReturns.length; i++) {
            const h = heldReturns[i];
            if (h.length < 10) continue;
            // Align lengths
            const len = Math.min(newReturns.length, h.length);
            const corr = pearsonCorrelation(
                newReturns.slice(-len),
                h.slice(-len)
            );
            if (corr > threshold) correlatedCount++;
            if (correlatedCount >= maxCorrelated) return true;
        }
        return false;
    } catch {
        return false; // don't block on error
    }
}

// Slippage-multiplier cache — symbol -> { multiplier, sampleSize, avgSlip, fetchedAt }.
// 1hr TTL: this symbol's own trade history changes at most a few times a day, no need
// to hit the DB on every scan cycle for the same name.
const _slippageMultiplierCache = new Map();
const SLIPPAGE_CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * Real-time slippage feedback loop — added 2026-08-27.
 *
 * Root problem: slippage_pct has been recorded on every fill for a while, but only ever
 * surfaced in the Friday-only Weekly Parameter Health Check report — a human has to read
 * it and manually decide to act. No automatic feedback into sizing. Found while discussing
 * lowering HERMES_MIN_AVG_VOLUME to admit more (necessarily thinner) tickers: that's
 * exactly the direction where execution cost erodes edge fastest, and until now nothing
 * would notice in real time if a specific symbol's actual fills were chronically worse
 * than its score implied.
 *
 * Requires MIN_SAMPLES trades before applying any penalty — with only ~37 slippage-tagged
 * trades system-wide as of this writing, most symbols have 1-2 fills, nowhere near enough
 * to distinguish real chronic slippage from one noisy print. Defaults to a neutral 1.0
 * multiplier (no reward, no penalty) whenever data is too thin or the query fails —
 * this loop should only ever shrink size on real evidence, never block a trade outright
 * (that's a separate, larger decision this file doesn't make unilaterally).
 *
 * @param {string} symbol
 * @returns {Promise<{ multiplier: number, sampleSize: number, avgSlipPct: number|null }>}
 */
async function getSlippageSizeMultiplier(symbol) {
    const cached = _slippageMultiplierCache.get(symbol);
    if (cached && Date.now() - cached.fetchedAt < SLIPPAGE_CACHE_TTL_MS) return cached;

    const neutral = { multiplier: 1.0, sampleSize: 0, avgSlipPct: null, fetchedAt: Date.now() };
    const MIN_SAMPLES = 3;

    try {
        const res = await query(
            `SELECT AVG(ABS(slippage_pct)) AS avg_slip, COUNT(*) AS n
             FROM trades
             WHERE symbol = $1
               AND slippage_pct IS NOT NULL
               AND trade_date >= NOW() - INTERVAL '90 days'`,
            [symbol]
        );
        const n = parseInt(res.rows[0]?.n || 0, 10);
        if (n < MIN_SAMPLES) {
            _slippageMultiplierCache.set(symbol, neutral);
            return neutral;
        }

        const avgSlipPct = parseFloat(res.rows[0].avg_slip);
        // Tiers set against this account's own observed distribution (2026-08-27): overall
        // avg across all symbols was ~0.014%, but a handful of thinner names (NTNX 0.61%,
        // LNG 0.52%, GOLD 0.38%) ran 25-45x that. Below 0.10% is unremarkable; above 0.60%
        // is already a clear outlier worth meaningfully sizing down, not just noting.
        const multiplier = avgSlipPct >= 0.60 ? 0.40 :
                            avgSlipPct >= 0.40 ? 0.55 :
                            avgSlipPct >= 0.25 ? 0.75 :
                            avgSlipPct >= 0.10 ? 0.90 : 1.0;

        const result = { multiplier, sampleSize: n, avgSlipPct, fetchedAt: Date.now() };
        _slippageMultiplierCache.set(symbol, result);
        if (multiplier < 1.0) {
            logger.info(`[SlippageGuard] ${symbol}: avg ${avgSlipPct.toFixed(3)}% over ${n} fills — sizing at ${(multiplier * 100).toFixed(0)}%`);
        }
        return result;
    } catch (err) {
        logger.warn(`[SlippageGuard] ${symbol} lookup failed: ${err.message} — using neutral multiplier`);
        return neutral;
    }
}

// High-water mark per userId — reset on process restart (safe: resets protection to current value)
const _portfolioPeaks = new Map();
const _lastPortfolioValue = new Map(); // last accepted reading per user, for the jump guard
const _pendingJump = new Map();

/**
 * Drawdown Level 2 (paper-only mode) applies to live accounts only. Uses the account's own
 * paper/live flag, not the server-wide ALPACA_PAPER env; unreadable credentials count as live.
 */
async function drawdownBlocksLiveBuys(userId, drawdownState) {
    if (!drawdownState?.paperOnly) return false;
    const creds = await userDb.getUserAlpacaCredentials(userId).catch(() => ({ isPaper: false }));
    return creds?.isPaper === false;
}

/**
 * 3-level portfolio drawdown circuit breaker (PANTHEON RISK_POLICY).
 *
 * Level 1 — REDUCE  (drawdown_reduce_pct,  default  5%): halve new position sizes.
 * Level 2 — PAPER   (drawdown_paper_pct,   default 10%): block live new buys; manage exits only.
 * Level 3 — HALT    (drawdown_halt_pct,    default 15%): stop ALL new buy activity.
 *
 * Returns { halt, paperOnly, reduceSizing, drawdownPct }
 * Callers check halt/paperOnly before placing any new buy; reduceSizing before sizing.
 */
async function checkMaxDrawdown(userId, currentPortfolioValue) {
    try {
        const REDUCE_PCT = parseFloat(process.env.DRAWDOWN_REDUCE_PCT || '5');
        const PAPER_PCT  = parseFloat(process.env.DRAWDOWN_PAPER_PCT  || '10');
        const HALT_PCT   = parseFloat(process.env.MAX_DRAWDOWN_PCT    || '15');

        const peak = _portfolioPeaks.get(userId) || currentPortfolioValue;

        // 2026-10-29: a single bad reading must not become the peak — a real account doesn't gain
        // 20%+ between two 5-minute cycles. A jump counts only once the next reading confirms it
        // (within 5%), so a real deposit is still accepted one cycle later.
        const last = _lastPortfolioValue.get(userId);
        if (last && currentPortfolioValue > last * 1.2) {
            const pending = _pendingJump.get(userId);
            if (!(pending && Math.abs(currentPortfolioValue / pending - 1) < 0.05)) {
                _pendingJump.set(userId, currentPortfolioValue);
                logger.warn('[DrawdownBreaker] Ignoring unconfirmed jump in portfolio value', { userId, last, currentPortfolioValue });
                return { halt: false, paperOnly: false, reduceSizing: false, drawdownPct: 0 };
            }
        }
        _pendingJump.delete(userId);
        _lastPortfolioValue.set(userId, currentPortfolioValue);

        if (currentPortfolioValue > peak) {
            _portfolioPeaks.set(userId, currentPortfolioValue);
            return { halt: false, paperOnly: false, reduceSizing: false, drawdownPct: 0 };
        }

        const drawdownPct = peak > 0 ? ((peak - currentPortfolioValue) / peak) * 100 : 0;
        _portfolioPeaks.set(userId, peak);

        // Level 3 — HALT
        if (drawdownPct >= HALT_PCT) {
            logger.error('[DrawdownBreaker] HALT — max drawdown exceeded', {
                userId, drawdownPct: drawdownPct.toFixed(2), limit: HALT_PCT
            });
            alertService.sendMessage(userId,
                `🚨 *DRAWDOWN HALT (Level 3)*\n` +
                `Portfolio dropped ${drawdownPct.toFixed(1)}% from peak ($${peak.toFixed(0)} → $${currentPortfolioValue.toFixed(0)})\n` +
                `Limit: ${HALT_PCT}% — *All new buys halted. Manage exits only.*`
            ).catch(() => {});
            return { halt: true, paperOnly: true, reduceSizing: true, drawdownPct };
        }

        // Level 2 — PAPER only (block live buys)
        if (drawdownPct >= PAPER_PCT) {
            logger.warn('[DrawdownBreaker] PAPER — drawdown exceeds reduce threshold, live buys blocked', {
                userId, drawdownPct: drawdownPct.toFixed(2), limit: PAPER_PCT
            });
            alertService.sendMessage(userId,
                `⚠️ *DRAWDOWN PAPER MODE (Level 2)*\n` +
                `Portfolio dropped ${drawdownPct.toFixed(1)}% from peak.\n` +
                `Live new buys blocked until recovery above ${PAPER_PCT}%.`
            ).catch(() => {});
            return { halt: false, paperOnly: true, reduceSizing: true, drawdownPct };
        }

        // Level 1 — REDUCE position sizes by 50%
        if (drawdownPct >= REDUCE_PCT) {
            logger.warn('[DrawdownBreaker] REDUCE — position sizes halved', {
                userId, drawdownPct: drawdownPct.toFixed(2), limit: REDUCE_PCT
            });
            return { halt: false, paperOnly: false, reduceSizing: true, drawdownPct };
        }

        return { halt: false, paperOnly: false, reduceSizing: false, drawdownPct };
    } catch (error) {
        // Fail closed (2026-11-08): no new buys this cycle when the check itself breaks.
        logger.error('[DrawdownBreaker] Drawdown check unavailable — no new buys this cycle', { error: error.message, userId });
        return { halt: true, unavailable: true, paperOnly: true, reduceSizing: true, drawdownPct: 0 };
    }
}

/** Closed-trade P&L since `sinceSql` (a SQL date expression). Throws on DB error — callers fail closed. */
async function _realizedPnlSince(userId, sinceSql) {
    const r = await query(
        `SELECT COALESCE(SUM(pnl), 0)::float AS pnl FROM trades
         WHERE user_id = $1 AND action = 'SELL' AND pnl IS NOT NULL
           AND COALESCE(status, '') <> 'VOIDED' AND trade_date >= ${sinceSql}`, [userId]);
    return Number(r.rows[0]?.pnl) || 0;
}

// One Telegram per user/kind/day — the check runs every 5-min cycle once it trips.
const _lossAlertSent = new Set();
function _lossAlertOnce(userId, kind) {
    const key = `${userId}|${kind}|${new Date().toISOString().slice(0, 10)}`;
    if (_lossAlertSent.has(key)) return false;
    _lossAlertSent.add(key);
    return true;
}

/**
 * Daily loss limit (circuit breaker). Returns { halt, unavailable, dailyPnl, lossLimit, source }.
 * Limit: 1% of account value, $15 floor.
 *
 * 2026-11-08: was ai_performance_metrics.total_profit_loss, which never saw exits filled by the
 * broker's own stop orders or open-position losses (kmadined 11-04 counted +$6.77, real −$1.09;
 * 11-06 no row at all) — it could not fire on a bad day. Now Alpaca's equity − last_equity
 * (realized + stop fills + open positions); without it, today's closed trades. If neither can
 * be read, new buys are blocked this cycle (fail closed) — exits keep running.
 */
/** Sum of today's change on the account's Core positions (the user's, not the swing bot's). */
function coreIntradayPnl(positions, coreSymbols) {
    let sum = 0;
    for (const p of positions || []) {
        if (!coreSymbols.has(String(p.symbol).toUpperCase())) continue;
        const v = Number(p.unrealizedIntradayPL);
        if (Number.isFinite(v)) sum += v;
    }
    return sum;
}

async function checkDailyLossLimit(userId, riskConfig, totalPortfolioValue = 0, brokerDayPnl = null) {
    const lossLimit = -(Math.max(15, totalPortfolioValue * 0.01));
    let dailyPnl, source;
    try {
        if (Number.isFinite(brokerDayPnl)) { dailyPnl = brokerDayPnl; source = 'broker'; }
        else { dailyPnl = await _realizedPnlSince(userId, 'CURRENT_DATE'); source = 'trades'; }
    } catch (error) {
        logger.error('[SHIELD] Daily loss check unavailable — no new buys this cycle', { error: error.message, userId });
        return { halt: true, unavailable: true, dailyPnl: null, lossLimit, source: null };
    }
    if (dailyPnl <= lossLimit) {
        logger.error('Daily loss limit reached', { userId, dailyPnl, lossLimit, source, accountValue: totalPortfolioValue });
        if (_lossAlertOnce(userId, 'daily_limit')) alertService.alertDailyLossLimitReached(userId, dailyPnl).catch(() => {});
        return { halt: true, unavailable: false, dailyPnl, lossLimit, source };
    }
    if (dailyPnl <= lossLimit * 0.75 && _lossAlertOnce(userId, 'daily_warn')) {
        alertService.alertDailyLossWarning(userId, dailyPnl, lossLimit).catch(() => {});
    }
    return { halt: false, unavailable: false, dailyPnl, lossLimit, source };
}

/**
 * Weekly loss limit. Returns true to halt new buys. 2026-11-08: reads closed trades since
 * Monday (was ai_performance_metrics — blind to broker stop fills, and returned 0 on a DB
 * error). A failed read halts new buys this cycle (fail closed).
 */
async function checkWeeklyLossLimit(userId, totalPortfolioValue, sessionRiskConfig = {}) {
    // 2026-12-15: when the broker account can't be read (internet drop), the value falls back to
    // the DB figure, which is $0 for a new account — the limit became $0 and "$0 ≤ $0" sent a false
    // WEEKLY LOSS LIMIT alert to chandra6347. Without a real account value there is no limit to
    // compare against: block new buys this cycle (fail closed) but send no alert.
    if (sessionRiskConfig?._accountUnverified || !(totalPortfolioValue > 0)) {
        logger.warn('[SHIELD] Weekly loss check skipped — account value unknown this cycle, no new buys', {
            userId, totalPortfolioValue, accountUnverified: !!sessionRiskConfig?._accountUnverified
        });
        return true;
    }
    try {
        const weeklyPnl  = await _realizedPnlSince(userId, `date_trunc('week', CURRENT_DATE)`);
        const weeklyLimit = -(totalPortfolioValue * (sessionRiskConfig?.weeklyLossLimit || 0.10)); // PANTHEON: 10% weekly max loss
        if (weeklyPnl <= weeklyLimit) {
            logger.error('[SHIELD] Weekly loss limit hit — halting trading until Monday', {
                userId, weeklyPnl: weeklyPnl.toFixed(2), limit: weeklyLimit.toFixed(2)
            });
            alertService.sendMessage(userId,
                `🚨 *WEEKLY LOSS LIMIT REACHED*\n` +
                `Week P&L: $${weeklyPnl.toFixed(0)} (limit: $${weeklyLimit.toFixed(0)})\n` +
                `Portfolio: $${totalPortfolioValue.toFixed(0)}\n` +
                `*All new trades halted until Monday.*`
            ).catch(() => {});
            return true;
        }
        if (weeklyPnl <= weeklyLimit * 0.75) {
            logger.warn('[SHIELD] Weekly loss at 75% of limit', {
                userId, weeklyPnl: weeklyPnl.toFixed(2), limit: weeklyLimit.toFixed(2)
            });
        }
        return false;
    } catch (error) {
        logger.error('[SHIELD] Weekly loss check unavailable — no new buys this cycle', { error: error.message, userId });
        return true;
    }
}

/**
 * Check if market is open (NYSE hours: 9:30 AM - 4:00 PM ET, Mon-Fri, and not a
 * listed holiday). Thin wrapper — see utils/marketCalendar.js for the real
 * implementation; kept as a named export here since every other file in the app
 * already imports `isMarketOpen` from this module specifically.
 */
function isMarketOpen() {
    return _isMarketOpenCalendar();
}

/**
 * Get current VIX level
 */
async function getVixLevel() {
    try {
        const quote = await dataProvider.getQuote('^VIX');
        const vixLevel = quote.price || 20;
        logger.info('VIX level fetched', { vixLevel, provider: dataProvider.providerKey, ...(quote.delayed ? { closeOf: quote.asOf } : {}), ...(quote.estimated ? { estimatedFromVixy: true, closeOf: quote.asOf, close: quote.closePrice } : {}) });
        return vixLevel;
    } catch (error) {
        // 20 = no score bonus or penalty, same default as marketRegimeService. Was 15, which
        // quietly ADDED points whenever VIX was unknown (2026-12-10).
        logger.warn('Could not fetch VIX, assuming 20 (neutral)', { error: error.message });
        return 20;
    }
}

/**
 * Get SPY's 20-day return for Relative Strength calculation.
 * Cached for 15 minutes so we only fetch once per scan cycle.
 */
async function getSPY20DayReturn() {
    const cached = cacheService.get('spy_20d_return');
    if (cached !== null) return cached;

    try {
        const bars = await dataProvider.getBars('SPY', '1d', 30);
        const closes = bars.map(b => b.close).filter(Boolean);
        if (closes.length < 20) return 0;
        const ret = ((closes[closes.length - 1] - closes[closes.length - 20]) / closes[closes.length - 20]) * 100;
        cacheService.set('spy_20d_return', ret, 15 * 60 * 1000);
        return ret;
    } catch {
        return 0;
    }
}

async function getSPY5DayReturn() {
    const cached = cacheService.get('spy_5d_return');
    if (cached !== null) return cached;
    try {
        const bars = await dataProvider.getBars('SPY', '1d', 10);
        const closes = bars.map(b => b.close).filter(Boolean);
        if (closes.length < 5) return 0;
        const ret = ((closes[closes.length - 1] - closes[closes.length - 5]) / closes[closes.length - 5]) * 100;
        cacheService.set('spy_5d_return', ret, 15 * 60 * 1000);
        return ret;
    } catch {
        return 0;
    }
}

/**
 * Fetch short interest data for squeeze potential scoring.
 * Yahoo's defaultKeyStatistics returns shortRatio (days-to-cover)
 * and shortPercentOfFloat. Data updates bi-weekly; 4-hour in-process
 * cache means one fetch per stock per scan window.
 */
async function getShortInterestData(symbol) {
    const cacheKey = `short_int_${symbol}`;
    const cached = cacheService.get(cacheKey);
    if (cached !== null) return cached;
    try {
        // Route through yfClient (not the raw yahoo-finance2 instance at the top of this
        // file) so this joins the shared rate-limit circuit breaker like getDaysToEarnings
        // already does. Found 2026-07-29: this was the one per-symbol nightly-scan call
        // still hitting Yahoo directly and unconditionally on every one of 479 symbols,
        // with no awareness of (or contribution to) the shared breaker — it kept hammering
        // Yahoo through an active rate-limit block that every other call was correctly
        // backing off from, and its own 429s never tripped the breaker for anyone else.
        const summary = await require('../utils/yfClient').quoteSummary(symbol, { modules: ['defaultKeyStatistics'] });
        const ks = summary?.defaultKeyStatistics || {};
        const result = {
            shortRatio:          typeof ks.shortRatio          === 'number' ? ks.shortRatio          : null,
            shortPercentOfFloat: typeof ks.shortPercentOfFloat === 'number' ? ks.shortPercentOfFloat : null,
        };
        cacheService.set(cacheKey, result, 4 * 60 * 60 * 1000);
        return result;
    } catch {
        cacheService.set(cacheKey, null, 60 * 60 * 1000); // 1-hour miss cache
        return null;
    }
}

/**
 * Get days until the stock's next earnings report.
 * Returns null if unavailable, positive number = days until earnings,
 * 0 or negative = earnings passed or today.
 */
async function getDaysToEarnings(symbol, yahooFinanceInstance = null) {
    const cacheKey = `earnings_days_${symbol}`;
    const cached = cacheService.get(cacheKey);
    if (cached !== null) return cached;

    // Finnhub first (2026-10-24): Yahoo calendarEvents is 429-blocked, which made this return
    // null for every symbol and silently disabled the earnings guards. Yahoo stays as fallback.
    try {
        const date = await require('../utils/finnhubEarnings').nextEarningsDate(symbol, 60);
        const days = date ? Math.ceil((new Date(date + 'T13:30:00Z') - new Date()) / (1000 * 60 * 60 * 24)) : null;
        cacheService.set(cacheKey, days, 6 * 60 * 60 * 1000);
        return days;
    } catch (_finnhubErr) { /* fall through to Yahoo */ }

    try {
        // Route through yfClient (not the raw yahoo-finance2 instance) unless an
        // explicit override is passed — gets its own caching plus the shared
        // rate-limit circuit breaker, instead of hitting Yahoo directly and
        // unconditionally on every single call with neither.
        const summary = yahooFinanceInstance
            ? await yahooFinanceInstance.quoteSummary(symbol, { modules: ['calendarEvents'] })
            : await require('../utils/yfClient').quoteSummary(symbol, { modules: ['calendarEvents'] });
        const earningsDate = summary?.calendarEvents?.earnings?.earningsDate?.[0];
        if (!earningsDate) {
            cacheService.set(cacheKey, null, 60 * 60 * 1000); // cache miss for 1hr
            return null;
        }
        const days = Math.ceil((new Date(earningsDate) - new Date()) / (1000 * 60 * 60 * 24));
        cacheService.set(cacheKey, days, 60 * 60 * 1000);
        return days;
    } catch {
        return null;
    }
}

/**
 * Fetch CANSLIM-relevant fundamentals (EPS & revenue growth).
 *
 * Cache hierarchy (fastest → most expensive):
 *   1. In-process memory (cacheService)  — 4-hour TTL, zero latency
 *   2. PostgreSQL fundamentals_cache     — 7-day TTL, survives restarts
 *   3. Finnhub /stock/metric             — live fetch, writes back to both caches
 *
 * Fundamentals change quarterly; 7 days is safe and eliminates most API calls.
 */
async function getFundamentalsQuick(symbol) {
    const memKey = `fundamentals_quick_${symbol}`;
    const memHit = cacheService.get(memKey);
    if (memHit !== null) return memHit;

    // DB cache — check if fresh (< 7 days old)
    try {
        const { query: dbQuery } = require('../config/database');
        const dbRes = await dbQuery(
            // A row with growth data but no market cap predates market caps being stored
            // (2026-11-04) — refetch it once. ETFs (all null) stay cached.
            `SELECT earnings_growth, revenue_growth, gross_margins, market_cap, fetched_at
             FROM fundamentals_cache
             WHERE symbol = $1 AND fetched_at > NOW() - INTERVAL '7 days'
               AND (market_cap IS NOT NULL OR (earnings_growth IS NULL AND revenue_growth IS NULL))`,
            [symbol]
        );
        if (dbRes.rows.length > 0) {
            const r = dbRes.rows[0];
            const result = {
                earningsGrowth: r.earnings_growth != null ? parseFloat(r.earnings_growth) : null,
                revenueGrowth:  r.revenue_growth  != null ? parseFloat(r.revenue_growth)  : null,
                grossMargins:   r.gross_margins   != null ? parseFloat(r.gross_margins)   : null,
                marketCap:      r.market_cap      != null ? Number(r.market_cap)          : null,
            };
            cacheService.set(memKey, result, 4 * 60 * 60 * 1000);
            return result;
        }
    } catch { /* non-fatal — proceed to live fetch */ }

    // Live fetch — Finnhub /stock/metric (2026-11-03). Polygon's financials endpoint has
    // returned 404 since ~10-09 and Yahoo is 429-blocked, so CANSLIM scored 0 for every stock
    // from 10-16. Symbols with no fundamentals (ETFs) are cached as all-null like real data, so
    // they aren't refetched every call; a failed lookup is retried after an hour.
    try {
        const result = await require('../utils/finnhubEarnings').fundamentalsSnapshot(symbol);
        cacheService.set(memKey, result, 4 * 60 * 60 * 1000);
        setImmediate(async () => {
            try {
                const { query: dbQuery } = require('../config/database');
                await dbQuery(
                    `INSERT INTO fundamentals_cache
                         (symbol, fetched_at, earnings_growth, revenue_growth, gross_margins, market_cap)
                     VALUES ($1, NOW(), $2, $3, $4, $5)
                     ON CONFLICT (symbol) DO UPDATE SET
                         fetched_at      = NOW(),
                         earnings_growth = EXCLUDED.earnings_growth,
                         revenue_growth  = EXCLUDED.revenue_growth,
                         gross_margins   = EXCLUDED.gross_margins,
                         market_cap      = EXCLUDED.market_cap`,
                    [symbol, result.earningsGrowth, result.revenueGrowth, result.grossMargins, result.marketCap]
                );
            } catch { /* non-fatal */ }
        });
        return result;
    } catch {
        const miss = { earningsGrowth: null, revenueGrowth: null, grossMargins: null, marketCap: null };
        cacheService.set(memKey, miss, 60 * 60 * 1000);
        return miss;
    }
}

/**
 * Analyze a single stock with AI scoring
 *
 * Scoring breakdown (max ±points from base 50):
 *   Momentum        ±10  (today's % change)
 *   Volume          ±10  (vs 10-day avg volume)
 *   RSI             ±15  (via interpretRSI)
 *   Stochastic RSI  ±8   (RSI extreme confirmation)
 *   Williams %R     ±7   (momentum reversal early signal)
 *   MACD            ±10  (via interpretMACD)
 *   Bollinger Bands ±12  (via interpretBollingerBands)
 *   Relative Strength ±8 (stock vs SPY 20-day return)
 *   52-Week High    ±7   (proximity to yearly high)
 *   Earnings Risk   -15  (within 5 days of earnings)
 *   News Sentiment  ±8   (headline sentiment, configurable)
 *   VIX             ±10  (market volatility)
 *   Market Cap      ±5   (size quality)
 *   Weekly Align    ±8   (daily vs weekly trend agreement)
 *   Regime Align    ±8   (regime type confirmation)
 */

/**
 * Derive a weekly-timeframe signal from already-fetched daily bars.
 * Groups daily bars into calendar weeks (using bar.time), falls back to
 * every-5th-bar approximation when timestamps are absent.
 * Returns null if fewer than 5 weekly closes are available.
 *
 * Zero extra API calls — pure computation over existing data.
 */
function getWeeklySignalFromDailyBars(bars) {
    if (!bars || bars.length < 10) return null;

    // Group into calendar weeks — keep the LAST close of each week
    const weekMap = new Map();
    for (const bar of bars) {
        const ts = bar.time || bar.date;
        if (ts) {
            const d   = new Date(ts);
            const day = d.getDay() || 7;       // Sun=0 → 7, Mon=1 … Sat=6
            const mon = new Date(d);
            mon.setDate(d.getDate() - day + 1); // rewind to Monday
            const key = mon.toISOString().slice(0, 10);
            weekMap.set(key, bar.close);        // overwrite → last close of that week
        }
    }

    let weeklyCloses;
    if (weekMap.size >= 10) {
        weeklyCloses = Array.from(weekMap.values()).filter(c => c > 0);
    } else {
        // Fallback: sample every 5th daily close
        weeklyCloses = [];
        for (let i = 4; i < bars.length; i += 5) {
            if (bars[i].close > 0) weeklyCloses.push(bars[i].close);
        }
    }

    if (weeklyCloses.length < 5) return null;

    const latest   = weeklyCloses[weeklyCloses.length - 1];
    const wk4ago   = weeklyCloses[Math.max(0, weeklyCloses.length - 4)];
    const wma20    = weeklyCloses.length >= 20
        ? weeklyCloses.slice(-20).reduce((a, b) => a + b, 0) / 20
        : weeklyCloses.slice(-Math.floor(weeklyCloses.length / 2))
              .reduce((a, b) => a + b, 0) / Math.floor(weeklyCloses.length / 2);

    const return4w    = ((latest - wk4ago) / wk4ago) * 100;
    const aboveWma20  = latest > wma20;
    const bullish     = aboveWma20 && return4w > 0;
    const bearish     = !aboveWma20 && return4w < 0;

    return { latest, wma20, return4w, aboveWma20, bullish, bearish };
}

// Hard timeout for any single dataProvider call — Yahoo 429 retry loops can otherwise hang forever.
const _withQuoteTimeout = (promise, fallback, ms = 10000) =>
    Promise.race([promise, new Promise(resolve => setTimeout(() => resolve(fallback), ms))]);

// ── Validated component weights (2026-10-06) ─────────────────────────────────
// Each score component was tested against clean 5-day forward returns (scan-day close
// → 5th close after, date-demeaned, ~15k scanned symbols, Jul 15 - Oct 5, split into two
// halves to check stability). These five components' BONUSES predicted equal or WORSE
// returns in both halves, so they no longer add points — their penalties still apply.
// In simulation this improved ranking in both halves and cut score saturation at 100
// from 12.3% to 4.7%. Their log lines are kept (with the original signal value plus an
// "[unscored]" marker) so the weekly component-validation report can keep measuring
// them and any can be re-enabled — via SCORE_UNSCORED_BONUSES, no code change — if it
// starts predicting. Set SCORE_UNSCORED_BONUSES="" to restore the old scoring.
const UNSCORED_BONUSES = new Set(
    // ATLAS added 2026-10-17 (user-approved): its dollar/oil/world-markets blend scored
    // −0.21pp (t −2.0) in the 2026-08-24→10-09 validation, negative in both halves.
    (process.env.SCORE_UNSCORED_BONUSES ?? 'News,Gemini,RelStrength5d,WeeklyAlign,SmartMoney,ATLAS')
        .split(',').map(s => s.trim()).filter(Boolean)
);
const UNSCORED_MARKER = '[unscored]';
/** Points a component actually adds: 0 for a disabled bonus, unchanged otherwise. */
function _scoredPts(component, pts) {
    return pts > 0 && UNSCORED_BONUSES.has(component) ? 0 : pts;
}
/** Log-line suffix marking a bonus that was logged but not added to the score. */
function _unscoredNote(component, pts) {
    return pts > 0 && UNSCORED_BONUSES.has(component) ? ` ${UNSCORED_MARKER}` : '';
}

// liveMode: true from a live per-user trading cycle (real-time entry scan or an open
// position's decay re-score) — routes PULSE/ORACLE's Ollama calls to the smaller/faster
// model (see ollamaService.js FAST_MODEL) instead of the nightly batch scan's thorough
// 27B default. The nightly scan (nightlyUniverseScanService.js) calls this with the
// default false, unchanged. Added 2026-08-31 after this CPU-only box's shared Ollama
// queue couldn't keep up with real trading-hours concurrent demand (anilboddu1: 8
// consecutive >4min cycle timeouts, queue waits up to 342s).
// Fixed skip-reason taxonomy — added 2026-09-26 (extending the 2026-09-25 onSkip
// fix from free-text-only to a real, closed set of codes). Every onSkip call below
// fires with one of these exact codes plus a separate human-readable detail string
// — kept as two values, not concatenated into one, so a caller can group/count on
// the stable code ("how many rejections today were WEINSTEIN_STAGE_4 vs
// RISK_FLAG_HARD_SKIP") while still keeping the full per-symbol detail ("price
// 343.7 vs sma200 346.47, rising=false") for a human to read. Exported so
// nightlyUniverseScanService.js's own two codes (UNKNOWN, RETRY_EXHAUSTED — added
// there, not here, since they describe the retry wrapper's own state, not anything
// analyzeStockWithAI itself observed) stay part of the same closed set.
const SKIP_REASONS = Object.freeze({
    NO_QUOTE_DATA:       'NO_QUOTE_DATA',
    INSUFFICIENT_HISTORY:'INSUFFICIENT_HISTORY',
    WEINSTEIN_STAGE_3:   'WEINSTEIN_STAGE_3',
    WEINSTEIN_STAGE_4:   'WEINSTEIN_STAGE_4',
    RISK_FLAG_HARD_SKIP: 'RISK_FLAG_HARD_SKIP',
    INTERNAL_ERROR:      'INTERNAL_ERROR',
    // 2026-12-26: no new daily bar for 7+ days vs the newest bar in the table — delisted,
    // acquired or halted. Set by the nightly scan before analysis (KVUE scored 94 on frozen bars).
    STALE_PRICE_DATA:    'STALE_PRICE_DATA',
    // 2026-12-28: Alpaca lists the stock as inactive/not tradable. Set by the nightly scan.
    NOT_TRADABLE:        'NOT_TRADABLE',
});

// Coarse family per code, for a daily rollup ("why did we miss N candidates today":
// DATA 412, STRATEGY 1843, RISK 376, SYSTEM 19, RELIABILITY 11) without caring about
// every individual code. Anything not in this map (including
// nightlyUniverseScanService.js's own UNKNOWN/RETRY_EXHAUSTED codes, which aren't
// listed here since they're not analyzeStockWithAI's to define) falls into
// RELIABILITY by default — "something about the check itself, not the stock."
const SKIP_REASON_FAMILIES = Object.freeze({
    [SKIP_REASONS.NO_QUOTE_DATA]:        'DATA',
    [SKIP_REASONS.INSUFFICIENT_HISTORY]: 'DATA',
    [SKIP_REASONS.WEINSTEIN_STAGE_3]:    'STRATEGY',
    [SKIP_REASONS.WEINSTEIN_STAGE_4]:    'STRATEGY',
    [SKIP_REASONS.RISK_FLAG_HARD_SKIP]:  'RISK',
    [SKIP_REASONS.INTERNAL_ERROR]:       'SYSTEM',
    // Not DATA: dead tickers are expected every night and must not trip the error-rate alert.
    [SKIP_REASONS.STALE_PRICE_DATA]:     'UNIVERSE',
    [SKIP_REASONS.NOT_TRADABLE]:         'UNIVERSE',
});
function getSkipReasonFamily(code) {
    return SKIP_REASON_FAMILIES[code] || 'RELIABILITY';
}

// Found 2026-09-25: every null-return site below collapsed into the same generic
// "analyzeStockWithAI returned null" in the nightly scan's exclusion_reason column —
// a real fraud-risk hard-skip (ASTS), a genuine Weinstein-Stage-4 downtrend skip
// (GOOGL/AVGO/NFLX), and an actual internal error all looked identical from the DB,
// with no way to tell them apart short of re-running the analysis live with extra
// instrumentation (which is how this was actually diagnosed). onSkip is optional and
// closure-scoped per call (unlike a module-level variable, safe under the nightly
// scan's concurrent per-symbol batches) — existing callers that don't pass it see no
// behavior change at all.
// oracleDeadline (optional epoch ms): live entry scan only — see LIVE_ORACLE_CUTOFF_MS.
async function analyzeStockWithAI(symbol, vixLevel, yahooFinanceInstance = null, regime = null, liveMode = false, onSkip = null, oracleDeadline = null) {
    // Diagnostic timing — added 2026-08-21 to find why per-symbol nightly-scan time grew
    // steadily over a run (9 min/symbol early, 45+ min/symbol late) with no process-wide
    // leak (handles/memory/DB-pool all stayed flat, scheduler ticks stayed perfectly
    // spaced) — pointing at something inside THIS per-symbol pipeline specifically.
    // Logged once via `finally` below so it fires on every exit path, not just success.
    const _t0 = Date.now();
    const _stepTimes = {};
    try {
        // Fetch core market data through provider abstraction to avoid Yahoo-specific 429 failures.
        // Each external call has a 10s hard timeout so a single stalled Yahoo request cannot
        // block the entire scan batch (and starve the DB connection pool).
        const _tDataStart = Date.now();
        // Per-call finish times (2026-11-03): live data gathering took a median 42s per stock
        // while the same calls run standalone finish in <4s — logged below when slow, to find
        // which call is waiting (observability only).
        const _callMs = {};
        const _timedCall = (name, p) => Promise.resolve(p).finally(() => { _callMs[name] = Date.now() - _tDataStart; });
        const [quote, historicalData, spyReturn, spyReturn5d, daysToEarnings, newsData, smartMoneyScore, fundamentals, redditData, globalSentiment, shortInterestData] = await Promise.all([
            _timedCall('quote', _withQuoteTimeout(dataProvider.getQuote(symbol), null).catch(() => null)),
            // 250, not 220: the 200-day SMA itself needs 200 bars, but deriveWeinSteinStage's
            // sma200Rising check (below) needs a SECOND 200-day SMA computed 30 bars further
            // back, i.e. 230 bars minimum. Found 2026-09-25: at 220 this was structurally
            // unsatisfiable for every symbol, always (closes.length >= 230 was never true),
            // silently forcing sma200Rising to false system-wide — Stage 2 (bullish) could
            // never fire for ANY stock, and Stage 4 fired on "price below a 200-day SMA" alone,
            // never distinguishing a genuinely declining SMA from one still rising while price
            // just dipped under it. The data was there the whole time (confirmed live: asking
            // for 260 days back returns 235) — the window was just never wide enough to reach it.
            // 345 CALENDAR days (2026-12-01, owner-approved): getBars takes calendar days, not bars.
            // 250 returned ~172 bars once the daily_bars duplicates were removed (11-29), so sma200
            // was null for every symbol — Weinstein Stage 3/4 skip, the below-both-MAs filter and the
            // trend-template points all went silent, and options had no candidates. 345 → ~237 bars.
            _timedCall('bars', _withQuoteTimeout(dataProvider.getBars(symbol, '1d', 345), []).catch(() => [])),
            _timedCall('spy20', getSPY20DayReturn()),
            _timedCall('spy5', getSPY5DayReturn()),
            _timedCall('earnings', getDaysToEarnings(symbol, yahooFinanceInstance)),
            _timedCall('news', AI_NEWS_SCORING_ENABLED
                ? newsSentimentService.getNewsSentiment(symbol).catch(() => null)
                : Promise.resolve(null)),
            _timedCall('sonar', sonarService.getSmartMoneyScore(symbol).catch(() => 0.5)),
            _timedCall('fundamentals', getFundamentalsQuick(symbol).catch(() => null)),        // CANSLIM — 4hr cache
            _timedCall('reddit', redditAltDataService.getMentionScore(symbol).catch(() => null)), // alt data — 15min cache
            _timedCall('global', globalSentimentService.getGlobalSentiment().catch(() => null)),  // ATLAS — 15min cache
            // Off by default (2026-11-03): Yahoo is 429-blocked, this took ~40s per stock and the
            // squeeze score hadn't fired once since August. SHORT_INTEREST_ENABLED=true brings it back.
            _timedCall('shortInt', SHORT_INTEREST_ENABLED ? getShortInterestData(symbol).catch(() => null) : Promise.resolve(null)),
        ]);
        _stepTimes.dataGatherMs = Date.now() - _tDataStart;
        // 15s → 6s (2026-12-05, log only): the nightly scan's median gather rose from ~0.8s to ~3.9s
        // on 12-03/04 while the same calls run standalone in <1s; this shows which call waits.
        if (_stepTimes.dataGatherMs > 6000) logger.info('[Timing] slow data gather', { symbol, totalMs: _stepTimes.dataGatherMs, callMs: _callMs });

        if (!quote || !quote.price) {
            if (onSkip) onSkip(SKIP_REASONS.NO_QUOTE_DATA, null);
            return null;
        }

        const price = quote.price;
        const change = quote.changePercent || 0;
        const volume = quote.volume || 0;
        const avgVolume = quote.avgVolume || volume;
        // Alpaca quotes carry no market cap, so this has been 0 for every stock (since at least
        // Aug 2026) and every stock took the "< $5B" −5 below. The real figure (Finnhub, via
        // fundamentals) is stored and shown as a shadow line, but only scores — and sets the
        // nightly tier — with MARKET_CAP_SCORING=true: today's thresholds and the measured ≥80
        // edge were built with the flat −5, so switching it is a live change (2026-11-04).
        const realMarketCap = quote.marketCap || fundamentals?.marketCap || 0;
        const marketCap = MARKET_CAP_SCORING ? realMarketCap : (quote.marketCap || 0);
        const sector = sectorMetadata.resolveSector(symbol, quote.sector);
        const tradeProfile = getSectorTradeProfile(sector);

        const quotes = (historicalData || []).filter(q => q.close != null);
        const closes = quotes.map(q => q.close).filter(Boolean);
        const highs  = quotes.map(q => q.high).filter(Boolean);
        const lows   = quotes.map(q => q.low).filter(Boolean);

        if (closes.length < 50) { // require ~10 weeks of history; rejects micro-caps with 1-7 bars
            if (onSkip) onSkip(SKIP_REASONS.INSUFFICIENT_HISTORY, `${closes.length} bars`);
            return null;
        }

        // 52-week high: prefer pre-baked field (Yahoo), otherwise compute from up to 252 trading
        // days of bar data (already loaded). Alpaca and Polygon snapshots return null for high52w.
        // Falling back to `price` caused every stock to score highProximity=1.0 (+7 pts inflation).
        const week52High = quote.high52w ||
            (highs.length > 0 ? Math.max(...highs.slice(-252)) : price);

        // PULSE — Gemini headline analysis (cached 30 min; returns null instantly when key absent)
        const _tPulseStart = Date.now();
        const headlines    = (newsData?.articles || []).map(a => a.title || a.headline || '').filter(Boolean);
        const geminiResult = await geminiPulseService.analyzeHeadlines(symbol, headlines, { fast: liveMode }).catch(() => null);
        _stepTimes.pulseMs = Date.now() - _tPulseStart;

        // PROPHET — earnings direction forecast (only fires 15-45 days before earnings)
        // 2026-11-14: off in the nightly scan (PROPHET_IN_SCAN=true re-enables). Study of 166 scan
        // forecasts with known results: 95% "IN_LINE"; its MISS calls actually beat 57% of the time
        // (base rate 54%), and over 3 weeks it moved only 10 of 39,165 scan rows across the 75 line.
        // It was the scan's only regular 27B use: every call reloaded ~17 GB and took free RAM to ~0.6 GB.
        const _tProphetStart = Date.now();
        const prophetResult = (!liveMode && process.env.PROPHET_IN_SCAN !== 'true') ? null
            : await prophetService.forecastEarnings(symbol, daysToEarnings, headlines, fundamentals, { fast: liveMode }).catch(() => null);
        _stepTimes.prophetMs = Date.now() - _tProphetStart;

        // ORACLE patterns — synchronous, uses already-fetched OHLCV
        const oraclePattern = detectOraclePatterns(quotes);

        // ─── WEINSTEIN STAGE GATE ─────────────────────────────────────────────
        // Requires 230 days of history — 200 for the SMA itself, 30 more to check
        // whether it's rising (see the getBars fetch above for the 2026-09-25 fix).
        const sma50  = computeSMA(closes, 50);
        const sma150 = computeSMA(closes, 150);
        const sma200 = computeSMA(closes, 200);
        // 200-SMA rising = current 200-SMA > 200-SMA from 30 bars ago
        const sma200_30ago = closes.length >= 230
            ? computeSMA(closes.slice(0, closes.length - 30), 200)
            : null;
        const sma200Rising = sma200 !== null && sma200_30ago !== null && sma200 > sma200_30ago;

        const weinSteinStage = deriveWeinSteinStage(price, sma50, sma150, sma200, sma200Rising);
        if (weinSteinStage >= 3) {
            // Stage 3 = topping, Stage 4 = downtrend — PANTHEON hard skip
            logger.debug(`[Weinstein] Skipping ${symbol} — Stage ${weinSteinStage}`);
            if (onSkip) {
                const code = weinSteinStage === 3 ? SKIP_REASONS.WEINSTEIN_STAGE_3 : SKIP_REASONS.WEINSTEIN_STAGE_4;
                onSkip(code, `price ${price} vs sma200 ${sma200?.toFixed(2)}, rising=${sma200Rising}`);
            }
            return null;
        }

        // --- Core technical indicators (scalar / current-value versions) ---
        const rsi      = indicators.calculateSimpleRSI(closes);            // → number
        const macd     = indicators.calculateSimpleMACD(closes);           // → { macdLine, signalLine, histogram }
        const bb       = indicators.calculateBollingerBands(closes);       // → { upper, middle, lower, width, percentB }
        const stochRSI = indicators.calculateStochasticRSI(closes, 14, 14); // → number | null
        const williamsR = indicators.calculateWilliamsR(closes, highs, lows, 14); // → number | null
        const atr      = indicators.calculateSimpleATR(highs, lows, closes, 14); // → number

        // --- Interpretations & Signals ---
        const rsiInterpretation = indicators.interpretRSI(rsi);
        const macdInterpretation = indicators.interpretMACD(macd);
        const bbInterpretation = indicators.interpretBollingerBands(bb, quote.price);

        // 20-day & 5-day stock return for multi-timeframe Relative Strength vs SPY
        const price20dAgo    = closes[Math.max(0, closes.length - 20)];
        const price5dAgo     = closes[Math.max(0, closes.length - 5)];
        const stockReturn20d = price20dAgo > 0 ? ((price - price20dAgo) / price20dAgo) * 100 : 0;
        const stockReturn5d  = price5dAgo  > 0 ? ((price - price5dAgo)  / price5dAgo)  * 100 : 0;
        const relativeStrength   = stockReturn20d - spyReturn;    // 20-day RS
        const relativeStrength5d = stockReturn5d  - spyReturn5d;  // 5-day RS (short-term momentum check)

        // 52-week high proximity (how close price is to 52wk high)
        const highProximity = week52High > 0 ? price / week52High : 1;

        // ===================== SCORING =====================
        let aiScore = 50; // Base score
        const scoringLog = [];

        // 0. Trend Template — PANTHEON STEP 2: 5 MA conditions × 3 pts = max +15
        // Penalise -5 if no MA conditions met (sub-Stage-1 weakness).
        // ttScore hoisted so the ensemble gate below can read it.
        let ttScore = 0;
        {
            if (sma50  && price > sma50)            ttScore += 3;
            if (sma150 && price > sma150)            ttScore += 3;
            if (sma200 && price > sma200)            ttScore += 3;
            if (sma50  && sma200 && sma50 > sma200)  ttScore += 3;
            if (sma200Rising)                        ttScore += 3;
            if (ttScore > 0) {
                aiScore += ttScore;
                scoringLog.push(`TrendTemplate: +${ttScore} (${ttScore / 3}/5 MA conditions)`);
            } else {
                aiScore -= 5;
                scoringLog.push('TrendTemplate: -5 (no MA conditions met)');
            }
        }

        // 1. Momentum (±10) — 10-day Rate of Change, aligned with MACD/RSI timeframe
        // Single-day change caused false "strong down momentum" when a bullish stock pulled back
        // 1% on the scan day. 10-day ROC is consistent with the 12/26/9 MACD and RSI(14) windows.
        const price10dAgo = closes.length >= 10 ? closes[closes.length - 10] : closes[0];
        const momentum10d = price10dAgo > 0 ? (price - price10dAgo) / price10dAgo : 0;
        const momentum = momentum10d; // alias used by deriveStockSetupFamily, ensemble gate, and return object
        if      (momentum10d >  0.06)  { aiScore += 10; scoringLog.push(`Momentum: +10 (10d ROC +${(momentum10d*100).toFixed(1)}%, strong up)`); }
        else if (momentum10d >  0.02)  { aiScore += 6;  scoringLog.push(`Momentum: +6 (10d ROC +${(momentum10d*100).toFixed(1)}%)`); }
        else if (momentum10d >  0)     { aiScore += 2;  scoringLog.push(`Momentum: +2 (10d ROC +${(momentum10d*100).toFixed(1)}%)`); }
        else if (momentum10d < -0.06)  { aiScore -= 10; scoringLog.push(`Momentum: -10 (10d ROC ${(momentum10d*100).toFixed(1)}%, strong down)`); }
        else if (momentum10d < -0.02)  { aiScore -= 6;  scoringLog.push(`Momentum: -6 (10d ROC ${(momentum10d*100).toFixed(1)}%)`); }
        else                           { aiScore -= 2;  scoringLog.push(`Momentum: -2 (10d ROC ${(momentum10d*100).toFixed(1)}%)`); }

        // 1a. DayChange (±3) — today's intraday move; secondary signal, lower weight than trend
        const dayChange = quote.changePercent / 100;
        if      (dayChange >  0.03)  { aiScore += 3; scoringLog.push(`DayChange: +3 (today +${(dayChange*100).toFixed(1)}%)`); }
        else if (dayChange >  0.01)  { aiScore += 1; scoringLog.push(`DayChange: +1 (today +${(dayChange*100).toFixed(1)}%)`); }
        else if (dayChange < -0.03)  { aiScore -= 3; scoringLog.push(`DayChange: -3 (today ${(dayChange*100).toFixed(1)}%)`); }
        else if (dayChange < -0.01)  { aiScore -= 1; scoringLog.push(`DayChange: -1 (today ${(dayChange*100).toFixed(1)}%)`); }


        // 2. Volume (±10) — vs avg volume from the quote
        // Paced (2026-11-09): during market hours quote.volume is today's volume so far, so the raw
        // ratio read ~0.1 every morning and nearly every stock took the −6 "very low" penalty.
        // Divide by the share of a normal day traded by now; outside regular hours this is a no-op.
        const rawVolumeRatio = quote.avgVolume > 0 ? quote.volume / quote.avgVolume : 1;
        const volumeRatio = rawVolumeRatio / _sessionVolumeFraction();
        if (volumeRatio > 2.0)      { aiScore += 10; scoringLog.push('Volume: +10 (2x avg)'); }
        else if (volumeRatio > 1.5) { aiScore += 6;  scoringLog.push('Volume: +6'); }
        else if (volumeRatio > 1.0) { aiScore += 3;  scoringLog.push('Volume: +3'); }
        else if (volumeRatio < 0.5) { aiScore -= 6;  scoringLog.push('Volume: -6 (very low)'); }

        // 3. RSI
        if (rsiInterpretation && rsiInterpretation.scoreAdjustment) {
            aiScore += rsiInterpretation.scoreAdjustment;
            scoringLog.push(`RSI: ${rsiInterpretation.scoreAdjustment > 0 ? '+' : ''}${rsiInterpretation.scoreAdjustment} (${rsiInterpretation.signal})`);
        }

        // 3a. Stochastic RSI (±8) — confirms RSI extremes with higher sensitivity
        if (stochRSI !== null) {
            let stochAdj = 0;
            if (stochRSI < 20)       { stochAdj = +8;  scoringLog.push(`StochRSI: +8 (oversold ${stochRSI.toFixed(1)})`); }
            else if (stochRSI < 35)  { stochAdj = +4;  scoringLog.push(`StochRSI: +4 (near oversold ${stochRSI.toFixed(1)})`); }
            else if (stochRSI > 80)  { stochAdj = -8;  scoringLog.push(`StochRSI: -8 (overbought ${stochRSI.toFixed(1)})`); }
            else if (stochRSI > 65)  { stochAdj = -4;  scoringLog.push(`StochRSI: -4 (near overbought ${stochRSI.toFixed(1)})`); }
            aiScore += stochAdj;
        }

        // 3b. Williams %R (±7) — momentum confirmation; catches reversals early
        if (williamsR !== null) {
            let wrAdj = 0;
            if (williamsR < -80)      { wrAdj = +7;  scoringLog.push(`WilliamsR: +7 (oversold ${williamsR.toFixed(1)})`); }
            else if (williamsR < -65) { wrAdj = +3;  scoringLog.push(`WilliamsR: +3 (near oversold ${williamsR.toFixed(1)})`); }
            else if (williamsR > -20) { wrAdj = -7;  scoringLog.push(`WilliamsR: -7 (overbought ${williamsR.toFixed(1)})`); }
            else if (williamsR > -35) { wrAdj = -3;  scoringLog.push(`WilliamsR: -3 (near overbought ${williamsR.toFixed(1)})`); }
            aiScore += wrAdj;
        }

        // 4. MACD
        if (macdInterpretation && macdInterpretation.scoreAdjustment) {
            aiScore += macdInterpretation.scoreAdjustment;
            scoringLog.push(`MACD: ${macdInterpretation.scoreAdjustment > 0 ? '+' : ''}${macdInterpretation.scoreAdjustment} (${macdInterpretation.signal})`);
        }

        // 5. Bollinger Bands
        if (bbInterpretation && bbInterpretation.scoreAdjustment) {
            aiScore += bbInterpretation.scoreAdjustment;
            scoringLog.push(`BB: ${bbInterpretation.scoreAdjustment > 0 ? '+' : ''}${bbInterpretation.scoreAdjustment} (${bbInterpretation.signal})`);
        }

        // 5a. Mean Reversion: price vs 20-day SMA (±10)
        // Healthy pullback (3-15% below SMA20) = bounce candidate; overextended (>8% above) = fade
        const sma20 = closes.slice(-20).reduce((sum, c) => sum + c, 0) / Math.min(closes.length, 20);
        const distFromSma20Pct = sma20 > 0 ? ((price - sma20) / sma20) * 100 : 0;
        // 50-day extension: penalise stocks that have already run far from their base.
        // VCP-confirmed stocks get a pass — they're pulling back INTO the base near SMA50.
        // ARM-style: bought at SMA50, not 40% above it.
        const distFromSma50Pct = sma50 ? ((price - sma50) / sma50) * 100 : 0;
        if (sma50) {
            if (distFromSma50Pct > 30) {
                aiScore -= 8;
                scoringLog.push(`Ext50: -8 (${distFromSma50Pct.toFixed(1)}% above SMA50 — severely extended, high reversion risk)`);
            } else if (distFromSma50Pct > 20) {
                aiScore -= 4;
                scoringLog.push(`Ext50: -4 (${distFromSma50Pct.toFixed(1)}% above SMA50 — extended from base)`);
            }
        }
        if (distFromSma20Pct <= -3 && distFromSma20Pct >= -15) {
            const mrAdj = Math.round(Math.min(10, Math.abs(distFromSma20Pct) * 0.75));
            aiScore += mrAdj;
            scoringLog.push(`MeanRev: +${mrAdj} (${distFromSma20Pct.toFixed(1)}% below SMA20)`);
        } else if (distFromSma20Pct > 8 && distFromSma20Pct <= 15) {
            aiScore -= 5;
            scoringLog.push(`MeanRev: -5 (${distFromSma20Pct.toFixed(1)}% above SMA20, overextended)`);
        } else if (distFromSma20Pct > 15) {
            // Severely overbought — data shows high-score entries at this extension lose money
            // (BKNG +15% above SMA scored 95 but was the worst trade). Hard penalise.
            aiScore -= 12;
            scoringLog.push(`MeanRev: -12 (${distFromSma20Pct.toFixed(1)}% above SMA20, severely overbought — high reversal risk)`);
        }

        // 5b. 5-day momentum overbought guard: if price up >8% in 5 days AND already above SMA20,
        // apply an additional penalty. This catches the "chasing a breakout" pattern that produces
        // high AI scores but buys at the top (the BKNG / high-score loss pattern in our data).
        if (closes.length >= 5 && price5dAgo > 0) {
            const gain5d = ((price - price5dAgo) / price5dAgo) * 100;
            if (gain5d > 8 && distFromSma20Pct > 3) {
                const momentumPenalty = Math.round(Math.min(10, gain5d * 0.6));
                aiScore -= momentumPenalty;
                scoringLog.push(`OverboughtGuard: -${momentumPenalty} (up ${gain5d.toFixed(1)}% in 5d while extended — buying-at-top risk)`);
            }
        }

        // 6. Relative Strength vs SPY — multi-timeframe (±8 base, ±3 confirmation)
        // Primary: 20-day RS tells us the medium-term trend vs index.
        // Confirmation: 5-day RS adds/removes 3 pts based on whether recent momentum agrees.
        {
            let rsAdj = 0;
            if      (relativeStrength > 8)  { rsAdj = 8;  scoringLog.push(`RelStrength20d: +8 (${relativeStrength.toFixed(1)}pp vs SPY)`); }
            else if (relativeStrength > 3)  { rsAdj = 4;  scoringLog.push(`RelStrength20d: +4 (${relativeStrength.toFixed(1)}pp vs SPY)`); }
            else if (relativeStrength > -3) { rsAdj = 0;  scoringLog.push(`RelStrength20d: 0 (in-line with SPY)`); }
            else if (relativeStrength > -8) { rsAdj = -4; scoringLog.push(`RelStrength20d: -4 (${relativeStrength.toFixed(1)}pp vs SPY)`); }
            else                            { rsAdj = -8; scoringLog.push(`RelStrength20d: -8 (${relativeStrength.toFixed(1)}pp vs SPY)`); }

            // 5-day confirmation: +3 if both timeframes agree bullish, -3 if 5d diverging bearish
            if (relativeStrength > 3 && relativeStrength5d > 2) {
                rsAdj += _scoredPts('RelStrength5d', 3);
                scoringLog.push(`RelStrength5d: +3 (momentum confirming, 5d RS +${relativeStrength5d.toFixed(1)}pp)${_unscoredNote('RelStrength5d', 3)}`);
            } else if (relativeStrength > 0 && relativeStrength5d < -3) {
                rsAdj -= 3;
                scoringLog.push(`RelStrength5d: -3 (momentum decelerating, 5d RS ${relativeStrength5d.toFixed(1)}pp)`);
            }
            aiScore += rsAdj;
        }

        // 7. 52-Week High Proximity (±7) — NEW
        // Stocks near/at 52wk highs have momentum; far below shows weakness
        if (highProximity >= 0.97)      { aiScore += 7;  scoringLog.push('52wkHigh: +7 (within 3% of 52wk high)'); }
        else if (highProximity >= 0.90) { aiScore += 3;  scoringLog.push('52wkHigh: +3 (within 10% of 52wk high)'); }
        else if (highProximity < 0.60)  { aiScore -= 7;  scoringLog.push('52wkHigh: -7 (>40% below 52wk high)'); }
        else if (highProximity < 0.75)  { aiScore -= 3;  scoringLog.push('52wkHigh: -3 (>25% below 52wk high)'); }

        // 8. Earnings Risk / Pre-Earnings Setup
        // 0-4 days: hard block (IV crush, gap risk)
        // 5-15 days: pre-earnings setup window — score neutral; PROPHET bullish adds +5
        let earningsFlag = false;
        let earningsSetup = false;
        if (daysToEarnings !== null && daysToEarnings >= 0 && daysToEarnings <= 4) {
            aiScore -= 15;
            earningsFlag = true;
            scoringLog.push(`Earnings: -15 (${daysToEarnings}d to earnings — too close, hard block)`);
        } else if (daysToEarnings !== null && daysToEarnings >= 5 && daysToEarnings <= 15) {
            earningsSetup = true; // pre-earnings momentum window
            const prophetBonus = prophetResult?.verdict === 'BULLISH' ? 5 : 0;
            if (prophetBonus > 0) {
                aiScore += prophetBonus;
                scoringLog.push(`Earnings: +${prophetBonus} (${daysToEarnings}d — PROPHET bullish pre-earnings setup)`);
            } else {
                scoringLog.push(`Earnings: +0 (${daysToEarnings}d — pre-earnings setup window, score neutral)`);
            }
        }

        // 9. VIX (±10)
        if (vixLevel < 15)      { aiScore += 5;  scoringLog.push('VIX: +5 (calm market)'); }
        else if (vixLevel < 20) { aiScore += 2; }
        else if (vixLevel > 30) { aiScore -= 10; scoringLog.push('VIX: -10 (extreme fear)'); }
        else if (vixLevel > 25) { aiScore -= 5;  scoringLog.push('VIX: -5 (elevated fear)'); }

        // 9.5 News Sentiment (configurable ±AI_NEWS_MAX_IMPACT)
        let newsSentiment = 0;
        let newsScoreAdjustment = 0;
        const xPostCount = newsData?.meta?.xPostCount || 0;
        const newsSourceCount = newsData?.sentiment?.sourceCount || Object.keys(newsData?.meta?.sourceBreakdown || {}).length;
        if (AI_NEWS_SCORING_ENABLED && newsData?.sentiment?.score !== undefined) {
            const parsedSentiment = parseFloat(newsData.sentiment.score);
            if (Number.isFinite(parsedSentiment)) {
                newsSentiment = Math.max(-100, Math.min(100, parsedSentiment));
                newsScoreAdjustment = (newsSentiment / 100) * AI_NEWS_MAX_IMPACT * AI_NEWS_SCORE_WEIGHT;
                aiScore += _scoredPts('News', newsScoreAdjustment);
                scoringLog.push(`News: ${newsScoreAdjustment >= 0 ? '+' : ''}${newsScoreAdjustment.toFixed(2)} (sentiment ${newsSentiment.toFixed(1)}, sources ${newsSourceCount}${xPostCount ? `, X ${xPostCount}` : ''})${_unscoredNote('News', newsScoreAdjustment)}`);
            }
        }

        // 9.6 Geopolitical Risk Detector (−10) — macro shock keywords in headlines
        if (headlines.length > 0) {
            const lowerHeadlines = headlines.join(' ').toLowerCase();
            const geoHit = GEO_RISK_KEYWORDS.find(kw => lowerHeadlines.includes(kw));
            if (geoHit) {
                aiScore -= 10;
                scoringLog.push(`GeoRisk: -10 (keyword: "${geoHit}" in headlines)`);
            }
        }

        // 9.7 VCP — Volatility Contraction Pattern (Minervini SEPA)
        // Detects shrinking weekly price ranges = institutional base forming before breakout.
        // Range measured as (weekHigh - weekLow) / midClose × 100 so it's price-scale neutral.
        let vcpPattern = 'none';
        if (highs.length >= 15 && lows.length >= 15 && closes.length >= 15) {
            const weekRangePct = (weekAgo) => {
                const len   = closes.length;
                const end   = len - (weekAgo - 1) * 5;
                const start = Math.max(0, end - 5);
                if (end <= start) return null;
                const wh  = highs.slice(start, end);
                const wl  = lows.slice(start, end);
                const wc  = closes.slice(start, end);
                const mid = wc.reduce((a, b) => a + b, 0) / wc.length;
                return mid > 0 ? (Math.max(...wh) - Math.min(...wl)) / mid * 100 : null;
            };
            const r1 = weekRangePct(1); // most recent week
            const r2 = weekRangePct(2); // week before
            const r3 = weekRangePct(3); // week before that
            // Require ≥5% genuine contraction per week (r1 ≤ r2 * 0.95).
            // Old check was r1 < r2 (strict) — a 0.01% difference scored +8,
            // causing 8-point swings when a single bar shifted the weekly window.
            if (r1 !== null && r2 !== null && r3 !== null && r1 <= r2 * 0.95 && r2 <= r3 * 0.95) {
                // 3-week contraction with meaningful tightening each week
                vcpPattern = 'confirmed';
                aiScore += 8;
                scoringLog.push(`VCP: +8 (3-wk contraction ${r3.toFixed(1)}%→${r2.toFixed(1)}%→${r1.toFixed(1)}% — Minervini base forming)`);
            } else if (r1 !== null && r2 !== null && r1 <= r2 * 0.80) {
                // Strong 2-week contraction (≥20% tighter — already a meaningful threshold)
                vcpPattern = 'forming';
                aiScore += 4;
                scoringLog.push(`VCP: +4 (2-wk contraction ${r2.toFixed(1)}%→${r1.toFixed(1)}% — base compressing)`);
            }
        }

        // 9.8 Volume Dry-Up (Minervini base confirmation)
        // During a proper base, volume declines = no distribution (institutions holding).
        // Expansion on breakout day = institutional entry confirmation.
        {
            const vols = quotes.map(q => q.volume).filter(v => v > 0);
            if (vols.length >= 30) {
                const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
                const recentVol = avg(vols.slice(-10));      // last 2 weeks
                const priorVol  = avg(vols.slice(-30, -20)); // 4–6 weeks ago (baseline)
                if (priorVol > 0) {
                    const volRatio = recentVol / priorVol;
                    // Graduated tiers — max 1-point step between adjacent tiers so a
                    // 0.01 ratio wiggle at a boundary only moves the score by 1, not 2-4.
                    let vduPoints = 0;
                    if      (volRatio < 0.55) { vduPoints = 5; }
                    else if (volRatio < 0.70) { vduPoints = 4; }
                    else if (volRatio < 0.80) { vduPoints = 3; }
                    else if (volRatio < 0.90) { vduPoints = 2; }
                    else if (volRatio < 0.95) { vduPoints = 1; }
                    if (vduPoints > 0) {
                        aiScore += vduPoints;
                        scoringLog.push(`VolDryUp: +${vduPoints} (volume at ${(volRatio * 100).toFixed(0)}% of prior — ${volRatio < 0.70 ? 'strong dry-up' : 'base forming'})`);
                    }
                }
            }
        }

        // 10. Market Cap Quality (±5)
        const _capPts = cap => (cap > 100e9 ? 3 : cap > 10e9 ? 2 : cap < 5e9 ? -5 : 0);
        aiScore += _capPts(marketCap);
        if (!MARKET_CAP_SCORING && realMarketCap > 0 && _capPts(realMarketCap) !== _capPts(marketCap)) {
            scoringLog.push(`MarketCap(shadow): ${_capPts(realMarketCap) >= 0 ? '+' : ''}${_capPts(realMarketCap)} vs ${_capPts(marketCap)} scored (${(realMarketCap / 1e9).toFixed(1)}B)`);
        }

        // 11. Sector Rotation (±8) — COMPASS ETF-based RS ranking (primary)
        // Falls back to the post-scan intra-bot cache when COMPASS data is unavailable.
        {
            let sectorLabel = null;
            try {
                sectorLabel = await compassService.getSectorLabel(sector);
            } catch { /* non-blocking */ }

            if (!sectorLabel && _sectorRotation.updatedAt > 0) {
                sectorLabel = _sectorRotation.hot.has(sector)  ? 'rotating_in'
                            : _sectorRotation.cold.has(sector) ? 'rotating_out'
                            : 'neutral';
            }

            if (sectorLabel === 'rotating_in')  {
                aiScore += 8;
                scoringLog.push(`SectorRotation: +8 (${sector} rotating in — COMPASS)`);
            } else if (sectorLabel === 'rotating_out') {
                aiScore -= 8;
                scoringLog.push(`SectorRotation: -8 (${sector} rotating out — COMPASS)`);
            }
        }

        // 12. SONAR Smart Money (±8) — PANTHEON STEP 8
        // smartMoneyScore is 0–1 from institutionalOwnership + insider transactions.
        {
            let smAdj = 0;
            if (smartMoneyScore > 0.70)      { smAdj = +8; scoringLog.push(`SmartMoney: +8 (strong institutional ${(smartMoneyScore * 100).toFixed(0)}%)${_unscoredNote('SmartMoney', 8)}`); }
            else if (smartMoneyScore > 0.55) { smAdj = +4; scoringLog.push(`SmartMoney: +4 (moderate institutional)${_unscoredNote('SmartMoney', 4)}`); }
            else if (smartMoneyScore < 0.35) { smAdj = -4; scoringLog.push(`SmartMoney: -4 (low institutional interest)`); }
            aiScore += _scoredPts('SmartMoney', smAdj);
        }

        // 12b. SHORT FLOAT / SQUEEZE POTENTIAL (±8)
        // High short float + uptrend = squeeze fuel (short-covering amplifies the move).
        // Very low short float = clean institutional setup (no trapped-short overhead).
        // High short float + downtrend = shorts are right → penalise.
        if (shortInterestData) {
            const { shortRatio, shortPercentOfFloat } = shortInterestData;
            if (shortPercentOfFloat !== null) {
                // Is the stock in a short-term uptrend? Use 5-day and 1-day change.
                const inUptrend = change > 0 && (closes.length >= 5 ? price > price5dAgo : true);

                if (shortPercentOfFloat >= 0.20 && inUptrend) {
                    // Heavy short + price moving up = explosive squeeze setup
                    const ratioNote = shortRatio ? `, ${shortRatio.toFixed(1)}d DTC` : '';
                    aiScore += 8;
                    scoringLog.push(`Squeeze: +8 (${(shortPercentOfFloat * 100).toFixed(0)}% float short${ratioNote} — squeeze fuel)`);
                } else if (shortPercentOfFloat >= 0.10 && inUptrend) {
                    aiScore += 4;
                    scoringLog.push(`Squeeze: +4 (${(shortPercentOfFloat * 100).toFixed(0)}% float short + uptrend)`);
                } else if (shortPercentOfFloat < 0.02) {
                    // Very low short = "clean" — institutions aren't fighting this
                    aiScore += 3;
                    scoringLog.push(`ShortFloat: +3 (only ${(shortPercentOfFloat * 100).toFixed(1)}% short — clean setup)`);
                } else if (shortPercentOfFloat >= 0.20 && !inUptrend) {
                    // Heavily shorted and falling → shorts are right, stay away
                    aiScore -= 5;
                    scoringLog.push(`Squeeze: -5 (${(shortPercentOfFloat * 100).toFixed(0)}% float short but downtrend — avoid)`);
                }
            }
        }

        // 13. CANSLIM (±14) — PANTHEON STEP 4: EPS growth + Revenue growth
        if (fundamentals) {
            const eg = fundamentals.earningsGrowth;
            const rg = fundamentals.revenueGrowth;
            if (eg !== null) {
                if      (eg >= 0.25) { aiScore += 8; scoringLog.push(`CANSLIM_EPS: +8 (${(eg*100).toFixed(0)}% growth)`); }
                else if (eg >= 0.10) { aiScore += 4; scoringLog.push(`CANSLIM_EPS: +4 (${(eg*100).toFixed(0)}% growth)`); }
                else if (eg < 0)     { aiScore -= 5; scoringLog.push(`CANSLIM_EPS: -5 (negative earnings growth)`); }
            }
            if (rg !== null) {
                if      (rg >= 0.20) { aiScore += 6; scoringLog.push(`CANSLIM_Rev: +6 (${(rg*100).toFixed(0)}% growth)`); }
                else if (rg >= 0.10) { aiScore += 3; scoringLog.push(`CANSLIM_Rev: +3 (${(rg*100).toFixed(0)}% growth)`); }
            }
        }

        // 14. Reddit Alt Data (±6) — retail crowd signal
        if (redditData && redditData.scoreAdj !== 0) {
            aiScore += redditData.scoreAdj;
            scoringLog.push(`Reddit: ${redditData.scoreAdj >= 0 ? '+' : ''}${redditData.scoreAdj} (${redditData.mentions} mentions)`);
        }

        // 15. PULSE Gemini (±5) — AI-powered news sentiment bonus
        let geminiAdjForGate = null; // read by the buy-time Strong Bearish block (see opportunities below)
        if (geminiResult) {
            const gemAdj = Math.round((geminiResult.score - 50) / 10); // maps 0-100 → -5..+5
            geminiAdjForGate = gemAdj;
            if (gemAdj !== 0) {
                aiScore += _scoredPts('Gemini', gemAdj);
                scoringLog.push(`Gemini: ${gemAdj >= 0 ? '+' : ''}${gemAdj} (${geminiResult.label})${_unscoredNote('Gemini', gemAdj)}`);
            }

            // 15b. PULSE Risk Flags — hard skip / heavy penalty, distinct from ordinary
            // sentiment. A fraud allegation or active regulator investigation is a
            // different kind of bad news than a missed quarter — one blends into a
            // ±5 score, the other shouldn't be buyable on a strong technical setup
            // alone. Adopted from swing-trading-agent's Research Agent (2026-09-06).
            // False positives cost a skipped candidate; false negatives here cost
            // real capital into exactly the kind of setup that gaps down 40% on the
            // next headline — asymmetry favors erring toward the hard skip.
            const riskFlags = geminiResult.riskFlags || [];
            if (riskFlags.length > 0) {
                const HARD_SKIP_FLAGS = new Set([
                    'fraud_allegation', 'regulatory_action', 'accounting_concern', 'delisting_risk'
                ]);
                const hasHardSkipFlag = riskFlags.some(f => HARD_SKIP_FLAGS.has(f));
                // Hard-skip only on Gemini's own read. Found 2026-09-07: the Ollama
                // fallback (especially the small "fast" live model under queue
                // backpressure when Gemini is quota-exhausted) fabricates these often
                // enough to be net-harmful — it hard-skipped 41 symbols in one
                // afternoon, including MU on a legitimate earnings-driven breakout
                // (score 100, zero real fraud/regulatory story) plus HPQ and CVE with
                // the identical flag combo seconds apart. An Ollama-sourced hard-skip
                // tier flag now falls through to the same heavy-penalty treatment as
                // the soft flags instead of an absolute veto.
                if (hasHardSkipFlag && geminiResult.source === 'gemini') {
                    logger.info(`[PULSE/RiskFlag] ${symbol} — hard skip`, { riskFlags, source: geminiResult.source });
                    if (onSkip) onSkip(SKIP_REASONS.RISK_FLAG_HARD_SKIP, riskFlags.join(', '));
                    return null;
                }
                if (hasHardSkipFlag) {
                    logger.info(`[PULSE/RiskFlag] ${symbol} — downgraded to penalty, untrusted source`, { riskFlags, source: geminiResult.source });
                }
                // Softer flags (executive_departure, litigation_material), and
                // hard-skip-tier flags from an unverified (Ollama) source — heavy
                // penalty, not an absolute veto; these sometimes resolve fine.
                const penalty = Math.min(30, riskFlags.length * 15);
                aiScore -= penalty;
                scoringLog.push(`PULSE Risk Flag: -${penalty} (${riskFlags.join(', ')})`);
            }
        }

        // 16. Wyckoff Volume Analysis (0 to +15) — PANTHEON STEP 5
        {
            const vols    = quotes.map(q => q.volume).filter(v => v > 0);
            if (vols.length >= 20) {
                const avgVol20   = vols.slice(-20).reduce((a, b) => a + b, 0) / 20;
                const vol5d      = vols.slice(-5).reduce((a, b) => a + b, 0) / 5;
                const latestVol  = vols[vols.length - 1];
                let wyckoffScore = 0;

                // VDU: recent 5-bar avg < 50% of 20-bar avg (consolidation drying up)
                if (avgVol20 > 0 && vol5d < avgVol20 * 0.5) {
                    wyckoffScore += 5;
                    scoringLog.push('Wyckoff_VDU: +5 (volume drying up)');
                }
                // Up-days vol > Down-days vol (demand > supply over last 20 bars)
                let upVol = 0, downVol = 0;
                for (const bar of quotes.slice(-20)) {
                    if ((bar.close || 0) >= (bar.open || 0)) upVol += (bar.volume || 0);
                    else downVol += (bar.volume || 0);
                }
                if (upVol > downVol * 1.1) {
                    wyckoffScore += 5;
                    scoringLog.push(`Wyckoff_UvD: +5 (up-vol ${((upVol / (upVol + downVol || 1)) * 100).toFixed(0)}%)`);
                }
                // Breakout volume: latest bar > 2× 20-bar avg
                if (avgVol20 > 0 && latestVol > avgVol20 * 2) {
                    wyckoffScore += 5;
                    scoringLog.push(`Wyckoff_BRK: +5 (${(latestVol / avgVol20).toFixed(1)}× avg vol)`);
                }
                if (wyckoffScore > 0) aiScore += wyckoffScore;
            }
        }

        // 17. ORACLE Pattern (0 to +10) — PANTHEON STEP 3: VCP/Cup&Handle/Darvas
        if (oraclePattern.score > 0) {
            aiScore += oraclePattern.score;
            scoringLog.push(`Pattern: +${oraclePattern.score} (${oraclePattern.pattern})`);
        }

        // 18. PROPHET Earnings Forecast (±8) — pre-earnings direction signal (15-45d window)
        if (prophetResult && prophetResult.scoreAdj !== 0) {
            aiScore += prophetResult.scoreAdj;
            scoringLog.push(`Prophet: ${prophetResult.scoreAdj >= 0 ? '+' : ''}${prophetResult.scoreAdj} (${prophetResult.verdict}/${prophetResult.confidence})`);
        }

        // 19. VISION Directional Signal (±8) — rule-based directional classifier
        agentHealth.recordHeartbeat('VISION', 'OK', { symbol });
        const visionSignal = visionService.computeSignal(symbol, quotes, {
            sma50, sma150, sma200, sma200Rising, rsi, week52High
        });
        if (visionSignal.scoreAdj !== 0) {
            aiScore += visionSignal.scoreAdj;
            scoringLog.push(`VISION: ${visionSignal.scoreAdj >= 0 ? '+' : ''}${visionSignal.scoreAdj} (${visionSignal.direction}/${visionSignal.confidence})`);
        }

        // Points from the two parts that learn from our own trades, returned as learnedAdj so an
        // account's score switches can take them back out (utils/scoreComponentSwitch, 2026-12-27).
        let _learnedSage = 0, _learnedBrain = 0;
        // 20. SAGE Learned Adjustments (±5) — ORACLE self-improvement from validated trade history
        // Compute setupFamily inline here so SAGE can use it before the main const declaration below
        {
            const _sf = deriveStockSetupFamily({
                momentum, relativeStrength, highProximity, rsi, stochRSI,
                macdSignal: macdInterpretation?.signal || 'NEUTRAL',
                newsSentiment, distFromSma20Pct
            });
            const sageAdj = sageService.applySageAdj(_sf, sector, oraclePattern.pattern);
            if (sageAdj !== 0) {
                _learnedSage = sageAdj;
                aiScore += sageAdj;
                scoringLog.push(`SAGE: ${sageAdj >= 0 ? '+' : ''}${sageAdj} (learned adj for ${_sf}/${sector})`);
            }
        }

        // 21. LOCAL BRAIN — Historical win-rate boost from closed trade history (±6)
        // Uses this account's own trade data: sector × pattern × regime win rates.
        // Refreshes every 4 hours. No external API. No model. Pure statistics.
        {
            const _tBrainStart = Date.now();
            const brainResult = await localBrain.getScoreBoost({
                sector:    sector || 'Unknown',
                pattern:   oraclePattern.pattern || 'None',
                regime:    regime?.regime || 'UNKNOWN',
                entryHour: new Date().getHours(), // local hour — brain converts to ET via SQL
            });
            _stepTimes.localBrainMs = Date.now() - _tBrainStart;
            if (brainResult.boost !== 0) {
                _learnedBrain = brainResult.boost;
                aiScore += brainResult.boost;
                scoringLog.push(`LOCAL_BRAIN: ${brainResult.boost >= 0 ? '+' : ''}${brainResult.boost} (${brainResult.reason})`);
            }
        }

        // 22. EVOLVE Lite — Decision-table ML signal from 2Y OHLCV history (±8)
        // Trained on cached ohlcv_cache data: RSI×MACD×volume×52wk-proximity×trend.
        // Labels: 5-day forward return > 2% = WIN. No GPU, no library — pure stats.
        {
            const _tEvolveStart = Date.now();
            const evolveResult = await evolveService.getScoreBoost(symbol);
            _stepTimes.evolveMs = Date.now() - _tEvolveStart;
            if (evolveResult.boost !== 0) {
                aiScore += evolveResult.boost;
                scoringLog.push(`EVOLVE: ${evolveResult.boost >= 0 ? '+' : ''}${evolveResult.boost} (${evolveResult.reason})`);
            }
        }

        // 22.5. Regime Alignment (±8) — rewards momentum longs that align with the market regime.
        // This bot is long-only, so every entry is a bullish bet. A BULL_STRONG regime confirms
        // the macro tailwind; BEAR means we are fighting the tape and need a discount on conviction.
        // PANIC and CHOPPY are blocked at session level before any stock is ever analyzed.
        {
            const rt = regime?.regimeType || 'UNKNOWN';
            let regAdj = 0;
            if      (rt === 'BULL_STRONG') { regAdj = +8; scoringLog.push('RegimeAlignment: +8 (BULL_STRONG — tailwind confirmed)'); }
            else if (rt === 'BULL_MILD')   { regAdj = +4; scoringLog.push('RegimeAlignment: +4 (BULL_MILD — aligned with headwinds)'); }
            else if (rt === 'BEAR')        { regAdj = -8; scoringLog.push('RegimeAlignment: -8 (BEAR — fighting the tape)'); }
            // NEUTRAL → 0 (no log entry, no bonus or penalty)
            if (regAdj !== 0) aiScore += regAdj;
        }

        // 22.7. Weekly Timeframe Alignment (±8) — swing trades need the weekly trend to agree
        // with the daily signal. Derived from already-fetched daily bars, zero extra API calls.
        // Bullish weekly = close above WMA20 + positive 4-week return.
        // Bearish weekly = close below WMA20 + negative 4-week return.
        // Mixed (one of the two) applies a smaller penalty rather than the full -8.
        {
            const ws = getWeeklySignalFromDailyBars(quotes);
            if (ws) {
                let wtAdj = 0;
                if (ws.bullish) {
                    wtAdj = _scoredPts('WeeklyAlign', 8);
                    scoringLog.push(`WeeklyAlign: +8 (above WMA20, 4w return +${ws.return4w.toFixed(1)}%)${_unscoredNote('WeeklyAlign', 8)}`);
                } else if (ws.bearish) {
                    wtAdj = -8;
                    scoringLog.push(`WeeklyAlign: -8 (below WMA20, 4w return ${ws.return4w.toFixed(1)}% — higher TF bearish)`);
                } else if (!ws.aboveWma20) {
                    wtAdj = -4;
                    scoringLog.push(`WeeklyAlign: -4 (below WMA20 — weekly mixed)`);
                } else if (ws.return4w < 0) {
                    wtAdj = -2;
                    scoringLog.push(`WeeklyAlign: -2 (above WMA20 but 4w return ${ws.return4w.toFixed(1)}% — weakening)`);
                }
                aiScore += wtAdj;
            }
        }

        // 22.9. ATLAS Global Market Intelligence (±10) — PANTHEON STEP 8.5
        // Synthesises international indices, futures, DXY, commodities, and VIX
        // into a single macro environment score.  Sector-specific overlay adds ±2
        // on top (e.g. tech penalised on strong dollar, energy boosted on oil surge).
        // Cache is 15 min — single HTTP call per window regardless of stock count.
        {
            let atlasAdj = 0;
            let atlasReason = '';
            try {
                // sector is already resolved above via sectorMetadata
                const atlasResult = await globalSentimentService.getScoreAdjustment(sector);
                atlasAdj    = atlasResult.adj;
                atlasReason = atlasResult.reason;
            } catch {
                // non-blocking — leave atlasAdj = 0 if ATLAS unavailable
                atlasReason = 'unavailable';
            }
            // Also check the pre-fetched globalSentiment (fallback if getScoreAdjustment fails)
            if (atlasAdj === 0 && globalSentiment && globalSentiment.baseAdj !== 0) {
                atlasAdj    = globalSentiment.baseAdj;
                atlasReason = globalSentiment.label ?? 'cached';
            }
            if (atlasAdj !== 0) {
                // Penalties too can be switched off (2026-11-06 replay, 2023-26: trades after
                // ATLAS-bearish days averaged +0.61% vs +0.04% after bullish days — the penalty
                // landed on the better days). Platform-wide, set only by an approved request.
                const penaltyOff = atlasAdj < 0 &&
                    (await platformSettings.get('atlas_penalties_scored').catch(() => true)) === false;
                aiScore += penaltyOff ? 0 : _scoredPts('ATLAS', atlasAdj);
                scoringLog.push(`ATLAS: ${atlasAdj >= 0 ? '+' : ''}${atlasAdj} (${atlasReason})${penaltyOff ? ` ${UNSCORED_MARKER}` : _unscoredNote('ATLAS', atlasAdj)}`);
            }
        }

        // Signal Conflict Detector (±6) — penalises mixed conviction
        {
            const votes = [];
            if (rsi < 45)                                                votes.push('bull');
            else if (rsi > 60)                                           votes.push('bear');
            const macdDir = macdInterpretation?.signal || '';
            if (macdDir.includes('BULLISH'))                             votes.push('bull');
            else if (macdDir.includes('BEARISH'))                        votes.push('bear');
            if (momentum > 0.003)                                        votes.push('bull');
            else if (momentum < -0.003)                                  votes.push('bear');
            if (relativeStrength > 2)                                    votes.push('bull');
            else if (relativeStrength < -2)                              votes.push('bear');
            if (sma50 && price > sma50)                                  votes.push('bull');
            else if (sma50 && price < sma50)                             votes.push('bear');
            if (bb?.percentB < 0.3)                                      votes.push('bull');
            else if (bb?.percentB > 0.8)                                 votes.push('bear');
            const bullVotes = votes.filter(v => v === 'bull').length;
            const bearVotes = votes.filter(v => v === 'bear').length;
            if (bullVotes >= 2 && bearVotes >= 2) {
                const conflictPenalty = bullVotes === bearVotes ? -6 : -3;
                aiScore += conflictPenalty;
                scoringLog.push(`SignalConflict: ${conflictPenalty} (${bullVotes} bull vs ${bearVotes} bear)`);
            }
        }

        // ── Local 5-Model Ensemble Gate ──────────────────────────────────────────
        // Each "model" votes bullish/bearish/neutral from already-computed signals.
        // Zero new API calls — pure in-memory computation. No market-hours load added.
        //
        //   1. Trend     — MA alignment + momentum direction
        //   2. Volatility— VIX level + ATR expansion (from regime context)
        //   3. Sentiment — news score + Reddit/X signal
        //   4. Macro     — market regime type + rising rates flag
        //   5. MeanRev   — RSI + Bollinger %B + distance from SMA20
        //
        // Scoring: 4-5 bullish = +5 | 3 = 0 | 2 = -5 | 0-1 = -10
        {
            const rt = regime?.regimeType || 'NEUTRAL';

            // 1. Trend model
            const trendBull = (ttScore >= 6) && momentum > 0 && (sma50 ? price > sma50 : true);
            const trendBear = (ttScore <= 0) && momentum < 0;

            // 2. Volatility model (lower VIX + expanding ATR = favourable for momentum entries)
            const regimeVix  = typeof vixLevel === 'number' ? vixLevel : (regime?.vixLevel ?? 20);
            const atrExp     = regime?.atrExpansion ?? 1.0;
            const volBull    = regimeVix < 22 && atrExp >= 0.90;
            const volBear    = regimeVix > 30 || atrExp < 0.70;

            // 3. Sentiment model
            const sentBull   = newsSentiment > 15;
            const sentBear   = newsSentiment < -15;

            // 4. Macro model (regime type + rates)
            const risingRatesFlag = regime?.risingRates || false;
            const macroBull  = (rt === 'BULL_STRONG' || rt === 'BULL_MILD') && !risingRatesFlag;
            const macroBear  = rt === 'BEAR' || rt === 'PANIC';

            // 5. Mean-reversion model (not overbought, has room to run)
            const mrBull     = rsi < 55 && (bb?.percentB ?? 0.5) < 0.65 && distFromSma20Pct > -20;
            const mrBear     = rsi > 72 || (bb?.percentB ?? 0.5) > 0.90;

            const modelVotes = [
                trendBull && !trendBear,
                volBull   && !volBear,
                sentBull  && !sentBear,
                macroBull && !macroBear,
                mrBull    && !mrBear,
            ];
            const bullishCount = modelVotes.filter(Boolean).length;

            let ensembleAdj = 0;
            if      (bullishCount >= 4) { ensembleAdj = +5; }
            else if (bullishCount === 3) { ensembleAdj =  0; }
            else if (bullishCount === 2) { ensembleAdj = -5; }
            else                        { ensembleAdj = -10; }

            if (ensembleAdj !== 0) {
                aiScore += ensembleAdj;
                scoringLog.push(`Ensemble: ${ensembleAdj >= 0 ? '+' : ''}${ensembleAdj} (${bullishCount}/5 models bullish — trend:${modelVotes[0]?1:0} vol:${modelVotes[1]?1:0} sent:${modelVotes[2]?1:0} macro:${modelVotes[3]?1:0} mr:${modelVotes[4]?1:0})`);
            }
        }

        // 22.95. INTRADAY DIRECTION BIAS (0 / -4 / -8)
        // Compares current price to today's opening price (regularMarketOpen from Yahoo).
        // Buying a stock that is already 2%+ below its open means entering into intraday selling
        // pressure — the market is rejecting this stock today even if the daily setup looks good.
        // Avoids "knife catches" on otherwise high-scoring setups.
        // No API calls — quote.open is already fetched with the quote.
        {
            const todayOpen = quote.open;
            if (todayOpen && todayOpen > 0) {
                const intradayBias = (price - todayOpen) / todayOpen; // negative = trading below open
                if (intradayBias <= -0.02) {
                    aiScore -= 8;
                    scoringLog.push(`IntradayBias: -8 (${(intradayBias * 100).toFixed(1)}% below open — intraday selling)`);
                } else if (intradayBias <= -0.005) {
                    aiScore -= 4;
                    scoringLog.push(`IntradayBias: -4 (${(intradayBias * 100).toFixed(1)}% below open — mild weakness)`);
                } else if (intradayBias >= 0.02) {
                    aiScore += 2;
                    scoringLog.push(`IntradayBias: +2 (${(intradayBias * 100).toFixed(1)}% above open — intraday strength)`);
                }
            }
        }

        // Normalize score to 0-100 (pre-ORACLE). Keep the unclamped sum (2026-11-09): 388 of
        // 11-09's live decisions were exactly 100, so ties are ordered by it and it is logged so
        // we can test whether the excess above 100 predicts anything.
        const rawAiScore = Math.round(aiScore);
        aiScore = Math.max(0, Math.min(100, aiScore));

        // Preliminary R/R for ORACLE context (1.5× stop, 3× target baseline).
        // The VIX-scaled final value is computed below after the oracle block.
        let riskReward = (atr > 0 && price > 0)
            ? (atr * 3.0) / (atr * 1.5)
            : 2.0;

        // 23. ORACLE Verdict (±15) — AI final judge on pre-scored candidates
        // Budget-gated: at most ORACLE_MAX_PER_CYCLE fresh Claude calls per scan.
        // Cached results (1-hour window per symbol) are free and don't count.
        // HERMES RS sort means the best momentum stocks consume the budget first.
        let oracleVerdict = null;
        // Deadline-limited results are flagged so the cross-user analysis cache drops them
        // (see analyzeStockWithAICached) — the next cycle gets a real ORACLE attempt.
        let oracleDeadlineLimited = false;
        const oracleTimeLeftMs = oracleDeadline != null ? oracleDeadline - Date.now() : null;
        const oracleWanted = aiScore >= 55 && oracleService.isEnabled() && _oracleCycleCount < ORACLE_MAX_PER_CYCLE;
        if (oracleWanted && oracleTimeLeftMs != null && oracleTimeLeftMs <= 0) {
            oracleDeadlineLimited = true;
            scoringLog.push('ORACLE: skipped (live scan time budget spent)');
        } else if (oracleWanted) {
            _oracleCycleCount++;
            agentHealth.recordHeartbeat('ORACLE', 'START', { symbol });
            oracleVerdict = await oracleService.getVerdict({
                symbol, price,
                stage:          weinSteinStage,
                pattern:        oraclePattern.pattern,
                rsi:            rsi?.toFixed(1),
                macd:           macdInterpretation?.signal || 'NEUTRAL',
                atr:            atr?.toFixed(2),
                sma50, sma150, sma200,
                volume:         quote.volume,
                avgVolume:      quote.avgVolume,
                earningsGrowth: fundamentals?.earningsGrowth,
                revenueGrowth:  fundamentals?.revenueGrowth,
                daysToEarnings,
                geminiLabel:    geminiResult?.label || null,
                smartMoneyScore,
                sectorRank:     await compassService.getSectorLabel(sector).catch(() => null),
                riskReward,
                entry:          price,
                stop:           price - (atr * 1.5),
                target:         price + Math.max(week52High > price ? week52High - price : atr * 3, atr * 3),
                regime:         regime?.regime || 'UNKNOWN',
                fast:           liveMode,
                maxWaitMs:      oracleTimeLeftMs
            }).catch(() => null);

            // Only a give-up at the deadline counts — a fast failure (Ollama down, queue full)
            // keeps the old behavior (scored without ORACLE, result usable), so an Ollama outage
            // can't stall the score-decay exits that skip deadline-limited results.
            if (!oracleVerdict && oracleDeadline != null && Date.now() >= oracleDeadline) oracleDeadlineLimited = true;
            agentHealth.recordHeartbeat('ORACLE', oracleVerdict ? 'OK' : 'ERROR', { symbol });
            if (oracleVerdict) {
                const oAdj = oracleService.verdictToAdj(oracleVerdict.verdict, oracleVerdict.confidence);
                if (oAdj !== 0) {
                    aiScore = Math.max(0, Math.min(100, aiScore + oAdj));
                    scoringLog.push(`ORACLE: ${oAdj >= 0 ? '+' : ''}${oAdj} (${oracleVerdict.verdict}/${oracleVerdict.confidence} — ${oracleVerdict.thesis?.slice(0, 60)}...)`);
                }
                // ORACLE may supply better entry/stop/target — prefer Claude's values if present
                if (oracleVerdict.entry > 0) riskReward = parseFloat(oracleVerdict.riskReward?.split(':')[0] || riskReward);
            }
        }

        const setupFamily = deriveStockSetupFamily({
            momentum,
            relativeStrength,
            highProximity,
            rsi,
            stochRSI,
            macdSignal: macdInterpretation?.signal || 'NEUTRAL',
            newsSentiment,
            distFromSma20Pct
        });

        // Generate recommendation
        let recommendation = 'HOLD';
        if (aiScore >= 75) recommendation = 'STRONG BUY';
        else if (aiScore >= 65) recommendation = 'BUY';
        else if (aiScore <= 25) recommendation = 'STRONG SELL';
        else if (aiScore <= 35) recommendation = 'SELL';

        // ─── Jones R/R (PANTHEON STEP 6) ─────────────────────────────────────
        // Base multipliers from the sector trade profile:
        //   AGGRESSIVE (tech/growth): ATR×2.0 stop, ATR×4.0 target
        //   DEFENSIVE  (utils/staples/REITs): ATR×1.2 stop, ATR×2.0 target
        //   STANDARD   (default): ATR×1.5 stop, ATR×3.0 target
        //
        // VIX scaling: widens stops when the market is noisy, tightens when calm.
        //   VIX <15  → ×0.90 (tight market, stop-hunts rare)
        //   VIX <20  → ×1.00 (normal)
        //   VIX <25  → ×1.25 (elevated noise, give more room)
        //   VIX ≥25  → ×1.55 (high volatility, very wide stops needed)
        const _vix = typeof vixLevel === 'number' ? vixLevel : 20;
        const vixAtrScale = _vix < 15 ? 0.90
                          : _vix < 20 ? 1.00
                          : _vix < 25 ? 1.25
                          :             1.55;
        const stopMult   = tradeProfile.stopMult   * vixAtrScale;
        const targetMult = tradeProfile.targetMult * vixAtrScale;
        const rawStop      = price - (atr * stopMult);
        // ATR-adjusted stop cap: low-vol stocks (ATR% < 1%) don't need 5% breathing room —
        // holding a financial to -5% is dead money when its daily range is only 0.5%.
        // Cap their stop at 2×ATR% (min 2%). High-vol stocks keep the configured 5% max;
        // their position size is already smaller via the Kelly+ATR sizing formula.
        const _atrPct      = price > 0 ? atr / price : 0;
        const maxStopPct   = (_atrPct > 0 && _atrPct < 0.01)
            ? Math.max(_atrPct * 2.0, 0.02)
            : (tradeProfile.maxStopPct || 0.05);
        const stopFloor    = price * (1 - maxStopPct);
        const stopPrice    = Math.max(rawStop, stopFloor);
        const distToHigh   = week52High > price ? week52High - price : atr * targetMult;
        const targetPrice  = price + Math.max(distToHigh, atr * targetMult);
        // Refine riskReward with VIX-scaled stops (declared as let before oracle block above)
        riskReward         = (price - stopPrice) > 0
            ? (targetPrice - price) / (price - stopPrice)
            : 0;

        const analysis = {
            symbol,
            price,
            // When the quote this price came from was actually fetched — added
            // 2026-09-26 so the cross-provider price guard can reject a trade on a
            // stale primary price, not just one that happens to disagree with a
            // freshly-fetched secondary. Falls back to "now" if the provider didn't
            // stamp one, matching the existing DataGuard staleness check's pattern.
            priceFetchedAt: quote._fetchedAt || Date.now(),
            week52High,
            change,
            volume,
            volumeRatio: volumeRatio.toFixed(2),        // paced — see the Volume score above
            rawVolumeRatio: rawVolumeRatio.toFixed(2),
            rawAiScore,
            learnedAdj: { sage: _learnedSage, brain: _learnedBrain },
            marketCap,
            realMarketCap,
            sector,
            tradeProfile: tradeProfile.name,
            sectorMinScore: tradeProfile.minScore,
            strategyFamily: 'equity_long',
            setupFamily,
            weinSteinStage,
            aiScore: Math.round(aiScore),
            recommendation,
            // Confidence: score above 50 scaled to 0-100, capped honestly.
            // Score 82 (min gate) → 64%; 90 → 80%; 95 → 90%; 100 → 100%.
            // This spreads calibration across the real signal range rather than
            // compressing everything into 78-82% (the old formula artifact).
            confidence: Math.min(100, Math.max(0, (aiScore - 50) / 50 * 100)),
            vixLevel,
            entry:      Number(price.toFixed(2)),
            stop:       Number(stopPrice.toFixed(2)),
            target:     Number(targetPrice.toFixed(2)),
            riskReward: Number(riskReward.toFixed(2)),
            smartMoneyScore: Number(smartMoneyScore.toFixed(2)),
            // Technical indicators
            rsi: rsi.toFixed(2),
            bbPercentB: bb.percentB.toFixed(3),
            bbSignal: bbInterpretation?.signal || 'NEUTRAL',
            relativeStrength: relativeStrength.toFixed(2),
            week52HighProximity: (highProximity * 100).toFixed(1) + '%',
            // Relative strength fields — used by entry gate in runTradingSession
            ma50:        sma50  != null ? Number(sma50.toFixed(2))  : null,
            ma200:       sma200 != null ? Number(sma200.toFixed(2)) : null,
            aboveMa50:   sma50  != null ? price >= sma50  : null,
            aboveMa200:  sma200 != null ? price >= sma200 : null,
            goldenCross: (sma50 != null && sma200 != null) ? sma50 >= sma200 : null,
            earningsFlag,
            earningsSetup,
            daysToEarnings,
            newsSentiment: Number(newsSentiment.toFixed(1)),
            newsScoreAdjustment: Number(newsScoreAdjustment.toFixed(2)),
            newsSourceCount,
            xPostCount,
            scoringLog,
            // Gemini −3 or worse (2026-10-17 study, all scanned stocks): −1.55% vs the day's
            // average over the following week (Oct 9-15, t −2.9) and −0.81% over 5 days since
            // Sep 15 (t −2.5). Kept in the analysis/scan record; blocked only at buy time.
            geminiStrongBearish: geminiAdjForGate !== null && geminiAdjForGate <= -3,
            rsiInterpretation: rsiInterpretation.signal,
            macd: macd.histogram.toFixed(4),
            macdSignal: macdInterpretation?.signal || 'NEUTRAL',
            atr: atr.toFixed(2),
            atrPct: price > 0 ? Number((atr / price * 100).toFixed(3)) : 0, // ATR as % of price — use this for cross-stock vol comparison
            distFromSma20Pct: Number(distFromSma20Pct.toFixed(2)),
            distFromSma50Pct: Number(distFromSma50Pct.toFixed(2)),
            vcpPattern,
            sectorRotationTag: await compassService.getSectorLabel(sector).catch(() =>
                _sectorRotation.hot.has(sector)  ? 'rotating_in'  :
                _sectorRotation.cold.has(sector) ? 'rotating_out' : 'neutral'
            ),
            oraclePattern:    oraclePattern.pattern,
            patternScore:     oraclePattern.score,
            prophetVerdict:   prophetResult?.verdict   || null,
            prophetAdj:       prophetResult?.scoreAdj  || 0,
            visionDirection:  visionSignal.direction,
            visionProbability: visionSignal.probability,
            oracleVerdict:    oracleVerdict?.verdict   || null,
            oracleThesis:     oracleVerdict?.thesis    || null,
            oracleBearCase:   oracleVerdict?.bearCase  || null,
            masterAlignment:  oracleVerdict?.masterAlignment || [],
            oracleDeadlineLimited,
            // ATLAS — global macro context at time of scoring
            atlasLabel:       globalSentiment?.label      || null,
            atlasScore:       globalSentiment?.globalScore ?? null,
            atlasRawData:     globalSentiment?.rawData     || null,
            timestamp: new Date()
        };

        // Log AI decision with structured data
        logger.aiDecision(symbol, Math.round(aiScore), recommendation, {
            rawScore: rawAiScore,
            rsi: rsiInterpretation.signal,
            macd: macdInterpretation?.signal || 'NEUTRAL',
            volumeRatio: volumeRatio.toFixed(2),
            momentum: (momentum10d * 100).toFixed(2) + '%',
            newsSentiment: newsSentiment.toFixed(1),
            newsAdjustment: newsScoreAdjustment.toFixed(2),
            newsSources: String(newsSourceCount || 0),
            xPosts: String(xPostCount || 0)
        });

        return analysis;
    } catch (error) {
        logger.error('Error analyzing stock', { symbol, error: error.message });
        if (onSkip) onSkip(SKIP_REASONS.INTERNAL_ERROR, error.message.slice(0, 150));
        return null;
    } finally {
        // Fires on every exit path (success, early return, or catch) — logged as a single
        // structured line so later symbols' step times can be compared against earlier
        // ones in the same run to see which specific phase is growing, if any.
        _stepTimes.totalMs = Date.now() - _t0;
        logger.info(`[Timing] analyzeStockWithAI ${symbol}`, _stepTimes);
    }
}

// Cross-user analysis cache — analyzeStockWithAI() takes no userId; it's purely a
// function of (symbol, vixLevel, regime), the same for every account. With multiple
// users enrolled and their scan cycles now running in parallel, each one was calling
// it fresh for the same candidates, multiplying external API load (Yahoo/Gemini/SEC)
// by the number of concurrent users for identical data — directly worsening the rate
// limiting that was already making cycles slow enough to hit the scheduler's 4-minute
// timeout (see enhancedAIScheduler.js's per-user cycle lock, added alongside this the
// same day, 2026-07-17). Single-flight: the first caller for a symbol triggers the
// real fetch; every other caller for that same symbol within the TTL awaits the same
// in-flight (or already-resolved) promise instead of re-fetching.
const _analysisCache = new Map(); // symbol -> { promise, expiresAt }
const ANALYSIS_CACHE_TTL_MS = 4 * 60 * 1000; // just under the 5-min scheduler interval

function analyzeStockWithAICached(symbol, vixLevel, regime, oracleDeadline = null) {
    const cached = _analysisCache.get(symbol);
    if (cached && Date.now() < cached.expiresAt) {
        return cached.promise;
    }
    const promise = analyzeStockWithAI(symbol, vixLevel, null, regime, true, null, oracleDeadline); // liveMode — real-time entry scan
    const entry = { promise, expiresAt: Date.now() + ANALYSIS_CACHE_TTL_MS };
    _analysisCache.set(symbol, entry);
    // A failed analysis shouldn't poison the cache for the full TTL — let the next caller retry fresh.
    // Same for one scored without ORACLE only because this cycle ran out of time: callers already
    // awaiting it share it, but the next cycle should get a real ORACLE attempt, not a 4-min reuse.
    const evict = () => { if (_analysisCache.get(symbol) === entry) _analysisCache.delete(symbol); };
    promise.then(r => { if (r?.oracleDeadlineLimited) evict(); }, evict);
    return promise;
}

/**
 * Scan entire market universe and find best opportunities
 * @param {string} userId
 * @param {number} limit - max results to return
 * @param {number} [overrideMinScore] - optional regime-adjusted min score
 */
async function scanMarketForOpportunities(userId, limit = 50, overrideMinScore = null, cycleStartedAt = Date.now()) {
    const oracleDeadline = cycleStartedAt + LIVE_ORACLE_CUTOFF_MS;
    const scanStopAt     = cycleStartedAt + LIVE_SCAN_CUTOFF_MS;
    // Budget reset moved to resetOracleCycleBudget(), called once per scheduler tick —
    // see ORACLE_MAX_PER_CYCLE's comment for why resetting it here (once per USER, when
    // all users' scans run concurrently) never actually enforced anything.
    logger.info('Scanning market for opportunities', { userId, limit });

    const [vixLevel, regime] = await Promise.all([
        getVixLevel(),
        marketRegimeService.getMarketRegime(),
        tradeIntelligenceService.ensureTradeIntelligenceSchema()
    ]);
    const riskConfig = await getUserRiskConfig(userId);
    const minBuyScore = overrideMinScore !== null ? overrideMinScore : riskConfig.minBuyScore;
    // Per-account score switches: paper drops SAGE + LOCAL_BRAIN by default, plus any approved
    // switches (utils/scoreComponentSwitch). null = the shared score as is.
    const _scoreAdj = await scoreSwitch.getAdjustment(userId).catch(() => null);
    if (_scoreAdj) logger.info('[ScoreSwitch] Judging on this account\'s score', { userId, switches: scoreSwitch.describe(_scoreAdj) });

    // Score calibration — runs once per day as a background suggestion, never auto-applies.
    // The calibrator reads closed trade history and sends a Telegram suggestion when the
    // data recommends a different floor. The user reviews and approves any changes manually.
    scoreCalibratorService.runDailySuggestion(userId, minBuyScore).catch(e =>
        logger.warn('[ScoreCalibrator] Daily suggestion failed (non-blocking)', { error: e.message })
    );

    // Universe selection — three-tier fallback:
    // Tier 1 (best): Nightly pre-scored candidates from daily_universe_analysis.
    //   Overnight scan covered ALL tickers; market hours only re-analyzes top ~120 for fresh prices.
    //   3-5× fewer analyzeStockWithAI() calls, full market coverage including emerging tickers.
    // Tier 2: Dynamic pre-market cache (built at 8:45 AM ET).
    // Tier 3: Live HERMES fetch (first run or cache miss).
    let _rawUniverse;
    try {
        const precomputedReady = await precomputedUniverseService.isAvailable();
        if (precomputedReady) {
            // Phase 1 selection experiment (paper only, SELECTION_EXPERIMENT_USER_IDS): keep
            // the highest "oversold" scores instead of the highest AI scores. The daily
            // control-vs-oversold comparison is logged by the scheduler, not here, so it is
            // recorded even on days the regime guard skips the scan.
            // Per-account stock-picking method (strategySettingsService): paper can be promoted
            // automatically; a live account changes only through an approved request.
            const _selectionMethod = await require('./strategySettingsService').getSelectionMethod(userId);
            const precomputedList = await precomputedUniverseService.loadCandidates({
                ...(_selectionMethod !== 'control' ? { rankBy: _selectionMethod } : {}),
                minScore: Math.max(80, minBuyScore - 5), // quality floor: ≥80 removes noise while keeping stocks that gap up intraday
                scoreAdj: _scoreAdj,
                // Cut from 120 — each candidate re-runs the full live PULSE+ORACLE pipeline,
                // and with Gemini's free-tier quota exhausted almost immediately every real
                // scan, that means 5-15s of genuine local-Ollama-LLM inference PER candidate,
                // not a rate limit. 116 candidates was reliably taking 5-10 real minutes,
                // blowing past the scheduler's 4-min window for any account with room to buy
                // (confirmed live 2026-07-31/08-01 on a zero-holdings account: 150+/253 cycles
                // timed out, zero trades). Candidates already come back ORDER BY ai_score DESC,
                // so this keeps exactly the best-scored overnight picks and only trims the
                // long tail that rarely clears minBuyScore anyway — same selection quality,
                // roughly a third of the LLM calls.
                limit:    40
            });
            if (precomputedList.length >= 10) {
                _rawUniverse = precomputedList; // already { symbol, marketCap, sector }
                logger.info('[PrecomputedUniverse] Using nightly pre-scored candidates', {
                    userId, count: _rawUniverse.length, source: 'daily_universe_analysis'
                });
            }
        }
    } catch (_precompErr) {
        logger.warn('[PrecomputedUniverse] Failed to load — falling back to live scan', { error: _precompErr.message });
    }

    if (!_rawUniverse) {
        _rawUniverse = dynamicUniverseService.isCacheReady()
            ? dynamicUniverseService.getScanUniverse()
            : await marketScreenerService.getStockUniverse();
    }

    // Adaptive universe cap — fewer stocks in weak regimes reduces noise and compute
    const REGIME_UNIVERSE_CAPS = { BEAR: 150, NEUTRAL: 250, BULL_MILD: 350, BULL_STRONG: 400 };
    const universeCap = REGIME_UNIVERSE_CAPS[regime?.regimeType] || 300;
    const universe = _rawUniverse.slice(0, universeCap);

    const _srcLabel = universe.length > 0 && universe[0]._preScreened
        ? 'precomputed_overnight'
        : dynamicUniverseService.isCacheReady() ? 'dynamic_cache' : 'hermes_live';

    logger.info('Market scan started', {
        userId,
        universeSize:   universe.length,
        universeCap,
        universeSource: _srcLabel,
        vixLevel:       vixLevel.toFixed(2),
    });
    
    // Filter by minimum market cap + Minervini quick pre-filter.
    // Pre-screened stocks (from overnight scan) skip passesQuickFilter — already applied overnight.
    const qualified = universe.filter(stock =>
        stock.marketCap >= riskConfig.minMarketCap &&
        (stock._preScreened || marketScreenerService.passesQuickFilter(stock))
    );

    const _universeSourceLabel = universe.length > 0 && universe[0]._preScreened
        ? 'precomputed_overnight'
        : dynamicUniverseService.isCacheReady() ? 'dynamic_cache' : 'hermes_live';

    logger.info('Stocks qualified by market cap + quick filter', {
        userId,
        universeIn:   universe.length,
        qualified:    qualified.length,
        minMarketCap: riskConfig.minMarketCap,
        source:       _universeSourceLabel
    });

    // Cap live-scan candidates to what this account can actually use. `qualified` is
    // already sorted best-score-first (nightly pre-scoring, ORDER BY ai_score DESC), so
    // trimming the tail loses little quality but directly cuts the per-cycle time budget —
    // each candidate costs one full live PULSE+ORACLE Ollama round trip plus data-gather,
    // and under today's real conditions (Yahoo network instability + concurrent live-cycle
    // Ollama demand) that's running 40-200s+ per symbol, not the few seconds this was tuned
    // for. An account with maxOpenPositions=1 gains nothing from evaluating 37 candidates
    // it can only ever fill one slot from — confirmed live 2026-08-31: anilboddu1
    // (maxOpenPositions=1) blew the 4-min cycle timeout scanning all 37, NFLX alone taking
    // 234.8s. 10x maxOpenPositions (floor 15) keeps a real buffer for candidates that fail
    // downstream filters (R/R, sector, extension, min-notional) without scanning far more
    // than any account could ever act on. Live-cycle scan only (scanMarketForOpportunities
    // is exclusively called with a userId, never from the nightly batch scan) — nightly
    // scoring of the full universe is unaffected.
    //
    // Single-position accounts get a tighter cap still (8, not the 15 floor). Found
    // 2026-09-02: even with the 15-candidate cap and every other fix in place, anilboddu1
    // was still completing only ~50% of cycles inside the global 2:30 PM ET no-new-entries
    // cutoff (enhancedAITradingBot.js ~line 3586) -- every completed cycle found real,
    // qualifying opportunities (score up to 100) but by the time the scan finished, the
    // cutoff had often already passed. For an account that can only ever act on ONE
    // candidate, spending time evaluating 15 when 8 already gives a real shot at finding
    // a qualifying one is pure latency with no offsetting benefit -- the constraint for
    // this account class isn't candidate quality, it's finishing before the clock runs out.
    const CANDIDATE_CAP = (riskConfig.maxOpenPositions || 1) <= 1
        ? 8
        : Math.max(15, (riskConfig.maxOpenPositions || 1) * 10);
    let scanList = qualified.length > CANDIDATE_CAP ? qualified.slice(0, CANDIDATE_CAP) : qualified;
    if (scanList.length < qualified.length) {
        logger.info('[LiveCandidateCap] Trimmed live-scan candidates to fit cycle budget', {
            userId, qualified: qualified.length, capped: scanList.length, maxOpenPositions: riskConfig.maxOpenPositions
        });
    }

    // Analyze all stocks in batches (reduced to prevent Yahoo Finance rate limiting)
    const opportunities = [];
    const allAnalyzed = []; // all fulfilled results — used to build sector rotation cache
    const batchSize = 5;  // Reduced from 20 to 5 to respect rate limits

    // env list (paper) or an approved per-account setting (strategy_settings.scan_rotation)
    const _rotSettings = await require('./strategySettingsService').getSizingSettings(userId);
    const _rotating = scanRotationEnabled(userId) || _rotSettings.scanRotation;
    // per-account keep-top (approved setting) — kmadined 2026-11-03: with one 5-stock batch per
    // cycle, keeping the top 5 meant the rest of the list almost never advanced
    const _keepTop = _rotSettings.scanRotationKeepTop ?? SCAN_ROTATION_KEEP_TOP;
    if (_rotating) scanList = rotateScanList(scanList, _scanCursor.get(String(userId)) || 0, _keepTop);
    let _attempted = 0; // symbols actually sent for analysis this cycle (advances the rotation)

    for (let i = 0; i < scanList.length; i += batchSize) {
        // See LIVE_SCAN_CUTOFF_MS — act on what's already scored rather than let the
        // scheduler's 4-min timeout throw the whole cycle's work away.
        if (Date.now() >= scanStopAt) {
            logger.warn('[LiveScanBudget] Scan time budget spent — evaluating candidates scored so far', {
                userId, analyzed: i, total: scanList.length,
                elapsedSec: Math.round((Date.now() - cycleStartedAt) / 1000)
            });
            break;
        }
        const batch = scanList.slice(i, i + batchSize);
        _attempted += batch.length;
        const results = await Promise.allSettled(
            batch.map(stock => analyzeStockWithAICached(stock.symbol, vixLevel, regime, oracleDeadline))
        );

        results.forEach((result, index) => {
            if (result.status === 'fulfilled' && result.value) {
                // Copy, never mutate: result.value is shared with other accounts via the analysis cache.
                const analysis = _scoreAdj ? scoreSwitch.applyTo(result.value, _scoreAdj) : result.value;
                const stockInfo = batch[index];
                const enriched = {
                    ...analysis,
                    sector: analysis.sector || stockInfo.sector,
                    industry: stockInfo.industry
                };

                // Track every analyzed stock for sector rotation intelligence
                allAnalyzed.push(enriched);

                // Only consider BUY or STRONG BUY with good score.
                // sectorMinScore enforces a higher bar for defensive sectors (Utilities/Staples/REITs = 78)
                // so they almost never pass the momentum scanner without a hard exclusion list.
                const effectiveMinScore = Math.max(minBuyScore, analysis.sectorMinScore || 0);
                // Never buy what Gemini rates Strong Bearish (−3 or worse) — see geminiStrongBearish.
                if (analysis.geminiStrongBearish) {
                    logger.info('[GeminiGate] Skipping — Gemini rates it Strong Bearish', {
                        userId, symbol: analysis.symbol, aiScore: analysis.aiScore
                    });
                } else if (analysis.aiScore >= effectiveMinScore &&
                    (analysis.recommendation === 'BUY' || analysis.recommendation === 'STRONG BUY')) {
                    opportunities.push(enriched);
                }
            }
        });
        
        // This pause exists to respect Yahoo Finance rate limits — but it used to fire
        // unconditionally on every batch even when Yahoo wasn't touched or already
        // wasn't the bottleneck, adding ~72s of pure dead time to a 116-candidate scan
        // (24 batches × 3s) on top of whatever the real analysis took. That's exactly
        // why zero-holdings accounts (which can never take the "portfolio at capacity"
        // early exit and so run this full loop every single cycle) were reliably
        // blowing past the scheduler's 4-min timeout with nothing to show for it
        // (confirmed live 2026-07-31: anilboddu1, 150/253 cycles over 7 days timed out).
        // The shared Yahoo circuit breaker (added 2026-07-29) already knows precisely
        // when Yahoo is actually rate-limited — defer to it instead of a blind sleep:
        // pay the full pause only while the breaker is tripped, otherwise a short gap
        // is enough to stay polite to the other per-symbol APIs (Alpaca, Gemini, SEC).
        const { isYahooRateLimited } = require('../utils/yfClient');
        await new Promise(resolve => setTimeout(resolve, isYahooRateLimited() ? 3000 : 300));
        
        // Progress update
        if ((i + batchSize) % 100 === 0) {
            logger.info('Market scan progress', {
                userId,
                analyzed: Math.min(i + batchSize, scanList.length),
                total: scanList.length,
                opportunitiesFound: opportunities.length
            });
        }
    }
    
    if (_rotating) {
        const _uid = String(userId);
        _scanCursor.set(_uid, (_scanCursor.get(_uid) || 0) + Math.max(0, _attempted - _keepTop));
        logger.info('[ScanRotation] Cycle coverage', { userId, attempted: _attempted, keepTop: _keepTop, listSize: scanList.length, nextCursor: _scanCursor.get(_uid) });
    }

    // Per-user scan outcome summary — analyzeStockWithAI itself is shared/cached across
    // users (its own "AI Decision" log line carries no userId, by design, so the same
    // analysis isn't redone per user), which made it impossible to tell whether a given
    // user's scan cycle ever actually saw a qualifying candidate versus finding none.
    // Needed this 2026-08-25 tracing why anilboddu1 has gone ~19 days without a trade
    // despite a low (65) score bar — couldn't tell from logs whether candidates were
    // scored and fell short, or something upstream (e.g. the known zero-holdings
    // full-loop-every-cycle cost flagged in the comment below) kept the loop from
    // ever completing far enough to know.
    const _topScore = allAnalyzed.length
        ? Math.max(...allAnalyzed.map(a => Number(a.aiScore) || 0)) : null;
    logger.info('User scan outcome', {
        userId,
        candidatesAnalyzed: allAnalyzed.length,
        opportunitiesFound: opportunities.length,
        topScore: _topScore,
        minBuyScore,
        oracleSkippedForTime: allAnalyzed.filter(a => a.oracleDeadlineLimited).length,
        elapsedSec: Math.round((Date.now() - cycleStartedAt) / 1000)
    });

    // Refresh sector rotation cache from this scan (applied as boost/penalty in the next cycle)
    if (allAnalyzed.length > 0) {
        refreshSectorRotationCache(allAnalyzed);
        // Persist live PANTHEON scores to DB so the Signals page shows intraday re-scores.
        // Fire-and-forget — a cache miss is harmless, Signals page falls back to nightly score.
        _saveLiveScores(allAnalyzed).catch(e =>
            logger.warn('[LiveCache] Failed to save live scores', { err: e.message })
        );
    }

    const intelligenceAdjusted = await Promise.all(
        opportunities.map(async (opportunity) => {
            const expectancyStats = await tradeIntelligenceService.getExpectancyAdjustment({
                botType: 'stock',
                strategyFamily: opportunity.strategyFamily || 'equity_long',
                setupFamily: opportunity.setupFamily,
                regime: regime.regime,
                userId
            });

            const baseAiScore = Number(opportunity.aiScore || 0);
            const adjustedAiScore = Math.max(0, Math.min(100, baseAiScore + expectancyStats.scoreAdjustment));

            return {
                ...opportunity,
                regime: regime.regime,
                baseAiScore,
                aiScore: Math.round(adjustedAiScore),
                expectancyStats,
                expectancyAdjustment: expectancyStats.scoreAdjustment
            };
        })
    );

    const filteredOpportunities = intelligenceAdjusted.filter(
        (opportunity) => opportunity.aiScore >= minBuyScore
    );

    // Setup priority: breakout_leader (Minervini pivot breakout) > oversold_reversal >
    // quality_continuation > mean_reversion_bounce. Used as tiebreaker within same score band.
    // Validated by June 18 backtest: breakout_leader avg +0.12% vs quality_continuation +0.02%.
    const SETUP_PRIORITY = { breakout_leader: 4, oversold_reversal: 3, quality_continuation: 2, mean_reversion_bounce: 1 };

    const _buyMethod = await require('./strategySettingsService').getSelectionMethod(userId);
    if (_buyMethod !== 'control') {
        // The account's stock-picking method (strategySettingsService), via the same shared
        // ordering the candidate loader uses. Start from AI-score order so ties keep it.
        filteredOpportunities.sort((a, b) => b.aiScore - a.aiScore);
        const _ordered = await selectionExperiment.orderByMethod(filteredOpportunities, _buyMethod, {
            log: o => o.scoringLog, sector: o => o.sector, score: o => o.aiScore,
            rsi: o => parseFloat(o.rsi), price: o => o.price ?? o.entry, symbol: o => o.symbol,
        });
        filteredOpportunities.splice(0, filteredOpportunities.length, ..._ordered);
        for (const o of filteredOpportunities) { o.selectionMethod = _buyMethod; o.oversoldScore = selectionExperiment.oversoldScore(o.scoringLog); }
        logger.info('[SelectionExperiment] Buy order by account method', {
            userId, method: _buyMethod, top: filteredOpportunities.slice(0, 5).map(o => `${o.symbol}(${o.aiScore})`),
        });
    } else filteredOpportunities.sort((a, b) => {
        // Primary: AI score, wide band — a genuinely dominant score always wins outright,
        // tier only breaks a close tie. Was tier-first with score as the tiebreaker (so
        // ANY tier-1/2 candidate outranked EVERY tier-3 one regardless of score gap) until
        // 2026-09-05: DELL scored STRONG BUY 83-99 for 5 straight trading days (Aug 31-
        // Sep 4) during a real +20%+ breakout, passed prescreen every one of those days,
        // and was never bought by any live account — tagged tier 3 (velocity/mover pool,
        // not "static quality"), it sorted behind every tier-1/2 candidate that cycle no
        // matter how much lower their scores were, and lost out once CANDIDATE_CAP/limit
        // truncated the list. Tier still matters (a mega-cap at 82 is generally the safer
        // pick over a speculative mover at 83), it just can no longer bury a clear winner.
        if (Math.abs(b.aiScore - a.aiScore) >= 5) return b.aiScore - a.aiScore;
        // Within a close (<5 pt) score band: prefer the higher-quality tier.
        if ((a.tier || 3) !== (b.tier || 3)) return (a.tier || 3) - (b.tier || 3);
        // Tiebreaker: setup family — breakout_leader > oversold_reversal > quality_continuation > mean_reversion_bounce
        const spDiff = (SETUP_PRIORITY[b.setupFamily] || 0) - (SETUP_PRIORITY[a.setupFamily] || 0);
        if (spDiff !== 0) return spDiff;
        // Next tiebreaker: VCP confirmed stocks first
        const vcpA = a.vcpPattern === 'confirmed' ? 2 : a.vcpPattern === 'forming' ? 1 : 0;
        const vcpB = b.vcpPattern === 'confirmed' ? 2 : b.vcpPattern === 'forming' ? 1 : 0;
        if (vcpB !== vcpA) return vcpB - vcpA;
        // Final fallback: the unclamped score (many candidates tie at the 100 cap)
        return (b.rawAiScore ?? b.aiScore) - (a.rawAiScore ?? a.aiScore);
    });

    // Raise minimum score for speculative (tier 5)
    const filteredByTier = filteredOpportunities.filter(
        (opportunity) => {
            if (opportunity.tier === 5) return opportunity.aiScore >= Math.max(75, minBuyScore);
            return opportunity.aiScore >= minBuyScore;
        }
    );

    await Promise.all(
        filteredByTier.slice(0, Math.min(limit, 15)).map((opportunity) =>
            tradeIntelligenceService.recordCandidate(userId, {
                botType: 'stock',
                symbol: opportunity.symbol,
                setupFamily: opportunity.setupFamily,
                strategyFamily: opportunity.strategyFamily,
                regime: opportunity.regime,
                score: opportunity.aiScore,
                scoreAdjustment: opportunity.expectancyAdjustment,
                sizeMultiplier: opportunity.expectancyStats?.sizeMultiplier,
                expectancy: opportunity.expectancyStats?.expectancy,
                confidence: opportunity.expectancyStats?.confidence,
                metadata: {
                    baseAiScore: opportunity.baseAiScore,
                    recommendation: opportunity.recommendation,
                    sector: opportunity.sector,
                    daysToEarnings: opportunity.daysToEarnings ?? null,
                    newsSentiment: opportunity.newsSentiment,
                    ...(opportunity.selectionMethod ? { selectionArm: opportunity.selectionMethod, oversoldScore: opportunity.oversoldScore } : {}),
                    relativeStrength: opportunity.relativeStrength,
                    scoringLog: opportunity.scoringLog
                }
            })
        )
    );
    logger.info('Market scan complete', { 
        userId,
        totalOpportunities: filteredByTier.length,
        returning: Math.min(filteredByTier.length, limit),
        scanned: allAnalyzed.length,
        regime: regime.regime
    });
    const scanResult = filteredByTier.slice(0, limit);
    scanResult._scanned = allAnalyzed.length;
    return scanResult;
}

/**
 * Execute autonomous trading for a user
 */
// ── Cross-cycle position-slot guard ───────────────────────────────────────────
// The buy loop's position cap compares the holdings snapshot taken when THIS cycle started
// against THIS cycle's own buys — blind to another cycle for the same user buying at the
// same time. Cycles do overlap: enhancedAIScheduler.js force-clears a per-user lock older
// than 15 min, and morning cycles ran 30-97 min on 2026-10-05, so three kmadined cycles
// were placing buys at once around 11:00 and took the account from 4 to 8 positions
// against a max of 6. Right before each order, re-count from live sources — DB holdings,
// broker pending buy orders, and slots reserved in-process by any cycle in the last few
// minutes — then check-and-reserve synchronously (no await in between), so two cycles
// can't both pass. Reservations simply expire: by then the order is visible at the broker
// or in holdings, so no explicit release (which could open a gap) is needed.
const _pendingBuySlots = new Map(); // userId -> Map(symbol -> expiresAt)
const PENDING_BUY_SLOT_TTL_MS = 3 * 60 * 1000;

async function _reservePositionSlot(userId, symbol, maxPositions) {
    const coreSymbols = await coreHoldings.getCoreSymbols(userId);
    // A core symbol is never bought as a swing trade (one holdings row = one strategy),
    // and core positions don't use up swing slots.
    if (coreSymbols.has(String(symbol).toUpperCase())) return { ok: false, duplicate: true, count: 0 };
    const held = ((await holdingsDb.getUserHoldings(userId)) || [])
        .map(h => String(h.symbol).toUpperCase())
        .filter(s => !coreSymbols.has(s));
    let brokerPendingBuys = [];
    try {
        const orders = await brokerService.getOpenOrders(userId);
        brokerPendingBuys = orders
            .filter(o => o.side === 'buy' && !String(o.symbol).includes('/')) // crypto has its own book
            // A Core order (client_order_id "core-…", e.g. a whole-share order held at Alpaca for weeks) is not a
            // swing position and must not use up a swing slot (cold review 2026-12-25).
            .filter(o => !require('../utils/coreOrderIds').isCoreOrder(o) && !coreSymbols.has(String(o.symbol).toUpperCase()))
            .map(o => String(o.symbol).toUpperCase());
    } catch (err) {
        logger.warn('[SlotGuard] Could not read open orders — counting holdings + in-process reservations only', {
            userId, error: err.message
        });
    }
    // Synchronous from here on — the count and the reservation are one atomic step.
    const now = Date.now();
    const reserved = _pendingBuySlots.get(userId) || new Map();
    for (const [s, expiresAt] of reserved) if (expiresAt <= now) reserved.delete(s);
    const sym = String(symbol).toUpperCase();
    const occupied = new Set([...held, ...brokerPendingBuys, ...reserved.keys()]);
    if (occupied.has(sym)) return { ok: false, duplicate: true, count: occupied.size };
    if (occupied.size >= maxPositions) return { ok: false, duplicate: false, count: occupied.size };
    reserved.set(sym, now + PENDING_BUY_SLOT_TTL_MS);
    _pendingBuySlots.set(userId, reserved);
    return { ok: true, count: occupied.size + 1 };
}

async function executeAutonomousTrading(userId) {
    const cycleStartedAt = Date.now(); // live scan's time budget is measured from here
    agentHealth.recordHeartbeat('ARROW', 'START', { userId });
    try {
        logger.info('Starting autonomous trading', { userId });

        await ensurePhase0Schema();
        await tradeIntelligenceService.ensureTradeIntelligenceSchema();

        // PANTHEON Activation Gate — log current step and any unmet gates at every run
        evaluateGates(userId).catch(e =>
            logger.warn('[ActivationGate] Gate evaluation failed (non-blocking)', { error: e.message })
        );

        // COMPASS — prefetch sector RS ranks so the sector rotation scoring is fresh
        compassService.getSectorRanks().catch(e =>
            logger.warn('[COMPASS] Sector rank prefetch failed (non-blocking)', { error: e.message })
        );

        // ATLAS — pre-warm global market sentiment cache before per-stock scoring begins
        globalSentimentService.getGlobalSentiment().catch(e =>
            logger.warn('[ATLAS] Global sentiment prefetch failed (non-blocking)', { error: e.message })
        );

        const [globalControl, userControls] = await Promise.all([
            getGlobalTradingControl(),
            getUserTradingControls(userId)
        ]);

        if (!globalControl.globalTradingEnabled) {
            logger.warn('Global trading kill switch active, skipping trading', {
                userId,
                reason: globalControl.killSwitchReason || null
            });
            return {
                success: false,
                message: globalControl.killSwitchReason
                    ? `Global trading disabled: ${globalControl.killSwitchReason}`
                    : 'Global trading disabled'
            };
        }

        if (!userControls.aiTradingEnabled) {
            logger.warn('AI trading disabled for user, skipping trading', { userId });
            return { success: false, message: 'AI trading disabled for user' };
        }

        if (userControls.emergencyStopEnabled) {
            logger.warn('User emergency stop enabled, skipping trading', { userId });
            return { success: false, message: 'User emergency stop enabled' };
        }

        // Check if market is open
        if (!isMarketOpen()) {
            logger.info('Market is closed, skipping trading', { userId });
            return { success: false, message: 'Market is closed' };
        }

        // Data-freshness guard: verify live quote is reachable before allowing trades.
        // Each call has a hard 8-second timeout — Yahoo 429 retry loops can otherwise
        // hang indefinitely and freeze the scheduler's isRunning lock for the entire day.
        const DATA_MAX_AGE_MS = parseInt(process.env.DATA_MAX_AGE_MS || '120000'); // 2 min default
        const _dataGuardTimeout = (promise) =>
            Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error('DataGuard timeout')), 8000))]);
        {
            let dataOk = false;
            try {
                const testQuote = await _dataGuardTimeout(dataProvider.getQuote('SPY'));
                const quoteAge = Date.now() - (testQuote._fetchedAt || 0);
                if (testQuote._fetchedAt && quoteAge > DATA_MAX_AGE_MS) {
                    logger.error('[DataGuard] Quote data is stale, halting trading', {
                        userId, ageMs: quoteAge, maxAgeMs: DATA_MAX_AGE_MS
                    });
                    return { success: false, message: `Market data is stale (${Math.round(quoteAge / 1000)}s old). Trading paused until fresh data available.` };
                }
                dataOk = true;
            } catch (dataErr) {
                logger.warn('[DataGuard] Primary provider unreachable — trying Yahoo Finance fallback', {
                    userId, error: dataErr.message
                });
            }
            if (!dataOk) {
                try {
                    const yfClient = require('../utils/yfClient');
                    await _dataGuardTimeout(yfClient.quote('SPY'));
                    logger.info('[DataGuard] Yahoo Finance fallback succeeded — proceeding with trading', { userId });
                    dataOk = true;
                } catch (yahooErr) {
                    logger.warn('[DataGuard] Both providers unreachable or timed out — proceeding with caution', {
                        userId, error: yahooErr.message
                    });
                    // Fail-open: Alpaca order submission will still reject if prices are stale.
                    // Better to attempt the cycle than freeze the scheduler for the entire session.
                    dataOk = true;
                }
            }
        }

        const [riskConfig, regime] = await Promise.all([
            getUserRiskConfig(userId),
            marketRegimeService.getMarketRegime()
        ]);

        // ── Regime shift detection ───────────────────────────────────────────────
        // Compare current regime to the last known regime for this user.
        // If it changed, send a Telegram alert describing what behaviour will change.
        {
            const prev = _lastRegimePerUser.get(userId);
            const curKey = `${regime.regime}:${regime.regimeType}`;
            const prevKey = prev ? `${prev.regime}:${prev.regimeType}` : null;
            if (prevKey && prevKey !== curKey) {
                const rt = (regime.regimeType || '').toUpperCase();
                const isBearish = rt.includes('BEAR') || rt === 'RISK_OFF' || rt === 'PANIC';
                const isBullish = rt.includes('BULL') || rt === 'RISK_ON' || rt === 'TRENDING_UP';
                const impacts = [];
                if (isBearish) {
                    impacts.push('Exit thresholds tightened (7% / 12% / 20%)');
                    impacts.push('New entries: score bar raised');
                    impacts.push('breakout_leader entries blocked');
                } else if (isBullish) {
                    impacts.push('Exit thresholds relaxed (12% / 18% / 30%)');
                    impacts.push('Position size multiplier increased');
                } else {
                    impacts.push('Neutral mode: standard thresholds apply');
                }

                // ── Immediate downgrade response ─────────────────────────────────────
                // Regime-scaled exit thresholds and position caps already recompute every
                // cycle from the *current* regime, so those apply on the very next cycle
                // regardless. What doesn't happen automatically: reacting *this instant* to
                // the transition itself — cancelling orders that were queued under the old
                // regime's assumptions and giving open positions an extra margin of safety
                // while the market digests the shift.
                const prevRank = _regimeRank(prev.regimeType);
                const curRank  = _regimeRank(regime.regimeType);
                if (curRank < prevRank) {
                    _regimeDowngradeUntil.set(userId, Date.now() + 2 * 3600000); // 2h extra-tighten window
                    try {
                        const openOrders  = await brokerService.getOpenOrders(userId).catch(() => []);
                        // Entry buys only. A buy STOP is a short position's protection (paper bear side,
                        // 2026-11-20) — cancelling it on a downgrade would leave the short unprotected at the
                        // worst moment. Option orders belong to the options tests, not the swing bot.
                        // Core orders (client_order_id "core-…") are the user's own long-term limit orders, not swing
                        // entries — a regime change must not cancel them (cold review 2026-12-25).
                        const { isCoreOrder } = require('../utils/coreOrderIds');
                        const pendingBuys = (openOrders || []).filter(o => o.side === 'buy'
                            && !isCoreOrder(o)
                            && !['stop', 'stop_limit', 'trailing_stop'].includes(o.type)
                            && (o.asset_class || 'us_equity') === 'us_equity');
                        for (const o of pendingBuys) {
                            try {
                                await brokerService.cancelOrder(userId, o.id);
                                logger.warn('[RegimeShift] Cancelled pending buy order on regime downgrade', {
                                    userId, symbol: o.symbol, orderId: o.id
                                });
                            } catch (_cancelErr) { /* order may have already filled/cancelled */ }
                        }
                    } catch (_ordersErr) { /* non-blocking */ }
                    impacts.push('Pending buy orders cancelled; trailing stops tightened an extra 2h');
                }

                const shiftMsg = [
                    '🔄 *MARKET REGIME SHIFT*',
                    '',
                    `Previous: ${prev.regime} (${prev.regimeType || '?'})`,
                    `Current:  *${regime.regime}* (${regime.regimeType})`,
                    '',
                    '*Behaviour changes:*',
                    ...impacts.map(l => `  • ${l}`),
                    '',
                    `VIX: ${regime.vixLevel || '?'} | Score floor: ${regime.minBuyScore || '?'}`
                ].join('\n');
                alertService.sendMessage(userId, shiftMsg).catch(() => {});
                logger.info('[RegimeShift] Alert queued', {
                    userId, from: prevKey, to: curKey
                });
            }
            _lastRegimePerUser.set(userId, {
                regime: regime.regime,
                regimeType: regime.regimeType,
                seenAt: Date.now()
            });
        }

        // Apply market regime overrides — regime caps risk and raises bar in bear/neutral markets.
        // Adaptive score: user base (minBuyScore) adjusted by regime quality.
        // BULL_STRONG → -3 pts (allow more trades in a rising market)
        // BULL_MILD   → -1 pt
        // NEUTRAL     → +2 pts (be more selective when direction is unclear)
        // CHOPPY      → +5 pts
        // BEAR        → +6 pts (only high-conviction trades in downtrend)
        // PANIC       → +10 pts (near-impossible bar — exits only)
        const REGIME_SCORE_OFFSET = {
            'BULL_STRONG': -3, 'BULL_MILD': -1,
            'NEUTRAL': 2, 'CHOPPY': 5, 'BEAR': 6, 'PANIC': 10
        };
        const _regimeOffset    = REGIME_SCORE_OFFSET[regime.regimeType || regime.regime] ?? 0;
        const effectiveMaxRisk = Math.min(riskConfig.maxPortfolioRisk, regime.maxRisk);
        let effectiveMinScore = Math.max(0, Math.min(100, riskConfig.minBuyScore + _regimeOffset));
        const healthMultiplier = await getSystemHealthMultiplier(userId);
        let effectiveSizeMultiplier = (regime.positionSizeMultiplier || 1.0) * healthMultiplier;

        // CHOPPY breakout override (2026-08-15, paper accounts only while this is being
        // validated): the CHOPPY gate below is a hard block built from lagging lookback
        // signals, so a genuine same-day breakout can sit blocked for a day+ before those
        // catch up. marketRegimeService.breakoutConfirmed is a narrow, same-day check (SPY
        // + QQQ both up meaningfully, real volume, VIX calm) computed independently of the
        // lookback gate. When both agree this is real, allow entries through but only the
        // highest-quality ones (85+ regardless of the account's own bar) at half the normal
        // CHOPPY position size — deliberately more conservative than a plain CHOPPY day, not
        // less. Live accounts stay fully blocked until this has proven out on paper.
        let _breakoutOverrideActive = false;
        if (regime.regimeType === 'CHOPPY' && regime.breakoutConfirmed) {
            const _creds = await userDb.getUserAlpacaCredentials(userId).catch(() => ({ isPaper: false }));
            if (_creds.isPaper !== false) {
                _breakoutOverrideActive = true;
                effectiveMinScore = Math.max(85, riskConfig.minBuyScore);
                effectiveSizeMultiplier = 0.5 * healthMultiplier;
            }
        }

        logger.info('Market regime applied', {
            userId,
            regime: regime.regime,
            regimeType: regime.regimeType,
            effectiveMaxRisk,
            effectiveMinScore,
            effectiveSizeMultiplier,
            healthMultiplier,
            breakoutOverrideActive: _breakoutOverrideActive,
            regimeDescription: regime.description,
            qqqAboveMa50: regime.qqqAboveMa50,
            risingRates: regime.risingRates,
            atrExpansion: regime.atrExpansion,
            spy5dRangePct: regime.spy5dRangePct
        });

        // PANIC regime — halt all new buys, manage exits only
        if (regime.regimeType === 'PANIC') {
            logger.warn('[RegimeGuard] PANIC regime — no new entries, managing exits only', {
                userId, vixLevel: regime.vixLevel, return20d: regime.return20d
            });
            await manageExistingPositions(userId);
            return { success: false, message: `Market in PANIC regime (VIX=${regime.vixLevel}, 20d=${regime.return20d}%) — exits only` };
        }

        // CHOPPY regime — momentum entries fail in range-bound markets, exits only.
        // Skip the block only when the breakout override above is active (paper-only,
        // same-day confirmed) — everyone else still exits-only, unchanged.
        if (regime.regimeType === 'CHOPPY' && !_breakoutOverrideActive) {
            logger.info('[RegimeGuard] CHOPPY regime — skipping momentum entries, managing exits', {
                userId, spy5dRangePct: regime.spy5dRangePct, atrExpansion: regime.atrExpansion
            });
            await manageExistingPositions(userId);
            return { success: true, message: `Market choppy (5d range=${regime.spy5dRangePct}%, ATR ratio=${regime.atrExpansion}) — exits only` };
        } else if (_breakoutOverrideActive) {
            logger.info('[RegimeGuard] CHOPPY + BREAKOUT CONFIRMED (paper) — allowing 85+ entries at half size', {
                userId, spyChangePct: regime.spyChangePct, qqqChangePct: regime.qqqChangePct,
                spyVolRatio: regime.spyVolRatio, effectiveMinScore, effectiveSizeMultiplier
            });
        }

        // Use regime-adjusted config for this session
        const sessionRiskConfig = {
            ...riskConfig,
            maxPortfolioRisk: effectiveMaxRisk,
            minBuyScore: effectiveMinScore
        };

        // Fetch Kelly metrics once per session (null if < 10 trades history)
        const kellyMetrics = await performanceService.getKellyMetrics(userId);

        const vixLevel = await getVixLevel();
        
        // Get account and portfolio info
        const account = await accountDb.getTradingAccount(userId);
        const portfolio = await tradingServiceDB.getPortfolioSummary(userId);

        let availableBalance = parseFloat(account.balance);
        // Swing view of the portfolio: core holdings don't count toward max positions, sector
        // caps, heat or the swing investment budget (a 50% core would otherwise block every
        // swing buy). totalPortfolioValue stays the whole account, so swing sizes are unchanged.
        const _coreSymbols = await coreHoldings.getCoreSymbols(userId);
        const currentHoldings = (portfolio.holdings || []).filter(h => !_coreSymbols.has(String(h.symbol).toUpperCase()));

        // For Alpaca broker: fetch live account values FIRST so that StrategyScale,
        // sector allocation checks, and the daily loss circuit breaker all operate on
        // the real portfolio value — not a stale DB figure that may be 100× too large
        // (e.g. a $500 live account that has a $200K paper balance in the DB).
        let totalPortfolioValue = portfolio.totalPortfolioValue || availableBalance;
        if (process.env.BROKER === 'alpaca') {
            try {
                const brokerAcct = await brokerService.getAccountInfo(userId);
                totalPortfolioValue = brokerAcct.portfolioValue || availableBalance;
                // Use actual cash (not buying power) so the bot never sizes positions using margin credit.
                // Buying power includes Reg-T margin (~2×) which would let the bot over-deploy.
                availableBalance = Math.max(0, brokerAcct.cashBalance ?? brokerAcct.buyingPower);
                sessionRiskConfig._brokerDayPnl = Number.isFinite(brokerAcct.equity) && Number.isFinite(brokerAcct.lastEquity) && brokerAcct.lastEquity > 0
                    ? brokerAcct.equity - brokerAcct.lastEquity : null;
                // 2026-12-16: Core holdings are the user's long-term positions, outside the swing
                // bot. Their daily moves were counted against the bot's daily loss limit —
                // chandra6347's transferred-in LAES fell $1,020 and halted all swing buys all day
                // while the bot's own trades were about flat. Take the Core positions' day change
                // out. If positions can't be read, keep the whole-account figure (the stricter one).
                if (Number.isFinite(sessionRiskConfig._brokerDayPnl) && _coreSymbols.size > 0) {
                    try {
                        const corePnl = coreIntradayPnl(await brokerService.getPositions(userId), _coreSymbols);
                        if (corePnl !== 0) {
                            logger.info('[SHIELD] Daily loss excludes Core holdings', {
                                userId, accountDayPnl: sessionRiskConfig._brokerDayPnl.toFixed(2), coreDayPnl: corePnl.toFixed(2)
                            });
                            sessionRiskConfig._brokerDayPnl -= corePnl;
                        }
                    } catch (posErr) {
                        logger.warn('[SHIELD] Could not read positions to exclude Core from daily loss — using whole account', { userId, err: posErr.message });
                    }
                }
                logger.info('[CashGuard] Synced from Alpaca', {
                    userId,
                    portfolioValue: totalPortfolioValue.toFixed(2),
                    cashAvailable:  availableBalance.toFixed(2),
                    buyingPower:    brokerAcct.buyingPower?.toFixed(2),
                });
            } catch (bpErr) {
                // 2026-10-29: the DB fallback is not a real account value (kmadined: $10,697 vs a real
                // ~$7,510, cash $5,062 vs $1,879). It set the drawdown breaker's peak and halted every
                // later cycle at a fake 30% drawdown. Now: no new buys and no peak update this cycle.
                sessionRiskConfig._accountUnverified = true;
                logger.warn('[CashGuard] Could not fetch Alpaca account — no new buys this cycle (DB balance is not trusted)', {
                    userId, err: bpErr.message
                });
            }
        }

        // 2026-12-25: cash already promised to resting buy orders (Core orders held at Alpaca for weeks, scheduled
        // Core buys, any other limit buy). Alpaca's cash doesn't drop for them, so without this swing could spend it
        // and the waiting order would then fill on margin. Fails CLOSED: no new swing buys this cycle if the open
        // orders can't be read (cold review of the Core GTC design).
        if (!sessionRiskConfig._accountUnverified) {
            try {
                const promised = require('../utils/openOrderCash').openBuyNotionalOf(await brokerService.getOpenOrders(userId));
                if (promised > 0) {
                    availableBalance = Math.max(0, availableBalance - promised);
                    logger.info('[CashGuard] Carved out cash promised to open buy orders', { userId, promised: promised.toFixed(2), availableBalance: availableBalance.toFixed(2) });
                }
            } catch (ooErr) {
                sessionRiskConfig._openOrdersUnverified = true; // blocks new buys only (drawdown / loss checks unchanged)
                logger.warn('[CashGuard] Could not read open orders — no new buys this cycle', { userId, err: ooErr.message });
            }
        }

        // Blitz capital carve-out — this same Alpaca account may also be running the
        // opt-in intraday module (Blitz), which draws from the same real cash pool.
        // Subtract whatever Blitz currently has deployed so swing never double-spends
        // dollars Blitz has already committed. Read-only and fail-open: a failure here
        // never blocks or delays a swing trade, it just proceeds without the carve-out
        // (matching the existing CashGuard's own fail-open behavior above).
        try {
            const capitalCoordinator = require('./capitalCoordinator');
            const intradayCommitted = await capitalCoordinator.getIntradayCommittedCapital(userId);
            if (intradayCommitted > 0) {
                availableBalance = Math.max(0, availableBalance - intradayCommitted);
                logger.info('[CashGuard] Carved out Blitz-committed capital', { userId, intradayCommitted: intradayCommitted.toFixed(2), availableBalance: availableBalance.toFixed(2) });
            }
        } catch (icErr) {
            logger.warn('[CashGuard] Could not read Blitz committed capital — proceeding without carve-out', { userId, err: icErr.message });
        }

        // Strategy vs Amount: dynamically cap maxOpenPositions and maxOrderNotional
        // proportional to the actual portfolio value. Ensures every user runs the same
        // strategy quality (minBuyScore unchanged) while position scale reflects balance.
        {
            const pv = totalPortfolioValue;
            const dynamicMaxPos = pv < 2000 ? 8 : pv < 15000 ? 10 : pv < 30000 ? 12 : pv < 75000 ? 14 : 15;
            const dynamicMaxNotional = Math.min(20000, Math.max(300, Math.round(pv * 0.10)));
            // Only tighten — never let DB config exceed what the balance can support
            if (sessionRiskConfig.maxOpenPositions > dynamicMaxPos) {
                sessionRiskConfig.maxOpenPositions = dynamicMaxPos;
            }
            if (sessionRiskConfig.maxOrderNotional > dynamicMaxNotional) {
                sessionRiskConfig.maxOrderNotional = dynamicMaxNotional;
            }
            logger.info('[StrategyScale] Proportional limits applied', {
                userId, portfolioValue: pv.toFixed(2),
                maxOpenPositions: sessionRiskConfig.maxOpenPositions,
                maxOrderNotional: sessionRiskConfig.maxOrderNotional
            });
        }

        logger.info('Account status', {
            userId,
            availableBalance: availableBalance.toFixed(2),
            holdings: currentHoldings.length,
            portfolioValue: totalPortfolioValue.toFixed(2)
        });

        // Check daily loss circuit breaker (dynamic % of portfolio — PANTHEON SHIELD)
        // Every halt below blocks new buys only — exits (trailing, take-profit, time) still run
        // (2026-11-08: these returned before manageExistingPositions, so a tripped limit froze exits too).
        const dailyLoss = await checkDailyLossLimit(userId, sessionRiskConfig, totalPortfolioValue, sessionRiskConfig._brokerDayPnl);
        if (dailyLoss.halt) {
            logger.error('Daily loss limit — no new buys, managing exits', { userId, ...dailyLoss });
            await manageExistingPositions(userId);
            return { success: false, message: dailyLoss.unavailable
                ? 'Daily loss check unavailable — no new buys this cycle'
                : `Daily loss limit reached ($${dailyLoss.dailyPnl.toFixed(2)} vs limit $${dailyLoss.lossLimit.toFixed(2)}) — exits only` };
        }

        // Check consecutive loss streak circuit breaker
        const streakBreaker = await checkLossStreakBreaker(userId);
        if (streakBreaker.halt) {
            alertService.alertTradingStarted(userId, 0, 0).catch(() => {}); // reuse for now — sends info
            logger.error('[CircuitBreaker] Trading halted due to consecutive loss streak', {
                userId, streak: streakBreaker.streak
            });
            await manageExistingPositions(userId);
            return { success: false, message: `Circuit breaker: ${streakBreaker.streak} consecutive losses — trading halted` };
        }
        
        // Max portfolio drawdown — 3-level PANTHEON circuit breaker
        const drawdownState = sessionRiskConfig._accountUnverified
            ? { halt: false, paperOnly: false, reduceSizing: false, drawdownPct: 0 }
            : await checkMaxDrawdown(userId, totalPortfolioValue);
        if (drawdownState.halt) {
            await manageExistingPositions(userId);
            return { success: false, message: drawdownState.unavailable
                ? 'Drawdown check unavailable — no new buys this cycle'
                : `Max drawdown exceeded (${drawdownState.drawdownPct.toFixed(1)}%) — all new buys halted` };
        }
        // Level 2: paper-only mode — block live new buys but allow the session to manage exits.
        // 2026-10-29: was brokerService.isLive, which reads the server-wide ALPACA_PAPER env
        // (true) — so Level 2 never applied to the per-user live accounts. Use the account's own
        // flag; if it can't be read, treat the account as live (fail closed).
        if (await drawdownBlocksLiveBuys(userId, drawdownState)) {
            logger.warn('[DrawdownBreaker] Live new buys blocked — paper-only mode active', {
                drawdownPct: drawdownState.drawdownPct.toFixed(2)
            });
            sessionRiskConfig._drawdownPaperOnly = true;
        }
        // Level 1: halve position sizes for all new entries this session
        if (drawdownState.reduceSizing) {
            sessionRiskConfig._drawdownReduceSizing = true;
        }

        // Weekly loss limit — PANTHEON SHIELD: halt if week P&L < -10% portfolio
        const weeklyHalt = await checkWeeklyLossLimit(userId, totalPortfolioValue, sessionRiskConfig);
        if (weeklyHalt) {
            await manageExistingPositions(userId);
            return { success: false, message: 'Weekly loss limit reached (or check unavailable) — no new buys, exits only' };
        }

        // Daily circuit breaker: halt new entries if EITHER condition fires:
        //   1. Stop-loss count ≥ DAILY_STOP_HALT (default 3) — signals hostile tape
        //   2. Realized losses today ≥ DAILY_LOSS_HALT_PCT % of equity (default 2%) — protects capital
        // Either condition alone is sufficient; whichever fires first triggers the halt.
        try {
            const _todayStopRes = await query(`
                SELECT
                    COUNT(*) FILTER (WHERE pnl < 0)  AS cnt,
                    COALESCE(SUM(pnl) FILTER (WHERE pnl < 0), 0) AS loss_sum
                FROM trades
                WHERE user_id = $1
                  AND action = 'SELL'
                  AND trade_date >= CURRENT_DATE
                  AND NOT (${PLANNED_LIQUIDATION_SQL})
            `, [userId]);
            const _todayStops   = parseInt(_todayStopRes.rows[0]?.cnt || 0);
            const _todayLossUsd = Math.abs(parseFloat(_todayStopRes.rows[0]?.loss_sum || 0));
            const _stopHaltThreshold = parseInt(process.env.DAILY_STOP_HALT || '3');
            const _lossHaltPct  = parseFloat(process.env.DAILY_LOSS_HALT_PCT || '2.0');

            // Condition 2: loss % of equity
            let _lossHaltFired = false;
            let _lossHaltMsg   = '';
            if (_lossHaltPct > 0 && totalPortfolioValue > 0) {
                const _todayLossPct = (_todayLossUsd / totalPortfolioValue) * 100;
                if (_todayLossPct >= _lossHaltPct) {
                    _lossHaltFired = true;
                    _lossHaltMsg   = `Daily loss limit: -$${_todayLossUsd.toFixed(2)} (${_todayLossPct.toFixed(2)}% of equity, limit ${_lossHaltPct}%)`;
                }
            }

            if (_todayStops >= _stopHaltThreshold || _lossHaltFired) {
                const reason = _lossHaltFired ? _lossHaltMsg : `${_todayStops} stop-losses fired today (limit: ${_stopHaltThreshold})`;
                logger.warn('[DailyCircuitBreaker] Halting new entries', { userId, reason });
                // Once per account per ET day (2026-11-30: it re-sent every cycle — 28 copies in 3 h).
                if (shouldSendBreakerAlert(userId)) {
                    alertService.sendMessage(userId,
                        `⚠️ *Daily Circuit Breaker Triggered*\n${reason}\n` +
                        `_No new entries until tomorrow — managing open positions only._`
                    ).catch(() => {});
                }
                await manageExistingPositions(userId);
                return { success: false, message: `Daily circuit breaker: ${reason}` };
            }
        } catch (_stopBreakerErr) {
            // Fail closed (2026-11-08): DB timeouts cluster on rough days — exactly when this matters.
            logger.warn('[DailyCircuitBreaker] Check failed — no new buys this cycle, managing exits', { err: _stopBreakerErr.message });
            await manageExistingPositions(userId);
            return { success: false, message: 'Daily circuit breaker check unavailable — no new buys this cycle' };
        }

        // SHIELD — FRED macro gate: raise minBuyScore or halt new buys in severe bear macro
        const macroSnapshot = await fredMacroService.getMacroSnapshot();
        if (macroSnapshot.macroSignal === 'bearish' && macroSnapshot.scoreAdj <= -8) {
            logger.warn('[SHIELD/FRED] Severe bearish macro — halting new purchases', {
                macroSignal: macroSnapshot.macroSignal,
                scoreAdj:    macroSnapshot.scoreAdj,
                fedFunds:    macroSnapshot.fedFundsRate,
                yieldSpread: macroSnapshot.yieldSpread10Y2Y
            });
            await manageExistingPositions(userId);
            return { success: false, message: `Macro environment too bearish (FRED scoreAdj: ${macroSnapshot.scoreAdj})` };
        }
        if (macroSnapshot.macroSignal === 'bearish') {
            // Moderate bearish: raise buy threshold by 5 pts so only high-conviction entries go through
            sessionRiskConfig.minBuyScore = Math.min(85, sessionRiskConfig.minBuyScore + 5);
            logger.info('[SHIELD/FRED] Moderate bearish macro — minBuyScore raised', {
                newMinBuyScore: sessionRiskConfig.minBuyScore,
                scoreAdj: macroSnapshot.scoreAdj
            });
        }

        // ── FOMC / Fed Day Gate ───────────────────────────────────────────────────
        const fomcWindow = checkFomcWindow();
        if (fomcWindow.isFomcDay) {
            sessionRiskConfig.minBuyScore = Math.min(95, sessionRiskConfig.minBuyScore + 10);
            logger.warn('[FOMC] Fed decision day — minBuyScore raised +10', {
                userId,
                newMinBuyScore: sessionRiskConfig.minBuyScore,
                fomcDate: fomcWindow.date
            });
        } else if (fomcWindow.isFomcEve) {
            sessionRiskConfig.minBuyScore = Math.min(90, sessionRiskConfig.minBuyScore + 5);
            logger.info('[FOMC] Fed eve — minBuyScore raised +5', {
                userId,
                newMinBuyScore: sessionRiskConfig.minBuyScore,
                fomcDate: fomcWindow.nextDate
            });
        }

        // ── CPI / NFP Release Gate ────────────────────────────────────────────────
        const macroReleaseEvents = checkMacroReleaseWindow();
        for (const evt of macroReleaseEvents) {
            if (evt.timing === 'today') {
                sessionRiskConfig.minBuyScore = Math.min(92, sessionRiskConfig.minBuyScore + 7);
                logger.warn(`[EVENT] ${evt.type} release day — minBuyScore raised +7`, {
                    userId, newMinBuyScore: sessionRiskConfig.minBuyScore, date: evt.date
                });
            } else {
                sessionRiskConfig.minBuyScore = Math.min(88, sessionRiskConfig.minBuyScore + 4);
                logger.info(`[EVENT] ${evt.type} release tomorrow — minBuyScore raised +4`, {
                    userId, newMinBuyScore: sessionRiskConfig.minBuyScore, date: evt.date
                });
            }
        }

        // ── Post-Holiday Return Day Gate ─────────────────────────────────────────
        // First trading day back from a holiday (e.g. Monday July 7 after July 4):
        // lower liquidity, wider spreads, gap fills, and position squaring by desks.
        // Raise minBuyScore +5 and cap new entries to 2 max for the day.
        if (isPostHolidayReturnDay()) {
            const prevScore = sessionRiskConfig.minBuyScore;
            sessionRiskConfig.minBuyScore = Math.min(93, sessionRiskConfig.minBuyScore + 5);
            logger.warn('[HolidayReturn] First trading day back — minBuyScore raised, entries limited', {
                userId,
                before: prevScore,
                after: sessionRiskConfig.minBuyScore,
                note: 'Post-holiday liquidity lower; widened spreads increase stop-hunt risk'
            });
        }

        // ── OPEX Gate (3rd Friday gamma unwind) ──────────────────────────────────
        const opexWindow = checkOpexWindow();
        if (opexWindow.isOpex) {
            sessionRiskConfig.minBuyScore = Math.min(90, sessionRiskConfig.minBuyScore + 5);
            logger.warn('[OPEX] Options expiration day — minBuyScore raised +5', {
                userId, newMinBuyScore: sessionRiskConfig.minBuyScore, opexDate: opexWindow.date
            });
        } else if (opexWindow.isOpexEve) {
            sessionRiskConfig.minBuyScore = Math.min(87, sessionRiskConfig.minBuyScore + 3);
            logger.info('[OPEX] OPEX eve — minBuyScore raised +3', {
                userId, newMinBuyScore: sessionRiskConfig.minBuyScore, opexDate: opexWindow.date
            });
        }

        // SHIELD — Gross exposure cap: total market value < 75% of portfolio
        const totalMarketValue    = currentHoldings.reduce((sum, h) => sum + (h.marketValue || 0), 0);
        const grossExposurePct    = totalPortfolioValue > 0 ? totalMarketValue / totalPortfolioValue : 0;
        const maxGrossExposure    = riskConfig.maxGrossExposurePct || 0.75;
        if (grossExposurePct >= maxGrossExposure) {
            logger.info('[SHIELD] Gross exposure cap reached — no new buys', {
                userId, grossExposurePct: (grossExposurePct * 100).toFixed(1) + '%', cap: (maxGrossExposure * 100) + '%'
            });
            await manageExistingPositions(userId);
            return { success: true, message: `Gross exposure cap reached (${(grossExposurePct * 100).toFixed(1)}%)` };
        }

        // SHIELD — Portfolio beta gate: prevent over-correlation with the market
        const portfolioBeta    = await computePortfolioBeta(currentHoldings, totalPortfolioValue).catch(() => 1);
        const maxPortfolioBeta = riskConfig.maxPortfolioBeta || 1.5;
        if (portfolioBeta > maxPortfolioBeta) {
            logger.warn('[SHIELD] Portfolio beta too high — no new buys', {
                userId, portfolioBeta, maxPortfolioBeta
            });
            await manageExistingPositions(userId);
            return { success: false, message: `Portfolio beta ${portfolioBeta} exceeds max ${maxPortfolioBeta}` };
        }
        if (portfolioBeta > 0) {
            logger.info('[SHIELD] Portfolio beta OK', { userId, portfolioBeta });
        }

        // Send trading started alert — rate-limited to once per hour so the bot
        // cycling every 5 minutes doesn't flood Telegram with identical messages.
        const _lastSent = _tradingStartedLastSent.get(userId) || 0;
        if (Date.now() - _lastSent >= 3600_000) {
            _tradingStartedLastSent.set(userId, Date.now());
            alertService.alertTradingStarted(userId, availableBalance, currentHoldings.length).catch(() => {});
        }

        // VIX Spike Monitor — halt immediately on EXTREME/PANIC spike (fast moves
        // may not yet be reflected in the polled vixLevel from this cycle)
        const spikeState = vixMonitor.getSpikeState();
        if (spikeState.spikeActive && (spikeState.level === 'EXTREME' || spikeState.level === 'PANIC')) {
            logger.warn('[VIXSpike] Halting new entries — spike active', {
                userId, level: spikeState.level,
                vix: spikeState.vixAtSpike, pctChange: spikeState.pctChange?.toFixed(1)
            });
            await manageExistingPositions(userId);
            return {
                success: false,
                message: `VIX spike halt (${spikeState.level} — VIX ${spikeState.vixAtSpike?.toFixed(1)}, ${spikeState.pctChange >= 0 ? '+' : ''}${spikeState.pctChange?.toFixed(1)}% move)`
            };
        }

        // Check VIX - reduce trading if too volatile
        if (vixLevel > sessionRiskConfig.maxVix) {
            logger.warn('VIX too high, skipping new purchases', { userId, vixLevel: vixLevel.toFixed(2) });
            alertService.alertHighVIX(userId, vixLevel).catch(() => {});
            // Still check for stop-loss and exits
            await manageExistingPositions(userId);
            return { success: false, message: `Market too volatile (VIX: ${vixLevel.toFixed(2)})` };
        }

        // Manage existing positions (stop-loss, take-profit, trailing stops)
        await manageExistingPositions(userId);

        // SENTINEL live-readiness gate — blocks new buys only; exits above have already run.
        // Checked once per session (30-day look-back). Fail-open if DB errors so daily loss
        // and drawdown circuit breakers still protect.
        {
            const { checkLiveReadiness } = require('./liveReadinessService');
            const readiness = await checkLiveReadiness(String(userId));
            if (!readiness.ready) {
                logger.error('[SENTINEL] Live-readiness gate blocked new buys (exits already managed)', {
                    userId, reason: readiness.reason, blockers: readiness.blockers
                });
                alertService.sendMessage(userId,
                    `⛔ *SENTINEL: New Buys Blocked*\n` +
                    `_${readiness.reason}_\n\n` +
                    Object.entries(readiness.blockers)
                        .filter(([, v]) => v > 0)
                        .map(([k, v]) => `  • ${k}: ${v}`)
                        .join('\n') +
                    `\n\n_Exits still managed. Resolve the issue then restart the bot._`
                ).catch(() => {});
                return { success: false, message: `SENTINEL gate: ${readiness.reason}` };
            }
        }

        // Calculate how much we can invest
        const maxInvestment = totalPortfolioValue * sessionRiskConfig.maxPortfolioRisk;
        const currentInvestment = currentHoldings.reduce((sum, h) => sum + (h.marketValue || 0), 0);
        const availableToInvest = Math.min(
            availableBalance,
            maxInvestment - currentInvestment
        );

        // Count unique symbols — partial fills create multiple rows for the same symbol
        const uniqueHeldSymbols = new Set(currentHoldings.map(h => h.symbol));
        logger.info('Investment capacity calculated', {
            userId,
            availableToInvest: availableToInvest.toFixed(2),
            maxPositions: sessionRiskConfig.maxOpenPositions,
            currentPositions: uniqueHeldSymbols.size,
            holdingRows: currentHoldings.length,
            regime: regime.regime
        });

        if (availableToInvest < 50 || uniqueHeldSymbols.size >= sessionRiskConfig.maxOpenPositions) {
            logger.info('Portfolio at capacity', { userId, availableToInvest, uniqueSymbols: uniqueHeldSymbols.size });
            return { success: true, message: 'Portfolio at capacity' };
        }

        // ── QQQ Green-Day Gate ────────────────────────────────────────────────────
        // Avoid new entries on a broad-market red day. QQQ down ≥1.5% is a meaningful
        // institutional sell signal; regime must be BULL_STRONG to override it.
        //   • down ≥0.5%: raise minBuyScore +5 (high-conviction entries only)
        //   • down ≥1.5% and regime ≠ BULL_STRONG: skip new buys entirely
        try {
            const qqqQuote     = await dataProvider.getQuote('QQQ');
            const qqqChangePct = typeof qqqQuote.changePercent === 'number' ? qqqQuote.changePercent : 0;
            if (qqqChangePct <= -1.5 && regime.regimeType !== 'BULL_STRONG') {
                logger.warn('[QQQGate] QQQ down ≥1.5% and regime not BULL_STRONG — skipping new buys', {
                    userId, qqqChangePct: qqqChangePct.toFixed(2), regime: regime.regime
                });
                return { success: true, message: `QQQ red day (${qqqChangePct.toFixed(2)}%) — no new entries` };
            }
            if (qqqChangePct <= -0.5) {
                sessionRiskConfig.minBuyScore = Math.min(92, sessionRiskConfig.minBuyScore + 5);
                logger.info('[QQQGate] QQQ slightly red — raising minBuyScore +5', {
                    userId, qqqChangePct: qqqChangePct.toFixed(2), newMinBuyScore: sessionRiskConfig.minBuyScore
                });
            }
            logger.debug('[QQQGate] QQQ intraday', { qqqChangePct: qqqChangePct.toFixed(2) });
        } catch (qqqErr) {
            logger.debug('[QQQGate] QQQ quote unavailable — gate skipped', { error: qqqErr.message });
        }

        // Scan market for best opportunities (pass regime minBuyScore so scan filters correctly)
        const opportunities = await scanMarketForOpportunities(userId, 100, sessionRiskConfig.minBuyScore, cycleStartedAt);

        if (opportunities.length === 0) {
            logger.info('No qualifying opportunities found', { userId, vixLevel });
            alertService.alertNoOpportunities(userId, opportunities._scanned || 0, vixLevel).catch(() => {});
            return { success: true, message: 'No opportunities meet criteria' };
        }

        // Filter out stocks we already own
        const ownedSymbols = currentHoldings.map(h => h.symbol).concat([..._coreSymbols]); // never swing-buy a core symbol
        const newOpportunities = opportunities.filter(opp => !ownedSymbols.includes(opp.symbol));

        // Edge Gate: only enter new positions when there is at least one STRONG BUY signal.
        // Pure BUY signals (borderline score) alone are not enough conviction to risk capital.
        const highConvictionCount = newOpportunities.filter(opp => opp.recommendation === 'STRONG BUY').length;
        if (highConvictionCount === 0) {
            logger.info('[EdgeGate] No STRONG BUY signals — skipping buy cycle, managing exits only', {
                userId, totalOpportunities: newOpportunities.length
            });
            _bumpGateStat(userId, 'edgeGate');
            // Operator awareness: alert once per day so the user knows no trades were opened
            alertService.alertEdgeGateBlocked(userId, newOpportunities.length).catch(() => {});
            await manageExistingPositions(userId);
            return { success: true, message: 'No high-conviction opportunities — exits managed' };
        }

        // SPY broad-market filter: no new longs when SPY is below its 20-day SMA.
        // When the market is in a downtrend, even high-scoring setups fail at ~3× the normal rate
        // (evidenced by Jun 16 mass stop-out — 6 positions stopped on the same broad-market down day).
        try {
            const _spyBars = await _dataGuardTimeout(dataProvider.getBars('SPY', '1d', 25));
            if (_spyBars && _spyBars.length >= 20) {
                const _spyCloses = _spyBars.map(b => b.close || b.c || 0).filter(c => c > 0);
                if (_spyCloses.length >= 20) {
                    const _spySma20 = _spyCloses.slice(-20).reduce((s, c) => s + c, 0) / 20;
                    const _spyPrice = _spyCloses[_spyCloses.length - 1];
                    if (_spyPrice < _spySma20) {
                        logger.info('[SPYGate] Broad market below 20-day SMA — blocking new longs, managing exits only', {
                            userId,
                            spyPrice: _spyPrice.toFixed(2),
                            spySma20: _spySma20.toFixed(2),
                            deviation: ((_spyPrice - _spySma20) / _spySma20 * 100).toFixed(2) + '%'
                        });
                        _bumpGateStat(userId, 'spyGate');
                        await manageExistingPositions(userId);
                        return { success: true, message: 'SPY below 20-day SMA — broad market weak, exits managed only' };
                    }
                    logger.debug('[SPYGate] Broad market healthy', {
                        userId, spyPrice: _spyPrice.toFixed(2), spySma20: _spySma20.toFixed(2),
                        pctAbove: ((_spyPrice - _spySma20) / _spySma20 * 100).toFixed(2) + '%'
                    });
                }
            }
        } catch (_spyErr) {
            logger.debug('[SPYGate] SPY check unavailable — proceeding without gate', { error: _spyErr.message });
        }

        // Build sector allocations (dollar) and counts (position count) for diversification.
        // Also track industry-group counts to prevent trucking/semis/airline clusters.
        const sectorAllocations = {};
        const sectorCounts      = {};
        const industryCounts    = {};
        currentHoldings.forEach(h => {
            // Resolved + canonical, so holdings compare equal to candidates' sectors (the stored
            // value can be a Yahoo name like "Financial Services", or 'Unknown' from buy time).
            const sec = sectorMetadata.resolveSector(h.symbol, h.sector);
            sectorAllocations[sec] = (sectorAllocations[sec] || 0) + (h.marketValue || 0);
            sectorCounts[sec]      = (sectorCounts[sec]      || 0) + 1;
            const ind = sectorMetadata.getIndustry(h.symbol);
            if (ind) industryCounts[ind] = (industryCounts[ind] || 0) + 1;
        });

        // === SECTOR CONCENTRATION CHECK ===
        // If any single sector already exceeds 50% of invested capital, block new buys in that sector
        const totalInvested = currentInvestment || 1;
        const overconcentratedSectors = Object.entries(sectorAllocations)
            .filter(([, value]) => value / totalInvested > 0.50)
            .map(([sec]) => sec);

        if (overconcentratedSectors.length > 0) {
            logger.warn('Sector concentration warning', { userId, overconcentratedSectors });
        }

        // Swing trade guard: no new entries in the last 30 min of the trading day.
        // Entering at 3:30 PM ET leaves no time to confirm the setup holds overnight.
        const _etNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
        const _etMinutes = _etNow.getHours() * 60 + _etNow.getMinutes();
        // 30 min before the close: 3:30 PM ET, or 12:30 PM on early-close days (2026-11-22).
        const _isLateDay = _etMinutes >= marketCloseMinutesET() - 30;
        if (_isLateDay) {
            logger.info('[SwingGuard] Last 30 min before close — skipping new entries, managing exits only', { userId });
            await manageExistingPositions(userId);
            return { success: true, message: 'Last 30 min before close — swing-only mode, exits managed' };
        }

        // Opening volatility block: no new entries in the first 30 min of the session.
        // 9:30-10:00 AM ET is price discovery — wide spreads, stop hunts, and gap fills
        // make entries statistically worse. Exits and position management still run.
        const _isOpeningWindow = _etMinutes >= 9 * 60 + 30 && _etMinutes < 10 * 60;
        if (_isOpeningWindow) {
            logger.info('[OpenGuard] Before 10:00 AM ET — skipping new entries, managing exits only', { userId });
            await manageExistingPositions(userId);
            return { success: true, message: 'Before 10:00 AM ET — opening volatility window, exits managed' };
        }

        // Regime-aware per-cycle new-position cap.
        // Bear/Choppy/Neutral: hard cap. Bull: scale with signal breadth so wide conviction
        // (many STRONG BUY signals) unlocks more positions while thin conviction stays conservative.
        const _REGIME_POS_CAP = { BEAR: 1, NEUTRAL: 2, CHOPPY: 2 };
        const _regimeUpper = (regime.regime || '').toUpperCase();

        // Regime-gated TOTAL open-position limit (portfolio-wide cap, not just per-cycle).
        // Separate from regimeNewPosCap which governs how many NEW entries per trading cycle.
        const _isBearRegime = _regimeUpper.includes('BEAR') || _regimeUpper === 'RISK_OFF' || _regimeUpper === 'PANIC';
        const _REGIME_TOTAL_POS = {
            BEAR: 2, BEAR_QUIET: 3, BEAR_MILD: 4, RISK_OFF: 3, PANIC: 2, NEUTRAL: 6, CHOPPY: 5
        };
        const regimeMaxPositions = _REGIME_TOTAL_POS[_regimeUpper]
            ?? (_regimeUpper.includes('BULL_MILD') ? 6 : sessionRiskConfig.maxOpenPositions);
        let regimeNewPosCap;
        if (_REGIME_POS_CAP[_regimeUpper] !== undefined) {
            regimeNewPosCap = _REGIME_POS_CAP[_regimeUpper];
        } else {
            // Bull / unknown: breadth-adaptive cap — at least 2, hard-capped at 3 per cycle.
            // Previously used highConvictionCount which could unlock 10+ entries on a day with
            // many STRONG BUY signals — exactly what caused the Jun 16 mass-entry incident.
            regimeNewPosCap = Math.min(
                3,                               // hard cap: max 3 new positions per cycle even in BULL
                sessionRiskConfig.maxOpenPositions,
                Math.max(2, highConvictionCount)
            );
            logger.info('[RegimeCap] Bull regime — position cap', {
                userId, regime: regime.regime, highConvictionCount, regimeNewPosCap
            });
        }

        // Execute trades
        const trades = [];
        let remainingCapital = availableToInvest;
        // Per-account sizing method + blocked setup families (strategySettingsService, 2026-10-31).
        const _sizing = await require('./strategySettingsService').getSizingSettings(userId);
        // IMPROVEMENT: fetch bleeding symbols once per session to block chronically losing stocks
        const bleedingSymbols = await getBleedingSymbols(userId);

        // ── Portfolio Heat Budget ────────────────────────────────────────────────
        // Aggregate dollar-risk-to-stop across all open positions, capped as a % of equity.
        // Position-count caps (regimeMaxPositions) don't capture this: if VIX doubles, stop
        // distances widen and the same 5 positions can carry 2x the dollar risk with no
        // change in count. Shares the MAX_PORTFOLIO_RISK_PCT env var with the
        // /api/ai-trading/portfolio-heat dashboard endpoint so what's displayed is what's enforced.
        const _heatStopPct = Math.abs(riskConfig.stopLoss || 0.05);
        const _maxPortfolioRiskPct = parseFloat(process.env.MAX_PORTFOLIO_RISK_PCT || '2.5');
        let runningHeatUsd = currentHoldings.reduce((s, h) => {
            const qty = parseFloat(h.quantity) || 0;
            const avgPrice = parseFloat(h.average_price) || 0;
            return s + (qty * avgPrice * _heatStopPct);
        }, 0);

        // Batch-load all active stop-loss cooldowns for this user in ONE query (avoids N+1 per opportunity).
        // Map, not a Set — the reasoned re-entry check below needs each cooldown's own
        // reason/exit-price/age, not just "is this symbol blocked yes/no".
        const cooldownSymbols = new Map();
        try {
            const cooldownPrefix = `COOLDOWN_${userId}_`;
            const cooldownRes = await query(
                `SELECT symbol, reason, created_at FROM asset_blacklist
                 WHERE symbol LIKE $1 AND (expires_at IS NULL OR expires_at > NOW())`,
                [`${cooldownPrefix}%`]
            );
            for (const row of cooldownRes.rows) {
                // Strip prefix to get the raw ticker (e.g. "COOLDOWN_42_AAPL" → "AAPL")
                cooldownSymbols.set(row.symbol.slice(cooldownPrefix.length).toUpperCase(), {
                    reason: row.reason, createdAt: row.created_at
                });
            }
        } catch (_) {}

        // Late-day entry gate — no NEW positions after 2:30 PM ET.
        // The last 90 minutes before close have elevated volatility, wider spreads, and
        // momentum reversals that hit stops the same afternoon. Managing existing positions
        // continues normally; only new entries are blocked.
        const _etParts = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hour12: false
        }).formatToParts(new Date());
        const _etHour   = parseInt(_etParts.find(p => p.type === 'hour').value,   10);
        const _etMinute = parseInt(_etParts.find(p => p.type === 'minute').value, 10);
        const _etMinTotal = _etHour * 60 + _etMinute;
        const _lateDayBlock = _etMinTotal >= (14 * 60 + 30); // 2:30 PM ET = 870 minutes

        if (_lateDayBlock && newOpportunities.length > 0) {
            logger.info('[LateDay] Blocking new entries after 2:30 PM ET — managing existing positions only', {
                userId, etTime: `${_etHour}:${String(_etMinute).padStart(2, '0')}`
            });
        }

        // A `break` here (as opposed to `continue`) drops every REMAINING opportunity in
        // newOpportunities silently, not just the current one — the loop never even reaches
        // them. This was the real gap behind the MRNA/DELL "high score, no rejection logged"
        // mysteries (2026-09-05, 2026-09-12): a lower-sorted high-score candidate could be
        // sitting further down newOpportunities than whatever filled the day's cap, and would
        // vanish with zero record. _recordRejectionForRemaining logs one row per skipped
        // candidate (cheap, fire-and-forget) before the loop actually exits.
        const _oppList = _lateDayBlock ? [] : newOpportunities;
        const _recordRejectionForRemaining = (fromIdx, reason, detail) => {
            for (const remaining of _oppList.slice(fromIdx)) {
                _recordRejection(remaining, userId, reason, detail);
            }
        };
        let _liqIsLive; // live/paper flag for the liquidity gate, read once per cycle
        for (const [_oppIdx, opportunity] of _oppList.entries()) {
            if (trades.length >= sessionRiskConfig.maxDailyTrades) {
                _recordRejectionForRemaining(_oppIdx, 'daily_trade_cap', `cap=${sessionRiskConfig.maxDailyTrades}`);
                break;
            }
            if (remainingCapital < 100) {
                _recordRejectionForRemaining(_oppIdx, 'capital_exhausted', `remaining $${remainingCapital.toFixed(2)}`);
                break;
            }
            if (uniqueHeldSymbols.size + trades.length >= regimeMaxPositions) {
                _recordRejectionForRemaining(_oppIdx, 'position_cap', `${uniqueHeldSymbols.size + trades.length}/${regimeMaxPositions}`);
                break;
            }
            if (trades.length >= regimeNewPosCap) { // regime cap: BEAR=1, NEUTRAL/CHOPPY=2, BULL=breadth
                logger.info('[RegimeCap] New-position cap reached for this cycle', {
                    userId, cap: regimeNewPosCap, regime: regime.regime
                });
                _bumpGateStat(userId, 'regimeCap');
                _recordRejectionForRemaining(_oppIdx, 'regime_cap', `${regime.regime} cap=${regimeNewPosCap}`);
                break;
            }
            if (opportunity.setupFamily && _sizing.blockedSetups.includes(opportunity.setupFamily)) {
                _recordRejection(opportunity, userId, 'setup_blocked', opportunity.setupFamily);
                continue;
            }

            // Skip earnings-flagged stocks entirely (0-4 days — too close)
            if (opportunity.earningsFlag) {
                logger.info('[EarningsGuard] Skipping — earnings within 4 days, IV crush risk', {
                    userId, symbol: opportunity.symbol, daysToEarnings: opportunity.daysToEarnings
                });
                _recordRejection(opportunity, userId, 'earnings_guard', `${opportunity.daysToEarnings}d to earnings`);
                continue;
            }

            // Pre-earnings setup (5-15 days): allow BUT require score ≥ 88 and half position size
            const _isEarningsSetup = !!opportunity.earningsSetup;
            if (_isEarningsSetup && (opportunity.aiScore || 0) < 88) {
                logger.info('[EarningsSetup] Skipping — pre-earnings entry requires score ≥ 88', {
                    userId, symbol: opportunity.symbol,
                    score: opportunity.aiScore, daysToEarnings: opportunity.daysToEarnings
                });
                _recordRejection(opportunity, userId, 'earnings_setup_low_score',
                    `score ${opportunity.aiScore} < 88, ${opportunity.daysToEarnings}d to earnings`);
                continue;
            }

            // IMPROVEMENT: Skip chronically losing symbols (≥60% loss rate, ≥3 trades in 30d)
            if (bleedingSymbols.has(opportunity.symbol.toUpperCase())) {
                logger.warn('[BleedingGate] Skipping chronically losing symbol', {
                    userId, symbol: opportunity.symbol
                });
                _recordRejection(opportunity, userId, 'bleeding_symbol', '≥60% loss rate, ≥3 trades in 30d');
                continue;
            }

            // Enforce max 1 active position per symbol (including in-session buys this cycle)
            if (trades.some(t => t.symbol === opportunity.symbol)) {
                logger.info('[DupSymbol] Skipping — already bought this session', { userId, symbol: opportunity.symbol });
                _recordRejection(opportunity, userId, 'dup_symbol_session', 'already bought earlier this cycle');
                continue;
            }

            if (_wasBrokerRejectedToday(userId, opportunity.symbol)) {
                _recordRejection(opportunity, userId, 'broker_rejected_today', 'broker refused an earlier buy today');
                continue;
            }

            // Open-order guard: block if Alpaca already has a pending order for this symbol.
            // Prevents the order-storm bug where partial fills + cycle-changing aiScore keys
            // bypassed idempotency and submitted hundreds of redundant orders per symbol.
            {
                // Fail CLOSED (2026-12-28, owner approved): a failed lookup used to read as "no open
                // orders" and the buy went ahead unconfirmed. Now the stock waits for the next cycle.
                const openOrders = await brokerService.getOpenOrders(userId, opportunity.symbol).catch(() => null);
                if (openOrders === null) {
                    logger.warn('[OpenOrderGuard] Could not confirm open orders — skipping this cycle', {
                        userId, symbol: opportunity.symbol
                    });
                    _recordRejection(opportunity, userId, 'open_order_check_failed', 'broker did not answer');
                    continue;
                }
                if (openOrders.length > 0) {
                    logger.info('[OpenOrderGuard] Skipping — open order already pending on broker', {
                        userId, symbol: opportunity.symbol, orderId: openOrders[0].id
                    });
                    _recordRejection(opportunity, userId, 'open_order_pending', `orderId ${openOrders[0].id}`);
                    continue;
                }
            }

            // Order rate limiter: hard cap on orders per symbol and per account per day.
            // Second line of defence after the open-order guard — catches edge cases where
            // the broker check is unavailable (e.g. simulated broker) or orders were placed
            // by a different process instance.
            {
                const rateCheck = _checkOrderRateLimit(userId, opportunity.symbol);
                if (!rateCheck.allowed) {
                    logger.warn('[RateLimit] Skipping buy — daily order limit reached', {
                        userId, symbol: opportunity.symbol, reason: rateCheck.reason, count: rateCheck.count
                    });
                    _recordRejection(opportunity, userId, 'rate_limit', `${rateCheck.reason} (count ${rateCheck.count})`);
                    continue;
                }
            }

            // Broker position guard — ask Alpaca directly whether we already hold this symbol.
            // The open-order guard catches working orders; this catches positions that filled
            // between cycles or were opened outside this process (manual trade, another bot).
            // Alpaca is the source of truth; the DB is only a mirror.
            {
                const existingPos = await brokerService.getPosition(userId, opportunity.symbol).catch(() => null);
                if (existingPos) {
                    logger.info('[PositionGuard] Skipping — Alpaca already shows open position', {
                        userId, symbol: opportunity.symbol, qty: existingPos.qty
                    });
                    _recordRejection(opportunity, userId, 'existing_broker_position', `qty ${existingPos.qty}`);
                    continue;
                }
            }

            // Stop-loss cooldown: reasoned re-entry check, not a blanket 5-day block
            // (batch-loaded above — O(1) lookup). Adopted from swing-trading-agent's
            // re_entry.md: "recent exits in unchanged conditions are unlikely to
            // succeed differently" — but a flat time-based block can't tell a real
            // thesis failure apart from a shakeout in a trend that then ran without
            // us (the DELL case, 2026-09-05: stopped 2026-08-18, would have been
            // eligible to reconsider well before its +20% breakout under this rule).
            // Deterministic, not an LLM call — every input here already exists in
            // this scan cycle, so it can't add latency or a new external dependency.
            const cooldownInfo = cooldownSymbols.get(opportunity.symbol.toUpperCase());
            if (cooldownInfo) {
                const daysSinceStop = (Date.now() - new Date(cooldownInfo.createdAt).getTime()) / 86400000;
                const exitPriceMatch = (cooldownInfo.reason || '').match(/@ \$([\d.]+)/);
                const exitPrice     = exitPriceMatch ? parseFloat(exitPriceMatch[1]) : null;
                const currentPrice  = opportunity.entry || opportunity.price || null;

                // "Materially changed" = at least 2 days have passed (never re-enter the
                // same day or next day — that's re-litigating the same setup, not new
                // evidence) AND the stock has since traded meaningfully (5%+) above where
                // we got stopped out, i.e. real proof the move continued without us.
                // Missing exit-price data (older cooldown rows written before this field
                // existed) falls back to the original blanket block — safe default.
                const materiallyImproved = daysSinceStop >= 2 &&
                    exitPrice !== null && currentPrice !== null &&
                    currentPrice >= exitPrice * 1.05;

                if (!materiallyImproved) {
                    logger.info('[StopCooldown] Re-entry blocked — no material change since stop', {
                        userId, symbol: opportunity.symbol, daysSinceStop: daysSinceStop.toFixed(1), exitPrice, currentPrice
                    });
                    _recordRejection(opportunity, userId, 'stop_cooldown',
                        `${daysSinceStop.toFixed(1)}d since stop, exit $${exitPrice}, now $${currentPrice}`);
                    continue;
                }

                logger.info('[StopCooldown] Re-entry allowed — price recovered materially since stop', {
                    userId, symbol: opportunity.symbol, daysSinceStop: daysSinceStop.toFixed(1), exitPrice, currentPrice
                });
            }

            // Abnormal gap filter: stocks that gapped >20% today are news-driven spikes
            // that often reverse violently — too dangerous to chase at the extended price.
            // Stocks in the 12-20% gap zone are allowed but require score ≥ 86 (above minimum).
            {
                const todayChangePct = opportunity.change || 0; // already in percentage (e.g. 15.5 = 15.5%)
                if (todayChangePct > 20) {
                    logger.info('[GapFilter] Skipping — abnormal gap-up >20% today', {
                        userId, symbol: opportunity.symbol, changePct: todayChangePct.toFixed(1)
                    });
                    _recordRejection(opportunity, userId, 'gap_abnormal', `+${todayChangePct.toFixed(1)}% today`);
                    continue;
                }
                if (todayChangePct > 12 && (opportunity.aiScore || 0) < 86) {
                    logger.info('[GapFilter] Skipping — elevated gap 12-20% requires score ≥ 86', {
                        userId, symbol: opportunity.symbol,
                        changePct: todayChangePct.toFixed(1), score: opportunity.aiScore
                    });
                    _recordRejection(opportunity, userId, 'gap_elevated_low_score',
                        `+${todayChangePct.toFixed(1)}% gap, score ${opportunity.aiScore} < 86`);
                    continue;
                }

                // Moderate gap penalty (3-12%): stock moved since nightly scan flagged it.
                // Entry is now stale — apply a score haircut proportional to the gap.
                // 3% gap → -3 pts, 8% gap → -8 pts, 12% gap → -12 pts (capped).
                if (todayChangePct > 3 && todayChangePct <= 12) {
                    const gapPenalty = Math.round(Math.min(12, todayChangePct));
                    const effectiveScore = (opportunity.aiScore || 0) - gapPenalty;
                    const _gapMinScore = sessionRiskConfig.minBuyScore;
                    if (effectiveScore < _gapMinScore) {
                        logger.info('[GapFilter] Skipping — moderate gap reduces effective score below threshold', {
                            userId, symbol: opportunity.symbol,
                            changePct: todayChangePct.toFixed(1),
                            originalScore: opportunity.aiScore,
                            gapPenalty, effectiveScore, minBuyScore: _gapMinScore
                        });
                        _recordRejection(opportunity, userId, 'gap_moderate_low_score',
                            `+${todayChangePct.toFixed(1)}% gap, effective score ${effectiveScore} < ${_gapMinScore}`);
                        continue;
                    }
                    logger.info('[GapFilter] Moderate gap — applying score haircut but proceeding', {
                        userId, symbol: opportunity.symbol,
                        changePct: todayChangePct.toFixed(1),
                        originalScore: opportunity.aiScore,
                        gapPenalty, effectiveScore
                    });
                }
            }

            // Regime gate: breakout_leader setups require a trending bullish regime.
            // In NEUTRAL/BEAR regimes this setup family has a 20% win rate — block unless score ≥ 88.
            if (opportunity.setupFamily === 'breakout_leader') {
                const oppRegime = ((opportunity.regime || (typeof regime === 'object' && regime?.regime) || '')).toString().toUpperCase();
                const bullishRegimes = ['BULL', 'RISK_ON', 'STRONG_BULL', 'TRENDING_UP'];
                if (!bullishRegimes.some(r => oppRegime.includes(r))) {
                    if ((opportunity.aiScore || 0) < 88) {
                        logger.info('[RegimeGate] Skipping breakout_leader — regime not bullish', {
                            userId, symbol: opportunity.symbol, regime: oppRegime, score: opportunity.aiScore
                        });
                        _recordRejection(opportunity, userId, 'regime_setup_mismatch',
                            `breakout_leader in ${oppRegime}, score ${opportunity.aiScore} < 88`);
                        continue;
                    }
                }
            }

            // Volume confirmation gate: CHOPPY/NEUTRAL/BEAR regimes require a volume surge
            // (≥1.5× avg) to confirm real buying interest before entry.
            {
                const _vgRegime = ((opportunity.regime || (typeof regime === 'object' && regime?.regime) || '')).toString().toUpperCase();
                if (_vgRegime.includes('CHOPPY') || _vgRegime.includes('NEUTRAL') || _vgRegime.includes('BEAR')) {
                    // volumeRatio is already paced in analyzeStockWithAI (vs a normal day at this hour).
                    const volRatio = parseFloat(opportunity.volumeRatio) || 0;
                    const rawRatio = parseFloat(opportunity.rawVolumeRatio ?? opportunity.volumeRatio) || 0;
                    if (volRatio < 1.5) {
                        logger.info('[VolumeGate] Skipping — no volume surge in low-conviction regime', {
                            userId, symbol: opportunity.symbol, volumeRatio: volRatio, rawRatio, regime: _vgRegime
                        });
                        _bumpGateStat(userId, 'volumeGate');
                        _recordRejection(opportunity, userId, 'volume_gate', `pace ${volRatio} (raw ${rawRatio}) < 1.5 in ${_vgRegime}`);
                        continue;
                    }
                }
            }

            // Earnings protection: hard block within 7 days of earnings.
            // Even a high-scoring setup can be destroyed by an earnings gap.
            // The scoring already applies a -15 penalty inside analyzeStockWithAI, but an
            // explicit block here ensures no stock slips through at the minimum score gate.
            {
                const _dte = opportunity.daysToEarnings;
                if (_dte !== null && _dte !== undefined && _dte <= 7) {
                    logger.info('[EarningsGuard] Skipping — earnings within 7 days', {
                        userId, symbol: opportunity.symbol,
                        daysToEarnings: _dte, score: opportunity.aiScore
                    });
                    _recordRejection(opportunity, userId, 'earnings_guard_7d', `${_dte}d to earnings`);
                    continue;
                }
            }

            // Relative strength gate: require price above 50-day MA for standard entries.
            // Stocks below both MAs are in a downtrend — the setup may look good on a
            // short-term bounce but lacks structural tailwinds.
            // Exception: ultra-high conviction (score ≥ 92) may override — could be a
            // Stage 1→2 breakout that hasn't reclaimed the MA yet.
            {
                const _above50  = opportunity.aboveMa50;
                const _above200 = opportunity.aboveMa200;
                const _score    = opportunity.aiScore || 0;
                if (_above50 === false && _above200 === false && _score < 92) {
                    logger.info('[RSFilter] Skipping — price below both 50MA and 200MA', {
                        userId, symbol: opportunity.symbol,
                        price: opportunity.price,
                        ma50: opportunity.ma50, ma200: opportunity.ma200, score: _score
                    });
                    _recordRejection(opportunity, userId, 'rs_filter_below_mas', `score ${_score} < 92, below both MAs`);
                    continue;
                }
                if (_above50 === false && _score < 88) {
                    logger.info('[RSFilter] Skipping — price below 50MA, requires score ≥88', {
                        userId, symbol: opportunity.symbol,
                        price: opportunity.price, ma50: opportunity.ma50, score: _score
                    });
                    _recordRejection(opportunity, userId, 'rs_filter_below_50ma', `score ${_score} < 88, below 50MA`);
                    continue;
                }
            }

            // Jones R/R gate — PANTHEON STEP 6: minimum 2.5:1 reward-to-risk required.
            // Raised from 2.0 → 2.5: tighter selectivity means only setups with genuine
            // upside-to-downside room pass. Borderline 2.1:1 setups now filtered out.
            if (!opportunity.riskReward || opportunity.riskReward < (riskConfig.minRiskRewardRatio || 2.5)) {
                logger.info('Skipping stock — R/R below minimum', {
                    userId, symbol: opportunity.symbol,
                    riskReward: opportunity.riskReward,
                    required:   riskConfig.minRiskRewardRatio || 2.5
                });
                _recordRejection(opportunity, userId, 'risk_reward', `R/R ${opportunity.riskReward} < ${riskConfig.minRiskRewardRatio || 2.5}`);
                continue;
            }

            // ── Gap gate — don't chase setups that already ran overnight / pre-market ──
            // Compare the live price against the scan entry price. If current price
            // is >2% above the entry level from the scan, skip — buying here means
            // entering near the day's high with no cushion left before the target.
            try {
                const _liveQuote = await dataProvider.getQuote(opportunity.symbol);
                const _livePrice = _liveQuote?.price ?? _liveQuote?.close ?? 0;
                const _scanEntry = opportunity.entry || opportunity.price || 0;
                if (_livePrice > 0 && _scanEntry > 0 && _livePrice > _scanEntry * 1.02) {
                    const _gapPct = ((_livePrice / _scanEntry - 1) * 100).toFixed(1);
                    logger.info('[GapGate] Skipping — price already +' + _gapPct + '% above scan entry', {
                        userId, symbol: opportunity.symbol,
                        scanEntry: _scanEntry.toFixed(2), livePrice: _livePrice.toFixed(2)
                    });
                    _recordRejection(opportunity, userId, 'gap_gate', `+${_gapPct}% above scan entry`);
                    continue;
                }
            } catch (_gapErr) { /* quote unavailable — proceed without gate */ }

            // ── Extension guard — don't enter stocks >10% above their 20-day SMA ──
            // Stocks this extended have high mean-reversion risk: any weakness pulls them
            // back hard. The score already penalises extension but doesn't hard-block it.
            const _distSma20 = opportunity.distFromSma20Pct;
            if (_distSma20 != null && _distSma20 > 10) {
                logger.info('[ExtensionGuard] Skipping — stock overextended above SMA20', {
                    userId, symbol: opportunity.symbol,
                    distFromSma20Pct: _distSma20.toFixed(1) + '% (limit: 10%)'
                });
                _recordRejection(opportunity, userId, 'extension_guard', `+${_distSma20.toFixed(1)}% above SMA20`);
                continue;
            }

            // ── Liquidity gate (2026-12-25) — median daily dollar volume ≥ $1M from daily_bars.
            // Covers fractional AND whole-share buys (the 0.5%-of-volume clip below skips itself
            // when avgVolume is missing — how MDEV got through). Paper enforced; live shadow
            // until the owner approves (utils/liquidityGate.js).
            {
                if (_liqIsLive === undefined) {
                    const _lc = await userDb.getUserAlpacaCredentials(userId).catch(() => ({ isPaper: false }));
                    _liqIsLive = _lc?.isPaper === false;
                }
                const _liq = await liquidityGate.checkBuy({ userId, symbol: opportunity.symbol, isLive: _liqIsLive, source: 'swing' });
                if (!_liq.allow) {
                    _recordRejection(opportunity, userId, 'liquidity_gate',
                        _liq.medianDollarVol != null ? `median $/day ${Math.round(_liq.medianDollarVol)} < 1M` : _liq.reason);
                    continue;
                }
            }

            // Unknown sector guard — when sector is unresolved, PANTHEON's sector momentum,
            // regime fit, and trade profile logic are all impaired. Utility/energy stocks
            // like SRE were incorrectly bought as if they were growth stocks because Alpaca
            // paper trading doesn't provide sector metadata and the symbol resolver missed them.
            // Skip execution if sector is unknown AND score is below the high-conviction floor.
            const sector = opportunity.sector || 'Unknown';
            if (sector === 'Unknown' && opportunity.aiScore < 88) {
                logger.info('Skipping stock — sector unknown, requiring score ≥88 for unknown-sector entries', {
                    userId, symbol: opportunity.symbol, score: opportunity.aiScore
                });
                _recordRejection(opportunity, userId, 'unknown_sector', `score ${opportunity.aiScore} < 88`);
                continue;
            }
            const sectorCurrent      = sectorAllocations[sector] || 0;
            const sectorPositionCount = (sectorCounts[sector] || 0) + trades.filter(t => (t.sector || 'Unknown') === sector).length;
            const sectorAllocPct     = SECTOR_MAX_ALLOCATION[sector] ?? sessionRiskConfig.maxSectorAllocation;
            const sectorLimit        = totalPortfolioValue * sectorAllocPct;
            const maxPositionsPerSector = sessionRiskConfig.maxPositionsPerSector ?? 1;

            // 'Unknown' deliberately stays ONE shared bucket for the per-sector caps. Real stocks
            // now resolve via Finnhub (sectorMetadataService), so what's left as Unknown is almost
            // entirely ETFs/funds — on 2026-10-08 the Unknown candidates were country/sector funds
            // and GLL (2x leveraged inverse gold). Exempting Unknown from the caps (briefly done the
            // same night) would have let kmadined hold several of those at once; the shared bucket
            // limits it to one, plus the score ≥ 88 rule above.
            if (sectorPositionCount >= maxPositionsPerSector) {
                logger.info('Skipping stock — sector position count at limit', {
                    userId, symbol: opportunity.symbol, sector,
                    count: sectorPositionCount, max: maxPositionsPerSector
                });
                _recordRejection(opportunity, userId, 'sector_count_cap', `${sector}: ${sectorPositionCount}/${maxPositionsPerSector}`);
                continue;
            }

            // Industry-level correlation cap — blocks trucking/semi/airline clusters
            // regardless of the broader sector limit being open.
            const industry = sectorMetadata.getIndustry(opportunity.symbol);
            if (industry) {
                const industryCount = (industryCounts[industry] || 0) +
                    trades.filter(t => sectorMetadata.getIndustry(t.symbol) === industry).length;
                if (industryCount >= sectorMetadata.MAX_POSITIONS_PER_INDUSTRY) {
                    logger.info('Skipping stock — industry group at limit', {
                        userId, symbol: opportunity.symbol, industry,
                        count: industryCount, max: sectorMetadata.MAX_POSITIONS_PER_INDUSTRY
                    });
                    _recordRejection(opportunity, userId, 'industry_cap', `${industry}: ${industryCount}/${sectorMetadata.MAX_POSITIONS_PER_INDUSTRY}`);
                    continue;
                }
            }

            // Also block overconcentrated sectors (dollar cap)
            if (sectorCurrent >= sectorLimit || overconcentratedSectors.includes(sector)) {
                logger.info('Skipping stock - sector dollar limit reached', {
                    userId,
                    symbol: opportunity.symbol,
                    sector,
                    sectorCurrent: sectorCurrent.toFixed(2),
                    sectorLimit: sectorLimit.toFixed(2),
                    sectorCapPct: `${(sectorAllocPct * 100).toFixed(0)}%`
                });
                _recordRejection(opportunity, userId, 'sector_dollar_cap', `${sector}: $${sectorCurrent.toFixed(0)}/$${sectorLimit.toFixed(0)}`);
                continue;
            }

            // ── Correlation risk check ──────────────────────────────────────
            const ownedNow = currentHoldings.map(h => h.symbol).concat(trades.map(t => t.symbol));
            const tooCorrelated = await isTooCorrelated(ownedNow, opportunity.symbol);
            if (tooCorrelated) {
                logger.info('Skipping stock — too correlated with existing holdings', {
                    userId, symbol: opportunity.symbol
                });
                _recordRejection(opportunity, userId, 'correlation');
                continue;
            }

            // ── Position sizing ─────────────────────────────────────────────
            const accountTotalValue = availableBalance + currentInvestment;

            // Use the new PositionSizingService to get the Kelly Fraction.
            // The confidence score from the opportunity (0-100) is normalized to 0-1.
            const confidence = (opportunity.confidence || 50) / 100;
            const kellyFraction = await positionSizingService.getKellyFraction(confidence, userId);

            // Apply regime and streak multipliers to the fraction.
            const expectancySizeMultiplier = opportunity.expectancyStats?.sizeMultiplier || 1;

            // Score-tier multiplier — scales position size with conviction level, relative
            // to THIS account's own effective min_buy_score gate rather than a hardcoded 85.
            // Originally hardcoded (85/90/95, with <85 dismissed in a comment as "blocked
            // upstream, kept for edge cases") on the assumption every account gates at 85.
            // Found 2026-09-02 on kmadined (min_buy_score lowered 88→75 on 2026-08-27,
            // specifically to raise chronically low capital utilization): every trade that
            // ONLY qualifies because of that lower gate (score 75-84) was landing in the
            // "edge case" 0.5-0.7x tier by construction, not because the trade was weak
            // *for this account* — confirmed live, real trades: AGI score=92 -> $252.77,
            // AG score=90 -> $264.75, vs CMCSA score=76 -> $106.78, MDT score=84 -> $90.89,
            // roughly half-to-a-third the size for trades that are perfectly normal, at-gate
            // quality for THIS account. The min_buy_score fix let more trades through but
            // this then quietly undersized every one of them, capping utilization right
            // back down — measured utilization barely moved (14-17%) after that fix.
            // Tier boundaries now expressed as an offset above the account's own gate
            // (sessionRiskConfig.minBuyScore, the live regime-adjusted effective value —
            // the actual bar a trade had to clear to exist at all), reproducing the exact
            // original multipliers for any account still gated at 85 (offset 0 = right at
            // gate = 0.9, +5 = 1.3, +10 = 1.8) while scaling correctly for a lower gate.
            const _oppScore = opportunity.aiScore || opportunity.confidence || 50;
            const _scoreOffset = _oppScore - (sessionRiskConfig.minBuyScore ?? 85);
            const scoreTierMultiplier = _scoreOffset >= 10 ? 1.8 :
                                        _scoreOffset >= 5  ? 1.3 :
                                        _scoreOffset >= 0  ? 0.9 :
                                        _scoreOffset >= -5 ? 0.7 : 0.5;

            // Signal-clarity multiplier: adjusts size based on bull/bear attribution ratio.
            // A score of 90 with a 4:1 bull/bear ratio is a much cleaner setup than a 90 with
            // a 1.1:1 ratio (barely net-positive). Same raw score, different bet quality.
            //   ratio ≥ 2.0 → clear signal, full multiplier
            //   ratio 1.5–2.0 → minor friction, unchanged (0% adj)
            //   ratio 1.2–1.5 → mixed, reduce 10%
            //   ratio < 1.2 → nearly balanced, reduce 20%
            let signalClarityMultiplier = 1.0;
            let _bullBearRatio = null;
            if (Array.isArray(opportunity.scoringLog) && opportunity.scoringLog.length > 0) {
                let grossBull = 0, grossBear = 0;
                for (const line of opportunity.scoringLog) {
                    if (line.includes(UNSCORED_MARKER)) continue; // logged for monitoring, not part of the score
                    const m = line.match(/([+-]\d+)/);
                    if (!m) continue;
                    const pts = parseInt(m[1]);
                    if (pts > 0) grossBull += pts;
                    else if (pts < 0) grossBear += Math.abs(pts);
                }
                if (grossBear > 0) {
                    _bullBearRatio = grossBull / grossBear;
                    signalClarityMultiplier = _bullBearRatio >= 2.0 ? 1.0 :
                                             _bullBearRatio >= 1.5 ? 1.0 :
                                             _bullBearRatio >= 1.2 ? 0.9 : 0.8;
                }
            }

            // Slippage feedback loop — sizes down (never blocks) symbols with a real track
            // record of chronic execution cost eating into edge. See getSlippageSizeMultiplier
            // for why this exists now specifically (2026-08-27).
            const slippageInfo = await getSlippageSizeMultiplier(opportunity.symbol);
            const slippageMultiplier = slippageInfo.multiplier;

            const combinedMultiplier = effectiveSizeMultiplier * streakBreaker.multiplier * expectancySizeMultiplier * scoreTierMultiplier * signalClarityMultiplier * slippageMultiplier;
            // Concentration scale — same factor the confidence cap further below already
            // applies (added 2026-08-06), moved up to where the size is actually computed.
            // That earlier fix raised the CEILING for concentrated accounts (maxOpenPositions=1)
            // but never touched this base calculation, so the ceiling got generously raised
            // while nothing ever grew large enough to reach it. Confirmed live 2026-09-03,
            // right after the R/R gate fix let real candidates through for the first time:
            // anilboddu1 (maxOpenPositions=1, ~$974 account) computed positionSize $69.81-
            // $78.52 for score-100 candidates — all landing under the $100 MinNotional floor
            // a few lines below, on an account whose own maxOrderNotional (300) and the
            // confidence cap (already scaled to allow up to ~$584) had plenty of headroom
            // above that floor the whole time. A single-slot account is SUPPOSED to size up
            // to fill its one slot, not size down as if it were splitting risk across four.
            const _baseConcentrationScale = Math.max(1, 4 / Math.max(1, sessionRiskConfig.maxOpenPositions || 4));
            let positionFraction = kellyFraction * combinedMultiplier * _baseConcentrationScale;
            // Equal sizing keeps only market-wide/risk factors (regime, losing streak, execution
            // cost; VIX and macro are applied below) — no Kelly, score tier, signal clarity or
            // expectancy, which the 2026-10-31 review found sized up the WORSE trades.
            const _equalSizing = _sizing.method === 'equal';
            let _equalRiskMult = effectiveSizeMultiplier * streakBreaker.multiplier * slippageMultiplier;

            // VIX-level size reduction — EXTREME/PANIC already blocks entries upstream.
            // ELEVATED (VIX ~20–25): trade at 75% size — fear is rising, reduce exposure.
            // HIGH     (VIX ~25–30): trade at 50% size — meaningful fear, half position only.
            const _spikeState = vixMonitor.getSpikeState();
            const _vixSizeMult = (_spikeState.spikeActive && _spikeState.level === 'HIGH')     ? 0.50
                               : (_spikeState.spikeActive && _spikeState.level === 'ELEVATED') ? 0.75
                               : 1.0;
            if (_vixSizeMult < 1.0) {
                logger.info('[VIXSize] Reducing position size — VIX level ' + _spikeState.level, {
                    userId, symbol: opportunity.symbol,
                    vixAtSpike: _spikeState.vixAtSpike, multiplier: _vixSizeMult
                });
                positionFraction *= _vixSizeMult;
                _equalRiskMult *= _vixSizeMult;
            }

            // Macro/news risk dampener — added 2026-09-14. Derived from a daily
            // LLM news digest (Fed calendar + geopolitical developments), NOT
            // market-priced volatility like VIX above — deliberately optional
            // and soft-fail: a missing/stale row or any read error always
            // resolves to 1.0 (no adjustment), never blocks a trade. See
            // macroRiskService.getRiskSizeMultiplier for the full reasoning.
            const _macroSizeMult = await macroRiskService.getRiskSizeMultiplier().catch(() => 1.0);
            if (_macroSizeMult < 1.0) {
                logger.info('[MacroRisk] Reducing position size — elevated news-driven risk today', {
                    userId, symbol: opportunity.symbol, multiplier: _macroSizeMult
                });
                positionFraction *= _macroSizeMult;
                _equalRiskMult *= _macroSizeMult;
            }

            // Calculate the dollar amount for the position.
            // Equal: the swing sleeve (accountTotalValue here = swing cash + open swing positions,
            // core excluded) split into equal slots, so the whole sleeve can be put to work.
            const _equalSlots = _sizing.slots || sessionRiskConfig.maxOpenPositions || 6;
            let positionSize = _equalSizing
                ? equalPositionSize({ sleeve: accountTotalValue, slots: _equalSlots, riskMult: _equalRiskMult, remainingCapital })
                : accountTotalValue * positionFraction;
            // Risk limits (per-trade risk, portfolio heat) are a share of the WHOLE account. In
            // conviction mode they still use accountTotalValue, which excludes core — since core
            // went live (Oct 2026) that shrank kmadined's swing buys ~3× ($300-500 → $56-135).
            // Left as is for conviction accounts so a live account changes only by approval;
            // switching to equal sizing fixes it.
            const _riskBase = _equalSizing && totalPortfolioValue > 0 ? totalPortfolioValue : accountTotalValue;

            // Cap at remaining sector room and max order notional.
            positionSize = Math.min(positionSize, sectorLimit - sectorCurrent);
            if (riskConfig.maxOrderNotional > 0) {
                positionSize = Math.min(positionSize, riskConfig.maxOrderNotional);
            }

            // ATR-based position sizing — unified formula.
            // riskDollars = account × baseRisk% × confidenceFactor × regimeFactor
            // shares      = riskDollars / stopDistance
            // stopDistance = ATR × sectorStopMult (AGGRESSIVE=2.0, STANDARD=1.5, DEFENSIVE=1.2)
            //
            // Result: high-ATR stocks get smaller positions; low-confidence or bad-regime
            // trades shrink through the same formula rather than as a separate multiplier.
            if (!_equalSizing && opportunity.atr && opportunity.atr > 0) {
                const baseRisk         = riskConfig.minPositionSize || 0.02;
                const confidenceFactor = Math.max(0.3, (opportunity.confidence || 50) / 100);
                const regimeFactor     = effectiveSizeMultiplier; // regime.positionSizeMultiplier (0.25–1.0)
                // Tighten stop by 20% in bear/risk-off regimes — exit faster before deeper drawdown
                const _bearStopFactor  = _isBearRegime ? 0.8 : 1.0;
                const sectorStopMult   = (SECTOR_TRADE_PROFILES[opportunity.tradeProfile]?.stopMult
                                      ?? riskConfig.atrStopMultiplier ?? 1.5) * _bearStopFactor;

                const riskDollars  = accountTotalValue * baseRisk * confidenceFactor * regimeFactor;
                const stopDistance = parseFloat(opportunity.atr) * sectorStopMult;
                const atrShares    = Math.floor(riskDollars / stopDistance);
                const atrSize      = atrShares * opportunity.price;

                if (atrSize > 0) {
                    positionSize = Math.min(positionSize, atrSize);
                }
            }

            // DRAWDOWN Level 1: halve position size while in reduce-sizing mode
            if (sessionRiskConfig._drawdownReduceSizing) {
                positionSize *= 0.5;
                logger.warn('[DrawdownBreaker] Position size halved (Level 1 reduce mode)', {
                    symbol: opportunity.symbol, reducedSize: positionSize.toFixed(2)
                });
            }

            // Pre-earnings setup: half position size — capturing the run-up, not the event
            if (_isEarningsSetup) {
                positionSize *= 0.5;
                logger.info('[EarningsSetup] Half position size — pre-earnings entry', {
                    userId, symbol: opportunity.symbol,
                    daysToEarnings: opportunity.daysToEarnings,
                    positionSize: positionSize.toFixed(2)
                });
            }

            logger.info('Position sizing', {
                userId, symbol: opportunity.symbol,
                method: _equalSizing ? `equal (${_equalSlots} slots)` : 'Kelly+ATR unified',
                equalRiskMult: _equalSizing ? _equalRiskMult.toFixed(3) : undefined,
                kellyFraction: kellyFraction.toFixed(4),
                confidence: ((opportunity.confidence || 50) / 100).toFixed(2),
                streakMultiplier: streakBreaker.multiplier,
                regimeMultiplier: effectiveSizeMultiplier,
                scoreTierMultiplier,
                expectancyMultiplier: expectancySizeMultiplier,
                signalClarityMultiplier,
                slippageMultiplier,
                slippageSampleSize: slippageInfo.sampleSize,
                bullBearRatio: _bullBearRatio !== null ? parseFloat(_bullBearRatio.toFixed(2)) : 'n/a',
                tradeProfile: opportunity.tradeProfile || 'STANDARD',
                atr: opportunity.atr,
                finalFraction: (positionSize / accountTotalValue).toFixed(4),
                positionSize: positionSize.toFixed(2),
                drawdownReducing: !!sessionRiskConfig._drawdownReduceSizing,
            });

            // Confidence-based Kelly hard caps: prevent over-sizing low-confidence calls.
            // Calibrated for real-world confidence output of 43-55% (model is well-calibrated
            // but conservatively scored — even 45% confidence is meaningful for swing trades).
            const confPct = opportunity.confidence || 50;
            const _baseMaxByConf = confPct >= 85 ? 0.15  // high conviction  → up to 15%
                : confPct >= 70 ? 0.12              // good conviction  → up to 12%
                : confPct >= 55 ? 0.09              // moderate         → up to  9%
                : confPct >= 45 ? 0.07              // typical output   → up to  7%
                : confPct >= 35 ? 0.05              // below average    → up to  5%
                : 0.03;                             // low              → up to  3%
            // These percentages assume a normally-diversified account (baseline: 4 concurrent
            // positions) spreading risk across several ideas at once. An account deliberately
            // concentrated into fewer slots (e.g. maxOpenPositions=1, set for small accounts
            // that can't afford to split capital — see the 2026-08-06 fix) has no diversification
            // to protect, so the same percentage is needlessly restrictive: on a ~$974 account
            // even max confidence (15%) caps out at $146, and anything below 55% confidence
            // caps under the $100 minimum-notional floor, making the account untradeable
            // regardless of how many good candidates the scan finds (confirmed 2026-08-10:
            // anilboddu1 found 40 opportunities, zero cleared MinNotional). Scale the cap up
            // proportionally when concentrated below baseline; never scale it down for accounts
            // with normal-or-more diversification (Math.max(1, ...) floors the multiplier at 1).
            const _concentrationScale = Math.max(1, 4 / Math.max(1, sessionRiskConfig.maxOpenPositions || 4));
            const maxByConf = Math.min(1, _baseMaxByConf * _concentrationScale);
            const confCap = accountTotalValue * maxByConf;
            if (!_equalSizing && positionSize > confCap) {
                logger.info('Position size clipped by confidence cap', {
                    userId, symbol: opportunity.symbol,
                    confPct, maxByConf: (maxByConf * 100).toFixed(0) + '%',
                    concentrationScale: _concentrationScale.toFixed(2),
                    before: positionSize.toFixed(2), after: confCap.toFixed(2)
                });
                positionSize = confCap;
            }

            // Risk-based position cap: ensure no single trade risks more than maxRiskPerTrade dollars.
            // Auto-scale with account: configured value OR 0.3% of equity, whichever is LARGER
            // (previous Math.min meant the $15 default always won even on $20K+ accounts).
            // Hard ceiling: 1% of equity so a single bad trade can't wipe more than 1%.
            const _riskPerTrade = Math.min(
                Math.max(
                    riskConfig.maxRiskPerTrade || 15,
                    _riskBase * 0.003    // 0.3% of equity — scales with account growth
                ),
                _riskBase * 0.01         // hard ceiling: never risk more than 1% per trade
            );
            // Use the actual stop distance for this specific opportunity rather than the global config.
            // Opportunity.stop comes from ATR-based calc; using config default (5%) would undersize
            // positions for AGGRESSIVE stocks where actual stop might be 6-7%.
            const _actualStopDist = (opportunity.stop && opportunity.price && opportunity.price > opportunity.stop)
                ? (opportunity.price - opportunity.stop) / opportunity.price
                : Math.abs(riskConfig.stopLoss || 0.05);
            const _stopDist = Math.max(0.02, _actualStopDist); // guard: never divide by <2%
            const _riskBasedCap = _riskPerTrade / _stopDist;
            if (positionSize > _riskBasedCap) {
                logger.info('[RiskCap] Position size capped by max-risk-per-trade', {
                    userId, symbol: opportunity.symbol,
                    before: positionSize.toFixed(2), after: _riskBasedCap.toFixed(2),
                    riskPerTrade: _riskPerTrade.toFixed(2), stopDist: (_stopDist * 100).toFixed(1) + '%',
                    accountEquity: accountTotalValue.toFixed(0)
                });
                positionSize = _riskBasedCap;
            }

            // Portfolio heat gate: cap aggregate $ risk-to-stop across all open + newly-sized
            // positions this cycle. Shrinks this trade to fit remaining budget rather than
            // skipping outright; if budget is already exhausted, stop opening new positions entirely.
            {
                const _maxHeatUsd = _riskBase * (_maxPortfolioRiskPct / 100);
                const _heatRemaining = _maxHeatUsd - runningHeatUsd;
                if (_heatRemaining <= 0) {
                    logger.info('[HeatGate] Portfolio risk budget exhausted — no more new entries this cycle', {
                        userId, maxHeatUsd: _maxHeatUsd.toFixed(2), runningHeatUsd: runningHeatUsd.toFixed(2)
                    });
                    _bumpGateStat(userId, 'heatGate');
                    _recordRejectionForRemaining(_oppIdx, 'heat_gate', `budget exhausted at $${_maxHeatUsd.toFixed(0)}`);
                    break;
                }
                // Dollar risk = position notional × stop distance fraction — shares × price cancels out.
                let _tradeRiskUsd = positionSize * _stopDist;
                if (_tradeRiskUsd > _heatRemaining) {
                    const _shrinkRatio = Math.max(0, _heatRemaining / _tradeRiskUsd);
                    logger.info('[HeatGate] Position size shrunk to fit portfolio risk budget', {
                        userId, symbol: opportunity.symbol,
                        shrinkRatio: _shrinkRatio.toFixed(2), heatRemaining: _heatRemaining.toFixed(2)
                    });
                    positionSize *= _shrinkRatio;
                    _tradeRiskUsd = positionSize * _stopDist;
                }
                runningHeatUsd += _tradeRiskUsd;
            }

            // Hard minimum notional: sector-cap or multi-factor shrinkage can reduce positionSize to
            // single digits (e.g. PNC → $9 when sector headroom was exhausted). A <$100 position
            // contributes nothing to portfolio returns and wastes a fractional share slot.
            if (positionSize < 100) {
                logger.info('[MinNotional] Position too small after all caps — skipping', {
                    userId, symbol: opportunity.symbol,
                    positionSize: positionSize.toFixed(2), price: opportunity.price
                });
                _recordRejection(opportunity, userId, 'min_notional', `sized to $${positionSize.toFixed(2)}, price $${opportunity.price}`);
                continue;
            }

            // Cross-provider price sanity check — added 2026-09-25 per a cross-validated
            // ChatGPT review: "never execute a trade when primary and fallback data
            // sources materially disagree" is a real, worthwhile safety principle to
            // have on its own merits, independent of whether any specific price turns
            // out to be correct. Fails open (never blocks) when a second opinion isn't
            // available at all — only a real, present, materially different second
            // price, or a stale primary price (added 2026-09-26), stops the trade.
            {
                const priceCheck = await dataProvider.verifyPriceCrossProvider(opportunity.symbol, opportunity.price, {
                    primaryFetchedAt: opportunity.priceFetchedAt || null
                }).catch(() => ({ agree: true }));
                if (!priceCheck.agree) {
                    const detail = priceCheck.reason === 'stale_primary_price'
                        ? `primary price is ${Math.round(priceCheck.ageMs / 1000)}s old`
                        : `primary $${priceCheck.primaryPrice} vs secondary $${priceCheck.secondaryPrice} (${(priceCheck.deviationPct * 100).toFixed(1)}% apart)`;
                    logger.warn('[DataQualityGuard] Skipping buy — price failed the data-quality guard', {
                        userId, symbol: opportunity.symbol, guardReason: priceCheck.reason,
                        primaryPrice: priceCheck.primaryPrice, secondaryPrice: priceCheck.secondaryPrice,
                        deviationPct: priceCheck.deviationPct != null ? (priceCheck.deviationPct * 100).toFixed(1) + '%' : null,
                        ageMs: priceCheck.ageMs ?? null
                    });
                    // Reason is the guard's own specific code (stale_primary_price vs
                    // material_disagreement vs invalid_primary_price), not one generic
                    // 'data_quality_reject' bucket — added 2026-09-26 so trade_rejection_log
                    // (already queried per-reason in accountScorecardService) can actually
                    // answer "how many blocks were staleness vs a real provider disagreement"
                    // instead of lumping every guard trip together.
                    _recordRejection(opportunity, userId, priceCheck.reason, detail);
                    alertService.sendMessage(userId,
                        `⚠️ *Data Quality Guard* — ${opportunity.symbol}\nSkipped a buy: ${detail}. Not trading on a disputed or stale price.`
                    ).catch(() => {});
                    continue;
                }
            }

            // Fresh, cross-cycle position count — see _reservePositionSlot. Last gate before
            // an order can be placed, so a reserved slot is (almost) always a real buy.
            const _slot = await _reservePositionSlot(userId, opportunity.symbol, regimeMaxPositions);
            if (!_slot.ok && _slot.duplicate) {
                logger.warn('[SlotGuard] Skipping — symbol already held, pending, or being bought by another cycle', {
                    userId, symbol: opportunity.symbol
                });
                _recordRejection(opportunity, userId, 'duplicate_inflight', 'held/pending/reserved by a concurrent cycle');
                continue;
            }
            if (!_slot.ok) {
                logger.warn('[SlotGuard] Position limit reached on a fresh count — a concurrent cycle filled the slots', {
                    userId, symbol: opportunity.symbol, freshCount: _slot.count, maxPositions: regimeMaxPositions,
                    snapshotCount: currentHoldings.length + trades.length
                });
                _recordRejectionForRemaining(_oppIdx, 'position_cap', `fresh ${_slot.count}/${regimeMaxPositions}`);
                break;
            }

            let shares = Math.floor(positionSize / opportunity.price);

            // Small-account floor: Kelly rounds to 0 for stocks > Kelly positionSize.
            // Bump to 1 whole share when it fits within budget, OR when the overshoot is small
            // and bounded (<=20% over target). The latter case matters because a fractional-
            // quantity position can only ever get a 'day' stop from Alpaca — GTC is rejected for
            // fractional qty — so it goes unprotected every night until the next regular-hours
            // check re-places it. A small bounded oversize is a cheaper cost than a real,
            // recurring overnight protection gap (found 2026-08-05: anilboddu1's NOW position,
            // price only 3.8% over positionSize, fell through to fractional and sat unprotected
            // every night for exactly this reason). Stocks priced well beyond the tolerance still
            // fall through to the fractional notional path below — oversizing those would distort
            // risk sizing far more than the stop-gap costs.
            const WHOLE_SHARE_OVERSHOOT_TOLERANCE = 0.20;
            if (shares === 0 && opportunity.price > 0 && opportunity.price <= positionSize * (1 + WHOLE_SHARE_OVERSHOOT_TOLERANCE)) {
                shares = 1;
                const overshootPct = ((opportunity.price - positionSize) / positionSize) * 100;
                logger.info('[MinShareFloor] Kelly rounds to 0 — bumped to 1 whole share (avoids fractional no-GTC-stop gap)', {
                    userId, symbol: opportunity.symbol,
                    price: opportunity.price, positionSize: positionSize.toFixed(2),
                    overshootPct: overshootPct.toFixed(1)
                });
            }

            // Fractional buy: stock price exceeds Kelly positionSize so even 1 whole share is too expensive.
            // Use Alpaca's notional (dollar-amount) market order — buys the correct fractional quantity.
            if (shares === 0 && opportunity.price > positionSize && positionSize >= 1) {
                logger.info('[FractionalBuy] Price exceeds Kelly position size — using notional buy', {
                    userId, symbol: opportunity.symbol,
                    price: opportunity.price, notional: positionSize.toFixed(2)
                });
                try {
                    const fracResult = await brokerService.buyFractional(userId, opportunity.symbol, positionSize, {
                        executedBy:    'AI_BOT',
                        aiScore:       opportunity.aiScore,
                        sector:        opportunity.sector,
                        stopPrice:     opportunity.stop,
                        targetPrice:   opportunity.target,
                        signalPrice:   opportunity.price,
                        atr:           opportunity.atr || null,
                        regime:        regime?.regime || null,
                        oraclePattern: opportunity.oraclePattern || null,
                        entryExtensionPct: opportunity.distFromSma20Pct ?? null,
                    });
                    _incrementOrderCount(userId, opportunity.symbol);
                    const fracShares = fracResult.filledQty || 0;
                    if (fracShares > 0) {
                        trades.push({
                            action: 'BUY', symbol: opportunity.symbol,
                            shares: fracShares, price: fracResult.filledAvgPrice,
                            total: fracResult.filledAvgPrice * fracShares,
                            aiScore: opportunity.aiScore, sector: opportunity.sector,
                            broker: fracResult.broker, fractional: true
                        });
                        remainingCapital -= fracResult.filledAvgPrice * fracShares;
                        const sec = opportunity.sector || 'Unknown';
                        sectorAllocations[sec] = (sectorAllocations[sec] || 0) + fracResult.filledAvgPrice * fracShares;
                        sectorCounts[sec]      = (sectorCounts[sec] || 0) + 1;
                    }
                } catch (err) {
                    logger.warn('[FractionalBuy] Failed', { userId, symbol: opportunity.symbol, err: err.message });
                }
                continue; // skip the whole-share buyBracket path below
            }

            // Pre-execution liquidity check: cap order at 0.5% of average daily dollar volume.
            // Prevents market-impact slippage on thinly traded names.
            // avgVolume comes from the screener/universe cache — always present for analyzed stocks.
            {
                const avgDailyDollarVol = (opportunity.avgVolume || 0) * (opportunity.price || 0);
                if (avgDailyDollarVol > 0) {
                    const maxLiquidityShares = Math.floor(avgDailyDollarVol * 0.005 / opportunity.price);
                    if (shares > maxLiquidityShares) {
                        if (maxLiquidityShares < 1) {
                            logger.info('[LiquidityCheck] Skipping — order exceeds 0.5% of avg daily volume', {
                                userId, symbol: opportunity.symbol,
                                orderNotional: (shares * opportunity.price).toFixed(0),
                                avgDailyDollarVol: avgDailyDollarVol.toFixed(0)
                            });
                            continue;
                        }
                        logger.info('[LiquidityCheck] Shares clipped to 0.5% daily-vol cap', {
                            userId, symbol: opportunity.symbol, before: shares, after: maxLiquidityShares,
                            avgDailyDollarVol: avgDailyDollarVol.toFixed(0)
                        });
                        shares = maxLiquidityShares;
                    }
                }
            }

            if (shares > 0 && (shares * opportunity.price) > riskConfig.maxOrderNotional) {
                logger.info('Skipping stock - order notional exceeds hard cap after sizing', {
                    userId,
                    symbol: opportunity.symbol,
                    calculatedNotional: (shares * opportunity.price).toFixed(2),
                    maxOrderNotional: riskConfig.maxOrderNotional.toFixed(2)
                });
                continue;
            }
            
            if (shares > 0) {
                if (sessionRiskConfig._accountUnverified) {
                    logger.warn('[CashGuard] Skipping buy — broker account could not be read this cycle', { userId, symbol: opportunity.symbol });
                    continue;
                }
                if (sessionRiskConfig._openOrdersUnverified) {
                    logger.warn('[CashGuard] Skipping buy — open orders could not be read this cycle (promised cash unknown)', { userId, symbol: opportunity.symbol });
                    continue;
                }
                // DRAWDOWN Level 2: paper-only mode blocks live new buys
                if (sessionRiskConfig._drawdownPaperOnly) { // only ever set for live accounts (above)
                    logger.warn('[DrawdownBreaker] Skipping live buy — paper-only mode (Level 2)', {
                        symbol: opportunity.symbol, drawdownPct: drawdownState.drawdownPct.toFixed(2)
                    });
                    continue;
                }

                try {
                    logger.trade('BUY', opportunity.symbol, shares, opportunity.price, {
                        aiScore: opportunity.aiScore,
                        rsi: opportunity.rsiInterpretation,
                        macd: opportunity.macdSignal,
                        atr: opportunity.atr
                    });

                    // PANTHEON ARROW: use atomic bracket order (entry + stop + target in one submission).
                    // Simulated broker falls back to a regular limit buy.
                    const result = await brokerService.buyBracket(
                        userId,
                        opportunity.symbol,
                        shares,
                        {
                            executedBy:     'AI_BOT',
                            aiScore:        opportunity.aiScore,
                            sector:         opportunity.sector,
                            stopPrice:      opportunity.stop,
                            targetPrice:    opportunity.target,
                            signalPrice:    opportunity.price,
                            atr:            opportunity.atr || null,  // stored in holdings for ATR-aware trailing stops
                            regime:         regime?.regime || null,
                            oraclePattern:  opportunity.oraclePattern || null,
                            entryExtensionPct:  opportunity.distFromSma20Pct ?? null,
                            earningsSetup:  _isEarningsSetup || undefined,
                            daysToEarnings: _isEarningsSetup ? opportunity.daysToEarnings : undefined,
                        }
                    );

                    // Count this order submission immediately — rate limiter tracks
                    // submissions, not fills.  Must run before any early-continue below.
                    _incrementOrderCount(userId, opportunity.symbol);

                    // Resolve actual filled quantity from broker response.
                    // If the order is still working (PENDING_FILL / partially_filled),
                    // record only what Alpaca confirmed.  The open-order guard and
                    // position guard will block re-entry on the next cycle.
                    const actualShares = result.filledQty || 0;

                    if (actualShares === 0) {
                        logger.info('[Bot] Order submitted but no fill confirmed yet — skipping trade record', {
                            userId, symbol: opportunity.symbol,
                            orderId: result.orderId, status: result.status
                        });
                        // Capital is still reserved — deduct requested amount so the bot
                        // doesn't treat the same capital as available in this same cycle.
                        remainingCapital -= (result.filledAvgPrice * shares);
                        continue;
                    }

                    trades.push({
                        action: 'BUY',
                        symbol: opportunity.symbol,
                        shares: actualShares,
                        price:  result.filledAvgPrice,
                        total:  result.filledAvgPrice * actualShares,
                        aiScore: opportunity.aiScore,
                        sector: opportunity.sector,
                        broker: result.broker
                    });

                    const filledPrice = result.filledAvgPrice;
                    const tradeTotal  = filledPrice * actualShares;
                    const commission  = result.commission || 0;

                    // Build detailed AI reasoning for Telegram alert
                    let aiReasoning = '';
                    if (Array.isArray(opportunity.scoringLog) && opportunity.scoringLog.length > 0) {
                        aiReasoning = opportunity.scoringLog.slice(0, 8).join('\n');
                    } else {
                        aiReasoning = `RSI: ${opportunity.rsiInterpretation}, MACD: ${opportunity.macdSignal}`;
                    }

                    const partialNote = actualShares < shares ? ` (partial: ${actualShares}/${shares})` : '';
                    alertService.alertTradeExecuted(
                        userId,
                        'BUY',
                        opportunity.symbol,
                        actualShares,
                        filledPrice,
                        opportunity.aiScore,
                        aiReasoning + partialNote
                    ).catch(() => {});

                    // Record performance
                    await performanceService.recordTradePerformance(userId, {
                        action: 'BUY',
                        symbol: opportunity.symbol,
                        quantity: actualShares,
                        price: filledPrice,
                        fees: commission
                    });

                    await tradeIntelligenceService.recordExecution(userId, {
                        botType: 'stock',
                        symbol: opportunity.symbol,
                        setupFamily: opportunity.setupFamily,
                        strategyFamily: opportunity.strategyFamily || 'equity_long',
                        regime: opportunity.regime || regime.regime,
                        score: opportunity.aiScore,
                        scoreAdjustment: opportunity.expectancyAdjustment,
                        sizeMultiplier: expectancySizeMultiplier,
                        expectancy: opportunity.expectancyStats?.expectancy,
                        confidence: opportunity.expectancyStats?.confidence,
                        entryPrice: filledPrice,
                        tradeRefType: 'equity_symbol',
                        tradeRefId: `${userId}:${opportunity.symbol}:${Date.now()}`,
                        metadata: (() => {
                            // Auto-tags: derived from entry conditions for richer post-mortem
                            const autoTags = [];
                            if ((opportunity.change || 0) > 5)                       autoTags.push('gap_play');
                            if ((opportunity.newsSentiment || 0) > 30)               autoTags.push('news_driven');
                            const hp = parseFloat(opportunity.week52HighProximity) || 0;
                            if (hp > 92)                                              autoTags.push('52w_breakout');
                            if (opportunity.weinSteinStage === 2)                     autoTags.push('stage2_uptrend');
                            if ((opportunity.rsi || 0) < 35)                          autoTags.push('oversold');
                            if (opportunity.setupFamily === 'breakout_leader')        autoTags.push('momentum');
                            if (opportunity.setupFamily === 'news_momentum')          autoTags.push('catalyst');
                            const rt = (opportunity.regime || '').toUpperCase();
                            if (rt.includes('BULL') || rt === 'RISK_ON')              autoTags.push('bull_regime_entry');
                            return {
                                shares: actualShares,
                                requestedShares: shares,
                                sizingMethod: _sizing.method,
                                sector: opportunity.sector,
                                baseAiScore: opportunity.baseAiScore,
                                recommendation: opportunity.recommendation,
                                rsiInterpretation: opportunity.rsiInterpretation,
                                macdSignal: opportunity.macdSignal,
                                scoringLog: opportunity.scoringLog,
                                // Attribution metrics — stored explicitly so calibrator can slice
                                // by ratio bucket without recomputing from scoringLog each time.
                                daysToEarnings: opportunity.daysToEarnings ?? null,
                                atrPct: opportunity.atrPct ?? null,
                                bullBearRatio: _bullBearRatio !== null ? parseFloat(_bullBearRatio.toFixed(2)) : null,
                                signalClarityMultiplier,
                                signalPrice: opportunity.price,
                                slippage: Number((filledPrice - opportunity.price).toFixed(4)),
                                slippagePct: opportunity.price > 0
                                    ? Number(((filledPrice - opportunity.price) / opportunity.price * 100).toFixed(4))
                                    : 0,
                                autoTags: autoTags.length > 0 ? autoTags : undefined,
                                // Aggregate dollar-risk-to-stop across the whole portfolio (including
                                // this trade), as a % of equity — answers "was the book already
                                // stretched thin when this position was added" (2026-07-11, per review).
                                portfolioHeatPctAtEntry: accountTotalValue > 0
                                    ? Number((runningHeatUsd / accountTotalValue * 100).toFixed(2))
                                    : null
                            };
                        })()
                    });

                    remainingCapital -= (tradeTotal + commission);
                    sectorAllocations[sector] = (sectorAllocations[sector] || 0) + tradeTotal;
                    
                } catch (error) {
                    logger.error('Error executing buy order', { 
                        userId,
                        symbol: opportunity.symbol, 
                        error: error.message 
                    });
                    if (_isBrokerRejection(error.message)) {
                        _markBrokerRejected(userId, opportunity.symbol);
                        logger.warn('[BrokerReject] Skipping this symbol for the rest of the day', {
                            userId, symbol: opportunity.symbol,
                            brokerSays: error.response?.data?.message || error.message
                        });
                    }
                }
            }
        }
        
        const capitalDeployed = availableToInvest - remainingCapital;
        
        const _cyclGateStats = getGateStats(userId);
        logger.info('Trading session complete', {
            userId,
            tradesExecuted: trades.length,
            capitalDeployed: capitalDeployed.toFixed(2),
            opportunitiesFound: opportunities.length,
            gateStats: _cyclGateStats
                ? { volumeGate: _cyclGateStats.volumeGate, regimeCap: _cyclGateStats.regimeCap }
                : undefined
        });

        // LOCAL BRAIN: refresh win-rate cache after session so next run uses latest data
        localBrain.refresh().catch(e =>
            logger.warn('[LocalBrain] Post-session refresh failed', { err: e.message })
        );

        // SAGE: regenerate learned adjustments in background after each session (fire-and-forget)
        agentHealth.recordHeartbeat('SAGE', 'START');
        sageService.generateLearnings()
            .then(() => agentHealth.recordHeartbeat('SAGE', 'OK'))
            .catch(e => {
                agentHealth.recordHeartbeat('SAGE', 'ERROR', { error: e.message });
                logger.warn('[SAGE] Background learning update failed', { err: e.message });
            });

        agentHealth.recordHeartbeat('ARROW', 'OK', { userId, tradesExecuted: trades.length });
        return {
            success: true,
            tradesExecuted: trades.length,
            trades,
            capitalDeployed,
            opportunitiesFound: opportunities.length
        };

    } catch (error) {
        agentHealth.recordHeartbeat('ARROW', 'ERROR', { userId, error: error.message });
        logger.error('Error in autonomous trading', { userId, error: error.message });
        return { success: false, error: error.message };
    }
}

/**
 * Multi-stage trailing stop with breakeven floor.
 *
 * Stages (ChatGPT recommendation 2026-07-02):
 *   +2%  → activate breakeven floor (stop can never fall below entry price)
 *   +4%  → 6% trailing distance
 *   +8%  → 7% trailing distance
 *   +12% → 8% trailing distance
 *   +15% → 10% trailing distance
 *   +25% → 12% trailing distance (lock-in core profit)
 *
 * ATR floor: never narrower than 3×ATR to survive normal daily moves.
 *
 * @param {number} changePercent  — current gain as decimal (e.g. 0.12 = 12%)
 * @param {number|null} atr       — average true range in dollars
 * @param {number|null} peakPrice — current peak price (used to convert ATR to %)
 * @returns {{ trailPct: number, useBreakevenFloor: boolean }}
 */
function getDynamicTrailingStop(changePercent, atr, peakPrice, exitProfile = 'standard') {
    // 'wide' exit profile (strategySettingsService): flat 7% trail, no break-even lock —
    // the 3-year replay's best rule per day held. ATR floor still applies.
    if (exitProfile === 'wide') {
        let trailPct = 0.07;
        if (atr && atr > 0 && peakPrice && peakPrice > 0) trailPct = Math.max(trailPct, (atr * 1.5) / peakPrice);
        return { trailPct, useBreakevenFloor: false };
    }
    // Once up 2%, stop floor = entry price — position can never become a loser.
    const useBreakevenFloor = changePercent >= 0.02;

    // Swing-trading: stops get TIGHTER as gains grow — the more profit, the less we give back.
    // Based on ChatGPT recommendation 2026-07-02: invert the tightening direction for swing mode.
    let trailPct;
    if      (changePercent >= 0.20) trailPct = 0.020; // ≥ 20% → 2.0% trail (nearly locked in)
    else if (changePercent >= 0.15) trailPct = 0.025; // ≥ 15% → 2.5% trail
    else if (changePercent >= 0.10) trailPct = 0.030; // ≥ 10% → 3.0% trail
    else if (changePercent >= 0.05) trailPct = 0.040; // ≥  5% → 4.0% trail
    else if (changePercent >= 0.02) trailPct = 0.050; // ≥  2% → 5.0% trail (breakeven stage)
    else                            trailPct = 0.055; // < 2% → 5.5% trail (fresh position)

    // ATR safety floor: never tighter than 1.5×ATR (volatility-adjusted).
    // Prevents stopping out on normal daily moves for high-ATR stocks.
    if (atr && atr > 0 && peakPrice && peakPrice > 0) {
        const atrFloor = (atr * 1.5) / peakPrice;
        trailPct = Math.max(trailPct, atrFloor);
    }
    return { trailPct, useBreakevenFloor };
}

/**
 * Manage existing positions (stop-loss, take-profit, trailing stops)
 */
async function manageExistingPositions(userId) {
    // Score-decay re-scores below share the live scan's ORACLE time budget — see the
    // [ScoreDecay] deferral comment further down.
    const rescoreOracleDeadline = Date.now() + LIVE_ORACLE_CUTOFF_MS;
    try {
        // Core holdings (long-term, see coreHoldingsService) are never managed here: no
        // stop repair, no exits. If the core list can't be read this throws into the catch
        // below and the pass is skipped, rather than treating a core position as a swing trade.
        const coreSymbols = await coreHoldings.getCoreSymbols(userId);
        const _allHoldings = (await holdingsDb.getUserHoldings(userId)) || [];
        const holdings = _allHoldings.filter(h => !coreSymbols.has(String(h.symbol).toUpperCase()));
        // 2026-10-24: core/satellite rows were filtered out before the per-holding price refresh
        // below, so their current_price/gain_loss stayed frozen at the buy price (satellite showed
        // $0.00 P&L while the broker had -$452). Price-only refresh here — still no stops/exits.
        for (const h of _allHoldings.filter(h => coreSymbols.has(String(h.symbol).toUpperCase()))) {
            try {
                const px = await tradingServiceDB.getCurrentPrice(h.symbol);
                if (!px) continue;
                const qty = parseFloat(h.quantity), cost = parseFloat(h.average_price) * qty, mv = px * qty;
                await query(`UPDATE holdings SET current_price = $1, market_value = $2, gain_loss = $3, gain_loss_percent = $4, updated_at = NOW()
                             WHERE user_id = $5 AND symbol = $6`, [px, mv, mv - cost, cost > 0 ? ((mv - cost) / cost) * 100 : 0, userId, h.symbol]);
            } catch (_corePx) {}
        }
        const exitProfile = await require('./strategySettingsService').getExitProfile(userId);
        
        if (!holdings || holdings.length === 0) {
            return;
        }
        
        const riskConfig = await getUserRiskConfig(userId);

        // Regime-adaptive exit thresholds — tighten in Bear/Risk-Off, loosen in Bull/Risk-On.
        // Fetched once for the whole position-management pass (not per-holding to avoid rate limits).
        let exitThresholds;
        try {
            const regimeData   = await marketRegimeService.getMarketRegime();
            const rt           = (regimeData?.regimeType || regimeData?.regime || 'NEUTRAL').toUpperCase();
            const isBearish    = rt.includes('BEAR') || rt === 'RISK_OFF' || rt === 'PANIC';
            const isBullish    = rt.includes('BULL') || rt === 'RISK_ON' || rt === 'TRENDING_UP';
            // Swing trade exit thresholds — regime scales around the DB config values.
            // Bull: +25% headroom vs neutral to let winners run slightly more.
            // Bear: tighten to 80% of neutral to lock in gains before reversal.
            const _ep = riskConfig.earlyPartialProfitPercent || 0.08;
            const _mp = riskConfig.partialTakeProfitPercent  || 0.12;
            const _fe = riskConfig.takeProfitPercent          || 0.20;
            exitThresholds = {
                earlyPartial: isBearish ? Math.max(0.05, _ep * 0.80) : isBullish ? _ep * 1.25 : _ep,
                mainPartial:  isBearish ? Math.max(0.08, _mp * 0.80) : isBullish ? _mp * 1.25 : _mp,
                fullExit:     isBearish ? Math.max(0.15, _fe * 0.80) : isBullish ? _fe * 1.25 : _fe,
                regime: rt,
            };
            if (isBearish || isBullish) {
                logger.info('[RegimeExit] Adaptive exit thresholds applied', {
                    userId, regime: rt,
                    earlyPartial: `${(exitThresholds.earlyPartial * 100).toFixed(0)}%`,
                    mainPartial:  `${(exitThresholds.mainPartial  * 100).toFixed(0)}%`,
                    fullExit:     `${(exitThresholds.fullExit     * 100).toFixed(0)}%`,
                });
            }
        } catch (_regimeErr) {
            exitThresholds = {
                earlyPartial: riskConfig.earlyPartialProfitPercent || 0.15,
                mainPartial:  riskConfig.partialTakeProfitPercent  || 0.22,
                fullExit:     riskConfig.takeProfitPercent          || 0.35,
                regime: 'NEUTRAL',
            };
        }

        // Distress mode: when ≥2 holdings are already down >3%, tighten the hard stop from -7% → -5%
        // to cut losers early and prevent a bad day from cascading into a catastrophic one.
        const _distressCount = holdings.filter(h => {
            if (!h.current_price || !h.average_price || h.average_price === 0) return false;
            return (h.current_price - h.average_price) / h.average_price <= -0.03;
        }).length;
        const isNowInDistress  = _distressCount >= 2;
        const wasInDistress    = _distressActiveCache.get(userId) || false;
        _distressActiveCache.set(userId, isNowInDistress);

        const effectiveStopLoss = isNowInDistress
            ? Math.max(riskConfig.stopLoss, -0.05)
            : riskConfig.stopLoss;

        if (isNowInDistress && !wasInDistress) {
            logger.warn('[DistressMode] Portfolio under stress — tightening hard stop', {
                userId, distressCount: _distressCount,
                effectiveStopLoss: (effectiveStopLoss * 100).toFixed(1) + '%',
                configuredStopLoss: (riskConfig.stopLoss * 100).toFixed(1) + '%'
            });
            _bumpGateStat(userId, 'distressMode');
        } else if (!isNowInDistress && wasInDistress) {
            logger.info('[DistressMode] Recovery — portfolio stress eased, normal stop-loss restored', { userId });
            alertService.alertDistressModeRecovery(userId).catch(() => {});
        }

        // ── Per-cycle stop verification & stale-stop repair ──────────────────────
        // Fetch ALL broker open orders once (one API call) then check each position.
        // Self-healing: if stop is missing → place it. If stop price is stale (>0.2%
        // off expected) → cancel + replace. Catches API failures, manual cancellations,
        // partial fills, rejected orders, broker outages.
        //
        // Found 2026-09-24: this fetch used to swallow its own failure into an empty
        // array. A transient connectivity blip (ECONNRESET on a position lookup the
        // same second) made THIS call fail too — silently returning [] instead of
        // throwing meant stopOrderMap and anyRestingSellSymbols came back empty, so
        // every single held position in the account looked "missing" a stop in the
        // same cycle. The code then tried to place a brand-new stop on all 8 of the
        // paper account's positions at once, each correctly rejected by Alpaca with a
        // 403 (a real stop already existed and had the shares reserved) — 8 alarming
        // error logs, no actual naked exposure, but also no visibility into the real
        // cause. Letting the fetch throw here routes it to the outer catch below,
        // which already does the right thing (skip verification this cycle, retry
        // next cycle) instead of pretending every stop just vanished.
        //
        // 2026-09-30: that fix was incomplete — it removed the swallow at THIS call
        // site, but brokerService.getOpenOrders()'s own implementation still had its
        // own internal `catch { return []; }`, one layer down, silently undoing the
        // whole point: this line never actually saw a thrown error to route anywhere,
        // because the callee had already turned it into a fake empty success. Recurred
        // exactly as described above — same 8-position 403 storm, same non-event in
        // terms of real exposure, this time from a DB connection-pool timeout on the
        // Alpaca credential lookup. Fixed at the actual source this time.
        try {
            const brokerOrders = await brokerService.getOpenOrders(userId);
            // Build map: symbol → active stop order(s) on the sell side
            const stopOrderMap = new Map(); // symbol → { orderId, stopPrice }
            // Separate from stopOrderMap on purpose: stopOrderMap's stopPrice feeds the
            // monotonicity/raise-stop logic below, which is only meaningful for a genuine
            // stop/stop_limit/trailing_stop order — a bracket's take-profit LIMIT leg has
            // no stop price at all, and treating its limit_price as one would corrupt that
            // logic. This second set exists purely to answer "is ANY resting sell order
            // already committing these shares" for the missing-stop check just below.
            // Found 2026-09-17/18: this per-cycle repair (far more frequent than the
            // once-a-day StopVerify job, which had the identical bug already fixed) hit a
            // 403 sixty-five times in one day for NAT alone — its bracket take-profit leg
            // wasn't recognized as protection, so this treated the position as unprotected
            // and attempted a redundant stop every cycle, always rejected (Alpaca reports
            // qty_available: 0 once any resting order exists, regardless of its type) —
            // never an actually-naked position, just noise, but the failure path is
            // indistinguishable in the log from one that would be.
            const anyRestingSellSymbols = new Set();
            for (const o of brokerOrders) {
                if (o.side !== 'sell') continue;
                anyRestingSellSymbols.add(o.symbol);
                if (o.type === 'stop' || o.type === 'stop_limit' || o.type === 'trailing_stop') {
                    stopOrderMap.set(o.symbol, { orderId: o.id, stopPrice: parseFloat(o.stop_price || o.limit_price || 0) });
                }
            }

            const stopLossPct = Math.abs(effectiveStopLoss);
            for (const h of holdings) {
                if (!h.average_price || parseFloat(h.quantity) <= 0) continue;
                const sym      = h.symbol;
                const entry    = parseFloat(h.average_price);
                const peak     = parseFloat(h.peak_price || entry);
                const hChange  = entry > 0 ? (peak - entry) / entry : 0;
                const { trailPct, useBreakevenFloor } = getDynamicTrailingStop(hChange, h.atr, peak, exitProfile);
                let expectedStop = peak * (1 - trailPct);
                if (useBreakevenFloor) expectedStop = Math.max(expectedStop, entry);
                // Hard stop floor: never place broker stop below the configured hard stop (e.g. -5% from entry).
                // getDynamicTrailingStop already handles ATR-based width from PEAK; no separate entry-based
                // ATR floor is needed here — that earlier Math.min(expectedStop, entry - 1.5×ATR) was
                // destroying trailing stops on winners (e.g. stop at +25% above entry got reset to -4.5%).
                expectedStop = parseFloat(Math.max(expectedStop, entry * (1 - stopLossPct)).toFixed(2));

                const existing = stopOrderMap.get(sym);
                const qty = String(parseFloat(h.quantity));

                if (!existing && anyRestingSellSymbols.has(sym)) {
                    // Some other resting sell order (bracket take-profit leg, etc.) already
                    // commits these shares — not a genuinely missing stop, and attempting one
                    // would only be rejected. Nothing to do this cycle for this symbol.
                    continue;
                }

                if (!existing && stopOrderLock.isStopChangeInProgress(userId, sym)) {
                    // The health monitor's trailing-stop upgrade is mid cancel→place on this
                    // symbol — the "missing" stop is that swap's gap, not a naked position.
                    continue;
                }

                if (!existing) {
                    // MISSING stop — but first confirm the position is actually still live at the
                    // broker. `holdings` is a snapshot taken at the top of this function; if the
                    // position's own stop fired moments ago (between that snapshot and this check),
                    // "missing stop" is a false positive — the position is already flat. Placing a
                    // fresh stop here would oversell into a naked short (2026-07-06 EAT incident:
                    // a stop filled at 14:43, this block placed a duplicate stop at 14:47 before the
                    // holdings snapshot caught up, and the duplicate filled again 3h later against
                    // zero shares).
                    try {
                        const livePosition = await brokerService.getPosition(userId, sym);
                        const liveQty = livePosition ? parseFloat(livePosition.qty) : 0;
                        // holdings.quantity is NUMERIC(18,8) — Alpaca's true qty can carry more
                        // precision (e.g. 0.481337867), so the DB snapshot is a ROUNDED value that
                        // can end up microscopically LARGER than the live qty whenever the 9th+
                        // decimal digit rounds up. A strict liveQty < qty comparison then reads as
                        // "position closed" every single cycle for that symbol, permanently — not
                        // a real close, just rounding dust (confirmed live 2026-07-21: NET and MELI
                        // stuck "no longer matches snapshot" every cycle for hours, off by ~3e-9
                        // shares, while the position was fully open the whole time). A real partial
                        // close changes qty by a meaningful fraction, not billionths — 1e-6 headroom
                        // comfortably separates the two.
                        const QTY_EPSILON = 1e-6;
                        if (liveQty < parseFloat(qty) - QTY_EPSILON) {
                            logger.warn('[StopRepair] Skipping — position no longer matches snapshot (likely just closed)', {
                                userId, sym, snapshotQty: qty, liveQty
                            });
                            // Immediately reconcile rather than leaving this phantom holding to be
                            // caught by a coincidental later startup/scheduled reconciliation pass —
                            // or never. Without this, order_audit_log never gets a proper CLOSED
                            // entry for the exit (SENTINEL's stopLossFailures blocker then flags it
                            // days later with no real record of how/when it closed — confirmed live
                            // 2026-07-27 on LNG, which sat un-reconciled for days versus CVX, whose
                            // otherwise-identical phantom got caught only because a worker restart
                            // happened to trigger startup reconciliation shortly after it closed).
                            try {
                                const positionReconciliationService = require('./positionReconciliationService');
                                await positionReconciliationService.reconcilePositions(userId, { trigger: 'STOP_REPAIR_DETECTED' });
                            } catch (reconcileErr) {
                                logger.error('[StopRepair] Immediate reconciliation failed', { userId, sym, err: reconcileErr.message });
                            }
                        } else {
                            // Use the broker's own qty for the order, not the DB snapshot — placing
                            // a sell for a rounded-up qty that's fractionally more than truly
                            // available would itself fail.
                            const placeQty = livePosition ? String(livePosition.qty) : qty;
                            await brokerService.placeStopOrder(userId, sym, placeQty, expectedStop);
                            logger.warn('[StopRepair] Missing stop — placed new GTC stop', { userId, sym, expectedStop, qty: placeQty });
                            alertService.sendMessage(userId,
                                `🛡️ *Stop Repaired* — ${sym}\nStop was missing; placed GTC stop @ $${expectedStop.toFixed(2)}`
                            ).catch(() => {});
                        }
                    } catch (placeErr) {
                        logger.error('[StopRepair] Failed to place stop', { userId, sym, err: placeErr.message });
                    }
                } else if (existing.stopPrice > 0) {
                    // MONOTONICITY INVARIANT: for long positions, the broker stop must never move downward.
                    // A trailing stop that calculates a lower stop (e.g. from a code bug or data glitch)
                    // must be silently ignored — only moves upward (locking in more profit) are allowed.
                    if (expectedStop < existing.stopPrice) {
                        // Once per position per day (or when the stop changes) — this repeats every
                        // cycle for the same position and was ~1,100 log lines a day (2026-11-03).
                        const _monoKey = `${userId}:${sym}`;
                        const _monoTag = `${new Date().toDateString()}:${existing.stopPrice}`;
                        if (_stopMonotonicityLogged.get(_monoKey) !== _monoTag) {
                            _stopMonotonicityLogged.set(_monoKey, _monoTag);
                            logger.warn('[StopMonotonicity] Rejected downward stop move — preserving existing stop', {
                                userId, sym, existing: existing.stopPrice, rejected: expectedStop
                            });
                        }
                    } else {
                        // STALE stop — check if price diverged >0.2% from expected
                        const drift = Math.abs(existing.stopPrice - expectedStop) / expectedStop;
                        // Raise only in regular hours: outside them (this also runs 4-9:30 AM /
                        // 4-8 PM ET) Alpaca leaves a cancel in pending_cancel, still holding the
                        // shares, so the re-place fails and the old stop gets canceled at the
                        // open with nothing behind it (kmadined CAKE 2026-10-12). A stop can't
                        // trigger outside regular hours anyway, so waiting costs nothing.
                        if (drift > 0.002 && isMarketOpen()) {
                            // Cancel-then-place is not atomic: if placeStopOrder fails after the
                            // cancel already succeeded, the position is left with NO stop at all
                            // until the next cycle. Observed live 2026-07-21 — TMUS/NET/MELI
                            // repeatedly lost their stop here for hours during market hours (403/422
                            // on the re-place — Alpaca hasn't released the shares from the
                            // just-canceled order yet). A flat 2s wait wasn't reliably long enough
                            // (worked most cycles, still failed some) — poll qty_available instead
                            // of guessing a fixed delay, matching the verify-and-retry pattern
                            // trailingStopService.js already uses for its own order cancellation.
                            const neededQty = parseFloat(qty);
                            let released = false;
                            // Prefer the broker's own qty over the DB-snapshot `qty` when we have
                            // it — same rounding-mismatch reasoning as the "missing stop" branch
                            // above (NUMERIC(18,8) snapshot can round up past the true live qty).
                            let placeQty = qty;
                            // Poll until Alpaca releases the shares held by the canceled stop.
                            // Was 4 x 1.5s = 6s: on 2026-10-07 anilboddu1's live LRCX cancel took
                            // longer, so the raise AND the restore both hit 403 (shares still
                            // held) and the position sat without a stop for ~5 min until the next
                            // cycle. ~20s covers the slow cancels seen live.
                            const waitForRelease = async (attempts = 10, delayMs = 2000) => {
                                for (let attempt = 0; attempt < attempts && !released; attempt++) {
                                    await new Promise(r => setTimeout(r, delayMs));
                                    const live = await brokerService.getPosition(userId, sym).catch(() => null);
                                    if (live && parseFloat(live.qty_available ?? live.qty) >= neededQty - 1e-6) {
                                        released = true;
                                        placeQty = String(live.qty);
                                    }
                                }
                            };
                            // Tell the health monitor's independent stop check this symbol is
                            // mid-swap, so it doesn't drop its own lower stop into the gap
                            // (see utils/stopOrderLock.js — 2026-10-09 GME/BUG).
                            stopOrderLock.markStopChange(userId, sym);
                            try {
                                await brokerService.cancelOrder(userId, existing.orderId);
                                await waitForRelease();
                                await brokerService.placeStopOrder(userId, sym, placeQty, expectedStop);
                                logger.info('[StopRepair] Stale stop raised', {
                                    userId, sym, was: existing.stopPrice, now: expectedStop, drift: (drift * 100).toFixed(2) + '%', sharesReleased: released
                                });
                            } catch (updateErr) {
                                logger.warn('[StopRepair] Stop update failed — restoring previous stop price', { userId, sym, err: updateErr.message, sharesReleased: released });
                                try {
                                    if (!released) await waitForRelease();
                                    try {
                                        await brokerService.placeStopOrder(userId, sym, placeQty, existing.stopPrice);
                                    } catch (firstRestoreErr) {
                                        // One more try after another wait before declaring the
                                        // position unprotected — a slow cancel is the common cause.
                                        logger.warn('[StopRepair] Restore attempt failed — waiting and retrying once', { userId, sym, err: firstRestoreErr.message });
                                        released = false;
                                        await waitForRelease(5, 3000);
                                        await brokerService.placeStopOrder(userId, sym, placeQty, existing.stopPrice);
                                    }
                                    logger.info('[StopRepair] Previous stop restored after raise failure', { userId, sym, restoredPrice: existing.stopPrice });
                                } catch (restoreErr) {
                                    // A 403 here usually means some OTHER order already holds the
                                    // shares — i.e. the position IS protected, just not by us. Only
                                    // call it CRITICAL when the broker really shows no stop.
                                    const otherStop = await brokerService.getOpenOrders(userId)
                                        .then(orders => orders.find(o => o.symbol === sym && o.side === 'sell' &&
                                            (o.type === 'stop' || o.type === 'stop_limit' || o.type === 'trailing_stop')))
                                        .catch(() => null);
                                    if (otherStop) {
                                        logger.warn('[StopRepair] Raise/restore blocked — another stop already protects the position; next cycle will raise it', {
                                            userId, sym, otherStopPrice: parseFloat(otherStop.stop_price || 0) || null, otherType: otherStop.type
                                        });
                                    } else {
                                        logger.error('[StopRepair] CRITICAL — position left with no stop after failed raise+restore', {
                                            userId, sym, err: restoreErr.message
                                        });
                                        alertService.sendMessage(userId,
                                            `⚠️ *Stop Protection Failed* — ${sym}\nCould not update or restore protective stop. Please check this position manually.`
                                        ).catch(() => {});
                                    }
                                }
                            } finally {
                                stopOrderLock.clearStopChange(userId, sym);
                            }
                        }
                    }
                }
            }
        } catch (_stopRepairErr) {
            logger.warn('[StopRepair] Error during stop verification — cycle will retry', { err: _stopRepairErr.message });
        }

        // Process holdings concurrently (bounded), not one at a time — with many
        // positions each taking ~1.5-2 min (SEC EDGAR, SONAR, Ollama, multi-timeframe
        // signals), sequential processing needed 25-30+ min per cycle for 15 positions,
        // exceeding even the 15-min per-user force-clear window entirely (confirmed
        // 2026-08-21: the paper account's cycle never completed a single pass overnight,
        // restarting from scratch every ~15 min, never reaching more than ~8 of 15
        // positions — which also starved the nightly scan sharing the same process).
        // Each holding below only reads/writes its own row and its own symbol's locks
        // (_sellInProgress/_exitPending are already keyed per-symbol for exactly this
        // kind of concurrent safety) — no shared accumulator across holdings, so
        // concurrent processing is safe. Capped at HOLDING_CONCURRENCY rather than
        // fully unbounded to avoid overwhelming the local Ollama LLM server or the DB
        // connection pool with many simultaneous heavy calls. The dummy single-element
        // loop just below preserves every existing `continue` statement's exact
        // behavior (skip to next holding) without touching any of them individually —
        // deliberately zero changes to the 400+ lines of per-holding logic itself.
        const HOLDING_CONCURRENCY = 4;
        async function _processOneHolding(holding) {
          for (const _once of [1]) {
            // Race-condition guard: skip if a sell for this holding is already in-flight
            const sellKey = `${userId}:${holding.symbol}`;
            if (_sellInProgress.has(sellKey)) {
                logger.warn('[SellLock] Skipping — sell already in progress', { userId, symbol: holding.symbol });
                continue;
            }
            // Cross-cycle exit guard: skip if this position was already exited in a
            // recent cycle but the DB record hasn't been removed yet (broker settling).
            const exitExpiry = _exitPending.get(sellKey) || 0;
            if (Date.now() < exitExpiry) {
                logger.info('[ExitGuard] Skipping — exit already sent this cycle', { userId, symbol: holding.symbol });
                continue;
            }

            try {
                const currentPrice = await tradingServiceDB.getCurrentPrice(holding.symbol);
                if (!currentPrice) continue;

                // Keep stored price + derived fields fresh every cycle so UI always shows live value
                // 2026-09-30: was parseInt(holding.quantity) -- for any fractional-share quantity
                // (dollar-based sizing routinely produces these, e.g. "0.34471899"), parseInt
                // truncates at the decimal point, so any quantity under 1 share silently became
                // 0 -- zeroing market_value/gain_loss/gain_loss_percent completely every single
                // cycle, and any quantity above 1 with a fractional remainder was undercounted.
                // Confirmed live: 3 of kmadined's 6 holdings (META/NET/TMO, all <1 share) showing
                // exactly $0.00/0.00% despite real, non-zero underlying price movement.
                try {
                    const costBasis   = parseFloat(holding.average_price) * parseFloat(holding.quantity);
                    const marketValue = currentPrice * parseFloat(holding.quantity);
                    const gainLoss    = marketValue - costBasis;
                    const gainLossPct = costBasis > 0 ? (gainLoss / costBasis) * 100 : 0;
                    await query(
                        `UPDATE holdings
                         SET current_price = $1, market_value = $2,
                             gain_loss = $3, gain_loss_percent = $4, updated_at = NOW()
                         WHERE user_id = $5 AND symbol = $6`,
                        [currentPrice, marketValue, gainLoss, gainLossPct, userId, holding.symbol]
                    );
                } catch (_priceUpd) {}

                const purchasePrice = holding.average_price;
                const changePercent = (currentPrice - purchasePrice) / purchasePrice;

                // Update peak price for trailing stop
                if (!holding.peak_price || currentPrice > holding.peak_price) {
                    await holdingsDb.updatePeakPrice(userId, holding.symbol, currentPrice);
                    holding.peak_price = currentPrice;
                }

                // ── Quality Score Decay: periodic re-score of open positions ──────────
                // Entry uses the full AI score (technicals + news + smart money + AI overlays);
                // without this, every post-entry decision is purely price-driven. Re-score at
                // most once per ~20h and tighten/exit based on whether the thesis still holds.
                // Tiers: ≥85 normal | 75-84 tighten trail | 65-74 tighten hard | <65 twice → exit.
                let decayScore = holding.last_rescore_score != null ? parseFloat(holding.last_rescore_score) : null;
                let lowScoreStreak = holding.low_score_streak || 0;
                const _rescoreAgeHrs = holding.last_rescore_at
                    ? (Date.now() - new Date(holding.last_rescore_at).getTime()) / 3600000
                    : Infinity;
                // Deferral (2026-10-05): every holding comes due at once on the first cycle of the
                // day, each needing a ~60s ORACLE call on the single-lane local LLM — 8 holdings
                // alone blow the scheduler's 4-min timeout (kmadined/anilboddu1 timed out through
                // the first hour that morning). A re-score that can't get ORACLE in time is NOT
                // saved: this score feeds the <65-twice → exit rule, so a partial score must never
                // count toward it. last_rescore_at stays stale, so it simply retries next cycle,
                // spreading the day's re-scores over the first few cycles.
                if (_rescoreAgeHrs >= 20 && Date.now() >= rescoreOracleDeadline) {
                    logger.debug('[ScoreDecay] Re-score deferred to next cycle (time budget spent)', { userId, symbol: holding.symbol });
                } else if (_rescoreAgeHrs >= 20) {
                    try {
                        const _reAnalysis = await analyzeStockWithAI(holding.symbol, null, null, null, true, null, rescoreOracleDeadline); // liveMode — decay re-score
                        if (_reAnalysis?.oracleDeadlineLimited) {
                            logger.info('[ScoreDecay] Re-score deferred to next cycle (ORACLE ran out of time — partial score not saved)', {
                                userId, symbol: holding.symbol
                            });
                        } else if (_reAnalysis && typeof _reAnalysis.aiScore === 'number') {
                            const _decayAdj = await scoreSwitch.getAdjustment(userId).catch(() => null);
                            decayScore = _decayAdj ? scoreSwitch.scoreFor(_reAnalysis, _decayAdj) : _reAnalysis.aiScore;
                            lowScoreStreak = decayScore < 65 ? lowScoreStreak + 1 : 0;
                            await holdingsDb.updateRescoreState(userId, holding.symbol, decayScore, lowScoreStreak);
                            // Durable history alongside the latest-value/streak fields above — holdings
                            // gets deleted on exit, this table doesn't, so decay trend vs. actual outcome
                            // can be studied later (2026-07-07). Fire-and-forget, never blocks the cycle.
                            query(
                                `INSERT INTO holding_rescore_history (user_id, symbol, score) VALUES ($1, $2, $3)`,
                                [userId, holding.symbol, decayScore]
                            ).catch(err => logger.debug('[ScoreDecay] Failed to log rescore history', { userId, symbol: holding.symbol, error: err.message }));
                            logger.info('[ScoreDecay] Re-scored open position', {
                                userId, symbol: holding.symbol, score: decayScore, streak: lowScoreStreak
                            });
                        }
                    } catch (_rescoreErr) {
                        logger.debug('[ScoreDecay] Re-score failed — keeping prior score', {
                            userId, symbol: holding.symbol, error: _rescoreErr.message
                        });
                    }
                }
                const decayTrailMult = decayScore == null ? 1.0
                    : decayScore >= 85 ? 1.0
                    : decayScore >= 75 ? 0.7
                    : decayScore >= 65 ? 0.5
                    : 0.4;

                // Regime downgrade response: for a bounded window right after a downgrade is
                // detected, tighten trails an extra 25% on top of everything else — a defensive
                // margin while the market digests the shift, separate from the standard
                // regime-scaled exit thresholds that already recompute every cycle.
                const _downgradeUntil = _regimeDowngradeUntil.get(userId) || 0;
                const regimeDowngradeMult = Date.now() < _downgradeUntil ? 0.75 : 1.0;

                // Multi-stage trailing stop with breakeven floor (ATR-aware).
                // Once position is up ≥2%, the stop floor locks at entry price — no loser from a winner.
                const { trailPct: dynamicTrailPctBase, useBreakevenFloor } =
                    getDynamicTrailingStop(changePercent, holding.atr, holding.peak_price, exitProfile);
                const dynamicTrailPct = dynamicTrailPctBase * decayTrailMult * regimeDowngradeMult;
                let trailingStopPrice = holding.peak_price * (1 - dynamicTrailPct);
                if (useBreakevenFloor && purchasePrice > 0) {
                    trailingStopPrice = Math.max(trailingStopPrice, purchasePrice);
                }

                let shouldSell = false;
                let isHardStop = false; // used to insert stop-loss cooldown
                let reason = '';
                let sellQuantity = holding.quantity;
                // Deferred alert — captures context at signal-detection time, fires only after sell executes.
                // Prevents duplicate Telegram messages when a sell attempt fails and the cycle retries.
                let pendingAlert = null;

                // Swing trade minimum hold: 3 full trading days before any trailing/profit exit fires.
                // Hard stop-loss always fires immediately — risk management can never wait.
                const purchaseMs = holding.purchase_date ? new Date(holding.purchase_date).getTime() : 0;
                const holdAgeHrs = purchaseMs ? (Date.now() - purchaseMs) / 3600000 : 999;
                // Profitable positions (up >2%) unlock trailing/profit exits after 24h — prevents a +5% day-1 gain
                // from reversing all the way back to the -5% hard stop because the 72h swing guard blocked exits.
                // Flat/losing positions still enforce 72h to avoid panic exits on normal intraday volatility.
                const profitableHold = changePercent > 0.02;
                const tooNew = holdAgeHrs < (profitableHold ? 24 : 72);

                // Alert on large unrealized loss
                if (changePercent <= -0.10 && !holding.large_loss_alerted) {
                    alertService.alertLargeLoss(userId, holding.symbol, changePercent * 100, currentPrice, purchasePrice).catch(() => {});
                }

                // Earnings proximity exit: if earnings are ≤2 days away, exit the position now.
                // Earnings gaps are unpredictable; even a bullish setup can gap -20% overnight.
                // This check overrides the swing-trade minimum hold (tooNew) — risk management wins.
                if (!shouldSell) {
                    try {
                        const _earningsDte = await getDaysToEarnings(holding.symbol);
                        if (_earningsDte !== null && _earningsDte <= 2) {
                            shouldSell = true;
                            reason = `Earnings protection exit — earnings in ${_earningsDte} day(s), closing to avoid gap risk`;
                            logger.warn('[EarningsExit] Closing position before earnings', {
                                userId, symbol: holding.symbol,
                                daysToEarnings: _earningsDte,
                                gainPct: (changePercent * 100).toFixed(2)
                            });
                            alertService.sendMessage(userId,
                                `⚠️ *Earnings Exit* — ${holding.symbol}\n` +
                                `Earnings in ${_earningsDte} day(s) — closing to avoid gap risk\n` +
                                `_Current P&L: ${changePercent >= 0 ? '+' : ''}${(changePercent * 100).toFixed(2)}%_`
                            ).catch(() => {});
                        }
                    } catch (_earningsErr) { /* non-blocking — if lookup fails, hold the position */ }
                }

                // Hard stop-loss (normally -7%, tightened to -5% in distress mode when ≥2 positions red)
                if (changePercent <= effectiveStopLoss) {
                    shouldSell = true;
                    isHardStop = true;
                    const stopLabel = effectiveStopLoss !== riskConfig.stopLoss ? ' [distress mode]' : '';
                    reason = `Stop-loss triggered at ${(changePercent * 100).toFixed(2)}%${stopLabel}`;
                    const loss = (currentPrice - purchasePrice) * sellQuantity;
                    // Deferred — fires only after the sell order succeeds
                    pendingAlert = () => alertService.alertStopLossTriggered(userId, holding.symbol, sellQuantity, currentPrice, loss);
                }
                // Quality score decay exit — conviction broke down for 2 consecutive re-scores.
                // Fires regardless of tooNew: if the AI wouldn't buy this today (twice running),
                // don't wait for price to catch up before getting out.
                else if (lowScoreStreak >= 2) {
                    shouldSell = true;
                    reason = `Quality score decay: re-score fell below 65 for ${lowScoreStreak} consecutive checks (latest: ${decayScore})`;
                    logger.warn('[ScoreDecay] Exiting on sustained low re-score', {
                        userId, symbol: holding.symbol, score: decayScore, streak: lowScoreStreak
                    });
                }
                // Trailing stop — skipped on entry day (swing guard)
                else if (!tooNew && currentPrice <= trailingStopPrice) {
                    shouldSell = true;
                    const dropFromPeak = ((currentPrice - holding.peak_price) / holding.peak_price * 100).toFixed(2);
                    reason = `Trailing stop (${(dynamicTrailPct * 100).toFixed(0)}%) triggered: dropped ${dropFromPeak}% from peak`;
                    logger.riskEvent('TRAILING_STOP', holding.symbol, { currentPrice, peakPrice: holding.peak_price, dropFromPeak, dynamicTrailPct });
                }
                // Break-even protection: position peaked ≥ earlyPartial threshold above entry but reversed back to entry.
                // Fires REGARDLESS of tooNew — a trade that was up 5%+ must never be allowed to hit the hard stop at -5%.
                else if (holding.peak_price && ((holding.peak_price - purchasePrice) / purchasePrice) >= exitThresholds.earlyPartial && currentPrice <= purchasePrice * 1.005) {
                    shouldSell = true;
                    const peakGainPct = ((holding.peak_price - purchasePrice) / purchasePrice * 100).toFixed(1);
                    reason = `Break-even protection: peaked at +${peakGainPct}% but returned to entry — preventing full reversal`;
                }
                // Full take-profit — skipped on entry day (swing guard)
                else if (!tooNew && changePercent >= exitThresholds.fullExit) {
                    shouldSell = true;
                    reason = `Take-profit target reached at ${(changePercent * 100).toFixed(2)}% [regime: ${exitThresholds.regime}]`;
                    const profit = (currentPrice - purchasePrice) * sellQuantity;
                    alertService.alertTakeProfitExecuted(userId, holding.symbol, sellQuantity, currentPrice, profit, changePercent * 100).catch(() => {});
                }
                // Partial take-profit (sell 50%) — skipped on entry day
                else if (!tooNew && changePercent >= exitThresholds.mainPartial && !holding.partial_profit_taken) {
                    shouldSell = true;
                    sellQuantity = Math.floor(holding.quantity / 2);
                    reason = `Partial take-profit at ${(changePercent * 100).toFixed(2)}% (selling 50%) [regime: ${exitThresholds.regime}]`;
                    // markPartialProfitTaken moved to AFTER the sell actually confirms a real
                    // fill (see the sellMarket call below) — found 2026-09-17: this used to
                    // fire the moment the DECISION was made, before the order even reached the
                    // broker, so a sell that failed or never filled still permanently flipped
                    // this flag and the bot would never offer this position a 50% partial exit
                    // again even though nothing was actually sold.
                }
                // Early partial (sell 25% to lock in floor) — skipped on entry day
                else if (!tooNew && changePercent >= exitThresholds.earlyPartial && !holding.partial_profit_taken) {
                    const earlyQty = Math.max(1, Math.floor(holding.quantity * 0.25));
                    if (earlyQty > 0 && earlyQty < holding.quantity) {
                        shouldSell = true;
                        sellQuantity = earlyQty;
                        reason = `Early partial take-profit at ${(changePercent * 100).toFixed(2)}% (selling 25% — locking floor)`;
                    }
                }

                // ── Swing Trade Max Hold (7 trading days = 168h) ──────────────────────
                // Tightened from 20d → 7d based on trade data: 5-day holds averaged +8-10%
                // while 18-20 day holds averaged only +1-6%. Time-limiting frees capital
                // for fresh high-conviction setups and improves Sharpe by cutting dead money.
                //
                // Partial exit rule: if the winner is >5% and not yet partially exited, sell
                // only 50% to lock gains — the remaining half trails with getDynamicTrailingStop.
                // Weak winners (gain 0–5%) or already-partial positions exit fully at 7 days.
                // 'wide' exit profile: take profits after ~10 trading days (336h), not ~5.
                else if (holdAgeHrs >= (exitProfile === 'wide' ? 336 : 168) && changePercent > 0) {
                    shouldSell = true;
                    const holdDays = Math.round(holdAgeHrs / 24);
                    const halfQty  = Math.floor(holding.quantity / 2);
                    if (changePercent > 0.05 && !holding.partial_profit_taken && halfQty >= 1) {
                        sellQuantity = halfQty;
                        reason = `Swing max-hold partial: ${holdDays}d — locking 50% at +${(changePercent * 100).toFixed(2)}%, trailing remainder`;
                        await holdingsDb.markPartialProfitTaken(userId, holding.symbol, true);
                        logger.info('[SwingExit] Max-hold partial — strong winner, trailing remaining half', {
                            userId, symbol: holding.symbol, holdDays,
                            gainPct: (changePercent * 100).toFixed(2), halfQty
                        });
                        pendingAlert = () => alertService.sendMessage(userId,
                            `⏰ *Swing Max-Hold Partial*\n${holding.symbol}: ${holdDays}d | +${(changePercent * 100).toFixed(2)}% | Selling 50%, trailing the rest`
                        );
                    } else {
                        reason = `Swing max-hold: ${holdDays}d held (limit ${exitProfile === 'wide' ? 14 : 7}d) — closing to redeploy capital [gain: +${(changePercent * 100).toFixed(2)}%]`;
                        logger.info('[SwingExit] Max-hold full exit', { userId, symbol: holding.symbol, holdDays, gainPct: (changePercent * 100).toFixed(2) });
                        pendingAlert = () => alertService.sendMessage(userId,
                            `⏰ *Swing Max-Hold Exit*\n${holding.symbol}: held ${holdDays} days | +${(changePercent * 100).toFixed(2)}% | Releasing capital for new signals`
                        );
                    }
                }

                // ── Slow Mover Eject (5+ days, gain < 2%) ──────────────────────────────
                // Tightened from 10d/<3% → 5d/<2%: USB held 18 days for +1% — dead money.
                // Exit earlier and redeploy into this week's high-conviction candidates.
                // 'wide' exit profile: hard time cap ~20 trading days (672h), win or lose —
                // the replay's horizon. (Standard has no cap; its max-hold handles winners.)
                else if (exitProfile === 'wide' && holdAgeHrs >= 672) {
                    shouldSell = true;
                    const holdDays = Math.round(holdAgeHrs / 24);
                    reason = `Swing time cap: ${holdDays}d held (wide exit profile limit 28d) [gain: ${(changePercent * 100).toFixed(2)}%]`;
                    logger.info('[SwingExit] Wide-profile time cap', { userId, symbol: holding.symbol, holdDays, gainPct: (changePercent * 100).toFixed(2) });
                }

                // Slow-mover exit is off for the 'wide' profile (the replay found it slightly hurts).
                else if (exitProfile !== 'wide' && !tooNew && holdAgeHrs >= 120 && changePercent >= 0 && changePercent < 0.02) {
                    shouldSell = true;
                    const holdDays = Math.round(holdAgeHrs / 24);
                    reason = `Slow mover: ${holdDays}d held with only +${(changePercent * 100).toFixed(2)}% — deploying capital to stronger signals`;
                    logger.info('[SwingExit] Slow mover ejected', { userId, symbol: holding.symbol, holdDays, gainPct: (changePercent * 100).toFixed(2) });
                    pendingAlert = () => alertService.sendMessage(userId, `🐌 *Slow Mover Exit*\n${holding.symbol}: ${holdDays}d stall at +${(changePercent * 100).toFixed(2)}% — capital redeployed`);
                }

                // ── Pre-Earnings Exit ──────────────────────────────────────────────────
                // If a holding was entered as a pre-earnings setup (5-15 days before earnings)
                // and earnings are now ≤ 1 day away, sell to lock in the run-up before the event.
                // Only fires when in profit (≥ 2%) — avoids crystallising losses on bad setups.
                if (!shouldSell) {
                    try {
                        const daysLeft = await getDaysToEarnings(holding.symbol);
                        if (daysLeft !== null && daysLeft >= 0 && daysLeft <= 1 && changePercent >= 0.02) {
                            shouldSell = true;
                            reason = `Pre-earnings exit: ${daysLeft}d to earnings — locking in +${(changePercent * 100).toFixed(2)}% run-up`;
                            logger.info('[EarningsSetup] Pre-earnings exit triggered', {
                                userId, symbol: holding.symbol,
                                daysToEarnings: daysLeft, gainPct: (changePercent * 100).toFixed(2)
                            });
                            pendingAlert = () => alertService.sendMessage(userId,
                                `📅 *Pre-Earnings Exit*\n${holding.symbol}: earnings in ${daysLeft}d — sold at +${(changePercent * 100).toFixed(2)}% to avoid event risk`
                            );
                        }
                    } catch (_earningsCheckErr) { /* non-critical — skip */ }
                }

                if (shouldSell && sellQuantity > 0 && !isMarketOpen()) {
                    // 2026-10-12: this function also runs 4-9:30 AM / 4-8 PM ET via
                    // extendedHoursTradingService. A regular-session sell from there first
                    // cancels the resting stop, then the order is rejected (the canceled stop
                    // sits in pending_cancel and still holds the shares until the session
                    // opens). kmadined CAKE: 6 such attempts 03:03-05:55 CT, and the failed
                    // attempts then burned the day's idempotency key so the exit stayed
                    // blocked all through regular hours. Defer to the first regular-hours
                    // cycle — nothing executes before 9:30 anyway, and the stop stays armed.
                    logger.info('[SwingExit] Exit deferred to regular hours (market closed)', {
                        userId, symbol: holding.symbol, reason
                    });
                    continue;
                }

                if (shouldSell && sellQuantity > 0) {
                    // Captured BEFORE the broker-qty guard below can touch sellQuantity — tells
                    // that guard whether this was a "sell everything" exit (stop-loss, trailing
                    // stop, take-profit, etc.) as opposed to a deliberate partial sell.
                    const intendedFullExit = parseFloat(sellQuantity) >= parseFloat(holding.quantity);

                    // ── Alpaca long-position guard ──────────────────────────────────────
                    // Before placing a sell order in Alpaca, verify we actually hold a long
                    // position there. If the DB says we own it but Alpaca doesn't, selling
                    // would create an unintended short. Instead, clean up the stale DB record.
                    if (process.env.BROKER === 'alpaca' || process.env.DATA_PROVIDER === 'alpaca') {
                        // Live Alpaca position check — if not long in broker, don't sell (would create short).
                        // This is the sole source of truth for "already exited," including the case a prior
                        // cycle fully sold and _exitPending got wiped by a restart (alpacaQty will read 0).
                        // A trade-history heuristic ("any SELL in the last N hours ⇒ fully exited") used to
                        // run before this and delete the holding outright — but a PARTIAL exit also leaves a
                        // recent SELL row, so it deleted still-open positions out from under a live Alpaca
                        // position (confirmed cause of the BJ shadow-position incident, 2026-08-01/02: a
                        // partial exit at 11:05 left a SELL row, a full-exit attempt at 11:45 hit that
                        // heuristic and deleted the DB holding while 3 shares still sat live on Alpaca).
                        try {
                            const brokerPositions = await brokerService.getPositions(userId);
                            const alpacaPos = brokerPositions.find(p => p.symbol.toUpperCase() === holding.symbol.toUpperCase());
                            const alpacaQty = parseFloat(alpacaPos?.qty ?? 0);

                            if (alpacaQty < 0) {
                                // Already short — a previous sell accidentally shorted it. Never sell deeper.
                                logger.warn('[AlpacaGuard] Position is SHORT in Alpaca — blocking sell to prevent deeper short', {
                                    userId, symbol: holding.symbol, alpacaQty
                                });
                                try { await holdingsDb.deleteHolding(userId, holding.symbol); } catch (_) {}
                                _exitPending.set(sellKey, Date.now() + 2 * 3600_000);
                                continue;
                            }

                            if (!alpacaPos || alpacaQty === 0) {
                                logger.warn('[AlpacaGuard] No long position in Alpaca — removing stale DB holding', {
                                    userId, symbol: holding.symbol,
                                    dbQty: holding.quantity,
                                    alpacaQty: alpacaPos?.qty ?? 'not found'
                                });
                                try { await holdingsDb.deleteHolding(userId, holding.symbol); } catch (_) {}
                                _exitPending.set(sellKey, Date.now() + 2 * 3600_000);
                                continue;
                            }

                            // Cap sell quantity to what Alpaca actually holds (prevents over-selling fractionals)
                            if (alpacaQty < sellQuantity) {
                                logger.warn('[AlpacaGuard] Capping sell qty to Alpaca position', {
                                    userId, symbol: holding.symbol, requested: sellQuantity, actual: alpacaQty
                                });
                                sellQuantity = alpacaQty;
                            } else if (intendedFullExit && alpacaQty > sellQuantity) {
                                // Full-exit intent but Alpaca's live qty is LARGER than our stored
                                // holding.quantity. trades/holdings.quantity are NUMERIC(18,8) while
                                // Alpaca fills fractional buys with 9-decimal precision — the 9th
                                // digit silently truncates on write, so a "sell everything" order
                                // built from our own stored qty always undersold by up to ~5e-9
                                // shares, leaving a permanent near-zero dust position behind.
                                // Confirmed on AZO/PNC (kmadined account), both off by exactly
                                // 0.000000003 shares from this exact truncation (2026-08-23).
                                // Sync exactly to Alpaca's live qty instead of only capping downward.
                                logger.info('[AlpacaGuard] Syncing full-exit qty to Alpaca (avoids fractional dust)', {
                                    userId, symbol: holding.symbol, dbQty: sellQuantity, alpacaQty
                                });
                                sellQuantity = alpacaQty;
                            }
                        } catch (guardErr) {
                            // Positions check failed — skip this sell to be safe (never sell blind)
                            logger.warn('[AlpacaGuard] Could not verify Alpaca position — skipping sell', {
                                userId, symbol: holding.symbol, error: guardErr.message
                            });
                            continue;
                        }
                    }

                    _sellInProgress.add(sellKey);

                    // Set exit-pending BEFORE attempting the sell so the next bot cycle
                    // won't re-trigger even if the sell order fails (broker error, 429, etc.).
                    // Initial 30-min TTL on failure; extended to 2h after confirmed fill.
                    _exitPending.set(sellKey, Date.now() + 1800_000);

                    try {
                        logger.trade('SELL', holding.symbol, sellQuantity, currentPrice, { reason });

                        // Fire the deferred notification now — sell is about to execute.
                        // Doing it here (not at signal-detection time) ensures it fires
                        // exactly once even when retries occur. Not awaited — the actual
                        // sell order below must never wait on a Telegram round-trip.
                        if (pendingAlert) { pendingAlert().catch(() => {}); }

                        const result = await brokerService.sellMarket(userId, holding.symbol, sellQuantity, { executedBy: 'AI_BOT', reason });

                        // Use the REAL filled quantity, not the requested one — brokerService
                        // places a limit order and waits up to 15s; a slow-filling order can be
                        // fully unfilled, partially filled, or fill later at a different price
                        // than known here (found 2026-09-17: brokerService itself computed the
                        // correct filled quantity but then recorded the requested one regardless
                        // — fixed there too, this mirrors it on the calling side).
                        const actualSellQty = result.filledQty ?? 0;

                        if (actualSellQty <= 0) {
                            // Nothing actually sold yet — the limit order is still resting at the
                            // broker. Don't touch holdings, don't send a "sold" alert, don't mark
                            // partial-profit-taken (moved here from decision time for exactly this
                            // reason). Leave _exitPending at its 30-min default (already set above)
                            // rather than extending it — the position isn't confirmed exited, and a
                            // shorter retry window lets the next cycle's own pre-sell order-cancel
                            // step (sellMarket cancels any resting order for the symbol before
                            // placing a new one) reasonably re-attempt. The existing SHADOW/PHANTOM/
                            // exit reconciliation will pick up the real fill accurately whenever it
                            // lands, the same way it already does for extended-hours entries.
                            logger.warn('[ExitCleanup] Sell order did not fill within the wait window — leaving holding as-is for reconciliation to catch the real fill', {
                                userId, symbol: holding.symbol, requestedQty: sellQuantity, orderId: result.orderId, status: result.status
                            });
                            continue; // the enclosing try's `finally` (below) already clears _sellInProgress
                        }

                        // Real outcome may differ from intent (partial fill) — recompute against
                        // what actually sold, not what was requested.
                        const actualIsFullExit = actualSellQty >= holding.quantity;
                        const exitPrice  = result.filledAvgPrice || currentPrice;
                        const profitLoss = (exitPrice - purchasePrice) * actualSellQty;
                        const pnlPercent = purchasePrice > 0 ? ((exitPrice - purchasePrice) / purchasePrice) * 100 : 0;

                        // Only now that the sell has actually happened for real — see the removed
                        // eager call at decision time above for why this moved.
                        //
                        // Covers BOTH partial-exit reasons, not just the 50% one — both the
                        // mainPartial (50%) and earlyPartial (25%) branches above guard on the
                        // SAME shared `!holding.partial_profit_taken` flag, so either one firing
                        // must set it or the other stays able to re-trigger forever. Found
                        // 2026-09-17 live on Parvataneni's NAT: the earlyPartial branch's reason
                        // ("Early partial take-profit at...") never matched this check at all (a
                        // pre-existing gap, not something introduced by moving this call earlier
                        // tonight — the ORIGINAL code never set this flag from the earlyPartial
                        // branch either) — a real 2-share sale filled cleanly at market open, but
                        // the flag stayed false, so the exact same decision re-fired every cycle
                        // all day, blocked each time by the idempotency guard (the day-scoped key
                        // was already claimed by the first real fill) and firing a misleading
                        // "Trade Executed" alert on every single blocked retry (14 by the time
                        // this was caught) despite nothing actually selling after the first one.
                        if (reason.startsWith('Partial take-profit at') || reason.startsWith('Early partial take-profit at')) {
                            await holdingsDb.markPartialProfitTaken(userId, holding.symbol, true);
                        }

                        // Extend exit-pending to 2h now that the sell is confirmed.
                        _exitPending.set(sellKey, Date.now() + (actualIsFullExit ? 2 * 3600_000 : 1800_000));

                        // For full exits, immediately remove the holding from DB so the
                        // next call to getUserHoldings doesn't return a stale record.
                        if (actualIsFullExit) {
                            try { await holdingsDb.deleteHolding(userId, holding.symbol); } catch (_delErr) {
                                logger.warn('[ExitCleanup] Failed to delete holding from DB', { userId, symbol: holding.symbol });
                            }
                        }

                        // Invalidate the cached holdings line so the trade-executed
                        // alert shows the updated (post-sell) portfolio.
                        if (typeof alertService.invalidateHoldingsCache === 'function') {
                            alertService.invalidateHoldingsCache(userId);
                        }

                        await performanceService.recordTradePerformance(userId, {
                            action: 'SELL', symbol: holding.symbol, quantity: actualSellQty,
                            price: exitPrice, profit_loss: profitLoss, fees: result.commission || 0
                        });

                        let aiReasoning = reason;
                        if (holding.scoringLog && Array.isArray(holding.scoringLog) && holding.scoringLog.length > 0) {
                            aiReasoning += '\n' + holding.scoringLog.slice(0, 8).join('\n');
                        }

                        if (actualSellQty < sellQuantity) {
                            aiReasoning += `\n(Partial fill: ${actualSellQty}/${sellQuantity} shares — remainder still resting at the broker)`;
                        }

                        alertService.alertTradeExecuted(userId, 'SELL', holding.symbol, actualSellQty, exitPrice, holding.aiScore || '', aiReasoning).catch(() => {});

                        const sellSlippage = exitPrice - currentPrice; // positive = worse fill
                        // Classify the exit into a clean category for hypothesis analytics
                        const _exitCategory = reason.startsWith('Stop-loss')            ? 'stop_loss'
                            : reason.startsWith('Trailing stop')                        ? 'trailing_stop'
                            : reason.startsWith('Partial take-profit')                  ? 'partial_take_profit'
                            : reason.startsWith('Early partial take-profit')            ? 'partial_take_profit'
                            : reason.startsWith('Take-profit')                          ? 'take_profit'
                            : reason.startsWith('Break-even')                           ? 'break_even'
                            : reason.startsWith('Pre-earnings')                         ? 'pre_earnings_exit'
                            : reason.startsWith('Swing max-hold partial')               ? 'max_hold_partial'
                    : reason.startsWith('Swing max-hold')                       ? 'max_hold_time'
                            : reason.startsWith('Slow mover')                           ? 'slow_mover'
                            : 'other';

                        // Determine outcome tag and exit-time DTE (best-effort, non-blocking)
                        const _outcome = pnlPercent > 0.5 ? 'win' : pnlPercent < -0.5 ? 'loss' : 'breakeven';
                        let _exitDte = null;
                        try { _exitDte = await getDaysToEarnings(holding.symbol); } catch (_) {}

                        // Richer win/loss attribution tag
                        const _winLossReason = _outcome === 'win'
                            ? (_exitCategory === 'take_profit'        ? 'target_hit'
                            : _exitCategory === 'trailing_stop'       ? 'trail_profit_taken'
                            : _exitCategory === 'partial_take_profit' ? 'partial_profit'
                            : _exitCategory === 'pre_earnings_exit'   ? 'earnings_exit_profit'
                            : 'held_to_win')
                            : _outcome === 'loss'
                            ? (_exitCategory === 'stop_loss'          ? 'stopped_out'
                            : _exitCategory === 'trailing_stop'       ? 'trail_reversed'
                            : _exitCategory === 'pre_earnings_exit'   ? 'earnings_exit_loss'
                            : _exitCategory === 'slow_mover'          ? 'opportunity_cost'
                            : _exitCategory === 'max_hold_time'       ? 'time_stop'
                            : 'closed_at_loss')
                            : 'flat_exit';

                        await tradeIntelligenceService.closeLatestOpenExecution(userId, {
                            botType: 'stock', symbol: holding.symbol, exitPrice, pnl: profitLoss, pnlPercent,
                            outcome: _outcome,
                            metadata: {
                                reason, exitReason: _exitCategory, winLossReason: _winLossReason,
                                sellQuantity: actualSellQty, requestedSellQuantity: sellQuantity, purchasePrice,
                                exitRegime: exitThresholds.regime,
                                signalPrice: currentPrice,
                                daysToEarningsAtExit: _exitDte,
                                slippage: Number(sellSlippage.toFixed(4)),
                                slippagePct: currentPrice > 0 ? Number((sellSlippage / currentPrice * 100).toFixed(4)) : 0
                            }
                        });

                        // After a hard stop-loss, blacklist the symbol for up to 5 trading days —
                        // shortened by the reasoned re-entry check above once price recovers
                        // meaningfully. Exit price is encoded in `reason` (parsed back out by
                        // that check) rather than a new column — keeps this a same-shape,
                        // backward-compatible change to an existing generic table.
                        // Time-based exits get the same cooldown (2026-11-04): BJ was sold at
                        // max-hold "to redeploy capital" and re-bought 7 minutes later at the
                        // same price because it still scored 98 (same on 10-28 after a slow-mover
                        // exit). Re-entry now needs the same proof: 2+ days and 5%+ above the exit.
                        const isTimeExit = _exitCategory === 'max_hold_time' || _exitCategory === 'slow_mover';
                        if (isHardStop || isTimeExit) {
                            try {
                                await query(
                                    `INSERT INTO asset_blacklist (symbol, reason, added_by, expires_at)
                                     VALUES ($1, $2, 'ai_bot_stop_loss', NOW() + INTERVAL '5 days')
                                     ON CONFLICT (symbol) DO UPDATE
                                       SET reason = EXCLUDED.reason,
                                           expires_at = GREATEST(EXCLUDED.expires_at, asset_blacklist.expires_at)`,
                                    [`COOLDOWN_${userId}_${holding.symbol}`, `${isHardStop ? 'Stop-loss' : 'Time-exit'} cooldown for ${holding.symbol} (exit: ${(pnlPercent).toFixed(1)}% @ $${exitPrice.toFixed(2)})`]
                                );
                                logger.info('[StopCooldown] Up-to-5-day re-entry cooldown set (reasoned early-exit possible)', { userId, symbol: holding.symbol, exitPrice, exitCategory: _exitCategory });
                            } catch (cooldownErr) {
                                logger.warn('[StopCooldown] Failed to insert cooldown', { error: cooldownErr.message });
                            }
                        }
                    } catch (sellErr) {
                        // Broker says the position doesn't exist (already closed at broker level
                        // but our DB is stale). Remove the ghost holding immediately so the
                        // next cycle doesn't attempt another sell + extend exit-pending to 2h.
                        // "Insufficient shares. You have X…" is OUR DB's message, raised after the broker may already
                        // have filled the sell — deleting the holding there loses the trade record (ABBV 2026-11-16).
                        // Leave it to the reconciler, which records the broker-side exit properly.
                        const ownDbCheck = /^Insufficient shares\. You have/.test(sellErr.message);
                        if (!ownDbCheck && /don.t own|you don.*own|insufficient.*(qty|shares|quantity)|position.*not.*found|no.*position|already.*closed/i.test(sellErr.message)) {
                            logger.warn('[SellFail] Broker position not found — removing stale DB record', { userId, symbol: holding.symbol, error: sellErr.message });
                            try { await holdingsDb.deleteHolding(userId, holding.symbol); } catch (_) {}
                            _exitPending.set(sellKey, Date.now() + 2 * 3600_000);
                        } else {
                            logger.error('[SellFail] Sell order failed — exit suppressed for 30 min', { userId, symbol: holding.symbol, error: sellErr.message });
                        }
                    } finally {
                        _sellInProgress.delete(sellKey);
                    }
                }

            } catch (error) {
                _sellInProgress.delete(sellKey);
                logger.error('Error managing position', { userId, symbol: holding.symbol, error: error.message });
            }
          } // end dummy _once wrapper — preserves `continue` semantics from the original for-loop
        }
        for (let _i = 0; _i < holdings.length; _i += HOLDING_CONCURRENCY) {
            const _batch = holdings.slice(_i, _i + HOLDING_CONCURRENCY);
            await Promise.all(_batch.map((h) => _processOneHolding(h)));
        }
        
    } catch (error) {
        logger.error('Error managing positions', { userId, error: error.message });
    }
}

module.exports = {
    getDynamicTrailingStop,
    executeAutonomousTrading,
    scanMarketForOpportunities,
    analyzeStockWithAI,
    isMarketOpen,
    getUserRiskConfig,
    manageExistingPositions,
    getGateStats,
    getVixLevel,
    resetOracleCycleBudget,
    _reservePositionSlot, // also used by extendedHoursTradingService's entry loop
    PLANNED_LIQUIDATION_SQL, shouldSendBreakerAlert, // exported for tests (2026-11-30)
    UNSCORED_BONUSES,     // read by scoreComponentValidationService's weekly report
    SKIP_REASONS,
    SKIP_REASON_FAMILIES,
    getSkipReasonFamily
};

// Test-only exports — stripped from consideration in production because NODE_ENV !== 'test'
if (process.env.NODE_ENV === 'test') {
    module.exports._test = {
        checkMaxDrawdown, drawdownBlocksLiveBuys, rotateScanList, equalPositionSize,
        checkLossStreakBreaker,
        checkDailyLossLimit, checkWeeklyLossLimit, coreIntradayPnl,
        _sessionVolumeFraction,
        deriveStockSetupFamily,
        refreshSectorRotationCache,
        getSectorRotation: () => _sectorRotation,
        getSystemHealthMultiplier
    };
}
