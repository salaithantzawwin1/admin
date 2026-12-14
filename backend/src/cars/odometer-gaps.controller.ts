import { Body, Controller, Get, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsDateString, IsInt, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';
import { Actor } from '../org/org.service';
import { OdometerGapsService } from './odometer-gaps.service';

class GapNoteDto {
  @IsUUID() vehicleId!: string;
  @IsDateString() fromAt!: string;
  @IsInt() @Min(0) @Max(9_999_999) fromKm!: number;
  @IsDateString() toAt!: string;
  @IsInt() @Min(0) @Max(9_999_999) toKm!: number;
  @IsString() @MinLength(2) @MaxLength(300) reason!: string;
}

/**
 * Fleet → Odometer gaps: the distance between two readings of one car that no
 * trip accounts for. Reading is `fleet.read` (the tab sits on the Fleet page);
 * writing a reason is `cars.assign` — the same desk that records odometers.
 */
@ApiTags('cars')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('cars/odometer-gaps')
export class OdometerGapsController {
  constructor(private gaps: OdometerGapsService) {}

  private actor(req): Actor {
    return { userId: req.user.id, username: req.user.username };
  }

  @RequirePermissions(PERMISSIONS.FLEET_READ)
  @Get()
  list(
    @Query('vehicleId') vehicleId?: string,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('q') q?: string,
  ) {
    return this.gaps.list({ vehicleId, status, from, to, q });
  }

  /** The trip page behind a doc number written in a note (the row badge link). */
  @RequirePermissions(PERMISSIONS.FLEET_READ)
  @Get('trip')
  requestIdByDocNumber(@Query('docNumber') docNumber: string) {
    return this.gaps.requestIdByDocNumber(docNumber);
  }

  /** Trips of this car around the gap window — the picker in the reason box. */
  @RequirePermissions(PERMISSIONS.FLEET_READ)
  @Get('requests')
  nearbyRequests(
    @Query('vehicleId') vehicleId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.gaps.nearbyRequests(vehicleId, from, to);
  }

  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('note')
  explain(@Req() req, @Body() dto: GapNoteDto) {
    return this.gaps.explain(dto, this.actor(req));
  }
}
