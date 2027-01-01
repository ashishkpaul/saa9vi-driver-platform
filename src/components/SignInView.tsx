import React from 'react';
import { ArrowRight, ShieldCheck } from 'lucide-react';
import type { PlatformRole } from '../../shared/types.ts';
import { formatRoleLabel } from './format.ts';

interface DemoUserOption {
  id: string;
  name: string;
  email: string;
  role: PlatformRole;
  active: boolean;
  assignedZoneIds: string[];
  partnerId: string | null;
  driverId: string | null;
  canOverride: boolean;
}

interface SignInViewProps {
  users: DemoUserOption[];
  loading: boolean;
  signingInId: string | null;
  googleSigningIn?: boolean;
  error: string | null;
  onSelectUser: (userId: string) => void;
  onGoogleSignIn?: () => void;
}

function scopeSummary(u: DemoUserOption): string {
  if (u.role === 'SUPER_ADMIN') return 'All regions & operational zones · Override permitted';
  if (u.role === 'REGIONAL_ADMIN') return 'Assigned region: Bengaluru Metro (Central & East zones)';
  if (u.role === 'ZONE_ADMIN') return 'Assigned zone: Bengaluru Central (OPZ-BLR-CTR) only';
  if (u.role === 'PARTNER_ADMIN') return 'Own organisation: Veloce Local Logistics (Demo) only';
  if (u.driverId === 'drv_arjun') {
    return 'Direct local hub (no partner assigned — excluded from new offers per DEC-107) · Own deliveries';
  }
  return 'Veloce fleet rider · Own offers & assigned deliveries';
}

export function SignInView({
  users,
  loading,
  signingInId,
  googleSigningIn = false,
  error,
  onSelectUser,
  onGoogleSignIn,
}: SignInViewProps) {
  return (
    <div className="min-h-screen bg-[#F6F7F9] text-slate-900">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-1 px-4 py-3.5 sm:px-6 sm:py-4">
          <span className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap sm:text-lg font-[var(--font-display)]">
            Saa9vi Driver Platform
          </span>
          <span className="text-xs font-medium text-slate-500">
            <span className="sm:hidden">Demo Mode · Live disabled</span>
            <span className="hidden sm:inline">Demo / Mock Mode · Live Integration Disabled</span>
          </span>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-12 lg:py-16">
        <div className="grid grid-cols-1 gap-10 lg:grid-cols-12 items-start">
          {/* Left editorial introduction */}
          <div className="lg:col-span-5 space-y-6">
            <p className="text-xs font-semibold tracking-wide text-[#0F4C5C]">
              Local-Delivery Operations Console
            </p>
            <h1 className="text-3xl font-bold leading-tight tracking-tight text-slate-900 sm:text-4xl">
              Independent facts-only local delivery operations.
            </h1>
            <p className="text-sm leading-relaxed text-slate-600">
              Select a fictional demo account to inspect role-scoped operations, zone isolation, fleet partner
              access, and the mobile-first Rider PWA. All server-side API checks enforce role, zone, partner,
              and delivery ownership independently of the interface.
            </p>

            <div className="border-t border-slate-200 pt-6 space-y-3 text-xs leading-relaxed text-slate-600">
              <div className="flex items-start gap-2.5">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#0F4C5C]" />
                <p>
                  <strong className="font-semibold text-slate-800">Ownership boundary:</strong> No Vendure
                  database, Admin API, buyer JWTs, payments, fees, payouts, or buyer notifications exist in this
                  platform.
                </p>
              </div>
              <p className="text-slate-500">
                Session tokens are held strictly in browser memory. Pending Stage 0 contracts and governance
                gates (ADR-017 cancellation amendment, ADR-011 returns, Legal retention rules) remain visibly
                marked as pending.
              </p>
            </div>
          </div>

          {/* Right role selector */}
          <div className="lg:col-span-7">
            <div className="rounded-lg border border-slate-200 bg-white">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-6 py-4">
                <div>
                  <h2 className="text-base font-semibold text-slate-900">Sign in to operations console</h2>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Use verified Google sign-in or select a fictional demo role below
                  </p>
                </div>
                {onGoogleSignIn && (
                  <button
                    type="button"
                    onClick={onGoogleSignIn}
                    disabled={googleSigningIn || signingInId !== null}
                    className="inline-flex items-center gap-2 rounded-md border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap shrink-0"
                  >
                    {googleSigningIn ? 'Signing in...' : 'Sign in with Google'}
                  </button>
                )}
              </div>

              {error && (
                <div className="border-b border-red-200 bg-red-50 px-6 py-3 text-xs font-medium text-red-800">
                  {error}
                </div>
              )}

              {loading ? (
                <div className="divide-y divide-slate-100">
                  {[1, 2, 3, 4].map((i) => (
                    <div key={i} className="px-6 py-4">
                      <div className="h-4 w-40 animate-pulse rounded bg-slate-200" />
                      <div className="mt-2 h-3 w-64 animate-pulse rounded bg-slate-100" />
                    </div>
                  ))}
                </div>
              ) : users.length === 0 ? (
                <div className="px-6 py-8 text-center text-xs text-slate-500">
                  No demo accounts are currently loaded in PostgreSQL. Seed the development database with{' '}
                  <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-700">
                    npm run db:import-json -- --seed --apply
                  </code>{' '}
                  to preview all roles.
                </div>
              ) : (
                <ul className="divide-y divide-slate-200">
                  {users.map((u) => {
                    const isBusy = signingInId === u.id;
                    return (
                      <li key={u.id}>
                        <button
                          type="button"
                          onClick={() => onSelectUser(u.id)}
                          disabled={signingInId !== null || googleSigningIn}
                          className="group flex w-full items-center justify-between gap-4 px-6 py-4 text-left transition-colors hover:bg-slate-50 focus-visible:bg-slate-50 focus-visible:outline-none disabled:opacity-60"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                              <span className="text-sm font-semibold text-slate-900">{u.name}</span>
                              <span className="text-slate-300" aria-hidden="true">·</span>
                              <span className="text-xs font-medium text-[#0F4C5C]">{formatRoleLabel(u.role)}</span>
                            </div>
                            <p className="mt-1 text-xs text-slate-600">{scopeSummary(u)}</p>
                            <p className="mt-0.5 font-mono text-[11px] text-slate-400">{u.email}</p>
                          </div>
                          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 group-hover:text-[#0F4C5C] whitespace-nowrap shrink-0">
                            {isBusy ? 'Signing in...' : 'Enter'}
                            <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
