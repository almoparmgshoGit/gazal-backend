import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { fakeDb } from '../common/test-db.js';
import { envSchema } from '../config/env.js';
import { OtpService } from './otp.service.js';

const PHONE = '+966551234931';
const env = { OTP_PEPPER: 'test-pepper', NODE_ENV: 'test', SMS_PROVIDER: 'authentica' } as never;

/** A provider that makes and checks its own codes (Authentica). */
const provider = (check: () => Promise<boolean>) => ({
  providerIssuesCodes: true,
  deliver: vi.fn().mockResolvedValue(undefined),
  check: vi.fn(check),
});

const setup = (results: unknown[], sms = provider(async () => true)) => {
  const { db, calls } = fakeDb(results);
  return { otp: new OtpService(db, env, sms as never, { assertPhoneAllowed: async () => undefined } as never), calls, sms };
};
const updates = (calls: { method: string }[]) => calls.filter((c) => c.method === 'update').length;

describe('OtpService with a provider that issues the codes (Authentica)', () => {
  it('request: retires pending codes of the phone, sends no code of ours, exposes no devCode', async () => {
    const { otp, calls, sms } = setup([
      [{ id: 'u1', status: 'active' }], // eligibility
      { rows: [{ locked: true }] }, // advisory lock
      [], // last code (cooldown)
      [{ perPhone: 0 }],
      [{ perIp: 0 }],
      undefined, // retire pending rows
      undefined, // insert
    ]);
    const res = await otp.request(PHONE, 'bank_change', '1.2.3.4');
    expect(res).not.toHaveProperty('devCode');
    expect(updates(calls)).toBe(1);
    expect(sms.deliver).toHaveBeenCalledWith(PHONE, null, expect.any(String));
  });

  it('request for an ineligible phone: nothing sent and the owner’s pending code is left alone', async () => {
    const { otp, calls, sms } = setup([[], { rows: [{ locked: true }] }, [], [{ perPhone: 0 }], [{ perIp: 0 }], undefined]);
    await otp.request(PHONE, 'login', '1.2.3.4');
    expect(updates(calls)).toBe(0);
    expect(sms.deliver).not.toHaveBeenCalled();
  });

  it('a failed send does not fail the request (and is not awaited)', async () => {
    const sms = provider(async () => true);
    sms.deliver.mockRejectedValue(new Error('down'));
    const { otp } = setup([[{ id: 'u1', status: 'active' }], { rows: [{ locked: true }] }, [], [{ perPhone: 0 }], [{ perIp: 0 }], undefined, undefined], sms);
    await expect(otp.request(PHONE, 'login', undefined)).resolves.toMatchObject({ expiresInSeconds: 300 });
  });

  it('verify: the provider decides, and the right code yields a ticket', async () => {
    const { otp, sms } = setup([[{ id: 'o1' }], [{ codeHash: 'x', delivered: true }], [{ id: 'o1' }]]);
    await expect(otp.verify(PHONE, 'auth', '123456')).resolves.toHaveProperty('verificationToken');
    expect(sms.check).toHaveBeenCalledWith(PHONE, '123456');
  });

  it('verify: a wrong code (provider says no) is rejected and not consumed', async () => {
    const { otp, calls } = setup([[{ id: 'o1' }], [{ codeHash: 'x', delivered: true }]], provider(async () => false));
    await expect(otp.verify(PHONE, 'auth', '000000')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(updates(calls)).toBe(1); // counted only
  });

  it('a decoy row is never sent to the provider', async () => {
    const { otp, sms } = setup([[{ id: 'o1' }], [{ codeHash: 'x', delivered: false }]]);
    await expect(otp.verify(PHONE, 'auth', '123456')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(sms.check).not.toHaveBeenCalled();
  });

  it('provider outage: 503, with the guess already counted (no free guessing)', async () => {
    const { otp, calls } = setup(
      [[{ id: 'o1', attempts: 0 }], [{ codeHash: 'x', delivered: true, attempts: 1 }]],
      provider(async () => {
        throw new Error('timeout');
      }),
    );
    await expect(otp.consumeCode(PHONE, 'bank_change', '123456')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(updates(calls)).toBe(1);
  });

  it('consumeCode: right code consumes the row once', async () => {
    const { otp, calls } = setup([[{ id: 'o1', attempts: 0 }], [{ codeHash: 'x', delivered: true, attempts: 1 }], [{ id: 'o1' }]]);
    await expect(otp.consumeCode(PHONE, 'bank_change', '123456')).resolves.toBeUndefined();
    expect(updates(calls)).toBe(2);
  });
});

describe('env: SMS_PROVIDER=authentica', () => {
  const base = {
    DATABASE_URL: 'postgres://u:p@h/db',
    JWT_ACCESS_SECRET: 'x'.repeat(40),
    OTP_PEPPER: 'y'.repeat(40),
    DATA_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
    PAYMENT_WEBHOOK_SECRET: 'z'.repeat(40),
  };
  it('needs an API key', () => {
    expect(envSchema.safeParse({ ...base, SMS_PROVIDER: 'authentica' }).success).toBe(false);
    expect(envSchema.safeParse({ ...base, SMS_PROVIDER: 'authentica', AUTHENTICA_API_KEY: 'k'.repeat(20) }).success).toBe(true);
  });
});
