/**
 * Cash already promised to resting BUY orders (2026-12-25). Alpaca's `cash` does not drop while a limit buy waits,
 * so anything that sizes buys from `cash` must take these out first — above all a Core whole-share order held at
 * Alpaca for weeks. Buy STOP orders are excluded: they protect short positions (paid from the short's proceeds),
 * they are not entries.
 */
function openBuyNotionalOf(orders) {
    let usd = 0;
    for (const o of orders || []) {
        if (o.side !== 'buy') continue;
        if (['stop', 'stop_limit', 'trailing_stop'].includes(o.type)) continue;
        const filledQty = parseFloat(o.filled_qty) || 0;
        if (o.notional && !o.qty) {
            usd += Math.max(0, parseFloat(o.notional) - filledQty * (parseFloat(o.filled_avg_price) || 0));
            continue;
        }
        const left = Math.max(0, (parseFloat(o.qty) || 0) - filledQty);
        const px = parseFloat(o.limit_price) || parseFloat(o.stop_price) || 0;
        const mult = o.asset_class === 'us_option' ? 100 : 1;
        usd += left * px * mult;
    }
    return +usd.toFixed(2);
}

module.exports = { openBuyNotionalOf };
