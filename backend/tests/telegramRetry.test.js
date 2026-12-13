/** Alerts that never reached Telegram during an internet drop are resent (2026-12-13). */
jest.mock('axios', () => ({ post: jest.fn() }));
jest.mock('../src/services/reportArchiveService', () => ({ archiveTelegram: jest.fn() }));
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || 'test-token';
const axios = require('axios');
const tg = require('../src/services/telegramAlertService');

const netErr = code => Object.assign(new Error(`getaddrinfo ${code} api.telegram.org`), { code });

beforeEach(() => { axios.post.mockReset(); tg._retryQueue.length = 0; });
afterAll(() => tg._retryQueue.length = 0);

test('a DNS failure is queued and resent later with its original time', async () => {
    axios.post.mockRejectedValueOnce(netErr('ENOTFOUND'));
    expect(await tg.sendTelegramMessage('1', 'STOP hit on AAPL')).toBe(false);
    expect(tg._retryQueue).toHaveLength(1);

    axios.post.mockResolvedValueOnce({ data: { ok: true } });
    await tg._flushRetries(tg._retryQueue[0].failedAt + 5 * 60 * 1000);
    expect(tg._retryQueue).toHaveLength(0);
    const text = axios.post.mock.calls[1][1].text;
    expect(text).toMatch(/^\(delayed: from .* CT, internet was down\)\n/);
    expect(text).toMatch(/STOP hit on AAPL$/);
});

test('still offline: the message stays queued, in order', async () => {
    axios.post.mockRejectedValue(netErr('EAI_AGAIN'));
    await tg.sendTelegramMessage('1', 'first');
    await tg.sendTelegramMessage('1', 'second');
    await tg._flushRetries(tg._retryQueue[0].failedAt + 60 * 1000);
    expect(tg._retryQueue.map(i => i.message)).toEqual(['first', 'second']);
});

test('after 30 minutes the message is dropped, not sent stale', async () => {
    axios.post.mockRejectedValueOnce(netErr('ENOTFOUND'));
    await tg.sendTelegramMessage('1', 'old');
    axios.post.mockReset();
    await tg._flushRetries(tg._retryQueue[0].failedAt + 31 * 60 * 1000);
    expect(tg._retryQueue).toHaveLength(0);
    expect(axios.post).not.toHaveBeenCalled();
});

test('a read timeout or reset is NOT resent (Telegram may already have it)', async () => {
    axios.post.mockRejectedValueOnce(Object.assign(new Error('timeout of 8000ms exceeded'), { code: 'ECONNABORTED' }));
    await tg.sendTelegramMessage('1', 'maybe delivered');
    axios.post.mockRejectedValueOnce(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    await tg.sendTelegramMessage('1', 'maybe delivered 2');
    expect(tg._retryQueue).toHaveLength(0);
});

test('a Telegram error answer (e.g. 403 blocked) is not queued', async () => {
    axios.post.mockRejectedValueOnce(Object.assign(new Error('Request failed with status code 403'), { response: { status: 403, data: {} } }));
    await tg.sendTelegramMessage('1', 'x');
    expect(tg._retryQueue).toHaveLength(0);
});
