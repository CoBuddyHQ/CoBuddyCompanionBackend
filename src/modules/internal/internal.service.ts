import { Injectable, NotFoundException, Logger, BadRequestException, ServiceUnavailableException, Inject, forwardRef, Optional } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import type { Response } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import { InternalCompanionQueryDto } from './dto/internal.dto';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { SessionGateway } from '../sessions/session.gateway';
import { MasterDataService } from '../master-data/master-data.service';
import {
  buildActivePresenceWhere,
  getCompanionUnavailableReason,
  isCompanionCurrentlyOnline,
} from '../availability/presence.util';
import {
  BOOKING_POLICY_VERSION,
  DEFAULT_BOOKING_POLICY,
  getLocalCalendarDayIndex,
  getPaymentHoldMinutesForMode,
  hasSessionGapConflict,
  inferBookingMode,
  isAllowedDurationHours,
  resolveBookingPolicy,
} from '../availability/booking-policy.util';
import { recordPendingCompanionCallSignal } from '../sessions/call-ice.util';
import {
  calculateExactHaversineKm,
  calculateHaversineKm as computeHaversineKm,
  isValidNonZeroLatLng,
} from '../maps/geo.util';
import {
  addDaysYmd,
  buildCompanionServicesAndPricing,
  buildIstInstant,
  buildPublicBookingRules,
  buildPublicTravelPreference,
  buildScheduleSummary,
  extractLocalizedText,
  formatMinutesToTimeLabel,
  getDayShortInTimeZone,
  normalizeDateToYmd,
  orderWeeklySchedules,
  parseTimeLabelToMinutes,
  parseTimeRangeToMinutes,
} from './companion-catalog.util';

@Injectable()
export class InternalService {
  private readonly logger = new Logger(InternalService.name);

  constructor(
    private prisma: PrismaService,
    private notificationsGateway: NotificationsGateway,
    @Inject(forwardRef(() => SessionGateway))
    private sessionGateway?: SessionGateway,
    @Optional() private readonly masterData?: MasterDataService,
  ) {}

  private normalizeCategory(raw: string): any {
    if (!raw) return null;
    const lower = raw.toLowerCase().trim().replace(/[\s\-_]+/g, '_');
    const mapping: Record<string, string> = {
      cafe_conversation: 'cafe_conversation',
      cafe: 'cafe_conversation',
      coffee: 'cafe_conversation',
      coffee_meetups: 'cafe_conversation',
      cafe_hopping: 'cafe_conversation',
      coffee_cafe_hopping: 'cafe_conversation',
      'int_3': 'cafe_conversation',
      'int-3': 'cafe_conversation',
      city_walk: 'city_walk',
      city_walks: 'city_walk',
      city: 'city_walk',
      city_guide_walk: 'city_walk',
      city_walks_photography: 'city_walk',
      'int_7': 'city_walk',
      'int-7': 'city_walk',
      art_culture: 'art_culture',
      art: 'art_culture',
      art_galleries: 'art_culture',
      art_galleries_museums: 'art_culture',
      museums: 'art_culture',
      'int_2': 'art_culture',
      'int-2': 'art_culture',
      food_experience: 'food_experience',
      food: 'food_experience',
      food_tastings: 'food_experience',
      food_tastings_fine_dining: 'food_experience',
      dining: 'food_experience',
      italian_cuisine: 'food_experience',
      'int_1': 'food_experience',
      'int-1': 'food_experience',
      shopping_assistance: 'shopping_assistance',
      shopping: 'shopping_assistance',
      shopping_style_guide: 'shopping_assistance',
      shopping_lifestyle: 'shopping_assistance',
      'int_10': 'shopping_assistance',
      'int-10': 'shopping_assistance',
      events: 'events',
      live_music: 'events',
      live_music_events: 'events',
      concerts: 'events',
      nightlife: 'events',
      nightlife_events: 'events',
      'int_5': 'events',
      'int-5': 'events',
      'int_8': 'events',
      'int-8': 'events',
      bookstore: 'bookstore',
      bookstores: 'bookstore',
      study: 'bookstore',
      study_buddy: 'bookstore',
      bookstores_literature: 'bookstore',
      'int_9': 'bookstore',
      'int-9': 'bookstore',
      wellness_walk: 'wellness_walk',
      fitness: 'wellness_walk',
      fitness_workout: 'wellness_walk',
      fitness_morning_walks: 'wellness_walk',
      workout: 'wellness_walk',
      parks: 'wellness_walk',
      'int_6': 'wellness_walk',
      'int-6': 'wellness_walk',
      movies: 'movies',
      movie: 'movies',
      cinema: 'movies',
      movies_cinema: 'movies',
      movie_buffs: 'movies',
      'int_4': 'movies',
      'int-4': 'movies',
      business_networking: 'business_networking',
      networking: 'business_networking',
      networking_biz: 'business_networking',
    };
    return mapping[lower] || mapping[raw.toLowerCase().trim()] || null;
  }

