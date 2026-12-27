/**
 * Turns the weekly score-component check into approval requests (2026-12-27, owner-approved).
 *
 * The Saturday check (scoreComponentValidationService) measures, for every part of the AI score,
 * whether stocks it boosted beat the other stocks scanned the same day over the next 5 trading days.
 * Until now it was report-only and its findings sat unread for weeks. This service reads the last
 * four weekly runs and, when a finding is steady, files an approval request for the owner:
 *
 *   A scored part that HURTS  (t ≤ −2, negative in both halves) in the latest run and ≥3 of the last 4
 *       → step 1: switch it off for PAPER accounts
 *       → step 2: after ≥28 days off on paper and still hurting, switch it off for the owner's LIVE account
 *   An unscored part that HELPS (t ≥ +2, positive in both halves), same rule → switch it on, same two steps
 *   A switched part whose effect has reversed in the last 2 runs → propose putting it back (restore)
 *
 * Nothing changes without approval. Other people's live accounts are never proposed to (the owner relays,
 * they decide). A request the owner rejected is not filed again for 8 weeks.
 * Switches only change how an account judges the shared score (utils/scoreComponentSwitch); every part
 * keeps running and logging, so this check keeps measuring all of them.
 */
const { query } = require('../config/database');
const { logger } = require('../utils/logger');
const scoreSwitch = require('../utils/scoreComponentSwitch');

const RUNS_NEEDED = 3;          // a finding must hold in this many of the last WINDOW runs…
const WINDOW = 4;
const MIN_ROWS = 2000;          // ignore thin runs (same floor as the check itself)
const PAPER_DAYS_BEFORE_LIVE = 28;
const REJECT_QUIET_DAYS = 56;
const FLAG_T = 2;
// SAGE + LOCAL_BRAIN were switched off on paper by default when this was built.
const DEFAULT_PAPER_SINCE = '2026-12-28';

const hurts = c => c && !c.unscored && c.t <= -FLAG_T && c.diffOlder < 0 && c.diffNewer < 0;
const helps = c => c && c.unscored && c.t >= FLAG_T && c.diffOlder > 0 && c.diffNewer > 0;

/** Last WINDOW weekly runs, newest first (runs < 4 days apart count once — e.g. a Sat + Sun rerun). */
async function loadRuns() {
    const r = await query(`SELECT id, run_at, rows_used, results FROM score_component_validation
                           WHERE rows_used >= $1 ORDER BY id DESC LIMIT 12`, [MIN_ROWS]);
    const out = [];
    for (const row of r.rows) {
        const at = new Date(row.run_at).getTime();
        if (out.length && Math.abs(out[out.length - 1].at - at) < 4 * 86400000) continue;
        const comps = row.results?.components || [];
        out.push({ at, date: new Date(row.run_at).toISOString().slice(0, 10), byName: Object.fromEntries(comps.map(c => [c.component, c])) });
        if (out.length >= WINDOW) break;
    }
    return out;
}

function _since(list, name) {
    const hit = (list || []).find(x => (typeof x === 'string' ? x : x?.component) === name);
    return hit ? (typeof hit === 'string' ? null : hit.since || null) : undefined;
}

/** Current state of one part for paper and for the owner's live account. */
function stateOf(name, setting, ownerId, env = process.env) {
    const st = setting || {};
    const restored = (st.paper?.restored || []).includes(name);
    let paperOffSince = _since(st.paper?.off, name);
    if (paperOffSince === undefined && !restored && env.LEARNED_SCORE_OFF_PAPER !== '0'
        && scoreSwitch.DEFAULT_PAPER_OFF.includes(name)) paperOffSince = DEFAULT_PAPER_SINCE;
    const u = st.users?.[String(ownerId)] || {};
    return {
        paperOff: paperOffSince !== undefined, paperOffSince,
        paperOn: _since(st.paper?.on, name) !== undefined, paperOnSince: _since(st.paper?.on, name),
        liveOff: _since(u.off, name) !== undefined || (env.LEARNED_SCORE_OFF_LIVE === '1' && scoreSwitch.DEFAULT_PAPER_OFF.includes(name)),
        liveOn: _since(u.on, name) !== undefined,
    };
}

const _daysSince = (d, now) => (d ? (now - new Date(d + 'T00:00:00Z').getTime()) / 86400000 : 0);

