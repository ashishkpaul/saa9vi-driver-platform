import React, { useEffect, useState } from 'react';
import { UserPlus, X, ShieldCheck, LogOut } from 'lucide-react';
import type { PlatformRole, PlatformUserDTO } from '../../shared/types.ts';
import { ROLE_PERMISSION_MATRIX } from '../../shared/permissions.ts';
import { api, type WorkspacePayload } from '../lib/api.ts';
import { formatLocalTime, formatRoleLabel } from './format.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';

interface UserAccessViewProps {
  data: WorkspacePayload;
  onRefresh: (message?: string) => Promise<void>;
  onError: (msg: string) => void;
}

const ALL_ROLES: PlatformRole[] = [
  'SUPER_ADMIN',
  'REGIONAL_ADMIN',
  'ZONE_ADMIN',
  'PARTNER_ADMIN',
  'RIDER',
];

const MATRIX_TONE: Record<'FULL' | 'SCOPED' | 'READ' | 'NONE', string> = {
  FULL: 'text-emerald-700 font-semibold',
  SCOPED: 'text-[#0F4C5C] font-medium',
  READ: 'text-slate-600',
  NONE: 'text-slate-300',
};

export function UserAccessView({ data, onRefresh, onError }: UserAccessViewProps) {
  const [tab, setTab] = useState<'users' | 'matrix' | 'audit'>('users');
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('ALL');
  const [inviteOpen, setInviteOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<PlatformUserDTO | null>(null);
  const [confirmAction, setConfirmAction] = useState<
    | { kind: 'DEACTIVATE'; user: PlatformUserDTO }
    | { kind: 'ACTIVATE'; user: PlatformUserDTO }
    | { kind: 'REVOKE'; user: PlatformUserDTO }
    | null
  >(null);
  const [busy, setBusy] = useState(false);

  // Invite form state
  const [invName, setInvName] = useState('');
  const [invEmail, setInvEmail] = useState('');
  const [invRole, setInvRole] = useState<PlatformRole>('ZONE_ADMIN');
  const [invRegions, setInvRegions] = useState<string[]>([]);
  const [invZones, setInvZones] = useState<string[]>([]);
  const [invPartnerId, setInvPartnerId] = useState('');
  const [invDriverId, setInvDriverId] = useState('');
  const [invOverride, setInvOverride] = useState(false);
  const [invReason, setInvReason] = useState('');

  // Edit form state
  const [edName, setEdName] = useState('');
  const [edRole, setEdRole] = useState<PlatformRole>('ZONE_ADMIN');
  const [edRegions, setEdRegions] = useState<string[]>([]);
  const [edZones, setEdZones] = useState<string[]>([]);
  const [edPartnerId, setEdPartnerId] = useState('');
  const [edDriverId, setEdDriverId] = useState('');
  const [edOverride, setEdOverride] = useState(false);
  const [edReason, setEdReason] = useState('');

  useEffect(() => {
    const anyOpen = Boolean(inviteOpen || editingUser);
    if (!anyOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || busy || confirmAction) return;
      if (inviteOpen) setInviteOpen(false);
      else if (editingUser) setEditingUser(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [inviteOpen, editingUser, busy, confirmAction]);

  const users = data.platformUsers.filter((u) => {
    const matchesSearch =
      !search.trim() ||
      u.name.toLowerCase().includes(search.toLowerCase()) ||
      u.email.toLowerCase().includes(search.toLowerCase());
    const matchesRole = roleFilter === 'ALL' || u.role === roleFilter;
    return matchesSearch && matchesRole;
  });

  const accessAudit = data.audit.filter((a) => a.targetType === 'USER' || a.targetType === 'SESSION');

  const openEdit = (user: PlatformUserDTO) => {
    setEditingUser(user);
    setEdName(user.name);
    setEdRole(user.role);
    setEdRegions(user.assignedRegionIds);
    setEdZones(user.assignedZoneIds);
    setEdPartnerId(user.partnerId ?? '');
    setEdDriverId(user.driverId ?? '');
    setEdOverride(user.canOverride);
    setEdReason('');
  };

  const toggleId = (list: string[], id: string, setter: (next: string[]) => void) => {
    setter(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  };

  const handleInviteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.inviteUser({
        name: invName,
        email: invEmail,
        role: invRole,
        assignedRegionIds: invRegions,
        assignedZoneIds: invZones,
        partnerId: invPartnerId || null,
        driverId: invDriverId || null,
        canOverride: invRole === 'SUPER_ADMIN' ? invOverride : false,
        reason: invReason.trim() || 'Initial platform user invite',
      });
      setInviteOpen(false);
      setInvName('');
      setInvEmail('');
      setInvRole('ZONE_ADMIN');
      setInvRegions([]);
      setInvZones([]);
      setInvPartnerId('');
      setInvDriverId('');
      setInvOverride(false);
      setInvReason('');
      await onRefresh('Platform user invited and recorded in audit trail.');
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unable to create user.');
    } finally {
      setBusy(false);
    }
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    setBusy(true);
    try {
      await api.updateUser(editingUser.id, {
        name: edName,
        role: edRole,
        assignedRegionIds: edRegions,
        assignedZoneIds: edZones,
        partnerId: edPartnerId || null,
        driverId: edDriverId || null,
        canOverride: edRole === 'SUPER_ADMIN' ? edOverride : false,
        reason: edReason.trim(),
      });
      setEditingUser(null);
      await onRefresh(`Updated access profile for ${edName}.`);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unable to update user access.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-[260px] flex-1">
          <h1 className="text-xl font-bold tracking-tight text-slate-900 font-[var(--font-display)]">
            Users &amp; Access Management
          </h1>
          <p className="mt-1 text-xs text-slate-500">
            Super Admin only · Backend-enforced RBAC, scope assignment, session revocation, and role-permission matrix.
          </p>
        </div>

        <button
          type="button"
          onClick={() => setInviteOpen(true)}
          className="inline-flex items-center gap-1.5 rounded-md bg-[#0F4C5C] px-3 py-2 text-xs font-medium text-white hover:bg-[#0B3A47] whitespace-nowrap shrink-0"
        >
          <UserPlus className="h-3.5 w-3.5" />
          Invite user
        </button>
      </div>

      {/* Tabs */}
      <div className="flex gap-6 border-b border-slate-200 text-xs font-medium">
        {[
          { key: 'users' as const, label: `Users (${data.platformUsers.length})` },
          { key: 'matrix' as const, label: 'Role-Permission Matrix' },
          { key: 'audit' as const, label: `Permission Changes (${accessAudit.length})` },
        ].map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => setTab(item.key)}
            className={`border-b-2 pb-2.5 transition-colors whitespace-nowrap ${
              tab === item.key
                ? 'border-[#0F4C5C] text-[#0F4C5C]'
                : 'border-transparent text-slate-500 hover:text-slate-900'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'users' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search by name or email..."
                className="w-full max-w-xs rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-[#0F4C5C] focus:outline-none"
              />
              <select
                value={roleFilter}
                onChange={(e) => setRoleFilter(e.target.value)}
                className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-700 focus:border-[#0F4C5C] focus:outline-none"
              >
                <option value="ALL">All roles</option>
                {ALL_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {formatRoleLabel(r)}
                  </option>
                ))}
              </select>
            </div>
            <span className="text-xs text-slate-500 tabular-nums">{users.length} user(s) shown</span>
          </div>

          <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5">User</th>
                    <th className="px-3 py-2.5">Role</th>
                    <th className="px-3 py-2.5">Scope</th>
                    <th className="px-3 py-2.5">Status</th>
                    <th className="px-3 py-2.5">Sessions</th>
                    <th className="px-3 py-2.5">Last login</th>
                    <th className="px-4 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {users.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-10 text-center text-xs text-slate-500">
                        <p>No users match the current filter.</p>
                        {(search.trim() || roleFilter !== 'ALL') && (
                          <button
                            type="button"
                            onClick={() => {
                              setSearch('');
                              setRoleFilter('ALL');
                            }}
                            className="mt-2 font-medium text-[#0F4C5C] hover:underline"
                          >
                            Clear filters
                          </button>
                        )}
                      </td>
                    </tr>
                  ) : (
                    users.map((u) => {
                    const partner = u.partnerId ? data.partners.find((p) => p.id === u.partnerId) : null;
                    const driver = u.driverId ? data.drivers.find((d) => d.id === u.driverId) : null;
                    const isSelf = u.id === data.user.id;
                    return (
                      <tr key={u.id} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3">
                          <p className="font-semibold text-slate-900">
                            {u.name} {isSelf && <span className="font-normal text-slate-400">(you)</span>}
                          </p>
                          <p className="text-[11px] text-slate-500">{u.email}</p>
                        </td>
                        <td className="px-3 py-3">
                          <p className="font-medium text-slate-800">{formatRoleLabel(u.role)}</p>
                          {u.canOverride && <p className="text-[10px] text-amber-700 font-medium">Override enabled</p>}
                        </td>
                        <td className="px-3 py-3 text-[11px] text-slate-600">
                          {u.role === 'SUPER_ADMIN'
                            ? 'Global (all regions & zones)'
                            : u.role === 'PARTNER_ADMIN'
                              ? `Partner: ${partner?.displayName ?? u.partnerId ?? 'Unlinked'}`
                              : u.role === 'RIDER'
                                ? `Driver: ${driver?.code ?? u.driverId ?? 'Unlinked'}`
                                : `${u.assignedRegionIds.length} region(s) · ${u.assignedZoneIds.length} zone(s)`}
                        </td>
                        <td className="px-3 py-3">
                          <span className={u.active ? 'font-medium text-emerald-700' : 'font-medium text-red-700'}>
                            {u.active ? 'Active' : 'Deactivated'}
                          </span>
                        </td>
                        <td className="px-3 py-3 font-mono tabular-nums text-slate-700">{u.activeSessionCount}</td>
                        <td className="px-3 py-3 text-slate-500 whitespace-nowrap">{formatLocalTime(u.lastLoginAt)}</td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => openEdit(u)}
                              className="text-xs font-medium text-[#0F4C5C] hover:underline"
                            >
                              Edit
                            </button>
                            {u.activeSessionCount > 0 && (
                              <button
                                type="button"
                                onClick={() => setConfirmAction({ kind: 'REVOKE', user: u })}
                                className="inline-flex items-center gap-1 text-xs font-medium text-amber-700 hover:underline"
                              >
                                <LogOut className="h-3 w-3" />
                                Revoke
                              </button>
                            )}
                            {!isSelf && (
                              <button
                                type="button"
                                onClick={() =>
                                  setConfirmAction({ kind: u.active ? 'DEACTIVATE' : 'ACTIVATE', user: u })
                                }
                                className={`text-xs font-medium hover:underline ${
                                  u.active ? 'text-red-700' : 'text-emerald-700'
                                }`}
                              >
                                {u.active ? 'Deactivate' : 'Activate'}
                              </button>
                            )}
                          </div>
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

      {tab === 'matrix' && (
        <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
          <div className="flex items-center gap-2 border-b border-slate-200 px-4 py-3">
            <ShieldCheck className="h-4 w-4 text-[#0F4C5C]" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Canonical Role-Permission Matrix</h2>
              <p className="text-[11px] text-slate-500">
                Mirrors server-side guards in <span className="font-mono">server/modules/auth/rbac.ts</span>.
              </p>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">Capability</th>
                  {ALL_ROLES.map((r) => (
                    <th key={r} className="px-3 py-2.5 text-center whitespace-nowrap">
                      {formatRoleLabel(r)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {ROLE_PERMISSION_MATRIX.map((entry) => (
                  <tr key={entry.key} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3">
                      <p className="font-semibold text-slate-900">
                        {entry.domain} · <span className="font-medium text-slate-700">{entry.label}</span>
                      </p>
                      <p className="mt-0.5 text-[11px] text-slate-500">{entry.description}</p>
                    </td>
                    {ALL_ROLES.map((role) => {
                      const val = entry.roles[role];
                      return (
                        <td key={role} className={`px-3 py-3 text-center font-mono text-[11px] ${MATRIX_TONE[val]}`}>
                          {val}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'audit' && (
        <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">User &amp; session access audit log</h2>
            <p className="text-[11px] text-slate-500">Every invite, role change, deactivation, and session revocation is append-only.</p>
          </div>
          {accessAudit.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
              <ShieldCheck className="h-5 w-5 text-slate-300" />
              <p className="text-xs font-medium text-slate-600">No access-control changes recorded yet.</p>
              <p className="text-[11px] text-slate-400">
                Invites, role updates, deactivations, and session revocations will appear here automatically.
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {accessAudit.map((entry) => (
                <li key={entry.id} className="px-4 py-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-[11px] font-semibold text-slate-800">
                      {entry.action} · {entry.targetId}
                    </span>
                    <span className="text-[11px] text-slate-400">{formatLocalTime(entry.timestamp)}</span>
                  </div>
                  <p className="mt-1 text-slate-700">{entry.summary}</p>
                  <p className="mt-0.5 text-[11px] text-slate-500">Reason: {entry.reason}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Invite User Modal */}
      {inviteOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (!busy && e.target === e.currentTarget) setInviteOpen(false);
          }}
        >
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg border border-slate-200 bg-white shadow-lg">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <h2 className="text-base font-semibold text-slate-900">Invite platform user</h2>
              <button
                type="button"
                disabled={busy}
                onClick={() => setInviteOpen(false)}
                className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
                aria-label="Close invite modal"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleInviteSubmit} className="space-y-4 p-5 text-xs">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Full name</label>
                  <input
                    required
                    value={invName}
                    onChange={(e) => setInvName(e.target.value)}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900 focus:border-[#0F4C5C] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Work email</label>
                  <input
                    required
                    type="email"
                    value={invEmail}
                    onChange={(e) => setInvEmail(e.target.value)}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900 focus:border-[#0F4C5C] focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block font-medium text-slate-700">Role</label>
                <select
                  value={invRole}
                  onChange={(e) => setInvRole(e.target.value as PlatformRole)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900 focus:border-[#0F4C5C] focus:outline-none"
                >
                  {ALL_ROLES.map((r) => (
                    <option key={r} value={r}>
                      {formatRoleLabel(r)}
                    </option>
                  ))}
                </select>
              </div>

              {(invRole === 'REGIONAL_ADMIN' || invRole === 'SUPER_ADMIN') && (
                <div>
                  <p className="mb-1.5 font-medium text-slate-700">Assigned regions</p>
                  <div className="flex flex-wrap gap-2">
                    {data.regions.map((r) => (
                      <label key={r.id} className="inline-flex items-center gap-1.5 text-slate-700">
                        <input
                          type="checkbox"
                          checked={invRegions.includes(r.id)}
                          onChange={() => toggleId(invRegions, r.id, setInvRegions)}
                        />
                        {r.name}
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {(invRole === 'ZONE_ADMIN' || invRole === 'REGIONAL_ADMIN') && (
                <div>
                  <p className="mb-1.5 font-medium text-slate-700">Assigned operational zones</p>
                  <div className="flex flex-wrap gap-3">
                    {data.zones.map((z) => (
                      <label key={z.id} className="inline-flex items-center gap-1.5 text-slate-700">
                        <input
                          type="checkbox"
                          checked={invZones.includes(z.id)}
                          onChange={() => toggleId(invZones, z.id, setInvZones)}
                        />
                        {z.code}
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {(invRole === 'PARTNER_ADMIN' || invRole === 'RIDER') && (
                <div>
                  <label className="mb-1 block font-medium text-slate-700">
                    Fleet partner{' '}
                    {invRole === 'PARTNER_ADMIN'
                      ? '(required)'
                      : '(required for new dispatch offers per DEC-107)'}
                  </label>
                  <select
                    required={invRole === 'PARTNER_ADMIN'}
                    value={invPartnerId}
                    onChange={(e) => setInvPartnerId(e.target.value)}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900 focus:border-[#0F4C5C] focus:outline-none"
                  >
                    <option value="">None (no partner — excluded from new offers)</option>
                    {data.partners.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.displayName} ({p.code})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {invRole === 'RIDER' && (
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Linked driver record (required)</label>
                  <select
                    required
                    value={invDriverId}
                    onChange={(e) => setInvDriverId(e.target.value)}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900 focus:border-[#0F4C5C] focus:outline-none"
                  >
                    <option value="">Select driver...</option>
                    {data.drivers.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.code} · {d.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {invRole === 'SUPER_ADMIN' && (
                <label className="inline-flex items-center gap-2 text-slate-700">
                  <input type="checkbox" checked={invOverride} onChange={(e) => setInvOverride(e.target.checked)} />
                  Grant explicit <span className="font-mono">ADMIN_OVERRIDE</span> permission
                </label>
              )}

              <div>
                <label className="mb-1 block font-medium text-slate-700">Mandatory audit reason</label>
                <input
                  required
                  minLength={4}
                  value={invReason}
                  onChange={(e) => setInvReason(e.target.value)}
                  placeholder="e.g. Onboarding Bengaluru East zone coordinator"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900 focus:border-[#0F4C5C] focus:outline-none"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setInviteOpen(false)}
                  className="rounded-md border border-slate-300 px-4 py-2 font-medium text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-md bg-[#0F4C5C] px-4 py-2 font-medium text-white hover:bg-[#0B3A47] disabled:opacity-60"
                >
                  {busy ? 'Creating...' : 'Create user'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit User Drawer */}
      {editingUser && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-slate-900/40 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (!busy && e.target === e.currentTarget) setEditingUser(null);
          }}
        >
          <div className="flex h-full w-full max-w-md flex-col bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Edit access profile</h2>
                <p className="text-xs text-slate-500">{editingUser.email}</p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => setEditingUser(null)}
                className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
                aria-label="Close edit user drawer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleEditSubmit} className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
              <div>
                <label className="mb-1 block font-medium text-slate-700">Display name</label>
                <input
                  required
                  value={edName}
                  onChange={(e) => setEdName(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900 focus:border-[#0F4C5C] focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Role</label>
                <select
                  disabled={editingUser.id === data.user.id}
                  value={edRole}
                  onChange={(e) => setEdRole(e.target.value as PlatformRole)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900 disabled:bg-slate-100"
                >
                  {ALL_ROLES.map((r) => (
                    <option key={r} value={r}>
                      {formatRoleLabel(r)}
                    </option>
                  ))}
                </select>
                {edRole !== editingUser.role && (
                  <p className="mt-1 text-[11px] text-amber-700">
                    Changing role revokes active sessions for this user immediately.
                  </p>
                )}
              </div>

              <div>
                <p className="mb-1.5 font-medium text-slate-700">Assigned regions</p>
                <div className="flex flex-wrap gap-3">
                  {data.regions.map((r) => (
                    <label key={r.id} className="inline-flex items-center gap-1.5 text-slate-700">
                      <input
                        type="checkbox"
                        checked={edRegions.includes(r.id)}
                        onChange={() => toggleId(edRegions, r.id, setEdRegions)}
                      />
                      {r.name}
                    </label>
                  ))}
                </div>
              </div>

              <div>
                <p className="mb-1.5 font-medium text-slate-700">Assigned operational zones</p>
                <div className="flex flex-wrap gap-3">
                  {data.zones.map((z) => (
                    <label key={z.id} className="inline-flex items-center gap-1.5 text-slate-700">
                      <input
                        type="checkbox"
                        checked={edZones.includes(z.id)}
                        onChange={() => toggleId(edZones, z.id, setEdZones)}
                      />
                      {z.code}
                    </label>
                  ))}
                </div>
              </div>

              {(edRole === 'PARTNER_ADMIN' || edRole === 'RIDER') && (
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Fleet partner</label>
                  <select
                    value={edPartnerId}
                    onChange={(e) => setEdPartnerId(e.target.value)}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900"
                  >
                    <option value="">None (no partner — excluded from new offers)</option>
                    {data.partners.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.displayName}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {edRole === 'RIDER' && (
                <div>
                  <label className="mb-1 block font-medium text-slate-700">Linked driver</label>
                  <select
                    value={edDriverId}
                    onChange={(e) => setEdDriverId(e.target.value)}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900"
                  >
                    <option value="">Select driver...</option>
                    {data.drivers.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.code} · {d.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {edRole === 'SUPER_ADMIN' && (
                <label className="inline-flex items-center gap-2 text-slate-700">
                  <input type="checkbox" checked={edOverride} onChange={(e) => setEdOverride(e.target.checked)} />
                  Explicit <span className="font-mono">ADMIN_OVERRIDE</span> permission
                </label>
              )}

              <div>
                <label className="mb-1 block font-medium text-slate-700">Mandatory audit reason</label>
                <textarea
                  required
                  minLength={4}
                  rows={2}
                  value={edReason}
                  onChange={(e) => setEdReason(e.target.value)}
                  placeholder="Describe why access scope is changing"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900 focus:border-[#0F4C5C] focus:outline-none"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingUser(null)}
                  className="rounded-md border border-slate-300 px-4 py-2 font-medium text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-md bg-[#0F4C5C] px-4 py-2 font-medium text-white hover:bg-[#0B3A47] disabled:opacity-60"
                >
                  {busy ? 'Saving...' : 'Save changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(confirmAction)}
        title={
          confirmAction?.kind === 'DEACTIVATE'
            ? `Deactivate ${confirmAction.user.name}`
            : confirmAction?.kind === 'ACTIVATE'
              ? `Reactivate ${confirmAction.user.name}`
              : `Revoke active sessions for ${confirmAction?.user.name ?? ''}`
        }
        description={
          confirmAction?.kind === 'DEACTIVATE'
            ? 'Immediately blocks sign-in and revokes all active sessions for this user.'
            : confirmAction?.kind === 'ACTIVATE'
              ? 'Allows this user to sign in again with their assigned role and scope.'
              : 'Immediately invalidates all active bearer tokens for this user.'
        }
        confirmLabel={
          confirmAction?.kind === 'DEACTIVATE'
            ? 'Deactivate & revoke sessions'
            : confirmAction?.kind === 'ACTIVATE'
              ? 'Reactivate account'
              : 'Revoke all sessions'
        }
        destructive={confirmAction?.kind === 'DEACTIVATE'}
        requireReason
        busy={busy}
        onCancel={() => setConfirmAction(null)}
        onConfirm={async (reason) => {
          if (!confirmAction) return;
          setBusy(true);
          try {
            if (confirmAction.kind === 'REVOKE') {
              const res = await api.revokeUserSessions(confirmAction.user.id, reason);
              await onRefresh(`Revoked ${res.revokedSessions} session(s) for ${confirmAction.user.name}.`);
            } else {
              const active = confirmAction.kind === 'ACTIVATE';
              const res = await api.setUserStatus(confirmAction.user.id, active, reason);
              await onRefresh(
                active
                  ? `Reactivated ${confirmAction.user.name}.`
                  : `Deactivated ${confirmAction.user.name} and revoked ${res.revokedSessions} session(s).`
              );
            }
          } catch (err) {
            onError(err instanceof Error ? err.message : 'Action failed.');
          } finally {
            setBusy(false);
            setConfirmAction(null);
          }
        }}
      />
    </div>
  );
}
