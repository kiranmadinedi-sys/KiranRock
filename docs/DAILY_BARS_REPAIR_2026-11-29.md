# daily_bars repair: plan for owner approval (2026-11-29)

## What is wrong (measured)
1. **Frozen midday closes.** `dataProvider` localProvider cached the bar of a day still in progress. Its insert is `ON CONFLICT DO NOTHING`, so the midday price stayed as that day's "close" forever.
   - 41 of 61 SPY rows from Sep 1 to Nov 27 are wrong. Example: Nov 5 stored 762.51, official 733.00.
   - Across all symbols, 0.1–0.9% of rows per day are wrong.
2. **Duplicate days.** Polygon EOD ingestion (6:30 PM ET, ~600 universe stocks) stamped rows at 4 PM ET (20:00/21:00 UTC). The cache stamped midnight ET. The unique key is (symbol, timestamp), so the EOD "update" inserted a **second row** instead of fixing the first.
   - 43,381 duplicate symbol-days, Jun 16 – Nov 27, across 974 symbols. In 3,929 of them the two copies have different prices.
   - `getBars(symbol, '1d', 60)` returned ~75 bars covering 42 trading days. Every indicator for the scanned universe (SMA, RSI, ROC, ATR, …) counted those days twice.

## Code fixes, already committed (44d7544); load on the next restart
- `utils/marketCalendar.etMidnight`: every daily-bar writer stores one stamp, midnight ET.
- The cache stores a day only after the regular close + 15 min (13:15 on early-close days). This also keeps the 23-hour overnight session, starting Dec 6, out of the cache.
- `getBars` collapses duplicate ET days and keeps the bar with the larger volume (the complete session).
- The EOD run now also corrects every stored row, ETFs included, for today and the previous trading day from Polygon's official grouped bars. It skips ratios outside 0.67–1.5 because those are split/adjustment mismatches.
- 826 tests pass, including 12 new ones in tests/dailyBarsIntegrity.test.js.

## Proposed one-off data repair: `backend/scripts/repairDailyBars.js` (dry run by default)
**Step A** — one row per (symbol, ET day), stamped midnight ET.
- Scope: groups that have more than one row, or any row not stamped at midnight ET. That's 59,278 groups and 102,659 rows; 43,381 rows get removed.
- Rule: keep the values of the largest-volume row (ties → the later stamp, the EOD row). Delete the group and re-insert that one row at midnight ET.
- Runs as one transaction on ONE pinned connection (`transaction()` from config/database). It aborts if the re-inserted count ≠ the group count. After COMMIT it re-checks on a fresh connection that no duplicates or off-midnight stamps remain.

**Step B** — for each trading day since 2024-07-01 (the start of the data, so no adjusted-vs-raw price step appears mid-history), one Polygon grouped call.
- Overwrite rows whose close differs by ≥0.05% from Polygon's official close, ratio 0.67–1.5 only. The dry run counted 9,408 since 2025-01-02. That figure is an upper bound: the dry run runs before Step A, so both copies of a duplicate day are counted.
- Uses the same `correctStoredRows` function the nightly EOD run now uses.

**Safety**
- Every row Step A deletes and every row Step B overwrites is written first to `OneDrive/KiranRock-backups/daily_bars_repair_2026-11-29.json`.
- The full nightly pg_dump (`kiranrock_2026-11-29_weekly.dump`) is the second net.
- Run it while the market is closed (weekend) so no scan reads the table mid-repair.

## Effect on trading (needs owner awareness)
- Live and paper scoring will see correct, single-counted history. Scores and indicators will **change** for many symbols. That's a correction, not a strategy change, but candidate lists may differ from last week.
- Research that read daily_bars (score buckets, rank/family/trailing-stop studies on 11-28/29, weekly score validation) used flawed SPY closes and duplicate days. Re-run it after the repair before relying on any of it.

## Not in scope
- `dailyBarsService.upsertBars` (vwap writer, apparently unused: 0 rows have vwap) and `dataIngestionService.insertHistoricalBars` were not changed.
- Split handling is unchanged.

## Cold-read review (fresh subagent, 2026-11-29)
1. **Fixed.** The transaction used `pool.query`, so BEGIN and COMMIT could land on different connections. It now uses `transaction(client => …)` plus a post-commit verification.
2. **Doc corrected.** The dry-run Step B count is inflated by duplicates.
3. **Fixed.** Raw (Alpaca) vs adjusted (Polygon) prices could leave a step at the `--since` cutoff for 5:4- or 4:3-type splits. Step B now starts at the beginning of the data.
4. **Accepted.** The tie rule for equal volume differs between `_oneRowPerDay` and Step A. It's cosmetic and moot after the repair.

Rollback: the per-row JSON backup is an audit record. A real rollback means restoring `daily_bars` from the pg_dump.

## Order of operations
1. Owner restarts, which loads 44d7544. The running worker still has the old writer, and its Monday 6:30 PM EOD run would create new 4 PM-stamped rows.
2. Run `node scripts/repairDailyBars.js --apply` while the market is closed.
3. Re-run the affected research.
