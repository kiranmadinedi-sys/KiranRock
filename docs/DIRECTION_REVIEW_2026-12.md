# Direction Review, December 2026

**Question:** does the app add money beyond simply holding SPY, after costs, measured from the broker's own fills?

- **Data as of:** Fri Dec 4, 2026 close.
- **Scope:** read-only analysis. No trading or scoring changes were made.
- **Sources:** Alpaca account activities and fills (the source of truth), `market_review_snapshots`, `portfolio_snapshots` and `core_perf_daily`.
- **Existing services reused:** `brokerScoreboardService`, `depositBenchmarkService`, `coreBenchmarkService`, `scoreComponentValidationService`.
- **Revision 2** fixed points raised by a cold read: reconciliation gaps, the Eastern-time bug, entry-window drift, wording that overstated conclusions, and statistical caveats.
- **Revision 3** (Dec 6) re-runs §2–§3 on the full universe after the snapshot data fix.

---

## 1. Where kmadined's money comes from (live since Jun 5, $11,000 deposited)

| Part | Result |
|---|---|
| Swing, realized (incl. ~$8 of dividends) | −$7 |
| Swing, open | +$2 |
| Core, realized / open | +$20 / −$126 |
| Reg fees + margin interest | −$3 |
| **Account total** | **−$115** (equals broker equity change within $0.01) |
| Same deposits put into SPY, with dividends | −$384 |
| **App vs SPY** | **+$270** |

**Why the app is ahead: mostly cash.** Average cash share by month, from `portfolio_snapshots`:

| Jun | Jul | Aug | Sep | Oct | Nov | Dec |
|---|---|---|---|---|---|---|
| 41% | 82% | 85% | 81% | 75% | 22% | 14% |

- The account was mostly cash while SPY was weak on these deposit dates. Trading contributed about $0.
- **Caveat:** this SPY window happened to be poor. In a rising market the same cash would have cost money. That is a matter of luck, not a lasting edge.

**Core** (Nov 16 onward, 13 trading days): −1.16% vs SPY −1.82%. Too short to mean anything.

**Other live accounts:**
- anilboddu1: +$41 on $1,000 (SPY with the same deposits −$35).
- Parvataneni: −$5 (SPY −$20).

**Main paper** ($100k since Mar 30): **−$7,785** broker equity change. The scoreboard explains it to within $17.

| Strategy | Realized | Open |
|---|---|---|
| Swing | −$2,645 | +$33 |
| Core | −$884 | −$1,631 |
| Satellite | −$1,126 | — |
| Options | −$707 | −$175 |
| Crypto (realized incl. −$394 crypto fees) | −$668 | +$13 |
| Reg fees | −$12 | |

## 2. Where the 80+ group's edge is lost (revision 3, full universe)

> **Data fix, Dec 5:** `market_review_snapshots` used to capture only the first minutes of each night's alphabetical scan. That meant about 400–770 A–C stocks a day until October, and 3–29 a day after the November clock change. 111 scan days were refilled from `daily_universe_analysis` (now 188k rows), and the capture timing is fixed. Revision 2's §2–§3 numbers came from the A–C subset and are replaced here.

**Method:**
- Swing round trips are rebuilt from broker fills.
- Only buys on the first trading day after a scan are counted (ET dates).
- 5-trading-day window.
- **Sign convention:** actual ≈ pick return − entry cost + exit effect.

| Step (avg % per trade) | kmadined (118 of 166 matched) | anilboddu1 (23) |
|---|---|---|
| 80+ group vs SPY, all scan days | −0.17 | −0.17 |
| 80+ group vs SPY, on days we bought | −0.39 | −0.23 |
| Selection: our pick vs the 80+ group | −0.10 (t −0.2) | −0.03 |
| Entry cost: scan close → fill (gap + slippage) | 0.21 (t 1.5) | 0.01 |
| Exit effect: actual vs holding to scan day +5 | +0.52 (t 1.4) | +0.10 |
| Actual per trade, equal-weighted / dollar-weighted | +0.02 / −0.07 | −0.36 / −0.03 |

**Findings:**
- **The bot's picks behave like the 80+ group, and the 80+ group behaves like SPY minus a little.** Selection, sizing and entry each move results by only a few tenths of a point.
- **Exits probably help**, by about half a point, but this isn't proven (t 1.4).
- **The overall result is about zero**, which matches the broker P&L in §1.
- **Main paper can't be broken down this way.** Its median hold is about 2 hours, because it mixes Blitz day trades (paused Nov 29) with swing trades.

**Buy-day timing** (112 scan days, each day counted once):
- How many buys the bot makes has **no** link to the next 5 days' result (correlation −0.01).
- The 80+ group did worst on `BULL_MILD` days: −1.02 vs SPY (t −3.5, 22 labeled days; older scans carry no regime label).
- It also did poorly after a down week for SPY (−0.52, t −1.6), which is when the bot buys the most (4.2 buys a day vs 2.2).
- Both are leads worth testing, not findings.

## 3. Which scoring inputs work (121,913 scanned stocks, Jul 19 – Nov 27, 5-day forward)

