import { FaceVerificationService } from './face-verification.service';
import { KycService } from './kyc.service';

describe('FaceVerificationService & 9-photo match', () => {
  const origEnv = { ...process.env };
  const origFetch = global.fetch;

  afterEach(() => {
    process.env = { ...origEnv };
    global.fetch = origFetch;
    jest.restoreAllMocks();
  });

  it('returns truthful manual_review when FACE_MATCH_SERVICE_URL is unset', async () => {
    delete process.env.FACE_MATCH_SERVICE_URL;
    const face = new FaceVerificationService();

    const liveness = await face.verifyLiveSelfieLiveness('https://private.test/selfie.jpg');
    expect(liveness).toMatchObject({
      configured: false,
      status: 'manual_review',
      isLive: null,
      faceTemplateId: null,
    });

    const batch = await face.comparePhotosAgainstSelfie('https://private.test/selfie.jpg', [
      { url: 'https://cdn.test/cover.jpg', kind: 'profile' },
      { url: 'https://cdn.test/g1.jpg', kind: 'gallery' },
    ]);
    expect(batch.configured).toBe(false);
    expect(batch.photos.every((p) => p.status === 'manual_review')).toBe(true);
  });

  it('flags spoof/non-live selfies for retry when configured provider rejects liveness', async () => {
    process.env.FACE_MATCH_SERVICE_URL = 'http://face-service.internal:8000';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ isLive: false, singleFace: true, livenessScore: 0.21 }),
    }) as any;

    const face = new FaceVerificationService();
    const res = await face.verifyLiveSelfieLiveness('https://private.test/selfie.jpg');
    expect(res.status).toBe('retry_required');
    expect(res.isLive).toBe(false);
  });

  it('returns retake_required on gallery mismatch without repeating Aadhaar KYC', async () => {
    process.env.FACE_MATCH_SERVICE_URL = 'http://face-service.internal:8000';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          { url: 'https://cdn.test/cover.jpg', status: 'matched', similarity: 0.89 },
          { url: 'https://cdn.test/g1.jpg', status: 'mismatch', similarity: 0.28 },
          { url: 'https://cdn.test/g2.jpg', status: 'no_face', faceDetected: false },
        ],
      }),
    }) as any;

    const prisma = {
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          photoUrl: 'https://cdn.test/cover.jpg',
          galleryPhotos: [
            { url: 'https://cdn.test/g1.jpg' },
            { url: 'https://cdn.test/g2.jpg' },
          ],
        }),
      },
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({
          identitySubmittedAt: new Date('2026-12-16T10:00:00Z'),
          selfieImageUrl: 'https://private.test/selfie.jpg',
        }),
      },
    };

    const face = new FaceVerificationService();
    const kyc = new KycService(prisma as any, {} as any, undefined, undefined, face);
    const res = await kyc.evaluatePhotoMatch('comp-1');

    expect(res).toMatchObject({
      matched: false,
      status: 'retake_required',
      matchedCount: 1,
      mismatchCount: 2,
      manualReviewCount: 0,
      repeatAadhaarRequired: false,
      aadhaarKycDone: true,
    });
  });

  it('marks matched only when all public photos match a configured provider', async () => {
    process.env.FACE_MATCH_SERVICE_URL = 'http://face-service.internal:8000';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          { url: 'https://cdn.test/cover.jpg', status: 'matched', similarity: 0.86 },
          { url: 'https://cdn.test/g1.jpg', status: 'matched', similarity: 0.81 },
        ],
      }),
    }) as any;

    const prisma = {
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          photoUrl: 'https://cdn.test/cover.jpg',
          galleryPhotos: [{ url: 'https://cdn.test/g1.jpg' }],
        }),
      },
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({
          identitySubmittedAt: new Date('2026-12-16T10:00:00Z'),
          selfieImageUrl: 'https://private.test/selfie.jpg',
        }),
      },
    };

    const face = new FaceVerificationService();
    const kyc = new KycService(prisma as any, {} as any, undefined, undefined, face);
    const res = await kyc.evaluatePhotoMatch('comp-1');

    expect(res).toMatchObject({
      matched: true,
      status: 'matched',
      matchedCount: 2,
      mismatchCount: 0,
      repeatAadhaarRequired: false,
    });
  });

  it('degrades to manual_review on provider timeout/error without throwing', async () => {
    process.env.FACE_MATCH_SERVICE_URL = 'http://face-service.internal:8000';
    global.fetch = jest.fn().mockRejectedValue(new Error('timeout')) as any;

    const face = new FaceVerificationService();
    const res = await face.comparePhotosAgainstSelfie('https://private.test/selfie.jpg', [
      { url: 'https://cdn.test/cover.jpg', kind: 'profile' },
    ]);
    expect(res.photos[0].status).toBe('manual_review');
  });

  it('uses Cashfree face-liveness with strict sandbox isolation and spoof rejection when FACE_MATCH_SERVICE_URL is unset', async () => {
    delete process.env.FACE_MATCH_SERVICE_URL;
    process.env.CASHFREE_SECURE_ID_CLIENT_ID = 'cf_id';
    process.env.CASHFREE_SECURE_ID_CLIENT_SECRET = 'cf_sec';
    process.env.CASHFREE_SECURE_ID_BASE_URL = 'https://sandbox.cashfree.com/verification';
    const face = new FaceVerificationService();

    // First fetch downloads selfie image bytes; second posts to Cashfree face-liveness
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer,
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: 'SUCCESS', liveness: true, liveness_score: 0.96 }),
      }) as any;

    const sb = await face.verifyLiveSelfieLiveness('https://cdn.test/selfie.jpg');
    expect(sb.provider).toBe('cashfree_face_liveness');
    expect(sb.isSandbox).toBe(true);
    expect(sb.status).toBe('manual_review');

    // Spoof rejection
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer,
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: 'REAL_FACE_NOT_DETECTED', liveness: false, liveness_score: 0.12 }),
      }) as any;

    const spoof = await face.verifyLiveSelfieLiveness('https://cdn.test/spoof.jpg');
    expect(spoof.status).toBe('retry_required');
    expect(spoof.isLive).toBe(false);
  });
});
