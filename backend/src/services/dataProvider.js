/**
 * Data Provider Abstraction Layer
 * ================================
 * Switch between data sources by changing DATA_PROVIDER in .env:
 *
 *   DATA_PROVIDER=yahoo    — Yahoo Finance (free, works now, ~15 min delay on some feeds)
 *   DATA_PROVIDER=alpaca   — Alpaca Markets (real-time, requires ALPACA_KEY_ID + ALPACA_SECRET_KEY)
 *   DATA_PROVIDER=polygon  — Polygon.io (real-time + options, requires POLYGON_API_KEY)
 *
 * All callers use this module — never import yahoo-finance2 or Alpaca directly.
 * When you subscribe to a paid provider, set DATA_PROVIDER in .env and restart.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { logger } = require('../utils/logger');

const PROVIDER = (process.env.DATA_PROVIDER || 'yahoo').toLowerCase();

logger.info(`[DataProvider] Using provider: ${PROVIDER.toUpperCase()}`);

// ─── YAHOO FINANCE PROVIDER ──────────────────────────────────────────────────
const yahooProvider = (() => {
    const YahooFinance = require('yahoo-finance2').default;
    const yf = new YahooFinance();

    // Use the unpatched originals stored by bootstrapRuntime so yahooProvider never
    // routes back through the dataProvider patch (prevents infinite recursion when
    // Alpaca falls back to Yahoo while the patch routes Yahoo → Alpaca → Yahoo → …).
    function _chart(symbol, opts) {
        const fn = yf._originalChart || yf.chart;
        return fn.call(yf, symbol, opts);
    }
    function _quote(symbol) {
        const fn = yf._originalQuote || yf.quote;
        return fn.call(yf, symbol);
    }

    // ── Circuit breaker for sustained Yahoo outages ─────────────────────────
    // Confirmed 2026-08-18/2026-08-20: when Yahoo hard-blocks this IP (not a
    // normal per-minute rate limit — persists for hours, unaffected by the
    // shared throttle in bootstrapRuntime.js), every _withRetry call still
    // burns its full 3s+8s retry budget before giving up. With 11+ positions
    // needing Yahoo fallback in one trading cycle, that adds up past the
    // scheduler's 4-minute per-user timeout, taking the WHOLE cycle down
    // instead of just degrading Yahoo-sourced fields (paper account: 100% of
    // cycles timed out for over 30h straight). Once enough consecutive
    // rate-limit/network failures are seen, stop attempting Yahoo entirely
    // for a cooldown window — callers fail fast instead of hanging, and the
    // rest of the cycle (Alpaca-sourced data, etc.) keeps moving. The next
    // call after cooldown is a live probe: success fully closes the circuit,
    // failure re-trips it for another cooldown (no special-casing needed —
    // falls out of the normal failure-counting below).
    //
    // 2026-09-29: split into two independent breakers before turning the options
    // bot on for a live account. getQuote/getBars/searchSymbols (the general
    // breaker) are what the swing bot and nightly scan depend on every cycle —
    // getOptionsChain (options bot: a 10-symbol prewarm twice a day, market-hour
    // scans that mostly read from the DB cache) got its own breaker so a burst of
    // options-chain rate-limit failures can never fail-fast the swing bot's or
    // nightly scan's Yahoo fallback, and vice versa. The options breaker also
    // uses a longer cooldown: the options bot's Yahoo cadence is sparse enough
    // that fast recovery doesn't matter, so backing off longer is both harmless
    // to it and kinder to Yahoo while it's already rate-limiting.
    function _isRateLimitOrNetworkError(err) {
        const msg = String(err.message || '');
        const is429    = msg.includes('429') || err.status === 429 || err.statusCode === 429;
        const isNetwork = /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|timeout/i.test(msg);
        return is429 || isNetwork;
    }
    function _createCircuitBreaker(label, { failureThreshold, cooldownMs }) {
        let consecutiveFailures = 0;
        let openUntil = 0;
        return {
            isOpen() {
                return Date.now() < openUntil;
            },
            recordSuccess() {
                if (consecutiveFailures > 0 || openUntil > 0) {
                    logger.info(`[DataProvider:Yahoo:${label}] Circuit breaker CLOSED — call succeeded`);
                }
                consecutiveFailures = 0;
                openUntil = 0;
            },
            // Only rate-limit/network failures indicate Yahoo itself is down — an
            // ordinary 404 (symbol not covered) means Yahoo is reachable and working
            // fine, just doesn't have that ticker, so it must never trip the breaker.
            recordFailure(err) {
                if (!_isRateLimitOrNetworkError(err)) return;
                consecutiveFailures++;
                if (consecutiveFailures >= failureThreshold && Date.now() >= openUntil) {
                    openUntil = Date.now() + cooldownMs;
                    logger.warn(`[DataProvider:Yahoo:${label}] Circuit breaker OPEN — ${consecutiveFailures} consecutive rate-limit/network failures, pausing ${label} Yahoo calls for ${cooldownMs / 1000}s`);
                }
            }
        };
    }

    const _generalBreaker = _createCircuitBreaker('general', {
        failureThreshold: 5,      // consecutive failures to trip
        cooldownMs: 60000         // fail-fast window once tripped
    });
    const _optionsBreaker = _createCircuitBreaker('options', {
        failureThreshold: 5,
        cooldownMs: 5 * 60000     // longer: options bot's cadence is sparse, no cost to a gentler backoff
    });

    // Retry helper: re-attempts fn() up to maxAttempts times when Yahoo returns 429.
    // Delays: 3 s then 8 s — Yahoo's crumb rate-limit window is ~10 s.
    async function _withRetry(fn, symbol, breaker = _generalBreaker) {
        if (breaker.isOpen()) {
            throw new Error(`Yahoo circuit breaker open (sustained failures) — skipping ${symbol}`);
        }
        const delays = [3000, 8000];
        for (let i = 0; i <= delays.length; i++) {
            try {
                const result = await fn();
                breaker.recordSuccess();
                return result;
            } catch (err) {
                const is429 = String(err.message || '').includes('429') || err.status === 429 || err.statusCode === 429;
                if (is429 && i < delays.length) {
                    logger.debug(`[DataProvider:Yahoo] 429 on ${symbol}, retry ${i + 1} in ${delays[i] / 1000}s`);
                    await new Promise(r => setTimeout(r, delays[i]));
                } else {
                    breaker.recordFailure(err);
                    throw err;
                }
            }
        }
    }

    /**
     * Get OHLCV bars for a symbol
     * @param {string} symbol
     * @param {string} interval  '1d' | '1wk' | '1mo' | '5m' | '1m'
     * @param {number} lookbackDays
     * @returns {Promise<Array<{time,open,high,low,close,volume}>>}
     */
    async function getBars(symbol, interval = '1d', lookbackDays = 90) {
        const period1 = new Date(Date.now() - lookbackDays * 86400000)
            .toISOString().split('T')[0];
        const period2 = new Date().toISOString().split('T')[0];
        const result = await _withRetry(() => _chart(symbol, { period1, period2, interval }), symbol);
        return (result.quotes || [])
            .filter(q => q.close != null)
            .map(q => ({
                time:   new Date(q.date).toISOString(),
                open:   q.open,
                high:   q.high,
                low:    q.low,
                close:  q.close,
                volume: q.volume || 0
            }));
    }

    /**
     * Get latest quote for a symbol
     * @param {string} symbol
     * @returns {Promise<{symbol,price,change,changePercent,volume,marketCap,high52w,low52w}>}
     */
    async function getQuote(symbol) {
        const q = await _withRetry(() => _quote(symbol), symbol);
        return {
            symbol,
            price:         q.regularMarketPrice,
            open:          q.regularMarketOpen || null,  // today's opening price for intraday direction filter
            change:        q.regularMarketChange || 0,
            changePercent: q.regularMarketChangePercent || 0,
            volume:        q.regularMarketVolume || 0,
            avgVolume:     q.averageDailyVolume10Day || q.regularMarketVolume || 0,
            marketCap:     q.marketCap || 0,
            high52w:       q.fiftyTwoWeekHigh || q.regularMarketPrice,
            low52w:        q.fiftyTwoWeekLow  || q.regularMarketPrice,
            sector:        q.sector || null,
            exchange:      q.exchange || null,
            _fetchedAt:    Date.now()
        };
    }

    /**
     * Search for symbols by query string
     */
    async function searchSymbols(query) {
        const results = await yf.search(query);
        return (results?.quotes || [])
            .filter(q => q.symbol && /^[A-Z.]+$/.test(q.symbol) && !q.symbol.includes('='))
            .slice(0, 15)
            .map(q => ({
                symbol:   q.symbol,
                name:     q.shortname || q.longname || q.symbol,
                type:     q.quoteType || 'EQUITY',
                exchange: q.exchange || ''
            }));
    }

    /**
     * Get options chain (basic — Yahoo has limited Greeks)
     * Routed through the isolated options circuit breaker (see above) — never
     * touches the general breaker that getQuote/getBars/searchSymbols rely on.
     */
    async function getOptionsChain(symbol) {
        try {
            return await _withRetry(() => yf.options(symbol), symbol, _optionsBreaker);
        } catch (e) {
            logger.warn(`[DataProvider:Yahoo] Options unavailable for ${symbol}`, { error: e.message });
            return null;
        }
    }

    return { getBars, getQuote, searchSymbols, getOptionsChain, name: 'Yahoo Finance' };
})();

