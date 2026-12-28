import crypto from 'node:crypto';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { db } from './index.ts';
import { authSessions, platformUsers } from './schema.ts';
import type { PlatformRole, PlatformUser } from '../../shared/types.ts';
import { DomainError } from '../../server/modules/auth/rbac.ts';

export type AuthProvider = 'FIREBASE' | 'DEMO_MODE';

export interface DurableSessionPolicy {
  sessionMaxAgeMinutes?: number;
  sessionIdleTimeoutMinutes?: number;
  allowMultipleSessionsPerUser?: boolean;
  nowMs?: number;
}

export interface ValidatedDurableSession {
  sessionId: string;
  authProvider: string;
  user: PlatformUser;
}

export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

function toIso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

export function rowToPlatformUser(row: typeof platformUsers.$inferSelect): PlatformUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role as PlatformRole,
    active: row.active,
    assignedRegionIds: row.assignedRegionIds ?? [],
    assignedZoneIds: row.assignedZoneIds ?? [],
    partnerId: row.partnerId,
    driverId: row.driverId,
    canOverride: row.canOverride,
    lastLoginAt: toIso(row.lastLoginAt),
    invitedBy: row.invitedBy,
    statusReason: row.statusReason ?? undefined,
    updatedAt: row.updatedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

export async function findPlatformUserById(userId: string): Promise<PlatformUser | null> {
  const [row] = await db.select().from(platformUsers).where(eq(platformUsers.id, userId)).limit(1);
  return row ? rowToPlatformUser(row) : null;
}

export async function findPlatformUserByEmail(email: string): Promise<PlatformUser | null> {
  const [row] = await db
    .select()
    .from(platformUsers)
    .where(eq(platformUsers.email, email.trim().toLowerCase()))
    .limit(1);
  return row ? rowToPlatformUser(row) : null;
}

export async function listPlatformUsersFromPg(): Promise<PlatformUser[]> {
  const rows = await db.select().from(platformUsers).orderBy(platformUsers.createdAt);
  return rows.map(rowToPlatformUser);
}

/**
 * Atomic Firebase Auth identity linking & invitation/approval enforcement.
 * - Matches by Firebase UID first.
 * - Matches invited/existing unlinked account by normalized email and binds UID.
 * - Rejects email collisions if a different Firebase UID is already bound.
 * - Creates brand-new uninvited users as INACTIVE (pending Super Admin approval)
 *   with zero zones, zero regions, and no override rights.
 */
export async function upsertFirebaseUser(
  uid: string,
  email: string,
  displayName?: string
): Promise<{ user: PlatformUser; createdPendingApproval: boolean }> {
  const normalizedEmail = email.trim().toLowerCase();
  if (!uid.trim()) {
    throw new DomainError(400, 'INVALID_FIREBASE_UID', 'Verified Firebase UID is required.');
  }
  if (!normalizedEmail) {
    throw new DomainError(400, 'EMAIL_REQUIRED', 'Verified Google/Firebase account must include an email address.');
  }

  return db.transaction(async (tx) => {
    const now = new Date();
    const [existingByUid] = await tx
      .select()
      .from(platformUsers)
      .where(eq(platformUsers.uid, uid))
      .limit(1);

    if (existingByUid) {
      const [updated] = await tx
        .update(platformUsers)
        .set({ lastLoginAt: existingByUid.active ? now : existingByUid.lastLoginAt, updatedAt: now })
        .where(eq(platformUsers.id, existingByUid.id))
        .returning();
      return { user: rowToPlatformUser(updated), createdPendingApproval: false };
    }

    const [existingByEmail] = await tx
      .select()
      .from(platformUsers)
      .where(eq(platformUsers.email, normalizedEmail))
      .limit(1);

    if (existingByEmail) {
      if (existingByEmail.uid && existingByEmail.uid !== uid) {
        throw new DomainError(
          409,
          'ACCOUNT_UID_CONFLICT',
          'This email address is already linked to a different identity provider account.'
        );
      }
      const [linked] = await tx
        .update(platformUsers)
        .set({
          uid,
          lastLoginAt: existingByEmail.active ? now : existingByEmail.lastLoginAt,
          updatedAt: now,
        })
        .where(eq(platformUsers.id, existingByEmail.id))
        .returning();
      return { user: rowToPlatformUser(linked), createdPendingApproval: false };
    }

    const newId = `usr_fb_${crypto.randomBytes(6).toString('hex')}`;
    const [inserted] = await tx
      .insert(platformUsers)
      .values({
        id: newId,
        uid,
        email: normalizedEmail,
        name: (displayName?.trim() || normalizedEmail.split('@')[0] || 'Saa9vi Applicant').slice(0, 100),
        role: 'ZONE_ADMIN',
        active: false, // Pending Super Admin invitation/approval — zero automatic operational privileges
        assignedRegionIds: [],
        assignedZoneIds: [],
        partnerId: null,
        driverId: null,
        canOverride: false,
        lastLoginAt: null,
        invitedBy: 'FIREBASE_AUTH_SELF_SIGNIN',
        statusReason: 'PENDING_APPROVAL: Authenticated via Google; awaiting Super Admin approval and scope assignment.',
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return { user: rowToPlatformUser(inserted), createdPendingApproval: true };
  });
}

export async function createDurableSession(
  userId: string,
  token: string,
  options?: DurableSessionPolicy & { authProvider?: AuthProvider }
): Promise<{ sessionId: string; issuedAt: string; expiresAt: string }> {
  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeMin = Math.max(5, options?.sessionMaxAgeMinutes ?? 480);
  const issuedAt = new Date(nowMs);
  const expiresAt = new Date(nowMs + maxAgeMin * 60_000);
  const sessionId = `ses_${crypto.randomBytes(8).toString('hex')}`;

  await db.transaction(async (tx) => {
    if (options?.allowMultipleSessionsPerUser === false) {
      await tx
        .update(authSessions)
        .set({ revokedAt: issuedAt, revokedReason: 'SINGLE_SESSION_POLICY' })
        .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt)));
    }

    await tx.insert(authSessions).values({
      sessionId,
      tokenHash: hashSessionToken(token),
      userId,
      authProvider: options?.authProvider ?? 'FIREBASE',
      issuedAt,
      lastSeenAt: issuedAt,
      expiresAt,
      revokedAt: null,
      revokedReason: null,
    });
  });

  return {
    sessionId,
    issuedAt: issuedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
}

