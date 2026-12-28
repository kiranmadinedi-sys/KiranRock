/**
 * Broker Abstraction Layer
 * =========================
 * Switch between brokers by changing BROKER in .env:
 *
 *   BROKER=simulated  — paper trades stored in our own PostgreSQL (default, works now)
 *   BROKER=alpaca     — real orders sent to Alpaca Markets (paper or live)
 *
 * SAFETY: BROKER=alpaca with ALPACA_PAPER=false = REAL MONEY.
 *         Only enable after 6 months of validated paper trading.
 *
 * All trading bot code calls brokerService — never tradingServiceDB directly.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { logger } = require('../utils/logger');
const { getGlobalTradingControl, getUserTradingControls } = require('./tradingControlService');
const { query } = require('../config/database');

// ─── ARROW ORDER AUDIT LOG ────────────────────────────────────────────────────
// Append-only per PANTHEON spec — never UPDATE or DELETE rows.
// Full state machine:
//   CREATED → VALIDATED → SUBMITTED → PENDING_FILL
//   → PARTIALLY_FILLED → FILLED → OPEN_WITH_STOP
//   → STOPPED (stop leg hit) / CLOSED (target hit) / CLOSED_MANUAL (manual exit)
//   → JOURNALED
//   REJECTED (terminal) / CANCELED (terminal)

async function logOrderState(idempotencyKey, userId, symbol, state, previousState, meta = {}) {
    try {
        await query(
            `INSERT INTO order_audit_log
             (idempotency_key, user_id, symbol, state, previous_state, broker, broker_order_id, quantity, price, metadata)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
                idempotencyKey,
                String(userId),
                symbol,
                state,
                previousState || null,
                meta.broker        || null,
                meta.brokerOrderId || null,
                meta.quantity != null ? parseFloat(meta.quantity) : null,
                meta.price         || null,
                JSON.stringify(meta.extra || {})
            ]
        );
    } catch (err) {
        // Audit log failure must never block trading
        logger.warn('[ARROW] audit_log write failed', { idempotencyKey, state, err: err.message });
    }
}

async function isOrderAlreadySubmitted(idempotencyKey) {
    try {
        const res = await query(
            `SELECT 1 FROM order_audit_log WHERE idempotency_key=$1 AND state='SUBMITTED' LIMIT 1`,
            [idempotencyKey]
        );
        return res.rows.length > 0;
    } catch {
        return false; // fail open — don't block on audit log issues
    }
}

// Atomically claims an idempotency key by inserting its CREATED row directly, instead of
// the racy "check isOrderAlreadySubmitted, then separately log CREATED" pattern every buy
// path used to do. That pattern only checked for state='SUBMITTED', which isn't reached
// until after a quote fetch + safety check + real broker call — real time during which a
// second near-simultaneous call for the same key sails through the same check and submits
// a genuine duplicate order. Found 2026-08-07: two extended-hours ABT buys, 4 shares each,
// submitted 0.3s apart, both real fills on Alpaca. Relies on a partial unique index on
// (idempotency_key) WHERE state='CREATED' (initDatabase.js) — the database enforces the
// race, not application code, so it holds regardless of timing.
//
// Returns the key the caller must use for the rest of this order's audit trail, or null
// when the order must be blocked as a duplicate.
//
// Retry after a failure (2026-10-07): the key is per symbol/day/reason, and a FAILED or
// REJECTED attempt left its CREATED claim in place — so one broker rejection blocked every
// retry for the rest of the day. Found live: the paper account's NVDA exit was rejected
// once at 08:35 (403, shares held by the resting stop) and then refused as a "duplicate"
// every 30 minutes all day. A retry is now allowed under a numbered key (`<key>#retryN`)
// ONLY if no attempt under this key ever reached the broker (every row is a pre-broker
// state) AND the latest attempt either ended FAILED/REJECTED or has sat at CREATED/
// VALIDATED for 2+ minutes (a crashed attempt). Anything that reached the broker stays
// blocked, and a concurrent duplicate seconds later is still blocked because the live
// attempt is neither failed nor stale — the 2026-08-07 double-buy protection is intact.
const PRE_BROKER_STATES = new Set(['CREATED', 'VALIDATED', 'FAILED', 'REJECTED']);
const STALE_CLAIM_MS = 2 * 60 * 1000;
const MAX_CLAIM_RETRIES = 5;
const RETRY_CAP_WINDOW_MS = 2 * 60 * 60 * 1000;

async function claimIdempotencyKey(idemKey, userId, symbol, meta = {}) {
    const insertClaim = key => query(
        `INSERT INTO order_audit_log (idempotency_key, user_id, symbol, state, previous_state, quantity, metadata)
         VALUES ($1,$2,$3,'CREATED',NULL,$4,$5)`,
        [key, String(userId), symbol, meta.quantity != null ? parseFloat(meta.quantity) : null, JSON.stringify(meta.extra || {})]
    );
    try {
        await insertClaim(idemKey);
        return idemKey;
    } catch (err) {
        if (err.code !== '23505') {
            logger.warn('[ARROW] claimIdempotencyKey failed — failing open', { idemKey, symbol, err: err.message });
            return idemKey; // fail open on unexpected DB errors, same posture as the rest of the audit log
        }
    }

    // Key already claimed — decide whether this is a duplicate or a legitimate retry.
    let rows;
    try {
        rows = (await query(
            `SELECT idempotency_key, state, created_at FROM order_audit_log
             WHERE idempotency_key = $1 OR idempotency_key LIKE $2`,
            [idemKey, `${idemKey}#retry%`]
        )).rows;
    } catch {
        return null; // can't tell — block, the conservative choice for a possible duplicate
    }
    if (rows.some(r => !PRE_BROKER_STATES.has(r.state))) return null; // an attempt reached the broker

    const attemptKeys = [...new Set(rows.map(r => r.idempotency_key))];
    const claimedAt = k => Math.max(...rows.filter(r => r.idempotency_key === k && r.state === 'CREATED')
        .map(r => new Date(r.created_at).getTime()), 0);
    // Latest attempt = highest retry number (base key = 0). By number, not timestamp: two
    // claims can share a timestamp, and picking the older (failed) one would wrongly allow
    // a retry while the newer attempt is still in flight.
    const retryNum = k => (k === idemKey ? 0 : parseInt(k.slice(idemKey.length + '#retry'.length), 10) || 0);
    const latestKey = attemptKeys.reduce((a, b) => (retryNum(b) > retryNum(a) ? b : a), attemptKeys[0]);
    const latestFailed = rows.some(r => r.idempotency_key === latestKey && (r.state === 'FAILED' || r.state === 'REJECTED'));
    const latestStale = Date.now() - claimedAt(latestKey) > STALE_CLAIM_MS;
    if (!latestFailed && !latestStale) return null; // a live attempt is still in flight
    // The cap counts only RECENT attempts (2026-10-12): kmadined's CAKE exit failed 6 times
    // between 03:03 and 05:55 CT while the market was closed, which used up the whole cap and
    // blocked the exit for all of regular hours. The cap is there to stop a tight loop on a
    // permanently failing order; a burst hours ago says nothing about the next attempt.
    const recentAttempts = attemptKeys.filter(k => Date.now() - claimedAt(k) <= RETRY_CAP_WINDOW_MS).length;
    if (recentAttempts > MAX_CLAIM_RETRIES) {
        logger.warn('[ARROW] Retry limit reached for idempotency key — blocking', { idemKey, symbol, attempts: attemptKeys.length, recentAttempts });
        return null;
    }

    const retryKey = `${idemKey}#retry${attemptKeys.length}`;
    try {
        await insertClaim(retryKey);
        logger.info('[ARROW] Previous attempt never reached the broker — retrying under a new key', {
            idemKey, retryKey, symbol, previousFailed: latestFailed, previousStale: latestStale
        });
        return retryKey;
    } catch (err) {
        return err.code === '23505' ? null : retryKey; // a concurrent retry won the same suffix
    }
}

const BROKER = (process.env.BROKER || 'simulated').toLowerCase();
const BOT_ENABLED = process.env.BOT_ENABLED !== 'false';
const MAX_BOT_INVESTMENT = parseFloat(process.env.MAX_BOT_INVESTMENT_USD || '5000');

logger.info(`[Broker] Using broker: ${BROKER.toUpperCase()} | BotEnabled: ${BOT_ENABLED} | MaxInvestment: $${MAX_BOT_INVESTMENT}`);

// ─── SAFETY GATE ─────────────────────────────────────────────────────────────
async function safetyCheck(userId, symbol, quantity, estimatedPrice, options = {}) {
    const {
        requireAiEnabled = true,
        requireBotEnabled = true,
        enforceNotionalLimit = true
    } = options;

    const globalControl = await getGlobalTradingControl();
    if (!globalControl.globalTradingEnabled) {
        throw new Error(`Global trading kill switch active${globalControl.killSwitchReason ? `: ${globalControl.killSwitchReason}` : ''}`);
    }

    const userControls = await getUserTradingControls(userId);
    if (requireAiEnabled && !userControls.aiTradingEnabled) {
        throw new Error('AI trading is disabled for this user. Enable it before placing orders.');
    }

    if (userControls.emergencyStopEnabled) {
        throw new Error('User emergency stop is enabled. Disable it before placing orders.');
    }

    if (requireBotEnabled && !BOT_ENABLED) {
        throw new Error('Bot is disabled. Set BOT_ENABLED=true in .env to enable trading.');
    }

    const estimatedCost = quantity * estimatedPrice;
    if (requireBotEnabled && estimatedCost > MAX_BOT_INVESTMENT) {
        throw new Error(
            `Order rejected: estimated cost $${estimatedCost.toFixed(2)} exceeds MAX_BOT_INVESTMENT_USD $${MAX_BOT_INVESTMENT}`
        );
    }

    if (enforceNotionalLimit && userControls.maxOrderNotional > 0 && estimatedCost > userControls.maxOrderNotional) {
        throw new Error(
            `Order rejected: estimated cost $${estimatedCost.toFixed(2)} exceeds maxOrderNotional $${userControls.maxOrderNotional.toFixed(2)}`
        );
    }
}

// ─── SIMULATED BROKER (uses our DB) ──────────────────────────────────────────
const simulatedBroker = (() => {
    const tradingServiceDB = require('./tradingServiceDB');

    async function buyMarket(userId, symbol, quantity, meta = {}) {
        const price = await tradingServiceDB.getCurrentPrice(symbol);
        await safetyCheck(userId, symbol, quantity, price || 0, meta.safetyOptions);

        logger.info('[Broker:Simulated] BUY order', { symbol, quantity, estimatedPrice: price, meta });

        const result = await tradingServiceDB.executeBuyOrder(
            userId, symbol, quantity,
            meta.executedBy || 'AI_BOT',
            meta.aiScore    || null,
            meta.sector     || null,
            null, null, null,
            meta.atr        || null
        );

        return {
            orderId:   `SIM-${Date.now()}`,
            symbol,
            side:      'buy',
            qty:       quantity,
            filledQty: quantity,
            filledAvgPrice: result.price,
            status:    'filled',
            total:     result.total,
            commission: result.commission,
            broker:    'simulated'
        };
    }

    async function buyBracket(userId, symbol, quantity, meta = {}) {
        // Simulated broker has no native bracket support — mirrors as a regular buy
        return buyMarket(userId, symbol, quantity, meta);
    }

    async function buyLimitExtendedHours(userId, symbol, quantity, meta = {}) {
        // No real session concept in the simulated broker — mirrors as a regular buy
        return buyMarket(userId, symbol, quantity, meta);
    }

    async function sellMarket(userId, symbol, quantity, meta = {}) {
        logger.info('[Broker:Simulated] SELL order', { symbol, quantity, meta });

        const result = await tradingServiceDB.executeSellOrder(
            userId, symbol, quantity,
            meta.executedBy || 'AI_BOT',
            meta.reason     || ''
        );

        return {
            orderId:   `SIM-${Date.now()}`,
            symbol,
            side:      'sell',
            qty:       quantity,
            filledQty: quantity,
            filledAvgPrice: result.price,
            status:    'filled',
            total:     result.total,
            commission: result.commission,
            broker:    'simulated'
        };
    }

    async function getAccountInfo(userId) {
        const accountDb = require('./tradingAccountDatabaseService');
        const account = await accountDb.getTradingAccount(userId);
        return {
            cashBalance:    parseFloat(account.balance),
            portfolioValue: parseFloat(account.portfolio_value || account.balance),
            buyingPower:    parseFloat(account.balance),
            broker:         'simulated'
        };
    }

    async function getPositions(userId) {
        const holdingsDb = require('./holdingsDatabaseService');
        const holdings = await holdingsDb.getUserHoldings(userId);
        return holdings.map(h => ({
            symbol:       h.symbol,
            qty:          parseInt(h.quantity),
            avgEntryPrice: parseFloat(h.average_price),
            currentPrice:  parseFloat(h.current_price || h.average_price),
            marketValue:   parseFloat(h.market_value  || 0),
            unrealizedPL:  parseFloat(h.gain_loss     || 0),
            assetClass:    'us_equity' // simulated broker only ever trades the us_equity universe
        }));
    }

    // Simulated broker has no concept of open orders — always returns empty
    async function getOpenOrders() { return []; }
    async function placeStopOrder() { return null; }
    async function cancelOrder() { return null; }

    // Simulated broker: check DB holdings as a proxy for "has position"
    async function getPosition(userId, symbol) {
        try {
            const holdingsDb = require('./holdingsDatabaseService');
            const holdings   = await holdingsDb.getUserHoldings(userId);
            const holding    = holdings.find(h => h.symbol.toUpperCase() === symbol.toUpperCase());
            if (!holding || parseInt(holding.quantity) <= 0) return null;
            return { symbol, qty: parseInt(holding.quantity), avg_entry_price: parseFloat(holding.average_price) };
        } catch { return null; }
    }

    return { buyMarket, buyBracket, buyLimitExtendedHours, sellMarket, getAccountInfo, getPositions, getOpenOrders, getPosition, placeStopOrder, cancelOrder, name: 'Simulated (Paper DB)' };
})();

// ─── ALPACA BROKER ────────────────────────────────────────────────────────────
const alpacaBroker = (() => {
    const userDb = require('./userDatabaseService');

    // Per-user client factory — reads personal credentials from DB, falls back to .env.
    // No singleton: credentials can change at runtime when a user saves new keys.
    async function getClientForUser(userId) {
        const creds = await userDb.getUserAlpacaCredentials(userId);
        if (!creds.keyId || !creds.secretKey) {
            throw new Error('Alpaca keys not configured. Add ALPACA_KEY_ID / ALPACA_SECRET_KEY to .env or save them in Profile → Broker Settings.');
        }
        const Alpaca = require('@alpacahq/alpaca-trade-api');
        const client = new Alpaca({ keyId: creds.keyId, secretKey: creds.secretKey, paper: creds.isPaper });
        logger.info('[Broker:Alpaca] Client created', { userId, paper: creds.isPaper, source: creds.source });
        return { client, isPaper: creds.isPaper };
    }

    async function buyMarket(userId, symbol, quantity, meta = {}) {
        // Estimate price for safety check (use last trade price)
        const dataProvider = require('./dataProvider');
        const quote = await dataProvider.getQuote(symbol);
        await safetyCheck(userId, symbol, quantity, quote.price || 0, meta.safetyOptions);

        const { client, isPaper } = await getClientForUser(userId);

        logger.info('[Broker:Alpaca] Submitting BUY order', {
            symbol, quantity, paper: isPaper, estimatedPrice: quote.price
        });

        // PANTHEON: limit orders only — never market orders.
        // Limit price is set 0.5% above ask to ensure fill while avoiding slippage surprise.
        // meta.limitPrice (2026-12-23): a user-chosen limit from the Core "Buy up to target" dialog. Optional;
        // every other caller keeps the computed price.
        const limitPrice = meta.limitPrice > 0 ? Number(meta.limitPrice)
            : parseFloat(((quote.price || quote.ask || quote.bid || 0) * 1.005).toFixed(2));
        const order = await client.createOrder({
            symbol,
            qty:           quantity,
            side:          'buy',
            type:          'limit',
            limit_price:   limitPrice,
            time_in_force: 'day',
            // meta.clientOrderId (2026-12-24): Core manual orders tag themselves so the app can find them at the
            // broker after a crash mid-send, and the EOD sweep can recognise them.
            ...(meta.clientOrderId ? { client_order_id: String(meta.clientOrderId) } : {})
        });

        // Wait for fill (poll up to 15 seconds)
        const filled = await waitForFill(client, order.id, 15000);

        const buyMarketFinalStatus = filled.status || 'submitted';
        // Falls back to 0, NOT the requested `quantity` — this is a LIMIT order (see
        // comment above); a slow-filling order can easily still be unfilled after 15s.
        // Found 2026-09-17 (same bug as sellMarket, fixed alongside it): this always
        // recorded the FULL requested quantity in the DB regardless of what actually
        // filled, so an unfilled or partially-filled buy was recorded as a complete one.
        const buyMarketFilledQty = filled.filled_qty ? parseFloat(filled.filled_qty) : 0;
        const buyFillPrice = filled.filled_avg_price ? parseFloat(filled.filled_avg_price) : null;

        // Mirror the trade in our DB for portfolio tracking. Only record what actually
        // filled — executeBuyOrder throws on qty<=0, and a zero-fill isn't an error, the
        // order is still resting at the broker; SHADOW reconciliation catches the real
        // fill later, the same way it already does for extended-hours entries. Also now
        // passes the real broker fill price (was always null before, despite
        // executeBuyOrder already supporting it — see its own comment, which says the
        // buy side "already" skips the internal balance deduction on a broker-confirmed
        // fill the way the sell side does; it never actually received one to trigger
        // that path) instead of letting it re-fetch a fresh, possibly-different quote.
        if (buyMarketFilledQty > 0) {
            const tradingServiceDB = require('./tradingServiceDB');
            await tradingServiceDB.executeBuyOrder(
                userId, symbol, buyMarketFilledQty,
                `ALPACA_${isPaper ? 'PAPER' : 'LIVE'}`,
                meta.aiScore || null,
                meta.sector  || null,
                null, buyFillPrice, null,
                meta.atr || null,
                order.id // 2026-09-19: lets a duplicate recording of this same real fill be rejected, not silently repeated
            );
        }

        return {
            orderId:        order.id,
            symbol,
            side:           'buy',
            qty:            quantity,
            filledQty:      buyMarketFilledQty,
            filledAvgPrice: buyFillPrice || quote.price,
            status:         buyMarketFinalStatus,
            broker:         isPaper ? 'alpaca-paper' : 'alpaca-live'
        };
    }

    // Extended-hours entry — opt-in feature (risk_configs.extended_hours_enabled),
    // available to any account, paper or live; which users actually get enrolled is
    // an operational rollout decision, not a restriction baked into this function.
    //
    // Alpaca platform rule (not a choice made here): extended-hours order submission
    // requires type:'limit' + time_in_force:'day' + extended_hours:true, and rejects
    // order_class:'bracket' and any stop/stop_limit order entirely during extended
    // sessions. So this is a bare entry with NO attached stop — runMorningStopVerification
    // (enhancedAIScheduler.js, fires 9:31-9:44 AM ET) and the regular-hours StopRepair
    // pass inside manageExistingPositions() both already detect any held position with
    // no protective stop order and place one automatically; neither cares what session a
    // position was opened in (getOpenOrders has no session filter), so no new protection
    // mechanism is needed here — the gap is real but already covered by existing code.
    async function buyLimitExtendedHours(userId, symbol, quantity, meta = {}) {
        let idemKey = meta.idempotencyKey || `${symbol}:${new Date().toISOString().slice(0,10)}:${userId}:ext`;

        const _claimedKey = await claimIdempotencyKey(idemKey, userId, symbol, { quantity });
        if (!_claimedKey) {
            logger.warn('[ARROW-ExtHours] Duplicate submission blocked', { idemKey, symbol });
            throw new Error(`Duplicate order blocked: ${idemKey}`);
        }
        idemKey = _claimedKey; // may be a #retryN key - see claimIdempotencyKey

        const dataProvider = require('./dataProvider');
        const quote = await dataProvider.getQuote(symbol);
        await safetyCheck(userId, symbol, quantity, quote.price || 0, meta.safetyOptions);

        await logOrderState(idemKey, userId, symbol, 'VALIDATED', 'CREATED', { quantity, price: quote.price });

        const { client, isPaper } = await getClientForUser(userId);

        logger.info('[Broker:Alpaca] Submitting EXTENDED-HOURS BUY order', {
            symbol, quantity, paper: isPaper, estimatedPrice: quote.price
        });

        const limitPrice = parseFloat(((quote.price || quote.ask || quote.bid || 0) * 1.005).toFixed(2));
        const order = await client.createOrder({
            symbol,
            qty:            quantity,
            side:           'buy',
            type:           'limit',
            limit_price:    limitPrice,
            time_in_force:  'day',
            extended_hours: true
        });

        await logOrderState(idemKey, userId, symbol, 'SUBMITTED', 'VALIDATED', {
            brokerOrderId: order.id, price: limitPrice, quantity,
            extra: { extendedHours: true, noStopAttached: true }
        });

        const filled = await waitForFill(client, order.id, 15000);
        const finalStatus = filled.status || 'submitted';
        const filledQty = filled.filled_qty
            ? parseFloat(filled.filled_qty)
            : (finalStatus === 'filled' ? quantity : 0);
        const fillPrice = filled.filled_avg_price ? parseFloat(filled.filled_avg_price) : quote.price;
        // Only a genuinely complete fill is recorded here — a 'partially_filled' status
        // from waitForFill just means "stop polling, something happened", not that the
        // order is done: extended-hours liquidity is thin, and a 'day' order can keep
        // filling for the rest of the session. Recording a partial amount as final (the
        // old behavior) meant the remaining shares that filled later never made it into
        // trades at all. Confirmed live 2026-09-18: HPQ recorded 11sh here, the order's
        // real total was 14; SWKS recorded 4, real total was 5 — both HPQ and SWKS values
        // exactly matched filled_qty at whatever moment waitForFill happened to return,
        // not the order's eventual true size. An incomplete fill is now left unrecorded
        // for SHADOW/fill-history reconciliation to catch accurately once the order
        // actually finishes (it looks up the real fill via account activities, not a
        // same-moment quote like the old fillPrice=null fallback below did too).
        const isComplete = finalStatus === 'filled';

        if (isComplete && filledQty > 0) {
            await logOrderState(idemKey, userId, symbol, 'FILLED', 'SUBMITTED', {
                brokerOrderId: order.id, price: fillPrice, quantity: filledQty,
                broker: isPaper ? 'alpaca-paper' : 'alpaca-live',
                extra: { extendedHours: true, noStopAttached: true }
            });

            // Mirror into holdings exactly like buyMarket. fillPrice now passed through —
            // was always null here despite being known, forcing executeBuyOrder to look up
            // a fresh quote instead (wrong for a symbol that can move between the real fill
            // and whenever this DB write happens to run, especially in thin extended-hours
            // trading — the same gap fixed in buyMarket/sellMarket 2026-09-17).
            const tradingServiceDB = require('./tradingServiceDB');
            await tradingServiceDB.executeBuyOrder(
                userId, symbol, filledQty,
                `ALPACA_${isPaper ? 'PAPER' : 'LIVE'}_EXTENDED_HOURS`,
                meta.aiScore || null,
                meta.sector  || null,
                null, fillPrice, null,
                meta.atr || null,
                order.id // 2026-09-19: same duplicate-recording guard as buyMarket/buyBracket
            );
        } else if (filledQty > 0) {
            logger.warn('[Broker:Alpaca] Extended-hours order partially filled — not recording yet, leaving the rest for reconciliation to catch once complete', {
                userId, symbol, filledQty, requestedQty: quantity, status: finalStatus, orderId: order.id
            });
        }

        // Stop-placement is independent of the recording decision above — whatever is
        // confirmed filled right now deserves protection immediately, regardless of
        // whether the order is fully done yet.
        if (filledQty > 0) {

            // Attempt a real GTC stop immediately, right after the fill — confirmed live
            // (2026-08-01) that Alpaca accepts a plain stop order (no extended_hours flag)
            // submitted at ANY time of day; it just won't be monitored for triggering until
            // the next regular session opens. So this is not a submission-timing gap at all
            // once the position is filled — the stop rests in the book immediately, armed
            // and ready the instant regular hours resume, rather than waiting for the next
            // morning's runMorningStopVerification sweep to notice and place one. That sweep
            // (and regular-hours StopRepair) remain as a genuine fallback in case this
            // immediate attempt fails for any reason (e.g. a transient API error) — the
            // "no stop until next regular-hours check" risk described to users is now the
            // backup case, not the expected outcome.
            let stopPlaced = false;
            try {
                const stopLossPct = Math.abs(parseFloat(meta.stopLossPct)) || 0.05;
                const stopPrice = parseFloat((fillPrice * (1 - stopLossPct)).toFixed(2));
                await placeStopOrder(userId, symbol, filledQty, stopPrice);
                stopPlaced = true;
                logger.info('[Broker:Alpaca] Extended-hours stop placed immediately after fill', {
                    userId, symbol, filledQty, stopPrice
                });
            } catch (stopErr) {
                logger.warn('[Broker:Alpaca] Could not place immediate stop after extended-hours fill — falling back to next regular-hours check', {
                    userId, symbol, error: stopErr.message
                });
            }

            return {
                orderId:        order.id,
                symbol,
                side:           'buy',
                qty:            quantity,
                filledQty,
                filledAvgPrice: fillPrice,
                status:         finalStatus,
                extendedHours:  true,
                noStopAttached: !stopPlaced,
                broker:         isPaper ? 'alpaca-paper' : 'alpaca-live'
            };
        }

        return {
            orderId:        order.id,
            symbol,
            side:           'buy',
            qty:            quantity,
            filledQty,
            filledAvgPrice: fillPrice,
            status:         finalStatus,
            extendedHours:  true,
            noStopAttached: true,
            broker:         isPaper ? 'alpaca-paper' : 'alpaca-live'
        };
    }

    async function buyBracket(userId, symbol, quantity, meta = {}) {
        // Atomic bracket order: entry limit + stop-loss + take-profit in one submission.
        // PANTHEON ARROW spec: always use bracket for new equity entries.
        // Key is stable for the full trading day per user+symbol — aiScore must NOT be
        // included because it changes each bot cycle, which caused the order-storm bug
        // where hundreds of re-submissions bypassed the idempotency gate.
        let idemKey = meta.idempotencyKey || `${symbol}:${new Date().toISOString().slice(0,10)}:${userId}:buy`;

        // ARROW idempotency gate — never re-submit an already-submitted order
        const _claimedKey = await claimIdempotencyKey(idemKey, userId, symbol, { quantity });
        if (!_claimedKey) {
            logger.warn('[ARROW] Duplicate submission blocked', { idemKey, symbol });
            throw new Error(`Duplicate order blocked: ${idemKey}`);
        }
        idemKey = _claimedKey; // may be a #retryN key - see claimIdempotencyKey

        const dataProvider = require('./dataProvider');
        const quote = await dataProvider.getQuote(symbol);
        await safetyCheck(userId, symbol, quantity, quote.price || 0, meta.safetyOptions);

        await logOrderState(idemKey, userId, symbol, 'VALIDATED', 'CREATED', { quantity, price: quote.price });

        const { client, isPaper } = await getClientForUser(userId);

        // Cash guard — never buy with margin. Check actual Alpaca cash before submitting.
        // Alpaca automatically extends margin if we don't check, running the account negative.
        try {
            const acctInfo = await client.getAccount();
            const availableCash = parseFloat(acctInfo.cash);
            const orderCost = (quote.price || 0) * quantity * 1.01; // 1% buffer for limit slippage
            if (availableCash < orderCost) {
                logger.warn('[Broker:Alpaca] Cash guard blocked order — insufficient cash (no margin)', {
                    symbol, quantity, orderCost: orderCost.toFixed(2), availableCash: availableCash.toFixed(2)
                });
                await logOrderState(idemKey, userId, symbol, 'REJECTED', 'VALIDATED', {
                    reason: `Cash guard: need $${orderCost.toFixed(2)}, have $${availableCash.toFixed(2)} cash`
                });
                throw new Error(`Cash guard: insufficient cash ($${availableCash.toFixed(2)}) for $${orderCost.toFixed(2)} order — margin blocked`);
            }
        } catch (cashErr) {
            if (cashErr.message.startsWith('Cash guard')) throw cashErr;
            logger.warn('[Broker:Alpaca] Could not verify cash balance — proceeding with caution', { err: cashErr.message });
        }

        const entryLimit  = parseFloat(((quote.price || quote.ask || 0) * 1.005).toFixed(2));
        const stopPrice   = meta.stopPrice  > 0 ? parseFloat(meta.stopPrice.toFixed(2))  : parseFloat((entryLimit * 0.93).toFixed(2));
        const targetPrice = meta.targetPrice > 0 ? parseFloat(meta.targetPrice.toFixed(2)) : parseFloat((entryLimit * 1.10).toFixed(2));

        logger.info('[Broker:Alpaca] Submitting BRACKET order', {
            symbol, quantity, entryLimit, stopPrice, targetPrice, paper: isPaper
        });

        await logOrderState(idemKey, userId, symbol, 'SUBMITTED', 'VALIDATED', {
            broker: isPaper ? 'alpaca-paper' : 'alpaca-live', quantity, price: entryLimit,
            extra: { stopPrice, targetPrice }
        });

        // GTC, not day — Alpaca applies one time_in_force to the whole bracket (entry + both
        // exit legs), so 'day' meant the stop-loss/take-profit expired together at market
        // close (OCO-linked) even after the entry filled, leaving live positions naked
        // overnight until trailingStopService's next cycle happened to notice (confirmed via
        // Alpaca order history 2026-07-18: ROP/TOST/TMUS legs all expired/canceled ~20:05 UTC
        // the day they were bought). An unfilled entry under GTC would otherwise sit open for
        // days, but eodCancelPartialFills() already sweeps any still-open BUY-side order every
        // trading day at 15:45 ET regardless of TIF, so that risk isn't new.
        const order = await client.createOrder({
            symbol,
            qty:           quantity,
            side:          'buy',
            type:          'limit',
            limit_price:   entryLimit,
            time_in_force: 'gtc',
            order_class:   'bracket',
            stop_loss:     { stop_price: stopPrice },
            take_profit:   { limit_price: targetPrice }
        });

        const filled = await waitForFill(client, order.id, 15000);

        const finalStatus = filled.status || 'submitted';
        const brokerLabel = isPaper ? 'alpaca-paper' : 'alpaca-live';

        // Only count shares that Alpaca confirms were actually executed.
        // When the order is still pending after the 15-second window, filledQty
        // is 0 rather than falling back to the requested quantity.  The open-order
        // guard (checked before every new buy) prevents re-submission while the
        // order sits live on Alpaca, so no phantom holding is needed here.
        const filledQty = filled.filled_qty ? parseFloat(filled.filled_qty) : (finalStatus === 'filled' ? quantity : 0);
        const fillPrice = filled.filled_avg_price ? parseFloat(filled.filled_avg_price) : entryLimit;

        if (finalStatus === 'partially_filled') {
            await logOrderState(idemKey, userId, symbol, 'PARTIALLY_FILLED', 'SUBMITTED', {
                brokerOrderId: order.id, price: fillPrice, quantity: filledQty, broker: brokerLabel,
                extra: { requestedQty: quantity, filledQty, stopPrice, targetPrice }
            });
        } else if (finalStatus === 'filled') {
            await logOrderState(idemKey, userId, symbol, 'FILLED', 'SUBMITTED', {
                brokerOrderId: order.id, price: fillPrice, quantity: filledQty, broker: brokerLabel
            });
            // Bracket stop/take-profit legs are now live on Alpaca and survive server downtime
            await logOrderState(idemKey, userId, symbol, 'OPEN_WITH_STOP', 'FILLED', {
                brokerOrderId: order.id, broker: brokerLabel,
                extra: { stopPrice, targetPrice, entryPrice: fillPrice }
            });
        } else {
            // Order is pending on Alpaca (bracket legs not yet active).
            // The open-order guard prevents re-submission on the next cycle.
            await logOrderState(idemKey, userId, symbol, 'PENDING_FILL', 'SUBMITTED', {
                brokerOrderId: order.id, price: entryLimit, quantity, broker: brokerLabel
            });
        }

        // Only mirror to trades/holdings when shares were actually executed
        if (filledQty > 0) {
            const tradingServiceDB = require('./tradingServiceDB');
            await tradingServiceDB.executeBuyOrder(
                userId,
                symbol,
                filledQty,
                `ALPACA_${isPaper ? 'PAPER' : 'LIVE'}`,
                meta.aiScore  || null,
                meta.sector   || null,
                JSON.stringify({
                    signalPrice:   meta.signalPrice   || entryLimit,
                    regime:        meta.regime        || null,
                    oraclePattern: meta.oraclePattern || null,
                    entryExtensionPct: meta.entryExtensionPct ?? null, // % above SMA20 at entry — extension shadow test (2026-10-08)
                    stopPrice,
                    targetPrice,
                    bracketOrder: true
                }),
                fillPrice,
                null,  // entryRegime (passed via notes JSON above)
                meta.atr || null,  // ATR at entry — enables ATR-aware trailing stops in position management
                // 2026-09-19: real ORCL incident — this exact fill got recorded twice
                // (once here, once by the reconciler's SHADOW backfill), each unaware
                // of the other. A real duplicate now hits the unique index and resolves
                // to the existing row instead of inserting a second one.
                order.id
            ).catch(err => {
                // DB write failed AFTER the broker order was confirmed filled.
                // Log at error level and fire a Telegram alert — morning reconciliation
                // will catch this as a SHADOW position and insert the DB record, but
                // the operator needs to know immediately so they can verify.
                logger.error('[Broker:Alpaca] buyBracket DB record failed — order filled but not in DB', {
                    symbol, filledQty, fillPrice, orderId: order.id, err: err.message
                });
                try {
                    const alertSvc = require('./telegramAlertService');
                    alertSvc.sendMessage(
                        userId,
                        `⚠️ *DB Write Failure After Fill*\n` +
                        `${symbol}: ${filledQty} shares filled @ $${fillPrice.toFixed(2)} but DB record failed.\n` +
                        `Order: \`${order.id}\`\n` +
                        `_Morning reconciliation will auto-fix. Verify position on Alpaca._`
                    ).catch(() => {});
                } catch (_) {}
            });
        }

        return {
            orderId:        order.id,
            symbol,
            side:           'buy',
            qty:            quantity,
            filledQty,
            filledAvgPrice: fillPrice,
            status:         finalStatus,
            stopPrice,
            targetPrice,
            broker:         brokerLabel
        };
    }

    async function buyFractional(userId, symbol, notionalAmount, meta = {}) {
        // Notional (dollar-amount) market buy for positions where Kelly sizing rounds to 0 whole shares.
        // After fill: places standalone stop-loss GTC + take-profit limit GTC.
        //
        // These are NOT bracket/OCO legs — Alpaca's order_class:'bracket' requires a qty
        // parameter and does not support notional orders, so there is no native mechanism
        // linking these two orders. When one fills, Alpaca does NOT automatically cancel
        // the other. trailingStopService.js's adjustForUser() actively cancels the orphaned
        // sibling as soon as it detects the position has closed (checked every 5 min), with
        // the position reconciler as a last-resort backstop if that active cancellation
        // itself fails. Previously this comment claimed "no extra handling needed" — that
        // was wrong and caused real naked shorts (EAT, then EXC/CL) before the fix above
        // existed (corrected 2026-07-11).
        let idemKey = meta.idempotencyKey || `${symbol}:${new Date().toISOString().slice(0,10)}:${userId}:frac`;

        const _claimedKey = await claimIdempotencyKey(idemKey, userId, symbol, { extra: { notionalAmount, fractional: true } });
        if (!_claimedKey) {
            logger.warn('[ARROW] Duplicate fractional submission blocked', { idemKey, symbol });
            throw new Error(`Duplicate order blocked: ${idemKey}`);
        }
        idemKey = _claimedKey; // may be a #retryN key - see claimIdempotencyKey

        const { client, isPaper } = await getClientForUser(userId);
        const brokerLabel = isPaper ? 'alpaca-paper' : 'alpaca-live';

        const stopPrice   = meta.stopPrice   > 0 ? parseFloat(meta.stopPrice.toFixed(2))   : null;
        const targetPrice = meta.targetPrice > 0 ? parseFloat(meta.targetPrice.toFixed(2)) : null;

        logger.info('[Broker:Alpaca] Submitting FRACTIONAL notional buy', {
            symbol, notional: notionalAmount.toFixed(2), stopPrice, targetPrice, paper: isPaper
        });

        await logOrderState(idemKey, userId, symbol, 'SUBMITTED', 'CREATED', {
            broker: brokerLabel, notionalAmount, extra: { stopPrice, targetPrice, fractional: true }
        });

        const order = await client.createOrder({
            symbol,
            notional:      notionalAmount.toFixed(2),
            side:          'buy',
            type:          'market',
            time_in_force: 'day'
        });

        const filled = await waitForFill(client, order.id, 15000);
        const finalStatus = filled.status || 'submitted';
        // parseFloat (not parseInt) — fractional qty like 0.15 would truncate to 0 with parseInt
        const filledQty   = filled.filled_qty       ? parseFloat(filled.filled_qty)       : 0;
        const fillPrice   = filled.filled_avg_price ? parseFloat(filled.filled_avg_price) : 0;

        await logOrderState(idemKey, userId, symbol,
            finalStatus === 'filled' ? 'FILLED' : 'PENDING_FILL', 'SUBMITTED', {
            brokerOrderId: order.id, price: fillPrice, quantity: filledQty, broker: brokerLabel,
            extra: { notionalAmount, fractional: true }
        });

        if (filledQty > 0) {
            const effectiveStop   = stopPrice   || parseFloat((fillPrice * 0.96).toFixed(2));
            const effectiveTarget = targetPrice || parseFloat((fillPrice * 1.10).toFixed(2));
            const qtyStr = String(filledQty);

            // Standalone stop-loss — trailing stop service raises this as the position gains.
            // Alpaca rejects GTC on fractional/notional quantities (422) — 'day' only, same
            // constraint as the notional buy above. This was hardcoded to 'gtc' unconditionally
            // in a function that ONLY ever handles fractional qty, so every buyFractional() fill
            // silently failed to get a stop or a target at all — caught only by whatever picked
            // it up later (StopVerify next morning, the reconciler, or nothing in between).
            // Dormant the last few days (no Kelly-rounds-to-0 buys), found auditing for the
            // same bug class as the 2026-07-21 incident and StopVerify's 'gtc' bug (2026-08-23).
            try {
                await client.createOrder({
                    symbol, qty: qtyStr, side: 'sell', type: 'stop',
                    time_in_force: 'day', stop_price: String(effectiveStop)
                });
                logger.info('[Broker:Alpaca] Fractional stop-loss placed', {
                    symbol, qty: filledQty, stopPrice: effectiveStop
                });
            } catch (err) {
                logger.warn('[Broker:Alpaca] Fractional stop-loss failed', { symbol, err: err.message });
            }

            // Take-profit limit — same fractional-qty constraint, 'day' not 'gtc'.
            try {
                await client.createOrder({
                    symbol, qty: qtyStr, side: 'sell', type: 'limit',
                    time_in_force: 'day', limit_price: String(effectiveTarget)
                });
                logger.info('[Broker:Alpaca] Fractional take-profit placed', {
                    symbol, qty: filledQty, targetPrice: effectiveTarget
                });
            } catch (err) {
                logger.warn('[Broker:Alpaca] Fractional take-profit failed', { symbol, err: err.message });
            }

            await logOrderState(idemKey, userId, symbol, 'OPEN_WITH_STOP', 'FILLED', {
                brokerOrderId: order.id, broker: brokerLabel,
                extra: { stopPrice: effectiveStop, targetPrice: effectiveTarget, entryPrice: fillPrice, fractional: true }
            });

            const tradingServiceDB = require('./tradingServiceDB');
            await tradingServiceDB.executeBuyOrder(
                userId, symbol, filledQty,
                `ALPACA_${isPaper ? 'PAPER' : 'LIVE'}_FRAC`,
                meta.aiScore || null, meta.sector || null,
                JSON.stringify({
                    signalPrice:   meta.signalPrice   || fillPrice,
                    regime:        meta.regime        || null,
                    oraclePattern: meta.oraclePattern || null,
                    entryExtensionPct: meta.entryExtensionPct ?? null, // % above SMA20 at entry — extension shadow test (2026-10-08)
                    stopPrice:     effectiveStop,
                    targetPrice:   effectiveTarget,
                    fractional:    true
                }),
                fillPrice,
                null,
                meta.atr || null,
                order.id // 2026-09-19: same duplicate-recording guard as buyMarket/buyBracket
            ).catch(err => {
                logger.error('[Broker:Alpaca] buyFractional DB record failed — order filled but not in DB', {
                    symbol, filledQty, fillPrice, orderId: order.id, err: err.message
                });
            });
        }

        return {
            orderId:        order.id,
            symbol,
            side:           'buy',
            notional:       notionalAmount,
            filledQty,
            filledAvgPrice: fillPrice,
            status:         finalStatus,
            stopPrice:      meta.stopPrice   || null,
            targetPrice:    meta.targetPrice || null,
            broker:         brokerLabel,
            fractional:     true
        };
    }

    /** True for Alpaca's "shares are held by other orders" sell rejection (403 / 40310000). */
    function _isHeldQtyRejection(err) {
        const status = err?.response?.status || err?.statusCode || err?.status;
        const text = `${err?.message || ''} ${JSON.stringify(err?.response?.data || '')}`;
        return status === 403 || /40310000|insufficient qty|held_for_orders/i.test(text);
    }

    /**
     * Poll the position until `qty_available` covers the sell (cancels finished), up to
     * `maxMs`. Returns true once released, false on timeout — the caller sells either way.
     */
    async function _waitForSharesReleased(baseUrl, headers, symbol, quantity, { maxMs = 15000, stepMs = 500, deps = {} } = {}) {
        const axios = deps.axios || require('axios');
        const sleep = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)));
        const need = Math.abs(parseFloat(quantity)) || 0;
        const tries = Math.max(1, Math.ceil(maxMs / stepMs));
        for (let i = 0; i < tries; i++) {
            await sleep(stepMs);
            try {
                const { data: pos } = await axios.get(`${baseUrl}/v2/positions/${encodeURIComponent(symbol)}`, { headers, timeout: 5000 });
                const avail = Math.abs(parseFloat(pos.qty_available ?? pos.qty) || 0);
                if (avail + 1e-9 >= need) return true;
            } catch (_) { /* transient — keep polling */ }
        }
        logger.warn('[Broker:Alpaca] Shares not released before sell — submitting anyway', { symbol, quantity, waitedMs: tries * stepMs });
        return false;
    }

    async function sellMarket(userId, symbol, quantity, meta = {}) {
        // Missing userId here (found alongside the 2026-08-07 duplicate-order fix) meant two
        // different users selling the same symbol for the same reason on the same day shared
        // one idempotency key — harmless under the old racy check, but would incorrectly block
        // one of them outright once the key is atomically enforced below.
        let idemKey = meta.idempotencyKey || `${symbol}:${new Date().toISOString().slice(0,10)}:${userId}:sell:${meta.reason?.slice(0,20) || 'exit'}`;
        const _claimedKey = await claimIdempotencyKey(idemKey, userId, symbol, { quantity });
        if (!_claimedKey) {
            logger.warn('[ARROW] Duplicate sell submission blocked', { idemKey, symbol });
            throw new Error(`Duplicate order blocked: ${idemKey}`);
        }
        idemKey = _claimedKey; // may be a #retryN key - see claimIdempotencyKey

        const { client, isPaper } = await getClientForUser(userId);

        // Cancel any open orders for this symbol before selling — stop-loss orders lock
        // all shares (held_for_orders = qty) and cause Alpaca to reject new sell orders
        // with error 40310000 ("insufficient qty available").
        // Use raw REST API (not SDK) to avoid parameter-format differences between SDK versions.
        try {
            const axios = require('axios');
            const creds = await userDb.getUserAlpacaCredentials(userId);
            const baseUrl = creds.isPaper ? 'https://paper-api.alpaca.markets' : 'https://api.alpaca.markets';
            const headers = { 'APCA-API-KEY-ID': creds.keyId, 'APCA-API-SECRET-KEY': creds.secretKey };
            const { data: openOrders } = await axios.get(
                `${baseUrl}/v2/orders?status=open&symbols=${encodeURIComponent(symbol)}&limit=50`,
                { headers }
            );
            // A Core whole-share order held at Alpaca (client_order_id core-gtc-…) is the user's own multi-day order:
            // never cancel it here (cold review 2026-12-25). Its shares stay held; this sell uses what is free.
            const { isCoreGtcOrder } = require('../utils/coreOrderIds');
            const toCancel = openOrders.filter(o => !isCoreGtcOrder(o));
            for (const o of openOrders.filter(isCoreGtcOrder)) {
                logger.info('[Broker:Alpaca] Sparing a Core multi-day order before sell', { symbol, orderId: o.id, side: o.side });
            }
            for (const o of toCancel) {
                await axios.delete(`${baseUrl}/v2/orders/${o.id}`, { headers }).catch(() => {});
                logger.info('[Broker:Alpaca] Cancelled open order before sell', { symbol, orderId: o.id, type: o.type, status: o.status });
            }
            if (toCancel.length > 0) {
                // Wait until Alpaca actually releases the shares. A fixed 2s pause was not
                // always enough: cancelling a bracket's take-profit also cancels its held stop
                // leg, and while both sit in pending_cancel the sell is rejected with 403
                // "insufficient qty available" — paper PHG (exit then suppressed 40 min) and the
                // paper Blitz NVDA EOD flatten, both 2026-11-23.
                await _waitForSharesReleased(baseUrl, headers, symbol, quantity);
            }
        } catch (cancelErr) {
            logger.warn('[Broker:Alpaca] Could not cancel open orders before sell', { symbol, err: cancelErr.message });
        }

        logger.info('[Broker:Alpaca] Submitting SELL order', { symbol, quantity, paper: isPaper });

        // PANTHEON: limit orders only — never market orders.
        // Sell limit is set 0.5% below current price to ensure fill while protecting against flash drops.
        const dataProvider = require('./dataProvider');
        const sellQuote = await dataProvider.getQuote(symbol).catch(() => null);
        // meta.limitPrice (2026-12-23): user-chosen limit from the Core "Sell down to target" dialog. Optional.
        const sellPrice = meta.limitPrice > 0 ? Number(meta.limitPrice) : parseFloat(((sellQuote?.price || 0) * 0.995).toFixed(2));

        let order;
        const _sellParams = {
            symbol,
            qty:           quantity,
            side:          'sell',
            type:          sellPrice > 0 ? 'limit' : 'market',
            ...(sellPrice > 0 ? { limit_price: sellPrice } : {}),
            time_in_force: 'day',
            ...(meta.clientOrderId ? { client_order_id: String(meta.clientOrderId) } : {})
        };
        try {
            try {
                order = await client.createOrder(_sellParams);
            } catch (firstErr) {
                // Shares still held by a cancel that hasn't finished — wait once more and retry.
                if (!_isHeldQtyRejection(firstErr)) throw firstErr;
                logger.warn('[Broker:Alpaca] Sell rejected — shares still held by cancelling orders; retrying once', { symbol, err: firstErr.message });
                await new Promise(r => setTimeout(r, 3000));
                order = await client.createOrder(_sellParams);
            }
        } catch (orderErr) {
            await logOrderState(idemKey, userId, symbol, 'FAILED', 'CREATED', {
                broker: isPaper ? 'alpaca-paper' : 'alpaca-live',
                quantity, price: sellPrice,
                extra: { error: orderErr.message }
            });
            throw orderErr;
        }

        await logOrderState(idemKey, userId, symbol, 'SUBMITTED', 'CREATED', {
            broker: isPaper ? 'alpaca-paper' : 'alpaca-live',
            quantity, price: sellPrice
        });

        const filled = await waitForFill(client, order.id, 15000);

        const sellStatus   = filled.status || 'submitted';
        // Falls back to 0, NOT the requested `quantity` — this is a LIMIT order (see
        // comment above); waitForFill's 15s window can easily expire before a real fill
        // lands (confirmed live 2026-09-17: a NAT sell filled 5.5 hours later, at a
        // different price, than what this code recorded at the time). Recording the
        // full requested quantity regardless of what actually filled was the bug: found
        // this function computed the correct filled quantity here but then passed the
        // ORIGINAL `quantity` to executeSellOrder below instead — every not-fully-filled
        // sell (including a completely unfilled one) was recorded as a full, immediate
        // sale. sellFillQty (now correctly used below) is the fix.
        const sellFillQty  = filled.filled_qty ? parseFloat(filled.filled_qty) : 0;
        const sellFillPx   = filled.filled_avg_price ? parseFloat(filled.filled_avg_price) : sellPrice;

        const sellBroker   = isPaper ? 'alpaca-paper' : 'alpaca-live';

        // Mirror in DB — pass the broker fill price so executeSellOrder doesn't
        // need to re-fetch a quote (avoids failures when Alpaca snapshot returns 0).
        // Only record what actually filled; executeSellOrder throws on qty<=0, and a
        // zero-fill here isn't an error — the order is still resting at the broker. The
        // existing SHADOW/PHANTOM/exit reconciliation (positionReconciliationService.js)
        // picks up the real fill accurately once it lands, the same way it already
        // does for extended-hours entries.
        if (sellFillQty > 0) {
            const tradingServiceDB = require('./tradingServiceDB');
            await tradingServiceDB.executeSellOrder(
                userId, symbol, sellFillQty,
                `ALPACA_${isPaper ? 'PAPER' : 'LIVE'}`,
                meta.reason || '',
                sellFillPx || null,
                order.id // 2026-09-19: same duplicate-recording guard as the buy side
            );
        }
        const reason       = (meta.reason || '').toLowerCase();

        // Determine exit state from reason tag
        let exitState = 'CLOSED'; // default: take-profit or general close
        if (reason.includes('stop_loss') || reason.includes('stop loss') || reason.includes('stoploss')) {
            exitState = 'STOPPED';
        } else if (reason.includes('manual') || meta.executedBy === 'MANUAL') {
            exitState = 'CLOSED_MANUAL';
        }

        if (sellStatus === 'partially_filled') {
            await logOrderState(idemKey, userId, symbol, 'PARTIALLY_FILLED', 'SUBMITTED', {
                brokerOrderId: order.id, price: sellFillPx, quantity: sellFillQty, broker: sellBroker,
                extra: { requestedQty: quantity, exitState, reason: meta.reason }
            });
        } else if (['filled'].includes(sellStatus)) {
            await logOrderState(idemKey, userId, symbol, exitState, 'SUBMITTED', {
                brokerOrderId: order.id, price: sellFillPx, quantity: sellFillQty, broker: sellBroker,
                extra: { reason: meta.reason }
            });
        } else {
            await logOrderState(idemKey, userId, symbol, 'PENDING_FILL', 'SUBMITTED', {
                brokerOrderId: order.id, price: sellPrice, quantity, broker: sellBroker
            });
        }

        return {
            orderId:        order.id,
            symbol,
            side:           'sell',
            qty:            quantity,
            filledQty:      sellFillQty,
            filledAvgPrice: sellFillPx,
            status:         sellStatus,
            exitState,
            broker:         sellBroker
        };
    }

    async function waitForFill(client, orderId, timeoutMs = 15000) {
        const deadline = Date.now() + timeoutMs;
        // 'partially_filled' is NOT final (2026-11-30): returning on it recorded only the first
        // slice of a sale (paper MRNA 1 of 4, AAOI 3 of 13 — 32 rows in 60 days, all paper).
        // Keep polling until a final state or the deadline; then return the latest state.
        while (Date.now() < deadline) {
            const order = await client.getOrder(orderId);
            if (['filled', 'canceled', 'rejected', 'expired'].includes(order.status)) {
                return order;
            }
            await new Promise(r => setTimeout(r, 500));
        }
        // Return whatever state we have — don't crash
        return await client.getOrder(orderId);
    }

    async function getAccountInfo(userId) {
        const { client, isPaper } = await getClientForUser(userId);
        const account = await client.getAccount();
        return {
            cashBalance:    parseFloat(account.cash),
            portfolioValue: parseFloat(account.portfolio_value),
            buyingPower:    parseFloat(account.buying_power),
            // equity − lastEquity = today's change incl. open positions and broker stop fills
            // (daily loss limit, 2026-11-08). lastEquity is the previous close.
            equity:         parseFloat(account.equity),
            lastEquity:     parseFloat(account.last_equity),
            broker:         isPaper ? 'alpaca-paper' : 'alpaca-live'
        };
    }

    async function getPositions(userId) {
        const { client } = await getClientForUser(userId);
        const positions = await client.getPositions();
        return positions.map(p => ({
            symbol:        p.symbol,
            qty:           parseFloat(p.qty),
            avgEntryPrice: parseFloat(p.avg_entry_price),
            currentPrice:  parseFloat(p.current_price),
            marketValue:   parseFloat(p.market_value),
            unrealizedPL:  parseFloat(p.unrealized_pl),
            // Today's change on this position (vs yesterday's close, or vs cost if bought today).
            unrealizedIntradayPL: parseFloat(p.unrealized_intraday_pl),
            // 'us_equity' or 'crypto' — lets callers apply the right trading-hours
            // rule per position instead of assuming everything follows NYSE hours.
            assetClass:    p.asset_class || 'us_equity'
        }));
    }

    // Terminal states an order can never leave — anything else (including "held", the
    // status Alpaca gives the waiting side of a bracket/OCO pair until its sibling
    // triggers or cancels) is still a real, active order. Alpaca's own `status=open`
    // filter excludes "held" orders entirely, which made StopRepair think a position's
    // bracket-order stop-loss leg didn't exist — it was there and valid the whole time,
    // just reported as "held" rather than "open" (found 2026-07-21, RXO).
    const TERMINAL_ORDER_STATUSES = new Set(['filled', 'canceled', 'expired', 'rejected', 'replaced', 'done_for_day']);

    // 2026-12-28: several jobs (stop sweep, reconcile, trading cycle) ask for open orders in
    // the same second at :00/:30 and right after a restart; Alpaca answers 429 for a moment.
    // Wait and ask again (up to 2 retries) instead of failing the caller's check.
    const _is429 = (e) => /status code 429|too many requests/i.test(String(e?.message || '')) || e?.response?.status === 429 || e?.statusCode === 429;
    async function _getOrdersRetry429(client, params) {
        for (let attempt = 0; ; attempt++) {
            try { return await client.getOrders(params); }
            catch (e) {
                if (!_is429(e) || attempt >= 2) throw e;
                await new Promise(r => setTimeout(r, 1500 * (attempt + 1) + Math.floor(Math.random() * 500)));
            }
        }
    }

    async function getOpenOrders(userId, symbol) {
        try {
            const { client } = await getClientForUser(userId);
            // A per-symbol lookup MUST filter server-side (Alpaca's `symbols` param) rather
            // than fetch the account's whole recent order history and filter client-side —
            // an active account can rack up 500+ orders in a few weeks, and a fixed local
            // `limit` silently truncates older-but-still-live orders out of view. Found
            // 2026-08-31: SLAB's real, active GTC stop (placed 2026-08-14) sat at position
            // 256 in the account's order history, invisible to a limit:200 fetch — StopRepair
            // concluded the position was naked and retried placing a duplicate stop every
            // ~5 min, each attempt correctly 403'd by Alpaca ("insufficient qty available",
            // the existing stop already held both shares) — noisy, and not itself a naked
            // position, but the same blind spot could mask a genuinely unprotected position
            // on an old-enough order.
            if (symbol) {
                const sym = symbol.toUpperCase();
                const bySymbol = await _getOrdersRetry429(client, { status: 'all', limit: 500, symbols: sym });
                return (bySymbol || []).filter(o => !TERMINAL_ORDER_STATUSES.has(o.status));
            }
            // No symbol given (full-portfolio stop-repair scan) — can't filter server-side
            // by symbol, so raise the limit as far as Alpaca allows (500) to buy headroom;
            // this is a mitigation, not a full fix — an account generating 500+ orders across
            // ALL symbols between scans would still hit the same truncation. True fix would
            // be cursor-based pagination (`until`/`after`); not done here since 500 covers
            // several weeks at this account's current order volume.
            const all = await _getOrdersRetry429(client, { status: 'all', limit: 500 });
            return (all || []).filter(o => !TERMINAL_ORDER_STATUSES.has(o.status));
        } catch (err) {
            // 2026-09-30: was `return []` here -- indistinguishable from "confirmed no open
            // orders" to every caller, including enhancedAITradingBot.js's per-cycle
            // StopRepair (no .catch() at its call site, so this was the only thing deciding
            // its behavior). A transient failure here (tonight: a DB connection-pool timeout
            // on the credential lookup inside getClientForUser) got read as "no stop exists"
            // for 8 real, actively-protected positions simultaneously, triggering a scramble
            // of duplicate stop-placement attempts -- harmless tonight only because Alpaca's
            // own "insufficient qty available" check rejected every one of them and the real
            // stops were never touched, but this is the same failure SHAPE as the 2026-09-24
            // false-missing-position cascade (a different swallow site, same root pattern),
            // and the comment a few lines up about SLAB already documents this exact
            // "correctly 403'd, but indistinguishable in the log from one that wouldn't be"
            // blind spot. Re-throwing lets each caller decide: several already chain
            // `.catch(() => [])` explicitly at their own call site (unchanged), and the two
            // that don't (cryptoBrokerService.js, intradayBrokerService.js) already have
            // their own outer try/catch around this call, so they degrade to skipping a
            // pre-sell order-cancel step -- never silently proceed on a false "no orders".
            logger.warn('[Broker:Alpaca] getOpenOrders failed', { symbol, err: err.message });
            throw err;
        }
    }

    async function placeStopOrder(userId, symbol, qty, stopPrice) {
        const { client } = await getClientForUser(userId);
        // Alpaca does not support GTC stop orders for fractional quantities — only 'day'.
        // This was hardcoded to 'gtc' unconditionally, so every StopRepair call
        // (manageExistingPositions in enhancedAITradingBot.js) for a fractional position
        // failed with a 422, over and over, every cycle — repeatedly leaving positions
        // with no protective stop at all during live market hours (found 2026-07-21).
        // trailingStopService.js's own _createStopOrder already handles this correctly;
        // this was the one path that didn't.
        const isFractional = parseFloat(qty) !== Math.floor(parseFloat(qty));
        return client.createOrder({
            symbol, qty: String(qty), side: 'sell',
            type: 'stop', time_in_force: isFractional ? 'day' : 'gtc',
            stop_price: String(parseFloat(stopPrice).toFixed(2))
        });
    }

    async function cancelOrder(userId, orderId) {
        const { client } = await getClientForUser(userId);
        return client.cancelOrder(orderId);
    }

    // Returns the Alpaca position object for symbol, or null if none held.
    // Used as the final broker-side guard before submitting a new buy order.
    async function getPosition(userId, symbol) {
        try {
            const { client } = await getClientForUser(userId);
            const pos = await client.getPosition(symbol);
            // parseFloat handles fractional positions (e.g. 0.15 shares); parseInt would truncate to 0
            return pos && parseFloat(pos.qty) > 0 ? pos : null;
        } catch (err) {
            // Alpaca throws a 404-style error when no position exists — that is the normal path
            if (err.response?.status === 404 || /position does not exist/i.test(err.message)) {
                return null;
            }
            logger.warn('[Broker:Alpaca] getPosition failed', { symbol, err: err.message });
            return null;
        }
    }

    /**
     * Fetch total deposits and withdrawals directly from Alpaca account activities.
     * Activity types:
     *   CSD  = cash deposit  (live accounts — ACH, wire)
     *   CSW  = cash withdrawal (live accounts)
     *   JNLC = journal credit  (paper accounts — initial seed and top-ups)
     *   JNLS = journal debit   (paper accounts)
     * Returns { totalDeposited, totalWithdrawn } in USD.
     */
    async function getNetDeposits(userId) {
        const { client } = await getClientForUser(userId);
        let totalDeposited = 0;
        let totalWithdrawn = 0;

        // Fetch all four types; each may return empty array if account never had that activity
        const depositTypes    = ['CSD', 'JNLC'];
        const withdrawalTypes = ['CSW', 'JNLS'];

        for (const activityType of [...depositTypes, ...withdrawalTypes]) {
            try {
                // Alpaca SDK's param is `activityTypes` (plural) — passing `activityType`
                // (singular) silently drops the filter entirely, so every call returns the
                // FULL unfiltered activity list. That's why totalDeposited and totalWithdrawn
                // always came out equal: both were really "sum of every activity", not
                // deposits vs withdrawals specifically (found 2026-07-08).
                const activities = await client.getAccountActivities({ activityTypes: activityType });
                for (const a of (activities || [])) {
                    const amount = Math.abs(parseFloat(a.net_amount || a.amount || 0));
                    if (amount <= 0) continue;
                    if (depositTypes.includes(activityType))    totalDeposited += amount;
                    if (withdrawalTypes.includes(activityType)) totalWithdrawn += amount;
                }
            } catch (err) {
                // Some activity types may not exist on this plan tier — silent skip
                logger.debug(`[Broker:Alpaca] getNetDeposits skipping ${activityType}: ${err.message}`);
            }
        }

        logger.info('[Broker:Alpaca] Net deposits synced from Alpaca activities', {
            userId, totalDeposited, totalWithdrawn
        });
        return { totalDeposited, totalWithdrawn };
    }

    /**
     * Raw, dated list of every deposit/withdrawal activity, fetched once and returned
     * as { date: Date, amount: number } (positive = deposit, negative = withdrawal),
     * sorted ascending. Lets a caller compute net cash flow over ANY sub-range (e.g.
     * "deposits between this chart point and now") locally, without a separate Alpaca
     * call per range — used by portfolioHistoryService to annotate every bucketed
     * point so the frontend can show a valid deposit-adjusted change while scrubbing
     * the chart, not just for the period as a whole (found 2026-07-09: reusing a
     * single period-level total wasn't enough — each point needs its own).
     */
    async function getDepositActivities(userId) {
        const { client } = await getClientForUser(userId);
        const events = [];

        const depositTypes    = ['CSD', 'JNLC'];
        const withdrawalTypes = ['CSW', 'JNLS'];

        for (const activityType of [...depositTypes, ...withdrawalTypes]) {
            try {
                const activities = await client.getAccountActivities({ activityTypes: activityType });
                for (const a of (activities || [])) {
                    const amount = Math.abs(parseFloat(a.net_amount || a.amount || 0));
                    if (amount <= 0) continue;
                    const date = new Date(a.date || a.transaction_time || a.settle_date);
                    if (Number.isNaN(date.getTime())) continue;
                    events.push({ date, amount: withdrawalTypes.includes(activityType) ? -amount : amount });
                }
            } catch (err) {
                logger.debug(`[Broker:Alpaca] getDepositActivities skipping ${activityType}: ${err.message}`);
            }
        }

        events.sort((a, b) => a.date.getTime() - b.date.getTime());
        return events;
    }

    /**
     * Any real cash-moving event (fill, deposit, withdrawal, journal transfer) since a
     * given date — used to cross-check a suspicious cash swing before saving it: if the
     * live "current cash" reading disagrees sharply with recent history AND there's
     * literally no order/deposit/withdrawal to explain it, that's strong independent
     * evidence the reading itself is bad (not client-side guesswork), since a genuine
     * swing always has a matching activity record (2026-07-13).
     */
    async function getRecentActivity(userId, sinceDate) {
        const { client } = await getClientForUser(userId);
        const after = new Date(sinceDate).toISOString();
        const events = [];
        for (const activityType of ['FILL', 'CSD', 'CSW', 'JNLC', 'JNLS']) {
            try {
                const activities = await client.getAccountActivities({ activityTypes: activityType, after });
                for (const a of (activities || [])) events.push(a);
            } catch (err) {
                logger.debug(`[Broker:Alpaca] getRecentActivity skipping ${activityType}: ${err.message}`);
            }
        }
        return events;
    }

    return { buyMarket, buyBracket, buyFractional, buyLimitExtendedHours, sellMarket, getAccountInfo, getPositions, getOpenOrders, getPosition, getNetDeposits, getDepositActivities, getRecentActivity, placeStopOrder, cancelOrder, getClientForUser, _waitForSharesReleased, _isHeldQtyRejection, name: 'Alpaca Markets' };
})();

