import { Module } from '@nestjs/common';
import { EarningsController } from './earnings.controller';
import { EarningsService } from './earnings.service';
import { PaymentsModule } from '../payments/payments.module';
import { MasterDataModule } from '../master-data/master-data.module';

@Module({
  imports: [PaymentsModule, MasterDataModule],
  controllers: [EarningsController],
  providers: [EarningsService],
  exports: [EarningsService],
})
export class EarningsModule {}
