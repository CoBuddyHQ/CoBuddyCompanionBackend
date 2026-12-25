import {
  getPaymentHoldMinutesForMode,
  hasSessionGapConflict,
  inferBookingMode,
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
});
