import {
  Controller,
  Get,
  Put,
  Post,
  Delete,
  Param,
  Body,
  Headers,
  UseGuards,
  HttpCode,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { AccountService } from './account.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentCompanion } from '../../common/decorators/current-companion.decorator';
import { JwtPayload } from '../auth/strategies/jwt.strategy';
import {
  verifyScopedAppealToken,
  verifySignedBearerSub,
} from '../../common/utils/appeal-token.util';

@ApiTags('Account & Settings')
@ApiBearerAuth('companion-jwt')
@Controller('companion/account')
export class AccountController {
  constructor(private readonly accountService: AccountService) {}

  private resolveCallerId(
    authorization?: string,
    appealTokenHeader?: string,
    bodyAppealToken?: string,
  ): string {
    const appeal = verifyScopedAppealToken(bodyAppealToken || appealTokenHeader);
    if (appeal?.userId) return appeal.userId;
    const jwtSub = verifySignedBearerSub(authorization);
    if (jwtSub) return jwtSub;
    throw new UnauthorizedException('Valid authentication or appeal token is required.');
  }

  /** GET /companion/account/settings — Endpoints.ACCOUNT.SETTINGS */
  @UseGuards(JwtAuthGuard)
  @Get('settings')
  @ApiOperation({ summary: 'Get full account settings and preferences' })
  getSettings(@CurrentCompanion() c: JwtPayload) {
    return this.accountService.getAccountSettings(c.sub);
  }

  /** GET /companion/account/status */
  @Get('status')
  @ApiOperation({ summary: 'Get authenticated companion moderation/review/violation status' })
  getAccountStatus(
    @Headers('authorization') authorization?: string,
    @Headers('x-appeal-token') appealToken?: string,
  ) {
    const companionId = this.resolveCallerId(authorization, appealToken);
    return this.accountService.getAccountStatus(companionId);
  }

  /** POST /companion/account/policy-violation/acknowledge */
  @Post('policy-violation/acknowledge')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Acknowledge an assigned policy violation notice' })
  acknowledgePolicyViolation(
    @Body() dto: { violationId: string },
    @Headers('authorization') authorization?: string,
    @Headers('x-appeal-token') appealToken?: string,
  ) {
    const companionId = this.resolveCallerId(authorization, appealToken);
    return this.accountService.acknowledgePolicyViolation(companionId, dto?.violationId);
  }

  /** PUT /companion/account/notification-preferences — Endpoints.ACCOUNT.NOTIFICATION_PREFS */
  @UseGuards(JwtAuthGuard)
  @Put('notification-preferences')
  @ApiOperation({ summary: 'Update push/email notification preferences' })
  updateNotificationPrefs(@CurrentCompanion() c: JwtPayload, @Body() dto: any) {
    return this.accountService.updateNotificationPrefs(c.sub, dto.prefs || dto);
  }

  /** PUT /companion/account/privacy — Endpoints.ACCOUNT.PRIVACY_CONTROLS */
  @UseGuards(JwtAuthGuard)
  @Put('privacy')
  @ApiOperation({ summary: 'Update privacy controls' })
  updatePrivacy(@CurrentCompanion() c: JwtPayload, @Body() dto: { visibility: string; dataSharing: boolean }) {
    return this.accountService.updatePrivacy(c.sub, dto);
  }

  /** PUT /companion/account/language — Endpoints.ACCOUNT.LANGUAGE */
  @UseGuards(JwtAuthGuard)
  @Put('language')
  @ApiOperation({ summary: 'Update app language setting' })
  updateLanguage(@CurrentCompanion() c: JwtPayload, @Body() dto: { language: string }) {
    return this.accountService.updateLanguage(c.sub, dto);
  }

  /** GET /companion/account/sessions */
  @UseGuards(JwtAuthGuard)
  @Get('sessions')
  @ApiOperation({ summary: 'Get active logged-in companion device sessions' })
  getActiveSessions(@CurrentCompanion() c: JwtPayload) {
    return this.accountService.getActiveSessions(c.sub, c.sid);
  }

  /** DELETE /companion/account/sessions/:id */
  @UseGuards(JwtAuthGuard)
  @Delete('sessions/:id')
  @ApiOperation({ summary: 'Revoke a companion device session (use "others" for all other devices)' })
  revokeSession(@CurrentCompanion() c: JwtPayload, @Param('id') id: string) {
    return this.accountService.revokeSession(c.sub, id, c.sid);
  }

  /** POST /companion/account/deactivate — Endpoints.ACCOUNT.DEACTIVATE */
  @UseGuards(JwtAuthGuard)
  @Post('deactivate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Temporarily deactivate account' })
  deactivateAccount(@CurrentCompanion() c: JwtPayload, @Body() dto: { reason?: string }) {
    return this.accountService.deactivateAccount(c.sub, dto);
  }

  /** POST /companion/account/reactivate — Endpoints.ACCOUNT.REACTIVATE */
  @Post('reactivate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Submit reactivation / appeal request for Admin review' })
  reactivateAccount(
    @Body() dto: { reason?: string; details?: string; appealToken?: string },
    @Headers('authorization') authorization?: string,
    @Headers('x-appeal-token') appealToken?: string,
  ) {
    const companionId = this.resolveCallerId(authorization, appealToken, dto?.appealToken);
    return this.accountService.reactivateAccount(companionId, dto);
  }

  /** DELETE /companion/account/delete — Endpoints.ACCOUNT.DELETE */
  @UseGuards(JwtAuthGuard)
  @Delete('delete')
  @ApiOperation({ summary: 'Permanently delete account' })
  deleteAccount(@CurrentCompanion() c: JwtPayload, @Body() dto: { reason?: string; confirmation: boolean }) {
    return this.accountService.deleteAccount(c.sub, dto);
  }

  /** GET /companion/account/data-export — Endpoints.ACCOUNT.DATA_EXPORT */
  @UseGuards(JwtAuthGuard)
  @Get('data-export')
  @ApiOperation({ summary: 'Get companion account data export' })
  getExportData(@CurrentCompanion() c: JwtPayload) {
    return this.accountService.exportData(c.sub);
  }

  /** POST /companion/account/data-export */
  @UseGuards(JwtAuthGuard)
  @Post('data-export')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request data export archive' })
  postExportData(@CurrentCompanion() c: JwtPayload) {
    return this.accountService.exportData(c.sub);
  }
}
