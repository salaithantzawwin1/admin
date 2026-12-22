import { Body, Controller, Get, Param, Patch, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength, ValidateIf } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';
import { OdometerIssuesService } from './odometer-issues.service';
import { CAR_ISSUE_STATUSES } from './odometer-issues.sql';

export class UpdateCarIssueDto {
  @IsIn([...CAR_ISSUE_STATUSES])
  status!: string;

  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsUUID()
  ownerId?: string | null;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(500)
  reason?: string;
}

/**
 * Dashboard odometer alert counts and the older-issue resolve/dismiss workflow.
 * Each route is guarded by the same permission that opens the page where the
 * readings are fixed.
 */
@ApiTags('cars')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('cars/odometer-issues')
export class OdometerIssuesController {
  constructor(private issues: OdometerIssuesService) {}

  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Get('car')
  car() {
    return this.issues.carSummary();
  }

  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Get('car/meta')
  carMeta(@Query('requestIds') requestIds?: string) {
    return this.issues.carMeta(String(requestIds || '').split(','));
  }

  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Patch('car/:requestId')
  updateCar(@Req() req, @Param('requestId') requestId: string, @Body() dto: UpdateCarIssueDto) {
    return this.issues.updateCarIssue(requestId, dto, {
      userId: req.user.id,
      username: req.user.username,
    });
  }

  @RequirePermissions(PERMISSIONS.FERRY_MANAGE)
  @Get('ferry')
  ferry() {
    return this.issues.ferrySummary();
  }
}
