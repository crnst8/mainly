/**
 * Turning IMAP FETCH responses into rows.
 *
 * Everything here is pure: a fetch response in, a plain object out. That keeps
 * the interesting decisions — which part is the preview, what counts as an
 * attachment, what a subject means once "Re: Re: Fwd:" is stripped — testable
 * without a mail server, and keeps envelopes.ts about sequencing rather than
 * about MIME.
 */

import type { Addr } from '../contract/types.ts';

/* ── Addresses ─────────────────────────────────────────────────────────────── */

/** imapflow's envelope address shape. Both fields are optional in the wild. */
interface EnvelopeAddress {
  name?: string;
  address?: string;
}

export function toAddrs(list: EnvelopeAddress[] | undefined): Addr[] {
  if (!list?.length) return [];
  const out: Addr[] = [];
  for (const a of list) {
    // Group syntax ("undisclosed-recipients:;") yields entries with no address.
    // They carry no information a client can act on, so they are dropped.
    if (!a.address) continue;
    out.push({ name: a.name?.trim() || null, address: a.address.trim().toLowerCase() });
  }
  return out;
}

export function firstAddr(list: EnvelopeAddress[] | undefined): Addr {
  return toAddrs(list)[0] ?? { name: null, address: '' };
}

/* ── Subjects ──────────────────────────────────────────────────────────────── */

/**
 * Reply and forward prefixes, in the languages this server's mail actually
 * arrives in, plus the numbered variants Outlook produces ("RE[2]:").
 *
 * Anchored and applied repeatedly rather than globally: "Re: Fwd: Re: Invoice"
 * has to lose three prefixes, but "Notes on Re: something" must keep its text.
 */
const PREFIX = /^\s*(?:re|aw|antw|fwd?|wg|tr|rv|sv|vs|encaminhado)\s*(?:\[\d+\]\s*)?:\s*/i;

export function normaliseSubject(subject: string): string {
  let s = subject ?? '';
  // Mailing lists prepend a bracketed tag that is not part of the thread's
  // identity; two people replying from different lists must still thread.
  s = s.replace(/^\s*\[[^\]]{1,40}\]\s*/, '');
  for (let i = 0; i < 8; i++) {
    const next = s.replace(PREFIX, '');
    if (next === s) break;
    s = next;
  }
  return s.trim().replace(/\s+/g, ' ');
}

/* ── Message-IDs ───────────────────────────────────────────────────────────── */

/** Strip the angle brackets and whitespace. Comparison is by bare id. */
export function cleanId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const id = (/<([^<>]+)>/.exec(raw)?.[1] ?? raw).trim();
  return id.length ? id : null;
}

/** References is a space-separated list, root-first. Order is preserved: the
 *  first entry is the thread root and threading.ts relies on that. */
export function parseReferences(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const m of raw.matchAll(/<([^<>]+)>/g)) {
    const id = m[1]!.trim();
    if (id && !out.includes(id)) out.push(id);
    // Real threads are far shorter, and the check above is quadratic.
    if (out.length === 1000) break;
  }
  return out;
}

/** One header's value out of a raw header block, unfolded. Null when absent.
 *  The envelope fetch asks for a few headers in one block, so each reader
 *  has to pick its own out rather than scan the whole block. */
export function headerValue(raw: string | null | undefined, name: string): string | null {
  if (!raw) return null;
  const lines = raw.replace(/\r\n/g, '\n').replace(/\n[ \t]+/g, ' ').split('\n');
  const prefix = `${name.toLowerCase()}:`;
  const line = lines.find((l) => l.toLowerCase().startsWith(prefix));
  return line === undefined ? null : line.slice(prefix.length).trim();
}

/**
 * Whether the receiving server marked a message as spam.
 *
 * Two conventions cover the filters people run: SpamAssassin and Rspamd both
 * rewrite the subject to `***SPAM*** …` when configured to, and SpamAssassin
 * sets `X-Spam-Flag: YES`. Only the server's own verdict counts; this app
 * makes no judgement of its own about what is spam.
 */
