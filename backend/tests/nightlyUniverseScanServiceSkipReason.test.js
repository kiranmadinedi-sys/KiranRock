jest.mock('../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../src/services/marketScreenerService', () => ({}));
jest.mock('../src/services/marketRegimeService', () => ({ getMarketRegime: jest.fn() }));
jest.mock('../src/services/telegramAlertService', () => ({ sendMessage: jest.fn().mockResolvedValue() }));
jest.mock('../src/services/precomputedUniverseService', () => ({}));
jest.mock('../src/services/enhancedAITradingBot', () => ({
    analyzeStockWithAI: jest.fn(),
    getVixLevel: jest.fn().mockResolvedValue(15),
    getSkipReasonFamily: jest.fn((code) => {
        const m = { WEINSTEIN_STAGE_3: 'STRATEGY', WEINSTEIN_STAGE_4: 'STRATEGY', RISK_FLAG_HARD_SKIP: 'RISK', NO_QUOTE_DATA: 'DATA', INSUFFICIENT_HISTORY: 'DATA', INTERNAL_ERROR: 'SYSTEM' };
        return m[code] || 'RELIABILITY';
    }),
    SKIP_REASONS: {
        NO_QUOTE_DATA: 'NO_QUOTE_DATA', INSUFFICIENT_HISTORY: 'INSUFFICIENT_HISTORY',
        WEINSTEIN_STAGE_3: 'WEINSTEIN_STAGE_3', WEINSTEIN_STAGE_4: 'WEINSTEIN_STAGE_4',
        RISK_FLAG_HARD_SKIP: 'RISK_FLAG_HARD_SKIP', INTERNAL_ERROR: 'INTERNAL_ERROR',
    },
}));

const { query } = require('../src/config/database');
const { analyzeStockWithAI } = require('../src/services/enhancedAITradingBot');
const marketRegimeService = require('../src/services/marketRegimeService');
const { rescanSymbol, rescanFailedSymbols } = require('../src/services/nightlyUniverseScanService');

/**
 * 2026-09-25 real incident: AVGO, GOOGL and NFLX all failed the nightly scan two
 * nights running with the identical generic exclusion_reason "analyzeStockWithAI
 * returned null" — no way to tell a real fraud-risk hard-skip (ASTS, that same
 * night) apart from a genuine Weinstein-downtrend skip (these three) apart from
 * an actual data/internal failure, short of re-running the analysis live with ad
 * hoc instrumentation. analyzeStockWithAI now reports its real reason via an
 * optional onSkip callback; _analyzeWithRetry (exercised here through the already-
 * exported rescanSymbol/rescanFailedSymbols) threads that reason through instead
 * of collapsing every case into the same generic string.
 */