// ─── YAHOO-ONLY SYMBOLS ──────────────────────────────────────────────────────
// Symbols that must bypass Alpaca IEX (IEX only carries individual stocks, not all ETFs).
// These route to Polygon directly (which covers all US-listed ETFs on Starter plan).
// Sector ETFs were previously Yahoo-only but Polygon/Alpaca cover them — removing Yahoo
// dependency eliminates the 429 bursts during market-open/nightly scan startup.
// Only truly un-fetchable symbols stay here (none currently).
const YAHOO_ONLY_SYMBOLS = new Set([
    // Intentionally empty — all ETFs now served by Polygon/Alpaca IEX.
    // International ETFs (EEM, EFA) fall back from Alpaca → Polygon automatically.
]);

// ─── ALPACA PROVIDER ─────────────────────────────────────────────────────────
const alpacaProvider = (() => {
    // Lazy-load so app doesn't crash if Alpaca SDK not installed or keys missing
    let alpaca = null;

    function getClient() {
        if (alpaca) return alpaca;
        if (!process.env.ALPACA_KEY_ID || !process.env.ALPACA_SECRET_KEY) {
            throw new Error(
                'Alpaca keys not configured. Set ALPACA_KEY_ID and ALPACA_SECRET_KEY in .env'
            );
        }
        const Alpaca = require('@alpacahq/alpaca-trade-api');
        alpaca = new Alpaca({
            keyId:     process.env.ALPACA_KEY_ID,
            secretKey: process.env.ALPACA_SECRET_KEY,
            paper:     process.env.ALPACA_PAPER !== 'false',
            feed:      'iex'   // 'iex' = free real-time, 'sip' = full NMS (paid)
        });
        logger.info('[DataProvider:Alpaca] Client initialised', {
            paper: process.env.ALPACA_PAPER !== 'false'
        });
        return alpaca;
    }

    // In-process quote cache — prevents rate-limit 429s on burst requests
    const _quoteCache = new Map();
    const QUOTE_CACHE_TTL = 60 * 1000; // 60 seconds

    // Shared, global throttle for every Alpaca market-data call (getQuote + getBars),
    // regardless of which scheduler makes it. This module is a singleton imported by
    // every caller in the codebase (aiTradingScheduler, nightlyUniverseScanService,
    // istPipelineScheduler, trailingStopService, marketMonitorService, optionsBotScheduler,
    // etc.) — each one independently batches/throttles its OWN calls assuming it's the
    // only consumer of the Alpaca key, but none of them know about each other. When
    // enough overlap in the same few seconds the combined burst exceeds Alpaca's rate
    // limit (observed 2026-07-20: 12 different symbols 429'd within ~1-2s during a live
    // scan). A per-symbol cache alone doesn't help since it's different symbols each
    // time. This paces every call through one shared budget so bursts queue instead of
    // all firing at once and getting rejected.
    const ALPACA_RATE_LIMIT_PER_MIN = parseInt(process.env.ALPACA_RATE_LIMIT_PER_MIN || '170', 10);
    const ALPACA_MIN_INTERVAL_MS    = 60000 / Math.max(1, ALPACA_RATE_LIMIT_PER_MIN);
    let _nextAlpacaSlot = 0;
    let _lastThrottleLog = 0;
    async function _throttleAlpaca() {
        const now  = Date.now();
        const slot = Math.max(now, _nextAlpacaSlot);
        _nextAlpacaSlot = slot + ALPACA_MIN_INTERVAL_MS;
        const wait = slot - now;
        // 2026-11-03: live data gathering was ~42s/stock — log long queue waits (≤ once/30s)
        if (wait > 5000 && now - _lastThrottleLog > 30000) {
            _lastThrottleLog = now;
            logger.info('[AlpacaThrottle] Long queue wait', { waitMs: Math.round(wait), queued: Math.round(wait / ALPACA_MIN_INTERVAL_MS) });
        }
        if (wait > 0) await new Promise(r => setTimeout(r, wait));
    }

    // ── Stale-trade guard for gate-critical symbols (2026-07-06 incident) ──────────
    // Alpaca's free IEX snapshot served a stuck LatestTrade for QQQ for 6+ hours,
    // implying a price ~3% off the real (unremarkable) intraday range. Because
    // QQQGate/SPYGate use this single quote to block ALL new buys bot-wide, a stuck
    // feed for one of these symbols silently costs a full trading day of opportunity.
    // Fix: for this small set of gate-critical, highly-liquid symbols, reject a quote
    // whose LatestTrade hasn't updated in STALE_TRADE_MAX_AGE_MS during regular market
    // hours — the caller's existing Polygon fallback then takes over automatically.
    // Scoped narrowly (not all symbols) so illiquid names with genuinely sparse IEX
    // prints aren't penalized.
    const STALE_TRADE_GUARD_SYMBOLS = new Set(['QQQ', 'SPY']);
    const STALE_TRADE_MAX_AGE_MS    = 5 * 60 * 1000; // 5 minutes

    function isRegularMarketHoursET() {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hour12: false, weekday: 'short'
        }).formatToParts(new Date());
        const day    = parts.find(p => p.type === 'weekday').value;
        if (day === 'Sat' || day === 'Sun') return false;
        const hour   = parseInt(parts.find(p => p.type === 'hour').value,   10);
        const minute = parseInt(parts.find(p => p.type === 'minute').value, 10);
        const mins   = hour * 60 + minute;
        return mins >= (9 * 60 + 30) && mins < (16 * 60);
    }

    // Alpaca's equity IEX feed can't serve indices (^VIX, ^GSPC) or futures contracts
    // (ES=F, NQ=F, DX=F, CL=F, GC=F — used by globalSentimentService/ATLAS for macro
    // context every 15 min) — both guaranteed to 400 on every attempt, not a coverage
    // gap that improves over time. Skip straight to Yahoo instead of wasting a
    // throttled Alpaca call on a request that can never succeed (2026-07-20).
    function isIndexSymbol(symbol) {
        return symbol.startsWith('^') || symbol.startsWith('=') || /=F$/.test(symbol);
    }

    // ETFs not carried by Alpaca IEX free feed — skip directly to real Yahoo to avoid
    // noisy warn logs. SPY is excluded (works on IEX). QQQ is excluded (withYahooFallback
    // handles it cleanly now that yahooProvider uses the unpatched chart/quote functions).
    // (Uses module-level YAHOO_ONLY_SYMBOLS)

    function isYahooOnly(symbol) {
        return isIndexSymbol(symbol) || YAHOO_ONLY_SYMBOLS.has((symbol || '').toUpperCase());
    }

    async function getBars(symbol, interval = '1d', lookbackDays = 90) {
        // Indices/ETFs not supported by Alpaca IEX — fall back to Yahoo
        if (isYahooOnly(symbol)) return yahooProvider.getBars(symbol, interval, lookbackDays);

        await _throttleAlpaca();
        const client = getClient();
        const alpacaTimeframe = {
            '1m':  '1Min',
            '5m':  '5Min',
            '15m': '15Min',
            '1h':  '1Hour',
            '1d':  '1Day',
            '1wk': '1Week'
        }[interval] || '1Day';

        const start = new Date(Date.now() - lookbackDays * 86400000).toISOString();
        const resp = await client.getBarsV2(symbol, {
            timeframe: alpacaTimeframe,
            start,
            limit: 1000
        });

        const bars = [];
        for await (const bar of resp) {
            bars.push({
                time:   bar.Timestamp,
                open:   bar.OpenPrice,
                high:   bar.HighPrice,
                low:    bar.LowPrice,
                close:  bar.ClosePrice,
                volume: bar.Volume || 0
            });
        }
        return bars;
    }

    async function getQuote(symbol) {
        // Indices/ETFs not supported by Alpaca IEX — fall back to Yahoo
        if (isYahooOnly(symbol)) return yahooProvider.getQuote(symbol);

        // Return cached result if fresh (prevents 429 rate-limit errors on burst calls)
        const cached = _quoteCache.get(symbol);
        if (cached && Date.now() - cached.ts < QUOTE_CACHE_TTL) return cached.data;

        await _throttleAlpaca();
        const client = getClient();
        const snap = await client.getSnapshot(symbol);
        // Alpaca SDK returns PascalCase keys: LatestTrade, DailyBar, LatestQuote
        const t = snap.LatestTrade   || snap.latestTrade   || {};
        const d = snap.DailyBar      || snap.dailyBar      || {};
        const p = snap.PrevDailyBar  || snap.prevDailyBar  || {};
        const q = snap.LatestQuote   || snap.latestQuote   || {};

        const sym = (symbol || '').toUpperCase();
        if (STALE_TRADE_GUARD_SYMBOLS.has(sym) && t.Timestamp && isRegularMarketHoursET()) {
            const tradeAgeMs = Date.now() - new Date(t.Timestamp).getTime();
            if (tradeAgeMs > STALE_TRADE_MAX_AGE_MS) {
                logger.warn(`[DataProvider:Alpaca] Stale IEX trade for ${sym} during market hours — rejecting, will fall back to Polygon`, {
                    symbol: sym, tradeAgeMin: Math.round(tradeAgeMs / 60000), tradeTimestamp: t.Timestamp
                });
                throw new Error(`Stale Alpaca IEX trade for ${sym} (${Math.round(tradeAgeMs / 60000)}min old)`);
            }
        }

        const price = t.Price || d.ClosePrice || 0;
        const prevClose = p.ClosePrice || d.OpenPrice || price;
        const result = {
            symbol,
            price,
            change:        price && prevClose ? price - prevClose : 0,
            changePercent: price && prevClose ? ((price - prevClose) / prevClose) * 100 : 0,
            volume:        d.Volume   || 0,
            // Alpaca's snapshot has no real rolling-average volume field, so this reused
            // today's single DailyBar as a stand-in — which silently breaks overnight: once
            // Alpaca rolls DailyBar over to a fresh, still-forming next session (observed
            // happening well before midnight ET), that bar reads near-zero for even the most
            // liquid mega-caps (confirmed live: IBM showed avgVolume=94,999 at 11:39 PM ET,
            // versus its normal multi-million-share day). Since the nightly scan runs
            // specifically overnight, this was quietly filtering out the vast majority of
            // legitimately liquid stocks against HERMES_MIN_AVG_VOLUME every single night —
            // found 2026-08-25 debugging why the DB-driven pool (~13,000 symbols) was
            // contributing almost nothing to the qualified candidate list. Taking the max of
            // today's and the prior completed session's volume is a same-data, no-extra-calls
            // fix: a genuinely illiquid stock will be low in both, a liquid one high in at
            // least one, regardless of exactly where in Alpaca's day-rollover this call lands.
            avgVolume:     Math.max(d.Volume || 0, p.Volume || 0),
            marketCap:     0,
            high52w:       null,
            low52w:        null,
            sector:        null,
            bid:           q.BidPrice || 0,
            ask:           q.AskPrice || 0,
            _fetchedAt:    Date.now()
        };
        _quoteCache.set(symbol, { data: result, ts: Date.now() });
        return result;
    }

    async function searchSymbols(query) {
        const client = getClient();
        const assets = await client.getAssets({ status: 'active', asset_class: 'us_equity' });
        const q = query.toUpperCase();
        return assets
            .filter(a => a.symbol.startsWith(q) || a.name.toUpperCase().includes(q))
            .slice(0, 15)
            .map(a => ({
                symbol:   a.symbol,
                name:     a.name,
                type:     'EQUITY',
                exchange: a.exchange
            }));
    }

    async function getOptionsChain(symbol) {
        // Try Polygon first when key is available — one call returns all contracts
        // with real Greeks, no per-expiration Yahoo requests needed.
        // Falls back to Yahoo if Polygon returns nothing (free tier = 403, no options access).
        if (process.env.POLYGON_API_KEY) {
            const polygonResult = await polygonProvider.getOptionsChain(symbol);
            if (polygonResult && Array.isArray(polygonResult.results) && polygonResult.results.length > 0) {
                return polygonResult;
            }
            // Polygon key set but no options data (free tier) — fall through to Yahoo
            logger.info('[DataProvider:Alpaca] Polygon options unavailable (free tier?), falling back to Yahoo');
        }
        return yahooProvider.getOptionsChain(symbol);
    }

    return { getBars, getQuote, searchSymbols, getOptionsChain, name: 'Alpaca Markets' };
})();

