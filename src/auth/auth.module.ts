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
import { AuthenticaSmsSender, ConsoleSmsSender, SMS_SENDER } from './sms.sender.js';
import { ENV, type Env } from '../config/env.js';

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
    {
      provide: SMS_SENDER,
      inject: [ENV],
      useFactory: (env: Env) =>
        env.SMS_PROVIDER === 'authentica'
          ? new AuthenticaSmsSender(env.AUTHENTICA_API_KEY!, env.AUTHENTICA_METHOD, env.AUTHENTICA_TEMPLATE_ID)
          : new ConsoleSmsSender(),
    },
  ],
  exports: [RolesPolicy, OtpService],
})
export class AuthModule {}