/**
 * Authoritative PostgreSQL session lookup executed on every authenticated request.
 * Never consults process-local memory maps.
 */
export async function validateDurableSession(
  token: string | undefined,
  policy?: DurableSessionPolicy
): Promise<ValidatedDurableSession | null> {
  if (!token || token.trim().length < 16) return null;

  const tokenHash = hashSessionToken(token.trim());
  const nowMs = policy?.nowMs ?? Date.now();
  const nowDate = new Date(nowMs);
  const maxAgeMin = Math.max(1, policy?.sessionMaxAgeMinutes ?? 480);
  const idleTimeoutMin = Math.max(1, policy?.sessionIdleTimeoutMinutes ?? 120);

  const [row] = await db
    .select({
      session: authSessions,
      user: platformUsers,
    })
    .from(authSessions)
    .innerJoin(platformUsers, eq(authSessions.userId, platformUsers.id))
    .where(eq(authSessions.tokenHash, tokenHash))
    .limit(1);

  if (!row) return null;
  if (row.session.revokedAt !== null) return null;
  if (!row.user.active) return null;

  const issuedMs = row.session.issuedAt.getTime();
  const lastSeenMs = row.session.lastSeenAt.getTime();
  const expiresMs = row.session.expiresAt.getTime();

  if (nowMs > expiresMs || nowMs - issuedMs > maxAgeMin * 60_000) {
    await db
      .update(authSessions)
      .set({ revokedAt: nowDate, revokedReason: 'EXPIRED' })
      .where(and(eq(authSessions.sessionId, row.session.sessionId), isNull(authSessions.revokedAt)));
    return null;
  }

  if (nowMs - lastSeenMs > idleTimeoutMin * 60_000) {
    await db
      .update(authSessions)
      .set({ revokedAt: nowDate, revokedReason: 'IDLE_TIMEOUT' })
      .where(and(eq(authSessions.sessionId, row.session.sessionId), isNull(authSessions.revokedAt)));
    return null;
  }

  await db
    .update(authSessions)
    .set({ lastSeenAt: nowDate })
    .where(and(eq(authSessions.sessionId, row.session.sessionId), isNull(authSessions.revokedAt)));

  return {
    sessionId: row.session.sessionId,
    authProvider: row.session.authProvider,
    user: rowToPlatformUser(row.user),
  };
}

export async function revokeDurableSession(token: string, reason: string = 'SIGN_OUT'): Promise<boolean> {
  if (!token) return false;
  const rows = await db
    .update(authSessions)
    .set({ revokedAt: new Date(), revokedReason: reason })
    .where(and(eq(authSessions.tokenHash, hashSessionToken(token.trim())), isNull(authSessions.revokedAt)))
    .returning({ sessionId: authSessions.sessionId });
  return rows.length > 0;
}

export async function revokeAllDurableSessionsForUser(
  userId: string,
  reason: string = 'ADMIN_REVOKE_ALL'
): Promise<number> {
  const rows = await db
    .update(authSessions)
    .set({ revokedAt: new Date(), revokedReason: reason })
    .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt)))
    .returning({ sessionId: authSessions.sessionId });
  return rows.length;
}

export async function countActiveDurableSessionsForUser(userId: string): Promise<number> {
  const [res] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(authSessions)
    .where(
      and(
        eq(authSessions.userId, userId),
        isNull(authSessions.revokedAt),
        gt(authSessions.expiresAt, new Date())
      )
    );
  return res?.count ?? 0;
}

export async function getActiveSessionCountsMap(): Promise<Map<string, number>> {
  const rows = await db
    .select({
      userId: authSessions.userId,
      count: sql<number>`count(*)::int`,
    })
    .from(authSessions)
    .where(and(isNull(authSessions.revokedAt), gt(authSessions.expiresAt, new Date())))
    .groupBy(authSessions.userId);
  return new Map(rows.map((r) => [r.userId, r.count]));
}