// ─── POLYGON PROVIDER ────────────────────────────────────────────────────────
const polygonProvider = (() => {
    let axios = null;
    const BASE = 'https://api.polygon.io';

    function hasApiKey() {
        return Boolean(process.env.POLYGON_API_KEY);
    }

    function apiKey() {
        if (!hasApiKey()) {
            throw new Error('POLYGON_API_KEY not set in .env');
        }
        return process.env.POLYGON_API_KEY;
    }

    function http() {
        if (!axios) axios = require('axios');
        return axios;
    }

    async function getBars(symbol, interval = '1d', lookbackDays = 90) {
        if (!hasApiKey()) {
            logger.warn('[DataProvider:Polygon] POLYGON_API_KEY missing, falling back to Yahoo bars');
            return yahooProvider.getBars(symbol, interval, lookbackDays);
        }
        const multiplier = interval === '1d' ? 1 : interval === '1wk' ? 7 : 1;
        const timespan   = interval === '1m' ? 'minute' :
                           interval === '5m' ? 'minute' :
                           interval === '1h' ? 'hour'   :
                           interval === '1wk'? 'week'   : 'day';
        const from = new Date(Date.now() - lookbackDays * 86400000).toISOString().split('T')[0];
        const to   = new Date().toISOString().split('T')[0];

        const url = `${BASE}/v2/aggs/ticker/${symbol}/range/${multiplier}/${timespan}/${from}/${to}`;
        const resp = await http().get(url, { params: { apiKey: apiKey(), limit: 5000, adjusted: true } });

        return (resp.data.results || []).map(b => ({
            time:   new Date(b.t).toISOString(),
            open:   b.o,
            high:   b.h,
            low:    b.l,
            close:  b.c,
            volume: b.v
        }));
    }

    async function getQuote(symbol) {
        if (!hasApiKey()) {
            logger.warn('[DataProvider:Polygon] POLYGON_API_KEY missing, falling back to Yahoo quote');
            return yahooProvider.getQuote(symbol);
        }
        const url = `${BASE}/v2/snapshot/locale/us/markets/stocks/tickers/${symbol}`;
        const resp = await http().get(url, { params: { apiKey: apiKey() } });
        const t = resp.data.ticker || {};
        const d = t.day || {};
        const lq = t.lastQuote || {};
        return {
            symbol,
            price:         t.lastTrade?.p  || d.c || 0,
            change:        d.c && d.o ? d.c - d.o : 0,
            changePercent: d.c && d.o ? ((d.c - d.o) / d.o) * 100 : 0,
            volume:        d.v  || 0,
            avgVolume:     t.prevDay?.v || 0,
            marketCap:     0,
            high52w:       null,
            low52w:        null,
            bid:           lq.P || 0,
            ask:           lq.P || 0
        };
    }

    async function searchSymbols(query) {
        if (!hasApiKey()) {
            logger.warn('[DataProvider:Polygon] POLYGON_API_KEY missing, falling back to Yahoo symbol search');
            return yahooProvider.searchSymbols(query);
        }
        const url = `${BASE}/v3/reference/tickers`;
        const resp = await http().get(url, {
            params: { search: query, apiKey: apiKey(), active: true, limit: 15, market: 'stocks' }
        });
        return (resp.data.results || []).map(t => ({
            symbol:   t.ticker,
            name:     t.name,
            type:     t.type || 'CS',
            exchange: t.primary_exchange || ''
        }));
    }

    async function getOptionsChain(symbol) {
        if (!hasApiKey()) {
            logger.warn('[DataProvider:Polygon] POLYGON_API_KEY missing, falling back to Yahoo options chain');
            return yahooProvider.getOptionsChain(symbol);
        }
        try {
            const url = `${BASE}/v3/snapshot/options/${symbol}`;
            const resp = await http().get(url, {
                params: { apiKey: apiKey(), limit: 250 }
            });
            return resp.data;
        } catch (e) {
            logger.warn(`[DataProvider:Polygon] Options error for ${symbol}`, { error: e.message });
            return null;
        }
    }

    // Gainers/most-active movers — replaces yahoo-finance2's screener({scrIds:'day_gainers'|
    // 'most_actives'}) for HERMES velocity discovery. Verified live 2026-08-23. Yahoo's
    // trendingSymbols (search-buzz based) has no Polygon equivalent and stays Yahoo-only —
    // it already degrades to an empty set on failure rather than blocking discovery.
    async function getGainers(limit = 30) {
        if (!hasApiKey()) throw new Error('POLYGON_API_KEY not set — cannot fetch gainers from Polygon');
        const resp = await http().get(`${BASE}/v2/snapshot/locale/us/markets/stocks/gainers`, { params: { apiKey: apiKey() } });
        return (resp.data.tickers || []).slice(0, limit).map(t => t.ticker);
    }

    async function getMostActive(limit = 30) {
        if (!hasApiKey()) throw new Error('POLYGON_API_KEY not set — cannot fetch most-active from Polygon');
        const resp = await http().get(`${BASE}/v2/snapshot/locale/us/markets/stocks/tickers`, { params: { apiKey: apiKey() } });
        return (resp.data.tickers || [])
            .filter(t => t.day && t.day.v)
            .sort((a, b) => b.day.v - a.day.v)
            .slice(0, limit)
            .map(t => t.ticker);
    }

    // Fundamentals — replaces yahoo-finance2's quoteSummary() for the fields Polygon's
    // Stocks Starter plan actually covers (verified live 2026-08-22): ticker details
    // (market cap/sector), financials (income statement → EPS/margins/ROE), dividends.
    // NOT covered on this plan: earnings calendar dates, analyst estimates/PEG, short
    // interest — those callers (getDaysToEarnings, getShortInterestData) stay on Yahoo,
    // which already degrades safely to null rather than blocking a decision.
    async function getFundamentals(symbol) {
        if (!hasApiKey()) {
            throw new Error('POLYGON_API_KEY not set — cannot fetch fundamentals from Polygon');
        }
        const key = apiKey();

        const [detailsResp, ttmResp, annualResp, divResp] = await Promise.all([
            http().get(`${BASE}/v3/reference/tickers/${symbol}`, { params: { apiKey: key } })
                .catch(() => null),
            http().get(`${BASE}/vX/reference/financials`, { params: { ticker: symbol, timeframe: 'ttm', limit: 1, apiKey: key } })
                .catch(() => null),
            http().get(`${BASE}/vX/reference/financials`, { params: { ticker: symbol, timeframe: 'annual', limit: 2, apiKey: key } })
                .catch(() => null),
            http().get(`${BASE}/v3/reference/dividends`, { params: { ticker: symbol, limit: 4, apiKey: key } })
                .catch(() => null),
        ]);

        const details = detailsResp?.data?.results || {};
        const ttmInc  = ttmResp?.data?.results?.[0]?.financials?.income_statement || {};
        const ttmBal  = ttmResp?.data?.results?.[0]?.financials?.balance_sheet || {};
        const annuals = annualResp?.data?.results || [];

        const revenues     = ttmInc.revenues?.value ?? null;
        const grossProfit  = ttmInc.gross_profit?.value ?? null;
        const netIncome    = ttmInc.net_income_loss?.value ?? null;
        const equity       = ttmBal.equity_attributable_to_parent?.value ?? ttmBal.equity?.value ?? null;
        const eps          = ttmInc.basic_earnings_per_share?.value ?? ttmInc.diluted_earnings_per_share?.value ?? null;

        // Revenue growth from the two most recent annual filings (YoY), when both present.
        let revenueGrowth = null;
        let earningsGrowth = null;
        if (annuals.length >= 2) {
            const curInc  = annuals[0]?.financials?.income_statement || {};
            const prevInc = annuals[1]?.financials?.income_statement || {};
            const curRev  = curInc.revenues?.value;
            const prevRev = prevInc.revenues?.value;
            if (curRev && prevRev) revenueGrowth = ((curRev - prevRev) / prevRev) * 100;
            const curNI   = curInc.net_income_loss?.value;
            const prevNI  = prevInc.net_income_loss?.value;
            if (curNI != null && prevNI) earningsGrowth = ((curNI - prevNI) / Math.abs(prevNI)) * 100;
        }

        // Trailing 12mo dividend rate from up to 4 most recent declared dividends.
        const dividends = divResp?.data?.results || [];
        const dividendRate = dividends.length
            ? dividends.reduce((sum, d) => sum + (d.cash_amount || 0), 0) * (4 / Math.max(1, Math.min(4, dividends.length)))
            : null;

        return {
            symbol,
            name:        details.name || symbol,
            sector:      details.sic_description || null,
            industry:    details.sic_description || null,
            exchange:    details.primary_exchange || null,
            marketCap:   details.market_cap || null,
            eps,
            revenueGrowth,
            earningsGrowth,
            profitMargin: (netIncome != null && revenues) ? (netIncome / revenues) * 100 : null,
            grossMargin:  (grossProfit != null && revenues) ? (grossProfit / revenues) * 100 : null,
            returnOnEquity: (netIncome != null && equity) ? (netIncome / equity) * 100 : null,
            dividendRate,
            // PEG / analyst estimates are not available on this Polygon plan — leave null
            // rather than guessing; fundamentalsService falls back to the static-defaults
            // note only when nothing at all could be sourced.
            pegRatio: null
        };
    }

    return { getBars, getQuote, searchSymbols, getOptionsChain, getFundamentals, getGainers, getMostActive, name: 'Polygon.io' };
})();