  // ── GET /api/v1/internal/companions ─────────────────────────────────────────
  async getCompanions(query: InternalCompanionQueryDto) {
    const page = Math.max(Number(query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
    const skip = (page - 1) * limit;

    const isScheduledMode = query.bookingMode === 'scheduled';
    const now = new Date();
    const andClauses: Record<string, any>[] = !isScheduledMode
      ? [buildActivePresenceWhere(now)]
      : [
          {
            OR: [
              { vacationMode: null },
              { vacationMode: { enabled: false } },
              {
                AND: [
                  { vacationMode: { awayFrom: { not: null } } },
                  { vacationMode: { returnOn: { not: null } } },
                ],
              },
            ],
          },
        ];

    const whereClause: any = {
      accountStatus: 'active',
      verificationStatus: 'approved',
      profileStatus: { in: ['approved', 'published'] },
    };

    if (query.city) {
      whereClause.city = { contains: query.city, mode: 'insensitive' };
    }
    if (query.gender) {
      whereClause.gender = { equals: query.gender, mode: 'insensitive' };
    }
    if (query.search) {
      andClauses.push({
        OR: [
          { displayName: { contains: query.search, mode: 'insensitive' } },
          { tagline: { contains: query.search, mode: 'insensitive' } },
          { bio: { contains: query.search, mode: 'insensitive' } },
        ],
      });
    }
    if (query.minRating && Number(query.minRating) > 0) {
      whereClause.rating = { gte: Number(query.minRating) };
    }
    if (query.maxPrice && Number(query.maxPrice) > 0) {
      whereClause.hourlyRate = { lte: Number(query.maxPrice) };
    }
    // Note: query.isOnline is always enforced authoritatively via buildActivePresenceWhere(now) above.
    whereClause.AND = andClauses;
    if (query.category) {
      const bundle = await this.masterData?.getBundle?.().catch(() => null);
      const normalized = MasterDataService.resolveCategoryEnum(query.category, bundle?.interests, false);
      if (normalized) {
        whereClause.categories = {
          some: {
            category: normalized,
          },
        };
      }
    }
    const customerLat = query.lat !== undefined ? Number(query.lat) : undefined;
    const customerLng = query.lng !== undefined ? Number(query.lng) : undefined;
    const hasCustomerCoords =
      !isScheduledMode &&
      customerLat !== undefined &&
      customerLng !== undefined &&
      isValidNonZeroLatLng(customerLat, customerLng);
    const requestedMaxDistance =
      !isScheduledMode &&
      query.maxDistance !== undefined &&
      Number.isFinite(Number(query.maxDistance)) &&
      Number(query.maxDistance) > 0
        ? Number(query.maxDistance)
        : undefined;
    // P0-01: Book Now requires valid location context — never return unrestricted global results.
    if (!isScheduledMode && !hasCustomerCoords) {
      return {
        companions: [],
        total: 0,
        page,
        limit,
        totalPages: 1,
        reasonCode: 'GPS_REQUIRED',
        message: 'Enable location or select a public venue to find nearby companions.',
      };
    }
    // Book Now defaults to 5 km and enforces server-side cap (max 10 km).
    const maxDistanceFilter =
      !isScheduledMode && hasCustomerCoords
        ? Math.min(10, Math.max(1, requestedMaxDistance ?? 5))
        : requestedMaxDistance;

    const bundle = await this.masterData?.getBundle?.().catch(() => null);
    const shouldFilterDistanceInMemory = hasCustomerCoords && maxDistanceFilter !== undefined;
    const [companions, total] = await Promise.all([
      this.prisma.companion.findMany({
        where: whereClause,
        include: {
          serviceAreas: true,
          categories: true,
          languages: true,
          galleryPhotos: { orderBy: { sortOrder: 'asc' } },
          weeklySchedules: true,
          customSlots: true,
          dateOverrides: true,
          vacationMode: true,
          settings: { select: { showAge: true, showInSearch: true } },
          kyc: { select: { policeVerificationUrl: true } },
        },
        ...(shouldFilterDistanceInMemory ? {} : { skip, take: limit }),
        orderBy: { rating: 'desc' },
      }),
      this.prisma.companion.count({ where: whereClause }),
    ]);

    const searchable = companions.filter((c: any) => {
      if (c?.settings?.showInSearch === false) return false;
      if (isScheduledMode) {
        if (c?.workPreferences && typeof c.workPreferences === 'object' && (c.workPreferences as any).acceptScheduledBookings === false) {
          return false;
        }
        if (c?.vacationMode?.enabled === true) {
          const hasBoundedDates = Boolean(c.vacationMode?.awayFrom && c.vacationMode?.returnOn);
          if (!hasBoundedDates) return false;
        }
      }
      return true;
    });
    this.logger.log(
      `Matched ${searchable.length} published companions (mode=${isScheduledMode ? 'scheduled' : 'book_now'}) from ${total} eligible records.`,
    );

    const busy = await this.readBusyWindows(searchable.map(c => c.id), undefined, 7, bundle);
    let sanitizedWithExact: Array<{ publicItem: any; exactDistKm: number | null }> = searchable.map((c) => {
      const exactDistKm = !isScheduledMode && hasCustomerCoords
        ? this.computeExactCompanionDistanceKm(c, customerLat!, customerLng!, now, true)
        : null;
      const publicItem = this.sanitizeCompanionPublic(
        c,
        bundle,
        hasCustomerCoords ? { lat: customerLat!, lng: customerLng! } : undefined,
        busy.get(c.id),
        !isScheduledMode,
      );
      return { publicItem, exactDistKm };
    });

    if (shouldFilterDistanceInMemory && maxDistanceFilter !== undefined) {
      // P0-02: Filter and sort by UNROUNDED distance BEFORE rounding for display.
      sanitizedWithExact = sanitizedWithExact
        .filter(({ publicItem, exactDistKm }) => {
          if (typeof exactDistKm !== 'number' || !Number.isFinite(exactDistKm)) return false;
          const radiusLimit =
            typeof publicItem.travelRadius === 'number' && publicItem.travelRadius > 0
              ? Math.max(1, publicItem.travelRadius)
              : maxDistanceFilter;
          return exactDistKm <= maxDistanceFilter && exactDistKm <= radiusLimit;
        })
        .sort((a, b) => {
          const distDiff = (a.exactDistKm ?? 9999) - (b.exactDistKm ?? 9999);
          if (distDiff !== 0) return distDiff;
          const ratingDiff = (Number(b.publicItem.rating) || 0) - (Number(a.publicItem.rating) || 0);
          if (ratingDiff !== 0) return ratingDiff;
          return (Number(a.publicItem.hourlyRate) || Number.MAX_SAFE_INTEGER) - (Number(b.publicItem.hourlyRate) || Number.MAX_SAFE_INTEGER);
        });
      const matchedTotal = sanitizedWithExact.length;
      const sliced = sanitizedWithExact.slice(skip, skip + limit).map((e) => e.publicItem);
      return {
        companions: sliced,
        total: matchedTotal,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(matchedTotal / limit)),
      };
    }

    const sanitized = sanitizedWithExact.map((e) => e.publicItem);

    return {
      companions: sanitized,
      total:
        searchable.length < companions.length
          ? Math.max(sanitized.length, total - (companions.length - searchable.length))
          : total,
      page,
      limit,
      totalPages: Math.max(
        1,
        Math.ceil(
          (searchable.length < companions.length
            ? Math.max(sanitized.length, total - (companions.length - searchable.length))
            : total) / limit,
        ),
      ),
    };
  }

  // ── GET /api/v1/internal/companions/:id ─────────────────────────────────────
  async getCompanionById(id: string) {
    const bundle = await this.masterData?.getBundle?.().catch(() => null);
    const companion = await this.prisma.companion.findFirst({
      where: {
        id,
        accountStatus: 'active',
        verificationStatus: 'approved',
        profileStatus: { in: ['approved', 'published'] },
        deletedAt: null,
      },
      include: {
        serviceAreas: true,
        categories: true,
        languages: true,
        galleryPhotos: { orderBy: { sortOrder: 'asc' } },
        weeklySchedules: true,
        customSlots: true,
        dateOverrides: true,
        vacationMode: true,
        settings: { select: { showAge: true, showInSearch: true } },
        kyc: { select: { policeVerificationUrl: true } },
        reviews: {
          where: { isPublic: true },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!companion) {
      throw new NotFoundException(`Companion with ID ${id} not found or not currently published`);
    }

    const busy = await this.readBusyWindows([id], undefined, 7, bundle);
    return this.sanitizeCompanionPublic(companion, bundle, undefined, busy.get(id));
  }

  // ── GET /api/v1/internal/companions/:id/availability ────────────────────────
  async getCompanionAvailability(
    id: string,
    query?: { startDate?: string; days?: number; durationHours?: number; bookingMode?: string },
  ) {
    const companion = await this.prisma.companion.findFirst({
      where: {
        id,
        accountStatus: 'active',
        verificationStatus: 'approved',
        profileStatus: { in: ['approved', 'published'] },
        deletedAt: null,
      },
      include: {
        weeklySchedules: true,
        customSlots: true,
        dateOverrides: true,
        vacationMode: true,
        categories: true,
      },
    });

    if (!companion) {
      throw new NotFoundException(`Companion with ID ${id} not found or unavailable`);
    }

    const bundle = await this.masterData?.getBundle?.().catch(() => null);
    const policy = resolveBookingPolicy(bundle?.systemConfig);
    const isBookNow = query?.bookingMode === 'book_now';
    const days = isBookNow
      ? 1
      : Math.min(Math.max(Math.round(Number(query?.days) || policy.advanceWindowDays), 1), policy.advanceWindowDays);
    const busy = await this.readBusyWindows([id], isBookNow ? undefined : query?.startDate, days, bundle);
    return this.buildAvailability(companion, bundle, busy.get(id) ?? [], { ...query, days });
  }

  // Two range queries per page, including conflicts just outside the requested days.
  private async readBusyWindows(ids: string[], from: string | undefined, days: number, bundle: any) {
    const byId = new Map<string, Array<{ startMs: number; endMs: number }>>();
    if (!ids.length) return byId;
    const zone = 'Asia/Kolkata';
    const start = normalizeDateToYmd(from, zone) || normalizeDateToYmd(new Date(), zone)!;
    const gap = resolveBookingPolicy(bundle?.systemConfig).betweenSessionGapMinutes * 60000;
    const startTime = new Date(buildIstInstant(start, 0, zone).getTime() - gap);
    const endTime = new Date(buildIstInstant(addDaysYmd(start, days), 0, zone).getTime() + gap);
    const companionId = ids.length === 1 ? ids[0] : { in: ids };
    const [sessions, requests] = await Promise.all([
      this.prisma.session.findMany({
        where: {
          companionId, status: { in: ['upcoming', 'pre_arrival', 'checked_in', 'active', 'extending'] },
          scheduledStart: { lt: endTime }, scheduledEnd: { gt: startTime },
        },
        select: { companionId: true, scheduledStart: true, scheduledEnd: true },
      }),
      this.prisma.bookingRequest.findMany({
        where: {
          companionId,
          status: { in: ['pending', 'accepted', 'counter_proposed'] },
          OR: [
            { proposedStart: { lt: endTime }, proposedEnd: { gt: startTime } },
            { counterProposedStart: { lt: endTime }, counterProposedEnd: { gt: startTime } },
          ],
        },
        select: {
          companionId: true,
          status: true,
          expiresAt: true,
          proposedStart: true,
          proposedEnd: true,
          counterProposedStart: true,
          counterProposedEnd: true,
        },
      }),
    ]);
    const add = (id: string, start: Date, end: Date) => {
      const slots = byId.get(id) ?? [];
      slots.push({ startMs: new Date(start).getTime(), endMs: new Date(end).getTime() });
      byId.set(id, slots);
    };
    for (const s of sessions) add(s.companionId ?? ids[0], s.scheduledStart, s.scheduledEnd);
    for (const r of requests) {
      if (!r.expiresAt || new Date(r.expiresAt).getTime() > Date.now()) {
        const startSlot =
          r.status === 'counter_proposed' && r.counterProposedStart
            ? r.counterProposedStart
            : r.proposedStart;
        const endSlot =
          r.status === 'counter_proposed' && r.counterProposedEnd
            ? r.counterProposedEnd
            : r.proposedEnd;
        add(r.companionId ?? ids[0], startSlot, endSlot);
        if (r.status === 'counter_proposed' && r.counterProposedStart && r.counterProposedEnd) {
          add(r.companionId ?? ids[0], r.proposedStart, r.proposedEnd);
        }
      }
    }
    return byId;
  }

  private buildAvailability(
    companion: any, bundle: any, busyWindows: Array<{ startMs: number; endMs: number }>,
    query: { days?: number; startDate?: string; durationHours?: number; bookingMode?: string },
  ) {
    const bookingPolicy = resolveBookingPolicy(bundle?.systemConfig);
    const timeZone = bookingPolicy.timezone || 'Asia/Kolkata';
    const requestedMode: 'book_now' | 'scheduled' | undefined =
      query.bookingMode === 'book_now' || query.bookingMode === 'scheduled'
        ? query.bookingMode
        : undefined;
    const isBookNow = requestedMode === 'book_now';
    const requestedDurationHrs =
      query.durationHours !== undefined && query.durationHours !== null ? Number(query.durationHours) : 1;
    if (!Number.isFinite(requestedDurationHrs) || !isAllowedDurationHours(requestedDurationHrs, bookingPolicy)) {
      throw new BadRequestException(
        `Duration must be one of: ${(bookingPolicy.durationOptionsHours || [1, 2, 3]).join(', ')} hour(s).`,
      );
    }
    const durationMinutes = Math.round(requestedDurationHrs * 60);
    const now = new Date(Date.now());
    const nowMs = now.getTime();
    const todayYmd = normalizeDateToYmd(now, timeZone)!;
    const todayIdx = getLocalCalendarDayIndex(now, timeZone);
    const requestedStartYmd = normalizeDateToYmd(query.startDate, timeZone);
    const daysCount = isBookNow
      ? 1
      : Math.min(Math.max(Math.round(Number(query.days) || bookingPolicy.advanceWindowDays), 1), bookingPolicy.advanceWindowDays);
    const startYmd = isBookNow ? todayYmd : requestedStartYmd || todayYmd;
    const gapMinutes = bookingPolicy.betweenSessionGapMinutes;
    const sysHours = bundle?.systemConfig?.serviceHours;
    const adminOpenMin = parseTimeLabelToMinutes(sysHours?.openTime);
    const adminCloseMin = parseTimeLabelToMinutes(sysHours?.closeTime);
    const hasValidAdminServiceHours =
      adminOpenMin !== null && adminCloseMin !== null && adminCloseMin > adminOpenMin;

    const weeklySchedules = orderWeeklySchedules(companion.weeklySchedules || []);
    const hasWeeklySchedule = weeklySchedules.length > 0;
    const customSlots = companion.customSlots || [];
    const dateOverrides = companion.dateOverrides || [];
    const vacation = companion.vacationMode;
    const vacAwayYmd = vacation?.enabled ? normalizeDateToYmd(vacation.awayFrom, timeZone) : null;
    const vacReturnYmd = vacation?.enabled ? normalizeDateToYmd(vacation.returnOn, timeZone) : null;

    const hourlyRate = companion.hourlyRate === null || companion.hourlyRate === undefined ? null : Number(companion.hourlyRate);
    const hasBookableRate = hourlyRate !== null && Number.isFinite(hourlyRate) && hourlyRate > 0;
    const isOnlineNow = isCompanionCurrentlyOnline(companion, now);

    type AvailabilityReasonCode =
      | 'OFFLINE'
      | 'VACATION'
      | 'BUSY'
      | 'NO_NEAR_SLOT'
      | 'CLOSED'
      | 'MISSING_GPS'
      | 'OUT_OF_AREA'
      | 'STALE_SLOT';

    const daysResult: Array<{
      date: string;
      dayName: string;
      status: 'available' | 'vacation' | 'blocked_date' | 'day_off' | 'offline' | 'unscheduled_default' | 'no_slots';
      reason?: string;
      reasonCode?: AvailabilityReasonCode;
      slots: Array<{
        slotId: string;
        time: string;
        isoStart: string;
        isoEnd: string;
        available: boolean;
        reason?: string;
        reasonCode?: AvailabilityReasonCode;
      }>;
    }> = [];

    for (let i = 0; i < daysCount; i += 1) {
      const ymd = addDaysYmd(startYmd, i);
      const dayName = getDayShortInTimeZone(ymd, timeZone);

      if (isBookNow && requestedStartYmd && requestedStartYmd !== todayYmd) {
        daysResult.push({
          date: todayYmd,
          dayName: getDayShortInTimeZone(todayYmd, timeZone),
          status: 'no_slots',
          reason: 'Book Now is available for today only. Use Schedule Later for upcoming dates.',
          reasonCode: 'NO_NEAR_SLOT',
          slots: [],
        });
        break;
      }

      if (!hasBookableRate) {
        daysResult.push({
          date: ymd,
          dayName,
          status: 'offline',
          reason: 'Companion pricing is not published yet.',
          reasonCode: 'CLOSED',
          slots: [],
        });
        continue;
      }

      if (vacation?.enabled) {
        const startsBeforeOrOn = !vacAwayYmd || ymd >= vacAwayYmd;
        const endsOnOrAfter = !vacReturnYmd || ymd <= vacReturnYmd;
        if (startsBeforeOrOn && endsOnOrAfter) {
          daysResult.push({
            date: ymd,
            dayName,
            status: 'vacation',
            reason: vacation.returnOn
              ? `Companion is on vacation until ${vacation.returnOn}.`
              : 'Companion is currently on vacation.',
            reasonCode: 'VACATION',
            slots: [],
          });
          continue;
        }
      }

      // Book Now strictly requires companion to be genuinely online right now,
      // even when a recurring weekly schedule exists.
      if (isBookNow && !isOnlineNow) {
        daysResult.push({
          date: ymd,
          dayName,
          status: 'offline',
          reason: 'Companion is currently offline for Book Now requests.',
          reasonCode: 'OFFLINE',
          slots: [],
        });
        continue;
      }

      const fullDayOverride = dateOverrides.find((ov: any) => {
        if (!ov.fullDay) return false;
        const s = normalizeDateToYmd(ov.startDate, timeZone);
        const e = normalizeDateToYmd(ov.endDate, timeZone) || s;
        return Boolean(s && ymd >= s && e && ymd <= e);
      });
      if (fullDayOverride) {
        daysResult.push({
          date: ymd,
          dayName,
          status: 'blocked_date',
          reason: 'Companion marked this date unavailable.',
          reasonCode: 'CLOSED',
          slots: [],
        });
        continue;
      }

      const partialOverrides = dateOverrides
        .filter((ov: any) => {
          if (ov.fullDay) return false;
          const s = normalizeDateToYmd(ov.startDate, timeZone);
          const e = normalizeDateToYmd(ov.endDate, timeZone) || s;
          return Boolean(s && ymd >= s && e && ymd <= e);
        })
        .map((ov: any) => ({
          startMin: parseTimeLabelToMinutes(ov.startTime),
          endMin: parseTimeLabelToMinutes(ov.endTime),
        }))
        .filter((w) => w.startMin !== null && w.endMin !== null) as Array<{ startMin: number; endMin: number }>;

      const dayCustomWindows = customSlots
        .filter((cs: any) => {
          const csYmd = normalizeDateToYmd(cs.date, timeZone);
          return csYmd === ymd || (cs.repeat && csYmd && getDayShortInTimeZone(csYmd, timeZone) === dayName);
        })
        .map((cs: any) => ({
          startMin: parseTimeLabelToMinutes(cs.startTime),
          endMin: parseTimeLabelToMinutes(cs.endTime),
        }))
        .filter((w) => w.startMin !== null && w.endMin !== null && w.endMin! > w.startMin!) as Array<{
          startMin: number;
          endMin: number;
        }>;

      const windows: Array<{ startMin: number; endMin: number }> = [...dayCustomWindows];
      let status: 'available' | 'day_off' | 'offline' | 'unscheduled_default' | 'no_slots' = 'available';
      let reason: string | undefined;

      if (hasWeeklySchedule) {
        const weeklyMatch = weeklySchedules.find((ws) => ws.day.toLowerCase() === dayName.toLowerCase());
        if (!weeklyMatch || !weeklyMatch.active) {
          if (windows.length === 0) {
            daysResult.push({
              date: ymd,
              dayName,
              status: 'day_off',
              reason: `Not scheduled on ${dayName}.`,
              reasonCode: 'CLOSED',
              slots: [],
            });
            continue;
          }
        } else {
          const parsedRange = parseTimeRangeToMinutes(weeklyMatch.times);
          if (parsedRange) {
            windows.push(parsedRange);
          }
        }
      } else if (windows.length === 0) {
        // P0-04: Never fabricate default 9 AM–9 PM slots when no availability is published.
        daysResult.push({
          date: ymd,
          dayName,
          status: 'no_slots',
          reason: 'Companion has not published availability.',
          reasonCode: 'CLOSED',
          slots: [],
        });
        continue;
      }

      // P0-04: Intersect published Companion hours with Admin service hours when configured.
      const effectiveWindows = hasValidAdminServiceHours
        ? windows
            .map((w) => ({
              startMin: Math.max(w.startMin, adminOpenMin!),
              endMin: Math.min(w.endMin, adminCloseMin!),
            }))
            .filter((w) => w.endMin > w.startMin)
        : windows;

      if (effectiveWindows.length === 0) {
        daysResult.push({
          date: ymd,
          dayName,
          status: 'no_slots',
          reason: `No valid time window within service hours for ${dayName}.`,
          reasonCode: 'CLOSED',
          slots: [],
        });
        continue;
      }

      const stepMinutes = isBookNow ? 15 : 60;
      const minCutLeadBookNow =
        bookingPolicy.minAcceptWindowMinutes +
        bookingPolicy.bookNowPayHoldMinutes +
        bookingPolicy.travelPrepMinutes;
      const effectiveBookNowLeadMin = Math.max(
        bookingPolicy.bookNowLeadMinutes ?? DEFAULT_BOOKING_POLICY.bookNowLeadMinutes!,
        minCutLeadBookNow,
      );
      const bookNowMinStartMs = nowMs + effectiveBookNowLeadMin * 60_000;
      const bookNowMaxStartMs = nowMs + bookingPolicy.bookNowMaxHoursAway * 3_600_000;

      const candidateMinutes = new Set<number>();
      for (const win of effectiveWindows) {
        const firstStep = Math.ceil(win.startMin / stepMinutes) * stepMinutes;
        for (let m = firstStep; m + durationMinutes <= win.endMin; m += stepMinutes) {
          const candidateStart = buildIstInstant(ymd, m, timeZone);
          const candidateMs = candidateStart.getTime();
          if (isBookNow) {
            const candidateEndCheck = new Date(candidateMs + durationMinutes * 60_000 - 1);
            if (getLocalCalendarDayIndex(candidateStart, timeZone) !== todayIdx) continue;
            if (bookingPolicy.allowCrossMidnightEnd !== true && getLocalCalendarDayIndex(candidateEndCheck, timeZone) !== todayIdx) {
              continue;
            }
            if (candidateMs < bookNowMinStartMs || candidateMs > bookNowMaxStartMs) continue;
          } else if (requestedMode === 'scheduled' && getLocalCalendarDayIndex(candidateStart, timeZone) === todayIdx) {
            // Phase 1 separation: today's Scheduled slots must start strictly AFTER the Book Now window.
            if (candidateMs <= bookNowMaxStartMs) continue;
          }
          candidateMinutes.add(m);
        }
      }

      const sortedMins = [...candidateMinutes].sort((a, b) => a - b);
      const slots = sortedMins.map((startMin) => {
        const time = formatMinutesToTimeLabel(startMin);
        const startInstant = buildIstInstant(ymd, startMin, timeZone);
        const endInstant = new Date(startInstant.getTime() + durationMinutes * 60 * 1000);
        const slotStartMs = startInstant.getTime();
        const slotEndMs = endInstant.getTime();
        const slotId = `${companion.id}:${ymd}:${startMin}:${durationMinutes}`;

        const mode = inferBookingMode(startInstant, now, requestedMode, bookingPolicy.bookNowMaxHoursAway);
        const hold = getPaymentHoldMinutesForMode(startInstant, now, mode, bookingPolicy);
        const minCutLead = bookingPolicy.minAcceptWindowMinutes + hold + bookingPolicy.travelPrepMinutes;
        const lead =
          mode === 'book_now'
            ? Math.max(bookingPolicy.bookNowLeadMinutes ?? DEFAULT_BOOKING_POLICY.bookNowLeadMinutes!, minCutLead)
            : minCutLead;
        if (slotStartMs < nowMs + lead * 60000) {
          return {
            slotId,
            time,
            isoStart: startInstant.toISOString(),
            isoEnd: endInstant.toISOString(),
            available: false,
            reason: 'Past or too soon',
            reasonCode: 'NO_NEAR_SLOT' as AvailabilityReasonCode,
          };
        }
        const blockedByOverride = partialOverrides.some(
          (ov) => startMin < ov.endMin && startMin + durationMinutes > ov.startMin,
        );
        if (blockedByOverride) {
          return {
            slotId,
            time,
            isoStart: startInstant.toISOString(),
            isoEnd: endInstant.toISOString(),
            available: false,
            reason: 'Companion unavailable',
            reasonCode: 'CLOSED' as AvailabilityReasonCode,
          };
        }
        const blockedByBooking = busyWindows.some((bw) =>
          hasSessionGapConflict(slotStartMs, slotEndMs, bw.startMs, bw.endMs, gapMinutes),
        );
        if (blockedByBooking) {
          return {
            slotId,
            time,
            isoStart: startInstant.toISOString(),
            isoEnd: endInstant.toISOString(),
            available: false,
            reason: 'Already booked',
            reasonCode: 'BUSY' as AvailabilityReasonCode,
          };
        }
        return {
          slotId,
          time,
          isoStart: startInstant.toISOString(),
          isoEnd: endInstant.toISOString(),
          available: true,
        };
      });

      const anyAvailable = slots.some((s) => s.available);
      const dayReasonCode: AvailabilityReasonCode | undefined = anyAvailable
        ? undefined
        : slots.length > 0 && slots.every((s) => s.reasonCode === 'BUSY')
          ? 'BUSY'
          : isBookNow
            ? 'NO_NEAR_SLOT'
            : slots.length > 0 && slots.some((s) => s.reasonCode === 'CLOSED')
              ? 'CLOSED'
              : 'NO_NEAR_SLOT';
      daysResult.push({
        date: ymd,
        dayName,
        status: anyAvailable ? status : 'no_slots',
        reason: anyAvailable
          ? reason
          : isBookNow
            ? 'No instant availability today within the next window.'
            : reason || 'All slots on this date are booked or past.',
        ...(dayReasonCode ? { reasonCode: dayReasonCode } : {}),
        slots,
      });
    }

    const nextAvailableSlot = daysResult
      .flatMap((d) => d.slots)
      .find((s) => s.available);
    const overallReasonCode: AvailabilityReasonCode | undefined = nextAvailableSlot
      ? undefined
      : daysResult[0]?.reasonCode || (isBookNow ? 'NO_NEAR_SLOT' : 'CLOSED');

    return {
      companionId: companion.id,
      serverTime: now.toISOString(),
      timezone: timeZone,
      timeZone,
      policyVersion: bookingPolicy.policyVersion || BOOKING_POLICY_VERSION,
      bookingMode: requestedMode ?? null,
      durationHours: requestedDurationHrs,
      schedulePublished: hasWeeklySchedule || customSlots.length > 0,
      isAvailable: isOnlineNow,
      hourlyRate,
      sessionDuration: companion.sessionDuration,
      nextAvailableStart: nextAvailableSlot?.isoStart ?? null,
      ...(overallReasonCode ? { reasonCode: overallReasonCode } : {}),
      vacationMode: vacation?.enabled
        ? { enabled: true, awayFrom: vacation.awayFrom || null, returnOn: vacation.returnOn || null }
        : { enabled: false },
      days: daysResult,
    };
  }

  // ── POST /api/v1/internal/companions/:id/reviews ───────────────────────────
  async createInternalReview(companionId: string, dto: any) {
    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
    });
    if (!companion) {
      throw new NotFoundException(`Companion with ID ${companionId} not found`);
    }

    // Try finding the session by sessionId or by requestId (which matches bookingId)
    const session = await this.prisma.session.findFirst({
      where: {
        OR: [
          ...(dto.sessionId ? [{ id: dto.sessionId }] : []),
          ...(dto.bookingId ? [{ requestId: dto.bookingId }] : []),
          ...(dto.bookingId ? [{ id: dto.bookingId }] : []),
        ],
      },
    });

    const targetSessionId = session?.id || dto.sessionId || dto.bookingId;
    const VALID_CATEGORIES = new Set([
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
    ]);
    const rawCategory = String(session?.category || 'cafe_conversation').trim().toLowerCase();
    const category = VALID_CATEGORIES.has(rawCategory) ? rawCategory : 'cafe_conversation';
    const sessionDate = session?.scheduledStart || new Date();
    const durationMinutes = session?.durationMinutes || 60;
    const customerInitials = dto.customerInitials || session?.customerInitials || 'C.U.';
    const highlights = Array.isArray(dto.highlights)
      ? dto.highlights
      : Array.isArray(dto.tags)
        ? dto.tags
        : [];
    const comment =
      typeof dto.comment === 'string' && dto.comment.trim()
        ? dto.comment.trim()
        : typeof dto.text === 'string' && dto.text.trim()
          ? dto.text.trim()
          : '';
    const ratingInt = Math.max(1, Math.min(5, Math.round(Number(dto.rating) || 5)));

    // Upsert the review in companion DB
    const review = await this.prisma.companionReview.upsert({
      where: { sessionId: targetSessionId },
      update: {
        customerInitials,
        rating: ratingInt,
        highlights,
        comment,
        isPublic: true,
      },
      create: {
        companionId,
        sessionId: targetSessionId,
        customerInitials,
        rating: ratingInt,
        isPublic: true,
        highlights,
        comment,
        sessionCategory: category as any,
        sessionDate,
        durationMinutes,
      },
    });

    // Recalculate average rating and total reviews for the companion
    const agg = await this.prisma.companionReview.aggregate({
      where: { companionId, isPublic: true },
      _avg: { rating: true },
      _count: { rating: true },
    });

    const newRating = Number((agg._avg.rating ?? 5.0).toFixed(1));
    const totalReviews = agg._count.rating;

    await this.prisma.companion.update({
      where: { id: companionId },
      data: {
        rating: newRating,
        totalReviews,
      },
    });

    this.logger.log(
      `[Companion Review] Created review ${review.id} for companion ${companionId} | New Rating: ${newRating} | Total Reviews: ${totalReviews}`,
    );

    return {
      success: true,
      reviewId: review.id,
      rating: newRating,
      totalReviews,
    };
  }

  // ── SANITIZE PUBLIC COMPANION PROFILE ─────────────────────────────────────
  private calculateHaversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
    return Number(computeHaversineKm(lat1, lng1, lat2, lng2).toFixed(1));
  }

  private resolveEligibleLocationCoords(
    c: any,
    now: Date,
    requireFreshLiveGps: boolean,
  ): { lat: number; lng: number; source: 'live_gps' | 'service_area_center' } | null {
    const wp =
      c?.workPreferences && typeof c.workPreferences === 'object' && !Array.isArray(c.workPreferences)
        ? (c.workPreferences as Record<string, any>)
        : {};
    const onlineNow = getCompanionUnavailableReason(c) === null;
    const liveLoc = wp.liveLocation;
    const liveLocMs = liveLoc?.updatedAt ? new Date(liveLoc.updatedAt).getTime() : NaN;
    const rawAccuracy = Number(liveLoc?.accuracyMeters ?? liveLoc?.accuracy);
    const hasAcceptableAccuracy =
      liveLoc?.accuracyMeters === undefined && liveLoc?.accuracy === undefined
        ? true
        : Number.isFinite(rawAccuracy) && rawAccuracy > 0 && rawAccuracy <= 500;
    const ageMs = now.getTime() - liveLocMs;
    const hasFreshLiveGps =
      onlineNow &&
      liveLoc?.consentGranted === true &&
      isValidNonZeroLatLng(liveLoc?.latitude, liveLoc?.longitude) &&
      Number.isFinite(liveLocMs) &&
      ageMs >= -120_000 &&
      ageMs < 30 * 60_000 &&
      hasAcceptableAccuracy;
    if (hasFreshLiveGps) {
      return { lat: Number(liveLoc.latitude), lng: Number(liveLoc.longitude), source: 'live_gps' };
    }
    if (requireFreshLiveGps) {
      return null;
    }
    if (isValidNonZeroLatLng(wp.serviceCenter?.latitude, wp.serviceCenter?.longitude)) {
      return {
        lat: Number(wp.serviceCenter.latitude),
        lng: Number(wp.serviceCenter.longitude),
        source: 'service_area_center',
      };
    }
    return null;
  }

  private computeExactCompanionDistanceKm(
    c: any,
    customerLat: number,
    customerLng: number,
    now: Date,
    requireFreshLiveGps: boolean,
  ): number | null {
    const src = this.resolveEligibleLocationCoords(c, now, requireFreshLiveGps);
    if (!src) return null;
    return calculateExactHaversineKm(customerLat, customerLng, src.lat, src.lng);
  }

  private sanitizeCompanionPublic(
    c: any,
    masterBundle?: any,
    customerCoords?: { lat: number; lng: number },
    busyWindows: Array<{ startMs: number; endMs: number }> = [],
    requireFreshLiveGps = false,
  ) {
    const hourlyRate = c.hourlyRate === null || c.hourlyRate === undefined ? null : Number(c.hourlyRate);
    const validHourlyRate = hourlyRate !== null && Number.isFinite(hourlyRate) && hourlyRate > 0 ? hourlyRate : null;

    const availabilitySlots = orderWeeklySchedules(c.weeklySchedules || []);
    const services = buildCompanionServicesAndPricing(
      validHourlyRate,
      c.categories || [],
      c.sessionDuration,
      masterBundle,
      MasterDataService.resolveCategoryEnum,
    );
    const startingRate =
      services.length > 0
        ? Math.min(...services.map((s) => s.hourlyRate))
        : null;

    const rawReviews = c.reviews || [];
    const reviewCount = Number(c.totalReviews) || rawReviews.length;
    const rawRating = Number(c.rating) || 0;
    const reviewAvg =
      reviewCount > 0
        ? (rawRating > 0
            ? rawRating
            : Number(
                (
                  rawReviews.reduce((acc: number, r: any) => acc + Number(r.rating || 0), 0) /
                  Math.max(1, rawReviews.length)
                ).toFixed(1),
              ))
        : 0;

    const formattedReviews = {
      average: reviewAvg,
      count: reviewCount,
      categories: null,
      items: rawReviews.map((r: any) => {
        const rawAuthor = String(r.customerInitials || '').trim();
        const safeAuthor =
          !rawAuthor ||
          rawAuthor.toLowerCase() === 'customer' ||
          /^\+?\d[\d\s-]{6,}$/.test(rawAuthor) ||
          /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(rawAuthor)
            ? 'Verified customer'
            : rawAuthor;
        return {
          id: r.id,
          author: safeAuthor,
          date: r.sessionDate ? new Date(r.sessionDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : 'Recent',
          activity: r.sessionCategory || 'Meetup',
          text: r.comment || '',
          rating: r.rating,
          highlights: r.highlights || [],
        };
      }),
    };

    const verifications: Array<{ label: string; icon: string; color: string }> = [];
    if (c.verificationStatus === 'approved') {
      verifications.push({ label: 'ID Verified', icon: 'badge-account-horizontal-outline', color: '#10B981' });
    }
    if (c.phone || c.verificationStatus === 'approved') {
      verifications.push({ label: 'Phone Verified', icon: 'phone-check-outline', color: '#10B981' });
    }
    if (c.kyc?.policeVerificationUrl) {
      verifications.push({ label: 'Background Checked', icon: 'shield-account-outline', color: '#10B981' });
    }

    const showAge = c.settings?.showAge !== false;
    const computedAge =
      showAge && c.dateOfBirth
        ? Math.floor((Date.now() - new Date(c.dateOfBirth).getTime()) / (365.25 * 24 * 3600 * 1000))
        : null;

    const vacationMode = c.vacationMode?.enabled
      ? {
          enabled: true,
          awayFrom: c.vacationMode.awayFrom || null,
          returnOn: c.vacationMode.returnOn || null,
        }
      : { enabled: false };

    const scheduleSummary = buildScheduleSummary(availabilitySlots, vacationMode);
    const travelPreference = buildPublicTravelPreference(c);
    const rules = buildPublicBookingRules(c);
    const cancellationPolicy =
      extractLocalizedText(masterBundle?.systemConfig?.cancellationPolicy) ||
      'Free cancellation 48h+ before session; 50% refund 24–48h prior.';
    const memberSince = c.createdAt
      ? new Date(c.createdAt).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
      : null;

    const unavailableReason = getCompanionUnavailableReason(c);
    const onlineNow = unavailableReason === null;
    const wp =
      c.workPreferences && typeof c.workPreferences === 'object' && !Array.isArray(c.workPreferences)
        ? (c.workPreferences as Record<string, any>)
        : {};
    const indefiniteVacation =
      c.vacationMode?.enabled === true && (!c.vacationMode?.awayFrom || !c.vacationMode?.returnOn);
    // Use the same one-hour slot calculation as the public availability endpoint.
    const schedule = this.buildAvailability(c, masterBundle, busyWindows, { bookingMode: 'scheduled' });
    const all7DaysOnVacation = schedule.days.every(day => day.status === 'vacation');
    const hasUpcomingScheduledSlots = schedule.days.some(day => day.slots.some(slot => slot.available));
    const scheduledOptedIn =
      (c.accountStatus === undefined || c.accountStatus === null || c.accountStatus === 'active') &&
      (c.verificationStatus === undefined || c.verificationStatus === null || c.verificationStatus === 'approved') &&
      !indefiniteVacation &&
      !all7DaysOnVacation &&
      wp.acceptScheduledBookings !== false;
    const acceptsScheduled = scheduledOptedIn && hasUpcomingScheduledSlots;
    const isBookable = onlineNow || acceptsScheduled;
    const effectiveUnavailableReason = onlineNow
      ? null
      : isBookable
        ? unavailableReason
        : all7DaysOnVacation || indefiniteVacation
          ? 'vacation_mode'
          : wp.acceptScheduledBookings === false
            ? 'scheduled_disabled'
            : !hasUpcomingScheduledSlots
              ? 'no_upcoming_slots'
              : unavailableReason;
    const distSourceCoords = this.resolveEligibleLocationCoords(c, new Date(), requireFreshLiveGps);
    const lastActive = onlineNow
      ? 'Online'
      : effectiveUnavailableReason === 'vacation_mode'
        ? 'On Vacation'
        : c.lastActiveAt
          ? `Last active ${new Date(c.lastActiveAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`
          : 'Offline';

    return {
      id: c.id,
      displayName: c.displayName || null,
      name: c.displayName || null,
      age: computedAge && computedAge >= 18 && computedAge <= 100 ? computedAge : null,
      tagline: c.tagline || null,
      bio: c.bio || null,
      gender: c.gender || null,
      city: c.city || null,
      hourlyRate: hourlyRate,
      startingRate,
      sessionDuration: c.sessionDuration ?? null,
      rating: reviewAvg,
      totalReviews: reviewCount,
      totalSessions: c.totalSessions ?? 0,
      trustScore:
        c.trustScore !== undefined && c.trustScore !== null && Number.isFinite(Number(c.trustScore))
          ? Number(c.trustScore)
          : null,
      responseRate:
        c.responseRate !== undefined && c.responseRate !== null && Number.isFinite(Number(c.responseRate))
          ? Number(c.responseRate)
          : null,
      responseTime: null,
      isAvailable: onlineNow,
      isOnline: onlineNow,
      isBookable,
      isBookNowAvailable: onlineNow,
      acceptsBookNow: onlineNow,
      acceptsScheduled,
      hasUpcomingScheduledSlots,
      unavailableReason: effectiveUnavailableReason,
      lastActive,
      photoUrl: c.photoUrl || null,
      verificationStatus: c.verificationStatus || null,
      verifications,
      memberSince,
      travelPreference,
      travelRadius: c.travelRadius ?? 10,
      // Privacy P0: NEVER expose unrelated companion precise serviceCenter lat/lng to public/discovery APIs.
      // Only expose approximate label + computed Haversine distanceKm.
      serviceAreaLabel:
        c.workPreferences &&
        typeof c.workPreferences === 'object' &&
        !Array.isArray(c.workPreferences) &&
        typeof (c.workPreferences as any).serviceCenter?.label === 'string'
          ? (c.workPreferences as any).serviceCenter.label
          : null,
      serviceCenter: null,
      ...(customerCoords && distSourceCoords
        ? (() => {
            const rawDistKm = this.calculateHaversineKm(
              customerCoords.lat,
              customerCoords.lng,
              distSourceCoords.lat,
              distSourceCoords.lng,
            );
            // Privacy P0: round public discovery distance to 0.5 km steps to prevent triangulation.
            const approxKm = Math.max(0.5, Math.round(rawDistKm * 2) / 2);
            return {
              distanceKm: approxKm,
              approximateDistanceKm: approxKm,
              distance: `~${approxKm} km away`,
              distanceLabel: `~${approxKm} km away`,
              distanceSource: distSourceCoords.source,
            };
          })()
        : {}),
      schedule: scheduleSummary,
      rules,
      cancellationPolicy,
      serviceAreas: (c.serviceAreas || []).map((sa: any) => ({
        id: sa.id,
        area: sa.area,
        city: sa.city,
      })),
      categories: (c.categories || []).map((cat: any) => cat.category),
      services,
      pricing: services.map((s) => ({
        id: s.id,
        category: s.category,
        activityId: s.activityId,
        activity: s.activity,
        price: s.price,
        hourlyRate: s.hourlyRate,
        unit: s.unit,
        icon: s.icon,
        durationMinutes: s.durationMinutes,
      })),
      languages: (c.languages || []).map((l: any) => ({
        language: l.language,
        proficiency: l.proficiency,
      })),
      galleryPhotos: (c.galleryPhotos || []).map((p: any) => ({
        id: p.id,
        url: p.url,
        sortOrder: p.sortOrder,
      })),
      availabilitySlots,
      availability: {
        schedulePublished: availabilitySlots.length > 0 || (c.customSlots?.length || 0) > 0,
        isLiveAvailable: onlineNow,
        sessionDurationMinutes: c.sessionDuration ?? null,
        weeklySchedule: availabilitySlots,
        vacationMode,
        blockedDatesCount: Array.isArray(c.dateOverrides) ? c.dateOverrides.length : 0,
      },
      reviews: formattedReviews,
    };
  }

  // ── S2S: COMPLETE SESSION BY BOOKING ID ──────────────────────────────────────
  async completeSessionByBooking(bookingId: string, payload?: { tip?: number; notes?: string }) {
    const session = await this.prisma.session.findFirst({
      where: {
        OR: [{ requestId: bookingId }, { id: bookingId }],
      },
    });

    if (!session) {
      throw new NotFoundException(`Session for booking ${bookingId} not found`);
    }

    if (session.status === 'completed') {
      return { success: true, alreadyCompleted: true, session };
    }

    if (!['active', 'extending'].includes(session.status)) {
      throw new BadRequestException('Only a verified active session can be completed.');
    }

    const confirmed = Number(session.estimatedTotal);
    const updated = await this.prisma.session.update({
      where: { id: session.id, status: session.status },
      data: {
        status: 'completed',
        checkOutTime: new Date(),
        completedAt: new Date(),
        confirmedEarning: confirmed,
        notes: payload?.notes || (session.notes ? `${session.notes}\nCompleted by customer` : 'Completed by customer'),
      },
    });

    // Finalize companion earnings idempotently
    const existingTx = await this.prisma.earningsTransaction.findFirst({
      where: { sessionId: session.id, type: 'session_earning' },
    });
    if (!existingTx) {
      await this.prisma.earningsTransaction.create({
        data: {
          companionId: session.companionId,
          sessionId: session.id,
          type: 'session_earning',
          status: 'pending_review',
          amount: confirmed,
          customerInitials: session.customerInitials,
          description: `Session: ${session.category.replace(/_/g, ' ')} — ${session.venueName}`,
          payoutEligibleAt: new Date(Date.now() + 48 * 60 * 60 * 1000), // 48h hold — matches earnings clearance & notification
        },
      });

      await this.prisma.companion.update({
        where: { id: session.companionId },
        data: { totalSessions: { increment: 1 } },
      });

      await this.prisma.notification.create({
        data: {
          companionId: session.companionId,
          type: 'payout' as any,
          title: `Session Completed — ₹${confirmed} Earned 🎉`,
          body: `Your earnings of ₹${confirmed} are now in 48h review.`,
          isRead: false,
        },
      }).catch(() => {});
    }

    try {
      this.notificationsGateway?.emitSessionUpdated(session.companionId, {
        sessionId: session.id,
        status: 'completed',
      });
    } catch {}

    this.logger.log(`[S2S] Session ${session.id} for booking ${bookingId} completed by customer.`);
    return { success: true, session: updated };
  }

  // ── S2S: EXTEND SESSION BY BOOKING ID (DISABLED) ─────────────────────────────
  async extendSessionByBooking(_bookingId: string, extraMinutes: number) {
    if (!Number.isInteger(extraMinutes) || extraMinutes < 15 || extraMinutes > 180) {
      throw new BadRequestException('Extension must be 15–180 minutes');
    }
    throw new ServiceUnavailableException(
      'Direct unverified session extension is disabled. Use /extensions/apply-paid after Companion approval and verified payment.',
    );
  }

  // ── S2S: NOTIFY COMPANION OF EXTENSION REQUEST / STATUS UPDATE ───────────────
  async notifySessionExtension(
    bookingId: string,
    payload: {
      extensionId: string;
      status: string;
      extraMinutes: number;
      priceAmount?: number;
      companionEarning?: number;
      currentEndTime: string;
      proposedEndTime: string;
      expiresAt: string;
      customerId: string;
      customerInitials?: string;
      declineReason?: string | null;
      event?: 'requested' | 'cancelled' | 'expired' | 'payment_pending' | 'payment_failed';
    },
  ) {
    if (!payload?.extensionId) {
      throw new BadRequestException('extensionId is required');
    }
    const session = await this.prisma.session.findFirst({
      where: { OR: [{ requestId: bookingId }, { id: bookingId }] },
    });
    if (!session) {
      throw new NotFoundException(`Session for booking ${bookingId} not found`);
    }

    const currentEnd = new Date(payload.currentEndTime);
    const proposedEnd = new Date(payload.proposedEndTime);
    const expiresAt = new Date(payload.expiresAt);
    const normalizedStatus = String(payload.status || 'PENDING').toUpperCase();

    const record = await (this.prisma as any).sessionExtensionRequest.upsert({
      where: { id: payload.extensionId },
      create: {
        id: payload.extensionId,
        sessionId: session.id,
        bookingId: session.requestId || bookingId,
        companionId: session.companionId,
        customerId: payload.customerId || session.customerId,
        customerInitials: payload.customerInitials || session.customerInitials,
        extraMinutes: Number(payload.extraMinutes),
        priceAmount: Number(payload.priceAmount ?? payload.companionEarning ?? 0),
        companionEarning: Number(payload.companionEarning ?? 0),
        currentEndTime: Number.isFinite(currentEnd.getTime()) ? currentEnd : session.scheduledEnd,
        proposedEndTime: Number.isFinite(proposedEnd.getTime()) ? proposedEnd : session.scheduledEnd,
        status: normalizedStatus,
        declineReason: payload.declineReason ?? null,
        expiresAt: Number.isFinite(expiresAt.getTime()) ? expiresAt : new Date(Date.now() + 120_000),
      },
      update: {
        status: normalizedStatus,
        ...(payload.declineReason !== undefined ? { declineReason: payload.declineReason } : {}),
        ...(Number.isFinite(expiresAt.getTime()) ? { expiresAt } : {}),
      },
    });

    const formatted = {
      id: record.id,
      sessionId: record.sessionId,
      bookingId: record.bookingId,
      companionId: record.companionId,
      customerId: record.customerId,
      customerInitials: record.customerInitials || session.customerInitials,
      extraMinutes: record.extraMinutes,
      priceAmount: Number(record.priceAmount),
      companionEarning: Number(record.companionEarning),
      currentEndTime: record.currentEndTime.toISOString(),
      proposedEndTime: record.proposedEndTime.toISOString(),
      status: record.status,
      declineReason: record.declineReason ?? null,
      expiresAt: record.expiresAt.toISOString(),
      respondedAt: record.respondedAt?.toISOString?.() ?? null,
      settledAt: record.settledAt?.toISOString?.() ?? null,
    };

    const isRequested = payload.event === 'requested' || normalizedStatus === 'PENDING';
    const eventName = isRequested ? 'session:extension_requested' : 'session:extension_updated';
    const serverTime = new Date().toISOString();

    this.notificationsGateway?.emitSessionExtensionEvent?.(session.companionId, eventName, {
      extension: formatted,
      sessionId: session.id,
      bookingId: session.requestId || bookingId,
      serverTime,
    });
    this.sessionGateway?.emitToSession(session.id, eventName, {
      extension: formatted,
      sessionId: session.id,
      bookingId: session.requestId || bookingId,
      serverTime,
    });

    if (isRequested) {
      const notif = await this.prisma.notification
        .create({
          data: {
            companionId: session.companionId,
            type: 'session' as any,
            title: `Extension Request: +${formatted.extraMinutes} min`,
            body: `${formatted.customerInitials || 'Customer'} wants to extend (+₹${formatted.companionEarning}). Tap to Accept or Decline.`,
            data: JSON.stringify({
              route: 'CPN_112_ExtendSessionConfirmation',
              params: {
                sessionId: session.id,
                extensionId: formatted.id,
                extendedMinutes: formatted.extraMinutes,
                isReceiving: true,
              },
              sessionId: session.id,
              extensionId: formatted.id,
            }),
            isRead: false,
          },
        })
        .catch(() => null);
      if (notif) {
        this.notificationsGateway?.emitNotification?.(session.companionId, notif);
      }
    }

    return { success: true, extension: formatted, serverTime };
  }

  // ── S2S: APPLY VERIFIED PAID EXTENSION (IDEMPOTENT) ──────────────────────────
  async applyPaidSessionExtension(
    bookingId: string,
    payload: {
      extensionId: string;
      extraMinutes: number;
      companionEarning: number;
      endsAt: string;
      totalMinutes: number;
      extensionMinutes: number;
      paymentId: string;
      paidAt: string;
      version?: number;
    },
  ) {
    if (!payload?.extensionId || !payload?.paymentId || !payload?.endsAt) {
      throw new BadRequestException('extensionId, paymentId, and endsAt are required.');
    }
    const nextEnd = new Date(payload.endsAt);
    const paidAt = payload.paidAt ? new Date(payload.paidAt) : new Date();
    if (!Number.isFinite(nextEnd.getTime())) {
      throw new BadRequestException('Invalid endsAt timestamp.');
    }
    const extraMinutes = Number(payload.extraMinutes);
    const companionEarning = Math.max(0, Number(payload.companionEarning || 0));
    if (!Number.isInteger(extraMinutes) || extraMinutes < 15 || extraMinutes > 180) {
      throw new BadRequestException('Invalid extraMinutes value.');
    }

    const session = await this.prisma.session.findFirst({
      where: { OR: [{ requestId: bookingId }, { id: bookingId }] },
    });
    if (!session) {
      throw new NotFoundException(`Session for booking ${bookingId} not found`);
    }

    const existingExt = await (this.prisma as any).sessionExtensionRequest?.findUnique?.({
      where: { id: payload.extensionId },
    });
    if (existingExt?.status === 'PAID') {
      return {
        success: true,
        duplicate: true,
        endsAt: (session.endsAt || session.scheduledEnd)?.toISOString?.() ?? payload.endsAt,
        durationMinutes: session.durationMinutes,
        extensionMinutes: Number((session as any).extensionMinutes ?? 0),
        serverTime: new Date().toISOString(),
      };
    }

    const nextTotalMinutes = Number.isFinite(Number(payload.totalMinutes))
      ? Number(payload.totalMinutes)
      : Math.max(30, Number(session.durationMinutes || 60)) + extraMinutes;
    const nextExtensionMinutes = Number.isFinite(Number(payload.extensionMinutes))
      ? Number(payload.extensionMinutes)
      : Math.max(0, Number((session as any).extensionMinutes ?? 0)) + extraMinutes;
    const nextEstimated = Number(session.estimatedTotal || 0) + companionEarning;

    const updated = await this.prisma.$transaction(async (tx) => {
      await (tx as any).sessionExtensionRequest.upsert({
        where: { id: payload.extensionId },
        create: {
          id: payload.extensionId,
          sessionId: session.id,
          bookingId: session.requestId || bookingId,
          companionId: session.companionId,
          customerId: session.customerId,
          customerInitials: session.customerInitials,
          extraMinutes,
          priceAmount: companionEarning,
          companionEarning,
          currentEndTime: session.endsAt || session.scheduledEnd,
          proposedEndTime: nextEnd,
          status: 'PAID',
          paymentId: payload.paymentId,
          expiresAt: paidAt,
          settledAt: paidAt,
        },
        update: {
          status: 'PAID',
          paymentId: payload.paymentId,
          proposedEndTime: nextEnd,
          settledAt: paidAt,
        },
      });

      return tx.session.update({
        where: { id: session.id },
        data: {
          status: ['completed', 'cancelled', 'no_show'].includes(session.status)
            ? session.status
            : 'active',
          durationMinutes: nextTotalMinutes,
          extensionMinutes: nextExtensionMinutes,
          endsAt: nextEnd,
          scheduledEnd: nextEnd,
          estimatedTotal: nextEstimated,
          version: { increment: 1 },
        } as any,
      });
    });

    const serverTime = new Date().toISOString();
    const syncPayload = {
      sessionId: updated.id,
      bookingId: session.requestId || bookingId,
      status: updated.status,
      endsAt: nextEnd.toISOString(),
      scheduledEnd: nextEnd.toISOString(),
      durationMinutes: nextTotalMinutes,
      extensionMinutes: nextExtensionMinutes,
      estimatedTotal: nextEstimated,
      extensionId: payload.extensionId,
      version: Number((updated as any).version ?? 0),
      serverTime,
    };

    const endLabel = nextEnd.toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
    const notif = await this.prisma.notification
      .create({
        data: {
          companionId: session.companionId,
          type: 'session' as any,
          title: `Extension Confirmed (+${extraMinutes} min)`,
          body: `Payment verified! Session now ends at ${endLabel} (+₹${companionEarning} earning).`,
          data: JSON.stringify({
            sessionId: session.id,
            extensionId: payload.extensionId,
            endsAt: nextEnd.toISOString(),
          }),
          isRead: false,
        },
      })
      .catch(() => null);
    if (notif) {
      this.notificationsGateway?.emitNotification?.(session.companionId, notif);
    }

    this.notificationsGateway?.emitSessionUpdated?.(session.companionId, syncPayload);
    this.notificationsGateway?.emitSessionExtensionEvent?.(
      session.companionId,
      'session:extension_updated',
      {
        extension: {
          id: payload.extensionId,
          status: 'PAID',
          extraMinutes,
          companionEarning,
          proposedEndTime: nextEnd.toISOString(),
          settledAt: paidAt.toISOString(),
        },
        ...syncPayload,
      },
    );
    this.sessionGateway?.emitToSession(session.id, 'session:updated', syncPayload);
    this.sessionGateway?.emitToSession(session.id, 'session:extension_updated', {
      extension: {
        id: payload.extensionId,
        status: 'PAID',
        extraMinutes,
        companionEarning,
        proposedEndTime: nextEnd.toISOString(),
        settledAt: paidAt.toISOString(),
      },
      ...syncPayload,
    });

    this.logger.log(`[S2S] Applied paid extension ${payload.extensionId} to session ${session.id} (endsAt=${nextEnd.toISOString()}).`);
    return { success: true, ...syncPayload };
  }

  // ── S2S: CREDIT TIP BY BOOKING ID ─────────────────────────────────────────
  async creditTipByBooking(bookingId: string, amount: number) {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Tip amount must be positive.');
    }
    const allowSimulated =
      process.env.ALLOW_SIMULATED_PAYMENTS === 'true' &&
      process.env.NODE_ENV !== 'production';
    if (!allowSimulated) {
      throw new ServiceUnavailableException('Tip processing is not enabled.');
    }

    const session = await this.prisma.session.findFirst({
      where: { OR: [{ requestId: bookingId }, { id: bookingId }] },
    });
    if (!session) {
      throw new NotFoundException(`Session for booking ${bookingId} not found`);
    }

    const tx = await this.prisma.earningsTransaction.create({
      data: {
        companionId: session.companionId,
        sessionId: session.id,
        type: 'safety_bonus',
        status: 'payout_eligible',
        amount,
        customerInitials: session.customerInitials,
        description: `Customer tip / gratuity for ${session.venueName}`,
        payoutEligibleAt: new Date(),
      },
    });

    await this.prisma.notification.create({
      data: {
        companionId: session.companionId,
        type: 'payout' as any,
        title: `You received a ₹${amount} tip! 🎉`,
        body: `${session.customerInitials || 'Customer'} sent a ₹${amount} appreciation tip for your session at ${session.venueName}.`,
        isRead: false,
      },
    }).catch(() => {});

    return { success: true, transactionId: tx.id, amount };
  }

  private maskPhone(phone?: string | null): string | null {
    const clean = String(phone || '').trim();
    if (!clean) return null;
    const digits = clean.replace(/\D/g, '');
    return digits.length < 4 ? '••••' : `••••••${digits.slice(-4)}`;
  }

  private maskEmail(email?: string | null): string | null {
    const clean = String(email || '').trim();
    const at = clean.indexOf('@');
    if (at <= 0) return null;
    return `${clean[0]}•••${clean.slice(at)}`;
  }

  private extractPrivateFileId(url?: string | null): string | null {
    const clean = String(url || '').trim();
    const match = clean.match(/\/uploads\/files\/([^/?#]+)$/);
    return match ? match[1] : null;
  }

  async getCompanionReviewEvidence(companionId: string) {
    const c: any = await this.prisma.companion.findUnique({
      where: { id: companionId },
      include: {
        serviceAreas: true,
        categories: true,
        languages: true,
        galleryPhotos: { orderBy: { sortOrder: 'asc' } },
        kyc: true,
        vacationMode: true,
        settings: { select: { showAge: true, showInSearch: true } },
      },
    });
    if (!c) {
      throw new NotFoundException('Companion not found');
    }

    const profileChanges = this.prisma.profileChangeRequest?.findMany
      ? await this.prisma.profileChangeRequest
          .findMany({
            where: { applicantType: 'COMPANION', applicantId: companionId },
            orderBy: { createdAt: 'desc' },
            take: 10,
          })
          .catch(() => [])
      : [];

    const kyc = c.kyc || null;
    const consents =
      kyc?.declarationConsents && typeof kyc.declarationConsents === 'object' && !Array.isArray(kyc.declarationConsents)
        ? (kyc.declarationConsents as Record<string, any>)
        : {};
    const dl = consents.digilocker || null;
    const govtSandbox = consents.govtIdSandbox || null;
    const bankMeta = consents.bankVerification || null;
    const upiMeta = consents.upiVerification || null;
    const isSandbox = Boolean(
      dl?.isSandbox ||
        String(dl?.environment || '').toLowerCase() === 'sandbox' ||
        govtSandbox?.isSandbox ||
        bankMeta?.isSandbox,
    );

    const wp = c.workPreferences && typeof c.workPreferences === 'object' && !Array.isArray(c.workPreferences)
      ? (c.workPreferences as Record<string, any>)
      : {};
    const sc = wp.serviceCenter || null;
    const lastActiveMs = c.lastActiveAt ? new Date(c.lastActiveAt).getTime() : 0;
    const onlineNow = isCompanionCurrentlyOnline(c);

    const dobIso = c.dateOfBirth ? new Date(c.dateOfBirth).toISOString().slice(0, 10) : null;
    let age: number | null = null;
    if (c.dateOfBirth) {
      const dobDate = new Date(c.dateOfBirth);
      if (Number.isFinite(dobDate.getTime())) {
        const diffMs = Date.now() - dobDate.getTime();
        age = Math.floor(diffMs / (365.25 * 24 * 60 * 60 * 1000));
      }
    }

    const frontFileId = this.extractPrivateFileId(kyc?.identityDocumentUrl);
    const backFileId = this.extractPrivateFileId(kyc?.identityDocumentBackUrl);
    const selfieFileId = this.extractPrivateFileId(kyc?.selfieImageUrl);
    const selfieVideoFileId = this.extractPrivateFileId(kyc?.selfieVideoUrl);
    const addressFileId = this.extractPrivateFileId(kyc?.addressDocumentUrl);
    const policeFileId = this.extractPrivateFileId(kyc?.policeVerificationUrl);

    return {
      applicantType: 'COMPANION',
      identity: {
        id: c.id,
        name: c.displayName || null,
        maskedPhone: this.maskPhone(c.phone),
        maskedEmail: this.maskEmail(c.email),
        city: c.city || null,
        dob: dobIso,
        age,
        is18Plus: age !== null ? age >= 18 : null,
        gender: c.gender || null,
        accountStatus: c.accountStatus,
        profileStatus: c.profileStatus,
        verificationStatus: c.verificationStatus,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        submittedAt: kyc?.submittedAt || null,
      },
      profile: {
        photoUrl: c.photoUrl || null,
        galleryPhotos: (c.galleryPhotos || []).map((p: any) => ({
          id: p.id,
          url: p.url,
          sortOrder: p.sortOrder,
          moderationStatus: p.moderationStatus || 'pending',
        })),
        bio: c.bio || null,
        tagline: c.tagline || null,
        categories: (c.categories || []).map((cat: any) => cat.category),
        languages: (c.languages || []).map((l: any) => ({ language: l.language, proficiency: l.proficiency || null })),
        serviceAreas: (c.serviceAreas || []).map((sa: any) => ({ id: sa.id, area: sa.area, city: sa.city })),
        hourlyRate: c.hourlyRate !== null && c.hourlyRate !== undefined ? Number(c.hourlyRate) : null,
        sessionDuration: c.sessionDuration ?? null,
        travelRadius: c.travelRadius ?? null,
        willingToTravel: Boolean(c.willingToTravel),
        boundariesAccepted: Boolean(c.boundariesAccepted),
        isOnline: onlineNow,
        isAvailable: Boolean(c.isAvailable),
        lastActiveAt: c.lastActiveAt || null,
        vacationMode: c.vacationMode || null,
      },
      kyc: {
        status: c.verificationStatus || 'not_started',
        docType: kyc?.identityDocumentType || null,
        maskedDocNumber: kyc?.maskedIdentityNumber || (kyc?.maskedPan ? `PAN ${kyc.maskedPan}` : null),
        legalName: [kyc?.legalFirstName, kyc?.legalLastName].filter(Boolean).join(' ') || null,
        provider: dl?.provider || (govtSandbox ? 'SANDBOX_FIXTURE' : kyc?.identityDocumentUrl ? 'MANUAL_UPLOAD' : null),
        environment: dl?.environment || (govtSandbox ? 'sandbox' : null),
        isSandbox,
        verificationId: dl?.verificationId || null,
        referenceId: dl?.referenceId || govtSandbox?.referenceId || null,
        documentFetched: Boolean(dl?.documentFetched),
        photoFetched: Boolean(dl?.photoFetched),
        submittedAt: kyc?.submittedAt || null,
        verifiedAt: kyc?.approvedAt || null,
        rejectedAt: kyc?.rejectedAt || null,
        rejectionReason: kyc?.rejectionReason || null,
        maskedPan: kyc?.maskedPan || null,
        panName: kyc?.panName || null,
        hasGst: Boolean(kyc?.gstNumber),
        hasFrontDoc: Boolean(frontFileId),
        hasBackDoc: Boolean(backFileId),
        hasSelfie: Boolean(selfieFileId),
        hasLiveness: Boolean(selfieVideoFileId),
        hasAddressDoc: Boolean(addressFileId),
        hasPoliceDoc: Boolean(policeFileId),
        mediaFileIds: {
          front: frontFileId,
          back: backFileId,
          selfie: selfieFileId,
          liveness: selfieVideoFileId,
          address: addressFileId,
          police: policeFileId,
        },
        livenessSummary: null,
      },
      bank: {
        bankVerified: Boolean(kyc?.bankVerified),
        maskedBankAccount: kyc?.maskedBankAccount || null,
        bankIfsc: kyc?.bankIfsc || null,
        bankName: kyc?.bankName || null,
        accountHolderName: kyc?.accountHolderName || null,
        bankVerificationStatus: bankMeta?.status || (kyc?.bankVerified ? 'VERIFIED' : 'NOT_VERIFIED'),
        bankNameMatchResult: bankMeta?.nameMatchResult || bankMeta?.nameMatch || null,
        bankIsSandbox: Boolean(bankMeta?.isSandbox),
        maskedUpi: kyc?.maskedUpi || null,
        upiVerificationStatus: upiMeta?.status || 'NOT_VERIFIED',
        payoutEligibility:
          kyc?.bankVerified && !bankMeta?.isSandbox && c.verificationStatus === 'approved'
            ? 'ELIGIBLE_PENDING_RAZORPAYX_APPROVAL'
            : bankMeta?.isSandbox
              ? 'SANDBOX_ONLY_DISABLED'
              : 'BLOCKED_UNVERIFIED',
      },
      location: {
        declaredCity: c.city || null,
        serviceAreas: (c.serviceAreas || []).map((sa: any) => ({ area: sa.area, city: sa.city })),
        source:
          sc && typeof sc.latitude === 'number' && typeof sc.longitude === 'number'
            ? 'declared_service_center'
            : c.city
              ? 'declared'
              : 'unavailable',
        label: sc?.label || c.city || null,
        latitude: sc && typeof sc.latitude === 'number' ? Number(Number(sc.latitude).toFixed(3)) : null,
        longitude: sc && typeof sc.longitude === 'number' ? Number(Number(sc.longitude).toFixed(3)) : null,
        updatedAt: sc?.updatedAt || c.lastActiveAt || c.updatedAt,
        isStale: lastActiveMs > 0 ? Date.now() - lastActiveMs > 30 * 60_000 : true,
        isOnline: onlineNow,
        lastActiveAt: c.lastActiveAt || null,
      },
      profileChangeRequests: (profileChanges || []).map((p: any) => ({
        id: p.id,
        status: p.status,
        requestedFields: p.requestedFields,
        previousSnapshot: p.previousSnapshot,
        reason: p.reason || null,
        reviewNotes: p.reviewNotes || null,
        reviewedByName: p.reviewedByName || null,
        faceMatchStatus: p.faceMatchStatus || null,
        createdAt: p.createdAt,
        decidedAt: p.decidedAt || null,
      })),
    };
  }

  async streamCompanionPrivateMedia(companionId: string, fileId: string, res: Response) {
    const meta = await this.prisma.uploadedFile.findFirst({
      where: { id: fileId, companionId },
      select: { id: true, key: true, mimeType: true },
    });
    if (!meta || !meta.key.startsWith('private/')) {
      throw new NotFoundException('Private KYC media not found');
    }
    const root = path.resolve(process.cwd(), 'uploads', 'private');
    const location = path.resolve(process.cwd(), 'uploads', meta.key);
    if (!location.startsWith(root + path.sep)) {
      throw new NotFoundException('Invalid media path');
    }

    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', meta.mimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', 'inline');

    const existsOnDisk = await fs.promises
      .access(location, fs.constants.R_OK)
      .then(() => true)
      .catch(() => false);
    if (existsOnDisk) {
      res.sendFile(location);
      return;
    }

    const record = await this.prisma.uploadedFile.findUnique({
      where: { id: meta.id },
      select: { data: true },
    });
    if (record?.data) {
      res.send(Buffer.from(record.data));
      return;
    }

    throw new NotFoundException('Private KYC media bytes unavailable');
  }

  // ── S2S: Admin Verification Decision (Approve / Reject / Request Resubmission) ──
  async updateVerificationDecision(
    companionId: string,
    payload: { status: 'approved' | 'rejected' | 'resubmit_required' | 'REQUEST_RESUBMISSION'; reason?: string },
  ) {
    const companion = await this.prisma.companion.findUnique({ where: { id: companionId } });
    if (!companion) throw new NotFoundException('Companion not found');

    const raw = String(payload.status || '').trim().toLowerCase();
    const isApproved = raw === 'approved';
    const isResubmission = ['resubmit_required', 'request_resubmission', 'resubmission_required'].includes(raw);
    const targetVerificationStatus = isApproved
      ? 'approved'
      : isResubmission
        ? 'resubmit_required'
        : 'rejected';
    const targetProfileStatus = isApproved ? 'published' : 'draft';
    if (
      companion.verificationStatus === targetVerificationStatus &&
      companion.profileStatus === targetProfileStatus
    ) {
      return { success: true, alreadySynced: true, companion };
    }
    const updated = await this.prisma.companion.update({
      where: { id: companionId },
      data: {
        verificationStatus: targetVerificationStatus,
        profileStatus: targetProfileStatus,
      },
    });

    // Also update companionKYC timestamps & reason accurately
    await this.prisma.companionKYC.updateMany({
      where: { companionId },
      data: {
        rejectionReason: isApproved
          ? null
          : payload.reason ||
            (isResubmission
              ? 'Please resubmit clearer verification documents.'
              : 'Verification rejected by administrator'),
        approvedAt: isApproved ? new Date() : null,
        rejectedAt: isApproved ? null : new Date(),
      },
    }).catch(() => {});

    // Notify companion
    const notif = await this.prisma.notification.create({
      data: {
        companionId,
        type: 'system',
        title: isApproved
          ? 'Profile Verified & Published! 🎉'
          : isResubmission
            ? 'Verification Resubmission Requested'
            : 'Verification Update',
        body: isApproved
          ? 'Congratulations! Your profile has been approved and is now live for bookings.'
          : isResubmission
            ? `Action required: ${payload.reason || 'Please re-upload the requested verification details.'}`
            : `Your verification submission was not approved: ${payload.reason || 'Please check requirements and re-apply.'}`,
        isRead: false,
      },
    }).catch(() => null);

    if (notif) {
      try {
        this.notificationsGateway?.emitNotification(companionId, notif);
      } catch {}
    }

    this.logger.log(`[S2S Admin] Verification decision for companion ${companionId}: ${targetVerificationStatus}`);
    return { success: true, status: targetVerificationStatus, companion: updated };
  }

  // ── S2S: Admin Ban / Unban Companion ──
  async updateBanStatus(companionId: string, payload: { isBanned: boolean; reason?: string; phone?: string }) {
    let companion = await this.prisma.companion.findUnique({ where: { id: companionId } });
    if (!companion && payload.phone) {
      companion = await this.prisma.companion.findUnique({ where: { phone: payload.phone } });
    }
    if (!companion) {
      companion = await this.prisma.companion.findFirst({
        where: { OR: [{ id: companionId }, { phone: companionId }] },
      });
    }
    if (!companion) throw new NotFoundException('Companion not found');

    const targetId = companion.id;
    const newStatus = payload.isBanned ? 'suspended' : 'active';
    const updated = await this.prisma.companion.update({
      where: { id: targetId },
      data: {
        accountStatus: newStatus,
        ...(payload.isBanned ? { tokenVersion: { increment: 1 } } : { deletedAt: null }),
      },
    });

    if (payload.isBanned) {
      // Immediately revoke all active refresh tokens and force-disconnect sockets
      await this.prisma.refreshToken.updateMany({
        where: { companionId: targetId, isRevoked: false },
        data: { isRevoked: true, revokedAt: new Date() },
      }).catch(() => {});
      this.notificationsGateway?.forceDisconnectRevokedSession?.({
        companionId: targetId,
        all: true,
        reason: 'account_suspended',
      });

      // Notify companion via push/in-app
      const notif = await this.prisma.notification.create({
        data: {
          companionId: targetId,
          type: 'safety',
          title: 'Account Suspended',
          body: `Your account has been suspended: ${payload.reason || 'Violation of CoBuddy policies.'}`,
          isRead: false,
        },
      }).catch(() => null);

      if (notif) {
        try {
          this.notificationsGateway?.emitNotification(targetId, notif);
        } catch {}
      }
    }

    this.logger.log(`[S2S Admin] Ban status for companion ${targetId} set to: ${newStatus}`);
    return { success: true, accountStatus: newStatus, companion: updated };
  }

  // ── S2S: Inbound Support Message from Admin ──
  async addSupportTicketMessage(
    ticketId: string,
    payload: { message: string; senderType?: string; senderName?: string },
  ) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id: ticketId },
    });
    if (!ticket) throw new NotFoundException('Support ticket not found');

