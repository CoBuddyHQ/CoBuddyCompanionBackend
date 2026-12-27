import { RequestsService } from './requests.service';

describe('P1 #06: Expired unpaid accepted payment holds release slot & notify both apps', () => {
  it('expires overdue unpaid accepted request, cancels unstarted session, notifies Companion, and syncs expired to Customer BE', async () => {
    const now = new Date('2026-12-27T12:00:00.000Z');
    const prisma: any = {
      bookingRequest: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'req-exp', companionId: 'comp-1', customerInitials: 'A.S.', bookingRef: 'CB-EXP' },
        ]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      session: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      notification: {
        create: jest.fn().mockResolvedValue({ id: 'n-exp' }),
      },
    };
    const notifications: any = { emitNotification: jest.fn() };
    const bridge: any = { syncBookingStatus: jest.fn().mockResolvedValue(true) };
    const service = new RequestsService(prisma, notifications, bridge);

    const count = await service.expireUnpaidAcceptedHolds(now);
    expect(count).toBe(1);
    expect(prisma.session.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { requestId: 'req-exp', status: { in: ['upcoming', 'pre_arrival'] } },
        data: expect.objectContaining({ status: 'cancelled', cancelReason: 'payment_hold_expired' }),
      }),
    );
    expect(notifications.emitNotification).toHaveBeenCalledWith('comp-1', { id: 'n-exp' });
    expect(bridge.syncBookingStatus).toHaveBeenCalledWith(
      expect.objectContaining({ customerBookingId: 'req-exp', status: 'expired' }),
    );
  });
});
