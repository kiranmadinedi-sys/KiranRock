jest.mock('../src/utils/logger', () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), aiDecision: jest.fn() },
}));

describe('scoreComponentValidationService.analyzeRows', () => {
    const { analyzeRows, parseScoringLog } = require('../src/services/scoreComponentValidationService');

    // 40 scan dates x 100 symbols. Good fires on half the rows and adds +1% excess return;
    // Bad fires on half and subtracts 1%; Noise fires on half and does nothing.
    function synth() {
        const rows = [];
        let seed = 7;
        const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        for (let day = 0; day < 40; day++) {
            const d = `2026-08-${String(day + 1).padStart(2, '0')}`;
            const marketMove = (rand() - 0.5) * 6; // same-day market drift, must be removed
            for (let i = 0; i < 100; i++) {
                const good = rand() < 0.5, bad = rand() < 0.5, noise = rand() < 0.5;
                const parts = { Good: good ? 5 : 0, Bad: bad ? 5 : -2, Noise: noise ? 3 : 0 };
                const ret5 = marketMove + (good ? 1 : 0) - (bad ? 1 : 0) + (rand() - 0.5) * 2;
                rows.push({ d, score: 50 + parts.Good + parts.Bad + parts.Noise, ret5, parts });
            }
        }
        return rows;
    }

    test('flags an unscored component that predicts in both halves for re-enabling', () => {
        const r = analyzeRows(synth(), new Set(['Good']));
        expect(r.reEnable.map(c => c.component)).toEqual(['Good']);
        const good = r.components.find(c => c.component === 'Good');
        expect(good.diff).toBeGreaterThan(0.8);
        expect(good.diffOlder).toBeGreaterThan(0);
        expect(good.diffNewer).toBeGreaterThan(0);
    });

    test('flags a scored component that hurts in both halves for disabling, not the noise one', () => {
        const r = analyzeRows(synth(), new Set());
        expect(r.disable.map(c => c.component)).toEqual(['Bad']);
        expect(r.reEnable).toEqual([]); // nothing is unscored here
    });

    test('a component that only works in one half is not flagged', () => {
        const rows = synth();
        const dates = [...new Set(rows.map(r => r.d))].sort();
        const mid = dates[20];
        // Regime: "Swing" helps +2% in the older half, hurts -2% in the newer half.
        for (const r of rows) {
            r.parts.Swing = r.parts.Noise > 0 ? 4 : 0;
            if (r.parts.Swing) r.ret5 += r.d < mid ? 2 : -2;
        }
        const r = analyzeRows(rows, new Set(['Swing']));
        expect(r.reEnable.map(c => c.component)).not.toContain('Swing');
        expect(r.disable.map(c => c.component)).not.toContain('Swing');
    });

    test('parseScoringLog reads the logged value, including [unscored] lines', () => {
        expect(parseScoringLog([
            'TrendTemplate: +12 (4/5 MA conditions)',
            'News: +6.54 (sentiment 81.7, sources 2) [unscored]',
            'SmartMoney: -4 (low institutional interest)',
            'not a component line',
        ])).toEqual({ TrendTemplate: 12, News: 6.54, SmartMoney: -4 });
    });
});

describe('SCORE_UNSCORED_BONUSES env switch', () => {
    afterEach(() => { delete process.env.SCORE_UNSCORED_BONUSES; jest.resetModules(); });

    test('defaults to the components that failed validation (five on 2026-10-06, ATLAS on 2026-10-17)', () => {
        jest.resetModules();
        const { UNSCORED_BONUSES } = require('../src/services/enhancedAITradingBot');
        expect([...UNSCORED_BONUSES].sort()).toEqual(['ATLAS', 'Gemini', 'News', 'RelStrength5d', 'SmartMoney', 'WeeklyAlign']);
    });

    test('an empty value restores the old scoring (nothing unscored)', () => {
        jest.resetModules();
        process.env.SCORE_UNSCORED_BONUSES = '';
        const { UNSCORED_BONUSES } = require('../src/services/enhancedAITradingBot');
        expect(UNSCORED_BONUSES.size).toBe(0);
    });
});

describe('full-list line (2026-11-28)', () => {
    const { formatReport } = require('../src/services/scoreComponentValidationService');
    const base = { windowStart: '2026-10-05', windowEnd: '2026-11-20', rows: 2877, components: [], reEnable: [], disable: [],
        scoreSpread: { all: -0.34, older: -0.52, newer: -0.77 } };
    test('headline answers on the whole nightly list; reviewed-movers spread is labelled as such', () => {
        const text = formatReport({ ...base, fullUniverse: { '80+': { n: 9316, exAvg: 1.4, vsSpy: 0.33, beatSpyPct: 57 }, '<70': { n: 65592, exAvg: -0.35, vsSpy: -0.98, beatSpyPct: 50 } } });
        expect(text).toContain('Whole nightly list');
        expect(text).toContain('80+: +1.4% vs the day');
        expect(text).toContain('Within the ~100 reviewed movers');
        expect(text.indexOf('Whole nightly list')).toBeLessThan(text.indexOf('Within the ~100'));
    });
    test('full-list query failure → report still renders without it', () => {
        const text = formatReport({ ...base, fullUniverse: null });
        expect(text).not.toContain('Whole nightly list');
        expect(text).toContain('Within the ~100 reviewed movers');
    });
});
