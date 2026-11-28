/**
 * Scheduled macro events: Fed decisions, CPI, jobs report (NFP).
 * Shared by the swing bot (minBuyScore raised on/before event days) and Blitz (no new entries in
 * the minutes around an event). Moved here from enhancedAITradingBot.js on 2026-11-28, with two fixes:
 *   - December CPI is Thu Dec 10, 2026 (was listed as Dec 9).
 *   - "today" is the New York date. It used toISOString() (UTC), which rolls to tomorrow after
 *     7 PM ET (8 PM in summer), so extended-hours sessions read the wrong day.
 * Update each January. Sources: federalreserve.gov/monetarypolicy/fomccalendars.htm,
 * bls.gov/schedule/news_release/cpi.htm, bls.gov/schedule/news_release/empsit.htm.
 */

// Fed decision days — the second day of each 2-day meeting, statement at 2:00 PM ET.
const FOMC_DECISION_DATES = new Set([
    // 2025
    '2025-01-29', '2025-03-19', '2025-05-07', '2025-06-18',
    '2025-07-30', '2025-09-17', '2025-10-29', '2025-12-10',
    // 2026
    '2026-01-28', '2026-03-18', '2026-04-29', '2026-06-17',
    '2026-07-29', '2026-09-16', '2026-10-28', '2026-12-09',
]);

// CPI — 8:30 AM ET.
const CPI_RELEASE_DATES = new Set([
    // 2025
    '2025-01-15', '2025-02-12', '2025-03-12', '2025-04-10',
    '2025-05-13', '2025-06-11', '2025-07-15', '2025-08-12',
    '2025-09-10', '2025-10-15', '2025-11-13', '2025-12-10',
    // 2026
    '2026-01-14', '2026-02-11', '2026-03-11', '2026-04-09',
    '2026-05-13', '2026-06-10', '2026-07-14', '2026-08-12',
    '2026-09-09', '2026-10-14', '2026-11-12', '2026-12-10',
]);

// Jobs report (Employment Situation) — 8:30 AM ET.
const NFP_RELEASE_DATES = new Set([
    // 2025
    '2025-01-10', '2025-02-07', '2025-03-07', '2025-04-04',
    '2025-05-02', '2025-06-06', '2025-07-03', '2025-08-01',
    '2025-09-05', '2025-10-03', '2025-11-07', '2025-12-05',
    // 2026
    '2026-01-09', '2026-02-06', '2026-03-06', '2026-04-03',
    '2026-05-01', '2026-06-05', '2026-07-02', '2026-08-07',
    '2026-09-04', '2026-10-02', '2026-11-06', '2026-12-04',
]);

const ET = 'America/New_York';

/** YYYY-MM-DD in New York. */
function etDateKey(d = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: ET }).format(d);
}

/** Next calendar day of a YYYY-MM-DD key. */
function nextDayKey(key) {
    const d = new Date(`${key}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
}

function etMinutes(d = new Date()) {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: ET, hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(d);
    return (parseInt(p.find(x => x.type === 'hour').value, 10) % 24) * 60 + parseInt(p.find(x => x.type === 'minute').value, 10);
}

/** Fed decision day or the eve of one. */
function checkFomcWindow(now = new Date()) {
    const todayKey = etDateKey(now);
    const tomorrowKey = nextDayKey(todayKey);
    if (FOMC_DECISION_DATES.has(todayKey)) return { isFomcDay: true, isFomcEve: false, date: todayKey };
    if (FOMC_DECISION_DATES.has(tomorrowKey)) return { isFomcDay: false, isFomcEve: true, nextDate: tomorrowKey };
    return { isFomcDay: false, isFomcEve: false };
}

/** CPI / NFP events today or tomorrow → [{ type, timing: 'today'|'tomorrow', date }]. */
function checkMacroReleaseWindow(now = new Date()) {
    const todayKey = etDateKey(now);
    const tomorrowKey = nextDayKey(todayKey);
    const events = [];
    if (CPI_RELEASE_DATES.has(todayKey))    events.push({ type: 'CPI', timing: 'today',    date: todayKey });
    if (NFP_RELEASE_DATES.has(todayKey))    events.push({ type: 'NFP', timing: 'today',    date: todayKey });
    if (CPI_RELEASE_DATES.has(tomorrowKey)) events.push({ type: 'CPI', timing: 'tomorrow', date: tomorrowKey });
    if (NFP_RELEASE_DATES.has(tomorrowKey)) events.push({ type: 'NFP', timing: 'tomorrow', date: tomorrowKey });
    return events;
}

// Blitz blackout windows (ET minutes). 8:30 AM releases hit before the open, so the opening
// 30 minutes absorb them; the Fed statement lands at 2:00 PM with the press conference at 2:30.
const RELEASE_OPEN_BLACKOUT = [9 * 60 + 30, 10 * 60];   // 9:30–10:00 on CPI / jobs days
const FOMC_BLACKOUT         = [13 * 60 + 30, 15 * 60];  // 1:30–3:00 on Fed decision days

/** Should Blitz skip NEW entries right now? → { blocked, reason }. Exits are never affected. */
function blitzEventBlackout(now = new Date()) {
    const key = etDateKey(now);
    const m = etMinutes(now);
    const inside = ([a, b]) => m >= a && m < b;
    if (FOMC_DECISION_DATES.has(key) && inside(FOMC_BLACKOUT)) {
        return { blocked: true, reason: 'Fed decision (2:00 PM ET) — no new entries 1:30–3:00 PM ET' };
    }
    const rel = [CPI_RELEASE_DATES.has(key) && 'CPI', NFP_RELEASE_DATES.has(key) && 'jobs report'].filter(Boolean);
    if (rel.length && inside(RELEASE_OPEN_BLACKOUT)) {
        return { blocked: true, reason: `${rel.join(' + ')} day — no new entries 9:30–10:00 AM ET` };
    }
    return { blocked: false, reason: null };
}

module.exports = {
    FOMC_DECISION_DATES, CPI_RELEASE_DATES, NFP_RELEASE_DATES,
    etDateKey, checkFomcWindow, checkMacroReleaseWindow, blitzEventBlackout,
};
