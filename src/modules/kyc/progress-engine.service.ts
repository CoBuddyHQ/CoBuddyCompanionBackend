import { Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { MasterDataService } from '../master-data/master-data.service';

export interface OnboardingStatus {
  profile: any;
  completedModules: string[];
  pendingModules: string[];
  completedSteps: string[];
  currentStep: string;
  nextStep: string;
  profileCompletion: number;
  resumeScreen: string;
  resumeRoute: string;
  draftStatus: string;
  verificationStatus: string;
  applicationStatus: string;
  idVerified: boolean;
  aadhaarKycDone: boolean;
  liveSelfieSaved: boolean;
  selfieSubmitted: boolean;
  livenessSubmitted: boolean;
  addressProofUploaded: boolean;
  bankVerified: boolean;
  kycApproved: boolean;
  kycStatusLabel: string;
  photoMatchStatus: 'not_ready' | 'manual_review' | 'matched' | 'retake_required';
  pendingReviewReason: string | null;
  lastUpdated: string;
  hasStarted: boolean;   // true when completedModules.length > 0
  termsAccepted: boolean;
  termsAcceptedAt?: string | null;
  kycSummary: {
    overallStatus: 'verified' | 'pending_review' | 'rejected' | 'incomplete' | 'not_started';
    isSandbox: boolean;
    rejectionReason: string | null;
    submittedAt: string | null;
    approvedAt: string | null;
    rejectedAt: string | null;
    payoutReady: boolean;
    remainingSteps: string[];
    steps: {
      identity: { status: 'verified' | 'submitted' | 'rejected' | 'not_started'; documentType: string | null; maskedValue: string | null; label: string };
      selfie: { status: 'verified' | 'submitted' | 'not_started'; hasLiveness: boolean; label: string };
      pan: { status: 'verified' | 'submitted' | 'not_started'; maskedValue: string | null; label: string };
      bank: { status: 'verified' | 'pending' | 'not_started'; bankName: string | null; maskedValue: string | null; label: string };
      upi: { status: 'submitted' | 'not_started'; maskedValue: string | null; label: string };
    };
  };
}

@Injectable()
export class ProgressEngineService {
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly masterData?: MasterDataService,
  ) {}

  // List of all required modules in logical linear order
  private readonly MODULES = [
    { id: 'eligibility', route: 'CPN_022_EligibilityConfirmation' },
    { id: 'basic_details', route: 'CPN_023_BasicDetails' },
    { id: 'bio', route: 'CPN_024_BioIntroduction' },
    { id: 'interests', route: 'CPN_027_InterestsPersonality' },
    { id: 'categories', route: 'CPN_026_ExperienceCategories' },
    { id: 'languages', route: 'CPN_034_LanguagesSelection' },
    { id: 'photo', route: 'CPN_035_ProfilePhotoUpload' },
    { id: 'declaration', route: 'CPN_025_BackgroundDeclaration' },
    { id: 'work_preference', route: 'CPN_028_WorkPreference' },
    { id: 'service_area', route: 'CPN_029_CityServiceArea' },
    { id: 'service_style', route: 'CPN_030_ServiceStylePreferences' },
    { id: 'public_venue', route: 'CPN_031_PublicVenuePreference' },
    { id: 'boundaries', route: 'CPN_032_BoundariesSafety' },
    { id: 'government_id', route: 'CPN_036_GovernmentIDType' },
    { id: 'selfie', route: 'CPN_038_SelfieCapture' },
    { id: 'address', route: 'CPN_040_AddressVerification' },
    { id: 'pricing', route: 'CPN_033_CompanionPricing' },
    { id: 'pan', route: 'CPN_041_PANTaxDetails' },
    { id: 'bank', route: 'CPN_042_AddBankAccount' },
    { id: 'upi', route: 'CPN_044_UPIDetails' },
  ];

  async getOnboardingStatus(companionId: string): Promise<OnboardingStatus> {
    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      include: {
        categories: true,
        languages: true,
        galleryPhotos: true,
        serviceAreas: true,
      },
    });

    let kyc = await this.prisma.companionKYC.findUnique({
      where: { companionId },
    });

    if (!kyc) {
      kyc = await this.prisma.companionKYC.create({ data: { companionId } });
    }

    const completedModules: string[] = [];
    const pendingModules: string[] = [];

    // Evaluate each module based on ACTUAL db presence and published selection/pricing limits
    const bundle = await this.masterData?.getBundle?.().catch(() => null);
    const catLimits = bundle?.systemConfig?.companionCategorySelectionLimits;
    const minCats = Number.isInteger(Number(catLimits?.min)) && Number(catLimits?.min) >= 1 ? Number(catLimits.min) : 1;
    const maxCats = Number.isInteger(Number(catLimits?.max)) && Number(catLimits?.max) >= minCats ? Number(catLimits.max) : 3;
    const areaLimits = bundle?.systemConfig?.companionServiceAreaLimits;
    const maxAreas = Number.isInteger(Number(areaLimits?.max)) && Number(areaLimits?.max) >= 1 ? Number(areaLimits.max) : null;
    const rateLimits = bundle?.systemConfig?.pricing?.baseHourlyRateLimit;
    const minRate = rateLimits && Number.isFinite(Number(rateLimits.min)) ? Number(rateLimits.min) : null;
    const maxRate = rateLimits && Number.isFinite(Number(rateLimits.max)) ? Number(rateLimits.max) : null;

    const checkModule = (id: string, isComplete: boolean) => {
      if (isComplete) completedModules.push(id);
      else pendingModules.push(id);
    };

    const consents = (kyc.declarationConsents as any) || {};

    // 1. Eligibility confirmation
    const isEligible = !!(consents.eligibilityConfirmed || companion?.termsAccepted || companion?.boundariesAccepted);
    checkModule('eligibility', isEligible);

    // 2. Basic details
    checkModule('basic_details', !!(companion?.dateOfBirth && companion?.gender && companion?.displayName));

    // 3. Bio introduction
    checkModule('bio', !!(companion?.bio && companion.bio.trim().length >= 50));

    // 4. Interests & personality
    checkModule('interests', !!(companion?.interestTags && companion.interestTags.length > 0));

    // 5. Experience categories (must respect min/max published limits)
    const catCount = companion?.categories?.length ?? 0;
    checkModule('categories', catCount >= minCats && catCount <= maxCats);

    // 6. Spoken languages
    checkModule('languages', !!(companion?.languages && companion.languages.length > 0));

    // 7. Profile photo
    checkModule('photo', !!(companion?.photoUrl));

    // 8. Background declaration
    const isDeclarationDone = !!(kyc.declarationAgreedAt && (consents.noCriminalRecord !== undefined || consents.accurate_info !== undefined || Object.keys(consents).length >= 4));
    checkModule('declaration', isDeclarationDone);

    // 9. Work preferences
    const hasWorkPrefs = companion?.workPreferences && Object.keys(companion.workPreferences).length > 0;
    checkModule('work_preference', !!hasWorkPrefs);

    // 10. Service areas (must stay within max published limit when configured)
    const areaCount = companion?.serviceAreas?.length ?? 0;
    checkModule('service_area', areaCount > 0 && (maxAreas === null || areaCount <= maxAreas));

    // 11. Communication & style preferences
    const hasCommPrefs = companion?.commActivityPrefs && Object.keys(companion.commActivityPrefs).length > 0;
    checkModule('service_style', !!hasCommPrefs);

    // 12. Public venue preferences
    checkModule('public_venue', !!(companion?.venuePreferences && companion.venuePreferences.length > 0));

    // 13. Boundaries & safety rules
    checkModule('boundaries', !!(companion?.boundariesAccepted));

    // 14. Government ID (Aadhaar / Passport / etc.)
    checkModule('government_id', !!(kyc.identityDocumentUrl || kyc.identitySubmittedAt));

    // 15. Selfie & liveness (single live private selfie — never forces a second video capture)
    checkModule('selfie', !!(kyc.selfieImageUrl || kyc.selfieSubmittedAt));

    // 16. Residential address (text saved; proof upload tracked separately)
    const addressProofUploaded = Boolean(kyc.addressDocumentUrl);
    checkModule('address', !!(addressProofUploaded || (kyc.addressLine1 && kyc.addressCity && kyc.addressPinCode)));

    // 17. Companion pricing (must stay within published hourly rate bounds)
    const hourlyRate = Number(companion?.hourlyRate ?? 0);
    const rateValid =
      hourlyRate > 0 &&
      (minRate === null || hourlyRate >= minRate) &&
      (maxRate === null || hourlyRate <= maxRate);
    checkModule('pricing', rateValid);

    // 18. PAN Tax details
    checkModule('pan', !!(kyc.maskedPan));

    // 19. Bank account details submitted (keeps kyc.bankVerified strictly false until verified)
    const bankVerified = Boolean(kyc.bankVerified);
    checkModule('bank', !!(kyc.maskedBankAccount && (kyc.bankIfsc || bankVerified)));

    // 20. UPI (optional, never blocks progress)
    checkModule('upi', true);

    const mandatoryModulesCount = this.MODULES.filter(m => m.id !== 'upi').length;
    const completedMandatoryCount = completedModules.filter(m => m !== 'upi').length;
    const profileCompletion = Math.min(100, Math.round((completedMandatoryCount / mandatoryModulesCount) * 100));

    // Find the first pending module to set as resume step
    const firstPendingId = this.MODULES.find(m => pendingModules.includes(m.id))?.id || null;
    const resumeModuleDef = this.MODULES.find(m => m.id === firstPendingId) || { route: 'CPN_048_ApplicationReviewInfo' };

    let resumeRoute = resumeModuleDef.route;
    // Aadhaar OTP flow never forces a separate document photo upload (CPN_037) just because identityDocumentUrl is empty.
    if (firstPendingId === 'government_id') {
      resumeRoute = 'CPN_036_GovernmentIDType';
    } else if (firstPendingId === 'selfie' && (kyc.selfieImageUrl || kyc.selfieSubmittedAt) && !kyc.selfieVideoUrl) {
      resumeRoute = 'CPN_039_LivenessDetection';
    } else if (firstPendingId === 'bank' && kyc.maskedBankAccount && !kyc.bankIfsc && !kyc.bankVerified) {
      resumeRoute = 'CPN_043_BankAccountVerification';
    }

    const currentStep = firstPendingId || 'completed';
    const currIdx = this.MODULES.findIndex(m => m.id === currentStep);
    const nextStep = (currIdx >= 0 && currIdx < this.MODULES.length - 1) ? this.MODULES[currIdx + 1].id : 'done';

    const actualProfileStatus = companion?.profileStatus || 'draft';
    const verificationStatus = companion?.verificationStatus || 'not_started';
    const kycApproved =
      verificationStatus === 'approved' ||
      actualProfileStatus === 'published' ||
      actualProfileStatus === 'approved';
    const isSubmitted =
      actualProfileStatus === 'submitted' ||
      actualProfileStatus === 'under_review' ||
      actualProfileStatus === 'published' ||
      actualProfileStatus === 'approved';
    const aadhaarKycDone = Boolean(kyc.identitySubmittedAt);
    const idVerified = aadhaarKycDone;
    const selfieSubmitted = Boolean(kyc.selfieImageUrl || kyc.selfieSubmittedAt);
    const liveSelfieSaved = selfieSubmitted;
    const livenessSubmitted = Boolean(kyc.selfieVideoUrl);
    const hasPublicPhotos = Boolean(companion?.photoUrl || (companion?.galleryPhotos && companion.galleryPhotos.length > 0));
    const photoMatchStatus: 'not_ready' | 'manual_review' | 'matched' | 'retake_required' =
      !liveSelfieSaved || !hasPublicPhotos
        ? 'not_ready'
        : kycApproved
          ? 'matched'
          : 'manual_review';
    const isAwaitingAdminReview =
      verificationStatus === 'pending_review' ||
      actualProfileStatus === 'submitted' ||
      actualProfileStatus === 'under_review';
    const kycStatusLabel = kycApproved
      ? 'KYC Done · Approved'
      : verificationStatus === 'rejected'
        ? 'Action required'
        : !aadhaarKycDone
          ? 'ID verification pending'
          : !liveSelfieSaved
            ? 'KYC Done · Selfie pending'
            : !hasPublicPhotos
              ? 'KYC Done · Add profile & gallery photos'
              : isAwaitingAdminReview
                ? 'KYC Submitted · Admin review pending'
                : 'KYC Done · Photo match under review';
    const pendingReviewReason = kycApproved
      ? null
      : verificationStatus === 'rejected'
        ? (((kyc as any).rejectionReason as string | undefined) || 'Verification rejected. Please review and resubmit.')
        : !aadhaarKycDone
          ? 'ID verification is pending.'
          : !liveSelfieSaved
            ? 'KYC Done · Selfie pending. Complete your one-time private live selfie.'
            : !hasPublicPhotos
              ? 'Upload your profile photo (and up to 9 gallery photos) for photo match.'
              : isAwaitingAdminReview
                ? 'Your identity and selfie are submitted and awaiting Admin final review.'
                : 'Photos are queued for manual review against your private selfie (no repeat Aadhaar KYC required).';

    const isSandbox = Boolean(
      (process.env.CASHFREE_SECURE_ID_BASE_URL || '').toLowerCase().includes('sandbox') ||
      (process.env.NODE_ENV !== 'production' && process.env.ALLOW_SIMULATED_PAYMENTS === 'true'),
    );
    const overallStatus: OnboardingStatus['kycSummary']['overallStatus'] = kycApproved
      ? 'verified'
      : verificationStatus === 'rejected'
        ? 'rejected'
        : isAwaitingAdminReview
          ? 'pending_review'
          : aadhaarKycDone || liveSelfieSaved || Boolean(kyc.maskedPan) || Boolean(kyc.maskedBankAccount)
            ? 'incomplete'
            : 'not_started';
    const remainingSteps: string[] = [];
    if (!aadhaarKycDone) remainingSteps.push('Government ID (Aadhaar / PAN / Driving Licence)');
    if (!liveSelfieSaved) remainingSteps.push('Live Selfie & Liveness Check');
    if (!kyc.maskedPan) remainingSteps.push('PAN Tax Details');
    if (!kyc.addressLine1 || !kyc.addressCity || !kyc.addressPinCode) remainingSteps.push('Residential Address');
    if (!isDeclarationDone) remainingSteps.push('Background Declaration');
    const safeRejection =
      verificationStatus === 'rejected' && typeof (kyc as any).rejectionReason === 'string'
        ? (kyc as any).rejectionReason.trim().slice(0, 300) || 'Verification rejected. Please review and resubmit.'
        : null;
    const maskedIdLabel = kyc.identityDocumentType
      ? `${String(kyc.identityDocumentType).replace(/_/g, ' ')} submitted`
      : null;

    return {
      profile: companion,
      completedModules,
      pendingModules,
      completedSteps: completedModules,
      currentStep,
      nextStep,
      profileCompletion,
      resumeScreen: resumeRoute,
      resumeRoute: resumeRoute,
      draftStatus: actualProfileStatus,
      verificationStatus,
      applicationStatus: isSubmitted ? actualProfileStatus : 'draft',
      idVerified,
      aadhaarKycDone,
      liveSelfieSaved,
      selfieSubmitted,
      livenessSubmitted,
      addressProofUploaded,
      bankVerified,
      kycApproved,
      kycStatusLabel,
      photoMatchStatus,
      pendingReviewReason,
      lastUpdated: new Date().toISOString(),
      hasStarted: completedModules.length > 0,
      termsAccepted: companion?.termsAccepted ?? false,
      termsAcceptedAt: companion?.termsAcceptedAt?.toISOString() ?? null,
      kycSummary: {
        overallStatus,
        isSandbox,
        rejectionReason: safeRejection,
        submittedAt: (kyc as any).submittedAt?.toISOString?.() ?? null,
        approvedAt: (kyc as any).approvedAt?.toISOString?.() ?? null,
        rejectedAt: (kyc as any).rejectedAt?.toISOString?.() ?? null,
        payoutReady: bankVerified,
        remainingSteps,
        steps: {
          identity: {
            status: kycApproved && aadhaarKycDone
              ? 'verified'
              : verificationStatus === 'rejected'
                ? 'rejected'
                : aadhaarKycDone
                  ? 'submitted'
                  : 'not_started',
            documentType: kyc.identityDocumentType || null,
            maskedValue: maskedIdLabel,
            label: kycApproved && aadhaarKycDone
              ? 'Verified'
              : verificationStatus === 'rejected'
                ? 'Action required'
                : aadhaarKycDone
                  ? 'Submitted'
                  : 'Not started',
          },
          selfie: {
            status: kycApproved && liveSelfieSaved
              ? 'verified'
              : liveSelfieSaved
                ? 'submitted'
                : 'not_started',
            hasLiveness: livenessSubmitted,
            label: kycApproved && liveSelfieSaved
              ? 'Verified'
              : liveSelfieSaved
                ? (livenessSubmitted ? 'Liveness submitted' : 'Selfie received')
                : 'Not started',
          },
          pan: {
            status: kycApproved && kyc.maskedPan
              ? 'verified'
              : kyc.maskedPan
                ? 'submitted'
                : 'not_started',
            maskedValue: kyc.maskedPan || null,
            label: kyc.maskedPan ? (kycApproved ? 'Verified' : 'Submitted') : 'Not provided',
          },
          bank: {
            status: bankVerified ? 'verified' : kyc.maskedBankAccount ? 'pending' : 'not_started',
            bankName: kyc.bankName || null,
            maskedValue: kyc.maskedBankAccount || null,
            label: bankVerified ? 'Verified for payouts' : kyc.maskedBankAccount ? 'Pending verification' : 'Not linked',
          },
          upi: {
            status: kyc.maskedUpi ? 'submitted' : 'not_started',
            maskedValue: kyc.maskedUpi || null,
            label: kyc.maskedUpi ? 'Linked (masked)' : 'Not linked (optional)',
          },
        },
      },
    };
  }
}
