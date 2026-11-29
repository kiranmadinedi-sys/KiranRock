/**
 * One-off daily_bars repair (2026-11-29). DRY RUN unless --apply.
 *
 *   node scripts/repairDailyBars.js            # counts only, writes nothing
 *   node scripts/repairDailyBars.js --apply    # backup JSON, then repair
 *
 * Step A — one row per symbol per ET day, stamped midnight ET.
 *   For every (symbol, ET day) that has >1 row or a row not stamped at midnight ET:
 *   keep the values of the row with the largest volume (the complete session; a frozen
 *   midday cache row has a fraction of it; ties → the later stamp, i.e. the EOD row),
 *   delete the group, re-insert that one row at midnight ET. One transaction.
 *
 * Step B — official closes. For each trading day since --since (default 2024-07-01, the start of the data, so no adjusted/raw step appears mid-history), fetch
 *   Polygon's grouped daily bars (one call per day) and overwrite stored rows whose close
 *   differs by >= 0.05% (ratio 0.67–1.5 only; split-sized gaps are left alone). Reuses
 *   eodIngestionService.correctStoredRows, the same code the nightly EOD run now uses.
 *
 * Backup: every row Step A deletes and every row Step B will overwrite is saved first to
 * C:/Users/kiran/OneDrive/KiranRock-backups/daily_bars_repair_2026-11-29.json
 * (the full nightly pg_dump is the second safety net).
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });
const fs = require('fs');
const { query } = require('../src/config/database');

const APPLY = process.argv.includes('--apply');
const SINCE = (process.argv.find(a => a.startsWith('--since=')) || '--since=2024-07-01').split('=')[1];
const BACKUP = 'C:/Users/kiran/OneDrive/KiranRock-backups/daily_bars_repair_2026-11-29.json';
const ET_DAY = `(timestamp AT TIME ZONE 'America/New_York')::date`;
const NOT_MIDNIGHT = `to_char(timestamp AT TIME ZONE 'America/New_York','HH24:MI') <> '00:00'`;

async function selectA() {
    const affected = `SELECT symbol, ${ET_DAY} AS d FROM daily_bars GROUP BY 1, 2
                      HAVING COUNT(*) > 1 OR bool_or(${NOT_MIDNIGHT})`;
    return (await query(`SELECT b.* FROM daily_bars b JOIN (${affected}) a ON a.symbol = b.symbol AND a.d = (b.timestamp AT TIME ZONE 'America/New_York')::date`)).rows;
}

async function stepA() {
    const affected = `SELECT symbol, ${ET_DAY} AS d FROM daily_bars GROUP BY 1, 2
                      HAVING COUNT(*) > 1 OR bool_or(${NOT_MIDNIGHT})`;
    const rows = (await query(
        `SELECT b.* FROM daily_bars b JOIN (${affected}) a ON a.symbol = b.symbol AND a.d = ${ET_DAY.replace('timestamp', 'b.timestamp')}`)).rows;
    const groups = new Set(rows.map(r => `${r.symbol}|${new Date(r.timestamp).toLocaleDateString('en-CA', { timeZone: 'America/New_York' })}`));
    console.log(`[A] groups to normalise: ${groups.size}; rows in them: ${rows.length}; rows removed: ${rows.length - groups.size}`);
    if (!APPLY) return rows;

    // One pinned connection for the whole transaction (cold-read finding 2026-11-29: pool.query
    // could run BEGIN/COMMIT on different connections). transaction() rolls back on any throw.
    const { transaction } = require('../src/config/database');
    const res = await transaction(async client => {
        await client.query(`CREATE TEMP TABLE repair_aff ON COMMIT DROP AS ${affected}`);
        await client.query(`CREATE TEMP TABLE repair_keep ON COMMIT DROP AS
            SELECT DISTINCT ON (b.symbol, a.d) b.symbol, a.d, b.open, b.high, b.low, b.close, b.volume, b.vwap, b.trade_count
              FROM daily_bars b JOIN repair_aff a ON a.symbol = b.symbol AND a.d = ${ET_DAY.replace('timestamp', 'b.timestamp')}
             ORDER BY b.symbol, a.d, b.volume DESC NULLS LAST, b.timestamp DESC`);
        const del = await client.query(`DELETE FROM daily_bars b USING repair_aff a
                                  WHERE a.symbol = b.symbol AND a.d = ${ET_DAY.replace('timestamp', 'b.timestamp')}`);
        const ins = await client.query(`INSERT INTO daily_bars (symbol, timestamp, open, high, low, close, volume, vwap, trade_count)
            SELECT symbol, (d::timestamp AT TIME ZONE 'America/New_York'), open, high, low, close, volume, vwap, trade_count FROM repair_keep`);
        if (ins.rowCount !== groups.size) throw new Error(`insert count ${ins.rowCount} != groups ${groups.size}`);
        return { deleted: del.rowCount, inserted: ins.rowCount };
    });
    console.log(`[A] deleted ${res.deleted}, re-inserted ${res.inserted}`);
    // Verify after COMMIT on a fresh connection: no duplicates, no off-midnight stamps left.
    const left = (await query(`SELECT COUNT(*)::int n FROM (${affected}) x`)).rows[0].n;
    if (left !== 0) throw new Error(`[A] verification failed: ${left} groups still need normalising`);
    console.log('[A] verified: one midnight-ET row per symbol per day');
    return rows;
}

async function stepB(onBackup = () => {}) {
    const eod = require('../src/services/eodIngestionService');
    const days = (await query(`SELECT DISTINCT ${ET_DAY}::text AS d FROM daily_bars WHERE timestamp >= $1 ORDER BY 1`, [SINCE])).rows.map(r => r.d);
    let fixed = 0, checked = 0;
    const before = [];
    for (const d of days) {
        let bars;
        try { bars = await eod.fetchGroupedDailyBars(d); } catch (e) { console.log(`[B] ${d} fetch failed: ${e.message}`); continue; }
        if (!bars.length) continue;
        checked++;
        const official = new Map(bars.map(b => [b.symbol, b.close]));
        const stored = (await query(`SELECT * FROM daily_bars WHERE ${ET_DAY} = $1`, [d])).rows;
        const diff = stored.filter(r => {
            const c = official.get(r.symbol); if (!(c > 0) || !(+r.close > 0)) return false;
            const q = +r.close / c; return Math.abs(q - 1) >= 0.0005 && q > 0.67 && q < 1.5;
        });
        before.push(...diff);
        if (APPLY && diff.length) onBackup(diff);
        if (APPLY && diff.length) fixed += await eod.correctStoredRows(d, bars);
        else fixed += diff.length;
    }
    console.log(`[B] trading days checked: ${checked}; rows ${APPLY ? 'corrected' : 'that would be corrected'}: ${fixed}`);
    return before;
}

(async () => {
    console.log(APPLY ? '*** APPLY MODE ***' : 'DRY RUN — nothing will be written');
    const backup = { createdAt: new Date().toISOString(), stepA_rowsBefore: [], stepB_rowsBefore: [] };
    const save = () => APPLY && fs.writeFileSync(BACKUP, JSON.stringify(backup));

    // Step A: select (backup) first, then normalise inside one transaction.
    if (APPLY) {
        backup.stepA_rowsBefore = await selectA();
        save();
        console.log(`[A] backed up ${backup.stepA_rowsBefore.length} rows -> ${BACKUP}`);
    }
    await stepA();

    // Step B: stepB saves each day's rows to the backup before correcting them.
    backup.stepB_rowsBefore = [];
    await stepB(rows => { backup.stepB_rowsBefore.push(...rows); save(); });
    process.exit(0);
})().catch(err => { console.error('FAILED:', err.message); process.exit(1); });
