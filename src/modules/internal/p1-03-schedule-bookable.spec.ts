import { InternalService } from './internal.service';

describe('P1 #03: Decouple Book Now online status from Schedule Later bookability', () => {
  const makeBase = (overrides: any = {}) => ({
    id: 'comp-sched-1',
    displayName: 'Scheduled Companion',
    accountStatus: 'active',
    verificationStatus: 'approved',
    isAvailable: false,
    isOnline: false,
    lastActiveAt: null,
    hourlyRate: 799,
    rating: 4.8,
    totalReviews: 4,
    totalSessions: 5,
    categories: ['cafe_conversation'],
    languages: [],
    serviceAreas: [],
    galleryPhotos: [],
    reviews: [],
    workPreferences: { acceptScheduledBookings: true },
    weeklySchedules: [
      { day: 'Sun', active: true, times: '09:00 AM - 06:00 PM' },
      { day: 'Mon', active: true, times: '09:00 AM - 06:00 PM' },
      { day: 'Tue', active: true, times: '09:00 AM - 06:00 PM' },
      { day: 'Wed', active: true, times: '09:00 AM - 06:00 PM' },
      { day: 'Thu', active: true, times: '09:00 AM - 06:00 PM' },
      { day: 'Fri', active: true, times: '09:00 AM - 06:00 PM' },
      { day: 'Sat', active: true, times: '09:00 AM - 06:00 PM' },
    ],
    dateOverrides: [],
    vacationMode: { enabled: false },
    ...overrides,
  });

  it('rejects missing schedules for offline or stale companions', () => {
    const service = new InternalService({} as any, {} as any);
    for (const flags of [{}, { isOnline: true, isAvailable: true, lastActiveAt: new Date(0) }]) {
      const out = (service as any).sanitizeCompanionPublic(makeBase({ ...flags, weeklySchedules: [] }));
      expect(out.isBookable).toBe(false);
      expect(out.unavailableReason).toBe('no_upcoming_slots');
    }
  });

  it('excludes a fully occupied week from the profile and the time picker', async () => {
    const c = makeBase();
    const db = {
      companion: { findFirst: async () => c },
      session: { findMany: async () => [{
        companionId: c.id, scheduledStart: new Date(0), scheduledEnd: new Date(Date.now() + 10 * 86400_000),
      }] },
      bookingRequest: { findMany: async () => [] },
    };
    const service = new InternalService(db as any, {} as any);
    expect((await service.getCompanionById(c.id)).acceptsScheduled).toBe(false);
    const picker = await service.getCompanionAvailability(c.id, { bookingMode: 'scheduled' });
    expect(picker.days.some(day => day.slots.some(slot => slot.available))).toBe(false);
  });

  it('applies strict v2 Book Now (online + 60-120m + 15m steps + no cross-midnight) and scheduled exact cutoff', () => {
    jest.useFakeTimers();
    try {
      const service = new InternalService({} as any, {} as any);
      const offlineFirst = (bookingMode: string) => (service as any).buildAvailability(
        makeBase(), null, [], { bookingMode, startDate: '2027-01-02', days: 1 },
      );
      jest.setSystemTime(new Date('2027-01-02T08:13:00+05:30'));
      // At 08:13 IST, 09:00 and 10:00 fall inside the Book Now window (<= 10:13 IST),
      // so Scheduled mode strictly excludes them and begins at 11:00 AM with zero overlap.
      const sched0813 = offlineFirst('scheduled');
      expect(sched0813.days[0].slots.map((s: any) => s.time)).not.toContain('09:00 AM');
      expect(sched0813.days[0].slots.map((s: any) => s.time)).not.toContain('10:00 AM');
      expect(sched0813.days[0].slots[0].time).toBe('11:00 AM');
      expect(sched0813.days[0].slots[0].available).toBe(true);
      // Offline companion cannot accept Book Now even with weekly schedule.
      const offlineNow = offlineFirst('book_now');
      expect(offlineNow.reasonCode).toBe('OFFLINE');
      expect(offlineNow.days[0].slots).toHaveLength(0);

      // Scheduled exact cutoff on a future day / post-instant slot:
      jest.setSystemTime(new Date('2027-01-02T08:10:00+05:30'));
      const sched0810 = offlineFirst('scheduled');
      expect(sched0810.days[0].slots[0].time).toBe('11:00 AM');
      expect(sched0810.days[0].slots[0].available).toBe(true);

      // Online companion at 3:00 PM IST gets 15-min steps 4:00 PM .. 5:00 PM (and days.length === 1).
      const online = makeBase({
        isOnline: true,
        isAvailable: true,
        lastActiveAt: new Date('2027-01-02T15:00:00+05:30'),
      });
      jest.setSystemTime(new Date('2027-01-02T15:00:00+05:30'));
      const nowAvail = (service as any).buildAvailability(
        online, null, [], { bookingMode: 'book_now', days: 7, durationHours: 1 },
      );
      expect(nowAvail.days).toHaveLength(1);
      expect(nowAvail.timezone).toBe('Asia/Kolkata');
      expect(nowAvail.policyVersion).toBe('booking-policy-v2');
      expect(nowAvail.days[0].slots.map((s: any) => s.time)).toEqual([
        '04:00 PM',
        '04:15 PM',
        '04:30 PM',
        '04:45 PM',
        '05:00 PM',
      ]);
      expect(nowAvail.nextAvailableStart).toBe(nowAvail.days[0].slots[0].isoStart);

      // 23:59 IST with Book Now never spills into tomorrow.
      jest.setSystemTime(new Date('2027-01-02T23:59:00+05:30'));
      const late = (service as any).buildAvailability(
        { ...online, lastActiveAt: new Date('2027-01-02T23:59:00+05:30') },
        null, [], { bookingMode: 'book_now', days: 7, durationHours: 1 },
      );
      expect(late.days).toHaveLength(1);
      expect(late.days[0].slots).toHaveLength(0);
      expect(late.reasonCode).toBe('NO_NEAR_SLOT');
    } finally {
      jest.useRealTimers();
    }
  });

  it('returns isBookable=true and isBookNowAvailable=false for offline opted-in companion with valid future slots', () => {
    const service = new InternalService({} as any, {} as any);
    const out = (service as any).sanitizeCompanionPublic(makeBase());
    expect(out.isOnline).toBe(false);
    expect(out.isBookNowAvailable).toBe(false);
    expect(out.acceptsScheduled).toBe(true);
    expect(out.hasUpcomingScheduledSlots).toBe(true);
    expect(out.isBookable).toBe(true);
  });

  it('returns isBookable=false when offline companion opted out of scheduled bookings', () => {
    const service = new InternalService({} as any, {} as any);
    const out = (service as any).sanitizeCompanionPublic(
      makeBase({ workPreferences: { acceptScheduledBookings: false } }),
    );
    expect(out.acceptsScheduled).toBe(false);
    expect(out.isBookable).toBe(false);
    expect(out.unavailableReason).toBe('scheduled_disabled');
  });

  it('returns isBookable=false when offline companion is on indefinite or full 7-day vacation', () => {
    const service = new InternalService({} as any, {} as any);
    const indef = (service as any).sanitizeCompanionPublic(
      makeBase({ vacationMode: { enabled: true, awayFrom: null, returnOn: null } }),
    );
    expect(indef.isBookable).toBe(false);
    expect(indef.unavailableReason).toBe('vacation_mode');

    const away = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
    const ret = new Date(Date.now() + 14 * 86400_000).toISOString().slice(0, 10);
    const sevenDay = (service as any).sanitizeCompanionPublic(
      makeBase({ vacationMode: { enabled: true, awayFrom: away, returnOn: ret } }),
    );
    expect(sevenDay.isBookable).toBe(false);
    expect(sevenDay.unavailableReason).toBe('vacation_mode');
  });

  it('returns isBookable=false with no_upcoming_slots when all published weekly days are inactive', () => {
    const service = new InternalService({} as any, {} as any);
    const out = (service as any).sanitizeCompanionPublic(
      makeBase({
        weeklySchedules: [
          { day: 'Sun', active: false, times: '09:00 AM - 06:00 PM' },
          { day: 'Mon', active: false, times: '09:00 AM - 06:00 PM' },
        ],
      }),
    );
    expect(out.hasUpcomingScheduledSlots).toBe(false);
    expect(out.acceptsScheduled).toBe(false);
    expect(out.isBookable).toBe(false);
    expect(out.unavailableReason).toBe('no_upcoming_slots');
  });
});
