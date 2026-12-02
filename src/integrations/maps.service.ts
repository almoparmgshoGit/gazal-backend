import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { IntegrationsService, mapsMissing, type IntegrationsConfig } from './integrations.service.js';

/*
 * Place search and reverse geocoding through the provider the owner chose
 * (Google Maps Platform or Mapbox). Calls go from the server, so the secret
 * server keys never reach a client. Fixed provider hosts only (no
 * user-supplied URLs: no SSRF), redirects refused, 5 s timeout, results kept
 * inside Saudi Arabia, and a small cache to cut cost and abuse.
 * Ported from the Loqmah backend.
 */

export type Place = { id: string; name: string; address: string; lat: number; lng: number };

const TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX = 1000;

export const inSaudi = (lat: number, lng: number) => lat > 16 && lat < 33 && lng > 34 && lng < 56;

/** A provider failure as a fixed code: the provider's raw message is never returned. */
export class ProviderError extends Error {
  constructor(readonly code: 'REQUEST_DENIED' | 'invalid_token' | 'api_not_enabled' | 'quota' | 'network' | 'bad_response') {
    super(code);
  }
}

@Injectable()
export class MapsService {
  private readonly logger = new Logger(MapsService.name);
  private readonly cache = new Map<string, { at: number; value: unknown }>();

  constructor(private readonly integrations: IntegrationsService) {}

  async search(q: string, near?: { lat: number; lng: number }): Promise<Place[]> {
    const c = await this.activeOrThrow();
    const key = `s:${c.mapsProvider}:${q.toLowerCase()}:${near ? `${near.lat.toFixed(2)},${near.lng.toFixed(2)}` : ''}`;
    return this.cached(key, async () => {
      try {
        const found =
          c.mapsProvider === 'google'
            ? await this.googleSearch(c.mapsSecrets.googleServerKey!, q, near)
            : await this.mapboxSearch(this.mapboxToken(c), q, near);
        return found.filter((p) => inSaudi(p.lat, p.lng)).slice(0, 8);
      } catch (e) {
        this.logger.warn(`search failed: ${(e as Error).message}`);
        throw new HttpException({ message: 'Maps search is unavailable', code: 'maps_unavailable' }, HttpStatus.SERVICE_UNAVAILABLE);
      }
    });
  }

  /** An address for coordinates, or null (the app then falls back to on-device geocoding). */
  async reverse(lat: number, lng: number): Promise<{ address: string } | null> {
    const c = await this.integrations.config();
    if (c.mapsProvider === 'none' || mapsMissing(c.mapsProvider, c.mapsPublic, c.mapsSecrets).length) return null;
    const key = `r:${c.mapsProvider}:${lat.toFixed(5)},${lng.toFixed(5)}`;
    try {
      return await this.cached(key, async () => {
        const address =
          c.mapsProvider === 'google'
            ? await this.googleReverse(c.mapsSecrets.googleServerKey!, lat, lng)
            : await this.mapboxReverse(this.mapboxToken(c), lat, lng);
        return address ? { address } : null;
      });
    } catch (e) {
      this.logger.warn(`reverse failed: ${(e as Error).message}`);
      return null;
    }
  }

