# Design: "Sell down to target" and "Buy up to target" for Core holdings, with your own limit price

Status: DRAFT, 2026-12-23. Requested by the owner (first asked 2026-12-07; asked again 12-23 to build it now).
Scope: Core page and backend only. Live-affecting: it places SELL orders on live accounts, but only when the
account's own user presses a button and confirms.

## Problem
Core only buys. Lowering a target (for example SPY 30% → 24%) sells nothing, so the user has to log in to
Alpaca to reduce a holding. Removing the stock from the Core list is the wrong tool: it hands the position to
the swing bot, which may put a stop on it or sell all of it.

## What the user gets
For each Core holding whose value is above its target, the Core page shows a **"Sell down to target"** button.
Pressing it opens a confirmation (nothing is sold yet) showing:
- the shares to sell and estimated proceeds; the amount sold = current value − target value, at the current price;
- the estimated realized gain/loss on those shares, oldest shares first (FIFO, Alpaca's default lot method),
  split into short-term and long-term (held > 1 year), with the date the newest sold lot turns long-term;
- a wash-sale warning when any sold lot is at a loss and the same stock was bought in the last 30 days;
- what happens to the cash: **"Keep as cash"** (Core sets the proceeds aside and will not reinvest them) or
  **"Let Core reinvest"** (it buys holdings below target at the next daily Core run, after 10:00 ET on a
  trading day). The confirmation lists which holdings that would be.
Then **Confirm sale**, or Cancel.

## Limit price, buttons and buying (owner added 2026-12-23: "provide the limit order while sell or buy")
- Both dialogs have an editable **limit price**. It is pre-filled with a suggested price:
  - sell: 0.5% below the live quote;
  - buy: 0.5% above.
  The user can change it.
  - Fat-finger guard: the price must be within ±10% of the live quote.
  - A sell limit above the market (or a buy limit below it) may not fill today. The dialog says so.
  - Day order only. Anything unfilled expires at the close.
- The quantity is computed at the user's limit price:
  - sell: excess value ÷ limit;
  - buy: gap ÷ limit, capped so the purchase never exceeds the target or spends below the cash reserve.
- **"Buy up to target"** shows for holdings below target with a gap of at least $50. It is the same purchase
  the daily Core run would make, but run now, at the user's price. The order is checked against the cash
  reserve (and any cash set aside from sales); if there isn't enough free cash, the dialog says how much it can
  buy. It uses the same buy path as the daily run (`brokerService.buyMarket`, executedBy CORE), with the
  user's limit price.
- Implementation: `brokerService` Alpaca `buyMarket` / `sellMarket` accept an optional `meta.limitPrice`. When
  it is given and > 0, it replaces the computed price. Nothing changes for any existing caller.

## Rules (safety)
1. **Manual only.** Core still never sells by itself. A sale happens only on a confirmed request from the
   account's own logged-in user, for their own account (existing `protect` middleware; the user id comes from
   the session, never from the request body).
2. **Never below target.** The server recomputes the quantity from live broker data at confirm time. It never
   trusts a client quantity. If its figure differs from what the user saw by more than 5% (prices moved), it
   returns "prices moved, please review again" and sells nothing.
3. **Only targets above 0%.** 0% means "keep holding, stop buying" (hold-only), not "sell everything". Selling
   all of a holding stays an Alpaca action.
4. **Regular market hours only** (`isMarketOpen`, holidays and early closes included). No extended hours.
5. **Limit order**, same path as every other sale (`brokerService.sellMarket`): limit 0.5% below the live quote,
   day order, duplicate-order guard. Fractional shares are allowed (Core buys fractional).
6. **At most one manual Core order per stock per day** per account (buy or sell): a `core_manual_orders` row
   is unique per (user, symbol, ET date). It also serves as the audit record.
7. **Minimum size $50.** Smaller gaps aren't worth an order (same as Core's minimum buy).
8. If the order doesn't fill right away it rests as a day order. The existing reconciler records the real fill
   later, as it does for every sale. The user is told "submitted, not filled yet". If it is never filled, it
   expires at the close and nothing changes.
9. Telegram confirmation goes to that user only, plus a log line.

## "Keep as cash" mechanics
- New column `core_settings.held_cash_usd` (default 0). `rebalanceCore` adds it to the cash reserve, so Core
  won't spend it.
