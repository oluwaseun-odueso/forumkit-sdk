import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticate } from '../middleware/auth';
import * as userRepo from '../repositories/user';
import * as threadRepo from '../repositories/thread';
import * as commentRepo from '../repositories/comment';
import * as profileActivityService from '../services/profile-activity';
import * as notificationService from '../services/notification';
import { getForumById } from '../repositories/forum';
import { changedHostManagedFields } from '../services/host-identity';
import { publish, forumRoom } from '../lib/realtime';
import { toRelativeMediaPath } from '../lib/attachment-url';

type UserRow = { id: string; role: 'member' | 'moderator' | 'admin' };

async function resolveUser(request: FastifyRequest): Promise<UserRow | null> {
  const payload = request.jwtPayload;
  const rows = await request.server.db<UserRow[]>`
    SELECT id, role FROM users
    WHERE external_id = ${payload.sub}
      AND forum_id    = ${payload.forumId}
  `;
  return rows[0] ?? null;
}

const updateProfileSchema = z.object({
  displayName: z.string().min(1).max(100),
  bio: z.string().max(500).nullable().optional(),
  avatarUrl: z.string().max(600).nullable().optional(),
  bannerUrl: z.string().max(600).nullable().optional(),
  socialLinks: z
    .array(z.object({ platform: z.string().max(50), url: z.string().max(600) }))
    .max(20)
    .optional(),
});

const updateThemeSchema = z.object({
  themePreference: z.enum(['light', 'dark']).nullable(),
});

const updateNotificationPrefsSchema = z.object({
  commentReply: z.boolean(),
  share: z.boolean(),
  vote: z.boolean(),
  moderationReport: z.boolean(),
});

const activityQuerySchema = z.object({
  scope: z.enum(['overview', 'posts', 'comments', 'saved', 'upvoted', 'downvoted']),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  sort: z.enum(['new', 'top']).default('new'),
  contentType: z.enum(['all', 'posts', 'comments']).default('all'),
});

// Same shape as activityQuerySchema above, minus 'saved' — used only by the
// public GET /:forumId/users/:userId/activity route below. Saved posts are
// a private bookmark list, not something to expose on someone else's
// profile, so the enum itself refuses that scope rather than relying on
// the client to simply not ask for it.
const publicActivityQuerySchema = z.object({
  scope: z.enum(['overview', 'posts', 'comments', 'upvoted', 'downvoted']),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  sort: z.enum(['new', 'top']).default('new'),
  contentType: z.enum(['all', 'posts', 'comments']).default('all'),
});

