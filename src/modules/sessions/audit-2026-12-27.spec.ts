import { BadRequestException } from '@nestjs/common';
import { SessionsService } from './sessions.service';
import { InternalService } from '../internal/internal.service';

describe('CoBuddy 2026-12-27 Flow Audit Regressions (Companion Backend)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('#02 Companion verifyCustomer rejects next-day booking (>30 min before start)', async () => {
    const tomorrow = new Date(Date.now() + 24 * 60 * 60_000);
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'sess-next',
          requestId: 'req-next',
          companionId: 'comp-1',
          status: 'upcoming',
          sessionPassCode: '1234',
          scheduledStart: tomorrow,
          scheduledEnd: new Date(tomorrow.getTime() + 60 * 60_000),
          durationMinutes: 60,
          request: { paymentStatus: 'paid', bookingRef: 'CB-202' },
        }),
      },
    };
    const service = new SessionsService(prisma as any, {} as any);
    await expect(
      service.verifyCustomer('comp-1', 'sess-next', '1234'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('#07 & #10 toSessionResponse includes venue lat/lng from cached master bundle and preserves request.paymentStatus', () => {
    const now = new Date();
    const internalBridge = {
      getCachedMasterBundle: jest.fn().mockReturnValue({
        venues: [
          { id: 'v-42', name: 'Blue Tokai', lat: 28.6315, lng: 77.2167 },
        ],
      }),
    };
    const service = new SessionsService(
      {} as any,
      {} as any,
      internalBridge as any,
    );
    const res = service.toSessionResponse({
      id: 'sess-42',
      requestId: 'req-42',
      status: 'active',
      category: 'CAFE_CONVERSATION',
      customerId: 'cust-1',
      customerInitials: 'A.S.',
      customerTrustScore: 95,
      customerVerified: true,
      customerSessionCount: 1,
      customerSafetyConsent: true,
      customerIdentityVerified: true,
      venueId: 'v-42',
      venueName: 'Blue Tokai',
      venueArea: 'CP',
      venueCity: 'New Delhi',
      isVenueApproved: true,
      venueType: 'CAFE',
      venueMeetingPoint: 'Gate 2',
      venueLandmark: 'Metro',
      scheduledStart: now,
      scheduledEnd: new Date(now.getTime() + 60 * 60_000),
      durationMinutes: 60,
      language: 'en',
      baseEarning: 999,
      bonusEarning: 0,
      estimatedTotal: 999,
      safetyTimerActive: false,
      createdAt: now,
      request: { paymentStatus: 'paid', bookingRef: 'CB-042' },
    });
    expect(res.paymentStatus).toBe('paid');
    expect(res.venue).toMatchObject({
      venueId: 'v-42',
      lat: 28.6315,
      lng: 77.2167,
      latitude: 28.6315,
      longitude: 77.2167,
    });
  });

  it('#09 updateLocation reports adminReceived=true and customerDelivered=false when Customer relay returns 503', async () => {
    const prevAdmin = process.env.ADMIN_API_URL;
    const prevCust = process.env.CUSTOMER_API_URL;
    const prevSecret = process.env.INTERNAL_SERVICE_SECRET;
    process.env.ADMIN_API_URL = 'https://admin.example.test';
    process.env.CUSTOMER_API_URL = 'https://customer.example.test';
    process.env.INTERNAL_SERVICE_SECRET = 'test-s2s-secret';

    jest.spyOn(global, 'fetch' as any).mockImplementation(async (url: string) => {
      if (String(url).includes('admin.example.test')) {
        return { ok: true, status: 200 };
      }
      return { ok: false, status: 503 };
    });

    try {
      const now = new Date();
      const prisma = {
        session: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'sess-loc',
            requestId: 'req-loc',
            companionId: 'comp-1',
            status: 'active',
            scheduledStart: now,
            scheduledEnd: new Date(now.getTime() + 60 * 60_000),
            durationMinutes: 60,
          }),
        },
      };
      const service = new SessionsService(prisma as any, {} as any);
      const out: any = await service.updateLocation(
        'comp-1',
        'sess-loc',
        {
          latitude: 12.9716,
          longitude: 77.5946,
          accuracy: 10,
          timestamp: now.toISOString(),
          consentGranted: true,
        } as any,
      );
      expect(out.adminReceived).toBe(true);
      expect(out.customerDelivered).toBe(false);
      expect(out.deliveryStatus).toBe('admin_only_customer_pending');
    } finally {
      if (prevAdmin === undefined) delete process.env.ADMIN_API_URL;
      else process.env.ADMIN_API_URL = prevAdmin;
      if (prevCust === undefined) delete process.env.CUSTOMER_API_URL;
      else process.env.CUSTOMER_API_URL = prevCust;
      if (prevSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
      else process.env.INTERNAL_SERVICE_SECRET = prevSecret;
    }
  });

  it('#03 offline opted-in companion exposes isBookable=true and isBookNowAvailable=false', async () => {
    const prisma = {
      companion: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'comp-sched',
          displayName: 'Sched Buddy',
          accountStatus: 'active',
          verificationStatus: 'approved',
          isAvailable: false,
          isOnline: false,
          hourlyRate: 800,
          lastActiveAt: null,
          workPreferences: { acceptScheduledBookings: true },
          weeklySchedules: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(day => ({
              day, active: true, times: '09:00 AM - 06:00 PM',
            })),
          blockedDates: [],
          serviceAreas: [],
          languages: [],
          categories: ['cafe_conversation'],
          photos: [],
          vacationEnabled: false,
          reviews: [],
        }),
      },
      bookingRequest: { findMany: jest.fn().mockResolvedValue([]) },
      session: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new InternalService(prisma as any, {} as any);
    const detail: any = await service.getCompanionById('comp-sched');
    expect(detail.isOnline).toBe(false);
    expect(detail.acceptsScheduled).toBe(true);
    expect(detail.isBookable).toBe(true);
    expect(detail.isBookNowAvailable).toBe(false);
  });
});
