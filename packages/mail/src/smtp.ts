// smtp.ts — SMTP by hand (RFC 5321), over implicit TLS (port 465).
//
// An email is a short conversation: the server greets (220), we say who we
// are (EHLO), log in (AUTH PLAIN, RFC 4616: "\0user\0password" in base64),
// then per message: MAIL FROM, RCPT TO, DATA, the message, a line holding
// only "." to end it. RSET clears the envelope between messages, QUIT says
// goodbye. Every answer is a three-digit code: 2xx/3xx go on, 4xx is "try
// later", 5xx is "no". A reply can span lines ("250-…" then "250 …"); the
// space after the code marks its last line.
//
// One connection serves a whole drain run, so the server sees one login per
// run, not one per email.

import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { buildMime, MailHeaderError, type MailMessage } from './message.js';
import type { MailResult } from './result.js';

interface Reply {
  code: number;
  text: string;
}

/** Reads whole replies off the socket, one at a time, each with a timeout. */
class ReplyReader {
  private buffer = '';
  private lines: string[] = [];
  private ready: Reply[] = [];
  private waiting: ((r: Reply | Error) => void) | null = null;
  private failure: Error | null = null;

  constructor(socket: Duplex, private timeoutMs: number) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      this.drain();
    });
    const fail = (error: Error) => {
      this.failure ??= error;
      const waiting = this.waiting;
      this.waiting = null;
      waiting?.(this.failure);
    };
    socket.on('error', fail);
    socket.on('close', () => fail(new Error('the mail server closed the connection')));
  }

  private drain() {
    let i: number;
    while ((i = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, i).replace(/\r$/, '');
      this.buffer = this.buffer.slice(i + 1);
      this.lines.push(line);
      // The last line of a reply: the code, then a space (or nothing).
      if (/^\d{3}(?: |$)/.test(line)) {
        const reply = { code: Number(line.slice(0, 3)), text: this.lines.join('\n') };
        this.lines = [];
        const waiting = this.waiting;
        this.waiting = null;
        if (waiting) waiting(reply);
        else this.ready.push(reply);
      }
    }
  }

  next(): Promise<Reply> {
    const ready = this.ready.shift();
    if (ready) return Promise.resolve(ready);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = null;
        reject(new Error(`the mail server did not answer in ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      this.waiting = (r) => {
        clearTimeout(timer);
        if (r instanceof Error) reject(r);
        else resolve(r);
      };
    });
  }
}

/**
 * The server answered, and the answer was no. The session itself is still
 * usable. The message keeps the code and the enhanced status ("550 5.1.1")
 * and never the server's text, which often echoes the guest's address
 * (personal data stays out of the logs).
 */
class Refused extends Error {
  constructor(public reply: Reply, step: string) {
    const enhanced = /^\d{3}[ -](\d\.\d{1,3}\.\d{1,3})/.exec(reply.text)?.[1];
    super(`${step} refused: ${reply.code}${enhanced ? ` ${enhanced}` : ''}`);
  }
}

export interface SmtpSettings {
  from: string;
  user: string;
  password: string;
}

export class SmtpSession {
  private reader: ReplyReader;
  /** set when the connection or the login failed: no later send is tried */
  private broken: Error | null = null;
  /** one row has been charged an attempt for this failure; the rest are `skipped` */
  private charged = false;
  /** an envelope was started: RSET before the next one */
  private dirty = false;

  constructor(private socket: Duplex, private settings: SmtpSettings, timeoutMs: number) {
    this.reader = new ReplyReader(socket, timeoutMs);
  }

  private async command(line: string | null, step: string, ok: (code: number) => boolean): Promise<Reply> {
    if (line !== null) this.socket.write(`${line}\r\n`);
    const reply = await this.reader.next();
    if (!ok(reply.code)) throw new Refused(reply, step);
    return reply;
  }

  /** The greeting, EHLO and the login. */
  async open(): Promise<void> {
    try {
      await this.command(null, 'greeting', (c) => c === 220);
      await this.command('EHLO localhost', 'EHLO', (c) => c === 250);
      const plain = Buffer.from(`\0${this.settings.user}\0${this.settings.password}`, 'utf8').toString('base64');
      // The error never carries this line: it is the password, base64'd.
      await this.command(`AUTH PLAIN ${plain}`, 'login', (c) => c === 235);
    } catch (error) {
      this.broken = error as Error;
      console.error(`[mail] could not open the SMTP session: ${(error as Error).message}`);
    }
  }

  async send(m: MailMessage): Promise<MailResult> {
    if (this.broken) {
      // The first row after a failure pays one attempt (so a login that
      // keeps failing still runs out, and backs off); the rest were never
      // tried and pay nothing.
      if (this.charged) return 'skipped';
      this.charged = true;
      return 'retry';
    }
    const from = this.settings.from;
    let mime: string;
    try {
      mime = buildMime(m, from, new Date(), `<${randomUUID()}@${from.split('@')[1]}>`);
    } catch (error) {
      // A header that could inject another (a line break in a name) will
      // never be sendable: gone, and the session is untouched.
      if (error instanceof MailHeaderError) {
        console.warn(`[mail] a message was refused before sending: ${error.message}`);
        return 'gone';
      }
      throw error;
    }
    try {
      if (this.dirty) await this.command('RSET', 'RSET', (c) => c === 250);
      this.dirty = true;
      // A 5xx here is about us (the sender, the login), not the address: retry.
      await this.command(`MAIL FROM:<${from}>`, 'MAIL FROM', (c) => c === 250);
      const gone = await this.refusedForGood(() => this.command(`RCPT TO:<${m.to}>`, 'RCPT TO', (c) => c === 250 || c === 251));
      if (gone) return 'gone';
      await this.command('DATA', 'DATA', (c) => c === 354);
      // Dot-stuffing (RFC 5321 § 4.5.2): a line starting with "." gets one
      // more, so no line of the message can end it early. (A base64 body
      // never starts a line with "."; this is for the rule, not the case.)
      const stuffed = mime.replace(/(^|\r\n)\./g, '$1..');
      const refused = await this.refusedForGood(() => this.command(`${stuffed}\r\n.`, 'message', (c) => c === 250));
      return refused ? 'gone' : 'ok';
    } catch (error) {
      // A refusal leaves the session usable; a timeout or a dropped
      // connection does not, and the rest of the run is `retry`.
      if (!(error instanceof Refused)) {
        this.broken = error as Error;
        this.charged = true;
      }
      console.warn(`[mail] send failed, will retry: ${(error as Error).message}`);
      return 'retry';
    }
  }

  /** true when the step was refused with a 5xx (this address or message will never go); a 4xx throws on. */
  private async refusedForGood(step: () => Promise<Reply>): Promise<boolean> {
    try {
      await step();
      return false;
    } catch (error) {
      if (error instanceof Refused && error.reply.code >= 500) {
        console.warn(`[mail] refused for good: ${error.message}`);
        return true;
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    if (!this.broken) {
      try {
        await this.command('QUIT', 'QUIT', () => true);
      } catch {
        // Everything is sent: a server that hangs up without a 221 changes nothing.
      }
    }
    this.socket.destroy();
  }
}
