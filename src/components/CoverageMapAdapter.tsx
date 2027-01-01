import React from 'react';
import type { Driver, DriverPresence, OperationalZone, ScopedDeliveryDTO } from '../../shared/types.ts';

interface CoverageMapAdapterProps {
  zones: OperationalZone[];
  deliveries: ScopedDeliveryDTO[];
  drivers: Driver[];
  presence: DriverPresence[];
  selectedDeliveryId?: string | null;
  onSelectDelivery?: (id: string) => void;
  compact?: boolean;
}

/**
 * Replaceable map adapter placeholder.
 * No third-party map vendor (e.g. Google Maps) or live GPS feed is configured.
 * Renders an honest schematic coverage view over operational zones and 7 km local delivery rings.
 */
export function CoverageMapAdapter({
  zones,
  deliveries,
  drivers,
  presence,
  selectedDeliveryId,
  onSelectDelivery,
  compact = false,
}: CoverageMapAdapterProps) {
  const heightClass = compact ? 'h-56' : 'h-72';

  // Arrange visible zones cleanly across normalized schematic canvas
  const zonePositions = zones.map((zone, idx) => {
    const count = Math.max(zones.length, 1);
    const cx = count === 1 ? 300 : count === 2 ? (idx === 0 ? 185 : 415) : 135 + idx * 165;
    const cy = 128;
    return { zone, cx, cy };
  });

  const presenceMap = new Map(presence.map((p) => [p.driverId, p]));

  return (
    <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">
            {compact ? 'Delivery Area Preview' : 'Operational Coverage View'}
          </h3>
          <p className="text-xs text-slate-500">
            {compact
              ? 'Simulated schematic view · No live GPS configured'
              : 'Mock map adapter · No live GPS or external map vendor configured'}
          </p>
        </div>
        {!compact && (
          <div className="flex items-center gap-3 text-xs text-slate-600 tabular-nums">
            <span>{zones.length} zone{zones.length === 1 ? '' : 's'}</span>
            <span aria-hidden="true">·</span>
            <span>7 km local cap</span>
            <span aria-hidden="true">·</span>
            <span>{presence.filter((p) => p.availability === 'AVAILABLE').length} available</span>
          </div>
        )}
      </div>

      <div className={`relative w-full overflow-hidden bg-[#F1F4F7] ${heightClass}`}>
        <svg viewBox="0 0 600 260" className="h-full w-full" role="img" aria-label="Mock operational zone coverage schematic">
          <defs>
            <pattern id="grid-lines" width="30" height="30" patternUnits="userSpaceOnUse">
              <path d="M 30 0 L 0 0 0 30" fill="none" stroke="#DCE3EA" strokeWidth="0.8" />
            </pattern>
          </defs>
          <rect width="600" height="260" fill="url(#grid-lines)" />

          {/* Subtle arterial schematic lines */}
          <path d="M 0 130 Q 190 95, 320 132 T 600 118" fill="none" stroke="#CBD5E1" strokeWidth="2" />
          <path d="M 220 0 L 245 260" fill="none" stroke="#CBD5E1" strokeWidth="1.5" strokeDasharray="4 4" />
          <path d="M 400 0 L 385 260" fill="none" stroke="#CBD5E1" strokeWidth="1.5" strokeDasharray="4 4" />

          {zonePositions.map(({ zone, cx, cy }) => {
            const zoneDeliveries = deliveries.filter(
              (d) =>
                d.operationalZoneId === zone.id &&
                !['DELIVERED', 'CANCELLED', 'FAILED', 'RETURNED'].includes(d.state)
            );
            const zoneDrivers = drivers.filter((d) => d.zoneIds.includes(zone.id));

            return (
              <g key={zone.id}>
                <circle
                  cx={cx}
                  cy={cy}
                  r={zone.enabled ? 68 : 60}
                  fill={zone.enabled ? 'rgba(15, 76, 92, 0.08)' : 'rgba(148, 163, 184, 0.14)'}
                  stroke={zone.enabled ? '#0F4C5C' : '#94A3B8'}
                  strokeWidth="1.25"
                  strokeDasharray={zone.enabled ? 'none' : '5 4'}
                />
                <text x={cx} y={cy - 78} textAnchor="middle" className="fill-slate-800 text-[11px] font-semibold">
                  {zone.name}
                </text>
                <text x={cx} y={cy + 88} textAnchor="middle" className="fill-slate-500 text-[9.5px] font-mono">
                  {zone.code} · {zone.pincodes.slice(0, 2).join(', ')}
                  {zone.pincodes.length > 2 ? ` +${zone.pincodes.length - 2}` : ''}
                </text>

                {/* Active deliveries as crisp diamond markers */}
                {zoneDeliveries.slice(0, 6).map((del, dIdx) => {
                  const angle = (dIdx * 65 + 20) * (Math.PI / 180);
                  const dist = 20 + (dIdx % 3) * 14;
                  const dx = cx + Math.cos(angle) * dist;
                  const dy = cy + Math.sin(angle) * dist;
                  const isSelected = del.id === selectedDeliveryId;
                  const fill =
                    del.state === 'ATTEMPT_FAILED' || del.state === 'CANCEL_REQUESTED'
                      ? '#B45309'
                      : '#0F4C5C';
                  return (
                    <g
                      key={del.id}
                      onClick={() => onSelectDelivery?.(del.id)}
                      className={onSelectDelivery ? 'cursor-pointer' : ''}
                    >
                      {isSelected && <circle cx={dx} cy={dy} r="10" fill="none" stroke="#0F172A" strokeWidth="1.5" />}
                      <rect
                        x={dx - 4.5}
                        y={dy - 4.5}
                        width="9"
                        height="9"
                        transform={`rotate(45 ${dx} ${dy})`}
                        fill={fill}
                        stroke="#FFFFFF"
                        strokeWidth="1.5"
                      />
                      <title>{`${del.dispatchRequestId} (${del.state})`}</title>
                    </g>
                  );
                })}

                {/* Approved riders as subtle circle nodes */}
                {zoneDrivers.slice(0, 6).map((drv, rIdx) => {
                  const pr = presenceMap.get(drv.id);
                  const angle = (rIdx * 72 + 180) * (Math.PI / 180);
                  const rx = cx + Math.cos(angle) * 44;
                  const ry = cy + Math.sin(angle) * 44;
                  const fill =
                    drv.verificationState !== 'APPROVED'
                      ? '#94A3B8'
                      : pr?.availability === 'AVAILABLE'
                        ? '#15803D'
                        : pr?.availability === 'BUSY'
                          ? '#0F4C5C'
                          : '#64748B';
                  return (
                    <g key={`${zone.id}-${drv.id}`}>
                      <circle cx={rx} cy={ry} r="4" fill={fill} stroke="#FFFFFF" strokeWidth="1.2" />
                      <title>{`${drv.code} · ${pr?.availability ?? 'OFFLINE'}`}</title>
                    </g>
                  );
                })}
              </g>
            );
          })}
        </svg>
      </div>

      {/* Static legend footer below the SVG so it never overlaps zone labels */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-slate-200 bg-slate-50/70 px-4 py-2 text-[11px] text-slate-600">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-2 w-2 rotate-45 bg-[#0F4C5C]" aria-hidden="true" />
          Active delivery
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-2 w-2 rounded-full bg-emerald-700" aria-hidden="true" />
          Rider (simulated)
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-2.5 w-2.5 rounded-full border border-[#0F4C5C] bg-[#0F4C5C]/10" aria-hidden="true" />
          7 km zone ring
        </span>
      </div>
    </div>
  );
}
