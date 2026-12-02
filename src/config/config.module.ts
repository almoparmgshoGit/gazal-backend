import { Global, Module } from '@nestjs/common';
import { ENV, loadEnv } from './env.js';

/** Validated, typed environment, injected with `@Inject(ENV) env: Env`. */
@Global()
@Module({
  providers: [{ provide: ENV, useFactory: () => loadEnv() }],
  exports: [ENV],
})
export class AppConfigModule {}
