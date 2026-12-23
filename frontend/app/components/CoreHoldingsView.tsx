'use client';

import React, { useEffect, useState } from 'react';
import { getApiBaseUrl } from '../config';
import CoreOrderDialog from './CoreOrderDialog';
import CoreOrdersPanel from './CoreOrdersPanel';
import CoreGuidance from './CoreGuidance';
import CoreWatchlist from './CoreWatchlist';

interface CoreHolding {
    symbol: string;
    targetPct: number;
    targetUsd: number | null;
    qty: number;
    avgPrice: number | null;
    price: number | null;
    value: number;
    unrealizedPl: number;
    currentPct: number | null;
    priceAsOf?: string | null;
    priceSource?: string | null;
}

interface Slice { usd: number; pct: number | null; count?: number }
interface Benchmark {
    since: string | null; through?: string | null; tradingDays: number; note?: string;
    corePct?: number; spyPct?: number; tbillPct?: number; vsSpyPp?: number; vsTbillPp?: number; rfPct?: number;
    coreMaxDrawdownPct?: number; spyMaxDrawdownPct?: number; dividendsUsd?: number; newMoneyUsd?: number; dividendsKnown?: boolean;
    sameDepositsInSpy?: { coreUsd: number; spyUsd: number; diffUsd: number } | null;
}

interface CoreStatus {
    settings: { enabled: boolean; cashReservePct: number; heldCashUsd?: number };
    equity: number | null;
    cash: number | null;
    totalTargetPct: number;
    holdings: CoreHolding[];
    totals: { value: number; unrealizedPl: number; cost: number };
    breakdown?: { core: Slice; sweep: Slice; swing: Slice; cash: Slice; options?: Slice & { collateralUsd?: number }; freeCashUsd?: number; other: Slice } | null;
    limits: { maxSymbols: number; maxTotalPct: number; maxSinglePct: number };
    addons?: {
        sweep?: { enabled: boolean; qty: number; symbol: string; allowed: boolean };
        drawdown?: { peakIndex: number | null; alertedLevel: number };
        dividends?: { total: number; bySymbol: Record<string, number>; error?: string };
        longTerm?: Record<string, { firstBuy: string; longTermFrom: string }>;
        error?: string;
    };
}

interface EditRow { symbol: string; targetPct: string }

