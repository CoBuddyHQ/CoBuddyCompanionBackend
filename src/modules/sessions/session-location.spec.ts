import { ConflictException } from '@nestjs/common';
import { SessionsService } from './sessions.service';

describe('Companion SessionsService live location telemetry', () => {
  const prevAdmin = process.env.ADMIN_API_URL;
  const prevSecret = process.env.INTERNAL_SERVICE_SECRET;

  beforeEach(() => {
    process.env.ADMIN_API_URL = 'https://admin.example.test';
    process.env.INTERNAL_SERVICE_SECRET = 'test-secret';
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (prevAdmin === undefined) delete process.env.ADMIN_API_URL;
    else process.env.ADMIN_API_URL = prevAdmin;
    if (prevSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
    else process.env.INTERNAL_SERVICE_SECRET = prevSecret;
  });

  it('rejects GPS updates when session is completed', async () => {
    const prisma: any = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ses-1',
          requestId: 'bk-1',
          status: 'completed',
        }),
      },
    };
    const service = new SessionsService(prisma, {} as any);
    await expect(
      service.updateLocation('comp-1', 'ses-1', { latitude: 12.97, longitude: 77.59 }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('forwards valid monotonic GPS pings to Admin and supports stopping', async () => {
    const prisma: any = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ses-1',
          requestId: 'bk-1',
          status: 'active',
        }),
      },
    };
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, accepted: true }),
    } as Response);

    const service = new SessionsService(prisma, {} as any);
    const res = await service.updateLocation('comp-1', 'ses-1', {
      latitude: 12.9716,
      longitude: 77.5946,
      accuracy: 9,
      timestamp: '2026-12-13T10:15:00.000Z',
      consentGranted: true,
    });
    expect(res).toMatchObject({ success: true, accepted: true, latitude: 12.9716, longitude: 77.5946 });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://admin.example.test/api/internal/sessions/location/sync',
      expect.objectContaining({ method: 'POST' }),
    );

    const stale = await service.updateLocation('comp-1', 'ses-1', {
      latitude: 12.9,
      longitude: 77.5,
      timestamp: '2026-12-13T10:10:00.000Z',
      consentGranted: true,
    });
    expect(stale).toMatchObject({ success: true, accepted: false, reason: 'stale_or_out_of_order_ping' });

    const stopped = await service.stopLocationSharing('comp-1', 'ses-1');
    expect(stopped).toMatchObject({ success: true, stopped: true, adminSynced: true });
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://admin.example.test/api/internal/sessions/location/stop',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});
