import { describe, expect, it } from 'vitest';
import { FEATURE_KEYS, featureDefault } from './features';
import { updateTenantSchema } from './schemas';

// D-181: guest emails are a feature a super user switches on (OFF with no
// row, like voice), and each tenant names where guests' replies go.
describe('guest email', () => {
  it('is a feature, off until switched on', () => {
    expect(FEATURE_KEYS).toContain('guest_email');
    expect(featureDefault('guest_email' as never)).toBe(false);
  });

  it('takes a guest contact email, or null to clear it', () => {
    expect(updateTenantSchema.safeParse({ guestContactEmail: 'desk@villasol.ph' }).success).toBe(true);
    expect(updateTenantSchema.safeParse({ guestContactEmail: null }).success).toBe(true);
  });

  it('refuses a guest contact email that could add a header', () => {
    expect(updateTenantSchema.safeParse({ guestContactEmail: 'a@b.ph\r\nBcc: x@y.z' }).success).toBe(false);
    expect(updateTenantSchema.safeParse({ guestContactEmail: 'not an address' }).success).toBe(false);
  });
});