// ─── ACTIVE BROKER SELECTION ─────────────────────────────────────────────────
const BROKERS = { simulated: simulatedBroker, alpaca: alpacaBroker };
const activeBroker = BROKERS[BROKER] || simulatedBroker;

if (!BROKERS[BROKER]) {
    logger.warn(`[Broker] Unknown broker '${BROKER}', falling back to simulated`);
}

async function buildManualTradeResponse(side, userId, symbol, quantity, brokerResult) {
    const tradingAccountDb = require('./tradingAccountDatabaseService');
    const account = await tradingAccountDb.getTradingAccount(userId);
    const normalizedSymbol = symbol.toUpperCase();
    const price = brokerResult.filledAvgPrice ?? null;
    const total = brokerResult.total ?? (price !== null ? price * quantity : null);
    const commission = brokerResult.commission ?? null;

    const trade = side === 'buy'
        ? {
            symbol: normalizedSymbol,
            type: 'BUY',
            quantity,
            price,
            totalCost: total,
            commission
        }
        : {
            symbol: normalizedSymbol,
            type: 'SELL',
            quantity,
            price,
            totalProceeds: total,
            commission
        };

    return {
        success: true,
        symbol: normalizedSymbol,
        quantity,
        price,
        broker: brokerResult.broker,
        orderId: brokerResult.orderId,
        status: brokerResult.status,
        newBalance: account ? parseFloat(account.balance) : null,
        trade,
        message: side === 'buy'
            ? `Successfully bought ${quantity} shares of ${normalizedSymbol}${price !== null ? ` at $${price.toFixed(2)}` : ''}`
            : `Successfully sold ${quantity} shares of ${normalizedSymbol}${price !== null ? ` at $${price.toFixed(2)}` : ''}`
    };
}

