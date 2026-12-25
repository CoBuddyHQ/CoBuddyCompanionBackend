import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './common/redis/redis.module';
import { RedisService } from './common/redis/redis.service';
import { AuthModule } from './modules/auth/auth.module';
import { ProfileModule } from './modules/profile/profile.module';
import { KycModule } from './modules/kyc/kyc.module';
import { AvailabilityModule } from './modules/availability/availability.module';
import { RequestsModule } from './modules/requests/requests.module';
import { SessionsModule } from './modules/sessions/sessions.module';
import { SafetyModule } from './modules/safety/safety.module';
import { EarningsModule } from './modules/earnings/earnings.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { SupportModule } from './modules/support/support.module';
import { AccountModule } from './modules/account/account.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { TrainingModule } from './modules/training/training.module';
import { UploadsModule } from './modules/uploads/uploads.module';
import { SettingsModule } from './modules/settings/settings.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { InternalModule } from './modules/internal/internal.module';
import { MapsModule } from './modules/maps/maps.module';
import { MasterDataModule } from './modules/master-data/master-data.module';
import { QaFixturesModule } from './modules/qa/qa-fixtures.module';

import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';
import { AppController } from './app.controller';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env' }),
    RedisModule,
    ThrottlerModule.forRootAsync({
      inject: [RedisService],
      useFactory: (redisService: RedisService) => {
        const storage = redisService.createThrottleStorage();
        return {
          throttlers: [
            {
              ttl: Number(process.env.THROTTLE_TTL || 60) * 1000,
              limit: Number(process.env.THROTTLE_LIMIT || 100),
            },
          ],
          ...(storage ? { storage } : {}),
        };
      },
    }),
    ScheduleModule.forRoot(),
    ServeStaticModule.forRoot({
      rootPath: join(process.cwd(), 'uploads', 'public'),
      serveRoot: '/uploads/public',
      serveStaticOptions: { maxAge: '365d', immutable: true },
    }),
    PrismaModule,
    AuthModule,
    ProfileModule,
    KycModule,
    AvailabilityModule,
    RequestsModule,
    SessionsModule,
    SafetyModule,
    EarningsModule,
    ReviewsModule,
    SupportModule,
    AccountModule,
    NotificationsModule,
    DashboardModule,
    TrainingModule,
    UploadsModule,
    SettingsModule,
    PaymentsModule,
    InternalModule,
    MapsModule,
    MasterDataModule,
    QaFixturesModule,
  ],
  controllers: [AppController],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
