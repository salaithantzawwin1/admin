import { Body, Controller, Get, Param, Patch, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';
import { ManualService } from './manual.service';

/**
 * `manual.manage` — the write side (Phase 2 UI). Reads need no permission:
 * any signed-in user can open the manual.
 */
class UpdateManualSectionDto {
  @IsOptional() @IsString() @MinLength(3) @MaxLength(200) titleEn?: string;
  @IsOptional() @IsString() @MaxLength(200) titleMm?: string;
  @IsOptional() @IsString() @MinLength(3) @MaxLength(200000) bodyHtml?: string;
  @IsOptional() @IsIn(['DRAFT', 'PUBLISHED']) status?: string;
}

@ApiTags('manual')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('manual')
export class ManualController {
  constructor(private manual: ManualService) {}

  /** Table of contents — every signed-in user. */
  @Get()
  async toc() {
    return { sections: await this.manual.tableOfContents() };
  }

  @Get('search')
  search(@Query('q') q?: string) {
    return this.manual.search(q ?? '');
  }

  /**
   * One page. Kept behind `manual.manage` for the WRITE call only — the read
   * route is deliberately open to the whole session (see the class comment).
   */
  @Get('sections/:slug')
  bySlug(@Param('slug') slug: string) {
    return this.manual.bySlug(slug);
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Patch('sections/:slug')
  async update(@Req() req, @Param('slug') slug: string, @Body() dto: UpdateManualSectionDto) {
    return this.manual.update(slug, dto, { userId: req.user.id, username: req.user.username });
  }
}
