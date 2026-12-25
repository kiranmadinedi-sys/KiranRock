/**
 * Liquidity gate for new swing / extended-hours buys (2026-12-25).
 *
 * Why: on 2026-12-16 a live account bought MDEV, an ETF trading ~$30k a day. The exit
 * limit then sat unfilled with no stop behind it. The old 0.5%-of-volume check in the
 * buy loop skipped itself when average volume was missing, and fractional buys never
 * reached it. Since July 8 of 499 buys were in names under $1M median daily dollar volume.
 *
 * Rule: median of (volume x close) over the last 20 daily bars in daily_bars (Polygon
 * consolidated volume) must be at least $1M. Fewer than 10 bars, or the table can't be
 * read: not allowed (fail closed).
 *
 * Rollout (owner rule: live changes only by approval): paper accounts are enforced now.
 * Live accounts run in shadow (log "would skip", buy goes ahead) until LIVE_ENFORCED is
 * turned on after the owner approves.
 */
const { query } = require('../config/database');
const { logger } = require('./logger');

const MIN_MEDIAN_DOLLAR_VOLUME = 1_000_000;
const LOOKBACK_BARS = 20;
const MIN_BARS = 10;
const LIVE_ENFORCED = process.env.LIQUIDITY_GATE_LIVE === '1';
const CACHE_MS = 6 * 60 * 60 * 1000;

const _cache = new Map(); // symbol -> { at, result }

/** Pure: decide from a list of daily dollar volumes (newest first or any order). */
function evaluate(dollarVolumes) {
    const vals = (dollarVolumes || []).map(Number).filter(v => Number.isFinite(v) && v >= 0);
    if (vals.length < MIN_BARS) {
        return { ok: false, reason: 'not_enough_history', bars: vals.length, medianDollarVol: null };
    }
    const s = [...vals].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    const median = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    return median >= MIN_MEDIAN_DOLLAR_VOLUME
        ? { ok: true, reason: null, bars: vals.length, medianDollarVol: median }
        : { ok: false, reason: 'low_dollar_volume', bars: vals.length, medianDollarVol: median };
}

async function checkSymbol(symbol) {
    const sym = String(symbol || '').toUpperCase();
    const hit = _cache.get(sym);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.result;
    let result;
    try {
        const r = await query(
            `SELECT volume * close AS dv FROM daily_bars
             WHERE symbol = $1 AND timestamp > NOW() - INTERVAL '60 days'
             ORDER BY timestamp DESC LIMIT $2`, [sym, LOOKBACK_BARS]);
        result = evaluate(r.rows.map(x => x.dv));
    } catch (err) {
        // Not cached: a DB blip should not block the symbol for 6 hours.
        return { ok: false, reason: 'data_unavailable', bars: 0, medianDollarVol: null, err: err.message };
    }
    _cache.set(sym, { at: Date.now(), result });
    return result;
}

/**
 * @param {object} p  { userId, symbol, isLive, source }
 * @returns {{ allow: boolean, enforced: boolean, ok: boolean, reason: string|null, medianDollarVol: number|null, bars: number }}
 */
async function checkBuy({ userId, symbol, isLive, source = 'swing' }) {
    const res = await checkSymbol(symbol);
    const enforced = !isLive || LIVE_ENFORCED;
    if (res.ok) return { ...res, allow: true, enforced };
    const fields = {
        userId, symbol, source, reason: res.reason, bars: res.bars,
        medianDollarVol: res.medianDollarVol != null ? Math.round(res.medianDollarVol) : null,
        minimum: MIN_MEDIAN_DOLLAR_VOLUME,
    };
    if (enforced) {
        logger.info('[LiquidityGate] Skipping buy — stock trades too little to exit safely', fields);
        return { ...res, allow: false, enforced };
    }
    logger.info('[LiquidityGate] SHADOW (live account) — would skip; buy allowed until owner approves', fields);
    return { ...res, allow: true, enforced };
}

module.exports = { checkBuy, evaluate, MIN_MEDIAN_DOLLAR_VOLUME, _cache };
