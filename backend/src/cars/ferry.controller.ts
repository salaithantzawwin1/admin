import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res, UploadedFile, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import { AnyFilesInterceptor, FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';
import { Actor } from '../org/org.service';
import { FerryService } from './ferry.service';

/**
 * The Administration surface of ferry trips (docs/FERRY_TRIP_PLAN.md §12 P2).
 *
 * Four routes, all `ferry.manage`: a driver has no JWT, so the bot never comes
 * through here — it calls FerryService directly (R30). The photo route is the
 * same shape as `cars.controller.ts` `assignments/:id/odometer/:stage/photo`.
 */

/** Multipart fields arrive as strings: '' is a cleared field (no value), a
 *  numeric string is the number. JSON callers already send numbers. */
const toKmNumber = (value: unknown): number | undefined => {
  if (value == null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : (value as number);
};

class FerryCorrectDto {
  /** the car the trip actually used — omitted leaves it unchanged */
  @IsOptional() @IsString() vehicleId?: string;
  @Transform(({ value }) => toKmNumber(value))
  @IsOptional() @IsInt() @Min(0) @Max(9_999_999) startOdoKm?: number;
  @Transform(({ value }) => toKmNumber(value))
  @IsOptional() @IsInt() @Min(0) @Max(9_999_999) endOdoKm?: number;
  /** D5: every correction carries a reason into the audit trail */
  @IsString() @MinLength(2) @MaxLength(300) note!: string;
}

class FerryManualDto {
  @IsString() driverId!: string;
  @IsString() vehicleId!: string;
  @IsString() startedAt!: string;
  @IsOptional() @IsString() endedAt?: string;
  @Transform(({ value }) => toKmNumber(value))
  @IsOptional() @IsInt() @Min(0) @Max(9_999_999) startOdoKm?: number;
  @Transform(({ value }) => toKmNumber(value))
  @IsOptional() @IsInt() @Min(0) @Max(9_999_999) endOdoKm?: number;
  /** D5: every manual entry carries a reason into the audit trail */
  @IsString() @MinLength(2) @MaxLength(300) note!: string;
}

class FerryCancelDto {
  @IsString() @MinLength(2) @MaxLength(300) note!: string;
}

class FerryOverrideStartDto {
  @IsString() @MinLength(2) @MaxLength(300) note!: string;
}

class FerryCompleteDto {
  @IsString() @MinLength(2) @MaxLength(300) note!: string;
  @Transform(({ value }) => toKmNumber(value))
  @IsOptional() @IsInt() @Min(0) @Max(9_999_999) startOdoKm?: number;
  @Transform(({ value }) => toKmNumber(value))
  @IsOptional() @IsInt() @Min(0) @Max(9_999_999) endOdoKm?: number;
  @IsOptional() @IsString() endedAt?: string;
}

@ApiTags('cars')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('cars/ferry')
export class FerryController {
  constructor(private ferry: FerryService) {}

  private actor(req): Actor {
    return { userId: req.user.id, username: req.user.username };
  }

  /**
   * One page of the table with filters: `from`, `to` (YYYY-MM-DD; closed trips
   * use endedAt, open trips use startedAt), driver, car, status, plus `page` /
   * `pageSize` (default 1 / 100, clamped to 200). The response is `{ items, total, page, pageSize }`, so the
   * table can say what it has not loaded yet — it used to stop at 500 rows in
   * silence.
   */
  @RequirePermissions(PERMISSIONS.FERRY_MANAGE)
  @Get()
  list(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('driverId') driverId?: string,
    @Query('vehicleId') vehicleId?: string,
    @Query('status') status?: string,
    @Query('autoReleased') autoReleased?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    // a junk page is NaN here and the service falls back to page 1 / 100 rows
    return this.ferry.list({ from, to, driverId, vehicleId, status, autoReleased }, Number(page), Number(pageSize));
  }

  /** The table's CSV export — same filters as the list, the whole range. */
  @RequirePermissions(PERMISSIONS.FERRY_MANAGE)
  @Get('export.csv')
  async csv(
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Query('driverId') driverId: string | undefined,
    @Query('vehicleId') vehicleId: string | undefined,
    @Query('status') status: string | undefined,
    @Query('autoReleased') autoReleased: string | undefined,
    @Res() res: Response,
  ) {
    const { filename, csv } = await this.ferry.csv({ from, to, driverId, vehicleId, status, autoReleased });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  }

  @RequirePermissions(PERMISSIONS.FERRY_MANAGE)
  @Get(':id')
  getOne(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.ferry.getOne(id);
  }

  /** The dashboard photo of one leg (START | END) — private cache, like the car one. */
  @RequirePermissions(PERMISSIONS.FERRY_MANAGE)
  @Get(':id/photo/:stage')
  async photo(@Param('id', new ParseUUIDPipe()) id: string, @Param('stage') stage: string, @Res() res: Response) {
    const { filePath, mime } = await this.ferry.photo(id, stage);
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.sendFile(filePath);
  }

  /**
   * Manual entry (backfill): a ferry run Administration records by hand —
   * date, driver, car, kilo text and photos — for a run the driver never
   * started in the bot. Multipart like the correction: `startFile` = departure
   * photo, `endFile` = return photo (either optional; the kilo text and the
   * note are never optional). Plain JSON works too (no photos).
   */
  @RequirePermissions(PERMISSIONS.FERRY_MANAGE)
  @Post('manual')
  @UseInterceptors(AnyFilesInterceptor({ limits: { fileSize: 5 * 1024 * 1024, files: 2 } }))
  manual(
    @Req() req,
    @Body() dto: FerryManualDto,
    @UploadedFiles() files?: Express.Multer.File[],
  ) {
    const startFile = (files ?? []).find((f) => f.fieldname === 'startFile');
    const endFile = (files ?? []).find((f) => f.fieldname === 'endFile');
    return this.ferry.createManual(
      {
        ...dto,
        startPhoto: startFile?.buffer?.length ? { buffer: startFile.buffer, size: startFile.size } : undefined,
        endPhoto: endFile?.buffer?.length ? { buffer: endFile.buffer, size: endFile.size } : undefined,
      },
      this.actor(req),
    );
  }

  /**
   * Correction: wrong car, wrong kilo, or a follow-up photo — audited, both
   * cars' mileage re-derived (P5). Multipart: `note` required, `file` =
   * dashboard photo (default the return leg; `endOdoPhoto=START` for the
   * departure leg). A plain JSON body still works for car/kilo-only fixes.
   */
  @RequirePermissions(PERMISSIONS.FERRY_MANAGE)
  @Patch(':id')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  correct(
    @Req() req,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: FerryCorrectDto & { endOdoPhoto?: string },
    @UploadedFile() file?: Express.Multer.File,
  ) {
    const photo = file?.buffer?.length ? { buffer: file.buffer, size: file.size } : undefined;
    return this.ferry.correct(id, { ...dto, photo, endOdoPhoto: dto.endOdoPhoto }, this.actor(req));
  }

  /** RC-9: accept the refused START reading when the earlier return is wrong. Note required. */
  @RequirePermissions(PERMISSIONS.FERRY_MANAGE)
  @Post(':id/override-start')
  overrideStart(@Req() req, @Param('id', new ParseUUIDPipe()) id: string, @Body() dto: FerryOverrideStartDto) {
    return this.ferry.overrideStart(id, dto, this.actor(req));
  }

  /** A mis-started / duplicated trip is cancelled, never deleted (D5, P5.3). */
  @RequirePermissions(PERMISSIONS.FERRY_MANAGE)
  @Post(':id/cancel')
  cancel(@Req() req, @Param('id', new ParseUUIDPipe()) id: string, @Body() dto: FerryCancelDto) {
    return this.ferry.cancel(id, dto.note, this.actor(req));
  }

  /** End an OPEN trip the driver never closed — no reading invented, note required. */
  @RequirePermissions(PERMISSIONS.FERRY_MANAGE)
  @Post(':id/end')
  end(@Req() req, @Param('id', new ParseUUIDPipe()) id: string, @Body() dto: FerryCancelDto) {
    return this.ferry.endByAdmin(id, dto.note, this.actor(req));
  }

  /** §13.5: complete the missing end reading of an auto-released trip. */
  @RequirePermissions(PERMISSIONS.FERRY_MANAGE)
  @Post(':id/complete')
  @UseInterceptors(AnyFilesInterceptor({ limits: { fileSize: 5 * 1024 * 1024, files: 2 } }))
  complete(
    @Req() req,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: FerryCompleteDto,
    @UploadedFiles() files?: Express.Multer.File[],
  ) {
    const startFile = (files ?? []).find((f) => f.fieldname === 'startFile');
    const endFile = (files ?? []).find((f) => f.fieldname === 'endFile');
    return this.ferry.completeAutoReleased(
      id,
      {
        ...dto,
        startPhoto: startFile?.buffer?.length ? { buffer: startFile.buffer, size: startFile.size } : undefined,
        endPhoto: endFile?.buffer?.length ? { buffer: endFile.buffer, size: endFile.size } : undefined,
      },
      this.actor(req),
    );
  }
}
