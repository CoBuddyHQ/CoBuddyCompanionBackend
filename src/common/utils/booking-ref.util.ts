const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PUBLIC_BOOKING_REF_REGEX = /^(CB|BK)-[A-Z0-9-]{4,16}$/i;

export function resolvePublicBookingRef(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 24 || UUID_REGEX.test(trimmed)) {
    return null;
  }
  if (!PUBLIC_BOOKING_REF_REGEX.test(trimmed)) {
    return null;
  }
  return trimmed.toUpperCase();
}
