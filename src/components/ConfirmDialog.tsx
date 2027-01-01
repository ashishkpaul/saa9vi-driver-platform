import React, { useState, useEffect, useRef } from 'react';
import { X } from 'lucide-react';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  requireReason?: boolean;
  minReasonLength?: number;
  reasonPlaceholder?: string;
  destructive?: boolean;
  onCancel: () => void;
  onConfirm: (reason: string) => void;
  busy?: boolean;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  requireReason = false,
  minReasonLength = 5,
  reasonPlaceholder = 'Enter operational reason (recorded in immutable audit log)',
  destructive = false,
  onCancel,
  onConfirm,
  busy = false,
}: ConfirmDialogProps) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (open) {
      setReason('');
      setError(null);
      if (requireReason) {
        const timer = window.setTimeout(() => textareaRef.current?.focus(), 0);
        return () => window.clearTimeout(timer);
      }
    }
  }, [open, requireReason]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onCancel]);

  if (!open) return null;

  const trimmedLen = reason.trim().length;
  const reasonReady = trimmedLen >= minReasonLength;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (requireReason && reason.trim().length < minReasonLength) {
      setError(`Provide a clear reason (at least ${minReasonLength} characters) for the audit trail.`);
      return;
    }
    onConfirm(reason.trim());
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
      onClick={(e) => {
        if (!busy && e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white shadow-lg">
        <div className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
          <h3 id="confirm-dialog-title" className="text-base font-semibold text-slate-900">
            {title}
          </h3>
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-[#0F4C5C]"
            aria-label="Close dialog"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="space-y-4 px-5 py-4">
          <p className="text-sm leading-relaxed text-slate-600">{description}</p>
          {requireReason && (
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <label htmlFor="confirm-reason" className="block text-xs font-medium text-slate-700">
                  Mandatory reason
                </label>
                <span
                  className={`font-mono text-[11px] tabular-nums ${
                    reasonReady ? 'text-emerald-700' : 'text-slate-400'
                  }`}
                >
                  {trimmedLen}/{minReasonLength} min
                </span>
              </div>
              <textarea
                ref={textareaRef}
                id="confirm-reason"
                rows={3}
                value={reason}
                onChange={(e) => {
                  setReason(e.target.value);
                  if (error) setError(null);
                }}
                placeholder={reasonPlaceholder}
                className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0F4C5C] focus:outline-none focus:ring-1 focus:ring-[#0F4C5C]"
              />
              {error && <p className="mt-1.5 text-xs font-medium text-red-700">{error}</p>}
            </div>
          )}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onCancel}
              disabled={busy}
              className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className={`rounded-md px-4 py-2 text-sm font-medium text-white whitespace-nowrap shrink-0 disabled:opacity-60 ${
                destructive
                  ? 'bg-red-700 hover:bg-red-800'
                  : 'bg-[#0F4C5C] hover:bg-[#0B3A47]'
              }`}
            >
              {busy ? 'Processing...' : confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
