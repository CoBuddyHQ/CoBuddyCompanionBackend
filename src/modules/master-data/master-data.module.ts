import { Module } from '@nestjs/common';
import {
  MasterDataController,
  PublicMasterDataController,
  CompanionConfigController,
} from './master-data.controller';
import { MasterDataService } from './master-data.service';

@Module({
  controllers: [
    MasterDataController,
    PublicMasterDataController,
    CompanionConfigController,
  ],
  providers: [MasterDataService],
  exports: [MasterDataService],
})
export class MasterDataModule {}
