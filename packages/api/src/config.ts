import type { AIProvider, EmbeddingProvider, ModerationProvider } from '@forumkit/types';
import type { HostProfileFields } from './lib/host-profile';

function required(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

function optional(key: string, fallback: string): string {
  return process.env[key] ?? fallback;
}

function optionalNumber(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  if (isNaN(parsed)) throw new Error(`Environment variable ${key} must be a number`);
  return parsed;
}

export type Config = {
  databaseUrl: string;
  databasePoolUrl: string;
  // Null when the host authenticates through Cognito / an auth service only.
  forumSecretKey: string | null;
  port: number;
  publicApiUrl: string;
  logLevel: string;
  nodeEnv: string;
  sessionTtlMinutes: number;
  maxPostLength: number;
  aiProvider: AIProvider;
  openaiApiKey: string | null;
  anthropicApiKey: string | null;
  openrouterApiKey: string | null;
  aiModel: string | null;
  aiAskModel: string | null;
  moderationProvider: ModerationProvider;
  perspectiveApiKey: string | null;
  embeddingProvider: EmbeddingProvider;
  embeddingDimension: number;
  storageS3Endpoint: string | null;
  storageS3Bucket: string;
  storageS3Region: string;
  storageS3AccessKeyId: string;
  storageS3SecretAccessKey: string;
  storageMaxFileSizeBytes: number;
  storageAllowedMimeTypes: string[];
  giphyApiKey: string | null;
  cognitoUserPoolId: string | null;
  cognitoClientId: string | null;
  authVerifyUrl: string | null;
  authVerifyServiceToken: string | null;
  hostProfileUrl: string | null;
  hostProfileFields: HostProfileFields;
  trustProxy: number | false;
};

const DEFAULT_HOST_PROFILE_FIELDS: HostProfileFields = {
  firstName: 'first_name',
  lastName: 'last_name',
  avatarUrl: 'avatar_url',
};

function loadHostProfileFields(): HostProfileFields {
  const raw = process.env['HOST_PROFILE_FIELDS'];
  if (!raw) return DEFAULT_HOST_PROFILE_FIELDS;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) throw new Error('not an object');
    return parsed as HostProfileFields;
  } catch (e) {
    throw new Error(`HOST_PROFILE_FIELDS must be a JSON object of dot paths: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function loadConfig(): Config {
  const config = buildConfig();
  assertAuthConfigured(config);
  return config;
}

function assertAuthConfigured(config: Config): void {
  const cognito = Boolean(config.cognitoUserPoolId && config.cognitoClientId);
  const authService = Boolean(config.authVerifyUrl && config.authVerifyServiceToken);
  if (!config.forumSecretKey && !cognito && !authService) {
    throw new Error(
      'Set FORUM_SECRET_KEY, or configure Cognito (COGNITO_USER_POOL_ID + COGNITO_CLIENT_ID) or AUTH_SERVICE_URL + AUTH_SERVICE_TOKEN',
    );
  }
}

function firstEnv(...keys: string[]): string | null {
  for (const key of keys) {
    const value = process.env[key];
    if (value) return value;
  }
  return null;
}

// AUTH_VERIFY_* are the older names, still accepted.
function authServiceUrl(): string | null {
  const raw = firstEnv('AUTH_SERVICE_URL', 'AUTH_VERIFY_URL');
  if (!raw) return null;
  const url = raw.replace(/\/+$/, '');
  let path = '';
  try {
    path = new URL(url).pathname;
  } catch {
    throw new Error('AUTH_SERVICE_URL must be a valid URL');
  }
  if (path && path !== '/') {
    throw new Error('AUTH_SERVICE_URL must be a base URL with no path (the server appends /v1/session/verify)');
  }
  return url;
}

function buildConfig(): Config {
  return {
    databaseUrl: required('DATABASE_URL'),
    databasePoolUrl: optional('DATABASE_POOL_URL', required('DATABASE_URL')),
    forumSecretKey: process.env['FORUM_SECRET_KEY'] || null,
    port: optionalNumber('PORT', 3000),
    publicApiUrl: optional('PUBLIC_API_URL', `http://localhost:${optionalNumber('PORT', 3000)}`),
    logLevel: optional('LOG_LEVEL', 'info'),
    nodeEnv: optional('NODE_ENV', 'development'),
    sessionTtlMinutes: optionalNumber('SESSION_TTL_MINUTES', 15),
    maxPostLength: optionalNumber('MAX_POST_LENGTH', 10000),
    aiProvider: optional('AI_PROVIDER', 'openrouter') as AIProvider,
    openaiApiKey: process.env['OPENAI_API_KEY'] ?? null,
    anthropicApiKey: process.env['ANTHROPIC_API_KEY'] ?? null,
    openrouterApiKey: process.env['OPENROUTER_API_KEY'] ?? null,
    aiModel: process.env['AI_MODEL'] ?? null,
    aiAskModel: process.env['AI_ASK_MODEL'] ?? null,
    moderationProvider: optional('MODERATION_PROVIDER', 'local') as ModerationProvider,
    perspectiveApiKey: process.env['PERSPECTIVE_API_KEY'] ?? null,
    embeddingProvider: optional('EMBEDDING_PROVIDER', 'local') as EmbeddingProvider,
    embeddingDimension: optionalNumber('EMBEDDING_DIMENSION', 384),
    storageS3Endpoint: process.env['STORAGE_S3_ENDPOINT'] ?? null,
    storageS3Bucket: required('STORAGE_S3_BUCKET'),
    storageS3Region: required('STORAGE_S3_REGION'),
    storageS3AccessKeyId: required('STORAGE_S3_ACCESS_KEY_ID'),
    storageS3SecretAccessKey: required('STORAGE_S3_SECRET_ACCESS_KEY'),
    storageMaxFileSizeBytes: optionalNumber('STORAGE_MAX_FILE_SIZE_BYTES', 26_214_400),
    storageAllowedMimeTypes: optional(
      'STORAGE_ALLOWED_MIME_TYPES',
      'image/png,image/jpeg,image/gif,image/webp,video/mp4,video/webm',
    ).split(','),
    giphyApiKey: process.env['GIPHY_API_KEY'] ?? null,
    cognitoUserPoolId: process.env['COGNITO_USER_POOL_ID'] ?? null,
    cognitoClientId: process.env['COGNITO_CLIENT_ID'] ?? null,
    // External auth service. When both are set, Cognito-issued tokens are
    // verified through it (it also maps the token to the host user id)
    // instead of directly against COGNITO_USER_POOL_ID.
    authVerifyUrl: authServiceUrl(),
    authVerifyServiceToken: firstEnv('AUTH_SERVICE_TOKEN', 'AUTH_VERIFY_SERVICE_TOKEN'),
    // Host profile endpoint (GET, called with the user's own access token) that
    // supplies name/picture for forums whose identity config is 'host'.
    hostProfileUrl: process.env['HOST_PROFILE_URL']?.replace(/\/+$/, '') || null,
    hostProfileFields: loadHostProfileFields(),
    // Hop count of reverse proxies (e.g. Caddy) in front of this server, so
    // Fastify/the rate limiter read the real client IP from X-Forwarded-For
    // instead of the proxy's. Off by default — a deployment with no reverse
    // proxy must not trust a client-supplied header at all.
    trustProxy: (() => {
      const raw = process.env['TRUST_PROXY'];
      if (!raw) return false;
      const parsed = parseInt(raw, 10);
      if (isNaN(parsed) || parsed < 1) {
        throw new Error('TRUST_PROXY must be a positive integer (number of trusted proxy hops)');
      }
      return parsed;
    })(),
  };
}
