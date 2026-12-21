import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { AccountService } from './account.service';
import {
  createScopedAppealToken,
  verifyScopedAppealToken,
} from '../../common/utils/appeal-token.util';

describe('Companion AccountService appeal & status lifecycle', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
    jest.restoreAllMocks();
  });

  it('deactivates to deactivated status (not suspended) and never auto-activates on reactivation request', async () => {
    const updateFn = jest.fn().mockResolvedValue({});
    const prisma: any = {
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          phone: '+919999999999',
          accountStatus: 'suspended',
        }),
        update: updateFn,
      },
    };
    const service = new AccountService(prisma);

    await service.deactivateAccount('comp-1', { reason: 'Taking a break' });
    expect(updateFn).toHaveBeenCalledWith({
      where: { id: 'comp-1' },
      data: {
        accountStatus: 'deactivated',
        isAvailable: false,
        isOnline: false,
        tokenVersion: { increment: 1 },
      },
    });

    delete process.env.ADMIN_API_URL;
    await expect(
      service.reactivateAccount('comp-1', { reason: 'Please reinstate my profile.' }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(updateFn).toHaveBeenCalledTimes(1);
  });

  it('submits companion reactivation appeal to Admin and rejects duplicate 409', async () => {
    process.env.ADMIN_API_URL = 'https://admin.example.test';
    process.env.INTERNAL_SERVICE_SECRET = 'internal-secret';
    const prisma: any = {
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          phone: '+919999999999',
          accountStatus: 'suspended',
        }),
        update: jest.fn(),
      },
    };
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          appealId: 'app-comp-1',
          referenceCode: 'APP-COMP1',
          status: 'OPEN',
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({
          referenceCode: 'APP-COMP1',
          status: 'OPEN',
          message: 'Appeal already pending',
        }),
      } as Response);

    const service = new AccountService(prisma);
    const first = await service.reactivateAccount('comp-1', {
      reason: 'Ready to comply with guidelines.',
    });
    expect(first).toMatchObject({ success: true, referenceCode: 'APP-COMP1', status: 'OPEN' });
    expect(prisma.companion.update).not.toHaveBeenCalled();

    await expect(
      service.reactivateAccount('comp-1', { reason: 'Submitting twice.' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('creates and verifies scoped appeal tokens without granting general bearer access', () => {
    process.env.JWT_SECRET = 'test-jwt-secret';
    const token = createScopedAppealToken('comp-99', 'suspended');
    expect(token.startsWith('ap1.')).toBe(true);
    expect(verifyScopedAppealToken(token)).toEqual({
      userId: 'comp-99',
      accountStatus: 'suspended',
    });
    expect(verifyScopedAppealToken(`${token}tampered`)).toBeNull();
  });
});
