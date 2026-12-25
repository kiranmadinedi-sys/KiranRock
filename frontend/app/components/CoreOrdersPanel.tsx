'use client';

/** Core orders (2026-12-23): open manual Core orders with live status + Cancel, and the history. */
import React, { useEffect, useState } from 'react';
import { getApiBaseUrl } from '../config';

interface CoreOrder {
    id: number; symbol: string; side: 'buy' | 'sell'; qty: number; limitPrice: number; keepCash: boolean;
    status: string; filledQty: number | null; filledPrice: number | null; createdAt: string; etDate: string; open: boolean;
    runAt?: string | null; skipReason?: string | null; parentId?: number | null; tif?: 'day' | 'gtc';
}

/** Multi-day order (2026-12-24): the app re-sends a day limit order each trading day until target or end date. */
interface Standing {
    id: number; symbol: string; side: 'buy' | 'sell'; limitPrice: number; keepCash: boolean; whenMode: string;
    startDay: string; endDay: string; status: string; endReason: string | null; sentDays: number; createdAt: string;
    filledQty: number; avgPrice: number | null;
    mode?: 'pending' | 'gtc' | 'daily'; gtcQty?: number | null; gtcStatus?: string | null;
}
const STANDING: Record<string, { label: string; cls: string }> = {
    active: { label: 'Active', cls: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-300' },
    ending: { label: 'Canceling at Alpaca…', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
    done: { label: 'Target reached', cls: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300' },
    expired: { label: 'Ended', cls: 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-200' },
    canceled: { label: 'Canceled', cls: 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-200' },
    stopped: { label: 'Stopped', cls: 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300' },
};
const dayFmt = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const sendTime = (w: string) => /^\d/.test(w) ? `${w} ET` : '9:35 AM ET';

const money = (v: number | null | undefined) =>
    v == null ? '—' : `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const STATUS: Record<string, { label: string; cls: string }> = {
    new: { label: 'Waiting', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
    accepted: { label: 'Waiting', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
    pending_new: { label: 'Waiting', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
    scheduled: { label: 'Scheduled', cls: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-300' },
    skipped: { label: 'Not sent', cls: 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300' },
    submitting: { label: 'Sending', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
    partially_filled: { label: 'Partly filled', cls: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300' },
    pending_cancel: { label: 'Cancelling', cls: 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-200' },
    filled: { label: 'Filled', cls: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300' },
    expired: { label: 'Expired', cls: 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-200' },
    canceled: { label: 'Canceled', cls: 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-200' },
    rejected: { label: 'Rejected', cls: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300' },
    failed: { label: 'Not placed', cls: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300' },
};

export default function CoreOrdersPanel({ refreshKey, onChanged }: { refreshKey: number; onChanged: (msg: string, ok: boolean) => void }) {
    const [orders, setOrders] = useState<CoreOrder[] | null>(null);
    const [busy, setBusy] = useState<number | null>(null);
    const [standing, setStanding] = useState<Standing[]>([]);
    const [busyS, setBusyS] = useState<number | null>(null);
    const headers = () => ({ 'Authorization': `Bearer ${localStorage.getItem('token')}`, 'Content-Type': 'application/json' });

    const load = async () => {
        try {
            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/manual/orders`, { headers: headers() });
            if (res.ok) { const d = await res.json(); setOrders(d.orders || []); setStanding(d.standing || []); }
        } catch (_) { /* keep the last list */ }
    };
    useEffect(() => { load(); const t = setInterval(load, 30000); return () => clearInterval(t); }, [refreshKey]);

    const cancel = async (o: CoreOrder) => {
        if (!window.confirm(o.tif === 'gtc'
            ? `Cancel your multi-day ${o.side} of ${o.symbol} held at Alpaca (${o.qty} shares at ${money(o.limitPrice)})? Shares already ${o.side === 'buy' ? 'bought' : 'sold'} stay.`
            : o.parentId
            ? `Skip today for your multi-day ${o.side} of ${o.symbol}? Only today's order is canceled; the multi-day order goes on from the next trading day. (To stop it completely, use Cancel in "Multi-day orders".)`
            : `Cancel your ${o.status === 'scheduled' ? 'scheduled ' : ''}${o.side} order for ${o.qty} ${o.symbol} at ${money(o.limitPrice)}?`)) return;
        setBusy(o.id);
        try {
            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/manual/orders/${o.id}/cancel`, { method: 'POST', headers: headers() });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Cancel failed');
            setOrders(data.orders || []);
            onChanged(o.status === 'scheduled' ? `Scheduled ${o.symbol} order canceled — nothing was sent.` : `Cancel sent for ${o.symbol}.`, true);
        } catch (e: any) { onChanged(e.message, false); await load(); } finally { setBusy(null); }
    };

    const cancelStanding = async (s: Standing) => {
        if (!window.confirm(`Stop your multi-day ${s.side} of ${s.symbol} at ${money(s.limitPrice)}? Today's order, if any, is canceled too. Shares already bought or sold stay.`)) return;
        setBusyS(s.id);
        try {
            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/manual/standing/${s.id}/cancel`, { method: 'POST', headers: headers() });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Cancel failed');
            onChanged(`Multi-day ${s.symbol} order stopped.`, true);
        } catch (e: any) { onChanged(e.message, false); } finally { setBusyS(null); await load(); }
    };

    if (!orders) return null;
    const open = orders.filter(o => o.open), past = orders.filter(o => !o.open);

    return (
        <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 p-6">
            <h3 className="text-md font-semibold text-slate-900 dark:text-white mb-1">Core orders</h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mb-4">
                Orders you placed with &quot;Sell down / Buy up to target&quot;. Scheduled orders wait in the app until their time, then go to the broker after a fresh check. Status updates live from the broker; you also get a Telegram message when an order is sent, fills, expires or is not sent. Day orders expire at the close. Multi-day orders of one whole share or more wait at Alpaca as one good-till-canceled order; smaller ones send a fresh day order each trading day until the stock reaches its target or the end date.
            </p>
            {!!standing.length && (
                <div className="mb-5">
                    <div className="text-sm font-medium text-slate-700 dark:text-slate-200 mb-1">Multi-day orders</div>
                    <div className="overflow-x-auto">
                        <table className="w-full text-sm">
                            <thead>
                                <tr className="text-left text-slate-500 dark:text-slate-400">
                                    <th className="pb-2">Order</th><th className="pb-2">Limit</th><th className="pb-2">Runs</th>
                                    <th className="pb-2">Filled so far</th><th className="pb-2">Status</th><th className="pb-2"></th>
                                </tr>
                            </thead>
                            <tbody>
                                {standing.map(s => {
                                    const st = STANDING[s.status] || { label: s.status, cls: STANDING.expired.cls };
                                    return (
                                        <tr key={s.id} className="border-t border-slate-100 dark:border-slate-700">
                                            <td className="py-2 whitespace-nowrap">
                                                <span className={s.side === 'buy' ? 'text-green-600' : 'text-red-600'}>{s.side === 'buy' ? 'Buy up' : 'Sell down'}</span> {s.symbol}
                                                {s.side === 'sell' && s.keepCash ? <span className="text-xs text-slate-500"> · kept as cash</span> : null}
                                            </td>
                                            <td className="py-2">{money(s.limitPrice)}</td>
                                            <td className="py-2 whitespace-nowrap text-xs">
                                                {dayFmt(s.startDay)} → {dayFmt(s.endDay)}
                                                <div className="text-slate-500 dark:text-slate-400">{s.mode === 'gtc'
                                                    ? `${s.gtcQty ?? '?'} whole shares held at Alpaca`
                                                    : s.mode === 'pending'
                                                        ? (s.status === 'active' ? `placed at Alpaca on ${dayFmt(s.startDay)}` : 'not placed')
                                                        : `daily at ${sendTime(s.whenMode)} · sent ${s.sentDays} day${s.sentDays === 1 ? '' : 's'}`}</div>
                                            </td>
                                            <td className="py-2 whitespace-nowrap">{s.filledQty ? `${s.filledQty} @ ${money(s.avgPrice)}` : '—'}</td>
                                            <td className="py-2">
                                                <span className={`px-2 py-0.5 rounded-full text-xs whitespace-nowrap ${st.cls}`}>{st.label}</span>
                                                {s.status !== 'active' && s.endReason && <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 max-w-xs">{s.endReason}</div>}
                                            </td>
                                            <td className="py-2 text-right">
                                                {s.status === 'active' && (
                                                    <button onClick={() => cancelStanding(s)} disabled={busyS === s.id}
                                                        className="px-2 py-1 rounded-lg text-xs bg-slate-100 hover:bg-slate-200 dark:bg-slate-700 disabled:opacity-40">
                                                        {busyS === s.id ? 'Cancelling…' : 'Cancel'}
                                                    </button>
                                                )}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                    {!!orders.length && <div className="text-sm font-medium text-slate-700 dark:text-slate-200 mt-5 mb-1">Daily orders</div>}
                </div>
            )}
            {!orders.length && !standing.length && <div className="text-sm text-slate-500 dark:text-slate-400">No Core orders yet.</div>}
            {!!orders.length && (
                <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                        <thead>
                            <tr className="text-left text-slate-500 dark:text-slate-400">
                                <th className="pb-2">Date</th><th className="pb-2">Order</th><th className="pb-2">Limit</th>
                                <th className="pb-2">Filled</th><th className="pb-2">Status</th><th className="pb-2"></th>
                            </tr>
                        </thead>
                        <tbody>
                            {[...open, ...past].map(o => {
                                const st = STATUS[o.status] || { label: o.status, cls: 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-200' };
                                return (
                                    <tr key={o.id} className="border-t border-slate-100 dark:border-slate-700">
                                        <td className="py-2 whitespace-nowrap">{new Date(o.createdAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</td>
                                        <td className="py-2 whitespace-nowrap">
                                            <span className={o.side === 'buy' ? 'text-green-600' : 'text-red-600'}>{o.side === 'buy' ? 'Buy' : 'Sell'}</span> {o.qty > 0 ? `${o.status === 'scheduled' ? '≈' : ''}${o.qty} ` : ''}{o.symbol}
                                            {o.side === 'sell' && o.keepCash ? <span className="text-xs text-slate-500"> · kept as cash</span> : null}
                                            {o.tif === 'gtc' ? <span className="text-xs text-indigo-600 dark:text-indigo-300"> · multi-day, held at Alpaca</span>
                                                : o.parentId ? <span className="text-xs text-indigo-600 dark:text-indigo-300"> · multi-day</span> : null}
                                        </td>
                                        <td className="py-2">{money(o.limitPrice)}</td>
                                        <td className="py-2 whitespace-nowrap">{o.filledQty ? `${o.filledQty} @ ${money(o.filledPrice)}` : '—'}</td>
                                        <td className="py-2">
                                            <span className={`px-2 py-0.5 rounded-full text-xs whitespace-nowrap ${st.cls}`}>{st.label}</span>
                                            {o.status === 'scheduled' && o.runAt && (
                                                <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                                                    sends {new Date(o.runAt).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} ET
                                                </div>
                                            )}
                                            {o.status === 'skipped' && o.skipReason && <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 max-w-xs">{o.skipReason}</div>}
                                        </td>
                                        <td className="py-2 text-right">
                                            {o.open && o.status !== 'submitting' && o.status !== 'pending_cancel' && (
                                                <button onClick={() => cancel(o)} disabled={busy === o.id}
                                                    className="px-2 py-1 rounded-lg text-xs bg-slate-100 hover:bg-slate-200 dark:bg-slate-700 disabled:opacity-40">
                                                    {busy === o.id ? 'Cancelling…' : o.parentId && o.tif !== 'gtc' ? 'Skip today' : 'Cancel'}
                                                </button>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
}
