import type { Config } from './config';
import type { DB } from './db';
import type { AIAdapters } from '@forumkit/ai';
import type { StorageAdapter } from '@forumkit/storage';
import type { AuthPayload } from '@forumkit/types';
import type { FetchHostProfile } from './lib/host-profile';

declare module 'fastify' {
  interface FastifyInstance {
    db: DB;
    config: Config;
    ai: AIAdapters;
    storage: StorageAdapter;
    hostProfile: FetchHostProfile | null;
  }
  interface FastifyRequest {
    jwtPayload: AuthPayload;
  }
}
