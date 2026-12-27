import { ServiceUnavailableException, ValidationPipe } from '@nestjs/common';
import { SessionsController } from './sessions.controller';
import { SessionsService } from './sessions.service';

describe('session pass ownership boundary', () => {
  it.each(['', '42', '7842', '0000', 'prefix-7359', '7359-suffix'])(
    'rejects a nonmatching pass without activating the session', async pass => {
      const prisma = { session: {
        findFirst: jest.fn().mockResolvedValue({ id: 'session', companionId: 'owner', status: 'checked_in', sessionPassCode: '7359' }),
        update: jest.fn(),
      } };
      await expect(new SessionsService(prisma as any, {} as any).verifyCustomer('owner', 'session', pass)).rejects.toThrow('Invalid session pass code');
      expect(prisma.session.update).not.toHaveBeenCalled();
    },
  );

  it.each(['checked_in', 'active'])('requires the customer code in %s', async status => {
    const prisma = { session: {
      findFirst: jest.fn().mockResolvedValue({ id: 'session', companionId: 'owner', status, sessionPassCode: '7359' }),
      update: jest.fn(),
    } };
    const service = new SessionsService(prisma as any, {} as any);
    await expect(service.verifyCustomer('owner', 'session', '')).rejects.toThrow('Invalid session pass code');
    expect(prisma.session.update).not.toHaveBeenCalled();
  });

  it('keeps arrival verification from changing session state or returning the customer code', async () => {
    const prisma = { session: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'session', companionId: 'owner', status: 'checked_in', sessionPassCode: '7359',
        scheduledStart: new Date(), category: 'coffee',
      }),
      update: jest.fn(),
    } };
    const service = new SessionsService(prisma as any, {} as any);
    await expect(service.verifyBySelfie('owner', 'session')).rejects.toThrow('Enter the customer session code');
    await expect(service.getSessionPass('owner', 'session')).resolves.toMatchObject({ sessionPassCode: null });
    expect(prisma.session.update).not.toHaveBeenCalled();
  });

  it('blocks digital pass on cancelled, expired, or unpaid sessions', async () => {
    const pastEnd = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const futureEnd = new Date(Date.now() + 2 * 60 * 60 * 1000);

    const cancelledPrisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 's-cancel', companionId: 'owner', status: 'cancelled', scheduledEnd: futureEnd, category: 'coffee',
        }),
        update: jest.fn(),
      },
    };
    await expect(new SessionsService(cancelledPrisma as any, {} as any).getSessionPass('owner', 's-cancel'))
      .rejects.toThrow('Digital pass is inactive');

    const expiredPrisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 's-expired', companionId: 'owner', status: 'upcoming', scheduledEnd: pastEnd, category: 'coffee',
        }),
        update: jest.fn().mockResolvedValue({ id: 's-expired', status: 'no_show' }),
      },
    };
    await expect(new SessionsService(expiredPrisma as any, {} as any).getSessionPass('owner', 's-expired'))
      .rejects.toThrow('Digital pass is inactive');
    expect(expiredPrisma.session.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'no_show' }),
    }));

    const unpaidPrisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 's-unpaid', companionId: 'owner', status: 'upcoming', scheduledEnd: futureEnd,
          category: 'coffee', request: { bookingRef: 'CB-12345678', paymentStatus: 'pending', status: 'accepted' },
        }),
        update: jest.fn(),
      },
    };
    await expect(new SessionsService(unpaidPrisma as any, {} as any).getSessionPass('owner', 's-unpaid'))
      .rejects.toThrow('Digital pass is locked until the customer completes payment');
  });

  it('rejects session check-in and code verification for unpaid bookings even with the right code', async () => {
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'session-unpaid',
          requestId: 'req-unpaid',
          companionId: 'owner',
          status: 'upcoming',
          sessionPassCode: '7359',
        }),
        update: jest.fn(),
      },
      bookingRequest: {
        findUnique: jest.fn().mockResolvedValue({ paymentStatus: 'pending', status: 'accepted' }),
      },
    };
    const bridge = { syncBookingStatus: jest.fn() };
    const service = new SessionsService(prisma as any, {} as any, bridge as any);

    await expect(service.checkIn('owner', 'session-unpaid'))
      .rejects.toThrow('Booking payment must be confirmed');
    await expect(service.verifyCustomer('owner', 'session-unpaid', '7359'))
      .rejects.toThrow('Booking payment must be confirmed');
    expect(prisma.session.update).not.toHaveBeenCalled();
    expect(bridge.syncBookingStatus).not.toHaveBeenCalled();
  });

  it('activates and syncs in_progress to Customer Backend only when booking payment and pass code both match', async () => {
    const startSoon = new Date(Date.now() + 10 * 60_000);
    const sessionRow = {
      id: 'session-paid',
      requestId: 'req-paid',
      companionId: 'owner',
      status: 'checked_in',
      category: 'coffee',
      sessionPassCode: '7359',
      customerInitials: 'Q.C.',
      venueName: 'Cafe',
      scheduledStart: startSoon,
      scheduledEnd: new Date(startSoon.getTime() + 120 * 60_000),
      createdAt: new Date(startSoon.getTime() - 20 * 60_000),
    };
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue(sessionRow),
        update: jest.fn().mockResolvedValue({ ...sessionRow, status: 'active', checkInTime: new Date('2026-12-14T12:01:00.000Z') }),
      },
      bookingRequest: {
        findUnique: jest.fn().mockResolvedValue({ paymentStatus: 'paid', status: 'confirmed' }),
      },
      notification: { create: jest.fn().mockResolvedValue({ id: 'n1', createdAt: new Date() }) },
    };
    const notifications = { emitNotification: jest.fn() };
    const bridge = { syncBookingStatus: jest.fn().mockResolvedValue(true) };
    const service = new SessionsService(prisma as any, notifications as any, bridge as any);

    const res = await service.verifyCustomer('owner', 'session-paid', '7359');
    expect(res).toMatchObject({ sessionId: 'session-paid', status: 'active', verified: true });
    expect(prisma.session.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'active' }),
    }));
    expect(bridge.syncBookingStatus).toHaveBeenCalledWith(expect.objectContaining({
      customerBookingId: 'req-paid',
      sessionId: 'session-paid',
      status: 'in_progress',
    }));
  });

  it('reconciles stale pending local paymentStatus when Customer S2S confirms completed payment', async () => {
    const origUrl = process.env.CUSTOMER_API_URL;
    const origSecret = process.env.INTERNAL_SERVICE_SECRET;
    const origFetch = global.fetch;
    process.env.CUSTOMER_API_URL = 'http://customer.test';
    process.env.INTERNAL_SERVICE_SECRET = 'secret-test';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { bookingId: 'req-reconcile', found: true, status: 'confirmed', paymentStatus: 'completed' } }),
    }) as any;

    try {
      const startSoon = new Date(Date.now() + 10 * 60_000);
      const sessionRow = {
        id: 'session-reconcile',
        requestId: 'req-reconcile',
        companionId: 'owner',
        status: 'checked_in',
        category: 'coffee',
        sessionPassCode: '7359',
        customerInitials: 'Q.C.',
        venueName: 'Cafe',
        scheduledStart: startSoon,
        scheduledEnd: new Date(startSoon.getTime() + 120 * 60_000),
        createdAt: new Date(startSoon.getTime() - 20 * 60_000),
      };
      const prisma = {
        session: {
          findFirst: jest.fn().mockResolvedValue(sessionRow),
          update: jest.fn().mockResolvedValue({ ...sessionRow, status: 'active', checkInTime: new Date('2026-12-14T12:01:00.000Z') }),
        },
        bookingRequest: {
          findUnique: jest.fn().mockResolvedValue({ paymentStatus: 'pending', status: 'accepted' }),
          update: jest.fn().mockResolvedValue({ id: 'req-reconcile', paymentStatus: 'paid' }),
        },
        notification: { create: jest.fn().mockResolvedValue({ id: 'n1', createdAt: new Date() }) },
      };
      const notifications = { emitNotification: jest.fn() };
      const bridge = { syncBookingStatus: jest.fn().mockResolvedValue(true) };
      const service = new SessionsService(prisma as any, notifications as any, bridge as any);

      const res = await service.verifyCustomer('owner', 'session-reconcile', '7359');
      expect(res).toMatchObject({ sessionId: 'session-reconcile', status: 'active', verified: true });
      expect(prisma.bookingRequest.update).toHaveBeenCalledWith({
        where: { id: 'req-reconcile' },
        data: { paymentStatus: 'paid' },
      });
    } finally {
      process.env.CUSTOMER_API_URL = origUrl;
      process.env.INTERNAL_SERVICE_SECRET = origSecret;
      global.fetch = origFetch;
    }
  });

  it('still rejects session verification when Customer S2S also reports pending payment', async () => {
    const origUrl = process.env.CUSTOMER_API_URL;
    const origSecret = process.env.INTERNAL_SERVICE_SECRET;
    const origFetch = global.fetch;
    process.env.CUSTOMER_API_URL = 'http://customer.test';
    process.env.INTERNAL_SERVICE_SECRET = 'secret-test';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { bookingId: 'req-still-unpaid', found: true, status: 'accepted', paymentStatus: 'pending' } }),
    }) as any;

    try {
      const prisma = {
        session: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'session-still-unpaid',
            requestId: 'req-still-unpaid',
            companionId: 'owner',
            status: 'checked_in',
            sessionPassCode: '7359',
          }),
          update: jest.fn(),
        },
        bookingRequest: {
          findUnique: jest.fn().mockResolvedValue({ paymentStatus: 'pending', status: 'accepted' }),
          update: jest.fn(),
        },
      };
      const service = new SessionsService(prisma as any, {} as any, { syncBookingStatus: jest.fn() } as any);
      await expect(service.verifyCustomer('owner', 'session-still-unpaid', '7359'))
        .rejects.toThrow('Booking payment must be confirmed');
      expect(prisma.bookingRequest.update).not.toHaveBeenCalled();
      expect(prisma.session.update).not.toHaveBeenCalled();
    } finally {
      process.env.CUSTOMER_API_URL = origUrl;
      process.env.INTERNAL_SERVICE_SECRET = origSecret;
      global.fetch = origFetch;
    }
  });

});

