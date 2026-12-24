import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { createHmac } from 'crypto';
import axios from 'axios';
import { getRazorpayXPayoutConfig } from '../../config/payments';
import { CashfreeSecureIdService } from '../kyc/cashfree-secure-id.service';
import { KycService } from '../kyc/kyc.service';
import { PaymentsService } from './payments.service';
import { EarningsService } from '../earnings/earnings.service';

describe('RazorpayX separate config, Cashfree VPA verification & withdrawal lifecycle', () => {
  const originalEnv = process.env;
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  afterAll(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
  });

  describe('getRazorpayXPayoutConfig strict isolation', () => {
    it('never falls back to Razorpay PG keys when PAYOUT_MODE is explicitly set', () => {
      const cfg = getRazorpayXPayoutConfig((k) => ({
        PAYOUT_MODE: 'test',
        NODE_ENV: 'development',
        RAZORPAY_KEY_ID: 'rzp_test_pg_only',
        RAZORPAY_KEY_SECRET: 'pg_secret',
        RAZORPAY_ACCOUNT_NUMBER: '7878780000000001',
        RAZORPAY_WEBHOOK_SECRET: 'pg_whsec',
      }[k]));
      expect(cfg.configured).toBe(false);
      expect(cfg.mode).toBe('test');
      expect(cfg.reason).toContain('RAZORPAYX_KEY_ID');
    });

    it('rejects live keys when PAYOUT_MODE=test', () => {
      const cfg = getRazorpayXPayoutConfig((k) => ({
        PAYOUT_MODE: 'test',
        NODE_ENV: 'development',
        RAZORPAYX_KEY_ID: 'rzp_live_blocked',
        RAZORPAYX_KEY_SECRET: 'sec',
        RAZORPAYX_ACCOUNT_NUMBER: '7878780000000001',
        RAZORPAYX_WEBHOOK_SECRET: 'whsec',
      }[k]));
      expect(cfg.configured).toBe(false);
      expect(cfg.mode).toBe('disabled');
    });

    it('rejects PAYOUT_MODE=live outside production with ALLOW_LIVE_PAYOUTS=true', () => {
      const cfg = getRazorpayXPayoutConfig((k) => ({
        PAYOUT_MODE: 'live',
        NODE_ENV: 'development',
        ALLOW_LIVE_PAYOUTS: 'true',
        RAZORPAYX_KEY_ID: 'rzp_live_abc',
        RAZORPAYX_KEY_SECRET: 'sec',
        RAZORPAYX_ACCOUNT_NUMBER: '7878780000000001',
        RAZORPAYX_WEBHOOK_SECRET: 'whsec',
      }[k]));
      expect(cfg.configured).toBe(false);
      expect(cfg.mode).toBe('disabled');
    });

    it('rejects non-numeric RAZORPAYX_ACCOUNT_NUMBER', () => {
      const cfg = getRazorpayXPayoutConfig((k) => ({
        PAYOUT_MODE: 'test',
        NODE_ENV: 'test',
        RAZORPAYX_KEY_ID: 'rzp_test_x123',
        RAZORPAYX_KEY_SECRET: 'sec',
        RAZORPAYX_ACCOUNT_NUMBER: 'NOT_A_NUMBER_X',
        RAZORPAYX_WEBHOOK_SECRET: 'whsec',
      }[k]));
      expect(cfg.configured).toBe(false);
      expect(cfg.reason).toContain('numeric');
    });

    it('accepts valid PAYOUT_MODE=test config with separate RAZORPAYX_* keys', () => {
      const cfg = getRazorpayXPayoutConfig((k) => ({
        PAYOUT_MODE: 'test',
        NODE_ENV: 'test',
        RAZORPAYX_KEY_ID: 'rzp_test_x123',
        RAZORPAYX_KEY_SECRET: 'sec',
        RAZORPAYX_ACCOUNT_NUMBER: '7878780000000001',
        RAZORPAYX_WEBHOOK_SECRET: 'x_whsec',
        RAZORPAYX_UPI_PAYOUTS_ENABLED: 'true',
        DUMMY_PAYOUT_BALANCE_ENABLED: 'true',
      }[k]));
      expect(cfg).toMatchObject({
        mode: 'test',
        configured: true,
        upiEnabled: true,
        dummyBalanceEnabled: true,
      });
    });
  });

  describe('Cashfree Secure ID UPI VPA verification', () => {
    it('validates consent and calls sandbox /upi/penny-drop without persisting raw VPA or account number', async () => {
      process.env.CASHFREE_SECURE_ID_CLIENT_ID = 'cf_test_id';
      process.env.CASHFREE_SECURE_ID_CLIENT_SECRET = 'cf_test_secret';
      process.env.CASHFREE_SECURE_ID_BASE_URL = 'https://sandbox.cashfree.com/verification';

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          verification_id: 'cb_vpa_test_1',
          reference_id: 777123,
          status: 'VALID',
          name_at_bank: 'JOHN DOE',
          bank_account: '12345678907890',
          ifsc: 'SBIN0001234',
        }),
      });
      global.fetch = fetchMock as any;

      const prisma = {
        companion: { findUnique: jest.fn().mockResolvedValue({ displayName: 'John Doe' }) },
        companionKYC: {
          findUnique: jest.fn().mockResolvedValue({ declarationConsents: {} }),
          upsert: jest.fn().mockResolvedValue({}),
        },
      };
      const progressEngine = { getOnboardingStatus: jest.fn().mockResolvedValue({ pct: 90 }) };
      const kyc = new KycService(prisma as any, progressEngine as any, undefined, undefined, undefined, new CashfreeSecureIdService());

      await expect(kyc.verifyUpi('comp-1', { upiId: 'john@okaxis', consentAccepted: false })).rejects.toBeInstanceOf(BadRequestException);

      const res: any = await kyc.verifyUpi('comp-1', { upiId: 'success@upi', consentAccepted: true });
      expect(fetchMock.mock.calls[0][0]).toBe('https://sandbox.cashfree.com/verification/upi/penny-drop');
      expect(res).toMatchObject({
        success: true,
        isSandbox: true,
        sandboxVerified: true,
        upiVerified: false,
        bankAccountMasked: '••••7890',
        ifsc: 'SBIN0001234',
        maskedUpi: 'su••••@upi',
      });
      const serializedWrite = JSON.stringify(prisma.companionKYC.upsert.mock.calls[0][0]);
      expect(serializedWrite).not.toContain('success@upi');
      expect(serializedWrite).not.toContain('12345678907890');
    });
  });

  describe('RazorpayX UPI/bank payouts & webhook verification', () => {
    const baseCfg = {
      PAYOUT_MODE: 'test',
      NODE_ENV: 'test',
      RAZORPAYX_KEY_ID: 'rzp_test_x999',
      RAZORPAYX_KEY_SECRET: 'x_secret_999',
      RAZORPAYX_ACCOUNT_NUMBER: '7878780000000001',
      RAZORPAYX_WEBHOOK_SECRET: 'x_whsec_999',
      RAZORPAYX_UPI_PAYOUTS_ENABLED: 'false',
      DUMMY_PAYOUT_BALANCE_ENABLED: 'true',
      RAZORPAY_KEY_ID: 'rzp_test_pg',
      RAZORPAY_KEY_SECRET: 'pg_secret',
      RAZORPAY_WEBHOOK_SECRET: 'pg_whsec',
    };

    it('gates UPI payouts on RAZORPAYX_UPI_PAYOUTS_ENABLED', async () => {
      const payments = new PaymentsService({ get: (k: string) => baseCfg[k as keyof typeof baseCfg] } as any, {} as any);
      expect(() => payments.requirePayoutProvider('bank')).not.toThrow();
      expect(() => payments.requirePayoutProvider('upi')).toThrow(ServiceUnavailableException);
    });

    it('dispatches UPI payout with mode=UPI, account_type=vpa and X-Payout-Idempotency when enabled', async () => {
      const cfg = { ...baseCfg, RAZORPAYX_UPI_PAYOUTS_ENABLED: 'true' };
      const postMock = jest.spyOn(axios, 'post')
        .mockResolvedValueOnce({ data: { id: 'cont_test_1' } } as any)
        .mockResolvedValueOnce({ data: { id: 'fa_vpa_test_1' } } as any)
        .mockResolvedValueOnce({ data: { id: 'pout_test_1', status: 'processing', utr: null } } as any);

      const prisma = {
        companionKYC: {
          findUnique: jest.fn().mockResolvedValue({ declarationConsents: {} }),
          update: jest.fn().mockResolvedValue({}),
        },
        payoutRecord: { update: jest.fn().mockResolvedValue({}) },
      };
      const payments = new PaymentsService({ get: (k: string) => cfg[k as keyof typeof cfg] } as any, prisma as any);

      const out = await payments.initiateCompanionPayout({
        companionId: 'comp-1',
        amountINR: 250,
        bankName: '',
        accountNumber: '',
        ifscCode: '',
        accountName: 'Demo Companion',
        payoutRecordId: 'payrec_1',
        method: 'upi',
        vpa: 'success@upi',
      });

      expect(out).toMatchObject({ razorpayPayoutId: 'pout_test_1', status: 'processing', mode: 'UPI', isTestMode: true });
      expect(postMock.mock.calls[1][1]).toMatchObject({ account_type: 'vpa', vpa: { address: 'success@upi' } });
      expect(postMock.mock.calls[2][1]).toMatchObject({ mode: 'UPI', fund_account_id: 'fa_vpa_test_1', amount: 25000 });
      expect(postMock.mock.calls[2][2]?.headers?.['X-Payout-Idempotency']).toBe('payrec_1');
    });

    it('verifies payout.processed webhook strictly with RAZORPAYX_WEBHOOK_SECRET', async () => {
      const prisma = {
        payoutRecord: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      };
      const payments = new PaymentsService({ get: (k: string) => baseCfg[k as keyof typeof baseCfg] } as any, prisma as any);
      const raw = Buffer.from(JSON.stringify({
        event: 'payout.processed',
        payload: { payout: { entity: { id: 'pout_test_1', utr: 'TESTUTR123' } } },
      }));
      const wrongSig = createHmac('sha256', baseCfg.RAZORPAY_WEBHOOK_SECRET).update(raw).digest('hex');
      await expect(payments.handleWebhook(raw, wrongSig)).rejects.toBeInstanceOf(BadRequestException);

      const rightSig = createHmac('sha256', baseCfg.RAZORPAYX_WEBHOOK_SECRET).update(raw).digest('hex');
      await expect(payments.handleWebhook(raw, rightSig)).resolves.toEqual({ received: true });
      expect(prisma.payoutRecord.updateMany).toHaveBeenCalledWith({
        where: { razorpayPayoutId: 'pout_test_1' },
        data: expect.objectContaining({ status: 'completed', utrNumber: 'TESTUTR123' }),
      });
    });

    it('runs isolated dummy balance lifecycle requested -> approveTestPayout and blocks it in production', async () => {
      process.env.PAYOUT_MODE = 'test';
      process.env.NODE_ENV = 'test';
      process.env.DUMMY_PAYOUT_BALANCE_ENABLED = 'true';
      const createdPayout = {
        id: 'po_demo_1',
        companionId: 'comp-1',
        status: 'requested',
        amount: 500,
        platformFee: 0,
        maskedBank: '[TEST MODE · BANK] ••••1191',
        utrNumber: null,
        requestedAt: new Date(),
        completedAt: null,
        failureReason: null,
      };
      const prisma = {
        $transaction: jest.fn((cb: any) => cb(prisma)),
        companion: { findUnique: jest.fn().mockResolvedValue({ id: 'comp-1' }) },
        companionKYC: { findUnique: jest.fn().mockResolvedValue({ maskedBankAccount: '••••1191', declarationConsents: {} }) },
        earningsTransaction: { create: jest.fn(), findMany: jest.fn() },
        payoutRecord: {
          create: jest.fn().mockResolvedValue(createdPayout),
          findFirst: jest.fn().mockResolvedValue(createdPayout),
          findUnique: jest.fn().mockResolvedValue({ ...createdPayout, status: 'processing' }),
          update: jest.fn().mockResolvedValue({ ...createdPayout, status: 'processing' }),
        },
      };
      const cfgMap = { ...baseCfg, RAZORPAYX_KEY_ID: '', RAZORPAYX_KEY_SECRET: '', RAZORPAYX_ACCOUNT_NUMBER: '', RAZORPAYX_WEBHOOK_SECRET: '' };
      const payments = new PaymentsService({ get: (k: string) => cfgMap[k as keyof typeof cfgMap] } as any, prisma as any);
      const earnings = new EarningsService(prisma as any, payments);

      const req = await earnings.requestPayout('comp-1', 500, { method: 'bank', useDemoBalance: true });
      expect(req).toMatchObject({ isTestMode: true, dummyBalanceUsed: true, status: 'processing' });
      expect(prisma.earningsTransaction.create).not.toHaveBeenCalled();

      const approved = await earnings.approveTestPayout('comp-1', 'po_demo_1');
      expect(approved).toMatchObject({ isTestMode: true, awaitingWebhook: true, status: 'processing' });

      process.env.NODE_ENV = 'production';
      await expect(earnings.approveTestPayout('comp-1', 'po_demo_1')).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
