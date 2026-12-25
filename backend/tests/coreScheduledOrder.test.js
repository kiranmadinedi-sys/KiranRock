// 2026-12-24: scheduled Core orders — place any time, the app sends them in market hours after re-checking.
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

describe('scheduled Core orders — timing rules', () => {
    const m = require('../src/services/coreManualOrderService');

    test('before the open on a trading day, the order belongs to today', () => {
        expect(m.nextSessionDay(new Date('2026-12-24T08:30:00Z'))).toBe('2026-12-24'); // 2:30 AM CT
    });

    test('after an early close it rolls past the holiday and the weekend', () => {
        // Dec 24 closes 1:00 PM ET; Dec 25 holiday; Dec 26-27 weekend
        expect(m.nextSessionDay(new Date('2026-12-24T18:30:00Z'))).toBe('2026-12-28');
    });

    test('session info knows the early close', () => {
        const s = m.sessionInfo(new Date('2026-12-24T08:30:00Z'));
        expect(s).toMatchObject({ day: '2026-12-24', closeEt: '1:00 PM', earlyClose: true, atOpenEt: '9:35 AM', latestEt: '12:40 PM' });
        expect(m.sessionInfo(new Date('2026-12-28T08:30:00Z'))).toMatchObject({ closeEt: '4:00 PM', earlyClose: false });
    });

    test('"at the open" = 9:35 ET of that session', () => {
        const t = m.resolveRunAt('open', new Date('2026-12-24T08:30:00Z'));
        expect(t.day).toBe('2026-12-24');
        expect(t.runAt.toISOString()).toBe('2026-12-24T14:35:00.000Z'); // 9:35 EST
    });

    test('a chosen time must be inside the session and 20 min before its close', () => {
        const night = new Date('2026-12-24T08:30:00Z');
        expect(m.resolveRunAt('10:30', night).runAt.toISOString()).toBe('2026-12-24T15:30:00.000Z');
        expect(m.resolveRunAt('09:00', night).error).toMatch(/between 9:30 AM and 12:40 PM ET \(early close/);
        expect(m.resolveRunAt('12:50', night).error).toMatch(/12:40 PM/);
        expect(m.resolveRunAt('25:00', night).error).toMatch(/Pick a time/);
    });

    test('a chosen time already past today is refused; "open" while open means now', () => {
        const at11 = new Date('2026-12-24T16:00:00Z'); // 11:00 AM ET, market open
        expect(m.resolveRunAt('10:30', at11).error).toMatch(/already passed/);
        expect(m.resolveRunAt('open', at11).runAt).toEqual(at11);
    });
});

describe('scheduled Core orders — the send tick', () => {
    let m, query, tg, broker, rows, quote;

    beforeEach(() => {
        jest.resetModules();
        rows = [];
        quote = 150;
        jest.doMock('../src/config/database', () => ({ query: jest.fn() }));
        jest.doMock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
        jest.doMock('../src/services/coreHoldingsService', () => ({
            ensureTable: jest.fn().mockResolvedValue(),
            getCoreRows: jest.fn().mockResolvedValue([{ symbol: 'ANT', targetPct: 12 }]),
            getSettings: jest.fn().mockResolvedValue({ cashReservePct: 12 }),
        }));
        jest.doMock('../src/services/brokerService', () => ({
            getAccountInfo: jest.fn().mockResolvedValue({ portfolioValue: 11000, cashBalance: 2300 }),
            getPositions: jest.fn().mockResolvedValue([{ symbol: 'ANT', qty: '6', marketValue: '900' }]),
            buyMarket: jest.fn().mockResolvedValue({ orderId: 'ord-9', status: 'new', filledQty: 0 }),
            sellMarket: jest.fn(),
        }));
        jest.doMock('../src/services/coreAddonsService', () => ({ getAddonSettings: jest.fn().mockResolvedValue({ sweepQty: 0 }), SWEEP_SYMBOL: 'SGOV' }));
        jest.doMock('../src/services/dataProvider', () => ({ getQuote: jest.fn(async () => ({ price: quote })) }));
        jest.doMock('../src/services/userDatabaseService', () => ({ getUserAlpacaCredentials: jest.fn().mockResolvedValue({ keyId: 'k', secretKey: 's', isPaper: false, source: 'user' }) }));
        jest.doMock('../src/services/telegramAlertService', () => ({ sendMessage: jest.fn().mockResolvedValue() }));
        jest.doMock('axios', () => ({ get: jest.fn(), delete: jest.fn() }));
        m = require('../src/services/coreManualOrderService');
        query = require('../src/config/database').query;
        tg = require('../src/services/telegramAlertService');
        broker = require('../src/services/brokerService');
        require('axios').get.mockResolvedValue({ data: [] }); // no open orders at the broker
        // Tiny in-memory core_manual_orders.
        query.mockImplementation(async (sql, params = []) => {
            if (/SET status = 'expired'/.test(sql)) {
                const [today, afterClose] = params;
                const hit = rows.filter(r => r.status === 'scheduled' && (r.day < today || (r.day === today && afterClose)));
                hit.forEach(r => { r.status = 'expired'; });
                return { rows: hit.map(r => ({ user_id: r.user_id, symbol: r.symbol, side: r.side, lim: r.lim, day: r.day })) };
            }
            if (/WHERE status = 'scheduled' AND et_date = \$1::date AND run_at <= \$2/.test(sql))
                return { rows: rows.filter(r => r.status === 'scheduled' && r.day === params[0] && r.runAt <= params[1]).map(r => ({ ...r, keep_cash: false })) };
            if (/SET status = 'submitting', claimed_at = NOW\(\)/.test(sql)) {
                const r = rows.find(x => x.id === params[0] && x.status === 'scheduled');
                if (!r) return { rows: [] };
                r.status = 'submitting'; return { rows: [{ id: r.id }] };
            }
            if (/SET status = 'skipped'/.test(sql)) { const r = rows.find(x => x.id === params[0]); r.status = 'skipped'; r.reason = params[1]; return { rows: [] }; }
            if (/SET status = \$2, order_id = \$3/.test(sql)) { const r = rows.find(x => x.id === params[0]); Object.assign(r, { status: params[1], order_id: params[2], qty: params[5] }); return { rows: [] }; }
            if (/SET status = 'canceled', notified_status = 'canceled' WHERE id = \$1 AND status = 'scheduled'/.test(sql)) {
                const r = rows.find(x => x.id === params[0] && x.status === 'scheduled');
                if (!r) return { rows: [] };
                r.status = 'canceled'; return { rows: [{ id: r.id }] };
            }
            if (/SELECT id, symbol, side, status, order_id, tif, parent_id FROM core_manual_orders WHERE id = \$1 AND user_id = \$2/.test(sql))
                return { rows: rows.filter(r => r.id === params[0] && r.user_id === params[1]).map(r => ({ ...r, order_id: r.order_id || null })) };
            if (/held_cash_usd::float AS v/.test(sql)) return { rows: [{ v: 0 }] };
            return { rows: [] };
        });
    });

    const sched = (o = {}) => ({ id: 7, user_id: 'u1', symbol: 'ANT', side: 'buy', lim: 148, day: '2026-12-24', runAt: '2026-12-24T14:35:00.000Z', status: 'scheduled', ...o });

    test('sends a due order in market hours with a recomputed share count and the user limit', async () => {
        rows.push(sched());
        const r = await m.runScheduledTick(new Date('2026-12-24T14:40:00Z')); // 9:40 ET
        expect(r.sent).toBe(1);
        // target 12% of 11,000 = 1,320; holds 900 → gap 420; free cash 2,300 − 1,320 reserve = 980 → 420 / 148
        expect(broker.buyMarket).toHaveBeenCalledWith('u1', 'ANT', 2.8378, expect.objectContaining({ limitPrice: 148, executedBy: 'CORE' }));
        expect(rows[0]).toMatchObject({ status: 'new', order_id: 'ord-9' });
        expect(tg.sendMessage.mock.calls[0][1]).toMatch(/scheduled order was sent/);
    });

    test('not yet due, or market closed: nothing is sent', async () => {
        rows.push(sched({ runAt: '2026-12-24T15:30:00.000Z' }));
        await m.runScheduledTick(new Date('2026-12-24T14:40:00Z'));
        rows.push(sched({ id: 8, symbol: 'SPY' }));
        await m.runScheduledTick(new Date('2026-12-24T13:00:00Z')); // 8:00 AM ET, before the open
        expect(broker.buyMarket).not.toHaveBeenCalled();
    });

    test('price moved more than 10% from the limit overnight → skipped, told why, nothing traded', async () => {
        quote = 170;
        rows.push(sched());
        const r = await m.runScheduledTick(new Date('2026-12-24T14:40:00Z'));
        expect(r.skipped).toBe(1);
        expect(broker.buyMarket).not.toHaveBeenCalled();
        expect(rows[0].status).toBe('skipped');
        expect(tg.sendMessage.mock.calls[0][1]).toMatch(/was NOT sent: Limit \$148\.00 is .*% away/);
    });

    test('an order whose day ended unsent expires and is never sent on a later day', async () => {
        rows.push(sched({ day: '2026-12-23', runAt: '2026-12-23T14:35:00.000Z' }));
        const r = await m.runScheduledTick(new Date('2026-12-24T14:40:00Z'));
        expect(r.expired).toBe(1);
        expect(broker.buyMarket).not.toHaveBeenCalled();
        expect(tg.sendMessage.mock.calls[0][1]).toMatch(/was not sent/);
    });

    test('broker call errors but the order exists: found by its own client_order_id, recorded as sent', async () => {
        rows.push(sched());
        broker.buyMarket.mockRejectedValueOnce(new Error('socket hang up'));
        const ax = require('axios');
        ax.get.mockImplementation(async (url, cfg) => url.endsWith('/v2/orders:by_client_order_id')
            ? { data: cfg.params.client_order_id === 'core-manual-7' ? { id: 'ord-77', side: 'buy', status: 'new', filled_qty: '0' } : null }
            : { data: [] });
        await m.runScheduledTick(new Date('2026-12-24T14:40:00Z'));
        expect(rows[0]).toMatchObject({ status: 'new', order_id: 'ord-77' });
        // never a list lookup by symbol (it could pick up a Core GTC order on the same stock)
        expect(ax.get.mock.calls.some(([u, cfg]) => /\/v2\/orders$/.test(u) && cfg?.params?.symbols)).toBe(false);
    });

    test('broker call errors and the id is unknown at the broker (404) → failed, not matched to another order', async () => {
        rows.push(sched());
        broker.buyMarket.mockRejectedValueOnce(new Error('socket hang up'));
        require('axios').get.mockImplementation(async (url) => {
            if (url.endsWith('/v2/orders:by_client_order_id')) { const e = new Error('404'); e.response = { status: 404 }; throw e; }
            return { data: [{ id: 'gtc-1', side: 'buy', client_order_id: 'core-gtc-3-1', status: 'new' }] };
        });
        await m.runScheduledTick(new Date('2026-12-24T14:40:00Z'));
        expect(rows[0].order_id).toBeUndefined();
    });

    test('Cancel before it is sent stays in the app (no broker call), and the tick then skips it', async () => {
        rows.push(sched());
        await m.cancelOrder('u1', 7);
        expect(rows[0].status).toBe('canceled');
        expect(require('axios').delete).not.toHaveBeenCalled();
        await m.runScheduledTick(new Date('2026-12-24T14:40:00Z'));
        expect(broker.buyMarket).not.toHaveBeenCalled();
    });
});
