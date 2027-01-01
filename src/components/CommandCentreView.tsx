import React, { useEffect, useState, useCallback } from 'react';
import { RefreshCw, Play, AlertTriangle, ArrowRight } from 'lucide-react';
import type { CommandCentreSummary } from '../../shared/types.ts';
import { STATE_LABELS } from '../../shared/stateMachine.ts';
import { api, type WorkspacePayload } from '../lib/api.ts';
import { formatLocalTime, stateTextClass } from './format.ts';

interface CommandCentreViewProps {
  data: WorkspacePayload;
  onNavigate: (nav: string) => void;
  onRefresh: (message?: string) => Promise<void>;
  onError: (msg: string) => void;
}

export function CommandCentreView({ data, onNavigate, onRefresh, onError }: CommandCentreViewProps) {
  const [summary, setSummary] = useState<CommandCentreSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [runningWorker, setRunningWorker] = useState(false);
  const [showAllAlerts, setShowAllAlerts] = useState(false);

  const loadSummary = useCallback(async () => {
    try {
      const next = await api.getCommandCentreSummary();
      setSummary(next);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unable to load Command Centre summary.');
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    loadSummary();
  }, [loadSummary, data.deliveries.length, data.audit.length, data.outbox.length, data.quarantine.length]);

  const handleRunWorker = async () => {
    setRunningWorker(true);
    try {
      const res = await api.runWorkerCycle();
      await onRefresh(`Worker cycle completed · ${String(res.outboxPublished ?? 0)} outbox event(s) published.`);
      await loadSummary();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Worker cycle failed.');
    } finally {
      setRunningWorker(false);
    }
  };

  if (loading && !summary) {
    return (
      <div className="space-y-4">
        <div className="h-8 w-64 animate-pulse rounded bg-slate-200" />
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-5">
          {Array.from({ length: 10 }).map((_, idx) => (
            <div key={idx} className="h-24 animate-pulse rounded-lg border border-slate-200 bg-white" />
          ))}
        </div>
      </div>
    );
  }

  if (!summary) return null;

  const isSuper = data.user.role === 'SUPER_ADMIN';
  const isOps = isSuper || data.user.role === 'REGIONAL_ADMIN' || data.user.role === 'ZONE_ADMIN';
  const k = summary.kpis;
  const maxStateCount = Math.max(...summary.stateDistribution.map((s) => s.count), 1);
  const maxTrendVal = Math.max(...summary.trends.points.map((p) => p.deliveries), 1);

  const primaryKpis = [
    { label: 'Open & today', value: k.totalDeliveriesToday, tone: 'text-slate-900', hint: 'Created today or still open' },
    { label: 'Active deliveries', value: k.activeDeliveries, tone: 'text-[#0F4C5C]', hint: 'Non-terminal (incl. retries)' },
    { label: 'Pending assignments', value: k.pendingAssignments, tone: k.pendingAssignments > 0 ? 'text-amber-700' : 'text-slate-900', hint: 'Queued / assigning' },
    { label: 'Unaccepted offers', value: k.unacceptedOffers, tone: k.unacceptedOffers > 0 ? 'text-amber-700' : 'text-slate-900', hint: 'Awaiting rider reply' },
    { label: 'Failed / retry', value: k.failedDeliveries, tone: k.failedDeliveries > 0 ? 'text-red-700' : 'text-slate-900', hint: 'Dispatch failed or attempt failed' },
  ];

  const capacityKpis = [
    { label: 'Available drivers', value: k.availableDrivers, tone: 'text-emerald-700' },
    { label: 'Busy drivers', value: k.busyDrivers, tone: 'text-[#0F4C5C]' },
    { label: 'Offline drivers', value: k.offlineDrivers, tone: 'text-slate-700' },
    { label: 'Active zones', value: k.activeOperationalZones, tone: 'text-slate-900' },
    { label: 'Approved partners', value: k.approvedFleetPartners, tone: 'text-slate-900' },
    { label: 'Exception queue', value: k.exceptionQueueCount, tone: k.exceptionQueueCount > 0 ? 'text-amber-700' : 'text-slate-900' },
    { label: 'Quarantined events', value: k.quarantinedEventsOpen, tone: k.quarantinedEventsOpen > 0 ? 'text-red-700' : 'text-slate-900' },
    { label: 'Outbox backlog', value: k.outboxPendingOrRetrying + k.outboxQuarantined, tone: k.outboxPendingOrRetrying > 0 ? 'text-amber-700' : 'text-slate-900' },
  ];

  return (
    <div className="space-y-6">
      {/* Header & Quick Actions */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-slate-900 font-[var(--font-display)]">
            Command Centre
          </h1>
          <p className="mt-1 text-xs text-slate-500">
            Scope: <span className="font-medium text-slate-700">{summary.scopeLabel}</span>
            <span aria-hidden="true"> · </span>
            Source: Demo Data (actual local API records)
            <span aria-hidden="true"> · </span>
            Updated {formatLocalTime(summary.generatedAt)}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              loadSummary();
              onRefresh('Refreshed Command Centre metrics.');
            }}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
          {isSuper && (
            <button
              type="button"
              disabled={runningWorker}
              onClick={handleRunWorker}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#0F4C5C] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#0B3A47] disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              <Play className="h-3.5 w-3.5" />
              {runningWorker ? 'Running worker...' : 'Run worker cycle'}
            </button>
          )}
        </div>
      </div>

      {/* Primary KPI Row */}
      <section aria-label="Delivery KPIs" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {primaryKpis.map((item) => (
          <div key={item.label} className="rounded-lg border border-slate-200 bg-white p-4">
            <p className="text-xs font-medium text-slate-500">{item.label}</p>
            <p className={`mt-2 text-2xl font-bold tabular-nums ${item.tone}`}>{item.value}</p>
            <p className="mt-1 text-[11px] text-slate-400">{item.hint}</p>
          </div>
        ))}
      </section>

      {/* Secondary KPI Strip (Fleet, Zones, Health) */}
      <section aria-label="Fleet and system health KPIs" className="rounded-lg border border-slate-200 bg-white">
        <div className="grid grid-cols-2 divide-y divide-slate-200 sm:grid-cols-4 sm:divide-x lg:grid-cols-8 lg:divide-y-0">
          {capacityKpis.map((item) => (
            <div key={item.label} className="p-3.5">
              <p className="text-[11px] font-medium text-slate-500 truncate">{item.label}</p>
              <p className={`mt-1 text-lg font-bold tabular-nums ${item.tone}`}>{item.value}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Critical Alerts + Worker & Outbox Health */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="rounded-lg border border-slate-200 bg-white lg:col-span-2">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">Actionable alerts</h2>
            <div className="flex items-center gap-3 text-xs">
              <span className="text-slate-500 tabular-nums">{summary.alerts.length} item(s)</span>
              {summary.alerts.length > 3 && (
                <button
                  type="button"
                  onClick={() => setShowAllAlerts((v) => !v)}
                  className="font-medium text-[#0F4C5C] hover:underline"
                >
                  {showAllAlerts ? 'Show top 3' : `View all (${summary.alerts.length})`}
                </button>
              )}
            </div>
          </div>
          {summary.alerts.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-slate-500">No active operational alerts in your scope.</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {(showAllAlerts ? summary.alerts : summary.alerts.slice(0, 3)).map((alert) => (
                <li key={alert.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <AlertTriangle
                      className={`mt-0.5 h-4 w-4 shrink-0 ${
                        alert.severity === 'CRITICAL'
                          ? 'text-red-700'
                          : alert.severity === 'WARNING'
                            ? 'text-amber-700'
                            : 'text-[#0F4C5C]'
                      }`}
                    />
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-slate-900">
                        <span
                          className={`mr-1.5 font-mono text-[10px] uppercase ${
                            alert.severity === 'CRITICAL'
                              ? 'text-red-700'
                              : alert.severity === 'WARNING'
                                ? 'text-amber-700'
                                : 'text-[#0F4C5C]'
                          }`}
                        >
                          {alert.severity}
                        </span>
                        {alert.title}
                      </p>
                      <p className="mt-0.5 text-xs text-slate-500">{alert.detail}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate(alert.targetNav)}
                    className="inline-flex items-center gap-1 text-xs font-medium text-[#0F4C5C] hover:underline whitespace-nowrap shrink-0"
                  >
                    Inspect
                    <ArrowRight className="h-3 w-3" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="rounded-lg border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">Worker &amp; outbox health</h2>
            <p className="text-[11px] text-slate-500">Demo Mode · local durable outbox</p>
          </div>
          <div className="space-y-3 p-4 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-slate-500">Status</span>
              <span
                className={`font-semibold ${
                  summary.workerHealth.status === 'ATTENTION_REQUIRED' ? 'text-amber-700' : 'text-emerald-700'
                }`}
              >
                {summary.workerHealth.status === 'ATTENTION_REQUIRED' ? 'Attention required' : 'Demo healthy'}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-500">Outbox published</span>
              <span className="font-mono font-medium text-slate-900 tabular-nums">{summary.workerHealth.outboxPublished}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-500">Pending / retrying</span>
              <span className="font-mono font-medium text-slate-900 tabular-nums">
                {summary.workerHealth.outboxPending} / {summary.workerHealth.outboxRetrying}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-500">DLQ quarantined</span>
              <span className={`font-mono font-medium tabular-nums ${summary.workerHealth.outboxQuarantined > 0 ? 'text-red-700' : 'text-slate-900'}`}>
                {summary.workerHealth.outboxQuarantined}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-500">Last reconciliation</span>
              <span className="text-slate-700">{formatLocalTime(summary.workerHealth.lastReconciliationAt)}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-500">Reconciliation issues</span>
              <span className="font-mono font-medium text-slate-900 tabular-nums">{summary.workerHealth.reconciliationIssuesCount}</span>
            </div>
            {isOps && (
              <button
                type="button"
                onClick={() => onNavigate('exceptions')}
                className="mt-2 w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-center text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Open exceptions &amp; DLQ queue
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Distribution + 7-day Volume Trend + Rider Availability */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Delivery State Distribution */}
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <h2 className="text-sm font-semibold text-slate-900">Delivery state distribution</h2>
          <p className="mb-4 text-[11px] text-slate-500">Live counts across visible deliveries</p>
          <div className="space-y-2.5">
            {summary.stateDistribution.map((entry) => (
              <div key={entry.state} className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className={stateTextClass(entry.state)}>{STATE_LABELS[entry.state]}</span>
                  <span className="font-mono text-slate-700 tabular-nums">{entry.count}</span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded bg-slate-100">
                  <div
                    className="h-full rounded bg-[#0F4C5C]"
                    style={{ width: `${Math.max((entry.count / maxStateCount) * 100, 8)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* 7-day Trend */}
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <h2 className="text-sm font-semibold text-slate-900">7-day delivery &amp; acceptance trend</h2>
          <p className="mb-4 text-[11px] text-slate-500">{summary.trends.label}</p>
          <div className="flex h-36 items-end justify-between gap-2 pt-2">
            {summary.trends.points.map((pt) => {
              const barPct = pt.deliveries === 0 ? 4 : Math.max((pt.deliveries / maxTrendVal) * 100, 14);
              return (
                <div key={pt.dateLabel} className="flex flex-1 flex-col items-center gap-1.5">
                  <span className="text-[10px] font-mono text-slate-600 tabular-nums">{pt.deliveries}</span>
                  <div className="flex h-24 w-full items-end justify-center">
                    <div
                      className={`w-full max-w-[24px] rounded-t ${pt.deliveries === 0 ? 'bg-slate-200' : 'bg-[#0F4C5C]'}`}
                      style={{ height: `${barPct}%` }}
                      title={`${pt.dateLabel}: ${pt.deliveries} total, ${pt.completed} delivered, ${pt.failed} failed, ${pt.acceptanceRatePct}% offer acceptance`}
                    />
                  </div>
                  <span className="text-[10px] text-slate-500 whitespace-nowrap">{pt.dateLabel.split(' ')[1]}</span>
                </div>
              );
            })}
          </div>
          <p className="mt-3 border-t border-slate-100 pt-2.5 text-[11px] text-slate-500">
            Hover any bar for completed, failed, and offer acceptance rate details.
          </p>
        </div>

        {/* Rider Availability Overview */}
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <h2 className="text-sm font-semibold text-slate-900">Rider availability overview</h2>
          <p className="mb-4 text-[11px] text-slate-500">Presence store (ephemeral; managed Redis gated on DP-11d)</p>
          <dl className="divide-y divide-slate-100 text-xs">
            <div className="flex items-center justify-between py-2">
              <dt className="text-slate-600">Available</dt>
              <dd className="font-mono font-semibold text-emerald-700 tabular-nums">{summary.riderAvailability.available}</dd>
            </div>
            <div className="flex items-center justify-between py-2">
              <dt className="text-slate-600">Busy on delivery</dt>
              <dd className="font-mono font-semibold text-[#0F4C5C] tabular-nums">{summary.riderAvailability.busy}</dd>
            </div>
            <div className="flex items-center justify-between py-2">
              <dt className="text-slate-600">Offline</dt>
              <dd className="font-mono font-semibold text-slate-700 tabular-nums">{summary.riderAvailability.offline}</dd>
            </div>
            <div className="flex items-center justify-between py-2">
              <dt className="text-slate-600">Pending onboarding review</dt>
              <dd className="font-mono font-semibold text-amber-700 tabular-nums">{summary.riderAvailability.pendingReview}</dd>
            </div>
            <div className="flex items-center justify-between py-2">
              <dt className="text-slate-600">Suspended / expired docs</dt>
              <dd className="font-mono font-semibold text-red-700 tabular-nums">{summary.riderAvailability.suspended}</dd>
            </div>
          </dl>
          <button
            type="button"
            onClick={() => onNavigate('drivers')}
            className="mt-3 w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-center text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Manage drivers
          </button>
        </div>
      </div>

      {/* Zone-Level Activity Table + Operational Timeline */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-5">
        <div className="rounded-lg border border-slate-200 bg-white lg:col-span-3">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">Zone-level delivery activity</h2>
            <button
              type="button"
              onClick={() => onNavigate('zones')}
              className="text-xs font-medium text-[#0F4C5C] hover:underline"
            >
              Manage zones
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">Zone</th>
                  <th className="px-3 py-2.5">Active / Cap</th>
                  <th className="px-3 py-2.5">Delivered</th>
                  <th className="px-3 py-2.5">Failed</th>
                  <th className="px-3 py-2.5">Riders (A/B)</th>
                  <th className="px-3 py-2.5">Partners</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {summary.zoneActivity.map((z) => (
                  <tr key={z.zoneId} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2.5">
                      <p className="font-semibold text-slate-900">{z.name}</p>
                      <p className="font-mono text-[10px] text-slate-500">
                        {z.code} · {z.enabled ? 'Enabled' : 'Disabled'}
                      </p>
                    </td>
                    <td className="px-3 py-2.5 font-mono tabular-nums text-slate-900">
                      {z.activeCount} / {z.capacityLimit}
                    </td>
                    <td className="px-3 py-2.5 font-mono tabular-nums text-emerald-700">{z.deliveredCount}</td>
                    <td className={`px-3 py-2.5 font-mono tabular-nums ${z.failedCount > 0 ? 'text-red-700 font-semibold' : 'text-slate-600'}`}>
                      {z.failedCount}
                    </td>
                    <td className="px-3 py-2.5 font-mono tabular-nums text-slate-700">
                      {z.availableRiders} / {z.busyRiders}
                    </td>
                    <td className="px-3 py-2.5 font-mono tabular-nums text-slate-700">{z.approvedPartners}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white lg:col-span-2">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">Operational activity timeline</h2>
            <button
              type="button"
              onClick={() => onNavigate('audit')}
              className="text-xs font-medium text-[#0F4C5C] hover:underline"
            >
              Full audit
            </button>
          </div>
          <ul className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
            {summary.recentActivity.map((entry) => (
              <li key={entry.id} className="px-4 py-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[10px] font-semibold text-slate-700">{entry.action}</span>
                  <span className="text-[10px] text-slate-400 whitespace-nowrap">{formatLocalTime(entry.timestamp)}</span>
                </div>
                <p className="mt-0.5 text-slate-600 leading-snug">{entry.summary}</p>
              </li>
            ))}
          </ul>
        </div>
      </div>

      {/* Quick Actions Strip */}
      <section className="rounded-lg border border-slate-200 bg-white p-4">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Quick actions</h2>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => onNavigate('deliveries')}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Open deliveries queue
          </button>
          {isSuper && (
            <button
              type="button"
              onClick={() => onNavigate('users')}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Manage users &amp; access
            </button>
          )}
          <button
            type="button"
            onClick={() => onNavigate('zones')}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Configure zones &amp; schedules
          </button>
          <button
            type="button"
            onClick={() => onNavigate('partners')}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Review fleet partners
          </button>
          {isSuper && (
            <button
              type="button"
              onClick={() => onNavigate('infrastructure')}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Inspect infrastructure adapters
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
