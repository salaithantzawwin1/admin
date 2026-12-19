import { BadRequestException, Controller, Delete, Get, Inject, Param, Post, Query, Req, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import * as fs from 'fs';
import { AttachmentsService } from './attachments.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard, RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';

@ApiTags('attachments')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('attachments')
export class AttachmentsController {
  constructor(private attachments: AttachmentsService) {}

  @Post('upload')
  @RequirePermissions(PERMISSIONS.ATTACHMENTS_USE)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  async upload(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req,
    @Query('requestId') requestId?: string,
    @Query('announcementId') announcementId?: string,
    @Query('invoiceId') invoiceId?: string,
    @Query('manualSectionId') manualSectionId?: string,
    @Query('rfqId') rfqId?: string,
    @Query('quotationId') quotationId?: string,
    @Query('assetId') assetId?: string,
  ) {
    if (!file) throw new BadRequestException('No file provided');
    return this.attachments.upload(
      file, requestId || undefined, req.user.id, req.user.username,
      announcementId || undefined, invoiceId || undefined, manualSectionId || undefined,
      rfqId || undefined, quotationId || undefined, assetId || undefined,
    );
  }

  /** Metadata list for an invoice's bill photo / PDF. */
  @Get('invoice/:invoiceId')
  async listByInvoice(@Param('invoiceId') invoiceId: string, @Req() req) {
    return this.attachments.listByInvoice(invoiceId, req.user.id);
  }

  /** Metadata list for an announcement (caller is announcements-manage guarded or a reader). */
  @Get('announcement/:announcementId')
  async listByAnnouncement(@Param('announcementId') announcementId: string, @Req() req) {
    return this.attachments.listByAnnouncement(announcementId, req.user.id);
  }

  @Get('request/:requestId')
  async listByRequest(@Param('requestId') requestId: string, @Req() req) {
    return this.attachments.listByRequest(requestId, req.user.id);
  }

  /** Metadata list for an RFQ's papers (P3-2, Req 9). */
  @Get('rfq/:rfqId')
  async listByRfq(@Param('rfqId') rfqId: string, @Req() req) {
    return this.attachments.listByRfq(rfqId, req.user.id);
  }

  /** Metadata list for one quotation's papers (P3-2, Req 9). */
  @Get('quotation/:quotationId')
  async listByQuotation(@Param('quotationId') quotationId: string, @Req() req) {
    return this.attachments.listByQuotation(quotationId, req.user.id);
  }

  /** Metadata list for an asset's bill/supporting papers. */
  @Get('asset/:assetId')
  async listByAsset(@Param('assetId') assetId: string, @Req() req) {
    return this.attachments.listByAsset(assetId, req.user.id);
  }

  @Get(':id/download')
  async download(@Param('id') id: string, @Req() req, @Res() res: Response) {
    const { attachment, filePath } = await this.attachments.download(id, req.user.id);
    res.setHeader('Content-Type', attachment.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(attachment.filename)}"`);
    // a stored upload is data, never a page: keep the browser from rendering it
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, max-age=60');
    fs.createReadStream(filePath).pipe(res);
  }

  @Delete(':id')
  async remove(@Param('id') id: string, @Req() req) {
    return this.attachments.remove(id, req.user.id, req.user.username);
  }
}
