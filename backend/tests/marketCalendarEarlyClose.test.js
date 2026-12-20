const cal = require('../src/utils/marketCalendar');

// 2026-11-27 (day after Thanksgiving) closes at 1:00 PM ET. November is EST (UTC-5).
describe('market calendar — 1:00 PM early-close days', () => {
    test('11-27 is open at 12:59 PM ET and closed from 1:00 PM ET', () => {
        expect(cal.isMarketOpen(new Date('2026-11-27T17:59:00Z'))).toBe(true);
        expect(cal.isMarketOpen(new Date('2026-11-27T18:00:00Z'))).toBe(false);
        expect(cal.isMarketOpen(new Date('2026-11-27T20:30:00Z'))).toBe(false);
    });
    test('a normal day stays open until 4:00 PM ET', () => {
        expect(cal.isMarketOpen(new Date('2026-11-23T20:59:00Z'))).toBe(true);
        expect(cal.isMarketOpen(new Date('2026-11-23T21:00:00Z'))).toBe(false);
    });
    test('close minutes: 780 on early-close days, 960 otherwise', () => {
        expect(cal.marketCloseMinutesET(new Date('2026-11-27T15:00:00Z'))).toBe(780);
        expect(cal.marketCloseMinutesET(new Date('2026-12-24T15:00:00Z'))).toBe(780);
        expect(cal.marketCloseMinutesET(new Date('2026-11-23T15:00:00Z'))).toBe(960);
    });
    test('Thanksgiving itself is still a full holiday', () => {
        expect(cal.isMarketOpen(new Date('2026-11-26T16:00:00Z'))).toBe(false);
        expect(cal.isEarlyClose(new Date('2026-11-26T16:00:00Z'))).toBe(false);
    });
    test('early-close dates are never also listed as holidays', () => {
        for (const d of cal.NYSE_EARLY_CLOSES) expect(cal.NYSE_HOLIDAYS.has(d)).toBe(false);
    });
});

// 2027 dates added 2026-12-20 from nyse.com/markets/hours-calendars.
describe('market calendar — 2027', () => {
    test('New Year\'s Day 2027 (Fri) is closed at midday; Dec 31 2026 is a normal full day', () => {
        expect(cal.isMarketOpen(new Date('2027-01-01T16:00:00Z'))).toBe(false);
        expect(cal.isTradingHoliday(new Date('2027-01-01T16:00:00Z'))).toBe(true);
        expect(cal.isMarketOpen(new Date('2026-12-31T20:59:00Z'))).toBe(true);
    });
    test('observed holidays fall on the weekday NYSE uses', () => {
        for (const d of ['2027-06-18', '2027-07-05', '2027-12-24']) expect(cal.NYSE_HOLIDAYS.has(d)).toBe(true);
        for (const d of ['2027-06-19', '2027-07-04', '2027-12-25']) expect(cal.NYSE_HOLIDAYS.has(d)).toBe(false);
    });
    test('all 10 NYSE 2027 holidays are listed, and Nov 26 2027 closes at 1 PM', () => {
        expect([...cal.NYSE_HOLIDAYS].filter(d => d.startsWith('2027'))).toHaveLength(10);
        expect(cal.marketCloseMinutesET(new Date('2027-11-26T15:00:00Z'))).toBe(780);
    });
    test('Monday 2027-01-04 is a normal trading day', () => {
        expect(cal.isMarketOpen(new Date('2027-01-04T15:00:00Z'))).toBe(true);
    });
});
