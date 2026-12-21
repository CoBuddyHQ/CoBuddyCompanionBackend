-- Additive, idempotent migration: session revocation, device metadata, and hot-query indexes

ALTER TABLE "companions"
  ADD COLUMN IF NOT EXISTS "tokenVersion" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "refresh_tokens"
  ADD COLUMN IF NOT EXISTS "sid" TEXT,
  ADD COLUMN IF NOT EXISTS "deviceName" TEXT,
  ADD COLUMN IF NOT EXISTS "revokedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lastActiveAt" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "refresh_tokens_sid_key"
  ON "refresh_tokens"("sid");
CREATE INDEX IF NOT EXISTS "refresh_tokens_companionId_idx"
  ON "refresh_tokens"("companionId");

CREATE INDEX IF NOT EXISTS "companions_accountStatus_verificationStatus_profileStatus_rating_idx"
  ON "companions"("accountStatus", "verificationStatus", "profileStatus", "rating");
CREATE INDEX IF NOT EXISTS "sessions_companionId_status_scheduledStart_idx"
  ON "sessions"("companionId", "status", "scheduledStart");
CREATE INDEX IF NOT EXISTS "sessions_customerId_status_idx"
  ON "sessions"("customerId", "status");
CREATE INDEX IF NOT EXISTS "booking_requests_companionId_status_expiresAt_idx"
  ON "booking_requests"("companionId", "status", "expiresAt");
CREATE INDEX IF NOT EXISTS "booking_requests_status_expiresAt_idx"
  ON "booking_requests"("status", "expiresAt");
CREATE INDEX IF NOT EXISTS "earnings_transactions_companionId_status_createdAt_idx"
  ON "earnings_transactions"("companionId", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "earnings_transactions_companionId_type_createdAt_idx"
  ON "earnings_transactions"("companionId", "type", "createdAt");
CREATE INDEX IF NOT EXISTS "companion_reviews_companionId_isPublic_createdAt_idx"
  ON "companion_reviews"("companionId", "isPublic", "createdAt");
CREATE INDEX IF NOT EXISTS "safety_timers_status_expiresAt_idx"
  ON "safety_timers"("status", "expiresAt");
