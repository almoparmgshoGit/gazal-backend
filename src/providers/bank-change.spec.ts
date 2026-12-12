import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { OtpService } from '../auth/otp.service.js';
import { hmacSha256 } from '../common/crypto.util.js';
import { fakeDb } from '../common/test-db.js';
import { bankSchema } from './providers.schemas.js';
import { ProvidersService } from './providers.service.js';

const PEPPER = 'test-pepper';
const PHONE = '+966551234931';
const hash = (purpose: string, code: string, phone = PHONE) => hmacSha256(PEPPER, `${phone}|${purpose}|${code}`);
const env = { OTP_PEPPER: PEPPER, NODE_ENV: 'test', SMS_PROVIDER: 'console' } as never;
const params = (where: unknown) => new PgDialect().sqlToQuery(where as SQL).params;

const otpWith = (results: unknown[]) => {
  const { db, calls, remaining } = fakeDb(results);
  return { otp: new OtpService(db, env, { providerIssuesCodes: false, deliver: vi.fn(), check: vi.fn() } as never), calls, remaining };
};
const updates = (calls: { method: string }[]) => calls.filter((c) => c.method === 'update').length;

describe('OtpService.consumeCode (bank_change)', () => {
  it('looks the code up for this phone and the bank_change purpose only', async () => {
    const { otp, calls } = otpWith([[]]);
    await expect(otp.consumeCode(PHONE, 'bank_change', '123456')).rejects.toBeInstanceOf(BadRequestException);
    const where = calls.find((c) => c.method === 'where')!.args[0];
    expect(params(where)).toEqual(expect.arrayContaining([PHONE, 'bank_change']));
  });

  it('rejects a code issued for another purpose (the purpose is part of the hash)', async () => {
    const { otp, calls } = otpWith([[{ id: 'o1', attempts: 0 }], [{ codeHash: hash('auth', '123456'), delivered: true, attempts: 1 }]]);
    await expect(otp.consumeCode(PHONE, 'bank_change', '123456')).rejects.toThrow('Verification code is incorrect');
    expect(updates(calls)).toBe(1); // counted, never consumed
  });

  it('and a bank_change code is not accepted by the sign-in verification', async () => {
    const { otp } = otpWith([[{ id: 'o1' }], [{ codeHash: hash('bank_change', '123456'), delivered: true }]]);
    await expect(otp.verify(PHONE, 'auth', '123456')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('a wrong code counts an attempt atomically and is not consumed', async () => {
    const { otp, calls } = otpWith([[{ id: 'o1', attempts: 2 }], [{ codeHash: hash('bank_change', '111111'), delivered: true, attempts: 3 }]]);
    await expect(otp.consumeCode(PHONE, 'bank_change', '999999')).rejects.toThrow('Verification code is incorrect');
    const set = calls.find((c) => c.method === 'set')!.args[0] as Record<string, unknown>;
    expect(Object.keys(set)).toEqual(['attempts']);
    expect(params(calls.filter((c) => c.method === 'where')[1].args[0])).toContain(5); // attempts < MAX in the UPDATE
    expect(updates(calls)).toBe(1);
  });

  it('the last wrong guess kills the code; afterwards even the right code is refused', async () => {
    const last = otpWith([[{ id: 'o1', attempts: 4 }], [{ codeHash: hash('bank_change', '111111'), delivered: true, attempts: 5 }]]);
    await expect(last.otp.consumeCode(PHONE, 'bank_change', '999999')).rejects.toThrow('Too many wrong attempts');
    const dead = otpWith([[{ id: 'o1', attempts: 5 }]]);
    await expect(dead.otp.consumeCode(PHONE, 'bank_change', '111111')).rejects.toThrow('Too many wrong attempts');
    expect(updates(dead.calls)).toBe(0);
    // A guess racing past the limit: the conditional UPDATE matches nothing.
    const raced = otpWith([[{ id: 'o1', attempts: 4 }], []]);
    await expect(raced.otp.consumeCode(PHONE, 'bank_change', '111111')).rejects.toThrow('Too many wrong attempts');
  });

  it('an expired (or already used) code is not found', async () => {
    const { otp, calls } = otpWith([[]]);
    await expect(otp.consumeCode(PHONE, 'bank_change', '111111')).rejects.toThrow('Verification code expired');
    expect(updates(calls)).toBe(0);
  });

  it('a correct code is consumed by one conditional UPDATE; a concurrent reuse loses', async () => {
    const ok = otpWith([[{ id: 'o1', attempts: 0 }], [{ codeHash: hash('bank_change', '111111'), delivered: true, attempts: 1 }], [{ id: 'o1' }]]);
    await expect(ok.otp.consumeCode(PHONE, 'bank_change', '111111')).resolves.toBeUndefined();
    expect(updates(ok.calls)).toBe(2);
    expect(ok.remaining()).toBe(0);

    const reused = otpWith([[{ id: 'o1', attempts: 0 }], [{ codeHash: hash('bank_change', '111111'), delivered: true, attempts: 1 }], []]);
    await expect(reused.otp.consumeCode(PHONE, 'bank_change', '111111')).rejects.toThrow('Verification code expired');
  });

  it('a decoy row never verifies, even with the matching hash', async () => {
    const { otp } = otpWith([[{ id: 'o1', attempts: 0 }], [{ codeHash: hash('bank_change', '111111'), delivered: false, attempts: 1 }]]);
    await expect(otp.consumeCode(PHONE, 'bank_change', '111111')).rejects.toThrow('Verification code is incorrect');
  });
});

describe('ProvidersService bank change', () => {
  const provider = { id: 'p1', ownerUserId: 'u1', status: 'approved', ibanLast4: '1111' };
  const input = { bankName: 'الراجحي', accountHolderName: 'سعود العنزي', iban: 'SA0380000000608010167519', otpCode: '1234' };
  const make = (results: unknown[], otp: Partial<Record<'request' | 'consumeCode', ReturnType<typeof vi.fn>>>) => {
    const { db, calls, remaining } = fakeDb(results);
    const cipher = { encrypt: vi.fn(() => 'enc') };
    const audit = { record: vi.fn() };
    const notifications = { notify: vi.fn() };
    const svc = new ProvidersService(db, cipher as never, {} as never, otp as never, audit as never, {} as never, notifications as never, {} as never, { publish: vi.fn() } as never);
    return { svc, calls, remaining, cipher, audit, notifications };
  };

  it('the body cannot name a phone (or a password): strict schema', () => {
    expect(bankSchema.safeParse(input).success).toBe(true);
    expect(bankSchema.safeParse({ ...input, phone: '+966500000000' }).success).toBe(false);
    expect(bankSchema.safeParse({ ...input, currentPassword: 'x' }).success).toBe(false);
    expect(bankSchema.safeParse({ ...input, otpCode: '123' }).success).toBe(false);
  });

  it('the code goes to the phone stored on the account, and is never in the response', async () => {
    const request = vi.fn(async () => ({ resendAfterSeconds: 60, expiresInSeconds: 300, devCode: '123456' }));
    const { svc } = make([[provider], [{ phone: PHONE }]], { request });
    const res = await svc.requestBankOtp('u1', '1.2.3.4');
    expect(request).toHaveBeenCalledWith(PHONE, 'bank_change', '1.2.3.4');
    expect(res).toEqual({ phoneMasked: '+966 55 ••• 931', resendAfterSeconds: 60, expiresInSeconds: 300 });
  });

  it('no provider profile: no code is sent', async () => {
    const request = vi.fn();
    const { svc } = make([[]], { request });
    await expect(svc.requestBankOtp('u1')).rejects.toThrow('No provider profile');
    expect(request).not.toHaveBeenCalled();
  });

  it('a rejected code changes nothing', async () => {
    const consumeCode = vi.fn(async () => {
      throw new BadRequestException('Verification code is incorrect');
    });
    const { svc, calls, audit, notifications } = make([[provider], [{ phone: PHONE }]], { consumeCode });
    await expect(svc.updateBank('u1', input)).rejects.toThrow('Verification code is incorrect');
    expect(calls.filter((c) => c.method === 'update')).toHaveLength(0);
    expect(audit.record).not.toHaveBeenCalled();
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('success: verifies against the stored phone, writes the encrypted IBAN, audits and notifies the owner', async () => {
    const consumeCode = vi.fn(async () => undefined);
    const { svc, calls, cipher, audit, notifications, remaining } = make([[provider], [{ phone: PHONE }], []], { consumeCode });
    await expect(svc.updateBank('u1', input, '1.2.3.4')).resolves.toEqual({ ibanMasked: 'SA•• •••• •••• 7519' });
    expect(consumeCode).toHaveBeenCalledWith(PHONE, 'bank_change', '1234');
    expect(cipher.encrypt).toHaveBeenCalledWith(input.iban, 'providers.iban');
    expect(calls.find((c) => c.method === 'set')!.args[0]).toMatchObject({ ibanEnc: 'enc', ibanLast4: '7519', bankName: 'الراجحي' });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'provider.bank_changed', entityId: 'p1', metadata: { oldLast4: '1111', newLast4: '7519' }, ip: '1.2.3.4' }),
    );
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', role: 'provider', kind: 'provider_bank_changed', body: expect.stringContaining('7519') }),
      expect.anything(),
    );
    expect(remaining()).toBe(0);
  });
});
