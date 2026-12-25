import { BadRequestException, ConflictException } from '@nestjs/common';
import { RequestsService } from './requests.service';

describe('RequestsService internal booking contract', () => {
  const futureStart = new Date(Date.now() + 60 * 60 * 1000);
  const futureEnd = new Date(futureStart.getTime() + 60 * 60 * 1000);
  const valid = {
    bookingId: 'booking-1',
    companionId: 'companion-1',
    customerId: 'customer-1',
    customerInitials: 'C.',
    customerVerified: false,
    customerSafetyConsent: true,
    category: 'cafe_conversation',
    venueName: 'Venue selected by customer',
    proposedStart: futureStart.toISOString(),
    proposedEnd: futureEnd.toISOString(),
    durationMinutes: 60,
    estimatedEarning: 1200,
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
  };

  const fixture = (overrides: Record<string, unknown> = {}) => {
    const prisma = {
      bookingRequest: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
      companion: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'companion-1',
          accountStatus: 'active',
          verificationStatus: 'approved',
          isOnline: true,
          isAvailable: true,
          lastActiveAt: new Date(),
          vacationMode: { enabled: false },
          hourlyRate: 1200,
        }),
      },
      session: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(),
    };
    const service = new RequestsService(prisma as any, {} as any, {} as any);
    return { prisma, service, input: { ...valid, ...overrides } };
  };

  it('rejects missing safety consent and non-positive server pricing before database writes', async () => {
    const { prisma, service, input } = fixture();
    await expect(service.createInternalRequest({ ...input, customerSafetyConsent: false } as any))
      .rejects.toBeInstanceOf(BadRequestException);
    await expect(service.createInternalRequest({ ...input, estimatedEarning: 0 } as any))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects an internal booking whose proposed start is in the past', async () => {
    const { prisma, service, input } = fixture();
    const pastStart = new Date(Date.now() - 60 * 60 * 1000);
    await expect(service.createInternalRequest({
      ...input,
      proposedStart: pastStart.toISOString(),
      proposedEnd: new Date(pastStart.getTime() + 60 * 60 * 1000).toISOString(),
    } as any)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects a new booking when the companion is offline or heartbeat expired (>=30 min)', async () => {
    const { prisma, service, input } = fixture();
    prisma.companion.findFirst.mockResolvedValue({
      id: 'companion-1',
      accountStatus: 'active',
      verificationStatus: 'approved',
      isOnline: false,
      isAvailable: false,
      lastActiveAt: new Date(),
      vacationMode: { enabled: false },
      hourlyRate: 1200,
    });
    await expect(service.createInternalRequest(input as any)).rejects.toBeInstanceOf(ConflictException);

    prisma.companion.findFirst.mockResolvedValue({
      id: 'companion-1',
      accountStatus: 'active',
      verificationStatus: 'approved',
      isOnline: true,
      isAvailable: true,
      lastActiveAt: new Date(Date.now() - 30 * 60 * 1000),
      vacationMode: { enabled: false },
      hourlyRate: 1200,
    });
    await expect(service.createInternalRequest(input as any)).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects an idempotency key already owned by another customer', async () => {
    const { prisma, service, input } = fixture();
    prisma.bookingRequest.findUnique.mockResolvedValue({
      id: 'booking-1',
      companionId: 'companion-1',
      customerId: 'customer-other',
    });
    await expect(service.createInternalRequest(input as any)).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects a pending booking that overlaps an existing request', async () => {
    const { prisma, service, input } = fixture();
    prisma.bookingRequest.findFirst.mockResolvedValue({ id: 'pending-request' });
    await expect(service.createInternalRequest(input as any)).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('applies only an authenticated customer change to an unexpired pending request and persists a notification', async () => {
    const request = {
      id: 'booking-1', companionId: 'companion-1', status: 'pending', category: 'cafe_conversation',
      customerId: 'customer-1', customerInitials: 'C.', customerTrustScore: 0, customerVerified: false,
      customerSessionCount: 0, customerSafetyConsent: true, customerIdentityVerified: false,
      venueName: 'New venue', venueArea: 'Area', venueCity: 'Pune', venueType: 'PUBLIC',
      venueMeetingPoint: null, venueLandmark: null, isVenueApproved: false,
      proposedStart: new Date('2026-11-01T12:00:00.000Z'), proposedEnd: new Date('2026-11-01T14:00:00.000Z'),
      durationMinutes: 120, language: 'Unspecified', estimatedEarning: '2400', matchScore: 0,
      customerNote: null, expiresAt: new Date('2026-11-01T09:55:00.000Z'),
      receivedAt: new Date('2026-10-30T09:00:00.000Z'),
    };
    const tx = {
      bookingRequest: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue(request),
      },
      notification: { create: jest.fn().mockResolvedValue({ id: 'notification-1' }) },
    };
    const prisma = { $transaction: jest.fn((callback) => callback(tx)) };
    const notificationsGateway = { emitNotification: jest.fn() };
    const service = new RequestsService(prisma as any, notificationsGateway as any, {} as any);

    await expect(service.modifyInternalRequest('booking-1', {
      proposedStart: request.proposedStart.toISOString(),
      proposedEnd: request.proposedEnd.toISOString(),
      durationMinutes: 120,
      venueName: 'New venue',
      estimatedEarning: '2400',
    })).resolves.toMatchObject({ success: true, request: { requestId: 'booking-1' } });
    expect(tx.bookingRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'booking-1', status: 'pending', expiresAt: { gt: expect.any(Date) } },
      data: expect.objectContaining({ durationMinutes: 120, venueName: 'New venue', estimatedEarning: '2400' }),
    }));
    expect(tx.notification.create).toHaveBeenCalledTimes(1);
    expect(notificationsGateway.emitNotification).toHaveBeenCalledWith('companion-1', expect.any(Object));
  });

  it('rejects changes after the Companion has accepted the request', async () => {
    const tx = {
      bookingRequest: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      notification: { create: jest.fn() },
    };
    const prisma = { $transaction: jest.fn((callback) => callback(tx)) };
    const service = new RequestsService(prisma as any, { emitNotification: jest.fn() } as any, {} as any);

    await expect(service.modifyInternalRequest('booking-1', { venueName: 'New venue' }))
      .rejects.toBeInstanceOf(ConflictException);
    expect(tx.notification.create).not.toHaveBeenCalled();
  });
});

