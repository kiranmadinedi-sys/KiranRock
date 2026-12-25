/**
 * Blitz — Intraday Order Execution
 *
 * A deliberately separate, thinner execution layer from brokerService.js.
 * brokerService's buyBracket/buyFractional/sellMarket all hardcode a write
 * to the shared `holdings`/`trades` tables via tradingServiceDB — reusing
 * them as-is for Blitz would corrupt the exact separation this module
 * exists to guarantee (holdings has UNIQUE(user_id, symbol); a symbol swing
 * already owns could never get a second, independent Blitz lot).
 *
 * Read-only / no-side-effect broker calls (getAccountInfo, getPosition,
 * placeStopOrder, cancelOrder, getOpenOrders) ARE reused directly from
 * brokerService — those don't touch holdings and are already correct
 * (placeStopOrder in particular already has this week's fractional-share
 * TIF fix baked in, no reason to duplicate that logic).
 */

const axios = require('axios');
const userDb = require('./userDatabaseService');
const brokerService = require('./brokerService');
const intradayDb = require('./intradayDatabaseService');
const { logger } = require('../utils/logger');

async function _getAuth(userId) {
    const creds = await userDb.getUserAlpacaCredentials(userId);
    const base = creds.isPaper ? 'https://paper-api.alpaca.markets/v2' : 'https://api.alpaca.markets/v2';
    const headers = { 'APCA-API-KEY-ID': creds.keyId, 'APCA-API-SECRET-KEY': creds.secretKey };
    return { base, headers };
}

/** Cancel an entry order and wait for its final state; returns the last order snapshot. */
async function _cancelAndSettle(base, headers, orderId, last) {
    await axios.delete(`${base}/orders/${orderId}`, { headers }).catch(() => {}); // 422 if it filled meanwhile
    for (let i = 0; i < 5; i++) {
        await new Promise(r => setTimeout(r, 1000));
        const o = (await axios.get(`${base}/orders/${orderId}`, { headers }).catch(() => ({}))).data;
        if (o) last = o;
        if (['filled', 'canceled', 'expired', 'rejected'].includes(last.status)) break;
    }
    return last;
}

/**
 * Market-buy entry for a Blitz position, then place a resting protective
 * stop (reusing brokerService.placeStopOrder — already fractional-aware).
 * The take-profit is monitored in software by the scheduler's own 1-minute
 * tick rather than a second resting order, keeping this path simple.
 */
