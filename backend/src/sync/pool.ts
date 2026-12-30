/**
 * IMAP connection pool.
 *
 * Bounded on purpose. The app host is usually small and shared, and Dovecot's
 * `mail_max_userip_connections` defaults to 10 — an unbounded
 * "one connection per account, always" design would trip both. Connections are
 * leased, used, and returned; idle ones are reaped.
 */

import { ImapFlow, type Logger } from 'imapflow';
import { config } from '../config.ts';
import { open } from '../lib/crypto.ts';
import { publicAddress } from '../lib/net-guard.ts';

export interface AccountCredentials {
  id: string;
  address: string;
  imapHost: string;
  imapPort: number;
  imapSecurity: 'tls' | 'starttls' | 'none';
  username: string;
  secretCiphertext: Buffer;
  secretNonce: Buffer;
  secretTag: Buffer;
  secretKeyVersion: number;
}

const inFlight = new Map<string, number>();
let globalInFlight = 0;

/**
 * Where to connect for a mail hostname. Every IMAP and SMTP connection goes
 * through here: sync, the account wizard, sending and mailto unsubscribes.
 *
 * `MAIL_HOST_OVERRIDE` wins, and is not checked: the operator wrote it. It is
 * what lets traffic go over Tailscale while TLS still validates — the
 * connection targets the private address, but SNI and certificate checking use
 * the real hostname. See docs/architecture.md.
 *
 * Any other host came from a user, so it is resolved, judged, and dialled by
 * the address that was judged. Passing the name on would have it resolved a
 * second time, by when it may answer differently. See net-guard.ts.
 */
export async function dialTarget(host: string): Promise<{ host: string; servername: string }> {
  const override = config.imap.hostOverrides.get(host);
  return { host: override ?? (await publicAddress(host, `The mail server ${host}`)), servername: host };
}

/* ── What the server said no to ────────────────────────────────────────────── */

/**
 * The last refusal a connection heard, kept so replay can quote it.
 *
 * imapflow answers a refused STORE, MOVE or COPY with `false` and keeps the
 * server's own words to itself: every command in its `lib/commands` catches the
 * NO/BAD, hands the error to its logger, and returns. Under `logger: false`
 * that text is gone, which leaves sync/replay.ts parking an op as "the server
 * refused" — the same non-answer as "sync failed".
 *
 * Only the server's response text is kept, and nothing is written anywhere.
 * imapflow's lower log levels carry the LOGIN command and message bytes, and
 * this process does not put either into a log.
 */
interface Refusal {
  text: string | null;
}

const refusals = new WeakMap<ImapFlow, Refusal>();

function capturingLogger(slot: Refusal): Logger {
  const drop = (): void => {};
  const record = (entry: unknown): void => {
    const err = (entry as { err?: Record<string, unknown> } | null)?.err;
    if (!err) return;
    // `enhanceCommandError` puts the server's line on `response` and its
    // response code on `serverResponseCode`. Either alone is usable; together
    // they read like the server talking.
    const parts = [err.serverResponseCode, err.response ?? err.message].filter(
      (v): v is string => typeof v === 'string' && v.trim() !== '',
    );
    if (parts.length) slot.text = parts.join(' ');
  };
  // `trace` and `fatal` are outside imapflow's `Logger` type but inside what it
  // calls. An absent `fatal` is `console.log`ged by its synthetic wrapper —
  // exactly the leak `logger: false` was there to prevent.
  const logger = { trace: drop, debug: drop, info: drop, warn: record, error: record, fatal: record };
  return logger;
}

/**
 * Take the last refusal recorded for this connection, clearing it.
 *
 * Cleared on read so a later op cannot inherit an earlier one's reason and park
 * itself with somebody else's error text.
 */
export function takeRefusal(client: ImapFlow): string | null {
  const slot = refusals.get(client);
  if (!slot?.text) return null;
  const text = slot.text;
  slot.text = null;
  return text;
}

