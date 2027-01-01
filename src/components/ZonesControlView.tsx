import React, { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import type { OperationalZone, Region } from '../../shared/types.ts';
import { api, type WorkspacePayload } from '../lib/api.ts';
import { CoverageMapAdapter } from './CoverageMapAdapter.tsx';
import { formatLocalTime } from './format.ts';

interface ZonesControlViewProps {
  data: WorkspacePayload;
  onSelectDelivery: (id: string) => void;
  onRefresh: (message?: string) => Promise<void>;
  onError: (msg: string) => void;
}

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function ZonesControlView({ data, onSelectDelivery, onRefresh, onError }: ZonesControlViewProps) {
  const [tab, setTab] = useState<'zones' | 'regions'>('zones');
  const [search, setSearch] = useState('');
  const [editingZone, setEditingZone] = useState<OperationalZone | null>(null);
  const [createZoneOpen, setCreateZoneOpen] = useState(false);
  const [createRegionOpen, setCreateRegionOpen] = useState(false);
  const [editingRegion, setEditingRegion] = useState<Region | null>(null);
  const [busy, setBusy] = useState(false);

  const isSuper = data.user.role === 'SUPER_ADMIN';
  const canEditZones =
    isSuper || data.user.role === 'REGIONAL_ADMIN' || data.user.role === 'ZONE_ADMIN';

  // Zone editor state
  const [zName, setZName] = useState('');
  const [zDesc, setZDesc] = useState('');
  const [zEnabled, setZEnabled] = useState(true);
  const [zPincodes, setZPincodes] = useState('');
  const [zCapKm, setZCapKm] = useState(7);
  const [zCapacity, setZCapacity] = useState(40);
  const [zAttempts, setZAttempts] = useState(2);
  const [zDays, setZDays] = useState<number[]>([1, 2, 3, 4, 5, 6]);
  const [zStart, setZStart] = useState('07:00');
  const [zEnd, setZEnd] = useState('22:00');
  const [zBlackout, setZBlackout] = useState('');
  const [zManagers, setZManagers] = useState<string[]>([]);
  const [zRef, setZRef] = useState('');
  const [zReason, setZReason] = useState('');

  // Create zone state
  const [nzCode, setNzCode] = useState('');
  const [nzName, setNzName] = useState('');
  const [nzRegionId, setNzRegionId] = useState(data.regions[0]?.id ?? '');
  const [nzPincodes, setNzPincodes] = useState('');
  const [nzRef, setNzRef] = useState('');
  const [nzCapacity, setNzCapacity] = useState(30);

  // Region state
  const [rCode, setRCode] = useState('');
  const [rName, setRName] = useState('');
  const [rDesc, setRDesc] = useState('');
  const [rActive, setRActive] = useState(true);
  const [rReason, setRReason] = useState('');

  useEffect(() => {
    const anyOpen = Boolean(editingZone || createZoneOpen || createRegionOpen || editingRegion);
    if (!anyOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || busy) return;
      if (editingZone) setEditingZone(null);
      else if (createZoneOpen) setCreateZoneOpen(false);
      else if (createRegionOpen || editingRegion) {
        setCreateRegionOpen(false);
        setEditingRegion(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingZone, createZoneOpen, createRegionOpen, editingRegion, busy]);

  const filteredZones = data.zones.filter((z) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      z.name.toLowerCase().includes(q) ||
      z.code.toLowerCase().includes(q) ||
      z.pincodes.some((p) => p.includes(q)) ||
      z.saa9viDispatchZoneRef.toLowerCase().includes(q)
    );
  });

  const eligibleManagers = data.platformUsers.filter(
    (u) => u.role === 'SUPER_ADMIN' || u.role === 'REGIONAL_ADMIN' || u.role === 'ZONE_ADMIN'
  );

  const openZoneEditor = (zone: OperationalZone) => {
    setEditingZone(zone);
    setZName(zone.name);
    setZDesc(zone.description ?? '');
    setZEnabled(zone.enabled);
    setZPincodes(zone.pincodes.join(', '));
    setZCapKm(zone.localDistanceCapKm);
    setZCapacity(zone.activeCapacityLimit);
    setZAttempts(zone.maxDeliveryAttempts);
    setZDays(zone.workingDays ?? [1, 2, 3, 4, 5, 6]);
    setZStart(zone.workingHoursStart ?? '07:00');
    setZEnd(zone.workingHoursEnd ?? '22:00');
    setZBlackout((zone.blackoutDates ?? []).join(', '));
    setZManagers(zone.assignedManagerIds ?? []);
    setZRef(zone.saa9viDispatchZoneRef);
    setZReason('');
  };

  const toggleDay = (d: number) => {
    setZDays((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d].sort()));
  };

  const handleSaveZone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingZone) return;
    setBusy(true);
    try {
      const pincodes = zPincodes
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const blackoutDates = zBlackout
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      await api.updateZone(editingZone.id, {
        name: zName,
        description: zDesc,
        enabled: zEnabled,
        pincodes,
        localDistanceCapKm: Number(zCapKm),
        radiusKm: Number(zCapKm),
        activeCapacityLimit: Number(zCapacity),
        maxDeliveryAttempts: Number(zAttempts),
        workingDays: zDays,
        workingHoursStart: zStart,
        workingHoursEnd: zEnd,
        blackoutDates,
        assignedManagerIds: isSuper ? zManagers : undefined,
        saa9viDispatchZoneRef: zRef,
        reason: zReason.trim(),
      });
      setEditingZone(null);
      await onRefresh(`Updated operational zone ${editingZone.code}.`);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unable to save operational zone.');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateZone = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.createZone({
        code: nzCode,
        regionId: nzRegionId,
        name: nzName,
        pincodes: nzPincodes
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        localDistanceCapKm: 7,
        radiusKm: 7,
        maxDeliveryAttempts: 2,
        activeCapacityLimit: Number(nzCapacity),
        saa9viDispatchZoneRef: nzRef,
      });
      setCreateZoneOpen(false);
      setNzCode('');
      setNzName('');
      setNzPincodes('');
      setNzRef('');
      await onRefresh('Created new operational zone (independent of Saa9vi commercial DispatchZoneConfig).');
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unable to create zone.');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateRegion = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.createRegion({ code: rCode, name: rName, description: rDesc, reason: rReason });
      setCreateRegionOpen(false);
      setRCode('');
      setRName('');
      setRDesc('');
      setRReason('');
      await onRefresh('Created new operational region.');
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unable to create region.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveRegion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRegion) return;
    setBusy(true);
    try {
      await api.updateRegion(editingRegion.id, {
        name: rName,
        description: rDesc,
        active: rActive,
        reason: rReason,
      });
      setEditingRegion(null);
      await onRefresh(`Updated region ${editingRegion.code}.`);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unable to update region.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-[260px] flex-1">
          <h1 className="text-xl font-bold tracking-tight text-slate-900 font-[var(--font-display)]">
            Regions &amp; Operational Zones
          </h1>
          <p className="mt-1 text-xs text-slate-500">
            Operational zones govern local fleet coverage (max 7 km), hours, blackouts, and capacity — strictly separate from Saa9vi commercial <span className="font-mono">DispatchZoneConfig</span>.
          </p>
        </div>

        {isSuper && (
          <div className="flex items-center gap-2">
            {tab === 'regions' ? (
              <button
                type="button"
                onClick={() => {
                  setRCode('');
                  setRName('');
                  setRDesc('');
                  setRReason('');
                  setCreateRegionOpen(true);
                }}
                className="inline-flex items-center gap-1.5 rounded-md bg-[#0F4C5C] px-3 py-2 text-xs font-medium text-white hover:bg-[#0B3A47] whitespace-nowrap shrink-0"
              >
                <Plus className="h-3.5 w-3.5" />
                New region
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setCreateZoneOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-md bg-[#0F4C5C] px-3 py-2 text-xs font-medium text-white hover:bg-[#0B3A47] whitespace-nowrap shrink-0"
              >
                <Plus className="h-3.5 w-3.5" />
                New operational zone
              </button>
            )}
          </div>
        )}
      </div>

      {/* Tabs */}
      <div className="flex gap-6 border-b border-slate-200 text-xs font-medium">
        <button
          type="button"
          onClick={() => setTab('zones')}
          className={`border-b-2 pb-2.5 whitespace-nowrap ${
            tab === 'zones' ? 'border-[#0F4C5C] text-[#0F4C5C]' : 'border-transparent text-slate-500 hover:text-slate-900'
          }`}
        >
          Operational Zones ({data.zones.length})
        </button>
        <button
          type="button"
          onClick={() => setTab('regions')}
          className={`border-b-2 pb-2.5 whitespace-nowrap ${
            tab === 'regions' ? 'border-[#0F4C5C] text-[#0F4C5C]' : 'border-transparent text-slate-500 hover:text-slate-900'
          }`}
        >
          Regions ({data.regions.length})
        </button>
      </div>

      {tab === 'zones' && (
        <div className="space-y-5">
          <CoverageMapAdapter
            zones={filteredZones}
            deliveries={data.deliveries}
            drivers={data.drivers}
            presence={data.presence}
            onSelectDelivery={onSelectDelivery}
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search zone code, name, pincode, or dispatch ref..."
              className="w-full max-w-sm rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-[#0F4C5C] focus:outline-none"
            />
            <span className="text-xs text-slate-500 tabular-nums">{filteredZones.length} zone(s) shown</span>
          </div>

          <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5">Zone</th>
                    <th className="px-3 py-2.5">Pincodes</th>
                    <th className="px-3 py-2.5">Hours / Days</th>
                    <th className="px-3 py-2.5">Radius / Cap</th>
                    <th className="px-3 py-2.5">Partners / Drivers</th>
                    <th className="px-3 py-2.5">Status</th>
                    <th className="px-4 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredZones.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-10 text-center text-xs text-slate-500">
                        <p>No operational zones match your search.</p>
                        {search.trim() && (
                          <button
                            type="button"
                            onClick={() => setSearch('')}
                            className="mt-2 font-medium text-[#0F4C5C] hover:underline"
                          >
                            Clear search
                          </button>
                        )}
                      </td>
                    </tr>
                  ) : (
                    filteredZones.map((zone) => {
                    const region = data.regions.find((r) => r.id === zone.regionId);
                    const partnerCount = data.partners.filter(
                      (p) => p.verificationState === 'APPROVED' && p.zoneIds.includes(zone.id)
                    ).length;
                    const driverCount = data.drivers.filter(
                      (d) => d.verificationState === 'APPROVED' && d.zoneIds.includes(zone.id)
                    ).length;
                    const days = (zone.workingDays ?? [1, 2, 3, 4, 5, 6]).length;
                    return (
                      <tr key={zone.id} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3">
                          <p className="font-semibold text-slate-900">{zone.name}</p>
                          <p className="font-mono text-[10px] text-slate-500">
                            {zone.code} · {region?.name ?? zone.regionId}
                          </p>
                          <p className="text-[10px] text-slate-400">Ref: {zone.saa9viDispatchZoneRef}</p>
                        </td>
                        <td className="px-3 py-3 font-mono text-[11px] text-slate-700">{zone.pincodes.join(', ')}</td>
                        <td className="px-3 py-3 text-[11px] text-slate-600">
                          <p>
                            {zone.workingHoursStart ?? '07:00'}–{zone.workingHoursEnd ?? '22:00'}
                          </p>
                          <p className="text-slate-400">
                            {days} day(s)/wk · {(zone.blackoutDates ?? []).length} blackout(s)
                          </p>
                        </td>
                        <td className="px-3 py-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                          {zone.localDistanceCapKm} km · {zone.activeCapacityLimit} cap
                        </td>
                        <td className="px-3 py-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                          {partnerCount} / {driverCount}
                        </td>
                        <td className="px-3 py-3 whitespace-nowrap">
                          <span className={zone.enabled ? 'font-medium text-emerald-700' : 'font-medium text-red-700'}>
                            {zone.enabled ? 'Enabled' : 'Disabled'}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          {canEditZones && (
                            <button
                              type="button"
                              onClick={() => openZoneEditor(zone)}
                              className="text-xs font-medium text-[#0F4C5C] hover:underline"
                            >
                              Configure
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {tab === 'regions' && (
        <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">Region</th>
                  <th className="px-3 py-2.5">Description</th>
                  <th className="px-3 py-2.5">Zones</th>
                  <th className="px-3 py-2.5">Status</th>
                  <th className="px-3 py-2.5">Updated</th>
                  <th className="px-4 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.regions.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-10 text-center text-xs text-slate-500">
                      No operational regions configured yet.
                    </td>
                  </tr>
                ) : (
                  data.regions.map((region) => {
                  const zoneCount = data.zones.filter((z) => z.regionId === region.id).length;
                  return (
                    <tr key={region.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3">
                        <p className="font-semibold text-slate-900">{region.name}</p>
                        <p className="font-mono text-[10px] text-slate-500">{region.code}</p>
                      </td>
                      <td className="px-3 py-3 text-slate-600">{region.description ?? '—'}</td>
                      <td className="px-3 py-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">{zoneCount}</td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <span className={region.active ? 'font-medium text-emerald-700' : 'font-medium text-red-700'}>
                          {region.active ? 'Active' : 'Inactive'}
                        </span>
                      </td>
                      <td className="px-3 py-3 text-slate-500 whitespace-nowrap">{formatLocalTime(region.updatedAt)}</td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        {isSuper && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingRegion(region);
                              setRName(region.name);
                              setRDesc(region.description ?? '');
                              setRActive(region.active);
                              setRReason('');
                            }}
                            className="text-xs font-medium text-[#0F4C5C] hover:underline"
                          >
                            Edit
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Zone Editor Drawer */}
      {editingZone && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-slate-900/40 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (!busy && e.target === e.currentTarget) setEditingZone(null);
          }}
        >
          <div className="flex h-full w-full max-w-lg flex-col bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Edit operational zone</h2>
                <p className="font-mono text-xs text-slate-500">{editingZone.code}</p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => setEditingZone(null)}
                className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
                aria-label="Close zone editor"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleSaveZone} className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
              <div className="rounded border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
                Changes here affect Driver Platform operational dispatch only — commercial eligibility remains owned by Saa9vi Shipping (<span className="font-mono">{zRef}</span>).
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Zone name</label>
                  <input
                    required
                    value={zName}
                    onChange={(e) => setZName(e.target.value)}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Saa9vi dispatch zone ref</label>
                  <input
                    required
                    value={zRef}
                    onChange={(e) => setZRef(e.target.value)}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block font-medium text-slate-700">Description</label>
                <input
                  value={zDesc}
                  onChange={(e) => setZDesc(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900"
                />
              </div>

              <div>
                <label className="mb-1 block font-medium text-slate-700">Covered pincodes (comma-separated)</label>
                <input
                  required
                  value={zPincodes}
                  onChange={(e) => setZPincodes(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
                />
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Radius cap (≤7 km)</label>
                  <input
                    type="number"
                    min={1}
                    max={7}
                    step={0.5}
                    value={zCapKm}
                    onChange={(e) => setZCapKm(Number(e.target.value))}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Active capacity</label>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    value={zCapacity}
                    onChange={(e) => setZCapacity(Number(e.target.value))}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Max attempts</label>
                  <input
                    type="number"
                    min={1}
                    max={5}
                    value={zAttempts}
                    onChange={(e) => setZAttempts(Number(e.target.value))}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
                  />
                </div>
              </div>

              <div>
                <p className="mb-1.5 font-medium text-slate-700">Working days</p>
                <div className="flex flex-wrap gap-2">
                  {DAY_LABELS.map((label, idx) => (
                    <button
                      key={label}
                      type="button"
                      onClick={() => toggleDay(idx)}
                      className={`rounded border px-2.5 py-1 text-[11px] font-medium ${
                        zDays.includes(idx)
                          ? 'border-[#0F4C5C] bg-[#EDF4F6] text-[#0F4C5C]'
                          : 'border-slate-200 bg-white text-slate-500'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Working hours start</label>
                  <input
                    type="time"
                    value={zStart}
                    onChange={(e) => setZStart(e.target.value)}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Working hours end</label>
                  <input
                    type="time"
                    value={zEnd}
                    onChange={(e) => setZEnd(e.target.value)}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block font-medium text-slate-700">Holiday / blackout dates (YYYY-MM-DD, comma-separated)</label>
                <input
                  value={zBlackout}
                  onChange={(e) => setZBlackout(e.target.value)}
                  placeholder="2027-01-26, 2027-08-15"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
                />
              </div>

              {isSuper && eligibleManagers.length > 0 && (
                <div>
                  <p className="mb-1.5 font-medium text-slate-700">Assigned zone managers</p>
                  <div className="space-y-1">
                    {eligibleManagers.map((m) => (
                      <label key={m.id} className="flex items-center gap-2 text-slate-700">
                        <input
                          type="checkbox"
                          checked={zManagers.includes(m.id)}
                          onChange={() =>
                            setZManagers((prev) =>
                              prev.includes(m.id) ? prev.filter((x) => x !== m.id) : [...prev, m.id]
                            )
                          }
                        />
                        {m.name} ({m.role})
                      </label>
                    ))}
                  </div>
                </div>
              )}

              <label className="inline-flex items-center gap-2 text-slate-700">
                <input type="checkbox" checked={zEnabled} onChange={(e) => setZEnabled(e.target.checked)} />
                Zone enabled for operational dispatch
              </label>

              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label className="block font-medium text-slate-700">Mandatory audit reason</label>
                  <span className={`font-mono text-[11px] tabular-nums ${zReason.trim().length >= 4 ? 'text-emerald-700' : 'text-slate-400'}`}>
                    {zReason.trim().length}/4 min
                  </span>
                </div>
                <textarea
                  required
                  minLength={4}
                  rows={2}
                  value={zReason}
                  onChange={(e) => setZReason(e.target.value)}
                  placeholder="Explain operational schedule or coverage update"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900 focus:border-[#0F4C5C] focus:outline-none"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingZone(null)}
                  className="rounded-md border border-slate-300 px-4 py-2 font-medium text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-md bg-[#0F4C5C] px-4 py-2 font-medium text-white hover:bg-[#0B3A47] disabled:opacity-60"
                >
                  {busy ? 'Saving...' : 'Save zone'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Create Zone Modal */}
      {createZoneOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (!busy && e.target === e.currentTarget) setCreateZoneOpen(false);
          }}
        >
          <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white shadow-lg">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <h2 className="text-base font-semibold text-slate-900">New operational zone</h2>
              <button
                type="button"
                disabled={busy}
                onClick={() => setCreateZoneOpen(false)}
                className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
                aria-label="Close new zone modal"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleCreateZone} className="space-y-3 p-5 text-xs">
              <div>
                <label className="mb-1 block font-medium text-slate-700">Region</label>
                <select
                  value={nzRegionId}
                  onChange={(e) => setNzRegionId(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900"
                >
                  {data.regions.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.code})
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Zone code</label>
                  <input required value={nzCode} onChange={(e) => setNzCode(e.target.value)} placeholder="OPZ-BLR-STH" className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900" />
                </div>
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Active capacity</label>
                  <input required type="number" min={1} max={500} value={nzCapacity} onChange={(e) => setNzCapacity(Number(e.target.value))} className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900" />
                </div>
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Zone name</label>
                <input required value={nzName} onChange={(e) => setNzName(e.target.value)} placeholder="Bengaluru South" className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900" />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Pincodes (comma-separated)</label>
                <input required value={nzPincodes} onChange={(e) => setNzPincodes(e.target.value)} placeholder="560011, 560041" className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900" />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Saa9vi dispatch zone ref</label>
                <input required value={nzRef} onChange={(e) => setNzRef(e.target.value)} placeholder="sa9-dz-blr-south" className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900" />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" disabled={busy} onClick={() => setCreateZoneOpen(false)} className="rounded-md border border-slate-300 px-4 py-2 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60">Cancel</button>
                <button type="submit" disabled={busy} className="rounded-md bg-[#0F4C5C] px-4 py-2 font-medium text-white hover:bg-[#0B3A47] disabled:opacity-60">
                  {busy ? 'Creating...' : 'Create zone'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Create/Edit Region Modal */}
      {(createRegionOpen || editingRegion) && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (!busy && e.target === e.currentTarget) {
              setCreateRegionOpen(false);
              setEditingRegion(null);
            }
          }}
        >
          <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white shadow-lg">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <h2 className="text-base font-semibold text-slate-900">
                {editingRegion ? `Edit region ${editingRegion.code}` : 'New operational region'}
              </h2>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setCreateRegionOpen(false);
                  setEditingRegion(null);
                }}
                className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
                aria-label="Close region modal"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={editingRegion ? handleSaveRegion : handleCreateRegion} className="space-y-3 p-5 text-xs">
              {!editingRegion && (
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Region code</label>
                  <input required value={rCode} onChange={(e) => setRCode(e.target.value)} placeholder="IN-TN-MAA" className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900" />
                </div>
              )}
              <div>
                <label className="mb-1 block font-medium text-slate-700">Region name</label>
                <input required value={rName} onChange={(e) => setRName(e.target.value)} placeholder="Chennai Metro" className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900" />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Description</label>
                <input value={rDesc} onChange={(e) => setRDesc(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900" />
              </div>
              {editingRegion && (
                <label className="inline-flex items-center gap-2 text-slate-700">
                  <input type="checkbox" checked={rActive} onChange={(e) => setRActive(e.target.checked)} />
                  Region active
                </label>
              )}
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label className="block font-medium text-slate-700">Mandatory audit reason</label>
                  <span className={`font-mono text-[11px] tabular-nums ${rReason.trim().length >= 4 ? 'text-emerald-700' : 'text-slate-400'}`}>
                    {rReason.trim().length}/4 min
                  </span>
                </div>
                <input required minLength={4} value={rReason} onChange={(e) => setRReason(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900 focus:border-[#0F4C5C] focus:outline-none" />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setCreateRegionOpen(false);
                    setEditingRegion(null);
                  }}
                  className="rounded-md border border-slate-300 px-4 py-2 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                >
                  Cancel
                </button>
                <button type="submit" disabled={busy} className="rounded-md bg-[#0F4C5C] px-4 py-2 font-medium text-white hover:bg-[#0B3A47] disabled:opacity-60">
                  {busy ? 'Saving...' : editingRegion ? 'Save region' : 'Create region'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
