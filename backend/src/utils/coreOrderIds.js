/**
 * Core orders carry a client_order_id that starts with "core-" (core-manual-<row id> for day orders,
 * core-gtc-<standing id>-<seq> for whole-share orders held at Alpaca). Code that cancels or counts open orders
 * for the swing bot, Blitz, the EOD sweep etc. must leave them alone (2026-12-25).
 */
const CORE_PREFIX = 'core-';
const GTC_PREFIX = 'core-gtc-';
const isCoreOrder = (o) => String(o?.client_order_id || o?.clientOrderId || '').startsWith(CORE_PREFIX);
const isCoreGtcOrder = (o) => String(o?.client_order_id || o?.clientOrderId || '').startsWith(GTC_PREFIX);
module.exports = { CORE_PREFIX, GTC_PREFIX, isCoreOrder, isCoreGtcOrder };
