# Multi-day Core orders: whole shares held at Alpaca (GTC) — design v2

Status: v2 after cold review, 2026-12-25 — APPROVED by the owner and BUILT the same day (paper test on `user` running: 5 META GTC, 2026-12-28 → 2027-01-04). Emergency stop is checked on the 5-minute tick (cancels within 5 min), not in the e-stop setter. Corporate-action pre-check (R10) is NOT built yet: a broker-side cancel is reported and the order stops. v1 (GTC + daily fraction) was reviewed by a fresh
subagent: "build with fixes", 5 high. The owner then chose **whole shares only** (2026-12-25), which removes the
GTC/daily-child interplay (review #2, most of #8). Remaining review items are folded in below and marked (R#).

## Rule

A multi-day order (1 week / 1 month / until a date, ≤ 90 days) is sized once, on its start day:
Q = today's `planBuy` / `planSell` share count, **W = floor(Q)**.

- **W ≥ 1 → GTC mode.** One Alpaca limit order, `time_in_force: gtc`, qty W, the fixed limit, regular hours only.
  It rests at Alpaca (the open, all day, app/PC down) until filled, canceled by the app, or Alpaca's 90-day expiry.
  The fraction (Q − W) is dropped. If what's left is ≥ $50 after the order ends, Core's normal daily run tops it up.
- **W = 0 → daily mode** (today's behavior, 5c361a1): the app sends a fractional day order each trading day.
- The mode is fixed at the start. A daily-mode order does not switch to GTC later (R13).
- The share count is not recalculated each day, except **downwards** by the safety check below.

## Placing (R3)

- On the **start day's first tick** (≥ 9:00 AM ET on a trading day, or at creation if the start day is today and it is
  already ≥ 9:00 AM ET). Never before the start day.
- Only if no one-day Core order on that stock is still scheduled/open (otherwise the standing order waits a tick).
- The DB row is written first (`gtc_state = 'placing'`, `client_order_id = core-gtc-<standingId>-<seq>`), then the
  order is sent; a crash in between is resolved by looking the id up at Alpaca (`orders:by_client_order_id`).

## Daily safety check (5-minute tick; always reads the GTC live from Alpaca first — R8)

- New fills → record (sum fills across every order id in the chain — R7), Telegram once per fill change, keep-cash
  bookkeeping on sells, then the done check.
- **Shrink, never grow:** need = today's gap in shares **ignoring the cash cap** (cash was committed at placement —
  R2). If `remaining > floor(need)` (target lowered, equity fell, stock bought elsewhere): **cancel → wait for a final
  state with the real `filled_qty` → place a new GTC for `floor(need) − 0`** (or none if 0). No PATCH (R7).
- Broker-side end (canceled e.g. corporate action, expired, rejected) → Telegram once, standing order ends
  (`stopped`, reason). No automatic re-placement.
- Corporate actions (R10): once a day (after the close), check Alpaca's corporate-action announcements for each
  active GTC symbol; on a split/reverse split with an ex-date before the next session → cancel the GTC and Telegram.

## Ending (R4)

New status **`ending`**: counts as active in `coreSkipSymbols` and in the one-active-per-stock index. All five end
paths (end date, target reached, owner Cancel, Core target removed / 0%, broker-side end) go through ONE function:
set `ending` → cancel the GTC → mark ended only when Alpaca confirms `canceled`/`filled`/`expired` via
`orders:by_client_order_id` (**404 is never taken as "canceled"** — R5). Retry each tick; Telegram after 3 failed
cancels. Every tick also cancels any open `core-gtc-` order at Alpaca whose standing row is not active/ending.

## Accounts, keys, e-stop (R5)

- Saving/deleting/switching Alpaca keys (paper↔live) while a GTC is open → refused with "cancel your multi-day
  orders first" (the old account would be unreachable).
- Emergency stop ON → cancel all open `core-gtc-` orders (and Telegram), standing orders end `stopped`.

## Other code that touches open orders / held shares

| Place | Problem | Change |
|---|---|---|
| brokerService.sellMarket pre-cancel (R1, verified) | any sell on the symbol deletes ALL its open orders — Core one-day sells, satellite, SGOV sweep, bear exits | spare `core-gtc-` orders; for a Core GTC sell, the other sell then fails "insufficient qty" (rare overlap; it already blocks one-day Core orders on that stock) |
| enhancedAITradingBot RegimeShift (R15, verified) | cancels all pending equity buys — **incl. today's Core orders (existing bug)** | skip `client_order_id` starting `core-` |
| brokerService EOD sweep | spares `core-manual-` + table ids | spare all `core-` prefixes (R11: every new order carries an id) |
| intraday / crypto exits, trailingStop orphan cleanup | cancel sells on a symbol | skip `core-` |
| `_place` crash recovery (R9, verified) | picks any recent order on the symbol | look up by `client_order_id` only |
| swing CashGuard (R6) | sizes from `cash`, open buys ignored → could spend the GTC's cash, fill then goes on margin | subtract **all** open buy orders' notional; fail closed (no new swing buys) if unreadable; same in extendedHoursTradingService |
| swing slot guard `_reservePositionSlot` (R6, verified) | counts every open buy as a used slot | skip `core-` orders |
| portfolio Stop Protection card (R12) | would show a Core GTC sell as a "target" | skip `core-` orders |

## UI

- Multi-day row: "3 shares held at Alpaca (GTC)" or "≈0.42 sent daily (less than 1 share)"; filled so far.
- Dialog: shows which mode it will be and "the fraction (≈0.27 ≈ $36) is left for Core's daily top-up".
- Existing ANT order (id 3, daily mode): not converted automatically.

## Tests

W/mode split; placing only on start day and not over an open one-day order; fills summed across chain; shrink via
cancel-then-place; no shrink on cash; ending state blocks Core buys; 404 not canceled; key change refused; e-stop
cancels; pre-cancel / RegimeShift / EOD / slot guard / Stop Protection spare `core-`; crash recovery by id; CashGuard
subtracts open buys and fails closed. Paper end-to-end on `user` (place a GTC far from the price, shrink, cancel).