// ─── ACTIVE PROVIDER SELECTION ───────────────────────────────────────────────
const PROVIDERS = { yahoo: yahooProvider, alpaca: alpacaProvider, polygon: polygonProvider };
const activeProvider = PROVIDERS[PROVIDER] || yahooProvider;

if (!PROVIDERS[PROVIDER]) {
    logger.warn(`[DataProvider] Unknown provider '${PROVIDER}', falling back to Yahoo Finance`);
}

// ─── INDEX SYMBOL CACHE ──────────────────────────────────────────────────────
// ^VIX etc. are fetched by multiple services concurrently.
// Cache for 15 minutes — matches ATLAS TTL and prevents any source from being
// hammered across parallel bot cycles and nightly scan batches.
const _indexQuoteCache = new Map(); // symbol → { data, ts }
const INDEX_QUOTE_TTL  = 15 * 60 * 1000; // 15 minutes (was 5 min — enough for ^VIX accuracy)

// ── VIX source 1: CBOE free delayed endpoint ─────────────────────────────────
// CBOE is the creator and authoritative source for VIX. Their CDN returns the
// current index value for free with no API key and no rate limit concerns.
async function _getVixFromCBOE() {
    const axios = require('axios');
    const resp  = await axios.get(
        'https://cdn.cboe.com/api/global/delayed_quotes/quotes/_VIX.json',
        { timeout: 8000, headers: { 'User-Agent': 'Mozilla/5.0' } }
    );
    const d = resp.data?.data;
    if (!d) throw new Error('CBOE VIX: no data field in response');
    const value     = d.current_price ?? d.close ?? 0;
    const prevClose = d.prev_day_close ?? value;
    if (!value) throw new Error('CBOE VIX: zero/null value returned');
    return {
        symbol:        '^VIX',
        price:         value,
        change:        value - prevClose,
        changePercent: prevClose ? ((value - prevClose) / prevClose) * 100 : 0,
        volume:        0,
        avgVolume:     0,
        marketCap:     0,
        high52w:       null,
        low52w:        null
    };
}

