const axios = require('axios');
const { logger } = require('../utils/logger');
const wa = require('./whatsappAlertService'); // parallel WhatsApp channel — fire-and-forget

/**
 * Telegram Alert Service
 * Sends real-time alerts for important trading events
 */

// Get bot token and chat ID from environment or database
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_API_URL = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}`;

// Admin (kmadined) needs end-to-end visibility regardless of whether the
// user an alert is about has connected their own Telegram yet — most users
// don't have a telegram_chat_id set at all today, so without this, the
// admin would see nothing about their trades until they individually link.
const ADMIN_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

function getFrontendBaseUrl() {
    const explicit = process.env.FRONTEND_BASE_URL || process.env.PUBLIC_APP_URL;
    if (explicit) return explicit.replace(/\/$/, '');

    const origins = String(process.env.CORS_ORIGINS || '').split(',').map(v => v.trim()).filter(Boolean);
    if (origins.length > 0) return origins[0].replace(/\/$/, '');

    return 'http://localhost:3000';
}

/**
 * Send Telegram message
 * @param {string} chatId - Telegram chat ID
 * @param {string} message - Message text
 * @param {string} parseMode - Message format ('Markdown' or 'HTML')
 */
// Telegram rejects any message over 4096 characters with a 400, and the plain-text retry
// below fails the same way — the 7 AM daily report never reached two chats on 2026-11-05.
// Long messages go out in parts split at line breaks.
const TELEGRAM_MAX_CHARS = 4000;

function splitTelegramMessage(message, max = TELEGRAM_MAX_CHARS) {
    const parts = [];
    let rest = String(message);
    while (rest.length > max) {
        let cut = rest.lastIndexOf('\n', max);
        if (cut < max / 2) cut = max;
        parts.push(rest.slice(0, cut));
        rest = rest.slice(cut).replace(/^\n/, '');
    }
    parts.push(rest);
    return parts;
}

async function sendTelegramMessage(chatId, message, parseMode = 'Markdown', _part = false) {
    // Copy every message to the Reports page (2026-11-07) — once, before any splitting.
    if (!_part) require('./reportArchiveService').archiveTelegram({ chatId, body: message, parseMode });
    if (message && message.length > TELEGRAM_MAX_CHARS) {
        let ok = true;
        for (const part of splitTelegramMessage(message)) ok = (await sendTelegramMessage(chatId, part, parseMode, true)) && ok;
        return ok;
    }
    try {
        if (!TELEGRAM_BOT_TOKEN) {
            logger.warn('Telegram bot token not configured');
            return false;
        }
        return await _postOnce(chatId, message, parseMode);
    } catch (error) {
        logger.error('Failed to send Telegram alert', { error: error.message, reason: error.response?.data?.description, chatId });
        if (_neverReachedTelegram(error)) _queueRetry(chatId, message, parseMode);
        return false;
    }
}

/** One send attempt (with the plain-text fallback); throws on failure. */
async function _postOnce(chatId, message, parseMode) {
    try {
        // These calls are awaited directly in the trading bot's critical path
        // (right after a trade executes, before it moves to the next stock) —
        // axios has no default timeout, so a slow/hung Telegram API could stall
        // the trading cycle indefinitely. Bounded here so a Telegram outage can
        // only ever cost a few seconds, never contribute to a cycle timeout.
        const response = await axios.post(`${TELEGRAM_API_URL}/sendMessage`, {
            chat_id: chatId,
            text: message,
            parse_mode: parseMode
        }, { timeout: 8000 });
        logger.info('Telegram alert sent', { chatId, success: response.data.ok });
        return response.data.ok;
    } catch (err) {
        // 400 = Telegram rejected the Markdown formatting — retry as plain text so
        // the message is never silently lost due to a formatting edge case.
        if (err.response?.status === 400 && parseMode) {
            logger.warn('Telegram Markdown parse failed, retrying as plain text', { chatId, status: 400 });
            const plain = await axios.post(`${TELEGRAM_API_URL}/sendMessage`, {
                chat_id: chatId,
                text: message.replace(/[*_`\[\]]/g, '')   // strip Markdown symbols
            }, { timeout: 8000 });
            logger.info('Telegram alert sent (plain fallback)', { chatId, success: plain.data.ok });
            return plain.data.ok;
        }
        throw err;
    }
}

