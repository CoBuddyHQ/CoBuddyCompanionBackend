import { Injectable, Logger } from '@nestjs/common';
import { Category } from '@prisma/client';

const CATEGORY_ALIAS_MAP: Record<string, Category> = {
  cafe_conversation: Category.cafe_conversation,
  cafe: Category.cafe_conversation,
  coffee: Category.cafe_conversation,
  coffee_meetups: Category.cafe_conversation,
  cafe_hopping: Category.cafe_conversation,
  coffee_cafe_hopping: Category.cafe_conversation,
  coffee_cafe_conversations: Category.cafe_conversation,
  'int_3': Category.cafe_conversation,
  'int-3': Category.cafe_conversation,
  city_walk: Category.city_walk,
  city_walks: Category.city_walk,
  city: Category.city_walk,
  city_guide_walk: Category.city_walk,
  city_walks_photography: Category.city_walk,
  city_walk_exploration: Category.city_walk,
  'int_7': Category.city_walk,
  'int-7': Category.city_walk,
  art_culture: Category.art_culture,
  art: Category.art_culture,
  art_galleries: Category.art_culture,
  art_galleries_museums: Category.art_culture,
  art_culture_museums: Category.art_culture,
  museums: Category.art_culture,
  'int_2': Category.art_culture,
  'int-2': Category.art_culture,
  food_experience: Category.food_experience,
  food: Category.food_experience,
  food_tastings: Category.food_experience,
  food_tastings_fine_dining: Category.food_experience,
  food_walk_fine_dining: Category.food_experience,
  dessert_bakery_crawl: Category.food_experience,
  dining: Category.food_experience,
  italian_cuisine: Category.food_experience,
  'int_1': Category.food_experience,
  'int-1': Category.food_experience,
  shopping_assistance: Category.shopping_assistance,
  shopping: Category.shopping_assistance,
  shopping_style_guide: Category.shopping_assistance,
  shopping_style_advice: Category.shopping_assistance,
  shopping_lifestyle: Category.shopping_assistance,
  'int_10': Category.shopping_assistance,
  'int-10': Category.shopping_assistance,
  events: Category.events,
  live_music: Category.events,
  live_music_events: Category.events,
  music_concerts: Category.events,
  gaming_comic_culture: Category.events,
  concerts: Category.events,
  nightlife: Category.events,
  nightlife_events: Category.events,
  'int_5': Category.events,
  'int-5': Category.events,
  'int_8': Category.events,
  'int-8': Category.events,
  bookstore: Category.bookstore,
  bookstores: Category.bookstore,
  book_reading_co_study: Category.bookstore,
  study: Category.bookstore,
  study_buddy: Category.bookstore,
  bookstores_literature: Category.bookstore,
  'int_9': Category.bookstore,
  'int-9': Category.bookstore,
  wellness_walk: Category.wellness_walk,
  fitness: Category.wellness_walk,
  fitness_workout: Category.wellness_walk,
  fitness_morning_walks: Category.wellness_walk,
  fitness_outdoor_walking: Category.wellness_walk,
  workout: Category.wellness_walk,
  parks: Category.wellness_walk,
  'int_6': Category.wellness_walk,
  'int-6': Category.wellness_walk,
  movies: Category.movies,
  movie: Category.movies,
  cinema: Category.movies,
  movies_cinema: Category.movies,
  movie_buffs: Category.movies,
  movie_buffs_cinema: Category.movies,
  'int_4': Category.movies,
  'int-4': Category.movies,
  business_networking: Category.business_networking,
  networking: Category.business_networking,
  networking_biz: Category.business_networking,
  tech_professional_networking: Category.business_networking,
};

