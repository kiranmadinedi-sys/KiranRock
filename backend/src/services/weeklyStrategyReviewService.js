/**
 * Weekly strategy review (2026-10-24) — one strategy per Saturday on a fixed rotation, with
 * the numbers needed for its decision pulled into the Saturday market-study report.
 * Report only: any real-money change still goes through approvalService.
 */
const { query } = require('../config/database');

const PAPER = '83f08677-e55a-48d1-bd31-f5b56fa79c23';
const KMADINED = 'ca632c53-8798-46f4-be94-29be0fede7f2';
const ROTATION_START = '2026-10-31'; // Saturday of the first review

const r2 = v => (v == null || !isFinite(v) ? null : Math.round(v * 100) / 100);
const pct = v => (v == null ? 'n/a' : `${v >= 0 ? '+' : ''}${r2(v)}%`);
const usd = v => (v == null ? 'n/a' : `${v < 0 ? '−' : '+'}$${Math.abs(v).toFixed(2)}`);

// history_bars, not daily_bars: daily_bars' newest SPY row can be an intraday price (2026-10-30
// held 760.69 — the real close was ~755.7 after the late selloff). The Saturday market study tops
// history_bars up just before this section is built.
async function _spyPct(fromDate) {
    const r = await query(
        `SELECT (SELECT c FROM history_bars WHERE symbol = 'SPY' AND d >= $1::date ORDER BY d LIMIT 1)::float AS a,
                (SELECT c FROM history_bars WHERE symbol = 'SPY' ORDER BY d DESC LIMIT 1)::float AS b`, [fromDate]);
    const { a, b } = r.rows[0] || {};
    return a && b ? (b / a - 1) * 100 : null;
}

async function _sells(userId, since) {
    // 2026-12-23: manual Core sales (Core page "Sell down to target") are not swing trades — leave them out,
    // including a late fill the reconciler records under another note (matched by broker order id).
    await require('./coreManualOrderService').ensureTables().catch(() => {});
    const r = await query(
        `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE pnl > 0)::int AS wins,
                COALESCE(SUM(pnl), 0)::float AS pnl, AVG(pnl_percent)::float AS avg_pct
         FROM trades t WHERE user_id::text = $1 AND action = 'SELL' AND trade_date >= $2::date
           AND COALESCE(t.notes, '') NOT LIKE 'Core %'
           AND NOT EXISTS (SELECT 1 FROM core_manual_orders c WHERE c.order_id IS NOT NULL AND c.order_id = t.broker_order_id)`, [userId, since]);
    return r.rows[0];
}

/**
 * One closed put for the options review (2026-10-27): exit, sold → bought back, P&L, how far the
 * fill landed past its trigger (an earnings gap shows here), days held and return on collateral
 * per year vs T-bills.
 */
function putLine(t, riskFreePct = 4) {
    const entry = Number(t.entry_premium), close = t.close_premium == null ? null : Number(t.close_premium);
    const reason = t.close_reason || t.status;
    const cfg = require('./optionsIncomeService').CFG;
    // Stops are off for new puts (stopMultiple null since 11-14); older stopped trades carry their multiple in the reason.
    const stopMult = Number(String(reason).match(/(\d+(?:\.\d+)?)×/)?.[1]) || cfg.stopMultiple || 3;
    const trigger = /^stop/.test(reason) ? entry * stopMult :/^take profit/.test(reason) ? entry * cfg.takeProfitFrac : null;
    const days = Math.max(1, Math.round((new Date(t.closed_at) - new Date(t.opened_at)) / 86400000));
    const annPct = t.pnl != null && t.collateral ? t.pnl / t.collateral * 365 / days * 100 : null;
    const parts = [
        `${t.underlying} $${Number(t.strike)}P${t.crossed ? ' (earnings)' : ''}: ${reason.split(' — ')[0]}`,
        `sold $${entry.toFixed(2)} → ${t.status === 'assigned' ? `assigned, stock $${Number(t.assigned_price).toFixed(2)}` : `bought back $${(close ?? 0).toFixed(2)}`}`,
        usd(t.pnl),
        ...(trigger != null && close != null ? [`fill vs trigger $${trigger.toFixed(2)}: ${close - trigger > 0 ? '+' : ''}$${(close - trigger).toFixed(2)}/sh`] : []),
        `${days}d held`,
        `${pct(annPct)}/yr on collateral vs T-bills ${riskFreePct}%`,
    ];
    return parts.join(' · ');
}

