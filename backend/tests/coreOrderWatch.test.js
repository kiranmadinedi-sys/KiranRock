// 2026-12-23: Core orders panel: live status, Cancel, and a Telegram message when a waiting order fills/expires.
describe('Core manual order watch + cancel', () => {
    let m, query, axios, tg, rows;

    beforeEach(() => {
        jest.resetModules();
        rows = [];
        jest.doMock('../src/config/database', () => ({ query: jest.fn() }));
        jest.doMock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
        jest.doMock('../src/services/coreHoldingsService', () => ({ ensureTable: jest.fn().mockResolvedValue() }));
        jest.doMock('../src/services/userDatabaseService', () => ({ getUserAlpacaCredentials: jest.fn().mockResolvedValue({ keyId: 'k', secretKey: 's', isPaper: false, source: 'user' }) }));
        jest.doMock('../src/services/telegramAlertService', () => ({ sendMessage: jest.fn().mockResolvedValue() }));
        jest.doMock('axios', () => ({ get: jest.fn(), delete: jest.fn() }));
        m = require('../src/services/coreManualOrderService');
        query = require('../src/config/database').query;
        axios = require('axios');
        tg = require('../src/services/telegramAlertService');
        // Tiny in-memory stand-in for core_manual_orders.
        query.mockImplementation(async (sql, params = []) => {
            if (/SELECT DISTINCT user_id/.test(sql)) return { rows: [...new Set(rows.map(r => r.user_id))].map(user_id => ({ user_id })) };
            if (/SELECT id, symbol, side, qty::float AS qty, limit_price::float AS "limitPrice", status, order_id/.test(sql))
                return { rows: rows.filter(r => r.user_id === params[0] && !['filled', 'canceled', 'expired', 'rejected', 'failed'].includes(r.status)) };
            if (/UPDATE core_manual_orders SET status = \$2, filled_qty/.test(sql)) {
                const r = rows.find(x => x.id === params[0]); Object.assign(r, { status: params[1], fq: params[2], fp: params[3] }); return { rows: [] };
            }
            if (/AND COALESCE\(notified_status,''\) <> status`?/.test(sql) || /COALESCE\(notified_status,''\) <> status\s*$/m.test(sql))
                return { rows: rows.filter(r => r.user_id === params[0] && (r.notified_status || '') !== r.status).map(r => ({ ...r, lim: r.lim })) };
            if (/SET notified_status = \$2 WHERE id = \$1/.test(sql)) { rows.find(x => x.id === params[0]).notified_status = params[1]; return { rows: [] }; }
            if (/SELECT id, symbol, side, status, order_id, tif, parent_id FROM core_manual_orders WHERE id = \$1 AND user_id = \$2/.test(sql))
                return { rows: rows.filter(r => r.id === params[0] && r.user_id === params[1]) };
            return { rows: [] };
        });
    });

    const order = (o = {}) => ({ id: 1, user_id: 'u1', symbol: 'ANT', side: 'buy', qty: 3.1943, lim: 148, limitPrice: 148, status: 'new', notified_status: 'new', order_id: 'ord-1', ...o });

    test('one Telegram message when a waiting order fills — and not again on the next tick', async () => {
        rows.push(order());
        axios.get.mockResolvedValue({ data: { status: 'filled', filled_qty: '3.1943', filled_avg_price: '147.90' } });
        await m.runOrderWatchTick();
        expect(tg.sendMessage).toHaveBeenCalledTimes(1);
        expect(tg.sendMessage.mock.calls[0][1]).toMatch(/order filled: 3\.1943 ANT @ \$147\.90/);
        await m.runOrderWatchTick();
        expect(tg.sendMessage).toHaveBeenCalledTimes(1);
    });

    test('quiet state changes (new → accepted) send nothing', async () => {
        rows.push(order());
        axios.get.mockResolvedValue({ data: { status: 'accepted', filled_qty: '0', filled_avg_price: null } });
        await m.runOrderWatchTick();
        expect(tg.sendMessage).not.toHaveBeenCalled();
    });

    test('expired unfilled order is reported', async () => {
        rows.push(order());
        axios.get.mockResolvedValue({ data: { status: 'expired', filled_qty: '0', filled_avg_price: null } });
        await m.runOrderWatchTick();
        expect(tg.sendMessage.mock.calls[0][1]).toMatch(/expired at the close unfilled/);
    });

    test("cancel only finds the user's own order", async () => {
        rows.push(order({ user_id: 'someone-else' }));
        await expect(m.cancelOrder('u1', 1)).rejects.toMatchObject({ status: 404 });
        expect(axios.delete).not.toHaveBeenCalled();
    });

    test('cancel refuses an order that is already final', async () => {
        rows.push(order({ status: 'filled' }));
        await expect(m.cancelOrder('u1', 1)).rejects.toMatchObject({ status: 400 });
        expect(axios.delete).not.toHaveBeenCalled();
    });

    test('cancel of an open order calls the broker for that order id', async () => {
        rows.push(order());
        axios.delete.mockResolvedValue({});
        axios.get.mockResolvedValue({ data: { status: 'canceled', filled_qty: '0', filled_avg_price: null } });
        await m.cancelOrder('u1', 1);
        expect(axios.delete).toHaveBeenCalledWith(expect.stringMatching(/\/v2\/orders\/ord-1$/), expect.any(Object));
    });
});
