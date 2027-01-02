import { Injectable, NotFoundException, BadRequestException, Logger, Optional, ConflictException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { CreateInternalBookingRequestDto, ModifyInternalBookingRequestDto } from './dto/internal-booking-request.dto';
import { InternalBridgeService } from '../internal/internal-bridge.service';
import { resolvePublicBookingRef } from '../../common/utils/booking-ref.util';
import { randomInt } from 'crypto';
import {
  getCompanionUnavailableReason,
  isCompanionCurrentlyOnline,
} from '../availability/presence.util';
import {
  normalizeDateToYmd,
  buildIstInstant,
} from '../internal/companion-catalog.util';
import {
  resolveBookingPolicy,
  computePaymentDueAt,
  evaluateBookingTiming,
  getPaymentHoldMinutesForMode,
  hasSessionGapConflict,
  inferBookingMode,
  isAllowedDurationHours,
} from '../availability/booking-policy.util';
import { calculateExactHaversineKm, isValidNonZeroLatLng } from '../maps/geo.util';

@Injectable()
export class RequestsService {
  private readonly logger = new Logger(RequestsService.name);
  private holdExpiryRunning = false;

  @Cron('* * * * *')
  async expireUnpaidAcceptedHolds(now = new Date()): Promise<number> {
    if (
      this.holdExpiryRunning ||
      !this.prisma?.bookingRequest?.findMany ||
      !this.prisma?.bookingRequest?.updateMany
    ) {
      return 0;
    }
    this.holdExpiryRunning = true;
    let expiredCount = 0;
    try {
      const overdue = await this.prisma.bookingRequest.findMany({
        where: {
          status: 'accepted',
          paymentStatus: 'pending',
          expiresAt: { lte: now },
        },
        select: { id: true, companionId: true, customerInitials: true, bookingRef: true },
        take: 100,
      });
      for (const req of overdue || []) {
        const claim = await this.prisma.bookingRequest.updateMany({
          where: {
            id: req.id,
            status: 'accepted',
            paymentStatus: 'pending',
            expiresAt: { lte: now },
          },
          data: { status: 'expired' },
        });
        if (!claim.count) continue;
        expiredCount += 1;

        if (this.prisma?.session?.updateMany) {
          await this.prisma.session
            .updateMany({
              where: {
                requestId: req.id,
                status: { in: ['upcoming', 'pre_arrival'] },
              },
              data: {
                status: 'cancelled',
                cancelReason: 'payment_hold_expired',
                cancelledBy: 'system',
              },
            })
            .catch(() => {});
        }
        if (this.prisma?.notification?.create) {
          const notif = await this.prisma.notification
            .create({
              data: {
                companionId: req.companionId,
                type: 'request',
                title: 'Payment Hold Expired — Slot Released',
                body: `Unpaid booking from ${req.customerInitials || 'Customer'} expired and your time slot is open again.`,
                data: JSON.stringify({ requestId: req.id, route: 'CPN_067_Inbox' }),
                isRead: false,
              },
            })
            .catch(() => null);
          if (notif) this.notificationsGateway?.emitNotification?.(req.companionId, notif);
        }
        await this.notifyCustomerBackendOfStatusUpdate(req.id, {
          status: 'expired',
          reason: 'Payment hold expired before checkout completed. The time slot has been released.',
          companionId: req.companionId,
        }).catch(() => {});
      }
      if (expiredCount > 0) {
        this.logger.log(`Expired ${expiredCount} unpaid accepted payment hold(s) and released slots.`);
      }
      return expiredCount;
    } catch {
      this.logger.warn('Failed while sweeping expired unpaid payment holds.');
      return expiredCount;
    } finally {
      this.holdExpiryRunning = false;
    }
  }

  constructor(
    private prisma: PrismaService,
    private notificationsGateway: NotificationsGateway,
    @Optional() private internalBridgeService?: InternalBridgeService,
  ) {}

  // Returns BookingRequest interface from store.types.ts
  private toRequestResponse(r: any) {
    return {
      requestId: r.id,
      bookingRef: resolvePublicBookingRef(r.bookingRef),
      status: r.status.toLowerCase(),
      category: r.category.toLowerCase(),
      customer: {
        customerId: r.customerId,
        displayInitials: r.customerInitials,
        trustScore: r.customerTrustScore,
        isVerified: r.customerVerified,
        totalSessionsWithCompanion: r.customerSessionCount,
        sessionCountOverall: r.customerSessionCount,
        safetyConsent: r.customerSafetyConsent,
        identityVerified: r.customerIdentityVerified,
      },
      venue: {
        venueId: r.venueId ?? r.id,
        name: r.venueName,
        area: r.venueArea,
        city: r.venueCity,
        isApproved: r.isVenueApproved,
        venueType: r.venueType,
        meetingPoint: r.venueMeetingPoint,
        landmark: r.venueLandmark,
      },
      proposedStart: r.proposedStart.toISOString(),
      proposedEnd: r.proposedEnd.toISOString(),
      durationMinutes: r.durationMinutes,
      bookingMode: r.bookingMode ?? undefined,
      paymentHoldMinutes: r.paymentHoldMinutes ?? undefined,
      language: r.language,
      estimatedEarning: Number(r.estimatedEarning),
      matchScore: r.matchScore,
      paymentStatus: r.paymentStatus ?? 'pending',
      expiresAt: r.expiresAt.toISOString(),
      customerNote: r.customerNote ?? null,
      receivedAt: r.receivedAt.toISOString(),
    };
  }

  // ── GET /companion/requests ───────────────────────────────────────────────
  async getRequests(
    companionId: string,
    status?: string,
    categories?: string,
    minEarning?: number,
    sortBy?: string,
    page = 1,
    limit = 20
  ) {
    const where: any = { companionId };

    if (status && status !== 'all') {
      where.status = status.toLowerCase() as any;
    } else {
      where.status = { in: ['pending', 'expired', 'counter_proposed'] };
    }

    if (categories) {
      const catsArray = categories.split(',').map(c => c.trim().toLowerCase());
      if (catsArray.length > 0) {
        where.category = { in: catsArray as any[] };
      }
    }

    if (minEarning && minEarning > 0) {
      where.estimatedEarning = { gte: minEarning };
    }

    let orderBy: any = { receivedAt: 'desc' };
    if (sortBy === 'newest') {
      orderBy = { receivedAt: 'desc' };
    } else if (sortBy === 'expiring_soon') {
      orderBy = { expiresAt: 'asc' };
    } else if (sortBy === 'highest_earning') {
      orderBy = { estimatedEarning: 'desc' };
    }

    // Auto-expire overdue pending requests before reading inbox
    const now = new Date();
    await this.prisma.bookingRequest.updateMany({
      where: { companionId, status: 'pending', expiresAt: { lt: now } },
      data: { status: 'expired' },
    });

    const isUnfilteredStatus = !status || status === 'all';
    let requests: any[];
    let total: number;
    if (isUnfilteredStatus) {
      // Keep live pending/counter-proposed requests on page 1 so older expired items never hide them.
      const baseFilters = { ...where };
      delete baseFilters.status;
      const [activeRequests, expiredRequests, totalCount] = await Promise.all([
        this.prisma.bookingRequest.findMany({
          where: { ...baseFilters, status: { in: ['pending', 'counter_proposed'] } },
          orderBy,
          take: Math.max(limit, 50),
        }),
        this.prisma.bookingRequest.findMany({
          where: { ...baseFilters, status: 'expired' },
          orderBy,
          take: page * limit,
        }),
        this.prisma.bookingRequest.count({ where }),
      ]);
      const combined = [...activeRequests, ...expiredRequests];
      requests = combined.slice((page - 1) * limit, page * limit);
      total = totalCount;
    } else {
      [requests, total] = await Promise.all([
        this.prisma.bookingRequest.findMany({
          where,
          orderBy,
          skip: (page - 1) * limit,
          take: limit,
        }),
        this.prisma.bookingRequest.count({ where }),
      ]);
    }

    const unreadCount = await this.prisma.bookingRequest.count({
      where: { companionId, status: 'pending' },
    });

    return {
      requests: requests.map(r => this.toRequestResponse(r)),
      total,
      unreadCount,
      page,
      limit,
    };
  }

  // ── GET /companion/requests/:requestId ────────────────────────────────────
  async getRequest(companionId: string, requestId: string) {
    const req = await this.prisma.bookingRequest.findFirst({
      where: { id: requestId, companionId },
    });
    if (!req) throw new NotFoundException('Booking request not found');
    return this.toRequestResponse(req);
  }

  // ── GET /companion/requests/:requestId/customer-trust ─────────────────────
  async getCustomerTrust(companionId: string, requestId: string) {
    const req = await this.prisma.bookingRequest.findFirst({
      where: { id: requestId, companionId },
    });
    if (!req) throw new NotFoundException('Request not found');
    return {
      customerId: req.customerId,
      displayInitials: req.customerInitials,
      trustScore: req.customerTrustScore,
      isVerified: req.customerVerified,
      identityVerified: req.customerIdentityVerified,
      safetyConsent: req.customerSafetyConsent,
      sessionCountOverall: req.customerSessionCount,
      // Detailed trust breakdown
      trustBreakdown: {
        identityScore: req.customerIdentityVerified ? 40 : 0,
        safetyScore: req.customerSafetyConsent ? 30 : 0,
        historyScore: Math.min(30, req.customerSessionCount * 3),
      },
      riskLevel: req.customerTrustScore >= 85 ? 'low' : req.customerTrustScore >= 60 ? 'medium' : 'high',
    };
  }

  // ── S2S INTERNAL: CREATE BOOKING REQUEST FROM CUSTOMER BACKEND ──────────
  async createInternalRequest(dto: CreateInternalBookingRequestDto) {
    const proposedStart = new Date(dto.proposedStart);
    const proposedEnd = new Date(dto.proposedEnd);
    const expiresAt = new Date(dto.expiresAt);
    const now = new Date();
    if (!Number.isFinite(proposedStart.getTime()) || !Number.isFinite(proposedEnd.getTime()) ||
        proposedStart <= now || proposedEnd <= proposedStart) {
      throw new BadRequestException('A valid booking time range is required.');
    }
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= now) {
      throw new BadRequestException('Booking request expiry must be in the future.');
    }
    if (dto.customerSafetyConsent !== true || !Number.isFinite(dto.estimatedEarning) || dto.estimatedEarning <= 0) {
      throw new BadRequestException('Safety consent and positive server pricing are required.');
    }
    const existing = await this.prisma.bookingRequest.findUnique({
      where: { id: dto.bookingId },
    });
    if (existing) {
      if (existing.companionId !== dto.companionId || existing.customerId !== dto.customerId) {
        throw new ConflictException('Booking identifier is already associated with a different customer or companion.');
      }
      return { success: true, requestId: existing.id, request: this.toRequestResponse(existing) };
    }

    const companion = await this.prisma.companion.findFirst({
      where: { id: dto.companionId, accountStatus: 'active', verificationStatus: 'approved', profileStatus: 'published' },
      select: {
        id: true,
        accountStatus: true,
        verificationStatus: true,
        isOnline: true,
        isAvailable: true,
        lastActiveAt: true,
        vacationMode: { select: { enabled: true } },
        hourlyRate: true,
        travelRadius: true,
        city: true,
        workPreferences: true,
        categories: { select: { category: true } },
        serviceAreas: { select: { city: true, area: true } },
      },
    });
    if (!companion) {
      throw new NotFoundException(`Companion with ID ${dto.companionId} is not eligible for a booking`);
    }
    const cachedBundle =
      this.internalBridgeService?.getCachedMasterBundle?.() ??
      (await this.internalBridgeService?.getMasterDataBundle?.()?.catch?.(() => null));
    const policy = resolveBookingPolicy(cachedBundle?.systemConfig);

    const requestedDurationHours = (proposedEnd.getTime() - proposedStart.getTime()) / 3_600_000;
    const explicitMode =
      (dto as any).bookingMode === 'book_now' || (dto as any).bookingMode === 'scheduled'
        ? ((dto as any).bookingMode as 'book_now' | 'scheduled')
        : undefined;
    const bookingMode = inferBookingMode(
      proposedStart,
      now,
      explicitMode,
      policy.bookNowMaxHoursAway,
    );

    if (explicitMode === 'book_now') {
      const timingEval = evaluateBookingTiming(
        proposedStart,
        now,
        policy,
        'book_now',
        requestedDurationHours,
      );
      if (timingEval.ok === false) {
        throw new BadRequestException({ message: timingEval.message, code: timingEval.code });
      }
    }

    if (bookingMode === 'book_now') {
      // Book Now requires companion to be genuinely online & free right now.
      if (!isCompanionCurrentlyOnline(companion)) {
        const reason = getCompanionUnavailableReason(companion);
        throw new ConflictException(
          reason === 'vacation_mode'
            ? 'Companion is currently on vacation and unavailable for new bookings.'
            : 'Companion is currently offline for Book Now requests. Try Schedule Later for upcoming slots.',
        );
      }
    } else {
      const wp =
        companion.workPreferences &&
        typeof companion.workPreferences === 'object' &&
        !Array.isArray(companion.workPreferences)
          ? (companion.workPreferences as Record<string, any>)
          : {};
      if (wp.acceptScheduledBookings === false) {
        throw new ConflictException(
          'Companion has paused Schedule Later requests for now.',
        );
      }
      if (companion.vacationMode?.enabled === true) {
      // Schedule Later allows offline companions, blocking only overlapping vacation dates.
      const vac = await this.prisma.vacationMode?.findUnique?.({
        where: { companionId: dto.companionId },
        select: { enabled: true, awayFrom: true, returnOn: true },
      }).catch(() => null);
      const hasDates = Boolean(vac?.awayFrom && vac?.returnOn);
      if (!hasDates) {
        throw new ConflictException(
          'Companion is currently on vacation and unavailable for new bookings.',
        );
      }
      const awayYmd = normalizeDateToYmd(vac!.awayFrom);
      const returnYmd = normalizeDateToYmd(vac!.returnOn);
      const fromInstant = awayYmd ? buildIstInstant(awayYmd, 0) : null;
      const returnStartInstant = returnYmd ? buildIstInstant(returnYmd, 0) : null;
      const fromMs = fromInstant ? fromInstant.getTime() : NaN;
      const toMs = returnStartInstant ? returnStartInstant.getTime() + 86_400_000 : NaN;
      if (
        Number.isFinite(fromMs) &&
        Number.isFinite(toMs) &&
        proposedStart.getTime() < toMs &&
        proposedEnd.getTime() > fromMs
      ) {
        throw new ConflictException(
          'Selected date overlaps the companion vacation period.',
        );
      }
      }
    }
    const hourlyRate = companion.hourlyRate === null ? 0 : Number(companion.hourlyRate);
    if (!Number.isFinite(hourlyRate) || hourlyRate <= 0) {
      throw new BadRequestException('Companion has no published positive rate.');
    }

    // P0-06: Validate server-issued slotId format/match when supplied.
    if (dto.slotId) {
      const parts = String(dto.slotId).split(':');
      if (parts.length !== 4 || parts[0] !== dto.companionId) {
        throw new BadRequestException({
          message: 'Selected slot identifier is invalid for this companion.',
          code: 'SLOT_EXPIRED',
        });
      }
      const [, slotYmd, slotStartMinStr, slotDurMinStr] = parts;
      const slotStartMin = Number(slotStartMinStr);
      const slotDurMin = Number(slotDurMinStr);
      if (
        !Number.isFinite(slotStartMin) ||
        !Number.isFinite(slotDurMin) ||
        Math.round(requestedDurationHours * 60) !== slotDurMin
      ) {
        throw new BadRequestException({
          message: 'Selected slot duration no longer matches this request.',
          code: 'SLOT_EXPIRED',
        });
      }
      const expectedStart = buildIstInstant(slotYmd, slotStartMin, policy.timezone);
      if (Math.abs(expectedStart.getTime() - proposedStart.getTime()) > 60_000) {
        throw new ConflictException({
          message: 'Selected slot timestamp does not match the requested booking time.',
          code: 'SLOT_EXPIRED',
        });
      }
    }

    // P0-03: Revalidate approved venue coordinates against companion eligible location + travelRadius.
    if (isValidNonZeroLatLng(dto.venueLat, dto.venueLng)) {
      const wp =
        companion.workPreferences && typeof companion.workPreferences === 'object' && !Array.isArray(companion.workPreferences)
          ? (companion.workPreferences as Record<string, any>)
          : {};
      const liveLoc = wp.liveLocation;
      const liveLocMs = liveLoc?.updatedAt ? new Date(liveLoc.updatedAt).getTime() : NaN;
      const rawAccuracy = Number(liveLoc?.accuracyMeters ?? liveLoc?.accuracy);
      const hasAcceptableAccuracy =
        liveLoc?.accuracyMeters === undefined && liveLoc?.accuracy === undefined
          ? true
          : Number.isFinite(rawAccuracy) && rawAccuracy > 0 && rawAccuracy <= 500;
      const hasFreshGps =
        bookingMode === 'book_now' &&
        liveLoc?.consentGranted === true &&
        isValidNonZeroLatLng(liveLoc?.latitude, liveLoc?.longitude) &&
        Number.isFinite(liveLocMs) &&
        now.getTime() - liveLocMs >= -120_000 &&
        now.getTime() - liveLocMs < 30 * 60_000 &&
        hasAcceptableAccuracy;
      const refCoords = hasFreshGps
        ? { lat: Number(liveLoc.latitude), lng: Number(liveLoc.longitude) }
        : bookingMode === 'scheduled' &&
            isValidNonZeroLatLng(wp.serviceCenter?.latitude, wp.serviceCenter?.longitude)
          ? { lat: Number(wp.serviceCenter.latitude), lng: Number(wp.serviceCenter.longitude) }
          : null;
      const travelLimitKm =
        typeof (companion as any).travelRadius === 'number' && (companion as any).travelRadius > 0
          ? Math.max(1, Number((companion as any).travelRadius))
          : 10;
      if (refCoords) {
        const venueDistanceKm = calculateExactHaversineKm(
          refCoords.lat,
          refCoords.lng,
          Number(dto.venueLat),
          Number(dto.venueLng),
        );
        if (venueDistanceKm > travelLimitKm) {
          throw new ConflictException({
            message: `Selected venue is outside this companion's ${travelLimitKm} km travel radius. Please choose a closer public venue.`,
            code: 'OUT_OF_AREA',
          });
        }
      } else if (bookingMode === 'book_now') {
        throw new ConflictException({
          message:
            liveLoc?.consentGranted === false
              ? 'Companion location sharing is disabled for Book Now requests.'
              : 'Companion live location is unavailable or stale for Book Now requests.',
          code: liveLoc?.consentGranted === false ? 'LOCATION_PERMISSION_DENIED' : 'GPS_STALE',
        });
      }
    }

    const gapMinutes = policy.betweenSessionGapMinutes;
    const gapMs = gapMinutes * 60_000;
    const candidateSessions = await (this.prisma.session.findMany
      ? this.prisma.session.findMany({
          where: {
            companionId: dto.companionId,
            status: { in: ['upcoming', 'pre_arrival', 'checked_in', 'active', 'extending'] },
            scheduledStart: { lt: new Date(proposedEnd.getTime() + gapMs) },
            scheduledEnd: { gt: new Date(proposedStart.getTime() - gapMs) },
          },
          select: { id: true, scheduledStart: true, scheduledEnd: true },
        })
      : this.prisma.session.findFirst({
          where: {
            companionId: dto.companionId,
            status: { in: ['upcoming', 'pre_arrival', 'checked_in', 'active', 'extending'] },
            scheduledStart: { lt: proposedEnd },
            scheduledEnd: { gt: proposedStart },
          },
        }).then((r: any) => (r ? [r] : [])));
    const overlap = (candidateSessions || []).find((s: any) =>
      s?.scheduledStart && s?.scheduledEnd
        ? hasSessionGapConflict(
            proposedStart.getTime(),
            proposedEnd.getTime(),
            new Date(s.scheduledStart).getTime(),
            new Date(s.scheduledEnd).getTime(),
            gapMinutes,
          )
        : Boolean(s),
    );
    if (overlap) {
      throw new ConflictException(
        `Companion already has a session within the ${gapMinutes}-minute gap window.`,
      );
    }

    const candidatePending = await (this.prisma.bookingRequest.findMany
      ? this.prisma.bookingRequest.findMany({
          where: {
            companionId: dto.companionId,
            status: { in: ['pending', 'accepted', 'counter_proposed'] },
            OR: [
              {
                proposedStart: { lt: new Date(proposedEnd.getTime() + gapMs) },
                proposedEnd: { gt: new Date(proposedStart.getTime() - gapMs) },
              },
              {
                counterProposedStart: { lt: new Date(proposedEnd.getTime() + gapMs) },
                counterProposedEnd: { gt: new Date(proposedStart.getTime() - gapMs) },
              },
            ],
            expiresAt: { gt: now },
          },
          select: {
            id: true,
            status: true,
            proposedStart: true,
            proposedEnd: true,
            counterProposedStart: true,
            counterProposedEnd: true,
          },
        })
      : this.prisma.bookingRequest.findFirst({
          where: {
            companionId: dto.companionId,
            status: { in: ['pending', 'accepted', 'counter_proposed'] },
            proposedStart: { lt: proposedEnd },
            proposedEnd: { gt: proposedStart },
            expiresAt: { gt: now },
          },
        }).then((r: any) => (r ? [r] : [])));
    const overlappingRequest = (candidatePending || []).find((r: any) => {
      const checkWindows: Array<[Date, Date]> = [];
      if (r?.proposedStart && r?.proposedEnd) checkWindows.push([new Date(r.proposedStart), new Date(r.proposedEnd)]);
      if (r?.status === 'counter_proposed' && r?.counterProposedStart && r?.counterProposedEnd) {
        checkWindows.push([new Date(r.counterProposedStart), new Date(r.counterProposedEnd)]);
      }
      if (checkWindows.length === 0) return Boolean(r);
      return checkWindows.some(([s, e]) =>
        hasSessionGapConflict(proposedStart.getTime(), proposedEnd.getTime(), s.getTime(), e.getTime(), gapMinutes),
      );
    });
    if (overlappingRequest) {
      throw new ConflictException('Companion already has an overlapping pending request.');
    }

    const category = this.mapToCategoryEnum(dto.category);
    const companionCategories = Array.isArray((companion as any).categories)
      ? (companion as any).categories.map((c: any) => String(c.category))
      : [];
    const companionCities = [
      (companion as any).city,
      ...(Array.isArray((companion as any).serviceAreas) ? (companion as any).serviceAreas.map((s: any) => s.city) : []),
    ]
      .filter(Boolean)
      .map((c) => String(c).toLowerCase());
    const categoryMatched = companionCategories.includes(String(category));
    const cityMatched =
      Boolean(dto.venueCity) &&
      companionCities.includes(String(dto.venueCity).trim().toLowerCase());
    const matchScore = Math.min(
      98,
      62 + (categoryMatched ? 18 : 6) + (cityMatched ? 10 : 4) + (dto.customerVerified ? 8 : 0),
    );

    const created = await this.prisma.$transaction(async (tx) => {
      const req = await tx.bookingRequest.create({
        data: {
          id: dto.bookingId,
          bookingMode,
          ...(resolvePublicBookingRef(dto.bookingRef) ? { bookingRef: resolvePublicBookingRef(dto.bookingRef)! } : {}),
          companionId: dto.companionId,
          customerId: dto.customerId,
          category,
          customerInitials: dto.customerInitials || 'C.U.',
          ...(dto.customerTrustScore !== undefined ? { customerTrustScore: dto.customerTrustScore } : {}),
          ...(dto.customerSessionCount !== undefined ? { customerSessionCount: dto.customerSessionCount } : {}),
          customerVerified: dto.customerVerified === true,
          customerSafetyConsent: dto.customerSafetyConsent,
          venueName: dto.venueName,
          venueArea: dto.venueArea || '',
          venueCity: dto.venueCity || '',
          venueType: dto.venueType || 'UNVERIFIED',
          venueMeetingPoint: dto.venueMeetingPoint || null,
          venueLandmark: dto.venueLandmark || null,
          isVenueApproved: false,
          proposedStart,
          proposedEnd,
          durationMinutes: dto.durationMinutes,
          language: dto.language || 'English',
          estimatedEarning: dto.estimatedEarning,
          matchScore,
          customerNote: dto.customerNote || null,
          expiresAt,
          status: 'pending',
        },
      });

      await tx.notification.create({
        data: {
          companionId: dto.companionId,
          type: 'request',
          title: 'New Booking Request',
          body: `You received a booking request from ${dto.customerInitials || 'Customer'} at ${dto.venueName}`,
          data: JSON.stringify({
            route: 'CPN_082_NewBookingRequestDetail',
            params: { requestId: req.id },
            requestId: req.id,
          }),
          isRead: false,
        },
      });

      return req;
    });

    const requestResponse = this.toRequestResponse(created);

    // Quiet disruptive alerts for future scheduled requests while companion is in an active session.
    const inActiveSession =
      bookingMode === 'scheduled' &&
      Boolean(
        await this.prisma.session
          ?.findFirst?.({
            where: {
              companionId: dto.companionId,
              status: { in: ['active', 'extending'] },
            },
            select: { id: true },
          })
          .catch(() => null),
      );

    // 1. Emit dedicated real-time socket event for companion app inbox state
    this.notificationsGateway.emitNewBookingRequest(dto.companionId, requestResponse);

    // 2. Emit live notification payload (silenced during active sessions for future scheduled requests)
    this.notificationsGateway.emitNotification(dto.companionId, {
      notificationId: `notif-${created.id}`,
      type: 'request',
      category: 'request',
      priority: inActiveSession ? 'low' : 'high',
      silent: inActiveSession,
      title: 'New Booking Request',
      body: `You received a booking request from ${dto.customerInitials || 'Customer'} at ${dto.venueName}`,
      actionRoute: 'CPN_082_NewBookingRequestDetail',
      actionParams: { requestId: created.id },
      data: {
        requestId: created.id,
        bookingMode,
        route: 'CPN_082_NewBookingRequestDetail',
        params: { requestId: created.id },
      },
      createdAt: new Date().toISOString(),
    });

    // 3. Emit booking_updated event for companion app cache invalidation
    this.notificationsGateway.emitBookingUpdated(dto.companionId, {
      requestId: created.id,
      status: 'pending',
    });

    this.logger.log(`[S2S] Internal booking request created: ${created.id} for companion ${dto.companionId}`);
    return {
      success: true,
      requestId: created.id,
      request: requestResponse,
    };
  }

  async modifyInternalRequest(bookingId: string, dto: ModifyInternalBookingRequestDto) {
    const start = dto.proposedStart ? new Date(dto.proposedStart) : undefined;
    const end = dto.proposedEnd ? new Date(dto.proposedEnd) : undefined;
    if ((start && !end) || (!start && end) || (start && end && end <= start)) {
      throw new BadRequestException('A valid start and end time are required together.');
    }
    if (!Object.values(dto).some((value) => value !== undefined)) {
      throw new BadRequestException('At least one booking change is required.');
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.bookingRequest.updateMany({
        where: { id: bookingId, status: 'pending', expiresAt: { gt: new Date() } },
        data: {
          ...(start && { proposedStart: start }),
          ...(end && { proposedEnd: end }),
          ...(dto.durationMinutes !== undefined && { durationMinutes: dto.durationMinutes }),
          ...(dto.venueName !== undefined && { venueName: dto.venueName }),
          ...(dto.venueArea !== undefined && { venueArea: dto.venueArea }),
          ...(dto.venueCity !== undefined && { venueCity: dto.venueCity }),
          ...(dto.venueType !== undefined && { venueType: dto.venueType }),
          ...(dto.venueMeetingPoint !== undefined && { venueMeetingPoint: dto.venueMeetingPoint }),
          ...(dto.venueLandmark !== undefined && { venueLandmark: dto.venueLandmark }),
          ...(dto.estimatedEarning !== undefined && { estimatedEarning: dto.estimatedEarning }),
          ...(dto.customerNote !== undefined && { customerNote: dto.customerNote }),
        },
      });
      if (!result.count) {
        throw new ConflictException('Booking request is no longer pending or has expired.');
      }
      const request = await tx.bookingRequest.findUnique({ where: { id: bookingId } });
      if (!request) throw new NotFoundException('Booking request not found.');
      await tx.notification.create({
        data: {
          companionId: request.companionId,
          type: 'request',
          title: 'Booking Request Updated',
          body: 'The customer updated a pending booking request.',
          data: JSON.stringify({ requestId: bookingId }),
          isRead: false,
        },
      });
      return request;
    });
    this.notificationsGateway.emitNotification(updated.companionId, {
      notificationId: `updated-${updated.id}`,
      type: 'request',
      title: 'Booking Request Updated',
      body: 'A customer updated a pending booking request.',
      data: { requestId: updated.id },
    });
    return { success: true, request: this.toRequestResponse(updated) };
  }

  async syncPaymentStatus(
    bookingId: string,
    paymentStatus: 'pending' | 'paid' | 'failed' | 'refunded',
  ) {
    const existing = await this.prisma.bookingRequest.findUnique({
      where: { id: bookingId },
    });
    if (!existing) {
      return { success: true, updated: false, bookingId };
    }

    if (paymentStatus === 'paid' && existing.paymentStatus !== 'paid') {
      const payableStatuses = ['accepted', 'confirmed', 'in_progress'];
      const currentStatus = String(existing.status || '').toLowerCase();
      if (!payableStatuses.includes(currentStatus)) {
        this.logger.warn(
          `[S2S] Delayed paid status received for non-payable booking ${bookingId} (status=${currentStatus}); slot stays released and refund reconciliation is required.`,
        );
        return {
          success: true,
          updated: false,
          refundRequired: true,
          bookingId,
          status: existing.status,
          paymentStatus: existing.paymentStatus,
        };
      }
    }

    const updated = await this.prisma.bookingRequest.update({
      where: { id: bookingId },
      data: { paymentStatus },
    });

    if (paymentStatus === 'refunded') {
      // Never allow unpaid earnings on a refunded booking to become payout-eligible.
      try {
        const session = await this.prisma.session?.findUnique?.({
          where: { requestId: bookingId },
          select: { id: true },
        });
        if (session?.id && this.prisma.earningsTransaction?.updateMany) {
          await this.prisma.earningsTransaction.updateMany({
            where: {
              sessionId: session.id,
              status: { in: ['pending_review', 'approved', 'payout_eligible'] },
            },
            data: { status: 'on_hold' },
          });
        }
      } catch {
        // Non-fatal defensive hold; booking paymentStatus is already updated.
      }
    }

    if (paymentStatus === 'paid' && existing.paymentStatus !== 'paid') {
      await this.prisma.notification.create({
        data: {
          companionId: updated.companionId,
          type: 'payout',
          title: 'Customer Payment Confirmed',
          body: `Payment of ₹${Number(updated.estimatedEarning).toLocaleString('en-IN')} has been confirmed for your upcoming meetup.`,
          data: JSON.stringify({ requestId: bookingId, paymentStatus }),
          isRead: false,
        },
      }).catch(() => {});
    }

    this.notificationsGateway?.emitBookingUpdated?.(updated.companionId, {
      requestId: bookingId,
      paymentStatus,
    });
    this.notificationsGateway?.emitSessionUpdated?.(updated.companionId, {
      sessionId: bookingId,
      status: updated.status,
    });

    return {
      success: true,
      updated: true,
      bookingId,
      paymentStatus: updated.paymentStatus,
    };
  }

  async cancelInternalBooking(bookingId: string, reason?: string) {
    const cancelReason = reason?.trim() || 'Cancelled by customer';
    const existing = await this.prisma.bookingRequest.findUnique({
      where: { id: bookingId },
    });
    if (!existing) {
      return { success: true, cancelled: false, bookingId };
    }

    const activeStatuses = ['upcoming', 'pre_arrival', 'checked_in', 'active', 'extending'];
    const cancellableRequestStatuses = ['pending', 'counter_proposed', 'accepted', 'confirmed'];

    const executeCancel = async (tx: any) => {
      if (cancellableRequestStatuses.includes(String(existing.status || '').toLowerCase())) {
        await tx.bookingRequest.update({
          where: { id: bookingId },
          data: {
            status: 'cancelled',
            declineReason: cancelReason,
            respondedAt: new Date(),
          },
        });
      }

      const affectedSessions: Array<{ id: string }> =
        (await tx.session?.findMany?.({
          where: {
            OR: [{ requestId: bookingId }, { id: bookingId }],
            status: { in: activeStatuses },
          },
          select: { id: true },
        }).catch(() => [])) || [];

      await tx.session.updateMany({
        where: {
          OR: [{ requestId: bookingId }, { id: bookingId }],
          status: { in: activeStatuses },
        },
        data: {
          status: 'cancelled',
          cancelReason: cancelReason,
          cancelledBy: 'customer',
        },
      });

      return affectedSessions;
    };

    const affectedSessions =
      typeof this.prisma.$transaction === 'function'
        ? await this.prisma.$transaction((tx: any) => executeCancel(tx))
        : await executeCancel(this.prisma);

    const fallbackSession =
      affectedSessions.length === 0
        ? await this.prisma.session?.findFirst?.({
            where: { OR: [{ requestId: bookingId }, { id: bookingId }] },
            select: { id: true },
          }).catch(() => null)
        : null;

    const sessionIdsToEmit = new Set<string>(
      affectedSessions.map((s) => s.id).filter(Boolean),
    );
    if (fallbackSession?.id) {
      sessionIdsToEmit.add(fallbackSession.id);
    }

    const notif = await this.prisma.notification.create({
      data: {
        companionId: existing.companionId,
        type: 'request',
        title: 'Booking Cancelled',
        body: `Booking for ${existing.venueName || 'upcoming session'} was cancelled: ${cancelReason}`,
        data: JSON.stringify({ requestId: bookingId, status: 'cancelled' }),
        isRead: false,
      },
    }).catch(() => null);

    this.notificationsGateway?.emitBookingUpdated?.(existing.companionId, {
      requestId: bookingId,
      status: 'cancelled',
    });
    this.notificationsGateway?.emitSessionUpdated?.(existing.companionId, {
      sessionId: bookingId,
      status: 'cancelled',
    });
    for (const sid of sessionIdsToEmit) {
      if (sid !== bookingId) {
        this.notificationsGateway?.emitSessionUpdated?.(existing.companionId, {
          sessionId: sid,
          requestId: bookingId,
          status: 'cancelled',
        });
      }
    }
    if (notif) {
      this.notificationsGateway?.emitNotification?.(existing.companionId, notif);
    }

    return {
      success: true,
      cancelled: true,
      bookingId,
      status: 'cancelled',
      cancelledSessionIds: Array.from(sessionIdsToEmit),
    };
  }

  async respondToCustomerCounterOffer(bookingId: string, action: 'accept' | 'decline') {
    const request = await this.prisma.bookingRequest.findFirst({
      where: { id: bookingId, status: 'counter_proposed' },
      select: { companionId: true, expiresAt: true },
    });
    if (!request) throw new NotFoundException('Counter offer not found or already handled.');
    if (request.expiresAt <= new Date()) {
      throw new BadRequestException('This counter offer has expired.');
    }

    if (action === 'accept') {
      return this.acceptRequest(request.companionId, bookingId);
    }
    return this.declineRequest(
      request.companionId,
      bookingId,
      'Customer declined the counter-offer.',
    );
  }

  // ── POST /companion/requests/:requestId/accept ────────────────────────────
  async acceptRequest(companionId: string, requestId: string) {
    const acceptance = await this.prisma.$transaction(async (tx) => {
      // Serialize acceptance decisions per companion so two simultaneous requests
      // cannot both reserve overlapping time slots.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${companionId})::bigint)`;

      const req = await tx.bookingRequest.findFirst({
        where: { id: requestId, companionId, status: { in: ['pending', 'counter_proposed'] } },
      });
      if (!req) throw new NotFoundException('Pending booking request not found');
      const now = new Date();
      if (req.expiresAt <= now) throw new BadRequestException('This request has expired');

      const acceptedStart = req.status === 'counter_proposed'
        ? req.counterProposedStart ?? req.proposedStart
        : req.proposedStart;
      const acceptedEnd = req.status === 'counter_proposed'
        ? req.counterProposedEnd ?? req.proposedEnd
        : req.proposedEnd;
      const cachedBundle =
      this.internalBridgeService?.getCachedMasterBundle?.() ??
      (await this.internalBridgeService?.getMasterDataBundle?.()?.catch?.(() => null));
    const policy = resolveBookingPolicy(cachedBundle?.systemConfig);
      const gapMinutes = policy.betweenSessionGapMinutes;
      const gapMs = gapMinutes * 60_000;
      const candidateConflicts = await (tx.session.findMany
        ? tx.session.findMany({
            where: {
              companionId,
              status: { notIn: ['completed', 'cancelled', 'no_show'] },
              scheduledStart: { lt: new Date(acceptedEnd.getTime() + gapMs) },
              scheduledEnd: { gt: new Date(acceptedStart.getTime() - gapMs) },
            },
            select: { id: true, scheduledStart: true, scheduledEnd: true },
          })
        : tx.session.findFirst({
            where: {
              companionId,
              status: { notIn: ['completed', 'cancelled', 'no_show'] },
              scheduledStart: { lt: acceptedEnd },
              scheduledEnd: { gt: acceptedStart },
            },
            select: { id: true },
          }).then((r: any) => (r ? [r] : [])));
      const conflict = (candidateConflicts || []).find((s: any) =>
        s.scheduledStart && s.scheduledEnd
          ? hasSessionGapConflict(
              acceptedStart.getTime(),
              acceptedEnd.getTime(),
              new Date(s.scheduledStart).getTime(),
              new Date(s.scheduledEnd).getTime(),
              gapMinutes,
            )
          : true,
      );
      if (conflict) {
        throw new ConflictException(
          `This time is within the required ${gapMinutes}-minute gap of another accepted booking.`,
        );
      }
      const { paymentDueAt } = computePaymentDueAt(
        now, acceptedStart, policy,
        req.bookingMode === 'book_now' || req.bookingMode === 'scheduled' ? req.bookingMode : undefined,
      );

      const claim = await tx.bookingRequest.updateMany({
        where: {
          id: requestId,
          companionId,
          status: req.status,
          expiresAt: { gt: now },
        },
        data: {
          status: 'accepted',
          respondedAt: now,
          proposedStart: acceptedStart,
          proposedEnd: acceptedEnd,
          expiresAt: paymentDueAt,
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException('This booking request was already handled. Refresh and try again.');
      }
      const updatedReq = await tx.bookingRequest.findUniqueOrThrow({ where: { id: requestId } });
      const passCode = this.generatePassCode(req.customerInitials);

      const newSession = await tx.session.create({
        data: {
          companionId,
          customerId: req.customerId,
          requestId,
          ...(resolvePublicBookingRef(updatedReq.bookingRef)
            ? { bookingRef: resolvePublicBookingRef(updatedReq.bookingRef)! }
            : {}),
          status: 'upcoming',
          category: req.category,
          customerInitials: req.customerInitials,
          customerTrustScore: req.customerTrustScore,
          customerVerified: req.customerVerified,
          customerSessionCount: req.customerSessionCount,
          customerSafetyConsent: req.customerSafetyConsent,
          customerIdentityVerified: req.customerIdentityVerified,
          venueId: req.venueId,
          venueName: req.venueName,
          venueArea: req.venueArea,
          venueCity: req.venueCity,
          venueType: req.venueType,
          venueMeetingPoint: req.venueMeetingPoint,
          venueLandmark: req.venueLandmark,
          isVenueApproved: req.isVenueApproved,
          scheduledStart: acceptedStart,
          scheduledEnd: acceptedEnd,
          durationMinutes: req.durationMinutes,
          language: req.language,
          baseEarning: req.estimatedEarning,
          bonusEarning: 0,
          estimatedTotal: req.estimatedEarning,
          sessionPassCode: passCode,
        },
      });

      const dbNotif = await tx.notification.create({
        data: {
          companionId,
          type: 'session',
          title: 'Booking Accepted ✓',
          body: `You accepted the booking from ${req.customerInitials} at ${req.venueName}. Session created.`,
          data: JSON.stringify({
            sessionId: newSession.id,
            requestId,
            route: 'CPN_097_SessionDetail',
            params: { sessionId: newSession.id },
          }),
          isRead: false,
        },
      });

      // Find and auto-decline any competing pending requests for this companion that overlap this confirmed slot (with gapMs + counter times)
      const conflictingPendingRaw = await tx.bookingRequest.findMany({
        where: {
          companionId,
          id: { not: requestId },
          status: { in: ['pending', 'counter_proposed'] },
          OR: [
            {
              proposedStart: { lt: new Date(acceptedEnd.getTime() + gapMs) },
              proposedEnd: { gt: new Date(acceptedStart.getTime() - gapMs) },
            },
            {
              counterProposedStart: { lt: new Date(acceptedEnd.getTime() + gapMs) },
              counterProposedEnd: { gt: new Date(acceptedStart.getTime() - gapMs) },
            },
          ],
        },
        select: {
          id: true,
          status: true,
          customerInitials: true,
          proposedStart: true,
          proposedEnd: true,
          counterProposedStart: true,
          counterProposedEnd: true,
        },
      });
      const conflictingPendingRequests = (conflictingPendingRaw || []).filter((r: any) => {
        const s =
          r.status === 'counter_proposed' && r.counterProposedStart
            ? new Date(r.counterProposedStart)
            : new Date(r.proposedStart);
        const e =
          r.status === 'counter_proposed' && r.counterProposedEnd
            ? new Date(r.counterProposedEnd)
            : new Date(r.proposedEnd);
        if (!Number.isFinite(s.getTime()) || !Number.isFinite(e.getTime())) return true;
        return hasSessionGapConflict(
          acceptedStart.getTime(),
          acceptedEnd.getTime(),
          s.getTime(),
          e.getTime(),
          gapMinutes,
        );
      });

      if (conflictingPendingRequests.length > 0) {
        const autoDeclineReason = 'Companion accepted another confirmed booking for this time slot';
        await tx.bookingRequest.updateMany({
          where: {
            id: { in: conflictingPendingRequests.map((r) => r.id) },
          },
          data: {
            status: 'declined',
            declineReason: autoDeclineReason,
            respondedAt: now,
          },
        });

        for (const confReq of conflictingPendingRequests) {
          await tx.notification.create({
            data: {
              companionId,
              type: 'request',
              title: 'Overlapping Request Auto-Declined',
              body: `Request from ${confReq.customerInitials} was auto-declined because you confirmed another booking for this time slot.`,
              data: JSON.stringify({
                requestId: confReq.id,
                route: 'CPN_067_Inbox',
              }),
              isRead: false,
            },
          });
        }
      }

      return {
        updated: updatedReq,
        session: newSession,
        notif: dbNotif,
        sessionPassCode: passCode,
        acceptedStart,
        acceptedEnd,
        conflictingRequests: conflictingPendingRequests,
      };
    });
    const { updated, session, notif, sessionPassCode, acceptedStart, acceptedEnd, conflictingRequests } = acceptance as {
      updated: any;
      session: any;
      notif: any;
      sessionPassCode: string;
      acceptedStart: Date;
      acceptedEnd: Date;
      conflictingRequests: any[];
    };

    this.notificationsGateway.emitNotification(companionId, {
      notificationId: notif.id,
      type: 'session',
      category: 'session',
      priority: 'high',
      title: notif.title,
      body: notif.body,
      actionRoute: 'CPN_097_SessionDetail',
      actionParams: { sessionId: session.id },
      data: { sessionId: session.id, requestId, route: 'CPN_097_SessionDetail', params: { sessionId: session.id } },
      createdAt: new Date().toISOString(),
    });

    this.notificationsGateway.emitSessionUpdated(companionId, {
      sessionId: session.id,
      status: 'upcoming',
    });

    this.logger.log(`Request ${requestId} accepted → Session ${session.id} created`);

    // S2S cross-backend sync to Customer Backend for accepted booking
    await this.notifyCustomerBackendOfStatusUpdate(requestId, {
      status: 'accepted',
      passCode: sessionPassCode,
      acceptedAt: updated.respondedAt?.toISOString(),
      paymentDueAt: updated.expiresAt?.toISOString(),
      companionId,
      sessionId: session.id,
      newStart: acceptedStart.toISOString(),
      newEnd: acceptedEnd.toISOString(),
    });

    // Notify customer backend for any auto-declined competing requests
    if (conflictingRequests && conflictingRequests.length > 0) {
      for (const confReq of conflictingRequests) {
        await this.notifyCustomerBackendOfStatusUpdate(confReq.id, {
          status: 'declined',
          reason: 'Companion accepted another confirmed booking for this time slot',
          companionId,
        });
        this.notificationsGateway.emitBookingUpdated(companionId, {
          requestId: confReq.id,
          status: 'declined',
        });
      }
    }

    const publicBookingRef = resolvePublicBookingRef(session?.bookingRef ?? updated?.bookingRef);

    return {
      request: this.toRequestResponse(updated),
      session: { id: session.id, sessionId: session.id, bookingRef: publicBookingRef, sessionPassCode },
      sessionId: session.id,
      bookingRef: publicBookingRef,
      sessionPassCode,
      acceptedAt: updated.respondedAt ? new Date(updated.respondedAt).toISOString() : undefined,
      paymentDueAt: updated.expiresAt ? new Date(updated.expiresAt).toISOString() : undefined,
      message: 'Booking accepted! Session created successfully.',
    };
  }

  // ── POST /companion/requests/:requestId/decline ───────────────────────────
  async declineRequest(companionId: string, requestId: string, reason: string) {
    const req = await this.findPendingOrThrow(companionId, requestId);
    const updated = await this.prisma.bookingRequest.update({
      where: { id: requestId },
      data: { status: 'declined', declineReason: reason, respondedAt: new Date() },
    });

    // Create DB notification for declined request
    const notif = await this.prisma.notification.create({
      data: {
        companionId,
        type: 'request',
        title: 'Booking Declined',
        body: `You declined the booking from ${req.customerInitials} at ${req.venueName}. Reason: ${reason}`,
        data: JSON.stringify({ requestId, route: 'CPN_081_BookingRequestsInbox' }),
        isRead: false,
      },
    });
    this.notificationsGateway.emitNotification(companionId, {
      notificationId: notif.id,
      type: 'request',
      category: 'request',
      title: notif.title,
      body: notif.body,
      actionRoute: 'CPN_081_BookingRequestsInbox',
      actionParams: {},
      data: { requestId },
      createdAt: new Date().toISOString(),
    });

    // S2S cross-backend sync to Customer Backend
    await this.notifyCustomerBackendOfStatusUpdate(requestId, {
      status: 'declined',
      reason,
      companionId,
    });

    return {
      request: this.toRequestResponse(updated),
      message: 'Booking declined.',
    };
  }

  // ── POST /companion/requests/:requestId/counter ───────────────────────────
  async counterPropose(companionId: string, requestId: string, newStart: string, newEnd: string) {
    const req = await this.findPendingOrThrow(companionId, requestId);
    const startDate = new Date(newStart);
    const endDate = new Date(newEnd);
    const now = new Date();
    if (!Number.isFinite(startDate.getTime()) || !Number.isFinite(endDate.getTime())) {
      throw new BadRequestException('Counter-proposal start and end times must be valid ISO dates.');
    }
    if (endDate.getTime() <= startDate.getTime()) {
      throw new BadRequestException('Counter-proposal end time must be after the start time.');
    }
    const durationHours = (endDate.getTime() - startDate.getTime()) / 3_600_000;
    const cachedBundle =
      this.internalBridgeService?.getCachedMasterBundle?.() ??
      (await this.internalBridgeService?.getMasterDataBundle?.()?.catch?.(() => null));
    const policy = resolveBookingPolicy(cachedBundle?.systemConfig);
    if (!isAllowedDurationHours(durationHours, policy)) {
      throw new BadRequestException(
        `Counter-proposal duration must be one of: ${(policy.durationOptionsHours || [1, 2, 3]).join(', ')} hour(s).`,
      );
    }
    const timingEval = evaluateBookingTiming(
      startDate,
      now,
      policy,
      'scheduled',
      durationHours,
    );
    if (timingEval.ok === false) {
      throw new BadRequestException({ message: timingEval.message, code: timingEval.code });
    }
    const gapMinutes = policy.betweenSessionGapMinutes;
    const gapMs = gapMinutes * 60_000;
    const sessions = (await this.prisma.session?.findMany?.({
      where: {
        companionId,
        status: { in: ['upcoming', 'pre_arrival', 'checked_in', 'active', 'extending'] },
        scheduledStart: { lt: new Date(endDate.getTime() + gapMs) },
        scheduledEnd: { gt: new Date(startDate.getTime() - gapMs) },
      },
      select: { id: true, scheduledStart: true, scheduledEnd: true },
    })) || [];
    const sessionConflict = sessions.some((s: any) =>
      hasSessionGapConflict(
        startDate.getTime(),
        endDate.getTime(),
        new Date(s.scheduledStart).getTime(),
        new Date(s.scheduledEnd).getTime(),
        gapMinutes,
      ),
    );
    if (sessionConflict) {
      throw new ConflictException(
        `Counter-proposal conflicts with another session within the ${gapMinutes}-minute gap window.`,
      );
    }
    const otherReqs = (await this.prisma.bookingRequest?.findMany?.({
      where: {
        companionId,
        id: { not: req.id },
        status: { in: ['pending', 'accepted', 'counter_proposed'] },
        expiresAt: { gt: now },
      },
      select: {
        id: true,
        status: true,
        proposedStart: true,
        proposedEnd: true,
        counterProposedStart: true,
        counterProposedEnd: true,
      },
    })) || [];
    const reqConflict = otherReqs.some((r: any) => {
      const s = r.status === 'counter_proposed' && r.counterProposedStart ? r.counterProposedStart : r.proposedStart;
      const e = r.status === 'counter_proposed' && r.counterProposedEnd ? r.counterProposedEnd : r.proposedEnd;
      return (
        hasSessionGapConflict(
          startDate.getTime(),
          endDate.getTime(),
          new Date(s).getTime(),
          new Date(e).getTime(),
          gapMinutes,
        ) ||
        (r.status === 'counter_proposed' &&
          r.counterProposedStart &&
          r.counterProposedEnd &&
          hasSessionGapConflict(
            startDate.getTime(),
            endDate.getTime(),
            new Date(r.proposedStart).getTime(),
            new Date(r.proposedEnd).getTime(),
            gapMinutes,
          ))
      );
    });
    if (reqConflict) {
      throw new ConflictException(
        `Counter-proposal conflicts with another active request within the ${gapMinutes}-minute gap window.`,
      );
    }

    const updated = await this.prisma.bookingRequest.update({
      where: { id: requestId },
      data: {
        status: 'counter_proposed',
        counterProposedStart: startDate,
        counterProposedEnd: endDate,
        respondedAt: now,
      },
    });

    // S2S cross-backend sync to Customer Backend
    await this.notifyCustomerBackendOfStatusUpdate(requestId, {
      status: 'counter_proposed',
      newStart,
      newEnd,
      companionId,
    });

    return {
      request: this.toRequestResponse(updated),
      message: 'Counter proposal sent to customer.',
    };
  }

  // ── S2S HELPER: NOTIFY CUSTOMER BACKEND ───────────────────────────────────
  private async notifyCustomerBackendOfStatusUpdate(bookingId: string, payload: any) {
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
        this.logger.warn(`Failed to notify customer backend for booking ${bookingId}: ${res.status} ${res.statusText}`);
      } else {
        this.logger.log(`Successfully synced status update for booking ${bookingId} to customer backend`);
      }
    } catch {
      this.logger.warn('Error connecting to Customer Backend for booking status sync.');
    }
  }

  private mapToCategoryEnum(cat?: string): any {
    const validCategories = [
      'cafe_conversation',
      'city_walk',
      'art_culture',
      'food_experience',
      'shopping_assistance',
      'events',
      'business_networking',
      'bookstore',
      'wellness_walk',
      'movies',
    ];
    if (!cat) return 'cafe_conversation';
    const normalized = cat.toLowerCase().replace(/[-\s]+/g, '_');
    if (validCategories.includes(normalized)) {
      return normalized;
    }
    if (normalized.includes('walk') || normalized.includes('city')) return 'city_walk';
    if (normalized.includes('food') || normalized.includes('dining')) return 'food_experience';
    if (normalized.includes('art') || normalized.includes('museum')) return 'art_culture';
    if (normalized.includes('shop')) return 'shopping_assistance';
    if (normalized.includes('event')) return 'events';
    if (normalized.includes('business') || normalized.includes('network')) return 'business_networking';
    if (normalized.includes('book')) return 'bookstore';
    if (normalized.includes('wellness') || normalized.includes('fitness')) return 'wellness_walk';
    if (normalized.includes('movie') || normalized.includes('cinema')) return 'movies';
    return 'cafe_conversation';
  }

  private async findPendingOrThrow(companionId: string, requestId: string) {
    // Accept pending OR counter_proposed (companion can still accept their own counter)
    const req = await this.prisma.bookingRequest.findFirst({
      where: { id: requestId, companionId, status: { in: ['pending', 'counter_proposed'] } },
    });
    if (!req) throw new NotFoundException('Pending booking request not found');
    if (new Date() > req.expiresAt) throw new BadRequestException('This request has expired');
    return req;
  }

  private generatePassCode(initials: string): string {
    // 4-digit numeric start PIN matching audit spec CB-SEC-07 & mobile app inputs
    return randomInt(1000, 10000).toString();
  }
}
