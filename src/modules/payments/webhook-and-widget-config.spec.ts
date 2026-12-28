import { createHmac } from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { AuthService } from '../auth/auth.service';
import * as msg91Widget from '../auth/msg91-widget';

describe('env/config audit regressions (Companion BE)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('rejects malformed webhook JSON with BadRequestException after valid HMAC', async () => {
    const webhookSecret = 'unit-test-webhook-secret';
    const config: any = {
      get: (k: string) =>
        ({
          RAZORPAY_KEY_ID: 'rzp_test_unit',
          RAZORPAY_KEY_SECRET: 'unit-test-secret',
          RAZORPAY_WEBHOOK_SECRET: webhookSecret,
          NODE_ENV: 'test',
        })[k],
    };
    const prisma: any = {};
    const service = new PaymentsService(config, prisma);
    const rawBody = Buffer.from('{bad-json', 'utf8');
    const sig = createHmac('sha256', webhookSecret).update(rawBody).digest('hex');

    await expect(service.handleWebhook(rawBody, sig)).rejects.toThrow(BadRequestException);
  });

  it('verifyWidgetOtp falls back to MSG91_AUTH_KEY when MSG91_AUTHKEY is unset', async () => {
    const spy = jest
      .spyOn(msg91Widget, 'verifyMsg91WidgetPhone')
      .mockResolvedValue(undefined as any);
    const config: any = {
      get: (k: string) =>
        ({
          MSG91_WIDGET_ENABLED: 'true',
          MSG91_AUTH_KEY: 'unit-test-key',
        })[k],
    };
    const service = new AuthService({} as any, {} as any, config);
    jest
      .spyOn(service as any, 'completeVerifiedPhoneLogin')
      .mockResolvedValue({ ok: true });

    const res = await service.verifyWidgetOtp({
      phone: '9999900001',
      accessToken: 'unit-test-token',
    } as any);

    expect(spy).toHaveBeenCalledWith('9999900001', 'unit-test-token', 'unit-test-key');
    expect(res).toEqual({ ok: true });
  });
});
