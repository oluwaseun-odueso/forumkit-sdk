import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { ForumIdentityConfig } from '@forumkit/types';
import type { HostProfile } from '../../src/lib/host-profile';

const getState = jest.fn<(...a: unknown[]) => Promise<unknown>>();
const setIdentity = jest.fn<(...a: unknown[]) => Promise<void>>();
const requestUpload = jest.fn<(...a: unknown[]) => Promise<unknown>>();
const confirmUpload = jest.fn<(...a: unknown[]) => Promise<unknown>>();
const deleteAttachment = jest.fn<(...a: unknown[]) => Promise<unknown>>();

jest.unstable_mockModule('../../src/repositories/user', () => ({
  getHostIdentityState: getState,
  setHostIdentity: setIdentity,
}));
jest.unstable_mockModule('../../src/services/storage', () => ({ requestUpload, confirmUpload, deleteAttachment }));

const { syncHostIdentity, resetHostIdentityThrottle, changedHostManagedFields } = await import(
  '../../src/services/host-identity'
);

const BOTH: ForumIdentityConfig = { displayName: 'host', avatar: 'host' };
const PROFILE: HostProfile = {
  displayName: 'Ada Lovelace',
  avatar: { sourceId: 'img-2', url: 'https://cdn.example/a.png?sig=1' },
};

function setup(profile: HostProfile | null = PROFILE) {
  const fetchHostProfile = jest.fn(async () =>
    profile ? { ok: true as const, value: profile } : { ok: false as const, code: 'unreachable' as const },
  );
  const deps = {
    db: {} as never,
    storage: {} as never,
    config: { publicApiUrl: 'http://api', storageMaxFileSizeBytes: 1e7, storageAllowedMimeTypes: ['image/png'] },
    fetchHostProfile,
  };
  const target = { forumId: 'f1', userId: 'u1', accessToken: 'tok', identity: BOTH };
  return { deps, target, fetchHostProfile };
}

const realFetch = global.fetch;

function stubFetch(): jest.Mock {
  const mock = jest.fn(async (url: unknown) =>
    String(url).includes('cdn.example')
      ? new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } })
      : new Response(null, { status: 200 }),
  );
  global.fetch = mock as unknown as typeof fetch;
  return mock;
}

beforeEach(() => {
  jest.clearAllMocks();
  resetHostIdentityThrottle();
  getState.mockResolvedValue({ displayName: 'Member', avatarPath: null, hostAvatarSourceId: null });
  requestUpload.mockResolvedValue({
    ok: true,
    value: {
      attachment: { id: 'att-new' },
      upload: { uploadUrl: 'http://s3/put', uploadMethod: 'PUT', uploadHeaders: {}, expiresAt: new Date() },
    },
  });
  confirmUpload.mockResolvedValue({ ok: true, value: {} });
});

afterEach(() => {
  global.fetch = realFetch;
});

describe('syncHostIdentity', () => {
  it('updates the name and imports the picture', async () => {
    stubFetch();
    const { deps, target } = setup();
    expect(await syncHostIdentity(deps, target)).toBe(true);
    expect(setIdentity).toHaveBeenCalledWith(deps.db, 'u1', { displayName: 'Ada Lovelace' });
    expect(setIdentity).toHaveBeenCalledWith(deps.db, 'u1', {
      avatarPath: '/forums/f1/attachments/att-new/raw',
      hostAvatarSourceId: 'img-2',
    });
  });

  it('does nothing in user mode', async () => {
    const { deps, target, fetchHostProfile } = setup();
    expect(await syncHostIdentity(deps, { ...target, identity: { displayName: 'user', avatar: 'user' } })).toBe(false);
    expect(fetchHostProfile).not.toHaveBeenCalled();
  });

  it('only touches the host-managed field', async () => {
    stubFetch();
    const { deps, target } = setup();
    await syncHostIdentity(deps, { ...target, identity: { displayName: 'host', avatar: 'user' } });
    expect(requestUpload).not.toHaveBeenCalled();
    expect(setIdentity).toHaveBeenCalledTimes(1);
  });

  it('skips the download when the source id is unchanged', async () => {
    const fetchMock = stubFetch();
    getState.mockResolvedValue({
      displayName: 'Ada Lovelace',
      avatarPath: '/forums/f1/attachments/att-old/raw',
      hostAvatarSourceId: 'img-2',
    });
    const { deps, target } = setup();
    expect(await syncHostIdentity(deps, target)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(setIdentity).not.toHaveBeenCalled();
  });

  it('deletes the previous copy when the picture changes', async () => {
    stubFetch();
    getState.mockResolvedValue({
      displayName: 'Ada Lovelace',
      avatarPath: '/forums/f1/attachments/att-old/raw',
      hostAvatarSourceId: 'img-1',
    });
    const { deps, target } = setup();
    await syncHostIdentity(deps, target);
    expect(deleteAttachment).toHaveBeenCalledWith(deps.db, deps.storage, 'att-old', 'u1', 'member');
  });

  it('keeps the old picture when the download fails', async () => {
    global.fetch = jest.fn(async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    getState.mockResolvedValue({
      displayName: 'Ada Lovelace',
      avatarPath: '/forums/f1/attachments/att-old/raw',
      hostAvatarSourceId: 'img-1',
    });
    const { deps, target } = setup();
    expect(await syncHostIdentity(deps, target)).toBe(false);
    expect(setIdentity).not.toHaveBeenCalled();
    expect(deleteAttachment).not.toHaveBeenCalled();
  });

  it('clears the picture when the host removed it', async () => {
    getState.mockResolvedValue({
      displayName: 'Ada Lovelace',
      avatarPath: '/forums/f1/attachments/att-old/raw',
      hostAvatarSourceId: 'img-1',
    });
    const { deps, target } = setup({ displayName: 'Ada Lovelace', avatar: null });
    expect(await syncHostIdentity(deps, target)).toBe(true);
    expect(setIdentity).toHaveBeenCalledWith(deps.db, 'u1', { avatarPath: null, hostAvatarSourceId: null });
  });

  it('keeps current values when the host is unreachable', async () => {
    const { deps, target } = setup(null);
    expect(await syncHostIdentity(deps, target)).toBe(false);
    expect(setIdentity).not.toHaveBeenCalled();
  });

  it('swallows unexpected errors', async () => {
    const { deps, target } = setup();
    getState.mockRejectedValue(new Error('db down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(await syncHostIdentity(deps, target)).toBe(false);
  });

  it('throttles repeat syncs for the same user', async () => {
    stubFetch();
    const { deps, target, fetchHostProfile } = setup();
    await syncHostIdentity(deps, target);
    await syncHostIdentity(deps, target);
    expect(fetchHostProfile).toHaveBeenCalledTimes(1);
  });
});

describe('changedHostManagedFields', () => {
  const current = { displayName: 'Ada', avatarPath: '/p' };

  it('allows unchanged echoes', () => {
    expect(changedHostManagedFields(BOTH, current, { displayName: 'Ada', avatarPath: '/p' })).toEqual([]);
  });

  it('flags changed host-managed fields', () => {
    expect(changedHostManagedFields(BOTH, current, { displayName: 'Bob', avatarPath: '/q' })).toEqual([
      'displayName',
      'avatarUrl',
    ]);
  });

  it('ignores fields that are user-managed or omitted', () => {
    expect(changedHostManagedFields(undefined, current, { displayName: 'Bob', avatarPath: '/q' })).toEqual([]);
    expect(changedHostManagedFields(BOTH, current, { displayName: 'Ada' })).toEqual([]);
  });
});