// Retry after an internet drop (2026-12-13). The home WiFi's DNS fails for minutes at a
// time; 65 alerts were lost in the week to Dec 13, because a failed send was only
// logged. Messages that certainly never reached Telegram (name lookup or connection
// failed) are kept for up to 30 minutes and resent with their original time. A read
// timeout or reset is NOT retried: Telegram may already have delivered that message,
// and a duplicate trade alert is worse than a missing one.
const RETRY_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT']);
const RETRY_MAX_AGE_MS = 30 * 60 * 1000;
const RETRY_EVERY_MS = 60 * 1000;
const RETRY_MAX_QUEUED = 200;
const _retryQueue = [];
let _retryTimer = null;

function _neverReachedTelegram(err) {
    return !err?.response && RETRY_CODES.has(err?.code);
}

function _queueRetry(chatId, message, parseMode, now = Date.now()) {
    if (_retryQueue.length >= RETRY_MAX_QUEUED) {
        logger.warn('[Telegram] Retry queue full — dropping the oldest message', { queued: _retryQueue.length });
        _retryQueue.shift();
    }
    _retryQueue.push({ chatId, message, parseMode, failedAt: now });
    if (!_retryTimer) {
        _retryTimer = setInterval(() => { _flushRetries().catch(() => {}); }, RETRY_EVERY_MS);
        _retryTimer.unref?.();
    }
}

function _delayedLabel(failedAt) {
    const t = new Date(failedAt).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' });
    return `(delayed: from ${t} CT, internet was down)\n`;
}

/** Resend queued messages in order; stop at the first failure (still offline). */
async function _flushRetries(now = Date.now()) {
    while (_retryQueue.length) {
        const item = _retryQueue[0];
        if (now - item.failedAt > RETRY_MAX_AGE_MS) {
            _retryQueue.shift();
            logger.warn('[Telegram] Gave up resending an alert after 30 minutes', { chatId: item.chatId });
            continue;
        }
        try {
            await _postOnce(item.chatId, _delayedLabel(item.failedAt) + item.message, item.parseMode);
            _retryQueue.shift();
            logger.info('[Telegram] Resent a delayed alert', { chatId: item.chatId, delayMin: Math.round((now - item.failedAt) / 60000) });
        } catch (err) {
            if (!_neverReachedTelegram(err)) {
                _retryQueue.shift();   // Telegram answered with an error: retrying won't help
                logger.warn('[Telegram] Delayed alert rejected — dropped', { chatId: item.chatId, error: err.message });
                continue;
            }
            return;
        }
    }
    if (_retryTimer) { clearInterval(_retryTimer); _retryTimer = null; }
}

/**
 * Get user's Telegram chat ID from database
 */
async function getUserTelegramChatId(userId) {
    const { query } = require('../config/database');
    try {
        const result = await query(
            'SELECT telegram_chat_id FROM users WHERE id = $1',
            [userId]
        );
        return result.rows[0]?.telegram_chat_id;
    } catch (error) {
        logger.error('Failed to get user Telegram chat ID', { userId, error: error.message });
        return null;
    }
}

// 5-minute cache — avoids a DB hit on every alert for the same user
const _userInfoCache = new Map();
async function getUserInfo(userId) {
    const cached = _userInfoCache.get(userId);
    if (cached && Date.now() < cached.expiresAt) return cached.info;
    const { query } = require('../config/database');
    try {
        const r = await query('SELECT username, email FROM users WHERE id = $1', [userId]);
        const username = r.rows[0]?.username || r.rows[0]?.email || 'unknown';
        const shortId  = String(userId).slice(0, 8);
        const info = { display: `${username} \`(${shortId}...)\`` };
        _userInfoCache.set(userId, { info, expiresAt: Date.now() + 300_000 });
        return info;
    } catch (_) {
        return { display: `\`${String(userId).slice(0, 8)}...\`` };
    }
}

