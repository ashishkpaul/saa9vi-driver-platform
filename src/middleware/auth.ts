import type { Request, Response, NextFunction } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { adminAuth } from '../lib/firebase-admin.ts';

export interface FirebaseAuthRequest extends Request {
  firebaseUser?: DecodedIdToken;
}

export type FirebaseTokenVerifier = (token: string, checkRevoked?: boolean) => Promise<DecodedIdToken>;

const defaultVerifier: FirebaseTokenVerifier = (token, checkRevoked = true) =>
  adminAuth.verifyIdToken(token, checkRevoked);

export function createFirebaseAuthMiddleware(verifier: FirebaseTokenVerifier = defaultVerifier) {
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

    try {
      req.firebaseUser = await verifier(token, true);
      next();
    } catch (error) {
      const code = (error as { code?: string })?.code ?? '';
      if (code === 'auth/id-token-expired') {
        res.status(401).json({ error: { code: 'TOKEN_EXPIRED', message: 'Unauthorized: Firebase ID token expired.' } });
        return;
      }
      if (code === 'auth/id-token-revoked') {
        res.status(401).json({ error: { code: 'TOKEN_REVOKED', message: 'Unauthorized: Firebase ID token revoked.' } });
        return;
      }
      res.status(401).json({ error: { code: 'INVALID_ID_TOKEN', message: 'Unauthorized: Invalid Firebase ID token.' } });
    }
  };
}

export const requireFirebaseAuth = createFirebaseAuthMiddleware();
