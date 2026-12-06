import { Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { MasterDataService } from '../master-data/master-data.service';

@Injectable()
export class TrainingService {
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly masterData?: MasterDataService,
  ) {}

  private normalizeAdminModule(m: any, completedAt?: string | null) {
    const content = m.content && typeof m.content === 'object' ? m.content : {};
    const rawBody =
      typeof content.en === 'string' && content.en.trim()
        ? content.en.trim()
        : Array.isArray(content.body)
          ? content.body.join('\n\n')
          : '';
    const body = Array.isArray(content.body)
      ? content.body
      : rawBody
        ? rawBody.split(/\n+/).map((s: string) => s.trim()).filter(Boolean)
        : [MasterDataService.extractLabel(m.titleI18n ?? m.title)];
    const takeaways = Array.isArray(content.takeaways)
      ? content.takeaways
      : body.slice(0, 3);
    const durationStr = typeof content.duration === 'string' ? content.duration : '20 min';
    const category = String(m.category || 'SAFETY').toLowerCase();
    const isRequired = category === 'safety' || category === 'onboarding';
    const id = m.id || m.moduleId;
    const title = MasterDataService.extractLabel(m.titleI18n ?? m.title) || 'Training Module';

    return {
      id,
      moduleId: id,
      title,
      description: takeaways[0] || body[0] || title,
      category,
      duration: durationStr,
      durationMinutes: parseInt(durationStr, 10) || 20,
      required: isRequired,
      isRequired,
      body,
      takeaways,
      quizJson: Array.isArray(m.quizJson) ? m.quizJson : [],
      passPctReq: Number(m.passPctReq ?? 80),
      isCompleted: Boolean(completedAt),
      completedAt: completedAt ?? null,
    };
  }

  async getModules(companionId: string) {
    const [bundle, completions] = await Promise.all([
      this.masterData?.getBundle?.().catch(() => null) ?? Promise.resolve(null),
      this.prisma.moduleCompletion.findMany({ where: { companionId } }),
    ]);

    const completionByModule = new Map(
      completions
        .filter((c) => c.moduleId)
        .map((c) => [c.moduleId as string, c.completedAt?.toISOString() ?? new Date().toISOString()]),
    );

    if (Array.isArray(bundle?.trainingModules) && bundle.trainingModules.length > 0) {
      return {
        modules: bundle.trainingModules.map((m: any) =>
          this.normalizeAdminModule(m, completionByModule.get(m.id || m.moduleId) ?? null),
        ),
      };
    }

    const modules = await this.prisma.trainingModule.findMany({
      orderBy: { createdAt: 'asc' },
      include: {
        completions: { where: { companionId } },
      },
    });

    if (!modules.length) {
      return { modules: this.getDefaultModules() };
    }

    return {
      modules: modules.map((m) => ({
        id: m.id,
        moduleId: m.id,
        title: m.title,
        description: m.takeaways[0] ?? m.title,
        category: 'safety',
        durationMinutes: parseInt(m.duration) || 20,
        isRequired: m.required,
        isCompleted: m.completions.length > 0,
        completedAt: m.completions[0]?.completedAt?.toISOString() ?? null,
      })),
    };
  }

  async getModule(moduleId: string) {
    const bundle = await this.masterData?.getBundle?.().catch(() => null);
    if (Array.isArray(bundle?.trainingModules)) {
      const adminMod = bundle.trainingModules.find(
        (m: any) => m.id === moduleId || m.moduleId === moduleId,
      );
      if (adminMod) {
        return this.normalizeAdminModule(adminMod);
      }
    }

    const mod = await this.prisma.trainingModule.findUnique({ where: { id: moduleId } });
    if (!mod) {
      const defaults = this.getDefaultModules();
      const found = defaults.find((d) => d.moduleId === moduleId);
      return found ?? { moduleId, title: 'Training Module', body: [], takeaways: [], isCompleted: false };
    }
    return {
      id: mod.id,
      moduleId: mod.id,
      title: mod.title,
      duration: mod.duration,
      required: mod.required,
      body: mod.body,
      takeaways: mod.takeaways,
    };
  }

  async completeModule(companionId: string, moduleId: string, score?: number) {
    let localModule = await this.prisma.trainingModule.findUnique({ where: { id: moduleId } });
    if (!localModule) {
      const bundle = await this.masterData?.getBundle?.().catch(() => null);
      const adminMod = Array.isArray(bundle?.trainingModules)
        ? bundle.trainingModules.find((m: any) => m.id === moduleId || m.moduleId === moduleId)
        : null;
      if (adminMod) {
        const normalized = this.normalizeAdminModule(adminMod);
        localModule = await this.prisma.trainingModule.upsert({
          where: { id: moduleId },
          create: {
            id: moduleId,
            title: normalized.title,
            duration: normalized.duration,
            required: normalized.required,
            body: normalized.body,
            takeaways: normalized.takeaways,
          },
          update: {
            title: normalized.title,
            duration: normalized.duration,
            required: normalized.required,
            body: normalized.body,
            takeaways: normalized.takeaways,
          },
        });
      }
    }

    if (localModule) {
      const found = await this.prisma.moduleCompletion.findFirst({ where: { companionId, moduleId } });
      if (found) {
        await this.prisma.moduleCompletion.update({
          where: { id: found.id },
          data: { score: score ?? found.score ?? 100, completedAt: new Date(), completionStatus: 'completed' },
        });
      } else {
        await this.prisma.moduleCompletion.create({
          data: {
            companionId,
            moduleId,
            moduleName: localModule.title || 'training',
            score: score ?? 100,
            completedAt: new Date(),
            completionStatus: 'completed',
          },
        });
      }
    }

    return {
      moduleId,
      message: 'Training module completed! Trust score updated.',
      certificateUrl: null,
    };
  }

  private getDefaultModules() {
    return [
      { moduleId: 'tm-001', title: 'Safety & Boundaries', description: 'Core safety protocols', category: 'safety', durationMinutes: 30, isRequired: true, isCompleted: false, completedAt: null },
      { moduleId: 'tm-002', title: 'Communication Skills', description: 'How to engage with customers', category: 'communication', durationMinutes: 20, isRequired: true, isCompleted: false, completedAt: null },
      { moduleId: 'tm-003', title: 'CoBuddy Community Guidelines', description: 'Platform rules and standards', category: 'guidelines', durationMinutes: 15, isRequired: true, isCompleted: false, completedAt: null },
      { moduleId: 'tm-004', title: 'Venue & Activity Best Practices', description: 'How to choose safe venues', category: 'venues', durationMinutes: 25, isRequired: false, isCompleted: false, completedAt: null },
      { moduleId: 'tm-005', title: 'Earnings & Payouts', description: 'Understanding how you get paid', category: 'earnings', durationMinutes: 10, isRequired: false, isCompleted: false, completedAt: null },
    ];
  }
}
