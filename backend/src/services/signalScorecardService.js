/**
 * Signal scorecard (2026-12-26) — does each signal layer and each buy gate earn its place?
 *
 * Complements scoreComponentValidationService (which tests the scoring bonuses in scoringLog on
 * ~100 reviewed stocks a day). This covers what that report does not:
 *   1. Layers on the FULL nightly list and on the 80+ pool: Kronos direction, ATLAS mood, setup
 *      family, Weinstein stage, trade profile, sector rotation, Gemini strong-bearish, earnings setup.
 *   2. ORACLE: the local model's and Gemini's verdicts on live candidates (oracle_shadow).
 *   3. Buy gates: stocks each gate blocked (shadow_trades) vs the same night's 80+ pool. A gate whose
 *      blocked stocks beat the pool in both halves is costing money; one whose blocked stocks lag
 *      is protecting.
 *   4. The latest score-component flags, so one report carries the whole keep/drop list.
 *
 * Return used everywhere: buy the next open after the scan date, sell the close 5 trading days
 * later (history_bars), capped at ±30%, minus the average of the comparison group that same date
 * (strips out market-wide moves). Verdicts need |t| ≥ 2 AND the same sign in both halves of the
 * window (one regime can make anything look predictive). Samples overlap, so t is optimistic.
 *
 * REPORT ONLY — never changes scoring, gates or trading. Changes go to the owner for approval.
 */
const { query } = require('../config/database');
const { logger } = require('../utils/logger');

const WEEKS = 8;
const CAP = 30;
const FLAG_T = 2;
const MIN_N = 100;       // smallest group (layer value / verdict / gate) worth judging
const LAYERS = [
    ['visionDirection', 'Kronos direction'],
    ['atlasLabel', 'ATLAS market mood'],
    ['setupFamily', 'Setup family'],
    ['weinSteinStage', 'Weinstein stage'],
    ['tradeProfile', 'Trade profile'],
    ['sectorRotationTag', 'Sector rotation'],
    ['geminiStrongBearish', 'Gemini strong-bearish flag'],
    ['earningsSetup', 'Earnings setup'],
];

let _tableReady = false;
async function ensureTable() {
    if (_tableReady) return;
    await query(`CREATE TABLE IF NOT EXISTS signal_scorecard (
        id SERIAL PRIMARY KEY, run_at TIMESTAMPTZ DEFAULT NOW(),
        window_start DATE, window_end DATE, results JSONB)`);
    _tableReady = true;
}

const mean = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0;

/** Mean difference (a minus b) with a rough Welch t. */
function diffStat(a, b) {
    if (a.length < 2 || b.length < 2) return { diff: 0, t: 0 };
    const ma = mean(a), mb = mean(b);
    const v = (x, m) => x.reduce((s, y) => s + (y - m) ** 2, 0) / (x.length - 1);
    const se = Math.sqrt(v(a, ma) / a.length + v(b, mb) / b.length);
    return { diff: ma - mb, t: se > 0 ? (ma - mb) / se : 0 };
}

/** 'helps' | 'hurts' | 'unclear' from overall t and the two halves. */
function verdictOf(all, older, newer) {
    if (all.t >= FLAG_T && older.diff > 0 && newer.diff > 0) return 'helps';
    if (all.t <= -FLAG_T && older.diff < 0 && newer.diff < 0) return 'hurts';
    return 'unclear';
}

const r2 = v => Math.round(v * 100) / 100;
const r1 = v => Math.round(v * 10) / 10;

/**
 * Pure: rows [{ d, key, ex }] where ex is already excess vs the comparison group. For each key,
 * compare its rows against all other rows (same set), overall and per half.
 */
function groupStats(rows, { minN = MIN_N } = {}) {
    const dates = [...new Set(rows.map(r => r.d))].sort();
    const split = dates[Math.floor(dates.length / 2)];
    const keys = [...new Set(rows.map(r => r.key))];
    const out = [];
    for (const k of keys) {
        const inK = rows.filter(r => r.key === k);
        const outK = rows.filter(r => r.key !== k);
        // Both sides need real samples: 6,000 "false" vs 17 "true" is noise, not a finding.
        if (inK.length < minN || outK.length < minN) continue;
        const st = set => diffStat(set.filter(r => r.key === k).map(r => r.ex), set.filter(r => r.key !== k).map(r => r.ex));
        const all = st(rows), older = st(rows.filter(r => r.d < split)), newer = st(rows.filter(r => r.d >= split));
        out.push({
            value: String(k), n: inK.length, avgEx: r2(mean(inK.map(r => r.ex))),
            diff: r2(all.diff), t: r1(all.t), diffOlder: r2(older.diff), diffNewer: r2(newer.diff),
            verdict: verdictOf(all, older, newer),
        });
    }
    return out.sort((a, b) => b.diff - a.diff);
}

