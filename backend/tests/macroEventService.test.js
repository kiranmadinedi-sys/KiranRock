/** 2026-11-28: macro event preview + surprise tracker (report only). */
const mockStore = new Map();
jest.mock('../src/config/database', () => ({ query: async (sql, p = []) => {
    if (/CREATE TABLE/.test(sql)) return { rows: [] };
    if (/SELECT 1 FROM macro_event_log WHERE key/.test(sql)) return { rows: mockStore.has(p[0]) ? [{}] : [] };
    if (/INSERT INTO macro_event_log/.test(sql)) { mockStore.set(p[0], { key: p[0], type: p[1], date: p[2], kind: p[3], data: JSON.parse(p[4]), text: p[5] }); return { rows: [] }; }
    if (/COUNT\(\*\)::int n FROM macro_event_log/.test(sql)) return { rows: [{ n: [...mockStore.values()].filter(r => r.type === p[0] && r.date === p[1] && /^attempt_/.test(r.kind)).length }] };
    if (/SELECT data FROM macro_event_log WHERE key IN/.test(sql)) { const r = mockStore.get(p[0]) || mockStore.get(p[1]); return { rows: r ? [{ data: r.data }] : [] }; }
    if (/SELECT data FROM macro_event_log WHERE key = /.test(sql)) { const r = mockStore.get(p[0]); return { rows: r ? [{ data: r.data }] : [] }; }
    if (/WHERE event_type = \$1 AND kind = 'outcome'/.test(sql)) return { rows: [...mockStore.values()].filter(r => r.type === p[0] && r.kind === 'outcome').map(r => ({ data: r.data })) };
    if (/UPDATE macro_event_log SET data/.test(sql)) { const r = mockStore.get(p[0]); if (r) Object.assign(r.data, JSON.parse(p[1])); return { rows: [] }; }
    return { rows: [] };
} }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const m = require('../src/services/macroEventService');

// Kalshi ladders as seen 11-28 (mid prices)
const mk = (strike, bid, ask) => ({ floor_strike: strike, yes_sub_title: `Above ${strike}`, yes_bid_dollars: String(bid), yes_ask_dollars: String(ask) });
const PAYROLLS = [mk(0, 0.94, 0.95), mk(30000, 0.86, 0.87), mk(60000, 0.74, 0.77), mk(90000, 0.53, 0.54), mk(100000, 0.45, 0.47),
    mk(125000, 0.32, 0.33), mk(150000, 0.22, 0.23), mk(200000, 0.09, 0.10)];
const U3 = [mk(3.9, 0.94, 0.95), mk(4.0, 0.76, 0.77), mk(4.1, 0.40, 0.42), mk(4.2, 0.12, 0.13), mk(4.3, 0.01, 0.02)];
const FED = [
    { yes_sub_title: 'Hike 25bps', yes_bid_dollars: '0.93', yes_ask_dollars: '0.94' },
    { yes_sub_title: 'Fed maintains rate', yes_bid_dollars: '0.03', yes_ask_dollars: '0.04' },
    { yes_sub_title: 'Cut 25bps', yes_bid_dollars: '0', yes_ask_dollars: '0.01' },
];

function blsData(published) {
    const lv = [{ year: 2026, month: 10, value: 159293 }, { year: 2026, month: 9, value: 159128 }, { year: 2026, month: 8, value: 159068 }, { year: 2026, month: 7, value: 158882 }];
    const ur = [{ year: 2026, month: 10, value: 4.1 }, { year: 2026, month: 9, value: 4.2 }, { year: 2026, month: 8, value: 4.1 }];
    if (published) { lv.unshift({ year: 2026, month: 11, value: 159313 }); ur.unshift({ year: 2026, month: 11, value: 4.3 }); } // +20k, 4.3%
    return { CES0000000001: lv, LNS14000000: ur };
}

function deps({ published = false, settledFed = null } = {}, sent = []) {
    return {
        kalshi: async t => t.startsWith('KXPAYROLLS') ? PAYROLLS : t.startsWith('KXU3') ? U3
            : t.startsWith('KXFEDDECISION') ? FED.map(x => ({ ...x, result: settledFed && x.yes_sub_title === settledFed ? 'yes' : '' })) : [],
        bls: async () => blsData(published),
        fred: async () => ({ lower: 3.75, upper: 4.0 }),
        news: async () => ({ text: '* Consensus about 90k.', sources: ['apnews.com'] }),
        spyBars: async () => ({ prevClose: 700, bars: [{ t: new Date('2026-12-04T15:00:00Z'), c: 707 }, { t: new Date('2026-12-04T21:00:00Z'), c: 710.5 }] }),
        send: async (text, title) => sent.push({ text, title }),
        noWait: true,
    };
}

beforeEach(() => mockStore.clear());

test('ladder → expected value and middle-half range; percentile of an actual', () => {
    const pts = m.ladder(PAYROLLS);
    expect(Math.round(m.quantile(pts, 0.5) / 1000)).toBe(95);   // ≈ +95k (seen 11-28)
    expect(Math.round(m.quantile(pts, 0.75) / 1000)).toBe(61);
    expect(m.percentileOf(pts, 200000)).toBeGreaterThan(85);
    expect(m.verdictFromPercentile(90)).toBe('HOT');
    expect(m.verdictFromPercentile(10)).toBe('COLD');
    expect(m.verdictFromPercentile(50)).toBe('IN LINE');
});

test('reference month and Kalshi codes: Dec 4 jobs = Nov data; Jan jobs = previous Dec; Fed = own month', () => {
    expect(m.kalshiCode({ type: 'NFP', date: '2026-12-04' })).toBe('26NOV');
    expect(m.kalshiCode({ type: 'NFP', date: '2027-01-08' })).toBe('26DEC');
    expect(m.kalshiCode({ type: 'FOMC', date: '2026-12-09' })).toBe('26DEC');
});

test('trend-break warning when the market expects a sharp change (Nov CPI −0.14% after +0.4/+0.6/+0.4)', () => {
    expect(m.trendBreak('CPI', { cpi: { median: -0.14 } }, { cpi: [{ mom: 0.4 }, { mom: 0.6 }, { mom: 0.4 }] })).toMatch(/far below/);
    expect(m.trendBreak('CPI', { cpi: { median: 0.35 } }, { cpi: [{ mom: 0.4 }, { mom: 0.3 }, { mom: 0.4 }] })).toBeNull();
});

test('rate-path read follows the Fed odds', () => {
    expect(m.ratePathRead({ 'Hike 25bps': 0.94, 'Fed maintains rate': 0.04 }).text).toMatch(/HIKES/);
    expect(m.ratePathRead({ 'Cut 25bps': 0.8, 'Fed maintains rate': 0.2 }).text).toMatch(/CUTS/);
});

test('jobs day: eve preview → day preview → outcome only once BLS has the month → close', async () => {
    const sent = [];
    const before = deps({}, sent), after = deps({ published: true }, sent);
    await m.runTick(new Date('2026-12-03T23:30:00Z'), before);   // 6:30 PM ET Dec 3 → eve preview
    expect(sent[0].title).toMatch(/Jobs report preview \(eve\) — 2026-12-04/);
    expect(sent[0].text).toMatch(/Payrolls: \+95k/);
    expect(sent[0].text).toMatch(/HIKES/);
    await m.runTick(new Date('2026-12-04T13:05:00Z'), before);   // 8:05 AM ET → day preview
    expect(sent).toHaveLength(2);
    await m.runTick(new Date('2026-12-04T15:10:00Z'), before);   // 10:10 AM, BLS not updated yet
    expect(sent).toHaveLength(2);
    await m.runTick(new Date('2026-12-04T15:25:00Z'), after);    // BLS now shows November: +20k
    expect(sent[2].title).toMatch(/Jobs report result/);
    expect(sent[2].text).toMatch(/Payrolls: <b>\+20k<\/b> vs expected \+95k/);
    expect(sent[2].text).toMatch(/COLD/);
    expect(sent[2].text).toMatch(/Unemployment: <b>4\.3%<\/b>/);
    expect(sent[2].text).toMatch(/SPY first reaction: <b>\+1\.00%/);
    await m.runTick(new Date('2026-12-04T21:15:00Z'), after);    // 4:15 PM → close line
    expect(sent[3].text).toMatch(/by the close: <b>\+1\.50%/);
    await m.runTick(new Date('2026-12-04T21:20:00Z'), after);    // nothing repeats
    expect(sent).toHaveLength(4);
    expect((await m.history('NFP')).by.COLD).toEqual({ n: 1, avgSpyPct: 1 });
});

test('Fed day: outcome from Kalshi settlement, judged against the pre-release odds', async () => {
    const sent = [];
    await m.runTick(new Date('2026-12-09T13:05:00Z'), deps({}, sent));   // 8:05 AM ET preview
    expect(sent[0].text).toMatch(/Hike 25bps: 94%/);
    expect(sent[0].text).toMatch(/3\.75–4\.00%/);
    await m.runTick(new Date('2026-12-09T19:40:00Z'), deps({ settledFed: 'Fed maintains rate' }, sent)); // 2:40 PM ET
    expect(sent[1].text).toMatch(/Decision: <b>Fed maintains rate<\/b> — the market had given it 4%/);
    expect(sent[1].text).toMatch(/SURPRISE/);
});

test('a failing source never breaks the preview (news / Kalshi down)', async () => {
    const sent = [];
    const d = deps({}, sent);
    await m.runTick(new Date('2026-12-04T13:05:00Z'), { ...d, news: async () => null, kalshi: async () => { throw new Error('down'); } });
    expect(sent[0].text).toMatch(/Payrolls: n\/a/);
    expect(sent[0].text).not.toMatch(/What the news says/);
    expect(sent[0].text).toMatch(/Recent official prints/);
});
