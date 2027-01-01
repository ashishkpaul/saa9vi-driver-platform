import React, { useEffect, useState } from 'react';
import { Plus, X, FileCheck2 } from 'lucide-react';
import type { FleetPartner } from '../../shared/types.ts';
import { api, type WorkspacePayload } from '../lib/api.ts';
import { formatLocalTime, verificationTextClass } from './format.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';

interface PartnerControlViewProps {
  data: WorkspacePayload;
  onRefresh: (message?: string) => Promise<void>;
  onError: (msg: string) => void;
}

export function PartnerControlView({ data, onRefresh, onError }: PartnerControlViewProps) {
  const [search, setSearch] = useState('');
  const [stateFilter, setStateFilter] = useState('ALL');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [appOpen, setAppOpen] = useState(false);
  const [confirmState, setConfirmState] = useState<{ kind: 'APPROVE' | 'SUSPEND'; partner: FleetPartner } | null>(null);
  const [busy, setBusy] = useState(false);

  // Notes & profile editor inside drawer
  const [notesDraft, setNotesDraft] = useState('');
  const [notesReason, setNotesReason] = useState('');
  const [editContact, setEditContact] = useState('');
  const [editCapacity, setEditCapacity] = useState(50);
  const [editReason, setEditReason] = useState('');

  // New application form
  const [npCode, setNpCode] = useState('');
  const [npDisplay, setNpDisplay] = useState('');
  const [npLegal, setNpLegal] = useState('');
  const [npContact, setNpContact] = useState('');
  const [npComp, setNpComp] = useState('');
  const [npCap, setNpCap] = useState(50);
  const [npZones, setNpZones] = useState<string[]>(data.zones.slice(0, 1).map((z) => z.id));
  const [npNotes, setNpNotes] = useState('');
  const [npReason, setNpReason] = useState('');

  const isSuperOrRegional = data.user.role === 'SUPER_ADMIN' || data.user.role === 'REGIONAL_ADMIN';
  const isPartnerAdmin = data.user.role === 'PARTNER_ADMIN';

  useEffect(() => {
    const anyOpen = Boolean(selectedId || appOpen);
    if (!anyOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || busy || confirmState) return;
      if (appOpen) setAppOpen(false);
      else if (selectedId) setSelectedId(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedId, appOpen, busy, confirmState]);

  const partners = data.partners.filter((p) => {
    const q = search.trim().toLowerCase();
    const matchesSearch =
      !q ||
      p.displayName.toLowerCase().includes(q) ||
      p.code.toLowerCase().includes(q) ||
      p.legalName.toLowerCase().includes(q);
    const matchesState = stateFilter === 'ALL' || p.verificationState === stateFilter;
    return matchesSearch && matchesState;
  });

  const selected = selectedId ? data.partners.find((p) => p.id === selectedId) ?? null : null;

  const openPartner = (p: FleetPartner) => {
    setSelectedId(p.id);
    setNotesDraft(p.internalNotes ?? '');
    setNotesReason('');
    setEditContact(p.contactRef);
    setEditCapacity(p.dailyCapacity);
    setEditReason('');
  };

  const handleCreateApplication = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.createPartnerApplication({
        code: npCode,
        displayName: npDisplay,
        legalName: npLegal,
        contactRef: npContact,
        complianceRef: npComp,
        dailyCapacity: Number(npCap),
        zoneIds: npZones,
        applicationNotes: npNotes,
        reason: npReason,
      });
      setAppOpen(false);
      setNpCode('');
      setNpDisplay('');
      setNpLegal('');
      setNpContact('');
      setNpComp('');
      setNpNotes('');
      setNpReason('');
      await onRefresh('Recorded new fleet partner application in PENDING_REVIEW.');
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unable to submit partner application.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveNotes = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    setBusy(true);
    try {
      await api.updatePartnerInternalNotes(selected.id, notesDraft, notesReason);
      setNotesReason('');
      await onRefresh('Saved internal operations notes.');
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unable to save internal notes.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    setBusy(true);
    try {
      await api.updatePartnerProfile(selected.id, {
        contactRef: editContact,
        dailyCapacity: Number(editCapacity),
        reason: editReason,
      });
      setEditReason('');
      await onRefresh(`Updated profile for ${selected.displayName}.`);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unable to update partner profile.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-[260px] flex-1">
          <h1 className="text-xl font-bold tracking-tight text-slate-900 font-[var(--font-display)]">
            Fleet Partner Management
          </h1>
          <p className="mt-1 text-xs text-slate-500">
            Onboarding applications, compliance verification documents, fleet capacity, roster, and ops-only notes. Partner Admins can never self-approve or view other partners.
          </p>
        </div>

        {isSuperOrRegional && (
          <button
            type="button"
            onClick={() => setAppOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-md bg-[#0F4C5C] px-3 py-2 text-xs font-medium text-white hover:bg-[#0B3A47] whitespace-nowrap shrink-0"
          >
            <Plus className="h-3.5 w-3.5" />
            New application
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search partner name, code, or legal entity..."
            className="w-full max-w-xs rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-[#0F4C5C] focus:outline-none"
          />
          <select
            value={stateFilter}
            onChange={(e) => setStateFilter(e.target.value)}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-700 focus:border-[#0F4C5C] focus:outline-none"
          >
            <option value="ALL">All states</option>
            <option value="PENDING_REVIEW">Pending review</option>
            <option value="APPROVED">Approved</option>
            <option value="SUSPENDED">Suspended</option>
          </select>
        </div>
        <span className="text-xs text-slate-500 tabular-nums">{partners.length} partner(s) shown</span>
      </div>

      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-2.5">Partner</th>
                <th className="px-3 py-2.5">Zones</th>
                <th className="px-3 py-2.5">Capacity / Roster</th>
                <th className="px-3 py-2.5">Docs verified</th>
                <th className="px-3 py-2.5">Verification</th>
                <th className="px-4 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {partners.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-xs text-slate-500">
                    <p>No fleet partners match the current filter.</p>
                    {(search.trim() || stateFilter !== 'ALL') && (
                      <button
                        type="button"
                        onClick={() => {
                          setSearch('');
                          setStateFilter('ALL');
                        }}
                        className="mt-2 font-medium text-[#0F4C5C] hover:underline"
                      >
                        Clear filters
                      </button>
                    )}
                  </td>
                </tr>
              ) : (
                partners.map((partner) => {
                const rosterCount = data.drivers.filter((d) => d.partnerId === partner.id).length;
                const docs = partner.documents ?? [];
                const verifiedDocs = docs.filter((d) => d.verified).length;
                return (
                  <tr key={partner.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3">
                      <p className="font-semibold text-slate-900">{partner.displayName}</p>
                      <p className="font-mono text-[10px] text-slate-500">
                        {partner.code} · {partner.contactRef}
                      </p>
                    </td>
                    <td className="px-3 py-3 font-mono text-[11px] text-slate-700">
                      {partner.zoneIds
                        .map((zId) => data.zones.find((z) => z.id === zId)?.code ?? zId)
                        .join(', ')}
                    </td>
                    <td className="px-3 py-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {partner.dailyCapacity}/day · {rosterCount} driver(s)
                    </td>
                    <td className="px-3 py-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {verifiedDocs} / {docs.length}
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap">
                      <span className={verificationTextClass(partner.verificationState)}>
                        {partner.verificationState.replaceAll('_', ' ')}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => openPartner(partner)}
                        className="text-xs font-medium text-[#0F4C5C] hover:underline"
                      >
                        Inspect
                      </button>
                    </td>
                  </tr>
                );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Partner Detail Drawer */}
      {selected && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-slate-900/40 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (!busy && e.target === e.currentTarget) setSelectedId(null);
          }}
        >
          <div className="flex h-full w-full max-w-xl flex-col bg-white shadow-xl">
            <div className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900">{selected.displayName}</h2>
                <p className="font-mono text-xs text-slate-500">
                  {selected.code} · {selected.legalName}
                </p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => setSelectedId(null)}
                className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
                aria-label="Close partner drawer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-6 overflow-y-auto p-5 text-xs">
              {/* Verification Status & Actions */}
              <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3.5">
                <div>
                  <p className="text-[11px] uppercase tracking-wide text-slate-500">Verification state</p>
                  <p className={`mt-0.5 text-sm font-semibold ${verificationTextClass(selected.verificationState)}`}>
                    {selected.verificationState.replaceAll('_', ' ')}
                  </p>
                  {selected.statusReason && (
                    <p className="mt-0.5 text-[11px] text-slate-600">{selected.statusReason}</p>
                  )}
                </div>
                {isSuperOrRegional && (
                  <div className="flex gap-2">
                    {selected.verificationState !== 'APPROVED' && (
                      <button
                        type="button"
                        onClick={() => setConfirmState({ kind: 'APPROVE', partner: selected })}
                        className="rounded-md bg-[#0F4C5C] px-3 py-1.5 font-medium text-white hover:bg-[#0B3A47]"
                      >
                        Approve partner
                      </button>
                    )}
                    {selected.verificationState !== 'SUSPENDED' && (
                      <button
                        type="button"
                        onClick={() => setConfirmState({ kind: 'SUSPEND', partner: selected })}
                        className="rounded-md border border-red-300 bg-white px-3 py-1.5 font-medium text-red-700 hover:bg-red-50"
                      >
                        Suspend
                      </button>
                    )}
                  </div>
                )}
              </section>

              {/* Profile edit (Partner Admin can edit contact & capacity only) */}
              {(isSuperOrRegional || isPartnerAdmin) && (
                <form onSubmit={handleSaveProfile} className="space-y-3 rounded-lg border border-slate-200 p-4">
                  <h3 className="font-semibold text-slate-900">Contact &amp; capacity</h3>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block font-medium text-slate-600">Contact reference</label>
                      <input
                        required
                        value={editContact}
                        onChange={(e) => setEditContact(e.target.value)}
                        className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-slate-900"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block font-medium text-slate-600">Daily capacity</label>
                      <input
                        required
                        type="number"
                        min={1}
                        max={2000}
                        value={editCapacity}
                        onChange={(e) => setEditCapacity(Number(e.target.value))}
                        className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 font-mono text-slate-900"
                      />
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      required
                      minLength={4}
                      value={editReason}
                      onChange={(e) => setEditReason(e.target.value)}
                      placeholder="Audit reason for profile update"
                      className="flex-1 rounded-md border border-slate-300 px-2.5 py-1.5 text-slate-900"
                    />
                    <button
                      type="submit"
                      disabled={busy}
                      className="rounded-md border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                    >
                      Save
                    </button>
                  </div>
                </form>
              )}

              {/* Compliance Documents */}
              <section className="space-y-2">
                <h3 className="flex items-center gap-1.5 font-semibold text-slate-900">
                  <FileCheck2 className="h-4 w-4 text-[#0F4C5C]" />
                  Compliance &amp; verification documents
                </h3>
                {(selected.documents ?? []).length === 0 ? (
                  <p className="text-slate-500">No documents attached.</p>
                ) : (
                  <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
                    {(selected.documents ?? []).map((doc) => (
                      <li key={doc.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                        <div>
                          <p className="font-medium text-slate-900">
                            {doc.type.replaceAll('_', ' ')} · <span className="font-mono text-[11px]">{doc.referenceCode}</span>
                          </p>
                          <p className="text-[11px] text-slate-500">
                            Expires {formatLocalTime(doc.expiresAt)}
                            {doc.verified && doc.verifiedAt ? ` · Verified ${formatLocalTime(doc.verifiedAt)}` : ''}
                          </p>
                        </div>
                        <div className="flex items-center gap-3">
                          <span className={doc.verified ? 'font-medium text-emerald-700' : 'font-medium text-amber-700'}>
                            {doc.verified ? 'Verified' : 'Unverified'}
                          </span>
                          {isSuperOrRegional && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={async () => {
                                setBusy(true);
                                try {
                                  await api.verifyPartnerDocument(
                                    selected.id,
                                    doc.id,
                                    !doc.verified,
                                    !doc.verified
                                      ? `Verified ${doc.type} compliance document`
                                      : `Marked ${doc.type} document unverified for re-check`
                                  );
                                  await onRefresh(`Updated document status for ${doc.referenceCode}.`);
                                } catch (err) {
                                  onError(err instanceof Error ? err.message : 'Unable to update document verification.');
                                } finally {
                                  setBusy(false);
                                }
                              }}
                              className="text-xs font-medium text-[#0F4C5C] hover:underline"
                            >
                              {doc.verified ? 'Unverify' : 'Verify'}
                            </button>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* Driver Roster */}
              <section className="space-y-2">
                <h3 className="font-semibold text-slate-900">Driver roster</h3>
                {(() => {
                  const roster = data.drivers.filter((d) => d.partnerId === selected.id);
                  if (roster.length === 0) return <p className="text-slate-500">No drivers linked to this partner.</p>;
                  return (
                    <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
                      {roster.map((d) => (
                        <li key={d.id} className="flex items-center justify-between px-3 py-2">
                          <div>
                            <p className="font-medium text-slate-900">{d.name}</p>
                            <p className="font-mono text-[10px] text-slate-500">{d.code} · {d.vehicleLabel}</p>
                          </div>
                          <span className={verificationTextClass(d.verificationState)}>
                            {d.verificationState.replaceAll('_', ' ')}
                          </span>
                        </li>
                      ))}
                    </ul>
                  );
                })()}
              </section>

              {/* Internal Operations Notes (strictly omitted for PARTNER_ADMIN server-side and hidden here) */}
              {!isPartnerAdmin && (
                <form onSubmit={handleSaveNotes} className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-4">
                  <h3 className="font-semibold text-slate-900">Internal ops notes (hidden from partner)</h3>
                  <textarea
                    rows={3}
                    value={notesDraft}
                    onChange={(e) => setNotesDraft(e.target.value)}
                    disabled={!isSuperOrRegional}
                    className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-slate-900 disabled:bg-slate-100"
                  />
                  {isSuperOrRegional && (
                    <div className="flex items-center gap-2">
                      <input
                        required
                        minLength={4}
                        value={notesReason}
                        onChange={(e) => setNotesReason(e.target.value)}
                        placeholder="Audit reason for note update"
                        className="flex-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-slate-900"
                      />
                      <button
                        type="submit"
                        disabled={busy}
                        className="rounded-md bg-[#0F4C5C] px-3 py-1.5 font-medium text-white hover:bg-[#0B3A47] disabled:opacity-60 whitespace-nowrap"
                      >
                        Save note
                      </button>
                    </div>
                  )}
                </form>
              )}

              {/* Audit Trail for this partner */}
              <section className="space-y-2">
                <h3 className="font-semibold text-slate-900">Partner audit trail</h3>
                {(() => {
                  const entries = data.audit.filter((a) => a.targetId === selected.id);
                  if (entries.length === 0) return <p className="text-slate-500">No audit entries for this partner yet.</p>;
                  return (
                    <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
                      {entries.map((entry) => (
                        <li key={entry.id} className="px-3 py-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-[10px] font-semibold text-slate-700">{entry.action}</span>
                            <span className="text-[10px] text-slate-400">{formatLocalTime(entry.timestamp)}</span>
                          </div>
                          <p className="mt-0.5 text-slate-700">{entry.summary}</p>
                        </li>
                      ))}
                    </ul>
                  );
                })()}
              </section>
            </div>
          </div>
        </div>
      )}

      {/* New Partner Application Modal */}
      {appOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (!busy && e.target === e.currentTarget) setAppOpen(false);
          }}
        >
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg border border-slate-200 bg-white shadow-lg">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <h2 className="text-base font-semibold text-slate-900">New fleet partner application</h2>
              <button
                type="button"
                disabled={busy}
                onClick={() => setAppOpen(false)}
                className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
                aria-label="Close application modal"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleCreateApplication} className="space-y-3 p-5 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Partner code</label>
                  <input required value={npCode} onChange={(e) => setNpCode(e.target.value)} placeholder="FP-BLR-04" className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900" />
                </div>
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Daily capacity</label>
                  <input required type="number" min={1} max={2000} value={npCap} onChange={(e) => setNpCap(Number(e.target.value))} className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900" />
                </div>
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Display name</label>
                <input required value={npDisplay} onChange={(e) => setNpDisplay(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900" />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Legal entity name</label>
                <input required value={npLegal} onChange={(e) => setNpLegal(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Contact ref</label>
                  <input required value={npContact} onChange={(e) => setNpContact(e.target.value)} placeholder="ops@partner.example" className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900" />
                </div>
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Compliance ref</label>
                  <input required value={npComp} onChange={(e) => setNpComp(e.target.value)} placeholder="CMP-2026-X04" className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900" />
                </div>
              </div>
              <div>
                <p className="mb-1.5 font-medium text-slate-700">Requested operational zones</p>
                <div className="flex flex-wrap gap-3">
                  {data.zones.map((z) => (
                    <label key={z.id} className="inline-flex items-center gap-1.5 text-slate-700">
                      <input
                        type="checkbox"
                        checked={npZones.includes(z.id)}
                        onChange={() =>
                          setNpZones((prev) =>
                            prev.includes(z.id) ? prev.filter((x) => x !== z.id) : [...prev, z.id]
                          )
                        }
                      />
                      {z.code}
                    </label>
                  ))}
                </div>
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Application notes</label>
                <textarea rows={2} value={npNotes} onChange={(e) => setNpNotes(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900" />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Mandatory audit reason</label>
                <input required minLength={4} value={npReason} onChange={(e) => setNpReason(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900" />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" disabled={busy} onClick={() => setAppOpen(false)} className="rounded-md border border-slate-300 px-4 py-2 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60">Cancel</button>
                <button type="submit" disabled={busy || npZones.length === 0} className="rounded-md bg-[#0F4C5C] px-4 py-2 font-medium text-white hover:bg-[#0B3A47] disabled:opacity-60">
                  {busy ? 'Submitting...' : 'Submit application'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={
          confirmState?.kind === 'APPROVE'
            ? `Approve ${confirmState.partner.displayName}`
            : `Suspend ${confirmState?.partner.displayName ?? ''}`
        }
        description={
          confirmState?.kind === 'APPROVE'
            ? 'Grants operational eligibility for dispatch offers in assigned zones.'
            : 'Blocks this partner from new assignments. Existing active deliveries remain inspectable.'
        }
        confirmLabel={confirmState?.kind === 'APPROVE' ? 'Approve partner' : 'Suspend partner'}
        destructive={confirmState?.kind === 'SUSPEND'}
        requireReason
        busy={busy}
        onCancel={() => setConfirmState(null)}
        onConfirm={async (reason) => {
          if (!confirmState) return;
          setBusy(true);
          try {
            if (confirmState.kind === 'APPROVE') {
              await api.approvePartner(confirmState.partner.id, reason);
              await onRefresh(`Approved ${confirmState.partner.displayName}.`);
            } else {
              await api.suspendPartner(confirmState.partner.id, reason);
              await onRefresh(`Suspended ${confirmState.partner.displayName}.`);
            }
          } catch (err) {
            onError(err instanceof Error ? err.message : 'Status transition failed.');
          } finally {
            setBusy(false);
            setConfirmState(null);
          }
        }}
      />
    </div>
  );
}
