import type { WSMessage } from '@forumkit/types';

const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;

type SocketLike = {
  readyState: number;
  send: (data: string) => void;
  close: () => void;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
};

export type RealtimeOptions = {
  url: string;
  onMessage: (message: WSMessage) => void;
  // Fires after a reconnect: events may have been missed, so refetch what's shown.
  onResync: () => void;
  // Overridable for tests.
  createSocket?: (url: string) => SocketLike;
};

export type RealtimeClient = {
  subscribeToThread: (threadId: string) => () => void;
  // Call when the app/tab returns to the foreground; replaces a dead socket.
  recheck: () => void;
  stop: () => void;
};

const OPEN = 1;

export function createRealtimeClient(opts: RealtimeOptions): RealtimeClient {
  const makeSocket = opts.createSocket ?? ((url: string) => new WebSocket(url) as unknown as SocketLike);
  const threads = new Map<string, number>();
  let socket: SocketLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let stopped = false;
  let hasConnected = false;

  function send(message: { type: 'subscribe' | 'unsubscribe'; threadId: string }): void {
    if (socket?.readyState === OPEN) socket.send(JSON.stringify(message));
  }

  function scheduleReconnect(): void {
    if (stopped || timer) return;
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** failures) * (0.5 + Math.random() / 2);
    failures += 1;
    timer = setTimeout(() => { timer = null; connect(); }, delay);
  }

  function handleOpen(): void {
    failures = 0;
    for (const threadId of threads.keys()) send({ type: 'subscribe', threadId });
    if (hasConnected) opts.onResync();
    hasConnected = true;
  }

  function connect(): void {
    if (stopped) return;
    const current = makeSocket(opts.url);
    socket = current;
    current.onopen = () => { if (socket === current) handleOpen(); };
    current.onmessage = (event) => {
      try {
        const message = JSON.parse(String(event.data)) as WSMessage;
        if (message.type === 'resync') opts.onResync();
        else opts.onMessage(message);
      } catch {
        // Ignore malformed frames.
      }
    };
    current.onclose = () => { if (socket === current) { socket = null; scheduleReconnect(); } };
  }

  connect();

  return {
    subscribeToThread(threadId) {
      threads.set(threadId, (threads.get(threadId) ?? 0) + 1);
      send({ type: 'subscribe', threadId });
      return () => {
        const count = (threads.get(threadId) ?? 1) - 1;
        if (count > 0) { threads.set(threadId, count); return; }
        threads.delete(threadId);
        send({ type: 'unsubscribe', threadId });
      };
    },
    recheck() {
      if (stopped || socket?.readyState === OPEN) return;
      if (timer) { clearTimeout(timer); timer = null; }
      const stale = socket;
      socket = null;
      stale?.close();
      connect();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      const current = socket;
      socket = null;
      current?.close();
    },
  };
}