/**
 * Sends to the user's own chat (if linked) AND always also to the admin
 * chat, so kmadined keeps full visibility regardless of whether the user an
 * alert concerns has connected their own Telegram yet. Skips the duplicate
 * when the user's own chat already IS the admin chat (kmadined's own
 * alerts, or the "user" test account which currently shares kmadined's
 * chat ID).
 */
async function sendToUserAndAdmin(chatId, message) {
    const sends = [];
    if (chatId) sends.push(sendTelegramMessage(chatId, message));
    if (ADMIN_CHAT_ID && ADMIN_CHAT_ID !== chatId) sends.push(sendTelegramMessage(ADMIN_CHAT_ID, message));
    await Promise.all(sends);
}

/**
 * Admin-only, single send — for operational/system status messages (cache
 * warmed, ingestion complete, scan health) that concern running the platform,
 * not any individual trader's account. Never loop this over every user.
 */
async function sendAdminMessage(message, parseMode = 'Markdown') {
    if (!ADMIN_CHAT_ID) return false;
    return sendTelegramMessage(ADMIN_CHAT_ID, message, parseMode);
}

/**
 * Sends the SAME message to each of the given users' own chats, plus exactly
 * ONE copy to admin — for genuine broadcasts (market open/close, VIX spikes,
 * pre-market gap briefings) where every recipient sees identical content.
 * Looping sendMessage()/sendToUserAndAdmin() per user here would cc admin
 * once per recipient instead of once total.
 */
async function broadcastToUsers(userIds, message) {
    const sends = userIds.map(async (userId) => {
        const chatId = await getUserTelegramChatId(userId);
        if (chatId && chatId !== ADMIN_CHAT_ID) {
            await sendTelegramMessage(chatId, message).catch(() => {});
        }
    });
    sends.push(sendAdminMessage(message));
    await Promise.allSettled(sends);
}

/**
 * Send a plain message to a user's Telegram (used by scheduler & health check).
 */
async function sendMessage(userId, message) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return false;
    await sendToUserAndAdmin(chatId, message);
    return true;
}

// 60-second cache: multiple alerts firing in the same event (BUY + stop-loss cascade)
// would otherwise each hit the DB with the same holdings query.
const _holdingsLineCache = new Map(); // userId → { line: string, expiresAt: number }

/**
 * Clears the holdings line cache for a user so the next alert reflects
 * the current (post-sell) portfolio. Call this immediately after any sell.
 */
function invalidateHoldingsCache(userId) {
    _holdingsLineCache.delete(userId);
}

/**
 * Returns a formatted single line showing open holding symbols, e.g.
 *   📦 Holdings: AAPL, MSFT, TSLA (3 open)
 * Falls back silently to an empty string on any error.
 */
async function getHoldingsLine(userId) {
    const cached = _holdingsLineCache.get(userId);
    if (cached && Date.now() < cached.expiresAt) return cached.line;

    const { query } = require('../config/database');
    try {
        const res = await query(
            `SELECT symbol FROM holdings WHERE user_id = $1 AND quantity > 0 ORDER BY symbol`,
            [userId]
        );
        const line = res.rows.length
            ? `📦 Holdings: ${res.rows.map(r => r.symbol).join(', ')} (${res.rows.length} open)`
            : '📦 Holdings: None';
        _holdingsLineCache.set(userId, { line, expiresAt: Date.now() + 60_000 });
        return line;
    } catch (_) {
        return '';
    }
}

/**
 * Alert: Large Loss (>10%)
 */
async function alertLargeLoss(userId, symbol, percentLoss, currentPrice, purchasePrice) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const [holdingsLine, { display }] = await Promise.all([getHoldingsLine(userId), getUserInfo(userId)]);
    const message = `
🚨 *LARGE LOSS ALERT*
👤 User: ${display}

📉 *${symbol}* is down *${Math.abs(percentLoss).toFixed(2)}%*

💰 Current: $${currentPrice.toFixed(2)}
📍 Purchase: $${purchasePrice.toFixed(2)}
📊 Loss: ${percentLoss.toFixed(2)}%

${holdingsLine}
⚠️ Consider reviewing your position
`;

    await sendToUserAndAdmin(chatId, message);
    wa.alertLargeLoss(userId, symbol, percentLoss, currentPrice, purchasePrice).catch(() => {});
    logger.riskEvent('LARGE_LOSS', symbol, { percentLoss, currentPrice, purchasePrice });
}