describe('nightlyUniverseScanService — real skip-reason propagation', () => {
    // _analyzeWithRetry's real 15s-between-attempts delay is genuine production
    // behavior (rate-limit-friendly pacing), not something to work around — fake
    // timers let every test here observe the real retry path without the real
    // wait. Every case below has analyzeStockWithAI resolve null at least once,
    // so all of them hit it.
    beforeEach(() => {
        jest.useFakeTimers();
        jest.clearAllMocks();
        query.mockResolvedValue({ rows: [] });
        const bot = require('../src/services/enhancedAITradingBot');
        bot.getVixLevel.mockResolvedValue(15);
        // jest.clearAllMocks() wipes the factory-level implementation above too, not just
        // call history — same lesson from earlier this week (portfolioTrackingServiceCashGuard).
        bot.getSkipReasonFamily.mockImplementation((code) => {
            const m = { WEINSTEIN_STAGE_3: 'STRATEGY', WEINSTEIN_STAGE_4: 'STRATEGY', RISK_FLAG_HARD_SKIP: 'RISK', NO_QUOTE_DATA: 'DATA', INSUFFICIENT_HISTORY: 'DATA', INTERNAL_ERROR: 'SYSTEM' };
            return m[code] || 'RELIABILITY';
        });
        marketRegimeService.getMarketRegime.mockResolvedValue(null);
    });
    afterEach(() => {
        jest.useRealTimers();
    });

    async function _runWithFakeTimers(promiseFactory) {
        const p = promiseFactory();
        await jest.runAllTimersAsync();
        return p;
    }

    describe('retry policy (2026-12-03)', () => {
        test('a downtrend (STRATEGY) skip is not retried — one analysis only', async () => {
            analyzeStockWithAI.mockImplementation(async (s, v, y, r, l, onSkip) => { onSkip('WEINSTEIN_STAGE_4', 'x'); return null; });
            await _runWithFakeTimers(() => rescanSymbol('CABO', 'news'));
            expect(analyzeStockWithAI).toHaveBeenCalledTimes(1);
        });
        test('a risk-flag (RISK) skip is not retried', async () => {
            analyzeStockWithAI.mockImplementation(async (s, v, y, r, l, onSkip) => { onSkip('RISK_FLAG_HARD_SKIP', 'delisting_risk'); return null; });
            await _runWithFakeTimers(() => rescanSymbol('CAN', 'news'));
            expect(analyzeStockWithAI).toHaveBeenCalledTimes(1);
        });
        test('a data failure is still retried once', async () => {
            analyzeStockWithAI.mockImplementation(async (s, v, y, r, l, onSkip) => { onSkip('NO_QUOTE_DATA', null); return null; });
            await _runWithFakeTimers(() => rescanSymbol('AAPL', 'news'));
            expect(analyzeStockWithAI).toHaveBeenCalledTimes(2);
        });
    });

    describe('rescanSymbol', () => {
        test('a real skip reason from analyzeStockWithAI is surfaced, not the generic fallback', async () => {
            analyzeStockWithAI.mockImplementation(async (symbol, vix, yf, regime, liveMode, onSkip) => {
                onSkip('WEINSTEIN_STAGE_4', 'price 343.7 vs sma200 346.47, rising=false');
                return null;
            });

            const result = await _runWithFakeTimers(() => rescanSymbol('GOOGL', 'news'));

            expect(result).toEqual(expect.objectContaining({
                symbol: 'GOOGL',
                changed: false,
                reason: 'WEINSTEIN_STAGE_4 (price 343.7 vs sma200 346.47, rising=false)',
            }));
        });

        test('a fraud/risk-flag hard skip is surfaced distinctly', async () => {
            analyzeStockWithAI.mockImplementation(async (symbol, vix, yf, regime, liveMode, onSkip) => {
                onSkip('RISK_FLAG_HARD_SKIP', 'litigation_material, fraud_allegation');
                return null;
            });

            const result = await _runWithFakeTimers(() => rescanSymbol('ASTS', 'news'));

            expect(result.reason).toBe('RISK_FLAG_HARD_SKIP (litigation_material, fraud_allegation)');
        });

        test('falls back to a generic reason when analyzeStockWithAI never calls onSkip (defensive)', async () => {
            analyzeStockWithAI.mockResolvedValue(null);

            const result = await _runWithFakeTimers(() => rescanSymbol('XYZ', 'news'));

            expect(result.reason).toBe('UNKNOWN');
        });

        test('a real analysis result still flows through unaffected', async () => {
            analyzeStockWithAI.mockResolvedValue({
                aiScore: 82, recommendation: 'STRONG BUY', setupFamily: 'breakout_leader', sector: 'Technology', marketCap: 5e9,
            });

            const result = await rescanSymbol('NBIS', 'news'); // no retry path hit -- no fake-timer wait needed

            expect(result).toEqual(expect.objectContaining({ symbol: 'NBIS', newRec: 'STRONG BUY', newScore: 82 }));
        });
    });

    describe('rescanFailedSymbols', () => {
        test('a real skip reason is recorded per-symbol, tagged as a rescan', async () => {
            analyzeStockWithAI.mockImplementation(async (symbol, vix, yf, regime, liveMode, onSkip) => {
                onSkip('NO_QUOTE_DATA', null);
                return null;
            });

            const result = await _runWithFakeTimers(() => rescanFailedSymbols('2026-09-25', ['NFLX']));

            expect(result.results).toEqual([{ symbol: 'NFLX', ok: false }]);
            const upsertCall = query.mock.calls.find(c => c[0].includes('INSERT INTO daily_universe_analysis'));
            expect(upsertCall[1]).toEqual(expect.arrayContaining(['NO_QUOTE_DATA (rescan)']));
            // The split code/detail now also lands in metadata, not just the combined exclusion_reason string.
            const metadataArg = JSON.parse(upsertCall[1][9]);
            expect(metadataArg).toEqual({ skipCode: 'NO_QUOTE_DATA', skipDetail: null });
        });
    });

    describe('internet-outage pause (2026-12-05)', () => {
        const svc = require('../src/services/nightlyUniverseScanService');
        const realIsUp = svc._net.isUp;
        afterEach(() => { svc._net.isUp = realIsUp; });

        test('internet down before a stock → waits, then analyzes it once the connection is back', async () => {
            const states = [false, false, true, true]; // down at start, still down after 1 min, back after 2 min
            svc._net.isUp = jest.fn(async () => (states.length ? states.shift() : true));
            analyzeStockWithAI.mockResolvedValue({ aiScore: 80, recommendation: 'STRONG BUY' });
            const result = await _runWithFakeTimers(() => rescanFailedSymbols('2026-12-04', ['AAPL']));
            expect(result.analyzed).toBe(1);
            expect(analyzeStockWithAI).toHaveBeenCalledTimes(1); // nothing analyzed while offline
            expect(svc._net.isUp).toHaveBeenCalledTimes(3);
        });

        test('a data failure while the internet dropped → waits and re-analyzes instead of writing a failure', async () => {
            // up at the pre-check, down when the failure is examined, then back
            const states = [true, false, false, true];
            svc._net.isUp = jest.fn(async () => (states.length ? states.shift() : true));
            analyzeStockWithAI
                .mockImplementationOnce(async (s, v, y, r, l, onSkip) => { onSkip('NO_QUOTE_DATA', null); return null; })
                .mockImplementationOnce(async (s, v, y, r, l, onSkip) => { onSkip('NO_QUOTE_DATA', null); return null; })
                .mockResolvedValue({ aiScore: 72, recommendation: 'BUY' });
            const result = await _runWithFakeTimers(() => rescanFailedSymbols('2026-12-04', ['MSFT']));
            expect(result.analyzed).toBe(1);
            expect(result.stillFailed).toBe(0);
        });

        test('a downtrend skip never triggers a network check or a second pass', async () => {
            svc._net.isUp = jest.fn(async () => true);
            analyzeStockWithAI.mockImplementation(async (s, v, y, r, l, onSkip) => { onSkip('WEINSTEIN_STAGE_4', 'x'); return null; });
            await _runWithFakeTimers(() => rescanFailedSymbols('2026-12-04', ['CABO']));
            expect(analyzeStockWithAI).toHaveBeenCalledTimes(1);
            expect(svc._net.isUp).toHaveBeenCalledTimes(1); // the pre-check only
        });

        test('a data failure with the internet up is written as a failure as before', async () => {
            svc._net.isUp = jest.fn(async () => true);
            analyzeStockWithAI.mockImplementation(async (s, v, y, r, l, onSkip) => { onSkip('NO_QUOTE_DATA', null); return null; });
            const result = await _runWithFakeTimers(() => rescanFailedSymbols('2026-12-04', ['XYZ']));
            expect(result.stillFailed).toBe(1);
            expect(analyzeStockWithAI).toHaveBeenCalledTimes(2); // the existing single retry only
        });
    });

    describe('getSkipReasonBreakdown', () => {
        test('groups stored skip codes by exact code and by family', async () => {
            const { getSkipReasonBreakdown } = require('../src/services/nightlyUniverseScanService');
            query.mockResolvedValue({
                rows: [
                    { code: 'WEINSTEIN_STAGE_4', n: '1843' },
                    { code: 'NO_QUOTE_DATA', n: '412' },
                    { code: 'RISK_FLAG_HARD_SKIP', n: '376' },
                ],
            });

            const result = await getSkipReasonBreakdown('2026-09-26');

            expect(result.total).toBe(2631);
            expect(result.byCode).toEqual([
                { code: 'WEINSTEIN_STAGE_4', count: 1843 },
                { code: 'NO_QUOTE_DATA', count: 412 },
                { code: 'RISK_FLAG_HARD_SKIP', count: 376 },
            ]);
            expect(result.byFamily).toEqual({ STRATEGY: 1843, DATA: 412, RISK: 376 });
        });

        test('reports zero cleanly when nothing has the new skipCode field yet (pre-fix historical data)', async () => {
            const { getSkipReasonBreakdown } = require('../src/services/nightlyUniverseScanService');
            query.mockResolvedValue({ rows: [] });

            const result = await getSkipReasonBreakdown('2026-09-20');

            expect(result).toEqual({ date: '2026-09-20', total: 0, byCode: [], byFamily: {} });
        });
    });

    describe('formatSkipReasonBreakdown', () => {
        test('renders totals, family rollup, and per-code detail into readable text', () => {
            const { formatSkipReasonBreakdown } = require('../src/services/nightlyUniverseScanService');
            const text = formatSkipReasonBreakdown({
                date: '2026-09-26',
                total: 2631,
                byCode: [
                    { code: 'WEINSTEIN_STAGE_4', count: 1843 },
                    { code: 'NO_QUOTE_DATA', count: 412 },
                    { code: 'RISK_FLAG_HARD_SKIP', count: 376 },
                ],
                byFamily: { STRATEGY: 1843, DATA: 412, RISK: 376 },
            });

            expect(text).toContain('Total skipped: 2631');
            expect(text).toContain('STRATEGY');
            expect(text).toContain('WEINSTEIN_STAGE_4');
            expect(text).toContain('1843');
        });
    });

    /**
     * 2026-09-27 real incident: the same night the skip-reason taxonomy shipped, the
     * "high error rate" check fired a false alarm ("261 error failures") because its
     * old string match on 'api_rate_limit'/'error' didn't recognize any of the new
     * exact codes and they all fell into a generic bucket. The naive fix (route every
     * category through getSkipReasonFamily) would have created a SECOND bug: legacy
     * labels like 'weak_signal' (a completely normal HOLD/SELL score) aren't real
     * taxonomy codes, and getSkipReasonFamily's fallback default is 'RELIABILITY' —
     * routing them through it would count ordinary scored-but-filtered stocks as
     * errors too. _isErrorLikeCategory guards against both.
     */
    describe('_isErrorLikeCategory', () => {
        const { _isErrorLikeCategory } = require('../src/services/nightlyUniverseScanService');

        test('legacy error-ish category strings are still recognized', () => {
            expect(_isErrorLikeCategory('error')).toBe(true);
            expect(_isErrorLikeCategory('api_rate_limit')).toBe(true);
        });

        test('a real taxonomy code in an error-like family counts', () => {
            expect(_isErrorLikeCategory('NO_QUOTE_DATA')).toBe(true);        // DATA
            expect(_isErrorLikeCategory('INTERNAL_ERROR')).toBe(true);       // SYSTEM
            expect(_isErrorLikeCategory('UNKNOWN')).toBe(true);              // RELIABILITY (this scan's own code)
        });

        test('a real taxonomy code in a non-error family (ordinary filtering) does not count', () => {
            expect(_isErrorLikeCategory('WEINSTEIN_STAGE_4')).toBe(false);   // STRATEGY
            expect(_isErrorLikeCategory('RISK_FLAG_HARD_SKIP')).toBe(false); // RISK
        });

        test('a legacy category LABEL that is not a real taxonomy code never goes through the family fallback', () => {
            // Without the _KNOWN_SKIP_CODES guard, getSkipReasonFamily's default
            // ('RELIABILITY') would wrongly make ALL of these look error-like.
            expect(_isErrorLikeCategory('weak_signal')).toBe(false);
            expect(_isErrorLikeCategory('score_borderline')).toBe(false);
            expect(_isErrorLikeCategory('other')).toBe(false);
        });
    });
});
