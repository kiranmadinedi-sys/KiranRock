/** Scoreboard: one retry per account, Central-time date (2026-12-13). */
jest.mock('../src/config/database', () => ({ query: jest.fn(async () => ({ rows: [] })) }));
jest.mock('../src/services/userDatabaseService', () => ({
    getUserAlpacaCredentials: jest.fn(async () => ({ isPaper: true, keyId: 'k', secretKey: 's' })),
}));
jest.mock('axios', () => ({ get: jest.fn() }));
const axios = require('axios');
const db = require('../src/config/database');
const udb = require('../src/services/userDatabaseService');
const { runWeekly } = require('../src/services/brokerScoreboardService');

let activityCalls;
beforeEach(() => {
    process.env.BROKER_SCOREBOARD_USER_IDS = 'aaaaaaaa-1,bbbbbbbb-2';
    activityCalls = 0;
    db.query.mockImplementation(async () => ({ rows: [] }));   // jest config resets mocks between tests
    udb.getUserAlpacaCredentials.mockImplementation(async () => ({ isPaper: true, keyId: 'k', secretKey: 's' }));
    axios.get.mockReset();
    axios.get.mockImplementation(async url => {
        if (url.includes('/account/activities')) return { data: [] };
        if (url.includes('/positions')) return { data: [] };
        if (url.includes('/portfolio/history')) return { data: { equity: [1000], base_value: 1000 } };
        if (url.includes('/account')) return { data: { equity: '1000', last_equity: '1000' } };
        if (url.includes('/bars')) return { data: { bars: [] } };
        return { data: [] };
    });
});
afterAll(() => { delete process.env.BROKER_SCOREBOARD_USER_IDS; });

test('an account that fails once is retried and makes the report', async () => {
    const real = axios.get.getMockImplementation();
    axios.get.mockImplementation(async (url, cfg) => {
        if (url.includes('/account/activities') && activityCalls++ === 0) throw new Error('timeout of 20000ms exceeded');
        return real(url, cfg);
    });
    const text = await runWeekly({ send: false, retryDelayMs: 0 });
    expect(text).not.toMatch(/could not read the broker/);
});

test('an account that fails twice is reported as unreadable; the others still build', async () => {
    const real = axios.get.getMockImplementation();
    axios.get.mockImplementation(async (url, cfg) => {
        if (url.includes('/account/activities') && activityCalls++ < 2) throw new Error('aborted');
        return real(url, cfg);
    });
    const text = await runWeekly({ send: false, retryDelayMs: 0 });
    expect(text.match(/could not read the broker/g)).toHaveLength(1);
    expect(text).toMatch(/aaaaaaaa.*could not read the broker \(aborted\)/);
});

test('the date is Central time, not UTC (7:18 PM CT on Dec 12 is Dec 13 in UTC)', async () => {
    const text = await runWeekly({ send: false, retryDelayMs: 0, now: new Date('2026-12-13T01:18:00Z') });
    expect(text).toMatch(/fills only, 2026-12-12/);
});
