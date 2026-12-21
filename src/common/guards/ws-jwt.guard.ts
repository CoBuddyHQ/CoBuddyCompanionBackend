import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { WsException } from '@nestjs/websockets';
import { Socket } from 'socket.io';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

@Injectable()
export class WsJwtGuard implements CanActivate {
  private readonly logger = new Logger(WsJwtGuard.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    try {
      const client: Socket = context.switchToWs().getClient<Socket>();
      const token = this.extractTokenFromHeader(client);

      if (!token) {
        throw new WsException('Unauthorized access');
      }

      const verified: any = await this.jwtService.verifyAsync(token, {
        secret: this.configService.get<string>('JWT_SECRET'),
      });

      if (!verified || typeof verified !== 'object' || typeof verified.sub !== 'string') {
        throw new WsException('Unauthorized access');
      }
      if (verified.sid && this.redisService && (await this.redisService.isSidRevoked(String(verified.sid)))) {
        throw new WsException('Session has been logged out');
      }
      const companion = await this.prisma.companion.findUnique({
        where: { id: verified.sub },
        select: { id: true, phone: true, accountStatus: true, deletedAt: true, tokenVersion: true },
      });
      if (
        !companion ||
        companion.deletedAt ||
        companion.accountStatus !== 'active' ||
        Number(verified.tv ?? 0) < Number((companion as any).tokenVersion ?? 0)
      ) {
        throw new WsException('Unauthorized access');
      }
      if (verified.sid && this.prisma.refreshToken?.findUnique) {
        const sess = await this.prisma.refreshToken
          .findUnique({ where: { sid: String(verified.sid) }, select: { isRevoked: true, expiresAt: true } })
          .catch(() => null);
        if (!sess || sess.isRevoked || sess.expiresAt < new Date()) {
          throw new WsException('Session has been logged out');
        }
      }
      client.data.companion = {
        sub: companion.id,
        phone: companion.phone,
        accountStatus: companion.accountStatus,
        sid: verified.sid || null,
      };
      return true;
    } catch {
      this.logger.warn('WebSocket authentication rejected.');
      throw new WsException('Unauthorized access');
    }
  }

  private extractTokenFromHeader(client: Socket): string | undefined {
    const authToken: unknown = client.handshake.auth?.token;
    const headerToken: unknown = client.handshake.headers?.authorization;
    const tokenStr = typeof authToken === 'string' ? authToken : headerToken;
    if (typeof tokenStr !== 'string' || !tokenStr.trim()) return undefined;

    const [type, token] = tokenStr.split(' ');
    return type === 'Bearer' ? token : tokenStr;
  }
}
