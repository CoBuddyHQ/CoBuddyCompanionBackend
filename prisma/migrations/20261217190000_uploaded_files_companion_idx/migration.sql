-- Additive index for per-companion upload lookups
CREATE INDEX IF NOT EXISTS "uploaded_files_companionId_idx" ON "uploaded_files"("companionId");
