import {
  BOOKING_POLICY_VERSION,
  DEFAULT_BOOKING_POLICY,
  evaluateBookingTiming,
  getPaymentHoldMinutesForMode,
  hasSessionGapConflict,
  inferBookingMode,
  isAllowedDurationHours,
  resolveBookingPolicy,
} from './booking-policy.util';

describe('Companion booking-policy.util', () => {
  it('infers book_now within 2h and scheduled beyond 2h', () => {
    const now = new Date('2026-12-25T10:00:00.000Z');
    expect(inferBookingMode(new Date('2026-12-25T11:15:00.000Z'), now)).toBe('book_now');
    expect(inferBookingMode(new Date('2026-12-25T15:00:00.000Z'), now)).toBe('scheduled');
    expect(inferBookingMode(new Date('2026-12-28T15:00:00.000Z'), now)).toBe('scheduled');
  });

  it('returns 10m / 15m / 30m payment holds by mode & horizon', () => {
    const now = new Date('2026-12-25T10:00:00.000Z');
    expect(getPaymentHoldMinutesForMode(new Date('2026-12-25T11:00:00.000Z'), now, 'book_now')).toBe(10);
    expect(getPaymentHoldMinutesForMode(new Date('2026-12-25T16:00:00.000Z'), now, 'scheduled')).toBe(15);
    expect(getPaymentHoldMinutesForMode(new Date('2026-12-28T16:00:00.000Z'), now, 'scheduled')).toBe(30);
  });

  it('allows exact 30m total gap and rejects 29m gap', () => {
    const s1 = Date.parse('2026-12-26T08:00:00.000Z');
    const e1 = Date.parse('2026-12-26T09:00:00.000Z');
    expect(hasSessionGapConflict(Date.parse('2026-12-26T09:30:00.000Z'), Date.parse('2026-12-26T10:30:00.000Z'), s1, e1, 30)).toBe(false);
    expect(hasSessionGapConflict(Date.parse('2026-12-26T09:29:00.000Z'), Date.parse('2026-12-26T10:29:00.000Z'), s1, e1, 30)).toBe(true);
  });

  it('enforces booking-policy-v2 Book Now today/lead/window/cross-midnight & duration rules', () => {
    expect(DEFAULT_BOOKING_POLICY.policyVersion).toBe(BOOKING_POLICY_VERSION);
    expect(isAllowedDurationHours(2)).toBe(true);
    expect(isAllowedDurationHours(4)).toBe(false);

    const now = new Date('2026-12-27T09:30:00.000Z'); // 15:00 IST
    expect(evaluateBookingTiming(new Date(now.getTime() + 59 * 60_000), now, DEFAULT_BOOKING_POLICY, 'book_now', 1).ok).toBe(false);
    expect(evaluateBookingTiming(new Date(now.getTime() + 60 * 60_000), now, DEFAULT_BOOKING_POLICY, 'book_now', 1).ok).toBe(true);
    expect(evaluateBookingTiming(new Date(now.getTime() + 135 * 60_000), now, DEFAULT_BOOKING_POLICY, 'book_now', 1).ok).toBe(false);
    expect(evaluateBookingTiming(new Date('2026-12-28T09:30:00.000Z'), now, DEFAULT_BOOKING_POLICY, 'book_now', 1).ok).toBe(false);
    expect(evaluateBookingTiming(new Date('2026-12-27T17:45:00.000Z'), new Date('2026-12-27T16:45:00.000Z'), DEFAULT_BOOKING_POLICY, 'book_now', 2).ok).toBe(false);
    expect(resolveBookingPolicy({ booking: { timezone: 'Bad/TZ' } }).timezone).toBe('Asia/Kolkata');
  });
});
