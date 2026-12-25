import { ForbiddenException } from '@nestjs/common';
import { QaFixturesController } from './qa-fixtures.controller';
import {
  assertQaFixtureAllowed,
  isPhoneQaAllowlisted,
  isQaFixtureEnabled,
} from '../../common/utils/qa-fixture.util';

describe('Companion QaFixturesController & security guards', () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...origEnv, NODE_ENV: 'test' };
    delete process.env.QA_FIXTURES_ENABLED;
    delete process.env.QA_ALLOWED_PHONES;
    delete process.env.OTP_TEST_ALLOWED_PHONES;
    delete process.env.QA_FIXTURE_HEADER_SECRET;
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it('hard-denies in production even with QA_FIXTURES_ENABLED=true and allowlisted phone', async () => {
    process.env.NODE_ENV = 'production';
    process.env.QA_FIXTURES_ENABLED = 'true';
    process.env.QA_ALLOWED_PHONES = '9000000002';
    expect(isQaFixtureEnabled()).toBe(false);
    expect(isPhoneQaAllowlisted('9000000002')).toBe(false);
    expect(() => assertQaFixtureAllowed('9000000002')).toThrow(ForbiddenException);

    const prisma = { companion: { findUnique: jest.fn() }, companionKYC: { findUnique: jest.fn(), upsert: jest.fn() } };
    const ctrl = new QaFixturesController(prisma as any);
    await expect(ctrl.simulateBank({ sub: 'cmp-1', phone: '9000000002' } as any)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.companionKYC.upsert).not.toHaveBeenCalled();
  });

  it('rejects non-allowlisted accounts and wildcards', () => {
    process.env.QA_FIXTURES_ENABLED = 'true';
    process.env.QA_ALLOWED_PHONES = '*,9000000002';
    expect(() => assertQaFixtureAllowed('9888877777')).toThrow(ForbiddenException);
    expect(() => assertQaFixtureAllowed('+919000000002')).not.toThrow();
  });

  it('rejects missing or wrong x-qa-fixture-key when QA_FIXTURE_HEADER_SECRET is configured', () => {
    process.env.QA_FIXTURES_ENABLED = 'true';
    process.env.QA_ALLOWED_PHONES = '9000000002';
    process.env.QA_FIXTURE_HEADER_SECRET = 'comp-qa-secret';
    expect(() => assertQaFixtureAllowed('9000000002', undefined)).toThrow(ForbiddenException);
    expect(() => assertQaFixtureAllowed('9000000002', 'wrong')).toThrow(ForbiddenException);
    expect(() => assertQaFixtureAllowed('9000000002', 'comp-qa-secret')).not.toThrow();
  });

  it('simulateBank records TEST_SIMULATED provenance and NEVER sets bankVerified=true', async () => {
    process.env.QA_FIXTURES_ENABLED = 'true';
    process.env.QA_ALLOWED_PHONES = '9000000002';
    const prisma = {
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({ bankVerified: false, declarationConsents: {} }),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    const ctrl = new QaFixturesController(prisma as any);
    const res = await ctrl.simulateBank({ sub: 'cmp-1', phone: '9000000002' } as any);
    expect(res).toMatchObject({
      success: true,
      status: 'TEST_SIMULATED',
      provider: 'qa_fixture_simulator',
      environment: 'qa_isolated',
      isTestSimulated: true,
      bankVerified: false,
      grantsLivePayout: false,
    });
    expect(prisma.companionKYC.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ bankVerified: false }),
        create: expect.objectContaining({ bankVerified: false }),
      }),
    );
  });

  it('simulateUpi, simulateKyc, and simulatePayout never grant live verification or move funds', async () => {
    process.env.QA_FIXTURES_ENABLED = 'true';
    process.env.QA_ALLOWED_PHONES = '9000000002';
    const prisma = {
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({ bankVerified: false, declarationConsents: {} }),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    const ctrl = new QaFixturesController(prisma as any);
    const upi = await ctrl.simulateUpi({ sub: 'cmp-1', phone: '9000000002' } as any);
    const kyc = await ctrl.simulateKyc({ sub: 'cmp-1', phone: '9000000002' } as any);
    const pay = await ctrl.simulatePayout({ sub: 'cmp-1', phone: '9000000002' } as any);
    expect(upi).toMatchObject({ status: 'TEST_SIMULATED', upiVerified: false, grantsLivePayout: false });
    expect(kyc).toMatchObject({ status: 'TEST_SIMULATED', kycVerified: false, grantsLiveAccess: false });
    expect(pay).toMatchObject({ status: 'TEST_SIMULATED', realTransfer: false, grantsLivePayout: false });
  });
});
