import { BadRequestException } from '@nestjs/common';
import { KycService } from './kyc.service';
import { ProgressEngineService } from './progress-engine.service';
import { ProfileService } from '../profile/profile.service';

describe('Aadhaar-first KYC, single private selfie, 9-photo cap & photo match', () => {
  it('enforces maximum 9 gallery photos in ProfileService.updatePhotos', async () => {
    const prisma = { $transaction: jest.fn() };
    const service = new ProfileService(prisma as any, {} as any);

    await expect(
      service.updatePhotos('comp-1', {
        galleryPhotos: Array.from({ length: 10 }, (_, i) => `https://cdn.test/${i}.jpg`),
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('queues photo match for manual review without repeating Aadhaar KYC or auto-approving', async () => {
    const prisma = {
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          photoUrl: 'https://cdn.test/cover.jpg',
          galleryPhotos: [{ url: 'https://cdn.test/g1.jpg' }],
        }),
      },
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({
          identitySubmittedAt: new Date('2026-12-16T10:00:00Z'),
          selfieImageUrl: 'https://private.test/selfie.jpg',
        }),
      },
    };
    const service = new KycService(prisma as any, {} as any);
    const res = await service.evaluatePhotoMatch('comp-1');

    expect(res).toMatchObject({
      matched: false,
      status: 'manual_review',
      aadhaarKycDone: true,
      liveSelfieSaved: true,
      publicPhotoCount: 2,
      repeatAadhaarRequired: false,
    });
  });

  it('keeps resumeRoute on CPN_036 (never forcing CPN_037 photo upload) when Aadhaar is pending', async () => {
    const prisma = {
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          termsAccepted: true,
          dateOfBirth: new Date('1995-01-01'),
          gender: 'female',
          displayName: 'Test',
          bio: 'A'.repeat(60),
          interestTags: ['coffee'],
          categories: [{ id: 'c1' }],
          languages: [{ id: 'l1' }],
          photoUrl: 'https://cdn.test/cover.jpg',
          workPreferences: { days: ['mon'] },
          serviceAreas: [{ id: 'a1' }],
          commActivityPrefs: { commStyle: 'friendly' },
          venuePreferences: ['cafe'],
          boundariesAccepted: true,
          galleryPhotos: [],
          profileStatus: 'draft',
          verificationStatus: 'not_started',
        }),
      },
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({
          declarationAgreedAt: new Date(),
          declarationConsents: { eligibilityConfirmed: true, noCriminalRecord: true },
          identityDocumentType: 'AADHAAR',
          identityDocumentUrl: null,
          identitySubmittedAt: null,
        }),
      },
    };
    const engine = new ProgressEngineService(prisma as any);
    const status = await engine.getOnboardingStatus('comp-1');
    expect(status.resumeRoute).toBe('CPN_036_GovernmentIDType');
    expect(status.aadhaarKycDone).toBe(false);
    expect(status.liveSelfieSaved).toBe(false);
    expect(status.photoMatchStatus).toBe('not_ready');
  });
});
