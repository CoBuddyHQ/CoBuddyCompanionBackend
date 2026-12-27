import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
  Optional,
  ServiceUnavailableException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { UpdateSessionLocationDto } from './dto/location.dto';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { InternalBridgeService } from '../internal/internal-bridge.service';
import { SessionGateway } from './session.gateway';
import { resolvePublicBookingRef } from '../../common/utils/booking-ref.util';
import { Cron } from '@nestjs/schedule';
import {
  clearPendingCompanionCall,
  getPendingCompanionCall,
  resolveConfiguredIceServers,
} from './call-ice.util';

// ── Valid session status transition map ─────────────────────────────────────
const VALID_TRANSITIONS: Record<string, string[]> = {
  upcoming:    ['pre_arrival', 'cancelled', 'no_show', 'checked_in', 'active'],
  pre_arrival: ['checked_in', 'cancelled', 'no_show', 'active'],
  checked_in:  ['checked_in', 'active', 'cancelled'],
  active:      ['active', 'extending', 'completed', 'disputed', 'cancelled'],
  extending:   ['active', 'completed', 'disputed', 'cancelled'],
  completed:   ['completed'],
  cancelled:   ['cancelled'],
  no_show:     ['no_show'],
  disputed:    ['disputed'],
};

@Injectable()
export class SessionsService {
  private readonly logger = new Logger(SessionsService.name);
  private reconciliationRunning = false;
  private reviewSyncRunning = false;
  private readonly lastReconciledStatuses = new Map<string, string>();
  private readonly lastLocationTimestampBySession = new Map<string, number>();
  private readonly locationConsentRevokedSessions = new Set<string>();
  private readonly lastValidPingBySession = new Map<
    string,
    { latitude: number; longitude: number; accuracy: number | null; timestamp: string; pingMs: number }
  >();
  private extensionExpiryRunning = false;
  private reminderCronRunning = false;

  @Cron('*/5 * * * *')
  async sendScheduledSessionReminders(now = new Date()): Promise<number> {
    if (
      this.reminderCronRunning ||
      !this.prisma?.session?.findMany ||
      !this.prisma?.notification?.findFirst ||
      !this.prisma?.notification?.create
    ) {
      return 0;
    }
    this.reminderCronRunning = true;
    let sent = 0;
    try {
      const nowMs = now.getTime();
      const windowStart = new Date(nowMs + 10 * 60_000);
      const windowEnd = new Date(nowMs + 1455 * 60_000); // 24.25h
      const sessions = await this.prisma.session.findMany({
        where: {
          status: { in: ['upcoming', 'pre_arrival'] },
          scheduledStart: { gte: windowStart, lte: windowEnd },
        },
        select: {
          id: true,
          requestId: true,
          companionId: true,
          venueName: true,
          scheduledStart: true,
        },
        take: 200,
      });

      const windows: Array<{
        key: '24h' | '1h' | '15m';
        minMinutes: number;
        maxMinutes: number;
        title: string;
        bodyFn: (venue: string) => string;
      }> = [
        {
          key: '24h',
          minMinutes: 1410, // 23.5h
          maxMinutes: 1455, // 24.25h
          title: 'Session Reminder — 24 Hours',
          bodyFn: (venue) => `Your upcoming session at ${venue} starts in about 24 hours.`,
        },
        {
          key: '1h',
          minMinutes: 50,
          maxMinutes: 65,
          title: 'Session Reminder — 1 Hour',
          bodyFn: (venue) => `Your session at ${venue} starts in about 1 hour. Please plan your travel.`,
        },
        {
          key: '15m',
          minMinutes: 10,
          maxMinutes: 20,
          title: 'Session Reminder — 15 Minutes',
          bodyFn: (venue) => `Your session at ${venue} starts in about 15 minutes.`,
        },
      ];

      for (const s of sessions || []) {
        const startMs = new Date(s.scheduledStart).getTime();
        if (!Number.isFinite(startMs)) continue;
        const minsAway = (startMs - nowMs) / 60_000;
        const matched = windows.find((w) => minsAway >= w.minMinutes && minsAway <= w.maxMinutes);
        if (!matched) continue;

        const existing = await this.prisma.notification.findFirst({
          where: {
            companionId: s.companionId,
            type: 'session',
            title: matched.title,
            data: { contains: s.id },
          },
          select: { id: true },
        });
        if (existing) continue;

        const venue = s.venueName || 'the meeting venue';
        const body = matched.bodyFn(venue);
        const notif = await this.prisma.notification.create({
          data: {
            companionId: s.companionId,
            type: 'session',
            title: matched.title,
            body,
            data: JSON.stringify({
              sessionId: s.id,
              requestId: s.requestId || null,
              reminderKey: matched.key,
              route: 'CPN_097_SessionDetail',
              params: { sessionId: s.id },
            }),
            isRead: false,
          },
        });
        this.notificationsGateway?.emitNotification?.(s.companionId, notif);
        sent += 1;
      }
      if (sent > 0) {
        this.logger.log(`Sent ${sent} scheduled session reminder(s).`);
      }
      return sent;
    } catch {
      this.logger.warn('Scheduled session reminder cron encountered an error.');
      return sent;
    } finally {
      this.reminderCronRunning = false;
    }
  }

  @Cron('* * * * *')
  async expirePendingExtensions(): Promise<number> {
    if (this.extensionExpiryRunning || !(this.prisma as any).sessionExtensionRequest?.updateMany) return 0;
    this.extensionExpiryRunning = true;
    try {
      const now = new Date();
      const res = await (this.prisma as any).sessionExtensionRequest.updateMany({
        where: {
          status: 'PENDING',
          expiresAt: { lte: now },
        },
        data: {
          status: 'EXPIRED',
          updatedAt: now,
        },
      });
      if (Number(res?.count || 0) > 0) {
        this.logger.log(`Expired ${res.count} stale pending session extension request(s).`);
      }
      return Number(res?.count || 0);
    } catch {
      return 0;
    } finally {
      this.extensionExpiryRunning = false;
    }
  }

  constructor(
    private prisma: PrismaService,
    private notificationsGateway: NotificationsGateway,
    @Optional() private internalBridgeService?: InternalBridgeService,
    @Optional() @Inject(forwardRef(() => SessionGateway))
    private sessionGateway?: SessionGateway,
  ) {}

  @Cron('0 * * * * *')
  async reconcileRecentBookingStatuses(): Promise<void> {
    if (this.reconciliationRunning || !this.internalBridgeService) return;
    this.reconciliationRunning = true;
    try {
      const sessions = await this.prisma.session.findMany({
        where: {
          requestId: { not: null },
          updatedAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
          status: { in: ['upcoming', 'active', 'extending', 'completed', 'cancelled'] },
        },
        select: {
          id: true, requestId: true, status: true, sessionPassCode: true,
          request: { select: { respondedAt: true, expiresAt: true, bookingMode: true } },
        },
        take: 200,
        orderBy: { updatedAt: 'asc' },
      });
      for (const session of sessions) {
        let status: 'accepted' | 'in_progress' | 'completed' | 'cancelled';
        switch (session.status) {
          case 'upcoming': status = 'accepted'; break;
          case 'active':
          case 'extending': status = 'in_progress'; break;
          case 'completed':
          case 'cancelled': status = session.status; break;
          default: continue;
        }
        const cacheKey = `${session.requestId}:${session.sessionPassCode || ''}`;
        if (this.lastReconciledStatuses.get(cacheKey) === status) {
          continue;
        }
        const synced = await this.internalBridgeService.syncBookingStatus({
          customerBookingId: session.requestId!,
          sessionId: session.id,
          status,
          ...(status === 'accepted' && session.sessionPassCode
            ? {
                sessionPassCode: session.sessionPassCode,
                acceptedAt: session.request?.respondedAt?.toISOString(),
                paymentDueAt: session.request?.bookingMode ? session.request.expiresAt?.toISOString() : undefined,
              }
            : {}),
        });
        if (!synced) break;
        this.lastReconciledStatuses.set(cacheKey, status);
      }
    } catch {
      this.logger.warn('Recent booking status reconciliation failed; it will retry on the next interval.');
    } finally {
      this.reconciliationRunning = false;
    }
  }

  @Cron('*/30 * * * * *')
  async reconcilePendingAdminReviews(): Promise<void> {
    if (this.reviewSyncRunning) return;
    this.reviewSyncRunning = true;
    try {
      const retryBefore = new Date(Date.now() - 60_000);
      const sessions = await this.prisma.session.findMany({
        where: {
          customerRating: { not: null },
          adminReviewSyncedAt: null,
          OR: [
            { adminReviewSyncAttemptedAt: null },
            { adminReviewSyncAttemptedAt: { lte: retryBefore } },
          ],
        },
        select: {
          id: true,
          requestId: true,
          companionId: true,
          customerId: true,
          customerRating: true,
          customerFeedback: true,
          customerRatingHighlights: true,
        },
        orderBy: { updatedAt: 'asc' },
        take: 50,
      });

      for (const session of sessions) {
        const attemptedAt = new Date();
        await this.prisma.session.update({
          where: { id: session.id },
          data: { adminReviewSyncAttemptedAt: attemptedAt },
        });
        try {
          const trimmedText =
            typeof session.customerFeedback === 'string' && session.customerFeedback.trim().length > 0
              ? session.customerFeedback.trim()
              : undefined;
          const tagCodes = Array.isArray(session.customerRatingHighlights)
            ? session.customerRatingHighlights.filter(
                (t: unknown): t is string => typeof t === 'string' && t.trim().length > 0,
              )
            : [];
          await this.notifyAdminBackendOfReview({
            bookingId: session.requestId || session.id,
            byCompanionId: session.companionId,
            toCustomerId: session.customerId,
            rating: session.customerRating,
            ...(trimmedText !== undefined ? { text: trimmedText } : {}),
            tagCodes,
          });
          await this.prisma.session.update({
            where: { id: session.id },
            data: { adminReviewSyncedAt: new Date() },
          });
        } catch {
          this.logger.warn('Companion rating is queued for Admin sync retry.');
        }
      }
    } catch {
      this.logger.warn('Could not process pending Admin review syncs.');
    } finally {
      this.reviewSyncRunning = false;
    }
  }

