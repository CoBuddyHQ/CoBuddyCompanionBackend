import { Module } from '@nestjs/common';
import { KycController } from './kyc.controller';
import { KycService } from './kyc.service';
import { ProgressEngineService } from './progress-engine.service';
import { InternalModule } from '../internal/internal.module';
import { MasterDataModule } from '../master-data/master-data.module';

@Module({ 
  imports: [InternalModule, MasterDataModule],
  controllers: [KycController], 
  providers: [KycService, ProgressEngineService],
  exports: [KycService, ProgressEngineService]
})
export class KycModule {}