// ── VIX source 2: Polygon indices (requires index-tier subscription) ──────────
async function _getVixFromPolygon() {
    const axios = require('axios');
    const key   = process.env.POLYGON_API_KEY;
    const resp  = await axios.get('https://api.polygon.io/v3/snapshot', {
        params:  { 'ticker.any_of': 'I:VIX', apiKey: key },
        timeout: 8000
    });
    const r = (resp.data?.results || [])[0];
    if (!r || r.error) throw new Error(`Polygon VIX: ${r?.error || 'no data'}`);
    const value     = r.value ?? r.session?.close ?? 0;
    if (!value) throw new Error('Polygon VIX: no value in response');
    const prevClose = r.session?.previous_close ?? value;
    return {
        symbol:        '^VIX',
        price:         value,
        change:        value - prevClose,
        changePercent: prevClose ? ((value - prevClose) / prevClose) * 100 : 0,
        volume: 0, avgVolume: 0, marketCap: 0, high52w: null, low52w: null
    };
}

// ── VIX source 4: last official close from FRED (2026-12-10) ─────────────────
// CBOE's endpoint has returned 403 since 2026-11-21 and Yahoo 429s, so from 11-23 every VIX
// read failed and the bot silently assumed a calm 15 (real closes were 18–28): scores ran 2–7
// points high and the max-VIX rule could not fire. The close is up to a day old — marked
// `delayed` so intraday consumers (vixSpikeMonitor) can ignore it.
const VIX_CLOSE_MAX_AGE_DAYS = 7;
const VIX_CLOSE_TTL = 30 * 60 * 1000;
let _vixClose = null; // { data, ts }
async function _getVixFromFRED(now = Date.now()) {
    const tooOld = (d) => (now - new Date(`${d}T00:00:00Z`).getTime()) / 86400000 > VIX_CLOSE_MAX_AGE_DAYS;
    if (_vixClose && now - _vixClose.ts < VIX_CLOSE_TTL) return _vixClose.data;
    try {
        if (!process.env.FRED_API_KEY) throw new Error('FRED VIX: no API key');
        const resp = await require('axios').get('https://api.stlouisfed.org/fred/series/observations', {
            params: { series_id: 'VIXCLS', api_key: process.env.FRED_API_KEY, file_type: 'json', sort_order: 'desc', limit: 10 },
            timeout: 5000
        });
        const obs = (resp.data?.observations || []).find(o => parseFloat(o.value) > 0); // holidays are "."
        if (!obs || tooOld(obs.date)) throw new Error('FRED VIX: no recent close');
        const data = {
            symbol: '^VIX', price: parseFloat(obs.value), change: 0, changePercent: 0,
            volume: 0, avgVolume: 0, marketCap: 0, high52w: null, low52w: null,
            delayed: true, asOf: obs.date
        };
        _vixClose = { data, ts: now };
        return data;
    } catch (err) {
        if (_vixClose && !tooOld(_vixClose.data.asOf)) return _vixClose.data;
        // Never surface axios's message object: its config carries the API key.
        throw new Error(err.response ? `FRED VIX: HTTP ${err.response.status}` : String(err.message));
    }
}

// ── VIX source 5: the FRED close moved by VIXY since that close (2026-12-28) ─────
// The FRED close is a day old (two after a holiday), so a spike during the day went unseen.
// VIXY (VIX futures ETF, live on Alpaca) tracks VIX's daily moves: 2023-01..2026-12, 998 days,
// log VIX move = 1.69 × log VIXY move, correlation 0.92. Adjusting the close this way halved
// the error (median 0.64 → 0.28 points) and caught 18 of the 20 days VIX crossed above 25.
// Used only to be MORE careful: the bot gets max(close, estimate), never a lower VIX.
// Owner approved 2026-12-28.
const VIXY_TO_VIX = 1.69;
let _vixyBase = null; // { asOf, close } — VIXY's close on the FRED close's date
const _etDayOf = (t) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
async function _vixyAdjust(close) {
    if (!_vixyBase || _vixyBase.asOf !== close.asOf) {
        const bars = await alpacaProvider.getBars('VIXY', '1d', 20);
        const bar = (bars || []).find(b => _etDayOf(b.time) === close.asOf);
        if (!bar || !(bar.close > 0)) return null;
        _vixyBase = { asOf: close.asOf, close: bar.close };
    }
    const q = await alpacaProvider.getQuote('VIXY');
    if (!(q?.price > 0)) return null;
    const est = close.price * Math.exp(VIXY_TO_VIX * Math.log(q.price / _vixyBase.close));
    return Number.isFinite(est) ? { est: Math.round(est * 100) / 100, vixy: q.price, vixyBase: _vixyBase.close } : null;
}

