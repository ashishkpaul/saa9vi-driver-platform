import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Download,
  Lock,
  RotateCcw,
  Search,
  Upload,
  X,
} from 'lucide-react';
import type {
  BackupSnapshotRecord,
  PlatformSettings,
  SettingsRevision,
  SettingsSectionKey,
} from '../../shared/types.ts';
import { api, type MetaResponse } from '../lib/api.ts';
import { formatLocalTime } from './format.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';

interface SettingsCentreViewProps {
  meta: MetaResponse;
  onBrandingChanged: () => Promise<void>;
  onRefresh: (message?: string) => Promise<void>;
  onError: (msg: string) => void;
}

type SettingsTab = SettingsSectionKey | 'backups' | 'history';

type GovernanceStatus =
  | 'ACTIVE_ENFORCED'
  | 'DEMO_LOCAL_ONLY'
  | 'PENDING_IDP'
  | 'PENDING_LEGAL'
  | 'PENDING_CONTRACT'
  | 'NOT_CONFIGURED';

const MIME_OPTIONS: Array<'image/jpeg' | 'image/png' | 'image/webp' | 'text/plain'> = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'text/plain',
];

const TAB_LIST: Array<{ key: SettingsTab; label: string; status: GovernanceStatus }> = [
  { key: 'application', label: 'Application & Branding', status: 'ACTIVE_ENFORCED' },
  { key: 'operationalPolicy', label: 'Operational Policies', status: 'ACTIVE_ENFORCED' },
  { key: 'security', label: 'Security & Sessions', status: 'PENDING_IDP' },
  { key: 'notifications', label: 'Internal Notifications', status: 'ACTIVE_ENFORCED' },
  { key: 'evidencePrivacy', label: 'Evidence & Privacy', status: 'PENDING_LEGAL' },
  { key: 'features', label: 'Feature Management', status: 'ACTIVE_ENFORCED' },
  { key: 'backups', label: 'Demo Snapshot Export/Import', status: 'NOT_CONFIGURED' },
  { key: 'history', label: 'History & Rollback', status: 'ACTIVE_ENFORCED' },
];

const STATUS_LABEL: Record<GovernanceStatus, string> = {
  ACTIVE_ENFORCED: 'Active / enforced',
  DEMO_LOCAL_ONLY: 'Demo local only',
  PENDING_IDP: 'Partial — pending production IdP',
  PENDING_LEGAL: 'Partial — pending Legal sign-off',
  PENDING_CONTRACT: 'Locked — pending contract freeze',
  NOT_CONFIGURED: 'DR not configured — local snapshot only',
};

const SETTINGS_INDEX: Array<{
  label: string;
  description: string;
  tab: SettingsTab;
  status: GovernanceStatus;
  keywords: string;
}> = [
  { label: 'Platform name & control centre label', description: 'Shell header and metadata branding', tab: 'application', status: 'ACTIVE_ENFORCED', keywords: 'brand title logo name' },
  { label: 'Primary accent color (hex)', description: 'Enterprise theme accent with live preview', tab: 'application', status: 'ACTIVE_ENFORCED', keywords: 'color hex theme accent' },
  { label: 'Default locale & timezone', description: 'Formatting region and clock zone', tab: 'application', status: 'ACTIVE_ENFORCED', keywords: 'locale timezone en-in ist' },
  { label: 'Demo Mode header notice', description: 'Toggle top live-integration-disabled banner', tab: 'application', status: 'DEMO_LOCAL_ONLY', keywords: 'banner demo notice' },
  { label: 'Max local distance cap (<= 7 km)', description: 'Operational cap separate from commercial DispatchZoneConfig', tab: 'operationalPolicy', status: 'ACTIVE_ENFORCED', keywords: 'distance 7km cap radius' },
  { label: 'Acceptance window & max attempts', description: 'Offer expiry and physical delivery retry policy', tab: 'operationalPolicy', status: 'ACTIVE_ENFORCED', keywords: 'offer acceptance attempts retries' },
  { label: 'Handover wrong-code limit & lockout', description: 'Brute-force lock threshold and cooldown duration', tab: 'operationalPolicy', status: 'ACTIVE_ENFORCED', keywords: 'otp code lockout handover' },
  { label: 'BUYER_PIN proximity radius', description: 'Geo-verification radius for buyer pin handovers', tab: 'operationalPolicy', status: 'ACTIVE_ENFORCED', keywords: 'proximity pin gps radius meters' },
  { label: 'Auto-mask PII on terminal states', description: 'Mask recipient contact details once delivery finishes', tab: 'operationalPolicy', status: 'ACTIVE_ENFORCED', keywords: 'pii mask privacy terminal' },
  { label: 'Authentication mode (locked)', description: 'DEMO_USER_SELECTION_ONLY until IdP integration', tab: 'security', status: 'PENDING_IDP', keywords: 'auth login idp sso locked' },
  { label: 'Session max age & idle timeout', description: 'Actively enforced bearer token expiry windows', tab: 'security', status: 'ACTIVE_ENFORCED', keywords: 'session timeout max age idle expiry' },
  { label: 'Allow multiple concurrent sessions', description: 'Revoke previous session on sign-in when disabled', tab: 'security', status: 'ACTIVE_ENFORCED', keywords: 'single session concurrent' },
  { label: 'Override reason minimum length', description: 'Minimum characters enforced on /override endpoint', tab: 'security', status: 'ACTIVE_ENFORCED', keywords: 'override reason chars security' },
  { label: 'Target MFA policy', description: 'Documented target policy — pending production IdP', tab: 'security', status: 'PENDING_IDP', keywords: 'mfa 2fa policy idp' },
  { label: 'In-app ops alerts & outbox threshold', description: 'Command Centre critical, quarantine, and backlog alerts', tab: 'notifications', status: 'ACTIVE_ENFORCED', keywords: 'alerts notifications outbox backlog quarantine' },
  { label: 'External email & webhook channels', description: 'Disabled until SMTP / webhook signing is configured', tab: 'notifications', status: 'NOT_CONFIGURED', keywords: 'email smtp webhook digest' },
  { label: 'Allowed evidence MIME types', description: 'Enforced server-side on /evidence uploads', tab: 'evidencePrivacy', status: 'ACTIVE_ENFORCED', keywords: 'mime jpeg png webp evidence upload' },
  { label: 'Drop PII mask delay & retention days', description: 'Cross-section validated — final policy pending Legal', tab: 'evidencePrivacy', status: 'PENDING_LEGAL', keywords: 'retention mask delay legal days' },
  { label: 'Storage encryption & hash (locked)', description: 'SHA-256 metadata digest; S3 not active in Demo Mode', tab: 'evidencePrivacy', status: 'NOT_CONFIGURED', keywords: 'sha256 encryption s3 storage locked' },
  { label: 'Audited Super Admin override flag', description: 'Security-sensitive switch gating /override endpoint', tab: 'features', status: 'ACTIVE_ENFORCED', keywords: 'feature override security flag' },
  { label: 'Rider proximity enforcement flag', description: 'Security-sensitive BUYER_PIN check flag', tab: 'features', status: 'ACTIVE_ENFORCED', keywords: 'feature proximity gps security' },
  { label: 'Live Saa9vi Shipping integration (locked)', description: 'Hard-locked false pending contract freeze & DB/auth', tab: 'features', status: 'PENDING_CONTRACT', keywords: 'live saa9vi integration locked flag' },
  { label: 'Fake simulator, manual worker & partner edit', description: 'Operational and demo switches gating API routes', tab: 'features', status: 'ACTIVE_ENFORCED', keywords: 'simulator worker partner edit flag' },
  { label: 'Demo Snapshot Export/Import (local JSON)', description: 'Checksummed local store export/import — not DR', tab: 'backups', status: 'DEMO_LOCAL_ONLY', keywords: 'snapshot export import json backup' },
  { label: 'Production Backup & DR Status', description: 'NOT_CONFIGURED / PENDING_POSTGRESQL', tab: 'backups', status: 'NOT_CONFIGURED', keywords: 'backup dr pitr postgres recovery' },
  { label: 'Configuration diff & forward rollback', description: 'Side-by-side version comparison and history export', tab: 'history', status: 'ACTIVE_ENFORCED', keywords: 'history diff compare rollback export' },
];

