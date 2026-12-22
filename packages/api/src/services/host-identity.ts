import type { DB } from '../db';
import type { ForumIdentityConfig } from '@forumkit/types';
import type { StorageAdapter } from '@forumkit/storage';
import type { FetchHostProfile, HostProfile } from '../lib/host-profile';
import { rawAttachmentUrl, toRelativeMediaPath } from '../lib/attachment-url';
import * as userRepo from '../repositories/user';
import * as storageService from './storage';

const SYNC_INTERVAL_MS = 5 * 60 * 1000;
const AVATAR_DOWNLOAD_TIMEOUT_MS = 5000;
const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
const ATTACHMENT_ID_PATTERN = /\/attachments\/([^/]+)\/raw$/;

const lastSyncedAt = new Map<string, number>();

export type HostIdentityDeps = {
  db: DB;
  storage: StorageAdapter;
  config: { publicApiUrl: string; storageMaxFileSizeBytes: number; storageAllowedMimeTypes: string[] };
  fetchHostProfile: FetchHostProfile | null;
};

export type HostIdentityTarget = {
  forumId: string;
  userId: string;
  accessToken: string;
  identity: ForumIdentityConfig;
};

export function isHostManaged(identity: ForumIdentityConfig | undefined): boolean {
  return identity?.displayName === 'host' || identity?.avatar === 'host';
}

// Copies the host picture into forum storage; returns the stored relative path.
async function importAvatar(
  deps: HostIdentityDeps,
  target: HostIdentityTarget,
  avatar: NonNullable<HostProfile['avatar']>,
): Promise<string | null> {
  const download = await fetch(avatar.url, { signal: AbortSignal.timeout(AVATAR_DOWNLOAD_TIMEOUT_MS) });
  const mimeType = download.headers.get('content-type')?.split(';')[0]?.trim() ?? '';
  if (!download.ok || !mimeType.startsWith('image/')) return null;

  const bytes = Buffer.from(await download.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > AVATAR_MAX_BYTES) return null;

  const requested = await storageService.requestUpload(deps.db, deps.storage, deps.config, {
    forumId: target.forumId,
    uploaderId: target.userId,
    filename: 'avatar',
    mimeType,
    byteSize: bytes.byteLength,
    purpose: 'avatar',
  });
  if (!requested.ok) return null;

  const { attachment, upload } = requested.value;
  const put = await fetch(upload.uploadUrl, {
    method: upload.uploadMethod,
    headers: upload.uploadHeaders,
    body: bytes,
    signal: AbortSignal.timeout(AVATAR_DOWNLOAD_TIMEOUT_MS),
  });
  if (!put.ok) return null;

  const confirmed = await storageService.confirmUpload(deps.db, deps.storage, attachment.id, target.userId, {
    width: null,
    height: null,
  });
  if (!confirmed.ok) return null;
  return toRelativeMediaPath(deps.config.publicApiUrl, rawAttachmentUrl(deps.config.publicApiUrl, target.forumId, attachment.id)) ?? null;
}

async function removeAvatarFile(deps: HostIdentityDeps, userId: string, avatarPath: string | null): Promise<void> {
  const id = avatarPath?.match(ATTACHMENT_ID_PATTERN)?.[1];
  if (!id) return;
  await storageService.deleteAttachment(deps.db, deps.storage, id, userId, 'member');
}

async function syncAvatar(
  deps: HostIdentityDeps,
  target: HostIdentityTarget,
  profile: HostProfile,
  state: userRepo.HostIdentityState,
): Promise<boolean> {
  if (!profile.avatar) {
    if (!state.avatarPath) return false;
    await userRepo.setHostIdentity(deps.db, target.userId, { avatarPath: null, hostAvatarSourceId: null });
    await removeAvatarFile(deps, target.userId, state.avatarPath);
    return true;
  }
  if (profile.avatar.sourceId === state.hostAvatarSourceId && state.avatarPath) return false;

  const path = await importAvatar(deps, target, profile.avatar);
  if (!path) return false;
  await userRepo.setHostIdentity(deps.db, target.userId, {
    avatarPath: path,
    hostAvatarSourceId: profile.avatar.sourceId,
  });
  await removeAvatarFile(deps, target.userId, state.avatarPath);
  return true;
}

async function syncProfile(deps: HostIdentityDeps, target: HostIdentityTarget, profile: HostProfile): Promise<boolean> {
  const state = await userRepo.getHostIdentityState(deps.db, target.userId);
  if (!state) return false;

  let changed = false;
  if (target.identity.displayName === 'host' && profile.displayName && profile.displayName !== state.displayName) {
    await userRepo.setHostIdentity(deps.db, target.userId, { displayName: profile.displayName });
    changed = true;
  }
  if (target.identity.avatar === 'host' && (await syncAvatar(deps, target, profile, state))) changed = true;
  return changed;
}

/**
 * Pulls host-owned name/picture into the user row. Never throws: on any
 * failure the previously synced values stay. Resolves true when something changed.
 */
export async function syncHostIdentity(deps: HostIdentityDeps, target: HostIdentityTarget): Promise<boolean> {
  if (!deps.fetchHostProfile || !isHostManaged(target.identity)) return false;

  const last = lastSyncedAt.get(target.userId);
  if (last !== undefined && Date.now() - last < SYNC_INTERVAL_MS) return false;

  try {
    const fetched = await deps.fetchHostProfile(target.accessToken);
    if (!fetched.ok) {
      console.warn('[host-identity] profile fetch failed for %s: %s', target.userId, fetched.code);
      return false;
    }
    const changed = await syncProfile(deps, target, fetched.value);
    lastSyncedAt.set(target.userId, Date.now());
    return changed;
  } catch (e) {
    console.error('[host-identity] sync failed for %s: %o', target.userId, e);
    return false;
  }
}

export function resetHostIdentityThrottle(): void {
  lastSyncedAt.clear();
}

// Host-managed fields a profile edit tries to change; unchanged echoes are fine.
export function changedHostManagedFields(
  identity: ForumIdentityConfig | undefined,
  current: { displayName: string; avatarPath: string | null },
  edit: { displayName: string; avatarPath?: string | null | undefined },
): string[] {
  const fields: string[] = [];
  if (identity?.displayName === 'host' && edit.displayName !== current.displayName) fields.push('displayName');
  if (identity?.avatar === 'host' && edit.avatarPath !== undefined && edit.avatarPath !== current.avatarPath) {
    fields.push('avatarUrl');
  }
  return fields;
}
