import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ForumIdentityConfig, ForumKitConfig } from '@forumkit/types';
import { createSession } from '../api/auth';
import { createSessionRenewer, setTokenRefresher } from '@forumkit/shared';

type SessionBase =
  | { status: 'loading'; forumId: string; apiUrl: string; sessionToken: null; error: null }
  | { status: 'ready'; forumId: string; apiUrl: string; sessionToken: string; error: null }
  | { status: 'error'; forumId: string; apiUrl: string; sessionToken: null; error: string };

export type SessionState = SessionBase & {
  onLogout: (() => void) | undefined;
  platform: 'web' | 'native';
  // A renewal failed; the forum stays up and retries in the background.
  refreshFailed: boolean;
  // Own name/picture from the session response; null on older API servers.
  profile: { displayName: string; avatarUrl: string | null } | null;
  // Which profile fields the host app owns; the UI hides their editors.
  identity: ForumIdentityConfig;
};

const USER_IDENTITY: ForumIdentityConfig = { displayName: 'user', avatar: 'user' };

const SessionContext = createContext<SessionState | null>(null);

export function SessionProvider({ config, children }: { config: ForumKitConfig; children: ReactNode }) {
  const apiUrl = config.apiUrl ?? '';
  const platform = config.platform ?? 'web';
  const direct = config.useHostTokenDirectly ?? false;
  const [base, setBase] = useState<SessionBase>({
    status: 'loading', forumId: config.forumId, apiUrl, sessionToken: null, error: null,
  });
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [profile, setProfile] = useState<SessionState['profile']>(null);
  const [identity, setIdentity] = useState<ForumIdentityConfig>(USER_IDENTITY);
  // Latest config for the renewer's callbacks, so a new getToken identity doesn't restart it.
  const configRef = useRef(config);
  configRef.current = config;

  useEffect(() => {
    const { forumId } = config;
    setBase(s => (s.status === 'ready' && s.forumId === forumId && s.apiUrl === apiUrl
      ? s
      : { status: 'loading', forumId, apiUrl, sessionToken: null, error: null }));

    const renewer = createSessionRenewer({
      // The first call uses the token the host just handed us; later calls need a fresh one.
      fetchHostToken: (isRenewal) => (isRenewal && configRef.current.getToken
        ? configRef.current.getToken()
        : Promise.resolve(configRef.current.token)),
      exchange: (hostToken) => createSession(apiUrl, hostToken, forumId),
      direct,
      onSession: ({ sessionToken, result }) => {
        setRefreshFailed(false);
        setIdentity(result.identity ?? USER_IDENTITY);
        if (result.displayName !== undefined) setProfile({ displayName: result.displayName, avatarUrl: result.avatarUrl ?? null });
        setBase({ status: 'ready', forumId, apiUrl, sessionToken, error: null });
      },
      onFailure: (err) => {
        console.warn('[forumkit] session refresh failed', err);
        setRefreshFailed(true);
        const message = err instanceof Error ? err.message : 'Failed to create session';
        setBase(s => (s.status === 'ready' ? s : { status: 'error', forumId, apiUrl, sessionToken: null, error: message }));
      },
    });

    function handleVisibility() {
      if (document.visibilityState === 'visible') renewer.recheck();
    }

    document.addEventListener('visibilitychange', handleVisibility);
    setTokenRefresher(() => renewer.refresh(true));
    void renewer.refresh();

    return () => {
      renewer.stop();
      document.removeEventListener('visibilitychange', handleVisibility);
      setTokenRefresher(null);
    };
  }, [config.forumId, config.token, apiUrl, direct]);

  const value = useMemo<SessionState>(
    () => ({ ...base, onLogout: config.onLogout, platform, refreshFailed, profile, identity }),
    [base, config.onLogout, platform, refreshFailed, profile, identity],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionState {
  const ctx = useContext(SessionContext);
  if (ctx === null) throw new Error('useSession must be used inside SessionProvider');
  return ctx;
}
