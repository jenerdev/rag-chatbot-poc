# Guest Email Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Email the guest when something happens to their stay, over hand-written Gmail SMTP today and Resend by configuration later.

**Architecture:** `booking_events` → a trigger fills `guest_mail_outbox` (one row per stay per transaction) → `drainGuestMail()` in `after()` claims rows through a notifier-only definer (which reads the address at send time), renders plain text, sends through `@rag/mail`, reports back. D-116's push drain is the template throughout.

**Tech Stack:** TypeScript, `node:tls`, `fetch`, Postgres (Supabase), vitest, Next.js 15 `after()`.

**Spec:** `plan/guest-email.md` (approved 2026-11-18). Decision D-181.

## Global Constraints

- Zero runtime dependencies in `@rag/mail` besides `server-only` (D-001/D-002; `@rag/push` is the precedent).
- Mail config is read in ONE function, `mailConfig()`; unset `MAIL_TRANSPORT` = mail off, nothing else changes.
- Env: `MAIL_TRANSPORT` (`smtp` | `resend`), `SMTP_HOST`, `SMTP_PORT` (default 465), `SMTP_USER`, `SMTP_PASSWORD`, `RESEND_API_KEY`, `MAIL_FROM`, `MAIL_REDIRECT_TO`.
- Implicit TLS only (port 465). No STARTTLS.
- Plain text, UTF-8, `Content-Transfer-Encoding: base64`, lines ≤ 76.
- No address, name or amount in the outbox table; read at claim time.
- The outbox has NO policy for any token; `mail_claim` / `mail_done` accept only the notifier token (`app_notifier`, D-166) of their own tenant.
- Feature key `guest_email`, OFF with no row (like `voice`), in BOTH lists (`apps/web/lib/features.ts` and the SQL constraint + `tenant_feature_on()`).
- New SQL file: `packages/db/sql/schema-guest-email.sql`, the 54th; `set search_path = ''` on every function; idempotent.
- Commit per task; the full checks run after the last task (user memory).

## Review Focus

1. A guest name or business name containing CR/LF, or non-ASCII (é, ñ, emoji), in a header → refused or RFC 2047-encoded, never a broken or injected header (Task 1 test).
2. A body line that is exactly "." → dot-stuffed, the message is not cut short (Task 1 test).
3. One staff action writing several events (approve a move: cancelled + change approved) → ONE email, the change one (Task 2 verify check).
4. A stay whose guest details retention removed → marked sent, nothing sent (Task 2 verify check).
5. Gmail answering 4xx/5xx mid-batch, or the socket timing out → that row `retry` (or `gone` on a 5xx recipient), the rest still sent, the drain never throws into the response (Task 1 + Task 3 tests).

---

### Task 1: `@rag/mail`, the sender

**Files:**
- Create: `packages/mail/package.json` (copy `packages/push/package.json`'s shape, name `@rag/mail`, no `vapid` script), `packages/mail/tsconfig.json` (copy push's)
- Create: `packages/mail/src/message.ts`, `smtp.ts`, `resend.ts`, `config.ts`, `send.ts`, `index.ts`
- Test: `packages/mail/src/message.test.ts`, `smtp.test.ts`, `config.test.ts`
- Modify: `apps/web/package.json` and `packages/bookings/package.json` (add `"@rag/mail": "workspace:*"`), `apps/web/next.config.mjs` `transpilePackages`/`serverExternalPackages` only if `@rag/push` is listed there (mirror it)

**Interfaces:**
- Produces:
  - `interface MailMessage { to: string; fromName: string; replyTo: string | null; subject: string; text: string }`
  - `interface MailConfig { transport: 'smtp' | 'resend'; from: string; redirectTo: string | null; smtp?: { host: string; port: number; user: string; password: string }; resendKey?: string }`
  - `mailConfig(env?: NodeJS.ProcessEnv): MailConfig | null` — null when `MAIL_TRANSPORT` unset; throws a named error when set but incomplete
  - `buildMime(m: MailMessage, from: string, now: Date, messageId: string): string` — CRLF, headers + base64 body
  - `type MailResult = 'ok' | 'gone' | 'retry'`
  - `openMailer(config: MailConfig, connect?: (host: string, port: number) => Duplex): Promise<Mailer>`; `interface Mailer { send(m: MailMessage): Promise<MailResult>; close(): Promise<void> }` — one SMTP connection per drain run; for `resend`, `send` is one `fetch` and `close` is a no-op
