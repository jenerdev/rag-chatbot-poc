// guest-mail.ts — the guest's emails (plan/guest-email.md, D-181): what
// the outbox holds for ONE tenant, sent to each stay's guest.
//
//   mail_claim()        the rows, claimed, with the address read NOW
//   guestMailMessage()  the ONE wording of every guest email (pure, tested)
//   openMailer()        one connection for the run (@rag/mail)
//   mail_done()         what each send came to: ok, gone, retry
//
// Called in after() by every route whose write makes an event worth an
// email, and by the staff attention poll, which sweeps what a failed drain
// left. Always on the notifier token (D-166): mail_claim() returns
// addresses, and no other token may call it.
//
// With mail not configured (MAIL_TRANSPORT unset) nothing is claimed: the
// rows wait, and the claim retires them unsent after 48 hours.

import { mailConfig, openMailer, type MailMessage, type MailResult } from '@rag/mail';
import type { DrainResult } from './notify.js';
import type { BookingTenant } from './types.js';

/** One claimed row, as mail_claim() returns it. */
export interface MailClaimRow {
  outbox_id: number;
  kind: string;
  reference: string;
  guest_email: string;
  guest_name: string | null;
  first_night: string | null;
  nights: number | null;
  /** centavos */
  amount_due: number | null;
  pay_by: string | null;
  /** what Manage booking shows the guest for this kind: a decline's or a rejection's reason */
  note: string | null;
  business_name: string;
  reply_to: string | null;
  timezone: string;
}

/** "Fri 18 Dec 2026" for a YYYY-MM-DD date: a calendar date, formatted as UTC. */
function longDate(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).replace(',', '');
}

/** "Sat 21 Nov 2026, 11:59 pm" for an instant, in the tenant's zone (trap 9). */
function deadline(at: string, timezone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: timezone })
      .formatToParts(new Date(at))
      .map((p) => [p.type, p.value]),
  );
  return `${parts.weekday} ${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute} ${String(parts.dayPeriod).toLowerCase()}`;
}

/** 1250000 centavos → "₱12,500.00": money becomes text once, for a person. */
function money(centavos: number): string {
  return new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' }).format(centavos / 100);
}

/** What each kind says: the subject's words and the first paragraph. */
const WORDS: Record<string, { subject: string; lead: string }> = {
  received: { subject: 'Booking request received', lead: 'We have your booking request. It is not confirmed yet: we will email you once we have checked it.' },
  confirmed: { subject: 'Your booking is confirmed', lead: 'Your booking is confirmed. We look forward to welcoming you.' },
  cancelled: { subject: 'Your booking was cancelled', lead: 'Your booking will not go ahead.' },
  expired: { subject: 'Your booking request expired', lead: 'Your booking request expired because payment was not received in time.' },
  payment_verified: { subject: 'Payment received', lead: 'We have checked and verified your payment. Thank you.' },
  payment_rejected: { subject: 'We could not verify your payment', lead: 'We could not verify the proof of payment you sent. You can send a new one on Manage booking.' },
  change_approved: { subject: 'Your change request was approved', lead: 'Your request to change your booking was approved.' },
  change_rejected: { subject: 'Your change request was not approved', lead: 'Your request to change your booking was not approved. Your booking stays as it was.' },
};

/** The email for one claimed row. Pure: the drain sends exactly this. */
export function guestMailMessage(origin: string, slug: string, row: MailClaimRow): MailMessage {
  const words = WORDS[row.kind] ?? WORDS.received!;
  const when = row.first_night ? (row.nights && row.nights > 1 ? `${row.nights} nights from ${longDate(row.first_night)}` : longDate(row.first_night)) : null;
  const link = `${origin}/t/${slug}/manage?ref=${encodeURIComponent(row.reference)}`;
  const lines = [
    `Hi ${row.guest_name?.trim() || 'there'},`,
    '',
    words.lead,
    '',
    `Booking reference: ${row.reference}`,
    ...(when ? [`Dates: ${when}`] : []),
  ];
  if (row.note) lines.push(`Note from ${row.business_name}: ${row.note}`);
  if (row.kind === 'received' && row.amount_due && row.amount_due > 0) {
    lines.push(`Amount due: ${money(row.amount_due)}`);
    if (row.pay_by) lines.push(`Please pay by: ${deadline(row.pay_by, row.timezone)}`);
  }
  lines.push('', 'To see your booking, pay or ask for a change, use your reference here:', `Manage booking: ${link}`, '', row.business_name);
  if (row.reply_to === null) lines.push('', 'Please do not reply to this email. Use Manage booking or our chat instead.');
  return { to: row.guest_email, fromName: row.business_name, replyTo: row.reply_to, subject: `${words.subject} · ${row.reference}`, text: lines.join('\n') };
}

/** What one drain run came to. `skipped` rows were never tried (the connection had failed) and were charged nothing. */
export interface GuestMailDrainResult extends DrainResult {
  skipped: number;
}

/** Drain this tenant's guest mail. null: mail is not configured here. Never throws for a send that failed; that is a `retry`. */
export async function drainGuestMail(tenant: BookingTenant, origin: string): Promise<GuestMailDrainResult | null> {
  const config = mailConfig();
  if (!config) return null;
  const { data, error } = await tenant.db.rpc('mail_claim', { p_tenant_id: tenant.id });
  if (error) throw new Error(`Could not claim guest mail: ${error.message}`);
  const rows = (data ?? []) as MailClaimRow[];
  if (rows.length === 0) return { messages: 0, ok: 0, gone: 0, retry: 0, skipped: 0 };

  const results: MailResult[] = [];
  const mailer = await openMailer(config);
  try {
    // One by one, on one connection: a few emails per run, and Gmail limits
    // how fast one account may send.
    for (const row of rows) {
      let result: MailResult;
      try {
        result = await mailer.send(guestMailMessage(origin, tenant.slug, row));
      } catch (e) {
        // A message that cannot be built (a header refused) will never be: gone.
        console.warn(`[mail] ${tenant.slug}: ${row.reference} cannot be sent: ${(e as Error).message}`);
        result = 'gone';
      }
      results.push(result);
      // Recorded at once, not after the batch: a run cut short (a function
      // timeout) leaves only the unsent rows claimed, so no guest gets the
      // same email twice when the claim expires and they are taken again.
      const done = await tenant.db.rpc('mail_done', { p_results: [{ outbox: row.outbox_id, result }] });
      if (done.error) throw new Error(`Could not record the guest mail: ${done.error.message}`);
    }
  } finally {
    await mailer.close();
  }

  const count = (r: MailResult) => results.filter((x) => x === r).length;
  const summary = { messages: results.length, ok: count('ok'), gone: count('gone'), retry: count('retry'), skipped: count('skipped') };
  console.log(`[mail] ${tenant.slug}: ${summary.messages} email(s): ${summary.ok} sent, ${summary.gone} gone, ${summary.retry} retry, ${summary.skipped} skipped`);
  return summary;
}
