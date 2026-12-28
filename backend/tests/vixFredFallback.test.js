/**
 * 2026-12-10: CBOE (403) and Yahoo (429) had both refused VIX since Nov 21, and the bot silently
 * assumed a calm 15 while real closes were 18–28. Without a live VIX it must use FRED's last
 * official close, mark it delayed, and only fall back to a neutral 20 when nothing answers.
 */
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const NOW = new Date('2026-12-11T15:00:00Z').getTime();
let cboe, fred, yahoo, provider, fredCalls;
let vixyBars, vixyNow; // Alpaca VIXY: daily closes and the live price (null = Alpaca unavailable)

beforeEach(() => {
    jest.resetModules();
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    process.env.DATA_PROVIDER = 'yahoo';
    process.env.FRED_API_KEY = 'test-key';
    delete process.env.POLYGON_API_KEY;
    fredCalls = 0;
    vixyBars = null; vixyNow = null;
    process.env.ALPACA_KEY_ID = 'k'; process.env.ALPACA_SECRET_KEY = 's';
    jest.doMock('@alpacahq/alpaca-trade-api', () => class {
        getBarsV2() {
            if (!vixyBars) throw new Error('alpaca down');
            return (async function* () { for (const [d, c] of vixyBars) yield { Timestamp: d + 'T05:00:00Z', ClosePrice: c }; })();
        }
        async getSnapshot() {
            if (!vixyNow) throw new Error('alpaca down');
            return { LatestTrade: { Price: vixyNow }, DailyBar: { ClosePrice: vixyNow, Volume: 1 }, PrevDailyBar: { ClosePrice: vixyNow } };
        }
    });
    cboe = async () => { throw new Error('Request failed with status code 403'); };
    yahoo = async () => { throw new Error('Failed to get crumb'); };
    fred = async () => ({ data: { observations: [{ date: '2026-12-10', value: '.' }, { date: '2026-12-09', value: '20.73' }] } });
    jest.doMock('axios', () => ({ get: jest.fn((url) => {
        if (url.includes('cboe')) return cboe();
        if (url.includes('stlouisfed')) { fredCalls++; return fred(); }
        throw new Error('unexpected url ' + url);
    }) }));
    jest.doMock('yahoo-finance2', () => {
        const C = class { quote(...a) { return yahoo(...a); } };
        return { __esModule: true, default: C };
    });
    provider = require('../src/services/dataProvider');
});
afterEach(() => jest.restoreAllMocks());

test('live sources down: uses the newest real FRED close, skipping "." days, marked delayed', async () => {
    expect(await provider.getQuote('^VIX')).toMatchObject({ price: 20.73, delayed: true, asOf: '2026-12-09' });
    await provider.getQuote('^VIX');
    expect(fredCalls).toBe(1); // cached
});

test('a live reading wins and is not marked delayed', async () => {
    cboe = async () => ({ data: { data: { current_price: 31.2, prev_day_close: 20.7 } } });
    const q = await provider.getQuote('^VIX');
    expect(q.price).toBe(31.2);
    expect(q.delayed).toBeUndefined();
    expect(fredCalls).toBe(0);
});

test('live goes down: recent live reading is kept for 4h, then FRED', async () => {
    cboe = async () => ({ data: { data: { current_price: 31.2, prev_day_close: 20.7 } } });
    await provider.getQuote('^VIX');
    cboe = async () => { throw new Error('403'); };
    Date.now.mockReturnValue(NOW + 60 * 60 * 1000);
    expect((await provider.getQuote('^VIX')).price).toBe(31.2);
    Date.now.mockReturnValue(NOW + 5 * 60 * 60 * 1000);
    expect(await provider.getQuote('^VIX')).toMatchObject({ price: 20.73, delayed: true });
});

