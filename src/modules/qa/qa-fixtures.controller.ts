import { Controller, Get, Headers, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentCompanion } from '../../common/decorators/current-companion.decorator';
import { JwtPayload } from '../auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import {
  COMPANION_QA_FIXTURES,
  QA_FIXTURE_ENVIRONMENT,
  QA_FIXTURE_PROVIDER,
  QA_FIXTURE_STATUS,
  assertQaFixtureAllowed,
  hasValidQaHeader,
  isPhoneQaAllowlisted,
  isQaFixtureEnabled,
} from '../../common/utils/qa-fixture.util';

/**
 * Isolated QA-only fixture endpoints for Companion Backend.
 * Hard-denied in production, when QA_FIXTURES_ENABLED !== 'true', or for non-allowlisted accounts.
 * Persists TEST_SIMULATED provenance ONLY — never sets bankVerified=true, approves live KYC, or moves money.
 */
@ApiTags('QA Fixtures (Non-Production Only)')
@ApiBearerAuth('companion-jwt')
@UseGuards(JwtAuthGuard)
@Controller('companion/qa')
export class QaFixturesController {
  constructor(private readonly prisma: PrismaService) {}

  private async resolvePhone(companionId: string, tokenPhone?: string): Promise<string | null> {
    if (tokenPhone) return String(tokenPhone);
    const comp = await this.prisma.companion.findUnique({
      where: { id: companionId },
      select: { phone: true },
    });
    return comp?.phone ?? null;
  }

  private async loadConsents(companionId: string): Promise<{ existingBankVerified: boolean; consents: Record<string, any> }> {
    const existing = await this.prisma.companionKYC.findUnique({
      where: { companionId },
      select: { bankVerified: true, declarationConsents: true },
    });
    const consents =
      existing?.declarationConsents &&
      typeof existing.declarationConsents === 'object' &&
      !Array.isArray(existing.declarationConsents)
        ? { ...(existing.declarationConsents as Record<string, any>) }
        : {};
    return { existingBankVerified: Boolean(existing?.bankVerified), consents };
  }

  @Get('status')
  @ApiOperation({ summary: 'Check whether isolated QA fixtures are enabled for the caller' })
  async getStatus(@CurrentCompanion() c: JwtPayload, @Headers('x-qa-fixture-key') headerKey?: string) {
    const enabled = isQaFixtureEnabled();
    if (!enabled) {
      return { enabled: false, allowlisted: false, mode: 'disabled' as const };
    }
    const phone = await this.resolvePhone(c.sub, (c as any).phone);
    const allowlisted = hasValidQaHeader(headerKey) && isPhoneQaAllowlisted(phone);
    return {
      enabled,
      allowlisted,
      mode: allowlisted ? QA_FIXTURE_ENVIRONMENT : 'disabled',
    };
  }

  @Post('simulate/bank')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record TEST_SIMULATED bank fixture (never sets bankVerified=true or unlocks payouts)' })
  async simulateBank(@CurrentCompanion() c: JwtPayload, @Headers('x-qa-fixture-key') headerKey?: string) {
    const phone = await this.resolvePhone(c.sub, (c as any).phone);
    assertQaFixtureAllowed(phone, headerKey);

    const { existingBankVerified, consents } = await this.loadConsents(c.sub);
    const qaBankMeta = {
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isSandbox: true,
      isTestSimulated: true,
      verified: false,
      sandboxVerified: false,
      status: QA_FIXTURE_STATUS,
      accountStatus: QA_FIXTURE_STATUS,
      ifsc: COMPANION_QA_FIXTURES.bank.ifsc,
      maskedAccount: COMPANION_QA_FIXTURES.bank.maskedAccount,
      grantsLivePayout: false,
      checkedAt: new Date().toISOString(),
    };
    await this.prisma.companionKYC.upsert({
      where: { companionId: c.sub },
      update: {
        bankVerified: existingBankVerified ? true : false,
        declarationConsents: { ...consents, qaBankFixture: qaBankMeta },
      },
      create: {
        companionId: c.sub,
        bankHolderName: COMPANION_QA_FIXTURES.bank.holderName,
        maskedBankAccount: COMPANION_QA_FIXTURES.bank.maskedAccount,
        bankIfsc: COMPANION_QA_FIXTURES.bank.ifsc,
        bankName: COMPANION_QA_FIXTURES.bank.bankName,
        bankAccountType: COMPANION_QA_FIXTURES.bank.accountType,
        bankVerified: false,
        declarationConsents: { qaBankFixture: qaBankMeta },
      },
    });

    return {
      success: true,
      status: QA_FIXTURE_STATUS,
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isTestSimulated: true,
      bankVerified: false,
      grantsLivePayout: false,
      fixture: COMPANION_QA_FIXTURES.bank,
      message: 'TEST_SIMULATED dummy bank fixture recorded. Live Cashfree verification is still required for real payouts.',
    };
  }