/**
 * Alert: Stop Loss Triggered
 */
async function alertStopLossTriggered(userId, symbol, shares, sellPrice, loss) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const [holdingsLine, { display }] = await Promise.all([getHoldingsLine(userId), getUserInfo(userId)]);
    const message = `
🛑 *STOP LOSS TRIGGERED*
👤 User: ${display}

Symbol: *${symbol}*
Action: SOLD ${shares} shares
Price: $${sellPrice.toFixed(2)}
Loss: $${loss.toFixed(2)} (${((loss / (sellPrice * shares + loss)) * 100).toFixed(2)}%)

${holdingsLine}
✅ Position closed to prevent further loss
`;

    await sendToUserAndAdmin(chatId, message);
    wa.alertStopLossTriggered(userId, symbol, shares, sellPrice, loss).catch(() => {});
}

/**
 * Alert: Take Profit Executed
 */
async function alertTakeProfitExecuted(userId, symbol, shares, sellPrice, profit, percentGain) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const [holdingsLine, { display }] = await Promise.all([getHoldingsLine(userId), getUserInfo(userId)]);
    const message = `
🎯 *TAKE PROFIT EXECUTED*
👤 User: ${display}

Symbol: *${symbol}*
Action: SOLD ${shares} shares
Price: $${sellPrice.toFixed(2)}
Profit: $${profit.toFixed(2)} (+${percentGain.toFixed(2)}%)

${holdingsLine}
🎉 Target reached!
`;

    await sendToUserAndAdmin(chatId, message);
    wa.alertTakeProfitExecuted(userId, symbol, shares, sellPrice, profit, percentGain).catch(() => {});
}

/**
 * Alert: Daily Loss Limit Approaching
 */
async function alertDailyLossWarning(userId, dailyLoss, limit) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const percentOfLimit = (Math.abs(dailyLoss) / Math.abs(limit)) * 100;
    const { display } = await getUserInfo(userId);

    const message = `
⚠️ *DAILY LOSS WARNING*
👤 User: ${display}

Today's Loss: $${Math.abs(dailyLoss).toFixed(2)}
Limit: $${Math.abs(limit).toFixed(2)}
Used: ${percentOfLimit.toFixed(1)}%

🚨 AI trading will stop if limit is reached
`;

    await sendToUserAndAdmin(chatId, message);
}

/**
 * Alert: Daily Loss Limit Reached
 */
async function alertDailyLossLimitReached(userId, dailyLoss) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const { display } = await getUserInfo(userId);
    const message = `
🔴 *DAILY LOSS LIMIT REACHED*
👤 User: ${display}

Today's Loss: $${Math.abs(dailyLoss).toFixed(2)}

⛔ AI trading has been stopped for today
🔒 No new positions will be opened
✅ Existing positions will be monitored

Will resume tomorrow at market open.
`;

    await sendToUserAndAdmin(chatId, message);
    wa.alertDailyLossLimitReached(userId, dailyLoss).catch(() => {});
    logger.error('Daily loss limit reached', { userId, dailyLoss });
}

/**
 * Alert: High VIX Warning
 */
async function alertHighVIX(userId, vixLevel) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const { display } = await getUserInfo(userId);
    const message = `
⚠️ *HIGH VOLATILITY WARNING*
👤 User: ${display}

VIX Level: ${vixLevel.toFixed(2)}

📊 Market is experiencing high volatility
🛡️ AI trading will be conservative
⚠️ No new positions until VIX < 30

Existing positions are being monitored.
`;

    await sendToUserAndAdmin(chatId, message);
}

/**
 * Alert: AI Trading Started
 */