- With `redirectTo` set, `send` delivers to `redirectTo` and prefixes the subject `[to <real address>] `.

- [ ] **Step 1: Write failing tests**
  - `message.test.ts`: `buildMime` with subject `Café · VIL-ABC123` → `Subject: =?UTF-8?B?...?=`; `fromName` `Villa "Sol"` → quoted/encoded display name; `to`, `fromName`, `subject` or `replyTo` containing `\r` or `\n` → throws `MailHeaderError`; every body line ≤ 76 chars; `Reply-To:` present only when `replyTo` is set; decoding the base64 body gives back `text` exactly.
  - `smtp.test.ts`: a fake server (`node:net` server, passed in through `connect`) scripted with replies; asserts the client sends `EHLO`, `AUTH PLAIN <base64 \0user\0pass>`, `MAIL FROM:<from>`, `RCPT TO:<to>`, `DATA`, a body where a line `.` became `..`, terminator `\r\n.\r\n`, and `QUIT` on close; multi-line `250-` replies parsed; `RCPT` answered `550` → `'gone'`; `451` → `'retry'`; no reply in 15 s (use fake timers or a 50 ms test timeout option) → `'retry'`; a second `send` on the same mailer sends `RSET` first.
  - `config.test.ts`: unset → null; `smtp` missing `SMTP_PASSWORD` → throws naming the variable; port defaults to 465; `MAIL_REDIRECT_TO` passed through.
- [ ] **Step 2: Run** `pnpm --filter @rag/mail test` → FAIL (modules missing).
- [ ] **Step 3: Implement** the six files to the interfaces. `smtp.ts` reads replies line by line until a line whose 4th char is a space; a 5xx before `RCPT` (auth, `MAIL FROM`) → `'retry'` and log, never `'gone'` (it is our config, not the address). `resend.ts`: `POST https://api.resend.com/emails` with `{ from, to, reply_to, subject, text }`; 2xx ok, 4xx except 429 gone, else retry.
- [ ] **Step 4: Run** `pnpm --filter @rag/mail test` and `pnpm --filter @rag/mail typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(mail): @rag/mail, SMTP by hand and Resend behind one sender (D-181)`.

### Task 2: Postgres, the 54th file

**Files:**
- Create: `packages/db/sql/schema-guest-email.sql`
- Modify: `packages/db/tools/verify.mjs` (checks 244–251), `packages/db/src/types.ts` only if tenant columns are typed there

