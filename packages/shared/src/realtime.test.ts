import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { createRealtimeClient } from './realtime';

class FakeSocket {
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; this.onclose?.(); }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

let sockets: FakeSocket[];
const onMessage = jest.fn();
const onResync = jest.fn();

function client() {
  return createRealtimeClient({
    url: 'ws://x', onMessage, onResync,
    createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
  });
}

beforeEach(() => { jest.useFakeTimers(); sockets = []; onMessage.mockClear(); onResync.mockClear(); });
afterEach(() => { jest.useRealTimers(); });

describe('createRealtimeClient', () => {
  it('delivers messages and treats resync as a refetch hint', () => {
    client();
    sockets[0]!.open();
    sockets[0]!.receive({ type: 'thread.deleted', payload: { threadId: 't' } });
    sockets[0]!.receive({ type: 'resync', payload: {} });
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('subscribes to threads, and again after a reconnect', () => {
    const c = client();
    sockets[0]!.open();
    c.subscribeToThread('t1');
    expect(sockets[0]!.sent).toEqual([JSON.stringify({ type: 'subscribe', threadId: 't1' })]);

    sockets[0]!.close();
    jest.advanceTimersByTime(2000);
    sockets[1]!.open();
    expect(sockets[1]!.sent).toEqual([JSON.stringify({ type: 'subscribe', threadId: 't1' })]);
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('does not resync on the first connect', () => {
    client();
    sockets[0]!.open();
    expect(onResync).not.toHaveBeenCalled();
  });

  it('unsubscribes only when the last subscriber leaves', () => {
    const c = client();
    sockets[0]!.open();
    const a = c.subscribeToThread('t1');
    const b = c.subscribeToThread('t1');
    a();
    expect(sockets[0]!.sent.filter(m => m.includes('unsubscribe'))).toHaveLength(0);
    b();
    expect(sockets[0]!.sent.filter(m => m.includes('unsubscribe'))).toHaveLength(1);
  });

  it('keeps retrying with backoff and stops when told to', () => {
    const c = client();
    sockets[0]!.close();
    jest.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.close();
    jest.advanceTimersByTime(60_000);
    expect(sockets.length).toBeGreaterThanOrEqual(3);
    c.stop();
    const count = sockets.length;
    jest.advanceTimersByTime(120_000);
    expect(sockets).toHaveLength(count);
  });

  it('recheck replaces a dead socket immediately', () => {
    const c = client();
    sockets[0]!.readyState = 2;
    c.recheck();
    expect(sockets).toHaveLength(2);
  });
});
