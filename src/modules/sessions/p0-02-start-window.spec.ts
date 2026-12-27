import { BadRequestException } from '@nestjs/common';
import { SessionsService } from './sessions.service';

describe('P0 #02: Companion check-in & pass-verify authoritative 30-min start window', () => {
  const BASE_NOW = new Date('2026-12-27T12:00:00.000Z').getTime();

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(BASE_NOW);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function makeService(sessionOverrides: any = {}) {
    const session = {
      id: 'sess-1',
      requestId: 'req-1',
      companionId: 'comp-1',
      customerId: 'cust-1',
      customerInitials: 'A.S.',
      status: 'upcoming',
      category: 'CAFE_CONVERSATION',
      sessionPassCode: '7359',
      venueName: 'Blue Tokai',
      venueArea: 'CP',
      venueCity: 'New Delhi',
      venueType: 'CAFE',
      durationMinutes: 60,
      scheduledStart: new Date(BASE_NOW + 30 * 60_000),
      scheduledEnd: new Date(BASE_NOW + 90 * 60_000),
      baseEarning: 800,
      bonusEarning: 0,
      estimatedTotal: 800,
      language: 'en',
      createdAt: new Date(BASE_NOW - 60_000),
      request: { paymentStatus: 'paid', status: 'confirmed', bookingRef: 'CB-P02' },
      ...sessionOverrides,
    };

    const prisma: any = {
      session: {
        findFirst: jest.fn().mockResolvedValue(session),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ ...session, status: 'checked_in', checkInTime: new Date(BASE_NOW) }),
        update: jest.fn().mockImplementation(async ({ data }: any) => ({ ...session, ...data })),
      },
      bookingRequest: {
        findUnique: jest.fn().mockResolvedValue(session.request),
      },
      notification: {
        create: jest.fn().mockResolvedValue({ id: 'n-1', createdAt: new Date(BASE_NOW) }),
      },
    };
    const notifications: any = { emitNotification: jest.fn() };
    const bridge: any = { syncBookingStatus: jest.fn().mockResolvedValue(true) };
    const service = new SessionsService(prisma, notifications, bridge);
    return { service, prisma, notifications, bridge };
  }

  it('rejects Companion check-in and pass verify 31 minutes before scheduledStart', async () => {
    const { service, prisma, bridge } = makeService({
      scheduledStart: new Date(BASE_NOW + 31 * 60_000),
      scheduledEnd: new Date(BASE_NOW + 91 * 60_000),
    });
    await expect(service.checkIn('comp-1', 'sess-1')).rejects.toThrow(/30 minutes/i);
    await expect(service.verifyCustomer('comp-1', 'sess-1', '7359')).rejects.toThrow(/30 minutes/i);
    expect(prisma.session.update).not.toHaveBeenCalled();
    expect(bridge.syncBookingStatus).not.toHaveBeenCalled();
  });

  it('allows Companion check-in and pass verify at exactly 30 minutes before scheduledStart and emits authoritative endsAt', async () => {
    const { service, bridge } = makeService({
      scheduledStart: new Date(BASE_NOW + 30 * 60_000),
      scheduledEnd: new Date(BASE_NOW + 90 * 60_000),
    });
    const checkedIn = await service.checkIn('comp-1', 'sess-1');
    expect(checkedIn.status).toBe('checked_in');
    expect(checkedIn.paymentStatus).toBe('paid');

    const started = await service.verifyCustomer('comp-1', 'sess-1', '7359');
    expect(started.status).toBe('active');
    expect(started.verified).toBe(true);
    expect(started.paymentStatus).toBe('paid');
    expect(bridge.syncBookingStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        customerBookingId: 'req-1',
        status: 'in_progress',
        newEnd: new Date(BASE_NOW + 60 * 60_000).toISOString(),
      }),
    );
  });

  it('rejects check-in and valid pass code on a 24h-later booking without activating or emitting in_progress', async () => {
    const { service, prisma, bridge } = makeService({
      scheduledStart: new Date(BASE_NOW + 24 * 60 * 60_000),
      scheduledEnd: new Date(BASE_NOW + 25 * 60 * 60_000),
    });
    await expect(service.checkIn('comp-1', 'sess-1')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.verifyCustomer('comp-1', 'sess-1', '7359')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.session.update).not.toHaveBeenCalled();
    expect(bridge.syncBookingStatus).not.toHaveBeenCalled();
  });

  it('rejects wrong pass code even inside the 30-minute window', async () => {
    const { service, prisma, bridge } = makeService({
      scheduledStart: new Date(BASE_NOW + 10 * 60_000),
      scheduledEnd: new Date(BASE_NOW + 70 * 60_000),
    });
    await expect(service.verifyCustomer('comp-1', 'sess-1', '0000')).rejects.toThrow(/Invalid session pass code/i);
    expect(prisma.session.update).not.toHaveBeenCalled();
    expect(bridge.syncBookingStatus).not.toHaveBeenCalled();
  });

  it('rejects check-in and pass verify on an unpaid booking even inside the 30-minute window', async () => {
    const origUrl = process.env.CUSTOMER_API_URL;
    const origSecret = process.env.INTERNAL_SERVICE_SECRET;
    process.env.CUSTOMER_API_URL = 'http://customer.test';
    process.env.INTERNAL_SERVICE_SECRET = 'sec';
    jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: { bookingId: 'req-1', found: true, status: 'accepted', paymentStatus: 'pending' },
      }),
    });
    try {
      const { service, prisma, bridge } = makeService({
        scheduledStart: new Date(BASE_NOW + 10 * 60_000),
        scheduledEnd: new Date(BASE_NOW + 70 * 60_000),
        request: { paymentStatus: 'pending', status: 'accepted', bookingRef: 'CB-UNPAID' },
      });
      await expect(service.checkIn('comp-1', 'sess-1')).rejects.toThrow(/payment/i);
      await expect(service.verifyCustomer('comp-1', 'sess-1', '7359')).rejects.toThrow(/payment/i);
      expect(prisma.session.update).not.toHaveBeenCalled();
      expect(bridge.syncBookingStatus).not.toHaveBeenCalled();
    } finally {
      if (origUrl === undefined) delete process.env.CUSTOMER_API_URL;
      else process.env.CUSTOMER_API_URL = origUrl;
      if (origSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
      else process.env.INTERNAL_SERVICE_SECRET = origSecret;
    }
  });
});
