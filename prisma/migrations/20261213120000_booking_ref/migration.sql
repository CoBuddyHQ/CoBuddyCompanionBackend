ALTER TABLE "booking_requests"
  ADD COLUMN "bookingRef" TEXT;

ALTER TABLE "sessions"
  ADD COLUMN "bookingRef" TEXT;

CREATE UNIQUE INDEX "booking_requests_bookingRef_key"
  ON "booking_requests" ("bookingRef");

CREATE UNIQUE INDEX "sessions_bookingRef_key"
  ON "sessions" ("bookingRef");
