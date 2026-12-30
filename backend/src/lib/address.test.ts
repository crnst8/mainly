import assert from 'node:assert/strict';
import test from 'node:test';
import nodemailer from 'nodemailer';
import { isOneAddress, mailboxes, parseAddrHeader } from './address.ts';

const envelopeFor = async (to: { name: string | null; address: string }[]) => {
  const builder = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const sent = (await builder.sendMail({ from: 'me@x.test', to: mailboxes(to), text: 'x' })) as unknown as {
    envelope: { to: string[] };
    message: Buffer;
  };
  return { to: sent.envelope.to, raw: sent.message.toString() };
};

test("a sender's display name cannot add a recipient to the reply", async () => {
  for (const name of [
    'Bob, eve@evil.test',
    'eve@evil.test',
    '"Bob" <eve@evil.test>,',
    'Bob <eve@evil.test>',
    'Bob\r\nBcc: eve@evil.test',
    'x" <eve@evil.test>, "y',
  ]) {
    const { to, raw } = await envelopeFor([{ name, address: 'bob@x.test' }]);
    assert.deepEqual(to, ['bob@x.test'], name);
    assert.doesNotMatch(raw, /^Bcc:/im, name);
  }
});

test('an address field holds one address', () => {
  for (const ok of ['a@b.c', 'first.last+tag@sub.example.com', "o'brien@example.com"]) {
    assert.equal(isOneAddress(ok), true, ok);
  }
  for (const bad of ['a@b.c, d@e.f', 'a@b.c d@e.f', '<a@b.c>', 'a@b.c\r\nBcc: d@e.f', 'a', '', 'a@b@c']) {
    assert.equal(isOneAddress(bad), false, bad);
  }
  assert.throws(() => mailboxes([{ name: null, address: 'a@b.c,d@e.f' }]), /not a valid email/);
});

test('header addresses are read, including quoted commas', () => {
  assert.deepEqual(parseAddrHeader('"Smith, John" <J@x.test>, plain@y.test, junk'), [
    { name: 'Smith, John', address: 'j@x.test' },
    { name: 'plain@y.test', address: 'plain@y.test' },
  ]);
  assert.deepEqual(parseAddrHeader(null), []);
});

test('a hostile header is read in linear time', () => {
  const started = performance.now();
  for (const raw of ['a,'.repeat(500_000), '"'.repeat(1_000_000), 'a'.repeat(1_000_000)]) parseAddrHeader(raw);
  assert.ok(performance.now() - started < 1000);
});
