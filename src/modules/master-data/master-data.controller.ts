import { Controller, Get, Query } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { MasterDataService } from './master-data.service';

@ApiTags('Master Data')
@Controller('master-data')
export class MasterDataController {
  constructor(private readonly masterDataService: MasterDataService) {}

  @Get()
  @ApiOperation({ summary: 'Get live Admin master data bundle (cities, categories, languages, etc.)' })
  @ApiResponse({ status: 200, description: 'Master data bundle returned successfully' })
  async getBundle(@Query('refresh') refresh?: string) {
    return this.masterDataService.getBundle(refresh === 'true' || refresh === '1');
  }
}

@ApiTags('Public - Master Data')
@Controller('companions/public/master-data')
export class PublicMasterDataController {
  constructor(private readonly masterDataService: MasterDataService) {}

  @Get()
  @ApiOperation({ summary: 'Get live Admin master data bundle for companions' })
  @ApiResponse({ status: 200, description: 'Master data bundle returned successfully' })
  async getBundle(@Query('refresh') refresh?: string) {
    return this.masterDataService.getBundle(refresh === 'true' || refresh === '1');
  }
}

@ApiTags('Companion Config')
@Controller('companion/config')
export class CompanionConfigController {
  constructor(private readonly masterDataService: MasterDataService) {}

  @Get()
  @ApiOperation({ summary: 'Get live companion remote config and Admin master data' })
  @ApiResponse({ status: 200, description: 'Companion configuration returned successfully' })
  async getConfig(@Query('refresh') refresh?: string) {
    return this.masterDataService.getCompanionConfig(refresh === 'true' || refresh === '1');
  }
}
