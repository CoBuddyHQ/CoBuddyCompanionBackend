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
    const adminUrl = (process.env.ADMIN_API_URL || '').replace(/\/+$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
    if (adminUrl && internalSecret) {
      void fetch(`${adminUrl}/api/internal/companions/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-key': internalSecret,
        },
        body: JSON.stringify({
          companionId,
          isOnline,
          isAvailable: isOnline,
          presenceReason: reason,
          lastActiveAt: lastActiveAt?.toISOString() ?? null,
        }),
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    }
  }

  /**
   * Authoritative 30-minute presence expiry sweep (runs every 5 min).
   * Never relies on Android background timers.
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
      await this.prisma.companion.updateMany({
        where: { id: { in: ids } },
        data: { isOnline: false, isAvailable: false },
      });
      this.logger.log(`Auto-expired ${ids.length} stale Companion presence(s) (>30m inactive).`);
      for (const c of stale) {
        void this.broadcastPresenceChange(c.id, false, 'stale_heartbeat', c.lastActiveAt ?? null);
      }
      return ids.length;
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
      await this.prisma.companion.update({
        where: { id: companionId },
        data: { isOnline: false, isAvailable: false },
      });
      void this.broadcastPresenceChange(companionId, false, 'stale_heartbeat', companion.lastActiveAt ?? null);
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
   * Strictly refuses to override manual Offline or Vacation Mode.
   */
  async heartbeat(companionId: string, now: Date = new Date()) {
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

    // Do NOT revive an already-expired session via background-delayed heartbeat past 30 min.
    if (!isCompanionCurrentlyOnline(companion, now)) {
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

    await this.prisma.companion.update({
      where: { id: companionId },
      data: { lastActiveAt: now },
    });
    return {
      updated: true,
      isOnline: true,
      isAvailable: true,
      vacationModeEnabled: false,
      lastActiveAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + PRESENCE_TIMEOUT_MS).toISOString(),
      reason: null,
    };
  }

  // ── GET /companion/availability — Endpoints.AVAILABILITY.GET ──────────────────
  async getAvailability(companionId: string) {
    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      select: { isAvailable: true }
    });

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
    await this.prisma.companion.update({
      where: { id: companionId },
      data: {
        isAvailable: nextLive,
        isOnline: nextLive,
        ...(nextLive ? { lastActiveAt: now } : {}),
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

  // ── PUT /companion/availability/vacation — Endpoints.AVAILABILITY.VACATION ──────
  async setVacationMode(companionId: string, dto: { enabled: boolean; awayFrom?: string; returnOn?: string }) {
    const mode = await this.prisma.vacationMode.upsert({
      where: { companionId },
      update: { enabled: dto.enabled, awayFrom: dto.awayFrom, returnOn: dto.returnOn },
      create: { companionId, enabled: dto.enabled, awayFrom: dto.awayFrom, returnOn: dto.returnOn }
    });
    if (dto.enabled) {
      await this.prisma.companion.update({ where: { id: companionId }, data: { isAvailable: false, isOnline: false } });
      void this.broadcastPresenceChange(companionId, false, 'vacation_mode', null);
    }
    return mode;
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
