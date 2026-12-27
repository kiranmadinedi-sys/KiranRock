/**
 * Precomputed Universe Service
 *
 * Reads from `daily_universe_analysis` (written by nightlyUniverseScanService)
 * and returns pre-scored candidates for the market-hours scan.
 *
 * Contract:
 *   - isAvailable()   → true if ≥10 pre-screened records exist within the last 4 days
 *   - loadCandidates() → top N records from the most recent scan date (last 4 days)
 *
 * Using "most recent within 4 days" rather than "today" means:
 *   - Thursday evening scan (stored as 2026-05-29) is used by Friday's (2026-05-30) bot
 *   - Friday's scan is used by Monday's bot (covers the weekend gap)
 *
 * The returned objects are compatible with the stock metadata format expected
 * by scanMarketForOpportunities() — symbol, marketCap, sector are all present.
 */

const { query } = require('../config/database');
const { logger } = require('../utils/logger');

/**
 * Scan date the trading bot should use — isAvailable() and loadCandidates().
 * Thursday evening scan (stored 2026-05-29) is found by Friday's (2026-05-30) bot.
 * Friday scan is found by Monday's bot (covers the weekend gap).
 *
 * The latest WEEKDAY scan that is COMPLETE (rows >= 90% of that date's HERMES target, or
 * >= 900 rows when no target was recorded); only if none in the window is complete, the
 * latest weekday date with passed rows. Was simply MAX(analysis_date) with any passed row,
 * so whatever scan wrote most recently won — found 2026-10-11: weekend scans (769/770 rows,
 * launched by the EOD job and Sunday scout with no weekday check) and a 57-row Monday scan
 * started 00:04 ET would all have displaced Friday's complete 2,638-row scan as Monday's
 * candidate source. Same failure class as the partial morning rescans (2026-10-08). This
 * makes the loader immune to it regardless of what launches a scan.
 */
function buildLatestTradingScanDateSql(todayExpr = 'CURRENT_DATE') {
    return `(
    SELECT COALESCE(
        (SELECT d.analysis_date
           FROM (SELECT analysis_date,
                        COUNT(*) AS n,
                        COUNT(*) FILTER (WHERE passed_prescreen) AS p
                   FROM daily_universe_analysis
                  WHERE analysis_date >= ${todayExpr} - INTERVAL '4 days'
                    AND analysis_date <= ${todayExpr}
                    AND EXTRACT(ISODOW FROM analysis_date) BETWEEN 1 AND 5
                  GROUP BY analysis_date) d
           CROSS JOIN (SELECT MAX(target) AS ref
                         FROM (SELECT COUNT(*) FILTER (WHERE passed AND (tier != 1 OR tier IS NULL)) AS target
                                 FROM hermes_symbol_log
                                WHERE universe_date >= ${todayExpr} - INTERVAL '10 days'
                                  AND universe_date <= ${todayExpr}
                                GROUP BY universe_date) t) h
          WHERE d.p > 0
            -- Reference = the LARGEST daily HERMES target of the last 10 days (a full
            -- weekday universe, ~2,600), not the scan date's own target: a date's own
            -- universe can itself be partial — 2026-10-12's was mid-build (110 of 135) and
            -- weekend universes are ~770 — which made a 104-row scan look "complete".
            AND d.n >= 0.9 * COALESCE(NULLIF(h.ref, 0), 1000)
          ORDER BY d.analysis_date DESC
          LIMIT 1),
        (SELECT MAX(analysis_date)
           FROM daily_universe_analysis
          WHERE analysis_date >= ${todayExpr} - INTERVAL '4 days'
            AND analysis_date <= ${todayExpr}
            AND EXTRACT(ISODOW FROM analysis_date) BETWEEN 1 AND 5
            AND passed_prescreen = true)
    )
)`;
}
const LATEST_DATE_SQL = buildLatestTradingScanDateSql();

/**
 * Most recent date with ANY scan records — used by analytics (summary, exclusions, new tickers).
 * Shows digest/dashboard data even on nights when all tickers failed (e.g. rate-limit outage).
 */
const LATEST_SCAN_DATE_SQL = `(
    SELECT MAX(analysis_date)
    FROM   daily_universe_analysis
    WHERE  analysis_date >= CURRENT_DATE - INTERVAL '4 days'
      AND  analysis_date <= CURRENT_DATE
)`;

/**
 * Returns true if a recent pre-scored scan (within last 4 days) has at least `minCount` records.
 */