async function alertTradingStarted(userId, balance, holdings) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const [holdingsLine, { display }] = await Promise.all([getHoldingsLine(userId), getUserInfo(userId)]);
    const message = `
🤖 *AI TRADING STARTED*
👤 User: ${display}

💰 Account Balance: $${balance.toFixed(2)}
📊 Open Positions: ${holdings}
${holdingsLine}
⏰ Time: ${new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })} ET

✅ Bot is analyzing market opportunities...
`;

    await sendToUserAndAdmin(chatId, message);
}

/**
 * Alert: Trade Executed
 */
async function alertTradeExecuted(userId, action, symbol, shares, price, aiScore, reasoning) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const emoji = action === 'BUY' ? '✅' : '📤';
    const total = shares * price;
    const [holdingsLine, { display }] = await Promise.all([getHoldingsLine(userId), getUserInfo(userId)]);

    const message = `
${emoji} *TRADE EXECUTED*
👤 User: ${display}

Action: *${action} ${shares} shares*
Symbol: *${symbol}*
Price: $${price.toFixed(2)}
Total: $${total.toFixed(2)}
AI Score: ${aiScore}/100

${holdingsLine}
${reasoning ? `📝 ${reasoning}` : ''}
`;

    await sendToUserAndAdmin(chatId, message);
    wa.alertTradeExecuted(userId, action, symbol, shares, price, aiScore, reasoning).catch(() => {});
}

/**
 * Alert: No Opportunities Found
 */
async function alertNoOpportunities(userId, scanned, vixLevel) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    // Only send this alert once per day to avoid spam
    const today = new Date().toDateString();
    const lastAlertKey = `no_opp_alert_${userId}_${today}`;
    
    // Simple in-memory check (in production, use Redis or database)
    if (global.sentAlerts && global.sentAlerts[lastAlertKey]) {
        return;
    }

    const [holdingsLine, { display }] = await Promise.all([getHoldingsLine(userId), getUserInfo(userId)]);
    const message = `
ℹ️ *AI TRADING UPDATE*
👤 User: ${display}

📊 Analyzed: ${scanned} stocks
🎯 Opportunities: 0
📈 VIX: ${vixLevel.toFixed(2)}

${holdingsLine}
No qualifying opportunities at this time.
Bot will continue monitoring.
`;

    await sendToUserAndAdmin(chatId, message);
    
    if (!global.sentAlerts) global.sentAlerts = {};
    global.sentAlerts[lastAlertKey] = true;
}

/**
 * Alert: Performance Summary (Daily)
 */
async function alertDailySummary(userId, stats) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const { trades, profitTrades, lossTrades, totalProfit, winRate, bestTrade, worstTrade } = stats;
    const [holdingsLine, { display }] = await Promise.all([getHoldingsLine(userId), getUserInfo(userId)]);

    const message = `
📊 *DAILY TRADING SUMMARY*
👤 User: ${display}

🔢 Trades: ${trades}
✅ Wins: ${profitTrades}
❌ Losses: ${lossTrades}
📈 Win Rate: ${winRate.toFixed(1)}%

💰 Total P&L: $${totalProfit.toFixed(2)}
🏆 Best: +$${bestTrade.toFixed(2)}
📉 Worst: -$${Math.abs(worstTrade).toFixed(2)}

${holdingsLine}
${totalProfit > 0 ? '🎉 Profitable day!' : totalProfit < 0 ? '💪 Tomorrow is another day' : '➡️ Break even'}
`;

    await require('./reportArchiveService').save({ kind: 'daily_summary', title: `Daily trading summary — ${display}`, body: message, userId });
    await sendToUserAndAdmin(chatId, message);
}

/**
 * Alert: Blitz (intraday) daily summary — deliberately separate from
 * alertDailySummary (swing) so the two strategies' P&L never get blended
 * into one message. No holdings line here since Blitz positions are
 * force-flattened by default and live in their own table, not `holdings`.
 */
