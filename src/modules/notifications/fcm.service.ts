/**
 * CoBuddy Companion Backend — FCM Push Notification Sender
 * Sends real high-priority mobile push notifications via Firebase Admin SDK.
 *
 * Development: Works safely without Firebase credentials (reports delivered=false honestly)
 * Production:  Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY in .env
 */

import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

export type CompanionNotificationChannel =
  | 'cobuddy_bookings'
  | 'cobuddy_chat'
  | 'cobuddy_sessions'
  | 'cobuddy_safety'
  | 'cobuddy_payouts'
  | 'cobuddy_kyc'
  | 'cobuddy_notifications';

export interface FcmPushPayload {
  title: string;
  body: string;
  category?: string;
  channelId?: CompanionNotificationChannel;
  data?: Record<string, unknown>;
}

const INVALID_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

export function resolveCompanionChannelId(category?: string): CompanionNotificationChannel {
  const key = String(category || '').trim().toLowerCase();
  if (key.includes('request') || key.includes('booking')) return 'cobuddy_bookings';
  if (key.includes('chat') || key.includes('message')) return 'cobuddy_chat';
  if (key.includes('session')) return 'cobuddy_sessions';
  if (key.includes('safety') || key.includes('sos') || key.includes('alert')) return 'cobuddy_safety';
  if (key.includes('payout') || key.includes('wallet') || key.includes('earning')) return 'cobuddy_payouts';
  if (key.includes('kyc') || key.includes('verif')) return 'cobuddy_kyc';
  return 'cobuddy_notifications';
}

export function stringifyFcmData(data?: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!data || typeof data !== 'object') return out;
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
  return out;
}

@Injectable()
export class FcmService {
  private readonly logger = new Logger(FcmService.name);
  private firebaseAdmin: any = null;
  private initialized = false;

  constructor(@Optional() private readonly prisma?: PrismaService) {
    this.initFirebase();
  }

  private async initFirebase() {
    const projectId = process.env.FIREBASE_PROJECT_ID;
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    const privateKey = process.env.FIREBASE_PRIVATE_KEY;

    if (!projectId || !clientEmail || !privateKey) {
      this.logger.warn(
        'Firebase Admin SDK not configured — FCM push notifications disabled. ' +
          'Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY in .env to enable.',
      );
      return;
    }

    try {
      const admin = require('firebase-admin');
      if (admin.apps.length === 0) {
        admin.initializeApp({
          credential: admin.credential.cert({
            projectId,
            clientEmail,
            privateKey: privateKey.replace(/\\n/g, '\n'),
          }),
        });
      }
      this.firebaseAdmin = admin;
      this.initialized = true;
      this.logger.log('Firebase Admin SDK initialized ✓');
    } catch {
      this.logger.warn(
        'Firebase Admin SDK initialization failed; push delivery is unavailable.',
      );
    }
  }

  isConfigured(): boolean {
    return this.initialized && Boolean(this.firebaseAdmin);
  }

  private buildPlatformConfig(channelId: CompanionNotificationChannel) {
    return {
      android: {
        priority: 'high' as const,
        notification: {
          sound: 'default',
          channelId,
          defaultSound: true,
          defaultVibrateTimings: true,
          visibility: 'public' as const,
          color: '#D4AF37',
          priority: 'high' as const,
        },
      },
      apns: {
        headers: {
          'apns-priority': '10',
        },
        payload: {
          aps: {
            sound: 'default',
            badge: 1,
            'content-available': 1,
          },
        },
      },
    };
  }

  private async pruneInvalidTokens(tokens: string[]): Promise<void> {
    if (!tokens.length || !this.prisma?.pushToken?.deleteMany) return;
    await this.prisma.pushToken
      .deleteMany({ where: { token: { in: tokens } } })
      .catch(() => undefined);
  }

  /**
   * Send push notification to a single FCM token.
   */
  async sendToToken(token: string, payload: FcmPushPayload): Promise<boolean> {
    if (!token || !this.initialized || !this.firebaseAdmin) {
      this.logger.debug(
        'Push notification was not sent because Firebase is not configured.',
      );
      return false;
    }

    const channelId = payload.channelId ?? resolveCompanionChannelId(payload.category);
    const data = stringifyFcmData({
      ...(payload.data || {}),
      ...(payload.category ? { category: payload.category } : {}),
      channelId,
    });

    try {
      const message = {
        notification: {
          title: payload.title,
          body: payload.body,
        },
        data,
        token,
        ...this.buildPlatformConfig(channelId),
      };

      const response = await this.firebaseAdmin.messaging().send(message);
      this.logger.log(`FCM sent: ${response}`);
      return true;
    } catch (err: any) {
      if (INVALID_TOKEN_CODES.has(err?.code)) {
        await this.pruneInvalidTokens([token]);
      }
      this.logger.error('Push notification delivery failed.');
      return false;
    }
  }