async function isAvailable(minCount = 10) {
    try {
        const res = await query(
            `SELECT COUNT(*) AS n
             FROM daily_universe_analysis
             WHERE analysis_date = ${LATEST_DATE_SQL}
               AND passed_prescreen = true`
        );
        return parseInt(res.rows[0]?.n || 0, 10) >= minCount;
    } catch {
        return false;
    }
}

/**
 * Load top pre-screened candidates from the most recent scan (within last 4 days).
 * Returns objects with at minimum: symbol, marketCap, sector.
 * Full overnight analysis is in the `_precomputed` key for optional downstream use.
 *
 * @param {object} opts
 * @param {number} opts.minScore  — minimum ai_score to include (default 85, matches bot minBuyScore)
 * @param {number} opts.limit     — max records to return (default 120)
 */
// Jump guard (2026-10-17): skip stocks that rose more than this on the scan day. Within the
// score ≥80 pool (59 scan days, Jul 15 – Oct 9), buying after a >5% up-day lagged the rest
// over the next 5 days in EVERY month: Jul −4.8pp, Aug −3.4pp, Sep −0.7pp, Oct −2.4pp
// (~4% of the pool). Unknown day change (older rows) is kept. Env-tunable; 0 disables.
const MAX_SCAN_DAY_JUMP_PCT = parseFloat(process.env.MAX_SCAN_DAY_JUMP_PCT ?? '5');
const JUMP_GUARD_SQL = MAX_SCAN_DAY_JUMP_PCT > 0
    ? `AND COALESCE((metadata->>'change')::float, 0) <= ${MAX_SCAN_DAY_JUMP_PCT}`
    : '';

/**
 * Dead-ticker guard (2026-11-17): drop symbols whose newest daily bar is more than
 * STALE_BAR_DAYS calendar days older than the scan date. Acquired/delisted stocks stay in
 * asset_universe (the sync only upserts active assets, never marks old ones inactive), so
 * the nightly scan kept scoring them on their last pre-deal bars. Found: ROKU (bought by
 * FOXA, closed 11-06) scored 100 on the 11-16 scan; all 3 accounts tried to buy at 9:01,
 * Alpaca rejected (asset inactive), and it held one of the 40 candidate slots all day.
 * Same pool also had KVUE, PRA, TBPH, NSA. A symbol with no bars at all is kept (unknown).
 */
const STALE_BAR_DAYS = parseInt(process.env.STALE_BAR_DAYS || '7', 10);
const STALE_GUARD_SQL = STALE_BAR_DAYS > 0
    ? `AND COALESCE((SELECT MAX(b.timestamp) FROM daily_bars b WHERE b.symbol = daily_universe_analysis.symbol),
                    'infinity'::timestamptz) >= daily_universe_analysis.analysis_date - INTERVAL '${STALE_BAR_DAYS} days'`
    : '';

/**
 * Hype-gap guard (2026-10-17): drop stocks that gapped up ≥5% at the open on ≥2.5× their
 * 20-day volume WITHOUT earnings news, on the scan day or the 4 trading days before.
 * 3-year study (Jun 2023 → Oct 2026, entry at the gap day's close): −8.25% vs the S&P
 * over 20 days (t −28.9, only 34% rose), −7% to −9% in every year — while earnings
 * gap-ups were about average (−1.3%). In the ≥80 pool such stocks were 0.8% of
 * candidates and averaged −1.62% per trade (23% winners). Complements the >5%
 * scan-day jump guard (catches gaps that faded intraday or happened days earlier).
 * Uses daily_bars (EOD ingestion) + news_archive. Never throws: on any error it keeps
 * every row. HYPE_GAP_GUARD=off disables it.
 */
