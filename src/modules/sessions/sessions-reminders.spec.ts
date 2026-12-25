import { SessionsService } from './sessions.service';

describe('SessionsService scheduled session reminders', () => {
  it('sends 24h, 1h, and 15m reminders once and deduplicates repeat cron runs', async () => {
    const now = new Date('2026-12-26T06:00:00.000Z');
    const createdNotifs: any[] = [];
    const prisma = {
      session: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'sess-24h',
            requestId: 'req-24h',
            companionId: 'comp-1',
            venueName: 'Third Wave Coffee',
            scheduledStart: new Date(now.getTime() + 24 * 60 * 60_000),
          },
          {
            id: 'sess-1h',
            requestId: 'req-1h',
            companionId: 'comp-1',
            venueName: 'DB City Mall',
            scheduledStart: new Date(now.getTime() + 60 * 60_000),
          },
          {
            id: 'sess-15m',
            requestId: 'req-15m',
            companionId: 'comp-2',
            venueName: 'Boat Club',
            scheduledStart: new Date(now.getTime() + 15 * 60_000),
          },
          {
            id: 'sess-outside',
            requestId: 'req-outside',
            companionId: 'comp-2',
            venueName: 'Lake View',
            scheduledStart: new Date(now.getTime() + 6 * 60 * 60_000),
          },
        ]),
      },
      notification: {
        findFirst: jest.fn(async ({ where }: any) => {
          return (
            createdNotifs.find(
              (n) =>
                n.companionId === where.companionId &&
                n.title === where.title &&
                String(n.data).includes(where.data.contains),
            ) || null
          );
        }),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: `notif-${createdNotifs.length + 1}`, ...data };
          createdNotifs.push(row);
          return row;
        }),
      },
    };
    const notificationsGateway = {
      emitNotification: jest.fn(),
    };

    const service = new SessionsService(prisma as any, notificationsGateway as any);
    const firstSent = await service.sendScheduledSessionReminders(now);
    const secondSent = await service.sendScheduledSessionReminders(now);

    expect(firstSent).toBe(3);
    expect(secondSent).toBe(0);
    expect(createdNotifs.map((n) => n.title)).toEqual([
      'Session Reminder — 24 Hours',
      'Session Reminder — 1 Hour',
      'Session Reminder — 15 Minutes',
    ]);
    expect(notificationsGateway.emitNotification).toHaveBeenCalledTimes(3);
  });
});
