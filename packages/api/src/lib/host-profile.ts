import { ok, err, type Result } from './result';

// Dot paths into the host's profile JSON, e.g. { "firstName": "user.first_name" }.
export type HostProfileFields = {
  displayName?: string;
  firstName?: string;
  lastName?: string;
  avatarId?: string;
  avatarUrl?: string;
};

export type HostProfile = {
  displayName: string | null;
  avatar: { sourceId: string; url: string } | null;
};

export type HostProfileError = 'unreachable' | 'rejected' | 'invalid_response';

export type FetchHostProfile = (accessToken: string) => Promise<Result<HostProfile, HostProfileError>>;

const FETCH_TIMEOUT_MS = 5000;

function pick(body: unknown, path: string | undefined): unknown {
  if (!path) return undefined;
  let node: unknown = body;
  for (const key of path.split('.')) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// Signed URLs change on every request, so without an explicit id the stable
// part (origin + path, no query) identifies the picture.
function stableUrlId(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url;
  }
}

export function parseHostProfile(body: unknown, fields: HostProfileFields): HostProfile {
  const direct = text(pick(body, fields.displayName));
  const first = text(pick(body, fields.firstName));
  const last = text(pick(body, fields.lastName));
  const url = text(pick(body, fields.avatarUrl));
  const id = text(pick(body, fields.avatarId));
  return {
    displayName: direct ?? ([first, last].filter(Boolean).join(' ') || null),
    avatar: url ? { sourceId: id ?? stableUrlId(url), url } : null,
  };
}

export function buildHostProfileFetcher(config: {
  hostProfileUrl: string | null;
  hostProfileFields: HostProfileFields;
}): FetchHostProfile | null {
  const { hostProfileUrl, hostProfileFields } = config;
  if (!hostProfileUrl) return null;

  return async (accessToken) => {
    let response: Response;
    try {
      response = await fetch(hostProfileUrl, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      return err('unreachable');
    }
    if (!response.ok) return err('rejected');
    const body: unknown = await response.json().catch(() => undefined);
    if (body === undefined) return err('invalid_response');
    return ok(parseHostProfile(body, hostProfileFields));
  };
}
