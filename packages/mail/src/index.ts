// @rag/mail — email by hand (plan/guest-email.md, D-181).
//
// No nodemailer: SMTP is a short text conversation over TLS (smtp.ts), the
// message is RFC 5322 text (message.ts), and Resend is one POST (resend.ts).
// Reading order: message, smtp, resend, send, config.
//
// Server only: the SMTP password and the Resend key are secrets, read in
// ONE function, mailConfig(); `server-only` makes importing this package
// from a Client Component a build error.

import 'server-only';

export { mailConfig, type MailConfig } from './config.js';
export { buildMime, MailHeaderError, type MailMessage } from './message.js';
export type { MailResult } from './result.js';
export { openMailer, type Mailer, type MailerOptions } from './send.js';
