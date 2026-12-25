import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { KycService } from './kyc.service';
import { CashfreeSecureIdService } from './cashfree-secure-id.service';

describe('KycService.verifyBank security & Cashfree BAV V2 guards', () => {
  const originalEnv = process.env;
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.CASHFREE_SECURE_ID_CLIENT_ID;
    delete process.env.CASHFREE_SECURE_ID_CLIENT_SECRET;
    delete process.env.CASHFREE_SECURE_ID_BASE_URL;
    jest.restoreAllMocks();
  });

  afterAll(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
  });

  it('refuses unconditional bank verification in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_SIMULATED_PAYMENTS = 'true';
    const prisma = { companionKYC: { update: jest.fn() } };
    const progressEngine = { getOnboardingStatus: jest.fn() };
    const service = new KycService(prisma as any, progressEngine as any);

    await expect(service.verifyBank('comp-1', {} as any)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(prisma.companionKYC.update).not.toHaveBeenCalled();
  });

  it('refuses bank verification outside production when simulated payments are not enabled', async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.ALLOW_SIMULATED_PAYMENTS;
    const prisma = { companionKYC: { update: jest.fn() } };
    const progressEngine = { getOnboardingStatus: jest.fn() };
    const service = new KycService(prisma as any, progressEngine as any);

    await expect(service.verifyBank('comp-1', {} as any)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(prisma.companionKYC.update).not.toHaveBeenCalled();
  });

  it('keeps bankVerified=false even in non-production simulated sandbox mode (sets sandboxVerified only)', async () => {
    process.env.NODE_ENV = 'development';
    process.env.ALLOW_SIMULATED_PAYMENTS = 'true';
    const prisma = {
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({ declarationConsents: {} }),
        update: jest.fn().mockResolvedValue({ bankVerified: false }),
      },
      moduleCompletion: { create: jest.fn().mockResolvedValue({}) },
    };
    const progressEngine = { getOnboardingStatus: jest.fn().mockResolvedValue({ pct: 100 }) };
    const service = new KycService(prisma as any, progressEngine as any);

    const res = await service.verifyBank('comp-1', {} as any);
    expect(res).toMatchObject({
      success: true,
      isSandbox: true,
      bankVerified: false,
      sandboxVerified: true,
      verificationStatus: 'sandbox_verified',
    });
    expect(prisma.companionKYC.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companionId: 'comp-1' },
        data: expect.objectContaining({ bankVerified: false }),
      }),
    );
  });

  it('rejects LIVE bank verification when name_match_result is missing or UNKNOWN', async () => {
    process.env.CASHFREE_SECURE_ID_CLIENT_ID = 'prod_client_id';
    process.env.CASHFREE_SECURE_ID_CLIENT_SECRET = 'prod_client_secret';
    process.env.CASHFREE_SECURE_ID_BASE_URL = 'https://api.cashfree.com/verification';

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        reference_id: 102,
        account_status: 'VALID',
        account_status_code: 'ACCOUNT_IS_VALID',
        name_at_bank: 'UNKNOWN HOLDER',
      }),
    }) as any;

    const prisma = {
      companion: { findUnique: jest.fn().mockResolvedValue({ displayName: 'Test Holder', phone: '9999999999' }) },
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({
          bankHolderName: 'Test Holder',
          bankIfsc: 'HDFC0001234',
          bankVerified: true,
          declarationConsents: {},
        }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      moduleCompletion: { create: jest.fn() },
    };
    const progressEngine = { getOnboardingStatus: jest.fn().mockResolvedValue({ pct: 90 }) };
    const service = new KycService(
      prisma as any,
      progressEngine as any,
      undefined,
      undefined,
      undefined,
      new CashfreeSecureIdService(),
    );

    const res: any = await service.verifyBank('comp-1', {
      bankId: 'bank-1234',
      bankAccount: '12345678901234',
      ifsc: 'HDFC0001234',
      name: 'Test Holder',
    });
    expect(res).toMatchObject({
      success: false,
      bankVerified: false,
      verificationStatus: 'name_mismatch',
    });
    const upsertCall = prisma.companionKYC.upsert.mock.calls[0][0];
    expect(upsertCall.update.bankVerified).toBe(false);
    expect(upsertCall.update.declarationConsents.bankVerification.accountBindingHash).toHaveLength(64);
    expect(JSON.stringify(upsertCall)).not.toContain('12345678901234');
    expect(prisma.moduleCompletion.create).not.toHaveBeenCalled();
  });

  it('rejects LIVE bank verification when Cashfree reports owner name NO_MATCH', async () => {
    process.env.CASHFREE_SECURE_ID_CLIENT_ID = 'prod_client_id';
    process.env.CASHFREE_SECURE_ID_CLIENT_SECRET = 'prod_client_secret';
    process.env.CASHFREE_SECURE_ID_BASE_URL = 'https://api.cashfree.com/verification';

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        reference_id: 101,
        account_status: 'VALID',
        account_status_code: 'ACCOUNT_IS_VALID',
        name_at_bank: 'DIFFERENT PERSON',
        name_match_score: '12.00',
        name_match_result: 'NO_MATCH',
        bank_name: 'HDFC BANK',
      }),
    }) as any;

    const prisma = {
      companion: { findUnique: jest.fn().mockResolvedValue({ displayName: 'Test Holder', phone: '9999999999' }) },
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({
          bankHolderName: 'Test Holder',
          bankIfsc: 'HDFC0001234',
          bankVerified: true,
          declarationConsents: {},
        }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      moduleCompletion: { create: jest.fn() },
    };
    const progressEngine = { getOnboardingStatus: jest.fn().mockResolvedValue({ pct: 90 }) };
    const service = new KycService(
      prisma as any,
      progressEngine as any,
      undefined,
      undefined,
      undefined,
      new CashfreeSecureIdService(),
    );

    const res: any = await service.verifyBank('comp-1', {
      bankId: 'bank-1234',
      bankAccount: '12345678901234',
      ifsc: 'HDFC0001234',
      name: 'Test Holder',
    });
    expect(res).toMatchObject({
      success: false,
      bankVerified: false,
      verificationStatus: 'name_mismatch',
    });
    expect(prisma.companionKYC.upsert.mock.calls[0][0].update.bankVerified).toBe(false);
    expect(prisma.moduleCompletion.create).not.toHaveBeenCalled();
  });

  it('keeps bankVerified=false on Cashfree sandbox VALID and never persists raw account number', async () => {
    process.env.NODE_ENV = 'test';
    process.env.ALLOW_SIMULATED_PAYMENTS = 'true';
    process.env.CASHFREE_SECURE_ID_CLIENT_ID = 'test_client_id';
    process.env.CASHFREE_SECURE_ID_CLIENT_SECRET = 'test_client_secret';
    process.env.CASHFREE_SECURE_ID_BASE_URL = 'https://sandbox.cashfree.com/verification';

    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        reference_id: 34,
        account_status: 'VALID',
        account_status_code: 'ACCOUNT_IS_VALID',
        name_at_bank: 'BHARATHTEST GKUMARUT',
        bank_name: 'YES BANK',
        branch: 'SANTACRUZ, MUMBAI',
        city: 'MUMBAI',
        name_match_score: '90.00',
        name_match_result: 'GOOD_PARTIAL_MATCH',
      }),
    });
    global.fetch = fetchMock as any;

    const prisma = {
      companion: {
        findUnique: jest.fn().mockResolvedValue({ displayName: 'John Doe', phone: '+919999999999' }),
      },
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({
          bankHolderName: 'John Doe',
          bankIfsc: 'YESB0000262',
          bankVerified: false,
          maskedBankAccount: '••••1191',
          declarationConsents: {},
        }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      moduleCompletion: { create: jest.fn() },
    };
    const progressEngine = { getOnboardingStatus: jest.fn().mockResolvedValue({ pct: 90 }) };
    const cashfree = new CashfreeSecureIdService();
    const service = new KycService(prisma as any, progressEngine as any, undefined, undefined, undefined, cashfree);

    const res: any = await service.verifyBank('comp-1', {
      bankId: 'bank-1191',
      bankAccount: '026291800001191',
      ifsc: 'YESB0000262',
      name: 'John Doe',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://sandbox.cashfree.com/verification/bank-account/sync');
    expect(res).toMatchObject({
      success: true,
      provider: 'cashfree_secure_id',
      environment: 'sandbox',
      isSandbox: true,
      sandboxVerified: true,
      bankVerified: false,
      accountStatus: 'VALID',
      referenceId: '34',
      nameAtBank: 'BHARATHTEST GKUMARUT',
    });

    const upsertCall = prisma.companionKYC.upsert.mock.calls[0][0];
    expect(upsertCall.update.bankVerified).toBeUndefined();
    expect(upsertCall.create.bankVerified).toBe(false);
    expect(JSON.stringify(upsertCall)).not.toContain('026291800001191');
    expect(prisma.moduleCompletion.create).not.toHaveBeenCalled();
  });

  it('sets bankVerified=true only on non-sandbox Cashfree VALID response', async () => {
    process.env.CASHFREE_SECURE_ID_CLIENT_ID = 'prod_client_id';
    process.env.CASHFREE_SECURE_ID_CLIENT_SECRET = 'prod_client_secret';
    process.env.CASHFREE_SECURE_ID_BASE_URL = 'https://api.cashfree.com/verification';

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        reference_id: 99,
        account_status: 'VALID',
        account_status_code: 'ACCOUNT_IS_VALID',
        name_at_bank: 'TEST HOLDER',
        name_match_result: 'DIRECT_MATCH',
        name_match_score: '100.00',
        bank_name: 'HDFC BANK',
      }),
    }) as any;

    const prisma = {
      companion: { findUnique: jest.fn().mockResolvedValue({ displayName: 'Test Holder', phone: '9999999999' }) },
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({
          bankHolderName: 'Test Holder',
          bankIfsc: 'HDFC0001234',
          bankVerified: false,
          declarationConsents: {},
        }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      moduleCompletion: { create: jest.fn().mockResolvedValue({}) },
    };
    const progressEngine = { getOnboardingStatus: jest.fn().mockResolvedValue({ pct: 100 }) };
    const service = new KycService(
      prisma as any,
      progressEngine as any,
      undefined,
      undefined,
      undefined,
      new CashfreeSecureIdService(),
    );

    const res: any = await service.verifyBank('comp-1', {
      bankId: 'bank-1234',
      bankAccount: '12345678901234',
      ifsc: 'HDFC0001234',
    });

    expect(res).toMatchObject({
      success: true,
      environment: 'production',
      isSandbox: false,
      sandboxVerified: false,
      bankVerified: true,
    });
    const upsertCall = prisma.companionKYC.upsert.mock.calls[0][0];
    expect(upsertCall.update.bankVerified).toBe(true);
    expect(JSON.stringify(upsertCall)).not.toContain('12345678901234');
    expect(prisma.moduleCompletion.create).toHaveBeenCalledTimes(1);
  });

  it('keeps bankVerified=false on Cashfree INVALID account_status', async () => {
    process.env.CASHFREE_SECURE_ID_CLIENT_ID = 'test_client_id';
    process.env.CASHFREE_SECURE_ID_CLIENT_SECRET = 'test_client_secret';
    process.env.CASHFREE_SECURE_ID_BASE_URL = 'https://sandbox.cashfree.com/verification';

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        reference_id: 55,
        account_status: 'INVALID',
        account_status_code: 'ACCOUNT_IS_INVALID',
      }),
    }) as any;

    const prisma = {
      companion: { findUnique: jest.fn().mockResolvedValue({ displayName: 'John Doe', phone: '9999999999' }) },
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({ bankIfsc: 'YESB0000262', bankVerified: false, declarationConsents: {} }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      moduleCompletion: { create: jest.fn() },
    };
    const progressEngine = { getOnboardingStatus: jest.fn().mockResolvedValue({ pct: 80 }) };
    const service = new KycService(
      prisma as any,
      progressEngine as any,
      undefined,
      undefined,
      undefined,
      new CashfreeSecureIdService(),
    );

    const res: any = await service.verifyBank('comp-1', {
      bankId: 'bank-1191',
      bankAccount: '026291800001191',
      ifsc: 'YESB0000262',
    });

    expect(res).toMatchObject({
      success: false,
      bankVerified: false,
      sandboxVerified: false,
      accountStatus: 'INVALID',
    });
    expect(prisma.companionKYC.upsert.mock.calls[0][0].update.bankVerified).toBeUndefined();
  });

  it('maps Cashfree 403 ip_validation_failed cleanly without leaking IP or secret', async () => {
    process.env.CASHFREE_SECURE_ID_CLIENT_ID = 'test_client_id';
    process.env.CASHFREE_SECURE_ID_CLIENT_SECRET = 'super_secret_value';
    process.env.CASHFREE_SECURE_ID_BASE_URL = 'https://sandbox.cashfree.com/verification';

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({
        type: 'authentication_error',
        code: 'ip_validation_failed',
        message: 'IP not whitelisted. Your current ip is 152.58.58.90.',
      }),
    }) as any;

    const prisma = {
      companion: { findUnique: jest.fn().mockResolvedValue({ displayName: 'John Doe', phone: '9999999999' }) },
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({ bankIfsc: 'YESB0000262', bankVerified: false, declarationConsents: {} }),
        upsert: jest.fn(),
      },
    };
    const service = new KycService(
      prisma as any,
      { getOnboardingStatus: jest.fn() } as any,
      undefined,
      undefined,
      undefined,
      new CashfreeSecureIdService(),
    );

    await expect(
      service.verifyBank('comp-1', {
        bankId: 'bank-1191',
        bankAccount: '026291800001191',
        ifsc: 'YESB0000262',
      }),
    ).rejects.toThrow(/IP whitelist is pending/);
    expect(prisma.companionKYC.upsert).not.toHaveBeenCalled();
  });

  it('validates missing/invalid bank account and IFSC before calling Cashfree', async () => {
    process.env.CASHFREE_SECURE_ID_CLIENT_ID = 'test_client_id';
    process.env.CASHFREE_SECURE_ID_CLIENT_SECRET = 'test_client_secret';
    process.env.CASHFREE_SECURE_ID_BASE_URL = 'https://sandbox.cashfree.com/verification';

    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;

    const prisma = {
      companion: { findUnique: jest.fn().mockResolvedValue({ displayName: 'John Doe', phone: '9999999999' }) },
      companionKYC: { findUnique: jest.fn().mockResolvedValue({ bankIfsc: 'YESB0000262' }) },
    };
    const service = new KycService(
      prisma as any,
      { getOnboardingStatus: jest.fn() } as any,
      undefined,
      undefined,
      undefined,
      new CashfreeSecureIdService(),
    );

    await expect(service.verifyBank('comp-1', { bankId: 'bank-1' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.verifyBank('comp-1', { bankId: 'bank-1', bankAccount: '12', ifsc: 'YESB0000262' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.verifyBank('comp-1', { bankId: 'bank-1', bankAccount: '026291800001191', ifsc: 'BADIFSC' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
