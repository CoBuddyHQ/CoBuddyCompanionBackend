export interface RoutePoint {
  latitude: number;
  longitude: number;
}

export function isValidLatLng(lat: unknown, lng: unknown): lat is number {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

export function isValidNonZeroLatLng(lat: unknown, lng: unknown): lat is number {
  return isValidLatLng(lat, lng) && !(lat === 0 && lng === 0);
}

/**
 * Unrounded great-circle distance in kilometers (use internally for strict
 * radius eligibility checks and sorting before rounding for public display).
 */
export function calculateExactHaversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export function calculateHaversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  return Number(calculateExactHaversineKm(lat1, lng1, lat2, lng2).toFixed(2));
}

export interface GeoPresenceEntry {
  companionId: string;
  lat: number;
  lng: number;
  updatedAtMs: number;
  accuracyMeters?: number;
}

/**
 * Backend-side spatial candidate index seam.
 * Drop-in ready for an H3 implementation once `h3-js` is approved & installed;
 * callers MUST always verify final unrounded Haversine distance after candidate lookup.
 */
export interface GeoCandidateIndex {
  readonly backend: 'h3' | 'lat_lng_cell';
  indexPresence(entry: GeoPresenceEntry): void;
  removePresence(companionId: string): void;
  queryCandidateIds(centerLat: number, centerLng: number, radiusKm: number, nowMs?: number): string[];
}

/**
 * Pure-TS conservative geographic grid-cell index (no external deps, zero paid calls).
 * Uses ~1.1 km cells (0.01 deg lat; longitude step scaled by cos(lat)) and inspects all
 * surrounding cells covering `radiusKm` so boundary users are never missed.
 */
export class LatLngCellIndex implements GeoCandidateIndex {
  readonly backend = 'lat_lng_cell' as const;
  private readonly cellLatDeg: number;
  private readonly ttlMs: number;
  private readonly cells = new Map<string, Set<string>>();
  private readonly entries = new Map<string, { cellKey: string; updatedAtMs: number }>();

  constructor(options?: { cellLatDeg?: number; ttlMs?: number }) {
    this.cellLatDeg = Math.max(0.002, Math.min(options?.cellLatDeg ?? 0.01, 0.25));
    this.ttlMs = Math.max(60_000, options?.ttlMs ?? 30 * 60_000);
  }

  private lngDegAt(lat: number): number {
    const cosLat = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
    return this.cellLatDeg / cosLat;
  }

  private toCell(lat: number, lng: number, lngDeg: number): [number, number] {
    return [Math.floor(lat / this.cellLatDeg), Math.floor(lng / lngDeg)];
  }

  private key(latIdx: number, lngIdx: number): string {
    return `${latIdx}:${lngIdx}`;
  }

  indexPresence(entry: GeoPresenceEntry): void {
    if (!isValidNonZeroLatLng(entry.lat, entry.lng)) {
      this.removePresence(entry.companionId);
      return;
    }
    this.removePresence(entry.companionId);
    const lngDeg = this.lngDegAt(entry.lat);
    const [li, gi] = this.toCell(entry.lat, entry.lng, lngDeg);
    const cellKey = this.key(li, gi);
    let bucket = this.cells.get(cellKey);
    if (!bucket) {
      bucket = new Set<string>();
      this.cells.set(cellKey, bucket);
    }
    bucket.add(entry.companionId);
    this.entries.set(entry.companionId, { cellKey, updatedAtMs: entry.updatedAtMs });
  }

  removePresence(companionId: string): void {
    const prev = this.entries.get(companionId);
    if (!prev) return;
    const bucket = this.cells.get(prev.cellKey);
    if (bucket) {
      bucket.delete(companionId);
      if (bucket.size === 0) this.cells.delete(prev.cellKey);
    }
    this.entries.delete(companionId);
  }

