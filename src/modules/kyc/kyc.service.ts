import { Injectable, Logger, NotFoundException, BadRequestException, ConflictException, ServiceUnavailableException, Optional } from '@nestjs/common';
import * as crypto from 'crypto';
import { Category } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ProgressEngineService } from './progress-engine.service';
import { FaceVerificationService } from './face-verification.service';
import {
  LivenessSessionService,
  computeVerifiedAgeEligibility,
} from './liveness-session.service';
import { CashfreeSecureIdService } from './cashfree-secure-id.service';
import { IfscLookupService, type IfscLookupResult } from './ifsc-lookup.service';
import { InternalBridgeService } from '../internal/internal-bridge.service';
import { MasterDataService } from '../master-data/master-data.service';
import { BasicDetailsDto, SaveDeclarationDto, SubmitGovernmentIdDto, UpdateGovernmentIdTypeDto, SubmitSelfieDto, SaveAddressDto, SavePanDto, SaveBankDto, VerifyBankDto, SaveUpiDto, VerifyUpiDto, InitiateGovtIdDto, VerifyGovtIdOtpDto, StartDigiLockerDto, SupportedGovtIdType } from './dto/kyc.dto';
import {
  calculateExactAge,
  isValidBankAccount,
  isValidGst,
  isValidIfsc,
  isValidPan,
  isValidPinCode,
  isValidUpiId,
  parseStrictIsoDate,
} from '../../common/utils/field-validation.util';

@Injectable()
export class KycService {
  private readonly logger = new Logger(KycService.name);

  constructor(
    private prisma: PrismaService,
    private progressEngine: ProgressEngineService,
    @Optional() private internalBridgeService?: InternalBridgeService,
    @Optional() private masterData?: MasterDataService,
    @Optional() private faceVerification?: FaceVerificationService,
    @Optional() private cashfreeSecureId?: CashfreeSecureIdService,
    @Optional() private livenessSessions?: LivenessSessionService,
    @Optional() private ifscLookup?: IfscLookupService,
  ) {}

  async lookupIfsc(ifsc: string): Promise<IfscLookupResult> {
    if (!this.ifscLookup) {
      throw new ServiceUnavailableException(
        'IFSC lookup service is not configured on this server.',
      );
    }
    return this.ifscLookup.lookup(ifsc);
  }

  // ─── GET /companion/kyc/status ───────────────────────────────────────────────
  // Matches VerificationHubScreen — returns full KYC status
  async getKycStatus(companionId: string) {
    const onboardingStatus = await this.progressEngine.getOnboardingStatus(companionId);
    return { success: true, onboardingStatus };
  }

  private async logCompletion(companionId: string, stepName: string, screenName?: string, percentage: number = 100) {
    try {
      await this.prisma.moduleCompletion.create({
        data: {
          companionId,
          moduleName: 'kyc',
          stepName,
          screenName: screenName || stepName,
          completionStatus: 'completed',
          completionPercentage: percentage,
          lastScreen: screenName || stepName,
          lastAction: 'save',
          completedAt: new Date(),
        },
      });
    } catch {
      // Ignore duplicates or logging errors
    }
  }

