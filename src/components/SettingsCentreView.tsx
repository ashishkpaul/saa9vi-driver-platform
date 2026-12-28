import React, { useCallback, useEffect, useState } from 'react';
import { Download, RotateCcw, Upload, Lock } from 'lucide-react';
import type {
  BackupSnapshotRecord,
  PlatformSettings,
  SettingsRevision,
  SettingsSectionKey,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { formatLocalTime } from './format.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';

interface SettingsCentreViewProps {
  onBrandingChanged: () => Promise<void>;
  onRefresh: (message?: string) => Promise<void>;
  onError: (msg: string) => void;
}

type SettingsTab =
  | SettingsSectionKey
  | 'backups'
  | 'history';

const MIME_OPTIONS: Array<'image/jpeg' | 'image/png' | 'image/webp' | 'text/plain'> = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'text/plain',
];

const TAB_LIST: Array<{ key: SettingsTab; label: string }> = [
  { key: 'application', label: 'Application & Branding' },
  { key: 'operationalPolicy', label: 'Operational Policies' },
  { key: 'security', label: 'Security & Sessions' },
  { key: 'notifications', label: 'Internal Notifications' },
  { key: 'evidencePrivacy', label: 'Evidence & Privacy' },
  { key: 'features', label: 'Feature Management' },
  { key: 'backups', label: 'Backup & Recovery' },
  { key: 'history', label: 'History & Rollback' },
];

