import { BadRequestException } from '@nestjs/common';
import { AvailabilityService } from './availability.service';
import {
  PRESENCE_TIMEOUT_MS,
  buildActivePresenceWhere,
  getCompanionUnavailableReason,
  isCompanionCurrentlyOnline,
} from './presence.util';

describe('Companion 30-minute authoritative presence policy', () => {
  const baseNow = new Date('2026-12-25T10:00:00.000Z');

  it('enforces exact 29m59s (online) vs 30m00s (offline) boundary', () => {
    const onlineCompanion = {
      accountStatus: 'active',
      verificationStatus: 'approved',
      isOnline: true,
      isAvailable: true,
      lastActiveAt: new Date(baseNow.getTime() - (PRESENCE_TIMEOUT_MS - 1_000)),
      vacationMode: { enabled: false },
    };
    const expiredAtExact30 = {
      ...onlineCompanion,
      lastActiveAt: new Date(baseNow.getTime() - PRESENCE_TIMEOUT_MS),
    };

    expect(isCompanionCurrentlyOnline(onlineCompanion, baseNow)).toBe(true);
    expect(getCompanionUnavailableReason(onlineCompanion, baseNow)).toBeNull();
    expect(isCompanionCurrentlyOnline(expiredAtExact30, baseNow)).toBe(false);
    expect(getCompanionUnavailableReason(expiredAtExact30, baseNow)).toBe('stale_heartbeat');
  });

  it('hides manual offline, null lastActiveAt, and vacation mode companions', () => {
    expect(
      getCompanionUnavailableReason(
        {
          accountStatus: 'active',
          verificationStatus: 'approved',
          isOnline: false,
          isAvailable: false,
          lastActiveAt: baseNow,
          vacationMode: { enabled: false },
        },
        baseNow,
      ),
    ).toBe('offline');
    expect(
      getCompanionUnavailableReason(
        {
          accountStatus: 'active',
          verificationStatus: 'approved',
          isOnline: true,
          isAvailable: true,
          lastActiveAt: baseNow,
          vacationMode: { enabled: true },
        },
        baseNow,
      ),
    ).toBe('vacation_mode');
    expect(
      getCompanionUnavailableReason(
        {
          accountStatus: 'active',
          verificationStatus: 'approved',
          isOnline: true,
          isAvailable: true,
          lastActiveAt: null,
        },
        baseNow,
      ),
    ).toBe('stale_heartbeat');
  });

  it('builds Prisma discovery filter using strict gt cutoff for 30-min policy', () => {
    const where = buildActivePresenceWhere(baseNow);
    expect(where.isOnline).toBe(true);
    expect(where.isAvailable).toBe(true);
    expect(where.lastActiveAt.gt.getTime()).toBe(baseNow.getTime() - PRESENCE_TIMEOUT_MS);
    expect(where.OR).toEqual([{ vacationMode: null }, { vacationMode: { enabled: false } }]);
  });

  it('heartbeat never overrides manual offline or vacation mode and refuses reviving expired presence', async () => {
    const prisma = {
      companion: {
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
      vacationMode: {
        findUnique: jest.fn().mockResolvedValue({ enabled: true }),
      },
    };
    const svc = new AvailabilityService(prisma as any);

    // Manual offline
    prisma.companion.findUnique.mockResolvedValueOnce({
      id: 'c1',
      accountStatus: 'active',
      verificationStatus: 'approved',
      isOnline: false,
      isAvailable: false,
      lastActiveAt: baseNow,
      vacationMode: { enabled: false },
    });
    const offlineRes = await svc.heartbeat('c1', baseNow);
    expect(offlineRes).toMatchObject({ updated: false, isOnline: false, reason: 'offline' });
    expect(prisma.companion.update).not.toHaveBeenCalled();

    // Vacation mode
    prisma.companion.findUnique.mockResolvedValueOnce({
      id: 'c1',
      accountStatus: 'active',
      verificationStatus: 'approved',
      isOnline: true,
      isAvailable: true,
      lastActiveAt: baseNow,
      vacationMode: { enabled: true },
    });
    const vacRes = await svc.heartbeat('c1', baseNow);
    expect(vacRes).toMatchObject({ updated: false, isOnline: false, reason: 'vacation_mode' });
    expect(prisma.companion.update).not.toHaveBeenCalled();

    // Expired >= 30 min cannot be revived by delayed heartbeat
    prisma.companion.findUnique.mockResolvedValueOnce({
      id: 'c1',
      accountStatus: 'active',
      verificationStatus: 'approved',
      isOnline: true,
      isAvailable: true,
      lastActiveAt: new Date(baseNow.getTime() - PRESENCE_TIMEOUT_MS),
      vacationMode: { enabled: false },
    });
    const staleRes = await svc.heartbeat('c1', baseNow);
    expect(staleRes).toMatchObject({ updated: false, isOnline: false, reason: 'stale_heartbeat' });
    expect(prisma.companion.update).toHaveBeenCalledWith({
      where: { id: 'c1' },
      data: { isOnline: false, isAvailable: false },
    });

    // Cannot toggle online while in vacation mode
    await expect(svc.setLiveAvailable('c1', true)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('expireStalePresences sweep uses atomic cutoff condition so concurrent heartbeat is never overwritten', async () => {
    const prisma = {
      companion: {
        findMany: jest.fn().mockResolvedValue([{ id: 'c-stale-1', lastActiveAt: null }]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const svc = new AvailabilityService(prisma as any);
    const expired = await svc.expireStalePresences(baseNow);
    expect(expired).toBe(0);
    expect(prisma.companion.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ['c-stale-1'] },
          OR: [{ lastActiveAt: null }, { lastActiveAt: { lte: expect.any(Date) } }],
        }),
        data: { isOnline: false, isAvailable: false },
      }),
    );
  });
});
