/**
 * Market Review Service
 *
 * Daily capture of the FULL scan universe (every ticker analyzed, not just the ones
 * the bot traded) into market_review_snapshots, with forward returns backfilled once
 * enough calendar time has passed. Purpose: compare the AI score/recommendation against
 * what the market actually did — independent of what the bot chose to trade — so scoring
 * changes can be justified with real outcome data instead of a single day's anecdote.
 *
 * Runs daily (see scheduleTelegramReport.js, 4:25 PM ET) — read-only/analytics, no effect
 * on trading logic.
 */

const { query } = require('../config/database');
const { logger } = require('../utils/logger');
const marketRegimeService = require('./marketRegimeService');

const etToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

/**
 * Capture one finished nightly scan into market_review_snapshots.
 *
 * Fixed 2026-12-05: this used to capture rows stamped with TODAY's date at 4:25 PM ET, but the
 * nightly scan for today starts at ~4:20 PM ET and runs until the next morning (alphabetical
 * order). So it captured only the first few minutes of tonight's scan: ~400-770 A-C stocks
 * while the scan ran ahead (Oct), and just 3-29 after the Nov clock change. Every score study
 * built on this table (weekly component validation, market study) was reading the A-C stocks.
 * Now it captures the latest scan that has FINISHED (analysis_date < today, ET), i.e. last
 * night's full scan.
 *
 * scanDate: which scan to capture (default: latest analysis_date before today ET).
 * tradeDay: the day trades from that scan happen (default: today) — sets was_traded and
 *           blocked_reason. Regime comes from the scan row; the live regime is the fallback.
 */