async function alertBlitzDailySummary(userId, stats) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;
    if (!stats || stats.trades === 0) return;

    const { trades, wins, losses, winRate, totalPnl, bestTrade, worstTrade, flattened } = stats;
    const { display } = await getUserInfo(userId);

    const message = `
⚡ *BLITZ DAILY SUMMARY* (Intraday)
👤 User: ${display}

🔢 Trades: ${trades}
✅ Wins: ${wins}
❌ Losses: ${losses}
📈 Win Rate: ${winRate.toFixed(1)}%

💰 Total P&L: $${totalPnl.toFixed(2)}
🏆 Best: +$${Math.abs(bestTrade).toFixed(2)}
📉 Worst: -$${Math.abs(worstTrade).toFixed(2)}

${flattened ? '🔒 All Blitz positions flattened before close.' : '📌 Positions kept open overnight (force-flatten off).'}
${totalPnl > 0 ? '🎉 Profitable day!' : totalPnl < 0 ? '💪 Tomorrow is another day' : '➡️ Break even'}
`;

    await sendToUserAndAdmin(chatId, message);
}

/**
 * Alert: Options Trade Executed
 */
async function alertOptionsTradeExecuted(userId, tradeDetails) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const { action, symbol, contracts, strike, expiration, optionType, price, totalCost, strategy, greeks } = tradeDetails;
    const { display } = await getUserInfo(userId);
    const emoji = action === 'BUY' ? '📈' : '📉';
    const strategyEmoji = {
        deltaNeutralScalping: '⚡',
        directionalSwing: '🎯',
        creditSpreads: '💰',
        protectivePuts: '🛡️'
    }[strategy] || '📊';

    const message = `
${emoji} *OPTIONS TRADE EXECUTED* ${strategyEmoji}
👤 User: ${display}

Action: *${action}*
Symbol: *${symbol}*
Type: ${optionType.toUpperCase()}
Strike: $${strike.toFixed(2)}
Expiration: ${expiration}

Contracts: ${contracts}
Price: $${price.toFixed(2)}
Total: $${totalCost.toFixed(2)}

Strategy: ${strategy}

📊 Greeks:
• Delta: ${greeks.delta.toFixed(3)}
• Gamma: ${greeks.gamma.toFixed(3)}
• Theta: ${greeks.theta.toFixed(3)}
• Vega: ${greeks.vega.toFixed(3)}
`;

    await sendToUserAndAdmin(chatId, message);
}

/**
 * Alert: Credit Spread Executed
 */
async function alertCreditSpreadExecuted(userId, spreadDetails) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const { type, symbol, contracts, shortLeg, longLeg, credit, maxRisk, returnOnRisk, expiration } = spreadDetails;
    const { display } = await getUserInfo(userId);

    const message = `
💰 *CREDIT SPREAD EXECUTED*
👤 User: ${display}

Type: ${type}
Symbol: *${symbol}*
Expiration: ${expiration}

Short: $${shortLeg.strike} ${shortLeg.optionType}
Long: $${longLeg.strike} ${longLeg.optionType}

Contracts: ${contracts}
Credit: $${credit.toFixed(2)}/contract
Total Credit: $${(credit * contracts * 100).toFixed(2)}

Max Risk: $${maxRisk.toFixed(2)}/contract
Return on Risk: ${returnOnRisk.toFixed(1)}%

🎯 Probability of profit: ~${(100 - Math.abs(shortLeg.greeks.delta) * 100).toFixed(0)}%
`;

    await sendToUserAndAdmin(chatId, message);
}

/**
 * Alert: Options Position Closed
 */
async function alertOptionsPositionClosed(userId, closeDetails) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const { symbol, strike, expiration, contracts, entryPrice, exitPrice, pnl, pnlPercent, reason } = closeDetails;
    const { display } = await getUserInfo(userId);
    const emoji = pnl > 0 ? '✅' : '❌';
    const reasonEmoji = {
        TAKE_PROFIT: '🎯',
        STOP_LOSS: '🛑',
        EXPIRATION_APPROACHING: '⏰',
        HIGH_THETA_DECAY: '⏳'
    }[reason] || '📊';

    const message = `
${emoji} *OPTIONS POSITION CLOSED* ${reasonEmoji}
👤 User: ${display}

Symbol: *${symbol}*
Strike: $${strike}
Expiration: ${expiration}

Contracts: ${contracts}
Entry: $${entryPrice.toFixed(2)}
Exit: $${exitPrice.toFixed(2)}

P&L: $${pnl.toFixed(2)} (${pnlPercent.toFixed(1)}%)

Reason: ${reason.replace(/_/g, ' ')}
`;

    await sendToUserAndAdmin(chatId, message);
}