  // ─── POST /companion/kyc/basic-details ─────────────────────────────────────
  async saveBasicDetails(companionId: string, dto: BasicDetailsDto) {
    // 1. Update core Companion record (email, dob, gender, display name)
    const companionData: any = {};
    if (dto.email && dto.email.trim().length > 0) {
      const cleanEmail = dto.email.trim().toLowerCase();
      const existingEmailOwner = await this.prisma.companion.findUnique({
        where: { email: cleanEmail },
      });
      if (existingEmailOwner && existingEmailOwner.id !== companionId) {
        throw new ConflictException('This email is already registered to another account.');
      }
      companionData.email = cleanEmail;
    }
    if (dto.dateOfBirth) {
      const parsedDate = parseStrictIsoDate(dto.dateOfBirth);
      if (!parsedDate) {
        throw new BadRequestException('Enter a valid date of birth in YYYY-MM-DD format.');
      }
      const exactAge = calculateExactAge(parsedDate);
      if (exactAge < 18 || exactAge > 120) {
        throw new BadRequestException('You must be at least 18 years old to register as a companion.');
      }
      companionData.dateOfBirth = parsedDate;
    }
    if (dto.gender) companionData.gender = dto.gender.trim();
    if (dto.displayName) {
      const cleanDisplay = dto.displayName.trim();
      if (cleanDisplay.length < 2 || cleanDisplay.length > 50) {
        throw new BadRequestException('Display name must be between 2 and 50 characters.');
      }
      companionData.displayName = cleanDisplay;
    }

    if (Object.keys(companionData).length > 0) {
      try {
        await this.prisma.companion.update({
          where: { id: companionId },
          data: companionData,
        });
      } catch (error: any) {
        if (
          error.code === 'P2002' ||
          (typeof error.message === 'string' && error.message.includes('email'))
        ) {
          throw new ConflictException('This email is already registered to another account.');
        }
        throw error;
      }
    }

    // 2. Update KYC record (legal names)
    const kycData: any = {};
    if (dto.legalName) {
      const cleanLegal = dto.legalName.trim();
      if (cleanLegal.length < 2 || cleanLegal.length > 100) {
        throw new BadRequestException('Legal name must be between 2 and 100 characters.');
      }
      const parts = cleanLegal.split(/\s+/);
      kycData.legalFirstName = parts[0] || '';
      kycData.legalLastName = parts.slice(1).join(' ') || '';
    }
    if (dto.legalFirstName !== undefined) kycData.legalFirstName = dto.legalFirstName.trim();
    if (dto.legalLastName !== undefined) kycData.legalLastName = dto.legalLastName.trim();

    if (Object.keys(kycData).length > 0) {
      await this.prisma.companionKYC.upsert({
        where: { companionId },
        update: kycData,
        create: {
          companionId,
          ...kycData,
        },
      });
    }

    await this.logCompletion(companionId, 'basic_details', 'BasicDetailsScreen', 10);
    return { success: true, onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId), message: 'Basic details saved successfully' };
  }

  // ─── POST /companion/application/draft ───────────────────────────────────────
  // ApplicationSavedDraftScreen — saves application progress
  async saveDraft(companionId: string, dto: { stage: string; data?: any }) {
    const serializedData = dto.data ? JSON.stringify(dto.data) : null;
    if (serializedData && serializedData.length > 16384) {
      throw new BadRequestException('Draft data payload exceeds maximum size (16 KB).');
    }
    await this.prisma.companion.update({
      where: { id: companionId },
      data: { profileStatus: 'draft' },
    });
    // Store draft stage in KYC table for now
    await this.prisma.companionKYC.upsert({
      where: { companionId },
      update: { draftStage: dto.stage, draftData: serializedData },
      create: { companionId, draftStage: dto.stage, draftData: serializedData },
    });
    return { success: true, onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId),
      savedAt: new Date().toISOString(),
      stage: dto.stage,
      message: 'Progress saved. You can resume from where you left off.',
    };
  }

  // ─── POST /companion/kyc/government-id-type ───────────────────────────────
  // GovernmentIDTypeScreen — save selected ID type
  async updateGovernmentIdType(companionId: string, dto: UpdateGovernmentIdTypeDto) {
    await this.prisma.companionKYC.upsert({
      where: { companionId },
      update: { identityDocumentType: dto.documentType },
      create: { companionId, identityDocumentType: dto.documentType },
    });
    return { success: true, onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId), message: 'Government ID type saved successfully.' };
  }

  private maskGovtId(docType: SupportedGovtIdType, normalized: string): string {
    if (docType === 'AADHAAR') {
      const last4 = normalized.slice(-4);
      return normalized.length === 16 ? `XXXX XXXX XXXX ${last4}` : `XXXX XXXX ${last4}`;
    }
    if (docType === 'PAN') {
      return `${normalized.slice(0, 2)}XXXXXX${normalized.slice(-2)}`;
    }
    return `****${normalized.slice(-4)}`;
  }

  private hasCashfreeSecureIdConfig(): boolean {
    return Boolean(
      process.env.CASHFREE_SECURE_ID_CLIENT_ID?.trim() &&
      process.env.CASHFREE_SECURE_ID_CLIENT_SECRET?.trim() &&
      process.env.CASHFREE_SECURE_ID_BASE_URL?.trim(),
    );
  }

  // ─── POST /companion/kyc/govt-id/initiate ────────────────────────────────────
  // Validates consent and ID format, masks ID before returning/logging, and fails
  // truthfully with 503 when Cashfree Secure ID credentials are not configured.
  async initiateGovtIdVerification(companionId: string, dto: InitiateGovtIdDto) {
    if (!dto?.consentAccepted) {
      throw new BadRequestException('Explicit consent is required before identity verification.');
    }
    const raw = String(dto.idNumber || '').trim();
    if (!raw) {
      throw new BadRequestException('Identity number is required.');
    }

    let normalized = '';
    if (dto.documentType === 'AADHAAR') {
      normalized = raw.replace(/[\s-]/g, '');
      if (!/^\d{12}$/.test(normalized) && !/^\d{16}$/.test(normalized)) {
        throw new BadRequestException('Enter a valid 12-digit Aadhaar number or 16-digit VID.');
      }
    } else if (dto.documentType === 'PAN') {
      normalized = raw.replace(/\s+/g, '').toUpperCase();
      if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(normalized)) {
        throw new BadRequestException('Enter a valid 10-character PAN (e.g. ABCDE1234F).');
      }
    } else if (dto.documentType === 'DRIVING_LICENCE') {
      normalized = raw.replace(/[\s-]/g, '').toUpperCase();
      if (!/^[A-Z0-9]{8,20}$/.test(normalized)) {
        throw new BadRequestException('Enter a valid Driving Licence number.');
      }
      const dob = String(dto.dateOfBirth || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) {
        throw new BadRequestException('Enter your date of birth in YYYY-MM-DD format for Driving Licence verification.');
      }
      const parsedDob = parseStrictIsoDate(dob);
      if (!parsedDob) {
        throw new BadRequestException('Enter a valid calendar date of birth in YYYY-MM-DD format.');
      }
      const age = calculateExactAge(parsedDob);
      if (age < 18 || age > 120) {
        throw new BadRequestException('You must be at least 18 years old for Driving Licence verification.');
      }
    } else {
      throw new BadRequestException('Unsupported document type.');
    }

    const maskedId = this.maskGovtId(dto.documentType, normalized);
    // Idempotent duplicate handling: never reset an already-verified identity.
    const existingKyc = await this.prisma.companionKYC.findUnique?.({
      where: { companionId },
      select: { identitySubmittedAt: true, identityDocumentType: true },
    });
    if (existingKyc?.identitySubmittedAt) {
      const onboardingStatus = await this.progressEngine.getOnboardingStatus?.(companionId);
      return {
        verified: true,
        alreadyVerified: true,
        otpRequired: false,
        idVerified: true,
        isDemo: false,
        maskedId,
        kycStatusLabel: onboardingStatus?.kycStatusLabel ?? 'KYC Done · Selfie pending',
        onboardingStatus,
        message: 'Identity is already verified. No repeat KYC required.',
      };
    }

    // Keep track of chosen ID type without storing raw ID number or approving KYC.
    await this.prisma.companionKYC.upsert?.({
      where: { companionId },
      update: { identityDocumentType: dto.documentType },
      create: { companionId, identityDocumentType: dto.documentType },
    });

    if (!this.cashfreeSecureId) {
      if (!this.hasCashfreeSecureIdConfig()) {
        throw new ServiceUnavailableException(
          `Govt-ID verification provider is not configured for ${dto.documentType} (${maskedId}). No verification or approval was performed.`,
        );
      }
      throw new ServiceUnavailableException(
        'Govt-ID provider adapter is not yet activated in this environment. No verification or approval was performed.',
      );
    }

    const result = await this.cashfreeSecureId.initiate(
      companionId,
      dto.documentType,
      normalized,
      maskedId,
      dto.dateOfBirth?.trim(),
    );

    if (result.verified) {
      const isNonProdResult = result.isDemo || result.environment === 'sandbox';
      if (isNonProdResult) {
        const existingRecord = await this.prisma.companionKYC.findUnique?.({
          where: { companionId },
          select: { declarationConsents: true },
        });
        const consents = ((existingRecord as any)?.declarationConsents as Record<string, any>) || {};
        await this.prisma.companionKYC.upsert?.({
          where: { companionId },
          update: {
            identityDocumentType: dto.documentType,
            declarationConsents: {
              ...consents,
              govtIdSandbox: {
                provider: result.provider,
                environment: result.environment,
                isDemo: result.isDemo,
                documentType: dto.documentType,
                maskedId,
                status: result.isDemo ? 'VERIFIED_DEMO' : 'VERIFIED_SANDBOX',
                verifiedAt: new Date().toISOString(),
              },
            },
          },
          create: {
            companionId,
            identityDocumentType: dto.documentType,
            declarationConsents: {
              govtIdSandbox: {
                provider: result.provider,
                environment: result.environment,
                isDemo: result.isDemo,
                documentType: dto.documentType,
                maskedId,
                status: result.isDemo ? 'VERIFIED_DEMO' : 'VERIFIED_SANDBOX',
                verifiedAt: new Date().toISOString(),
              },
            },
          },
        });
      } else {
        await this.prisma.companionKYC.upsert?.({
          where: { companionId },
          update: {
            identityDocumentType: dto.documentType,
            identitySubmittedAt: new Date(),
          },
          create: {
            companionId,
            identityDocumentType: dto.documentType,
            identitySubmittedAt: new Date(),
          },
        });
      }
      const onboardingStatus = await this.progressEngine.getOnboardingStatus?.(companionId);
      return {
        ...result,
        idVerified: !isNonProdResult,
        sandboxVerified: isNonProdResult,
        kycStatusLabel: isNonProdResult
          ? `${result.isDemo ? 'Demo' : 'Sandbox'} verified (does not approve live KYC)`
          : (onboardingStatus?.kycStatusLabel ?? 'KYC Done · Selfie pending'),
        onboardingStatus,
      };
    }

    return result;
  }

  // ─── POST /companion/kyc/govt-id/verify-otp ──────────────────────────────────
  // OTP step is strictly Aadhaar OKYC only — PAN and Driving Licence never assume OTP.
  async verifyGovtIdOtp(companionId: string, dto: VerifyGovtIdOtpDto) {
    if (dto.documentType !== 'AADHAAR') {
      throw new BadRequestException(
        'OTP verification is only supported for Aadhaar OKYC. PAN and Driving Licence use record verification.',
      );
    }
    if (!dto.referenceId?.trim()) {
      throw new BadRequestException('Verification reference ID is required. Please request a new OTP.');
    }
    if (!/^\d{6}$/.test(String(dto.otp || '').trim())) {
      throw new BadRequestException('Enter a valid 6-digit OTP.');
    }

    // Idempotent duplicate callback guard: never reset verified identity.
    const existingKyc = await this.prisma.companionKYC.findUnique?.({
      where: { companionId },
      select: { identitySubmittedAt: true },
    });
    if (existingKyc?.identitySubmittedAt) {
      const onboardingStatus = await this.progressEngine.getOnboardingStatus?.(companionId);
      return {
        verified: true,
        alreadyVerified: true,
        idVerified: true,
        isDemo: false,
        kycStatusLabel: onboardingStatus?.kycStatusLabel ?? 'KYC Done · Selfie pending',
        onboardingStatus,
        message: 'Aadhaar is already verified. No repeat KYC required.',
      };
    }

    if (!this.cashfreeSecureId) {
      if (!this.hasCashfreeSecureIdConfig()) {
        throw new ServiceUnavailableException(
          'Aadhaar OKYC verification provider is not configured. Please try again later.',
        );
      }
      throw new ServiceUnavailableException(
        'Govt-ID provider adapter is not yet activated in this environment. No verification or approval was performed.',
      );
    }

    const result = await this.cashfreeSecureId.verifyAadhaarOtp(
      companionId,
      dto.referenceId.trim(),
      dto.otp.trim(),
    );

    const isNonProdResult = result.isDemo || result.environment === 'sandbox';
    if (result.verified) {
      if (isNonProdResult) {
        const existingRecord = await this.prisma.companionKYC.findUnique?.({
          where: { companionId },
          select: { declarationConsents: true },
        });
        const consents = ((existingRecord as any)?.declarationConsents as Record<string, any>) || {};
        await this.prisma.companionKYC.upsert?.({
          where: { companionId },
          update: {
            identityDocumentType: 'AADHAAR',
            declarationConsents: {
              ...consents,
              govtIdSandbox: {
                provider: result.provider,
                environment: result.environment,
                isDemo: result.isDemo,
                documentType: 'AADHAAR',
                status: result.isDemo ? 'VERIFIED_DEMO' : 'VERIFIED_SANDBOX',
                verifiedAt: new Date().toISOString(),
              },
            },
          },
          create: {
            companionId,
            identityDocumentType: 'AADHAAR',
            declarationConsents: {
              govtIdSandbox: {
                provider: result.provider,
                environment: result.environment,
                isDemo: result.isDemo,
                documentType: 'AADHAAR',
                status: result.isDemo ? 'VERIFIED_DEMO' : 'VERIFIED_SANDBOX',
                verifiedAt: new Date().toISOString(),
              },
            },
          },
        });
      } else {
        await this.prisma.companionKYC.upsert?.({
          where: { companionId },
          update: {
            identityDocumentType: 'AADHAAR',
            identitySubmittedAt: new Date(),
          },
          create: {
            companionId,
            identityDocumentType: 'AADHAAR',
            identitySubmittedAt: new Date(),
          },
        });
      }
    }

    const onboardingStatus = await this.progressEngine.getOnboardingStatus?.(companionId);
    return {
      ...result,
      idVerified: result.verified && !isNonProdResult,
      sandboxVerified: result.verified && isNonProdResult,
      kycStatusLabel:
        result.verified && isNonProdResult
          ? `${result.isDemo ? 'Demo' : 'Sandbox'} verified (does not approve live KYC)`
          : (onboardingStatus?.kycStatusLabel ?? 'KYC Done · Selfie pending'),
      onboardingStatus,
    };
  }

  // ─── POST /companion/kyc/digilocker/initiate ─────────────────────────────────
  // Strictly scoped DigiLocker V2 flow: OTP + consent URL -> backend AUTHENTICATED check
  // -> Get Document API `photo_link` verified strictly in memory (never saved/logged).
  async startDigiLockerAadhaar(companionId: string, dto: StartDigiLockerDto) {
    if (!dto?.consentAccepted) {
      throw new BadRequestException('Explicit consent is required before starting DigiLocker verification.');
    }
    if (!this.cashfreeSecureId) {
      throw new ServiceUnavailableException(
        'Cashfree DigiLocker is not configured on this server. No verification was started.',
      );
    }

    const rawDocType = String(dto.documentType || 'AADHAAR').toUpperCase();
    const docType = rawDocType === 'DRIVING_LICENCE' ? 'DRIVING_LICENSE' : (rawDocType as 'AADHAAR' | 'PAN' | 'DRIVING_LICENSE');

    const existingKyc = await this.prisma.companionKYC.findUnique?.({
      where: { companionId },
      select: { declarationConsents: true },
    });
    const consents = ((existingKyc?.declarationConsents as Record<string, any>) || {});
    const existingDl = consents.digilocker;
    if (
      existingDl?.status === 'VERIFIED' &&
      (existingDl?.documentFetched === true || existingDl?.photoFetched === true) &&
      existingDl?.environment === 'production'
    ) {
      return {
        provider: existingDl.provider,
        environment: existingDl.environment,
        isSandbox: false,
        documentType: existingDl.documentType || docType,
        verificationId: existingDl.verificationId,
        referenceId: existingDl.referenceId ?? null,
        url: null,
        status: 'VERIFIED',
        alreadyVerified: true,
        verified: true,
        sandboxVerified: false,
        documentFetched: true,
        photoFetched: Boolean(existingDl.photoFetched),
        photoByteLength: existingDl.photoByteLength ?? null,
        message: 'Identity is already verified via DigiLocker.',
      };
    }

    const shortId = companionId.replace(/[^a-zA-Z0-9]/g, '').slice(-8) || 'cmp';
    const verificationId = `cb_cmp_${shortId}_${crypto.randomBytes(6).toString('hex')}`;
    const configuredRedirect = process.env.CASHFREE_DIGILOCKER_REDIRECT_URL?.trim();
    const publicApiBase = process.env.PUBLIC_API_URL?.trim().replace(/\/+$/, '');
    const redirectUrl =
      configuredRedirect && !/^https:\/\/www\.cashfree\.com\/?$/i.test(configuredRedirect)
        ? configuredRedirect
        : publicApiBase
          ? `${publicApiBase}/api/v1/companion/kyc/digilocker/return`
          : configuredRedirect || 'https://www.cashfree.com';

    const created = await this.cashfreeSecureId.createDigiLockerUrl(verificationId, redirectUrl, docType);
    const meta = {
      provider: created.provider,
      environment: created.environment,
      isSandbox: created.isSandbox,
      verificationId: created.verificationId,
      referenceId: created.referenceId,
      documentType: docType,
      status: created.status,
      documentFetched: false,
      photoFetched: false,
      photoByteLength: null,
      initiatedAt: new Date().toISOString(),
      authenticatedAt: null,
      verifiedAt: null,
    };

    await this.prisma.companionKYC.upsert?.({
      where: { companionId },
      update: {
        identityDocumentType: docType === 'DRIVING_LICENSE' ? 'DRIVING_LICENCE' : docType,
        declarationConsents: { ...consents, digilocker: meta },
      },
      create: {
        companionId,
        identityDocumentType: docType === 'DRIVING_LICENSE' ? 'DRIVING_LICENCE' : docType,
        declarationConsents: { digilocker: meta },
      },
    });

    return {
      ...created,
      verified: false,
      sandboxVerified: false,
      documentFetched: false,
      photoFetched: false,
      photoByteLength: null,
    };
  }

  // ─── GET /companion/kyc/digilocker/status ────────────────────────────────────
  // Checks AUTHENTICATED status, then fetches Aadhaar `photo_link` strictly in memory.
  // Never saves or logs `photo_link`, raw image bytes, XML, Aadhaar number, or OTP.
  async checkDigiLockerAadhaarStatus(companionId: string, requestedVerificationId?: string) {
    const existingKyc = await this.prisma.companionKYC.findUnique?.({
      where: { companionId },
      select: { declarationConsents: true },
    });
    const consents = ((existingKyc?.declarationConsents as Record<string, any>) || {});
    const stored = consents.digilocker;
    if (!stored?.verificationId) {
      return {
        provider: 'cashfree_digilocker',
        environment: null,
        isSandbox: false,
        verificationId: null,
        referenceId: null,
        status: 'NOT_STARTED',
        verified: false,
        sandboxVerified: false,
        photoFetched: false,
        photoByteLength: null,
        message: 'DigiLocker verification has not been started yet.',
      };
    }

    const reqId = requestedVerificationId?.trim();
    if (reqId && reqId !== stored.verificationId) {
      throw new BadRequestException('Verification session does not belong to this account.');
    }

    const storedDocType: 'AADHAAR' | 'PAN' | 'DRIVING_LICENSE' =
      stored.documentType === 'PAN'
        ? 'PAN'
        : stored.documentType === 'DRIVING_LICENSE' || stored.documentType === 'DRIVING_LICENCE'
          ? 'DRIVING_LICENSE'
          : 'AADHAAR';

    if (
      (stored.status === 'VERIFIED' || stored.status === 'VERIFIED_SANDBOX') &&
      (stored.documentFetched === true || stored.photoFetched === true)
    ) {
      const isSandbox = stored.environment === 'sandbox';
      return {
        provider: stored.provider || 'cashfree_digilocker',
        environment: stored.environment,
        isSandbox,
        documentType: storedDocType,
        verificationId: stored.verificationId,
        referenceId: stored.referenceId ?? null,
        status: stored.status,
        verified: !isSandbox,
        sandboxVerified: isSandbox,
        documentFetched: true,
        photoFetched: Boolean(stored.photoFetched),
        photoByteLength: stored.photoByteLength ?? null,
        authenticatedAt: stored.authenticatedAt ?? null,
        verifiedAt: stored.verifiedAt ?? null,
        message: isSandbox
          ? `Your ${storedDocType} was verified via DigiLocker in test mode. Test verification does not approve live KYC.`
          : `Your ${storedDocType} has been securely verified via DigiLocker.`,
      };
    }

    if (!this.cashfreeSecureId) {
      throw new ServiceUnavailableException(
        'Cashfree DigiLocker is not configured on this server.',
      );
    }

    const dlStatus = await this.cashfreeSecureId.getDigiLockerStatus(stored.verificationId);
    if (dlStatus.status !== 'AUTHENTICATED') {
      const nextMeta = {
        ...stored,
        referenceId: dlStatus.referenceId ?? stored.referenceId ?? null,
        status: dlStatus.status,
        environment: dlStatus.environment,
        isSandbox: dlStatus.isSandbox,
      };
      await this.prisma.companionKYC.upsert?.({
        where: { companionId },
        update: { declarationConsents: { ...consents, digilocker: nextMeta } },
        create: { companionId, identityDocumentType: 'AADHAAR', declarationConsents: { digilocker: nextMeta } },
      });
      return {
        provider: dlStatus.provider,
        environment: dlStatus.environment,
        isSandbox: dlStatus.isSandbox,
        verificationId: dlStatus.verificationId,
        referenceId: nextMeta.referenceId,
        status: dlStatus.status,
        verified: false,
        sandboxVerified: false,
        photoFetched: false,
        photoByteLength: null,
        message:
          dlStatus.status === 'PENDING'
            ? 'Waiting for Aadhaar OTP and consent completion on DigiLocker.'
            : `DigiLocker status: ${dlStatus.status}. Please retry if incomplete.`,
      };
    }

    const authenticatedAt = stored.authenticatedAt || new Date().toISOString();
    const photoMeta = await this.cashfreeSecureId.fetchDigiLockerAadhaarPhotoMeta(
      stored.verificationId,
      storedDocType,
    );
    const docOk =
      storedDocType === 'AADHAAR' ? photoMeta.photoFetched : photoMeta.documentFetched;
    if (!docOk) {
      const missingStatus = storedDocType === 'AADHAAR' ? 'PHOTO_MISSING' : 'DOCUMENT_MISSING';
      const missingMeta = {
        ...stored,
        referenceId: dlStatus.referenceId ?? stored.referenceId ?? null,
        documentType: storedDocType,
        status: missingStatus,
        environment: dlStatus.environment,
        isSandbox: dlStatus.isSandbox,
        documentFetched: false,
        photoFetched: false,
        photoByteLength: null,
        authenticatedAt,
      };
      await this.prisma.companionKYC.upsert?.({
        where: { companionId },
        update: { declarationConsents: { ...consents, digilocker: missingMeta } },
        create: {
          companionId,
          identityDocumentType: storedDocType === 'DRIVING_LICENSE' ? 'DRIVING_LICENCE' : storedDocType,
          declarationConsents: { digilocker: missingMeta },
        },
      });
      return {
        provider: dlStatus.provider,
        environment: dlStatus.environment,
        isSandbox: dlStatus.isSandbox,
        documentType: storedDocType,
        verificationId: dlStatus.verificationId,
        referenceId: missingMeta.referenceId,
        status: missingStatus,
        verified: false,
        sandboxVerified: false,
        documentFetched: false,
        photoFetched: false,
        photoByteLength: null,
        authenticatedAt,
        message:
          storedDocType === 'AADHAAR'
            ? 'DigiLocker authenticated, but Aadhaar photo was not returned. Verification was not marked complete.'
            : `DigiLocker authenticated, but ${storedDocType} document details were not returned. Please retry.`,
      };
    }

    const verifiedAt = new Date().toISOString();
    const isSandbox = dlStatus.environment === 'sandbox';
    const nextStatus = isSandbox ? 'VERIFIED_SANDBOX' : 'VERIFIED';
    const doneMeta = {
      ...stored,
      referenceId: dlStatus.referenceId ?? stored.referenceId ?? null,
      documentType: storedDocType,
      status: nextStatus,
      environment: dlStatus.environment,
      isSandbox,
      documentFetched: true,
      photoFetched: photoMeta.photoFetched,
      photoByteLength: photoMeta.photoByteLength,
      authenticatedAt,
      verifiedAt,
    };

    // Sandbox verification NEVER sets production identitySubmittedAt or approves KYC.
    await this.prisma.companionKYC.upsert?.({
      where: { companionId },
      update: {
        identityDocumentType: storedDocType === 'DRIVING_LICENSE' ? 'DRIVING_LICENCE' : storedDocType,
        ...(!isSandbox ? { identitySubmittedAt: new Date() } : {}),
        declarationConsents: { ...consents, digilocker: doneMeta },
      },
      create: {
        companionId,
        identityDocumentType: storedDocType === 'DRIVING_LICENSE' ? 'DRIVING_LICENCE' : storedDocType,
        ...(!isSandbox ? { identitySubmittedAt: new Date() } : {}),
        declarationConsents: { digilocker: doneMeta },
      },
    });

    return {
      provider: dlStatus.provider,
      environment: dlStatus.environment,
      isSandbox,
      documentType: storedDocType,
      verificationId: dlStatus.verificationId,
      referenceId: doneMeta.referenceId,
      status: nextStatus,
      verified: !isSandbox,
      sandboxVerified: isSandbox,
      documentFetched: true,
      photoFetched: photoMeta.photoFetched,
      photoByteLength: photoMeta.photoByteLength,
      authenticatedAt,
      verifiedAt,
      message: isSandbox
        ? `Your ${storedDocType} was verified via DigiLocker in test mode. Test verification does not approve live KYC.`
        : `Your ${storedDocType} has been securely verified via DigiLocker.`,
    };
  }

  // ─── POST /companion/kyc/photo-match ─────────────────────────────────────────
  // Matches public profile/gallery photos (up to 9 gallery + cover) against the
  // single private live selfie. A mismatch, retake, or unconfigured provider
  // NEVER resets Aadhaar KYC.
  async evaluatePhotoMatch(companionId: string) {
    const [companion, kyc] = await Promise.all([
      this.prisma.companion.findUnique({
        where: { id: companionId },
        include: { galleryPhotos: { orderBy: { sortOrder: 'asc' } } },
      }),
      this.prisma.companionKYC.findUnique({ where: { companionId } }),
    ]);
    const aadhaarKycDone = Boolean(kyc?.identitySubmittedAt);
    const liveSelfieSaved = Boolean(kyc?.selfieImageUrl || kyc?.selfieSubmittedAt);

    const candidates: Array<{ url: string; kind: 'profile' | 'gallery' }> = [];
    const seen = new Set<string>();
    if (companion?.photoUrl && !seen.has(companion.photoUrl)) {
      seen.add(companion.photoUrl);
      candidates.push({ url: companion.photoUrl, kind: 'profile' });
    }
    for (const gp of (companion?.galleryPhotos || []).slice(0, 9)) {
      const url = typeof gp === 'string' ? gp : gp?.url;
      if (url && !seen.has(url)) {
        seen.add(url);
        candidates.push({ url, kind: 'gallery' });
      }
    }
    const publicPhotoCount = candidates.length;

    if (!liveSelfieSaved || publicPhotoCount === 0) {
      return {
        matched: false,
        status: 'not_ready' as const,
        provider: 'none',
        aadhaarKycDone,
        liveSelfieSaved,
        publicPhotoCount,
        matchedCount: 0,
        mismatchCount: 0,
        manualReviewCount: 0,
        photos: [],
        repeatAadhaarRequired: false,
        message: !liveSelfieSaved
          ? 'Complete your one-time private live selfie before photo match.'
          : 'Upload your profile photo or gallery photos (up to 9) to run photo match.',
      };
    }

    const batch = this.faceVerification && kyc?.selfieImageUrl
      ? await this.faceVerification.comparePhotosAgainstSelfie(kyc.selfieImageUrl, candidates)
      : {
          configured: false,
          provider: 'manual_review',
          photos: candidates.map((c) => ({
            ...c,
            status: 'manual_review' as const,
            similarity: null,
            reason:
              'Automated face-match provider is not configured yet. Queued for manual review against your private selfie.',
          })),
        };

    const matchedCount = batch.photos.filter((p) => p.status === 'matched').length;
    const mismatchCount = batch.photos.filter(
      (p) => p.status === 'mismatch' || p.status === 'no_face',
    ).length;
    const manualReviewCount = batch.photos.filter((p) => p.status === 'manual_review').length;

    let status: 'matched' | 'retake_required' | 'manual_review' = 'manual_review';
    let message =
      'Automated face-match provider is not configured yet. Your public photos are queued for manual review against your private selfie. You do NOT need to repeat Aadhaar KYC.';

    if (mismatchCount > 0) {
      status = 'retake_required';
      message = `${mismatchCount} photo(s) need retake or manual review. You do NOT need to repeat Aadhaar KYC.`;
    } else if (batch.configured && matchedCount === batch.photos.length && batch.photos.length > 0) {
      status = 'matched';
      message = 'All public profile and gallery photos match your private live selfie.';
    } else if (manualReviewCount > 0 && batch.configured) {
      status = 'manual_review';
      message = `${manualReviewCount} photo(s) are queued for manual review against your private selfie. You do NOT need to repeat Aadhaar KYC.`;
    }

    return {
      matched: status === 'matched',
      status,
      provider: batch.provider,
      aadhaarKycDone,
      liveSelfieSaved,
      publicPhotoCount,
      matchedCount,
      mismatchCount,
      manualReviewCount,
      photos: batch.photos,
      repeatAadhaarRequired: false,
      message,
    };
  }

  // ─── POST /companion/kyc/government-id ───────────────────────────────────────
  // GovernmentIDUploadScreen — uploads ID docs
  async submitGovernmentId(companionId: string, dto: SubmitGovernmentIdDto) {
    await this.prisma.companionKYC.upsert({
      where: { companionId },
      update: {
        identityDocumentType: dto.documentType,
        identityDocumentUrl: dto.frontUrl,
        identityDocumentBackUrl: dto.backUrl ?? null,
        identitySubmittedAt: new Date(),
      },
      create: {
        companionId,
        identityDocumentType: dto.documentType,
        identityDocumentUrl: dto.frontUrl,
        identityDocumentBackUrl: dto.backUrl ?? null,
        identitySubmittedAt: new Date(),
      },
    });
    let adminSynced = false;
    if (this.internalBridgeService) {
      try {
        const [comp, kyc] = await Promise.all([
          this.prisma.companion.findUnique({ where: { id: companionId } }),
          this.prisma.companionKYC.findUnique({ where: { companionId } }),
        ]);
        const fullName = comp?.displayName || 'Companion';
        const firstName = kyc?.legalFirstName || fullName.split(/\s+/)[0] || 'Companion';
        const lastName = kyc?.legalLastName || fullName.split(/\s+/).slice(1).join(' ') || '';
        await this.internalBridgeService.syncVerificationCaseToAdmin({
          applicantId: companionId,
          applicantType: 'COMPANION',
          applicantName: comp?.displayName || `${firstName} ${lastName}`.trim(),
          applicantPhone: comp?.phone,
          cityName: comp?.city || undefined,
          documentType: dto.documentType || 'AADHAAR',
          idDocumentUrl: dto.frontUrl,
          selfieUrl: kyc?.selfieImageUrl || '',
          backgroundDeclarationUrl: (kyc?.declarationConsents as any)?.declarationUrl || '',
          status: 'PENDING_MANUAL_REVIEW',
        });
        adminSynced = true;
      } catch (err: any) {
        this.logger.warn(`Admin verification queue sync failed after ID photo upload (${companionId}): ${err?.message || 'unknown error'}`);
      }
    }
    return {
      success: true,
      adminSynced,
      onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId),
      message: adminSynced
        ? 'Government ID submitted and sent to Admin for review.'
        : 'Government ID submitted for verification (Admin review sync pending).',
    };
  }

  // ─── POST /companion/kyc/selfie ───────────────────────────────────────────────
  // SelfieCaptureScreen / LivenessDetectionScreen (private face record, never public)
  async submitSelfie(companionId: string, dto: SubmitSelfieDto) {
    await this.prisma.companionKYC.upsert({
      where: { companionId },
      update: { selfieImageUrl: dto.imageUrl, selfieVideoUrl: dto.videoUrl, selfieSubmittedAt: new Date() },
      create: { companionId, selfieImageUrl: dto.imageUrl, selfieVideoUrl: dto.videoUrl, selfieSubmittedAt: new Date() },
    });
    const livenessCheck = this.faceVerification
      ? await this.faceVerification.verifyLiveSelfieLiveness(dto.imageUrl)
      : {
          configured: false,
          provider: 'manual_review',
          status: 'manual_review' as const,
          isLive: null,
          singleFace: null,
          livenessScore: null,
          faceTemplateId: null,
          message: 'Private selfie saved for manual liveness review.',
        };
    return {
      success: true,
      onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId),
      livenessCheck,
      message: livenessCheck.message,
    };
  }

  createLivenessSession(companionId: string, consentAccepted: boolean) {
    const svc = this.livenessSessions ?? new LivenessSessionService();
    return svc.createSession(companionId, consentAccepted);
  }

  async verifyLivenessSession(
    companionId: string,
    sessionId: string,
    nonce: string,
    consentAccepted: boolean,
    imageUrl: string,
  ) {
    if (consentAccepted !== true) {
      throw new BadRequestException(
        'Explicit biometric capture consent is required.',
      );
    }
    const cleanUrl = String(imageUrl || '').trim();
    if (!cleanUrl) {
      throw new BadRequestException('A single front-camera selfie image URL is required.');
    }
    const svc = this.livenessSessions ?? new LivenessSessionService();
    const session = svc.consumeSession(companionId, sessionId, nonce);

    await this.prisma.companionKYC.upsert({
      where: { companionId },
      update: { selfieImageUrl: cleanUrl, selfieSubmittedAt: new Date() },
      create: { companionId, selfieImageUrl: cleanUrl, selfieSubmittedAt: new Date() },
    });

    // DOB age eligibility is computed strictly from verified ID/profile DOB — never visual estimation.
    const companion = await this.prisma.companion
      ?.findUnique?.({
        where: { id: companionId },
        select: { dateOfBirth: true },
      })
      .catch(() => null);
    const ageCheck = computeVerifiedAgeEligibility(companion?.dateOfBirth ?? null);

    const providerResult = this.faceVerification
      ? await this.faceVerification.verifyLiveSelfieLiveness(cleanUrl, companionId)
      : {
          configured: false,
          provider: 'manual_review',
          status: 'manual_review' as const,
          isLive: null,
          singleFace: null,
          livenessScore: null,
          faceTemplateId: null,
          message:
            'Automated anti-spoofing provider is not configured. Your selfie is queued for manual review.',
        };

    // Never approve production KYC from unconfigured/sandbox results.
    const status =
      providerResult.status === 'retry_required'
        ? 'retake_required'
        : providerResult.status === 'verified' && !session.isSandbox
          ? 'verified'
          : 'manual_review_required';

    return {
      success: true,
      sessionId: session.sessionId,
      selfieReceived: true,
      status,
      isLive: providerResult.isLive,
      singleFace: providerResult.singleFace,
      provider: providerResult.provider,
      providerConfigured: providerResult.configured,
      isSandbox: session.isSandbox,
      sandboxResultOnly: session.isSandbox,
      kycApproved: false,
      challengesIssued: session.challenges,
      ageCheck,
      onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId),
      livenessCheck: {
        ...providerResult,
        status,
      },
      message:
        session.isSandbox && providerResult.status === 'verified'
          ? 'Sandbox liveness check completed (not valid for production KYC approval).'
          : providerResult.message,
    };
  }

  // ─── POST /companion/kyc/address ─────────────────────────────────────────────
  // AddressVerificationScreen
  async saveAddress(companionId: string, dto: SaveAddressDto) {
    const line1 = String(dto.line1 || '').trim();
    const line2 = dto.line2 !== undefined ? String(dto.line2).trim() : undefined;
    const city = String(dto.city || '').trim();
    const state = String(dto.state || '').trim();
    const pinCode = String(dto.pinCode || '').trim();
    if (line1.length < 3 || line1.length > 100) {
      throw new BadRequestException('Address line 1 must be between 3 and 100 characters.');
    }
    if (line2 !== undefined && line2.length > 100) {
      throw new BadRequestException('Address line 2 must be 100 characters or fewer.');
    }
    if (city.length < 2 || city.length > 100) {
      throw new BadRequestException('Enter a valid city name (2–100 characters).');
    }
    if (state.length < 2 || state.length > 100) {
      throw new BadRequestException('Enter a valid state name (2–100 characters).');
    }
    if (!isValidPinCode(pinCode)) {
      throw new BadRequestException('Enter a valid 6-digit Indian PIN code.');
    }
    await this.prisma.companionKYC.upsert({
      where: { companionId },
      update: {
        addressLine1: line1,
        addressLine2: line2,
        addressCity: city,
        addressState: state,
        addressPinCode: pinCode,
        addressType: dto.addressType,
        addressIdMatch: dto.idMatch,
        addressDocumentType: dto.addressDocumentType || dto.documentType,
        addressDocumentUrl: dto.addressDocumentUrl || dto.proofUrl,
        addressSubmittedAt: new Date(),
      },
      create: {
        companionId,
        addressLine1: line1,
        addressLine2: line2,
        addressCity: city,
        addressState: state,
        addressPinCode: pinCode,
        addressType: dto.addressType,
        addressIdMatch: dto.idMatch,
        addressDocumentType: dto.addressDocumentType || dto.documentType,
        addressDocumentUrl: dto.addressDocumentUrl || dto.proofUrl,
        addressSubmittedAt: new Date(),
      },
    });
    return { success: true, onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId), message: 'Address details saved successfully.' };
  }

  // ─── POST /companion/kyc/upi ─────────────────────────────────────────────────
  // UPIDetailsScreen
  async saveUpi(companionId: string, dto: SaveUpiDto) {
    const cleanedUpi = dto.upiId?.trim().toLowerCase();
    if (cleanedUpi && !isValidUpiId(cleanedUpi)) {
      throw new BadRequestException('Enter a valid UPI ID (e.g. yourname@okaxis).');
    }
    const rawUpi = cleanedUpi || dto.maskedUpi?.trim() || '';
    if (!rawUpi) {
      throw new BadRequestException('UPI ID is required.');
    }
    const maskedUpi = dto.maskedUpi?.trim() || (() => {
      if (!rawUpi.includes('@')) return rawUpi;
      const [user, handle] = rawUpi.split('@');
      if (user.length <= 2) return `${user.slice(0, 1)}••@${handle}`;
      return `${user.slice(0, 2)}••••@${handle}`;
    })();

    await this.prisma.companionKYC.upsert({
      where: { companionId },
      update: {
        maskedUpi,
        upiPayoutLabel: dto.payoutLabel?.trim() || undefined,
        upiIsPrimary: dto.isPrimary ?? true,
      },
      create: {
        companionId,
        maskedUpi,
        upiPayoutLabel: dto.payoutLabel?.trim() || undefined,
        upiIsPrimary: dto.isPrimary ?? true,
      },
    });
    return { success: true, onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId), message: 'UPI details saved.' };
  }

  // ─── POST /companion/kyc/upi/verify ──────────────────────────────────────────
  // Cashfree Secure ID VPA verification V2 — raw VPA never persisted or logged.
  async verifyUpi(companionId: string, dto: VerifyUpiDto) {
    if (!dto?.consentAccepted) {
      throw new BadRequestException('Explicit consent is required to verify your UPI ID.');
    }
    const cleanedUpi = String(dto?.upiId || '').trim().toLowerCase();
    if (!isValidUpiId(cleanedUpi)) {
      throw new BadRequestException('Enter a valid UPI ID (e.g. yourname@okaxis).');
    }

    if (!this.cashfreeSecureId?.hasCashfreeConfig()) {
      throw new ServiceUnavailableException(
        'UPI verification provider is not configured. Your UPI ID remains unverified.',
      );
    }

    const [existingKyc, companion] = await Promise.all([
      this.prisma.companionKYC.findUnique?.({
        where: { companionId },
        select: {
          bankHolderName: true,
          maskedUpi: true,
          declarationConsents: true,
        },
      }),
      this.prisma.companion?.findUnique?.({
        where: { id: companionId },
        select: { displayName: true },
      }),
    ]);

    const result = await this.cashfreeSecureId.verifyUpiVpa({
      vpa: cleanedUpi,
      name: dto.name?.trim() || existingKyc?.bankHolderName || companion?.displayName || undefined,
      merchantUserId: companionId,
      consentAccepted: true,
    });

    const [user, handle] = cleanedUpi.split('@');
    const maskedUpi =
      user.length <= 2
        ? `${user.slice(0, 1)}••@${handle}`
        : `${user.slice(0, 2)}••••@${handle}`;

    const consents = (existingKyc?.declarationConsents as Record<string, any>) || {};
    const prevUpiMeta = consents.upiVerification as Record<string, any> | undefined;
    // Strict sandbox isolation: sandbox validation NEVER promotes live upiVerified = true.
    const shouldPromoteLiveVerified = !result.isSandbox && result.valid;
    const persistedUpiVerified = shouldPromoteLiveVerified
      ? true
      : Boolean(prevUpiMeta?.verified === true && prevUpiMeta?.isSandbox === false);

    const upiMeta = {
      provider: result.provider,
      environment: result.environment,
      isSandbox: result.isSandbox,
      verified: persistedUpiVerified,
      sandboxVerified: result.isSandbox && result.valid,
      status: result.status,
      verificationId: result.verificationId,
      referenceId: result.referenceId,
      nameAtBank: result.nameAtBank,
      bankAccountMasked: result.bankAccountMasked,
      ifsc: result.ifsc,
      checkedAt: new Date().toISOString(),
    };

    await this.prisma.companionKYC.upsert?.({
      where: { companionId },
      update: {
        maskedUpi,
        upiPayoutLabel: dto.payoutLabel?.trim() || undefined,
        declarationConsents: { ...consents, upiVerification: upiMeta },
      },
      create: {
        companionId,
        maskedUpi,
        upiPayoutLabel: dto.payoutLabel?.trim() || undefined,
        declarationConsents: { upiVerification: upiMeta },
      },
    });

    const onboardingStatus = await this.progressEngine.getOnboardingStatus(companionId);
    return {
      success: result.valid,
      provider: result.provider,
      environment: result.environment,
      isSandbox: result.isSandbox,
      upiVerified: persistedUpiVerified,
      sandboxVerified: result.isSandbox && result.valid,
      maskedUpi,
      status: result.status,
      referenceId: result.referenceId,
      nameAtBank: result.nameAtBank,
      bankAccountMasked: result.bankAccountMasked,
      ifsc: result.ifsc,
      onboardingStatus,
      message: result.message,
    };
  }

  // ─── POST /companion/kyc/pan ─────────────────────────────────────────────────
  // PANTaxDetailsScreen
  async savePan(companionId: string, dto: SavePanDto) {
    const panName = String(dto.panName || '').trim();
    if (panName.length < 2 || panName.length > 100) {
      throw new BadRequestException('Enter the full name on your PAN card (2–100 characters).');
    }
    const cleanedPan = dto.panNumber?.trim().replace(/\s+/g, '').toUpperCase();
    if (cleanedPan && !isValidPan(cleanedPan)) {
      throw new BadRequestException('Enter a valid 10-character PAN (e.g. ABCDE1234F).');
    }
    const rawGst = dto.hasGST ? String(dto.gstNumber || '').trim().replace(/\s+/g, '').toUpperCase() : '';
    if (dto.hasGST) {
      if (!rawGst || !isValidGst(rawGst)) {
        throw new BadRequestException('Enter a valid 15-character GSTIN.');
      }
      if (cleanedPan && rawGst.slice(2, 12) !== cleanedPan) {
        throw new BadRequestException('GSTIN must match your entered PAN number (characters 3–12).');
      }
    }
    const rawPan = cleanedPan || dto.maskedPan?.trim().toUpperCase() || '';
    if (!rawPan) {
      throw new BadRequestException('PAN number is required.');
    }
    const maskedPan = dto.maskedPan?.trim().toUpperCase() || (rawPan.length >= 6 ? `${rawPan.slice(0, 4)}****${rawPan.slice(-2)}` : rawPan);

    await this.prisma.companionKYC.upsert({
      where: { companionId },
      update: {
        maskedPan,
        panName,
        taxResidency: dto.taxResidency?.trim() || 'India',
        hasGST: dto.hasGST ?? false,
        gstNumber: dto.hasGST ? rawGst : null,
      },
      create: {
        companionId,
        maskedPan,
        panName,
        taxResidency: dto.taxResidency?.trim() || 'India',
        hasGST: dto.hasGST ?? false,
        gstNumber: dto.hasGST ? rawGst : null,
      },
    });
    return { success: true, onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId), message: 'PAN details saved.' };
  }

  // ─── POST /companion/kyc/bank ────────────────────────────────────────────────
  // AddBankAccountScreen — only last 4 digits stored (privacy P0)
  async saveBank(companionId: string, dto: SaveBankDto) {
    const holderName = String(dto.holderName || '').trim();
    if (holderName.length < 2 || holderName.length > 100) {
      throw new BadRequestException('Account holder name must be between 2 and 100 characters.');
    }
    const ifsc = String(dto.ifsc || '').trim().toUpperCase();
    if (!isValidIfsc(ifsc)) {
      throw new BadRequestException('Enter a valid 11-character IFSC code (e.g. HDFC0001234).');
    }
    const cleanedAccount = dto.accountNumber?.replace(/\s+/g, '');
    if (cleanedAccount && !isValidBankAccount(cleanedAccount)) {
      throw new BadRequestException('Enter a valid bank account number (6 to 40 letters or digits).');
    }
    const rawAcc = cleanedAccount || dto.maskedAccount?.trim() || '';
    const maskedAccount = dto.maskedAccount?.trim() || (rawAcc.length >= 4 ? `••••${rawAcc.slice(-4)}` : rawAcc || '••••');
    const existingKyc = await this.prisma.companionKYC.findUnique?.({
      where: { companionId },
      select: {
        bankHolderName: true,
        bankIfsc: true,
        bankName: true,
        maskedBankAccount: true,
        bankAccountType: true,
        declarationConsents: true,
      },
    }).catch(() => null);
    const existingConsents =
      existingKyc?.declarationConsents &&
      typeof existingKyc.declarationConsents === 'object' &&
      !Array.isArray(existingKyc.declarationConsents)
        ? { ...(existingKyc.declarationConsents as Record<string, any>) }
        : {};
    // Reset stale bank verification metadata, IFSC lookup & fund account on ANY bank detail change.
    delete existingConsents.bankVerification;
    delete existingConsents.ifscLookup;
    if (existingConsents.razorpayX && typeof existingConsents.razorpayX === 'object') {
      const nextRpx = { ...existingConsents.razorpayX };
      delete nextRpx.bankFundAccountId;
      existingConsents.razorpayX = nextRpx;
    }

    // Free authoritative Razorpay IFSC bank/branch lookup (existence only — never proves account ownership).
    let ifscInfo: IfscLookupResult | null = null;
    let ifscLookupStatus: 'verified' | 'unavailable' | 'skipped' = 'skipped';
    if (this.ifscLookup) {
      try {
        ifscInfo = await this.ifscLookup.lookup(ifsc);
        ifscLookupStatus = 'verified';
        existingConsents.ifscLookup = {
          provider: ifscInfo.provider,
          ifsc: ifscInfo.ifsc,
          bank: ifscInfo.bank,
          branch: ifscInfo.branch,
          city: ifscInfo.city,
          state: ifscInfo.state,
          imps: ifscInfo.imps,
          neft: ifscInfo.neft,
          rtgs: ifscInfo.rtgs,
          upi: ifscInfo.upi,
          checkedAt: new Date().toISOString(),
        };
      } catch (err) {
        if (err instanceof BadRequestException) {
          throw err;
        }
        ifscLookupStatus = 'unavailable';
      }
    }

    const requestedBankName = dto.bankName?.trim();
    const resolvedBankName =
      ifscInfo?.bank && (!requestedBankName || requestedBankName.toLowerCase() === 'bank account')
        ? ifscInfo.bank
        : requestedBankName || ifscInfo?.bank || 'Bank Account';

    await this.prisma.companionKYC.upsert({
      where: { companionId },
      update: {
        bankHolderName: holderName,
        maskedBankAccount: maskedAccount,
        bankIfsc: ifsc,
        bankAccountType: dto.accountType ?? 'savings',
        bankName: resolvedBankName,
        // Strict rule: bankVerified=true ONLY via successful LIVE Cashfree BAV verification.
        bankVerified: false,
        razorpayFundAccountId: null,
        declarationConsents: existingConsents,
      },
      create: {
        companionId,
        bankHolderName: holderName,
        maskedBankAccount: maskedAccount,
        bankIfsc: ifsc,
        bankAccountType: dto.accountType ?? 'savings',
        bankName: resolvedBankName,
        bankVerified: false,
        declarationConsents: existingConsents,
      },
    });
    return {
      success: true,
      onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId),
      bankId: `bank-${companionId.slice(-8)}`,
      maskedAccount,
      bankName: resolvedBankName,
      ifsc,
      ifscLookupStatus,
      ifscDetails: ifscInfo
        ? {
            bank: ifscInfo.bank,
            branch: ifscInfo.branch,
            city: ifscInfo.city,
            state: ifscInfo.state,
            imps: ifscInfo.imps,
            neft: ifscInfo.neft,
            rtgs: ifscInfo.rtgs,
            upi: ifscInfo.upi,
            provider: ifscInfo.provider,
          }
        : null,
      bankVerified: false,
      sandboxVerified: false,
      verificationStatus: 'pending',
      message:
        ifscLookupStatus === 'verified'
          ? `Bank branch confirmed (${ifscInfo!.bank}${ifscInfo!.branch ? ` — ${ifscInfo!.branch}` : ''}). Complete bank account ownership verification before requesting withdrawals.`
          : 'Bank account saved. Complete Cashfree bank verification before requesting withdrawals.',
    };
  }

  // ─── POST /companion/kyc/bank/verify ─────────────────────────────────────────
  // BankAccountVerificationScreen — Cashfree BAV V2 sync with strict sandbox isolation
  async verifyBank(companionId: string, dto: VerifyBankDto) {
    if (this.cashfreeSecureId?.hasCashfreeConfig()) {
      const [existingKyc, companion] = await Promise.all([
        this.prisma.companionKYC.findUnique?.({
          where: { companionId },
          select: {
            bankHolderName: true,
            bankIfsc: true,
            bankName: true,
            bankVerified: true,
            maskedBankAccount: true,
            razorpayFundAccountId: true,
            declarationConsents: true,
          },
        }),
        this.prisma.companion?.findUnique?.({
          where: { id: companionId },
          select: { displayName: true, phone: true },
        }),
      ]);

      const bankAccount = dto?.bankAccount?.trim() || '';
      const ifsc = (dto?.ifsc || existingKyc?.bankIfsc || '').trim().toUpperCase();
      if (!bankAccount) {
        throw new BadRequestException(
          'Re-enter your bank account number to verify it live. Full account numbers are never stored on CoBuddy.',
        );
      }
      if (!ifsc) {
        throw new BadRequestException('IFSC code is required to verify your bank account.');
      }
      const normalizedAccount = bankAccount.replace(/\s+/g, '');
      const inputLast4 = normalizedAccount.slice(-4);
      const savedLast4 = String(existingKyc?.maskedBankAccount || '').replace(/\D/g, '').slice(-4);
      const savedIfsc = String(existingKyc?.bankIfsc || '').trim().toUpperCase();
      if (savedLast4 && savedLast4 !== inputLast4) {
        throw new BadRequestException(
          'Submitted bank account does not match your saved account ending digits. Save the updated account first before verifying.',
        );
      }
      if (savedIfsc && savedIfsc !== ifsc) {
        throw new BadRequestException(
          'Submitted IFSC does not match your saved bank account IFSC. Save the updated bank details first before verifying.',
        );
      }

      const result = await this.cashfreeSecureId.verifyBankAccountSync({
        bankAccount,
        ifsc,
        name: dto?.name?.trim() || existingKyc?.bankHolderName || companion?.displayName || undefined,
        phone: dto?.phone?.trim() || companion?.phone || undefined,
      });

      const resolvedHolderName =
        dto?.name?.trim() || existingKyc?.bankHolderName || companion?.displayName || '';
      const normalizedNameMatch = String(result.nameMatchResult || '').toUpperCase().trim();
      // Strict positive allowlist: missing, blank, or UNKNOWN name_match_result MUST NOT verify.
      const POSITIVE_NAME_MATCHES = new Set([
        'DIRECT_MATCH',
        'GOOD_PARTIAL_MATCH',
        'MODERATE_PARTIAL_MATCH',
      ]);
      const isNameEligible = POSITIVE_NAME_MATCHES.has(normalizedNameMatch);
      const hasNameMismatch = result.valid && !isNameEligible;
      const effectiveValid = result.valid && isNameEligible;
      const verificationStatus: 'verified' | 'sandbox_verified' | 'name_mismatch' | 'failed' =
        !result.isSandbox && effectiveValid
          ? 'verified'
          : result.isSandbox && effectiveValid
            ? 'sandbox_verified'
            : hasNameMismatch
              ? 'name_mismatch'
              : 'failed';

      // Keyed HMAC-SHA256 fingerprint binds verification strictly to this companion + destination without storing raw account numbers.
      const hmacSecret = (
        process.env.BANK_BINDING_SECRET ||
        process.env.JWT_SECRET ||
        process.env.INTERNAL_SERVICE_SECRET ||
        ''
      ).trim();
      if (process.env.NODE_ENV === 'production' && !hmacSecret) {
        throw new BadRequestException(
          'Server bank-binding secret is not configured. Verification cannot be finalized safely.',
        );
      }
      const accountBindingHash = crypto
        .createHmac('sha256', hmacSecret || 'dev-bank-binding-secret-only')
        .update(`${companionId}|${normalizedAccount}|${ifsc}|${resolvedHolderName.trim().toLowerCase()}`)
        .digest('hex');

      const consents = (existingKyc?.declarationConsents as Record<string, any>) || {};
      const bankMeta = {
        provider: result.provider,
        environment: result.environment,
        isSandbox: result.isSandbox,
        status: verificationStatus,
        verified: !result.isSandbox && effectiveValid,
        sandboxVerified: result.isSandbox && effectiveValid,
        accountStatus: result.accountStatus,
        accountStatusCode: result.accountStatusCode,
        referenceId: result.referenceId,
        bankName: result.bankName,
        nameMatchScore: result.nameMatchScore,
        nameMatchResult: result.nameMatchResult,
        bindingVersion: 'hmac-v1',
        accountBindingHash,
        destinationLast4: inputLast4,
        boundFundAccountId: existingKyc?.razorpayFundAccountId ?? null,
        maskedAccount: `••••${inputLast4}`,
        ifsc,
        checkedAt: new Date().toISOString(),
      };

      // Strict isolation: ONLY eligible, successful LIVE Cashfree result with owner-name match sets bankVerified = true.
      const shouldPromoteBankVerified = !result.isSandbox && effectiveValid;
      const persistedBankVerified = shouldPromoteBankVerified
        ? true
        : !result.isSandbox
          ? false
          : Boolean(existingKyc?.bankVerified && !result.isSandbox);

      const updateData: Record<string, unknown> = {
        declarationConsents: { ...consents, bankVerification: bankMeta },
      };
      if (!existingKyc?.maskedBankAccount) {
        updateData.maskedBankAccount = `••••${inputLast4}`;
      }
      if (!existingKyc?.bankIfsc) {
        updateData.bankIfsc = ifsc;
      }
      if (!existingKyc?.bankHolderName && (dto?.name?.trim() || companion?.displayName)) {
        updateData.bankHolderName = dto?.name?.trim() || companion?.displayName;
      }
      if (shouldPromoteBankVerified) {
        updateData.bankVerified = true;
        if (result.bankName) updateData.bankName = result.bankName;
      } else if (!result.isSandbox) {
        updateData.bankVerified = false;
      }

      // Atomic CAS update when record already exists so concurrent saveBank() edits invalidate stale verification results.
      if (existingKyc && typeof this.prisma.companionKYC.updateMany === 'function') {
        const casRes = await this.prisma.companionKYC.updateMany({
          where: {
            companionId,
            maskedBankAccount: existingKyc.maskedBankAccount ?? null,
            bankIfsc: existingKyc.bankIfsc ?? null,
          } as any,
          data: updateData as any,
        });
        if (!casRes.count) {
          throw new BadRequestException(
            'Bank details changed while verification was in progress. Please retry verification for the current saved account.',
          );
        }
      } else {
        await this.prisma.companionKYC.upsert?.({
          where: { companionId },
          update: updateData,
          create: {
            companionId,
            maskedBankAccount: `••••${inputLast4}`,
            bankIfsc: ifsc,
            bankHolderName: dto?.name?.trim() || companion?.displayName || null,
            bankName: result.bankName ?? 'Bank Account',
            bankVerified: shouldPromoteBankVerified,
            declarationConsents: { bankVerification: bankMeta },
          },
        });
      }

      if (shouldPromoteBankVerified) {
        await this.logCompletion(companionId, 'bank', 'BankAccountVerificationScreen');
      }

      const onboardingStatus = await this.progressEngine.getOnboardingStatus(companionId);
      const responseMessage = hasNameMismatch
        ? `Account holder name did not match bank records (${result.nameMatchResult}). Update your name or account details and retry.`
        : result.message;
      return {
        success: effectiveValid,
        provider: result.provider,
        environment: result.environment,
        isSandbox: result.isSandbox,
        bankVerified: persistedBankVerified,
        sandboxVerified: result.isSandbox && effectiveValid,
        verificationStatus,
        accountStatus: result.accountStatus,
        accountStatusCode: result.accountStatusCode,
        referenceId: result.referenceId,
        nameAtBank: result.nameAtBank,
        bankName: result.bankName,
        branch: result.branch,
        city: result.city,
        nameMatchScore: result.nameMatchScore,
        nameMatchResult: result.nameMatchResult,
        onboardingStatus,
        message: responseMessage,
      };
    }

    // Fail closed in ALL environments when Cashfree Secure ID is not configured.
    // Never write fake/local_sandbox verified statuses without an authoritative provider response.
    throw new ServiceUnavailableException(
      'Bank account verification provider is not configured. Your account remains pending verification.',
    );
  }

  // ─── POST /companion/kyc/emergency-contact ───────────────────────────────────
  // EmergencyContactSetupScreen
  async saveEmergencyContact(companionId: string, dto: { name: string; maskedPhone: string; relationship: string }) {
    await this.prisma.companionKYC.upsert({
      where: { companionId },
      update: {
        emergencyContactName: dto.name,
        emergencyContactMaskedPhone: dto.maskedPhone,
        emergencyContactRelationship: dto.relationship,
      },
      create: {
        companionId,
        emergencyContactName: dto.name,
        emergencyContactMaskedPhone: dto.maskedPhone,
        emergencyContactRelationship: dto.relationship,
      },
    });
    return { success: true, onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId), message: 'Emergency contact saved.' };
  }

  // ─── POST /companion/kyc/declaration ─────────────────────────────────────────
  // BackgroundDeclarationScreen — MERGES into declarationConsents so DigiLocker,
  // govtIdSandbox, bankVerification, and prior consent flags are never wiped.
  async saveDeclaration(companionId: string, dto: SaveDeclarationDto) {
    const { agreedAt, ...consents } = dto;
    const dateAgreed = agreedAt ? new Date(agreedAt) : new Date();
    const existing = await this.prisma.companionKYC.findUnique?.({
      where: { companionId },
      select: { declarationConsents: true },
    });
    const prevConsents =
      existing?.declarationConsents && typeof existing.declarationConsents === 'object' && !Array.isArray(existing.declarationConsents)
        ? (existing.declarationConsents as Record<string, any>)
        : {};
    const mergedConsents = { ...prevConsents, ...consents };

    await this.prisma.companionKYC.upsert({
      where: { companionId },
      update: {
        declarationAgreedAt: dateAgreed,
        declarationConsents: mergedConsents,
      },
      create: {
        companionId,
        declarationAgreedAt: dateAgreed,
        declarationConsents: mergedConsents,
      },
    });
    return { success: true, onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId), message: 'Declaration confirmed.' };
  }

  // ─── POST /companion/kyc/submit ──────────────────────────────────────────────
  // SubmitProfileForApprovalScreen — final submission
  async submitKyc(companionId: string) {
    const kyc = await this.prisma.companionKYC.findUnique({ where: { companionId } });
    if (!kyc) throw new BadRequestException('KYC data not found. Please complete all steps.');

    const currentCompanion = await this.prisma.companion.findUnique?.({
      where: { id: companionId },
      include: { categories: true, languages: true, serviceAreas: true },
    });

    await this.prisma.companionKYC.update({
      where: { companionId },
      data: { submittedAt: new Date() },
    });

    const updateData: any = {
      verificationStatus: 'pending_review',
      profileStatus: 'submitted',
    };

    // Only hydrate missing fields from draftData so stale drafts never overwrite fresh profile edits.
    if (kyc.draftData) {
      try {
        const draft = typeof kyc.draftData === 'string' ? JSON.parse(kyc.draftData) : kyc.draftData;
        if (!currentCompanion?.bio && draft.professionalBio) updateData.bio = draft.professionalBio;
        if (!currentCompanion?.city && draft.city) updateData.city = draft.city;
        if (!currentCompanion?.hourlyRate && draft.sessionRateINR) updateData.hourlyRate = draft.sessionRateINR;
        if (!currentCompanion?.sessionDuration && draft.sessionDurationMins) updateData.sessionDuration = draft.sessionDurationMins;

        if ((!currentCompanion?.languages || currentCompanion.languages.length === 0) && Array.isArray(draft.spokenLanguages) && draft.spokenLanguages.length > 0) {
          await this.prisma.companionLanguage.deleteMany({ where: { companionId } });
          await this.prisma.companionLanguage.createMany({
            data: draft.spokenLanguages.map((lang: string, i: number) => ({
              companionId,
              language: lang,
              isPrimary: i === 0,
            })),
          });
        }

        if ((!currentCompanion?.serviceAreas || currentCompanion.serviceAreas.length === 0) && Array.isArray(draft.broadAreas) && draft.broadAreas.length > 0) {
          await this.prisma.companionServiceArea.deleteMany({ where: { companionId } });
          await this.prisma.companionServiceArea.createMany({
            data: draft.broadAreas.map((area: string) => ({
              companionId,
              area,
            })),
          });
        }

        if ((!currentCompanion?.categories || currentCompanion.categories.length === 0) && Array.isArray(draft.experienceCategories) && draft.experienceCategories.length > 0) {
          const bundle = await this.masterData?.getBundle().catch(() => null);
          const resolvedCategories = Array.from(
            new Set<Category>(
              draft.experienceCategories
                .map((cat: string) => MasterDataService.resolveCategoryEnum(cat, bundle?.interests, true))
                .filter((cat): cat is Category => Boolean(cat)),
            ),
          );
          if (resolvedCategories.length > 0) {
            await this.prisma.companionCategory.deleteMany({ where: { companionId } });
            await this.prisma.companionCategory.createMany({
              data: resolvedCategories.map((category) => ({
                companionId,
                category,
              })),
              skipDuplicates: true,
            });
          }
        }
      } catch (e) {
        // Fallback if JSON parse fails
      }
    }

    await this.prisma.companion.update({
      where: { id: companionId },
      data: updateData,
    });

    // S2S Sync to Admin Verification Queue & Companion Applications pipeline
    const adminSync = {
      verificationQueue: false,
      applicationPipeline: false,
    };
    if (this.internalBridgeService) {
      try {
        const comp = await this.prisma.companion.findUnique({ where: { id: companionId } });
        const fullName = comp?.displayName || 'Companion';
        const nameParts = fullName.trim().split(/\s+/);
        const firstName = kyc.legalFirstName || nameParts[0] || 'Companion';
        const lastName = kyc.legalLastName || nameParts.slice(1).join(' ') || 'Partner';

        try {
          await this.internalBridgeService.syncVerificationCaseToAdmin({
            applicantId: companionId,
            applicantType: 'COMPANION',
            applicantName: comp?.displayName || `${firstName} ${lastName}`,
            applicantPhone: comp?.phone,
            cityName: comp?.city || 'Bengaluru',
            documentType: kyc.identityDocumentType || 'AADHAAR',
            idDocumentUrl: kyc.identityDocumentUrl || undefined,
            selfieUrl: kyc.selfieImageUrl || '',
            backgroundDeclarationUrl: (kyc.declarationConsents as any)?.declarationUrl || '',
            status: 'PENDING_MANUAL_REVIEW',
          });
          adminSync.verificationQueue = true;
        } catch (err: any) {
          this.logger.warn(`Admin verification queue sync failed for companion ${companionId}: ${err?.message || 'unknown error'}`);
        }

        try {
          await this.internalBridgeService.syncCompanionApplicationToAdmin({
            companionId,
            firstName,
            lastName,
            phone: comp?.phone || '',
            email: comp?.email || undefined,
            cityName: comp?.city || 'Bengaluru',
            applicationStatus: 'PENDING',
          });
          adminSync.applicationPipeline = true;
        } catch (err: any) {
          this.logger.warn(`Admin application pipeline sync failed for companion ${companionId}: ${err?.message || 'unknown error'}`);
        }
      } catch (err: any) {
        this.logger.warn(`Failed loading companion for Admin KYC sync (${companionId}): ${err?.message || 'unknown error'}`);
      }
    }

    return {
      success: true,
      adminSync,
      onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId),
      message: 'Your application has been submitted for review. We will notify you within 2–3 business days.',
      submittedAt: new Date().toISOString(),
    };
  }

  // ─── POST /companion/kyc/resubmit ────────────────────────────────────────────
  // ResubmitVerificationScreen — persists updated document URLs and syncs to Admin.
  async resubmitKyc(companionId: string, dto: { updatedDocuments?: string[] }) {
    const docs = Array.isArray(dto?.updatedDocuments)
      ? dto.updatedDocuments.filter((u): u is string => typeof u === 'string' && u.trim().length > 0).map((u) => u.trim())
      : [];
    const kycUpdate: any = {
      submittedAt: new Date(),
      rejectionReason: null,
      rejectedAt: null,
    };
    if (docs.length >= 1) kycUpdate.identityDocumentUrl = docs[0];
    if (docs.length >= 2) kycUpdate.identityDocumentBackUrl = docs[1];

    const updatedKyc = await this.prisma.companionKYC.update({
      where: { companionId },
      data: kycUpdate,
    });
    const comp = await this.prisma.companion.update({
      where: { id: companionId },
      data: { verificationStatus: 'pending_review', profileStatus: 'submitted' },
    });
    let adminSynced = false;
    if (this.internalBridgeService) {
      try {
        await this.internalBridgeService.syncVerificationCaseToAdmin({
          applicantId: companionId,
          applicantType: 'COMPANION',
          applicantName: comp?.displayName || 'Companion',
          applicantPhone: comp?.phone,
          cityName: comp?.city || undefined,
          documentType: updatedKyc?.identityDocumentType || 'AADHAAR',
          idDocumentUrl: updatedKyc?.identityDocumentUrl || docs[0] || '',
          selfieUrl: updatedKyc?.selfieImageUrl || '',
          status: 'PENDING_MANUAL_REVIEW',
        });
        adminSynced = true;
      } catch (err: any) {
        this.logger.warn(`Admin verification queue sync failed after resubmit (${companionId}): ${err?.message || 'unknown error'}`);
      }
    }
    return {
      success: true,
      adminSynced,
      onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId),
      message: 'Documents resubmitted for review.',
      submittedAt: new Date().toISOString(),
    };
  }

  // ─── POST /companion/onboarding/terms/accept ──────────────────────────────
  async acceptTerms(companionId: string) {
    const updated = await this.prisma.companion.update({
      where: { id: companionId },
      data: {
        termsAccepted: true,
        termsAcceptedAt: new Date(),
        boundariesAccepted: true,
      },
    });

    const onboardingStatus = await this.progressEngine.getOnboardingStatus(companionId);

    return {
      success: true,
      message: 'Terms and safety agreement accepted successfully.',
      termsAccepted: true,
      termsAcceptedAt: updated.termsAcceptedAt?.toISOString() || new Date().toISOString(),
      onboardingStatus,
      nextStep: onboardingStatus.currentStep || 'eligibility',
    };
  }
}
