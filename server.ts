import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { createServer as createViteServer } from 'vite';
import { createApiRouter } from './server/app.ts';
import { closePool, getAppMode, isDemoModeAllowed, isPostgresConfigured, validateRuntimeSqlEnv } from './src/db/index.ts';

const PORT = Number(process.env.PORT ?? 3000);
const isProduction = process.env.NODE_ENV === 'production';
const appMode = getAppMode();

function log(level: 'info' | 'warn' | 'error', message: string, extra?: Record<string, unknown>) {
  const payload = {
    level,
    component: 'api',
    message,
    timestamp: new Date().toISOString(),
    ...extra,
  };
  if (level === 'error') {
    console.error(JSON.stringify(payload));
  } else {
    console.log(JSON.stringify(payload));
  }
}

async function startServer() {
  if (appMode === 'production') {
    if (process.env['ALLOW_DEMO_MODE']?.trim().toLowerCase() === 'true') {
      log('error', 'Production mode forbids ALLOW_DEMO_MODE=true');
      process.exit(1);
    }
    const sqlEnv = validateRuntimeSqlEnv();
    if (!sqlEnv.valid) {
      log('error', 'Production mode requires PostgreSQL runtime environment variables', {
        missing: sqlEnv.missing,
      });
      process.exit(1);
    }
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const persistenceMode = isPostgresConfigured() ? 'postgres' : 'local-store';
  const demoAllowed = isDemoModeAllowed();

  // Mount Driver Platform API
  app.use(
    '/api',
    createApiRouter({
      mode: persistenceMode,
      allowDemoMode: demoAllowed,
    })
  );

  if (!isProduction) {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    // In Vite 8 middlewareMode with HMR/WS disabled, /@vite/client still runs
    // transport.connect() against port 24678, throwing "WebSocket closed without opened."
    // Skip only that connect call so updateStyle/removeStyle/createHotContext stay intact.
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (!result) return next();
        const patched = result.code.replace(
          'transport.connect(createHMRHandler(handleMessage));',
          '/* HMR WebSocket disabled in middleware mode */'
        );
        res.setHeader('Cache-Control', 'no-cache');
        res.type('application/javascript').send(patched);
      } catch (err) {
        next(err);
      }
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    log('info', 'Saa9vi Driver Platform API listening', {
      port: PORT,
      appMode,
      persistenceMode,
      demoModeAllowed: demoAllowed,
      liveSaa9viIntegrationEnabled: false,
    });
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('info', `Received ${signal}; shutting down API gracefully`);

    server.close(async () => {
      try {
        await closePool();
        log('info', 'PostgreSQL pool closed cleanly');
        process.exit(0);
      } catch (err) {
        log('error', 'Error closing PostgreSQL pool during shutdown', {
          error: err instanceof Error ? err.message : 'unknown',
        });
        process.exit(1);
      }
    });

    setTimeout(() => {
      log('error', 'Forced shutdown after timeout');
      process.exit(1);
    }, 10_000).unref();
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

startServer().catch((err) => {
  log('error', 'API failed to start', { error: err instanceof Error ? err.message : 'unknown' });
  process.exit(1);
});
