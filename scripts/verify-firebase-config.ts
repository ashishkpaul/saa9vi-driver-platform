import { inspectFirebaseConfig } from '../src/lib/firebase-config-check.ts';
import { adminAuth } from '../src/lib/firebase-admin.ts';

const GOOGLE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

async function main() {
  const adminProjectId = adminAuth.app.options.projectId ?? null;
  const configReport = inspectFirebaseConfig(adminProjectId);

  let publicCertsReachable = false;
  let certCount = 0;
  let certsError: string | null = null;

  try {
    const res = await fetch(GOOGLE_CERTS_URL, { signal: AbortSignal.timeout(8_000) });
    if (res.ok) {
      const certs = (await res.json()) as Record<string, string>;
      certCount = Object.keys(certs).length;
      publicCertsReachable = certCount > 0;
    } else {
      certsError = `HTTP ${res.status}`;
    }
  } catch (err) {
    certsError = err instanceof Error ? err.message : 'Network error';
  }

  // Confirm Admin SDK rejects malformed tokens deterministically (never creates fake accounts)
  let adminRejectsMalformedToken = false;
  let adminCheckCode: string | null = null;
  try {
    await adminAuth.verifyIdToken('malformed-verification-probe');
  } catch (err) {
    adminCheckCode = (err as { code?: string })?.code ?? 'unknown';
    adminRejectsMalformedToken = adminCheckCode === 'auth/argument-error';
  }

  const output = {
    checkedAt: new Date().toISOString(),
    config: configReport,
    adminSdk: {
      initialized: true,
      projectId: adminProjectId,
      rejectsMalformedToken: adminRejectsMalformedToken,
      malformedTokenErrorCode: adminCheckCode,
    },
    googlePublicCerts: {
      reachable: publicCertsReachable,
      activeKeyCount: certCount,
      error: certsError,
    },
    manualBrowserChecksRemaining: [
      'Complete one interactive Google Sign-In popup in the browser and verify POST /api/auth/firebase-signin response.',
      'Confirm production and preview domains are listed under Firebase Console > Authentication > Settings > Authorized domains.',
      'Confirm Google Sign-In provider is enabled and Cloud Run service account has Firebase Auth verification permissions if checkRevoked=true calls Google IAM/Identity Toolkit.',
    ],
    ok: configReport.configured && adminRejectsMalformedToken && publicCertsReachable,
  };

  console.log(JSON.stringify(output, null, 2));
  if (!output.ok) process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
