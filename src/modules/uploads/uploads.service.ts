import { Injectable, BadRequestException, NotFoundException, ServiceUnavailableException, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { validateUpload } from '../../common/utils/upload-content.util';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { v2 as cloudinary, UploadApiResponse } from 'cloudinary';

@Injectable()
export class UploadsService {
  private readonly logger = new Logger(UploadsService.name);
  private isCloudinaryConfigured = false;
  private hasInvalidCloudinaryPlaceholder = false;

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
  ) {
    const cloudName = String(this.config.get('CLOUDINARY_CLOUD_NAME') || '').trim();
    const apiKey = String(this.config.get('CLOUDINARY_API_KEY') || '').trim();
    const apiSecret = String(this.config.get('CLOUDINARY_API_SECRET') || '').trim();
    const isExplicitPlaceholder = (val: string) =>
      /^(YOUR[_-]|REPLACE[_-]|PLACEHOLDER|<|changeme|example)/i.test(val);
    const hasAllCloudinary = Boolean(cloudName && apiKey && apiSecret);
    const hasAnyPlaceholder =
      (cloudName && isExplicitPlaceholder(cloudName)) ||
      (apiKey && isExplicitPlaceholder(apiKey)) ||
      (apiSecret && isExplicitPlaceholder(apiSecret));
    if (hasAnyPlaceholder) {
      this.hasInvalidCloudinaryPlaceholder = true;
    } else if (hasAllCloudinary) {
      cloudinary.config({
        cloud_name: cloudName,
        api_key: apiKey,
        api_secret: apiSecret,
      });
      this.isCloudinaryConfigured = true;
      this.logger.log(`Cloudinary configured for ${cloudName}`);
    } else if (cloudName || apiKey || apiSecret) {
      this.logger.warn(
        'Incomplete Cloudinary credentials detected; falling back to persistent database media storage (matching Customer backend).',
      );
    }
  }

  /**
   * Handles file upload. In production: uploads to S3 or Cloudinary and returns CDN URL.
   * In development: saves to local /uploads directory and returns local URL.
   */
  private resolveRequestOrigin(req?: any): string {
    const configured = String(this.config.get('PUBLIC_MEDIA_BASE_URL') || '').trim().replace(/\/+$/, '');
    if (configured && /^https?:\/\//i.test(configured)) {
      return configured.includes('.azurewebsites.net')
        ? configured.replace(/^http:\/\//i, 'https://')
        : configured;
    }
    const forwardedHost = req?.headers?.['x-forwarded-host'];
    const rawHost =
      typeof forwardedHost === 'string' && forwardedHost.trim()
        ? forwardedHost.split(',')[0].trim()
        : req?.get?.('host') || '';
    if (rawHost) {
      const isLocalHost =
        /^(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?$/i.test(rawHost) ||
        /^(\d{1,3}\.){3}\d{1,3}(:\d+)?$/.test(rawHost);
      const protoHeader = req?.headers?.['x-forwarded-proto'];
      const rawProto =
        typeof protoHeader === 'string' && protoHeader.trim()
          ? protoHeader.split(',')[0].trim().toLowerCase()
          : (req?.protocol || 'https').toLowerCase();
      return `${isLocalHost ? rawProto : 'https'}://${rawHost}`;
    }
    return this.config.get('NODE_ENV') !== 'production' ? 'http://10.0.2.2:4001' : '';
  }

  async uploadFile(
    companionId: string,
    file: Express.Multer.File,
    category: 'profile_photo' | 'gallery' | 'chat_media' | 'kyc_identity' | 'kyc_selfie' | 'kyc_address' | 'kyc_police' | 'evidence',
    req?: any,
  ): Promise<{ url: string; key: string; size: number; mimeType: string }> {
    if (!file) throw new BadRequestException('No file provided');
    const isPrivate = !['profile_photo', 'gallery', 'chat_media'].includes(category);
    validateUpload(file, !isPrivate);
    if (isPrivate) {
      // Private KYC/evidence uploads are persisted under private/ with PostgreSQL BYTEA fallback
      // and served strictly through owner-scoped streamPrivateFile (Cache-Control: private, no-store).
      const hasExplicitSecretGap = this.hasInvalidCloudinaryPlaceholder;
      if (this.config.get('NODE_ENV') === 'production' && hasExplicitSecretGap) {
        this.logger.warn('Ignoring placeholder Cloudinary config for private DB-backed upload.');
      }
    }
    const hasAwsStorage = Boolean(
      this.config.get('AWS_ACCESS_KEY_ID') && this.config.get('AWS_SECRET_ACCESS_KEY'),
    );
    const resolvedOrigin = this.resolveRequestOrigin(req);
    if (
      !isPrivate &&
      this.config.get('NODE_ENV') === 'production' &&
      (this.hasInvalidCloudinaryPlaceholder ||
        (!this.isCloudinaryConfigured && !hasAwsStorage && !resolvedOrigin))
    ) {
      throw new ServiceUnavailableException('Persistent media storage is not configured');
    }

    const allowedMimeTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime', 'application/pdf'];
    const allowedExtensions = ['.jpg', '.jpeg', '.jfif', '.png', '.webp', '.pdf', '.mp4', '.mov'];
    const mimeToExt: Record<string, string> = {
      'image/jpeg': '.jpg',
      'image/jpg': '.jpg',
      'image/png': '.png',
      'image/webp': '.webp',
      'application/pdf': '.pdf',
      'video/mp4': '.mp4',
      'video/quicktime': '.mov',
    };
    const normalizedMime = String(file.mimetype || '').trim().toLowerCase() === 'image/jpg'
      ? 'image/jpeg'
      : String(file.mimetype || '').trim().toLowerCase();

    if (!allowedMimeTypes.includes(normalizedMime)) {
      throw new BadRequestException('Invalid file type. Allowed: JPEG, PNG, WebP, MP4, MOV, PDF');
    }

    const rawExt = path.extname(file.originalname || '').toLowerCase();
    const ext = allowedExtensions.includes(rawExt) ? rawExt : mimeToExt[normalizedMime];
    if (!ext) {
      throw new BadRequestException(`Disallowed file extension (${rawExt}). Allowed: JPG, PNG, WEBP, PDF, MP4, MOV`);
    }

    const maxSize = 10 * 1024 * 1024; // 10MB
    if (file.size > maxSize) {
      throw new BadRequestException('File too large. Maximum size is 10MB');
    }

    // Check actual header bytes (allow Android image family swaps like PNG saved as .jpg)
    if (file.buffer && file.buffer.length >= 4) {
      const hdr = file.buffer.subarray(0, 16);
      const hex = hdr.subarray(0, 8).toString('hex');
      const detected =
        hex.startsWith('ffd8ff')
          ? 'image/jpeg'
          : hex === '89504e470d0a1a0a'
            ? 'image/png'
            : hdr.length >= 12 && hdr.toString('ascii', 0, 4) === 'RIFF' && hdr.toString('ascii', 8, 12) === 'WEBP'
              ? 'image/webp'
              : hdr.toString('ascii', 0, 5) === '%PDF-'
                ? 'application/pdf'
                : hdr.length >= 8 && hdr.toString('ascii', 4, 8) === 'ftyp'
                  ? 'video/mp4'
                  : null;
      const isImagePair = Boolean(detected?.startsWith('image/') && normalizedMime.startsWith('image/'));
      const isVideoPair = Boolean(detected?.startsWith('video/') && normalizedMime.startsWith('video/'));
      if (!detected || (detected !== normalizedMime && !isImagePair && !isVideoPair)) {
        throw new BadRequestException('File content does not match declared type. Upload rejected.');
      }
    }

    const fileKey = `companions/${companionId}/${category}/${crypto.randomBytes(16).toString('hex')}${ext}`;
    
    let url: string;
    let finalKey = fileKey;
    const uploadId = crypto.randomUUID();
    let storedLocal = false;

    if (isPrivate) {
      finalKey = `private/${fileKey}`;
      try {
        await this.saveLocally(file, finalKey);
      } catch (diskErr: any) {
        this.logger.warn(`Disk write failed for private upload (${finalKey}); relying on DB persistence: ${diskErr?.message || diskErr}`);
      }
      url = `/api/v1/companion/uploads/files/${uploadId}`;
      storedLocal = true;
    } else {
      let uploadedViaCloud = false;
      if (this.isCloudinaryConfigured) {
        try {
          const publicId = `cobuddy/companions/${companionId}/${category}/${crypto.randomBytes(16).toString('hex')}`;
          const uploadResult = await this.uploadToCloudinary(file, publicId);
          url = uploadResult.secure_url;
          finalKey = uploadResult.public_id;
          uploadedViaCloud = true;
        } catch (err: any) {
          this.logger.error(`Cloudinary upload failed: ${err?.message || err}`);
          if (this.config.get('NODE_ENV') === 'production') {
            throw new ServiceUnavailableException('Media upload provider is temporarily unavailable');
          }
        }
      }

      if (!uploadedViaCloud) {
        if (this.config.get('AWS_ACCESS_KEY_ID') && this.config.get('AWS_SECRET_ACCESS_KEY')) {
          url = await this.uploadToS3(file, fileKey);
        } else {
          finalKey = `public/${fileKey}`;
          let relativeUrl = `/uploads/${finalKey}`;
          try {
            relativeUrl = await this.saveLocally(file, finalKey);
          } catch (diskErr: any) {
            // Ephemeral container disk may be unavailable; PostgreSQL BYTEA below still persists public media.
            this.logger.warn(`Disk write failed for public upload (${finalKey}); relying on DB persistence: ${diskErr?.message || diskErr}`);
          }
          url = resolvedOrigin ? `${resolvedOrigin.replace(/\/+$/, '')}${relativeUrl}` : relativeUrl;
          storedLocal = true;
        }
      }
    }

    // Track upload in DB (persist binary fallback whenever stored on local/ephemeral container disk)
    await this.prisma.uploadedFile.create({
      data: {
        id: uploadId,
        companionId,
        url,
        key: finalKey,
        category,
        originalName: file.originalname,
        mimeType: normalizedMime,
        size: file.size,
        ...(storedLocal && file?.buffer
          ? { data: Uint8Array.from(file.buffer) as any }
          : {}),
      },
    });

    this.logger.log(`File uploaded: ${finalKey} (${category}) — ${file.size} bytes`);

    return {
      url,
      key: finalKey,
      size: file.size,
      mimeType: normalizedMime,
    };
  }

  async addGalleryPhoto(companionId: string, url: string) {
    const count = await this.prisma.companionPhoto.count({ where: { companionId } });
    if (count >= 9) throw new BadRequestException('Maximum 9 gallery photos allowed');

    await this.prisma.companionPhoto.create({
      data: { companionId, url, sortOrder: count },
    });

    const photos = await this.prisma.companionPhoto.findMany({
      where: { companionId },
      orderBy: { sortOrder: 'asc' },
    });

    return {
      photoUrl: url,
      url,
      galleryPhotos: photos.map(p => p.url),
    };
  }

  async streamPrivateFile(companionId: string, fileId: string, res: Response) {
    const meta = await this.prisma.uploadedFile.findFirst({
      where: { id: fileId, companionId },
      select: { id: true, key: true, mimeType: true },
    });
    if (!meta || !meta.key.startsWith('private/')) throw new NotFoundException('Document not found');
    const root = path.resolve(process.cwd(), 'uploads', 'private');
    const location = path.resolve(process.cwd(), 'uploads', meta.key);
    if (!location.startsWith(root + path.sep)) throw new NotFoundException('Document not found');

    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', meta.mimeType);
    res.setHeader('Content-Disposition', 'attachment');

    const existsOnDisk = await fs.promises
      .access(location, fs.constants.R_OK)
      .then(() => true)
      .catch(() => false);
    if (existsOnDisk) {
      res.sendFile(location);
      return;
    }

    const record = await this.prisma.uploadedFile.findUnique({
      where: { id: meta.id },
      select: { data: true },
    });
    if (record?.data) {
      res.send(Buffer.from(record.data));
      return;
    }

    throw new NotFoundException('Document not found');
  }

  async deleteGalleryPhoto(companionId: string, photoId: string) {
    await this.prisma.companionPhoto.deleteMany({
      where: { id: photoId, companionId },
    });
    return { message: 'Photo deleted' };
  }

  private async uploadToCloudinary(file: Express.Multer.File, publicId: string): Promise<UploadApiResponse> {
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        { public_id: publicId, resource_type: 'auto' },
        (error, result) => {
          if (error) return reject(error);
          resolve(result!);
        },
      );
      uploadStream.end(file.buffer);
    });
  }

  private async uploadToS3(file: Express.Multer.File, key: string): Promise<string> {
    // Lazy import AWS SDK only when needed
    const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
    const s3 = new S3Client({
      region: this.config.get('AWS_REGION'),
      credentials: {
        accessKeyId: this.config.get('AWS_ACCESS_KEY_ID')!,
        secretAccessKey: this.config.get('AWS_SECRET_ACCESS_KEY')!,
      },
    });
    await s3.send(new PutObjectCommand({
      Bucket: this.config.get('AWS_S3_BUCKET'),
      Key: key,
      Body: file.buffer,
      ContentType: file.mimetype,
    }));
    const domain = this.config.get('CLOUDFRONT_DOMAIN') || `${this.config.get('AWS_S3_BUCKET')}.s3.amazonaws.com`;
    return `https://${domain}/${key}`;
  }

  private async saveLocally(file: Express.Multer.File, key: string): Promise<string> {
    const uploadDir = path.join(process.cwd(), 'uploads', path.dirname(key));
    await fs.promises.mkdir(uploadDir, { recursive: true });
    const filePath = path.join(process.cwd(), 'uploads', key);
    await fs.promises.writeFile(filePath, file.buffer);
    return `/uploads/${key}`;
  }

  /**
   * Streams public media (chat_media, profile_photo, gallery) from PostgreSQL fallback
   * with ETag/304 conditional responses so repeat views avoid pulling BYTEA blobs.
   */
  async streamPublicMedia(reqSubPath: string, res: Response): Promise<boolean> {
    const cleanSub = decodeURIComponent(reqSubPath || '').replace(/^\/+/, '').replace(/\.\./g, '');
    if (!cleanSub || cleanSub.startsWith('private/')) return false;
    const key = cleanSub.startsWith('public/') ? cleanSub : `public/${cleanSub}`;
    const publicCategories = ['chat_media', 'profile_photo', 'gallery'];

    const meta = await this.prisma.uploadedFile
      .findFirst({
        where: {
          key,
          category: { in: publicCategories },
        },
        select: { id: true, size: true, mimeType: true, createdAt: true },
      })
      .catch(() => null);

    if (!meta) return false;
    const createdAtMs =
      meta.createdAt instanceof Date
        ? meta.createdAt.getTime()
        : meta.createdAt
          ? new Date(meta.createdAt as any).getTime()
          : 0;
    const safeCreatedAtMs = Number.isFinite(createdAtMs) ? createdAtMs : 0;
    const etag = `W/"${meta.id}-${meta.size}-${safeCreatedAtMs}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if ((res.req as any)?.headers?.['if-none-match'] === etag) {
      res.status(304).end();
      return true;
    }

    const record = await this.prisma.uploadedFile
      .findUnique({
        where: { id: meta.id },
        select: { data: true, mimeType: true },
      })
      .catch(() => null);

    if (!record?.data) return false;
    res.setHeader('Content-Type', record.mimeType || meta.mimeType || 'image/jpeg');
    res.send(Buffer.from(record.data));
    return true;
  }
}
