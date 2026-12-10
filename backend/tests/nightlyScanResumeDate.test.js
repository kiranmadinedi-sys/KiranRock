/**
 * 2026-12-09: a Windows Update reboot at 03:29 CT killed Dec 8's scan with 2,608 of ~2,618
 * symbols done. The trigger "resumed Dec 8", but the scan used today's date (Dec 9): it found
 * 0 done rows and no Dec 9 HERMES list, rebuilt HERMES for 3 h and rescanned all 3,085 symbols
 * for 14 h into the trading day. A resume must finish the date it was asked to finish.
 */
jest.mock('../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../src/services/marketScreenerService', () => ({
    getCompletedHermesSymbols: jest.fn(),
    getStockUniverse: jest.fn(async () => { throw new Error('must not rebuild HERMES'); }),
}));
jest.mock('../src/services/marketRegimeService', () => ({ getMarketRegime: async () => null }));
jest.mock('../src/services/telegramAlertService', () => ({}));
jest.mock('../src/services/precomputedUniverseService', () => ({}));
jest.mock('../src/services/enhancedAITradingBot', () => ({ analyzeStockWithAI: async () => null, getVixLevel: async () => 15, getSkipReasonFamily: () => null, SKIP_REASONS: {} }));

const { query } = require('../src/config/database');
const screener = require('../src/services/marketScreenerService');
const svc = require('../src/services/nightlyUniverseScanService');

afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

test('post-midnight resume with scanDate uses that date for HERMES list and done-set', async () => {
    // 04:40 AM ET Wednesday Dec 9 — just after the reboot
    jest.useFakeTimers({ now: new Date('2026-12-09T09:40:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    screener.getCompletedHermesSymbols.mockResolvedValue([
        { symbol: 'AAA', tier: 2 }, { symbol: 'BBB', tier: 2 }, { symbol: 'CCC', tier: 2 },
    ]);
    query.mockImplementation(async (sql) => {
        if (/SELECT symbol FROM daily_universe_analysis WHERE analysis_date/.test(sql)) {
            return { rows: [{ symbol: 'AAA' }, { symbol: 'BBB' }, { symbol: 'CCC' }] };
        }
        return { rows: [] };
    });

    const r = await svc.runNightlyUniverseScan({ missingOnly: true, scanDate: '2026-12-08' });

    expect(screener.getCompletedHermesSymbols).toHaveBeenCalledWith('2026-12-08');
    expect(screener.getStockUniverse).not.toHaveBeenCalled();
    const doneCall = query.mock.calls.find(c => /SELECT symbol FROM daily_universe_analysis WHERE analysis_date/.test(c[0]));
    expect(doneCall[1]).toEqual(['2026-12-08']);
    expect(r).toEqual(expect.objectContaining({ analyzed: 0, date: '2026-12-08' }));
    expect(svc.getScanTargetDate()).toBe('2026-12-08');
    expect(svc.isScanRunning()).toBe(false);
});
