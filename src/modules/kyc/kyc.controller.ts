import { Controller, Get, Post, Body, Param, Query, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiBody } from '@nestjs/swagger';
import { KycService } from './kyc.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentCompanion } from '../../common/decorators/current-companion.decorator';
import { JwtPayload } from '../auth/strategies/jwt.strategy';
import { BasicDetailsDto, SaveDeclarationDto, SubmitGovernmentIdDto, UpdateGovernmentIdTypeDto, SubmitSelfieDto, SaveAddressDto, SavePanDto, SaveBankDto, VerifyBankDto, SaveUpiDto, VerifyUpiDto, InitiateGovtIdDto, VerifyGovtIdOtpDto, StartDigiLockerDto, CreateLivenessSessionDto, VerifyLivenessSessionDto, SaveDraftDto, SaveEmergencyContactDto } from './dto/kyc.dto';

@ApiTags('KYC')
@ApiBearerAuth('companion-jwt')
@UseGuards(JwtAuthGuard)
@Controller()
export class KycController {
  constructor(private readonly kycService: KycService) {}

  /** POST /companion/kyc/basic-details — Endpoints.KYC.BASIC_DETAILS */
  @Post('companion/kyc/basic-details')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Save basic details (Name, DOB, Gender, Email) — BasicDetailsScreen' })
  saveBasicDetails(@CurrentCompanion() c: JwtPayload, @Body() dto: BasicDetailsDto) {
    return this.kycService.saveBasicDetails(c.sub, dto);
  }

  /** GET /companion/kyc/status — Endpoints.KYC.STATUS */
  @Get('companion/kyc/status')
  @ApiOperation({ summary: 'Get full KYC + verification status — VerificationHubScreen' })
  getStatus(@CurrentCompanion() c: JwtPayload) {
    return this.kycService.getKycStatus(c.sub);
  }

  /** POST /companion/application/draft — Endpoints.KYC.SAVE_DRAFT */
  @Post('companion/application/draft')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Save application progress as draft — ApplicationSavedDraftScreen' })
  saveDraft(@CurrentCompanion() c: JwtPayload, @Body() dto: SaveDraftDto) {
    return this.kycService.saveDraft(c.sub, dto);
  }

  /** PUT /companion/kyc/government-id-type — Save only the document type */
  @Post('companion/kyc/government-id-type')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Save selected government ID type — GovernmentIDTypeScreen' })
  updateGovernmentIdType(@CurrentCompanion() c: JwtPayload, @Body() dto: UpdateGovernmentIdTypeDto) {
    return this.kycService.updateGovernmentIdType(c.sub, dto);
  }

