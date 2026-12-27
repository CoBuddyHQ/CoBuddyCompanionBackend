import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import * as crypto from 'crypto';
import type { SupportedGovtIdType } from './dto/kyc.dto';

export type GovtIdEnv = 'demo' | 'sandbox' | 'production';

export interface InitiateGovtIdResult {
  provider: 'cashfree_secure_id' | 'demo_sandbox';
  environment: GovtIdEnv;
  isDemo: boolean;
  verified: boolean;
  otpRequired: boolean;
  referenceId?: string;
  maskedId: string;
  message: string;
}

export interface VerifyGovtIdOtpResult {
  provider: 'cashfree_secure_id' | 'demo_sandbox';
  environment: GovtIdEnv;
  isDemo: boolean;
  verified: boolean;
  message: string;
}

export type DigiLockerDocType = 'AADHAAR' | 'PAN' | 'DRIVING_LICENSE';

export interface DigiLockerCreateUrlResult {
  provider: 'cashfree_digilocker';
  environment: 'sandbox' | 'production';
  isSandbox: boolean;
  documentType: DigiLockerDocType;
  verificationId: string;
  referenceId: string | null;
  url: string;
  status: string;
  expiresInSeconds: number;
  message: string;
}

export interface DigiLockerStatusResult {
  provider: 'cashfree_digilocker';
  environment: 'sandbox' | 'production';
  isSandbox: boolean;
  verificationId: string;
  referenceId: string | null;
  status: string;
  documentConsent: string[];
}

export interface DigiLockerPhotoFetchResult {
  documentFetched: boolean;
  photoFetched: boolean;
  photoByteLength: number | null;
}

export interface BankAccountVerifyInput {
  bankAccount: string;
  ifsc: string;
  name?: string;
  phone?: string;
}

export interface BankAccountVerifyResult {
  provider: 'cashfree_secure_id';
  environment: 'sandbox' | 'production';
  isSandbox: boolean;
  valid: boolean;
  accountStatus: string;
  accountStatusCode: string | null;
  referenceId: string | null;
  nameAtBank: string | null;
  bankName: string | null;
  branch: string | null;
  city: string | null;
  nameMatchScore: string | null;
  nameMatchResult: string | null;
  message: string;
}

export interface UpiVpaVerifyInput {
  vpa: string;
  name?: string;
  merchantUserId?: string;
  consentAccepted: boolean;
}

export interface UpiVpaVerifyResult {
  provider: 'cashfree_secure_id';
  environment: 'sandbox' | 'production';
  isSandbox: boolean;
  valid: boolean;
  status: string;
  verificationId: string;
  referenceId: string | null;
  nameAtBank: string | null;
  bankAccountMasked: string | null;
  ifsc: string | null;
  message: string;
}

const DEMO_OTP_TTL_MS = 10 * 60 * 1000;
const DEMO_ACCEPTED_OTP = '123456';

/**
 * Cashfree Secure ID VRS v2 adapter with strictly isolated local demo mode.
 *
 * - Real Cashfree calls require CASHFREE_SECURE_ID_CLIENT_ID,
 *   CASHFREE_SECURE_ID_CLIENT_SECRET, and CASHFREE_SECURE_ID_BASE_URL.
 * - Demo mode runs ONLY when NODE_ENV !== 'production' AND
 *   KYC_DEMO_ADAPTER_ENABLED === 'true', and always returns isDemo: true.
 * - Sandbox or demo verification NEVER approves production KYC.
 * - Never logs full ID numbers, OTPs, or secrets.
 */
@Injectable()
export class CashfreeSecureIdService {
  private readonly logger = new Logger(CashfreeSecureIdService.name);
  private readonly timeoutMs = 12_000;
  private readonly demoRefs = new Map<string, { companionId: string; expiresAt: number }>();

  hasCashfreeConfig(): boolean {
    return Boolean(
      process.env.CASHFREE_SECURE_ID_CLIENT_ID?.trim() &&
        process.env.CASHFREE_SECURE_ID_CLIENT_SECRET?.trim() &&
        process.env.CASHFREE_SECURE_ID_BASE_URL?.trim(),
    );
  }

  isDemoAdapterEnabled(): boolean {
    return (
      process.env.NODE_ENV !== 'production' &&
      process.env.KYC_DEMO_ADAPTER_ENABLED === 'true'
    );
  }

  private getBaseUrl(): string {
    return (process.env.CASHFREE_SECURE_ID_BASE_URL || '').trim().replace(/\/+$/, '');
  }

