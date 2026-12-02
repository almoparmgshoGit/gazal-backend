import { Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { JwksClient, JwtVerifier } from '@nestjs/authentication';
import { googleAudiences, googleAuthReady, IntegrationsService } from './integrations.service.js';

export interface GoogleIdentity {
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
}

/**
 * Verifies Google ID tokens sent by the app (native Google Sign-In):
 * RS256 signature against Google's published keys (JWKS, cached), issuer
 * accounts.google.com, audience = one of OUR client ids from the dashboard
 * (a token minted for another app is refused: token substitution), expiry
 * with 30 s clock leeway, and at most 10 minutes old.
 */
@Injectable()
export class GoogleIdentityService {
  private readonly jwks = new JwksClient('https://www.googleapis.com/oauth2/v3/certs', { cacheTtl: '1h', cooldown: '30s', timeout: '5s' });
  private verifier?: { audiences: string; verifier: JwtVerifier };

  constructor(private readonly integrations: IntegrationsService) {}

  async verify(idToken: string): Promise<GoogleIdentity> {
    const { googleAuth } = await this.integrations.config();
    if (!googleAuthReady(googleAuth)) throw new ServiceUnavailableException({ message: 'Google sign-in is not enabled', code: 'google_disabled' });

    const audiences = googleAudiences(googleAuth);
    const key = audiences.join(',');
    if (this.verifier?.audiences !== key) {
      this.verifier = {
        audiences: key,
        verifier: new JwtVerifier({
          jwks: this.jwks,
          algorithms: ['RS256'],
          issuer: ['https://accounts.google.com', 'accounts.google.com'],
          audience: audiences,
          clockTolerance: '30s',
          maxAge: '10m',
          required: ['exp', 'iat', 'sub'],
        }),
      };
    }

    let claims: Record<string, unknown>;
    try {
      claims = await this.verifier.verifier.verify(idToken);
    } catch {
      throw new UnauthorizedException('Invalid Google sign-in');
    }
    const subject = typeof claims.sub === 'string' && /^\d{1,64}$/.test(claims.sub) ? claims.sub : null;
    if (!subject) throw new UnauthorizedException('Invalid Google sign-in');
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase().slice(0, 254) : null;
    const name = typeof claims.name === 'string' ? claims.name.slice(0, 120) : null;
    return { subject, email, emailVerified: claims.email_verified === true, name };
  }
}