const _rejectAfter = (promise, ms, label) => {
    let t;
    return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timeout after ${ms}ms`)), ms); })])
        .finally(() => clearTimeout(t));
};

async function getIndexQuote(symbol) {
    const now    = Date.now();
    const cached = _indexQuoteCache.get(symbol);
    if (cached && now - cached.ts < INDEX_QUOTE_TTL) return cached.data;

    // ^VIX: try CBOE → Polygon → Yahoo → recent live reading → FRED last close → throw
    if (symbol === '^VIX') {
        // 1. CBOE — free, authoritative, no rate limit
        try {
            const data = await _getVixFromCBOE();
            _indexQuoteCache.set(symbol, { data, ts: now });
            logger.info('[DataProvider] VIX from CBOE', { vix: data.price });
            return data;
        } catch (cboeErr) {
            logger.warn('[DataProvider] CBOE VIX failed', { error: cboeErr.message });
        }
        // 2. Polygon (works if subscription includes indices)
        if (process.env.POLYGON_API_KEY) {
            try {
                const data = await _getVixFromPolygon();
                _indexQuoteCache.set(symbol, { data, ts: now });
                logger.info('[DataProvider] VIX from Polygon', { vix: data.price });
                return data;
            } catch (polyErr) {
                logger.debug('[DataProvider] Polygon VIX unavailable', { error: polyErr.message });
            }
        }
        // 3. Yahoo last resort — may 429 but worth one attempt
    }

    try {
        const data = symbol === '^VIX'
            ? await _rejectAfter(yahooProvider.getQuote(symbol), 3000, 'Yahoo VIX')
            : await yahooProvider.getQuote(symbol);
        _indexQuoteCache.set(symbol, { data, ts: now });
        return data;
    } catch (err) {
        // A live VIX from the last 4h beats yesterday's close; anything older does not.
        const recentLive = cached && !cached.data.delayed && !cached.data.estimated && now - cached.ts < 4 * 60 * 60 * 1000;
        if (symbol === '^VIX' && !recentLive) {
            try {
                let data = await _getVixFromFRED(now);
                const adj = await _rejectAfter(_vixyAdjust(data), 5000, 'VIXY').catch(() => null);
                if (adj) {
                    // Live estimate (not "delayed"), so the spike monitor can react during the day.
                    const price = Math.max(data.price, adj.est);
                    data = { ...data, price, delayed: false, estimated: true, closePrice: data.price,
                             estimate: adj.est, vixy: adj.vixy, vixyAtClose: adj.vixyBase };
                    logger.info('[DataProvider] VIX = FRED close moved by VIXY (higher of the two)', {
                        vix: price, close: data.closePrice, estimate: adj.est, asOf: data.asOf, vixy: adj.vixy, vixyAtClose: adj.vixyBase
                    });
                } else {
                    logger.warn('[DataProvider] No live VIX — using last official close from FRED', { vix: data.price, asOf: data.asOf });
                }
                _indexQuoteCache.set(symbol, { data, ts: now });
                return data;
            } catch (fredErr) {
                logger.warn('[DataProvider] FRED VIX close also unavailable', { error: fredErr.message });
            }
        }
        if (cached) {
            // Return stale value — a 15-min-old VIX is far better than crashing the bot
            logger.warn(`[DataProvider] Index quote stale-served for ${symbol} (${Math.round((now - cached.ts) / 60000)}min old)`, { error: err.message });
            return cached.data;
        }
        throw err;
    }
}

// Wrap primary provider calls with Yahoo fallback so a transient Alpaca/Polygon
// error never takes down the signal pipeline.
async function withYahooFallback(method, label, ...args) {
    // Index symbols (^VIX, ^GSPC…) route through getIndexQuote() which tries CBOE/Polygon
    // first, Yahoo last — shared 15-min cache prevents 429 bursts across parallel callers.
    if (method === 'getQuote' && args[0]) {
        const sym = (args[0] || '').toUpperCase();
        if (args[0].startsWith('^') || args[0].startsWith('=') || YAHOO_ONLY_SYMBOLS.has(sym)) {
            return getIndexQuote(args[0]);
        }
    }

    // Real-time quote guardrail: when DATA_PROVIDER=polygon (15-min delayed quotes),
    // prefer Alpaca's free IEX feed for stocks it carries — gives real-time prices
    // during market hours for intraday entry/exit decisions.
    // Polygon (delayed) is the fallback for symbols Alpaca IEX doesn't carry.
    if (method === 'getQuote' && activeProvider === polygonProvider && args[0]) {
        const sym = (args[0] || '').toUpperCase();
        if (!args[0].startsWith('^') && !args[0].startsWith('=') && !YAHOO_ONLY_SYMBOLS.has(sym)) {
            try {
                return await alpacaProvider.getQuote(sym);
            } catch (_alpacaErr) {
                // Alpaca IEX doesn't carry this symbol — fall through to Polygon
            }
        }
    }

    // 404 = symbol not in a provider's universe (OTC, delisted, pink-sheet, SPAC unit/
    // warrant Alpaca still marks tradable, etc). Broadened 2026-09-17: only matched
    // `err.response?.status`/`err.status`/the literal substring "status code 404" —
    // missed Alpaca's own shape entirely (its error message reads "code: 404, message:
    // no snapshot found for X", no "status code 404" substring and no `.status`
    // property), so a dead ticker's Alpaca failure always fell through to try Polygon
    // pointlessly, AND — the bigger cost — a subsequent Polygon 404 for the same dead
    // ticker was never checked at all, unconditionally falling through to Yahoo every
    // time. Confirmed live: the nightly scan's per-symbol loop ground through a run of
    // legacy/delisted tickers (EMSE, XVNV, MUNJ, QSE, MUNG, ...) each cascading
    // Alpaca 404 → Polygon 404 → Yahoo, and Yahoo's shared rate-limit circuit breaker
    // (tripped by any caller, process-wide, for 60s at a time) stalled the scan's next
    // symbol regardless of source — for a ticker BOTH paid providers already agree
    // doesn't exist, that Yahoo call was pure wasted rate-limit pressure with zero
    // chance of a different answer.
    function _is404(err) {
        return err.response?.status === 404 || err.status === 404 || /\b404\b/.test(err.message || '');
    }

    try {
        return await activeProvider[method](...args);
    } catch (err) {
        if (activeProvider === yahooProvider) throw err; // already Yahoo — no fallback

        // DataPatch catches the rethrown error and returns { regularMarketPrice: 0 } gracefully.
        if (_is404(err)) {
            logger.debug(`[DataProvider] ${activeProvider.name} 404 for ${args[0]} — not in universe, skipping Yahoo fallback`);
            throw err;
        }

        // Try Polygon (paid Stocks Starter tier — already subscribed) before ever
        // touching Yahoo. Previously this went straight Alpaca → Yahoo for every
        // quote/search/options failure, never using the paid subscription at all
        // outside the options-specific path (2026-08-21).
        if (activeProvider !== polygonProvider) {
            try {
                logger.info(`[DataProvider] ${activeProvider.name} ${label} failed, trying Polygon`, {
                    symbol: args[0], error: err.message
                });
                return await polygonProvider[method](...args);
            } catch (polygonErr) {
                if (_is404(polygonErr)) {
                    logger.debug(`[DataProvider] Polygon 404 for ${args[0]} too — not in either provider's universe, skipping Yahoo fallback`);
                    throw polygonErr;
                }
                logger.warn(`[DataProvider] Polygon ${label} also failed, falling back to Yahoo`, {
                    symbol: args[0], error: polygonErr.message
                });
                return yahooProvider[method](...args);
            }
        }

        logger.warn(`[DataProvider] ${activeProvider.name} ${label} failed, falling back to Yahoo`, {
            symbol: args[0], error: err.message
        });
        return yahooProvider[method](...args);
    }
}

