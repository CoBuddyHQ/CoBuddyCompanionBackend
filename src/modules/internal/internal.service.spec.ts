import { ServiceUnavailableException } from '@nestjs/common';
import { InternalService } from './internal.service';

describe('InternalService public profile contract', () => {
  it('does not fabricate profile rates, location, or availability', () => {
    const service = new InternalService({} as any, {} as any);
    const publicProfile = (service as any).sanitizeCompanionPublic({
      id: 'companion-1',
      displayName: 'A Companion',
      hourlyRate: null,
      city: null,
      rating: 0,
      totalReviews: 0,
      totalSessions: 0,
      isAvailable: false,
      isOnline: false,
      weeklySchedules: [],
      serviceAreas: [],
      categories: [],
      languages: [],
      galleryPhotos: [],
    });

    expect(publicProfile.hourlyRate).toBeNull();
    expect(publicProfile.startingRate).toBeNull();
    expect(publicProfile.pricing).toEqual([]);
    expect(publicProfile.services).toEqual([]);
    expect(publicProfile.city).toBeNull();
    expect(publicProfile.isAvailable).toBe(false);
    expect(publicProfile.isOnline).toBe(false);
    expect(publicProfile.rating).toBe(0);
    expect(publicProfile.reviews.average).toBe(0);
    expect(publicProfile.reviews.count).toBe(0);
    expect(publicProfile.reviews.categories).toBeNull();
    expect(publicProfile.schedule).toBeNull();
    expect(publicProfile.travelPreference).toBeNull();
  });

  it('never leaks private contact or KYC fields and builds real pricing and rules from DB', () => {
    const service = new InternalService({} as any, {} as any);
    const publicProfile = (service as any).sanitizeCompanionPublic({
      id: 'comp-qa',
      displayName: 'QA Buddy',
      phone: '+919999999999',
      email: 'private@example.com',
      dateOfBirth: new Date('1996-01-01'),
      settings: { showAge: false, showInSearch: true },
      hourlyRate: 600,
      sessionDuration: 60,
      willingToTravel: true,
      travelRadius: 10,
      boundariesAccepted: true,
      verificationStatus: 'approved',
      venuePreferences: ['cafe'],
      city: 'Mumbai',
      rating: 4.7,
      totalReviews: 3,
      totalSessions: 3,
      isAvailable: true,
      isOnline: true,
      lastActiveAt: new Date(),
      weeklySchedules: [],
      serviceAreas: [{ id: 'sa-1', area: 'Bandra', city: 'Mumbai' }],
      categories: [{ category: 'events' }, { category: 'bookstore' }],
      languages: [{ language: 'English', proficiency: 'fluent' }],
      galleryPhotos: [],
      kyc: { policeVerificationUrl: '/private/police.pdf', maskedPan: 'ABCDE1234F' },
    });

    expect((publicProfile as any).phone).toBeUndefined();
    expect((publicProfile as any).email).toBeUndefined();
    expect((publicProfile as any).kyc).toBeUndefined();
    expect(publicProfile.age).toBeNull();
    expect(publicProfile.startingRate).toBe(600);
    expect(publicProfile.pricing.some((p: any) => p.activity === 'Experience')).toBe(false);
    expect(publicProfile.pricing.map((p: any) => p.category)).toEqual(['events', 'bookstore']);
    expect(publicProfile.travelPreference).toContain('10 km');
    expect(publicProfile.availability.schedulePublished).toBe(false);
    expect(publicProfile.schedule).toBeNull();
    expect(publicProfile.rules).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Public venues only'),
        expect.stringContaining('60 minutes'),
      ]),
    );
    expect(publicProfile.verifications.map((v: any) => v.label)).toEqual([
      'ID Verified',
      'Phone Verified',
      'Background Checked',
    ]);
  });

  it('enforces weekly schedules, vacation, date overrides, and active booking conflicts in getCompanionAvailability', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-17T00:00:00.000Z'));
    try {
      const prisma = {
        companion: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'comp-shyam',
            hourlyRate: 799,
            sessionDuration: 90,
            isAvailable: true,
            isOnline: true,
            weeklySchedules: [
              { day: 'Sat', active: true, times: '09:00 AM - 02:00 PM' },
              { day: 'Thu', active: false, times: '10:00 AM - 06:00 PM' },
            ],
            customSlots: [],
            dateOverrides: [
              { id: 'ov-1', startDate: '2026-12-26', endDate: '2026-12-26', fullDay: true, reason: 'Leave' },
            ],
            vacationMode: { enabled: true, awayFrom: '2026-12-20', returnOn: '2026-12-21' },
            categories: [{ category: 'movies' }],
          }),
        },
        session: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'sess-1',
              // 2026-12-19 10:00 AM IST = 04:30 UTC
              scheduledStart: new Date('2026-12-19T04:30:00.000Z'),
              scheduledEnd: new Date('2026-12-19T05:30:00.000Z'),
            },
          ]),
        },
        bookingRequest: {
          findMany: jest.fn().mockResolvedValue([]),
        },
      };
      const service = new InternalService(prisma as any, {} as any);
      const res = await service.getCompanionAvailability('comp-shyam', {
        startDate: '2026-12-17', // Thursday -> Sat is 2026-12-19, Vacation is 20-21; days clamped to 7
        days: 10,
        durationHours: 1,
      });

      const thu = res.days.find((d) => d.date === '2026-12-17');
      const satBooked = res.days.find((d) => d.date === '2026-12-19');
      const vacDay = res.days.find((d) => d.date === '2026-12-20');

      expect(res.days).toHaveLength(7);
      expect(thu?.status).toBe('day_off');
      expect(satBooked?.status).toBe('available');
      const slot10am = satBooked?.slots.find((s) => s.time === '10:00 AM');
      const slot11am = satBooked?.slots.find((s) => s.time === '11:00 AM');
      expect(slot10am?.available).toBe(false);
      expect(slot10am?.reason).toBe('Already booked');
      expect(slot11am?.available).toBe(false); // 30-min TOTAL buffer gap after 10:00–11:00 session
      const slot12pm = satBooked?.slots.find((s) => s.time === '12:00 PM');
      expect(slot12pm?.available).toBe(true);
      expect(vacDay?.status).toBe('vacation');

      const blockedRes = await service.getCompanionAvailability('comp-shyam', {
        startDate: '2026-12-26',
        days: 1,
        durationHours: 1,
      });
      const blockedDay = blockedRes.days.find((d) => d.date === '2026-12-26');
      expect(blockedDay?.status).toBe('blocked_date');
    } finally {
      jest.useRealTimers();
    }
  });

  it('exposes a companion who went live via availability as online', () => {
    const service = new InternalService({} as any, {} as any);
    const publicProfile = (service as any).sanitizeCompanionPublic({
      id: 'companion-1',
      displayName: 'Live Companion',
      hourlyRate: 749,
      city: 'Mumbai',
      rating: 5,
      totalReviews: 1,
      totalSessions: 1,
      isAvailable: true,
      isOnline: true,
      lastActiveAt: new Date(),
      weeklySchedules: [],
      serviceAreas: [],
      categories: [],
      languages: [],
      galleryPhotos: [],
    });

    expect(publicProfile.isAvailable).toBe(true);
    expect(publicProfile.isOnline).toBe(true);
  });

  it('marks companion offline when lastActiveAt is missing or >= 30 minutes ago', () => {
    const service = new InternalService({} as any, {} as any);
    const stale = (service as any).sanitizeCompanionPublic({
      id: 'companion-stale',
      displayName: 'Stale Companion',
      hourlyRate: 749,
      city: 'Mumbai',
      rating: 5,
      totalReviews: 1,
      totalSessions: 1,
      isAvailable: true,
      isOnline: true,
      lastActiveAt: new Date(Date.now() - 30 * 60 * 1000),
      weeklySchedules: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(day => ({
        day, active: true, times: '09:00 AM - 06:00 PM',
      })),
      serviceAreas: [],
      categories: [],
      languages: [],
      galleryPhotos: [],
    });

    expect(stale.isAvailable).toBe(false);
    expect(stale.isOnline).toBe(false);
    expect(stale.isBookNowAvailable).toBe(false);
    expect(stale.acceptsScheduled).toBe(true);
    expect(stale.isBookable).toBe(true);
    expect(stale.unavailableReason).toBe('stale_heartbeat');
  });

});