const since28 = now => new Date(now.getTime() - 28 * 86400000).toISOString().slice(0, 10);

const REVIEWS = [
    {
        key: 'core', title: 'Core holdings on kmadined',
        question: 'Did paper core track SPY cleanly? → approve a small live core allocation (30–50%).',
        async data() {
            const c = await query(
                `SELECT h.symbol, h.market_value::float AS v, h.gain_loss::float AS pl FROM holdings h
                 JOIN core_holdings c ON c.user_id = h.user_id AND c.symbol = h.symbol
                 WHERE h.user_id = $1 AND c.sleeve = 'core' AND c.active AND h.quantity > 0`, [PAPER]);
            const v = c.rows.reduce((s, x) => s + x.v, 0), pl = c.rows.reduce((s, x) => s + x.pl, 0);
            const first = (await query(`SELECT MIN(created_at)::date::text AS d FROM core_holdings WHERE user_id = $1 AND sleeve = 'core'`, [PAPER])).rows[0]?.d;
            // Watchlist prospective record (2026-10-26): per status, stock vs SPY over the same window.
            const o = await require('./coreWatchlistService').getOutcomes().catch(() => ({}));
            const wl = Object.entries(o).flatMap(([h, rows]) => rows.map(x =>
                `Watchlist ${h} — ${x.status}: ${pct(x.avg_pct)} vs SPY ${pct(x.spy_pct)} (${x.symbols} stocks, beat SPY ${Math.round(x.beat_spy_pct)}%)`));
            // Core guidance scorecard (2026-10-26): decisions and outcomes by rule, all accounts.
            const sc = await require('./coreGuidanceService').getScorecard().catch(() => null);
            if (sc) {
                for (const x of sc.counts) wl.push(`Guidance ${x.rule} — ${x.status}: ${x.n}`);
                for (const [h, rows] of Object.entries(sc.outcomes)) for (const x of rows)
                    wl.push(`Guidance ${h} ${x.rule}/${x.status}: ${pct(x.avg_pct)} vs SPY ${pct(x.spy_pct)} (${x.n})`);
            }
            return [`Paper core: ${c.rows.map(x => x.symbol).join(', ')} · $${Math.round(v).toLocaleString()} · ${usd(pl)} (${pct(v - pl > 0 ? pl / (v - pl) * 100 : null)})`,
                    `SPY since ${first}: ${pct(first ? await _spyPct(first) : null)}`,
                    ...(wl.length ? wl : ['Watchlist record: no signal is a month old yet']) ];
        },
    },
    {
        key: 'selection', title: 'Selection experiment',
        question: 'Does any method beat control by ≥1pp with a win rate not lower? → promote it, or keep control.',
        async data() {
            const rep = await require('./selectionExperimentService').getExperimentReport();
            const t = rep.top40 || {};
            return [`Since ${rep.sinceDate}, ${rep.daysWithReturns} days with 5-day returns`,
                    ...Object.entries(t).filter(([k]) => k !== 'edgePp').map(([k, a]) =>
                        `${k}: ${pct(a.avgReturn5dPct)} avg 5d · win ${a.winRatePct ?? 'n/a'}% · ${a.picks} picks${t.edgePp?.[k] != null ? ` · edge ${t.edgePp[k] >= 0 ? '+' : ''}${t.edgePp[k]}pp` : ''}`)];
        },
    },
    {
        key: 'size', title: 'Swing bot position size (kmadined)',
        question: 'Is idle cash the bottleneck? → propose a larger per-trade size (needs your approval).',
        async data(now) {
            const s = await _sells(KMADINED, since28(now));
            const h = await query(`SELECT COUNT(*)::int AS n, AVG(quantity * average_price)::float AS avg_cost FROM holdings WHERE user_id = $1 AND quantity > 0`, [KMADINED]);
            const sum = await require('./dailyPnlTargetService').buildAccountSummary(KMADINED).catch(() => null);
            return [`Last 4 weeks: ${s.n} exits, ${s.wins} won, ${usd(s.pnl)}`,
                    `Open: ${h.rows[0].n} positions, avg $${Math.round(h.rows[0].avg_cost || 0)} each · idle cash ${sum?.cashPct ?? '?'}%`];
        },
    },
    {
        key: 'options', title: 'Options income (paper puts)',
        question: 'Are closed puts profitable, and did earnings-crossing ones do worse? → keep, change the 3× stop, or stop.',
        async data() {
            const r = await query(
                `SELECT underlying, strike::float, status, pnl::float AS pnl, entry_premium::float, close_premium::float, close_reason, collateral::float,
                        assigned_price::float, opened_at, closed_at, (next_earnings IS NOT NULL AND next_earnings <= expiry) AS crossed
                 FROM options_income_trades WHERE status NOT IN ('not_filled', 'pending_open') ORDER BY closed_at NULLS LAST`);
            const closed = r.rows.filter(x => ['closed', 'expired', 'assigned'].includes(x.status));
            const grp = f => { const g = closed.filter(f); return `${g.length} closed, ${g.filter(x => x.pnl > 0).length} won, ${usd(g.reduce((s, x) => s + (x.pnl || 0), 0))}`; };
            const s = await require('./optionsIncomeService').summary().catch(() => null);
            return [`Open: ${r.rows.length - closed.length} · Closed: ${grp(() => true)}`,
                    `Held through earnings: ${grp(x => x.crossed)} · Earnings-free: ${grp(x => !x.crossed)}`,
                    ...closed.map(x => putLine(x, s?.riskFreePct ?? 4)),
                    ...(s ? [`Same collateral in T-bills (${s.riskFreePct}%/yr): ${usd(s.tbill_benchmark)} — the puts must clearly beat this to be worth the risk${s.assigned ? ` · ${s.assigned} assigned` : ''}`] : [])];
        },
    },
    {
        key: 'satellite', title: 'Momentum satellite (paper)',
        question: 'A month or more vs SPY → continue another month, or drop it.',
        async data() {
            const s = await require('./satelliteService').performance();
            const h = await query(
                `SELECT COALESCE(SUM(h.gain_loss), 0)::float AS pl, COALESCE(SUM(h.market_value), 0)::float AS v FROM holdings h
                 JOIN core_holdings c ON c.user_id = h.user_id AND c.symbol = h.symbol
                 WHERE h.user_id = $1 AND c.sleeve = 'satellite' AND c.active AND h.quantity > 0`, [PAPER]);
            return [`Since ${s?.since}: basket ${pct(s?.basketPct)} vs SPY ${pct(s?.spyPct)}`,
                    `Open P&L ${usd(h.rows[0].pl)} on $${Math.round(h.rows[0].v).toLocaleString()}`];
        },
    },
    {
        key: 'bear', title: 'Bear side (paper: inverse ETFs, shorts, bear put spreads)',
        question: 'Did the bear legs make money (or cut losses) while the regime was BEAR, and did the shorted names actually keep falling? → keep, tune, or drop each leg.',
        async data() {
            const s = await require('./bearSideService').summary();
            const pf = v => (v == null ? 'n/a' : v === Infinity ? '∞' : v.toFixed(2));
            const legLine = l => `${l.leg}: ${l.open} open, ${l.closed} closed, ${l.wins} won, ${usd(l.pnl)}`
                + (l.closed ? ` · avg win ${usd(l.avgWin)} / loss ${usd(l.avgLoss)}, profit factor ${pf(l.profitFactor)}, expectancy ${usd(l.expectancy)}/trade,`
                    + ` return on risk ${pct(l.returnOnRiskPct)}, max drawdown ${usd(-l.maxDrawdown)}, vs same capital in T-bills ${usd(l.vsTbill)}`
                    + (l.avgSlippagePct != null ? `, slippage ${pct(l.avgSlippagePct)}` : '') : '');
            const sh = s.shadow || {};
            const st = s.state?.[0];
            const regime = st ? `Regime now ${st.last_regime}${st.last_bear_at ? `, last BEAR ${String(st.last_bear_at).slice(0, 16)}` : ', never BEAR yet'}${st.recovering ? ' · SPY bouncing (no new entries)' : ''}` : 'Not run yet';
            const g = s.risk?.shortGapStress || [];
            const halted = st?.halted_at ? `🚨 Entries HALTED since ${String(st.halted_at).slice(0, 16)}: ${st.halt_reason}` : null;
            const rk = s.risk ? `Open now: capital ${usd(s.risk.deployedUsd)}, stop-based max loss ${usd(-s.risk.maxLossUsd)} (cap ${s.config.maxRiskPct}%), gap stress ${usd(-s.risk.gapStressUsd)} (defined scenario, not worst case: shorts +30%, market +5%; cap ${s.config.maxGapRiskPct}%), spreads' max defined loss ${usd(-s.risk.maxDefinedLossUsd)}${s.risk.unrealizedUsd != null ? `, broker unrealized P&L ${usd(s.risk.unrealizedUsd)}` : ''}, +${s.risk.stressGapPct}% market gap stress ${usd(-s.risk.stressGapUsd)}`
                + (g.length && g[0].allShortsUsd ? ` · one short gapping ${g.map(x => `+${x.gapPct}% ${usd(-x.largestShortUsd)}`).join(' / ')} (all shorts at once: ${g.map(x => usd(-x.allShortsUsd)).join(' / ')})` : '')
                + (s.risk.dividendLiabilityUsd ? ` · dividends owed on shorts ${usd(-s.risk.dividendLiabilityUsd)}` : '') : null;
            const legExtra = l => (l.closed ? ` · win rate ${pct(l.winRatePct)}, longest time below a previous high ${l.longestUnderwaterDays}d`
                + (l.leg === 'short' ? `, gap-through-stop losses ${usd(-l.gapLossUsd)}, dividends owed (already in P&L) ${usd(-l.dividendsPaidUsd)}` : '')
                + ` · P&L gross ${usd(l.pnlGross)} → adjusted ${usd(l.pnlAdjusted)} (after dividends + slippage ${usd(-l.slippageUsd)})`
                + (l.untrackedCosts ? ` · untracked: ${l.untrackedCosts}` : '')
                + (l.pnlEconomic ? ` → economic ${usd(l.pnlEconomic.borrow0_5pct)} / ${usd(l.pnlEconomic.borrow3pct)} if borrow cost 0.5% / 3% a year; borrow fees ${l.borrowFees}` : '')
                + (l.returnOnCapitalAnnualPct != null ? ` · return on capital ${pct(l.returnOnCapitalAnnualPct)}/yr vs T-bills ${pct(l.tbillAnnualPct)}/yr (same capital, same days)` : '') : '');
            const regimeLines = (s.byRegime || []).map(b => `${b.bucket}: ${b.trades} trades, win ${pct(b.winRatePct)}, ${usd(b.pnl)}, profit factor ${pf(b.profitFactor)}, expectancy ${usd(b.expectancy)}`);
            const rsiLines = (s.shadowByRsi || []).filter(b => b.n5).map(b => `RSI ${b.band}${['<25', '25-30'].includes(b.band) ? ' (rejected, shadow)' : ''}: n=${b.n5}, 5-day ${pct(b.avg_ret5)}, fell ${pct(b.pct_fell5)}, 10-day ${pct(b.avg_ret10)}`);
            return [regime, ...(halted ? [halted] : []), ...(rk ? [rk] : []),
                    ...(s.legs.length ? s.legs.map(l => legLine(l) + legExtra(l)) : ['No bear trades yet (they only open while the regime is BEAR)']),
                    ...regimeLines,
                    sh.logged ? `Short candidates logged: ${sh.logged} over ${sh.days} day(s) · 5-day: n=${sh.n5}, avg stock move ${pct(sh.avg_ret5)} (a short gains when negative), fell ${pct(sh.pct_fell5)} of the time, SPY ${pct(sh.spy_ret5)} · 10-day: n=${sh.n10}, avg ${pct(sh.avg_ret10)}`
                              : 'No short candidates logged yet',
                    ...(rsiLines.length ? ['RSI cut-off shadow test (only RSI ≥ 30 is traded):', ...rsiLines] : [])];
        },
    },
    {
        key: 'reversal_puts', title: 'Mega-cap reversal → puts (SHADOW LOG ONLY — no orders)',
        question: 'When a big stock opens high then reverses on a weak-market day, would buying puts have paid after real bid/ask costs? Judge by DAYS, not signals (one market-wide reversal fires many stocks at once).',
        async data() {
            const s = await require('./reversalPutShadowService').summary();
            if (!s.signals) return ['No signals logged yet (needs a weak-market day with mega-cap reversals)'];
            const lines = [`${s.signals} signals on ${s.days} day(s)`];
            for (const [h, x] of Object.entries(s.byHorizon)) {
                if (!x.graded) continue;
                const puts = Object.entries(x.puts).map(([k, a]) => `${k} n=${a.n} avg ${pct(a.avgAskToBidPct)} (mid ${pct(a.avgMidPct)}), won ${pct(a.wonPct)}`).join(' · ');
                lines.push(`${h}: stock ${pct(x.avgStockMovePct)} · near ATM by day: ${x.nearAtmByDay.days} days, avg ${pct(x.nearAtmByDay.avgAskToBidPct)}, days won ${pct(x.nearAtmByDay.daysWonPct)} (broad-market days: ${x.nearAtmBroadDays.days}, avg ${pct(x.nearAtmBroadDays.avgAskToBidPct)}; isolated: ${x.nearAtmIsolatedDays.days}, avg ${pct(x.nearAtmIsolatedDays.avgAskToBidPct)}) · ${puts}`);
            }
            return lines;
        },
    },
    {
        key: 'exit', title: "Exit profile ('wide' on paper vs standard on live)",
        question: 'Has the wider exit held up on real trades? → propose it for live, or not.',
        async data(now) {
            const p = await _sells(PAPER, since28(now)), k = await _sells(KMADINED, since28(now));
            const line = (n, s) => `${n}: ${s.n} exits, win ${s.n ? Math.round(s.wins / s.n * 100) : 0}%, avg ${pct(s.avg_pct)} per trade, ${usd(s.pnl)}`;
            return [line('Paper (wide)', p), line('kmadined (standard)', k)];
        },
    },
    {
        key: 'crypto', title: 'Crypto (paper)',
        question: 'Is the win rate improving from ~28%? → stop it, or keep it as paper only.',
        async data(now) {
            const r = await query(
                `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE pnl > 0)::int AS wins, COALESCE(SUM(pnl), 0)::float AS pnl,
                        COUNT(*) FILTER (WHERE exit_time >= $1::date)::int AS n4, COALESCE(SUM(pnl) FILTER (WHERE exit_time >= $1::date), 0)::float AS pnl4
                 FROM crypto_trades WHERE exit_time IS NOT NULL`, [since28(now)]);
            const x = r.rows[0];
            return [`All time: ${x.n} trades, win ${x.n ? Math.round(x.wins / x.n * 100) : 0}%, ${usd(x.pnl)} · last 4 weeks: ${x.n4} trades, ${usd(x.pnl4)}`];
        },
    },
    {
        key: 'swing_vs_spy', title: 'Swing bot vs SPY (kmadined)',
        question: 'Did the swing bot beat SPY on the same capital since the 10-24 fixes? → keep live, shrink, or move the money to core.',
        data: () => swingVsSpyLines(),
    },
];

