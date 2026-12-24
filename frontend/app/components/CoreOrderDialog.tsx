'use client';

/**
 * Core "Sell down to target" / "Buy up to target" (2026-12-23). Preview first (places nothing), the user can
 * set their own limit price, then Confirm. The server recomputes everything and never sells below target.
 */
import React, { useEffect, useState } from 'react';
import { getApiBaseUrl } from '../config';

interface Preview {
    ok: boolean; reason?: string; symbol: string; side: 'sell' | 'buy';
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
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState<string | null>(null);
    const headers = () => ({ 'Authorization': `Bearer ${localStorage.getItem('token')}`, 'Content-Type': 'application/json' });

    const load = async (limitPrice?: string) => {
        setBusy(true); setErr(null);
        try {
            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/manual/preview`, {
                method: 'POST', headers: headers(),
                body: JSON.stringify({ symbol, side, ...(limitPrice ? { limitPrice: parseFloat(limitPrice) } : {}) }),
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
        if (!p?.ok) return;
        setBusy(true); setErr(null);
        try {
            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/manual/schedule`, {
                method: 'POST', headers: headers(),
                body: JSON.stringify({ symbol, side, limitPrice: p.limitPrice, keepCash, when: when === 'time' ? time : 'open' }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Scheduling failed');
            onDone(data.message);
        } catch (e: any) { setErr(e.message); setBusy(false); }
    };

    const isSell = side === 'sell';
    const scheduled = when !== 'now';
    const dayLabel = p?.session ? new Date(`${p.session.day}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }) : '';
    const changedLimit = p && limit !== '' && Math.abs(parseFloat(limit) - p.limitPrice) > 0.0001;

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
            <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-slate-800 p-6 shadow-xl" onClick={e => e.stopPropagation()}>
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
                            <span className="text-xs text-slate-500 dark:text-slate-400">Limit price (suggested {money(p.suggestedLimit)}; must be within 10% of the live price)</span>
                            <div className="mt-1 flex gap-2">
                                <input type="number" step="0.01" value={limit} onChange={e => setLimit(e.target.value)}
                                    className="w-36 px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-xl bg-white dark:bg-slate-900" />
                                <button onClick={() => load(limit)} disabled={busy || !changedLimit}
                                    className="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-700 disabled:opacity-40">Update</button>
                            </div>
                        </label>
                        {p.session && (
                            <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3 space-y-1">
                                <div className="font-medium">When to send it</div>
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
                                {scheduled && (
                                    <div className="text-xs text-slate-500 dark:text-slate-400">
                                        The app keeps the order and sends it at that time (within 5 minutes). Just before sending it re-checks live prices: the share count is recalculated so it still lands on your target, and if the price has moved more than 10% from your limit it is not sent — you get a Telegram message either way. Cancel any time before it is sent from &quot;Core orders&quot;.
                                    </div>
                                )}
                            </div>
                        )}
                        {!p.ok && <div className="rounded-xl bg-slate-100 dark:bg-slate-700 px-3 py-2">{p.reason}</div>}
                        {p.ok && (
                            <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3 space-y-1">
                                <div className="font-medium">
                                    {isSell ? 'Sell' : 'Buy'} {p.qty} shares at limit {money(p.limitPrice)} ≈ {money(isSell ? p.estProceeds : p.estCost)}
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
                                {p.fillNote && <div className="text-amber-600 dark:text-amber-400">{p.fillNote}</div>}
                                {p.cancelNote && <div className="text-xs text-slate-500 dark:text-slate-400">{p.cancelNote}</div>}
                                <div className="text-xs text-slate-500 dark:text-slate-400">{scheduled ? 'Estimate at today’s prices. ' : ''}Day limit order (expires at that day’s close). Tax figures are estimates; Alpaca&apos;s 1099 is final. Not tax advice.</div>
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
                    <button onClick={scheduled ? scheduleIt : confirm} disabled={busy || !p?.ok || (!scheduled && !p?.marketOpen) || !!changedLimit}
                        className={`px-4 py-2 rounded-xl text-white disabled:opacity-40 ${isSell ? 'bg-red-600 hover:bg-red-700' : 'bg-green-600 hover:bg-green-700'}`}
                        title={changedLimit ? 'Press Update first to see the order at your new limit' : ''}>
                        {busy ? 'Working…' : scheduled ? (isSell ? 'Schedule sale' : 'Schedule buy') : isSell ? 'Confirm sale' : 'Confirm buy'}
                    </button>
                </div>
            </div>
        </div>
    );
}
