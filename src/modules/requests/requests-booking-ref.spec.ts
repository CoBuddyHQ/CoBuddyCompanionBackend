import { RequestsService } from './requests.service';
import { SessionsService } from '../sessions/sessions.service';
import { resolvePublicBookingRef } from '../../common/utils/booking-ref.util';

describe('Companion bookingRef preservation across requests and sessions', () => {
  it('propagates Customer CB-XXXXXXXX bookingRef through BookingRequest -> Session without UUID fallback', async () => {
    let createdRequest: any = null;
    let createdSession: any = null;

    const prismaMock: any = {
      companion: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'comp-1',
          hourlyRate: 900,
          isAvailable: true,
          isOnline: true,
          lastActiveAt: new Date(),
          accountStatus: 'active',
          verificationStatus: 'approved',
          vacationMode: { enabled: false },
          categories: [{ category: 'cafe_conversation' }],
          serviceAreas: [{ city: 'Mumbai' }],
        }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          hourlyRate: 900,
          isAvailable: true,
          isOnline: true,
          lastActiveAt: new Date(),
          accountStatus: 'active',
          verificationStatus: 'approved',
          vacationMode: { enabled: false },
          categories: [{ category: 'cafe_conversation' }],
          serviceAreas: [{ city: 'Mumbai' }],
        }),
      },
      bookingRequest: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn(async () => createdRequest),
      },
      session: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn(async (cb: any) =>
        cb({
          $executeRaw: jest.fn().mockResolvedValue(1),
          bookingRequest: {
            create: jest.fn(async ({ data }: any) => {
              createdRequest = {
                ...data,
                id: data.id,
                receivedAt: new Date(),
                createdAt: new Date(),
              };
              return createdRequest;
            }),
            findFirst: jest.fn(async () => createdRequest),
            findUnique: jest.fn().mockResolvedValue(null),
            findMany: jest.fn().mockResolvedValue([]),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            findUniqueOrThrow: jest.fn(async () => createdRequest),
          },
          session: {
            findFirst: jest.fn().mockResolvedValue(null),
            create: jest.fn(async ({ data }: any) => {
              createdSession = {
                ...data,
                id: 'sess-cuid-1',
                safetyTimerActive: false,
                createdAt: new Date(),
                updatedAt: new Date(),
              };
              return createdSession;
            }),
          },
          notification: {
            create: jest.fn().mockResolvedValue({ id: 'n-1' }),
          },
        }),
      ),
    };

    const gatewayMock: any = {
      emitNewBookingRequest: jest.fn(),
      emitNotification: jest.fn(),
      emitBookingUpdated: jest.fn(),
      emitSessionUpdated: jest.fn(),
    };
    const bridgeMock: any = {
      syncBookingStatus: jest.fn().mockResolvedValue(true),
    };

    const requestsService = new RequestsService(prismaMock, gatewayMock, bridgeMock);
    const futureStart = new Date(Date.now() + 7200_000).toISOString();
    const futureEnd = new Date(Date.now() + 10800_000).toISOString();
    const expiresAt = new Date(Date.now() + 3600_000).toISOString();

    const createRes = await requestsService.createInternalRequest({
      bookingId: '550e8400-e29b-41d4-a716-446655440777',
      bookingRef: 'CB-7H4K9M2P',
      companionId: 'comp-1',
      customerId: 'cust-1',
      customerInitials: 'A.S.',
      customerVerified: true,
      customerSafetyConsent: true,
      category: 'cafe_conversation',
      venueName: 'Third Wave Coffee',
      venueCity: 'Mumbai',
      proposedStart: futureStart,
      proposedEnd: futureEnd,
      durationMinutes: 60,
      estimatedEarning: 900,
      expiresAt,
    });

    expect(createRes.request.requestId).toBe('550e8400-e29b-41d4-a716-446655440777');
    expect(createRes.request.bookingRef).toBe('CB-7H4K9M2P');

    const acceptRes = await requestsService.acceptRequest(
      'comp-1',
      '550e8400-e29b-41d4-a716-446655440777',
    );
    expect(acceptRes.sessionId).toBe('sess-cuid-1');
    expect(acceptRes.bookingRef).toBe('CB-7H4K9M2P');
    expect(createdSession.bookingRef).toBe('CB-7H4K9M2P');

    const sessionsService = new SessionsService(prismaMock, gatewayMock, bridgeMock);
    const mapped = sessionsService.toSessionResponse(createdSession);
    expect(mapped.bookingRef).toBe('CB-7H4K9M2P');

    // Legacy UUID without short ref never falls back to truncated UUID
    expect(resolvePublicBookingRef('550e8400-e29b-41d4-a716-446655440777')).toBeNull();
  });
});
