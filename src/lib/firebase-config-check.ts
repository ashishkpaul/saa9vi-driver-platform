import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const firebaseConfig = require('../../firebase-applet-config.json') as Record<string, unknown>;

export interface FirebaseConfigVerification {
  configured: boolean;
  projectId: string | null;
  authDomain: string | null;
  hasApiKey: boolean;
  hasAppId: boolean;
  hasMessagingSenderId: boolean;
  hasStorageBucket: boolean;
  hasOAuthClientId: boolean;
  authDomainMatchesProject: boolean;
  clientAdminProjectMatch: boolean;
  issues: string[];
}

/**
 * Validates non-secret structural integrity of Firebase client + Admin SDK config.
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
  const resolvedAdminProject = adminProjectId ?? projectId;
  const clientAdminProjectMatch = Boolean(projectId && resolvedAdminProject === projectId);

  const issues: string[] = [];
  if (!projectId) issues.push('Missing projectId');
  if (!authDomain) issues.push('Missing authDomain');
  if (!hasApiKey) issues.push('Missing or malformed apiKey');
  if (!hasAppId) issues.push('Missing or malformed appId');
  if (!hasOAuthClientId) issues.push('Missing oAuthClientId for Google Sign-In');
  if (!authDomainMatchesProject) issues.push('authDomain does not match projectId');
  if (!clientAdminProjectMatch) issues.push('Client and Admin SDK projectId mismatch');

  return {
    configured: issues.length === 0,
    projectId,
    authDomain,
    hasApiKey,
    hasAppId,
    hasMessagingSenderId,
    hasStorageBucket,
    hasOAuthClientId,
    authDomainMatchesProject,
    clientAdminProjectMatch,
    issues,
  };
}