describe('InternalService extension safety boundary', () => {
  it('does not change a session or earnings without verified approval and payment', async () => {
    const prisma = {
      session: { findFirst: jest.fn(), update: jest.fn() },
      earningsTransaction: { create: jest.fn() },
    };
    const service = new InternalService(prisma as any, {} as any);

    await expect(service.extendSessionByBooking('booking-1', 30))
      .rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.session.findFirst).not.toHaveBeenCalled();
    expect(prisma.session.update).not.toHaveBeenCalled();
    expect(prisma.earningsTransaction.create).not.toHaveBeenCalled();
  });
});

describe('InternalService companion reactivation boundary', () => {
  it('clears deletedAt when admin restores companion to active status', async () => {
    const prisma = {
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          accountStatus: 'deleted',
          deletedAt: new Date('2026-12-01T00:00:00Z'),
        }),
        update: jest.fn().mockResolvedValue({
          id: 'comp-1',
          accountStatus: 'active',
          deletedAt: null,
        }),
      },
    };
    const service = new InternalService(prisma as any, {} as any);

    const res = await service.updateBanStatus('comp-1', { isBanned: false });

    expect(res.accountStatus).toBe('active');
    expect(prisma.companion.update).toHaveBeenCalledWith({
      where: { id: 'comp-1' },
      data: { accountStatus: 'active', deletedAt: null },
    });
  });

  it('filters companions by customer distance against stored serviceCenter and travelRadius', async () => {
    const prisma = {
      session: { findMany: jest.fn().mockResolvedValue([]) },
      bookingRequest: { findMany: jest.fn().mockResolvedValue([]) },
      companion: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'near-comp',
            displayName: 'Near Buddy',
            accountStatus: 'active',
            verificationStatus: 'approved',
            isOnline: true,
            isAvailable: true,
            lastActiveAt: new Date(),
            hourlyRate: 700,
            travelRadius: 15,
            workPreferences: {
              serviceCenter: { latitude: 23.26, longitude: 77.42, label: 'Bhopal Center' },
              liveLocation: {
                latitude: 23.26,
                longitude: 77.42,
                updatedAt: new Date().toISOString(),
                consentGranted: true,
                accuracyMeters: 25,
              },
            },
            settings: { showInSearch: true },
            categories: [],
            languages: [],
            serviceAreas: [],
            galleryPhotos: [],
            weeklySchedules: [],
          },
          {
            id: 'far-comp',
            displayName: 'Far Buddy',
            accountStatus: 'active',
            verificationStatus: 'approved',
            isOnline: true,
            isAvailable: true,
            lastActiveAt: new Date(),
            hourlyRate: 800,
            travelRadius: 20,
            workPreferences: {
              serviceCenter: { latitude: 19.076, longitude: 72.8777, label: 'Mumbai' },
              liveLocation: {
                latitude: 19.076,
                longitude: 72.8777,
                updatedAt: new Date().toISOString(),
                consentGranted: true,
                accuracyMeters: 25,
              },
            },
            settings: { showInSearch: true },
            categories: [],
            languages: [],
            serviceAreas: [],
            galleryPhotos: [],
            weeklySchedules: [],
          },
        ]),
        count: jest.fn().mockResolvedValue(2),
      },
    };
    const service = new InternalService(prisma as any, {} as any);
    const result = await service.getCompanions({
      lat: 23.2599,
      lng: 77.4126,
      maxDistance: 10,
    });

    expect(result.companions).toHaveLength(1);
    expect(result.companions[0].id).toBe('near-comp');
    expect(result.companions[0].distanceKm).toBeLessThan(2);
    // Privacy P0: exact serviceCenter coordinates are never leaked to public discovery.
    expect(result.companions[0].serviceCenter).toBeNull();
    expect(result.companions[0].serviceAreaLabel).toBe('Bhopal Center');
    expect(result.companions[0].approximateDistanceKm).toBe(result.companions[0].distanceKm);
    expect(result.companions[0].distanceLabel).toMatch(/^~\d+(\.5)? km away$/);
  });

  it('returns offline companions and ignores live GPS radius in scheduled mode while hiding indefinite vacation', async () => {
    const prisma = {
      session: { findMany: jest.fn().mockResolvedValue([]) },
      bookingRequest: { findMany: jest.fn().mockResolvedValue([]) },
      companion: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'offline-ok',
            displayName: 'Offline Buddy',
            accountStatus: 'active',
            verificationStatus: 'approved',
            isOnline: false,
            isAvailable: false,
            hourlyRate: 750,
            travelRadius: 5,
            workPreferences: {
              serviceCenter: { latitude: 19.076, longitude: 72.8777, label: 'Mumbai' },
            },
            settings: { showInSearch: true },
            categories: [],
            languages: [],
            serviceAreas: [],
            galleryPhotos: [],
            weeklySchedules: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(day => ({
              day, active: true, times: '09:00 AM - 06:00 PM',
            })),
          },
          {
            id: 'vac-indefinite',
            displayName: 'Away Forever',
            accountStatus: 'active',
            verificationStatus: 'approved',
            isOnline: false,
            isAvailable: false,
            vacationMode: { enabled: true, awayFrom: null, returnOn: null },
            hourlyRate: 750,
            settings: { showInSearch: true },
            categories: [],
            languages: [],
            serviceAreas: [],
            galleryPhotos: [],
            weeklySchedules: [],
          },
        ]),
        count: jest.fn().mockResolvedValue(2),
      },
    };
    const service = new InternalService(prisma as any, {} as any);
    const result = await service.getCompanions({
      bookingMode: 'scheduled',
      lat: 23.2599,
      lng: 77.4126,
      maxDistance: 5,
    });

    expect(result.companions.map((c: any) => c.id)).toEqual(['offline-ok']);
    expect(result.companions[0].acceptsBookNow).toBe(false);
    expect(result.companions[0].acceptsScheduled).toBe(true);
    expect(result.companions[0].distanceKm).toBeUndefined();
    const whereUsed = prisma.companion.findMany.mock.calls[0][0].where;
    expect(JSON.stringify(whereUsed)).not.toContain('"isOnline":true');
  });

  it('defaults Book Now discovery to 5 km radius and sorts by rounded distance, rating desc, then hourly rate asc', async () => {
    const prisma = {
      session: { findMany: jest.fn().mockResolvedValue([]) },
      bookingRequest: { findMany: jest.fn().mockResolvedValue([]) },
      companion: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'near-lower-rated',
            displayName: 'Near 4.2',
            accountStatus: 'active',
            verificationStatus: 'approved',
            isOnline: true,
            isAvailable: true,
            lastActiveAt: new Date(),
            hourlyRate: 500,
            rating: 4.2,
            totalReviews: 10,
            travelRadius: 10,
            workPreferences: {
              serviceCenter: { latitude: 23.26, longitude: 77.4126, label: 'Center' },
              liveLocation: { latitude: 23.26, longitude: 77.4126, updatedAt: new Date().toISOString(), consentGranted: true, accuracyMeters: 20 },
            },
            settings: { showInSearch: true },
            categories: [],
            languages: [],
            serviceAreas: [],
            galleryPhotos: [],
            weeklySchedules: [],
          },
          {
            id: 'near-top-rated',
            displayName: 'Near 4.9',
            accountStatus: 'active',
            verificationStatus: 'approved',
            isOnline: true,
            isAvailable: true,
            lastActiveAt: new Date(),
            hourlyRate: 900,
            rating: 4.9,
            totalReviews: 10,
            travelRadius: 10,
            workPreferences: {
              serviceCenter: { latitude: 23.26, longitude: 77.4126, label: 'Center' },
              liveLocation: { latitude: 23.26, longitude: 77.4126, updatedAt: new Date().toISOString(), consentGranted: true, accuracyMeters: 20 },
            },
            settings: { showInSearch: true },
            categories: [],
            languages: [],
            serviceAreas: [],
            galleryPhotos: [],
            weeklySchedules: [],
          },
          {
            id: 'outside-default-5km',
            displayName: 'Far 8km',
            accountStatus: 'active',
            verificationStatus: 'approved',
            isOnline: true,
            isAvailable: true,
            lastActiveAt: new Date(),
            hourlyRate: 400,
            rating: 5.0,
            totalReviews: 10,
            travelRadius: 15,
            workPreferences: {
              serviceCenter: { latitude: 23.33, longitude: 77.4126, label: 'North' },
              liveLocation: { latitude: 23.33, longitude: 77.4126, updatedAt: new Date().toISOString(), consentGranted: true, accuracyMeters: 20 },
            },
            settings: { showInSearch: true },
            categories: [],
            languages: [],
            serviceAreas: [],
            galleryPhotos: [],
            weeklySchedules: [],
          },
        ]),
        count: jest.fn().mockResolvedValue(3),
      },
    };
    const service = new InternalService(prisma as any, {} as any);
    const result = await service.getCompanions({
      bookingMode: 'book_now',
      lat: 23.2599,
      lng: 77.4126,
    });

    expect(result.companions.map((c: any) => c.id)).toEqual([
      'near-top-rated',
      'near-lower-rated',
    ]);
    expect(result.companions[0].approximateDistanceKm).toBe(0.5);
    expect(result.companions[0].distanceLabel).toBe('~0.5 km away');
    expect(result.companions[0].distanceSource).toBe('live_gps');
  });

  it('prefers fresh consented live GPS over serviceCenter and falls back when stale, and honors acceptScheduledBookings=false', async () => {
    const prisma = {
      session: { findMany: jest.fn().mockResolvedValue([]) },
      bookingRequest: { findMany: jest.fn().mockResolvedValue([]) },
      companion: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'fresh-gps-comp',
            displayName: 'Fresh GPS',
            accountStatus: 'active',
            verificationStatus: 'approved',
            isOnline: true,
            isAvailable: true,
            lastActiveAt: new Date(),
            hourlyRate: 700,
            travelRadius: 10,
            workPreferences: {
              serviceCenter: { latitude: 19.076, longitude: 72.8777, label: 'Mumbai' },
              liveLocation: {
                latitude: 23.26,
                longitude: 77.4126,
                updatedAt: new Date().toISOString(),
                consentGranted: true,
              },
            },
            settings: { showInSearch: true },
            categories: [],
            languages: [],
            serviceAreas: [],
            galleryPhotos: [],
            weeklySchedules: [],
          },
          {
            id: 'stale-gps-comp',
            displayName: 'Stale GPS',
            accountStatus: 'active',
            verificationStatus: 'approved',
            isOnline: true,
            isAvailable: true,
            lastActiveAt: new Date(),
            hourlyRate: 700,
            travelRadius: 10,
            workPreferences: {
              serviceCenter: { latitude: 23.261, longitude: 77.413, label: 'Bhopal' },
              liveLocation: {
                latitude: 19.076,
                longitude: 72.8777,
                updatedAt: new Date(Date.now() - 40 * 60_000).toISOString(),
                consentGranted: true,
              },
            },
            settings: { showInSearch: true },
            categories: [],
            languages: [],
            serviceAreas: [],
            galleryPhotos: [],
            weeklySchedules: [],
          },
          {
            id: 'sched-paused',
            displayName: 'Paused Scheduled',
            accountStatus: 'active',
            verificationStatus: 'approved',
            isOnline: false,
            isAvailable: false,
            hourlyRate: 700,
            workPreferences: { acceptScheduledBookings: false },
            settings: { showInSearch: true },
            categories: [],
            languages: [],
            serviceAreas: [],
            galleryPhotos: [],
            weeklySchedules: [],
          },
        ]),
        count: jest.fn().mockResolvedValue(3),
      },
    };
    const service = new InternalService(prisma as any, {} as any);
    const liveRes = await service.getCompanions({
      bookingMode: 'book_now',
      lat: 23.2599,
      lng: 77.4126,
    });
    expect(liveRes.companions.find((c: any) => c.id === 'fresh-gps-comp')?.distanceSource).toBe('live_gps');
    // P0-01/GPS Rule: stale live GPS must NOT silently fall back to serviceCenter in Book Now!
    expect(liveRes.companions.find((c: any) => c.id === 'stale-gps-comp')).toBeUndefined();

    const schedRes = await service.getCompanions({ bookingMode: 'scheduled' });
    expect(schedRes.companions.map((c: any) => c.id)).not.toContain('sched-paused');
  });
});
