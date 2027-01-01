import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsIn, IsISO8601, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';
import { AnnouncementsService, TargetInput } from './announcements.service';
import { Actor } from '../org/org.service';

const CATEGORIES = ['GENERAL', 'OFFICE', 'FACILITY', 'TRANSPORT', 'MEETING_ROOM', 'MAINTENANCE', 'SAFETY', 'HOLIDAY', 'IT', 'EMERGENCY', 'OTHER'];
const PRIORITIES = ['NORMAL', 'IMPORTANT', 'URGENT', 'EMERGENCY'];

export class CreateAnnouncementDto {
  @IsString() @MinLength(3) @MaxLength(200) title!: string;
  @IsString() @MinLength(3) @MaxLength(20000) content!: string;
  @IsOptional() @IsIn(CATEGORIES) category?: string;
  @IsOptional() @IsIn(PRIORITIES) priority?: string;
  /** Normal notices may opt into acknowledgement; higher priorities are always forced on. */
  @IsOptional() @IsBoolean() requiresAck?: boolean;
  @IsOptional() @IsISO8601() publishAt?: string; // set → SCHEDULED (or immediate publish)
  @IsOptional() @IsISO8601() endAt?: string;
  @IsArray() targets!: TargetInput[];
}

export class PreviewAudienceDto {
  @IsArray() targets!: TargetInput[];
}

export class UpdateAnnouncementDto {
  @IsOptional() @IsString() @MinLength(3) @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MinLength(3) @MaxLength(20000) content?: string;
  @IsOptional() @IsIn(CATEGORIES) category?: string;
  @IsOptional() @IsIn(PRIORITIES) priority?: string;
  /** Normal notices may opt into acknowledgement; higher priorities are always forced on. */
  @IsOptional() @IsBoolean() requiresAck?: boolean;
  @IsOptional() @IsISO8601() endAt?: string; // explicit null clears it (JSON null)
}

@ApiTags('announcements')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('announcements')
export class AnnouncementsController {
  constructor(private announcements: AnnouncementsService) {}

  private actor(req): Actor {
    return { userId: req.user.id, username: req.user.username };
  }

  // ---------- employee (any authenticated user with announcements.read) ----------
  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_READ)
  @Get('mine')
  listMine(@Req() req, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    // Paginated like the admin list: ?page=&pageSize= walk older notices
    // (default page 1, size 50; the service clamps size to 100 max).
    return this.announcements.listMine(this.actor(req), page ? Number(page) : 1, pageSize ? Number(pageSize) : 50);
  }

  /** One notice the actor may see (shared ?ann= link for employees). */
  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_READ)
  @Get('mine/:id')
  findOneMine(@Req() req, @Param('id') id: string) {
    return this.announcements.findOneForMe(id, this.actor(req));
  }

  /** Unread visible notices — the sidebar Announcements badge (count only). */
  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_READ)
  @Get('unread-count')
  unreadCount(@Req() req) {
    return this.announcements.unreadCount(this.actor(req));
  }

  /** Called when a user opens the detail view — marks it read. */
  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_READ)
  @Post(':id/read')
  markRead(@Req() req, @Param('id') id: string) {
    return this.announcements.markRead(id, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_READ)
  @Post(':id/ack')
  ack(@Req() req, @Param('id') id: string) {
    return this.announcements.ack(id, this.actor(req));
  }

  // ---------- Administration ----------
  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_MANAGE)
  @Get()
  listAll(
    @Req() req,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('status') status?: string,
    @Query('priority') priority?: string,
    @Query('q') q?: string,
  ) {
    // ?page=&pageSize= page the list; status/priority/q filter on the server
    // over ALL announcements; without them the service defaults apply
    return this.announcements.listAll(
      page ? Number(page) : 1,
      pageSize ? Number(pageSize) : 20,
      { status, priority, q },
      this.actor(req),
    );
  }

  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_MANAGE)
  @Post()
  create(@Req() req, @Body() dto: CreateAnnouncementDto) {
    return this.announcements.create(dto, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_MANAGE)
  @Patch(':id')
  update(@Req() req, @Param('id') id: string, @Body() dto: UpdateAnnouncementDto) {
    return this.announcements.update(id, dto, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_MANAGE)
  @Post(':id/publish')
  publish(@Req() req, @Param('id') id: string) {
    return this.announcements.publish(id, this.actor(req));
  }

  /** Pull a live announcement back to DRAFT (audience keeps read/ack history). */
  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_MANAGE)
  @Post(':id/unpublish')
  unpublish(@Req() req, @Param('id') id: string) {
    return this.announcements.unpublish(id, this.actor(req));
  }

  /** Pin/unpin — pinned notices sort first on the admin list and every /mine. */
  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_MANAGE)
  @Post(':id/pin')
  togglePin(@Req() req, @Param('id') id: string) {
    return this.announcements.togglePin(id, this.actor(req));
  }

  /** Target/read/unread counts (requiresAck announcements). */
  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_MANAGE)
  @Get(':id/read-stats')
  readStats(@Param('id') id: string) {
    return this.announcements.readStats(id);
  }

  /** How many people a set of picks reaches (union, duplicates removed). */
  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_MANAGE)
  @Post('audience/preview')
  previewAudience(@Body() dto: PreviewAudienceDto) {
    return this.announcements.previewAudience(dto.targets ?? []);
  }

  /** One notice with its audience — the messages tab's side panel reads this. */
  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_MANAGE)
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.announcements.findOne(id);
  }

  /** Copy an existing notice into a fresh draft (template). */
  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_MANAGE)
  @Post(':id/duplicate')
  duplicate(@Req() req, @Param('id') id: string) {
    return this.announcements.duplicate(id, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.ANNOUNCEMENTS_MANAGE)
  @Delete(':id')
  remove(@Req() req, @Param('id') id: string) {
    return this.announcements.remove(id, this.actor(req));
  }
}
