import { BadRequestException, Body, Controller, Get, NotFoundException, Param, Post, Query, Req, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';
import { TelegramService } from '../telegram/telegram.service';
import { FileInterceptor } from '@nestjs/platform-express';
import { MessageQuery, MessagesService } from './messages.service';

/**
 * The Messages tab's read API (plan §7–§8 / P5).
 *
 * `messages.read` is independent of `announcements.manage`: whoever may read the
 * inbox does not need to be able to publish, and an announcement manager without
 * the code gets a 403 here (the guard is class-level, so a future route cannot be
 * added without it). Nothing in this controller writes a message — only read
 * flags — so there is no cross-user data to scope: every caller with the code
 * sees the same inbox, like the audit log.
 */
@ApiTags('messages')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@RequirePermissions(PERMISSIONS.MESSAGES_READ)
@Controller('messages')
export class MessagesController {
  constructor(
    private messages: MessagesService,
    private telegram: TelegramService,
  ) {}

  /** Announcement threads + the direct and vehicle-trip buckets, with totals. */
  @Get('threads')
  threads() {
    return this.messages.threads();
  }

  /** One row per person the bot has talked to — the mock chat list. */
  @Get('conversations')
  conversations(@Query() query: MessageQuery) {
    return this.messages.conversations(query);
  }

  /** Everyone with a linked Telegram chat — the “To” list of a new message. */
  @Get('recipients')
  recipients() {
    return this.messages.recipients();
  }

  /** Badge count (unread = state NEW). */
  @Get('unread-count')
  unreadCount() {
    return this.messages.unreadCount();
  }

  /** `announcementId=none` = General; no param = every message. */
  @Get()
  list(@Query() query: MessageQuery) {
    return this.messages.list(query);
  }

  /**
   * The photo bytes themselves.
   *
   * The inbound log stores only Telegram's file id, so the image is pulled from
   * the Bot API on demand. An <img> cannot send an Authorization header, so the
   * client mints a short-lived single-use ticket (POST /auth/media-ticket) and
   * sends it as ?ticket= - same as /attachments/:id/download.
   */
  @Get(':id/photo')
  async photo(@Param('id') id: string, @Res() res: Response) {
    const fileId = await this.messages.photoFileFor(id);
    if (!fileId) throw new NotFoundException('This message has no photo');
    const file = await this.telegram.exportPhoto(fileId);
    if (!file) throw new NotFoundException('Telegram no longer has this photo');
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(file.buffer);
  }

  /**
   * Send the first message of a direct chat. The LOGIN template (employee
   * login details) is composed and gated on the server — a System Admin only.
   */
  @Post('send')
  @RequirePermissions(PERMISSIONS.MESSAGES_REPLY)
  send(
    @Req() req,
    @Body()
    body: {
      userId?: string;
      driverId?: string;
      text?: string;
      template?: string;
      password?: string;
      url?: string;
    },
  ) {
    return this.messages.sendDirect(body, {
      userId: req.user.id,
      username: req.user.username,
      roles: req.user.roles,
    });
  }

  /**
   * Attach a photo/document to a reply. `replyToId` quotes one stored message;
   * without it `userId`/`driverId` open the chat with that linked subscriber.
   * 5 MB is the same cap every other upload route uses (see attachments.service.ts).
   */
  @Post(':id/file')
  @RequirePermissions(PERMISSIONS.MESSAGES_REPLY)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  sendFileReply(
    @Req() req,
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() body: { caption?: string },
  ) {
    if (!file) throw new BadRequestException('Attach a file first');
    return this.messages.sendFile(
      { buffer: file.buffer, filename: file.originalname, mimeType: file.mimetype },
      { replyToId: id, caption: body?.caption },
      { userId: req.user.id, username: req.user.username },
    );
  }

  /** Attach a photo/document as the first message of a chat with a linked subscriber. */
  @Post('send-file')
  @RequirePermissions(PERMISSIONS.MESSAGES_REPLY)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  sendFileNew(
    @Req() req,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() body: { userId?: string; driverId?: string; caption?: string },
  ) {
    if (!file) throw new BadRequestException('Attach a file first');
    return this.messages.sendFile(
      { buffer: file.buffer, filename: file.originalname, mimeType: file.mimetype },
      { userId: body?.userId, driverId: body?.driverId, caption: body?.caption },
      { userId: req.user.id, username: req.user.username },
    );
  }

  @Post(':id/read')
  markRead(@Req() req, @Param('id') id: string) {
    return this.messages.markRead(id, req.user.id);
  }

  /** Answer a direct message or an announcement reply (never a trip flow). */
  @Post(':id/reply')
  @RequirePermissions(PERMISSIONS.MESSAGES_REPLY)
  reply(@Req() req, @Param('id') id: string, @Body() body: { text?: string }) {
    return this.messages.reply(id, body?.text ?? '', { userId: req.user.id, username: req.user.username });
  }

  @Post('read-all')
  readAll(@Req() req, @Query() query: MessageQuery) {
    // every filter the list understands (`q`, `handledBy`, `source`, thread,
    // `ack`) — "Mark these N read" clears exactly the view it counts
    return this.messages.readAll(query, req.user.id);
  }
}
