import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import type { WSMessage } from '@forumkit/types';

let onNotify: (raw: string) => void = () => {};
const notify = jest.fn<(channel: string, payload: string) => Promise<void>>(async () => {});
const listen = jest.fn(async (_channel: string, cb: (raw: string) => void) => { onNotify = cb; });
const end = jest.fn(async () => {});

jest.unstable_mockModule('postgres', () => ({ default: () => ({ listen, notify, end }) }));

const { publish, startRealtimeRelay, stopRealtimeRelay, threadRoom } = await import('../../src/lib/realtime');
const { joinRoom, leaveRoom } = await import('../../src/lib/ws-rooms');

function fakeSocket() {
  return { readyState: 1, send: jest.fn() } as unknown as import('ws').WebSocket & { send: jest.Mock };
}

const MSG: WSMessage = { type: 'thread.deleted', payload: { threadId: 't1' } };

beforeEach(() => jest.clearAllMocks());

describe('publish without a relay', () => {
  it('delivers to sockets in the room only', () => {
    const inRoom = fakeSocket();
    const other = fakeSocket();
    joinRoom(threadRoom('t1'), inRoom);
    joinRoom(threadRoom('t2'), other);
    publish(threadRoom('t1'), MSG);
    expect(inRoom.send).toHaveBeenCalledWith(JSON.stringify(MSG));
    expect(other.send).not.toHaveBeenCalled();
    leaveRoom(threadRoom('t1'), inRoom);
    leaveRoom(threadRoom('t2'), other);
  });
});

describe('publish with a relay', () => {
  beforeEach(async () => { await startRealtimeRelay('postgres://direct'); });

  it('relays to other servers and delivers once locally', async () => {
    const socket = fakeSocket();
    joinRoom(threadRoom('t1'), socket);
    publish(threadRoom('t1'), MSG);
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);

    // Our own relayed event comes back and must not be delivered twice.
    onNotify(notify.mock.calls[0]![1]);
    expect(socket.send).toHaveBeenCalledTimes(1);
    leaveRoom(threadRoom('t1'), socket);
    await stopRealtimeRelay();
  });

  it('delivers events from another server', async () => {
    const socket = fakeSocket();
    joinRoom(threadRoom('t1'), socket);
    onNotify(JSON.stringify({ origin: 'someone-else', room: threadRoom('t1'), message: MSG }));
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify(MSG));
    leaveRoom(threadRoom('t1'), socket);
    await stopRealtimeRelay();
  });

  it('sends a resync hint when the event is too large to relay', async () => {
    const big: WSMessage = { type: 'thread.deleted', payload: { threadId: 'x'.repeat(9000) } };
    publish(threadRoom('t1'), big);
    const sent = JSON.parse(notify.mock.calls[0]![1]) as { message: WSMessage };
    expect(sent.message.type).toBe('resync');
    await stopRealtimeRelay();
  });

  it('ignores malformed relay payloads', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => onNotify('not json')).not.toThrow();
    await stopRealtimeRelay();
  });
});
