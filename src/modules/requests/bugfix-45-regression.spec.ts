import { RequestsService } from './requests.service';
import { InternalService } from '../internal/internal.service';

describe('45-bug audit regressions (Companion BE)', () => {
  it('P0 #02: syncPaymentStatus refuses to mark expired booking paid and flags refundRequired', async () => {
    const prisma: any = {
      bookingRequest: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'req-exp',
          companionId: 'comp-1',
          status: 'expired',
          paymentStatus: 'pending',
          estimatedEarning: 800,
        }),
        update: jest.fn(),
      },
      notification: { create: jest.fn() },
    };
    const service = new RequestsService(prisma, {} as any);
    const res = await service.syncPaymentStatus('req-exp', 'paid');

    expect(res).toMatchObject({ success: true, updated: false, refundRequired: true });
    expect(prisma.bookingRequest.update).not.toHaveBeenCalled();
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });

  it('P1 #11: vacation overlap parses dates in IST instead of UTC', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-27T12:00:00.000Z'));
    try {
      const awayFrom = '2026-12-28';
      const returnOn = '2026-12-28';
      const prisma: any = {
        companion: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'comp-1',
            accountStatus: 'active',
            verificationStatus: 'approved',
            profileStatus: 'published',
            hourlyRate: 999,
            workPreferences: { acceptScheduledBookings: true },
            vacationMode: { enabled: true },
          }),
        },
        vacationMode: {
          findUnique: jest.fn().mockResolvedValue({ enabled: true, awayFrom, returnOn }),
        },
        session: {
          findMany: jest.fn().mockResolvedValue([]),
          findFirst: jest.fn().mockResolvedValue(null),
        },
        bookingRequest: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn(),
        },
      };
      const service = new RequestsService(prisma, {} as any);

      // 2026-12-28 00:30 IST = 2026-12-27T19:00:00Z -> MUST overlap vacation!
      await expect(
        service.createInternalRequest({
          companionId: 'comp-1',
          bookingId: 'bk-vac-ist',
          customerBookingId: 'bk-vac-ist',
          customerName: 'A',
          activityName: 'Coffee',
          venueName: 'Cafe',
          proposedStart: '2026-12-27T19:00:00.000Z',
          proposedEnd: '2026-12-27T20:00:00.000Z',
          durationHours: 1,
          bookingMode: 'scheduled',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          customerSafetyConsent: true,
          estimatedEarning: 800,
        } as any),
      ).rejects.toThrow(/vacation/i);
    } finally {
      jest.useRealTimers();
    }
  });

  it('P2 #24, #26 & #27: counter_proposed busy windows, chat relay dedupe, and deletedAt: null on availability', async () => {
    const findFirstMock = jest.fn().mockResolvedValue(null);
    const prisma: any = {
      companion: { findFirst: findFirstMock },
      session: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      bookingRequest: {
        findMany: jest.fn().mockResolvedValue([
          {
            companionId: 'comp-1',
            status: 'counter_proposed',
            expiresAt: new Date(Date.now() + 3600_000),
            proposedStart: new Date('2026-12-28T05:00:00.000Z'),
            proposedEnd: new Date('2026-12-28T06:00:00.000Z'),
            counterProposedStart: new Date('2026-12-28T09:00:00.000Z'),
            counterProposedEnd: new Date('2026-12-28T10:00:00.000Z'),
          },
        ]),
        findUnique: jest.fn().mockResolvedValue({ companionId: 'comp-1' }),
      },
    };
    const internalService = new InternalService(prisma, {} as any);

    await expect(internalService.getCompanionAvailability('comp-deleted')).rejects.toThrow();
    expect(findFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: null }),
      }),
    );

    const busy = await (internalService as any).readBusyWindows(['comp-1'], '2026-12-28', 2, null);
    const slots = busy.get('comp-1') || [];
    expect(slots).toHaveLength(2);
    expect(slots.some((w: any) => w.startMs === Date.parse('2026-12-28T09:00:00.000Z'))).toBe(true);

    const first = await internalService.handleChatRelay({
      bookingId: 'bk-1',
      conversationId: 'conv-1',
      messageId: 'msg-dedupe-1',
      message: { id: 'msg-dedupe-1', text: 'hi' },
    });
    const second = await internalService.handleChatRelay({
      bookingId: 'bk-1',
      conversationId: 'conv-1',
      messageId: 'msg-dedupe-1',
      message: { id: 'msg-dedupe-1', text: 'hi' },
    });
    expect(first.success).toBe(true);
    expect(second).toMatchObject({ success: true, skippedDuplicate: true });
  });
});
