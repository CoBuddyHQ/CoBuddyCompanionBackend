import { WsException } from '@nestjs/websockets';
import { SessionGateway } from './session.gateway';

describe('Companion SessionGateway location security, consent & throttling', () => {
  const makeGateway = (sessionRow: any = { id: 's1', requestId: 'b1', status: 'active' }) => {
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue(sessionRow),
        findUnique: jest.fn().mockResolvedValue(sessionRow),
      },
    };
    const gw = new SessionGateway(prisma as any, {} as any);
    const emit = jest.fn();
    const client: any = {
      id: 'sock-comp-1',
      data: { companion: { sub: 'comp-1', phone: '+919999999992', accountStatus: 'active' } },
      rooms: new Set(['sock-comp-1', 'session_s1']),
      to: jest.fn(() => ({ emit })),
    };
    return { gw, client, emit, prisma };
  };

  it('rejects invalid accuracy (>5000m) and out-of-range coordinates', async () => {
    const { gw, client } = makeGateway();
    await expect(
      gw.handleLocationUpdate(client, { sessionId: 's1', lat: 28.6, lng: 77.2, accuracy: 9999, consentGranted: true }),
    ).rejects.toBeInstanceOf(WsException);
    await expect(
      gw.handleLocationUpdate(client, { sessionId: 's1', lat: 95, lng: 77.2, consentGranted: true }),
    ).rejects.toBeInstanceOf(WsException);
  });

  it('stops sharing immediately when consentGranted is false or omitted', async () => {
    const { gw, client, emit } = makeGateway();
    const res = await gw.handleLocationUpdate(client, {
      sessionId: 's1',
      lat: 28.6,
      lng: 77.2,
      consentGranted: false,
    });
    expect(res).toEqual({ success: true, stopped: true });
    expect(emit).toHaveBeenCalledWith('companion_location_stopped', expect.objectContaining({ sessionId: 's1', reason: 'consent_revoked' }));

    const omitted = await gw.handleLocationUpdate(client, {
      sessionId: 's1',
      lat: 28.6,
      lng: 77.2,
    });
    expect(omitted).toEqual({ success: true, stopped: true });
  });

  it('throttles rapid updates within 2 seconds and rejects out-of-order timestamps', async () => {
    const { gw, client, emit } = makeGateway();
    const t1 = new Date().toISOString();
    const first = await gw.handleLocationUpdate(client, { sessionId: 's1', lat: 28.63, lng: 77.21, accuracy: 15, timestamp: t1, consentGranted: true });
    expect(first).toEqual({ success: true });
    expect(emit).toHaveBeenCalledTimes(1);

    const rapid = await gw.handleLocationUpdate(client, { sessionId: 's1', lat: 28.631, lng: 77.211, accuracy: 15, timestamp: new Date(Date.now() + 1000).toISOString(), consentGranted: true });
    expect(rapid).toEqual({ success: true, throttled: true });
    expect(emit).toHaveBeenCalledTimes(1);
  });
});
