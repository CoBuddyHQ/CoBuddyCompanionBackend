import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  ConnectedSocket,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { parseCorsOrigin } from '../../config/redis';
import { FcmService } from './fcm.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService, SessionRevocationEvent } from '../../common/redis/redis.service';

@WebSocketGateway({
  cors: {
    origin: parseCorsOrigin(process.env.CORS_ORIGIN, process.env.NODE_ENV === 'production'),
    credentials: true,
  },
})
export class NotificationsGateway
  implements OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit, OnModuleDestroy
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(NotificationsGateway.name);
  private connectedCompanions = new Map<string, Set<string>>();
  private unsubscribeRevocation: (() => void) | null = null;

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    @Optional() private readonly fcmService?: FcmService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  afterInit() {
    if (this.redisService && !this.unsubscribeRevocation) {
      this.unsubscribeRevocation = this.redisService.onSessionRevoked((event) => {
        this.forceDisconnectRevokedSession(event);
      });
    }
  }

  onModuleDestroy() {
    this.unsubscribeRevocation?.();
    this.unsubscribeRevocation = null;
  }

  forceDisconnectRevokedSession(event: SessionRevocationEvent) {
    if (!this.server) return;
    const room =
      event.sid && !event.all ? `sid_${event.sid}` : `companion_${event.companionId}`;
    this.server.to(room).emit('session_revoked', {
      reason: event.reason || 'session_revoked',
      sid: event.sid || null,
      all: Boolean(event.all),
    });
    if (typeof (this.server.in(room) as any)?.disconnectSockets === 'function') {
      (this.server.in(room) as any).disconnectSockets(true);
    }
  }

  async handleConnection(client: Socket) {
    try {
      const tokenStr = client.handshake.auth?.token || client.handshake.headers?.authorization;
      if (!tokenStr) {
        throw new Error('No token provided');
      }
      const [type, token] = tokenStr.split(' ');
      const actualToken = type === 'Bearer' ? token : tokenStr;

      const payload: any = await this.jwtService.verifyAsync(actualToken, {
        secret: this.configService.get<string>('JWT_SECRET'),
      });

      const companionId = payload.sub;
      const sid = payload.sid ? String(payload.sid) : null;

      if (sid && this.redisService && (await this.redisService.isSidRevoked(sid))) {
        client.emit('session_revoked', { reason: 'session_revoked', sid, all: false });
        client.disconnect();
        return;
      }
      if (this.prisma?.companion?.findUnique) {
        let companionDbError = false;
        const companion = await this.prisma.companion
          .findUnique({
            where: { id: companionId },
            select: { accountStatus: true, deletedAt: true, tokenVersion: true },
          })
          .catch(() => {
            companionDbError = true;
            return null;
          });
        if (companionDbError) {
          client.disconnect();
          return;
        }
        if (!companion || companion.deletedAt || companion.accountStatus !== 'active') {
          client.emit('session_revoked', { reason: 'account_inactive', sid, all: true });
          client.disconnect();
          return;
        }
        if (Number(payload.tv ?? 0) < Number((companion as any).tokenVersion ?? 0)) {
          client.emit('session_revoked', { reason: 'logout_all', sid, all: true });
          client.disconnect();
          return;
        }
      }
      if (sid && this.prisma?.refreshToken?.findUnique) {
        let sessionDbError = false;
        const sess = await this.prisma.refreshToken
          .findUnique({ where: { sid }, select: { isRevoked: true, expiresAt: true } })
          .catch(() => {
            sessionDbError = true;
            return null;
          });
        if (sessionDbError) {
          // Disconnect without emitting session_revoked so transient DB errors don't log users out
          client.disconnect();
          return;
        }
        if (!sess || sess.isRevoked || sess.expiresAt < new Date()) {
          client.emit('session_revoked', { reason: 'session_revoked', sid, all: false });
          client.disconnect();
          return;
        }
      }

      client.data.companionId = companionId;
      client.data.sid = sid;
      if (typeof client.join === 'function') {
        await client.join(`companion_${companionId}`);
        if (sid) await client.join(`sid_${sid}`);
      }

      if (!this.connectedCompanions.has(companionId)) {
        this.connectedCompanions.set(companionId, new Set());
      }
      this.connectedCompanions.get(companionId)!.add(client.id);

      this.logger.log(`Client connected: ${client.id} (Companion: ${companionId})`);
    } catch {
      this.logger.warn(`Unauthorized connection attempt: ${client.id}`);
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket) {
    const companionId = client.data.companionId;
    if (companionId && this.connectedCompanions.has(companionId)) {
      this.connectedCompanions.get(companionId)!.delete(client.id);
      if (this.connectedCompanions.get(companionId)!.size === 0) {
        this.connectedCompanions.delete(companionId);
      }
    }
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  @SubscribeMessage('ping')
  handlePing(@ConnectedSocket() client: Socket) {
    client.emit('pong', { timestamp: new Date().toISOString() });
  }

  emitNewBookingRequest(companionId: string, requestData: any) {
    if (this.server && companionId) {
      this.server.to(`companion_${companionId}`).emit('new_booking_request', requestData);
    }
  }

  emitNotification(companionId: string, notificationData: any) {
    if (this.server && companionId) {
      this.server.to(`companion_${companionId}`).emit('notification', notificationData);
    }
    if (!notificationData?.silent && this.fcmService && notificationData?.title) {
      const category = String(notificationData.category || notificationData.type || 'system');
      const rawData =
        typeof notificationData.data === 'string'
          ? (() => {
              try {
                return JSON.parse(notificationData.data);
              } catch {
                return {};
              }
            })()
          : notificationData.data || {};
      void this.fcmService
        .sendToCompanion(companionId, {
          title: String(notificationData.title),
          body: String(notificationData.body || ''),
          category,
          data: {
            ...rawData,
            notificationId: notificationData.notificationId || notificationData.id || '',
            type: String(notificationData.type || category),
            category,
            route: notificationData.actionRoute || rawData.route || '',
            params: notificationData.actionParams || rawData.params || undefined,
          },
        })
        .catch(() => undefined);
    }
  }

  emitSessionUpdated(
    companionId: string,
    session: {
      sessionId: string;
      requestId?: string;
      status: string;
      endsAt?: string | null;
      scheduledEnd?: string | null;
      durationMinutes?: number;
      extensionMinutes?: number;
      estimatedTotal?: number;
      serverTime?: string;
      version?: number;
      extensionId?: string;
    },
  ) {
    if (this.server && companionId) {
      this.server.to(`companion_${companionId}`).emit('session_updated', {
        ...session,
        serverTime: session.serverTime || new Date().toISOString(),
      });
    }
  }

  emitSessionExtensionEvent(
    companionId: string,
    event: 'session:extension_requested' | 'session:extension_updated',
    payload: Record<string, any>,
  ) {
    if (this.server && companionId) {
      this.server.to(`companion_${companionId}`).emit(event, {
        ...payload,
        serverTime: payload.serverTime || new Date().toISOString(),
      });
    }
  }

  emitBookingUpdated(companionId: string, bookingData?: any) {
    if (this.server && companionId) {
      this.server.to(`companion_${companionId}`).emit('booking_updated', bookingData || {});
    }
  }

  emitChatEvent(companionId: string, event: string, payload: any) {
    if (this.server && companionId) {
      this.server.to(`companion_${companionId}`).emit(event, payload);
    }
  }

  emitCallSignal(companionId: string, signal: any) {
    if (this.server && companionId) {
      this.server.to(`companion_${companionId}`).emit('call_signal', signal);
      if (signal?.event === 'call_initiate') {
        this.server.to(`companion_${companionId}`).emit('incoming_call', signal);
      }
    }
  }
}
