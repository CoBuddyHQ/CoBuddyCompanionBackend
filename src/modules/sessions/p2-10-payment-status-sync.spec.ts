import { SessionsService } from './sessions.service';

describe('P2 #10: Consistent paymentStatus across reads and all session mutations', () => {
  const BASE_NOW = new Date('2026-12-27T12:00:00.000Z').getTime();

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(BASE_NOW);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('never silently defaults a missing request relation to pending', () => {
    const now = new Date(BASE_NOW);
    const service = new SessionsService({} as any, {} as any);
    const res = service.toSessionResponse({
      id: 'sess-norel',
      requestId: 'req-norel',
      status: 'upcoming',
      category: 'CAFE_CONVERSATION',
      customerId: 'cust-1',
      customerInitials: 'A.S.',
      customerTrustScore: 90,
      customerVerified: true,
      customerSessionCount: 1,
      customerSafetyConsent: true,
      customerIdentityVerified: true,
      venueName: 'Cafe',
      venueArea: 'MP Nagar',
      venueCity: 'Bhopal',
      isVenueApproved: true,
      venueType: 'CAFE',
      scheduledStart: now,
      scheduledEnd: new Date(BASE_NOW + 60 * 60_000),
      durationMinutes: 60,
      language: 'en',
      baseEarning: 800,
      bonusEarning: 0,
      estimatedTotal: 800,
      safetyTimerActive: false,
      createdAt: now,
      // request relation intentionally omitted
    });
    expect(res.paymentStatus).toBeNull();
  });

  it('returns identical paid paymentStatus before verify, on check-in, on verify/start, on end, and on refresh', async () => {
    const baseRow: any = {
      id: 'sess-p10',
      requestId: 'req-p10',
      companionId: 'comp-1',
      customerId: 'cust-1',
      customerInitials: 'A.S.',
      status: 'upcoming',
      category: 'CAFE_CONVERSATION',
      sessionPassCode: '7359',
      venueName: 'Blue Tokai',
      venueArea: 'MP Nagar',
      venueCity: 'Bhopal',
      isVenueApproved: true,
      venueType: 'CAFE',
      durationMinutes: 60,
      scheduledStart: new Date(BASE_NOW + 10 * 60_000),
      scheduledEnd: new Date(BASE_NOW + 70 * 60_000),
      baseEarning: 800,
      bonusEarning: 0,
      estimatedTotal: 800,
      language: 'en',
      safetyTimerActive: false,
      createdAt: new Date(BASE_NOW - 60_000),
      request: { paymentStatus: 'paid', status: 'confirmed', bookingRef: 'CB-P10' },
    };

    const current = { ...baseRow };
    const prisma: any = {
      session: {
        findFirst: jest.fn().mockImplementation(async () => ({ ...current })),
        findUniqueOrThrow: jest.fn().mockImplementation(async () => {
          const { request: _omitted, ...withoutReq } = current;
          return withoutReq; // Simulate mutation query omitting relation
        }),
        updateMany: jest.fn().mockImplementation(async ({ data }: any) => {
          Object.assign(current, data);
          return { count: 1 };
        }),
        update: jest.fn().mockImplementation(async ({ data }: any) => {
          Object.assign(current, data);
          const { request: _omitted, ...withoutReq } = current;
          return withoutReq; // Simulate Prisma update without include
        }),
      },
      bookingRequest: {
        findUnique: jest.fn().mockResolvedValue(baseRow.request),
      },
      earningsTransaction: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
      },
      companion: {
        update: jest.fn().mockResolvedValue({}),
      },
      notification: {
        create: jest.fn().mockResolvedValue({ id: 'n-1', createdAt: new Date(BASE_NOW) }),
      },
    };
    const notifications: any = { emitNotification: jest.fn() };
    const bridge: any = { syncBookingStatus: jest.fn().mockResolvedValue(true) };
    const service = new SessionsService(prisma, notifications, bridge);

    const before = await service.getSession('comp-1', 'sess-p10');
    const checkedIn = await service.checkIn('comp-1', 'sess-p10');
    const started = await service.verifyCustomer('comp-1', 'sess-p10', '7359');
    const ended = await service.completeSession('comp-1', 'sess-p10');
    const refreshed = await service.getSession('comp-1', 'sess-p10');

    expect(before.paymentStatus).toBe('paid');
    expect(checkedIn.paymentStatus).toBe('paid');
    expect(started.paymentStatus).toBe('paid');
    expect(ended.paymentStatus).toBe('paid');
    expect(refreshed.paymentStatus).toBe('paid');
  });
});