/** Subtract each date's mean (of the rows given) from ret → ex. */
function excessByDate(rows) {
    const by = {};
    for (const r of rows) (by[r.d] ||= []).push(r.ret);
    const m = Object.fromEntries(Object.entries(by).map(([d, a]) => [d, mean(a)]));
    return rows.map(r => ({ ...r, ex: r.ret - m[r.d] }));
}

/**
 * Pure: gate rows [{ d, reason, ret }] vs the 80+ pool mean for that date ({ d: meanRet }).
 * Positive diff = the gate blocked stocks that beat the pool (costing money).
 */
function oneSample(x) {
    if (x.length < 2) return { diff: 0, t: 0 };
    const m = mean(x);
    const sd = Math.sqrt(x.reduce((s, v) => s + (v - m) ** 2, 0) / (x.length - 1));
    return { diff: m, t: sd > 0 ? m / (sd / Math.sqrt(x.length)) : 0 };
}

function gateStats(gateRows, poolMeanByDate) {
    const dates = [...new Set(gateRows.map(r => r.d))].sort();
    const split = dates[Math.floor(dates.length / 2)];
    const reasons = [...new Set(gateRows.map(r => r.reason))];
    const out = [];
    for (const reason of reasons) {
        // Each blocked stock minus its own date's 80+ pool average, so busy gate days don't skew it.
        const g = gateRows.filter(r => r.reason === reason && poolMeanByDate[r.d] != null)
            .map(r => ({ ...r, ex: r.ret - poolMeanByDate[r.d] }));
        if (g.length < 20) continue; // gates are rarer than layers; 20 is the floor
        const st = set => oneSample(set.map(r => r.ex));
        const all = st(g), older = st(g.filter(r => r.d < split)), newer = st(g.filter(r => r.d >= split));
        const v = verdictOf(all, older, newer);
        out.push({
            gate: reason, n: g.length,
            blockedAvg: r2(mean(g.map(r => r.ret))),
            vsPool: r2(all.diff), t: r1(all.t), diffOlder: r2(older.diff), diffNewer: r2(newer.diff),
            verdict: v === 'helps' ? 'costing money' : v === 'hurts' ? 'protecting' : 'unclear',
        });
    }
    return out.sort((a, b) => b.vsPool - a.vsPool);
}

/** Forward returns per (symbol, scan date) for the window: next open → close 5 bars later. */
const FWD_CTE = `
    b AS (SELECT symbol, d, o, c, ROW_NUMBER() OVER (PARTITION BY symbol ORDER BY d) rn
            FROM history_bars WHERE d >= CURRENT_DATE - ($1::int * 7 + 21)),
    f AS (SELECT b0.symbol, b0.d, GREATEST(-${CAP}, LEAST(${CAP}, (b5.c / NULLIF(b1.o, 0) - 1) * 100))::float AS ret
            FROM b b0 JOIN b b1 ON b1.symbol = b0.symbol AND b1.rn = b0.rn + 1
                      JOIN b b5 ON b5.symbol = b0.symbol AND b5.rn = b0.rn + 5
           WHERE b1.o > 0 AND b5.c > 0)`;

