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
