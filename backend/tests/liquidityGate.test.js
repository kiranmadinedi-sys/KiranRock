jest.mock('../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn() } }));

const { query } = require('../src/config/database');
const { logger } = require('../src/utils/logger');
const gate = require('../src/utils/liquidityGate');

const rows = (dvs) => ({ rows: dvs.map(dv => ({ dv })) });

beforeEach(() => { query.mockReset(); logger.info.mockClear(); gate._cache.clear(); });

describe('evaluate', () => {
    test('median at or above $1M passes', () => {
        expect(gate.evaluate(Array(20).fill(1_000_000)).ok).toBe(true);
    });
    test('MDEV-like ~$30k/day fails', () => {
        const r = gate.evaluate(Array(20).fill(30_000));
        expect(r.ok).toBe(false);
        expect(r.reason).toBe('low_dollar_volume');
    });
    test('one huge day does not lift a thin stock (median, not mean)', () => {
        const r = gate.evaluate([50_000_000, ...Array(19).fill(40_000)]);
        expect(r.ok).toBe(false);
    });
    test('fewer than 10 bars fails closed', () => {
        const r = gate.evaluate(Array(9).fill(5e9));
        expect(r.ok).toBe(false);
        expect(r.reason).toBe('not_enough_history');
    });
    test('numeric strings from pg are accepted', () => {
        expect(gate.evaluate(Array(12).fill('2500000.5')).ok).toBe(true);
    });
});

describe('checkBuy', () => {
    test('paper account: thin stock is blocked', async () => {
        query.mockResolvedValue(rows(Array(20).fill(30_000)));
        const r = await gate.checkBuy({ userId: 'u', symbol: 'MDEV', isLive: false });
        expect(r.allow).toBe(false);
        expect(r.enforced).toBe(true);
    });
    test('live account: shadow only — buy allowed, "would skip" logged', async () => {
        query.mockResolvedValue(rows(Array(20).fill(30_000)));
        const r = await gate.checkBuy({ userId: 'u', symbol: 'MDEV', isLive: true });
        expect(r.allow).toBe(true);
        expect(r.enforced).toBe(false);
        expect(logger.info.mock.calls[0][0]).toMatch(/SHADOW/);
    });
    test('liquid stock allowed on both', async () => {
        query.mockResolvedValue(rows(Array(20).fill(5e8)));
        expect((await gate.checkBuy({ userId: 'u', symbol: 'AAPL', isLive: false })).allow).toBe(true);
        expect((await gate.checkBuy({ userId: 'u', symbol: 'AAPL', isLive: true })).allow).toBe(true);
        expect(query).toHaveBeenCalledTimes(1); // cached
    });
    test('DB error fails closed on paper and is not cached', async () => {
        query.mockRejectedValueOnce(new Error('timeout'));
        const r = await gate.checkBuy({ userId: 'u', symbol: 'XYZ', isLive: false });
        expect(r.allow).toBe(false);
        expect(r.reason).toBe('data_unavailable');
        query.mockResolvedValueOnce(rows(Array(20).fill(5e8)));
        expect((await gate.checkBuy({ userId: 'u', symbol: 'XYZ', isLive: false })).allow).toBe(true);
    });
});
