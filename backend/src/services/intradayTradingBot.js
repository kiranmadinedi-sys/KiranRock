/**
 * Blitz — Intraday Trading Bot
 *
 * Deliberately narrow scope for a first version: a small, fixed, highly
 * liquid symbol list (same shape as the options bot's PREWARM_UNIVERSE),
 * a simple momentum/volume score, market-order entries with a resting
 * broker-side protective stop, and software-monitored take-profit + EOD
 * flatten. All market data goes through dataProvider.js, so it inherits
 * the existing shared Alpaca throttle and 60s quote cache for free — this
 * bot cannot add new external API load beyond what already exists.
 */

const dataProvider = require('./dataProvider');
const intradayDb = require('./intradayDatabaseService');
const capitalCoordinator = require('./capitalCoordinator');
const intradayBroker = require('./intradayBrokerService');
const userCycleMutex = require('./userCycleMutex');
const brokerService = require('./brokerService');
const dynamicUniverseService = require('./dynamicUniverseService');
const { logger } = require('../utils/logger');

// Modest expansion (2026-08-11): added 8 similarly mega-cap, high-volume,
// tight-spread names spanning more sectors/price points than the original
// tech-heavy 10 — still small enough to stay within dataProvider's shared
// 60s quote cache without meaningfully adding new external API load.
const UNIVERSE = [
    'SPY', 'QQQ', 'AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'TSLA', 'AMD', 'GOOGL',
    'JPM', 'V', 'AVGO', 'XOM', 'BAC', 'WMT', 'DIS', 'INTC'
];

// Dynamic layer (2026-08-11): on top of the fixed liquid core above, pull in
// up to this many of today's actual movers (day_gainers/most_actives, tagged
// isVelocity by dynamicUniverseService's already-running hourly refresh for
// the swing bot). Zero new API calls -- reads a cache someone else already
// built. Falls back to just the fixed UNIVERSE when that cache is empty or
// stale (e.g. Yahoo rate-limited), which is the same behavior as before this
// change, so this can never make Blitz's tradeable universe worse, only
// occasionally wider.
const MAX_DYNAMIC_MOVERS = 8;
const _blackoutLogged = new Set(); // log an event-window skip once per user per window per day, not every minute

/**
 * Simple momentum + volume score, 0-100. Not trying to match swing's much
 * richer multi-factor scoring — Blitz's whole premise is a narrower, faster,
 * intraday-specific read, not a smaller copy of ARROW.
 */
function scoreCandidate(quote) {
    const changePct = quote.changePercent || 0;
    const volRatio = quote.avgVolume > 0 ? (quote.volume / quote.avgVolume) : 1;

    let score = 50;
    score += Math.max(-25, Math.min(25, changePct * 5));       // momentum, capped +-25
    score += Math.max(-15, Math.min(15, (volRatio - 1) * 15)); // volume confirmation, capped +-15
    return Math.round(Math.max(0, Math.min(100, score)));
}

// No new entries from 15:45 ET for accounts that flatten at end of day. scanForUser had no
// time check at all and kept opening positions until the 16:00 close — after the 15:50
// flatten had already run — so those were held overnight on ANY day. Found 2026-10-06: a
// fresh 102-share NOK entry at 15:59 ET. 15:45 leaves the 15:50 flatten window to close
// whatever's left.
// Early-close days (1:00 PM) move it to 12:45 with the 12:50 flatten (calendar fix 2026-11-22).
const ENTRY_CUTOFF_ET_MIN = 15 * 60 + 45;
function _pastEntryCutoff(now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hour12: false
    }).formatToParts(now);
    const h = parseInt(parts.find(p => p.type === 'hour').value, 10);
    const m = parseInt(parts.find(p => p.type === 'minute').value, 10);
    const { marketCloseMinutesET } = require('../utils/marketCalendar');
    const cutoff = ENTRY_CUTOFF_ET_MIN - (16 * 60 - marketCloseMinutesET(now));
    return h * 60 + m >= cutoff;
}

