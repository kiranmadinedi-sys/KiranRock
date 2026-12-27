jest.mock('../src/services/userDatabaseService', () => ({ getUserAlpacaCredentials: jest.fn() }));
const userDb = require('../src/services/userDatabaseService');
const ls = require('../src/utils/learnedScoreSwitch');

describe('learnedScoreSwitch (paper accounts drop SAGE + LOCAL_BRAIN points, 2026-12-27)', () => {
    beforeEach(() => { ls._cache.clear(); delete process.env.LEARNED_SCORE_OFF_PAPER; delete process.env.LEARNED_SCORE_OFF_LIVE; });

    test('reads points from learnedAdj, else from the scoring log', () => {
        expect(ls.learnedPoints({ learnedAdj: { sage: -3, brain: 4 } })).toBe(1);
        expect(ls.learnedPoints({ scoringLog: ['RSI: +5', 'SAGE: +3 (learned adj)', 'LOCAL_BRAIN: -6 (x)'] })).toBe(-3);
        expect(ls.learnedPoints({ scoringLog: ['MACD: +2'] })).toBe(0);
    });

    test('removes points from the unclamped sum so a capped 100 is not wrongly lowered', () => {
        // raw 106 incl. +6 learned → 100 either way; ORACLE added +0 after the clamp
        expect(ls.scoreWithout({ aiScore: 100, rawAiScore: 106, learnedAdj: { sage: 3, brain: 3 } })).toBe(100);
        // raw 83 incl. +3 → 80; ORACLE then added +5 (final 88) → 85
        expect(ls.scoreWithout({ aiScore: 88, rawAiScore: 83, learnedAdj: { sage: 3, brain: 0 } })).toBe(85);
        // penalised stock gains: raw 76 incl. −6 → 82
        expect(ls.scoreWithout({ aiScore: 76, rawAiScore: 76, learnedAdj: { sage: -3, brain: -3 } })).toBe(82);
        // no raw → plain subtraction
        expect(ls.scoreWithout({ aiScore: 80, scoringLog: ['LOCAL_BRAIN: +4 (x)'] })).toBe(76);
    });

    test('applyTo returns a copy and never mutates the shared analysis', () => {
        const a = { symbol: 'X', aiScore: 83, rawAiScore: 83, recommendation: 'STRONG BUY', learnedAdj: { sage: 3, brain: 6 } };
        const b = ls.applyTo(a);
        expect(b).not.toBe(a);
        expect(a.aiScore).toBe(83);
        expect(b.aiScore).toBe(74);
        expect(b.recommendation).toBe('BUY');
        expect(b.scoreWithLearned).toBe(83);
        expect(b.learnedPointsRemoved).toBe(9);
        expect(ls.applyTo({ aiScore: 70, learnedAdj: { sage: 0, brain: 0 } }).aiScore).toBe(70);
    });

    test('on for paper accounts, off for live accounts, live when unreadable', async () => {
        userDb.getUserAlpacaCredentials.mockResolvedValueOnce({ isPaper: true });
        expect(await ls.isOffFor(1)).toBe(true);
        userDb.getUserAlpacaCredentials.mockResolvedValueOnce({ isPaper: false });
        expect(await ls.isOffFor(2)).toBe(false);
        userDb.getUserAlpacaCredentials.mockRejectedValueOnce(new Error('db down'));
        expect(await ls.isOffFor(3)).toBe(false);
    });

    test('env switches: paper can be turned back on, live only by explicit flag', async () => {
        process.env.LEARNED_SCORE_OFF_PAPER = '0';
        userDb.getUserAlpacaCredentials.mockResolvedValueOnce({ isPaper: true });
        expect(await ls.isOffFor(4)).toBe(false);
        process.env.LEARNED_SCORE_OFF_LIVE = '1';
        userDb.getUserAlpacaCredentials.mockResolvedValueOnce({ isPaper: false });
        expect(await ls.isOffFor(5)).toBe(true);
    });
});
