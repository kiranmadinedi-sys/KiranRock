jest.mock('../src/utils/logger', () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

/**
 * 2026-12-05: the 4:25 PM ET capture read rows stamped TODAY, but tonight's scan starts ~4:20 PM ET
 * and runs alphabetically until morning, so only 3-29 stocks (A-C) were captured per day since the
 * November clock change. It must capture the latest FINISHED scan instead.
 */
describe('marketReviewService.captureDailySnapshot — finished scan only', () => {
    let svc, query, inserts;

    function setup({ lastScan = '2026-12-03', scanRows = [], traded = [], snapshotCounts = null } = {}) {
        jest.resetModules();
        inserts = [];
        query = jest.fn(async (sql, params) => {
            if (/MAX\(analysis_date\)/.test(sql)) return { rows: [{ d: lastScan }] };
            if (/FROM daily_universe_analysis\s+WHERE analysis_date::date/.test(sql)) return { rows: scanRows.map(r => ({ ...r, _for: params[0] })) };
            if (/FROM trades/.test(sql)) return { rows: traded.filter(t => t.day === params[0]).map(t => ({ symbol: t.symbol })) };
            if (/trade_rejection_log/.test(sql)) return { rows: [] };
            if (/INSERT INTO market_review_snapshots/.test(sql)) { inserts.push(params); return { rows: [] }; }
            if (/LEFT JOIN/.test(sql)) return { rows: snapshotCounts };
            return { rows: [] };
        });
        jest.doMock('../src/config/database', () => ({ query }));
        jest.doMock('../src/services/marketRegimeService', () => ({ getMarketRegime: jest.fn().mockResolvedValue({ regimeType: 'LIVE_REGIME' }) }));
        svc = require('../src/services/marketReviewService');
    }

    test('captures the latest finished scan (not today), stamped with that scan date', async () => {
        setup({ scanRows: [{ symbol: 'ZZZ', ai_score: 85, regime: 'CHOPPY', price: '10' }] });
        const r = await svc.captureDailySnapshot();
        const scanQuery = query.mock.calls.find(([sql]) => /FROM daily_universe_analysis\s+WHERE analysis_date::date/.test(sql));
        expect(scanQuery[1][0]).toBe('2026-12-03');
        expect(r).toEqual({ captured: 1, scanDate: '2026-12-03' });
        expect(inserts[0][0]).toBe('2026-12-03');   // scan_date
        expect(inserts[0][7]).toBe('CHOPPY');       // the scan row's own regime wins over the live one
    });

    test('was_traded means bought on the trade day after the scan', async () => {
        setup({
            scanRows: [{ symbol: 'AAA', ai_score: 90 }, { symbol: 'BBB', ai_score: 90 }],
            traded: [{ day: '2026-12-04', symbol: 'AAA' }, { day: '2026-12-03', symbol: 'BBB' }],
        });
        await svc.captureDailySnapshot({ scanDate: '2026-12-03', tradeDay: '2026-12-04' });
        const rows = inserts[0];
        expect(rows[9]).toBe(true);      // AAA bought 12-04
        expect(rows[11 + 9]).toBe(false); // BBB bought on the scan day itself — not from this scan
        expect(rows[7]).toBe('LIVE_REGIME'); // no regime on the row → live fallback
    });

    test('a full ~3,000-row scan is inserted in chunks of 500', async () => {
        setup({ scanRows: Array.from({ length: 1201 }, (_, i) => ({ symbol: `S${i}`, ai_score: 50 })) });
        const r = await svc.captureDailySnapshot();
        expect(inserts.length).toBe(3);
        expect(r.captured).toBe(1201);
    });

    test('backfillMissedSnapshots redoes only short days, each with the next scan day as trade day', async () => {
        setup({
            scanRows: [{ symbol: 'AAA', ai_score: 90 }],
            snapshotCounts: [
                { d: '2026-11-24', n: '2700', sn: '2700' }, // complete → skipped
                { d: '2026-11-25', n: '2700', sn: '6' },    // short → redo, trade day 11-27
                { d: '2026-11-27', n: '2700', sn: '0' },    // short → redo, trade day = today
            ],
        });
        const out = await svc.backfillMissedSnapshots();
        expect(out.map(o => o.scanDate)).toEqual(['2026-11-25', '2026-11-27']);
        const tradeDays = query.mock.calls.filter(([sql]) => /FROM trades/.test(sql)).map(([, p]) => p[0]);
        expect(tradeDays[0]).toBe('2026-11-27');
        expect(tradeDays[1]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
});
