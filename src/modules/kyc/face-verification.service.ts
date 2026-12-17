import { Injectable, Logger } from '@nestjs/common';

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
    return Boolean(this.getServiceUrl());
  }

  async verifyLiveSelfieLiveness(imageUrl: string): Promise<SelfieLivenessResult> {
    const baseUrl = this.getServiceUrl();
    if (!baseUrl) {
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
