// 2026-12-25: Core orders are recognized by their client_order_id and left alone by swing / EOD / Blitz code.
const { isCoreOrder, isCoreGtcOrder } = require('../src/utils/coreOrderIds');

test('Core order ids', () => {
    expect(isCoreOrder({ client_order_id: 'core-manual-12' })).toBe(true);
    expect(isCoreOrder({ client_order_id: 'core-gtc-3-1' })).toBe(true);
    expect(isCoreGtcOrder({ client_order_id: 'core-gtc-3-1' })).toBe(true);
    expect(isCoreGtcOrder({ client_order_id: 'core-manual-12' })).toBe(false);
    expect(isCoreOrder({ client_order_id: 'a1b2c3' })).toBe(false);
    expect(isCoreOrder({})).toBe(false);
    expect(isCoreOrder(null)).toBe(false);
});