  /** POST /companion/kyc/government-id — Endpoints.KYC.UPLOAD_GOVERNMENT_ID */
  @Post('companion/kyc/government-id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Upload government ID — GovernmentIDUploadScreen (manual review fallback)' })
  submitGovernmentId(@CurrentCompanion() c: JwtPayload, @Body() dto: SubmitGovernmentIdDto) {
    return this.kycService.submitGovernmentId(c.sub, dto);
  }

  /** POST /companion/kyc/govt-id/initiate — Provider-backed Aadhaar OKYC / PAN / DL check */
  @Post('companion/kyc/govt-id/initiate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Initiate provider-supported Govt-ID verification (Aadhaar OKYC, PAN, Driving Licence)' })
  initiateGovtId(@CurrentCompanion() c: JwtPayload, @Body() dto: InitiateGovtIdDto) {
    return this.kycService.initiateGovtIdVerification(c.sub, dto);
  }

  /** POST /companion/kyc/govt-id/verify-otp — Aadhaar OKYC OTP verification only */
  @Post('companion/kyc/govt-id/verify-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify Aadhaar OKYC OTP (not supported for PAN or Driving Licence)' })
  verifyGovtIdOtp(@CurrentCompanion() c: JwtPayload, @Body() dto: VerifyGovtIdOtpDto) {
    return this.kycService.verifyGovtIdOtp(c.sub, dto);
  }

  /** POST /companion/kyc/digilocker/initiate — Cashfree DigiLocker V2 Aadhaar consent URL */
  @Post('companion/kyc/digilocker/initiate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Create Cashfree DigiLocker V2 Aadhaar consent URL (no raw photo/ID stored)' })
  startDigiLocker(@CurrentCompanion() c: JwtPayload, @Body() dto: StartDigiLockerDto) {
    return this.kycService.startDigiLockerAadhaar(c.sub, dto);
  }

  /** GET /companion/kyc/digilocker/status — Poll DigiLocker status & fetch Aadhaar photo_link in memory */
  @Get('companion/kyc/digilocker/status')
  @ApiOperation({ summary: 'Check DigiLocker AUTHENTICATED status and verify Aadhaar photo_link in memory only' })
  getDigiLockerStatus(
    @CurrentCompanion() c: JwtPayload,
    @Query('verificationId') verificationId?: string,
  ) {
    return this.kycService.checkDigiLockerAadhaarStatus(c.sub, verificationId);
  }

  /** POST /companion/kyc/photo-match — Match public photos against single private live selfie */
  @Post('companion/kyc/photo-match')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Evaluate profile/gallery photo match against saved private live selfie (never resets Aadhaar KYC)' })
  evaluatePhotoMatch(@CurrentCompanion() c: JwtPayload) {
    return this.kycService.evaluatePhotoMatch(c.sub);
  }

  /** POST /companion/kyc/selfie — Endpoints.KYC.UPLOAD_SELFIE */
  @Post('companion/kyc/selfie')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Submit selfie/liveness video — SelfieCaptureScreen' })
  submitSelfie(@CurrentCompanion() c: JwtPayload, @Body() dto: SubmitSelfieDto) {
    return this.kycService.submitSelfie(c.sub, dto);
  }

  /** POST /companion/kyc/liveness/session — Issue nonce + randomized challenges */
  @Post('companion/kyc/liveness/session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Create server-bound active liveness session (consent + nonce + expiry)' })
  createLivenessSession(@CurrentCompanion() c: JwtPayload, @Body() dto: CreateLivenessSessionDto) {
    return this.kycService.createLivenessSession(c.sub, dto.consentAccepted);
  }

  /** POST /companion/kyc/liveness/verify — Verify single front-camera selfie bound to nonce */
  @Post('companion/kyc/liveness/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify single live selfie against server nonce & anti-spoofing provider' })
  verifyLivenessSession(@CurrentCompanion() c: JwtPayload, @Body() dto: VerifyLivenessSessionDto) {
    return this.kycService.verifyLivenessSession(c.sub, dto.sessionId, dto.nonce, dto.consentAccepted, dto.imageUrl);
  }

  /** POST /companion/kyc/address — Endpoints.KYC.SAVE_ADDRESS */
  @Post('companion/kyc/address')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Save current residential address details — AddressVerificationScreen' })
  saveAddress(@CurrentCompanion() c: JwtPayload, @Body() dto: SaveAddressDto) {
    return this.kycService.saveAddress(c.sub, dto);
  }



  /** POST /companion/kyc/pan — Endpoints.KYC.SAVE_PAN */
  @Post('companion/kyc/pan')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Save PAN details (masked) — PANTaxDetailsScreen' })
  savePan(@CurrentCompanion() c: JwtPayload, @Body() dto: SavePanDto) {
    return this.kycService.savePan(c.sub, dto);
  }

  /** GET /companion/kyc/ifsc/:ifsc — Free authoritative Razorpay IFSC bank/branch lookup */
  @Get('companion/kyc/ifsc/:ifsc')
  @ApiOperation({ summary: 'Lookup bank and branch details via Razorpay IFSC (does not prove account ownership)' })
  lookupIfsc(@Param('ifsc') ifsc: string) {
    return this.kycService.lookupIfsc(ifsc);
  }

  /** POST /companion/kyc/bank — Endpoints.KYC.SAVE_BANK */
  @Post('companion/kyc/bank')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Save bank account (last 4 digits only) — AddBankAccountScreen' })
  saveBank(@CurrentCompanion() c: JwtPayload, @Body() dto: SaveBankDto) {
    return this.kycService.saveBank(c.sub, dto);
  }

  /** POST /companion/kyc/bank/verify — Endpoints.KYC.VERIFY_BANK */
  @Post('companion/kyc/bank/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify bank account via penny drop — BankAccountVerificationScreen' })
  verifyBank(@CurrentCompanion() c: JwtPayload, @Body() dto: VerifyBankDto) {
    return this.kycService.verifyBank(c.sub, dto);
  }

  /** POST /companion/kyc/upi — Endpoints.KYC.SAVE_UPI */
  @Post('companion/kyc/upi')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Save UPI ID (masked) — UPIDetailsScreen' })
  saveUpi(@CurrentCompanion() c: JwtPayload, @Body() dto: SaveUpiDto) {
    return this.kycService.saveUpi(c.sub, dto);
  }

  /** POST /companion/kyc/upi/verify — Cashfree Secure ID VPA verification */
  @Post('companion/kyc/upi/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify UPI ID via Cashfree Secure ID (raw VPA never stored or logged)' })
  verifyUpi(@CurrentCompanion() c: JwtPayload, @Body() dto: VerifyUpiDto) {
    return this.kycService.verifyUpi(c.sub, dto);
  }

  /** POST /companion/kyc/emergency-contact — Endpoints.KYC.SAVE_EMERGENCY */
  @Post('companion/kyc/emergency-contact')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Save emergency contact — EmergencyContactSetupScreen' })
  saveEmergencyContact(@CurrentCompanion() c: JwtPayload, @Body() dto: SaveEmergencyContactDto) {
    return this.kycService.saveEmergencyContact(c.sub, dto);
  }

  /** POST /companion/kyc/declaration — Endpoints.KYC.SAVE_DECLARATION */
  @Post('companion/kyc/declaration')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirm background declaration — BackgroundDeclarationScreen' })
  saveDeclaration(@CurrentCompanion() c: JwtPayload, @Body() dto: SaveDeclarationDto) {
    return this.kycService.saveDeclaration(c.sub, dto);
  }

  /** POST /companion/kyc/submit — Endpoints.KYC.SUBMIT */
  @Post('companion/kyc/submit')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Final KYC submission — SubmitProfileForApprovalScreen' })
  submitKyc(@CurrentCompanion() c: JwtPayload) {
    return this.kycService.submitKyc(c.sub);
  }

  /** POST /companion/kyc/resubmit — Endpoints.KYC.RESUBMIT */
  @Post('companion/kyc/resubmit')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resubmit after rejection — ResubmitVerificationScreen' })
  resubmitKyc(@CurrentCompanion() c: JwtPayload, @Body() dto: any) {
    return this.kycService.resubmitKyc(c.sub, dto);
  }

  /** POST /companion/onboarding/terms/accept — TermsConsentScreen */
  @Post('companion/onboarding/terms/accept')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record terms and safety consent acceptance — TermsConsentScreen' })
  acceptTerms(@CurrentCompanion() c: JwtPayload) {
    return this.kycService.acceptTerms(c.sub);
  }

  /** POST /companion/onboarding/terms-consent — Alias for terms acceptance */
  @Post('companion/onboarding/terms-consent')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record terms and safety consent acceptance alias' })
  acceptTermsAlias(@CurrentCompanion() c: JwtPayload) {
    return this.kycService.acceptTerms(c.sub);
  }

  /** POST /companion/profile/terms/accept — Profile alias for terms acceptance */
  @Post('companion/profile/terms/accept')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record terms and safety consent acceptance alias' })
  acceptTermsProfileAlias(@CurrentCompanion() c: JwtPayload) {
    return this.kycService.acceptTerms(c.sub);
  }
}
