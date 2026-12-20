/**
 * Shared pure field-validation and normalization helpers (Companion Backend).
 * Preserves leading zeros on bank accounts, Aadhaar/VID, PIN codes, phone, and OTP.
 * Never logs raw identifiers.
 */

const KNOWN_DIAL_CODES = ['+971', '+966', '+91', '+65', '+61', '+60', '+49', '+44', '+33', '+31', '+81', '+82', '+64', '+1'] as const;

const VALID_GST_STATE_CODES = new Set([
  '01','02','03','04','05','06','07','08','09','10',
  '11','12','13','14','15','16','17','18','19','20',
  '21','22','23','24','25','26','27','28','29','30',
  '31','32','33','34','35','36','37','38','97','99',
]);

export function extractCountryCode(e164Phone: string, fallback = '+91'): string {
  if (!e164Phone || !e164Phone.startsWith('+')) return fallback;
  const known = KNOWN_DIAL_CODES.find((code) => e164Phone.startsWith(code));
  if (known) return known;
  if (e164Phone.length > 11) {
    return e164Phone.slice(0, e164Phone.length - 10);
  }
  return fallback;
}

export function parseStrictIsoDate(value: string): Date | null {
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(year, month - 1, day);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
    return null;
  }
  return d;
}

export function calculateExactAge(dob: Date, today: Date = new Date()): number {
  let age = today.getFullYear() - dob.getFullYear();
  const monthDiff = today.getMonth() - dob.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < dob.getDate())) {
    age -= 1;
  }
  return age;
}

export function isWeakPin(pin: string): boolean {
  if (/^(\d)\1+$/.test(pin)) return true;
  const digits = pin.split('').map(Number);
  const isAsc = digits.every((d, i) => i === 0 || d === digits[i - 1] + 1);
  const isDesc = digits.every((d, i) => i === 0 || d === digits[i - 1] - 1);
  return isAsc || isDesc;
}

export function isValidPan(pan: string): boolean {
  return /^[A-Z]{5}\d{4}[A-Z]$/.test(pan.trim().toUpperCase());
}

export function isValidGst(gst: string): boolean {
  const clean = gst.trim().toUpperCase();
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(clean)) return false;
  return VALID_GST_STATE_CODES.has(clean.slice(0, 2));
}

export function isValidBankAccount(accountNumber: string): boolean {
  return /^[A-Za-z0-9]{6,40}$/.test(accountNumber.replace(/\s+/g, ''));
}

export function isValidIfsc(ifsc: string): boolean {
  return /^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc.trim().toUpperCase());
}

export function isValidUpiId(upi: string): boolean {
  return /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,63}$/.test(upi.trim());
}

export function isValidPinCode(pinCode: string): boolean {
  return /^[1-9][0-9]{5}$/.test(pinCode.trim());
}
