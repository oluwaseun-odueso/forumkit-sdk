import { describe, it, expect, jest } from '@jest/globals';
import { loadInfisicalSecrets } from '../../src/lib/infisical';

const BOOT = {
  INFISICAL_CLIENT_ID: 'id',
  INFISICAL_CLIENT_SECRET: 'shh',
  INFISICAL_PROJECT_ID: 'proj',
  INFISICAL_ENVIRONMENT: 'prod',
};

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status });

function fakeFetch(...responses: Array<Response | Error>): typeof fetch {
  const queue = [...responses];
  return jest.fn(async () => {
    const next = queue.shift();
    if (!next) throw new Error('unexpected call');
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
}

describe('loadInfisicalSecrets', () => {
  it('does nothing and makes no request when not configured', async () => {
    const fetchFn = fakeFetch();
    const env: Record<string, string | undefined> = { INFISICAL_CLIENT_ID: 'id' };
    const result = await loadInfisicalSecrets(env, fetchFn);
    expect(result).toEqual({ ok: true, value: null });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('applies only allowed keys and overrides existing env', async () => {
    const env: Record<string, string | undefined> = { ...BOOT, AUTH_VERIFY_SERVICE_TOKEN: 'old' };
    const fetchFn = fakeFetch(
      json(200, { accessToken: 'tok' }),
      json(200, {
        secrets: [
          { secretKey: 'AUTH_VERIFY_SERVICE_TOKEN', secretValue: 'new' },
          { secretKey: 'DATABASE_URL', secretValue: 'postgres://x' },
          { secretKey: 'NODE_OPTIONS', secretValue: '--evil' },
        ],
      }),
    );
    const result = await loadInfisicalSecrets(env, fetchFn);
    expect(result).toEqual({ ok: true, value: ['AUTH_VERIFY_SERVICE_TOKEN'] });
    expect(env['AUTH_VERIFY_SERVICE_TOKEN']).toBe('new');
    expect(env['NODE_OPTIONS']).toBeUndefined();
    expect(env['DATABASE_URL']).toBeUndefined();
  });

  it('maps a 401 on login to unauthorized', async () => {
    const result = await loadInfisicalSecrets({ ...BOOT }, fakeFetch(json(401, {})));
    expect(result).toEqual({ ok: false, code: 'unauthorized' });
  });

  it('maps a 403 on secrets to unauthorized', async () => {
    const result = await loadInfisicalSecrets(
      { ...BOOT },
      fakeFetch(json(200, { accessToken: 'tok' }), json(403, {})),
    );
    expect(result).toEqual({ ok: false, code: 'unauthorized' });
  });

  it('maps network failure to unreachable', async () => {
    const result = await loadInfisicalSecrets({ ...BOOT }, fakeFetch(new Error('ENOTFOUND')));
    expect(result).toEqual({ ok: false, code: 'unreachable' });
  });

  it('maps a malformed body to bad_response', async () => {
    const result = await loadInfisicalSecrets({ ...BOOT }, fakeFetch(json(200, {})));
    expect(result).toEqual({ ok: false, code: 'bad_response' });
  });
});
