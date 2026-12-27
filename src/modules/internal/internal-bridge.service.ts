import { Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';

export interface BookingStatusSyncPayload {
  acceptedAt?: string;
  paymentDueAt?: string;
  customerBookingId: string;
  status: 'accepted' | 'declined' | 'counter_proposed' | 'in_progress' | 'completed' | 'cancelled';
  sessionPassCode?: string;
  passCode?: string;
  reason?: string;
  newStart?: string;
  newEnd?: string;
  companionId?: string;
  sessionId?: string;
  companionSessionId?: string;
  companionEarnings?: number;
  startedAt?: string;
  endedAt?: string;
  eventTimestamp?: string;
  actorType?: 'CUSTOMER' | 'COMPANION' | 'ADMIN' | 'SYSTEM';
  actorId?: string;
  endedByActorType?: 'CUSTOMER' | 'COMPANION' | 'ADMIN' | 'SYSTEM';
  endedByActorId?: string;
  sourceEvent?: string;
  extraMinutes?: number;
}

@Injectable()
export class InternalBridgeService {
  private readonly logger = new Logger(InternalBridgeService.name);

  private get customerApiUrl(): string {
    return (process.env.CUSTOMER_API_URL || 'http://localhost:4002').replace(/\/+$/, '');
  }

  private get adminApiUrl(): string {
    return (process.env.ADMIN_API_URL || 'http://localhost:4000').replace(/\/+$/, '');
  }

  private get internalSecret(): string {
    return process.env.INTERNAL_SERVICE_SECRET || '';
  }

  private cachedMasterBundle: any = null;
  private cachedMasterBundleAt = 0;
  private readonly masterBundleTtlMs = 5 * 60 * 1000;

  /**
   * Fetches the complete master data bundle from Admin Backend.
   */
  async getMasterDataBundle(): Promise<any> {
    const url = `${this.adminApiUrl}/api/internal/master-data/bundle`;
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          'X-Internal-Service-Key': this.internalSecret,
          'X-Correlation-Id': crypto.randomUUID(),
        },
        signal: AbortSignal.timeout(12000),
      });
      if (res.ok) {
        const json: any = await res.json();
        this.cachedMasterBundle = json.data || json;
        this.cachedMasterBundleAt = Date.now();
        return this.cachedMasterBundle;
      }
    } catch (e: any) {
      this.logger.warn(`Failed to fetch master data bundle from Admin: ${e.message}`);
    }
    return this.getCachedMasterBundle();
  }

  getCachedMasterBundle(): any {
    if (!this.cachedMasterBundle) return null;
    if (this.cachedMasterBundleAt && Date.now() - this.cachedMasterBundleAt > this.masterBundleTtlMs) {
      return null;
    }
    return this.cachedMasterBundle;
  }

  /**
   * Dispatches authenticated S2S status synchronization callback to Customer Backend.
   * Includes X-Internal-Service-Key, X-Correlation-Id, and 5000ms timeout.
   */
  async syncBookingStatus(payload: BookingStatusSyncPayload): Promise<boolean> {
    if (!this.internalSecret) {
      this.logger.error('[S2S Bridge] No internal service secret is configured; status sync was not sent');
      return false;
    }

    const correlationId = crypto.randomUUID();
    const headers = {
      'Content-Type': 'application/json',
      'X-Internal-Service-Key': this.internalSecret,
      'X-Correlation-Id': correlationId,
    };

    // Ensure sessionPassCode and passCode are synced interchangeably
    const body = {
      ...payload,
      passCode: payload.sessionPassCode || payload.passCode,
      sessionPassCode: payload.sessionPassCode || payload.passCode,
    };

    const primaryUrl = `${this.customerApiUrl}/api/v1/internal/bookings/sync-status`;
    const fallbackUrl = `${this.customerApiUrl}/api/v1/internal/bookings/${encodeURIComponent(payload.customerBookingId)}/status-update`;

    this.logger.log(
      `[S2S Bridge Outbound] [${correlationId}] Syncing status '${payload.status}' for booking ${payload.customerBookingId} to ${primaryUrl}`
    );

    try {
      let res = await fetch(primaryUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(12000),
      });

      if (res.status === 404) {
        this.logger.log(`[S2S Bridge] Primary route returned 404, falling back to ${fallbackUrl}`);
        res = await fetch(fallbackUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(12000),
        });
      }

      if (!res.ok) {
        this.logger.warn(
          `[S2S Bridge] [${correlationId}] Customer backend returned HTTP ${res.status}.`
        );
        return false;
      }

      this.logger.log(
        `[S2S Bridge] [${correlationId}] Successfully synced '${payload.status}' for booking ${payload.customerBookingId}`
      );
      return true;
    } catch {
      this.logger.error(
        `[S2S Bridge] [${correlationId}] Network/timeout error syncing status to Customer Backend.`
      );
      return false;
    }
  }

  /**
   * Syncs a companion's KYC submission directly to Admin Verification Queue.
   */
  async syncVerificationCaseToAdmin(payload: {
    applicantId: string;
    applicantType: 'COMPANION' | 'CUSTOMER';
    applicantName?: string;
    applicantPhone?: string;
    cityName?: string;
    documentType?: string;
    idDocumentUrl?: string;
    backDocUrl?: string;
    selfieUrl?: string;
    livenessUrl?: string;
    backgroundDeclarationUrl?: string;
    provider?: string;
    isSandbox?: boolean;
    verificationReference?: string;
    maskedDocNumber?: string;
    status?: string;
  }): Promise<boolean> {
    if (!this.internalSecret) return false;
    const url = `${this.adminApiUrl}/api/internal/verification/cases/sync`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': this.internalSecret,
          'X-Correlation-Id': crypto.randomUUID(),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      return res.ok;
    } catch (e: any) {
      this.logger.warn(`Failed to sync verification case to Admin: ${e.message}`);
      return false;
    }
  }

  /**
   * Syncs a companion's application / onboarding record to Admin Companion Applications pipeline.
   */
  async syncCompanionApplicationToAdmin(payload: {
    companionId: string;
    firstName: string;
    lastName: string;
    phone: string;
    email?: string;
    cityName?: string;
    portfolioUrls?: string[];
    applicationStatus?: string;
  }): Promise<boolean> {
    if (!this.internalSecret) return false;
    const url = `${this.adminApiUrl}/api/internal/companion-applications/sync`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': this.internalSecret,
          'X-Correlation-Id': crypto.randomUUID(),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      return res.ok;
    } catch (e: any) {
      this.logger.warn(`Failed to sync companion application to Admin: ${e.message}`);
      return false;
    }
  }

  /**
   * Syncs a companion support ticket to Admin Backend.
   */
  async syncTicketToAdmin(payload: {
    ticketId: string;
    userId: string;
    userName?: string;
    userType: 'COMPANION';
    categoryCode: string;
    subject: string;
    message: string;
    priority?: string;
  }): Promise<boolean> {
    if (!this.internalSecret) return false;
    const url = `${this.adminApiUrl}/api/internal/tickets/sync`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': this.internalSecret,
          'X-Correlation-Id': crypto.randomUUID(),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      return res.ok;
    } catch (e: any) {
      this.logger.warn(`Failed to sync companion ticket to Admin: ${e.message}`);
      return false;
    }
  }

  /**
   * Syncs a companion ticket message to Admin Backend.
   */
  async syncTicketMessageToAdmin(
    ticketId: string,
    payload: {
      senderId: string;
      senderType: 'COMPANION';
      message: string;
    },
  ): Promise<boolean> {
    if (!this.internalSecret) return false;
    const url = `${this.adminApiUrl}/api/internal/tickets/${encodeURIComponent(ticketId)}/messages/sync`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': this.internalSecret,
          'X-Correlation-Id': crypto.randomUUID(),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      return res.ok;
    } catch (e: any) {
      this.logger.warn(`Failed to sync companion ticket message to Admin: ${e.message}`);
      return false;
    }
  }

  async syncCompanionProfileToAdmin(payload: {
    id: string;
    name?: string;
    phone?: string;
    city?: string;
    accountStatus?: string;
  }): Promise<boolean> {
    if (!this.internalSecret || !payload?.id) return false;
    const url = `${this.adminApiUrl}/api/internal/companions/sync`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': this.internalSecret,
          'X-Correlation-Id': crypto.randomUUID(),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      return res.ok;
    } catch (e: any) {
      this.logger.warn(`Failed to sync companion profile to Admin: ${e.message}`);
      return false;
    }
  }

  /**
   * Syncs a companion's dispute to Admin Backend.
   */
  async syncDisputeToAdmin(payload: {
    bookingId: string;
    raisedBy: 'COMPANION' | 'CUSTOMER';
    reason?: string;
    description: string;
    evidenceUrls?: string[];
  }): Promise<boolean> {
    if (!this.internalSecret) return false;
    const url = `${this.adminApiUrl}/api/internal/disputes/sync`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': this.internalSecret,
          'X-Correlation-Id': crypto.randomUUID(),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      return res.ok;
    } catch (e: any) {
      this.logger.warn(`Failed to sync companion dispute to Admin: ${e.message}`);
      return false;
    }
  }
}