// ─── LOCAL DATA WAREHOUSE PROVIDER (Wrapper) ─────────────────────────────────
// local-first strategy: serve from daily_bars when fresh, delta-fetch only
// missing tail days, full fetch only on first encounter.
// 2026-11-29: never cache an unfinished day. A bar fetched mid-session carries the price at
// that moment as its "close", and the insert below is DO NOTHING, so it stayed forever —
// 41 of 61 SPY rows Sep–Nov were midday prices (Nov 5: 762.51 vs the real 733.00). Today's
// bar is cached only after the regular close + 15 min. Also keeps 23-hour trading
// (overnight session from 2026-12-06) out of the cache.
// 2026-11-29: daily_bars held two rows for many days (midnight-ET cache row + 4 PM-stamped
// Polygon EOD row), so a 60-day request returned ~75 bars over 42 trading days and every
// indicator saw those days twice. Collapse to one bar per ET day, keeping the fuller one
// (larger volume = the complete session; a frozen midday cache row has a fraction of it).
function _oneRowPerDay(rows) {
    const byDay = new Map();
    for (const r of rows) {
        const day = new Date(r.time).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
        const prev = byDay.get(day);
        if (!prev || Number(r.volume || 0) > Number(prev.volume || 0)) byDay.set(day, r);
    }
    return [...byDay.values()].sort((a, b) => new Date(a.time) - new Date(b.time));
}

function _isFinishedSessionBar(time, now = new Date()) {
    const et = d => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    const barDay = et(new Date(time)), today = et(now);
    if (barDay < today) return true;
    if (barDay > today) return false;
    const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(now);
    const mins = (+p.find(x => x.type === 'hour').value % 24) * 60 + +p.find(x => x.type === 'minute').value;
    const { marketCloseMinutesET } = require('../utils/marketCalendar');
    return mins >= marketCloseMinutesET(now) + 15;
}

const localProvider = (() => {
    const { query } = require('../config/database');
    // Use the real configured provider as the API fallback — not Yahoo by default.
    // When PROVIDER=polygon, Polygon has full bar history; falling back to Yahoo would
    // silently give stale/rate-limited data and completely bypass our paid subscription.
    const underlyingProvider = PROVIDER === 'polygon' ? polygonProvider
                             : PROVIDER === 'alpaca'  ? alpacaProvider
                             : yahooProvider;
    const name = `Local Cache -> ${underlyingProvider.name}`;
    logger.info(`[DataProvider] Initializing with main provider: ${name}`);

    // Batch upsert bars into daily_bars — much faster than one INSERT per row.
    async function _batchUpsert(bars, symbol) {
        if (!bars || bars.length === 0) return;
        const BATCH = 500;
        const normalized = bars
            .filter(b => b.time && b.close != null && _isFinishedSessionBar(b.time))
            .map(b => ({
                symbol,
                timestamp: require('../utils/marketCalendar').etMidnight(b.time),
                open:   b.open  ?? b.close,
                high:   b.high  ?? b.close,
                low:    b.low   ?? b.close,
                close:  b.close,
                volume: Math.round(b.volume || 0),
            }));
        if (!normalized.length) return;
        for (let i = 0; i < normalized.length; i += BATCH) {
            const chunk = normalized.slice(i, i + BATCH);
            const vals = [], params = [];
            let p = 1;
            chunk.forEach(b => {
                vals.push(`($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++})`);
                params.push(b.symbol, b.timestamp, b.open, b.high, b.low, b.close, b.volume);
            });
            await query(
                `INSERT INTO daily_bars (symbol, timestamp, open, high, low, close, volume)
                 VALUES ${vals.join(',')}
                 ON CONFLICT (symbol, timestamp) DO NOTHING`,
                params
            );
        }
        logger.debug(`[DataProvider] Stored ${normalized.length} bars for ${symbol}`);
    }

    // Fire-and-forget cache write — never blocks the caller.
    function _cacheBg(bars, symbol) {
        setImmediate(() => _batchUpsert(bars, symbol).catch(err =>
            logger.error(`[DataProvider] Background cache write failed for ${symbol}`, { error: err.message })
        ));
    }

    /**
     * Get OHLCV bars — local-first with smart delta fetch.
     *
     * Logic:
     *   1. Query daily_bars for the requested window.
     *   2. Have enough trading-day rows?
     *      a. Tail is fresh (≤ yesterday)?  → serve from DB (zero API call).
     *      b. Tail is stale?                → delta-fetch only missing days,
     *                                         merge + cache, serve merged result.
     *   3. Too few rows?                    → full fetch from provider, cache, serve.
     *
     * Why "trading days" not "calendar days":
     *   lookbackDays=220 calendar days ≈ 157 trading days (weekends + ~10 holidays).
     *   Old code required 215 rows for a 220-day window — the cache NEVER hit.
     */
    // Bars fallback chain: underlyingProvider (Alpaca, already tried by caller in the
    // cache-miss/delta-fetch paths below) → Polygon (paid Stocks Starter tier, already
    // subscribed — was completely unused for bars until now) → Yahoo (rare last resort
    // only, now safely throttled/circuit-breakered so a miss here is cheap, not a hang).
    // Found 2026-08-21: getBars had ZERO fallback at all — an Alpaca failure just threw
    // straight up through the nightly scan, contributing to that night's failed-symbol
    // count even though the account already pays for Polygon coverage that could have
    // served most of those symbols instead of giving up (or falling straight to Yahoo).
    async function _getBarsWithFallback(symbol, interval, days) {
        try {
            return await underlyingProvider.getBars(symbol, interval, days);
        } catch (alpacaErr) {
            if (underlyingProvider === polygonProvider) throw alpacaErr; // already Polygon
            try {
                logger.info(`[DataProvider] ${underlyingProvider.name} bars failed for ${symbol}, trying Polygon`, { error: alpacaErr.message });
                return await polygonProvider.getBars(symbol, interval, days);
            } catch (polygonErr) {
                logger.warn(`[DataProvider] Polygon bars also failed for ${symbol}, falling back to Yahoo`, { error: polygonErr.message });
                return yahooProvider.getBars(symbol, interval, days);
            }
        }
    }

    async function getBars(symbol, interval = '1d', lookbackDays = 90) {
        // Index symbols (^VIX, ^GSPC …) are not in daily_bars and not served by Polygon/Alpaca.
        if (symbol.startsWith('^') || symbol.startsWith('=')) {
            return yahooProvider.getBars(symbol, interval, lookbackDays);
        }
        if (interval !== '1d') {
            return underlyingProvider.getBars(symbol, interval, lookbackDays);
        }

        const sinceStr = new Date(Date.now() - lookbackDays * 86400000)
            .toISOString().split('T')[0];
        // Expected trading days ≈ 5/7 of calendar days, minus 3 for holidays + today's bar
        const expectedRows = Math.max(5, Math.floor(lookbackDays * 5 / 7) - 3);
        const yesterday    = new Date(Date.now() - 86400000).toISOString().split('T')[0];

        try {
            let { rows } = await query(
                `SELECT timestamp AS time,
                        open::float, high::float, low::float, close::float, volume::bigint
                 FROM daily_bars
                 WHERE symbol = $1 AND timestamp >= $2
                 ORDER BY timestamp ASC`,
                [symbol, sinceStr]
            );
            rows = _oneRowPerDay(rows);

            if (rows.length >= expectedRows) {
                const latestTs   = rows[rows.length - 1].time;
                const latestDate = new Date(latestTs).toISOString().split('T')[0];

                if (latestDate >= yesterday) {
                    // Fully fresh — zero API call
                    logger.debug(`[DataProvider] Cache hit ${symbol} (${rows.length} bars)`);
                    return rows.map(r => ({ ...r, time: new Date(r.time).toISOString() }));
                }

                // Tail stale — delta-fetch only the gap
                const gapDays = Math.ceil(
                    (Date.now() - new Date(latestTs).getTime()) / 86400000
                ) + 2;
                logger.debug(`[DataProvider] Delta fetch ${symbol}: ${gapDays} days since ${latestDate}`);
                const newBars = await _getBarsWithFallback(symbol, interval, gapDays)
                    .catch(() => []);
                if (newBars.length) _cacheBg(newBars, symbol);

                // Merge: existing rows + net-new bars (dedup by date string)
                const knownDates = new Set(
                    rows.map(r => new Date(r.time).toISOString().split('T')[0])
                );
                const fresh = newBars.filter(
                    b => !knownDates.has(new Date(b.time).toISOString().split('T')[0])
                );
                return [
                    ...rows.map(r => ({ ...r, time: new Date(r.time).toISOString() })),
                    ...fresh,
                ];
            }

            logger.info(
                `[DataProvider] Cache miss ${symbol} (${rows.length}/${expectedRows} bars) — full fetch`
            );
        } catch (err) {
            logger.warn(`[DataProvider] DB query error for ${symbol}, falling back to API`, {
                error: err.message,
            });
        }

        // Full fetch from provider
        const apiBars = await _getBarsWithFallback(symbol, interval, lookbackDays);
        if (apiBars && apiBars.length > 0) _cacheBg(apiBars, symbol);
        return apiBars;
    }

    async function getQuote(symbol)        { return underlyingProvider.getQuote(symbol); }
    async function searchSymbols(q)        { return underlyingProvider.searchSymbols(q); }
    async function getOptionsChain(symbol) { return underlyingProvider.getOptionsChain(symbol); }

    return { getBars, getQuote, searchSymbols, getOptionsChain, name };
})();