const SWING_TEST_FROM = '2026-10-24';

/**
 * Swing bot vs SPY on the swing bot's OWN money (2026-10-31). Was: realized swing P&L vs SPY on the
 * whole account — but core now holds ~70% of kmadined, so the swing bot trades ~$2.3K of a ~$7.5K
 * account and that comparison could never be fair. Swing money = cash (core's reserve, which is
 * the swing bot's to use) + open swing positions; swing P&L = realized since the start + unrealized
 * on swing positions opened since then. Shown every Saturday until the Dec 19 decision.
 */
async function swingVsSpyLines(userId = KMADINED, since = SWING_TEST_FROM) {
    const core = await require('./coreHoldingsService').getCoreSymbols(userId).catch(() => new Set());
    const s = await _sells(userId, since);
    const h = (await query(
        `SELECT symbol, quantity::float * COALESCE(current_price, average_price)::float AS value,
                COALESCE(gain_loss, 0)::float AS unrealized, purchase_date
         FROM holdings WHERE user_id::text = $1 AND quantity > 0`, [userId])).rows
        .filter(x => !core.has(String(x.symbol).toUpperCase()));
    const cash = (await query(
        `SELECT cash_balance::float AS cash FROM portfolio_snapshots WHERE user_id::text = $1 ORDER BY captured_at DESC LIMIT 1`, [userId])).rows[0]?.cash;
    const swingMoney = (cash || 0) + h.reduce((t, x) => t + x.value, 0);
    const unrealized = h.filter(x => !x.purchase_date || new Date(x.purchase_date) >= new Date(since)).reduce((t, x) => t + x.unrealized, 0);
    const swingPnl = s.pnl + unrealized;
    const swingPct = swingMoney > 0 ? swingPnl / swingMoney * 100 : null;
    const spy = await _spyPct(since);
    const sizing = await require('./strategySettingsService').getSizingSettings(userId);
    const verdict = swingPct == null || spy == null ? '' : swingPct > spy ? ' → AHEAD of SPY' : ' → BEHIND SPY';
    return [
        `Swing money: $${swingMoney.toFixed(0)} (cash reserve + ${h.length} open swing positions; core excluded)`,
        `Since ${since}: ${s.n} exits, ${s.wins} won, realized ${usd(s.pnl)}, open ${usd(unrealized)} → ${pct(swingPct)} on swing money vs SPY ${pct(spy)}${verdict}`,
        `Sizing: ${sizing.method}${sizing.slots ? ` (${sizing.slots} slots)` : ''}${sizing.blockedSetups.length ? ` · blocked: ${sizing.blockedSetups.join(', ')}` : ''} · decision at the Dec 19 review`,
    ];
}

