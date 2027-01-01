import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, Min, MaxLength, MinLength } from 'class-validator';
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
  @IsOptional() @IsObject() bodyJson?: Record<string, unknown>;
  @IsOptional() @IsInt() @Min(0) expectedLockVersion?: number;
  @IsOptional() @IsString() @MaxLength(500) keywords?: string;
  @IsOptional() @IsIn(['DRAFT', 'PUBLISHED']) status?: string;
  @IsOptional() @IsBoolean() markChecked?: boolean;
  @IsOptional() @IsBoolean() autosave?: boolean;
}

class FeedbackDto {
  @IsBoolean() helpful!: boolean;
  @IsOptional() @IsString() @MaxLength(1000) comment?: string;
}

class MoveSectionDto {
  @IsIn(['up', 'down']) direction!: 'up' | 'down';
}

class MoveParentSectionDto {
  @IsUUID() parentId!: string;
  @IsOptional() @IsInt() @Min(1) order?: number;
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
  search(@Req() req, @Query('q') q?: string) {
    return this.manual.search(q ?? '', this.actor(req));
  }

  /** Page view counter (#10) — any signed-in reader. */
  @Post('sections/:slug/view')
  recordView(@Req() req, @Param('slug') slug: string) {
    return this.manual.recordView(slug, this.actor(req));
  }

  @Get('sections/:slug')
  bySlug(@Param('slug') slug: string) {
    return this.manual.bySlug(slug);
  }

  @Post('sections/:slug/feedback')
  feedback(@Req() req, @Param('slug') slug: string, @Body() dto: FeedbackDto) {
    return this.manual.feedback(slug, dto.helpful, dto.comment, this.actor(req));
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
  @Get('manage/insights')
  insights() {
    return this.manual.insights();
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Get('manage/feedback')
  listAllFeedback(@Query('cursor') cursor?: string) {
    return this.manual.listAllFeedback(cursor);
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Get('manage/sections/:slug/feedback')
  listFeedback(@Param('slug') slug: string, @Query('cursor') cursor?: string) {
    return this.manual.listFeedback(slug, cursor);
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Get('manage/sections/:slug/versions')
  listVersions(@Param('slug') slug: string) {
    return this.manual.listVersions(slug);
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Get('manage/sections/:slug/versions/:versionId')
  getVersion(@Param('slug') slug: string, @Param('versionId') versionId: string) {
    return this.manual.getVersion(slug, versionId);
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Post('manage/sections/:slug/versions/:versionId/restore')
  restoreVersion(@Req() req, @Param('slug') slug: string, @Param('versionId') versionId: string) {
    return this.manual.restoreVersion(slug, versionId, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Delete('manage/sections/:slug/versions/:versionId')
  deleteVersion(@Req() req, @Param('slug') slug: string, @Param('versionId') versionId: string) {
    return this.manual.deleteVersion(slug, versionId, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Post('manage/sections/:slug/mark-checked')
  markChecked(@Req() req, @Param('slug') slug: string) {
    return this.manual.markChecked(slug, this.actor(req));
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
  @Post('manage/sections/:slug/move-parent')
  moveParent(@Req() req, @Param('slug') slug: string, @Body() dto: MoveParentSectionDto) {
    return this.manual.moveParent(slug, dto, this.actor(req));
  }

  /**
   * Screenshot upload. Its own route (not /attachments/upload) so an editor
   * needs `manual.manage` only — not `attachments.use`.
   */
  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Post('manage/sections/:slug/screenshot')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  uploadScreenshot(@Req() req, @Param('slug') slug: string, @UploadedFile() file: Express.Multer.File | undefined) {
    if (!file) throw new BadRequestException('No file provided');
    return this.manual.uploadScreenshot(slug, file, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Get('manage/sections/:slug/screenshots')
  listScreenshots(@Param('slug') slug: string) {
    return this.manual.listScreenshots(slug);
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Delete('manage/sections/:slug/screenshots/:attachmentId')
  removeScreenshot(@Req() req, @Param('slug') slug: string, @Param('attachmentId') attachmentId: string) {
    return this.manual.removeScreenshot(slug, attachmentId, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.MANUAL_MANAGE)
  @Delete('manage/sections/:slug')
  remove(@Req() req, @Param('slug') slug: string) {
    return this.manual.remove(slug, this.actor(req));
  }
}