/**
 * Cross-check a price against a SECOND, independent provider right before a trade
 * executes on it. Added 2026-09-25, from a cross-validated ChatGPT review: "never
 * execute a trade when primary and fallback data sources materially disagree" is a
 * real, worthwhile safety principle to have on its own merits, even though the
 * specific case that prompted the suggestion (NFLX quoted at $71) turned out to be
 * correct on cross-check against Polygon directly — this platform runs a fictional
 * simulated market, so it will never match a real-world price lookup, which is a
 * different thing from the two providers THIS system actually uses disagreeing with
 * each other.
 *
 * Fails OPEN (treats as agreeing) when a second opinion simply isn't available —
 * a symbol the secondary provider doesn't carry, a missing API key, a transient
 * error — since the goal is to catch a genuine cross-provider price mismatch, not
 * to make trading impossible on anything one provider happens to be missing. Only
 * a real, present, and materially different second price blocks the trade.
 *
 * Staleness check added 2026-09-26: the two-provider comparison alone only proves
 * two prices agree AT THE SAME MOMENT — a stale-but-internally-consistent primary
 * price (fetched minutes ago, never refreshed) would sail through untouched. This
 * fails CLOSED, unlike the "no second opinion" cases above: staleness is something
 * this function actually KNOWS is wrong, not a case of missing information, so the
 * same "know something's wrong -> block; don't know -> don't block" asymmetry the
 * rest of this function already uses applies here too. Opt-in via primaryFetchedAt
 * (a timestamp, e.g. analyzeStockWithAI's own analysis.priceFetchedAt) — omitting it
 * skips the check entirely rather than guessing at an age.
 */
async function verifyPriceCrossProvider(symbol, primaryPrice, { toleranceThreshold = 0.03, primaryFetchedAt = null, maxStalenessMs = 5 * 60 * 1000 } = {}) {
    if (!Number.isFinite(primaryPrice) || primaryPrice <= 0) {
        return { agree: false, reason: 'invalid_primary_price', primaryPrice, secondaryPrice: null, deviationPct: null };
    }
    if (primaryFetchedAt != null) {
        const ageMs = Date.now() - primaryFetchedAt;
        if (ageMs > maxStalenessMs) {
            return { agree: false, reason: 'stale_primary_price', primaryPrice, secondaryPrice: null, deviationPct: null, ageMs };
        }
    }
    const secondaryProvider = activeProvider === polygonProvider ? alpacaProvider : polygonProvider;
    try {
        const secondaryQuote = await secondaryProvider.getQuote(symbol);
        const secondaryPrice = secondaryQuote?.price;
        if (!Number.isFinite(secondaryPrice) || secondaryPrice <= 0) {
            return { agree: true, reason: 'secondary_unavailable', primaryPrice, secondaryPrice: null, deviationPct: null };
        }
        const deviationPct = Math.abs(primaryPrice - secondaryPrice) / secondaryPrice;
        return {
            agree: deviationPct <= toleranceThreshold,
            reason: deviationPct <= toleranceThreshold ? 'agree' : 'material_disagreement',
            primaryPrice, secondaryPrice, deviationPct
        };
    } catch (err) {
        return { agree: true, reason: `secondary_lookup_failed (${(err.message || 'unknown').slice(0, 100)})`, primaryPrice, secondaryPrice: null, deviationPct: null };
    }
}

module.exports = {
    _isFinishedSessionBar,
    _oneRowPerDay,
    // Route daily bar requests through localProvider so the 112k+ rows in daily_bars
    // are actually used. localProvider handles: cache-hit (zero API call), delta-fetch
    // (only missing tail days), and full-fetch on first encounter. Quotes, options, and
    // symbol search still go through the normal provider-with-Yahoo-fallback path.
    getBars:         (...args) => localProvider.getBars(...args),
    getQuote:        (...args) => withYahooFallback('getQuote',      'quote fetch',   ...args),
    searchSymbols:   (...args) => withYahooFallback('searchSymbols', 'symbol search', ...args),
    getOptionsChain: (...args) => withYahooFallback('getOptionsChain', 'options chain fetch', ...args),
    // No Yahoo fallback here by design — Polygon is the only implementer (Yahoo's
    // equivalent is quoteSummary, which callers already have their own fallback to).
    // Throws when POLYGON_API_KEY is unset so callers know to use their existing path.
    getFundamentals: (...args) => polygonProvider.getFundamentals(...args),
    getGainers:      (...args) => polygonProvider.getGainers(...args),
    getMostActive:   (...args) => polygonProvider.getMostActive(...args),
    getActiveProvider: () => activeProvider,
    verifyPriceCrossProvider
};