function reviewForDate(now = new Date()) {
    const weeks = Math.floor((now.getTime() - new Date(`${ROTATION_START}T00:00:00Z`).getTime()) / (7 * 86400000));
    const idx = ((weeks % REVIEWS.length) + REVIEWS.length) % REVIEWS.length;
    return { review: REVIEWS[idx], next: REVIEWS[(idx + 1) % REVIEWS.length] };
}

/** HTML section for the Saturday Telegram report. Never throws. */
async function buildSection(now = new Date()) {
    const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const { review, next } = reviewForDate(now);
    let lines;
    try { lines = await review.data(now); } catch (err) { lines = [`(data unavailable: ${err.message})`]; }
    const out = [`<b>📋 This week's strategy review: ${esc(review.title)}</b>`, `<i>${esc(review.question)}</i>`,
                 ...lines.map(esc), `Next week: ${esc(next.title)}`];
    // The Dec 19 swing-vs-SPY decision needs a weekly track record, not one look per 8-week rotation.
    if (review.key !== 'swing_vs_spy' && now < new Date('2026-12-20T00:00:00Z')) {
        let sw;
        try { sw = await swingVsSpyLines(); } catch (err) { sw = [`(data unavailable: ${err.message})`]; }
        out.push('', '<b>🎯 Swing bot vs SPY (weekly until the Dec 19 decision)</b>', ...sw.map(esc));
    }
    // 2026-11-01: the week's worst exits with a verdict, and wash sales (admin's own accounts only —
    // this report goes to the admin chat, so never another owner's trades).
    const lookback = require('./tradeLookbackService');
    for (const [label, uid] of [['kmadined', KMADINED], ['paper', PAPER]]) {
        let wl;
        try { wl = await lookback.reportLines(uid, now); } catch (err) { wl = [`(data unavailable: ${err.message})`]; }
        out.push('', `<b>🔎 Worst exits this week — ${label}</b>`, ...wl.map(esc));
    }
    let ws;
    try { ws = await require('./washSaleService').reportLines(KMADINED, now.getFullYear()); } catch (err) { ws = [`(data unavailable: ${err.message})`]; }
    out.push('', '<b>🧾 Wash sales — kmadined</b>', ...ws.map(esc));
    return out.join('\n');
}

module.exports = { REVIEWS, reviewForDate, buildSection, putLine, swingVsSpyLines };
