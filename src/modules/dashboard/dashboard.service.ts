import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { resolvePublicBookingRef } from '../../common/utils/booking-ref.util';

// Simple in-memory TTL cache (companionId → { data, expiresAt })
const dashboardCache = new Map<string, { data: any; expiresAt: number }>();
const CACHE_TTL_MS = 30_000; // 30 seconds
const ANNOUNCEMENTS_CACHE_TTL_MS = 60_000;

function pruneDashboardCache() {
  if (dashboardCache.size < 500) return;
  const now = Date.now();
  for (const [k, v] of dashboardCache) {
    if (v.expiresAt <= now) dashboardCache.delete(k);
  }
  if (dashboardCache.size >= 500) {
    const oldest = dashboardCache.keys().next().value;
    if (oldest !== undefined) dashboardCache.delete(oldest);
  }
}

@Injectable()
export class DashboardService {
  private announcementsCache: { key: string; data: any; expiresAt: number } | null = null;
  constructor(private prisma: PrismaService) {}

  async getDashboardData(companionId: string) {
    // Return cached result if still fresh
    const cached = dashboardCache.get(companionId);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.data;
    }

    const companion = await this.prisma.companion.findUnique({ where: { id: companionId } });
    if (!companion) throw new NotFoundException('Companion not found');


    const [activeSessions, upcomingSessions, pendingRequests, unreadNotifs] = await Promise.all([
      this.prisma.session.findMany({ where: { companionId, status: 'active' }, take: 1 }),
      this.prisma.session.findMany({
        where: { companionId, status: { in: ['upcoming', 'pre_arrival'] } },
        orderBy: { scheduledStart: 'asc' },
        take: 3,
      }),
      this.prisma.bookingRequest.findMany({
        where: { companionId, status: 'pending' },
        orderBy: { receivedAt: 'desc' },
      }),
      this.prisma.notification.count({ where: { companionId, isRead: false } }),
    ]);

    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    const [monthAgg, todayAgg, pendingAgg, weekAgg] = await Promise.all([
      this.prisma.earningsTransaction.aggregate({
        _sum: { amount: true },
        where: {
          companionId,
          createdAt: { gte: monthStart },
          type: { in: ['session_earning', 'extension_earning', 'safety_bonus'] },
          status: { not: 'on_hold' },
          amount: { gt: 0 },
        },
      }),
      this.prisma.earningsTransaction.aggregate({
        _sum: { amount: true },
        where: {
          companionId,
          createdAt: { gte: todayStart },
          type: { in: ['session_earning', 'extension_earning', 'safety_bonus'] },
          status: { not: 'on_hold' },
          amount: { gt: 0 },
        },
      }),
      this.prisma.earningsTransaction.aggregate({
        _sum: { amount: true },
        where: { companionId, status: 'pending_review', amount: { gt: 0 } },
      }),
      this.prisma.earningsTransaction.aggregate({
        _sum: { amount: true },
        where: {
          companionId,
          createdAt: { gte: new Date(now.getTime() - 7 * 86400000) },
          type: { in: ['session_earning', 'extension_earning', 'safety_bonus'] },
          status: { in: ['payout_eligible', 'approved'] },
          amount: { gt: 0 },
        },
      }),
    ]);

    const totalEarnedThisMonth = Math.max(0, Number(monthAgg._sum.amount ?? 0));
    const todayEarnings = Math.max(0, Number(todayAgg._sum.amount ?? 0));
    const pendingEarnings = Math.max(0, Number(pendingAgg._sum.amount ?? 0));
    const thisWeekEarnings = Math.max(0, Number(weekAgg._sum.amount ?? 0));