  queryCandidateIds(centerLat: number, centerLng: number, radiusKm: number, nowMs = Date.now()): string[] {
    if (!isValidNonZeroLatLng(centerLat, centerLng) || !Number.isFinite(radiusKm) || radiusKm <= 0) {
      return [];
    }
    const kmPerLatDeg = 111.32;
    const lngDeg = this.lngDegAt(centerLat);
    // Conservative ring padding (+1 cell) ensures points near edges are always included.
    const latRadiusCells = Math.ceil(radiusKm / (this.cellLatDeg * kmPerLatDeg)) + 1;
    const cosLat = Math.max(0.2, Math.cos((centerLat * Math.PI) / 180));
    const lngRadiusCells = Math.ceil(radiusKm / (lngDeg * kmPerLatDeg * cosLat)) + 1;
    const [cLat, cLng] = this.toCell(centerLat, centerLng, lngDeg);

    const out = new Set<string>();
    for (let dl = -latRadiusCells; dl <= latRadiusCells; dl += 1) {
      for (let dg = -lngRadiusCells; dg <= lngRadiusCells; dg += 1) {
        const bucket = this.cells.get(this.key(cLat + dl, cLng + dg));
        if (!bucket) continue;
        for (const id of bucket) {
          const meta = this.entries.get(id);
          if (!meta || nowMs - meta.updatedAtMs >= this.ttlMs) {
            this.removePresence(id);
            continue;
          }
          out.add(id);
        }
      }
    }
    return [...out];
  }
}

export function formatDistanceText(distanceMeters: number): string {
  if (!Number.isFinite(distanceMeters) || distanceMeters < 0) return '';
  return distanceMeters >= 1000 ? `${(distanceMeters / 1000).toFixed(1)} km` : `${Math.round(distanceMeters)} m`;
}

export function decodePolyline(encoded: string): RoutePoint[] {
  if (!encoded || typeof encoded !== 'string') return [];
  const points: RoutePoint[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let b: number;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    const dlat = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lat += dlat;

    result = 0;
    shift = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    const dlng = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lng += dlng;

    points.push({ latitude: Number((lat / 1e5).toFixed(6)), longitude: Number((lng / 1e5).toFixed(6)) });
  }
  return points;
}

export function buildExternalDirectionsUrl(
  destLat: number,
  destLng: number,
  travelMode: 'driving' | 'walking' | 'transit' = 'driving',
  originLat?: number,
  originLng?: number,
): string {
  const params = new URLSearchParams({
    api: '1',
    destination: `${destLat},${destLng}`,
    travelmode: travelMode,
  });
  if (isValidLatLng(originLat, originLng)) {
    params.set('origin', `${originLat},${originLng}`);
  }
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

/**
 * Honest straight-line fallback when Google Routes API is disabled, quota-exhausted, or unavailable.
 * Never fabricates driving distance or ETA.
 */
export function buildStraightLineRouteFallback(input: {
  originLat: number;
  originLng: number;
  destLat: number;
  destLng: number;
  travelMode: 'DRIVE' | 'WALK' | 'TRANSIT';
  externalDirectionsUrl: string;
  reason: string;
  quotaExhausted?: boolean;
}) {
  const straightLineKm = calculateHaversineKm(input.originLat, input.originLng, input.destLat, input.destLng);
  const straightLineMeters = Math.round(straightLineKm * 1000);
  return {
    found: false,
    fallbackUsed: true,
    distanceSource: 'haversine_straight_line' as const,
    drivingEtaAvailable: false,
    distanceMeters: null,
    distanceText: null,
    straightLineDistanceMeters: straightLineMeters,
    straightLineDistanceText: `~${formatDistanceText(straightLineMeters)} straight-line`,
    durationSeconds: null,
    durationText: null,
    encodedPolyline: null,
    points: [],
    travelMode: input.travelMode,
    externalDirectionsUrl: input.externalDirectionsUrl,
    provider: 'haversine_fallback',
    quotaExhausted: Boolean(input.quotaExhausted),
    reason: input.reason,
    isDemo: false,
    cached: false,
  };
}
