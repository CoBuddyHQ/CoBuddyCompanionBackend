/**
 * Shared CoBuddy Booking Policy & Slot-Gap Rules (mirrors Customer Backend).
 * Ensures Book Now (15m accept / 10m pay), Same-day (2h accept / 15m pay),
 * Advance 1–7d (12h accept / 30m pay), dynamic cutoff, and EXACT 30m TOTAL gap.
 */

export type BookingMode = 'book_now' | 'scheduled';

export interface BookingPolicyConfig {
  timezone: string;
  advanceWindowDays: number;
  bookNowMaxHoursAway: number;
  bookNowAcceptMinutes: number;
  sameDayAcceptMinutes: number;
  advanceAcceptMinutes: number;
  bookNowPayHoldMinutes: number;
  sameDayPayHoldMinutes: number;
  advancePayHoldMinutes: number;
  travelPrepMinutes: number;
  betweenSessionGapMinutes: number;
  minAcceptWindowMinutes: number;
}

export const DEFAULT_BOOKING_POLICY: BookingPolicyConfig = Object.freeze({
  timezone: 'Asia/Kolkata',
  advanceWindowDays: 7,
  bookNowMaxHoursAway: 2,
  bookNowAcceptMinutes: 15,
  sameDayAcceptMinutes: 120,
  advanceAcceptMinutes: 720,
  bookNowPayHoldMinutes: 10,
  sameDayPayHoldMinutes: 15,
  advancePayHoldMinutes: 30,
  travelPrepMinutes: 30,
  betweenSessionGapMinutes: 30,
  minAcceptWindowMinutes: 5,
});

function posNum(value: unknown, fallback: number, min = 0, max = 10080): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

export function resolveBookingPolicy(systemConfig?: Record<string, any> | null): BookingPolicyConfig {
  const raw = systemConfig?.booking ?? {};
  return {
    timezone:
      typeof raw.timezone === 'string' && raw.timezone.trim()
        ? raw.timezone.trim()
        : DEFAULT_BOOKING_POLICY.timezone,
    advanceWindowDays: Math.round(posNum(raw.advanceWindowDays, DEFAULT_BOOKING_POLICY.advanceWindowDays, 1, 30)),
    bookNowMaxHoursAway: posNum(raw.bookNowMaxHoursAway, DEFAULT_BOOKING_POLICY.bookNowMaxHoursAway, 0.5, 6),
    bookNowAcceptMinutes: Math.round(posNum(raw.bookNowAcceptMinutes, DEFAULT_BOOKING_POLICY.bookNowAcceptMinutes, 5, 60)),
    sameDayAcceptMinutes: Math.round(posNum(raw.sameDayAcceptMinutes, DEFAULT_BOOKING_POLICY.sameDayAcceptMinutes, 10, 360)),
    advanceAcceptMinutes: Math.round(posNum(raw.advanceAcceptMinutes, DEFAULT_BOOKING_POLICY.advanceAcceptMinutes, 30, 1440)),
    bookNowPayHoldMinutes: Math.round(posNum(raw.bookNowPayHoldMinutes, DEFAULT_BOOKING_POLICY.bookNowPayHoldMinutes, 5, 30)),
    sameDayPayHoldMinutes: Math.round(posNum(raw.sameDayPayHoldMinutes, DEFAULT_BOOKING_POLICY.sameDayPayHoldMinutes, 5, 60)),
    advancePayHoldMinutes: Math.round(posNum(raw.advancePayHoldMinutes, DEFAULT_BOOKING_POLICY.advancePayHoldMinutes, 10, 120)),
    travelPrepMinutes: Math.round(posNum(raw.travelPrepMinutes, DEFAULT_BOOKING_POLICY.travelPrepMinutes, 10, 120)),
    betweenSessionGapMinutes: Math.round(posNum(raw.betweenSessionGapMinutes, DEFAULT_BOOKING_POLICY.betweenSessionGapMinutes, 0, 180)),
    minAcceptWindowMinutes: Math.round(posNum(raw.minAcceptWindowMinutes, DEFAULT_BOOKING_POLICY.minAcceptWindowMinutes, 1, 30)),
  };
}

export function inferBookingMode(
  proposedStart: Date,
  now: Date = new Date(),
  explicitMode?: string | null,
  bookNowMaxHoursAway = DEFAULT_BOOKING_POLICY.bookNowMaxHoursAway,
): BookingMode {
  if (explicitMode === 'book_now' || explicitMode === 'scheduled') {
    return explicitMode;
  }
  const hoursAway = (proposedStart.getTime() - now.getTime()) / 3_600_000;
  return hoursAway <= bookNowMaxHoursAway ? 'book_now' : 'scheduled';
}

export function getPaymentHoldMinutesForMode(
  proposedStart: Date,
  now: Date = new Date(),
  mode?: BookingMode,
  policy: BookingPolicyConfig = DEFAULT_BOOKING_POLICY,
): number {
  const resolvedMode = mode ?? inferBookingMode(proposedStart, now, null, policy.bookNowMaxHoursAway);
  if (resolvedMode === 'book_now') return policy.bookNowPayHoldMinutes;
  const hoursAway = (proposedStart.getTime() - now.getTime()) / 3_600_000;
  return hoursAway < 24 ? policy.sameDayPayHoldMinutes : policy.advancePayHoldMinutes;
}

export function computePaymentDueAt(
  acceptedAt: Date,
  scheduledStart: Date,
  policy: BookingPolicyConfig = DEFAULT_BOOKING_POLICY,
  mode?: BookingMode | null,
): { holdMinutes: number; paymentDueAt: Date } {
  const acceptedMs = acceptedAt.getTime();
  const startMs = scheduledStart.getTime();
  const hoursAway = Number.isFinite(startMs) ? (startMs - acceptedMs) / 3_600_000 : 24;
  const resolvedMode: BookingMode =
    mode === 'book_now' || mode === 'scheduled'
      ? mode
      : hoursAway <= policy.bookNowMaxHoursAway
        ? 'book_now'
        : 'scheduled';
  const holdMinutes =
    resolvedMode === 'book_now'
      ? policy.bookNowPayHoldMinutes
      : hoursAway < 24
        ? policy.sameDayPayHoldMinutes
        : policy.advancePayHoldMinutes;
  const rawDueMs = acceptedMs + holdMinutes * 60_000;
  const travelCapMs = Number.isFinite(startMs) && startMs > 0
    ? startMs - policy.travelPrepMinutes * 60_000
    : rawDueMs;
  const cappedMs = Math.max(acceptedMs, Math.min(rawDueMs, travelCapMs));
  return { holdMinutes, paymentDueAt: new Date(cappedMs) };
}

/**
 * Exact total-gap check: 1:00–2:00 PM & 2:30–3:30 PM => NO conflict (30m total gap).
 * 1:00–2:00 PM & 2:29–3:29 PM => CONFLICT.
 */
export function hasSessionGapConflict(
  newStartMs: number,
  newEndMs: number,
  existingStartMs: number,
  existingEndMs: number,
  totalGapMinutes = DEFAULT_BOOKING_POLICY.betweenSessionGapMinutes,
): boolean {
  const gapMs = Math.max(0, totalGapMinutes) * 60_000;
  return newStartMs < existingEndMs + gapMs && existingStartMs < newEndMs + gapMs;
}
