/** 2026-11-28: macro event preview + surprise tracker (report only), incl. review fixes. */
const mockStore = new Map();
jest.mock('../src/config/database', () => ({ query: async (sql, p = []) => {
    if (/CREATE TABLE/.test(sql)) return { rows: [] };
    if (/SELECT 1 FROM macro_event_log WHERE key/.test(sql)) return { rows: mockStore.has(p[0]) ? [{}] : [] };
    if (/INSERT INTO macro_event_log/.test(sql)) {
        if (/DO NOTHING/.test(sql) && mockStore.has(p[0])) return { rows: [] };
        mockStore.set(p[0], { key: p[0], type: p[1], date: p[2], kind: p[3], data: JSON.parse(p[4]), text: p[5] });
        return { rows: [] };
    }
    if (/COUNT\(\*\)::int n FROM macro_event_log/.test(sql)) return { rows: [{ n: [...mockStore.values()].filter(r => r.type === p[0] && r.date === p[1] && /^attempt_/.test(r.kind)).length }] };
    if (/SELECT data FROM macro_event_log WHERE key IN/.test(sql)) { const r = mockStore.get(p[0]) || mockStore.get(p[1]); return { rows: r ? [{ data: r.data }] : [] }; }
    if (/SELECT data FROM macro_event_log WHERE key = /.test(sql)) { const r = mockStore.get(p[0]); return { rows: r ? [{ data: r.data }] : [] }; }
    if (/WHERE event_type = \$1 AND kind = 'outcome'/.test(sql)) return { rows: [...mockStore.values()].filter(r => r.type === p[0] && r.kind === 'outcome').map(r => ({ data: r.data })) };
    if (/UPDATE macro_event_log SET data/.test(sql)) { const r = mockStore.get(p[0]); if (r) Object.assign(r.data, JSON.parse(p[1])); return { rows: [] }; }
    return { rows: [] };
} }));
jest.mock('../src/utils/logger', () => ({ logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } }));

const m = require('../src/services/macroEventService');

const mk = (strike, bid, ask) => ({ floor_strike: strike, yes_sub_title: `Above ${strike}`, yes_bid_dollars: String(bid), yes_ask_dollars: String(ask) });
const PAYROLLS = [mk(0, 0.94, 0.95), mk(30000, 0.86, 0.87), mk(60000, 0.74, 0.77), mk(90000, 0.53, 0.54), mk(100000, 0.45, 0.47),
    mk(125000, 0.32, 0.33), mk(150000, 0.22, 0.23), mk(200000, 0.09, 0.10)];
const U3 = [mk(3.9, 0.94, 0.95), mk(4.0, 0.76, 0.77), mk(4.1, 0.40, 0.42), mk(4.2, 0.12, 0.13), mk(4.3, 0.01, 0.02)];
const FED = [
    { yes_sub_title: 'Hike 25bps', yes_bid_dollars: '0.93', yes_ask_dollars: '0.94' },
    { yes_sub_title: 'Fed maintains rate', yes_bid_dollars: '0.03', yes_ask_dollars: '0.04' },
    { yes_sub_title: 'Cut 25bps', yes_bid_dollars: '0', yes_ask_dollars: '0.01' },
];
const SETTLED = PAYROLLS.map(x => ({ ...x, yes_bid_dollars: '0', yes_ask_dollars: '0.01' })); // after release: useless prices

function blsData(published) {
    const lv = [{ year: 2026, month: 10, value: 159293 }, { year: 2026, month: 9, value: 159128 }, { year: 2026, month: 8, value: 159068 }, { year: 2026, month: 7, value: 158882 }];
    const ur = [{ year: 2026, month: 10, value: 4.1 }, { year: 2026, month: 9, value: 4.2 }, { year: 2026, month: 8, value: 4.1 }];
    if (published) { lv.unshift({ year: 2026, month: 11, value: 159313 }); ur.unshift({ year: 2026, month: 11, value: 4.3 }); } // +20k, 4.3%
    return { CES0000000001: lv, LNS14000000: ur };
}

// 5-min bars in EST (UTC−5): ET hh:mm → Date
const bar = (date, hhmm, c) => { const [h, mi] = hhmm.split(':').map(Number); return { t: new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), h + 5, mi)), c }; };
function barsFor(date) {
    const spy = [bar(date, '08:20', 700), bar(date, '08:25', 700), bar(date, '08:30', 702), bar(date, '08:40', 703.5), bar(date, '08:55', 704),
        bar(date, '09:25', 707), bar(date, '09:55', 707), bar(date, '13:50', 710), bar(date, '13:55', 710), bar(date, '14:00', 707.2),
        bar(date, '14:10', 706.5), bar(date, '14:25', 705.8), bar(date, '14:55', 705), bar(date, '15:55', 710.5)];
    return {
        SPY: { prevClose: 698, bars: spy },
        QQQ: { prevClose: 600, bars: spy.map(b => ({ t: b.t, c: b.c * 0.857 })) },
        VIXY: { prevClose: 20, bars: [] }, // no trades on the feed → omitted gracefully
    };
}