export function isMarkedSpam(subject: string, headers: string | null | undefined): boolean {
  if (/^\s*\*{3}\s*spam\s*\*{3}/i.test(subject)) return true;
  return /^yes\b/i.test(headerValue(headers, 'x-spam-flag') ?? '');
}

/**
 * The mailing list a message came from, as RFC 2919 names it.
 *
 * `List-Id: Weekly news <news.example.com>` identifies the list by the part in
 * angle brackets; the phrase in front is a display name the sender can change
 * at will. Lower-cased because list ids are case-insensitive and the filter
 * compares them as keys.
 */
export function listIdOf(headers: string | null | undefined): string | null {
  const raw = headerValue(headers, 'list-id');
  if (!raw) return null;
  const id = (/<([^<>]+)>/.exec(raw)?.[1] ?? raw).trim().toLowerCase();
  return id ? id.slice(0, 255) : null;
}

/**
 * Whether a message was sent to many people at once.
 *
 * Any of the headers bulk senders are obliged or expected to set: an
 * unsubscribe address, a list id, or `Precedence: bulk | list | junk`. A
 * person writing to you sets none of them, which is what makes this one of the
 * strongest single signals the filter has.
 */
export function isBulk(headers: string | null | undefined): boolean {
  if (headerValue(headers, 'list-unsubscribe') || headerValue(headers, 'list-id')) return true;
  return /^(bulk|list|junk)\b/i.test(headerValue(headers, 'precedence') ?? '');
}

/* ── Body structure ────────────────────────────────────────────────────────── */

export interface BodyNode {
  part?: string;
  type?: string;
  parameters?: Record<string, string>;
  encoding?: string;
  size?: number;
  disposition?: string;
  dispositionParameters?: Record<string, string>;
  id?: string;
  childNodes?: BodyNode[];
}

function walk(node: BodyNode | undefined, visit: (n: BodyNode) => void): void {
  if (!node) return;
  visit(node);
  for (const child of node.childNodes ?? []) walk(child, visit);
}

const isLeaf = (n: BodyNode): boolean => !n.childNodes?.length;

const filenameOf = (n: BodyNode): string | null =>
  n.dispositionParameters?.filename ?? n.parameters?.name ?? null;

/**
 * The part to read for the list preview.
 *
 * text/plain wins over text/html because it needs no tag stripping, and an
 * attachment never wins at all — a .txt attachment is not the message.
 * Returns null for messages with no readable text part, which is normal for
 * calendar invites and bare attachments.
 */
export function previewPart(root: BodyNode | undefined): { part: string; node: BodyNode } | null {
  let plain: { part: string; node: BodyNode } | null = null;
  let html: { part: string; node: BodyNode } | null = null;

  walk(root, (n) => {
    if (!isLeaf(n) || n.disposition === 'attachment') return;
    // A single-part message has no part number; "1" and "TEXT" both address it,
    // and "1" is the one every server accepts.
    const part = n.part || '1';
    if (n.type === 'text/plain' && !plain) plain = { part, node: n };
    if (n.type === 'text/html' && !html) html = { part, node: n };
  });

  return plain ?? html;
}

/**
 * Attachment count from BODYSTRUCTURE alone — no body fetch.
 *
 * A leaf counts when it is explicitly `attachment`, or when it has a filename
 * and is not one of the alternative body parts. `inline` images referenced by
 * cid: are included: the list's paperclip should agree with the reader's
 * attachment row, and the reader lists them.
 */
export function countAttachments(root: BodyNode | undefined): number {
  const preview = previewPart(root);
  let count = 0;
  walk(root, (n) => {
    if (!isLeaf(n)) return;
    if (n.part && preview && n.part === preview.part) return;
    if (n.disposition === 'attachment') count++;
    else if (filenameOf(n) && !n.type?.startsWith('text/')) count++;
  });
  return count;
}