describe('recent booking status reconciliation', () => {
  it('resends source-of-truth completed states to customer-owned booking records', async () => {
    const prisma = { session: { findMany: jest.fn().mockResolvedValue([
      { id: 's1', requestId: 'b1', status: 'completed' },
      { id: 's2', requestId: 'b2', status: 'active' },
      { id: 's3', requestId: 'b3', status: 'upcoming', sessionPassCode: '9137' },
    ]) } };
    const bridge = { syncBookingStatus: jest.fn().mockResolvedValue(true) };
    const service = new SessionsService(prisma as any, {} as any, bridge as any);
    await service.reconcileRecentBookingStatuses();
    expect(bridge.syncBookingStatus).toHaveBeenNthCalledWith(1, { customerBookingId: 'b1', sessionId: 's1', status: 'completed' });
    expect(bridge.syncBookingStatus).toHaveBeenNthCalledWith(2, { customerBookingId: 'b2', sessionId: 's2', status: 'in_progress' });
    expect(bridge.syncBookingStatus).toHaveBeenNthCalledWith(3, {
      customerBookingId: 'b3', sessionId: 's3', status: 'accepted', sessionPassCode: '9137',
    });
  });
  it('stops the batch on the first unavailable customer callback so it retries later', async () => {
    const prisma = { session: { findMany: jest.fn().mockResolvedValue([
      { id: 's1', requestId: 'b1', status: 'completed' },
      { id: 's2', requestId: 'b2', status: 'completed' },
    ]) } };
    const bridge = { syncBookingStatus: jest.fn().mockResolvedValue(false) };
    await new SessionsService(prisma as any, {} as any, bridge as any).reconcileRecentBookingStatuses();
    expect(bridge.syncBookingStatus).toHaveBeenCalledTimes(1);
  });
});

