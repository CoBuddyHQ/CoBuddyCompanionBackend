import { BadRequestException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { SettingsService } from './settings.service';

describe('SettingsService.changePin bcrypt security regression', () => {
  it('verifies existing bcrypt hash and stores new PIN as bcrypt hash (never plaintext)', async () => {
    const oldHash = await bcrypt.hash('1234', 4);
    const update = jest.fn().mockResolvedValue({});
    const service = new SettingsService({
      companionPIN: {
        findUnique: jest.fn().mockResolvedValue({ companionId: 'c1', pinHash: oldHash }),
        create: jest.fn(),
        update,
      },
    } as any);

    await expect(
      service.changePin('c1', { currentPin: '9999', newPin: '5678' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();

    const res = await service.changePin('c1', { currentPin: '1234', newPin: '5678' });
    expect(res.success).toBe(true);
    const writtenHash = update.mock.calls[0][0].data.pinHash;
    expect(writtenHash).not.toBe('5678');
    expect(await bcrypt.compare('5678', writtenHash)).toBe(true);
  });

  it('rejects non-digit or invalid-length PINs', async () => {
    const service = new SettingsService({
      companionPIN: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    } as any);
    await expect(
      service.changePin('c1', { currentPin: '1234', newPin: 'ab' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
