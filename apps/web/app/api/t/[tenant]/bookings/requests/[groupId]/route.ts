import { NextResponse } from 'next/server';
import { cancelStay, confirmRequest, declineRequest } from '@rag/bookings';
import { requireAdmin } from '@/lib/admin-auth';
import { requireApplication } from '@/lib/applications';
import { badRequest } from '@/lib/route';
import { decideRequestSchema, firstError } from '@/lib/schemas';
import { mailAfter } from '@/lib/notify';
import { withTenantRoute } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Confirm or decline a whole request: `{ "action": "confirm" }` or
 * `{ "action": "decline" }`; or cancel a confirmed stay, `{ "action": "cancel" }`. Every night and unit in ONE statement, so a stay
 * is never half confirmed (plan/customer-booking.md § 2.6).
 *
 *   200  done (and done again: confirming a confirmed request is still 200)
 *   404  not this tenant's, not there, or already decided the other way;
 *        deliberately one answer, so request ids cannot be probed
 *   409  a night was confirmed for another booking; nothing changed
 *        (bookings_no_overlap's 23P01, through the one error map)
 */
export const PATCH = withTenantRoute<{ groupId: string }>(async (request, { tenant, params }) => {
  tenant = await requireAdmin(request, tenant, 'bookings:write');
  await requireApplication(tenant, 'bookings');

  const parsed = decideRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return badRequest(firstError(parsed.error));

  const { action, note } = parsed.data;
  const done =
    action === 'confirm'
      ? await confirmRequest(tenant, params.groupId, note)
      : action === 'cancel'
        ? await cancelStay(tenant, params.groupId, note)
        : await declineRequest(tenant, params.groupId, note);
  if (!done) return NextResponse.json({ error: 'No such request' }, { status: 404 });
  mailAfter(tenant, request);
  return NextResponse.json({ status: parsed.data.action === 'confirm' ? 'confirmed' : 'cancelled' });
});
