/**
 * 2026-12-10: an evening restart rebuilt HERMES under Dec 9's date; its in-memory top-1000 copy
 * suppressed Dec 10's own build, so the nightly scan covered 978 of ~3,243 symbols and the
 * trigger then relaunched every 5 minutes with "0 remaining". With no build for the scan date,
 * the scan must use the latest weekday build's full list.
 */
jest.mock('../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../src/services/marketRegimeService', () => ({ getMarketRegime: async () => null }));
jest.mock('../src/services/telegramAlertService', () => ({}));
jest.mock('../src/services/precomputedUniverseService', () => ({}));
jest.mock('../src/services/enhancedAITradingBot', () => ({ analyzeStockWithAI: async () => null, getVixLevel: async () => 15, getSkipReasonFamily: () => null, SKIP_REASONS: {} }));

const { query } = require('../src/config/database');
const screener = require('../src/services/marketScreenerService');
const svc = require('../src/services/nightlyUniverseScanService');

afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

const FULL = [{ symbol: 'SPY', tier: 1 }, ...['AAA', 'BBB', 'CCC', 'DDD'].map(symbol => ({ symbol, tier: 2 }))];

async function runWithDone(done) {
    // 9 PM ET Thursday Dec 10
    jest.useFakeTimers({ now: new Date('2026-12-11T02:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
    const logs = [];
    jest.spyOn(console, 'log').mockImplementation(m => logs.push(String(m)));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(screener, 'getCompletedHermesSymbols').mockResolvedValue(null);
    jest.spyOn(screener, 'getStockUniverse').mockResolvedValue([{ symbol: 'AAA', isETF: false }]);
    jest.spyOn(screener, 'getLatestHermesSymbols').mockResolvedValue({ date: '2026-12-09', symbols: FULL });
    query.mockImplementation(async (sql) => (
        /SELECT symbol FROM daily_universe_analysis WHERE analysis_date/.test(sql)
            ? { rows: done.map(symbol => ({ symbol })) } : { rows: [] }));
    const run = svc.runNightlyUniverseScan({ missingOnly: true, scanDate: '2026-12-10' });
    await jest.advanceTimersByTimeAsync(20000); // past the wait for this date's own build marker
    const r = await run;
    return { r, logs };
}

test('no build for the scan date: uses the latest weekday list, excluding tier-1 ETFs', async () => {
    const { r, logs } = await runWithDone(['AAA', 'BBB', 'CCC', 'DDD']);
    expect(screener.getLatestHermesSymbols).toHaveBeenCalledWith('2026-12-10');
    expect(logs).toContainEqual(expect.stringContaining('4 already done, 0 remaining of 4'));
    expect(r.date).toBe('2026-12-10');
});

test('getLatestHermesSymbols reads the newest weekday build on or before the date', async () => {
    const q = jest.fn()
        .mockResolvedValueOnce({ rows: [{ d: '2026-12-09' }] })
        .mockResolvedValueOnce({ rows: [{ symbol: 'AAA', tier: 2, extra: 1 }] });
    expect(await screener.getLatestHermesSymbols('2026-12-10', { query: q }))
        .toEqual({ date: '2026-12-09', symbols: [{ symbol: 'AAA', tier: 2 }] });
    expect(q.mock.calls[0][1]).toEqual(['2026-12-10']);
    expect(q.mock.calls[1][1]).toEqual(['2026-12-09']);
    expect(await screener.getLatestHermesSymbols('2026-12-10', { query: async () => ({ rows: [] }) })).toBeNull();
});
