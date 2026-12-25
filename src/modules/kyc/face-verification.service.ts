import { Injectable, Logger, Optional } from '@nestjs/common';
import * as crypto from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { basename, join } from 'path';
import { PrismaService } from '../../prisma/prisma.service';

export type FaceLivenessStatus = 'verified' | 'retry_required' | 'manual_review';
export type PhotoMatchItemStatus = 'matched' | 'mismatch' | 'no_face' | 'manual_review';

export interface SelfieLivenessResult {
  configured: boolean;
  provider: string;
  status: FaceLivenessStatus;
  isLive: boolean | null;
  singleFace: boolean | null;
  livenessScore: number | null;
  faceTemplateId: string | null;
  isSandbox?: boolean;
  message: string;
}

export interface PhotoMatchCandidate {
  url: string;
  kind: 'profile' | 'gallery';
}

export interface PhotoMatchItemResult extends PhotoMatchCandidate {
  status: PhotoMatchItemStatus;
  similarity: number | null;
  reason: string;
}

export interface BatchPhotoMatchResult {
  configured: boolean;
  provider: string;
  photos: PhotoMatchItemResult[];
}

/**
 * Pluggable face liveness + face-match adapter.
 *
 * Designed for a free self-hosted open-source microservice (e.g. FastAPI running
 * InsightFace ArcFace + Silent-Face-Anti-Spoofing) via FACE_MATCH_SERVICE_URL,
 * with optional bearer key FACE_MATCH_API_KEY. Never fakes a pass when unconfigured.
 */
@Injectable()
export class FaceVerificationService {
  private readonly logger = new Logger(FaceVerificationService.name);
  private readonly timeoutMs = 10_000;

  constructor(@Optional() private readonly prisma?: PrismaService) {}