/**
 * Pure: proposals from the runs (newest first) and the current setting.
 * Each: { component, action: 'off'|'on'|'restore', scope: 'paper'|'live', evidence: [{date, diff, t}] }
 */
function propose(runs, setting, ownerId, now = Date.now(), env = process.env) {
    if (runs.length < RUNS_NEEDED) return [];
    const latest = runs[0].byName;
    const out = [];
    const evidence = name => runs.map(r => r.byName[name] ? { date: r.date, diff: r.byName[name].diff, t: r.byName[name].t } : { date: r.date, diff: null, t: null });
    for (const name of Object.keys(latest)) {
        const s = stateOf(name, setting, ownerId, env);
        const count = fn => runs.filter(r => fn(r.byName[name])).length;
        const ev = evidence(name);

        if (hurts(latest[name]) && count(hurts) >= RUNS_NEEDED) {
            if (!s.paperOff) out.push({ component: name, action: 'off', scope: 'paper', evidence: ev });
            else if (!s.liveOff && _daysSince(s.paperOffSince, now) >= PAPER_DAYS_BEFORE_LIVE) out.push({ component: name, action: 'off', scope: 'live', evidence: ev });
            continue;
        }
        if (helps(latest[name]) && count(helps) >= RUNS_NEEDED) {
            if (!s.paperOn) out.push({ component: name, action: 'on', scope: 'paper', evidence: ev });
            else if (!s.liveOn && _daysSince(s.paperOnSince, now) >= PAPER_DAYS_BEFORE_LIVE) out.push({ component: name, action: 'on', scope: 'live', evidence: ev });
            continue;
        }
        // Reversal: the last two runs no longer agree with the switch.
        const last2 = runs.slice(0, 2).map(r => r.byName[name]).filter(Boolean);
        if (last2.length === 2) {
            const nowHelps = last2.every(c => c.diff > 0);
            const nowHurts = last2.every(c => c.diff < 0);
            if (s.paperOff && nowHelps) out.push({ component: name, action: 'restore', scope: 'paper', evidence: ev });
            if (s.liveOff && nowHelps && !(env.LEARNED_SCORE_OFF_LIVE === '1' && scoreSwitch.DEFAULT_PAPER_OFF.includes(name))) out.push({ component: name, action: 'restore', scope: 'live', evidence: ev });
            if (s.paperOn && nowHurts) out.push({ component: name, action: 'restore', scope: 'paper', evidence: ev });
            if (s.liveOn && nowHurts) out.push({ component: name, action: 'restore', scope: 'live', evidence: ev });
        }
    }
    return out;
}

function requestText(p, accountName) {
    const ev = p.evidence.filter(e => e.diff != null)
        .map(e => `${e.date}: ${e.diff >= 0 ? '+' : ''}${e.diff}% (t ${e.t})`).join('; ');
    const who = p.scope === 'paper' ? 'all paper accounts' : `your live account (${accountName})`;
    let title, what;
    if (p.action === 'off') {
        title = `Switch off score part ${p.component} for ${p.scope === 'paper' ? 'paper' : 'live'}`;
        what = `${p.component} has pointed to WORSE stocks in at least ${RUNS_NEEDED} of the last ${WINDOW} weekly checks, in both halves of each period.`;
    } else if (p.action === 'on') {
        title = `Count score part ${p.component} again for ${p.scope === 'paper' ? 'paper' : 'live'}`;
        what = `${p.component} is not counted in the score, but stocks it flagged did BETTER in at least ${RUNS_NEEDED} of the last ${WINDOW} weekly checks, in both halves of each period.`;
    } else {
        title = `Undo the ${p.component} switch for ${p.scope === 'paper' ? 'paper' : 'live'}`;
        what = `The last two weekly checks no longer support the ${p.component} switch, so it should go back to normal.`;
    }
    const step = p.scope === 'live'
        ? `It has already run this way on paper for ${PAPER_DAYS_BEFORE_LIVE}+ days.`
        : 'Paper first; your live account is unchanged.';
    const body = `${what}\nExcess 5-day return of stocks it boosted vs the rest (newest first): ${ev}.\n` +
        `Approving changes how ${who} judge the shared score. The part keeps running and being measured; ` +
        `if the evidence reverses, an undo request will follow. ${step}\n` +
        'Caution: overlapping 5-day samples make t look stronger than it is; this is not a guarantee of better results.';
    return { title, message: body };
}

