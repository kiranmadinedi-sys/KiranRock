/**
 * 2026-12-28: the nightly refresh asks Alpaca for ACTIVE assets only, so a delisted or
 * inactive stock (BEPC) just stopped appearing and kept its old 'active' row. After a
 * full-size answer, rows not refreshed in this run are retired; a short answer retires nothing.
 */
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const { EventEmitter } = require('events');
let assets, calls;

beforeEach(() => {
    jest.resetModules();
    process.env.ALPACA_KEY_ID = 'k';
    process.env.ALPACA_SECRET_KEY = 's';
    calls = [];
    jest.doMock('https', () => ({
        request: (opts, cb) => {
            const res = new EventEmitter();
            const req = new EventEmitter();
            req.setTimeout = () => {};
            req.destroy = () => {};
            req.end = () => { cb(res); res.emit('data', JSON.stringify(assets)); res.emit('end'); };
            return req;
        }
    }));
    jest.doMock('../src/config/database', () => ({
        query: jest.fn(async (sql, params) => {
            calls.push({ sql, params });
            if (/SELECT NOW\(\)/.test(sql)) return { rows: [{ t: 'RUN_START' }] };
            if (/UPDATE asset_universe SET status = 'inactive'/.test(sql)) return { rows: [{ symbol: 'BEPC' }] };
            return { rows: [] };
        })
    }));
});

const mk = (n) => Array.from({ length: n }, (_, i) => ({
    symbol: 'A' + String.fromCharCode(65 + (i % 26)) + String.fromCharCode(65 + Math.floor(i / 26) % 26) + String.fromCharCode(65 + Math.floor(i / 676) % 26),
    exchange: 'NYSE', status: 'active', tradable: true
}));

test('full answer: rows not refreshed this run are retired', async () => {
    assets = mk(9000);
    const out = await require('../src/services/assetUniverseService').refreshMasterAssets();
    const upd = calls.find(c => /SET status = 'inactive'/.test(c.sql));
    expect(upd).toBeDefined();
    expect(upd.params).toEqual(['RUN_START']);
    expect(out.retired).toBe(1);
});

test('short answer: nothing is retired', async () => {
    assets = mk(500);
    const out = await require('../src/services/assetUniverseService').refreshMasterAssets();
    expect(calls.some(c => /SET status = 'inactive'/.test(c.sql))).toBe(false);
    expect(out.retired).toBe(0);
});
