import { BadRequestException, Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { eq } from 'drizzle-orm';
import type { Subscription } from 'rxjs';
import { FIELD_CIPHER, type FieldCipher } from '../common/crypto.util.js';
import type { Database } from '../db/database.js';
import {
  integrationSettings,
  type GoogleAuthSettings,
  type MapsPublicSettings,
  type MapsSecretSettings,
} from '../db/schema.js';
import { RealtimeBus } from '../realtime/realtime.bus.js';
import type { IntegrationsPatch } from './integrations.schemas.js';

export type MapsProvider = 'none' | 'google' | 'mapbox';
export const DEFAULT_MAPBOX_STYLE = 'mapbox://styles/mapbox/streets-v12';

export interface IntegrationsConfig {
  googleAuth: GoogleAuthSettings;
  mapsProvider: MapsProvider;
  mapsPublic: MapsPublicSettings;
  mapsSecrets: MapsSecretSettings;
  /** The stored secrets could not be decrypted (DATA_ENCRYPTION_KEY changed): they must be entered again. */
  secretsUnreadable: boolean;
  updatedAt: Date;
}

const SECRETS_AAD = 'integration_settings.maps_secrets';
const CACHE_MS = 30_000;

/** Fields a provider needs before it can be switched on. */
export function mapsMissing(provider: MapsProvider, pub: MapsPublicSettings, secrets: MapsSecretSettings): string[] {
  if (provider === 'google') {
    return [!pub.google?.browserKey && 'maps.google.browserKey', !secrets.googleServerKey && 'maps.google.serverKey'].filter(
      (x): x is string => !!x,
    );
  }
  if (provider === 'mapbox') return pub.mapbox?.publicToken ? [] : ['maps.mapbox.publicToken'];
  return [];
}

export const googleAuthReady = (g: GoogleAuthSettings) => !!g.enabled && !!g.webClientId;
export const googleAudiences = (g: GoogleAuthSettings) =>
  [g.webClientId, g.androidClientId, g.iosClientId].filter((x): x is string => !!x);

const hint = (s?: string) => (s ? `…${s.slice(-4)}` : null);

/** Keys for Google sign-in and maps, managed by the owner from the dashboard. */
@Injectable()
export class IntegrationsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IntegrationsService.name);
  private cache?: { at: number; value: IntegrationsConfig };
  private sub: Subscription | null = null;

  constructor(
    @InjectDrizzle() private readonly db: Database,
    @Inject(FIELD_CIPHER) private readonly cipher: FieldCipher,
    private readonly realtime: RealtimeBus,
  ) {}

  /** A change saved on any instance clears this one's cache too. */
  onModuleInit() {
    this.sub = this.realtime.events$.subscribe((e) => {
      if (e.t === 'config.changed') this.cache = undefined;
    });
  }

  onModuleDestroy() {
    this.sub?.unsubscribe();
  }

  async config(): Promise<IntegrationsConfig> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.value;
    await this.db.insert(integrationSettings).values({ id: 1 }).onConflictDoNothing();
    const [row] = await this.db.select().from(integrationSettings).where(eq(integrationSettings.id, 1)).limit(1);
    let mapsSecrets: MapsSecretSettings = {};
    let secretsUnreadable = false;
    if (row.mapsSecretsEnc) {
      try {
        mapsSecrets = JSON.parse(this.cipher.decrypt(row.mapsSecretsEnc, SECRETS_AAD)) as MapsSecretSettings;
      } catch {
        secretsUnreadable = true;
        this.logger.error('integration secrets could not be decrypted (DATA_ENCRYPTION_KEY changed?)');
      }
    }
    const value: IntegrationsConfig = {
      googleAuth: row.googleAuth,
      mapsProvider: row.mapsProvider,
      mapsPublic: row.mapsPublic,
      mapsSecrets,
      secretsUnreadable,
      updatedAt: row.updatedAt,
    };
    this.cache = { at: Date.now(), value };
    return value;
  }

  /** What the app, guests and the dashboard may read. Never contains server secrets. */
  async publicConfig() {
    const c = await this.config();
    const mapsReady = mapsMissing(c.mapsProvider, c.mapsPublic, c.mapsSecrets).length === 0;
    const provider: MapsProvider = mapsReady ? c.mapsProvider : 'none';
    return {
      googleAuth: googleAuthReady(c.googleAuth)
        ? { enabled: true, webClientId: c.googleAuth.webClientId!, iosClientId: c.googleAuth.iosClientId ?? null }
        : { enabled: false },
      maps: {
        provider,
        ...(provider === 'google' && {
          google: { browserKey: c.mapsPublic.google!.browserKey!, mapId: c.mapsPublic.google?.mapId ?? null },
        }),
        ...(provider === 'mapbox' && {
          mapbox: { publicToken: c.mapsPublic.mapbox!.publicToken!, styleUrl: c.mapsPublic.mapbox?.styleUrl || DEFAULT_MAPBOX_STYLE },
        }),
        search: provider !== 'none',
      },
    };
  }

  /** The dashboard's view: public values in full, secrets only as "set" + last 4 characters. */
  async adminView() {
    const c = await this.config();
    const g = c.mapsPublic.google ?? {};
    const m = c.mapsPublic.mapbox ?? {};
    return {
      googleAuth: {
        enabled: !!c.googleAuth.enabled,
        webClientId: c.googleAuth.webClientId ?? null,
        androidClientId: c.googleAuth.androidClientId ?? null,
        iosClientId: c.googleAuth.iosClientId ?? null,
        ready: googleAuthReady({ ...c.googleAuth, enabled: true }),
      },
      maps: {
        provider: c.mapsProvider,
        google: {
          browserKey: g.browserKey ?? null,
          androidKey: g.androidKey ?? null,
          iosKey: g.iosKey ?? null,
          mapId: g.mapId ?? null,
          serverKeySet: !!c.mapsSecrets.googleServerKey,
          serverKeyHint: hint(c.mapsSecrets.googleServerKey),
          missing: mapsMissing('google', c.mapsPublic, c.mapsSecrets),
        },
        mapbox: {
          publicToken: m.publicToken ?? null,
          styleUrl: m.styleUrl ?? null,
          serverTokenSet: !!c.mapsSecrets.mapboxServerToken,
          serverTokenHint: hint(c.mapsSecrets.mapboxServerToken),
          missing: mapsMissing('mapbox', c.mapsPublic, c.mapsSecrets),
        },
      },
      secretsUnreadable: c.secretsUnreadable,
      updatedAt: c.updatedAt,
    };
  }

  async update(patch: IntegrationsPatch) {
    const c = await this.config();
    const googleAuth: GoogleAuthSettings = { ...c.googleAuth };
    if (patch.googleAuth) {
      const { enabled, ...ids } = patch.googleAuth;
      if (enabled !== undefined) googleAuth.enabled = enabled;
      for (const [k, v] of Object.entries(ids)) {
        if (v === undefined) continue;
        if (v === null) delete googleAuth[k as keyof typeof ids];
        else googleAuth[k as keyof typeof ids] = v;
      }
    }
    if (googleAuth.enabled && !googleAuth.webClientId) {
      throw new BadRequestException({ message: 'Google sign-in needs the Web client ID', code: 'google_incomplete', fields: ['googleAuth.webClientId'] });
    }

    const pub: MapsPublicSettings = { google: { ...c.mapsPublic.google }, mapbox: { ...c.mapsPublic.mapbox } };
    const secrets: MapsSecretSettings = c.secretsUnreadable ? {} : { ...c.mapsSecrets };
    let provider = c.mapsProvider;
    if (patch.maps) {
      const { provider: nextProvider, google, mapbox } = patch.maps;
      if (google) {
        const { serverKey, ...rest } = google;
        applyPublic(pub.google!, rest);
        if (serverKey !== undefined) setSecret(secrets, 'googleServerKey', serverKey);
      }
      if (mapbox) {
        const { serverToken, ...rest } = mapbox;
        applyPublic(pub.mapbox!, rest);
        if (serverToken !== undefined) setSecret(secrets, 'mapboxServerToken', serverToken);
      }
      if (nextProvider) provider = nextProvider;
    }
    const missing = mapsMissing(provider, pub, secrets);
    if (missing.length) {
      throw new BadRequestException({ message: 'The selected maps provider is missing required keys', code: 'maps_incomplete', fields: missing });
    }

    const cleanSecrets = Object.fromEntries(Object.entries(secrets).filter(([, v]) => !!v));
    await this.db
      .update(integrationSettings)
      .set({
        googleAuth,
        mapsProvider: provider,
        mapsPublic: pub,
        mapsSecretsEnc: Object.keys(cleanSecrets).length ? this.cipher.encrypt(JSON.stringify(cleanSecrets), SECRETS_AAD) : null,
      })
      .where(eq(integrationSettings.id, 1));
    this.cache = undefined;
    await this.realtime.publish({ t: 'config.changed' }); // apps refetch GET /config/public
    return this.adminView();
  }
}

function applyPublic(target: Record<string, string | undefined>, patch: Record<string, string | null | undefined>) {
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) delete target[k];
    else target[k] = v;
  }
}

function setSecret(secrets: MapsSecretSettings, key: keyof MapsSecretSettings, value: string | null) {
  if (value === null) delete secrets[key];
  else secrets[key] = value;
}
