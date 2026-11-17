import { NextResponse } from 'next/server';
import { requestBooking } from '@rag/bookings';
import { requireApplication } from '@/lib/applications';
import { mailAfter, notifyAfter } from '@/lib/notify';
import { allow, clientIp } from '@/lib/rate-limit';
import { badRequest } from '@/lib/route';
import { bookRequestSchema, firstError } from '@/lib/schemas';
import { requireFeature } from '@/lib/feature-flags';
import { withTenantRoute } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Send a booking request. THE one open write (plan/customer-booking.md
 * Rule 2, § 2.1): no login, like the chat, and it can only ever create
 * `pending` rows that hold nothing (D-070).
 *
 * Three limits, weakest first:
 *   - the honeypot: `website` is hidden from people, so a filled one is a bot;
 *   - a per-IP window, ONE count in Postgres for every instance (lib/rate-limit.ts, D-137);
 *   - request_booking()'s per-contact limit in SQL, the one that holds:
 *     BookingLimitError, a 429 through the one error map.
 *
 * On the CHAT token. The chat token has no insert policy on `bookings`; the
 * only way in is request_booking(), security definer, which checks the
 * token's tenant itself. There is deliberately no requireAdmin(): this route
 * is open by design.
 */
export const POST = withTenantRoute(async (request, { tenant }) => {
  await requireApplication(tenant, 'bookings');
  await requireFeature(tenant, 'booking_page');

  const parsed = bookRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return badRequest(firstError(parsed.error));
  const { website, consent: _ticked, ...input } = parsed.data;
  if (website) return badRequest('The request could not be sent.');

  if (!(await allow(tenant, `${tenant.id}|${clientIp(request)}`))) {
    return NextResponse.json({ error: 'Too many requests from here. Please try again in a few minutes.' }, { status: 429 });
  }

  const made = await requestBooking(tenant, input);
  // Staff hear of it (plan/notifications.md): after the response, never before.
  mailAfter(tenant, request);
  notifyAfter(tenant);
  return NextResponse.json(made, { status: 201 });
});
