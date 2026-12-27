import { WsException } from '@nestjs/websockets';
import { SessionGateway } from './session.gateway';

describe('SessionGateway live-location and chat delivery', () => {
  it('broadcasts validated companion location updates to the authorized session room', async () => {
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({ id: 'sess-1', status: 'active' }),
      },
    };
    const sessionsService = {
      sendChatMessage: jest.fn().mockResolvedValue({ id: 'msg-1', text: 'On my way' }),
    };
    const gateway = new SessionGateway(prisma as any, sessionsService as any);
    const roomEmit = jest.fn();
    gateway.server = { to: jest.fn().mockReturnValue({ emit: roomEmit }) } as any;

    const toEmit = jest.fn();
    const client: any = {
      id: 'sock-comp-1',
      data: { companion: { sub: 'comp-1', phone: '+919999999992', accountStatus: 'active' } },
      rooms: new Set(['sock-comp-1', 'session_sess-1']),
      join: jest.fn(),
      to: jest.fn().mockReturnValue({ emit: toEmit }),
    };

    const locRes = await gateway.handleLocationUpdate(client, {
      sessionId: 'sess-1',
      lat: 19.076,
      lng: 72.8777,
      heading: 90,
      consentGranted: true,
    });
    expect(locRes).toEqual({ success: true });
    expect(client.to).toHaveBeenCalledWith('session_sess-1');
    expect(toEmit).toHaveBeenCalledWith(
      'companion_location_updated',
      expect.objectContaining({
        companionId: 'comp-1',
        lat: 19.076,
        lng: 72.8777,
        heading: 90,
      }),
    );

    const msgRes = await gateway.handleMessage(client, {
      sessionId: 'sess-1',
      text: 'On my way',
    });
    expect(msgRes).toEqual({ success: true, message: { id: 'msg-1', text: 'On my way' } });
    expect(roomEmit).toHaveBeenCalledWith('receive_message', { id: 'msg-1', text: 'On my way' });
  });

  it('rejects out-of-range coordinates or unauthorized session rooms', async () => {
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({ id: 'sess-1', status: 'active' }),
      },
    };
    const gateway = new SessionGateway(prisma as any, {} as any);
    const client: any = {
      id: 'sock-comp-2',
      data: { companion: { sub: 'comp-1', phone: '+919999999992', accountStatus: 'active' } },
      rooms: new Set(['sock-comp-2']),
    };

    await expect(
      gateway.handleLocationUpdate(client, { sessionId: 'sess-1', lat: 19.0, lng: 72.8, consentGranted: true }),
    ).rejects.toBeInstanceOf(WsException);

    client.rooms.add('session_sess-1');
    await expect(
      gateway.handleLocationUpdate(client, { sessionId: 'sess-1', lat: 120, lng: 72.8, consentGranted: true }),
    ).rejects.toBeInstanceOf(WsException);
  });
});
