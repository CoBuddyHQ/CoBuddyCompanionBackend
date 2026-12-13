-- Idempotent binary column so uploaded chat/profile images survive ephemeral container restarts
ALTER TABLE "uploaded_files"
  ADD COLUMN IF NOT EXISTS "data" BYTEA;
