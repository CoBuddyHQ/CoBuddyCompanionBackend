import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import {
  PRESENCE_TIMEOUT_MS,
  getCompanionUnavailableReason,
  getPresenceCutoff,
  isCompanionCurrentlyOnline,
} from './presence.util';

@Injectable()
export class AvailabilityService {
  private readonly logger = new Logger(AvailabilityService.name);
  private expirySweepRunning = false;

  constructor(private prisma: PrismaService) {}

  private async broadcastPresenceChange(
    companionId: string,
    isOnline: boolean,
    reason: string | null,
    lastActiveAt: Date | null,
  ) {
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
    if (!internalSecret) return;

    // Include coarse city + service areas so Admin sees WHERE an online companion takes bookings
    // (no silent precise GPS tracking outside active consented sessions).
    let city: string | null = null;
    try {
      const comp = await this.prisma.companion.findUnique?.({
        where: { id: companionId },
        select: { city: true },
      });
      city = comp?.city ? String(comp.city).trim() : null;
    } catch {
      city = null;
    }

    const adminUrl = (process.env.ADMIN_API_URL || '').replace(/\/+$/, '');
    if (adminUrl) {
      try {
        const res = await fetch(`${adminUrl}/api/internal/companions/sync`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-service-key': internalSecret,
          },
          body: JSON.stringify({
            id: companionId,
            ...(city ? { city } : {}),
            isOnline,
            isAvailable: isOnline,
            presenceReason: reason,
            lastActiveAt: lastActiveAt?.toISOString() ?? null,
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) {
          this.logger.warn(`Admin presence sync returned HTTP ${res.status} for companion ${companionId}.`);
        }
      } catch (err: any) {
        this.logger.warn(`Admin presence sync failed for companion ${companionId}: ${err?.message || 'network error'}`);
      }
    }

    const customerUrl = (process.env.CUSTOMER_API_URL || '').replace(/\/+$/, '');
    if (customerUrl) {
      try {
        const res = await fetch(`${customerUrl}/api/v1/internal/companions/presence`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-service-key': internalSecret,
          },
          body: JSON.stringify({
            companionId,
            isOnline,
            isAvailable: isOnline,
            unavailableReason: reason,
            lastActiveAt: lastActiveAt?.toISOString() ?? null,
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) {
          this.logger.warn(`Customer presence cache invalidation returned HTTP ${res.status} for companion ${companionId}.`);
        }
      } catch (err: any) {
        this.logger.warn(`Customer presence sync failed for companion ${companionId}: ${err?.message || 'network error'}`);
      }
    }
  }

  /**
   * Authoritative 30-minute presence expiry sweep (runs every 5 min).
   * Uses atomic DB cutoff predicate so a concurrent heartbeat is NEVER overwritten offline.
   */
  @Cron('*/5 * * * *')
  async expireStalePresences(now: Date = new Date()): Promise<number> {
    if (this.expirySweepRunning) return 0;
    this.expirySweepRunning = true;
    try {
      const cutoff = getPresenceCutoff(now);
      const stale = await this.prisma.companion.findMany({
        where: {
          OR: [{ isOnline: true }, { isAvailable: true }],
          AND: [
            {
              OR: [
                { lastActiveAt: null },
                { lastActiveAt: { lte: cutoff } },
              ],
            },
          ],
        },
        select: { id: true, lastActiveAt: true },
        take: 500,
      });
      if (stale.length === 0) return 0;
      const ids = stale.map((c) => c.id);
      const updated = await this.prisma.companion.updateMany({
        where: {
          id: { in: ids },
          OR: [
            { lastActiveAt: null },
            { lastActiveAt: { lte: cutoff } },
          ],
        },
        data: { isOnline: false, isAvailable: false },
      });
      const expiredCount = Number(updated?.count ?? ids.length);
      if (expiredCount > 0) {
        this.logger.log(`Auto-expired ${expiredCount} stale Companion presence(s) (>30m inactive).`);
        for (const c of stale) {
          void this.broadcastPresenceChange(c.id, false, 'stale_heartbeat', c.lastActiveAt ?? null);
        }
      }
      return expiredCount;
    } catch {
      this.logger.warn('Stale presence expiry sweep failed; will retry on next interval.');
      return 0;
    } finally {
      this.expirySweepRunning = false;
    }
  }

  async getPresence(companionId: string, now: Date = new Date()) {
    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      select: {
        id: true,
        accountStatus: true,
        verificationStatus: true,
        isOnline: true,
        isAvailable: true,
        lastActiveAt: true,
        vacationMode: { select: { enabled: true } },
      },
    });
    if (!companion) throw new NotFoundException('Companion not found');

    const reason = getCompanionUnavailableReason(companion, now);
    const effectivelyOnline = reason === null;
    if (reason === 'stale_heartbeat' && (companion.isOnline || companion.isAvailable)) {
      const cutoff = getPresenceCutoff(now);
      const res = await this.prisma.companion.updateMany?.({
        where: {
          id: companionId,
          OR: [{ lastActiveAt: null }, { lastActiveAt: { lte: cutoff } }],
        },
        data: { isOnline: false, isAvailable: false },
      });
      if (!res || res.count > 0) {
        void this.broadcastPresenceChange(companionId, false, 'stale_heartbeat', companion.lastActiveAt ?? null);
      }
    }

    const lastActiveAt = companion.lastActiveAt ?? null;
    const expiresAt =
      effectivelyOnline && lastActiveAt
        ? new Date(lastActiveAt.getTime() + PRESENCE_TIMEOUT_MS).toISOString()
        : null;
    return {
      isOnline: effectivelyOnline,
      isAvailable: effectivelyOnline,
      isEffectivelyOnline: effectivelyOnline,
      manualOffline: !companion.isOnline && !companion.vacationMode?.enabled && reason === 'offline',
      vacationModeEnabled: Boolean(companion.vacationMode?.enabled),
      lastActiveAt: lastActiveAt?.toISOString() ?? null,
      expiresAt,
      timeoutMinutes: Math.round(PRESENCE_TIMEOUT_MS / 60_000),
      canGoOnline: !companion.vacationMode?.enabled && companion.accountStatus === 'active',
      reason,
    };
  }

