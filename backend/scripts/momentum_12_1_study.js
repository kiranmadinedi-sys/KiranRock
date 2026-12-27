// Study C (2026-12-27): classic 12-1 momentum, rebalanced monthly. Report only.
// Signal at each month's last trading day close; buy next open; sell at next month's last close.
// Universe: $5+, IEX 20-day dollar volume >= $200k (research lab's floor), bars at t-252 and t-21.
// Compare top 10% / top 50 by 12-1 return vs equal-weight of all eligible stocks, and vs SPY.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });
const { query } = require('../src/config/database');
const COST = 0.15; // % round trip per new name

(async () => {
    const t0 = Date.now();
    const rows = (await query(`
      WITH cal AS (SELECT d, row_number() OVER (ORDER BY d) AS i FROM history_bars WHERE symbol = 'SPY'),
      me AS (SELECT i, d FROM (SELECT i, d, lead(d) OVER (ORDER BY d) AS nd FROM cal) x
             WHERE nd IS NULL OR date_trunc('month', nd) <> date_trunc('month', d)),
      me2 AS (SELECT i, d, lead(i) OVER (ORDER BY i) AS ni FROM me),
      b AS (SELECT h.symbol, c.i, h.o::float o, h.c::float c,
                   avg(h.c::float * h.v::float) OVER (PARTITION BY h.symbol ORDER BY c.i ROWS 19 PRECEDING) dv20
            FROM history_bars h JOIN cal c USING (d)),
      lst AS (SELECT DISTINCT ON (symbol) symbol, i, c FROM b ORDER BY symbol, i DESC)
      SELECT m.d::text AS month_end, s.symbol, s.c AS px, s.dv20, l21.c AS c21, l252.c AS c252,
             e.o AS entry_o,
             COALESCE(x.c, CASE WHEN lst.i > m.i AND lst.i < m.ni THEN lst.c END) AS exit_c
      FROM me2 m
      JOIN b s ON s.i = m.i
      JOIN b l21 ON l21.symbol = s.symbol AND l21.i = m.i - 21
      JOIN b l252 ON l252.symbol = s.symbol AND l252.i = m.i - 252
      JOIN b e ON e.symbol = s.symbol AND e.i = m.i + 1
      LEFT JOIN b x ON x.symbol = s.symbol AND x.i = m.ni
      LEFT JOIN lst ON lst.symbol = s.symbol
      WHERE m.ni IS NOT NULL AND s.c >= 5 AND s.dv20 >= 200000 AND l252.c > 0 AND e.o > 0`)).rows;
    console.log('rows', rows.length, 'secs', Math.round((Date.now() - t0) / 1000));

    const spy = (await query(`
      WITH cal AS (SELECT d, o::float o, c::float c, lead(d) OVER (ORDER BY d) nd FROM history_bars WHERE symbol='SPY')
      SELECT d::text d, o, c, nd FROM cal ORDER BY d`)).rows;
    const spyIdx = new Map(spy.map((r, i) => [r.d, i]));

    const byMonth = new Map();
    for (const r of rows) {
        if (!(r.exit_c > 0)) continue;
        if (!byMonth.has(r.month_end)) byMonth.set(r.month_end, []);
        byMonth.get(r.month_end).push({ sym: r.symbol, mom: r.c21 / r.c252 - 1, ret: Math.max(-90, Math.min(300, (r.exit_c / r.entry_o - 1) * 100)) });
    }
    const months = [...byMonth.keys()].sort();
    const res = [];
    let prevTop10 = new Set(), prevTop50 = new Set();
    for (let k = 0; k < months.length; k++) {
        const m = months[k], list = byMonth.get(m);
        if (list.length < 300) continue;
        list.sort((a, b) => b.mom - a.mom);
        const avg = a => a.reduce((s, x) => s + x.ret, 0) / a.length;
        const top10 = list.slice(0, Math.floor(list.length / 10)), top50 = list.slice(0, 50), bottom10 = list.slice(-Math.floor(list.length / 10));
        const turn = (sel, prev) => sel.filter(x => !prev.has(x.sym)).length / sel.length;
        const c10 = COST * turn(top10, prevTop10), c50 = COST * turn(top50, prevTop50);
        prevTop10 = new Set(top10.map(x => x.sym)); prevTop50 = new Set(top50.map(x => x.sym));
        // SPY same window: next open after month end → next month-end close
        const i = spyIdx.get(m), j = k + 1 < months.length ? spyIdx.get(months[k + 1]) : null;
        const spyRet = (j != null && spy[i + 1]) ? (spy[j].c / spy[i + 1].o - 1) * 100 : null;
        const spyAbove200 = i >= 200 ? spy[i].c > spy.slice(i - 199, i + 1).reduce((s, r) => s + r.c, 0) / 200 : null;
        res.push({ m, n: list.length, ew: avg(list), top10: avg(top10) - c10, top50: avg(top50) - c50, bottom10: avg(bottom10), spy: spyRet, spyAbove200 });
    }
    const stat = (xs) => { const n = xs.length, mu = xs.reduce((a, b) => a + b, 0) / n; const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mu) ** 2, 0) / (n - 1)); return { n, mean: +mu.toFixed(2), t: +(mu / (sd / Math.sqrt(n))).toFixed(2), winPct: Math.round(100 * xs.filter(x => x > 0).length / n) }; };
    const comp = xs => +((xs.reduce((a, x) => a * (1 + x / 100), 1) - 1) * 100).toFixed(1);
    const R = res.filter(r => r.spy != null);
    const report = { months: R.length, from: R[0]?.m, to: R[R.length - 1]?.m, avgStocks: Math.round(R.reduce((s, r) => s + r.n, 0) / R.length) };
    for (const key of ['top10', 'top50']) {
        report[key] = {
            vsEqualWeight: stat(R.map(r => r[key] - r.ew)),
            vsSpy: stat(R.map(r => r[key] - r.spy)),
            cumulative: comp(R.map(r => r[key])),
            byYear: Object.fromEntries([...new Set(R.map(r => r.m.slice(0, 4)))].map(y => [y, +(R.filter(r => r.m.startsWith(y)).reduce((s, r) => s + r[key] - r.spy, 0)).toFixed(1)])),
            whenSpyAbove200: stat(R.filter(r => r.spyAbove200).map(r => r[key] - r.spy)),
            whenSpyBelow200: R.some(r => r.spyAbove200 === false) ? stat(R.filter(r => r.spyAbove200 === false).map(r => r[key] - r.spy)) : null,
            worstMonthVsSpy: +Math.min(...R.map(r => r[key] - r.spy)).toFixed(1),
        };
    }
    report.cumulativeSpy = comp(R.map(r => r.spy));
    report.cumulativeEqualWeight = comp(R.map(r => r.ew));
    report.topMinusBottomDecile = stat(R.map(r => r.top10 - r.bottom10));
    console.log(JSON.stringify(report, null, 1));
    console.log(R.map(r => `${r.m} top10 ${r.top10.toFixed(1)} top50 ${r.top50.toFixed(1)} ew ${r.ew.toFixed(1)} spy ${r.spy.toFixed(1)}`).join('\n'));
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
