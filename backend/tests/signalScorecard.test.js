jest.mock('../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn() } }));

const sc = require('../src/services/signalScorecardService');

// Deterministic pseudo-noise so tests don't flake.
const noise = i => (((i * 9301 + 49297) % 233280) / 233280 - 0.5) * 2;
const days = n => Array.from({ length: n }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`);

describe('groupStats', () => {
    test('a value that beats the rest in both halves → helps; the rest → hurts', () => {
        const rows = [];
        let i = 0;
        for (const d of days(20)) for (let k = 0; k < 20; k++) {
            const good = k < 10;
            rows.push({ d, key: good ? 'A' : 'B', ex: (good ? 1 : -1) + noise(i++) });
        }
        const out = sc.groupStats(rows, { minN: 50 });
        expect(out.find(g => g.value === 'A').verdict).toBe('helps');
        expect(out.find(g => g.value === 'B').verdict).toBe('hurts');
    });

    test('pure noise → unclear', () => {
        const rows = [];
        let i = 0;
        for (const d of days(20)) for (let k = 0; k < 20; k++) rows.push({ d, key: k % 2 ? 'A' : 'B', ex: noise(i++) * 3 });
        for (const g of sc.groupStats(rows, { minN: 50 })) expect(g.verdict).toBe('unclear');
    });

    test('an effect in only one half → unclear (regime artifact)', () => {
        const rows = [];
        let i = 0;
        const ds = days(20);
        for (const d of ds) for (let k = 0; k < 20; k++) {
            const late = d >= ds[10];
            rows.push({ d, key: k < 10 ? 'A' : 'B', ex: (k < 10 && late ? 3 : 0) + noise(i++) });
        }
        expect(sc.groupStats(rows, { minN: 50 }).find(g => g.value === 'A').verdict).toBe('unclear');
    });

    test('lopsided split (6,000 vs 17) is not judged', () => {
        const rows = [];
        for (let i = 0; i < 6000; i++) rows.push({ d: days(20)[i % 20], key: 'false', ex: noise(i) });
        for (let i = 0; i < 17; i++) rows.push({ d: days(20)[i], key: 'true', ex: 5 });
        expect(sc.groupStats(rows, { minN: 100 })).toEqual([]);
    });
});

describe('gateStats', () => {
    test('blocked stocks beating their own day\'s pool in both halves → costing money', () => {
        const ds = days(20);
        const pool = Object.fromEntries(ds.map(d => [d, 0.5]));
        const rows = [];
        let i = 0;
        for (const d of ds) for (let k = 0; k < 3; k++) rows.push({ d, reason: 'sector_count_cap', ret: 1.5 + noise(i++) * 0.5 });
        expect(sc.gateStats(rows, pool)[0].verdict).toBe('costing money');
    });

    test('blocked stocks lagging the pool → protecting; days without a pool are ignored', () => {
        const ds = days(20);
        const pool = Object.fromEntries(ds.map(d => [d, 1]));
        const rows = [{ d: '2026-10-01', reason: 'earnings_guard', ret: 50 }];
        let i = 0;
        for (const d of ds) for (let k = 0; k < 3; k++) rows.push({ d, reason: 'earnings_guard', ret: -1 + noise(i++) * 0.5 });
        const g = sc.gateStats(rows, pool)[0];
        expect(g.verdict).toBe('protecting');
        expect(g.n).toBe(60);
    });

    test('fewer than 20 blocked stocks → not reported', () => {
        expect(sc.gateStats([{ d: '2026-11-01', reason: 'x', ret: 1 }], { '2026-11-01': 0 })).toEqual([]);
    });
});

test('excessByDate subtracts each date\'s own mean', () => {
    const out = sc.excessByDate([{ d: 'a', ret: 2 }, { d: 'a', ret: 4 }, { d: 'b', ret: -1 }]);
    expect(out.map(r => r.ex)).toEqual([-1, 1, 0]);
});

test('formatReport lists helps / hurts / no-effect / gates without throwing', () => {
    const txt = sc.formatReport({
        windowStart: '2026-11-02', windowEnd: '2026-12-17',
        layers: [
            { label: 'Kronos direction', pool80: [{ value: 'UP', n: 500, diff: 0.1, t: 0.5, diffOlder: 0.2, diffNewer: -0.1, verdict: 'unclear' }] },
            { label: 'Setup family', pool80: [{ value: 'breakout_leader', n: 900, diff: 0.4, t: 2.5, diffOlder: 0.3, diffNewer: 0.5, verdict: 'helps' }] },
            { label: 'Gemini strong-bearish flag', pool80: [] },
        ],
        oracle: { n: 10, local: [], gemini: [] },
        gates: [{ gate: 'sector_count_cap', n: 124, vsPool: 0.77, t: 3.1, diffOlder: 0.8, diffNewer: 0.6, verdict: 'costing money' }],
        components: { window: 'w', hurts: [{ component: 'LOCAL_BRAIN', diff: -1.05 }], unscoredHelps: [] },
    });
    expect(txt).toMatch(/No reliable effect either way: Kronos direction/);
    expect(txt).toMatch(/breakout_leader/);
    expect(txt).toMatch(/Too few stocks on one side to judge: Gemini strong-bearish flag/);
    expect(txt).toMatch(/sector_count_cap.*costing money/);
    expect(txt).toMatch(/LOCAL_BRAIN/);
    expect(txt).toMatch(/Report only/);
});
