import { z } from 'zod';

/**
 * Key formats are checked before saving: a typo is caught in the dashboard,
 * and nothing that isn't shaped like a key (scripts, URLs) is stored.
 * Public fields: string = set, null or "" = clear. Secrets: string = set,
 * null = clear, absent = keep the stored one.
 */
const clearable = <T extends z.ZodTypeAny>(schema: T) =>
  z.union([z.literal('').transform(() => null), z.null(), schema]).optional();

export const googleClientId = z
  .string()
  .trim()
  .regex(/^\d{6,30}-[a-z0-9]{10,64}\.apps\.googleusercontent\.com$/, 'not a Google OAuth client id');
const googleApiKey = z
  .string()
  .trim()
  .regex(/^AIza[0-9A-Za-z_-]{35}$/, 'not a Google API key');
const googleMapId = z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/, 'not a Map ID');
const mapboxPublicToken = z.string().trim().regex(/^pk\.[A-Za-z0-9._-]{20,400}$/, 'must be a public token (pk.…)');
const mapboxServerToken = z.string().trim().regex(/^(sk|pk)\.[A-Za-z0-9._-]{20,400}$/, 'must be a Mapbox token (sk.… or pk.…)');
const mapboxStyle = z.string().trim().regex(/^mapbox:\/\/styles\/[\w.-]{1,64}\/[\w.-]{1,64}$/, 'must look like mapbox://styles/<user>/<style>');

export const integrationsPatchSchema = z
  .strictObject({
    googleAuth: z
      .strictObject({
        enabled: z.boolean().optional(),
        webClientId: clearable(googleClientId),
        androidClientId: clearable(googleClientId),
        iosClientId: clearable(googleClientId),
      })
      .optional(),
    maps: z
      .strictObject({
        provider: z.enum(['none', 'google', 'mapbox']).optional(),
        google: z
          .strictObject({
            browserKey: clearable(googleApiKey),
            androidKey: clearable(googleApiKey),
            iosKey: clearable(googleApiKey),
            mapId: clearable(googleMapId),
            serverKey: z.union([z.null(), googleApiKey]).optional(),
          })
          .optional(),
        mapbox: z
          .strictObject({
            publicToken: clearable(mapboxPublicToken),
            styleUrl: clearable(mapboxStyle),
            serverToken: z.union([z.null(), mapboxServerToken]).optional(),
          })
          .optional(),
      })
      .optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type IntegrationsPatch = z.infer<typeof integrationsPatchSchema>;

export const mapsTestSchema = z.strictObject({ provider: z.enum(['google', 'mapbox']) });

export const mapsSearchQuery = z.strictObject({
  q: z.string().trim().min(2).max(100),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lng: z.coerce.number().min(-180).max(180).optional(),
});
export const mapsReverseQuery = z.strictObject({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
});