async function scanForUser(user) {
    const config = user; // getActiveUsers() already joins intraday_config columns onto the user row
    if (config.force_flat_eod && _pastEntryCutoff()) return { opportunities: 0, trades: 0 };
    const openPositions = await intradayDb.getPositions(user.id);

    if (openPositions.length >= config.max_open_positions) return { opportunities: 0, trades: 0 };

    const tradesToday = await intradayDb.getTodayTradeCount(user.id);
    if (tradesToday >= config.max_daily_trades) return { opportunities: 0, trades: 0 };

    const todayPnl = await intradayDb.getTodayPnl(user.id);
    if (todayPnl <= parseFloat(config.daily_loss_limit)) {
        logger.warn('[Blitz] Daily loss limit reached — skipping new entries', { userId: user.id, todayPnl });
        return { opportunities: 0, trades: 0 };
    }

    // Scheduled macro events (2026-11-28): no new entries in the minutes around a Fed decision
    // or the open on a CPI / jobs-report day. With 1% stops those swings stop Blitz out on noise.
    // Exits / stops / EOD flatten run in monitorPositionsForUser and are untouched.
    const blackout = require('../utils/macroEventCalendar').blitzEventBlackout();
    if (blackout.blocked) {
        const key = `${user.id}:${new Date().toDateString()}:${blackout.reason}`;
        if (!_blackoutLogged.has(key)) {
            logger.info('[Blitz] Event window — skipping new entries', { userId: user.id, reason: blackout.reason });
            _blackoutLogged.add(key);
        }
        return { opportunities: 0, trades: 0 };
    }

    const heldSymbols = new Set(openPositions.map(p => p.symbol));
    let opportunities = 0;
    let tradesExecuted = 0;
    let capitalDeployed = 0;

    // Cross-strategy cooldown check — added 2026-09-14. Blitz and the swing
    // bot (enhancedAITradingBot.js) trade the same account's real capital but
    // ran as fully independent pipelines: Blitz had no idea the swing bot had
    // just hard-stopped out of a symbol as too risky. Found live: SOXL and
    // ORCL both got bought back by Blitz within 30-60 min of a swing-bot
    // stop-loss exit on the exact same symbol, immediately losing again.
    // capitalCoordinator already does this same cross-strategy join for
    // capital ("swingCommitted" below) — this is the equivalent for risk.
    // Deliberately simple (no reasoned-recovery bypass like the swing bot's
    // own 2-day/5% check) since Blitz operates on a completely different,
    // much faster timescale — respect the cooldown while it's active, full
    // stop, and let it naturally expire same as it does for swing re-entries.
    const cooldownSymbols = new Set();
    try {
        const cooldownPrefix = `COOLDOWN_${user.id}_`;
        const cooldownRes = await require('../config/database').query(
            `SELECT symbol FROM asset_blacklist
             WHERE symbol LIKE $1 AND (expires_at IS NULL OR expires_at > NOW())`,
            [`${cooldownPrefix}%`]
        );
        for (const row of cooldownRes.rows) {
            cooldownSymbols.add(row.symbol.slice(cooldownPrefix.length).toUpperCase());
        }
    } catch (err) {
        logger.debug('[Blitz] Cooldown lookup failed — proceeding without it', { userId: user.id, error: err.message });
    }

    const movers = dynamicUniverseService.getIntradayMovers()
        .map(s => s.symbol)
        .filter(s => !UNIVERSE.includes(s))
        .slice(0, MAX_DYNAMIC_MOVERS);
    if (movers.length > 0) {
        logger.debug('[Blitz] Including today\'s movers in scan', { userId: user.id, movers });
    }
    const scanUniverse = [...UNIVERSE, ...movers];

    for (const symbol of scanUniverse) {
        if (heldSymbols.has(symbol)) continue;
        if (openPositions.length + tradesExecuted >= config.max_open_positions) break;
        if (cooldownSymbols.has(symbol.toUpperCase())) {
            logger.info('[Blitz] Skipping — swing bot stop-loss cooldown active on this symbol', {
                userId: user.id, symbol
            });
            continue;
        }

        let quote;
        try {
            quote = await dataProvider.getQuote(symbol);
        } catch {
            continue;
        }
        if (!quote || !quote.price) continue;

        const score = scoreCandidate(quote);
        if (score < config.min_score) continue;
        opportunities++;

        // Capital check — Blitz's own ceiling, then the cross-strategy carve-out.
        const positionNotional = Math.min(parseFloat(config.max_position_notional), parseFloat(config.allocation_amount));
        const quantity = Math.floor(positionNotional / quote.price);
        if (quantity < 1) continue;

        const executed = await userCycleMutex.withUserLock(`blitz:${user.id}`, async () => {
            const intradayCommitted = await intradayDb.getCommittedCapital(user.id);
            if (intradayCommitted + (quantity * quote.price) > parseFloat(config.allocation_amount)) {
                return false; // would exceed Blitz's own fixed allocation
            }

            let realBuyingPower;
            try {
                const acct = await brokerService.getAccountInfo(user.id);
                realBuyingPower = acct?.buyingPower ?? acct?.cashBalance ?? 0;
            } catch {
                return false; // can't confirm real buying power — skip rather than guess
            }
            const swingCommitted = await capitalCoordinator.getSwingCommittedCapital(user.id);
            const trueAvailable = realBuyingPower - swingCommitted - intradayCommitted;
            if (trueAvailable < quantity * quote.price) return false;

            await intradayBroker.buyIntraday(user.id, symbol, quantity, {
                stopLossPercent: parseFloat(config.stop_loss_percent),
                takeProfitPercent: parseFloat(config.take_profit_percent)
            });
            return true;
        });

        if (executed) {
            tradesExecuted++;
            capitalDeployed += quantity * quote.price;
        }
    }

    await intradayDb.logCycle(user.id, {
        success: true, tradesExecuted, capitalDeployed, opportunitiesFound: opportunities,
        message: `Scan complete: ${opportunities} candidates, ${tradesExecuted} entries`
    });

    return { opportunities, trades: tradesExecuted };
}

