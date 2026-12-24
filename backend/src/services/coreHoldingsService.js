/**
 * Core holdings (built 2026-10-17, the user's request): long-term positions that put
 * otherwise-idle cash to work, held for months, separate from the swing bot.
 *
 * Why: kmadined runs ~15-25% invested; the rest sits in cash. Since its live start
 * (2026-05-15) the swing bot realized +$38; SPY rose +3.8% over the same months — on
 * ~$6K of idle cash that's ~5x more, with no stock picking. 3-year history (2024→now):
 * SPY +67%, QQQ +79%, V +59%, AAPL +87%, while a 10-day swing trade in those same leaders
 * averaged only +0.1..0.6% — long climbs are captured by holding, not swing timing.
 *
 * Rules:
 *   - core_holdings lists each account's core symbols and target % of equity.
 *   - The swing bot never manages a core position: no stops, no exits, not counted in
 *     max_open_positions / sector caps / its investment budget, and never buys a core
 *     symbol as a swing trade (one holdings row per symbol must stay one strategy).
 *   - rebalanceCore() only BUYS toward target (once a trading day, ~10:00 ET) and keeps a
 *     cash reserve for the swing bot. It never sells — selling core is the user's call.
 *   - Each account opts in from Settings -> Core Holdings (core_settings.enabled), like the
 *     crypto feature. Turning it off stops BUYING only; held core positions stay protected
 *     from the swing bot. A target of 0% means "keep holding, stop buying".
 *   - No stop-loss on core by design (index-level dips recover; stops sell the lows).
 */
const { query } = require('../config/database');
const { logger } = require('../utils/logger');

const CACHE_MS = 60 * 1000;
const _cache = new Map(); // userId -> { at, rows }

