import { NotificationsService } from './notifications.service';

describe('NotificationsService.registerPushToken regression', () => {
  it('derives deterministic deviceId when client omits it so Prisma upsert does not crash', async () => {
    const upsert = jest.fn().mockResolvedValue({});
    const service = new NotificationsService({ pushToken: { upsert } } as any);

    await service.registerPushToken('comp-1', 'fcm-token-abc', undefined, 'android');

    const call = upsert.mock.calls[0][0];
    expect(call.where.companionId_deviceId.deviceId).toMatch(/^dev-[a-f0-9]{16}$/);
    expect(call.create.deviceId).toBe(call.where.companionId_deviceId.deviceId);
    expect(call.create.token).toBe('fcm-token-abc');
  });
});
