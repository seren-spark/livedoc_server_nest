import { Controller, Get, Param, Post } from '@nestjs/common';
import { CurrentAccess } from '../auth/access-context.decorator.js';
import type { AccessContext } from '../common/types.js';
import { GithubMarkdownSyncService } from './github-markdown-sync.service.js';

@Controller('knowledge-sources/github')
export class GithubMarkdownSyncController {
  constructor(private readonly sources: GithubMarkdownSyncService) {}

  @Get()
  list(@CurrentAccess() context: AccessContext) {
    return this.sources.list(context);
  }

  @Post(':id/sync')
  sync(@Param('id') id: string, @CurrentAccess() context: AccessContext) {
    return this.sources.syncForUser(id, context);
  }
}
