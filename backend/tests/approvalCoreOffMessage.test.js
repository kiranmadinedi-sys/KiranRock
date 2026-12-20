// 2026-12-20: approving a Core add/target must not claim "buys start" when the account's Core is off.
jest.mock('../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
const mockCore = {
    getCoreRows: jest.fn(),
    saveConfig: jest.fn(),
    getSettings: jest.fn(),
};
jest.mock('../src/services/coreHoldingsService', () => mockCore);
const { HANDLERS } = require('../src/services/approvalService');

describe('approval messages: Core on/off', () => {
    beforeEach(() => {
        mockCore.getCoreRows.mockResolvedValue([{ symbol: 'AAA', targetPct: 5 }]);
        mockCore.saveConfig.mockResolvedValue(undefined);
    });
    test('core_add says Core is OFF when the switch is off', async () => {
        mockCore.getSettings.mockResolvedValue({ enabled: false, cashReservePct: 25 });
        const msg = await HANDLERS.core_add('u1', { symbol: 'BBB', targetPct: 5 });
        expect(msg).toMatch(/Core is OFF/);
        expect(msg).not.toMatch(/Buys start/);
    });
    test('core_target keeps the normal text when Core is on', async () => {
        mockCore.getSettings.mockResolvedValue({ enabled: true, cashReservePct: 25 });
        const msg = await HANDLERS.core_target('u1', { symbol: 'AAA', targetPct: 3 });
        expect(msg).toMatch(/Buys toward it start after 10:00 AM ET/);
    });
    test('falls back to the normal text if settings cannot be read', async () => {
        mockCore.getSettings.mockRejectedValue(new Error('db down'));
        const msg = await HANDLERS.core_add('u1', { symbol: 'CCC', targetPct: 2 });
        expect(msg).toMatch(/Buys start after 10:00 AM ET/);
    });
});
