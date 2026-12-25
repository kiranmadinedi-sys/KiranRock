// 2026-12-25: multi-day Core orders, whole shares held at Alpaca (GTC); less than one share → daily day orders.
// Design + cold review: docs/DESIGN_CORE_GTC_WHOLE_SHARES_2026-12.md
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

describe('whole shares needed (pure)', () => {
    const m = require('../src/services/coreManualOrderService');
    const ctx = { equity: 11000, targetPct: 12, value: 900, qty: 6 };
    test('buy: whole shares in the gap at the limit, cash is not a cap', () => {
        expect(m.wholeSharesNeeded('buy', ctx, 135)).toBe(3); // gap 420 / 135 = 3.11
        expect(m.wholeSharesNeeded('buy', { ...ctx, value: 1300 }, 135)).toBe(0); // under $50 left
        expect(m.wholeSharesNeeded('buy', { ...ctx, targetPct: 0 }, 135)).toBe(0);
    });
    test('sell: never below target, never more than held', () => {
        expect(m.wholeSharesNeeded('sell', { equity: 11000, targetPct: 5, value: 1800, qty: 12 }, 160)).toBe(7); // excess 1250 / 160
        expect(m.wholeSharesNeeded('sell', { equity: 11000, targetPct: 1, value: 1800, qty: 2.5 }, 150)).toBe(2);
    });
});

describe('open-order cash (swing + Core)', () => {
    const { openBuyNotionalOf } = require('../src/utils/openOrderCash');
    test('limit buys count, buy stops (short protection) and sells do not, options ×100', () => {
        expect(openBuyNotionalOf([
            { side: 'buy', type: 'limit', qty: '3', filled_qty: '1', limit_price: '135' },          // 270
            { side: 'buy', type: 'stop', qty: '10', filled_qty: '0', stop_price: '50' },            // 0
            { side: 'sell', type: 'limit', qty: '5', filled_qty: '0', limit_price: '99' },          // 0
            { side: 'buy', type: 'limit', qty: '2', filled_qty: '0', limit_price: '1.5', asset_class: 'us_option' }, // 300
            { side: 'buy', type: 'market', notional: '100', filled_qty: '0' },                       // 100
        ])).toBe(670);
    });
});

