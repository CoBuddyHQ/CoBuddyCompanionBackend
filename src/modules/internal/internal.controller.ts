import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  Body,
  Res,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags, ApiOperation, ApiResponse, ApiHeader } from '@nestjs/swagger';
import { InternalServiceGuard } from '../../common/guards/internal-service.guard';
import { InternalService } from './internal.service';
import { InternalCompanionQueryDto, CreateInternalReviewDto } from './dto/internal.dto';

@ApiTags('Internal - S2S Platform Bridge')
@Controller('internal')
@UseGuards(InternalServiceGuard)
export class InternalController {
  constructor(private readonly internalService: InternalService) {}

  @Get('companions')
  @ApiOperation({ summary: 'Internal discovery of active, verified, published companions' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  @ApiResponse({ status: 200, description: 'List of public-safe companion profiles' })
  @ApiResponse({ status: 401, description: 'Unauthorized S2S key' })
  async getCompanions(@Query() query: InternalCompanionQueryDto) {
    return this.internalService.getCompanions(query);
  }

  @Get('companions/:id')
  @ApiOperation({ summary: 'Internal fetch of companion profile by ID' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  @ApiResponse({ status: 200, description: 'Public-safe companion profile' })
  @ApiResponse({ status: 404, description: 'Companion not found' })
  async getCompanionById(@Param('id') id: string) {
    return this.internalService.getCompanionById(id);
  }

  @Get('companions/:id/identity')
  @ApiOperation({ summary: 'Internal resolve of companion identity for Admin sessions/audit' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  @ApiResponse({ status: 200, description: 'Safe minimal identity record' })
  async getCompanionIdentity(@Param('id') id: string) {
    return this.internalService.getCompanionIdentity(id);
  }

  @Get('companions/:id/review-evidence')
  @ApiOperation({ summary: 'Internal S2S complete live review evidence bundle for Admin KYC/profile review' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async getCompanionReviewEvidence(@Param('id') id: string) {
    return this.internalService.getCompanionReviewEvidence(id);
  }

  @Get('companions/:id/private-media/:fileId')
  @ApiOperation({ summary: 'Internal S2S stream of private companion KYC media (no-store, Admin proxy only)' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async streamCompanionPrivateMedia(
    @Param('id') id: string,
    @Param('fileId') fileId: string,
    @Res() res: Response,
  ) {
    return this.internalService.streamCompanionPrivateMedia(id, fileId, res);
  }

  @Get('companions/:id/availability')
  @ApiOperation({ summary: 'Internal fetch of companion bookable slots and schedule restrictions' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  @ApiResponse({ status: 200, description: 'Bookable day windows and slots for the companion' })
  @ApiResponse({ status: 404, description: 'Companion not found' })
  async getCompanionAvailability(
    @Param('id') id: string,
    @Query('startDate') startDate?: string,
    @Query('days') days?: string,
    @Query('durationHours') durationHours?: string,
    @Query('bookingMode') bookingMode?: string,
  ) {
    return this.internalService.getCompanionAvailability(id, {
      startDate,
      days: days ? Number(days) : undefined,
      durationHours: durationHours ? Number(durationHours) : undefined,
      ...(bookingMode === 'scheduled' || bookingMode === 'book_now' ? { bookingMode } : {}),
    });
  }

  @Post('companions/:id/reviews')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Internal creation and sync of customer review for a companion' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async createReview(
    @Param('id') companionId: string,
    @Body() dto: CreateInternalReviewDto,
  ) {
    return this.internalService.createInternalReview(companionId, dto);
  }

  @Post('sessions/:bookingId/complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S completion of a session by booking ID' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async completeSession(
    @Param('bookingId') bookingId: string,
    @Body() body?: { tip?: number; notes?: string },
  ) {
    return this.internalService.completeSessionByBooking(bookingId, body);
  }

  @Post('sessions/:bookingId/extend')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Legacy unverified session extension endpoint (disabled)' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async extendSession(
    @Param('bookingId') bookingId: string,
    @Body() body: { extraMinutes: number },
  ) {
    return this.internalService.extendSessionByBooking(bookingId, body?.extraMinutes || 30);
  }

  @Post('sessions/:bookingId/extensions/notify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S notification of session extension request lifecycle event' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async notifySessionExtension(
    @Param('bookingId') bookingId: string,
    @Body() body: any,
  ) {
    return this.internalService.notifySessionExtension(bookingId, body);
  }

  @Post('sessions/:bookingId/extensions/apply-paid')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S apply verified paid session extension atomically & idempotently' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async applyPaidSessionExtension(
    @Param('bookingId') bookingId: string,
    @Body() body: any,
  ) {
    return this.internalService.applyPaidSessionExtension(bookingId, body);
  }

  @Post('sessions/:bookingId/tip')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S tip credit from Customer Backend for a session' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async creditTip(
    @Param('bookingId') bookingId: string,
    @Body() body: { amount: number },
  ) {
    return this.internalService.creditTipByBooking(bookingId, Number(body?.amount || 0));
  }

  @Post('companions/:id/verification-decision')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S verification decision from Admin' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async updateVerificationDecision(
    @Param('id') companionId: string,
    @Body() body: { status: 'approved' | 'rejected' | 'resubmit_required' | 'REQUEST_RESUBMISSION'; reason?: string },
  ) {
    return this.internalService.updateVerificationDecision(companionId, body);
  }

  @Post('companions/:id/ban')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S ban/unban companion from Admin' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async updateBanStatus(
    @Param('id') companionId: string,
    @Body() body: { isBanned: boolean; reason?: string },
  ) {
    return this.internalService.updateBanStatus(companionId, body);
  }

  @Post('tickets/:id/messages')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S message from Admin for companion support ticket' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async addTicketMessage(
    @Param('id') ticketId: string,
    @Body() body: { message: string; senderType?: string; senderName?: string },
  ) {
    return this.internalService.addSupportTicketMessage(ticketId, body);
  }

  @Post('tickets/:id/status')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S status update from Admin for companion support ticket' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async updateTicketStatus(
    @Param('id') ticketId: string,
    @Body() body: { status: string; resolutionNote?: string },
  ) {
    return this.internalService.updateSupportTicketStatus(ticketId, body.status, body.resolutionNote);
  }

  @Post('chat/relay')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S chat message relay from Customer Backend' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async handleChatRelay(
    @Body() body: { bookingId: string; conversationId: string; message: any },
  ) {
    return this.internalService.handleChatRelay(body);
  }

  @Post('chat/event')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S chat lifecycle event relay (delivered/read/edited/deleted)' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async handleChatEvent(
    @Body()
    body: {
      companionId?: string;
      bookingId?: string;
      conversationId?: string;
      event: string;
      payload: any;
    },
  ) {
    return this.internalService.handleChatEvent(body);
  }

  @Post('calls/relay')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal S2S voice call signal relay from Customer Backend' })
  @ApiHeader({ name: 'X-Internal-Service-Key', required: true })
  async handleCallRelay(
    @Body()
    body: {
      companionId?: string;
      bookingId?: string;
      conversationId?: string;
      signal: any;
    },
  ) {
    return this.internalService.handleCallRelay(body);
  }
}
