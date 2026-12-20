const svc = require('../src/services/decisionReportService');

describe('Dec 19 decision report maths (2026-12-20)', () => {
    const spy = [{ d: '2026-01-02', c: 100 }, { d: '2026-01-05', c: 110 }, { d: '2026-01-06', c: 99 }];

    test('a deposit is not counted as profit', () => {
        // 1,000 → deposit 1,000 on day 2 → ends 2,100: the real gain is 100 on 1,000 = +10%.
        const hist = [{ d: '2026-01-02', equity: 1000 }, { d: '2026-01-05', equity: 2100 }];
        const s = svc.dailySeries({ hist, spy: spy.slice(0, 2), flows: new Map([['2026-01-05', 1000]]), cash: new Map() });
        expect(s[1].r).toBeCloseTo(0.10, 10);
    });

    test('SPY+cash blend uses the previous day\'s invested share', () => {
        // Half invested on day 1, so day 2 blend = 0.5 × +10% = +5%; day 3 blend = w(day2) × −10%.
        const hist = [{ d: '2026-01-02', equity: 1000 }, { d: '2026-01-05', equity: 1050 }, { d: '2026-01-06', equity: 1000 }];
        const cash = new Map([['2026-01-02', 500]]); // 500 cash at the close on day 1, never changes
        const s = svc.dailySeries({ hist, spy, flows: new Map(), cash });
        expect(s[0].w).toBeCloseTo(0.5, 10);
        const m = svc.metrics(s);
        const w2 = (1050 - 500) / 1050;
        expect(m.blend).toBeCloseTo((1 + 0.5 * 0.10) * (1 + w2 * -0.10) - 1, 10);
        expect(m.spy).toBeCloseTo(-0.01, 10);
        expect(m.twr).toBeCloseTo(0, 10);
    });

    test('max drawdown is peak to trough', () => {
        expect(svc.maxDrawdown([0.1, -0.2, 0.05])).toBeCloseTo(-0.2, 10);
        expect(svc.maxDrawdown([0.01, 0.02])).toBe(0);
    });

    test('share transfer valued at market price on arrival day, not the old purchase prices booked later', () => {
        // A live transfer (2026-12-15): the equity jump matched the first records, which carry that day's
        // prices; on 12-17 it cancels them and re-books the shares at the other broker's cost.
        const T = '90000000000001';
        const f = svc.flowsByDate([
            { activity_type: 'CSD', date: '2026-11-30', net_amount: '5000' },
            { activity_type: 'ACATS', status: 'canceled', date: '2026-12-15', qty: '500', price: '4.00', description: `ACAT Share For ${T}@000001` },
            { activity_type: 'ACATS', status: 'canceled', date: '2026-12-15', qty: '40', price: '8.50', description: `ACAT Share For ${T}@000004` },
            { activity_type: 'ACATS', status: 'canceled', date: '2026-12-15', qty: '100', price: '5.00', description: `ACAT Share For ${T}@000002` },
            { activity_type: 'ACATC', date: '2026-12-15', net_amount: '250' },
            { activity_type: 'ACATC', date: '2026-12-15', net_amount: '-50' },
            { activity_type: 'ACATS', status: 'executed', date: '2026-12-17', qty: '60', price: '25.00', description: `ACAT Share for transfer ${T}@000002` },
            { activity_type: 'ACATS', status: 'canceled', date: '2026-12-17', qty: '-500', price: '4.00', description: `ACAT Share For ${T}@000001` },
            { activity_type: 'DIV', date: '2026-12-10', net_amount: '3' },
        ]);
        expect(f.get('2026-12-15')).toBeCloseTo(500 * 4 + 40 * 8.5 + 100 * 5 + 200, 6);
        expect(f.has('2026-12-17')).toBe(false);
        expect(f.get('2026-11-30')).toBe(5000);
        expect(f.has('2026-12-10')).toBe(false);
    });

    test('paper opening balance is not new money', () => {
        const acts = [
            { id: 'j1', activity_type: 'JNLC', date: '2026-12-01', net_amount: '100000' },
            { id: 'f1', activity_type: 'FILL', side: 'buy', symbol: 'X', qty: '1', price: '1', transaction_time: '2026-12-02T15:00:00Z' },
            { id: 'j2', activity_type: 'JNLC', date: '2026-12-05', net_amount: '100000' }, // after trading began: real money
        ];
        const ids = svc.openingBalanceIds(acts, 100000);
        expect([...ids]).toEqual(['j1']);
        expect(svc.flowsByDate(acts, { skip: ids }).get('2026-12-05')).toBe(100000);
        expect(svc.flowsByDate(acts, { skip: ids }).has('2026-12-01')).toBe(false);
    });

    test('fills move cash; options count ×100', () => {
        const c = svc.cashByDate([
            { activity_type: 'FILL', side: 'buy', symbol: 'AAPL', qty: '2', price: '100', transaction_time: '2026-12-01T15:00:00Z' },
            { activity_type: 'FILL', side: 'sell_short', symbol: 'TFC261218P00047500', qty: '1', price: '0.65', transaction_time: '2026-12-01T16:00:00Z' },
        ]);
        expect(c.get('2026-12-01')).toBeCloseTo(-200 + 65, 6);
    });

    test('"is it learning?" blocks, partial block, trend and months', () => {
        // 9 swing closes in blocks of 3: block PF 0.5, 1, 2 → improving. One core close is ignored.
        const mk = (day, pnl, strategy = 'swing') => ({ time: `2026-0${day < 5 ? 1 : 2}-0${day}T15:00:00Z`, pnl, strategy });
        const ev = [mk(1, 10), mk(1, -20), mk(2, 0), mk(2, 10), mk(3, -10), mk(3, 0), mk(4, 20), mk(5, -10), mk(5, 0),
            mk(6, 5), mk(6, -1, 'core')];
        const lc = svc.learningCheck(ev, { size: 3 });
        expect(lc.blocks.map(b => b.profitFactor)).toEqual([0.5, 1, 2]);
        expect(lc.trend).toBeCloseTo(0.75, 10);
        expect(lc.partial.closes).toBe(1);
        expect(lc.monthly.map(m => [m.month, m.closes])).toEqual([['2026-01', 7], ['2026-02', 3]]);
        expect(svc.learningCheck(ev.slice(0, 6), { size: 3 }).trend).toBeNull();
    });

    test('verdict follows the approved table', () => {
        const base = { days: 100 };
        expect(svc.verdict({ ...base, twr: 0.1, spy: 0.05, blend: 0.04 }, { closedTrades: 50 })).toMatch(/^BEATS SPY AND/);
        expect(svc.verdict({ ...base, twr: 0.06, spy: 0.05, blend: 0.08 }, { closedTrades: 50 })).toMatch(/^BEATS SPY ONLY/);
        expect(svc.verdict({ ...base, twr: 0.04, spy: 0.05, blend: 0.03 }, { closedTrades: 50 })).toMatch(/^LOSES TO SPY, BEATS/);
        expect(svc.verdict({ ...base, twr: 0.01, spy: 0.05, blend: 0.03 }, { closedTrades: 50 })).toMatch(/^LOSES TO BOTH/);
        expect(svc.verdict({ days: 10, twr: 0.5, spy: 0, blend: 0 }, { closedTrades: 50 })).toMatch(/^TOO FEW/);
    });
});