/* ── Transfer decoding ─────────────────────────────────────────────────────── */

/** Quoted-printable, per RFC 2045 §6.7. Soft line breaks first, then hex escapes. */
function decodeQuotedPrintable(input: Buffer): Buffer {
  const text = input.toString('binary').replace(/=(?:\r\n|\n|\r)/g, '');
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '=' && i + 2 < text.length) {
      const hex = text.slice(i + 1, i + 3);
      if (/^[0-9a-f]{2}$/i.test(hex)) {
        out.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    out.push(text.charCodeAt(i) & 0xff);
  }
  return Buffer.from(out);
}

/**
 * A body part's bytes as text.
 *
 * imapflow hands back the raw part unless the server answered a BINARY fetch,
 * so content-transfer-encoding is ours to undo. An unknown charset decodes as
 * UTF-8 with replacement characters rather than throwing: a preview with a few
 * mojibake glyphs is worth more than a message that fails to index.
 */
export function decodePart(
  bytes: Buffer,
  encoding: string | undefined,
  charset: string | undefined,
): string {
  let raw = bytes;
  const enc = encoding?.toLowerCase();
  if (enc === 'base64') raw = Buffer.from(bytes.toString('ascii'), 'base64');
  else if (enc === 'quoted-printable') raw = decodeQuotedPrintable(bytes);

  const label = (charset || 'utf-8').toLowerCase().replace(/^["']|["']$/g, '');
  try {
    return new TextDecoder(label, { fatal: false }).decode(raw);
  } catch {
    return raw.toString('utf8');
  }
}

/* ── Preview text ──────────────────────────────────────────────────────────── */

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  '#39': "'",
};

/*
 * Every pattern from here to `toPreview` runs on a stranger's text, on the
 * thread that also serves the API. None may rescan from each `<` or each line
 * to the end of the input: a 40 KB body of `<` and spaces once held the process
 * for half a minute. Where a regular expression cannot promise that, the code
 * walks with `indexOf`. parse.test.ts times the known bad shapes.
 */
const ELEMENT_NAMES =
  '!doctype|html|head|body|title|meta|link|style|script|table|tbody|thead|tfoot|tr|td|th|div|span|p|br|ul|ol|li|h[1-6]|blockquote|section|article|header|footer|main|a|img|strong|em|b|i';
const HTML_ELEMENT = new RegExp(`<\\s*(?:/\\s*)?(?:${ELEMENT_NAMES})\\b`, 'i');
const HTML_ELEMENT_START = new RegExp(`<\\s*(?:/\\s*)?(?:${ELEMENT_NAMES})(?:\\s|/?>|$)`, 'i');

/** Recognisable markup: a known element that closes, or one cut off short. */
const hasElement = (text: string): boolean => {
  const at = text.search(HTML_ELEMENT);
  return at !== -1 && (text.indexOf('>', at) !== -1 || HTML_ELEMENT_START.test(text));
};

function decodeEntities(text: string): string {
  return text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
    const key = name.toLowerCase();
    if (ENTITIES[key]) return ENTITIES[key];
    const point = key.startsWith('#x')
      ? parseInt(key.slice(2), 16)
      : key.startsWith('#')
        ? Number(key.slice(1))
        : Number.NaN;
    if (Number.isInteger(point) && point >= 0 && point <= 0x10ffff) {
      return String.fromCodePoint(point);
    }
    return whole;
  });
}

/**
 * Some senders declare an HTML body as text/plain, and some gateways encode a
 * complete HTML document one extra time. MIME metadata is the useful default,
 * but recognisable markup is better evidence than a broken declaration.
 */
export function looksLikeHtml(text: string): boolean {
  let candidate = text;
  for (let i = 0; i < 2; i++) {
    if (hasElement(candidate)) return true;
    const decoded = decodeEntities(candidate);
    if (decoded === candidate) break;
    candidate = decoded;
  }
  return hasElement(candidate);
}

