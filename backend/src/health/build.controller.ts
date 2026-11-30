import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Public } from '../auth/public.decorator';

/**
 * The deploy scripts stamp the checkout into the image at build time
 * (see backend/Dockerfile). deploy-testing.sh/deploy-prod.sh already assert
 * that file through `docker exec`; reading it here makes the same value
 * visible from a browser, so "which build is this?" needs no shell access.
 */
const BUILD_COMMIT = (() => {
  try {
    return readFileSync(join(__dirname, '..', 'BUILD_COMMIT'), 'utf8').trim() || 'unknown';
  } catch {
    return 'unknown';
  }
})();

const STARTED_AT = new Date().toISOString();

@ApiTags('build')
@Controller('build')
export class BuildController {
  /** Public: no data, no permissions — just provenance of the running build. */
  @Public()
  @Get()
  build() {
    return {
      backend: BUILD_COMMIT,
      env: process.env.APP_ENV || 'development',
      version: process.env.APP_VERSION || '0.0.0',
      startedAt: STARTED_AT,
      time: new Date().toISOString(),
    };
  }
}
