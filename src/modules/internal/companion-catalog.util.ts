import { Category } from '@prisma/client';

export interface CategoryCatalogMeta {
  slug: Category;
  label: string;
  icon: string;
  defaultMultiplier: number;
  fallbackActivityId: string;
}

export const COMPANION_CATEGORY_CATALOG: Record<string, CategoryCatalogMeta> = {
  cafe_conversation: {
    slug: Category.cafe_conversation,
    label: 'Cafe & Conversation',
    icon: 'coffee-outline',
    defaultMultiplier: 1.0,
    fallbackActivityId: 'INT-3',
  },
  city_walk: {
    slug: Category.city_walk,
    label: 'City Walk & Sightseeing',
    icon: 'map-marker-path',
    defaultMultiplier: 1.2,
    fallbackActivityId: 'INT-7',
  },
  art_culture: {
    slug: Category.art_culture,
    label: 'Art & Culture',
    icon: 'palette',
    defaultMultiplier: 1.2,
    fallbackActivityId: 'INT-9',
  },
  food_experience: {
    slug: Category.food_experience,
    label: 'Food & Dining',
    icon: 'silverware-fork-knife',
    defaultMultiplier: 1.0,
    fallbackActivityId: 'INT-1',
  },
  shopping_assistance: {
    slug: Category.shopping_assistance,
    label: 'Shopping & Style',
    icon: 'shopping-outline',
    defaultMultiplier: 1.0,
    fallbackActivityId: 'shopping_assistance',
  },
  events: {
    slug: Category.events,
    label: 'Concerts & Events',
    icon: 'ticket-confirmation-outline',
    defaultMultiplier: 1.5,
    fallbackActivityId: 'INT-5',
  },
  business_networking: {
    slug: Category.business_networking,
    label: 'Business Networking',
    icon: 'briefcase-outline',
    defaultMultiplier: 1.2,
    fallbackActivityId: 'business_networking',
  },
  bookstore: {
    slug: Category.bookstore,
    label: 'Bookstores & Co-Study',
    icon: 'book-open-variant',
    defaultMultiplier: 1.0,
    fallbackActivityId: 'bookstore',
  },
  wellness_walk: {
    slug: Category.wellness_walk,
    label: 'Parks & Wellness Walk',
    icon: 'walk',
    defaultMultiplier: 1.0,
    fallbackActivityId: 'INT-6',
  },
  movies: {
    slug: Category.movies,
    label: 'Movies & Cinema',
    icon: 'popcorn',
    defaultMultiplier: 1.0,
    fallbackActivityId: 'INT-4',
  },
};

const WEEK_DAY_ORDER = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const JS_DAY_TO_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const VENUE_LABEL_MAP: Record<string, string> = {
  cafe: 'Cafes & Coffee Houses',
  restaurant: 'Restaurants & Dining',
  mall: 'Malls & Shopping Districts',
  gallery: 'Galleries & Museums',
  museum: 'Museums & Heritage Spaces',
  park: 'Public Parks',
  bookstore: 'Bookstores & Libraries',
  cinema: 'Cinemas & Theatres',
  coworking: 'Co-working & Lounges',
  event_venue: 'Public Event Venues',
};

export interface CompanionServiceRateItem {
  id: string;
  category: string;
  activityId: string;
  activity: string;
  name: string;
  icon: string;
  hourlyRate: number;
  multiplier: number;
  price: string;
  unit: 'hr';
  durationMinutes: number;
}

export function extractLocalizedText(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const rec = val as Record<string, unknown>;
    const preferred = rec.en ?? Object.values(rec).find((v) => typeof v === 'string');
    if (typeof preferred === 'string') return preferred.trim();
  }
  return '';
}

export function normalizeDateToYmd(raw?: string | Date | null, timeZone = 'Asia/Kolkata'): string | null {
  if (!raw) return null;
  if (raw instanceof Date) {
    if (!Number.isFinite(raw.getTime())) return null;
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(raw);
  }
  const str = String(raw).trim();
  if (!str) return null;
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(str);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  const parsed = Date.parse(str);
  if (!Number.isFinite(parsed)) return null;
  const dt = new Date(parsed);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(dt);
}

export function parseTimeLabelToMinutes(label?: string | null): number | null {
  if (!label) return null;
  const trimmed = String(label).trim();
  const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i.exec(trimmed);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const meridiem = match[3]?.toUpperCase();
  if (minute < 0 || minute > 59) return null;
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    if (meridiem === 'AM') hour = hour === 12 ? 0 : hour;
    else hour = hour === 12 ? 12 : hour + 12;
  } else if (hour < 0 || hour > 23) {
    return null;
  }
  return hour * 60 + minute;
}

