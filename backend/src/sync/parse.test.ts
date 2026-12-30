import assert from 'node:assert/strict';
import test from 'node:test';
import { headerValue, htmlToText, isMarkedSpam, looksLikeHtml, toPreview, normaliseSubject } from './parse.ts';

test('turns ordinary and entity-encoded HTML into preview text', () => {
  assert.equal(toPreview('<div>Hello <strong>world</strong></div>', true), 'Hello world');
  assert.equal(toPreview('&lt;div&gt;Hello &amp;amp; welcome&lt;/div&gt;', true), 'Hello & welcome');
});

test('sniffs HTML that was mislabeled as plain text', () => {
  const raw = '<!doctype html><html><body><p>Your receipt is ready.</p></body></html>';
  assert.equal(looksLikeHtml(raw), true);
  assert.equal(toPreview(raw, false), 'Your receipt is ready.');
});

test('drops truncated non-content blocks instead of exposing CSS', () => {
  assert.equal(htmlToText('<style>.button { color: red; }'), '');
  assert.equal(toPreview('&lt;html xmlns="http://www.w3.org/1999/xhtml"', false), '');
});

test('leaves angle brackets in ordinary plain text alone', () => {
  const text = 'The total is < 10 and the maximum is > 4.';
  assert.equal(looksLikeHtml(text), false);
  assert.equal(toPreview(text, false), text);
});

test('ignores invalid numeric entities rather than throwing', () => {
  assert.equal(htmlToText('<p>&#999999999999; stays readable</p>'), '&#999999999999; stays readable');
});

test('reads one folded header out of a block', () => {
  const raw = 'References: <a@x>\r\n <b@x>\r\nX-Spam-Flag: YES\r\n';
  assert.equal(headerValue(raw, 'references'), '<a@x> <b@x>');
  assert.equal(headerValue(raw, 'x-spam-flag'), 'YES');
  assert.equal(headerValue(raw, 'subject'), null);
});

test('recognises the server spam verdict and nothing else', () => {
  assert.equal(isMarkedSpam('***SPAM*** Cheap watches', null), true);
  assert.equal(isMarkedSpam('  *** SPAM *** lower', null), true);
  assert.equal(isMarkedSpam('Hello', 'X-Spam-Flag: YES\r\n'), true);
  assert.equal(isMarkedSpam('Hello', 'X-Spam-Flag: NO\r\n'), false);
  assert.equal(isMarkedSpam('Re: ***SPAM*** in my inbox', null), false);
  assert.equal(isMarkedSpam('Spam report for May', null), false);
});

test('blocks, comments and cut-off tags leave no residue', () => {
  assert.equal(htmlToText('<head><title>t</title></head><p>a</p><!-- x --><script>b()</script>c'), 'a c');
  assert.equal(htmlToText('a <!-- never closed'), 'a');
  assert.equal(htmlToText('<header>kept</header><p>1 &lt; 2</p>'), 'kept1');
  assert.equal(htmlToText('hello <a href="x'), 'hello');
  assert.equal(toPreview('Hi\n\nOn Tue, Ann wrote:\n> old\n--- Original Message ---', false), 'Hi');
});

test('hostile text is read in linear time', () => {
  const n = 200_000;
  const shapes = {
    'open tags': '<a '.repeat(n),
    'angle brackets': '<'.repeat(n),
    'spaces after a bracket': `<${' '.repeat(n)}`,
    'unclosed comments': `<br>${'<!--'.repeat(n)}`,
    'unclosed scripts': '<script '.repeat(n),
    'opened scripts': '<script>'.repeat(n),
    'half-closed scripts': '<script></script '.repeat(n),
    'blank lines': `${'\n'.repeat(n)}x`,
    'spaces': `On${' '.repeat(n)}x`,
    'ampersands': '&a'.repeat(n),
  };
  for (const [name, text] of Object.entries(shapes)) {
    const started = performance.now();
    toPreview(text, false);
    toPreview(text, true);
    htmlToText(text);
    normaliseSubject(`Re${text}`);
    const ms = performance.now() - started;
    assert.ok(ms < 1000, `${name}: ${Math.round(ms)} ms`);
  }
});
