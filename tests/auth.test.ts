import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express, { type Request, type Response } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { getAppMode, isDemoModeAllowed } from '../src/db/index.ts';
import {
  createFirebaseAuthMiddleware,
  shouldCheckFirebaseRevoked,
  type FirebaseAuthRequest,
} from '../src/middleware/auth.ts';
import { sanitizeLogText } from '../src/lib/log-sanitize.ts';
import { createApiRouter } from '../server/app.ts';
import { LocalDurableStore } from '../server/store/db.ts';
import { getServiceSigningKeyId, signPayloadHmacSha256 } from '../server/modules/signing/hmac.ts';

function invokeMiddleware(
  middleware: ReturnType<typeof createFirebaseAuthMiddleware>,
  authorization?: string
): Promise<{ status: number; body: unknown; nextCalled: boolean; logs: string[] }> {
  return new Promise((resolve) => {
    const logs: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      logs.push(args.map((a) => String(a)).join(' '));
    };

    let statusCode = 200;
    let body: unknown = undefined;
    let nextCalled = false;

    const finish = () => {
      console.error = origError;
      resolve({ status: statusCode, body, nextCalled, logs });
    };

    const req = {
      headers: authorization !== undefined ? { authorization } : {},
    } as unknown as FirebaseAuthRequest;

    const res = {
      status(code: number) {
        statusCode = code;
        return res;
      },
      json(payload: unknown) {
        body = payload;
        finish();
        return res;
      },
    } as unknown as Response;

    const next = () => {
      nextCalled = true;
      finish();
    };

    void middleware(req as Request, res, next);
  });
}