- Stocks scoring 80+ beat the day's average stock by +0.71%, but trailed SPY by 0.04% and beat it only 51% of the time. That headline already used the full universe, so it is unchanged.
- **The market flipped halfway through.** In the first half (Jul–Sep), "strong" inputs predicted worse returns. In the second half (Sep–Nov), they predicted better ones:
  - 52wkHigh: −0.45 → +1.02
  - VISION: −0.37 → +0.60
  - LOCAL_BRAIN: +0.24 → −1.11
  - MeanRev: +0.25 → −0.57
- **Same sign in both halves:**
  - positive: CANSLIM_Rev (+0.48 / +0.51);
  - negative: Wyckoff_BRK, SectorRotation, RelStrength20d, DayChange, SAGE.
- **Dropping the four inputs proposed in revision 2** (RelStrength20d, MACD, DayChange, Wyckoff_BRK), tested on the full universe and counting each day once: the 80+ group changes by only +0.04 per 5 days (t 0.5). **That idea is dropped.** Revision 2's apparent +0.21 came from the A–C subset.
- **Caveats:** stock-level t-stats are inflated because same-day stocks move together and 5-day windows overlap. About 20 components were tested. One regime flip in 4 months means any single input's edge is likely to be specific to its regime.

## 4. Enough trades to tell? (per closed trade, 95% range; trades overlap, so the ranges are optimistic)

| Account / strategy | Trades | Average $ | 95% range | t |
|---|---|---|---|---|
| kmadined swing | 177 | −0.08 | −1.50 to +1.34 | −0.11 |
| anilboddu1 swing | 26 | +1.53 | −1.63 to +4.68 | 0.95 |
| Parvataneni swing | 25 | −0.20 | −1.85 to +1.44 | −0.24 |
| paper swing | 457 | −5.79 | −11.70 to +0.12 | −1.92 |
| paper satellite | 31 | −36.32 | −168 to +95 | −0.54 |
| paper options | 27 | −26.20 | −65.5 to +13.1 | −1.31 |
| paper crypto (before crypto fees) | 146 | −1.88 | −5.84 to +2.09 | −0.93 |

- Trades are grouped per symbol per day, and the sums differ slightly from §1, which counts dividends separately.
- No strategy shows a positive edge distinguishable from zero.
- kmadined swing's true average is plausibly anywhere from −$250 to +$240 over 177 trades. "About zero" is the honest summary.

## 5. Running costs vs extra profit

**Monthly costs (owner, Dec 6):** Gemini ~$30, Polygon $29.99, power and other ~$45. **Total ~$105/month, about $1,260/year.** Hardware is not included.

| | Amount |
|---|---|
| Costs since live start (Jun 5 to Dec 4, ~6 months) | ~$630 |
| Live swing result over the same period (broker) | −$15 (±~$250) |
| Live capital the costs are spread over (kmadined + anilboddu1 + Parvataneni) | ~$12,300 |
| **Costs as a share of live capital** | **~10% a year** |

- **To break even on costs alone, the app would need to beat SPY by about 10% a year** on today's live capital. Few professional managers sustain even 2–3%.
- **At a realistic 2% a year above SPY**, about $63,000 of live capital would be needed just to cover $1,260 of costs. Today there is no measured edge at all.
- Core holdings and plain SPY need none of this infrastructure: buying and holding is free at Alpaca.
- **Where the costs go:** Polygon and Gemini serve the scan and the AI agents. The scan's 80+ output is currently equivalent to SPY (§2–§3).

## 6. Reliability

- WiFi drops caused failed scans on Dec 2 and Dec 4. Commit 68f8a2e adds a pause during outages; **Ethernet is the real fix.**
- The nightly scan takes about 14 hours at ~18 s per stock. The data gather slowed from ~0.8 s to 3–4 s; the cause is still open.
- No reliability issue changed the money results above.

## Not covered yet (needed for Dec 19)

- Time-weighted return, max drawdown, beta and average exposure vs SPY per account (Dec 16 report).
- Return as a % of the capital swing actually deploys.
- Live options (kmadined Level 3) status.
- Blitz trades separated out of main paper's swing numbers.

## What this means for Dec 19 and beyond

1. **No strategy has earned more capital.** Live swing stays at its current size or smaller. Core needs a longer window. Paper strategies stay on paper.
2. **The core finding:** the scan's 80+ group is essentially an SPY-like basket. It ranks stocks well against each other (+0.71% vs the average stock) but adds nothing over SPY. The bot adds nothing on top of that, apart from a likely small benefit from exits. Removing individual inputs does not change this (§3).
3. **Options worth considering after Dec 19 (owner decides):**
   - (a) Keep swing at its current small size as a measured experiment. Re-run this review monthly, now that the data is complete.
   - (b) Test regime-based sizing on paper (less buying in `BULL_MILD` and after down weeks), with the success rule fixed in advance: over ≥8 weeks, the paper result beats the unchanged control by ≥0.3% per trade, with day-clustered t ≥ 2.
   - (c) Put more weight on the core/index sleeve, where the comparison with SPY is honest and cheap.
4. **Keep the exit logic.** It is the one part that looks helpful.
5. **Subscription goal:** this requires a broker-verified record that beats SPY after costs over 6–12 months live, plus securities-law advice (investment-adviser registration and marketing rules) before any paying user. Neither exists today.

*Scripts: session scratchpad dir1.js, d2e.js, dir3.js, st.js, cash.js, bf.js. Raw output: dir1.json.*