export async function usersRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:forumId/me', { preHandler: authenticate }, async (request, reply) => {
    const { forumId } = request.params as { forumId: string };
    const user = await resolveUser(request);
    if (!user) {
      return reply.status(401).send({
        error: 'session_not_initialised',
        message: 'Call POST /auth/session first',
        statusCode: 401,
      });
    }

    const [profile, postKarma, commentKarma, notificationPrefs] = await Promise.all([
      userRepo.findProfileById(request.server.db, request.server.config.publicApiUrl, user.id),
      threadRepo.getThreadKarma(request.server.db, forumId, user.id),
      commentRepo.getCommentKarma(request.server.db, forumId, user.id),
      notificationService.getNotificationPrefs(request.server.db, user.id),
    ]);
    if (!profile) {
      return reply.status(404).send({ error: 'user_not_found', message: 'User not found', statusCode: 404 });
    }

    return reply.status(200).send({ ...profile, postKarma, commentKarma, notificationPrefs, role: user.role });
  });

  app.patch('/:forumId/me', { preHandler: authenticate }, async (request, reply) => {
    const { forumId } = request.params as { forumId: string };
    const user = await resolveUser(request);
    if (!user) {
      return reply.status(401).send({
        error: 'session_not_initialised',
        message: 'Call POST /auth/session first',
        statusCode: 401,
      });
    }

    const parsed = updateProfileSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'invalid_body',
        message: parsed.error.issues.map(i => i.message).join(', '),
        statusCode: 400,
      });
    }

    const [forum, current] = await Promise.all([
      getForumById(request.server.db, forumId),
      userRepo.getHostIdentityState(request.server.db, user.id),
    ]);
    const blocked = current
      ? changedHostManagedFields(forum?.config.identity, current, {
          displayName: parsed.data.displayName,
          avatarPath: toRelativeMediaPath(request.server.config.publicApiUrl, parsed.data.avatarUrl),
        })
      : [];
    if (blocked.length > 0) {
      return reply.status(422).send({
        error: 'profile_field_host_managed',
        message: `Managed by the host app and cannot be changed here: ${blocked.join(', ')}`,
        statusCode: 422,
      });
    }

    const [updated, postKarma, commentKarma] = await Promise.all([
      userRepo.updateProfile(request.server.db, request.server.config.publicApiUrl, user.id, {
        displayName: parsed.data.displayName,
        bio: parsed.data.bio,
        avatarUrl: parsed.data.avatarUrl,
        bannerUrl: parsed.data.bannerUrl,
        socialLinks: parsed.data.socialLinks,
      }),
      threadRepo.getThreadKarma(request.server.db, forumId, user.id),
      commentRepo.getCommentKarma(request.server.db, forumId, user.id),
    ]);

    if (!updated) {
      return reply.status(404).send({ error: 'user_not_found', message: 'User not found', statusCode: 404 });
    }

    publish(forumRoom(forumId), {
      type: 'user.updated',
      payload: { userId: user.id, displayName: updated.displayName, avatarUrl: updated.avatarUrl ?? null },
    });
    return reply.status(200).send({ ...updated, postKarma, commentKarma });
  });

  /**
   * PATCH /forums/:forumId/me/theme
   *
   * Separate from the main profile PATCH above so the Display Mode toggle
   * (in the account menu or Settings) can apply instantly on click, rather
   * than being gated behind the profile form's own "Save" button.
   */
  app.patch('/:forumId/me/theme', { preHandler: authenticate }, async (request, reply) => {
    const user = await resolveUser(request);
    if (!user) {
      return reply.status(401).send({
        error: 'session_not_initialised',
        message: 'Call POST /auth/session first',
        statusCode: 401,
      });
    }

    const parsed = updateThemeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'invalid_body',
        message: parsed.error.issues.map(i => i.message).join(', '),
        statusCode: 400,
      });
    }

    await userRepo.updateThemePreference(request.server.db, user.id, parsed.data.themePreference);
    return reply.status(200).send({ themePreference: parsed.data.themePreference });
  });

  /**
   * PATCH /forums/:forumId/me/notification-prefs
   *
   * Same "applies instantly, not gated behind a Save button" pattern as the
   * theme toggle above — each switch in Settings fires this directly.
   */
  app.patch('/:forumId/me/notification-prefs', { preHandler: authenticate }, async (request, reply) => {
    const user = await resolveUser(request);
    if (!user) {
      return reply.status(401).send({
        error: 'session_not_initialised',
        message: 'Call POST /auth/session first',
        statusCode: 401,
      });
    }

    const parsed = updateNotificationPrefsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'invalid_body',
        message: parsed.error.issues.map(i => i.message).join(', '),
        statusCode: 400,
      });
    }

    await notificationService.updateNotificationPrefs(request.server.db, user.id, parsed.data);
    return reply.status(200).send(parsed.data);
  });

  /**
   * GET /forums/:forumId/me/activity
   * Backs the profile's Overview/Posts/Comments/Saved/Upvoted/Downvoted tabs.
   */
  app.get('/:forumId/me/activity', { preHandler: authenticate }, async (request, reply) => {
    const { forumId } = request.params as { forumId: string };
    const user = await resolveUser(request);
    if (!user) {
      return reply.status(401).send({
        error: 'session_not_initialised',
        message: 'Call POST /auth/session first',
        statusCode: 401,
      });
    }

    const parsed = activityQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'invalid_query',
        message: parsed.error.issues.map((i) => i.message).join(', '),
        statusCode: 400,
      });
    }

    const result = await profileActivityService.getProfileActivity(
      request.server.db,
      request.server.config.publicApiUrl,
      forumId,
      user.id,
      parsed.data.scope,
      parsed.data.page,
      parsed.data.limit,
      parsed.data.sort,
      parsed.data.contentType,
    );

    return reply.status(200).send(result);
  });

  /**
   * GET /forums/:forumId/users/:userId
   * The public-profile counterpart to GET /:forumId/me above — same
   * response shape (profile fields + karma), but for an arbitrary member
   * instead of the caller. findProfileById already only selects
   * public-safe columns (no email, no role), so it's reused as-is here;
   * there's nothing extra to redact for a public view.
   */
  app.get('/:forumId/users/:userId', { preHandler: authenticate }, async (request, reply) => {
    const { forumId, userId } = request.params as { forumId: string; userId: string };

    const [profile, postKarma, commentKarma] = await Promise.all([
      userRepo.findProfileById(request.server.db, request.server.config.publicApiUrl, userId),
      threadRepo.getThreadKarma(request.server.db, forumId, userId),
      commentRepo.getCommentKarma(request.server.db, forumId, userId),
    ]);
    if (!profile) {
      return reply.status(404).send({ error: 'user_not_found', message: 'User not found', statusCode: 404 });
    }

    return reply.status(200).send({ ...profile, postKarma, commentKarma });
  });

  /**
   * GET /forums/:forumId/users/:userId/activity
   * Public counterpart to GET /:forumId/me/activity — same
   * Overview/Posts/Comments/Upvoted/Downvoted tabs, but 'saved' is not a
   * valid scope here (see publicActivityQuerySchema above) since someone's
   * saved-post list is private to them.
   */
  app.get('/:forumId/users/:userId/activity', { preHandler: authenticate }, async (request, reply) => {
    const { forumId, userId } = request.params as { forumId: string; userId: string };

    const parsed = publicActivityQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'invalid_query',
        message: parsed.error.issues.map((i) => i.message).join(', '),
        statusCode: 400,
      });
    }

    const result = await profileActivityService.getProfileActivity(
      request.server.db,
      request.server.config.publicApiUrl,
      forumId,
      userId,
      parsed.data.scope,
      parsed.data.page,
      parsed.data.limit,
      parsed.data.sort,
      parsed.data.contentType,
    );

    return reply.status(200).send(result);
  });
}