async function _dropHypeGaps(rows, scanDate) {
    if ((process.env.HYPE_GAP_GUARD || 'on') === 'off' || !rows.length) return rows;
    try {
        const syms = [...new Set(rows.map(r => r.symbol))];
        const asOf = scanDate || new Date().toISOString().slice(0, 10);
        const b = await query(
            `SELECT symbol, (timestamp AT TIME ZONE 'America/New_York')::date::text AS d, open::float AS o, close::float AS c, volume::float AS v
             FROM daily_bars
             WHERE symbol = ANY($1) AND timestamp >= ($2::date - 45) AND timestamp < ($2::date + 1)
             ORDER BY symbol, timestamp`, [syms, asOf]);
        const bars = {};
        for (const x of b.rows) (bars[x.symbol] ||= []).push(x);
        const gaps = []; // { symbol, d, prevD }
        for (const [sym, list] of Object.entries(bars)) {
            for (let k = Math.max(21, list.length - 5); k < list.length; k++) {
                let av = 0; for (let j = k - 20; j < k; j++) av += list[j].v; av /= 20;
                const gap = (list[k].o / list[k - 1].c - 1) * 100;
                if (gap >= 5 && av > 0 && list[k].v / av >= 2.5) gaps.push({ symbol: sym, d: list[k].d, prevD: list[k - 1].d });
            }
        }
        if (!gaps.length) return rows;
        const n = await query(
            `SELECT DISTINCT symbols[1] AS s, (created_at AT TIME ZONE 'America/New_York')::date::text AS d
             FROM news_archive
             WHERE symbols && $1::text[] AND cardinality(symbols) <= 2
               AND created_at >= ($2::date - 50)
               AND headline ~* '(earnings|quarter|Q[1-4] |results|revenue|EPS|guidance|beats|misses)'`,
            [[...new Set(gaps.map(g => g.symbol))], asOf]);
        const earn = new Set(n.rows.map(r => r.s + '|' + r.d));
        const hype = new Set(gaps.filter(g => !earn.has(g.symbol + '|' + g.d) && !earn.has(g.symbol + '|' + g.prevD)).map(g => g.symbol));
        if (hype.size) logger.info('[HypeGapGuard] Dropped candidates with a no-earnings hype gap in the last 5 days', { scanDate: asOf, symbols: [...hype] });
        return rows.filter(r => !hype.has(r.symbol));
    } catch (err) {
        logger.warn('[HypeGapGuard] Check failed — keeping all candidates', { error: err.message });
        return rows;
    }
}

function _toCandidate(row, oversoldScore) {
    return {
        symbol:    row.symbol,
        marketCap: parseFloat(row.market_cap) || 2_000_000_000,
        sector:    row.sector || 'Unknown',
        // Tells the scan loop to skip passesQuickFilter — already applied overnight
        _preScreened: true,
        // overnight score kept for logging/analytics — live analyzeStockWithAI overwrites it
        _precomputedScore:  parseFloat(row.ai_score),
        _precomputedRec:    row.recommendation,
        _precomputedFamily: row.setup_family,
        ...(oversoldScore != null ? { _oversoldScore: oversoldScore } : {}),
    };
}

/**
 * rankBy 'oversold' (Phase 1 selection experiment, paper only — see
 * selectionExperimentService.js): same qualifying pool, but the `limit` kept are the
 * highest oversold scores rather than the highest AI scores. `onPool` receives the
 * whole pool (in the default AI-score order) so both orderings can be logged.
 */
