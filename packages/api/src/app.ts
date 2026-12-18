import Fastify from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { createRequire } from 'module';
import type { Config } from './config';
import type { DB } from './db';
import { buildAdapters } from '@forumkit/ai';
import { buildStorageAdapter } from '@forumkit/storage';
import { realtimeRoutes } from './routes/realtime';
import { buildHostProfileFetcher } from './lib/host-profile';

const require = createRequire(import.meta.url);
import { authRoutes } from './routes/auth';
import { forumsRoutes } from './routes/forums';
import { threadsRoutes } from './routes/threads';
import { commentsRoutes } from './routes/comments';
import { searchRoutes } from './routes/search';
import { aiRoutes, composeAiRoutes } from './routes/ai';
import { moderationRoutes } from './routes/moderation';
import { attachmentsRoutes } from './routes/attachments';
import { usersRoutes } from './routes/users';
import { draftsRoutes } from './routes/drafts';
import { notificationsRoutes } from './routes/notifications';
import { gifsRoutes } from './routes/gifs';

export async function buildApp(config: Config, db: DB): Promise<ReturnType<typeof Fastify>> {
  const app = Fastify({
    logger:
      config.nodeEnv === 'development'
        ? { level: config.logLevel, transport: { target: require.resolve('pino-pretty'), options: { colorize: true } } }
        : { level: config.logLevel },
    trustProxy: config.trustProxy,
  });

  // ── Plugins ──────────────────────────────────────────────────────
  await app.register(cors, {
    origin: true,
    credentials: true,
  });

  // Generous default — a forum is a click-heavy surface (votes, saves, feed
  // pagination, WS reconnects, composer autosave) and most of that traffic
  // is harmless. A handful of write-heavy/expensive routes set their own
  // stricter `config.rateLimit` override below instead of tightening this
  // global number for everyone.
  await app.register(rateLimit, {
    max: 600,
    timeWindow: '1 minute',
  });

  await app.register(websocket);

  // ── Decorators — make db, config, AI adapters, and storage available on every request ───
  app.decorate('db', db);
  app.decorate('config', config);
  app.decorate('ai', await buildAdapters(config));
  app.decorate('storage', await buildStorageAdapter(config));
  app.decorate('hostProfile', buildHostProfileFetcher(config));

  // ── Routes ───────────────────────────────────────────────────────
  await app.register(authRoutes, { prefix: '/auth' });
  await app.register(forumsRoutes, { prefix: '/forums' });
  await app.register(threadsRoutes, { prefix: '/forums' });
  await app.register(commentsRoutes, { prefix: '/threads' });
  await app.register(searchRoutes, { prefix: '/forums' });
  await app.register(aiRoutes, { prefix: '/threads' });
  await app.register(composeAiRoutes, { prefix: '/forums' });
  await app.register(moderationRoutes, { prefix: '/moderation' });
  await app.register(attachmentsRoutes, { prefix: '/forums' });
  await app.register(usersRoutes, { prefix: '/forums' });
  await app.register(realtimeRoutes, { prefix: '/forums' });
  await app.register(draftsRoutes, { prefix: '/forums' });
  await app.register(notificationsRoutes, { prefix: '/forums' });
  await app.register(gifsRoutes, { prefix: '/forums' });

  // ── Health check ─────────────────────────────────────────────────
  app.get('/health', async () => ({ status: 'ok', timestamp: new Date().toISOString() }));

  // ── Global error handlers ────────────────────────────────────────
  // Ensures every error response — Fastify-generated or unhandled — uses
  // the standard ErrorResponse shape: { error, message, statusCode }.
  app.setNotFoundHandler((_request, reply) => {
    void reply.status(404).send({
      error: 'not_found',
      message: 'The requested route does not exist',
      statusCode: 404,
    });
  });

  app.setErrorHandler((err, request, reply) => {
    const statusCode = err.statusCode ?? 500;

    if (statusCode >= 500) {
      request.log.error({ err }, 'Unhandled server error');
    }

    void reply.status(statusCode).send({
      error: err.code ?? 'internal_error',
      message: statusCode >= 500 ? 'An unexpected error occurred' : err.message,
      statusCode,
    });
  });

  return app;
}
