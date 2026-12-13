import { Injectable, NotFoundException, Logger, BadRequestException, ServiceUnavailableException, Inject, forwardRef, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { InternalCompanionQueryDto } from './dto/internal.dto';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { SessionGateway } from '../sessions/session.gateway';
import { MasterDataService } from '../master-data/master-data.service';
import { recordPendingCompanionCallSignal } from '../sessions/call-ice.util';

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
      whereClause.OR = [
        { displayName: { contains: query.search, mode: 'insensitive' } },
        { tagline: { contains: query.search, mode: 'insensitive' } },
        { bio: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    if (query.minRating && Number(query.minRating) > 0) {
      whereClause.rating = { gte: Number(query.minRating) };
    }
    if (query.maxPrice && Number(query.maxPrice) > 0) {
      whereClause.hourlyRate = { lte: Number(query.maxPrice) };
    }
    if (query.isOnline === true || query.isOnline === 'true') {
      whereClause.OR = [{ isOnline: true }, { isAvailable: true }];
    }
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
        },
        skip,
        take: limit,
        orderBy: { rating: 'desc' },
      }),
      this.prisma.companion.count({ where: whereClause }),
    ]);

    this.logger.log(`Matched ${companions.length} published companions from ${total} eligible records.`);

    const sanitized = companions.map((c) => this.sanitizeCompanionPublic(c));

    return {
      companions: sanitized,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  // ── GET /api/v1/internal/companions/:id ─────────────────────────────────────
  async getCompanionById(id: string) {
    const companion = await this.prisma.companion.findFirst({
      where: {
        id,
        accountStatus: 'active',
        verificationStatus: 'approved',
        profileStatus: 'published',
      },
      include: {
        serviceAreas: true,
        categories: true,
        languages: true,
        galleryPhotos: { orderBy: { sortOrder: 'asc' } },
        weeklySchedules: true,
        customSlots: true,
        reviews: {
          where: { isPublic: true },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!companion) {
      throw new NotFoundException(`Companion with ID ${id} not found or not currently published`);
    }

    return this.sanitizeCompanionPublic(companion);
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
  private sanitizeCompanionPublic(c: any) {
    const hourlyRate = c.hourlyRate === null || c.hourlyRate === undefined ? null : Number(c.hourlyRate);

    const availabilitySlots = (c.weeklySchedules || []).map((ws: any) => ({
      day: ws.day,
      active: ws.active,
      times: ws.times,
    }));

    const rawReviews = c.reviews || [];
    const reviewAvg = Number(c.rating) || 5.0;
    const reviewCount = c.totalReviews || rawReviews.length;

    const formattedReviews = {
      average: reviewAvg > 0 ? reviewAvg : 5.0,
      count: reviewCount,
      categories: {
        punctuality: 5.0,
        communication: 5.0,
        behavior: 4.9,
      },
      items: rawReviews.map((r: any) => ({
        id: r.id,
        author: r.customerInitials || 'Customer',
        date: r.sessionDate ? new Date(r.sessionDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : 'Recent',
        activity: r.sessionCategory || 'Session',
        text: r.comment || '',
        rating: r.rating,
        highlights: r.highlights || [],
      })),
    };

    return {
      id: c.id,
      displayName: c.displayName,
      name: c.displayName,
      tagline: c.tagline,
      bio: c.bio,
      gender: c.gender,
      city: c.city,
      hourlyRate,
      sessionDuration: c.sessionDuration,
      rating: Number(c.rating),
      totalReviews: c.totalReviews,
      totalSessions: c.totalSessions,
      isAvailable: c.isAvailable,
      isOnline: Boolean(c.isOnline || c.isAvailable),
      photoUrl: c.photoUrl || null,
      serviceAreas: (c.serviceAreas || []).map((sa: any) => ({
        id: sa.id,
        area: sa.area,
        city: sa.city,
      })),
      categories: (c.categories || []).map((cat: any) => cat.category),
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

    const confirmed = Number(session.estimatedTotal);
    const updated = await this.prisma.session.update({
      where: { id: session.id },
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
          payoutEligibleAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24h hold — clears within 24 hours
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

  // ── S2S: EXTEND SESSION BY BOOKING ID ────────────────────────────────────────
  async extendSessionByBooking(bookingId: string, extraMinutes: number) {
    if (!Number.isInteger(extraMinutes) || extraMinutes < 30 || extraMinutes > 180) {
      throw new BadRequestException('Extension must be 30–180 minutes');
    }
    const allowSimulated =
      process.env.ALLOW_SIMULATED_PAYMENTS === 'true' &&
      process.env.NODE_ENV !== 'production';
    if (!allowSimulated) {
      throw new ServiceUnavailableException(
        'Internal session extension is disabled until customer approval and verified payment are available. No session or earnings state was changed.',
      );
    }

    const session = await this.prisma.session.findFirst({
      where: {
        OR: [{ requestId: bookingId }, { id: bookingId }],
      },
    });
    if (!session) {
      throw new NotFoundException(`Session for booking ${bookingId} not found`);
    }
    if (!['checked_in', 'active', 'extending'].includes(session.status)) {
      throw new BadRequestException('Only an active session can be extended.');
    }

    const currentDuration = Math.max(30, session.durationMinutes || 60);
    const currentEstimated = Number(session.estimatedTotal || 0);
    const extraEarning = Math.max(0, Math.round((currentEstimated / currentDuration) * extraMinutes));
    const baseEnd = session.scheduledEnd ? new Date(session.scheduledEnd) : new Date();
    const nextEnd = new Date(baseEnd.getTime() + extraMinutes * 60 * 1000);

    const updated = await this.prisma.session.update({
      where: { id: session.id },
      data: {
        durationMinutes: currentDuration + extraMinutes,
        scheduledEnd: nextEnd,
        estimatedTotal: currentEstimated + extraEarning,
      },
    });

    await this.prisma.notification.create({
      data: {
        companionId: session.companionId,
        type: 'session' as any,
        title: `Session Extended +${extraMinutes} min`,
        body: `Customer extended the session by ${extraMinutes} minutes (+₹${extraEarning} estimated earning).`,
        isRead: false,
      },
    }).catch(() => {});

    try {
      this.notificationsGateway?.emitSessionUpdated(session.companionId, {
        sessionId: session.id,
        status: updated.status,
      });
    } catch {}

    return { success: true, session: updated, extraEarning };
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

  // ── S2S: Admin Verification Decision (Approve / Reject) ──
  async updateVerificationDecision(companionId: string, payload: { status: 'approved' | 'rejected'; reason?: string }) {
    const companion = await this.prisma.companion.findUnique({ where: { id: companionId } });
    if (!companion) throw new NotFoundException('Companion not found');

    const isApproved = payload.status === 'approved';
    const updated = await this.prisma.companion.update({
      where: { id: companionId },
      data: {
        verificationStatus: isApproved ? 'approved' : 'rejected',
        profileStatus: isApproved ? 'published' : 'draft',
      },
    });

    // Also update companionKYC status if exists
    await this.prisma.companionKYC.updateMany({
      where: { companionId },
      data: {
        rejectionReason: isApproved ? null : (payload.reason || 'Verification rejected by administrator'),
        rejectedAt: isApproved ? null : new Date(),
      },
    }).catch(() => {});

    // Notify companion
    const notif = await this.prisma.notification.create({
      data: {
        companionId,
        type: 'system',
        title: isApproved ? 'Profile Verified & Published! 🎉' : 'Verification Update',
        body: isApproved
          ? 'Congratulations! Your profile has been approved and is now live for bookings.'
          : `Your verification submission was not approved: ${payload.reason || 'Please check requirements and re-apply.'}`,
        isRead: false,
      },
    }).catch(() => null);

    if (notif) {
      try {
        this.notificationsGateway?.emitNotification(companionId, notif);
      } catch {}
    }

    this.logger.log(`[S2S Admin] Verification decision for companion ${companionId}: ${payload.status}`);
    return { success: true, companion: updated };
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
        ...(payload.isBanned ? {} : { deletedAt: null }),
      },
    });

    if (payload.isBanned) {
      // Immediately revoke all active refresh tokens to force logout
      await this.prisma.refreshToken.updateMany({
        where: { companionId: targetId, isRevoked: false },
        data: { isRevoked: true },
      }).catch(() => {});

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

  // ── S2S: Inbound Chat Message Relay from Customer Backend ──
  async handleChatRelay(body: { bookingId: string; conversationId: string; message: any }) {
    if (!body?.bookingId) {
      throw new BadRequestException('bookingId is required for chat relay');
    }
    const session = await this.prisma.session.findFirst({
      where: {
        OR: [{ requestId: body.bookingId }, { id: body.bookingId }],
      },
      select: { id: true, companionId: true },
    });

    if (session && this.sessionGateway) {
      this.sessionGateway.emitToSession(session.id, 'receive_message', {
        id: body.message.id,
        clientMessageId: body.message.clientMessageId,
        conversationId: body.conversationId,
        senderId: body.message.senderId,
        senderType: body.message.senderType,
        senderName: body.message.senderName,
        text: body.message.text,
        attachmentUrl: body.message.attachmentUrl,
        attachmentType: body.message.attachmentType,
        timestamp: body.message.createdAt || new Date().toISOString(),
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

  // ── S2S: Inbound Voice Call Signal Relay from Customer Backend ──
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
      sessionId: session?.id || body.signal.sessionId || body.bookingId,
      fromName: body.signal.fromName || session?.customerInitials || 'Customer',
    };

    recordPendingCompanionCallSignal(companionId, enrichedSignal);
    this.notificationsGateway?.emitCallSignal?.(companionId, enrichedSignal);
    if (session?.id && this.sessionGateway) {
      this.sessionGateway.emitToSession(session.id, 'call_signal', enrichedSignal);
    }
    return { delivered: true, companionId, sessionId: session?.id, event: enrichedSignal.event };
  }
}
