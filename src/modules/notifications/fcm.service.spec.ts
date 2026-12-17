import { FcmService, resolveCompanionChannelId, stringifyFcmData } from './fcm.service';

describe('FcmService without provider configuration', () => {
  let service: FcmService;

  beforeEach(() => {
    service = new FcmService();
    (service as unknown as { initialized: boolean }).initialized = false;
    (service as unknown as { firebaseAdmin: null }).firebaseAdmin = null;
  });

  it('does not report a single push as delivered when Firebase is unavailable', async () => {
    await expect(
      service.sendToToken('test-token', {
        title: 'Test',
        body: 'Test message',
      }),
    ).resolves.toBe(false);
  });

  it('reports all attempted batch pushes as failed when Firebase is unavailable', async () => {
    await expect(
      service.sendToMultiple(['token-a', 'token-b'], {
        title: 'Test',
        body: 'Test message',
      }),
    ).resolves.toEqual({ successCount: 0, failureCount: 2 });
  });

  it('maps categories to high-importance Android notification channels', () => {
    expect(resolveCompanionChannelId('booking')).toBe('cobuddy_bookings');
    expect(resolveCompanionChannelId('request')).toBe('cobuddy_bookings');
    expect(resolveCompanionChannelId('chat')).toBe('cobuddy_chat');
    expect(resolveCompanionChannelId('session')).toBe('cobuddy_sessions');
    expect(resolveCompanionChannelId('safety')).toBe('cobuddy_safety');
    expect(resolveCompanionChannelId('payout')).toBe('cobuddy_payouts');
    expect(resolveCompanionChannelId('kyc_approved')).toBe('cobuddy_kyc');
    expect(resolveCompanionChannelId('general')).toBe('cobuddy_notifications');
  });

  it('stringifies FCM data values safely and skips null/undefined', () => {
    expect(
      stringifyFcmData({
        route: 'CPN_082_NewBookingRequestDetail',
        amount: 1200,
        params: { requestId: 'req_1' },
        empty: undefined,
        nil: null,
      }),
    ).toEqual({
      route: 'CPN_082_NewBookingRequestDetail',
      amount: '1200',
      params: '{"requestId":"req_1"}',
    });
  });

  it('prunes unregistered tokens reported by Firebase', async () => {
    const deleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = { pushToken: { deleteMany } };
    const svc = new FcmService(prisma as any);
    const sendEach = jest.fn().mockResolvedValue({
      successCount: 1,
      failureCount: 1,
      responses: [
        { success: true },
        { success: false, error: { code: 'messaging/registration-token-not-registered' } },
      ],
    });
    (svc as any).initialized = true;
    (svc as any).firebaseAdmin = { messaging: () => ({ sendEach }) };

    const result = await svc.sendToMultiple(['tok_ok', 'tok_stale'], {
      title: 'New Booking Request',
      body: 'A customer requested a booking',
      category: 'booking',
    });

    expect(result).toEqual({ successCount: 1, failureCount: 1 });
    expect(sendEach).toHaveBeenCalledTimes(1);
    expect(sendEach.mock.calls[0][0][0].android.notification.channelId).toBe('cobuddy_bookings');
    expect(deleteMany).toHaveBeenCalledWith({ where: { token: { in: ['tok_stale'] } } });
  });
});
