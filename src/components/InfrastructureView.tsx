import React, { useEffect, useState } from 'react';
import { Server, Database, HardDrive, Cable, Map, ShieldCheck, Activity } from 'lucide-react';
import type { InfrastructureStatusReport } from '../../server/infra/ports.ts';
import { api } from '../lib/api.ts';
import { formatLocalTime } from './format.ts';

interface InfrastructureViewProps {
  onError: (msg: string) => void;
}

const COMPONENT_ICONS = {
  DATABASE: Database,
  AUTH: ShieldCheck,
  WORKER: Activity,
  PRESENCE_CACHE: Server,
  EVIDENCE_STORAGE: HardDrive,
  INTEGRATION_CONTRACT: Cable,
  MAP_PROVIDER: Map,
};

export function InfrastructureView({ onError }: InfrastructureViewProps) {
  const [report, setReport] = useState<InfrastructureStatusReport | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    api
      .getInfrastructureStatus()
      .then((res) => {
        if (alive) setReport(res);
      })
      .catch((err) => {
        if (alive) onError(err instanceof Error ? err.message : 'Unable to load infrastructure status.');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [onError]);

  if (loading && !report) {
    return <div className="h-48 animate-pulse rounded-lg border border-slate-200 bg-white" />;
  }

  if (!report) return null;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold tracking-tight text-slate-900 font-[var(--font-display)]">
          Infrastructure Adapters
        </h1>
        <p className="mt-1 text-xs text-slate-500">
          Environment: <span className="font-mono font-semibold text-slate-800">{report.environment}</span>
          <span aria-hidden="true"> · </span>
          Checked {formatLocalTime(report.checkedAt)}
          <span aria-hidden="true"> · </span>
          Production adapters are never reported active until configured, approved, and verified.
        </p>
      </div>

      {/* Adapter Matrix */}
      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-900">Active vs. target production adapters</h2>
          <p className="text-xs text-slate-500">
            Reference PostgreSQL migration file: <span className="font-mono text-slate-700">{report.migrationPath}</span>
          </p>
        </div>
        <div className="divide-y divide-slate-100">
          {report.components.map((item) => {
            const Icon = COMPONENT_ICONS[item.component];
            return (
              <div key={item.component} className="grid grid-cols-1 gap-3 p-4 lg:grid-cols-12 lg:items-start">
                <div className="flex items-start gap-2.5 lg:col-span-4">
                  <Icon className="mt-0.5 h-4 w-4 shrink-0 text-[#0F4C5C]" />
                  <div>
                    <p className="text-xs font-semibold text-slate-900">{item.label}</p>
                    <p className="mt-0.5 font-mono text-[10px] text-slate-500">{item.configuredEnvVar}</p>
                  </div>
                </div>
                <div className="text-xs lg:col-span-3">
                  <p className="text-slate-500">Active now</p>
                  <p className="font-medium text-slate-900">{item.activeAdapter}</p>
                  <p className="mt-1 text-[11px] text-slate-500">Target: {item.targetProductionTech}</p>
                </div>
                <div className="text-xs lg:col-span-2">
                  <p className="text-slate-500">Status</p>
                  <p
                    className={`font-semibold ${
                      item.liveActive
                        ? 'text-emerald-700'
                        : item.status === 'DEMO_ACTIVE'
                          ? 'text-[#0F4C5C]'
                          : 'text-amber-700'
                    }`}
                  >
                    {item.liveActive
                      ? 'Live active'
                      : item.component === 'WORKER' && item.status === 'MIGRATED'
                        ? 'Idle (no heartbeat)'
                        : item.status.replaceAll('_', ' ')}
                  </p>
                  <p className="mt-0.5 text-[11px] text-slate-500">
                    Env present: {item.envPresent ? 'Yes' : 'No'}
                  </p>
                </div>
                <p className="text-xs leading-relaxed text-slate-600 lg:col-span-3">{item.notes}</p>
              </div>
            );
          })}
        </div>
      </div>

      {/* Proposed Dependencies */}
      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-900">Proposed production dependencies (not installed)</h2>
          <p className="text-xs text-slate-500">
            Held back from package.json until infrastructure cost, backup, and vendor-lock-in decisions are approved.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-2.5">Package</th>
                <th className="px-4 py-2.5">Purpose</th>
                <th className="px-4 py-2.5">Decision / cost note</th>
                <th className="px-4 py-2.5">Gate</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {report.proposedDependencies.map((dep) => (
                <tr key={dep.packageName}>
                  <td className="px-4 py-3 font-mono font-medium text-slate-900">{dep.packageName}</td>
                  <td className="px-4 py-3 text-slate-700">{dep.purpose}</td>
                  <td className="px-4 py-3 text-slate-600">{dep.costOrLockInNote}</td>
                  <td className="px-4 py-3 font-medium text-amber-700 whitespace-nowrap">Requires owner approval</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