  /** Checks the stored keys of a provider against the real API (dashboard "test" button). */
  async test(provider: 'google' | 'mapbox') {
    const c = await this.integrations.config();
    const checks: { name: string; ok: boolean; error?: string }[] = [];
    const run = async (name: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
        checks.push({ name, ok: true });
      } catch (e) {
        checks.push({ name, ok: false, error: e instanceof ProviderError ? e.code : 'network' });
      }
    };
    if (provider === 'google') {
      checks.push({ name: 'browser_key', ok: !!c.mapsPublic.google?.browserKey, ...(!c.mapsPublic.google?.browserKey && { error: 'missing' }) });
      const k = c.mapsSecrets.googleServerKey;
      if (!k) checks.push({ name: 'server_geocode', ok: false, error: c.secretsUnreadable ? 'secrets_unreadable' : 'missing' });
      else {
        await run('server_geocode', () => this.googleReverse(k, 24.7136, 46.6753));
        await run('server_places', () => this.googleSearch(k, 'الرياض'));
      }
    } else {
      const t = c.mapsPublic.mapbox?.publicToken;
      checks.push({ name: 'public_token', ok: !!t, ...(!t && { error: 'missing' }) });
      if (t) await run('server_geocode', () => this.mapboxSearch(this.mapboxToken(c), 'الرياض'));
    }
    return { ok: checks.every((x) => x.ok), checks };
  }

  // ───────── Google ─────────

  private async googleSearch(key: string, q: string, near?: { lat: number; lng: number }): Promise<Place[]> {
    const res = await this.call('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location',
      },
      body: JSON.stringify({
        textQuery: q,
        languageCode: 'ar',
        regionCode: 'SA',
        maxResultCount: 8,
        ...(near && { locationBias: { circle: { center: { latitude: near.lat, longitude: near.lng }, radius: 50_000 } } }),
      }),
    });
    const data = (await res.json().catch(() => null)) as {
      places?: { id: string; displayName?: { text?: string }; formattedAddress?: string; location?: { latitude: number; longitude: number } }[];
      error?: { status?: string; details?: { reason?: string }[] };
    } | null;
    if (!res.ok) throw googleError(res.status, data?.error?.status, data?.error?.details?.map((d) => d.reason).join(','));
    return (data?.places ?? [])
      .filter((p) => p.location)
      .map((p) => ({
        id: p.id,
        name: p.displayName?.text ?? '',
        address: p.formattedAddress ?? '',
        lat: p.location!.latitude,
        lng: p.location!.longitude,
      }));
  }

  private async googleReverse(key: string, lat: number, lng: number): Promise<string | null> {
    const u = new URL('https://maps.googleapis.com/maps/api/geocode/json');
    u.searchParams.set('latlng', `${lat},${lng}`);
    u.searchParams.set('language', 'ar');
    u.searchParams.set('key', key);
    const res = await this.call(u.toString());
    const data = (await res.json().catch(() => null)) as { status?: string; error_message?: string; results?: { formatted_address: string }[] } | null;
    if (!data) throw new ProviderError('bad_response');
    if (data.status === 'ZERO_RESULTS') return null;
    if (data.status !== 'OK') throw googleError(res.status, data.status, data.error_message);
    return data.results?.[0]?.formatted_address ?? null;
  }

  // ───────── Mapbox (Geocoding v6) ─────────

  private mapboxToken(c: IntegrationsConfig) {
    return c.mapsSecrets.mapboxServerToken || c.mapsPublic.mapbox!.publicToken!;
  }

  private async mapboxSearch(token: string, q: string, near?: { lat: number; lng: number }): Promise<Place[]> {
    const u = new URL('https://api.mapbox.com/search/geocode/v6/forward');
    u.searchParams.set('q', q);
    u.searchParams.set('country', 'sa');
    u.searchParams.set('language', 'ar');
    u.searchParams.set('limit', '8');
    if (near) u.searchParams.set('proximity', `${near.lng},${near.lat}`);
    u.searchParams.set('access_token', token);
    const data = await this.mapboxJson(u);
    return (data.features ?? [])
      .map((f) => ({
        id: f.properties?.mapbox_id ?? f.id ?? '',
        name: f.properties?.name ?? '',
        address: f.properties?.full_address ?? f.properties?.place_formatted ?? '',
        lat: f.properties?.coordinates?.latitude ?? f.geometry?.coordinates?.[1] ?? 0,
        lng: f.properties?.coordinates?.longitude ?? f.geometry?.coordinates?.[0] ?? 0,
      }))
      .filter((p) => p.lat && p.lng);
  }

  private async mapboxReverse(token: string, lat: number, lng: number): Promise<string | null> {
    const u = new URL('https://api.mapbox.com/search/geocode/v6/reverse');
    u.searchParams.set('latitude', String(lat));
    u.searchParams.set('longitude', String(lng));
    u.searchParams.set('language', 'ar');
    u.searchParams.set('limit', '1');
    u.searchParams.set('access_token', token);
    const p = (await this.mapboxJson(u)).features?.[0]?.properties;
    return p?.full_address ?? p?.place_formatted ?? p?.name ?? null;
  }

  private async mapboxJson(u: URL) {
    const res = await this.call(u.toString());
    if (res.status === 401) throw new ProviderError('invalid_token');
    if (res.status === 403) throw new ProviderError('REQUEST_DENIED');
    if (res.status === 429) throw new ProviderError('quota');
    if (!res.ok) throw new ProviderError('bad_response');
    return (await res.json()) as {
      features?: {
        id?: string;
        geometry?: { coordinates?: [number, number] };
        properties?: {
          mapbox_id?: string;
          name?: string;
          full_address?: string;
          place_formatted?: string;
          coordinates?: { latitude: number; longitude: number };
        };
      }[];
    };
  }

  // ───────── helpers ─────────

  private async activeOrThrow() {
    const c = await this.integrations.config();
    if (c.mapsProvider === 'none' || mapsMissing(c.mapsProvider, c.mapsPublic, c.mapsSecrets).length) {
      throw new HttpException({ message: 'Maps search is unavailable', code: 'maps_unavailable' }, HttpStatus.SERVICE_UNAVAILABLE);
    }
    return c;
  }

  private async call(url: string, init: RequestInit = {}) {
    try {
      return await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new ProviderError('network');
    }
  }

  private async cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value as T;
    const value = await fn();
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key, { at: Date.now(), value });
    return value;
  }

  clearCache() {
    this.cache.clear();
  }
}

function googleError(http: number, status?: string, detail?: string): ProviderError {
  const d = `${status ?? ''} ${detail ?? ''}`;
  if (/SERVICE_DISABLED|not enabled|not activated|API_KEY_SERVICE_BLOCKED/i.test(d)) return new ProviderError('api_not_enabled');
  if (status === 'OVER_QUERY_LIMIT' || status === 'RESOURCE_EXHAUSTED' || http === 429) return new ProviderError('quota');
  if (status === 'REQUEST_DENIED' || status === 'PERMISSION_DENIED' || (status === 'INVALID_ARGUMENT' && /key/i.test(d)) || http === 403) {
    return new ProviderError('REQUEST_DENIED');
  }
  return new ProviderError('bad_response');
}
