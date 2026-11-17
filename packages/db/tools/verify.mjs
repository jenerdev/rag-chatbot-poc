// verify.mjs — is @rag/db actually talking to the right database, correctly?
//
// Phase 3's checks, none of which need an OpenAI key: the connection works, the
// four tables are reachable, a stored embedding round-trips as 1,536 finite
// numbers, and `match_chunks` returns rows in the shape `MatchRow` claims.
//
// The query vector is an embedding ALREADY IN the database, so this costs
// nothing and needs no API key. A chunk searched against its own embedding must
// come back first with a similarity of 1 — if it does not, the vector column is
// not behaving as a vector, which is the failure `CLAUDE.md` § 5 describes and
// the one that produces no error of its own.
//
// Checks 11–14 are tenancy Phase 1 (plan.md § 1.2). They need a second tenant
// to prove isolation against, so they create a throwaway `verify-probe` tenant
// and delete it again. Deleting a tenant cascades, so nothing is left behind
// even when a check fails.
//
// Checks 28–46 are auth-rls Phase 1: the RLS policies, seen through tenant
// tokens. They need TENANT_SIGNING_JWK in .env, and create and delete their
// own probe user in Supabase Auth.
//
// 173–183 are notifications Phase 2 (schema-notifications.sql, D-116).
// 230–241 are the audit log (schema-audit-log.sql, D-138).
//
// Run:  pnpm --filter @rag/db verify

import { randomBytes, randomUUID } from 'node:crypto';
import { anonClient, mintPlatformToken, mintTenantToken, parseStoredVector, scopedClient, VECTOR_DIMENSIONS } from '../dist/index.js';
import { supabase } from '../dist/service.js';

// A proof's payment date must fall between the day the stay was booked and
// today (submit_payment()); the probes book today, so they pay today, in the
// probe tenants' timezone. A fixed date went stale the day after it was written.
const PAID_TODAY = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });

// D-138: every write a probe makes on villa or the platform on service_role is
// a 'system' row in the live audit log (promos, the avatar, a super user added
// and removed). The run sweeps its own at the end, counted, so an owner's
// Activity screen does not fill with test runs.
const RUN_START = new Date().toISOString();
let failures = 0;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failures++;
};

// 1. Every table is reachable, and service_role can read it. If the anon key
//    were in .env instead, RLS (enabled, no policies) would fail every one of
//    these loudly rather than half-working.
const counts = {};
for (const table of ['documents', 'chunks', 'conversations', 'messages']) {
  const { count, error } = await supabase.from(table).select('*', { count: 'exact', head: true });
  check(!error, `read ${table}`, error ? error.message : `${count} rows`);
  counts[table] = count;
}

// 2. A stored embedding is 1,536 finite numbers.
const { data: chunk, error: chunkError } = await supabase
  .from('chunks')
  .select('id, document_id, tenant_id, content, embedding')
  .limit(1)
  .single();

if (chunkError || !chunk) {
  check(false, 'read one chunk', chunkError?.message ?? 'no rows — ingest a document first');
} else {
  check(typeof chunk.embedding === 'string', 'embedding arrives as a string', `typeof ${typeof chunk.embedding}`);

  let vector;
  try {
    vector = parseStoredVector(chunk.embedding);
    check(vector.length === VECTOR_DIMENSIONS, 'parses to 1536 finite numbers', `${vector.length} dims`);
  } catch (error) {
    check(false, 'parseStoredVector', error.message);
  }

  // 3. The RPC returns rows shaped like MatchRow, and the vector column really
  //    is a vector: a chunk compared with its own embedding scores 1.
  if (vector) {
    const { data: matches, error: rpcError } = await supabase.rpc('match_chunks', {
      query_embedding: vector,
      // Scoped to the chunk's own tenant. match_chunks has no unscoped form
      // once the D-031 bridge is removed.
      p_tenant_id: chunk.tenant_id,
      match_count: 3,
      min_similarity: 0,
    });

    if (rpcError) {
      check(false, 'match_chunks', rpcError.message);
    } else {
      const top = matches[0];
      const shapeOk =
        typeof top?.id === 'number' &&
        typeof top?.document_id === 'number' &&
        typeof top?.content === 'string' &&
        typeof top?.similarity === 'number';

      check(shapeOk, 'match_chunks rows match MatchRow', shapeOk ? '' : JSON.stringify(top)?.slice(0, 120));
      check(top?.id === chunk.id, 'a chunk is its own nearest neighbour', `chunk ${chunk.id}, top ${top?.id}`);
      check(
        Math.abs((top?.similarity ?? 0) - 1) < 1e-6,
        'self-similarity is 1',
        `${top?.similarity?.toFixed(6)}`,
      );
      check(
        matches.every((m, i) => i === 0 || m.similarity <= matches[i - 1].similarity),
        'results are ordered most-similar first',
        matches.map((m) => m.similarity.toFixed(3)).join(' > '),
      );
    }
  }
}

// 11. Every table has a tenant_id and not one NULL in it. A NULL is invisible to
//     `where tenant_id = …`, so a missed backfill looks like an empty knowledge
//     base, not an error.
{
  const nulls = [];
  for (const table of ['documents', 'chunks', 'conversations', 'messages']) {
    const { count, error } = await supabase
      .from(table)
      .select('*', { count: 'exact', head: true })
      .is('tenant_id', null);
    nulls.push(error ? `${table}: ${error.message}` : `${table} ${count}`);
    if (error || count !== 0) nulls.bad = true;
  }
  check(!nulls.bad, 'every row has a tenant_id', nulls.join(' · '));
}

// 15–27 are bookings Phase 1 (plan/bookings.md § 1). They run inside the same
// throwaway verify-probe tenant as 12–14, give it the bookings application, a
// unit and three slots, and book against those. Villa's real bookings are
// never touched: Villa is only READ, for the cross-tenant checks. Deleting the
// probe tenant cascades through all four new tables.
//
// The dates are fixed. The database does not care whether a date is in the
// past (@rag/bookings does), and fixed dates make the expected ranges exact.
async function bookingChecks(probeId) {
  // An insert that is SUPPOSED to fail. If it succeeds, the guard is missing:
  // the row is removed so it cannot affect later checks, and the error is null.
  const insertExpectingFailure = async (row) => {
    // D-095: a row that names no status is born pending and holds nothing, so
    // every row these checks insert is confirmed unless it says otherwise.
    const confirmed = (r) => ({ status: 'confirmed', ...r });
    const { data, error } = await supabase.from('bookings').insert(Array.isArray(row) ? row.map(confirmed) : confirmed(row)).select('id');
    if (!error) await supabase.from('bookings').delete().in('id', data.map((r) => r.id));
    return error;
  };
  const book = (row) =>
    supabase
      .from('bookings')
      // status 'confirmed' (D-095): the default is pending, which holds nothing.
      .insert({ tenant_id: probeId, guest_name: 'verify.mjs probe', status: 'confirmed', ...row })
      .select('id, during')
      .single();

  // 15. The four new tables are reachable.
  {
    const seen = [];
    let bad = false;
    for (const table of ['tenant_applications', 'units', 'slots', 'bookings']) {
      const { count, error } = await supabase.from(table).select('*', { count: 'exact', head: true });
      seen.push(error ? `${table}: ${error.message}` : `${table} ${count}`);
      // A HEAD request for a table that does not exist can come back with NO
      // error and a null count, because the error travels in a body HEAD does
      // not have. Observed here before the SQL was run. So a missing count is
      // a failure too.
      if (error || typeof count !== 'number') bad = true;
    }
    check(!bad, 'read the bookings tables', bad ? `${seen.join(' · ')} — run sql/schema-bookings.sql` : seen.join(' · '));
    if (bad) return;
  }

  // 16. The seed: villa has bookings in Asia/Manila; the probe has none yet
  //     (the checks from 17 on give it the application). It was northwind
  //     until the user deleted northwind on 2026-10-20.
  const { data: tenants } = await supabase.from('tenants').select('id, slug').in('slug', ['villa']);
  const idOf = Object.fromEntries((tenants ?? []).map((t) => [t.slug, t.id]));
  const { data: apps } = await supabase
    .from('tenant_applications')
    .select('tenant_id, application_key, config')
    .in('tenant_id', [idOf.villa ?? -1, probeId]);
  const villaApp = apps?.find((a) => a.tenant_id === idOf.villa);
  const probeApps = apps?.filter((a) => a.tenant_id === probeId) ?? [];
  check(
    villaApp?.config?.timezone === 'Asia/Manila' && probeApps.length === 0,
    'villa has bookings, the probe has none',
    `villa ${JSON.stringify(villaApp?.config ?? null)} · probe ${probeApps.length} rows`,
  );

  // 17. An unknown timezone is refused on write (22023), not on the first
  //     booking eight hours out.
  {
    const { error } = await supabase
      .from('tenant_applications')
      .insert({ tenant_id: probeId, application_key: 'bookings', config: { timezone: 'Mars/Olympus_Mons' } });
    if (!error) await supabase.from('tenant_applications').delete().eq('tenant_id', probeId);
    check(
      error?.code === '22023',
      'an unknown timezone is refused',
      error ? `${error.code} ${error.message}` : 'INSERT SUCCEEDED — the timezone trigger is missing',
    );
  }

  // The probe's own setup. Evening exists only here: it starts at exactly the
  // instant Day Tour ends, which is what check 20 needs.
  await supabase
    .from('tenant_applications')
    .insert({ tenant_id: probeId, application_key: 'bookings', config: { timezone: 'Asia/Manila' } });
  const { data: unit } = await supabase.from('units').insert({ tenant_id: probeId, name: 'Probe unit' }).select('id').single();
  const { data: slotRows } = await supabase
    .from('slots')
    .insert([
      { tenant_id: probeId, name: 'Day Tour', start_time: '08:00', duration: '9 hours' },
      { tenant_id: probeId, name: 'Overnight', start_time: '14:00', duration: '22 hours' },
      { tenant_id: probeId, name: 'Evening', start_time: '17:00', duration: '4 hours' },
    ])
    .select('id, name');
  const slot = Object.fromEntries((slotRows ?? []).map((s) => [s.name, s.id]));
  if (!unit || !slot['Day Tour'] || !slot.Overnight || !slot.Evening) {
    check(false, 'set up the probe unit and slots', 'insert returned nothing');
    return;
  }

  // 18. `during` is computed in SQL from the slot and the timezone. Overnight
  //     on 1 Oct in Manila is 14:00+08 to 12:00+08 the next day.
  const overnight = await book({ unit_id: unit.id, slot_id: slot.Overnight, booked_date: '2026-10-01' });
  const expected = '["2026-10-01 06:00:00+00","2026-10-02 04:00:00+00")';
  check(
    overnight.data?.during === expected,
    'during is computed from slot and timezone',
    overnight.error ? overnight.error.message : overnight.data.during,
  );

  // 19. A `during` supplied by the caller is overwritten, not trusted.
  {
    const forged = await book({
      unit_id: unit.id,
      slot_id: slot.Overnight,
      booked_date: '2026-11-01',
      during: '[2000-01-01,2000-01-02)',
    });
    check(
      forged.data?.during === '["2026-11-01 06:00:00+00","2026-11-02 04:00:00+00")',
      'a supplied during is overwritten',
      forged.error ? forged.error.message : forged.data.during,
    );
  }

  // 20. The exclusion constraint. Overnight on 1 Oct runs until 12:00 on 2 Oct,
  //     so a Day Tour from 08:00 on 2 Oct overlaps it. This PASSES when the
  //     insert FAILS with 23P01.
  {
    const error = await insertExpectingFailure({
      tenant_id: probeId,
      unit_id: unit.id,
      slot_id: slot['Day Tour'],
      booked_date: '2026-10-02',
      guest_name: 'verify.mjs probe',
    });
    check(
      error?.code === '23P01',
      "an Overnight blocks the next day's Day Tour",
      error ? `${error.code} ${error.message}` : 'INSERT SUCCEEDED — the exclusion constraint is missing',
    );
  }

  // 21. Half-open ranges. Day Tour ends at 17:00 and Evening starts at 17:00:
  //     back to back, not overlapping. A closed range would refuse the second.
  {
    const day = await book({ unit_id: unit.id, slot_id: slot['Day Tour'], booked_date: '2026-10-05' });
    const evening = await book({ unit_id: unit.id, slot_id: slot.Evening, booked_date: '2026-10-05' });
    check(
      !day.error && !evening.error,
      'back-to-back slots do not overlap',
      day.error?.message ?? evening.error?.message ?? `${day.data.during} then ${evening.data.during}`,
    );
  }

  // 22. A cancelled booking frees its span: the Day Tour of check 20 now fits.
  {
    await supabase.from('bookings').update({ status: 'cancelled' }).eq('tenant_id', probeId).eq('id', overnight.data?.id ?? -1);
    const retry = await book({ unit_id: unit.id, slot_id: slot['Day Tour'], booked_date: '2026-10-02' });
    check(!retry.error, 'a cancelled booking frees its slot', retry.error ? `${retry.error.code} ${retry.error.message}` : retry.data.during);
  }

  // 23–24. Cross-tenant writes are refused, for the unit (composite FK) and
  //        for the slot (the trigger, with the same 23503).
  {
    const { data: villaUnit } = await supabase.from('units').select('id').eq('tenant_id', idOf.villa ?? -1).limit(1).maybeSingle();
    const { data: villaSlot } = await supabase.from('slots').select('id').eq('tenant_id', idOf.villa ?? -1).limit(1).maybeSingle();
    if (!villaUnit || !villaSlot) {
      check(false, "a booking cannot use another tenant's unit or slot", 'villa has no unit or slot — the seed did not run');
    } else {
      const unitError = await insertExpectingFailure({
        tenant_id: probeId,
        unit_id: villaUnit.id,
        slot_id: slot['Day Tour'],
        booked_date: '2026-12-01',
        guest_name: 'verify.mjs: this row must never exist',
      });
      check(
        unitError?.code === '23503',
        "a booking cannot use another tenant's unit",
        unitError ? `${unitError.code} ${unitError.message}` : 'INSERT SUCCEEDED — the composite FK is missing',
      );
      const slotError = await insertExpectingFailure({
        tenant_id: probeId,
        unit_id: unit.id,
        slot_id: villaSlot.id,
        booked_date: '2026-12-01',
        guest_name: 'verify.mjs: this row must never exist',
      });
      check(
        slotError?.code === '23503',
        "a booking cannot use another tenant's slot",
        slotError ? `${slotError.code} ${slotError.message}` : 'INSERT SUCCEEDED — the slot check is missing',
      );
    }
  }

  // 25. check_availability agrees with the constraint, and carries no guest
  //     data. Live bookings now: Day Tour 2 Oct (08–17), and nothing else near.
  //     So on 1 Oct, Overnight (to 12:00 on 2 Oct) is taken and the rest open.
  //     On 2 Oct, Day Tour is taken, and so is Overnight, which starts at
  //     14:00 inside that Day Tour. That is Villa's "only one slot is sold per
  //     day", with no rule written for it. Evening starts at 17:00, exactly as
  //     the Day Tour ends, so it is open. (The first version of this check
  //     expected Overnight open on 2 Oct. The SQL was right and the
  //     expectation was wrong.)
  {
    const { data, error } = await supabase.rpc('check_availability', {
      p_tenant_id: probeId,
      p_from: '2026-10-01',
      p_to: '2026-10-02',
    });
    const got = (data ?? []).map((r) => `${r.booked_date} ${r.slot} ${r.status}`).join(', ');
    const want = [
      '2026-10-01 Day Tour open',
      '2026-10-01 Overnight taken',
      '2026-10-01 Evening open',
      '2026-10-02 Day Tour taken',
      '2026-10-02 Overnight taken',
      '2026-10-02 Evening open',
    ].join(', ');
    const keys = data?.[0] ? Object.keys(data[0]).sort().join(',') : '';
    check(!error && got === want, 'check_availability matches the constraint', error ? error.message : got);
    check(keys === 'booked_date,slot,status,unit', 'check_availability returns no guest data', `keys: ${keys}`);
  }

  // 26. The same function, asked as another tenant, returns nothing: the
  //     leakage check of 14, for bookings. The other tenant is a throwaway
  //     with no units (it was northwind, deleted 2026-10-20), removed after.
  {
    const { data: other, error: made } = await supabase
      .from('tenants')
      .insert({ slug: `verify-empty-${Date.now()}`, business_name: 'verify.mjs empty tenant', assistant_name: 'Probe' })
      .select('id')
      .single();
    const { data, error } = made
      ? { data: null, error: made }
      : await supabase.rpc('check_availability', { p_tenant_id: other.id, p_from: '2026-10-01', p_to: '2026-10-02' });
    if (other) await supabase.from('tenants').delete().eq('id', other.id);
    check(
      !error && data.length === 0,
      'check_availability(a tenant with no units) returns zero rows',
      error ? error.message : `${data.length} rows`,
    );
  }

  // 27. Without the application, a tenant cannot hold bookings at all.
  //     Since tenant management Phase 1, switching the application OFF is
  //     itself refused while a booking has not ended
  //     (tenant_applications_no_delete_live, plan § 8 q7), so that refusal is
  //     checked first, its twin (off once every booking is cancelled) second,
  //     and only then the original check.
  {
    const off = () => supabase.from('tenant_applications').delete().eq('tenant_id', probeId).eq('application_key', 'bookings').select('tenant_id');
    const refused = await off();
    check(
      refused.error?.code === '23514' && /live booking/.test(refused.error.message),
      'roles: bookings cannot be switched off while a booking is live',
      refused.error ? `${refused.error.code} ${refused.error.message}` : `DELETED ${refused.data?.length} row(s)`,
    );
    const { data: before } = await supabase.from('bookings').select('id, status').eq('tenant_id', probeId);
    await supabase.from('bookings').update({ status: 'cancelled' }).eq('tenant_id', probeId);
    const allowed = await off();
    check(
      !allowed.error && allowed.data.length === 1,
      'roles: switched off once every booking is cancelled',
      allowed.error ? `${allowed.error.code} ${allowed.error.message}` : `${allowed.data.length} row deleted`,
    );
    const error = await insertExpectingFailure({
      tenant_id: probeId,
      unit_id: unit.id,
      slot_id: slot.Evening,
      booked_date: '2026-12-02',
      guest_name: 'verify.mjs: this row must never exist',
    });
    check(
      error?.code === '23503',
      'no bookings application, no bookings',
      error ? `${error.code} ${error.message}` : 'INSERT SUCCEEDED — the trigger does not check the application',
    );
    // The statuses back as they were: authChecks (37–39) expects a taken slot.
    for (const row of before ?? []) {
      if (row.status !== 'cancelled') await supabase.from('bookings').update({ status: row.status }).eq('id', row.id);
    }
  }
}

// 28–46 are auth-rls Phase 1 (plan/auth-rls.md § 1.3, § 3 Phase 1). Every
// other check in this file runs as service_role, which bypasses RLS, so none
// of them can see a policy. These mint tenant tokens and query through
// PostgREST with the publishable key, exactly as the app will from Phase 3.
//
// Rule 1 says each wall must stop a leak ALONE. So the RLS checks run
// queries with NO tenant_id filter, or with a filter naming the WRONG tenant,
// and pass only if the policy still confines the result.
//
// The tokens come from mintTenantToken() in @rag/db, the same function the
// app mints every request's token with (D-039). So these checks test the
// shipped signer, not a copy of it.

// A client that is exactly what a request holds: the publishable key plus
// one token, or no token at all (anon). No service key anywhere near it.
const asToken = (token) => (token ? scopedClient(token) : anonClient());
const chatToken = (tenantId) => mintTenantToken({ tenantId }); // no sub (§ 2.4)
const staffToken = (tenantId, userId) => mintTenantToken({ tenantId, userId, admin: true });
const platformToken = (userId) => mintPlatformToken({ userId }); // no tenant_id (tenant management Rule 1)

async function authChecks(probeId, anyChunk) {
  const { data: tenants } = await supabase.from('tenants').select('id, slug').in('slug', ['villa']);
  const idOf = Object.fromEntries((tenants ?? []).map((t) => [t.slug, t.id]));
  const villa = idOf.villa;
  if (!villa) {
    check(false, 'auth: villa exists', 'the RLS checks read villa, which is missing');
    return;
  }
  const villaChat = asToken(chatToken(villa));
  const probeChat = asToken(chatToken(probeId));

  // 28. Before anything else: is schema-auth.sql applied at all? Without it a
  //     chat token reads NOTHING (RLS on, no policies), which would make every
  //     "only villa's rows" check below pass vacuously on zero rows.
  {
    const { error } = await supabase.from('memberships').select('user_id', { count: 'exact', head: true });
    const { count } = await villaChat.from('chunks').select('id', { count: 'exact', head: true });
    const applied = !error && typeof count === 'number' && count > 0;
    check(applied, 'auth: schema-auth.sql is applied', applied ? `villa's token sees ${count} chunks` : `${error?.message ?? `villa's token sees ${count} chunks`} — run sql/schema-auth.sql`);
    if (!applied) return;
  }

  // 29. anon, the publishable key with no token, gets nothing: no rows, and
  //     no search function to call.
  {
    const anon = asToken(null);
    const rows = await anon.from('chunks').select('id');
    const rpc = await anon.rpc('match_chunks', { query_embedding: parseStoredVector(anyChunk.embedding), p_tenant_id: anyChunk.tenant_id });
    check(
      !rows.error && rows.data.length === 0 && rpc.error?.code === '42501',
      'auth: anon reads 0 chunks and cannot call match_chunks',
      `${rows.error?.message ?? `${rows.data.length} rows`} · ${rpc.error ? `${rpc.error.code} ${rpc.error.message}` : 'match_chunks CALLABLE'}`,
    );
  }

  // 30–33. THE RLS-ALONE CHECK (Rule 1). Villa's chat token, NO filter: every
  //        row is villa's, AND it is all of villa's rows. The count match is
  //        the other half: a policy that is too strict would pass "every row
  //        is villa's" on fewer rows, and then flip eval verdicts in Phase 4.
  //
  //        Counted in Postgres, not by fetching rows: PostgREST returns at most
  //        1000 rows, and once villa had 1236 messages the fetched page could
  //        never match the count (2026-09-27). `seen` is the token's own count
  //        with NO filter, so RLS alone decides it; `foreign` asks the token
  //        for any row that is not villa's, across every row, not one page.
  for (const table of ['documents', 'chunks', 'conversations', 'messages']) {
    const seen = await villaChat.from(table).select('*', { count: 'exact', head: true });
    const other = await villaChat.from(table).select('*', { count: 'exact', head: true }).neq('tenant_id', villa);
    const { count: truth } = await supabase.from(table).select('*', { count: 'exact', head: true }).eq('tenant_id', villa);
    const error = seen.error ?? other.error;
    check(
      !error && other.count === 0 && seen.count === truth && truth > 0,
      `auth: RLS alone, ${table} under villa's token`,
      error ? error.message : `${seen.count} rows, ${other.count} foreign, villa has ${truth}`,
    );
  }

  // 34–35. Inside a search function. match_chunks is security invoker, so RLS
  //        applies within it. Own token, own tenant: finds the chunk at 1.
  //        Another tenant's token asking for THIS tenant by p_tenant_id: the
  //        filter says yes, RLS says no, and RLS alone must win.
  {
    const vector = parseStoredVector(anyChunk.embedding);
    const args = { query_embedding: vector, p_tenant_id: anyChunk.tenant_id, match_count: 3, min_similarity: 0 };
    const own = await asToken(chatToken(anyChunk.tenant_id)).rpc('match_chunks', args);
    check(
      !own.error && own.data[0]?.id === anyChunk.id,
      'auth: match_chunks under its own token finds the chunk',
      own.error ? own.error.message : `top ${own.data[0]?.id}, want ${anyChunk.id}`,
    );
    const stolen = await probeChat.rpc('match_chunks', args);
    check(
      !stolen.error && stolen.data.length === 0,
      "auth: match_chunks naming another tenant returns 0 under RLS",
      stolen.error ? stolen.error.message : `${stolen.data.length} rows`,
    );
  }

  // The probe's bookings setup, after bookingChecks: check 27 removed the
  // application, and its live bookings are still there.
  await supabase
    .from('tenant_applications')
    .insert({ tenant_id: probeId, application_key: 'bookings', config: { timezone: 'Asia/Manila' } });
  const { data: probeUnit } = await supabase.from('units').select('id').eq('tenant_id', probeId).limit(1).single();
  const { data: probeSlot } = await supabase.from('slots').select('id').eq('tenant_id', probeId).eq('name', 'Evening').single();
  const newBooking = (tenantId) => ({
    status: 'confirmed', // D-095: the default is now pending, and a pending row holds nothing; these checks need a row that does
    tenant_id: tenantId,
    unit_id: probeUnit?.id,
    slot_id: probeSlot?.id,
    booked_date: '2027-03-01',
    guest_name: 'verify.mjs: this row must never exist',
  });

  // 36. A chat token cannot read ONE booking, though bookings exist (§ 2.5).
  {
    const { count: truth } = await supabase.from('bookings').select('*', { count: 'exact', head: true }).eq('tenant_id', probeId);
    const { data, error } = await probeChat.from('bookings').select('id, guest_name');
    check(
      truth > 0 && !error && data.length === 0,
      "auth: a chat token reads 0 bookings",
      `${error?.message ?? `${data.length} rows`}, the probe has ${truth}`,
    );
  }

  // 37. ...nor write one.
  {
    const { data, error } = await probeChat.from('bookings').insert(newBooking(probeId)).select('id');
    if (!error) await supabase.from('bookings').delete().in('id', data.map((r) => r.id));
    check(error?.code === '42501', 'auth: a chat token cannot insert a booking', error ? `${error.code} ${error.message}` : 'INSERT SUCCEEDED');
  }

  // 38–39. check_availability works for the token's own tenant, through
  //        security definer, and refuses any other tenant id.
  {
    const own = await probeChat.rpc('check_availability', { p_tenant_id: probeId, p_from: '2026-10-01', p_to: '2026-10-02' });
    check(
      !own.error && own.data.length === 6 && own.data.some((r) => r.status === 'taken'),
      'auth: check_availability under its own token',
      own.error ? own.error.message : own.data.map((r) => `${r.slot} ${r.status}`).join(', '),
    );
    const other = await probeChat.rpc('check_availability', { p_tenant_id: villa, p_from: '2026-10-01', p_to: '2026-10-02' });
    check(
      other.error?.code === '42501',
      "auth: check_availability refuses another tenant's id",
      other.error ? `${other.error.code} ${other.error.message}` : `${other.data.length} rows RETURNED`,
    );
  }

  // 40. app_is_admin() under a chat token is false, not an error. A chat token
  //     has no `sub`; with a non-uuid sub, auth.uid() would raise (§ 2.4).
  {
    const { data, error } = await villaChat.rpc('app_is_admin');
    check(!error && data === false, 'auth: app_is_admin() is false for a chat token', error ? `${error.code} ${error.message}` : String(data));
  }

  // 41. tenants has no policies, so a token reads nothing from it directly...
  // 42. ...and tenant_public() returns exactly the public columns, to anon.
  {
    const { data, error } = await villaChat.from('tenants').select('id');
    check(!error && data.length === 0, 'auth: a chat token reads 0 tenants rows', error ? error.message : `${data.length} rows`);
    const pub = await asToken(null).rpc('tenant_public', { p_slug: 'villa' });
    const keys = pub.data?.[0] ? Object.keys(pub.data[0]).sort().join(',') : '';
    check(
      !pub.error && keys === 'assistant_avatar_url,assistant_name,banner_url,business_name,chat_retention_days,fallback_messages,guest_retention_days,id,logo_url,policy_version,privacy_contact_email,privacy_contact_name,slug,suggested_questions,theme,welcome_text' /* D-124 added the avatar; D-129 the privacy contact, the policy version and the retention periods, which the public privacy page states; D-139 the welcome line. Never the DPA date. */,
      "auth: tenant_public('villa') has only public columns",
      pub.error ? pub.error.message : `keys: ${keys}`,
    );
  }

  // 43–46 need a real user in auth.users: memberships references it, and
  // app_is_admin() looks the `sub` up there.
  const email = `verify-probe-${Date.now()}@example.com`;
  const password = randomBytes(24).toString('base64url');
  const { data: created, error: createError } = await supabase.auth.admin.createUser({ email, password, email_confirm: true });
  if (createError) {
    check(false, 'auth: create a probe user', createError.message);
    return;
  }
  const userId = created.user.id;
  try {
    const document = (tenantId) => ({ tenant_id: tenantId, title: 'verify.mjs probe', content: 'verify.mjs: auth probe' });

    // 43. A staff token for a user with NO membership cannot write.
    {
      const { data, error } = await asToken(staffToken(probeId, userId)).from('documents').insert(document(probeId)).select('id');
      if (!error) await supabase.from('documents').delete().in('id', data.map((r) => r.id));
      check(error?.code === '42501', 'auth: staff without a membership cannot insert', error ? `${error.code} ${error.message}` : 'INSERT SUCCEEDED');
    }

    // 44. With a membership, it can insert, and delete what it inserted.
    await supabase.from('memberships').insert({ user_id: userId, tenant_id: probeId, role: 'admin' });
    {
      const staff = asToken(staffToken(probeId, userId));
      const inserted = await staff.from('documents').insert(document(probeId)).select('id').single();
      const removed = inserted.error
        ? null
        : await staff.from('documents').delete({ count: 'exact' }).eq('tenant_id', probeId).eq('id', inserted.data.id);
      check(
        !inserted.error && !removed.error && removed.count === 1,
        'auth: a member can insert and delete a document',
        inserted.error ? `insert: ${inserted.error.code} ${inserted.error.message}` : removed.error ? `delete: ${removed.error.message}` : `deleted ${removed.count}`,
      );
    }

    // 48. unanswered_resolutions is staff-only (schema-unanswered.sql, D-045).
    //     A chat token can neither write nor read a resolution; a member's
    //     staff token can do both, and delete it. The positive twin (the
    //     member reads 1 row) is what stops "chat reads 0" passing vacuously.
    {
      const staff = asToken(staffToken(probeId, userId));
      const { data: conv } = await supabase.from('conversations').insert({ tenant_id: probeId }).select('id').single();
      const { data: rows } = await supabase
        .from('messages')
        .insert([
          { tenant_id: probeId, conversation_id: conv.id, role: 'user', content: 'verify.mjs: a question' },
          { tenant_id: probeId, conversation_id: conv.id, role: 'assistant', content: "I don't know based on the documents I have." },
        ])
        .select('id, role');
      const refusalId = rows.find((r) => r.role === 'assistant').id;
      const row = { message_id: refusalId, tenant_id: probeId };
      const chatInsert = await probeChat.from('unanswered_resolutions').insert(row);
      const staffInsert = await staff.from('unanswered_resolutions').insert(row);
      const chatRead = await probeChat.from('unanswered_resolutions').select('message_id');
      const staffRead = await staff.from('unanswered_resolutions').select('message_id');
      const staffDelete = await staff.from('unanswered_resolutions').delete({ count: 'exact' }).eq('tenant_id', probeId).eq('message_id', refusalId);
      const missing = [chatInsert, staffInsert, chatRead].find((r) => r.error?.code === '42P01' || r.error?.code === 'PGRST205');
      check(
        !missing && chatInsert.error?.code === '42501' && !staffInsert.error && !chatRead.error && chatRead.data.length === 0
          && !staffRead.error && staffRead.data.length === 1 && !staffDelete.error && staffDelete.count === 1,
        'auth: resolutions are staff-only',
        missing
          ? `${missing.error.message} — run sql/schema-unanswered.sql`
          : `chat insert ${chatInsert.error?.code ?? 'INSERTED'} · staff insert ${staffInsert.error?.code ?? 'ok'} · chat reads ${chatRead.error?.message ?? chatRead.data.length} · staff reads ${staffRead.error?.message ?? staffRead.data.length} · staff deletes ${staffDelete.error?.message ?? staffDelete.count}`,
      );
      // The probe tenant's deletion at the end cascades to these rows too.
      await supabase.from('conversations').delete().eq('id', conv.id);
    }

    // 45. A minting bug: a member of the probe, with a token claiming VILLA.
    //     app_is_admin() finds no membership for villa, so every write fails,
    //     and bookings (admin-only reads) show nothing. Its chat-level reads
    //     would see villa's documents, which villa's public chat already can.
    {
      const forged = asToken(staffToken(villa, userId));
      const doc = await forged.from('documents').insert(document(villa)).select('id');
      if (!doc.error) await supabase.from('documents').delete().in('id', doc.data.map((r) => r.id));
      // Villa's OWN unit and slot, so the row is valid in every other way. With
      // the probe's unit, a trigger refuses it with 23503 before RLS is even
      // asked (observed on the first run), and the check would prove nothing.
      const { data: villaUnit } = await supabase.from('units').select('id').eq('tenant_id', villa).limit(1).single();
      const { data: villaSlot } = await supabase.from('slots').select('id').eq('tenant_id', villa).limit(1).single();
      const booking = await forged
        .from('bookings')
        .insert({ ...newBooking(villa), unit_id: villaUnit?.id, slot_id: villaSlot?.id, booked_date: '2031-01-15' })
        .select('id');
      if (!booking.error) await supabase.from('bookings').delete().in('id', booking.data.map((r) => r.id));
      const reads = await forged.from('bookings').select('id');
      check(
        doc.error?.code === '42501' && booking.error?.code === '42501' && !reads.error && reads.data.length === 0,
        'auth: a token for the wrong tenant cannot write or read bookings',
        `document ${doc.error?.code ?? 'INSERTED'} · booking ${booking.error?.code ?? 'INSERTED'} · bookings read ${reads.error?.message ?? reads.data.length}`,
      );
    }

    // 46. A real Supabase Auth session, signed by Supabase, carries no
    //     tenant_id. So on its own it reads nothing, member or not.
    {
      const client = asToken(null);
      const { error: signInError } = await client.auth.signInWithPassword({ email, password });
      const { data, error } = signInError ? { data: null, error: signInError } : await client.from('chunks').select('id');
      check(!error && data.length === 0, 'auth: a Supabase Auth token alone reads 0 chunks', error ? error.message : `${data.length} rows`);
    }
  } finally {
    // Deleting the user cascades to its memberships.
    const { error } = await supabase.auth.admin.deleteUser(userId);
    if (error) console.log(`WARN  could not delete the probe user ${email}: ${error.message}`);
  }
}

// 49–68 are booking-types Phase 1 (plan/booking-types.md § 3,
// schema-booking-types.sql). Two probes:
//   - verify-probe, left whole_resort by the checks above, for "villa's kind
//     of tenant sees no change";
//   - verify-rooms, a per_room tenant made here: two rooms, one slot, rates.
// Villa is never written to, only read (check 49). Every refusal has its
// positive twin (CLAUDE.md trap 12): a refused write is evidence only beside
// an allowed one of the same shape.
//
// The dates are fixed and in the future: 2026-10-05 is a Monday (weekday
// rate), 2026-10-09 a Friday (weekend rate under the default Fri–Sun).
async function bookingTypeChecks(probeId) {
  const { data: tenants } = await supabase.from('tenants').select('id, slug').eq('slug', 'villa');
  const villa = tenants?.[0]?.id;

  // 49. The schema is applied: the new columns and table exist, and villa has
  //     its one active unit. Its capacity was null until customer booking
  //     Phase 1 gave villa prices (capacity 45, plan/customer-booking.md
  //     § 2.4), so null or 45 are both villa as intended.
  {
    const { data, error } = await supabase.from('units').select('id, active, capacity, description').eq('tenant_id', villa ?? -1);
    const rates = await supabase.from('unit_rates').select('*', { count: 'exact', head: true });
    const ok = !error && typeof rates.count === 'number' && data.length === 1 && data[0].active === true && (data[0].capacity === null || data[0].capacity === 45);
    check(
      ok,
      'booking types: schema applied, villa has one active unit',
      error || typeof rates.count !== 'number'
        ? `${error?.message ?? 'unit_rates unreadable'} — run sql/schema-booking-types.sql`
        : JSON.stringify(data),
    );
    if (!ok) return;
  }

  const { data: probeUnit } = await supabase.from('units').select('id').eq('tenant_id', probeId).limit(1).single();
  const { data: probeSlot } = await supabase.from('slots').select('id').eq('tenant_id', probeId).eq('name', 'Evening').single();

  // 50. whole_resort: a forged price is overwritten with null.
  {
    const { data, error } = await supabase
      .from('bookings')
      .insert({ tenant_id: probeId, unit_id: probeUnit.id, slot_id: probeSlot.id, booked_date: '2027-04-01', guest_name: 'verify.mjs probe', price: 123 })
      .select('id, price')
      .single();
    check(!error && data.price === null, 'whole_resort: a supplied price is stored as null', error ? `${error.code} ${error.message}` : `price ${data.price}`);
  }

  // 51. whole_resort: a second active unit is refused (deferred, so at commit)...
  // 52. ...and a second INACTIVE unit is allowed: the positive twin.
  {
    const { data, error } = await supabase.from('units').insert({ tenant_id: probeId, name: 'Second unit' }).select('id');
    if (!error) await supabase.from('units').delete().in('id', data.map((r) => r.id));
    check(error?.code === '23514', 'whole_resort: a second active unit is refused', error ? `${error.code} ${error.message}` : 'INSERT SUCCEEDED');
    const inactive = await supabase.from('units').insert({ tenant_id: probeId, name: 'Retired unit', active: false }).select('id');
    if (!inactive.error) await supabase.from('units').delete().in('id', inactive.data.map((r) => r.id));
    check(!inactive.error, 'whole_resort: a second inactive unit is allowed', inactive.error ? `${inactive.error.code} ${inactive.error.message}` : 'inserted');
  }

  // 53. check_room_availability gives a tenant with NO RATES nothing (the
  //     verify-probe is whole_resort with none; since D-074 the gate is the
  //     rate, not the type), while check_availability still gives it rows.
  {
    const rooms = await supabase.rpc('check_room_availability', { p_tenant_id: probeId, p_from: '2026-10-01', p_to: '2026-10-02', p_slot: null, p_unit: null, p_guests: null });
    const slots = await supabase.rpc('check_availability', { p_tenant_id: probeId, p_from: '2026-10-01', p_to: '2026-10-02' });
    check(
      !rooms.error && rooms.data.length === 0 && !slots.error && slots.data.length > 0,
      'check_room_availability(no rates) returns 0 rows',
      `${rooms.error?.message ?? `${rooms.data.length} rows`}; check_availability ${slots.error?.message ?? `${slots.data.length} rows`}`,
    );
  }

  // The per_room probe. Created with the application but no booking_type, so
  // it starts whole_resort, then switched while it has nothing: the positive
  // twin for the refused switches in 55 and 64.
  const { data: rooms, error: roomsError } = await supabase
    .from('tenants')
    .insert({ slug: 'verify-rooms', business_name: 'verify.mjs rooms probe', assistant_name: 'Probe' })
    .select('id')
    .single();
  if (roomsError) {
    check(false, 'create the verify-rooms tenant', roomsError.message);
    return;
  }
  const roomsId = rooms.id;
  const email = `verify-rooms-${Date.now()}@example.com`;
  let userId = null;
  try {
    await supabase.from('tenant_applications').insert({ tenant_id: roomsId, application_key: 'bookings', config: { timezone: 'Asia/Manila' } });

    // 54. An unknown booking_type is refused; per_room is accepted.
    {
      const bad = await supabase.from('tenant_applications').update({ config: { timezone: 'Asia/Manila', booking_type: 'per_bed' } }).eq('tenant_id', roomsId);
      const good = await supabase.from('tenant_applications').update({ config: { timezone: 'Asia/Manila', booking_type: 'per_room' } }).eq('tenant_id', roomsId);
      check(
        bad.error?.code === '23514' && !good.error,
        'booking_type: "per_bed" refused, "per_room" accepted',
        `${bad.error ? bad.error.code : 'per_bed ACCEPTED'} · ${good.error ? `${good.error.code} ${good.error.message}` : 'per_room ok'}`,
      );
    }

    // Every row carries EVERY key. In a multi-row insert PostgREST sends a key
    // one row lacks as NULL, not as the column default: with `active` on the
    // last row only, the first three failed `not null` (observed 2026-09-27,
    // 23502). The same applies to @rag/bookings' multi-room inserts.
    const { data: unitRows, error: unitsError } = await supabase
      .from('units')
      .insert([
        { tenant_id: roomsId, name: 'Garden Room', capacity: 2, sort_order: 1, active: true },
        { tenant_id: roomsId, name: 'Family Room', capacity: 6, sort_order: 2, active: true },
        { tenant_id: roomsId, name: 'Unpriced Room', capacity: 4, sort_order: 3, active: true },
        { tenant_id: roomsId, name: 'Closed Room', capacity: 4, sort_order: 4, active: false },
      ])
      .select('id, name');
    if (unitsError || unitRows?.length !== 4) {
      check(false, 'set up the verify-rooms units', unitsError ? `${unitsError.code} ${unitsError.message}` : `${unitRows?.length} rows`);
      return;
    }
    const unit = Object.fromEntries((unitRows ?? []).map((u) => [u.name, u.id]));
    const { data: night } = await supabase
      .from('slots')
      .insert({ tenant_id: roomsId, name: 'Night', start_time: '14:00', duration: '22 hours' })
      .select('id')
      .single();
    await supabase.from('unit_rates').insert([
      { tenant_id: roomsId, unit_id: unit['Garden Room'], slot_id: night.id, weekday_price: 350000, weekend_price: 450000 },
      { tenant_id: roomsId, unit_id: unit['Family Room'], slot_id: night.id, weekday_price: 600000, weekend_price: 750000 },
      { tenant_id: roomsId, unit_id: unit['Closed Room'], slot_id: night.id, weekday_price: 100000, weekend_price: 100000 },
    ]);
    // guest_count on EVERY row: a per_room booking must have one
    // (schema-extra-guests.sql), and a multi-row insert sends a missing key as
    // NULL (trap 15). 1 guest is inside every room's standard.
    // status 'confirmed' on every row (D-095): the default is pending, which holds nothing.
    const booking = (row) => ({ tenant_id: roomsId, slot_id: night.id, guest_name: 'verify.mjs probe', guest_count: 1, status: 'confirmed', ...row });
    const insertExpectingFailure = async (rows) => {
      const { data, error } = await supabase.from('bookings').insert(rows).select('id');
      if (!error) await supabase.from('bookings').delete().in('id', data.map((r) => r.id));
      return error;
    };

    // 55. Four units, per_room: switching back to whole_resort is refused.
    {
      const { error } = await supabase.from('tenant_applications').update({ config: { timezone: 'Asia/Manila' } }).eq('tenant_id', roomsId);
      check(error?.code === '23514', 'per_room → whole_resort refused with several active units', error ? `${error.code} ${error.message}` : 'SWITCH SUCCEEDED');
    }

    // 56. Two rooms, same night: both land. The price is the database's, by
    //     weekday (Monday) and weekend (Friday), and a forged one is ignored.
    {
      const { data, error } = await supabase
        .from('bookings')
        .insert([
          booking({ unit_id: unit['Garden Room'], booked_date: '2026-10-05', price: 1 }),
          booking({ unit_id: unit['Family Room'], booked_date: '2026-10-05', price: 1 }),
          booking({ unit_id: unit['Garden Room'], booked_date: '2026-10-09', price: null }),
        ])
        .select('unit_id, booked_date, price');
      const got = (data ?? []).map((b) => `${b.unit_id === unit['Garden Room'] ? 'Garden' : 'Family'} ${b.booked_date} ${b.price}`).join(', ');
      check(
        !error && got === 'Garden 2026-10-05 350000, Family 2026-10-05 600000, Garden 2026-10-09 450000',
        'per_room: two rooms on one night, priced by the database',
        error ? `${error.code} ${error.message}` : got,
      );
    }

    // 57. The same room twice is 23P01, and a group with one clash saves NONE
    //     of its rows: the free Family Room on the 12th is not left behind.
    {
      const error = await insertExpectingFailure([
        booking({ unit_id: unit['Family Room'], booked_date: '2026-10-12' }),
        booking({ unit_id: unit['Garden Room'], booked_date: '2026-10-05' }),
      ]);
      const { count } = await supabase.from('bookings').select('*', { count: 'exact', head: true }).eq('tenant_id', roomsId).eq('booked_date', '2026-10-12');
      check(error?.code === '23P01' && count === 0, 'per_room: a group with one clash saves nothing', `${error ? error.code : 'INSERT SUCCEEDED'}; rows left on 12 Oct: ${count}`);
    }

    // 58–60. Refused rooms: over capacity (23514), no rate (23514), inactive (23503).
    {
      const over = await insertExpectingFailure([booking({ unit_id: unit['Garden Room'], booked_date: '2026-10-19', guest_count: 3 })]);
      const fits = await insertExpectingFailure([booking({ unit_id: unit['Garden Room'], booked_date: '2026-10-19', guest_count: 2 })]);
      check(over?.code === '23514' && !fits, 'per_room: over capacity refused, at capacity allowed', `3 guests ${over ? over.code : 'ACCEPTED'} · 2 guests ${fits ? fits.code : 'ok'}`);
      const unpriced = await insertExpectingFailure([booking({ unit_id: unit['Unpriced Room'], booked_date: '2026-10-19' })]);
      check(unpriced?.code === '23514', 'per_room: a room with no rate is refused', unpriced ? `${unpriced.code} ${unpriced.message}` : 'INSERT SUCCEEDED');
      const closed = await insertExpectingFailure([booking({ unit_id: unit['Closed Room'], booked_date: '2026-10-19' })]);
      check(closed?.code === '23503', 'per_room: an inactive room is refused, even with a rate', closed ? `${closed.code} ${closed.message}` : 'INSERT SUCCEEDED');
    }

    // 61. A rate change does not reprice an existing booking, and a later
    //     update of the booking's guest count keeps its stored price too.
    {
      await supabase.from('unit_rates').update({ weekday_price: 999900 }).eq('tenant_id', roomsId).eq('unit_id', unit['Garden Room']);
      await supabase.from('bookings').update({ guest_count: 1, price: 5 }).eq('tenant_id', roomsId).eq('unit_id', unit['Garden Room']).eq('booked_date', '2026-10-05');
      const { data } = await supabase.from('bookings').select('price').eq('tenant_id', roomsId).eq('unit_id', unit['Garden Room']).eq('booked_date', '2026-10-05').single();
      const { data: quoted } = await supabase.rpc('unit_price', { p_tenant_id: roomsId, p_unit_id: unit['Garden Room'], p_slot_id: night.id, p_date: '2026-10-05' });
      check(data?.price === 350000 && quoted === 999900, 'per_room: a rate edit leaves history alone', `stored ${data?.price}, new quote ${quoted}`);
    }

    // 62. check_room_availability: active and priced rooms only, with capacity
    //     and price and no guest data; `taken` agrees with the constraint; the
    //     guest filter drops the Garden Room (2) for 3 guests.
    {
      const all = await supabase.rpc('check_room_availability', { p_tenant_id: roomsId, p_from: '2026-10-05', p_to: '2026-10-05', p_slot: null, p_unit: null, p_guests: null });
      const three = await supabase.rpc('check_room_availability', { p_tenant_id: roomsId, p_from: '2026-10-06', p_to: '2026-10-06', p_slot: 'Night', p_unit: null, p_guests: 3 });
      const got = (all.data ?? []).map((r) => `${r.unit} ${r.capacity} ${r.status} ${r.price}`).join(', ');
      const keys = all.data?.[0] ? Object.keys(all.data[0]).sort().join(',') : '';
      check(
        !all.error && got === 'Garden Room 2 taken 999900, Family Room 6 taken 600000'
          && keys === 'booked_date,capacity,day_price,extra_guest_price,extra_person_rate,price,rooms_free,rooms_total,slot,standard_capacity,status,total,unit',
        'check_room_availability: priced active rooms, no guest data',
        all.error ? all.error.message : `${got} · keys ${keys}`,
      );
      check(
        !three.error && three.data.map((r) => r.unit).join(',') === 'Family Room',
        'check_room_availability: 3 guests leaves only the Family Room',
        three.error ? three.error.message : three.data.map((r) => r.unit).join(',') || '(none)',
      );
    }

    // 63. check_availability no longer offers an inactive unit.
    {
      const { data, error } = await supabase.rpc('check_availability', { p_tenant_id: roomsId, p_from: '2026-10-05', p_to: '2026-10-05' });
      const names = [...new Set((data ?? []).map((r) => r.unit))].join(',');
      check(!error && !names.includes('Closed Room') && names.includes('Garden Room'), 'check_availability skips inactive units', error ? error.message : names);
    }

    // 64. With live bookings, the type cannot change at all. "Live" is "not
    //     ended", so the check books its own night a year out: the October
    //     2026 nights above ended on 2026-10-10, and the switch then went
    //     through and broke every check after it.
    {
      const { data: future, error: futureError } = await supabase.from('bookings').insert(booking({ unit_id: unit['Garden Room'], booked_date: '2027-10-04' })).select('id');
      await supabase.from('units').update({ active: false }).eq('tenant_id', roomsId).in('id', [unit['Family Room'], unit['Unpriced Room']]);
      const { error } = await supabase.from('tenant_applications').update({ config: { timezone: 'Asia/Manila' } }).eq('tenant_id', roomsId);
      check(!futureError && error?.code === '23514' && /live booking/.test(error.message), 'a type switch is refused while bookings are live', futureError ? `future booking: ${futureError.message}` : error ? `${error.code} ${error.message}` : 'SWITCH SUCCEEDED');
      await supabase.from('units').update({ active: true }).eq('tenant_id', roomsId).in('id', [unit['Family Room'], unit['Unpriced Room']]);
      if (future?.length) await supabase.from('bookings').delete().in('id', future.map((b) => b.id));
    }

    // 69–74 are plan/extra-guests.md Phase 1: a standard capacity, the
    //        maximum (`capacity`), and a per-guest fee, all priced by ONE
    //        function, unit_quote(). The Quad Room: standard 2, maximum 4,
    //        ₱250 (25000 centavos), ₱3,500 on a weekday. 2026-10-26, 11-02
    //        and 11-09 are Mondays.
    {
      const noCount = await insertExpectingFailure([
        { tenant_id: roomsId, slot_id: night.id, guest_name: 'verify.mjs probe', unit_id: unit['Family Room'], booked_date: '2026-10-26', guest_count: null },
      ]);
      check(noCount?.code === '23514' && /guest count/.test(noCount.message), 'extra guests: a room booking needs a guest count', noCount ? `${noCount.code} ${noCount.message}` : 'INSERT SUCCEEDED');
    }
    const { data: quad, error: quadError } = await supabase
      .from('units')
      .insert({ tenant_id: roomsId, name: 'Quad Room', capacity: 4, standard_capacity: 2, extra_person_rate: 25000, sort_order: 9, active: true })
      .select('id')
      .single();
    {
      const tooHigh = await supabase.from('units').update({ standard_capacity: 3 }).eq('tenant_id', roomsId).eq('id', unit['Garden Room']);
      check(!quadError && tooHigh.error?.code === '23514', 'extra guests: standard above the maximum is refused; 2 of 4 is accepted',
        `Quad ${quadError ? quadError.message : 'ok'} · Garden standard 3 of 2: ${tooHigh.error?.code ?? 'ACCEPTED'}`);
    }
    await supabase.from('unit_rates').insert({ tenant_id: roomsId, unit_id: quad.id, slot_id: night.id, weekday_price: 350000, weekend_price: 450000 });

    // 71. The arithmetic, from the one function: 1–4 guests, weekday.
    {
      const quotes = [];
      for (const guests of [1, 2, 3, 4]) {
        const { data } = await supabase.rpc('unit_quote', { p_tenant_id: roomsId, p_unit_id: quad.id, p_slot_id: night.id, p_date: '2026-10-26', p_guests: guests });
        quotes.push(`${guests}:${data?.[0]?.base_price}+${data?.[0]?.extra_guest_price}=${data?.[0]?.price}`);
      }
      check(
        quotes.join(' ') === '1:350000+0=350000 2:350000+0=350000 3:350000+25000=375000 4:350000+50000=400000',
        'extra guests: unit_quote for 1–4 guests', quotes.join(' '),
      );
    }

    // 72. Stored: 3 guests with a forged breakdown → the database's; 5 guests refused.
    {
      const { data, error } = await supabase
        .from('bookings')
        .insert(booking({ unit_id: quad.id, booked_date: '2026-10-26', guest_count: 3, price: 1, base_price: 1, extra_guest_price: 1 }))
        .select('base_price, extra_guest_price, price')
        .single();
      const five = await insertExpectingFailure([booking({ unit_id: quad.id, booked_date: '2026-11-09', guest_count: 5 })]);
      check(
        !error && data.base_price === 350000 && data.extra_guest_price === 25000 && data.price === 375000 && five?.code === '23514',
        'extra guests: 3 guests stored as 350000 + 25000, forged values ignored; 5 refused',
        `${error ? error.message : `${data.base_price} + ${data.extra_guest_price} = ${data.price}`} · 5 guests: ${five?.code ?? 'ACCEPTED'}`,
      );
    }

    // 73. A guest-count change reprices; a re-save with the same count does not.
    {
      await supabase.from('bookings').insert(booking({ unit_id: quad.id, booked_date: '2026-11-02', guest_count: 2 }));
      const read = async () =>
        (await supabase.from('bookings').select('price, extra_guest_price').eq('tenant_id', roomsId).eq('unit_id', quad.id).eq('booked_date', '2026-11-02').single()).data;
      await supabase.from('unit_rates').update({ weekday_price: 360000 }).eq('tenant_id', roomsId).eq('unit_id', quad.id);
      await supabase.from('bookings').update({ guest_count: 2, notes: 'same count' }).eq('tenant_id', roomsId).eq('unit_id', quad.id).eq('booked_date', '2026-11-02');
      const kept = await read();
      await supabase.from('bookings').update({ guest_count: 4 }).eq('tenant_id', roomsId).eq('unit_id', quad.id).eq('booked_date', '2026-11-02');
      const repriced = await read();
      check(
        kept?.price === 350000 && repriced?.price === 410000 && repriced.extra_guest_price === 50000,
        'extra guests: 2 → 4 guests reprices (at the current rate); the same count keeps the old price',
        `same count ${kept?.price} · 4 guests ${repriced?.price} (extra ${repriced?.extra_guest_price})`,
      );
      await supabase.from('unit_rates').update({ weekday_price: 350000 }).eq('tenant_id', roomsId).eq('unit_id', quad.id);
    }

    // 74. Room availability carries the fee: for 3 guests, the total; with no
    //     guest count, the base price and no fee.
    {
      const args = (guests) => ({ p_tenant_id: roomsId, p_from: '2026-11-16', p_to: '2026-11-16', p_slot: null, p_unit: 'Quad Room', p_guests: guests });
      const three = (await supabase.rpc('check_room_availability', args(3))).data?.[0];
      const none = (await supabase.rpc('check_room_availability', args(null))).data?.[0];
      check(
        three?.price === 350000 && three.extra_guest_price === 25000 && three.total === 375000 && three.standard_capacity === 2
          && three.extra_person_rate === 25000 && none?.extra_guest_price === 0 && none.total === 350000,
        'extra guests: room availability shows base, fee and total',
        `3 guests ${three?.price} + ${three?.extra_guest_price} = ${three?.total} · no count ${none?.price} + ${none?.extra_guest_price} = ${none?.total}`,
      );
    }

    // 75. A room with NO maximum (capacity null) fits any party: it must be
    //     returned for 5 guests, not dropped by `capacity >= 5` being null
    //     (code review, 2026-09-28).
    {
      const { data: open } = await supabase
        .from('units')
        .insert({ tenant_id: roomsId, name: 'No Limit', capacity: null, standard_capacity: null, extra_person_rate: null, sort_order: 10, active: true })
        .select('id')
        .single();
      await supabase.from('unit_rates').insert({ tenant_id: roomsId, unit_id: open.id, slot_id: night.id, weekday_price: 100000, weekend_price: 100000 });
      const { data } = await supabase.rpc('check_room_availability', { p_tenant_id: roomsId, p_from: '2026-11-16', p_to: '2026-11-16', p_slot: null, p_unit: null, p_guests: 5 });
      const names = (data ?? []).map((r) => r.unit);
      check(names.includes('No Limit') && !names.includes('Garden Room'), 'extra guests: a room with no maximum fits 5 guests; a 2-guest room does not',
        names.join(', ') || '(none)');
    }

    // 65–68 are the same rules through tokens (RLS), with a real member.
    const { data: created, error: createError } = await supabase.auth.admin.createUser({ email, password: randomBytes(24).toString('base64url'), email_confirm: true });
    if (createError) {
      check(false, 'booking types: create a probe user', createError.message);
      return;
    }
    userId = created.user.id;
    await supabase.from('memberships').insert({ user_id: userId, tenant_id: roomsId, role: 'admin' });
    const staff = asToken(staffToken(roomsId, userId));
    const chat = asToken(chatToken(roomsId));

    // 65. unit_rates: a chat token reads all of its tenant's rates and none of
    //     anyone else's, and cannot write; the member can.
    {
      const { count: truth } = await supabase.from('unit_rates').select('*', { count: 'exact', head: true }).eq('tenant_id', roomsId);
      const seen = await chat.from('unit_rates').select('*', { count: 'exact', head: true });
      const write = { tenant_id: roomsId, unit_id: unit['Unpriced Room'], slot_id: night.id, weekday_price: 1, weekend_price: 1 };
      const chatInsert = await chat.from('unit_rates').insert(write);
      const staffInsert = await staff.from('unit_rates').insert(write);
      check(
        truth > 0 && seen.count === truth && chatInsert.error?.code === '42501' && !staffInsert.error,
        'auth: unit_rates read by the tenant, written by its staff',
        `chat sees ${seen.error?.message ?? seen.count} of ${truth} · chat insert ${chatInsert.error?.code ?? 'INSERTED'} · staff insert ${staffInsert.error ? `${staffInsert.error.code} ${staffInsert.error.message}` : 'ok'}`,
      );
    }

    // 66. units: staff add and deactivate a room; a chat token cannot; a
    //     villa-claiming token from this member cannot add one to villa.
    {
      const chatInsert = await chat.from('units').insert({ tenant_id: roomsId, name: 'Chat Room' });
      const staffInsert = await staff.from('units').insert({ tenant_id: roomsId, name: 'Staff Room', capacity: 2 }).select('id').single();
      const staffOff = staffInsert.error
        ? null
        : await staff.from('units').update({ active: false }).eq('tenant_id', roomsId).eq('id', staffInsert.data.id).select('active').single();
      const forged = await asToken(staffToken(villa, userId)).from('units').insert({ tenant_id: villa, name: 'Forged Room' });
      check(
        chatInsert.error?.code === '42501' && !staffInsert.error && staffOff?.data?.active === false && forged.error?.code === '42501',
        'auth: units written by their own staff only',
        `chat ${chatInsert.error?.code ?? 'INSERTED'} · staff ${staffInsert.error?.message ?? 'ok'} · deactivate ${staffOff?.error?.message ?? staffOff?.data?.active} · villa-claiming ${forged.error?.code ?? 'INSERTED'}`,
      );
    }

    // 67. unit_images: staff add a row under their own folder; another
    //     tenant's folder breaks the path check; the 7th photo is refused;
    //     sort_order can change and path cannot.
    {
      const row = (n, prefix = `${roomsId}/${unit['Garden Room']}`) => ({ tenant_id: roomsId, unit_id: unit['Garden Room'], path: `${prefix}/verify-${Date.now()}-${n}.webp` });
      const chatInsert = await chat.from('unit_images').insert(row('chat'));
      const wrongFolder = await staff.from('unit_images').insert(row('wrong', `${villa}/${unit['Garden Room']}`));
      const six = await staff.from('unit_images').insert([1, 2, 3, 4, 5, 6].map((n) => row(n))).select('id');
      const seventh = await staff.from('unit_images').insert(row(7));
      const firstId = six.data?.[0]?.id ?? -1;
      const reorder = await staff.from('unit_images').update({ sort_order: 9 }).eq('tenant_id', roomsId).eq('id', firstId).select('sort_order');
      const repath = await staff.from('unit_images').update({ path: `${roomsId}/${unit['Garden Room']}/moved.webp` }).eq('tenant_id', roomsId).eq('id', firstId);
      check(
        chatInsert.error?.code === '42501' && wrongFolder.error?.code === '23514' && !six.error && six.data.length === 6
          && seventh.error?.code === '23514' && reorder.data?.[0]?.sort_order === 9 && repath.error?.code === '42501',
        'auth: unit_images staff-only, own folder, 6 per room, path fixed',
        `chat ${chatInsert.error?.code ?? 'INSERTED'} · villa folder ${wrongFolder.error?.code ?? 'INSERTED'} · six ${six.error?.message ?? six.data.length} · 7th ${seventh.error?.code ?? 'INSERTED'} · reorder ${reorder.error?.message ?? reorder.data?.[0]?.sort_order} · repath ${repath.error?.code ?? 'UPDATED'}`,
      );
    }

    // 68. check_room_availability under tokens: own tenant works, another
    //     tenant's id is refused (it is security definer, so it checks itself).
    {
      const args = (tenantId) => ({ p_tenant_id: tenantId, p_from: '2026-10-05', p_to: '2026-10-05', p_slot: null, p_unit: null, p_guests: null });
      const own = await chat.rpc('check_room_availability', args(roomsId));
      const other = await chat.rpc('check_room_availability', args(villa));
      check(
        !own.error && own.data.length > 0 && other.error?.code === '42501',
        'auth: check_room_availability for its own tenant only',
        `own ${own.error?.message ?? `${own.data.length} rows`} · villa ${other.error?.code ?? `${other.data.length} rows RETURNED`}`,
      );
    }
  } finally {
    if (userId) {
      const { error } = await supabase.auth.admin.deleteUser(userId);
      if (error) console.log(`WARN  could not delete the probe user ${email}: ${error.message}`);
    }
    const { error } = await supabase.from('tenants').delete().eq('id', roomsId);
    if (error) console.log(`WARN  could not delete the verify-rooms tenant: ${error.message}`);
  }
}

// 77–92 are customer booking Phase 1 (plan/customer-booking.md § 3,
// schema-customer-booking.sql): holiday prices, a priced whole_resort tenant,
// multi-night stays, and the one public write, request_booking(). They run in
// their own throwaway tenant, verify-book: whole_resort, one unit with villa's
// numbers (30 included, 45 at most, ₱250 each above 30), an Overnight slot
// (nightly) and a Day Tour (not). Villa is only read.
//
// request_booking refuses the past and more than 365 days ahead, so its dates
// are computed from today in Manila, not fixed: the first Thursday at least
// 40 days out, so night 1 is a weekday and night 2 (Friday) a weekend night.
// The pricing checks call unit_quote() directly, which takes any date, so
// they use fixed ones (24 Dec 2026 is a Thursday).
async function customerBookingChecks() {
  const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();
  const villa = villaRow?.id;

  // 77. The schema is applied: the calendar, the new columns, the function.
  {
    const cal = await supabase.from('rate_calendar').select('*', { count: 'exact', head: true });
    const cols = await supabase.from('bookings').select('source, reference, guest_email, surcharge').limit(1);
    const night = await supabase.from('slots').select('nightly').limit(1);
    const ok = typeof cal.count === 'number' && !cols.error && !night.error;
    check(ok, 'customer booking: schema applied', ok ? `rate_calendar ${cal.count} rows` : `${cal.error?.message ?? cols.error?.message ?? night.error?.message ?? 'rate_calendar unreadable'} — run sql/schema-customer-booking.sql`);
    if (!ok) return;
  }

  const localToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
  const addDays = (iso, n) => {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  let thursday = addDays(localToday, 40);
  while (new Date(`${thursday}T00:00:00Z`).getUTCDay() !== 4) thursday = addDays(thursday, 1);

  const { data: tenant, error: tenantError } = await supabase
    .from('tenants')
    .insert({ slug: 'verify-book', business_name: 'verify.mjs booking probe', assistant_name: 'Probe' })
    .select('id')
    .single();
  if (tenantError) {
    check(false, 'create the verify-book tenant', tenantError.message);
    return;
  }
  const bookId = tenant.id;
  const email = `verify-book-${Date.now()}@example.com`;
  let userId = null;
  try {
    await supabase.from('tenant_applications').insert({ tenant_id: bookId, application_key: 'bookings', config: { timezone: 'Asia/Manila' } });
    const { data: unit } = await supabase
      .from('units')
      .insert({ tenant_id: bookId, name: 'Whole property', standard_capacity: 30, capacity: 45, extra_person_rate: 25000 })
      .select('id')
      .single();
    const { data: slotRows } = await supabase
      .from('slots')
      .insert([
        { tenant_id: bookId, name: 'Overnight', start_time: '14:00', duration: '22 hours', nightly: true },
        { tenant_id: bookId, name: 'Day Tour', start_time: '08:00', duration: '9 hours', nightly: false },
      ])
      .select('id, name');
    const slot = Object.fromEntries((slotRows ?? []).map((s) => [s.name, s.id]));
    if (!unit || !slot.Overnight || !slot['Day Tour']) {
      check(false, 'set up the verify-book unit and slots', 'insert returned nothing');
      return;
    }

    // 78. whole_resort before and after a rate: a booking stored with no rate
    //     keeps price null, and one stored after the rate is priced.
    {
      const before = await supabase
        .from('bookings')
        .insert({ tenant_id: bookId, unit_id: unit.id, slot_id: slot.Overnight, booked_date: '2027-01-04', guest_name: 'verify.mjs probe', guest_count: 10 })
        .select('id, price')
        .single();
      await supabase.from('unit_rates').insert([
        { tenant_id: bookId, unit_id: unit.id, slot_id: slot.Overnight, weekday_price: 1600000, weekend_price: 2000000, holiday_price: null },
        { tenant_id: bookId, unit_id: unit.id, slot_id: slot['Day Tour'], weekday_price: 950000, weekend_price: 1200000, holiday_price: null },
      ]);
      const after = await supabase
        .from('bookings')
        .insert({ tenant_id: bookId, unit_id: unit.id, slot_id: slot.Overnight, booked_date: '2027-01-11', guest_name: 'verify.mjs probe', guest_count: 10 })
        .select('id, price')
        .single();
      const { data: kept } = await supabase.from('bookings').select('price').eq('tenant_id', bookId).eq('id', before.data?.id ?? -1).single();
      check(
        !before.error && before.data.price === null && kept?.price === null && !after.error && after.data.price === 1600000,
        'whole_resort: unpriced until it has a rate; an older booking stays null',
        `${before.error?.message ?? `before ${before.data.price}`} · kept ${kept?.price} · ${after.error?.message ?? `after ${after.data.price}`}`,
      );
      await supabase.from('bookings').delete().eq('tenant_id', bookId);
    }

    // 79. The calendar: villa's 24 Dec, 32 guests, is the weekend rate (a
    //     holiday with no holiday_price) + 2 × ₱250 + the ₱4,000 surcharge =
    //     ₱24,500 (plan § 2.3). 23 Dec, a Wednesday with no entry, is the
    //     weekday rate. Then a holiday_price, when set, wins over the weekend.
    {
      await supabase.from('rate_calendar').insert({ tenant_id: bookId, day: '2026-12-24', kind: 'peak', label: 'Christmas Eve', surcharge: 400000 });
      const quote = async (day) =>
        (await supabase.rpc('unit_quote', { p_tenant_id: bookId, p_unit_id: unit.id, p_slot_id: slot.Overnight, p_date: day, p_guests: 32 })).data?.[0];
      const eve = await quote('2026-12-24');
      const wed = await quote('2026-12-23');
      await supabase.from('unit_rates').update({ holiday_price: 2500000 }).eq('tenant_id', bookId).eq('unit_id', unit.id).eq('slot_id', slot.Overnight);
      const own = await quote('2026-12-24');
      await supabase.from('unit_rates').update({ holiday_price: null }).eq('tenant_id', bookId).eq('unit_id', unit.id).eq('slot_id', slot.Overnight);
      const show = (q) => `${q?.base_price}+${q?.extra_guest_price}+${q?.surcharge}=${q?.price}`;
      check(
        show(eve) === '2000000+50000+400000=2450000' && show(wed) === '1600000+50000+0=1650000' && show(own) === '2500000+50000+400000=2950000',
        'holidays: weekend rate + surcharge on 24 Dec (₱24,500); a holiday_price wins',
        `24 Dec ${show(eve)} · 23 Dec ${show(wed)} · with holiday_price ${show(own)}`,
      );
    }

    // 80. The stored breakdown carries the surcharge, and a forged one is ignored.
    {
      const { data, error } = await supabase
        .from('bookings')
        .insert({ tenant_id: bookId, unit_id: unit.id, slot_id: slot.Overnight, booked_date: '2026-12-24', guest_name: 'verify.mjs probe', guest_count: 32, surcharge: 1, price: 1 })
        .select('base_price, extra_guest_price, surcharge, price')
        .single();
      check(
        !error && data.base_price === 2000000 && data.extra_guest_price === 50000 && data.surcharge === 400000 && data.price === 2450000,
        'holidays: the stored booking is 2000000 + 50000 + 400000, forged values ignored',
        error ? `${error.code} ${error.message}` : `${data.base_price} + ${data.extra_guest_price} + ${data.surcharge} = ${data.price}`,
      );
      // Emptied again, so the computed dates below never land on a holiday.
      await supabase.from('bookings').delete().eq('tenant_id', bookId);
      await supabase.from('rate_calendar').delete().eq('tenant_id', bookId);
    }

    // The member, for the token checks below.
    const { data: created, error: createError } = await supabase.auth.admin.createUser({ email, password: randomBytes(24).toString('base64url'), email_confirm: true });
    if (createError) {
      check(false, 'customer booking: create a probe user', createError.message);
      return;
    }
    userId = created.user.id;
    await supabase.from('memberships').insert({ user_id: userId, tenant_id: bookId, role: 'admin' });
    const staff = asToken(staffToken(bookId, userId));
    const chat = asToken(chatToken(bookId));
    const request = (client, overrides = {}) =>
      client.rpc('request_booking_with_consent', {
        p_consent_version: '1', // D-168: only the wrapper is callable; a fresh probe is '1'
        p_tenant_id: bookId,
        p_slot_id: slot.Overnight,
        p_unit_ids: [unit.id],
        p_guests: [32],
        p_check_in: thursday,
        p_nights: 2,
        p_name: 'Verify Probe',
        p_phone: '0917 123 4567',
        p_email: 'probe@example.com',
        p_notes: null,
        p_promo_code: null, // the wrapper has no default for it (PostgREST matches by names)
        ...overrides,
      });
    const rowsOf = async () =>
      (await supabase.from('bookings').select('id, group_id, reference, status, source, booked_date, price, guest_phone').eq('tenant_id', bookId).order('booked_date')).data ?? [];

    // 81. A chat token cannot insert into bookings directly (no policy), and
    //     anon cannot call request_booking at all: the function is the only way.
    {
      const direct = await chat.from('bookings').insert({ tenant_id: bookId, unit_id: unit.id, slot_id: slot.Overnight, booked_date: thursday, guest_name: 'x', status: 'pending' });
      const anon = await request(asToken(null));
      check(
        direct.error?.code === '42501' && anon.error?.code === '42501' && (await rowsOf()).length === 0,
        'request_booking is the only way in: chat insert and anon call refused',
        `chat insert ${direct.error?.code ?? 'INSERTED'} · anon ${anon.error?.code ?? 'CALLED'}`,
      );
    }

    // 82. THE positive case: 2 nights on a chat token → 2 pending web rows, one
    //     group, one reference, each night priced for its own date (Thursday
    //     weekday, Friday weekend), the phone normalised, check-out 12:00 on
    //     the third day.
    {
      const { data, error } = await request(chat);
      const rows = await rowsOf();
      const saturday = addDays(thursday, 2);
      const got = (data ?? []).map((r) => `${r.booked_date} ${r.price}`).join(', ');
      check(
        !error && data.length === 2 && got === `${thursday} 1650000, ${addDays(thursday, 1)} 2050000`
          && rows.length === 2 && rows.every((r) => r.status === 'pending' && r.source === 'web' && r.guest_phone === '09171234567')
          && new Set(rows.map((r) => r.group_id)).size === 1 && new Set(rows.map((r) => r.reference)).size === 1
          && /^VER-[A-Z2-9]{6}$/.test(rows[0].reference) && data[1].ends_at === `${saturday}T04:00:00+00:00`,
        'request_booking: a 2-night stay is 2 pending rows, one group, priced per night',
        error ? `${error.code} ${error.message}` : `${got} · ${rows[0]?.reference} · ends ${data[1]?.ends_at}`,
      );
    }

    // 83. A request holds nothing: check_availability still says open, and a
    //     staff booking of the same night lands. Then confirming the request
    //     is refused by the constraint (23P01), and nothing half-confirms.
    {
      const avail = await chat.rpc('check_availability', { p_tenant_id: bookId, p_from: thursday, p_to: thursday });
      const overnightOpen = avail.data?.find((r) => r.slot === 'Overnight')?.status;
      const staffBooking = await staff.from('bookings').insert({ tenant_id: bookId, unit_id: unit.id, slot_id: slot.Overnight, booked_date: addDays(thursday, 1), guest_name: 'Staff guest', guest_count: 20, status: 'confirmed' }).select('id').single();
      const group = (await rowsOf()).find((r) => r.source === 'web')?.group_id;
      const confirm = await staff.from('bookings').update({ status: 'confirmed' }).eq('tenant_id', bookId).eq('group_id', group ?? '');
      const statuses = (await rowsOf()).filter((r) => r.source === 'web').map((r) => r.status).join(',');
      check(
        overnightOpen === 'open' && !staffBooking.error && confirm.error?.code === '23P01' && statuses === 'pending,pending',
        'a request holds nothing; confirming it over a confirmed night is 23P01, all or nothing',
        `availability ${avail.error?.message ?? overnightOpen} · staff ${staffBooking.error?.message ?? 'ok'} · confirm ${confirm.error?.code ?? 'CONFIRMED'} · ${statuses}`,
      );

      // 84. ...and a new request for that confirmed night is refused up front.
      const late = await request(chat, { p_check_in: addDays(thursday, 1), p_nights: 1, p_phone: '09170000001', p_email: 'late@example.com' });
      check(late.error?.code === '23P01', 'request_booking: a confirmed night is refused up front', late.error ? `${late.error.code} ${late.error.message}` : 'REQUEST ACCEPTED');
      if (staffBooking.data) await supabase.from('bookings').delete().eq('tenant_id', bookId).eq('id', staffBooking.data.id);
    }

    // 85. The walls: another tenant's id is 42501; villa's unit, sent to our
    //     own tenant, is refused by the trigger, and nothing is saved.
    {
      const before = (await rowsOf()).length;
      const otherTenant = await request(chat, { p_tenant_id: villa ?? -1, p_phone: '09170000002', p_email: 'wall@example.com' });
      const { data: villaUnit } = await supabase.from('units').select('id').eq('tenant_id', villa ?? -1).limit(1).single();
      const otherUnit = await request(chat, { p_unit_ids: [villaUnit?.id ?? -1], p_phone: '09170000003', p_email: 'wall2@example.com' });
      const after = (await rowsOf()).length;
      check(
        otherTenant.error?.code === '42501' && otherUnit.error?.code === '23503' && after === before,
        "request_booking: another tenant's id or unit is refused, nothing saved",
        `tenant ${otherTenant.error?.code ?? 'ACCEPTED'} · unit ${otherUnit.error ? `${otherUnit.error.code} ${otherUnit.error.message}` : 'ACCEPTED'} · rows ${before} → ${after}`,
      );
    }

    // 86. Nights: 14 accepted, 15 refused; a Day Tour cannot be several nights.
    //     The 14-night request is removed again so it does not count toward
    //     the contact limit in 88.
    {
      const fourteen = await request(chat, { p_check_in: addDays(thursday, 30), p_nights: 14, p_phone: '09170000004', p_email: 'long@example.com' });
      const fifteen = await request(chat, { p_check_in: addDays(thursday, 60), p_nights: 15, p_phone: '09170000004', p_email: 'long@example.com' });
      const dayTour = await request(chat, { p_slot_id: slot['Day Tour'], p_check_in: addDays(thursday, 90), p_nights: 2, p_phone: '09170000004', p_email: 'long@example.com' });
      check(
        !fourteen.error && fourteen.data.length === 14 && fifteen.error?.code === '22023' && dayTour.error?.code === '22023',
        'request_booking: 14 nights accepted, 15 refused, a 2-night Day Tour refused',
        `14 ${fourteen.error?.code ?? `${fourteen.data.length} rows`} · 15 ${fifteen.error?.code ?? 'ACCEPTED'} · Day Tour ${dayTour.error?.code ?? 'ACCEPTED'}`,
      );
      await supabase.from('bookings').delete().eq('tenant_id', bookId).eq('guest_email', 'long@example.com');
    }

    // 86b. (tenant management Phase 1, plan § 2.4) The limits are the TENANT's:
    //      with max_stay_nights 3 and max_advance_days 200 in the config, 3
    //      nights are accepted, 4 are refused with a message naming 3, and a
    //      date 250 days out is refused naming 200. The keys removed, 86's 14
    //      and 365 hold again. request_booking() and the trigger read the same
    //      row, so there is no second copy of the number to drift.
    {
      const where = (q) => q.eq('tenant_id', bookId).eq('application_key', 'bookings');
      const { data: app } = await where(supabase.from('tenant_applications').select('config')).single();
      await where(supabase.from('tenant_applications').update({ config: { ...app.config, max_stay_nights: 3, max_advance_days: 200 } }));
      const three = await request(chat, { p_check_in: addDays(thursday, 150), p_nights: 3, p_phone: '09170000009', p_email: 'limits@example.com' });
      const four = await request(chat, { p_check_in: addDays(thursday, 160), p_nights: 4, p_phone: '09170000009', p_email: 'limits@example.com' });
      const far = await request(chat, { p_check_in: addDays(thursday, 250), p_nights: 1, p_phone: '09170000009', p_email: 'limits@example.com' });
      await where(supabase.from('tenant_applications').update({ config: app.config }));
      check(
        !three.error && three.data.length === 3
          && four.error?.code === '22023' && /1 to 3 nights/.test(four.error.message)
          && far.error?.code === '22023' && /200 days/.test(far.error.message),
        'request_booking: max_stay_nights and max_advance_days come from the tenant config',
        `3 ${three.error?.code ?? `${three.data.length} rows`} · 4 ${four.error ? `${four.error.code} "${four.error.message}"` : 'ACCEPTED'} · +250d ${far.error ? `${far.error.code} "${far.error.message}"` : 'ACCEPTED'}`,
      );
      await supabase.from('bookings').delete().eq('tenant_id', bookId).eq('guest_email', 'limits@example.com');
    }

    // 87. Contact details are checked for FORMAT: a landline-shaped phone, a
    //     bad email, a one-letter name and a date in the past are refused;
    //     +63 917 is accepted and stored as 0917 (the positive twin).
    {
      const codes = [];
      for (const bad of [{ p_phone: '02 8123 4567' }, { p_email: 'not-an-email' }, { p_name: 'X' }, { p_check_in: addDays(localToday, -1), p_nights: 1 }]) {
        const { error } = await request(chat, { p_phone: '09170000005', p_email: 'format@example.com', ...bad });
        codes.push(error?.code ?? 'ACCEPTED');
      }
      const plus63 = await request(chat, { p_check_in: addDays(thursday, 120), p_nights: 1, p_phone: '+63 917 000 0006', p_email: 'plus63@example.com' });
      const { data: stored } = await supabase.from('bookings').select('guest_phone').eq('tenant_id', bookId).eq('guest_email', 'plus63@example.com');
      check(
        codes.every((c) => c === '22023') && !plus63.error && stored?.[0]?.guest_phone === '09170000006',
        'request_booking: bad phone, email, name and a past date refused; +63 normalised',
        `${codes.join(',')} · +63 ${plus63.error?.message ?? stored?.[0]?.guest_phone}`,
      );
    }

    // 88. The per-contact limit: the phone from 82 has 1 open request; two
    //     more are accepted (3), the 4th is 54000, and a different contact is
    //     still accepted (the twin).
    {
      const codes = [];
      for (const offset of [150, 160, 170]) {
        const { error } = await request(chat, { p_check_in: addDays(thursday, offset), p_nights: 1, p_email: `limit-${offset}@example.com` });
        codes.push(error?.code ?? 'ok');
      }
      const other = await request(chat, { p_check_in: addDays(thursday, 180), p_nights: 1, p_phone: '09170000007', p_email: 'other@example.com' });
      check(
        codes.join(',') === 'ok,ok,54000' && !other.error,
        'request_booking: 3 open requests per phone, the 4th refused (54000)',
        `${codes.join(',')} · another contact ${other.error?.code ?? 'ok'}`,
      );
    }

    // 89. A slot with no rate: the request is refused and nothing is saved.
    {
      await supabase.from('unit_rates').delete().eq('tenant_id', bookId).eq('slot_id', slot['Day Tour']);
      const before = (await rowsOf()).length;
      const { error } = await request(chat, { p_slot_id: slot['Day Tour'], p_check_in: addDays(thursday, 200), p_nights: 1, p_phone: '09170000008', p_email: 'norate@example.com' });
      const after = (await rowsOf()).length;
      check(error?.code === '22023' && after === before, 'request_booking: a slot with no price is refused, nothing saved', `${error ? `${error.code} ${error.message}` : 'ACCEPTED'} · rows ${before} → ${after}`);
    }

    // 89b. D-147: p_free rides on the request and changes no price. One count
    //      per unit, 0 to 50; 51 and a list of the wrong length are refused
    //      in words (22023), and nothing is saved for them.
    {
      const far = addDays(thursday, 230);
      const who = { p_phone: '09170000009', p_email: 'free@example.com', p_check_in: far, p_nights: 1 };
      const plain = await request(chat, { ...who, p_phone: '09170000010', p_email: 'free-plain@example.com' });
      const withFree = await request(chat, { ...who, p_free: [3] });
      const before = (await rowsOf()).length;
      const tooMany = await request(chat, { ...who, p_check_in: addDays(far, 2), p_free: [51] });
      const mismatch = await request(chat, { ...who, p_check_in: addDays(far, 3), p_free: [1, 1] });
      const after = (await rowsOf()).length;
      const { data: stored } = await supabase.from('bookings').select('guest_count, free_guests, price').eq('tenant_id', bookId).eq('reference', withFree.data?.[0]?.reference ?? '-');
      check(
        !plain.error && !withFree.error && withFree.data[0].free === 3 && plain.data[0].free === 0 && withFree.data[0].price === plain.data[0].price
          && stored?.length === 1 && stored[0].free_guests === 3 && stored[0].guest_count === 32
          && tooMany.error?.code === '22023' && mismatch.error?.code === '22023' && after === before,
        'request_booking: p_free stored and returned, priced as if absent; 51 and a mismatched list refused (22023), nothing saved',
        `plain ${plain.error?.message ?? `${plain.data?.[0]?.free} @ ${plain.data?.[0]?.price}`} · free ${withFree.error?.message ?? `${withFree.data?.[0]?.free} @ ${withFree.data?.[0]?.price}`} · stored ${JSON.stringify(stored)} · 51 ${tooMany.error?.code ?? 'ACCEPTED'} · mismatch ${mismatch.error?.code ?? 'ACCEPTED'} · rows ${before} → ${after}`,
      );
    }

    // 90. rate_calendar under tokens: staff write; the chat token reads its
    //     tenant's rows and cannot write; villa's token sees none of ours.
    {
      const staffInsert = await staff.from('rate_calendar').insert({ tenant_id: bookId, day: '2026-12-25', kind: 'peak', label: 'Christmas', surcharge: 400000 });
      const chatInsert = await chat.from('rate_calendar').insert({ tenant_id: bookId, day: '2026-12-31', kind: 'peak', label: 'New Year Eve' });
      const { count: truth } = await supabase.from('rate_calendar').select('*', { count: 'exact', head: true }).eq('tenant_id', bookId);
      const seen = await chat.from('rate_calendar').select('*', { count: 'exact', head: true });
      const villaSees = await asToken(chatToken(villa ?? -1)).from('rate_calendar').select('day').eq('tenant_id', bookId);
      check(
        truth > 0 && seen.count === truth && chatInsert.error?.code === '42501' && !staffInsert.error && !villaSees.error && villaSees.data.length === 0,
        'auth: rate_calendar read by the tenant, written by its staff, invisible to villa',
        `chat sees ${seen.error?.message ?? seen.count} of ${truth} · chat insert ${chatInsert.error?.code ?? 'INSERTED'} · staff ${staffInsert.error?.message ?? 'ok'} · villa ${villaSees.error?.message ?? villaSees.data.length}`,
      );
    }

    // 91. booking_page settings: an unknown key is refused, the two known ones
    //     are accepted.
    {
      const config = (page) => ({ timezone: 'Asia/Manila', booking_page: page });
      const bad = await supabase.from('tenant_applications').update({ config: config({ enabled: true }) }).eq('tenant_id', bookId);
      const good = await supabase.from('tenant_applications').update({ config: config({ instructions: 'Pay the fee by GCash.', guest_hint: 'Do not count children aged 3 and below.' }) }).eq('tenant_id', bookId);
      check(
        bad.error?.code === '23514' && !good.error,
        'booking_page: an unknown key refused, instructions and guest_hint accepted',
        `${bad.error?.code ?? 'ACCEPTED'} · ${good.error ? `${good.error.code} ${good.error.message}` : 'ok'}`,
      );
    }

    // 92. Villa's data, if the load script has run: its rates exist, its
    //     Overnight is nightly, and every booking it had before stays unpriced.
    {
      const { data: rates } = await supabase.from('unit_rates').select('weekday_price, weekend_price').eq('tenant_id', villa ?? -1);
      const { data: nightly } = await supabase.from('slots').select('name').eq('tenant_id', villa ?? -1).eq('nightly', true);
      const { count: priced } = await supabase.from('bookings').select('*', { count: 'exact', head: true }).eq('tenant_id', villa ?? -1).not('price', 'is', null).lt('created_at', '2026-09-29');
      check(
        rates?.length === 3 && nightly?.map((s) => s.name).join(',') === 'Overnight' && priced === 0,
        'villa: three rates, Overnight nightly, older bookings unpriced',
        `${rates?.length ?? 0} rates · nightly ${nightly?.map((s) => s.name).join(',') || '(none)'} · older priced ${priced}` +
          (rates?.length === 3 ? '' : ' — run plan/customer-booking-villa-rates.mjs'),
      );
    }

    // --- promos (plan/promos.md Phase 1, D-097) ---------------------------------
    // The same probe tenant (bookId: rates, an Overnight slot, a staff member),
    // its chat token and its staff token. Every RLS check has its positive twin.
    {
      // 111. The schema is applied: the table, the two columns, promo_uses().
      const table = await supabase.from('promos').select('id').limit(0);
      const cols = await supabase.from('bookings').select('promo_id, discount').limit(0);
      const uses0 = await supabase.rpc('promo_uses', { p_tenant_id: bookId, p_promo_id: 0 });
      const applied = !table.error && !cols.error && !uses0.error && uses0.data === 0;
      check(applied, 'promos: the schema is applied (table, columns, promo_uses)', applied ? 'ok' : `${table.error?.message ?? cols.error?.message ?? uses0.error?.message ?? uses0.data} — run packages/db/sql/schema-promos.sql`);

      if (applied) {
        const from = addDays(thursday, 14);
        const to = addDays(thursday, 60);
        const { data: ov } = await supabase.from('slots').select('nightly').eq('id', slot.Overnight).single();
        const nights = ov?.nightly ? 2 : 1;
        const subtotal = (r) => (r.base_price ?? 0) + (r.extra_guest_price ?? 0) + (r.surcharge ?? 0);
        const request = (checkIn, n, code) =>
          chat.rpc('request_booking_with_consent', {
            p_consent_version: '1', p_tenant_id: bookId, p_slot_id: slot.Overnight, p_unit_ids: [unit.id], p_guests: [2], p_check_in: checkIn, p_nights: nights,
            p_name: 'Promo Guest', p_phone: `0917000010${n}`, p_email: `promo${n}@example.com`, p_notes: null, p_promo_code: code,
          });

        // 112. An admin creates two promos (a coded percent, an automatic fixed);
        //      a chat token sees none and inserts none (42501); the code is
        //      unique per tenant ignoring case (23505) and free at another.
        const pct = await staff.from('promos').insert({ tenant_id: bookId, name: 'Ten percent', kind: 'percent', value: 1000, valid_from: from, valid_to: to, code: 'TEN-10' }).select('id').single();
        const auto = await staff.from('promos').insert({ tenant_id: bookId, name: 'Off season', kind: 'fixed', value: 50000, valid_from: from, valid_to: to }).select('id').single();
        const chatSees = await chat.from('promos').select('id');
        const chatInsert = await chat.from('promos').insert({ tenant_id: bookId, name: 'x', kind: 'fixed', value: 1, valid_from: from, valid_to: to });
        const dup = await supabase.from('promos').insert({ tenant_id: bookId, name: 'dup', kind: 'fixed', value: 1, valid_from: from, valid_to: to, code: 'ten-10' });
        const elsewhere = await supabase.from('promos').insert([
          { tenant_id: villa ?? -1, name: 'villa ten', kind: 'percent', value: 1000, valid_from: from, valid_to: to, code: 'TEN-10' },
          { tenant_id: villa ?? -1, name: 'villa only', kind: 'fixed', value: 100, valid_from: from, valid_to: to, code: 'VILLA-ONLY' },
        ]).select('id, code');
        check(
          !pct.error && !auto.error && chatSees.data?.length === 0 && chatInsert.error?.code === '42501' && dup.error?.code === '23505' && elsewhere.data?.length === 2,
          'promos: an admin creates; a chat token sees none and inserts none; a code is unique per tenant, free at another',
          `create ${pct.error?.message ?? 'ok'}/${auto.error?.message ?? 'ok'} · chat sees ${chatSees.error?.message ?? chatSees.data?.length} · chat insert ${chatInsert.error?.code ?? 'INSERTED'} · dup ${dup.error?.code ?? 'INSERTED'} · villa ${elsewhere.error?.message ?? elsewhere.data?.length}`,
        );

        // 113. promo_for_request on the chat token: a wrong code and villa's code
        //      are nothing; the right code (any case) is the promo; outside its
        //      dates the reason says so; with no code the automatic one comes.
        const look = (code, f = from, t = addDays(from, 1)) => chat.rpc('promo_for_request', { p_tenant_id: bookId, p_code: code, p_from: f, p_to: t, p_subtotal: 1000000 });
        const wrong = await look('NOPE-1');
        const foreign = await look('VILLA-ONLY');
        const right = await look('ten-10');
        const outside = await look('TEN-10', addDays(to, 1), addDays(to, 1));
        const automatic = await look(null);
        check(
          wrong.data?.length === 0 && foreign.data?.length === 0 && right.data?.[0]?.id === pct.data?.id && right.data?.[0]?.reason === null
            && outside.data?.[0]?.reason === 'dates' && automatic.data?.[0]?.id === auto.data?.id,
          "promo_for_request: a wrong code and another tenant's code are nothing; the code is the promo; outside its dates 'dates'; no code gives the automatic one",
          `wrong ${wrong.error?.message ?? wrong.data?.length} · villa's ${foreign.error?.message ?? foreign.data?.length} · right ${right.error?.message ?? right.data?.[0]?.id} (${right.data?.[0]?.reason}) · outside ${outside.data?.[0]?.reason} · automatic ${automatic.error?.message ?? automatic.data?.[0]?.id}`,
        );

        // 114. request_booking with the code: 10 % off every night, rounded half
        //      up, the price net of it, the discount returned and stored.
        const req = await request(addDays(thursday, 20), 1, 'ten-10');
        const rows = req.data ?? [];
        const pctOk = rows.length === nights && rows.every((r) => r.discount === Math.round(subtotal(r) * 0.1) && r.price === subtotal(r) - r.discount);
        const { data: stored } = await supabase.from('bookings').select('promo_id, discount').eq('tenant_id', bookId).eq('reference', rows[0]?.reference ?? '');
        check(
          pctOk && stored?.length === nights && stored.every((b) => b.promo_id === pct.data?.id && b.discount === rows[0].discount),
          'request_booking with a code: 10 % off every night, the price net, promo_id and discount stored',
          req.error ? `${req.error.code} ${req.error.message}` : `${rows.map((r) => `${subtotal(r)} − ${r.discount} = ${r.price}`).join(', ')} · stored ${stored?.map((b) => `${b.promo_id}/${b.discount}`).join(', ')}`,
        );

        // 115. A fixed promo with max_uses 1: the amount on the FIRST night only;
        //      the 2nd request is refused in words (23514); a cancelled one gives
        //      the use back, so a 3rd is accepted; the count is 1.
        const fix = await staff.from('promos').insert({ tenant_id: bookId, name: 'Five hundred off', kind: 'fixed', value: 50000, valid_from: from, valid_to: to, code: 'FIX-500', max_uses: 1 }).select('id').single();
        const first = await request(addDays(thursday, 30), 2, 'FIX-500');
        const firstRows = first.data ?? [];
        const fixedOk = firstRows.length === nights && firstRows[0].discount === Math.min(50000, subtotal(firstRows[0])) && firstRows.slice(1).every((r) => r.discount === 0);
        const second = await request(addDays(thursday, 37), 3, 'FIX-500');
        const refused = second.error?.code === '23514' && /limit/.test(second.error.message);
        await supabase.from('bookings').update({ status: 'cancelled' }).eq('tenant_id', bookId).eq('reference', firstRows[0]?.reference ?? '');
        const third = await request(addDays(thursday, 37), 4, 'FIX-500');
        const usesNow = await supabase.rpc('promo_uses', { p_tenant_id: bookId, p_promo_id: fix.data?.id ?? 0 });
        check(
          !fix.error && fixedOk && refused && !third.error && usesNow.data === 1,
          'a fixed promo: on the first night only; max_uses 1 refuses the 2nd request; a cancelled one frees it; promo_uses counts 1',
          `first ${first.error?.message ?? firstRows.map((r) => r.discount).join(',')} · second ${second.error?.code ?? 'ACCEPTED'} · third ${third.error?.message ?? 'ok'} · uses ${usesNow.error?.message ?? usesNow.data}`,
        );

        // 116. The trigger, for staff: villa's promo on this tenant's booking is
        //      refused (23503); a forged discount with no promo is overwritten to
        //      null; editing a promo leaves a stored discount alone (Rule 4).
        const villaPromo = elsewhere.data?.find((p) => p.code === 'VILLA-ONLY')?.id ?? -1;
        const foreignInsert = await staff.from('bookings').insert({ tenant_id: bookId, unit_id: unit.id, slot_id: slot.Overnight, booked_date: addDays(thursday, 44), guest_name: 'Foreign promo', guest_count: 2, status: 'pending', promo_id: villaPromo }).select('id');
        const forged = await staff.from('bookings').insert({ tenant_id: bookId, unit_id: unit.id, slot_id: slot.Overnight, booked_date: addDays(thursday, 45), guest_name: 'Forged', guest_count: 2, status: 'pending', discount: 999 }).select('id, discount, promo_id').single();
        await supabase.from('promos').update({ value: 9999 }).eq('id', pct.data?.id ?? -1);
        const { data: kept } = await supabase.from('bookings').select('discount').eq('tenant_id', bookId).eq('reference', rows[0]?.reference ?? '');
        check(
          foreignInsert.error?.code === '23503' && !forged.error && forged.data?.discount === null && forged.data?.promo_id === null && kept?.every((b) => b.discount === rows[0]?.discount),
          "the trigger: another tenant's promo is refused; a forged discount is overwritten; an edited promo leaves a stored discount alone",
          `foreign ${foreignInsert.error?.code ?? 'INSERTED'} · forged ${forged.error?.message ?? forged.data?.discount} · kept ${kept?.map((b) => b.discount).join(',')} vs ${rows[0]?.discount}`,
        );

        // Villa's two probe promos go; the probe tenant's own cascade with it.
        await supabase.from('promos').delete().eq('tenant_id', villa ?? -1).in('code', ['TEN-10', 'VILLA-ONLY']);
      }
    }
  } finally {
    if (userId) {
      const { error } = await supabase.auth.admin.deleteUser(userId);
      if (error) console.log(`WARN  could not delete the probe user ${email}: ${error.message}`);
    }
    const { error } = await supabase.from('tenants').delete().eq('id', bookId);
    if (error) console.log(`WARN  could not delete the verify-book tenant: ${error.message}`);
  }
}

// 12–14 need a chunk to work with, and a second tenant that owns nothing.
if (chunk && typeof chunk.tenant_id === 'number') {
  const { data: probe, error: probeError } = await supabase
    .from('tenants')
    .insert({ slug: 'verify-probe', business_name: 'verify.mjs probe', assistant_name: 'Probe' })
    .select('id')
    .single();

  if (probeError) {
    check(false, 'create the verify-probe tenant', probeError.message);
  } else {
    try {
      // 12. The composite FK refuses a chunk whose tenant disagrees with its
      //     document's. This check PASSES when the insert FAILS with 23503
      //     (foreign_key_violation). If the insert succeeds, the guard is
      //     missing: the row is removed, and the check fails.
      const { data: rogue, error: fkError } = await supabase
        .from('chunks')
        .insert({
          document_id: chunk.document_id,
          tenant_id: probe.id,
          chunk_index: -1,
          content: 'verify.mjs: this row must never exist',
          embedding: chunk.embedding,
        })
        .select('id');
      if (!fkError) await supabase.from('chunks').delete().in('id', rogue.map((r) => r.id));
      check(
        fkError?.code === '23503',
        "a chunk cannot belong to another tenant's document",
        fkError ? `${fkError.code} ${fkError.message}` : 'INSERT SUCCEEDED — the composite FK is missing',
      );

      const vector = parseStoredVector(chunk.embedding);

      // 13. Tenant-scoped search still finds a chunk from its own embedding,
      //     at similarity 1 — check 9 again, through the new overload.
      const own = await supabase.rpc('match_chunks', {
        query_embedding: vector,
        p_tenant_id: chunk.tenant_id,
        match_count: 3,
        min_similarity: 0,
      });
      check(
        !own.error && own.data[0]?.id === chunk.id && Math.abs(own.data[0].similarity - 1) < 1e-6,
        'match_chunks(own tenant) finds the chunk at 1.000000',
        own.error ? own.error.message : `top ${own.data[0]?.id} at ${own.data[0]?.similarity?.toFixed(6)}`,
      );

      // 14. The same embedding, searched as a different tenant, finds NOTHING.
      //     That is leakage caught in SQL, with no API key and no model: the
      //     cheapest possible version of plan.md Rule 2.
      const other = await supabase.rpc('match_chunks', {
        query_embedding: vector,
        p_tenant_id: probe.id,
        match_count: 3,
        min_similarity: 0,
      });
      check(
        !other.error && other.data.length === 0,
        'match_chunks(another tenant) returns zero rows',
        other.error ? other.error.message : `${other.data.length} rows`,
      );

      await bookingChecks(probe.id);
      await authChecks(probe.id, chunk);
      await bookingTypeChecks(probe.id);
      await customerBookingChecks();
      await rolesChecks();
      await calendarChecks();
      await manageBookingChecks();
      await conversationChecks();
      await notificationChecks();
      await guestMailChecks();
    } finally {
      const { error } = await supabase.from('tenants').delete().eq('id', probe.id);
      if (error) console.log(`WARN  could not delete the verify-probe tenant: ${error.message}`);
    }
  }
} else if (chunk) {
  check(false, 'chunk has a tenant_id', 'run packages/db/sql/schema-tenancy.sql first');
}

// ---------------------------------------------------------------------------
// Tenant management Phase 1 (plan/tenant-management.md): roles on memberships,
// the platform table and token, and the tenants constraints. Every RLS check
// has its positive twin (CLAUDE.md trap 12). A throwaway `roles-probe`
// tenant and four probe users, all deleted at the end.
async function rolesChecks() {
  // 95. Is schema-roles.sql applied at all?
  const roleCol = await supabase.from('memberships').select('role', { count: 'exact', head: true });
  const platform = await supabase.from('platform_admins').select('user_id', { count: 'exact', head: true });
  check(
    !roleCol.error && !platform.error,
    'roles: schema-roles.sql is applied (memberships.role, platform_admins)',
    roleCol.error?.message ?? platform.error?.message ?? `${roleCol.count} memberships · ${platform.count} platform admins`,
  );
  if (roleCol.error || platform.error) return;

  const { data: probe, error: probeError } = await supabase
    .from('tenants')
    .insert({ slug: 'roles-probe', business_name: 'roles probe', assistant_name: 'Probe' })
    .select('id')
    .single();
  if (probeError) {
    check(false, 'roles: create the roles-probe tenant', probeError.message);
    return;
  }
  const stamp = Date.now();
  const ids = {};
  try {
    for (const name of ['owner', 'admin', 'staff', 'super']) {
      const { data, error } = await supabase.auth.admin.createUser({
        email: `roles-probe-${name}-${stamp}@example.com`,
        password: randomBytes(24).toString('base64url'),
        email_confirm: true,
      });
      if (error) throw new Error(`create ${name}: ${error.message}`);
      ids[name] = data.user.id;
    }
    const { error: memberError } = await supabase.from('memberships').insert([
      { user_id: ids.owner, tenant_id: probe.id, role: 'owner' },
      { user_id: ids.admin, tenant_id: probe.id, role: 'admin' },
      { user_id: ids.staff, tenant_id: probe.id, role: 'staff' },
    ]);
    if (memberError) throw new Error(`memberships: ${memberError.message}`);
    const as = { owner: asToken(staffToken(probe.id, ids.owner)), admin: asToken(staffToken(probe.id, ids.admin)), staff: asToken(staffToken(probe.id, ids.staff)) };
    const chat = asToken(chatToken(probe.id));

    // 96. app_role() is the ROW's role for a staff token, and null for a chat token.
    {
      const roles = {};
      for (const [name, client] of Object.entries({ ...as, chat })) roles[name] = (await client.rpc('app_role')).data ?? null;
      check(
        roles.owner === 'owner' && roles.admin === 'admin' && roles.staff === 'staff' && roles.chat === null,
        'roles: app_role() reads the row (owner, admin, staff), null for a chat token',
        JSON.stringify(roles),
      );
    }

    // 97. Wall 2 alone: a staff token cannot insert a document; an admin token
    //     can (the twin), and the row is deleted again.
    {
      const document = { tenant_id: probe.id, title: 'roles probe', content: 'roles probe' };
      const denied = await as.staff.from('documents').insert(document).select('id');
      if (!denied.error) await supabase.from('documents').delete().in('id', denied.data.map((r) => r.id));
      const allowed = await as.admin.from('documents').insert(document).select('id').single();
      if (!allowed.error) await supabase.from('documents').delete().eq('id', allowed.data.id);
      check(
        denied.error?.code === '42501' && !allowed.error,
        'roles: staff cannot insert a document, admin can',
        `staff ${denied.error ? denied.error.code : 'INSERTED'} · admin ${allowed.error ? allowed.error.message : `#${allowed.data.id}`}`,
      );
    }

    // 98. The widened policies: a staff token CAN insert and read a booking.
    {
      await supabase.from('tenant_applications').insert({ tenant_id: probe.id, application_key: 'bookings', config: { timezone: 'Asia/Manila' } });
      const { data: unit } = await supabase.from('units').insert({ tenant_id: probe.id, name: 'Roles unit' }).select('id').single();
      const { data: slot } = await supabase.from('slots').insert({ tenant_id: probe.id, name: 'Day Tour', start_time: '08:00', duration: '9 hours' }).select('id').single();
      const inserted = await as.staff
        .from('bookings')
        .insert({ tenant_id: probe.id, unit_id: unit.id, slot_id: slot.id, booked_date: '2027-06-01', guest_name: 'roles probe' })
        .select('id')
        .single();
      const seen = await as.staff.from('bookings').select('id').eq('tenant_id', probe.id);
      check(
        !inserted.error && !seen.error && seen.data.length === 1,
        'roles: staff can insert and read a booking',
        inserted.error ? `${inserted.error.code} ${inserted.error.message}` : `#${inserted.data.id} · reads ${seen.data?.length}`,
      );
      await supabase.from('bookings').delete().eq('tenant_id', probe.id);
    }

    // 99. tenants: a chat token and a staff token read 0 rows; a platform token
    //     WITH its platform_admins row reads every tenant (the count matches
    //     service_role's), archived included, and reads 0 rows of a tenant's
    //     bookings, messages or payments. Since D-128 it DOES read the
    //     knowledge base (documents and chunks): the platform may be the one
    //     who adds documents. The count then matches service_role's.
    // 100. The claim without the row: the same token, once the row is gone,
    //     reads 0 tenants. Without this twin, 99 would prove only that the
    //     claim is honoured, not that the row is required (plan Rule 1).
    {
      const chatRows = await chat.from('tenants').select('id');
      const staffRows = await as.owner.from('tenants').select('id');
      await supabase.from('platform_admins').insert({ user_id: ids.super });
      const superClient = asToken(platformToken(ids.super));
      const all = await superClient.from('tenants').select('id');
      const { count } = await supabase.from('tenants').select('id', { count: 'exact', head: true });
      const documents = await superClient.from('documents').select('id');
      const chunks = await superClient.from('chunks').select('id');
      const bookings = await superClient.from('bookings').select('id');
      const messages = await superClient.from('messages').select('id');
      const payments = await superClient.from('payments').select('id');
      const { count: allDocuments } = await supabase.from('documents').select('id', { count: 'exact', head: true });
      check(
        !chatRows.error && chatRows.data.length === 0 && !staffRows.error && staffRows.data.length === 0
          // At least villa, alteza and this probe (it was 5 before northwind and harbor were deleted, 2026-10-20).
          && !all.error && all.data.length === count && count >= 3
          && documents.data?.length === allDocuments && allDocuments > 0 && (chunks.data?.length ?? 0) > 0
          && bookings.data?.length === 0 && messages.data?.length === 0 && payments.data?.length === 0,
        'roles: tenants read by the platform only; the platform reads the knowledge base (D-128) and no bookings, messages or payments',
        `chat ${chatRows.data?.length} · staff ${staffRows.data?.length} · platform ${all.error ? all.error.message : all.data.length} of ${count} · documents ${documents.data?.length} of ${allDocuments} chunks ${chunks.data?.length} · bookings ${bookings.data?.length} messages ${messages.data?.length} payments ${payments.data?.length}`,
      );
      await supabase.from('platform_admins').delete().eq('user_id', ids.super);
      const none = await asToken(platformToken(ids.super)).from('tenants').select('id');
      check(!none.error && none.data.length === 0, 'roles: app_super without a platform_admins row reads 0 tenants', none.error ? none.error.message : `${none.data.length} rows`);
      await supabase.from('platform_admins').insert({ user_id: ids.super });
    }

    // --- dashboard (plan/dashboard.md Phase 1, D-098) ---------------------------
    // Here, after the super row exists and BEFORE 107–108 promote and delete
    // members: the roles probe has exactly one owner, one admin, one staff
    // member and a super user. It already holds the bookings application
    // (so `bookings` is an object and the money gate can be seen); it gets
    // one conversation and one refusal.
    {
      const app = await supabase.from('tenant_applications').insert({ tenant_id: probe.id, application_key: 'bookings', config: { timezone: 'Asia/Manila' } });
      const appOk = !app.error || app.error.code === '23505';
      const { data: conv } = await supabase.from('conversations').insert({ tenant_id: probe.id }).select('id').single();
      await supabase.from('messages').insert([
        { tenant_id: probe.id, conversation_id: conv?.id, role: 'user', content: 'verify.mjs: a question' },
        { tenant_id: probe.id, conversation_id: conv?.id, role: 'assistant', content: "I don't know based on the documents I have." },
      ]);
      const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();

      // 117. tenant_dashboard: a chat token is refused (42501); the staff
      //      member's counts equal the truth just seeded (1 conversation, 1
      //      visitor message, 1 refusal, 1 open, 30 days of buckets, 1 member
      //      per role); its money is null; the owner's money is an object;
      //      another tenant's id on the staff token is refused.
      const chatCall = await asToken(chatToken(probe.id)).rpc('tenant_dashboard', { p_tenant_id: probe.id, p_days: 30 });
      const staffCall = await as.staff.rpc('tenant_dashboard', { p_tenant_id: probe.id, p_days: 30 });
      const ownerCall = await as.owner.rpc('tenant_dashboard', { p_tenant_id: probe.id, p_days: 30 });
      const foreign = await as.staff.rpc('tenant_dashboard', { p_tenant_id: villaRow?.id ?? -1, p_days: 30 });
      const d = staffCall.data;
      check(
        appOk && chatCall.error?.code === '42501' && !staffCall.error
          && d?.chat?.conversations === 1 && d?.chat?.visitorMessages === 1 && d?.chat?.refusals === 1 && d?.chat?.openUnanswered === 1
          && d?.chat?.perDay?.length === 30 && d?.team?.owners === 1 && d?.team?.admins === 1 && d?.team?.staff === 1
          && d?.bookings !== null && d?.bookings?.money === null && d?.bookings?.window?.days === 30
          && ownerCall.data?.bookings?.money?.confirmed === 0 && Array.isArray(ownerCall.data?.bookings?.money?.perWeek)
          && foreign.error?.code === '42501',
        'dashboard: a chat token refused; the staff counts equal the truth; money null for staff, present for the owner; another tenant refused',
        `app ${app.error?.code ?? 'ok'} · chat ${chatCall.error?.code ?? 'ANSWERED'} · staff ${staffCall.error?.message ?? `${d?.chat?.conversations}/${d?.chat?.visitorMessages}/${d?.chat?.refusals}/${d?.chat?.openUnanswered} buckets ${d?.chat?.perDay?.length}`} team ${JSON.stringify(d?.team)} money ${JSON.stringify(d?.bookings?.money)} · owner money ${JSON.stringify(ownerCall.data?.bookings?.money)?.slice(0, 50)} · foreign ${foreign.error?.code ?? 'ANSWERED'}`,
      );

      // 118. platform_dashboard: the super user gets every tenant with counts
      //      and no content column; this probe's row says 3 members, 1
      //      conversation, 1 refusal, 1 open; a tenant token is refused.
      const superClient = asToken(platformToken(ids.super));
      const strip = await superClient.rpc('platform_dashboard');
      const mine = strip.data?.find((r) => r.tenant_id === probe.id);
      const keys = mine ? Object.keys(mine).sort().join(',') : '';
      const ownerStrip = await as.owner.rpc('platform_dashboard');
      check(
        !strip.error && mine?.members === 3 && mine?.conversations_30d === 1 && mine?.refusals_30d === 1 && mine?.open_unanswered === 1 && mine?.pending_requests === 0
          && keys === 'archived_at,business_name,confirmed_stays_30d,conversations_30d,documents,members,open_unanswered,pending_requests,refusals_30d,slug,tenant_id'
          && ownerStrip.error?.code === '42501',
        'platform_dashboard: the super user gets counts only, this tenant 3 members / 1 conversation / 1 refusal; a tenant token refused',
        `${strip.error?.message ?? `${strip.data?.length} tenants`} · mine ${JSON.stringify(mine)} · owner ${ownerStrip.error?.code ?? 'ANSWERED'}`,
      );
    }

    // 101. The platform writes a tenant: update, archive (tenant_public stops
    //      returning it, so the app answers 404 everywhere), unarchive.
    {
      const superClient = asToken(platformToken(ids.super));
      const renamed = await superClient.from('tenants').update({ assistant_name: 'Probe 2' }).eq('id', probe.id).select('assistant_name').single();
      const archived = await superClient.from('tenants').update({ archived_at: new Date().toISOString() }).eq('id', probe.id).select('id');
      const gone = await asToken(null).rpc('tenant_public', { p_slug: 'roles-probe' });
      const back = await superClient.from('tenants').update({ archived_at: null }).eq('id', probe.id).select('id');
      const found = await asToken(null).rpc('tenant_public', { p_slug: 'roles-probe' });
      check(
        renamed.data?.assistant_name === 'Probe 2' && archived.data?.length === 1 && gone.data?.length === 0 && back.data?.length === 1 && found.data?.length === 1,
        'roles: the platform edits and archives a tenant; tenant_public hides an archived one',
        `renamed ${renamed.error ? renamed.error.message : renamed.data.assistant_name} · archived ${archived.data?.length} · public while archived ${gone.data?.length} · after ${found.data?.length}`,
      );
    }

    // 102. The write-side shapes on tenants, refused by Postgres (23514).
    {
      const bad = [];
      for (const [label, patch] of [
        ['theme url()', { theme: { accent: 'url(javascript:alert(1))' } }],
        ['theme unknown key', { theme: { accent: '#0f766e', font: 'Comic Sans' } }],
        ['http logo', { logo_url: 'http://example.com/logo.png' }],
        ['empty business name', { business_name: '' }],
        ['reserved slug', { slug: 'platform' }],
      ]) {
        const { error } = await supabase.from('tenants').update(patch).eq('id', probe.id);
        if (error?.code !== '23514') bad.push(`${label}: ${error ? error.code : 'ACCEPTED'}`);
      }
      const good = await supabase.from('tenants').update({ theme: { accent: '#0f766e', bg: '#fff' }, logo_url: 'https://example.com/logo.png' }).eq('id', probe.id).select('id');
      check(bad.length === 0 && !good.error, 'roles: theme, url, name and slug shapes refused; a valid theme accepted', bad.length ? bad.join(' · ') : `5 refused · valid ${good.error ? good.error.message : 'accepted'}`);
    }

    // 102b. Suggested questions (D-089): the platform writes them, anon reads
    //       them back in order through tenant_public(); every bad shape is
    //       refused by tenants_suggested_questions_shape (23514); null clears.
    {
      const superClient = asToken(platformToken(ids.super));
      const bad = [];
      for (const [label, value] of [
        ['seven questions', ['1', '2', '3', '4', '5', '6', '7']],
        ['an empty array', []],
        ['a number', ['Rooms?', 5]],
        ['an empty string', ['']],
        ['121 characters', ['x'.repeat(121)]],
        ['an object', { q: 'Rooms?' }],
      ]) {
        const { error } = await superClient.from('tenants').update({ suggested_questions: value }).eq('id', probe.id);
        if (error?.code !== '23514') bad.push(`${label}: ${error ? error.code : 'ACCEPTED'}`);
      }
      const set = await superClient.from('tenants').update({ suggested_questions: ['What rooms do you have?', 'Do you allow pets?'] }).eq('id', probe.id).select('id');
      const seen = (await asToken(null).rpc('tenant_public', { p_slug: 'roles-probe' })).data?.[0]?.suggested_questions;
      const cleared = await superClient.from('tenants').update({ suggested_questions: null }).eq('id', probe.id).select('suggested_questions').single();
      check(
        bad.length === 0 && set.data?.length === 1 && JSON.stringify(seen) === '["What rooms do you have?","Do you allow pets?"]' && cleared.data?.suggested_questions === null,
        'roles: suggested questions set by the platform, read by anon in order, bad shapes refused, null clears',
        bad.length ? bad.join(' · ') : `6 refused · public ${JSON.stringify(seen)} · cleared ${cleared.error ? cleared.error.message : cleared.data.suggested_questions}`,
      );
    }

    // 102c. The welcome line (D-139): the platform writes it, anon reads it
    //       back through tenant_public(); blank and over-long are refused by
    //       tenants_welcome_text_length (23514); null clears to the default.
    {
      const superClient = asToken(platformToken(ids.super));
      const bad = [];
      for (const [label, value] of [
        ['an empty string', ''],
        ['spaces only', '   '],
        ['201 characters', 'x'.repeat(201)],
      ]) {
        const { error } = await superClient.from('tenants').update({ welcome_text: value }).eq('id', probe.id);
        if (error?.code !== '23514') bad.push(`${label}: ${error ? error.code : 'ACCEPTED'}`);
      }
      const line = 'Ask about our rooms, rates and how to book.';
      const set = await superClient.from('tenants').update({ welcome_text: line }).eq('id', probe.id).select('id');
      const seen = (await asToken(null).rpc('tenant_public', { p_slug: 'roles-probe' })).data?.[0]?.welcome_text;
      const cleared = await superClient.from('tenants').update({ welcome_text: null }).eq('id', probe.id).select('welcome_text').single();
      check(
        bad.length === 0 && set.data?.length === 1 && seen === line && cleared.data?.welcome_text === null,
        'roles: the welcome line set by the platform, read by anon, blank and over-long refused, null clears',
        bad.length ? bad.join(' · ') : `3 refused · public ${JSON.stringify(seen)} · cleared ${cleared.error ? cleared.error.message : cleared.data.welcome_text}`,
      );
    }

    // 103. The two new config keys: whole numbers within bounds, or 23514.
    {
      const app = (config) => supabase.from('tenant_applications').update({ config }).eq('tenant_id', probe.id).eq('application_key', 'bookings');
      const bad = [];
      for (const [label, config] of [
        ['0 nights', { timezone: 'Asia/Manila', max_stay_nights: 0 }],
        ['3.5 nights', { timezone: 'Asia/Manila', max_stay_nights: 3.5 }],
        ['"7" as a string', { timezone: 'Asia/Manila', max_stay_nights: '7' }],
        ['800 days', { timezone: 'Asia/Manila', max_advance_days: 800 }],
        // D-147: the free age, 0 to 17 and whole.
        ['18 years free', { timezone: 'Asia/Manila', free_up_to_age: 18 }],
        ['3.5 years free', { timezone: 'Asia/Manila', free_up_to_age: 3.5 }],
        ['"3" years free', { timezone: 'Asia/Manila', free_up_to_age: '3' }],
      ]) {
        const { error } = await app(config);
        if (error?.code !== '23514') bad.push(`${label}: ${error ? error.code : 'ACCEPTED'}`);
      }
      const good = await app({ timezone: 'Asia/Manila', max_stay_nights: 7, max_advance_days: 90, free_up_to_age: 3 }).select('config');
      const zero = await app({ timezone: 'Asia/Manila', free_up_to_age: 0 }).select('config');
      check(
        bad.length === 0 && !good.error && good.data?.[0]?.config?.free_up_to_age === 3 && !zero.error,
        'roles: max_stay_nights, max_advance_days and free_up_to_age (D-147) validated by the trigger',
        bad.length ? bad.join(' · ') : `7 refused · 7 / 90 / 3 accepted · 0 accepted`,
      );
    }

    // 104. member_emails(): a member sees the tenant's members with emails; a
    //      chat token is refused, and so is another tenant's id.
    // 105. user_id_by_email(): an owner resolves an address; a staff token is refused.
    {
      const list = await as.staff.rpc('member_emails', { p_tenant_id: probe.id });
      const chatList = await chat.rpc('member_emails', { p_tenant_id: probe.id });
      const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();
      const otherList = await as.owner.rpc('member_emails', { p_tenant_id: villaRow.id });
      const emails = (list.data ?? []).map((r) => r.email).sort();
      check(
        !list.error && list.data.length === 3 && emails.every((e) => e.startsWith('roles-probe-')) && chatList.error?.code === '42501' && otherList.error?.code === '42501',
        'roles: member_emails() lists the tenant to its members, refuses a chat token and another tenant',
        list.error ? list.error.message : `${list.data.length} members with emails · chat ${chatList.error?.code ?? 'ROWS'} · villa ${otherList.error?.code ?? 'ROWS'}`,
      );
      const found = await as.owner.rpc('user_id_by_email', { p_email: `  Roles-Probe-staff-${stamp}@example.com ` });
      const missing = await as.owner.rpc('user_id_by_email', { p_email: 'nobody-${stamp}@example.com' });
      const denied = await as.staff.rpc('user_id_by_email', { p_email: `roles-probe-owner-${stamp}@example.com` });
      check(
        found.data === ids.staff && missing.data === null && denied.error?.code === '42501',
        'roles: user_id_by_email() for an owner (trimmed, any case), null when unknown, refused for staff',
        `found ${found.data === ids.staff} · missing ${missing.data} · staff ${denied.error?.code ?? 'ANSWERED'}`,
      );
    }

    // 106. Members read their tenant's rows (memberships_read_tenant): staff
    //      sees 3, a chat token 0; and an UPDATE reaches only rows its token
    //      can SELECT, which is what the next check relies on.
    {
      const staffSees = await as.staff.from('memberships').select('user_id').eq('tenant_id', probe.id);
      const chatSees = await chat.from('memberships').select('user_id');
      check(
        !staffSees.error && staffSees.data.length === 3 && !chatSees.error && chatSees.data.length === 0,
        "roles: a member reads its tenant's memberships, a chat token none",
        `staff ${staffSees.error ? staffSees.error.message : staffSees.data.length} · chat ${chatSees.error ? chatSees.error.message : chatSees.data.length}`,
      );
    }

    // 107. Owners manage their tenant's rows: an owner promotes staff to admin
    //      (1 row); a staff token changes nothing (0 rows); an owner's update
    //      aimed at villa's rows touches nothing (0 rows, and villa unchanged).
    {
      const promoted = await as.owner.from('memberships').update({ role: 'admin' }).eq('tenant_id', probe.id).eq('user_id', ids.staff).select('role');
      const byStaff = await as.staff.from('memberships').update({ role: 'staff' }).eq('tenant_id', probe.id).eq('user_id', ids.owner).select('role');
      const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();
      // "Unchanged" is measured, before and after: villa's real members may
      // include staff (it gained one), so "no staff" was never the test.
      const villaRolesOf = async () => ((await supabase.from('memberships').select('user_id, role').eq('tenant_id', villaRow.id).order('user_id')).data ?? []).map((r) => `${r.user_id}:${r.role}`).join(',');
      const villaBefore = await villaRolesOf();
      const acrossTenants = await as.owner.from('memberships').update({ role: 'staff' }).eq('tenant_id', villaRow.id).select('role');
      const villaAfter = await villaRolesOf();
      const villaRoles = villaAfter.split(',').filter(Boolean).map((x) => ({ role: x.split(':')[1] }));
      check(
        promoted.data?.length === 1 && promoted.data[0].role === 'admin' && byStaff.data?.length === 0 && acrossTenants.data?.length === 0 && villaBefore !== '' && villaAfter === villaBefore,
        'roles: an owner changes a role in its tenant only; staff changes nothing',
        `owner→ ${promoted.error ? promoted.error.message : promoted.data.length} row · staff→ ${byStaff.data?.length ?? byStaff.error?.code} · across tenants ${acrossTenants.data?.length ?? acrossTenants.error?.code} · villa still ${villaRoles.map((r) => r.role).join(',')}`,
      );
    }

    // 108. The last owner stays: the owner cannot delete or demote itself while
    //      it is the only owner (23514); after making a second owner, it can.
    {
      const selfDelete = await as.owner.from('memberships').delete().eq('tenant_id', probe.id).eq('user_id', ids.owner).select('user_id');
      const selfDemote = await as.owner.from('memberships').update({ role: 'staff' }).eq('tenant_id', probe.id).eq('user_id', ids.owner).select('role');
      const second = await as.owner.from('memberships').update({ role: 'owner' }).eq('tenant_id', probe.id).eq('user_id', ids.admin).select('role');
      const now = await as.owner.from('memberships').delete().eq('tenant_id', probe.id).eq('user_id', ids.owner).select('user_id');
      check(
        selfDelete.error?.code === '23514' && selfDemote.error?.code === '23514' && second.data?.length === 1 && now.data?.length === 1,
        'roles: the last owner cannot leave or step down; with a second owner it can',
        `delete ${selfDelete.error?.code ?? 'DELETED'} · demote ${selfDemote.error?.code ?? 'DEMOTED'} · second owner ${second.data?.length ?? second.error?.code} · then delete ${now.data?.length ?? now.error?.code}`,
      );
    }

  } catch (error) {
    check(false, 'roles: probe setup', error.message);
  } finally {
    // The tenant first (its memberships and application cascade; the
    // last-owner and no-delete-live triggers let a cascade through), then the
    // users (platform_admins cascades).
    const { error } = await supabase.from('tenants').delete().eq('id', probe.id);
    if (error) console.log(`WARN  could not delete the roles-probe tenant: ${error.message}`);
    for (const userId of Object.values(ids)) {
      const { error: userError } = await supabase.auth.admin.deleteUser(userId);
      if (userError) console.log(`WARN  could not delete a roles-probe user: ${userError.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// The calendar (plan/calendar.md Phase 1, D-103): calendar_pending(),
// calendar_slots(), calendar_days(). A throwaway per_room `calendar-probe`
// with two rooms × two slots (4 sellable pairs a day) and one retired room,
// and a seeded week, Monday 1 March 2027 to Sunday 7 March, whose every
// date's state is known by hand:
//
//   Mon 1  nothing                               available 0/4
//   Tue 2  A/Day confirmed                       partial   1/4
//   Wed 3  all four confirmed                    full      4/4
//   Thu 4  closed (rate_calendar kind closed)    closed
//   Fri 5  holiday; ONE two-room pending stay    available 0/4, pending 1 (not 2: § 2.3)
//   Sat 6  A/Evening confirmed, B/Evening pending  partial 1/4, pending 1
//   Sun 7  nothing                               available, weekend
//
// Every refusal has its positive twin (trap 12): a chat token is refused
// and the staff token gets the seven rows; another tenant's id is refused
// and this tenant's is answered; another tenant's room gives nothing and
// this tenant's room gives its half.
async function calendarChecks() {
  const { data: probe, error: probeError } = await supabase
    .from('tenants')
    .insert({ slug: 'calendar-probe', business_name: 'calendar probe', assistant_name: 'Probe' })
    .select('id')
    .single();
  if (probeError) {
    check(false, 'calendar: create the calendar-probe tenant', probeError.message);
    return;
  }
  let userId = null;
  try {
    const app = await supabase
      .from('tenant_applications')
      .insert({ tenant_id: probe.id, application_key: 'bookings', config: { timezone: 'Asia/Manila', booking_type: 'per_room' } });
    if (app.error) throw new Error(`application: ${app.error.message}`);
    const { data: units, error: unitError } = await supabase
      .from('units')
      .insert([
        { tenant_id: probe.id, name: 'A', capacity: 2, sort_order: 1, active: true },
        { tenant_id: probe.id, name: 'B', capacity: 2, sort_order: 2, active: true },
        { tenant_id: probe.id, name: 'Retired', capacity: 2, sort_order: 3, active: false },
      ])
      .select('id, name');
    if (unitError) throw new Error(`units: ${unitError.message}`);
    const unit = Object.fromEntries(units.map((u) => [u.name, u.id]));
    const { data: slots, error: slotError } = await supabase
      .from('slots')
      .insert([
        { tenant_id: probe.id, name: 'Day', start_time: '08:00', duration: '8 hours' },
        { tenant_id: probe.id, name: 'Evening', start_time: '17:00', duration: '6 hours' },
      ])
      .select('id, name');
    if (slotError) throw new Error(`slots: ${slotError.message}`);
    const slot = Object.fromEntries(slots.map((s) => [s.name, s.id]));
    const rates = [];
    for (const u of ['A', 'B', 'Retired']) for (const s of ['Day', 'Evening']) rates.push({ tenant_id: probe.id, unit_id: unit[u], slot_id: slot[s], weekday_price: 100000, weekend_price: 100000 });
    const rateInsert = await supabase.from('unit_rates').insert(rates);
    if (rateInsert.error) throw new Error(`rates: ${rateInsert.error.message}`);

    const row = (u, s, day, status, group) => ({
      tenant_id: probe.id, unit_id: unit[u], slot_id: slot[s], booked_date: day, guest_name: 'calendar probe', guest_count: 1, status,
      ...(group ? { group_id: group } : {}),
    });
    const seed = async (rows) => {
      const { error } = await supabase.from('bookings').insert(rows);
      if (error) throw new Error(`bookings: ${error.code} ${error.message}`);
    };
    await seed([row('A', 'Day', '2027-03-02', 'confirmed')]);
    await seed([row('A', 'Day', '2027-03-03', 'confirmed'), row('A', 'Evening', '2027-03-03', 'confirmed'), row('B', 'Day', '2027-03-03', 'confirmed'), row('B', 'Evening', '2027-03-03', 'confirmed')]);
    const stay = randomUUID();
    await seed([row('A', 'Day', '2027-03-05', 'pending', stay), row('B', 'Day', '2027-03-05', 'pending', stay)]);
    await seed([row('A', 'Evening', '2027-03-06', 'confirmed')]);
    await seed([row('B', 'Evening', '2027-03-06', 'pending')]);
    const days = await supabase.from('rate_calendar').insert([
      { tenant_id: probe.id, day: '2027-03-04', kind: 'closed', label: 'Probe closed', surcharge: 0 },
      { tenant_id: probe.id, day: '2027-03-05', kind: 'holiday', label: 'Probe holiday', surcharge: 0 },
    ]);
    if (days.error) throw new Error(`rate_calendar: ${days.error.message}`);

    const { data: user, error: userError } = await supabase.auth.admin.createUser({
      email: `calendar-probe-${Date.now()}@example.com`,
      password: randomBytes(24).toString('base64url'),
      email_confirm: true,
    });
    if (userError) throw new Error(`user: ${userError.message}`);
    userId = user.user.id;
    const member = await supabase.from('memberships').insert({ user_id: userId, tenant_id: probe.id, role: 'staff' });
    if (member.error) throw new Error(`membership: ${member.error.message}`);
    const staff = asToken(staffToken(probe.id, userId));
    const chat = asToken(chatToken(probe.id));
    const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();
    const { data: villaUnit } = await supabase.from('units').select('id').eq('tenant_id', villaRow?.id ?? -1).limit(1).maybeSingle();
    const week = { p_tenant_id: probe.id, p_from: '2027-03-01', p_to: '2027-03-07' };

    // 119. Who may read it: a chat token is refused (42501), the staff token is
    //      answered; the staff token naming another tenant is refused.
    {
      const chatCall = await chat.rpc('calendar_days', week);
      const chatSlots = await chat.rpc('calendar_slots', week);
      const staffCall = await staff.rpc('calendar_days', week);
      const foreign = await staff.rpc('calendar_days', { ...week, p_tenant_id: villaRow?.id ?? -1 });
      check(
        chatCall.error?.code === '42501' && chatSlots.error?.code === '42501' && !staffCall.error && staffCall.data?.length === 7 && foreign.error?.code === '42501',
        'calendar: a chat token refused, the staff token answered with 7 days, another tenant refused',
        `chat ${chatCall.error?.code ?? 'ANSWERED'}/${chatSlots.error?.code ?? 'ANSWERED'} · staff ${staffCall.error?.message ?? `${staffCall.data?.length} days`} · foreign ${foreign.error?.code ?? 'ANSWERED'}`,
      );
    }

    // 120. Every date's roll-up equals the hand count above.
    {
      const { data, error } = await staff.rpc('calendar_days', week);
      const got = (data ?? []).map((d) => `${d.day.slice(8)} ${d.state} ${d.taken}/${d.sellable} p${d.pending} ${d.rate_kind}${d.label ? ` "${d.label}"` : ''}${d.bookable ? '' : ' !book'}`);
      const want = [
        '01 available 0/4 p0 weekday',
        '02 partial 1/4 p0 weekday',
        '03 full 4/4 p0 weekday',
        '04 closed 0/4 p0 closed "Probe closed" !book',
        '05 available 0/4 p1 holiday "Probe holiday"',
        '06 partial 1/4 p1 weekend',
        '07 available 0/4 p0 weekend',
      ];
      check(
        !error && JSON.stringify(got) === JSON.stringify(want),
        'calendar: each date of the seeded week is available / partial / full / closed / holiday with one two-room pending stay / partial with a pending / weekend',
        error ? error.message : got.join(' | '),
      );
    }

    // 121. The slots under it: 28 rows (7 days × 2 rooms × 2 slots; the retired
    //      room left out); the closed date's four are `closed`; the two-room
    //      stay is pending on A/Day and B/Day, once each.
    {
      const { data, error } = await staff.rpc('calendar_slots', week);
      const on = (day, u, s) => data?.find((r) => r.day === day && r.unit === u && r.slot === s);
      const closed = (data ?? []).filter((r) => r.day === '2027-03-04');
      check(
        !error && data.length === 28 && !data.some((r) => r.unit === 'Retired')
          && closed.length === 4 && closed.every((r) => r.state === 'closed')
          && on('2027-03-05', 'A', 'Day')?.pending === 1 && on('2027-03-05', 'B', 'Day')?.pending === 1 && on('2027-03-05', 'A', 'Evening')?.pending === 0
          && on('2027-03-03', 'B', 'Evening')?.state === 'taken' && on('2027-03-01', 'A', 'Day')?.state === 'open',
        'calendar: 28 slot rows, the closed date closed in every slot, the two-room stay pending once on each of its rooms',
        error ? error.message : `${data.length} rows · closed ${closed.map((r) => r.state).join(',')} · 5th A/Day ${JSON.stringify(on('2027-03-05', 'A', 'Day'))}`,
      );
    }

    // 122. One room: this tenant's room A gives its half (2 sellable a day, the
    //      3rd full at 2/2); another tenant's room gives 0 slot rows and every
    //      day `none`; the retired room is `none` too (0 of 0 is never
    //      "available", plan § 2.1).
    {
      const a = await staff.rpc('calendar_days', { ...week, p_unit_id: unit.A });
      const foreignUnit = await staff.rpc('calendar_slots', { ...week, p_unit_id: villaUnit?.id ?? -1 });
      const retired = await staff.rpc('calendar_days', { ...week, p_unit_id: unit.Retired });
      const third = a.data?.find((d) => d.day === '2027-03-03');
      check(
        !a.error && a.data.every((d) => d.sellable === 2) && third?.state === 'full' && third?.taken === 2
          && !foreignUnit.error && foreignUnit.data.length === 0
          && !retired.error && retired.data.every((d) => d.state === 'none' || d.state === 'closed'),
        "calendar: one room gives its half; another tenant's room gives nothing; a retired room is `none`, not available",
        `A ${a.error?.message ?? `${a.data.map((d) => d.sellable).join('')} 3rd ${third?.state}`} · villa's room ${foreignUnit.error?.message ?? `${foreignUnit.data.length} rows`} · retired ${retired.error?.message ?? retired.data.map((d) => d.state).join(',')}`,
      );
    }

    // 124. The Day view's bookings (calendar_bookings): the full 3rd lists its
    //      four confirmed bookings, one per (room, slot); the 5th lists the
    //      two-room pending stay on A/Day and B/Day; a chat token is refused.
    {
      const third = await staff.rpc('calendar_bookings', { p_tenant_id: probe.id, p_day: '2027-03-03' });
      const fifth = await staff.rpc('calendar_bookings', { p_tenant_id: probe.id, p_day: '2027-03-05' });
      const chatCall = await chat.rpc('calendar_bookings', { p_tenant_id: probe.id, p_day: '2027-03-03' });
      const pairs = (rows) => (rows ?? []).map((r) => `${Object.keys(unit).find((k) => unit[k] === r.unit_id)}/${Object.keys(slot).find((k) => slot[k] === r.slot_id)}:${r.status}`).sort().join(',');
      check(
        !third.error && pairs(third.data) === 'A/Day:confirmed,A/Evening:confirmed,B/Day:confirmed,B/Evening:confirmed'
          && !fifth.error && pairs(fifth.data) === 'A/Day:pending,B/Day:pending'
          && chatCall.error?.code === '42501',
        "calendar: the Day view's bookings are the ones overlapping each slot; a chat token refused",
        `3rd ${third.error?.message ?? pairs(third.data)} · 5th ${fifth.error?.message ?? pairs(fifth.data)} · chat ${chatCall.error?.code ?? 'ANSWERED'}`,
      );
    }

    // 123. The range: 62 days answered, 63 refused (22023), reversed refused.
    {
      const ok = await staff.rpc('calendar_days', { p_tenant_id: probe.id, p_from: '2027-03-01', p_to: '2027-05-01' });
      const long = await staff.rpc('calendar_days', { p_tenant_id: probe.id, p_from: '2027-03-01', p_to: '2027-05-02' });
      const reversed = await staff.rpc('calendar_days', { p_tenant_id: probe.id, p_from: '2027-03-07', p_to: '2027-03-01' });
      check(
        !ok.error && ok.data.length === 62 && long.error?.code === '22023' && reversed.error?.code === '22023',
        'calendar: 62 days answered, 63 and a reversed range refused',
        `62 ${ok.error?.message ?? ok.data.length} · 63 ${long.error?.code ?? 'ANSWERED'} · reversed ${reversed.error?.code ?? 'ANSWERED'}`,
      );
    }
  } catch (error) {
    check(false, 'calendar: probe setup', error.message);
  } finally {
    const { error } = await supabase.from('tenants').delete().eq('id', probe.id);
    if (error) console.log(`WARN  could not delete the calendar-probe tenant: ${error.message}`);
    if (userId) {
      const { error: userError } = await supabase.auth.admin.deleteUser(userId);
      if (userError) console.log(`WARN  could not delete the calendar-probe user: ${userError.message}`);
    }
  }
}

// 125–132 are manage-booking Phase 1 (plan/manage-booking.md): stays, the
// event log, 'expired', and guest_stay(), the guest's one read. Their own
// throwaway tenant, deleted at the end (the cascade takes stays and events).
async function manageBookingChecks() {
  const { data: probe, error: probeError } = await supabase
    .from('tenants')
    .insert({ slug: 'manage-probe', business_name: 'manage probe', assistant_name: 'Probe' })
    .select('id')
    .single();
  if (probeError) {
    check(false, 'manage: create the manage-probe tenant', probeError.message);
    return;
  }
  let userId = null;
  const probeProofs = [];
  const probeUsers = [];
  try {
    const app = await supabase
      .from('tenant_applications')
      .insert({ tenant_id: probe.id, application_key: 'bookings', config: { timezone: 'Asia/Manila', booking_type: 'per_room' } });
    if (app.error) throw new Error(`application: ${app.error.message}`);
    const { data: units, error: unitError } = await supabase
      .from('units')
      .insert([
        { tenant_id: probe.id, name: 'A', capacity: 2, sort_order: 1, active: true },
        { tenant_id: probe.id, name: 'B', capacity: 2, sort_order: 2, active: true },
      ])
      .select('id, name');
    if (unitError) throw new Error(`units: ${unitError.message}`);
    const unit = Object.fromEntries(units.map((u) => [u.name, u.id]));
    const { data: slotRow, error: slotError } = await supabase
      .from('slots')
      .insert({ tenant_id: probe.id, name: 'Day', start_time: '08:00', duration: '8 hours' })
      .select('id')
      .single();
    if (slotError) throw new Error(`slots: ${slotError.message}`);
    const rates = await supabase.from('unit_rates').insert(
      ['A', 'B'].map((u) => ({ tenant_id: probe.id, unit_id: unit[u], slot_id: slotRow.id, weekday_price: 100000, weekend_price: 150000 })),
    );
    if (rates.error) throw new Error(`rates: ${rates.error.message}`);

    const contact = { guest_email: 'Probe.Guest@Example.com', guest_phone: '0917 845 2290' };
    const row = (u, day, group, withContact) => ({
      tenant_id: probe.id, unit_id: unit[u], slot_id: slotRow.id, booked_date: day, guest_name: 'Manage Probe', guest_count: 1,
      status: 'pending', group_id: group, ...(withContact ? contact : {}),
    });
    const seed = async (rows) => {
      const { data, error } = await supabase.from('bookings').insert(rows).select('id, group_id, reference');
      if (error) throw new Error(`bookings: ${error.code} ${error.message}`);
      return data;
    };
    // Stay 1: two rooms, one group, a contact (2027-04-05 is a Monday, so
    // weekday rates: 2 × 1,000.00). Stay 2: one room, a contact. Stay 3: no
    // contact at all (a walk-in typed by staff).
    const g1 = randomUUID();
    const one = await seed([row('A', '2027-04-05', g1, true), row('B', '2027-04-05', g1, true)]);
    const two = await seed([row('A', '2027-04-12', randomUUID(), true)]);
    const three = await seed([row('B', '2027-04-19', randomUUID(), false)]);
    const ref1 = one[0].reference;

    const { data: user, error: userError } = await supabase.auth.admin.createUser({
      email: `manage-probe-${Date.now()}@example.com`,
      password: randomBytes(24).toString('base64url'),
      email_confirm: true,
    });
    if (userError) throw new Error(`user: ${userError.message}`);
    userId = user.user.id;
    const member = await supabase.from('memberships').insert({ user_id: userId, tenant_id: probe.id, role: 'staff' });
    if (member.error) throw new Error(`membership: ${member.error.message}`);
    const staff = asToken(staffToken(probe.id, userId));
    const chat = asToken(chatToken(probe.id));
    const lookup = (ref, who, tenantId = probe.id) => chat.rpc('guest_stay', { p_tenant_id: tenantId, p_reference: ref, p_contact: who });

    // 125. One stay per group: the two-room insert made ONE stay with its
    //      reference; every group in the database has its stay; staff read
    //      the probe's three, a chat token reads none.
    {
      const mine = await supabase.from('stays').select('group_id, reference').eq('tenant_id', probe.id);
      const groups = await supabase.from('bookings').select('tenant_id, group_id');
      const stays = await supabase.from('stays').select('tenant_id, group_id');
      const key = (r) => `${r.tenant_id}|${r.group_id}`;
      const missing = new Set((groups.data ?? []).map(key));
      for (const r of stays.data ?? []) missing.delete(key(r));
      const staffRead = await staff.from('stays').select('reference');
      const chatRead = await chat.from('stays').select('reference');
      check(
        !mine.error && mine.data.length === 3 && mine.data.some((r) => r.reference === ref1 && r.group_id === g1)
          && one[0].reference === one[1].reference && missing.size === 0
          && staffRead.data?.length === 3 && (chatRead.data ?? []).length === 0,
        'manage: one stay per group (a two-room insert is one), every group has its stay, staff read 3, a chat token 0',
        `probe stays ${mine.data?.length} · groups without a stay ${missing.size} · staff ${staffRead.error?.message ?? staffRead.data.length} · chat ${chatRead.error?.message ?? (chatRead.data ?? []).length}`,
      );
    }

    // 126. The right pair finds the stay, by email (any case) and by phone
    //      (any format), on a chat token; the answer is guest-facing only.
    {
      const byEmail = await lookup(` ${ref1.toLowerCase()} `, 'probe.guest@EXAMPLE.com');
      const byPhone = await lookup(ref1, '+63 917 845 2290');
      const s = byEmail.data;
      const keys = s ? Object.keys(s).sort().join(',') : '';
      check(
        !byEmail.error && s?.reference === ref1 && s.status === 'pending' && s.rooms?.length === 2 && s.nights === 1
          // schema-stay-outcome.sql: decision_note is the guest's now (why a stay
          // ended), and null while the stay is live; notes and contacts never.
          && Number(s.price?.total) === 200000 && !('notes' in s) && !('guest_email' in s) && s.decision_note === null && s.taken === null && s.declined === false
          && !byPhone.error && byPhone.data?.reference === ref1,
        'manage: guest_stay finds a stay by reference + email or phone, guest-facing columns only',
        `email ${byEmail.error?.message ?? `${s?.status} ${s?.rooms?.length} rooms total ${s?.price?.total}`} · phone ${byPhone.error?.message ?? byPhone.data?.reference} · keys ${keys}`,
      );
    }

    // 127. Every miss is the same null: a wrong contact, an unknown
    //      reference, a stay with no contact on file; another tenant's id
    //      is refused outright (42501). Positive twin: stay 2's right pair.
    {
      const wrong = await lookup(two[0].reference, 'someone.else@example.com');
      const unknown = await lookup('MAN-ZZZZZZ', contact.guest_email);
      const noContact = await lookup(three[0].reference, contact.guest_email);
      const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();
      const foreign = await lookup(ref1, contact.guest_email, villaRow?.id ?? -1);
      const twin = await lookup(two[0].reference, contact.guest_email);
      check(
        !wrong.error && wrong.data === null && !unknown.error && unknown.data === null && !noContact.error && noContact.data === null
          && foreign.error?.code === '42501' && twin.data?.reference === two[0].reference,
        "manage: a wrong contact, an unknown reference and a stay with no contact are all null; another tenant's id is refused",
        `wrong ${wrong.error?.message ?? JSON.stringify(wrong.data)} · unknown ${JSON.stringify(unknown.data)} · no contact ${JSON.stringify(noContact.data)} · foreign ${foreign.error?.code ?? 'ANSWERED'} · twin ${twin.data?.reference}`,
      );
    }

    // 128. The lockout: stay 2 has 1 miss from 127; 4 more make 5, and then
    //      the RIGHT pair is null too; stay 1 (another reference) still answers.
    {
      for (let i = 0; i < 4; i++) await lookup(two[0].reference, `nobody${i}@example.com`);
      const locked = await lookup(two[0].reference, contact.guest_email);
      const other = await lookup(ref1, contact.guest_email);
      const counted = await supabase.from('guest_lookup_failures').select('id', { count: 'exact', head: true }).eq('tenant_id', probe.id).eq('reference', two[0].reference);
      const chatRead = await chat.from('guest_lookup_failures').select('id');
      check(
        !locked.error && locked.data === null && other.data?.reference === ref1 && counted.count === 5 && (chatRead.data ?? []).length === 0,
        'manage: after 5 misses the right pair is null for that reference only; the misses are counted and unreadable',
        `locked ${JSON.stringify(locked.data)} · other ${other.data?.reference} · misses ${counted.count} · chat read ${chatRead.error?.message ?? (chatRead.data ?? []).length}`,
      );
    }

    // 129. The event log: each seed left ONE 'created' event per stay (system,
    //      row_count 2 for the two-room one); a staff Confirm of stay 1 is ONE
    //      status event, actor staff with the user's id; a decline with a
    //      note carries the note. Staff read them, a chat token none.
    {
      const confirm = await staff.from('bookings').update({ status: 'confirmed' }).eq('tenant_id', probe.id).eq('group_id', g1).select('id');
      const decline = await staff.from('bookings').update({ status: 'cancelled', decision_note: 'probe: guest called' }).eq('tenant_id', probe.id).eq('group_id', two[0].group_id).select('id');
      const { data: events } = await supabase.from('booking_events').select('group_id, actor_kind, actor_user, kind, from_value, to_value, row_count, note').eq('tenant_id', probe.id).order('id');
      const of = (g) => (events ?? []).filter((e) => e.group_id === g);
      const e1 = of(g1);
      const e2 = of(two[0].group_id);
      const staffRead = await staff.from('booking_events').select('id');
      const chatRead = await chat.from('booking_events').select('id');
      check(
        !confirm.error && confirm.data.length === 2 && !decline.error
          && e1.length === 2 && e1[0].kind === 'created' && e1[0].actor_kind === 'system' && e1[0].row_count === 2 && e1[0].to_value === 'pending'
          && e1[1].kind === 'status' && e1[1].from_value === 'pending' && e1[1].to_value === 'confirmed' && e1[1].actor_kind === 'staff' && e1[1].actor_user === userId && e1[1].row_count === 2
          && e2.at(-1)?.to_value === 'cancelled' && e2.at(-1)?.note === 'probe: guest called'
          && staffRead.data?.length === (events ?? []).length && (chatRead.data ?? []).length === 0,
        'manage: one created event per stay, one status event per statement with the staff user and the note; staff read them, a chat token none',
        `stay 1 ${e1.map((e) => `${e.kind}:${e.from_value ?? ''}>${e.to_value}/${e.actor_kind}/${e.row_count}`).join(' ')} · stay 2 last ${JSON.stringify(e2.at(-1)?.note)} · staff ${staffRead.data?.length}/${events?.length} · chat ${(chatRead.data ?? []).length}`,
      );
    }

    // 130. Nobody writes the log: a staff token's insert is refused, its
    //      update and delete touch nothing (counted by the service client).
    {
      const before = await supabase.from('booking_events').select('id', { count: 'exact', head: true }).eq('tenant_id', probe.id);
      const ins = await staff.from('booking_events').insert({ tenant_id: probe.id, group_id: g1, actor_kind: 'staff', kind: 'status', to_value: 'confirmed' });
      const upd = await staff.from('booking_events').update({ note: 'forged' }).eq('tenant_id', probe.id).select('id');
      const del = await staff.from('booking_events').delete().eq('tenant_id', probe.id).select('id');
      const after = await supabase.from('booking_events').select('id', { count: 'exact', head: true }).eq('tenant_id', probe.id);
      const forged = await supabase.from('booking_events').select('id', { count: 'exact', head: true }).eq('tenant_id', probe.id).eq('note', 'forged');
      check(
        Boolean(ins.error) && (upd.data ?? []).length === 0 && (del.data ?? []).length === 0 && before.count === after.count && forged.count === 0 && before.count > 0,
        'manage: no token writes the event log (insert refused, update and delete touch 0)',
        `insert ${ins.error?.code ?? 'ACCEPTED'} · update ${(upd.data ?? []).length} · delete ${(del.data ?? []).length} · ${before.count} → ${after.count}`,
      );
    }

    // 131. 'expired' is a status (the system's event says so); a made-up one
    //      is still refused (23514).
    {
      const exp = await supabase.from('bookings').update({ status: 'expired' }).eq('tenant_id', probe.id).eq('group_id', three[0].group_id).select('id');
      const bogus = await supabase.from('bookings').update({ status: 'bogus' }).eq('tenant_id', probe.id).eq('group_id', three[0].group_id);
      const { data: last } = await supabase.from('booking_events').select('actor_kind, from_value, to_value').eq('tenant_id', probe.id).eq('group_id', three[0].group_id).order('id', { ascending: false }).limit(1).single();
      check(
        !exp.error && exp.data.length === 1 && bogus.error?.code === '23514' && last?.to_value === 'expired' && last?.actor_kind === 'system',
        "manage: 'expired' is accepted and logged; an unknown status is 23514",
        `expired ${exp.error?.message ?? exp.data.length} · bogus ${bogus.error?.code ?? 'ACCEPTED'} · event ${JSON.stringify(last)}`,
      );
    }

    // 132. Hard-deleting a stay's bookings removes the stay and its events
    //      (the tools' fixtures); a stay that still has bookings cannot go.
    {
      const blocked = await supabase.from('stays').delete().eq('tenant_id', probe.id).eq('group_id', g1);
      const gone = await supabase.from('bookings').delete().eq('tenant_id', probe.id).eq('group_id', three[0].group_id);
      const stay = await supabase.from('stays').select('group_id').eq('tenant_id', probe.id).eq('group_id', three[0].group_id);
      const ev = await supabase.from('booking_events').select('id', { count: 'exact', head: true }).eq('tenant_id', probe.id).eq('group_id', three[0].group_id);
      check(
        blocked.error?.code === '23503' && !gone.error && stay.data?.length === 0 && ev.count === 0,
        'manage: deleting the last booking of a stay removes the stay and its events; a stay with bookings cannot go',
        `blocked ${blocked.error?.code ?? 'DELETED'} · stay left ${stay.data?.length} · events left ${ev.count}`,
      );
    }

    // 133–138 are manage-booking Phase 3: settings, the required amount,
    // submit_payment(), stay_payment(), the proof bucket.

    // 133. The ONE required-amount rule, and the settings validator.
    {
      const req = async (total, fee) => (await supabase.rpc('stay_required', { p_total: total, p_fee: fee })).data;
      const got = [
        await req(450000, { kind: 'full' }),
        await req(450000, { kind: 'fixed', value: 200000 }),
        await req(450000, { kind: 'fixed', value: 900000 }),
        await req(100001, { kind: 'percent', value: 3333 }),
        await req(100000, { kind: 'percent', value: 3000 }),
      ];
      const base = { timezone: 'Asia/Manila', booking_type: 'per_room' };
      const method = { kind: 'gcash', label: 'GCash', account_name: 'Probe', account_number: '0917 000 0000' };
      const bad = async (payments) => (await supabase.from('tenant_applications').update({ config: { ...base, payments } }).eq('tenant_id', probe.id).eq('application_key', 'bookings')).error?.code;
      const refused = [
        await bad({ methods: [method], fee: { kind: 'percent', value: 10001 } }),
        await bad({ methods: [method, { ...method }], fee: { kind: 'full' } }),
        await bad({ methods: [method], fee: { kind: 'full' }, deposit: 1 }),
        await bad({ methods: [], fee: { kind: 'full' } }),
        await bad({ methods: [{ ...method, kind: 'cash' }], fee: { kind: 'full' } }),
      ];
      const set = await supabase.from('tenant_applications')
        .update({ config: { ...base, payments: { methods: [method, { kind: 'bank', label: 'BPI', account_number: '1234-5678' }], fee: { kind: 'percent', value: 3000 }, terms: 'Probe terms' } } })
        .eq('tenant_id', probe.id).eq('application_key', 'bookings');
      check(
        JSON.stringify(got) === JSON.stringify([450000, 200000, 450000, 33331, 30000]) && refused.every((c) => c === '23514') && !set.error,
        'manage: stay_required (full, fixed, fixed capped, percent rounded UP); five bad settings refused, a good one kept',
        `${got.join(',')} · refused ${refused.join(',')} · set ${set.error?.message ?? 'ok'}`,
      );
    }

    // A WEB stay through request_booking() (as the tools' service client),
    // on Monday 2027-04-26: 1,000.00 at 30 % → 300.00 required.
    const payContact = { email: 'Payer.Probe@Example.com', phone: '0918 111 2222' };
    const { data: webRows, error: webError } = await supabase.rpc('request_booking', {
      p_tenant_id: probe.id, p_slot_id: slotRow.id, p_unit_ids: [unit.A], p_guests: [1], p_check_in: '2027-04-26', p_nights: 1,
      p_name: 'Payer Probe', p_phone: payContact.phone, p_email: payContact.email, p_notes: null,
    });
    if (webError) throw new Error(`request_booking: ${webError.message}`);
    const webRef = webRows[0].reference;
    const { data: webStay } = await supabase.from('bookings').select('group_id').eq('tenant_id', probe.id).eq('reference', webRef).limit(1).single();
    const proofs = probeProofs; // removed in finally, even if a check throws
    const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const uploadProof = async () => {
      const path = `${probe.id}/incoming/${randomUUID()}.png`;
      const { error } = await chat.storage.from('payment-proofs').upload(path, PNG, { contentType: 'image/png', upsert: false });
      if (error) throw new Error(`proof upload: ${error.message}`);
      proofs.push(path);
      return path;
    };
    const submit = (over = {}) => chat.rpc('submit_payment', {
      p_tenant_id: probe.id, p_reference: webRef, p_contact: payContact.email, p_proof_path: '', p_method: 'gcash',
      p_claimed_amount: 30000, p_paid_on: PAID_TODAY, p_payer_reference: 'TXN 1', p_idempotency_key: randomUUID(), ...over,
    });

    // 134. The web stay's terms were set when it was born; a staff stay is
    //      not tracked; the guest sees "unpaid" with how to pay.
    {
      const { data: s } = await supabase.from('stays').select('required_amount').eq('tenant_id', probe.id).eq('group_id', webStay.group_id).single();
      const { data: staffStay } = await supabase.from('stays').select('required_amount').eq('tenant_id', probe.id).eq('group_id', g1).single();
      const guest = (await lookup(webRef, payContact.email)).data;
      const staffSide = (await lookup(ref1, contact.guest_email)).data;
      check(
        s?.required_amount === 30000 && staffStay?.required_amount === null
          && guest?.payment?.status === 'unpaid' && guest.payment.required === 30000 && guest.payment.price === 100000 && guest.payment.enough === false
          && guest.pay?.methods?.length === 2 && guest.pay.terms === 'Probe terms'
          && staffSide?.payment?.status === 'not_tracked',
        'manage: a web stay is born with its required amount (30 % of 1,000.00 = 300.00); a staff stay is not tracked; the guest sees unpaid and how to pay',
        `web ${s?.required_amount} · staff ${staffStay?.required_amount} · guest ${JSON.stringify(guest?.payment)} methods ${guest?.pay?.methods?.length} · staff stay ${staffSide?.payment?.status}`,
      );
    }

    // 135. submit_payment(): refusals in words, then one row; the same key
    //      again is the same row; another key while one is open is refused.
    {
      const wrongMethod = await submit({ p_method: 'Cash', p_proof_path: await uploadProof() });
      const noObject = await submit({ p_proof_path: `${probe.id}/incoming/${randomUUID()}.png` });
      const tooMuch = await submit({ p_claimed_amount: 100001, p_proof_path: await uploadProof() });
      const future = await submit({ p_paid_on: '2030-01-01', p_proof_path: await uploadProof() });
      const key = randomUUID();
      const first = await submit({ p_idempotency_key: key, p_proof_path: await uploadProof() });
      const again = await submit({ p_idempotency_key: key, p_proof_path: '' });
      const second = await submit({ p_proof_path: await uploadProof() });
      const { count } = await supabase.from('payments').select('id', { count: 'exact', head: true }).eq('tenant_id', probe.id);
      check(
        wrongMethod.error?.code === '22023' && noObject.error?.code === '22023' && tooMuch.error?.code === '22023' && future.error?.code === '22023'
          && !first.error && typeof first.data === 'number' && again.data === first.data
          && second.error?.code === '55000' && /already being checked/.test(second.error.message) && count === 1,
        'manage: submit_payment refuses a wrong method, a missing file, too much and a future date (22023); a double click is one row; a second proof while one is open is 55000 in words',
        `method ${wrongMethod.error?.code} · object ${noObject.error?.code} · amount ${tooMuch.error?.code} · date ${future.error?.code} · first ${first.error?.message ?? first.data} again ${again.data} · second ${second.error?.code} "${second.error?.message}" · rows ${count}`,
      );
    }

    // 136. Who sees it: the guest (status submitted, the history without the
    //      file's path), staff (the row), a chat token reading the table
    //      (nothing); the log has the payment, by the guest.
    {
      const guest = (await lookup(webRef, payContact.phone)).data;
      const staffRows = await staff.from('payments').select('id, proof_path');
      const chatRows = await chat.from('payments').select('id');
      const { data: ev } = await supabase.from('booking_events').select('kind, to_value, actor_kind, amount').eq('tenant_id', probe.id).eq('group_id', webStay.group_id).eq('kind', 'payment');
      const viaStaff = await staff.rpc('stay_payment', { p_tenant_id: probe.id, p_group_id: webStay.group_id });
      check(
        guest?.payment?.status === 'submitted' && guest.payment.open === true && guest.payments?.length === 1 && !('proof_path' in guest.payments[0]) && guest.payments[0].method === 'GCash'
          && staffRows.data?.length === 1 && staffRows.data[0].proof_path?.startsWith(`${probe.id}/incoming/`) && (chatRows.data ?? []).length === 0
          && ev?.length === 1 && ev[0].to_value === 'payment:submitted' && ev[0].actor_kind === 'guest' && ev[0].amount === 30000
          && viaStaff.data?.status === 'submitted',
        'manage: the guest sees the proof as being checked (no file path); staff read the row and stay_payment(); a chat token reads none; the log has it, by the guest',
        `guest ${guest?.payment?.status}/${guest?.payments?.length} · staff ${staffRows.data?.length} · chat ${(chatRows.data ?? []).length} · events ${JSON.stringify(ev)} · stay_payment ${viaStaff.error?.message ?? viaStaff.data?.status}`,
      );
    }

    // 137. Doors that stay shut: a not-tracked (staff) stay and a cancelled
    //      stay are 55000; the wrong contact is P0002 (a miss); another
    //      tenant's id is 42501.
    {
      const notTracked = await chat.rpc('submit_payment', {
        p_tenant_id: probe.id, p_reference: ref1, p_contact: contact.guest_email, p_proof_path: '', p_method: 'GCash',
        p_claimed_amount: 100, p_paid_on: PAID_TODAY, p_payer_reference: null, p_idempotency_key: randomUUID(),
      });
      const cancelled = await chat.rpc('submit_payment', {
        p_tenant_id: probe.id, p_reference: two[0].reference, p_contact: contact.guest_email, p_proof_path: '', p_method: 'GCash',
        p_claimed_amount: 100, p_paid_on: PAID_TODAY, p_payer_reference: null, p_idempotency_key: randomUUID(),
      });
      const miss = await submit({ p_contact: 'not.the.payer@example.com' });
      const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();
      const foreign = await submit({ p_tenant_id: villaRow?.id ?? -1 });
      check(
        notTracked.error?.code === '55000' && (cancelled.error?.code === '55000' || cancelled.error?.code === 'P0002') && miss.error?.code === 'P0002' && foreign.error?.code === '42501',
        "manage: a not-tracked stay and a cancelled one take no payment (55000); the wrong contact is a miss (P0002); another tenant's id is 42501",
        `not tracked ${notTracked.error?.code} "${notTracked.error?.message}" · cancelled ${cancelled.error?.code} · miss ${miss.error?.code} · foreign ${foreign.error?.code}`,
      );
    }

    // 138. The proof is unreadable to the guest's token and signable by staff.
    {
      const path = proofs.at(-2) ?? proofs[0];
      const { data: dl } = await chat.storage.from('payment-proofs').download(path);
      const { data: signed, error: signError } = await staff.storage.from('payment-proofs').createSignedUrl(path, 300);
      const body = signed?.signedUrl ? Buffer.from(await (await fetch(signed.signedUrl)).arrayBuffer()) : null;
      check(
        !dl && body?.equals(PNG),
        'manage: a chat token cannot read a proof back; staff sign a URL that serves it',
        `chat download ${dl ? 'READ' : 'refused'} · staff ${signError?.message ?? `${body?.length} bytes identical ${body?.equals(PNG)}`}`,
      );
    }

    // 139–144 are manage-booking Phase 4: review, refund, settings, and the
    // confirm-needs-a-note rule. An ADMIN member joins the probe beside the
    // staff one, so every refusal of staff has its positive twin.
    const { data: adminUser, error: adminError } = await supabase.auth.admin.createUser({
      email: `manage-probe-admin-${Date.now()}@example.com`,
      password: randomBytes(24).toString('base64url'),
      email_confirm: true,
    });
    if (adminError) throw new Error(`admin user: ${adminError.message}`);
    probeUsers.push(adminUser.user.id);
    const adminMember = await supabase.from('memberships').insert({ user_id: adminUser.user.id, tenant_id: probe.id, role: 'admin' });
    if (adminMember.error) throw new Error(`admin membership: ${adminMember.error.message}`);
    const admin = asToken(staffToken(probe.id, adminUser.user.id));
    const { data: openPay } = await supabase.from('payments').select('id').eq('tenant_id', probe.id).eq('status', 'submitted').single();
    const reviewArgs = (over = {}) => ({ p_tenant_id: probe.id, p_payment_id: openPay.id, p_action: 'verify', p_amount: 30000, p_account_checked: true, p_note: null, p_confirm: true, ...over });

    // 139. Staff read but cannot decide: review, refund and settings are
    //      42501 for the staff role; nothing changed.
    {
      const review = await staff.rpc('review_payment', reviewArgs());
      const refund = await staff.rpc('record_refund', { p_tenant_id: probe.id, p_group_id: webStay.group_id, p_amount: 100, p_method: 'GCash', p_note: 'x' });
      const settings = await staff.rpc('set_payment_settings', { p_tenant_id: probe.id, p_payments: null });
      const { data: still } = await supabase.from('payments').select('status').eq('id', openPay.id).single();
      check(
        review.error?.code === '42501' && refund.error?.code === '42501' && settings.error?.code === '42501' && still?.status === 'submitted',
        'manage: a staff member cannot verify, refund or change payment settings (42501); the proof is still waiting',
        `review ${review.error?.code ?? 'DONE'} · refund ${refund.error?.code ?? 'DONE'} · settings ${settings.error?.code ?? 'DONE'} · ${still?.status}`,
      );
    }

    // 140. The admin's refusals in words: no "I checked the account", more
    //      than the total, a rejection with no reason.
    {
      const unchecked = await admin.rpc('review_payment', reviewArgs({ p_account_checked: false }));
      const tooMuch = await admin.rpc('review_payment', reviewArgs({ p_amount: 100001 }));
      const noReason = await admin.rpc('review_payment', reviewArgs({ p_action: 'reject', p_note: '  ' }));
      check(
        unchecked.error?.code === '22023' && /checked the account/.test(unchecked.error.message) && tooMuch.error?.code === '22023' && noReason.error?.code === '22023',
        'manage: verify needs "I checked the account" and an amount up to the total; reject needs a reason (22023, in words)',
        `unchecked ${unchecked.error?.code} · too much ${tooMuch.error?.code} · no reason ${noReason.error?.code}`,
      );
    }

    // 141. Verify-and-confirm: the payment verified with the admin's id, the
    //      stay confirmed in the same call, two events by staff; a second
    //      review is 55000.
    {
      const done = await admin.rpc('review_payment', reviewArgs());
      const { data: pay } = await supabase.from('payments').select('status, verified_amount, reviewed_by, account_checked').eq('id', openPay.id).single();
      const { data: rows } = await supabase.from('bookings').select('status, decision_note').eq('tenant_id', probe.id).eq('group_id', webStay.group_id);
      const { data: ev } = await supabase.from('booking_events').select('kind, from_value, to_value, actor_kind, actor_user').eq('tenant_id', probe.id).eq('group_id', webStay.group_id).order('id');
      const again = await admin.rpc('review_payment', reviewArgs());
      const tail = (ev ?? []).slice(-2);
      check(
        !done.error && done.data?.confirmed === true && done.data.payment?.status === 'partially_paid'
          && pay?.status === 'verified' && pay.verified_amount === 30000 && pay.reviewed_by === adminUser.user.id && pay.account_checked
          && rows?.every((r) => r.status === 'confirmed' && r.decision_note === 'Payment verified')
          && tail[0]?.to_value === 'payment:verified' && tail[1]?.to_value === 'confirmed' && tail.every((e) => e.actor_kind === 'staff' && e.actor_user === adminUser.user.id)
          && again.error?.code === '55000',
        'manage: verify-and-confirm verifies with the admin\'s id and confirms the stay in one call (two events, by that admin); a second review is 55000',
        `${done.error?.message ?? JSON.stringify(done.data)} · ${JSON.stringify(pay)} · rows ${rows?.map((r) => r.status).join(',')} · events ${tail.map((e) => e.to_value).join(',')} · again ${again.error?.code}`,
      );
    }

    // 142. § 9 q3: a TRACKED pending stay with nothing verified cannot be
    //      confirmed by staff without a note (23514); with one it can. A
    //      stay that is not tracked confirmed without a note in 129 already.
    {
      const { data: rows2, error: e2 } = await supabase.rpc('request_booking', {
        p_tenant_id: probe.id, p_slot_id: slotRow.id, p_unit_ids: [unit.B], p_guests: [1], p_check_in: '2027-04-26', p_nights: 1,
        p_name: 'Unpaid Probe', p_phone: '0918 333 4444', p_email: 'unpaid.probe@example.com', p_notes: null,
      });
      if (e2) throw new Error(`request_booking 2: ${e2.message}`);
      const { data: s2 } = await supabase.from('bookings').select('group_id').eq('tenant_id', probe.id).eq('reference', rows2[0].reference).limit(1).single();
      const bare = await staff.from('bookings').update({ status: 'confirmed' }).eq('tenant_id', probe.id).eq('group_id', s2.group_id).select('id');
      const noted = await staff.from('bookings').update({ status: 'confirmed', decision_note: 'Paid in cash at the front desk' }).eq('tenant_id', probe.id).eq('group_id', s2.group_id).select('id');
      check(
        bare.error?.code === '23514' && /No payment has been verified/.test(bare.error.message) && !noted.error && noted.data.length === 1,
        'manage: confirming a tracked stay with nothing verified needs a note (23514 without, done with "Paid in cash")',
        `bare ${bare.error?.code ?? 'CONFIRMED'} · noted ${noted.error?.message ?? noted.data.length}`,
      );
    }

    // 143. A refund: more than received is 22023; 100.00 of 300.00 is
    //      recorded, and the stay's received drops to 200.00.
    {
      const tooMuch = await admin.rpc('record_refund', { p_tenant_id: probe.id, p_group_id: webStay.group_id, p_amount: 30001, p_method: 'GCash', p_note: 'probe' });
      const ok = await admin.rpc('record_refund', { p_tenant_id: probe.id, p_group_id: webStay.group_id, p_amount: 10000, p_method: 'GCash', p_note: 'probe: partial refund' });
      const money = await admin.rpc('stay_payment', { p_tenant_id: probe.id, p_group_id: webStay.group_id });
      check(
        tooMuch.error?.code === '22023' && !ok.error && money.data?.received === 20000 && money.data.status === 'partially_paid',
        'manage: a refund over what was received is 22023; 100.00 refunded leaves 200.00 received',
        `too much ${tooMuch.error?.code} · ok ${ok.error?.message ?? ok.data} · ${JSON.stringify(money.data)}`,
      );
    }

    // 144. Settings: the admin's write touches the `payments` key only (the
    //      timezone stays); a bad shape is 23514; null turns payments off.
    {
      const next = { methods: [{ kind: 'bank', label: 'BDO', account_number: '0000-1111' }], fee: { kind: 'full' } };
      const saved = await admin.rpc('set_payment_settings', { p_tenant_id: probe.id, p_payments: next });
      const { data: cfg } = await supabase.from('tenant_applications').select('config').eq('tenant_id', probe.id).eq('application_key', 'bookings').single();
      const bad = await admin.rpc('set_payment_settings', { p_tenant_id: probe.id, p_payments: { methods: [], fee: { kind: 'full' } } });
      const off = await admin.rpc('set_payment_settings', { p_tenant_id: probe.id, p_payments: null });
      const { data: cfg2 } = await supabase.from('tenant_applications').select('config').eq('tenant_id', probe.id).eq('application_key', 'bookings').single();
      check(
        !saved.error && saved.data?.methods?.[0]?.label === 'BDO' && cfg?.config?.timezone === 'Asia/Manila' && cfg.config.booking_type === 'per_room'
          && bad.error?.code === '23514' && !off.error && cfg2?.config && !('payments' in cfg2.config) && cfg2.config.timezone === 'Asia/Manila',
        'manage: set_payment_settings writes the payments key alone; a bad shape is 23514; null turns payments off',
        `saved ${saved.error?.message ?? saved.data?.methods?.[0]?.label} · tz ${cfg?.config?.timezone} · bad ${bad.error?.code} · off ${off.error?.message ?? ('payments' in (cfg2?.config ?? {}) ? 'STILL ON' : 'off')}`,
      );
    }

    // 145–150 are manage-booking Phase 5: deadlines and holds
    // (schema-holds.sql). Fresh Mondays in May 2027, so nothing above is met.
    const baseConfig = { timezone: 'Asia/Manila', booking_type: 'per_room' };
    const setPay = async (hold) => {
      const { error } = await supabase.from('tenant_applications')
        .update({ config: { ...baseConfig, payments: { methods: [{ kind: 'gcash', label: 'GCash' }], fee: { kind: 'full' }, pay_within_hours: 24, review_within_hours: 24, hold } } })
        .eq('tenant_id', probe.id).eq('application_key', 'bookings');
      if (error) throw new Error(`settings ${hold}: ${error.message}`);
    };
    let contactN = 0;
    const requestStay = async (u, day) => {
      contactN++;
      const who = { email: `hold.probe.${contactN}@example.com`, phone: `0919${String(10000000 + contactN).slice(1)}` };
      const r = await supabase.rpc('request_booking', {
        p_tenant_id: probe.id, p_slot_id: slotRow.id, p_unit_ids: [unit[u]], p_guests: [1], p_check_in: day, p_nights: 1,
        p_name: 'Hold Probe', p_phone: who.phone, p_email: who.email, p_notes: null,
      });
      if (r.error) return { error: r.error };
      const { data: g } = await supabase.from('bookings').select('group_id').eq('tenant_id', probe.id).eq('reference', r.data[0].reference).limit(1).single();
      return { ref: r.data[0].reference, group: g.group_id, ...who };
    };
    const rowsOf = async (group) => (await supabase.from('bookings').select('status, held, held_until').eq('tenant_id', probe.id).eq('group_id', group)).data ?? [];
    const slotState = async (u, day) => {
      const { data } = await chat.rpc('check_room_availability', { p_tenant_id: probe.id, p_from: day, p_to: day, p_slot: null, p_unit: u, p_guests: null });
      return data?.[0]?.status;
    };
    const proofFor = async (stay) => chat.rpc('submit_payment', {
      p_tenant_id: probe.id, p_reference: stay.ref, p_contact: stay.email, p_proof_path: await uploadProof(), p_method: 'GCash',
      p_claimed_amount: 100000, p_paid_on: PAID_TODAY, p_payer_reference: null, p_idempotency_key: randomUUID(),
    });

    // 145. hold "none" (today's rule, D-070): two requests share a night and
    //      the night stays open.
    {
      await setPay('none');
      const r1 = await requestStay('A', '2027-05-03');
      const r2 = await requestStay('A', '2027-05-03');
      const state = await slotState('A', '2027-05-03');
      const held = [...(await rowsOf(r1.group)), ...(await rowsOf(r2.group))].some((r) => r.held);
      check(
        !r1.error && !r2.error && state === 'open' && !held,
        'manage: with hold "none", two requests share a night, nothing is held, the night is open (D-070 stands)',
        `r1 ${r1.error?.message ?? r1.ref} · r2 ${r2.error?.message ?? r2.ref} · ${state} · held ${held}`,
      );
    }

    // 146. on_request: a web stay holds from birth until pay_by; the night
    //      reads taken; a second request is refused; a staff pending insert
    //      is refused in the hold's own words; the guest sees heldUntil.
    let held1 = null;
    {
      await setPay('on_request');
      held1 = await requestStay('A', '2027-05-10');
      const rows = await rowsOf(held1.group);
      const { data: s } = await supabase.from('stays').select('pay_by').eq('tenant_id', probe.id).eq('group_id', held1.group).single();
      const state = await slotState('A', '2027-05-10');
      const second = await requestStay('A', '2027-05-10');
      const staffInsert = await staff.from('bookings').insert({ tenant_id: probe.id, unit_id: unit.A, slot_id: slotRow.id, booked_date: '2027-05-10', guest_name: 'Walk-in', guest_count: 1 }).select('id');
      const guest = (await lookup(held1.ref, held1.email)).data;
      check(
        rows.every((r) => r.held && r.held_until === s?.pay_by) && state === 'taken' && second.error?.code === '23P01'
          && staffInsert.error?.code === '23P01' && /held for another guest/.test(staffInsert.error.message) && guest?.held_until,
        'manage: on_request holds a web stay until pay_by; the night is taken; a second request and a staff booking are refused (the hold\'s words)',
        `rows ${JSON.stringify(rows)} pay_by ${s?.pay_by} · ${state} · second ${second.error?.code} · staff ${staffInsert.error?.code} "${staffInsert.error?.message}" · guest held_until ${guest?.held_until}`,
      );
    }

    // 147. A lapsed hold blocks nothing, with no job: the read says open at
    //      once, and the next insert releases it and lands.
    {
      await supabase.from('bookings').update({ held_until: new Date(Date.now() - 60000).toISOString() }).eq('tenant_id', probe.id).eq('group_id', held1.group);
      const state = await slotState('A', '2027-05-10');
      const next = await requestStay('A', '2027-05-10');
      const old = await rowsOf(held1.group);
      check(
        state === 'open' && !next.error && old.every((r) => !r.held && r.status === 'pending'),
        'manage: a lapsed hold reads open at once and is released by the next insert, which lands (no job needed)',
        `${state} · next ${next.error?.message ?? next.ref} · old ${JSON.stringify(old)}`,
      );
      held1 = next.error ? held1 : next;
    }

    // 148. on_proof: no hold at birth; a proof holds until review_by; a
    //      rejection releases it.
    {
      await setPay('on_proof');
      const r = await requestStay('B', '2027-05-17');
      const before = await rowsOf(r.group);
      const sent = await proofFor(r);
      const during = await rowsOf(r.group);
      const { data: s } = await supabase.from('stays').select('review_by').eq('tenant_id', probe.id).eq('group_id', r.group).single();
      const rejected = await admin.rpc('review_payment', { p_tenant_id: probe.id, p_payment_id: sent.data, p_action: 'reject', p_amount: null, p_account_checked: false, p_note: 'probe: blurry', p_confirm: false });
      const after = await rowsOf(r.group);
      check(
        before.every((x) => !x.held) && !sent.error && during.every((x) => x.held && x.held_until === s?.review_by) && !rejected.error && after.every((x) => !x.held),
        'manage: on_proof holds nothing at birth, holds from the proof until review_by, and a rejection releases it',
        `before ${JSON.stringify(before)} · sent ${sent.error?.message ?? sent.data} · during ${JSON.stringify(during)} · after ${JSON.stringify(after)}`,
      );
    }

    // 149. Expiry: past pay_by with nothing sent, the guest reads "expired"
    //      before any sweep and cannot pay; the sweep writes it as the system,
    //      once. A stay whose proof came BEFORE pay_by is left alone.
    {
      const late = await requestStay('B', '2027-05-24');
      const inTime = await requestStay('B', '2027-05-31');
      const proof = await proofFor(inTime);
      const past = new Date(Date.now() - 60000).toISOString();
      await supabase.from('stays').update({ pay_by: past }).eq('tenant_id', probe.id).in('group_id', [late.group, inTime.group]);
      // the proof must count as sent BEFORE pay_by
      await supabase.from('payments').update({ created_at: new Date(Date.now() - 120000).toISOString() }).eq('id', proof.data);
      const guest = (await lookup(late.ref, late.email)).data;
      const pay = await chat.rpc('submit_payment', {
        p_tenant_id: probe.id, p_reference: late.ref, p_contact: late.email, p_proof_path: await uploadProof(), p_method: 'GCash',
        p_claimed_amount: 100, p_paid_on: PAID_TODAY, p_payer_reference: null, p_idempotency_key: randomUUID(),
      });
      const swept = await staff.rpc('expire_due_stays', { p_tenant_id: probe.id });
      const again = await staff.rpc('expire_due_stays', { p_tenant_id: probe.id });
      const lateRows = await rowsOf(late.group);
      const inTimeRows = await rowsOf(inTime.group);
      const { data: ev } = await supabase.from('booking_events').select('actor_kind, to_value, note').eq('tenant_id', probe.id).eq('group_id', late.group).order('id', { ascending: false }).limit(1).single();
      check(
        guest?.status === 'expired' && pay.error?.code === '55000' && /time to pay/.test(pay.error.message)
          && swept.data >= 1 && again.data === 0 && lateRows.every((r) => r.status === 'expired')
          && inTimeRows.every((r) => r.status === 'pending') && ev?.actor_kind === 'system' && ev.to_value === 'expired',
        'manage: a due stay reads expired before the sweep and takes no proof; the sweep expires it once, as the system; a proof sent in time keeps its stay',
        `guest ${guest?.status} · pay ${pay.error?.code} · swept ${swept.error?.message ?? swept.data} again ${again.data} · late ${lateRows.map((r) => r.status)} · in time ${inTimeRows.map((r) => r.status)} · ${JSON.stringify(ev)}`,
      );
    }

    // 150. Leaving pending drops the hold: confirming the held stay (with a
    //      note) leaves it confirmed and not held; cancelling another frees it.
    {
      await setPay('on_request');
      const r = await requestStay('B', '2027-06-07');
      const heldBefore = (await rowsOf(r.group)).every((x) => x.held);
      const confirm = await staff.from('bookings').update({ status: 'confirmed', decision_note: 'probe: paid at the desk' }).eq('tenant_id', probe.id).eq('group_id', r.group).select('id');
      const after = await rowsOf(r.group);
      const other = await requestStay('A', '2027-06-07');
      const cancel = await staff.from('bookings').update({ status: 'cancelled', decision_note: 'probe' }).eq('tenant_id', probe.id).eq('group_id', other.group).select('id');
      const freed = await rowsOf(other.group);
      check(
        heldBefore && !confirm.error && after.every((x) => x.status === 'confirmed' && !x.held && x.held_until === null)
          && !cancel.error && freed.every((x) => x.status === 'cancelled' && !x.held),
        'manage: confirming a held stay keeps it confirmed and drops the flag; cancelling one frees it',
        `held ${heldBefore} · ${confirm.error?.message ?? JSON.stringify(after)} · cancel ${cancel.error?.message ?? JSON.stringify(freed)}`,
      );
    }

    // 151–156 are manage-booking Phase 6: cancel and reschedule requests.
    // Policy: 7+ days ahead refunds 100 %, 2–6 days 50 %; date changes until
    // 3 days before. A paid, confirmed web stay on Monday 2027-07-05.
    {
      const { error } = await supabase.from('tenant_applications')
        .update({ config: { ...baseConfig, payments: { methods: [{ kind: 'gcash', label: 'GCash' }], fee: { kind: 'full' }, cancellation: [{ days_before: 7, refund_percent: 100 }, { days_before: 2, refund_percent: 50 }], reschedule_until_days_before: 3 } } })
        .eq('tenant_id', probe.id).eq('application_key', 'bookings');
      if (error) throw new Error(`settings phase 6: ${error.message}`);
    }
    const moving = await requestStay('A', '2027-07-05');
    {
      const sent = await proofFor(moving);
      const done = await admin.rpc('review_payment', { p_tenant_id: probe.id, p_payment_id: sent.data, p_action: 'verify', p_amount: 100000, p_account_checked: true, p_note: null, p_confirm: true });
      if (sent.error || done.error || !done.data?.confirmed) throw new Error(`pay and confirm: ${sent.error?.message ?? done.error?.message ?? JSON.stringify(done.data)}`);
    }
    const change = (over) => chat.rpc('request_change', { p_tenant_id: probe.id, p_reference: moving.ref, p_contact: moving.email, p_kind: 'cancel', p_new_check_in: null, p_reason: null, p_dry_run: false, ...over });
    const openChanges = async () => (await supabase.from('change_requests').select('id, kind, status').eq('tenant_id', probe.id).eq('group_id', moving.group).eq('status', 'pending')).data ?? [];

    // 151. The terms today: far ahead, so 100 % of the 1,000.00 received,
    //      and a date change is allowed; the guest sees them.
    {
      const guest = (await lookup(moving.ref, moving.email)).data;
      const t = guest?.change;
      check(
        t?.refund_percent === 100 && t.refund_due === 100000 && t.can_cancel === true && t.can_reschedule === true && t.reschedule_until_days_before === 3 && t.days_before > 7,
        'manage: change_terms gives today\'s refund (100 % of 1,000.00 received) and allows a date change; the guest sees them',
        JSON.stringify(t),
      );
    }

    // 152. A dry run stores nothing; a real cancel request is stored once; a
    //      second request is 55000; withdraw clears it; a chat token reads none.
    {
      const dry = await change({ p_dry_run: true });
      const before = (await openChanges()).length;
      const real = await change({ p_reason: 'probe: plans changed' });
      const second = await change({ p_kind: 'reschedule', p_new_check_in: '2027-07-12' });
      const chatRead = await chat.from('change_requests').select('id');
      const staffRead = await staff.from('change_requests').select('id');
      const withdrawn = await chat.rpc('withdraw_change', { p_tenant_id: probe.id, p_reference: moving.ref, p_contact: moving.email });
      const after = (await openChanges()).length;
      check(
        !dry.error && dry.data?.refund_due === 100000 && before === 0 && !real.error && real.data?.id && second.error?.code === '55000'
          && (chatRead.data ?? []).length === 0 && staffRead.data?.length >= 1 && withdrawn.data === true && after === 0,
        'manage: a dry run quotes and stores nothing; one open request at a time (55000); withdraw clears it; a chat token reads no requests',
        `dry ${dry.error?.message ?? dry.data?.refund_due} · before ${before} · real ${real.error?.message ?? real.data?.id} · second ${second.error?.code} · chat ${(chatRead.data ?? []).length} staff ${staffRead.data?.length} · withdrawn ${withdrawn.data} · after ${after}`,
      );
    }

    // 153. Reschedule quotes: another Monday is the same price; a Saturday
    //      is the weekend rate (+500.00); a night confirmed for someone else
    //      is refused in words.
    {
      const { error: blockError } = await supabase.from('bookings').insert({ tenant_id: probe.id, unit_id: unit.A, slot_id: slotRow.id, booked_date: '2027-07-19', guest_name: 'Blocker', guest_count: 1, status: 'confirmed' });
      if (blockError) throw new Error(`blocker: ${blockError.message}`);
      const monday = await change({ p_kind: 'reschedule', p_new_check_in: '2027-07-12', p_dry_run: true });
      const saturday = await change({ p_kind: 'reschedule', p_new_check_in: '2027-07-10', p_dry_run: true });
      const taken = await change({ p_kind: 'reschedule', p_new_check_in: '2027-07-19', p_dry_run: true });
      check(
        monday.data?.quoted_price === 100000 && monday.data.quoted_difference === 0 && saturday.data?.quoted_price === 150000 && saturday.data.quoted_difference === 50000
          && taken.error?.code === '55000' && /not available/.test(taken.error.message),
        'manage: a reschedule is quoted by unit_quote() (Monday the same, Saturday +500.00); a night someone else holds is refused',
        `mon ${JSON.stringify(monday.data)} · sat ${JSON.stringify(saturday.data)} · taken ${taken.error?.code} "${taken.error?.message}"`,
      );
    }

    // 154. Deciding: staff 42501; reject without a note 22023; the admin
    //      approves the move to Saturday: old nights cancelled, new ones
    //      confirmed in the SAME stay, the balance 500.00 owed.
    {
      // 154b's setup (D-161): the stay has a free child before it moves.
      const freed = await supabase.from('bookings').update({ free_guests: 1 }).eq('tenant_id', probe.id).eq('group_id', moving.group).in('status', ['pending', 'confirmed']).select('id');
      if (freed.error || !freed.data?.length) throw new Error(`free child: ${freed.error?.message ?? '0 rows'}`);
      const req = await change({ p_kind: 'reschedule', p_new_check_in: '2027-07-10', p_reason: 'probe: weekend instead' });
      const staffTry = await staff.rpc('decide_change', { p_tenant_id: probe.id, p_id: req.data?.id, p_action: 'approve', p_note: null });
      const noNote = await admin.rpc('decide_change', { p_tenant_id: probe.id, p_id: req.data?.id, p_action: 'reject', p_note: ' ' });
      const ok = await admin.rpc('decide_change', { p_tenant_id: probe.id, p_id: req.data?.id, p_action: 'approve', p_note: null });
      const rows = (await supabase.from('bookings').select('booked_date, status, reference, decision_note, free_guests, promo_id').eq('tenant_id', probe.id).eq('group_id', moving.group).order('id')).data ?? [];
      const money = ok.data?.payment;
      const guest = (await lookup(moving.ref, moving.email)).data;
      check(
        staffTry.error?.code === '42501' && noNote.error?.code === '22023' && !ok.error && ok.data?.status === 'approved'
          && rows.some((r) => r.booked_date === '2027-07-05' && r.status === 'cancelled' && /Rescheduled to 2027-07-10/.test(r.decision_note))
          && rows.some((r) => r.booked_date === '2027-07-10' && r.status === 'confirmed' && r.reference === moving.ref)
          && money?.price === 150000 && money.received === 100000 && money.outstanding === 50000
          && guest?.check_in === '2027-07-10' && guest.status === 'confirmed',
        'manage: staff cannot decide (42501); a reject needs a note; approving moves the stay in one go (same reference), 500.00 now owed',
        `staff ${staffTry.error?.code} · no note ${noNote.error?.code} · ${ok.error?.message ?? ok.data?.status} · rows ${rows.map((r) => `${r.booked_date}:${r.status}`).join(',')} · ${JSON.stringify(money)} · guest ${guest?.check_in}/${guest?.status}`,
      );

      // 154b. D-161 (audit B-3): the moved nights keep the stay's free child.
      //       Before schema-reschedule-free-guests.sql the insert named no
      //       free_guests and the column's default, 0, took the child away.
      //       The promo is NOT carried (D-108), and the price above (1,500.00
      //       on the weekend) is the paying guests' alone (D-147).
      const moved = rows.filter((r) => r.booked_date === '2027-07-10' && r.status === 'confirmed');
      check(
        moved.length >= 1 && moved.every((r) => r.free_guests === 1 && r.promo_id === null),
        'manage: an approved reschedule keeps the free child of the stay on every moved night (D-161), and carries no promo (D-108)',
        `moved ${moved.map((r) => `${r.booked_date}:free ${r.free_guests}:promo ${r.promo_id}`).join(',') || 'none'}`,
      );
    }

    // 155. A night taken between the request and the approval: the approval
    //      is 23P01 and NOTHING changes (the request still pending, the stay
    //      still on its dates).
    {
      const req = await change({ p_kind: 'reschedule', p_new_check_in: '2027-07-26' });
      await supabase.from('bookings').insert({ tenant_id: probe.id, unit_id: unit.A, slot_id: slotRow.id, booked_date: '2027-07-26', guest_name: 'Late blocker', guest_count: 1, status: 'confirmed' });
      const clash = await admin.rpc('decide_change', { p_tenant_id: probe.id, p_id: req.data?.id, p_action: 'approve', p_note: null });
      const still = await openChanges();
      const live = (await supabase.from('bookings').select('booked_date').eq('tenant_id', probe.id).eq('group_id', moving.group).eq('status', 'confirmed')).data ?? [];
      check(
        !req.error && clash.error?.code === '23P01' && still.length === 1 && live.length === 1 && live[0].booked_date === '2027-07-10',
        'manage: a night taken before the approval makes it 23P01, and nothing changes (request pending, stay on its dates)',
        `req ${req.error?.message ?? req.data?.id} · clash ${clash.error?.code} · open ${still.length} · live ${live.map((r) => r.booked_date)}`,
      );
      await chat.rpc('withdraw_change', { p_tenant_id: probe.id, p_reference: moving.ref, p_contact: moving.email });
    }

    // 156. Approving a cancel: the stay cancelled, the refund due kept on the
    //      request for staff to pay and record; the log says who asked and who
    //      decided.
    {
      const req = await change({ p_reason: 'probe: cannot come' });
      const ok = await admin.rpc('decide_change', { p_tenant_id: probe.id, p_id: req.data?.id, p_action: 'approve', p_note: null });
      const rows = (await supabase.from('bookings').select('status').eq('tenant_id', probe.id).eq('group_id', moving.group).in('status', ['pending', 'confirmed'])).data ?? [];
      const { data: r } = await supabase.from('change_requests').select('status, refund_due, decided_by').eq('id', req.data?.id).single();
      const { data: ev } = await supabase.from('booking_events').select('kind, to_value, actor_kind').eq('tenant_id', probe.id).eq('group_id', moving.group).eq('change_request_id', req.data?.id).order('id');
      check(
        !ok.error && rows.length === 0 && r?.status === 'approved' && r.refund_due === 100000 && r.decided_by === adminUser.user.id
          && ev?.[0]?.to_value === 'cancel:pending' && ev[0].actor_kind === 'guest' && ev.at(-1)?.to_value === 'cancel:approved' && ev.at(-1)?.actor_kind === 'staff',
        'manage: approving a cancel cancels the stay and keeps the refund due (1,000.00) on the request; the log has the guest asking and the admin deciding',
        `${ok.error?.message ?? 'ok'} · live rows ${rows.length} · ${JSON.stringify(r)} · events ${(ev ?? []).map((e) => `${e.to_value}/${e.actor_kind}`).join(',')}`,
      );
    }

    // 157–158 are manage-booking Phase 8.
    // 157. manage_attention(): staff read the two counts and they equal the
    //      truth (counted here by the service client); a chat token and
    //      another tenant's id are refused.
    {
      const counts = await staff.rpc('manage_attention', { p_tenant_id: probe.id });
      const { count: proofs } = await supabase.from('payments').select('id', { count: 'exact', head: true }).eq('tenant_id', probe.id).eq('kind', 'payment').eq('status', 'submitted');
      const { count: changes } = await supabase.from('change_requests').select('id', { count: 'exact', head: true }).eq('tenant_id', probe.id).eq('status', 'pending');
      const chatTry = await chat.rpc('manage_attention', { p_tenant_id: probe.id });
      const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();
      const foreign = await staff.rpc('manage_attention', { p_tenant_id: villaRow?.id ?? -1 });
      check(
        !counts.error && counts.data?.proofsToVerify === proofs && counts.data.changeRequests === changes && proofs > 0
          && chatTry.error?.code === '42501' && foreign.error?.code === '42501',
        "manage: the dashboard's proofs-to-verify and change-requests counts equal the truth; a chat token and another tenant are refused",
        `${JSON.stringify(counts.data)} · truth ${proofs}/${changes} · chat ${chatTry.error?.code ?? 'ANSWERED'} · foreign ${foreign.error?.code ?? 'ANSWERED'}`,
      );
    }

    // 158. Retention (§ 9 q7): a proof's path may be cleared only with the
    //      moment it was removed; the row itself stays.
    {
      const { data: one } = await supabase.from('payments').select('id').eq('tenant_id', probe.id).eq('kind', 'payment').not('proof_path', 'is', null).limit(1).single();
      const bare = await supabase.from('payments').update({ proof_path: null }).eq('id', one.id);
      const kept = await supabase.from('payments').update({ proof_path: null, proof_removed_at: new Date().toISOString() }).eq('id', one.id).select('id, claimed_amount, proof_path');
      check(
        bare.error?.code === '23514' && !kept.error && kept.data?.length === 1 && kept.data[0].proof_path === null && kept.data[0].claimed_amount > 0,
        'manage: a proof path is cleared only with proof_removed_at (23514 without); the payment row stays',
        `bare ${bare.error?.code ?? 'CLEARED'} · kept ${kept.error?.message ?? JSON.stringify(kept.data)}`,
      );
    }

    // 159–161 are schema-stay-outcome.sql: what the guest reads when a stay
    // can no longer go ahead, and the refusal that matches it. Fresh Mondays
    // in August 2027.
    // 159. A pending stay whose dates are taken since: by a confirmed stay,
    //      and by another guest's live hold. guest_stay() says so in words,
    //      and its proof is refused (55000, the same words); no payment row.
    {
      await setPay('none');
      const r = await requestStay('A', '2027-08-02');
      const before = (await lookup(r.ref, r.email)).data;
      const { error: blockError } = await supabase.from('bookings').insert({ tenant_id: probe.id, unit_id: unit.A, slot_id: slotRow.id, booked_date: '2027-08-02', guest_name: 'Confirmed elsewhere', guest_count: 1, status: 'confirmed' });
      const after = (await lookup(r.ref, r.email)).data;
      const proof = await proofFor(r);
      const { count: paid } = await supabase.from('payments').select('id', { count: 'exact', head: true }).eq('tenant_id', probe.id).eq('group_id', r.group);
      // A hold: an unheld request, then a second guest's request under on_request holds the night.
      const unheld = await requestStay('B', '2027-08-09');
      await setPay('on_request');
      const holder = await requestStay('B', '2027-08-09');
      const heldOut = (await lookup(unheld.ref, unheld.email)).data;
      const holderSees = (await lookup(holder.ref, holder.email)).data;
      await setPay('none');
      check(
        before?.taken === null && !blockError
          && after?.status === 'pending' && /^A is no longer free on Mon, 2 Aug 2027: another booking was confirmed for it\.$/.test(after?.taken ?? '')
          && proof.error?.code === '55000' && /no longer free.*takes no payment/.test(proof.error.message) && paid === 0
          && !holder.error && /held for another guest/.test(heldOut?.taken ?? '') && holderSees?.taken === null,
        "manage: a pending stay whose dates were confirmed for another reads 'taken' in words and its proof is refused (55000, no row); another guest's live hold reads 'held for another guest'; the holder itself is not taken",
        `before ${before?.taken} · block ${blockError?.message ?? 'ok'} · after ${after?.status} "${after?.taken}" · proof ${proof.error?.code} "${proof.error?.message}" · rows ${paid} · hold ${holder.error?.message ?? 'ok'} "${heldOut?.taken}" · holder ${holderSees?.taken}`,
      );
    }

    // 160. Declined is cancelled before it was ever confirmed; the note is
    //      the guest's to read. A stay confirmed and then cancelled is not
    //      declined, and a live stay has no note.
    {
      const d = await requestStay('A', '2027-08-16');
      const live = (await lookup(d.ref, d.email)).data;
      const decline = await staff.from('bookings').update({ status: 'cancelled', decision_note: 'probe: fully booked' }).eq('tenant_id', probe.id).eq('group_id', d.group).select('id');
      const declined = (await lookup(d.ref, d.email)).data;
      const c = await requestStay('B', '2027-08-16');
      const confirm = await staff.from('bookings').update({ status: 'confirmed', decision_note: 'probe: paid at the desk' }).eq('tenant_id', probe.id).eq('group_id', c.group).select('id');
      const cancel = await staff.from('bookings').update({ status: 'cancelled', decision_note: 'probe: guest asked' }).eq('tenant_id', probe.id).eq('group_id', c.group).select('id');
      const cancelled = (await lookup(c.ref, c.email)).data;
      check(
        live?.decision_note === null && live.declined === false
          && !decline.error && declined?.status === 'cancelled' && declined.declined === true && declined.decision_note === 'probe: fully booked'
          && !confirm.error && !cancel.error && cancelled?.status === 'cancelled' && cancelled.declined === false && cancelled.decision_note === 'probe: guest asked',
        'manage: a request cancelled before confirmation reads declined with its reason; one confirmed then cancelled reads cancelled with its reason; a live stay has none',
        `live ${live?.decision_note}/${live?.declined} · declined ${decline.error?.message ?? `${declined?.status}/${declined?.declined}/"${declined?.decision_note}"`} · cancelled ${confirm.error?.message ?? cancel.error?.message ?? `${cancelled?.status}/${cancelled?.declined}/"${cancelled?.decision_note}"`}`,
      );
    }

    // 161. Past its payment deadline, a stay reads expired with "Not paid in
    //      time" before any sweep writes the word, and it is not "taken".
    {
      const e = await requestStay('A', '2027-08-23');
      const { error: dueError } = await supabase.from('stays').update({ pay_by: new Date(Date.now() - 60_000).toISOString() }).eq('tenant_id', probe.id).eq('group_id', e.group);
      const due = (await lookup(e.ref, e.email)).data;
      const proof = await proofFor(e);
      check(
        !dueError && due?.status === 'expired' && due.decision_note === 'Not paid in time' && due.taken === null && due.declined === false
          && proof.error?.code === '55000',
        "manage: a stay past pay_by reads expired with 'Not paid in time', is neither taken nor declined, and takes no proof (55000)",
        `${dueError?.message ?? 'ok'} · ${due?.status} "${due?.decision_note}" taken ${due?.taken} declined ${due?.declined} · proof ${proof.error?.code}`,
      );
    }

    // 162–164 are schema-walk-in.sql (D-111): a staff stay can say the guest
    // walked in, and the label is the STAY's.
    //
    // 162. A staff token inserts two nights with walk_in in one statement:
    //      both rows say it and their stay says it; a staff stay without it
    //      does not (the positive and negative twins, trap 12).
    const walkGroup = randomUUID();
    {
      const row = (day, group, walkIn) => ({
        tenant_id: probe.id, unit_id: unit.B, slot_id: slotRow.id, booked_date: day, status: 'pending', guest_count: 1,
        guest_name: 'Walk Probe', guest_phone: '09170000162', guest_email: 'walk.probe@example.com', group_id: group, walk_in: walkIn,
      });
      const plainGroup = randomUUID();
      const walked = await staff.from('bookings').insert([row('2027-08-30', walkGroup, true), row('2027-08-31', walkGroup, true)]).select('walk_in');
      const plain = await staff.from('bookings').insert([row('2027-09-06', plainGroup, false)]).select('walk_in');
      const { data: stays } = await supabase.from('stays').select('group_id, walk_in').eq('tenant_id', probe.id).in('group_id', [walkGroup, plainGroup]);
      const of = (g) => stays?.find((s) => s.group_id === g)?.walk_in;
      check(
        !walked.error && walked.data.length === 2 && walked.data.every((r) => r.walk_in === true) && of(walkGroup) === true
          && !plain.error && plain.data[0]?.walk_in === false && of(plainGroup) === false,
        'walk in: a staff stay inserted with walk_in marks both rows and its stay; one without it stays unmarked',
        `walked ${walked.error?.message ?? walked.data.map((r) => r.walk_in).join(',')} stay ${of(walkGroup)} · plain ${plain.error?.message ?? plain.data[0]?.walk_in} stay ${of(plainGroup)}`,
      );
    }

    // 163. A later row in a walk-in stay WITHOUT the flag (what a reschedule
    //      inserts, decide_change() copying no walk_in) leaves the stay's
    //      label alone: the trigger only ever sets it.
    {
      const later = await staff.from('bookings').insert([{
        tenant_id: probe.id, unit_id: unit.B, slot_id: slotRow.id, booked_date: '2027-09-01', status: 'pending', guest_count: 1,
        guest_name: 'Walk Probe', guest_phone: '09170000162', guest_email: 'walk.probe@example.com', group_id: walkGroup, walk_in: false,
      }]).select('id');
      const { data: stay } = await supabase.from('stays').select('walk_in').eq('tenant_id', probe.id).eq('group_id', walkGroup).single();
      check(
        !later.error && later.data.length === 1 && stay?.walk_in === true,
        "walk in: a later row without the flag leaves the stay's label set",
        `${later.error?.message ?? `${later.data.length} row`} · stay ${stay?.walk_in}`,
      );
    }

    // 164. Only a staff row may say it (bookings_walk_in): a web request's
    //      row set to walk_in is 23514, even for service_role.
    {
      const w = await requestStay('A', '2027-09-13');
      const set = await supabase.from('bookings').update({ walk_in: true }).eq('tenant_id', probe.id).eq('group_id', w.group).select('id');
      check(
        !w.error && set.error?.code === '23514' && /bookings_walk_in/.test(set.error.message),
        'walk in: a web row cannot say walk_in (23514, bookings_walk_in)',
        `${w.error?.message ?? w.ref} · ${set.error ? `${set.error.code} ${set.error.message}` : `UPDATED ${set.data.length}`}`,
      );
    }

    // 165–167 are schema-staff-terms.sql (D-113): a staff stay born pending
    // while the tenant takes payments is tracked like a web one; a walk-in
    // is tracked with no deadline; one born confirmed (the tools' seeds) is
    // not tracked.
    {
      await setPay('none');
      const staffStay = async (day, walkIn, status = 'pending') => {
        const group = randomUUID();
        const r = await staff.from('bookings').insert([{
          tenant_id: probe.id, unit_id: unit.A, slot_id: slotRow.id, booked_date: day, status, guest_count: 1,
          guest_name: 'Terms Probe', guest_phone: '09170000165', guest_email: 'terms.probe@example.com', group_id: group, walk_in: walkIn,
        }]).select('price');
        const { data: s } = await supabase.from('stays').select('reference, required_amount, pay_by').eq('tenant_id', probe.id).eq('group_id', group).maybeSingle();
        return { error: r.error, price: r.data?.[0]?.price, ...s };
      };
      const hours = (iso) => (iso ? (Date.parse(iso) - Date.now()) / 3_600_000 : null);

      // 165. pending, not a walk-in: the amount and pay_by (24 h), and the
      //      guest's own read says so.
      const plain = await staffStay('2027-09-20', false);
      const seen = plain.reference ? (await lookup(plain.reference, 'terms.probe@example.com')).data : null;
      check(
        !plain.error && plain.price > 0 && plain.required_amount === plain.price && Math.abs(hours(plain.pay_by) - 24) < 0.1 /* the database's clock, not this machine's */
          && seen?.payment?.status === 'unpaid' && seen.pay_by !== null,
        'staff terms: a pending staff stay is tracked like a web one (the full price due, pay_by in 24 h, the guest sees unpaid and a deadline)',
        `${plain.error?.message ?? `price ${plain.price} required ${plain.required_amount} pay_by in ${hours(plain.pay_by)?.toFixed(2)} h`} · guest ${seen?.payment?.status} pay_by ${seen?.pay_by}`,
      );

      // 166. a walk-in: the amount, no deadline.
      const walk = await staffStay('2027-09-27', true);
      check(
        !walk.error && walk.required_amount === walk.price && walk.pay_by === null,
        'staff terms: a walk-in is tracked with no deadline (required set, pay_by null)',
        `${walk.error?.message ?? `required ${walk.required_amount} of ${walk.price} · pay_by ${walk.pay_by}`}`,
      );

      // 167. born confirmed (what the tools seed): not tracked.
      const seeded = await staffStay('2027-10-04', false, 'confirmed');
      check(
        !seeded.error && seeded.required_amount === null && seeded.pay_by === null,
        'staff terms: a staff stay born confirmed is not tracked',
        `${seeded.error?.message ?? `required ${seeded.required_amount} · pay_by ${seeded.pay_by}`}`,
      );
    }
  } catch (error) {
    check(false, 'manage: probe setup', error.message);
  } finally {
    if (probeProofs.length) {
      const { data: removed } = await supabase.storage.from('payment-proofs').remove(probeProofs);
      if ((removed?.length ?? 0) !== probeProofs.length) console.log(`WARN  removed ${removed?.length ?? 0} of ${probeProofs.length} probe proofs`);
    }
    const { error } = await supabase.from('tenants').delete().eq('id', probe.id);
    if (error) console.log(`WARN  could not delete the manage-probe tenant: ${error.message}`);
    for (const id of [userId, ...probeUsers].filter(Boolean)) {
      const { error: userError } = await supabase.auth.admin.deleteUser(id);
      if (userError) console.log(`WARN  could not delete a manage-probe user: ${userError.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 168–172: conversation_list() (plan/conversations.md Phase 1, D-115). A
// throwaway `conversations-probe` tenant with one staff member and four
// conversations whose place in the list is known by hand:
//
//   A  2 turns, 1 refusal, says "harbour lantern", last message 2 h ago   listed
//   B  1 turn, answered, last message 1 h ago                             listed, first
//   C  no messages (a failed first turn leaves one)                       never listed
//   D  1 turn, 60 days ago                                                only at 90 days
//
// Every refusal has its positive twin (trap 12): a chat token is refused and
// the staff token gets exactly A and B; another tenant's id is refused.
async function conversationChecks() {
  const { data: probe, error: probeError } = await supabase
    .from('tenants')
    .insert({ slug: 'conversations-probe', business_name: 'conversations probe', assistant_name: 'Probe' })
    .select('id')
    .single();
  if (probeError) {
    check(false, 'conversations: create the conversations-probe tenant', probeError.message);
    return;
  }
  let userId = null;
  try {
    const { data: user, error: userError } = await supabase.auth.admin.createUser({
      email: `conversations-probe-${Date.now()}@example.com`,
      password: randomBytes(24).toString('base64url'),
      email_confirm: true,
    });
    if (userError) throw new Error(`create user: ${userError.message}`);
    userId = user.user.id;
    const { error: memberError } = await supabase.from('memberships').insert({ user_id: userId, tenant_id: probe.id, role: 'staff' });
    if (memberError) throw new Error(`membership: ${memberError.message}`);

    const ago = (hours) => new Date(Date.now() - hours * 3600_000).toISOString();
    const conv = {};
    for (const name of ['A', 'B', 'C', 'D']) {
      const { data, error } = await supabase.from('conversations').insert({ tenant_id: probe.id }).select('id').single();
      if (error) throw new Error(`conversation ${name}: ${error.message}`);
      conv[name] = data.id;
    }
    const row = (name, role, content, hours) => ({ tenant_id: probe.id, conversation_id: conv[name], role, content, created_at: ago(hours) });
    const { error: seedError } = await supabase.from('messages').insert([
      row('A', 'user', 'Is the harbour lantern lit at night?', 3),
      row('A', 'assistant', "I don't know based on the documents I have.", 3),
      row('A', 'user', 'And on Sundays?', 2),
      row('A', 'assistant', 'Yes, every Sunday.', 2),
      row('B', 'user', 'What time is check-in?', 1),
      row('B', 'assistant', 'Check-in is at 2 PM.', 1),
      row('D', 'user', 'An old question', 60 * 24),
      row('D', 'assistant', 'An old answer.', 60 * 24),
    ]);
    if (seedError) throw new Error(`messages: ${seedError.message}`);

    const staff = asToken(staffToken(probe.id, userId));
    const list = (args) => staff.rpc('conversation_list', { p_tenant_id: probe.id, ...args });
    const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();

    // 168. A chat token is refused (42501), and so is another tenant's id on
    //      the staff token; the positive twin is 169.
    {
      const chatCall = await asToken(chatToken(probe.id)).rpc('conversation_list', { p_tenant_id: probe.id });
      const foreign = await staff.rpc('conversation_list', { p_tenant_id: villaRow?.id ?? -1 });
      check(
        chatCall.error?.code === '42501' && foreign.error?.code === '42501',
        'conversations: a chat token refused; another tenant\'s id refused on a staff token',
        `chat ${chatCall.error?.code ?? 'ANSWERED'} · foreign ${foreign.error?.code ?? 'ANSWERED'}`,
      );
    }

    // 169. The staff token gets exactly A and B, newest first, with the counts
    //      and first questions seeded: not C (empty), not D (60 days ago).
    {
      const { data, error } = await list({ p_days: 30 });
      const rows = data?.rows ?? [];
      const [b, a] = rows;
      check(
        !error && data.total === 2 && data.more === false && data.days === 30 && data.timezone === 'Asia/Manila'
          && rows.length === 2 && b?.id === conv.B && a?.id === conv.A
          && a.turns === 2 && a.refusals === 1 && a.firstQuestion === 'Is the harbour lantern lit at night?'
          && b.turns === 1 && b.refusals === 0,
        'conversations: the staff token lists exactly the two chats in the window, newest first, with their counts and first questions',
        error?.message ?? `total ${data.total} · ${rows.map((r) => `${Object.keys(conv).find((k) => conv[k] === r.id)} ${r.turns}/${r.refusals}`).join(', ')}`,
      );
    }

    // 170. Filters: a search finds the conversation that says it, in any
    //      message; `%` is a character, not a pattern; "only refused" is A.
    {
      const found = await list({ p_query: 'LANTERN' });
      const answer = await list({ p_query: 'every sunday' });
      const percent = await list({ p_query: '%' });
      const refused = await list({ p_refused: true });
      const ids = (r) => (r.data?.rows ?? []).map((x) => x.id).join(',');
      check(
        ids(found) === conv.A && ids(answer) === conv.A && percent.data?.total === 0 && ids(refused) === conv.A,
        'conversations: search matches any message case-insensitively, `%` is literal, and "only refused" keeps the chat with a refusal',
        `lantern ${found.data?.total} · sunday ${answer.data?.total} · % ${percent.data?.total} · refused ${refused.data?.total}`,
      );
    }

    // 171. The keyset: a page of one says there is more, the next page from
    //      its last row is the other chat, and nothing repeats.
    {
      const first = await list({ p_limit: 1 });
      const last = first.data?.rows?.[0];
      const second = await list({ p_limit: 1, p_before_at: last?.lastAt, p_before_id: last?.id });
      check(
        first.data?.more === true && first.data?.total === 2 && last?.id === conv.B
          && second.data?.more === false && second.data?.rows?.length === 1 && second.data.rows[0].id === conv.A,
        'conversations: keyset paging, a page of one then the next, no repeat',
        `page 1 ${first.data?.rows?.length} more ${first.data?.more} · page 2 ${second.data?.rows?.length} more ${second.data?.more}`,
      );
    }

    // 172. The window: 90 days brings D in; a days value outside 7/30/90 is 30.
    {
      const wide = await list({ p_days: 90 });
      const odd = await list({ p_days: 45 });
      check(
        wide.data?.total === 3 && wide.data?.days === 90 && odd.data?.total === 2 && odd.data?.days === 30,
        'conversations: 90 days lists the 60-day-old chat too; an unknown window is 30 days',
        `90 → ${wide.data?.total} · 45 → ${odd.data?.days} days, ${odd.data?.total}`,
      );
    }
  } catch (error) {
    check(false, 'conversations: probe setup', error.message);
  } finally {
    const { error } = await supabase.from('tenants').delete().eq('id', probe.id);
    if (error) console.log(`WARN  could not delete the conversations-probe tenant: ${error.message}`);
    if (userId) {
      const { error: userError } = await supabase.auth.admin.deleteUser(userId);
      if (userError) console.log(`WARN  could not delete the conversations-probe user: ${userError.message}`);
    }
  }
}

// 173–183 are notifications Phase 2 (plan/notifications.md § 3,
// schema-notifications.sql). A probe tenant with bookings and a payment
// policy, an owner and a staff member, each with one fake subscription (an
// FCM-shaped endpoint nobody will ever POST to here, and RFC 8291's device
// keys). Every event comes through a GUEST door on a chat token
// (request_booking, submit_payment, request_change): a service-key write is
// actor "system", which is not news (§ 2b.7). Each refusal has its twin.
// ---------------------------------------------------------------------------
// Guest email (plan/guest-email.md, D-181, schema-guest-email.sql): the
// outbox the events fill, ONE row per stay per transaction, and the
// notifier's claim that reads the address at send time. A throwaway
// `mail-probe` tenant, its user and its proof, all removed at the end.
async function guestMailChecks() {
  const { data: probe, error: probeError } = await supabase
    .from('tenants')
    .insert({ slug: 'mail-probe', business_name: 'Mail Probe', assistant_name: 'Probe' })
    .select('id')
    .single();
  if (probeError) {
    check(false, 'mail: create the mail-probe tenant', probeError.message);
    return;
  }
  const users = [];
  const proofs = [];
  try {
    const method = { kind: 'gcash', label: 'GCash', account_name: 'Probe', account_number: '0917 000 0000' };
    const app = await supabase.from('tenant_applications').insert({
      tenant_id: probe.id,
      application_key: 'bookings',
      config: { timezone: 'Asia/Manila', booking_type: 'per_room', payments: { methods: [method], fee: { kind: 'full' }, reschedule_until_days_before: 3 } },
    });
    if (app.error) throw new Error(`application: ${app.error.message}`);
    const { data: unit, error: unitError } = await supabase.from('units').insert({ tenant_id: probe.id, name: 'A', capacity: 2, sort_order: 1, active: true }).select('id').single();
    if (unitError) throw new Error(`unit: ${unitError.message}`);
    const { data: slot, error: slotError } = await supabase.from('slots').insert({ tenant_id: probe.id, name: 'Night', start_time: '14:00', duration: '22 hours', nightly: true }).select('id').single();
    if (slotError) throw new Error(`slot: ${slotError.message}`);
    const rates = await supabase.from('unit_rates').insert({ tenant_id: probe.id, unit_id: unit.id, slot_id: slot.id, weekday_price: 100000, weekend_price: 150000 });
    if (rates.error) throw new Error(`rates: ${rates.error.message}`);
    const { data: u, error: userError } = await supabase.auth.admin.createUser({ email: `mail-owner-${Date.now()}@example.com`, password: randomBytes(24).toString('base64url'), email_confirm: true });
    if (userError) throw new Error(`user: ${userError.message}`);
    users.push(u.user.id);
    const m = await supabase.from('memberships').insert({ user_id: u.user.id, tenant_id: probe.id, role: 'owner' });
    if (m.error) throw new Error(`membership: ${m.error.message}`);

    const owner = asToken(staffToken(probe.id, u.user.id));
    const chat = asToken(chatToken(probe.id));
    const drain = asToken(mintTenantToken({ tenantId: probe.id, notifier: true }));
    const outbox = async () => (await supabase.from('guest_mail_outbox').select('id, group_id, xact, kind, sent_at, claimed_at').eq('tenant_id', probe.id).order('id')).data ?? [];
    const groupOf = async (reference) => (await supabase.from('stays').select('group_id').eq('tenant_id', probe.id).eq('reference', reference).single()).data?.group_id;
    const claim = async (client = drain) => client.rpc('mail_claim', { p_tenant_id: probe.id });
    const done = async (rows, result = 'ok') => drain.rpc('mail_done', { p_results: rows.map((r) => ({ outbox: r.outbox_id, result })) });
    let phoneSeq = 0;
    const request = async (day, email) => {
      const { data, error } = await chat.rpc('request_booking_with_consent', {
        p_consent_version: '1', p_tenant_id: probe.id, p_slot_id: slot.id, p_unit_ids: [unit.id], p_guests: [1], p_check_in: day, p_nights: 2,
        p_name: 'Mail Guest', p_phone: `0918 ${String(++phoneSeq).padStart(3, '0')} 3333`, p_email: email, p_notes: null, p_promo_code: null,
      });
      if (error) throw new Error(`request_booking: ${error.message}`);
      return data[0].reference;
    };

    // 244. No token reads the outbox; a chat token and a staff token are
    //      refused by mail_claim() (42501). The positive twin is 245's claim.
    {
      const chatRead = await chat.from('guest_mail_outbox').select('id');
      const staffRead = await owner.from('guest_mail_outbox').select('id');
      const chatClaim = await claim(chat);
      const staffClaim = await claim(owner);
      check(
        (chatRead.error || chatRead.data.length === 0) && (staffRead.error || staffRead.data.length === 0)
          && chatClaim.error?.code === '42501' && staffClaim.error?.code === '42501',
        'mail: no token reads guest_mail_outbox, and mail_claim() refuses a chat and a staff token (42501)',
        `chat read ${chatRead.error?.code ?? chatRead.data?.length} · staff read ${staffRead.error?.code ?? staffRead.data?.length} · chat claim ${chatClaim.error?.code ?? 'ALLOWED'} · staff claim ${staffClaim.error?.code ?? 'ALLOWED'}`,
      );
    }

    // 245. With the feature off (no row) a web request queues nothing; on,
    //      one `received` row, and the notifier's claim carries the address.
    let ref;
    {
      await request('2027-07-05', 'mail.off@example.com');
      const off = await outbox();
      const on = await supabase.from('tenant_features').insert({ tenant_id: probe.id, feature: 'guest_email', enabled: true });
      ref = await request('2027-07-12', 'mail.guest@example.com');
      const box = await outbox();
      const rows = (await claim()).data ?? [];
      check(
        off.length === 0 && !on.error && box.length === 1 && box[0].kind === 'received'
          && rows.length === 1 && rows[0].guest_email === 'mail.guest@example.com' && rows[0].reference === ref && rows[0].nights === 2 && rows[0].business_name === 'Mail Probe' && rows[0].amount_due > 0,
        'mail: feature off, nothing queued; on, a web request is one `received` row, claimed with the email, reference, nights and amount due',
        `off ${off.length} · on ${on.error?.message ?? 'ok'} · rows ${box.map((r) => r.kind).join(',')} · claimed ${JSON.stringify(rows[0] ?? null)}`,
      );
      await done(rows);
    }

    // 246. Staff confirm the stay: one `confirmed` row.
    {
      const group = await groupOf(ref);
      const confirm = await owner.from('bookings').update({ status: 'confirmed', decision_note: 'Probe confirm' }).eq('tenant_id', probe.id).eq('group_id', group).eq('status', 'pending').select('id');
      const rows = (await claim()).data ?? [];
      check(
        !confirm.error && confirm.data.length === 2 && rows.length === 1 && rows[0].kind === 'confirmed' && rows[0].guest_email === 'mail.guest@example.com',
        'mail: staff confirming the stay (two nights, one statement) is one `confirmed` email',
        `confirm ${confirm.error?.message ?? confirm.data?.length} · claimed ${rows.map((r) => r.kind).join(',')}`,
      );
      await done(rows);
    }

    // 247. Approving a reschedule writes several events in one transaction
    //      (old rows cancelled, new ones confirmed, the change approved):
    //      exactly ONE row for that stay, and it is `change_approved`.
    {
      const group = await groupOf(ref);
      const before = (await outbox()).length;
      const asked = await chat.rpc('request_change', { p_tenant_id: probe.id, p_reference: ref, p_contact: 'mail.guest@example.com', p_kind: 'reschedule', p_new_check_in: '2027-07-19', p_reason: 'Probe', p_dry_run: false });
      const { data: req } = await supabase.from('change_requests').select('id').eq('tenant_id', probe.id).eq('group_id', group).eq('status', 'pending').single();
      const ok = await owner.rpc('decide_change', { p_tenant_id: probe.id, p_id: req?.id, p_action: 'approve', p_note: null });
      const added = (await outbox()).slice(before).filter((r) => r.group_id === group);
      const rows = (await claim()).data ?? [];
      check(
        !asked.error && !ok.error && added.length === 1 && added[0].kind === 'change_approved' && rows.length === 1 && rows[0].kind === 'change_approved',
        'mail: approving a reschedule (cancel, re-insert, approve in one transaction) is ONE email, `change_approved`',
        `asked ${asked.error?.message ?? 'ok'} · approve ${ok.error?.message ?? 'ok'} · rows ${added.map((r) => r.kind).join(',')} · claimed ${rows.map((r) => r.kind).join(',')}`,
      );
      await done(rows);
    }

    // 248. A rejected payment: `payment_rejected`, its reason as the note.
    {
      const ref2 = await request('2027-08-02', 'mail.pay@example.com');
      await done((await claim()).data ?? []);
      const path = `${probe.id}/incoming/${randomUUID()}.png`;
      proofs.push(path);
      const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
      const upload = await chat.storage.from('payment-proofs').upload(path, PNG, { contentType: 'image/png', upsert: false });
      const pay = await chat.rpc('submit_payment', {
        p_tenant_id: probe.id, p_reference: ref2, p_contact: 'mail.pay@example.com', p_proof_path: path, p_method: 'GCash',
        p_claimed_amount: 100000, p_paid_on: PAID_TODAY, p_payer_reference: null, p_idempotency_key: randomUUID(),
      });
      const { data: payment } = await supabase.from('payments').select('id').eq('tenant_id', probe.id).eq('status', 'submitted').single();
      const reject = await owner.rpc('review_payment', { p_tenant_id: probe.id, p_payment_id: payment?.id, p_action: 'reject', p_amount: null, p_account_checked: false, p_note: 'Wrong amount', p_confirm: false });
      const rows = (await claim()).data ?? [];
      check(
        !upload.error && !pay.error && !reject.error && rows.length === 1 && rows[0].kind === 'payment_rejected' && rows[0].note === 'Wrong amount' && rows[0].guest_email === 'mail.pay@example.com',
        'mail: a submitted proof sends nothing; rejecting it is one `payment_rejected` email carrying the reason',
        `upload ${upload.error?.message ?? 'ok'} · pay ${pay.error?.message ?? 'ok'} · reject ${reject.error?.message ?? 'ok'} · claimed ${JSON.stringify(rows.map((r) => [r.kind, r.note]))}`,
      );
      await done(rows);
    }

    // 249. Retention removed the guest's details: the claim returns nothing
    //      for that row and marks it sent (it will never have an address).
    {
      const ref3 = await request('2027-08-16', 'mail.gone@example.com');
      const group = await groupOf(ref3);
      const scrub = await supabase.from('bookings').update({ guest_name: 'Removed', guest_phone: null, guest_email: null, notes: null, guest_removed_at: new Date().toISOString() }).eq('tenant_id', probe.id).eq('group_id', group);
      const rows = (await claim()).data ?? [];
      const row = (await outbox()).find((r) => r.group_id === group);
      check(
        !scrub.error && rows.length === 0 && row?.sent_at !== null && row?.sent_at !== undefined,
        'mail: a stay with no email address left is claimed as sent, and nothing is returned to send',
        `scrub ${scrub.error?.message ?? 'ok'} · returned ${rows.length} · sent_at ${row?.sent_at ?? 'null'}`,
      );
    }

    // 250. mail_done: `retry` releases the row but not at once (a backoff:
    //      next_attempt_at in the future, so a 30-second poll cannot spend
    //      every attempt in minutes); once due it is claimed again; `ok` ends it.
    {
      await request('2027-08-30', 'mail.retry@example.com');
      const first = (await claim()).data ?? [];
      const r1 = await done(first, 'retry');
      const early = (await claim()).data ?? [];
      const { data: waiting } = await supabase.from('guest_mail_outbox').select('next_attempt_at, attempts').eq('id', first[0]?.outbox_id).single();
      await supabase.from('guest_mail_outbox').update({ next_attempt_at: new Date(Date.now() - 1000).toISOString() }).eq('id', first[0]?.outbox_id);
      const second = (await claim()).data ?? [];
      const r2 = await done(second, 'ok');
      const third = (await claim()).data ?? [];
      check(
        first.length === 1 && !r1.error && early.length === 0 && new Date(waiting?.next_attempt_at).getTime() > Date.now() + 60_000
          && second.length === 1 && second[0].outbox_id === first[0].outbox_id && !r2.error && third.length === 0,
        'mail: `retry` waits (next_attempt_at minutes ahead, not claimable now), is claimed again once due, and `ok` ends it',
        `first ${first.length} · retry ${r1.error?.message ?? 'ok'} · early ${early.length} · next ${waiting?.next_attempt_at} · second ${second.length} · ok ${r2.error?.message ?? 'ok'} · third ${third.length}`,
      );
    }

    // 252. `skipped` (never tried: the connection had failed) gives the
    //      attempt back and is claimable again at once.
    {
      await request('2027-09-27', 'mail.skip@example.com');
      const first = (await claim()).data ?? [];
      const { data: before } = await supabase.from('guest_mail_outbox').select('attempts').eq('id', first[0]?.outbox_id).single();
      const r = await done(first, 'skipped');
      const { data: after } = await supabase.from('guest_mail_outbox').select('attempts, claimed_at, sent_at').eq('id', first[0]?.outbox_id).single();
      const again = (await claim()).data ?? [];
      check(
        first.length === 1 && !r.error && after?.attempts === before?.attempts - 1 && after?.sent_at === null && again.length === 1,
        'mail: `skipped` returns the attempt and the row is claimable again at once',
        `claimed ${first.length} · done ${r.error?.message ?? 'ok'} · attempts ${before?.attempts}→${after?.attempts} · again ${again.length}`,
      );
      await done(again);
    }

    // 253. Switching the feature off stops what is already queued: the next
    //      claim returns nothing and retires the tenant's unsent rows.
    {
      await request('2027-10-11', 'mail.offagain@example.com');
      const off = await supabase.from('tenant_features').update({ enabled: false }).eq('tenant_id', probe.id).eq('feature', 'guest_email');
      const rows = (await claim()).data ?? [];
      const unsent = (await outbox()).filter((r) => r.sent_at === null);
      await supabase.from('tenant_features').update({ enabled: true }).eq('tenant_id', probe.id).eq('feature', 'guest_email');
      check(
        !off.error && rows.length === 0 && unsent.length === 0,
        'mail: with the feature switched off, the claim sends nothing and retires what was queued',
        `off ${off.error?.message ?? 'ok'} · claimed ${rows.length} · unsent left ${unsent.length}`,
      );
    }

    // 251. guest_contact_email: a bad shape is refused (23514); set, it is the
    //      claim's reply_to.
    {
      const bad = await supabase.from('tenants').update({ guest_contact_email: 'not an address' }).eq('id', probe.id);
      const good = await supabase.from('tenants').update({ guest_contact_email: 'desk@mailprobe.example' }).eq('id', probe.id);
      await request('2027-09-13', 'mail.reply@example.com');
      const rows = (await claim()).data ?? [];
      check(
        bad.error?.code === '23514' && !good.error && rows.length === 1 && rows[0].reply_to === 'desk@mailprobe.example',
        "mail: guest_contact_email refuses a bad shape (23514), and once set is the claim's reply_to",
        `bad ${bad.error?.code ?? 'ACCEPTED'} · good ${good.error?.message ?? 'ok'} · reply_to ${rows[0]?.reply_to ?? 'none'}`,
      );
      await done(rows);
    }
  } catch (error) {
    check(false, 'mail: setup', error.message);
  } finally {
    if (proofs.length) await supabase.storage.from('payment-proofs').remove(proofs);
    await supabase.from('tenants').delete().eq('id', probe.id);
    for (const id of users) await supabase.auth.admin.deleteUser(id);
  }
}

async function notificationChecks() {
  const { data: probe, error: probeError } = await supabase
    .from('tenants')
    .insert({ slug: 'notify-probe', business_name: 'notify probe', assistant_name: 'Probe' })
    .select('id')
    .single();
  if (probeError) {
    check(false, 'notify: create the notify-probe tenant', probeError.message);
    return;
  }
  const users = [];
  let proofPath = null;
  try {
    const method = { kind: 'gcash', label: 'GCash', account_name: 'Probe', account_number: '0917 000 0000' };
    const app = await supabase.from('tenant_applications').insert({
      tenant_id: probe.id,
      application_key: 'bookings',
      config: { timezone: 'Asia/Manila', booking_type: 'per_room', payments: { methods: [method], fee: { kind: 'full' } } },
    });
    if (app.error) throw new Error(`application: ${app.error.message}`);
    const { data: units, error: unitError } = await supabase
      .from('units')
      .insert([
        { tenant_id: probe.id, name: 'A', capacity: 2, sort_order: 1, active: true },
        { tenant_id: probe.id, name: 'B', capacity: 2, sort_order: 2, active: true },
      ])
      .select('id, name');
    if (unitError) throw new Error(`units: ${unitError.message}`);
    const unit = Object.fromEntries(units.map((u) => [u.name, u.id]));
    // Overnight: a stay of several nights needs one (request_booking()).
    const { data: slot, error: slotError } = await supabase.from('slots').insert({ tenant_id: probe.id, name: 'Night', start_time: '14:00', duration: '22 hours', nightly: true }).select('id').single();
    if (slotError) throw new Error(`slot: ${slotError.message}`);
    const rates = await supabase.from('unit_rates').insert(['A', 'B'].map((u) => ({ tenant_id: probe.id, unit_id: unit[u], slot_id: slot.id, weekday_price: 100000, weekend_price: 150000 })));
    if (rates.error) throw new Error(`rates: ${rates.error.message}`);

    const member = async (role) => {
      const { data, error } = await supabase.auth.admin.createUser({ email: `notify-${role}-${Date.now()}@example.com`, password: randomBytes(24).toString('base64url'), email_confirm: true });
      if (error) throw new Error(`user: ${error.message}`);
      users.push(data.user.id);
      const m = await supabase.from('memberships').insert({ user_id: data.user.id, tenant_id: probe.id, role });
      if (m.error) throw new Error(`membership: ${m.error.message}`);
      return data.user.id;
    };
    const ownerId = await member('owner');
    const staffId = await member('staff');
    const owner = asToken(staffToken(probe.id, ownerId));
    const staff = asToken(staffToken(probe.id, staffId));
    const chat = asToken(chatToken(probe.id));
    // D-166 (audit S-10): the drain's own token, the only one notify_claim()
    // and notify_done() accept (tenant, no user, app_notifier).
    const drain = asToken(mintTenantToken({ tenantId: probe.id, notifier: true }));
    const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();

    const KEYS = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' };
    const endpoint = (who) => `https://fcm.googleapis.com/fcm/send/verify-${who}-${randomUUID()}`;
    const outbox = async () => (await supabase.from('notification_outbox').select('id, kind, reference, first_night, nights, claimed_at, sent_at').eq('tenant_id', probe.id).order('id')).data ?? [];
    const claim = async (client = drain, tenantId = probe.id) => client.rpc('notify_claim', { p_tenant_id: tenantId });

    // 173. A member adds their own device (user_id filled from the token);
    //      naming another member, another tenant, or a bad endpoint is refused.
    let ownerSub;
    let staffSub;
    {
      const mine = await owner.from('push_subscriptions').insert({ tenant_id: probe.id, endpoint: endpoint('owner'), ...KEYS }).select('id, user_id, kinds').single();
      ownerSub = mine.data?.id;
      const theirs = await owner.from('push_subscriptions').insert({ tenant_id: probe.id, user_id: staffId, endpoint: endpoint('forged'), ...KEYS });
      const foreign = await owner.from('push_subscriptions').insert({ tenant_id: villaRow.id, endpoint: endpoint('foreign'), ...KEYS });
      const http = await owner.from('push_subscriptions').insert({ tenant_id: probe.id, endpoint: 'http://fcm.googleapis.com/x', ...KEYS });
      const s = await staff.from('push_subscriptions').insert({ tenant_id: probe.id, endpoint: endpoint('staff'), ...KEYS }).select('id').single();
      staffSub = s.data?.id;
      check(
        !mine.error && mine.data.user_id === ownerId && mine.data.kinds.join() === 'request,proof,change' && !s.error
          && theirs.error?.code === '42501' && foreign.error?.code === '42501' && http.error?.code === '23514',
        "notify: a member adds their own device (user filled in, every kind); another member's, another tenant's or an http endpoint is refused",
        `own ${mine.error?.message ?? 'ok'} · forged ${theirs.error?.code} · foreign ${foreign.error?.code} · http ${http.error?.code}`,
      );
    }

    // 174. Each member reads only their own device, and cannot delete another's
    //      (0 rows; the row is still there); their own delete works (twin).
    {
      const staffSees = await staff.from('push_subscriptions').select('id');
      const ownerSees = await owner.from('push_subscriptions').select('id');
      const tryDelete = await staff.from('push_subscriptions').delete().eq('id', ownerSub).select('id');
      const stillThere = await supabase.from('push_subscriptions').select('id').eq('id', ownerSub);
      const spare = await staff.from('push_subscriptions').insert({ tenant_id: probe.id, endpoint: endpoint('spare'), ...KEYS }).select('id').single();
      const ownDelete = await staff.from('push_subscriptions').delete().eq('id', spare.data?.id).select('id');
      check(
        staffSees.data?.length === 1 && staffSees.data[0].id === staffSub && ownerSees.data?.length === 1 && ownerSees.data[0].id === ownerSub
          && (tryDelete.data ?? []).length === 0 && stillThere.data?.length === 1 && ownDelete.data?.length === 1,
        "notify: each member reads only their own device; another's delete removes 0 rows (it is still there); their own removes 1",
        `staff sees ${staffSees.data?.length} · owner sees ${ownerSees.data?.length} · cross delete ${(tryDelete.data ?? []).length} · own delete ${ownDelete.data?.length}`,
      );
    }

    // 175. A web request, two rooms for two nights: ONE outbox row, the stay's
    //      reference, its first night, 2 nights. A staff stay: none.
    const request = async (day, email) => {
      const { data, error } = await chat.rpc('request_booking_with_consent', {
        p_consent_version: '1', p_tenant_id: probe.id, p_slot_id: slot.id, p_unit_ids: [unit.A, unit.B], p_guests: [1, 1], p_check_in: day, p_nights: 2,
        p_name: 'Notify Probe', p_phone: '0918 222 3333', p_email: email, p_notes: null, p_promo_code: null,
      });
      if (error) throw new Error(`request_booking: ${error.message}`);
      return data[0].reference;
    };
    const webRef = await request('2027-06-07', 'notify.web@example.com');
    {
      const rows = await outbox();
      const staffStay = await owner.from('bookings').insert({ tenant_id: probe.id, unit_id: unit.A, slot_id: slot.id, booked_date: '2027-06-21', guest_name: 'Staff Stay', guest_count: 1 });
      const afterStaff = await outbox();
      check(
        rows.length === 1 && rows[0].kind === 'request' && rows[0].reference === webRef && rows[0].first_night === '2027-06-07' && rows[0].nights === 2
          && !staffStay.error && afterStaff.length === 1,
        'notify: a web request for two rooms and two nights is ONE outbox row with its reference and dates; a staff stay adds none',
        `${rows.map((r) => `${r.kind} ${r.reference} ${r.first_night} ×${r.nights}`).join(' | ')} · staff stay ${staffStay.error?.message ?? 'ok'} → ${afterStaff.length}`,
      );
    }

    // 176. A chat token reads no subscription and no outbox row (the twin:
    //      service_role sees both); staff read their tenant's outbox row since
    //      schema-notification-reads.sql (the Notifications item);
    //      notify_claim refuses another tenant's id.
    {
      const subs = await chat.from('push_subscriptions').select('id');
      const box = await chat.from('notification_outbox').select('id');
      const staffBox = await owner.from('notification_outbox').select('id');
      const foreign = await claim(drain, villaRow.id);
      const serviceSubs = await supabase.from('push_subscriptions').select('id').eq('tenant_id', probe.id);
      check(
        (subs.data ?? []).length === 0 && (box.data ?? []).length === 0 && (staffBox.data ?? []).length === 1 && foreign.error?.code === '42501'
          && serviceSubs.data?.length === 2 && (await outbox()).length === 1,
        "notify: a chat token reads 0 devices and 0 outbox rows, staff their 1 outbox row (service sees 2 and 1); notify_claim by the drain of another tenant is 42501",
        `chat subs ${subs.error?.code ?? (subs.data ?? []).length} · chat outbox ${box.error?.code ?? (box.data ?? []).length} · staff outbox ${staffBox.error?.code ?? (staffBox.data ?? []).length} · foreign ${foreign.error?.code}`,
      );
    }

    // 177. The claim, on the DRAIN's token (D-166; it was the chat token):
    //      the request goes to both members' devices, with nothing but the
    //      named fields; a second claim returns nothing (claimed).
    {
      const first = await claim(drain);
      const second = await claim(drain);
      const rows = first.data ?? [];
      check(
        !first.error && rows.length === 2 && new Set(rows.map((r) => r.subscription_id)).size === 2 && rows.every((r) => r.kind === 'request' && r.reference === webRef)
          && Object.keys(rows[0]).sort().join() === 'auth,endpoint,first_night,kind,nights,outbox_id,p256dh,reference,subscription_id'
          && !second.error && (second.data ?? []).length === 0,
        'notify: the drain claims the request for both devices (named fields only); a second claim gets nothing',
        `first ${first.error?.message ?? rows.length} · second ${second.error?.message ?? (second.data ?? []).length}`,
      );
      // ok from both: sent.
      const done = await drain.rpc('notify_done', { p_results: rows.map((r) => ({ outbox: r.outbox_id, subscription: r.subscription_id, result: 'ok' })) });
      const box = (await outbox())[0];
      const subs = await supabase.from('push_subscriptions').select('last_ok_at').eq('tenant_id', probe.id);
      check(
        !done.error && box.sent_at !== null && (subs.data ?? []).every((s) => s.last_ok_at !== null),
        'notify: notify_done with ok for both marks the row sent and both devices answered',
        `${done.error?.message ?? 'ok'} · sent ${box.sent_at !== null}`,
      );
    }

    // 178. A proof goes to the OWNER only: a staff role has no payments:write.
    {
      // The guest's upload first, as the page does (insert-only for a chat token).
      proofPath = `${probe.id}/incoming/${randomUUID()}.png`;
      const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
      const upload = await chat.storage.from('payment-proofs').upload(proofPath, PNG, { contentType: 'image/png', upsert: false });
      if (upload.error) throw new Error(`proof upload: ${upload.error.message}`);
      const pay = await chat.rpc('submit_payment', {
        p_tenant_id: probe.id, p_reference: webRef, p_contact: 'notify.web@example.com', p_proof_path: proofPath, p_method: 'GCash',
        p_claimed_amount: 100000, p_paid_on: PAID_TODAY, p_payer_reference: null, p_idempotency_key: randomUUID(),
      });
      const rows = (await claim(drain)).data ?? [];
      const box = (await outbox()).filter((r) => r.kind === 'proof');
      check(
        !pay.error && box.length === 1 && rows.length === 1 && rows[0].kind === 'proof' && rows[0].subscription_id === ownerSub,
        "notify: a guest's proof is one outbox row, claimed for the owner's device only (staff has no payments:write)",
        `pay ${pay.error?.message ?? 'ok'} · proof rows ${box.length} · recipients ${rows.map((r) => (r.subscription_id === ownerSub ? 'owner' : 'staff')).join(',')}`,
      );
      await drain.rpc('notify_done', { p_results: rows.map((r) => ({ outbox: r.outbox_id, subscription: r.subscription_id, result: 'ok' })) });
    }

    // 179. A change request reaches both; "gone" deletes that device, "retry"
    //      releases the row, which the next claim takes again (owner only now).
    {
      const asked = await chat.rpc('request_change', { p_tenant_id: probe.id, p_reference: webRef, p_contact: 'notify.web@example.com', p_kind: 'cancel', p_new_check_in: null, p_reason: 'Probe', p_dry_run: false });
      const rows = (await claim(drain)).data ?? [];
      const results = rows.map((r) => ({ outbox: r.outbox_id, subscription: r.subscription_id, result: r.subscription_id === staffSub ? 'gone' : 'retry' }));
      const done = await drain.rpc('notify_done', { p_results: results });
      const staffGone = (await supabase.from('push_subscriptions').select('id').eq('id', staffSub)).data?.length === 0;
      const box = (await outbox()).find((r) => r.kind === 'change');
      const again = (await claim(drain)).data ?? [];
      check(
        !asked.error && rows.length === 2 && rows.every((r) => r.kind === 'change') && !done.error && staffGone
          && box?.sent_at === null && box?.claimed_at === null && again.length === 1 && again[0].subscription_id === ownerSub,
        'notify: a change request reaches both; gone deletes that device, retry releases the row and the next claim takes it again',
        `asked ${asked.error?.message ?? 'ok'} · first ${rows.length} · staff device deleted ${staffGone} · released ${box?.claimed_at === null} · again ${again.length}`,
      );
      await drain.rpc('notify_done', { p_results: again.map((r) => ({ outbox: r.outbox_id, subscription: r.subscription_id, result: 'ok' })) });
    }

    // 180. A device that chose only proofs is not told of requests; a row
    //      with nobody to tell is marked sent at the claim.
    {
      await supabase.from('push_subscriptions').delete().eq('id', ownerSub);
      const picky = await owner.from('push_subscriptions').insert({ tenant_id: probe.id, endpoint: endpoint('picky'), kinds: ['proof'], ...KEYS }).select('id').single();
      const ref = await request('2027-07-05', 'notify.second@example.com');
      const rows = (await claim(drain)).data ?? [];
      const box = (await outbox()).find((r) => r.reference === ref);
      check(
        !picky.error && rows.length === 0 && box?.kind === 'request' && box.sent_at !== null,
        'notify: a proofs-only device gets no request; a row nobody may hear is sent at the claim, not claimed again',
        `picky ${picky.error?.message ?? 'ok'} · claimed ${rows.length} · sent ${box?.sent_at !== null}`,
      );
    }

    // 181. notify_done touches only the token's tenant: villa's token cannot
    //      mark this probe's row (it stays unsent).
    {
      const ref = await request('2027-08-02', 'notify.third@example.com');
      await owner.from('push_subscriptions').insert({ tenant_id: probe.id, endpoint: endpoint('again'), ...KEYS });
      const rows = (await claim(drain)).data ?? [];
      const forged = await asToken(mintTenantToken({ tenantId: villaRow.id, notifier: true })).rpc('notify_done', { p_results: rows.map((r) => ({ outbox: r.outbox_id, subscription: r.subscription_id, result: 'ok' })) });
      const box = (await outbox()).find((r) => r.reference === ref);
      check(
        rows.length === 1 && !forged.error && box?.sent_at === null,
        "notify: another tenant's drain calling notify_done changes nothing here (the row stays unsent)",
        `claimed ${rows.length} · forged ${forged.error?.code ?? 'no error'} · sent ${box?.sent_at !== null}`,
      );

      // 181b. D-166 (audit S-10): nobody but the drain. A chat token, a staff
      //       token and an OWNER's token are refused by both functions
      //       (42501), and the refused done leaves the row unsent and the
      //       device in place.
      const tries = [];
      for (const [who, client] of [['chat', chat], ['staff', staff], ['owner', owner]]) {
        const c = await client.rpc('notify_claim', { p_tenant_id: probe.id });
        const d = await client.rpc('notify_done', { p_results: rows.map((r) => ({ outbox: r.outbox_id, subscription: r.subscription_id, result: 'gone' })) });
        tries.push(`${who} ${c.error?.code ?? 'claimed'}/${d.error?.code ?? 'done'}`);
      }
      const stillThere = (await supabase.from('push_subscriptions').select('id').in('id', rows.map((r) => r.subscription_id))).data?.length ?? 0;
      const stillUnsent = (await outbox()).find((r) => r.reference === ref)?.sent_at === null;
      check(
        tries.every((t) => t.endsWith('42501/42501')) && stillThere === rows.length && rows.length === 1 && stillUnsent,
        'notify: a chat, staff or owner token is refused by notify_claim and notify_done (42501); the device and the unsent row stay',
        `${tries.join(' · ')} · devices ${stillThere}/${rows.length} · unsent ${stillUnsent}`,
      );
    }

    // 183–186. The Notifications item (schema-notification-reads.sql): a
    //          feed per member, read marks per member, the role rule of the
    //          push (a proof for owners and admins), and no one else's.
    const feed = async (client, tenantId = probe.id) => client.rpc('notification_feed', { p_tenant_id: tenantId, p_limit: 100 });
    const markRead = async (client, ids, tenantId = probe.id) => client.rpc('notification_read', { p_tenant_id: tenantId, p_ids: ids });

    // 183. The feed: the owner sees every kind, staff no proof; a chat token
    //      and another tenant's staff are refused (42501).
    {
      const all = await outbox();
      const [ownerFeed, staffFeed, chatFeed, villaFeed] = await Promise.all([feed(owner), feed(staff), feed(chat), feed(asToken(chatToken(villaRow.id)))]);
      const kinds = (f) => [...new Set((f.data?.items ?? []).map((i) => i.kind))].sort().join(',');
      const proofs = all.filter((r) => r.kind === 'proof').length;
      check(
        proofs >= 1 && ownerFeed.data?.items.length === all.length && ownerFeed.data?.unread === all.length
          && staffFeed.data?.items.length === all.length - proofs && !kinds(staffFeed).includes('proof')
          && chatFeed.error?.code === '42501' && villaFeed.error?.code === '42501',
        'notify feed: the owner sees every notification (proofs too), staff all but proofs, all unread; a chat token and another tenant are 42501',
        `outbox ${all.length} (${proofs} proof) · owner ${ownerFeed.data?.items.length}/${ownerFeed.data?.unread} unread [${kinds(ownerFeed)}] · staff ${staffFeed.data?.items.length} [${kinds(staffFeed)}] · chat ${chatFeed.error?.code} · villa ${villaFeed.error?.code}`,
      );
    }

    // 184. Reading is per member: staff mark one request read (1, then 0 on
    //      a repeat); their unread falls by one, the owner's does not; a
    //      proof id staff cannot see marks nothing.
    {
      const all = await outbox();
      const request = all.find((r) => r.kind === 'request');
      const proof = all.find((r) => r.kind === 'proof');
      const [staffBefore, ownerBefore] = [(await feed(staff)).data?.unread, (await feed(owner)).data?.unread];
      const first = await markRead(staff, [request.id]);
      const again = await markRead(staff, [request.id]);
      const hidden = await markRead(staff, [proof.id]);
      const [staffAfter, ownerAfter] = [(await feed(staff)).data?.unread, (await feed(owner)).data?.unread];
      const marked = (await feed(staff)).data?.items.find((i) => i.id === request.id)?.read;
      check(
        first.data === 1 && again.data === 0 && hidden.data === 0 && staffAfter === staffBefore - 1 && ownerAfter === ownerBefore && marked === true,
        "notify reads: staff mark a request read once (1, then 0), their unread falls by one, the owner's holds; a proof they cannot see marks nothing",
        `first ${first.data ?? first.error?.code} · again ${again.data} · proof ${hidden.data ?? hidden.error?.code} · staff ${staffBefore}→${staffAfter} · owner ${ownerBefore}→${ownerAfter} · read ${marked}`,
      );
    }

    // 185. A mark is the member's own: staff cannot write one for the owner,
    //      read the owner's, or mark another tenant's notifications.
    {
      const request = (await outbox()).find((r) => r.kind === 'request');
      await markRead(owner, [request.id]);
      const forged = await staff.from('notification_reads').insert({ tenant_id: probe.id, user_id: ownerId, outbox_id: request.id });
      const seen = (await staff.from('notification_reads').select('user_id')).data ?? [];
      const serviceSeen = (await supabase.from('notification_reads').select('user_id').eq('tenant_id', probe.id)).data ?? [];
      const foreign = await markRead(asToken(chatToken(villaRow.id)), null);
      const chatRead = await markRead(chat, null);
      check(
        forged.error?.code === '42501' && seen.length >= 1 && seen.every((r) => r.user_id === staffId)
          && serviceSeen.some((r) => r.user_id === ownerId) && foreign.error?.code === '42501' && chatRead.error?.code === '42501',
        "notify reads: staff cannot mark for the owner (42501) nor see the owner's marks (service sees both); another tenant and a chat token cannot mark (42501)",
        `forged ${forged.error?.code ?? 'INSERTED'} · staff sees ${seen.length} own · service ${serviceSeen.length} · foreign ${foreign.error?.code} · chat ${chatRead.error?.code}`,
      );
    }

    // 186. Mark all read: every unread one, then none left.
    {
      const before = (await feed(owner)).data?.unread ?? -1;
      const all = await markRead(owner, null);
      const after = (await feed(owner)).data?.unread;
      check(
        before > 0 && all.data === before && after === 0,
        'notify reads: mark all read marks exactly the unread ones, and leaves none',
        `unread ${before} · marked ${all.data ?? all.error?.code} · after ${after}`,
      );
    }

    // 187. Removing a member removes their devices, at once.
    {
      const before = (await supabase.from('push_subscriptions').select('id').eq('tenant_id', probe.id).eq('user_id', ownerId)).data?.length ?? 0;
      // A second owner first: the keep-an-owner trigger refuses removing the last.
      const spareOwner = await member('owner');
      const removed = await supabase.from('memberships').delete().eq('tenant_id', probe.id).eq('user_id', ownerId);
      const after = (await supabase.from('push_subscriptions').select('id').eq('tenant_id', probe.id).eq('user_id', ownerId)).data?.length ?? 0;
      check(
        before >= 1 && !removed.error && after === 0 && spareOwner,
        "notify: removing a member deletes their devices with the membership",
        `before ${before} · removed ${removed.error?.message ?? 'ok'} · after ${after}`,
      );
    }
  } catch (error) {
    check(false, 'notify: probe setup', error.message);
  } finally {
    const { error } = await supabase.from('tenants').delete().eq('id', probe.id);
    if (error) console.log(`WARN  could not delete the notify-probe tenant: ${error.message}`);
    if (proofPath) {
      const { data: gone } = await supabase.storage.from('payment-proofs').remove([proofPath]);
      if ((gone ?? []).length !== 1) console.log(`WARN  the notify-probe proof was not removed: ${proofPath}`);
    }
    for (const id of users) {
      const { error: userError } = await supabase.auth.admin.deleteUser(id);
      if (userError) console.log(`WARN  could not delete a notify-probe user: ${userError.message}`);
    }
  }
}

// --- schema-brand-images.sql (D-123): the brand-images bucket --------------
// 188. A super user uploads to it and removes from it (the positive twin);
// 189. a tenant's OWNER token, a chat token and anon cannot upload, list or
//      remove; its public URL serves the image to anyone.
{
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const users = [];
  const made = [];
  try {
    const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();
    const user = async () => {
      const { data, error } = await supabase.auth.admin.createUser({ email: `brand-${randomUUID()}@example.com`, password: randomBytes(24).toString('base64url'), email_confirm: true });
      if (error) throw new Error(error.message);
      users.push(data.user.id);
      return data.user.id;
    };
    const superId = await user();
    const ownerId = await user();
    const pa = await supabase.from('platform_admins').insert({ user_id: superId });
    if (pa.error) throw new Error(`platform_admins: ${pa.error.message}`);
    const m = await supabase.from('memberships').insert({ user_id: ownerId, tenant_id: villaRow.id, role: 'owner' });
    if (m.error) throw new Error(`membership: ${m.error.message}`);
    const superDb = asToken(platformToken(superId));
    const ownerDb = asToken(staffToken(villaRow.id, ownerId));
    const path = (who) => `${villaRow.id}/logo-${randomUUID()}.png`;

    // 188
    {
      const mine = path('super');
      const up = await superDb.storage.from('brand-images').upload(mine, PNG, { contentType: 'image/png' });
      if (!up.error) made.push(mine);
      const url = superDb.storage.from('brand-images').getPublicUrl(mine).data.publicUrl;
      const served = await fetch(url);
      const gone = await superDb.storage.from('brand-images').remove([mine]);
      if ((gone.data ?? []).length === 1) made.splice(made.indexOf(mine), 1);
      check(
        !up.error && served.status === 200 && url.startsWith('https://') && (gone.data ?? []).length === 1,
        'brand-images: a super user uploads (served publicly, https) and removes (1 removed)',
        `upload ${up.error?.message ?? 'ok'} · public ${served.status} · removed ${(gone.data ?? []).length}`,
      );
    }

    // 189
    {
      const theirs = path('owner');
      const ownerUp = await ownerDb.storage.from('brand-images').upload(theirs, PNG, { contentType: 'image/png' });
      if (!ownerUp.error) made.push(theirs);
      const chatUp = await asToken(chatToken(villaRow.id)).storage.from('brand-images').upload(path('chat'), PNG, { contentType: 'image/png' });
      const anonUp = await anonClient().storage.from('brand-images').upload(path('anon'), PNG, { contentType: 'image/png' });
      // The twin of the delete refusal: an object the super user put there, which the owner cannot remove.
      const kept = path('kept');
      await superDb.storage.from('brand-images').upload(kept, PNG, { contentType: 'image/png' });
      made.push(kept);
      const ownerRemove = await ownerDb.storage.from('brand-images').remove([kept]);
      const stillThere = (await supabase.storage.from('brand-images').list(String(villaRow.id))).data?.some((o) => kept.endsWith(o.name));
      check(
        !!ownerUp.error && !!chatUp.error && !!anonUp.error && (ownerRemove.data ?? []).length === 0 && stillThere === true,
        "brand-images: a tenant owner, a chat token and anon cannot upload; the owner cannot remove the super user's image (0 removed, still there)",
        `owner ${ownerUp.error?.message ?? 'UPLOADED'} · chat ${chatUp.error?.message ?? 'UPLOADED'} · anon ${anonUp.error?.message ?? 'UPLOADED'} · owner removed ${(ownerRemove.data ?? []).length} · kept ${stillThere}`,
      );
    }
  } catch (error) {
    check(false, 'brand-images: setup', error.message);
  } finally {
    if (made.length) {
      const { data: gone } = await supabase.storage.from('brand-images').remove(made);
      if ((gone ?? []).length !== made.length) console.log(`WARN  removed ${(gone ?? []).length} of ${made.length} brand-images probe objects`);
    }
    for (const id of users) {
      await supabase.from('platform_admins').delete().eq('user_id', id);
      await supabase.auth.admin.deleteUser(id);
    }
  }
}

// --- schema-assistant-avatar.sql (D-124) ------------------------------------
// 190. tenant_public() hands the avatar to a visitor (anon), and the twin:
//      the value set is the value read; 191. an http:// avatar is refused.
{
  const { data: villaRow } = await supabase.from('tenants').select('id, assistant_avatar_url').eq('slug', 'villa').single();
  const was = villaRow.assistant_avatar_url;
  const url = 'https://example.com/avatar-verify.webp';
  try {
    const set = await supabase.from('tenants').update({ assistant_avatar_url: url }).eq('id', villaRow.id);
    const { data: pub } = await anonClient().rpc('tenant_public', { p_slug: 'villa' });
    check(
      !set.error && pub?.[0]?.assistant_avatar_url === url,
      'assistant avatar: tenant_public() gives a visitor the avatar that was set',
      `${set.error?.message ?? 'set'} · read ${pub?.[0]?.assistant_avatar_url}`,
    );
    const http = await supabase.from('tenants').update({ assistant_avatar_url: 'http://example.com/a.png' }).eq('id', villaRow.id);
    check(http.error?.code === '23514', 'assistant avatar: an http:// address is refused (23514, tenants_assistant_avatar_https)', http.error?.code ?? 'ACCEPTED');
  } finally {
    await supabase.from('tenants').update({ assistant_avatar_url: was }).eq('id', villaRow.id);
  }
}

// --- schema-features.sql (D-127): feature flags per tenant --------------------
// On a THROWAWAY tenant (deleted at the end; the cascade takes its rows):
// 192. a super user switches a feature off and the tenant's own chat token
//      reads it back (the twin); its owner and its chat token cannot write one;
// 193. another tenant's chat token reads none of its rows, while its own reads them;
// 194. booking_page off: a web request is refused (23514), and on it is accepted;
// 195. manage_booking off: a guest's proof and a change request are refused;
// 196. notifications off: a web request queues no notice, and on it queues one.
// 196b. voice (D-134): off with no row; only a super user switches it on.
{
  const users = [];
  let probe = null;
  try {
    const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();
    const { data: t, error: tError } = await supabase.from('tenants').insert({ slug: `feat-${randomBytes(3).toString('hex')}`, business_name: 'Feature Probe', assistant_name: 'Probe' }).select('id').single();
    if (tError) throw new Error(`tenant: ${tError.message}`);
    probe = t.id;
    const app = await supabase.from('tenant_applications').insert({ tenant_id: probe, application_key: 'bookings', config: { timezone: 'Asia/Manila' } });
    if (app.error) throw new Error(`application: ${app.error.message}`);
    const { data: unit } = await supabase.from('units').insert({ tenant_id: probe, name: 'Room', capacity: 4, sort_order: 1, active: true }).select('id').single();
    const { data: slot } = await supabase.from('slots').insert({ tenant_id: probe, name: 'Day', start_time: '08:00', duration: '8 hours' }).select('id').single();
    const rate = await supabase.from('unit_rates').insert({ tenant_id: probe, unit_id: unit.id, slot_id: slot.id, weekday_price: 100000, weekend_price: 100000 });
    if (rate.error) throw new Error(`rate: ${rate.error.message}`);
    const user = async () => {
      const { data, error } = await supabase.auth.admin.createUser({ email: `feat-${randomUUID()}@example.com`, password: randomBytes(24).toString('base64url'), email_confirm: true });
      if (error) throw new Error(error.message);
      users.push(data.user.id);
      return data.user.id;
    };
    const superId = await user();
    const ownerId = await user();
    const pa = await supabase.from('platform_admins').insert({ user_id: superId });
    if (pa.error) throw new Error(`platform_admins: ${pa.error.message}`);
    const m = await supabase.from('memberships').insert({ user_id: ownerId, tenant_id: probe, role: 'owner' });
    if (m.error) throw new Error(`membership: ${m.error.message}`);
    const superDb = asToken(platformToken(superId));
    const ownerDb = asToken(staffToken(probe, ownerId));
    const chatDb = asToken(chatToken(probe));
    const flip = (feature, enabled) =>
      superDb.from('tenant_features').upsert({ tenant_id: probe, feature, enabled }, { onConflict: 'tenant_id,feature' }).select('feature');
    // On the chat token, the real door: the event log then names a guest, which is what queues a notice.
    const request = (day) =>
      chatDb.rpc('request_booking_with_consent', {
        p_consent_version: '1', p_tenant_id: probe, p_slot_id: slot.id, p_unit_ids: [unit.id], p_guests: [1], p_check_in: day, p_nights: 1,
        p_name: 'Feature Probe', p_phone: `09${String(Date.now()).slice(-9)}`, p_email: `feat-${randomUUID()}@example.com`, p_notes: null, p_promo_code: null,
      });
    const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    const outbox = async () => (await supabase.from('notification_outbox').select('id', { count: 'exact', head: true }).eq('tenant_id', probe)).count;

    // 192
    {
      const off = await flip('calendar', false);
      const { data: seen } = await chatDb.from('tenant_features').select('feature, enabled').eq('tenant_id', probe);
      const { data: on } = await chatDb.rpc('tenant_feature_on', { p_tenant_id: probe, p_feature: 'calendar' });
      const ownerWrite = await ownerDb.from('tenant_features').upsert({ tenant_id: probe, feature: 'dashboard', enabled: false }, { onConflict: 'tenant_id,feature' }).select('feature');
      const chatWrite = await chatDb.from('tenant_features').insert({ tenant_id: probe, feature: 'dashboard', enabled: false }).select('feature');
      const { count: dashboardRows } = await supabase.from('tenant_features').select('feature', { count: 'exact', head: true }).eq('tenant_id', probe).eq('feature', 'dashboard');
      const badKey = await flip('no_such_feature', false);
      check(
        !off.error && off.data?.length === 1 && seen?.length === 1 && seen[0].enabled === false && on === false
          && (!!ownerWrite.error || (ownerWrite.data ?? []).length === 0) && !!chatWrite.error && dashboardRows === 0 && badKey.error?.code === '23514',
        "features: a super user switches one off and the tenant's chat token reads it back (off); its owner and chat token write none; an unknown key is 23514",
        `super ${off.error?.message ?? off.data?.length} · read ${JSON.stringify(seen)} · on() ${on} · owner ${ownerWrite.error?.message ?? ownerWrite.data?.length} · chat ${chatWrite.error?.message ?? 'WROTE'} · rows ${dashboardRows} · bad key ${badKey.error?.code}`,
      );
    }

    // 193
    {
      const { data: theirs } = await asToken(chatToken(villaRow.id)).from('tenant_features').select('feature').eq('tenant_id', probe);
      const { data: mine } = await chatDb.from('tenant_features').select('feature').eq('tenant_id', probe);
      check((theirs ?? []).length === 0 && (mine ?? []).length === 1, "features: another tenant's chat token reads none of this tenant's rows; its own reads its one", `villa ${(theirs ?? []).length} · own ${(mine ?? []).length}`);
    }

    // 194
    let group = null;
    {
      const accepted = await request(day(20));
      const reference = accepted.data?.[0]?.reference ?? null;
      if (reference) group = (await supabase.from('bookings').select('group_id').eq('tenant_id', probe).eq('reference', reference).limit(1).single()).data?.group_id ?? null;
      await flip('booking_page', false);
      const refused = await request(day(21));
      await flip('booking_page', true);
      check(
        !accepted.error && !!group && refused.error?.code === '23514' && /Online booking is switched off/.test(refused.error.message),
        'features: with booking_page on a web request is accepted; off, it is refused (23514) in words',
        `on ${accepted.error?.message ?? 'ok'} group ${group} · off ${refused.error?.code} ${refused.error?.message ?? 'ACCEPTED'}`,
      );
    }

    // 195
    {
      await flip('manage_booking', false);
      const proof = { tenant_id: probe, group_id: group, kind: 'payment', method: 'GCash', claimed_amount: 100, paid_on: day(0), proof_path: `${probe}/feat-${randomUUID()}.png`, idempotency_key: randomUUID() };
      const payOff = await supabase.from('payments').insert(proof).select('id');
      const changeOff = await supabase.from('change_requests').insert({ tenant_id: probe, group_id: group, kind: 'cancel' }).select('id');
      await flip('manage_booking', true);
      const payOn = await supabase.from('payments').insert({ ...proof, idempotency_key: randomUUID() }).select('id');
      check(
        payOff.error?.code === '23514' && changeOff.error?.code === '23514' && !payOn.error && payOn.data?.length === 1,
        'features: with manage_booking off a guest proof and a change request are refused (23514); on, the proof is accepted',
        `proof off ${payOff.error?.code ?? 'ACCEPTED'} · change off ${changeOff.error?.code ?? 'ACCEPTED'} · proof on ${payOn.error?.message ?? payOn.data?.length}`,
      );
    }

    // 196
    {
      const before = await outbox();
      await flip('notifications', false);
      const quiet = await request(day(22));
      const afterOff = await outbox();
      await flip('notifications', true);
      const loud = await request(day(23));
      const afterOn = await outbox();
      check(
        before >= 1 && !quiet.error && afterOff === before && !loud.error && afterOn === before + 1,
        'features: with notifications off a web request queues no notice; on, it queues one (the twin)',
        `before ${before} · off ${quiet.error?.message ?? 'ok'} → ${afterOff} · on ${loud.error?.message ?? 'ok'} → ${afterOn}`,
      );
    }
    // 196b. voice (schema-voice.sql, D-134): no row is OFF, unlike the other
    //       eight; its owner cannot switch it on; a super user can, and off again.
    {
      const before = (await chatDb.rpc('tenant_feature_on', { p_tenant_id: probe, p_feature: 'voice' })).data;
      const ownerOn = await ownerDb.from('tenant_features').upsert({ tenant_id: probe, feature: 'voice', enabled: true }, { onConflict: 'tenant_id,feature' }).select('feature');
      const on = await flip('voice', true);
      const afterOn = (await chatDb.rpc('tenant_feature_on', { p_tenant_id: probe, p_feature: 'voice' })).data;
      await flip('voice', false);
      const afterOff = (await chatDb.rpc('tenant_feature_on', { p_tenant_id: probe, p_feature: 'voice' })).data;
      const other = (await chatDb.rpc('tenant_feature_on', { p_tenant_id: probe, p_feature: 'unanswered' })).data;
      check(
        before === false && (!!ownerOn.error || (ownerOn.data ?? []).length === 0) && !on.error && afterOn === true && afterOff === false && other === true,
        'features: voice is OFF with no row (the other features ON); its owner cannot switch it on; a super user switches it on and off',
        `no row ${before} · owner ${ownerOn.error?.message ?? ownerOn.data?.length} · super on ${on.error?.message ?? afterOn} · off ${afterOff} · unanswered with no row ${other}`,
      );
    }
  } catch (error) {
    check(false, 'features: setup', error.message);
  } finally {
    if (probe) await supabase.from('tenants').delete().eq('id', probe);
    for (const id of users) {
      await supabase.from('platform_admins').delete().eq('user_id', id);
      await supabase.auth.admin.deleteUser(id);
    }
  }
}

// --- schema-role-permissions.sql (D-128): role permissions per tenant ---------
// On a THROWAWAY tenant with an owner, an admin and a staff member:
// 197. by default the owner adds a document (the twin); once the super user
//      takes documents:write from owner and admin, both are refused by
//      Postgres, still READ the documents, and app_can() says so;
// 198. a GRANT: staff may not add a promo until the tenant grants
//      promos:write to staff, and then may;
// 199. a grant Postgres cannot honour does nothing (staff given
//      members:manage still adds no member), and a FIXED permission cannot
//      be stored at all (payments:write: 23514);
// 200. only a super user sets them: the owner's set_role_permissions() is
//      42501 and its direct insert is refused, nothing written;
// 201. the super user adds, reads and deletes a document AND its chunk for
//      the tenant on the platform token (D-128), naming the tenant.
{
  const users = [];
  let probe = null;
  try {
    const { data: t, error: tError } = await supabase.from('tenants').insert({ slug: `roles-${randomBytes(3).toString('hex')}`, business_name: 'Roles Probe', assistant_name: 'Probe' }).select('id').single();
    if (tError) throw new Error(`tenant: ${tError.message}`);
    probe = t.id;
    const user = async () => {
      const { data, error } = await supabase.auth.admin.createUser({ email: `roles-${randomUUID()}@example.com`, password: randomBytes(24).toString('base64url'), email_confirm: true });
      if (error) throw new Error(error.message);
      users.push(data.user.id);
      return data.user.id;
    };
    const ids = { super: await user(), owner: await user(), admin: await user(), staff: await user() };
    const pa = await supabase.from('platform_admins').insert({ user_id: ids.super });
    if (pa.error) throw new Error(`platform_admins: ${pa.error.message}`);
    for (const role of ['owner', 'admin', 'staff']) {
      const m = await supabase.from('memberships').insert({ user_id: ids[role], tenant_id: probe, role });
      if (m.error) throw new Error(`membership ${role}: ${m.error.message}`);
    }
    const superDb = asToken(platformToken(ids.super));
    const db = { owner: asToken(staffToken(probe, ids.owner)), admin: asToken(staffToken(probe, ids.admin)), staff: asToken(staffToken(probe, ids.staff)) };
    const setRows = (rows) => superDb.rpc('set_role_permissions', { p_tenant_id: probe, p_rows: rows });
    const addDoc = (client, title) => client.from('documents').insert({ tenant_id: probe, title, content: 'probe' }).select('id');
    const promo = (client) =>
      client.from('promos').insert({ tenant_id: probe, name: 'Probe', kind: 'fixed', value: 100, valid_from: '2026-01-01', valid_to: '2026-12-31' }).select('id');

    // 197
    {
      const before = await addDoc(db.owner, 'by default');
      const set = await setRows([{ role: 'owner', permission: 'documents:write', allowed: false }, { role: 'admin', permission: 'documents:write', allowed: false }]);
      const ownerAfter = await addDoc(db.owner, 'refused');
      const adminAfter = await addDoc(db.admin, 'refused');
      const ownerReads = await db.owner.from('documents').select('id').eq('tenant_id', probe);
      const { data: canWrite } = await db.owner.rpc('app_can', { p_permission: 'documents:write' });
      const { data: canRead } = await db.owner.rpc('app_can', { p_permission: 'documents:read' });
      const { count } = await supabase.from('documents').select('id', { count: 'exact', head: true }).eq('tenant_id', probe);
      check(
        !before.error && before.data?.length === 1 && !set.error && set.data === 2
          && !!ownerAfter.error && !!adminAfter.error && ownerReads.data?.length === 1 && canWrite === false && canRead === true && count === 1,
        'role permissions: the owner adds a document by default; with documents:write taken from owner and admin both are refused, the owner still reads, app_can() agrees',
        `before ${before.error?.message ?? 'ok'} · set ${set.error?.message ?? set.data} · owner ${ownerAfter.error?.message ?? 'ADDED'} · admin ${adminAfter.error?.message ?? 'ADDED'} · reads ${ownerReads.data?.length} · can write ${canWrite} read ${canRead} · rows ${count}`,
      );
    }

    // 198
    {
      const refused = await promo(db.staff);
      const set = await setRows([{ role: 'staff', permission: 'promos:write', allowed: true }]);
      const granted = await promo(db.staff);
      check(
        !!refused.error && !set.error && !granted.error && granted.data?.length === 1,
        'role permissions: staff cannot add a promo by default; granted promos:write, it can (and the earlier owner rows were replaced)',
        `default ${refused.error?.message ?? 'ADDED'} · set ${set.error?.message ?? set.data} · granted ${granted.error?.message ?? granted.data?.length}`,
      );
    }

    // 199
    {
      const set = await setRows([{ role: 'staff', permission: 'members:manage', allowed: true }]);
      const extra = await user();
      const add = await db.staff.from('memberships').insert({ user_id: extra, tenant_id: probe, role: 'staff' }).select('user_id');
      const { data: canManage } = await db.staff.rpc('app_can', { p_permission: 'members:manage' });
      const fixed = await setRows([{ role: 'admin', permission: 'payments:write', allowed: false }]);
      check(
        !set.error && (!!add.error || (add.data ?? []).length === 0) && canManage === false && fixed.error?.code === '23514',
        'role permissions: a grant Postgres cannot honour does nothing (staff + members:manage adds no member, app_can false); a fixed permission is refused (23514)',
        `set ${set.error?.message ?? set.data} · add ${add.error?.message ?? add.data?.length} · app_can ${canManage} · fixed ${fixed.error?.code ?? 'STORED'}`,
      );
    }

    // 200
    {
      const before = (await supabase.from('role_permissions').select('permission').eq('tenant_id', probe)).data?.length;
      const viaFunction = await db.owner.rpc('set_role_permissions', { p_tenant_id: probe, p_rows: [] });
      const direct = await db.owner.from('role_permissions').insert({ tenant_id: probe, role: 'owner', permission: 'promos:read', allowed: false }).select('role');
      const after = (await supabase.from('role_permissions').select('permission').eq('tenant_id', probe)).data?.length;
      check(
        viaFunction.error?.code === '42501' && !!direct.error && before === after && before === 1,
        "role permissions: only a super user sets them: the owner's function call is 42501, its insert refused, the row count unchanged",
        `function ${viaFunction.error?.code ?? 'RAN'} · insert ${direct.error?.message ?? 'WROTE'} · rows ${before} → ${after}`,
      );
    }

    // 201
    {
      const doc = await superDb.from('documents').insert({ tenant_id: probe, title: 'from the platform', content: 'probe' }).select('id').single();
      const chunk = doc.data
        ? await superDb.from('chunks').insert({ tenant_id: probe, document_id: doc.data.id, chunk_index: 0, content: 'probe', embedding: `[${new Array(VECTOR_DIMENSIONS).fill(0).join(',')}]` }).select('id')
        : { error: { message: 'no document' } };
      const read = await superDb.from('chunks').select('id').eq('tenant_id', probe);
      const gone = await superDb.from('documents').delete({ count: 'exact' }).eq('tenant_id', probe).eq('id', doc.data?.id ?? 0);
      const { count: chunksLeft } = await supabase.from('chunks').select('id', { count: 'exact', head: true }).eq('tenant_id', probe);
      check(
        !doc.error && !chunk.error && read.data?.length === 1 && gone.count === 1 && chunksLeft === 0,
        'role permissions: a super user adds a document and its chunk for a tenant, reads it, and deletes it (the chunk goes with it)',
        `doc ${doc.error?.message ?? 'ok'} · chunk ${chunk.error?.message ?? 'ok'} · read ${read.data?.length} · deleted ${gone.count} · chunks left ${chunksLeft}`,
      );
    }
  } catch (error) {
    check(false, 'role permissions: setup', error.message);
  } finally {
    if (probe) await supabase.from('tenants').delete().eq('id', probe);
    for (const id of users) {
      await supabase.from('platform_admins').delete().eq('user_id', id);
      await supabase.auth.admin.deleteUser(id);
    }
  }
}

// --- schema-legal.sql (D-129 – D-131): consent, the DPA gate, retention -------
// On THROWAWAY tenants (deleted at the end with everything they own):
// 202. request_booking_with_consent(): an old policy version is refused
//      (23514); the current one books and the stay records it; plain
//      request_booking() leaves the stay without consent (the twin);
// 203. the DPA gate: a platform token cannot switch bookings on for a tenant
//      with no DPA date (23514), can once it has one; service_role is exempt;
// 204. remove_guest_details(): refused to a chat token; for service_role it
//      clears an ENDED stay and leaves a future one, then (a later cut-off)
//      clears a WEB stay too, which bookings_web_request now allows;
// 205. chats_older_than(): refused to a chat token; lists the old chat and
//      not the recent one; deleting it takes its messages (counted);
// 206. tenant_public() states the privacy contact and periods to anon; a bad
//      email and a 10-day retention are refused (23514).
{
  const users = [];
  const probes = [];
  try {
    const tenant = async (extra = {}) => {
      const { data, error } = await supabase.from('tenants').insert({ slug: `legal-${randomBytes(3).toString('hex')}`, business_name: 'Legal Probe', assistant_name: 'Probe', ...extra }).select('id, slug').single();
      if (error) throw new Error(`tenant: ${error.message}`);
      probes.push(data.id);
      return data;
    };
    const probe = await tenant({ policy_version: '3' });
    const app = await supabase.from('tenant_applications').insert({ tenant_id: probe.id, application_key: 'bookings', config: { timezone: 'Asia/Manila' } });
    const { data: unit } = await supabase.from('units').insert({ tenant_id: probe.id, name: 'Room', capacity: 4, sort_order: 1, active: true }).select('id').single();
    const { data: slot } = await supabase.from('slots').insert({ tenant_id: probe.id, name: 'Day', start_time: '08:00', duration: '8 hours' }).select('id').single();
    const rate = await supabase.from('unit_rates').insert({ tenant_id: probe.id, unit_id: unit.id, slot_id: slot.id, weekday_price: 100000, weekend_price: 100000 });
    if (rate.error) throw new Error(`rate: ${rate.error.message}`);
    const chatDb = asToken(chatToken(probe.id));
    const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    const args = (d) => ({
      p_tenant_id: probe.id, p_slot_id: slot.id, p_unit_ids: [unit.id], p_guests: [1], p_check_in: d, p_nights: 1,
      p_name: 'Legal Probe', p_phone: `09${String(Date.now()).slice(-9)}`, p_email: `legal-${randomUUID()}@example.com`, p_notes: 'a note', p_promo_code: null,
    });
    const stayOf = async (reference) => (await supabase.from('stays').select('group_id, consent_version, consented_at').eq('tenant_id', probe.id).eq('reference', reference).single()).data;

    // 202
    let webRef = null;
    {
      const old = await chatDb.rpc('request_booking_with_consent', { ...args(day(30)), p_consent_version: '2' });
      const current = await chatDb.rpc('request_booking_with_consent', { ...args(day(31)), p_consent_version: '3' });
      webRef = current.data?.[0]?.reference ?? null;
      const plain = await chatDb.rpc('request_booking', args(day(32)));
      const withConsent = webRef ? await stayOf(webRef) : null;
      const without = plain.data?.[0]?.reference ? await stayOf(plain.data[0].reference) : null;
      check(
        !app.error && old.error?.code === '23514' && !current.error && withConsent?.consent_version === '3' && !!withConsent?.consented_at && plain.error?.code === '42501' && without === null,
        'legal: an old policy version is refused (23514); the current one books and the stay records "3" and when; plain request_booking() on a token is refused (42501, D-168)',
        `old ${old.error?.code ?? 'BOOKED'} · current ${current.error?.message ?? webRef} → ${JSON.stringify(withConsent)} · plain ${plain.error?.message ?? 'ok'} → ${without?.consent_version}`,
      );
    }

    // 203
    {
      const { data: s, error: sError } = await supabase.auth.admin.createUser({ email: `legal-${randomUUID()}@example.com`, password: randomBytes(24).toString('base64url'), email_confirm: true });
      if (sError) throw new Error(sError.message);
      users.push(s.user.id);
      await supabase.from('platform_admins').insert({ user_id: s.user.id });
      const superDb = asToken(platformToken(s.user.id));
      const bare = await tenant();
      const refused = await superDb.from('tenant_applications').insert({ tenant_id: bare.id, application_key: 'bookings', config: { timezone: 'Asia/Manila' } }).select('tenant_id');
      await supabase.from('tenants').update({ dpa_signed_on: '2026-10-01' }).eq('id', bare.id);
      const allowed = await superDb.from('tenant_applications').insert({ tenant_id: bare.id, application_key: 'bookings', config: { timezone: 'Asia/Manila' } }).select('tenant_id');
      check(
        refused.error?.code === '23514' && /data processing agreement/.test(refused.error.message) && !allowed.error && allowed.data?.length === 1 && !app.error,
        'legal: the platform cannot switch bookings on without a DPA date (23514, in words), can with one; service_role is exempt (the probe above)',
        `no DPA ${refused.error?.code ?? 'SWITCHED ON'} · with DPA ${allowed.error?.message ?? allowed.data?.length} · service ${app.error?.message ?? 'ok'}`,
      );
    }

    // 204
    {
      const asChat = await chatDb.rpc('remove_guest_details', { p_tenant_id: probe.id, p_before: day(0) });
      const past = await supabase.from('bookings').insert({ tenant_id: probe.id, unit_id: unit.id, slot_id: slot.id, booked_date: day(-400), guest_name: 'Old Guest', guest_phone: '09170000000', status: 'confirmed' }).select('id, group_id').single();
      const first = await supabase.rpc('remove_guest_details', { p_tenant_id: probe.id, p_before: day(-30) });
      const oldRow = past.data ? (await supabase.from('bookings').select('guest_name, guest_phone, guest_removed_at').eq('id', past.data.id).single()).data : null;
      const webGroup = webRef ? (await stayOf(webRef)).group_id : null;
      const webBefore = (await supabase.from('bookings').select('guest_name').eq('tenant_id', probe.id).eq('group_id', webGroup).single()).data;
      const second = await supabase.rpc('remove_guest_details', { p_tenant_id: probe.id, p_before: day(400) });
      const webAfter = (await supabase.from('bookings').select('guest_name, guest_email, notes, guest_removed_at, price').eq('tenant_id', probe.id).eq('group_id', webGroup).single()).data;
      check(
        !!asChat.error && !past.error && first.data === 1 && oldRow?.guest_name === 'Removed' && oldRow.guest_phone === null && !!oldRow.guest_removed_at
          && webBefore?.guest_name === 'Legal Probe' && !second.error && second.data >= 1 && webAfter?.guest_email === null && webAfter.notes === null && !!webAfter.guest_removed_at && webAfter.price > 0,
        "legal: remove_guest_details() is refused to a chat token; it clears an ended stay (1 row) and leaves a future one; a later cut-off clears a web stay too, its price kept",
        `chat ${asChat.error?.code ?? 'RAN'} · past ${past.error?.message ?? 'ok'} · first ${first.error?.message ?? first.data} → ${JSON.stringify(oldRow)} · web before ${webBefore?.guest_name} · second ${second.error?.message ?? second.data} → ${JSON.stringify(webAfter)}`,
      );
    }

    // 205
    {
      const old = await supabase.from('conversations').insert({ tenant_id: probe.id, created_at: new Date(Date.now() - 500 * 86400000).toISOString() }).select('id').single();
      const fresh = await supabase.from('conversations').insert({ tenant_id: probe.id }).select('id').single();
      const oldMsg = await supabase.from('messages').insert({ tenant_id: probe.id, conversation_id: old.data?.id, role: 'user', content: 'old', created_at: new Date(Date.now() - 500 * 86400000).toISOString() });
      const freshMsg = await supabase.from('messages').insert({ tenant_id: probe.id, conversation_id: fresh.data?.id, role: 'user', content: 'new' });
      const asChat = await chatDb.rpc('chats_older_than', { p_tenant_id: probe.id, p_before: new Date(Date.now() - 365 * 86400000).toISOString() });
      const listed = await supabase.rpc('chats_older_than', { p_tenant_id: probe.id, p_before: new Date(Date.now() - 365 * 86400000).toISOString() });
      const gone = await supabase.from('conversations').delete({ count: 'exact' }).eq('tenant_id', probe.id).in('id', (listed.data ?? []).map((c) => c.id));
      const { count: messagesLeft } = await supabase.from('messages').select('id', { count: 'exact', head: true }).eq('tenant_id', probe.id);
      check(
        !old.error && !oldMsg.error && !freshMsg.error && !!asChat.error && listed.data?.length === 1 && listed.data[0].id === old.data.id && gone.count === 1 && messagesLeft === 1,
        'legal: chats_older_than() is refused to a chat token; it lists the old chat and not the recent one; deleting it takes its message (1 left)',
        `chat ${asChat.error?.code ?? 'RAN'} · listed ${listed.error?.message ?? listed.data?.length} · deleted ${gone.count} · messages left ${messagesLeft} · inserts ${old.error?.message ?? 'ok'}/${oldMsg.error?.message ?? 'ok'}`,
      );
    }

    // 206
    {
      await supabase.from('tenants').update({ privacy_contact_name: 'Data Protection Officer', privacy_contact_email: 'dpo@example.com' }).eq('id', probe.id);
      const { data: pub } = await anonClient().rpc('tenant_public', { p_slug: probe.slug });
      const badEmail = await supabase.from('tenants').update({ privacy_contact_email: 'not an email' }).eq('id', probe.id);
      const shortKeep = await supabase.from('tenants').update({ chat_retention_days: 10 }).eq('id', probe.id);
      check(
        pub?.[0]?.privacy_contact_email === 'dpo@example.com' && pub[0].policy_version === '3' && pub[0].chat_retention_days === 365 && pub[0].guest_retention_days === 1095
          && !('dpa_signed_on' in pub[0]) && badEmail.error?.code === '23514' && shortKeep.error?.code === '23514',
        'legal: tenant_public() states the privacy contact, version and periods to anon (never the DPA date); a bad email and a 10-day retention are 23514',
        `${JSON.stringify(pub?.[0] && { email: pub[0].privacy_contact_email, v: pub[0].policy_version, chat: pub[0].chat_retention_days, guest: pub[0].guest_retention_days, dpa: 'dpa_signed_on' in pub[0] })} · email ${badEmail.error?.code ?? 'STORED'} · days ${shortKeep.error?.code ?? 'STORED'}`,
      );
    }
  } catch (error) {
    check(false, 'legal: setup', error.message);
  } finally {
    for (const id of probes) await supabase.from('tenants').delete().eq('id', id);
    for (const id of users) {
      await supabase.from('platform_admins').delete().eq('user_id', id);
      await supabase.auth.admin.deleteUser(id);
    }
  }
}

// --- schema-stay-notes.sql (D-132): staff notes on a stay ----------------------
// On a THROWAWAY tenant (and a second one, the stranger), deleted at the end:
// 207. a staff member adds two notes to one stay (author = itself, by
//      default) and reads both; a colleague reads them too (the positive twin);
// 208. a note in someone else's name is refused, and so is one from a chat
//      token and from the other tenant's owner, who also read 0 (RLS alone);
// 209. a colleague's delete of my note removes 0 rows; my own removes 1;
// 210. staff whose role lost bookings:write (D-128) cannot add one; an admin
//      whose role lost bookings:read reads 0 (and before, 1: trap 12);
// 211. retention: clearing the stay's guest (guest_removed_at) deletes its notes.
{
  const users = [];
  const probes = [];
  try {
    const tenant = async () => {
      const { data, error } = await supabase.from('tenants').insert({ slug: `notes-${randomBytes(3).toString('hex')}`, business_name: 'Notes Probe', assistant_name: 'Probe' }).select('id, slug').single();
      if (error) throw new Error(`tenant: ${error.message}`);
      probes.push(data.id);
      return data;
    };
    const member = async (tenantId, role) => {
      const { data, error } = await supabase.auth.admin.createUser({ email: `notes-${randomUUID()}@example.com`, password: randomBytes(24).toString('base64url'), email_confirm: true });
      if (error) throw new Error(error.message);
      users.push(data.user.id);
      const m = await supabase.from('memberships').insert({ user_id: data.user.id, tenant_id: tenantId, role });
      if (m.error) throw new Error(`membership: ${m.error.message}`);
      return { id: data.user.id, db: asToken(staffToken(tenantId, data.user.id)) };
    };
    const probe = await tenant();
    const other = await tenant();
    const app = await supabase.from('tenant_applications').insert({ tenant_id: probe.id, application_key: 'bookings', config: { timezone: 'Asia/Manila' } });
    if (app.error) throw new Error(`app: ${app.error.message}`);
    const { data: unit } = await supabase.from('units').insert({ tenant_id: probe.id, name: 'Room', capacity: 4, sort_order: 1, active: true }).select('id').single();
    const { data: slot } = await supabase.from('slots').insert({ tenant_id: probe.id, name: 'Day', start_time: '08:00', duration: '8 hours' }).select('id').single();
    const stay = await supabase.from('bookings').insert({ tenant_id: probe.id, unit_id: unit.id, slot_id: slot.id, booked_date: '2026-01-10', guest_name: 'Notes Guest', status: 'confirmed' }).select('id, group_id').single();
    if (stay.error) throw new Error(`booking: ${stay.error.message}`);
    const groupId = stay.data.group_id;
    const me = await member(probe.id, 'staff');
    const colleague = await member(probe.id, 'admin');
    const stranger = await member(other.id, 'owner');
    const notesOf = (db) => db.from('stay_notes').select('id, author, body').eq('tenant_id', probe.id).eq('group_id', groupId).order('id');
    const add = (db, body, extra = {}) => db.from('stay_notes').insert({ tenant_id: probe.id, group_id: groupId, body, ...extra }).select('id, author');

    // 207
    let mine = [];
    {
      const a = await add(me.db, 'Asked for an early check-in');
      const b = await add(me.db, 'Paid the balance in cash');
      mine = [...(a.data ?? []), ...(b.data ?? [])];
      const own = await notesOf(me.db);
      const theirs = await notesOf(colleague.db);
      check(
        !a.error && !b.error && mine.length === 2 && mine.every((n) => n.author === me.id) && own.data?.length === 2 && theirs.data?.length === 2,
        'stay notes: staff add two notes to one stay, authored as themselves by default; they and a colleague read both',
        `adds ${a.error?.message ?? 'ok'}/${b.error?.message ?? 'ok'} · own author ${mine.map((n) => n.author === me.id).join(',')} · read ${own.data?.length}/${theirs.data?.length}`,
      );
    }

    // 208
    {
      const forged = await add(me.db, 'in your name', { author: colleague.id });
      const chat = await add(asToken(chatToken(probe.id)), 'from the chat');
      const chatRead = await notesOf(asToken(chatToken(probe.id)));
      const foreign = await add(stranger.db, 'from next door');
      const foreignRead = await notesOf(stranger.db);
      check(
        forged.error?.code === '42501' && chat.error?.code === '42501' && chatRead.data?.length === 0 && foreign.error?.code === '42501' && foreignRead.data?.length === 0,
        "stay notes: a note in a colleague's name, one from a chat token and one from another tenant's owner are refused (42501); neither token reads any",
        `forged ${forged.error?.code ?? 'STORED'} · chat ${chat.error?.code ?? 'STORED'} reads ${chatRead.data?.length} · stranger ${foreign.error?.code ?? 'STORED'} reads ${foreignRead.data?.length}`,
      );
    }

    // 209
    {
      const byColleague = await colleague.db.from('stay_notes').delete().eq('tenant_id', probe.id).eq('id', mine[0]?.id).select('id');
      const byMe = await me.db.from('stay_notes').delete().eq('tenant_id', probe.id).eq('id', mine[0]?.id).select('id');
      const left = await notesOf(supabase);
      check(
        !byColleague.error && byColleague.data?.length === 0 && !byMe.error && byMe.data?.length === 1 && left.data?.length === 1,
        'stay notes: a colleague (an admin) deletes 0 of my notes; I delete my own (1); 1 note is left',
        `colleague ${byColleague.error?.message ?? byColleague.data?.length} · me ${byMe.error?.message ?? byMe.data?.length} · left ${left.data?.length}`,
      );
    }

    // 210
    {
      const before = await notesOf(colleague.db);
      const rows = await supabase.from('role_permissions').insert([
        { tenant_id: probe.id, role: 'staff', permission: 'bookings:write', allowed: false },
        { tenant_id: probe.id, role: 'admin', permission: 'bookings:read', allowed: false },
      ]);
      const refused = await add(me.db, 'without bookings:write');
      const blind = await notesOf(colleague.db);
      const stillReads = await notesOf(me.db);
      await supabase.from('role_permissions').delete().eq('tenant_id', probe.id);
      check(
        !rows.error && before.data?.length === 1 && refused.error?.code === '42501' && blind.data?.length === 0 && stillReads.data?.length === 1,
        'stay notes: staff without bookings:write (a tenant override) cannot add one (42501) and still read 1; an admin without bookings:read reads 0 (1 before)',
        `rows ${rows.error?.message ?? 'ok'} · admin before ${before.data?.length} · add ${refused.error?.code ?? 'STORED'} · admin after ${blind.data?.length} · staff reads ${stillReads.data?.length}`,
      );
    }

    // 211
    {
      const before = await notesOf(supabase);
      const removed = await supabase.rpc('remove_guest_details', { p_tenant_id: probe.id, p_before: '2026-02-01' });
      const after = await notesOf(supabase);
      check(
        before.data?.length === 1 && !removed.error && removed.data === 1 && after.data?.length === 0,
        "stay notes: remove_guest_details() on the ended stay (1 row) deletes its notes too (1 → 0)",
        `before ${before.data?.length} · removed ${removed.error?.message ?? removed.data} · after ${after.data?.length}`,
      );
    }
  } catch (error) {
    check(false, 'stay notes: setup', error.message);
  } finally {
    for (const id of probes) await supabase.from('tenants').delete().eq('id', id);
    for (const id of users) await supabase.auth.admin.deleteUser(id);
  }
}

// --- schema-room-inventory.sql (D-133): a room type has several rooms ---------
// On THROWAWAY tenants, deleted at the end (which is also the cascade check):
// 212. the backfill: every unit has a room and every booking names one; a new
//      unit gets ONE room named like it, and the room follows a rename;
// 213. RLS: a chat token reads its tenant's rooms (2) and another tenant's
//      none; a chat token, a staff member (no rooms:write) and another
//      tenant's admin cannot add one (42501); an admin can, and cannot move
//      a room to another unit (the column grant);
// 214. the constraint is per ROOM: a type with 2 rooms takes two confirmed
//      bookings of one slot on one date, in two rooms; the third is 23P01;
// 215. one statement of 3 nights lands in ONE room; one statement of 2 rooms
//      × 2 nights keeps each of its 2 rooms on both nights;
// 216. a row may name its room: one of its unit's is kept; another unit's and
//      a retired one are 23514 (the assigner says so first; the FK
//      bookings_room_fk stands behind it);
// 217. retire and delete: a room with an upcoming booking is not retired, a
//      spare one is, the last active one is not; a booked room is not
//      deleted (23503), an unbooked spare is;
// 218. a whole-resort unit keeps ONE active room (23514 on a second).
{
  const users = [];
  const probes = [];
  try {
    const tenant = async (bookingType) => {
      const { data, error } = await supabase.from('tenants').insert({ slug: `rooms-${randomBytes(3).toString('hex')}`, business_name: 'Rooms Probe', assistant_name: 'Probe' }).select('id').single();
      if (error) throw new Error(`tenant: ${error.message}`);
      probes.push(data.id);
      const app = await supabase.from('tenant_applications').insert({ tenant_id: data.id, application_key: 'bookings', config: { timezone: 'Asia/Manila', booking_type: bookingType } });
      if (app.error) throw new Error(`app: ${app.error.message}`);
      return data.id;
    };
    const member = async (tenantId, role) => {
      const { data, error } = await supabase.auth.admin.createUser({ email: `rooms-${randomUUID()}@example.com`, password: randomBytes(24).toString('base64url'), email_confirm: true });
      if (error) throw new Error(error.message);
      users.push(data.user.id);
      const m = await supabase.from('memberships').insert({ user_id: data.user.id, tenant_id: tenantId, role });
      if (m.error) throw new Error(`membership: ${m.error.message}`);
      return asToken(staffToken(tenantId, data.user.id));
    };
    const one = async (q, what) => {
      const { data, error } = await q;
      if (error) throw new Error(`${what}: ${error.message}`);
      return data;
    };

    const probe = await tenant('per_room');
    const other = await tenant('per_room');
    const resort = await tenant('whole_resort');
    const { id: night } = await one(supabase.from('slots').insert({ tenant_id: probe, name: 'Overnight', start_time: '14:00', duration: '22 hours' }).select('id').single(), 'slot');
    const unit = await one(supabase.from('units').insert({ tenant_id: probe, name: 'Casa', capacity: 3, sort_order: 1, active: true }).select('id').single(), 'unit');
    const loft = await one(supabase.from('units').insert({ tenant_id: probe, name: 'Loft', capacity: 2, sort_order: 2, active: true }).select('id').single(), 'unit');
    await one(supabase.from('unit_rates').insert([
      { tenant_id: probe, unit_id: unit.id, slot_id: night, weekday_price: 300000, weekend_price: 400000 },
      { tenant_id: probe, unit_id: loft.id, slot_id: night, weekday_price: 500000, weekend_price: 600000 },
    ]), 'rates');
    const { id: otherUnit } = await one(supabase.from('units').insert({ tenant_id: other, name: 'Elsewhere', capacity: 2, sort_order: 1, active: true }).select('id').single(), 'unit');
    const roomsOf = (db, tenantId, unitId) => db.from('unit_rooms').select('id, name, active').eq('tenant_id', tenantId).eq('unit_id', unitId).order('sort_order').order('id');
    const book = (db, rows) => db.from('bookings').insert(rows.map((r) => ({ tenant_id: probe, unit_id: unit.id, slot_id: night, guest_name: 'Rooms Guest', guest_count: 2, status: 'confirmed', ...r }))).select('id, room_id, booked_date');
    const admin = await member(probe, 'admin');
    const staff = await member(probe, 'staff');
    const strangerAdmin = await member(other, 'admin');

    // 212
    {
      const noRoom = await supabase.from('units').select('id, unit_rooms(id)').limit(10000);
      const unitsWithout = (noRoom.data ?? []).filter((u) => u.unit_rooms.length === 0).length;
      const bookingsWithout = await supabase.from('bookings').select('id', { count: 'exact', head: true }).is('room_id', null);
      const first = await roomsOf(supabase, probe, unit.id);
      await one(supabase.from('units').update({ name: 'Casa Uno' }).eq('id', unit.id), 'rename');
      const renamed = await roomsOf(supabase, probe, unit.id);
      check(
        !noRoom.error && unitsWithout === 0 && bookingsWithout.count === 0 && first.data?.length === 1 && first.data[0].name === 'Casa' && renamed.data?.[0]?.name === 'Casa Uno',
        'room inventory: every unit has a room, every booking names one; a new unit gets ONE room named like it, which follows a rename',
        `units without ${unitsWithout} of ${noRoom.data?.length} · bookings without ${bookingsWithout.count} · new unit's rooms ${first.data?.map((r) => r.name).join(',')} · after rename ${renamed.data?.[0]?.name}`,
      );
    }

    // 213
    {
      const byAdmin = await admin.from('unit_rooms').insert({ tenant_id: probe, unit_id: unit.id, name: 'Casa Uno 2', sort_order: 1 }).select('id');
      const chat = await asToken(chatToken(probe)).from('unit_rooms').insert({ tenant_id: probe, unit_id: unit.id, name: 'from chat' });
      const byStaff = await staff.from('unit_rooms').insert({ tenant_id: probe, unit_id: unit.id, name: 'from staff' });
      const byStranger = await strangerAdmin.from('unit_rooms').insert({ tenant_id: probe, unit_id: unit.id, name: 'from next door' });
      const chatReads = await roomsOf(asToken(chatToken(probe)), probe, unit.id);
      const foreignReads = await asToken(chatToken(other)).from('unit_rooms').select('id').eq('tenant_id', probe);
      const moved = await admin.from('unit_rooms').update({ unit_id: loft.id }).eq('id', byAdmin.data?.[0]?.id ?? 0);
      check(
        !byAdmin.error && byAdmin.data?.length === 1 && chat.error?.code === '42501' && byStaff.error?.code === '42501' && byStranger.error?.code === '42501' &&
          chatReads.data?.length === 2 && foreignReads.data?.length === 0 && moved.error?.code === '42501',
        "room inventory: an admin adds a room; a chat token, staff (no rooms:write) and another tenant's admin cannot (42501); a chat token reads its 2 and another's 0; a room cannot move to another unit",
        `admin ${byAdmin.error?.message ?? 'ok'} · chat ${chat.error?.code ?? 'STORED'} · staff ${byStaff.error?.code ?? 'STORED'} · stranger ${byStranger.error?.code ?? 'STORED'} · reads ${chatReads.data?.length}/${foreignReads.data?.length} · move ${moved.error?.code ?? 'ALLOWED'}`,
      );
    }

    // 214
    {
      const a = await book(admin, [{ booked_date: '2027-03-01' }]);
      const b = await book(admin, [{ booked_date: '2027-03-01' }]);
      const c = await book(admin, [{ booked_date: '2027-03-01' }]);
      const rooms = [a.data?.[0]?.room_id, b.data?.[0]?.room_id];
      check(
        !a.error && !b.error && rooms[0] && rooms[1] && rooms[0] !== rooms[1] && c.error?.code === '23P01',
        'room inventory: a type with 2 rooms takes 2 confirmed bookings of one slot and date, in 2 rooms; the third is refused (23P01)',
        `first ${a.error?.message ?? rooms[0]} · second ${b.error?.message ?? rooms[1]} · third ${c.error?.code ?? 'STORED'}`,
      );
    }

    // 215
    {
      // One group per statement, as createStaffStay sends it: the assigner's
      // "the room this stay had last night" is keyed on the group.
      const stayGroup = randomUUID();
      const pairGroup = randomUUID();
      const stay = await book(admin, ['2027-04-05', '2027-04-06', '2027-04-07'].map((d) => ({ booked_date: d, group_id: stayGroup })));
      const pair = await book(admin, ['2027-05-10', '2027-05-10', '2027-05-11', '2027-05-11'].map((d) => ({ booked_date: d, group_id: pairGroup })));
      const stayRooms = new Set((stay.data ?? []).map((r) => r.room_id));
      const byNight = (d) => (pair.data ?? []).filter((r) => r.booked_date === d).map((r) => r.room_id).sort().join(',');
      check(
        !stay.error && stay.data?.length === 3 && stayRooms.size === 1 && !pair.error && pair.data?.length === 4 && new Set(byNight('2027-05-10').split(',')).size === 2 && byNight('2027-05-10') === byNight('2027-05-11'),
        'room inventory: one statement of 3 nights lands in ONE room; 2 rooms × 2 nights keep the same 2 rooms on both nights',
        `stay ${stay.error?.message ?? [...stayRooms].join(',')} · pair night 1 [${byNight('2027-05-10')}] night 2 [${byNight('2027-05-11')}]${pair.error ? ' ' + pair.error.message : ''}`,
      );
    }

    const rooms = (await roomsOf(supabase, probe, unit.id)).data ?? [];
    const loftRoom = (await roomsOf(supabase, probe, loft.id)).data?.[0];

    // 216
    {
      const named = await book(admin, [{ booked_date: '2027-06-01', room_id: rooms[1]?.id }]);
      const wrongUnit = await book(admin, [{ booked_date: '2027-06-02', room_id: loftRoom?.id }]);
      const spare = await one(supabase.from('unit_rooms').insert({ tenant_id: probe, unit_id: unit.id, name: 'Casa Uno 3', sort_order: 2 }).select('id').single(), 'spare');
      await one(supabase.from('unit_rooms').update({ active: false }).eq('id', spare.id), 'retire spare');
      const retired = await book(admin, [{ booked_date: '2027-06-03', room_id: spare.id }]);
      await supabase.from('unit_rooms').delete().eq('id', spare.id);
      check(
        !named.error && named.data?.[0]?.room_id === rooms[1]?.id && wrongUnit.error?.code === '23514' && retired.error?.code === '23514',
        "room inventory: a booking naming its unit's room keeps it; another unit's room and a retired room are refused (23514)",
        `named ${named.error?.message ?? named.data?.[0]?.room_id + ' of ' + rooms[1]?.id} · other unit ${wrongUnit.error?.code ?? 'STORED'} · retired ${retired.error?.code ?? 'STORED'}`,
      );
    }

    // 217
    {
      const busy = await admin.from('unit_rooms').update({ active: false }).eq('id', rooms[0]?.id).select('id');
      const spare = await one(admin.from('unit_rooms').insert({ tenant_id: probe, unit_id: unit.id, name: 'Casa Uno 4', sort_order: 3 }).select('id').single(), 'spare');
      const retireSpare = await admin.from('unit_rooms').update({ active: false }).eq('id', spare.id).select('id');
      const lastLoft = await admin.from('unit_rooms').update({ active: false }).eq('id', loftRoom?.id).select('id');
      const delBooked = await supabase.from('unit_rooms').delete().eq('id', rooms[0]?.id).select('id');
      const delSpare = await admin.from('unit_rooms').delete().eq('id', spare.id).select('id');
      check(
        busy.error?.code === '23514' && !retireSpare.error && retireSpare.data?.length === 1 && lastLoft.error?.code === '23514' && delBooked.error?.code === '23503' && !delSpare.error && delSpare.data?.length === 1,
        'room inventory: a room with an upcoming booking is not retired (23514), a spare is; the last active room is not (23514); a booked room is not deleted (23503), a spare is',
        `busy ${busy.error?.code ?? 'RETIRED'} · spare ${retireSpare.error?.message ?? retireSpare.data?.length} · last ${lastLoft.error?.code ?? 'RETIRED'} · delete booked ${delBooked.error?.code ?? 'DELETED'} · delete spare ${delSpare.error?.message ?? delSpare.data?.length}`,
      );
    }

    // 218
    {
      const { id: property } = await one(supabase.from('units').insert({ tenant_id: resort, name: 'The Property', capacity: 20, sort_order: 1, active: true }).select('id').single(), 'property');
      const second = await supabase.from('unit_rooms').insert({ tenant_id: resort, unit_id: property, name: 'Annex' });
      const count = await roomsOf(supabase, resort, property);
      check(
        second.error?.code === '23514' && count.data?.length === 1,
        'room inventory: a whole-resort unit keeps ONE active room; a second is refused (23514)',
        `second ${second.error?.code ?? 'STORED'} · rooms ${count.data?.length}`,
      );
    }
  } catch (error) {
    check(false, 'room inventory: setup', error.message);
  } finally {
    for (const id of probes) {
      const { error } = await supabase.from('tenants').delete().eq('id', id);
      if (error) check(false, 'room inventory: a probe tenant deletes with its rooms and bookings', error.message);
    }
    for (const id of users) await supabase.auth.admin.deleteUser(id);
  }
}

// --- schema-room-counts.sql (D-133): "taken" is a count of rooms --------------
// On a THROWAWAY per_room tenant with one type of 2 rooms, deleted at the end:
// 219. availability counts: 1 of 2 booked is open (rooms_free 1 of 2), 2 of 2
//      is taken (0 of 2), in check_availability and check_room_availability;
// 220. request_booking() (a chat token) names the type twice: 2 rooms × 2
//      nights, each room kept on both nights; three times is refused in
//      words; twice on a night with 1 free room is 23P01, once is fine;
// 221. a staff pending row: on 1 free of 2 it is born in the free room; on
//      0 free it is 23P01 "every <type>"; a stay of 2 rows on 1 free room is
//      23P01 and writes nothing;
// 222. Confirm re-picks: a pending row whose room was confirmed for someone
//      else since moves to the free room; with none free, Confirm is 23P01.
// 223. the staff views count ROOMS (schema-room-views.sql, Phase 4): on a
//      type of 2 rooms with 1 confirmed, calendar_slots() is open 1 of 2;
//      tenant_dashboard()'s occupancy divides by the 2 rooms, not the 1 type,
//      and "would clash" counts two pending stays on 2 rooms as none, and
//      both once a third stay is confirmed there.
{
  const users = [];
  let probe = null;
  try {
    const one = async (q, what) => {
      const { data, error } = await q;
      if (error) throw new Error(`${what}: ${error.message}`);
      return data;
    };
    probe = (await one(supabase.from('tenants').insert({ slug: `counts-${randomBytes(3).toString('hex')}`, business_name: 'Counts Probe', assistant_name: 'Probe' }).select('id').single(), 'tenant')).id;
    await one(supabase.from('tenant_applications').insert({ tenant_id: probe, application_key: 'bookings', config: { timezone: 'Asia/Manila', booking_type: 'per_room' } }), 'app');
    const { id: night } = await one(supabase.from('slots').insert({ tenant_id: probe, name: 'Overnight', start_time: '14:00', duration: '22 hours', nightly: true }).select('id').single(), 'slot');
    const { id: casa } = await one(supabase.from('units').insert({ tenant_id: probe, name: 'Casa', capacity: 3, sort_order: 1, active: true }).select('id').single(), 'unit');
    await one(supabase.from('unit_rates').insert({ tenant_id: probe, unit_id: casa, slot_id: night, weekday_price: 300000, weekend_price: 400000 }), 'rate');
    await one(supabase.from('unit_rooms').insert({ tenant_id: probe, unit_id: casa, name: 'Casa 2', sort_order: 1 }), 'second room');
    const { data: created, error: userError } = await supabase.auth.admin.createUser({ email: `counts-${randomUUID()}@example.com`, password: randomBytes(24).toString('base64url'), email_confirm: true });
    if (userError) throw new Error(userError.message);
    users.push(created.user.id);
    await one(supabase.from('memberships').insert({ user_id: created.user.id, tenant_id: probe, role: 'admin' }), 'membership');
    const admin = asToken(staffToken(probe, created.user.id));
    const chat = asToken(chatToken(probe));
    const insert = (rows) => admin.from('bookings').insert(rows.map((r) => ({ tenant_id: probe, unit_id: casa, slot_id: night, guest_name: 'Counts Guest', guest_count: 2, status: 'confirmed', ...r }))).select('id, room_id, booked_date, status');
    const avail = async (day) => {
      const plain = await chat.rpc('check_availability', { p_tenant_id: probe, p_from: day, p_to: day });
      const priced = await chat.rpc('check_room_availability', { p_tenant_id: probe, p_from: day, p_to: day, p_slot: null, p_unit: null, p_guests: null });
      const r = priced.data?.[0];
      return `${plain.data?.[0]?.status ?? plain.error?.message}|${r ? `${r.status} ${r.rooms_free}/${r.rooms_total}` : priced.error?.message}`;
    };
    let phone = 0;
    const request = (day, nights, units) => chat.rpc('request_booking_with_consent', {
      p_consent_version: '1', p_tenant_id: probe, p_slot_id: night, p_unit_ids: units, p_guests: units.map(() => 2), p_check_in: day, p_nights: nights,
      p_name: 'Counts Guest', p_phone: `0917${String(1000000 + ++phone)}`, p_email: `counts${phone}@example.com`, p_notes: null, p_promo_code: null,
    });
    const groupRows = (reference) => supabase.from('bookings').select('room_id, booked_date').eq('tenant_id', probe).eq('reference', reference).order('booked_date').order('room_id');

    // 219
    {
      const empty = await avail('2027-07-05');
      await one(insert([{ booked_date: '2027-07-05' }]), 'first');
      const half = await avail('2027-07-05');
      await one(insert([{ booked_date: '2027-07-05' }]), 'second');
      const full = await avail('2027-07-05');
      check(
        empty === 'open|open 2/2' && half === 'open|open 1/2' && full === 'taken|taken 0/2',
        'room counts: a type of 2 rooms is open with 1 booked (1 of 2 free) and taken with 2 (0 of 2), in both availability reads',
        `none ${empty} · one ${half} · two ${full}`,
      );
    }

    // 220
    {
      const two = await request('2027-07-12', 2, [casa, casa]);
      const rows = two.data?.[0] ? (await groupRows(two.data[0].reference)).data ?? [] : [];
      const roomsOn = (d) => rows.filter((r) => r.booked_date === d).map((r) => r.room_id).join(',');
      const three = await request('2027-07-19', 1, [casa, casa, casa]);
      await one(insert([{ booked_date: '2027-07-26' }]), 'one taken');
      const twoOnOne = await request('2027-07-26', 1, [casa, casa]);
      const oneOnOne = await request('2027-07-26', 1, [casa]);
      check(
        !two.error && rows.length === 4 && new Set(roomsOn('2027-07-12').split(',')).size === 2 && roomsOn('2027-07-12') === roomsOn('2027-07-13') &&
          three.error?.code === '22023' && three.error.message === 'Casa has 2 rooms; 3 were asked for' &&
          twoOnOne.error?.code === '23P01' && !oneOnOne.error && oneOnOne.data?.length === 1,
        'room counts: request_booking() takes a type twice (2 rooms × 2 nights, each room kept); three times is refused in words; twice on 1 free room is 23P01, once is fine',
        `two ${two.error?.message ?? `[${roomsOn('2027-07-12')}] [${roomsOn('2027-07-13')}]`} · three ${three.error?.code} "${three.error?.message}" · two on one ${twoOnOne.error?.code ?? 'STORED'} · one on one ${oneOnOne.error?.message ?? oneOnOne.data?.length}`,
      );
    }

    // 221
    {
      const [taken] = await one(insert([{ booked_date: '2027-08-02' }]), 'taken');
      const born = await insert([{ booked_date: '2027-08-02', status: 'pending' }]);
      await one(insert([{ booked_date: '2027-08-02' }]), 'fills');
      const none = await insert([{ booked_date: '2027-08-02', status: 'pending' }]);
      await one(insert([{ booked_date: '2027-08-09' }]), 'one of two');
      const stayGroup = randomUUID();
      const pair = await insert([{ booked_date: '2027-08-09', status: 'pending', group_id: stayGroup }, { booked_date: '2027-08-09', status: 'pending', group_id: stayGroup }]);
      const left = await supabase.from('bookings').select('id', { count: 'exact', head: true }).eq('tenant_id', probe).eq('booked_date', '2027-08-09').eq('status', 'pending');
      check(
        !born.error && born.data?.[0]?.room_id && born.data[0].room_id !== taken.room_id &&
          none.error?.code === '23P01' && none.error.message === 'taken on 2027-08-02: every Casa is already confirmed for that slot' &&
          pair.error?.code === '23P01' && left.count === 0,
        'room counts: a staff pending row is born in the free room; on a full type it is 23P01 "every Casa"; a stay of 2 on 1 free room is 23P01 and writes nothing',
        `born ${born.error?.message ?? `room ${born.data?.[0]?.room_id} (taken ${taken.room_id})`} · full ${none.error?.code} "${none.error?.message}" · pair ${pair.error?.code ?? 'STORED'} · pending left ${left.count}`,
      );
    }

    // 222
    {
      const [p1] = await one(insert([{ booked_date: '2027-08-16', status: 'pending' }]), 'p1');
      const [p2] = await one(insert([{ booked_date: '2027-08-16', status: 'pending' }]), 'p2');
      await one(insert([{ booked_date: '2027-08-16', room_id: p1.room_id }]), 'someone else in p1\'s room');
      const confirm = (id) => admin.from('bookings').update({ status: 'confirmed', decision_note: 'verify: confirm' }).eq('tenant_id', probe).eq('id', id).select('id, room_id, status');
      const first = await confirm(p1.id);
      const second = await confirm(p2.id);
      check(
        p1.room_id !== p2.room_id && !first.error && first.data?.[0]?.status === 'confirmed' && first.data[0].room_id === p2.room_id && second.error?.code === '23P01',
        "room counts: Confirm moves a pending row whose room was confirmed for someone else to the free room; with none free, Confirm is 23P01",
        `p1 room ${p1.room_id}, p2 room ${p2.room_id} · p1 confirmed ${first.error?.message ?? `in room ${first.data?.[0]?.room_id}`} · p2 ${second.error?.code ?? 'CONFIRMED'}`,
      );
    }

    // 223. Dates from the dashboard's own today (the tenant's zone), so the
    //      rows fall inside its 30-day window and its "upcoming" test.
    {
      const dash = async () => one(admin.rpc('tenant_dashboard', { p_tenant_id: probe, p_days: 30 }), 'dashboard');
      const { today } = await dash();
      const plus = (n) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
      await one(insert([{ booked_date: plus(3) }]), 'one of two');
      const cells = await one(admin.rpc('calendar_slots', { p_tenant_id: probe, p_from: plus(3), p_to: plus(3), p_unit_id: casa }), 'calendar');
      const cell = cells.find((c) => c.slot_id === night);
      const before = await dash();
      // 220–222 leave clashing pending stays of their own (2027, still
      // upcoming), so the count is read as a change from here.
      const base = before.bookings?.attention?.clashing;
      await one(insert([{ booked_date: plus(5), status: 'pending' }]), 'pending a');
      await one(insert([{ booked_date: plus(5), status: 'pending' }]), 'pending b');
      const twoPending = (await dash()).bookings?.attention?.clashing;
      await one(insert([{ booked_date: plus(5) }]), 'confirmed beside them');
      const after = await dash();
      const occ = before.bookings?.occupancy;
      check(
        cell?.state === 'open' && cell.rooms_taken === 1 && cell.rooms_total === 2
          && occ?.activeUnits === 2 && occ.roomNights === 1 && occ.percent === 1.7
          && typeof base === 'number' && twoPending === base && after.bookings?.attention?.clashing === base + 2,
        'room counts: the calendar says open 1 of 2; the dashboard divides by 2 rooms (1 room-night = 1.7%), and counts two pending on 2 rooms as no clash, then both once one is confirmed',
        `cell ${cell ? `${cell.state} ${cell.rooms_taken}/${cell.rooms_total}` : '(none)'} · occupancy ${occ ? `${occ.roomNights} of ${occ.activeUnits} rooms = ${occ.percent}%` : '(none)'} · clashing ${base} → ${twoPending} with two pending → ${after.bookings?.attention?.clashing} with one confirmed`,
      );
    }
  } catch (error) {
    check(false, 'room counts: setup', error.message);
  } finally {
    if (probe) {
      const { error } = await supabase.from('tenants').delete().eq('id', probe);
      if (error) check(false, 'room counts: the probe tenant deletes', error.message);
    }
    for (const id of users) await supabase.auth.admin.deleteUser(id);
  }
}

// 225–229. The shared rate limit (schema-rate-limit.sql, plan/rate-limit.md
//          Phase 1, D-137): rate_allow() bumps and judges ONE count in
//          Postgres, on a chat token, under two walls, and sweeps itself.
{
  let probe = null;
  try {
    const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();
    const { data: t, error: tError } = await supabase.from('tenants').insert({ slug: `rate-${randomBytes(3).toString('hex')}`, business_name: 'Rate Probe', assistant_name: 'Probe' }).select('id').single();
    if (tError) throw new Error(`tenant: ${tError.message}`);
    probe = t.id;
    const chat = asToken(chatToken(probe));
    const WINDOW = 600;
    const allow = (key, max = 10, db = chat, tenantId = probe) =>
      db.rpc('rate_allow', { p_tenant_id: tenantId, p_key: key, p_max: max, p_window_seconds: WINDOW });
    const rows = (key) => supabase.from('rate_windows').select('key, window_start, count').eq('tenant_id', probe).eq('key', key);

    // 225. Ten calls are inside, the eleventh is not, and the table holds ONE
    //      row for the key with count 11 (the refusal is counted too; trap 12's
    //      positive twin: the count is in Postgres, not in a process).
    {
      const key = 'chat|probe|10.0.0.1';
      const results = [];
      for (let i = 0; i < 11; i++) results.push(await allow(key));
      const errors = results.filter((r) => r.error).map((r) => r.error.message);
      const verdicts = results.map((r) => r.data);
      const { data: stored } = await rows(key);
      check(
        errors.length === 0 && verdicts.slice(0, 10).every((v) => v === true) && verdicts[10] === false
          && stored?.length === 1 && stored[0].count === 11,
        'rate limit: a chat token is inside for 10 calls and refused on the 11th; the table holds one row for the key, count 11',
        errors[0] ?? `verdicts ${verdicts.map((v) => (v ? 'y' : 'n')).join('')} · rows ${stored?.length} · count ${stored?.[0]?.count}`,
      );
    }

    // 226. Wall 2: the probe's token calling with villa's id is refused in SQL,
    //      and villa gets no row from it.
    {
      const key = 'chat|probe|wall2';
      const { data, error } = await allow(key, 10, chat, villaRow.id);
      const { data: villaRows } = await supabase.from('rate_windows').select('key').eq('tenant_id', villaRow.id).eq('key', key);
      check(
        error?.code === '42501' && data == null && (villaRows ?? []).length === 0,
        "rate limit: another tenant's id on this tenant's token is insufficient_privilege, and that tenant gets no row",
        `${error?.code ?? `data ${data}`} · villa rows ${villaRows?.length}`,
      );
    }

    // 227. No token reads the table: the chat token's select is refused or
    //      empty while the service client sees the rows 225 made.
    {
      const mine = await chat.from('rate_windows').select('key, count').eq('tenant_id', probe);
      const { data: all } = await supabase.from('rate_windows').select('key').eq('tenant_id', probe);
      check(
        (!!mine.error || (mine.data ?? []).length === 0) && (all ?? []).length >= 1,
        'rate limit: a chat token reads nothing from rate_windows (refused or empty) while the service client sees the rows',
        `token ${mine.error?.code ?? `${mine.data?.length} rows`} · service ${all?.length} rows`,
      );
    }

    // 228. The sweep: a row aged three windows on a key is gone after the next
    //      call on that key, and that call starts a fresh count (true).
    {
      const key = 'manage|probe|old';
      const old = new Date(Date.now() - 3 * WINDOW * 1000).toISOString();
      const seeded = await supabase.from('rate_windows').insert({ tenant_id: probe, key, window_start: old, count: 99 });
      if (seeded.error) throw new Error(`seed: ${seeded.error.message}`);
      const { data: verdict, error } = await allow(key);
      const { data: after } = await rows(key);
      check(
        !error && verdict === true && after?.length === 1 && after[0].count === 1 && after[0].window_start !== old,
        'rate limit: a window aged three windows is swept by the next call on its key, which starts a fresh count',
        error?.message ?? `verdict ${verdict} · rows ${after?.length} · count ${after?.[0]?.count}`,
      );
    }

    // 229. Keys do not share a count: a second address on the same tenant is
    //      fresh after the first was refused, and a smaller max is its own.
    {
      const a = await allow('chat|probe|10.0.0.2');
      const b1 = await allow('voice-in|probe|10.0.0.2', 1);
      const b2 = await allow('voice-in|probe|10.0.0.2', 1);
      check(
        a.data === true && b1.data === true && b2.data === false,
        'rate limit: a second address is fresh after the first was refused; a key with max 1 refuses its second call alone',
        `${a.error?.message ?? a.data} · ${b1.error?.message ?? b1.data} · ${b2.error?.message ?? b2.data}`,
      );
    }
  } catch (error) {
    check(false, 'rate limit: setup', error.message);
  } finally {
    if (probe) {
      const { error } = await supabase.from('tenants').delete().eq('id', probe);
      if (error) check(false, 'rate limit: the probe tenant deletes', error.message);
    }
  }
}

// 229f–229k. Revocable sessions (schema-sessions.sql, audit S-6, D-163):
//            a session row per login, valid only for its own user, kind and
//            tenant; logout and a new password revoke; no token reads it.
{
  const users = [];
  let superRow = false;
  try {
    const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();
    const make = async (label) => {
      const { data, error } = await supabase.auth.admin.createUser({ email: `verify-sessions-${label}-${randomBytes(4).toString('hex')}@example.com`, password: randomBytes(18).toString('base64url'), email_confirm: true });
      if (error) throw new Error(`user: ${error.message}`);
      users.push(data.user.id);
      return data.user.id;
    };
    const member = await make('member');
    const m = await supabase.from('memberships').insert({ user_id: member, tenant_id: villaRow.id, role: 'staff' });
    if (m.error) throw new Error(`membership: ${m.error.message}`);
    const villaStaff = asToken(staffToken(villaRow.id, member));

    // 229f. A member opens a staff session; it is valid on the member's own
    //       villa token, and on nothing else: not a chat token, not the same
    //       user's token for another tenant, not a platform token.
    {
      const open = await villaStaff.rpc('session_open', { p_kind: 'staff', p_seconds: 600 });
      const id = open.data;
      const own = await villaStaff.rpc('session_valid', { p_id: id });
      const chat = await asToken(chatToken(villaRow.id)).rpc('session_valid', { p_id: id });
      const elsewhere = await asToken(staffToken(villaRow.id + 100000, member)).rpc('session_valid', { p_id: id });
      const asPlatform = await asToken(platformToken(member)).rpc('session_valid', { p_id: id });
      const { data: row } = await supabase.from('app_sessions').select('user_id, kind, tenant_id, revoked_at').eq('id', id ?? '00000000-0000-0000-0000-000000000000').single();
      check(
        !open.error && own.data === true && chat.data === false && elsewhere.data === false && asPlatform.data === false
          && row?.user_id === member && row.kind === 'staff' && String(row.tenant_id) === String(villaRow.id) && row.revoked_at === null,
        'sessions: a staff session is valid on its own member\'s villa token only (not a chat, another tenant\'s or a platform token)',
        `${open.error?.message ?? 'opened'} · own ${own.data} · chat ${chat.data} · elsewhere ${elsewhere.data} · platform ${asPlatform.data} · row ${row?.kind}/${row?.tenant_id}`,
      );

      // 229g. Logout: closed once (true), then invalid; closing again is false.
      const closed = await villaStaff.rpc('session_close', { p_id: id });
      const after = await villaStaff.rpc('session_valid', { p_id: id });
      const again = await villaStaff.rpc('session_close', { p_id: id });
      check(
        closed.data === true && after.data === false && again.data === false,
        'sessions: logout revokes the row (true), the session is then invalid, and a second close is false',
        `close ${closed.data} · valid ${after.data} · again ${again.data}`,
      );
    }

    // 229h. Nobody opens a session for someone else, or a kind they are not:
    //       a chat token (no sub) is refused, a non-member's villa token is
    //       refused, a staff token cannot open a platform session, and a
    //       lifetime past 12 hours is refused.
    {
      const stranger = await make('stranger');
      const chatOpen = await asToken(chatToken(villaRow.id)).rpc('session_open', { p_kind: 'staff', p_seconds: 600 });
      const nonMember = await asToken(staffToken(villaRow.id, stranger)).rpc('session_open', { p_kind: 'staff', p_seconds: 600 });
      const wrongKind = await villaStaff.rpc('session_open', { p_kind: 'platform', p_seconds: 600 });
      const tooLong = await villaStaff.rpc('session_open', { p_kind: 'staff', p_seconds: 43201 });
      check(
        chatOpen.error?.code === '42501' && nonMember.error?.code === '42501' && wrongKind.error?.code === '42501' && tooLong.error?.code === '22023',
        'sessions: a chat token, a non-member, a staff token asking for a platform session (42501) and a 12 h + 1 s lifetime (22023) are refused',
        `${chatOpen.error?.code} · ${nonMember.error?.code} · ${wrongKind.error?.code} · ${tooLong.error?.code}`,
      );
    }

    // 229i. A super user's platform session: valid on the platform token,
    //       not on the same user's tenant token.
    {
      const superUser = await make('super');
      const s = await supabase.from('platform_admins').insert({ user_id: superUser });
      if (s.error) throw new Error(`super: ${s.error.message}`);
      superRow = superUser;
      const platform = asToken(platformToken(superUser));
      const open = await platform.rpc('session_open', { p_kind: 'platform', p_seconds: 600 });
      const own = await platform.rpc('session_valid', { p_id: open.data });
      const onTenant = await asToken(staffToken(villaRow.id, superUser)).rpc('session_valid', { p_id: open.data });
      check(
        !open.error && own.data === true && onTenant.data === false,
        'sessions: a platform session is valid on the super user\'s platform token, not on a tenant token of the same user',
        `${open.error?.message ?? 'opened'} · own ${own.data} · tenant ${onTenant.data}`,
      );
    }

    // 229j. A new password: session_close_all() ends every live session of the
    //       token's user (here two), and the count says so.
    {
      const a = (await villaStaff.rpc('session_open', { p_kind: 'staff', p_seconds: 600 })).data;
      const b = (await villaStaff.rpc('session_open', { p_kind: 'staff', p_seconds: 600 })).data;
      const all = await villaStaff.rpc('session_close_all');
      const va = await villaStaff.rpc('session_valid', { p_id: a });
      const vb = await villaStaff.rpc('session_valid', { p_id: b });
      const noUser = await asToken(chatToken(villaRow.id)).rpc('session_close_all');
      check(
        all.data === 2 && va.data === false && vb.data === false && noUser.error?.code === '42501',
        'sessions: session_close_all() revokes both live sessions (2) and a token with no user is refused',
        `count ${all.data} · a ${va.data} · b ${vb.data} · chat ${noUser.error?.code}`,
      );
    }

    // 229k. No token reads the table; the service client sees the rows.
    {
      const viaStaff = await villaStaff.from('app_sessions').select('id');
      const viaAnon = await anonClient().from('app_sessions').select('id');
      const { count } = await supabase.from('app_sessions').select('id', { count: 'exact', head: true }).in('user_id', users);
      check(
        (!!viaStaff.error || (viaStaff.data ?? []).length === 0) && (!!viaAnon.error || (viaAnon.data ?? []).length === 0) && (count ?? 0) >= 4,
        'sessions: a staff token and anon read nothing from app_sessions; the service client sees the rows',
        `staff ${viaStaff.error?.code ?? viaStaff.data?.length} · anon ${viaAnon.error?.code ?? viaAnon.data?.length} · service ${count}`,
      );
    }
  } catch (error) {
    check(false, 'sessions: setup', error.message);
  } finally {
    if (superRow) await supabase.from('platform_admins').delete().eq('user_id', superRow);
    for (const id of users) {
      await supabase.from('memberships').delete().eq('user_id', id);
      await supabase.auth.admin.deleteUser(id);
      await supabase.from('audit_log').delete().eq('actor_user', id);
      await supabase.from('audit_log').delete().eq('subject', id);
    }
  }
}

// 229l. A token updates only `status` and `decision_note` of a booking
//       (schema-booking-columns.sql, audit S-11, D-167). The privilege is
//       checked before any row is looked for, so a filter that matches no
//       row still shows it: every other column is 42501 for a member of
//       villa, the two allowed ones are not (their real use, confirm and
//       cancel, is checked by 77-92, 154 and rooms).
{
  let member = null;
  try {
    const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();
    const { data, error } = await supabase.auth.admin.createUser({ email: `verify-columns-${randomBytes(4).toString('hex')}@example.com`, password: randomBytes(18).toString('base64url'), email_confirm: true });
    if (error) throw new Error(`user: ${error.message}`);
    member = data.user.id;
    const m = await supabase.from('memberships').insert({ user_id: member, tenant_id: villaRow.id, role: 'owner' });
    if (m.error) throw new Error(`membership: ${m.error.message}`);
    const owner = asToken(staffToken(villaRow.id, member));
    const tryUpdate = (patch) => owner.from('bookings').update(patch).eq('tenant_id', villaRow.id).eq('id', -1);
    const forbidden = [
      { guest_name: 'x' }, { guest_phone: '09170000000' }, { guest_email: 'x@example.com' },
      { notes: 'x' }, { held: true }, { source: 'web' }, { price: 1 }, { room_id: 1 },
    ];
    const refused = [];
    for (const patch of forbidden) refused.push(`${Object.keys(patch)[0]} ${(await tryUpdate(patch)).error?.code ?? 'ALLOWED'}`);
    const allowed = await tryUpdate({ status: 'cancelled', decision_note: 'probe' });
    check(
      refused.every((r) => r.endsWith('42501')) && !allowed.error,
      'booking columns: even an OWNER token may update only status and decision_note; the guest details, notes, held, source, price and room are 42501',
      `${refused.join(' · ')} · status+note ${allowed.error?.code ?? 'ok'}`,
    );
  } catch (error) {
    check(false, 'booking columns: setup', error.message);
  } finally {
    if (member) {
      await supabase.from('memberships').delete().eq('user_id', member);
      await supabase.auth.admin.deleteUser(member);
      await supabase.from('audit_log').delete().eq('actor_user', member);
      await supabase.from('audit_log').delete().eq('subject', member);
    }
  }
}

// 229b–229e. The platform's sign-in and reset count (schema-platform-rate-limit.sql,
//            audit S-2, D-157): platform_rate_allow() on the publishable key
//            alone, no tenant, only hashed keys, and the table unreadable.
{
  const anon = anonClient();
  const keys = [];
  try {
    const hex = () => randomBytes(32).toString('hex');
    const call = (key, max = 3, window = 600) => anon.rpc('platform_rate_allow', { p_key: key, p_max: max, p_window_seconds: window });

    // 229b. Three in, the fourth out, ONE row with count 4 (the positive twin: the count is real).
    {
      const key = `platform-login|${hex()}`;
      keys.push(key);
      const verdicts = [];
      let firstError = null;
      for (let i = 0; i < 4; i++) {
        const { data, error } = await call(key);
        firstError ??= error;
        verdicts.push(data);
      }
      const { data: stored } = await supabase.from('platform_rate_windows').select('count').eq('key', key);
      check(
        !firstError && verdicts.join() === 'true,true,true,false' && stored?.length === 1 && stored[0].count === 4,
        'platform rate limit: the publishable key alone is inside for 3 calls and refused on the 4th; one row, count 4',
        firstError?.message ?? `verdicts ${verdicts.join()} · rows ${stored?.length} · count ${stored?.[0]?.count}`,
      );
    }

    // 229c. Only the shape the server makes: an email in the key, another
    //       scope, or an out-of-bounds window is refused, and leaves no row.
    {
      const bad = [
        await call('platform-login|ann@example.com'),
        await call(`chat|${hex()}`),
        await call(`platform-reset|${hex()}`, 3, 10),
        await call(`platform-reset|${hex()}`, 0),
      ];
      const { count } = await supabase.from('platform_rate_windows').select('key', { count: 'exact', head: true }).like('key', '%@%');
      check(
        bad.every((r) => r.error?.code === '22023' && r.data == null) && count === 0,
        'platform rate limit: a free-text key, another scope, a 10 s window or max 0 is invalid_parameter_value and stores nothing',
        bad.map((r) => r.error?.code ?? `data ${r.data}`).join(' · '),
      );
    }

    // 229d. No role reads the table: anon and a chat token get an error or
    //       nothing, while the service client sees 229b's row.
    {
      const viaAnon = await anon.from('platform_rate_windows').select('key');
      const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').single();
      const viaChat = await asToken(chatToken(villaRow.id)).from('platform_rate_windows').select('key');
      const { data: all } = await supabase.from('platform_rate_windows').select('key').in('key', keys);
      check(
        (!!viaAnon.error || (viaAnon.data ?? []).length === 0) && (!!viaChat.error || (viaChat.data ?? []).length === 0) && (all ?? []).length === 1,
        'platform rate limit: anon and a chat token read nothing from platform_rate_windows; the service client sees the row',
        `anon ${viaAnon.error?.code ?? viaAnon.data?.length} · chat ${viaChat.error?.code ?? viaChat.data?.length} · service ${all?.length}`,
      );
    }

    // 229e. The sweep: a window aged three windows is gone after any call.
    {
      const key = `platform-reset|${hex()}`;
      keys.push(key);
      const old = new Date(Date.now() - 3 * 600 * 1000).toISOString();
      const seeded = await supabase.from('platform_rate_windows').insert({ key, window_start: old, count: 99 });
      if (seeded.error) throw new Error(`seed: ${seeded.error.message}`);
      const fresh = `platform-reset|${hex()}`;
      keys.push(fresh);
      const { error } = await call(fresh);
      const { data: after } = await supabase.from('platform_rate_windows').select('key').eq('key', key);
      check(!error && (after ?? []).length === 0, 'platform rate limit: a window aged three windows is swept by the next call', error?.message ?? `rows ${after?.length}`);
    }
  } catch (error) {
    check(false, 'platform rate limit: setup', error.message);
  } finally {
    if (keys.length) await supabase.from('platform_rate_windows').delete().in('key', keys);
  }
}

// 230–241. The audit log (schema-audit-log.sql, plan/audit-log.md Phase 2,
//          D-138): Postgres writes it, no token writes it, each wall holds
//          alone, and the read function refuses the wrong caller itself.
{
  const users = [];
  const probes = [];
  try {
    const tenant = async (slug) => {
      const { data, error } = await supabase.from('tenants').insert({ slug, business_name: 'Audit Probe', assistant_name: 'Probe' }).select('id, slug').single();
      if (error) throw new Error(`tenant: ${error.message}`);
      probes.push(data.id);
      return data;
    };
    const member = async (tenantId, role) => {
      const { data, error } = await supabase.auth.admin.createUser({ email: `audit-${randomUUID()}@example.com`, password: randomBytes(24).toString('base64url'), email_confirm: true });
      if (error) throw new Error(error.message);
      users.push(data.user.id);
      const m = await supabase.from('memberships').insert({ user_id: data.user.id, tenant_id: tenantId, role });
      if (m.error) throw new Error(`membership: ${m.error.message}`);
      return { id: data.user.id, db: asToken(staffToken(tenantId, data.user.id)) };
    };
    const probe = await tenant(`audit-${randomBytes(3).toString('hex')}`);
    const other = await tenant(`audit-${randomBytes(3).toString('hex')}`);
    const app = await supabase.from('tenant_applications').insert({ tenant_id: probe.id, application_key: 'bookings', config: { timezone: 'Asia/Manila' } });
    if (app.error) throw new Error(`app: ${app.error.message}`);
    const { data: unit, error: unitError } = await supabase.from('units').insert({ tenant_id: probe.id, name: 'Garden', capacity: 2, sort_order: 1, active: true }).select('id').single();
    if (unitError) throw new Error(`unit: ${unitError.message}`);
    const owner = await member(probe.id, 'owner');
    const admin = await member(probe.id, 'admin');
    const stranger = await member(other.id, 'owner');
    const chat = asToken(chatToken(probe.id));
    const logOf = (where = {}) => supabase.from('audit_log').select('id, tenant_id, actor_kind, actor_user, area, action, subject, label, changed, before, after').eq('tenant_id', probe.id).match(where).order('id');
    const list = (db, tenantId = probe.id, extra = {}) => db.rpc('activity_list', { p_tenant_id: tenantId, p_days: 30, ...extra });

    // 230. The rows the setup wrote ON SERVICE_ROLE are 'system': the tenant,
    //      the application, the unit AND its one room (D-133's trigger), the
    //      probe's two memberships (the stranger is the other tenant's): the
    //      positive twin of every check below, the trigger fires and names
    //      the right table.
    {
      const { data: rows, error } = await logOf();
      const areas = (rows ?? []).map((r) => `${r.area}:${r.action}`).sort().join(',');
      check(
        !error && rows?.length === 6 && rows.every((r) => r.actor_kind === 'system' && r.actor_user === null) && areas === 'applications:insert,members:insert,members:insert,rooms:insert,rooms:insert,tenant:insert',
        'audit: the setup on service_role wrote 6 system rows: the tenant, the application, the unit and its room, two members',
        error?.message ?? `${rows?.length} rows: ${areas}`,
      );
    }

    // 231. A staff update through a staff token is ONE row with the member's
    //      id, actor 'staff', changed = {name}, before/after the name; a
    //      no-op save (the same values) writes NOTHING (§ 2b.3).
    {
      const before = (await logOf()).data?.length ?? 0;
      const rename = await admin.db.from('units').update({ name: 'Garden Room' }).eq('tenant_id', probe.id).eq('id', unit.id).select('id');
      const noop = await admin.db.from('units').update({ name: 'Garden Room', capacity: 2 }).eq('tenant_id', probe.id).eq('id', unit.id).select('id');
      // The unit's own row; its one room is renamed with it (D-133), a second rooms:update row.
      const { data: rows } = await logOf({ area: 'rooms', action: 'update', subject: String(unit.id), label: 'Garden Room' });
      const row = rows?.[0];
      const after = (await logOf()).data?.length ?? 0;
      check(
        !rename.error && rename.data?.length === 1 && !noop.error && noop.data?.length === 1
          && rows?.length === 1 && row.actor_kind === 'staff' && row.actor_user === admin.id && row.label === 'Garden Room'
          && JSON.stringify(row.changed) === '["name"]' && row.before?.name === 'Garden' && row.after?.name === 'Garden Room' && after === before + 2,
        "audit: an admin's rename is ONE staff row for the unit with their id, changed = [name], before Garden → after Garden Room (its room's rename is the other); the same save again writes nothing",
        `${rename.error?.message ?? 'renamed'} · rows ${rows?.length} · actor ${row?.actor_kind}/${row?.actor_user === admin.id} · changed ${JSON.stringify(row?.changed)} · ${before} → ${after}`,
      );
    }

    // 232. No token writes the table: a staff insert, update and delete and a
    //      chat token's insert are refused (42501), and the row count holds.
    {
      const before = (await logOf()).data?.length ?? 0;
      const ins = await owner.db.from('audit_log').insert({ tenant_id: probe.id, actor_kind: 'staff', area: 'documents', action: 'delete' });
      const upd = await owner.db.from('audit_log').update({ label: 'forged' }).eq('tenant_id', probe.id).select('id');
      const del = await owner.db.from('audit_log').delete().eq('tenant_id', probe.id).select('id');
      const chatIns = await chat.from('audit_log').insert({ tenant_id: probe.id, actor_kind: 'staff', area: 'documents', action: 'delete' });
      const after = (await logOf()).data?.length ?? 0;
      check(
        ins.error?.code === '42501' && (upd.error?.code === '42501' || upd.data?.length === 0) && (del.error?.code === '42501' || del.data?.length === 0) && chatIns.error?.code === '42501' && after === before,
        "audit: no token inserts, updates or deletes a row: the owner's three writes and a chat token's insert are refused; the count holds",
        `insert ${ins.error?.code ?? 'STORED'} · update ${upd.error?.code ?? `${upd.data?.length} rows`} · delete ${del.error?.code ?? `${del.data?.length} rows`} · chat ${chatIns.error?.code ?? 'STORED'} · ${before} → ${after}`,
      );
    }

    // 233. Wall 2 alone: the other tenant's owner reads 0 rows of the probe's
    //      with NO filter, a chat token reads 0, the probe's owner reads them
    //      all (the count matches service_role's), and an admin (no
    //      activity:read by default) reads 0.
    {
      const { count: truth } = await supabase.from('audit_log').select('id', { count: 'exact', head: true }).eq('tenant_id', probe.id);
      const mine = await owner.db.from('audit_log').select('id', { count: 'exact', head: true });
      const theirs = await stranger.db.from('audit_log').select('id', { count: 'exact', head: true }).eq('tenant_id', probe.id);
      const { count: ownTruth } = await supabase.from('audit_log').select('id', { count: 'exact', head: true }).eq('tenant_id', other.id);
      const own = await stranger.db.from('audit_log').select('id', { count: 'exact', head: true });
      const chatRead = await chat.from('audit_log').select('id', { count: 'exact', head: true });
      const adminRead = await admin.db.from('audit_log').select('id', { count: 'exact', head: true });
      check(
        typeof truth === 'number' && truth > 0 && mine.count === truth && theirs.count === 0 && own.count === ownTruth && (ownTruth ?? 0) > 0 && chatRead.count === 0 && adminRead.count === 0,
        "audit: RLS alone: the owner's unfiltered read equals service_role's count; the other tenant's owner reads 0 of the probe's and all of its own; a chat token and an admin read 0",
        `truth ${truth} · owner ${mine.count} · stranger ${theirs.count} of probe's, ${own.count}/${ownTruth} of its own · chat ${chatRead.count} · admin ${adminRead.count}`,
      );
    }

    // 234. activity_list(): the owner gets a page whose total is the count;
    //      an admin and a chat token get insufficient_privilege, not an
    //      empty page; the other tenant's owner naming the probe's id too.
    {
      const ok = await list(owner.db);
      const adminTry = await list(admin.db);
      const chatTry = await list(chat);
      const strangerTry = await list(stranger.db);
      const { count: truth } = await supabase.from('audit_log').select('id', { count: 'exact', head: true }).eq('tenant_id', probe.id);
      check(
        !ok.error && ok.data?.total === truth && Array.isArray(ok.data?.rows) && ok.data.rows.length === truth
          && adminTry.error?.code === '42501' && chatTry.error?.code === '42501' && strangerTry.error?.code === '42501',
        'audit: activity_list() lists every row for the owner (total = the count); an admin, a chat token and another tenant\'s owner are refused (42501)',
        `owner ${ok.error?.message ?? `${ok.data?.rows?.length} of ${ok.data?.total}`} · admin ${adminTry.error?.code ?? 'LISTED'} · chat ${chatTry.error?.code ?? 'LISTED'} · stranger ${strangerTry.error?.code ?? 'LISTED'}`,
      );
    }

    // 235. A grant (D-128): a role_permissions row giving admin activity:read
    //      lets the admin read the rows and the list; the row itself was
    //      logged (permissions:insert, system). Then the row goes, and the
    //      admin reads 0 again.
    {
      const grant = await supabase.from('role_permissions').insert({ tenant_id: probe.id, role: 'admin', permission: 'activity:read', allowed: true });
      const withGrant = await admin.db.from('audit_log').select('id', { count: 'exact', head: true });
      const listed = await list(admin.db);
      const { data: logged } = await logOf({ area: 'permissions', action: 'insert' });
      await supabase.from('role_permissions').delete().eq('tenant_id', probe.id);
      const without = await admin.db.from('audit_log').select('id', { count: 'exact', head: true });
      check(
        !grant.error && withGrant.count > 0 && !listed.error && listed.data?.total === withGrant.count && logged?.length === 1 && logged[0].after?.permission === 'activity:read' && without.count === 0,
        'audit: a tenant row granting admin activity:read lets the admin read and list (the grant itself logged under permissions); removed, the admin reads 0 again',
        `grant ${grant.error?.message ?? 'ok'} · with ${withGrant.count} · list ${listed.error?.code ?? listed.data?.total} · logged ${logged?.length} · without ${without.count}`,
      );
    }

    // 236. A super user's write on the tenant is a 'super' row with their id
    //      (a feature switched), readable by the tenant's owner and listed by
    //      the super user through activity_list() for that tenant.
    {
      const { data: su, error: suError } = await supabase.auth.admin.createUser({ email: `audit-super-${randomUUID()}@example.com`, password: randomBytes(24).toString('base64url'), email_confirm: true });
      if (suError) throw new Error(suError.message);
      users.push(su.user.id);
      const pa = await supabase.from('platform_admins').insert({ user_id: su.user.id });
      if (pa.error) throw new Error(`platform_admins: ${pa.error.message}`);
      const platform = asToken(platformToken(su.user.id));
      const flip = await platform.from('tenant_features').upsert({ tenant_id: probe.id, feature: 'voice', enabled: true }, { onConflict: 'tenant_id,feature' });
      const { data: rows } = await logOf({ area: 'features' });
      const row = rows?.[0];
      const ownerSees = await owner.db.from('audit_log').select('id').eq('area', 'features');
      const superList = await list(platform);
      const superPlatform = await list(platform, null);
      const ownerPlatform = await list(owner.db, null);
      await supabase.from('platform_admins').delete().eq('user_id', su.user.id);
      check(
        !flip.error && rows?.length === 1 && row.actor_kind === 'super' && row.actor_user === su.user.id && row.subject === 'voice' && row.after?.enabled === true
          && ownerSees.data?.length === 1 && !superList.error && superList.data?.rows?.some((r) => r.area === 'features' && r.actorKind === 'super')
          && !superPlatform.error && ownerPlatform.error?.code === '42501',
        "audit: a super user's feature switch is a 'super' row with their id; the owner reads it; the super user lists the tenant's log and the platform's; an owner asking for the platform's is refused",
        `flip ${flip.error?.message ?? 'ok'} · row ${row?.actor_kind}/${row?.actor_user === su.user.id}/${row?.subject} · owner ${ownerSees.data?.length} · super list ${superList.error?.code ?? superList.data?.total} · platform ${superPlatform.error?.code ?? superPlatform.data?.total} · owner→platform ${ownerPlatform.error?.code ?? 'LISTED'}`,
      );
    }

    // 237. audit_note(): login and logout rows for a member; a chat token
    //      (no sub) is refused; an unknown action is refused; a member naming
    //      the OTHER tenant is refused; proof_opened needs a subject.
    {
      const login = await owner.db.rpc('audit_note', { p_tenant_id: probe.id, p_action: 'login' });
      const logout = await owner.db.rpc('audit_note', { p_tenant_id: probe.id, p_action: 'logout' });
      const chatTry = await chat.rpc('audit_note', { p_tenant_id: probe.id, p_action: 'login' });
      const unknown = await owner.db.rpc('audit_note', { p_tenant_id: probe.id, p_action: 'deleted_everything' });
      const foreign = await stranger.db.rpc('audit_note', { p_tenant_id: probe.id, p_action: 'login' });
      const noSubject = await owner.db.rpc('audit_note', { p_tenant_id: probe.id, p_action: 'proof_opened' });
      const proof = await owner.db.rpc('audit_note', { p_tenant_id: probe.id, p_action: 'proof_opened', p_subject: '17' });
      const { data: rows } = await logOf({ actor_user: owner.id });
      const kinds = (rows ?? []).map((r) => `${r.area}:${r.action}`).sort().join(',');
      check(
        !login.error && !logout.error && !proof.error && chatTry.error?.code === '42501' && unknown.error?.code === '23514' && foreign.error?.code === '42501' && noSubject.error?.code === '23514'
          && kinds === 'proof:proof_opened,session:login,session:logout' && rows.every((r) => r.actor_kind === 'staff'),
        'audit: audit_note() writes login, logout and proof_opened for the member; refuses a chat token (42501), an unknown action (23514), another tenant (42501) and a proof with no subject (23514)',
        `login ${login.error?.message ?? login.data} · chat ${chatTry.error?.code ?? 'WROTE'} · unknown ${unknown.error?.code ?? 'WROTE'} · foreign ${foreign.error?.code ?? 'WROTE'} · no subject ${noSubject.error?.code ?? 'WROTE'} · ${kinds}`,
      );
    }

    // 238. A write through a DEFINER carries the member's id (§ 2b.2): a
    //      member removed by the owner through the memberships policy is a
    //      'members:delete' row naming the owner; and a promotion is an
    //      update with role before → after.
    {
      const victim = await member(probe.id, 'staff');
      const promote = await owner.db.from('memberships').update({ role: 'admin' }).eq('tenant_id', probe.id).eq('user_id', victim.id).select('user_id');
      const remove = await owner.db.from('memberships').delete().eq('tenant_id', probe.id).eq('user_id', victim.id).select('user_id');
      const { data: rows } = await logOf({ area: 'members', subject: victim.id });
      const up = rows?.find((r) => r.action === 'update');
      const gone = rows?.find((r) => r.action === 'delete');
      check(
        !promote.error && promote.data?.length === 1 && !remove.error && remove.data?.length === 1
          && up?.actor_user === owner.id && up.before?.role === 'staff' && up.after?.role === 'admin' && gone?.actor_user === owner.id && gone.actor_kind === 'staff',
        "audit: the owner's promotion (role staff → admin) and removal of a member are two rows naming the owner",
        `promote ${promote.error?.message ?? promote.data?.length} · remove ${remove.error?.message ?? remove.data?.length} · update ${up ? `${up.before?.role}→${up.after?.role} by owner ${up.actor_user === owner.id}` : 'none'} · delete ${gone ? `by owner ${gone.actor_user === owner.id}` : 'none'}`,
      );
    }

    // 239. A stay's log is NOT copied (rule 2): a booking inserted and
    //      confirmed writes booking_events rows and 0 audit rows; and
    //      activity_list() shows it as a 'bookings' row WITHOUT the note.
    {
      const { data: slot } = await supabase.from('slots').insert({ tenant_id: probe.id, name: 'Day', start_time: '08:00', duration: '8 hours' }).select('id').single();
      const auditBefore = (await logOf()).data?.length ?? 0;
      const stay = await supabase.from('bookings').insert({ tenant_id: probe.id, unit_id: unit.id, slot_id: slot.id, booked_date: '2026-01-10', guest_name: 'Audit Guest', status: 'pending' }).select('id, group_id').single();
      if (stay.error) throw new Error(`booking: ${stay.error.message}`);
      const confirm = await supabase.from('bookings').update({ status: 'confirmed', decision_note: 'audit secret note' }).eq('tenant_id', probe.id).eq('id', stay.data.id);
      const auditAfter = (await logOf()).data?.length ?? 0;
      const { data: events } = await supabase.from('booking_events').select('kind').eq('tenant_id', probe.id).eq('group_id', stay.data.group_id);
      const listed = await list(owner.db, probe.id, { p_area: 'bookings' });
      const bookingRows = listed.data?.rows ?? [];
      const leaked = JSON.stringify(bookingRows).includes('audit secret note') || JSON.stringify(bookingRows).includes('Audit Guest');
      check(
        !confirm.error && auditAfter === auditBefore && events?.length === 2 && bookingRows.length === 2 && bookingRows.every((r) => r.source === 'bookings' && r.area === 'bookings') && !leaked,
        'audit: a stay born and confirmed writes 2 booking_events and 0 audit rows; activity_list() lists both as bookings rows with no note and no guest name',
        `confirm ${confirm.error?.message ?? 'ok'} · audit ${auditBefore} → ${auditAfter} · events ${events?.length} · listed ${bookingRows.length} · leaked ${leaked}`,
      );
    }

    // 240. The list's filters and keyset: p_area narrows, p_actor narrows,
    //      p_limit 2 pages with `more` and the second page continues after
    //      the first's last key with no repeat.
    {
      const all = await list(owner.db);
      const byActor = await list(owner.db, probe.id, { p_actor: owner.id });
      const first = await list(owner.db, probe.id, { p_limit: 2 });
      const last = first.data?.rows?.at(-1);
      const second = await list(owner.db, probe.id, { p_limit: 2, p_before_at: last?.at, p_before_key: last?.key });
      const firstKeys = new Set((first.data?.rows ?? []).map((r) => r.key));
      check(
        !all.error && byActor.data?.rows?.length > 0 && byActor.data.rows.every((r) => r.actorUser === owner.id) && byActor.data.total < all.data.total
          && first.data?.rows?.length === 2 && first.data.more === true && second.data?.rows?.length === 2 && second.data.rows.every((r) => !firstKeys.has(r.key)),
        'audit: p_actor lists only that member; a page of 2 says more, and the next page continues after its last key with no repeat',
        `all ${all.data?.total} · by actor ${byActor.data?.total} · page1 ${first.data?.rows?.length} more ${first.data?.more} · page2 ${second.data?.rows?.length} fresh ${second.data?.rows?.every((r) => !firstKeys.has(r.key))}`,
      );
    }

    // 241. Retention: audit_retention_days has its default and bound, and a
    //      row aged past it is what the tool deletes (a counted delete on
    //      service_role; a token's delete is 232's).
    {
      const { data: t } = await supabase.from('tenants').select('audit_retention_days').eq('id', probe.id).single();
      const bad = await supabase.from('tenants').update({ audit_retention_days: 10 }).eq('id', probe.id);
      const old = new Date(Date.now() - 800 * 86_400_000).toISOString();
      const { data: aged } = await supabase.from('audit_log').select('id').eq('tenant_id', probe.id).order('id').limit(1).single();
      // Age one row by hand (service_role bypasses RLS; the column has no policy to refuse it).
      const age = await supabase.from('audit_log').update({ at: old }).eq('id', aged.id);
      const before = new Date(Date.now() - 730 * 86_400_000).toISOString();
      const { count: swept } = await supabase.from('audit_log').delete({ count: 'exact' }).eq('tenant_id', probe.id).lt('at', before);
      check(
        t?.audit_retention_days === 730 && bad.error?.code === '23514' && !age.error && swept === 1,
        'audit: audit_retention_days defaults to 730 and refuses 10 (23514); the sweep deletes exactly the one row aged past it',
        `default ${t?.audit_retention_days} · bound ${bad.error?.code ?? 'ACCEPTED'} · aged ${age.error?.message ?? 'ok'} · swept ${swept}`,
      );
    }
  } catch (error) {
    check(false, 'audit: setup', error.message);
  } finally {
    for (const id of probes) await supabase.from('tenants').delete().eq('id', id);
    for (const id of users) await supabase.auth.admin.deleteUser(id);
  }
}

{
  const { data: villaRow } = await supabase.from('tenants').select('id').eq('slug', 'villa').maybeSingle();
  const { count, error } = await supabase.from('audit_log').delete({ count: 'exact' }).eq('actor_kind', 'system').gte('at', RUN_START).or(`tenant_id.is.null,tenant_id.eq.${villaRow?.id ?? -1}`);
  console.log(`
audit: swept ${error ? `? (${error.message})` : count ?? 0} system row(s) this run wrote on villa and the platform`);
}

console.log();
console.log(
  `documents ${counts.documents} · chunks ${counts.chunks} · ` +
    `conversations ${counts.conversations} · messages ${counts.messages}`,
);
console.log(failures === 0 ? '\nOK — the database layer is wired correctly.' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
