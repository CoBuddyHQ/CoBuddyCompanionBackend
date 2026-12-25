import { Module } from '@nestjs/common';
import { KycController } from './kyc.controller';
import { DigiLockerReturnController } from './digilocker-return.controller';
import { KycService } from './kyc.service';
import { ProgressEngineService } from './progress-engine.service';
import { FaceVerificationService } from './face-verification.service';
import { LivenessSessionService } from './liveness-session.service';
import { CashfreeSecureIdService } from './cashfree-secure-id.service';
import { IfscLookupService } from './ifsc-lookup.service';
import { InternalModule } from '../internal/internal.module';
import { MasterDataModule } from '../master-data/master-data.module';

@Module({ 
  imports: [InternalModule, MasterDataModule],
  controllers: [KycController, DigiLockerReturnController], 
  providers: [KycService, ProgressEngineService, FaceVerificationService, LivenessSessionService, CashfreeSecureIdService, IfscLookupService],
  exports: [KycService, ProgressEngineService, FaceVerificationService, LivenessSessionService, CashfreeSecureIdService, IfscLookupService]
})
export class KycModule {}
