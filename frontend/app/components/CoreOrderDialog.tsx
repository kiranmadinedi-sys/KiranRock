'use client';

/**
 * Core "Sell down to target" / "Buy up to target" (2026-12-23). Preview first (places nothing), the user can
 * set their own limit price, then Confirm. The server recomputes everything and never sells below target.
 */
import React, { useEffect, useState } from 'react';
import { getApiBaseUrl } from '../config';

interface Preview {
    ok: boolean; reason?: string; code?: string; symbol: string; side: 'sell' | 'buy';
    quote: number; limitPrice: number; suggestedLimit: number; marketOpen: boolean;
    session?: { day: string; openEt: string; closeEt: string; earlyClose: boolean; atOpenEt: string; latestEt: string };
    targetPct: number; valueNow: number; currentPct: number | null; qtyHeld: number; heldCashUsd: number;
    qty?: number; estProceeds?: number; estCost?: number; targetUsd?: number; excessUsd?: number; gapUsd?: number;
    freeUsd?: number; limitedByCash?: boolean; fillNote?: string | null; washSale?: boolean;
    tax?: { shortTerm?: number; longTerm?: number; unknownQty?: number; longTermFrom?: string | null; error?: string } | null;
    reinvestInto?: { symbol: string; gapUsd: number }[]; cancelNote?: string;
}

