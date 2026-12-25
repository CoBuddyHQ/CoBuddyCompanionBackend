import { BadRequestException } from '@nestjs/common';
import { InternalService } from '../internal/internal.service';
import { SessionsService } from './sessions.service';

describe('session completion requires a verified start', () => {
  it.each(['upcoming', 'pre_arrival', 'checked_in', 'no_show'])(
    'leaves %s sessions and earnings untouched', async status => {
      const prisma = {
        session: {
          findFirst: jest.fn().mockResolvedValue({ id: 's', companionId: 'c', status }),
          update: jest.fn(),
        },
        earningsTransaction: { create: jest.fn() },
      };
      const local = new SessionsService(prisma as any, {} as any);
      const internal = new InternalService(prisma as any, {} as any);
      await expect(local.endEarly('c', 's')).rejects.toBeInstanceOf(BadRequestException);
      await expect(local.completeSession('c', 's')).rejects.toBeInstanceOf(BadRequestException);
      await expect(internal.completeSessionByBooking('b')).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.session.update).not.toHaveBeenCalled();
      expect(prisma.earningsTransaction.create).not.toHaveBeenCalled();
    },
  );

  it.each(['cancelled', 'disputed'])(
    'treats repeated endEarly on %s session as an idempotent no-op without creating earnings',
    async (status) => {
      const prisma = {
        session: {
          findFirst: jest.fn().mockResolvedValue({
            id: 's-term',
            companionId: 'c',
            status,
            category: 'cafe_conversation',
            durationMinutes: 60,
            scheduledStart: new Date(),
            scheduledEnd: new Date(Date.now() + 3600_000),
            createdAt: new Date(),
          }),
          update: jest.fn(),
          updateMany: jest.fn(),
        },
        earningsTransaction: { create: jest.fn() },
      };
      const local = new SessionsService(prisma as any, {} as any);
      await expect(local.endEarly('c', 's-term', 'repeat')).resolves.toMatchObject({ status });
      expect(prisma.session.update).not.toHaveBeenCalled();
      expect(prisma.session.updateMany).not.toHaveBeenCalled();
      expect(prisma.earningsTransaction.create).not.toHaveBeenCalled();
    },
  );

  it('voluntary endEarly sets ₹0 earning, blocks payout, cancels session, and syncs full refund to Customer', async () => {
    const activeSession = {
      id: 'sess-vol-1',
      companionId: 'comp-1',
      requestId: 'bk-vol-1',
      customerInitials: 'AS',
      category: 'cafe_conversation',
      venueName: 'Blue Tokai',
      status: 'active',
      durationMinutes: 60,
      estimatedTotal: 999,
      scheduledStart: new Date(),
      scheduledEnd: new Date(Date.now() + 3600_000),
      createdAt: new Date(),
    };
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue(activeSession),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ ...activeSession, status: 'cancelled', confirmedEarning: 0 }),
      },
      earningsTransaction: {
        create: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      companion: { update: jest.fn() },
      notification: { create: jest.fn().mockResolvedValue({}) },
    };
    const local = new SessionsService(prisma as any, {} as any);
    const syncSpy = jest.spyOn(local as any, 'notifyCustomerBackendOfSessionUpdate').mockResolvedValue(true);
    const locSpy = jest.spyOn(local as any, 'notifyAdminLocationStop').mockResolvedValue(undefined);
    const extSpy = jest.spyOn(local as any, 'expireOpenExtensionsForSession').mockResolvedValue(undefined);

    const res = await local.endEarly('comp-1', 'sess-vol-1', 'Personal schedule changed', 'voluntary');
    expect(res).toMatchObject({
      status: 'cancelled',
      endCategory: 'voluntary',
      confirmedEarning: 0,
      payoutBlocked: true,
      customerRefundMode: 'full_refund_100',
    });
    expect(prisma.earningsTransaction.create).not.toHaveBeenCalled();
    expect(prisma.companion.update).not.toHaveBeenCalled();
    expect(prisma.earningsTransaction.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'on_hold' } }),
    );
    expect(syncSpy).toHaveBeenCalledWith(
      'bk-vol-1',
      expect.objectContaining({
        status: 'cancelled',
        companionEarnings: 0,
        endCategory: 'voluntary',
        sourceEvent: 'COMPANION_ENDED_EARLY_VOLUNTARY',
      }),
    );
    syncSpy.mockRestore();
    locSpy.mockRestore();
    extSpy.mockRestore();
  });

  it('safety_emergency endEarly allows immediate exit as disputed settlement review with ₹0 automatic payout', async () => {
    const activeSession = {
      id: 'sess-safe-1',
      companionId: 'comp-1',
      requestId: 'bk-safe-1',
      customerInitials: 'AS',
      category: 'cafe_conversation',
      venueName: 'Blue Tokai',
      status: 'active',
      durationMinutes: 60,
      estimatedTotal: 999,
      scheduledStart: new Date(),
      scheduledEnd: new Date(Date.now() + 3600_000),
      createdAt: new Date(),
    };
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue(activeSession),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ ...activeSession, status: 'disputed', confirmedEarning: 0 }),
      },
      earningsTransaction: {
        create: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      companion: { update: jest.fn() },
      notification: { create: jest.fn().mockResolvedValue({}) },
    };
    const local = new SessionsService(prisma as any, {} as any);
    const syncSpy = jest.spyOn(local as any, 'notifyCustomerBackendOfSessionUpdate').mockResolvedValue(true);
    const locSpy = jest.spyOn(local as any, 'notifyAdminLocationStop').mockResolvedValue(undefined);
    const extSpy = jest.spyOn(local as any, 'expireOpenExtensionsForSession').mockResolvedValue(undefined);

    const res = await local.endEarly('comp-1', 'sess-safe-1', 'Feeling unsafe', 'safety_emergency');
    expect(res).toMatchObject({
      status: 'disputed',
      endCategory: 'safety_emergency',
      confirmedEarning: 0,
      payoutBlocked: true,
      customerRefundMode: 'settlement_review',
    });
    expect(prisma.earningsTransaction.create).not.toHaveBeenCalled();
    expect(syncSpy).toHaveBeenCalledWith(
      'bk-safe-1',
      expect.objectContaining({
        status: 'disputed',
        companionEarnings: 0,
        endCategory: 'safety_emergency',
        sourceEvent: 'COMPANION_ENDED_EARLY_REVIEW',
      }),
    );
    syncSpy.mockRestore();
    locSpy.mockRestore();
    extSpy.mockRestore();
  });

  it('acknowledges an already completed booking without paying twice', async () => {
    const session = { id: 's', status: 'completed' };
    const prisma = { session: { findFirst: jest.fn().mockResolvedValue(session), update: jest.fn() } };
    const internal = new InternalService(prisma as any, {} as any);
    await expect(internal.completeSessionByBooking('b')).resolves.toMatchObject({ alreadyCompleted: true });
    expect(prisma.session.update).not.toHaveBeenCalled();
  });
});
