import React, { useEffect, useState, useCallback } from 'react';
import {
  LayoutDashboard,
  Package,
  Map,
  Building2,
  Users,
  ShieldCheck,
  Server,
  Settings,
  AlertTriangle,
  Cable,
  History,
  FileText,
  Menu,
  X,
  RotateCcw,
  LogOut,
} from 'lucide-react';
import { api, setAuthToken, type MetaResponse, type WorkspacePayload } from './lib/api.ts';
import { logOut as firebaseLogOut, signInWithGoogle } from './lib/firebase.ts';
import type { PlatformRole } from '../shared/types.ts';
import { SignInView } from './components/SignInView.tsx';
import { RiderPwaView } from './components/RiderPwaView.tsx';
import { DeliveryDetailDrawer } from './components/DeliveryDetailDrawer.tsx';
import { CommandCentreView } from './components/CommandCentreView.tsx';
import { UserAccessView } from './components/UserAccessView.tsx';
import { ZonesControlView } from './components/ZonesControlView.tsx';
import { PartnerControlView } from './components/PartnerControlView.tsx';
import { InfrastructureView } from './components/InfrastructureView.tsx';
import { SettingsCentreView } from './components/SettingsCentreView.tsx';
import {
  AuditPage,
  DeliveriesPage,
  DriversPage,
  ExceptionsPage,
  GovernancePage,
  IntegrationPage,
} from './components/ConsoleViews.tsx';
import { formatRoleLabel } from './components/format.ts';
import { ConfirmDialog } from './components/ConfirmDialog.tsx';

type NavKey =
  | 'overview'
  | 'users'
  | 'zones'
  | 'partners'
  | 'drivers'
  | 'deliveries'
  | 'exceptions'
  | 'integration'
  | 'infrastructure'
  | 'settings'
  | 'audit'
  | 'governance';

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