function deps({ published = false, settledFed = null, kalshiAfter = false } = {}, sent = []) {
    return {
        kalshi: async t => t.startsWith('KXPAYROLLS') ? (kalshiAfter ? SETTLED : PAYROLLS) : t.startsWith('KXU3') ? U3
            : t.startsWith('KXFEDDECISION') ? FED.map(x => ({ ...x, result: settledFed && x.yes_sub_title === settledFed ? 'yes' : '' })) : [],
        bls: async () => blsData(published),
        fred: async () => ({ lower: 3.75, upper: 4.0 }),
        fredSeries: async id => (id === 'DGS2' ? { prev: 3.9, day: 3.82, change: -0.08 } : { prev: 18, day: 16.5, change: -1.5 }),
        news: async () => ({ text: '* Consensus about 90k.', sources: ['apnews.com'] }),
        bars: async date => barsFor(date),
        send: async (text, title) => sent.push({ text, title }),
        noWait: true,
    };
}

beforeEach(() => mockStore.clear());

test('ladder → expected value and middle-half range; percentile of an actual', () => {
    const pts = m.ladder(PAYROLLS);
    expect(Math.round(m.quantile(pts, 0.5) / 1000)).toBe(95);
    expect(Math.round(m.quantile(pts, 0.75) / 1000)).toBe(61);
    expect(m.percentileOf(pts, 200000)).toBeGreaterThan(85);
    expect(m.verdictFromPercentile(90)).toBe('HOT');
    expect(m.verdictFromPercentile(10)).toBe('COLD');
});

test('reference month and Kalshi codes', () => {
    expect(m.kalshiCode({ type: 'NFP', date: '2026-12-04' })).toBe('26NOV');
    expect(m.kalshiCode({ type: 'NFP', date: '2027-01-08' })).toBe('26DEC');
    expect(m.kalshiCode({ type: 'FOMC', date: '2026-12-09' })).toBe('26DEC');
});

test('trend-break warning (Nov CPI −0.14% after +0.4/+0.6/+0.4)', () => {
    expect(m.trendBreak('CPI', { cpi: { median: -0.14 } }, { cpi: [{ mom: 0.4 }, { mom: 0.6 }, { mom: 0.4 }] })).toMatch(/far below/);
    expect(m.trendBreak('CPI', { cpi: { median: 0.35 } }, { cpi: [{ mom: 0.4 }, { mom: 0.3 }, { mom: 0.4 }] })).toBeNull();
});

test('reaction is measured from the release (8:30) at 5/15/30/60 min, not from the prior close', () => {
    const r = m.symbolReaction(barsFor('2026-12-04').SPY, 8 * 60 + 30, { by10: 10 * 60 });
    expect(r.base).toBe(700);
    expect(r.baseFrom).toMatch(/before the release \(8:30 ET\)/);
    expect(r.windows[5].pct).toBeCloseTo(0.29, 2);
    expect(r.windows[15].pct).toBeCloseTo(0.5, 2);
    expect(r.windows[30].pct).toBeCloseTo(0.57, 2);
    expect(r.windows[60].pct).toBe(1);
});

test('no pre-market trade before an 8:30 release → prior close, said openly; empty windows stay empty', () => {
    const thin = { prevClose: 698, bars: [bar('2026-12-04', '09:30', 705)] };
    const r = m.symbolReaction(thin, 8 * 60 + 30, { by10: 10 * 60 });
    expect(r.baseFrom).toMatch(/prior close/);
    expect(r.windows[5]).toBeNull();
    expect(r.by10.pct).toBeCloseTo(1.0, 1);
});

test('expected direction: hot data with hikes priced → down; dovish Fed surprise → up', () => {
    expect(m.expectedDirection({ type: 'NFP' }, 'HOT', { fedLean: 'hikes' })).toBe(-1);
    expect(m.expectedDirection({ type: 'CPI' }, 'COLD', { fedLean: 'hikes' })).toBe(1);
    expect(m.expectedDirection({ type: 'NFP' }, 'IN LINE', { fedLean: 'hikes' })).toBeNull();
    expect(m.expectedDirection({ type: 'NFP' }, 'HOT', { fedLean: 'split' })).toBeNull();
    expect(m.expectedDirection({ type: 'FOMC' }, 'SURPRISE', { decision: 'Fed maintains rate', favourite: 'Hike 25bps' })).toBe(1);
    expect(m.expectedDirection({ type: 'FOMC' }, 'SURPRISE', { decision: 'Hike >25bps', favourite: 'Hike 25bps' })).toBe(-1);
});

