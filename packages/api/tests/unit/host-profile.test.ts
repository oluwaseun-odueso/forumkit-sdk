import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { buildHostProfileFetcher, parseHostProfile } from '../../src/lib/host-profile';

const FIELDS = {
  firstName: 'first_name',
  lastName: 'last_name',
  avatarId: 'profile_image.id',
  avatarUrl: 'profile_image.signedUrl',
};

describe('parseHostProfile', () => {
  it('joins first and last name', () => {
    const p = parseHostProfile({ first_name: ' Ada ', last_name: 'Lovelace' }, FIELDS);
    expect(p.displayName).toBe('Ada Lovelace');
  });

  it('uses only the part that exists', () => {
    expect(parseHostProfile({ first_name: 'Ada' }, FIELDS).displayName).toBe('Ada');
    expect(parseHostProfile({ last_name: 'Lovelace' }, FIELDS).displayName).toBe('Lovelace');
  });

  it('returns null for a missing or blank name', () => {
    expect(parseHostProfile({}, FIELDS).displayName).toBeNull();
    expect(parseHostProfile({ first_name: '  ', last_name: '' }, FIELDS).displayName).toBeNull();
  });

  it('prefers a direct displayName path when configured', () => {
    const p = parseHostProfile({ nick: 'Ace', first_name: 'Ada' }, { ...FIELDS, displayName: 'nick' });
    expect(p.displayName).toBe('Ace');
  });

  it('reads nested avatar fields and uses the explicit id', () => {
    const p = parseHostProfile({ profile_image: { id: 'img-1', signedUrl: 'https://cdn.test/a.png?token=x' } }, FIELDS);
    expect(p.avatar).toEqual({ sourceId: 'img-1', url: 'https://cdn.test/a.png?token=x' });
  });

  it('falls back to the URL without its query string as the stable id', () => {
    const one = parseHostProfile({ profile_image: { signedUrl: 'https://cdn.test/a.png?token=1' } }, FIELDS);
    const two = parseHostProfile({ profile_image: { signedUrl: 'https://cdn.test/a.png?token=2' } }, FIELDS);
    expect(one.avatar?.sourceId).toBe('https://cdn.test/a.png');
    expect(one.avatar?.sourceId).toBe(two.avatar?.sourceId);
  });

  it('returns no avatar when the host has none', () => {
    expect(parseHostProfile({ first_name: 'Ada', profile_image: null }, FIELDS).avatar).toBeNull();
  });
});

describe('buildHostProfileFetcher', () => {
  const fetchMock = jest.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    jest.spyOn(globalThis, 'fetch').mockImplementation(fetchMock);
  });
  afterEach(() => { jest.restoreAllMocks(); });

  it('returns null when no URL is configured', () => {
    expect(buildHostProfileFetcher({ hostProfileUrl: null, hostProfileFields: FIELDS })).toBeNull();
  });

  it('sends the access token and parses the response', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ first_name: 'Ada', last_name: 'L' }), { status: 200 }));
    const fetchProfile = buildHostProfileFetcher({ hostProfileUrl: 'https://host.test/profile', hostProfileFields: FIELDS });
    const result = await fetchProfile!('tok-123');
    expect(result).toEqual({ ok: true, value: { displayName: 'Ada L', avatar: null } });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://host.test/profile');
    expect((init?.headers as Record<string, string>)['Authorization']).toBe('Bearer tok-123');
  });

  it.each([
    ['the host is unreachable', () => fetchMock.mockRejectedValue(new Error('ECONNREFUSED')), 'unreachable'],
    ['the host rejects the token', () => fetchMock.mockResolvedValue(new Response('{}', { status: 401 })), 'rejected'],
    ['the body is not JSON', () => fetchMock.mockResolvedValue(new Response('nope', { status: 200 })), 'invalid_response'],
  ])('returns an error code when %s', async (_name, arrange, code) => {
    arrange();
    const fetchProfile = buildHostProfileFetcher({ hostProfileUrl: 'https://host.test/profile', hostProfileFields: FIELDS });
    expect(await fetchProfile!('tok')).toEqual({ ok: false, code });
  });
});
