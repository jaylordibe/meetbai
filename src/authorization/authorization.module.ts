import { Global, Module } from '@nestjs/common';
import { AudiencePolicy } from './audience.js';

@Global()
@Module({ providers: [AudiencePolicy], exports: [AudiencePolicy] })
export class AuthorizationModule {}