    const result = {
      companion: {
        companionId: companion.id,
        displayName: companion.displayName ?? '',
        profileStatus: companion.profileStatus ? String(companion.profileStatus).toLowerCase() : 'draft',
        verificationStatus: companion.verificationStatus ? String(companion.verificationStatus).toLowerCase() : 'not_started',
        isAvailable: companion.isAvailable ?? false,
        trustScore: companion.trustScore ?? 0,
        trustLevel: companion.trustLevel ? String(companion.trustLevel).toLowerCase() : 'new',
        photoUrl: companion.photoUrl ?? null,
      },
      stats: {
        totalEarnedThisMonth,
        todayEarnings,
        pendingEarnings,
        thisWeekEarnings,
        unreadNotificationsCount: unreadNotifs,
        pendingRequestsCount: pendingRequests.length,
        upcomingSessionsCount: upcomingSessions.length,
      },
      activeSession: activeSessions[0] ? this.toSessionPreview(activeSessions[0]) : null,
      upcomingSessions: upcomingSessions.map(s => this.toSessionPreview(s)),
      recentRequests: pendingRequests.slice(0, 3).map(r => this.toRequestPreview(r)),
    };

    // Store in cache for 30 seconds
    pruneDashboardCache();
    dashboardCache.set(companionId, { data: result, expiresAt: Date.now() + CACHE_TTL_MS });
    return result;
  }


  async getPerformanceInsights(companionId: string, period: 'week' | 'month' = 'week') {
    const companion = await this.prisma.companion.findUnique({ where: { id: companionId } });
    const totalSessions = companion?.totalSessions ?? 0;
    const totalReviews = companion?.totalReviews ?? 0;
    const rating = companion?.rating ? Number(companion.rating) : 0.0;

    const views = period === 'month' ? 540 + totalSessions * 12 : 145 + totalSessions * 5;
    const delta = period === 'month' ? 24 : 12;
    const conversion = Math.min(100, Math.max(10, Math.round(15 + (rating ? (rating - 3) * 5 : 0))));

    return {
      period,
      views,
      delta,
      conversionRate: `${conversion}%`,
      avgResponseTime: '5 min',
      profileClickThrough: '8%',
      totalSessions,
      totalReviews,
      rating,
    };
  }

  async getAnnouncements() {
    const adminUrl = process.env.ADMIN_API_URL?.trim().replace(/\/+$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
    if (!adminUrl || !internalSecret) {
      throw new ServiceUnavailableException('Admin announcement access is not configured.');
    }
    const cacheKey = `${adminUrl}|${internalSecret.length}`;
    if (
      this.announcementsCache &&
      this.announcementsCache.key === cacheKey &&
      Date.now() < this.announcementsCache.expiresAt
    ) {
      return this.announcementsCache.data;
    }

    try {
      const res = await fetch(`${adminUrl}/api/internal/announcements/companions/active`, {
        headers: {
          Accept: 'application/json',
          'X-Internal-Service-Key': internalSecret,
        },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        throw new Error(`Admin announcement service responded with status ${res.status}`);
      }

      const payload: any = await res.json();
      const announcements = Array.isArray(payload)
        ? payload
        : Array.isArray(payload?.data)
          ? payload.data
          : Array.isArray(payload?.announcements)
            ? payload.announcements
            : null;
      if (!announcements) throw new Error('Admin announcement service returned an invalid payload');
      const result = { announcements };
      this.announcementsCache = {
        key: cacheKey,
        data: result,
        expiresAt: Date.now() + ANNOUNCEMENTS_CACHE_TTL_MS,
      };
      return result;
    } catch {
      throw new ServiceUnavailableException('Announcements are temporarily unavailable.');
    }
  }

  private toSessionPreview(s: any) {
    return {
      sessionId: s.id,
      bookingRef: resolvePublicBookingRef(s.bookingRef ?? s.request?.bookingRef),
      status: s.status.toLowerCase(),
      category: s.category.toLowerCase(),
      customerInitials: s.customerInitials,
      scheduledStart: s.scheduledStart.toISOString(),
      venueName: s.venueName,
    };
  }

  private toRequestPreview(r: any) {
    return {
      requestId: r.id,
      bookingRef: resolvePublicBookingRef(r.bookingRef),
      category: r.category.toLowerCase(),
      customerInitials: r.customerInitials,
      proposedStart: r.proposedStart.toISOString(),
      estimatedEarning: Number(r.estimatedEarning),
      venueArea: r.venueArea,
    };
  }
}