export function SettingsCentreView({
  onBrandingChanged,
  onRefresh,
  onError,
}: SettingsCentreViewProps) {
  const [tab, setTab] = useState<SettingsTab>('application');
  const [settings, setSettings] = useState<PlatformSettings | null>(null);
  const [history, setHistory] = useState<SettingsRevision[]>([]);
  const [backups, setBackups] = useState<BackupSnapshotRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // Editable draft copy per section
  const [appDraft, setAppDraft] = useState<PlatformSettings['application'] | null>(null);
  const [policyDraft, setPolicyDraft] = useState<PlatformSettings['operationalPolicy'] | null>(null);
  const [secDraft, setSecDraft] = useState<PlatformSettings['security'] | null>(null);
  const [notifDraft, setNotifDraft] = useState<PlatformSettings['notifications'] | null>(null);
  const [evDraft, setEvDraft] = useState<PlatformSettings['evidencePrivacy'] | null>(null);
  const [featDraft, setFeatDraft] = useState<PlatformSettings['features'] | null>(null);
  const [reason, setReason] = useState('');

  // Backup export/restore state
  const [backupLabel, setBackupLabel] = useState('');
  const [backupNote, setBackupNote] = useState('');
  const [restoreJson, setRestoreJson] = useState('');
  const [restoreChecksum, setRestoreChecksum] = useState('');
  const [restoreReason, setRestoreReason] = useState('');
  const [rollbackTarget, setRollbackTarget] = useState<SettingsRevision | null>(null);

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
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unable to load Settings Centre.');
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const handleSaveSection = async (
    e: React.FormEvent,
    section: SettingsSectionKey,
    data: Record<string, unknown>
  ) => {
    e.preventDefault();
    if (reason.trim().length < 5) {
      onError('Provide an audit reason (at least 5 characters) before saving.');
      return;
    }
    setSaving(true);
    try {
      const res = await api.updateSettingsSection(section, data, reason.trim());
      setSettings(res.settings);
      setHistory((prev) => [res.revision, ...prev]);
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

      // Trigger real browser file download of checksum-verified snapshot
      const blob = new Blob(
        [
          JSON.stringify(
            {
              meta: res.record,
              database: res.database,
            },
            null,
            2
          ),
        ],
        { type: 'application/json' }
      );
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${res.record.id}-${res.record.checksumSha256.slice(0, 8)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);

      await onRefresh(`Exported snapshot ${res.record.label} (sha256:${res.record.checksumSha256.slice(0, 10)}).`);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Backup export failed.');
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
        if (parsed.database && parsed.meta?.checksumSha256) {
          setRestoreJson(JSON.stringify(parsed.database));
          setRestoreChecksum(parsed.meta.checksumSha256);
        } else {
          setRestoreJson(String(reader.result));
          setRestoreChecksum('');
        }
      } catch {
        onError('Selected file is not valid JSON.');
      }
    };
    reader.readAsText(file);
  };

  const handleRestoreSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const database = JSON.parse(restoreJson) as Record<string, unknown>;
      const res = await api.restoreBackup({
        database,
        expectedChecksumSha256: restoreChecksum.trim() || undefined,
        reason: restoreReason.trim(),
      });
      setRestoreJson('');
      setRestoreChecksum('');
      setRestoreReason('');
      await loadAll();
      await onBrandingChanged();
      await onRefresh(
        `Restored backup snapshot (${res.restoredCounts.deliveries} deliveries, ${res.restoredCounts.zones} zones).`
      );
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Snapshot restore failed.');
    } finally {
      setSaving(false);
    }
  };

  if (loading && !settings) {
    return <div className="h-64 animate-pulse rounded-lg border border-slate-200 bg-white" />;
  }

  if (!settings || !appDraft || !policyDraft || !secDraft || !notifDraft || !evDraft || !featDraft) {
    return null;
  }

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

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-slate-900 font-[var(--font-display)]">
            Global Settings Centre
          </h1>
          <p className="mt-1 text-xs text-slate-500">
            Super Admin only · Version <span className="font-mono font-semibold text-slate-800">v{settings.version}</span>
            <span aria-hidden="true"> · </span>
            Last updated {formatLocalTime(settings.updatedAt)}
            <span aria-hidden="true"> · </span>
            Unsupported production controls remain read-only or honestly marked pending.
          </p>
        </div>
      </div>

      {/* Horizontal Tab Strip */}
      <div className="flex gap-5 overflow-x-auto border-b border-slate-200 text-xs font-medium">
        {TAB_LIST.map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => {
              setTab(item.key);
              setReason('');
            }}
            className={`border-b-2 pb-2.5 transition-colors whitespace-nowrap shrink-0 ${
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
          <div className="border-b border-slate-200 px-5 py-4">
            <h2 className="text-sm font-semibold text-slate-900">Application &amp; branding</h2>
            <p className="text-xs text-slate-500">Applied immediately across the Control Centre shell and public metadata.</p>
          </div>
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
                  style={{ backgroundColor: appDraft.accentHex }}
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
                  setAppDraft({ ...appDraft, defaultLocale: e.target.value as PlatformSettings['application']['defaultLocale'] })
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
          <div className="border-b border-slate-200 px-5 py-4">
            <h2 className="text-sm font-semibold text-slate-900">Versioned operational policies</h2>
            <p className="text-xs text-slate-500">
              Platform-wide operational defaults independent of Saa9vi commercial <span className="font-mono">DispatchZoneConfig</span>.
            </p>
          </div>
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
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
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
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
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
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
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
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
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
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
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
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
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
          <div className="border-b border-slate-200 px-5 py-4">
            <h2 className="text-sm font-semibold text-slate-900">Security &amp; session policies</h2>
            <p className="text-xs text-slate-500">
              Session max age, idle timeout, single-session policy, and override reason length are actively enforced on the API server.
            </p>
          </div>
          <div className="space-y-4 p-5 text-xs">
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-amber-900">
              <strong>Demo authentication active:</strong> Current sign-in uses demo user selection only (<span className="font-mono">DEMO_USER_SELECTION_ONLY</span>). Password hashing, IdP/SSO, and MFA enforcement are <strong>not active</strong> until production authentication is implemented.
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
                  className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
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
                  className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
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
                  className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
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
          <div className="border-b border-slate-200 px-5 py-4">
            <h2 className="text-sm font-semibold text-slate-900">Internal operations notifications</h2>
            <p className="text-xs text-slate-500">
              Internal ops Console alerts only — buyer and seller order notifications remain strictly owned by Vendure / Saa9vi Commerce.
            </p>
          </div>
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
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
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
          <div className="border-b border-slate-200 px-5 py-4">
            <h2 className="text-sm font-semibold text-slate-900">Evidence &amp; privacy configuration</h2>
            <p className="text-xs text-slate-500">
              Allowed MIME types are actively enforced. Final masking delay and retention purge period remain pending Legal sign-off.
            </p>
          </div>
          <div className="grid grid-cols-1 gap-4 p-5 text-xs sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-medium text-slate-700">Drop PII masking delay (minutes, pending Legal)</label>
              <input
                type="number"
                min={0}
                max={120}
                value={evDraft.dropMaskDelayMinutes}
                onChange={(e) => setEvDraft({ ...evDraft, dropMaskDelayMinutes: Number(e.target.value) })}
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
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
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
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
                className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-slate-900"
              />
            </div>
            <div>
              <p className="mb-1 font-medium text-slate-700">Storage &amp; integrity (read-only)</p>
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

      {/* 6. Feature Management */}
      {tab === 'features' && (
        <form
          onSubmit={(e) => handleSaveSection(e, 'features', featDraft as unknown as Record<string, unknown>)}
          className="overflow-hidden rounded-lg border border-slate-200 bg-white"
        >
          <div className="border-b border-slate-200 px-5 py-4">
            <h2 className="text-sm font-semibold text-slate-900">Feature management</h2>
            <p className="text-xs text-slate-500">All enabled switches directly gate server-side API endpoints.</p>
          </div>
          <div className="divide-y divide-slate-100 p-5 text-xs">
            {[
              {
                key: 'fakeShippingSimulatorEnabled' as const,
                title: 'Fake Saa9vi Shipping simulator',
                desc: 'Controls /api/demo/shipping/* simulated dispatch, verifier, and cancel endpoints.',
              },
              {
                key: 'manualWorkerTriggerEnabled' as const,
                title: 'Manual worker cycle trigger',
                desc: 'Allows Super Admin to invoke /api/ops/run-worker-cycle from Command Centre.',
              },
              {
                key: 'riderProximityEnforcementEnabled' as const,
                title: 'Rider proximity enforcement policy flag',
                desc: 'Documents active BUYER_PIN 250 m check policy.',
              },
              {
                key: 'partnerSelfProfileEditEnabled' as const,
                title: 'Fleet partner self-profile editing',
                desc: 'Controls whether PARTNER_ADMIN can update own contact reference and daily capacity.',
              },
              {
                key: 'adminOverrideEnabled' as const,
                title: 'Audited Super Admin delivery override',
                desc: 'Controls /api/deliveries/:id/override endpoint.',
              },
            ].map((flag) => (
              <div key={flag.key} className="flex items-start justify-between gap-4 py-3 first:pt-0">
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

            <div className="flex items-start justify-between gap-4 pt-3 text-slate-500">
              <div className="flex items-start gap-2">
                <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                <div>
                  <p className="font-semibold text-slate-800">Live Saa9vi Shipping integration (locked off)</p>
                  <p>Cannot be enabled in Demo Mode. Requires contract freeze, production auth, PostgreSQL, and owner sign-off.</p>
                </div>
              </div>
              <input type="checkbox" disabled checked={false} className="mt-1 h-4 w-4" />
            </div>
          </div>
          {renderSaveFooter()}
        </form>
      )}

      {/* 7. Backup & Recovery */}
      {tab === 'backups' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <form onSubmit={handleExportBackup} className="rounded-lg border border-slate-200 bg-white p-5 space-y-3 text-xs">
              <div className="flex items-center gap-2">
                <Download className="h-4 w-4 text-[#0F4C5C]" />
                <h2 className="text-sm font-semibold text-slate-900">Export local JSON snapshot</h2>
              </div>
              <p className="text-slate-500">
                Downloads the current local demo store with a SHA-256 integrity checksum. No external backup storage is active in Demo Mode.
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
                {saving ? 'Exporting...' : 'Export & download snapshot'}
              </button>
            </form>

            <form onSubmit={handleRestoreSubmit} className="rounded-lg border border-slate-200 bg-white p-5 space-y-3 text-xs">
              <div className="flex items-center gap-2">
                <Upload className="h-4 w-4 text-amber-700" />
                <h2 className="text-sm font-semibold text-slate-900">Restore from exported snapshot</h2>
              </div>
              <p className="text-slate-500">
                Validates schema, verifies SHA-256 checksum (if supplied), checks active Super Admin presence, and logs an audit entry.
              </p>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Choose snapshot JSON file</label>
                <input type="file" accept="application/json,.json" onChange={handleRestoreFileUpload} className="text-xs" />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Expected SHA-256 checksum (optional)</label>
                <input
                  value={restoreChecksum}
                  onChange={(e) => setRestoreChecksum(e.target.value)}
                  placeholder="Auto-filled from exported file"
                  className="w-full rounded-md border border-slate-300 px-3 py-1.5 font-mono text-slate-900"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-slate-700">Mandatory restore reason (min 8 chars)</label>
                <input
                  required
                  minLength={8}
                  value={restoreReason}
                  onChange={(e) => setRestoreReason(e.target.value)}
                  placeholder="Recovering verified demo checkpoint"
                  className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-slate-900"
                />
              </div>
              <button
                type="submit"
                disabled={saving || !restoreJson}
                className="rounded-md border border-red-300 bg-white px-4 py-2 font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
              >
                {saving ? 'Restoring...' : 'Validate & restore snapshot'}
              </button>
            </form>
          </div>

          <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-4 py-3">
              <h3 className="text-sm font-semibold text-slate-900">Exported snapshot log ({backups.length})</h3>
            </div>
            {backups.length === 0 ? (
              <p className="px-4 py-8 text-center text-xs text-slate-500">No snapshots exported yet.</p>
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
                          <p className="font-semibold text-slate-900">{b.label}</p>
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
                        <td className="px-3 py-2.5 text-slate-500 whitespace-nowrap">{formatLocalTime(b.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 8. Versioned History & Rollback */}
      {tab === 'history' && (
        <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">Configuration revision history ({history.length})</h2>
            <p className="text-xs text-slate-500">
              Rollbacks never erase history — restoring an earlier version creates a new forward version with a mandatory audit reason.
            </p>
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
                      className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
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
      )}

      <ConfirmDialog
        open={Boolean(rollbackTarget)}
        title={`Rollback settings to v${rollbackTarget?.version ?? ''}`}
        description="Creates a new forward configuration version using the selected snapshot values. Hard-locked Demo Mode safeguards remain enforced."
        confirmLabel="Rollback configuration"
        requireReason
        busy={saving}
        onCancel={() => setRollbackTarget(null)}
        onConfirm={async (rbReason) => {
          if (!rollbackTarget) return;
          setSaving(true);
          try {
            const res = await api.rollbackSettings(rollbackTarget.version, rbReason);
            setSettings(res.settings);
            setHistory((prev) => [res.revision, ...prev]);
            hydrateDrafts(res.settings);
            await onBrandingChanged();
            await onRefresh(`Rolled back settings to v${rollbackTarget.version} (saved as v${res.settings.version}).`);
          } catch (err) {
            onError(err instanceof Error ? err.message : 'Rollback failed.');
          } finally {
            setSaving(false);
            setRollbackTarget(null);
          }
        }}
      />
    </div>
  );
}
