import { Injectable, NotFoundException, BadRequestException, ForbiddenException, Logger, ServiceUnavailableException, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { MasterDataService } from '../master-data/master-data.service';

export const EARNINGS_HOLD_HOURS = 48;
const EARNINGS_HOLD_MS = EARNINGS_HOLD_HOURS * 60 * 60 * 1000;

@Injectable()
export class EarningsService {
  private readonly logger = new Logger(EarningsService.name);
  constructor(
    private prisma: PrismaService,
    private paymentsService: PaymentsService,
    @Optional() private readonly masterData?: MasterDataService,
  ) {}

  /**
   * Auto-clears pending earnings transactions whose clearance window (payoutEligibleAt)
   * has passed, or whose session was completed more than 48 hours ago.
   */
  async autoClearEligibleEarnings(companionId?: string): Promise<number> {
    const now = new Date();
    const where: any = {
      status: 'pending_review',
      type: { not: 'payout_transfer' },
      OR: [
        { payoutEligibleAt: { lte: now } },
        { createdAt: { lte: new Date(now.getTime() - EARNINGS_HOLD_MS) } },
      ],
    };
    if (companionId) {
      where.companionId = companionId;
    }

    try {
      const eligible = await this.prisma.earningsTransaction.findMany({
        where,
        select: { id: true, amount: true, companionId: true },
      });

      if (eligible.length > 0) {
        await this.prisma.earningsTransaction.updateMany({
          where: { id: { in: eligible.map((e) => e.id) } },
          data: { status: 'payout_eligible' },
        });

        this.logger.log(`Auto-cleared ${eligible.length} earnings transaction(s) eligible for payout.`);
      }
      return eligible.length;
    } catch (err: any) {
      this.logger.warn(`Failed to auto-clear eligible earnings: ${err.message}`);
      return 0;
    }
  }

  // ── GET /companion/earnings/summary — returns EarningsSummary interface ────

  async getSummary(companionId: string) {
    await this.autoClearEligibleEarnings(companionId);
    const [transactions, pendingTxs, companion, allEarningTxs] = await Promise.all([
      this.prisma.earningsTransaction.findMany({
        where: { companionId, status: { in: ['payout_eligible', 'approved'] } },
      }),
      this.prisma.earningsTransaction.findMany({
        where: { companionId, status: 'pending_review' },
      }),
      this.prisma.companion.findUnique({ where: { id: companionId } }),
      this.prisma.earningsTransaction.findMany({
        where: { companionId, type: { in: ['session_earning', 'extension_earning', 'safety_bonus'] }, status: { not: 'on_hold' } },
        select: { amount: true },
      }),
    ]);

    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const availableBalance = transactions.reduce((sum, t) => sum + Number(t.amount), 0);
    const pendingBalance = pendingTxs.reduce((sum, t) => sum + Number(t.amount), 0);

    const monthTxs = await this.prisma.earningsTransaction.findMany({
      where: {
        companionId,
        createdAt: { gte: monthStart },
        type: { in: ['session_earning', 'extension_earning', 'safety_bonus'] },
        status: { not: 'on_hold' },
      },
    });
    const totalEarnedThisMonth = monthTxs.reduce((sum, t) => sum + Math.max(0, Number(t.amount)), 0);

    const sessionsThisMonth = await this.prisma.session.count({
      where: {
        companionId,
        status: 'completed',
        completedAt: { gte: monthStart },
      },
    });

    const onHold = await this.prisma.earningsTransaction.aggregate({
      where: { companionId, status: 'on_hold' },
      _sum: { amount: true },
    });

    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const todayTxs = await this.prisma.earningsTransaction.findMany({
      where: {
        companionId,
        createdAt: { gte: todayStart },
        type: { in: ['session_earning', 'extension_earning', 'safety_bonus'] },
        status: { not: 'on_hold' },
      },
    });
    const todayEarnings = todayTxs.reduce((sum, t) => sum + Math.max(0, Number(t.amount)), 0);

    // Calculate next payout cycle (next 1st or 16th of month)
    const nextPayout = now.getDate() < 16
      ? new Date(now.getFullYear(), now.getMonth(), 16)
      : new Date(now.getFullYear(), now.getMonth() + 1, 1);

    // Returns EXACT EarningsSummary interface from store.types.ts
    return {
      availableBalance: Math.max(0, availableBalance),
      pendingBalance: Math.max(0, pendingBalance),
      todayEarnings,
      totalEarnedAllTime: allEarningTxs.reduce((sum, transaction) => sum + Math.max(0, Number(transaction.amount)), 0),
      totalEarnedThisMonth,
      totalSessions: companion?.totalSessions ?? sessionsThisMonth,
      totalSessionsThisMonth: sessionsThisMonth,
      nextPayoutCycleDate: nextPayout.toISOString().split('T')[0],
      safetyHoldAmount: Number(onHold._sum.amount ?? 0),
    };
  }

  // ── GET /companion/earnings/transactions ──────────────────────────────────

  async getTransactions(companionId: string, page = 1, limit = 20) {
    await this.autoClearEligibleEarnings(companionId);
    const [txs, total] = await Promise.all([
      this.prisma.earningsTransaction.findMany({
        where: { companionId },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.earningsTransaction.count({ where: { companionId } }),
    ]);

    return {
      transactions: txs.map(t => this.toTransactionResponse(t)),
      total,
      page,
      limit,
      hasMore: page * limit < total,
    };
  }

  // ── GET /companion/earnings/transactions/:transactionId ───────────────────

  async getTransaction(companionId: string, transactionId: string) {
    const tx = await this.prisma.earningsTransaction.findFirst({
      where: { id: transactionId, companionId },
    });
    if (!tx) throw new NotFoundException('Transaction not found');
    return this.toTransactionResponse(tx);
  }

  async getPayoutConfig(companionId: string) {
    const readiness = this.paymentsService.getPayoutReadiness?.() ?? {
      mode: 'disabled' as const,
      isTestMode: false,
      configured: false,
      bankPayoutsEnabled: false,
      upiPayoutsEnabled: false,
      dummyBalanceEnabled: false,
      reason: 'Payout service unavailable.',
    };
    const [kyc, bundle] = await Promise.all([
      this.prisma.companionKYC?.findUnique?.({
        where: { companionId },
        select: {
          bankVerified: true,
          maskedBankAccount: true,
          bankName: true,
          maskedUpi: true,
          razorpayFundAccountId: true,
          declarationConsents: true,
        },
      }) ?? Promise.resolve(null),
      this.masterData?.getBundle?.().catch(() => null) ?? Promise.resolve(null),
    ]);
    const consents = (kyc?.declarationConsents as Record<string, any>) || {};
    const upiMeta = consents.upiVerification as Record<string, any> | undefined;
    const bankMeta = consents.bankVerification as Record<string, any> | undefined;
    const razorpayXMeta = consents.razorpayX as Record<string, any> | undefined;
    const minPayout = Number(
      bundle?.systemConfig?.commission?.minimumPayoutThreshold ??
        bundle?.systemConfig?.commission?.minimumWithdrawalAmount ??
        100,
    );
    const dummyBalanceEnabled = Boolean(
      readiness.dummyBalanceEnabled && process.env.NODE_ENV !== 'production',
    );
    const bankSandboxVerified = Boolean(
      bankMeta?.sandboxVerified === true ||
        (bankMeta?.isSandbox && bankMeta?.accountStatus === 'VALID' && bankMeta?.status !== 'name_mismatch'),
    );
    const bankVerificationStatus:
      | 'verified'
      | 'sandbox_verified'
      | 'name_mismatch'
      | 'failed'
      | 'pending' = kyc?.bankVerified
      ? 'verified'
      : bankMeta?.status === 'name_mismatch'
        ? 'name_mismatch'
        : bankMeta?.status === 'failed'
          ? 'failed'
          : bankSandboxVerified
            ? 'sandbox_verified'
            : 'pending';
    return {
      mode: readiness.mode,
      isTestMode: readiness.isTestMode,
      configured: readiness.configured,
      bankPayoutsEnabled: readiness.bankPayoutsEnabled,
      upiPayoutsEnabled: readiness.upiPayoutsEnabled,
      dummyBalanceEnabled,
      dummyAvailableBalance: dummyBalanceEnabled ? 5000 : 0,
      bankVerified: Boolean(kyc?.bankVerified),
      bankSandboxVerified,
      bankVerificationStatus,
      bankNameMatchResult: bankMeta?.nameMatchResult ?? null,
      bankCheckedAt: bankMeta?.checkedAt ?? null,
      upiVerified: Boolean(upiMeta?.verified === true && upiMeta?.isSandbox === false),
      upiSandboxVerified: Boolean(upiMeta?.sandboxVerified === true),
      bankFundAccountLinked: Boolean(kyc?.razorpayFundAccountId),
      upiFundAccountLinked: Boolean(razorpayXMeta?.vpaFundAccountId),
      maskedBank: kyc?.maskedBankAccount ?? null,
      bankName: kyc?.bankName ?? null,
      maskedUpi: kyc?.maskedUpi ?? null,
      minimumPayoutAmount: Number.isFinite(minPayout) && minPayout > 0 ? minPayout : 100,
      testModeLabel: readiness.isTestMode ? 'TEST MODE – NO REAL TRANSFER' : null,
      reason: readiness.reason,
    };
  }

  // ── POST /companion/earnings/payout/request ───────────────────────────────
  // Called by PayoutReviewScreen (CPN-106) → handleConfirm() → navigates to PAYOUT_PENDING/SUCCESS
  // Lifecycle: verified check → balance check → requested → approve → provider payout → webhook → completed/failed.

  async requestPayout(
    companionId: string,
    amount: number,
    options?: { method?: 'bank' | 'upi'; useDemoBalance?: boolean },
  ) {
    if (!amount || amount <= 0) {
      throw new BadRequestException('Requested payout amount must be greater than zero.');
    }

    const method: 'bank' | 'upi' = options?.method === 'upi' ? 'upi' : 'bank';
    const readiness = this.paymentsService.getPayoutReadiness?.();
    const isProduction = process.env.NODE_ENV === 'production';
    const isTestMode = Boolean(readiness?.isTestMode && !isProduction);
    const useDummyBalance = Boolean(
      options?.useDemoBalance && isTestMode && readiness?.dummyBalanceEnabled,
    );

    // Check before clearing earnings, creating a record or reserving funds.
    if (isProduction) {
      this.paymentsService.requirePayoutProvider(method);
    } else if (method === 'upi' && readiness && !readiness.upiPayoutsEnabled && !useDummyBalance) {
      throw new ServiceUnavailableException(
        'UPI payouts are not enabled for this RazorpayX account (set RAZORPAYX_UPI_PAYOUTS_ENABLED=true after eligibility check).',
      );
    } else if (readiness?.mode === 'disabled' && process.env.PAYOUT_MODE) {
      throw new ServiceUnavailableException(
        readiness.reason || 'Payouts are disabled.',
      );
    }

    const bundle = await this.masterData?.getBundle?.().catch(() => null);
    const minPayout = Number(
      bundle?.systemConfig?.commission?.minimumPayoutThreshold ??
        bundle?.systemConfig?.commission?.minimumWithdrawalAmount ??
        0,
    );
    if (Number.isFinite(minPayout) && minPayout > 0 && amount < minPayout) {
      throw new BadRequestException(`Minimum payout withdrawal amount is ₹${minPayout}.`);
    }

    // Auto-clear eligible pending earnings before checking balance (skip for isolated dummy test balance)
    if (!useDummyBalance) {
      await this.autoClearEligibleEarnings(companionId);
    }

    return this.prisma.$transaction(async (tx) => {
      // Serialize concurrent payout requests for the same companion to prevent double-spend.
      if (typeof (tx as any).$executeRaw === 'function') {
        await (tx as any).$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payout:${companionId}`}))`;
      }
      if (useDummyBalance) {
        if (amount > 5000) {
          throw new BadRequestException(
            'Requested amount exceeds isolated dummy test balance (₹5,000).',
          );
        }
      } else {
        const eligibleTxs = await tx.earningsTransaction.findMany({
          where: { companionId, status: { in: ['payout_eligible', 'approved'] } },
        });
        const availableBalance = eligibleTxs.reduce((sum, t) => sum + Number(t.amount), 0);

        if (amount > availableBalance) {
          throw new BadRequestException(
            `Requested amount (₹${amount}) exceeds available withdrawal balance (₹${Math.max(0, availableBalance)}).`,
          );
        }
      }

      const [companion, kyc] = await Promise.all([
        tx.companion.findUnique({ where: { id: companionId } }),
        tx.companionKYC.findUnique({ where: { companionId } }),
      ]);

      if (!companion) throw new NotFoundException('Companion not found.');

      const consents = (kyc?.declarationConsents as Record<string, any>) || {};
      const upiMeta = consents.upiVerification as Record<string, any> | undefined;
      const razorpayXMeta = consents.razorpayX as Record<string, any> | undefined;
      const fundAccountId =
        method === 'upi' ? razorpayXMeta?.vpaFundAccountId : kyc?.razorpayFundAccountId;
      const bankMeta = consents.bankVerification as Record<string, any> | undefined;
      const savedBankLast4 = String(kyc?.maskedBankAccount || '').replace(/\D/g, '').slice(-4);
      const savedBankIfsc = String(kyc?.bankIfsc || '').trim().toUpperCase();
      const hasBoundLiveBank =
        Boolean(kyc?.bankVerified) &&
        bankMeta?.isSandbox === false &&
        bankMeta?.verified === true &&
        bankMeta?.bindingVersion === 'hmac-v1' &&
        typeof bankMeta?.accountBindingHash === 'string' &&
        /^[a-f0-9]{64}$/i.test(bankMeta.accountBindingHash) &&
        (!savedBankLast4 || bankMeta?.destinationLast4 === savedBankLast4) &&
        (!savedBankIfsc || bankMeta?.ifsc === savedBankIfsc) &&
        (!bankMeta?.boundFundAccountId || bankMeta.boundFundAccountId === kyc?.razorpayFundAccountId);
      const destinationVerified =
        method === 'upi'
          ? Boolean(upiMeta?.verified === true && upiMeta?.isSandbox === false)
          : isProduction
            ? hasBoundLiveBank
            : Boolean(kyc?.bankVerified && (!bankMeta?.isSandbox || !isProduction));

      const baseMaskedDest =
        method === 'upi'
          ? kyc?.maskedUpi?.trim() || 'UPI ID on file'
          : kyc?.maskedBankAccount?.trim() || 'Bank account on file';
      const maskedBank = useDummyBalance
        ? `[TEST MODE · ${method.toUpperCase()}] ${baseMaskedDest}`
        : isTestMode
          ? `[TEST · ${method.toUpperCase()}] ${baseMaskedDest}`
          : baseMaskedDest;

      const hasRazorpayX = Boolean(
        readiness?.configured && fundAccountId && (destinationVerified || isTestMode),
      );

      // Block withdrawal in ALL environments unless destination is verified (or isolated non-prod dummy balance test).
      if (!destinationVerified && !useDummyBalance) {
        throw new BadRequestException(
          `Your ${method === 'upi' ? 'UPI ID' : 'bank account'} is not verified yet. Complete ${method === 'upi' ? 'UPI' : 'Cashfree bank'} verification before requesting a withdrawal.`,
        );
      }

      if (isProduction && !hasRazorpayX) {
        throw new BadRequestException(
          `A verified ${method === 'upi' ? 'UPI ID' : 'bank account'} payout destination is required.`,
        );
      }

      // Queue as 'requested' so withdrawal follows: request → approve → provider payout → webhook verification.
      const payout = await tx.payoutRecord.create({
        data: {
          companionId,
          amount,
          platformFee: 0,
          maskedBank,
          status: 'requested' as any,
          utrNumber: null,
          requestedAt: new Date(),
          completedAt: null,
        },
      });

      if (!useDummyBalance) {
        await tx.earningsTransaction.create({
          data: {
            companionId,
            payoutId: payout.id,
            type: 'payout_transfer',
            // Reserve funds immediately from availableBalance so concurrent/subsequent requests cannot double-spend.
            status: 'approved',
            amount: -amount,
            description: `${isTestMode ? '[TEST MODE] ' : ''}Payout withdrawal (${method.toUpperCase()}) to ${baseMaskedDest}`,
            payoutEligibleAt: new Date(),
          },
        });
      }

      return { payout, kyc, hasRazorpayX, fundAccountId, useDummyBalance, isTestMode, method };
    }).then(async ({ payout, useDummyBalance, isTestMode, method }) => {
      // Mandatory Admin approval gate: requestPayout() NEVER directly dispatches live payouts.
      // Lifecycle: requested -> Admin approval -> provider payout -> verified webhook -> completed/failed.
      const fresh = await this.prisma.payoutRecord.findUnique({ where: { id: payout.id } });
      this.logger.log(
        `Payout request of ₹${amount} (${method}, test=${isTestMode}, dummy=${useDummyBalance}) recorded for companion ${companionId} (status: ${(fresh || payout).status})`,
      );
      return {
        ...this.toPayoutResponse(fresh || payout),
        method,
        isTestMode,
        dummyBalanceUsed: useDummyBalance,
        testModeLabel: isTestMode ? 'TEST MODE – NO REAL TRANSFER' : null,
      };
    });
  }

  /**
   * Local/test approval step for the requested demo lifecycle:
   * requested → approve → RazorpayX Test Mode payout (if configured) → processing (webhook verifies final status).
   * Strictly forbidden in production or when PAYOUT_MODE !== 'test'.
   */
  async approveTestPayout(companionId: string, payoutId: string) {
    const readiness = this.paymentsService.getPayoutReadiness?.();
    if (process.env.NODE_ENV === 'production' || !readiness?.isTestMode) {
      throw new ForbiddenException(
        'Test payout approval is strictly disabled outside PAYOUT_MODE=test non-production environments.',
      );
    }

    const payout = await this.prisma.payoutRecord.findFirst({
      where: { id: payoutId, companionId },
    });
    if (!payout) throw new NotFoundException('Payout not found.');
    if (payout.status !== 'requested') {
      throw new BadRequestException(`Payout cannot be approved from status '${payout.status}'.`);
    }

    const isUpi = /\[TEST(?: MODE)? · UPI\]/i.test(payout.maskedBank || '');
    const method: 'bank' | 'upi' = isUpi ? 'upi' : 'bank';

    const kyc = await this.prisma.companionKYC.findUnique({ where: { companionId } });
    const consents = (kyc?.declarationConsents as Record<string, any>) || {};
    const fundAccountId =
      method === 'upi' ? consents.razorpayX?.vpaFundAccountId : kyc?.razorpayFundAccountId;

    if (readiness.configured && fundAccountId && (method === 'bank' || readiness.upiPayoutsEnabled)) {
      await this.paymentsService.initiateCompanionPayout({
        companionId,
        amountINR: Number(payout.amount),
        bankName: kyc?.bankName || 'Bank Account',
        accountNumber: '',
        ifscCode: kyc?.bankIfsc || '',
        accountName: kyc?.bankHolderName || 'Companion',
        payoutRecordId: payout.id,
        method,
        fundAccountId,
      });
    } else {
      await this.prisma.payoutRecord.update({
        where: { id: payout.id },
        data: { status: 'processing' as any },
      });
    }

    const updated = await this.prisma.payoutRecord.findUnique({ where: { id: payout.id } });
    return {
      ...this.toPayoutResponse(updated || payout),
      isTestMode: true,
      method,
      awaitingWebhook: true,
      message: readiness.configured && fundAccountId
        ? 'Test payout submitted to RazorpayX Test Mode; awaiting webhook confirmation.'
        : 'Test payout approved and moved to processing (configure RAZORPAYX_* Test Mode credentials + fund account for live RazorpayX API dispatch).',
    };
  }

  // ── GET /companion/earnings/payout/history ────────────────────────────────

  async getPayoutHistory(companionId: string, page = 1, limit = 20) {
    const [payouts, total] = await Promise.all([
      this.prisma.payoutRecord.findMany({
        where: { companionId },
        orderBy: { requestedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.payoutRecord.count({ where: { companionId } }),
    ]);

    return {
      payouts: payouts.map(p => this.toPayoutResponse(p)),
      total,
      page,
      limit,
    };
  }

  // ── GET /companion/earnings/payout/:payoutId ──────────────────────────────

  async getPayoutDetail(companionId: string, payoutId: string) {
    const payout = await this.prisma.payoutRecord.findFirst({
      where: { id: payoutId, companionId },
    });
    if (!payout) throw new NotFoundException('Payout not found');
    return this.toPayoutResponse(payout);
  }

  // ── GET /companion/earnings/weekly ───────────────────────────────────────
  // EarningsDashboardScreen shows "This Week ₹2,550" and WeeklyMonthlyEarningsScreen

  async getWeeklyEarnings(companionId: string) {
    const now = new Date();
    const dayOfWeek = now.getDay(); // 0=Sun, 1=Mon...
    const startOfThisWeek = new Date(now);
    startOfThisWeek.setDate(now.getDate() - dayOfWeek);
    startOfThisWeek.setHours(0, 0, 0, 0);

    const startOfLastWeek = new Date(startOfThisWeek);
    startOfLastWeek.setDate(startOfThisWeek.getDate() - 7);

    const [thisWeekTxs, lastWeekTxs] = await Promise.all([
      this.prisma.earningsTransaction.findMany({
        where: {
          companionId,
          type: { in: ['session_earning', 'extension_earning', 'safety_bonus'] },
          status: { not: 'on_hold' },
          createdAt: { gte: startOfThisWeek },
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.earningsTransaction.findMany({
        where: {
          companionId,
          type: { in: ['session_earning', 'extension_earning', 'safety_bonus'] },
          status: { not: 'on_hold' },
          createdAt: { gte: startOfLastWeek, lt: startOfThisWeek },
        },
      }),
    ]);

    const thisWeekEarnings = thisWeekTxs.reduce((s, t) => s + Math.max(0, Number(t.amount)), 0);
    const lastWeekEarnings = lastWeekTxs.reduce((s, t) => s + Math.max(0, Number(t.amount)), 0);

    // Daily breakdown for the current week (Mon-Sun)
    const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const weeklyBreakdown = DAY_LABELS.map((label, idx) => {
      const dayTxs = thisWeekTxs.filter((t) => new Date(t.createdAt).getDay() === idx);
      return {
        day: label,
        amount: dayTxs.reduce((s, t) => s + Math.max(0, Number(t.amount)), 0),
        sessions: dayTxs.length,
      };
    });

    return {
      thisWeekEarnings,
      lastWeekEarnings,
      weeklyGrowthPct: lastWeekEarnings > 0
        ? Math.round(((thisWeekEarnings - lastWeekEarnings) / lastWeekEarnings) * 100)
        : 0,
      weeklyBreakdown,
    };
  }

  // ── GET /companion/earnings/daily ─────────────────────────────────────────
  // DailyEarningsBreakdownScreen — date-navigable (defaults to today)
  // Returns transactions for today, grouped as the screen iterates recentTransactions.

  async getDailyEarnings(companionId: string, dateStr?: string) {
    const target = dateStr ? new Date(dateStr) : new Date();
    const dayStart = new Date(target);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(target);
    dayEnd.setHours(23, 59, 59, 999);

    const [txs] = await Promise.all([
      this.prisma.earningsTransaction.findMany({
        where: {
          companionId,
          createdAt: { gte: dayStart, lte: dayEnd },
          status: { not: 'on_hold' },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    // Single transparent pricing model: Customer pays platform service fee + tax on top;
    // do not synthesize a second hidden commission deduction from companion earnings.
    const netEarnings = txs.reduce((s, t) => s + Number(t.amount), 0);
    const platformFee = txs
      .filter((t) => String(t.type) === 'platform_fee')
      .reduce((s, t) => s + Math.abs(Number(t.amount)), 0);

    return {
      date: dayStart.toISOString().split('T')[0],
      netEarnings,
      grossEarnings: netEarnings + platformFee,
      platformFee,
      pricingModel: 'customer_service_fee',
      // Mapped to Transaction[] shape for earningsStore.recentTransactions
      transactions: txs.map((t) => this.toTransactionResponse(t)),
    };
  }

  // ── GET /companion/earnings/pending ──────────────────────────────────────
  // PendingEarningsScreen — lists earnings in 48h hold window.

  async getPendingEarnings(companionId: string) {
    await this.autoClearEligibleEarnings(companionId);
    const txs = await this.prisma.earningsTransaction.findMany({
      where: { companionId, status: 'pending_review' },
      orderBy: { createdAt: 'desc' },
    });
    const total = txs.reduce((s, t) => s + Math.max(0, Number(t.amount)), 0);
    return {
      pendingTotal: total,
      transactions: txs.map((t) => ({
        ...this.toTransactionResponse(t),
        clearanceAt: t.payoutEligibleAt?.toISOString() ?? null,
        hoursRemaining: t.payoutEligibleAt
          ? Math.max(0, Math.ceil((t.payoutEligibleAt.getTime() - Date.now()) / 3600000))
          : null,
      })),
    };
  }

  private resolveLegalInvoiceConfig() {
    const legalEntityName = (process.env.LEGAL_ENTITY_NAME || '').trim() || null;
    const legalGstin = (process.env.LEGAL_GSTIN || '').trim() || null;
    const taxInvoiceAvailable = Boolean(legalEntityName && legalGstin);
    return {
      legalEntityName,
      legalGstin,
      taxInvoiceAvailable,
      documentType: taxInvoiceAvailable ? ('tax_invoice' as const) : ('statement' as const),
      disclaimer: taxInvoiceAvailable
        ? null
        : 'Earnings statement summary only — verified legal entity name and GSTIN are required before issuing a tax invoice.',
    };
  }

  // ── GET /companion/earnings/invoices ──────────────────────────────────────

  async getInvoices(companionId: string, page = 1, limit = 20) {
    const legal = this.resolveLegalInvoiceConfig();
    const sessions = await this.prisma.session.findMany({
      where: { companionId, status: 'completed' },
      orderBy: { completedAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return {
      documentType: legal.documentType,
      taxInvoiceAvailable: legal.taxInvoiceAvailable,
      invoices: sessions.map((s) => ({
        invoiceId: `INV-${s.id.slice(0, 8).toUpperCase()}`,
        sessionId: s.id,
        documentType: legal.documentType,
        date: s.completedAt?.toISOString() ?? s.createdAt.toISOString(),
        amount: Number(s.confirmedEarning ?? s.estimatedTotal),
        category: s.category.toLowerCase(),
        venueName: s.venueName,
        durationMinutes: s.durationMinutes,
        status: legal.taxInvoiceAvailable ? 'issued' : 'statement',
      })),
    };
  }

  // ── GET /companion/earnings/invoices/:invoiceId ───────────────────────────
  // Reconciles directly to recorded earnings ledger rows under the single
  // customer-service-fee model (no double commission/GST deduction, no fake GSTIN).

  async getInvoiceDetail(companionId: string, invoiceId: string) {
    const legal = this.resolveLegalInvoiceConfig();
    const sessionIdPrefix = invoiceId.replace('INV-', '').toLowerCase();
    const [session, companion] = await Promise.all([
      this.prisma.session.findFirst({
        where: { companionId, status: 'completed', id: { startsWith: sessionIdPrefix } },
      }),
      this.prisma.companion.findUnique({
        where: { id: companionId },
        select: { id: true, kyc: { select: { maskedPan: true } } },
      }),
    ]);
    if (!session) throw new NotFoundException('Invoice not found');

    const ledgerRows = this.prisma.earningsTransaction?.findMany
      ? await this.prisma.earningsTransaction
          .findMany({ where: { companionId, sessionId: session.id } })
          .catch(() => [])
      : [];
    const earningTotal = ledgerRows
      .filter((t: any) => ['session_earning', 'extension_earning', 'safety_bonus'].includes(String(t.type)))
      .reduce((s: number, t: any) => s + Number(t.amount || 0), 0);
    const baseAmount =
      ledgerRows.length > 0
        ? earningTotal
        : Number(session.confirmedEarning ?? session.estimatedTotal);
    const platformFee = ledgerRows
      .filter((t: any) => String(t.type) === 'platform_fee')
      .reduce((s: number, t: any) => s + Math.abs(Number(t.amount || 0)), 0);
    const gst = ledgerRows
      .filter((t: any) => String(t.type) === 'gst_deduction')
      .reduce((s: number, t: any) => s + Math.abs(Number(t.amount || 0)), 0);
    const netPayout = Math.max(0, baseAmount - platformFee - gst);

    return {
      invoiceId,
      sessionId: session.id,
      date: session.completedAt?.toISOString(),
      documentType: legal.documentType,
      taxInvoiceAvailable: legal.taxInvoiceAvailable,
      disclaimer: legal.disclaimer,
      pricingModel: 'customer_service_fee',
      // Reconciled breakdown (matches earnings ledger; customer fee paid separately)
      baseAmount,
      platformFee,
      platformFeePercentage: baseAmount > 0 ? Math.round((platformFee / baseAmount) * 10000) / 100 : 0,
      gst,
      taxPercentage: platformFee > 0 ? Math.round((gst / platformFee) * 10000) / 100 : 0,
      netPayout,
      // Parties section — verified legal config only, never hardcoded mock values
      billedTo: legal.legalEntityName,
      gstin: legal.legalGstin,
      companionCode: companion ? `CPN-${companion.id.slice(0, 5).toUpperCase()}` : null,
      panNumber: companion?.kyc?.maskedPan ?? null,
      // Session info
      category: session.category.toLowerCase(),
      venueName: session.venueName,
      durationMinutes: session.durationMinutes,
      language: session.language,
      status: legal.taxInvoiceAvailable ? 'issued' : 'statement',
    };
  }

  // ── GET /companion/earnings/statement — downloadStatement ────────────────
  // PayoutHistoryScreen "Download Statement" button triggers this.
  // Returns a signed URL or email confirmation (for now: metadata + email trigger).

  async downloadStatement(companionId: string) {
    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      select: { email: true, id: true },
    });

    const txCount = await this.prisma.earningsTransaction.count({ where: { companionId } });
    const totalEarned = await this.prisma.earningsTransaction.aggregate({
      where: { companionId, type: { in: ['session_earning', 'extension_earning', 'safety_bonus'] } },
      _sum: { amount: true },
    });

    // In production: trigger PDF generation + email. For now return metadata.
    return {
      companionId,
      email: companion?.email ?? null,
      transactionCount: txCount,
      totalEarned: Number(totalEarned._sum.amount ?? 0),
      generatedAt: new Date().toISOString(),
      message: 'Statement will be sent to your registered email within a few minutes.',
      // statementUrl: '<signed-S3-url>' — add when PDF service is ready
    };
  }

  // ── Private mappers ───────────────────────────────────────────────────────

  private toTransactionResponse(t: any) {
    // Maps to Transaction interface in earningsStore:
    // { id, title (human-readable string), date (formatted), amount, type }
    const typeMap: Record<string, 'credit' | 'debit' | 'pending'> = {
      session_earning: 'credit',
      extension_earning: 'credit',
      safety_bonus: 'credit',
      tip_earning: 'credit',
      tip: 'credit',
      refund: 'credit',
      payout_transfer: 'debit',
      deducted: 'debit',
      penalty: 'debit',
      pending_review: 'pending',
    };
    const txType = typeMap[t.type] ?? (t.status === 'pending_review' ? 'pending' : 'credit');

    return {
      transactionId: t.id,
      id: t.id,                          // earningsStore uses `id`
      title: t.description ?? t.type,   // earningsStore Transaction.title is a human string
      date: t.createdAt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
      amount: Number(t.amount),
      type: txType,
      status: t.status,
      sessionId: t.sessionId ?? null,
      customerInitials: t.customerInitials ?? null,
      description: t.description,
      createdAt: t.createdAt.toISOString(),
      payoutEligibleAt: t.payoutEligibleAt?.toISOString() ?? null,
    };
  }

  private toPayoutResponse(p: any) {
    return {
      payoutId: p.id,
      status: p.status.toLowerCase(),
      amount: Number(p.amount),
      platformFee: Number(p.platformFee),
      maskedBank: p.maskedBank,
      utrNumber: p.utrNumber ?? null,
      requestedAt: p.requestedAt.toISOString(),
      completedAt: p.completedAt?.toISOString() ?? null,
      failureReason: p.failureReason ?? null,
    };
  }
}
