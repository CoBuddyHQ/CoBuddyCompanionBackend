import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
  WsException,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { UseGuards, Logger, Inject, forwardRef } from '@nestjs/common';
import { WsJwtGuard } from '../../common/guards/ws-jwt.guard';
import { PrismaService } from '../../prisma/prisma.service';
import { getCompanionSocketIdentity } from '../../common/types/companion-socket';
import { SessionsService } from './sessions.service';
import { parseCorsOrigin } from '../../config/redis';

@WebSocketGateway({
  namespace: '/sessions',
  cors: {
    origin: parseCorsOrigin(process.env.CORS_ORIGIN, process.env.NODE_ENV === 'production'),
    credentials: true,
  },
})
@UseGuards(WsJwtGuard)
export class SessionGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(SessionGateway.name);
  private readonly connectedClients = new Map<string, Socket>();

  constructor(
    private prisma: PrismaService,
    @Inject(forwardRef(() => SessionsService))
    private sessionsService: SessionsService,
  ) {}

  emitToSession(sessionId: string, event: string, payload: any) {
    if (this.server) {
      this.server.to(`session_${sessionId}`).emit(event, payload);
    }
  }

  handleConnection(client: Socket) {
    this.logger.log(`Client connected to SessionGateway: ${client.id}`);
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Client disconnected from SessionGateway: ${client.id}`);
    this.connectedClients.delete(client.id);
  }

  @SubscribeMessage('join_session')
  async handleJoinSession(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { sessionId: string },
  ) {
    const companion = getCompanionSocketIdentity(client);
    if (
      !companion ||
      typeof payload?.sessionId !== 'string' ||
      !payload.sessionId.trim() ||
      payload.sessionId.length > 100
    ) {
      throw new WsException('Unauthorized');
    }

    // Verify session ownership
    const session = await this.prisma.session.findFirst({
      where: { id: payload.sessionId, companionId: companion.sub },
    });
    if (!session) {
      this.logger.warn(
        `Unauthorized join attempt for session ${payload.sessionId} by companion ${companion.sub}`,
      );
      throw new WsException(
        'Unauthorized: session not found or does not belong to you',
      );
    }

    const room = `session_${payload.sessionId}`;
    client.join(room);
    this.connectedClients.set(client.id, client);

    this.logger.log(`Companion ${companion.sub} joined room: ${room}`);
    this.server
      .to(room)
      .emit('companion_joined', { companionId: companion.sub });

    return { event: 'joined', room };
  }

  @SubscribeMessage('send_message')
  async handleMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      sessionId: string;
      text?: string;
      attachmentUrl?: string;
      attachmentType?: string;
      clientMessageId?: string;
    },
  ) {
    const companion = await this.assertSessionMember(
      client,
      payload?.sessionId,
    );
    const trimmedText = typeof payload?.text === 'string' ? payload.text.trim() : '';
    const trimmedUrl = typeof payload?.attachmentUrl === 'string' ? payload.attachmentUrl.trim() : undefined;
    if (
      (!trimmedText && !trimmedUrl) ||
      trimmedText.length > 5000 ||
      (trimmedUrl &&
        !trimmedUrl.startsWith('https://') &&
        !trimmedUrl.startsWith('http://') &&
        !trimmedUrl.startsWith('/uploads/') &&
        !trimmedUrl.startsWith('/api/v1/uploads/'))
    ) {
      throw new WsException('Invalid session message');
    }
    const room = `session_${payload.sessionId}`;

    const sendArg =
      trimmedUrl || payload?.clientMessageId || payload?.attachmentType
        ? {
            text: trimmedText || '[Attachment]',
            attachmentUrl: trimmedUrl,
            attachmentType: payload?.attachmentType,
            clientMessageId: payload?.clientMessageId,
          }
        : trimmedText;

    const message = await (this.sessionsService.sendChatMessage as any)(
      companion.sub,
      payload.sessionId,
      sendArg,
      { skipGatewayEmit: true },
    );

    this.server.to(room).emit('receive_message', message);
    return { success: true, message };
  }

  private readonly lastLocationEmitMs = new Map<string, number>();
  private readonly lastLocationPingTs = new Map<string, number>();
  private readonly locationThrottleMs = 2_000;

  @SubscribeMessage('update_location')
  async handleLocationUpdate(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      sessionId: string;
      lat: number;
      lng: number;
      heading?: number;
      accuracy?: number;
      timestamp?: string;
      consentGranted?: boolean;
    },
  ) {
    const companion = await this.assertSessionMember(
      client,
      payload?.sessionId,
    );
    if (payload.consentGranted !== true) {
      this.lastLocationEmitMs.delete(payload.sessionId);
      this.lastLocationPingTs.delete(payload.sessionId);
      client.to(`session_${payload.sessionId}`).emit('companion_location_stopped', {
        sessionId: payload.sessionId,
        reason: 'consent_revoked',
      });
      return { success: true, stopped: true };
    }
    const compSettings = await this.prisma.companionSettings?.findUnique?.({
      where: { companionId: companion.sub },
      select: { locationTracking: true },
    });
    if (compSettings && compSettings.locationTracking === false) {
      this.lastLocationEmitMs.delete(payload.sessionId);
      this.lastLocationPingTs.delete(payload.sessionId);
      client.to(`session_${payload.sessionId}`).emit('companion_location_stopped', {
        sessionId: payload.sessionId,
        reason: 'consent_revoked',
      });
      return { success: true, stopped: true };
    }
    if (
      !Number.isFinite(payload.lat) ||
      payload.lat < -90 ||
      payload.lat > 90 ||
      !Number.isFinite(payload.lng) ||
      payload.lng < -180 ||
      payload.lng > 180 ||
      (payload.heading !== undefined &&
        (!Number.isFinite(payload.heading) ||
          payload.heading < 0 ||
          payload.heading >= 360)) ||
      (payload.accuracy !== undefined &&
        (!Number.isFinite(payload.accuracy) ||
          payload.accuracy < 0 ||
          payload.accuracy > 5000))
    )
      throw new WsException('Invalid location update');

    const nowMs = Date.now();
    const lastEmit = this.lastLocationEmitMs.get(payload.sessionId) ?? 0;
    if (nowMs - lastEmit < this.locationThrottleMs) {
      return { success: true, throttled: true };
    }
    const pingDate = payload.timestamp ? new Date(payload.timestamp) : new Date(nowMs);
    if (!Number.isFinite(pingDate.getTime())) {
      throw new WsException('Invalid location timestamp');
    }
    const prevPing = this.lastLocationPingTs.get(payload.sessionId) ?? 0;
    if (pingDate.getTime() <= prevPing) {
      return { success: true, accepted: false, reason: 'stale_or_out_of_order_ping' };
    }
    if (this.lastLocationEmitMs.size > 5000) {
      const oldestEmit = this.lastLocationEmitMs.keys().next().value;
      if (oldestEmit) this.lastLocationEmitMs.delete(oldestEmit);
    }
    if (this.lastLocationPingTs.size > 5000) {
      const oldestPing = this.lastLocationPingTs.keys().next().value;
      if (oldestPing) this.lastLocationPingTs.delete(oldestPing);
    }
    this.lastLocationEmitMs.set(payload.sessionId, nowMs);
    this.lastLocationPingTs.set(payload.sessionId, pingDate.getTime());

    const room = `session_${payload.sessionId}`;
    const locationUpdate = {
      companionId: companion.sub,
      lat: payload.lat,
      lng: payload.lng,
      heading: payload.heading,
      accuracy: payload.accuracy ?? null,
      timestamp: pingDate.toISOString(),
    };

    client.to(room).emit('companion_location_updated', locationUpdate);

    // Best-effort S2S relay to Customer booking-scoped room (zero Google API calls on GPS ticks)
    const customerApiUrl = (process.env.CUSTOMER_API_URL || '').replace(/\/+$/, '');
    const internalKey = process.env.INTERNAL_SERVICE_SECRET;
    if (customerApiUrl && internalKey) {
      const sessionRow = await this.prisma.session.findUnique?.({
        where: { id: payload.sessionId },
        select: { requestId: true },
      });
      const bookingId = sessionRow?.requestId || payload.sessionId;
      void fetch(`${customerApiUrl}/api/v1/internal/chat/location-relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-service-key': internalKey },
        body: JSON.stringify({
          bookingId,
          userType: 'COMPANION',
          latitude: payload.lat,
          longitude: payload.lng,
          accuracy: payload.accuracy ?? null,
          heading: payload.heading ?? null,
          timestamp: pingDate.toISOString(),
        }),
        signal: AbortSignal.timeout(4000),
      }).catch(() => {});
    }
    return { success: true };
  }

  @SubscribeMessage('typing')
  async handleTyping(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { sessionId: string; isTyping: boolean },
  ) {
    const companion = await this.assertSessionMember(
      client,
      payload?.sessionId,
    );
    if (typeof payload.isTyping !== 'boolean')
      throw new WsException('Invalid typing update');
    const room = `session_${payload.sessionId}`;

    client.to(room).emit('typing', {
      isTyping: payload.isTyping,
      userId: companion.sub,
    });

    return { success: true };
  }

  private async assertSessionMember(client: Socket, sessionId?: string) {
    const companion = getCompanionSocketIdentity(client);
    if (
      !companion ||
      typeof sessionId !== 'string' ||
      !sessionId.trim() ||
      sessionId.length > 100
    ) {
      throw new WsException('Unauthorized');
    }
    const room = `session_${sessionId}`;
    if (!client.rooms.has(room)) throw new WsException('Unauthorized');
    const session = await this.prisma.session.findFirst({
      where: { id: sessionId, companionId: companion.sub },
      select: { id: true, status: true },
    });
    if (
      !session ||
      ['completed', 'cancelled', 'no_show'].includes(session.status)
    ) {
      throw new WsException('Unauthorized');
    }
    return companion;
  }
}
