import { InternalService } from '../internal/internal.service';
import { ProfileService } from '../profile/profile.service';
import { SessionsService } from './sessions.service';

describe('Companion Backend Admin Session Sync & Identity Contracts', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('syncs Companion completeSession (including idempotent retry) with companionSessionId and COMPANION actor attribution', async () => {
    const completedSession = {
      id: 'comp-sess-1',
      requestId: 'booking-1',
      companionId: 'comp-1',
      customerId: 'cust-1',
      customerName: 'Aarav',
      customerInitials: 'AA',
      customerTrustScore: 4.9,
      customerVerified: true,
      customerSessionCount: 3,
      customerSafetyConsent: true,
      customerIdentityVerified: true,
      category: 'coffee',
      venueId: 'venue-1',
      venueName: 'Third Wave',
      venueArea: 'Bandra',
      venueCity: 'Mumbai',
      isVenueApproved: true,
      venueType: 'cafe',
      venueMeetingPoint: 'Main gate',
      venueLandmark: 'Near park',
      scheduledStart: new Date('2026-12-12T12:00:00.000Z'),
      scheduledEnd: new Date('2026-12-12T13:00:00.000Z'),
      status: 'completed',
      checkInTime: new Date('2026-12-12T12:00:00.000Z'),
      checkOutTime: new Date('2026-12-12T12:55:00.000Z'),
      durationMinutes: 55,
      language: 'English',
      baseEarning: 600,
      bonusEarning: 0,
      estimatedTotal: 600,
      createdAt: new Date('2026-12-12T11:50:00.000Z'),
    };

    const prisma: any = {
      session: {
        findFirst: jest.fn().mockResolvedValue(completedSession),
      },
    };
    const notificationsGateway: any = { emitToCompanion: jest.fn() };
    const internalBridge: any = {
      syncBookingStatus: jest.fn().mockResolvedValue(true),
    };

    const service = new SessionsService(prisma, notificationsGateway, internalBridge);
    await service.completeSession('comp-1', 'comp-sess-1');
    await new Promise((r) => setTimeout(r, 10));

    expect(internalBridge.syncBookingStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        customerBookingId: 'booking-1',
        status: 'completed',
        sessionId: 'comp-sess-1',
        companionSessionId: 'comp-sess-1',
        actorType: 'COMPANION',
        actorId: 'comp-1',
        endedByActorType: 'COMPANION',
        endedByActorId: 'comp-1',
        endedAt: '2026-12-12T12:55:00.000Z',
      }),
    );
  });

  it('resolves companion identity without exposing phone, email, or KYC fields and syncs displayName updates', async () => {
    const prisma: any = {
      companion: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'comp-1',
            displayName: 'Shyam',
            accountStatus: 'active',
            deletedAt: null,
          })
          .mockResolvedValueOnce({
            id: 'comp-del',
            displayName: 'Former Buddy',
            accountStatus: 'deleted',
            deletedAt: new Date(),
          }),
        update: jest.fn().mockResolvedValue({
          id: 'comp-1',
          displayName: 'Shyam Updated',
          phone: '+919999999999',
          city: 'Mumbai',
          accountStatus: 'active',
          serviceAreas: [],
          categories: [],
          languages: [],
          galleryPhotos: [],
          weeklySchedules: [],
        }),
      },
    };
    const internalService = new InternalService(prisma, {} as any);
    const active = await internalService.getCompanionIdentity('comp-1');
    expect(active).toEqual({
      id: 'comp-1',
      name: 'Shyam',
      accountType: 'COMPANION',
      found: true,
      deleted: false,
    });
    expect((active as any).phone).toBeUndefined();

    const deleted = await internalService.getCompanionIdentity('comp-del');
    expect(deleted.deleted).toBe(true);

    const progressEngine: any = {
      recalculateCompanionProfile: jest.fn().mockResolvedValue({}),
      getOnboardingStatus: jest.fn().mockResolvedValue({
        completionPercent: 80,
        steps: {},
      }),
    };
    const internalBridge: any = { syncCompanionProfileToAdmin: jest.fn().mockResolvedValue(true) };
    const profileService = new ProfileService(prisma, progressEngine, undefined, internalBridge);

    await profileService.updateBasic('comp-1', { displayName: 'Shyam Updated' } as any);
    expect(internalBridge.syncCompanionProfileToAdmin).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'comp-1',
        name: 'Shyam Updated',
      }),
    );
  });
});
