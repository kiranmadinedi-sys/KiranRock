jest.mock('../src/services/userDatabaseService', () => ({ getUserAlpacaCredentials: jest.fn() }));
jest.mock('../src/services/platformSettingsService', () => ({ get: jest.fn(), set: jest.fn() }));
jest.mock('../src/config/database', () => ({ query: jest.fn() }));
const userDb = require('../src/services/userDatabaseService');
const ps = require('../src/services/platformSettingsService');
const sw = require('../src/utils/scoreComponentSwitch');
const cp = require('../src/services/componentProposalService');

const PAPER = sw.resolve({ isPaper: true, userId: 'p', setting: null, env: {} });

describe('scoreComponentSwitch (2026-12-27)', () => {
    beforeEach(() => { sw._cache.clear(); ps.get.mockResolvedValue(null); ps.set.mockResolvedValue(); });

    test('paper default: SAGE + LOCAL_BRAIN off; live default: shared score', () => {
        expect([...PAPER.off].sort()).toEqual(['LOCAL_BRAIN', 'SAGE']);
        expect(sw.resolve({ isPaper: false, userId: 'l', setting: null, env: {} })).toBeNull();
        expect(sw.resolve({ isPaper: true, userId: 'p', setting: null, env: { LEARNED_SCORE_OFF_PAPER: '0' } })).toBeNull();
        expect([...sw.resolve({ isPaper: false, userId: 'l', setting: null, env: { LEARNED_SCORE_OFF_LIVE: '1' } }).off].sort()).toEqual(['LOCAL_BRAIN', 'SAGE']);
    });

    test('approved switches: paper list, per-live-account list, restored default', () => {
        const setting = { paper: { off: [{ component: 'MACD', since: '2027-01-02' }], on: ['Gemini'], restored: ['SAGE'] }, users: { l: { off: ['DayChange'], on: [] } } };
        const p = sw.resolve({ isPaper: true, userId: 'p', setting, env: {} });
        expect([...p.off].sort()).toEqual(['LOCAL_BRAIN', 'MACD']);
        expect([...p.on]).toEqual(['Gemini']);
        const l = sw.resolve({ isPaper: false, userId: 'l', setting, env: {} });
        expect([...l.off]).toEqual(['DayChange']);
        expect(sw.resolve({ isPaper: false, userId: 'other', setting, env: {} })).toBeNull();
    });

    test('off removes counted points; on adds back only unscored-marked points', () => {
        const adj = { off: new Set(['SAGE', 'LOCAL_BRAIN']), on: new Set(['Gemini']) };
        const log = ['RSI: +5', 'SAGE: +3 (learned)', 'LOCAL_BRAIN: -6 (x)', 'Gemini: +4 (Bullish) [unscored]', 'News: +2 [unscored]'];
        expect(sw.switchPoints({ scoringLog: log }, adj)).toBe(3 - 6 - 4); // remove +3, remove −6, add +4
        expect(sw.switchPoints({ scoringLog: ['Gemini: -3 (Bearish)'] }, adj)).toBe(0); // counted already
    });

    test('score works on the unclamped sum so a capped 100 is not wrongly lowered', () => {
        const adj = { off: new Set(['SAGE', 'LOCAL_BRAIN']), on: new Set() };
        expect(sw.scoreFor({ aiScore: 100, rawAiScore: 106, scoringLog: ['SAGE: +3', 'LOCAL_BRAIN: +3'] }, adj)).toBe(100);
        expect(sw.scoreFor({ aiScore: 88, rawAiScore: 83, scoringLog: ['SAGE: +3'] }, adj)).toBe(85);
        expect(sw.scoreFor({ aiScore: 76, rawAiScore: 76, scoringLog: ['SAGE: -3', 'LOCAL_BRAIN: -3'] }, adj)).toBe(82);
        expect(sw.scoreFor({ aiScore: 80, scoringLog: ['LOCAL_BRAIN: +4'] }, adj)).toBe(76);
    });

    test('applyTo copies and never mutates the shared analysis', () => {
        const a = { aiScore: 83, rawAiScore: 83, recommendation: 'STRONG BUY', scoringLog: ['SAGE: +3', 'LOCAL_BRAIN: +6'] };
        const b = sw.applyTo(a, PAPER);
        expect(b).not.toBe(a);
        expect(a.aiScore).toBe(83);
        expect(b.aiScore).toBe(74);
        expect(b.recommendation).toBe('BUY');
        expect(b.sharedAiScore).toBe(83);
        expect(sw.applyTo(a, null)).toBe(a);
    });

    test('getAdjustment: paper on, live off, unreadable account treated as live', async () => {
        userDb.getUserAlpacaCredentials.mockResolvedValueOnce({ isPaper: true });
        expect((await sw.getAdjustment(1)).scope).toBe('paper');
        userDb.getUserAlpacaCredentials.mockResolvedValueOnce({ isPaper: false });
        expect(await sw.getAdjustment(2)).toBeNull();
        userDb.getUserAlpacaCredentials.mockRejectedValueOnce(new Error('db down'));
        expect(await sw.getAdjustment(3)).toBeNull();
    });
});

