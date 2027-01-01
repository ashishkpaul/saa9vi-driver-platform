import React, { useState, useEffect } from 'react';
import {
  PackageCheck,
  MapPin,
  Inbox,
  WifiOff,
  RefreshCw,
  KeyRound,
  AlertTriangle,
  LogOut,
  Phone,
  Copy,
  Check,
  SlidersHorizontal,
} from 'lucide-react';
import { api, type WorkspacePayload } from '../lib/api.ts';
import { STATE_LABELS } from '../../shared/stateMachine.ts';
import { formatLocalTime, stateTextClass } from './format.ts';
import { CoverageMapAdapter } from './CoverageMapAdapter.tsx';

interface RiderPwaViewProps {
  data: WorkspacePayload;
  onRefresh: (message?: string) => Promise<void>;
  onError: (msg: string) => void;
  onSignOut: () => void;
  onSwitchUser: () => void;
}

type RiderTab = 'active' | 'offers' | 'history';

function formatCountdown(expiresAtIso: string, nowMs: number): string {
  const diffSec = Math.floor((Date.parse(expiresAtIso) - nowMs) / 1000);
  if (diffSec <= 0) return 'Expired';
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${mins}m ${String(secs).padStart(2, '0')}s left`;
}

export function RiderPwaView({ data, onRefresh, onError, onSignOut, onSwitchUser }: RiderPwaViewProps) {
  const [tab, setTab] = useState<RiderTab>('active');
  const [simulatedOffline, setSimulatedOffline] = useState(false);
  const [showDemoControls, setShowDemoControls] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [selectedActiveId, setSelectedActiveId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [codeInput, setCodeInput] = useState('');
  const [proximityMode, setProximityMode] = useState<'NEAR' | 'FAR' | 'LOW_ACC'>('NEAR');
  const [failReason, setFailReason] = useState('RECIPIENT_UNAVAILABLE');
  const [failNotes, setFailNotes] = useState('');
  const [returnReason, setReturnReason] = useState('');
  const [showFailedForm, setShowFailedForm] = useState(false);
  const [showReturnForm, setShowReturnForm] = useState(false);
  const [demoBuyerCode, setDemoBuyerCode] = useState<{ code: string | null; generation: number } | null>(null);
  const [showCodeHelper, setShowCodeHelper] = useState(false);

  const driver = data.drivers.find((d) => d.id === data.user.driverId);
  const presence = driver ? data.presence.find((p) => p.driverId === driver.id) : null;
  const availability = presence?.availability ?? 'OFFLINE';

  const zoneMap = new Map(data.zones.map((z) => [z.id, z]));
  const pendingOffers = data.offers.filter((o) => o.outcome === 'PENDING');
  const activeDeliveries = data.deliveries.filter(
    (d) => !['DELIVERED', 'CANCELLED', 'FAILED', 'RETURNED'].includes(d.state)
  );
  const pastDeliveries = data.deliveries.filter((d) =>
    ['DELIVERED', 'CANCELLED', 'FAILED', 'RETURNED'].includes(d.state)
  );
  const currentDelivery =
    activeDeliveries.find((d) => d.id === selectedActiveId) ?? activeDeliveries[0] ?? null;

  useEffect(() => {
    setDemoBuyerCode(null);
    setShowCodeHelper(false);
    setShowFailedForm(false);
    setShowReturnForm(false);
  }, [currentDelivery?.id]);

  useEffect(() => {
    if (pendingOffers.length === 0) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pendingOffers.length]);

  const copyAddress = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(key);
      window.setTimeout(() => setCopiedField((prev) => (prev === key ? null : prev)), 1800);
    } catch {
      onError('Could not copy address to clipboard.');
    }
  };

  const guardOffline = (): boolean => {
    if (simulatedOffline) {
      onError('Offline simulation active. Reconnect network before submitting operational facts.');
      return true;
    }
    return false;
  };

  const handleSetAvailability = async (next: 'AVAILABLE' | 'BUSY' | 'OFFLINE') => {
    if (!driver || guardOffline()) return;
    setBusy(true);
    try {
      await api.setPresence(driver.id, next);
      await onRefresh(`Availability set to ${next}.`);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unable to update availability.');
    } finally {
      setBusy(false);
    }
  };

  const handleRespondOffer = async (offerId: string, decision: 'ACCEPT' | 'DECLINE') => {
    if (guardOffline()) return;
    setBusy(true);
    try {
      await api.respondOffer(offerId, decision);
      await onRefresh(decision === 'ACCEPT' ? 'Offer accepted and assigned to you.' : 'Offer declined.');
      if (decision === 'ACCEPT') setTab('active');
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unable to respond to offer.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyHandover = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentDelivery || guardOffline()) return;
    setBusy(true);
    try {
      const dropLoc = currentDelivery.drop.location ?? { lat: 12.9719, lng: 77.6412, accuracyM: 12 };
      const riderLocation =
        proximityMode === 'NEAR'
          ? { lat: dropLoc.lat + 0.0002, lng: dropLoc.lng + 0.0002, accuracyM: 14 }
          : proximityMode === 'FAR'
            ? { lat: dropLoc.lat + 0.008, lng: dropLoc.lng + 0.008, accuracyM: 14 }
            : { lat: dropLoc.lat + 0.001, lng: dropLoc.lng + 0.001, accuracyM: 220 };

      const res = await api.verifyHandover(currentDelivery.id, {
        code: codeInput.trim(),
        riderLocation,
      });
      setCodeInput('');
      await onRefresh(`Handover verified · ${res.proximity.message}`);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Handover verification failed.');
    } finally {
      setBusy(false);
    }
  };

  const loadSimulatedBuyerCode = async () => {
    if (!currentDelivery) return;
    if (showCodeHelper) {
      setShowCodeHelper(false);
      return;
    }
    try {
      const res = await api.getSimulatedBuyerCode(currentDelivery.dispatchRequestId);
      setDemoBuyerCode({ code: res.simulatedBuyerCode, generation: res.generation });
      setShowCodeHelper(true);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not fetch demo code.');
    }
  };

  return (
    <div className="min-h-screen bg-[#F6F7F9] pb-20 lg:pb-10">
      {/* Compact sticky header (56px — well under 15% mobile sticky cap) */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          <div className="min-w-0">
            <p className="text-sm font-bold text-slate-900 truncate font-[var(--font-display)]">
              Saa9vi Rider PWA
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowDemoControls((v) => !v)}
              className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium whitespace-nowrap ${
                showDemoControls || simulatedOffline
                  ? 'border-[#0F4C5C]/40 bg-[#EDF4F6] text-[#0F4C5C]'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
              aria-expanded={showDemoControls}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>Demo tools</span>
            </button>
            <button
              type="button"
              onClick={onSwitchUser}
              className="inline-flex min-h-[38px] items-center rounded-md border border-slate-300 bg-white px-2.5 sm:px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
            >
              Switch role
            </button>
            <button
              type="button"
              onClick={onSignOut}
              className="inline-flex min-h-[38px] min-w-[38px] items-center justify-center rounded-md border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
              aria-label="Sign out"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </header>

      {/* Collapsible demo-only controls bar */}
      {showDemoControls && (
        <div className="border-b border-slate-200 bg-slate-50 px-4 py-2.5">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 text-xs">
            <span className="text-slate-600">
              Preview simulation helpers (hidden in production rider app).
            </span>
            <button
              type="button"
              onClick={() => setSimulatedOffline((v) => !v)}
              className={`min-h-[34px] rounded-md border px-3 text-xs font-medium whitespace-nowrap ${
                simulatedOffline
                  ? 'border-amber-400 bg-amber-50 text-amber-900'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
              }`}
            >
              {simulatedOffline ? 'Reconnect network' : 'Simulate offline mode'}
            </button>
          </div>
        </div>
      )}

      {/* Offline warning state */}
      {simulatedOffline && (
        <div className="border-b border-amber-300 bg-amber-50 px-4 py-2.5 text-xs font-medium text-amber-900">
          <div className="mx-auto flex max-w-6xl items-center gap-2">
            <WifiOff className="h-4 w-4 shrink-0" />
            <span>Offline mode simulated. Actions are paused until connectivity is restored.</span>
          </div>
        </div>
      )}

      <main className="mx-auto max-w-6xl px-4 py-5 sm:px-6">
        {/* Driver summary & availability bar */}
        <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h1 className="text-lg font-bold text-slate-900">{driver?.name ?? data.user.name}</h1>
              <p className="text-xs text-slate-500">
                {driver?.code ?? 'Rider'} · {driver?.vehicleLabel ?? 'Demo Vehicle'} · Demo Mode
              </p>
            </div>
            <div className="grid grid-cols-3 gap-1.5 rounded-lg bg-slate-100 p-1">
              {(['AVAILABLE', 'BUSY', 'OFFLINE'] as const).map((status) => (
                <button
                  key={status}
                  type="button"
                  disabled={busy}
                  onClick={() => handleSetAvailability(status)}
                  className={`min-h-[44px] rounded-md px-3 text-xs font-semibold transition-colors whitespace-nowrap ${
                    availability === status
                      ? status === 'AVAILABLE'
                        ? 'bg-emerald-700 text-white'
                        : status === 'BUSY'
                          ? 'bg-[#0F4C5C] text-white'
                          : 'bg-slate-800 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {status === 'AVAILABLE' ? 'Available' : status === 'BUSY' ? 'Busy' : 'Offline'}
                </button>
              ))}
            </div>
          </div>

          {/* Desktop tab strip */}
          <div className="mt-4 hidden lg:flex items-center gap-6 border-t border-slate-100 pt-3">
            <button
              type="button"
              onClick={() => setTab('active')}
              className={`text-sm font-medium pb-1 border-b-2 transition-colors ${
                tab === 'active' ? 'border-[#0F4C5C] text-[#0F4C5C]' : 'border-transparent text-slate-500 hover:text-slate-900'
              }`}
            >
              Active delivery ({activeDeliveries.length})
            </button>
            <button
              type="button"
              onClick={() => setTab('offers')}
              className={`text-sm font-medium pb-1 border-b-2 transition-colors ${
                tab === 'offers' ? 'border-[#0F4C5C] text-[#0F4C5C]' : 'border-transparent text-slate-500 hover:text-slate-900'
              }`}
            >
              Offers ({pendingOffers.length})
            </button>
            <button
              type="button"
              onClick={() => setTab('history')}
              className={`text-sm font-medium pb-1 border-b-2 transition-colors ${
                tab === 'history' ? 'border-[#0F4C5C] text-[#0F4C5C]' : 'border-transparent text-slate-500 hover:text-slate-900'
              }`}
            >
              Completed ({pastDeliveries.length})
            </button>
          </div>
        </section>

        {/* Active delivery tab */}
        {tab === 'active' && (
          <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-12 items-start">
            <div className="lg:col-span-7 space-y-4">
              {activeDeliveries.length > 1 && (
                <div className="flex flex-wrap gap-2" role="tablist" aria-label="Active deliveries">
                  {activeDeliveries.map((del) => (
                    <button
                      key={del.id}
                      type="button"
                      onClick={() => setSelectedActiveId(del.id)}
                      className={`rounded-md border px-3 py-1.5 font-mono text-xs font-medium transition-colors ${
                        currentDelivery?.id === del.id
                          ? 'border-[#0F4C5C] bg-[#EDF4F6] text-[#0F4C5C]'
                          : 'border-slate-200 bg-white text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {del.dispatchRequestId}
                    </button>
                  ))}
                </div>
              )}

              {!currentDelivery ? (
                <div className="rounded-xl border border-slate-200 bg-white p-8 text-center">
                  <p className="text-base font-semibold text-slate-900">No active delivery assigned</p>
                  <p className="mt-1 text-sm text-slate-500">
                    Unassigned deliveries and unrelated buyer data are hidden from riders.
                  </p>
                  {pendingOffers.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setTab('offers')}
                      className="mt-4 min-h-[48px] rounded-lg bg-[#0F4C5C] px-6 text-sm font-semibold text-white"
                    >
                      View {pendingOffers.length} pending offer{pendingOffers.length === 1 ? '' : 's'}
                    </button>
                  )}
                </div>
              ) : (
                <div className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 space-y-5">
                  <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4">
                    <div>
                      <p className="font-mono text-xs text-slate-500">
                        {currentDelivery.dispatchRequestId} · {currentDelivery.distanceKm} km
                      </p>
                      <h2 className="mt-0.5 text-xl font-bold text-slate-900">
                        {STATE_LABELS[currentDelivery.state]}
                      </h2>
                    </div>
                    <div className="flex items-center gap-2.5">
                      <span className={`text-xs ${stateTextClass(currentDelivery.state)}`}>
                        Attempts: {currentDelivery.physicalAttemptCount}/{currentDelivery.maxDeliveryAttempts}
                      </span>
                      <button
                        type="button"
                        onClick={() => onRefresh('Refreshed rider assignments.')}
                        className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                        aria-label="Refresh delivery state"
                        title="Refresh delivery state"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Cancel requested banner */}
                  {currentDelivery.state === 'CANCEL_REQUESTED' && (
                    <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 space-y-3">
                      <p className="text-sm font-semibold text-amber-900">
                        Cancellation requested (policy pending ADR-017)
                      </p>
                      <p className="text-xs text-amber-800">
                        {currentDelivery.cancelReason ?? 'Acknowledge if pickup has not started, or refuse if already handling parcel.'}
                      </p>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={async () => {
                            if (guardOffline()) return;
                            setBusy(true);
                            try {
                              await api.resolveCancelDecision(currentDelivery.id, 'ACKNOWLEDGE_CANCEL', 'Rider confirmed not picked up');
                              await onRefresh('Cancellation acknowledged.');
                            } catch (err) {
                              onError(err instanceof Error ? err.message : 'Failed.');
                            } finally {
                              setBusy(false);
                            }
                          }}
                          className="min-h-[48px] rounded-lg bg-red-700 px-4 text-sm font-semibold text-white"
                        >
                          Acknowledge cancel
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={async () => {
                            if (guardOffline()) return;
                            setBusy(true);
                            try {
                              await api.resolveCancelDecision(currentDelivery.id, 'REFUSE_CANCEL', 'Pickup already in progress');
                              await onRefresh('Cancellation refused; delivery continues.');
                            } catch (err) {
                              onError(err instanceof Error ? err.message : 'Failed.');
                            } finally {
                              setBusy(false);
                            }
                          }}
                          className="min-h-[48px] rounded-lg border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-800"
                        >
                          Refuse cancel
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Addresses with one-tap call & copy actions */}
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="rounded-lg border border-slate-100 bg-slate-50 p-3.5 space-y-2">
                      <div>
                        <p className="text-xs font-medium text-slate-500">Pickup</p>
                        <p className="mt-0.5 text-sm font-semibold text-slate-900">{currentDelivery.pickup.label}</p>
                        <p className="text-xs text-slate-600">{currentDelivery.pickup.addressLine}</p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        {currentDelivery.pickup.phone && (
                          <a
                            href={`tel:${currentDelivery.pickup.phone}`}
                            className="inline-flex min-h-[34px] items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                          >
                            <Phone className="h-3.5 w-3.5 text-[#0F4C5C]" />
                            Call hub
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => copyAddress('pickup', `${currentDelivery.pickup.label}, ${currentDelivery.pickup.addressLine}`)}
                          className="inline-flex min-h-[34px] items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                        >
                          {copiedField === 'pickup' ? (
                            <Check className="h-3.5 w-3.5 text-emerald-700" />
                          ) : (
                            <Copy className="h-3.5 w-3.5 text-slate-500" />
                          )}
                          {copiedField === 'pickup' ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    </div>

                    <div className="rounded-lg border border-slate-100 bg-slate-50 p-3.5 space-y-2">
                      <div>
                        <p className="text-xs font-medium text-slate-500">Drop destination</p>
                        <p className="mt-0.5 text-sm font-semibold text-slate-900">{currentDelivery.drop.label}</p>
                        <p className="text-xs text-slate-600">{currentDelivery.drop.addressLine}</p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        {currentDelivery.drop.phone && !currentDelivery.drop.phone.includes('*') && (
                          <a
                            href={`tel:${currentDelivery.drop.phone}`}
                            className="inline-flex min-h-[34px] items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                          >
                            <Phone className="h-3.5 w-3.5 text-[#0F4C5C]" />
                            Call recipient
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => copyAddress('drop', `${currentDelivery.drop.label}, ${currentDelivery.drop.addressLine}`)}
                          className="inline-flex min-h-[34px] items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                        >
                          {copiedField === 'drop' ? (
                            <Check className="h-3.5 w-3.5 text-emerald-700" />
                          ) : (
                            <Copy className="h-3.5 w-3.5 text-slate-500" />
                          )}
                          {copiedField === 'drop' ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Step-by-step Rider CTAs */}
                  {currentDelivery.state === 'ACCEPTED' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        if (guardOffline()) return;
                        setBusy(true);
                        try {
                          await api.confirmPickup(currentDelivery.id, 'Parcel seal checked and picked up by rider.');
                          await onRefresh('Pickup confirmed! DELIVERY_PICKUP_CONFIRMED_V1 queued (does not alter Vendure directly).');
                        } catch (err) {
                          onError(err instanceof Error ? err.message : 'Pickup failed.');
                        } finally {
                          setBusy(false);
                        }
                      }}
                      className="min-h-[52px] w-full rounded-xl bg-[#0F4C5C] px-4 text-base font-semibold text-white hover:bg-[#0B3A47] disabled:opacity-60"
                    >
                      Confirm pickup
                    </button>
                  )}

                  {(currentDelivery.state === 'PICKED_UP' || currentDelivery.state === 'ATTEMPT_FAILED') && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        if (guardOffline()) return;
                        setBusy(true);
                        try {
                          await api.markOutForDelivery(currentDelivery.id);
                          await onRefresh('Marked out for delivery.');
                        } catch (err) {
                          onError(err instanceof Error ? err.message : 'Update failed.');
                        } finally {
                          setBusy(false);
                        }
                      }}
                      className="min-h-[52px] w-full rounded-xl bg-[#0F4C5C] px-4 text-base font-semibold text-white hover:bg-[#0B3A47] disabled:opacity-60"
                    >
                      {currentDelivery.state === 'ATTEMPT_FAILED' ? 'Retry delivery (Out for delivery)' : 'Start delivery (Out for delivery)'}
                    </button>
                  )}

                  {/* Handover code verification */}
                  {currentDelivery.state === 'OUT_FOR_DELIVERY' && (() => {
                    const verifierUnavailable =
                      currentDelivery.verifierStatus === 'EXPIRED' ||
                      currentDelivery.verifierStatus === 'LOCKED' ||
                      currentDelivery.verifierStatus === 'NOT_RECEIVED';
                    const canSubmitHandover = !busy && !verifierUnavailable && codeInput.length === 6;

                    return (
                      <form onSubmit={handleVerifyHandover} className="space-y-4 border-t border-slate-200 pt-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <h3 className="text-base font-semibold text-slate-900">Recipient handover code</h3>
                            <p className="text-xs text-slate-500">
                              Wrong-code attempts: {currentDelivery.wrongCodeAttemptCount}/5 · Verifier:{' '}
                              <span
                                className={
                                  verifierUnavailable ? 'font-semibold text-amber-800' : 'font-medium text-emerald-700'
                                }
                              >
                                {currentDelivery.verifierStatus.replace(/_/g, ' ')}
                              </span>
                            </p>
                          </div>
                          {showDemoControls && (
                            <button
                              type="button"
                              onClick={loadSimulatedBuyerCode}
                              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                            >
                              <KeyRound className="h-3.5 w-3.5" />
                              {showCodeHelper ? 'Hide demo code' : 'Demo buyer code'}
                            </button>
                          )}
                        </div>

                        {verifierUnavailable && (
                          <div className="flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950">
                            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                            <div>
                              <p className="font-semibold">
                                {currentDelivery.verifierStatus === 'EXPIRED'
                                  ? 'Handover code expired'
                                  : currentDelivery.verifierStatus === 'LOCKED'
                                    ? 'Handover locked after too many wrong attempts'
                                    : 'Handover code not yet available'}
                              </p>
                              <p className="mt-0.5 text-amber-900/90">
                                {currentDelivery.verifierStatus === 'EXPIRED'
                                  ? 'Ask Ops or Saa9vi Shipping to issue a fresh verifier before completing handover, or record a failed attempt below.'
                                  : currentDelivery.verifierStatus === 'LOCKED'
                                    ? 'Wait for the lockout window to expire or contact Ops to assist.'
                                    : 'Waiting for a handover verifier from Saa9vi Shipping.'}
                              </p>
                            </div>
                          </div>
                        )}

                        {showDemoControls && showCodeHelper && (
                          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700">
                            {demoBuyerCode?.code ? (
                              <>
                                Simulated SMS code held by fake Saa9vi Shipping:{' '}
                                <span className="font-mono text-sm font-bold text-slate-900">{demoBuyerCode.code}</span>{' '}
                                (gen {demoBuyerCode.generation}). Driver Platform never stores this plaintext code.
                              </>
                            ) : (
                              'No verifier received yet from fake Saa9vi Shipping. Ask Super Admin to send simulated verifier.'
                            )}
                          </div>
                        )}

                        <div>
                          <label htmlFor="rider-code-input" className="sr-only">
                            6-digit recipient handover code
                          </label>
                          <input
                            id="rider-code-input"
                            type="text"
                            inputMode="numeric"
                            maxLength={6}
                            disabled={verifierUnavailable}
                            value={codeInput}
                            onChange={(e) => setCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                            placeholder="Enter 6-digit code"
                            className="min-h-[52px] w-full rounded-xl border border-slate-300 bg-white px-4 text-center font-mono text-2xl tracking-[0.35em] text-slate-900 placeholder:font-sans placeholder:text-base placeholder:tracking-normal placeholder:text-slate-400 focus:border-[#0F4C5C] focus:outline-none focus:ring-2 focus:ring-[#0F4C5C]/20 disabled:bg-slate-100 disabled:text-slate-400"
                          />
                        </div>

                        {showDemoControls && (
                          <div>
                            <p className="mb-1.5 text-xs text-slate-500">Demo GPS proximity simulation</p>
                            <div className="grid grid-cols-3 gap-1.5 rounded-lg bg-slate-100 p-1">
                              {[
                                { id: 'NEAR', label: 'Within 250m' },
                                { id: 'FAR', label: 'Far (>250m)' },
                                { id: 'LOW_ACC', label: 'Low accuracy' },
                              ].map((opt) => (
                                <button
                                  key={opt.id}
                                  type="button"
                                  onClick={() => setProximityMode(opt.id as 'NEAR' | 'FAR' | 'LOW_ACC')}
                                  className={`min-h-[38px] rounded-md text-xs font-medium ${
                                    proximityMode === opt.id
                                      ? 'bg-white text-slate-900 shadow-xs'
                                      : 'text-slate-600'
                                  }`}
                                >
                                  {opt.label}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        <button
                          type="submit"
                          disabled={!canSubmitHandover}
                          className={`min-h-[52px] w-full rounded-xl px-4 text-base font-semibold transition-colors ${
                            canSubmitHandover
                              ? 'bg-emerald-700 text-white hover:bg-emerald-800'
                              : 'bg-slate-200 text-slate-500 cursor-not-allowed'
                          }`}
                        >
                          {busy ? 'Verifying...' : 'Verify & complete handover'}
                        </button>
                      </form>
                    );
                  })()}

                  {/* Failed attempt & return evidence secondary actions */}
                  {(currentDelivery.state === 'OUT_FOR_DELIVERY' || currentDelivery.state === 'PICKED_UP' || currentDelivery.state === 'ATTEMPT_FAILED') && (
                    <div className="border-t border-slate-200 pt-4 space-y-3">
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {(currentDelivery.state === 'OUT_FOR_DELIVERY' || currentDelivery.state === 'PICKED_UP') && (
                          <button
                            type="button"
                            onClick={() => {
                              setShowFailedForm((v) => !v);
                              setShowReturnForm(false);
                            }}
                            className="min-h-[44px] rounded-lg border border-amber-300 bg-white px-4 text-xs font-semibold text-amber-800 hover:bg-amber-50"
                          >
                            Record failed attempt
                          </button>
                        )}
                        {(currentDelivery.state === 'OUT_FOR_DELIVERY' || currentDelivery.state === 'ATTEMPT_FAILED') && (
                          <button
                            type="button"
                            onClick={() => {
                              setShowReturnForm((v) => !v);
                              setShowFailedForm(false);
                            }}
                            className="min-h-[44px] rounded-lg border border-slate-300 bg-white px-4 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                          >
                            Record return evidence
                          </button>
                        )}
                      </div>

                      {showFailedForm && (
                        <form
                          onSubmit={async (e) => {
                            e.preventDefault();
                            if (guardOffline()) return;
                            setBusy(true);
                            try {
                              await api.recordFailedAttempt(currentDelivery.id, {
                                reasonCode: failReason,
                                notes: failNotes.trim(),
                              });
                              setFailNotes('');
                              setShowFailedForm(false);
                              await onRefresh('Physical failed attempt recorded.');
                            } catch (err) {
                              onError(err instanceof Error ? err.message : 'Could not record attempt.');
                            } finally {
                              setBusy(false);
                            }
                          }}
                          className="space-y-2.5 rounded-lg border border-amber-200 bg-amber-50/50 p-3.5"
                        >
                          <select
                            value={failReason}
                            onChange={(e) => setFailReason(e.target.value)}
                            className="min-h-[44px] w-full rounded-md border border-slate-300 bg-white px-3 text-sm"
                          >
                            <option value="RECIPIENT_UNAVAILABLE">Recipient unavailable</option>
                            <option value="ADDRESS_UNREACHABLE">Address unreachable</option>
                            <option value="CODE_NOT_AVAILABLE">Code not available</option>
                            <option value="ACCESS_DENIED">Building access denied</option>
                          </select>
                          <input
                            value={failNotes}
                            onChange={(e) => setFailNotes(e.target.value)}
                            placeholder="Brief note (min 3 characters)"
                            className="min-h-[44px] w-full rounded-md border border-slate-300 bg-white px-3 text-sm"
                          />
                          <button
                            type="submit"
                            disabled={busy || failNotes.trim().length < 3}
                            className="min-h-[44px] w-full rounded-md bg-amber-700 text-sm font-semibold text-white disabled:opacity-50"
                          >
                            Submit failed attempt
                          </button>
                        </form>
                      )}

                      {showReturnForm && (
                        <form
                          onSubmit={async (e) => {
                            e.preventDefault();
                            if (guardOffline()) return;
                            setBusy(true);
                            try {
                              await api.recordReturnEvidence(currentDelivery.id, returnReason.trim());
                              setReturnReason('');
                              setShowReturnForm(false);
                              await onRefresh('Return recorded as evidence only (pending ADR-011).');
                            } catch (err) {
                              onError(err instanceof Error ? err.message : 'Could not record return.');
                            } finally {
                              setBusy(false);
                            }
                          }}
                          className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50 p-3.5"
                        >
                          <div className="flex items-start gap-2 text-xs text-slate-600">
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                            <span>Evidence only until Saa9vi ADR-011 defines the commercial return workflow.</span>
                          </div>
                          <input
                            value={returnReason}
                            onChange={(e) => setReturnReason(e.target.value)}
                            placeholder="Hub return handover note (min 5 chars)"
                            className="min-h-[44px] w-full rounded-md border border-slate-300 bg-white px-3 text-sm"
                          />
                          <button
                            type="submit"
                            disabled={busy || returnReason.trim().length < 5}
                            className="min-h-[44px] w-full rounded-md bg-slate-800 text-sm font-semibold text-white disabled:opacity-50"
                          >
                            Submit return evidence
                          </button>
                        </form>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Right column on desktop: mock navigation view */}
            <div className="lg:col-span-5 space-y-4">
              <CoverageMapAdapter
                zones={data.zones}
                deliveries={activeDeliveries}
                drivers={driver ? [driver] : []}
                presence={presence ? [presence] : []}
                selectedDeliveryId={currentDelivery?.id}
                compact
              />
              <button
                type="button"
                onClick={() => onRefresh('Refreshed rider assignments.')}
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Refresh dispatch state
              </button>
            </div>
          </div>
        )}

        {/* Offers tab */}
        {tab === 'offers' && (
          <div className="mt-5 space-y-3">
            {pendingOffers.length === 0 ? (
              <div className="rounded-xl border border-slate-200 bg-white p-8 text-center">
                <p className="text-sm font-semibold text-slate-900">No pending delivery offers</p>
                <p className="mt-1 text-xs text-slate-500">
                  Stay Available to receive local offers matching your zone and approval status.
                </p>
              </div>
            ) : (
              pendingOffers.map((off) => {
                const offerZone = zoneMap.get(off.zoneId);
                const countdown = formatCountdown(off.expiresAt, nowMs);
                const expired = countdown === 'Expired';
                return (
                  <div key={off.id} className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <p className="text-base font-bold text-slate-900">
                          {offerZone ? `${offerZone.name} delivery offer` : 'Local delivery offer'}
                        </p>
                        <p className="mt-0.5 text-xs text-slate-600">
                          {offerZone ? `Zone ${offerZone.code} · ≤${offerZone.localDistanceCapKm} km local cap · ` : ''}
                          Buyer details stay hidden until accepted.
                        </p>
                        <p className="mt-1 font-mono text-[11px] text-slate-400">
                          Ref {off.id} · Expires {formatLocalTime(off.expiresAt)}
                        </p>
                      </div>
                      <span
                        className={`rounded-md border px-2.5 py-1 font-mono text-xs font-semibold tabular-nums whitespace-nowrap ${
                          expired
                            ? 'border-red-200 bg-red-50 text-red-700'
                            : 'border-amber-200 bg-amber-50 text-amber-800'
                        }`}
                      >
                        {countdown}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleRespondOffer(off.id, 'DECLINE')}
                        className="min-h-[48px] rounded-lg border border-slate-300 bg-white text-sm font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        Decline
                      </button>
                      <button
                        type="button"
                        disabled={busy || expired}
                        onClick={() => handleRespondOffer(off.id, 'ACCEPT')}
                        className="min-h-[48px] rounded-lg bg-[#0F4C5C] text-sm font-semibold text-white hover:bg-[#0B3A47] disabled:bg-slate-200 disabled:text-slate-500"
                      >
                        Accept offer
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* History tab */}
        {tab === 'history' && (
          <div className="mt-5 rounded-xl border border-slate-200 bg-white divide-y divide-slate-100">
            {pastDeliveries.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">No completed deliveries yet.</div>
            ) : (
              pastDeliveries.map((d) => (
                <div key={d.id} className="flex items-center justify-between gap-3 px-5 py-4">
                  <div>
                    <p className="font-mono text-xs font-medium text-slate-900">{d.dispatchRequestId}</p>
                    <p className="mt-0.5 text-xs text-slate-500">
                      {formatLocalTime(d.updatedAt)} · Pincode {d.drop.pincode}
                    </p>
                  </div>
                  <span className={`text-xs ${stateTextClass(d.state)}`}>{STATE_LABELS[d.state]}</span>
                </div>
              ))
            )}
          </div>
        )}
      </main>

      {/* Mobile bottom tab bar (64px fixed height — compact & thumb-reachable) */}
      <nav
        className="fixed bottom-0 left-0 right-0 z-40 grid h-16 grid-cols-3 border-t border-slate-200 bg-white/95 backdrop-blur-md lg:hidden"
        aria-label="Rider navigation"
      >
        <button
          type="button"
          onClick={() => setTab('active')}
          className={`flex flex-col items-center justify-center gap-0.5 ${
            tab === 'active' ? 'text-[#0F4C5C]' : 'text-slate-500'
          }`}
        >
          <MapPin className="h-5 w-5" />
          <span className="text-[11px] font-medium">Active</span>
        </button>
        <button
          type="button"
          onClick={() => setTab('offers')}
          className={`flex flex-col items-center justify-center gap-0.5 ${
            tab === 'offers' ? 'text-[#0F4C5C]' : 'text-slate-500'
          }`}
        >
          <Inbox className="h-5 w-5" />
          <span className="text-[11px] font-medium">Offers ({pendingOffers.length})</span>
        </button>
        <button
          type="button"
          onClick={() => setTab('history')}
          className={`flex flex-col items-center justify-center gap-0.5 ${
            tab === 'history' ? 'text-[#0F4C5C]' : 'text-slate-500'
          }`}
        >
          <PackageCheck className="h-5 w-5" />
          <span className="text-[11px] font-medium">Done</span>
        </button>
      </nav>
    </div>
  );
}
