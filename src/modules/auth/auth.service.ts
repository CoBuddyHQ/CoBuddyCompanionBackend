import {
  Injectable,
  BadRequestException,
  UnauthorizedException,
  ForbiddenException,
  ConflictException,
  ServiceUnavailableException,
  Logger,
  Optional,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { createScopedAppealToken } from '../../common/utils/appeal-token.util';
import { QA_TEST_OTP, isReservedTestOtp, isTestOtpAllowed, isTestPhoneAllowlisted } from '../../common/utils/otp-test.util';
import { extractCountryCode, isWeakPin } from '../../common/utils/field-validation.util';
import * as bcrypt from 'bcrypt';
import { randomInt, randomUUID } from 'node:crypto';
import { sendMsg91Otp } from './msg91-otp';
import { verifyMsg91WidgetPhone } from './msg91-widget';
import {
  SendOtpDto,
  VerifyOtpDto,
  VerifyWidgetOtpDto,
  SetPinDto,
  VerifyPinDto,
  RefreshTokenDto,
  BiometricEnrollDto,
} from './dto/auth.dto';
import { JwtPayload } from './strategies/jwt.strategy';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private config: ConfigService,
    @Optional() private redisService?: RedisService,
  ) {}

  // ── POST /auth/companion/otp/send ─────────────────────────────────────────

  async sendOtp(dto: SendOtpDto) {
    const isAllowlisted = isTestPhoneAllowlisted(dto.phone);
    const configuredExpiry = Number(this.config.get('OTP_EXPIRES_IN_MINUTES') || 10);
    const expiresIn =
      Number.isInteger(configuredExpiry) && configuredExpiry >= 1 && configuredExpiry <= 15
        ? configuredExpiry
        : 10;

    let otp: string;
    if (isAllowlisted) {
      otp = QA_TEST_OTP;
    } else {
      do {
        otp = String(randomInt(100000, 1000000));
      } while (isReservedTestOtp(otp));

      await sendMsg91Otp(dto.phone, otp, expiresIn, {
        authKey:
          this.config.get<string>('MSG91_AUTH_KEY') ||
          this.config.get<string>('MSG91_AUTHKEY'),
        templateId:
          this.config.get<string>('MSG91_OTP_TEMPLATE_ID') ||
          this.config.get<string>('MSG91_TEMPLATE_ID'),
      });
    }

    // Invalidate old OTPs and create fresh hash concurrently after computing hash
    const [otpHash] = await Promise.all([
      bcrypt.hash(otp, 8),
      this.prisma.oTPSession.deleteMany({ where: { phone: dto.phone } }),
    ]);

    await this.prisma.oTPSession.create({
      data: {
        phone: dto.phone,
        otp: otpHash,
        expiresAt: new Date(Date.now() + expiresIn * 60 * 1000),
      },
    });

    const maskedPhone = dto.phone.length > 4 ? `****${dto.phone.slice(-4)}` : '****';
    this.logger.log(`OTP generated for ${maskedPhone}`);

    return {
      message: isAllowlisted ? 'QA test OTP prepared; no SMS was sent.' : 'OTP sent by SMS.',
      expiresInMinutes: expiresIn,
    };
  }

  // ── POST /auth/companion/otp/verify ──────────────────────────────────────

  async verifyOtp(dto: VerifyOtpDto) {
    const maxAttempts = parseInt(this.config.get('OTP_MAX_ATTEMPTS') || '5');

    const session = await this.prisma.oTPSession.findFirst({
      where: { phone: dto.phone, verified: false },
      orderBy: { createdAt: 'desc' },
    });

    if (!session) throw new BadRequestException('No OTP found. Please request a new OTP.');
    if (new Date() > session.expiresAt) throw new BadRequestException('OTP has expired');
    if (session.attempts >= maxAttempts) throw new BadRequestException('Too many attempts. Request a new OTP.');

    // Reserved QA codes must never fall through to stored-hash verification.
    const isAllowlistedBypass = isTestOtpAllowed(dto.phone, dto.otp);
    const valid = isReservedTestOtp(dto.otp)
      ? isAllowlistedBypass
      : await bcrypt.compare(dto.otp, session.otp);
    if (!valid) {
      await this.prisma.oTPSession.update({
        where: { id: session.id },
        data: { attempts: { increment: 1 } },
      });
      throw new UnauthorizedException('Invalid OTP');
    }

    await this.prisma.oTPSession.update({
      where: { id: session.id },
      data: { verified: true },
    });
    return this.completeVerifiedPhoneLogin(dto);
  }

  async verifyWidgetOtp(dto: VerifyWidgetOtpDto) {
    if (this.config.get<string>('MSG91_WIDGET_ENABLED') !== 'true') {
      throw new ServiceUnavailableException('SMS verification is currently unavailable.');
    }
    const authKey =
      this.config.get<string>('MSG91_AUTHKEY') || this.config.get<string>('MSG91_AUTH_KEY');
    await verifyMsg91WidgetPhone(dto.phone, dto.accessToken, authKey);
    return this.completeVerifiedPhoneLogin(dto);
  }

  private async completeVerifiedPhoneLogin(dto: { phone: string; deviceId?: string; deviceName?: string }) {
    const companionResult = await this.prisma.companion.findUnique({ where: { phone: dto.phone } });

    // Get or create companion
    let companion = companionResult;
    const isNewCompanion = !companion;

    if (companion) {
      if (companion.deletedAt || companion.accountStatus === 'deleted') {
        throw new ForbiddenException('This companion account has been deleted. Please contact support.');
      }
      if (companion.accountStatus === 'suspended' || companion.accountStatus === 'deactivated') {
        const isSuspended = companion.accountStatus === 'suspended';
        const message = isSuspended
          ? 'This companion account is temporarily suspended. Please contact support.'
          : 'This companion account is deactivated. Please contact support to reactivate.';
        const appealToken = createScopedAppealToken(companion.id, companion.accountStatus);
        let moderationState: any = null;
        const adminUrl = process.env.ADMIN_API_URL?.replace(/\/+$/, '');
        const secret = process.env.INTERNAL_SERVICE_SECRET;
        if (adminUrl && secret && typeof fetch === 'function') {
          try {
            const res = await fetch(
              `${adminUrl}/api/internal/moderation/account-state/COMPANION/${encodeURIComponent(companion.id)}`,
              {
                headers: { 'x-internal-service-key': secret },
                signal: AbortSignal.timeout(3000),
              },
            );
            if (res.ok) {
              moderationState = await res.json();
            }
          } catch {
            moderationState = null;
          }
        }
        const exc = new ForbiddenException({
          statusCode: 403,
          code: isSuspended ? 'ACCOUNT_SUSPENDED' : 'ACCOUNT_DEACTIVATED',
          message,
          accountStatus: companion.accountStatus,
          reason: moderationState?.activeBan?.reason || null,
          reviewStatus: moderationState?.latestAppeal?.status || null,
          appealEligible: true,
          latestAppeal: moderationState?.latestAppeal || null,
          policyViolation: moderationState?.policyViolation || null,
          appealToken,
        });
        exc.message = message;
        throw exc;
      }
    } else {
      companion = await this.prisma.companion.create({
        data: { phone: dto.phone, countryCode: extractCountryCode(dto.phone, '+91') },
      });
      this.logger.log(`New companion registered: ${companion.id}`);
    }

    const [tokens, pinRecord] = await Promise.all([
      this.generateTokens(companion, dto.deviceId, dto.deviceName),
      isNewCompanion
        ? Promise.resolve(null)
        : this.prisma.companionPIN.findUnique({ where: { companionId: companion.id }, select: { id: true } }),
    ]);

    return {
      ...tokens,
      isNewCompanion,
      companionId: companion.id,
      phone: this.maskPhone(companion.phone),
      profileStatus: companion.termsAccepted ? companion.profileStatus : 'onboarding',
      termsAccepted: companion.termsAccepted,
      termsAcceptedAt: companion.termsAcceptedAt?.toISOString() || null,
      verificationStatus: companion.verificationStatus,
      accountStatus: companion.accountStatus,
      hasPIN: Boolean(pinRecord),
    };
  }

  // ── POST /auth/companion/token/refresh ────────────────────────────────────

  async refreshToken(dto: RefreshTokenDto) {
    const tokenRecord = await this.prisma.refreshToken.findUnique({
      where: { token: dto.refreshToken },
      include: { companion: true },
    });

    if (!tokenRecord || tokenRecord.isRevoked) {
      throw new UnauthorizedException('Invalid refresh token');
    }
    if (new Date() > tokenRecord.expiresAt) {
      throw new UnauthorizedException('Refresh token expired');
    }
    if (tokenRecord.companion.deletedAt || ['deleted', 'suspended', 'deactivated'].includes(tokenRecord.companion.accountStatus)) {
      throw new UnauthorizedException('Account is not active');
    }

    // Rotate refresh token atomically IN PLACE so the session ID (sid) stays aligned
    // between the active refresh_tokens row and every issued access token JWT.
    // Creating a new row with a random sid while signing the JWT with the old revoked sid
    // caused JwtStrategy to reject the very next request with "Session has been logged out".
    const sid = (tokenRecord as any).sid || randomUUID();
    const refreshTokenValue = this.generateRefreshToken();
    const refreshExpiry = new Date();
    refreshExpiry.setDate(refreshExpiry.getDate() + 90);

    const consumed = await this.prisma.refreshToken.updateMany({
      where: {
        id: tokenRecord.id,
        token: dto.refreshToken,
        isRevoked: false,
      },
      data: {
        token: refreshTokenValue,
        ...(!(tokenRecord as any).sid ? { sid } : {}),
        lastActiveAt: new Date(),
        expiresAt: refreshExpiry,
      },
    });
    if (consumed.count !== 1) throw new UnauthorizedException('Refresh token already used');

    const { accessToken, expiresIn } = this.signAccessToken(tokenRecord.companion, sid);
    return {
      accessToken,
      refreshToken: refreshTokenValue,
      expiresIn,
    };
  }

  // ── POST /auth/companion/logout ───────────────────────────────────────────

  async logout(companionId: string, deviceId?: string, currentSid?: string | null) {
    let targetSids: string[] = [];
    if (deviceId) {
      const rows = await this.prisma.refreshToken
        .findMany({ where: { companionId, deviceId, isRevoked: false }, select: { sid: true } })
        .catch(() => []);
      targetSids = rows.map((r) => r.sid).filter(Boolean) as string[];
      await this.prisma.refreshToken.updateMany({
        where: { companionId, deviceId },
        data: { isRevoked: true, revokedAt: new Date() },
      });
    } else if (currentSid) {
      targetSids = [currentSid];
      await this.prisma.refreshToken.updateMany({
        where: { companionId, sid: currentSid },
        data: { isRevoked: true, revokedAt: new Date() },
      });
    } else {
      const rows = await this.prisma.refreshToken
        .findMany({ where: { companionId, isRevoked: false }, select: { sid: true } })
        .catch(() => []);
      targetSids = rows.map((r) => r.sid).filter(Boolean) as string[];
      await this.prisma.refreshToken.updateMany({
        where: { companionId },
        data: { isRevoked: true, revokedAt: new Date() },
      });
    }
    for (const sid of targetSids) {
      await this.redisService?.revokeSid(sid, 1800).catch(() => {});
      this.redisService?.emitSessionRevoked({ companionId, sid, reason: 'logout' });
    }
    return { message: 'Logged out successfully' };
  }

  // ── POST /auth/companion/logout-all ───────────────────────────────────────

  async logoutAll(companionId: string) {
    const rows = await this.prisma.refreshToken
      .findMany({ where: { companionId, isRevoked: false }, select: { sid: true } })
      .catch(() => []);
    await this.prisma.refreshToken.updateMany({
      where: { companionId },
      data: { isRevoked: true, revokedAt: new Date() },
    });
    await this.prisma.companion
      .update({
        where: { id: companionId },
        data: { tokenVersion: { increment: 1 } },
      })
      .catch(() => {});
    for (const row of rows) {
      if (row.sid) await this.redisService?.revokeSid(row.sid, 1800).catch(() => {});
    }
    this.redisService?.emitSessionRevoked({ companionId, all: true, reason: 'logout_all' });
    return { message: 'Logged out from all devices' };
  }

  // ── POST /auth/companion/pin/set ──────────────────────────────────────────

  async setPin(companionId: string, dto: SetPinDto) {
    if (!/^\d{4,6}$/.test(dto.pin)) {
      throw new BadRequestException('PIN must be 4 to 6 numeric digits.');
    }
    if (dto.confirmPin !== undefined && dto.pin !== dto.confirmPin) {
      throw new BadRequestException('PINs do not match.');
    }
    if (isWeakPin(dto.pin)) {
      throw new BadRequestException('Choose a PIN that is not repeated or sequential digits.');
    }
    const existing = await this.prisma.companionPIN.findUnique({ where: { companionId } });
    const pinHash = await bcrypt.hash(dto.pin, 12);

    if (existing) {
      await this.prisma.companionPIN.update({ where: { companionId }, data: { pinHash } });
    } else {
      await this.prisma.companionPIN.create({ data: { companionId, pinHash } });
    }
    return { message: 'PIN set successfully' };
  }

  // ── POST /auth/companion/pin/verify ──────────────────────────────────────

  async verifyPin(companionId: string, dto: VerifyPinDto) {
    const pinRecord = await this.prisma.companionPIN.findUnique({ where: { companionId } });
    if (!pinRecord) throw new BadRequestException('PIN not set. Please set a PIN first.');

    const valid = await bcrypt.compare(dto.pin, pinRecord.pinHash);
    if (!valid) throw new UnauthorizedException('Invalid PIN');

    const companion = await this.prisma.companion.findUnique({ where: { id: companionId } });
    const tokens = await this.generateTokens(companion!);
    return { ...tokens, message: 'PIN verified successfully' };
  }

  // ── POST /auth/companion/biometric/enroll ─────────────────────────────────

  async enrollBiometric(companionId: string, dto: BiometricEnrollDto) {
    await this.prisma.companionBiometric.upsert({
      where: { companionId_deviceId: { companionId, deviceId: dto.deviceId } },
      update: { publicKey: dto.publicKey },
      create: { companionId, deviceId: dto.deviceId, publicKey: dto.publicKey },
    });
    return { message: 'Biometric enrolled successfully' };
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private maskPhone(phone: string): string {
    if (!phone) return '';
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 4) return phone;
    const last4 = digits.slice(-4);
    const ccLen = digits.length > 10 ? digits.length - 10 : 0;
    const cc = ccLen > 0 ? `+${digits.slice(0, ccLen)}` : '+91';
    return `${cc} ••••••${last4}`;
  }

  private signAccessToken(companion: any, sid: string) {
    const tokenVersion = Number((companion as any).tokenVersion ?? 0);
    const payload: JwtPayload = {
      sub: companion.id,
      phone: companion.phone,
      accountStatus: companion.accountStatus,
      sid,
      tv: tokenVersion,
    };

    const jwtExpiresIn = String(this.config.get('JWT_EXPIRES_IN') || '15m').trim();
    const accessToken = this.jwt.sign(payload, {
      secret: this.config.get('JWT_SECRET'),
      expiresIn: jwtExpiresIn as any,
    });

    return {
      accessToken,
      expiresIn: this.parseExpiresInSeconds(jwtExpiresIn),
    };
  }

  private async generateTokens(
    companion: any,
    deviceId?: string,
    deviceName?: string,
  ) {
    const sid = randomUUID();
    const { accessToken, expiresIn } = this.signAccessToken(companion, sid);

    const refreshTokenValue = this.generateRefreshToken();
    const refreshExpiry = new Date();
    refreshExpiry.setDate(refreshExpiry.getDate() + 90);

    await this.prisma.refreshToken.create({
      data: {
        companionId: companion.id,
        sid,
        token: refreshTokenValue,
        deviceId: deviceId ?? null,
        deviceName: deviceName ?? null,
        lastActiveAt: new Date(),
        expiresAt: refreshExpiry,
      },
    });

    return {
      accessToken,
      refreshToken: refreshTokenValue,
      expiresIn,
    };
  }

  private parseExpiresInSeconds(expiresIn: string): number {
    if (/^\d+$/.test(expiresIn)) return Number(expiresIn);
    const m = /^(\d+)([smhd])$/i.exec(expiresIn);
    if (!m) return 900;
    const n = Number(m[1]);
    const mult: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
    return n * (mult[m[2].toLowerCase()] || 60);
  }

  private generateRefreshToken(): string {
    return require('crypto').randomBytes(64).toString('hex');
  }
}
