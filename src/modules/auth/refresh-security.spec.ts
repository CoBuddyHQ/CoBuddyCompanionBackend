import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { NotificationsGateway } from '../notifications/notifications.gateway';

describe('refresh security', () => {
  const make = (accountStatus: string, count = 1, extra: Record<string, any> = {}) => ({
    refreshToken: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'row-1',
        sid: 'sid-stable-1',
        token: 'old-refresh-token',
        expiresAt: new Date(Date.now() + 60000),
        isRevoked: false,
        companion: { id: 'comp-1', phone: '+919876543210', accountStatus, tokenVersion: 2 },
        ...extra,
      }),
      updateMany: jest.fn().mockResolvedValue({ count }),
      create: jest.fn(),
    },
  });

  const makeConfig = () => ({ get: jest.fn((k: string) => (k === 'JWT_SECRET' ? 'test-secret' : '15m')) });

  it.each(['deleted', 'suspended', 'deactivated'])('rejects %s accounts', async status => {
    const prisma = make(status);
    await expect(
      new AuthService(prisma as any, {} as any, {} as any).refreshToken({ refreshToken: 'old-refresh-token' }),
    ).rejects.toThrow('Account is not active');
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  it('rejects a concurrently consumed token before signing another token', async () => {
    const prisma = make('active', 0);
    const jwt = { sign: jest.fn().mockReturnValue('should-not-sign') };
    await expect(
      new AuthService(prisma as any, jwt as any, makeConfig() as any).refreshToken({ refreshToken: 'old-refresh-token' }),
    ).rejects.toThrow('already used');
    expect(jwt.sign).not.toHaveBeenCalled();
  });

  it('rotates token atomically in place and keeps sid identical in DB row and new JWT', async () => {
    const prisma = make('active', 1);
    const jwt = { sign: jest.fn().mockReturnValue('new-access-jwt') };
    const result = await new AuthService(prisma as any, jwt as any, makeConfig() as any).refreshToken({
      refreshToken: 'old-refresh-token',
    });

    expect(result.accessToken).toBe('new-access-jwt');
    expect(result.refreshToken).not.toBe('old-refresh-token');
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'row-1', token: 'old-refresh-token', isRevoked: false },
        data: expect.objectContaining({
          token: result.refreshToken,
        }),
      }),
    );
    const updateData = prisma.refreshToken.updateMany.mock.calls[0][0].data;
    expect(updateData.isRevoked).toBeUndefined();
    expect(jwt.sign).toHaveBeenCalledWith(
      expect.objectContaining({ sub: 'comp-1', sid: 'sid-stable-1', tv: 2 }),
      expect.any(Object),
    );
  });

  it('assigns a matching sid in DB and JWT for legacy rows without sid', async () => {
    const prisma = make('active', 1, { sid: null });
    const jwt = { sign: jest.fn().mockReturnValue('legacy-healed-jwt') };
    await new AuthService(prisma as any, jwt as any, makeConfig() as any).refreshToken({
      refreshToken: 'old-refresh-token',
    });

    const assignedSid = prisma.refreshToken.updateMany.mock.calls[0][0].data.sid;
    expect(typeof assignedSid).toBe('string');
    expect(assignedSid.length).toBeGreaterThan(8);
    expect(jwt.sign.mock.calls[0][0].sid).toBe(assignedSid);
  });

  it('JwtStrategy fails closed with 503 on DB error instead of 401 logout', async () => {
    const prisma = {
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          phone: '+919876543210',
          accountStatus: 'active',
          deletedAt: null,
          tokenVersion: 0,
        }),
      },
      refreshToken: {
        findUnique: jest.fn().mockRejectedValue(new Error('DB connection reset')),
      },
    };
    const redis = { isSidRevoked: jest.fn().mockResolvedValue(false), revokeSid: jest.fn() };
    const strategy = new JwtStrategy(makeConfig() as any, prisma as any, redis as any);

    await expect(
      strategy.validate({ sub: 'comp-1', phone: '+919876543210', accountStatus: 'active', sid: 'sid-1', tv: 0 }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(redis.revokeSid).not.toHaveBeenCalled();
  });

  it('JwtStrategy rejects genuinely revoked sessions with 401 and revokes sid in Redis', async () => {
    const prisma = {
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          phone: '+919876543210',
          accountStatus: 'active',
          deletedAt: null,
          tokenVersion: 0,
        }),
      },
      refreshToken: {
        findUnique: jest.fn().mockResolvedValue({ isRevoked: true, expiresAt: new Date(Date.now() + 60000) }),
      },
    };
    const redis = { isSidRevoked: jest.fn().mockResolvedValue(false), revokeSid: jest.fn().mockResolvedValue(undefined) };
    const strategy = new JwtStrategy(makeConfig() as any, prisma as any, redis as any);

    await expect(
      strategy.validate({ sub: 'comp-1', phone: '+919876543210', accountStatus: 'active', sid: 'sid-1', tv: 0 }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(redis.revokeSid).toHaveBeenCalledWith('sid-1', 1800);
  });

  it('NotificationsGateway does not emit session_revoked on transient DB error', async () => {
    const prisma = {
      companion: { findUnique: jest.fn().mockRejectedValue(new Error('DB blip')) },
      refreshToken: { findUnique: jest.fn() },
    };
    const jwt = { verifyAsync: jest.fn().mockResolvedValue({ sub: 'comp-1', sid: 'sid-1', tv: 0 }) };
    const gateway = new NotificationsGateway(jwt as any, makeConfig() as any, undefined, prisma as any, undefined);
    const client = {
      id: 'sock-1',
      handshake: { auth: { token: 'jwt' }, headers: {} },
      emit: jest.fn(),
      disconnect: jest.fn(),
      data: {},
    };

    await gateway.handleConnection(client as any);
    expect(client.emit).not.toHaveBeenCalledWith('session_revoked', expect.anything());
    expect(client.disconnect).toHaveBeenCalledTimes(1);
  });
});
