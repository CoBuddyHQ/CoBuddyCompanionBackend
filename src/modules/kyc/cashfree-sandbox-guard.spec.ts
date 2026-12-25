import { BadRequestException } from '@nestjs/common';
import { CashfreeSecureIdService } from './cashfree-secure-id.service';

describe('CashfreeSecureIdService sandbox real-data blocking', () => {
  const origEnv = { ...process.env };
  const origFetch = global.fetch;

  beforeEach(() => {
    process.env = {
      ...origEnv,
      NODE_ENV: 'test',
      CASHFREE_SECURE_ID_CLIENT_ID: 'cf_sandbox_id',
      CASHFREE_SECURE_ID_CLIENT_SECRET: 'cf_sandbox_secret',
      CASHFREE_SECURE_ID_BASE_URL: 'https://sandbox.cashfree.com/verification',
    };
    global.fetch = jest.fn() as any;
  });

  afterAll(() => {
    process.env = origEnv;
    global.fetch = origFetch;
  });

  it('blocks arbitrary/real bank account numbers in sandbox mode before any HTTP call', async () => {
    const svc = new CashfreeSecureIdService();
    await expect(
      svc.verifyBankAccountSync({
        bankAccount: '9876543210987654',
        ifsc: 'HDFC0001234',
        name: 'Real Person',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('blocks arbitrary/real UPI VPAs in sandbox mode before any HTTP call', async () => {
    const svc = new CashfreeSecureIdService();
    await expect(
      svc.verifyUpiVpa({
        vpa: 'realperson@okhdfcbank',
        consentAccepted: true,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('allows documented official Cashfree sandbox dummy bank account', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        account_status: 'VALID',
        reference_id: 'ref_123',
        name_at_bank: 'John Doe',
      }),
    }) as any;
    const svc = new CashfreeSecureIdService();
    const res = await svc.verifyBankAccountSync({
      bankAccount: '026291800001191',
      ifsc: 'YESB0000262',
      name: 'John Doe',
    });
    expect(res.valid).toBe(true);
    expect(res.isSandbox).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});