  private getServiceUrl(): string | null {
    const raw = process.env.FACE_MATCH_SERVICE_URL?.trim();
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      if (!['http:', 'https:'].includes(parsed.protocol)) return null;
      return raw.replace(/\/+$/, '');
    } catch {
      return null;
    }
  }

  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const apiKey = process.env.FACE_MATCH_API_KEY?.trim();
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
  }

  private getMatchThreshold(): number {
    const parsed = Number(process.env.FACE_MATCH_THRESHOLD);
    return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : 0.55;
  }

  private getLivenessThreshold(): number {
    const parsed = Number(process.env.FACE_LIVENESS_THRESHOLD);
    return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : 0.75;
  }

  isConfigured(): boolean {
    return Boolean(this.getServiceUrl() || this.hasCashfreeConfig());
  }

  private hasCashfreeConfig(): boolean {
    return Boolean(
      process.env.CASHFREE_SECURE_ID_CLIENT_ID?.trim() &&
        process.env.CASHFREE_SECURE_ID_CLIENT_SECRET?.trim() &&
        process.env.CASHFREE_SECURE_ID_BASE_URL?.trim(),
    );
  }

  private async loadSafeImageBytes(
    imageUrl: string,
    ownerCompanionId?: string,
  ): Promise<{ bytes: Buffer; mime: string; name: string } | null> {
    const clean = String(imageUrl || '').trim();
    if (!clean) return null;

    // Support authenticated private Companion uploads stored in PostgreSQL BYTEA
    const privateMatch = clean.match(/^\/api\/v1\/companion\/uploads\/files\/([a-f0-9-]{36})$/i);
    if (privateMatch && this.prisma?.uploadedFile?.findUnique) {
      try {
        const rec = await this.prisma.uploadedFile.findUnique({
          where: { id: privateMatch[1] },
          select: { companionId: true, mimeType: true, data: true, originalName: true },
        });
        if (!rec?.data) return null;
        if (ownerCompanionId && rec.companionId !== ownerCompanionId) return null;
        const mime = rec.mimeType || 'image/jpeg';
        const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
        return {
          bytes: Buffer.from(rec.data),
          mime,
          name: `selfie.${ext}`,
        };
      } catch {
        return null;
      }
    }

    if (clean.startsWith('/uploads/') || clean.startsWith('/api/v1/uploads/')) {
      const safeName = basename(clean);
      if (!/^[a-zA-Z0-9._-]+\.(jpe?g|jfif|png|webp)$/i.test(safeName)) return null;
      const candidates = [
        join(process.cwd(), 'uploads', 'kyc', 'selfies', safeName),
        join(process.cwd(), 'uploads', safeName),
      ];
      const match = candidates.find((p) => existsSync(p));
      if (!match) return null;
      return {
        bytes: readFileSync(match),
        mime: safeName.toLowerCase().endsWith('.png')
          ? 'image/png'
          : safeName.toLowerCase().endsWith('.webp')
            ? 'image/webp'
            : 'image/jpeg',
        name: safeName,
      };
    }

    try {
      const parsed = new URL(clean);
      if (parsed.protocol !== 'https:') return null;
      const res = await fetch(parsed.toString(), { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) return null;
      const arr = await res.arrayBuffer();
      if (arr.byteLength === 0 || arr.byteLength > 5 * 1024 * 1024) return null;
      const mime = String(res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
      return { bytes: Buffer.from(arr), mime: mime || 'image/jpeg', name: 'selfie.jpg' };
    } catch {
      return null;
    }
  }

  private async verifyWithCashfreeFaceLiveness(
    imageUrl: string,
    ownerCompanionId?: string,
  ): Promise<SelfieLivenessResult> {
    const baseUrl = (process.env.CASHFREE_SECURE_ID_BASE_URL || '').trim().replace(/\/+$/, '');
    const isSandbox =
      process.env.NODE_ENV !== 'production' || /sandbox\.cashfree\.com/i.test(baseUrl);
    const loaded = await this.loadSafeImageBytes(imageUrl, ownerCompanionId);
    if (!loaded) {
      return {
        configured: true,
        provider: 'cashfree_face_liveness',
        status: 'manual_review',
        isLive: null,
        singleFace: null,
        livenessScore: null,
        faceTemplateId: null,
        isSandbox,
        message: 'Selfie could not be read securely for automated liveness. Queued for manual review.',
      };
    }

    const form = new FormData();
    form.append('verification_id', `cb_cp_${crypto.randomBytes(8).toString('hex')}`);
    form.append('image', new Blob([new Uint8Array(loaded.bytes)], { type: loaded.mime }), loaded.name);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${baseUrl}/face-liveness`, {
        method: 'POST',
        headers: {
          'x-client-id': process.env.CASHFREE_SECURE_ID_CLIENT_ID!.trim(),
          'x-client-secret': process.env.CASHFREE_SECURE_ID_CLIENT_SECRET!.trim(),
          'x-api-version': (process.env.CASHFREE_SECURE_ID_API_VERSION || '2024-12-01').trim(),
        },
        body: form,
        signal: controller.signal,
      });
      if (!res.ok) {
        this.logger.warn(`Cashfree face-liveness returned HTTP ${res.status}.`);
        return {
          configured: true,
          provider: 'cashfree_face_liveness',
          status: 'manual_review',
          isLive: null,
          singleFace: null,
          livenessScore: null,
          faceTemplateId: null,
          isSandbox,
          message: 'Automated liveness check could not confirm right now. Queued for manual review.',
        };
      }
      const data: any = await res.json();
      const providerStatus = String(data?.status || '').toUpperCase();
      const livenessScore =
        typeof data?.liveness_score === 'number' && Number.isFinite(data.liveness_score)
          ? data.liveness_score
          : null;
      const isLive = typeof data?.liveness === 'boolean' ? data.liveness : null;
      const threshold = this.getLivenessThreshold();

      if (providerStatus === 'MULTIPLE_FACES_DETECTED') {
        return {
          configured: true,
          provider: 'cashfree_face_liveness',
          status: 'retry_required',
          isLive: false,
          singleFace: false,
          livenessScore,
          faceTemplateId: null,
          isSandbox,
          message: 'Multiple faces detected. Ensure only you are in the frame and retake.',
        };
      }
      if (providerStatus === 'FACE_NOT_DETECTED') {
        return {
          configured: true,
          provider: 'cashfree_face_liveness',
          status: 'retry_required',
          isLive: false,
          singleFace: false,
          livenessScore,
          faceTemplateId: null,
          isSandbox,
          message: 'No clear face detected. Retake in good lighting facing the front camera.',
        };
      }
      if (
        providerStatus === 'REAL_FACE_NOT_DETECTED' ||
        isLive === false ||
        (livenessScore !== null && livenessScore < threshold)
      ) {
        return {
          configured: true,
          provider: 'cashfree_face_liveness',
          status: 'retry_required',
          isLive: false,
          singleFace: true,
          livenessScore,
          faceTemplateId: null,
          isSandbox,
          message: 'Live selfie could not pass anti-spoofing check (photo/screen replay rejected). Please retake.',
        };
      }
      if (providerStatus === 'SUCCESS' && isLive === true && !isSandbox) {
        return {
          configured: true,
          provider: 'cashfree_face_liveness',
          status: 'verified',
          isLive: true,
          singleFace: true,
          livenessScore,
          faceTemplateId: null,
          isSandbox: false,
          message: 'Live selfie verified by anti-spoofing provider.',
        };
      }
      return {
        configured: true,
        provider: 'cashfree_face_liveness',
        status: 'manual_review',
        isLive: isLive === true ? true : null,
        singleFace: true,
        livenessScore,
        faceTemplateId: null,
        isSandbox,
        message: isSandbox
          ? 'Sandbox liveness check completed (not valid for production KYC approval). Queued for review.'
          : 'Selfie saved for manual liveness review.',
      };
    } catch {
      this.logger.warn('Cashfree face-liveness request failed or timed out.');
      return {
        configured: true,
        provider: 'cashfree_face_liveness',
        status: 'manual_review',
        isLive: null,
        singleFace: null,
        livenessScore: null,
        faceTemplateId: null,
        isSandbox,
        message: 'Automated liveness check is temporarily unavailable. Queued for manual review.',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async verifyLiveSelfieLiveness(
    imageUrl: string,
    ownerCompanionId?: string,
  ): Promise<SelfieLivenessResult> {
    const baseUrl = this.getServiceUrl();
    if (!baseUrl) {
      if (this.hasCashfreeConfig()) {
        return this.verifyWithCashfreeFaceLiveness(imageUrl, ownerCompanionId);
      }
      return {
        configured: false,
        provider: 'manual_review',
        status: 'manual_review',
        isLive: null,
        singleFace: null,
        livenessScore: null,
        faceTemplateId: null,
        message:
          'Automated liveness/face-record service is not configured. Your private selfie is saved for manual review.',
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${baseUrl}/v1/liveness-and-enroll`, {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify({
          imageUrl,
          livenessThreshold: this.getLivenessThreshold(),
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        this.logger.warn(`Face liveness service returned HTTP ${res.status}.`);
        return {
          configured: true,
          provider: 'face_service',
          status: 'manual_review',
          isLive: null,
          singleFace: null,
          livenessScore: null,
          faceTemplateId: null,
          message: 'Liveness check could not be confirmed automatically. Queued for manual review.',
        };
      }

      const data: any = await res.json();
      const livenessScore =
        typeof data?.livenessScore === 'number' && Number.isFinite(data.livenessScore)
          ? data.livenessScore
          : null;
      const singleFace = typeof data?.singleFace === 'boolean' ? data.singleFace : null;
      const isLive = typeof data?.isLive === 'boolean' ? data.isLive : null;
      const threshold = this.getLivenessThreshold();

      if (singleFace === false) {
        return {
          configured: true,
          provider: 'face_service',
          status: 'retry_required',
          isLive,
          singleFace: false,
          livenessScore,
          faceTemplateId: null,
          message: 'Please ensure exactly one face is clearly visible in the selfie frame.',
        };
      }

      if (isLive === false || (livenessScore !== null && livenessScore < threshold)) {
        return {
          configured: true,
          provider: 'face_service',
          status: 'retry_required',
          isLive: false,
          singleFace,
          livenessScore,
          faceTemplateId: null,
          message:
            'Live selfie could not pass anti-spoofing check. Retake in good lighting without a photo or screen.',
        };
      }

      if (isLive === true && singleFace === true) {
        return {
          configured: true,
          provider: 'face_service',
          status: 'verified',
          isLive: true,
          singleFace: true,
          livenessScore,
          faceTemplateId:
            typeof data?.faceTemplateId === 'string' && data.faceTemplateId.trim()
              ? data.faceTemplateId.trim()
              : null,
          message: 'Live selfie verified and private face record saved.',
        };
      }

      return {
        configured: true,
        provider: 'face_service',
        status: 'manual_review',
        isLive,
        singleFace,
        livenessScore,
        faceTemplateId: null,
        message: 'Selfie saved for manual liveness review.',
      };
    } catch {
      this.logger.warn('Face liveness service request failed or timed out.');
      return {
        configured: true,
        provider: 'face_service',
        status: 'manual_review',
        isLive: null,
        singleFace: null,
        livenessScore: null,
        faceTemplateId: null,
        message: 'Automated liveness check is temporarily unavailable. Queued for manual review.',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async comparePhotosAgainstSelfie(
    referenceSelfieUrl: string,
    candidates: PhotoMatchCandidate[],
  ): Promise<BatchPhotoMatchResult> {
    const cleanCandidates = candidates.filter(
      (c) => typeof c.url === 'string' && c.url.trim().length > 0,
    );
    const baseUrl = this.getServiceUrl();

    if (!baseUrl) {
      return {
        configured: false,
        provider: 'manual_review',
        photos: cleanCandidates.map((c) => ({
          ...c,
          status: 'manual_review' as const,
          similarity: null,
          reason:
            'Automated face-match service is not configured yet. Queued for manual review against your private selfie.',
        })),
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${baseUrl}/v1/compare-batch`, {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify({
          referenceUrl: referenceSelfieUrl,
          candidateUrls: cleanCandidates.map((c) => c.url),
          threshold: this.getMatchThreshold(),
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        this.logger.warn(`Face compare service returned HTTP ${res.status}.`);
        return {
          configured: true,
          provider: 'face_service',
          photos: cleanCandidates.map((c) => ({
            ...c,
            status: 'manual_review' as const,
            similarity: null,
            reason: 'Face comparison could not complete automatically. Queued for manual review.',
          })),
        };
      }

      const data: any = await res.json();
      const results: any[] = Array.isArray(data?.results) ? data.results : [];
      const threshold = this.getMatchThreshold();

      return {
        configured: true,
        provider: 'face_service',
        photos: cleanCandidates.map((c, idx) => {
          const r =
            results.find((item) => item?.url === c.url) ??
            results[idx] ??
            null;
          const similarity =
            typeof r?.similarity === 'number' && Number.isFinite(r.similarity)
              ? Math.round(r.similarity * 1000) / 1000
              : null;
          const rawStatus = String(r?.status || '').toLowerCase();

          if (rawStatus === 'no_face' || r?.faceDetected === false) {
            return {
              ...c,
              status: 'no_face' as const,
              similarity,
              reason: 'No clear face detected in this photo. Please upload a clear front-facing photo.',
            };
          }
          if (rawStatus === 'matched' || (similarity !== null && similarity >= threshold)) {
            return {
              ...c,
              status: 'matched' as const,
              similarity,
              reason: 'Matched with your private live selfie.',
            };
          }
          if (rawStatus === 'mismatch' || (similarity !== null && similarity < threshold)) {
            return {
              ...c,
              status: 'mismatch' as const,
              similarity,
              reason:
                'Face did not clearly match your private live selfie. Replace this photo or wait for manual review.',
            };
          }
          return {
            ...c,
            status: 'manual_review' as const,
            similarity,
            reason: 'Queued for manual photo review against your private live selfie.',
          };
        }),
      };
    } catch {
      this.logger.warn('Face compare service request failed or timed out.');
      return {
        configured: true,
        provider: 'face_service',
        photos: cleanCandidates.map((c) => ({
          ...c,
          status: 'manual_review' as const,
          similarity: null,
          reason: 'Automated face match is temporarily unavailable. Queued for manual review.',
        })),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
