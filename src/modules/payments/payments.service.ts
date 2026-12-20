/**
 * PaymentsService — Razorpay Integration
 *
 * Uses Razorpay REST API directly via axios (no SDK needed — avoids version conflicts).
 * All keys come from environment variables — never hardcoded.
 *
 * PAYMENT FLOW (end-to-end):
 * ─────────────────────────────────────────────────────────────────────────────
 * [Customer App]                [Backend]                    [Razorpay]
 *       │                           │                             │
 *       │  POST /payments/order     │  createOrder()              │
 *       │─────────────────────────►│─────────────────────────────►│
 *       │◄─────────────────────────│◄─────────────────────────────│
 *       │  { orderId, amount, key } │                             │
 *       │                           │                             │
 *       │  (Customer pays in RN SDK)│                             │
 *       │──────────────────────────────────────────────────────────►│
 *       │◄──────────────────────────────────────────────────────────│
 *       │  { razorpay_payment_id, razorpay_signature }             │
 *       │                           │                             │
 *       │  POST /payments/verify    │  verifyPayment()            │
 *       │─────────────────────────►│                             │
 *       │◄─────────────────────────│ (BookingRequest → pending)  │
 *       │                          │ (Companion sees in inbox)   │
 *
 * PAYOUT FLOW (Companion withdrawal):
 * ─────────────────────────────────────────────────────────────────────────────
 * [Companion App]               [Backend]                    [Razorpay Payouts]
 *       │ POST /earnings/payout/request │                         │
 *       │─────────────────────────────►│  initiatePayout()       │
 *       │                              │─────────────────────────►│
 *       │◄─────────────────────────────│◄─────────────────────────│
 *       │  { payoutId, status }        │  (webhook updates DB)   │
 */

