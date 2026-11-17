// config.ts — the ONE reader of the mail settings (like vapidKeys() for
// push). Unset MAIL_TRANSPORT = mail is off and everything else works: the
// outbox waits, and a row older than 48 hours is retired unsent.
//
// The SMTP password and the Resend key are secrets like the token signer:
// read here, on the server, and never in a Client Component (`server-only`
// on the package's index).

export interface MailConfig {
  transport: 'smtp' | 'resend';
  /** the envelope and From address */
  from: string;
  /** development: every email goes here instead, its subject naming the real recipient */
  redirectTo: string | null;
  smtp?: { host: string; port: number; user: string; password: string };
  resendKey?: string;
}

type Env = Record<string, string | undefined>;

function need(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Mail is switched on (MAIL_TRANSPORT) but ${name} is not set.`);
  return value;
}

export function mailConfig(env: Env = process.env): MailConfig | null {
  const transport = env.MAIL_TRANSPORT?.trim();
  if (!transport) return null;
  const redirectTo = env.MAIL_REDIRECT_TO?.trim() || null;
  if (transport === 'smtp') {
    const from = need(env, 'MAIL_FROM');
    const port = Number(env.SMTP_PORT?.trim() || 465);
    if (!Number.isInteger(port) || port <= 0) throw new Error('SMTP_PORT must be a port number.');
    return { transport, from, redirectTo, smtp: { host: need(env, 'SMTP_HOST'), port, user: need(env, 'SMTP_USER'), password: need(env, 'SMTP_PASSWORD') } };
  }
  if (transport === 'resend') {
    return { transport, from: need(env, 'MAIL_FROM'), redirectTo, resendKey: need(env, 'RESEND_API_KEY') };
  }
  throw new Error(`MAIL_TRANSPORT must be "smtp" or "resend", not "${transport}".`);
}