    const created = await this.prisma.ticketMessage.create({
      data: {
        ticketId: ticket.id,
        sender: 'agent',
        text: payload.message,
      },
    });

    await this.prisma.supportTicket.update({
      where: { id: ticket.id },
      data: { status: 'IN_PROGRESS', updatedAt: new Date() },
    }).catch(() => {});

    const notif = await this.prisma.notification.create({
      data: {
        companionId: ticket.companionId,
        type: 'support',
        title: `Support Reply: ${ticket.subject}`,
        body: payload.message.slice(0, 120),
        data: JSON.stringify({ ticketId: ticket.id }),
        isRead: false,
      },
    }).catch(() => null);
    if (notif) {
      try {
        this.notificationsGateway?.emitNotification?.(ticket.companionId, notif);
      } catch {}
    }

    return {
      success: true,
      data: {
        id: created.id,
        ticketId: ticket.id,
        sender: 'agent',
        text: created.text,
        createdAt: created.createdAt,
      },
    };
  }

  async updateSupportTicketStatus(
    ticketId: string,
    status: string,
    resolutionNote?: string,
  ) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id: ticketId },
    });
    if (!ticket) {
      return { success: true, updated: false, ticketId };
    }

    const mappedStatus = String(status || 'OPEN').toUpperCase();
    const updated = await this.prisma.supportTicket.update({
      where: { id: ticket.id },
      data: { status: mappedStatus, updatedAt: new Date() },
    });

    if (resolutionNote && resolutionNote.trim()) {
      await this.prisma.ticketMessage.create({
        data: {
          ticketId: ticket.id,
          sender: 'agent',
          text: `Ticket marked ${mappedStatus}: ${resolutionNote.trim()}`,
        },
      }).catch(() => {});
    }

    const notif = await this.prisma.notification.create({
      data: {
        companionId: ticket.companionId,
        type: 'support',
        title: `Ticket Status: ${mappedStatus}`,
        body: resolutionNote?.trim() || `Your ticket "${ticket.subject}" is now ${mappedStatus}.`,
        data: JSON.stringify({ ticketId: ticket.id, status: mappedStatus }),
        isRead: false,
      },
    }).catch(() => null);
    if (notif) {
      try {
        this.notificationsGateway?.emitNotification?.(ticket.companionId, notif);
      } catch {}
    }

    return { success: true, updated: true, ticketId: ticket.id, status: updated.status };
  }

  private readonly recentChatRelayIds = new Map<string, number>();

  // ── S2S: Inbound Chat Message Relay from Customer Backend ──
  async handleChatRelay(body: { bookingId: string; conversationId: string; messageId?: string; message: any }) {
    if (!body?.bookingId) {
      throw new BadRequestException('bookingId is required for chat relay');
    }
    const dedupeId = body.messageId || body.message?.id;
    if (typeof dedupeId === 'string' && dedupeId.trim()) {
      const now = Date.now();
      for (const [key, exp] of this.recentChatRelayIds.entries()) {
        if (exp <= now) this.recentChatRelayIds.delete(key);
      }
      if (this.recentChatRelayIds.has(dedupeId)) {
        return { success: true, skippedDuplicate: true };
      }
      this.recentChatRelayIds.set(dedupeId, now + 5 * 60 * 1000);
      while (this.recentChatRelayIds.size > 2000) {
        const oldest = this.recentChatRelayIds.keys().next().value;
        if (oldest === undefined) break;
        this.recentChatRelayIds.delete(oldest);
      }
    }
    const session = await this.prisma.session.findFirst({
      where: {
        OR: [{ requestId: body.bookingId }, { id: body.bookingId }],
      },
      select: { id: true, companionId: true },
    });

    if (session && this.sessionGateway) {
      const chatMsg = {
        id: body.message.id,
        clientMessageId: body.message.clientMessageId,
        conversationId: body.conversationId,
        senderId: body.message.senderId,
        senderType: body.message.senderType,
        senderName: body.message.senderName,
        text: body.message.text,
        attachmentUrl: body.message.attachmentUrl,
        attachmentType: body.message.attachmentType,
        isRead: Boolean(body.message.isRead),
        deliveredAt: body.message.deliveredAt || null,
        readAt: body.message.readAt || null,
        editedAt: body.message.editedAt || null,
        isDeleted: Boolean(body.message.isDeleted),
        deletedAt: body.message.deletedAt || null,
        status: body.message.status || (body.message.readAt || body.message.isRead ? 'read' : body.message.deliveredAt ? 'delivered' : 'sent'),
        timestamp: body.message.createdAt || new Date().toISOString(),
        createdAt: body.message.createdAt || new Date().toISOString(),
      };
      this.sessionGateway.emitToSession(session.id, 'receive_message', chatMsg);
      this.notificationsGateway?.emitChatEvent?.(session.companionId, 'new_message', {
        ...chatMsg,
        sessionId: session.id,
        bookingId: body.bookingId,
      });
      this.logger.log(`[S2S Chat Relay] Relayed message ${body.message.id} to session ${session.id} room`);
      return { success: true, sessionId: session.id };
    }

    const pendingReq = await this.prisma.bookingRequest.findUnique({
      where: { id: body.bookingId },
      select: { companionId: true },
    }).catch(() => null);
    if (pendingReq?.companionId) {
      this.notificationsGateway?.emitBookingUpdated?.(pendingReq.companionId, {
        requestId: body.bookingId,
        hasNewMessage: true,
        message: body.message,
      });
      return { success: true, companionId: pendingReq.companionId };
    }

    this.logger.warn(`[S2S Chat Relay] No session found matching bookingId ${body.bookingId}`);
    return { success: false, reason: 'Session not found' };
  }

  // ── S2S: Inbound Chat Lifecycle Event (delivered/read/edited/deleted) ─────
  async handleChatEvent(body: {
    companionId?: string;
    bookingId?: string;
    conversationId?: string;
    event: string;
    payload: any;
  }) {
    if (!body?.event) {
      throw new BadRequestException('event is required');
    }
    const session = body.bookingId
      ? await this.prisma.session.findFirst({
          where: { OR: [{ requestId: body.bookingId }, { id: body.bookingId }] },
          select: { id: true, companionId: true },
        })
      : null;

    const companionId = session?.companionId || body.companionId;
    if (session && this.sessionGateway) {
      this.sessionGateway.emitToSession(session.id, body.event, {
        ...(body.payload || {}),
        sessionId: session.id,
        conversationId: body.conversationId || body.payload?.conversationId,
      });
    }
    if (companionId) {
      this.notificationsGateway?.emitChatEvent?.(companionId, body.event, {
        ...(body.payload || {}),
        sessionId: session?.id,
        conversationId: body.conversationId || body.payload?.conversationId,
      });
    }
    return { success: true, delivered: Boolean(session || companionId) };
  }

  // ── S2S: Inbound Voice Call Signal Relay from Customer Backend ─────────────
  async handleCallRelay(body: {
    companionId?: string;
    bookingId?: string;
    conversationId?: string;
    signal: any;
  }) {
    if (!body?.signal) {
      throw new BadRequestException('signal is required');
    }
    const session = body.bookingId
      ? await this.prisma.session.findFirst({
          where: { OR: [{ requestId: body.bookingId }, { id: body.bookingId }] },
          select: { id: true, companionId: true, customerInitials: true },
        })
      : null;

    const companionId = session?.companionId || body.companionId;
    if (!companionId) {
      return { delivered: false, reason: 'Target companion not resolved' };
    }

    const enrichedSignal = {
      ...body.signal,
      ...(body.signal.event === 'call_initiate' && !body.signal.expiresAt
        ? { expiresAt: new Date(Date.now() + 45_000).toISOString() }
        : {}),
      sessionId: session?.id || body.signal.sessionId || body.bookingId,
      fromName: body.signal.fromName || session?.customerInitials || 'Customer',
    };

    recordPendingCompanionCallSignal(companionId, enrichedSignal);
    this.notificationsGateway?.emitCallSignal?.(companionId, enrichedSignal);
    // Avoid emitting duplicate call_signal on sessionGateway when NotificationsGateway already handles companion room delivery.
    return { delivered: true, companionId, sessionId: session?.id, event: enrichedSignal.event };
  }

  async getCompanionIdentity(id: string) {
    const companion = await this.prisma.companion.findUnique({
      where: { id },
      select: {
        id: true,
        displayName: true,
        accountStatus: true,
        deletedAt: true,
      },
    });
    if (!companion) {
      return { id, name: null, accountType: 'COMPANION', found: false, deleted: false };
    }
    const deleted = Boolean(companion.deletedAt || companion.accountStatus === 'deleted');
    return {
      id: companion.id,
      name: companion.displayName || null,
      accountType: 'COMPANION',
      found: true,
      deleted,
    };
  }
}
