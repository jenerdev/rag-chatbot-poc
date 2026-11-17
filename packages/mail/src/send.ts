// send.ts — one sender for the drain, whichever transport is configured.

import tls from 'node:tls';
import type { Duplex } from 'node:stream';
import type { MailConfig } from './config.js';
import type { MailMessage } from './message.js';
import { sendResend } from './resend.js';
import type { MailResult } from './result.js';
import { SmtpSession } from './smtp.js';

export interface Mailer {
  send(m: MailMessage): Promise<MailResult>;
  close(): Promise<void>;
}

export interface MailerOptions {
  /** tests: a plain socket to a fake server instead of TLS to the real one */
  connect?: (host: string, port: number) => Duplex;
  /** how long to wait for each server reply (default 15 s) */
  timeoutMs?: number;
}

/** MAIL_REDIRECT_TO: the email goes to one address, and its subject names who it was for. */
function redirected(m: MailMessage, to: string | null): MailMessage {
  return to ? { ...m, to, subject: `[to ${m.to}] ${m.subject}` } : m;
}

export async function openMailer(config: MailConfig, options: MailerOptions = {}): Promise<Mailer> {
  if (config.transport === 'resend') {
    const key = config.resendKey!;
    return { send: (m) => sendResend(redirected(m, config.redirectTo), config.from, key), close: async () => {} };
  }
  const smtp = config.smtp!;
  // Implicit TLS: encrypted before the first byte, and the certificate is
  // checked against the host name (servername), so the password never
  // crosses the network in the clear or to the wrong server.
  const socket = options.connect ? options.connect(smtp.host, smtp.port) : tls.connect({ host: smtp.host, port: smtp.port, servername: smtp.host });
  const session = new SmtpSession(socket, { from: config.from, user: smtp.user, password: smtp.password }, options.timeoutMs ?? 15_000);
  await session.open();
  return { send: (m) => session.send(redirected(m, config.redirectTo)), close: () => session.close() };
}
