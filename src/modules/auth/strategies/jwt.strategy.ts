import { Injectable, Optional, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../common/redis/redis.service';

export interface JwtPayload {
  sub: string;         // companionId
  phone: string;
  accountStatus: string;
  sid?: string | null;
  tv?: number;
  iat?: number;
  exp?: number;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'companion-jwt') {
  constructor(
    private config: ConfigService,
    private prisma: PrismaService,
    @Optional() private redisService?: RedisService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.get<string>('JWT_SECRET'),
    });
  }

  async validate(payload: JwtPayload): Promise<JwtPayload> {
    if (payload.sid && this.redisService) {
      const revoked = await this.redisService.isSidRevoked(payload.sid);
      if (revoked) {
        throw new UnauthorizedException('Session has been logged out');
      }
    }

    const companion = await this.prisma.companion.findUnique({
      where: { id: payload.sub },
      select: { id: true, phone: true, accountStatus: true, deletedAt: true, tokenVersion: true },
    });
    if (!companion || companion.deletedAt) {
      throw new UnauthorizedException('Companion not found or deleted');
    }
    if (companion.accountStatus === 'deleted') {
      throw new UnauthorizedException('Account deleted');
    }
    if (companion.accountStatus === 'suspended') {
      throw new UnauthorizedException('Account suspended. Please contact support.');
    }
    if (companion.accountStatus === 'deactivated') {
      throw new UnauthorizedException('Account deactivated. Please contact support to reactivate.');
    }
    if (Number(payload.tv ?? 0) < Number((companion as any).tokenVersion ?? 0)) {
      throw new UnauthorizedException('Session has been invalidated. Please sign in again.');
    }
    if (payload.sid && this.prisma.refreshToken?.findUnique) {
      let dbError = false;
      const session = await this.prisma.refreshToken
        .findUnique({
          where: { sid: payload.sid },
          select: { isRevoked: true, expiresAt: true },
        })
        .catch(() => {
          dbError = true;
          return null;
        });
      if (dbError) {
        // Fail closed with 503 so transient DB blips never trigger a false logout (401)
        throw new ServiceUnavailableException('Unable to verify session right now. Please retry.');
      }
      if (!session || session.isRevoked || session.expiresAt < new Date()) {
        await this.redisService?.revokeSid(payload.sid, 1800).catch(() => {});
        throw new UnauthorizedException('Session has been logged out');
      }
    }
    return {
      sub: companion.id,
      phone: companion.phone,
      accountStatus: companion.accountStatus,
      sid: payload.sid || null,
      tv: Number((companion as any).tokenVersion ?? 0),
    };
  }
}