  @Post('simulate/upi')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record TEST_SIMULATED UPI fixture (never sets upiVerified=true or unlocks payouts)' })
  async simulateUpi(@CurrentCompanion() c: JwtPayload, @Headers('x-qa-fixture-key') headerKey?: string) {
    const phone = await this.resolvePhone(c.sub, (c as any).phone);
    assertQaFixtureAllowed(phone, headerKey);

    const { consents } = await this.loadConsents(c.sub);
    const qaUpiMeta = {
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isSandbox: true,
      isTestSimulated: true,
      verified: false,
      sandboxVerified: false,
      status: QA_FIXTURE_STATUS,
      grantsLivePayout: false,
      checkedAt: new Date().toISOString(),
    };
    await this.prisma.companionKYC.upsert({
      where: { companionId: c.sub },
      update: { declarationConsents: { ...consents, qaUpiFixture: qaUpiMeta } },
      create: {
        companionId: c.sub,
        maskedUpi: COMPANION_QA_FIXTURES.upi.maskedUpi,
        bankVerified: false,
        declarationConsents: { qaUpiFixture: qaUpiMeta },
      },
    });

    return {
      success: true,
      status: QA_FIXTURE_STATUS,
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isTestSimulated: true,
      upiVerified: false,
      grantsLivePayout: false,
      fixture: COMPANION_QA_FIXTURES.upi,
      message: 'TEST_SIMULATED dummy UPI fixture recorded. Real Cashfree VPA verification is still required for live payouts.',
    };
  }

  @Post('simulate/kyc')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record TEST_SIMULATED KYC fixture (never approves live KYC)' })
  async simulateKyc(@CurrentCompanion() c: JwtPayload, @Headers('x-qa-fixture-key') headerKey?: string) {
    const phone = await this.resolvePhone(c.sub, (c as any).phone);
    assertQaFixtureAllowed(phone, headerKey);

    const { consents } = await this.loadConsents(c.sub);
    const qaKycMeta = {
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isSandbox: true,
      isTestSimulated: true,
      status: QA_FIXTURE_STATUS,
      syntheticRef: COMPANION_QA_FIXTURES.kyc.syntheticRef,
      grantsLiveAccess: false,
      recordedAt: new Date().toISOString(),
    };
    await this.prisma.companionKYC.upsert({
      where: { companionId: c.sub },
      update: { declarationConsents: { ...consents, qaKycFixture: qaKycMeta } },
      create: {
        companionId: c.sub,
        bankVerified: false,
        declarationConsents: { qaKycFixture: qaKycMeta },
      },
    });

    return {
      success: true,
      status: QA_FIXTURE_STATUS,
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isTestSimulated: true,
      kycVerified: false,
      grantsLiveAccess: false,
      fixture: COMPANION_QA_FIXTURES.kyc,
      message: 'TEST_SIMULATED KYC fixture recorded. Real provider/Admin verification is still required for live status.',
    };
  }

  @Post('simulate/payout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Return TEST_SIMULATED payout preview (never touches real ledger or transfers funds)' })
  async simulatePayout(@CurrentCompanion() c: JwtPayload, @Headers('x-qa-fixture-key') headerKey?: string) {
    const phone = await this.resolvePhone(c.sub, (c as any).phone);
    assertQaFixtureAllowed(phone, headerKey);

    return {
      success: true,
      status: QA_FIXTURE_STATUS,
      provider: QA_FIXTURE_PROVIDER,
      environment: QA_FIXTURE_ENVIRONMENT,
      isTestSimulated: true,
      realTransfer: false,
      grantsLivePayout: false,
      recordedAt: new Date().toISOString(),
      fixture: COMPANION_QA_FIXTURES.payout,
      message: 'TEST_SIMULATED payout preview only. Real earnings ledger untouched and zero funds moved.',
    };
  }
}
