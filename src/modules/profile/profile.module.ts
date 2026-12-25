import { Module } from '@nestjs/common';
import { ProfileController } from './profile.controller';
import { PublicCompanionController } from './public-companion.controller';
import { InternalProfileChangeController } from './internal-profile-change.controller';
import { ProfileService } from './profile.service';
import { ProfileChangeRequestService } from './profile-change-request.service';
import { KycModule } from '../kyc/kyc.module';
import { InternalModule } from '../internal/internal.module';
import { MasterDataModule } from '../master-data/master-data.module';

@Module({
  imports: [KycModule, InternalModule, MasterDataModule],
  controllers: [ProfileController, PublicCompanionController, InternalProfileChangeController],
  providers: [ProfileService, ProfileChangeRequestService],
  exports: [ProfileService, ProfileChangeRequestService],
})
export class ProfileModule {}