describe('Auth mode, revocation policy, and demo guard', () => {
  it('enables revocation checks when APP_MODE=production', () => {
    const env = { APP_MODE: 'production' } as NodeJS.ProcessEnv;
    assert.equal(getAppMode(env), 'production');
    assert.equal(shouldCheckFirebaseRevoked(env), true);
  });

  it('enables revocation checks when NODE_ENV=production and APP_MODE is unset', () => {
    const env = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;
    assert.equal(getAppMode(env), 'production');
    assert.equal(shouldCheckFirebaseRevoked(env), true);
  });

  it('keeps production safeguards when APP_MODE is invalid or unexpected and NODE_ENV=production', () => {
    for (const badMode of ['prod', 'staging', 'producton', '']) {
      const env = { NODE_ENV: 'production', APP_MODE: badMode } as NodeJS.ProcessEnv;
      assert.equal(getAppMode(env), 'production', `APP_MODE=${badMode}`);
      assert.equal(shouldCheckFirebaseRevoked(env), true, `APP_MODE=${badMode}`);
      assert.equal(isDemoModeAllowed(env), false, `APP_MODE=${badMode}`);
    }
  });

  it('enables revocation checks when GOOGLE_APPLICATION_CREDENTIALS is configured in non-production', () => {
    const env = {
      APP_MODE: 'demo',
      GOOGLE_APPLICATION_CREDENTIALS: '/secrets/service-account.json',
    } as NodeJS.ProcessEnv;
    assert.equal(shouldCheckFirebaseRevoked(env), true);
  });

  it('preserves permitted non-production preview behavior without service-account credentials', () => {
    const env = { APP_MODE: 'demo' } as NodeJS.ProcessEnv;
    assert.equal(getAppMode(env), 'demo');
    assert.equal(shouldCheckFirebaseRevoked(env), false);
    assert.equal(isDemoModeAllowed(env), true);
  });

  it('disables demo mode in production even when ALLOW_DEMO_MODE=true', () => {
    assert.equal(
      isDemoModeAllowed({ APP_MODE: 'production', ALLOW_DEMO_MODE: 'true' } as NodeJS.ProcessEnv),
      false
    );
    assert.equal(
      isDemoModeAllowed({ NODE_ENV: 'production', ALLOW_DEMO_MODE: 'true' } as NodeJS.ProcessEnv),
      false
    );
  });

  it('forces production mode when NODE_ENV=production even with APP_MODE=demo and ALLOW_DEMO_MODE=true', () => {
    const conflictEnv = { NODE_ENV: 'production', APP_MODE: 'demo' } as NodeJS.ProcessEnv;
    assert.equal(getAppMode(conflictEnv), 'production');
    assert.equal(shouldCheckFirebaseRevoked(conflictEnv), true);
    assert.equal(isDemoModeAllowed(conflictEnv), false);

    const doubleConflictEnv = {
      NODE_ENV: 'production',
      APP_MODE: 'demo',
      ALLOW_DEMO_MODE: 'true',
    } as NodeJS.ProcessEnv;
    assert.equal(getAppMode(doubleConflictEnv), 'production');
    assert.equal(shouldCheckFirebaseRevoked(doubleConflictEnv), true);
    assert.equal(isDemoModeAllowed(doubleConflictEnv), false);
  });

  it('blocks demo routes in production for both LocalDurableStore overload and explicit allowDemoMode: true', async () => {
    const prevNodeEnv = process.env['NODE_ENV'];
    const prevAppMode = process.env['APP_MODE'];
    const prevAllowDemo = process.env['ALLOW_DEMO_MODE'];
    process.env['NODE_ENV'] = 'production';
    process.env['APP_MODE'] = 'demo';
    process.env['ALLOW_DEMO_MODE'] = 'true';

    const checkDemoBlocked = async (router: express.Router) => {
      const app = express();
      app.use('/api', router);
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        throw new Error('Unexpected test server address');
      }
      try {
        const usersRes = await fetch(`http://127.0.0.1:${addr.port}/api/auth/demo-users`);
        assert.equal(usersRes.status, 403);
        const usersBody = (await usersRes.json()) as { error: { code: string } };
        assert.equal(usersBody.error.code, 'DEMO_MODE_DISABLED');

        const signInRes = await fetch(`http://127.0.0.1:${addr.port}/api/auth/demo-signin`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: 'usr_super' }),
        });
        assert.equal(signInRes.status, 403);
        const signInBody = (await signInRes.json()) as { error: { code: string } };
        assert.equal(signInBody.error.code, 'DEMO_MODE_DISABLED');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saa9vi-auth-test-'));
    try {
      const store = new LocalDurableStore(path.join(tmpDir, 'db.json'));
      await checkDemoBlocked(createApiRouter(store));
      await checkDemoBlocked(createApiRouter({ mode: 'local-store', store, allowDemoMode: true }));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (prevNodeEnv === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = prevNodeEnv;
      if (prevAppMode === undefined) delete process.env['APP_MODE'];
      else process.env['APP_MODE'] = prevAppMode;
      if (prevAllowDemo === undefined) delete process.env['ALLOW_DEMO_MODE'];
      else process.env['ALLOW_DEMO_MODE'] = prevAllowDemo;
    }
  });

  it('respects explicit ALLOW_DEMO_MODE flag in non-production', () => {
    assert.equal(
      isDemoModeAllowed({ APP_MODE: 'demo', ALLOW_DEMO_MODE: 'true' } as NodeJS.ProcessEnv),
      true
    );
    assert.equal(
      isDemoModeAllowed({ APP_MODE: 'demo', ALLOW_DEMO_MODE: 'false' } as NodeJS.ProcessEnv),
      false
    );
  });

  it('evaluates revocation policy dynamically per request instead of capturing at creation time', async () => {
    let checkRevokedFlag = false;
    const seenArgs: Array<boolean | undefined> = [];
    const mw = createFirebaseAuthMiddleware(
      async (_token, checkRevoked) => {
        seenArgs.push(checkRevoked);
        return { uid: 'u1', email: 'test@example.test' } as DecodedIdToken;
      },
      { shouldCheckRevoked: () => checkRevokedFlag, getMode: () => (checkRevokedFlag ? 'production' : 'demo') }
    );

    const first = await invokeMiddleware(mw, 'Bearer tok1');
    assert.equal(first.nextCalled, true);

    checkRevokedFlag = true;
    const second = await invokeMiddleware(mw, 'Bearer tok2');
    assert.equal(second.nextCalled, true);

    assert.deepEqual(seenArgs, [false, true]);
  });

  it('returns 503 FIREBASE_ADMIN_CREDENTIALS_MISSING with mode-appropriate messaging', async () => {
    const missingCredVerifier = async () => {
      throw Object.assign(new Error('Could not load the default credentials.'), {
        code: 'app/no-credential',
      });
    };

    const prodMw = createFirebaseAuthMiddleware(missingCredVerifier, {
      shouldCheckRevoked: () => true,
      getMode: () => 'production',
    });
    const prodRes = await invokeMiddleware(prodMw, 'Bearer tok');
    assert.equal(prodRes.status, 503);
    const prodBody = prodRes.body as { error: { code: string; message: string } };
    assert.equal(prodBody.error.code, 'FIREBASE_ADMIN_CREDENTIALS_MISSING');
    assert.equal(/preview mode|demo role/i.test(prodBody.error.message), false);

    const demoMw = createFirebaseAuthMiddleware(missingCredVerifier, {
      shouldCheckRevoked: () => true,
      getMode: () => 'demo',
    });
    const demoRes = await invokeMiddleware(demoMw, 'Bearer tok');
    assert.equal(demoRes.status, 503);
    const demoBody = demoRes.body as { error: { code: string; message: string } };
    assert.equal(demoBody.error.code, 'FIREBASE_ADMIN_CREDENTIALS_MISSING');
    assert.equal(/preview mode/i.test(demoBody.error.message), true);
  });

  it('preserves existing 401 error-code mapping', async () => {
    const mw = createFirebaseAuthMiddleware(
      async (token) => {
        if (token === 'expired') throw Object.assign(new Error('expired'), { code: 'auth/id-token-expired' });
        if (token === 'revoked') throw Object.assign(new Error('revoked'), { code: 'auth/id-token-revoked' });
        throw Object.assign(new Error('malformed'), { code: 'auth/argument-error' });
      },
      { shouldCheckRevoked: () => true, getMode: () => 'production' }
    );

    const exp = await invokeMiddleware(mw, 'Bearer expired');
    assert.equal(exp.status, 401);
    assert.equal((exp.body as { error: { code: string } }).error.code, 'TOKEN_EXPIRED');

    const rev = await invokeMiddleware(mw, 'Bearer revoked');
    assert.equal(rev.status, 401);
    assert.equal((rev.body as { error: { code: string } }).error.code, 'TOKEN_REVOKED');

    const inv = await invokeMiddleware(mw, 'Bearer bad');
    assert.equal(inv.status, 401);
    assert.equal((inv.body as { error: { code: string } }).error.code, 'INVALID_ID_TOKEN');
  });

  it('sanitizes sensitive auth errors in logs and returns safe response bodies', async () => {
    const fakeJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.signaturepart';
    const rawSensitive = `Failed with Bearer supersecret123 jwt=${fakeJwt} db=postgresql://admin:pw123@db.internal:5432/app secret=topsecret api_key=AIzaFakeKey123`;
    const mw = createFirebaseAuthMiddleware(
      async () => {
        throw Object.assign(new Error(rawSensitive), { code: 'auth/internal-error' });
      },
      { shouldCheckRevoked: () => true, getMode: () => 'production' }
    );

    const res = await invokeMiddleware(mw, 'Bearer incoming_token');
    assert.equal(res.status, 401);
    const bodyText = JSON.stringify(res.body);
    assert.equal(bodyText.includes('supersecret123'), false);
    assert.equal(bodyText.includes('pw123'), false);
    assert.equal(bodyText.includes('topsecret'), false);
    assert.equal(bodyText.includes(fakeJwt), false);

    assert.equal(res.logs.length, 1);
    const logged = res.logs[0];
    assert.equal(logged.includes('supersecret123'), false);
    assert.equal(logged.includes('pw123'), false);
    assert.equal(logged.includes('topsecret'), false);
    assert.equal(logged.includes('AIzaFakeKey123'), false);
    assert.equal(logged.includes(fakeJwt), false);
    assert.ok(logged.includes('[REDACTED]') || logged.includes('[JWT_REDACTED]'));

    // Also verify direct helper behavior
    const clean = sanitizeLogText(rawSensitive);
    assert.equal(clean.includes('pw123'), false);
    assert.equal(clean.includes('topsecret'), false);
    assert.equal(clean.includes(fakeJwt), false);
    assert.equal(clean.includes('AIzaFakeKey123'), false);
  });

  it('rejects valid signed requests to all four integration endpoints while disabled (and clamps override in production)', async () => {
    const prevNodeEnv = process.env['NODE_ENV'];
    const prevAppMode = process.env['APP_MODE'];

    const assertAllFourDisabled = async (router: express.Router, store: LocalDurableStore) => {
      const before = store.read();
      const beforeDeliveries = before.deliveries.length;
      const beforeInbox = before.commandInbox.length;
      const beforeOutbox = before.outbox.length;
      const beforeAudit = before.audit.length;
      const beforeReplay = Object.keys(before.seenSignatures).length;

      const app = express();
      app.use('/api', router);
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        throw new Error('Unexpected test server address');
      }

      const nowTs = Math.floor(Date.now() / 1000);
      const keyId = getServiceSigningKeyId();
      const postSigned = async (urlPath: string, payload: Record<string, unknown>, offset: number) => {
        const rawBody = JSON.stringify(payload);
        const ts = nowTs + offset;
        const sig = signPayloadHmacSha256({
          keyId,
          unixTimestamp: ts,
          method: 'POST',
          target: urlPath,
          rawBody,
        });
        return fetch(`http://127.0.0.1:${addr.port}${urlPath}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Key-Id': keyId,
            'X-Timestamp': String(ts),
            'X-Signature': sig,
          },
          body: rawBody,
        });
      };

      try {
        const createRes = await postSigned('/api/integration/v1/deliveries', { dispatchRequestId: 'dr_disabled_1' }, 0);
        assert.equal(createRes.status, 503);
        assert.equal(((await createRes.json()) as { error: { code: string } }).error.code, 'LIVE_INTEGRATION_DISABLED');

        const cancelRes = await postSigned('/api/integration/v1/deliveries/cancel', { dispatchRequestId: 'FUL-8421:1', reason: 'Test cancel' }, 1);
        assert.equal(cancelRes.status, 503);
        assert.equal(((await cancelRes.json()) as { error: { code: string } }).error.code, 'LIVE_INTEGRATION_DISABLED');

        const verifierRes = await postSigned('/api/integration/v1/handover-verifiers', { deliveryId: 'del_1001', verifierGeneration: 9 }, 2);
        assert.equal(verifierRes.status, 503);
        assert.equal(((await verifierRes.json()) as { error: { code: string } }).error.code, 'LIVE_INTEGRATION_DISABLED');

        const readTs = nowTs + 3;
        const readPath = '/api/integration/v1/deliveries/del_1001';
        const readRes = await fetch(`http://127.0.0.1:${addr.port}${readPath}`, {
          method: 'GET',
          headers: {
            'X-Key-Id': keyId,
            'X-Timestamp': String(readTs),
            'X-Signature': signPayloadHmacSha256({
              keyId,
              unixTimestamp: readTs,
              method: 'GET',
              target: readPath,
              rawBody: '',
            }),
          },
        });
        assert.equal(readRes.status, 503);
        assert.equal(((await readRes.json()) as { error: { code: string } }).error.code, 'LIVE_INTEGRATION_DISABLED');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }

      const after = store.read();
      assert.equal(after.deliveries.length, beforeDeliveries);
      assert.equal(after.commandInbox.length, beforeInbox);
      assert.equal(after.outbox.length, beforeOutbox);
      assert.equal(after.audit.length, beforeAudit);
      assert.equal(Object.keys(after.seenSignatures).length, beforeReplay);
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saa9vi-int-gate-'));
    try {
      const store = new LocalDurableStore(path.join(tmpDir, 'db.json'));

      // Default non-production router has integration endpoints disabled
      process.env['NODE_ENV'] = 'development';
      process.env['APP_MODE'] = 'demo';
      await assertAllFourDisabled(createApiRouter({ mode: 'local-store', store }), store);

      // Production clamps even explicit allowIntegrationEndpointsForTests: true
      process.env['NODE_ENV'] = 'production';
      process.env['APP_MODE'] = 'demo';
      await assertAllFourDisabled(
        createApiRouter({ mode: 'local-store', store, allowIntegrationEndpointsForTests: true }),
        store
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (prevNodeEnv === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = prevNodeEnv;
      if (prevAppMode === undefined) delete process.env['APP_MODE'];
      else process.env['APP_MODE'] = prevAppMode;
    }
  });
});
