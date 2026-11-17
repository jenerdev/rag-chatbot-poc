// message.ts — one email as the bytes SMTP carries (RFC 5322, RFC 2045–2047).
//
// Plain text only, UTF-8, the body in base64: base64 keeps every line short
// (RFC 5322 caps a line at 998; we wrap at 76 as RFC 2045 asks) and means
// no body line can start with "." or look like a header, whatever a guest's
// name or a staff note contains.
//
// Headers are where an email can be attacked: a CR or LF inside a value
// starts a NEW header ("Bcc: everyone"). Every value that reaches a header
// is checked here and refused, never cleaned, so a bad value is a bug we
// hear about, not a silently different email.

export interface MailMessage {
  to: string;
  /** shown as the sender's name: the business */
  fromName: string;
  /** where a guest's reply goes; null = no Reply-To header */
  replyTo: string | null;
  subject: string;
  text: string;
}

export class MailHeaderError extends Error {}

// One local part, an @, a domain with a dot: no spaces, no list separators,
// no brackets or quotes (so no display name and no second address).
const ADDRESS = /^[^\s@<>,;:"()\\[\]]+@[^\s@<>,;:"()\\[\]]+\.[^\s@<>,;:"()\\[\]]+$/;

/** Refuse a header value that could end the header it is in. */
export function headerSafe(field: string, value: string): string {
  if (/[\r\n\0]/.test(value)) throw new MailHeaderError(`${field} contains a line break`);
  return value;
}

/** One plain address, nothing around it: a list or a display name is refused. */
export function plainAddress(field: string, value: string): string {
  headerSafe(field, value);
  if (!ADDRESS.test(value)) throw new MailHeaderError(`${field} is not one plain email address`);
  return value;
}

/**
 * Text for a header, as RFC 2047 encoded words when it is not plain ASCII.
 * An encoded word may be at most 75 characters, so a long value becomes
 * several, folded onto continuation lines; a character is never split.
 */
export function encodeWords(value: string, always = false): string {
  if (!always && /^[\x20-\x7e]*$/.test(value)) return value;
  const words: string[] = [];
  let chunk = '';
  for (const ch of value) {
    // 45 bytes of UTF-8 are 60 characters of base64, inside 75 with the wrapper.
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk || words.length === 0) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

/** RFC 5322's date: "Wed, 18 Nov 2026 03:04:05 +0000". */
function mailDate(now: Date): string {
  return now.toUTCString().replace(/GMT$/, '+0000');
}

/** The base64 body, wrapped at 76 characters. Line ends become CRLF first. */
function body(text: string): string {
  const encoded = Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64');
  return encoded.match(/.{1,76}/g)?.join('\r\n') ?? '';
}

/** The whole message, headers and body, CRLF throughout. */
export function buildMime(m: MailMessage, from: string, now: Date, messageId: string): string {
  plainAddress('From', from);
  plainAddress('To', m.to);
  if (m.replyTo !== null) plainAddress('Reply-To', m.replyTo);
  headerSafe('From name', m.fromName);
  headerSafe('Subject', m.subject);
  headerSafe('Message-ID', messageId);
  const headers = [
    // The name is always encoded: quotes, commas and angle brackets in a
    // business name then cannot be read as part of the address.
    `From: ${encodeWords(m.fromName, true)} <${from}>`,
    `To: ${m.to}`,
    ...(m.replyTo !== null ? [`Reply-To: ${m.replyTo}`] : []),
    `Subject: ${encodeWords(m.subject)}`,
    `Date: ${mailDate(now)}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
  ];
  return `${headers.join('\r\n')}\r\n\r\n${body(m.text)}`;
}
