-- schema-guest-email.sql — the 54th file. Guest email, D-181
-- (plan/guest-email.md; manage-booking Phase 7 without the OTP).
--
-- The guest hears when something happens to their stay. The event log is
-- the ONE source (D-116 Rule 1): a route never "also sends an email". A
-- trigger on booking_events fills guest_mail_outbox; the drain
-- (@rag/bookings guest-mail.ts) claims rows through mail_claim(), which
-- reads the address at THAT moment, sends, and reports through mail_done().
-- A failed send never undoes a decision: the event is already committed.
--
--   1. tenants.guest_contact_email   where a guest's reply goes (the user, 2026-11-18)
--   2. the feature `guest_email`     OFF with no row, like voice
--   3. guest_mail_outbox             one row per stay per transaction; no address, no name
--   4. booking_events_guest_mail()   the trigger: which event is which email
--   5. mail_claim() / mail_done()    the notifier token only (D-166's app_notifier)
--
-- Idempotent. It replaces the feature key list and tenant_feature_on() from
-- schema-voice.sql; both older files guard those steps on this file's marker
-- (to_regclass('public.guest_mail_outbox')), so re-running them leaves
-- guest_email off (trap 20).

begin;

-- 1. Where a guest's reply goes. Optional: none = the email says not to reply.
alter table public.tenants add column if not exists guest_contact_email text;
alter table public.tenants drop constraint if exists tenants_guest_contact_email;
alter table public.tenants add  constraint tenants_guest_contact_email check (
  guest_contact_email is null
  or (char_length(guest_contact_email) <= 254 and guest_contact_email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$')
);

-- 2. The tenth feature key. No row = on, except voice and guest_email: an
--    email to a real person is something a super user switches on.
alter table public.tenant_features drop constraint if exists tenant_features_key;
alter table public.tenant_features add  constraint tenant_features_key check (feature in (
  'dashboard', 'conversations', 'unanswered', 'suggested_questions',
  'booking_page', 'manage_booking', 'calendar', 'notifications',
  'voice', 'guest_email'
));

create or replace function public.tenant_feature_on(p_tenant_id bigint, p_feature text) returns boolean
language sql stable
set search_path = ''
as $$
  select coalesce(
    (select f.enabled from public.tenant_features f where f.tenant_id = p_tenant_id and f.feature = p_feature),
    p_feature not in ('voice', 'guest_email'))
$$;
revoke all on function public.tenant_feature_on(bigint, text) from public, anon;
grant execute on function public.tenant_feature_on(bigint, text) to authenticated, service_role;

-- 3. The outbox. No policy for any token: the trigger writes it (definer),
--    mail_claim() reads it (definer). No address, no name, no amount: those
--    are read at send time, so retention (D-131) removing a guest's details
--    also stops their email.
--
--    xact is the transaction that wrote the event. One staff action can
--    write several events (approve a move: the old rows cancelled, the new
--    ones confirmed, the change approved); the guest gets ONE email, for the
--    event that ranks highest (guest_mail_rank()).
create table if not exists public.guest_mail_outbox (
  id          bigint      generated always as identity primary key,
  tenant_id   bigint      not null references public.tenants (id) on delete cascade,
  group_id    uuid        not null,
  xact        bigint      not null,
  event_id    bigint      not null references public.booking_events (id) on delete cascade,
  kind        text        not null,
  created_at  timestamptz not null default now(),
  claimed_at  timestamptz,
  sent_at     timestamptz,
  attempts    int         not null default 0,
  constraint guest_mail_outbox_kind check (kind in (
    'received', 'confirmed', 'cancelled', 'expired',
    'payment_verified', 'payment_rejected', 'change_approved', 'change_rejected')),
  constraint guest_mail_outbox_one_per_xact unique (tenant_id, group_id, xact)
);
create index if not exists guest_mail_outbox_unsent_idx on public.guest_mail_outbox (tenant_id, id) where sent_at is null;
-- A retry waits (mail_done sets it: 5, 10, 20, 40… minutes), so a staff tab
-- polling every 30 s cannot spend every attempt in minutes on a passing
-- outage (the final review, I-2).
alter table public.guest_mail_outbox add column if not exists next_attempt_at timestamptz;

alter table public.guest_mail_outbox enable row level security;
revoke all on public.guest_mail_outbox from anon, authenticated;

-- Which email wins when one transaction writes several events: a change
-- decision says the most (a moved stay is "approved", not "cancelled"),
-- then the stay's status, then a payment, then the request itself.
create or replace function public.guest_mail_rank(p_kind text) returns int
language sql immutable
set search_path = ''
as $$
  select case
    when p_kind like 'change\_%' then 4
    when p_kind in ('confirmed', 'cancelled', 'expired') then 3
    when p_kind like 'payment\_%' then 2
    else 1
  end
$$;
revoke all on function public.guest_mail_rank(text) from public, anon, authenticated;

-- 4. The trigger. Which events are an email:
--      created, to pending                  received (any door: web or staff, D-111)
--      status, to confirmed/cancelled/expired  the same name
--      payment, to <kind>:verified/rejected payment_verified / payment_rejected
--      change, decided approved/rejected    change_approved / change_rejected
--    A tool's seeded `confirmed` row is a `created` event to confirmed: none.
create or replace function public.booking_events_guest_mail() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind text;
begin
  v_kind := case
    when new.kind = 'created' and new.to_value = 'pending' then 'received'
    when new.kind = 'status' and new.to_value in ('confirmed', 'cancelled', 'expired') then new.to_value
    when new.kind = 'payment' and new.to_value like '%:verified' then 'payment_verified'
    when new.kind = 'payment' and new.to_value like '%:rejected' then 'payment_rejected'
    when new.kind = 'change' and new.from_value is not null and new.to_value like '%:approved' then 'change_approved'
    when new.kind = 'change' and new.from_value is not null and new.to_value like '%:rejected' then 'change_rejected'
  end;
  if v_kind is null or not public.tenant_feature_on(new.tenant_id, 'guest_email') then
    return null;
  end if;

  insert into public.guest_mail_outbox (tenant_id, group_id, xact, event_id, kind)
  values (new.tenant_id, new.group_id, txid_current(), new.id, v_kind)
  on conflict (tenant_id, group_id, xact) do update
    set kind = excluded.kind, event_id = excluded.event_id
    where public.guest_mail_rank(excluded.kind) > public.guest_mail_rank(guest_mail_outbox.kind)
      and guest_mail_outbox.sent_at is null;
  return null;
end;
$$;
revoke all on function public.booking_events_guest_mail() from public, anon, authenticated;

drop trigger if exists booking_events_guest_mail on public.booking_events;
create trigger booking_events_guest_mail after insert on public.booking_events
  for each row execute function public.booking_events_guest_mail();

-- 5. mail_claim(p_tenant_id). The drain's token only (D-166): a chat token
--    is minted for every guest request, and the claim returns addresses.
--    It
--      - refuses any other token, and a tenant that is not the token's;
--      - retires rows older than 48 hours unsent (news no longer; a drain
--        switched on today does not mail last week's decisions);
--      - claims up to 20 (skip locked: two drains never take one row; a
--        claim older than 5 minutes is a crashed drain's; 5 attempts);
--      - marks claimed rows with no address left as sent, and returns the
--        rest with what the email says, read from the stay NOW.
create or replace function public.mail_claim(p_tenant_id bigint)
returns table (outbox_id bigint, kind text, reference text, guest_email text, guest_name text,
               first_night date, nights int, amount_due bigint, pay_by timestamptz, note text,
               business_name text, reply_to text, timezone text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ids bigint[];
begin
  if not coalesce((auth.jwt() ->> 'app_notifier')::boolean, false) then
    raise exception '%: only the notification drain may call this', 'mail_claim' using errcode = 'insufficient_privilege';
  end if;
  if p_tenant_id is distinct from public.app_tenant_id() then
    raise exception 'mail_claim: not this tenant''s token' using errcode = 'insufficient_privilege';
  end if;

  -- Off means off: a super user who switches guest email off stops what is
  -- already queued too, not only what comes next.
  if not public.tenant_feature_on(p_tenant_id, 'guest_email') then
    update public.guest_mail_outbox o set sent_at = now()
    where o.tenant_id = p_tenant_id and o.sent_at is null;
    return;
  end if;

  update public.guest_mail_outbox o set sent_at = now()
  where o.tenant_id = p_tenant_id and o.sent_at is null and o.created_at < now() - interval '48 hours';

  with picked as (
    select o.id from public.guest_mail_outbox o
    where o.tenant_id = p_tenant_id and o.sent_at is null and o.attempts < 8
      and (o.next_attempt_at is null or o.next_attempt_at <= now())
      and (o.claimed_at is null or o.claimed_at < now() - interval '5 minutes')
    order by o.id
    limit 20
    for update skip locked
  ), claimed as (
    update public.guest_mail_outbox o set claimed_at = now(), attempts = o.attempts + 1
    from picked where o.id = picked.id
    returning o.id
  )
  select coalesce(array_agg(claimed.id), '{}') into v_ids from claimed;

  -- The stay's address, gone once retention removed it: nothing to send, ever.
  update public.guest_mail_outbox o set sent_at = now()
  where o.id = any (v_ids) and not exists (
    select 1 from public.bookings b
    where b.tenant_id = o.tenant_id and b.group_id = o.group_id and b.guest_email is not null);

  return query
  select o.id, o.kind, s.reference, g.guest_email, g.guest_name,
         coalesce(live.first_night, g.first_night), coalesce(live.nights, g.nights),
         s.required_amount, s.pay_by,
         -- What S-13 shows the guest for this kind, and nothing staff-only.
         case
           when o.kind = 'expired' then coalesce(g.note, 'Not paid in time')
           when o.kind = 'cancelled' then g.note
           when o.kind = 'payment_rejected' then p.rejection_reason
           when o.kind = 'change_rejected' then c.decision_note
         end,
         t.business_name, t.guest_contact_email,
         coalesce(a.config ->> 'timezone', 'Asia/Manila')
  from public.guest_mail_outbox o
  join public.stays s on s.tenant_id = o.tenant_id and s.group_id = o.group_id
  join public.tenants t on t.id = o.tenant_id
  join public.booking_events e on e.id = o.event_id
  left join public.tenant_applications a on a.tenant_id = o.tenant_id and a.application_key = 'bookings'
  left join public.payments p on p.id = e.payment_id and p.tenant_id = o.tenant_id
  left join public.change_requests c on c.id = e.change_request_id and c.tenant_id = o.tenant_id
  cross join lateral (
    select min(b.guest_email) as guest_email, min(b.guest_name) as guest_name,
           min(b.booked_date) as first_night, count(distinct b.booked_date)::int as nights,
           max(b.decision_note) as note
    from public.bookings b where b.tenant_id = o.tenant_id and b.group_id = o.group_id
  ) g
  -- The nights as they stand: the live rows (a moved stay's new dates).
  left join lateral (
    select min(b.booked_date) as first_night, count(distinct b.booked_date)::int as nights
    from public.bookings b where b.tenant_id = o.tenant_id and b.group_id = o.group_id and b.status in ('pending', 'confirmed')
    having count(*) > 0
  ) live on true
  where o.id = any (v_ids) and o.sent_at is null and g.guest_email is not null
  order by o.id;
end;
$$;
comment on function public.mail_claim(bigint) is 'schema-guest-email.sql (D-181): the drain''s token only (app_notifier).';
revoke all on function public.mail_claim(bigint) from public, anon;
grant execute on function public.mail_claim(bigint) to authenticated;

-- mail_done(p_results): [{ "outbox": id, "result": "ok" | "gone" | "retry" | "skipped" }].
--   ok, gone  the row is done
--   retry     released, due again after 5 min × 2^(attempts − 1): 5, 10, 20,
--             40 … minutes, so 8 attempts span about 10 hours (the 48-hour
--             retirement still applies)
--   skipped   never tried (the connection had failed before it): released
--             at once and the attempt given back
create or replace function public.mail_done(p_results jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant bigint := public.app_tenant_id();
begin
  if not coalesce((auth.jwt() ->> 'app_notifier')::boolean, false) then
    raise exception '%: only the notification drain may call this', 'mail_done' using errcode = 'insufficient_privilege';
  end if;
  if v_tenant is null then
    raise exception 'mail_done: no tenant in the token' using errcode = 'insufficient_privilege';
  end if;
  if jsonb_typeof(p_results) is distinct from 'array' then
    raise exception 'mail_done: results must be an array' using errcode = '22023';
  end if;

  update public.guest_mail_outbox o
  set sent_at = case when r.result in ('ok', 'gone') then now() else o.sent_at end,
      claimed_at = case when r.result in ('ok', 'gone') then o.claimed_at else null end,
      next_attempt_at = case when r.result = 'retry' then now() + interval '5 minutes' * power(2, greatest(o.attempts - 1, 0)) else o.next_attempt_at end,
      attempts = case when r.result = 'skipped' then greatest(o.attempts - 1, 0) else o.attempts end
  from (
    select (x->>'outbox')::bigint as outbox_id, x->>'result' as result
    from jsonb_array_elements(p_results) x
  ) r
  where o.id = r.outbox_id and o.tenant_id = v_tenant and o.claimed_at is not null and o.sent_at is null;
end;
$$;
comment on function public.mail_done(jsonb) is 'schema-guest-email.sql (D-181): the drain''s token only (app_notifier).';
revoke all on function public.mail_done(jsonb) from public, anon;
grant execute on function public.mail_done(jsonb) to authenticated;

commit;
