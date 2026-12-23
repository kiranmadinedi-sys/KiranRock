'use client';

import React, { useEffect, useState } from 'react';
import { getApiBaseUrl } from '../config';

/**
 * Core guidance (2026-10-26): rule-based alerts with suggested actions. Actionable ones arrive as
 * approval popups (one tap). The scorecard shows how each rule's suggestions turned out — that
 * record decides whether a rule ever acts on its own.
 */
const STATUS_STYLE: Record<string, string> = {
    open: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
    approved: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300',
    ignored: 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-300',
    expired: 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-300',
    info: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
};
const LEVEL: Record<number, string> = { 0: 'Info only', 1: 'Alert + one-tap approval', 2: 'One-tap, tracked', 3: 'Automatic on paper', 4: 'Automatic on live (limited)' };

interface HoldingLite { symbol: string; targetPct: number; currentPct: number | null }
const DRIFT_PP = 10;            // same thresholds as backend coreGuidanceService
const SINGLE_STOCK_LIMIT_PCT = 10;

/**
 * 2026-12-23: the same alert repeats every few days (e.g. "V is 14%", "V is 16%"), and drift alerts
 * stayed on screen after a sell-down fixed them. Group repeats per rule + stock, show the newest with
 * a count, and say when today's Core numbers no longer meet the alert's condition.
 */
function nowNote(rule: string, symbol: string | null, holdings: HoldingLite[]): { text: string; resolved: boolean } | null {
    const h = symbol ? holdings.find(x => x.symbol === symbol) : null;
    if (!h || h.currentPct == null) return null;
    const now = `${Number(h.currentPct).toFixed(1)}%`;
    if (rule === 'drift') {
        const resolved = h.currentPct < h.targetPct + DRIFT_PP;
        return { resolved, text: resolved ? `Resolved — now ${now} vs ${h.targetPct}% target` : `Still ${now} vs ${h.targetPct}% target` };
    }
    if (rule === 'single_stock') {
        // Core share only; a swing position in the same stock would add to it.
        const resolved = h.currentPct <= SINGLE_STOCK_LIMIT_PCT;
        return { resolved, text: `Core part now ${now}${resolved ? ' (at or below the 10% line)' : ''}` };
    }
    return null;
}

