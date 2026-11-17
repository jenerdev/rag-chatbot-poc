import { describe, expect, it } from 'vitest';
import { mailConfig } from './config.js';

const smtp = { MAIL_TRANSPORT: 'smtp', MAIL_FROM: 'me@gmail.com', SMTP_HOST: 'smtp.gmail.com', SMTP_USER: 'me@gmail.com', SMTP_PASSWORD: 'abcd' };

describe('mailConfig', () => {
  it('is null when MAIL_TRANSPORT is unset', () => {
    expect(mailConfig({})).toBeNull();
    expect(mailConfig({ MAIL_TRANSPORT: '  ' })).toBeNull();
  });

  it('reads smtp with port 465 by default', () => {
    expect(mailConfig(smtp)).toEqual({ transport: 'smtp', from: 'me@gmail.com', redirectTo: null, smtp: { host: 'smtp.gmail.com', port: 465, user: 'me@gmail.com', password: 'abcd' } });
  });

  it('names the missing variable', () => {
    const { SMTP_PASSWORD: _, ...rest } = smtp;
    expect(() => mailConfig(rest)).toThrow(/SMTP_PASSWORD/);
    expect(() => mailConfig({ MAIL_TRANSPORT: 'resend', MAIL_FROM: 'a@b.c' })).toThrow(/RESEND_API_KEY/);
    expect(() => mailConfig({ MAIL_TRANSPORT: 'carrier-pigeon' })).toThrow(/MAIL_TRANSPORT/);
  });

  it('passes MAIL_REDIRECT_TO through, and reads resend', () => {
    expect(mailConfig({ ...smtp, MAIL_REDIRECT_TO: 'dev@x.y' })!.redirectTo).toBe('dev@x.y');
    expect(mailConfig({ MAIL_TRANSPORT: 'resend', MAIL_FROM: 'no-reply@d.ph', RESEND_API_KEY: 're_x' })).toEqual({ transport: 'resend', from: 'no-reply@d.ph', redirectTo: null, resendKey: 're_x' });
  });
});
