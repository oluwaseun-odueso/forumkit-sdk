import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { createRealtimeClient, type RealtimeClient } from '@forumkit/shared';
import type { WSMessage } from '@forumkit/types';
import { useSession } from '../session/SessionContext';

type MessageHandler = (message: WSMessage) => void;

type RealtimeValue = {
  onMessage: (handler: MessageHandler) => () => void;
  onResync: (handler: () => void) => () => void;
  subscribeToThread: (threadId: string) => () => void;
};

const RealtimeContext = createContext<RealtimeValue | null>(null);

// One socket for the whole forum; screens attach handlers via the hooks below.
export function RealtimeProvider({ children }: { children: ReactNode }) {
  const session = useSession();
  const ready = session.status === 'ready';
  const { apiUrl, forumId, setProfile } = session;
  const userId = session.status === 'ready' ? session.userId : null;
  const messageHandlers = useRef(new Set<MessageHandler>());
  const resyncHandlers = useRef(new Set<() => void>());
  const clientRef = useRef<RealtimeClient | null>(null);
  const pendingThreads = useRef(new Map<string, number>());

  useEffect(() => {
    if (!ready) return;
    const client = createRealtimeClient({
      url: `${apiUrl.replace(/^http/, 'ws')}/forums/${forumId}/ws`,
      onMessage: message => {
        if (message.type === 'user.updated' && message.payload.userId === userId) {
          setProfile({ displayName: message.payload.displayName, avatarUrl: message.payload.avatarUrl });
        }
        messageHandlers.current.forEach(handler => handler(message));
      },
      onResync: () => resyncHandlers.current.forEach(handler => handler()),
    });
    clientRef.current = client;
    const unsubscribers = [...pendingThreads.current.keys()].map(id => client.subscribeToThread(id));
    const appState = AppState.addEventListener('change', next => { if (next === 'active') client.recheck(); });
    return () => {
      appState.remove();
      unsubscribers.forEach(unsubscribe => unsubscribe());
      client.stop();
      clientRef.current = null;
    };
  }, [ready, apiUrl, forumId, userId, setProfile]);

  const value = useMemo<RealtimeValue>(() => ({
    onMessage: handler => {
      messageHandlers.current.add(handler);
      return () => { messageHandlers.current.delete(handler); };
    },
    onResync: handler => {
      resyncHandlers.current.add(handler);
      return () => { resyncHandlers.current.delete(handler); };
    },
    subscribeToThread: threadId => {
      pendingThreads.current.set(threadId, (pendingThreads.current.get(threadId) ?? 0) + 1);
      const unsubscribe = clientRef.current?.subscribeToThread(threadId);
      return () => {
        const left = (pendingThreads.current.get(threadId) ?? 1) - 1;
        if (left > 0) pendingThreads.current.set(threadId, left);
        else pendingThreads.current.delete(threadId);
        unsubscribe?.();
      };
    },
  }), []);

  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}

function useRealtime(): RealtimeValue {
  const ctx = useContext(RealtimeContext);
  if (ctx === null) throw new Error('Realtime hooks must be used inside RealtimeProvider');
  return ctx;
}

export function useLiveMessages(handler: MessageHandler): void {
  const { onMessage } = useRealtime();
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => onMessage(message => latest.current(message)), [onMessage]);
}

// Runs after a reconnect or an oversized relayed event: refetch what the screen shows.
export function useLiveResync(handler: () => void): void {
  const { onResync } = useRealtime();
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => onResync(() => latest.current()), [onResync]);
}

export function useLiveThread(threadId: string): void {
  const { subscribeToThread } = useRealtime();
  useEffect(() => subscribeToThread(threadId), [subscribeToThread, threadId]);
}
