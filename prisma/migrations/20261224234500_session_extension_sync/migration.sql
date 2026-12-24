-- Additive migration for authoritative session extension synchronization
ALTER TABLE "sessions"
  ADD COLUMN IF NOT EXISTS "endsAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "extensionMinutes" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS "session_extension_requests" (
  "id" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "bookingId" TEXT NOT NULL,
  "companionId" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "customerInitials" TEXT,
  "extraMinutes" INTEGER NOT NULL,
  "priceAmount" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "companionEarning" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "currentEndTime" TIMESTAMP(3) NOT NULL,
  "proposedEndTime" TIMESTAMP(3) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "declineReason" TEXT,
  "paymentId" TEXT,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "respondedAt" TIMESTAMP(3),
  "settledAt" TIMESTAMP(3),
  "auditLog" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "session_extension_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "session_extension_requests_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "session_extension_requests_sessionId_status_idx" ON "session_extension_requests"("sessionId", "status");
CREATE INDEX IF NOT EXISTS "session_extension_requests_bookingId_status_idx" ON "session_extension_requests"("bookingId", "status");
CREATE INDEX IF NOT EXISTS "session_extension_requests_companionId_status_idx" ON "session_extension_requests"("companionId", "status");