async function monitorPositionsForUser(user) {
    const positions = await intradayDb.getPositions(user.id);

    for (const pos of positions) {
        let quote;
        try {
            quote = await dataProvider.getQuote(pos.symbol);
        } catch {
            continue;
        }
        if (!quote || !quote.price) continue;

        await intradayDb.updatePositionPrice(user.id, pos.symbol, quote.price);

        // Broker-side stop already protects the hard downside; this loop only
        // needs to catch the software-monitored take-profit (and act as a
        // backstop if the resting stop was ever missing for some reason).
        const hitTakeProfit = pos.take_profit_price && quote.price >= parseFloat(pos.take_profit_price);
        const hitStopBackstop = pos.stop_loss_price && quote.price <= parseFloat(pos.stop_loss_price);

        if (hitTakeProfit || hitStopBackstop) {
            await userCycleMutex.withUserLock(`blitz:${user.id}`, () =>
                intradayBroker.sellIntraday(user.id, pos.symbol, {
                    exitReason: hitTakeProfit ? 'take-profit' : 'stop-loss-backstop'
                })
            ).catch(err => logger.error('[Blitz] Exit failed', { userId: user.id, symbol: pos.symbol, err: err.message }));
        }
    }
}

async function forceFlattenUser(user) {
    if (!user.force_flat_eod) return;
    const positions = await intradayDb.getPositions(user.id);
    for (const pos of positions) {
        await userCycleMutex.withUserLock(`blitz:${user.id}`, () =>
            intradayBroker.sellIntraday(user.id, pos.symbol, { exitReason: 'eod-flatten' })
        ).catch(err => logger.error('[Blitz] EOD flatten failed', { userId: user.id, symbol: pos.symbol, err: err.message }));
    }
}

module.exports = { scanForUser, monitorPositionsForUser, forceFlattenUser, UNIVERSE };
