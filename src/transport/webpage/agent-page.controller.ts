import { Controller, Get, Header, Inject, NotFoundException, Param, Res, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ENVIRONMENT } from '../../configuration/configuration.module.js';
import type { LiveEnvironment } from '../../configuration/environment.js';

const PAGE_DIRECTORY = join(import.meta.dirname, '../../../public/agent');
const CONTENT_TYPES: Record<string, string> = {
  'page.js': 'text/javascript; charset=utf-8',
  'audio-worklet.js': 'text/javascript; charset=utf-8',
  'playback-queue.js': 'text/javascript; charset=utf-8',
  'page.css': 'text/css; charset=utf-8',
};

/**
 * Serves the page Recall.ai shows as the agent's camera. The page is public and holds nothing
 * private; the token it was opened with is checked when it asks for audio.
 */
@Controller('agent')
export class AgentPageController {
  constructor(@Inject(ENVIRONMENT) private readonly environment: LiveEnvironment) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async page(@Res({ passthrough: true }) response: Response) {
    const socketOrigin = this.environment.PUBLIC_BASE_URL.replace(/^http/, 'ws');
    response.setHeader(
      'Content-Security-Policy',
      // Recall.ai delivers meeting audio to the page through a blob: worker.
      `default-src 'none'; script-src 'self'; style-src 'self'; connect-src ${socketOrigin}; ` +
        `worker-src 'self' blob:; media-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    );
    return this.file('index.html', 'text/html; charset=utf-8');
  }

  @Get(':name')
  @Header('X-Content-Type-Options', 'nosniff')
  async asset(@Param('name') name: string) {
    const contentType = Object.hasOwn(CONTENT_TYPES, name) ? CONTENT_TYPES[name] : undefined;
    if (contentType === undefined) throw new NotFoundException();
    return this.file(name, contentType);
  }

  private async file(name: string, type: string): Promise<StreamableFile> {
    return new StreamableFile(await readFile(join(PAGE_DIRECTORY, name)), { type });
  }
}
