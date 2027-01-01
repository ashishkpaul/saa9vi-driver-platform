import React, { useMemo, useState } from 'react';
import { Search, RefreshCw, Plus } from 'lucide-react';
import type { MetaResponse, WorkspacePayload } from '../lib/api.ts';
import { api } from '../lib/api.ts';
import type { DeliveryState } from '../../shared/types.ts';
import { STATE_LABELS } from '../../shared/stateMachine.ts';
import { CoverageMapAdapter } from './CoverageMapAdapter.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { formatLocalTime, stateTextClass, verificationTextClass } from './format.ts';

interface SharedProps {
  data: WorkspacePayload;
  meta: MetaResponse;
  onSelectDelivery: (id: string) => void;
  onRefresh: (message?: string) => Promise<void>;
  onError: (msg: string) => void;
}

export function OverviewPage({ data, onSelectDelivery }: SharedProps) {
  const activeCount = data.deliveries.filter(
    (d) => !['DELIVERED', 'CANCELLED', 'FAILED', 'RETURNED'].includes(d.state)
  ).length;
  const openExceptions =
    data.deliveries.filter((d) =>
      ['FAILED', 'ATTEMPT_FAILED', 'CANCEL_REQUESTED'].includes(d.state)
    ).length + data.quarantine.filter((q) => q.reviewStatus === 'OPEN').length;
  const availableRiders = data.presence.filter((p) => p.availability === 'AVAILABLE').length;
  const deliveredCount = data.deliveries.filter((d) => d.state === 'DELIVERED').length;

  const attentionQueue = data.deliveries.filter((d) =>
    ['QUEUED', 'ASSIGNING', 'CANCEL_REQUESTED', 'ATTEMPT_FAILED', 'FAILED'].includes(d.state)
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Operational Overview</h1>
          <p className="mt-1 text-sm text-slate-600">
            {data.user.role === 'SUPER_ADMIN'
              ? 'Cross-zone operational facts across all local hubs and fleet partners.'
              : data.user.role === 'PARTNER_ADMIN'
                ? 'Scoped exclusively to your fleet partner organisation.'
                : 'Scoped strictly to your assigned operational zones.'}
          </p>
        </div>
        <p className="text-xs text-slate-500">
          Demo data only · Facts-only boundary · No fees or payouts
        </p>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-4 rounded-lg border border-slate-200 bg-white p-5 lg:grid-cols-4">
        <div className="lg:border-r lg:border-slate-200 lg:pr-4">
          <p className="text-xs text-slate-500">Active deliveries</p>
          <p className="mt-1 font-mono text-2xl font-semibold text-slate-900 tabular-nums">{activeCount}</p>
        </div>
        <div className="lg:border-r lg:border-slate-200 lg:pr-4">
          <p className="text-xs text-slate-500">Available riders</p>
          <p className="mt-1 font-mono text-2xl font-semibold text-slate-900 tabular-nums">{availableRiders}</p>
        </div>
        <div className="lg:border-r lg:border-slate-200 lg:pr-4">
          <p className="text-xs text-slate-500">Completed handovers</p>
          <p className="mt-1 font-mono text-2xl font-semibold text-emerald-700 tabular-nums">{deliveredCount}</p>
        </div>
        <div>
          <p className="text-xs text-slate-500">Exceptions & open holds</p>
          <p className={`mt-1 font-mono text-2xl font-semibold tabular-nums ${openExceptions > 0 ? 'text-amber-700' : 'text-slate-900'}`}>
            {openExceptions}
          </p>
        </div>
      </div>

      {/* Map + Dispatch Queue */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-stretch">
        <div className="lg:col-span-7">
          <CoverageMapAdapter
            zones={data.zones}
            deliveries={data.deliveries}
            drivers={data.drivers}
            presence={data.presence}
            onSelectDelivery={onSelectDelivery}
          />
        </div>

        <div className="flex flex-col rounded-lg border border-slate-200 bg-white lg:col-span-5">
          <div className="border-b border-slate-200 px-4 py-3">
            <h3 className="text-sm font-semibold text-slate-900">Dispatch & attention queue</h3>
            <p className="text-xs text-slate-500">Unassigned, cancel-requested, and failed deliveries</p>
          </div>
          {attentionQueue.length === 0 ? (
            <div className="flex flex-1 items-center justify-center p-6 text-xs text-slate-500">
              No deliveries require immediate attention in your scope.
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {attentionQueue.slice(0, 6).map((del) => (
                <li key={del.id}>
                  <button
                    type="button"
                    onClick={() => onSelectDelivery(del.id)}
                    className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-slate-50"
                  >
                    <div className="min-w-0">
                      <p className="font-mono text-xs font-medium text-slate-900">{del.dispatchRequestId}</p>
                      <p className="mt-0.5 text-xs text-slate-500 truncate">
                        {del.saa9viZoneId} · {del.drop.pincode} · {del.distanceKm} km
                      </p>
                    </div>
                    <span className={`text-xs whitespace-nowrap shrink-0 ${stateTextClass(del.state)}`}>
                      {STATE_LABELS[del.state]}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

export function DeliveriesPage({ data, onSelectDelivery }: SharedProps) {
  const [query, setQuery] = useState('');
  const [stateFilter, setStateFilter] = useState<string>('ALL');

  const zoneMap = useMemo(() => new Map(data.zones.map((z) => [z.id, z])), [data.zones]);
  const driverMap = useMemo(() => new Map(data.drivers.map((d) => [d.id, d])), [data.drivers]);

  const filtered = data.deliveries.filter((d) => {
    if (stateFilter === 'ACTIVE' && ['DELIVERED', 'CANCELLED', 'FAILED', 'RETURNED'].includes(d.state)) return false;
    if (stateFilter !== 'ALL' && stateFilter !== 'ACTIVE' && d.state !== stateFilter) return false;
    if (query.trim()) {
      const q = query.trim().toLowerCase();
      return (
        d.id.toLowerCase().includes(q) ||
        d.dispatchRequestId.toLowerCase().includes(q) ||
        d.drop.pincode.includes(q) ||
        d.state.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const isActive = (state: string) => !['DELIVERED', 'CANCELLED', 'FAILED', 'RETURNED'].includes(state);
  const filters: Array<{ id: string; label: string; count: number }> = [
    { id: 'ALL', label: 'All', count: data.deliveries.length },
    { id: 'ACTIVE', label: 'Active', count: data.deliveries.filter((d) => isActive(d.state)).length },
    { id: 'ASSIGNING', label: 'Assigning', count: data.deliveries.filter((d) => d.state === 'ASSIGNING').length },
    { id: 'CANCEL_REQUESTED', label: 'Cancel requested', count: data.deliveries.filter((d) => d.state === 'CANCEL_REQUESTED').length },
    { id: 'ATTEMPT_FAILED', label: 'Attempt failed', count: data.deliveries.filter((d) => d.state === 'ATTEMPT_FAILED').length },
    { id: 'RETURNED', label: 'Returned', count: data.deliveries.filter((d) => d.state === 'RETURNED').length },
  ];

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Deliveries</h1>
        <p className="mt-1 text-sm text-slate-600">
          Operational delivery records. Saa9vi Shipping remains the commercial authority for Fulfillment state.
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-200/70 p-1">
          {filters.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setStateFilter(f.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors tabular-nums ${
                stateFilter === f.id
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {f.label} <span className="ml-1 text-[11px] text-slate-400">{f.count}</span>
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search ID, dispatch, pincode"
            className="w-full rounded-md border border-slate-300 bg-white py-2 pl-9 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#0F4C5C] focus:outline-none focus:ring-1 focus:ring-[#0F4C5C]"
          />
        </div>
      </div>

      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full min-w-[780px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <th className="px-4 py-3 font-medium">Dispatch / ID</th>
              <th className="px-4 py-3 font-medium">Zone</th>
              <th className="px-4 py-3 font-medium">Zone Ref</th>
              <th className="px-4 py-3 font-medium">State</th>
              <th className="px-4 py-3 font-medium">Rider</th>
              <th className="px-4 py-3 text-right font-medium">Attempts</th>
              <th className="px-4 py-3 text-right font-medium">Wrong code</th>
              <th className="px-4 py-3 text-right font-medium">Updated</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-10 text-center text-slate-500">
                  No deliveries match the current filter.
                </td>
              </tr>
            ) : (
              filtered.map((del) => {
                const z = zoneMap.get(del.operationalZoneId);
                const drv = del.assignedDriverId ? driverMap.get(del.assignedDriverId) : null;
                return (
                  <tr
                    key={del.id}
                    onClick={() => onSelectDelivery(del.id)}
                    className="cursor-pointer transition-colors hover:bg-slate-50"
                  >
                    <td className="px-4 py-3">
                      <p className="font-mono font-medium text-slate-900">{del.dispatchRequestId}</p>
                      <p className="font-mono text-[11px] text-slate-400">{del.id}</p>
                    </td>
                    <td className="px-4 py-3 text-slate-700">{z?.name ?? del.operationalZoneId}</td>
                    <td className="px-4 py-3 font-mono text-slate-600">{del.saa9viZoneId}</td>
                    <td
                      className={`px-4 py-3 whitespace-nowrap ${stateTextClass(del.state as DeliveryState)}`}
                      title={del.state === 'CANCEL_REQUESTED' ? 'Pending ADR-017 §8 amendment' : undefined}
                    >
                      {del.state === 'CANCEL_REQUESTED'
                        ? 'Cancel requested'
                        : del.state === 'RETURNED'
                          ? 'Returned'
                          : STATE_LABELS[del.state]}
                    </td>
                    <td className="px-4 py-3 text-slate-700 whitespace-nowrap">{drv ? drv.name : 'Unassigned'}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {del.physicalAttemptCount}/{del.maxDeliveryAttempts}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {del.wrongCodeAttemptCount}/5
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                      {formatLocalTime(del.updatedAt)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ZonesPage({ data, onRefresh, onError }: SharedProps) {
  const [toggleZone, setToggleZone] = useState<{ id: string; name: string; enabled: boolean } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const [newCode, setNewCode] = useState('OPZ-HYD-CTR');
  const [newName, setNewName] = useState('Hyderabad Central');
  const [newPins, setNewPins] = useState('500034, 500081');
  const [newRef, setNewRef] = useState('sa9-dz-hyd-central');

  const canCreate = data.user.role === 'SUPER_ADMIN';
  const canEdit =
    data.user.role === 'SUPER_ADMIN' || data.user.role === 'REGIONAL_ADMIN' || data.user.role === 'ZONE_ADMIN';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Operational Zones</h1>
          <p className="mt-1 text-sm text-slate-600">
            Local driver supply, pincode coverage, and the 7 km defense-in-depth cap.
          </p>
        </div>
        {canCreate && (
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-md bg-[#0F4C5C] px-4 py-2 text-xs font-medium text-white hover:bg-[#0B3A47] whitespace-nowrap shrink-0"
          >
            <Plus className="h-3.5 w-3.5" />
            Add operational zone
          </button>
        )}
      </div>

      <div className="rounded-md border border-slate-200 bg-white px-4 py-3 text-xs leading-relaxed text-slate-600">
        <strong className="font-semibold text-slate-900">Separate ownership notice:</strong> Saa9vi commercial{' '}
        <span className="font-mono">DispatchZoneConfig</span> decides commercial dispatch eligibility inside
        Saa9vi Shipping. Driver Platform <span className="font-mono">OperationalZone</span> only governs
        operational coverage and supply. They are separate records and never replace each other.
      </div>

      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full min-w-[720px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <th className="px-4 py-3 font-medium">Zone</th>
              <th className="px-4 py-3 font-medium">Pincodes</th>
              <th className="px-4 py-3 font-medium">Saa9vi zone ref</th>
              <th className="px-4 py-3 text-right font-medium">Distance cap</th>
              <th className="px-4 py-3 text-right font-medium">Capacity</th>
              <th className="px-4 py-3 font-medium">Status</th>
              {canEdit && <th className="px-4 py-3 text-right font-medium">Action</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {data.zones.map((z) => (
              <tr key={z.id}>
                <td className="px-4 py-3">
                  <p className="font-medium text-slate-900">{z.name}</p>
                  <p className="font-mono text-[11px] text-slate-500">{z.code}</p>
                </td>
                <td className="px-4 py-3 font-mono text-slate-700">{z.pincodes.join(', ')}</td>
                <td className="px-4 py-3 font-mono text-slate-500">{z.saa9viDispatchZoneRef}</td>
                <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-700">
                  {z.localDistanceCapKm} km
                </td>
                <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-700">
                  {z.activeCapacityLimit}
                </td>
                <td className={`px-4 py-3 font-medium ${z.enabled ? 'text-emerald-700' : 'text-red-700'}`}>
                  {z.enabled ? 'Enabled' : 'Paused'}
                </td>
                {canEdit && (
                  <td className="px-4 py-3 text-right">
                    <button
                      type="button"
                      onClick={() => setToggleZone({ id: z.id, name: z.name, enabled: z.enabled })}
                      className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                    >
                      {z.enabled ? 'Pause' : 'Enable'}
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ConfirmDialog
        open={Boolean(toggleZone)}
        title={toggleZone?.enabled ? `Pause ${toggleZone.name}` : `Enable ${toggleZone?.name}`}
        description="Disabled operational coverage cannot accept new local delivery assignments. Existing historical deliveries remain unchanged."
        confirmLabel={toggleZone?.enabled ? 'Pause coverage' : 'Enable coverage'}
        requireReason
        busy={busy}
        onCancel={() => setToggleZone(null)}
        onConfirm={async (reason) => {
          if (!toggleZone) return;
          setBusy(true);
          try {
            await api.updateZone(toggleZone.id, { enabled: !toggleZone.enabled, reason });
            await onRefresh(`Updated operational zone ${toggleZone.name}.`);
            setToggleZone(null);
          } catch (err) {
            onError(err instanceof Error ? err.message : 'Zone update failed.');
          } finally {
            setBusy(false);
          }
        }}
      />

      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              try {
                await api.createZone({
                  code: newCode.trim(),
                  regionId: data.regions[0]?.id ?? 'reg_south',
                  name: newName.trim(),
                  pincodes: newPins
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean),
                  localDistanceCapKm: 7,
                  maxDeliveryAttempts: 2,
                  activeCapacityLimit: 30,
                  saa9viDispatchZoneRef: newRef.trim(),
                });
                await onRefresh(`Created operational zone ${newCode.trim()}.`);
                setCreateOpen(false);
              } catch (err) {
                onError(err instanceof Error ? err.message : 'Failed to create zone.');
              } finally {
                setBusy(false);
              }
            }}
            className="w-full max-w-md space-y-4 rounded-lg border border-slate-200 bg-white p-5 shadow-xl"
          >
            <h3 className="text-base font-semibold text-slate-900">Add operational zone</h3>
            <div className="space-y-3">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">Zone code</label>
                <input value={newCode} onChange={(e) => setNewCode(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm font-mono" />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">Zone name</label>
                <input value={newName} onChange={(e) => setNewName(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">Pincodes (comma-separated)</label>
                <input value={newPins} onChange={(e) => setNewPins(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm font-mono" />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">Saa9vi DispatchZoneConfig reference</label>
                <input value={newRef} onChange={(e) => setNewRef(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm font-mono" />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setCreateOpen(false)} className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700">
                Cancel
              </button>
              <button type="submit" disabled={busy} className="rounded-md bg-[#0F4C5C] px-4 py-2 text-sm font-medium text-white">
                {busy ? 'Creating...' : 'Create zone'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

export function PartnersPage({ data, onRefresh, onError }: SharedProps) {
  const [target, setTarget] = useState<{ id: string; name: string; action: 'APPROVE' | 'SUSPEND' } | null>(null);
  const [busy, setBusy] = useState(false);

  const canApprove = data.user.role === 'SUPER_ADMIN' || data.user.role === 'REGIONAL_ADMIN';

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Fleet Partners</h1>
        <p className="mt-1 text-sm text-slate-600">
          {data.user.role === 'PARTNER_ADMIN'
            ? 'Your organisation only. Partner admins cannot approve their own organisation or see other partners.'
            : 'Onboarding, verification, and suspension of local fleet partners.'}
        </p>
      </div>

      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full min-w-[700px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <th className="px-4 py-3 font-medium">Partner</th>
              <th className="px-4 py-3 font-medium">Compliance ref</th>
              <th className="px-4 py-3 text-right font-medium">Daily cap</th>
              <th className="px-4 py-3 font-medium">Verification</th>
              <th className="px-4 py-3 font-medium">Status note</th>
              {canApprove && <th className="px-4 py-3 text-right font-medium">Action</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {data.partners.map((p) => (
              <tr key={p.id}>
                <td className="px-4 py-3">
                  <p className="font-medium text-slate-900">{p.displayName}</p>
                  <p className="font-mono text-[11px] text-slate-500">{p.code}</p>
                </td>
                <td className="px-4 py-3 font-mono text-slate-600">{p.complianceRef}</td>
                <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-700">{p.dailyCapacity}</td>
                <td className={`px-4 py-3 ${verificationTextClass(p.verificationState)}`}>
                  {p.verificationState.replace(/_/g, ' ')}
                </td>
                <td className="px-4 py-3 text-slate-600 max-w-xs truncate">{p.statusReason ?? '—'}</td>
                {canApprove && (
                  <td className="px-4 py-3 text-right whitespace-nowrap">
                    {p.verificationState !== 'APPROVED' ? (
                      <button
                        type="button"
                        onClick={() => setTarget({ id: p.id, name: p.displayName, action: 'APPROVE' })}
                        className="rounded border border-emerald-300 bg-white px-2.5 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-50"
                      >
                        Approve
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setTarget({ id: p.id, name: p.displayName, action: 'SUSPEND' })}
                        className="rounded border border-red-300 bg-white px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50"
                      >
                        Suspend
                      </button>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ConfirmDialog
        open={Boolean(target)}
        title={`${target?.action === 'APPROVE' ? 'Approve' : 'Suspend'} ${target?.name ?? ''}`}
        description="Suspending a partner excludes it from new assignments while keeping all historical deliveries attributable."
        confirmLabel={target?.action === 'APPROVE' ? 'Approve partner' : 'Suspend partner'}
        requireReason
        destructive={target?.action === 'SUSPEND'}
        busy={busy}
        onCancel={() => setTarget(null)}
        onConfirm={async (reason) => {
          if (!target) return;
          setBusy(true);
          try {
            if (target.action === 'APPROVE') {
              await api.approvePartner(target.id, reason);
            } else {
              await api.suspendPartner(target.id, reason);
            }
            await onRefresh(`Updated partner ${target.name}.`);
            setTarget(null);
          } catch (err) {
            onError(err instanceof Error ? err.message : 'Partner action failed.');
          } finally {
            setBusy(false);
          }
        }}
      />
    </div>
  );
}

export function DriversPage({ data, onRefresh, onError }: SharedProps) {
  const [target, setTarget] = useState<{
    id: string;
    name: string;
    action: 'APPROVE' | 'REINSTATE' | 'SUSPEND';
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const presenceMap = new Map(data.presence.map((p) => [p.driverId, p]));
  const partnerMap = new Map(data.partners.map((p) => [p.id, p]));
  const canApprove =
    data.user.role === 'SUPER_ADMIN' || data.user.role === 'REGIONAL_ADMIN' || data.user.role === 'ZONE_ADMIN';
  const canToggleAvailability = canApprove || data.user.role === 'PARTNER_ADMIN';

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Drivers</h1>
        <p className="mt-1 text-sm text-slate-600">
          Fleet-partner drivers within your authorised scope. Unapproved, suspended, or partnerless drivers cannot
          receive new offers (DEC-107).
        </p>
      </div>

      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full min-w-[780px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <th className="px-4 py-3 font-medium">Driver</th>
              <th className="px-4 py-3 font-medium">Affiliation</th>
              <th className="px-4 py-3 font-medium">Vehicle</th>
              <th className="px-4 py-3 font-medium">Verification</th>
              <th className="px-4 py-3 font-medium">Availability</th>
              <th className="px-4 py-3 text-right font-medium">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {data.drivers.map((d) => {
              const pr = presenceMap.get(d.id);
              const partner = d.partnerId ? partnerMap.get(d.partnerId) : null;
              const isApproved = d.verificationState === 'APPROVED';
              const isSuspended = d.verificationState === 'SUSPENDED';
              return (
                <tr key={d.id}>
                  <td className="px-4 py-3">
                    <p className="font-medium text-slate-900">{d.name}</p>
                    <p className="font-mono text-[11px] text-slate-500">
                      {d.code} · {d.phoneMasked}
                    </p>
                  </td>
                  <td className="px-4 py-3 text-slate-700">
                    {partner ? (
                      partner.displayName
                    ) : (
                      <span className="text-amber-700" title="New offers require an approved partner (DEC-107)">
                        No partner assigned
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-slate-600">{d.vehicleLabel}</td>
                  <td className={`px-4 py-3 whitespace-nowrap ${verificationTextClass(d.verificationState)}`}>
                    {d.verificationState.replace(/_/g, ' ')}
                  </td>
                  <td className="px-4 py-3 text-slate-700">
                    {canToggleAvailability && isApproved ? (
                      <select
                        value={pr?.availability ?? 'OFFLINE'}
                        onChange={async (e) => {
                          try {
                            await api.setPresence(d.id, e.target.value as 'OFFLINE' | 'AVAILABLE' | 'BUSY');
                            await onRefresh(`Updated availability for ${d.name}.`);
                          } catch (err) {
                            onError(err instanceof Error ? err.message : 'Presence update failed.');
                          }
                        }}
                        className="rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800"
                      >
                        <option value="AVAILABLE">Available</option>
                        <option value="BUSY">Busy</option>
                        <option value="OFFLINE">Offline</option>
                      </select>
                    ) : (
                      <span className="text-slate-400">
                        {isApproved ? pr?.availability ?? 'OFFLINE' : 'Offline (locked)'}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right whitespace-nowrap">
                    {canApprove ? (
                      !isApproved ? (
                        <button
                          type="button"
                          onClick={() =>
                            setTarget({
                              id: d.id,
                              name: d.name,
                              action: isSuspended ? 'REINSTATE' : 'APPROVE',
                            })
                          }
                          className={`rounded border bg-white px-2.5 py-1 text-xs font-medium ${
                            isSuspended
                              ? 'border-[#0F4C5C]/40 text-[#0F4C5C] hover:bg-[#EDF4F6]'
                              : 'border-emerald-300 text-emerald-700 hover:bg-emerald-50'
                          }`}
                        >
                          {isSuspended ? 'Reinstate' : 'Approve'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setTarget({ id: d.id, name: d.name, action: 'SUSPEND' })}
                          className="rounded border border-red-300 bg-white px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50"
                        >
                          Suspend
                        </button>
                      )
                    ) : (
                      <span className="text-slate-400">Ops approval only</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <ConfirmDialog
        open={Boolean(target)}
        title={`${
          target?.action === 'APPROVE'
            ? 'Approve'
            : target?.action === 'REINSTATE'
              ? 'Reinstate'
              : 'Suspend'
        } ${target?.name ?? ''}`}
        description="Every driver approval, reinstatement, or suspension requires a reason and is written to the immutable audit log."
        confirmLabel={
          target?.action === 'APPROVE'
            ? 'Approve driver'
            : target?.action === 'REINSTATE'
              ? 'Reinstate driver'
              : 'Suspend driver'
        }
        requireReason
        destructive={target?.action === 'SUSPEND'}
        busy={busy}
        onCancel={() => setTarget(null)}
        onConfirm={async (reason) => {
          if (!target) return;
          setBusy(true);
          try {
            if (target.action === 'APPROVE' || target.action === 'REINSTATE') {
              await api.approveDriver(target.id, reason);
            } else {
              await api.suspendDriver(target.id, reason);
            }
            await onRefresh(`Updated driver status for ${target.name}.`);
            setTarget(null);
          } catch (err) {
            onError(err instanceof Error ? err.message : 'Driver update failed.');
          } finally {
            setBusy(false);
          }
        }}
      />
    </div>
  );
}

export function ExceptionsPage({ data, onRefresh, onError }: SharedProps) {
  const [busy, setBusy] = useState(false);
  const latestRecon = data.reconciliationRuns[0];
  const canRunWorker = data.user.role === 'SUPER_ADMIN';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Exceptions, Quarantine & Reconciliation</h1>
          <p className="mt-1 text-sm text-slate-600">
            Dead-letter events, policy holds (ADR-011 returns), outbox retries, and command-inbox reconciliation.
          </p>
        </div>
        {canRunWorker && (
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const res = await api.runWorkerCycle();
                await onRefresh(
                  `Worker cycle completed · published=${String(res.outboxPublished ?? 0)} · issues=${String(res.reconciliationIssuesFound ?? 0)}`
                );
              } catch (err) {
                onError(err instanceof Error ? err.message : 'Worker cycle failed.');
              } finally {
                setBusy(false);
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-md bg-[#0F4C5C] px-4 py-2 text-xs font-medium text-white hover:bg-[#0B3A47] whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Run worker cycle
          </button>
        )}
      </div>

      {/* Quarantined events */}
      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-900">Quarantined & held events</h2>
        </div>
        <table className="w-full min-w-[700px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <th className="px-4 py-3 font-medium">Source</th>
              <th className="px-4 py-3 font-medium">Reason</th>
              <th className="px-4 py-3 font-medium">Signature</th>
              <th className="px-4 py-3 font-medium">Status</th>
              <th className="px-4 py-3 text-right font-medium">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {data.quarantine.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                  No quarantined events in scope.
                </td>
              </tr>
            ) : (
              data.quarantine.map((q) => (
                <tr key={q.id}>
                  <td className="px-4 py-3 font-mono text-slate-800">{q.source}</td>
                  <td className="px-4 py-3 text-slate-700 max-w-md">{q.reason}</td>
                  <td className="px-4 py-3 font-mono text-slate-600">{q.signatureResult}</td>
                  <td className="px-4 py-3 font-medium text-slate-800">{q.reviewStatus}</td>
                  <td className="px-4 py-3 text-right">
                    {q.reviewStatus !== 'RESOLVED' && canRunWorker ? (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await api.resolveQuarantine(q.id, 'RESOLVED', 'Reviewed in operations console');
                            await onRefresh(`Resolved quarantine record ${q.id}.`);
                          } catch (err) {
                            onError(err instanceof Error ? err.message : 'Failed to resolve quarantine item.');
                          }
                        }}
                        className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        Mark resolved
                      </button>
                    ) : (
                      <span className="text-slate-400">—</span>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Transactional outbox + latest reconciliation */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="rounded-lg border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">Transactional outbox</h2>
            <p className="text-xs text-slate-500">At-least-once event delivery log</p>
          </div>
          <ul className="divide-y divide-slate-100">
            {data.outbox.slice(0, 8).map((ev) => (
              <li key={ev.eventId} className="px-4 py-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-medium text-slate-900">{ev.envelope.event}</span>
                  <span
                    className={
                      ev.status === 'PUBLISHED'
                        ? 'text-emerald-700 font-medium'
                        : ev.status === 'QUARANTINED'
                          ? 'text-red-700 font-medium'
                          : 'text-amber-700 font-medium'
                    }
                  >
                    {ev.status}
                  </span>
                </div>
                <p className="mt-0.5 font-mono text-[11px] text-slate-500">
                  {ev.deliveryId} · attempts={ev.attempts}/{ev.maxAttempts} · {formatLocalTime(ev.createdAt)}
                </p>
              </li>
            ))}
          </ul>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">Latest reconciliation run</h2>
            <p className="text-xs text-slate-500">
              {latestRecon
                ? `${formatLocalTime(latestRecon.ranAt)} · ${latestRecon.checkedCommands} commands · ${latestRecon.checkedDeliveries} deliveries · ${latestRecon.checkedOutbox} outbox`
                : 'No reconciliation runs recorded yet'}
            </p>
          </div>
          {latestRecon && latestRecon.issues.length > 0 ? (
            <ul className="divide-y divide-slate-100">
              {latestRecon.issues.map((iss) => (
                <li key={iss.id} className="px-4 py-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-medium text-amber-800">{iss.kind}</span>
                    <span className="font-mono text-[11px] text-slate-500">
                      {iss.referenceId} · {iss.severity}
                    </span>
                  </div>
                  <p className="mt-0.5 text-slate-600">{iss.description}</p>
                </li>
              ))}
            </ul>
          ) : (
            <div className="p-6 text-xs text-slate-500">No reconciliation mismatches detected.</div>
          )}
        </div>
      </div>
    </div>
  );
}

export function IntegrationPage({ data, meta, onRefresh, onError }: SharedProps) {
  const [pincode, setPincode] = useState('560038');
  const [distanceKm, setDistanceKm] = useState('3.8');
  const [busy, setBusy] = useState(false);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Integration Contract & Simulator</h1>
        <p className="mt-1 text-sm text-slate-600">
          Mode: <span className="font-mono font-medium text-slate-900">{meta.integrationContract.mode}</span> ·
          Live integration is disabled until the Stage 0 OpenAPI and JSON Schemas are frozen.
        </p>
      </div>

      {/* Fake Saa9vi Shipping simulator */}
      {data.user.role === 'SUPER_ADMIN' && (
        <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Fake Saa9vi Shipping Adapter (Demo Only)
            </h2>
            <p className="mt-0.5 text-xs text-slate-600">
              Simulates signed <span className="font-mono">create</span> commands entering the Driver Platform
              durable command inbox. Test out-of-range refusals by entering pincode <span className="font-mono">999999</span> or distance &gt; 7 km.
            </p>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Pincode</label>
              <input
                value={pincode}
                onChange={(e) => setPincode(e.target.value)}
                className="w-32 rounded-md border border-slate-300 px-3 py-2 text-xs font-mono"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Distance (km)</label>
              <input
                value={distanceKm}
                onChange={(e) => setDistanceKm(e.target.value)}
                className="w-28 rounded-md border border-slate-300 px-3 py-2 text-xs font-mono"
              />
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const res = await api.simCreateDelivery({
                    pincode: pincode.trim(),
                    distanceKm: Number(distanceKm),
                  });
                  await onRefresh(`Accepted simulated create command: ${res.dispatchRequestId} (${res.deliveryId}).`);
                } catch (err) {
                  onError(err instanceof Error ? err.message : 'Simulated create rejected.');
                } finally {
                  setBusy(false);
                }
              }}
              className="rounded-md bg-[#0F4C5C] px-4 py-2 text-xs font-medium text-white hover:bg-[#0B3A47] whitespace-nowrap disabled:opacity-60"
            >
              {busy ? 'Sending...' : 'Simulate create command'}
            </button>
          </div>
        </div>
      )}

      {/* Signing specification (contract-pending) */}
      <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
        <h2 className="text-sm font-semibold text-slate-900">Signing & Security (Contract Pending)</h2>
        <div className="grid grid-cols-1 gap-4 text-xs sm:grid-cols-2">
          <div>
            <p className="text-slate-500">Algorithm & headers</p>
            <p className="mt-1 font-mono text-slate-900">
              {meta.integrationContract.proposedSigningAlgorithm} ·{' '}
              {meta.integrationContract.proposedSigningHeaders.join(', ')}
            </p>
            <p className="mt-2 text-slate-500">Proposed canonical signing string</p>
            <p className="mt-1 font-mono text-slate-900">
              {meta.integrationContract.proposedCanonicalSigningString}
            </p>
          </div>
          <div>
            <p className="text-slate-500">Pending details to freeze</p>
            <ul className="mt-1 space-y-1 text-slate-700 list-disc list-inside">
              {meta.integrationContract.pendingDetails.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        </div>
      </div>

      {/* Canonical event mapping */}
      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-900">Canonical events & Saa9vi action mapping</h2>
        </div>
        <table className="w-full min-w-[680px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <th className="px-4 py-3 font-medium">Event name</th>
              <th className="px-4 py-3 font-medium">Contract status</th>
              <th className="px-4 py-3 font-medium">Saa9vi action (never executed here)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {meta.eventMapping.map((m) => (
              <tr key={m.event}>
                <td className="px-4 py-3 font-mono font-medium text-slate-900">{m.event}</td>
                <td className="px-4 py-3 text-slate-600">{m.status}</td>
                <td className="px-4 py-3 text-slate-700">{m.saa9viAction}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function AuditPage({ data }: SharedProps) {
  const [onlyOverrides, setOnlyOverrides] = useState(false);
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const rows = data.audit.filter((a) => {
    if (onlyOverrides && !a.isOverride) return false;
    if (!q) return true;
    return (
      a.action.toLowerCase().includes(q) ||
      a.actorRole.toLowerCase().includes(q) ||
      a.targetId.toLowerCase().includes(q) ||
      a.summary.toLowerCase().includes(q) ||
      a.reason.toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Audit Trail</h1>
          <p className="mt-1 text-sm text-slate-600">
            Append-only operational and security records. No secrets, tokens, or plaintext handover codes logged.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search action, target, reason..."
              className="w-full rounded-md border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#0F4C5C] focus:outline-none"
            />
          </div>
          <button
            type="button"
            onClick={() => setOnlyOverrides((v) => !v)}
            className={`rounded-md border px-3.5 py-1.5 text-xs font-medium whitespace-nowrap ${
              onlyOverrides
                ? 'border-red-300 bg-red-50 text-red-800'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            {onlyOverrides ? 'Showing overrides only' : 'Overrides only'}
          </button>
        </div>
      </div>

      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full min-w-[780px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <th className="px-4 py-3 font-medium">Timestamp</th>
              <th className="px-4 py-3 font-medium">Action</th>
              <th className="px-4 py-3 font-medium">Actor</th>
              <th className="px-4 py-3 font-medium">Target</th>
              <th className="px-4 py-3 font-medium">Summary / Reason</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                  No audit records match the current filter.
                </td>
              </tr>
            ) : (
              rows.map((a) => (
                <tr key={a.id}>
                  <td className="px-4 py-3 font-mono tabular-nums text-slate-500 whitespace-nowrap">
                    {formatLocalTime(a.timestamp)}
                  </td>
                  <td className={`px-4 py-3 font-mono whitespace-nowrap ${a.isOverride ? 'font-semibold text-red-700' : 'text-slate-900'}`}>
                    {a.action}
                  </td>
                  <td className="px-4 py-3 text-slate-700 whitespace-nowrap">{a.actorRole}</td>
                  <td className="px-4 py-3 font-mono text-slate-600 whitespace-nowrap">
                    {a.targetType}:{a.targetId}
                  </td>
                  <td className="px-4 py-3 text-slate-700">
                    <p>{a.summary}</p>
                    <p className="mt-0.5 text-[11px] text-slate-500">Reason: {a.reason}</p>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function GovernancePage({ meta }: SharedProps) {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Architecture & Open Gates</h1>
        <p className="mt-1 text-sm text-slate-600">
          Governance decisions carried from <span className="font-mono">SAA9VI-DRIVER-PLATFORM-ARCHITECTURE.md</span> and{' '}
          <span className="font-mono">AGENTS.md</span>.
        </p>
      </div>

      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full min-w-[720px] border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <th className="px-4 py-3 font-medium">Gate</th>
              <th className="px-4 py-3 font-medium">Status</th>
              <th className="px-4 py-3 font-medium">Owner</th>
              <th className="px-4 py-3 font-medium">Required closure</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {meta.governanceGates.map((g) => (
              <tr key={g.id}>
                <td className="px-4 py-3 font-medium text-slate-900">{g.gate}</td>
                <td
                  className={`px-4 py-3 font-medium whitespace-nowrap ${
                    g.status === 'CONFLICT_AMENDMENT_REQUIRED' ? 'text-red-700' : 'text-amber-700'
                  }`}
                >
                  {g.status.replace(/_/g, ' ')}
                </td>
                <td className="px-4 py-3 text-slate-600 whitespace-nowrap">{g.owner}</td>
                <td className="px-4 py-3 text-slate-700">{g.requiredClosure}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
