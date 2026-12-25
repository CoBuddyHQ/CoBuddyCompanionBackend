import { IsString, IsOptional, IsDateString, IsEmail, IsBoolean, IsIn, IsObject, MinLength, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

const emptyStringToUndefined = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

export class BasicDetailsDto {
  @ApiPropertyOptional({ example: 'Aditi Sharma' })
  @Transform(emptyStringToUndefined)
  @IsOptional() @IsString()
  legalName?: string;

  @ApiPropertyOptional({ example: 'Aditi' })
  @Transform(emptyStringToUndefined)
  @IsOptional() @IsString()
  legalFirstName?: string;

  @ApiPropertyOptional({ example: 'Sharma' })
  @Transform(emptyStringToUndefined)
  @IsOptional() @IsString()
  legalLastName?: string;

  @ApiPropertyOptional({ example: 'Adi' })
  @Transform(emptyStringToUndefined)
  @IsOptional() @IsString()
  displayName?: string;

  @ApiPropertyOptional({ example: 'aditi@example.com' })
  @Transform(emptyStringToUndefined)
  @IsOptional() @IsEmail()
  email?: string;

  @ApiPropertyOptional({ example: '1995-08-15T00:00:00.000Z' })
  @Transform(emptyStringToUndefined)
  @IsOptional() @IsDateString()
  dateOfBirth?: string;

  @ApiPropertyOptional({ example: 'Female' })
  @IsOptional() @IsString()
  gender?: string;
}

export class SaveDeclarationDto {
  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  accurateInfo?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  accurate_info?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  publicVenueOnly?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  public_venue_only?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  professionalConduct?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  professional_conduct?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  noPrivateContact?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  no_private_contact?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  safetyPolicy?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  safety_policy?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  noMisrepresentation?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  no_misrepresentation?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  eligibilityConfirmed?: boolean;

  @ApiPropertyOptional({ example: '2023-01-01T00:00:00Z' })
  @IsOptional()
  @IsString()
  agreedAt?: string;
}

export class UpdateGovernmentIdTypeDto {
  @ApiProperty({ example: 'Aadhaar Card' })
  @IsString()
  documentType: string;
}

export class SubmitGovernmentIdDto {
  @ApiProperty({ example: 'Aadhaar Card' })
  @IsString()
  documentType: string;

  @ApiProperty({ example: 'https://bucket.s3.amazonaws.com/front.jpg' })
  @IsString()
  frontUrl: string;

  @ApiPropertyOptional({ example: 'https://bucket.s3.amazonaws.com/back.jpg' })
  @IsOptional() @IsString()
  backUrl?: string;
}

export class SubmitSelfieDto {
  @ApiProperty({ example: 'https://bucket.s3.amazonaws.com/selfie.jpg' })
  @IsString()
  imageUrl: string;

  @ApiPropertyOptional({ example: 'https://bucket.s3.amazonaws.com/liveness.mp4' })
  @IsOptional() @IsString()
  videoUrl?: string;
}

export class SaveAddressDto {
  @ApiProperty({ example: 'House/Flat no., Street, Area' })
  @IsString()
  line1: string;

  @ApiPropertyOptional({ example: 'Landmark, Colony' })
  @IsOptional() @IsString()
  line2?: string;

  @ApiProperty({ example: 'Mumbai' })
  @IsString()
  city: string;

  @ApiProperty({ example: 'Maharashtra' })
  @IsString()
  state: string;

  @ApiProperty({ example: '400001' })
  @IsString()
  pinCode: string;

  @ApiPropertyOptional({ example: 'current_residence' })
  @IsOptional() @IsString()
  addressType?: string;

  @ApiPropertyOptional({ example: true })
  @IsOptional() @IsBoolean()
  idMatch?: boolean;

  @ApiPropertyOptional({ example: 'Utility bill' })
  @IsOptional() @IsString()
  addressDocumentType?: string;

  @ApiPropertyOptional({ example: 'https://bucket.s3.amazonaws.com/proof.jpg' })
  @IsOptional() @IsString()
  addressDocumentUrl?: string;

  @ApiPropertyOptional({ example: 'Utility bill' })
  @IsOptional() @IsString()
  documentType?: string;

  @ApiPropertyOptional({ example: 'https://bucket.s3.amazonaws.com/proof.jpg' })
  @IsOptional() @IsString()
  proofUrl?: string;
}

export class SavePanDto {
  @ApiProperty({ example: 'JOHN DOE' })
  @IsString()
  panName: string;

  @ApiPropertyOptional({ example: 'SEQPS5533K' })
  @IsOptional() @IsString()
  panNumber?: string;

  @ApiPropertyOptional({ example: 'ABCXXXXX34F' })
  @IsOptional() @IsString()
  maskedPan?: string;

  @ApiPropertyOptional({ example: 'India' })
  @IsOptional() @IsString()
  taxResidency?: string;

  @ApiPropertyOptional({ example: false })
  @IsOptional() @IsBoolean()
  hasGST?: boolean;

  @ApiPropertyOptional({ example: '22AAAAA0000A1Z5' })
  @IsOptional() @IsString()
  gstNumber?: string;
}

export class SaveBankDto {
  @ApiProperty({ example: 'JOHN DOE' })
  @IsString()
  holderName: string;

  @ApiPropertyOptional({ example: '1234567890' })
  @IsOptional() @IsString()
  accountNumber?: string;

  @ApiPropertyOptional({ example: '4821' })
  @IsOptional() @IsString()
  maskedAccount?: string;

  @ApiProperty({ example: 'HDFC0001234' })
  @IsString()
  ifsc: string;

  @ApiPropertyOptional({ example: 'savings' })
  @IsOptional() @IsString()
  accountType?: string;

  @ApiPropertyOptional({ example: 'HDFC Bank' })
  @IsOptional() @IsString()
  bankName?: string;
}

export class VerifyBankDto {
  @ApiProperty({ example: 'bank-12345678' })
  @IsString()
  bankId: string;

  @ApiPropertyOptional({ description: 'Transient bank account number sent to Cashfree BAV V2; never stored in DB or logs.' })
  @IsOptional()
  @IsString()
  bankAccount?: string;

  @ApiPropertyOptional({ example: 'YESB0000262' })
  @IsOptional()
  @IsString()
  ifsc?: string;

  @ApiPropertyOptional({ example: 'John Doe' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ example: '9999999999' })
  @IsOptional()
  @IsString()
  phone?: string;
}

export class SaveUpiDto {
  @ApiPropertyOptional({ example: 'rahul@okaxis' })
  @IsOptional() @IsString()
  upiId?: string;

  @ApiPropertyOptional({ example: 'ra••••@okaxis' })
  @IsOptional() @IsString()
  maskedUpi?: string;

  @ApiPropertyOptional({ example: 'My Primary UPI' })
  @IsOptional() @IsString()
  payoutLabel?: string;

  @ApiPropertyOptional({ example: true })
  @IsOptional() @IsBoolean()
  isPrimary?: boolean;
}

export class VerifyUpiDto {
  @ApiProperty({ example: 'success@upi', description: 'Transient UPI VPA verified via Cashfree Secure ID; never stored raw in DB or logs.' })
  @IsString()
  upiId: string;

  @ApiPropertyOptional({ example: 'John Doe' })
  @IsOptional() @IsString()
  name?: string;

  @ApiPropertyOptional({ example: 'My Primary UPI' })
  @IsOptional() @IsString()
  payoutLabel?: string;

  @ApiProperty({ example: true })
  @IsBoolean()
  consentAccepted: boolean;
}

export type SupportedGovtIdType = 'AADHAAR' | 'PAN' | 'DRIVING_LICENCE';

export class InitiateGovtIdDto {
  @ApiProperty({ enum: ['AADHAAR', 'PAN', 'DRIVING_LICENCE'] })
  @IsIn(['AADHAAR', 'PAN', 'DRIVING_LICENCE'])
  documentType: SupportedGovtIdType;

  @ApiProperty({ description: 'Raw ID/VID entered by user; validated and masked server-side, never logged.' })
  @IsString()
  idNumber: string;

  @ApiPropertyOptional({ example: '1995-04-20', description: 'Required for Driving Licence record check (YYYY-MM-DD).' })
  @IsOptional()
  @IsString()
  dateOfBirth?: string;

  @ApiProperty({ example: true })
  @IsBoolean()
  consentAccepted: boolean;
}

export class VerifyGovtIdOtpDto {
  @ApiProperty({ enum: ['AADHAAR', 'PAN', 'DRIVING_LICENCE'] })
  @IsIn(['AADHAAR', 'PAN', 'DRIVING_LICENCE'])
  documentType: SupportedGovtIdType;

  @ApiProperty({ description: 'Provider-issued verification reference ID' })
  @IsString()
  referenceId: string;

  @ApiProperty({ description: '6-digit OTP sent to UIDAI-registered mobile; never logged.' })
  @IsString()
  otp: string;
}

export class StartDigiLockerDto {
  @ApiProperty({ example: true, description: 'Explicit user consent for DigiLocker verification.' })
  @IsBoolean()
  consentAccepted: boolean;

  @ApiPropertyOptional({ enum: ['AADHAAR', 'PAN', 'DRIVING_LICENCE', 'DRIVING_LICENSE'], default: 'AADHAAR' })
  @IsOptional()
  @IsIn(['AADHAAR', 'PAN', 'DRIVING_LICENCE', 'DRIVING_LICENSE'])
  documentType?: 'AADHAAR' | 'PAN' | 'DRIVING_LICENCE' | 'DRIVING_LICENSE';
}

export class CreateLivenessSessionDto {
  @ApiProperty({ example: true, description: 'Explicit biometric capture consent.' })
  @IsBoolean()
  consentAccepted: boolean;
}

export class VerifyLivenessSessionDto {
  @ApiProperty({ description: 'Server-issued liveness session ID.' })
  @IsString()
  sessionId: string;

  @ApiProperty({ description: 'Single-use server-issued nonce.' })
  @IsString()
  nonce: string;

  @ApiProperty({ description: 'Single uploaded front-camera selfie URL.' })
  @IsString()
  imageUrl: string;

  @ApiProperty({ example: true, description: 'Explicit biometric capture consent.' })
  @IsBoolean()
  consentAccepted: boolean;
}

const ALLOWED_DRAFT_STAGES = [
  'basic_details',
  'government_id',
  'govt_id',
  'selfie_capture',
  'liveness_detection',
  'address',
  'pan',
  'bank',
  'upi',
  'emergency_contact',
  'declaration',
  'profile_setup',
  'verification_hub',
  'review',
] as const;

export class SaveDraftDto {
  @ApiProperty({ enum: ALLOWED_DRAFT_STAGES })
  @Transform(emptyStringToUndefined)
  @IsString()
  @MaxLength(64)
  @IsIn(ALLOWED_DRAFT_STAGES)
  stage: string;

  @ApiPropertyOptional({ description: 'Optional small draft state payload (<= 16 KB JSON).' })
  @IsOptional()
  @IsObject()
  data?: Record<string, unknown>;
}

export class SaveEmergencyContactDto {
  @ApiProperty({ example: 'Rahul Sharma' })
  @Transform(emptyStringToUndefined)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name: string;

  @ApiProperty({ example: '••••••3210' })
  @Transform(emptyStringToUndefined)
  @IsString()
  @MinLength(6)
  @MaxLength(20)
  maskedPhone: string;

  @ApiProperty({ example: 'Parent' })
  @Transform(emptyStringToUndefined)
  @IsString()
  @MinLength(2)
  @MaxLength(50)
  relationship: string;
}
