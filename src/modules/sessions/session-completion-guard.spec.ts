import { BadRequestException } from '@nestjs/common';
import { InternalService } from '../internal/internal.service';
import { SessionsService } from './sessions.service';

describe('session completion requires a verified start', () => {
  it.each(['upcoming', 'pre_arrival', 'checked_in', 'cancelled', 'no_show', 'disputed'])(
    'leaves %s sessions and earnings untouched', async status => {
      const prisma = {
        session: {
          findFirst: jest.fn().mockResolvedValue({ id: 's', companionId: 'c', status }),
          update: jest.fn(),
        },
        earningsTransaction: { create: jest.fn() },
      };
      const local = new SessionsService(prisma as any, {} as any);
      const internal = new InternalService(prisma as any, {} as any);
      await expect(local.endEarly('c', 's')).rejects.toBeInstanceOf(BadRequestException);
      await expect(local.completeSession('c', 's')).rejects.toBeInstanceOf(BadRequestException);
      await expect(internal.completeSessionByBooking('b')).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.session.update).not.toHaveBeenCalled();
      expect(prisma.earningsTransaction.create).not.toHaveBeenCalled();
    },
  );

  it('acknowledges an already completed booking without paying twice', async () => {
    const session = { id: 's', status: 'completed' };
    const prisma = { session: { findFirst: jest.fn().mockResolvedValue(session), update: jest.fn() } };
    const internal = new InternalService(prisma as any, {} as any);
    await expect(internal.completeSessionByBooking('b')).resolves.toMatchObject({ alreadyCompleted: true });
    expect(prisma.session.update).not.toHaveBeenCalled();
  });
});