describe('pending companion review synchronization', () => {
  const originalAdminUrl = process.env.ADMIN_API_URL;
  const originalServiceSecret = process.env.INTERNAL_SERVICE_SECRET;

  afterEach(() => {
    if (originalAdminUrl === undefined) delete process.env.ADMIN_API_URL;
    else process.env.ADMIN_API_URL = originalAdminUrl;
    if (originalServiceSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
    else process.env.INTERNAL_SERVICE_SECRET = originalServiceSecret;
    jest.restoreAllMocks();
  });

  it('marks a companion review synced only after Admin confirms it', async () => {
    process.env.ADMIN_API_URL = 'https://admin.example.test';
    process.env.INTERNAL_SERVICE_SECRET = 'test-secret';
    const session = {
      id: 'session-1', requestId: 'booking-1', companionId: 'companion-1', customerId: 'customer-1',
      customerRating: 5, customerFeedback: 'Great', customerRatingHighlights: ['kind'],
    };
    const prisma = { session: {
      findMany: jest.fn().mockResolvedValue([session]),
      update: jest.fn().mockResolvedValue({}),
    } };
    const service = new SessionsService(prisma as any, {} as any);
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ success: true }),
    } as Response);

    await service.reconcilePendingAdminReviews();

    expect(global.fetch).toHaveBeenCalledWith('https://admin.example.test/api/internal/reviews/sync', expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ 'x-internal-service-key': 'test-secret' }),
    }));
    expect(prisma.session.update).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: { id: 'session-1' }, data: expect.objectContaining({ adminReviewSyncAttemptedAt: expect.any(Date) }),
    }));
    expect(prisma.session.update).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: { id: 'session-1' }, data: expect.objectContaining({ adminReviewSyncedAt: expect.any(Date) }),
    }));
  });

  it('leaves a failed Admin sync pending for retry', async () => {
    process.env.INTERNAL_SERVICE_SECRET = 'test-secret';
    const prisma = { session: {
      findMany: jest.fn().mockResolvedValue([{
        id: 'session-2', requestId: 'booking-2', companionId: 'companion-2', customerId: 'customer-2',
        customerRating: 4, customerFeedback: null, customerRatingHighlights: [],
      }]),
      update: jest.fn().mockResolvedValue({}),
    } };
    const service = new SessionsService(prisma as any, {} as any);
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 503 } as Response);

    await service.reconcilePendingAdminReviews();

    const body = JSON.parse(String((fetchSpy.mock.calls[0][1] as RequestInit).body));
    expect('text' in body).toBe(false);
    expect(body.tagCodes).toEqual([]);
    expect(prisma.session.update).toHaveBeenCalledTimes(1);
    expect(prisma.session.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ adminReviewSyncAttemptedAt: expect.any(Date) }),
    }));
  });
});