let _tableReady = false;
async function ensureTable() {
    if (_tableReady) return;
    await query(`
        CREATE TABLE IF NOT EXISTS core_holdings (
            user_id    TEXT        NOT NULL,
            symbol     TEXT        NOT NULL,
            target_pct NUMERIC     NOT NULL CHECK (target_pct >= 0 AND target_pct <= 80),
            active     BOOLEAN     NOT NULL DEFAULT true,
            note       TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (user_id, symbol)
        )`);
    // 0% = keep holding, stop buying (2026-10-17, Settings screen) — widen the original > 0.
    await query(`
        ALTER TABLE core_holdings DROP CONSTRAINT IF EXISTS core_holdings_target_pct_check;
        ALTER TABLE core_holdings ADD CONSTRAINT core_holdings_target_pct_check CHECK (target_pct >= 0 AND target_pct <= 80)`);
    await query(`
        CREATE TABLE IF NOT EXISTS core_settings (
            user_id          TEXT        PRIMARY KEY,
            enabled          BOOLEAN     NOT NULL DEFAULT false,
            cash_reserve_pct NUMERIC     NOT NULL DEFAULT 25 CHECK (cash_reserve_pct >= 10 AND cash_reserve_pct <= 80),
            updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    // 'satellite' sleeve (2026-10-18): momentum positions managed by satelliteService. They are
    // protected from the swing bot exactly like core, but kept out of the core list/settings.
    await query(`ALTER TABLE core_holdings ADD COLUMN IF NOT EXISTS sleeve TEXT NOT NULL DEFAULT 'core'`);
    _tableReady = true;
}

/** Active rows of every sleeve. On a DB error, serves the last good copy, else throws. */
async function _getAllRows(userId) {
    const key = String(userId);
    const hit = _cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.rows;
    try {
        await ensureTable();
        const r = await query(
            `SELECT symbol, target_pct::float AS "targetPct", note, sleeve FROM core_holdings WHERE user_id = $1 AND active`,
            [key]
        );
        const rows = r.rows.map(x => ({ ...x, symbol: x.symbol.toUpperCase() }));
        _cache.set(key, { at: Date.now(), rows });
        return rows;
    } catch (err) {
        // Never answer "no core" on a failed read — callers would then manage (stop, sell)
        // core positions as swing trades. Stale is safe; empty is not.
        if (hit) return hit.rows;
        throw err;
    }
}

/** The core sleeve only (core list, settings, rebalance, reports). */
async function getCoreRows(userId) {
    return (await _getAllRows(userId)).filter(r => (r.sleeve || 'core') === 'core');
}

/**
 * Every symbol the swing bot must leave alone: core AND satellite. Throws (or serves a stale
 * copy) on a failed read — never answers "none".
 */
async function getCoreSymbols(userId) {
    return new Set((await _getAllRows(userId)).map(r => r.symbol));
}

/** Satellite sleeve: replace the account's active satellite symbols (satelliteService). */
async function setSatelliteSymbols(userId, symbols) {
    await ensureTable();
    const uid = String(userId);
    const list = [...new Set(symbols.map(x => String(x).toUpperCase()))];
    for (const sym of list) {
        await query(
            `INSERT INTO core_holdings (user_id, symbol, target_pct, active, note, sleeve) VALUES ($1, $2, 0, true, 'momentum satellite', 'satellite')
             ON CONFLICT (user_id, symbol) DO UPDATE SET active = true, sleeve = 'satellite', target_pct = 0, note = 'momentum satellite'
             WHERE core_holdings.sleeve = 'satellite' OR NOT core_holdings.active`,
            [uid, sym]
        );
    }
    await query(`UPDATE core_holdings SET active = false WHERE user_id = $1 AND sleeve = 'satellite' AND NOT (symbol = ANY($2))`, [uid, list]);
    _cache.delete(uid);
}

/**
 * Bear sleeve (2026-11-20): inverse-ETF hedges and shorted stocks managed by bearSideService (paper).
 * Protected like core — a swing buy of a shorted symbol would silently cover the short. Never overrides
 * a core/satellite/options row (such symbols are excluded from shorting anyway).
 */
async function setBearSymbols(userId, symbols) {
    await ensureTable();
    const uid = String(userId);
    const list = [...new Set(symbols.map(x => String(x).toUpperCase()))];
    for (const sym of list) {
        await query(
            `INSERT INTO core_holdings (user_id, symbol, target_pct, active, note, sleeve) VALUES ($1, $2, 0, true, 'bear side (paper)', 'bear')
             ON CONFLICT (user_id, symbol) DO UPDATE SET active = true, sleeve = 'bear', target_pct = 0, note = 'bear side (paper)'
             WHERE core_holdings.sleeve = 'bear' OR NOT core_holdings.active`,
            [uid, sym]
        );
    }
    await query(`UPDATE core_holdings SET active = false WHERE user_id = $1 AND sleeve = 'bear' AND NOT (symbol = ANY($2))`, [uid, list]);
    _cache.delete(uid);
}

/**
 * Options sleeve (2026-10-26): an underlying with an open short put — and any shares delivered by
 * assignment — is protected from the swing bot like core (no swing buys, stops or exits on it).
 * Never overrides an existing core/satellite row.
 */
async function setOptionsProtected(userId, symbol, on, note = 'options income') {
    await ensureTable();
    const uid = String(userId), sym = String(symbol).toUpperCase();
    if (on) {
        await query(
            `INSERT INTO core_holdings (user_id, symbol, target_pct, active, note, sleeve) VALUES ($1, $2, 0, true, $3, 'options')
             ON CONFLICT (user_id, symbol) DO UPDATE SET active = true, sleeve = 'options', target_pct = 0, note = EXCLUDED.note
             WHERE core_holdings.sleeve = 'options' OR NOT core_holdings.active`, [uid, sym, note]);
    } else {
        await query(`UPDATE core_holdings SET active = false WHERE user_id = $1 AND symbol = $2 AND sleeve = 'options'`, [uid, sym]);
    }
    _cache.delete(uid);
}

function _clearCache() { _cache.clear(); }

async function getSettings(userId) {
    await ensureTable();
    const r = await query(`SELECT enabled, cash_reserve_pct::float AS "cashReservePct" FROM core_settings WHERE user_id = $1`, [String(userId)]);
    return r.rows[0] || { enabled: false, cashReservePct: 25 };
}

async function setEnabled(userId, enabled) {
    await ensureTable();
    await query(
        `INSERT INTO core_settings (user_id, enabled) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = NOW()`,
        [String(userId), !!enabled]
    );
    return getSettings(userId);
}

const MAX_SYMBOLS = 10, MAX_TOTAL_PCT = 80, MAX_SINGLE_PCT = 50;

/**
 * Replace the account's core list (Settings -> Save). Guards:
 *   - total <= 80% of equity, any one symbol <= 50%, at most 10 symbols, valid tickers;
 *   - a symbol the SWING bot currently holds can't become core (its swing stop is still
 *     resting at the broker and would sell the "core" position);
 *   - removing a symbol that is still held needs explicit release — removal hands the
 *     position to the swing bot, which may stop it out or sell it. Use 0% to keep holding.
 */
async function saveConfig(userId, { cashReservePct, holdings = [], releaseSymbols = [] } = {}) {
    await ensureTable();
    const uid = String(userId);
    const list = holdings.map(h => ({ symbol: String(h.symbol || '').trim().toUpperCase(), targetPct: Number(h.targetPct) }));
    const errors = [];
    if (list.length > MAX_SYMBOLS) errors.push(`At most ${MAX_SYMBOLS} core symbols.`);
    for (const h of list) {
        if (!/^[A-Z][A-Z.]{0,5}$/.test(h.symbol)) errors.push(`"${h.symbol}" is not a valid stock symbol.`);
        if (!(h.targetPct >= 0 && h.targetPct <= MAX_SINGLE_PCT)) errors.push(`${h.symbol}: target must be 0-${MAX_SINGLE_PCT}%.`);
    }
    if (new Set(list.map(h => h.symbol)).size !== list.length) errors.push('Each symbol can appear only once.');
    const total = list.reduce((sum, h) => sum + (h.targetPct || 0), 0);
    if (total > MAX_TOTAL_PCT) errors.push(`Total target is ${total}% — keep it at ${MAX_TOTAL_PCT}% or less so the swing bot has room.`);
    if (cashReservePct != null && !(cashReservePct >= 10 && cashReservePct <= 80)) errors.push('Cash reserve must be 10-80%.');

    const current = await query(`SELECT symbol FROM core_holdings WHERE user_id = $1 AND active AND sleeve = 'core'`, [uid]);
    const currentSet = new Set(current.rows.map(r => r.symbol.toUpperCase()));
    const held = await query(`SELECT UPPER(symbol) AS symbol FROM holdings WHERE user_id = $1 AND quantity > 0`, [uid]);
    const heldSet = new Set(held.rows.map(r => r.symbol));
    for (const h of list) {
        if (!currentSet.has(h.symbol) && heldSet.has(h.symbol)) {
            errors.push(`${h.symbol} is an open swing-bot position right now — add it to core after that swing trade closes.`);
        }
    }
    const newSet = new Set(list.map(h => h.symbol));
    const release = new Set(releaseSymbols.map(x => String(x).toUpperCase()));
    for (const sym of currentSet) {
        if (!newSet.has(sym) && heldSet.has(sym) && !release.has(sym)) {
            errors.push(`${sym} is still held. Set it to 0% to keep holding without buying more, or confirm release to hand it to the swing bot (which may set a stop or sell it).`);
        }
    }
    if (errors.length) { const e = new Error(errors.join(' ')); e.status = 400; e.errors = errors; throw e; }

    for (const h of list) {
        await query(
            `INSERT INTO core_holdings (user_id, symbol, target_pct, active) VALUES ($1, $2, $3, true)
             ON CONFLICT (user_id, symbol) DO UPDATE SET target_pct = EXCLUDED.target_pct, active = true, sleeve = 'core'`,
            [uid, h.symbol, h.targetPct]
        );
    }
    const removed = [...currentSet].filter(x => !newSet.has(x));
    if (removed.length) await query(`UPDATE core_holdings SET active = false WHERE user_id = $1 AND sleeve = 'core' AND symbol = ANY($2)`, [uid, removed]);
    if (cashReservePct != null) {
        await query(
            `INSERT INTO core_settings (user_id, cash_reserve_pct) VALUES ($1, $2)
             ON CONFLICT (user_id) DO UPDATE SET cash_reserve_pct = EXCLUDED.cash_reserve_pct, updated_at = NOW()`,
            [uid, cashReservePct]
        );
    }
    _cache.delete(uid);
    logger.info('[Core] Settings saved', { userId: uid, holdings: list, removed, cashReservePct });
    // A multi-day Core order on a stock that left Core or went to 0% stops now (2026-12-24). Never blocks the save.
    await require('./coreManualOrderService').onCoreTargetsChanged(uid, list)
        .catch(err => logger.warn('[Core] Could not stop multi-day orders after a target change', { userId: uid, error: err.message }));
    return { holdings: await getCoreRows(uid), settings: await getSettings(uid), released: removed };
}

const MIN_BUY_USD = 50;

/**
 * Buy core positions up toward their target weights. Fractional shares since 2026-10-26
 * (buyMarket used to parseInt the filled qty — fixed alongside; set CORE_FRACTIONAL=off to go
 * back to whole shares). Returns a list of what it bought/skipped.
 */
async function rebalanceCore(userId) {
    const rows = await getCoreRows(userId);
    if (!rows.length) return [];
    const brokerService = require('./brokerService');
    const dataProvider = require('./dataProvider');
    const account = await brokerService.getAccountInfo(userId);
    const equity = account.portfolioValue;
    let cash = Math.max(0, account.cashBalance ?? 0);
    const { cashReservePct } = await getSettings(userId);
    // Kept free for swing trades, plus any proceeds the user set aside with "keep as cash" on a Core sale
    // (2026-12-23, coreManualOrderService) so Core doesn't reinvest them.
    // Fail closed: if the set-aside amount can't be read, buy nothing today rather than spend it.
    const manual = require('./coreManualOrderService');
    await manual.syncKeepCash(userId).catch(err => logger.warn('[Core] Keep-cash sync failed', { userId, error: err.message }));
    let heldCash;
    try { heldCash = await manual.getHeldCash(userId); } catch (err) {
        logger.warn('[Core] Set-aside cash unreadable — skipping buys today', { userId, error: err.message });
        return [{ action: 'held_cash_unreadable' }];
    }
    const reserve = equity * cashReservePct / 100 + heldCash;
    // 2026-12-24 (cold review of multi-day orders): cash promised to resting buy orders isn't free — Alpaca's cash
    // doesn't drop while a limit buy waits. Fail closed like held cash: if unreadable, buy nothing this run.
    let skip;
    try {
        cash = Math.max(0, cash - await manual.openBuyNotional(userId));
        skip = await manual.coreSkipSymbols(userId);
    } catch (err) {
        logger.warn('[Core] Open orders / manual Core orders unreadable — skipping buys this run', { userId, error: err.message });
        return [{ action: 'open_orders_unreadable' }];
    }
    // Per-order cap: the platform-wide MAX_BOT_INVESTMENT_USD only. The account's
    // maxOrderNotional is a SWING-trade size limit (paper $500, kmadined $900) — applied to
    // core it made SPY (~$770/share) unbuyable forever (found 2026-10-19, first live run).
    // Core is already bounded by its target %, the cash reserve and this cap; large targets
    // still build over several days.
    const maxOrderUsd = parseFloat(process.env.MAX_BOT_INVESTMENT_USD || '5000') * 0.98;
    const positions = await brokerService.getPositions(userId);
    const held = Object.fromEntries(positions.map(p => [String(p.symbol).toUpperCase(), parseFloat(p.marketValue || 0)]));
    // Cash-sweep shares (coreAddonsService, paper only) sit in the same symbol but are not core —
    // count only the core part toward the target.
    const addons = require('./coreAddonsService');
    const { sweepQty } = await addons.getAddonSettings(userId).catch(() => ({ sweepQty: 0 }));
    if (sweepQty > 0 && held[addons.SWEEP_SYMBOL] != null) {
        const pos = positions.find(p => String(p.symbol).toUpperCase() === addons.SWEEP_SYMBOL);
        const px = pos && parseFloat(pos.qty) > 0 ? parseFloat(pos.marketValue) / parseFloat(pos.qty) : 0;
        held[addons.SWEEP_SYMBOL] = Math.max(0, held[addons.SWEEP_SYMBOL] - sweepQty * px);
    }
    const fractional = String(process.env.CORE_FRACTIONAL || 'on').toLowerCase() !== 'off';
    const actions = [];

    for (const row of rows) {
        if (!(row.targetPct > 0)) { actions.push({ symbol: row.symbol, action: 'hold_only' }); continue; }
        // The user has their own limit order working on this stock (multi-day, or a one-day buy scheduled/resting today).
        if (skip.has(row.symbol)) { actions.push({ symbol: row.symbol, action: 'user_limit_order' }); continue; }
        const target = equity * row.targetPct / 100;
        const current = held[row.symbol] || 0;
        const gap = target - current;
        if (gap < Math.max(MIN_BUY_USD, target * 0.10)) { actions.push({ symbol: row.symbol, action: 'at_target', current, target }); continue; }
        // A buy from earlier today may still be resting (day limit order) — its shares aren't
        // in positions yet, so buying again would double up. Wait for it instead.
        const open = await brokerService.getOpenOrders(userId, row.symbol);
        if (open.some(o => o.side === 'buy')) { actions.push({ symbol: row.symbol, action: 'pending_order', current, target }); continue; }
        const spendable = Math.min(gap, cash - reserve, maxOrderUsd);
        const quote = await dataProvider.getQuote(row.symbol);
        const price = quote?.price;
        const raw = price > 0 ? spendable / (price * 1.005) : 0;
        const qty = fractional ? Math.floor(raw * 10000) / 10000 : Math.floor(raw);
        if (!(qty > 0) || qty * price < MIN_BUY_USD || (!fractional && qty < 1)) { actions.push({ symbol: row.symbol, action: 'no_cash', current, target, cash, reserve }); continue; }
        try {
            const res = await brokerService.buyMarket(userId, row.symbol, qty, {
                executedBy: 'CORE', reason: 'Core holding rebalance',
                safetyOptions: { enforceNotionalLimit: false }, // swing per-order limit doesn't apply to core (see maxOrderUsd)
            });
            const spent = (res.filledQty || 0) * (res.filledAvgPrice || price);
            cash -= spent;
            actions.push({ symbol: row.symbol, action: 'bought', qty: res.filledQty, price: res.filledAvgPrice, status: res.status, target });
            logger.info('[Core] Bought toward target', { userId, symbol: row.symbol, qty: res.filledQty, price: res.filledAvgPrice, targetUsd: Math.round(target), status: res.status });
        } catch (err) {
            actions.push({ symbol: row.symbol, action: 'failed', error: err.message });
            logger.warn('[Core] Buy failed', { userId, symbol: row.symbol, error: err.message });
        }
    }
    return actions;
}

/** Scheduler tick (every 5 min): once per trading day after 10:00 ET for enabled accounts. */
const _ranOn = new Set();
async function runDailyRebalance(now = new Date()) {
    await ensureTable();
    const ids = (await query(`SELECT user_id FROM core_settings WHERE enabled`)).rows.map(r => r.user_id);
    if (!ids.length) return;
    const { isMarketOpen } = require('../utils/marketCalendar');
    if (!isMarketOpen(now)) return;
    const et = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(now);
    const etMin = parseInt(et.find(p => p.type === 'hour').value, 10) * 60 + parseInt(et.find(p => p.type === 'minute').value, 10);
    if (etMin < 10 * 60) return; // let the open settle
    const etDate = now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    for (const userId of ids) {
        // Cash sweep (paper only) checks every tick: cash may be needed back for a swing buy any time.
        await require('./coreAddonsService').runSweepTick(userId, now).catch(err =>
            logger.warn('[CoreSweep] Tick failed', { userId, error: err.message }));
        const key = `${userId}:${etDate}`;
        if (_ranOn.has(key)) continue;
        _ranOn.add(key); // once a day even if it fails — a retry loop on a broker error is worse
        await require('./coreAddonsService').runDrawdownCheck(userId).catch(err =>
            logger.warn('[CoreDrawdown] Check failed', { userId, error: err.message }));
        try {
            const actions = await rebalanceCore(userId);
            const bought = actions.filter(a => a.action === 'bought');
            if (bought.length) {
                const alertService = require('./telegramAlertService');
                alertService.sendMessage(userId, `🏛️ *Core holdings* — bought ${bought.map(b => `${b.qty} ${b.symbol} @ $${Number(b.price).toFixed(2)}`).join(', ')}`).catch(() => {});
            }
        } catch (err) {
            logger.warn('[Core] Daily rebalance failed', { userId, error: err.message });
        }
    }
}

/** Core vs swing split for reports: core market value, cost, unrealized P&L. */
async function coreSummary(userId) {
    const rows = await getCoreRows(userId);
    if (!rows.length) return null;
    const syms = rows.map(r => r.symbol);
    const r = await query(
        `SELECT symbol, quantity::float AS qty, average_price::float AS avg, current_price::float AS px, market_value::float AS mv, gain_loss::float AS pl, updated_at AS "asOf"
         FROM holdings WHERE user_id = $1 AND symbol = ANY($2) AND quantity > 0`,
        [userId, syms]
    );
    const value = r.rows.reduce((s, x) => s + (x.mv || 0), 0);
    const pl = r.rows.reduce((s, x) => s + (x.pl || 0), 0);
    return { positions: r.rows, value, unrealizedPl: pl, cost: value - pl };
}

async function _addonStatus(userId, symbols) {
    try {
        const addons = require('./coreAddonsService');
        const [a, income] = await Promise.all([addons.getAddonSettings(userId), addons.incomeAndTax(userId, symbols)]);
        let sweepAllowed = false;
        try { sweepAllowed = (await require('./userDatabaseService').getUserAlpacaCredentials(userId)).isPaper !== false; } catch (_) {}
        return {
            sweep: { enabled: a.sweepEnabled, qty: a.sweepQty, symbol: addons.SWEEP_SYMBOL, allowed: sweepAllowed },
            drawdown: { peakIndex: a.ddPeakIndex, alertedLevel: a.ddAlertLevel },
            dividends: income.dividends, longTerm: income.longTerm,
        };
    } catch (err) {
        return { error: err.message };
    }
}

/**
 * Where every dollar of the account sits (2026-11-16): core, cash-sweep SGOV (not core), swing positions, option
 * contracts (sold puts are negative: the cost to close them), cash.
 * "other" is whatever the broker's equity doesn't match (normally ~0; non-zero means a pending settlement or a
 * position type we don't classify). Pure — unit-tested.
 */
function accountBreakdown({ positions, coreSymbols, equity, cash, sweepSymbol = 'SGOV', sweepQty = 0 }) {
    let core = 0, sweep = 0, swing = 0, swingCount = 0, options = 0, optionsCount = 0, collateral = 0, shorts = 0, shortCount = 0;
    for (const p of positions) {
        const sym = String(p.symbol).toUpperCase(), qty = parseFloat(p.qty) || 0, mv = parseFloat(p.marketValue) || 0;
        // Option contracts (OCC symbols) — sold puts show a negative value: what it would cost to buy them back.
        const occ = sym.match(/^[A-Z]{1,6}\d{6}([CP])(\d{8})$/);
        if (occ) {
            options += mv; optionsCount++;
            if (occ[1] === 'P' && qty < 0) collateral += Number(occ[2]) / 1000 * 100 * Math.abs(qty); // cash held back for a sold put
            continue;
        }
        // Shorted stock (paper bear side, 2026-11-20): negative value = the cost to buy it back.
        if (qty < 0) { shorts += mv; shortCount++; continue; }
        if (!(qty > 0)) continue;
        if (coreSymbols.has(sym)) {
            const sw = sym === sweepSymbol && sweepQty > 0 ? Math.min(mv, mv / qty * sweepQty) : 0;
            sweep += sw; core += mv - sw;
        } else if (sym === sweepSymbol && sweepQty > 0) {
            sweep += mv;
        } else { swing += mv; swingCount++; }
    }
    const pct = v => equity ? +(v / equity * 100).toFixed(1) : null;
    const other = equity - core - sweep - swing - options - shorts - (cash || 0);
    return {
        core: { usd: +core.toFixed(2), pct: pct(core) }, sweep: { usd: +sweep.toFixed(2), pct: pct(sweep) },
        swing: { usd: +swing.toFixed(2), pct: pct(swing), count: swingCount }, cash: { usd: +(cash || 0).toFixed(2), pct: pct(cash || 0) },
        options: { usd: +options.toFixed(2), pct: pct(options), count: optionsCount, collateralUsd: +collateral.toFixed(2) },
        shorts: { usd: +shorts.toFixed(2), pct: pct(shorts), count: shortCount },
        // cash not tied up as put collateral or owed back on shorts (short-sale proceeds are not free cash)
        freeCashUsd: +Math.max(0, (cash || 0) - collateral + shorts).toFixed(2),
        other: { usd: +other.toFixed(2), pct: pct(other) },
    };
}

/** Everything the Settings screen shows. */
async function getStatus(userId) {
    const [settings, rows] = await Promise.all([getSettings(userId), getCoreRows(userId)]);
    const summary = await coreSummary(userId).catch(() => null);
    let equity = null, cash = null, live = null;
    const broker = require('./brokerService');
    try {
        const acct = await broker.getAccountInfo(userId);
        equity = acct.portfolioValue; cash = acct.cashBalance;
    } catch (_) { /* the screen still loads without live account numbers */ }
    try { live = await broker.getPositions(userId); } catch (_) { live = null; }
    // Prefer the broker's live positions (one consistent moment); fall back to the DB copy with its own timestamp.
    const liveAt = new Date().toISOString();
    const bySym = live
        ? Object.fromEntries(live.filter(p => parseFloat(p.qty) > 0).map(p => [String(p.symbol).toUpperCase(),
            { qty: parseFloat(p.qty), avg: p.avgEntryPrice ?? null, px: p.currentPrice ?? null, mv: parseFloat(p.marketValue) || 0,
              pl: p.unrealizedPL ?? p.unrealizedPl ?? 0, asOf: liveAt, source: 'broker (live)' }]))
        : Object.fromEntries((summary?.positions || []).map(p => [p.symbol.toUpperCase(), { ...p, source: 'saved copy' }]));
    const coreSet = new Set(rows.map(r => r.symbol));
    const addons = await _addonStatus(userId, rows.map(r => r.symbol));
    const breakdown = live && equity ? accountBreakdown({ positions: live, coreSymbols: coreSet, equity, cash,
        sweepSymbol: addons?.sweep?.symbol, sweepQty: addons?.sweep?.qty || 0 }) : null;
    const coreValue = rows.reduce((sum, r) => sum + (bySym[r.symbol]?.mv || 0), 0);
    const corePl = rows.reduce((sum, r) => sum + (bySym[r.symbol]?.pl || 0), 0);
    const heldCashUsd = await require('./coreManualOrderService').getHeldCash(userId).catch(() => 0);
    return {
        settings: { ...settings, heldCashUsd },
        equity, cash,
        totalTargetPct: rows.reduce((sum, r) => sum + r.targetPct, 0),
        holdings: rows.map(r => {
            const p = bySym[r.symbol];
            return {
                symbol: r.symbol, targetPct: r.targetPct, note: r.note || null,
                targetUsd: equity != null ? +(equity * r.targetPct / 100).toFixed(2) : null,
                qty: p?.qty ?? 0, avgPrice: p?.avg ?? null, price: p?.px ?? null,
                value: p?.mv ?? 0, unrealizedPl: p?.pl ?? 0,
                priceAsOf: p?.asOf ?? null, priceSource: p?.source ?? null,
                currentPct: equity ? +((p?.mv ?? 0) / equity * 100).toFixed(1) : null,
            };
        }),
        totals: { value: coreValue, unrealizedPl: corePl, cost: coreValue - corePl },
        breakdown,
        limits: { maxSymbols: MAX_SYMBOLS, maxTotalPct: MAX_TOTAL_PCT, maxSinglePct: MAX_SINGLE_PCT },
        addons,
    };
}

module.exports = {
    ensureTable, getCoreRows, getCoreSymbols, setSatelliteSymbols, setBearSymbols, setOptionsProtected, getSettings, setEnabled, saveConfig, getStatus,
    rebalanceCore, runDailyRebalance, coreSummary, accountBreakdown, _clearCache,
};