/** Enough HTML-to-text for 200 characters of preview. The reader gets the real
 *  sanitised HTML; this only has to read like a sentence. */
export function htmlToText(html: string): string {
  // Decode before stripping so `&lt;div&gt;Hello&lt;/div&gt;` cannot leak its
  // tags into the list. Two passes cover the double-encoded output produced by
  // a handful of mailing-list gateways.
  let source = html;
  for (let i = 0; i < 2; i++) {
    const decoded = decodeEntities(source);
    if (decoded === source) break;
    source = decoded;
  }

  source = dropBlocks(source)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, ' ');

  // Up to the last `>` every tag closes. Past it, a `<` is a tag that lost its
  // end to the length cap, and nothing after it is text.
  const end = source.lastIndexOf('>') + 1;
  const tail = source.slice(end);
  const cut = tail.indexOf('<');
  return decodeEntities(source.slice(0, end).replace(/<[^>]+>/g, '') + (cut === -1 ? tail : tail.slice(0, cut)))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Remove comments, and `script`, `style` and `head` with their contents.
 *
 * A block that never closes runs to the end: the text was probably truncated
 * inside it, and an empty preview is preferable to showing CSS or JavaScript as
 * mail. An unclosed comment is left for the tag strip.
 */
function dropBlocks(html: string): string {
  const open = /<(script|style|head)\b|<!--/gi;
  let out = '';
  let from = 0;
  let commentsClose = true;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    const name = m[1];
    let end: number;
    if (name) {
      const body = html.indexOf('>', m.index);
      if (body === -1) break;
      const close = new RegExp(`</${name}\\s*>`, 'gi');
      close.lastIndex = body + 1;
      end = close.exec(html) ? close.lastIndex : html.length;
    } else {
      const close = commentsClose ? html.indexOf('-->', m.index + 4) : -1;
      if (close === -1) {
        commentsClose = false;
        continue;
      }
      end = close + 3;
    }
    out += `${html.slice(from, m.index)} `;
    from = end;
    open.lastIndex = end;
  }
  return out + html.slice(from);
}

export const PREVIEW_CHARS = 200;
/** Text read to find a preview. Two hundred characters never need more, and a
 *  body can be 30 MB. */
const PREVIEW_INPUT_MAX = 512 * 1024;

/**
 * Trim to preview length.
 *
 * Quoted reply blocks and the "On <date>, <person> wrote:" attribution are
 * dropped first: a preview made of the message you already read tells you
 * nothing about the reply.
 */
export function toPreview(input: string, isHtml: boolean): string {
  const text = input.slice(0, PREVIEW_INPUT_MAX);
  const containsHtml = isHtml || looksLikeHtml(text);
  let body = containsHtml ? htmlToText(text) : text;
  if (!containsHtml) {
    body = body
      .split(/\r?\n/)
      .filter((line) => !line.startsWith('>'))
      .join('\n');
  }
  body = body
    .replace(/^[^\S\r\n]*On .{0,120}wrote:[^\S\r\n]*$/gim, '')
    .replace(/^[^\S\r\n]*-{2,}[^\S\r\n]*(Original Message|Forwarded message)[^\S\r\n]*-{2,}[^\S\r\n]*$/gim, '')
    .replace(/\s+/g, ' ')
    .trim();
  return body.length > PREVIEW_CHARS ? `${body.slice(0, PREVIEW_CHARS - 1).trimEnd()}…` : body;
}

/* ── Flags ─────────────────────────────────────────────────────────────────── */

export interface FlagState {
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  draft: boolean;
  deleted: boolean;
}

export function readFlags(flags: Set<string> | undefined): FlagState {
  const has = (f: string) => flags?.has(f) ?? false;
  return {
    seen: has('\\Seen'),
    flagged: has('\\Flagged'),
    answered: has('\\Answered'),
    draft: has('\\Draft'),
    deleted: has('\\Deleted'),
  };
}
