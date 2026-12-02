import { Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env.js';
import { FIELD_CIPHER, FieldCipher } from '../common/crypto.util.js';
import { AuditService } from './audit.service.js';
import { PlatformConfigService } from './platform-config.service.js';

/** Small infrastructure services shared by features: audit trail, platform settings, field encryption. */
@Module({
  providers: [
    AuditService,
    PlatformConfigService,
    { provide: FIELD_CIPHER, inject: [ENV], useFactory: (env: Env) => new FieldCipher(env.DATA_ENCRYPTION_KEY) },
  ],
  exports: [AuditService, PlatformConfigService, FIELD_CIPHER],
})
export class PlatformModule {}
