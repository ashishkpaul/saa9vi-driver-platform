import type { DeliveryState, PlatformRole } from '../../shared/types.ts';

export function formatLocalTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatRoleLabel(role: PlatformRole): string {
  switch (role) {
    case 'SUPER_ADMIN':
      return 'Super Admin';
    case 'REGIONAL_ADMIN':
      return 'Regional Admin';
    case 'ZONE_ADMIN':
      return 'Zone Admin';
    case 'PARTNER_ADMIN':
      return 'Fleet Partner Admin';
    case 'RIDER':
      return 'Rider PWA';
  }
}

export function stateTextClass(state: DeliveryState): string {
  switch (state) {
    case 'DELIVERED':
      return 'text-emerald-700 font-medium';
    case 'FAILED':
    case 'CANCELLED':
      return 'text-red-700 font-medium';
    case 'CANCEL_REQUESTED':
    case 'ATTEMPT_FAILED':
    case 'RETURNED':
      return 'text-amber-700 font-medium';
    case 'PICKED_UP':
    case 'OUT_FOR_DELIVERY':
    case 'ACCEPTED':
      return 'text-[#0F4C5C] font-medium';
    default:
      return 'text-slate-600 font-medium';
  }
}

export function verificationTextClass(state: string): string {
  if (state === 'APPROVED') return 'text-emerald-700 font-medium';
  if (state === 'SUSPENDED' || state === 'REJECTED' || state === 'DOCUMENTS_EXPIRED') return 'text-red-700 font-medium';
  return 'text-amber-700 font-medium';
}

export function isTerminalDeliveryState(state: DeliveryState): boolean {
  return state === 'DELIVERED' || state === 'CANCELLED' || state === 'FAILED' || state === 'RETURNED';
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  return false;
}

