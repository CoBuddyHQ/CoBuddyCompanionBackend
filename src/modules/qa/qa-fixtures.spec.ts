import { ForbiddenException } from '@nestjs/common';
import { QaFixturesController } from './qa-fixtures.controller';
import {
  assertQaFixtureAllowed,
  isQaFixtureEnabled,
  isUserIdQaAllowlisted,
} from '../../common/utils/qa-fixture.util';

describe('Companion QaFixturesController — strict isolated QA guards', () => {
  const origEnv = { ...process.env };
  const HEADER_SECRET = 'isolated-comp-qa-secret-32-chars';

  function enableIsolatedQa() {
    process.env.NODE_ENV = 'test';
    process.env.QA_ENVIRONMENT = 'isolated_qa';
    process.env.QA_FIXTURES_ENABLED = 'true';
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/cobuddy_companion';
    process.env.QA_ISOLATED_DATABASE_URL = 'postgresql://user:pass@localhost:5433/cobuddy_companion_qa';
    process.env.QA_FIXTURE_HEADER_SECRET = HEADER_SECRET;
    process.env.QA_ALLOWED_USER_IDS = 'qa-comp-001';
    delete process.env.WEBSITE_SITE_NAME;
    delete process.env.WEBSITE_INSTANCE_ID;
    delete process.env.QA_ALLOW_DEDICATED_AZURE_QA;
    delete process.env.OTP_TEST_ALLOWED_PHONES;
  }

  beforeEach(() => {
    process.env = { ...origEnv };
    enableIsolatedQa();
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it('rejects production even when every QA flag is enabled', () => {
    process.env.NODE_ENV = 'production';
    expect(isQaFixtureEnabled()).toBe(false);
    expect(isUserIdQaAllowlisted('qa-comp-001')).toBe(false);
    expect(() => assertQaFixtureAllowed('qa-comp-001', HEADER_SECRET)).toThrow(ForbiddenException);
  });

  it('rejects shared dev/staging and shared Azure dev instances', () => {
    delete process.env.QA_ENVIRONMENT;
    expect(() => assertQaFixtureAllowed('qa-comp-001', HEADER_SECRET)).toThrow(ForbiddenException);

    process.env.QA_ENVIRONMENT = 'isolated_qa';
    process.env.WEBSITE_SITE_NAME = 'cobuddy-companion-api-avinash';
    expect(() => assertQaFixtureAllowed('qa-comp-001', HEADER_SECRET)).toThrow(ForbiddenException);
  });

  it('rejects missing or identical QA_ISOLATED_DATABASE_URL', () => {
    delete process.env.QA_ISOLATED_DATABASE_URL;
    expect(() => assertQaFixtureAllowed('qa-comp-001', HEADER_SECRET)).toThrow(ForbiddenException);

    process.env.QA_ISOLATED_DATABASE_URL = process.env.DATABASE_URL;
    expect(() => assertQaFixtureAllowed('qa-comp-001', HEADER_SECRET)).toThrow(ForbiddenException);
  });

  it('never falls back to OTP_TEST_ALLOWED_PHONES and rejects wildcards', () => {
    process.env.OTP_TEST_ALLOWED_PHONES = '9000000002';
    process.env.QA_ALLOWED_USER_IDS = '*';
    expect(() => assertQaFixtureAllowed('9000000002', HEADER_SECRET)).toThrow(ForbiddenException);
    expect(() => assertQaFixtureAllowed('qa-comp-001', HEADER_SECRET)).toThrow(ForbiddenException);
  });

  it('requires >=16 char header secret and constant-time match', () => {
    process.env.QA_FIXTURE_HEADER_SECRET = 'short';
    expect(() => assertQaFixtureAllowed('qa-comp-001', 'short')).toThrow(ForbiddenException);

    process.env.QA_FIXTURE_HEADER_SECRET = HEADER_SECRET;
    expect(() => assertQaFixtureAllowed('qa-comp-001', 'bad')).toThrow(ForbiddenException);
  });

  it('returns stateless TEST_SIMULATED bank/upi/kyc/payout fixtures (zero live KYC writes or bankVerified races)', () => {
    const ctrl = new QaFixturesController();
    const bank = ctrl.simulateBank({ sub: 'qa-comp-001' } as any, HEADER_SECRET);
    const upi = ctrl.simulateUpi({ sub: 'qa-comp-001' } as any, HEADER_SECRET);
    const kyc = ctrl.simulateKyc({ sub: 'qa-comp-001' } as any, HEADER_SECRET);
    const pay = ctrl.simulatePayout({ sub: 'qa-comp-001' } as any, HEADER_SECRET);

    expect(bank).toMatchObject({ status: 'TEST_SIMULATED', persistedToLiveKyc: false, bankVerified: false, grantsLivePayout: false });
    expect(upi).toMatchObject({ status: 'TEST_SIMULATED', persistedToLiveKyc: false, upiVerified: false, grantsLivePayout: false });
    expect(kyc).toMatchObject({ status: 'TEST_SIMULATED', persistedToLiveKyc: false, kycVerified: false, grantsLiveAccess: false });
    expect(pay).toMatchObject({ status: 'TEST_SIMULATED', persistedToLiveLedger: false, realTransfer: false, grantsLivePayout: false });
  });
});
