import { UploadsService } from './uploads.service';

describe('private upload boundary', () => {
  it('rejects access when the requesting owner has no matching upload', async () => {
    const prisma = { uploadedFile: { findFirst: jest.fn().mockResolvedValue(null) } };
    const service = new UploadsService(prisma as any, { get: () => undefined } as any);
    await expect(service.streamPrivateFile('other', 'file', {} as any)).rejects.toThrow('Document not found');
    expect(prisma.uploadedFile.findFirst).toHaveBeenCalledWith({
      where: { id: 'file', companionId: 'other' },
      select: { id: true, key: true, mimeType: true },
    });
  });

  it('persists production private uploads to owner-scoped PostgreSQL BYTEA storage when disk is read-only', async () => {
    const create = jest.fn().mockResolvedValue({ id: 'priv-1' });
    const prisma = { uploadedFile: { create } };
    const service = new UploadsService(prisma as any, { get: (name: string) => name === 'NODE_ENV' ? 'production' : undefined } as any);
    jest.spyOn(service as any, 'saveLocally').mockRejectedValueOnce(new Error('EROFS: read-only file system'));
    const file = { originalname: 'test.png', mimetype: 'image/png', size: 8, buffer: Buffer.from('89504e470d0a1a0a', 'hex') } as Express.Multer.File;
    const res = await service.uploadFile('owner', file, 'kyc_identity');
    expect(res.key).toMatch(/^private\/companions\/owner\/kyc_identity\//);
    expect(res.url).toMatch(/^\/api\/v1\/companion\/uploads\/files\//);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].data.data).toBeInstanceOf(Uint8Array);
  });

  it.each(['YOUR_CLOUDINARY_API_SECRET', ' replace-me ', 'PLACEHOLDER', 'your-key', 'example'])('rejects the placeholder %s for public uploads in production', async (placeholder) => {
    const cfg: Record<string, string> = {
      NODE_ENV: 'production',
      CLOUDINARY_CLOUD_NAME: 'demo',
      CLOUDINARY_API_KEY: '12345',
      CLOUDINARY_API_SECRET: placeholder,
    };
    const service = new UploadsService({} as any, { get: (name: string) => cfg[name] } as any);
    const file = { originalname: 'photo.png', mimetype: 'image/png', size: 8, buffer: Buffer.from('89504e470d0a1a0a', 'hex') } as Express.Multer.File;
    await expect(service.uploadFile('owner', file, 'profile_photo')).rejects.toThrow('Persistent media storage is not configured');
  });

  it('falls back to request-origin public DB persistence in production when no cloud provider or placeholder is configured', async () => {
    const create = jest.fn().mockResolvedValue({ id: 'up-1' });
    const prisma = { uploadedFile: { create } };
    const service = new UploadsService(prisma as any, { get: (name: string) => name === 'NODE_ENV' ? 'production' : undefined } as any);
    jest.spyOn(service as any, 'saveLocally').mockRejectedValueOnce(new Error('EROFS: read-only file system'));
    const file = { originalname: 'photo.png', mimetype: 'image/png', size: 8, buffer: Buffer.from('89504e470d0a1a0a', 'hex') } as Express.Multer.File;
    const req = {
      headers: {
        'x-forwarded-host': 'cobuddy-companion-api-avinash-huhdawdkgjhedsgy.indiasouthcentral-01.azurewebsites.net',
        'x-forwarded-proto': 'https',
      },
    };
    const res = await service.uploadFile('owner', file, 'profile_photo', req);
    expect(res.url).toMatch(/^https:\/\/cobuddy-companion-api-avinash-huhdawdkgjhedsgy\.indiasouthcentral-01\.azurewebsites\.net\/uploads\/public\//);
    expect(create).toHaveBeenCalledTimes(1);
    const savedData = create.mock.calls[0][0].data.data;
    expect(savedData).toBeInstanceOf(Uint8Array);
    expect(savedData.byteOffset).toBe(0);
    expect(savedData.byteLength).toBe(8);
  });

  it('falls back to persistent DB storage when Cloudinary secret is blank (incomplete config)', async () => {
    const create = jest.fn().mockResolvedValue({ id: 'up-2' });
    const prisma = { uploadedFile: { create } };
    const cfg: Record<string, string> = {
      NODE_ENV: 'production',
      CLOUDINARY_CLOUD_NAME: 'dzosfpdot',
      CLOUDINARY_API_KEY: '123456789012345',
      CLOUDINARY_API_SECRET: '',
    };
    const service = new UploadsService(prisma as any, { get: (name: string) => cfg[name] } as any);
    jest.spyOn(service as any, 'saveLocally').mockRejectedValueOnce(new Error('EROFS: read-only file system'));
    const file = { originalname: 'photo.png', mimetype: 'image/png', size: 8, buffer: Buffer.from('89504e470d0a1a0a', 'hex') } as Express.Multer.File;
    const req = {
      headers: {
        'x-forwarded-host': 'cobuddy-companion-api-avinash-huhdawdkgjhedsgy.indiasouthcentral-01.azurewebsites.net',
        'x-forwarded-proto': 'https',
      },
    };
    const res = await service.uploadFile('owner', file, 'profile_photo', req);
    expect(res.url).toMatch(/^https:\/\/cobuddy-companion-api-avinash-huhdawdkgjhedsgy\.indiasouthcentral-01\.azurewebsites\.net\/uploads\/public\//);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('guards missing createdAt in streamPublicMedia without crashing', async () => {
    const prisma = {
      uploadedFile: {
        findFirst: jest.fn().mockResolvedValue({ id: 'u-1', size: 8, mimeType: 'image/png', createdAt: undefined }),
        findUnique: jest.fn().mockResolvedValue({ data: Uint8Array.from([1, 2, 3, 4]), mimeType: 'image/png' }),
      },
    };
    const service = new UploadsService(prisma as any, { get: () => undefined } as any);
    const res = { req: { headers: {} }, setHeader: jest.fn(), status: jest.fn().mockReturnThis(), end: jest.fn(), send: jest.fn() };
    const served = await service.streamPublicMedia('/companions/c1/profile_photo/a.png', res as any);
    expect(served).toBe(true);
    expect(res.setHeader).toHaveBeenCalledWith('ETag', 'W/"u-1-8-0"');
    expect(res.send).toHaveBeenCalled();
  });
});