const DEFAULT_INTERESTS = [
  { id: 'INT-1', name: { en: 'Italian Cuisine' }, categoryType: 'CUISINE', multiplier: 1.0, active: true },
  { id: 'INT-2', name: { en: 'Museums' }, categoryType: 'ACTIVITY', multiplier: 1.2, active: true },
  { id: 'INT-3', name: { en: 'Cafe Hopping' }, categoryType: 'ACTIVITY', multiplier: 1.0, active: true },
  { id: 'INT-4', name: { en: 'Movies' }, categoryType: 'ACTIVITY', multiplier: 1.0, active: true },
  { id: 'INT-5', name: { en: 'Concerts' }, categoryType: 'ACTIVITY', multiplier: 1.5, active: true },
  { id: 'INT-6', name: { en: 'Parks' }, categoryType: 'ACTIVITY', multiplier: 1.0, active: true },
  { id: 'INT-7', name: { en: 'Sightseeing' }, categoryType: 'ACTIVITY', multiplier: 1.2, active: true },
  { id: 'INT-8', name: { en: 'Clubbing' }, categoryType: 'ACTIVITY', multiplier: 1.5, active: true },
  { id: 'INT-9', name: { en: 'Art Galleries' }, categoryType: 'ACTIVITY', multiplier: 1.2, active: true },
  { id: 'INT-10', name: { en: 'Hiking' }, categoryType: 'ACTIVITY', multiplier: 1.5, active: true },
  { id: 'INT-11', name: { en: 'Board Games' }, categoryType: 'ACTIVITY', multiplier: 1.0, active: true },
  { id: 'INT-12', name: { en: 'Karaoke' }, categoryType: 'ACTIVITY', multiplier: 1.2, active: true },
  { id: 'INT-13', name: { en: 'Gaming' }, categoryType: 'ACTIVITY', multiplier: 1.0, active: true },
];

const DEFAULT_LANGUAGES = [
  'English', 'Hindi', 'Hinglish', 'Bengali', 'Marathi', 'Telugu', 'Tamil',
  'Gujarati', 'Urdu', 'Kannada', 'Odia', 'Malayalam', 'Punjabi', 'French', 'Spanish',
].map((name) => ({ id: name.toLowerCase(), code: name.toLowerCase(), name, active: true }));

const DEFAULT_KYC_DOC_TYPES = [
  { code: 'AADHAAR', label: { en: 'Aadhaar Card' }, requiresBackDoc: true, active: true },
  { code: 'DRIVING_LICENSE', label: { en: 'Driving Licence' }, requiresBackDoc: true, active: true },
  { code: 'VOTER_ID', label: { en: 'Voter ID' }, requiresBackDoc: true, active: true },
  { code: 'PASSPORT', label: { en: 'Passport' }, requiresBackDoc: false, active: true },
];

@Injectable()
export class MasterDataService {
  private readonly logger = new Logger(MasterDataService.name);
  private cache: any = null;
  private expiresAt = 0;
  private inFlightFetch: Promise<any> | null = null;

