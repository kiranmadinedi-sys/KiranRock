/** Blitz stale_skip close (2026-11-29): record the broker's real stop fill, not the last quote. */
jest.mock('axios');
jest.mock('../src/services/userDatabaseService', () => ({
    getUserAlpacaCredentials: async () => ({ isPaper: true, keyId: 'k', secretKey: 's' }),
}));
jest.mock('../src/services/brokerService', () => ({ getPosition: async () => null }));
jest.mock('../src/services/intradayDatabaseService', () => ({ getPosition: jest.fn(), closePosition: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info() {}, warn() {}, error() {}, debug() {} } }));

const axios = require('axios');
const intradayDb = require('../src/services/intradayDatabaseService');
const { sellIntraday } = require('../src/services/intradayBrokerService');

beforeEach(() => {
    intradayDb.getPosition.mockImplementation(async () => ({
        symbol: 'SOXS', quantity: '15', average_price: '71.56', current_price: '70.82', opened_at: new Date('2026-11-25T17:11:00Z'),
    }));
    intradayDb.closePosition.mockImplementation(async () => ({}));
});

test('uses the filled sell order price when the broker stop already sold', async () => {
    axios.get.mockImplementation(async () => ({ data: [
        { side: 'buy', filled_qty: '15', filled_avg_price: '71.56' },
        { side: 'sell', filled_qty: '15', filled_avg_price: '70.75' },
    ] }));
    await sellIntraday('u', 'SOXS', { exitReason: 'stop-loss-backstop' });
    expect(intradayDb.closePosition).toHaveBeenCalledWith('u', 'SOXS',
        expect.objectContaining({ exitPrice: 70.75, exitReason: 'stop-loss-backstop_stale_skip' }));
});

test('falls back to the last quote when the order lookup fails', async () => {
    axios.get.mockImplementation(async () => { throw new Error('timeout'); });
    await sellIntraday('u', 'SOXS', { exitReason: 'stop-loss-backstop' });
    expect(intradayDb.closePosition).toHaveBeenCalledWith('u', 'SOXS', expect.objectContaining({ exitPrice: 70.82 }));
});