/**
 * Alert: Options Bot Started
 */
async function alertOptionsBotStarted(userId, config) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const { balance, strategies, maxPositions, vix } = config;
    const { display } = await getUserInfo(userId);

    const message = `
🤖 *OPTIONS BOT STARTED*
👤 User: ${display}

💰 Account: $${balance.toFixed(2)}
📊 VIX: ${vix.toFixed(2)}

Strategies Enabled:
${strategies.scalping ? '⚡ Delta-Neutral Scalping' : ''}
${strategies.swing ? '🎯 Directional Swing' : ''}
${strategies.spreads ? '💰 Credit Spreads' : ''}
${strategies.hedging ? '🛡️ Protective Hedging' : ''}

Max Positions: ${maxPositions}

🔍 Scanning for opportunities...
`;

    await sendToUserAndAdmin(chatId, message);
}

/**
 * Alert: Nightly universe scan failed or had low coverage.
 */
/**
 * Admin-only — overnight universe scan coverage/health is an operational
 * concern (data-provider issues, scan infra), not something an individual
 * trader needs to see or act on. Previously this looped over every enrolled
 * user and sent each of them the identical system-wide message.
 */
async function alertNightlyScanFailure({ analyzed, universe, failed, reason }) {
    if (!ADMIN_CHAT_ID) return;

    const coveragePct = universe > 0 ? ((analyzed / universe) * 100).toFixed(1) : '0';
    const controlsUrl = `${getFrontendBaseUrl()}/universe?tab=controls`;
    const message = `
🚨 *NIGHTLY SCAN WARNING*

📊 Universe expected: ${universe}
✅ Analyzed: ${analyzed} (${coveragePct}% coverage)
❌ Failed: ${failed}

${reason ? `Reason: ${reason}` : ''}

⚠️ Market-hours scan may fall back to live analysis.
🔁 Retry the missing tickers: ${controlsUrl}
`;
    await sendTelegramMessage(ADMIN_CHAT_ID, message);
}

/**
 * Alert: Edge Gate blocked all new entries for today (once per day).
 */
async function alertEdgeGateBlocked(userId, opportunityCount) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    // Rate-limit to once per day — cycle runs every 30 min, no need to spam
    const todayKey = `edge_gate_${userId}_${new Date().toDateString()}`;
    if (!global._edgeGateAlerts) global._edgeGateAlerts = {};
    if (global._edgeGateAlerts[todayKey]) return;
    global._edgeGateAlerts[todayKey] = true;

    const [holdingsLine, { display }] = await Promise.all([getHoldingsLine(userId), getUserInfo(userId)]);
    const message = `
ℹ️ *NO NEW TRADES TODAY*
👤 User: ${display}

🔍 Scanned: ${opportunityCount} stocks
🎯 STRONG BUY signals: 0

All entries skipped — no high-conviction signal found.
Bot continues monitoring and managing exits.

${holdingsLine}
`;
    await sendToUserAndAdmin(chatId, message);
}

/**
 * Alert: Distress mode lifted — normal stop-loss restored.
 */
async function alertDistressModeRecovery(userId) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const [holdingsLine, { display }] = await Promise.all([getHoldingsLine(userId), getUserInfo(userId)]);
    const message = `
✅ *DISTRESS MODE LIFTED*
👤 User: ${display}

Portfolio stress has eased — fewer than 2 positions remain down >3%.
Normal stop-loss (-7%) has been restored.

${holdingsLine}
Monitoring continues as usual.
`;
    await sendToUserAndAdmin(chatId, message);
}

/**
 * Alert: Options signal entry — fired when the bot decides to buy a Call or Put.
 * Shows the full directional thesis so the user understands WHY the trade was taken.
 */
