/** 2026-11-28: news alerts must mention the company; admin chat gets each story once. */
process.env.TELEGRAM_CHAT_ID = 'ADMIN';
jest.mock('../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../src/services/telegramService', () => ({ sendTelegramMessage: jest.fn() }));
jest.mock('../src/services/stockFeedService', () => ({}));
jest.mock('../src/services/stockSignalSnapshotService', () => ({}));

const { query } = require('../src/config/database');
const { sendTelegramMessage } = require('../src/services/telegramService');
const s = require('../src/services/stockSignalTelegramScheduler');

describe('mentionsCompany', () => {
    const n = (title, summary) => ({ type: 'news', symbol: 'NVDA', title, summary });
    test('generic dividend articles tagged NVDA are rejected (11-28 Telegram noise)', () => {
        expect(s.mentionsCompany(n('The Smartest Way to Turn $5,000 Into Growing Dividend Income in 2027'), 'Nvidia Corp')).toBe(false);
        expect(s.mentionsCompany(n('This Dividend King Has Raised Its Payout 54 Straight Years.'), 'Nvidia Corp')).toBe(false);
    });
    test('real stories pass: company name, ticker, $ticker, alias', () => {
        expect(s.mentionsCompany(n('Dan Ives Calls Nvidia’s China Exposure Containable'), 'Nvidia Corp')).toBe(true);
        expect(s.mentionsCompany(n('Chip rally', 'Shares of $NVDA rose 3%'), 'Nvidia Corp')).toBe(true);
        expect(s.mentionsCompany(n('NVDA earnings preview'), null)).toBe(true);
        expect(s.mentionsCompany({ symbol: 'GOOGL', title: 'Google wins cloud deal' }, 'Alphabet Inc. Class A Common Stock')).toBe(true);
        expect(s.mentionsCompany({ symbol: 'JPM', title: 'JPMorgan raises dividend' }, 'JPMorgan Chase & Co.')).toBe(true);
    });
    test('ticker must be a whole word (V inside other words is not Visa)', () => {
        expect(s.mentionsCompany({ symbol: 'V', title: 'Very volatile week ahead' }, 'Visa Inc.')).toBe(false);
        expect(s.mentionsCompany({ symbol: 'V', title: 'V hits record as Visa volumes climb' }, 'Visa Inc.')).toBe(true);
    });
    test('unknown company name → not blocked (fail open)', () => {
        expect(s.mentionsCompany(n('Something unrelated'), null)).toBe(true);
    });
    test('companyKeyword skips legal suffixes', () => {
        expect(s.companyKeyword('Microsoft Corp')).toBe('microsoft');
        expect(s.companyKeyword('The Coca-Cola Company')).toBe('coca-cola');
    });
});

describe('admin cc de-dup', () => {
    const item = { id: 'news:1', type: 'news', symbol: 'NVDA', title: 'Nvidia story', summary: 'Nvidia' };
    let delivered;
    beforeEach(() => {
        delivered = new Set();
        sendTelegramMessage.mockImplementation(async () => ({}));
        query.mockImplementation(async (sql, params) => {
            if (/FROM users WHERE telegram_chat_id/.test(sql)) return { rows: [{ id: 'admin-user' }] };
            if (/SELECT 1\s+FROM stock_signal_telegram_events/.test(sql)) return { rowCount: delivered.has(params[0]) ? 1 : 0, rows: [] };
            if (/INSERT INTO stock_signal_telegram_events/.test(sql)) { delivered.add(params[0]); return { rows: [] }; }
            return { rows: [] };
        });
    });

    test('two accounts get the same story → admin chat receives it once', async () => {
        await s._sendItemToTelegram({ id: 'u1', telegram_chat_id: 'C1' }, item);
        await s._sendItemToTelegram({ id: 'u2', telegram_chat_id: 'C2' }, item);
        const chats = sendTelegramMessage.mock.calls.map(c => c[0]);
        expect(chats.filter(c => c === 'ADMIN')).toHaveLength(1);
        expect(chats).toEqual(expect.arrayContaining(['C1', 'C2']));
        expect(delivered.has('admin-user')).toBe(true); // admin's own feed won't resend it
    });

    test('admin already received its own copy → no cc', async () => {
        delivered.add('admin-user');
        await s._sendItemToTelegram({ id: 'u1', telegram_chat_id: 'C1' }, item);
        expect(sendTelegramMessage.mock.calls.map(c => c[0])).toEqual(['C1']);
    });
});
