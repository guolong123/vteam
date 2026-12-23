import {
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { IdGeneratorService } from '../common/id-generator';
import { runWithTenant } from '../common/tenant/tenant-context';
import { ArtifactsService } from '../artifacts/artifacts.service';
import { WorkerDispatcher } from '../chat/worker-dispatcher';
import { GitReposService } from '../git-repos/git-repos.service';
import { IssuesService } from '../issues/issues.service';
import { PrismaService } from '../prisma/prisma.service';
import { QuestionsService } from '../questions/questions.service';
import { RealtimeService } from '../realtime/realtime.service';
import { SearchService } from '../search/search.service';
import { TasksService } from '../tasks/tasks.service';
import { WorkerClient } from '../workers/worker.client';
import { PlatformMcpService } from './platform-mcp.service';
import { PlatformToolPermissionService } from './platform-tool-permission.service';

describe('platform MCP search 工具（统一检索 P0）', () => {
  async function build(withSearch = true) {
    const prisma: any = {
      task: { findUnique: jest.fn().mockResolvedValue({ teamId: 'tm_1' }) },
      teamMember: {
        findUnique: jest.fn().mockResolvedValue({
          role: { id: 'ar_dev', key: 'developer', capabilities: {} },
        }),
      },
    };
    const searchService: any = {
      resolveAgentScope: jest.fn().mockResolvedValue({
        workspaceId: 'ws_t',
        visibleTeamIds: ['tm_1'],
        roleIds: ['ar_dev'],
        isAdmin: false,
      }),
      search: jest.fn().mockResolvedValue({
        query: 'HPA',
        querySignals: ['hpa'],
        lowConfidence: false,
        results: [
          {
            ref: { type: 'artifact', id: 'art_1', version: 2 },
            title: 'HPA 排查',
            snippet: '…',
            score: 0.9,
            matched: ['fulltext'],
            meta: {},
            link: '/tasks/t_1?artifact=art_1&version=2',
          },
        ],
      }),
    };
    const providers: any[] = [
      PlatformMcpService,
      { provide: PrismaService, useValue: prisma },
      { provide: IdGeneratorService, useValue: { nextId: jest.fn() } },
      { provide: RealtimeService, useValue: { broadcast: jest.fn() } },
      { provide: WorkerClient, useValue: {} },
      { provide: WorkerDispatcher, useValue: {} },
      { provide: ArtifactsService, useValue: {} },
      { provide: IssuesService, useValue: {} },
      { provide: TasksService, useValue: {} },
      { provide: QuestionsService, useValue: {} },
      { provide: GitReposService, useValue: {} },
    ];
    if (withSearch) {
      providers.push({ provide: SearchService, useValue: searchService });
    }
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers,
    }).compile();
    const service = moduleRef.get(PlatformMcpService);
    return { service, prisma, searchService };
  }

  it('taskId 上下文：resolveToolCallerWithContext → 任务团队 → scope → search', async () => {
    const { service, prisma, searchService } = await build();
    const resolve = jest
      .spyOn(service, 'resolveToolCallerWithContext')
      .mockResolvedValue({ callerId: 'tmm_1', taskId: 't_1' });

    const result = await runWithTenant(
      { workspaceId: 'ws_t', mode: 'request' },
      () =>
        service.search(
          { workerId: 'w_1' },
          {
            query: 'HPA 扩容不生效',
            taskId: 't_1',
            types: ['artifact', 'memory'],
            limit: 3,
          },
        ),
    );

    expect(resolve).toHaveBeenCalledWith(
      { workerId: 'w_1' },
      { taskId: 't_1', teamId: undefined, selfInstanceId: undefined },
    );
    expect(prisma.task.findUnique).toHaveBeenCalledWith({
      where: { id: 't_1' },
      select: { teamId: true },
    });
    expect(searchService.resolveAgentScope).toHaveBeenCalledWith(
      'tmm_1',
      'ws_t',
    );
    expect(searchService.search).toHaveBeenCalledWith(
      {
        workspaceId: 'ws_t',
        visibleTeamIds: ['tm_1'],
        roleIds: ['ar_dev'],
        isAdmin: false,
      },
      {
        query: 'HPA 扩容不生效',
        types: ['artifact', 'memory'],
        teamId: 'tm_1',
        taskId: 't_1',
        tags: undefined,
        limit: 3,
      },
    );
    expect(result).toMatchObject({ lowConfidence: false });
  });

  it('只有 selfSessionId：先解析成员 id，再走 resolveToolCallerWithContext', async () => {
    const { service, prisma, searchService } = await build();
    const bySession = jest
      .spyOn(service, 'resolveMemberBySession')
      .mockResolvedValue({ sessionId: 's_1', memberId: 'mbr_1', bound: false });
    const resolve = jest
      .spyOn(service, 'resolveToolCallerWithContext')
      .mockResolvedValue({ callerId: 'tmm_1' });

    await runWithTenant({ workspaceId: 'ws_t', mode: 'request' }, () =>
      service.search(
        { workerId: 'w_1' },
        { query: 'HPA', selfSessionId: 'ses_1' },
      ),
    );

    expect(bySession).toHaveBeenCalledWith('ses_1');
    expect(resolve).toHaveBeenCalledWith(
      { workerId: 'w_1' },
      { taskId: undefined, teamId: undefined, selfInstanceId: 'mbr_1' },
    );
    expect(prisma.task.findUnique).not.toHaveBeenCalled();
    expect(searchService.search).toHaveBeenCalledWith(
      expect.objectContaining({ visibleTeamIds: ['tm_1'] }),
      expect.objectContaining({ teamId: undefined, taskId: undefined }),
    );
  });

  it('会话无法解析成员 / 无身份 → 拒绝（不静默跨范围检索）', async () => {
    const { service } = await build();
    jest
      .spyOn(service, 'resolveMemberBySession')
      .mockResolvedValue({ sessionId: 's_1', memberId: null, bound: false });
    await expect(
      service.search(
        { workerId: 'w_1' },
        { query: 'HPA', selfSessionId: 'ses_1' },
      ),
    ).rejects.toMatchObject({ status: 403 });

    jest
      .spyOn(service, 'resolveToolCallerWithContext')
      .mockRejectedValue(new ForbiddenException('no identity'));
    await expect(
      service.search({ workerId: 'w_1' }, { query: 'HPA' }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('SearchService 未装配 → 503 SEARCH_UNAVAILABLE', async () => {
    const { service } = await build(false);
    await expect(
      service.search({ workerId: 'w_1' }, { query: 'HPA' }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('search 属只读白名单：岗位能力点全拒绝也恒放行', async () => {
    const prisma: any = {
      teamMember: {
        findUnique: jest.fn().mockResolvedValue({
          role: {
            id: 'ar_dev',
            key: 'developer',
            capabilities: { 'doc.read': false, 'task.create': false },
          },
        }),
      },
    };
    const gate = new PlatformToolPermissionService(prisma);
    await expect(
      gate.assertToolAllowed('tmm_dev', 'search'),
    ).resolves.toBeUndefined();
    // 负对照：非白名单工具仍会被岗位矩阵拒绝
    await expect(
      gate.assertToolAllowed('tmm_dev', 'doclib'),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'PLATFORM_MCP_TOOL_NOT_PERMITTED',
      }),
    });
  });
});
