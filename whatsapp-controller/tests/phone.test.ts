import { describe, expect, it } from 'vitest';
import { isLidJid, maskPhone, normalizePhone, parsePhoneListStrict, toChatId } from '../src/domain/phone.js';

describe('phone normalization', () => {
  it('normalizes E.164, bare digits and @c.us JIDs', () => {
    expect(normalizePhone('+919876543210')).toBe('+919876543210');
    expect(normalizePhone('919876543210')).toBe('+919876543210');
    expect(normalizePhone('919876543210@c.us')).toBe('+919876543210');
    expect(normalizePhone('919876543210@s.whatsapp.net')).toBe('+919876543210');
    expect(normalizePhone('+91 98765-43210')).toBe('+919876543210');
  });

  it('fails closed on LIDs, groups and junk', () => {
    expect(normalizePhone('123456789012345@lid')).toBeNull();
    expect(normalizePhone('120363000000@g.us')).toBeNull();
    expect(normalizePhone('')).toBeNull();
    expect(normalizePhone(null)).toBeNull();
    expect(isLidJid('123@lid')).toBe(true);
    expect(isLidJid('123@c.us')).toBe(false);
  });

  it('round-trips to chatId and masks for logs', () => {
    expect(toChatId('+919876543210')).toBe('919876543210@c.us');
    expect(maskPhone('+919876543210')).toContain('43210'.slice(-2));
    expect(maskPhone('+919876543210')).not.toContain('98765');
    expect(maskPhone(null)).toBe('(unknown)');
  });

  it('strict list parsing rejects placeholders/typos', () => {
    expect(parsePhoneListStrict('+919876543210,+919123456789', 'X')).toEqual(['+919876543210', '+919123456789']);
    expect(() => parsePhoneListStrict('+91XXXXXXXXXX', 'ADMIN_PHONE_NUMBERS')).toThrow(/invalid phone/i);
    expect(parsePhoneListStrict('', 'X')).toEqual([]);
  });
});
