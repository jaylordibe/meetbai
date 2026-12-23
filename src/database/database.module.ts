import { Global, Module } from '@nestjs/common';
import { ENVIRONMENT } from '../configuration/configuration.module.js';
import type { Environment } from '../configuration/environment.js';
import { Database } from './database.js';

@Global()
@Module({
  providers: [
    {
      provide: Database,
      inject: [ENVIRONMENT],
      useFactory: (environment: Environment) => new Database(environment.DATABASE_URL),
    },
  ],
  exports: [Database],
})
export class DatabaseModule {}