async function executeManualBuyOrder(userId, symbol, quantity) {
    const normalizedSymbol = symbol.toUpperCase();
    const result = await activeBroker.buyMarket(userId, normalizedSymbol, quantity, {
        executedBy: 'MANUAL',
        safetyOptions: {
            requireAiEnabled: false,
            requireBotEnabled: false,
            enforceNotionalLimit: false  // manual trade — user is making a deliberate decision; Alpaca rejects if insufficient funds
        }
    });

    return buildManualTradeResponse('buy', userId, normalizedSymbol, quantity, result);
}

async function executeManualSellOrder(userId, symbol, quantity) {
    const normalizedSymbol = symbol.toUpperCase();
    const result = await activeBroker.sellMarket(userId, normalizedSymbol, quantity, {
        executedBy: 'MANUAL',
        reason: 'Manual sell order'
    });

    return buildManualTradeResponse('sell', userId, normalizedSymbol, quantity, result);
}

module.exports = {
    claimIdempotencyKey, // exported for tests
    executeManualBuyOrder,
    executeManualSellOrder,

    /**
     * ARROW EOD: Cancel remaining open/partial-fill orders before market close
     * and journal them as CANCELED per PANTHEON spec.
     *
     * Spec: "Cancel remainder before close. Journal as complete."
     *
     * Runs at 15:45 ET (15 mins before NYSE close).
     * For Alpaca: cancels unfilled non-crypto buy orders in every trading account (deduped
     * by API key), then journals stale audit rows — skipping any order still open at a broker.
     * For simulated: journals any SUBMITTED/PARTIALLY_FILLED rows in order_audit_log.
     *
     * @returns {{ canceled: number, journaled: number }}
     */
    async eodCancelPartialFills() {
        const canceled  = [];
        const journaled = [];
        // Order ids still open at a broker after the sweep — never journal these as CANCELED.
        const stillOpen = new Set();
        let sweepComplete = BROKER !== 'alpaca';

        if (BROKER === 'alpaca') {
            // ── Alpaca: cancel unfilled buys in EVERY trading account ──────────
            // Was a single client built from .env — the shared paper account only — while the
            // journal step below marked every user's stale order CANCELED. Found 2026-11-23:
            // kmadined's unfilled RHP GTC bracket buy stayed live at the broker overnight
            // while the DB said it was cancelled.
            let accounts = [];
            try {
                const res = await query(`SELECT id FROM users WHERE ai_trading_enabled = true OR alpaca_key_id IS NOT NULL ORDER BY id`);
                const seenKeys = new Set();
                const userDb = require('./userDatabaseService');
                for (const { id } of res.rows) {
                    try {
                        const creds = await userDb.getUserAlpacaCredentials(id);
                        if (!creds.keyId || seenKeys.has(creds.keyId)) continue; // users on the shared .env keys = one account
                        seenKeys.add(creds.keyId);
                        accounts.push(String(id));
                    } catch (_) { /* no keys — nothing to sweep */ }
                }
                sweepComplete = true;
            } catch (err) {
                logger.warn('[ARROW-EOD] Could not list trading accounts', { err: err.message });
            }

            // Core orders the owner placed by hand (Core page "Buy up to target", own limit) are day
            // orders that expire at the close on their own. 2026-12-23: this sweep canceled one
            // 13 minutes early. Leave them alone. Order ids are broker UUIDs, so one lookup covers
            // every account (including users sharing the .env paper keys).
            let coreOrderIds = new Set();
            try {
                const r = await query(`SELECT order_id FROM core_manual_orders
                                       WHERE order_id IS NOT NULL AND et_date >= (CURRENT_DATE - 7)`);
                coreOrderIds = new Set(r.rows.map(x => String(x.order_id)));
            } catch (err) {
                // Table not created yet = no Core orders exist. Any other error: old behaviour.
                logger.warn('[ARROW-EOD] Could not read Core order ids', { err: err.message });
            }

            for (const userId of accounts) {
                try {
                    const { client: alpacaClient } = await alpacaBroker.getClientForUser(userId);
                    const openOrders = await alpacaClient.getOrders({ status: 'open', limit: 500 });
                    for (const order of openOrders) {
                        if (coreOrderIds.has(String(order.id)) || String(order.client_order_id || '').startsWith('core-')) {
                            logger.info('[ARROW-EOD] Preserving Core order — expires at the close by itself', {
                                userId, orderId: order.id, symbol: order.symbol, side: order.side
                            });
                            continue;
                        }
                        // NEVER cancel protective sell-side orders (stop-loss, trailing stop, take-profit).
                        // Canceling stops leaves positions naked overnight — a gap-down can wipe months of gains.
                        // Only cancel unfilled BUY orders that will become stale after market close.
                        const isSellSide = order.side === 'sell';
                        const isStopType = order.type === 'stop' || order.type === 'stop_limit' || order.type === 'trailing_stop';
                        // Crypto trades 24/7 — a resting crypto buy is not stale at the stock close.
                        const isCrypto = order.asset_class === 'crypto' || String(order.symbol || '').includes('/');
                        if (isSellSide || isStopType || isCrypto) {
                            logger.info('[ARROW-EOD] Preserving order — not canceling', {
                                userId, orderId: order.id, symbol: order.symbol, side: order.side, type: order.type
                            });
                            continue;
                        }
                        try {
                            await alpacaClient.cancelOrder(order.id);
                            canceled.push(order.id);
                            logger.info('[ARROW-EOD] Canceled unfilled buy order', {
                                userId, orderId: order.id, symbol: order.symbol, qty: order.qty
                            });
                        } catch (cancelErr) {
                            stillOpen.add(order.id);
                            logger.warn('[ARROW-EOD] Could not cancel order — may have filled', {
                                userId, orderId: order.id, err: cancelErr.message
                            });
                        }
                    }
                    // Everything this account still shows open (protective legs, crypto, failed
                    // cancels) must not be journaled as CANCELED below.
                    const after = await alpacaClient.getOrders({ status: 'open', limit: 500 }).catch(() => openOrders);
                    for (const o of after) {
                        // A cancel just accepted is pending_cancel — it is going away, so let it journal.
                        if (o.status !== 'pending_cancel') stillOpen.add(o.id);
                    }
                } catch (err) {
                    sweepComplete = false;
                    logger.warn('[ARROW-EOD] Alpaca sweep failed for account', { userId, err: err.message });
                }
            }
        }

        // ── Journal stale SUBMITTED / PARTIALLY_FILLED rows in audit log ──────
        // (applies to both simulated and alpaca — catches anything missed)
        try {
            // 2026-11-24: take each order's LATEST row first, then keep it only if that latest
            // state is still pending. Filtering on state before DISTINCT ON picked the old
            // SUBMITTED row of orders that had since FILLED/CLOSED and journaled them as
            // CANCELED (~120 false rows in 30 days, e.g. kmadined CLOI/GME/USFD sells).
            // Older than 7 days was already handled by earlier daily runs.
            const staleRes = await query(
                `SELECT idempotency_key, user_id, symbol, quantity, broker_order_id
                 FROM (
                     SELECT DISTINCT ON (idempotency_key) idempotency_key, user_id, symbol, quantity,
                            broker_order_id, state, created_at
                     FROM order_audit_log
                     WHERE created_at > NOW() - INTERVAL '7 days'
                     ORDER BY idempotency_key, created_at DESC
                 ) latest
                 WHERE latest.state IN ('SUBMITTED', 'PENDING_FILL', 'PARTIALLY_FILLED')
                   AND latest.created_at < NOW() - INTERVAL '30 minutes'`
            );

            for (const row of staleRes.rows) {
                // Still live at the broker → it was NOT cancelled; recording CANCELED would
                // make the DB disagree with the broker (the 2026-11-23 RHP case).
                if (row.broker_order_id && stillOpen.has(row.broker_order_id)) {
                    logger.warn('[ARROW-EOD] Order still open at broker — not journaling as CANCELED', {
                        key: row.idempotency_key, symbol: row.symbol, orderId: row.broker_order_id
                    });
                    continue;
                }
                // If any account's sweep failed we can't see its open orders — then only journal
                // orders this sweep itself cancelled (plus rows with no broker order at all).
                if (!sweepComplete && row.broker_order_id && !canceled.includes(row.broker_order_id)) continue;
                const eodKey = row.idempotency_key + ':arrow_eod';
                // Idempotency: skip if already journaled
                const exists = await query(
                    `SELECT 1 FROM order_audit_log WHERE idempotency_key = $1 LIMIT 1`,
                    [eodKey]
                );
                if (exists.rows.length > 0) continue;

                await logOrderState(
                    eodKey,
                    row.user_id,
                    row.symbol,
                    'CANCELED',
                    'PARTIALLY_FILLED',
                    {
                        broker:        row.broker || BROKER,
                        brokerOrderId: row.broker_order_id,
                        quantity:      row.quantity,
                        extra: {
                            reason: 'ARROW EOD — remainder canceled before market close',
                            auto:   true,
                            timestamp: new Date().toISOString()
                        }
                    }
                );
                journaled.push(row.idempotency_key);
                logger.info('[ARROW-EOD] Journaled stale order as CANCELED', {
                    key: row.idempotency_key, symbol: row.symbol
                });
            }
        } catch (err) {
            logger.error('[ARROW-EOD] Audit log journaling failed', { err: err.message });
        }

        logger.info('[ARROW-EOD] EOD cleanup complete', {
            canceledAtBroker: canceled.length,
            journaledInDB:    journaled.length
        });
        return { canceled: canceled.length, journaled: journaled.length };
    },

    /**
     * Place a limit buy order (no stop/target attached).
     * @param {string} userId
     * @param {string} symbol
     * @param {number} quantity  whole shares
     * @param {object} meta      { aiScore, sector, executedBy }
     */
    buyMarket:      (userId, symbol, quantity, meta) =>
                        activeBroker.buyMarket(userId, symbol, quantity, meta),

    /**
     * Place an atomic bracket order: entry limit + stop-loss + take-profit in one submission.
     * Falls back to a plain limit buy on the simulated broker.
     * @param {string} userId
     * @param {string} symbol
     * @param {number} quantity   whole shares
     * @param {object} meta       { aiScore, sector, executedBy, stopPrice, targetPrice }
     */
    buyBracket:     (userId, symbol, quantity, meta) =>
                        activeBroker.buyBracket(userId, symbol, quantity, meta),

    /**
     * Fractional (notional dollar-amount) market buy for small accounts where Kelly sizing
     * rounds to 0 whole shares. Places standalone stop + take-profit GTC orders after fill.
     * The trailing stop service handles these exactly like whole-share standalone stops.
     * Falls back to buyBracket(1 share) on the simulated broker.
     */
    buyFractional:  (userId, symbol, notional, meta) =>
                        activeBroker.buyFractional
                            ? activeBroker.buyFractional(userId, symbol, notional, meta)
                            : activeBroker.buyBracket(userId, symbol, 1, meta),

    /**
     * Extended-hours-only entry: plain limit, day, extended_hours:true — NO stop
     * attached (Alpaca rejects stop orders and bracket/OCO order class entirely during
     * extended sessions). Available to any account; the opt-in toggle plus which users
     * are actually enrolled is what controls exposure, not this function.
     * A protective stop gets backfilled automatically once regular hours resume, via
     * the existing StopRepair / runMorningStopVerification mechanisms — see
     * extendedHoursTradingService.js for the scan/entry loop that calls this.
     * @param {string} userId
     * @param {string} symbol
     * @param {number} quantity  whole shares (Alpaca extended-hours orders reject notional/fractional)
     * @param {object} meta      { aiScore, sector, atr }
     */
    buyLimitExtendedHours: (userId, symbol, quantity, meta) =>
                        activeBroker.buyLimitExtendedHours
                            ? activeBroker.buyLimitExtendedHours(userId, symbol, quantity, meta)
                            : activeBroker.buyMarket(userId, symbol, quantity, meta),

    /** Place a limit sell order */
    sellMarket:     (userId, symbol, quantity, meta) =>
                        activeBroker.sellMarket(userId, symbol, quantity, meta),

    /** Get account cash/portfolio value */
    getAccountInfo: (userId) => activeBroker.getAccountInfo(userId),

    /** Get open positions */
    getPositions:   (userId) => activeBroker.getPositions(userId),

    /** Get a single open position for a symbol (null if not held) */
    getPosition:    (userId, symbol) =>
                        activeBroker.getPosition
                            ? activeBroker.getPosition(userId, symbol)
                            : Promise.resolve(null),

    /** Get pending open orders — pass symbol to filter, omit for all orders */
    getOpenOrders:  (userId, symbol) =>
                        activeBroker.getOpenOrders
                            ? activeBroker.getOpenOrders(userId, symbol)
                            : Promise.resolve([]),

    /** Place a standalone GTC stop-loss order (used by stop-repair and morning verification) */
    placeStopOrder: (userId, symbol, qty, stopPrice) =>
                        activeBroker.placeStopOrder
                            ? activeBroker.placeStopOrder(userId, symbol, qty, stopPrice)
                            : Promise.resolve(null),

    /** Cancel a specific order by ID */
    cancelOrder:    (userId, orderId) =>
                        activeBroker.cancelOrder
                            ? activeBroker.cancelOrder(userId, orderId)
                            : Promise.resolve(null),

    /** Wait for cancelled orders to release a position's shares before selling (2026-11-23). */
    waitForSharesReleased: (...args) => alpacaBroker._waitForSharesReleased(...args),
    isHeldQtyRejection:    (err) => alpacaBroker._isHeldQtyRejection(err),

    /**
     * Fetch total deposits and withdrawals from Alpaca account activities.
     * Returns { totalDeposited, totalWithdrawn } sourced from Alpaca — not the KiranRock DB.
     * Falls back to { totalDeposited: null, totalWithdrawn: null } for simulated broker.
     */
    getNetDeposits: (userId) =>
                        activeBroker.getNetDeposits
                            ? activeBroker.getNetDeposits(userId)
                            : Promise.resolve({ totalDeposited: null, totalWithdrawn: null }),

    /**
     * Raw dated list of every deposit/withdrawal activity: [{ date, amount }], amount
     * signed (+ deposit, - withdrawal). Lets a caller net out cash flow over any
     * sub-range locally instead of one Alpaca call per range.
     */
    getDepositActivities: (userId) =>
                        activeBroker.getDepositActivities
                            ? activeBroker.getDepositActivities(userId)
                            : Promise.resolve([]),

    /**
     * Any fill/deposit/withdrawal/transfer since `sinceDate` — [] for simulated broker
     * (no external ledger to cross-check against).
     */
    getRecentActivity: (userId, sinceDate) =>
                        activeBroker.getRecentActivity
                            ? activeBroker.getRecentActivity(userId, sinceDate)
                            : Promise.resolve([]),

    brokerName:     activeBroker.name,
    brokerKey:      BROKER,
    isSimulated:    BROKER === 'simulated',
    isPaperAlpaca:  BROKER === 'alpaca' && process.env.ALPACA_PAPER !== 'false',
    isLive:         BROKER === 'alpaca' && process.env.ALPACA_PAPER === 'false'
};
