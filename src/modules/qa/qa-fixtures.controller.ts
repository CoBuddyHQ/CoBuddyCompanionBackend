import { Controller, Get, Headers, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentCompanion } from '../../common/decorators/current-companion.decorator';
import { JwtPayload } from '../auth/strategies/jwt.strategy';
import {
  COMPANION_QA_FIXTURES,
  QA_FIXTURE_ENVIRONMENT,
  QA_FIXTURE_PROVIDER,
  QA_FIXTURE_STATUS,
  assertQaFixtureAllowed,
  hasValidQaHeader,
  isQaFixtureEnabled,
  isUserIdQaAllowlisted,
} from '../../common/utils/qa-fixture.util';

/**
 * Isolated QA-only fixture endpoints for Companion Backend.
 * - Hard-denied in production, shared Azure dev/staging, or without distinct QA_ISOLATED_DATABASE_URL.
 * - Zero writes to ordinary companionKYC, bankVerified, payoutRecord, or earningsTransaction tables
 *   (completely eliminates any read/write race with live provider verification).
 * - Returns TEST_SIMULATED provenance ONLY — never sets bankVerified=true, approves live KYC, or moves money.
 */
@ApiTags('QA Fixtures (Isolated QA Only)')
@ApiBearerAuth('companion-jwt')
@UseGuards(JwtAuthGuard)
@Controller('companion/qa')
export class QaFixturesController {
  @Get('status')
  @ApiOperation({ summary: 'Check whether isolated QA fixtures are enabled for the caller' })
  getStatus(@CurrentCompanion() c: JwtPayload, @Headers('x-qa-fixture-key') headerKey?: string) {
    const enabled = isQaFixtureEnabled();
    if (!enabled) {
      return { enabled: false, allowlisted: false, mode: 'disabled' as const };
    }
    const allowlisted = hasValidQaHeader(headerKey) && isUserIdQaAllowlisted(c.sub);
    return {
      enabled,
      allowlisted,
      mode: allowlisted ? QA_FIXTURE_ENVIRONMENT : 'disabled',
    };
  }

  @Post('simulate/bank')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Return isolated TEST_SIMULATED bank fixture (never writes companionKYC or bankVerified)' })
  simulateBank(@CurrentCompanion() c: JwtPayload, @Headers('x-qa-fixture-key') headerKey?: string) {
    assertQaFixtureAllowed(c.sub, headerKey);

    return {
      success: true,
      status: QA_FIXTURE_STATUS,
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isTestSimulated: true,
      persistedToLiveKyc: false,
      bankVerified: false,
      grantsLivePayout: false,
      recordedAt: new Date().toISOString(),
      fixture: COMPANION_QA_FIXTURES.bank,
      message: 'TEST_SIMULATED dummy bank fixture only. Live companion_kyc table untouched; real Cashfree verification is required for payouts.',
    };
  }

  @Post('simulate/upi')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Return isolated TEST_SIMULATED UPI fixture (never writes companionKYC or upiVerified)' })
  simulateUpi(@CurrentCompanion() c: JwtPayload, @Headers('x-qa-fixture-key') headerKey?: string) {
    assertQaFixtureAllowed(c.sub, headerKey);

    return {
      success: true,
      status: QA_FIXTURE_STATUS,
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isTestSimulated: true,
      persistedToLiveKyc: false,
      upiVerified: false,
      grantsLivePayout: false,
      recordedAt: new Date().toISOString(),
      fixture: COMPANION_QA_FIXTURES.upi,
      message: 'TEST_SIMULATED dummy UPI fixture only. Real Cashfree VPA verification is required for live payouts.',
    };
  }

  @Post('simulate/kyc')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Return isolated TEST_SIMULATED KYC fixture (never approves live KYC)' })
  simulateKyc(@CurrentCompanion() c: JwtPayload, @Headers('x-qa-fixture-key') headerKey?: string) {
    assertQaFixtureAllowed(c.sub, headerKey);

    return {
      success: true,
      status: QA_FIXTURE_STATUS,
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isTestSimulated: true,
      persistedToLiveKyc: false,
      kycVerified: false,
      grantsLiveAccess: false,
      recordedAt: new Date().toISOString(),
      fixture: COMPANION_QA_FIXTURES.kyc,
      message: 'TEST_SIMULATED KYC fixture only. Live KYC table untouched; real provider/Admin verification is required.',
    };
  }

  @Post('simulate/payout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Return isolated TEST_SIMULATED payout preview (never touches real ledger or transfers funds)' })
  simulatePayout(@CurrentCompanion() c: JwtPayload, @Headers('x-qa-fixture-key') headerKey?: string) {
    assertQaFixtureAllowed(c.sub, headerKey);

    return {
      success: true,
      status: QA_FIXTURE_STATUS,
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isTestSimulated: true,
      persistedToLiveLedger: false,
      realTransfer: false,
      grantsLivePayout: false,
      recordedAt: new Date().toISOString(),
      fixture: COMPANION_QA_FIXTURES.payout,
      message: 'TEST_SIMULATED payout preview only. Real earnings ledger untouched and zero funds moved.',
    };
  }
}