  private async reconcileStaleSession(session: any, targetStatus: 'cancelled' | 'completed' | 'no_show', endedAt: Date, reason: string) {
    if (!this.prisma?.session?.update) return false;
    try {
      await this.prisma.session.update({
        where: { id: session.id },
        data:
          targetStatus === 'completed'
            ? {
                status: 'completed',
                checkOutTime: session.checkOutTime ?? endedAt,
                completedAt: session.completedAt ?? endedAt,
              }
            : targetStatus === 'no_show'
              ? {
                  status: 'no_show',
                  noShowAt: session.noShowAt ?? endedAt,
                  cancelReason: session.cancelReason ?? reason,
                  cancelledBy: session.cancelledBy ?? 'system',
                }
              : {
                  status: 'cancelled',
                  cancelReason: session.cancelReason ?? reason,
                  cancelledBy: session.cancelledBy ?? 'system',
                },
      });
      if (
        (targetStatus === 'cancelled' || targetStatus === 'no_show') &&
        session.requestId &&
        this.prisma?.bookingRequest?.updateMany
      ) {
        await this.prisma.bookingRequest.updateMany({
          where: { id: session.requestId, status: { notIn: ['cancelled', 'declined', 'expired'] } },
          data: { status: targetStatus === 'no_show' ? 'expired' : 'cancelled' },
        });
      }
      if (session.requestId) {
        const eventIso = endedAt.toISOString();
        await this.notifyCustomerBackendOfSessionUpdate(session.requestId, {
          status: targetStatus === 'no_show' ? 'cancelled' : targetStatus,
          sessionId: session.id,
          companionSessionId: session.id,
          eventTimestamp: eventIso,
          ...(targetStatus === 'completed' ? { actualEndTime: eventIso, endedAt: eventIso } : {}),
          actorType: 'SYSTEM',
          actorId: 'system-stale-reconcile',
          endedByActorType: 'SYSTEM',
          endedByActorId: 'system-stale-reconcile',
          sourceEvent:
            targetStatus === 'completed'
              ? 'SYSTEM_AUTO_COMPLETED_OVERDUE'
              : targetStatus === 'no_show'
                ? 'SYSTEM_AUTO_NO_SHOW_EXPIRED'
                : 'SYSTEM_AUTO_CANCELLED_STALE',
        }).catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  private isSessionPaid(session: any): boolean {
    const p = String(session?.request?.paymentStatus ?? session?.paymentStatus ?? '').toLowerCase();
    return p === 'paid' || p === 'completed';
  }

  private upcomingSortWeight(session: any): number {
    const status = String(session?.status || '').toLowerCase();
    const paid = this.isSessionPaid(session);
    if (status === 'active' || status === 'extending') return 0;
    if ((status === 'checked_in' || status === 'pre_arrival') && paid) return 1;
    if (status === 'upcoming' && paid) return 2;
    if (status === 'checked_in' || status === 'pre_arrival') return 3;
    return 4;
  }

  private async reconcileIfStale(s: any, nowMs: number): Promise<'completed' | 'cancelled' | 'no_show' | null> {
    const STALE_ABANDONED_MS = 2 * 60 * 60 * 1000;
    const UNSTARTED_GRACE_MS = 15 * 60 * 1000;
    const status = String(s?.status || '').toLowerCase();
    const checkInOrCreatedMs = new Date(s?.checkInTime || s?.createdAt || 0).getTime();
    const scheduledEndMs = new Date(s?.scheduledEnd || 0).getTime();
    const startedMs = new Date(s?.checkInTime || s?.scheduledStart || s?.createdAt || 0).getTime();
    const totalDurationMs = Math.max(15, Number(s?.durationMinutes || 60)) * 60_000;

    if (status === 'checked_in' && Number.isFinite(checkInOrCreatedMs) && checkInOrCreatedMs > 0) {
      if (nowMs - checkInOrCreatedMs > STALE_ABANDONED_MS) {
        const reconciled = await this.reconcileStaleSession(
          s,
          'cancelled',
          new Date(checkInOrCreatedMs + STALE_ABANDONED_MS),
          'Stale unstarted check-in session expired',
        );
        return reconciled ? 'cancelled' : null;
      }
    }

    if ((status === 'upcoming' || status === 'pre_arrival') && Number.isFinite(scheduledEndMs) && scheduledEndMs > 0) {
      if (nowMs > scheduledEndMs + UNSTARTED_GRACE_MS) {
        const reconciled = await this.reconcileStaleSession(
          s,
          'no_show',
          new Date(scheduledEndMs + UNSTARTED_GRACE_MS),
          'Scheduled session window expired without check-in',
        );
        return reconciled ? 'no_show' : null;
      }
    }

    if ((status === 'active' || status === 'extending') && Number.isFinite(startedMs) && startedMs > 0) {
      const expectedEndMs = startedMs + totalDurationMs;
      if (nowMs - expectedEndMs > STALE_ABANDONED_MS) {
        const reconciled = await this.reconcileStaleSession(
          s,
          'completed',
          new Date(expectedEndMs),
          'Overdue active session auto-completed',
        );
        return reconciled ? 'completed' : null;
      }
    }

    return null;
  }

  // ── GET /companion/sessions/upcoming ─────────────────────────────────────
  async getUpcoming(companionId: string) {
    if (!this.internalBridgeService?.getCachedMasterBundle?.()) {
      await this.internalBridgeService?.getMasterDataBundle?.()?.catch?.(() => null);
    }
    const sessions = await this.prisma.session.findMany({
      where: {
        companionId,
        status: { in: ['upcoming', 'pre_arrival', 'checked_in', 'active', 'extending'] },
      },
      include: { request: { select: { paymentStatus: true, bookingRef: true } } },
      orderBy: { createdAt: 'desc' },
    });

    const nowMs = Date.now();
    const activeUpcoming: any[] = [];

    for (const s of sessions) {
      const reconciled = await this.reconcileIfStale(s, nowMs);
      if (reconciled) continue;
      activeUpcoming.push(s);
    }

    activeUpcoming.sort((a, b) => {
      const wDiff = this.upcomingSortWeight(a) - this.upcomingSortWeight(b);
      if (wDiff !== 0) return wDiff;
      const aPaid = this.isSessionPaid(a);
      const bPaid = this.isSessionPaid(b);
      if (aPaid !== bPaid) return aPaid ? -1 : 1;
      const aStart = new Date(a?.scheduledStart || 0).getTime();
      const bStart = new Date(b?.scheduledStart || 0).getTime();
      return aStart - bStart;
    });

    return activeUpcoming.map((s) => this.toSessionResponse(s));
  }

  // ── GET /companion/sessions/history ──────────────────────────────────────
  async getHistory(companionId: string, page = 1, limit = 20) {
    const [sessions, total] = await Promise.all([
      this.prisma.session.findMany({
        where: {
          companionId,
          status: { in: ['completed', 'cancelled', 'no_show', 'disputed'] },
        },
        include: { request: { select: { paymentStatus: true, bookingRef: true } } },
        orderBy: { scheduledStart: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.session.count({
        where: {
          companionId,
          status: { in: ['completed', 'cancelled', 'no_show', 'disputed'] },
        },
      }),
    ]);
    return {
      sessions: sessions.map(s => this.toSessionResponse(s)),
      total,
      page,
      limit,
      hasMore: page * limit < total,
    };
  }

  // ── GET /companion/sessions/:sessionId ────────────────────────────────────
  async getSession(companionId: string, sessionId: string) {
    if (!this.internalBridgeService?.getCachedMasterBundle?.()) {
      await this.internalBridgeService?.getMasterDataBundle?.()?.catch?.(() => null);
    }
    const cleanId = (sessionId || '').trim();
    const session = await this.prisma.session.findFirst({
      where: {
        companionId,
        OR: [{ id: cleanId }, { requestId: cleanId }],
      },
      include: { request: { select: { paymentStatus: true, bookingRef: true } } },
    });
    if (!session) throw new NotFoundException('Session not found');
    const reconciled = await this.reconcileIfStale(session, Date.now());
    return this.toSessionResponse(
      reconciled ? { ...session, status: reconciled } : session,
    );
  }

  // ── GET /companion/sessions/:sessionId/pass ───────────────────────────────
  async getSessionPass(companionId: string, sessionId: string) {
    const cleanId = (sessionId || '').trim();
    const session = await this.prisma.session.findFirst({
      where: {
        companionId,
        OR: [{ id: cleanId }, { requestId: cleanId }],
      },
      include: { request: { select: { bookingRef: true, paymentStatus: true, status: true } } },
    });
    if (!session) throw new NotFoundException('Session not found');
    const reconciled = await this.reconcileIfStale(session, Date.now());
    const effectiveStatus = String(reconciled || session.status || '').toLowerCase();
    if (['cancelled', 'no_show', 'completed', 'disputed', 'ended_early'].includes(effectiveStatus)) {
      throw new BadRequestException(`Digital pass is inactive because this session is ${effectiveStatus.replace('_', ' ')}.`);
    }
    const scheduledEndMs = new Date(session.scheduledEnd || 0).getTime();
    if (
      ['upcoming', 'pre_arrival'].includes(effectiveStatus) &&
      Number.isFinite(scheduledEndMs) &&
      scheduledEndMs > 0 &&
      Date.now() > scheduledEndMs + 15 * 60 * 1000
    ) {
      throw new BadRequestException('Digital pass has expired because the scheduled session window passed.');
    }
    if (session.request && !this.isSessionPaid(session)) {
      throw new BadRequestException('Digital pass is locked until the customer completes payment.');
    }
    return {
      sessionId: session.id,
      bookingRef: resolvePublicBookingRef(session.bookingRef ?? session.request?.bookingRef),
      sessionPassCode: null,
      status: effectiveStatus,
      venueName: session.venueName,
      venueArea: session.venueArea,
      venueMeetingPoint: session.venueMeetingPoint,
      scheduledStart: session.scheduledStart.toISOString(),
      customerInitials: session.customerInitials,
      category: session.category.toLowerCase(),
    };
  }

  // ── POST /companion/sessions/:sessionId/pre-arrival ───────────────────────
  // Companion marks they are on the way
  async markPreArrival(companionId: string, sessionId: string) {
    const session = await this.findSessionOrThrow(companionId, sessionId);
    this.guardTransition(session.status, 'pre_arrival');

    const updated = await this.prisma.session.update({
      where: { id: session.id },
      data: { status: 'pre_arrival' },
    });
    this.logger.log(`Session ${session.id} → pre_arrival`);
    return this.toSessionResponse({ ...updated, request: (updated as any)?.request ?? session?.request });
  }

  // ── POST /companion/sessions/:sessionId/checkin ───────────────────────────
  async checkIn(companionId: string, sessionId: string) {
    const session = await this.findSessionOrThrow(companionId, sessionId);
    const reconciled = await this.reconcileIfStale(session, Date.now());
    if (reconciled === 'no_show' || reconciled === 'cancelled') {
      throw new BadRequestException('This session window has expired and can no longer be checked in.');
    }
    if (['cancelled', 'no_show', 'completed', 'disputed'].includes(String(session.status || '').toLowerCase())) {
      throw new BadRequestException(`Cannot check in because this session is ${session.status}.`);
    }
    await this.assertBookingPaymentConfirmed(session);
    if (['checked_in', 'active', 'extending'].includes(session.status)) {
      return this.toSessionResponse(session);
    }
    const nowMs = Date.now();
    const scheduledStartMs = new Date(session.scheduledStart || 0).getTime();
    if (Number.isFinite(scheduledStartMs) && scheduledStartMs > 0 && nowMs < scheduledStartMs - 30 * 60 * 1000) {
      throw new BadRequestException('Check-in opens 30 minutes before the scheduled start time.');
    }
    this.guardTransition(session.status, 'checked_in');

    const updated = this.prisma.session.updateMany
      ? await (async () => {
          const claimed = await this.prisma.session.updateMany({
            where: { id: session.id, status: { in: ['upcoming', 'pre_arrival'] } },
            data: { status: 'checked_in', checkInTime: new Date(nowMs) },
          });
          if (!claimed.count) {
            throw new ConflictException('Session status changed before check-in completed (it may have been cancelled).');
          }
          return this.prisma.session.findUniqueOrThrow
            ? this.prisma.session.findUniqueOrThrow({ where: { id: session.id } })
            : { ...session, status: 'checked_in', checkInTime: new Date(nowMs) };
        })()
      : await this.prisma.session.update({
          where: { id: session.id, status: session.status },
          data: { status: 'checked_in', checkInTime: new Date(nowMs) },
        });
    this.logger.log(`Companion ${companionId} checked in to session ${session.id}`);

    // Create notification record
    await this.createNotification(companionId, 'session', 'Checked In at Venue', `You checked in at ${session.venueName}. Greet your customer!`, { sessionId: session.id });

    return this.toSessionResponse({ ...updated, request: (updated as any)?.request ?? session?.request });
  }

  // ── POST /companion/sessions/:sessionId/verify-customer ───────────────────
  async verifyCustomer(companionId: string, sessionId: string, passCode: string) {
    const session = await this.findSessionOrThrow(companionId, sessionId);
    const reconciled = await this.reconcileIfStale(session, Date.now());
    if (reconciled === 'no_show' || reconciled === 'cancelled') {
      throw new BadRequestException('This session window has expired and can no longer be started.');
    }
    if (['cancelled', 'no_show', 'completed', 'disputed'].includes(String(session.status || '').toLowerCase())) {
      throw new BadRequestException(`Cannot start session because this session is ${session.status}.`);
    }
    await this.assertBookingPaymentConfirmed(session);

    const nowMs = Date.now();
    const scheduledStartMs = new Date(session.scheduledStart || 0).getTime();
    if (
      session.status !== 'active' &&
      Number.isFinite(scheduledStartMs) &&
      scheduledStartMs > 0 &&
      nowMs < scheduledStartMs - 30 * 60 * 1000
    ) {
      throw new BadRequestException('Session check-in and start open 30 minutes before the scheduled start time.');
    }

    const cleanInput = typeof passCode === 'string' ? passCode.trim() : '';
    const cleanSessionPass = (session.sessionPassCode || '').trim();

    if (!cleanSessionPass || cleanInput !== cleanSessionPass) {
      throw new BadRequestException('Invalid session pass code');
    }

    // Idempotent: If already active, re-sync safely with persisted timestamp and return
    if (session.status === 'active') {
      if (session.requestId) {
        const startedIso = (session.checkInTime || session.updatedAt || new Date()).toISOString();
        await this.notifyCustomerBackendOfSessionUpdate(session.requestId, {
          status: 'in_progress',
          sessionId: session.id,
          companionSessionId: session.id,
          startedAt: startedIso,
          eventTimestamp: startedIso,
          actorType: 'COMPANION',
          actorId: companionId,
          sourceEvent: 'COMPANION_STARTED_SESSION',
        }).catch(() => this.logger.warn('Failed to sync session start to Customer Backend.'));
      }
      return { ...this.toSessionResponse(session), verified: true };
    }

    this.guardTransition(session.status, 'active');

    const sessionStartTime = new Date();
    const authoritativeEnd = new Date(
      sessionStartTime.getTime() + Math.max(15, Number(session.durationMinutes || 60)) * 60_000,
    );

    const updated = await this.prisma.session.update({
      where: { id: session.id, status: session.status },
      data: {
        status: 'active',
        checkInTime: sessionStartTime,
        endsAt: authoritativeEnd,
        scheduledEnd: authoritativeEnd,
        version: { increment: 1 },
      } as any,
    });

    // Notify companion — session is now LIVE
    await this.createNotification(
      companionId, 'session',
      'Session Started! 🎉',
      `Your session with ${session.customerInitials} is now active. Have a great time!`,
      { sessionId: session.id },
    );

    // S2S cross-backend sync to Customer Backend
    if (session.requestId) {
      const startedIso = sessionStartTime.toISOString();
      const endedIso = authoritativeEnd.toISOString();
      await this.notifyCustomerBackendOfSessionUpdate(session.requestId, {
        status: 'in_progress',
        sessionId: session.id,
        companionSessionId: session.id,
        startedAt: startedIso,
        newStart: startedIso,
        newEnd: endedIso,
        eventTimestamp: startedIso,
        actorType: 'COMPANION',
        actorId: companionId,
        sourceEvent: 'COMPANION_STARTED_SESSION',
      }).catch(() => this.logger.warn('Failed to sync session start to Customer Backend.'));
    }

    return { ...this.toSessionResponse({ ...updated, request: (updated as any)?.request ?? session?.request }), verified: true };
  }

  // ── POST /companion/sessions/:sessionId/verify-selfie ─────────────────────
  async verifyBySelfie(companionId: string, sessionId: string, _selfieUrl?: string) {
    await this.findSessionOrThrow(companionId, sessionId);
    throw new BadRequestException('Enter the customer session code to start the session.');
  }

  // ── POST /companion/sessions/:sessionId/extend/request ───────────────────
  async requestExtension(_companionId: string, _sessionId: string, extraMinutes: number) {
    if (extraMinutes < 15 || extraMinutes > 180) {
      throw new BadRequestException('Extension must be 15–180 minutes');
    }
    throw new ServiceUnavailableException(
      'Direct extension mutation is disabled. Customers initiate extensions and Companion responds via /extensions/:extId/respond; timers update only after verified payment.',
    );
  }

  // ── POST /companion/sessions/:sessionId/extend/confirm ────────────────────
  async confirmExtension(companionId: string, sessionId: string, extraMinutes: number) {
    return this.requestExtension(companionId, sessionId, extraMinutes);
  }

  // ── GET /companion/sessions/:sessionId/extensions ─────────────────────────
  async listExtensions(companionId: string, sessionId: string) {
    const session = await this.findSessionOrThrow(companionId, sessionId);
    const now = new Date();
    if ((this.prisma as any).sessionExtensionRequest?.findMany) {
      const overdue = await (this.prisma as any).sessionExtensionRequest.findMany({
        where: {
          sessionId: session.id,
          status: { in: ['PENDING', 'ACCEPTED', 'PAYMENT_PENDING'] },
          expiresAt: { lte: now },
        },
      });
      for (const row of overdue) {
        await (this.prisma as any).sessionExtensionRequest.updateMany({
          where: { id: row.id, status: row.status },
          data: { status: 'EXPIRED' },
        });
      }
      const rows = await (this.prisma as any).sessionExtensionRequest.findMany({
        where: { sessionId: session.id },
        orderBy: { createdAt: 'desc' },
        take: 20,
      });
      const formatted = rows.map((r: any) => ({
        id: r.id,
        sessionId: r.sessionId,
        bookingId: r.bookingId,
        companionId: r.companionId,
        customerId: r.customerId,
        customerInitials: r.customerInitials || session.customerInitials,
        extraMinutes: r.extraMinutes,
        priceAmount: Number(r.priceAmount),
        companionEarning: Number(r.companionEarning),
        currentEndTime: r.currentEndTime?.toISOString?.() ?? r.currentEndTime,
        proposedEndTime: r.proposedEndTime?.toISOString?.() ?? r.proposedEndTime,
        status: r.status,
        declineReason: r.declineReason ?? null,
        expiresAt: r.expiresAt?.toISOString?.() ?? r.expiresAt,
        respondedAt: r.respondedAt?.toISOString?.() ?? null,
        settledAt: r.settledAt?.toISOString?.() ?? null,
      }));
      const activeExtension =
        formatted.find((r: any) =>
          ['PENDING', 'ACCEPTED', 'PAYMENT_PENDING'].includes(r.status),
        ) ?? null;
      return {
        serverTime: now.toISOString(),
        session: this.toSessionResponse(session),
        activeExtension,
        extensions: formatted,
      };
    }
    return {
      serverTime: now.toISOString(),
      session: this.toSessionResponse(session),
      activeExtension: null,
      extensions: [],
    };
  }

  // ── POST /companion/sessions/:sessionId/extensions/:extId/respond ─────────
  async respondToExtension(
    companionId: string,
    sessionId: string,
    extId: string,
    action: 'accept' | 'decline',
    reason?: string,
  ) {
    if (!['accept', 'decline'].includes(action)) {
      throw new BadRequestException('action must be accept or decline');
    }
    const session = await this.findSessionOrThrow(companionId, sessionId);
    if (!['active', 'extending'].includes(session.status)) {
      throw new ConflictException('Only an active session can accept an extension.');
    }
    const bookingId = session.requestId || session.id;
    const customerBackendUrl = (process.env.CUSTOMER_API_URL || '').trim().replace(/\/+$/, '');
    const internalToken = (process.env.INTERNAL_SERVICE_SECRET || '').trim();
    if (!customerBackendUrl || !internalToken) {
      throw new ServiceUnavailableException('Extension approval service is not configured.');
    }

    const res = await fetch(
      `${customerBackendUrl}/api/v1/internal/sessions/${encodeURIComponent(bookingId)}/extensions/${encodeURIComponent(extId)}/respond`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-key': internalToken,
        },
        body: JSON.stringify({ action, companionId, reason }),
        signal: AbortSignal.timeout(12000),
      },
    );
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = body?.message || 'Could not record extension decision.';
      if (res.status === 404) throw new NotFoundException(msg);
      if (res.status === 409) throw new ConflictException(msg);
      if (res.status === 400) throw new BadRequestException(msg);
      throw new ServiceUnavailableException(msg);
    }

    const data = body?.data ?? body;
    const ext = data?.extension;
    if (ext && (this.prisma as any).sessionExtensionRequest?.upsert) {
      await (this.prisma as any).sessionExtensionRequest
        .upsert({
          where: { id: ext.id || extId },
          create: {
            id: ext.id || extId,
            sessionId: session.id,
            bookingId,
            companionId,
            customerId: session.customerId,
            customerInitials: session.customerInitials,
            extraMinutes: Number(ext.extraMinutes || 30),
            priceAmount: Number(ext.priceAmount || 0),
            companionEarning: Number(ext.companionEarning || 0),
            currentEndTime: ext.currentEndTime ? new Date(ext.currentEndTime) : session.scheduledEnd,
            proposedEndTime: ext.proposedEndTime ? new Date(ext.proposedEndTime) : session.scheduledEnd,
            status: ext.status || (action === 'accept' ? 'ACCEPTED' : 'DECLINED'),
            declineReason: ext.declineReason ?? reason ?? null,
            expiresAt: ext.expiresAt ? new Date(ext.expiresAt) : new Date(Date.now() + 300_000),
            respondedAt: ext.respondedAt ? new Date(ext.respondedAt) : new Date(),
          },
          update: {
            status: ext.status || (action === 'accept' ? 'ACCEPTED' : 'DECLINED'),
            declineReason: ext.declineReason ?? reason ?? null,
            ...(ext.expiresAt ? { expiresAt: new Date(ext.expiresAt) } : {}),
            respondedAt: ext.respondedAt ? new Date(ext.respondedAt) : new Date(),
          },
        })
        .catch(() => {});
    }

    const serverTime = new Date().toISOString();
    this.notificationsGateway?.emitSessionExtensionEvent?.(
      companionId,
      'session:extension_updated',
      { extension: ext, sessionId: session.id, bookingId, serverTime },
    );
    this.sessionGateway?.emitToSession(session.id, 'session:extension_updated', {
      extension: ext,
      sessionId: session.id,
      bookingId,
      serverTime,
    });

    return {
      extension: ext,
      session: this.toSessionResponse(session),
      serverTime,
    };
  }

  private async expireOpenExtensionsForSession(session: any, reason: string) {
    if ((this.prisma as any).sessionExtensionRequest?.updateMany) {
      await (this.prisma as any).sessionExtensionRequest
        .updateMany({
          where: {
            sessionId: session.id,
            status: { in: ['PENDING', 'ACCEPTED', 'PAYMENT_PENDING'] },
          },
          data: { status: 'EXPIRED', declineReason: reason },
        })
        .catch(() => {});
    }
    const bookingId = session.requestId;
    const customerBackendUrl = (process.env.CUSTOMER_API_URL || '').trim().replace(/\/+$/, '');
    const internalToken = (process.env.INTERNAL_SERVICE_SECRET || '').trim();
    if (bookingId && customerBackendUrl && internalToken) {
      void fetch(
        `${customerBackendUrl}/api/v1/internal/sessions/${encodeURIComponent(bookingId)}/extensions/reconcile-ended`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-service-key': internalToken,
          },
          body: JSON.stringify({ reason }),
          signal: AbortSignal.timeout(5000),
        },
      ).catch(() => {});
    }
  }

  private classifyEarlyEndCategory(
    reason?: string,
    explicitCategory?: string,
  ): 'voluntary' | 'safety_emergency' | 'customer_request' | 'mutual_agreement' {
    const allowed = ['voluntary', 'safety_emergency', 'customer_request', 'mutual_agreement'];
    if (explicitCategory && allowed.includes(explicitCategory)) {
      return explicitCategory as any;
    }
    const text = String(reason || '').toLowerCase();
    if (/safety|emergenc|unsafe|harass|threat|assault|danger|medical|sos/.test(text)) {
      return 'safety_emergency';
    }
    if (/customer[_\s-]*request|client[_\s-]*request|customer[_\s-]*asked|client[_\s-]*asked/.test(text)) {
      return 'customer_request';
    }
    if (/mutual/.test(text)) {
      return 'mutual_agreement';
    }
    return 'voluntary';
  }

  private async holdUnpaidEarningsForSession(sessionId: string) {
    try {
      await this.prisma.earningsTransaction?.updateMany?.({
        where: {
          sessionId,
          status: { in: ['pending_review', 'approved', 'payout_eligible'] },
        },
        data: { status: 'on_hold' },
      });
    } catch {
      // Non-fatal defensive hold
    }
  }

  // ── POST /companion/sessions/:sessionId/end-early ─────────────────────────
  async endEarly(
    companionId: string,
    sessionId: string,
    reason?: string,
    endCategory?: 'voluntary' | 'safety_emergency' | 'customer_request' | 'mutual_agreement',
    details?: string,
  ) {
    const session = await this.findSessionOrThrow(companionId, sessionId);
    // Idempotent repeated tap guard: terminal states never trigger duplicate earnings or refunds.
    if (['cancelled', 'disputed', 'completed'].includes(session.status)) {
      return this.toSessionResponse(session);
    }
    if (!['active', 'extending'].includes(session.status)) {
      throw new BadRequestException('No active session');
    }

    const category = this.classifyEarlyEndCategory(reason, endCategory);
    const isVoluntary = category === 'voluntary';
    const targetStatus = isVoluntary ? 'cancelled' : 'disputed';
    const now = new Date();
    const baseReason = String(reason || (isVoluntary ? 'Voluntary early end' : category)).trim();
    const fullReason = details?.trim() ? `${baseReason}: ${details.trim().slice(0, 400)}` : baseReason;

    // Atomic conditional transition prevents concurrent double-tap races.
    let updated: any;
    if (typeof this.prisma.session.updateMany === 'function') {
      const claim = await this.prisma.session.updateMany({
        where: { id: session.id, status: { in: ['active', 'extending'] } },
        data: {
          status: targetStatus,
          checkOutTime: now,
          completedAt: now,
          confirmedEarning: 0,
          cancelledBy: 'companion',
          cancelReason: fullReason,
          notes: isVoluntary
            ? `Voluntary early end (${fullReason}) — ₹0 earning, payout blocked, 100% customer refund initiated.`
            : `Early end settlement review (${category}: ${fullReason}) — payout on hold pending Admin review.`,
        } as any,
      });
      if (!claim.count) {
        const latest = await this.findSessionOrThrow(companionId, sessionId);
        return this.toSessionResponse(latest);
      }
      updated = await this.prisma.session.findUnique({ where: { id: session.id } });
    } else {
      updated = await this.prisma.session.update({
        where: { id: session.id, status: session.status },
        data: {
          status: targetStatus,
          checkOutTime: now,
          completedAt: now,
          confirmedEarning: 0,
          cancelledBy: 'companion',
          cancelReason: fullReason,
          notes: isVoluntary
            ? `Voluntary early end (${fullReason}) — ₹0 earning, payout blocked, 100% customer refund initiated.`
            : `Early end settlement review (${category}: ${fullReason}) — payout on hold pending Admin review.`,
        } as any,
      });
    }

    // NEVER credit estimatedTotal or finalize ordinary earnings on voluntary cancel or unreviewed early end.
    await this.holdUnpaidEarningsForSession(session.id);

    await this.createNotification(
      companionId,
      'session',
      isVoluntary ? 'Session Ended Early — ₹0 Earning' : 'Early End Recorded — Settlement Review',
      isVoluntary
        ? 'You ended this session voluntarily. The customer will receive a full refund and your earning for this session is ₹0 (payout blocked).'
        : category === 'safety_emergency'
          ? 'Your safety comes first. Immediate exit recorded and sent for separate settlement review.'
          : 'Your early end reason has been recorded for separate settlement review. Payout is held until review completes.',
      { sessionId: session.id, endCategory: category },
    );

    void this.expireOpenExtensionsForSession(
      updated,
      isVoluntary ? 'early_end_voluntary' : `early_end_${category}`,
    ).catch(() => {});

    // S2S cross-backend sync to Customer Backend
    if (session.requestId) {
      const endedIso = now.toISOString();
      await this.notifyCustomerBackendOfSessionUpdate(session.requestId, {
        status: targetStatus,
        sessionId: session.id,
        companionSessionId: session.id,
        startedAt: (updated?.checkInTime || session.scheduledStart)?.toISOString?.(),
        endedAt: endedIso,
        eventTimestamp: endedIso,
        actorType: 'COMPANION',
        actorId: companionId,
        endedByActorType: 'COMPANION',
        endedByActorId: companionId,
        reason: fullReason,
        endCategory: category,
        companionEarnings: 0,
        sourceEvent: isVoluntary
          ? 'COMPANION_ENDED_EARLY_VOLUNTARY'
          : 'COMPANION_ENDED_EARLY_REVIEW',
      }).catch(() => this.logger.warn('Failed to sync early end to Customer Backend.'));
    }
    this.locationConsentRevokedSessions.add(session.id);
    this.lastValidPingBySession.delete(session.id);
    this.notifyAdminLocationStop(session.requestId || session.id, companionId, 'session_ended_early').catch(() => {});

    return {
      ...this.toSessionResponse({ ...updated, request: (updated as any)?.request ?? session?.request }),
      endCategory: category,
      confirmedEarning: 0,
      payoutBlocked: true,
      customerRefundMode: isVoluntary ? 'full_refund_100' : 'settlement_review',
    };
  }

  // ── POST /companion/sessions/:sessionId/cancel ────────────────────────────
  async cancelSession(companionId: string, sessionId: string, reason: string, details?: string) {
    const session = await this.findSessionOrThrow(companionId, sessionId);
    if (session.status === 'cancelled' || session.status === 'disputed') {
      return this.toSessionResponse(session);
    }
    this.guardTransition(session.status, 'cancelled');

    const category = this.classifyEarlyEndCategory(reason);
    const isVoluntary = category === 'voluntary';
    const cancelReasonFull = details ? `${reason}: ${details}` : reason;

    let updated: any;
    if (typeof this.prisma.session.updateMany === 'function') {
      const claim = await this.prisma.session.updateMany({
        where: { id: session.id, status: { notIn: ['cancelled', 'completed', 'disputed'] } },
        data: {
          status: 'cancelled',
          confirmedEarning: 0,
          cancelReason: cancelReasonFull,
          cancelledBy: 'companion',
        } as any,
      });
      if (!claim.count) {
        const latest = await this.findSessionOrThrow(companionId, sessionId);
        return this.toSessionResponse(latest);
      }
      updated = await this.prisma.session.findUnique({ where: { id: session.id } });
    } else {
      updated = await this.prisma.session.update({
        where: { id: session.id },
        data: {
          status: 'cancelled',
          confirmedEarning: 0,
          cancelReason: cancelReasonFull,
          cancelledBy: 'companion',
        } as any,
      });
    }

    await this.holdUnpaidEarningsForSession(session.id);

    await this.createNotification(
      companionId, 'session',
      isVoluntary ? 'Session Cancelled — ₹0 Earning' : 'Session Cancelled — Review Recorded',
      isVoluntary
        ? `Your session with ${session.customerInitials} was cancelled. Customer receives a 100% refund and your earning is ₹0.`
        : `Your session with ${session.customerInitials} was cancelled (${category}) and routed for separate settlement review.`,
      { sessionId: session.id, endCategory: category },
    );

    this.logger.log(`Session ${session.id} cancelled by companion ${companionId} (category=${category})`);
    void this.expireOpenExtensionsForSession(updated, 'session_cancelled').catch(() => {});

    // S2S cross-backend sync to Customer Backend
    if (session.requestId) {
      const endedIso = new Date().toISOString();
      await this.notifyCustomerBackendOfSessionUpdate(session.requestId, {
        status: 'cancelled',
        reason: cancelReasonFull,
        endCategory: category,
        companionEarnings: 0,
        sessionId: session.id,
        companionSessionId: session.id,
        endedAt: endedIso,
        eventTimestamp: endedIso,
        actorType: 'COMPANION',
        actorId: companionId,
        endedByActorType: 'COMPANION',
        endedByActorId: companionId,
        sourceEvent: isVoluntary ? 'COMPANION_CANCELLED_SESSION' : 'COMPANION_CANCELLED_REVIEW',
      }).catch(() => this.logger.warn('Failed to sync session cancellation to Customer Backend.'));
    }
    this.locationConsentRevokedSessions.add(session.id);
    this.lastValidPingBySession.delete(session.id);
    this.notifyAdminLocationStop(session.requestId || session.id, companionId, 'session_cancelled').catch(() => {});

    return {
      ...this.toSessionResponse({ ...updated, request: (updated as any)?.request ?? session?.request }),
      endCategory: category,
      confirmedEarning: 0,
      payoutBlocked: true,
      customerRefundMode: isVoluntary ? 'full_refund_100' : 'settlement_review',
    };
  }

  // ── GET /companion/sessions/:sessionId/cancellation-status ────────────────
  async getCancellationStatus(companionId: string, sessionId: string) {
    const session = await this.findSessionOrThrow(companionId, sessionId);
    return {
      sessionId: session.id,
      status: session.status.toLowerCase(),
      reviewStatus: session.status === 'cancelled' ? 'approved' : 'pending_review',
      cancelReason: session.cancelReason ?? null,
      cancelledBy: session.cancelledBy ?? null,
      submittedAt: session.updatedAt.toISOString(),
    };
  }

  // ── POST /companion/sessions/:sessionId/no-show ───────────────────────────
  async reportNoShow(companionId: string, sessionId: string) {
    const session = await this.findSessionOrThrow(companionId, sessionId);
    this.guardTransition(session.status, 'no_show');

    const updated = await this.prisma.session.update({
      where: { id: session.id },
      data: { status: 'no_show', noShowAt: new Date() },
    });

    await this.createNotification(
      companionId, 'session',
      'Customer No-Show Reported',
      `No-show reported for your session at ${session.venueName}. Our team will review within 24h.`,
      { sessionId: session.id },
    );
    this.locationConsentRevokedSessions.add(session.id);
    this.lastValidPingBySession.delete(session.id);
    this.notifyAdminLocationStop(session.requestId || session.id, companionId, 'session_no_show').catch(() => {});

    return this.toSessionResponse({ ...updated, request: (updated as any)?.request ?? session?.request });
  }

  // ── POST /companion/sessions/:sessionId/complete ──────────────────────────
  async completeSession(companionId: string, sessionId: string) {
    const session = await this.findSessionOrThrow(companionId, sessionId);
    if (session.status === 'completed') {
      if (session.requestId) {
        const endedIso = (session.checkOutTime || session.completedAt || session.updatedAt || new Date()).toISOString();
        await this.notifyCustomerBackendOfSessionUpdate(session.requestId, {
          status: 'completed',
          sessionId: session.id,
          companionSessionId: session.id,
          startedAt: (session.checkInTime || session.scheduledStart)?.toISOString?.(),
          endedAt: endedIso,
          eventTimestamp: endedIso,
          actorType: 'COMPANION',
          actorId: companionId,
          endedByActorType: 'COMPANION',
          endedByActorId: companionId,
          sourceEvent: 'COMPANION_COMPLETED_SESSION',
        }).catch(() => {});
      }
      return this.toSessionResponse(session);
    }
    const validStatuses = ['active', 'extending'];
    if (!validStatuses.includes(session.status)) throw new BadRequestException('Session is not active');

    const confirmed = Number(session.estimatedTotal);
    const completedAt = new Date();
    const updated = await this.prisma.session.update({
      where: { id: session.id, status: session.status },
      data: {
        status: 'completed',
        checkOutTime: completedAt,
        completedAt,
        confirmedEarning: confirmed,
      },
    });

    await this._finalizeEarnings(companionId, session.id, confirmed, session);
    void this.expireOpenExtensionsForSession(updated, 'session_completed').catch(() => {});

    // S2S cross-backend sync to Customer Backend
    if (session.requestId) {
      const endedIso = completedAt.toISOString();
      await this.notifyCustomerBackendOfSessionUpdate(session.requestId, {
        status: 'completed',
        sessionId: session.id,
        companionSessionId: session.id,
        startedAt: (updated.checkInTime || session.scheduledStart)?.toISOString?.(),
        endedAt: endedIso,
        eventTimestamp: endedIso,
        actorType: 'COMPANION',
        actorId: companionId,
        endedByActorType: 'COMPANION',
        endedByActorId: companionId,
        sourceEvent: 'COMPANION_COMPLETED_SESSION',
      }).catch(() => this.logger.warn('Failed to sync session completion to Customer Backend.'));
    }
    this.locationConsentRevokedSessions.add(session.id);
    this.lastValidPingBySession.delete(session.id);
    this.notifyAdminLocationStop(session.requestId || session.id, companionId, 'session_completed').catch(() => {});

    return this.toSessionResponse({ ...updated, request: (updated as any)?.request ?? session?.request });
  }

  // ── POST /companion/sessions/:sessionId/notes ─────────────────────────────
  async saveNotes(companionId: string, sessionId: string, notes: string = '', mood?: string, tags?: string[]) {
    const session = await this.findSessionOrThrow(companionId, sessionId);

    let finalNotes = (notes ?? '').trim();
    if (mood || (tags && tags.length > 0)) {
      const moodStr = mood ? `[Mood: ${mood}] ` : '';
      const tagsStr = tags && tags.length > 0 ? `[Tags: ${tags.join(', ')}]\n` : '';
      finalNotes = `${moodStr}${tagsStr}${finalNotes}`.trim();
    }

    const updated = await this.prisma.session.update({
      where: { id: session.id },
      data: { notes: finalNotes },
    });
    return this.toSessionResponse({ ...updated, request: (updated as any)?.request ?? session?.request });
  }

  // ── POST /companion/sessions/:sessionId/rate-customer ─────────────────────
  async rateCustomer(
    companionId: string,
    sessionId: string,
    rating: number,
    feedback?: string,
    highlights?: string[],
  ) {
    if (rating < 1 || rating > 5) throw new BadRequestException('Rating must be 1–5');
    const session = await this.findSessionOrThrow(companionId, sessionId);
    await this.prisma.session.update({
      where: { id: session.id },
      data: {
        customerRating: rating,
        customerFeedback: feedback,
        customerRatingHighlights: highlights || [],
        adminReviewSyncAttemptedAt: new Date(),
      },
    });

    const bookingId = session.requestId || session.id;

    // Notify Customer Backend (S2S)
    await this.notifyCustomerBackendOfSessionUpdate(bookingId, {
      status: 'customer_rated',
      customerRating: rating,
      customerFeedback: feedback,
      highlights,
    }).catch(() => {});

    // Notify Admin Backend (S2S)
    const trimmedFeedback =
      typeof feedback === 'string' && feedback.trim().length > 0 ? feedback.trim() : undefined;
    const tagCodes = Array.isArray(highlights)
      ? highlights.filter((t: unknown): t is string => typeof t === 'string' && t.trim().length > 0)
      : [];
    void this.notifyAdminBackendOfReview({
      bookingId,
      byCompanionId: companionId,
      toCustomerId: session.customerId,
      rating,
      ...(trimmedFeedback !== undefined ? { text: trimmedFeedback } : {}),
      tagCodes,
    }).then(() => this.prisma.session.update({
      where: { id: session.id },
      data: { adminReviewSyncedAt: new Date() },
    })).catch(() => {
      this.logger.warn('Companion rating is queued for Admin sync retry.');
    });

    return { sessionId, customerRating: rating, message: 'Customer rated successfully' };
  }

  // ── IN-SESSION COMMUNICATIONS & TRACKING ───────────────────────────────────
  async getChatHistory(companionId: string, sessionId: string) {
    const session = await this.findSessionOrThrow(companionId, sessionId);
    const bookingId = session.requestId || session.id;
    const customerBackendUrl = (process.env.CUSTOMER_API_URL || 'http://customer-backend:4002').replace(/\/+$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;

    if (!internalSecret) {
      this.logger.warn('INTERNAL_SERVICE_SECRET not configured for chat history');
      return [];
    }

    try {
      // 1. Get or create conversation via S2S
      const convRes = await fetch(
        `${customerBackendUrl}/api/v1/internal/chat/companion/${companionId}/booking/${bookingId}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Service-Key': internalSecret,
          },
          signal: AbortSignal.timeout(12000),
        },
      );

      if (!convRes.ok) {
        this.logger.warn(`Failed to get conversation for booking ${bookingId}: ${convRes.status}`);
        return [];
      }

      const convData = await convRes.json();
      const convPayload = convData.data || convData;
      const conversationId = convPayload.id || convPayload.conversationId;

      // 2. Fetch messages from canonical store
      const msgRes = await fetch(
        `${customerBackendUrl}/api/v1/internal/chat/companion/${companionId}/conversations/${conversationId}/messages`,
        {
          method: 'GET',
          headers: {
            'X-Internal-Service-Key': internalSecret,
          },
          signal: AbortSignal.timeout(12000),
        },
      );

      if (!msgRes.ok) {
        this.logger.warn(`Failed to fetch messages for conversation ${conversationId}: ${msgRes.status}`);
        return [];
      }

      const msgData = await msgRes.json();
      const msgPayload = msgData.data || msgData;
      const rawList = Array.isArray(msgPayload)
        ? msgPayload
        : Array.isArray(msgPayload.data)
        ? msgPayload.data
        : Array.isArray(msgPayload.messages)
        ? msgPayload.messages
        : [];
      return rawList.map((m: any) => ({
        id: m.id,
        clientMessageId: m.clientMessageId,
        conversationId,
        senderId: m.senderId,
        senderType: m.senderType,
        sender: m.senderType === 'companion' ? 'companion' : 'customer',
        senderName: m.senderName,
        text: m.text,
        attachmentUrl: m.attachmentUrl,
        attachmentType: m.attachmentType,
        isRead: Boolean(m.isRead),
        deliveredAt: m.deliveredAt || null,
        readAt: m.readAt || null,
        editedAt: m.editedAt || null,
        isDeleted: Boolean(m.isDeleted),
        deletedAt: m.deletedAt || null,
        status: m.isDeleted
          ? 'deleted'
          : m.readAt || m.isRead
          ? 'read'
          : m.deliveredAt
          ? 'delivered'
          : m.status || 'sent',
        timestamp: m.createdAt,
        createdAt: m.createdAt,
      }));
    } catch (err: any) {
      this.logger.error(`Error fetching chat history from customer backend: ${err.message}`);
      return [];
    }
  }

  async sendChatMessage(
    companionId: string,
    sessionId: string,
    input:
      | string
      | {
          text?: string;
          attachmentUrl?: string;
          attachmentType?: string;
          clientMessageId?: string;
        },
    optionsOrClientId?: string | { clientMessageId?: string; skipGatewayEmit?: boolean },
  ) {
    const opts = typeof optionsOrClientId === 'string'
      ? { clientMessageId: optionsOrClientId }
      : (optionsOrClientId || {});
    const skipGatewayEmit = !!opts.skipGatewayEmit;
    const session = await this.findSessionOrThrow(companionId, sessionId);
    if (!['upcoming', 'pre_arrival', 'checked_in', 'active', 'extending'].includes(session.status)) {
      throw new BadRequestException('Session is not active for messaging');
    }
    const payload = typeof input === 'string' ? { text: input, clientMessageId: opts.clientMessageId } : (input || {});
    const text = payload.text?.trim() || (payload.attachmentUrl ? '[Attachment]' : '');
    const attachmentUrl = payload.attachmentUrl?.trim() || undefined;
    const attachmentType = payload.attachmentType?.trim() || (attachmentUrl ? 'image' : undefined);
    const clientMessageId =
      payload.clientMessageId ||
      opts.clientMessageId ||
      `comp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    if (!text && !attachmentUrl) {
      throw new BadRequestException('Message text or attachment is required');
    }

    const bookingId = session.requestId || session.id;
    const customerBackendUrl = (process.env.CUSTOMER_API_URL || 'http://customer-backend:4002').replace(/\/+$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;

    if (!internalSecret) {
      throw new ServiceUnavailableException('Chat service is temporarily unconfigured');
    }

    // 1. Ensure conversation exists
    const convRes = await fetch(
      `${customerBackendUrl}/api/v1/internal/chat/companion/${companionId}/booking/${bookingId}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': internalSecret,
        },
        signal: AbortSignal.timeout(12000),
      },
    );

    if (!convRes.ok) {
      throw new BadRequestException('Failed to establish booking conversation with customer service');
    }

    const convData = await convRes.json();
    const convPayload = convData.data || convData;
    const conversationId = convPayload.id || convPayload.conversationId;

    // 2. Persist message in canonical database
    const msgRes = await fetch(
      `${customerBackendUrl}/api/v1/internal/chat/companion/${companionId}/conversations/${conversationId}/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': internalSecret,
        },
        body: JSON.stringify({
          text,
          attachmentUrl,
          attachmentType,
          clientMessageId,
        }),
        signal: AbortSignal.timeout(12000),
      },
    );

    if (!msgRes.ok) {
      const errText = await msgRes.text();
      throw new BadRequestException(`Failed to persist chat message: ${errText}`);
    }

    const savedMsgRaw = await msgRes.json();
    const savedMsg = savedMsgRaw.data || savedMsgRaw;
    const resultMsg = {
      id: savedMsg.id,
      clientMessageId: savedMsg.clientMessageId || clientMessageId,
      conversationId,
      senderId: companionId,
      senderType: 'companion',
      sender: 'companion',
      text: savedMsg.text,
      attachmentUrl: savedMsg.attachmentUrl || attachmentUrl,
      attachmentType: savedMsg.attachmentType || attachmentType,
      isRead: Boolean(savedMsg.isRead),
      deliveredAt: savedMsg.deliveredAt || null,
      readAt: savedMsg.readAt || null,
      editedAt: savedMsg.editedAt || null,
      isDeleted: Boolean(savedMsg.isDeleted),
      deletedAt: savedMsg.deletedAt || null,
      status: savedMsg.status || 'sent',
      timestamp: savedMsg.createdAt,
      createdAt: savedMsg.createdAt,
    };

    if (!skipGatewayEmit && this.sessionGateway) {
      this.sessionGateway.emitToSession(session.id, 'receive_message', resultMsg);
    }

    return resultMsg;
  }

  private async resolveCanonicalConversationId(companionId: string, sessionId: string) {
    const session = await this.findSessionOrThrow(companionId, sessionId);
    const bookingId = session.requestId || session.id;
    const customerBackendUrl = (process.env.CUSTOMER_API_URL || 'http://customer-backend:4002').replace(/\/+$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
    if (!internalSecret) {
      throw new ServiceUnavailableException('Chat service is temporarily unconfigured');
    }
    const convRes = await fetch(
      `${customerBackendUrl}/api/v1/internal/chat/companion/${companionId}/booking/${bookingId}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': internalSecret,
        },
        signal: AbortSignal.timeout(12000),
      },
    );
    if (!convRes.ok) {
      throw new BadRequestException('Failed to resolve conversation with customer service');
    }
    const convData = await convRes.json();
    const convPayload = convData.data || convData;
    const conversationId = convPayload.id || convPayload.conversationId;
    return { session, conversationId, customerBackendUrl, internalSecret };
  }

  async markChatDelivered(companionId: string, sessionId: string, messageIds?: string[]) {
    const { conversationId, customerBackendUrl, internalSecret } =
      await this.resolveCanonicalConversationId(companionId, sessionId);
    const res = await fetch(
      `${customerBackendUrl}/api/v1/internal/chat/companion/${companionId}/conversations/${conversationId}/delivered`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': internalSecret,
        },
        body: JSON.stringify({ messageIds }),
        signal: AbortSignal.timeout(8000),
      },
    );
    return res.ok ? res.json() : { success: false };
  }

  async markChatRead(companionId: string, sessionId: string) {
    const { conversationId, customerBackendUrl, internalSecret } =
      await this.resolveCanonicalConversationId(companionId, sessionId);
    const res = await fetch(
      `${customerBackendUrl}/api/v1/internal/chat/companion/${companionId}/conversations/${conversationId}/read`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': internalSecret,
        },
        signal: AbortSignal.timeout(8000),
      },
    );
    return res.ok ? res.json() : { success: false };
  }

  async editChatMessage(companionId: string, sessionId: string, messageId: string, text: string) {
    const cleanText = String(text || '').trim();
    if (!cleanText) throw new BadRequestException('Message text cannot be empty');
    const { session, conversationId, customerBackendUrl, internalSecret } =
      await this.resolveCanonicalConversationId(companionId, sessionId);
    const res = await fetch(
      `${customerBackendUrl}/api/v1/internal/chat/companion/${companionId}/conversations/${conversationId}/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': internalSecret,
        },
        body: JSON.stringify({ text: cleanText }),
        signal: AbortSignal.timeout(12000),
      },
    );
    if (!res.ok) {
      const errJson = await res.json().catch(() => null);
      throw new BadRequestException(errJson?.message || 'Unable to edit message');
    }
    const json = await res.json();
    const message = json?.data || json;
    this.sessionGateway?.emitToSession(session.id, 'message_edited', {
      conversationId,
      sessionId: session.id,
      message,
    });
    return message;
  }

  async deleteChatMessage(companionId: string, sessionId: string, messageId: string) {
    const { session, conversationId, customerBackendUrl, internalSecret } =
      await this.resolveCanonicalConversationId(companionId, sessionId);
    const res = await fetch(
      `${customerBackendUrl}/api/v1/internal/chat/companion/${companionId}/conversations/${conversationId}/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'DELETE',
        headers: {
          'X-Internal-Service-Key': internalSecret,
        },
        signal: AbortSignal.timeout(12000),
      },
    );
    if (!res.ok) {
      const errJson = await res.json().catch(() => null);
      throw new BadRequestException(errJson?.message || 'Unable to unsend message');
    }
    const json = await res.json();
    const payload = json?.data || json;
    this.sessionGateway?.emitToSession(session.id, 'message_deleted', {
      ...payload,
      conversationId,
      sessionId: session.id,
    });
    return payload;
  }

  async getCallToken(companionId: string, sessionId: string) {
    const session = await this.findSessionOrThrow(companionId, sessionId);
    if (!['upcoming', 'pre_arrival', 'checked_in', 'active', 'extending'].includes(session.status)) {
      throw new BadRequestException('Session is not active');
    }
    const callToken = Buffer.from(JSON.stringify({ sessionId: session.id, companionId, ts: Date.now() })).toString('base64url');
    return { token: callToken, channel: `session-${session.id}` };
  }

  getIceServers() {
    return { iceServers: resolveConfiguredIceServers() };
  }

  getPendingIncomingCall(companionId: string) {
    return { pendingCall: getPendingCompanionCall(companionId) };
  }

  async relayCallSignal(
    companionId: string,
    sessionId: string,
    payload: { callId: string; event: string; data?: any },
  ) {
    if (!payload?.callId || !payload?.event) {
      throw new BadRequestException('callId and event are required');
    }
    const isCleanupEvent = [
      'call_accept',
      'call_decline',
      'call_end',
      'call_busy',
      'call_missed',
      'call_cancel',
      'call_expired',
    ].includes(payload.event);
    if (isCleanupEvent) {
      clearPendingCompanionCall(companionId, payload.callId);
    }
    const session = await this.findSessionOrThrow(companionId, sessionId);
    const allowAfterTerminal = ['call_end', 'call_cancel', 'call_decline', 'call_busy', 'call_missed', 'call_expired'].includes(payload.event);
    if (
      !allowAfterTerminal &&
      !['upcoming', 'pre_arrival', 'checked_in', 'active', 'extending'].includes(session.status)
    ) {
      throw new BadRequestException('Calls are only available on active or upcoming paid sessions');
    }

    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      select: { displayName: true },
    });

    const customerBackendUrl = (process.env.CUSTOMER_API_URL || 'http://customer-backend:4002').replace(/\/+$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
    if (!internalSecret) {
      throw new ServiceUnavailableException('Call service is temporarily unconfigured');
    }

    const bookingId = session.requestId || session.id;
    const signal = {
      callId: payload.callId,
      event: payload.event,
      bookingId,
      sessionId: session.id,
      companionId,
      customerId: session.customerId,
      fromRole: 'companion',
      fromId: companionId,
      fromName: companion?.displayName || 'Companion',
      data: payload.data ?? null,
      timestamp: new Date().toISOString(),
    };

    const res = await fetch(`${customerBackendUrl}/api/v1/internal/chat/calls/relay`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': internalSecret,
      },
      body: JSON.stringify({
        customerId: session.customerId,
        bookingId,
        signal,
      }),
      signal: AbortSignal.timeout(12000),
    });

    return { relayed: res.ok, callId: payload.callId, event: payload.event };
  }

  private async notifyAdminLocationStop(bookingId: string, companionId: string, reason: string) {
    const adminBackendUrl = (process.env.ADMIN_API_URL || '').replace(/\/+$/, '');
    const internalToken = process.env.INTERNAL_SERVICE_SECRET;
    if (!adminBackendUrl || !internalToken) return false;
    try {
      const res = await fetch(`${adminBackendUrl}/api/internal/sessions/location/stop`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-key': internalToken,
        },
        body: JSON.stringify({
          bookingId,
          userId: companionId,
          userType: 'COMPANION',
          reason,
        }),
        signal: AbortSignal.timeout(8000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async updateLocation(companionId: string, sessionId: string, dto: UpdateSessionLocationDto) {
    const session = await this.findSessionOrThrow(companionId, sessionId);
    if (!['pre_arrival', 'checked_in', 'active', 'extending'].includes(session.status)) {
      this.lastValidPingBySession.delete(session.id);
      this.locationConsentRevokedSessions.add(session.id);
      throw new ConflictException('Live location sharing is restricted to active sessions.');
    }
    if (dto.consentGranted === false) {
      this.lastValidPingBySession.delete(session.id);
      this.locationConsentRevokedSessions.add(session.id);
      return this.stopLocationSharing(companionId, sessionId, 'consent_revoked');
    }
    if (this.locationConsentRevokedSessions.has(session.id)) {
      throw new ConflictException('Live location sharing was revoked or stopped for this session.');
    }
    if (dto.consentGranted !== true) {
      throw new BadRequestException('Explicit live location sharing consent is required.');
    }

    const latitude = dto.latitude ?? dto.lat;
    const longitude = dto.longitude ?? dto.lng;
    if (
      typeof latitude !== 'number' ||
      !Number.isFinite(latitude) ||
      Math.abs(latitude) > 90 ||
      typeof longitude !== 'number' ||
      !Number.isFinite(longitude) ||
      Math.abs(longitude) > 180
    ) {
      throw new BadRequestException('Valid GPS latitude and longitude are required.');
    }

    const pingDate = dto.timestamp ? new Date(dto.timestamp) : new Date();
    if (!Number.isFinite(pingDate.getTime())) {
      throw new BadRequestException('Invalid location timestamp.');
    }
    const pingMs = pingDate.getTime();
    const rolePingKey = `${session.id}:companion`;
    const prevMs = this.lastLocationTimestampBySession.get(rolePingKey) ?? 0;
    if (pingMs <= prevMs) {
      return {
        success: true,
        accepted: false,
        reason: 'stale_or_out_of_order_ping',
        timestamp: pingDate.toISOString(),
      };
    }

    const adminBackendUrl = (process.env.ADMIN_API_URL || '').replace(/\/+$/, '');
    const internalToken = process.env.INTERNAL_SERVICE_SECRET;
    if (!adminBackendUrl || !internalToken) {
      throw new ServiceUnavailableException('Admin safety telemetry service is not configured.');
    }

    const res = await fetch(`${adminBackendUrl}/api/internal/sessions/location/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-service-key': internalToken,
      },
      body: JSON.stringify({
        bookingId: session.requestId || session.id,
        userId: companionId,
        userType: 'COMPANION',
        latitude,
        longitude,
        accuracy: dto.accuracy,
        timestamp: pingDate.toISOString(),
        consentGranted: true,
        provider: dto.provider || 'gps',
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (res.status === 409) {
      throw new ConflictException('Location sharing is closed because this booking is no longer active.');
    }
    if (!res.ok) {
      throw new ServiceUnavailableException('Admin safety map did not confirm the live location update.');
    }

    this.lastLocationTimestampBySession.set(rolePingKey, pingMs);
    this.lastValidPingBySession.set(session.id, {
      latitude,
      longitude,
      accuracy: dto.accuracy ?? null,
      timestamp: pingDate.toISOString(),
      pingMs,
    });
    const adminAcceptedAt = new Date().toISOString();
    // Awaited bounded S2S relay to Customer booking-scoped Socket.IO room so sender sees honest delivery state.
    const customerApiUrl = (process.env.CUSTOMER_API_URL || '').replace(/\/+$/, '');
    const customerRelayConfigured = Boolean(customerApiUrl && internalToken);
    let customerDelivered = false;
    let customerDeliveredAt: string | null = null;
    if (customerRelayConfigured) {
      try {
        const relayRes = await fetch(`${customerApiUrl}/api/v1/internal/chat/location-relay`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-internal-service-key': internalToken },
          body: JSON.stringify({
            bookingId: session.requestId || session.id,
            userType: 'COMPANION',
            latitude,
            longitude,
            accuracy: dto.accuracy ?? null,
            timestamp: pingDate.toISOString(),
          }),
          signal: AbortSignal.timeout(4000),
        });
        customerDelivered = relayRes.ok;
        if (relayRes.ok) {
          customerDeliveredAt = new Date().toISOString();
        } else {
          this.logger.warn(`Customer location relay returned HTTP ${relayRes.status} for session ${session.id}`);
        }
      } catch {
        customerDelivered = false;
      }
    }
    return {
      success: true,
      accepted: customerRelayConfigured ? customerDelivered : true,
      adminAccepted: true,
      adminAcceptedAt,
      adminReceived: true,
      adminReceivedAt: adminAcceptedAt,
      customerDelivered,
      customerDeliveredAt,
      deliveryStatus: !customerRelayConfigured
        ? 'admin_only_customer_unconfigured'
        : customerDelivered
          ? 'delivered'
          : 'admin_only_customer_pending',
      lat: latitude,
      lng: longitude,
      latitude,
      longitude,
      accuracy: dto.accuracy ?? null,
      timestamp: pingDate.toISOString(),
    };
  }

  getLatestValidPing(sessionId: string) {
    if (this.locationConsentRevokedSessions.has(sessionId)) return null;
    return this.lastValidPingBySession.get(sessionId) ?? null;
  }

  async stopLocationSharing(companionId: string, sessionId: string, reason = 'stopped_by_user') {
    const session = await this.findSessionOrThrow(companionId, sessionId);
    this.locationConsentRevokedSessions.add(session.id);
    this.lastValidPingBySession.delete(session.id);
    const adminSynced = await this.notifyAdminLocationStop(
      session.requestId || session.id,
      companionId,
      reason,
    );
    const customerApiUrl = (process.env.CUSTOMER_API_URL || '').replace(/\/+$/, '');
    const internalToken = process.env.INTERNAL_SERVICE_SECRET;
    if (customerApiUrl && internalToken) {
      void fetch(`${customerApiUrl}/api/v1/internal/chat/location-relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-service-key': internalToken },
        body: JSON.stringify({
          bookingId: session.requestId || session.id,
          stopped: true,
          reason,
        }),
        signal: AbortSignal.timeout(4000),
      }).catch(() => {});
    }
    return {
      success: true,
      stopped: true,
      adminSynced,
      stoppedAt: new Date().toISOString(),
      message: 'Location sharing stopped early',
    };
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  /** Require verified booking payment when a session is linked to a booking request */
  private async assertBookingPaymentConfirmed(session: any) {
    let request = session?.request;
    if (!request && session?.requestId && this.prisma?.bookingRequest?.findUnique) {
      request = await this.prisma.bookingRequest.findUnique({
        where: { id: session.requestId },
        select: { paymentStatus: true, status: true },
      });
    }
    if (!request && session?.requestId) {
      throw new BadRequestException('Booking payment verification is unavailable for this session.');
    }
    if (request) {
      const payment = String(request.paymentStatus || '').toLowerCase();
      if (payment !== 'paid' && payment !== 'completed') {
        const reconciled = await this.reconcileBookingPaymentFromCustomer(session?.requestId);
        if (!reconciled) {
          throw new BadRequestException('Booking payment must be confirmed before starting this session.');
        }
      }
    }
  }

  /** Reconcile stale local paymentStatus against the authoritative Customer Backend S2S endpoint */
  private async reconcileBookingPaymentFromCustomer(requestId?: string | null): Promise<boolean> {
    if (!requestId) return false;
    const customerBackendUrl = process.env.CUSTOMER_API_URL?.trim().replace(/\/+$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET?.trim();
    if (!customerBackendUrl || !internalSecret || typeof fetch !== 'function') {
      return false;
    }
    try {
      const res = await fetch(
        `${customerBackendUrl}/api/v1/internal/bookings/${encodeURIComponent(requestId)}/payment-status`,
        {
          headers: {
            Accept: 'application/json',
            'X-Internal-Service-Key': internalSecret,
          },
          signal: AbortSignal.timeout(5000),
        },
      );
      if (!res.ok) return false;
      const body: any = await res.json();
      const data = body?.data ?? body;
      const remotePayment = String(data?.paymentStatus || '').toLowerCase();
      if (data?.found && (remotePayment === 'completed' || remotePayment === 'paid')) {
        if (this.prisma?.bookingRequest?.update) {
          await this.prisma.bookingRequest.update({
            where: { id: requestId },
            data: { paymentStatus: 'paid' },
          }).catch(() => {});
        }
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /** Guard invalid status transitions */
  private guardTransition(current: string, next: string) {
    const allowed = VALID_TRANSITIONS[current] ?? [];
    if (!allowed.includes(next)) {
      throw new BadRequestException(
        `Invalid transition: ${current} → ${next}. Allowed: ${allowed.join(', ') || 'none'}`,
      );
    }
  }

  private async findSessionOrThrow(companionId: string, sessionId: string) {
    const cleanId = (sessionId || '').trim();
    const session = await this.prisma.session.findFirst({
      where: {
        companionId,
        OR: [{ id: cleanId }, { requestId: cleanId }],
      },
      include: { request: { select: { paymentStatus: true, bookingRef: true } } },
    });
    if (!session) throw new NotFoundException('Session not found');
    return session;
  }

  /** Create DB notification + emit via WebSocket */
  private async createNotification(
    companionId: string,
    type: string,
    title: string,
    body: string,
    data?: Record<string, any>,
  ) {
    try {
      const route = data?.route || (data?.sessionId ? 'CPN_097_SessionDetail' : undefined);
      const params = data?.params || (data?.sessionId ? { sessionId: data.sessionId } : undefined);
      const enrichedData = data ? { ...data, ...(route ? { route, params } : {}) } : undefined;

      const notif = await this.prisma.notification.create({
        data: {
          companionId,
          type: type as any,
          title,
          body,
          data: enrichedData ? JSON.stringify(enrichedData) : undefined,
          isRead: false,
        },
      });
      // Also push via WebSocket for real-time updates
      this.notificationsGateway.emitNotification(companionId, {
        notificationId: notif.id,
        type,
        category: type,
        title,
        body,
        actionRoute: route ?? null,
        actionParams: params ?? null,
        data: enrichedData,
        createdAt: notif.createdAt.toISOString(),
      });

      if (data?.sessionId) {
        const current = await this.prisma.session.findFirst({
          where: { id: data.sessionId, companionId }, select: { status: true },
        });
        if (current) this.notificationsGateway.emitSessionUpdated(companionId, {
          sessionId: data.sessionId, status: current.status,
        });
      }
    } catch {
      this.logger.warn('Failed to create a session notification.');
    }
  }

  /** Called on session complete/end-early — creates EarningsTransaction + companion stats + notification */
  private async _finalizeEarnings(companionId: string, sessionId: string, confirmed: number, session: any) {
    // Check if earnings already created for this session (idempotent)
    const existingTx = await this.prisma.earningsTransaction.findFirst({
      where: { sessionId, type: 'session_earning' },
    });
    if (existingTx) return;

    await this.prisma.earningsTransaction.create({
      data: {
        companionId,
        sessionId,
        type: 'session_earning',
        status: 'pending_review',
        amount: confirmed,
        customerInitials: session.customerInitials,
        description: `Session: ${session.category.replace(/_/g, ' ')} — ${session.venueName}`,
        payoutEligibleAt: new Date(Date.now() + 48 * 60 * 60 * 1000), // 48h hold — matches earnings clearance & notification
      },
    });

    await this.prisma.companion.update({
      where: { id: companionId },
      data: { totalSessions: { increment: 1 } },
    });

    await this.createNotification(
      companionId, 'payout',
      `Session Completed — ₹${confirmed} Earned 🎉`,
      `Your earnings of ₹${confirmed} are now in 48h review. They'll be payout-eligible soon.`,
      { sessionId },
    );

    this.logger.log('Session finalized and earnings recorded.');
  }

  private resolveVenueCoords(
    venueId?: string | null,
    venueName?: string | null,
  ): { lat: number; lng: number; latitude: number; longitude: number } | null {
    const bundle = this.internalBridgeService?.getCachedMasterBundle?.();
    const venues: any[] = Array.isArray(bundle?.venues) ? bundle.venues : [];
    const normName = String(venueName || '').trim().toLowerCase();
    const match = venues.find(
      (v) =>
        (venueId && v?.id === venueId) ||
        (normName && String(v?.name || '').trim().toLowerCase() === normName),
    );
    const lat = Number(match?.lat ?? match?.latitude);
    const lng = Number(match?.lng ?? match?.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      return { lat, lng, latitude: lat, longitude: lng };
    }
    return null;
  }

  // Returns EXACT Session interface from store.types.ts
  toSessionResponse(session: any) {
    const durationMinutes = Number(session.durationMinutes || 60);
    const extensionMinutes = Math.max(0, Number(session.extensionMinutes ?? 0));
    const explicitEnd = session.endsAt ? new Date(session.endsAt) : null;
    const computedEnd =
      explicitEnd && Number.isFinite(explicitEnd.getTime())
        ? explicitEnd
        : session.checkInTime && Number.isFinite(new Date(session.checkInTime).getTime())
          ? new Date(new Date(session.checkInTime).getTime() + durationMinutes * 60_000)
          : session.scheduledEnd;
    const venueCoords = this.resolveVenueCoords(session.venueId, session.venueName);
    return {
      sessionId: session.id,
      requestId: session.requestId ?? null,
      bookingRef: resolvePublicBookingRef(session.bookingRef ?? session.request?.bookingRef),
      status: session.status.toLowerCase(),
      category: session.category.toLowerCase(),
      customer: {
        customerId: session.customerId,
        displayInitials: session.customerInitials,
        trustScore: session.customerTrustScore,
        isVerified: session.customerVerified,
        totalSessionsWithCompanion: session.customerSessionCount,
        sessionCountOverall: session.customerSessionCount,
        safetyConsent: session.customerSafetyConsent,
        identityVerified: session.customerIdentityVerified,
      },
      venue: {
        venueId: session.venueId ?? session.id,
        name: session.venueName,
        area: session.venueArea,
        city: session.venueCity,
        isApproved: session.isVenueApproved,
        venueType: session.venueType,
        meetingPoint: session.venueMeetingPoint,
        landmark: session.venueLandmark,
        ...(venueCoords ?? {}),
      },
      scheduledStart: session.scheduledStart.toISOString(),
      scheduledEnd: computedEnd?.toISOString?.() ?? session.scheduledEnd.toISOString(),
      endsAt: computedEnd?.toISOString?.() ?? session.scheduledEnd.toISOString(),
      serverTime: new Date().toISOString(),
      durationMinutes,
      baseDurationMinutes: Math.max(0, durationMinutes - extensionMinutes),
      extensionMinutes,
      version: Number(session.version ?? 0),
      language: session.language,
      baseEarning: Number(session.baseEarning),
      bonusEarning: Number(session.bonusEarning),
      estimatedTotal: Number(session.estimatedTotal),
      confirmedEarning: session.confirmedEarning ? Number(session.confirmedEarning) : null,
      paymentStatus: session.request?.paymentStatus ?? session.paymentStatus ?? null,
      checkInTime: session.checkInTime?.toISOString() ?? null,
      checkOutTime: session.checkOutTime?.toISOString() ?? null,
      completedAt: session.completedAt?.toISOString() ?? null,
      cancelReason: session.cancelReason ?? null,
      cancelledBy: session.cancelledBy ?? null,
      noShowAt: session.noShowAt?.toISOString() ?? null,
      sessionPassCode: null,
      safetyTimerActive: session.safetyTimerActive,
      notes: session.notes ?? null,
      createdAt: session.createdAt.toISOString(),
    };
  }

  // ── S2S HELPER: NOTIFY CUSTOMER BACKEND OF SESSION UPDATES ────────────────
  private async notifyCustomerBackendOfSessionUpdate(bookingId: string, payload: any) {
    if (this.internalBridgeService) {
      await this.internalBridgeService.syncBookingStatus({
        customerBookingId: bookingId,
        ...payload,
      });
      return;
    }

    const customerBackendUrl = process.env.CUSTOMER_API_URL || 'http://localhost:4002';
    const internalToken = process.env.INTERNAL_SERVICE_SECRET;
    if (!internalToken) {
      this.logger.warn(`Cannot notify customer backend for booking ${bookingId}: S2S secret is not configured`);
      return;
    }
    try {
      const res = await fetch(`${customerBackendUrl}/api/v1/internal/bookings/${bookingId}/status-update`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-key': internalToken,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        this.logger.warn(`Failed to notify customer backend for booking ${bookingId}: ${res.status}`);
      } else {
        this.logger.log(`Synced session status ${payload.status} for booking ${bookingId} to customer backend`);
      }
    } catch {
      this.logger.warn('Error connecting to Customer Backend for session status sync.');
    }
  }

  // ── S2S HELPER: NOTIFY ADMIN BACKEND OF BOOKING UPDATES ───────────────────
  private async notifyAdminBackendOfBookingSync(payload: any) {
    const adminBackendUrl = process.env.ADMIN_API_URL || 'http://admin-backend:4000';
    const internalToken = process.env.INTERNAL_SERVICE_SECRET;
    if (!internalToken) return;
    try {
      await fetch(`${adminBackendUrl}/api/internal/bookings/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-key': internalToken,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      this.logger.log(`Synced session ${payload.bookingId} to Admin Backend as ${payload.status}`);
    } catch {
      this.logger.warn('Error connecting to Admin Backend for booking sync.');
    }
  }

  // ── S2S HELPER: NOTIFY ADMIN BACKEND OF REVIEWS ───────────────────────────
  private async notifyAdminBackendOfReview(payload: any) {
    const adminBackendUrl = process.env.ADMIN_API_URL || 'http://admin-backend:4000';
    const internalToken = process.env.INTERNAL_SERVICE_SECRET;
    if (!internalToken) throw new Error('Admin review sync is not configured.');
    try {
      const response = await fetch(`${adminBackendUrl}/api/internal/reviews/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-key': internalToken,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) throw new Error(`Admin returned HTTP ${response.status}`);
      const envelope: unknown = await response.json();
      if (!envelope || typeof envelope !== 'object') throw new Error('Invalid Admin response');
      const record = envelope as Record<string, unknown>;
      const result = record.data && typeof record.data === 'object'
        ? record.data as Record<string, unknown>
        : record;
      if (result.success !== true) throw new Error('Admin did not confirm the review sync');
      this.logger.log(`Synced review for booking ${payload.bookingId} to Admin Backend`);
    } catch {
      this.logger.warn('Admin review sync did not complete.');
      throw new Error('Admin review sync did not complete.');
    }
  }
}
