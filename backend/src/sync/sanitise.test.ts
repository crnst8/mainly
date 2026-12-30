/**
 * Hostile mail, as a table. Each case below got through an earlier version.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { Parser } from 'htmlparser2';
import { sanitiseHtml } from './sanitise.ts';

/** Every attribute a parser sees, which is what a browser acts on. Looking for
 *  `onclick` in the string would also find it in harmless text. */
function attributes(html: string): { tag: string; name: string; value: string }[] {
  const out: { tag: string; name: string; value: string }[] = [];
  const parser = new Parser({
    onopentag(tag, attribs) {
      for (const [name, value] of Object.entries(attribs)) out.push({ tag, name, value });
    },
  });
  parser.end(html);
  return out;
}

test('nothing in a message becomes a script or an event handler', () => {
  for (const html of [
    '<script>alert(1)</script><p onclick=alert(1)>x</p>',
    '<img src=x onerror=alert(1)>',
    '<svg><script>alert(1)</script></svg><svg onload=alert(1)>',
    '<a href="javascript:alert(1)">x</a><a href=" java\tscript:alert(1)">x</a>',
    '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
    // Deleting `background:url(">)` used to take the closing quote with it.
    '<a title="background:url(">)"onmouseover=alert(1) x</a>',
    '<a title="background:url(">)"href=javascript:alert(1) x</a>',
    `<a title="a onx='">' "onmouseover=alert(1) x</a>`,
    '<img title="<img src=\'http://t.example/">\' onerror=alert(1) x>',
  ]) {
    const clean = sanitiseHtml(html).html;
    for (const { name, value } of attributes(clean)) {
      assert.doesNotMatch(name, /^on|^srcdoc$/, `${html}\n→ ${clean}`);
      assert.doesNotMatch(value.replace(/[\0-\x20]/g, ''), /^javascript:/i, `${html}\n→ ${clean}`);
    }
    assert.doesNotMatch(clean, /<(script|iframe|svg)/i);
  }
});

test('no remote image loads before the reader asks', () => {
  for (const html of [
    '<img src="https://t.example/p.png">',
    `<img src="https://t.example/p.png?a='b">`,
    '<img src="HTTPS://t.example/p.png">',
    '<img src=" https://t.example/p.png">',
    '<img src="//t.example/p.png">',
    '<img src="ht\ttps://t.example/p.png">',
    `<img src="cid:a" srcset="https://t.example/p.png?'x 1x">`,
    '<li style="list-style:url(https://t.example/p.png)">x</li>',
    '<li style="list-style: square URL( https://t.example/p.png )">x</li>',
    '<p style="background:u\\72l(https://t.example/p.png)">x</p>',
    `<p style="background:image-set('https://t.example/p.png' 1x)">x</p>`,
    `<p style="background:-webkit-image-set('https://t.example/p.png' 1x)">x</p>`,
    '<p style="background-color:red;background:#fff url(https://t.example/p.png)">x</p>',
  ]) {
    const clean = sanitiseHtml(html).html;
    for (const { name, value } of attributes(clean)) {
      if (name !== 'data-src') assert.doesNotMatch(value, /t\.example/, `${html}\n→ ${clean}`);
    }
  }
});

test('a held-back image keeps its address, and says so', () => {
  const { html, blocked } = sanitiseHtml(`<img src="https://a.example/x.png?q='1'" alt="Logo">`);
  assert.equal(blocked, true);
  assert.deepEqual(
    attributes(html).find((a) => a.name === 'data-src')?.value,
    "https://a.example/x.png?q='1'",
  );
  assert.equal(sanitiseHtml('<p>plain</p>').blocked, false);
});

test("a sender's own data-src is not trusted", () => {
  assert.doesNotMatch(sanitiseHtml('<img data-src="javascript:alert(1)">').html, /data-src/);
});

test('ordinary mail keeps its images, links and formatting', () => {
  const { html } = sanitiseHtml(
    '<div style="color: rgb(1, 2, 3); background: linear-gradient(90deg, #fff, rgba(0,0,0,.5)); width: calc(100% - 4px)">' +
      '<img src="data:image/png;base64,AAAA"><img src="cid:logo@x"><a href="https://a.example/?a=1&amp;b=2">go</a></div>',
  );
  assert.match(html, /color:rgb\(1, 2, 3\)/);
  assert.match(html, /linear-gradient\(90deg, #fff, rgba\(0,0,0,\.5\)\)/);
  assert.match(html, /calc\(100% - 4px\)/);
  assert.match(html, /src="data:image\/png;base64,AAAA"/);
  assert.match(html, /src="cid:logo@x"/);
  assert.match(html, /href="https:\/\/a\.example\/\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer nofollow"/);
});
