import { Injectable, NotFoundException, BadRequestException, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ProgressEngineService } from '../kyc/progress-engine.service';
import { InternalBridgeService } from '../internal/internal-bridge.service';
import { MasterDataService } from '../master-data/master-data.service';
import { Category } from '@prisma/client';
import {
  UpdateBasicProfileDto,
  UpdateBioDto,
  UpdateCategoriesDto,
  UpdateLanguagesDto,
  UpdateServiceAreasDto,
  UpdatePricingDto,
  ToggleAvailabilityDto,
  ReorderPhotosDto,
  ProfileSetupBulkDto,
  UpdatePhotoDto,
  UpdatePhotosDto,
  UpdateWorkPreferenceDto,
  UpdateCommActivityDto,
  UpdateInterestsDto,
  UpdateVenuesDto,
  UpdateBoundariesDto,
} from './dto/profile.dto';

function mapToCategoryEnum(catStr: string): Category {
  if (!catStr || typeof catStr !== 'string') return Category.cafe_conversation;
  const s = catStr.toLowerCase();
  if (s.includes('cafe') || s.includes('conversation')) return Category.cafe_conversation;
  if (s.includes('walk') && !s.includes('wellness')) return Category.city_walk;
  if (s.includes('art') || s.includes('culture')) return Category.art_culture;
  if (s.includes('food') || s.includes('dining')) return Category.food_experience;
  if (s.includes('shop')) return Category.shopping_assistance;
  if (s.includes('event') || s.includes('concert')) return Category.events;
  if (s.includes('business') || s.includes('network')) return Category.business_networking;
  if (s.includes('book')) return Category.bookstore;
  if (s.includes('wellness')) return Category.wellness_walk;
  if (s.includes('movie') || s.includes('cinema')) return Category.movies;

  const validEnums = Object.values(Category) as string[];
  if (validEnums.includes(catStr)) return catStr as Category;
  return Category.cafe_conversation;
}

@Injectable()
export class ProfileService {
  private readonly logger = new Logger(ProfileService.name);

  constructor(
    private prisma: PrismaService,
    private progressEngine: ProgressEngineService,
    @Optional() private readonly masterData?: MasterDataService,
    @Optional() private readonly internalBridge?: InternalBridgeService,
  ) {}

