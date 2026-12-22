import { ok, err, type Result } from './result';

export type InfisicalError = 'unauthorized' | 'unreachable' | 'bad_response';

type Env = Record<string, string | undefined>;

const TIMEOUT_MS = 10_000;
const DEFAULT_URL = 'https://app.infisical.com';

// Only these keys are applied. DATABASE_URL stays in the env file because
// migrations run before the server starts.
export const INFISICAL_ALLOWED_KEYS: readonly string[] = [
  'AUTH_VERIFY_URL',
  'AUTH_VERIFY_SERVICE_TOKEN',
  'HOST_PROFILE_URL',
  'HOST_PROFILE_FIELDS',
  'OPENROUTER_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'PERSPECTIVE_API_KEY',
  'GIPHY_API_KEY',
  'STORAGE_S3_ENDPOINT',
  'STORAGE_S3_BUCKET',
  'STORAGE_S3_REGION',
  'STORAGE_S3_ACCESS_KEY_ID',
  'STORAGE_S3_SECRET_ACCESS_KEY',
];

type Bootstrap = { url: string; clientId: string; clientSecret: string; projectId: string; environment: string };

export function readBootstrap(env: Env): Bootstrap | null {
  const clientId = env['INFISICAL_CLIENT_ID'];
  const clientSecret = env['INFISICAL_CLIENT_SECRET'];
  const projectId = env['INFISICAL_PROJECT_ID'];
  const environment = env['INFISICAL_ENVIRONMENT'];
  if (!clientId || !clientSecret || !projectId || !environment) return null;
  const url = (env['INFISICAL_URL'] || DEFAULT_URL).replace(/\/+$/, '');
  return { url, clientId, clientSecret, projectId, environment };
}

async function request(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Result<unknown, InfisicalError>> {
  let response: Response;
  try {
    response = await fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return err('unreachable');
  }
  if (response.status === 401 || response.status === 403) return err('unauthorized');
  if (!response.ok) return err('unreachable');
  try {
    return ok(await response.json());
  } catch {
    return err('bad_response');
  }
}

async function login(fetchFn: typeof fetch, b: Bootstrap): Promise<Result<string, InfisicalError>> {
  const res = await request(fetchFn, `${b.url}/api/v1/auth/universal-auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: b.clientId, clientSecret: b.clientSecret }),
  });
  if (!res.ok) return res;
  const token = (res.value as { accessToken?: unknown } | null)?.accessToken;
  return typeof token === 'string' && token ? ok(token) : err('bad_response');
}

async function fetchSecrets(
  fetchFn: typeof fetch,
  b: Bootstrap,
  accessToken: string,
): Promise<Result<Record<string, string>, InfisicalError>> {
  const query = new URLSearchParams({
    workspaceId: b.projectId,
    environment: b.environment,
    secretPath: '/',
  });
  const res = await request(fetchFn, `${b.url}/api/v3/secrets/raw?${query}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return res;
  const list = (res.value as { secrets?: unknown } | null)?.secrets;
  if (!Array.isArray(list)) return err('bad_response');
  const out: Record<string, string> = {};
  for (const item of list as Array<{ secretKey?: unknown; secretValue?: unknown }>) {
    if (typeof item.secretKey === 'string' && typeof item.secretValue === 'string') {
      out[item.secretKey] = item.secretValue;
    }
  }
  return ok(out);
}

/**
 * Loads allowed secrets from Infisical into `env`. Returns the applied key
 * names (never values), or null when Infisical is not configured.
 */
export async function loadInfisicalSecrets(
  env: Env = process.env,
  fetchFn: typeof fetch = fetch,
): Promise<Result<string[] | null, InfisicalError>> {
  const bootstrap = readBootstrap(env);
  if (!bootstrap) return ok(null);

  const token = await login(fetchFn, bootstrap);
  if (!token.ok) return token;
  const secrets = await fetchSecrets(fetchFn, bootstrap, token.value);
  if (!secrets.ok) return secrets;

  const applied: string[] = [];
  for (const key of INFISICAL_ALLOWED_KEYS) {
    const value = secrets.value[key];
    if (value) {
      env[key] = value;
      applied.push(key);
    }
  }
  return ok(applied);
}

const MESSAGES: Record<InfisicalError, string> = {
  unauthorized: 'Infisical rejected the machine identity credentials or project access',
  unreachable: 'Infisical could not be reached',
  bad_response: 'Infisical returned an unexpected response',
};

/** Start-up wrapper: fails fast in production, warns and falls back in development. */
export async function bootstrapSecrets(
  env: Env = process.env,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const result = await loadInfisicalSecrets(env, fetchFn);
  if (result.ok) {
    if (result.value) {
      console.info(`[infisical] loaded ${result.value.length} secret(s): ${result.value.join(', ')}`);
    }
    return;
  }
  const message = `[infisical] ${MESSAGES[result.code]} (${result.code})`;
  if (env['NODE_ENV'] === 'production') {
    console.error(`${message}; refusing to start`);
    process.exit(1);
  }
  console.warn(`${message}; continuing with plain environment variables`);
}
