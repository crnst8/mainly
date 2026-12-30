/**
 * Mail addresses on their way into a message header.
 *
 * Names and addresses are handed to nodemailer as separate fields, never as one
 * `Name <address>` string. A string is parsed again as an address *list*, and
 * the name in a reply was chosen by whoever wrote the original message: one
 * called `Bob, eve@example.net` would add a recipient nobody sees.
 */

import type { Addr } from '../contract/types.ts';
import { badRequest } from './errors.ts';

export interface Mailbox {
  name: string;
  address: string;
}

/** One address and nothing else: no list separators, brackets or whitespace. */
const ONE_ADDRESS = /^[^\s<>(),;:"\\@\0-\x1f\x7f]+@[^\s<>(),;"\\@\0-\x1f\x7f]+$/;

export const isOneAddress = (value: string): boolean =>
  value.length <= 320 && ONE_ADDRESS.test(value);

export function mailbox(name: string | null | undefined, address: string): Mailbox {
  const bare = String(address).trim();
  if (!isOneAddress(bare)) throw badRequest(`'${bare.slice(0, 100)}' is not a valid email address`);
  return { name: String(name ?? '').replace(/[\0-\x1f\x7f]+/g, ' ').trim(), address: bare };
}

export const mailboxes = (list: Addr[]): Mailbox[] =>
  list.filter((a) => a.address).map((a) => mailbox(a.name, a.address));

/** Longest header value worth reading, and most addresses worth listing. */
const MAX_HEADER = 64 * 1024;
const MAX_ADDRESSES = 500;

/**
 * Addresses out of a raw header line.
 *
 * Forgiving and small: it runs on headers already parsed and stored, for the
 * reader's Bcc line and the composer's reply-to default. Anything it cannot
 * read becomes an address with no display name. One pass over the text, because
 * the header is a stranger's and can be as long as they like.
 */
export function parseAddrHeader(raw: string | null | undefined): Addr[] {
  if (!raw) return [];
  const text = raw.slice(0, MAX_HEADER);
  const out: Addr[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i <= text.length && out.length < MAX_ADDRESSES; i++) {
    if (text[i] === '"') quoted = !quoted;
    // Commas inside quotes do not separate: `"Smith, John" <j@x>` is one entry.
    if (i < text.length && (text[i] !== ',' || quoted)) continue;
    const found = readOne(text.slice(start, Math.min(i, start + 1000)));
    if (found) out.push(found);
    start = i + 1;
  }
  return out;
}

function readOne(part: string): Addr | null {
  const angled = /<([^<>@\s]+@[^<>\s]+)>/.exec(part);
  const address = (angled?.[1] ?? /[^\s<>,]+@[^\s<>,]+/.exec(part)?.[0])?.toLowerCase();
  if (!address) return null;
  const name = part
    .slice(0, angled ? part.indexOf('<') : part.length)
    .trim()
    .replace(/^"|"$/g, '');
  return { name: name || null, address };
}