describe('multi-day whole-share orders — ticks', () => {
    let m, query, tg, ctl, ax, standing, orders, alpaca, account, positions, nextId, nextAlp, postFail, cancelBlocked;
    const MON = '2026-12-28';
    const at = (hhmm, day = MON) => new Date(`${day}T${hhmm}:00-05:00`); // ET (EST)
    const S = id => standing.find(x => x.id === id);
    const isFinal = st => ['filled', 'canceled', 'expired', 'rejected', 'failed', 'skipped', 'done_for_day'].includes(st);
    const notFound = () => { const e = new Error('404'); e.response = { status: 404 }; return e; };

    beforeEach(() => {
        jest.resetModules();
        nextId = 100; nextAlp = 1; postFail = null; cancelBlocked = false;
        standing = [{ id: 1, user_id: 'u1', symbol: 'ANT', side: 'buy', lim: 135, keep_cash: false, when_mode: 'open', start_day: MON,
            end_day: '2027-01-25', status: 'active', skip_streak: 0, sent_days: 0, mode: 'pending', gtc_seq: 0, cancel_fails: 0 }];
        orders = []; alpaca = {};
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
            getAccountInfo: jest.fn(async () => account), getPositions: jest.fn(async () => positions),
            buyMarket: jest.fn(), sellMarket: jest.fn(),
        }));
        jest.doMock('../src/services/coreAddonsService', () => ({ getAddonSettings: jest.fn().mockResolvedValue({ sweepQty: 0 }), SWEEP_SYMBOL: 'SGOV' }));
        jest.doMock('../src/services/dataProvider', () => ({ getQuote: jest.fn(async () => ({ price: 150 })) }));
        jest.doMock('../src/services/userDatabaseService', () => ({ getUserAlpacaCredentials: jest.fn().mockResolvedValue({ keyId: 'k', secretKey: 's', isPaper: false, source: 'user' }) }));
        jest.doMock('../src/services/telegramAlertService', () => ({ sendMessage: jest.fn().mockResolvedValue() }));
        jest.doMock('../src/services/tradingControlService', () => ({
            getGlobalTradingControl: jest.fn().mockResolvedValue({ globalTradingEnabled: true }),
            getUserTradingControls: jest.fn().mockResolvedValue({ emergencyStopEnabled: false }),
        }));
        // A tiny Alpaca: orders by id, by client_order_id, open list, place, cancel.
        jest.doMock('axios', () => ({
            get: jest.fn(async (url, cfg = {}) => {
                if (url.endsWith('/v2/orders:by_client_order_id')) {
                    const o = Object.values(alpaca).find(x => x.client_order_id === cfg.params.client_order_id);
                    if (!o) throw notFound();
                    return { data: { ...o } };
                }
                if (url.endsWith('/v2/orders')) return { data: Object.values(alpaca).filter(o => !['filled', 'canceled', 'expired', 'rejected'].includes(o.status)).map(o => ({ ...o })) };
                const id = url.split('/v2/orders/')[1];
                if (alpaca[id]) return { data: { ...alpaca[id] } };
                throw notFound();
            }),
            post: jest.fn(async (url, body) => {
                if (postFail) { const e = new Error('403'); e.response = { status: 403, data: { message: postFail } }; throw e; }
                const o = { id: `alp-${nextAlp++}`, status: 'new', filled_qty: '0', filled_avg_price: null, ...body };
                alpaca[o.id] = o; return { data: { ...o } };
            }),
            delete: jest.fn(async (url) => {
                const o = alpaca[url.split('/v2/orders/')[1]];
                if (!o) throw notFound();
                if (cancelBlocked) return {};
                if (o.status === 'filled') { const e = new Error('422'); e.response = { status: 422 }; throw e; }
                o.status = 'canceled'; return {};
            }),
        }));
        m = require('../src/services/coreManualOrderService');
        m._cancelAndConfirm.waitMs = 1;
        query = require('../src/config/database').query;
        tg = require('../src/services/telegramAlertService');
        ctl = require('../src/services/tradingControlService');
        ax = require('axios');
        query.mockImplementation(async (sql, p = []) => {
            // ── core_standing_orders
            if (/SELECT id, user_id FROM core_standing_orders WHERE status = 'active'\s+AND \(end_day/.test(sql))
                return { rows: standing.filter(s => s.status === 'active' && (s.end_day < p[0] || (s.end_day === p[0] && p[1]))) };
            if (/SELECT id FROM core_standing_orders WHERE status = 'ending'/.test(sql)) return { rows: standing.filter(s => s.status === 'ending') };
            if (/WHERE status = 'active' AND mode IN \('pending','gtc'\)/.test(sql))
                return { rows: standing.filter(s => s.status === 'active' && ['pending', 'gtc'].includes(s.mode) && s.start_day <= p[0] && s.end_day >= p[0])
                    .map(s => ({ ...s, startDay: s.start_day, endDay: s.end_day })) };
            if (/WHERE status = 'active' AND mode = 'daily' AND start_day/.test(sql))
                return { rows: standing.filter(s => s.status === 'active' && s.mode === 'daily' && s.start_day <= p[0] && s.end_day >= p[0]) };
            if (/UPDATE core_standing_orders SET status = CASE WHEN mode = 'gtc' THEN 'ending' ELSE \$2 END/.test(sql)) {
                const s = S(p[0]); if (!s || s.status !== 'active') return { rows: [] };
                Object.assign(s, { status: s.mode === 'gtc' ? 'ending' : p[1], pending_status: p[1], end_reason: p[2] }); return { rows: [{ ...s }] };
            }
            if (/SELECT id, user_id, symbol, side, pending_status, cancel_fails FROM core_standing_orders WHERE id = \$1 AND status = 'ending'/.test(sql))
                return { rows: S(p[0]) && S(p[0]).status === 'ending' ? [S(p[0])] : [] };
            if (/SET cancel_fails = cancel_fails \+ 1/.test(sql)) { const s = S(p[0]); s.cancel_fails++; return { rows: [{ cancel_fails: s.cancel_fails }] }; }
            if (/SET status = COALESCE\(pending_status, 'canceled'\), ended_at = NOW\(\) WHERE id = \$1 AND status = 'ending'/.test(sql)) {
                const s = S(p[0]); if (s.status === 'ending') s.status = s.pending_status || 'canceled'; return { rows: [] };
            }
            if (/UPDATE core_standing_orders SET mode = 'daily' WHERE id = \$1 AND status = 'active'/.test(sql)) { const s = S(p[0]); if (s.status === 'active') s.mode = 'daily'; return { rows: [] }; }
            if (/SET gtc_seq = gtc_seq \+ 1, mode = 'gtc' WHERE id = \$1 AND status = 'active' RETURNING gtc_seq/.test(sql)) {
                const s = S(p[0]); if (s.status !== 'active') return { rows: [] };
                s.gtc_seq++; s.mode = 'gtc'; return { rows: [{ gtc_seq: s.gtc_seq }] };
            }
            if (/SET skip_streak = skip_streak \+ 1/.test(sql)) { const s = S(p[0]); s.skip_streak++; return { rows: [{ skip_streak: s.skip_streak }] }; }
            if (/SET skip_streak = 0, sent_days = sent_days \+ 1 WHERE id = \$1/.test(sql)) { const s = S(p[0]); s.skip_streak = 0; s.sent_days++; return { rows: [] }; }
            if (/SELECT status FROM core_standing_orders WHERE id = \$1/.test(sql)) return { rows: S(p[0]) ? [{ status: S(p[0]).status }] : [] };
            if (/SELECT id FROM core_standing_orders WHERE id = \$1 AND user_id = \$2/.test(sql)) return { rows: standing.filter(s => s.id === Number(p[0]) && s.user_id === p[1]) };
            if (/SELECT id, side, status, end_day::text AS "endDay" FROM core_standing_orders WHERE user_id = \$1 AND symbol = \$2/.test(sql))
                return { rows: standing.filter(s => s.user_id === p[0] && s.symbol === p[1] && ['active', 'ending'].includes(s.status)).map(s => ({ ...s, endDay: s.end_day })) };
            if (/SELECT symbol FROM core_standing_orders WHERE user_id = \$1 AND status IN \('active','ending'\)/.test(sql))
                return { rows: standing.filter(s => s.user_id === p[0] && ['active', 'ending'].includes(s.status)).map(s => ({ symbol: s.symbol })) };
            if (/SELECT 1 FROM core_standing_orders WHERE user_id = \$1 AND \(status = 'ending' OR \(status = 'active' AND mode = 'gtc'\)\)/.test(sql))
                return { rows: standing.filter(s => s.user_id === p[0] && (s.status === 'ending' || (s.status === 'active' && s.mode === 'gtc'))) };
            if (/COALESCE\(SUM\(filled_qty\), 0\)::float AS qty/.test(sql)) {
                const k = orders.filter(o => o.parent_id === p[0]); const q = k.reduce((a, o) => a + (o.fq || 0), 0);
                return { rows: [{ qty: q, avg: q ? k.reduce((a, o) => a + (o.fq || 0) * (o.fp || 0), 0) / q : null }] };
            }
            // ── core_manual_orders (held orders)
            if (/INSERT INTO core_manual_orders \(user_id, symbol, et_date, side, qty, limit_price, keep_cash, status, notified_status, parent_id, tif, client_order_id/.test(sql)) {
                const o = { id: nextId++, user_id: p[0], symbol: p[1], day: p[2], side: p[3], qty: p[4], lim: p[5], status: 'submitting', parent_id: p[7], tif: 'gtc', client_order_id: p[8], detail: JSON.parse(p[9]) };
                orders.push(o); return { rows: [{ id: o.id }] };
            }
            if (/SET status = 'failed', notified_status = 'failed', detail = detail \|\| \$2 WHERE id = \$1/.test(sql)) { const o = orders.find(x => x.id === p[0]); o.status = 'failed'; return { rows: [] }; }
            if (/SET status = \$2, order_id = \$3, filled_qty = \$4, filled_price = \$5, notified_status = \$2 WHERE id = \$1/.test(sql)) {
                const o = orders.find(x => x.id === p[0]); Object.assign(o, { status: p[1], order_id: p[2], fq: p[3], fp: p[4] }); return { rows: [] };
            }
            if (/UPDATE core_manual_orders SET status = \$2, filled_qty = \$3, filled_price = \$4 WHERE id = \$1/.test(sql)) {
                const o = orders.find(x => x.id === p[0]); Object.assign(o, { status: p[1], fq: p[2], fp: p[3] }); return { rows: [] };
            }
            if (/SET detail = COALESCE\(detail, '\{\}'::jsonb\) \|\| \$2 WHERE id = \$1/.test(sql)) { const o = orders.find(x => x.id === p[0]); o.detail = { ...o.detail, ...JSON.parse(p[1]) }; return { rows: [] }; }
            if (/SET detail = COALESCE\(detail, '\{\}'::jsonb\) \|\| '\{"ourCancel": true\}'::jsonb WHERE id = \$1/.test(sql)) { const o = orders.find(x => x.id === p[0]); o.detail = { ...o.detail, ourCancel: true }; return { rows: [] }; }
            if (/FROM core_manual_orders WHERE parent_id = \$1 AND tif = 'gtc' ORDER BY id DESC LIMIT 1/.test(sql)) {
                const k = orders.filter(o => o.parent_id === p[0] && o.tif === 'gtc').sort((a, b) => b.id - a.id)[0];
                return { rows: k ? [{ ...k, fq: k.fq || 0 }] : [] };
            }
            if (/SELECT id, order_id, client_order_id, status FROM core_manual_orders\s+WHERE parent_id = \$1 AND tif = 'gtc' AND status NOT IN/.test(sql))
                return { rows: orders.filter(o => o.parent_id === p[0] && o.tif === 'gtc' && !isFinal(o.status)) };
            if (/SELECT DISTINCT user_id FROM core_manual_orders WHERE tif = 'gtc'/.test(sql)) return { rows: [...new Set(orders.filter(o => o.tif === 'gtc').map(o => o.user_id))].map(u => ({ user_id: u })) };
            if (/SELECT m.id FROM core_manual_orders m JOIN core_standing_orders s ON s.id = m.parent_id/.test(sql)) {
                const o = orders.find(x => x.user_id === p[0] && x.client_order_id === p[1] && !isFinal(x.status) && ['active', 'ending'].includes(S(x.parent_id)?.status));
                return { rows: o ? [{ id: o.id }] : [] };
            }
            if (/SELECT side, status FROM core_manual_orders WHERE user_id = \$1 AND symbol = \$2 AND et_date = \$3/.test(sql))
                return { rows: orders.filter(o => o.user_id === p[0] && o.symbol === p[1] && o.day === p[2] && o.tif !== 'gtc' && !(o.order_id == null && ['canceled', 'skipped', 'expired', 'failed'].includes(o.status))) };
            if (/held_cash_usd::float AS v/.test(sql)) return { rows: [{ v: 0 }] };
            return { rows: [] };
        });
    });

    const msgs = () => tg.sendMessage.mock.calls.map(c => c[1]);
    const held = () => Object.values(alpaca).filter(o => !['filled', 'canceled', 'expired', 'rejected'].includes(o.status));

    test('start day: 3 whole shares go to Alpaca as ONE good-till-canceled limit order; the fraction is dropped', async () => {
        await m.runCoreOrderTicks(at('02:00')); // 'open' → placed at once; Alpaca holds it for the open
        expect(ax.post).toHaveBeenCalledTimes(1);
        expect(ax.post.mock.calls[0][1]).toEqual({ symbol: 'ANT', qty: '3', side: 'buy', type: 'limit', limit_price: '135', time_in_force: 'gtc', client_order_id: 'core-gtc-1-1' });
        expect(standing[0].mode).toBe('gtc');
        expect(orders[0]).toMatchObject({ tif: 'gtc', status: 'new', order_id: 'alp-1' });
        expect(msgs().some(t => /3 ANT shares now held at Alpaca at limit \$135\.00 until 2027-01-25.*fraction \(≈0\.1111 share\)/.test(t))).toBe(true);
        // no daily day order on top of it
        await m.runCoreOrderTicks(at('09:40'));
        expect(ax.post).toHaveBeenCalledTimes(1);
        expect(require('../src/services/brokerService').buyMarket).not.toHaveBeenCalled();
    });

    test('before the start day / before a chosen time: nothing is placed', async () => {
        standing[0].start_day = '2026-12-29';
        await m.runCoreOrderTicks(at('10:00'));
        standing[0].start_day = MON; standing[0].when_mode = '11:00';
        await m.runCoreOrderTicks(at('10:00'));
        expect(ax.post).not.toHaveBeenCalled();
        await m.runCoreOrderTicks(at('11:05'));
        expect(ax.post).toHaveBeenCalledTimes(1);
    });

    test('less than one whole share → daily mode (day order each trading day), nothing held at Alpaca', async () => {
        positions = [{ symbol: 'ANT', qty: '8', marketValue: '1200' }]; // gap 120 → 0.89 share
        await m.runCoreOrderTicks(at('02:00'));
        expect(ax.post).not.toHaveBeenCalled();
        expect(standing[0].mode).toBe('daily');
    });

    test('not enough free cash at the start → daily mode (waits for cash each day)', async () => {
        account = { portfolioValue: 11000, cashBalance: 1330 };
        await m.runCoreOrderTicks(at('02:00'));
        expect(ax.post).not.toHaveBeenCalled();
        expect(standing[0].mode).toBe('daily');
    });

    test('a one-day Core order on the stock that day → the held order waits (never both)', async () => {
        orders.push({ id: 5, user_id: 'u1', symbol: 'ANT', day: MON, side: 'buy', status: 'new', order_id: 'x', tif: 'day' });
        await m.runCoreOrderTicks(at('10:00'));
        expect(ax.post).not.toHaveBeenCalled();
        expect(standing[0].mode).toBe('pending');
    });

    test('target lowered → shrink: cancel, confirm the real fills, place the smaller rest (never grows)', async () => {
        await m.runCoreOrderTicks(at('02:00'));
        // nothing changes → held as is
        await m.runCoreOrderTicks(at('10:00'));
        expect(held()).toHaveLength(1);
        require('../src/services/coreHoldingsService').getCoreRows.mockResolvedValue([{ symbol: 'ANT', targetPct: 10 }]); // gap 200 → 1 share
        await m.runCoreOrderTicks(at('10:05'));
        expect(alpaca['alp-1'].status).toBe('canceled');
        expect(orders[0].detail).toMatchObject({ replaced: true, carryQty: 1 });
        await m.runCoreOrderTicks(at('10:10'));
        expect(ax.post).toHaveBeenCalledTimes(2);
        expect(ax.post.mock.calls[1][1]).toMatchObject({ qty: '1', client_order_id: 'core-gtc-1-2', time_in_force: 'gtc' });
        // target raised again → no growth
        require('../src/services/coreHoldingsService').getCoreRows.mockResolvedValue([{ symbol: 'ANT', targetPct: 14 }]);
        await m.runCoreOrderTicks(at('10:15'));
        expect(ax.post).toHaveBeenCalledTimes(2);
        expect(held()).toHaveLength(1);
    });

    test('all whole shares filled → done, one message', async () => {
        await m.runCoreOrderTicks(at('02:00'));
        Object.assign(alpaca['alp-1'], { status: 'filled', filled_qty: '3', filled_avg_price: '134.9' });
        await m.runCoreOrderTicks(at('10:00')); // live read records the fill
        await m.runCoreOrderTicks(at('10:05'));
        expect(standing[0].status).toBe('done');
        expect(msgs().some(t => /complete: all whole shares filled \(3 filled in total @ avg \$134\.90\)/.test(t))).toBe(true);
    });

    test('Alpaca cancels it on its own (e.g. a split) → stopped with the reason, not re-placed', async () => {
        await m.runCoreOrderTicks(at('02:00'));
        alpaca['alp-1'].status = 'canceled';
        await m.runCoreOrderTicks(at('10:00'));
        await m.runCoreOrderTicks(at('10:05'));
        expect(standing[0].status).toBe('stopped');
        expect(ax.post).toHaveBeenCalledTimes(1);
        expect(msgs().some(t => /stopped: Alpaca canceled the order held there/.test(t))).toBe(true);
    });

    test('Cancel: stays "ending" (Core keeps off the stock) until Alpaca confirms; 404 is never taken as canceled', async () => {
        await m.runCoreOrderTicks(at('02:00'));
        cancelBlocked = true; // Alpaca hasn't confirmed yet
        const r = await m.cancelStanding('u1', 1);
        expect(standing[0].status).toBe('ending');
        expect(r.message).toMatch(/being canceled/);
        expect([...await m.coreSkipSymbols('u1', at('10:00'))]).toEqual(['ANT']);
        expect(await m.hasOpenGtc('u1')).toBe(true);
        expect((await m.preview('u1', { symbol: 'ANT', side: 'buy', limitPrice: 150 }, at('10:00'))).code).toBe('STANDING_ACTIVE');
        cancelBlocked = false;
        await m.runCoreOrderTicks(at('10:05'));
        expect(alpaca['alp-1'].status).toBe('canceled');
        expect(standing[0].status).toBe('canceled');
        expect(await m.hasOpenGtc('u1')).toBe(false);
    });

    test('3 failed cancels → one warning message, keeps trying', async () => {
        await m.runCoreOrderTicks(at('02:00'));
        cancelBlocked = true;
        await m.cancelStanding('u1', 1);
        await m.runCoreOrderTicks(at('10:00'));
        await m.runCoreOrderTicks(at('10:05'));
        expect(standing[0].status).toBe('ending');
        expect(msgs().filter(t => /could not cancel your multi-day buy order for ANT held at Alpaca \(3 tries\)/.test(t))).toHaveLength(1);
    });

    test('emergency stop → the held order is canceled and the multi-day order stops', async () => {
        await m.runCoreOrderTicks(at('02:00'));
        ctl.getUserTradingControls.mockResolvedValue({ emergencyStopEnabled: true });
        await m.runCoreOrderTicks(at('02:05'));
        expect(alpaca['alp-1'].status).toBe('canceled');
        expect(standing[0].status).toBe('stopped');
        expect(msgs().some(t => /emergency stop is on/.test(t))).toBe(true);
    });

    test('emergency stop or kill switch before placing → nothing is placed', async () => {
        ctl.getUserTradingControls.mockResolvedValue({ emergencyStopEnabled: true });
        await m.runCoreOrderTicks(at('02:00'));
        ctl.getUserTradingControls.mockResolvedValue({ emergencyStopEnabled: false });
        ctl.getGlobalTradingControl.mockResolvedValue({ globalTradingEnabled: false });
        await m.runCoreOrderTicks(at('02:05'));
        expect(ax.post).not.toHaveBeenCalled();
        expect(standing[0].status).toBe('active');
    });

    test('Alpaca refuses the order → retried; one message; stopped after 3 refusals', async () => {
        postFail = 'insufficient buying power';
        await m.runCoreOrderTicks(at('02:00'));
        await m.runCoreOrderTicks(at('02:05'));
        await m.runCoreOrderTicks(at('02:10'));
        expect(ax.post).toHaveBeenCalledTimes(3);
        expect(standing[0].status).toBe('stopped');
        expect(msgs().filter(t => /did not take the order/.test(t))).toHaveLength(1);
        expect(msgs().some(t => /refused the order 3 times \(insufficient buying power\)/.test(t))).toBe(true);
    });

    test('the send timed out but the order reached Alpaca → found by its id, recorded, not sent twice', async () => {
        ax.post.mockImplementationOnce(async (url, body) => {
            alpaca['alp-77'] = { id: 'alp-77', status: 'new', filled_qty: '0', ...body };
            const e = new Error('timeout'); throw e;
        });
        await m.runCoreOrderTicks(at('02:00'));
        expect(orders[0]).toMatchObject({ status: 'new', order_id: 'alp-77' });
        await m.runCoreOrderTicks(at('02:05'));
        expect(ax.post).toHaveBeenCalledTimes(1);
    });

    test('leftover core-gtc order at Alpaca with no active multi-day order → canceled', async () => {
        await m.runCoreOrderTicks(at('02:00'));
        standing[0].status = 'canceled'; // e.g. the app crashed between ending and the broker cancel
        await m.runCoreOrderTicks(at('02:05'));
        expect(alpaca['alp-1'].status).toBe('canceled');
        expect(msgs().some(t => /canceled a leftover multi-day order held at Alpaca: buy 3 ANT/.test(t))).toBe(true);
    });
});
