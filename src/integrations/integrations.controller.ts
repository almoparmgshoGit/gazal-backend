import { Body, Controller, Get, HttpCode, Ip, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import type { AuthUser } from '../auth/auth-user.js';
import { Requires, RolesPolicy } from '../auth/roles.policy.js';
import { AuditService } from '../platform/audit.service.js';
import {
  integrationsPatchSchema,
  mapsReverseQuery,
  mapsSearchQuery,
  mapsTestSchema,
  type IntegrationsPatch,
} from './integrations.schemas.js';
import { IntegrationsService } from './integrations.service.js';
import { MapsService } from './maps.service.js';

@Controller()
export class IntegrationsController {
  constructor(
    private readonly integrations: IntegrationsService,
    private readonly maps: MapsService,
    private readonly audit: AuditService,
  ) {}

  /** Runtime configuration for the app and the dashboard: Google client ids, maps provider and public keys. */
  @Public()
  @Get('config/public')
  publicConfig() {
    return this.integrations.publicConfig();
  }

  @Public()
  @Get('maps/search')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  search(@Query({ schema: mapsSearchQuery }) q: z.infer<typeof mapsSearchQuery>) {
    const near = q.lat !== undefined && q.lng !== undefined ? { lat: q.lat, lng: q.lng } : undefined;
    return this.maps.search(q.q, near);
  }

  @Public()
  @Get('maps/reverse')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  reverse(@Query({ schema: mapsReverseQuery }) q: z.infer<typeof mapsReverseQuery>) {
    return this.maps.reverse(q.lat, q.lng);
  }

  @Get('admin/integrations')
  @Can(RolesPolicy, 'admin')
  @Requires('settings.view')
  adminView() {
    return this.integrations.adminView();
  }

  @Patch('admin/integrations')
  @Can(RolesPolicy, 'admin')
  @Requires('integrations.manage')
  async update(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: integrationsPatchSchema }) body: IntegrationsPatch) {
    const view = await this.integrations.update(body);
    this.maps.clearCache();
    // Which fields changed, never their values.
    await this.audit.record({
      actorUserId: user.id,
      action: 'admin.integrations_updated',
      entityType: 'integration_settings',
      entityId: '1',
      metadata: { fields: changedFields(body) },
      ip,
    });
    return view;
  }

  @Post('admin/integrations/maps/test')
  @HttpCode(200)
  @Can(RolesPolicy, 'admin')
  @Requires('integrations.manage')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  test(@Body({ schema: mapsTestSchema }) body: z.infer<typeof mapsTestSchema>) {
    return this.maps.test(body.provider);
  }
}

function changedFields(body: IntegrationsPatch): string[] {
  const out: string[] = [];
  const walk = (o: object, prefix: string) => {
    for (const [k, v] of Object.entries(o)) {
      if (v !== undefined && v !== null && typeof v === 'object') walk(v, `${prefix}${k}.`);
      else if (v !== undefined) out.push(`${prefix}${k}`);
    }
  };
  walk(body, '');
  return out;
}
