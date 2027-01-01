import React, { useEffect, useRef, useState } from 'react';
import { X, ShieldAlert, KeyRound, Copy, Check } from 'lucide-react';
import type {
  DeliveryAttempt,
  DeliveryEvidence,
  Driver,
  OperationalZone,
  PlatformUser,
  ScopedDeliveryDTO,
} from '../../shared/types.ts';
import { STATE_LABELS } from '../../shared/stateMachine.ts';
import {
  copyToClipboard,
  formatLocalTime,
  isTerminalDeliveryState,
  stateTextClass,
} from './format.ts';
import { api } from '../lib/api.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';

interface DeliveryDetailDrawerProps {
  delivery: ScopedDeliveryDTO | null;
  user: PlatformUser;
  zones: OperationalZone[];
  drivers: Driver[];
  attempts: DeliveryAttempt[];
  evidence: DeliveryEvidence[];
  onClose: () => void;
  onChanged: (message: string) => Promise<void>;
  onError: (message: string) => void;
}

export function DeliveryDetailDrawer({
  delivery,
  user,
  zones,
  drivers,
  attempts,
  evidence,
  onClose,
  onChanged,
  onError,
}: DeliveryDetailDrawerProps) {
  const [busy, setBusy] = useState(false);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [overrideAction, setOverrideAction] = useState<'FORCE_DROPOFF_OVERRIDE' | 'REASSIGN_RIDER'>('FORCE_DROPOFF_OVERRIDE');
  const [overrideDriverId, setOverrideDriverId] = useState('');
  const [cancelDialog, setCancelDialog] = useState<'ACKNOWLEDGE_CANCEL' | 'REFUSE_CANCEL' | 'SIM_CANCEL' | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!delivery) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (overrideOpen && !busy) {
        setOverrideOpen(false);
        return;
      }
      if (!cancelDialog && !busy) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [delivery, overrideOpen, cancelDialog, busy, onClose]);

  if (!delivery) return null;

  const handleCopy = async (key: string, value: string) => {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1600);
    }
  };

  const zone = zones.find((z) => z.id === delivery.operationalZoneId);
  const assignedDriver = drivers.find((d) => d.id === delivery.assignedDriverId);
  const delAttempts = attempts.filter((a) => a.deliveryId === delivery.id);
  const delEvidence = evidence.filter((e) => e.deliveryId === delivery.id);

  const isOps = user.role === 'SUPER_ADMIN' || user.role === 'REGIONAL_ADMIN' || user.role === 'ZONE_ADMIN';
  const isSuper = user.role === 'SUPER_ADMIN';
  const isTerminal = isTerminalDeliveryState(delivery.state);
  const canDispatch = isOps && (delivery.state === 'QUEUED' || delivery.state === 'ASSIGNING');
  const canSimVerifier = isSuper && (delivery.state === 'PICKED_UP' || delivery.state === 'OUT_FOR_DELIVERY');
  const canSimCancelOrOverride = isSuper && !isTerminal;

  const runAction = async (fn: () => Promise<unknown>, successMsg: string) => {
    setBusy(true);
    try {
      await fn();
      await onChanged(successMsg);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Action failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-slate-900/30 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (!busy && e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-full w-full max-w-2xl flex-col border-l border-slate-200 bg-white shadow-xl">
        {/* Drawer header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-6 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 text-xs text-slate-500 font-mono">
              <span>{delivery.id}</span>
              <span aria-hidden="true">/</span>
              <span>{delivery.dispatchRequestId}</span>
              <button
                type="button"
                onClick={() => handleCopy('dispatch', delivery.dispatchRequestId)}
                className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] font-sans text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                title="Copy dispatch request ID"
                aria-label="Copy dispatch request ID"
              >
                {copiedKey === 'dispatch' ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
              </button>
            </div>
            <h2 className={`mt-1 text-lg font-semibold ${stateTextClass(delivery.state)}`}>
              {STATE_LABELS[delivery.state]}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              {zone ? `${zone.name} (${zone.code})` : delivery.operationalZoneId} ·{' '}
              <span className="font-mono tabular-nums">{delivery.distanceKm} km</span> · Cursor{' '}
              <span className="font-mono tabular-nums">#{delivery.lifecycleCursor}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            aria-label="Close delivery drawer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
          {/* Quick status / policy notices */}
          {delivery.state === 'CANCEL_REQUESTED' && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-900">
              <strong className="font-semibold">Policy pending ADR-017 amendment:</strong> Acknowledgement-first
              cancellation is shown as a proposed workflow, not an accepted Saa9vi rule. Resolve by
              acknowledging or refusing below.
            </div>
          )}
          {delivery.state === 'RETURNED' && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-900">
              <strong className="font-semibold">Evidence only (pending ADR-011):</strong> Physical return is
              terminal here, but does not trigger a Vendure return, stock restoration, or refund decision.
            </div>
          )}
          {delivery.overrideApplied && (
            <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-xs leading-relaxed text-red-900">
              <strong className="font-semibold">Admin override applied:</strong> Recorded with{' '}
              <span className="font-mono">ADMIN_OVERRIDE</span> evidence. This delivery is never
              review-eligible.
            </div>
          )}

          {/* Action bar — real ops controls separated from demo simulators */}
          {(canDispatch || delivery.state === 'CANCEL_REQUESTED' || canSimVerifier || canSimCancelOrOverride) && (
            <div className="space-y-3 border-b border-slate-200 pb-4">
              {(canDispatch || delivery.state === 'CANCEL_REQUESTED' || canSimCancelOrOverride) && (
                <div className="flex flex-wrap items-center gap-2">
                  {canDispatch && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        runAction(
                          () => api.dispatchOffers(delivery.id),
                          `Dispatched offers to eligible riders for ${delivery.id}.`
                        )
                      }
                      className="rounded-md bg-[#0F4C5C] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#0B3A47] whitespace-nowrap shrink-0 disabled:opacity-60"
                    >
                      Dispatch offers
                    </button>
                  )}

                  {delivery.state === 'CANCEL_REQUESTED' && (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setCancelDialog('ACKNOWLEDGE_CANCEL')}
                        className="rounded-md bg-red-700 px-3.5 py-2 text-xs font-medium text-white hover:bg-red-800 whitespace-nowrap shrink-0 disabled:opacity-60"
                      >
                        Acknowledge cancel
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setCancelDialog('REFUSE_CANCEL')}
                        className="rounded-md border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 disabled:opacity-60"
                      >
                        Refuse cancel
                      </button>
                    </>
                  )}

                  {canSimCancelOrOverride && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setOverrideAction(
                          delivery.state === 'OUT_FOR_DELIVERY' || delivery.state === 'ATTEMPT_FAILED'
                            ? 'FORCE_DROPOFF_OVERRIDE'
                            : 'REASSIGN_RIDER'
                        );
                        setOverrideDriverId(drivers.find((d) => d.verificationState === 'APPROVED')?.id ?? '');
                        setOverrideOpen(true);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-red-300 bg-white px-3.5 py-2 text-xs font-medium text-red-700 hover:bg-red-50 whitespace-nowrap shrink-0 disabled:opacity-60"
                    >
                      <ShieldAlert className="h-3.5 w-3.5" />
                      Admin override
                    </button>
                  )}
                </div>
              )}

              {(canSimVerifier || canSimCancelOrOverride) && (
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-dashed border-slate-300 bg-slate-50/70 px-3 py-2">
                  <span className="text-[11px] font-medium text-slate-500 mr-1">Demo simulator:</span>
                  {canSimVerifier && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        runAction(
                          () => api.simSendVerifier(delivery.id),
                          `Simulated Saa9vi Shipping sending verifier generation ${delivery.currentVerifierGeneration + 1}.`
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 disabled:opacity-60"
                    >
                      <KeyRound className="h-3 w-3" />
                      Send next verifier
                    </button>
                  )}
                  {canSimCancelOrOverride && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setCancelDialog('SIM_CANCEL')}
                      className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 disabled:opacity-60"
                    >
                      Saa9vi cancel command
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Counters strip — separate physical attempts vs wrong-code attempts */}
          <div className="grid grid-cols-2 gap-4 border-b border-slate-200 pb-5 sm:grid-cols-4">
            <div>
              <p className="text-xs text-slate-500">Physical attempts</p>
              <p className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                {delivery.physicalAttemptCount} / {delivery.maxDeliveryAttempts}
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Wrong-code attempts</p>
              <p className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                {delivery.wrongCodeAttemptCount} / 5
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Verifier status</p>
              <p
                className={`mt-1 text-sm font-medium ${
                  delivery.verifierStatus === 'VERIFIED'
                    ? 'text-emerald-700'
                    : delivery.verifierStatus === 'EXPIRED' ||
                        delivery.verifierStatus === 'LOCKED' ||
                        delivery.verifierStatus === 'NOT_RECEIVED'
                      ? 'text-amber-700'
                      : 'text-slate-900'
                }`}
              >
                {delivery.verifierStatus.replace(/_/g, ' ')}
              </p>
              <p className="text-[11px] font-mono text-slate-500 tabular-nums">
                Gen {delivery.currentVerifierGeneration}
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Proximity result</p>
              <p className="mt-1 text-xs font-medium text-slate-800">
                {delivery.lastProximityOutcome ? delivery.lastProximityOutcome.replace(/_/g, ' ') : 'Not checked'}
              </p>
            </div>
          </div>

          {/* Pickup & Drop */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <h3 className="text-xs font-semibold text-slate-700">Pickup location</h3>
              <p className="mt-1.5 text-sm font-medium text-slate-900">{delivery.pickup.label}</p>
              <p className="text-xs text-slate-600">{delivery.pickup.addressLine}</p>
              <p className="mt-1 font-mono text-xs text-slate-500">
                {delivery.pickup.pincode} · {delivery.pickup.phone}
              </p>
            </div>
            <div>
              <h3 className="text-xs font-semibold text-slate-700">
                Drop location {delivery.piiMasked ? '(masked)' : ''}
              </h3>
              <p className="mt-1.5 text-sm font-medium text-slate-900">{delivery.drop.label}</p>
              <p className="text-xs text-slate-600">{delivery.drop.addressLine}</p>
              <p className="mt-1 font-mono text-xs text-slate-500">
                {delivery.drop.pincode} · {delivery.drop.phone} · {delivery.drop.coordSource}
              </p>
              <p className="mt-1 text-[11px] text-slate-400">
                Masking (15 min) & 30-day purge proposed — pending Legal confirmation.
              </p>
            </div>
          </div>

          {/* Assignment & Routing Context */}
          <div className="border-t border-slate-200 pt-4 text-xs text-slate-600 space-y-1.5">
            <p>
              <strong className="font-medium text-slate-800">Assigned rider:</strong>{' '}
              {assignedDriver ? (
                <>
                  {assignedDriver.name} ({assignedDriver.code})
                  {!assignedDriver.partnerId && (
                    <span className="ml-1.5 text-[11px] text-amber-700">
                      · No partner assigned (DEC-107)
                    </span>
                  )}
                </>
              ) : (
                'Unassigned'
              )}
            </p>
            <p className="flex flex-wrap items-center gap-1.5">
              <strong className="font-medium text-slate-800">Opaque channelId (routing only):</strong>
              <span className="font-mono text-slate-700">{delivery.channelId}</span>
              <button
                type="button"
                onClick={() => handleCopy('channel', delivery.channelId)}
                className="inline-flex items-center rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                title="Copy channel ID"
                aria-label="Copy channel ID"
              >
                {copiedKey === 'channel' ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
              </button>
            </p>
            <p className="flex flex-wrap items-center gap-1.5">
              <strong className="font-medium text-slate-800">Saa9vi fulfillment ref:</strong>
              <span className="font-mono text-slate-700">{delivery.saa9viFulfillmentRef}</span>
              <button
                type="button"
                onClick={() => handleCopy('fulfillment', delivery.saa9viFulfillmentRef)}
                className="inline-flex items-center rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                title="Copy fulfillment reference"
                aria-label="Copy fulfillment reference"
              >
                {copiedKey === 'fulfillment' ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
              </button>
            </p>
          </div>

          {/* Timeline */}
          <div className="border-t border-slate-200 pt-5">
            <h3 className="text-sm font-semibold text-slate-900">Lifecycle timeline</h3>
            <ol className="mt-3 divide-y divide-slate-100">
              {delivery.stateHistory.map((step, i) => (
                <li key={`${step.timestamp}-${i}`} className="flex items-start justify-between gap-4 py-2.5 text-xs">
                  <div>
                    <span className={stateTextClass(step.to)}>{STATE_LABELS[step.to]}</span>
                    <span className="mx-1.5 text-slate-300">·</span>
                    <span className="text-slate-600">{step.actorRole}</span>
                    {step.reason && <p className="mt-0.5 text-slate-500">{step.reason}</p>}
                  </div>
                  <span className="font-mono text-[11px] text-slate-400 whitespace-nowrap shrink-0 tabular-nums">
                    {formatLocalTime(step.timestamp)}
                  </span>
                </li>
              ))}
            </ol>
          </div>

          {/* Attempts */}
          {delAttempts.length > 0 && (
            <div className="border-t border-slate-200 pt-5">
              <h3 className="text-sm font-semibold text-slate-900">Physical delivery attempts</h3>
              <ul className="mt-3 divide-y divide-slate-100">
                {delAttempts.map((att) => (
                  <li key={att.id} className="py-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-slate-900">
                        Attempt #{att.attemptNumber} · {att.reasonCode}
                      </span>
                      <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                        {formatLocalTime(att.timestamp)}
                      </span>
                    </div>
                    <p className="mt-0.5 text-slate-600">{att.notes}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Evidence metadata */}
          <div className="border-t border-slate-200 pt-5">
            <h3 className="text-sm font-semibold text-slate-900">Evidence records (S3-compatible metadata)</h3>
            {delEvidence.length === 0 ? (
              <p className="mt-2 text-xs text-slate-500">No evidence records captured yet.</p>
            ) : (
              <ul className="mt-3 divide-y divide-slate-100">
                {delEvidence.map((ev) => (
                  <li key={ev.id} className="py-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-slate-900">
                        {ev.type}{' '}
                        {!ev.reviewEligible && (
                          <span className="text-slate-500 font-normal">· Not review-eligible</span>
                        )}
                      </span>
                      <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                        {formatLocalTime(ev.capturedAt)}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5">
                      <p className="min-w-0 flex-1 font-mono text-[11px] text-slate-500 truncate">
                        {ev.objectKey} · sha256:{ev.contentHashSha256.slice(0, 12)}…
                      </p>
                      <button
                        type="button"
                        onClick={() => handleCopy(`ev-${ev.id}`, ev.objectKey)}
                        className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                        title="Copy evidence object key"
                        aria-label="Copy evidence object key"
                      >
                        {copiedKey === `ev-${ev.id}` ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                      </button>
                    </div>
                    {ev.notes && <p className="mt-0.5 text-slate-600">{ev.notes}</p>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      {/* Cancel decision dialogs */}
      <ConfirmDialog
        open={cancelDialog === 'ACKNOWLEDGE_CANCEL'}
        title="Acknowledge cancellation request"
        description="Moves this delivery from CANCEL_REQUESTED to CANCELLED and queues DELIVERY_CANCELLED_V1. Acknowledgement-first cancellation remains pending formal ADR-017 amendment."
        confirmLabel="Acknowledge cancel"
        requireReason
        destructive
        busy={busy}
        onCancel={() => setCancelDialog(null)}
        onConfirm={async (reason) => {
          await runAction(
            () => api.resolveCancelDecision(delivery.id, 'ACKNOWLEDGE_CANCEL', reason),
            `Acknowledged cancellation for ${delivery.id}.`
          );
          setCancelDialog(null);
        }}
      />

      <ConfirmDialog
        open={cancelDialog === 'REFUSE_CANCEL'}
        title="Refuse cancellation request"
        description="Returns this delivery to ACCEPTED and queues DELIVERY_CANCEL_REFUSED_V1 (baseline candidate contract event; Stage 0 freeze still pending)."
        confirmLabel="Refuse cancel"
        requireReason
        busy={busy}
        onCancel={() => setCancelDialog(null)}
        onConfirm={async (reason) => {
          await runAction(
            () => api.resolveCancelDecision(delivery.id, 'REFUSE_CANCEL', reason),
            `Refused cancellation for ${delivery.id}.`
          );
          setCancelDialog(null);
        }}
      />

      <ConfirmDialog
        open={cancelDialog === 'SIM_CANCEL'}
        title="Simulate Saa9vi Shipping cancel command"
        description="Sends a simulated cancel command from the fake Saa9vi Shipping adapter into the Driver Platform command inbox."
        confirmLabel="Send cancel command"
        requireReason
        busy={busy}
        onCancel={() => setCancelDialog(null)}
        onConfirm={async (reason) => {
          await runAction(
            () => api.simCancelDelivery(delivery.dispatchRequestId, reason),
            `Sent simulated cancel command for ${delivery.dispatchRequestId}.`
          );
          setCancelDialog(null);
        }}
      />

      {/* Admin Override Dialog */}
      {overrideOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (!busy && e.target === e.currentTarget) setOverrideOpen(false);
          }}
        >
          <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-5 shadow-xl space-y-4">
            <div className="flex items-start justify-between gap-2">
              <h3 className="text-base font-semibold text-slate-900">Super Admin Override</h3>
              <button
                type="button"
                disabled={busy}
                onClick={() => setOverrideOpen(false)}
                className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
                aria-label="Close override dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs leading-relaxed text-slate-600">
              Overrides require a mandatory reason and create an immutable audit entry marked{' '}
              <span className="font-mono">ADMIN_OVERRIDE</span>. Override evidence is never review-eligible.
            </p>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Override action</label>
              <select
                value={overrideAction}
                onChange={(e) => setOverrideAction(e.target.value as 'FORCE_DROPOFF_OVERRIDE' | 'REASSIGN_RIDER')}
                className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900"
              >
                {(delivery.state === 'OUT_FOR_DELIVERY' || delivery.state === 'ATTEMPT_FAILED') && (
                  <option value="FORCE_DROPOFF_OVERRIDE">Force verified dropoff override</option>
                )}
                <option value="REASSIGN_RIDER">Reassign to another approved rider</option>
              </select>
            </div>
            {overrideAction === 'REASSIGN_RIDER' && (
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">Target approved rider</label>
                <select
                  value={overrideDriverId}
                  onChange={(e) => setOverrideDriverId(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900"
                >
                  {drivers
                    .filter((d) => d.verificationState === 'APPROVED')
                    .map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name} ({d.code})
                      </option>
                    ))}
                </select>
              </div>
            )}
            <ConfirmOverrideForm
              busy={busy}
              onCancel={() => setOverrideOpen(false)}
              onSubmit={async (reason) => {
                await runAction(
                  () =>
                    api.applyOverride(delivery.id, {
                      action: overrideAction,
                      reason,
                      targetDriverId: overrideAction === 'REASSIGN_RIDER' ? overrideDriverId : undefined,
                    }),
                  `Applied ADMIN_OVERRIDE (${overrideAction}) to ${delivery.id}.`
                );
                setOverrideOpen(false);
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function ConfirmOverrideForm({
  busy,
  onCancel,
  onSubmit,
}: {
  busy: boolean;
  onCancel: () => void;
  onSubmit: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => textareaRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, []);

  const trimmedLen = reason.trim().length;
  const ready = trimmedLen >= 8;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) {
          setErr('Mandatory override reason must be at least 8 characters.');
          return;
        }
        onSubmit(reason.trim());
      }}
      className="space-y-3"
    >
      <div>
        <div className="mb-1 flex items-center justify-between gap-2">
          <label htmlFor="override-reason" className="block text-xs font-medium text-slate-700">
            Mandatory reason
          </label>
          <span className={`font-mono text-[11px] tabular-nums ${ready ? 'text-emerald-700' : 'text-slate-400'}`}>
            {trimmedLen}/8 min
          </span>
        </div>
        <textarea
          ref={textareaRef}
          id="override-reason"
          rows={3}
          value={reason}
          onChange={(e) => {
            setReason(e.target.value);
            if (err) setErr(null);
          }}
          placeholder="Explain operational justification (min 8 chars)"
          className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-[#0F4C5C] focus:outline-none focus:ring-1 focus:ring-[#0F4C5C]"
        />
        {err && <p className="mt-1 text-xs font-medium text-red-700">{err}</p>}
      </div>
      <div className="flex justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={busy}
          className="rounded-md bg-red-700 px-4 py-2 text-sm font-medium text-white hover:bg-red-800 disabled:opacity-60"
        >
          {busy ? 'Applying...' : 'Confirm override'}
        </button>
      </div>
    </form>
  );
}
