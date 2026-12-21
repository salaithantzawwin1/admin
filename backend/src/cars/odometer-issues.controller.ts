import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';
import { OdometerIssuesService } from './odometer-issues.service';

/**
 * Dashboard odometer alert counts. Each count is guarded by the same permission
 * that opens the page where the readings are fixed.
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

  @RequirePermissions(PERMISSIONS.FERRY_MANAGE)
  @Get('ferry')
  ferry() {
    return this.issues.ferrySummary();
  }
}
