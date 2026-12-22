import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { createSessionRenewer, decodeExp, type ExchangeResult } from './session-renewer';

const START = 1_800_000_000_000;

function jwt(expSeconds: number): string {
  return `h.${btoa(JSON.stringify({ exp: expSeconds }))}.s`;
}

function setup(opts: { direct?: boolean; ttlSeconds?: number } = {}) {
  const ttl = opts.ttlSeconds ?? 300;
  let n = 0;
  const hostToken = jest.fn<(isRenewal: boolean) => Promise<string>>(async () => {
    n += 1;
    return jwt(Math.floor(Date.now() / 1000) + ttl + n);
  });
  const exchange = jest.fn<(t: string) => Promise<ExchangeResult>>(async (t) => ({ sessionToken: `s:${t}`, expiresIn: ttl }));
  const onSession = jest.fn();
  const onFailure = jest.fn();
  const renewer = createSessionRenewer({
    fetchHostToken: hostToken, exchange, direct: opts.direct ?? false, onSession, onFailure,
  });
  return { renewer, hostToken, exchange, onSession, onFailure };
}

const sec = (s: number): number => s * 1000;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(START);
});
afterEach(() => { jest.useRealTimers(); });

describe('createSessionRenewer', () => {
  it('keeps renewing across many token lifetimes', async () => {
    const { renewer, onSession, onFailure } = setup({ ttlSeconds: 300 });
    await renewer.refresh();
    await jest.advanceTimersByTimeAsync(sec(300 * 5));
    expect(onSession.mock.calls.length).toBeGreaterThan(5);
    expect(onFailure).not.toHaveBeenCalled();
    renewer.stop();
  });

  it('retries with backoff forever and recovers', async () => {
    const { renewer, exchange, onSession, onFailure } = setup({ ttlSeconds: 300 });
    await renewer.refresh();
    exchange.mockRejectedValue(new Error('down'));
    await jest.advanceTimersByTimeAsync(sec(300));
    const failuresAfterFirstWindow = onFailure.mock.calls.length;
    await jest.advanceTimersByTimeAsync(sec(60 * 10));
    expect(onFailure.mock.calls.length).toBeGreaterThan(failuresAfterFirstWindow + 5);
    expect(onFailure.mock.calls.every(([, info]) => (info as { hadSession: boolean }).hadSession)).toBe(true);

    exchange.mockImplementation(async (t) => ({ sessionToken: `s:${t}`, expiresIn: 300 }));
    const sessionsBefore = onSession.mock.calls.length;
    await jest.advanceTimersByTimeAsync(sec(61));
    expect(onSession.mock.calls.length).toBe(sessionsBefore + 1);
    renewer.stop();
  });

  it('reports a failed first handshake as hadSession: false and keeps retrying', async () => {
    const { renewer, exchange, onSession, onFailure } = setup();
    exchange.mockRejectedValueOnce(new Error('boom'));
    await renewer.refresh();
    expect(onFailure).toHaveBeenCalledWith(expect.any(Error), { hadSession: false });
    await jest.advanceTimersByTimeAsync(sec(15));
    expect(onSession).toHaveBeenCalledTimes(1);
    renewer.stop();
  });

  it('backs off 15s, 30s, then caps at 60s', async () => {
    const { renewer, exchange, onFailure } = setup();
    exchange.mockRejectedValue(new Error('down'));
    await renewer.refresh();
    expect(onFailure).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(sec(15));
    expect(onFailure).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(sec(29));
    expect(onFailure).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(sec(1));
    expect(onFailure).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(sec(60));
    await jest.advanceTimersByTimeAsync(sec(60));
    expect(onFailure).toHaveBeenCalledTimes(5);
    renewer.stop();
  });

  it('direct mode: an unchanged host token is not re-exchanged', async () => {
    const token = jwt(Math.floor(START / 1000) + 3600);
    const { renewer, hostToken, exchange } = setup({ direct: true });
    hostToken.mockResolvedValue(token);
    await renewer.refresh();
    await jest.advanceTimersByTimeAsync(sec(3600 * 0.8) + 1);
    expect(hostToken.mock.calls.length).toBeGreaterThan(1);
    expect(exchange).toHaveBeenCalledTimes(1);
    renewer.stop();
  });

  it('direct mode: re-asks the host shortly before expiry and picks up the new token', async () => {
    const first = jwt(Math.floor(START / 1000) + 600);
    const second = jwt(Math.floor(START / 1000) + 4200);
    const { renewer, hostToken, exchange, onSession } = setup({ direct: true });
    hostToken.mockResolvedValue(first);
    await renewer.refresh();
    await jest.advanceTimersByTimeAsync(sec(600 * 0.8) + 1);
    hostToken.mockResolvedValue(second);
    await jest.advanceTimersByTimeAsync(sec(600));
    expect(exchange).toHaveBeenCalledTimes(2);
    expect(onSession).toHaveBeenLastCalledWith(expect.objectContaining({ sessionToken: second }));
    renewer.stop();
  });

  it('collapses concurrent refresh calls into one round trip', async () => {
    const { renewer, exchange } = setup();
    await Promise.all([renewer.refresh(), renewer.refresh(true), renewer.refresh(true)]);
    expect(exchange).toHaveBeenCalledTimes(1);
    renewer.stop();
  });

  it('recheck refreshes immediately when the token already expired', async () => {
    const { renewer, exchange } = setup({ ttlSeconds: 300 });
    await renewer.refresh();
    jest.setSystemTime(START + sec(301));
    renewer.recheck();
    await jest.advanceTimersByTimeAsync(0);
    expect(exchange).toHaveBeenCalledTimes(2);
    renewer.stop();
  });

  it('stop cancels pending renewals', async () => {
    const { renewer, exchange } = setup({ ttlSeconds: 300 });
    await renewer.refresh();
    renewer.stop();
    await jest.advanceTimersByTimeAsync(sec(3000));
    expect(exchange).toHaveBeenCalledTimes(1);
  });
});

describe('decodeExp', () => {
  it('reads exp from a JWT and returns null for junk', () => {
    expect(decodeExp(jwt(123))).toBe(123);
    expect(decodeExp('not-a-jwt')).toBeNull();
  });
});
