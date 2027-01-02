import { Injectable, NotFoundException, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class SafetyService {
  private readonly logger = new Logger(SafetyService.name);
  constructor(private prisma: PrismaService) {}

  // ── CRON: Auto-expire safety timers every minute ────────────────────────
  @Cron(CronExpression.EVERY_MINUTE)
  async expireSafetyTimers() {
    const expired = await this.prisma.safetyTimer.findMany({
      where: { status: 'active', expiresAt: { lte: new Date() } },
    });

    if (expired.length === 0) return;

    await this.prisma.safetyTimer.updateMany({
      where: { id: { in: expired.map(t => t.id) } },
      data: { status: 'expired' },
    });

    this.logger.warn(`⏰ ${expired.length} safety timer(s) expired — companion NOT checked in!`);

    // Alert each companion whose timer expired
    for (const timer of expired) {
      await this.dispatchSafetyAlert(timer.companionId, timer.sessionId ?? undefined, null, null);
      // Create a high-priority system notification for the companion
      await this.prisma.notification.create({
        data: {
          companionId: timer.companionId,
          type: 'system',
          title: '⚠️ Safety Timer Expired',
          body: 'Your safety timer expired without a check-in. External contact notification is not configured.',
        },
      }).catch(() => null); // Don’t block cron on notification failure
    }
  }


  // ── POST /companion/safety/sos/trigger ──────────────────────────────────
  async triggerSOS(companionId: string, sessionId?: string, lat?: number, lng?: number) {
    const sos = await this.prisma.sOSEvent.create({
      data: {
        companionId,
        sessionId: sessionId ?? null,
        latitude: lat as any,
        longitude: lng as any,
      },
    });

    this.logger.warn(`🚨 SOS triggered by companion ${companionId}`);

    // Dispatch to Admin S2S SOS Sync for centralized operations
    const adminUrl = process.env.ADMIN_API_URL;
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    let adminDispatched = false;

    let resolvedBookingId = sessionId;
    if (sessionId) {
      const ses = await this.prisma.session.findFirst({
        where: { OR: [{ id: sessionId }, { requestId: sessionId }] },
        select: { requestId: true },
      }).catch(() => null);
      if (ses?.requestId) resolvedBookingId = ses.requestId;
    }

    if (adminUrl && secret) {
      const abortController = new AbortController();
      const timeout = setTimeout(() => abortController.abort(), 5000);
      try {
        const baseUrl = adminUrl.replace(/\/+$/, '');
        const resp = await fetch(`${baseUrl}/api/internal/sos/sync`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-service-key': secret,
          },
          body: JSON.stringify({
            id: sos.id,
            alertRef: `SOS-COMP-${sos.id.slice(0, 8).toUpperCase()}`,
            userId: companionId,
            userType: 'COMPANION',
            bookingId: resolvedBookingId ?? undefined,
            lat,
            lng,
            status: 'active',
          }),
          signal: abortController.signal,
        });
        if (resp.ok) {
          adminDispatched = true;
          this.logger.log(`Admin S2S SOS sync successful for alert ${sos.id}`);
        } else {
          this.logger.warn(`Admin S2S SOS sync returned HTTP ${resp.status}`);
        }
      } catch (err: any) {
        this.logger.warn(`Admin S2S SOS sync failed: ${err.message}`);
      } finally {
        clearTimeout(timeout);
      }
    }

    // Create an Admin-visible database notification
    await this.dispatchSafetyAlert(companionId, sessionId, lat ?? null, lng ?? null);

    // Create an in-app notification so the companion sees accurate dispatch status.
    await this.prisma.notification.create({
      data: {
        companionId,
        type: 'system',
        title: adminDispatched ? '🚨 SOS Dispatched to Safety Team' : '⚠️ SOS Recorded Locally',
        body: adminDispatched
          ? 'Your SOS was recorded and delivered to CoBuddy Safety Dispatch. External trusted contacts are not automatically notified yet.'
          : 'Your SOS was recorded locally only. Admin dispatch and trusted-contact notifications were not confirmed — call 112 in an immediate emergency.',
      },
    }).catch(() => null);

    return {
      sosId: sos.id,
      status: 'active',
      contactsNotified: false,
      externalDispatchConfigured: adminDispatched,
      message: adminDispatched
        ? 'SOS emergency alert dispatched to CoBuddy Safety Dispatch.'
        : 'SOS recorded locally.',
      triggeredAt: sos.createdAt.toISOString(),
    };
  }

  // ── PRIVATE: Dispatch SOS/Timer-Expiry Safety Alerts ──────────────────────
  private async dispatchSafetyAlert(
    companionId: string,
    sessionId: string | undefined,
    lat: number | null,
    lng: number | null,
  ) {
    // 1. Get companion name + trusted contacts
    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      select: { displayName: true, phone: true },
    });
    const trustedContacts = await this.prisma.trustedContact.findMany({
      where: { companionId, deletedAt: null },
    });

    const companionName = companion?.displayName || 'A CoBuddy Companion';
    const locationText = lat && lng ? ` at location (${lat.toFixed(4)}, ${lng.toFixed(4)})` : '';
    const alertBody = `${companionName} has triggered a safety alert${locationText}. Please check on them immediately.`;

    // 2. Create admin safety notification (in-DB record visible to Admin panel)
    await this.prisma.notification.create({
      data: {
        companionId,
        type: 'system',
        title: '🚨 SAFETY ALERT — Admin Action Required',
        body: alertBody,
        data: JSON.stringify({ sosSessionId: sessionId, lat, lng, type: 'ADMIN_SOS_ALERT' }),
      },
    }).catch(() => null);

    this.logger.warn(`Safety event ${companionId} recorded; external dispatch is not configured (contacts=${trustedContacts.length}).`);
  }

  // ── POST /companion/safety/sos/resolve ────────────────────────────────────
  async resolveSOS(companionId: string, sosId: string) {
    await this.prisma.sOSEvent.updateMany({
      where: { companionId, id: sosId },
      data: { resolvedAt: new Date(), resolvedBy: 'companion' },
    });
    const adminUrl = (process.env.ADMIN_API_URL || '').replace(/\/+$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
    if (adminUrl && internalSecret) {
      const alertRef = `SOS-COMP-${sosId.slice(0, 8).toUpperCase()}`;
      void fetch(`${adminUrl}/api/internal/sos/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-service-key': internalSecret },
        body: JSON.stringify({
          alertRef,
          userId: companionId,
          userType: 'COMPANION',
          status: 'RESOLVED_FALSE_ALARM',
        }),
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    }
    return { message: 'SOS resolved. Stay safe!' };
  }

  // ── POST /companion/safety/timer/start ────────────────────────────────────
  async startTimer(companionId: string, durationMinutes: number, sessionId?: string) {
    const expiresAt = new Date(Date.now() + durationMinutes * 60 * 1000);
    await this.prisma.safetyTimer.upsert({
      where: { companionId },
      update: { status: 'active', durationMinutes, startedAt: new Date(), expiresAt, sessionId: sessionId ?? null, cancelledAt: null },
      create: { companionId, sessionId: sessionId ?? null, status: 'active', durationMinutes, startedAt: new Date(), expiresAt },
    });
    // Update session
    if (sessionId) {
      await this.prisma.session.updateMany({ where: { id: sessionId }, data: { safetyTimerActive: true } });
    }
    return {
      status: 'active',
      durationMinutes,
      expiresAt: expiresAt.toISOString(),
      message: `Safety timer set for ${durationMinutes} minutes.`,
    };
  }

  // ── POST /companion/safety/timer/checkin ──────────────────────────────────
  async checkinTimer(companionId: string) {
    const timer = await this.prisma.safetyTimer.findUnique({ where: { companionId } });
    if (!timer || timer.status !== 'active') throw new NotFoundException('No active safety timer');

    // Extend by another duration
    const newExpiry = new Date(Date.now() + timer.durationMinutes * 60 * 1000);
    await this.prisma.safetyTimer.update({
      where: { companionId },
      data: { lastCheckinAt: new Date(), expiresAt: newExpiry },
    });
    return { status: 'active', nextCheckinAt: newExpiry.toISOString(), message: 'Check-in recorded. Timer reset.' };
  }

  // ── POST /companion/safety/timer/cancel ───────────────────────────────────
  async cancelTimer(companionId: string) {
    await this.prisma.safetyTimer.updateMany({
      where: { companionId, status: 'active' },
      data: { status: 'cancelled', cancelledAt: new Date() },
    });
    return { status: 'cancelled', message: 'Safety timer cancelled.' };
  }

  // ── GET /companion/safety/settings ────────────────────────────────
  async getSettings(companionId: string) {
    const settings = await this.prisma.companionSettings.findUnique({ where: { companionId } });
    return {
      locationTracking: settings?.locationTracking ?? true,
      autoCheckIn: settings?.autoCheckIn ?? true,
      disguisedCall: settings?.disguisedCall ?? false,
    };
  }

  // ── PUT /companion/safety/settings ────────────────────────────────
  async updateSettings(companionId: string, dto: any) {
    const settings = await this.prisma.companionSettings.upsert({
      where: { companionId },
      update: {
        locationTracking: dto.locationTracking,
        autoCheckIn: dto.autoCheckIn,
        disguisedCall: dto.disguisedCall,
      },
      create: {
        companionId,
        locationTracking: dto.locationTracking ?? true,
        autoCheckIn: dto.autoCheckIn ?? true,
        disguisedCall: dto.disguisedCall ?? false,
      },
    });
    return {
      locationTracking: settings.locationTracking,
      autoCheckIn: settings.autoCheckIn,
      disguisedCall: settings.disguisedCall,
      message: 'Safety settings updated',
    };
  }

  // ── GET /companion/safety/trusted-contacts ────────────────────────────────
  async getTrustedContacts(companionId: string) {
    const contacts = await this.prisma.trustedContact.findMany({
      where: { companionId, deletedAt: null },
      orderBy: { isEmergencyContact: 'desc' },
    });
    return contacts.map(c => this.toContactResponse(c));
  }

  // ── POST /companion/safety/trusted-contacts/add ───────────────────────────
  async addTrustedContact(companionId: string, dto: any) {
    const masked = this.maskPhone(dto.phone);
    const contact = await this.prisma.trustedContact.create({
      data: {
        companionId,
        name: dto.name,
        phone: dto.phone,
        maskedPhone: masked,
        relationship: dto.relationship,
        isEmergencyContact: dto.isEmergencyContact ?? false,
      },
    });
    return this.toContactResponse(contact);
  }

  // ── PUT /companion/safety/trusted-contacts/:contactId ─────────────────────
  async updateTrustedContact(companionId: string, contactId: string, dto: any) {
    const contact = await this.prisma.trustedContact.updateMany({
      where: { id: contactId, companionId },
      data: {
        name: dto.name,
        phone: dto.phone,
        maskedPhone: dto.phone ? this.maskPhone(dto.phone) : undefined,
        relationship: dto.relationship,
        isEmergencyContact: dto.isEmergencyContact,
      },
    });
    return { contactId, message: 'Contact updated' };
  }

  // ── DELETE /companion/safety/trusted-contacts/:contactId ──────────────────
  async deleteTrustedContact(companionId: string, contactId: string) {
    await this.prisma.trustedContact.updateMany({
      where: { id: contactId, companionId },
      data: { deletedAt: new Date() },
    });
    return { message: 'Contact removed' };
  }

  // ── POST /companion/safety/block/:customerId ──────────────────────────────
  async blockCustomer(companionId: string, customerId: string, reason?: string) {
    await this.prisma.blockedCustomer.upsert({
      where: { companionId_customerId: { companionId, customerId } },
      update: { reason },
      create: { companionId, customerId, reason },
    });
    return { message: 'Customer blocked. They will not appear in your requests.' };
  }

  // ── POST /companion/safety/report/:customerId ─────────────────────────────
  async reportCustomer(companionId: string, customerId: string, category: string, description: string, alsoBlock?: boolean, sessionId?: string) {
    if (alsoBlock) {
      await this.blockCustomer(companionId, customerId, `Reported (${category}): ${description}`);
    }
    const report = await this.prisma.incidentReport.create({
      data: {
        companionId,
        sessionId: sessionId ?? null,
        description: `[Category: ${category}] ${description}`,
      },
    });
    this.syncReportToAdmin({
      reporterId: companionId,
      reportedUserId: customerId,
      categoryCode: (category || 'SAFETY').toUpperCase(),
      description,
      sessionId,
      reportRef: `REP-COMP-${report.id.slice(0, 8).toUpperCase()}`,
    }).catch(() => {});
    return { reportId: report.id, message: 'Report submitted. Our safety team will review it within 1 hour.' };
  }

  private async syncReportToAdmin(payload: {
    reporterId: string;
    reportedUserId: string;
    categoryCode: string;
    description: string;
    sessionId?: string;
    reportRef: string;
  }) {
    const adminUrl = process.env.ADMIN_API_URL;
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!adminUrl || !secret || !payload.reportedUserId) return;
    let bookingId = payload.sessionId;
    if (payload.sessionId) {
      const ses = await this.prisma.session.findFirst({
        where: { OR: [{ id: payload.sessionId }, { requestId: payload.sessionId }] },
        select: { requestId: true },
      }).catch(() => null);
      if (ses?.requestId) bookingId = ses.requestId;
    }
    await fetch(`${adminUrl.replace(/\/+$/, '')}/api/internal/reports/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-service-key': secret,
      },
      body: JSON.stringify({
        reporterId: payload.reporterId,
        reporterType: 'COMPANION',
        reportedUserId: payload.reportedUserId,
        reportedUserType: 'CUSTOMER',
        categoryCode: payload.categoryCode,
        description: payload.description,
        bookingId,
        reportRef: payload.reportRef,
      }),
      signal: AbortSignal.timeout(12000),
    });
  }

  // ── POST /companion/safety/incident ──────────────────────────────────────
  async reportIncident(companionId: string, description: string, sessionId?: string, category?: string) {
    const formattedDesc = category ? `[${category}] ${description}` : description;
    const report = await this.prisma.incidentReport.create({
      data: { companionId, sessionId: sessionId ?? null, description: formattedDesc },
    });
    return { reportId: report.id, message: 'Incident report submitted.', status: 'submitted' };
  }

  // ── POST /companion/safety/incident/:reportId/evidence ────────────────────
  async uploadEvidence(companionId: string, reportId: string, evidenceUrls: string[]) {
    await this.prisma.incidentReport.updateMany({
      where: { id: reportId, companionId },
      data: { evidenceUrls },
    });
    return { message: 'Evidence added to incident report.' };
  }

  // ── POST /companion/safety/quiz/complete ──────────────────────────────────
  async completeSafetyQuiz(companionId: string, score: number) {
    if (score >= 4) {
      await this.prisma.companionBadge.upsert({
        where: { companionId_badgeKey: { companionId, badgeKey: 'badge_safety' } },
        update: {},
        create: {
          companionId,
          badgeKey: 'badge_safety',
          badgeName: 'Safety Certified',
        }
      });
      return { success: true, message: 'Congratulations! You earned the Safety Certified badge.', badgeEarned: true };
    }
    return { success: false, message: 'You need at least 4 correct answers to earn the badge.', badgeEarned: false };
  }

  private toContactResponse(c: any) {
    return {
      contactId: c.id,
      name: c.name,
      maskedPhone: c.maskedPhone,
      relationship: c.relationship,
      isEmergencyContact: c.isEmergencyContact,
    };
  }

  private maskPhone(phone: string): string {
    if (!phone) return phone;
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 4) return phone;
    const last4 = digits.slice(-4);
    const ccLen = digits.length > 10 ? digits.length - 10 : 0;
    const cc = ccLen > 0 ? `+${digits.slice(0, ccLen)}` : '+91';
    return `${cc} ••••••${last4}`;
  }
}
