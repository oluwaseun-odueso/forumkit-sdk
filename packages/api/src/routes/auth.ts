import type { FastifyInstance } from 'fastify';
import type { HostJWTPayload, UserRole } from '@forumkit/types';
import { authenticate } from '../middleware/auth';
import { signSessionToken } from '../lib/session';
import { resolveMediaUrl } from '../lib/attachment-url';
import { publish, forumRoom } from '../lib/realtime';
import * as userRepo from '../repositories/user';
import { getForumById } from '../repositories/forum';
import { isHostManaged, syncHostIdentity } from '../services/host-identity';
import type { ForumIdentityConfig } from '@forumkit/types';

const IDENTITY_SYNC_BUDGET_MS = 6000;
const USER_IDENTITY: ForumIdentityConfig = { displayName: 'user', avatar: 'user' };

function bearerToken(header: string | undefined): string | null {
  return header?.startsWith('Bearer ') ? header.slice(7) : null;
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  /**
   * POST /auth/session
   * Exchange a host-application JWT for a ForumKit session token.
   */
  app.post(
    '/session',
    { preHandler: authenticate },
    async (request, reply) => {
      // This endpoint only accepts host JWTs — session tokens cannot be exchanged
      // for new session tokens (that would be circular). Guard against misuse.
      const rawPayload = request.jwtPayload as unknown;
      if (!('name' in (rawPayload as object))) {
        return reply.status(400).send({
          error: 'host_jwt_required',
          message: 'This endpoint requires a host application JWT, not a session token',
          statusCode: 400,
        });
      }
      const payload = rawPayload as HostJWTPayload;

      type UserRow = {
        id: string;
        role: string;
        banned_at: Date | null;
        display_name: string;
        avatar_url: string | null;
      };

      // Upsert from JWT claims. The name syncs only until the user edits it,
      // and an empty claim never overwrites an existing name.
      const user = await request.server.db<UserRow[]>`
        INSERT INTO users (external_id, forum_id, display_name, email, role)
        VALUES (
          ${payload.sub},
          ${payload.forumId},
          COALESCE(NULLIF(${payload.name}::text, ''), 'Member'),
          ${payload.email},
          ${payload.role}
        )
        ON CONFLICT (external_id, forum_id)
        DO UPDATE SET
          display_name = CASE
            WHEN users.display_name_customised THEN users.display_name
            ELSE COALESCE(NULLIF(${payload.name}::text, ''), users.display_name)
          END,
          email        = EXCLUDED.email,
          role         = EXCLUDED.role
        RETURNING id, role, banned_at, display_name, avatar_url
      `.then((rows) => rows[0]);

      if (!user) {
        return reply.status(500).send({
          error: 'session_creation_failed',
          message: 'Failed to create session',
          statusCode: 500,
        });
      }

      if (user.banned_at) {
        return reply.status(403).send({
          error: 'user_banned',
          message: 'This account has been banned',
          statusCode: 403,
        });
      }

      const forum = await getForumById(request.server.db, payload.forumId);
      const identity = forum?.config.identity ?? USER_IDENTITY;
      const accessToken = bearerToken(request.headers.authorization);
      if (accessToken && isHostManaged(identity)) {
        const sync = syncHostIdentity(
          {
            db: request.server.db,
            storage: request.server.storage,
            config: request.server.config,
            fetchHostProfile: request.server.hostProfile,
          },
          { forumId: payload.forumId, userId: user.id, accessToken, identity },
        );
        // Bounded wait so sign-in never hangs on the host; the sync finishes in the background.
        await Promise.race([sync, new Promise((resolve) => setTimeout(resolve, IDENTITY_SYNC_BUDGET_MS))]);
        const refreshed = await userRepo.getHostIdentityState(request.server.db, user.id);
        if (refreshed) {
          const changed = refreshed.displayName !== user.display_name || refreshed.avatarPath !== user.avatar_url;
          user.display_name = refreshed.displayName;
          user.avatar_url = refreshed.avatarPath;
          if (changed) {
            publish(forumRoom(payload.forumId), {
              type: 'user.updated',
              payload: {
                userId: user.id,
                displayName: user.display_name,
                avatarUrl: resolveMediaUrl(request.server.config.publicApiUrl, user.avatar_url),
              },
            });
          }
        }
      }

      const { forumSecretKey } = request.server.config;
      // No secret: a Cognito/auth-service host sends its own token on every request.
      const sessionToken = forumSecretKey ? signSessionToken(
        {
          sub: payload.sub,
          forumId: payload.forumId,
          role: user.role as UserRole,
          exp: Math.floor(Date.now() / 1000) + request.server.config.sessionTtlMinutes * 60,
        },
        forumSecretKey,
      ) : null;

      return reply.status(200).send({
        sessionToken,
        userId: user.id,
        role: user.role,
        expiresIn: request.server.config.sessionTtlMinutes * 60,
        displayName: user.display_name,
        avatarUrl: resolveMediaUrl(request.server.config.publicApiUrl, user.avatar_url),
        identity,
      });
    },
  );

  /**
   * DELETE /auth/session
   * Invalidate current session (client-side operation — tokens are stateless).
   */
  app.delete('/session', async (_request, reply) => {
    return reply.status(204).send();
  });
}
