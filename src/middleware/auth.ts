import type { Request, Response, NextFunction } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { adminAuth } from '../lib/firebase-admin.ts';
import { getAppMode, type AppMode } from '../db/index.ts';
import { sanitizeLogText } from '../lib/log-sanitize.ts';

export interface FirebaseAuthRequest extends Request {
  firebaseUser?: DecodedIdToken;
}

export type FirebaseTokenVerifier = (token: string, checkRevoked?: boolean) => Promise<DecodedIdToken>;

export interface FirebaseAuthMiddlewareOptions {
  shouldCheckRevoked?: () => boolean;
  getMode?: () => AppMode;
}

export function shouldCheckFirebaseRevoked(env: NodeJS.ProcessEnv = process.env): boolean {
  const hasServiceAccountCreds = Boolean(env['GOOGLE_APPLICATION_CREDENTIALS']?.trim());
  return getAppMode(env) === 'production' || hasServiceAccountCreds;
}

const defaultVerifier: FirebaseTokenVerifier = (token, checkRevoked = shouldCheckFirebaseRevoked()) =>
  adminAuth.verifyIdToken(token, checkRevoked);

export function createFirebaseAuthMiddleware(
  verifier: FirebaseTokenVerifier = defaultVerifier,
  options?: FirebaseAuthMiddlewareOptions
) {
  const resolveCheckRevoked = options?.shouldCheckRevoked ?? (() => shouldCheckFirebaseRevoked());
  const resolveMode = options?.getMode ?? (() => getAppMode());

  return async (req: FirebaseAuthRequest, res: Response, next: NextFunction): Promise<void> => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Unauthorized: Missing bearer token.' } });
      return;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Unauthorized: Empty bearer token.' } });
      return;
    }

    const checkRevoked = resolveCheckRevoked();
    try {
      req.firebaseUser = await verifier(token, checkRevoked);
      next();
    } catch (error) {
      const code = (error as { code?: string })?.code ?? '';
      const rawMessage = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({
          level: 'error',
          component: 'firebase-auth',
          errorCode: code || 'UNKNOWN',
          message: sanitizeLogText(rawMessage, 200),
          checkRevoked,
          timestamp: new Date().toISOString(),
        })
      );
      if (code === 'auth/id-token-expired') {
        res.status(401).json({ error: { code: 'TOKEN_EXPIRED', message: 'Unauthorized: Firebase ID token expired.' } });
        return;
      }
      if (code === 'auth/id-token-revoked') {
        res.status(401).json({ error: { code: 'TOKEN_REVOKED', message: 'Unauthorized: Firebase ID token revoked.' } });
        return;
      }
      if (
        code === 'app/no-credential' ||
        code === 'app/invalid-credential' ||
        /default credentials/i.test(rawMessage)
      ) {
        const message =
          resolveMode() === 'production'
            ? 'Firebase Admin credentials are not configured for token revocation verification.'
            : 'Firebase Admin revocation check requires service-account credentials (GOOGLE_APPLICATION_CREDENTIALS). Use a demo role below in preview mode.';
        res.status(503).json({
          error: {
            code: 'FIREBASE_ADMIN_CREDENTIALS_MISSING',
            message,
          },
        });
        return;
      }
      res.status(401).json({ error: { code: 'INVALID_ID_TOKEN', message: 'Unauthorized: Invalid Firebase ID token.' } });
    }
  };
}

export const requireFirebaseAuth = createFirebaseAuthMiddleware();