describe('componentProposalService (weekly check → approval requests)', () => {
    const c = (component, diff, t, halves, unscored = false) => ({ component, diff, t, diffOlder: halves, diffNewer: halves, unscored });
    const run = (date, comps) => ({ date, at: Date.parse(date), byName: Object.fromEntries(comps.map(x => [x.component, x])) });
    const runs = [
        run('2027-01-23', [c('MACD', -0.7, -9, -0.5), c('Gemini', 0.4, 5, 0.3, true), c('SAGE', -0.3, -3.7, -0.2), c('RSI', -0.2, -1, -0.1)]),
        run('2027-01-16', [c('MACD', -0.4, -5, -0.3), c('Gemini', 0.4, 4, 0.3, true), c('SAGE', -0.3, -3.8, -0.3), c('RSI', -0.5, -3, -0.4)]),
        run('2027-01-09', [c('MACD', -0.4, -6, -0.4), c('Gemini', 0.4, 5, 0.4, true), c('SAGE', -0.5, -6, -0.3), c('RSI', -0.5, -3, -0.4)]),
        run('2027-01-02', [c('MACD', 0.2, 4, 0.2), c('Gemini', 0.5, 8, 0.5, true), c('SAGE', -0.5, -7, -0.4), c('RSI', -0.5, -3, -0.4)]),
    ];
    const now = Date.parse('2027-01-24');

    test('steady hurt → paper off; steady help → paper on; latest must agree; defaults already off', () => {
        const p = cp.propose(runs, null, 'owner', now, {});
        const keys = p.map(x => `${x.scope}:${x.action}:${x.component}`).sort();
        // RSI not latest; SAGE already off on paper by default and < 28 days → nothing yet
        expect(keys).toEqual(['paper:off:MACD', 'paper:on:Gemini']);
    });

    test('after 28+ days on paper and still steady → live request for the owner', () => {
        const setting = { paper: { off: [{ component: 'MACD', since: '2026-12-20' }], on: [] }, users: {} };
        const p = cp.propose(runs, setting, 'owner', Date.parse('2027-01-26'), {});
        expect(p.find(x => x.component === 'MACD')).toMatchObject({ action: 'off', scope: 'live' });
        expect(p.find(x => x.component === 'SAGE')).toMatchObject({ action: 'off', scope: 'live' }); // default since 2026-12-28
    });

    test('fewer than 3 runs → no proposals', () => {
        expect(cp.propose(runs.slice(0, 2), null, 'owner', now, {})).toEqual([]);
    });

    test('reversal: a switched-off part that now helps gets an undo request', () => {
        const flipped = [
            run('2027-01-23', [c('MACD', 0.3, 1, 0.2)]),
            run('2027-01-16', [c('MACD', 0.1, 0.5, 0.1)]),
            run('2027-01-09', [c('MACD', -0.4, -6, -0.4)]),
        ];
        const setting = { paper: { off: [{ component: 'MACD', since: '2027-01-01' }], on: [] }, users: {} };
        expect(cp.propose(flipped, setting, 'owner', now, {})).toEqual([expect.objectContaining({ component: 'MACD', action: 'restore', scope: 'paper' })]);
    });

    test('applySwitch writes the setting; restore of a default part is remembered', async () => {
        ps.get.mockResolvedValue({ paper: { off: [], on: [] }, users: {} });
        const txt = await cp.applySwitch({ component: 'MACD', action: 'off', scope: 'paper' }, 'approved by o');
        expect(txt).toMatch(/Paper accounts now judge stocks without MACD/);
        expect(ps.set.mock.calls[0][1].paper.off[0]).toMatchObject({ component: 'MACD' });

        ps.set.mockClear();
        await cp.applySwitch({ component: 'SAGE', action: 'restore', scope: 'paper' }, 'x');
        expect(ps.set.mock.calls[0][1].paper.restored).toEqual(['SAGE']);

        ps.set.mockClear();
        await cp.applySwitch({ component: 'Gemini', action: 'on', scope: 'live', userId: 'owner' }, 'x');
        expect(ps.set.mock.calls[0][1].users.owner.on[0]).toMatchObject({ component: 'Gemini' });
        await expect(cp.applySwitch({ component: 'X', action: 'on', scope: 'live' }, 'x')).rejects.toThrow(/userId/);
    });
});
