# Multi-day Core orders ("good for 1 week / 1 month / until a date") — design

Owner request, 2026-12-24: "like standard broker sites, schedule for one day or one week or next one month, for
both buy and sell." Owner approved building it with the recommendation below (Core's automatic daily buy skips a
stock while the owner has an active limit buy on it).

Builds on: Core manual orders (9297f05, b77fbf7), scheduled orders (82cdf38), EOD sweep keeps Core orders (03eeb03).
Design of those: `DESIGN_CORE_SELL_DOWN_2026-12.md`.

## Constraint that shapes it

Core trades fractional shares. Alpaca accepts fractional orders with `time_in_force = day` only, so a broker-side
GTC order is not possible for e.g. 3.0129 ANT. The app keeps a **standing order** and sends a fresh **day order**
each trading day until it is done, canceled, or its end date passes.

## What the owner sees

- Order dialog: **Keep trying for**: Today only (default) · 1 week · 1 month · Until a date (max 90 days).
  Plus the existing "When": Now / later today (market open) or At the open / at a time (market closed).
- Core orders panel: standing orders on top — "Buy ANT ≤ $146 · until Jan 22 · day 3 · 1.2 filled so far · Cancel".
  Each day's actual broker order still appears in the history below, tagged with its standing order.
- Telegram: when it starts, on every fill / partial fill, when it ends (target reached, end date, canceled, or
  stopped because the stock left Core / target set to 0%). No message for a quiet day (unfilled day order
  expiring, or a day skipped because the price is far from the limit).

## Rules

1. **Limit fixed** for the whole period; side fixed. Share count recomputed every day from live data (same
   `planBuy`/`planSell` as today): never sell below target, never buy past target, keep the cash reserve, per-order cap.
2. **Each trading day in [start, end]** at the chosen time ('open' = 9:35 ET, or HH:MM ET clamped to 20 minutes
   before that day's close, e.g. early close), a child row is created in `core_manual_orders` (status
   `scheduled`, `parent_id`) and sent by the existing `runScheduledTick` path (claim → preview → `_place`).
3. **Outcome of a day's check**:
   - Target reached (gap/excess below the $50 minimum) → standing order **done** (Telegram).
   - Target 0% / stock no longer in Core / own-keys check fails → standing order **stopped** (Telegram with reason).
   - Not enough free cash, market data missing → **skip that day only**, try next day. There is **no daily
     price-distance check** on a child: a resting limit can only fill at the limit or better, so a far price just
     means no fill that day (cold review). The distance check applies once, when the order is created (rule 11).
     A skip is logged on the child row; Telegram only on the first skip in a row (not every day).
4. **End date**: after the end date's session, the standing order is **expired** (Telegram with total filled).
5. **One active standing order per stock** (either side). While it is active, no other manual Core order can be
   placed for that stock (preview says "cancel the multi-day order first").
6. **Cancel** the standing order: status canceled; today's child canceled too (app-only if not sent; broker cancel
   if resting). Nothing more is sent.
7. **Core's automatic daily buy skips** a stock while the user has an active multi-day order on it (**buy or sell**:
   Core would otherwise buy back what the user is selling down), or a one-day manual buy that is scheduled / resting
   today. Core also subtracts the cash promised to open limit buys at the broker (Alpaca does not reduce `cash` for
   them). If that lookup fails, Core's run stops for the day (fail closed — cold review: failing open could spend
   the same cash twice).
8. **Keep cash** (sell side) applies to every day's fills, as today.
9. The EOD sweep already preserves any order id in `core_manual_orders` (children included).
10. Live accounts: only the account's own keys (existing `_ownBroker` rule). Paper `user` may use the shared keys.
11. **Limit check at creation is one-sided**: the patient side (buy below / sell above the live price) may be up to
    50% away; the paying-up side stays at 10%.
12. **Free cash for buys** = cash − reserve − open limit buys at the broker (all buys, one-day and multi-day).
13. **Duplicate-send safety**: every order carries `client_order_id = core-manual-<row id>`. A row stuck in
    `submitting` for over 3 minutes is checked at Alpaca by that id and resolved (sent → record it; not there →
    failed). The claim only succeeds while the parent is still active; if the parent ended between claim and send,
    the just-sent order is canceled at the broker.
14. **Cancelling only today's part** (Cancel on a child row, shown as "Skip today") skips that day; the standing
    order continues from the next trading day. "Cancel" on the multi-day row stops it entirely.
15. Changing Core targets (stock removed or set to 0%) stops its standing order and cancels today's part.
16. Cold-review result (fresh subagent, 2026-12-24): "works with fixes", 15 issues, 3 high — all addressed above
    (rules 3, 7, 11–15) and in tests/coreMultiDayOrder.test.js.

## Data

`core_standing_orders`: id, user_id, symbol, side, limit_price, keep_cash, when_mode ('open' | 'HH:MM'),
start_day, end_day, status ('active' | 'done' | 'stopped' | 'canceled' | 'expired'), end_reason, skip_streak,
created_at, ended_at. Partial unique index: one `active` row per (user_id, symbol).
`core_manual_orders.parent_id` (nullable) links each day's child.

## Ticks (existing 5-minute scheduler tick, 24/7)

`runStandingTick(now)` before `runScheduledTick(now)`:
- end standing orders whose end_day < today's ET date (or = today and today's session is over): expired.
- on a trading day within [start, end], before today's close, if no child row exists for (user, symbol, today):
  insert a `scheduled` child with today's run_at. The child is then sent by `runScheduledTick`.
- after a child is skipped/sent, `runScheduledTick` reports the outcome to the parent (rule 3).

## Not in scope

Whole-share broker GTC; stop / trailing orders for Core; changing the limit of an active standing order (cancel and
place again).

## Test plan

Unit: duration → end day (week, month, date cap 90, holiday/weekend handling); child creation once per day; outcome
mapping (target reached → done; price far → skip, parent stays active; hold-only → stopped); end-date expiry;
cancel with a scheduled child and with a resting child; rebalance skips a symbol with an active limit buy and
fails open. Paper: create a 1-week standing order on `user`, watch the child get created and sent at the open.
