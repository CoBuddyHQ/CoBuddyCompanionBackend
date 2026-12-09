import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class AccountService {
  constructor(private prisma: PrismaService) {}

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

  // ─── POST /companion/account/deactivate ────────────────────────────────────
  async deactivateAccount(companionId: string, dto: { reason?: string }) {
    await this.prisma.companion.update({
      where: { id: companionId },
      data: { accountStatus: 'suspended', isAvailable: false, isOnline: false },
    });
    return { success: true, message: 'Account deactivated successfully.' };
  }

  // ─── POST /companion/account/reactivate ────────────────────────────────────
  async reactivateAccount(companionId: string) {
    await this.prisma.companion.update({
      where: { id: companionId },
      data: { accountStatus: 'active' },
    });
    return { success: true, message: 'Account reactivation requested.' };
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