async function runScorecard({ weeks = WEEKS } = {}) {
    await ensureTable();
    const t0 = Date.now();

    // 1. Layers on the nightly list
    const lr = await query(`WITH ${FWD_CTE}
        SELECT a.analysis_date::text d, a.symbol, a.ai_score::float score, f.ret,
               ${LAYERS.map(([k]) => `a.metadata->>'${k}' AS "${k}"`).join(', ')}
          FROM daily_universe_analysis a JOIN f ON f.symbol = a.symbol AND f.d = a.analysis_date
         WHERE a.analysis_date >= CURRENT_DATE - ($1::int * 7) AND a.ai_score IS NOT NULL`, [weeks]);
    const all = excessByDate(lr.rows);
    const pool80 = excessByDate(lr.rows.filter(r => r.score >= 80));
    const layers = LAYERS.map(([key, label]) => {
        const pick = set => groupStats(set.filter(r => r[key] != null).map(r => ({ d: r.d, key: r[key], ex: r.ex })));
        return { key, label, all: pick(all), pool80: pick(pool80) };
    });

    // 2. ORACLE verdicts (one row per symbol per day, latest check)
    const orr = await query(`WITH ${FWD_CTE},
        s AS (SELECT DISTINCT ON (symbol, at::date) symbol, at::date AS d, local_verdict lv, gemini_verdict gv
                FROM oracle_shadow WHERE at >= CURRENT_DATE - ($1::int * 7) ORDER BY symbol, at::date, at DESC)
        SELECT s.d::text d, s.lv, s.gv, f.ret FROM s JOIN f ON f.symbol = s.symbol AND f.d = s.d`, [weeks]);
    const oRows = excessByDate(orr.rows);
    const oracle = {
        local: groupStats(oRows.map(r => ({ d: r.d, key: r.lv || 'no answer', ex: r.ex })), { minN: 50 }),
        gemini: groupStats(oRows.map(r => ({ d: r.d, key: r.gv || 'no answer', ex: r.ex })), { minN: 50 }),
        n: oRows.length,
    };

    // 3. Gates vs the 80+ pool from the scan evening before the rejection (same entry open)
    const gr = await query(`WITH ${FWD_CTE},
        g AS (SELECT DISTINCT ON (st.symbol, st.rejection_date, st.rejection_reason) st.symbol, st.rejection_reason reason,
                     (SELECT MAX(a.analysis_date) FROM daily_universe_analysis a
                       WHERE a.analysis_date < st.rejection_date AND a.analysis_date >= st.rejection_date - 7) AS p
                FROM shadow_trades st WHERE st.rejection_date >= CURRENT_DATE - ($1::int * 7))
        SELECT g.p::text d, g.reason, f.ret FROM g JOIN f ON f.symbol = g.symbol AND f.d = g.p WHERE g.p IS NOT NULL`, [weeks]);
    const poolRowsByDate = {};
    for (const r of lr.rows) if (r.score >= 80) (poolRowsByDate[r.d] ||= []).push(r.ret);
    const poolMeanByDate = Object.fromEntries(Object.entries(poolRowsByDate).map(([d, a]) => [d, mean(a)]));
    const gates = gateStats(gr.rows, poolMeanByDate);

    // 4. Latest score-component flags
    const sc = await query(`SELECT window_start::text ws, window_end::text we, results->'disable' dis, results->'reEnable' re
                              FROM score_component_validation ORDER BY id DESC LIMIT 1`).catch(() => ({ rows: [] }));
    const components = sc.rows[0] ? {
        window: `${sc.rows[0].ws} → ${sc.rows[0].we}`,
        hurts: (sc.rows[0].dis || []).map(c => ({ component: c.component, diff: c.diff, t: c.t, diffOlder: c.diffOlder, diffNewer: c.diffNewer })),
        unscoredHelps: (sc.rows[0].re || []).map(c => ({ component: c.component, diff: c.diff, t: c.t, diffOlder: c.diffOlder, diffNewer: c.diffNewer })),
    } : null;

    const dates = [...new Set(lr.rows.map(r => r.d))].sort();
    const result = {
        weeks, nightlyRows: lr.rows.length, pool80Rows: pool80.length, dates: dates.length,
        windowStart: dates[0] || null, windowEnd: dates[dates.length - 1] || null,
        layers, oracle, gates, components, ms: Date.now() - t0,
    };
    await query(`INSERT INTO signal_scorecard (window_start, window_end, results) VALUES ($1, $2, $3)`,
        [result.windowStart, result.windowEnd, JSON.stringify(result)]);
    logger.info('[SignalScorecard] Stored', { rows: result.nightlyRows, gates: gates.length, ms: result.ms });
    return result;
}

