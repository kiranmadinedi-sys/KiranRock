// Study (2026-12-27): would a simple "big company in a steady uptrend" rule have picked Core-like winners
// and beaten SPY? Report only. Monthly: signal at month-end close, buy next open, sell next month-end close.
// Universe: the 300 most-traded stocks ($10+, by 60-day average dollar volume — a size proxy).
// Rule: close above a RISING 200-day average, 12-1 month return > 0, 6-month daily volatility below the
// universe median. Portfolios: all that qualify (equal weight) and the 10 strongest by 12-1 return.
// Compared with SPY and with an equal-weight of all 300 (to separate "big stocks" from "the rule").
// Costs 0.15% round trip on names that change. Price history is mostly survivors (flatters results).
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });
const { query } = require('../src/config/database');
const COST = 0.15;

(async () => {
    const rows = (await query(`
      WITH cal AS (SELECT d, row_number() OVER (ORDER BY d) AS i FROM history_bars WHERE symbol = 'SPY'),
      me AS (SELECT i, d FROM (SELECT i, d, lead(d) OVER (ORDER BY d) AS nd FROM cal) x
             WHERE nd IS NULL OR date_trunc('month', nd) <> date_trunc('month', d)),
      me2 AS (SELECT i, d, lead(i) OVER (ORDER BY i) AS ni FROM me),
      b0 AS (SELECT h.symbol, c.i, h.o::float o, h.c::float c, h.v::float v,
                     ln(h.c::float / NULLIF(lag(h.c::float) OVER (PARTITION BY h.symbol ORDER BY c.i), 0)) AS lr
              FROM history_bars h JOIN cal c USING (d) WHERE h.c > 0),
      b AS (SELECT symbol, i, o, c,
                   avg(c * v) OVER w60 AS dv60,
                   avg(c) OVER w200 AS sma200,
                   count(*) OVER w200 AS n200,
                   stddev(lr) OVER w126 AS vol126
            FROM b0
            WINDOW w60 AS (PARTITION BY symbol ORDER BY i ROWS 59 PRECEDING),
                   w200 AS (PARTITION BY symbol ORDER BY i ROWS 199 PRECEDING),
                   w126 AS (PARTITION BY symbol ORDER BY i ROWS 125 PRECEDING)),
      lst AS (SELECT DISTINCT ON (symbol) symbol, i, c FROM b0 ORDER BY symbol, i DESC)
      SELECT m.d::text AS month_end, s.symbol, s.c, s.dv60, s.sma200, s.n200, s.vol126, p20.sma200 AS sma200_prev,
             l21.c AS c21, l252.c AS c252, e.o AS entry_o,
             COALESCE(x.c, CASE WHEN lst.i > m.i AND lst.i < m.ni THEN lst.c END) AS exit_c
      FROM me2 m
      JOIN b s ON s.i = m.i
      JOIN b p20 ON p20.symbol = s.symbol AND p20.i = m.i - 20
      JOIN b0 l21 ON l21.symbol = s.symbol AND l21.i = m.i - 21
      JOIN b0 l252 ON l252.symbol = s.symbol AND l252.i = m.i - 252
      JOIN b0 e ON e.symbol = s.symbol AND e.i = m.i + 1
      LEFT JOIN b0 x ON x.symbol = s.symbol AND x.i = m.ni
      LEFT JOIN lst ON lst.symbol = s.symbol
      WHERE m.ni IS NOT NULL AND s.c >= 10 AND e.o > 0 AND s.symbol <> 'SPY'`)).rows;
    const spy = (await query(`SELECT d::text d, o::float o, c::float c FROM history_bars WHERE symbol='SPY' ORDER BY d`)).rows;
    const spyIdx = new Map(spy.map((r, i) => [r.d, i]));

    const byMonth = new Map();
    for (const r of rows) {
        if (!(r.exit_c > 0) || !(r.c252 > 0)) continue;
        if (!byMonth.has(r.month_end)) byMonth.set(r.month_end, []);
        byMonth.get(r.month_end).push(r);
    }
    const months = [...byMonth.keys()].sort();
    const out = []; let prevAll = new Set(), prevTop = new Set();
    for (let k = 0; k < months.length - 0; k++) {
        const m = months[k];
        const big = byMonth.get(m).sort((a, b) => b.dv60 - a.dv60).slice(0, 300);
        if (big.length < 250) continue;
        const ret = r => Math.max(-90, Math.min(300, (r.exit_c / r.entry_o - 1) * 100));
        const mom = r => r.c21 / r.c252 - 1;
        const vols = big.map(r => r.vol126).filter(v => v != null).sort((a, b) => a - b);
        const medVol = vols[Math.floor(vols.length / 2)];
        const q = big.filter(r => r.n200 >= 200 && r.c > r.sma200 && r.sma200 > r.sma200_prev && mom(r) > 0 && r.vol126 != null && r.vol126 < medVol);
        const top = [...q].sort((a, b) => mom(b) - mom(a)).slice(0, 10);
        const avg = a => a.length ? a.reduce((s, r) => s + ret(r), 0) / a.length : null;
        const turn = (sel, prev) => sel.length ? sel.filter(r => !prev.has(r.symbol)).length / sel.length : 0;
        const allR = avg(q), topR = avg(top);
        const cAll = COST * turn(q, prevAll), cTop = COST * turn(top, prevTop);
        prevAll = new Set(q.map(r => r.symbol)); prevTop = new Set(top.map(r => r.symbol));
        const i = spyIdx.get(m), j = k + 1 < months.length ? spyIdx.get(months[k + 1]) : null;
        if (j == null || allR == null) continue;
        const spyR = (spy[j].c / spy[i + 1].o - 1) * 100;
        out.push({ m, n: q.length, rule: allR - cAll, top10: topR - cTop, big300: avg(big), spy: spyR, picks: top.map(r => r.symbol).join(',') });
    }
    const stat = xs => { const n = xs.length, mu = xs.reduce((a, b) => a + b, 0) / n, sd = Math.sqrt(xs.reduce((a, b) => a + (b - mu) ** 2, 0) / (n - 1)); return { n, meanPp: +mu.toFixed(2), t: +(mu / (sd / Math.sqrt(n))).toFixed(2), winPct: Math.round(100 * xs.filter(x => x > 0).length / n) }; };
    const comp = xs => +((xs.reduce((a, x) => a * (1 + x / 100), 1) - 1) * 100).toFixed(1);
    const byYear = key => Object.fromEntries([...new Set(out.map(r => r.m.slice(0, 4)))].map(y => [y, +(out.filter(r => r.m.startsWith(y)).reduce((s, r) => s + r[key] - r.spy, 0)).toFixed(1)]));
    const rep = {
        months: out.length, from: out[0]?.m, to: out[out.length - 1]?.m, avgQualifying: Math.round(out.reduce((s, r) => s + r.n, 0) / out.length),
        cumulative: { rule: comp(out.map(r => r.rule)), top10: comp(out.map(r => r.top10)), big300: comp(out.map(r => r.big300)), spy: comp(out.map(r => r.spy)) },
        ruleVsSpy: stat(out.map(r => r.rule - r.spy)), ruleVsBig300: stat(out.map(r => r.rule - r.big300)), top10VsSpy: stat(out.map(r => r.top10 - r.spy)),
        ruleByYearVsSpy: byYear('rule'), top10ByYearVsSpy: byYear('top10'),
        worstMonthVsSpy: { rule: +Math.min(...out.map(r => r.rule - r.spy)).toFixed(1), top10: +Math.min(...out.map(r => r.top10 - r.spy)).toFixed(1) },
    };
    console.log(JSON.stringify(rep, null, 1));
    console.log(out.map(r => `${r.m} n${r.n} rule ${r.rule.toFixed(1)} top10 ${r.top10.toFixed(1)} big300 ${r.big300.toFixed(1)} spy ${r.spy.toFixed(1)} | ${r.picks}`).join('\n'));
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