test('jobs day: eve → day preview → result at 9:35 graded on the PRE-release snapshot → close → next-day FRED', async () => {
    const sent = [];
    await m.runTick(new Date('2026-12-03T23:30:00Z'), deps({}, sent));   // 6:30 PM ET Dec 3
    expect(sent[0].title).toMatch(/Jobs report preview \(eve\) — 2026-12-04/);
    expect(sent[0].text).toMatch(/Payrolls: \+95k/);
    expect(sent[0].text).toMatch(/Study milestones/);
    await m.runTick(new Date('2026-12-04T13:05:00Z'), deps({}, sent));   // 8:05 AM ET
    expect(sent).toHaveLength(2);
    await m.runTick(new Date('2026-12-04T14:20:00Z'), deps({ published: true, kalshiAfter: true }, sent)); // 9:20 — too early
    expect(sent).toHaveLength(2);
    // 9:40 AM: BLS published; Kalshi already settled (useless) — grading must use the saved snapshot
    await m.runTick(new Date('2026-12-04T14:40:00Z'), deps({ published: true, kalshiAfter: true }, sent));
    const out = sent[2].text;
    expect(out).toMatch(/Payrolls: <b>\+20k<\/b> vs expected \+95k/);
    expect(out).toMatch(/COLD/);
    expect(out).toMatch(/SPY: 5m \+0\.29% · 15m \+0\.50% · 30m \+0\.57% · 60m \+1\.00%/);
    expect(out).toMatch(/QQQ: 5m/);
    expect(out).not.toMatch(/VIXY \(fear gauge\): 5m/);
    expect(out).toMatch(/Usual reading said stocks UP; SPY \+30 min went UP → ✅ matched/);
    await m.runTick(new Date('2026-12-04T21:15:00Z'), deps({ published: true }, sent)); // 4:15 PM
    expect(sent[3].text).toMatch(/from the release to the close: SPY <b>\+1\.50%/);
    await m.runTick(new Date('2026-12-05T15:00:00Z'), deps({ published: true }, sent)); // next day: FRED dailies
    const row = mockStore.get('NFP:2026-12-04:outcome').data;
    expect(row.dailies.twoYearYield.changeBp).toBe(-8);
    expect(row.dailies.vixClose.change).toBe(-1.5);
    expect(sent).toHaveLength(4);
    const h = await m.history('NFP');
    expect(h.by.COLD).toEqual({ n: 1, avgSpyPct: 0.57 });
    expect(h.direction).toEqual({ tested: 1, matched: 1 });
});

test('pre-release snapshot is write-once (never revised after the fact)', async () => {
    const sent = [];
    await m.runTick(new Date('2026-12-04T13:05:00Z'), deps({}, sent));
    const before = JSON.stringify(mockStore.get('NFP:2026-12-04:preview_day').data.exp);
    mockStore.delete('NFP:2026-12-04:preview_eve');
    // even if the step somehow ran again with post-release prices, the stored row must not change
    const evt = { type: 'NFP', date: '2026-12-04' };
    const p = await m.buildPreview(evt, deps({ kalshiAfter: true }, []));
    expect(JSON.stringify(p.exp)).not.toBe(before);
    await m.runTick(new Date('2026-12-04T13:10:00Z'), deps({ kalshiAfter: true }, sent));
    expect(JSON.stringify(mockStore.get('NFP:2026-12-04:preview_day').data.exp)).toBe(before);
});

test('no pre-release snapshot → result recorded but NOT graded', async () => {
    const sent = [];
    await m.runTick(new Date('2026-12-04T14:40:00Z'), deps({ published: true, kalshiAfter: true }, sent));
    expect(sent[0].text).toMatch(/not graded/);
    expect(sent[0].text).not.toMatch(/→ <b>(COLD|HOT|IN LINE)/);
    expect(mockStore.get('NFP:2026-12-04:outcome').data.graded).toBe(false);
});

