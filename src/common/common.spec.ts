import { FieldCipher, safeEqual } from './crypto.util.js';
import { maskPhone, normalizePhone, normalizeSaudiPhone } from './phone.js';
import { cleanText, escapeLike } from './text.js';
import { ibanSchema, nationalIdSchema } from '../providers/providers.schemas.js';
import { detectFileType } from '../files/file-sniff.js';
import { envSchema } from '../config/env.js';

describe('normalizeSaudiPhone', () => {
  it.each(['0551234567', '551234567', '+966551234567', '00966551234567', '٠٥٥١٢٣٤٥٦٧', '055 123 4567'])('accepts %s', (v) => {
    expect(normalizeSaudiPhone(v)).toBe('+966551234567');
  });
  it.each(['0451234567', '+971551234567', '05512345', "0551234567' OR 1=1", ''])('rejects %s', (v) => {
    expect(normalizeSaudiPhone(v)).toBeNull();
  });
  it('masks for other parties', () => expect(maskPhone('+966551234931')).toBe('+966 55 ••• 931'));
});

describe('cleanText', () => {
  it('removes CRLF and control characters from single-line fields (log/header injection)', () => {
    expect(cleanText('name\r\nSet-Cookie: x')).toBe('name  Set-Cookie: x');
  });
  it('removes bidi override characters', () => expect(cleanText('abc\u202Edef')).toBe('abc def'));
  it('keeps newlines in multi-line fields', () => expect(cleanText('a\nb', { multiline: true })).toBe('a\nb'));
  it('escapes LIKE wildcards', () => expect(escapeLike('50%_off\\')).toBe('50\\%\\_off\\\\'));
});

describe('FieldCipher', () => {
  const cipher = new FieldCipher(Buffer.alloc(32, 7).toString('base64'));
  it('round-trips and uses a fresh IV each time', () => {
    const a = cipher.encrypt('SA0380000000608010167519', 'providers.iban');
    const b = cipher.encrypt('SA0380000000608010167519', 'providers.iban');
    expect(a).not.toBe(b);
    expect(cipher.decrypt(a, 'providers.iban')).toBe('SA0380000000608010167519');
  });
  it('refuses a value moved to another column (AAD)', () => {
    const a = cipher.encrypt('1087654321', 'providers.national_id');
    expect(() => cipher.decrypt(a, 'providers.iban')).toThrow();
  });
  it('refuses tampered ciphertext', () => {
    const a = cipher.encrypt('secret', 'x').split('.');
    a[3] = Buffer.from('tampered').toString('base64url');
    expect(() => cipher.decrypt(a.join('.'), 'x')).toThrow();
  });
});

describe('safeEqual', () => {
  it('compares', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('provider identity schemas', () => {
  it('accepts a valid Saudi IBAN in any spacing', () => {
    expect(ibanSchema.parse('sa03 8000 0000 6080 1016 7519')).toBe('SA0380000000608010167519');
  });
  it('rejects a bad IBAN checksum', () => expect(ibanSchema.safeParse('SA0380000000608010167518').success).toBe(false));
  it('validates national IDs', () => {
    expect(nationalIdSchema.parse('١٠٨٧٦٥٤٣٢١')).toBe('1087654321');
    expect(nationalIdSchema.safeParse('3087654321').success).toBe(false);
  });
});

describe('detectFileType', () => {
  const png = Buffer.from('89504e470d0a1a0a0000', 'hex');
  it('detects by content, not by name', () => expect(detectFileType(png)?.mime).toBe('image/png'));
  it.each([
    ['SVG', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">'],
    ['HTML', '<!doctype html><script>alert(1)</script>'],
    ['ZIP', 'PK\u0003\u0004zip'],
    ['XML', '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>'],
  ])('rejects %s', (_, content) => expect(detectFileType(Buffer.from(content))).toBeNull());
});

describe('envSchema', () => {
  const good = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://u:p@h/db',
    JWT_ACCESS_SECRET: 'x'.repeat(48),
    OTP_PEPPER: 'y'.repeat(48),
    DATA_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
    PAYMENT_WEBHOOK_SECRET: 'z'.repeat(48),
  };
  it('refuses development adapters and docs in production', () => {
    const r = envSchema.safeParse({ ...good, ENABLE_API_DOCS: 'true' });
    expect(r.success).toBe(false);
    const paths = r.error!.issues.map((i) => i.path[0]);
    expect(paths).toEqual(expect.arrayContaining(['PAYMENT_PROVIDER', 'SMS_PROVIDER', 'ENABLE_API_DOCS']));
  });
  it('refuses short or placeholder secrets', () => {
    expect(envSchema.safeParse({ ...good, NODE_ENV: 'development', JWT_ACCESS_SECRET: 'short' }).success).toBe(false);
    expect(envSchema.safeParse({ ...good, NODE_ENV: 'development', JWT_ACCESS_SECRET: 'change-me-'.repeat(5) }).success).toBe(false);
  });
});

describe('normalizePhone', () => {
  it('keeps Saudi local spellings', () => expect(normalizePhone('0551234567')).toBe('+966551234567'));
  it.each([
    ['+971501234567', '+971501234567'],
    ['00971501234567', '+971501234567'],
    ['+965 5123 4567', '+96551234567'],
  ])('accepts %s', (v, out) => expect(normalizePhone(v)).toBe(out));
  it.each(['0451234567', '+966114567890', '971501234567', '+12', ''])('rejects %s', (v) => expect(normalizePhone(v)).toBeNull());
  it('masks other countries', () => expect(maskPhone('+971501234567')).toBe('+971 ••• 567'));
});
