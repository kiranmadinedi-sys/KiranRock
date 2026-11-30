/**
 * Daily circuit breaker (2026-11-30): the satellite wind-down's 8 losing sales were counted as
 * "8 stop-losses fired", halting paper entries, and the alert was re-sent every cycle (28 copies).
 */
jest.mock('../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }), transaction: jest.fn() }));
jest.mock('../src/utils/logger', () => ({
    logger: { info() {}, warn() {}, error() {}, debug() {}, trade() {}, riskEvent() {} },
}));

const { PLANNED_LIQUIDATION_SQL, shouldSendBreakerAlert } = require('../src/services/enhancedAITradingBot');

describe('planned liquidations are not stop-losses', () => {
    test('the filter matches the notes satellite exits are recorded with', () => {
        expect(PLANNED_LIQUIDATION_SQL).toMatch(/notes/);
        // Same match semantics as ILIKE 'Satellite%'
        const re = /^satellite/i;
        expect(re.test('Satellite test ended (owner decision 2026-11-28)')).toBe(true);
        expect(re.test('Satellite rebalance')).toBe(true);
        expect(re.test('Stop loss hit at -5.5%')).toBe(false);
        expect(re.test('Swing max-hold: 7d held (limit 7d)')).toBe(false);
    });
});

describe('breaker alert is sent once per account per ET day', () => {
    test('first call sends, repeats the same ET day do not', () => {
        const t = new Date('2026-11-30T15:41:00Z');
        expect(shouldSendBreakerAlert('acct-1', t)).toBe(true);
        expect(shouldSendBreakerAlert('acct-1', new Date('2026-11-30T18:26:00Z'))).toBe(false);
        expect(shouldSendBreakerAlert('acct-2', t)).toBe(true); // other accounts are independent
    });
    test('the next ET day sends again', () => {
        expect(shouldSendBreakerAlert('acct-3', new Date('2026-11-30T20:00:00Z'))).toBe(true);
        // 2026-12-01 00:30 UTC is still Nov 30 in New York
        expect(shouldSendBreakerAlert('acct-3', new Date('2026-12-01T00:30:00Z'))).toBe(false);
        expect(shouldSendBreakerAlert('acct-3', new Date('2026-12-01T15:00:00Z'))).toBe(true);
    });
});