const money = (v: number | null | undefined) =>
    v == null ? '—' : `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function CoreOrderDialog({ symbol, side, onClose, onDone }: {
    symbol: string; side: 'sell' | 'buy'; onClose: () => void; onDone: (msg: string) => void;
}) {
    const [p, setP] = useState<Preview | null>(null);
    const [limit, setLimit] = useState('');
    const [keepCash, setKeepCash] = useState(false);
    // 2026-12-24: 'now' (market open only), 'open' (scheduled for 9:35 ET), or 'time' (scheduled at a chosen ET time)
    const [when, setWhen] = useState<'now' | 'open' | 'time'>('now');
    const [time, setTime] = useState('10:00');
    // 2026-12-24: multi-day ("good for 1 week / 1 month / until a date") — the app re-sends a day order each trading day
    const [duration, setDuration] = useState<'day' | '1w' | '1m' | 'date'>('day');
    const [until, setUntil] = useState('');
    const multi = duration !== 'day';
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState<string | null>(null);
    const headers = () => ({ 'Authorization': `Bearer ${localStorage.getItem('token')}`, 'Content-Type': 'application/json' });

    const load = async (limitPrice?: string, multiDay: boolean = multi) => {
        setBusy(true); setErr(null);
        try {
            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/manual/preview`, {
                method: 'POST', headers: headers(),
                body: JSON.stringify({ symbol, side, multiDay, ...(limitPrice ? { limitPrice: parseFloat(limitPrice) } : {}) }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Preview failed');
            setP(data);
            if (!limitPrice) { setLimit(String(data.limitPrice ?? '')); setWhen(data.marketOpen ? 'now' : 'open'); }
        } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
    };
    useEffect(() => { load(); }, []);

    const confirm = async () => {
        if (!p?.ok || !p.qty) return;
        setBusy(true); setErr(null);
        try {
            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/manual/order`, {
                method: 'POST', headers: headers(),
                body: JSON.stringify({ symbol, side, limitPrice: p.limitPrice, expectedQty: p.qty, keepCash }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Order failed');
            const verb = side === 'sell' ? 'Sold' : 'Bought';
            onDone(data.filledQty > 0
                ? `${verb} ${data.filledQty} ${symbol} @ ${money(data.filledAvgPrice)}`
                : `${side === 'sell' ? 'Sell' : 'Buy'} order for ${data.qty} ${symbol} at ${money(data.limitPrice)} submitted — not filled yet; it expires at today's close if it doesn't fill.`);
        } catch (e: any) { setErr(e.message); setBusy(false); }
    };

    const scheduleIt = async () => {
        if (!canSubmit) return;
        setBusy(true); setErr(null);
        try {
            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/manual/schedule`, {
                method: 'POST', headers: headers(),
                body: JSON.stringify({
                    symbol, side, limitPrice: p?.limitPrice ?? parseFloat(limit), keepCash,
                    when: when === 'time' ? time : (multi && when === 'now') ? 'now' : 'open',
                    ...(multi ? { duration, ...(duration === 'date' ? { until } : {}) } : {}),
                }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Scheduling failed');
            onDone(data.message);
        } catch (e: any) { setErr(e.message); setBusy(false); }
    };

    const isSell = side === 'sell';
    const scheduled = when !== 'now' || multi;
    // 2026-12-25: a multi-day order of at least one whole share is ONE good-till-canceled order held at Alpaca
    // (the fraction is left for Core's daily top-up); less than one share is sent as a day order each trading day.
    const whole = p?.ok && p.qty ? Math.floor(p.qty + 1e-9) : 0;
    const held = multi && whole >= 1;
    const frac = p?.ok && p.qty ? +(p.qty - whole).toFixed(4) : 0;
    // A multi-day order may still be started when today's slot is used (it starts next trading day) or cash is short today.
    const canSubmit = !!p && (p.ok || (multi && (p.code === 'DAY_TAKEN' || (p.code === 'NO_CASH' && !isSell))))
        && (!multi || duration !== 'date' || !!until);
    const pickDuration = (d: 'day' | '1w' | '1m' | 'date') => {
        if ((d !== 'day') !== multi) load(changedLimitNow() ? limit : (p ? String(p.limitPrice) : undefined), d !== 'day');
        setDuration(d);
    };
    const changedLimitNow = () => !!p && limit !== '' && Math.abs(parseFloat(limit) - p.limitPrice) > 0.0001;
    const maxUntil = (() => { const d = new Date(); d.setDate(d.getDate() + 90); return d.toISOString().slice(0, 10); })();
    const minUntil = (() => { const d = new Date(); d.setDate(d.getDate() + 1); return d.toISOString().slice(0, 10); })();
    const dayLabel = p?.session ? new Date(`${p.session.day}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }) : '';
    const changedLimit = p && limit !== '' && Math.abs(parseFloat(limit) - p.limitPrice) > 0.0001;

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
            <div className="w-full max-w-lg max-h-[92vh] overflow-y-auto rounded-2xl bg-white dark:bg-slate-800 p-6 shadow-xl" onClick={e => e.stopPropagation()}>
                <h3 className="text-lg font-semibold text-slate-900 dark:text-white">
                    {isSell ? 'Sell down to target' : 'Buy up to target'}: {symbol}
                </h3>
                {!p && !err && <div className="mt-4 text-sm text-slate-500">Checking live prices…</div>}
                {err && <div className="mt-4 rounded-xl bg-red-50 dark:bg-red-900/30 px-3 py-2 text-sm text-red-700 dark:text-red-300">{err}</div>}
                {p && (
                    <div className="mt-4 space-y-3 text-sm text-slate-700 dark:text-slate-200">
                        <div>
                            Now {money(p.valueNow)} ({p.currentPct ?? '—'}%), target {p.targetPct}% = {money(p.targetUsd ?? null)}.
                            Live price {money(p.quote)}.
                        </div>
                        <label className="block">
                            <span className="text-xs text-slate-500 dark:text-slate-400">Limit price (suggested {money(p.suggestedLimit)}; {multi
                                ? (isSell ? 'for a multi-day sale you may set it up to 50% above the live price, or up to 10% below' : 'for a multi-day buy you may set it up to 50% below the live price, or up to 10% above')
                                : 'must be within 10% of the live price'})</span>
                            <div className="mt-1 flex gap-2">
                                <input type="number" step="0.01" value={limit} onChange={e => setLimit(e.target.value)}
                                    className="w-36 px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-xl bg-white dark:bg-slate-900" />
                                <button onClick={() => load(limit)} disabled={busy || !changedLimit}
                                    className="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-700 disabled:opacity-40">Update</button>
                            </div>
                        </label>
                        <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3 space-y-1">
                            <div className="font-medium">Keep trying for</div>
                            <div className="flex flex-wrap gap-x-4 gap-y-1">
                                {([['day', 'One day'], ['1w', '1 week'], ['1m', '1 month'], ['date', 'Until a date']] as const).map(([k, lbl]) => (
                                    <label key={k} className="flex items-center gap-2"><input type="radio" checked={duration === k} onChange={() => pickDuration(k)} disabled={busy} />
                                        <span>{lbl}</span></label>
                                ))}
                                {duration === 'date' && (
                                    <input type="date" value={until} min={minUntil} max={maxUntil} onChange={e => setUntil(e.target.value)}
                                        className="px-2 py-1 border border-slate-300 dark:border-slate-600 rounded-lg bg-white dark:bg-slate-900" />
                                )}
                            </div>
                            {held && (
                                <div className="text-xs text-slate-500 dark:text-slate-400">
                                    <span className="font-medium text-slate-700 dark:text-slate-200">{whole} whole shares held at Alpaca:</span> one good-till-canceled limit order that waits at Alpaca all through market hours (9:30 AM–4:00 PM ET; not pre-market or after-hours), even if this computer is off, until it fills, you cancel it, or the end date (90 days at most).{frac > 0 ? ` The fraction (≈${frac} share ≈ ${money(frac * (p?.limitPrice || 0))}) is left out — Core's daily top-up buys small gaps after the order ends.` : ''} Every trading day the app checks it: if your target or account changes, it only ever makes the order smaller, never larger. While it is active, Core&apos;s automatic daily run leaves {symbol} alone. You get a Telegram message when it is placed, on fills, and when it ends. Cancel any time from &quot;Core orders&quot;.
                                </div>
                            )}
                            {multi && !held && (
                                <div className="text-xs text-slate-500 dark:text-slate-400">
                                    {p?.ok ? 'Less than one whole share: ' : ''}Alpaca doesn&apos;t keep fractional orders overnight, so the app sends a fresh day limit order at the same price each trading day, at the time below, until {symbol} reaches its target or the end date (90 days at most). Each day the share count is recalculated from what you then hold{isSell ? '' : ' and the free cash'}. If it is one whole share or more on the start day, it is held at Alpaca instead. While it is active, Core&apos;s automatic daily run leaves {symbol} alone. You get a Telegram message when it starts, on fills, and when it ends. Cancel any time from &quot;Core orders&quot;.
                                </div>
                            )}
                        </div>
                        {p.session && (
                            <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3 space-y-1">
                                <div className="font-medium">{held ? 'When to place it at Alpaca' : multi ? 'Daily send time' : 'When to send it'}</div>
                                {!p.marketOpen && (
                                    <div className="text-xs text-amber-700 dark:text-amber-300">
                                        The market is closed now. Next session: {dayLabel}, {p.session.openEt}–{p.session.closeEt} ET{p.session.earlyClose ? ' (early close)' : ''}.
                                    </div>
                                )}
                                {p.marketOpen && (
                                    <label className="flex items-center gap-2"><input type="radio" checked={when === 'now'} onChange={() => setWhen('now')} />
                                        <span>Now</span></label>
                                )}
                                {!p.marketOpen && (
                                    <label className="flex items-center gap-2"><input type="radio" checked={when === 'open'} onChange={() => setWhen('open')} />
                                        <span>At the open — {dayLabel}, {p.session.atOpenEt} ET</span></label>
                                )}
                                <label className="flex items-center gap-2 flex-wrap"><input type="radio" checked={when === 'time'} onChange={() => setWhen('time')} />
                                    <span>{p.marketOpen ? 'Later today at' : `On ${dayLabel} at`}</span>
                                    <input type="time" value={time} onChange={e => { setTime(e.target.value); setWhen('time'); }} step={300}
                                        className="px-2 py-1 border border-slate-300 dark:border-slate-600 rounded-lg bg-white dark:bg-slate-900" />
                                    <span className="text-xs text-slate-500">ET ({p.session.openEt}–{p.session.latestEt})</span></label>
                                {scheduled && !multi && (
                                    <div className="text-xs text-slate-500 dark:text-slate-400">
                                        The app keeps the order and sends it at that time (within 5 minutes). Just before sending it re-checks live prices: the share count is recalculated so it still lands on your target, and if the price has moved more than 10% from your limit it is not sent — you get a Telegram message either way. Cancel any time before it is sent from &quot;Core orders&quot;.
                                    </div>
                                )}
                            </div>
                        )}
                        {!p.ok && <div className="rounded-xl bg-slate-100 dark:bg-slate-700 px-3 py-2">{p.reason}{canSubmit && p.code === 'DAY_TAKEN' ? ' The multi-day order will start on the next trading day.' : ''}{canSubmit && p.code === 'NO_CASH' ? ' A multi-day buy can still be set up: each day it buys only what cash allows.' : ''}</div>}
                        {p.ok && (
                            <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3 space-y-1">
                                <div className="font-medium">
                                    {held
                                        ? <>{isSell ? 'Sell' : 'Buy'} {whole} whole shares at limit {money(p.limitPrice)} ≈ {money(whole * p.limitPrice)}, held at Alpaca</>
                                        : <>{isSell ? 'Sell' : 'Buy'} {p.qty} shares at limit {money(p.limitPrice)} ≈ {money(isSell ? p.estProceeds : p.estCost)}</>}
                                </div>
                                {!isSell && p.limitedByCash && <div className="text-amber-600 dark:text-amber-400">Limited by cash: only {money(p.freeUsd)} is free above your cash reserve.</div>}
                                {isSell && p.tax && !p.tax.error && (
                                    <div>
                                        Estimated realized: short-term {money(p.tax.shortTerm ?? 0)}{(p.tax.longTerm ?? 0) !== 0 ? `, long-term ${money(p.tax.longTerm)}` : ''} (oldest shares first)
                                        {p.tax.unknownQty ? ` · ${p.tax.unknownQty} shares have no cost basis in the app's history (e.g. transferred in)` : ''}
                                    </div>
                                )}
                                {isSell && p.tax?.error && <div className="text-slate-500">{p.tax.error}</div>}
                                {isSell && p.washSale && <div className="text-amber-600 dark:text-amber-400">Wash-sale risk: part of this sale is at a loss and {symbol} was bought in the last 30 days — that loss may be postponed for tax.</div>}
                                {p.fillNote && !held && <div className="text-amber-600 dark:text-amber-400">{p.fillNote}</div>}
                                {held && p.fillNote && <div className="text-amber-600 dark:text-amber-400">Your limit is {isSell ? 'above' : 'below'} the current price — it fills only if {symbol} trades at {money(p.limitPrice)} or {isSell ? 'higher' : 'lower'} during market hours before the end date.</div>}
                                {p.cancelNote && !multi && <div className="text-xs text-slate-500 dark:text-slate-400">{p.cancelNote}</div>}
                                <div className="text-xs text-slate-500 dark:text-slate-400">{scheduled ? 'Estimate at today’s prices. ' : ''}{held ? 'Good-till-canceled limit order at Alpaca, whole shares only.' : multi ? 'A new day limit order each trading day; any unfilled part expires at that day’s close.' : 'Day limit order (expires at that day’s close).'} Tax figures are estimates; Alpaca&apos;s 1099 is final. Not tax advice.</div>
                            </div>
                        )}
                        {p.ok && isSell && (
                            <div className="space-y-1">
                                <div className="font-medium">The cash from this sale:</div>
                                <label className="flex items-start gap-2"><input type="radio" checked={!keepCash} onChange={() => setKeepCash(false)} className="mt-1" />
                                    <span>Let Core reinvest it — at the next daily Core run (after 10:00 AM ET on a trading day){p.reinvestInto?.length ? `, into holdings below target: ${p.reinvestInto.map(r => `${r.symbol} (${money(r.gapUsd)} short)`).join(', ')}` : ''}.</span></label>
                                <label className="flex items-start gap-2"><input type="radio" checked={keepCash} onChange={() => setKeepCash(true)} className="mt-1" />
                                    <span>Keep it as cash — Core sets it aside and won&apos;t reinvest it until you press Release. (Swing trades can still use free cash under their own limits.)</span></label>
                            </div>
                        )}
                    </div>
                )}
                <div className="mt-6 flex justify-end gap-2">
                    <button onClick={onClose} className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-700">Cancel</button>
                    <button onClick={scheduled ? scheduleIt : confirm} disabled={busy || !canSubmit || (!scheduled && !p?.marketOpen) || !!changedLimit}
                        className={`px-4 py-2 rounded-xl text-white disabled:opacity-40 ${isSell ? 'bg-red-600 hover:bg-red-700' : 'bg-green-600 hover:bg-green-700'}`}
                        title={changedLimit ? 'Press Update first to see the order at your new limit' : ''}>
                        {busy ? 'Working…' : multi ? (isSell ? 'Start multi-day sale' : 'Start multi-day buy') : scheduled ? (isSell ? 'Schedule sale' : 'Schedule buy') : isSell ? 'Confirm sale' : 'Confirm buy'}
                    </button>
                </div>
            </div>
        </div>
    );
}
