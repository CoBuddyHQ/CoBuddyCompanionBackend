import { ServiceUnavailableException } from '@nestjs/common';
import { KycService } from './kyc.service';

describe('KycService.verifyBank security guard', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('refuses unconditional bank verification in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_SIMULATED_PAYMENTS = 'true';
    const prisma = { companionKYC: { update: jest.fn() } };
    const progressEngine = { getOnboardingStatus: jest.fn() };
    const service = new KycService(prisma as any, progressEngine as any);

    await expect(service.verifyBank('comp-1', {} as any)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(prisma.companionKYC.update).not.toHaveBeenCalled();
  });

  it('refuses bank verification outside production when simulated payments are not enabled', async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.ALLOW_SIMULATED_PAYMENTS;
    const prisma = { companionKYC: { update: jest.fn() } };
    const progressEngine = { getOnboardingStatus: jest.fn() };
    const service = new KycService(prisma as any, progressEngine as any);

    await expect(service.verifyBank('comp-1', {} as any)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(prisma.companionKYC.update).not.toHaveBeenCalled();
  });

  it('allows bank verification only in non-production sandbox mode', async () => {
    process.env.NODE_ENV = 'development';
    process.env.ALLOW_SIMULATED_PAYMENTS = 'true';
    const prisma = {
      companionKYC: { update: jest.fn().mockResolvedValue({ bankVerified: true }) },
      profileCompletionLog: { upsert: jest.fn().mockResolvedValue({}) },
    };
    const progressEngine = { getOnboardingStatus: jest.fn().mockResolvedValue({ pct: 100 }) };
    const service = new KycService(prisma as any, progressEngine as any);

    const res = await service.verifyBank('comp-1', {} as any);
    expect(res).toMatchObject({ success: true, bankVerified: true });
    expect(prisma.companionKYC.update).toHaveBeenCalledWith({
      where: { companionId: 'comp-1' },
      data: { bankVerified: true },
    });
  });
});
