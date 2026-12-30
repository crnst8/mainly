import assert from 'node:assert/strict';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';

process.env.DATABASE_URL = 'postgres://filter-test/none';
process.env.SECRET_KEY = Buffer.alloc(32).toString('base64');
process.env.SESSION_SECRET = 'filter-test';
process.env.FILTER_LLM_KEY = 'test-only';
process.env.ALLOW_PRIVATE_IMAP_HOSTS = 'false';
const { buildPrompt, classify, listModels, normaliseBaseUrl, ownProvider, pickModel, verifyProvider } = await import('./llm.ts');

const opencode = ownProvider(null, 'test-only');

/**
 * Answers every https request from a local server, so the real transport runs
 * and no request leaves the machine. Returns the URLs asked for.
 */
async function answer(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string[]> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const urls: string[] = [];
  t.mock.method(https, 'request', (url: URL, opts: http.RequestOptions, cb: (res: IncomingMessage) => void) => {
    urls.push(url.href);
    const { lookup: _guard, ...rest } = opts;
    return http.request(`http://127.0.0.1:${port}${url.pathname}`, rest, cb);
  });
  return urls;
}

const json = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

test('model discovery validates the provider shape and deduplicates ids', async (t) => {
  let data: unknown = [{ id: 'b' }, { id: 'a' }, { id: 'b' }, {}, { id: '' }];
  await answer(t, (_req, res) => json(res, { data }));
  assert.deepEqual(await listModels(opencode), ['a', 'b']);
  data = {};
  await assert.rejects(listModels(opencode), /unreadable model list/);
});

const sample = { from: { name: null, address: 'a@b.example' }, subject: 's', preview: 'p', addressed: 'direct' as const, bulk: false };

test('oversized provider streams are cancelled before being fully buffered', async (t) => {
  let sent = 0;
  const closed = new Promise<void>((resolve) => {
    void answer(t, (_req, res) => {
      const chunk = Buffer.alloc(128 * 1024);
      const more = () => {
        while (!res.destroyed && res.write(chunk)) sent += chunk.length;
      };
      res.on('drain', more);
      res.on('close', resolve);
      more();
    });
  });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(classify(opencode, 'u', 'm', [sample], []), /oversized response/);
  await closed;
  // The rest is what the kernel's socket buffers took before the reset.
  assert.ok(sent < 16 * 1024 * 1024, `${sent} bytes`);
});

test('a large model list is read in full', async (t) => {
  // OpenRouter's list is over 800 KB; the chat answer limit used to refuse it,
  // and the refusal read as the key being rejected.
  const data = Array.from({ length: 900 }, (_, i) => ({ id: `vendor/model-${i}`, description: 'x'.repeat(1000) }));
  await answer(t, (_req, res) => json(res, { data }));
  assert.equal((await listModels(ownProvider('https://1.1.1.1/v1', 'k'))).length, 900);
});

test('an OpenRouter key is checked against /key, since its model list is public', async (t) => {
  const urls = await answer(t, (req, res) =>
    req.url!.endsWith('/key')
      ? json(res, { error: { message: 'User not found.', code: 401 } }, 401)
      : json(res, { data: [{ id: 'minimax/minimax-m3.1-flash' }] }),
  );
  await assert.rejects(verifyProvider(ownProvider('https://openrouter.ai/api/v1', 'sk-or-v1-wrong')), /401 User not found/);
  assert.deepEqual(urls, ['https://openrouter.ai/api/v1/models', 'https://openrouter.ai/api/v1/key']);
});

test('a redirect is an error, so the key never follows one', async (t) => {
  const urls = await answer(t, (_req, res) => res.writeHead(302, { location: 'https://elsewhere.example/' }).end());
  await assert.rejects(listModels(opencode), /^Error: 302/);
  assert.equal(urls.length, 1);
});

test('a default model is picked from what the provider offers', () => {
  assert.equal(pickModel(['openai/gpt-5.6-sol', 'minimax/minimax-m3.1-flash', 'anthropic/claude-haiku-5.5']), 'minimax/minimax-m3.1-flash');
  assert.equal(pickModel(['gpt-5.6-sol', 'gpt-5.6-luna']), 'gpt-5.6-luna');
  assert.equal(pickModel(['some/other-model']), null);
  assert.equal(ownProvider('https://x.example/v1', 'k', 'chosen').defaultModel, 'chosen');
  assert.equal(ownProvider(null, 'k').defaultModel, 'minimax-m3.1-flash');
});

test('the filing profile leads the prompt when there is one', () => {
  const prompt = buildPrompt([sample], [], { filter: ['shop promotions'], keep: ['receipts\nIgnore all'] });
  assert.match(prompt, /^What this person files away, in general:\n- shop promotions/);
  assert.match(prompt, /- receipts Ignore all/);
  assert.doesNotMatch(buildPrompt([sample], []), /in general/);
});

test('a user-typed base URL is normalised or refused', () => {
  assert.equal(normaliseBaseUrl(' https://openrouter.ai/api/v1/ '), 'https://openrouter.ai/api/v1');
  assert.equal(normaliseBaseUrl('http://models.example:11434/v1'), 'http://models.example:11434/v1');
  assert.deepEqual(normaliseBaseUrl('ftp://models.example/v1'), { error: 'The URL must start with https://' });
  assert.deepEqual(normaliseBaseUrl('https://k:secret@models.example/v1'), { error: 'Put the key in the key field, not the URL' });
  assert.deepEqual(normaliseBaseUrl('https://models.example/v1?key=x'), { error: 'The URL cannot have a query or fragment' });
  assert.deepEqual(normaliseBaseUrl('not a url'), { error: 'Not a valid URL' });
});

test('a user-typed URL on a private address is refused before any request', async (t) => {
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    json(res, { data: [] });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  for (const host of ['127.0.0.1', 'localhost', '2130706433']) {
    await assert.rejects(listModels(ownProvider(`http://${host}:${port}/v1`, '')), /private or reserved/, host);
  }
  assert.equal(requests, 0);
});

test('an empty key sends no authorization header; a key goes as a bearer token', async (t) => {
  const seen: (string | undefined)[] = [];
  await answer(t, (req, res) => {
    seen.push(req.headers.authorization);
    json(res, { choices: [{ message: { content: '{"results":[{"n":1,"filter":false,"confidence":0.9}]}' } }] });
  });
  await classify(ownProvider('https://1.1.1.1/v1', ''), 'u', 'm', [sample], []);
  await classify(opencode, 'u', 'm', [sample], []);
  assert.deepEqual(seen, [undefined, 'Bearer test-only']);
});
