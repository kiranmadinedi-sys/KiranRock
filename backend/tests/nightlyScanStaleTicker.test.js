jest.mock('../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../src/services/enhancedAITradingBot', () => ({
    analyzeStockWithAI: jest.fn(), getVixLevel: jest.fn(), getSkipReasonFamily: jest.fn(() => 'UNIVERSE'),
    SKIP_REASONS: { STALE_PRICE_DATA: 'STALE_PRICE_DATA' },
}));
jest.mock('../src/services/marketScreenerService', () => ({}));
jest.mock('../src/services/marketRegimeService', () => ({}));
jest.mock('../src/services/telegramAlertService', () => ({}));
jest.mock('../src/services/precomputedUniverseService', () => ({}));

const { query } = require('../src/config/database');
const { findStaleSymbols, isStale } = require('../src/services/nightlyUniverseScanService');

/** 2026-12-26: delisted/acquired tickers kept scoring on frozen bars (KVUE 94, last bar 10-29). */
describe('stale-ticker guard', () => {
    beforeEach(() => query.mockReset());

    test('isStale: more than 7 days behind the newest bar', () => {
        expect(isStale('2026-10-29', '2026-12-23')).toBe(true);
        expect(isStale('2026-12-15', '2026-12-23')).toBe(true);
        expect(isStale('2026-12-16', '2026-12-23')).toBe(false); // exactly 7: kept
        expect(isStale('2026-12-23', '2026-12-23')).toBe(false);
        expect(isStale(null, '2026-12-23')).toBe(true);
    });

    test('a long holiday weekend does not mark anything stale', () => {
        // Thu Dec 24 bar, newest bar Mon Dec 28 (Fri holiday)
        expect(isStale('2026-12-24', '2026-12-28')).toBe(false);
    });

    test('measured against the newest bar in the table, not today', async () => {
        // EOD ingestion missed a week: newest bar is old, every symbol is equally old → none stale
        query.mockResolvedValueOnce({ rows: [{ newest: '2026-12-10' }] })
             .mockResolvedValueOnce({ rows: [{ symbol: 'AAPL', last: '2026-12-10' }, { symbol: 'KVUE', last: '2026-10-29' }] });
        const { stale, newest } = await findStaleSymbols(['AAPL', 'KVUE']);
        expect(newest).toBe('2026-12-10');
        expect([...stale.keys()]).toEqual(['KVUE']);
    });

    test('no recent bars in the table at all: nobody is judged', async () => {
        query.mockResolvedValueOnce({ rows: [{ newest: null }] });
        const { stale } = await findStaleSymbols(['AAPL']);
        expect(stale.size).toBe(0);
        expect(query).toHaveBeenCalledTimes(1);
    });

    test('symbol with no bars at all is stale', async () => {
        query.mockResolvedValueOnce({ rows: [{ newest: '2026-12-23' }] })
             .mockResolvedValueOnce({ rows: [{ symbol: 'GONE', last: null }] });
        const { stale } = await findStaleSymbols(['GONE']);
        expect(stale.has('GONE')).toBe(true);
    });
});
