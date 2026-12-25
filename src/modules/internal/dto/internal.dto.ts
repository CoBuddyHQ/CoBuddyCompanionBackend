import { IsString, IsNotEmpty, IsOptional, IsNumber, IsDateString, IsBoolean, IsArray, Min, Max, IsIn } from 'class-validator';
import { Type } from 'class-transformer';

export class CreateInternalBookingRequestDto {
  @IsString()
  @IsNotEmpty()
  bookingId!: string;

  @IsString()
  @IsNotEmpty()
  companionId!: string;

  @IsString()
  @IsNotEmpty()
  customerId!: string;

  @IsString()
  @IsOptional()
  customerInitials?: string;

  @IsNumber()
  @Min(0)
  @Max(100)
  @IsOptional()
  customerTrustScore?: number;

  @IsBoolean()
  customerVerified!: boolean;

  @IsBoolean()
  @IsIn([true])
  customerSafetyConsent!: true;

  @IsString()
  @IsNotEmpty()
  category!: string;

  @IsString()
  @IsNotEmpty()
  venueName!: string;

  @IsString()
  @IsOptional()
  venueArea?: string;

  @IsString()
  @IsOptional()
  venueCity?: string;

  @IsString()
  @IsOptional()
  venueType?: string;

  @IsString()
  @IsOptional()
  venueMeetingPoint?: string;

  @IsString()
  @IsOptional()
  venueLandmark?: string;

  @IsDateString()
  @IsNotEmpty()
  proposedStart!: string;

  @IsDateString()
  @IsNotEmpty()
  proposedEnd!: string;

  @IsNumber()
  @Min(1)
  @Max(480)
  durationMinutes!: number;

  @IsString()
  @IsOptional()
  language?: string;

  @IsNumber()
  @Min(0.01)
  estimatedEarning!: number;

  @IsString()
  @IsOptional()
  customerNote?: string;

  @IsDateString()
  @IsOptional()
  expiresAt?: string;
}

export class InternalCompanionQueryDto {
  @IsString()
  @IsOptional()
  city?: string;

  @IsString()
  @IsOptional()
  category?: string;

  @IsString()
  @IsOptional()
  gender?: string;

  @IsString()
  @IsOptional()
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  minRating?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  maxPrice?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @Max(500)
  maxDistance?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;

  @IsOptional()
  isOnline?: boolean | string;

  @IsOptional()
  @IsIn(['book_now', 'scheduled'])
  bookingMode?: 'book_now' | 'scheduled';

  @IsOptional()
  page?: number;

  @IsOptional()
  limit?: number;
}

export class CreateInternalReviewDto {
  @IsString()
  @IsNotEmpty()
  bookingId!: string;

  @IsString()
  @IsOptional()
  sessionId?: string;

  @IsString()
  @IsNotEmpty()
  customerId!: string;

  @IsString()
  @IsOptional()
  customerInitials?: string;

  @IsNumber()
  @Min(1)
  @Max(5)
  rating!: number;

  @IsString()
  @IsOptional()
  comment?: string;

  @IsString()
  @IsOptional()
  text?: string;

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  tags?: string[];

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  highlights?: string[];

  @IsNumber()
  @IsOptional()
  punctuality?: number;

  @IsNumber()
  @IsOptional()
  communication?: number;

  @IsNumber()
  @IsOptional()
  behavior?: number;
}