  private getEnvironment(): 'sandbox' | 'production' {
    return /sandbox\.cashfree\.com/i.test(this.getBaseUrl()) ? 'sandbox' : 'production';
  }

  private getHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'x-client-id': process.env.CASHFREE_SECURE_ID_CLIENT_ID!.trim(),
      'x-client-secret': process.env.CASHFREE_SECURE_ID_CLIENT_SECRET!.trim(),
      'x-api-version': (process.env.CASHFREE_SECURE_ID_API_VERSION || '2025-11-01').trim(),
    };
  }

  private async postJson(
    path: string,
    body: Record<string, unknown>,
    serviceLabel = 'Govt-ID provider',
  ): Promise<any> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.getBaseUrl()}${path}`, {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const errCode = typeof json?.code === 'string' ? json.code : '';
        const sanitizedMsg =
          typeof json?.message === 'string' && json.message.length <= 160
            ? json.message
            : `Provider returned HTTP ${res.status}.`;
        this.logger.warn(
          `Cashfree Secure ID ${path} returned HTTP ${res.status}${errCode ? ` (${errCode})` : ''}.`,
        );
        if (errCode === 'ip_validation_failed') {
          throw new ServiceUnavailableException(
            `${serviceLabel} IP whitelist is pending. Your account remains pending verification.`,
          );
        }
        if (res.status === 429) {
          throw new ServiceUnavailableException(
            'Verification provider rate limit reached. Please try later; your verification is still pending.',
          );
        }
        if (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 403) {
          throw new BadRequestException(sanitizedMsg);
        }
        throw new ServiceUnavailableException(
          `${serviceLabel} is temporarily unavailable. Please retry.`,
        );
      }
      return json;
    } catch (err: any) {
      if (err instanceof BadRequestException || err instanceof ServiceUnavailableException) {
        throw err;
      }
      this.logger.warn(`Cashfree Secure ID ${path} request failed or timed out.`);
      throw new ServiceUnavailableException(
        `${serviceLabel} request timed out or failed. Please retry.`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async getJson(path: string): Promise<any> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.getBaseUrl()}${path}`, {
        method: 'GET',
        headers: this.getHeaders(),
        signal: controller.signal,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const sanitizedMsg =
          typeof json?.message === 'string' && json.message.length <= 160
            ? json.message
            : `Provider returned HTTP ${res.status}.`;
        this.logger.warn(`Cashfree Secure ID GET ${path.split('?')[0]} returned HTTP ${res.status}.`);
        if (json?.code === 'ip_validation_failed') {
          throw new ServiceUnavailableException(
            'DigiLocker provider IP whitelist is pending. Your account remains pending verification.',
          );
        }
        if (res.status === 429) {
          throw new ServiceUnavailableException(
            'Verification provider rate limit reached. Please try later; your verification is still pending.',
          );
        }
        if (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 403) {
          throw new BadRequestException(sanitizedMsg);
        }
        throw new ServiceUnavailableException('DigiLocker provider is temporarily unavailable. Please retry.');
      }
      return json;
    } catch (err: any) {
      if (err instanceof BadRequestException || err instanceof ServiceUnavailableException) {
        throw err;
      }
      this.logger.warn(`Cashfree Secure ID GET ${path.split('?')[0]} failed or timed out.`);
      throw new ServiceUnavailableException('DigiLocker provider request timed out or failed. Please retry.');
    } finally {
      clearTimeout(timer);
    }
  }

  async createDigiLockerUrl(
    verificationId: string,
    redirectUrl: string,
    documentType: DigiLockerDocType = 'AADHAAR',
  ): Promise<DigiLockerCreateUrlResult> {
    if (!this.hasCashfreeConfig()) {
      throw new ServiceUnavailableException(
        'Cashfree DigiLocker is not configured on this server. No verification was started.',
      );
    }
    const env = this.getEnvironment();
    const data = await this.postJson('/digilocker', {
      verification_id: verificationId,
      document_requested: [documentType],
      redirect_url: redirectUrl,
      user_flow: 'signup',
    });
    const url = typeof data?.url === 'string' ? data.url.trim() : '';
    if (!url || !/^https:\/\//i.test(url)) {
      throw new ServiceUnavailableException(
        'DigiLocker did not return a valid HTTPS consent URL. Please retry.',
      );
    }
    const referenceId = data?.reference_id != null ? String(data.reference_id) : null;
    const status = String(data?.status || 'PENDING').toUpperCase();
    return {
      provider: 'cashfree_digilocker',
      environment: env,
      isSandbox: env === 'sandbox',
      documentType,
      verificationId: String(data?.verification_id || verificationId),
      referenceId,
      url,
      status,
      expiresInSeconds: 600,
      message:
        env === 'sandbox'
          ? `Sandbox DigiLocker link ready for ${documentType}. Complete OTP & consent; sandbox never approves live KYC.`
          : `Complete OTP and share consent on DigiLocker to verify your ${documentType}.`,
    };
  }

  async getDigiLockerStatus(verificationId: string): Promise<DigiLockerStatusResult> {
    if (!this.hasCashfreeConfig()) {
      throw new ServiceUnavailableException(
        'Cashfree DigiLocker is not configured on this server.',
      );
    }
    const env = this.getEnvironment();
    const data = await this.getJson(
      `/digilocker?verification_id=${encodeURIComponent(verificationId)}`,
    );
    const status = String(data?.status || 'PENDING').toUpperCase();
    const documentConsent = Array.isArray(data?.document_consent)
      ? data.document_consent.map((d: unknown) => String(d).toUpperCase())
      : [];
    return {
      provider: 'cashfree_digilocker',
      environment: env,
      isSandbox: env === 'sandbox',
      verificationId: String(data?.verification_id || verificationId),
      referenceId: data?.reference_id != null ? String(data.reference_id) : null,
      status,
      documentConsent,
    };
  }

  /**
   * Calls GET /digilocker/document/{documentType} and validates presence strictly in memory.
   * - For AADHAAR: requires non-empty `photo_link` (measured and discarded immediately).
   * - For PAN / DRIVING_LICENSE: accepts `photo_link` if present, or verified record/XML/PDF presence.
   * Never returns, persists, or logs `photo_link`, raw image bytes, XML, PDF, or ID numbers.
   */
  async fetchDigiLockerAadhaarPhotoMeta(
    verificationId: string,
    documentType: DigiLockerDocType = 'AADHAAR',
  ): Promise<DigiLockerPhotoFetchResult> {
    if (!this.hasCashfreeConfig()) {
      throw new ServiceUnavailableException(
        'Cashfree DigiLocker is not configured on this server.',
      );
    }
    const data = await this.getJson(
      `/digilocker/document/${documentType}?verification_id=${encodeURIComponent(verificationId)}`,
    );
    let rawPhoto: string | null =
      typeof data?.photo_link === 'string' && data.photo_link.trim().length > 0
        ? data.photo_link.trim()
        : null;
    let photoByteLength: number | null = null;
    if (rawPhoto) {
      const cleanB64 = rawPhoto.replace(/^data:image\/[a-zA-Z+]+;base64,/, '');
      const measured = Buffer.from(cleanB64, 'base64').length;
      rawPhoto = null;
      if (measured > 0) photoByteLength = measured;
    }
    const photoFetched = photoByteLength !== null;
    if (documentType === 'AADHAAR') {
      return { documentFetched: photoFetched, photoFetched, photoByteLength };
    }
    const docPresent =
      photoFetched ||
      String(data?.status || '').toUpperCase() === 'SUCCESS' ||
      Boolean(data?.xml_file || data?.pdf_file || data?.pan_number || data?.dl_number || data?.name);
    return { documentFetched: docPresent, photoFetched, photoByteLength };
  }

  async initiate(
    companionId: string,
    documentType: SupportedGovtIdType,
    normalizedId: string,
    maskedId: string,
    dateOfBirth?: string,
  ): Promise<InitiateGovtIdResult> {
    if (this.hasCashfreeConfig()) {
      const env = this.getEnvironment();
      if (documentType === 'AADHAAR') {
        const data = await this.postJson('/offline-aadhaar/otp', {
          aadhaar_number: normalizedId,
        });
        const refId = String(data?.ref_id || '').trim();
        if (!refId) {
          throw new ServiceUnavailableException(
            'Aadhaar OKYC provider did not return a reference ID. Please retry.',
          );
        }
        return {
          provider: 'cashfree_secure_id',
          environment: env,
          isDemo: false,
          verified: false,
          otpRequired: true,
          referenceId: refId,
          maskedId,
          message:
            env === 'sandbox'
              ? 'Sandbox Aadhaar OTP initiated. Sandbox results never approve production KYC.'
              : 'OTP sent to your Aadhaar-registered mobile number.',
        };
      }

      if (documentType === 'PAN') {
        const data = await this.postJson('/pan', {
          pan: normalizedId,
        });
        const valid =
          data?.valid === true ||
          String(data?.status || '').toUpperCase() === 'VALID';
        if (!valid) {
          throw new BadRequestException('PAN could not be verified with official records. Please check the number.');
        }
        return {
          provider: 'cashfree_secure_id',
          environment: env,
          isDemo: false,
          verified: true,
          otpRequired: false,
          maskedId,
          message:
            env === 'sandbox'
              ? 'PAN verified in Cashfree Sandbox (does not approve production KYC). KYC Done · Selfie pending.'
              : 'PAN record verified. KYC Done · Selfie pending.',
        };
      }

      // DRIVING_LICENCE
      const verificationId = `cb_dl_${crypto.randomBytes(8).toString('hex')}`;
      const data = await this.postJson('/driving-license', {
        verification_id: verificationId,
        dl_number: normalizedId,
        dob: dateOfBirth,
      });
      const valid =
        String(data?.status || '').toUpperCase() === 'VALID' ||
        data?.valid === true;
      if (!valid) {
        throw new BadRequestException('Driving Licence could not be verified. Check DL number and DOB.');
      }
      return {
        provider: 'cashfree_secure_id',
        environment: env,
        isDemo: false,
        verified: true,
        otpRequired: false,
        maskedId,
        message:
          env === 'sandbox'
            ? 'Driving Licence verified in Cashfree Sandbox (does not approve production KYC). KYC Done · Selfie pending.'
            : 'Driving Licence record verified. KYC Done · Selfie pending.',
      };
    }

    if (this.isDemoAdapterEnabled()) {
      if (documentType === 'AADHAAR') {
        const refId = `DEMO-REF-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
        this.demoRefs.set(refId, {
          companionId,
          expiresAt: Date.now() + DEMO_OTP_TTL_MS,
        });
        this.logger.log(`[DEMO SANDBOX] Issued synthetic Aadhaar ref for ${maskedId} (no real SMS sent).`);
        return {
          provider: 'demo_sandbox',
          environment: 'demo',
          isDemo: true,
          verified: false,
          otpRequired: true,
          referenceId: refId,
          maskedId,
          message:
            'DEMO SANDBOX (not production KYC): Enter test OTP 123456. No real UIDAI OTP was sent.',
        };
      }

      return {
        provider: 'demo_sandbox',
        environment: 'demo',
        isDemo: true,
        verified: true,
        otpRequired: false,
        maskedId,
        message: `DEMO SANDBOX (not production KYC): ${documentType} (${maskedId}) record check simulated. KYC Done · Selfie pending.`,
      };
    }

    throw new ServiceUnavailableException(
      `Govt-ID verification provider is not configured for ${documentType} (${maskedId}). No verification or approval was performed.`,
    );
  }

  async verifyAadhaarOtp(
    companionId: string,
    referenceId: string,
    otp: string,
  ): Promise<VerifyGovtIdOtpResult> {
    if (this.hasCashfreeConfig()) {
      const env = this.getEnvironment();
      const data = await this.postJson('/offline-aadhaar/verify', {
        ref_id: referenceId,
        otp,
      });
      const ok =
        String(data?.status || '').toUpperCase() === 'VALID' ||
        String(data?.status || '').toUpperCase() === 'SUCCESS' ||
        data?.verified === true;
      if (!ok) {
        throw new BadRequestException('Invalid or expired Aadhaar OTP. Please retry or request a new OTP.');
      }
      return {
        provider: 'cashfree_secure_id',
        environment: env,
        isDemo: false,
        verified: true,
        message:
          env === 'sandbox'
            ? 'Aadhaar verified in Cashfree Sandbox (does not approve production KYC). KYC Done · Selfie pending.'
            : 'Aadhaar verified. KYC Done · Selfie pending.',
      };
    }

    if (this.isDemoAdapterEnabled()) {
      const entry = this.demoRefs.get(referenceId);
      if (!entry || entry.companionId !== companionId) {
        throw new BadRequestException('Demo verification reference not found. Please request a new OTP.');
      }
      if (Date.now() > entry.expiresAt) {
        this.demoRefs.delete(referenceId);
        throw new BadRequestException('Demo OTP reference expired. Please request a new OTP.');
      }
      if (otp !== DEMO_ACCEPTED_OTP) {
        throw new BadRequestException('Invalid OTP (demo sandbox accepts 123456).');
      }
      this.demoRefs.delete(referenceId);
      return {
        provider: 'demo_sandbox',
        environment: 'demo',
        isDemo: true,
        verified: true,
        message:
          'DEMO SANDBOX (not production KYC): Aadhaar verified. KYC Done · Selfie pending.',
      };
    }

    throw new ServiceUnavailableException(
      'Aadhaar OKYC verification provider is not configured. Please try again later.',
    );
  }

  /**
   * Calls Cashfree Bank Account Verification Sync V2 (POST /bank-account/sync).
   * - Never stores or logs full bank account numbers, phone numbers, or API secrets.
   * - Strictly marks sandbox results (`isSandbox: true`) so callers never approve live payouts/KYC.
   */
  async verifyBankAccountSync(input: BankAccountVerifyInput): Promise<BankAccountVerifyResult> {
    if (!this.hasCashfreeConfig()) {
      throw new ServiceUnavailableException(
        'Bank account verification provider is not configured. Your account remains pending verification.',
      );
    }

    const bankAccount = String(input.bankAccount || '').replace(/\s+/g, '');
    if (!/^[A-Za-z0-9]{6,40}$/.test(bankAccount)) {
      throw new BadRequestException(
        'Enter a valid bank account number (6 to 40 letters or digits).',
      );
    }

    const ifsc = String(input.ifsc || '').trim().toUpperCase();
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
      throw new BadRequestException('Enter a valid 11-character IFSC code.');
    }

    const payload: Record<string, unknown> = {
      bank_account: bankAccount,
      ifsc,
    };
    const cleanName = typeof input.name === 'string' ? input.name.trim().slice(0, 100) : '';
    if (cleanName.length > 0) {
      payload.name = cleanName;
    }
    const cleanPhone = typeof input.phone === 'string' ? input.phone.replace(/\D/g, '') : '';
    if (cleanPhone.length >= 10) {
      payload.phone = cleanPhone.slice(-10);
    }

    const env = this.getEnvironment();
    const isSandbox = env === 'sandbox';
    if (isSandbox) {
      const defaultDummyAccounts = [
        '026291800001191',
        '026291800001192',
        '026291800001193',
        '00011020001772',
      ];
      const extraDummyAccounts = String(process.env.CASHFREE_SANDBOX_TEST_ACCOUNTS || '')
        .split(',')
        .map((v) => v.trim().replace(/\s+/g, ''))
        .filter((v) => v.length >= 6 && v !== '*');
      const allowedDummyAccounts = new Set([...defaultDummyAccounts, ...extraDummyAccounts]);
      if (!allowedDummyAccounts.has(bankAccount)) {
        throw new BadRequestException(
          'Cashfree Sandbox only accepts documented dummy test account numbers. Real bank details are blocked in sandbox mode.',
        );
      }
    }
    const data = await this.postJson(
      '/bank-account/sync',
      payload,
      'Bank verification provider',
    );

    const accountStatus = String(data?.account_status || 'UNKNOWN').toUpperCase();
    const valid = accountStatus === 'VALID';
    const accountStatusCode =
      typeof data?.account_status_code === 'string' ? data.account_status_code : null;
    const referenceId =
      data?.reference_id != null && String(data.reference_id).trim().length > 0
        ? String(data.reference_id)
        : null;
    const nameAtBank = typeof data?.name_at_bank === 'string' ? data.name_at_bank : null;
    const bankName =
      typeof data?.bank_name === 'string'
        ? data.bank_name
        : typeof data?.ifsc_details?.bank === 'string'
          ? data.ifsc_details.bank
          : null;
    const branch = typeof data?.branch === 'string' ? data.branch : null;
    const city = typeof data?.city === 'string' ? data.city : null;
    const nameMatchScore =
      data?.name_match_score != null ? String(data.name_match_score) : null;
    const nameMatchResult =
      typeof data?.name_match_result === 'string' ? data.name_match_result : null;

    let message: string;
    if (valid && isSandbox) {
      message =
        'Bank account validated in Cashfree Sandbox (test only — does not approve live payouts or production KYC).';
    } else if (valid) {
      message = 'Bank account verified successfully.';
    } else if (isSandbox) {
      message = `Cashfree Sandbox returned status ${accountStatus}. Bank account remains pending verification.`;
    } else {
      message = `Bank account could not be verified (status: ${accountStatus}). Please check account number and IFSC.`;
    }

    return {
      provider: 'cashfree_secure_id',
      environment: env,
      isSandbox,
      valid,
      accountStatus,
      accountStatusCode,
      referenceId,
      nameAtBank,
      bankName,
      branch,
      city,
      nameMatchScore,
      nameMatchResult,
      message,
    };
  }

  /**
   * Calls Cashfree Secure ID UPI VPA verification V2 (POST /upi/penny-drop).
   * - Never logs raw VPA, bank account number, or API secrets.
   * - Masks any returned bank_account to last 4 digits before returning.
   * - Strictly marks sandbox results (`isSandbox: true`) so callers never approve live payouts.
   */
  async verifyUpiVpa(input: UpiVpaVerifyInput): Promise<UpiVpaVerifyResult> {
    if (!input?.consentAccepted) {
      throw new BadRequestException('Explicit consent is required to verify your UPI ID.');
    }
    if (!this.hasCashfreeConfig()) {
      throw new ServiceUnavailableException(
        'UPI verification provider is not configured. Your UPI ID remains unverified.',
      );
    }

    const vpa = String(input.vpa || '').trim().toLowerCase();
    if (!/^[\w.\-]{2,256}@[a-zA-Z]{2,64}$/.test(vpa)) {
      throw new BadRequestException('Enter a valid UPI ID (e.g. yourname@okaxis).');
    }

    const verificationId = `cb_vpa_${crypto.randomBytes(10).toString('hex')}`;
    const payload: Record<string, unknown> = {
      verification_id: verificationId,
      vpa,
      user_consent: {
        obtained: true,
        type: 'EXPLICIT',
        timestamp: new Date().toISOString(),
        purpose: 'Verifying UPI VPA ownership for KoBuddy companion payouts',
      },
    };
    const cleanName = typeof input.name === 'string' ? input.name.trim().slice(0, 100) : '';
    if (cleanName.length > 0) {
      payload.name = cleanName;
    }
    if (input.merchantUserId?.trim()) {
      payload.merchant_user_id = input.merchantUserId.trim().slice(0, 50);
    }

    const env = this.getEnvironment();
    const isSandbox = env === 'sandbox';
    if (isSandbox) {
      const defaultDummyVpas = [
        'success@upi',
        'failure@upi',
        'test@upi',
        'success@razorpay',
        'failure@razorpay',
        'john@upi',
      ];
      const extraDummyVpas = String(process.env.CASHFREE_SANDBOX_TEST_VPAS || '')
        .split(',')
        .map((v) => v.trim().toLowerCase())
        .filter((v) => v.length >= 5 && v !== '*');
      const allowedDummyVpas = new Set([...defaultDummyVpas, ...extraDummyVpas]);
      if (!allowedDummyVpas.has(vpa)) {
        throw new BadRequestException(
          'Cashfree Sandbox only accepts documented dummy test UPI IDs. Real VPAs are blocked in sandbox mode.',
        );
      }
    }
    const data = await this.postJson(
      '/upi/penny-drop',
      payload,
      'UPI verification provider',
    );

    const status = String(data?.status || 'UNKNOWN').toUpperCase();
    const valid = status === 'VALID';
    const referenceId =
      data?.reference_id != null && String(data.reference_id).trim().length > 0
        ? String(data.reference_id)
        : null;
    const nameAtBank = typeof data?.name_at_bank === 'string' ? data.name_at_bank : null;
    const rawLinkedAcc = typeof data?.bank_account === 'string' ? data.bank_account.replace(/\s+/g, '') : '';
    const bankAccountMasked = rawLinkedAcc.length >= 4 ? `••••${rawLinkedAcc.slice(-4)}` : null;
    const ifsc = typeof data?.ifsc === 'string' && data.ifsc.trim() ? data.ifsc.trim().toUpperCase() : null;

    let message: string;
    if (valid && isSandbox) {
      message =
        'UPI ID validated in Cashfree Sandbox (test only — does not approve live payouts).';
    } else if (valid) {
      message = 'UPI ID verified successfully.';
    } else if (isSandbox) {
      message = `Cashfree Sandbox returned status ${status}. UPI ID remains unverified.`;
    } else {
      message = `UPI ID could not be verified (status: ${status}). Please check your VPA and retry.`;
    }

    return {
      provider: 'cashfree_secure_id',
      environment: env,
      isSandbox,
      valid,
      status,
      verificationId: String(data?.verification_id || verificationId),
      referenceId,
      nameAtBank,
      bankAccountMasked,
      ifsc,
      message,
    };
  }
}
