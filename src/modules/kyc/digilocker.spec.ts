import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { KycService } from './kyc.service';
import { CashfreeSecureIdService } from './cashfree-secure-id.service';

describe('Companion Cashfree DigiLocker V2 flow', () => {
  const originalEnv = process.env;
  let storedConsents: Record<string, any> | null;
  let prisma: any;
  let progressEngine: any;
  let cashfree: CashfreeSecureIdService;
  let service: KycService;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      CASHFREE_SECURE_ID_CLIENT_ID: 'test-client-id',
      CASHFREE_SECURE_ID_CLIENT_SECRET: 'test-client-secret',
      CASHFREE_SECURE_ID_BASE_URL: 'https://sandbox.cashfree.com/verification',
      CASHFREE_SECURE_ID_API_VERSION: '2025-11-01',
    };
    storedConsents = null;
    prisma = {
      companionKYC: {
        findUnique: jest.fn(async () =>
          storedConsents ? { declarationConsents: storedConsents } : null,
        ),
        upsert: jest.fn(async ({ create, update }: any) => {
          storedConsents = (update?.declarationConsents ?? create?.declarationConsents) as any;
          return { declarationConsents: storedConsents };
        }),
      },
    };
    progressEngine = { getOnboardingStatus: jest.fn() };
    cashfree = new CashfreeSecureIdService();
    service = new KycService(prisma, progressEngine, undefined, undefined, undefined, cashfree);
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  it.each([403, 429])('leaves verification pending on provider HTTP %i without exposing provider details or retrying', async (status) => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: false,
      status,
      json: async () => ({
        code: status === 403 ? 'ip_validation_failed' : 'rate_limit_exceeded',
        message: 'provider-private-details 192.0.2.1',
      }),
    } as any);
    const expected = status === 403 ? /IP whitelist is pending/ : /rate limit reached/;
    await expect(cashfree.getDigiLockerStatus('dummy-test-id')).rejects.toThrow(expected);
    await expect(
      cashfree.createDigiLockerUrl('dummy-test-id', 'https://example.com/return'),
    ).rejects.toThrow(expected);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects initiating DigiLocker without explicit consent', async () => {
    await expect(
      service.startDigiLockerAadhaar('cmp-1', { consentAccepted: false }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('fails truthfully with 503 when Cashfree config is missing', async () => {
    delete process.env.CASHFREE_SECURE_ID_CLIENT_ID;
    await expect(
      service.startDigiLockerAadhaar('cmp-1', { consentAccepted: true }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('does not call Get Document API while DigiLocker status is PENDING', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          verification_id: 'cb_cmp_test_1',
          reference_id: 'ref-100',
          url: 'https://sandbox.cashfree.com/digilocker/session/abc',
          status: 'PENDING',
        }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          verification_id: 'cb_cmp_test_1',
          reference_id: 'ref-100',
          status: 'PENDING',
          document_consent: [],
        }),
      } as any);

    const started = await service.startDigiLockerAadhaar('cmp-1', { consentAccepted: true });
    expect(started.status).toBe('PENDING');
    expect(started.isSandbox).toBe(true);
    expect(started.url).toMatch(/^https:\/\//);

    const status = await service.checkDigiLockerAadhaarStatus('cmp-1', started.verificationId);
    expect(status.status).toBe('PENDING');
    expect(status.verified).toBe(false);
    expect(status.sandboxVerified).toBe(false);
    expect(status.photoFetched).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects querying a verificationId that does not belong to the companion', async () => {
    storedConsents = {
      digilocker: { verificationId: 'cb_cmp_owner', status: 'PENDING' },
    };
    await expect(
      service.checkDigiLockerAadhaarStatus('cmp-1', 'cb_cmp_other'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('marks PHOTO_MISSING and never verifies when photo_link is absent', async () => {
    storedConsents = {
      digilocker: {
        provider: 'cashfree_digilocker',
        environment: 'sandbox',
        verificationId: 'cb_cmp_nophoto',
        referenceId: 'ref-200',
        status: 'PENDING',
        photoFetched: false,
      },
    };
    jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          verification_id: 'cb_cmp_nophoto',
          reference_id: 'ref-200',
          status: 'AUTHENTICATED',
        }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ name: 'Test User' }),
      } as any);

    const res = await service.checkDigiLockerAadhaarStatus('cmp-1', 'cb_cmp_nophoto');
    expect(res.status).toBe('PHOTO_MISSING');
    expect(res.verified).toBe(false);
    expect(res.sandboxVerified).toBe(false);
    expect(res.photoFetched).toBe(false);
    expect(JSON.stringify(storedConsents)).not.toContain('photo_link');
  });

  it('fetches photo_link in memory only and never approves production KYC in sandbox', async () => {
    const fakePhotoB64 = Buffer.from('synthetic-jpeg-bytes').toString('base64');
    storedConsents = {
      accurate_info: true,
      digilocker: {
        provider: 'cashfree_digilocker',
        environment: 'sandbox',
        verificationId: 'cb_cmp_sbx',
        referenceId: 'ref-300',
        status: 'PENDING',
        photoFetched: false,
      },
    };
    const fetchMock = jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          verification_id: 'cb_cmp_sbx',
          reference_id: 'ref-300',
          status: 'AUTHENTICATED',
        }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          name: 'Test User',
          photo_link: fakePhotoB64,
        }),
      } as any);

    const res = await service.checkDigiLockerAadhaarStatus('cmp-1', 'cb_cmp_sbx');
    expect(res.status).toBe('VERIFIED_SANDBOX');
    expect(res.verified).toBe(false);
    expect(res.sandboxVerified).toBe(true);
    expect(res.photoFetched).toBe(true);
    expect(res.photoByteLength).toBe(Buffer.from('synthetic-jpeg-bytes').length);
    // Guarantee raw photo never leaks into response or DB record
    expect(JSON.stringify(res)).not.toContain(fakePhotoB64);
    expect(JSON.stringify(res)).not.toContain('photo_link');
    expect(JSON.stringify(storedConsents)).not.toContain(fakePhotoB64);
    expect(storedConsents?.accurate_info).toBe(true);
    // Ensure sandbox never sets production identitySubmittedAt
    const upsertCall = prisma.companionKYC.upsert.mock.calls[0][0];
    expect(upsertCall.update.identitySubmittedAt).toBeUndefined();

    // Idempotent duplicate check does not re-hit Cashfree
    const again = await service.checkDigiLockerAadhaarStatus('cmp-1', 'cb_cmp_sbx');
    expect(again.status).toBe('VERIFIED_SANDBOX');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sets VERIFIED and identitySubmittedAt in production without saving raw photo', async () => {
    process.env.CASHFREE_SECURE_ID_BASE_URL = 'https://api.cashfree.com/verification';
    const fakePhotoB64 = Buffer.from('prod-jpeg-bytes').toString('base64');
    storedConsents = {
      digilocker: {
        provider: 'cashfree_digilocker',
        environment: 'production',
        verificationId: 'cb_cmp_prod',
        referenceId: 'ref-400',
        status: 'PENDING',
        photoFetched: false,
      },
    };
    jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          verification_id: 'cb_cmp_prod',
          reference_id: 'ref-400',
          status: 'AUTHENTICATED',
        }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          name: 'Prod Test',
          photo_link: fakePhotoB64,
        }),
      } as any);

    const res = await service.checkDigiLockerAadhaarStatus('cmp-1', 'cb_cmp_prod');
    expect(res.status).toBe('VERIFIED');
    expect(res.verified).toBe(true);
    expect(res.sandboxVerified).toBe(false);
    expect(res.photoFetched).toBe(true);
    expect(JSON.stringify(res)).not.toContain(fakePhotoB64);
    expect(JSON.stringify(storedConsents)).not.toContain(fakePhotoB64);
    const upsertCall = prisma.companionKYC.upsert.mock.calls[0][0];
    expect(upsertCall.update.identitySubmittedAt).toBeInstanceOf(Date);
  });

  it('supports PAN and DRIVING_LICENSE DigiLocker flows without requiring photo_link', async () => {
    storedConsents = null;
    jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          verification_id: 'cb_cmp_dl_1',
          reference_id: 'ref-dl-1',
          url: 'https://sandbox.cashfree.com/digilocker/dl/abc',
          status: 'PENDING',
        }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          verification_id: 'cb_cmp_dl_1',
          reference_id: 'ref-dl-1',
          status: 'AUTHENTICATED',
        }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: 'SUCCESS',
          xml_file: 'https://sandbox.example/signed-xml',
        }),
      } as any);

    const started = await service.startDigiLockerAadhaar('cmp-1', {
      consentAccepted: true,
      documentType: 'DRIVING_LICENCE',
    });
    expect(started.documentType).toBe('DRIVING_LICENSE');

    const res = await service.checkDigiLockerAadhaarStatus('cmp-1', started.verificationId);
    expect(res.documentType).toBe('DRIVING_LICENSE');
    expect(res.status).toBe('VERIFIED_SANDBOX');
    expect(res.sandboxVerified).toBe(true);
    expect(res.documentFetched).toBe(true);
    expect(JSON.stringify(res)).not.toContain('signed-xml');
    expect(JSON.stringify(storedConsents)).not.toContain('signed-xml');
  });
});
