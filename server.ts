import express, { type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getStandingsSynced, isGeminiSyncConfigured } from './server/molodechnoSync.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

// Lightweight in-memory IP rate limiter & forced-refresh cooldown
const ipBuckets = new Map<string, { count: number; resetAt: number }>();
let lastForceSyncAt = 0;

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function checkRateLimit(key: string, limit: number, windowMs: number): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const bucket = ipBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    ipBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }
  if (bucket.count >= limit) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
  }
  bucket.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '128kb' }));

  // Iframe-compatible security headers (no X-Frame-Options)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, googleSyncConfigured: isGeminiSyncConfigured() });
  });

  // Public cached Belarus First League standings + last 5 matches auto-sync
  app.get('/api/standings/auto', async (req: Request, res: Response) => {
    const rate = checkRateLimit(`standings:${getClientIp(req)}`, 30, 60_000);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: 'Слишком много запросов. Повторите через минуту.' });
      return;
    }

    const wantFresh = req.query.refresh === '1';
    let forceFresh = false;
    if (wantFresh) {
      const elapsed = Date.now() - lastForceSyncAt;
      if (elapsed >= 60_000) {
        lastForceSyncAt = Date.now();
        forceFresh = true;
      }
    }

    try {
      const payload = await getStandingsSynced(forceFresh);
      res.json(payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Ошибка синхронизации таблицы.';
      res.status(503).json({ error: message });
    }
  });

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API-маршрут не найден.' });
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get(/.*/, (_req: Request, res: Response) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build not found');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`FC Molodechno portal server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