async function loadCandidates({ minScore = 85, limit = 120, rankBy = 'score', onPool = null, removeLearned = false } = {}) {
    // removeLearned (paper accounts, utils/learnedScoreSwitch): judge and rank on the nightly score
    // without the SAGE + LOCAL_BRAIN points. Those points are at most ±9, so read 9 lower, recompute, refilter.
    const _ls = removeLearned ? require('../utils/learnedScoreSwitch') : null;
    const _floor = _ls ? minScore - _ls.MAX_LEARNED_POINTS : minScore;
    const _adj = (row, log) => _ls
        ? _ls.scoreWithout({ aiScore: parseFloat(row.ai_score), rawAiScore: row.raw_ai_score ?? undefined, scoringLog: log || [] })
        : parseFloat(row.ai_score);
    if (rankBy && rankBy !== 'score' && rankBy !== 'control') {
        const exp = require('./selectionExperimentService');
        const res = await query(
            `SELECT symbol, ai_score, recommendation, setup_family, sector, market_cap,
                    analysis_date::text AS scan_date, metadata->'scoringLog' AS scoring_log,
                    (metadata->>'rsi')::float AS rsi, (metadata->>'price')::float AS price,
                    (metadata->>'rawAiScore')::float AS raw_ai_score
             FROM daily_universe_analysis
             WHERE analysis_date = ${LATEST_DATE_SQL}
               AND passed_prescreen = true
               AND ai_score >= $1
               ${JUMP_GUARD_SQL}
               ${STALE_GUARD_SQL}
             ORDER BY ai_score DESC, md5(symbol || analysis_date::text) ASC`,
            [_floor]
        );
        const kept = (await _dropHypeGaps(res.rows, res.rows[0]?.scan_date))
            .filter(row => _adj(row, row.scoring_log) >= minScore);
        const pool = kept.map(row => ({
            row, symbol: row.symbol, scanDate: row.scan_date,
            aiScore: _adj(row, row.scoring_log), oversoldScore: exp.oversoldScore(row.scoring_log),
            steadyTrend: exp.isSteadyTrend({ scoringLog: row.scoring_log, rsi: row.rsi, price: row.price }),
            scoringLog: row.scoring_log, sector: row.sector || 'Unknown', rsi: row.rsi, price: row.price,
        }));
        if (onPool) {
            try { await onPool(pool); } catch (_) { /* logging must never block candidate loading */ }
        }
        // Same pool, different order (strategySettingsService method) — one shared
        // ordering function so the loader and the buy step can never disagree.
        const ordered = await exp.orderByMethod(pool, rankBy, {
            log: p => p.scoringLog, sector: p => p.sector, score: p => p.aiScore,
            rsi: p => p.rsi, price: p => p.price, symbol: p => p.symbol,
        }, { asOf: pool[0]?.scanDate });
        return ordered.slice(0, limit).map(p => _toCandidate(p.row, p.oversoldScore));
    }

    // Found 2026-09-27, investigating a "missed opportunity" alert: ORDER BY ai_score DESC
    // alone has no tie-breaker, so when many symbols hit the same score — 68 symbols tied
    // at the exact maximum of 100.00 on 2026-09-24, for a LIMIT of 40 — Postgres falls back
    // to physical row order, which is STABLE and REPEATABLE (verified: the same query run
    // twice returns identical rows in identical order). That isn't a quality signal, it's
    // an accident of insertion order, but it behaves exactly like one: the SAME subset of
    // tied-for-first candidates wins every single cycle that day (ORBS, DLXY, and SOAR all
    // hit exactly 100.00 on days they were never bought anywhere, alongside 25+ other
    // symbols equally deserving of one of the 40 slots that day). A hash of (symbol,
    // analysis_date) breaks ties fairly and — since it changes every day — rotates which
    // members of a tied cluster get in, rather than freezing the same winners and losers
    // in place indefinitely. This does not change who QUALIFIES (same WHERE clause, same
    // LIMIT, same cost) — only which of several equally-scored candidates a tie resolves to.
    const res = await query(
        `SELECT symbol, ai_score, recommendation, setup_family, sector, market_cap, metadata,
                analysis_date::text AS scan_date, md5(symbol || analysis_date::text) AS tie
         FROM daily_universe_analysis
         WHERE analysis_date = ${LATEST_DATE_SQL}
           AND passed_prescreen = true
           AND ai_score >= $1
           ${JUMP_GUARD_SQL}
           ${STALE_GUARD_SQL}
         ORDER BY ai_score DESC, md5(symbol || analysis_date::text) ASC
         ${_ls ? '' : 'LIMIT $2'}`,
        _ls ? [_floor] : [minScore, limit + 15]
    );

    let rows = res.rows;
    if (_ls) {
        // Re-rank on the score without the learned points (same hash tie-break as the SQL).
        rows = rows
            .map(row => ({ row, s: _adj({ ...row, raw_ai_score: row.metadata?.rawAiScore }, row.metadata?.scoringLog) }))
            .filter(x => x.s >= minScore)
            .sort((a, b) => (b.s - a.s) || (String(a.row.tie) < String(b.row.tie) ? -1 : String(a.row.tie) > String(b.row.tie) ? 1 : 0))
            .slice(0, limit + 15)
            .map(x => ({ ...x.row, ai_score: x.s }));
    }
    const kept = await _dropHypeGaps(rows, rows[0]?.scan_date);
    return kept.slice(0, limit).map(row => _toCandidate(row));
}

/**
 * Returns a summary of the most recent scan coverage (for the digest / dashboard).
 * Uses the most recent available date within the last 4 days.
 */
async function getDailyScanSummary() {
    try {
        const res = await query(
            `SELECT
                analysis_date,
                COUNT(*)                                              AS total_analyzed,
                COUNT(*) FILTER (WHERE passed_prescreen = true)      AS passed,
                COUNT(*) FILTER (WHERE passed_prescreen = false)     AS filtered,
                ROUND(AVG(ai_score)::numeric, 1)                     AS avg_score,
                MAX(ai_score)                                         AS max_score
             FROM daily_universe_analysis
             WHERE analysis_date = ${LATEST_SCAN_DATE_SQL}
             GROUP BY analysis_date`
        );
        return res.rows[0] || null;
    } catch {
        return null;
    }
}