  static extractLabel(val: unknown): string {
    if (typeof val === 'string') return val.trim();
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      const preferred = rec.en ?? Object.values(rec).find((v) => typeof v === 'string');
      if (typeof preferred === 'string') return preferred.trim();
    }
    return '';
  }

  static resolveCategoryEnum(raw: string, interests?: any[], fallbackDefault = true): Category | null {
    if (!raw || typeof raw !== 'string') {
      return fallbackDefault ? Category.cafe_conversation : null;
    }
    const trimmed = raw.trim();

    if (Array.isArray(interests) && interests.length > 0) {
      const matched = interests.find(
        (i: any) =>
          i?.id === trimmed ||
          MasterDataService.extractLabel(i?.name).toLowerCase() === trimmed.toLowerCase(),
      );
      if (matched) {
        const resolvedName = MasterDataService.extractLabel(matched.name);
        const mapped = MasterDataService.resolveCategoryEnum(resolvedName, undefined, false);
        if (mapped) return mapped;
      }
    }

    const validEnums = Object.values(Category) as string[];
    if (validEnums.includes(trimmed)) return trimmed as Category;

    const normalizedKey = trimmed
      .toLowerCase()
      .replace(/&/g, '_')
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (CATEGORY_ALIAS_MAP[normalizedKey]) return CATEGORY_ALIAS_MAP[normalizedKey];
    if (CATEGORY_ALIAS_MAP[trimmed.toLowerCase()]) return CATEGORY_ALIAS_MAP[trimmed.toLowerCase()];

    const s = trimmed.toLowerCase();
    if (s.includes('cafe') || s.includes('coffee') || s.includes('conversation')) return Category.cafe_conversation;
    if (s.includes('wellness') || s.includes('fitness') || s.includes('workout') || s.includes('park')) return Category.wellness_walk;
    if (s.includes('walk') || s.includes('city') || s.includes('sightsee')) return Category.city_walk;
    if (s.includes('art') || s.includes('culture') || s.includes('museum')) return Category.art_culture;
    if (s.includes('food') || s.includes('dining') || s.includes('cuisine') || s.includes('dessert')) return Category.food_experience;
    if (s.includes('shop') || s.includes('style')) return Category.shopping_assistance;
    if (s.includes('business') || s.includes('network') || s.includes('tech')) return Category.business_networking;
    if (s.includes('book') || s.includes('study')) return Category.bookstore;
    if (s.includes('movie') || s.includes('cinema')) return Category.movies;
    if (s.includes('event') || s.includes('concert') || s.includes('music') || s.includes('gaming')) return Category.events;

    return fallbackDefault ? Category.cafe_conversation : null;
  }

  async getBundle(refresh?: boolean) {
    const now = Date.now();
    if (!refresh && this.cache && this.expiresAt > now) {
      return this.cache;
    }
    if (this.inFlightFetch) {
      return this.inFlightFetch;
    }

    const adminUrl = (process.env.ADMIN_API_URL || 'http://admin-backend:4000').replace(/\/+$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET || '';

    this.inFlightFetch = (async () => {
      try {
        const res = await fetch(`${adminUrl}/api/internal/master-data/bundle`, {
          method: 'GET',
          headers: {
            'X-Internal-Service-Key': internalSecret,
          },
          signal: AbortSignal.timeout(12000),
        });

        if (res.ok) {
          const body: any = await res.json();
          const raw = body?.data || body;
          const data = {
            ...raw,
            interests: Array.isArray(raw?.interests) && raw.interests.length > 0 ? raw.interests : DEFAULT_INTERESTS,
            languages: Array.isArray(raw?.languages) && raw.languages.length > 0 ? raw.languages : DEFAULT_LANGUAGES,
            kycDocumentTypes:
              Array.isArray(raw?.kycDocumentTypes) && raw.kycDocumentTypes.length > 0
                ? raw.kycDocumentTypes
                : DEFAULT_KYC_DOC_TYPES,
          };
          this.cache = data;
          this.expiresAt = Date.now() + 5 * 60 * 1000;
          return data;
        }
      } catch (err: any) {
        this.logger.warn(`Failed to fetch master data bundle from Admin: ${err?.message}`);
      }

      if (this.cache) {
        return this.cache;
      }

      return {
        cities: [],
        areas: [],
        interests: DEFAULT_INTERESTS,
        languages: DEFAULT_LANGUAGES,
        kycDocumentTypes: DEFAULT_KYC_DOC_TYPES,
      };
    })();

    try {
      return await this.inFlightFetch;
    } finally {
      this.inFlightFetch = null;
    }
  }

  async getCompanionConfig(refresh?: boolean) {
    const bundle = await this.getBundle(refresh);
    const sys = bundle?.systemConfig || {};
    const appCfg = bundle?.appConfig || {};
    const legal = bundle?.legalSettings || {};
    const defs = bundle?.defaults || {};

    return {
      minAppVersion: appCfg.minVersionAndroid || '1.0.0',
      currentAppVersion: appCfg.minVersionAndroid || '1.0.0',
      forceUpdate: Boolean(appCfg.forceUpdateAndroid || appCfg.forceUpdateIos),
      forceUpdateAndroid: Boolean(appCfg.forceUpdateAndroid),
      forceUpdateIos: Boolean(appCfg.forceUpdateIos),
      minVersionAndroid: appCfg.minVersionAndroid || '1.0.0',
      minVersionIos: appCfg.minVersionIos || '1.0.0',
      isMaintenanceMode: Boolean(appCfg.maintenanceMode),
      maintenanceMode: Boolean(appCfg.maintenanceMode),
      maintenanceMessage:
        appCfg.maintenanceMessage ||
        'We are currently performing scheduled maintenance. Please check back shortly.',
      supportEmail: legal.contactEmail || 'support@cobuddy.club',
      supportPhone: legal.supportPhone || '+91 80000 12345',
      policyUrls: {
        privacy: legal.privacyUrl || 'https://cobuddy.club/privacy',
        terms: legal.termsUrl || 'https://cobuddy.club/terms',
        safety: 'https://cobuddy.club/safety',
        communityGuidelines: 'https://cobuddy.club/guidelines',
      },
      publishedPolicies: Array.isArray(bundle?.publishedPolicies) ? bundle.publishedPolicies : [],
      specialEvents: Array.isArray(bundle?.specialEvents) ? bundle.specialEvents : [],
      trainingModules: Array.isArray(bundle?.trainingModules) ? bundle.trainingModules : [],
      adminConfig: {
        commission: {
          platformFeePercentage:
            sys.commission?.platformFeePercentage ?? defs.platformFeePercent ?? 20,
          minimumWithdrawalAmount: sys.commission?.minimumWithdrawalAmount ?? 1000,
          paymentGatewayFeePercentage: sys.commission?.paymentGatewayFeePercentage ?? 2,
          taxPercentage: sys.commission?.taxPercentage ?? 18,
          minimumPayoutThreshold: sys.commission?.minimumPayoutThreshold ?? 100,
        },
        pricing: {
          baseHourlyRateLimit: sys.pricing?.baseHourlyRateLimit ?? { min: 200, max: 2000 },
          specialEventMultiplierLimit: sys.pricing?.specialEventMultiplierLimit ?? 2.0,
          cancellationFeePercentage: sys.pricing?.cancellationFeePercentage ?? 10,
          flatServiceFeeAmount: sys.pricing?.flatServiceFeeAmount ?? 50,
          newCitySuggestedRateFallback: sys.pricing?.newCitySuggestedRateFallback ?? { min: 500, max: 900 },
        },
        safetyBonusRule: sys.safetyBonusRule ?? { incidentFreeMonths: 1, bonusAmount: 100 },
        serviceHours: {
          openTime: sys.serviceHours?.openTime ?? defs.serviceHoursOpen ?? '08:00',
          closeTime: sys.serviceHours?.closeTime ?? defs.serviceHoursClose ?? '23:00',
        },
        safety: sys.safety ?? { sosHoldToTriggerSeconds: 3 },
        companionCategorySelectionLimits: sys.companionCategorySelectionLimits ?? { min: 1, max: 3 },
        companionServiceAreaLimits: sys.companionServiceAreaLimits ?? { min: 1, max: 8 },
        cities: bundle?.cities || [],
        areas: bundle?.areas || [],
        interests: bundle?.interests || [],
        languages: bundle?.languages || [],
        appLanguages: bundle?.appLanguages || [],
        ticketCategories: bundle?.ticketCategories || [],
        incidentTypes: bundle?.incidentTypes || [],
        reviewTags: bundle?.reviewTags || [],
        disputeReasons: bundle?.disputeReasons || [],
        cancellationReasons: bundle?.cancellationReasons || [],
        kycDocumentTypes: bundle?.kycDocumentTypes || [],
        notificationCategories: bundle?.notificationCategories || [],
        placeTypes: bundle?.placeTypes || [],
        communicationStyles: bundle?.communicationStyles || [],
        activityPaces: bundle?.activityPaces || [],
        sessionDurations: bundle?.sessionDurations || [],
        defaults: bundle?.defaults || null,
      },
    };
  }
}