async function captureDailySnapshot({ scanDate = null, tradeDay = null, liveRegime = true } = {}) {
    const today = etToday();
    if (!scanDate) {
        const last = await query(`SELECT MAX(analysis_date)::text AS d FROM daily_universe_analysis WHERE analysis_date < $1::date`, [today]);
        scanDate = last.rows[0]?.d || null;
    }
    if (!scanDate) {
        logger.warn('[MarketReview] No finished scan found — skipping capture', { today });
        return { captured: 0 };
    }
    tradeDay = tradeDay || today;

    const scanRows = await query(`
        SELECT symbol, ai_score, recommendation, sector, setup_family, tier, regime, metadata->>'price' AS price
        FROM daily_universe_analysis
        WHERE analysis_date::date = $1::date
    `, [scanDate]);

    if (scanRows.rows.length === 0) {
        logger.warn('[MarketReview] No scan rows found — skipping capture', { scanDate });
        return { captured: 0 };
    }

    const tradedRes = await query(`SELECT DISTINCT symbol FROM trades WHERE trade_date::date = $1::date AND action = 'BUY'`, [tradeDay]);
    const tradedSymbols = new Set(tradedRes.rows.map(r => r.symbol));

    // Per-symbol gate rejections recorded live by the buy loop on the trade day.
    const rejectionRes = await query(`SELECT symbol, reason FROM trade_rejection_log WHERE rejection_date = $1::date`, [tradeDay]);
    const rejectionBySymbol = new Map(rejectionRes.rows.map(r => [r.symbol, r.reason]));

    let fallbackRegime = null;
    if (liveRegime) {
        try {
            const regimeData = await marketRegimeService.getMarketRegime();
            fallbackRegime = regimeData?.regimeType || regimeData?.regime || null;
        } catch (_regimeErr) {
            logger.warn('[MarketReview] Regime lookup failed — capturing without it', { error: _regimeErr.message });
        }
    }

    // Multi-row inserts (a full scan is ~3,000 rows).
    let captured = 0;
    const CHUNK = 500;
    for (let i = 0; i < scanRows.rows.length; i += CHUNK) {
        const chunk = scanRows.rows.slice(i, i + CHUNK);
        const values = [], params = [];
        chunk.forEach((row, j) => {
            const b = j * 11;
            values.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10},$${b + 11})`);
            params.push(scanDate, row.symbol, row.ai_score, row.recommendation, row.sector, row.setup_family, row.tier,
                row.regime || fallbackRegime, row.price != null ? parseFloat(row.price) : null,
                tradedSymbols.has(row.symbol), rejectionBySymbol.get(row.symbol) || null);
        });
        try {
            await query(`
                INSERT INTO market_review_snapshots
                    (scan_date, symbol, ai_score, recommendation, sector, setup_family, tier, regime, price_at_scan, was_traded, blocked_reason)
                VALUES ${values.join(',')}
                ON CONFLICT (scan_date, symbol) DO UPDATE SET
                    ai_score       = EXCLUDED.ai_score,
                    recommendation = EXCLUDED.recommendation,
                    regime         = EXCLUDED.regime,
                    was_traded     = EXCLUDED.was_traded,
                    blocked_reason = EXCLUDED.blocked_reason,
                    updated_at     = NOW()
            `, params);
            captured += chunk.length;
        } catch (err) {
            logger.warn('[MarketReview] Failed to capture snapshot chunk', { scanDate, from: i, error: err.message });
        }
    }

    logger.info('[MarketReview] Daily snapshot captured', { scanDate, tradeDay, captured, traded: tradedSymbols.size, regime: fallbackRegime });
    return { captured, scanDate };
}

/**
 * One-off / self-healing: capture every finished scan whose snapshot holds fewer than 80% of
 * its rows (all days the old 4:25 PM timing cut short). tradeDay = the next scan date (scans run
 * each trading day), or today for the latest one. Returns per-day counts.
 */
async function backfillMissedSnapshots() {
    const today = etToday();
    const res = await query(`
        SELECT a.d, a.n, COALESCE(s.n, 0) AS sn FROM
          (SELECT analysis_date::text AS d, COUNT(*) AS n FROM daily_universe_analysis WHERE analysis_date < $1::date GROUP BY 1) a
          LEFT JOIN (SELECT scan_date::date::text AS d, COUNT(*) AS n FROM market_review_snapshots GROUP BY 1) s ON s.d = a.d
        ORDER BY a.d`, [today]);
    const days = res.rows;
    const out = [];
    for (let i = 0; i < days.length; i++) {
        if (Number(days[i].sn) >= 0.8 * Number(days[i].n)) continue;
        const tradeDay = days[i + 1]?.d || today;
        const r = await captureDailySnapshot({ scanDate: days[i].d, tradeDay, liveRegime: false });
        out.push({ scanDate: days[i].d, before: Number(days[i].sn), captured: r.captured });
    }
    logger.info('[MarketReview] Missed-snapshot backfill complete', { days: out.length });
    return out;
}

// Forward returns are measured from base_close — the last daily close on or before
// scan_date — not from price_at_scan. Found 2026-10-06: price_at_scan is the quote the
// nightly analysis happened to see, and in a 3,000-row sample only 8% matched the scan
// day's close (23% were the PREVIOUS day's close, 64% neither, e.g. intraday/stale
// quotes). Forward bars start the day after scan_date, so part of the scan day's own move
// leaked into every "forward" return — it made DayChange look like the single strongest
// predictor in the score (t=+16) when on clean close-to-close returns it's negative.
// price_at_scan is kept as the record of what the scan saw. Rows with no base_close are
// (re)computed, which also rebuilt all pre-fix history.
let _baseCloseColumnReady = false;

async function backfillForwardReturns() {
    if (!_baseCloseColumnReady) {
        await query(`ALTER TABLE market_review_snapshots ADD COLUMN IF NOT EXISTS base_close NUMERIC`);
        _baseCloseColumnReady = true;
    }
    // The 21-day window stops rows that can never complete (delisted symbols, no bars)
    // from being re-picked forever — ORDER BY scan_date ASC + LIMIT would otherwise let
    // enough of them permanently starve newer rows.
    const pending = await query(`
        SELECT id, scan_date, symbol, price_at_scan, (scan_date <= CURRENT_DATE - 21) AS expired
        FROM market_review_snapshots
        WHERE scan_date < CURRENT_DATE
          AND price_at_scan IS NOT NULL
          AND (
                base_close IS NULL
             OR ((return_1d_pct IS NULL OR return_3d_pct IS NULL OR return_5d_pct IS NULL)
                 AND scan_date > CURRENT_DATE - 21)
          )
        ORDER BY scan_date ASC
        LIMIT 20000
    `);
    // 20000 (was 2000): ~1,700 new rows per scan day each need several passes as 1d/3d/5d
    // bars arrive, so 2000/run fell behind permanently — the newest rows never got a turn.
    // Each row is three small indexed queries (~1ms), so a full batch is seconds.

    let updated = 0;
    for (const row of pending.rows) {
        try {
            // Next up-to-5 distinct trading days' closes after scan_date — dedupes the
            // occasional double bar-per-day rows in daily_bars via DISTINCT ON.
            const bars = await query(`
                SELECT day, close FROM (
                    SELECT DISTINCT ON (timestamp::date) timestamp::date AS day, close
                    FROM daily_bars
                    WHERE symbol = $1 AND timestamp::date > $2::date
                    ORDER BY timestamp::date, timestamp DESC
                ) t
                ORDER BY day ASC
                LIMIT 5
            `, [row.symbol, row.scan_date]);

            // Last close on or before scan_date (a weekend/holiday-stamped scan used the
            // prior session's data, so that close is its true starting point).
            const baseRes = await query(`
                SELECT close FROM daily_bars
                WHERE symbol = $1 AND timestamp::date <= $2::date
                ORDER BY timestamp DESC LIMIT 1
            `, [row.symbol, row.scan_date]);
            const baseClose = baseRes.rows[0] ? parseFloat(baseRes.rows[0].close) : null;
            if (!(baseClose > 0)) {
                // No price history for this symbol. Retried within the 21-day window; after
                // that, base_close = 0 marks it unresolvable so it's never re-picked.
                if (row.expired) {
                    await query(`UPDATE market_review_snapshots SET base_close = 0, updated_at = NOW() WHERE id = $1`, [row.id]);
                }
                continue;
            }

            const closeAt = (idx) => bars.rows[idx] ? parseFloat(bars.rows[idx].close) : null;
            const pct = (c) => c != null
                ? Number((((c - baseClose) / baseClose) * 100).toFixed(3))
                : null;

            const c1 = closeAt(0), c3 = closeAt(2), c5 = closeAt(4);

            await query(`
                UPDATE market_review_snapshots
                SET close_1d = $1, return_1d_pct = $2,
                    close_3d = $3, return_3d_pct = $4,
                    close_5d = $5, return_5d_pct = $6,
                    base_close = $7,
                    updated_at = NOW()
                WHERE id = $8
            `, [c1, pct(c1), c3, pct(c3), c5, pct(c5), baseClose, row.id]);
            updated++;
        } catch (err) {
            logger.warn('[MarketReview] Backfill failed for row', { symbol: row.symbol, error: err.message });
        }
    }

    logger.info('[MarketReview] Forward-return backfill complete', { checked: pending.rows.length, updated });
    return { updated };
}

async function runDailyMarketReview() {
    const captureResult  = await captureDailySnapshot();
    const backfillResult = await backfillForwardReturns();
    return { ...captureResult, ...backfillResult };
}

module.exports = { captureDailySnapshot, backfillMissedSnapshots, backfillForwardReturns, runDailyMarketReview };