test('Fed day: result after 3:05 PM from Kalshi settlement vs pre-release odds; reaction from the 2 PM release', async () => {
    const sent = [];
    await m.runTick(new Date('2026-12-09T13:05:00Z'), deps({}, sent));               // 8:05 AM ET preview
    expect(sent[0].text).toMatch(/Hike 25bps: 94%/);
    await m.runTick(new Date('2026-12-09T19:40:00Z'), deps({ settledFed: 'Fed maintains rate' }, sent)); // 2:40 — too early
    expect(sent).toHaveLength(1);
    await m.runTick(new Date('2026-12-09T20:10:00Z'), deps({ settledFed: 'Fed maintains rate' }, sent)); // 3:10 PM
    expect(sent[1].text).toMatch(/Decision: <b>Fed maintains rate<\/b> — the market had given it 4%/);
    expect(sent[1].text).toMatch(/SURPRISE/);
    expect(sent[1].text).toMatch(/SPY: 5m -0\.39%/);                                // 1:55 bar 710 → 2:00 bar 707.2
    expect(sent[1].text).toMatch(/Usual reading said stocks UP/);                     // dovish surprise
});

test('a failing source never breaks the preview (news / Kalshi down)', async () => {
    const sent = [];
    const d = deps({}, sent);
    await m.runTick(new Date('2026-12-04T13:05:00Z'), { ...d, news: async () => null, kalshi: async () => { throw new Error('down'); } });
    expect(sent[0].text).toMatch(/Payrolls: n\/a/);
    expect(sent[0].text).not.toMatch(/What the news says/);
    expect(sent[0].text).toMatch(/Recent official prints/);
});

describe('review round 2: liquidity in the snapshot, 1-day / 3-day follow-ups', () => {
    const withBook = PAYROLLS.map((x, i) => ({ ...x, ticker: `KXPAYROLLS-26NOV-T${x.floor_strike}`, volume_fp: String(10000 + i * 1000), open_interest_fp: String(5000 + i * 500) }));
    const d2 = (o = {}, sent = []) => ({ ...deps(o, sent),
        kalshi: async t => t.startsWith('KXPAYROLLS') ? (o.kalshiAfter ? SETTLED : withBook) : t.startsWith('KXU3') ? U3 : FED,
        dailyCloses: async () => ({ SPY: [{ d: '2026-12-07', c: 707 }, { d: '2026-12-09', c: 693 }], QQQ: [{ d: '2026-12-07', c: 600 }] }) });

    test('snapshot keeps timestamp, source and per-price liquidity; preview shows depth', async () => {
        const sent = [];
        await m.runTick(new Date('2026-12-04T13:05:00Z'), d2({}, sent));
        const snap = mockStore.get('NFP:2026-12-04:preview_day').data;
        expect(snap.takenAt).toBeTruthy();
        expect(snap.exp.payrolls.source).toBe('Kalshi KXPAYROLLS-26NOV');
        expect(snap.exp.payrolls.snapshotAt).toBeTruthy();
        expect(snap.exp.payrolls.pts[0]).toMatchObject({ ticker: 'KXPAYROLLS-26NOV-T0', bid: 0.94, ask: 0.95, vol: 10000, oi: 5000 });
        expect(snap.exp.payrolls.liquidity).toMatchObject({ contracts: 108000, openInterest: 54000, markets: 8 });
        expect(sent[0].text).toMatch(/Market depth: 108,000 contracts traded, open interest 54,000/);
    });

    test('1-day and 3-day closes are measured from the release base and stored (no message)', async () => {
        const sent = [];
        await m.runTick(new Date('2026-12-04T13:05:00Z'), d2({}, sent));
        await m.runTick(new Date('2026-12-04T14:40:00Z'), d2({ published: true, kalshiAfter: true }, sent));
        await m.runTick(new Date('2026-12-09T22:00:00Z'), d2({ published: true }, sent));
        const fu = mockStore.get('NFP:2026-12-04:outcome').data.followUp;
        expect(fu.SPY.d1).toMatchObject({ date: '2026-12-07', pct: 1 });     // base 700 (8:25 bar) → 707
        expect(fu.SPY.d3).toMatchObject({ date: '2026-12-09', pct: -1 });    // → 693: the first move reversed
        expect(fu.d3Done).toBe(true);
        expect(sent.filter(x => /follow/i.test(x.title))).toHaveLength(0);
    });

    test('match count is labelled descriptive, not proof', async () => {
        const sent = [];
        await m.runTick(new Date('2026-12-04T13:05:00Z'), d2({}, sent));
        await m.runTick(new Date('2026-12-04T14:40:00Z'), d2({ published: true, kalshiAfter: true }, sent));
        mockStore.delete('NFP:2026-12-04:preview_eve');
        const p = await m.buildPreview({ type: 'NFP', date: '2026-12-04' }, d2({}, []));
        expect(p.text).toMatch(/descriptive only: with this few events it is not proof of an edge/);
    });
});
