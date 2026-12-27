import { ConflictException } from '@nestjs/common';
import { SessionsService } from './sessions.service';

describe('P1 #09: Separate Admin/Customer GPS delivery state & block revoked/terminated retries', () => {
  const prevAdmin = process.env.ADMIN_API_URL;
  const prevCust = process.env.CUSTOMER_API_URL;
  const prevSecret = process.env.INTERNAL_SERVICE_SECRET;

  beforeEach(() => {
    process.env.ADMIN_API_URL = 'https://admin.example.test';
    process.env.CUSTOMER_API_URL = 'https://customer.example.test';
    process.env.INTERNAL_SERVICE_SECRET = 'test-s2s';
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (prevAdmin === undefined) delete process.env.ADMIN_API_URL;
    else process.env.ADMIN_API_URL = prevAdmin;
    if (prevCust === undefined) delete process.env.CUSTOMER_API_URL;
    else process.env.CUSTOMER_API_URL = prevCust;
    if (prevSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
    else process.env.INTERNAL_SERVICE_SECRET = prevSecret;
  });

  function makeService(status = 'active') {
    const prisma: any = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'sess-p09',
          requestId: 'bk-p09',
          companionId: 'comp-1',
          status,
        }),
      },
    };
    return { service: new SessionsService(prisma, {} as any), prisma };
  }

  it('reports accepted=false with adminAcceptedAt set and customerDeliveredAt=null when Admin 200 and Customer 503', async () => {
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      if (String(url).includes('admin.example.test')) return { ok: true, status: 200 } as Response;
      return { ok: false, status: 503 } as Response;
    });
    const { service } = makeService('active');
    const res: any = await service.updateLocation('comp-1', 'sess-p09', {
      latitude: 23.2599,
      longitude: 77.4126,
      accuracy: 8,
      timestamp: '2026-12-27T11:00:00.000Z',
      consentGranted: true,
    });
    expect(res.accepted).toBe(false);
    expect(res.adminAccepted).toBe(true);
    expect(typeof res.adminAcceptedAt).toBe('string');
    expect(res.customerDelivered).toBe(false);
    expect(res.customerDeliveredAt).toBeNull();
    expect(res.deliveryStatus).toBe('admin_only_customer_pending');
  });

  it('retains only the latest valid ping for reconnect and ignores stale replayed pings', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200 } as Response);
    const { service } = makeService('active');

    const first: any = await service.updateLocation('comp-1', 'sess-p09', {
      latitude: 23.26,
      longitude: 77.41,
      timestamp: '2026-12-27T11:05:00.000Z',
      consentGranted: true,
    });
    expect(first.accepted).toBe(true);
    expect(typeof first.customerDeliveredAt).toBe('string');

    const stale: any = await service.updateLocation('comp-1', 'sess-p09', {
      latitude: 23.20,
      longitude: 77.30,
      timestamp: '2026-12-27T11:02:00.000Z',
      consentGranted: true,
    });
    expect(stale.accepted).toBe(false);
    expect(stale.reason).toBe('stale_or_out_of_order_ping');
    expect(service.getLatestValidPing('sess-p09')).toMatchObject({
      latitude: 23.26,
      longitude: 77.41,
      timestamp: '2026-12-27T11:05:00.000Z',
    });
  });

  it('strictly blocks retry pings after consent is revoked', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200 } as Response);
    const { service } = makeService('active');

    await service.updateLocation('comp-1', 'sess-p09', {
      latitude: 23.26,
      longitude: 77.41,
      timestamp: '2026-12-27T11:00:00.000Z',
      consentGranted: true,
    });
    await service.updateLocation('comp-1', 'sess-p09', {
      latitude: 23.26,
      longitude: 77.41,
      timestamp: '2026-12-27T11:01:00.000Z',
      consentGranted: false,
    });
    expect(service.getLatestValidPing('sess-p09')).toBeNull();
    const callsAfterRevoke = fetchSpy.mock.calls.length;

    await expect(
      service.updateLocation('comp-1', 'sess-p09', {
        latitude: 23.27,
        longitude: 77.42,
        timestamp: '2026-12-27T11:02:00.000Z',
        consentGranted: true,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(fetchSpy).toHaveBeenCalledTimes(callsAfterRevoke);
  });

  it('blocks pings and clears cached latest ping after session terminates', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200 } as Response);
    const { service, prisma } = makeService('active');

    await service.updateLocation('comp-1', 'sess-p09', {
      latitude: 23.26,
      longitude: 77.41,
      timestamp: '2026-12-27T11:00:00.000Z',
      consentGranted: true,
    });
    prisma.session.findFirst.mockResolvedValue({
      id: 'sess-p09',
      requestId: 'bk-p09',
      companionId: 'comp-1',
      status: 'completed',
    });
    const beforeEnded = fetchSpy.mock.calls.length;

    await expect(
      service.updateLocation('comp-1', 'sess-p09', {
        latitude: 23.27,
        longitude: 77.42,
        timestamp: '2026-12-27T11:05:00.000Z',
        consentGranted: true,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(service.getLatestValidPing('sess-p09')).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(beforeEnded);
  });
});
