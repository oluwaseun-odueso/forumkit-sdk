import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { loadConfig } from '../../src/config';

const BASE = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  STORAGE_S3_BUCKET: 'b',
  STORAGE_S3_REGION: 'r',
  STORAGE_S3_ACCESS_KEY_ID: 'k',
  STORAGE_S3_SECRET_ACCESS_KEY: 's',
};
const AUTH_KEYS = [
  'FORUM_SECRET_KEY',
  'COGNITO_USER_POOL_ID',
  'COGNITO_CLIENT_ID',
  'AUTH_SERVICE_URL',
  'AUTH_SERVICE_TOKEN',
  'AUTH_VERIFY_URL',
  'AUTH_VERIFY_SERVICE_TOKEN',
];

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = { ...process.env };
  for (const k of AUTH_KEYS) delete process.env[k];
  Object.assign(process.env, BASE);
});

afterEach(() => {
  process.env = saved as NodeJS.ProcessEnv;
});

describe('loadConfig auth requirements', () => {
  it('requires a secret when no Cognito or auth service is configured', () => {
    expect(() => loadConfig()).toThrow(/FORUM_SECRET_KEY/);
  });

  it('works without a secret when Cognito is configured', () => {
    process.env['COGNITO_USER_POOL_ID'] = 'pool';
    process.env['COGNITO_CLIENT_ID'] = 'client';
    expect(loadConfig().forumSecretKey).toBeNull();
  });

  it('works without a secret when the auth service is configured', () => {
    process.env['AUTH_SERVICE_URL'] = 'https://auth.example.com/';
    process.env['AUTH_SERVICE_TOKEN'] = 'tok';
    const config = loadConfig();
    expect(config.forumSecretKey).toBeNull();
    expect(config.authVerifyUrl).toBe('https://auth.example.com');
    expect(config.authVerifyServiceToken).toBe('tok');
  });

  it('still accepts the older AUTH_VERIFY_* names', () => {
    process.env['AUTH_VERIFY_URL'] = 'https://auth.example.com';
    process.env['AUTH_VERIFY_SERVICE_TOKEN'] = 'tok';
    const config = loadConfig();
    expect(config.authVerifyUrl).toBe('https://auth.example.com');
    expect(config.authVerifyServiceToken).toBe('tok');
  });

  it('prefers AUTH_SERVICE_* over AUTH_VERIFY_*', () => {
    process.env['AUTH_SERVICE_URL'] = 'https://new.example.com';
    process.env['AUTH_SERVICE_TOKEN'] = 'new';
    process.env['AUTH_VERIFY_URL'] = 'https://old.example.com';
    process.env['AUTH_VERIFY_SERVICE_TOKEN'] = 'old';
    const config = loadConfig();
    expect(config.authVerifyUrl).toBe('https://new.example.com');
    expect(config.authVerifyServiceToken).toBe('new');
  });

  it('rejects an auth service URL that has a path', () => {
    process.env['FORUM_SECRET_KEY'] = 'abc';
    process.env['AUTH_SERVICE_URL'] = 'https://auth.example.com/api';
    expect(() => loadConfig()).toThrow(/no path/);
  });

  it('still reads the secret when set', () => {
    process.env['FORUM_SECRET_KEY'] = 'abc';
    expect(loadConfig().forumSecretKey).toBe('abc');
  });
});
