// 2026-12-24: multi-day Core orders ("keep trying for 1 week / 1 month / until a date"), buy and sell.
// Design + cold review: docs/DESIGN_CORE_MULTIDAY_ORDERS_2026-12.md
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

describe('multi-day Core orders — rules', () => {
    const m = require('../src/services/coreManualOrderService');

    test('end day: 1 week, 1 month (short month clamps), a date up to 90 days', () => {
        expect(m.standingEndDay('1w', '2026-12-28')).toEqual({ endDay: '2027-01-04' });
        expect(m.standingEndDay('1m', '2027-01-31')).toEqual({ endDay: '2027-02-28' });
        expect(m.standingEndDay('date', '2026-12-28', '2027-02-15')).toEqual({ endDay: '2027-02-15' });
        expect(m.standingEndDay('date', '2026-12-28', '2027-04-30').error).toMatch(/within 90 days/);
        expect(m.standingEndDay('date', '2026-12-28', '2026-12-20').error).toMatch(/on or after/);
        expect(m.standingEndDay('forever', '2026-12-28').error).toBeTruthy();
    });

    test('send time stays inside each day\'s session (early close clamps a late time)', () => {
        expect(m.standingRunMin('open', '2026-12-28')).toBe(9 * 60 + 35);
        expect(m.standingRunMin('15:30', '2026-12-28')).toBe(15 * 60 + 30);
        expect(m.standingRunMin('15:30', '2026-12-24')).toBe(12 * 60 + 40); // 1 PM close − 20 min
    });

    test('creating a multi-day order: patient-side limit may be far, paying-up side keeps the 10% guard', () => {
        const opt = { passiveMax: m.PASSIVE_MAX_MULTIDAY };
        expect(m.checkLimit(120, 153, 'buy', opt)).toBeNull();         // buy 22% below: just waits
        expect(m.checkLimit(70, 153, 'buy', opt)).toMatch(/within 50%/);
        expect(m.checkLimit(175, 153, 'buy', opt)).toMatch(/within 10%/); // buy 14% above: typo guard
        expect(m.checkLimit(190, 153, 'sell', opt)).toBeNull();        // sell 24% above: waits
        expect(m.checkLimit(120, 153, 'buy')).toMatch(/within 10%/);    // one-day orders unchanged
    });
});

