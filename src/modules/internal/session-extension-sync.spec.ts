import { ServiceUnavailableException } from '@nestjs/common';
import { InternalService } from './internal.service';

describe('Companion InternalService session extension sync', () => {
  const baseStart = new Date('2026-12-24T12:00:00.000Z');
  const baseEnd = new Date('2026-12-24T13:00:00.000Z');

  function makeSession() {
    return {
      id: 'csess-1',
      requestId: 'book-1',
      companionId: 'comp-1',
      customerId: 'cust-1',
      customerInitials: 'A.S.',
      status: 'active',
      scheduledStart: baseStart,
      scheduledEnd: baseEnd,
      endsAt: baseEnd,
      durationMinutes: 60,
      extensionMinutes: 0,
      estimatedTotal: 1000,
      version: 1,
    };
  }

  it('disables legacy unverified extendSessionByBooking', async () => {
    process.env.ALLOW_SIMULATED_PAYMENTS = 'true';
    const service = new InternalService({} as any, {} as any);
    await expect(service.extendSessionByBooking('book-1', 30)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('emits session:extension_requested without mutating session end time', async () => {
    const session = makeSession();
    const prisma: any = {
      session: { findFirst: jest.fn().mockResolvedValue(session), update: jest.fn() },
      sessionExtensionRequest: {
        upsert: jest.fn().mockImplementation(({ create }) => ({ ...create })),
      },
      notification: { create: jest.fn().mockResolvedValue({ id: 'notif-1' }) },
    };
    const notificationsGateway = {
      emitSessionExtensionEvent: jest.fn(),
      emitNotification: jest.fn(),
    };
    const sessionGateway = { emitToSession: jest.fn() };
    const service = new InternalService(prisma, notificationsGateway as any, sessionGateway as any);

    const res = await service.notifySessionExtension('book-1', {
      extensionId: 'ext-1',
      status: 'PENDING',
      extraMinutes: 30,
      priceAmount: 500,
      companionEarning: 500,
      currentEndTime: baseEnd.toISOString(),
      proposedEndTime: new Date(baseEnd.getTime() + 30 * 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
      customerId: 'cust-1',
      customerInitials: 'A.S.',
      event: 'requested',
    });

    expect(res.success).toBe(true);
    expect(prisma.session.update).not.toHaveBeenCalled();
    expect(notificationsGateway.emitSessionExtensionEvent).toHaveBeenCalledWith(
      'comp-1',
      'session:extension_requested',
      expect.objectContaining({ sessionId: 'csess-1' }),
    );
    expect(sessionGateway.emitToSession).toHaveBeenCalledWith(
      'csess-1',
      'session:extension_requested',
      expect.objectContaining({ sessionId: 'csess-1' }),
    );
  });

  it('applies verified paid extension once and broadcasts authoritative endsAt + serverTime', async () => {
    const session = makeSession();
    const nextEnd = new Date(baseEnd.getTime() + 30 * 60_000);
    const tx: any = {
      sessionExtensionRequest: { upsert: jest.fn().mockResolvedValue({ id: 'ext-1', status: 'PAID' }) },
      session: {
        update: jest.fn().mockResolvedValue({
          ...session,
          durationMinutes: 90,
          extensionMinutes: 30,
          endsAt: nextEnd,
          scheduledEnd: nextEnd,
          estimatedTotal: 1500,
          version: 2,
        }),
      },
    };
    const prisma: any = {
      session: { findFirst: jest.fn().mockResolvedValue(session) },
      sessionExtensionRequest: { findUnique: jest.fn().mockResolvedValue(null) },
      notification: { create: jest.fn().mockResolvedValue({ id: 'notif-2' }) },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    const notificationsGateway = {
      emitSessionUpdated: jest.fn(),
      emitSessionExtensionEvent: jest.fn(),
      emitNotification: jest.fn(),
    };
    const sessionGateway = { emitToSession: jest.fn() };
    const service = new InternalService(prisma, notificationsGateway as any, sessionGateway as any);

    const res = await service.applyPaidSessionExtension('book-1', {
      extensionId: 'ext-1',
      extraMinutes: 30,
      companionEarning: 500,
      endsAt: nextEnd.toISOString(),
      totalMinutes: 90,
      extensionMinutes: 30,
      paymentId: 'pay_1',
      paidAt: new Date().toISOString(),
    });

    expect(res.success).toBe(true);
    expect(res.endsAt).toBe(nextEnd.toISOString());
    expect(res.durationMinutes).toBe(90);
    expect(res.extensionMinutes).toBe(30);
    expect((res as any).estimatedTotal).toBe(1500);
    expect(notificationsGateway.emitSessionUpdated).toHaveBeenCalledWith(
      'comp-1',
      expect.objectContaining({
        endsAt: nextEnd.toISOString(),
        durationMinutes: 90,
        extensionMinutes: 30,
      }),
    );

    // Duplicate replay must be ignored safely
    prisma.sessionExtensionRequest.findUnique.mockResolvedValueOnce({ id: 'ext-1', status: 'PAID' });
    const dup = await service.applyPaidSessionExtension('book-1', {
      extensionId: 'ext-1',
      extraMinutes: 30,
      companionEarning: 500,
      endsAt: nextEnd.toISOString(),
      totalMinutes: 90,
      extensionMinutes: 30,
      paymentId: 'pay_1',
      paidAt: new Date().toISOString(),
    });
    expect(dup.duplicate).toBe(true);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});
