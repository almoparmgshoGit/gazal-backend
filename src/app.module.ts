import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AuthenticationModule } from '@nestjs/authentication';
import { AuthorizationModule } from '@nestjs/authorization';
import { ScheduleModule } from '@nestjs/schedule';
import { AdminModule } from './admin/admin.module.js';
import { AuthModule } from './auth/auth.module.js';
import { BannersModule } from './banners/banners.module.js';
import { BookingsModule } from './bookings/bookings.module.js';
import { CatalogModule } from './catalog/catalog.module.js';
import { CategoriesModule } from './categories/categories.module.js';
import { LocationsModule } from './locations/locations.module.js';
import { ChatModule } from './chat/chat.module.js';
import { CouponsModule } from './coupons/coupons.module.js';
import { HttpErrorFilter } from './common/http-error.filter.js';
import { RateLimitModule } from './common/rate-limit.module.js';
import { AppConfigModule } from './config/config.module.js';
import { ENV, type Env } from './config/env.js';
import { DatabaseModule } from './db/database.module.js';
import { FilesModule } from './files/files.module.js';
import { HealthModule } from './health/health.module.js';
import { IntegrationsModule } from './integrations/integrations.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { PaymentsModule } from './payments/payments.module.js';
import { ProvidersModule } from './providers/providers.module.js';
import { RealtimeBusModule, RealtimeModule } from './realtime/realtime.module.js';
import { ServiceCatalogModule } from './service-catalog/service-catalog.module.js';
import { StaffModule } from './staff/staff.module.js';
import { SupportModule } from './support/support.module.js';
import { UsersModule } from './users/users.module.js';
import { WorkerModule } from './worker/worker.module.js';

/** Global guards run in module order: authentication → authorization → rate limiting (per user when signed in). */
@Module({
  imports: [
    AppConfigModule,
    DatabaseModule,
    RealtimeBusModule,
    CategoriesModule,
    LocationsModule,
    AuthenticationModule.forRootAsync({
      inject: [ENV],
      useFactory: (env: Env) => ({
        accessToken: {
          key: env.JWT_ACCESS_SECRET,
          alg: 'HS256',
          issuer: env.JWT_ISSUER,
          audience: env.JWT_AUDIENCE,
          type: 'at+jwt', // a refresh token or an ID token from elsewhere can't be used as an access token
          ttl: env.ACCESS_TOKEN_TTL as `${number}m`,
        },
        refreshToken: {
          ttl: env.REFRESH_TOKEN_TTL as `${number}d`,
          absoluteTtl: env.REFRESH_ABSOLUTE_TTL as `${number}d`,
        },
        password: { logN: env.NODE_ENV === 'test' ? 10 : 17 },
      }),
    }),
    AuthorizationModule.forRoot(),
    RateLimitModule,
    ScheduleModule.forRoot(),
    AuthModule,
    UsersModule,
    CatalogModule,
    ProvidersModule,
    WorkerModule,
    BookingsModule,
    CouponsModule,
    PaymentsModule,
    ChatModule,
    NotificationsModule,
    SupportModule,
    RealtimeModule,
    FilesModule,
    AdminModule,
    ServiceCatalogModule,
    BannersModule,
    StaffModule,
    IntegrationsModule,
    HealthModule,
  ],
  providers: [{ provide: APP_FILTER, useClass: HttpErrorFilter }],
})
export class AppModule {}
