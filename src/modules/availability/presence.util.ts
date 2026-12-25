/**
 * Server-authoritative Companion online/offline presence policy.
 *
 * - A companion is bookable & discoverable ONLY when:
 *   1) accountStatus === 'active', verificationStatus === 'approved', profileStatus is 'published' (or 'approved' where allowed)
 *   2) isOnline === true AND isAvailable === true (not manually switched offline)
 *   3) vacationMode?.enabled !== true
 *   4) lastActiveAt is present and strictly within the last 30 minutes (< PRESENCE_TIMEOUT_MS)
 *
 * Boundary rule:
 * - elapsed === 29m59s (1_799_000 ms) => ONLINE
 * - elapsed === 30m00s (1_800_000 ms) => OFFLINE (expired)
 */
export const PRESENCE_TIMEOUT_MS = 30 * 60 * 1000;
export const PRESENCE_HEARTBEAT_INTERVAL_MS = 3 * 60 * 1000;

export type CompanionUnavailableReason =
  | 'inactive'
  | 'vacation_mode'
  | 'offline'
  | 'stale_heartbeat';

export interface PresenceCandidate {
  accountStatus?: string | null;
  verificationStatus?: string | null;
  profileStatus?: string | null;
  isOnline?: boolean | null;
  isAvailable?: boolean | null;
  lastActiveAt?: Date | string | null;
  vacationMode?: { enabled?: boolean | null } | null;
}

export function getPresenceCutoff(now: Date = new Date()): Date {
  return new Date(now.getTime() - PRESENCE_TIMEOUT_MS);
}

/**
 * Prisma `where` clause fragment to apply BEFORE pagination and counting.
 * Always nest inside `whereClause.AND` so it never collides with search `OR`.
 */
export function buildActivePresenceWhere(now: Date = new Date()): Record<string, any> {
  const cutoff = getPresenceCutoff(now);
  return {
    isOnline: true,
    isAvailable: true,
    // Strictly greater than cutoff so exact 30m00s elapsed is treated as offline.
    lastActiveAt: { gt: cutoff },
    OR: [{ vacationMode: null }, { vacationMode: { enabled: false } }],
  };
}

export function getCompanionUnavailableReason(
  companion: PresenceCandidate | null | undefined,
  now: Date = new Date(),
): CompanionUnavailableReason | null {
  if (!companion) return 'inactive';
  if (
    companion.accountStatus !== undefined &&
    companion.accountStatus !== null &&
    companion.accountStatus !== 'active'
  ) {
    return 'inactive';
  }
  if (
    companion.verificationStatus !== undefined &&
    companion.verificationStatus !== null &&
    companion.verificationStatus !== 'approved'
  ) {
    return 'inactive';
  }
  if (companion.vacationMode?.enabled === true) {
    return 'vacation_mode';
  }
  if (companion.isOnline !== true || companion.isAvailable !== true) {
    return 'offline';
  }
  if (!companion.lastActiveAt) {
    return 'stale_heartbeat';
  }
  const lastMs =
    companion.lastActiveAt instanceof Date
      ? companion.lastActiveAt.getTime()
      : new Date(companion.lastActiveAt).getTime();
  if (!Number.isFinite(lastMs) || lastMs <= 0) {
    return 'stale_heartbeat';
  }
  if (now.getTime() - lastMs >= PRESENCE_TIMEOUT_MS) {
    return 'stale_heartbeat';
  }
  return null;
}

export function isCompanionCurrentlyOnline(
  companion: PresenceCandidate | null | undefined,
  now: Date = new Date(),
): boolean {
  return getCompanionUnavailableReason(companion, now) === null;
}