describe('multi-day Core orders — daily ticks', () => {
    let m, query, tg, broker, core, standing, orders, account, positions, nextId;
    const MON = '2026-12-28';
    const at = (hhmm, day = MON) => new Date(`${day}T${hhmm}:00-05:00`); // ET (EST)

    beforeEach(() => {
        jest.resetModules();
        nextId = 100;
        standing = [{ id: 1, user_id: 'u1', symbol: 'ANT', side: 'buy', lim: 146, keep_cash: false, when_mode: 'open',
            start_day: MON, end_day: '2027-01-04', status: 'active', skip_streak: 0, sent_days: 0, mode: 'daily' }];
        orders = [];
        account = { portfolioValue: 11000, cashBalance: 2300 };
        positions = [{ symbol: 'ANT', qty: '6', marketValue: '900' }];
        jest.doMock('../src/config/database', () => ({ query: jest.fn() }));
        jest.doMock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
        jest.doMock('../src/services/coreHoldingsService', () => ({
            ensureTable: jest.fn().mockResolvedValue(),
            getCoreRows: jest.fn().mockResolvedValue([{ symbol: 'ANT', targetPct: 12 }]),
            getSettings: jest.fn().mockResolvedValue({ cashReservePct: 12 }),
        }));
        jest.doMock('../src/services/brokerService', () => ({
            getAccountInfo: jest.fn(async () => account),
            getPositions: jest.fn(async () => positions),
            buyMarket: jest.fn().mockResolvedValue({ orderId: 'ord-9', status: 'new', filledQty: 0 }),
            sellMarket: jest.fn(),
        }));
        jest.doMock('../src/services/coreAddonsService', () => ({ getAddonSettings: jest.fn().mockResolvedValue({ sweepQty: 0 }), SWEEP_SYMBOL: 'SGOV' }));
        jest.doMock('../src/services/dataProvider', () => ({ getQuote: jest.fn(async () => ({ price: 120 })) }));
        jest.doMock('../src/services/userDatabaseService', () => ({ getUserAlpacaCredentials: jest.fn().mockResolvedValue({ keyId: 'k', secretKey: 's', isPaper: false, source: 'user' }) }));
        jest.doMock('../src/services/telegramAlertService', () => ({ sendMessage: jest.fn().mockResolvedValue() }));
        jest.doMock('../src/services/tradingControlService', () => ({
            getGlobalTradingControl: jest.fn().mockResolvedValue({ globalTradingEnabled: true }),
            getUserTradingControls: jest.fn().mockResolvedValue({ emergencyStopEnabled: false }),
        }));
        jest.doMock('axios', () => ({ get: jest.fn().mockResolvedValue({ data: [] }), delete: jest.fn().mockResolvedValue({}) }));
        m = require('../src/services/coreManualOrderService');
        query = require('../src/config/database').query;
        tg = require('../src/services/telegramAlertService');
        broker = require('../src/services/brokerService');
        core = require('../src/services/coreHoldingsService');
        const S = id => standing.find(x => x.id === id);
        query.mockImplementation(async (sql, p = []) => {
            // ── core_standing_orders
            if (/SELECT id, user_id FROM core_standing_orders WHERE status = 'active'/.test(sql))
                return { rows: standing.filter(s => s.status === 'active' && (s.end_day < p[0] || (s.end_day === p[0] && p[1]))) };
            if (/UPDATE core_standing_orders SET status = CASE WHEN mode = 'gtc' THEN 'ending' ELSE \$2 END/.test(sql)) {
                const s = S(p[0]); if (!s || s.status !== 'active') return { rows: [] };
                Object.assign(s, { status: s.mode === 'gtc' ? 'ending' : p[1], pending_status: p[1], end_reason: p[2] }); return { rows: [s] };
            }
            if (/FROM core_standing_orders\s+WHERE status = 'active' AND mode = 'daily' AND start_day <= \$1::date/.test(sql))
                return { rows: standing.filter(s => s.status === 'active' && s.mode === 'daily' && s.start_day <= p[0] && s.end_day >= p[0]) };
            if (/SELECT id, status, end_day::text AS "endDay", sent_days, skip_streak FROM core_standing_orders WHERE id = \$1/.test(sql))
                return { rows: S(p[0]) ? [{ ...S(p[0]), endDay: S(p[0]).end_day }] : [] };
            if (/SELECT id, side, status, end_day::text AS "endDay" FROM core_standing_orders WHERE user_id = \$1 AND symbol = \$2 AND status IN \('active','ending'\)/.test(sql))
                return { rows: standing.filter(s => s.user_id === p[0] && s.symbol === p[1] && ['active', 'ending'].includes(s.status)).map(s => ({ ...s, endDay: s.end_day })) };
            if (/SET skip_streak = skip_streak \+ 1/.test(sql)) { const s = S(p[0]); s.skip_streak++; return { rows: [{ skip_streak: s.skip_streak }] }; }
            if (/SET sent_days = sent_days \+ 1, skip_streak = 0/.test(sql)) { const s = S(p[0]); s.sent_days++; s.skip_streak = 0; return { rows: [{ status: s.status }] }; }
            if (/SELECT symbol FROM core_standing_orders WHERE user_id = \$1 AND status IN \('active','ending'\)/.test(sql))
                return { rows: [...standing.filter(s => s.user_id === p[0] && ['active', 'ending'].includes(s.status)), ...orders.filter(o => o.user_id === p[0] && o.side === 'buy' && o.day === p[1] && ['scheduled', 'new'].includes(o.status))].map(x => ({ symbol: x.symbol })) };
            if (/COALESCE\(SUM\(filled_qty\), 0\)::float AS qty/.test(sql)) return { rows: [{ qty: 0, avg: null }] };
            // ── core_manual_orders
            if (/INSERT INTO core_manual_orders[\s\S]*FROM core_standing_orders WHERE id = \$8 AND status = 'active'/.test(sql)) {
                const s = S(p[7]);
                if (!s || s.status !== 'active' || orders.some(o => o.user_id === p[0] && o.symbol === p[1] && o.day === p[2])) return { rows: [] };
                const o = { id: nextId++, user_id: p[0], symbol: p[1], day: p[2], side: p[3], lim: p[4], keep_cash: p[5], status: 'scheduled', runAt: p[6], parent_id: p[7] };
                orders.push(o); return { rows: [{ id: o.id }] };
            }
            if (/SET status = 'expired', notified_status = 'expired'\s+WHERE status = 'scheduled' AND \(et_date/.test(sql)) {
                const hit = orders.filter(o => o.status === 'scheduled' && (o.day < p[0] || (o.day === p[0] && p[1])));
                hit.forEach(o => { o.status = 'expired'; }); return { rows: hit };
            }
            if (/WHERE status = 'scheduled' AND et_date = \$1::date AND run_at <= \$2/.test(sql))
                return { rows: orders.filter(o => o.status === 'scheduled' && o.day === p[0] && o.runAt <= p[1]) };
            if (/SET status = 'submitting', claimed_at = NOW\(\)/.test(sql)) {
                const o = orders.find(x => x.id === p[0] && x.status === 'scheduled');
                if (!o || (o.parent_id && S(o.parent_id).status !== 'active')) return { rows: [] };
                o.status = 'submitting'; return { rows: [{ id: o.id }] };
            }
            if (/SET status = 'canceled', notified_status = 'canceled' WHERE id = \$1 AND status = 'scheduled'/.test(sql)) {
                const o = orders.find(x => x.id === p[0] && x.status === 'scheduled'); if (!o) return { rows: [] };
                o.status = 'canceled'; return { rows: [{ id: o.id }] };
            }
            if (/SET status = 'skipped'/.test(sql)) { const o = orders.find(x => x.id === p[0]); o.status = 'skipped'; o.detail = p[1]; return { rows: [] }; }
            if (/SET status = \$2, order_id = \$3/.test(sql)) { const o = orders.find(x => x.id === p[0]); Object.assign(o, { status: p[1], order_id: p[2], qty: p[5] }); return { rows: [] }; }
            if (/SELECT side, status FROM core_manual_orders WHERE user_id = \$1 AND symbol = \$2 AND et_date = \$3/.test(sql))
                return { rows: orders.filter(o => o.user_id === p[0] && o.symbol === p[1] && o.day === p[2] && o.id !== p[3] && o.tif !== 'gtc' && !(o.order_id == null && ['canceled', 'skipped', 'expired', 'failed'].includes(o.status))) };
            if (/held_cash_usd::float AS v/.test(sql)) return { rows: [{ v: 0 }] };
            return { rows: [] };
        });
    });

    const msgs = () => tg.sendMessage.mock.calls.map(c => c[1]);

    test("day 1: today's part is made once, sent at 9:35 with the limit even when the price is far below it, first-day message", async () => {
        await m.runCoreOrderTicks(at('08:00'));
        await m.runCoreOrderTicks(at('09:00'));
        expect(orders).toHaveLength(1);
        expect(broker.buyMarket).not.toHaveBeenCalled(); // market not open yet
        const r = await m.runCoreOrderTicks(at('09:40'));
        expect(r.sent).toBe(1);
        // quote $120 is 18% under the $146 limit: a better fill, not a reason to skip
        expect(broker.buyMarket).toHaveBeenCalledWith('u1', 'ANT', expect.any(Number), expect.objectContaining({ limitPrice: 146, clientOrderId: `core-manual-${orders[0].id}` }));
        expect(standing[0].sent_days).toBe(1);
        expect(msgs().some(t => /multi-day buy \(until 2027-01-04\): today's order was sent/.test(t))).toBe(true);
    });

    test('later days are quiet: sent without a message', async () => {
        standing[0].sent_days = 2;
        await m.runCoreOrderTicks(at('09:40'));
        expect(broker.buyMarket).toHaveBeenCalledTimes(1);
        expect(tg.sendMessage).not.toHaveBeenCalled();
    });

    test('target reached → the multi-day order is done, with one message', async () => {
        positions = [{ symbol: 'ANT', qty: '9', marketValue: '1320' }];
        await m.runCoreOrderTicks(at('09:40'));
        expect(broker.buyMarket).not.toHaveBeenCalled();
        expect(standing[0].status).toBe('done');
        expect(msgs().filter(t => /is complete/.test(t))).toHaveLength(1);
    });

    test('not enough free cash → skip today only; one message for a run of skips', async () => {
        account = { portfolioValue: 11000, cashBalance: 1300 }; // below the 12% reserve
        await m.runCoreOrderTicks(at('09:40'));
        expect(standing[0]).toMatchObject({ status: 'active', skip_streak: 1 });
        await m.runCoreOrderTicks(at('09:40', '2026-12-29'));
        expect(standing[0]).toMatchObject({ status: 'active', skip_streak: 2 });
        expect(msgs().filter(t => /skipped today/.test(t))).toHaveLength(1);
        expect(broker.buyMarket).not.toHaveBeenCalled();
    });

    test('cash promised to other waiting buy orders is not counted as free', async () => {
        require('axios').get.mockResolvedValue({ data: [{ side: 'buy', qty: '10', filled_qty: '0', limit_price: '100' }] }); // $1,000 promised
        await m.runCoreOrderTicks(at('09:40'));
        // 2,300 cash − 1,000 promised = 1,300 ≤ 1,320 reserve → nothing free today
        expect(broker.buyMarket).not.toHaveBeenCalled();
        expect(standing[0].skip_streak).toBe(1);
    });

    test('a network / data error skips today but never stops the order', async () => {
        broker.getAccountInfo.mockRejectedValueOnce(new Error('ETIMEDOUT'));
        await m.runCoreOrderTicks(at('09:40'));
        expect(standing[0]).toMatchObject({ status: 'active', skip_streak: 1 });
    });

    test('stock no longer in Core → stopped, with the reason', async () => {
        core.getCoreRows.mockResolvedValue([]);
        await m.runCoreOrderTicks(at('09:40'));
        expect(standing[0].status).toBe('stopped');
        expect(msgs().some(t => /stopped: ANT is not in your Core list/.test(t))).toBe(true);
    });

    test('Cancel wins the race: a part already made for today is not sent once the order is canceled', async () => {
        await m.runCoreOrderTicks(at('09:00'));     // today's part made
        standing[0].status = 'canceled';             // user cancels before 9:35
        await m.runCoreOrderTicks(at('09:40'));
        expect(broker.buyMarket).not.toHaveBeenCalled();
        expect(orders[0].status).toBe('canceled');
    });

    test('canceled while being sent → the broker order is taken back at once', async () => {
        broker.buyMarket.mockImplementation(async () => { standing[0].status = 'canceled'; return { orderId: 'ord-9', status: 'new', filledQty: 0 }; });
        await m.runCoreOrderTicks(at('09:40'));
        expect(require('axios').delete).toHaveBeenCalledWith(expect.stringMatching(/\/v2\/orders\/ord-9$/), expect.any(Object));
    });

    test('end date passed → expired, one message with the total', async () => {
        standing[0].end_day = '2026-12-24';
        await m.runCoreOrderTicks(at('08:00'));
        expect(standing[0].status).toBe('expired');
        expect(msgs().filter(t => /reached its end date: nothing filled/.test(t))).toHaveLength(1);
        expect(orders).toHaveLength(0);
    });

    test('no part is made on a holiday or in the last 20 minutes of the day', async () => {
        standing[0].start_day = '2026-12-24';
        await m.runCoreOrderTicks(new Date('2026-12-25T15:00:00Z')); // Christmas
        await m.runCoreOrderTicks(at('15:45'));                     // 15 min before the close
        expect(orders).toHaveLength(0);
    });

    test("Core's daily buy leaves alone a stock with an active multi-day order (buy or sell)", async () => {
        standing.push({ ...standing[0], id: 2, symbol: 'V', side: 'sell' });
        expect([...await m.coreSkipSymbols('u1', at('10:00'))].sort()).toEqual(['ANT', 'V']);
    });
});
