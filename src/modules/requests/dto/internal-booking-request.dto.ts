import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsNumber,
  IsBoolean,
  IsDateString,
  Min,
  Max,
  IsIn,
} from 'class-validator';

export class CreateInternalBookingRequestDto {
  @IsString()
  @IsNotEmpty()
  bookingId: string;

  @IsOptional()
  @IsString()
  bookingRef?: string;

  @IsString()
  @IsNotEmpty()
  companionId: string;

  @IsString()
  @IsNotEmpty()
  customerId: string;

  @IsString()
  @IsNotEmpty()
  customerInitials: string;

  @IsNumber()
  @Min(0)
  @Max(100)
  @IsOptional()
  customerTrustScore?: number;

  @IsNumber()
  @Min(0)
  @IsOptional()
  customerSessionCount?: number;

  @IsBoolean()
  customerVerified!: boolean;

  @IsBoolean()
  @IsIn([true])
  customerSafetyConsent!: true;

  @IsString()
  @IsNotEmpty()
  category: string;

  @IsString()
  @IsNotEmpty()
  venueName: string;

  @IsOptional()
  @IsString()
  venueArea?: string;

  @IsOptional()
  @IsString()
  venueCity?: string;

  @IsOptional()
  @IsString()
  venueType?: string;

  @IsOptional()
  @IsString()
  venueMeetingPoint?: string;

  @IsOptional()
  @IsString()
  venueLandmark?: string;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  venueLat?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  venueLng?: number;

  @IsOptional()
  @IsString()
  slotId?: string;

  @IsOptional()
  @IsString()
  policyVersion?: string;

  @IsDateString()
  proposedStart: string;

  @IsDateString()
  proposedEnd: string;

  @IsNumber()
  @Min(60)
  @Max(480)
  durationMinutes: number;

  @IsOptional()
  @IsString()
  language?: string;

  @IsNumber()
  @Min(0.01)
  estimatedEarning!: number;

  @IsOptional()
  @IsString()
  customerNote?: string;

  @IsDateString()
  expiresAt: string;

  @IsOptional()
  @IsIn(['book_now', 'scheduled'])
  bookingMode?: 'book_now' | 'scheduled';

  @IsOptional()
  @IsNumber()
  @Min(5)
  @Max(120)
  paymentHoldMinutes?: number;
}

export class ModifyInternalBookingRequestDto {
  @IsOptional()
  @IsDateString()
  proposedStart?: string;

  @IsOptional()
  @IsDateString()
  proposedEnd?: string;

  @IsOptional()
  @IsNumber()
  @Min(60)
  @Max(480)
  durationMinutes?: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  venueName?: string;

  @IsOptional()
  @IsString()
  venueArea?: string;

  @IsOptional()
  @IsString()
  venueCity?: string;

  @IsOptional()
  @IsString()
  venueType?: string;

  @IsOptional()
  @IsString()
  venueMeetingPoint?: string;

  @IsOptional()
  @IsString()
  venueLandmark?: string;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  venueLat?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  venueLng?: number;

  @IsOptional()
  @IsString()
  slotId?: string;

  @IsOptional()
  @IsString()
  policyVersion?: string;

  @IsOptional()
  @IsString()
  estimatedEarning?: string;

  @IsOptional()
  @IsString()
  customerNote?: string;
}

export class RespondInternalCounterOfferDto {
  @IsIn(['accept', 'decline'])
  action!: 'accept' | 'decline';
}

export class SyncInternalPaymentStatusDto {
  @IsIn(['pending', 'paid', 'failed', 'refunded'])
  paymentStatus!: 'pending' | 'paid' | 'failed' | 'refunded';
}
