import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { IfscLookupService } from './ifsc-lookup.service';
import { KycService } from './kyc.service';

describe('IfscLookupService (Razorpay IFSC)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('returns normalized bank/branch details and caches responses', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        IFSC: 'SBIN0000001',
        BANK: 'State Bank of India',
        BANKCODE: 'SBIN',
        BRANCH: 'KOLKATA MAIN',
        CITY: 'KOLKATA',
        DISTRICT: 'KOLKATA',
        STATE: 'WEST BENGAL',
        ADDRESS: '1 Strand Road',
        IMPS: true,
        NEFT: true,
        RTGS: true,
        UPI: true,
      }),
    }) as any;

    const svc = new IfscLookupService();
    const first = await svc.lookup(' sbin0000001 ');
    const second = await svc.lookup('SBIN0000001');

    expect(first).toMatchObject({
      valid: true,
      ifsc: 'SBIN0000001',
      bank: 'State Bank of India',
      branch: 'KOLKATA MAIN',
      imps: true,
      neft: true,
      rtgs: true,
      upi: true,
      provider: 'razorpay_ifsc',
      lookupOnly: true,
    });
    expect(second.bank).toBe('State Bank of India');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed IFSC without calling external API', async () => {
    global.fetch = jest.fn() as any;
    const svc = new IfscLookupService();
    await expect(svc.lookup('BADIFSC')).rejects.toBeInstanceOf(BadRequestException);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('rejects nonexistent IFSC when Razorpay IFSC returns 404', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404 }) as any;
    const svc = new IfscLookupService();
    await expect(svc.lookup('ZZZZ0999999')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('fails closed with ServiceUnavailableException on upstream 5xx or timeout', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503 }) as any;
    const svc = new IfscLookupService();
    await expect(svc.lookup('HDFC0000001')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('saveBank populates authoritative bank name from IFSC lookup without setting bankVerified=true', async () => {
    process.env.ALLOW_SIMULATED_PAYMENTS = 'true';
    process.env.NODE_ENV = 'development';
    const ifscLookup = {
      lookup: jest.fn().mockResolvedValue({
        valid: true,
        ifsc: 'SBIN0000001',
        bank: 'State Bank of India',
        bankCode: 'SBIN',
        branch: 'KOLKATA MAIN',
        city: 'KOLKATA',
        district: 'KOLKATA',
        state: 'WEST BENGAL',
        address: '1 Strand Road',
        imps: true,
        neft: true,
        rtgs: true,
        upi: true,
        provider: 'razorpay_ifsc',
        lookupOnly: true,
        note: 'Lookup only',
      }),
    };
    const prisma = {
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({ declarationConsents: {} }),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    const progressEngine = { getOnboardingStatus: jest.fn().mockResolvedValue({ pct: 80 }) };
    const kyc = new KycService(
      prisma as any,
      progressEngine as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ifscLookup as any,
    );

    const res = await kyc.saveBank('comp-1', {
      holderName: 'Test Holder',
      accountNumber: '123456789012',
      ifsc: 'sbin0000001',
      bankName: 'Bank Account',
      accountType: 'savings',
    } as any);

    expect(res).toMatchObject({
      success: true,
      bankName: 'State Bank of India',
      ifsc: 'SBIN0000001',
      ifscLookupStatus: 'verified',
      bankVerified: false,
      sandboxVerified: false,
      verificationStatus: 'pending',
    });
    expect(prisma.companionKYC.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          bankName: 'State Bank of India',
          bankVerified: false,
        }),
      }),
    );
  });

  it('saveBank rejects confirmed invalid IFSC (404 -> BadRequestException)', async () => {
    const ifscLookup = {
      lookup: jest.fn().mockRejectedValue(new BadRequestException('IFSC code ZZZZ0999999 was not found.')),
    };
    const prisma = {
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({ declarationConsents: {} }),
        upsert: jest.fn(),
      },
    };
    const kyc = new KycService(
      prisma as any,
      { getOnboardingStatus: jest.fn() } as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ifscLookup as any,
    );

    await expect(
      kyc.saveBank('comp-1', {
        holderName: 'Test Holder',
        accountNumber: '123456789012',
        ifsc: 'ZZZZ0999999',
        accountType: 'savings',
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.companionKYC.upsert).not.toHaveBeenCalled();
  });
});
