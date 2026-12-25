import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ValidationPipe, RequestMethod, Logger } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import * as path from 'path';
import * as fs from 'fs';
import * as express from 'express';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { PrismaService } from './prisma/prisma.service';
import { UploadsService } from './modules/uploads/uploads.service';
import { RedisIoAdapter } from './common/adapters/redis-io.adapter';
import { isValidRedisUrl, parseCorsOrigin } from './config/redis';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const compression = require('compression');
import helmet from 'helmet';
import { paymentProviderConfigured } from './config/payments';

const logger = new Logger('Bootstrap');

// App Service can report the exit status without retaining application stdout.
// Keep these nonzero exit codes aligned with scripts/azure_startup.py.
const startupExit = {
  missingEnvironment: 50,
  testOtpEnabled: 54,
  redisConfig: 55,
  missingInternalSecret: 56,
  missingAdminUrl: 57,
  missingCustomerUrl: 58,
  placeholderSecret: 52,
  databaseProbe: 53,
} as const;

function validateEnvironment(): void {
  const isProd = process.env.NODE_ENV === 'production';
  const missing: string[] = [];

  if (!process.env.DATABASE_URL) {
    missing.push('DATABASE_URL');
  }
  if (!process.env.JWT_SECRET) {
    missing.push('JWT_SECRET');
  }

  if (missing.length > 0) {
    logger.error(`❌ Startup blocked: Missing required environment variable(s): ${missing.join(', ')}`);
    process.exit(startupExit.missingEnvironment);
  }

  if (isProd) {
    const invalidProductionConfig: Array<[number, string]> = [];
    if (process.env.OTP_TEST_BYPASS_ENABLED === 'true') {
      invalidProductionConfig.push([startupExit.testOtpEnabled, 'OTP_TEST_BYPASS_ENABLED must be false']);
    }
    if (process.env.QA_FIXTURES_ENABLED === 'true') {
      invalidProductionConfig.push([startupExit.testOtpEnabled, 'QA_FIXTURES_ENABLED must be false']);
    }
    if (!isValidRedisUrl(process.env.REDIS_URL)) {
      invalidProductionConfig.push([startupExit.redisConfig, 'REDIS_URL must be a valid redis:// or rediss:// URL']);
    }
    if (!process.env.INTERNAL_SERVICE_SECRET) {
      invalidProductionConfig.push([startupExit.missingInternalSecret, 'INTERNAL_SERVICE_SECRET is required']);
    }
    if (!process.env.ADMIN_API_URL) {
      invalidProductionConfig.push([startupExit.missingAdminUrl, 'ADMIN_API_URL is required for live customer campaigns']);
    }
    if (!process.env.CUSTOMER_API_URL) {
      invalidProductionConfig.push([startupExit.missingCustomerUrl, 'CUSTOMER_API_URL is required for live customer messaging and sync']);
    }
    if (!paymentProviderConfigured(process.env.RAZORPAY_KEY_ID, process.env.RAZORPAY_KEY_SECRET,
      process.env.RAZORPAY_WEBHOOK_SECRET)) {
      logger.warn('Payment provider unavailable. Orders, webhooks and payouts will reject requests.');
    }
    if (invalidProductionConfig.length > 0) {
      logger.error(`Startup blocked: Invalid production configuration: ${invalidProductionConfig.map(([, message]) => message).join(', ')}`);
      process.exit(invalidProductionConfig[0][0]);
    }

    const insecure: string[] = [];
    if (
      process.env.JWT_SECRET === 'default-secret' ||
      process.env.JWT_SECRET === 'cobuddy-companion-jwt-secret-change-in-production'
    ) {
      insecure.push('JWT_SECRET');
    }
    if (process.env.JWT_REFRESH_SECRET === 'cobuddy-companion-refresh-secret-change-in-production') {
      insecure.push('JWT_REFRESH_SECRET');
    }
    if (insecure.length > 0) {
      logger.error(
        `❌ Startup blocked: Insecure placeholder secret(s) detected in production: ${insecure.join(', ')}. Please configure strong secrets.`,
      );
      process.exit(startupExit.placeholderSecret);
    }
  }
}

