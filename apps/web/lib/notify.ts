import 'server-only';
import { after } from 'next/server';
import { drainGuestMail, drainNotifications, type BookingTenant } from '@rag/bookings';
import { notifierClient } from '@rag/db';
import { appOrigin } from './app-origin';

/**
 * Drain this tenant's notification outbox AFTER the response is sent
 * (plan/notifications.md Phase 5, § 7 q5): the guest's answer never waits on
 * a push service, and a push service that is down never fails their request
 * (Rule 1: the event, and so the outbox row, is already committed).
 *
 * Called by the three guest writes that make news (a web request, a proof, a
 * change request), and by the staff attention poll, which sweeps whatever a
 * failed drain left. A failure is logged and left for that sweep.
 *
 * D-166 (audit S-10): whoever calls it, the drain runs on its OWN token
 * (notifierClient(): this tenant, no user, `app_notifier`), the only one
 * notify_claim() and notify_done() accept. Never on the guest's chat token
 * or a member's staff token, so neither can drain the queue if it leaks.
 */
export function notifyAfter(tenant: BookingTenant): void {
  after(async () => {
    try {
      await drainNotifications({ ...tenant, db: notifierClient(tenant.id) });
    } catch (error) {
      console.error(`[notify] ${tenant.slug}: the drain failed, the next poll retries: ${(error as Error).message}`);
    }
  });
}

/**
 * Send this tenant's guest emails AFTER the response (plan/guest-email.md,
 * D-181), the same way: the event, and so the outbox row, is committed
 * already, so a mail server that is slow or down never delays or fails the
 * request. Called by every route whose write can make a guest email (a web
 * or staff request, a staff decision, a payment review, a change decision)
 * and by the attention poll, which sweeps what a failed drain left and the
 * expiries a staff list's sweep wrote.
 *
 * The Manage booking link's origin is configuration (APP_URL, D-169), never
 * the request's Host. On the notifier token: mail_claim() returns
 * addresses, and accepts no other.
 */
export function mailAfter(tenant: BookingTenant, request: Request): void {
  after(async () => {
    try {
      await drainGuestMail({ ...tenant, db: notifierClient(tenant.id) }, appOrigin(process.env, request.url));
    } catch (error) {
      console.error(`[mail] ${tenant.slug}: the drain failed, the next poll retries: ${(error as Error).message}`);
    }
  });
}
