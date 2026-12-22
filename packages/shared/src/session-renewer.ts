// Session renewal shared by the web and React Native providers. Once a
// session has succeeded, renewal never gives up: failures back off and retry
// forever and are reported via onFailure, never as a terminal state.

const RENEW_AT_FRACTION = 0.8;
const MIN_DELAY_SECONDS = 5;
// Direct mode, host returned the same token: poll just before it expires.
const UNCHANGED_TOKEN_LEAD_SECONDS = 90;
const RETRY_BASE_MS = 15_000;
const RETRY_MAX_MS = 60_000;

export function decodeExp(token: string): number | null {
  try {
    const payload = token.split('.')[1];
    return payload ? (JSON.parse(atob(payload)).exp ?? null) : null;
  } catch {
    return null;
  }
}

export type ExchangeResult = { sessionToken: string | null; expiresIn: number };

export type SessionRenewerOptions<R extends ExchangeResult> = {
  fetchHostToken: (isRenewal: boolean) => Promise<string>;
  exchange: (hostToken: string) => Promise<R>;
  // Use the host token itself on requests instead of ForumKit's session token.
  direct: boolean;
  onSession: (grant: { hostToken: string; result: R; sessionToken: string }) => void;
  // hadSession: false means the very first handshake failed.
  onFailure: (err: unknown, info: { hadSession: boolean }) => void;
};

export type SessionRenewer = {
  refresh: (isRenewal?: boolean) => Promise<string | null>;
  // Call when the app/tab returns to the foreground.
  recheck: () => void;
  stop: () => void;
};

export function createSessionRenewer<R extends ExchangeResult>(opts: SessionRenewerOptions<R>): SessionRenewer {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<string | null> | null = null;
  let expiresAt = 0;
  let failures = 0;
  let lastExpiresIn = 0;
  let last: { hostToken: string; sessionToken: string } | null = null;

  function clearTimer(): void {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function arm(delayMs: number): void {
    clearTimer();
    timer = setTimeout(() => { void refresh(true); }, delayMs);
  }

  function schedule(expiresInSeconds: number, unchanged: boolean): void {
    expiresAt = Date.now() + expiresInSeconds * 1000;
    const delay = unchanged
      ? Math.max(MIN_DELAY_SECONDS, expiresInSeconds - UNCHANGED_TOKEN_LEAD_SECONDS)
      : Math.max(MIN_DELAY_SECONDS, expiresInSeconds * RENEW_AT_FRACTION);
    arm(delay * 1000);
  }

  async function run(isRenewal: boolean): Promise<string | null> {
    const hostToken = await opts.fetchHostToken(isRenewal);
    const hostExp = opts.direct ? decodeExp(hostToken) : null;
    const unchanged = opts.direct && last !== null && last.hostToken === hostToken;

    if (unchanged && last) {
      if (stopped) return null;
      schedule(hostExp !== null ? hostExp - Date.now() / 1000 : lastExpiresIn, hostExp !== null);
      return last.sessionToken;
    }

    const result = await opts.exchange(hostToken);
    if (stopped) return null;
    const sessionToken = opts.direct ? hostToken : result.sessionToken;
    if (!sessionToken) throw new Error('ForumKit: the server issued no session token; set useHostTokenDirectly');
    last = { hostToken, sessionToken };
    failures = 0;
    opts.onSession({ hostToken, result, sessionToken });
    lastExpiresIn = hostExp !== null ? hostExp - Date.now() / 1000 : result.expiresIn;
    schedule(lastExpiresIn, false);
    return sessionToken;
  }

  function refresh(isRenewal = false): Promise<string | null> {
    if (inFlight) return inFlight;
    inFlight = run(isRenewal)
      .catch((err: unknown) => {
        if (stopped) return null;
        failures += 1;
        opts.onFailure(err, { hadSession: last !== null });
        arm(Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS));
        return null;
      })
      .finally(() => { inFlight = null; });
    return inFlight;
  }

  function recheck(): void {
    if (stopped || last === null) return;
    const remainingMs = expiresAt - Date.now();
    if (remainingMs <= 0) void refresh(true);
    else arm(Math.max(MIN_DELAY_SECONDS * 1000, remainingMs * RENEW_AT_FRACTION));
  }

  function stop(): void {
    stopped = true;
    clearTimer();
  }

  return { refresh, recheck, stop };
}
