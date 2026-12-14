import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { DashboardService } from './dashboard.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentCompanion } from '../../common/decorators/current-companion.decorator';
import { JwtPayload } from '../auth/strategies/jwt.strategy';

@ApiTags('Dashboard')
@ApiBearerAuth('companion-jwt')
@UseGuards(JwtAuthGuard)
@Controller('companion/dashboard')
export class DashboardController {
  constructor(private readonly dashboardService: DashboardService) {}

  @Get()
  @ApiOperation({ summary: 'Get home dashboard overview' })
  getDashboardData(@CurrentCompanion() c: JwtPayload) {
    return this.dashboardService.getDashboardData(c.sub);
  }

  @Get('performance')
  @ApiOperation({ summary: 'Get companion performance insights' })
  getPerformanceInsights(@CurrentCompanion() c: JwtPayload, @Query('period') period?: string) {
    const normalizedPeriod: 'week' | 'month' = period === 'month' ? 'month' : 'week';
    return this.dashboardService.getPerformanceInsights(c.sub, normalizedPeriod);
  }

  @Get('announcements')
  @ApiOperation({ summary: 'Get companion platform announcements' })
  getAnnouncements() {
    return this.dashboardService.getAnnouncements();
  }
}
