/**
 * daily_bars integrity (2026-11-29):
 *  - one timestamp per day (midnight ET) for every writer,
 *  - no caching of an unfinished session's bar,
 *  - readers collapse duplicate days to the fuller bar,
 *  - the 6:30 PM EOD run corrects stored rows that differ from the official bar.
 */
const mockQuery = jest.fn();
jest.mock('../src/config/database', () => ({ query: (...a) => mockQuery(...a) }));
jest.mock('../src/utils/logger', () => ({ logger: { info() {}, warn() {}, error() {}, debug() {} } }));

const { etMidnight } = require('../src/utils/marketCalendar');

describe('etMidnight', () => {
    test.each([
        ['2026-11-27T21:00:00Z', '2026-11-27T05:00:00.000Z'], // Polygon EOD stamp, winter
        ['2026-11-27T05:00:00Z', '2026-11-27T05:00:00.000Z'], // already midnight ET
        ['2026-07-15T20:00:00Z', '2026-07-15T04:00:00.000Z'], // summer (EDT)
        ['2026-03-09T03:30:00Z', '2026-03-08T05:00:00.000Z'], // late evening ET belongs to that ET day
        ['2026-11-02T04:30:00Z', '2026-11-01T04:00:00.000Z'], // DST-end day
    ])('%s -> %s', (input, expected) => {
        expect(etMidnight(input).toISOString()).toBe(expected);
    });
});

describe('dataProvider bar cache', () => {
    const dp = require('../src/services/dataProvider');

    test('a past day is always cacheable', () => {
        expect(dp._isFinishedSessionBar('2026-11-25T05:00:00Z', new Date('2026-11-27T15:00:00Z'))).toBe(true);
    });
    test("today's bar is NOT cached during the session", () => {
        // 2026-11-24 12:00 ET
        expect(dp._isFinishedSessionBar('2026-11-24T05:00:00Z', new Date('2026-11-24T17:00:00Z'))).toBe(false);
    });
    test("today's bar is cached after close + 15 min", () => {
        // 2026-11-24 16:20 ET
        expect(dp._isFinishedSessionBar('2026-11-24T05:00:00Z', new Date('2026-11-24T21:20:00Z'))).toBe(true);
    });
    test('early-close day: cacheable from 13:15 ET', () => {
        // 2026-11-27 is a 1 PM close
        expect(dp._isFinishedSessionBar('2026-11-27T05:00:00Z', new Date('2026-11-27T18:20:00Z'))).toBe(true);
        expect(dp._isFinishedSessionBar('2026-11-27T05:00:00Z', new Date('2026-11-27T17:50:00Z'))).toBe(false);
    });
    test('a future-dated bar is never cached', () => {
        expect(dp._isFinishedSessionBar('2026-11-28T05:00:00Z', new Date('2026-11-27T23:00:00Z'))).toBe(false);
    });

    test('duplicate days collapse to the fuller bar, in date order', () => {
        const rows = [
            { time: '2026-11-25T05:00:00Z', close: 699.5, volume: 4504719 },   // frozen midday
            { time: '2026-11-25T21:00:00Z', close: 716.7, volume: 73112796 },  // official EOD
            { time: '2026-11-24T05:00:00Z', close: 718.78, volume: 64343213 },
        ];
        const out = dp._oneRowPerDay(rows);
        expect(out.map(r => r.close)).toEqual([718.78, 716.7]);
    });
});

describe('EOD correctStoredRows', () => {
    const eod = require('../src/services/eodIngestionService');
    beforeEach(() => mockQuery.mockReset());

    test('rewrites only rows that differ, skips split-sized ratios, stamps midnight ET', async () => {
        mockQuery.mockImplementationOnce(async () => ({ rows: [
            { symbol: 'SPY', close: 699.5 },   // frozen midday -> fix
            { symbol: 'AAPL', close: 358.54 }, // already right -> leave
            { symbol: 'XYZ', close: 10 },      // 1:10 split mismatch -> leave
        ] })).mockImplementation(async () => ({ rows: [] }));
        const bars = [
            { symbol: 'SPY', timestamp: new Date('2026-11-25T21:00:00Z'), open: 712, high: 718, low: 710, close: 716.7, volume: 73112796 },
            { symbol: 'AAPL', timestamp: new Date('2026-11-25T21:00:00Z'), open: 355, high: 359, low: 354, close: 358.54, volume: 1 },
            { symbol: 'XYZ', timestamp: new Date('2026-11-25T21:00:00Z'), open: 100, high: 100, low: 100, close: 100, volume: 1 },
        ];
        const n = await eod.correctStoredRows('2026-11-25', bars);
        expect(n).toBe(1);
        const [sql, params] = mockQuery.mock.calls[1];
        expect(sql).toMatch(/ON CONFLICT \(symbol, timestamp\) DO UPDATE/);
        expect(params[0]).toBe('SPY');
        expect(params[1].toISOString()).toBe('2026-11-25T05:00:00.000Z');
        expect(params[5]).toBe(716.7);
    });
});
