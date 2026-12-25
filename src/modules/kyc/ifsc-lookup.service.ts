import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';

export interface IfscLookupResult {
  valid: true;
  ifsc: string;
  bank: string;
  bankCode: string | null;
  branch: string;
  city: string | null;
  district: string | null;
  state: string | null;
  address: string | null;
  imps: boolean;
  neft: boolean;
  rtgs: boolean;
  upi: boolean;
  provider: 'razorpay_ifsc';
  lookupOnly: true;
  note: string;
}

const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;
const RAZORPAY_IFSC_BASE = 'https://ifsc.razorpay.com';

/**
 * Free, authoritative bank/branch lookup using Razorpay IFSC public API.
 * - Requires zero secrets or billing.
 * - Validates bank & branch existence ONLY — never proves bank account ownership.
 * - Never logs sensitive customer data (IFSC codes are public branch identifiers).
 */
@Injectable()
export class IfscLookupService {
  private readonly logger = new Logger(IfscLookupService.name);
  private readonly timeoutMs = 8_000;
  private readonly cache = new Map<string, { expiresAt: number; value: IfscLookupResult }>();

  normalizeIfsc(raw: string): string {
    return String(raw || '').trim().toUpperCase();
  }

  async lookup(rawIfsc: string): Promise<IfscLookupResult> {
    const ifsc = this.normalizeIfsc(rawIfsc);
    if (!IFSC_REGEX.test(ifsc)) {
      throw new BadRequestException(
        'Enter a valid 11-character IFSC code (e.g. SBIN0000001).',
      );
    }

    const cached = this.cache.get(ifsc);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${RAZORPAY_IFSC_BASE}/${encodeURIComponent(ifsc)}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: controller.signal,
      });

      if (res.status === 404) {
        throw new BadRequestException(
          `IFSC code ${ifsc} was not found. Check the code on your cheque leaf or banking app.`,
        );
      }

      if (!res.ok) {
        this.logger.warn(`Razorpay IFSC lookup returned HTTP ${res.status}.`);
        throw new ServiceUnavailableException(
          'Bank IFSC lookup is temporarily unavailable. Please retry.',
        );
      }

      const data = (await res.json().catch(() => null)) as Record<string, any> | null;
      if (!data || typeof data.BANK !== 'string' || !data.BANK.trim()) {
        throw new ServiceUnavailableException(
          'Bank IFSC lookup returned an unexpected response. Please retry.',
        );
      }

      const result: IfscLookupResult = {
        valid: true,
        ifsc: typeof data.IFSC === 'string' && IFSC_REGEX.test(data.IFSC) ? data.IFSC : ifsc,
        bank: data.BANK.trim(),
        bankCode: typeof data.BANKCODE === 'string' && data.BANKCODE.trim() ? data.BANKCODE.trim() : null,
        branch: typeof data.BRANCH === 'string' ? data.BRANCH.trim() : '',
        city: typeof data.CITY === 'string' && data.CITY.trim() ? data.CITY.trim() : null,
        district: typeof data.DISTRICT === 'string' && data.DISTRICT.trim() ? data.DISTRICT.trim() : null,
        state: typeof data.STATE === 'string' && data.STATE.trim() ? data.STATE.trim() : null,
        address: typeof data.ADDRESS === 'string' && data.ADDRESS.trim() ? data.ADDRESS.trim() : null,
        imps: Boolean(data.IMPS),
        neft: Boolean(data.NEFT),
        rtgs: Boolean(data.RTGS),
        upi: Boolean(data.UPI),
        provider: 'razorpay_ifsc',
        lookupOnly: true,
        note: 'Bank and branch existence verified via Razorpay IFSC. Account ownership requires separate bank verification.',
      };

      if (this.cache.size >= CACHE_MAX_ENTRIES) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey) this.cache.delete(oldestKey);
      }
      this.cache.set(ifsc, { expiresAt: Date.now() + CACHE_TTL_MS, value: result });
      return result;
    } catch (err) {
      if (err instanceof BadRequestException || err instanceof ServiceUnavailableException) {
        throw err;
      }
      this.logger.warn('Razorpay IFSC lookup request failed or timed out.');
      throw new ServiceUnavailableException(
        'Bank IFSC lookup timed out or failed. Please retry.',
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