describe('RequestsService payment status sync', () => {
  it('updates paymentStatus, notifies companion once on paid, and emits gateway events', async () => {
    const gateway = { emitBookingUpdated: jest.fn(), emitSessionUpdated: jest.fn() };
    const prisma = {
      bookingRequest: {
        findUnique: jest.fn()
          .mockResolvedValueOnce({ id: 'booking-1', companionId: 'comp-1', status: 'accepted', paymentStatus: 'pending', estimatedEarning: 1200 })
          .mockResolvedValueOnce({ id: 'booking-1', companionId: 'comp-1', status: 'accepted', paymentStatus: 'paid', estimatedEarning: 1200 }),
        update: jest.fn().mockResolvedValue({
          id: 'booking-1',
          companionId: 'comp-1',
          status: 'accepted',
          paymentStatus: 'paid',
          estimatedEarning: 1200,
        }),
      },
      notification: { create: jest.fn().mockResolvedValue({}) },
    };

    const service = new RequestsService(prisma as any, gateway as any, {} as any);
    const first = await service.syncPaymentStatus('booking-1', 'paid');
    expect(first).toEqual({ success: true, updated: true, bookingId: 'booking-1', paymentStatus: 'paid' });
    expect(prisma.notification.create).toHaveBeenCalledTimes(1);
    expect(gateway.emitBookingUpdated).toHaveBeenCalledWith('comp-1', { requestId: 'booking-1', paymentStatus: 'paid' });

    const second = await service.syncPaymentStatus('booking-1', 'paid');
    expect(second).toEqual({ success: true, updated: true, bookingId: 'booking-1', paymentStatus: 'paid' });
    expect(prisma.notification.create).toHaveBeenCalledTimes(1);
  });

  it('cancels pending request and upcoming session on S2S cancel and notifies companion with real session ID', async () => {
    const gateway = { emitBookingUpdated: jest.fn(), emitSessionUpdated: jest.fn(), emitNotification: jest.fn() };
    const prisma = {
      bookingRequest: {
        findUnique: jest.fn().mockResolvedValue({ id: 'booking-1', companionId: 'comp-1', status: 'accepted', venueName: 'Blue Tokai' }),
        update: jest.fn().mockResolvedValue({}),
      },
      session: {
        findMany: jest.fn().mockResolvedValue([{ id: 'session-real-1' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      notification: { create: jest.fn().mockResolvedValue({ id: 'notif-1' }) },
    };

    const service = new RequestsService(prisma as any, gateway as any, {} as any);
    const res = await service.cancelInternalBooking('booking-1', 'Customer plans changed');
    expect(res).toEqual({
      success: true,
      cancelled: true,
      bookingId: 'booking-1',
      status: 'cancelled',
      cancelledSessionIds: ['session-real-1'],
    });
    expect(prisma.session.updateMany).toHaveBeenCalled();
    expect(gateway.emitBookingUpdated).toHaveBeenCalledWith('comp-1', { requestId: 'booking-1', status: 'cancelled' });
    expect(gateway.emitSessionUpdated).toHaveBeenCalledWith('comp-1', { sessionId: 'booking-1', status: 'cancelled' });
    expect(gateway.emitSessionUpdated).toHaveBeenCalledWith('comp-1', {
      sessionId: 'session-real-1',
      requestId: 'booking-1',
      status: 'cancelled',
    });
  });

  it('quiets scheduled future booking request notifications when companion is in an active session', async () => {
    const start = new Date(Date.now() + 48 * 60 * 60_000);
    const end = new Date(start.getTime() + 60 * 60_000);
    const gateway = {
      emitNewBookingRequest: jest.fn(),
      emitNotification: jest.fn(),
      emitBookingUpdated: jest.fn(),
    };
    const prisma: any = {
      companion: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'comp-1',
          accountStatus: 'active',
          verificationStatus: 'approved',
          isOnline: false,
          isAvailable: false,
          lastActiveAt: null,
          vacationMode: null,
          hourlyRate: 700,
          city: 'Bhopal',
          categories: [{ category: 'cafe_conversation' }],
          serviceAreas: [{ city: 'Bhopal', area: 'Arera' }],
        }),
      },
      bookingRequest: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockImplementation(async ({ data }: any) => ({
          ...data,
          createdAt: new Date(),
          receivedAt: new Date(),
        })),
      },
      session: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
          const statuses = where?.status?.in || [];
          if (statuses.length === 2 && statuses.includes('active') && statuses.includes('extending')) {
            return { id: 'live-sess-1' };
          }
          return null;
        }),
      },
      notification: { create: jest.fn().mockResolvedValue({ id: 'notif-q' }) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const service = new RequestsService(prisma, gateway as any, {} as any);
    await service.createInternalRequest({
      bookingId: 'bkg-sched-quiet',
      companionId: 'comp-1',
      customerId: 'cust-1',
      customerInitials: 'AS',
      customerVerified: true,
      customerSafetyConsent: true,
      category: 'cafe_conversation',
      venueName: 'Third Wave Coffee',
      venueCity: 'Bhopal',
      proposedStart: start.toISOString(),
      proposedEnd: end.toISOString(),
      expiresAt: new Date(Date.now() + 12 * 60 * 60_000).toISOString(),
      durationMinutes: 60,
      estimatedEarning: 700,
    } as any);

    expect(gateway.emitNewBookingRequest).toHaveBeenCalledTimes(1);
    expect(gateway.emitNotification).toHaveBeenCalledWith(
      'comp-1',
      expect.objectContaining({ priority: 'low', silent: true }),
    );
  });
});
