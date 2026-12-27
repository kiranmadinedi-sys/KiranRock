/**
 * Learned-score switch (2026-12-27, owner-approved for PAPER accounts only).
 *
 * Two parts of the score "learn" from the bot's own closed trades:
 *   SAGE        (±3) — win rate by sector / setup / pattern, from ~130 live trades
 *   LOCAL_BRAIN (±6) — win rate by sector × pattern × market mood
 * The Saturday score-component check found both pointing to WORSE stocks four weeks running
 * (5-day excess return of stocks they boosted vs not: LOCAL_BRAIN −0.9% to −1.05%, SAGE −0.3% to −0.5%,
 * Dec 6/12/19/26, same sign in both halves each week). They learn from too few trades.
 *
 * The score itself is computed once per stock and shared by every account, so this switch does not
 * change the stored score. At decision time an account with the switch on takes those points back out.
 * Both parts still run and are still logged, so the weekly checks keep measuring them.
 *
 *   Paper accounts: switch ON by default (LEARNED_SCORE_OFF_PAPER=0 turns it off).
 *   Live accounts:  switch OFF — unchanged — unless LEARNED_SCORE_OFF_LIVE=1 (owner approval required).
 *   Account type unreadable → treated as live → unchanged behaviour.
 */
const userDb = require('../services/userDatabaseService');

const LEARNED_PARTS = ['SAGE', 'LOCAL_BRAIN'];
const MAX_LEARNED_POINTS = 9; // SAGE ±3 + LOCAL_BRAIN ±6
const _LOG_RE = /^(SAGE|LOCAL_BRAIN): ([+-]?\d+(?:\.\d+)?)/;

const clamp = (x) => Math.max(0, Math.min(100, x));

/** Points the learned parts added (negative = they took points away). */
function learnedPoints(analysis) {
    if (!analysis) return 0;
    const la = analysis.learnedAdj;
    if (la && (typeof la.sage === 'number' || typeof la.brain === 'number')) {
        return (la.sage || 0) + (la.brain || 0);
    }
    let pts = 0;
    for (const line of (analysis.scoringLog || [])) {
        const m = String(line).match(_LOG_RE);
        if (m) pts += parseFloat(m[2]);
    }
    return pts;
}

/**
 * Final score with the learned points taken out. The score is clamped to 0–100 before ORACLE and
 * again after; when the unclamped pre-ORACLE sum (rawAiScore) is known, the points come off that sum
 * so a stock capped at 100 is not wrongly lowered, and everything added after the clamp is kept.
 */
function scoreWithout(analysis) {
    const score = Number(analysis?.aiScore);
    if (!Number.isFinite(score)) return score;
    const pts = learnedPoints(analysis);
    if (!pts) return score;
    const raw = Number(analysis.rawAiScore);
    if (Number.isFinite(raw)) {
        const after = score - clamp(raw); // ORACLE and other post-clamp changes
        return Math.round(clamp(clamp(raw - pts) + after));
    }
    return Math.round(clamp(score - pts));
}

function recommendationFor(score) {
    if (score >= 75) return 'STRONG BUY';
    if (score >= 65) return 'BUY';
    if (score <= 25) return 'STRONG SELL';
    if (score <= 35) return 'SELL';
    return 'HOLD';
}

/** A copy of the analysis with the learned points removed (never mutates the shared cached object). */
function applyTo(analysis) {
    if (!analysis || typeof analysis.aiScore !== 'number') return analysis;
    const pts = learnedPoints(analysis);
    if (!pts) return analysis;
    const adj = scoreWithout(analysis);
    return {
        ...analysis,
        aiScore: adj,
        recommendation: recommendationFor(adj),
        scoreWithLearned: analysis.aiScore,
        learnedPointsRemoved: pts,
        ...(Number.isFinite(Number(analysis.rawAiScore)) ? { rawAiScore: Number(analysis.rawAiScore) - pts } : {}),
    };
}

const _cache = new Map(); // userId -> { off, at }
const CACHE_MS = 10 * 60 * 1000;

/** Is the switch on for this account? */
async function isOffFor(userId) {
    const hit = _cache.get(userId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.off;
    let isPaper = false;
    try {
        const creds = await userDb.getUserAlpacaCredentials(userId);
        isPaper = creds?.isPaper === true;
    } catch { isPaper = false; }
    const off = isPaper
        ? process.env.LEARNED_SCORE_OFF_PAPER !== '0'
        : process.env.LEARNED_SCORE_OFF_LIVE === '1';
    _cache.set(userId, { off, at: Date.now() });
    return off;
}

module.exports = { LEARNED_PARTS, MAX_LEARNED_POINTS, learnedPoints, scoreWithout, applyTo, isOffFor, recommendationFor, _cache };
