import { desc, eq } from 'drizzle-orm';
import { db } from './index.ts';
import { platformSettingsTable, regions, settingsRevisions } from './schema.ts';
import { createSeedDatabase } from '../../server/store/seed.ts';
import { loadDatabaseFromPg, commitDatabaseDiff } from './pgRepository.ts';

export {
  hashSessionToken,
  generateSessionToken,
  upsertFirebaseUser,
  createDurableSession,
  validateDurableSession,
  revokeDurableSession,
  revokeAllDurableSessionsForUser,
  countActiveDurableSessionsForUser,
  getActiveSessionCountsMap,
  findPlatformUserById,
  findPlatformUserByEmail,
  listPlatformUsersFromPg,
} from './authRepository.ts';

/**
 * Idempotently seeds Cloud SQL PostgreSQL tables inside one transaction if empty.
 * Intended strictly for explicit dev/demo initialization — NEVER run in production mode automatically.
 */
export async function seedPostgresIfEmpty(): Promise<{ seeded: boolean }> {
  const existing = await db.select({ id: regions.id }).from(regions).limit(1);
  if (existing.length > 0) {
    return { seeded: false };
  }
  const seed = createSeedDatabase();
  await db.transaction(async (tx) => {
    const empty = await loadDatabaseFromPg(tx, true);
    await commitDatabaseDiff(tx, empty, seed);
  });
  return { seeded: true };
}

export async function loadSettingsFromPostgres() {
  const [current] = await db
    .select()
    .from(platformSettingsTable)
    .where(eq(platformSettingsTable.id, 'global'))
    .limit(1);
  const history = await db
    .select()
    .from(settingsRevisions)
    .orderBy(desc(settingsRevisions.version))
    .limit(100);
  return {
    settings: current?.settingsJson ?? null,
    history,
  };
}
