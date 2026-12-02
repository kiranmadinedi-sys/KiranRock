/**
 * Options shadow log (2026-12-01): records puts the income rules would sell, grades them like the bot.
 */
const mockQuery = jest.fn();
jest.mock('../src/config/database', () => ({ query: (...a) => mockQuery(...a) }));
jest.mock('../src/utils/logger', () => ({ logger: { info() {}, warn() {}, error() {}, debug() {} } }));
jest.mock('axios');
jest.mock('../src/services/userDatabaseService', () => ({
    getUserAlpacaCredentials: jest.fn(),
}));

const axios = require('axios');
const uds = require('../src/services/userDatabaseService');
const shadow = require('../src/services/optionsShadowService');
const opt = require('../src/services/optionsIncomeService');

describe('gradePnl', () => {
    test('take profit: premium minus buyback, per contract', () => {
        expect(shadow.gradePnl({ entry: 0.8, exitAsk: 0.39 })).toBe(41);
    });
    test('expired above the strike keeps the whole premium', () => {
        expect(shadow.gradePnl({ entry: 0.8, strike: 57.5, stockAtExpiry: 61 })).toBe(80);
    });
    test('assigned below the strike: premium minus the shortfall', () => {
        expect(shadow.gradePnl({ entry: 0.65, strike: 47.5, stockAtExpiry: 46.2 })).toBe(-65);
    });
    test('no outcome yet', () => {
        expect(shadow.gradePnl({ entry: 1, strike: 50 })).toBeNull();
    });
});

describe('grade()', () => {
    const OLD = process.env.OPTIONS_INCOME_USER_IDS;
    beforeEach(() => {
        process.env.OPTIONS_INCOME_USER_IDS = 'paper-1';
        uds.getUserAlpacaCredentials.mockResolvedValue({ keyId: 'k', secretKey: 's', isPaper: true });
        mockQuery.mockReset();
    });
    afterAll(() => { process.env.OPTIONS_INCOME_USER_IDS = OLD; });

    test('takes profit when the ask is at or below half the mid entry', async () => {
        mockQuery.mockImplementation(async sql => {
            if (/SELECT id, underlying/.test(sql)) return { rows: [
                { id: 1, underlying: 'KO', contract: 'KO261218P00092500', strike: 92.5, expiry: '2026-12-18', mid: 1.24, bid: 1.2 },
                { id: 2, underlying: 'SO', contract: 'SO261218P00090000', strike: 90, expiry: '2026-12-18', mid: 0.8, bid: 0.75 },
            ] };
            return { rows: [], rowCount: 0 };
        });
        axios.get.mockResolvedValue({ data: { snapshots: {
            KO261218P00092500: { latestQuote: { ap: 0.6, bp: 0.58 } },  // 0.60 ≤ 0.62 → take profit
            SO261218P00090000: { latestQuote: { ap: 0.5, bp: 0.45 } },  // 0.50 > 0.40 → keep
        } } });
        await shadow.grade(new Date('2026-12-02T16:00:00Z'));
        const tp = mockQuery.mock.calls.filter(([sql]) => /status = 'take_profit'/.test(sql));
        expect(tp).toHaveLength(1);
        expect(tp[0][1]).toEqual([1, 0.6, 64, 60]);
    });

    test('settles an expired put as assigned when the expiry close is below the strike', async () => {
        mockQuery.mockImplementation(async sql => {
            if (/SELECT id, underlying/.test(sql)) return { rows: [
                { id: 3, underlying: 'TFC', contract: 'TFC261218P00047500', strike: 47.5, expiry: '2026-12-18', mid: 0.65, bid: 0.6 },
            ] };
            if (/FROM daily_bars/.test(sql)) return { rows: [{ c: 46.2 }] };
            return { rows: [], rowCount: 0 };
        });
        axios.get.mockResolvedValue({ data: { snapshots: {} } });
        await shadow.grade(new Date('2026-12-21T16:00:00Z'));
        const settle = mockQuery.mock.calls.find(([sql]) => /SET status = \$2/.test(sql));
        expect(settle[1]).toEqual([3, 'assigned', 46.2, -65, -70]);
    });

    test('refuses a live account', async () => {
        uds.getUserAlpacaCredentials.mockResolvedValue({ keyId: 'k', secretKey: 's', isPaper: false });
        mockQuery.mockResolvedValue({ rows: [] });
        await expect(shadow.grade(new Date('2026-12-02T16:00:00Z'))).rejects.toThrow(/paper keys only/);
    });
});

describe('recordEntries()', () => {
    test('keeps checking past names with no put until the RECORDED cap (not the checked cap) is hit', async () => {
        process.env.OPTIONS_INCOME_USER_IDS = 'paper-1';
        process.env.OPTIONS_SHADOW_MAX_PER_DAY = '2';
        uds.getUserAlpacaCredentials.mockResolvedValue({ keyId: 'k', secretKey: 's', isPaper: true });
        mockQuery.mockReset();
        mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
        const names = Array.from({ length: 10 }, (_, i) => ({ symbol: 'S' + i, price: 50 }));
        jest.spyOn(opt, 'candidateUnderlyings').mockResolvedValue(names);
        // Only S5 and S7 have a put; S9 would be a third.
        jest.spyOn(opt, 'pickPut').mockImplementation(async (_c, sym) => ['S5', 'S7', 'S9'].includes(sym)
            ? { contract: sym + 'P', strike: 45, expiry: '2027-01-15', bid: 0.5, ask: 0.6, mid: 0.55, delta: -0.2, dte: 44 } : null);
        jest.spyOn(opt, 'nextEarnings').mockResolvedValue(null);
        const r = await shadow.recordEntries(new Date('2026-12-02T16:30:00Z'));
        expect(r.recorded).toBe(2);
        expect(opt.pickPut.mock.calls.map(c => c[1])).toEqual(['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7']);
        delete process.env.OPTIONS_SHADOW_MAX_PER_DAY;
        jest.restoreAllMocks();
    });
});