- On a confirmed "keep as cash" sale, it increases by the estimated proceeds.
- The Core page shows "Cash set aside from Core sales: $X", with a **Release** button that sets it to 0, so
  Core can reinvest it.
- The swing bot is not affected: it can still use free cash under its own limits, as today. The text says so.

## Not changing
- Core buying logic, targets, the cash reserve, the swing bot, stops, and the reconciler.
- No automatic selling of any kind.

## Known limits
- The tax figures are estimates from Alpaca's fill history. The 1099 is final. Transferred-in shares (ACATS)
  may lack a cost basis, and the dialog says "basis unknown" for them.
- A sale realizes today's move on the sold part. On a big down day, that can count toward the swing daily-loss
  limit (which excludes held Core positions, not sold ones). This is small in practice and is stated here.
- The daily Core run happens once a day after 10:00 ET. If you sell after it has run, "let Core reinvest"
  happens on the next trading day.

## Tests
Quantity math (target, minimum, cap at held qty), 0% target refused, market-closed refused, price-moved
refused, one-per-day guard, FIFO gain/loss and short/long split, wash-sale flag, keep-cash adds to the reserve
in `rebalanceCore`, and the release endpoint.

## Rollout
Build → unit tests and full suite → try on paper `user` (owner) → owner approval → restart → live.

## Cold-review fixes (2026-12-23; verdict "sound with fixes"), all applied
1. **Sell sizing.** Size at max(limit, market price per share), not "excess ÷ limit", so a limit below the market can't take
   the holding under target. This corrects the wording above.
2. **Own account only.** A login without its own Alpaca keys falls back to the shared .env keys. Those are allowed only
   for the owner's paper account `user` (CORE_MANUAL_SHARED_PAPER_USER), and only when they are paper keys.
3. **Never "failed" when it isn't.** If the broker call throws, the app asks the broker whether the order exists before
   saying it failed. Bookkeeping after a placed order is logged and never reported as a failed order.
4. **Limit prices** are rounded to valid ticks: cents at $1 and above, 4 decimals below $1.
5. **Keep as cash** uses real fill proceeds (upsert; syncKeepCash tops it up as a resting order fills, including a
   retry after a bookkeeping error). rebalanceCore fails closed: if the set-aside amount can't be read, it buys nothing
   that day.
6. **Weekly swing stats** exclude Core sales (by note, and by broker order id for late fills).
7. **Wording corrections.** Alpaca records executed_by as ALPACA_LIVE/PAPER (the note "Core sell-down …" identifies
   these sales). buyMarket has no idempotency key; the core_manual_orders unique row is the duplicate guard for
   buys. A sale cancels any open order on that symbol first, and the dialog says so.

## Paper test, 2026-12-23 09:52 CT (owner's paper `user`)
- SGOV sell-down, keep as cash: 28.8997 sh @ $100.31 = $2,898.93. Filled; recorded in trades with the Core note and
  the broker order id.
- Found and fixed: a numeric cast in the held-cash upsert.
- Then: sync credited the real proceeds; a second order the same day was refused; Release set held cash to 0.

## Scheduled orders (2026-12-24, owner request)

"Place the order any time; the app sends it in market hours."

- Outside market hours the dialog offers **At the open** (9:35 ET of the next session) or **a chosen ET time**
  (9:30 to 15 minutes before that day's close, early closes included). In market hours: **Now** or **later today**.
- The order is kept in the app (`core_manual_orders.status = 'scheduled'`, `run_at`), not sent to Alpaca early,
  so every check runs on the prices at send time.
- `runScheduledTick` (every 5-min scheduler tick) claims due rows atomically (`scheduled` → `submitting`), re-runs
  the preview (limit within 10% of the live quote, never past target, cash reserve, one order per stock per day)
  and **recomputes the share count**. Not valid any more → `skipped` + Telegram with the reason. Day over unsent
  (app down / holiday) → `expired` + Telegram; never sent on a later day.
- Cancel before sending is app-only (no broker call). An order that never reached the broker (canceled before
  sending, skipped, expired, failed) does not use up the stock's one-order-per-day slot.
- Paper test 2026-12-24 02:38 CT (`user`): schedule 10:30 → listed; duplicate and 14:00 (after the 12:45 early-close
  cut-off) refused; cancel → re-schedule at the open allowed; tick while closed sends nothing. A paper SPY sell
  (≈0.10 sh, limit $730.81) left for 9:35 ET Dec 24 as the end-to-end check.