**Interfaces:**
- Produces:
  - `tenants.guest_contact_email text` null, checked like `privacy_contact_email` (copy that constraint's shape, `schema-legal.sql:31`).
  - Feature `guest_email`: the constraint as last written in `schema-voice.sql` plus `'guest_email'`; `tenant_feature_on()` returns false with no row for `voice` AND `guest_email`.
  - `guest_mail_outbox(id, tenant_id, group_id, xact bigint, event_id, kind text, created_at, claimed_at, sent_at, attempts)`, unique `(tenant_id, group_id, xact)`, kind check in (`received`, `confirmed`, `cancelled`, `expired`, `payment_verified`, `payment_rejected`, `change_approved`, `change_rejected`), RLS on, `revoke all` from anon and authenticated.
  - Trigger `booking_events_guest_mail` AFTER INSERT on `booking_events`, definer. Mapping:
    - `created` + `to_value = 'pending'` → `received`
    - `status` + `to_value` in `confirmed|cancelled|expired` → same name
    - `payment` + `to_value like '%:verified'` / `'%:rejected'` → `payment_verified` / `payment_rejected`
    - `change` + `from_value is not null` and `to_value like '%:approved'` / `'%:rejected'` → `change_approved` / `change_rejected`
    - Nothing when `tenant_feature_on(tenant, 'guest_email')` is false.
    - Insert with `xact = txid_current()`; on conflict `(tenant_id, group_id, xact)` replace `kind` and `event_id` only when the new kind's rank is higher and `sent_at is null`. Rank: `change_*` 4 > `confirmed|cancelled|expired` 3 > `payment_*` 2 > `received` 1.
  - `mail_claim(p_tenant_id bigint) returns table (outbox_id bigint, kind text, reference text, guest_email text, guest_name text, first_night date, nights int, amount_due bigint, pay_by timestamptz, note text, business_name text, reply_to text, timezone text)`: notifier token only (copy `schema-notify-drain.sql`'s two refusals), retires rows older than 48 h unsent, claims ≤ 20 (`skip locked`, 5 attempts, a 5-minute stale claim retaken), marks claimed rows with no guest email as sent and leaves them out. `note` is what S-13 shows for that kind (the decision note for cancelled/expired, the payment's `rejection_reason`, the change's `decision_note`), else null. Amounts and `pay_by` from `stays`.
  - `mail_done(p_results jsonb)`: `[{ "outbox": id, "result": "ok"|"gone"|"retry" }]`; ok and gone → `sent_at = now()`; retry → `claimed_at = null`. Notifier token only, rows of its tenant only.
- [ ] **Step 1: Write failing verify checks** in `verify.mjs`, each with its positive twin (trap 12):
  - 244 a chat token and a staff token read 0 rows from `guest_mail_outbox` and `mail_claim` refuses both (42501); a notifier token's claim returns the queued row (count 1).
  - 245 feature off (no row) → a web request queues nothing; on → one `received` row.
  - 246 staff confirm → one `confirmed` row; its claim carries the guest's email and reference.
  - 247 approve a reschedule in one transaction → exactly ONE row for that stay and xact, kind `change_approved`.
  - 248 a rejected payment → `payment_rejected` with the reason as `note`.
  - 249 guest details removed (as `retention` does) → the claim returns nothing and the row is `sent_at` set.
  - 250 `mail_done` retry → claimable again; ok → never again.
  - 251 `guest_contact_email` set by the platform token is returned as `reply_to`; a bad shape refused (23514).
  Sweep every row the checks create by id (trap 26).
- [ ] **Step 2: Run** `pnpm --filter @rag/db verify` → the new checks FAIL (relation missing).
- [ ] **Step 3: Write `schema-guest-email.sql`** to the interfaces; apply it with the scratch pg client on `DATABASE_URL` (memory: apply SQL myself).
- [ ] **Step 4: Run** `pnpm --filter @rag/db verify` → 251/251 (the earlier 243 unchanged).
- [ ] **Step 5: Commit** `feat(db): the guest mail outbox, its trigger and the notifier's claim (D-181, the 54th file)`.

### Task 3: The drain and the words, `@rag/bookings`

**Files:**
- Create: `packages/bookings/src/guest-mail.ts`, `packages/bookings/src/guest-mail.test.ts`
- Modify: `packages/bookings/src/index.ts` (exports)

**Interfaces:**
- Consumes: `openMailer`, `mailConfig`, `MailMessage`, `MailResult` (Task 1); `mail_claim`, `mail_done` (Task 2).
- Produces:
  - `guestMailMessage(origin: string, slug: string, row: MailClaimRow): MailMessage` — pure. Subjects: `received` "Booking request received · REF", `confirmed` "Your booking is confirmed · REF", `cancelled` "Your booking was cancelled · REF" (one wording for a decline and a cancel; the note says which, and a reschedule never reaches here because the change email wins), `expired` "Your booking request expired · REF", `payment_verified` "Payment received · REF", `payment_rejected` "We could not verify your payment · REF", `change_approved` "Your change request was approved · REF", `change_rejected` "Your change request was not approved · REF". Body: greeting with `guest_name`, the business, the reference, the dates ("3 nights from Fri 16 Oct 2026", in `timezone`), the note when present, for `received` the amount due (`money()`) and pay-by; then `Manage booking: <origin>/t/<slug>/manage?ref=<REF>`; and when `reply_to` is null, "Please do not reply to this email." `fromName` = `business_name`.
  - `drainGuestMail(tenant: BookingTenant, origin: string): Promise<DrainResult | null>` — null when `mailConfig()` is null; claims, opens ONE mailer, sends sequentially, always `close()`s, calls `mail_done`, logs `[mail] <slug>: n sent, n gone, n retry`. Reuses `DrainResult` from `notify.ts`.
- [ ] **Step 1: Write failing tests**: one `guestMailMessage` case per kind asserting subject and that the body contains the reference, the manage link and (received) "₱"; null `reply_to` → body ends with the no-reply line and `replyTo` null; `drainGuestMail` with a fake `db.rpc` and a fake mailer: a `retry` from the mailer is reported to `mail_done` and the next row is still sent; config null → returns null, `rpc` never called.
- [ ] **Step 2: Run** `pnpm --filter @rag/bookings test -- guest-mail` → FAIL.
- [ ] **Step 3: Implement** (let `drainGuestMail` take an optional `openMailer` for the test).
- [ ] **Step 4: Run** the same → PASS; `pnpm --filter @rag/bookings typecheck` clean.
- [ ] **Step 5: Commit** `feat(bookings): the guest mail drain and its one wording (D-181)`.

### Task 4: The web app: trigger points, the switch, the contact, the privacy line

**Files:**
- Modify: `apps/web/lib/notify.ts` (add `mailAfter(tenant: BookingTenant, request: Request): void`, origin from `appOrigin(process.env, request.url)`, on `notifierClient(tenant.id)`, errors logged as `[mail]`)
- Modify: the call sites — `book/request`, `manage/proof`, `manage/change`, `admin/attention` (beside `notifyAfter`), and the staff routes that decide: `PATCH bookings/[id]`, the payment review route, the change decision route, the staff stay route (find each with `grep -rn "decide_change\|review_payment\|createStaffStay\|updateBookingStatus" apps/web/app/api`); and every route that calls `expire_due_stays` through the sweep
- Modify: `apps/web/lib/features.ts` (key `guest_email`, label "Guest emails", group "Guest pages", `needs: 'bookings'`, `defaultOn: false`, about "Guests get an email when their request is received, decided, paid or changed. Sent from the platform's mail account.")
- Modify: `packages/rag/src/platform.ts`, `apps/web/lib/schemas.ts`, `apps/web/components/tenant-form.tsx`: `guestContactEmail` beside `privacyContactEmail` (Profile tab, label "Guest contact email", hint "Guests' replies to booking emails go here.")
- Modify: `apps/web/lib/activity-words.ts` (`guest_contact_email: 'guest contact email'`)
- Modify: `apps/web/lib/legal.ts`: one sentence in the privacy text's processors part: "Booking emails are sent through our email provider (currently Google)."
- Modify: `.env.example` (the eight variables, commented, `MAIL_TRANSPORT` unset)
- Test: `apps/web/lib/features.test.ts` (or the existing features test) and `permissions`-style list test if one pins both lists

- [ ] **Step 1: Write failing tests**: the features test expects `guest_email` with `featureDefault('guest_email') === false`; the schemas test accepts a valid `guestContactEmail`, refuses `"a@b\r\nBcc: x"`.
- [ ] **Step 2: Run** `pnpm --filter web test` → FAIL.
- [ ] **Step 3: Implement** the modifications above.
- [ ] **Step 4: Run** `pnpm test` and `pnpm typecheck` (includes the service-import check) → PASS.
- [ ] **Step 5: Commit** `feat(web): guest emails after every event that makes one; the switch and the reply address (D-181)`.

### Task 5: The walk, the checks, the record

**Files:**
- Create: `plan/guest-email-walk.mjs` — on villa with `guest_email` switched on by the platform token and restored after, against `pnpm dev` with `MAIL_REDIRECT_TO` set to the user's inbox: (1) a web request → one `received` sent; (2) staff confirm → `confirmed`; (3) a proof verified → `payment_verified`; (4) a reschedule approved → exactly one `change_approved`; each asserted from the outbox's `sent_at` and the dev log's `[mail]` line. The user confirms the four emails arrived and reads the wording.
- Modify: `decisions.md` (D-181), `CLAUDE.md` (a paragraph like D-116's, the Layout line for `packages/mail`, the bundle-grep list gains `SMTP_PASSWORD|RESEND_API_KEY`, verify's count), `flow.md`, `risks.md` (R-21 note; a new risk: a gmail.com sender lands in spam until a domain), `status.md`, `whats-done.md`, `plan/manage-booking.md` (Phase 7 done but OTP), the audit doc's B-10.

- [ ] **Step 1: Run** the walk → 4/4, and the user's four emails seen.
- [ ] **Step 2: Run** the full checks: `pnpm test`, `pnpm typecheck`, `pnpm --filter @rag/db verify` (251), `pnpm --filter @rag/bookings rooms` (57), `pnpm --filter @rag/bookings isolation` both ways, `pnpm build` (dev stopped, trap 16), then `grep -ri "SMTP_PASSWORD\|RESEND_API_KEY\|<the App password value>" apps/web/.next/static/` → nothing.
- [ ] **Step 3: Write the record** with the observed values.
- [ ] **Step 4: Commit** `docs: guest email, the record (D-181)`.
