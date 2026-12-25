jest.mock('../src/services/coreHoldingsService', () => ({ getCoreSymbols: jest.fn().mockResolvedValue(new Set()) }));
jest.mock('../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../src/services/enhancedAITradingBot', () => ({
    scanMarketForOpportunities: jest.fn(),
    getUserRiskConfig: jest.fn(),
    _reservePositionSlot: jest.fn(),
}));
jest.mock('../src/services/brokerService', () => ({ getAccountInfo: jest.fn(), buyLimitExtendedHours: jest.fn(), getOpenOrders: jest.fn().mockResolvedValue([]) }));
jest.mock('../src/services/holdingsDatabaseService', () => ({ getUserHoldings: jest.fn() }));
jest.mock('../src/services/telegramAlertService', () => ({ sendMessage: jest.fn().mockResolvedValue() }));
jest.mock('../src/services/marketRegimeService', () => ({ getMarketRegime: jest.fn() }));
jest.mock('../src/utils/liquidityGate', () => ({ checkBuy: jest.fn().mockResolvedValue({ allow: true }) }));
jest.mock('../src/services/userDatabaseService', () => ({ getUserAlpacaCredentials: jest.fn().mockResolvedValue({ isPaper: true }) }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const { query } = require('../src/config/database');
const bot = require('../src/services/enhancedAITradingBot');
const broker = require('../src/services/brokerService');
const holdingsDb = require('../src/services/holdingsDatabaseService');
const regimeSvc = require('../src/services/marketRegimeService');
const coreSvc = require('../src/services/coreHoldingsService');
const { scanExtendedHoursForUser } = require('../src/services/extendedHoursTradingService');
const liquidityGate = require('../src/utils/liquidityGate');
const userDbMock = require('../src/services/userDatabaseService');
// jest config resets mock implementations, so set them per test
beforeEach(() => {
    liquidityGate.checkBuy.mockResolvedValue({ allow: true });
    userDbMock.getUserAlpacaCredentials.mockResolvedValue({ isPaper: true });
});

/**
 * 2026-10-06: the extended-hours entry path had no account-level position cap — the
 * paper account (max_open_positions 4, holding 7) bought SNOW after hours to reach 8,
 * and ran ~65 full pre-market scans while it could never legally buy.
 */
describe('extended-hours entries respect max_open_positions', () => {
    const user = { id: 'user-1' };
    const held = n => Array.from({ length: n }, (_, i) => ({ symbol: `H${i}` }));

    beforeEach(() => {
        jest.clearAllMocks();
        coreSvc.getCoreSymbols.mockResolvedValue(new Set());
        query.mockResolvedValue({ rows: [{ n: 0 }] }); // today's extended-hours entries
        bot.getUserRiskConfig.mockResolvedValue({ maxOpenPositions: 4, minBuyScore: 75, stopLoss: -0.05 });
        bot.scanMarketForOpportunities.mockResolvedValue([{ symbol: 'SNOW', price: 300, recommendation: 'STRONG BUY', aiScore: 95 }]);
        broker.getAccountInfo.mockResolvedValue({ cashBalance: 10000 });
        broker.buyLimitExtendedHours.mockResolvedValue({ filledQty: 1, filledAvgPrice: 300 });
        bot._reservePositionSlot.mockResolvedValue({ ok: true, count: 4 });
        regimeSvc.getMarketRegime.mockResolvedValue({ regimeType: 'BULL_MILD' });
    });

    test('an account already at or over its limit skips the scan entirely and buys nothing', async () => {
        holdingsDb.getUserHoldings.mockResolvedValue(held(7));
        await scanExtendedHoursForUser(user);
        expect(bot.scanMarketForOpportunities).not.toHaveBeenCalled();
        expect(broker.buyLimitExtendedHours).not.toHaveBeenCalled();
    });

    test('with room, the fresh slot guard is checked before the order and can still stop it', async () => {
        holdingsDb.getUserHoldings.mockResolvedValue(held(3));
        bot._reservePositionSlot.mockResolvedValue({ ok: false, duplicate: false, count: 4 }); // a regular-hours cycle just filled the slot
        await scanExtendedHoursForUser(user);
        expect(bot._reservePositionSlot).toHaveBeenCalledWith('user-1', 'SNOW', 4);
        expect(broker.buyLimitExtendedHours).not.toHaveBeenCalled();
    });

    test('cash promised to a resting buy (e.g. a Core order held at Alpaca) is not spent', async () => {
        holdingsDb.getUserHoldings.mockResolvedValue(held(3));
        broker.getAccountInfo.mockResolvedValue({ cashBalance: 1000 });
        broker.getOpenOrders.mockResolvedValueOnce([{ side: 'buy', type: 'limit', qty: '3', filled_qty: '0', limit_price: '135', client_order_id: 'core-gtc-1-1' }]);
        await scanExtendedHoursForUser(user);
        // (1000 − 405) × 0.5 = 297.5 < $300 → no whole share
        expect(broker.buyLimitExtendedHours).not.toHaveBeenCalled();
    });

    test('open orders unreadable → no entries this tick (fail closed)', async () => {
        holdingsDb.getUserHoldings.mockResolvedValue(held(3));
        broker.getOpenOrders.mockRejectedValueOnce(new Error('timeout'));
        await scanExtendedHoursForUser(user);
        expect(broker.buyLimitExtendedHours).not.toHaveBeenCalled();
    });

    test('with room and a free slot, the entry is placed', async () => {
        holdingsDb.getUserHoldings.mockResolvedValue(held(3));
        await scanExtendedHoursForUser(user);
        // $500 extended-hours notional cap / $300 → 1 whole share
        expect(broker.buyLimitExtendedHours).toHaveBeenCalledWith('user-1', 'SNOW', 1, expect.any(Object));
    });

    test('a stock that trades too little is not bought (liquidity gate, 2026-12-25)', async () => {
        holdingsDb.getUserHoldings.mockResolvedValue(held(3));
        liquidityGate.checkBuy.mockResolvedValueOnce({ allow: false, reason: 'low_dollar_volume' });
        await scanExtendedHoursForUser(user);
        expect(liquidityGate.checkBuy).toHaveBeenCalledWith(expect.objectContaining({ symbol: 'SNOW', isLive: false, source: 'extended_hours' }));
        expect(broker.buyLimitExtendedHours).not.toHaveBeenCalled();
    });
});

/**
 * 2026-10-17: this path never checked the regime — it bought pre-market/after-hours while
 * the regular cycle was CHOPPY (exits only). Paper account: 146 such entries since Aug 3,
 * 30% winners, -$904.86.
 */
describe('extended-hours entries respect the regime guard', () => {
    const user = { id: 'user-1' };

    beforeEach(() => {
        jest.clearAllMocks();
        coreSvc.getCoreSymbols.mockResolvedValue(new Set());
        query.mockResolvedValue({ rows: [{ n: 0 }] });
        bot.getUserRiskConfig.mockResolvedValue({ maxOpenPositions: 4, minBuyScore: 75, stopLoss: -0.05 });
        bot.scanMarketForOpportunities.mockResolvedValue([{ symbol: 'KEYS', price: 350, recommendation: 'STRONG BUY', aiScore: 95 }]);
        broker.getAccountInfo.mockResolvedValue({ cashBalance: 10000 });
        broker.buyLimitExtendedHours.mockResolvedValue({ filledQty: 1, filledAvgPrice: 350 });
        bot._reservePositionSlot.mockResolvedValue({ ok: true, count: 1 });
        holdingsDb.getUserHoldings.mockResolvedValue([]);
    });

    test.each(['CHOPPY', 'PANIC'])('%s regime: no scan, no entry', async (regimeType) => {
        regimeSvc.getMarketRegime.mockResolvedValue({ regimeType });
        await scanExtendedHoursForUser(user);
        expect(bot.scanMarketForOpportunities).not.toHaveBeenCalled();
        expect(broker.buyLimitExtendedHours).not.toHaveBeenCalled();
    });

    test('regime unavailable: fails closed, no entry', async () => {
        regimeSvc.getMarketRegime.mockRejectedValue(new Error('SPY fetch failed'));
        await scanExtendedHoursForUser(user);
        expect(broker.buyLimitExtendedHours).not.toHaveBeenCalled();
    });

    test('a regime that allows entries still buys', async () => {
        regimeSvc.getMarketRegime.mockResolvedValue({ regimeType: 'BULL_STRONG' });
        await scanExtendedHoursForUser(user);
        expect(broker.buyLimitExtendedHours).toHaveBeenCalledWith('user-1', 'KEYS', 1, expect.any(Object));
    });
});
