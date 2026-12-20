import {
  IsString,
  IsNotEmpty,
  Matches,
  IsOptional,
  IsNumberString,
  Length,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

const trimStr = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class SendOtpDto {
  @ApiProperty({ example: '+919876543210', description: 'Phone number with country code' })
  @Transform(trimStr)
  @IsString()
  @IsNotEmpty()
  @Matches(/^\+[1-9]\d{7,14}$/, { message: 'Invalid phone number format' })
  phone: string;

  @ApiPropertyOptional({ example: 'device-uuid-123' })
  @IsOptional()
  @IsString()
  deviceId?: string;
}

export class VerifyOtpDto {
  @ApiProperty({ example: '+919876543210' })
  @Transform(trimStr)
  @IsString()
  @IsNotEmpty()
  @Matches(/^\+[1-9]\d{7,14}$/, { message: 'Invalid phone number format' })
  phone: string;

  @ApiProperty({ example: '123456' })
  @Transform(trimStr)
  @IsNumberString()
  @Length(6, 6, { message: 'OTP must be a 6-digit numeric code.' })
  otp: string;

  @ApiPropertyOptional({ example: 'device-uuid-123' })
  @IsOptional()
  @IsString()
  deviceId?: string;

  @ApiPropertyOptional({ example: 'iPhone 15 Pro' })
  @IsOptional()
  @IsString()
  deviceName?: string;
}

export class VerifyWidgetOtpDto extends SendOtpDto {
  @Transform(trimStr)
  @IsString()
  @Length(1, 8192)
  accessToken: string;
}

export class SetPinDto {
  @ApiProperty({ example: '4829' })
  @Transform(trimStr)
  @IsNumberString()
  @Length(4, 6)
  pin: string;

  @ApiPropertyOptional({ example: '4829' })
  @IsOptional()
  @Transform(trimStr)
  @IsNumberString()
  @Length(4, 6)
  confirmPin?: string;
}

export class VerifyPinDto {
  @ApiProperty({ example: '4829' })
  @Transform(trimStr)
  @IsNumberString()
  @Length(4, 6)
  pin: string;
}

export class RefreshTokenDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  refreshToken: string;
}

export class BiometricEnrollDto {
  @ApiProperty({ example: 'device-uuid-123' })
  @IsString()
  @IsNotEmpty()
  deviceId: string;

  @ApiProperty({ description: 'Public key for biometric verification' })
  @IsString()
  @IsNotEmpty()
  publicKey: string;
}

export class LogoutDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  deviceId?: string;
}
