import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';
import { ManualService } from './manual.service';

class CreateSectionDto {
  @IsString() @MinLength(3) @MaxLength(200) titleEn!: string;
  @IsOptional() @IsString() @MaxLength(200) titleMm?: string;
  @IsOptional() @IsUUID() parentId?: string;
  @IsOptional() @IsIn(['DRAFT', 'PUBLISHED']) status?: string;
}

class UpdateSectionDto {
  @IsOptional() @IsString() @MinLength(3) @MaxLength(200) titleEn?: string;
  @IsOptional() @IsString() @MaxLength(200) titleMm?: string;
  @IsOptional() @IsString() @MaxLength(200000) bodyHtml?: string;
  @IsOptional() @IsString() @MaxLength(500) keywords?: string;
  @IsOptional() @IsIn(['DRAFT', 'PUBLISHED']) status?: string;
}

class MoveSectionDto {
  @IsIn(['up', 'down']) direction!: 'up' | 'down';
}

/**
 * Reading needs no permission: the JwtAuthGuard already limits these routes to
 * a signed-in session. Every write needs `manual.manage`.
 */
@ApiTags('manual')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('manual')
export class ManualController {
  constructor(private manual: ManualService) {}

  private actor(req) {
    return { userId: req.user.id, username: req.user.username };
  }

  // ---------- read (any signed-in user) ----------

  @Get()
  async toc() {
    return { sections: await this.manual.tableOfContents() };
  }

  @Get('search')
  search(@Query('q') q?: string) {
    return this.manual.search(q ?? '');
  }

  @Get('sections/:slug')
  bySlug(@Param('slug') slug: string) {
    return this.manual.bySlug(slug);
  }

  // ---------- manage (manual.manage) ----------
  // Declared before the read routes above would match: 'manage/…' never
  // reaches 'sections/:slug'.

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Get('manage/sections')
  listAll() {
    return this.manual.listAll();
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Get('manage/sections/:slug')
  findForEdit(@Param('slug') slug: string) {
    return this.manual.findForEdit(slug);
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Post('manage/sections')
  create(@Req() req, @Body() dto: CreateSectionDto) {
    return this.manual.create(dto, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Patch('manage/sections/:slug')
  update(@Req() req, @Param('slug') slug: string, @Body() dto: UpdateSectionDto) {
    return this.manual.update(slug, dto, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Post('manage/sections/:slug/move')
  move(@Req() req, @Param('slug') slug: string, @Body() dto: MoveSectionDto) {
    return this.manual.move(slug, dto.direction, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Delete('manage/sections/:slug')
  remove(@Req() req, @Param('slug') slug: string) {
    return this.manual.remove(slug, this.actor(req));
  }
}
