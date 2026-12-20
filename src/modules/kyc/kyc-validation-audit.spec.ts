import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from '../auth/auth.service';
import { KycService } from './kyc.service';

describe('Companion validation audit rules', () => {
  const buildKycService = () => {
    const prisma = {
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
      },
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          bio: 'Existing bio already saved cleanly by user.',
          city: 'Indore',
          hourlyRate: 900,
          sessionDuration: 120,
          languages: [{ language: 'Hindi' }],
          serviceAreas: [{ area: 'Vijay Nagar' }],
          categories: [{ category: 'cafe_conversation' }],
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      companionLanguage: { deleteMany: jest.fn(), createMany: jest.fn() },
      companionServiceArea: { deleteMany: jest.fn(), createMany: jest.fn() },
      companionCategory: { deleteMany: jest.fn(), createMany: jest.fn() },
    };
    const progressEngine = {
      getOnboardingStatus: jest.fn().mockResolvedValue({ currentStep: 'next' }),
    };
    const internalBridge = {
      syncVerificationCaseToAdmin: jest.fn().mockResolvedValue({}),
    };
    return {
      prisma,
      internalBridge,
      service: new KycService(prisma as any, progressEngine as any, internalBridge as any),
    };
  };

  it('saveDeclaration merges into existing declarationConsents without wiping DigiLocker/bank metadata', async () => {
    const { prisma, service } = buildKycService();
    prisma.companionKYC.findUnique.mockResolvedValue({
      declarationConsents: {
        digilocker: { status: 'VERIFIED_SANDBOX', referenceId: 'ref-1' },
        eligibilityConfirmed: true,
      },
    });
    await service.saveDeclaration('comp-1', { accurateInfo: true });
    expect(prisma.companionKYC.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          declarationConsents: expect.objectContaining({
            digilocker: { status: 'VERIFIED_SANDBOX', referenceId: 'ref-1' },
            eligibilityConfirmed: true,
            accurateInfo: true,
          }),
        }),
      }),
    );
  });

  it('saveBank accepts Cashfree 6-40 alphanumeric & leading zeros and rejects invalid IFSC', async () => {
    const { prisma, service } = buildKycService();
    await service.saveBank('comp-1', {
      holderName: 'Test Partner',
      accountNumber: '026291800001191',
      ifsc: 'yesb0000262',
    });
    expect(prisma.companionKYC.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          maskedBankAccount: '••••1191',
          bankIfsc: 'YESB0000262',
        }),
      }),
    );

    await expect(
      service.saveBank('comp-1', {
        holderName: 'Test Partner',
        accountNumber: '12345',
        ifsc: 'YESB0000262',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.saveBank('comp-1', {
        holderName: 'Test Partner',
        accountNumber: '026291800001191',
        ifsc: 'YESB1000262',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('savePan validates PAN format, GST state code, and cross-field PAN-in-GST match', async () => {
    const { service } = buildKycService();
    await expect(
      service.savePan('comp-1', {
        panName: 'Test Partner',
        panNumber: 'ABCDE1234F',
        hasGST: true,
        gstNumber: '22ZZZZZ9999Z1Z5',
      }),
    ).rejects.toThrow(/match your entered PAN/i);

    await expect(
      service.savePan('comp-1', {
        panName: 'Test Partner',
        panNumber: 'ABCDE1234F',
        hasGST: true,
        gstNumber: '00ABCDE1234F1Z5',
      }),
    ).rejects.toThrow(/15-character GSTIN/i);

    await expect(
      service.savePan('comp-1', {
        panName: 'Test Partner',
        panNumber: 'abcde1234f',
        hasGST: true,
        gstNumber: '22abcde1234f1z5',
      }),
    ).resolves.toMatchObject({ success: true });
  });

  it('saveUpi rejects malformed double-@ UPI IDs and masks 2-character usernames', async () => {
    const { prisma, service } = buildKycService();
    await expect(
      service.saveUpi('comp-1', { upiId: 'foo@bar@upi' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await service.saveUpi('comp-1', { upiId: 'ab@okaxis' });
    expect(prisma.companionKYC.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ maskedUpi: 'a••@okaxis' }),
      }),
    );
  });

  it('saveAddress rejects leading-zero PIN codes and saveBasicDetails rejects minors', async () => {
    const { service } = buildKycService();
    await expect(
      service.saveAddress('comp-1', {
        line1: '123 Test Street',
        city: 'Indore',
        state: 'MP',
        pinCode: '012345',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.saveBasicDetails('comp-1', {
        dateOfBirth: '2015-05-01',
      }),
    ).rejects.toThrow(/18 years old/i);
  });

  it('resubmitKyc persists updatedDocuments and syncs to Admin', async () => {
    const { prisma, internalBridge, service } = buildKycService();
    prisma.companionKYC.update.mockResolvedValue({
      identityDocumentType: 'AADHAAR',
      identityDocumentUrl: 'https://cdn.example/front.jpg',
      selfieImageUrl: 'https://cdn.example/selfie.jpg',
    });
    const res = await service.resubmitKyc('comp-1', {
      updatedDocuments: ['https://cdn.example/front.jpg', 'https://cdn.example/back.jpg'],
    });
    expect(prisma.companionKYC.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          identityDocumentUrl: 'https://cdn.example/front.jpg',
          identityDocumentBackUrl: 'https://cdn.example/back.jpg',
        }),
      }),
    );
    expect(internalBridge.syncVerificationCaseToAdmin).toHaveBeenCalledTimes(1);
    expect(res.adminSynced).toBe(true);
  });

  it('submitKyc does not overwrite existing profile edits with stale draftData', async () => {
    const { prisma, service } = buildKycService();
    prisma.companionKYC.findUnique.mockResolvedValue({
      draftData: JSON.stringify({
        professionalBio: 'Old stale draft bio',
        city: 'OldCity',
        sessionRateINR: 300,
        spokenLanguages: ['OldLang'],
      }),
    });
    await service.submitKyc('comp-1');
    const updateArg = prisma.companion.update.mock.calls[0][0].data;
    expect(updateArg.bio).toBeUndefined();
    expect(updateArg.city).toBeUndefined();
    expect(updateArg.hourlyRate).toBeUndefined();
    expect(prisma.companionLanguage.deleteMany).not.toHaveBeenCalled();
  });

  it('AuthService.setPin rejects mismatched confirmPin and weak sequential/repeated PINs', async () => {
    const prisma = {
      companionPIN: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() },
    };
    const authService = new AuthService(
      prisma as any,
      { sign: jest.fn() } as unknown as JwtService,
      { get: jest.fn() } as unknown as ConfigService,
    );
    await expect(
      authService.setPin('comp-1', { pin: '4829', confirmPin: '4828' }),
    ).rejects.toThrow(/do not match/i);
    await expect(
      authService.setPin('comp-1', { pin: '0123' }),
    ).rejects.toThrow(/sequential/i);
    await expect(
      authService.setPin('comp-1', { pin: '7777' }),
    ).rejects.toThrow(/repeated/i);
    await expect(
      authService.setPin('comp-1', { pin: '4829', confirmPin: '4829' }),
    ).resolves.toMatchObject({ message: 'PIN set successfully' });
  });
});
