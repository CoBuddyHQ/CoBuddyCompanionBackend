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
