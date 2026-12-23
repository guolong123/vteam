import { Test, TestingModule } from '@nestjs/testing';
import { ArtifactsService } from '../artifacts/artifacts.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { WorkerDispatcher } from '../chat/worker-dispatcher';
import { IdGeneratorService } from '../common/id-generator';
import { GitReposService } from '../git-repos/git-repos.service';
import { IssuesService } from '../issues/issues.service';
import { McpCredentialsService } from '../mcp-credentials/mcp-credentials.service';
import { PrismaService } from '../prisma/prisma.service';
import { QuestionsService } from '../questions/questions.service';
import { RealtimeService } from '../realtime/realtime.service';
import { TasksService } from '../tasks/tasks.service';
import { WorkerClient } from '../workers/worker.client';
import { PlatformMcpService } from './platform-mcp.service';

/**
 * 平台 MCP 凭证工具（credential / credential_manage）集成测试：
 * - 身份解析：team mainAgentMemberId 判定 isMainAgent，seat.member.createdBy 映射用户；
 * - list/get 透传 actor 给 McpCredentialsService；
 * - reveal 成功写审计（metadata 不含明文）；
 * - create/update 写审计；
 * - delete 走用户确认门（question_confirm），确认后才调用 deleteForAgent，取消不删除。
 */
describe('PlatformMcpService（credential / credential_manage）', () => {
  const prisma = {
    session: { findFirst: jest.fn() },
    teamMember: { findUnique: jest.fn() },
    team: { findUnique: jest.fn() },
    task: { findUnique: jest.fn() },
  };
  const credentials = {
    listForAgent: jest.fn(),
    getForAgent: jest.fn(),
    createForAgent: jest.fn(),
    updateForAgent: jest.fn(),
    assertDefinitionManageableByAgent: jest.fn(),
    deleteForAgent: jest.fn(),
  };
  const auditLogs = { record: jest.fn().mockResolvedValue(undefined) };
  const questions = {
    createForPlatform: jest.fn(),
  };

  let service: PlatformMcpService;

  beforeEach(async () => {
    jest.clearAllMocks();
    prisma.session.findFirst.mockResolvedValue({
      id: 's_1',
      teamMemberId: 'tmm_main',
    });
    prisma.teamMember.findUnique.mockResolvedValue({
      id: 'tmm_main',
      teamId: 'tm_1',
      agentId: 'a_pm',
      memberId: 'mbr_main',
      member: { createdBy: 'u_main' },
    });
    prisma.team.findUnique.mockResolvedValue({
      id: 'tm_1',
      workspaceId: 'ws_a',
      mainAgentMemberId: 'tmm_main',
      createdBy: 'u_creator',
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlatformMcpService,
        { provide: PrismaService, useValue: prisma },
        { provide: IdGeneratorService, useValue: { nextId: jest.fn() } },
        { provide: RealtimeService, useValue: { broadcast: jest.fn() } },
        { provide: WorkerClient, useValue: {} },
        { provide: WorkerDispatcher, useValue: {} },
        { provide: ArtifactsService, useValue: {} },
        { provide: IssuesService, useValue: {} },
        { provide: TasksService, useValue: {} },
        { provide: QuestionsService, useValue: questions },
        { provide: GitReposService, useValue: {} },
        { provide: McpCredentialsService, useValue: credentials },
        { provide: AuditLogsService, useValue: auditLogs },
      ],
    }).compile();

    service = module.get(PlatformMcpService);
  });

  const ctx = { workerId: 'w_1' };
  const baseArgs = { teamId: 'tm_1', selfInstanceId: 'tmm_main' };

  it('credential list：解析主 Agent 身份并传给 listForAgent（不返回明文）', async () => {
    credentials.listForAgent.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
    });

    await service.credential(ctx, {
      ...baseArgs,
      action: 'list',
      type: 'generic',
    });

    expect(credentials.listForAgent).toHaveBeenCalledWith(
      {
        workspaceId: 'ws_a',
        userId: 'u_main',
        memberId: 'tmm_main',
        isMainAgent: true,
      },
      {
        type: 'generic',
        query: undefined,
        page: undefined,
        pageSize: undefined,
      },
    );
    expect(auditLogs.record).not.toHaveBeenCalled();
  });

  it('credential get：默认不写审计；reveal=true 成功时写 credential.value.view 审计且不含明文', async () => {
    credentials.getForAgent.mockResolvedValue({
      definition: { id: 'mc_1', name: 'ketadb_token', type: 'mcp' },
      values: [],
      hiddenPersonal: 0,
      canReveal: true,
    });
    await service.credential(ctx, { ...baseArgs, action: 'get', id: 'mc_1' });
    expect(credentials.getForAgent).toHaveBeenCalledWith(
      expect.objectContaining({ isMainAgent: true }),
      expect.objectContaining({ id: 'mc_1', reveal: false }),
    );
    expect(auditLogs.record).not.toHaveBeenCalled();

    credentials.getForAgent.mockResolvedValue({
      definition: { id: 'mc_1', name: 'ketadb_token', type: 'mcp' },
      values: [],
      hiddenPersonal: 0,
      canReveal: true,
      revealed: [
        {
          id: 'mcv_1',
          scope: 'workspace',
          value: 'plain-secret',
          enabled: true,
          expiresAt: null,
        },
      ],
    });
    await service.credential(ctx, {
      ...baseArgs,
      action: 'get',
      id: 'mc_1',
      reveal: true,
    });

    expect(auditLogs.record).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws_a',
        actorType: 'agent',
        actorId: 'tmm_main',
        action: 'credential.value.view',
        category: 'security',
        target: 'credential:mc_1',
      }),
    );
    const auditInput = auditLogs.record.mock.calls[0][0];
    expect(JSON.stringify(auditInput)).not.toContain('plain-secret');
  });

  it('credential_manage create/update：写审计', async () => {
    credentials.createForAgent.mockResolvedValue({
      id: 'mc_2',
      name: 'new_generic',
      type: 'generic',
      description: 'x',
      attributes: null,
      viewPolicy: 'main_agent',
      createdBy: 'tmm_main',
      createdAt: new Date(),
      updatedAt: new Date(),
      valueSummary: { personal: 0, workspace: 0, platform: 0, hasMine: false },
    });
    const created = await service.credentialManage(ctx, {
      ...baseArgs,
      action: 'create',
      type: 'generic',
      name: 'new_generic',
      description: 'x',
    });
    expect(created).toMatchObject({ created: true });
    expect(credentials.createForAgent).toHaveBeenCalledWith(
      expect.objectContaining({ isMainAgent: true, memberId: 'tmm_main' }),
      expect.objectContaining({ name: 'new_generic', type: 'generic' }),
    );
    expect(auditLogs.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'credential.definition.create' }),
    );

    credentials.updateForAgent.mockResolvedValue({
      id: 'mc_2',
      name: 'renamed',
      type: 'generic',
    });
    await service.credentialManage(ctx, {
      ...baseArgs,
      action: 'update',
      id: 'mc_2',
      name: 'renamed',
    });
    expect(auditLogs.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'credential.definition.update',
        metadata: expect.objectContaining({ changedFields: ['name'] }),
      }),
    );
  });

  it('credential_manage delete：发起用户确认门，确认后才删除（取消不删）', async () => {
    credentials.assertDefinitionManageableByAgent.mockResolvedValue({
      id: 'mc_2',
      name: 'new_generic',
      type: 'generic',
    });
    questions.createForPlatform.mockImplementation(
      async (
        _taskId: string,
        _q: unknown,
        opts: { onResolved: (resolved: unknown) => Promise<void> | void },
      ) => ({
        requestId: 'que_platform_1',
        onResolved: opts.onResolved,
      }),
    );

    const result = await service.credentialManage(ctx, {
      ...baseArgs,
      action: 'delete',
      id: 'mc_2',
    });
    expect(result).toMatchObject({
      status: 'pending_confirmation',
      requestId: 'que_platform_1',
    });
    expect(credentials.deleteForAgent).not.toHaveBeenCalled();

    const opts = questions.createForPlatform.mock.calls[0][2] as {
      teamId: string;
      requesterInstanceId: string;
      agentId: string;
      onResolved: (resolved: {
        answers: string[][] | null;
        actor: { type: string; id: string };
      }) => Promise<void>;
    };
    expect(opts).toMatchObject({
      teamId: 'tm_1',
      requesterInstanceId: 'tmm_main',
      agentId: 'a_pm',
    });

    // 取消：不删除
    await opts.onResolved({
      answers: [['取消']],
      actor: { type: 'user', id: 'u_main' },
    });
    expect(credentials.deleteForAgent).not.toHaveBeenCalled();

    // 确认：执行删除 + 写审计
    credentials.deleteForAgent.mockResolvedValue({ deleted: true });
    await opts.onResolved({
      answers: [['确认']],
      actor: { type: 'user', id: 'u_main' },
    });
    expect(credentials.deleteForAgent).toHaveBeenCalledWith(
      expect.objectContaining({ memberId: 'tmm_main', isMainAgent: true }),
      'mc_2',
    );
    expect(auditLogs.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'credential.definition.delete' }),
    );
  });
});
