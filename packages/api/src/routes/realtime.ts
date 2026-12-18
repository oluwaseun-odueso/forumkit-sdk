import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SocketStream } from '@fastify/websocket';
import { joinRoom, leaveRoom } from '../lib/ws-rooms';
import { forumRoom, threadRoom } from '../lib/realtime';

const HEARTBEAT_MS = 30_000;
const MAX_CONNECTIONS = 5000;
const MAX_THREAD_ROOMS = 20;

let open = 0;

type ClientMessage = { type: 'subscribe' | 'unsubscribe'; threadId: string };

function parseClientMessage(raw: unknown): ClientMessage | null {
  try {
    const msg = JSON.parse(String(raw)) as Partial<ClientMessage>;
    const valid = (msg.type === 'subscribe' || msg.type === 'unsubscribe') && typeof msg.threadId === 'string';
    return valid ? (msg as ClientMessage) : null;
  } catch {
    return null;
  }
}

export async function realtimeRoutes(app: FastifyInstance): Promise<void> {
  /**
   * GET /forums/:forumId/ws — one socket per client. Joins the forum's room on
   * connect (feed-level events); the client subscribes to thread rooms as it
   * opens them. Carries only data the public read routes already expose.
   */
  app.get('/:forumId/ws', { websocket: true }, (connection: SocketStream, request: FastifyRequest) => {
    const { forumId } = request.params as { forumId: string };
    const socket = connection.socket;
    if (open >= MAX_CONNECTIONS) {
      socket.close(1013, 'busy');
      return;
    }
    open += 1;

    const rooms = new Set<string>([forumRoom(forumId)]);
    joinRoom(forumRoom(forumId), socket);

    let alive = true;
    socket.on('pong', () => { alive = true; });
    const heartbeat = setInterval(() => {
      if (!alive) { socket.terminate(); return; }
      alive = false;
      socket.ping();
    }, HEARTBEAT_MS);

    socket.on('message', (raw) => {
      const msg = parseClientMessage(raw);
      if (!msg) return;
      const room = threadRoom(msg.threadId);
      if (msg.type === 'subscribe' && rooms.size <= MAX_THREAD_ROOMS) {
        rooms.add(room);
        joinRoom(room, socket);
      } else if (msg.type === 'unsubscribe') {
        rooms.delete(room);
        leaveRoom(room, socket);
      }
    });

    socket.on('close', () => {
      clearInterval(heartbeat);
      open -= 1;
      for (const room of rooms) leaveRoom(room, socket);
    });
  });
}
