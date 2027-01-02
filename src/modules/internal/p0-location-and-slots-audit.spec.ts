import { InternalService } from './internal.service';
import { RequestsService } from '../requests/requests.service';
import { SafetyService } from '../safety/safety.service';
import { LatLngCellIndex, calculateExactHaversineKm } from '../maps/geo.util';

// Helper: offset latitude due north by exact kilometers
function northByKm(baseLat: number, km: number): number {
  return baseLat + km / 111.19492664455873;
}

describe('P0 Location, Radius, H3-seam, Slot Separation & Venue Distance Audit', () => {
  const BASE_LAT = 23.2599;
  const BASE_LNG = 77.4126;

  const makeComp = (id: string, lat: number, lng: number, overrides: any = {}) => ({
    id,
    displayName: `Comp ${id}`,
    accountStatus: 'active',
    verificationStatus: 'approved',
    profileStatus: 'published',
    isOnline: true,
    isAvailable: true,
    lastActiveAt: new Date(),
    hourlyRate: 800,
    rating: 4.5,
    travelRadius: 15,
    workPreferences: {
      liveLocation: {
        latitude: lat,
        longitude: lng,
        updatedAt: new Date().toISOString(),
        consentGranted: true,
        accuracyMeters: 25,
      },
      ...overrides.workPreferences,
    },
    settings: { showInSearch: true },
    categories: [],
    languages: [],
    serviceAreas: [],
    galleryPhotos: [],
    weeklySchedules: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((day) => ({
      day,
      active: true,
      times: '09:00 AM - 09:00 PM',
    })),
    dateOverrides: [],
    vacationMode: { enabled: false },
    ...overrides,
  });

  it('P0-01: returns GPS_REQUIRED and empty list when Book Now coordinates are missing or (0,0)', async () => {
    const prisma = {
      companion: { findMany: jest.fn(), count: jest.fn() },
    };
    const service = new InternalService(prisma as any, {} as any);

    const missing = await service.getCompanions({ bookingMode: 'book_now' });
    expect(missing).toMatchObject({ companions: [], total: 0, reasonCode: 'GPS_REQUIRED' });
    expect(prisma.companion.findMany).not.toHaveBeenCalled();

    const nullIsland = await service.getCompanions({ bookingMode: 'book_now', lat: 0, lng: 0 });
    expect(nullIsland).toMatchObject({ companions: [], total: 0, reasonCode: 'GPS_REQUIRED' });
  });

  it('P0-02: enforces exact unrounded radius limits (3/5/10 km) and blocks 3.20/5.20/10.20 km', async () => {
    for (const radius of [3, 5, 10]) {
      const below = makeComp('below', northByKm(BASE_LAT, radius - 0.01), BASE_LNG);
      const justOver = makeComp('over01', northByKm(BASE_LAT, radius + 0.01), BASE_LNG);
      const roundedTrap = makeComp('trap', northByKm(BASE_LAT, radius + 0.2), BASE_LNG);
      const prisma = {
        session: { findMany: jest.fn().mockResolvedValue([]) },
        bookingRequest: { findMany: jest.fn().mockResolvedValue([]) },
        companion: {
          findMany: jest.fn().mockResolvedValue([below, justOver, roundedTrap]),
          count: jest.fn().mockResolvedValue(3),
        },
      };
      const service = new InternalService(prisma as any, {} as any);
      const res = await service.getCompanions({
        bookingMode: 'book_now',
        lat: BASE_LAT,
        lng: BASE_LNG,
        maxDistance: radius,
      });
      expect(res.companions.map((c: any) => c.id)).toEqual(['below']);
      // Public response stays rounded to 0.5 km step without leaking exact coordinates
      expect(res.companions[0].serviceCenter).toBeNull();
    }
  });

  it('rejects stale, revoked, and low-accuracy GPS in Book Now mode', async () => {
    const fresh = makeComp('fresh', northByKm(BASE_LAT, 1), BASE_LNG);
    const revoked = makeComp('revoked', northByKm(BASE_LAT, 1), BASE_LNG, {
      workPreferences: {
        serviceCenter: { latitude: BASE_LAT, longitude: BASE_LNG },
        liveLocation: {
          latitude: northByKm(BASE_LAT, 1),
          longitude: BASE_LNG,
          updatedAt: new Date().toISOString(),
          consentGranted: false,
        },
      },
    });
    const stale = makeComp('stale', northByKm(BASE_LAT, 1), BASE_LNG, {
      workPreferences: {
        serviceCenter: { latitude: BASE_LAT, longitude: BASE_LNG },
        liveLocation: {
          latitude: northByKm(BASE_LAT, 1),
          longitude: BASE_LNG,
          updatedAt: new Date(Date.now() - 35 * 60_000).toISOString(),
          consentGranted: true,
        },
      },
    });
    const inaccurate = makeComp('inaccurate', northByKm(BASE_LAT, 1), BASE_LNG, {
      workPreferences: {
        liveLocation: {
          latitude: northByKm(BASE_LAT, 1),
          longitude: BASE_LNG,
          updatedAt: new Date().toISOString(),
          consentGranted: true,
          accuracyMeters: 1200,
        },
      },
    });

    const prisma = {
      session: { findMany: jest.fn().mockResolvedValue([]) },
      bookingRequest: { findMany: jest.fn().mockResolvedValue([]) },
      companion: {
        findMany: jest.fn().mockResolvedValue([fresh, revoked, stale, inaccurate]),
        count: jest.fn().mockResolvedValue(4),
      },
    };
    const service = new InternalService(prisma as any, {} as any);
    const res = await service.getCompanions({
      bookingMode: 'book_now',
      lat: BASE_LAT,
      lng: BASE_LNG,
      maxDistance: 5,
    });
    expect(res.companions.map((c: any) => c.id)).toEqual(['fresh']);
  });

  it('indexes surrounding spatial cells conservatively and removes expired entries', () => {
    const idx = new LatLngCellIndex({ cellLatDeg: 0.01, ttlMs: 30 * 60_000 });
    const nowMs = Date.now();
    idx.indexPresence({ companionId: 'c-near', lat: northByKm(BASE_LAT, 2.5), lng: BASE_LNG, updatedAtMs: nowMs });
    idx.indexPresence({ companionId: 'c-far', lat: northByKm(BASE_LAT, 20), lng: BASE_LNG, updatedAtMs: nowMs });
    idx.indexPresence({ companionId: 'c-expired', lat: northByKm(BASE_LAT, 1), lng: BASE_LNG, updatedAtMs: nowMs - 31 * 60_000 });

    const candidates = idx.queryCandidateIds(BASE_LAT, BASE_LNG, 3, nowMs);
    expect(candidates).toContain('c-near');
    expect(candidates).not.toContain('c-far');
    expect(candidates).not.toContain('c-expired');
    expect(calculateExactHaversineKm(BASE_LAT, BASE_LNG, northByKm(BASE_LAT, 3.01), BASE_LNG)).toBeGreaterThan(3);
  });

  it('P0-04 & Mode Separation: zero default slots without schedule, Admin hours intersection, and zero overlap at 3 PM IST', () => {
    jest.useFakeTimers();
    try {
      // 2027-01-05 15:00 IST = 09:30 UTC
      jest.setSystemTime(new Date('2027-01-05T09:30:00.000Z'));
      const service = new InternalService({} as any, {} as any);

      // Missing weekly schedule -> zero fake 9-21 slots!
      const unscheduled = makeComp('no-sched', BASE_LAT, BASE_LNG, { weeklySchedules: [], customSlots: [] });
      const noSchedRes = (service as any).buildAvailability(unscheduled, null, [], {
        bookingMode: 'book_now',
        durationHours: 1,
      });
      expect(noSchedRes.days[0].slots).toHaveLength(0);
      expect(noSchedRes.reasonCode).toBe('CLOSED');

      // Published 09:00-21:00 intersected with Admin closeTime 15:30 -> no evening slots!
      const scheduledComp = makeComp('pub', BASE_LAT, BASE_LNG);
      const adminCapped = (service as any).buildAvailability(
        scheduledComp,
        { systemConfig: { serviceHours: { openTime: '09:00', closeTime: '15:30' } } },
        [],
        { bookingMode: 'scheduled', days: 1, durationHours: 1 },
      );
      expect(adminCapped.days[0].slots).toHaveLength(0);

      // At 3:00 PM IST with open hours 09:00-21:00: Book Now = 4:00..5:00 PM; Scheduled today starts 6:00 PM+
      const bookNowRes = (service as any).buildAvailability(scheduledComp, null, [], {
        bookingMode: 'book_now',
        days: 1,
        durationHours: 1,
      });
      const schedRes = (service as any).buildAvailability(scheduledComp, null, [], {
        bookingMode: 'scheduled',
        days: 1,
        durationHours: 1,
      });
      const nowTimes = bookNowRes.days[0].slots.map((s: any) => s.time);
      const schedTimes = schedRes.days[0].slots.map((s: any) => s.time);
      expect(nowTimes).toEqual(['04:00 PM', '04:15 PM', '04:30 PM', '04:45 PM', '05:00 PM']);
      expect(schedTimes).not.toContain('04:00 PM');
      expect(schedTimes).not.toContain('05:00 PM');
      expect(schedTimes[0]).toBe('06:00 PM');
    } finally {
      jest.useRealTimers();
    }
  });

  it('P0-03 & P0-06: rejects 18 km venue vs 5 km travelRadius and rejects mismatched slotId', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2027-01-05T09:30:00.000Z')); // 15:00 IST
      const comp = makeComp('comp-r5', BASE_LAT, BASE_LNG, { travelRadius: 5 });
      const prisma: any = {
        bookingRequest: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
        companion: { findFirst: jest.fn().mockResolvedValue(comp) },
        session: { findMany: jest.fn().mockResolvedValue([]) },
      };
      const service = new RequestsService(prisma, {} as any);

      // 18 km away approved venue -> OUT_OF_AREA
      await expect(
        service.createInternalRequest({
          bookingId: 'bk-far-venue',
          companionId: 'comp-r5',
          customerId: 'cust-1',
          customerInitials: 'A.K.',
          customerVerified: true,
          customerSafetyConsent: true,
          category: 'cafe_conversation',
          venueName: 'Far Cafe',
          venueLat: northByKm(BASE_LAT, 18),
          venueLng: BASE_LNG,
          bookingMode: 'book_now',
          proposedStart: '2027-01-05T10:30:00.000Z', // 4:00 PM IST
          proposedEnd: '2027-01-05T11:30:00.000Z',
          durationMinutes: 60,
          estimatedEarning: 800,
          expiresAt: '2027-01-05T09:45:00.000Z',
        } as any),
      ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'OUT_OF_AREA' }) });

      // Wrong slotId -> SLOT_EXPIRED
      await expect(
        service.createInternalRequest({
          bookingId: 'bk-bad-slot',
          companionId: 'comp-r5',
          customerId: 'cust-1',
          customerInitials: 'A.K.',
          customerVerified: true,
          customerSafetyConsent: true,
          category: 'cafe_conversation',
          venueName: 'Near Cafe',
          slotId: 'comp-r5:2027-01-05:1020:60', // 17:00 IST != 16:00 IST
          bookingMode: 'book_now',
          proposedStart: '2027-01-05T10:30:00.000Z',
          proposedEnd: '2027-01-05T11:30:00.000Z',
          durationMinutes: 60,
          estimatedEarning: 800,
          expiresAt: '2027-01-05T09:45:00.000Z',
        } as any),
      ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'SLOT_EXPIRED' }) });
    } finally {
      jest.useRealTimers();
    }
  });

  it('SOS local-only record uses honest notification title instead of claiming dispatched', async () => {
    const prevAdmin = process.env.ADMIN_API_URL;
    delete process.env.ADMIN_API_URL;
    try {
      const notifCreate = jest.fn().mockResolvedValue({});
      const prisma: any = {
        sOSEvent: { create: jest.fn().mockResolvedValue({ id: 'sos-local-1', createdAt: new Date() }) },
        companion: { findUnique: jest.fn().mockResolvedValue({ displayName: 'Comp' }) },
        trustedContact: { findMany: jest.fn().mockResolvedValue([]) },
        notification: { create: notifCreate },
      };
      const safety = new SafetyService(prisma);
      const res = await safety.triggerSOS('comp-1');
      expect(res.contactsNotified).toBe(false);
      expect(res.externalDispatchConfigured).toBe(false);
      const userNotif = notifCreate.mock.calls.find((call) => String(call[0]?.data?.title).includes('SOS'));
      const titles = notifCreate.mock.calls.map((c) => c[0]?.data?.title);
      expect(userNotif).toBeDefined();
      expect(titles.some((t: string) => t.includes('Recorded Locally'))).toBe(true);
      expect(titles.some((t: string) => t.includes('Emergency SOS Dispatched'))).toBe(false);
    } finally {
      if (prevAdmin !== undefined) process.env.ADMIN_API_URL = prevAdmin;
    }
  });
});
