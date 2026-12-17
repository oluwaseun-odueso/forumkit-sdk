import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import type { FastifyInstance } from 'fastify';
import type { DB } from '../../src/db';
import { buildTestApp, createTestForum, makeHostToken, makeSessionToken, auth, cleanupForum } from '../helpers';

let app: FastifyInstance;
let db: DB;
let forumId: string;

beforeAll(async () => {
  ({ app, db } = await buildTestApp());
  const forum = await createTestForum(app);
  forumId = forum.id;
});

afterAll(async () => {
  await cleanupForum(db, forumId);
  await app.close();
  await db.end();
});

describe('POST /auth/session', () => {
  it('exchanges a valid admin host JWT for a session token', async () => {
    const token = makeHostToken({ sub: 'admin-001', name: 'Admin', role: 'admin', forumId });
    const res = await app.inject({
      method: 'POST',
      url: '/auth/session',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(typeof body['sessionToken']).toBe('string');
    expect((body['sessionToken'] as string).split('.').length).toBe(3);
    expect(body['role']).toBe('admin');
    expect(typeof body['userId']).toBe('string');
    expect(typeof body['expiresIn']).toBe('number');
  });

  it('exchanges a valid member host JWT for a session token', async () => {
    const token = makeHostToken({ sub: 'user-001', name: 'Alice', role: 'member', forumId });
    const res = await app.inject({
      method: 'POST',
      url: '/auth/session',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body['role']).toBe('member');
  });

  it('rejects a session token (not a host JWT)', async () => {
    const sessionTok = makeSessionToken({ sub: 'admin-001', forumId, role: 'admin' });
    const res = await app.inject({
      method: 'POST',
      url: '/auth/session',
      headers: { authorization: `Bearer ${sessionTok}` },
    });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body['error']).toBe('host_jwt_required');
  });

  it('returns 401 when Authorization header is missing', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/session' });
    expect(res.statusCode).toBe(401);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body['error']).toBe('missing_token');
  });

  it('returns 401 for a tampered token', async () => {
    const token = makeHostToken({ sub: 'admin-001', name: 'Admin', role: 'admin', forumId });
    const parts = token.split('.');
    const tampered = `${parts[0]}.${parts[1]}.invalidsig`;
    const res = await app.inject({
      method: 'POST',
      url: '/auth/session',
      headers: { authorization: `Bearer ${tampered}` },
    });
    expect(res.statusCode).toBe(401);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body['error']).toBe('invalid_token');
  });
});

describe('POST /auth/session display name sync', () => {
  type SessionBody = { sessionToken: string; displayName: string; avatarUrl: string | null };

  async function startSession(sub: string, name: string): Promise<SessionBody> {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/session',
      headers: auth(makeHostToken({ sub, name, role: 'member', forumId })),
    });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.body) as SessionBody;
  }

  it('returns the display name and avatar in the session response', async () => {
    const body = await startSession('sync-user-1', 'Alice Doe');
    expect(body.displayName).toBe('Alice Doe');
    expect(body.avatarUrl).toBeNull();
  });

  it('follows the host name until the user edits it', async () => {
    await startSession('sync-user-2', 'Old Name');
    const body = await startSession('sync-user-2', 'New Name');
    expect(body.displayName).toBe('New Name');
  });

  it('keeps a name the user edited, across later sessions', async () => {
    const first = await startSession('sync-user-3', 'Host Name');
    const patch = await app.inject({
      method: 'PATCH',
      url: `/forums/${forumId}/me`,
      headers: auth(first.sessionToken),
      payload: { displayName: 'Chosen Name' },
    });
    expect(patch.statusCode).toBe(200);
    const body = await startSession('sync-user-3', 'Host Name Changed');
    expect(body.displayName).toBe('Chosen Name');
  });

  it('does not pin the host name when only the bio is edited', async () => {
    const first = await startSession('sync-user-4', 'Host Name');
    await app.inject({
      method: 'PATCH',
      url: `/forums/${forumId}/me`,
      headers: auth(first.sessionToken),
      payload: { displayName: 'Host Name', bio: 'hello' },
    });
    const body = await startSession('sync-user-4', 'Renamed In Host');
    expect(body.displayName).toBe('Renamed In Host');
  });

  it('never overwrites an existing name with an empty host claim', async () => {
    await startSession('sync-user-5', 'Real Name');
    const body = await startSession('sync-user-5', '');
    expect(body.displayName).toBe('Real Name');
  });

  it('falls back to "Member" for a new user whose host token has no name', async () => {
    const body = await startSession('sync-user-6', '');
    expect(body.displayName).toBe('Member');
  });
});

describe('DELETE /auth/session', () => {
  it('returns 204 (stateless logout)', async () => {
    const sessionTok = makeSessionToken({ sub: 'admin-001', forumId, role: 'admin' });
    const res = await app.inject({
      method: 'DELETE',
      url: '/auth/session',
      headers: auth(sessionTok),
    });
    expect(res.statusCode).toBe(204);
  });
});

describe('session token on a protected route', () => {
  it('returns 404 (not 401) when session token is used on a protected route', async () => {
    const sessionTok = makeSessionToken({ sub: 'admin-001', forumId, role: 'admin' });
    const res = await app.inject({
      method: 'PATCH',
      url: '/forums/00000000-0000-0000-0000-000000000000',
      headers: auth(sessionTok),
      payload: {},
    });
    expect(res.statusCode).toBe(404);
  });
});