async function buyIntraday(userId, symbol, quantity, { stopLossPercent, takeProfitPercent }) {
    // Guard (2026-08-15, same incident as the sellIntraday fix above): scanForUser's
    // heldSymbols check only looks at our own intraday_positions table, which can
    // desync from the real broker state (e.g. after the duplicate-sell-goes-short
    // race). Re-verify no real position of ANY sign already exists on Alpaca before
    // entering what Blitz believes is a flat, fresh symbol -- brokerService's
    // getPosition() deliberately filters to qty>0 only (built for the buy-guard use
    // case elsewhere), so it would silently miss an existing short; use the
    // unfiltered getPositions() list instead so a short is actually caught here.
    const { base, headers } = await _getAuth(userId);
    const existing = (await brokerService.getPositions(userId)).find(p => p.symbol === symbol);
    if (existing && Math.abs(parseFloat(existing.qty)) > 0.001) {
        // A core holding is tracked, just not by Blitz — say so instead of sounding like an orphan.
        const coreSymbols = await require('./coreHoldingsService').getCoreSymbols(userId).catch(() => new Set());
        if (coreSymbols.has(symbol)) {
            logger.info('[Blitz] Skipping entry — symbol is a core holding', { userId, symbol, realQty: existing.qty });
            return null;
        }
        logger.warn('[Blitz] Skipping entry — a real Alpaca position already exists outside our tracking', {
            userId, symbol, realQty: existing.qty
        });
        return null;
    }
    // 2026-10-27: an earlier entry order can still be open (unfilled at the 9:30 open auction
    // on paper) — the position check above can't see it yet. Found live: paper AMD/AVGO were
    // bought twice 45s apart and both orders filled.
    // Fails closed: if the order check itself fails, skip this cycle rather than risk a double buy.
    const openOrders = await brokerService.getOpenOrders(userId, symbol).catch(() => null);
    const openBuy = openOrders ? openOrders.find(o => o.symbol === symbol && o.side === 'buy') : { id: 'unknown — open-order check failed' };
    if (openBuy) {
        logger.warn('[Blitz] Skipping entry — a buy order for this symbol is still open', { userId, symbol, orderId: openBuy.id });
        return null;
    }

    const order = await axios.post(`${base}/orders`, {
        symbol, qty: String(quantity), side: 'buy', type: 'market', time_in_force: 'day'
    }, { headers });

    // Poll briefly for a fill — intraday market orders on liquid names fill fast.
    let filled = order.data;
    for (let i = 0; i < 5 && filled.status !== 'filled'; i++) {
        await new Promise(r => setTimeout(r, 1000));
        const check = await axios.get(`${base}/orders/${order.data.id}`, { headers });
        filled = check.data;
    }

    if (filled.status !== 'filled') {
        // 2026-10-27: cancel instead of abandoning — an abandoned order filled later, untracked,
        // and the next cycle bought again. Keep any part that filled before the cancel landed.
        filled = await _cancelAndSettle(base, headers, order.data.id, filled);
        if (!(parseFloat(filled.filled_qty) > 0.001)) {
            logger.warn('[Blitz] Entry order not filled within poll window — cancelled', { userId, symbol, status: filled.status });
            return null;
        }
        logger.warn('[Blitz] Entry order filled only partly within poll window — rest cancelled, tracking the filled part', {
            userId, symbol, filledQty: filled.filled_qty, status: filled.status });
    }

    const fillPrice = parseFloat(filled.filled_avg_price);
    const filledQty = parseFloat(filled.filled_qty);
    const stopLossPrice = parseFloat((fillPrice * (1 - stopLossPercent / 100)).toFixed(2));
    const takeProfitPrice = parseFloat((fillPrice * (1 + takeProfitPercent / 100)).toFixed(2));

    // Retry + loud alert on failure — added 2026-08-28. Found by auditing 9 historical
    // Blitz trades: 4 (44%) exited via the software-only "stop-loss-backstop" path
    // instead of a real broker-side fill, meaning placeStopOrder was silently failing
    // nearly half the time and the only prior signal was a single logger.error line
    // nobody was watching in real time. The software backstop (intradayTradingBot.js)
    // still eventually catches these, but only on its next ~1-min poll tick instead of
    // an instant broker-side fill, and not at all if the process itself is down. A
    // couple of retries costs little and covers the common transient case (network
    // blip, momentary 429); if it still fails, this now pages Telegram immediately
    // instead of waiting for someone to go digging through trade history to notice.
    let stopPlaced = false;
    const STOP_RETRY_ATTEMPTS = 3;
    for (let attempt = 1; attempt <= STOP_RETRY_ATTEMPTS && !stopPlaced; attempt++) {
        try {
            await brokerService.placeStopOrder(userId, symbol, filledQty, stopLossPrice);
            stopPlaced = true;
            if (attempt > 1) {
                logger.info('[Blitz] Protective stop placed on retry', { userId, symbol, attempt });
            }
        } catch (stopErr) {
            if (attempt < STOP_RETRY_ATTEMPTS) {
                logger.warn(`[Blitz] Stop placement attempt ${attempt}/${STOP_RETRY_ATTEMPTS} failed, retrying`, {
                    userId, symbol, err: stopErr.message
                });
                await new Promise(r => setTimeout(r, 1500));
            } else {
                logger.error('[Blitz] Failed to place protective stop after entry, all retries exhausted — position relies on software backstop only', {
                    userId, symbol, err: stopErr.message
                });
                try {
                    const tg = require('./telegramAlertService');
                    await tg.sendMessage(userId,
                        `⚠️ *Blitz Stop-Loss Warning*\n\n` +
                        `Bought ${filledQty} ${symbol} @ $${fillPrice.toFixed(2)}, but the protective stop order failed ` +
                        `${STOP_RETRY_ATTEMPTS}x in a row: ${stopErr.message}\n\n` +
                        `This position is running on the software-only backstop (checked ~once/min) instead of a ` +
                        `real broker-side stop until the next scan cycle. Consider checking it manually.`
                    );
                } catch (_alertErr) { /* best-effort — never block the entry on alert failure */ }
            }
        }
    }

    const position = await intradayDb.openPosition(userId, symbol, {
        quantity: filledQty, price: fillPrice, stopLossPrice, takeProfitPrice, brokerOrderId: order.data.id
    });

    logger.info('[Blitz] Entry filled', { userId, symbol, qty: filledQty, fillPrice, stopLossPrice, takeProfitPrice });
    return position;
}

/**
 * Average fill price of the most recent filled sell order for this symbol since the position
 * opened (normally the broker-side stop). null when it can't be found — caller falls back.
 */
async function _brokerExitPrice(userId, symbol, openedAt) {
    try {
        const { base, headers } = await _getAuth(userId);
        const after = new Date(openedAt || Date.now() - 86400000).toISOString();
        const r = await axios.get(`${base}/orders`, { headers, timeout: 10000,
            params: { status: 'closed', symbols: symbol, after, direction: 'desc', limit: 20 } });
        const sell = (r.data || []).find(o => o.side === 'sell' && parseFloat(o.filled_qty) > 0 && o.filled_avg_price);
        return sell ? parseFloat(sell.filled_avg_price) : null;
    } catch (err) {
        logger.warn('[Blitz] Could not read broker exit fill — using last quote', { userId, symbol, err: err.message });
        return null;
    }
}