async function bootstrap() {
  validateEnvironment();
  const isProd = process.env.NODE_ENV === 'production';

  const app = await NestFactory.create(AppModule, {
    logger: isProd
      ? ['error', 'warn', 'log']
      : ['error', 'warn', 'log', 'debug'],
    rawBody: true,
  });

  const redisIoAdapter = new RedisIoAdapter(app, 'companion:socket.io');
  await redisIoAdapter.connectToRedis(process.env.REDIS_URL);
  app.useWebSocketAdapter(redisIoAdapter);

  // ── SHUTDOWN HOOKS ────────────────────────────────────────────────────────
  app.enableShutdownHooks();

  // ── SECURITY & COMPRESSION ────────────────────────────────────────────────
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(compression());

  // ── CORS ──────────────────────────────────────────────────────────────────
  const corsOrigin = parseCorsOrigin(process.env.CORS_ORIGIN, isProd);

  if (isProd && Array.isArray(corsOrigin) && corsOrigin.length === 0) {
    logger.warn('⚠️  CORS_ORIGIN is not set in production — all cross-origin requests will be blocked.');
  }

  app.enableCors({
    origin: corsOrigin,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true,
  });

  // Trust reverse proxy headers (Azure App Service / FrontDoor)
  const expressInstance = app.getHttpAdapter().getInstance();
  if (typeof expressInstance?.set === 'function') {
    expressInstance.set('trust proxy', 1);
  }

  // ── STATIC PUBLIC UPLOADS (LOCAL STORAGE + DB FALLBACK) ────────────────────
  const uploadsPublicDir = path.resolve(process.cwd(), 'uploads', 'public');
  if (!fs.existsSync(uploadsPublicDir)) {
    fs.mkdirSync(uploadsPublicDir, { recursive: true });
  }
  const companionUploadsService = app.get(UploadsService);
  app.use(
    '/uploads/public',
    express.static(uploadsPublicDir, { maxAge: '365d', immutable: true }),
    async (req: any, res: any, next: any) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      try {
        const served = await companionUploadsService.streamPublicMedia(req.path || '', res);
        if (!served) return next();
      } catch (err: any) {
        logger.warn(`Public media fallback failed: ${err?.message || 'unknown'}`);
        next();
      }
    },
  );

  // ── GLOBAL PREFIX ─────────────────────────────────────────────────────────
  app.setGlobalPrefix('api/v1', {
    exclude: [
      { path: '', method: RequestMethod.GET },
      { path: 'health', method: RequestMethod.GET },
      { path: 'health/ready', method: RequestMethod.GET },
      { path: 'uploads/public/(.*)', method: RequestMethod.GET },
    ],
  });

  // ── VALIDATION PIPE ───────────────────────────────────────────────────────
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // ── GLOBAL FILTERS & INTERCEPTORS ─────────────────────────────────────────
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new LoggingInterceptor(), new ResponseInterceptor());

  // ── SWAGGER — only in non-production ─────────────────────────────────────
  const enableSwagger = !isProd || process.env.ENABLE_SWAGGER === 'true';
  if (enableSwagger) {
    const config = new DocumentBuilder()
      .setTitle('CoBuddy Companion API')
      .setDescription(
        'Complete backend for CoBuddy Companion App. ' +
        'All endpoints match frontend interfaces exactly (store.types.ts + endpoints.ts).',
      )
      .setVersion('1.0')
      .addBearerAuth(
        { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        'companion-jwt',
      )
      .addTag('Auth', 'OTP, PIN, Biometric, JWT')
      .addTag('Profile', 'Companion profile management')
      .addTag('KYC', 'Application & verification flow')
      .addTag('Availability', 'Slot management')
      .addTag('Requests', 'Booking requests inbox')
      .addTag('Sessions', 'Session lifecycle')
      .addTag('Safety', 'SOS, Timer, Trusted contacts')
      .addTag('Earnings', 'Earnings, Payouts, Invoices')
      .addTag('Reviews', 'Reviews & Trust score')
      .addTag('Support', 'Tickets, Disputes, Help')
      .addTag('Account', 'Settings & account management')
      .addTag('Notifications', 'In-app notifications')
      .addTag('Dashboard', 'Home dashboard data')
      .addTag('Training', 'Training modules')
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: { persistAuthorization: true },
    });
    logger.log('📚 Swagger OpenAPI Docs: enabled (/api/docs)');
  } else {
    logger.log('🔒 Swagger disabled');
  }

  // ── DB HEALTH PROBE ───────────────────────────────────────────────────────
  try {
    const prisma = app.get(PrismaService);
    await prisma.$queryRaw`SELECT 1`;
    logger.log('✅ Database connection verified');
  } catch {
    logger.error('❌ Database connection failed at startup — aborting.');
    process.exit(startupExit.databaseProbe);
  }

  // ── START ──────────────────────────────────────────────────────────────────
  const port = process.env.PORT ?? 4001;
  await app.listen(port);
  logger.log(`🚀 CoBuddy Companion Backend running on: http://localhost:${port}`);
  if (!isProd) {
    logger.log(`📚 Swagger Docs: http://localhost:${port}/api/docs`);
  }
}
bootstrap();
