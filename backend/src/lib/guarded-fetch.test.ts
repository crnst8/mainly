import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';

process.env.DATABASE_URL = 'postgres://fetch-test/none';
process.env.SECRET_KEY = Buffer.alloc(32).toString('base64');
process.env.SESSION_SECRET = 'fetch-test';
process.env.ALLOW_PRIVATE_IMAP_HOSTS = 'false';
const { guardedFetch, ResponseTooLarge } = await import('./guarded-fetch.ts');
const { publicAddress } = await import('./net-guard.ts');

async function serve(t: TestContext, handler: RequestListener): Promise<number> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

const opts = { timeoutMs: 2000, maxBytes: 1024, label: 'The test host' };

test('a name is judged by the lookup the connection itself uses', async (t) => {
  let requests = 0;
  const port = await serve(t, (_req, res) => {
    requests++;
    res.end('reached');
  });
  // `localhost` is only a name until it is resolved, and nothing here resolves
  // it ahead of the socket: this refusal comes from inside the connection.
  for (const host of ['localhost', '127.0.0.1', '2130706433', '[::1]', '[::ffff:127.0.0.1]']) {
    await assert.rejects(guardedFetch(`http://${host}:${port}/`, opts), /private or reserved/, host);
  }
  assert.equal(requests, 0);
  const res = await guardedFetch(`http://localhost:${port}/`, { ...opts, guard: false });
  assert.equal(res.body.toString(), 'reached');
});

test('redirects are returned, large bodies refused, slow servers abandoned', async (t) => {
  const port = await serve(t, (req, res) => {
    if (req.url === '/redirect') res.writeHead(302, { location: 'http://169.254.169.254/' }).end();
    else if (req.url === '/large') res.end(Buffer.alloc(4096));
    // Anything else is never answered.
  });
  const get = (path: string, more = {}) =>
    guardedFetch(`http://127.0.0.1:${port}${path}`, { ...opts, guard: false, ...more });
  assert.equal((await get('/redirect')).status, 302);
  await assert.rejects(get('/large'), ResponseTooLarge);
  assert.equal((await get('/large', { maxBytes: 0 })).body.length, 0);
  await assert.rejects(get('/slow', { timeoutMs: 100 }), { name: 'TimeoutError' });
  await assert.rejects(guardedFetch('file:///etc/passwd', opts), /Cannot request/);
});

test('mail connections are given the address that was judged', async () => {
  assert.equal(await publicAddress('1.1.1.1'), '1.1.1.1');
  await assert.rejects(publicAddress('localhost'), /private or reserved/);
});
