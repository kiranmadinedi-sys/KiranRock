'use client';

/** Core orders (2026-12-23): open manual Core orders with live status + Cancel, and the history. */
import React, { useEffect, useState } from 'react';
import { getApiBaseUrl } from '../config';

interface CoreOrder {
    id: number; symbol: string; side: 'buy' | 'sell'; qty: number; limitPrice: number; keepCash: boolean;
    status: string; filledQty: number | null; filledPrice: number | null; createdAt: string; etDate: string; open: boolean;
}

const money = (v: number | null | undefined) =>
    v == null ? '—' : `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const STATUS: Record<string, { label: string; cls: string }> = {
    new: { label: 'Waiting', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
    accepted: { label: 'Waiting', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
    pending_new: { label: 'Waiting', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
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
    const headers = () => ({ 'Authorization': `Bearer ${localStorage.getItem('token')}`, 'Content-Type': 'application/json' });

    const load = async () => {
        try {
            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/manual/orders`, { headers: headers() });
            if (res.ok) setOrders((await res.json()).orders || []);
        } catch (_) { /* keep the last list */ }
    };
    useEffect(() => { load(); const t = setInterval(load, 30000); return () => clearInterval(t); }, [refreshKey]);

    const cancel = async (o: CoreOrder) => {
        if (!window.confirm(`Cancel your ${o.side} order for ${o.qty} ${o.symbol} at ${money(o.limitPrice)}?`)) return;
        setBusy(o.id);
        try {
            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/manual/orders/${o.id}/cancel`, { method: 'POST', headers: headers() });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Cancel failed');
            setOrders(data.orders || []);
            onChanged(`Cancel sent for ${o.symbol}.`, true);
        } catch (e: any) { onChanged(e.message, false); await load(); } finally { setBusy(null); }
    };

    if (!orders) return null;
    const open = orders.filter(o => o.open), past = orders.filter(o => !o.open);

    return (
        <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 p-6">
            <h3 className="text-md font-semibold text-slate-900 dark:text-white mb-1">Core orders</h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mb-4">
                Orders you placed with &quot;Sell down / Buy up to target&quot;. Status updates live from the broker; you also get a Telegram message when a waiting order fills or expires. Day orders expire at the close.
            </p>
            {!orders.length && <div className="text-sm text-slate-500 dark:text-slate-400">No Core orders yet.</div>}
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
                                            <span className={o.side === 'buy' ? 'text-green-600' : 'text-red-600'}>{o.side === 'buy' ? 'Buy' : 'Sell'}</span> {o.qty} {o.symbol}
                                            {o.side === 'sell' && o.keepCash ? <span className="text-xs text-slate-500"> · kept as cash</span> : null}
                                        </td>
                                        <td className="py-2">{money(o.limitPrice)}</td>
                                        <td className="py-2 whitespace-nowrap">{o.filledQty ? `${o.filledQty} @ ${money(o.filledPrice)}` : '—'}</td>
                                        <td className="py-2"><span className={`px-2 py-0.5 rounded-full text-xs ${st.cls}`}>{st.label}</span></td>
                                        <td className="py-2 text-right">
                                            {o.open && o.status !== 'submitting' && o.status !== 'pending_cancel' && (
                                                <button onClick={() => cancel(o)} disabled={busy === o.id}
                                                    className="px-2 py-1 rounded-lg text-xs bg-slate-100 hover:bg-slate-200 dark:bg-slate-700 disabled:opacity-40">
                                                    {busy === o.id ? 'Cancelling…' : 'Cancel'}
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