/** Plain-language keep/drop list for Telegram + the /reports archive. */
function formatReport(r) {
    const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const pct = v => `${v >= 0 ? '+' : ''}${v}%`;
    const L = [`<b>🧭 Signal scorecard</b> (${r.windowStart} → ${r.windowEnd}; buy next open, sell 5 days later, vs same-day average)`, ''];

    const hurts = [], helps = [];
    for (const l of r.layers) for (const g of l.pool80) {
        const line = `${esc(l.label)} = ${esc(g.value)}: ${pct(g.diff)} (n ${g.n}, t ${g.t}; halves ${g.diffOlder} / ${g.diffNewer})`;
        if (g.verdict === 'hurts') hurts.push(line); else if (g.verdict === 'helps') helps.push(line);
    }
    L.push('<b>Inside the 80+ pool (where the bot buys)</b>');
    L.push(helps.length ? '✅ Picks out better stocks:' : '✅ No layer value reliably picks better stocks.', ...helps.map(s => '  ' + s));
    L.push(hurts.length ? '⚠️ Points to worse stocks:' : '⚠️ No layer value reliably points to worse stocks.', ...hurts.map(s => '  ' + s));
    // A layer with no reliable effect either way is a candidate to stop paying for (time, RAM, API).
    const noEffect = r.layers.filter(l => l.pool80.length > 0 && l.pool80.every(g => g.verdict === 'unclear')).map(l => esc(l.label));
    const tooFew = r.layers.filter(l => l.pool80.length === 0).map(l => esc(l.label));
    if (noEffect.length) L.push(`➖ No reliable effect either way: ${noEffect.join(', ')}`);
    if (tooFew.length) L.push(`… Too few stocks on one side to judge: ${tooFew.join(', ')}`);
    L.push('');

    const ov = (label, arr) => arr.length ? `${label}: ` + arr.map(g => `${esc(g.value)} ${pct(g.diff)} (n ${g.n}, ${g.verdict})`).join('; ') : `${label}: not enough data`;
    L.push(`<b>ORACLE verdicts on live candidates</b> (${r.oracle.n} with a 5-day result)`, ov('Local model', r.oracle.local), ov('Gemini', r.oracle.gemini), '');

    L.push('<b>Buy gates — blocked stocks vs the 80+ pool</b>');
    for (const g of r.gates) L.push(`  ${g.verdict === 'costing money' ? '💸' : g.verdict === 'protecting' ? '🛡️' : '·'} ${esc(g.gate)}: ${pct(g.vsPool)} (n ${g.n}, t ${g.t}; halves ${g.diffOlder} / ${g.diffNewer}) — ${g.verdict}`);
    if (!r.gates.length) L.push('  not enough blocked stocks with a 5-day result yet');
    L.push('');

    if (r.components) {
        L.push(`<b>Score components</b> (weekly validation, ${esc(r.components.window)})`);
        L.push(r.components.hurts.length ? '⚠️ Scored but hurting in both halves: ' + r.components.hurts.map(c => `${esc(c.component)} ${pct(c.diff)}`).join(', ') : '⚠️ No scored component hurting in both halves.');
        L.push(r.components.unscoredHelps.length ? '✅ Switched off but helping in both halves: ' + r.components.unscoredHelps.map(c => `${esc(c.component)} ${pct(c.diff)}`).join(', ') : '✅ No switched-off component earned its way back.');
        L.push('');
    }
    L.push('<i>Report only — nothing changes without your approval. Samples overlap, so treat t as optimistic.</i>');
    return L.join('\n');
}

async function runWeeklyReport() {
    const r = await runScorecard();
    const body = formatReport(r);
    try { await require('./reportArchiveService').save({ kind: 'signal_scorecard', body, format: 'html', adminOnly: true }); }
    catch (err) { logger.warn('[SignalScorecard] archive failed', { error: err.message }); }
    const { sendAdminMessage } = require('./telegramAlertService');
    await sendAdminMessage(body, 'HTML').catch(err => logger.warn('[SignalScorecard] Telegram send failed', { error: err.message }));
    return r;
}

async function latest() {
    await ensureTable();
    const r = await query(`SELECT id, run_at, results FROM signal_scorecard ORDER BY id DESC LIMIT 1`);
    return r.rows[0] || null;
}

module.exports = { runScorecard, runWeeklyReport, latest, formatReport, groupStats, gateStats, excessByDate, verdictOf, diffStat };
