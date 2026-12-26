import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { CurrentAccess } from '../auth/access-context.decorator.js';
import type { AccessContext } from '../common/types.js';
import { ResearchReportRevisionService } from './research-report-revision.service.js';

class RegisterResearchReportDto {
  @IsString() @IsNotEmpty() @MaxLength(64) run_id!: string;
}
class DiscoveryDto {
  @IsBoolean() enabled!: boolean;
}
class IgnoreProbeDto {
  @IsString() @IsNotEmpty() @MaxLength(160) cursor!: string;
}
class ProposeResearchRevisionDto {
  @IsString() @IsNotEmpty() @MaxLength(160) question_id!: string;
  @IsInt() @Min(1) expected_version!: number;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ArrayUnique()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(128, { each: true })
  source_ids!: string[];
}

@Controller('ai/research-reports/:id')
export class ResearchReportRevisionController {
  constructor(private readonly service: ResearchReportRevisionService) {}

  @Put()
  @HttpCode(204)
  register(@Param('id') id: string, @Body() input: RegisterResearchReportDto, @CurrentAccess() context: AccessContext) {
    return this.service.register(id, input.run_id, context);
  }

  @Get()
  get(@Param('id') id: string, @CurrentAccess() context: AccessContext) {
    return this.service.get(id, context);
  }

  @Put('discovery')
  @HttpCode(204)
  discovery(@Param('id') id: string, @Body() input: DiscoveryDto, @CurrentAccess() context: AccessContext) {
    return this.service.discovery(id, input.enabled, context);
  }

  @Post('targets/:targetId/ignore')
  @HttpCode(204)
  ignore(@Param('id') id: string, @Param('targetId') targetId: string,
    @Body() input: IgnoreProbeDto, @CurrentAccess() context: AccessContext) {
    return this.service.ignore(id, targetId, input.cursor, context);
  }

  @Post('targets/:targetId/retry')
  @HttpCode(204)
  retry(@Param('id') id: string, @Param('targetId') targetId: string, @CurrentAccess() context: AccessContext) {
    return this.service.retry(id, targetId, context);
  }

  @Post('revisions/:revisionId/dismiss')
  @HttpCode(204)
  dismiss(@Param('id') id: string, @Param('revisionId') revisionId: string, @CurrentAccess() context: AccessContext) {
    return this.service.dismiss(id, revisionId, context);
  }

  @Post('revisions')
  propose(@Param('id') id: string, @Body() input: ProposeResearchRevisionDto, @CurrentAccess() context: AccessContext) {
    return this.service.propose(id, input, context);
  }

  @Post('revisions/:revisionId/adopt')
  @HttpCode(200)
  adopt(@Param('id') id: string, @Param('revisionId') revisionId: string, @CurrentAccess() context: AccessContext) {
    return this.service.adopt(id, revisionId, context);
  }
}