  // ─── Update Work Preference ────────────────────────────────────────────────
  async updateWorkPreference(companionId: string, dto: UpdateWorkPreferenceDto) {
    const dataToUpdate: any = { workPreferences: dto as any };
    if (Array.isArray((dto as any).venuePreferences)) {
      dataToUpdate.venuePreferences = (dto as any).venuePreferences;
    }
    await this.prisma.companion.update({
      where: { id: companionId },
      data: dataToUpdate,
    });
    return { success: true, onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId), message: 'Work preferences updated successfully' };
  }

  // ─── Update Communication & Activity Preferences ────────────────────────────
  async updateCommActivity(companionId: string, dto: UpdateCommActivityDto) {
    const dataToUpdate: any = { commActivityPrefs: dto as any };
    const tags = dto.interests || dto.interestTags;
    if (Array.isArray(tags)) {
      dataToUpdate.interestTags = tags;
    }
    await this.prisma.companion.update({
      where: { id: companionId },
      data: dataToUpdate,
    });
    return {
      success: true,
      onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId),
      message: 'Communication & activity preferences updated successfully'
    };
  }

  // ─── Update Interests ──────────────────────────────────────────────────────
  async updateInterests(companionId: string, dto: UpdateInterestsDto) {
    const tags = dto.interests || dto.interestTags || [];
    await this.prisma.companion.update({
      where: { id: companionId },
      data: { interestTags: tags },
    });
    return {
      success: true,
      onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId),
      message: 'Interests updated successfully'
    };
  }

  // ─── Update Public Venue Preferences ───────────────────────────────────────
  async updateVenues(companionId: string, dto: UpdateVenuesDto) {
    await this.prisma.companion.update({
      where: { id: companionId },
      data: { venuePreferences: dto.venuePreferences ?? [] },
    });
    return { success: true, onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId), message: 'Venue preferences updated successfully' };
  }

  // ─── Update Boundaries & Safety Acceptance ──────────────────────────────────
  async updateBoundaries(companionId: string, dto: UpdateBoundariesDto) {
    await this.prisma.companion.update({
      where: { id: companionId },
      data: { boundariesAccepted: dto.boundariesAccepted },
    });
    return { success: true, onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId), message: 'Boundaries acceptance updated successfully' };
  }

  // ── GET /companion/profile ─────────────────────────────────────────────────
  // Returns exact CompanionProfile interface from store.types.ts

  async getProfile(companionId: string) {
    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      include: {
        serviceAreas: true,
        categories: true,
        languages: true,
        galleryPhotos: { orderBy: { sortOrder: 'asc' } },
        kyc: { select: { id: true, submittedAt: true, approvedAt: true, rejectedAt: true } },
      },
    });

    if (!companion) throw new NotFoundException('Companion not found');

    // Return EXACT CompanionProfile interface from store.types.ts
    return await this.toProfileResponse(companion);
  }

  // ── PUT /companion/profile/photo ──────────────────────────────────────────

  async updatePhoto(companionId: string, dto: UpdatePhotoDto) {
    const companion = await this.prisma.companion.update({
      where: { id: companionId },
      data: { photoUrl: dto.photoUrl },
    });
    return await this.toProfileResponse(companion);
  }

  // ── POST /companion/profile/setup-bulk ────────────────────────────────────

  async setupBulk(companionId: string, dto: ProfileSetupBulkDto) {
    // We use a Prisma transaction to ensure all these operations succeed or fail together
    return this.prisma.$transaction(async (tx) => {
      // 1. Update Bio and Interest Tags
      const companionUpdateData: any = {};
      if (dto.bio !== undefined) companionUpdateData.bio = dto.bio;
      if (dto.interestTags !== undefined) companionUpdateData.interestTags = dto.interestTags;

      if (Object.keys(companionUpdateData).length > 0) {
        await tx.companion.update({
          where: { id: companionId },
          data: companionUpdateData,
        });
      }

      // 2. Update Categories
      if (dto.categories !== undefined) {
        // Delete old categories
        await tx.companionCategory.deleteMany({
          where: { companionId },
        });

        if (dto.categories.length > 0) {
          const bundle = await this.masterData?.getBundle?.().catch(() => null);
          const uniqueCategories = Array.from(
            new Set(
              dto.categories
                .map((c: any) => MasterDataService.resolveCategoryEnum(c, bundle?.interests))
                .filter(Boolean) as Category[],
            ),
          );
          // Insert new categories
          await tx.companionCategory.createMany({
            data: uniqueCategories.map((category) => ({
              companionId,
              category,
            })),
            skipDuplicates: true,
          });
        }
      }

      // 3. Update Languages
      if (dto.languages !== undefined) {
        // Delete old languages
        await tx.companionLanguage.deleteMany({
          where: { companionId },
        });

        if (dto.languages.length > 0) {
          const seenLang = new Set<string>();
          const langData: any[] = [];
          for (const l of dto.languages) {
            const langStr = typeof l === 'string' ? l.trim() : ((l as any).language?.trim() || '');
            if (langStr && !seenLang.has(langStr.toLowerCase())) {
              seenLang.add(langStr.toLowerCase());
              langData.push({
                companionId,
                language: langStr,
                proficiency: typeof l === 'string' ? 'conversational' : ((l as any).proficiency || 'conversational'),
              });
            }
          }
          if (langData.length > 0) {
            await tx.companionLanguage.createMany({
              data: langData,
              skipDuplicates: true,
            });
          }
        }
      }

      // Return the updated profile (outside transaction for simplicity, or just success msg)
      return { success: true, onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId), message: 'Profile setup data saved successfully in bulk.' };
    });
  }

  // ── GET /companion/profile/preview ─────────────────────────────────────────

  async getPreview(companionId: string) {
    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      include: {
        serviceAreas: true,
        categories: true,
        languages: true,
        galleryPhotos: { orderBy: { sortOrder: 'asc' } },
      },
    });

    if (!companion) throw new NotFoundException('Companion not found');

    return {
      displayName: companion.displayName,
      bio: companion.bio,
      rating: companion.rating,
      totalSessions: companion.totalSessions,
      trustScore: companion.trustScore,
      languages: companion.languages.map((l) => l.language),
      categories: companion.categories.map((c) => c.category),
      serviceAreas: companion.serviceAreas.map((sa) => sa.area),
      photoUrl: companion.photoUrl,
      galleryPhotos: companion.galleryPhotos.map((p) => p.url),
    };
  }

  // ── GET /companion/profile/trust ─────────────────────────────────────────
  async getTrustDashboard(companionId: string) {
    const companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      include: {
        badges: true,
        trustTasks: { where: { isCompleted: true } },
      },
    });
    
    if (!companion) throw new NotFoundException('Companion not found');

    return {
      score: companion.trustScore,
      responseRate: companion.responseRate,
      cancellationRate: companion.cancellationRate,
      lastUpdated: companion.updatedAt.toISOString(),
      completedTasks: companion.trustTasks.map((t) => t.taskId),
      unlockedBadges: companion.badges.map((b) => b.badgeKey),
    };
  }

  // ── POST /companion/profile/trust/task ───────────────────────────────────
  async completeTrustTask(companionId: string, dto: { taskId: string; points: number }) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Find if task is already completed
      const existing = await tx.trustTask.findFirst({
        where: { companionId, taskId: dto.taskId },
      });

      if (existing && existing.isCompleted) {
        return { success: true, onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId), message: 'Task already completed' };
      }

      // 2. Upsert the task completion
      if (existing) {
        await tx.trustTask.update({
          where: { id: existing.id },
          data: { isCompleted: true, completedAt: new Date() },
        });
      } else {
        await tx.trustTask.create({
          data: {
            companionId,
            taskId: dto.taskId,
            title: dto.taskId,
            description: '',
            category: 'general',
            points: dto.points,
            isCompleted: true,
            completedAt: new Date(),
          },
        });
      }

      // 3. Update Companion Trust Score
      const companion = await tx.companion.findUnique({ where: { id: companionId } });
      let newScore = Math.min((companion?.trustScore || 0) + dto.points, 100);

      await tx.companion.update({
        where: { id: companionId },
        data: { trustScore: newScore },
      });

      // 4. Issue a new badge if score reaches 100
      if (newScore === 100) {
        const badgeExists = await tx.companionBadge.findUnique({
          where: { companionId_badgeKey: { companionId, badgeKey: 'badge_elite' } },
        });
        if (!badgeExists) {
          await tx.companionBadge.create({
            data: {
              companionId,
              badgeKey: 'badge_elite',
              badgeName: 'Elite Companion',
            },
          });
        }
      }

      return { success: true, onboardingStatus: await this.progressEngine.getOnboardingStatus(companionId), newScore };
    });
  }

  // ── PUT /companion/profile/basic ──────────────────────────────────────────

  async updateBasic(companionId: string, dto: UpdateBasicProfileDto) {
    const companion = await this.prisma.companion.update({
      where: { id: companionId },
      data: { ...dto },
      include: {
        serviceAreas: true,
        categories: true,
        languages: true,
        galleryPhotos: { orderBy: { sortOrder: 'asc' } },
      },
    });
    this.internalBridge
      ?.syncCompanionProfileToAdmin({
        id: companion.id,
        name: companion.displayName || undefined,
        phone: companion.phone || undefined,
        city: companion.city || undefined,
        accountStatus: companion.accountStatus,
      })
      .catch(() => {});
    return await this.toProfileResponse(companion);
  }

  // ── PUT /companion/profile/bio ────────────────────────────────────────────

  async updateBio(companionId: string, dto: UpdateBioDto) {
    const companion = await this.prisma.companion.update({
      where: { id: companionId },
      data: { bio: dto.bio },
      include: {
        serviceAreas: true,
        categories: true,
        languages: true,
        galleryPhotos: { orderBy: { sortOrder: 'asc' } },
      },
    });
    return await this.toProfileResponse(companion);
  }

  // ── PUT /companion/profile/categories ─────────────────────────────────────

  async updateCategories(companionId: string, dto: UpdateCategoriesDto) {
    if (!dto.categories?.length) throw new BadRequestException('At least one category required');

    const bundle = await this.masterData?.getBundle?.().catch(() => null);
    const catLimits = bundle?.systemConfig?.companionCategorySelectionLimits;
    if (catLimits?.min && dto.categories.length < Number(catLimits.min)) {
      throw new BadRequestException(`Select at least ${catLimits.min} categories.`);
    }
    if (catLimits?.max && dto.categories.length > Number(catLimits.max)) {
      throw new BadRequestException(`Select at most ${catLimits.max} categories.`);
    }

    const uniqueCategories = Array.from(
      new Set(
        dto.categories
          .map((cat) => MasterDataService.resolveCategoryEnum(cat, bundle?.interests))
          .filter(Boolean) as Category[],
      ),
    );

    await this.prisma.$transaction(async (tx) => {
      await tx.companionCategory.deleteMany({ where: { companionId } });
      if (uniqueCategories.length > 0) {
        await tx.companionCategory.createMany({
          data: uniqueCategories.map(category => ({
            companionId,
            category,
          })),
          skipDuplicates: true,
        });
      }
    });

    return this.getProfile(companionId);
  }

  // ── PUT /companion/profile/languages ──────────────────────────────────────

  async updateLanguages(companionId: string, dto: UpdateLanguagesDto) {
    if (!dto.languages?.length) throw new BadRequestException('At least one language required');

    const seenLang = new Set<string>();
    const langData: any[] = [];
    for (const l of dto.languages) {
      const langStr = typeof l === 'string' ? l.trim() : (l as any).language?.trim() || '';
      if (langStr && !seenLang.has(langStr.toLowerCase())) {
        seenLang.add(langStr.toLowerCase());
        langData.push({
          companionId,
          language: langStr,
          proficiency: 'fluent',
        });
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.companionLanguage.deleteMany({ where: { companionId } });
      if (langData.length > 0) {
        await tx.companionLanguage.createMany({
          data: langData,
          skipDuplicates: true,
        });
      }
    });

    return this.getProfile(companionId);
  }

  // ── PUT /companion/profile/service-areas ──────────────────────────────────

  async updateServiceAreas(companionId: string, dto: UpdateServiceAreasDto) {
    const bundle = await this.masterData?.getBundle?.().catch(() => null);
    const areaLimits = bundle?.systemConfig?.companionServiceAreaLimits;
    const requestedAreas = (dto as any).broadAreas ?? dto.serviceAreas;
    if (Array.isArray(requestedAreas) && areaLimits?.max && requestedAreas.length > Number(areaLimits.max)) {
      throw new BadRequestException(`Select at most ${areaLimits.max} service areas.`);
    }

    const hasLat = dto.latitude !== undefined;
    const hasLng = dto.longitude !== undefined;
    if (hasLat !== hasLng) {
      throw new BadRequestException('Both latitude and longitude are required for service center coordinates.');
    }

    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.companion.findUnique({
        where: { id: companionId },
        select: { city: true, workPreferences: true },
      });
      if (!existing) {
        throw new NotFoundException('Companion not found');
      }

      const updateData: any = {};
      if (dto.city !== undefined) updateData.city = dto.city;
      if (dto.willingToTravel !== undefined) updateData.willingToTravel = dto.willingToTravel;
      if (dto.travelRadius !== undefined) {
        const clampedRadius = Math.min(50, Math.max(1, Math.round(Number(dto.travelRadius))));
        updateData.travelRadius = clampedRadius;
      }
      if (hasLat && hasLng) {
        const existingPrefs =
          existing.workPreferences && typeof existing.workPreferences === 'object' && !Array.isArray(existing.workPreferences)
            ? (existing.workPreferences as Record<string, any>)
            : {};
        updateData.workPreferences = {
          ...existingPrefs,
          serviceCenter: {
            latitude: Number(dto.latitude),
            longitude: Number(dto.longitude),
            label: (dto.centerLabel || dto.city || existing.city || '').trim() || undefined,
            updatedAt: new Date().toISOString(),
          },
        };
      }

      if (Object.keys(updateData).length > 0) {
        await tx.companion.update({
          where: { id: companionId },
          data: updateData,
        });
      }

      const areasToUpdate = (dto as any).broadAreas ?? dto.serviceAreas;
      if (areasToUpdate !== undefined) {
        await tx.companionServiceArea.deleteMany({ where: { companionId } });
        if (areasToUpdate.length > 0) {
          const currentCity = dto.city ?? existing.city ?? '';
          const uniqueAreas = Array.from(new Set(areasToUpdate.map((a: string) => a.trim()).filter(Boolean)));
          
          await tx.companionServiceArea.createMany({
            data: uniqueAreas.map((area: any) => ({
              companionId,
              area,
              city: currentCity,
            })),
            skipDuplicates: true,
          });
        }
      }
    });

    return this.getProfile(companionId);
  }

  // ── PUT /companion/profile/pricing ────────────────────────────────────────

  async updatePricing(companionId: string, dto: UpdatePricingDto) {
    const bundle = await this.masterData?.getBundle?.().catch(() => null);
    const rateLimits = bundle?.systemConfig?.pricing?.baseHourlyRateLimit;
    if (dto.hourlyRate !== undefined && rateLimits) {
      const rate = Number(dto.hourlyRate);
      if (Number.isFinite(Number(rateLimits.min)) && rate < Number(rateLimits.min)) {
        throw new BadRequestException(`Hourly rate must be at least ₹${rateLimits.min}.`);
      }
      if (Number.isFinite(Number(rateLimits.max)) && rate > Number(rateLimits.max)) {
        throw new BadRequestException(`Hourly rate cannot exceed ₹${rateLimits.max}.`);
      }
    }

    const data: any = {};
    if (dto.hourlyRate !== undefined) data.hourlyRate = dto.hourlyRate;
    if (dto.sessionDuration !== undefined) {
      data.sessionDuration = dto.sessionDuration;
    } else if (dto.sessionDurations && dto.sessionDurations.length > 0) {
      data.sessionDuration = Number(dto.sessionDurations[0]);
    }

    const companion = await this.prisma.companion.update({
      where: { id: companionId },
      data,
      include: {
        serviceAreas: true, categories: true, languages: true,
        galleryPhotos: { orderBy: { sortOrder: 'asc' } },
      },
    });
    return this.toProfileResponse(companion);
  }

  // ── PUT /companion/profile/photos ─────────────────────────────────────────

  async updatePhotos(companionId: string, dto: UpdatePhotosDto) {
    if (dto.galleryPhotos !== undefined) {
      if (dto.galleryPhotos.length > 9) {
        throw new BadRequestException('Maximum 9 gallery photos allowed');
      }
      await this.prisma.$transaction(async (tx) => {
        const current = await tx.companion.findUnique({
          where: { id: companionId },
          select: { photoUrl: true },
        });
        const nextPrimaryPhoto =
          dto.photoUrl !== undefined
            ? dto.photoUrl
            : (!current?.photoUrl && dto.galleryPhotos && dto.galleryPhotos.length > 0
                ? dto.galleryPhotos[0]
                : undefined);

        if (nextPrimaryPhoto !== undefined) {
          await tx.companion.update({
            where: { id: companionId },
            data: { photoUrl: nextPrimaryPhoto },
          });
        }
        
        await tx.companionPhoto.deleteMany({
          where: { companionId },
        });

        if (dto.galleryPhotos.length > 0) {
          await tx.companionPhoto.createMany({
            data: dto.galleryPhotos.map((url, index) => ({
              companionId,
              url,
              sortOrder: index,
            })),
          });
        }
      });
    } else if (dto.photoUrl !== undefined) {
      await this.prisma.companion.update({
        where: { id: companionId },
        data: { photoUrl: dto.photoUrl },
      });
    }

    return this.getProfile(companionId);
  }



  // ── PUT /companion/profile/photos/reorder ─────────────────────────────────

  async reorderPhotos(companionId: string, dto: ReorderPhotosDto) {
    for (let i = 0; i < dto.photoIds.length; i++) {
      await this.prisma.companionPhoto.updateMany({
        where: { id: dto.photoIds[i], companionId },
        data: { sortOrder: i },
      });
    }
    const photos = await this.prisma.companionPhoto.findMany({
      where: { companionId },
      orderBy: { sortOrder: 'asc' },
    });
    return { galleryPhotos: photos.map(p => p.url) };
  }

  // ── PUT /companion/profile/availability ───────────────────────────────────

  async toggleAvailability(companionId: string, dto: ToggleAvailabilityDto) {
    const nextLive = Boolean(dto.isAvailable);
    if (nextLive) {
      const vac = await this.prisma.vacationMode?.findUnique?.({
        where: { companionId },
        select: { enabled: true },
      }).catch(() => null);
      if (vac?.enabled) {
        throw new BadRequestException('Disable Vacation Mode before going online.');
      }
    }
    const companion = await this.prisma.companion.update({
      where: { id: companionId },
      data: {
        isAvailable: nextLive,
        isOnline: nextLive ? true : Boolean(dto.isOnline ?? false) && nextLive,
        ...(nextLive ? { lastActiveAt: new Date() } : {}),
      },
    });
    return {
      isAvailable: companion.isAvailable,
      isOnline: companion.isOnline,
      lastActiveAt: nextLive ? companion.lastActiveAt?.toISOString?.() ?? null : null,
      message: nextLive ? 'You are now available for bookings' : 'You are now unavailable',
    };
  }

  // ── POST /companion/profile/submit ────────────────────────────────────────

  async submitForReview(companionId: string) {
    let companion = await this.prisma.companion.findUnique({
      where: { id: companionId },
      include: { categories: true, languages: true, serviceAreas: true },
    });
    if (!companion) throw new NotFoundException('Companion not found');

    if (!companion.categories.length || !companion.languages.length || !companion.hourlyRate) {
      throw new BadRequestException('Select categories, languages and an hourly rate before submitting your profile');
    }
    const bundle = await this.masterData?.getBundle?.().catch(() => null);
    const catLimits = bundle?.systemConfig?.companionCategorySelectionLimits;
    const minCats = Number.isInteger(Number(catLimits?.min)) && Number(catLimits?.min) >= 1 ? Number(catLimits.min) : 1;
    const maxCats = Number.isInteger(Number(catLimits?.max)) && Number(catLimits?.max) >= minCats ? Number(catLimits.max) : 3;
    if (companion.categories.length < minCats || companion.categories.length > maxCats) {
      throw new BadRequestException(`Select between ${minCats} and ${maxCats} categories before submitting your profile.`);
    }

    const updated = await this.prisma.companion.update({
      where: { id: companionId },
      data: {
        profileStatus: 'submitted',
        // Authentication test settings never grant identity-review approval.
        verificationStatus: 'pending_review',
      },
    });

    // Also update KYC — mark submitted (not approved)
    await this.prisma.companionKYC.upsert({
      where: { companionId },
      update: { submittedAt: new Date() },
      create: { companionId, submittedAt: new Date() },
    });

    return {
      profileStatus: updated.profileStatus,
      verificationStatus: updated.verificationStatus,
      message: 'Profile submitted and pending review. Submission does not approve identity verification.',
    };
  }

  // ── Private: map to CompanionProfile interface (store.types.ts) ──────────

  private async toProfileResponse(companion: any) {
    const onboardingStatus = await this.progressEngine.getOnboardingStatus(companion.id);
    return {
      companionId: companion.id,
      displayName: companion.displayName ?? '',
      tagline: companion.tagline ?? '',
      maskedPhone: this.maskPhone(companion.phone),
      city: companion.city ?? '',
      serviceAreas: (companion.serviceAreas ?? []).map((a: any) => a.area),
      categories: (companion.categories ?? []).map((c: any) => c?.category ? String(c.category).toLowerCase() : ''),
      languages: (companion.languages ?? []).map((l: any) => l?.language ?? ''),
      bio: companion.bio ?? '',
      hourlyRate: companion.hourlyRate ? Number(companion.hourlyRate) : 0,
      sessionDuration: companion.sessionDuration ?? 90,
      sessionDurations: [companion.sessionDuration ?? 90],
      profileStatus: companion.profileStatus ? String(companion.profileStatus).toLowerCase() : 'draft',
      verificationStatus: companion.verificationStatus ? String(companion.verificationStatus).toLowerCase() : 'not_started',
      trustScore: companion.trustScore ?? 0,
      trustLevel: companion.trustLevel ? String(companion.trustLevel).toLowerCase() : 'new',
      rating: companion.rating ? Number(companion.rating) : 0.0,
      totalReviews: companion.totalReviews ?? 0,
      totalSessions: companion.totalSessions ?? 0,
      isAvailable: companion.isAvailable ?? false,
      isOnline: companion.isOnline ?? false,
      photoUrl: companion.photoUrl ?? null,
      galleryPhotos: companion.galleryPhotos
        ? companion.galleryPhotos.map((p: any) => p.url || p)
        : (
            await this.prisma.companionPhoto.findMany({
              where: { companionId: companion.id },
              orderBy: { sortOrder: 'asc' },
            })
          ).map((p) => p.url),
      joinedAt: companion.createdAt ? new Date(companion.createdAt).toISOString() : new Date().toISOString(),
      interestTags: companion.interestTags ?? [],
      interests: companion.interestTags ?? [],
      email: companion.email ?? '',
      gender: companion.gender ?? '',
      dateOfBirth: companion.dateOfBirth ? new Date(companion.dateOfBirth).toISOString() : null,
      boundariesAccepted: companion.boundariesAccepted ?? false,
      termsAccepted: companion.termsAccepted ?? false,
      willingToTravel: companion.willingToTravel ?? true,
      travelRadius: companion.travelRadius ?? 10,
      serviceCenter:
        companion.workPreferences &&
        typeof companion.workPreferences === 'object' &&
        !Array.isArray(companion.workPreferences) &&
        typeof (companion.workPreferences as any).serviceCenter?.latitude === 'number' &&
        typeof (companion.workPreferences as any).serviceCenter?.longitude === 'number'
          ? (companion.workPreferences as any).serviceCenter
          : null,
      workPreference: companion.workPreferences ?? null,
      commActivity: companion.commActivityPrefs ?? null,
      venuePreferences: companion.venuePreferences ?? [],

      // ── Single Source of Truth Completion & Status ────────────────────────
      onboardingStatus,
      completedModules: onboardingStatus.completedModules,
      pendingModules: onboardingStatus.pendingModules,
      resumeRoute: onboardingStatus.resumeRoute,
    };
  }


  private maskPhone(phone: string): string {
    if (!phone) return phone;
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 4) return phone;
    const last4 = digits.slice(-4);
    const ccLen = digits.length > 10 ? digits.length - 10 : 0;
    const cc = ccLen > 0 ? `+${digits.slice(0, ccLen)}` : '+91';
    return `${cc} ••••••${last4}`;
  }

  // ── Public Companion Discovery (for Customer App & Admin) ───────────────
  async getApprovedCompanions(query: {
    city?: string;
    category?: string;
    gender?: string;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(Number(query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
    const skip = (page - 1) * limit;

    const where: any = {
      profileStatus: { in: ['approved', 'published'] },
      verificationStatus: 'approved',
      accountStatus: 'active',
      deletedAt: null,
    };

    if (query.city && query.city.trim()) {
      where.city = { contains: query.city.trim(), mode: 'insensitive' };
    }
    if (query.category && query.category.trim()) {
      const bundle = await this.masterData?.getBundle?.().catch(() => null);
      const cat = MasterDataService.resolveCategoryEnum(query.category, bundle?.interests, false);
      if (cat) {
        where.categories = {
          some: {
            category: cat as any,
          },
        };
      }
    }
    if (query.gender && query.gender.toLowerCase() !== 'any') {
      where.gender = { equals: query.gender.trim(), mode: 'insensitive' };
    }
    if (query.search && query.search.trim()) {
      const q = query.search.trim();
      where.OR = [
        { displayName: { contains: q, mode: 'insensitive' } },
        { bio: { contains: q, mode: 'insensitive' } },
        { city: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [items, total] = await Promise.all([
      this.prisma.companion.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ rating: 'desc' }, { totalSessions: 'desc' }],
        include: {
          categories: true,
          languages: true,
          serviceAreas: true,
          galleryPhotos: { orderBy: { sortOrder: 'asc' } },
        },
      }),
      this.prisma.companion.count({ where }),
    ]);

    return {
      companions: items.map((c) => this.toPublicCard(c)),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async getPublicCompanionDetail(id: string) {
    const c = await this.prisma.companion.findFirst({
      where: {
        id,
        verificationStatus: 'approved',
        accountStatus: 'active',
        deletedAt: null,
      },
      include: {
        categories: true,
        languages: true,
        serviceAreas: true,
        galleryPhotos: { orderBy: { sortOrder: 'asc' } },
        reviews: { take: 10, orderBy: { createdAt: 'desc' } },
      },
    });
    if (!c) throw new NotFoundException('Companion profile not found');
    return this.toPublicCard(c);
  }

  toPublicCard(c: any) {
    const activities = (c.categories || []).map((cat: any) => String(cat.category));
    const languages = (c.languages || []).map((l: any) => String(l.language));
    const photos = [
      ...(c.photoUrl ? [c.photoUrl] : []),
      ...((c.galleryPhotos || []).map((p: any) => p.url || p.photoUrl).filter(Boolean)),
    ];

    return {
      id: c.id,
      name: c.displayName || 'Companion',
      age: c.dateOfBirth ? Math.floor((Date.now() - new Date(c.dateOfBirth).getTime()) / (365.25 * 24 * 3600 * 1000)) : 25,
      initials: (c.displayName || 'CO').slice(0, 2).toUpperCase(),
      title: c.tagline || 'Verified Companion',
      bio: c.bio || '',
      activities: activities.length ? activities : ['Social Meetup'],
      trustScore: c.trustScore || 0,
      rating: Number(c.rating) || 0.0,
      reviewsCount: c.totalReviews || 0,
      sessionsCount: c.totalSessions || 0,
      completedSessions: c.totalSessions || 0,
      rate: Number(c.hourlyRate) || 500,
      formattedRate: `₹${Number(c.hourlyRate) || 500} /hr`,
      location: c.city ? `${c.city}, India` : 'India',
      city: c.city || '',
      gender: c.gender || 'Any',
      photos,
      languages: languages.length ? languages : ['English', 'Hindi'],
      hobbies: c.interestTags || [],
      personality: [],
      travelPreference: c.willingToTravel ? `Willing to travel up to ${c.travelRadius || 10} km` : 'No travel',
      isOnline: c.isOnline || false,
      category: activities[0] || 'coffee',
    };
  }
}
