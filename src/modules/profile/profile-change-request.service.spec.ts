import { BadRequestException, ConflictException } from '@nestjs/common';
import { ProfileChangeRequestService } from './profile-change-request.service';

describe('Companion ProfileChangeRequestService', () => {
  const makePrisma = () => {
    const base = {
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          displayName: 'Avinash',
          phone: '+918435892398',
          dateOfBirth: new Date('1998-08-15T00:00:00.000Z'),
          gender: 'Male',
          city: 'Indore',
          photoUrl: 'https://cdn.example/old-comp.jpg',
          verificationStatus: 'verified',
          kyc: { legalFirstName: 'Avinash', legalLastName: 'Shukla' },
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      companionKYC: { upsert: jest.fn().mockResolvedValue({}) },
      profileChangeRequest: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(),
        create: jest.fn().mockImplementation(async ({ data }) => ({
          id: 'cpcr-1',
          createdAt: new Date(),
          ...data,
        })),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      notification: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn(async (cb: any) => cb(base)),
    };
    return base;
  };

  beforeEach(() => {
    delete process.env.ADMIN_API_URL;
    delete process.env.INTERNAL_SERVICE_SECRET;
  });

  it('queues legalName/photo changes without overwriting approved Companion profile', async () => {
    const prisma = makePrisma();
    const svc = new ProfileChangeRequestService(prisma as any);
    const res = await svc.createRequest('comp-1', {
      legalName: 'Avinash Kumar Shukla',
      photoUrl: 'https://cdn.example/new-comp.jpg',
    });
    expect(res.request.status).toBe('PENDING_REVIEW');
    expect(res.request.faceMatchStatus).toBe('pending_review');
    expect(prisma.companion.update).not.toHaveBeenCalled();
    expect(prisma.companionKYC.upsert).not.toHaveBeenCalled();
  });

  it('rejects underage DOB and duplicate pending requests', async () => {
    const prisma = makePrisma();
    const svc = new ProfileChangeRequestService(prisma as any);
    await expect(
      svc.createRequest('comp-1', { dateOfBirth: '2012-01-01' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    prisma.profileChangeRequest.findFirst.mockResolvedValueOnce({ id: 'cpcr-open' });
    await expect(
      svc.createRequest('comp-1', { legalName: 'Another Name' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('applies approved Companion legalName/photo changes atomically and keeps old identity on reject', async () => {
    const row = {
      id: 'cpcr-1',
      applicantType: 'COMPANION',
      applicantId: 'comp-1',
      status: 'PENDING_REVIEW',
      requestedFields: { legalName: 'Avinash Kumar Shukla', photoUrl: 'https://cdn.example/new.jpg' },
      previousSnapshot: { legalName: 'Avinash Shukla' },
      faceMatchStatus: 'pending_review',
      auditLog: [],
    };
    const prismaA = makePrisma();
    prismaA.profileChangeRequest.findUnique
      .mockResolvedValueOnce(row)
      .mockResolvedValueOnce({ ...row, status: 'APPROVED' });
    const resA = await new ProfileChangeRequestService(prismaA as any).applyAdminDecision('cpcr-1', {
      status: 'APPROVED',
      faceMatchStatus: 'matched',
    });
    expect(resA.status).toBe('APPROVED');
    expect(prismaA.companion.update).toHaveBeenCalledWith({
      where: { id: 'comp-1' },
      data: { photoUrl: 'https://cdn.example/new.jpg' },
    });
    expect(prismaA.companionKYC.upsert).toHaveBeenCalled();

    const prismaR = makePrisma();
    prismaR.profileChangeRequest.findUnique
      .mockResolvedValueOnce(row)
      .mockResolvedValueOnce({ ...row, status: 'REJECTED' });
    const resR = await new ProfileChangeRequestService(prismaR as any).applyAdminDecision('cpcr-1', {
      status: 'REJECTED',
      reviewNotes: 'Photo unclear',
    });
    expect(resR.status).toBe('REJECTED');
    expect(prismaR.companion.update).not.toHaveBeenCalled();
  });
});