async function alertOptionsSignalEntry(userId, details) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const {
        symbol, stockPrice, momentum, score, regime,
        optionType, strike, expiration, dte, price, contracts, totalCost,
        delta, gamma, theta, ivRankLabel, ivRank, strategy
    } = details;

    const { display } = await getUserInfo(userId);
    const isBullish = (optionType || '').toUpperCase() === 'CALL';
    const directionEmoji = isBullish ? '🟢' : '🔴';
    const directionLabel = isBullish ? 'BULLISH CALL ENTRY' : 'BEARISH PUT ENTRY';
    const momentumSign = momentum >= 0 ? '+' : '';

    const ivLine = ivRankLabel === 'LOW'
        ? `✅ IV LOW (Rank: ${ivRank != null ? ivRank.toFixed(0) : 'N/A'}) — cheap premium`
        : ivRankLabel === 'HIGH'
        ? `⚠️ IV HIGH (Rank: ${ivRank != null ? ivRank.toFixed(0) : 'N/A'}) — expensive premium`
        : `📊 IV NORMAL (Rank: ${ivRank != null ? ivRank.toFixed(0) : 'N/A'})`;

    const deltaLabel = Math.abs(delta) >= 0.60
        ? `${Math.abs(delta).toFixed(3)} ← ITM, high conviction`
        : `${Math.abs(delta).toFixed(3)} ← near ATM`;

    const whyLine = isBullish
        ? `Momentum ${momentumSign}${momentum.toFixed(1)}% + ${regime} regime → buying CALL`
        : `Momentum ${momentumSign}${momentum.toFixed(1)}% + ${regime} regime → buying PUT`;

    const message = `
${directionEmoji} *${directionLabel} — ${symbol}*
👤 User: ${display}

📊 *${symbol}* @ $${Number(stockPrice).toFixed(2)} (${momentumSign}${momentum.toFixed(1)}% today)
🎯 Signal Score: *${Number(score).toFixed(0)}/100*
📈 Regime: ${regime}

*Contract:*
Type: *${(optionType || '').toUpperCase()}*
Strike: $${Number(strike).toFixed(2)}
Expiry: ${expiration} (${dte} DTE)
Price: $${Number(price).toFixed(2)}/contract

📐 *Greeks at entry:*
• Delta: ${deltaLabel}
• Gamma: ${gamma.toFixed(3)}
• Theta: ${theta.toFixed(3)}/day
• ${ivLine}

💡 *Why:* ${whyLine}
📋 Strategy: ${strategy}

Contracts: ${contracts} | Cost: $${Number(totalCost).toFixed(2)}
`;

    await sendToUserAndAdmin(chatId, message);
    wa.alertOptionsSignalEntry(userId, details).catch(() => {});
}

/**
 * Alert: High IV Rank Opportunity
 */
async function alertHighIVRank(userId, symbol, ivRank, strategy) {
    const chatId = await getUserTelegramChatId(userId);
    if (!chatId && !ADMIN_CHAT_ID) return;

    const { display } = await getUserInfo(userId);
    const message = `
🔥 *HIGH IV OPPORTUNITY*
👤 User: ${display}

Symbol: *${symbol}*
IV Rank: ${ivRank.toFixed(1)}%

${ivRank > 70 ? '💰 Great for selling premium (credit spreads)' : '⚡ Good for scalping/long options'}

Recommended: ${strategy}
`;

    await sendToUserAndAdmin(chatId, message);
}

module.exports = {
    sendTelegramMessage,
    sendMessage,
    sendAdminMessage,
    broadcastToUsers,
    getUserTelegramChatId,
    getUserInfo,
    invalidateHoldingsCache,
    alertLargeLoss,
    alertStopLossTriggered,
    alertTakeProfitExecuted,
    alertDailyLossWarning,
    alertDailyLossLimitReached,
    alertHighVIX,
    alertTradingStarted,
    alertTradeExecuted,
    alertNoOpportunities,
    alertDailySummary,
    alertBlitzDailySummary,
    alertNightlyScanFailure,
    alertEdgeGateBlocked,
    alertDistressModeRecovery,
    // Options-specific alerts
    alertOptionsSignalEntry,
    alertOptionsTradeExecuted,
    alertCreditSpreadExecuted,
    alertOptionsPositionClosed,
    alertOptionsBotStarted,
    alertHighIVRank,
    // test hooks
    _flushRetries,
    _retryQueue
};
