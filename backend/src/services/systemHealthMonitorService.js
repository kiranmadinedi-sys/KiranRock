/**
 * System Health Monitor Service
 *
 * Runs inside the worker every 5 minutes during market hours (9:30 AM–4 PM ET).
 * Checks: worker heartbeat, HALT_ALL, SENTINEL, bot cycles, missing stops, reconciliation.
 * Auto-fixes: HALT_ALL, missing stops.
 * Sends Telegram alerts for any issues found or fixed — silent when healthy.
 *
 * Alert deduplication: same issue suppressed for 15 min to avoid Telegram spam.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const axios     = require('axios');
const { query } = require('../config/database');
const { logger } = require('../utils/logger');
// Was a local weekday+time-only reimplementation — never checked NYSE holidays.
// See utils/marketCalendar.js (found 2026-09-06, the eve of Labor Day 2026-09-07).
const { isMarketOpen } = require('../utils/marketCalendar');

const CHECK_MS        = 5  * 60 * 1000;   // every 5 min
const ALERT_COOLDOWN  = 15 * 60 * 1000;   // suppress duplicate alerts for 15 min

const KMADINED = 'ca632c53-8798-46f4-be94-29be0fede7f2';

let _interval  = null;
const _alerted = new Map(); // key → last-alerted timestamp

// ─── helpers ──────────────────────────────────────────────────────────────────

function etNow() {
    return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
}


function nowCDT() {
    return new Date().toLocaleString('en-US', {
        timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hour12: false
    });
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/** Deduplicated Telegram send — same key suppressed for `cooldownMs` (default ALERT_COOLDOWN). */
async function alert(key, message, userId = KMADINED, cooldownMs = ALERT_COOLDOWN) {
    const last = _alerted.get(key) || 0;
    if (Date.now() - last < cooldownMs) return; // still in cooldown
    _alerted.set(key, Date.now());
    try {
        const tg = require('./telegramAlertService');
        await tg.sendMessage(userId, message);
    } catch (e) {
        logger.error('[HealthMonitor] Telegram send failed', { error: e.message });
    }
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/** Clear a key so the next occurrence fires immediately (used after auto-fix). */
function clearCooldown(key) { _alerted.delete(key); }

// ─── Alpaca credentials ───────────────────────────────────────────────────────

async function getAlpacaClient(userId) {
    // Falls back to shared .env credentials when the user has no personal keys saved —
    // same resolution userDatabaseService.getUserAlpacaCredentials uses everywhere else.
    // The old version here read `users` directly with no fallback, so any env-fallback
    // account (e.g. the paper "user" login) would get a null key/secret and every check
    // below would silently fail for it.
    const userDb = require('./userDatabaseService');
    const creds  = await userDb.getUserAlpacaCredentials(userId);
    if (!creds.keyId || !creds.secretKey) throw new Error(`No Alpaca credentials available for ${userId}`);
    const base    = creds.isPaper === false
        ? 'https://api.alpaca.markets'
        : 'https://paper-api.alpaca.markets';
    const headers = {
        'APCA-API-KEY-ID':     creds.keyId,
        'APCA-API-SECRET-KEY': creds.secretKey
    };
    return { base, headers };
}

/**
 * Every user with real trading activity in the last 30 days — not just the one
 * hardcoded KMADINED account. Found 2026-08-17: the whole market-hours sweep below
 * (SENTINEL, missing-stop repair, phantom reconciliation, trailing-stop upgrades)
 * only ever ran for KMADINED, so every other account — including live account
 * anilboddu1, the same account behind the NET/TMUS/MELI naked-stop incident —
 * had zero automated protection.
 */
async function getActiveTradingUserIds() {
    try {
        const r = await query(`
            SELECT DISTINCT user_id FROM (
                SELECT user_id FROM order_audit_log WHERE created_at > NOW() - INTERVAL '30 days'
                UNION
                SELECT id::text AS user_id FROM users WHERE alpaca_key_id IS NOT NULL
                UNION
                SELECT user_id FROM holdings
            ) t
            WHERE user_id IS NOT NULL
        `);
        const ids = r.rows.map(row => row.user_id);
        return ids.length > 0 ? ids : [KMADINED];
    } catch (e) {
        logger.error('[HealthMonitor] Failed to resolve active trading users, falling back to KMADINED only', { error: e.message });
        return [KMADINED];
    }
}

// ─── Individual checks ────────────────────────────────────────────────────────

async function checkWorkerHeartbeat() {
    const r = await query(
        `SELECT heartbeat_at FROM worker_runtime_status ORDER BY heartbeat_at DESC LIMIT 1`
    );
    if (!r.rows[0]) return 'CRITICAL: worker_runtime_status is empty — worker never started';
    const age = (Date.now() - new Date(r.rows[0].heartbeat_at)) / 60000;
    if (age > 8) return `CRITICAL: Worker heartbeat is ${age.toFixed(1)} min old — process may be stalled`;
    return null;
}

async function checkAndClearHaltAll() {
    const r      = await query(`SELECT halt_all_reason FROM system_controls WHERE id=1`);
    const reason = r.rows[0]?.halt_all_reason;
    if (!reason) return { issue: null, fixed: null };

    // Auto-fix
    try {
        await query(`UPDATE system_controls SET halt_all_reason=NULL, halt_all_set_at=NULL WHERE id=1`);
        try {
            const redisSvc = require('./redisStateService');
            if (redisSvc?.clearHaltAll) await redisSvc.clearHaltAll();
        } catch (_) { /* Redis optional */ }
        return { issue: null, fixed: `HALT_ALL cleared (was: "${reason}")` };
    } catch (e) {
        return { issue: `CRITICAL: HALT_ALL active — "${reason}" (auto-clear failed: ${e.message})`, fixed: null };
    }
}

async function checkSentinel(userId) {
    try {
        const liveReadiness = require('./liveReadinessService');
        const res = await liveReadiness.checkLiveReadiness(userId);
        if (!res.ready) {
            const blockers = (res.blockers || []).join('; ');
            return `CRITICAL: SENTINEL blocked — ${blockers}`;
        }
        return null;
    } catch (e) {
        return null; // liveReadinessService unavailable is not a critical alert
    }
}

async function checkBotCycles(userId) {
    const r = await query(
        // Recent cycles only (2026-11-09): Parvataneni's last 3 rows were Oct 5 timeouts from
        // before its AI trading was switched off, so this alerted on month-old history forever.
        `SELECT success, message FROM ai_trading_logs
          WHERE user_id=$1 AND timestamp > NOW() - INTERVAL '30 minutes'
          ORDER BY timestamp DESC LIMIT 3`,
        [userId]
    );
    if (r.rows.length >= 3 && r.rows.every(row =>
        !row.success && (row.message || '').toLowerCase().includes('timed out')
    )) {
        return 'WARNING: Last 3 bot cycles timed out — bot may be stuck';
    }
    return null;
}

// userId:symbol → when this sweep first saw the position without a stop. Cleared as
// soon as a sweep sees it protected again.
const _noStopFirstSeen = new Map();
// A position must be stop-less on two consecutive 5-min sweeps before this check acts.
// Upper bound guards against a stale entry from long ago (e.g. across a market close).
const NO_STOP_CONFIRM_MAX_GAP_MS = 15 * 60 * 1000;

async function checkAndFixStops(userId) {
    const { base, headers } = await getAlpacaClient(userId);
    // Open orders via brokerService.getOpenOrders, not `status=open`: Alpaca's open
    // filter leaves out "held" bracket stop legs, so a bracket-protected position looked
    // naked here. It also throws on failure instead of returning [] (a failed fetch must
    // never read as "nothing is protected").
    const [posRes, openOrders] = await Promise.all([
        axios.get(`${base}/v2/positions`, { headers }),
        require('./brokerService').getOpenOrders(userId)
    ]);

    // ANY resting sell order commits the shares (a bracket take-profit limit leg, a
    // pending market sell) — a new stop would only be rejected, so it counts as covered.
    const protectedSyms = new Set(openOrders.filter(o => o.side === 'sell').map(o => o.symbol));
    // Crypto is excluded: it has no stop orders by design (the crypto process manages its
    // own exits, and Alpaca rejects a plain stop on crypto), so every crypto position looked
    // "unprotected" here and drew a rejected order + alert each sweep (seen 2026-10-12).
    // Core holdings carry no stop by design (coreHoldingsService) — never "fix" them.
    const coreSymbols = await require('./coreHoldingsService').getCoreSymbols(userId);
    const positions = posRes.data.filter(p => parseFloat(p.qty) > 0 && p.asset_class !== 'crypto' && !coreSymbols.has(String(p.symbol).toUpperCase()));

    // 2026-10-12: this check and the bot's StopRepair both manage the same stops. When
    // StopRepair was mid cancel→place (raising a stop), this saw "no stop" and placed
    // its own 7%-below-entry stop into the gap — which moved the stop DOWN and made
    // StopRepair's raise fail with a false CRITICAL (2026-10-09 GME 24.07→23.78,
    // kmadined BUG 46.52→44.98). Now: skip symbols StopRepair has marked as mid-swap,
    // and only act on a position that is still stop-less on the NEXT sweep too —
    // StopRepair runs every cycle and fixes a genuinely missing stop itself, so this is
    // the backstop for when it doesn't, not a competitor.
    const stopOrderLock = require('../utils/stopOrderLock');
    const now = Date.now();
    const heldSyms = new Set(positions.map(p => p.symbol));
    for (const key of _noStopFirstSeen.keys()) {
        const [uid, sym] = key.split(':');
        if (uid === userId && (!heldSyms.has(sym) || protectedSyms.has(sym))) _noStopFirstSeen.delete(key);
    }

    const noStop = [];
    for (const p of positions) {
        if (protectedSyms.has(p.symbol)) continue;
        if (stopOrderLock.isStopChangeInProgress(userId, p.symbol)) {
            logger.info('[HealthMonitor] No stop seen but StopRepair is mid-update — leaving it alone', { userId, symbol: p.symbol });
            continue;
        }
        const key = `${userId}:${p.symbol}`;
        const firstSeen = _noStopFirstSeen.get(key);
        if (!firstSeen || now - firstSeen > NO_STOP_CONFIRM_MAX_GAP_MS) {
            _noStopFirstSeen.set(key, now);
            logger.info('[HealthMonitor] No stop seen — will act if still missing next sweep', { userId, symbol: p.symbol });
            continue;
        }
        noStop.push(p);
    }

    if (noStop.length === 0) return { issue: null, fixed: null };

    const placed = [], failed = [];
    for (const pos of noStop) {
        _noStopFirstSeen.delete(`${userId}:${pos.symbol}`);
        const qty     = parseFloat(pos.qty);
        const entry   = parseFloat(pos.avg_entry_price);
        const current = parseFloat(pos.current_price);
        const plPct   = parseFloat(pos.unrealized_plpc);
        const isFrac  = qty !== Math.floor(qty);
        const tif     = isFrac ? 'day' : 'gtc';

        // Smarter stop level: profitable >3% → protect current gain (5% below current)
        //                     otherwise      → standard 7% below entry
        const stop = plPct > 0.03
            ? parseFloat((current * 0.95).toFixed(2))
            : parseFloat((entry   * 0.93).toFixed(2));

        try {
            // Re-verify position still exists before placing stop (prevents accidental shorts
            // when a position closes between the positions list fetch and order placement).
            let posStillOpen = false;
            try {
                const checkRes = await axios.get(`${base}/v2/positions/${pos.symbol}`, { headers });
                posStillOpen = checkRes.data && parseFloat(checkRes.data.qty) > 0;
            } catch (e404) {
                posStillOpen = false; // 404 = position closed
            }
            if (!posStillOpen) {
                logger.info('[HealthMonitor] Skipping stop placement — position already closed', { symbol: pos.symbol });
                continue;
            }
            const orderRes = await axios.post(`${base}/v2/orders`, {
                symbol: pos.symbol, qty: String(qty), side: 'sell',
                type: 'stop', stop_price: String(stop), time_in_force: tif
            }, { headers });
            // Safety: if Alpaca created a short order (position was flat), cancel immediately
            if (orderRes.data?.position_qty < 0 || orderRes.data?.side === 'sell_short') {
                logger.warn('[HealthMonitor] Cancelling accidental short order', { symbol: pos.symbol, orderId: orderRes.data?.id });
                try { await axios.delete(`${base}/v2/orders/${orderRes.data.id}`, { headers }); } catch (_) {}
                failed.push(`${pos.symbol} (position closed before stop could be placed — order cancelled)`);
            } else {
                const label = plPct > 0.03 ? `5% below current` : `7% below entry`;
                placed.push(`${pos.symbol} @ $${stop} [${tif}] (${label})`);
            }
            await sleep(300);
        } catch (e) {
            failed.push(`${pos.symbol} (${e.response?.data?.message || e.message})`);
        }
    }

    const fixedMsg = placed.length > 0 ? `Stops auto-placed: ${placed.join(', ')}` : null;
    const issueMsg = failed.length > 0 ? `Cannot place stops for: ${failed.join(', ')}` : null;
    return { issue: issueMsg, fixed: fixedMsg };
}

/**
 * Check G — Trailing stop upgrade.
 * For integer-share positions that are >5% in profit and have only a fixed stop,
 * cancel the fixed stop and place a native Alpaca trailing_stop (GTC).
 * For fractionals >5% profit, refresh the DAY stop to 5% below current price.
 */
async function upgradeTrailingStops(userId) {
    const { base, headers } = await getAlpacaClient(userId);
    // Same order source as checkAndFixStops (includes "held" bracket legs; throws on failure).
    const [posRes, openOrders] = await Promise.all([
        axios.get(`${base}/v2/positions`, { headers }),
        require('./brokerService').getOpenOrders(userId)
    ]);
    const stopOrderLock = require('../utils/stopOrderLock');

    // Build maps
    const fixedStopOrders   = {};  // symbol → { id, stopPrice }
    const trailStopSyms     = new Set();
    const bracketSyms       = new Set();  // shares committed to a bracket/OCO leg — leave alone
    for (const o of openOrders) {
        if (o.side !== 'sell') continue;
        // A "held" bracket leg is now visible here (it wasn't with status=open). Never
        // cancel a bracket's leg to swap in a trailing stop — before, these positions
        // simply got a 403 on the new order; skipping keeps that outcome minus the error.
        if (o.status === 'held' || (o.order_class && o.order_class !== 'simple')) {
            bracketSyms.add(o.symbol);
            continue;
        }
        if (o.type === 'trailing_stop') trailStopSyms.add(o.symbol);
        if (o.type === 'stop' || o.type === 'stop_limit') {
            fixedStopOrders[o.symbol] = { id: o.id, stopPrice: parseFloat(o.stop_price) };
        }
    }

    const coreSymbols = await require('./coreHoldingsService').getCoreSymbols(userId);
    const positions = posRes.data.filter(p => parseFloat(p.qty) > 0 && p.asset_class !== 'crypto' && !coreSymbols.has(String(p.symbol).toUpperCase())); // crypto + core: see checkAndFixStops
    const upgraded = [], failed = [];

    for (const pos of positions) {
        const qty     = parseFloat(pos.qty);
        const current = parseFloat(pos.current_price);
        const plPct   = parseFloat(pos.unrealized_plpc);
        const isFrac  = qty !== Math.floor(qty);

        // Only upgrade positions that are >5% profitable and not already trailing
        if (plPct <= 0.05 || trailStopSyms.has(pos.symbol) || bracketSyms.has(pos.symbol)) continue;
        // StopRepair is mid cancel→place on this symbol — don't swap underneath it.
        if (stopOrderLock.isStopChangeInProgress(userId, pos.symbol)) continue;

        const existingStop = fixedStopOrders[pos.symbol];

        if (!isFrac) {
            // Integer share: upgrade to native trailing_stop GTC
            const trailPct = plPct > 0.10 ? '3.0' : '5.0'; // tighter trail for big winners
            const newFloor = (current * (1 - parseFloat(trailPct) / 100)).toFixed(2);

            // Only upgrade if the trailing floor is above the current fixed stop (better protection)
            if (existingStop && parseFloat(newFloor) <= existingStop.stopPrice) continue;

            // Mark our own cancel→place so StopRepair doesn't fill the gap with a stop of its own.
            stopOrderLock.markStopChange(userId, pos.symbol, 60 * 1000);
            try {
                if (existingStop) {
                    await axios.delete(`${base}/v2/orders/${existingStop.id}`, { headers });
                    await sleep(200);
                }
                await axios.post(`${base}/v2/orders`, {
                    symbol: pos.symbol, qty: String(qty), side: 'sell',
                    type: 'trailing_stop', time_in_force: 'gtc',
                    trail_percent: trailPct
                }, { headers });
                upgraded.push(`${pos.symbol} → GTC trailing ${trailPct}% (floor ~$${newFloor}, +${(plPct*100).toFixed(1)}%)`);
                await sleep(300);
            } catch (e) {
                failed.push(`${pos.symbol}: ${e.response?.data?.message || e.message}`);
            } finally {
                stopOrderLock.clearStopChange(userId, pos.symbol);
            }
        } else {
            // Fractional: refresh DAY stop to 5% below current (tighter than 7%-below-entry)
            const newStop = parseFloat((current * 0.95).toFixed(2));
            if (existingStop && existingStop.stopPrice >= newStop) continue; // already tight enough

            stopOrderLock.markStopChange(userId, pos.symbol, 60 * 1000);
            try {
                if (existingStop) {
                    await axios.delete(`${base}/v2/orders/${existingStop.id}`, { headers });
                    await sleep(200);
                }
                await axios.post(`${base}/v2/orders`, {
                    symbol: pos.symbol, qty: String(qty), side: 'sell',
                    type: 'stop', time_in_force: 'day',
                    stop_price: String(newStop)
                }, { headers });
                upgraded.push(`${pos.symbol} → DAY stop $${newStop} (5% below current $${current.toFixed(2)}, +${(plPct*100).toFixed(1)}%)`);
                await sleep(300);
            } catch (e) {
                failed.push(`${pos.symbol}: ${e.response?.data?.message || e.message}`);
            } finally {
                stopOrderLock.clearStopChange(userId, pos.symbol);
            }
        }
    }

    if (upgraded.length === 0 && failed.length === 0) return null;
    const parts = [];
    if (upgraded.length > 0) parts.push(`Trailing stops upgraded: ${upgraded.join(', ')}`);
    if (failed.length > 0)   parts.push(`Failed upgrades: ${failed.join(', ')}`);
    return parts.join(' | ');
}

async function checkAndFixReconciliation(userId) {
    try {
        const reconcile = require('./positionReconciliationService');
        if (!reconcile?.reconcilePositions) return null;
        const res = await reconcile.reconcilePositions(userId, { trigger: 'HEALTH_MONITOR' });
        const phantoms = res?.phantoms?.length || 0;
        const shadows  = res?.shadows?.length  || 0;
        if (phantoms > 0 || shadows > 0) {
            return `Reconciliation fixed ${phantoms} phantom(s) + ${shadows} shadow(s)`;
        }
        return null;
    } catch (_) { return null; }
}

/**
 * Check H — Nightly scan completion. The scan window (4:15 PM–11 PM ET, see
 * enhancedAIScheduler.js) only checks itself WHILE the process is running — if the
 * desktop/process is down for all of it (confirmed 2026-07-14: restarted at 11:07 PM,
 * 7 min past the window's own cutoff), nothing ever notices the scan never finished.
 * This runs as an outside observer during the overnight/pre-market window (11 PM–9 AM
 * ET) and alerts once per day if the most recent scan never reached the same
 * completion threshold the scheduler itself uses.
 */
const SCAN_COMPLETE_THRESHOLD = 420; // keep in sync with enhancedAIScheduler.js

async function checkNightlyScanCompletion() {
    const et = etNow();
    const etHour = et.getHours();
    const overnightWindow = etHour >= 23 || etHour < 9;
    if (!overnightWindow) return null;

    try {
        // Was `AND ai_score IS NOT NULL` — a third, independent copy of the same bug
        // fixed 2026-08-27 in enhancedAIScheduler.js/nightlyUniverseScanService.js: a
        // symbol that fails permanently (delisted, no data) writes a row with a null
        // score that stays null forever, so a fully-complete scan with a handful of
        // permanent failures could never reach threshold by this count and always
        // false-alarms here. Confirmed live: Aug 26 scan genuinely completed (422 total
        // rows, 17 permanent failures unrelated to this restart), but this check still
        // fired "may have been interrupted" off the old ai_score-only count of 405.
        const { rows } = await query(
            `SELECT COUNT(*) AS cnt
             FROM daily_universe_analysis
             WHERE analysis_date = (
                 SELECT MAX(analysis_date)
                 FROM daily_universe_analysis
                 WHERE analysis_date >= CURRENT_DATE - INTERVAL '3 day'
                   AND analysis_date <= CURRENT_DATE
             )`
        );
        const scored = parseInt(rows[0]?.cnt ?? 0);
        if (scored < SCAN_COMPLETE_THRESHOLD) {
            return `WARNING: Last night's universe scan only reached ${scored}/${SCAN_COMPLETE_THRESHOLD}+ symbols attempted — may have been interrupted (desktop/process downtime?). Consider a manual resume before market open.`;
        }
        return null;
    } catch (e) {
        return null;
    }
}

/**
 * Check L — paid/keyed data services (2026-11-04). Gemini's prepaid credits ran out at
 * ~9 PM CT and nobody knew: every PULSE call fell back to local Ollama (~31s/stock) and
 * the nightly scan slowed from ~200 to ~85 stocks/hour, on track to finish mid-afternoon.
 * One tiny probe per service every 30 min, at any hour (the scan runs overnight), so a
 * billing/key/quota problem reaches Telegram within the half hour. Returns failure text
 * per service; transient network errors are not reported (the next probe retries).
 */
const SERVICE_PROBE_MS = 30 * 60 * 1000;
let _lastServiceProbe = 0;

function _serviceProblem(err) {
    const s = err.response?.status;
    if (!s) return null; // timeout / network blip — not a billing or key problem
    const msg = String(err.response?.data?.error?.message || err.response?.data?.error || err.response?.data?.message || '').slice(0, 160);
    if (s === 402) return `out of credits (402)${msg ? ` — ${msg}` : ''}`;
    if (s === 401 || s === 403) return `key rejected (${s})${msg ? ` — ${msg}` : ''}`;
    if (s === 429) return `rate/quota limit (429)${msg ? ` — ${msg}` : ''}`;
    if (s >= 500) return null;
    return `HTTP ${s}${msg ? ` — ${msg}` : ''}`;
}

async function checkExternalServices() {
    if (Date.now() - _lastServiceProbe < SERVICE_PROBE_MS) return [];
    _lastServiceProbe = Date.now();
    const probes = [];
    if (process.env.GEMINI_API_KEY) {
        const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
        probes.push(['Gemini (PULSE news AI)', () => axios.post(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`,
            { contents: [{ parts: [{ text: 'ok' }] }], generationConfig: { maxOutputTokens: 1 } }, { timeout: 20000 })]);
    }
    if (process.env.FINNHUB_KEY) {
        probes.push(['Finnhub (earnings/fundamentals)', () => axios.get('https://finnhub.io/api/v1/quote',
            { params: { symbol: 'SPY', token: process.env.FINNHUB_KEY }, timeout: 15000 })]);
    }
    if (process.env.ALPACA_KEY_ID) {
        probes.push(['Alpaca market data', () => axios.get('https://data.alpaca.markets/v2/stocks/SPY/bars/latest',
            { headers: { 'APCA-API-KEY-ID': process.env.ALPACA_KEY_ID, 'APCA-API-SECRET-KEY': process.env.ALPACA_SECRET_KEY }, timeout: 15000 })]);
    }
    if (process.env.FRED_API_KEY) {
        probes.push(['FRED (VIX/oil/gold)', () => axios.get('https://api.stlouisfed.org/fred/series/observations',
            { params: { series_id: 'VIXCLS', api_key: process.env.FRED_API_KEY, file_type: 'json', limit: 1, sort_order: 'desc' }, timeout: 15000 })]);
    }
    const problems = [];
    for (const [name, call] of probes) {
        try { await call(); } catch (err) {
            const p = _serviceProblem(err);
            if (p) problems.push({ name, problem: p });
        }
    }
    return problems;
}

/**
 * Check M — is the VIX reading live? (2026-12-10: no real VIX for 13 trading days, unnoticed.)
 * Returns a message, or null when live.
 */
async function checkLiveVix(getQuote = (s) => require('./dataProvider').getQuote(s)) {
    try {
        const q = await getQuote('^VIX');
        // A VIXY-moved estimate (2026-12-28) still reacts during the day, so it isn't the blind spot this warns about.
        if (!q?.delayed) return null;
        return `Live VIX is unavailable. The bot is using the last official close: *${q.price}* (${q.asOf}). A jump in fear during today's session won't be seen until tomorrow.`;
    } catch (_) {
        return 'VIX is unavailable from every source. The bot is assuming a neutral 20, so the rule that stops buying on high VIX cannot trigger.';
    }
}

/**
 * Check I — Regime blocking all new entries (CHOPPY/PANIC). This gate sits in
 * enhancedAITradingBot.js *before* any per-stock scanning happens, so it never reaches
 * alertNoOpportunities/alertEdgeGateBlocked — a choppy day was previously completely
 * silent to the user (confirmed 2026-07-14). Once-per-day informational note, not a
 * "critical" issue — this is the bot behaving correctly, just worth knowing about.
 */
async function checkRegimeBlocking(userId) {
    try {
        const r = await query(
            `SELECT message FROM ai_trading_logs
             WHERE user_id = $1 AND timestamp::date = CURRENT_DATE
             ORDER BY timestamp DESC LIMIT 1`,
            [userId]
        );
        const lastMsg = r.rows[0]?.message || '';
        if (/^Market choppy/.test(lastMsg) || /^Market in PANIC regime/.test(lastMsg)) {
            return lastMsg;
        }
        return null;
    } catch (e) {
        return null;
    }
}

// ─── Main cycle ───────────────────────────────────────────────────────────────

/**
 * Check J — DB connection pool saturation.
 * Fires during market hours if the pool has waiters, signalling the same
 * timeout storm that killed autonomous trading on Oct-2 at market open.
 */
function checkDbPool() {
    const { pool: dbPool } = require('../config/database');
    const waiting = dbPool.waitingCount ?? 0;
    const idle    = dbPool.idleCount    ?? dbPool.totalCount;
    const total   = dbPool.totalCount   ?? 0;
    if (waiting > 2) {
        return `WARNING: DB pool saturated — ${waiting} queries waiting, ${idle}/${total} connections idle. Autonomous trading may be stalling.`;
    }
    return null;
}

/**
 * Check K — Pre-market position reconciliation (9:15–9:25 AM ET, once per day).
 * Catches any drift that accumulated overnight before the first bot cycle fires.
 */
const _premarketReconcileDone = new Set();
async function maybeRunPremarketReconciliation(activeUserIds) {
    const et    = etNow();
    const hour  = et.getHours();
    const min   = et.getMinutes();
    const today = et.toDateString();
    // 9:15–9:25 AM ET window, once per calendar day
    if (!(hour === 9 && min >= 15 && min <= 25)) return null;
    if (_premarketReconcileDone.has(today)) return null;
    _premarketReconcileDone.add(today);

    const results = [];
    for (const uid of activeUserIds) {
        try {
            const reconcile = require('./positionReconciliationService');
            const res = await reconcile.reconcilePositions(uid, { trigger: 'PRE_MARKET' });
            const issues = (res?.phantoms?.length || 0) + (res?.shadows?.length || 0) + (res?.drifts?.length || 0);
            if (issues > 0) results.push(`user ${uid.slice(0,8)}: ${issues} issue(s) fixed`);
        } catch (e) {
            logger.error('[HealthMonitor] Pre-market reconciliation failed', { uid, error: e.message });
        }
    }
    logger.info('[HealthMonitor] Pre-market reconciliation complete', { fixed: results.length > 0 ? results : 'clean' });
    return results.length > 0 ? `Pre-market reconciliation fixed: ${results.join(', ')}` : null;
}

async function runHealthCheck() {
    try {
        const issues = [], fixes = [];

        // A — Worker heartbeat (always)
        const heartbeatIssue = await checkWorkerHeartbeat();
        if (heartbeatIssue) issues.push({ key: 'heartbeat', msg: heartbeatIssue });

        // B — HALT_ALL (always, auto-fix)
        const { issue: haltIssue, fixed: haltFixed } = await checkAndClearHaltAll();
        if (haltFixed) fixes.push({ msg: haltFixed, userId: KMADINED }); // system-wide, no single owner
        if (haltIssue) issues.push({ key: 'halt_all', msg: haltIssue });

        // H — Nightly scan completion (overnight/pre-market window only, self-gated).
        // Once-per-day dedup — this isn't an ongoing critical issue like the others,
        // just a single daily "did last night's scan finish" fact.
        const etDateStr = etNow().toDateString();
        const scanIssue = await checkNightlyScanCompletion();
        if (scanIssue) {
            await alert(`scan_incomplete_${etDateStr}`,
                `🌙 *KiranRock Nightly Scan* [${nowCDT()} CDT]\n\n${scanIssue}`,
                KMADINED, ONE_DAY_MS
            );
        }

        // L — Paid/keyed data services (any hour, self-throttled to every 30 min).
        // 6-hour dedup per service — a top-up or new key can take a while.
        for (const { name, problem } of await checkExternalServices()) {
            logger.warn('[HealthMonitor] External service problem', { service: name, problem });
            await alert(`service_${name}`,
                `💳 *KiranRock Service Alert* [${nowCDT()} CDT]\n\n*${name}*: ${problem}\n\nThe app falls back to slower or weaker data until this is fixed (top up credits / check the key).`,
                KMADINED, 6 * 60 * 60 * 1000
            );
        }

        // Market-hours-only checks — run for every active trading account (see
        // getActiveTradingUserIds above), not one hardcoded user. Each account's
        // checks are isolated in their own try/catch so one account's failure
        // (bad credentials, Alpaca error, etc.) can't skip the rest.
        if (isMarketOpen()) {
            const activeUserIds = await getActiveTradingUserIds();

            // M — live VIX missing (one note per day)
            const vixIssue = await checkLiveVix();
            if (vixIssue) await alert(`vix_not_live_${etDateStr}`, `📉 *KiranRock VIX* [${nowCDT()} CDT]\n\n${vixIssue}`, KMADINED, ONE_DAY_MS);

            // J — DB pool saturation check (system-wide, not per-user)
            const poolIssue = checkDbPool();
            if (poolIssue) issues.push({ key: 'db_pool_saturation', msg: poolIssue });

            // K — Pre-market reconciliation (9:15–9:25 AM ET only, once per day)
            const premarketFixed = await maybeRunPremarketReconciliation(activeUserIds);
            if (premarketFixed) fixes.push({ msg: premarketFixed, userId: KMADINED });

            for (const uid of activeUserIds) {
                const tag = activeUserIds.length > 1 ? ` [user ${uid.slice(0, 8)}]` : '';
                try {
                    // C — SENTINEL
                    const sentinelIssue = await checkSentinel(uid);
                    if (sentinelIssue) issues.push({ key: `sentinel_${uid}`, msg: sentinelIssue + tag, userId: uid });

                    // D — Bot cycles
                    const cycleIssue = await checkBotCycles(uid);
                    if (cycleIssue) issues.push({ key: `bot_cycles_${uid}`, msg: cycleIssue + tag, userId: uid });

                    // E — Missing stops (auto-fix, smart level)
                    const { issue: stopIssue, fixed: stopFixed } = await checkAndFixStops(uid);
                    if (stopFixed) fixes.push({ msg: stopFixed + tag, userId: uid });
                    if (stopIssue) issues.push({ key: `stops_${uid}`, msg: stopIssue + tag, userId: uid });

                    // F — Reconciliation (auto-fix)
                    const reconcileFixed = await checkAndFixReconciliation(uid);
                    if (reconcileFixed) fixes.push({ msg: reconcileFixed + tag, userId: uid });

                    // G — Trailing stop upgrades for profitable positions
                    const trailFixed = await upgradeTrailingStops(uid);
                    if (trailFixed) fixes.push({ msg: trailFixed + tag, userId: uid });

                    // I — Regime blocking all new entries (CHOPPY/PANIC) — once-per-day FYI,
                    // not an "issue" (the bot is behaving correctly), so alerted separately
                    // from the critical-issues loop below rather than mixed into `issues`.
                    const regimeMsg = await checkRegimeBlocking(uid);
                    if (regimeMsg) {
                        await alert(`regime_blocked_${etDateStr}_${uid}`,
                            `⏸️ *KiranRock Trading Update* [${nowCDT()} CDT]\n\n${regimeMsg}\n\nBot is sitting out new entries and managing existing positions only.`,
                            uid, ONE_DAY_MS
                        );
                    }
                } catch (e) {
                    logger.error('[HealthMonitor] Per-user sweep failed', { uid, error: e.message });
                }
            }
        }

        // ── Send Telegram alerts — routed per account, not always to KMADINED ───
        for (const { key, msg, userId: issueUserId } of issues) {
            await alert(key,
                `🚨 *KiranRock Health Alert* [${nowCDT()} CDT]\n\n${msg}\n\n_System is monitoring — manual review may be needed._`,
                issueUserId || KMADINED
            );
        }

        if (fixes.length > 0) {
            // Group by account so each user gets their own summary instead of one
            // combined message that only ever reached KMADINED's chat.
            const byUser = new Map();
            for (const f of fixes) {
                const uid = f.userId || KMADINED;
                if (!byUser.has(uid)) byUser.set(uid, []);
                byUser.get(uid).push(f.msg);
            }
            for (const [uid, msgs] of byUser) {
                const fixList = msgs.map(m => `• ${m}`).join('\n');
                await alert(`fixes_${uid}_${msgs.join('|').slice(0, 40)}`,
                    `🔧 *KiranRock Auto-Fix* [${nowCDT()} CDT]\n\nIssues detected and resolved:\n${fixList}`,
                    uid
                );
            }
        }

        if (issues.length === 0 && fixes.length === 0) {
            logger.debug('[HealthMonitor] All checks passed — silent');
        }
    } catch (e) {
        logger.error('[HealthMonitor] Cycle error', { error: e.message });
    }
}

// ─── Start / Stop ─────────────────────────────────────────────────────────────

function startSystemHealthMonitor() {
    if (_interval) return;
    logger.info('[HealthMonitor] Started — checking every 5 min');
    setTimeout(runHealthCheck, 15_000); // first run 15 s after startup
    _interval = setInterval(runHealthCheck, CHECK_MS);
}

function stopSystemHealthMonitor() {
    if (_interval) {
        clearInterval(_interval);
        _interval = null;
        logger.info('[HealthMonitor] Stopped');
    }
}

module.exports = { startSystemHealthMonitor, stopSystemHealthMonitor, checkAndFixStops, upgradeTrailingStops, checkExternalServices, checkLiveVix, _serviceProblem };
