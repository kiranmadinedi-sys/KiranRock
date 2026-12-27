/**
 * Score-component switches per account (2026-12-27, owner-approved).
 *
 * The AI score is computed once per stock and shared by every account, and every part of it is
 * written to the scoring log ("NAME: +3 (...)"). This module lets one account judge stocks on the
 * shared score with some parts taken out ("off") or with an unscored part's logged bonus put back
 * ("on"), without changing the stored score. Every part keeps running and logging, so the weekly
 * score-component check keeps measuring all of them whatever is switched.
 *
 * Who gets what:
 *   Paper accounts: SAGE + LOCAL_BRAIN off by default (LEARNED_SCORE_OFF_PAPER=0 removes that default),
 *                   plus the approved `paper` list in platform setting score_component_switches.
 *   Live account:   only what was approved for that account (`users[<id>]`); LEARNED_SCORE_OFF_LIVE=1
 *                   also takes SAGE + LOCAL_BRAIN out for every live account.
 *   Account type unreadable → treated as live.
 * Changes reach the setting only through approval requests (componentProposalService → approvalService).
 *
 * Why SAGE + LOCAL_BRAIN first: the score-component check pointed both to worse 5-day returns four
 * Saturdays running (Dec 6/12/19/26) — they learn whole-sector rules from ~130 live trades.
 */
const userDb = require('../services/userDatabaseService');

const DEFAULT_PAPER_OFF = ['SAGE', 'LOCAL_BRAIN'];
const SETTING_KEY = 'score_component_switches';
// How far the candidate loader reads below the floor when an account has switches: the largest
// single parts are ORACLE-sized (±15); this covers several parts at once.
const MAX_SWITCH_POINTS = 30;
const UNSCORED_MARKER = '[unscored]';
const _LOG_RE = /^([A-Za-z0-9_ ]+?):\s*([+-]?\d+(?:\.\d+)?)/;

const clamp = (x) => Math.max(0, Math.min(100, x));

/**
 * Points to take away from the score for this account (negative = add points).
 * off: a part that counted → remove its points. on: an unscored part's logged points → add them.
 */
function switchPoints(analysis, adj) {
    if (!analysis || !adj) return 0;
    let pts = 0;
    for (const line of (analysis.scoringLog || [])) {
        const s = String(line);
        const m = s.match(_LOG_RE);
        if (!m) continue;
        const name = m[1].trim();
        const p = parseFloat(m[2]);
        const unscored = s.includes(UNSCORED_MARKER);
        if (adj.off.has(name) && !unscored) pts += p;
        else if (adj.on.has(name) && unscored) pts -= p;
    }
    return pts;
}

/**
 * Final score for this account. The score is clamped to 0–100 before ORACLE and again after; when the
 * unclamped pre-ORACLE sum (rawAiScore) is known the change is applied to that sum, so a stock capped
 * at 100 is not wrongly lowered, and everything added after the clamp is kept.
 */
function scoreFor(analysis, adj) {
    const score = Number(analysis?.aiScore);
    if (!Number.isFinite(score)) return score;
    const pts = switchPoints(analysis, adj);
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

/** A copy with this account's score (never mutates the shared cached analysis). */
function applyTo(analysis, adj) {
    if (!analysis || !adj || typeof analysis.aiScore !== 'number') return analysis;
    const pts = switchPoints(analysis, adj);
    if (!pts) return analysis;
    const s = scoreFor(analysis, adj);
    return {
        ...analysis,
        aiScore: s,
        recommendation: recommendationFor(s),
        sharedAiScore: analysis.aiScore,
        switchPointsRemoved: pts,
        ...(Number.isFinite(Number(analysis.rawAiScore)) ? { rawAiScore: Number(analysis.rawAiScore) - pts } : {}),
    };
}

const _names = (list) => (Array.isArray(list) ? list : []).map(x => (typeof x === 'string' ? x : x?.component)).filter(Boolean);

/** Pure: the effective switches for one account. */
function resolve({ isPaper, userId, setting, env = process.env }) {
    const off = new Set();
    const on = new Set();
    const st = setting || {};
    if (isPaper) {
        const restored = new Set(st.paper?.restored || []); // a default-off part the owner approved putting back
        if (env.LEARNED_SCORE_OFF_PAPER !== '0') DEFAULT_PAPER_OFF.filter(c => !restored.has(c)).forEach(c => off.add(c));
        _names(st.paper?.off).forEach(c => off.add(c));
        _names(st.paper?.on).forEach(c => on.add(c));
    } else {
        if (env.LEARNED_SCORE_OFF_LIVE === '1') DEFAULT_PAPER_OFF.forEach(c => off.add(c));
        const u = st.users?.[String(userId)];
        _names(u?.off).forEach(c => off.add(c));
        _names(u?.on).forEach(c => on.add(c));
    }
    if (!off.size && !on.size) return null;
    return { off, on, scope: isPaper ? 'paper' : 'live' };
}

const _cache = new Map(); // userId -> { adj, at }
const CACHE_MS = 5 * 60 * 1000;

/** This account's switches, or null when it uses the shared score as is. */
async function getAdjustment(userId) {
    const hit = _cache.get(userId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.adj;
    let isPaper = false;
    try {
        const creds = await userDb.getUserAlpacaCredentials(userId);
        isPaper = creds?.isPaper === true;
    } catch { isPaper = false; }
    let setting = null;
    try { setting = await require('../services/platformSettingsService').get(SETTING_KEY); } catch { setting = null; }
    const adj = resolve({ isPaper, userId, setting });
    _cache.set(userId, { adj, at: Date.now() });
    return adj;
}

function describe(adj) {
    if (!adj) return 'shared score';
    const parts = [];
    if (adj.off.size) parts.push(`off: ${[...adj.off].join(', ')}`);
    if (adj.on.size) parts.push(`on: ${[...adj.on].join(', ')}`);
    return parts.join('; ');
}

module.exports = {
    DEFAULT_PAPER_OFF, SETTING_KEY, MAX_SWITCH_POINTS, UNSCORED_MARKER,
    switchPoints, scoreFor, applyTo, resolve, getAdjustment, describe, recommendationFor, _cache,
};
