import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { EarningsService } from '../earnings/earnings.service';
import { PaymentsService } from './payments.service';

function services(config: Record<string, string>) {
  const prisma = {
    bookingRequest: { findUnique: jest.fn() },
    earningsTransaction: { updateMany: jest.fn() },
    $transaction: jest.fn(),
  };
  const payments = new PaymentsService({ get: (key: string) => config[key] } as any, prisma as any);
  return { payments, prisma, earnings: new EarningsService(prisma as any, payments) };
}

describe('provider availability', () => {
  const original = process.env.NODE_ENV;
  beforeEach(() => { process.env.NODE_ENV = 'production'; });
  afterEach(() => {
    if (original === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = original;
  });
  const configured = {
    RAZORPAY_KEY_ID: 'fixture', RAZORPAY_KEY_SECRET: 'fixture', RAZORPAY_WEBHOOK_SECRET: 'fixture',
  };

  it.each(['', ' ', 'YOUR_KEY', 'placeholder'])('fails closed with unavailable credentials (%s)', async (value) => {
    const { payments, prisma, earnings } = services({ ...configured, RAZORPAY_KEY_SECRET: value });
    await expect(payments.createOrder({} as any)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(payments.verifyPayment({} as any)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(payments.handleWebhook(Buffer.alloc(0), '')).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(payments.initiateCompanionPayout({} as any)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(earnings.requestPayout('owner', 100)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.bookingRequest.findUnique).not.toHaveBeenCalled();
    expect(prisma.earningsTransaction.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('requires the webhook secret even when the API keys are present', async () => {
    const { payments } = services({ ...configured, RAZORPAY_WEBHOOK_SECRET: '' });
    await expect(payments.createOrder({} as any)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('requires a payout account before ledger work', async () => {
    const { earnings, prisma } = services(configured);
    await expect(earnings.requestPayout('owner', 100)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('keeps signature verification when configured', async () => {
    const { payments } = services({ ...configured, RAZORPAY_ACCOUNT_NUMBER: 'fixture' });
    expect(() => payments.requirePayoutProvider()).not.toThrow();
    await expect(payments.handleWebhook(Buffer.from('{}'), 'invalid')).rejects.toBeInstanceOf(BadRequestException);
  });
});
