/**
 * Core Holdings — API Routes (Settings screen, 2026-10-17)
 *
 * Same shape as cryptoTradingRoutes.js (GET /status, POST /enable, PUT /config), backed by
 * coreHoldingsService. Each user only ever sees and changes their own account.
 */
const express = require('express');
const router = express.Router();
const core = require('./../services/coreHoldingsService');
const { protect } = require('../middleware/authMiddleware');

router.use(protect);

/** GET /api/core-holdings/status — settings, core list with live values, account equity. */
router.get('/status', async (req, res) => {
    try {
        res.json(await core.getStatus(req.userId));
    } catch (error) {
        console.error('[Core Holdings API] Error getting status:', error);
        res.status(500).json({ error: error.message });
    }
});

/** POST /api/core-holdings/enable — Body: { enabled: boolean }. Off = stop buying only. */
router.post('/enable', async (req, res) => {
    try {
        const settings = await core.setEnabled(req.userId, !!req.body?.enabled);
        res.json({ success: true, enabled: settings.enabled });
    } catch (error) {
        console.error('[Core Holdings API] Error enabling:', error);
        res.status(500).json({ error: error.message });
    }
});

/**
 * PUT /api/core-holdings/config
 * Body: { cashReservePct?, holdings: [{ symbol, targetPct }], releaseSymbols?: [] }
 */
router.put('/config', async (req, res) => {
    try {
        const { cashReservePct, holdings, releaseSymbols } = req.body || {};
        const result = await core.saveConfig(req.userId, {
            cashReservePct: cashReservePct != null ? Number(cashReservePct) : undefined,
            holdings: Array.isArray(holdings) ? holdings : [],
            releaseSymbols: Array.isArray(releaseSymbols) ? releaseSymbols : [],
        });
        res.json({ success: true, ...result });
    } catch (error) {
        if (error.status === 400) return res.status(400).json({ error: error.message, errors: error.errors });
        console.error('[Core Holdings API] Error saving config:', error);
        res.status(500).json({ error: error.message });
    }
});

/** Core watchlist (2026-10-26) — suggestions only, never places orders. */
const watchlist = require('./../services/coreWatchlistService');
router.get('/watchlist', async (req, res) => {
    try { res.json({ rows: await watchlist.getWatchlist(req.userId) }); }
    catch (error) { res.status(500).json({ error: error.message }); }
});
router.post('/watchlist', async (req, res) => {
    try { const added = await watchlist.addSymbol(req.userId, req.body?.symbol); res.json({ added, rows: await watchlist.getWatchlist(req.userId) }); }
    catch (error) { res.status(400).json({ error: error.message }); }
});
/** Add a watchlist symbol to core: paper applies now, live creates an approval request. */
router.post('/watchlist/:symbol/core', async (req, res) => {
    try { res.json(await require('./../services/coreAddonsService').addToCore(req.userId, req.params.symbol, req.body?.targetPct)); }
    catch (error) { res.status(error.status || 400).json({ error: error.message }); }
});
/** Core guidance (2026-10-26): recent alerts + the rule scorecard for this account. */
router.get('/guidance', async (req, res) => {
    try {
        const g = require('./../services/coreGuidanceService');
        res.json({ alerts: await g.listAlerts(req.userId), scorecard: await g.getScorecard(req.userId) });
    } catch (error) { res.status(500).json({ error: error.message }); }
});
/** Core vs SPY vs T-bills (2026-11-16) — read-only, from daily snapshots. */
router.get('/benchmark', async (req, res) => {
    try { res.json(await require('./../services/coreBenchmarkService').getComparison(req.userId)); }
    catch (error) { res.status(500).json({ error: error.message }); }
});
/** Cash sweep on/off (paper only). */
router.put('/sweep', async (req, res) => {
    try { res.json(await require('./../services/coreAddonsService').setSweepEnabled(req.userId, !!req.body?.enabled)); }
    catch (error) { res.status(error.status || 400).json({ error: error.message }); }
});
/**
 * Manual Core orders (2026-12-23): "Sell down to target" / "Buy up to target" with the user's limit price.
 * Always the logged-in user's own account (req.userId); preview places nothing; order needs the previewed qty.
 */
const manual = require('./../services/coreManualOrderService');
router.post('/manual/preview', async (req, res) => {
    try { res.json(await manual.preview(req.userId, { symbol: req.body?.symbol, side: req.body?.side, limitPrice: req.body?.limitPrice }, new Date(), { multiDay: req.body?.multiDay === true })); }
    catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});
router.post('/manual/order', async (req, res) => {
    try {
        const { symbol, side, limitPrice, expectedQty, keepCash } = req.body || {};
        res.json(await manual.execute(req.userId, { symbol, side, limitPrice, expectedQty, keepCash: keepCash === true }));
    } catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});
// 2026-12-24: keep the order in the app; the scheduler sends it in market hours ('open' = 9:35 ET, or 'HH:MM' ET)
router.post('/manual/schedule', async (req, res) => {
    try {
        const { symbol, side, limitPrice, keepCash, when, duration, until } = req.body || {};
        // duration '1w' | '1m' | 'date' (+ until) = multi-day order, re-sent each trading day (2026-12-24)
        if (duration && duration !== 'day') {
            return res.json(await manual.createStanding(req.userId, { symbol, side, limitPrice, keepCash: keepCash === true, when: when || 'open', duration, until }));
        }
        res.json(await manual.schedule(req.userId, { symbol, side, limitPrice, keepCash: keepCash === true, when: when || 'open' }));
    } catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});
router.get('/manual/orders', async (req, res) => {
    try { res.json({ orders: await manual.listOrders(req.userId), standing: await manual.listStanding(req.userId) }); }
    catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});
router.post('/manual/orders/:id/cancel', async (req, res) => {
    try { res.json(await manual.cancelOrder(req.userId, req.params.id)); }
    catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});
router.post('/manual/standing/:id/cancel', async (req, res) => {
    try { res.json(await manual.cancelStanding(req.userId, req.params.id)); }
    catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});
router.post('/manual/release-cash', async (req, res) => {
    try { res.json(await manual.releaseHeldCash(req.userId)); }
    catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});
router.delete('/watchlist/:symbol', async (req, res) => {
    try { await watchlist.removeSymbol(req.userId, req.params.symbol); res.json({ rows: await watchlist.getWatchlist(req.userId) }); }
    catch (error) { res.status(400).json({ error: error.message }); }
});

module.exports = router;