  /**
   * Send push notification to multiple tokens (batch).
   * Max 500 tokens per batch (FCM limit).
   */
  async sendToMultiple(
    tokens: string[],
    payload: FcmPushPayload,
  ): Promise<{ successCount: number; failureCount: number }> {
    const cleanTokens = Array.from(new Set(tokens.filter(Boolean)));
    if (!cleanTokens.length) return { successCount: 0, failureCount: 0 };

    if (!this.initialized || !this.firebaseAdmin) {
      this.logger.debug(
        'Push notifications were not sent because Firebase is not configured.',
      );
      return { successCount: 0, failureCount: cleanTokens.length };
    }

    const channelId = payload.channelId ?? resolveCompanionChannelId(payload.category);
    const data = stringifyFcmData({
      ...(payload.data || {}),
      ...(payload.category ? { category: payload.category } : {}),
      channelId,
    });
    const platform = this.buildPlatformConfig(channelId);

    try {
      let successCount = 0;
      let failureCount = 0;
      const staleTokens: string[] = [];

      for (let i = 0; i < cleanTokens.length; i += 500) {
        const chunk = cleanTokens.slice(i, i + 500);
        const messages = chunk.map((token) => ({
          notification: { title: payload.title, body: payload.body },
          data,
          token,
          ...platform,
        }));

        const response = await this.firebaseAdmin.messaging().sendEach(messages);
        successCount += response.successCount || 0;
        failureCount += response.failureCount || 0;
        if (Array.isArray(response.responses)) {
          response.responses.forEach((r: any, idx: number) => {
            if (!r?.success && INVALID_TOKEN_CODES.has(r?.error?.code)) {
              staleTokens.push(chunk[idx]);
            }
          });
        }
      }

      if (staleTokens.length > 0) {
        await this.pruneInvalidTokens(staleTokens);
      }

      return { successCount, failureCount };
    } catch {
      this.logger.error('Push notification batch delivery failed.');
      return { successCount: 0, failureCount: cleanTokens.length };
    }
  }

  /**
   * Look up all active device push tokens for a companion and deliver FCM push.
   */
  async sendToCompanion(
    companionId: string,
    payload: FcmPushPayload,
  ): Promise<{ successCount: number; failureCount: number }> {
    if (!companionId || !this.prisma?.pushToken?.findMany) {
      return { successCount: 0, failureCount: 0 };
    }
    try {
      const rows = await this.prisma.pushToken.findMany({
        where: { companionId },
        select: { token: true },
      });
      const tokens = rows.map((r) => r.token).filter(Boolean);
      if (!tokens.length) return { successCount: 0, failureCount: 0 };
      return this.sendToMultiple(tokens, payload);
    } catch {
      return { successCount: 0, failureCount: 0 };
    }
  }

  /**
   * Send a booking request notification to companion.
   */
  async notifyNewBookingRequest(
    companionTokens: string[],
    requestData: {
      requestId: string;
      customerInitials: string;
      earning: number;
    },
  ) {
    return this.sendToMultiple(companionTokens, {
      title: '🔔 New Booking Request',
      body: `${requestData.customerInitials} wants to book you — ₹${requestData.earning}`,
      category: 'booking',
      channelId: 'cobuddy_bookings',
      data: {
        type: 'new_booking_request',
        requestId: requestData.requestId,
        route: 'CPN_082_NewBookingRequestDetail',
      },
    });
  }

  /**
   * Send session start reminder to companion.
   */
  async notifySessionReminder(
    companionTokens: string[],
    sessionData: { sessionId: string; minutesBefore: number },
  ) {
    return this.sendToMultiple(companionTokens, {
      title: '⏰ Session Reminder',
      body: `Your session starts in ${sessionData.minutesBefore} minutes`,
      category: 'session',
      channelId: 'cobuddy_sessions',
      data: {
        type: 'session_reminder',
        sessionId: sessionData.sessionId,
        route: 'CPN_097_SessionDetail',
      },
    });
  }

  /**
   * Send payout notification to companion.
   */
  async notifyPayoutProcessed(
    token: string,
    payoutData: { amount: number; transactionId: string },
  ) {
    return this.sendToToken(token, {
      title: '💰 Payout Processed',
      body: `₹${payoutData.amount} has been transferred to your account`,
      category: 'payout',
      channelId: 'cobuddy_payouts',
      data: {
        type: 'payout_processed',
        transactionId: payoutData.transactionId,
      },
    });
  }
}