/**
 * Groups exclusion reasons for today's filtered stocks into readable categories.
 * Helps spot systemic data gaps (e.g., "80% of stocks returned null — provider down").
 *
 * Found 2026-09-27: this text-pattern matching predates the 2026-09-26 skip-reason
 * taxonomy (SKIP_REASONS in enhancedAITradingBot.js) — none of the new exact codes
 * (WEINSTEIN_STAGE_4, RISK_FLAG_HARD_SKIP, NO_QUOTE_DATA, ...) match any of the old
 * patterns below, so every one of them fell into the generic 'error' bucket. That's
 * exactly what triggered a real "High error rate: 261 error failures" warning the
 * same night the taxonomy shipped — most of that 261 was ordinary Weinstein/risk-flag
 * filtering, not errors at all. Now prefers the new taxonomy's own exact code
 * (stored in metadata.skipCode since that fix) when present, falling back to the old
 * text patterns only for rows that predate it.
 *
 * @param {string} [date]  — YYYY-MM-DD, defaults to today ET
 * @returns {{ category: string, count: number }[]}
 */
async function getExclusionSummary(date) {
    try {
        // If no explicit date, use the most recent scan date (any records) within 4 days
        const dateExpr = date ? `$1::date` : LATEST_SCAN_DATE_SQL;
        const params = date ? [date] : [];
        const res = await query(
            `SELECT
                CASE
                    WHEN metadata->>'skipCode' IS NOT NULL
                        THEN metadata->>'skipCode'
                    -- 'BUY / score 65' starts with BUY (no leading space) — was falling to 'error'
                    WHEN exclusion_reason ILIKE '%STRONG BUY%' OR exclusion_reason ILIKE '% BUY%'
                         OR exclusion_reason ILIKE 'BUY%'
                        THEN 'score_borderline'
                    WHEN exclusion_reason ILIKE '%HOLD%' OR exclusion_reason ILIKE '%SELL%'
                        THEN 'weak_signal'
                    WHEN exclusion_reason ILIKE '%null%' OR exclusion_reason ILIKE '%returned null%'
                        THEN 'analysis_null'
                    WHEN exclusion_reason ILIKE '%rate limit%' OR exclusion_reason ILIKE '%timeout%'
                        THEN 'api_rate_limit'
                    WHEN exclusion_reason IS NOT NULL
                        THEN 'error'
                    ELSE 'other'
                END                      AS category,
                COUNT(*)::int            AS count
             FROM daily_universe_analysis
             WHERE analysis_date = ${dateExpr} AND passed_prescreen = false
             GROUP BY 1
             ORDER BY 2 DESC`,
            params
        );
        return res.rows;
    } catch {
        return [];
    }
}

/**
 * Detects IPOs or tickers appearing for the first time in daily_universe_analysis.
 * A ticker is "new" if it has no record in the past 14 days (excluding today).
 *
 * @returns {string[]} — array of new symbols found in today's scan
 */
async function getNewTickers() {
    try {
        const res = await query(
            `SELECT d.symbol
             FROM daily_universe_analysis d
             WHERE d.analysis_date = ${LATEST_SCAN_DATE_SQL}
               AND NOT EXISTS (
                   SELECT 1 FROM daily_universe_analysis h
                   WHERE h.symbol = d.symbol
                     AND h.analysis_date >= CURRENT_DATE - INTERVAL '14 days'
                     AND h.analysis_date <  ${LATEST_SCAN_DATE_SQL}
               )
             ORDER BY d.symbol`
        );
        return res.rows.map(r => r.symbol);
    } catch {
        return [];
    }
}

