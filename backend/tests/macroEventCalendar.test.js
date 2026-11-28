/** 2026-11-28: shared macro calendar — December dates, New York day, Blitz blackout windows. */
const cal = require('../src/utils/macroEventCalendar');

// Dec 2026 is EST (UTC−5): 9:45 AM ET = 14:45Z
const et = (date, hhmm) => { const [h, m] = hhmm.split(':').map(Number); return new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), h + 5, m)); };

test('December 2026: jobs Dec 4, Fed Dec 9, CPI Dec 10 (not Dec 9)', () => {
    expect(cal.NFP_RELEASE_DATES.has('2026-12-04')).toBe(true);
    expect(cal.FOMC_DECISION_DATES.has('2026-12-09')).toBe(true);
    expect(cal.CPI_RELEASE_DATES.has('2026-12-10')).toBe(true);
    expect(cal.CPI_RELEASE_DATES.has('2026-12-09')).toBe(false);
});

test('swing gates: Fed eve Dec 8, Fed day Dec 9; CPI "tomorrow" on Dec 9, "today" on Dec 10', () => {
    expect(cal.checkFomcWindow(et('2026-12-08', '10:00'))).toMatchObject({ isFomcEve: true, nextDate: '2026-12-09' });
    expect(cal.checkFomcWindow(et('2026-12-09', '10:00'))).toMatchObject({ isFomcDay: true });
    expect(cal.checkMacroReleaseWindow(et('2026-12-09', '10:00'))).toEqual([{ type: 'CPI', timing: 'tomorrow', date: '2026-12-10' }]);
    expect(cal.checkMacroReleaseWindow(et('2026-12-10', '10:00'))).toEqual([{ type: 'CPI', timing: 'today', date: '2026-12-10' }]);
    expect(cal.checkMacroReleaseWindow(et('2026-12-04', '10:00'))).toEqual([{ type: 'NFP', timing: 'today', date: '2026-12-04' }]);
});

test('New York date, not UTC: 7:30 PM ET Dec 3 is still Dec 3 (jobs report is "tomorrow")', () => {
    // 7:30 PM EST = 00:30Z on Dec 4 — the old toISOString() key read this as Dec 4
    expect(cal.etDateKey(et('2026-12-03', '19:30'))).toBe('2026-12-03');
    expect(cal.checkMacroReleaseWindow(et('2026-12-03', '19:30'))).toEqual([{ type: 'NFP', timing: 'tomorrow', date: '2026-12-04' }]);
});

test('Blitz blackout windows', () => {
    expect(cal.blitzEventBlackout(et('2026-12-04', '09:45')).blocked).toBe(true);   // jobs-report open
    expect(cal.blitzEventBlackout(et('2026-12-04', '10:00')).blocked).toBe(false);  // window over
    expect(cal.blitzEventBlackout(et('2026-12-09', '13:55')).blocked).toBe(true);   // just before Fed
    expect(cal.blitzEventBlackout(et('2026-12-09', '14:45')).blocked).toBe(true);   // press conference
    expect(cal.blitzEventBlackout(et('2026-12-09', '15:00')).blocked).toBe(false);
    expect(cal.blitzEventBlackout(et('2026-12-09', '09:45')).blocked).toBe(false);  // Fed day morning OK
    expect(cal.blitzEventBlackout(et('2026-12-10', '09:35')).reason).toMatch(/CPI/);
    expect(cal.blitzEventBlackout(et('2026-12-07', '09:45')).blocked).toBe(false);  // ordinary day
});