test('a close older than 7 days is refused, and errors never contain the API key', async () => {
    fred = async () => ({ data: { observations: [{ date: '2026-11-20', value: '35.89' }] } });
    await expect(provider.getQuote('^VIX')).rejects.toThrow();
    fred = async () => { const e = new Error('bad ?api_key=test-key'); e.response = { status: 400 }; throw e; };
    await expect(provider.getQuote('^VIX')).rejects.toThrow();
    const { logger } = require('../src/utils/logger');
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('test-key');
});

test('spike monitor ignores a delayed close but still reacts to live readings', async () => {
    const tg = { broadcastToUsers: jest.fn(async () => {}) };
    jest.doMock('../src/services/telegramAlertService', () => tg);
    jest.doMock('../src/services/userDatabaseService', () => ({ getUsersWithAITradingEnabled: async () => [] }));
    const quotes = [{ price: 20 }, { price: 36, delayed: true }, { price: 36 }];
    jest.spyOn(provider, 'getQuote').mockImplementation(async () => quotes.shift());
    const mon = require('../src/services/vixSpikeMonitorService');
    await mon.checkVix(); await mon.checkVix();
    expect(mon.isSpikeActive()).toBe(false);
    await mon.checkVix();
    expect(mon.getSpikeState().level).toBe('EXTREME');
});

test('VIXY move lifts a stale close; it can never lower it', async () => {
    vixyBars = [['2026-12-08', 20], ['2026-12-09', 18]];
    vixyNow = 18 * 1.1; // VIXY +10% since the close → VIX ≈ 20.73 × 1.1^1.69 ≈ 24.4
    const up = await provider.getQuote('^VIX');
    expect(up).toMatchObject({ estimated: true, delayed: false, closePrice: 20.73, asOf: '2026-12-09' });
    expect(up.price).toBeCloseTo(24.4, 0);

    jest.resetModules();
    vixyNow = 18 * 0.9; // VIXY down → estimate below the close → the close is kept
    provider = require('../src/services/dataProvider');
    const down = await provider.getQuote('^VIX');
    expect(down.price).toBe(20.73);
    expect(down.estimate).toBeLessThan(20.73);
    expect(down.estimated).toBe(true);
});

test('no VIXY bar for the close date: plain delayed close', async () => {
    vixyBars = [['2026-12-08', 20]];
    vixyNow = 30;
    expect(await provider.getQuote('^VIX')).toMatchObject({ price: 20.73, delayed: true });
});

test('estimated readings feed the spike monitor and say so in the alert', async () => {
    const tg = { broadcastToUsers: jest.fn(async () => {}) };
    jest.doMock('../src/services/telegramAlertService', () => tg);
    jest.doMock('../src/services/userDatabaseService', () => ({ getUsersWithAITradingEnabled: async () => [{ id: 'u' }] }));
    const quotes = [{ price: 20.73, estimated: true }, { price: 31, estimated: true }];
    jest.spyOn(provider, 'getQuote').mockImplementation(async () => quotes.shift());
    const mon = require('../src/services/vixSpikeMonitorService');
    await mon.checkVix(); await mon.checkVix();
    expect(mon.getSpikeState().level).toBe('EXTREME');
    await new Promise(r => setImmediate(r));
    expect(tg.broadcastToUsers.mock.calls[0][1]).toMatch(/estimated from VIXY/);
});

test('health check reports delayed and missing VIX, stays quiet when live', async () => {
    jest.doMock('../src/config/database', () => ({ query: jest.fn(), pool: {} }));
    const { checkLiveVix } = require('../src/services/systemHealthMonitorService');
    expect(await checkLiveVix(async () => ({ price: 18 }))).toBeNull();
    expect(await checkLiveVix(async () => ({ price: 22, estimated: true, delayed: false }))).toBeNull();
    expect(await checkLiveVix(async () => ({ price: 20.73, delayed: true, asOf: '2026-12-09' }))).toMatch(/20\.73.*2026-12-09/);
    expect(await checkLiveVix(async () => { throw new Error('x'); })).toMatch(/neutral 20/);
});