export default function App() {
  const [meta, setMeta] = useState<MetaResponse | null>(null);
  const [demoUsers, setDemoUsers] = useState<DemoUserOption[]>([]);
  const [loadingBoot, setLoadingBoot] = useState(true);
  const [signingInId, setSigningInId] = useState<string | null>(null);
  const [googleSigningIn, setGoogleSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [workspace, setWorkspace] = useState<WorkspacePayload | null>(null);
  const [activeNav, setActiveNav] = useState<NavKey>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [selectedDeliveryId, setSelectedDeliveryId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [resetOpen, setResetOpen] = useState(false);

  const showToast = useCallback((kind: 'info' | 'error', text: string) => {
    setToast({ kind, text });
    window.setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 5000);
  }, []);

  useEffect(() => {
    let alive = true;
    api
      .getMeta()
      .then(async (m) => {
        if (!alive) return;
        setMeta(m);
        if (m.demoModeAllowed !== false) {
          const u = await api.listDemoUsers();
          if (!alive) return;
          setDemoUsers(u.users);
        } else {
          setDemoUsers([]);
        }
      })
      .catch((err) => {
        if (!alive) return;
        setAuthError(err instanceof Error ? err.message : 'Unable to reach Driver Platform API.');
      })
      .finally(() => {
        if (alive) setLoadingBoot(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const refreshMeta = useCallback(async () => {
    const nextMeta = await api.getMeta();
    setMeta(nextMeta);
  }, []);

  const refreshWorkspace = useCallback(
    async (message?: string) => {
      const next = await api.getWorkspace();
      setWorkspace(next);
      if (message) showToast('info', message);
    },
    [showToast]
  );

  const handleSignIn = async (userId: string) => {
    setSigningInId(userId);
    setAuthError(null);
    try {
      const session = await api.signInDemo(userId);
      setAuthToken(session.token);
      setSelectedDeliveryId(null);
      setActiveNav('overview');
      await refreshWorkspace(`Signed in as ${session.user.name} (${formatRoleLabel(session.user.role)}).`);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setSigningInId(null);
    }
  };

  const handleGoogleSignIn = async () => {
    setGoogleSigningIn(true);
    setAuthError(null);
    try {
      const cred = await signInWithGoogle();
      const idToken = await cred.user.getIdToken();
      const session = await api.signInFirebase(idToken);
      setAuthToken(session.token);
      setSelectedDeliveryId(null);
      setActiveNav('overview');
      await refreshWorkspace(`Signed in via Google as ${session.user.name}.`);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google sign-in failed.');
    } finally {
      setGoogleSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    try {
      await api.signOut();
      await firebaseLogOut();
    } catch {
      // Ignore signout errors
    }
    setAuthToken(null);
    setWorkspace(null);
    setSelectedDeliveryId(null);
    setMobileMenuOpen(false);
  };

  if (!workspace || !meta) {
    return (
      <SignInView
        users={demoUsers}
        loading={loadingBoot}
        signingInId={signingInId}
        googleSigningIn={googleSigningIn}
        error={authError}
        onSelectUser={handleSignIn}
        onGoogleSignIn={handleGoogleSignIn}
      />
    );
  }

  // Dedicated mobile-first Rider PWA experience for RIDER role
  if (workspace.user.role === 'RIDER') {
    return (
      <>
        <RiderPwaView
          data={workspace}
          onRefresh={refreshWorkspace}
          onError={(msg) => showToast('error', msg)}
          onSignOut={handleSignOut}
          onSwitchUser={handleSignOut}
        />
        {toast && (
          <div
            role="status"
            className={`fixed bottom-20 left-4 right-4 z-50 mx-auto max-w-md rounded-lg border px-4 py-3 text-xs font-medium shadow-lg lg:bottom-6 ${
              toast.kind === 'error'
                ? 'border-red-300 bg-red-50 text-red-900'
                : 'border-slate-200 bg-white text-slate-900'
            }`}
          >
            {toast.text}
          </div>
        )}
      </>
    );
  }

  const isPartner = workspace.user.role === 'PARTNER_ADMIN';
  const isSuper = workspace.user.role === 'SUPER_ADMIN';

  const navItems: Array<{ key: NavKey; label: string; icon: React.ComponentType<{ className?: string }>; visible: boolean }> = [
    { key: 'overview', label: isSuper ? 'Command Centre' : 'Overview', icon: LayoutDashboard, visible: true },
    { key: 'users', label: 'Users & Access', icon: ShieldCheck, visible: isSuper },
    { key: 'zones', label: 'Regions & Zones', icon: Map, visible: true },
    { key: 'partners', label: 'Fleet Partners', icon: Building2, visible: true },
    { key: 'drivers', label: 'Drivers', icon: Users, visible: true },
    { key: 'deliveries', label: 'Deliveries', icon: Package, visible: true },
    { key: 'exceptions', label: 'Exceptions & DLQ', icon: AlertTriangle, visible: !isPartner },
    { key: 'integration', label: 'Integration', icon: Cable, visible: !isPartner },
    { key: 'infrastructure', label: 'Infrastructure', icon: Server, visible: isSuper },
    { key: 'settings', label: 'Settings Centre', icon: Settings, visible: isSuper },
    { key: 'audit', label: 'Audit Trail', icon: History, visible: true },
    { key: 'governance', label: 'Open Gates', icon: FileText, visible: true },
  ];

  const visibleNav = navItems.filter((n) => n.visible);
  const activeNavLabel = visibleNav.find((n) => n.key === activeNav)?.label ?? (isSuper ? 'Command Centre' : 'Overview');
  const selectedDelivery = selectedDeliveryId
    ? workspace.deliveries.find((d) => d.id === selectedDeliveryId) ?? null
    : null;
  const brandPlatformName = meta.branding?.platformName ?? 'Saa9vi Driver Platform';
  const brandControlLabel = meta.branding?.controlCentreLabel ?? 'Platform Control Centre';
  const showDemoBanner = meta.branding?.showDemoBanner ?? true;

  const sharedPageProps = {
    data: workspace,
    meta,
    onSelectDelivery: setSelectedDeliveryId,
    onRefresh: refreshWorkspace,
    onError: (msg: string) => showToast('error', msg),
  };

  return (
    <div className="flex min-h-screen bg-[#F6F7F9] text-slate-900">
      {/* Desktop Sidebar */}
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-r border-slate-200 bg-white lg:flex">
        <div className="flex h-16 shrink-0 flex-col justify-center border-b border-slate-200 px-5">
          <span className="text-sm font-bold tracking-tight text-slate-900 whitespace-nowrap font-[var(--font-display)] truncate">
            {isSuper ? brandControlLabel : brandPlatformName}
          </span>
          {isSuper && <span className="text-[10px] text-slate-500 truncate">{brandPlatformName}</span>}
        </div>

        <nav className="flex-1 overflow-y-auto space-y-0.5 px-3 py-4" aria-label="Operations navigation">
          {visibleNav.map((item) => {
            const Icon = item.icon;
            const active = activeNav === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => setActiveNav(item.key)}
                className={`flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-[#EDF4F6] text-[#0F4C5C]'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="border-t border-slate-200 p-4 space-y-3 text-xs">
          <div>
            <p className="font-semibold text-slate-900 truncate">{workspace.user.name}</p>
            <p className="text-slate-500">{formatRoleLabel(workspace.user.role)}</p>
          </div>
          <div className="flex flex-col gap-1.5">
            {isSuper && (
              <button
                type="button"
                onClick={() => setResetOpen(true)}
                className="inline-flex items-center gap-1.5 text-left text-slate-500 hover:text-slate-900"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reset demo seed data
              </button>
            )}
            <button
              type="button"
              onClick={handleSignOut}
              className="inline-flex items-center gap-1.5 text-left text-slate-600 hover:text-slate-900"
            >
              <LogOut className="h-3.5 w-3.5" />
              Switch role / sign out
            </button>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div className="w-64 bg-white border-r border-slate-200 flex flex-col shadow-xl">
            <div className="flex h-16 items-center justify-between border-b border-slate-200 px-4">
              <span className="text-sm font-bold text-slate-900">Saa9vi Driver Platform</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1 text-slate-500"
                aria-label="Close menu"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav className="flex-1 space-y-0.5 p-3">
              {visibleNav.map((item) => {
                const Icon = item.icon;
                const active = activeNav === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => {
                      setActiveNav(item.key);
                      setMobileMenuOpen(false);
                    }}
                    className={`flex w-full items-center gap-2.5 rounded-md px-3 py-2.5 text-left text-sm font-medium ${
                      active ? 'bg-[#EDF4F6] text-[#0F4C5C]' : 'text-slate-600'
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="border-t border-slate-200 p-4">
              <button
                type="button"
                onClick={handleSignOut}
                className="inline-flex items-center gap-2 text-xs font-medium text-slate-700"
              >
                <LogOut className="h-4 w-4" />
                Switch role / sign out
              </button>
            </div>
          </div>
          <div className="flex-1 bg-slate-900/30" onClick={() => setMobileMenuOpen(false)} />
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-16 items-center justify-between gap-4 border-b border-slate-200 bg-white px-4 sm:px-6 lg:px-8">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="rounded p-1.5 text-slate-600 hover:bg-slate-100 lg:hidden"
              aria-label="Open navigation menu"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0 truncate">
              <span className="text-slate-400 hidden sm:inline">
                {isSuper ? brandControlLabel : 'Operations'}
              </span>
              <span className="text-slate-300 hidden sm:inline">/</span>
              <span className="font-semibold text-slate-900 truncate">{activeNavLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-4 text-xs shrink-0">
            {showDemoBanner && (
              <span className="hidden sm:inline text-slate-500 whitespace-nowrap">
                Demo Mode · Live integration disabled
              </span>
            )}
            <button
              type="button"
              onClick={handleSignOut}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              {formatRoleLabel(workspace.user.role)} · Switch
            </button>
          </div>
        </header>

        <main className="flex-1 px-4 py-6 sm:px-6 lg:px-8">
          <div className="mx-auto max-w-6xl">
            {activeNav === 'overview' && (
              <CommandCentreView
                data={workspace}
                onNavigate={(nav) => {
                  const target = nav as NavKey;
                  if (visibleNav.some((n) => n.key === target)) setActiveNav(target);
                }}
                onRefresh={refreshWorkspace}
                onError={(msg) => showToast('error', msg)}
              />
            )}
            {activeNav === 'users' && isSuper && (
              <UserAccessView
                data={workspace}
                onRefresh={refreshWorkspace}
                onError={(msg) => showToast('error', msg)}
              />
            )}
            {activeNav === 'deliveries' && <DeliveriesPage {...sharedPageProps} />}
            {activeNav === 'zones' && (
              <ZonesControlView
                data={workspace}
                onSelectDelivery={setSelectedDeliveryId}
                onRefresh={refreshWorkspace}
                onError={(msg) => showToast('error', msg)}
              />
            )}
            {activeNav === 'partners' && (
              <PartnerControlView
                data={workspace}
                onRefresh={refreshWorkspace}
                onError={(msg) => showToast('error', msg)}
              />
            )}
            {activeNav === 'drivers' && <DriversPage {...sharedPageProps} />}
            {activeNav === 'exceptions' && !isPartner && <ExceptionsPage {...sharedPageProps} />}
            {activeNav === 'integration' && !isPartner && <IntegrationPage {...sharedPageProps} />}
            {activeNav === 'infrastructure' && isSuper && (
              <InfrastructureView onError={(msg) => showToast('error', msg)} />
            )}
            {activeNav === 'settings' && isSuper && (
              <SettingsCentreView
                meta={meta}
                onBrandingChanged={refreshMeta}
                onRefresh={refreshWorkspace}
                onError={(msg) => showToast('error', msg)}
              />
            )}
            {activeNav === 'audit' && <AuditPage {...sharedPageProps} />}
            {activeNav === 'governance' && <GovernancePage {...sharedPageProps} />}
          </div>
        </main>
      </div>

      {/* Delivery Detail Drawer */}
      <DeliveryDetailDrawer
        delivery={selectedDelivery}
        user={workspace.user}
        zones={workspace.zones}
        drivers={workspace.drivers}
        attempts={workspace.attempts}
        evidence={workspace.evidence}
        onClose={() => setSelectedDeliveryId(null)}
        onChanged={async (msg) => {
          await refreshWorkspace(msg);
        }}
        onError={(msg) => showToast('error', msg)}
      />

      {/* Reset Demo Seed Confirmation */}
      <ConfirmDialog
        open={resetOpen}
        title="Reset demo seed data"
        description="Restores all fictional zones, partners, drivers, deliveries, audit entries, and outbox queues to their initial seed state."
        confirmLabel="Reset data"
        destructive
        onCancel={() => setResetOpen(false)}
        onConfirm={async () => {
          try {
            await api.resetDemo();
            setSelectedDeliveryId(null);
            await refreshWorkspace('Demo dataset reset to initial seed state.');
          } catch (err) {
            showToast('error', err instanceof Error ? err.message : 'Reset failed.');
          } finally {
            setResetOpen(false);
          }
        }}
      />

      {/* Status Toast */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 max-w-md rounded-lg border px-4 py-3 text-xs font-medium shadow-lg ${
            toast.kind === 'error'
              ? 'border-red-300 bg-red-50 text-red-900'
              : 'border-slate-200 bg-white text-slate-900'
          }`}
        >
          {toast.text}
        </div>
      )}
    </div>
  );
}