export function formatMinutesToTimeLabel(totalMinutes: number): string {
  const normalized = Math.max(0, Math.min(23 * 60 + 59, totalMinutes));
  const hour24 = Math.floor(normalized / 60);
  const minute = normalized % 60;
  const suffix = hour24 >= 12 ? 'PM' : 'AM';
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${String(hour12).padStart(2, '0')}:${String(minute).padStart(2, '0')} ${suffix}`;
}

export function parseTimeRangeToMinutes(range?: string | null): { startMin: number; endMin: number } | null {
  if (!range) return null;
  const parts = String(range).split(/\s*(?:-|to|–|—)\s*/i);
  if (parts.length < 2) return null;
  const startMin = parseTimeLabelToMinutes(parts[0]);
  const endMin = parseTimeLabelToMinutes(parts[1]);
  if (startMin === null || endMin === null || endMin <= startMin) return null;
  return { startMin, endMin };
}

export function orderWeeklySchedules(weeklySchedules: any[] = []) {
  return [...weeklySchedules]
    .map((ws: any) => ({
      day: String(ws.day || '').trim(),
      active: Boolean(ws.active),
      times: String(ws.times || '').trim(),
    }))
    .filter((ws) => Boolean(ws.day))
    .sort((a, b) => {
      const ia = WEEK_DAY_ORDER.indexOf(a.day);
      const ib = WEEK_DAY_ORDER.indexOf(b.day);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
}

export function buildScheduleSummary(
  weeklySlots: Array<{ day: string; active: boolean; times: string }>,
  vacationMode?: { enabled?: boolean; awayFrom?: string | null; returnOn?: string | null } | null,
): string | null {
  if (vacationMode?.enabled) {
    if (vacationMode.returnOn) {
      return `On vacation until ${vacationMode.returnOn}`;
    }
    return 'Currently on vacation';
  }
  const active = weeklySlots.filter((w) => w.active && w.times);
  if (active.length === 0) return null;
  if (active.length <= 2) {
    return active.map((w) => `${w.day}: ${w.times}`).join(' • ');
  }
  const uniqueTimes = [...new Set(active.map((w) => w.times))];
  if (uniqueTimes.length === 1) {
    return `${active.map((w) => w.day).join(', ')} (${uniqueTimes[0]})`;
  }
  return `${active.length} active days / week (${active.map((w) => w.day).join(', ')})`;
}

export function buildCompanionServicesAndPricing(
  hourlyRate: number | null,
  categories: any[] = [],
  sessionDuration: number | null = 60,
  masterBundle?: any,
  resolveCategoryEnumFn?: (raw: string, interests?: any[], fallbackDefault?: boolean) => Category | null,
): CompanionServiceRateItem[] {
  if (hourlyRate === null || !Number.isFinite(hourlyRate) || hourlyRate <= 0) {
    return [];
  }
  const rawCats = Array.isArray(categories)
    ? categories
        .map((entry: any) => String(typeof entry === 'string' ? entry : entry?.category || '').trim())
        .filter(Boolean)
    : [];
  if (rawCats.length === 0) {
    return [];
  }

  const durationMinutes =
    sessionDuration && Number.isFinite(Number(sessionDuration)) && Number(sessionDuration) > 0
      ? Number(sessionDuration)
      : 60;
  const interests = Array.isArray(masterBundle?.interests) ? masterBundle.interests : [];
  const rows: CompanionServiceRateItem[] = [];
  const seenActivityIds = new Set<string>();

  for (const catKey of rawCats) {
    const meta = COMPANION_CATEGORY_CATALOG[catKey];
    const matchedInterests =
      interests.length > 0 && resolveCategoryEnumFn
        ? interests.filter((interest: any) => {
            if (interest?.active === false) return false;
            const name = extractLocalizedText(interest?.name);
            return name && resolveCategoryEnumFn(name, interests, false) === catKey;
          })
        : [];

    if (matchedInterests.length > 0) {
      for (const interest of matchedInterests) {
        const activityId = String(interest.id || '').trim();
        if (!activityId || seenActivityIds.has(activityId)) continue;
        seenActivityIds.add(activityId);
        const label = extractLocalizedText(interest.name) || meta?.label || catKey;
        const mult = Number(interest.multiplier ?? interest.basePriceMultiplier ?? meta?.defaultMultiplier ?? 1) || 1;
        const rateValue = Math.round(hourlyRate * mult);
        rows.push({
          id: activityId,
          category: catKey,
          activityId,
          activity: label,
          name: label,
          icon: String(interest.icon || meta?.icon || 'star-outline'),
          hourlyRate: rateValue,
          multiplier: mult,
          price: `₹${rateValue.toLocaleString('en-IN')}/hr`,
          unit: 'hr',
          durationMinutes,
        });
      }
      continue;
    }

    const fallbackId = meta?.fallbackActivityId || catKey;
    if (seenActivityIds.has(fallbackId)) continue;
    seenActivityIds.add(fallbackId);
    const mult = meta?.defaultMultiplier ?? 1;
    const rateValue = Math.round(hourlyRate * mult);
    const label =
      meta?.label ||
      catKey.replace(/[_-]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());

    rows.push({
      id: fallbackId,
      category: catKey,
      activityId: fallbackId,
      activity: label,
      name: label,
      icon: meta?.icon || 'star-outline',
      hourlyRate: rateValue,
      multiplier: mult,
      price: `₹${rateValue.toLocaleString('en-IN')}/hr`,
      unit: 'hr',
      durationMinutes,
    });
  }

  return rows;
}

export function buildPublicTravelPreference(companion: any): string | null {
  const areaNames = Array.isArray(companion.serviceAreas)
    ? [...new Set(companion.serviceAreas.map((sa: any) => String(sa?.area || '').trim()).filter(Boolean))]
    : [];
  const radius = Number(companion.travelRadius);
  if (companion.willingToTravel === true) {
    const radiusText = Number.isFinite(radius) && radius > 0 ? `Travels up to ${radius} km` : 'Willing to travel';
    if (areaNames.length > 0) {
      const preview = areaNames.slice(0, 3).join(', ');
      return areaNames.length > 3 ? `${radiusText} • ${preview} +${areaNames.length - 3} more` : `${radiusText} • ${preview}`;
    }
    return radiusText;
  }
  if (companion.willingToTravel === false) {
    return areaNames.length > 0
      ? `Meetups in ${areaNames.slice(0, 3).join(', ')} only`
      : 'Prefers nearby public venues only';
  }
  return areaNames.length > 0 ? `Preferred areas: ${areaNames.slice(0, 4).join(', ')}` : null;
}

export function buildPublicBookingRules(companion: any): string[] {
  const rules: string[] = [];
  if (companion.boundariesAccepted === true) {
    rules.push('Public venues only — no private residences');
  }
  if (Number.isFinite(Number(companion.sessionDuration)) && Number(companion.sessionDuration) > 0) {
    rules.push(`Standard session length: ${Number(companion.sessionDuration)} minutes`);
  }
  const venuePrefs = Array.isArray(companion.venuePreferences) && companion.venuePreferences.length > 0
    ? companion.venuePreferences
    : Array.isArray(companion.workPreferences?.venuePreferences)
      ? companion.workPreferences.venuePreferences
      : [];
  const cleanVenuePrefs = venuePrefs
    .map((v: any) => {
      const key = String(v || '').trim().toLowerCase();
      return VENUE_LABEL_MAP[key] || (key ? key.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : '');
    })
    .filter(Boolean);
  if (cleanVenuePrefs.length > 0) {
    rules.push(`Preferred meeting spots: ${cleanVenuePrefs.slice(0, 3).join(', ')}`);
  }
  const commStyle = String(companion.commActivityPrefs?.commStyle || '').trim();
  const activityPace = String(companion.commActivityPrefs?.activityPace || '').trim();
  if (commStyle || activityPace) {
    const parts = [
      commStyle ? `Style: ${commStyle.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}` : '',
      activityPace ? `Pace: ${activityPace.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}` : '',
    ].filter(Boolean);
    if (parts.length > 0) {
      rules.push(parts.join(' • '));
    }
  }
  return rules;
}

export function getDayShortInTimeZone(ymd: string, timeZone = 'Asia/Kolkata'): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(dt);
  return weekday.slice(0, 3);
}

export function addDaysYmd(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta, 12, 0, 0));
  return dt.toISOString().slice(0, 10);
}

export function buildIstInstant(ymd: string, minutesFromMidnight: number, timeZone = 'Asia/Kolkata'): Date {
  const hour = Math.floor(minutesFromMidnight / 60);
  const minute = minutesFromMidnight % 60;
  // Convert yyyy-mm-dd HH:MM in IST (+05:30) cleanly without relying on host TZ
  if (timeZone === 'Asia/Kolkata' || timeZone === 'Asia/Calcutta') {
    const [y, m, d] = ymd.split('-').map(Number);
    const utcMs = Date.UTC(y, m - 1, d, hour, minute, 0) - 330 * 60 * 1000;
    return new Date(utcMs);
  }
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, hour, minute, 0) - 330 * 60 * 1000);
}

export { WEEK_DAY_ORDER, JS_DAY_TO_SHORT };
