import { jest, describe, it, expect, beforeEach, afterAll } from '@jest/globals';
import type { FastifyRequest, FastifyReply } from 'fastify';

// Mocked before the module under test is imported — this test exercises
// *our* branching/fallback logic, not aws-jwt-verify's own crypto, which
// is a separately-maintained AWS library, not something to re-test here.
const verify = jest.fn<(token: string) => Promise<Record<string, unknown>>>();
const create = jest.fn(() => ({ verify }));

jest.unstable_mockModule('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create },
}));

const { authenticate, optionalAuthenticate } = await import('../../src/middleware/auth');

const TEST_USER_POOL_ID = 'us-east-1_testPool123';

const VALID_CLAIMS = {
  sub: 'cognito-internal-uuid', // deliberately NOT what external_id should become
  'custom:psos_user_id': 'test-user-42',
  email: 'alice@example.test',
  name: 'Alice',
  iat: 1,
  exp: Math.floor(Date.now() / 1000) + 600,
};

const AUTH_VERIFY_URL = 'https://auth.test';

const COGNITO_ISS =`https://cognito-idp.us-east-1.amazonaws.com/${TEST_USER_POOL_ID}`;

function makeCognitoToken(claims: object = {}): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  // Signature is never actually checked — the mocked verify() is what
  // decides pass/fail, matching how the real aws-jwt-verify would reject
  // a bad signature before our code ever sees the claims.
  const body = Buffer.from(JSON.stringify({ iss: COGNITO_ISS, ...claims })).toString('base64url');
  return `${header}.${body}.fake-signature`;
}

function makeRequest(opts: {
  token?: string;
  cognitoUserPoolId?: string | null;
  authService?: boolean;
  dbRows?: { forum_id: string }[];
  body?: unknown;
}) {
  const db = jest.fn(() => Promise.resolve(opts.dbRows ?? []));
  const req = {
    headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
    body: opts.body,
    server: {
      config: {
        forumSecretKey: 'unit-test-secret',
        // 'in' check, not ?? — a test explicitly passing null (meaning
        // "not configured") must not fall back to the default.
        cognitoUserPoolId: 'cognitoUserPoolId' in opts ? opts.cognitoUserPoolId : TEST_USER_POOL_ID,
        cognitoClientId: 'test-client-id',
        authVerifyUrl: opts.authService ? AUTH_VERIFY_URL : null,
        authVerifyServiceToken: opts.authService ? 'test-service-token' : null,
      },
      db,
    },
    jwtPayload: undefined as unknown,
    log: { warn: () => {} },
  };
  return req as unknown as FastifyRequest & { jwtPayload: unknown; body: unknown };
}

function makeReply() {
  let code = 200;
  let sent: unknown = null;
  const reply = {
    status(c: number) { code = c; return reply; },
    send(b: unknown) { sent = b; return reply; },
    get statusCode() { return code; },
    get body() { return sent; },
  };
  return reply as unknown as FastifyReply & { statusCode: number; body: unknown };
}

beforeEach(() => {
  verify.mockReset();
  create.mockClear();
});

describe('authenticate — Cognito', () => {
  it('accepts a valid Cognito token and resolves forumId from an existing users row', async () => {
    verify.mockResolvedValue(VALID_CLAIMS);
    const req = makeRequest({ token: makeCognitoToken(), dbRows: [{ forum_id: 'forum-existing' }] });
    const reply = makeReply();
    await authenticate(req, reply);

    expect(reply.statusCode).toBe(200);
    const payload = req.jwtPayload as { sub: string; forumId: string; role: string; email: string };
    expect(payload.sub).toBe('test-user-42'); // custom:psos_user_id, NOT claims.sub
    expect(payload.forumId).toBe('forum-existing');
    expect(payload.role).toBe('member');
    expect(payload.email).toBe('alice@example.test');
  });

  it('rejects a token missing custom:psos_user_id', async () => {
    verify.mockResolvedValue({ ...VALID_CLAIMS, 'custom:psos_user_id': undefined });
    const req = makeRequest({ token: makeCognitoToken({ 'custom:psos_user_id': undefined }) });
    const reply = makeReply();
    await authenticate(req, reply);
    expect(reply.statusCode).toBe(401);
  });

  it('falls back to a client-supplied forumId when no users row exists yet', async () => {
    verify.mockResolvedValue(VALID_CLAIMS);
    const req = makeRequest({ token: makeCognitoToken(), dbRows: [], body: { forumId: 'forum-from-body' } });
    const reply = makeReply();
    await authenticate(req, reply);

    expect(reply.statusCode).toBe(200);
    expect((req.jwtPayload as { forumId: string }).forumId).toBe('forum-from-body');
  });

  it('returns 401 when no users row exists and no forumId is in the body either', async () => {
    verify.mockResolvedValue(VALID_CLAIMS);
    const req = makeRequest({ token: makeCognitoToken(), dbRows: [] });
    const reply = makeReply();
    await authenticate(req, reply);
    expect(reply.statusCode).toBe(401);
  });

  it('returns 401 when the same external_id ambiguously belongs to multiple forums', async () => {
    verify.mockResolvedValue(VALID_CLAIMS);
    const req = makeRequest({
      token: makeCognitoToken(),
      dbRows: [{ forum_id: 'forum-a' }, { forum_id: 'forum-b' }],
    });
    const reply = makeReply();
    await authenticate(req, reply);
    expect(reply.statusCode).toBe(401);
  });

  it('returns 401 when aws-jwt-verify rejects the token (bad signature/expired)', async () => {
    verify.mockRejectedValue(new Error('signature verification failed'));
    const req = makeRequest({ token: makeCognitoToken() });
    const reply = makeReply();
    await authenticate(req, reply);
    expect(reply.statusCode).toBe(401);
  });

  it('falls through to the host-JWT path (and fails) when Cognito is not configured', async () => {
    const req = makeRequest({ token: makeCognitoToken(), cognitoUserPoolId: null });
    const reply = makeReply();
    await authenticate(req, reply);
    // Not a Cognito-shaped HS256 host JWT either, so this must fail as invalid —
    // the point is it never reaches the (unconfigured) Cognito path at all.
    expect(reply.statusCode).toBe(401);
    expect(verify).not.toHaveBeenCalled();
  });
});