export default function CoreGuidance({ holdings = [] }: { holdings?: HoldingLite[] }) {
    const [data, setData] = useState<any>(null);
    const [error, setError] = useState<string | null>(null);
    const [showAll, setShowAll] = useState(false);

    useEffect(() => {
        (async () => {
            try {
                const res = await fetch(`${getApiBaseUrl()}/api/core-holdings/guidance`, { headers: { 'Authorization': `Bearer ${localStorage.getItem('token')}` } });
                const d = await res.json();
                if (!res.ok) throw new Error(d.error || `Failed: ${res.status}`);
                setData(d);
            } catch (e: any) { setError(e.message); }
        })();
    }, []);

    const pct = (v: number | null | undefined) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${Number(v).toFixed(1)}%`);

    return (
        <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 p-6">
            <h3 className="text-md font-semibold text-slate-900 dark:text-white mb-1">Guidance</h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mb-4">
                Checked every trading day at 10:20 AM ET. Suggestions that change core arrive as approval popups — nothing changes without your OK.
                A rule only becomes automatic after its record below shows its suggestions beat doing nothing (and, for real money, after your approval).
            </p>
            {error && <div className="text-red-600">Error: {error}</div>}
            {!data ? (!error && <div className="text-slate-500">Loading...</div>) : (<>
                {(() => {
                    if (data.alerts.length === 0) return <div className="text-slate-500 dark:text-slate-400 mb-4">No guidance yet — the first check runs on the next trading day.</div>;
                    // alerts arrive newest first, so the first of each group is the latest
                    const groups: { latest: any; count: number; first: string }[] = [];
                    const byKey: Record<string, number> = {};
                    for (const a of data.alerts) {
                        const key = `${a.rule}|${a.symbol || a.title}`;
                        if (byKey[key] == null) { byKey[key] = groups.length; groups.push({ latest: a, count: 1, first: a.created_at }); }
                        else { const g = groups[byKey[key]]; g.count++; g.first = a.created_at; }
                    }
                    const rows = groups.map(g => ({ ...g, note: nowNote(g.latest.rule, g.latest.symbol, holdings) }));
                    // "Stay calm" reminders are about one earnings day; once it has passed they are history.
                    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
                    const isPast = (a: any) => a.rule === 'stay_calm' && (String(a.title).match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? '9999') < today;
                    const past = rows.filter(r => isPast(r.latest));
                    const active = rows.filter(r => !r.note?.resolved && !isPast(r.latest));
                    const resolved = rows.filter(r => r.note?.resolved);
                    const shown = showAll ? active : active.slice(0, 6);
                    const d = (t: string) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
                    return (
                        <div className="mb-6">
                            <div className="divide-y divide-slate-100 dark:divide-slate-700 border border-slate-100 dark:border-slate-700 rounded-xl">
                                {shown.map(({ latest: a, count, first, note }) => (
                                    <div key={a.id} className="p-3">
                                        <div className="flex items-center gap-2 flex-wrap">
                                            <span className={`px-2 py-0.5 rounded-full text-xs ${STATUS_STYLE[a.status] || STATUS_STYLE.info}`}>{a.status}</span>
                                            <span className="text-xs text-slate-500 dark:text-slate-400">
                                                {data.scorecard.rules[a.rule]?.label || a.rule} · {d(a.created_at)}
                                                {count > 1 ? ` · seen ${count} times since ${d(first)}` : ''}
                                            </span>
                                        </div>
                                        <div className="font-medium text-slate-900 dark:text-white mt-1">{a.title}</div>
                                        <div className="text-sm text-slate-600 dark:text-slate-300">{a.message}</div>
                                        {note && <div className="mt-1 text-xs font-medium text-amber-700 dark:text-amber-300">{note.text}</div>}
                                    </div>
                                ))}
                                {shown.length === 0 && <div className="p-3 text-sm text-slate-500 dark:text-slate-400">Nothing open right now.</div>}
                            </div>
                            {active.length > 6 && (
                                <button onClick={() => setShowAll(!showAll)} className="mt-2 text-xs text-blue-600 hover:underline">
                                    {showAll ? 'Show fewer' : `Show all ${active.length}`}
                                </button>
                            )}
                            {resolved.length > 0 && (
                                <div className="mt-3 text-xs text-slate-500 dark:text-slate-400">
                                    <span className="font-medium">No longer true today:</span>{' '}
                                    {resolved.map(r => `${r.latest.title} (${r.note!.text.replace(/^Resolved — /, '')})`).join(' · ')}
                                </div>
                            )}
                            {past.length > 0 && (
                                <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                                    <span className="font-medium">Past earnings reminders:</span>{' '}
                                    {past.map(r => r.latest.title.replace(' reports earnings on ', ' ')).join(' · ')}
                                </div>
                            )}
                        </div>
                    );
                })()}
                <h4 className="text-sm font-semibold text-slate-900 dark:text-white mb-2">Rule scorecard</h4>
                <div className="overflow-x-auto"><table className="w-full text-sm">
                    <thead><tr>{['Rule', 'Autonomy level', 'Alerts (by decision)', '1 month: suggestion vs SPY', '3 months: suggestion vs SPY'].map(h =>
                        <th key={h} className="pb-2 pr-4 text-left text-xs uppercase tracking-wide text-slate-500 dark:text-slate-400">{h}</th>)}</tr></thead>
                    <tbody>{Object.entries(data.scorecard.rules).map(([k, r]: [string, any]) => {
                        const counts = data.scorecard.counts.filter((c: any) => c.rule === k).map((c: any) => `${c.status} ${c.n}`).join(', ') || '—';
                        const out = (h: string) => data.scorecard.outcomes[h].filter((o: any) => o.rule === k)
                            .map((o: any) => `${o.status}: ${pct(o.avg_pct)} vs ${pct(o.spy_pct)} (${o.n})`).join(' · ') || 'not enough history yet';
                        return (
                            <tr key={k} className="border-t border-slate-100 dark:border-slate-700 align-top">
                                <td className="py-2 pr-4 font-medium text-slate-900 dark:text-white">{r.label}</td>
                                <td className="py-2 pr-4">{LEVEL[r.level] || r.level}</td>
                                <td className="py-2 pr-4">{counts}</td>
                                <td className="py-2 pr-4">{out('1m')}</td>
                                <td className="py-2 pr-4">{out('3m')}</td>
                            </tr>);
                    })}</tbody>
                </table></div>
            </>)}
        </div>
    );
}
