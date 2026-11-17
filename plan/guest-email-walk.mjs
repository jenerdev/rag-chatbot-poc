// plan/guest-email-walk.mjs — guest email end to end (D-181, plan/guest-email.md).
//
// A throwaway tenant with the Guest emails feature on, one stay walked
// through four moments, and after each the REAL drain (drainGuestMail on
// the notifier token) sending through the REAL transport in .env. With
// MAIL_REDIRECT_TO set, every email lands in that one inbox, its subject
// naming the made-up guest it was for.
//
//   1. a web request          → "Booking request received"
//   2. staff confirm          → "Your booking is confirmed"
//   3. a proof rejected       → "We could not verify your payment"
//   4. a reschedule approved  → ONE "Your change request was approved"
//
// Each check reads the outbox: one row per moment, sent_at set, and the
// drain's own count (1 sent). The user then reads the four emails.
// The tenant, its user and its proof are removed at the end, by id.
//
//   cd packages/db && node --conditions=react-server --env-file=../../.env ../../plan/guest-email-walk.mjs

import { randomBytes, randomUUID } from 'node:crypto';
import { drainGuestMail } from '../packages/bookings/dist/index.js';
import { mintTenantToken, notifierClient, scopedClient } from '../packages/db/dist/index.js';
import { supabase } from '../packages/db/dist/service.js';

if (!process.env.MAIL_TRANSPORT) {
  console.error('MAIL_TRANSPORT is not set in .env: nothing would be sent. See .env.example.');
  process.exit(1);
}
if (!process.env.MAIL_REDIRECT_TO) {
  console.error('Set MAIL_REDIRECT_TO in .env first: the walk mails made-up guests, so every email must go to your inbox.');
  process.exit(1);
}