/**
 * Market-sell to close a Blitz position. Cancels any resting stop order
 * first (mirrors brokerService.sellMarket's own pre-sell cleanup, same
 * reasoning: a resting stop still holding the shares causes Alpaca to
 * reject the sell with "insufficient qty available").
 */
async function sellIntraday(userId, symbol, { exitReason, scoreAtEntry }) {
    const position = await intradayDb.getPosition(userId, symbol);
    if (!position) return null;

    // Final broker-side guard immediately before submitting (2026-08-15): re-verify
    // a real long position still exists on Alpaca right now, not just in our own
    // (possibly stale) intraday_positions row. userCycleMutex's lock has a bounded
    // 8s fail-open timeout by design (so one stuck cycle can't wedge every later
    // one) -- under real Alpaca/Yahoo API latency, sellIntraday's own cancel+submit
    // +poll-for-fill sequence below can genuinely exceed that, so a second
    // overlapping call for the same symbol can start believing a position still
    // exists after the first call already closed it. Without this check, that
    // second call submits another real sell that -- finding nothing left on the
    // broker -- opens a naked short instead of erroring out (found investigating
    // an unexplained -20 share INTC short, three separate stacking incidents
    // 2026-08-13, invisible to Blitz's own tracking the whole time).
    const realPosition = await brokerService.getPosition(userId, symbol);
    if (!realPosition || parseFloat(realPosition.qty) <= 0) {
        logger.warn('[Blitz] Skipping sell — no real long position on Alpaca (already closed by a prior call)', {
            userId, symbol, exitReason
        });
        // 2026-11-29: record the broker's real fill (usually the resting stop), not the last
        // quote. Using the quote overstated Blitz by ~$340 (Sep–Nov: DB −$163, fills −$505).
        const brokerExit = await _brokerExitPrice(userId, symbol, position.opened_at);
        await intradayDb.closePosition(userId, symbol, {
            exitPrice: brokerExit ?? (parseFloat(position.current_price || position.average_price) || 0),
            exitReason: `${exitReason}_stale_skip`, scoreAtEntry
        }).catch(() => {});
        return null;
    }
    const sellQty = Math.min(parseFloat(position.quantity), parseFloat(realPosition.qty));

    const { base, headers } = await _getAuth(userId);

    try {
        const openOrders = await brokerService.getOpenOrders(userId, symbol);
        for (const o of openOrders) {
            if (o.side === 'sell' && !require('../utils/coreOrderIds').isCoreOrder(o)) await brokerService.cancelOrder(userId, o.id).catch(() => {});
        }
        // Wait for the cancel to actually release the shares (was a fixed 1.5s — the 2026-11-23
        // EOD flatten of NVDA got 403 "insufficient qty" while the stop was still cancelling).
        if (openOrders.some(o => o.side === 'sell')) {
            await brokerService.waitForSharesReleased(base.replace(/\/v2$/, ''), headers, symbol, sellQty);
        }
    } catch (cancelErr) {
        logger.warn('[Blitz] Could not cancel resting stop before sell', { userId, symbol, err: cancelErr.message });
    }

    const sellBody = { symbol, qty: String(sellQty), side: 'sell', type: 'market', time_in_force: 'day' };
    let order;
    try {
        order = await axios.post(`${base}/orders`, sellBody, { headers });
    } catch (firstErr) {
        if (!brokerService.isHeldQtyRejection(firstErr)) throw firstErr;
        logger.warn('[Blitz] Sell rejected — shares still held by a cancelling stop; retrying once', { userId, symbol });
        await new Promise(r => setTimeout(r, 3000));
        order = await axios.post(`${base}/orders`, sellBody, { headers });
    }

    let filled = order.data;
    for (let i = 0; i < 5 && filled.status !== 'filled'; i++) {
        await new Promise(r => setTimeout(r, 1000));
        const check = await axios.get(`${base}/orders/${order.data.id}`, { headers });
        filled = check.data;
    }

    const exitPrice = filled.status === 'filled' ? parseFloat(filled.filled_avg_price) : parseFloat(position.current_price || position.average_price);

    const trade = await intradayDb.closePosition(userId, symbol, { exitPrice, exitReason, scoreAtEntry });
    logger.info('[Blitz] Position closed', { userId, symbol, exitPrice, exitReason, pnl: trade?.pnl });
    return trade;
}

module.exports = { buyIntraday, sellIntraday, _brokerExitPrice };
