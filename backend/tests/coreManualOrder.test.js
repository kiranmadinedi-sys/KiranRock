// 2026-12-23: Core "Sell down to target" / "Buy up to target" with the user's own limit price.
const m = require('../src/services/coreManualOrderService');

describe('limit price', () => {
    test('suggested limit is 0.5% through the quote', () => {
        expect(m.suggestedLimit('sell', 100)).toBe(99.5);
        expect(m.suggestedLimit('buy', 100)).toBe(100.5);
    });
    test('fat-finger guard: within ±10% of the live price', () => {
        expect(m.checkLimit(95, 100)).toBeNull();
        expect(m.checkLimit(111, 100)).toMatch(/11\.0% away/);
        expect(m.checkLimit(0, 100)).toMatch(/above \$0/);
        expect(m.checkLimit(100, 0)).toMatch(/No live price/);
    });
});

describe('planSell', () => {
    // Account $11,000; SPY target 24% = $2,640; holding $4,136 at $729.6/share (5.6688 sh)
    const base = { equity: 11000, targetPct: 24, value: 4136, qty: 5.6688, limitPrice: 726 };
    test('sells only the excess, never below target', () => {
        const p = m.planSell(base);
        expect(p.ok).toBe(true);
        const perShare = 4136 / 5.6688; // market price is higher than the limit, so size at market
        expect(4136 - p.qty * perShare).toBeGreaterThanOrEqual(2640 - 0.01);
        expect(p.qty).toBeCloseTo(1496 / perShare, 3);
    });
    test('a limit above the market sizes at the limit (fewer shares)', () => {
        const p = m.planSell({ ...base, limitPrice: 760 });
        expect(p.qty).toBeCloseTo(1496 / 760, 3);
    });
    test('0% target is refused (hold-only, not "sell all")', () => {
        expect(m.planSell({ ...base, targetPct: 0 }).ok).toBe(false);
    });
    test('under the $50 minimum is refused', () => {
        expect(m.planSell({ ...base, value: 2680 }).ok).toBe(false);
    });
    test('never sells more than is held', () => {
        const p = m.planSell({ equity: 11000, targetPct: 1, value: 4136, qty: 0.5, limitPrice: 726 });
        expect(p.qty).toBeLessThanOrEqual(0.5);
    });
});

describe('planBuy', () => {
    const base = { equity: 11000, targetPct: 12, value: 880, cash: 3000, reservePct: 12, limitPrice: 150 };
    test('buys the gap when cash above the reserve allows', () => {
        const p = m.planBuy(base); // gap 1320 - 880 = 440; free = 3000 - 1320 = 1680
        expect(p.ok).toBe(true);
        expect(p.estCost).toBeLessThanOrEqual(440);
        expect(p.limitedByCash).toBe(false);
    });
    test('limited by cash above the reserve', () => {
        const p = m.planBuy({ ...base, cash: 1520 }); // free = 200
        expect(p.ok).toBe(true);
        expect(p.estCost).toBeLessThanOrEqual(200);
        expect(p.limitedByCash).toBe(true);
    });
    test('cash set aside from sales counts as reserve', () => {
        expect(m.planBuy({ ...base, cash: 1520, heldCashUsd: 200 }).ok).toBe(false);
    });
    test('no free cash -> refused with the reason', () => {
        const p = m.planBuy({ ...base, cash: 1000 });
        expect(p.ok).toBe(false);
        expect(p.reason).toMatch(/Not enough free cash/);
    });
    test('at target -> refused', () => {
        expect(m.planBuy({ ...base, value: 1300 }).ok).toBe(false);
    });
});

describe('fifoSale + wash sale', () => {
    const now = new Date('2026-12-23T16:00:00Z');
    const events = [
        { time: '2025-10-01T15:00:00Z', side: 'buy', qty: 1, price: 600 },  // long-term lot
        { time: '2026-10-27T15:00:00Z', side: 'buy', qty: 2, price: 770 },
        { time: '2026-11-05T15:00:00Z', side: 'sell', qty: 0.5, price: 735 }, // consumes half the oldest lot
        { time: '2026-12-10T15:00:00Z', side: 'buy', qty: 1, price: 720 },
    ];
    test('oldest shares first, short/long split', () => {
        const s = m.fifoSale(events, 1.5, 730, now);
        // 0.5 left of the 600 lot (long-term: +65), then 1 of the 770 lot (short-term: -40)
        expect(s.longTerm).toBeCloseTo(65, 2);
        expect(s.shortTerm).toBeCloseTo(-40, 2);
        expect(s.lossLots).toBe(1);
        expect(s.longTermFrom).toBe('2027-10-28');
    });
    test('wash-sale warning when a sold lot is at a loss and the stock was bought in the last 30 days', () => {
        const s = m.fifoSale(events, 1.5, 730, now);
        expect(m.washSaleRisk(events, s, now)).toBe(true);
        const gainOnly = m.fifoSale(events, 0.5, 730, now);
        expect(m.washSaleRisk(events, gainOnly, now)).toBe(false);
    });
    test('transferred-in shares have unknown basis', () => {
        const s = m.fifoSale([{ time: '2026-12-15T12:00:00Z', side: 'buy', qty: 10, price: null }], 4, 3, now);
        expect(s.unknownQty).toBe(4);
        expect(s.shortTerm).toBe(0);
    });
    test('missing history counts as unknown basis', () => {
        expect(m.fifoSale([], 2, 10, now).unknownQty).toBe(2);
    });
});

describe('price ticks', () => {
    test('cents at $1+, 4 decimals below $1', () => {
        expect(m.roundPrice(726.12345)).toBe(726.12);
        expect(m.roundPrice(0.123456)).toBe(0.1235);
    });
});
