import { randomUUID } from 'crypto';
import postgres from 'postgres';
import type { WSMessage } from '@forumkit/types';
import { broadcast } from './ws-rooms';

const CHANNEL = 'forumkit_events';
// Postgres caps a NOTIFY payload at 8000 bytes.
const MAX_NOTIFY_BYTES = 7000;
const INSTANCE_ID = randomUUID();

export const threadRoom = (threadId: string): string => `thread:${threadId}`;
export const forumRoom = (forumId: string): string => `forum:${forumId}`;

type Envelope = { origin: string; room: string; message: WSMessage };

let relay: ReturnType<typeof postgres> | null = null;

// Delivers to this server's sockets, then relays so other servers do the same.
export function publish(room: string, message: WSMessage): void {
  broadcast(room, message);
  if (!relay) return;
  const envelope: Envelope = { origin: INSTANCE_ID, room, message };
  let payload = JSON.stringify(envelope);
  if (Buffer.byteLength(payload) > MAX_NOTIFY_BYTES) {
    payload = JSON.stringify({ origin: INSTANCE_ID, room, message: { type: 'resync', payload: {} } });
  }
  relay.notify(CHANNEL, payload).catch((e: unknown) => console.warn('[realtime] relay failed: %o', e));
}

function receive(raw: string): void {
  try {
    const envelope = JSON.parse(raw) as Envelope;
    if (envelope.origin !== INSTANCE_ID) broadcast(envelope.room, envelope.message);
  } catch (e) {
    console.warn('[realtime] bad relay payload: %o', e);
  }
}

/** Needs a direct (non-pooled) connection: LISTEN doesn't work through a transaction pooler. */
export async function startRealtimeRelay(databaseUrl: string): Promise<void> {
  const connection = postgres(databaseUrl, { max: 1, prepare: false, onnotice: () => {} });
  try {
    await connection.listen(CHANNEL, receive);
    relay = connection;
  } catch (e) {
    console.error('[realtime] relay unavailable, live updates stay on this server only: %o', e);
    await connection.end({ timeout: 1 }).catch(() => {});
  }
}

export async function stopRealtimeRelay(): Promise<void> {
  const connection = relay;
  relay = null;
  await connection?.end({ timeout: 2 });
}
