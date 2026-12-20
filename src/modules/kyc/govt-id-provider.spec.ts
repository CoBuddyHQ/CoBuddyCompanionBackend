import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { KycService } from './kyc.service';
import { CashfreeSecureIdService } from './cashfree-secure-id.service';
import { ProgressEngineService } from './progress-engine.service';

describe('Govt-ID provider verification guards', () => {
  const originalEnv = process.env;
  const prisma = {
    companionKYC: {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({}),
      update: jest.fn(),
    },
  };
  const progressEngine = {
    getOnboardingStatus: jest.fn().mockResolvedValue({ kycStatusLabel: 'KYC Done · Selfie pending' }),
  };
  const cashfree = new CashfreeSecureIdService();
  const service = new KycService(prisma as any, progressEngine as any, undefined, undefined, undefined, cashfree);

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.companionKYC.findUnique.mockResolvedValue(null);
    process.env = { ...originalEnv };
    delete process.env.CASHFREE_SECURE_ID_CLIENT_ID;
    delete process.env.CASHFREE_SECURE_ID_CLIENT_SECRET;
    delete process.env.CASHFREE_SECURE_ID_BASE_URL;
    delete process.env.KYC_DEMO_ADAPTER_ENABLED;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('requires explicit consent before initiating verification', async () => {
    await expect(
      service.initiateGovtIdVerification('comp-1', {
        documentType: 'AADHAAR',
        idNumber: '234567890123',
        consentAccepted: false,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.companionKYC.upsert).not.toHaveBeenCalled();
  });

  it('validates Aadhaar/VID, PAN, and Driving Licence formats strictly', async () => {
    await expect(
      service.initiateGovtIdVerification('comp-1', {
        documentType: 'AADHAAR',
        idNumber: '12345',
        consentAccepted: true,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.initiateGovtIdVerification('comp-1', {
        documentType: 'PAN',
        idNumber: 'BADPAN',
        consentAccepted: true,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.initiateGovtIdVerification('comp-1', {
        documentType: 'DRIVING_LICENCE',
        idNumber: 'MH1220200012345',
        consentAccepted: true,
      }),
    ).rejects.toThrow('YYYY-MM-DD');
  });

  it('masks ID and returns truthful 503 when Cashfree Secure ID is not configured and demo is off', async () => {
    await expect(
      service.initiateGovtIdVerification('comp-1', {
        documentType: 'AADHAAR',
        idNumber: '2345 6789 0123',
        consentAccepted: true,
      }),
    ).rejects.toThrow(/XXXX XXXX 0123/);

    await expect(
      service.initiateGovtIdVerification('comp-1', {
        documentType: 'PAN',
        idNumber: 'abcde1234f',
        consentAccepted: true,
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('rejects OTP step for PAN and Driving Licence', async () => {
    await expect(
      service.verifyGovtIdOtp('comp-1', {
        documentType: 'PAN',
        referenceId: 'ref-1',
        otp: '123456',
      }),
    ).rejects.toThrow('only supported for Aadhaar OKYC');

    await expect(
      service.verifyGovtIdOtp('comp-1', {
        documentType: 'DRIVING_LICENCE',
        referenceId: 'ref-1',
        otp: '123456',
      }),
    ).rejects.toThrow('only supported for Aadhaar OKYC');
  });

  it('runs demo adapter only outside production with explicit isDemo label and rejects wrong OTP', async () => {
    process.env.NODE_ENV = 'development';
    process.env.KYC_DEMO_ADAPTER_ENABLED = 'true';

    const init: any = await service.initiateGovtIdVerification('comp-1', {
      documentType: 'AADHAAR',
      idNumber: '234567890123',
      consentAccepted: true,
    });
    expect(init.isDemo).toBe(true);
    expect(init.otpRequired).toBe(true);
    expect(init.referenceId).toMatch(/^DEMO-REF-/);

    await expect(
      service.verifyGovtIdOtp('comp-1', {
        documentType: 'AADHAAR',
        referenceId: init.referenceId!,
        otp: '000000',
      }),
    ).rejects.toThrow('Invalid OTP');

    const ok = await service.verifyGovtIdOtp('comp-1', {
      documentType: 'AADHAAR',
      referenceId: init.referenceId!,
      otp: '123456',
    });
    expect(ok).toMatchObject({
      verified: true,
      idVerified: false,
      sandboxVerified: true,
      isDemo: true,
      kycStatusLabel: 'Demo verified (does not approve live KYC)',
    });
    const calls = prisma.companionKYC.upsert.mock.calls;
    const upsertCall = calls[calls.length - 1]?.[0];
    expect(upsertCall?.update?.identitySubmittedAt).toBeUndefined();
    expect(upsertCall?.create?.identitySubmittedAt).toBeUndefined();
  });

  it('never enables demo adapter in production NODE_ENV', async () => {
    process.env.NODE_ENV = 'production';
    process.env.KYC_DEMO_ADAPTER_ENABLED = 'true';

    await expect(
      service.initiateGovtIdVerification('comp-1', {
        documentType: 'AADHAAR',
        idNumber: '234567890123',
        consentAccepted: true,
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('handles duplicate initiate/verify idempotently without resetting verified identity', async () => {
    prisma.companionKYC.findUnique.mockResolvedValue({
      identitySubmittedAt: new Date('2026-12-16T10:00:00Z'),
      identityDocumentType: 'AADHAAR',
    });
    const dup = await service.initiateGovtIdVerification('comp-1', {
      documentType: 'AADHAAR',
      idNumber: '234567890123',
      consentAccepted: true,
    });
    expect(dup).toMatchObject({
      verified: true,
      alreadyVerified: true,
      kycStatusLabel: 'KYC Done · Selfie pending',
    });
  });

  it('reports KYC Done · Selfie pending after identity verified with no live selfie', async () => {
    const engine = new ProgressEngineService({
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          termsAccepted: true,
          profileStatus: 'draft',
          verificationStatus: 'not_started',
          galleryPhotos: [],
          categories: [],
          languages: [],
          serviceAreas: [],
        }),
      },
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({
          identityDocumentType: 'AADHAAR',
          identitySubmittedAt: new Date('2026-12-16T10:00:00Z'),
          selfieImageUrl: null,
          selfieSubmittedAt: null,
        }),
      },
    } as any);
    const status = await engine.getOnboardingStatus('comp-1');
    expect(status.aadhaarKycDone).toBe(true);
    expect(status.liveSelfieSaved).toBe(false);
    expect(status.kycApproved).toBe(false);
    expect(status.kycStatusLabel).toBe('KYC Done · Selfie pending');
  });

  it('distinguishes Admin review pending from photo match under review when submitted', async () => {
    const engine = new ProgressEngineService({
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          termsAccepted: true,
          profileStatus: 'submitted',
          verificationStatus: 'pending_review',
          photoUrl: 'https://example.test/cover.jpg',
          galleryPhotos: [],
          categories: [],
          languages: [],
          serviceAreas: [],
        }),
      },
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({
          identityDocumentType: 'AADHAAR',
          identitySubmittedAt: new Date('2026-12-16T10:00:00Z'),
          selfieImageUrl: 'https://example.test/selfie.jpg',
          selfieSubmittedAt: new Date('2026-12-16T10:05:00Z'),
        }),
      },
    } as any);
    const status = await engine.getOnboardingStatus('comp-1');
    expect(status.idVerified).toBe(true);
    expect(status.kycApproved).toBe(false);
    expect(status.kycStatusLabel).toBe('KYC Submitted · Admin review pending');
  });
});