async function _owner() {
    const r = await query(`SELECT id, username, alpaca_paper FROM users WHERE is_admin = true AND is_active = true ORDER BY created_at LIMIT 1`);
    return r.rows[0] || null;
}

async function _recentlyRejected(userId, key) {
    const r = await query(`SELECT 1 FROM approval_requests WHERE user_id = $1 AND kind = 'score_component' AND request_key = $2
                           AND status = 'rejected' AND decided_at > NOW() - ($3::int * INTERVAL '1 day') LIMIT 1`,
        [String(userId), key, REJECT_QUIET_DAYS]);
    return r.rows.length > 0;
}

/** Saturday, after the check: file requests for steady findings. Returns what was filed. */
async function runWeekly({ dryRun = false } = {}) {
    const owner = await _owner();
    if (!owner) { logger.warn('[ComponentProposals] No admin account — nothing filed'); return []; }
    const runs = await loadRuns();
    const setting = await require('./platformSettingsService').get(scoreSwitch.SETTING_KEY);
    let proposals = propose(runs, setting, owner.id);
    if (owner.alpaca_paper) proposals = proposals.filter(p => p.scope === 'paper'); // owner has no live account to propose for
    const filed = [];
    for (const p of proposals) {
        const key = `${p.scope}:${p.action}:${p.component}`;
        if (await _recentlyRejected(owner.id, key)) continue;
        const { title, message } = requestText(p, owner.username);
        if (dryRun) { filed.push({ key, title, message }); continue; }
        const { created } = await require('./approvalService').createRequest({
            userId: owner.id, kind: 'score_component', key, title, message,
            payload: { component: p.component, action: p.action, scope: p.scope, ...(p.scope === 'live' ? { userId: owner.id } : {}) },
        });
        filed.push({ key, title, created });
    }
    logger.info('[ComponentProposals] Weekly proposals', { runs: runs.map(r => r.date), filed: filed.map(f => f.key) });
    return filed;
}

/** Apply an approved switch (approvalService kind score_component). Returns the text shown to the owner. */
async function applySwitch(payload, source) {
    const { component, action, scope } = payload || {};
    if (!component || !['off', 'on', 'restore'].includes(action) || !['paper', 'live'].includes(scope)) {
        throw new Error('Bad score_component payload');
    }
    if (scope === 'live' && !payload.userId) throw new Error('Live switch needs userId');
    const ps = require('./platformSettingsService');
    const cur = JSON.parse(JSON.stringify((await ps.get(scoreSwitch.SETTING_KEY)) || {}));
    cur.paper = cur.paper || { off: [], on: [] };
    cur.users = cur.users || {};
    const bucket = scope === 'paper' ? cur.paper : (cur.users[String(payload.userId)] = cur.users[String(payload.userId)] || { off: [], on: [] });
    const strip = list => (list || []).filter(x => (typeof x === 'string' ? x : x?.component) !== component);
    bucket.off = strip(bucket.off);
    bucket.on = strip(bucket.on);
    const today = new Date().toISOString().slice(0, 10);
    if (action === 'off') bucket.off.push({ component, since: today });
    if (action === 'on') bucket.on.push({ component, since: today });
    if (scope === 'paper') {
        // A default-off part (SAGE / LOCAL_BRAIN) can only be undone by remembering it was restored.
        cur.paper.restored = (cur.paper.restored || []).filter(c => c !== component);
        if (action === 'restore' && scoreSwitch.DEFAULT_PAPER_OFF.includes(component)) cur.paper.restored.push(component);
    }
    await ps.set(scoreSwitch.SETTING_KEY, cur, source);
    scoreSwitch._cache.clear();
    const who = scope === 'paper' ? 'Paper accounts' : 'Your live account';
    const verb = action === 'off' ? `now judge stocks without ${component}'s points`
        : action === 'on' ? `now count ${component}'s points again`
        : `are back to the normal score for ${component}`;
    return `${who} ${verb}. Applies within about 5 minutes; ${component} is still measured every Saturday.`;
}

module.exports = { loadRuns, propose, stateOf, requestText, runWeekly, applySwitch, hurts, helps, DEFAULT_PAPER_SINCE };
