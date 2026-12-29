import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const firebaseConfig = require('../../firebase-applet-config.json') as Record<string, unknown>;

export interface FirebaseConfigVerification {
  configured: boolean;
  projectId: string | null;
  adminProjectId: string | null;
  authDomain: string | null;
  hasApiKey: boolean;
  hasAppId: boolean;
  hasMessagingSenderId: boolean;
  hasStorageBucket: boolean;
  hasOAuthClientId: boolean;
  hasAdminProjectId: boolean;
  authDomainMatchesProject: boolean;
  clientAdminProjectMatch: boolean;
  issues: string[];
}

/**
 * Validates non-secret structural integrity of Firebase client + Admin SDK config.
 * Requires an explicit adminProjectId and never falls back to client projectId.
 * Never returns API keys, client secrets, or tokens.
 */
export function inspectFirebaseConfig(adminProjectId?: string | null): FirebaseConfigVerification {
  const projectId = typeof firebaseConfig.projectId === 'string' && firebaseConfig.projectId.trim()
    ? firebaseConfig.projectId.trim()
    : null;
  const authDomain = typeof firebaseConfig.authDomain === 'string' && firebaseConfig.authDomain.trim()
    ? firebaseConfig.authDomain.trim()
    : null;
  const hasApiKey = typeof firebaseConfig.apiKey === 'string' && firebaseConfig.apiKey.trim().length > 10;
  const hasAppId = typeof firebaseConfig.appId === 'string' && firebaseConfig.appId.trim().length > 5;
  const hasMessagingSenderId =
    typeof firebaseConfig.messagingSenderId === 'string' && firebaseConfig.messagingSenderId.trim().length > 3;
  const hasStorageBucket =
    typeof firebaseConfig.storageBucket === 'string' && firebaseConfig.storageBucket.trim().length > 3;
  const hasOAuthClientId =
    typeof firebaseConfig.oAuthClientId === 'string' && firebaseConfig.oAuthClientId.trim().length > 10;

  const authDomainMatchesProject = Boolean(
    projectId && authDomain && (authDomain === `${projectId}.firebaseapp.com` || authDomain === `${projectId}.web.app`)
  );
  const resolvedAdminProject =
    typeof adminProjectId === 'string' && adminProjectId.trim() ? adminProjectId.trim() : null;
  const hasAdminProjectId = Boolean(resolvedAdminProject);
  const clientAdminProjectMatch = Boolean(
    projectId && resolvedAdminProject && resolvedAdminProject === projectId
  );

  const issues: string[] = [];
  if (!projectId) issues.push('Missing projectId');
  if (!authDomain) issues.push('Missing authDomain');
  if (!hasApiKey) issues.push('Missing or malformed apiKey');
  if (!hasAppId) issues.push('Missing or malformed appId');
  if (!hasOAuthClientId) issues.push('Missing oAuthClientId for Google Sign-In');
  if (!authDomainMatchesProject) issues.push('authDomain does not match projectId');
  if (!hasAdminProjectId) {
    issues.push('Missing explicit Admin SDK projectId');
  } else if (!clientAdminProjectMatch) {
    issues.push('Client and Admin SDK projectId mismatch');
  }

  return {
    configured: issues.length === 0,
    projectId,
    adminProjectId: resolvedAdminProject,
    authDomain,
    hasApiKey,
    hasAppId,
    hasMessagingSenderId,
    hasStorageBucket,
    hasOAuthClientId,
    hasAdminProjectId,
    authDomainMatchesProject,
    clientAdminProjectMatch,
    issues,
  };
}