/**
 * Prescreen drift check — how many symbols that passed pre-screen over the lookback
 * WINDOW were actually bought (by any account), and what happened to the ones that have
 * since closed.
 *
 * Called weekly to validate that prescreen thresholds are still effective.
 * Low buy-conversion = threshold too strict or regime blocking entries.
 * Low win rate on closed trades = overnight scoring is stale / threshold needs raising.
 *
 * 2026-09-21: despite the name and the lookbackDays param, this measured a single day
 * (`analysis_date = CURRENT_DATE - $1`, an equality, not a range) exactly `lookbackDays`
 * ago — not an aggregate over the week. It also called a symbol "traded" only once it had
 * already CLOSED with a realized P&L, so any bought position still open (the normal state
 * for a multi-day swing trade) never counted as "traded" at all. Confirmed live 2026-09-21:
 * Sept 14 passed 717 symbols; 31 of those were genuinely bought by some account within the
 * following week (4.3%, not the reported 0.8%), and 14 of those 31 were still open when
 * this was checked — explaining most of the gap between "31 bought" and "6 closed-with-pnl".
 * Fixed to aggregate the whole window and to separate "was it bought" (the trades table,
 * the real conversion question) from "how did the ones that closed do" (win rate — a
 * different question, now reported alongside rather than conflated into one number).
 *
 * @param {number} [lookbackDays=7]
 * @returns {{ lookbackDays, prescreenCount, boughtCount, conversionRate, closedCount, avgPnl, winRate } | null}
 */
async function checkPrescreenDrift(lookbackDays = 7) {
    try {
        const res = await query(
            `WITH prescreened AS (
                SELECT DISTINCT symbol FROM daily_universe_analysis
                WHERE analysis_date BETWEEN CURRENT_DATE - $1::int AND CURRENT_DATE
                  AND passed_prescreen = true
             ),
             bought AS (
                SELECT DISTINCT symbol FROM trades
                WHERE action = 'BUY' AND status != 'VOIDED'
                  AND trade_date >= CURRENT_DATE - $1::int
                  AND symbol IN (SELECT symbol FROM prescreened)
             ),
             closed AS (
                SELECT symbol, pnl FROM trade_decision_journal
                WHERE bot_type = 'stock' AND decision_phase = 'CLOSED' AND pnl IS NOT NULL
                  AND created_at >= CURRENT_DATE - $1::int
                  AND symbol IN (SELECT symbol FROM bought)
             )
             SELECT
                (SELECT COUNT(*) FROM prescreened)                                          AS prescreen_count,
                (SELECT COUNT(*) FROM bought)                                                AS bought_count,
                (SELECT COUNT(DISTINCT symbol) FROM closed)                                  AS closed_count,
                (SELECT ROUND(AVG(pnl)::numeric, 2) FROM closed)                             AS avg_pnl,
                (SELECT ROUND(100.0 * COUNT(*) FILTER (WHERE pnl > 0) / NULLIF(COUNT(*), 0), 1) FROM closed) AS win_rate`,
            [lookbackDays]
        );
        const r = res.rows[0];
        if (!r) return null;
        const prescreenCount = parseInt(r.prescreen_count) || 0;
        const boughtCount    = parseInt(r.bought_count)    || 0;
        return {
            lookbackDays,
            prescreenCount,
            boughtCount,
            conversionRate: prescreenCount > 0
                ? Number(((boughtCount / prescreenCount) * 100).toFixed(1))
                : 0,
            closedCount: parseInt(r.closed_count) || 0,
            avgPnl:  parseFloat(r.avg_pnl)  || 0,
            winRate: parseFloat(r.win_rate)  || 0,
        };
    } catch {
        return null;
    }
}

/**
 * Look up full scan details for a specific symbol on a given date.
 * Powers the "why was AMD excluded?" operator query.
 *
 * @param {string} symbol
 * @param {string} [date]  — YYYY-MM-DD, defaults to today ET
 */
async function getSymbolScanRecord(symbol, date) {
    try {
        // With explicit date: look up that specific scan. Without: use most recent scan within 4 days.
        const dateExpr = date ? `$2::date` : LATEST_DATE_SQL;
        const params = date
            ? [symbol.toUpperCase().trim(), date]
            : [symbol.toUpperCase().trim()];
        const res = await query(
            `SELECT symbol, analysis_date, ai_score, recommendation, setup_family,
                    sector, market_cap, passed_prescreen, exclusion_reason,
                    created_at, updated_at
             FROM daily_universe_analysis
             WHERE symbol = $1 AND analysis_date = ${dateExpr}`,
            params
        );
        return res.rows[0] || null;
    } catch {
        return null;
    }
}

module.exports = {
    _dropHypeGaps,
    isAvailable,
    loadCandidates,
    getDailyScanSummary,
    getExclusionSummary,
    getNewTickers,
    checkPrescreenDrift,
    getSymbolScanRecord,
    buildLatestTradingScanDateSql, // exported for tests
};
