import { Module } from '@nestjs/common';
import { IntegrationsModule } from '../integrations/integrations.module.js';
import { PlatformModule } from '../platform/platform.module.js';
import { PhoneAuthService } from './phone-auth.service.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { JwtAuth } from './jwt-auth.provider.js';
import { OtpService } from './otp.service.js';
import { DrizzleRefreshTokenStore } from './refresh-token.store.js';
import { RolesPolicy } from './roles.policy.js';
import { ConsoleSmsSender, SMS_SENDER } from './sms.sender.js';

@Module({
  imports: [PlatformModule, IntegrationsModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    PhoneAuthService,
    OtpService,
    JwtAuth,
    DrizzleRefreshTokenStore,
    RolesPolicy,
    { provide: SMS_SENDER, useClass: ConsoleSmsSender },
  ],
  exports: [RolesPolicy, OtpService],
})
export class AuthModule {}
