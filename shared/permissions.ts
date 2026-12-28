import type { PlatformRole } from './types.ts';

export interface PermissionMatrixEntry {
  key: string;
  domain: string;
  label: string;
  description: string;
  roles: Record<PlatformRole, 'FULL' | 'SCOPED' | 'READ' | 'NONE'>;
}

/**
 * Canonical role-permission matrix for Saa9vi Driver Platform.
 * UI displays this for transparency; actual enforcement lives in server/modules/auth/rbac.ts.
 */
export const ROLE_PERMISSION_MATRIX: readonly PermissionMatrixEntry[] = [
  {
    key: 'platform.command_centre',
    domain: 'Command Centre',
    label: 'Cross-zone operational overview',
    description: 'View KPIs, worker/outbox health, alerts, and operational timeline.',
    roles: {
      SUPER_ADMIN: 'FULL',
      REGIONAL_ADMIN: 'SCOPED',
      ZONE_ADMIN: 'SCOPED',
      PARTNER_ADMIN: 'SCOPED',
      RIDER: 'NONE',
    },
  },
  {
    key: 'identity.users_manage',
    domain: 'Users & Access',
    label: 'Manage users, roles, scopes & sessions',
    description: 'Invite users, assign roles/zones, deactivate accounts, and revoke active sessions.',
    roles: {
      SUPER_ADMIN: 'FULL',
      REGIONAL_ADMIN: 'NONE',
      ZONE_ADMIN: 'NONE',
      PARTNER_ADMIN: 'NONE',
      RIDER: 'NONE',
    },
  },
  {
    key: 'zones.regions_manage',
    domain: 'Zones & Coverage',
    label: 'Create & deactivate regions',
    description: 'Manage top-level operational regions.',
    roles: {
      SUPER_ADMIN: 'FULL',
      REGIONAL_ADMIN: 'READ',
      ZONE_ADMIN: 'READ',
      PARTNER_ADMIN: 'NONE',
      RIDER: 'NONE',
    },
  },
  {
    key: 'zones.operational_manage',
    domain: 'Zones & Coverage',
    label: 'Configure operational zones & schedules',
    description: 'Edit pincodes, capacity, working hours, blackout dates, and managers (independent of Saa9vi DispatchZoneConfig).',
    roles: {
      SUPER_ADMIN: 'FULL',
      REGIONAL_ADMIN: 'SCOPED',
      ZONE_ADMIN: 'SCOPED',
      PARTNER_ADMIN: 'READ',
      RIDER: 'READ',
    },
  },
  {
    key: 'partners.approve_suspend',
    domain: 'Fleet Partners',
    label: 'Approve or suspend fleet partners',
    description: 'Verify compliance docs and approve/suspend partners. Partner Admins can never self-approve.',
    roles: {
      SUPER_ADMIN: 'FULL',
      REGIONAL_ADMIN: 'SCOPED',
      ZONE_ADMIN: 'NONE',
      PARTNER_ADMIN: 'NONE',
      RIDER: 'NONE',
    },
  },
  {
    key: 'partners.view_edit',
    domain: 'Fleet Partners',
    label: 'View/update partner profile & roster',
    description: 'Partner Admins see only their own organisation (internal ops notes excluded).',
    roles: {
      SUPER_ADMIN: 'FULL',
      REGIONAL_ADMIN: 'SCOPED',
      ZONE_ADMIN: 'READ',
      PARTNER_ADMIN: 'SCOPED',
      RIDER: 'NONE',
    },
  },
  {
    key: 'drivers.approve_suspend',
    domain: 'Drivers',
    label: 'Approve or suspend drivers',
    description: 'Operations-only verification status transition with mandatory audit reason.',
    roles: {
      SUPER_ADMIN: 'FULL',
      REGIONAL_ADMIN: 'SCOPED',
      ZONE_ADMIN: 'SCOPED',
      PARTNER_ADMIN: 'NONE',
      RIDER: 'NONE',
    },
  },
  {
    key: 'drivers.availability',
    domain: 'Drivers',
    label: 'Update rider availability',
    description: 'Set online/available/busy/offline presence state.',
    roles: {
      SUPER_ADMIN: 'FULL',
      REGIONAL_ADMIN: 'SCOPED',
      ZONE_ADMIN: 'SCOPED',
      PARTNER_ADMIN: 'SCOPED',
      RIDER: 'SCOPED',
    },
  },
  {
    key: 'deliveries.dispatch_offers',
    domain: 'Deliveries',
    label: 'Trigger dispatch & view deliveries',
    description: 'Monitor queues and trigger offer dispatch within scope.',
    roles: {
      SUPER_ADMIN: 'FULL',
      REGIONAL_ADMIN: 'SCOPED',
      ZONE_ADMIN: 'SCOPED',
      PARTNER_ADMIN: 'SCOPED',
      RIDER: 'SCOPED',
    },
  },
  {
    key: 'operations.override',
    domain: 'Governance',
    label: 'Apply audited ADMIN_OVERRIDE',
    description: 'Separately permissioned Super Admin override with mandatory reason. Never review-eligible.',
    roles: {
      SUPER_ADMIN: 'FULL',
      REGIONAL_ADMIN: 'NONE',
      ZONE_ADMIN: 'NONE',
      PARTNER_ADMIN: 'NONE',
      RIDER: 'NONE',
    },
  },
  {
    key: 'exceptions.quarantine_manage',
    domain: 'Exceptions & Health',
    label: 'Manage quarantined events & worker cycles',
    description: 'Resolve DLQ/policy holds and run reconciliation cycles.',
    roles: {
      SUPER_ADMIN: 'FULL',
      REGIONAL_ADMIN: 'SCOPED',
      ZONE_ADMIN: 'READ',
      PARTNER_ADMIN: 'NONE',
      RIDER: 'NONE',
    },
  },
  {
    key: 'audit.view',
    domain: 'Audit & Compliance',
    label: 'View immutable audit trail',
    description: 'Append-only operational and access-control history.',
    roles: {
      SUPER_ADMIN: 'FULL',
      REGIONAL_ADMIN: 'SCOPED',
      ZONE_ADMIN: 'SCOPED',
      PARTNER_ADMIN: 'SCOPED',
      RIDER: 'NONE',
    },
  },
  {
    key: 'settings.global_manage',
    domain: 'Settings Centre',
    label: 'Manage global settings, policies & feature flags',
    description: 'Versioned branding, operational policies, session security, internal alerts, evidence privacy, and feature flags.',
    roles: {
      SUPER_ADMIN: 'FULL',
      REGIONAL_ADMIN: 'NONE',
      ZONE_ADMIN: 'NONE',
      PARTNER_ADMIN: 'NONE',
      RIDER: 'NONE',
    },
  },
  {
    key: 'backups.manage',
    domain: 'Backup & Recovery',
    label: 'Export & restore local JSON snapshots',
    description: 'Super Admin-only backup snapshots with SHA-256 checksum verification and mandatory audit reason.',
    roles: {
      SUPER_ADMIN: 'FULL',
      REGIONAL_ADMIN: 'NONE',
      ZONE_ADMIN: 'NONE',
      PARTNER_ADMIN: 'NONE',
      RIDER: 'NONE',
    },
  },
];