describe('optionalAuthenticate — Cognito', () => {
  it('accepts a valid Cognito token the same way authenticate does', async () => {
    verify.mockResolvedValue(VALID_CLAIMS);
    const req = makeRequest({ token: makeCognitoToken(), dbRows: [{ forum_id: 'forum-existing' }] });
    const reply = makeReply();
    await optionalAuthenticate(req, reply);
    expect((req.jwtPayload as { forumId: string } | undefined)?.forumId).toBe('forum-existing');
  });

  it('does nothing when no Authorization header is present', async () => {
    const req = makeRequest({});
    const reply = makeReply();
    await optionalAuthenticate(req, reply);
    expect(req.jwtPayload).toBeUndefined();
    expect(reply.statusCode).toBe(200);
  });
});

describe('authenticate — Cognito via auth service', () => {
  const realFetch = globalThis.fetch;
  const fetchMock = jest.fn<typeof fetch>();

  const respond = (status: number, body: unknown) =>
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));

  beforeEach(() => {
    fetchMock.mockReset();
    globalThis.fetch = fetchMock;
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  it('uses the user id from the auth service, not the token claims', async () => {
    respond(200, { issuer: COGNITO_ISS, sub: 'cognito-sub', userId: 'host-user-7' });
    const req = makeRequest({
      token: makeCognitoToken({ name: 'Alice', email: 'alice@example.test' }),
      authService: true,
      dbRows: [{ forum_id: 'forum-existing' }],
    });
    const reply = makeReply();
    await authenticate(req, reply);

    expect(reply.statusCode).toBe(200);
    const payload = req.jwtPayload as { sub: string; name: string; email: string; forumId: string };
    expect(payload.sub).toBe('host-user-7');
    expect(payload.name).toBe('Alice');
    expect(payload.email).toBe('alice@example.test');
    expect(payload.forumId).toBe('forum-existing');
    expect(verify).not.toHaveBeenCalled(); // the direct Cognito check is skipped
  });

  it('calls verify with the service token and the user access token', async () => {
    respond(200, { userId: 'host-user-7' });
    const token = makeCognitoToken();
    await authenticate(makeRequest({ token, authService: true, dbRows: [{ forum_id: 'f' }] }), makeReply());

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${AUTH_VERIFY_URL}/v1/session/verify`);
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer test-service-token');
    expect(JSON.parse(String(init?.body))).toEqual({ accessToken: token });
  });

  it('never uses the email as the display name', async () => {
    respond(200, { userId: 'host-user-7' });
    const req = makeRequest({
      token: makeCognitoToken({ name: undefined, email: 'alice@example.test' }),
      authService: true,
      dbRows: [{ forum_id: 'f' }],
    });
    await authenticate(req, makeReply());
    expect((req.jwtPayload as { name: string }).name).toBe('');
  });

  it.each([
    ['rejects the token', 401, { error: 'invalid_token' }, 401, 'invalid_token'],
    ['says the user has no linked account', 403, { error: 'identity_not_linked' }, 403, 'identity_not_linked'],
    ['answers 5xx', 503, { error: 'provider_unavailable' }, 503, 'auth_unavailable'],
    ['answers without a userId', 200, {}, 503, 'auth_unavailable'],
  ])('maps the failure when the auth service %s', async (_case, status, body, expectedStatus, expectedError) => {
    respond(status, body);
    const reply = makeReply();
    await authenticate(makeRequest({ token: makeCognitoToken(), authService: true, dbRows: [{ forum_id: 'f' }] }), reply);
    expect(reply.statusCode).toBe(expectedStatus);
    expect((reply.body as { error: string }).error).toBe(expectedError);
  });

  it('returns 503, not 401, when the auth service cannot be reached', async () => {
    fetchMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    const reply = makeReply();
    await authenticate(makeRequest({ token: makeCognitoToken(), authService: true, dbRows: [{ forum_id: 'f' }] }), reply);
    expect(reply.statusCode).toBe(503);
    expect((reply.body as { error: string }).error).toBe('auth_unavailable');
  });

  it('works with the auth service even when no Cognito pool is configured', async () => {
    respond(200, { userId: 'host-user-7' });
    const req = makeRequest({
      token: makeCognitoToken(),
      cognitoUserPoolId: null,
      authService: true,
      dbRows: [{ forum_id: 'f' }],
    });
    const reply = makeReply();
    await authenticate(req, reply);
    expect(reply.statusCode).toBe(200);
    expect((req.jwtPayload as { sub: string }).sub).toBe('host-user-7');
  });
});