const DIFF_SECTIONS: SettingsSectionKey[] = [
  'application',
  'operationalPolicy',
  'security',
  'notifications',
  'evidencePrivacy',
  'features',
];

function computeSettingsDiff(
  fromSnap: PlatformSettings,
  toSnap: PlatformSettings
): Array<{ path: string; before: unknown; after: unknown }> {
  const rows: Array<{ path: string; before: unknown; after: unknown }> = [];
  for (const section of DIFF_SECTIONS) {
    const a = (fromSnap[section] ?? {}) as unknown as Record<string, unknown>;
    const b = (toSnap[section] ?? {}) as unknown as Record<string, unknown>;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of Array.from(keys).sort()) {
      if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) {
        rows.push({
          path: `${section}.${key}`,
          before: a[key],
          after: b[key],
        });
      }
    }
  }
  return rows;
}

function downloadJsonFile(filename: string, payload: unknown): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function SettingsCentreView({
  meta,
  onBrandingChanged,
  onRefresh,
  onError,
}: SettingsCentreViewProps) {
  const isPostgresEnv = meta.environment.startsWith('POSTGRES');
  const runtimeEnv = meta.environment;
  const [tab, setTab] = useState<SettingsTab>('application');
  const [settings, setSettings] = useState<PlatformSettings | null>(null);
  const [history, setHistory] = useState<SettingsRevision[]>([]);
  const [backups, setBackups] = useState<BackupSnapshotRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);

  // Editable draft copy per section
  const [appDraft, setAppDraft] = useState<PlatformSettings['application'] | null>(null);
  const [policyDraft, setPolicyDraft] = useState<PlatformSettings['operationalPolicy'] | null>(null);
  const [secDraft, setSecDraft] = useState<PlatformSettings['security'] | null>(null);
  const [notifDraft, setNotifDraft] = useState<PlatformSettings['notifications'] | null>(null);
  const [evDraft, setEvDraft] = useState<PlatformSettings['evidencePrivacy'] | null>(null);
  const [featDraft, setFeatDraft] = useState<PlatformSettings['features'] | null>(null);
  const [reason, setReason] = useState('');

  // Demo snapshot export/import state
  const [backupLabel, setBackupLabel] = useState('');
  const [backupNote, setBackupNote] = useState('');
  const [restoreJson, setRestoreJson] = useState('');
  const [restoreFileName, setRestoreFileName] = useState('');
  const [restoreChecksum, setRestoreChecksum] = useState('');
  const [restoreConfirmOpen, setRestoreConfirmOpen] = useState(false);
  const [rollbackTarget, setRollbackTarget] = useState<SettingsRevision | null>(null);

  // Version diff selection
  const [diffFromVersion, setDiffFromVersion] = useState<number | ''>('');
  const [diffToVersion, setDiffToVersion] = useState<number | ''>('');

  const hydrateDrafts = (s: PlatformSettings) => {
    setAppDraft({ ...s.application });
    setPolicyDraft({ ...s.operationalPolicy });
    setSecDraft({ ...s.security });
    setNotifDraft({ ...s.notifications });
    setEvDraft({ ...s.evidencePrivacy, allowedMimeTypes: [...s.evidencePrivacy.allowedMimeTypes] });
    setFeatDraft({ ...s.features });
  };

  const loadAll = useCallback(async () => {
    try {
      const [settingsRes, backupRes] = await Promise.all([api.getSettings(), api.listBackups()]);
      setSettings(settingsRes.settings);
      setHistory(settingsRes.history);
      setBackups(backupRes.backups);
      hydrateDrafts(settingsRes.settings);
      if (settingsRes.history.length >= 2) {
        setDiffToVersion(settingsRes.history[0].version);
        setDiffFromVersion(settingsRes.history[1].version);
      } else if (settingsRes.history.length === 1) {
        setDiffToVersion(settingsRes.history[0].version);
        setDiffFromVersion(settingsRes.history[0].version);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unable to load Settings Centre.');
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return SETTINGS_INDEX.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q) ||
        item.tab.toLowerCase().includes(q)
    );
  }, [searchQuery]);

  const diffRows = useMemo(() => {
    if (diffFromVersion === '' || diffToVersion === '') return [];
    const fromRev = history.find((h) => h.version === diffFromVersion);
    const toRev = history.find((h) => h.version === diffToVersion);
    if (!fromRev || !toRev) return [];
    return computeSettingsDiff(fromRev.snapshot, toRev.snapshot);
  }, [history, diffFromVersion, diffToVersion]);

  const handleSaveSection = async (
    e: React.FormEvent,
    section: SettingsSectionKey,
    data: Record<string, unknown>
  ) => {
    e.preventDefault();
    if (!settings) return;
    if (reason.trim().length < 5) {
      onError('Provide an audit reason (at least 5 characters) before saving.');
      return;
    }
    setSaving(true);
    try {
      const res = await api.updateSettingsSection(section, data, reason.trim(), settings.version);
      setSettings(res.settings);
      setHistory((prev) => {
        const next = [res.revision, ...prev];
        setDiffToVersion(res.revision.version);
        if (prev[0]) setDiffFromVersion(prev[0].version);
        return next;
      });
      setWarnings(res.warnings ?? []);
      hydrateDrafts(res.settings);
      setReason('');
      if (section === 'application') {
        await onBrandingChanged();
      }
      await onRefresh(`Saved ${section} settings as version v${res.settings.version}.`);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to save settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleExportBackup = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await api.exportBackup(backupLabel.trim(), backupNote.trim() || undefined);
      setBackups((prev) => [res.record, ...prev]);
      setBackupLabel('');
      setBackupNote('');
      downloadJsonFile(`${res.record.id}-${res.record.checksumSha256.slice(0, 8)}.json`, {
        meta: res.record,
        database: res.database,
      });
      await onRefresh(
        `Exported demo snapshot ${res.record.label} (sha256:${res.record.checksumSha256.slice(0, 10)}).`
      );
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Demo snapshot export failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleRestoreFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result)) as {
          meta?: { checksumSha256?: string };
          database?: Record<string, unknown>;
        };
        setRestoreFileName(file.name);
        if (parsed.database && parsed.meta?.checksumSha256) {
          setRestoreJson(JSON.stringify(parsed.database));
          setRestoreChecksum(parsed.meta.checksumSha256);
        } else {
          setRestoreJson(String(reader.result));
          setRestoreChecksum('');
        }
      } catch {
        setRestoreFileName('');
        setRestoreJson('');
        setRestoreChecksum('');
        onError('Selected file is not valid JSON.');
      }
    };
    reader.readAsText(file);
  };

  const handleConfirmRestore = async (importReason: string) => {
    if (!settings) return;
    if (!/^[0-9a-fA-F]{64}$/.test(restoreChecksum.trim())) {
      onError('A valid 64-character SHA-256 checksum is required for verified snapshot import.');
      setRestoreConfirmOpen(false);
      return;
    }
    setSaving(true);
    try {
      const database = JSON.parse(restoreJson) as Record<string, unknown>;
      const res = await api.restoreBackup({
        database,
        expectedChecksumSha256: restoreChecksum.trim(),
        expectedSettingsVersion: settings.version,
        reason: importReason,
      });
      setRestoreJson('');
      setRestoreFileName('');
      setRestoreChecksum('');
      setWarnings([]);
      await loadAll();
      await onBrandingChanged();
      await onRefresh(
        `Imported demo snapshot (${res.restoredCounts.deliveries} deliveries, ${res.restoredCounts.zones} zones, ${res.revokedSessions} stale session(s) revoked).`
      );
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Demo snapshot import failed.');
    } finally {
      setSaving(false);
      setRestoreConfirmOpen(false);
    }
  };

  const handleExportHistory = () => {
    downloadJsonFile(`settings-history-v${settings?.version ?? 0}.json`, {
      exportedAt: new Date().toISOString(),
      environment: runtimeEnv,
      currentVersion: settings?.version ?? 0,
      revisions: history,
    });
  };

  if (loading && !settings) {
    return <div className="h-64 animate-pulse rounded-lg border border-slate-200 bg-white" />;
  }

  if (!settings || !appDraft || !policyDraft || !secDraft || !notifDraft || !evDraft || !featDraft) {
    return null;
  }

  const activeTabMeta = TAB_LIST.find((t) => t.key === tab)!;

  const renderSectionHeader = (title: string, desc: string, status: GovernanceStatus) => (
    <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-200 px-5 py-4">
      <div>
        <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
        <p className="mt-0.5 text-xs text-slate-500">{desc}</p>
      </div>
      <span className="font-mono text-[11px] font-medium text-slate-600 whitespace-nowrap shrink-0">
        {STATUS_LABEL[status]}
      </span>
    </div>
  );

  const renderSaveFooter = (disabledLabel?: string) => (
    <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 bg-slate-50 px-5 py-3.5">
      <input
        required
        minLength={5}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        placeholder="Mandatory audit reason (min 5 chars)"
        className="min-w-[240px] flex-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-[#0F4C5C] focus:outline-none"
      />
      <button
        type="submit"
        disabled={saving}
        className="rounded-md bg-[#0F4C5C] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#0B3A47] disabled:opacity-60 whitespace-nowrap shrink-0"
      >
        {saving ? 'Saving...' : disabledLabel ?? `Save as v${settings.version + 1}`}
      </button>
    </div>
  );

  const previewAccent = /^#[0-9a-fA-F]{6}$/.test(appDraft.accentHex) ? appDraft.accentHex : '#0F4C5C';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-slate-900 font-[var(--font-display)]">
            Global Settings Centre
          </h1>
          <p className="mt-1 text-xs text-slate-500">
            Super Admin only · ENV: <span className="font-mono font-semibold text-slate-800">{runtimeEnv}</span>
            <span aria-hidden="true"> · </span>
            Version <span className="font-mono font-semibold text-slate-800 tabular-nums">v{settings.version}</span>
            <span aria-hidden="true"> · </span>
            Last updated {formatLocalTime(settings.updatedAt)}
            <span aria-hidden="true"> · </span>
            Optimistic concurrency enabled (409 on stale writes).
          </p>
        </div>

        {/* Settings Search */}
        <div className="relative w-full sm:w-80">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search settings (e.g. lockout, MIME, DR)..."
            aria-label="Search settings"
            className="w-full rounded-md border border-slate-300 bg-white py-2 pl-8 pr-8 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#0F4C5C] focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-700"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Search Results Drawer */}
      {searchQuery.trim().length > 0 && (
        <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
          <div className="border-b border-slate-200 bg-slate-50 px-4 py-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            Matching settings ({searchMatches.length})
          </div>
          {searchMatches.length === 0 ? (
            <p className="px-4 py-4 text-xs text-slate-500">No settings match "{searchQuery}".</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {searchMatches.map((m) => (
                <li key={m.label} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs">
                  <div>
                    <p className="font-semibold text-slate-900">{m.label}</p>
                    <p className="text-slate-500">
                      {m.description} · <span className="font-mono text-[11px]">{STATUS_LABEL[m.status]}</span>
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setTab(m.tab);
                      setSearchQuery('');
                    }}
                    className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-[#0F4C5C] hover:bg-slate-50 whitespace-nowrap shrink-0"
                  >
                    Open {TAB_LIST.find((t) => t.key === m.tab)?.label}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Soft cross-section policy warnings banner */}
      {warnings.length > 0 && (
        <div
          role="status"
          className="flex items-start justify-between gap-3 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
            <div className="space-y-1">
              <p className="font-semibold">Cross-section validation warning(s)</p>
              <ul className="list-disc pl-4 space-y-0.5">
                {warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setWarnings([])}
            aria-label="Dismiss warnings"
            className="text-amber-800 hover:text-amber-950"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Wrapping Tab Strip (prevents left/right clipping on desktop & mobile) */}
      <div className="flex flex-wrap gap-x-5 gap-y-2 border-b border-slate-200 pb-0.5 text-xs font-medium">
        {TAB_LIST.map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => {
              setTab(item.key);
              setReason('');
            }}
            className={`border-b-2 pb-2 transition-colors whitespace-nowrap ${
              tab === item.key
                ? 'border-[#0F4C5C] text-[#0F4C5C]'
                : 'border-transparent text-slate-500 hover:text-slate-900'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* 1. Application & Branding */}
      {tab === 'application' && (
        <form
          onSubmit={(e) => handleSaveSection(e, 'application', appDraft as unknown as Record<string, unknown>)}
          className="overflow-hidden rounded-lg border border-slate-200 bg-white"
        >
          {renderSectionHeader(
            'Application & branding',
            'Applied immediately across the Control Centre shell and public metadata.',
            activeTabMeta.status
          )}
          <div className="grid grid-cols-1 gap-4 p-5 text-xs sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-medium text-slate-700">Platform name</label>
              <input
                required
                value={appDraft.platformName}
                onChange={(e) => setAppDraft({ ...appDraft, platformName: e.target.value })}
                className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-700">Control centre label</label>
              <input
                required
                value={appDraft.controlCentreLabel}
                onChange={(e) => setAppDraft({ ...appDraft, controlCentreLabel: e.target.value })}
                className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-700">Internal ops support contact</label>
              <input
                required
                value={appDraft.supportContactRef}
                onChange={(e) => setAppDraft({ ...appDraft, supportContactRef: e.target.value })}
                className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-700">Primary accent color (hex)</label>
              <div className="flex items-center gap-2">
                <span
                  className="h-8 w-8 shrink-0 rounded border border-slate-200"
                  style={{ backgroundColor: previewAccent }}
                />
                <input
                  required
                  value={appDraft.accentHex}
                  onChange={(e) => setAppDraft({ ...appDraft, accentHex: e.target.value })}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-700">Default locale</label>
              <select
                value={appDraft.defaultLocale}
                onChange={(e) =>
                  setAppDraft({
                    ...appDraft,
                    defaultLocale: e.target.value as PlatformSettings['application']['defaultLocale'],
                  })
                }
                className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900"
              >
                <option value="en-IN">en-IN (India)</option>
                <option value="en-GB">en-GB (UK)</option>
                <option value="en-US">en-US (US)</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-700">Default timezone</label>
              <input
                required
                value={appDraft.defaultTimezone}
                onChange={(e) => setAppDraft({ ...appDraft, defaultTimezone: e.target.value })}
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
              />
            </div>
            <label className="inline-flex items-center gap-2 text-slate-700 sm:col-span-2">
              <input
                type="checkbox"
                checked={appDraft.showDemoBanner}
                onChange={(e) => setAppDraft({ ...appDraft, showDemoBanner: e.target.checked })}
              />
              Show Demo Mode / live-integration-disabled notice in top header
            </label>

            {/* Live Branding Preview */}
            <div className="sm:col-span-2 mt-1 overflow-hidden rounded-md border border-slate-200">
              <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-3 py-1.5 text-[11px] font-medium text-slate-500">
                <span>Live header preview</span>
                <span className="font-mono">{appDraft.defaultLocale} · {appDraft.defaultTimezone}</span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 bg-white px-4 py-3">
                <div className="flex items-center gap-2.5">
                  <span
                    className="inline-block h-6 w-1.5 rounded-sm"
                    style={{ backgroundColor: previewAccent }}
                  />
                  <div>
                    <p className="text-sm font-bold text-slate-900 leading-tight">
                      {appDraft.platformName || 'Platform Name'}
                    </p>
                    <p className="text-[11px] text-slate-500">
                      {appDraft.controlCentreLabel || 'Control Centre'}
                    </p>
                  </div>
                </div>
                <span
                  className="rounded px-2.5 py-1 text-[11px] font-medium text-white"
                  style={{ backgroundColor: previewAccent }}
                >
                  Primary action
                </span>
              </div>
              {appDraft.showDemoBanner && (
                <div className="border-t border-amber-200 bg-amber-50 px-4 py-1.5 text-[11px] text-amber-900">
                  Demo / Mock Mode only — live Saa9vi Shipping integration disabled.
                </div>
              )}
            </div>
          </div>
          {renderSaveFooter()}
        </form>
      )}

      {/* 2. Versioned Operational Policies */}
      {tab === 'operationalPolicy' && (
        <form
          onSubmit={(e) =>
            handleSaveSection(e, 'operationalPolicy', policyDraft as unknown as Record<string, unknown>)
          }
          className="overflow-hidden rounded-lg border border-slate-200 bg-white"
        >
          {renderSectionHeader(
            'Versioned operational policies',
            'Platform-wide operational defaults independent of Saa9vi commercial DispatchZoneConfig.',
            activeTabMeta.status
          )}
          <div className="grid grid-cols-1 gap-4 p-5 text-xs sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <label className="mb-1 block font-medium text-slate-700">Policy version label</label>
              <input
                required
                value={policyDraft.policyVersionLabel}
                onChange={(e) => setPolicyDraft({ ...policyDraft, policyVersionLabel: e.target.value })}
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-700">Max local distance cap (hard ≤7 km)</label>
              <input
                type="number"
                min={1}
                max={7}
                step={0.5}
                value={policyDraft.maxLocalDistanceKm}
                onChange={(e) => setPolicyDraft({ ...policyDraft, maxLocalDistanceKm: Number(e.target.value) })}
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono tabular-nums text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-700">Default acceptance window (min)</label>
              <input
                type="number"
                min={1}
                max={60}
                value={policyDraft.defaultAcceptanceWindowMinutes}
                onChange={(e) =>
                  setPolicyDraft({ ...policyDraft, defaultAcceptanceWindowMinutes: Number(e.target.value) })
                }
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono tabular-nums text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-700">Default max physical attempts</label>
              <input
                type="number"
                min={1}
                max={5}
                value={policyDraft.defaultMaxDeliveryAttempts}
                onChange={(e) =>
                  setPolicyDraft({ ...policyDraft, defaultMaxDeliveryAttempts: Number(e.target.value) })
                }
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono tabular-nums text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-700">Handover wrong-code limit</label>
              <input
                type="number"
                min={3}
                max={10}
                value={policyDraft.handoverWrongCodeLimit}
                onChange={(e) => setPolicyDraft({ ...policyDraft, handoverWrongCodeLimit: Number(e.target.value) })}
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono tabular-nums text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-700">Handover lockout duration (min)</label>
              <input
                type="number"
                min={5}
                max={120}
                value={policyDraft.handoverLockoutMinutes}
                onChange={(e) => setPolicyDraft({ ...policyDraft, handoverLockoutMinutes: Number(e.target.value) })}
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono tabular-nums text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-700">BUYER_PIN proximity radius (m)</label>
              <input
                type="number"
                min={50}
                max={1000}
                value={policyDraft.buyerPinProximityRadiusM}
                onChange={(e) =>
                  setPolicyDraft({ ...policyDraft, buyerPinProximityRadiusM: Number(e.target.value) })
                }
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono tabular-nums text-slate-900"
              />
            </div>
            <label className="inline-flex items-center gap-2 text-slate-700 sm:col-span-2 self-end pb-2">
              <input
                type="checkbox"
                checked={policyDraft.autoMaskPiiOnTerminal}
                onChange={(e) => setPolicyDraft({ ...policyDraft, autoMaskPiiOnTerminal: e.target.checked })}
              />
              Auto-mask recipient PII on terminal delivery states
            </label>
          </div>
          {renderSaveFooter()}
        </form>
      )}

      {/* 3. Security & Session Policies */}
      {tab === 'security' && (
        <form
          onSubmit={(e) => handleSaveSection(e, 'security', secDraft as unknown as Record<string, unknown>)}
          className="overflow-hidden rounded-lg border border-slate-200 bg-white"
        >
          {renderSectionHeader(
            'Security & session policies',
            'Session max age, idle timeout, single-session policy, and override reason length are actively enforced on the API server.',
            activeTabMeta.status
          )}
          <div className="space-y-4 p-5 text-xs">
            <div className="flex items-start gap-2.5 rounded-md border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-amber-900">
              <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
              <div>
                <strong>Authentication &amp; session store:</strong>{' '}
                {isPostgresEnv ? (
                  <>
                    Running in <span className="font-mono font-semibold">{runtimeEnv}</span> with{' '}
                    <strong>durable PostgreSQL sessions</strong> (SHA-256 hashed tokens in{' '}
                    <span className="font-mono">auth_sessions</span>).
                    {meta.demoModeAllowed !== false
                      ? ' Demo role selection remains explicitly enabled for preview inspection.'
                      : ' Demo role selection is disabled.'}
                  </>
                ) : (
                  <>
                    <span className="font-mono font-semibold">{secDraft.authMode}</span> — read-only in local demo mode.
                    Sessions live in a <strong>process-local in-memory Map</strong> (lost on restart, not shared across instances).
                  </>
                )}
              </div>
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block font-medium text-slate-700">Session max age (minutes, enforced)</label>
                <input
                  type="number"
                  min={15}
                  max={1440}
                  value={secDraft.sessionMaxAgeMinutes}
                  onChange={(e) => setSecDraft({ ...secDraft, sessionMaxAgeMinutes: Number(e.target.value) })}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono tabular-nums text-slate-900"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Session idle timeout (minutes, enforced)</label>
                <input
                  type="number"
                  min={5}
                  max={480}
                  value={secDraft.sessionIdleTimeoutMinutes}
                  onChange={(e) => setSecDraft({ ...secDraft, sessionIdleTimeoutMinutes: Number(e.target.value) })}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono tabular-nums text-slate-900"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Min override reason length (chars, enforced)</label>
                <input
                  type="number"
                  min={8}
                  max={100}
                  value={secDraft.requireOverrideReasonMinChars}
                  onChange={(e) => setSecDraft({ ...secDraft, requireOverrideReasonMinChars: Number(e.target.value) })}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono tabular-nums text-slate-900"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Target MFA policy (pending production IdP)</label>
                <select
                  value={secDraft.mfaPolicy}
                  onChange={(e) =>
                    setSecDraft({ ...secDraft, mfaPolicy: e.target.value as PlatformSettings['security']['mfaPolicy'] })
                  }
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900"
                >
                  <option value="NOT_ACTIVE_DEMO_ONLY">Not active (Demo Mode)</option>
                  <option value="ADMIN_REQUIRED_PENDING_IDP">Require MFA for admins (pending IdP)</option>
                  <option value="ALL_REQUIRED_PENDING_IDP">Require MFA for all users (pending IdP)</option>
                </select>
              </div>
              <label className="inline-flex items-center gap-2 text-slate-700 sm:col-span-2">
                <input
                  type="checkbox"
                  checked={secDraft.allowMultipleSessionsPerUser}
                  onChange={(e) => setSecDraft({ ...secDraft, allowMultipleSessionsPerUser: e.target.checked })}
                />
                Allow multiple concurrent sessions per user (uncheck to revoke prior session on new sign-in)
              </label>
            </div>
          </div>
          {renderSaveFooter()}
        </form>
      )}

      {/* 4. Internal Operations Notifications */}
      {tab === 'notifications' && (
        <form
          onSubmit={(e) =>
            handleSaveSection(e, 'notifications', notifDraft as unknown as Record<string, unknown>)
          }
          className="overflow-hidden rounded-lg border border-slate-200 bg-white"
        >
          {renderSectionHeader(
            'Internal operations notifications',
            'Internal ops console alerts only — buyer and seller order notifications remain strictly owned by Vendure / Saa9vi Commerce.',
            activeTabMeta.status
          )}
          <div className="space-y-4 p-5 text-xs">
            <div className="space-y-2.5">
              <label className="flex items-center gap-2 text-slate-800">
                <input
                  type="checkbox"
                  checked={notifDraft.inAppCriticalAlerts}
                  onChange={(e) => setNotifDraft({ ...notifDraft, inAppCriticalAlerts: e.target.checked })}
                />
                Show critical operational alerts in Command Centre (enforced)
              </label>
              <label className="flex items-center gap-2 text-slate-800">
                <input
                  type="checkbox"
                  checked={notifDraft.inAppQuarantineAlerts}
                  onChange={(e) => setNotifDraft({ ...notifDraft, inAppQuarantineAlerts: e.target.checked })}
                />
                Alert on open quarantined / DLQ events (enforced)
              </label>
              <label className="flex items-center gap-2 text-slate-800">
                <input
                  type="checkbox"
                  checked={notifDraft.inAppPartnerOnboardingAlerts}
                  onChange={(e) => setNotifDraft({ ...notifDraft, inAppPartnerOnboardingAlerts: e.target.checked })}
                />
                Alert on pending fleet partner onboarding reviews (enforced)
              </label>
            </div>
            <div className="max-w-xs">
              <label className="mb-1 block font-medium text-slate-700">Outbox backlog alert threshold (enforced)</label>
              <input
                type="number"
                min={1}
                max={100}
                value={notifDraft.inAppOutboxBacklogThreshold}
                onChange={(e) =>
                  setNotifDraft({ ...notifDraft, inAppOutboxBacklogThreshold: Number(e.target.value) })
                }
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono tabular-nums text-slate-900"
              />
            </div>
            <div className="border-t border-slate-200 pt-4 space-y-2 text-slate-500">
              <p className="font-semibold text-slate-700">External channels (not configured in Demo Mode)</p>
              <label className="flex items-center gap-2 opacity-75">
                <input type="checkbox" disabled checked={false} />
                Email ops digest — disabled until SMTP provider is approved &amp; configured
              </label>
              <label className="flex items-center gap-2 opacity-75">
                <input type="checkbox" disabled checked={false} />
                Webhook escalation — disabled until signing secret &amp; destination URL are configured
              </label>
            </div>
          </div>
          {renderSaveFooter()}
        </form>
      )}

      {/* 5. Evidence & Privacy */}
      {tab === 'evidencePrivacy' && (
        <form
          onSubmit={(e) =>
            handleSaveSection(e, 'evidencePrivacy', evDraft as unknown as Record<string, unknown>)
          }
          className="overflow-hidden rounded-lg border border-slate-200 bg-white"
        >
          {renderSectionHeader(
            'Evidence & privacy configuration',
            'Allowed MIME types are actively enforced. Final masking delay and retention purge period remain pending Legal sign-off.',
            activeTabMeta.status
          )}
          <div className="grid grid-cols-1 gap-4 p-5 text-xs sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-medium text-slate-700">Drop PII masking delay (minutes, pending Legal)</label>
              <input
                type="number"
                min={0}
                max={120}
                value={evDraft.dropMaskDelayMinutes}
                onChange={(e) => setEvDraft({ ...evDraft, dropMaskDelayMinutes: Number(e.target.value) })}
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono tabular-nums text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-700">Evidence retention days (pending Legal)</label>
              <input
                type="number"
                min={7}
                max={365}
                value={evDraft.retentionDays}
                onChange={(e) => setEvDraft({ ...evDraft, retentionDays: Number(e.target.value) })}
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono tabular-nums text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-700">Max evidence size (MB, S3 limit target)</label>
              <input
                type="number"
                min={1}
                max={20}
                value={evDraft.maxEvidenceSizeMb}
                onChange={(e) => setEvDraft({ ...evDraft, maxEvidenceSizeMb: Number(e.target.value) })}
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono tabular-nums text-slate-900"
              />
            </div>
            <div>
              <p className="mb-1 flex items-center gap-1 font-medium text-slate-700">
                <Lock className="h-3 w-3 text-slate-500" />
                Storage &amp; integrity (hard-locked read-only)
              </p>
              <p className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-slate-600">
                {evDraft.hashAlgorithm} · {evDraft.storageEncryption}
              </p>
            </div>
            <div className="sm:col-span-2">
              <p className="mb-1.5 font-medium text-slate-700">Allowed evidence MIME types (enforced on submission)</p>
              <div className="flex flex-wrap gap-4">
                {MIME_OPTIONS.map((mime) => (
                  <label key={mime} className="inline-flex items-center gap-1.5 font-mono text-slate-700">
                    <input
                      type="checkbox"
                      checked={evDraft.allowedMimeTypes.includes(mime)}
                      onChange={() => {
                        const next = evDraft.allowedMimeTypes.includes(mime)
                          ? evDraft.allowedMimeTypes.filter((m) => m !== mime)
                          : [...evDraft.allowedMimeTypes, mime];
                        if (next.length > 0) setEvDraft({ ...evDraft, allowedMimeTypes: next });
                      }}
                    />
                    {mime}
                  </label>
                ))}
              </div>
            </div>
          </div>
          {renderSaveFooter()}
        </form>
      )}

      {/* 6. Feature Management — split into Security-Sensitive vs Operational & Demo */}
      {tab === 'features' && (
        <form
          onSubmit={(e) => handleSaveSection(e, 'features', featDraft as unknown as Record<string, unknown>)}
          className="overflow-hidden rounded-lg border border-slate-200 bg-white"
        >
          {renderSectionHeader(
            'Feature management',
            'Enabled switches directly gate server-side API endpoints. Security-sensitive flags are separated from operational demo toggles.',
            activeTabMeta.status
          )}
          <div className="space-y-6 p-5 text-xs">
            {/* Security-Sensitive Controls */}
            <div>
              <h3 className="mb-2 border-b border-slate-200 pb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                Security-sensitive controls
              </h3>
              <div className="divide-y divide-slate-100">
                {[
                  {
                    key: 'adminOverrideEnabled' as const,
                    title: 'Audited Super Admin delivery override',
                    desc: 'Gates /api/deliveries/:id/override (requires reason >= configured min length).',
                  },
                  {
                    key: 'riderProximityEnforcementEnabled' as const,
                    title: 'Rider proximity enforcement policy flag',
                    desc: 'Documents active BUYER_PIN 250 m handover check policy.',
                  },
                ].map((flag) => (
                  <div key={flag.key} className="flex items-start justify-between gap-4 py-3">
                    <div>
                      <p className="font-semibold text-slate-900">{flag.title}</p>
                      <p className="text-slate-500">{flag.desc}</p>
                    </div>
                    <input
                      type="checkbox"
                      checked={featDraft[flag.key]}
                      onChange={(e) => setFeatDraft({ ...featDraft, [flag.key]: e.target.checked })}
                      className="mt-1 h-4 w-4 accent-[#0F4C5C]"
                    />
                  </div>
                ))}

                <div className="flex items-start justify-between gap-4 py-3 text-slate-500">
                  <div className="flex items-start gap-2">
                    <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                    <div>
                      <p className="font-semibold text-slate-800">
                        Live Saa9vi Shipping integration (hard-locked false)
                      </p>
                      <p>
                        Cannot be enabled in Demo Mode. Requires contract freeze, production auth, PostgreSQL, and owner sign-off.
                      </p>
                    </div>
                  </div>
                  <input type="checkbox" disabled checked={false} className="mt-1 h-4 w-4" />
                </div>
              </div>
            </div>

            {/* Operational & Demo Switches */}
            <div>
              <h3 className="mb-2 border-b border-slate-200 pb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                Operational &amp; demo switches
              </h3>
              <div className="divide-y divide-slate-100">
                {[
                  {
                    key: 'fakeShippingSimulatorEnabled' as const,
                    title: 'Fake Saa9vi Shipping simulator',
                    desc: 'Gates /api/demo/shipping/* simulated dispatch, verifier, and cancel endpoints.',
                  },
                  {
                    key: 'manualWorkerTriggerEnabled' as const,
                    title: 'Manual worker cycle trigger',
                    desc: 'Gates /api/ops/run-worker-cycle from Command Centre.',
                  },
                  {
                    key: 'partnerSelfProfileEditEnabled' as const,
                    title: 'Fleet partner self-profile editing',
                    desc: 'Gates whether PARTNER_ADMIN can update own contact reference and daily capacity.',
                  },
                ].map((flag) => (
                  <div key={flag.key} className="flex items-start justify-between gap-4 py-3">
                    <div>
                      <p className="font-semibold text-slate-900">{flag.title}</p>
                      <p className="text-slate-500">{flag.desc}</p>
                    </div>
                    <input
                      type="checkbox"
                      checked={featDraft[flag.key]}
                      onChange={(e) => setFeatDraft({ ...featDraft, [flag.key]: e.target.checked })}
                      className="mt-1 h-4 w-4 accent-[#0F4C5C]"
                    />
                  </div>
                ))}
              </div>
            </div>
          </div>
          {renderSaveFooter()}
        </form>
      )}

      {/* 7. Demo Snapshot Export/Import (explicitly separated from Production Backup & DR) */}
      {tab === 'backups' && (
        <div className="space-y-5">
          {/* Honest Read-Only Production Backup & DR Card */}
          <div className="overflow-hidden rounded-lg border border-amber-200 bg-amber-50/60">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 px-5 py-3">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-amber-800" />
                <h2 className="text-sm font-semibold text-amber-950">
                  Production Backup &amp; Disaster Recovery (DR) Status
                </h2>
              </div>
              <span className="font-mono text-[11px] font-semibold text-amber-900">
                NOT_CONFIGURED / PENDING_POSTGRESQL
              </span>
            </div>
            <div className="grid grid-cols-1 gap-3 px-5 py-4 text-xs text-amber-950 sm:grid-cols-3">
              <div>
                <p className="font-semibold">Automated off-site backups</p>
                <p className="text-amber-900/80">Not configured. No encrypted object storage destination is connected.</p>
              </div>
              <div>
                <p className="font-semibold">Point-in-time recovery (PITR)</p>
                <p className="text-amber-900/80">Unavailable until PostgreSQL adapter and WAL archiving are provisioned.</p>
              </div>
              <div>
                <p className="font-semibold">Last verified DR drill</p>
                <p className="text-amber-900/80">None completed. Do not rely on local JSON snapshots for production recovery.</p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <form
              onSubmit={handleExportBackup}
              className="rounded-lg border border-slate-200 bg-white p-5 space-y-3 text-xs"
            >
              <div className="flex items-center gap-2">
                <Download className="h-4 w-4 text-[#0F4C5C]" />
                <h2 className="text-sm font-semibold text-slate-900">
                  Demo Snapshot Export (local JSON only)
                </h2>
              </div>
              <p className="text-slate-500">
                Downloads the current local demo JSON file with a SHA-256 integrity checksum for development testing only. Export files are <strong>not stored server-side</strong> and contain demo user emails and unmasked delivery contact fields — do not commit exported files to Git or share publicly.
              </p>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Snapshot label</label>
                <input
                  required
                  minLength={3}
                  value={backupLabel}
                  onChange={(e) => setBackupLabel(e.target.value)}
                  placeholder="pre-pilot-checkpoint"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Optional note</label>
                <input
                  value={backupNote}
                  onChange={(e) => setBackupNote(e.target.value)}
                  placeholder="Captured before updating zone schedules"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-slate-900"
                />
              </div>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-md bg-[#0F4C5C] px-4 py-2 font-medium text-white hover:bg-[#0B3A47] disabled:opacity-60"
              >
                <Download className="h-3.5 w-3.5" />
                {saving ? 'Exporting...' : 'Export & download demo JSON'}
              </button>
            </form>

            <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-3 text-xs">
              <div className="flex items-center gap-2">
                <Upload className="h-4 w-4 text-red-700" />
                <h2 className="text-sm font-semibold text-slate-900">
                  Demo Snapshot Import (destructive overwrite)
                </h2>
              </div>
              <p className="text-slate-500">
                Validates every entity schema, all foreign-key references, unique IDs, mandatory 64-char SHA-256 checksum, and settings version guard (v{settings.version}). Preserves pre-restore audit, settings history, and snapshot logs; revokes stale sessions for removed/deactivated/role-changed users.
              </p>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Choose demo snapshot JSON file</label>
                <input
                  type="file"
                  accept="application/json,.json"
                  onChange={handleRestoreFileUpload}
                  className="text-xs"
                />
                {restoreFileName && (
                  <p className="mt-1 font-mono text-[11px] text-slate-600">Loaded: {restoreFileName}</p>
                )}
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Expected SHA-256 checksum (required, 64 hex chars)</label>
                <input
                  required
                  value={restoreChecksum}
                  onChange={(e) => setRestoreChecksum(e.target.value)}
                  placeholder="Auto-filled from exported file"
                  className="w-full rounded-md border border-slate-300 px-3 py-1.5 font-mono text-slate-900"
                />
              </div>
              <button
                type="button"
                disabled={saving || !restoreJson || !/^[0-9a-fA-F]{64}$/.test(restoreChecksum.trim())}
                onClick={() => setRestoreConfirmOpen(true)}
                className="rounded-md border border-red-300 bg-white px-4 py-2 font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
              >
                Review &amp; import snapshot...
              </button>
            </div>
          </div>

          <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-4 py-3">
              <h3 className="text-sm font-semibold text-slate-900">
                Demo snapshot export log ({backups.length})
              </h3>
            </div>
            {backups.length === 0 ? (
              <p className="px-4 py-8 text-center text-xs text-slate-500">No demo snapshots exported yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="px-4 py-2.5">Label</th>
                      <th className="px-3 py-2.5">Checksum</th>
                      <th className="px-3 py-2.5">Records</th>
                      <th className="px-3 py-2.5">Size</th>
                      <th className="px-3 py-2.5">Exported</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {backups.map((b) => (
                      <tr key={b.id}>
                        <td className="px-4 py-2.5">
                          <p className="font-semibold text-slate-900">
                            <span className="mr-1.5 font-mono text-[10px] font-semibold uppercase text-slate-500">
                              [{b.operation ?? 'EXPORT'}]
                            </span>
                            {b.label}
                          </p>
                          <p className="text-[11px] text-slate-500">{b.note}</p>
                        </td>
                        <td className="px-3 py-2.5 font-mono text-[11px] text-slate-700">
                          {b.checksumSha256.slice(0, 14)}…
                        </td>
                        <td className="px-3 py-2.5 font-mono text-[11px] text-slate-600 tabular-nums">
                          {b.recordCounts.deliveries} del · {b.recordCounts.zones} zn · v{b.recordCounts.settingsVersion}
                        </td>
                        <td className="px-3 py-2.5 font-mono text-[11px] text-slate-600 tabular-nums">
                          {(b.sizeBytes / 1024).toFixed(1)} KB
                        </td>
                        <td className="px-3 py-2.5 text-slate-500 whitespace-nowrap">
                          {formatLocalTime(b.createdAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 8. Versioned History, Side-by-Side Diff & Rollback */}
      {tab === 'history' && (
        <div className="space-y-5">
          {/* Side-by-Side Version Comparison */}
          <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Compare versions (side-by-side diff)</h2>
                <p className="text-xs text-slate-500">Inspect exact changed settings keys between any two recorded versions.</p>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <label className="text-slate-600">From</label>
                <select
                  value={diffFromVersion}
                  onChange={(e) => setDiffFromVersion(Number(e.target.value))}
                  className="rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                >
                  {history.map((rev) => (
                    <option key={`from-${rev.id}`} value={rev.version}>
                      v{rev.version} ({rev.section})
                    </option>
                  ))}
                </select>
                <label className="text-slate-600">To</label>
                <select
                  value={diffToVersion}
                  onChange={(e) => setDiffToVersion(Number(e.target.value))}
                  className="rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs"
                >
                  {history.map((rev) => (
                    <option key={`to-${rev.id}`} value={rev.version}>
                      v{rev.version} ({rev.section})
                    </option>
                  ))}
                </select>
              </div>
            </div>
            {diffRows.length === 0 ? (
              <p className="px-4 py-5 text-xs text-slate-500">No differences between the selected versions.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="px-4 py-2">Setting key</th>
                      <th className="px-3 py-2">v{diffFromVersion} (before)</th>
                      <th className="px-3 py-2">v{diffToVersion} (after)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono text-[11px]">
                    {diffRows.map((row) => (
                      <tr key={row.path}>
                        <td className="px-4 py-2 font-semibold text-slate-800">{row.path}</td>
                        <td className="px-3 py-2 text-red-700 break-all">{JSON.stringify(row.before)}</td>
                        <td className="px-3 py-2 text-emerald-700 break-all">{JSON.stringify(row.after)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Configuration revision history ({history.length})
                </h2>
                <p className="text-xs text-slate-500">
                  Rollbacks never erase history — restoring an earlier version creates a new forward version with a mandatory audit reason.
                </p>
              </div>
              <button
                type="button"
                onClick={handleExportHistory}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                <Download className="h-3.5 w-3.5" />
                Export history JSON
              </button>
            </div>
            <ul className="divide-y divide-slate-100">
              {history.map((rev) => {
                const isCurrent = rev.version === settings.version;
                return (
                  <li key={rev.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-xs">
                    <div className="space-y-1">
                      <p className="font-semibold text-slate-900">
                        <span className="font-mono text-[#0F4C5C]">v{rev.version}</span>
                        <span aria-hidden="true"> · </span>
                        <span>{rev.section}</span>
                        {isCurrent && <span className="ml-2 font-medium text-emerald-700">(current)</span>}
                      </p>
                      <p className="text-slate-700">{rev.summary}</p>
                      <p className="text-[11px] text-slate-500">
                        Reason: {rev.reason} · Actor: {rev.actorId} · {formatLocalTime(rev.timestamp)}
                      </p>
                    </div>
                    {!isCurrent && (
                      <button
                        type="button"
                        onClick={() => setRollbackTarget(rev)}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                      >
                        <RotateCcw className="h-3 w-3" />
                        Rollback to v{rev.version}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      )}

      {/* Rollback Confirmation */}
      <ConfirmDialog
        open={Boolean(rollbackTarget)}
        title={`Rollback settings to v${rollbackTarget?.version ?? ''}`}
        description="Creates a new forward configuration version using the selected snapshot values. Hard-locked Demo Mode safeguards remain enforced."
        confirmLabel="Rollback configuration"
        requireReason
        busy={saving}
        onCancel={() => setRollbackTarget(null)}
        onConfirm={async (rbReason) => {
          if (!rollbackTarget || !settings) return;
          setSaving(true);
          try {
            const res = await api.rollbackSettings(rollbackTarget.version, rbReason, settings.version);
            setSettings(res.settings);
            setHistory((prev) => [res.revision, ...prev]);
            setWarnings(res.warnings ?? []);
            hydrateDrafts(res.settings);
            await onBrandingChanged();
            await onRefresh(
              `Rolled back settings to v${rollbackTarget.version} (saved as v${res.settings.version}).`
            );
          } catch (err) {
            onError(err instanceof Error ? err.message : 'Rollback failed.');
          } finally {
            setSaving(false);
            setRollbackTarget(null);
          }
        }}
      />

      {/* Destructive Demo Snapshot Import Confirmation */}
      <ConfirmDialog
        open={restoreConfirmOpen}
        title="Overwrite local demo store from snapshot"
        description={`This will overwrite all local demo records (${restoreFileName || 'uploaded JSON'}) after schema, checksum, and referential validation. Active sessions for users removed, deactivated, or role-changed in the snapshot will be immediately revoked.`}
        confirmLabel="Import & overwrite demo store"
        requireReason
        minReasonLength={8}
        reasonPlaceholder="Mandatory import reason (min 8 chars, recorded in audit log)"
        destructive
        busy={saving}
        onCancel={() => setRestoreConfirmOpen(false)}
        onConfirm={handleConfirmRestore}
      />
    </div>
  );
}
