import { ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppController } from './app.controller';
import { PrismaService } from './prisma/prisma.service';
import { RedisService } from './common/redis/redis.service';

describe('AppController', () => {
  let appController: AppController;
  let prismaService: PrismaService;
  let redisService: any;

  beforeEach(async () => {
    redisService = {
      ping: jest.fn().mockResolvedValue('connected'),
    };
    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        {
          provide: PrismaService,
          useValue: {
            $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
          },
        },
        {
          provide: RedisService,
          useValue: redisService,
        },
      ],
    }).compile();

    appController = moduleRef.get<AppController>(AppController);
    prismaService = moduleRef.get<PrismaService>(PrismaService);
  });

  describe('getHealth', () => {
    it('should return health status ok when DB and Redis are connected', async () => {
      const res = await appController.getHealth();
      expect(res.status).toBe('ok');
      expect(res.database).toBe('connected');
      expect(res.redis).toBe('connected');
    });

    it('throws 503 on readiness check when Redis is disconnected', async () => {
      const prevRedisUrl = process.env.REDIS_URL;
      process.env.REDIS_URL =
        'rediss://default:secret@cobuddy-redis-dev-avinash.indiasouthcentral.redis.azure.net:10000';
      redisService.ping.mockResolvedValueOnce('disconnected');
      try {
        await expect(appController.getReadiness()).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        );
      } finally {
        if (prevRedisUrl === undefined) delete process.env.REDIS_URL;
        else process.env.REDIS_URL = prevRedisUrl;
      }
    });
  });
});
