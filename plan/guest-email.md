# Guest email: the design (manage-booking Phase 7, without the OTP)

> Status: DESIGN, builder-checked, awaiting the user's approval (2026-11-18). Decision D-181
> once approved. Audit B-10 / item 11; R-21 is the staff side, already done
> with Gmail SMTP in Supabase.

## 1. Intent

A guest who books today sees a receipt and then hears nothing. Whatever
staff decide (confirm, decline, verify a payment), the guest only learns it
by going back to Manage booking with their reference. The guest should get
an email when something happens to their stay.

The user has no domain yet. Staff email already goes through Gmail SMTP in
Supabase's settings, but that setting serves Supabase Auth alone; the app
cannot use it. So the app sends its own mail, and **today that is Gmail
SMTP, spoken by hand** (the user chose this over a library, 2026-11-18),
built so that **Resend replaces it by configuration** once a domain is
verified.

## 2. Goals, non-goals, anti-goals

**Goals**
- One email to the guest for each of these moments of their stay:

  | Email | The event that sends it |
  |---|---|
  | Request received | `created`, `to_value = 'pending'`, any door (web or staff, D-111) |
  | Confirmed | `status` → `confirmed` |
  | Declined or cancelled | `status` → `cancelled` (the note the guest already sees on S-13 is in it) |
  | Expired (not paid in time) | `status` → `expired` |
  | Payment verified / rejected | `payment` → verified / rejected (a rejection's note in it) |
  | Change request decided | `change` → approved / rejected (my call: same mechanism, and otherwise a guest who asked to move gets no answer) |

- Each says the business, the reference, the dates, what happened, what to
  do next (received: the amount due and the pay-by deadline, as S-13 shows
  them), and links to `/t/<slug>/manage?ref=<reference>`.
- A failed send never undoes or delays a staff decision or a guest's
  request (the outbox pattern of D-116).
- Switching Gmail → Resend is a change to environment variables only.

**Non-goals (this build)**
- The one-time code before cancel / reschedule (OTP). Staff still decide
  every request (R-45 stands).
- HTML email, logos, templates per tenant. Plain text, UTF-8.
- Email to staff (they have push and the bell).
- SMS, Messenger. Bounce handling, open tracking.
- STARTTLS on port 587: implicit TLS on 465 only (Gmail and Resend both
  offer it).

**Anti-goals (a failure even if it "works")**
- An email to an address that came from a walk or a test (`example.com`,
  yopmail throwaways) on a real tenant: the feature is OFF per tenant until
  a super user turns it on, and development can redirect every email to one
  address (§ 4.5).
- A guest's email address, name or the SMTP password anywhere a token or the
  browser can read it.
- A library for SMTP or MIME (D-001/D-002; `@rag/push` is the precedent).
- A route that "also sends an email": the event log stays the one source
  (D-116 Rule 1).

## 3. Approaches considered

1. **Hand-written SMTP over `node:tls`, behind a transport switch**
   (chosen by the user). Gmail today, Resend's HTTP API (`fetch`) later.
   ~150 lines for SMTP, zero dependencies, tested against a fake server.
   Trade-off: the guest sees a gmail.com sender; 500 a day; spam risk.
2. **nodemailer.** Quicker, but breaks the no-library rule. Rejected.
3. **Resend only, wait for a domain.** Simplest code, but nothing reaches
   guests until the domain exists. Rejected for now; it is the transport
   the switch moves to.
4. **Brevo with a verified Gmail sender.** No domain, HTTP, but unverified
   that it still allows a free-mail sender, and DMARC makes it worse than
   Gmail itself. Not pursued.

## 4. The design

### 4.1 `@rag/mail` (new package, like `@rag/push`)
- `server-only`, zero dependencies.
- `smtp.ts`: one connection per drain run over `tls.connect(465)`; reads
  multi-line replies; `EHLO`, `AUTH PLAIN`, then per message `MAIL FROM`,
  `RCPT TO`, `DATA` (dot-stuffed, CRLF), `RSET` between messages, `QUIT`.
  Each reply code is checked; 4xx → retry, 5xx on a recipient → gone.
- `message.ts`: headers (`From`, `To`, `Subject` as an RFC 2047 encoded
  word, `Date`, `Message-ID`, `MIME-Version`, `Content-Type: text/plain;
  charset=utf-8`, `Content-Transfer-Encoding: base64`). Any CR or LF in an
  address, a name or a subject is refused (header injection).
- `resend.ts`: `POST https://api.resend.com/emails` over `fetch`.
- `send.ts`: `sendMail(message) → ok | gone | retry`, the same shape as
  `@rag/push`'s `send.ts`.
- `mailConfig()`: the ONE reader of `MAIL_TRANSPORT` (`smtp` | `resend`),
  `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `RESEND_API_KEY`,
  `MAIL_FROM`, `MAIL_REDIRECT_TO`. Unset = mail off, everything else works.
  The secrets join CLAUDE.md rule 2's bundle grep.

### 4.2 Postgres (one new file, the next number)
- `guest_mail_outbox`: one row per event worth an email: tenant, event id
  (unique), kind, created, claimed, sent, attempts. **No address, no name**:
  those are read at send time.
- `booking_events_guest_mail()`: an AFTER INSERT trigger on
  `booking_events` (definer, `search_path = ''`), mapping § 2's table to a
  kind; writes only the outbox. Tools that seed `confirmed` rows make a
  `created`/`confirmed` event, which is not in the table, so they send
  nothing.
- `mail_claim(p_tenant_id)` / `mail_done(p_results)`: definers, the
  NOTIFIER token only (D-166's `app_notifier`), the token's tenant only.
  The claim returns each row with the stay's guest email, name, reference,
  dates, amounts, pay-by and the guest-visible note, read from the stay at
  that moment. No address (retention removed it, D-131) → marked sent,
  nothing sent. Up to 20 per claim, skip locked, 5 attempts, a claim older
  than 5 minutes taken again, rows older than 48 hours retired unsent.
- The feature `guest_email` (D-127's registry, `defaultOn: false` like
  voice): off, the trigger queues nothing.
- RLS: no policy on the outbox for any token (D-116's pattern); verify gets
  the checks (no token reads it; a chat or staff token is refused by
  `mail_claim`; a positive twin).

### 4.3 The drain
- `drainGuestMail()` in `@rag/bookings` (beside `notify.ts`): claim, render
  (`guestMailMessage()`, the ONE wording, pure and tested), send, report.
- `mailAfter(tenant)` in `apps/web/lib/notify.ts`, run in `after()` on the
  notifier token, called wherever `notifyAfter()` is AND on the routes that
  write the other events: the staff decision (`PATCH bookings/[id]`), the
  payment review, the change decision, the staff stay. The attention poll
  sweeps what a failed drain left, and so does the expiry sweep.

### 4.4 The words
Plain text, the tenant's business name as the From name
(`"<Business> <MAIL_FROM>"`), the guest's language not attempted (English;
the page is English). Subject e.g. "Booking request received · VIL-7K2Q9M".
Dates in the tenant's zone. Money through the one centavos formatter.

### 4.5 Safety
- `MAIL_REDIRECT_TO` (development): every email goes to that one address,
  its subject prefixed with the real recipient. The walks run with it set.
- The feature is off for villa and alteza until the user turns it on.

### 4.6 Settled after the builder check (my calls, for the user to check)
- **One email per stay per transaction.** Approving a cancel writes
  `status → cancelled` and `change → approved`; approving a move cancels the
  old rows ("Rescheduled to …"), inserts confirmed ones and writes `change →
  approved`. The outbox is unique on (tenant, stay, transaction id), and a
  later event of the same transaction replaces the kind when it ranks
  higher: a change decision outranks a status change, so a moved guest gets
  "Your change was approved", never "cancelled".
- **Expired arrives when the sweep runs.** `expire_due_stays()` runs when a
  staff list loads, so the email can be hours late. Accepted for now; the
  daily sweep on the deploy (R-59) is what makes it timely, and the 48-hour
  retirement does not apply to an expiry row's age before the sweep wrote
  it (the row is born when the event is).
- **The privacy text names the email sender.** `lib/legal.ts` gains one
  line (guest emails go through our email provider, Google today), in the
  same placeholder voice; the lawyer review already owed covers it. No new
  gate beyond the per-tenant switch.
- **Reply-To:** see § 4.7 (the user's answer).

### 4.7 Replies go to the business (the user, 2026-11-18)
- A new optional column `tenants.guest_contact_email` (checked shape, like
  `privacy_contact_email`), set by a super user on the platform form
  (Profile), audited (`audit_row()`'s allowlist for tenants).
- `mail_claim` returns it; the email carries `Reply-To: <it>`. With none,
  no Reply-To, and the email ends "Please do not reply to this email. To
  see or change your booking, use Manage booking: <link>."
- Every tenant's guests therefore never reply into the shared Gmail inbox
  unless that tenant has no contact set.

## 5. Left to the builder
- The exact wording of each email (one table, reviewed by the user in the
  walk).
- Which file number and the guards (trap 20) for the new SQL file.
- Whether the payment and change events need their `to_value` read as
  `payment:verified` or from the payments row: read the trigger bodies.
- The walk: one stay through every email, redirected to the user's inbox.

## 6. Checks owed at the end (memory: checks after the last phase)
`@rag/mail` unit tests (a fake SMTP server; header injection; dot-stuffing;
base64 lines ≤ 76), verify's new checks, typecheck (service-import check),
the bundle grep with the SMTP password value, rooms, the browser walk with a
real Gmail send to the user's inbox.