import {
  Injectable,
  Logger,
  BadRequestException,
  InternalServerErrorException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import axios from 'axios';
import { paymentProviderConfigured } from '../../config/payments';
import { PrismaService } from '../../prisma/prisma.service';

function safeCompare(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

// ─── Razorpay API base ───────────────────────────────────────────────────────
const RAZORPAY_BASE = 'https://api.razorpay.com/v1';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  private get keyId()     { return this.config.get<string>('RAZORPAY_KEY_ID', ''); }
  private get keySecret() { return this.config.get<string>('RAZORPAY_KEY_SECRET', ''); }
  private get webhookSecret() { return this.config.get<string>('RAZORPAY_WEBHOOK_SECRET', ''); }

  /** Auth header for Razorpay REST API (Basic Auth: key_id:key_secret) */
  private get razorpayAuth() {
    const cred = Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64');
    return { Authorization: `Basic ${cred}` };
  }

  private requirePaymentSecrets() {
    if (!paymentProviderConfigured(this.keyId, this.keySecret, this.webhookSecret)) {
      throw new ServiceUnavailableException('Payment provider is not configured.');
    }
  }

  requirePayoutProvider() {
    this.requirePaymentSecrets();
    if (!this.config.get<string>('RAZORPAY_ACCOUNT_NUMBER')?.trim()) {
      throw new ServiceUnavailableException('Payout provider is not configured.');
    }
  }

  constructor(
    private config: ConfigService,
    private prisma: PrismaService,
  ) {}

  // ─────────────────────────────────────────────────────────────────────────
  // 1. CREATE ORDER — called when customer initiates booking
  //    Returns orderId + key for the React Native Razorpay SDK checkout
  // ─────────────────────────────────────────────────────────────────────────

  async createOrder(params: {
    requestId: string;
    amountINR: number;        // In full rupees (e.g. 749)
    customerPhone: string;
    companionId: string;
    notes?: Record<string, string>;
  }) {
    this.requirePaymentSecrets();
    // ── SECURITY FIX: Validate amount server-side — never trust client-supplied amount ──
    // Fetch the authoritative booking amount from DB to prevent fraud via client-side tampering.
    const bookingRequest = await this.prisma.bookingRequest.findUnique({
      where: { id: params.requestId },
      select: { estimatedEarning: true, companionId: true },
    });
    if (!bookingRequest) {
      throw new BadRequestException(`BookingRequest ${params.requestId} not found`);
    }
    if (bookingRequest.companionId !== params.companionId) {
      throw new BadRequestException('You are not authorized to create a payment for this booking request');
    }
    const serverAmountINR = Number(bookingRequest.estimatedEarning);
    // Allow ±1 INR rounding tolerance
    if (Math.abs(serverAmountINR - params.amountINR) > 1) {
      this.logger.warn(
        `Payment amount mismatch for request ${params.requestId}: client sent ₹${params.amountINR}, server expects ₹${serverAmountINR}`,
      );
      throw new BadRequestException(
        `Payment amount mismatch. Expected ₹${serverAmountINR}, received ₹${params.amountINR}`,
      );
    }
    // Always use server-computed amount for the Razorpay order
    const amountPaisa = Math.round(serverAmountINR * 100); // Razorpay takes paise

    try {
      const { data } = await axios.post(
        `${RAZORPAY_BASE}/orders`,
        {
          amount:   amountPaisa,
          currency: 'INR',
          receipt:  `REQ-${params.requestId.slice(-8)}`,
          notes: {
            requestId:   params.requestId,
            companionId: params.companionId,
            ...(params.notes ?? {}),
          },
        },
        { headers: { ...this.razorpayAuth, 'Content-Type': 'application/json' } },
      );

      this.logger.log(`Razorpay order created: ${data.id} for ₹${serverAmountINR}`);

      // Persist order reference so webhook can match it
      await this.prisma.razorpayOrder.create({
        data: {
          razorpayOrderId: data.id,
          requestId:       params.requestId,
          companionId:     params.companionId,
          amountPaisa,
          status:          'created',
        },
      });

      return {
        orderId:  data.id,
        amount:   amountPaisa,
        currency: 'INR',
        // Return key to React Native SDK — key_id is public
        key:      this.keyId,
      };
    } catch {
      this.logger.error('Razorpay order creation failed.');
      throw new InternalServerErrorException('Payment order creation failed');
    }
  }


  // ─────────────────────────────────────────────────────────────────────────
  // 2. VERIFY PAYMENT — called after customer completes payment in SDK
  //    Validates HMAC signature, marks booking as confirmed
  // ─────────────────────────────────────────────────────────────────────────

  async verifyPayment(params: {
    razorpayOrderId:   string;
    razorpayPaymentId: string;
    razorpaySignature: string;
    companionId?:      string;
  }) {
    this.requirePaymentSecrets();
    // HMAC-SHA256: key = keySecret, data = "orderId|paymentId"
    const body = `${params.razorpayOrderId}|${params.razorpayPaymentId}`;
    const expected = createHmac('sha256', this.keySecret)
      .update(body)
      .digest('hex');

    if (!safeCompare(expected, params.razorpaySignature)) {
      this.logger.warn(`Payment signature mismatch for order ${params.razorpayOrderId}`);
      throw new BadRequestException('Invalid payment signature');
    }

    const existingOrder = await this.prisma.razorpayOrder.findUnique({
      where: { razorpayOrderId: params.razorpayOrderId },
    });
    if (!existingOrder) {
      throw new BadRequestException('Order not found');
    }
    if (params.companionId && existingOrder.companionId !== params.companionId) {
      throw new ForbiddenException('Unauthorized: You do not have permission to verify this order');
    }

    // Update order record
    const order = await this.prisma.razorpayOrder.update({
      where:  { razorpayOrderId: params.razorpayOrderId },
      data:   { status: 'paid', razorpayPaymentId: params.razorpayPaymentId },
    });

    // Activate the booking request so companion sees it in inbox
    if (order.requestId) {
      await this.prisma.bookingRequest.update({
        where: { id: order.requestId },
        data:  { paymentStatus: 'paid', status: 'pending' },
      });
    }

    this.logger.log(`Payment verified ✓ order=${params.razorpayOrderId} payment=${params.razorpayPaymentId}`);
    return { success: true, paymentId: params.razorpayPaymentId };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 3. WEBHOOK HANDLER — Razorpay server-side event (more reliable than client)
  //    Handles: payment.captured, payment.failed, payout.processed
  // ─────────────────────────────────────────────────────────────────────────

  async handleWebhook(rawBody: Buffer, signature: string) {
    this.requirePaymentSecrets();
    // Verify webhook signature
    const expected = createHmac('sha256', this.webhookSecret)
      .update(rawBody)
      .digest('hex');

    if (!safeCompare(expected, signature)) {
      this.logger.warn('Webhook signature invalid — rejecting');
      throw new BadRequestException('Invalid webhook signature');
    }

    const event = JSON.parse(rawBody.toString());
    this.logger.log(`Razorpay webhook: ${event.event}`);

    switch (event.event) {

      // Payment captured — booking confirmed, companion sees request
      case 'payment.captured': {
        const payment = event.payload.payment.entity;
        const orderId = payment.order_id;
        const order = await this.prisma.razorpayOrder.findUnique({ where: { razorpayOrderId: orderId } });
        if (order?.requestId) {
          await this.prisma.bookingRequest.update({
            where: { id: order.requestId },
            data:  { paymentStatus: 'paid', status: 'pending' },
          });
          await this.prisma.razorpayOrder.update({
            where: { razorpayOrderId: orderId },
            data:  { status: 'paid', razorpayPaymentId: payment.id },
          });
          this.logger.log(`Booking ${order.requestId} confirmed after payment capture`);
        }
        break;
      }

      // Payment failed — keep booking in draft/failed, don't notify companion
      case 'payment.failed': {
        const payment = event.payload.payment.entity;
        const orderId = payment.order_id;
        const order = await this.prisma.razorpayOrder.findUnique({ where: { razorpayOrderId: orderId } });
        if (order?.requestId) {
          await this.prisma.bookingRequest.update({
            where: { id: order.requestId },
            data:  { paymentStatus: 'failed' },
          });
          await this.prisma.razorpayOrder.update({
            where: { razorpayOrderId: orderId },
            data:  { status: 'failed' },
          });
          this.logger.warn(`Payment failed for booking ${order.requestId}`);
        }
        break;
      }

      // Payout processed — update companion's payout record
      case 'payout.processed': {
        const payout = event.payload.payout.entity;
        await this.prisma.payoutRecord.updateMany({
          where: { razorpayPayoutId: payout.id },
          data:  { status: 'completed', utrNumber: payout.utr, completedAt: new Date() },
        });
        this.logger.log('Payout status updated from the provider.');
        break;
      }

      // Payout failed — mark as failed and idempotently reverse any reserved debit
      case 'payout.failed':
      case 'payout.reversed': {
        const payout = event.payload.payout.entity;
        const matched = await this.prisma.payoutRecord.findMany({
          where: { razorpayPayoutId: payout.id },
          select: { id: true, companionId: true, amount: true, maskedBank: true },
        });
        await this.prisma.payoutRecord.updateMany({
          where: { razorpayPayoutId: payout.id },
          data: { status: 'failed', failureReason: payout.failure_reason || event.event },
        });
        for (const rec of matched) {
          const existingReversal = await this.prisma.earningsTransaction.findFirst({
            where: {
              payoutId: rec.id,
              type: 'payout_transfer',
              amount: { gt: 0 },
            },
          });
          if (!existingReversal) {
            await this.prisma.earningsTransaction.create({
              data: {
                companionId: rec.companionId,
                payoutId: rec.id,
                type: 'payout_transfer',
                status: 'approved',
                amount: Math.abs(Number(rec.amount)),
                description: `Reversal for failed payout to ${rec.maskedBank}`,
                payoutEligibleAt: new Date(),
              },
            });
          }
        }
        this.logger.warn(`Payout ${payout.id} failed: ${payout.failure_reason || event.event}`);
        break;
      }

      // Refund processed — deduct from companion earnings if applicable
      case 'refund.processed': {
        const refund = event.payload.refund.entity;
        const refundAmountINR = Number(refund.amount || 0) / 100;
        this.logger.log(`Refund processed: ${refund.id} — ₹${refundAmountINR}`);
        const requestId = refund.notes?.requestId || refund.notes?.bookingId;
        if (requestId && refundAmountINR > 0) {
          const session = await this.prisma.session.findUnique({
            where: { requestId },
            select: { id: true, companionId: true, cancelledBy: true },
          });
          if (session && session.cancelledBy === 'companion') {
            const existingDeduction = await this.prisma.earningsTransaction.findFirst({
              where: { sessionId: session.id, type: 'refund_deduction' },
            });
            if (!existingDeduction) {
              await this.prisma.earningsTransaction.create({
                data: {
                  companionId: session.companionId,
                  sessionId: session.id,
                  type: 'refund_deduction',
                  status: 'approved',
                  amount: -refundAmountINR,
                  description: `Refund deduction for cancelled session (${refund.id})`,
                  payoutEligibleAt: new Date(),
                },
              });
            }
          }
          await this.prisma.bookingRequest.updateMany({
            where: { id: requestId },
            data: { paymentStatus: 'refunded' },
          });
        }
        break;
      }

      default:
        this.logger.log(`Unhandled Razorpay event: ${event.event}`);
    }

    return { received: true };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 4. COMPANION PAYOUT — Razorpay Payout API
  //    Called by EarningsService.requestPayout()
  //    Creates Fund Account (if new) + fires payout to companion's bank
  // ─────────────────────────────────────────────────────────────────────────

  async initiateCompanionPayout(params: {
    companionId:    string;
    amountINR:      number;
    bankName:       string;
    accountNumber:  string;   // NEVER log this
    ifscCode:       string;
    accountName:    string;
    payoutRecordId: string;
  }): Promise<{
    razorpayPayoutId: string;
    status: string;
    utr:    string | null;
  }> {
    this.requirePayoutProvider();
    try {
      // Step 1: Create / retrieve Fund Account for this companion
      const fundAccountId = await this.getOrCreateFundAccount(params);

      // Step 2: Fire Payout
      const { data } = await axios.post(
        `${RAZORPAY_BASE}/payouts`,
        {
          account_number: this.config.get('RAZORPAY_ACCOUNT_NUMBER'), // Your RazorpayX account
          fund_account_id: fundAccountId,
          amount:          Math.round(params.amountINR * 100), // paise
          currency:        'INR',
          mode:            'IMPS',    // IMPS for ₹100-₹5L, NEFT for larger
          purpose:         'payout',
          queue_if_low_balance: true,
          notes: {
            companionId:    params.companionId,
            payoutRecordId: params.payoutRecordId,
          },
          reference_id: params.payoutRecordId,
        },
        { headers: { ...this.razorpayAuth, 'Content-Type': 'application/json' } },
      );

      this.logger.log('Payout initiated with the configured payment provider.');

      // Map RazorpayX payout lifecycle statuses into Prisma PayoutStatus enum safely.
      const rawStatus = String(data.status || '').toLowerCase();
      const mappedStatus =
        rawStatus === 'processed'
          ? 'completed'
          : ['failed', 'rejected', 'cancelled', 'reversed'].includes(rawStatus)
            ? 'failed'
            : 'processing';
      await this.prisma.payoutRecord.update({
        where: { id: params.payoutRecordId },
        data:  { razorpayPayoutId: data.id, status: mappedStatus as any },
      });

      return {
        razorpayPayoutId: data.id,
        status:           mappedStatus,
        utr:              data.utr ?? null,
      };
    } catch {
      this.logger.error('Razorpay payout request failed.');
      // Mark payout record as failed
      await this.prisma.payoutRecord.update({
        where: { id: params.payoutRecordId },
        data:  { status: 'failed', failureReason: 'Payout request failed' },
      });
      throw new InternalServerErrorException('Payout initiation failed');
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Private: Get or create Razorpay Fund Account for companion
  // ─────────────────────────────────────────────────────────────────────────

  private async getOrCreateFundAccount(params: {
    companionId:   string;
    accountNumber: string;
    ifscCode:      string;
    accountName:   string;
  }): Promise<string> {
    // Check if companion already has a fund account ID stored
    const kyc = await this.prisma.companionKYC.findUnique({
      where:  { companionId: params.companionId },
      select: { razorpayFundAccountId: true },
    });

    if (kyc?.razorpayFundAccountId) return kyc.razorpayFundAccountId;

    // Create a new Razorpay Contact + Fund Account
    // Step A: Create Contact
    const { data: contact } = await axios.post(
      `${RAZORPAY_BASE}/contacts`,
      {
        name:         params.accountName,
        type:         'vendor',
        reference_id: params.companionId,
      },
      { headers: { ...this.razorpayAuth, 'Content-Type': 'application/json' } },
    );

    // Step B: Create Fund Account linked to contact
    const { data: fundAccount } = await axios.post(
      `${RAZORPAY_BASE}/fund_accounts`,
      {
        contact_id:   contact.id,
        account_type: 'bank_account',
        bank_account: {
          name:           params.accountName,
          ifsc:           params.ifscCode,
          account_number: params.accountNumber,
        },
      },
      { headers: { ...this.razorpayAuth, 'Content-Type': 'application/json' } },
    );

    // Store fund account ID in KYC record so we don't recreate it
    await this.prisma.companionKYC.update({
      where: { companionId: params.companionId },
      data:  { razorpayFundAccountId: fundAccount.id },
    });

    this.logger.log(`Fund account created: ${fundAccount.id} for companion ${params.companionId}`);
    return fundAccount.id;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 5. GET PAYMENT STATUS — for polling from frontend
  // ─────────────────────────────────────────────────────────────────────────

  async getPaymentStatus(razorpayOrderId: string, companionId?: string) {
    const order = await this.prisma.razorpayOrder.findUnique({
      where: { razorpayOrderId },
    });
    if (!order) throw new BadRequestException('Order not found');
    if (companionId && order.companionId !== companionId) {
      throw new ForbiddenException('Unauthorized: You do not have permission to view this order');
    }
    return {
      orderId:    order.razorpayOrderId,
      paymentId:  order.razorpayPaymentId,
      status:     order.status,
      amountINR:  order.amountPaisa / 100,
      requestId:  order.requestId,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 6. REFUND — platform-initiated refund for cancellations
  //    Called when companion cancels → customer gets full refund
  //    Called when customer cancels → platform-rule-based partial refund
  // ─────────────────────────────────────────────────────────────────────────

  async initiateRefund(params: {
    razorpayPaymentId: string;
    amountINR?:        number;   // Partial refund (null = full)
    reason?:           string;
    sessionId?:        string;
    companionId?:      string;
  }) {
    void params;
    throw new BadRequestException(
      'Refunds are unavailable until a verified payment-to-booking ownership contract is configured. No refund was requested.',
    );
  }
}
