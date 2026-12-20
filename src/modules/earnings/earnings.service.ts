import { Injectable, NotFoundException, BadRequestException, Logger, ServiceUnavailableException, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { MasterDataService } from '../master-data/master-data.service';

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
   * has passed, or whose session was completed more than 24 hours ago.
   */
  async autoClearEligibleEarnings(companionId?: string): Promise<number> {
    const now = new Date();
    const where: any = {
      status: 'pending_review',
      type: { not: 'payout_transfer' },
      OR: [
        { payoutEligibleAt: { lte: now } },
        { createdAt: { lte: new Date(now.getTime() - 24 * 60 * 60 * 1000) } },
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

  // ── POST /companion/earnings/payout/request ───────────────────────────────
  // Called by PayoutReviewScreen (CPN-106) → handleConfirm() → navigates to PAYOUT_SUCCESS
  // Frontend passes: { amount } only.
  // Backend derives maskedBank from companion's KYC-verified bank account.

  async requestPayout(companionId: string, amount: number) {
    if (!amount || amount <= 0) {
      throw new BadRequestException('Requested payout amount must be greater than zero.');
    }

    // Check before clearing earnings, creating a record or reserving funds.
    if (process.env.NODE_ENV === 'production') {
      this.paymentsService.requirePayoutProvider();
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

    // Auto-clear eligible pending earnings before checking balance
    await this.autoClearEligibleEarnings(companionId);

    return this.prisma.$transaction(async (tx) => {
      // Serialize concurrent payout requests for the same companion to prevent double-spend.
      if (typeof (tx as any).$executeRaw === 'function') {
        await (tx as any).$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payout:${companionId}`}))`;
      }
      const eligibleTxs = await tx.earningsTransaction.findMany({
        where: { companionId, status: { in: ['payout_eligible', 'approved'] } },
      });
      const availableBalance = eligibleTxs.reduce((sum, t) => sum + Number(t.amount), 0);

      if (amount > availableBalance) {
        throw new BadRequestException(
          `Requested amount (₹${amount}) exceeds available withdrawal balance (₹${Math.max(0, availableBalance)}).`,
        );
      }

      const [companion, kyc] = await Promise.all([
        tx.companion.findUnique({ where: { id: companionId } }),
        tx.companionKYC.findUnique({ where: { companionId } }),
      ]);

      if (!companion) throw new NotFoundException('Companion not found.');

      const maskedBank = kyc?.maskedBankAccount?.trim() || 'Bank account on file';

      const hasRazorpayX = Boolean(
        process.env.RAZORPAY_KEY_ID &&
        process.env.RAZORPAY_KEY_SECRET &&
        process.env.RAZORPAY_ACCOUNT_NUMBER &&
        kyc?.razorpayFundAccountId &&
        kyc?.bankVerified,
      );

      const isProduction = process.env.NODE_ENV === 'production';
      if (isProduction && !hasRazorpayX) {
        throw new BadRequestException('A verified payout destination is required.');
      }
      // In production (or when RazorpayX is configured), payouts enter 'requested' queue until settled by gateway/webhook.
      // Only mock development environments without a gateway auto-complete payouts unless AUTO_COMPLETE_PAYOUTS=false.
      const initialStatus =
        isProduction || hasRazorpayX || process.env.AUTO_COMPLETE_PAYOUTS === 'false'
          ? 'requested'
          : 'completed';
      const utrNumber = initialStatus === 'completed'
        ? `UTR${Date.now()}${Math.floor(100 + Math.random() * 900)}`
        : null;
      const completedAt = initialStatus === 'completed' ? new Date() : null;

      const payout = await tx.payoutRecord.create({
        data: {
          companionId,
          amount,
          platformFee: 0,
          maskedBank,
          status: initialStatus as any,
          utrNumber,
          requestedAt: new Date(),
          completedAt,
        },
      });

      await tx.earningsTransaction.create({
        data: {
          companionId,
          payoutId: payout.id,
          type: 'payout_transfer',
          // Reserve funds immediately from availableBalance so concurrent/subsequent requests cannot double-spend.
          status: 'approved',
          amount: -amount,
          description: `Payout withdrawal to bank account ${maskedBank}`,
          payoutEligibleAt: new Date(),
        },
      });

      return { payout, kyc, hasRazorpayX };
    }).then(async ({ payout, kyc, hasRazorpayX }) => {
      if (hasRazorpayX && kyc?.razorpayFundAccountId) {
        try {
          await this.paymentsService.initiateCompanionPayout({
            companionId,
            amountINR: amount,
            bankName: kyc.bankName || 'Bank Account',
            accountNumber: '',
            ifscCode: kyc.bankIfsc || '',
            accountName: kyc.bankHolderName || 'Companion',
            payoutRecordId: payout.id,
          });
        } catch (err: any) {
          this.logger.warn(`Gateway payout dispatch deferred for ${payout.id}: ${err?.message || err}`);
        }
      }

      const fresh = await this.prisma.payoutRecord.findUnique({ where: { id: payout.id } });
      this.logger.log(
        `Payout request of ₹${amount} recorded for companion ${companionId} (status: ${(fresh || payout).status}, UTR: ${(fresh || payout).utrNumber || 'PENDING_TRANSFER'})`,
      );
      return this.toPayoutResponse(fresh || payout);
    });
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

    const [txs, bundle] = await Promise.all([
      this.prisma.earningsTransaction.findMany({
        where: {
          companionId,
          createdAt: { gte: dayStart, lte: dayEnd },
          status: { not: 'on_hold' },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.masterData?.getBundle?.().catch(() => null) ?? Promise.resolve(null),
    ]);

    const feePct = Number(
      bundle?.systemConfig?.commission?.platformFeePercentage ??
        bundle?.defaults?.platformFeePercent ??
        20,
    );
    const feeFraction = Number.isFinite(feePct) && feePct >= 0 ? feePct / 100 : 0.2;

    const netEarnings = txs.reduce((s, t) => s + Number(t.amount), 0);
    const platformFee = txs
      .filter((t) => t.type === 'session_earning')
      .reduce((s, t) => s + Math.round(Number(t.amount) * feeFraction), 0);

    return {
      date: dayStart.toISOString().split('T')[0],
      netEarnings,              // after platform fees
      grossEarnings: netEarnings + platformFee,
      platformFee,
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

  // ── GET /companion/earnings/invoices ──────────────────────────────────────
  // TaxInvoiceDetailsScreen fields:
  //   invoiceId, date, amount, companionCode (CPN-XXXXX), panNumber
  //   breakdown: { baseAmount, platformFee (20%), gst (18% on fee), netPayout }

  async getInvoices(companionId: string, page = 1, limit = 20) {
    const sessions = await this.prisma.session.findMany({
      where: { companionId, status: 'completed' },
      orderBy: { completedAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return {
      invoices: sessions.map((s) => ({
        invoiceId: `INV-${s.id.slice(0, 8).toUpperCase()}`,
        sessionId: s.id,
        date: s.completedAt?.toISOString() ?? s.createdAt.toISOString(),
        amount: Number(s.confirmedEarning ?? s.estimatedTotal),
        category: s.category.toLowerCase(),
        venueName: s.venueName,
        durationMinutes: s.durationMinutes,
        status: 'issued',
      })),
    };
  }

  // ── GET /companion/earnings/invoices/:invoiceId ───────────────────────────
  // TaxInvoiceDetailsScreen (CPN-111) data shape:
  //   baseAmount, platformFee (20%), gst (18% on platformFee), netPayout
  //   companionCode: CPN-XXXXX (from companion.id), panNumber (from companion KYC)

  async getInvoiceDetail(companionId: string, invoiceId: string) {
    const sessionIdPrefix = invoiceId.replace('INV-', '').toLowerCase();
    const [session, companion, bundle] = await Promise.all([
      this.prisma.session.findFirst({
        where: { companionId, status: 'completed', id: { startsWith: sessionIdPrefix } },
      }),
      this.prisma.companion.findUnique({
        where: { id: companionId },
        select: { id: true, kyc: { select: { maskedPan: true } } },
      }),
      this.masterData?.getBundle?.().catch(() => null) ?? Promise.resolve(null),
    ]);
    if (!session) throw new NotFoundException('Invoice not found');

    const feePct = Number(
      bundle?.systemConfig?.commission?.platformFeePercentage ??
        bundle?.defaults?.platformFeePercent ??
        20,
    );
    const taxPct = Number(bundle?.systemConfig?.commission?.taxPercentage ?? 18);
    const feeFraction = Number.isFinite(feePct) && feePct >= 0 ? feePct / 100 : 0.2;
    const taxFraction = Number.isFinite(taxPct) && taxPct >= 0 ? taxPct / 100 : 0.18;

    const baseAmount = Number(session.confirmedEarning ?? session.estimatedTotal);
    const platformFee = Math.round(baseAmount * feeFraction);
    const gst = Math.round(platformFee * taxFraction);
    const netPayout = baseAmount - platformFee - gst;

    return {
      invoiceId,
      sessionId: session.id,
      date: session.completedAt?.toISOString(),
      // Breakdown matching TaxInvoiceDetailsScreen LINE_ITEMS
      baseAmount,
      platformFee,
      platformFeePercentage: feePct,
      gst,
      taxPercentage: taxPct,
      netPayout,
      // Parties section
      billedTo: 'CoBuddy Technologies Pvt Ltd',
      gstin: '29AABCU9603R1ZX',
      companionCode: companion ? `CPN-${companion.id.slice(0, 5).toUpperCase()}` : null,
      panNumber: companion?.kyc?.maskedPan ?? null,
      // Session info
      category: session.category.toLowerCase(),
      venueName: session.venueName,
      durationMinutes: session.durationMinutes,
      language: session.language,
      status: 'paid',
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