const ORIGIN = process.env.APP_URL?.trim() || 'http://localhost:3000';
let failures = 0;
const check = (ok, what, detail) => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}  — ${detail}`);
};

const slug = `mail-walk-${Date.now().toString(36)}`;
const { data: tenant, error: tenantError } = await supabase.from('tenants').insert({ slug, business_name: 'Mail Walk Resort', assistant_name: 'Walk', guest_contact_email: process.env.MAIL_REDIRECT_TO }).select('id, slug').single();
if (tenantError) throw new Error(tenantError.message);
let userId = null;
const proofs = [];
try {
  const method = { kind: 'gcash', label: 'GCash', account_name: 'Walk', account_number: '0917 000 0000' };
  const must = (r, what) => {
    if (r.error) throw new Error(`${what}: ${r.error.message}`);
    return r.data;
  };
  must(await supabase.from('tenant_applications').insert({ tenant_id: tenant.id, application_key: 'bookings', config: { timezone: 'Asia/Manila', booking_type: 'per_room', payments: { methods: [method], fee: { kind: 'full' }, reschedule_until_days_before: 3 } } }), 'application');
  must(await supabase.from('tenant_features').insert({ tenant_id: tenant.id, feature: 'guest_email', enabled: true }), 'feature');
  const unit = must(await supabase.from('units').insert({ tenant_id: tenant.id, name: 'Garden Room', capacity: 2, sort_order: 1, active: true }).select('id').single(), 'unit');
  const slot = must(await supabase.from('slots').insert({ tenant_id: tenant.id, name: 'Overnight', start_time: '14:00', duration: '22 hours', nightly: true }).select('id').single(), 'slot');
  must(await supabase.from('unit_rates').insert({ tenant_id: tenant.id, unit_id: unit.id, slot_id: slot.id, weekday_price: 350000, weekend_price: 450000 }), 'rates');
  const user = must(await supabase.auth.admin.createUser({ email: `mail-walk-${Date.now()}@example.com`, password: randomBytes(24).toString('base64url'), email_confirm: true }), 'user');
  userId = user.user.id;
  must(await supabase.from('memberships').insert({ user_id: userId, tenant_id: tenant.id, role: 'owner' }), 'membership');

  const chat = scopedClient(mintTenantToken({ tenantId: tenant.id }));
  const owner = scopedClient(mintTenantToken({ tenantId: tenant.id, userId, admin: true }));
  const notifier = { id: tenant.id, slug: tenant.slug, db: notifierClient(tenant.id) };
  const outbox = async () => (await supabase.from('guest_mail_outbox').select('id, kind, sent_at').eq('tenant_id', tenant.id).order('id')).data ?? [];
  const drainAndCheck = async (kind, what) => {
    const result = await drainGuestMail(notifier, ORIGIN);
    const rows = await outbox();
    const fresh = rows.filter((r) => r.kind === kind);
    check(result?.ok === 1 && result.retry === 0 && fresh.length === 1 && fresh[0].sent_at, what, `drain ${JSON.stringify(result)} · rows ${rows.map((r) => `${r.kind}${r.sent_at ? '✓' : '…'}`).join(',')}`);
  };

  // 1. A web request.
  const made = must(await chat.rpc('request_booking_with_consent', {
    p_consent_version: '1', p_tenant_id: tenant.id, p_slot_id: slot.id, p_unit_ids: [unit.id], p_guests: [2], p_check_in: '2027-03-08', p_nights: 2,
    p_name: 'Ana Reyes', p_phone: '0917 555 0101', p_email: 'ana.reyes@example.com', p_notes: null, p_promo_code: null,
  }), 'request');
  const reference = made[0].reference;
  const { data: stay } = await supabase.from('stays').select('group_id').eq('tenant_id', tenant.id).eq('reference', reference).single();
  await drainAndCheck('received', `1. a web request (${reference}) is one "received" email, sent`);

  // 2. Staff confirm.
  must(await owner.from('bookings').update({ status: 'confirmed', decision_note: 'See you soon' }).eq('tenant_id', tenant.id).eq('group_id', stay.group_id).eq('status', 'pending'), 'confirm');
  await drainAndCheck('confirmed', '2. staff confirming is one "confirmed" email, sent');

  // 3. A proof, rejected.
  const path = `${tenant.id}/incoming/${randomUUID()}.png`;
  proofs.push(path);
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  must(await chat.storage.from('payment-proofs').upload(path, PNG, { contentType: 'image/png', upsert: false }), 'upload');
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
  must(await chat.rpc('submit_payment', { p_tenant_id: tenant.id, p_reference: reference, p_contact: 'ana.reyes@example.com', p_proof_path: path, p_method: 'GCash', p_claimed_amount: 700000, p_paid_on: today, p_payer_reference: null, p_idempotency_key: randomUUID() }), 'proof');
  const payment = must(await supabase.from('payments').select('id').eq('tenant_id', tenant.id).eq('status', 'submitted').single(), 'payment');
  must(await owner.rpc('review_payment', { p_tenant_id: tenant.id, p_payment_id: payment.id, p_action: 'reject', p_amount: null, p_account_checked: false, p_note: 'The screenshot shows a different amount.', p_confirm: false }), 'reject');
  await drainAndCheck('payment_rejected', '3. a rejected proof is one "payment_rejected" email (the reason in it), sent');

  // 4. A reschedule, approved: several events in one transaction, ONE email.
  must(await chat.rpc('request_change', { p_tenant_id: tenant.id, p_reference: reference, p_contact: 'ana.reyes@example.com', p_kind: 'reschedule', p_new_check_in: '2027-03-15', p_reason: 'Flight moved', p_dry_run: false }), 'ask');
  const req = must(await supabase.from('change_requests').select('id').eq('tenant_id', tenant.id).eq('status', 'pending').single(), 'change row');
  const before = (await outbox()).length;
  must(await owner.rpc('decide_change', { p_tenant_id: tenant.id, p_id: req.id, p_action: 'approve', p_note: null }), 'approve');
  const added = (await outbox()).slice(before);
  check(added.length === 1 && added[0].kind === 'change_approved', '4a. approving the move queued exactly one email', added.map((r) => r.kind).join(',') || 'none');
  await drainAndCheck('change_approved', '4b. that one "change_approved" email is sent');
} catch (error) {
  check(false, 'walk', error.message);
} finally {
  if (proofs.length) await supabase.storage.from('payment-proofs').remove(proofs);
  await supabase.from('tenants').delete().eq('id', tenant.id);
  if (userId) await supabase.auth.admin.deleteUser(userId);
  console.log(`\nremoved ${slug}`);
}
console.log(failures === 0 ? `\nOK — 5 checks. Four emails should now be in ${process.env.MAIL_REDIRECT_TO}.` : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