  /**
   * Authenticated foreground heartbeat (every 2-5 minutes).
   * Strictly atomic & refuses to override manual Offline, Vacation Mode, or already-expired (>30m) state.
   */
  async heartbeat(
    companionId: string,
    now: Date = new Date(),
    location?: { latitude?: number; longitude?: number; accuracy?: number; locationConsent?: boolean },
  ) {
    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      select: {
        id: true,
        accountStatus: true,
        verificationStatus: true,
        isOnline: true,
        isAvailable: true,
        lastActiveAt: true,
        workPreferences: true,
        vacationMode: { select: { enabled: true } },
      },
    });
    if (!companion) throw new NotFoundException('Companion not found');

    if (companion.vacationMode?.enabled) {
      return {
        updated: false,
        isOnline: false,
        isAvailable: false,
        vacationModeEnabled: true,
        lastActiveAt: companion.lastActiveAt?.toISOString() ?? null,
        expiresAt: null,
        reason: 'vacation_mode',
      };
    }

    if (!companion.isOnline || !companion.isAvailable) {
      return {
        updated: false,
        isOnline: false,
        isAvailable: false,
        vacationModeEnabled: false,
        lastActiveAt: companion.lastActiveAt?.toISOString() ?? null,
        expiresAt: null,
        reason: 'offline',
      };
    }

    const hasFreshCoords =
      location?.locationConsent === true &&
      typeof location.latitude === 'number' &&
      typeof location.longitude === 'number' &&
      Number.isFinite(location.latitude) &&
      Number.isFinite(location.longitude) &&
      location.latitude >= -90 &&
      location.latitude <= 90 &&
      location.longitude >= -180 &&
      location.longitude <= 180;
    const prevWp =
      companion.workPreferences &&
      typeof companion.workPreferences === 'object' &&
      !Array.isArray(companion.workPreferences)
        ? (companion.workPreferences as Record<string, any>)
        : {};
    const nextWp = hasFreshCoords
      ? {
          ...prevWp,
          liveLocation: {
            latitude: location!.latitude,
            longitude: location!.longitude,
            accuracy:
              typeof location!.accuracy === 'number' && Number.isFinite(location!.accuracy)
                ? location!.accuracy
                : null,
            updatedAt: now.toISOString(),
            consentGranted: true,
          },
        }
      : undefined;

    const cutoff = getPresenceCutoff(now);
    // Atomic check-and-refresh so an expiry sweep racing with heartbeat cannot corrupt state.
    if (isCompanionCurrentlyOnline(companion, now)) {
      const atomicRefresh = this.prisma.companion.updateMany
        ? await this.prisma.companion.updateMany({
            where: {
              id: companionId,
              isOnline: true,
              isAvailable: true,
              lastActiveAt: { gt: cutoff },
            },
            data: { lastActiveAt: now, ...(nextWp ? { workPreferences: nextWp } : {}) },
          })
        : (await this.prisma.companion.update({
            where: { id: companionId },
            data: { lastActiveAt: now, ...(nextWp ? { workPreferences: nextWp } : {}) },
          }), { count: 1 });
      if (atomicRefresh.count > 0) {
        return {
          updated: true,
          isOnline: true,
          isAvailable: true,
          vacationModeEnabled: false,
          lastActiveAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + PRESENCE_TIMEOUT_MS).toISOString(),
          locationUpdated: hasFreshCoords,
          reason: null,
        };
      }
    }

    await this.prisma.companion.update({
      where: { id: companionId },
      data: { isOnline: false, isAvailable: false },
    });
    void this.broadcastPresenceChange(companionId, false, 'stale_heartbeat', companion.lastActiveAt ?? null);
    return {
      updated: false,
      isOnline: false,
      isAvailable: false,
      vacationModeEnabled: false,
      lastActiveAt: companion.lastActiveAt?.toISOString() ?? null,
      expiresAt: null,
      reason: 'stale_heartbeat',
    };
  }

  // ── GET /companion/availability — Endpoints.AVAILABILITY.GET ──────────────────
  async getAvailability(companionId: string) {
    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      select: { isAvailable: true, workPreferences: true },
    });
    const wp =
      companion?.workPreferences &&
      typeof companion.workPreferences === 'object' &&
      !Array.isArray(companion.workPreferences)
        ? (companion.workPreferences as Record<string, any>)
        : {};

    const defaultHours = await this.prisma.weeklySchedule.findMany({
      where: { companionId },
      orderBy: { createdAt: 'asc' }
    });

    const dateOverrides = await this.prisma.dateOverride.findMany({
      where: { companionId },
      orderBy: { createdAt: 'desc' }
    });

    const slots = await this.prisma.customSlot.findMany({
      where: { companionId },
      orderBy: { createdAt: 'desc' }
    });

    const vacationMode = await this.prisma.vacationMode.findUnique({
      where: { companionId }
    });

    const daysOfWeek = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const formattedDefaultHours = defaultHours.length > 0
      ? defaultHours.map(d => ({ day: d.day, active: d.active, times: d.times }))
      : daysOfWeek.map(day => ({ day, active: day !== 'Sun', times: '09:00 AM - 06:00 PM' }));

    return {
      isAvailable: companion?.isAvailable ?? false,
      acceptScheduledBookings: wp.acceptScheduledBookings !== false,
      distanceSource:
        wp.liveLocation?.consentGranted === true && wp.liveLocation?.updatedAt
          ? 'live_gps'
          : wp.serviceCenter
            ? 'service_area_center'
            : null,
      vacationMode: vacationMode ? {
        enabled: vacationMode.enabled,
        awayFrom: vacationMode.awayFrom ?? '',
        returnOn: vacationMode.returnOn ?? ''
      } : { enabled: false, awayFrom: '', returnOn: '' },
      defaultHours: formattedDefaultHours,
      dateOverrides: dateOverrides.map(o => ({
        id: o.id,
        startDate: o.startDate,
        endDate: o.endDate,
        reason: o.reason,
        note: o.note ?? undefined,
        fullDay: o.fullDay,
        startTime: o.startTime ?? undefined,
        endTime: o.endTime ?? undefined
      })),
      slots: slots.map(s => ({
        id: s.id,
        date: s.date,
        startTime: s.startTime,
        endTime: s.endTime,
        repeat: s.repeat
      }))
    };
  }

  // ── PUT /companion/availability/live — Endpoints.AVAILABILITY.SET_LIVE ────────
  async setLiveAvailable(companionId: string, isAvailable: boolean) {
    const nextLive = Boolean(isAvailable);
    if (nextLive) {
      const vac = await this.prisma.vacationMode?.findUnique?.({
        where: { companionId },
        select: { enabled: true },
      }).catch(() => null);
      if (vac?.enabled) {
        throw new BadRequestException('Disable Vacation Mode before going online.');
      }
    }
    const now = new Date();
    let clearedWorkPrefs: Record<string, any> | undefined;
    if (!nextLive && this.prisma.companion.findUnique) {
      const existing = await this.prisma.companion
        .findUnique({ where: { id: companionId }, select: { workPreferences: true } })
        .catch(() => null);
      if (existing?.workPreferences && typeof existing.workPreferences === 'object' && !Array.isArray(existing.workPreferences)) {
        const copy = { ...(existing.workPreferences as Record<string, any>) };
        delete copy.liveLocation;
        clearedWorkPrefs = copy;
      }
    }
    await this.prisma.companion.update({
      where: { id: companionId },
      data: {
        isAvailable: nextLive,
        isOnline: nextLive,
        ...(nextLive ? { lastActiveAt: now } : {}),
        ...(clearedWorkPrefs ? { workPreferences: clearedWorkPrefs } : {}),
      },
    });
    void this.broadcastPresenceChange(companionId, nextLive, nextLive ? null : 'offline', nextLive ? now : null);
    return {
      success: true,
      isAvailable: nextLive,
      isOnline: nextLive,
      lastActiveAt: nextLive ? now.toISOString() : null,
      expiresAt: nextLive ? new Date(now.getTime() + PRESENCE_TIMEOUT_MS).toISOString() : null,
    };
  }

  // ── PUT /companion/availability/scheduled ────────────────────────────────────
  async setScheduledOptIn(companionId: string, enabled: boolean) {
    const existing = await this.prisma.companion.findUnique({
      where: { id: companionId },
      select: { id: true, workPreferences: true },
    });
    if (!existing) throw new NotFoundException('Companion not found');
    const prevWp =
      existing.workPreferences &&
      typeof existing.workPreferences === 'object' &&
      !Array.isArray(existing.workPreferences)
        ? (existing.workPreferences as Record<string, any>)
        : {};
    const acceptScheduledBookings = Boolean(enabled);
    await this.prisma.companion.update({
      where: { id: companionId },
      data: {
        workPreferences: {
          ...prevWp,
          acceptScheduledBookings,
        },
      },
    });
    return { success: true, acceptScheduledBookings };
  }

  // ── PUT /companion/availability/vacation — Endpoints.AVAILABILITY.VACATION ──────
  async setVacationMode(companionId: string, dto: { enabled: boolean; awayFrom?: string; returnOn?: string }) {
    if (dto.awayFrom && dto.returnOn) {
      const fromMs = Date.parse(dto.awayFrom);
      const toMs = Date.parse(dto.returnOn);
      if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs < fromMs) {
        throw new BadRequestException('Vacation return date must be on or after the away date.');
      }
    }
    const mode = await this.prisma.vacationMode.upsert({
      where: { companionId },
      update: { enabled: dto.enabled, awayFrom: dto.awayFrom, returnOn: dto.returnOn },
      create: { companionId, enabled: dto.enabled, awayFrom: dto.awayFrom, returnOn: dto.returnOn }
    });
    if (dto.enabled) {
      await this.prisma.companion.update({ where: { id: companionId }, data: { isAvailable: false, isOnline: false } });
      void this.broadcastPresenceChange(companionId, false, 'vacation_mode', null);
    }
    // Never silently cancel existing confirmed bookings; warn companion about overlapping sessions.
    let conflictingSessions: Array<{ sessionId: string; scheduledStart: string; venueName: string }> = [];
    if (dto.enabled && this.prisma.session?.findMany) {
      const fromMs = dto.awayFrom ? Date.parse(dto.awayFrom) : NaN;
      const toMs = dto.returnOn ? Date.parse(dto.returnOn) + 86_400_000 : NaN;
      const upcoming = await this.prisma.session
        .findMany({
          where: {
            companionId,
            status: { in: ['upcoming', 'pre_arrival', 'checked_in', 'active', 'extending'] },
            ...(Number.isFinite(fromMs) && Number.isFinite(toMs)
              ? { scheduledStart: { lt: new Date(toMs) }, scheduledEnd: { gt: new Date(fromMs) } }
              : {}),
          },
          select: { id: true, scheduledStart: true, venueName: true },
          take: 20,
        })
        .catch(() => []);
      conflictingSessions = (upcoming || []).map((s: any) => ({
        sessionId: s.id,
        scheduledStart: s.scheduledStart instanceof Date ? s.scheduledStart.toISOString() : String(s.scheduledStart),
        venueName: s.venueName || '',
      }));
    }
    return {
      ...mode,
      conflictingSessions,
      existingBookingsProtected: true,
    };
  }

  // ── PUT /companion/availability/weekly/:day — Endpoints.AVAILABILITY.WEEKLY_DAY ─
  async toggleDay(companionId: string, day: string) {
    const schedule = await this.prisma.weeklySchedule.findUnique({ where: { companionId_day: { companionId, day } } });
    if (!schedule) {
      return this.prisma.weeklySchedule.create({
        data: { companionId, day, times: '09:00 AM - 06:00 PM', active: true }
      });
    }
    return this.prisma.weeklySchedule.update({
      where: { id: schedule.id },
      data: { active: !schedule.active }
    });
  }

  async setDayTimes(companionId: string, day: string, times: string) {
    const schedule = await this.prisma.weeklySchedule.findUnique({ where: { companionId_day: { companionId, day } } });
    if (!schedule) {
      return this.prisma.weeklySchedule.create({
        data: { companionId, day, times, active: true }
      });
    }
    return this.prisma.weeklySchedule.update({
      where: { id: schedule.id },
      data: { times }
    });
  }

  // ── POST /companion/availability/overrides — Endpoints.AVAILABILITY.OVERRIDE_ADD 
  async addOverride(companionId: string, dto: any) {
    const startDate = dto.startDate || dto.date || new Date().toISOString();
    const endDate = dto.endDate || dto.date || startDate;
    const startMs = Date.parse(startDate);
    const endMs = Date.parse(endDate);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
      throw new BadRequestException('Override end date must be valid and on or after the start date.');
    }
    const reason = dto.reason || 'Personal Leave';
    const note = dto.note || null;
    const fullDay = dto.fullDay ?? (dto.isBlocked ?? true);
    const startTime = dto.startTime || null;
    const endTime = dto.endTime || null;

    await this.prisma.dateOverride.create({
      data: {
        companionId,
        startDate,
        endDate,
        reason,
        note,
        fullDay,
        startTime,
        endTime,
      }
    });

    return this.getAvailability(companionId);
  }

  // ── DELETE /companion/availability/overrides/:id ──────────────────────────────
  async removeOverride(companionId: string, id: string) {
    // IDOR FIX: Scope deletion to this companion's records only
    return this.prisma.dateOverride.deleteMany({ where: { id, companionId } });
  }

  // ── POST /companion/availability/slots — Endpoints.AVAILABILITY.SLOT_ADD ────────
  async addSlot(companionId: string, dto: any) {
    return this.prisma.customSlot.create({
      data: { companionId, ...dto }
    });
  }

  // ── PUT /companion/availability/slots/:id ───────────────────────────────────────
  async updateSlot(companionId: string, id: string, dto: any) {
    const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    if (DAYS.includes(id)) {
      const times = dto.times ?? (dto.startTime && dto.endTime ? `${dto.startTime} - ${dto.endTime}` : '09:00 AM - 06:00 PM');
      await this.setDayTimes(companionId, id, times);
      return this.getAvailability(companionId);
    }

    const existing = await this.prisma.customSlot.findFirst({
      where: { id, companionId }  // IDOR FIX: always scope by companionId
    });

    if (!existing) {
      await this.prisma.customSlot.create({
        data: {
          companionId,
          date: dto.date ?? new Date().toISOString(),
          startTime: dto.startTime ?? '09:00 AM',
          endTime: dto.endTime ?? '06:00 PM',
          repeat: dto.repeat ?? false,
        }
      });
    } else {
      await this.prisma.customSlot.update({
        where: { id },
        data: dto
      });
    }

    return this.getAvailability(companionId);
  }

  // ── DELETE /companion/availability/slots/:id ────────────────────────────────────
  async removeSlot(companionId: string, id: string) {
    try {
      // IDOR FIX: Scope deletion to this companion's records only (deleteMany ignores if not found)
      await this.prisma.customSlot.deleteMany({ where: { id, companionId } });
    } catch (e) {
      // Ignore if record already deleted
    }
    return this.getAvailability(companionId);
  }
}
