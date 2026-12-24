import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';

// Prisma 7 uses adapter-based connection
// DATABASE_URL is passed via pg Pool, not via Prisma datasource block

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL ?? 'postgresql://localhost:5432/cobuddy_companion',
      max: Number(process.env.DB_POOL_MAX) || 25,
      idleTimeoutMillis: Number(process.env.DB_IDLE_TIMEOUT_MS) || 30_000,
      connectionTimeoutMillis: Number(process.env.DB_CONNECT_TIMEOUT_MS) || 10_000,
    });
    const adapter = new PrismaPg(pool);
    super({ adapter } as any);
  }

  private async ensureAdditiveColumns(): Promise<void> {
    if (typeof (this as any).$executeRawUnsafe !== 'function') return;
    const statements = [
      'ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "endsAt" TIMESTAMP(3), ADD COLUMN IF NOT EXISTS "extensionMinutes" INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 0;',
      'CREATE TABLE IF NOT EXISTS "session_extension_requests" ("id" TEXT NOT NULL, "sessionId" TEXT NOT NULL, "bookingId" TEXT NOT NULL, "companionId" TEXT NOT NULL, "customerId" TEXT NOT NULL, "customerInitials" TEXT, "extraMinutes" INTEGER NOT NULL, "priceAmount" DECIMAL(10,2) NOT NULL DEFAULT 0, "companionEarning" DECIMAL(10,2) NOT NULL DEFAULT 0, "currentEndTime" TIMESTAMP(3) NOT NULL, "proposedEndTime" TIMESTAMP(3) NOT NULL, "status" TEXT NOT NULL DEFAULT \'PENDING\', "declineReason" TEXT, "paymentId" TEXT, "expiresAt" TIMESTAMP(3) NOT NULL, "respondedAt" TIMESTAMP(3), "settledAt" TIMESTAMP(3), "auditLog" JSONB NOT NULL DEFAULT \'[]\'::jsonb, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "session_extension_requests_pkey" PRIMARY KEY ("id"), CONSTRAINT "session_extension_requests_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE);',
      'CREATE INDEX IF NOT EXISTS "session_extension_requests_sessionId_status_idx" ON "session_extension_requests"("sessionId", "status");',
      'CREATE INDEX IF NOT EXISTS "session_extension_requests_bookingId_status_idx" ON "session_extension_requests"("bookingId", "status");',
      'CREATE INDEX IF NOT EXISTS "session_extension_requests_companionId_status_idx" ON "session_extension_requests"("companionId", "status");',
    ];
    for (const sql of statements) {
      try {
        await (this as any).$executeRawUnsafe(sql);
      } catch (err: any) {
        this.logger.warn(`Additive schema ensure skipped: ${err?.message || 'unknown error'}`);
      }
    }
  }

  async onModuleInit() {
    await this.$connect();
    await this.ensureAdditiveColumns();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
