import { describe, expect, it } from 'vitest';
import { buildMime, MailHeaderError, type MailMessage } from './message.js';

const base: MailMessage = { to: 'guest@example.org', fromName: 'Villa Sol', replyTo: null, subject: 'Hello', text: 'Line one\nLine two' };
const now = new Date('2026-11-18T03:04:05Z');

function bodyOf(mime: string): string {
  const [, body] = mime.split('\r\n\r\n');
  return Buffer.from(body!.replace(/\r\n/g, ''), 'base64').toString('utf8');
}

describe('buildMime', () => {
  it('encodes a non-ASCII subject as an RFC 2047 word', () => {
    const mime = buildMime({ ...base, subject: 'Café · VIL-ABC123' }, 'sender@gmail.com', now, '<id@x>');
    const line = mime.split('\r\n').find((l) => l.startsWith('Subject: '))!;
    expect(line).toMatch(/^Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    expect(Buffer.from(line.slice('Subject: =?UTF-8?B?'.length, -2), 'base64').toString('utf8')).toBe('Café · VIL-ABC123');
  });

  it('encodes the display name so quotes cannot break the From header', () => {
    const mime = buildMime({ ...base, fromName: 'Villa "Sol"' }, 'sender@gmail.com', now, '<id@x>');
    const from = mime.split('\r\n').find((l) => l.startsWith('From: '))!;
    expect(from).toMatch(/^From: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <sender@gmail\.com>$/);
  });

  it.each(['to', 'fromName', 'subject', 'replyTo'] as const)('refuses a CR or LF in %s', (field) => {
    expect(() => buildMime({ ...base, replyTo: 'a@b.c', [field]: 'x\r\nBcc: evil@x.y' }, 'sender@gmail.com', now, '<id@x>')).toThrow(MailHeaderError);
    expect(() => buildMime({ ...base, replyTo: 'a@b.c', [field]: 'x\nBcc: evil@x.y' }, 'sender@gmail.com', now, '<id@x>')).toThrow(MailHeaderError);
  });

  it('refuses an address that is not one plain address', () => {
    expect(() => buildMime({ ...base, to: 'a@b.c, d@e.f' }, 'sender@gmail.com', now, '<id@x>')).toThrow(MailHeaderError);
  });

  it('keeps every body line at 76 characters or fewer and decodes to the text exactly', () => {
    const text = 'ñ'.repeat(300) + '\n.\nend';
    const mime = buildMime({ ...base, text }, 'sender@gmail.com', now, '<id@x>');
    const body = mime.split('\r\n\r\n')[1]!;
    for (const line of body.split('\r\n')) expect(line.length).toBeLessThanOrEqual(76);
    expect(bodyOf(mime)).toBe(text.replace(/\n/g, '\r\n'));
  });

  it('writes Reply-To only when one is given', () => {
    expect(buildMime(base, 'sender@gmail.com', now, '<id@x>')).not.toContain('Reply-To:');
    expect(buildMime({ ...base, replyTo: 'desk@villa.ph' }, 'sender@gmail.com', now, '<id@x>')).toContain('\r\nReply-To: desk@villa.ph\r\n');
  });

  it('carries the plain-text headers', () => {
    const mime = buildMime(base, 'sender@gmail.com', now, '<id@x>');
    expect(mime).toContain('\r\nTo: guest@example.org\r\n');
    expect(mime).toContain('\r\nMIME-Version: 1.0\r\n');
    expect(mime).toContain('\r\nContent-Type: text/plain; charset=utf-8\r\n');
    expect(mime).toContain('\r\nContent-Transfer-Encoding: base64\r\n');
    expect(mime).toContain('\r\nMessage-ID: <id@x>\r\n');
    expect(mime).toContain('Date: Wed, 18 Nov 2026 03:04:05 +0000');
  });
});
