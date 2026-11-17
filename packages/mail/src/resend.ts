// resend.ts — the same email through Resend's HTTP API: one POST over
// fetch (D-002), for when a domain is verified (plan/guest-email.md § 3).
// Switching is MAIL_TRANSPORT=resend; nothing else changes.

import { headerSafe, plainAddress, type MailMessage } from './message.js';
import type { MailResult } from './result.js';

export async function sendResend(m: MailMessage, from: string, key: string): Promise<MailResult> {
  plainAddress('From', from);
  plainAddress('To', m.to);
  if (m.replyTo !== null) plainAddress('Reply-To', m.replyTo);
  headerSafe('Subject', m.subject);
  // Resend writes the headers itself; a name keeps no character it could misread.
  const name = headerSafe('From name', m.fromName).replace(/["<>\\]/g, '');
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: `${name} <${from}>`, to: [m.to], ...(m.replyTo ? { reply_to: m.replyTo } : {}), subject: m.subject, text: m.text }),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) return 'ok';
    console.warn(`[mail] Resend answered ${response.status}`);
    // 4xx is about this email (a bad address, the test-domain restriction), except 429.
    return response.status >= 400 && response.status < 500 && response.status !== 429 ? 'gone' : 'retry';
  } catch (error) {
    console.warn(`[mail] Resend did not answer: ${(error as Error).message}`);
    return 'retry';
  }
}