describe('extension approval and payment boundary', () => {
  it.each(['requestExtension', 'confirmExtension'] as const)('%s makes no session change without customer approval and payment', async method => {
    const prisma = {
      session: { findFirst: jest.fn(), update: jest.fn() },
      earningsTransaction: { create: jest.fn() },
    };
    const service = new SessionsService(prisma as any, {} as any);

    await expect(service[method]('companion-1', 'session-1', 30))
      .rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.session.findFirst).not.toHaveBeenCalled();
    expect(prisma.session.update).not.toHaveBeenCalled();
    expect(prisma.earningsTransaction.create).not.toHaveBeenCalled();
  });
});

describe('session feedback & notes DTO validation', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  const getBodyMetaType = (method: keyof SessionsController, paramIndex: number) => {
    const types = Reflect.getMetadata('design:paramtypes', SessionsController.prototype, method);
    return { type: 'body' as const, metatype: types?.[paramIndex] };
  };

  it('accepts rateCustomer payloads with highlights, comment, and isPublic flag', async () => {
    const meta = getBodyMetaType('rateCustomer', 2);
    await expect(
      pipe.transform(
        { rating: 5, highlights: ['Punctual', 'Respectful'], comment: 'Great meetup', isPublic: false },
        meta,
      ),
    ).resolves.toMatchObject({
      rating: 5,
      highlights: ['Punctual', 'Respectful'],
      comment: 'Great meetup',
      isPublic: false,
    });
  });

  it('accepts saveNotes payloads with isPrivate flag and mood/tags even when notes is omitted', async () => {
    const meta = getBodyMetaType('saveNotes', 2);
    await expect(
      pipe.transform(
        { isPrivate: true, mood: '😊', tags: ['Great customer'] },
        meta,
      ),
    ).resolves.toMatchObject({
      isPrivate: true,
      mood: '😊',
      tags: ['Great customer'],
    });
  });
});
