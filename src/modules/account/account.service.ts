import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';

@Injectable()
export class AccountService {
  constructor(
    private prisma: PrismaService,
    @Optional() private redisService?: RedisService,
  ) {}

  private async getOrCreateSettings(companionId: string) {
    let settings = await this.prisma.companionSettings.findUnique({ where: { companionId } });
    if (!settings) {
      settings = await this.prisma.companionSettings.create({
        data: { companionId, notificationPrefs: {} },
      });
    }
    return settings;
  }

  // ─── GET /companion/account/settings ───────────────────────────────────────
  async getAccountSettings(companionId: string) {
    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      include: {
        kyc: { select: { bankName: true, maskedBankAccount: true, maskedUpi: true } },
      },
    });
    if (!companion) throw new NotFoundException('Companion not found');
    const settings = await this.getOrCreateSettings(companionId);

    return {
      companionId: companion.id,
      accountStatus: companion.accountStatus,
      profileStatus: companion.profileStatus,
      verificationStatus: companion.verificationStatus,
      phone: companion.phone,
      settings: {
        notificationPrefs: settings.notificationPrefs,
        // CONTRACT FIX: Return privacySettings in the shape the frontend PrivacySettings interface expects
        privacySettings: {
          showAge:      settings.showAge ?? true,
          allowPromo:   settings.allowPromo ?? false,
          showInSearch: settings.showInSearch ?? true,
        },
        // Legacy aliases preserved for backwards compat with older frontend builds
        privacyVisibility: settings.showInSearch ? 'public' : 'private',
        privacyDataSharing: settings.allowPromo,
        language: settings.language,
      },
      payoutDetails: {
        bankName: companion.kyc?.bankName,
        maskedBankAccount: companion.kyc?.maskedBankAccount,
        maskedUpi: companion.kyc?.maskedUpi,
      },
    };
  }

  // ─── PUT /companion/account/notification-preferences ───────────────────────
  async updateNotificationPrefs(companionId: string, prefs: any) {
    const updated = await this.prisma.companionSettings.upsert({
      where: { companionId },
      update: { notificationPrefs: prefs },
      create: { companionId, notificationPrefs: prefs },
    });
    return { success: true, prefs: updated.notificationPrefs, message: 'Notification preferences updated.' };
  }

  // ─── PUT /companion/account/privacy ───────────────────────────────────────
  // CONTRACT FIX: Accept {showAge, allowPromo, showInSearch} from frontend PrivacySettings interface.
  // Also accept legacy {visibility, dataSharing} shape for backwards compat.
  async updatePrivacy(companionId: string, dto: {
    // Native frontend shape (PrivacySettings interface)
    showAge?: boolean;
    allowPromo?: boolean;
    showInSearch?: boolean;
    // Legacy aliased shape
    visibility?: string;
    dataSharing?: boolean;
  }) {
    const showInSearch = dto.showInSearch ?? (dto.visibility !== 'private' ? true : undefined);
    const allowPromo   = dto.allowPromo   ?? dto.dataSharing;
    const showAge      = dto.showAge;

    const updateData: any = {};
    if (showInSearch !== undefined) updateData.showInSearch = showInSearch;
    if (allowPromo   !== undefined) updateData.allowPromo   = allowPromo;
    if (showAge      !== undefined) updateData.showAge      = showAge;

    const updated = await this.prisma.companionSettings.upsert({
      where: { companionId },
      update: updateData,
      create: { companionId, ...updateData },
    });
    return {
      success: true,
      privacySettings: {
        showAge:      updated.showAge ?? true,
        allowPromo:   updated.allowPromo ?? false,
        showInSearch: updated.showInSearch ?? true,
      },
    };
  }

  // ─── PUT /companion/account/language ───────────────────────────────────────
  async updateLanguage(companionId: string, dto: { language: string }) {
    const updated = await this.prisma.companionSettings.upsert({
      where: { companionId },
      update: { language: dto.language },
      create: { companionId, language: dto.language },
    });
    return { success: true, language: updated.language };
  }

  // ─── GET /companion/account/sessions ───────────────────────────────────────
  async getActiveSessions(companionId: string, currentSid?: string | null) {
    const tokens = await this.prisma.refreshToken.findMany({
      where: { companionId, isRevoked: false, expiresAt: { gt: new Date() } },
      select: {
        id: true,
        sid: true,
        deviceId: true,
        deviceName: true,
        createdAt: true,
        lastActiveAt: true,
        expiresAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
    return tokens.map((t, idx) => ({
      id: t.id,
      sid: t.sid,
      deviceInfo: t.deviceName || t.deviceId || 'Android Device',
      createdAt: t.createdAt,
      lastActiveAt: t.lastActiveAt || t.createdAt,
      expiresAt: t.expiresAt,
      isCurrent: currentSid ? t.sid === currentSid : idx === 0,
    }));
  }

  // ─── DELETE /companion/account/sessions/:id ────────────────────────────────
  async revokeSession(companionId: string, sessionId: string, currentSid?: string | null) {
    if (sessionId === 'others') {
      const keep = currentSid
        ? await this.prisma.refreshToken.findFirst({
            where: { companionId, sid: currentSid, isRevoked: false },
            select: { id: true },
          })
        : await this.prisma.refreshToken.findFirst({
            where: { companionId, isRevoked: false },
            orderBy: { createdAt: 'desc' },
            select: { id: true },
          });
      const toRevoke = await this.prisma.refreshToken.findMany({
        where: keep
          ? { companionId, isRevoked: false, id: { not: keep.id } }
          : { companionId, isRevoked: false },
        select: { id: true, sid: true },
      });
      await this.prisma.refreshToken.updateMany({
        where: keep
          ? { companionId, id: { not: keep.id } }
          : { companionId },
        data: { isRevoked: true, revokedAt: new Date() },
      });
      for (const row of toRevoke) {
        if (row.sid) {
          await this.redisService?.revokeSid(row.sid, 1800).catch(() => {});
          this.redisService?.emitSessionRevoked({
            companionId,
            sid: row.sid,
            reason: 'revoked_by_other_device',
          });
        }
      }
      return { success: true, message: 'All other device sessions revoked', revokedCount: toRevoke.length };
    }

    const target = await this.prisma.refreshToken.findFirst({
      where: {
        companionId,
        OR: [{ id: sessionId }, { sid: sessionId }],
      },
      select: { id: true, sid: true },
    });
    if (target) {
      await this.prisma.refreshToken.updateMany({
        where: { id: target.id, companionId },
        data: { isRevoked: true, revokedAt: new Date() },
      });
      if (target.sid) {
        await this.redisService?.revokeSid(target.sid, 1800).catch(() => {});
        this.redisService?.emitSessionRevoked({
          companionId,
          sid: target.sid,
          reason: 'revoked_by_user',
        });
      }
    }
    return { success: true, message: 'Session revoked' };
  }

  // ─── POST /companion/account/deactivate ────────────────────────────────────
  async deactivateAccount(companionId: string, dto: { reason?: string }) {
    void dto;
    const rows = this.prisma.refreshToken?.findMany
      ? await this.prisma.refreshToken
          .findMany({ where: { companionId, isRevoked: false }, select: { sid: true } })
          .catch(() => [])
      : [];
    await this.prisma.companion.update({
      where: { id: companionId },
      data: {
        accountStatus: 'deactivated',
        isAvailable: false,
        isOnline: false,
        tokenVersion: { increment: 1 },
      },
    });
    if (this.prisma.refreshToken?.updateMany) {
      await this.prisma.refreshToken
        .updateMany({
          where: { companionId },
          data: { isRevoked: true, revokedAt: new Date() },
        })
        .catch(() => {});
    }
    for (const row of rows) {
      if (row.sid) await this.redisService?.revokeSid(row.sid, 1800).catch(() => {});
    }
    this.redisService?.emitSessionRevoked({
      companionId,
      all: true,
      reason: 'account_deactivated',
    });
    return { success: true, message: 'Account deactivated successfully.' };
  }

  // ─── GET /companion/account/status ─────────────────────────────────────────
  async getAccountStatus(companionId: string) {
    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      select: {
        id: true,
        phone: true,
        accountStatus: true,
        profileStatus: true,
        verificationStatus: true,
      },
    });
    if (!companion) throw new NotFoundException('Companion not found');

    const adminUrl = process.env.ADMIN_API_URL?.replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    let moderationState: any = null;
    if (adminUrl && secret && typeof fetch === 'function') {
      try {
        const res = await fetch(
          `${adminUrl}/api/internal/moderation/account-state/COMPANION/${encodeURIComponent(companionId)}`,
          {
            headers: { 'x-internal-service-key': secret },
            signal: AbortSignal.timeout(5000),
          },
        );
        if (res.ok) moderationState = await res.json();
      } catch {
        moderationState = null;
      }
    }

    const latestPolicyNotif = (this.prisma as any).companionNotification?.findFirst
      ? await (this.prisma as any).companionNotification
          .findFirst({
            where: {
              companionId,
              type: 'policy',
            },
            orderBy: { createdAt: 'desc' },
          })
          .catch(() => null)
      : null;

    const effectiveAccountStatus =
      companion.accountStatus !== 'active'
        ? companion.accountStatus
        : companion.profileStatus === 'under_review'
          ? 'under_review'
          : 'active';

    const policyViolation = moderationState?.policyViolation
      ? moderationState.policyViolation
      : latestPolicyNotif
        ? {
            id: latestPolicyNotif.id,
            referenceCode: `POL-${String(latestPolicyNotif.id).slice(0, 8).toUpperCase()}`,
            category: latestPolicyNotif.title || 'Policy Violation Notice',
            description: latestPolicyNotif.body,
            issuedAt: latestPolicyNotif.createdAt?.toISOString?.() || new Date().toISOString(),
            acknowledged: Boolean(latestPolicyNotif.isRead),
          }
        : null;

    return {
      accountStatus: effectiveAccountStatus,
      profileStatus: companion.profileStatus,
      verificationStatus: companion.verificationStatus,
      reason:
        moderationState?.activeBan?.reason ||
        latestPolicyNotif?.body ||
        null,
      reviewStatus: moderationState?.latestAppeal?.status || (companion.profileStatus === 'under_review' ? 'UNDER_REVIEW' : null),
      appealEligible:
        companion.accountStatus === 'suspended' ||
        companion.accountStatus === 'deactivated',
      latestAppeal: moderationState?.latestAppeal || null,
      policyViolation,
    };
  }

  // ─── POST /companion/account/policy-violation/acknowledge ───────────────────
  async acknowledgePolicyViolation(companionId: string, violationId: string) {
    if (!violationId?.trim()) {
      throw new BadRequestException('Violation notice ID is required.');
    }
    const adminUrl = process.env.ADMIN_API_URL?.replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    let adminResult: any = null;
    if (adminUrl && secret && typeof fetch === 'function') {
      try {
        const res = await fetch(`${adminUrl}/api/internal/moderation/violations/acknowledge`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-service-key': secret,
          },
          body: JSON.stringify({
            userId: companionId,
            userType: 'COMPANION',
            violationId,
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) adminResult = await res.json();
      } catch {
        adminResult = null;
      }
    }

    if ((this.prisma as any).companionNotification?.updateMany) {
      await (this.prisma as any).companionNotification
        .updateMany({
          where: { id: violationId, companionId },
          data: { isRead: true },
        })
        .catch(() => {});
    }

    return {
      success: true,
      violationId,
      acknowledgedAt: adminResult?.acknowledgedAt || new Date().toISOString(),
    };
  }

  // ─── POST /companion/account/reactivate ────────────────────────────────────
  async reactivateAccount(
    companionId: string,
    dto: { reason?: string; details?: string } = {},
  ) {
    const adminUrl = process.env.ADMIN_API_URL?.replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!adminUrl || !secret || typeof fetch !== 'function') {
      throw new ServiceUnavailableException(
        'Reactivation review is not connected. No request was recorded.',
      );
    }

    const reason = String(dto?.reason || '').trim();
    if (reason.length < 5) {
      throw new BadRequestException('Please provide a clear reason (at least 5 characters) for reactivation.');
    }

    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      select: { id: true, phone: true, accountStatus: true },
    });
    if (!companion) throw new NotFoundException('Companion not found');
    if (companion.accountStatus === 'active') {
      throw new BadRequestException('Your companion account is already active.');
    }

    let response: Response;
    try {
      response = await fetch(`${adminUrl}/api/internal/moderation/appeals`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-key': secret,
        },
        body: JSON.stringify({
          userId: companion.id,
          userType: 'COMPANION',
          reason,
          details: dto?.details,
          phone: companion.phone,
        }),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new ServiceUnavailableException(
        'Reactivation review is temporarily unavailable. No request was recorded.',
      );
    }

    const payload = await response.json().catch(() => ({}));
    if (response.status === 409) {
      throw new ConflictException({
        statusCode: 409,
        code: 'APPEAL_ALREADY_PENDING',
        message: payload?.message || 'An appeal or reactivation request is already pending review.',
        appealId: payload?.appealId,
        referenceCode: payload?.referenceCode,
        status: payload?.status || 'OPEN',
      });
    }
    if (!response.ok) {
      if (response.status >= 400 && response.status < 500) {
        throw new BadRequestException(payload?.message || 'Reactivation request was rejected.');
      }
      throw new ServiceUnavailableException(
        'Reactivation review is temporarily unavailable. No request was recorded.',
      );
    }

    return {
      success: true,
      appealId: payload?.appealId,
      referenceCode: payload?.referenceCode,
      status: payload?.status || 'OPEN',
      createdAt: payload?.createdAt || new Date().toISOString(),
      message: payload?.message || 'Your reactivation appeal has been submitted for Trust & Safety review.',
    };
  }

  // ─── DELETE /companion/account/delete ──────────────────────────────────────
  async deleteAccount(companionId: string, dto: { reason?: string; confirmation: boolean }) {
    if (!dto.confirmation) throw new Error('Confirmation required');
    await this.prisma.companion.update({
      where: { id: companionId },
      data: {
        accountStatus: 'deleted',
        deletedAt: new Date(),
        isAvailable: false,
        isOnline: false,
      },
    });
    // Revoke all tokens
    await this.prisma.refreshToken.updateMany({
      where: { companionId },
      data: { isRevoked: true },
    });
    return { success: true, message: 'Account scheduled for deletion. We are sorry to see you go.' };
  }

  // ─── GET/POST /companion/account/data-export ───────────────────────────────
  async exportData(companionId: string) {
    const [companion, settings, requestCount, sessionCount, txCount, payoutCount] = await Promise.all([
      this.prisma.companion.findUnique({
        where: { id: companionId },
        select: {
          id: true,
          displayName: true,
          city: true,
          profileStatus: true,
          accountStatus: true,
          verificationStatus: true,
          createdAt: true,
        },
      }),
      this.prisma.companionSettings.findUnique({
        where: { companionId },
      }),
      this.prisma.bookingRequest.count({ where: { companionId } }),
      this.prisma.session.count({ where: { companionId } }),
      this.prisma.earningsTransaction.count({ where: { companionId } }),
      this.prisma.payoutRecord.count({ where: { companionId } }),
    ]);

    const exportedAt = new Date().toISOString();
    return {
      success: true,
      exportedAt,
      message: 'Account data export summary generated.',
      archive: {
        companion,
        settings,
        counts: {
          bookingRequests: requestCount,
          sessions: sessionCount,
          transactions: txCount,
          payouts: payoutCount,
        },
      },
    };
  }
}