// Negative amounts print as "−$10.14", not "$-10.14".
const money = (v: number | null | undefined) =>
    v == null ? '—' : `${v < -0.004 ? '−' : ''}$${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct1 = (v: number | null | undefined) => (v == null ? '—' : `${Number(v).toFixed(1)}%`);
const num = (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 4 });

export default function CoreHoldingsView() {
    const [status, setStatus] = useState<CoreStatus | null>(null);
    const [bench, setBench] = useState<Benchmark | null>(null);
    const [rows, setRows] = useState<EditRow[]>([]);
    const [reserve, setReserve] = useState('25');
    const [release, setRelease] = useState<string[]>([]);
    const [dirty, setDirty] = useState(false);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
    const [order, setOrder] = useState<{ symbol: string; side: 'sell' | 'buy' } | null>(null);
    const [ordersKey, setOrdersKey] = useState(0);

    const authHeaders = () => ({ 'Authorization': `Bearer ${localStorage.getItem('token')}`, 'Content-Type': 'application/json' });

    const loadData = async (resetForm = false) => {
        try {
            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/status`, { headers: authHeaders() });
            if (!res.ok) throw new Error(`Status fetch failed: ${res.status}`);
            const data: CoreStatus = await res.json();
            setStatus(data);
            fetch(`${getApiBaseUrl()}/api/core-holdings/benchmark`, { headers: authHeaders() })
                .then(r => (r.ok ? r.json() : null)).then(setBench).catch(() => {});
            if (resetForm) {
                setRows(data.holdings.map(h => ({ symbol: h.symbol, targetPct: String(h.targetPct) })));
                setReserve(String(data.settings.cashReservePct));
                setRelease([]);
                setDirty(false);
            }
            setError(null);
        } catch (e: any) {
            setError(e.message || 'Failed to load core holdings');
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        loadData(true);
        const interval = setInterval(() => loadData(false), 30000); // live values refresh; the form is left alone
        return () => clearInterval(interval);
    }, []);

    const flash = (type: 'success' | 'error', text: string, ms = 5000) => {
        setMessage({ type, text });
        setTimeout(() => setMessage(null), ms);
    };

    const toggleEnabled = async () => {
        if (!status) return;
        const enabled = !status.settings.enabled;
        setSaving(true);
        try {
            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/enable`, {
                method: 'POST', headers: authHeaders(), body: JSON.stringify({ enabled })
            });
            if (!res.ok) throw new Error('Failed to update');
            setStatus({ ...status, settings: { ...status.settings, enabled } });
            flash('success', enabled
                ? 'Core holdings on — buys toward your targets once a trading day after 10:00 AM ET'
                : 'Core buying paused — existing core positions are kept and still protected from the swing bot');
        } catch (e: any) {
            flash('error', e.message || 'Failed to update');
        } finally {
            setSaving(false);
        }
    };

    const releaseHeldCash = async () => {
        try {
            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/manual/release-cash`, { method: 'POST', headers: authHeaders() });
            if (!res.ok) throw new Error('Failed to release');
            flash('success', 'Released — Core can reinvest that cash at its next daily run (after 10:00 AM ET on a trading day).');
            await loadData(false);
        } catch (e: any) { flash('error', e.message || 'Failed to release'); }
    };

    const heldSymbols = new Set((status?.holdings || []).filter(h => h.qty > 0).map(h => h.symbol));
    const editedSymbols = new Set(rows.map(r => r.symbol.trim().toUpperCase()).filter(Boolean));
    const removedHeld = Array.from(heldSymbols).filter(s => !editedSymbols.has(s));
    const totalPct = rows.reduce((s, r) => s + (parseFloat(r.targetPct) || 0), 0);
    const maxTotal = status?.limits.maxTotalPct ?? 80;

    const updateRow = (i: number, key: keyof EditRow, value: string) => {
        const next = rows.slice();
        next[i] = { ...next[i], [key]: key === 'symbol' ? value.toUpperCase() : value };
        setRows(next); setDirty(true);
    };
    const addRow = () => { setRows([...rows, { symbol: '', targetPct: '10' }]); setDirty(true); };
    const removeRow = (i: number) => { setRows(rows.filter((_, k) => k !== i)); setDirty(true); };
    const toggleRelease = (sym: string) =>
        setRelease(release.includes(sym) ? release.filter(s => s !== sym) : [...release, sym]);

    const saveConfig = async () => {
        setSaving(true);
        try {
            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/config`, {
                method: 'PUT', headers: authHeaders(),
                body: JSON.stringify({
                    cashReservePct: parseFloat(reserve),
                    holdings: rows.filter(r => r.symbol.trim()).map(r => ({ symbol: r.symbol.trim().toUpperCase(), targetPct: parseFloat(r.targetPct) || 0 })),
                    releaseSymbols: release,
                })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Failed to save settings');
            flash('success', data.released?.length
                ? `Saved. Released to the swing bot: ${data.released.join(', ')}`
                : 'Core holdings settings saved');
            await loadData(true);
        } catch (e: any) {
            flash('error', e.message || 'Failed to save settings', 9000);
        } finally {
            setSaving(false);
        }
    };

    if (loading) return <div className="p-6 text-slate-500 dark:text-slate-400">Loading core holdings...</div>;
    if (error) return <div className="p-6 text-red-600 dark:text-red-400">Error: {error}</div>;
    if (!status) return null;

    const plPct = status.totals.cost > 0 ? status.totals.unrealizedPl / status.totals.cost * 100 : 0;
    const corePct = status.equity ? status.totals.value / status.equity * 100 : 0;
    const inputBase = 'px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-xl bg-white dark:bg-slate-800 text-slate-900 dark:text-white';

    return (
        <div className="space-y-6">
            {message && (
                <div className={`px-4 py-3 rounded-xl text-sm font-medium ${message.type === 'success' ? 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300' : 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300'}`}>
                    {message.text}
                </div>
            )}

            {/* Enable/disable + summary */}
            <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 p-6">
                <div className="flex items-center justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2">
                            <h2 className="text-lg font-semibold text-slate-900 dark:text-white">Overview</h2>
                            <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${status.settings.enabled
                                ? 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300'
                                : 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'}`}>
                                {status.settings.enabled ? 'Core is ON' : 'Core is OFF'}
                            </span>
                        </div>
                        <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                            {status.settings.enabled
                                ? 'Buys toward your targets once each trading day after 10:00 AM ET. Never sells by itself.'
                                : 'Buying is paused. Shares already held are kept and stay protected from the swing bot.'}
                        </p>
                    </div>
                    <button
                        onClick={toggleEnabled}
                        disabled={saving}
                        className={`px-5 py-2.5 rounded-xl font-medium transition-colors ${status.settings.enabled
                            ? 'bg-red-100 text-red-700 hover:bg-red-200 dark:bg-red-900/40 dark:text-red-300'
                            : 'bg-green-600 text-white hover:bg-green-700'}`}
                    >
                        {saving ? 'Saving...' : status.settings.enabled ? 'Pause Buying' : 'Enable'}
                    </button>
                </div>

                {/* 2026-12-20: a user set targets but never pressed Enable, and believed Core was buying. */}
                {!status.settings.enabled && status.totalTargetPct > 0 && (
                    <div className="mt-4 p-3 rounded-xl border border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-200 text-sm">
                        <strong>Core is OFF</strong>: nothing on this list will be bought, even with targets set
                        ({status.totalTargetPct}% in total). Press <strong>Enable</strong> to start buying toward the targets
                        after 10:00 AM ET on trading days. Shares you already hold here are still kept and never sold.
                    </div>
                )}

                <div className="mt-4 grid grid-cols-2 md:grid-cols-4 gap-4">
                    <div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">Core Value</div>
                        <div className="text-xl font-semibold text-slate-900 dark:text-white">{money(status.totals.value)}</div>
                    </div>
                    <div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">Unrealized P&L</div>
                        <div className={`text-xl font-semibold ${status.totals.unrealizedPl >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                            {money(status.totals.unrealizedPl)} ({plPct.toFixed(1)}%)
                        </div>
                    </div>
                    <div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">Core / Account</div>
                        <div className="text-xl font-semibold text-slate-900 dark:text-white">{corePct.toFixed(1)}% <span className="text-sm text-slate-500">of {status.totalTargetPct}% target</span></div>
                    </div>
                    <div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">Account Equity / Cash</div>
                        <div className="text-xl font-semibold text-slate-900 dark:text-white">{money(status.equity)}</div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">cash {money(status.cash)}</div>
                    </div>
                </div>

                {status.breakdown && (() => {
                    const b = status.breakdown;
                    const parts: { label: string; s: Slice; color: string; hint: string }[] = [
                        { label: 'Core', s: b.core, color: 'bg-blue-500', hint: 'long-term holdings, never sold automatically' },
                        { label: `Swing (${b.swing.count ?? 0} stocks)`, s: b.swing, color: 'bg-amber-500', hint: 'short-term trades run by the swing bot' },
                        { label: 'Cash-sweep SGOV', s: b.sweep, color: 'bg-teal-500', hint: 'parked cash, sold back when swing needs it (paper only)' },
                        { label: 'Cash', s: b.cash, color: 'bg-slate-400', hint: b.options?.collateralUsd
                            ? `${money(b.options.collateralUsd)} is held back as collateral for sold puts — free to use: ${money(b.freeCashUsd ?? 0)}`
                            : `includes the ${status.settings.cashReservePct}% kept free for swing` },
                    ].filter(p => p.s.usd > 0.5 || p.label === 'Cash');
                    if (b.options && b.options.count) parts.push({ label: `Sold puts (${b.options.count})`, s: b.options, color: 'bg-rose-400',
                        hint: 'negative = what it would cost to buy them back today; this is subtracted from the account' });
                    return (
                        <div className="mt-5">
                            <div className="text-xs text-slate-500 dark:text-slate-400 mb-1">Where every dollar of the account is</div>
                            <div className="flex h-3 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700">
                                {parts.map(p => <div key={p.label} className={p.color} style={{ width: `${Math.max(0, p.s.pct ?? 0)}%` }} title={`${p.label}: ${money(p.s.usd)}`} />)}
                            </div>
                            <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-2 text-xs">
                                {parts.map(p => (
                                    <div key={p.label} className="flex items-start gap-2">
                                        <span className={`mt-1 inline-block h-2 w-2 rounded-full ${p.color}`} />
                                        <div>
                                            <div className="text-slate-900 dark:text-white font-medium">{p.label}: {money(p.s.usd)} ({p.s.pct ?? 0}%)</div>
                                            <div className="text-slate-500 dark:text-slate-400">{p.hint}</div>
                                        </div>
                                    </div>
                                ))}
                            </div>
                            {Math.abs(b.other.usd) >= 5 && (
                                <div className="mt-2 text-xs text-amber-600 dark:text-amber-400">
                                    {money(b.other.usd)} doesn&apos;t match any position or cash right now — usually a trade still settling. If it stays, tell the admin.
                                </div>
                            )}
                        </div>
                    );
                })()}
            </div>

            {/* Positions */}
            {status.holdings.length > 0 && (
                <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 p-6">
                    <h3 className="text-md font-semibold text-slate-900 dark:text-white mb-4">Positions</h3>
                    <div className="overflow-x-auto">
                        <table className="w-full text-sm whitespace-nowrap">
                            <thead>
                                <tr className="text-slate-500 dark:text-slate-400 text-xs uppercase tracking-wide">
                                    <th className="pb-2 pr-4 text-left">Symbol</th>
                                    <th className="pb-2 px-3 text-right">Target</th>
                                    <th className="pb-2 px-3 text-right">Now</th>
                                    <th className="pb-2 px-3 text-right">Shares</th>
                                    <th className="pb-2 px-3 text-right">Avg price</th>
                                    <th className="pb-2 px-3 text-right">Price</th>
                                    <th className="pb-2 px-3 text-right">Value</th>
                                    <th className="pb-2 px-3 text-right">P&amp;L</th>
                                    <th className="pb-2 px-3 text-right">Dividends</th>
                                    <th className="pb-2 px-3 text-left" title="US long-term holding period: held more than one year (first lot). Not tax advice.">Long-term from</th>
                                    <th className="pb-2 pl-3 text-left" title="Manual orders with your own limit price. Core never sells by itself.">Trade</th>
                                </tr>
                            </thead>
                            <tbody className="tabular-nums">
                                {status.holdings.map(h => {
                                    const plPctRow = h.avgPrice && h.qty > 0 ? h.unrealizedPl / (h.avgPrice * h.qty) * 100 : null;
                                    return (
                                    <tr key={h.symbol} className="border-t border-slate-100 dark:border-slate-700 text-slate-700 dark:text-slate-200">
                                        <td className="py-2 pr-4 font-semibold text-slate-900 dark:text-white">{h.symbol}</td>
                                        <td className="py-2 px-3 text-right">
                                            <div>{pct1(h.targetPct)}{h.targetPct === 0 ? <span className="ml-1 text-xs text-slate-500">hold only</span> : null}</div>
                                            {h.targetPct > 0 && <div className="text-xs text-slate-500 dark:text-slate-400">{money(h.targetUsd)}</div>}
                                        </td>
                                        <td className="py-2 px-3 text-right">{pct1(h.currentPct)}</td>
                                        <td className="py-2 px-3 text-right">{num(h.qty)}</td>
                                        <td className="py-2 px-3 text-right">{money(h.avgPrice)}</td>
                                        <td className="py-2 px-3 text-right">{money(h.price)}</td>
                                        <td className="py-2 px-3 text-right font-medium text-slate-900 dark:text-white">{money(h.value)}</td>
                                        <td className={`py-2 px-3 text-right ${h.unrealizedPl >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                                            {h.qty > 0 ? <>
                                                <div>{h.unrealizedPl > 0.004 ? '+' : ''}{money(h.unrealizedPl)}</div>
                                                {plPctRow != null && <div className="text-xs">{plPctRow >= 0 ? '+' : '−'}{Math.abs(plPctRow).toFixed(1)}%</div>}
                                            </> : '—'}
                                        </td>
                                        <td className="py-2 px-3 text-right">{money(status.addons?.dividends?.bySymbol?.[h.symbol] ?? 0)}</td>
                                        <td className="py-2 px-3">{status.addons?.longTerm?.[h.symbol]?.longTermFrom ?? '—'}</td>
                                        <td className="py-2 pl-3">
                                            {h.targetPct > 0 && h.targetUsd != null && h.value - h.targetUsd >= 50 && (
                                                <button onClick={() => setOrder({ symbol: h.symbol, side: 'sell' })}
                                                    className="px-2 py-1 rounded-lg text-xs bg-red-100 text-red-700 hover:bg-red-200 dark:bg-red-900/40 dark:text-red-300">Sell down to target</button>
                                            )}
                                            {h.targetPct > 0 && h.targetUsd != null && h.targetUsd - h.value >= 50 && (
                                                <button onClick={() => setOrder({ symbol: h.symbol, side: 'buy' })}
                                                    className="px-2 py-1 rounded-lg text-xs bg-green-100 text-green-700 hover:bg-green-200 dark:bg-green-900/40 dark:text-green-300">Buy up to target</button>
                                            )}
                                        </td>
                                    </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                    {(status.settings.heldCashUsd ?? 0) > 0.005 && (
                        <div className="mt-3 flex items-center gap-3 text-sm text-slate-700 dark:text-slate-200">
                            <span>Cash set aside from Core sales: <b>{money(status.settings.heldCashUsd ?? 0)}</b> — Core won&apos;t reinvest it.</span>
                            <button onClick={releaseHeldCash} className="px-2 py-1 rounded-lg text-xs bg-slate-100 dark:bg-slate-700">Release</button>
                        </div>
                    )}
                    {order && (
                        <CoreOrderDialog symbol={order.symbol} side={order.side} onClose={() => setOrder(null)}
                            onDone={msg => { setOrder(null); flash('success', msg, 9000); loadData(false); setOrdersKey(k => k + 1); }} />
                    )}
                    {(() => {
                        const h = status.holdings.find(x => x.priceAsOf);
                        if (!h?.priceAsOf) return null;
                        const t = new Date(h.priceAsOf);
                        return (
                            <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">
                                Prices from {h.priceSource || 'broker'} as of {t.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}. All rows use the same moment.
                                {' '}The watchlist uses each stock&apos;s last daily close, so its prices can differ from these.
                            </p>
                        );
                    })()}
                </div>
            )}

            {/* Core orders (2026-12-23): open orders with live status + Cancel, and history */}
            <CoreOrdersPanel refreshKey={ordersKey} onChanged={(msg, ok) => { flash(ok ? 'success' : 'error', msg, 7000); loadData(false); }} />

            {/* Core vs SPY vs T-bills (2026-11-16) */}
            {bench && (
                <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 p-6">
                    <h3 className="text-md font-semibold text-slate-900 dark:text-white mb-1">Is core beating just buying SPY?</h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mb-4">
                        Tracks what each dollar in core earned, compared with the S&amp;P 500 (SPY) and safe T-bills. New buys are not counted as gains. One week means little — judge it over many months.
                    </p>
                    {!bench.tradingDays ? (
                        <div className="text-sm text-slate-500 dark:text-slate-400">Tracking started{bench.since ? ` ${bench.since}` : ''}. Results appear after the second trading day.</div>
                    ) : (
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
                            {([['Core', bench.corePct], ['S&P 500 (SPY)', bench.spyPct], [`T-bills (${bench.rfPct}%/yr)`, bench.tbillPct]] as [string, number | undefined][]).map(([l, v]) => (
                                <div key={l}>
                                    <div className="text-xs text-slate-500 dark:text-slate-400">{l}</div>
                                    <div className={`text-xl font-semibold ${(v ?? 0) >= 0 ? 'text-green-600' : 'text-red-600'}`}>{(v ?? 0) >= 0 ? '+' : ''}{(v ?? 0).toFixed(2)}%</div>
                                </div>
                            ))}
                            <div>
                                <div className="text-xs text-slate-500 dark:text-slate-400">Core vs SPY</div>
                                <div className={`text-xl font-semibold ${(bench.vsSpyPp ?? 0) >= 0 ? 'text-green-600' : 'text-red-600'}`}>{(bench.vsSpyPp ?? 0) >= 0 ? 'ahead ' : 'behind '}{Math.abs(bench.vsSpyPp ?? 0).toFixed(2)} pts</div>
                                <div className="text-xs text-slate-500 dark:text-slate-400">since {bench.since} · {bench.tradingDays} trading days</div>
                            </div>
                        </div>
                    )}
                    {!!bench.tradingDays && (
                        <div className="mt-4 grid grid-cols-1 md:grid-cols-3 gap-3 text-xs text-slate-600 dark:text-slate-300">
                            <div>Worst drop from a high: core {bench.coreMaxDrawdownPct}% · SPY {bench.spyMaxDrawdownPct}%</div>
                            <div>Dividends received: {money(bench.dividendsUsd ?? 0)}{bench.dividendsKnown === false ? ' (dividend data unavailable — price only)' : ''} · new money added: {money(bench.newMoneyUsd ?? 0)} (not a gain)</div>
                            {bench.sameDepositsInSpy && (
                                <div>Same deposits into SPY on the same days: {money(bench.sameDepositsInSpy.spyUsd)} vs core {money(bench.sameDepositsInSpy.coreUsd)}</div>
                            )}
                            <div className="md:col-span-3 text-slate-500 dark:text-slate-400">
                                Both core and SPY include dividends. Give it about 3 months before a first read, and 6–12 months before changing targets. Swing trading is measured separately.
                            </div>
                        </div>
                    )}
                </div>
            )}

            {/* Guidance + watchlist (moved inside the view 2026-12-23 so the page reads top-down) */}
            <CoreGuidance holdings={status.holdings} />
            <CoreWatchlist />

            {/* Income, cash sweep, drawdown (2026-10-26) */}
            {status.addons && !status.addons.error && (
                <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 p-6">
                    <h3 className="text-md font-semibold text-slate-900 dark:text-white mb-4">Income &amp; protection</h3>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-sm">
                        <div>
                            <div className="text-xs text-slate-500 dark:text-slate-400">Dividends received (core)</div>
                            <div className="text-xl font-semibold text-slate-900 dark:text-white">{money(status.addons.dividends?.total ?? 0)}</div>
                            <div className="text-xs text-slate-500 dark:text-slate-400">{status.addons.dividends?.error || 'Reinvested by the daily top-up toward targets'}</div>
                        </div>
                        <div>
                            <div className="text-xs text-slate-500 dark:text-slate-400">Drawdown alerts</div>
                            <div className="text-slate-900 dark:text-white">Telegram at −10%, −15%, −20% from core&apos;s peak{status.addons.drawdown?.alertedLevel ? ` (last: −${status.addons.drawdown.alertedLevel}%)` : ''}</div>
                            <div className="text-xs text-slate-500 dark:text-slate-400">Information only — core never sells automatically</div>
                        </div>
                        <div>
                            <div className="text-xs text-slate-500 dark:text-slate-400">Cash sweep into {status.addons.sweep?.symbol} (T-bills)</div>
                            {status.addons.sweep?.allowed ? (
                                <label className="flex items-center gap-2 text-slate-900 dark:text-white">
                                    <input type="checkbox" checked={!!status.addons.sweep?.enabled} onChange={async e => {
                                        try {
                                            const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/sweep`, { method: 'PUT', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: e.target.checked }) });
                                            const d = await res.json();
                                            if (!res.ok) throw new Error(d.error || 'Failed');
                                            loadData();
                                        } catch (err: any) { setMessage({ type: 'error', text: err.message }); }
                                    }} />
                                    {status.addons.sweep?.enabled ? `On — ${(status.addons.sweep?.qty ?? 0).toFixed(2)} swept shares` : 'Off'}
                                </label>
                            ) : <div className="text-slate-500 dark:text-slate-400">Paper accounts only for now</div>}
                            <div className="text-xs text-slate-500 dark:text-slate-400">Idle cash above reserve + 5% earns T-bill yield; sold back when swing trading needs it</div>
                        </div>
                    </div>
                </div>
            )}

            {/* Settings */}
            <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 p-6">
                <h3 className="text-md font-semibold text-slate-900 dark:text-white mb-1">Settings</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mb-4">
                    Target = % of total account value. Set a stock to 0% to keep holding it without buying more.
                </p>

                <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
                    <div>
                        <table className="text-sm">
                            <thead>
                                <tr className="text-slate-500 dark:text-slate-400 text-xs uppercase tracking-wide">
                                    <th className="pb-2 text-left">Stock</th>
                                    <th className="pb-2 text-left">Target % of account</th>
                                    <th className="pb-2"></th>
                                </tr>
                            </thead>
                            <tbody>
                                {rows.map((r, i) => (
                                    <tr key={i}>
                                        <td className="py-1 pr-3">
                                            <input className={`${inputBase} w-28 uppercase`} placeholder="e.g. SPY" value={r.symbol} onChange={e => updateRow(i, 'symbol', e.target.value)} />
                                        </td>
                                        <td className="py-1 pr-3">
                                            <div className="flex items-center gap-2">
                                                <input type="number" min={0} max={status.limits.maxSinglePct} className={`${inputBase} w-24 text-right`} value={r.targetPct} onChange={e => updateRow(i, 'targetPct', e.target.value)} />
                                                <span className="text-sm text-slate-500">%</span>
                                            </div>
                                        </td>
                                        <td className="py-1 pl-2 text-left">
                                            <button onClick={() => removeRow(i)} title={`Remove ${r.symbol || 'row'}`} className="text-xs text-red-600 hover:underline">Remove</button>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                            <tfoot>
                                <tr className="border-t border-slate-200 dark:border-slate-700">
                                    <td className="pt-2 text-sm font-medium text-slate-700 dark:text-slate-300">Total</td>
                                    <td className={`pt-2 text-sm font-semibold ${totalPct > maxTotal ? 'text-red-600' : 'text-slate-900 dark:text-white'}`} colSpan={2}>
                                        {Math.round(totalPct * 100) / 100}% <span className="font-normal text-xs text-slate-500 dark:text-slate-400">(max {maxTotal}%, each stock up to {status.limits.maxSinglePct}%)</span>
                                    </td>
                                </tr>
                            </tfoot>
                        </table>
                        {rows.length < status.limits.maxSymbols && (
                            <button onClick={addRow} className="mt-3 px-3 py-1.5 rounded-lg text-sm bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-200">+ Add stock</button>
                        )}
                    </div>

                    <div>
                        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-2">Cash kept free for swing trading</label>
                        <div className="flex items-center gap-2">
                            <input type="number" min={10} max={80} className={`${inputBase} w-24 text-right`} value={reserve} onChange={e => { setReserve(e.target.value); setDirty(true); }} />
                            <span className="text-sm text-slate-500">% of account</span>
                        </div>
                        <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                            Core never buys into this cash. Between {10}% and {80}%.
                            {(status.settings.heldCashUsd ?? 0) > 0.005 ? ` Cash set aside from Core sales (${money(status.settings.heldCashUsd ?? 0)}) is kept free on top of this.` : ''}
                        </p>
                    </div>
                </div>

                {removedHeld.length > 0 && (
                    <div className="mt-4 p-4 rounded-xl bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 text-sm text-amber-900 dark:text-amber-200">
                        <b>You removed a stock you still hold.</b> Removing it hands the position to the swing bot, which may set a stop or sell it.
                        To keep holding it without buying more, set it to 0% instead.
                        {removedHeld.map(sym => (
                            <label key={sym} className="flex items-center gap-2 mt-2">
                                <input type="checkbox" checked={release.includes(sym)} onChange={() => toggleRelease(sym)} />
                                Yes, release {sym} to the swing bot
                            </label>
                        ))}
                    </div>
                )}

                <button
                    onClick={saveConfig}
                    disabled={saving || !dirty || totalPct > maxTotal}
                    className="mt-5 px-5 py-2.5 rounded-xl font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
                >
                    {saving ? 'Saving...' : 'Save Settings'}
                </button>
            </div>

            {/* How it works */}
            <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 p-6 text-sm text-slate-600 dark:text-slate-300 space-y-2">
                <h3 className="text-md font-semibold text-slate-900 dark:text-white mb-2">How it works</h3>
                <p>• Once each trading day after 10:00 AM ET, buys toward your targets using fractional shares (so a $40 gap can be filled even when one share costs $500), keeping the cash reserve free for the swing bot. Small gaps (under $50 or under 10% of the target) are left alone to avoid tiny orders. Large targets build up over a few days (per-order limit).</p>
                <p>• SGOV appears twice in the accounting: your <b>core SGOV target</b> is never sold, while <b>cash-sweep SGOV</b> (paper only) is tracked separately and is the only part sold back when swing trading needs cash.</p>
                <p>• <b>Never sells automatically.</b> Selling core is always your decision.</p>
                <p>• No stop-loss on core positions, and the swing bot never touches them — they don't count toward its position limit.</p>
                <p>• Core moves with the market: since 2023 the S&P 500's worst drop was about −19% and the Nasdaq's about −23%. Use money you can hold through that.</p>
            </div>
        </div>
    );
}
