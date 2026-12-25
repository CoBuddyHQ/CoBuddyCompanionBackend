import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  calculateExactAge,
  parseStrictIsoDate,
} from '../../common/utils/field-validation.util';
import type {
  CreateProfileChangeRequestDto,
  ProfileChangeDecisionDto,
} from './dto/profile-change-request.dto';

@Injectable()
export class ProfileChangeRequestService {
  private readonly logger = new Logger(ProfileChangeRequestService.name);

  constructor(private readonly prisma: PrismaService) {}

  async listMine(companionId: string) {
    const items = await this.prisma.profileChangeRequest.findMany({
      where: { applicantId: companionId, applicantType: 'COMPANION' },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });
    return { items };
  }

  async createRequest(companionId: string, dto: CreateProfileChangeRequestDto) {
    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      select: {
        id: true,
        displayName: true,
        phone: true,
        dateOfBirth: true,
        gender: true,
        city: true,
        photoUrl: true,
        verificationStatus: true,
        kyc: {
          select: {
            legalFirstName: true,
            legalLastName: true,
          },
        },
      },
    });
    if (!companion) throw new NotFoundException('Companion not found');

    const currentLegalName = [companion.kyc?.legalFirstName, companion.kyc?.legalLastName]
      .filter(Boolean)
      .join(' ')
      .trim();
    const currentDobIso = companion.dateOfBirth
      ? companion.dateOfBirth.toISOString().slice(0, 10)
      : null;

    const requestedFields: Record<string, string> = {};
    if (dto.legalName !== undefined && dto.legalName !== currentLegalName) {
      requestedFields.legalName = dto.legalName;
    }
    if (dto.displayName !== undefined && dto.displayName !== companion.displayName) {
      requestedFields.displayName = dto.displayName;
    }
    if (dto.dateOfBirth !== undefined && dto.dateOfBirth !== currentDobIso) {
      const parsedDate = parseStrictIsoDate(dto.dateOfBirth);
      if (!parsedDate) {
        throw new BadRequestException('Enter a valid date of birth in YYYY-MM-DD format.');
      }
      const exactAge = calculateExactAge(parsedDate);
      if (exactAge < 18 || exactAge > 120) {
        throw new BadRequestException('You must be at least 18 years old to register as a companion.');
      }
      requestedFields.dateOfBirth = dto.dateOfBirth;
    }
    if (dto.gender !== undefined && dto.gender !== companion.gender) {
      requestedFields.gender = dto.gender;
    }
    if (dto.photoUrl !== undefined && dto.photoUrl !== companion.photoUrl) {
      requestedFields.photoUrl = dto.photoUrl;
    }

    if (Object.keys(requestedFields).length === 0) {
      throw new BadRequestException(
        'Provide at least one changed identity or photo field to request review.',
      );
    }

    const existingPending = await this.prisma.profileChangeRequest.findFirst({
      where: {
        applicantId: companionId,
        applicantType: 'COMPANION',
        status: 'PENDING_REVIEW',
      },
    });
    if (existingPending) {
      throw new ConflictException(
        'You already have a profile change request pending review. Wait for the current decision before submitting another.',
      );
    }

    const previousSnapshot = {
      legalName: currentLegalName || null,
      displayName: companion.displayName ?? null,
      dateOfBirth: currentDobIso,
      gender: companion.gender ?? null,
      photoUrl: companion.photoUrl ?? null,
    };

    const faceMatchStatus = requestedFields.photoUrl ? 'pending_review' : null;
    const created = await this.prisma.profileChangeRequest.create({
      data: {
        applicantType: 'COMPANION',
        applicantId: companionId,
        requestedFields,
        previousSnapshot,
        reason: dto.reason || null,
        status: 'PENDING_REVIEW',
        faceMatchStatus,
        auditLog: [
          {
            action: 'SUBMITTED',
            actor: companionId,
            timestamp: new Date().toISOString(),
            notes: dto.reason || `Requested change to: ${Object.keys(requestedFields).join(', ')}`,
          },
        ],
      },
    });

    await this.prisma.notification
      ?.create?.({
        data: {
          companionId,
          type: 'system',
          title: 'Profile Change Submitted for Review',
          body: 'Re-verification required. Your current verified identity and profile photo remain active until authorized review approves your request.',
        },
      })
      .catch(() => {});

    const adminSynced = await this.syncToAdmin(created, companion);
    return {
      request: created,
      adminSynced,
      message:
        'Change request submitted for review. Your current verified identity remains active until review completes.',
    };
  }

  async applyAdminDecision(requestId: string, dto: ProfileChangeDecisionDto) {
    const decision = String(dto.status || '').toUpperCase();
    if (decision !== 'APPROVED' && decision !== 'REJECTED') {
      throw new BadRequestException('Decision status must be APPROVED or REJECTED.');
    }

    const existing = await this.prisma.profileChangeRequest.findUnique({
      where: { id: requestId },
    });
    if (!existing) throw new NotFoundException('Profile change request not found');
    if (existing.status !== 'PENDING_REVIEW') {
      return {
        success: true,
        alreadyDecided: true,
        status: existing.status,
        request: existing,
      };
    }

    const now = new Date();
    const existingAudit = Array.isArray(existing.auditLog) ? (existing.auditLog as any[]) : [];
    const nextAudit = [
      ...existingAudit,
      {
        action: `DECISION_${decision}`,
        actor: dto.reviewedByName || dto.reviewedByStaffId || 'admin',
        actorId: dto.reviewedByStaffId || null,
        timestamp: now.toISOString(),
        notes: dto.reviewNotes || null,
      },
    ];

    const updatedRequest = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.profileChangeRequest.updateMany({
        where: { id: requestId, status: 'PENDING_REVIEW' },
        data: {
          status: decision,
          reviewNotes: dto.reviewNotes || null,
          reviewedByStaffId: dto.reviewedByStaffId || null,
          reviewedByName: dto.reviewedByName || null,
          faceMatchStatus: dto.faceMatchStatus ?? existing.faceMatchStatus,
          decidedAt: now,
          auditLog: nextAudit,
        },
      });
      if (!claim.count) return null;

      if (decision === 'APPROVED') {
        const reqFields = (existing.requestedFields as Record<string, any>) || {};
        const compPatch: Record<string, any> = {};
        if (typeof reqFields.displayName === 'string') compPatch.displayName = reqFields.displayName;
        if (typeof reqFields.gender === 'string') compPatch.gender = reqFields.gender;
        if (typeof reqFields.photoUrl === 'string') compPatch.photoUrl = reqFields.photoUrl;
        if (typeof reqFields.dateOfBirth === 'string') {
          const parsedDob = parseStrictIsoDate(reqFields.dateOfBirth);
          if (parsedDob) compPatch.dateOfBirth = parsedDob;
        }
        if (Object.keys(compPatch).length > 0) {
          await tx.companion.update({
            where: { id: existing.applicantId },
            data: compPatch,
          });
        }
        if (typeof reqFields.legalName === 'string') {
          const parts = reqFields.legalName.trim().split(/\s+/);
          await tx.companionKYC.upsert({
            where: { companionId: existing.applicantId },
            update: {
              legalFirstName: parts[0] || '',
              legalLastName: parts.slice(1).join(' ') || '',
            },
            create: {
              companionId: existing.applicantId,
              legalFirstName: parts[0] || '',
              legalLastName: parts.slice(1).join(' ') || '',
            },
          });
        }
      }

      await tx.notification?.create?.({
        data: {
          companionId: existing.applicantId,
          type: 'system',
          title:
            decision === 'APPROVED'
              ? 'Profile Change Approved'
              : 'Profile Change Declined',
          body:
            decision === 'APPROVED'
              ? 'Your requested identity/photo changes were approved and applied to your profile.'
              : dto.reviewNotes
                ? `Your requested change was declined: ${dto.reviewNotes}. Your previous verified identity remains active.`
                : 'Your requested change was declined. Your previous verified identity remains active.',
        },
      });

      return tx.profileChangeRequest.findUnique({ where: { id: requestId } });
    });

    if (!updatedRequest) {
      const fresh = await this.prisma.profileChangeRequest.findUnique({
        where: { id: requestId },
      });
      return {
        success: true,
        alreadyDecided: true,
        status: fresh?.status,
        request: fresh,
      };
    }

    return {
      success: true,
      alreadyDecided: false,
      status: updatedRequest.status,
      request: updatedRequest,
    };
  }

  private async syncToAdmin(request: any, companion: any): Promise<boolean> {
    const adminUrl = process.env.ADMIN_API_URL?.trim();
    const secret = process.env.INTERNAL_SERVICE_SECRET?.trim();
    if (!adminUrl || !secret) return false;
    try {
      const res = await fetch(
        `${adminUrl.replace(/\/+$/, '')}/api/internal/profile-change-requests/sync`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Service-Key': secret,
          },
          body: JSON.stringify({
            id: request.id,
            applicantType: 'COMPANION',
            applicantId: companion.id,
            applicantName: companion.displayName || 'Companion Partner',
            applicantPhone: companion.phone,
            cityName: companion.city || undefined,
            requestedFields: request.requestedFields,
            previousSnapshot: request.previousSnapshot,
            reason: request.reason || undefined,
            status: request.status,
            faceMatchStatus: request.faceMatchStatus || undefined,
            createdAt: request.createdAt instanceof Date ? request.createdAt.toISOString() : request.createdAt,
          }),
          signal: AbortSignal.timeout(12_000),
        },
      );
      if (!res.ok) {
        this.logger.warn(`Admin sync for companion profile change ${request.id} returned HTTP ${res.status}`);
      }
      return res.ok;
    } catch (err: any) {
      this.logger.warn(`Admin sync failed for companion profile change ${request.id}: ${err?.message || 'unknown'}`);
      return false;
    }
  }
}
