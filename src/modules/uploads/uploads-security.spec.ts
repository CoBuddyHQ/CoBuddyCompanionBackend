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
  it('blocks production private uploads until protected storage is implemented', async () => {
    const service = new UploadsService({} as any, { get: (name: string) => name === 'NODE_ENV' ? 'production' : undefined } as any);
    const file = { originalname: 'test.png', mimetype: 'image/png', buffer: Buffer.from('89504e470d0a1a0a', 'hex') } as Express.Multer.File;
    await expect(service.uploadFile('owner', file, 'kyc_identity')).rejects.toThrow('Private document storage');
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
});