export async function connect(creds: AccountCredentials): Promise<ImapFlow> {
  const { host, servername } = await dialTarget(creds.imapHost);

  const refusal: Refusal = { text: null };
  const client = new ImapFlow({
    host,
    port: creds.imapPort,
    secure: creds.imapSecurity === 'tls',
    // Required, not preferred. Left to itself imapflow signs in unencrypted when
    // the server does not offer STARTTLS, and anyone on the path can remove the
    // offer. It has to be said here because the LOGIN happens inside connect().
    ...(creds.imapSecurity === 'starttls' ? { doSTARTTLS: true } : {}),
    servername,
    auth: {
      user: creds.username,
      // Decrypted here and nowhere else. Held only for the life of this call.
      pass: open({
        ciphertext: creds.secretCiphertext,
        nonce: creds.secretNonce,
        tag: creds.secretTag,
        keyVersion: creds.secretKeyVersion,
      }),
    },
    // Not `false`: that also throws away the server's reason for refusing a
    // command, which replay needs. The logger below remembers that one string
    // and drops every other entry.
    logger: capturingLogger(refusal),
    // Never emit credentials or message contents into logs.
    emitLogs: false,
    tls: { servername, minVersion: 'TLSv1.2' },
    connectionTimeout: config.imap.connectTimeoutMs,
    greetingTimeout: config.imap.connectTimeoutMs,
  });

  refusals.set(client, refusal);
  // A socket error (ECONNRESET, a TLS reset) is emitted as an 'error' event as
  // well as failing the command in flight. With no listener, Node throws it and
  // the whole process goes down — API, sync and every other account with it.
  // The command's own rejection is what callers act on; this only keeps the
  // event from being fatal.
  client.on('error', (err: Error & { code?: string }) => {
    console.warn({ account: creds.id, code: err.code, err: err.message }, 'imap connection error');
  });

  await client.connect();
  return client;
}

/**
 * Lease a connection, run `fn`, always release.
 *
 * Waits rather than rejecting when at capacity — sync is background work and
 * backpressure is the correct response to a busy server.
 */
export async function withConnection<T>(
  creds: AccountCredentials,
  fn: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  await waitForSlot(creds.id);
  let client: ImapFlow | null = null;
  try {
    client = await connect(creds);
    return await fn(client);
  } finally {
    releaseSlot(creds.id);
    if (client) await client.logout().catch(() => {});
  }
}

/**
 * Run `fn` on the caller's connection when it has one, otherwise lease one.
 *
 * A polling pass runs replay, the folder list, envelopes and the body backfill
 * back to back. Each used to lease its own connection, which is one LOGIN per
 * step — 990 logins an hour for 22 mostly idle accounts. The pass now opens one
 * and hands it down; the steps still work alone for IDLE and the CLI.
 */
export function onConnection<T>(
  creds: AccountCredentials,
  client: ImapFlow | undefined,
  fn: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  return client ? fn(client) : withConnection(creds, fn);
}

/**
 * Errors that say the mail host is unreachable, as opposed to this account
 * being wrong. Matched on Node's and imapflow's error codes, not message text:
 * node-postgres also says "connection timeout", and a database hiccup must not
 * mark a mail server down.
 */
const UNREACHABLE = new Set([
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'CONNECT_TIMEOUT',
  'GREETING_TIMEOUT',
  'UPGRADE_TIMEOUT',
  'ETIMEOUT',
]);

export function isUnreachable(err: unknown): boolean {
  // The guard reports a failed lookup as its own error, with the resolver's
  // underneath.
  const { code, cause } = (err ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  return [code, cause?.code].some((c) => typeof c === 'string' && UNREACHABLE.has(c));
}

async function waitForSlot(accountId: string): Promise<void> {
  // Simple spin with backoff. A queue would be tidier but this contends on at
  // most a dozen accounts and never on the request path.
  for (let attempt = 0; ; attempt++) {
    const perAccount = inFlight.get(accountId) ?? 0;
    if (globalInFlight < config.imap.poolMax && perAccount < config.imap.perAccountMax) {
      globalInFlight++;
      inFlight.set(accountId, perAccount + 1);
      return;
    }
    await new Promise((r) => setTimeout(r, Math.min(2000, 50 * 2 ** Math.min(attempt, 5))));
  }
}

function releaseSlot(accountId: string): void {
  globalInFlight = Math.max(0, globalInFlight - 1);
  const n = (inFlight.get(accountId) ?? 1) - 1;
  if (n <= 0) inFlight.delete(accountId);
  else inFlight.set(accountId, n);
}

export const poolStats = () => ({
  global: globalInFlight,
  perAccount: Object.fromEntries(inFlight),
  limits: { global: config.imap.poolMax, perAccount: config.imap.perAccountMax },
});
