import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { createSession, createSessionRenewer, getMyProfile, setTokenRefresher } from '@forumkit/shared';
import type { ForumIdentityConfig, ForumKitConfig } from '@forumkit/types';

type SessionState =
  | { status: 'loading'; forumId: string; apiUrl: string; sessionToken: null; userId: null; role: null; error: null }
  | { status: 'ready'; forumId: string; apiUrl: string; sessionToken: string; userId: string; role: string; error: null }
  | { status: 'error'; forumId: string; apiUrl: string; sessionToken: null; userId: null; role: null; error: string };

// Cached here (not in Shell, which remounts per screen) so Avatar's fallback letter doesn't re-flash.
type MyProfileSummary = { displayName: string; avatarUrl: string | null };

type SessionContextValue = SessionState & {
  profile: MyProfileSummary | null;
  setProfile: (p: MyProfileSummary) => void;
  refreshFailed: boolean;
  // Profile fields the host app owns; their editors are hidden.
  identity: ForumIdentityConfig;
};

const USER_IDENTITY: ForumIdentityConfig = { displayName: 'user', avatar: 'user' };

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ config, children }: { config: ForumKitConfig; children: ReactNode }) {
  const apiUrl = config.apiUrl ?? '';
  const direct = config.useHostTokenDirectly ?? false;
  const [state, setState] = useState<SessionState>({
    status: 'loading', forumId: config.forumId, apiUrl, sessionToken: null, userId: null, role: null, error: null,
  });
  const [profile, setProfile] = useState<MyProfileSummary | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [identity, setIdentity] = useState<ForumIdentityConfig>(USER_IDENTITY);
  const configRef = useRef(config);
  configRef.current = config;

  useEffect(() => {
    const { forumId } = config;
    setState(s => (s.status === 'ready' && s.forumId === forumId && s.apiUrl === apiUrl
      ? s
      : { status: 'loading', forumId, apiUrl, sessionToken: null, userId: null, role: null, error: null }));

    const renewer = createSessionRenewer({
      fetchHostToken: (isRenewal) => (isRenewal && configRef.current.getToken
        ? configRef.current.getToken()
        : Promise.resolve(configRef.current.token)),
      exchange: (hostToken) => createSession(apiUrl, hostToken, forumId),
      direct,
      onSession: ({ sessionToken, result }) => {
        setRefreshFailed(false);
        setIdentity(result.identity ?? USER_IDENTITY);
        if (result.displayName !== undefined) setProfile({ displayName: result.displayName, avatarUrl: result.avatarUrl ?? null });
        setState({ status: 'ready', forumId, apiUrl, sessionToken, userId: result.userId, role: result.role, error: null });
      },
      onFailure: (err) => {
        console.warn('[forumkit] session refresh failed', err);
        setRefreshFailed(true);
        const message = err instanceof Error ? err.message : 'Failed to create session';
        setState(s => (s.status === 'ready'
          ? s
          : { status: 'error', forumId, apiUrl, sessionToken: null, userId: null, role: null, error: message }));
      },
    });

    // Timers can be suspended in the background; re-check on foreground.
    const appStateSub = AppState.addEventListener('change', next => {
      if (next === 'active') renewer.recheck();
    });
    setTokenRefresher(() => renewer.refresh(true));
    void renewer.refresh();

    return () => {
      renewer.stop();
      setTokenRefresher(null);
      appStateSub.remove();
    };
  }, [config.forumId, config.token, apiUrl, direct]);

  const token = state.status === 'ready' ? state.sessionToken : undefined;

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    getMyProfile(apiUrl, config.forumId, token).then(p => {
      if (!cancelled && p) setProfile({ displayName: p.displayName, avatarUrl: p.avatarUrl });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [apiUrl, config.forumId, token]);

  const value = useMemo<SessionContextValue>(
    () => ({ ...state, profile, setProfile, refreshFailed, identity }),
    [state, profile, refreshFailed, identity],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (ctx === null) throw new Error('useSession must be used inside SessionProvider');
  return ctx;
}
