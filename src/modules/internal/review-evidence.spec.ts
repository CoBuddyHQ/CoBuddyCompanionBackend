import { InternalService } from './internal.service';

describe('InternalService companion review evidence & resubmission', () => {
  it('returns review evidence for unapproved draft companions with strict PII masking and sandbox payout guard', async () => {
    const prisma = {
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-draft',
          displayName: 'Draft Buddy',
          phone: '+919988776655',
          email: 'draft@example.com',
          city: 'Indore',
          accountStatus: 'active',
          profileStatus: 'draft',
          verificationStatus: 'pending_review',
          hourlyRate: 800,
          travelRadius: 10,
          isOnline: false,
          isAvailable: false,
          serviceAreas: [{ id: 'sa-1', area: 'Vijay Nagar', city: 'Indore' }],
          categories: [{ category: 'cafe_conversation' }],
          languages: [{ language: 'Hindi', proficiency: 'native' }],
          galleryPhotos: [{ id: 'p-1', url: '/uploads/public/g1.jpg', sortOrder: 0 }],
          kyc: {
            identityDocumentType: 'AADHAAR',
            identityDocumentUrl: '/api/v1/companion/uploads/files/f-front',
            selfieImageUrl: '/api/v1/companion/uploads/files/f-selfie',
            maskedPan: 'ABCDE****F',
            bankVerified: true,
            maskedBankAccount: '••••1234',
            bankIfsc: 'YESB0000262',
            declarationConsents: {
              bankVerification: { isSandbox: true, status: 'VALID', nameMatchResult: 'YES' },
            },
          },
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      },
      profileChangeRequest: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const service = new InternalService(prisma as any, {} as any);
    const ev = await service.getCompanionReviewEvidence('comp-draft');

    expect(ev.identity.maskedPhone).toBe('••••••6655');
    expect(ev.identity.maskedEmail).toBe('d•••@example.com');
    expect((ev.identity as any).phone).toBeUndefined();
    expect(ev.kyc.mediaFileIds.front).toBe('f-front');
    expect(ev.kyc.mediaFileIds.selfie).toBe('f-selfie');
    expect(ev.bank.bankIsSandbox).toBe(true);
    expect(ev.bank.payoutEligibility).toBe('SANDBOX_ONLY_DISABLED');
  });

  it('sets resubmit_required and sends actionable notification', async () => {
    const prisma = {
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          verificationStatus: 'pending_review',
          profileStatus: 'submitted',
        }),
        update: jest.fn().mockResolvedValue({
          id: 'comp-1',
          verificationStatus: 'resubmit_required',
          profileStatus: 'draft',
        }),
      },
      companionKYC: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      notification: { create: jest.fn().mockResolvedValue({ id: 'n-1' }) },
    };
    const gw = { emitNotification: jest.fn() };
    const service = new InternalService(prisma as any, gw as any);
    const res = await service.updateVerificationDecision('comp-1', {
      status: 'resubmit_required',
      reason: 'Upload clearer selfie',
    });

    expect(res.status).toBe('resubmit_required');
    expect(prisma.companion.update).toHaveBeenCalledWith({
      where: { id: 'comp-1' },
      data: { verificationStatus: 'resubmit_required', profileStatus: 'draft' },
    });
    expect(gw.emitNotification).toHaveBeenCalledTimes(1);
  });
});
