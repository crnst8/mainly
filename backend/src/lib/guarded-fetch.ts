/**
 * An HTTP request to a host somebody else chose.
 *
 * Checking a name and then calling `fetch` resolves it twice, and a name whose
 * owner answers "public" the first time and 127.0.0.1 the second walks past the
 * check. Here the check *is* the resolution: the socket is opened to the
 * address that was judged, while TLS still validates the hostname.
 *
 * `node:https` rather than `fetch`, because `fetch` offers no way to supply the
 * lookup without adding undici as a dependency.
 *
 * Redirects are never followed. A caller that wants to follow one makes a new
 * request, which is checked like the first.
 */

import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { assertPublicHost, checkedLookup } from './net-guard.ts';

export interface GuardedRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  /** Bytes of response read before giving up. 0 reads no body at all. */
  maxBytes: number;
  /** Names the surface in a refusal. See `assertPublicHost`. */
  label: string;
  /** False only for an address the operator configured in the environment. */
  guard?: boolean;
}

export interface GuardedResponse {
  status: number;
  ok: boolean;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export class ResponseTooLarge extends Error {}

export async function guardedFetch(raw: string | URL, opts: GuardedRequest): Promise<GuardedResponse> {
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`Cannot request ${url.protocol} URLs`);
  const guard = opts.guard !== false;
  // Node never calls `lookup` for a literal address, so those are judged here.
  if (guard && isIP(url.hostname.replace(/^\[|\]$/g, ''))) await assertPublicHost(url.hostname, opts.label);

  const signal = AbortSignal.timeout(opts.timeoutMs);
  return new Promise((resolve, reject) => {
    const fail = (err: Error) =>
      reject(signal.aborted ? Object.assign(new Error('The request timed out'), { name: 'TimeoutError' }) : err);
    const req = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method: opts.method ?? 'GET',
        // Compressed bodies would need a second size limit after inflating.
        headers: {
          'accept-encoding': 'identity',
          ...opts.headers,
          ...(opts.body === undefined ? {} : { 'content-length': String(Buffer.byteLength(opts.body)) }),
        },
        // One connection per request: a pooled socket would skip the lookup.
        agent: false,
        signal,
        ...(guard ? { lookup: checkedLookup(opts.label) } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const done = (body: Buffer) =>
          resolve({ status, ok: status >= 200 && status < 300, headers: res.headers, body });
        if (opts.maxBytes === 0) {
          done(Buffer.alloc(0));
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > opts.maxBytes) {
            reject(new ResponseTooLarge('The server sent an oversized response'));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => done(Buffer.concat(chunks)));
        res.on('error', fail);
      },
    );
    req.on('error', fail);
    req.end(opts.body);
  });
}
