import { Injectable } from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class NotificationsService {
  constructor(private prisma: PrismaService) {}

  private toNotificationResponse(n: any) {
    let parsedData = null;
    if (n.data) {
      if (typeof n.data === 'string') {
        try {
          parsedData = JSON.parse(n.data);
        } catch {
          parsedData = { raw: n.data };
        }
      } else {
        parsedData = n.data;
      }
    }

    const category = (n.type || 'system').toLowerCase();

    return {
      notificationId: n.id,
      category,          // matches AppNotification.category in store.types.ts
      type: category,    // alias for backwards compat
      priority: 'normal' as const,
      title: n.title,
      body: n.body,
      isRead: n.isRead,
      actionRoute: parsedData?.route ?? null,
      actionParams: parsedData?.params ?? null,
      data: parsedData,
      createdAt: n.createdAt ? new Date(n.createdAt).toISOString() : new Date().toISOString(),
    };
  }


  async getNotifications(companionId: string, page = 1, limit = 20) {
    const [notifications, total, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({
        where: { companionId },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.notification.count({ where: { companionId } }),
      this.prisma.notification.count({ where: { companionId, isRead: false } }),
    ]);
    return {
      notifications: notifications.map(n => this.toNotificationResponse(n)),
      total,
      unreadCount,
      page,
      limit,
      hasMore: page * limit < total,
    };
  }

  async markRead(companionId: string, notificationId: string) {
    await this.prisma.notification.updateMany({
      where: { id: notificationId, companionId },
      data: { isRead: true, readAt: new Date() },
    });
    return { message: 'Marked as read' };
  }

  async markAllRead(companionId: string) {
    await this.prisma.notification.updateMany({
      where: { companionId, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });
    return { message: 'All notifications marked as read' };
  }

  async getUnreadCount(companionId: string) {
    const count = await this.prisma.notification.count({
      where: { companionId, isRead: false },
    });
    return { unreadCount: count };
  }

  async registerPushToken(companionId: string, token: string, deviceId?: string, platform = 'android') {
    const cleanToken = String(token || '').trim();
    const safeDeviceId =
      typeof deviceId === 'string' && deviceId.trim().length > 0
        ? deviceId.trim()
        : `dev-${crypto.createHash('sha256').update(cleanToken).digest('hex').slice(0, 16)}`;
    await this.prisma.pushToken.upsert({
      where: { companionId_deviceId: { companionId, deviceId: safeDeviceId } },
      update: { token: cleanToken, platform: platform || 'android' },
      create: { companionId, token: cleanToken, deviceId: safeDeviceId, platform: platform || 'android' },
    });
    return { message: 'Push token registered successfully' };
  }

  async updateNotificationPreferences(companionId: string, preferences: any) {
    return { companionId, preferences, message: 'Notification preferences updated' };
  }

  // ─── Missing Endpoint from Audit ───────────────────────────────────────────
  async getAnnouncements(companionId: string) {
    // SECURITY FIX: Filter by companionId to prevent cross-companion data leakage.
    // Only return system announcements specifically addressed to this companion
    // or truly global (companionId IS this companion).
    const announcements = await this.prisma.notification.findMany({
      where: {
        companionId,          // MUST be scoped to this companion
        type: 'system',
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    return {
      announcements: announcements.map(n => this.toNotificationResponse(n)),
    };
  }
}
