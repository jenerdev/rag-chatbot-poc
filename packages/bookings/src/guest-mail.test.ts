import { beforeEach, describe, expect, it, vi } from 'vitest';

// @rag/mail is server-only and talks to a mail server; here it is a fake, so
// the drain's own logic is what is tested: what is sent, and what is recorded.
const mailConfig = vi.fn();
const openMailer = vi.fn();
vi.mock('@rag/mail', () => ({ mailConfig: () => mailConfig(), openMailer: (...a: unknown[]) => openMailer(...a) }));

const { drainGuestMail, guestMailMessage } = await import('./guest-mail');

const ORIGIN = 'https://book.example.ph';
const row = {
  outbox_id: 7,
  kind: 'received',
  reference: 'VIL-ABC234',
  guest_email: 'ana@example.org',
  guest_name: 'Ana Reyes',
  first_night: '2026-12-18',
  nights: 3,
  amount_due: 1250000,
  pay_by: '2026-11-20T15:59:00Z',
  note: null,
  business_name: 'Villa Sol',
  reply_to: 'desk@villasol.ph',
  timezone: 'Asia/Manila',
};

describe('guestMailMessage', () => {
  it.each([
    ['received', 'Booking request received · VIL-ABC234'],
    ['confirmed', 'Your booking is confirmed · VIL-ABC234'],
    ['cancelled', 'Your booking was cancelled · VIL-ABC234'],
    ['expired', 'Your booking request expired · VIL-ABC234'],
    ['payment_verified', 'Payment received · VIL-ABC234'],
    ['payment_rejected', 'We could not verify your payment · VIL-ABC234'],
    ['change_approved', 'Your change request was approved · VIL-ABC234'],
    ['change_rejected', 'Your change request was not approved · VIL-ABC234'],
  ])('%s: the subject, the reference, the dates and the Manage booking link', (kind, subject) => {
    const m = guestMailMessage(ORIGIN, 'villa', { ...row, kind });
    expect(m.subject).toBe(subject);
    expect(m.to).toBe('ana@example.org');
    expect(m.fromName).toBe('Villa Sol');
    expect(m.text).toContain('VIL-ABC234');
    expect(m.text).toContain('3 nights from Fri 18 Dec 2026');
    expect(m.text).toContain('Manage booking: https://book.example.ph/t/villa/manage?ref=VIL-ABC234');
    expect(m.text.startsWith('Hi Ana Reyes,')).toBe(true);
  });

  it('received: the amount due and the pay-by deadline in the tenant zone', () => {
    const text = guestMailMessage(ORIGIN, 'villa', row).text;
    expect(text).toContain('₱12,500.00');
    expect(text).toContain('Fri 20 Nov 2026, 11:59 pm');
  });

  it('carries the note the guest would see on Manage booking', () => {
    expect(guestMailMessage(ORIGIN, 'villa', { ...row, kind: 'payment_rejected', note: 'Wrong amount' }).text).toContain('Wrong amount');
  });

  it('with no reply address, says not to reply', () => {
    const m = guestMailMessage(ORIGIN, 'villa', { ...row, reply_to: null });
    expect(m.replyTo).toBeNull();
    expect(m.text).toContain('Please do not reply to this email.');
    expect(guestMailMessage(ORIGIN, 'villa', row).replyTo).toBe('desk@villasol.ph');
    expect(guestMailMessage(ORIGIN, 'villa', row).text).not.toContain('do not reply');
  });

  it('one night reads as a date alone', () => {
    expect(guestMailMessage(ORIGIN, 'villa', { ...row, nights: 1 }).text).toContain('Fri 18 Dec 2026');
    expect(guestMailMessage(ORIGIN, 'villa', { ...row, nights: 1 }).text).not.toContain('1 nights');
  });
});

describe('drainGuestMail', () => {
  const rpc = vi.fn();
  const tenant = { id: 3, slug: 'villa', db: { rpc } } as never;

  beforeEach(() => {
    rpc.mockReset();
    mailConfig.mockReset();
    openMailer.mockReset();
  });

  it('does nothing when mail is not configured', async () => {
    mailConfig.mockReturnValue(null);
    expect(await drainGuestMail(tenant, ORIGIN)).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('sends each row on one connection, reports each result, and closes', async () => {
    mailConfig.mockReturnValue({ transport: 'smtp' });
    rpc.mockResolvedValueOnce({ data: [row, { ...row, outbox_id: 8, guest_email: 'ben@example.org' }, { ...row, outbox_id: 9 }], error: null }).mockResolvedValue({ error: null });
    const send = vi.fn().mockResolvedValueOnce('retry').mockResolvedValueOnce('ok').mockResolvedValueOnce('skipped');
    const close = vi.fn();
    openMailer.mockResolvedValue({ send, close });
    const result = await drainGuestMail(tenant, ORIGIN);
    expect(openMailer).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(3);
    expect(close).toHaveBeenCalledTimes(1);
    // Each result is recorded as soon as it is known: a run cut short never
    // sends a recorded email twice.
    expect(rpc.mock.calls.filter(([name]) => name === 'mail_done')).toEqual([
      ['mail_done', { p_results: [{ outbox: 7, result: 'retry' }] }],
      ['mail_done', { p_results: [{ outbox: 8, result: 'ok' }] }],
      ['mail_done', { p_results: [{ outbox: 9, result: 'skipped' }] }],
    ]);
    expect(result).toEqual({ messages: 3, ok: 1, gone: 0, retry: 1, skipped: 1 });
  });

  it('opens no connection when there is nothing to send', async () => {
    mailConfig.mockReturnValue({ transport: 'smtp' });
    rpc.mockResolvedValueOnce({ data: [], error: null });
    expect(await drainGuestMail(tenant, ORIGIN)).toEqual({ messages: 0, ok: 0, gone: 0, retry: 0, skipped: 0 });
    expect(openMailer).not.toHaveBeenCalled();
  });

  it('a message that cannot be built (a bad address) is gone, and the rest still go', async () => {
    mailConfig.mockReturnValue({ transport: 'smtp' });
    rpc.mockResolvedValueOnce({ data: [{ ...row, guest_email: 'a@b\r\nBcc: x@y.z' }, { ...row, outbox_id: 8 }], error: null }).mockResolvedValue({ error: null });
    const send = vi.fn().mockImplementationOnce(() => Promise.reject(new Error('To contains a line break'))).mockResolvedValueOnce('ok');
    openMailer.mockResolvedValue({ send, close: vi.fn() });
    await drainGuestMail(tenant, ORIGIN);
    expect(rpc).toHaveBeenCalledWith('mail_done', { p_results: [{ outbox: 7, result: 'gone' }] });
    expect(rpc).toHaveBeenLastCalledWith('mail_done', { p_results: [{ outbox: 8, result: 'ok' }] });
  });
});
