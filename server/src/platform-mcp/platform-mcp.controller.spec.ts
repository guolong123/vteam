import {
  ConflictException,
  ForbiddenException,
  INestApplication,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter } from 'node:events';
import * as request from 'supertest';
import { WorkerTokenGuard } from '../workers/worker-token.guard';
import { ARTIFACT_CATEGORIES } from '../artifacts/artifacts.constants';
import { PlatformMcpController } from './platform-mcp.controller';
import { PlatformMcpService } from './platform-mcp.service';
import {
  secretCommandBudgetHeaderValue,
  SECRET_COMMAND_BUDGET_HEADER,
} from './platform-mcp.constants';
import { PlatformToolPermissionService } from './platform-tool-permission.service';
import { PrismaService } from '../prisma/prisma.service';
import { getTenantContext } from '../common/tenant/tenant-context';

/**
 * POST /api/v1/platform-mcp 端点测试（阶段 1，经 HTTP 层验证）。
 * - X-Worker-Token 鉴权（401/放行，WorkerTokenGuard，与用户 JWT 隔离）。
 * - 手写 JSON-RPC 四方法分发（计划 9 回退）：initialize / tools/list /
 *   tools/call / 未知 method；工具 handler 转发到 service 且 x-worker-id
 *   从 header 解析透传。
 * - 注意：WorkerTokenGuard 在 compile 时实例化，必须补 ConfigService mock
 *   （对齐 worker-events.controller.spec.ts 既有踩坑）。
 */
describe('PlatformMcpController (HTTP)', () => {
  let app: INestApplication;
  let toolPermission: { assertToolAllowed: jest.Mock };
  let prisma: {
    worker: { findUnique: jest.Mock };
    workspace: { findFirst: jest.Mock };
  };
  let service: {
    resolveToolCallerId: jest.Mock;
    resolveToolCallerWithContext: jest.Mock;
    resolveMemberBySession: jest.Mock;
    chatHistory: jest.Mock;
    memoryList: jest.Mock;
    doclib: jest.Mock;
    taskContext: jest.Mock;
    groupPost: jest.Mock;
    readFile: jest.Mock;
    notifyAgent: jest.Mock;
    submitArtifact: jest.Mock;
    teamView: jest.Mock;
    myProfile: jest.Mock;
    teamAddMember: jest.Mock;
    planComplete: jest.Mock;
    planFinalize: jest.Mock;
    planConfirm: jest.Mock;
    channelSend: jest.Mock;
    wecomReply: jest.Mock;
    taskCreate: jest.Mock;
    skillCreate: jest.Mock;
    memoryUpdate: jest.Mock;
    gitReposList: jest.Mock;
    hookRegister: jest.Mock;
    hookCancel: jest.Mock;
    secretCommand: jest.Mock;
    issueTransition: jest.Mock;
    taskTransition: jest.Mock;
  };

  /** 手写 JSON-RPC 端点：无需 Accept 头，直接 POST JSON 即可。 */
  const mcpPost = () =>
    request(app.getHttpServer())
      .post('/platform-mcp')
      .set('x-worker-token', 'dev-worker-token');

  const mcpPostWithoutToken = () =>
    request(app.getHttpServer())
      .post('/platform-mcp')
      .set('x-worker-id', 'w_0001');

  beforeEach(async () => {
    prisma = {
      worker: {
        findUnique: jest.fn().mockResolvedValue({ workspaceId: 'ws_default' }),
      },
      workspace: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    service = {
      resolveToolCallerId: jest.fn().mockResolvedValue('tmm_sender'),
      // selfSessionId → 成员（2026-11-17）：默认解析到 mbr_sender
      resolveMemberBySession: jest.fn().mockResolvedValue({
        sessionId: 's_1',
        memberId: 'mbr_sender',
        bound: false,
      }),
      resolveToolCallerWithContext: jest
        .fn()
        .mockImplementation(
          async (
            _ctx: unknown,
            args: { taskId?: string; teamId?: string },
          ) => ({
            callerId: 'tmm_sender',
            ...(args.taskId ? {} : {}),
            ...(args.teamId ? {} : {}),
          }),
        ),
      chatHistory: jest.fn().mockResolvedValue([]),
      memoryList: jest.fn().mockResolvedValue([]),
      doclib: jest.fn().mockResolvedValue({ artifacts: [] }),
      taskContext: jest.fn().mockResolvedValue({}),
      groupPost: jest
        .fn()
        .mockResolvedValue({ messageId: 'm_1', attachment: null }),
      readFile: jest.fn().mockResolvedValue({
        content: 'x',
        fileName: 'x.txt',
        fileRef: '/uploads/x.txt',
        source: 'archive',
      }),
      notifyAgent: jest.fn().mockResolvedValue({
        messageId: 'm_1',
        channelId: 'c_1',
        targetInstanceId: 'ta_tester',
        triggered: true,
        reason: 'ok',
        issueBound: false,
      }),
      submitArtifact: jest.fn().mockResolvedValue({
        artifactId: 'a_1',
        version: 1,
        status: 'created',
      }),
      teamView: jest.fn().mockResolvedValue({
        taskId: 't_1',
        members: [],
        planSummary: { total: 0, done: 0, pending: 0 },
      }),
      myProfile: jest.fn().mockResolvedValue({
        taskId: 't_1',
        instanceId: 'ta_sender',
        agentId: 'a_sender',
        name: '开发者',
        role: 'developer',
        alias: null,
        seq: 1,
        workDir: null,
        defaultModelId: null,
        effectivePermission: null,
        agentName: 'vteam-developer',
        promptSummary: 'x',
        promptTruncated: false,
      }),
      teamAddMember: jest.fn().mockResolvedValue({
        requestId: 'que_platform_0000000001',
        taskId: 't_1',
        agentId: 'a_developer',
        alias: '开发者-1',
      }),
      planComplete: jest.fn().mockResolvedValue({
        taskId: 't_1',
        status: 'completed',
        idempotent: false,
      }),
      planFinalize: jest.fn().mockResolvedValue({
        taskId: 't_1',
        status: 'approved',
        idempotent: false,
        action: 'finalize',
      }),
      planConfirm: jest.fn().mockResolvedValue({
        taskId: 't_1',
        status: 'executing',
        idempotent: false,
        action: 'confirm',
      }),
      channelSend: jest.fn().mockResolvedValue({
        content: [{ type: 'text', text: '已发送至渠道 nc_0001: hi' }],
      }),
      wecomReply: jest.fn().mockResolvedValue({
        content: [
          {
            type: 'text',
            text: '已回复企微用户 @张三 并同步到（任务/团队）群聊',
          },
        ],
      }),
      taskCreate: jest.fn().mockResolvedValue({ id: 't_new' }),
      skillCreate: jest.fn().mockResolvedValue({
        id: 'sk_0000000001',
        name: 'git-ops',
        enabled: false,
      }),
      memoryUpdate: jest.fn().mockResolvedValue({
        memoryId: 'me_0000000001',
        level: 'team',
        status: 'updated',
      }),
      gitReposList: jest.fn().mockResolvedValue({ repos: [] }),
      hookRegister: jest.fn().mockResolvedValue({
        hookId: 'hks_0000000001',
        status: 'pending',
        kind: 'time',
        dueAt: '2026-09-18T00:00:00.000Z',
        expiresAt: '2026-09-19T00:00:00.000Z',
      }),
      hookCancel: jest.fn().mockResolvedValue({
        hookId: 'hks_0000000001',
        status: 'cancelled',
      }),
      secretCommand: jest.fn(),
      issueTransition: jest.fn(),
      taskTransition: jest.fn(),
    };
    service.resolveToolCallerId = jest
      .fn()
      .mockResolvedValue('tmm_sender') as never;
    service.resolveToolCallerWithContext = jest
      .fn()
      .mockImplementation(
        async (_ctx: unknown, args: { taskId?: string; teamId?: string }) => ({
          callerId: 'tmm_sender',
        }),
      ) as never;
    toolPermission = {
      assertToolAllowed: jest.fn().mockResolvedValue(undefined),
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      controllers: [PlatformMcpController],
      providers: [
        { provide: PlatformMcpService, useValue: service },
        // 工具权限门（todo 3）：controller 在 handler 前调用；本 spec 聚焦 JSON-RPC
        // 分发/透传，权限门默认放行，拒绝路径由其专属 spec 覆盖。
        { provide: PlatformToolPermissionService, useValue: toolPermission },
        // guard 依赖 WORKER_TOKEN env；mock 返回 undefined → 落到默认 dev-worker-token
        { provide: ConfigService, useValue: { get: jest.fn(() => undefined) } },
        { provide: PrismaService, useValue: prisma },
        WorkerTokenGuard,
      ],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('M2 租户上下文（worker 空间注入）', () => {
    it('tools/call 在 worker 所属空间上下文中执行（handler 内 ALS 可见 workspaceId）', async () => {
      let captured: ReturnType<typeof getTenantContext> | undefined;
      service.taskContext.mockImplementation(() => {
        captured = getTenantContext();
        return { taskId: 't_0000000001' };
      });
      prisma.worker.findUnique.mockResolvedValue({ workspaceId: 'ws_a' });

      await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'task_context',
            arguments: { taskId: 't_0000000001' },
          },
        })
        .expect(200);

      expect(prisma.worker.findUnique).toHaveBeenCalledWith({
        where: { id: 'w_0001' },
        select: { workspaceId: true },
      });
      expect(captured?.workspaceId).toBe('ws_a');
      expect(captured?.userId).toBeUndefined();
      expect(captured?.mode).toBe('request');
    });

    it('未注册 workerId → 回落默认空间（保证旧行为可用）', async () => {
      let captured: ReturnType<typeof getTenantContext> | undefined;
      service.taskContext.mockImplementation(() => {
        captured = getTenantContext();
        return { taskId: 't_1' };
      });
      prisma.worker.findUnique.mockResolvedValue(null);

      await mcpPost()
        .set('x-worker-id', 'w_missing')
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'task_context', arguments: { taskId: 't_1' } },
        })
        .expect(200);

      expect(captured?.workspaceId).toBe('ws_default');
    });
  });

  describe('鉴权（WorkerTokenGuard）', () => {
    it('无 X-Worker-Token → 401 WORKER_TOKEN_INVALID', async () => {
      const res = await mcpPostWithoutToken()
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
        .expect(401);
      expect(res.body).toMatchObject({ code: 'WORKER_TOKEN_INVALID' });
    });

    it('非法 token → 401 WORKER_TOKEN_INVALID', async () => {
      const res = await request(app.getHttpServer())
        .post('/platform-mcp')
        .set('x-worker-token', 'wrong-token')
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
        .expect(401);
      expect(res.body).toMatchObject({ code: 'WORKER_TOKEN_INVALID' });
    });
  });

  describe('GET（SSE 流探测）', () => {
    it('带合法 token → 405 METHOD_NOT_ALLOWED（MCP 仅支持 POST 请求-响应）', async () => {
      const res = await request(app.getHttpServer())
        .get('/platform-mcp')
        .set('x-worker-token', 'dev-worker-token')
        .expect(405);

      expect(res.body).toMatchObject({
        code: 'METHOD_NOT_ALLOWED',
        message: '仅支持 POST（JSON-RPC over HTTP）',
      });
    });

    it('无 token → 401（guard 先拦，未走到 405 handler）', async () => {
      const res = await request(app.getHttpServer())
        .get('/platform-mcp')
        .expect(401);
      expect(res.body).toMatchObject({ code: 'WORKER_TOKEN_INVALID' });
    });
  });

  describe('initialize', () => {
    it('→ 200 + protocolVersion/capabilities/serverInfo', async () => {
      const res = await mcpPost()
        .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
        .expect(200);

      expect(res.body.jsonrpc).toBe('2.0');
      expect(res.body.id).toBe(1);
      expect(res.body.result.protocolVersion).toBe('2025-03-26');
      expect(res.body.result.capabilities).toMatchObject({
        tools: { listChanged: false },
      });
      expect(res.body.result.serverInfo).toMatchObject({
        name: 'vteam',
        version: '1.0.0',
      });
    });
  });

  describe('tools/list', () => {
    it('→ 返回 42 个工具（含 notify_agent/submit_artifact + 5 个 issue_* + task_transition + question_confirm + memory_save/memory_list/memory_update + memory_archive/memory_merge + team_view/my_profile + team_add_member + plan_complete/plan_finalize/plan_confirm + channel_send + wecom_reply + task_create + skill_create/skill_list/skill_get/skill_update/skill_delete + git_repos_list + hook_register + hook_cancel + secret_command + feedback_report/feedback_list + tool_schema；自造 plan 域 5 工具已下线，plan_complete 为完工闭环）且 inputSchema 为 JSON Schema', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
        .expect(200);

      const tools = res.body.result.tools as Array<{
        name: string;
        description: string;
        inputSchema: {
          type: string;
          properties: Record<string, unknown>;
          required: string[];
        };
      }>;
      const names = tools.map((t) => t.name);
      expect(names).toEqual([
        'chat_history',
        'doclib',
        'task_context',
        'group_post',
        'read_file',
        'notify_agent',
        'submit_artifact',
        'issue_create',
        'issue_list',
        'issue_get',
        'issue_update',
        'issue_transition',
        'task_transition',
        'question_confirm',
        'memory_save',
        'memory_update',
        'memory_list',
        'memory_archive',
        'memory_merge',
        'my_groups',
        'team_view',
        'my_profile',
        'team_add_member',
        'plan_complete',
        'plan_finalize',
        'plan_confirm',
        'todo',
        'channel_send',
        'wecom_reply',
        'task_create',
        'skill_create',
        'skill_list',
        'skill_get',
        'skill_update',
        'skill_delete',
        'git_repos_list',
        'hook_register',
        'hook_cancel',
        'secret_command',
        'feedback_report',
        'feedback_list',
        'tool_schema',
      ]);

      for (const tool of tools) {
        expect(tool.description).toEqual(expect.any(String));
        if (tool.name === 'channel_send') {
          expect(tool.inputSchema).toMatchObject({
            type: 'object',
            properties: expect.objectContaining({ target: { type: 'string' } }),
          });
          continue;
        }
        if (tool.name === 'wecom_reply') {
          expect(tool.inputSchema).toMatchObject({
            type: 'object',
            properties: expect.objectContaining({ teamId: { type: 'string' } }),
          });
          continue;
        }
        if (tool.name === 'my_groups') {
          // 只列「我」所属的群：schema 只有可选 selfInstanceId，无 taskId/teamId
          expect(tool.inputSchema).toMatchObject({
            type: 'object',
            properties: expect.objectContaining({
              selfInstanceId: { type: 'string' },
            }),
          });
          continue;
        }
        if (tool.name === 'tool_schema') {
          expect(tool.inputSchema).toMatchObject({
            type: 'object',
            properties: expect.objectContaining({ name: { type: 'string' } }),
          });
          continue;
        }
        if (tool.name === 'skill_list') {
          expect(tool.inputSchema).toMatchObject({
            type: 'object',
            properties: expect.objectContaining({ name: { type: 'string' } }),
          });
          continue;
        }
        if (
          tool.name === 'skill_get' ||
          tool.name === 'skill_update' ||
          tool.name === 'skill_delete'
        ) {
          // 技能管理工具按 id 定位业务对象；上下文字段可选但必须存在，供统一权限门解析调用方
          expect(tool.inputSchema).toMatchObject({
            type: 'object',
            properties: expect.objectContaining({ id: { type: 'string' } }),
          });
          continue;
        }
        expect(tool.inputSchema).toMatchObject({
          type: 'object',
          properties: expect.objectContaining({ taskId: { type: 'string' } }),
        });
      }
      // 必填字段派生：chat_history taskId/teamId 双可选（refine 保证至少传一个），sinceId/limit 可选
      const chatHistory = tools.find((t) => t.name === 'chat_history')!;
      expect(chatHistory.inputSchema.required).toEqual([]);
      expect(chatHistory.inputSchema.properties.limit).toEqual({
        type: 'number',
      });
      // H3：DM 模式实例级绑定——selfInstanceId 可选（群聊兼容），DM 传 teamMemberId 时必填由服务层 403
      expect(chatHistory.inputSchema.properties.selfInstanceId).toEqual({
        type: 'string',
      });
      // group_post：content 必填；selfInstanceId 已可选（成员 id 可省略，平台按会话推断）
      const groupPost = tools.find((t) => t.name === 'group_post')!;
      expect(groupPost.inputSchema.required).toEqual(['content']);
      expect(groupPost.inputSchema.properties.selfInstanceId).toEqual({
        type: 'string',
      });
      // notify_agent：targetInstanceId/content 必填；selfInstanceId 已可选（同上）
      // + issueId 可选（统一派发返回契约 todo 3）
      const notifyAgent = tools.find((t) => t.name === 'notify_agent')!;
      expect(notifyAgent.inputSchema.required).toEqual([
        'targetInstanceId',
        'content',
      ]);
      expect(notifyAgent.inputSchema.properties.issueId).toEqual({
        type: 'string',
      });
      // submit_artifact：taskId/type/title 必填（selfInstanceId 已可选），content/fileRef/category 可选；
      // type/category 为枚举：schema 附带 enum 取值全集（缺陷 4：此前塌成裸 string，
      // 合法取值只能从运行时校验报错里得知）
      const submitArtifact = tools.find((t) => t.name === 'submit_artifact')!;
      expect(submitArtifact.inputSchema.required).toEqual([
        'taskId',
        'type',
        'title',
      ]);
      expect(submitArtifact.inputSchema.properties.type).toEqual({
        type: 'string',
        enum: ['text', 'doc', 'file'],
      });
      expect(submitArtifact.inputSchema.properties.category).toEqual({
        type: 'string',
        enum: ARTIFACT_CATEGORIES,
      });
      // issue_create：taskId/selfInstanceId/title 必填，description/tags/assigneeInstanceId 可选；tags 数组归为 array
      const issueCreate = tools.find((t) => t.name === 'issue_create')!;
      expect(issueCreate.inputSchema.required).toEqual(['taskId', 'title']);
      expect(issueCreate.inputSchema.properties.tags).toEqual({
        type: 'array',
      });
      expect(issueCreate.inputSchema.properties.description).toEqual({
        type: 'string',
      });
      expect(issueCreate.inputSchema.properties.assigneeInstanceId).toEqual({
        type: 'string',
      });
      // issue_transition：taskId/selfInstanceId/issueId/action 全必填；action 为枚举（附带取值全集）
      const issueTransition = tools.find((t) => t.name === 'issue_transition')!;
      expect(issueTransition.inputSchema.required).toEqual([
        'taskId',
        'issueId',
        'action',
      ]);
      expect(issueTransition.inputSchema.properties.action).toEqual({
        type: 'string',
        enum: ['start', 'resolve', 'close', 'reopen', 'reject'],
      });
      // question_confirm：selfInstanceId/requestId/kind 必填，taskId/teamId 双可选
      // （双作用域：任务级传 taskId / 团队级请求如团队增员确认传 teamId）
      const questionConfirm = tools.find((t) => t.name === 'question_confirm')!;
      expect(questionConfirm.inputSchema.required).toEqual([
        'requestId',
        'kind',
      ]);
      expect(questionConfirm.inputSchema.properties.teamId).toEqual({
        type: 'string',
      });
      expect(questionConfirm.inputSchema.properties.taskId).toEqual({
        type: 'string',
      });
      // memory_save：selfInstanceId/level/content 必填，taskId/teamId 双可选，tags 可选；level 为枚举（附带取值全集）
      const memorySave = tools.find((t) => t.name === 'memory_save')!;
      expect(memorySave.inputSchema.required).toEqual(['level', 'content']);
      expect(memorySave.inputSchema.properties.level).toEqual({
        type: 'string',
        enum: ['team', 'role', 'global'],
      });
      expect(memorySave.inputSchema.properties.tags).toEqual({ type: 'array' });
      // 2026-09-30：autoInject 可选布尔（单条记忆的自动注入开关，默认 false）
      expect(memorySave.inputSchema.properties.autoInject).toEqual({
        type: 'boolean',
      });
      expect(memorySave.inputSchema.required).not.toContain('autoInject');
      // memory_list：taskId/teamId 双可选，query/level/tags/limit 可选
      const memoryList = tools.find((t) => t.name === 'memory_list')!;
      expect(memoryList.inputSchema.required).toEqual([]);
      expect(memoryList.inputSchema.properties.limit).toEqual({
        type: 'number',
      });
      /**
       * 回归（2026-11-17 线上实测）：memory_list 原先**没有**身份字段，但多会话 worker
       * 上归属校验会报「请显式传 selfInstanceId」—— 传了却被 zod strip 掉，形成死循环。
       * 身份字段必须真实存在于 schema 里，agent 才有解。
       */
      expect(memoryList.inputSchema.properties.selfInstanceId).toEqual({
        type: 'string',
      });
      expect(memoryList.inputSchema.properties.selfSessionId).toEqual({
        type: 'string',
      });
      // memory_update：selfInstanceId/memoryId 必填，taskId/teamId 双可选，content/description/tags 可选（至少一个）
      const memoryUpdate = tools.find((t) => t.name === 'memory_update')!;
      expect(memoryUpdate.inputSchema.required).toEqual(['memoryId']);
      expect(memoryUpdate.inputSchema.properties.memoryId).toEqual({
        type: 'string',
      });
      expect(memoryUpdate.inputSchema.properties.tags).toEqual({
        type: 'array',
      });
      // team_view（task-4）：taskId/teamId 双可选（至少一个，service 校验）+ externalUserName 可选
      const teamView = tools.find((t) => t.name === 'team_view')!;
      expect(teamView.inputSchema.required).toEqual([]);
      expect(teamView.inputSchema.properties.taskId).toEqual({
        type: 'string',
      });
      expect(teamView.inputSchema.properties.teamId).toEqual({
        type: 'string',
      });
      expect(teamView.inputSchema.properties.externalUserName).toEqual({
        type: 'string',
      });
      // my_profile：taskId/selfInstanceId 全必填
      const myProfile = tools.find((t) => t.name === 'my_profile')!;
      expect(myProfile.inputSchema.required).toEqual(['taskId']);
      expect(myProfile.inputSchema.properties.selfInstanceId).toEqual({
        type: 'string',
      });
      // plan_complete：taskId/selfInstanceId 全必填
      const planComplete = tools.find((t) => t.name === 'plan_complete')!;
      expect(planComplete.inputSchema.required).toEqual(['taskId']);
      expect(planComplete.inputSchema.properties.selfInstanceId).toEqual({
        type: 'string',
      });
      // team_add_member：team-free —— taskId/teamId 双可选，selfInstanceId/agentId 必填，alias/workDir 可选
      const teamAddMember = tools.find((t) => t.name === 'team_add_member')!;
      expect(teamAddMember.inputSchema.required).toEqual(['agentId']);
      expect(teamAddMember.inputSchema.properties.taskId).toEqual({
        type: 'string',
      });
      expect(teamAddMember.inputSchema.properties.teamId).toEqual({
        type: 'string',
      });
      expect(teamAddMember.inputSchema.properties.alias).toEqual({
        type: 'string',
      });
      expect(teamAddMember.inputSchema.properties.workDir).toEqual({
        type: 'string',
      });
      const channelSend = tools.find((t) => t.name === 'channel_send')!;
      // text 按 msgtype 条件必填（refine 校验），JSON Schema 层只强制 target
      expect(channelSend.inputSchema.required).toEqual(['target']);
      expect(channelSend.inputSchema.properties.target).toEqual({
        type: 'string',
      });
      expect(channelSend.inputSchema.properties.text).toEqual({
        type: 'string',
      });
      // 企微 webhook 的 8 种消息类型都可在 channel_send 显式选择
      const msgtypeProp = channelSend.inputSchema.properties.msgtype as {
        enum?: string[];
      };
      expect(msgtypeProp.enum).toEqual(
        expect.arrayContaining([
          'text',
          'markdown',
          'markdown_v2',
          'image',
          'news',
          'file',
          'voice',
          'template_card',
        ]),
      );
      expect(channelSend.inputSchema.properties.media).toBeDefined();
      expect(channelSend.inputSchema.properties.articles).toBeDefined();
      // task_create：selfInstanceId/title 必填（团队由会话解析），taskId/teamId 双可选
      const taskCreate = tools.find((t) => t.name === 'task_create')!;
      expect(taskCreate.inputSchema.required).toEqual(['title']);
      expect(taskCreate.inputSchema.properties.title).toEqual({
        type: 'string',
      });
      // skill_create：selfInstanceId/name/content 必填，taskId/teamId 双可选，description 可选
      const skillCreate = tools.find((t) => t.name === 'skill_create')!;
      expect(skillCreate.inputSchema.required).toEqual(['name', 'content']);
      expect(skillCreate.inputSchema.properties.content).toEqual({
        type: 'string',
      });
      expect(skillCreate.inputSchema.properties.description).toEqual({
        type: 'string',
      });
      // git_repos_list：全部参数可选（selfInstanceId 已可选；taskId/teamId 双可选）
      const gitReposList = tools.find((t) => t.name === 'git_repos_list')!;
      expect(gitReposList.inputSchema.required ?? []).toEqual([]);
      expect(gitReposList.inputSchema.properties.taskId).toEqual({
        type: 'string',
      });
      // chat_history DM：teamMemberId 可选（传即 DM 模式），仍无必填
      expect(chatHistory.inputSchema.properties.teamMemberId).toEqual({
        type: 'string',
      });
      // hook_register：selfInstanceId/kind/wakeText 必填，taskId/teamId 双可选；kind 为枚举（附带取值全集）
      const hookRegister = tools.find((t) => t.name === 'hook_register')!;
      expect(hookRegister.inputSchema.required).toEqual(['kind', 'wakeText']);
      expect(hookRegister.inputSchema.properties.kind).toEqual({
        type: 'string',
        enum: ['time', 'all_idle'],
      });
      expect(hookRegister.inputSchema.properties.delayMs).toEqual({
        type: 'number',
      });
      expect(hookRegister.inputSchema.properties.taskId).toEqual({
        type: 'string',
      });
      // hook_cancel：selfInstanceId 必填，taskId/teamId 双可选，hookId/dedupKey 双可选（至少一个由 refine 保证）
      const hookCancel = tools.find((t) => t.name === 'hook_cancel')!;
      expect(hookCancel.inputSchema.required ?? []).toEqual([]);
      expect(hookCancel.inputSchema.properties.hookId).toEqual({
        type: 'string',
      });
      expect(hookCancel.inputSchema.properties.dedupKey).toEqual({
        type: 'string',
      });
    });
  });

  describe('tools/call', () => {
    it('chat_history → service.chatHistory 携带 header 解析的 workerId + taskId', async () => {
      service.chatHistory.mockResolvedValue({
        items: [
          {
            id: 'm_0000000001',
            senderType: 'user',
            senderId: 'u_1',
            text: '你好',
            createdAt: '2026-08-07T00:00:00.000Z',
          },
        ],
        truncated: false,
        total: 1,
        nextBeforeId: null,
      });

      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'chat_history',
            arguments: { taskId: 't_0000000001' },
          },
        })
        .expect(200);

      expect(service.chatHistory).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        { taskId: 't_0000000001' },
      );
      // handler 把结果 JSON.stringify 后作为 text 内容返回
      const text = res.body.result.content[0].text as string;
      expect(JSON.parse(text)).toEqual({
        items: [
          {
            id: 'm_0000000001',
            senderType: 'user',
            senderId: 'u_1',
            text: '你好',
            createdAt: '2026-08-07T00:00:00.000Z',
          },
        ],
        truncated: false,
        total: 1,
        nextBeforeId: null,
      });
    });

    it('chat_history sinceId/limit → 透传到 service', async () => {
      await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'chat_history',
            arguments: { taskId: 't_1', sinceId: 'm_10', limit: 20 },
          },
        })
        .expect(200);

      expect(service.chatHistory).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        { taskId: 't_1', sinceId: 'm_10', limit: 20 },
      );
    });

    it('wecom_reply teamId → 团队门校验后 handler 收到 teamId', async () => {
      service.resolveToolCallerWithContext.mockResolvedValue({
        callerId: 'tmm_sender',
      });
      service.wecomReply.mockResolvedValue({
        content: [{ type: 'text', text: '已回复企微用户' }],
      });

      await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 31,
          method: 'tools/call',
          params: {
            name: 'wecom_reply',
            arguments: {
              teamId: 'tm_1',
              selfInstanceId: 'tmm_sender',
              text: 'hello',
            },
          },
        })
        .expect(200);

      expect(service.resolveToolCallerWithContext).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        {
          teamId: 'tm_1',
          selfInstanceId: 'tmm_sender',
          text: 'hello',
        },
      );
      expect(service.wecomReply).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        {
          teamId: 'tm_1',
          selfInstanceId: 'tmm_sender',
          text: 'hello',
        },
      );
    });

    it('wecom_reply 旧 taskId 参数被剥离且不再返回旧 400 文案', async () => {
      service.wecomReply.mockResolvedValue({
        content: [
          { type: 'text', text: '发送失败: 无法解析团队上下文（请传 teamId）' },
        ],
      });

      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 32,
          method: 'tools/call',
          params: {
            name: 'wecom_reply',
            arguments: { taskId: 'tm_1', text: 'legacy' },
          },
        })
        .expect(200);

      const payload = JSON.parse(res.body.result.content[0].text as string);
      expect(payload.content[0].text).not.toContain(
        '团队会话请传 teamId，不要传 taskId',
      );
      expect(service.wecomReply).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        { text: 'legacy' },
      );
    });

    it('group_post → service.groupPost 收到 content/fileRef/selfInstanceId', async () => {
      await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'group_post',
            arguments: {
              taskId: 't_1',
              content: '结论',
              fileRef: '/uploads/a.pdf',
              selfInstanceId: 'ta_tester',
            },
          },
        })
        .expect(200);

      expect(service.groupPost).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        {
          taskId: 't_1',
          content: '结论',
          fileRef: '/uploads/a.pdf',
          selfInstanceId: 'ta_tester',
        },
      );
    });

    it('read_file → service.readFile 收到 taskId/fileRef/maxBytes', async () => {
      await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'read_file',
            arguments: {
              taskId: 't_1',
              fileRef: '/uploads/a.pdf',
              maxBytes: 1024,
            },
          },
        })
        .expect(200);

      expect(service.readFile).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        { taskId: 't_1', fileRef: '/uploads/a.pdf', maxBytes: 1024 },
      );
    });

    it('notify_agent → service.notifyAgent 收到 taskId/selfInstanceId/targetInstanceId/content', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'notify_agent',
            arguments: {
              taskId: 't_1',
              targetInstanceId: 'ta_tester',
              content: '请查看',
              selfInstanceId: 'ta_product',
            },
          },
        })
        .expect(200);

      expect(service.notifyAgent).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        {
          taskId: 't_1',
          targetInstanceId: 'ta_tester',
          content: '请查看',
          selfInstanceId: 'ta_product',
        },
      );
      const text = res.body.result.content[0].text as string;
      expect(JSON.parse(text)).toEqual({
        messageId: 'm_1',
        channelId: 'c_1',
        targetInstanceId: 'ta_tester',
        triggered: true,
        reason: 'ok',
        issueBound: false,
      });
    });

    it('group_post completion → 同时校验 chat.post 与 chat.notify 权限并透传', async () => {
      service.groupPost.mockResolvedValueOnce({
        messageId: 'm_1',
        channelId: 'c_1',
        attachment: null,
        completion: {
          targetInstanceId: 'ta_main',
          type: 'answer',
          stage: 'end',
          reason: 'join-pending',
        },
      });
      const completion = {
        targetInstanceId: 'ta_main',
        type: 'answer' as const,
        stage: 'end' as const,
      };
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'group_post',
            arguments: {
              taskId: 't_1',
              content: '已完成',
              selfInstanceId: 'ta_product',
              completion,
            },
          },
        })
        .expect(200);

      expect(service.groupPost).toHaveBeenCalledWith(
        expect.objectContaining({ workerId: 'w_0001' }),
        {
          taskId: 't_1',
          content: '已完成',
          selfInstanceId: 'ta_product',
          completion,
        },
      );
      expect(toolPermission.assertToolAllowed).toHaveBeenNthCalledWith(
        1,
        'tmm_sender',
        'group_post',
      );
      expect(toolPermission.assertToolAllowed).toHaveBeenNthCalledWith(
        2,
        'tmm_sender',
        'notify_agent',
      );
      expect(
        JSON.parse(res.body.result.content[0].text as string),
      ).toMatchObject({
        completion: { reason: 'join-pending', stage: 'end' },
      });
    });

    it('group_post completion 缺 chat.notify 权限 → 403 且不落群消息', async () => {
      toolPermission.assertToolAllowed.mockImplementation(
        async (_caller: string, tool: string) => {
          if (tool === 'notify_agent') {
            throw new ForbiddenException('chat.notify denied');
          }
        },
      );
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/call',
          params: {
            name: 'group_post',
            arguments: {
              taskId: 't_1',
              content: '不应发布',
              selfInstanceId: 'ta_product',
              completion: { targetInstanceId: 'ta_main', stage: 'end' },
            },
          },
        })
        .expect(200);

      expect(res.body.error.code).toBe(-32003);
      expect(service.groupPost).not.toHaveBeenCalled();
    });

    it('submit_artifact → service.submitArtifact 收到 taskId/selfInstanceId/type/title/content', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'submit_artifact',
            arguments: {
              taskId: 't_1',
              type: 'text',
              title: '实现说明',
              content: '已完成',
              selfInstanceId: 'ta_tester',
            },
          },
        })
        .expect(200);

      expect(service.submitArtifact).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        {
          taskId: 't_1',
          type: 'text',
          title: '实现说明',
          content: '已完成',
          selfInstanceId: 'ta_tester',
        },
      );
      const text = res.body.result.content[0].text as string;
      expect(JSON.parse(text)).toEqual({
        artifactId: 'a_1',
        version: 1,
        status: 'created',
      });
    });

    it('submit_artifact 带 category → service.submitArtifact 收到 category（透传）', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 111,
          method: 'tools/call',
          params: {
            name: 'submit_artifact',
            arguments: {
              taskId: 't_1',
              type: 'text',
              title: '登录用例',
              content: '用例正文',
              category: '测试用例',
              selfInstanceId: 'ta_tester',
            },
          },
        })
        .expect(200);

      expect(service.submitArtifact).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        {
          taskId: 't_1',
          type: 'text',
          title: '登录用例',
          content: '用例正文',
          category: '测试用例',
          selfInstanceId: 'ta_tester',
        },
      );
      const text = res.body.result.content[0].text as string;
      expect(JSON.parse(text)).toEqual({
        artifactId: 'a_1',
        version: 1,
        status: 'created',
      });
    });

    it('team_view → service.teamView 收到 workerId + taskId（只读，无 selfInstanceId）', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: { name: 'team_view', arguments: { taskId: 't_1' } },
        })
        .expect(200);

      expect(service.teamView).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        { taskId: 't_1' },
      );
      const text = res.body.result.content[0].text as string;
      expect(JSON.parse(text)).toEqual({
        taskId: 't_1',
        members: [],
        planSummary: { total: 0, done: 0, pending: 0 },
      });
    });

    it('my_profile → service.myProfile 收到 taskId/selfInstanceId', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/call',
          params: {
            name: 'my_profile',
            arguments: { taskId: 't_1', selfInstanceId: 'ta_sender' },
          },
        })
        .expect(200);

      expect(service.myProfile).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        { taskId: 't_1', selfInstanceId: 'ta_sender' },
      );
      const text = res.body.result.content[0].text as string;
      expect(JSON.parse(text)).toMatchObject({
        taskId: 't_1',
        instanceId: 'ta_sender',
        promptTruncated: false,
      });
    });

    it('team_add_member → service.teamAddMember 收到 taskId/selfInstanceId/agentId/alias/workDir', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 16,
          method: 'tools/call',
          params: {
            name: 'team_add_member',
            arguments: {
              taskId: 't_1',
              selfInstanceId: 'ta_main',
              agentId: 'a_developer',
              alias: '开发者-2',
              workDir: '/data/vteam-worker/dev2',
            },
          },
        })
        .expect(200);

      expect(service.teamAddMember).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        {
          taskId: 't_1',
          selfInstanceId: 'ta_main',
          agentId: 'a_developer',
          alias: '开发者-2',
          workDir: '/data/vteam-worker/dev2',
        },
      );
      const text = res.body.result.content[0].text as string;
      expect(JSON.parse(text)).toEqual({
        requestId: 'que_platform_0000000001',
        taskId: 't_1',
        agentId: 'a_developer',
        alias: '开发者-1',
      });
    });

    it('plan_complete → service.planComplete 收到 taskId/selfInstanceId', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 18,
          method: 'tools/call',
          params: {
            name: 'plan_complete',
            arguments: {
              taskId: 't_1',
              selfInstanceId: 'ta_main',
            },
          },
        })
        .expect(200);

      expect(service.planComplete).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        {
          taskId: 't_1',
          selfInstanceId: 'ta_main',
        },
      );
      const text = res.body.result.content[0].text as string;
      expect(JSON.parse(text)).toEqual({
        taskId: 't_1',
        status: 'completed',
        idempotent: false,
      });
    });

    it('plan_finalize → service.planFinalize 收到 taskId/selfInstanceId', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 118,
          method: 'tools/call',
          params: {
            name: 'plan_finalize',
            arguments: { taskId: 't_1', selfInstanceId: 'ta_main' },
          },
        })
        .expect(200);

      expect(service.planFinalize).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        { taskId: 't_1', selfInstanceId: 'ta_main' },
      );
      const text = res.body.result.content[0].text as string;
      expect(JSON.parse(text)).toEqual({
        taskId: 't_1',
        status: 'approved',
        idempotent: false,
        action: 'finalize',
      });
    });

    it('plan_confirm → service.planConfirm 收到 taskId/selfInstanceId', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 119,
          method: 'tools/call',
          params: {
            name: 'plan_confirm',
            arguments: { taskId: 't_1', selfInstanceId: 'ta_main' },
          },
        })
        .expect(200);

      expect(service.planConfirm).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        { taskId: 't_1', selfInstanceId: 'ta_main' },
      );
      const text = res.body.result.content[0].text as string;
      expect(JSON.parse(text)).toEqual({
        taskId: 't_1',
        status: 'executing',
        idempotent: false,
        action: 'confirm',
      });
    });

    it('skill_create → service.skillCreate 收到 taskId/selfInstanceId/name/content', async () => {
      const content =
        '---\nname: git-ops\ndescription: Git ops\n---\n# Git Ops\n';
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 18,
          method: 'tools/call',
          params: {
            name: 'skill_create',
            arguments: {
              taskId: 't_1',
              selfInstanceId: 'ta_main',
              name: 'git-ops',
              content,
            },
          },
        })
        .expect(200);

      expect(service.skillCreate).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        {
          taskId: 't_1',
          selfInstanceId: 'ta_main',
          name: 'git-ops',
          content,
        },
      );
      const text = res.body.result.content[0].text as string;
      expect(JSON.parse(text)).toEqual({
        id: 'sk_0000000001',
        name: 'git-ops',
        enabled: false,
      });
    });

    it('memory_update → service.memoryUpdate 收到 taskId/selfInstanceId/memoryId/content', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 19,
          method: 'tools/call',
          params: {
            name: 'memory_update',
            arguments: {
              taskId: 't_1',
              selfInstanceId: 'ta_main',
              memoryId: 'me_0000000001',
              content: '新版经验',
            },
          },
        })
        .expect(200);

      expect(service.memoryUpdate).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        {
          taskId: 't_1',
          selfInstanceId: 'ta_main',
          memoryId: 'me_0000000001',
          content: '新版经验',
        },
      );
      const text = res.body.result.content[0].text as string;
      expect(JSON.parse(text)).toEqual({
        memoryId: 'me_0000000001',
        level: 'team',
        status: 'updated',
      });
    });

    it('git_repos_list → service.gitReposList 收到 taskId/selfInstanceId', async () => {
      service.gitReposList.mockResolvedValue({
        repos: [
          {
            id: 'gro_0000000001',
            repoUrl: 'git@gitee.com:xishuhq/test-repo',
            credentialName: 'gitee-main',
            authType: 'ssh_key',
            fingerprint: 'ssh-rsa AAAA****',
            permission: 'read',
            effect: 'allow',
          },
        ],
      });
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 20,
          method: 'tools/call',
          params: {
            name: 'git_repos_list',
            arguments: {
              taskId: 't_1',
              selfInstanceId: 'tmm_dev1',
            },
          },
        })
        .expect(200);

      expect(service.gitReposList).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        {
          taskId: 't_1',
          selfInstanceId: 'tmm_dev1',
        },
      );
      const text = res.body.result.content[0].text as string;
      expect(JSON.parse(text)).toEqual({
        repos: [
          {
            id: 'gro_0000000001',
            repoUrl: 'git@gitee.com:xishuhq/test-repo',
            credentialName: 'gitee-main',
            authType: 'ssh_key',
            fingerprint: 'ssh-rsa AAAA****',
            permission: 'read',
            effect: 'allow',
          },
        ],
      });
    });

    it('chat_history DM → service.chatHistory 收到 teamMemberId', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 21,
          method: 'tools/call',
          params: {
            name: 'chat_history',
            arguments: {
              taskId: 't_1',
              teamMemberId: 'tmm_dev1',
            },
          },
        })
        .expect(200);

      expect(service.chatHistory).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        {
          taskId: 't_1',
          teamMemberId: 'tmm_dev1',
        },
      );
      expect(res.body.result.content).toBeDefined();
    });

    /**
     * selfSessionId（2026-11-17）：opencode 不向 MCP 透传会话身份，请求头只能承载
     * worker 级常量 ⇒ 会话身份由 agent 带入。平台据此精确反查成员，再复用既有归属链路。
     */
    it('selfSessionId → 反查出成员并回填 selfInstanceId（handler 收到成员 id）', async () => {
      await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 31,
          method: 'tools/call',
          params: {
            name: 'group_post',
            arguments: {
              content: 'hello',
              selfSessionId: 's_0000000057',
            },
          },
        })
        .expect(200);

      expect(service.resolveMemberBySession).toHaveBeenCalledWith(
        's_0000000057',
        { bindMemberId: undefined },
      );
      // 成员级身份会被归一成「目标团队内的席位」，下游仍按席位语义使用
      expect(service.groupPost).toHaveBeenCalledWith(
        expect.objectContaining({ workerId: 'w_0001' }),
        expect.objectContaining({
          selfInstanceId: 'tmm_sender',
          content: 'hello',
        }),
      );
    });

    it('memory_list 接受 selfSessionId（回归：此前 schema 无该字段，传了被 strip → 死循环）', async () => {
      await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 35,
          method: 'tools/call',
          params: {
            name: 'memory_list',
            arguments: { teamId: 'tm_1', selfSessionId: 's_1' },
          },
        })
        .expect(200);

      expect(service.memoryList).toHaveBeenCalledWith(
        expect.objectContaining({ workerId: 'w_0001' }),
        expect.objectContaining({
          teamId: 'tm_1',
          selfSessionId: 's_1',
          // 归一为席位（mbr_ → 目标团队内的 tmm_）
          selfInstanceId: 'tmm_sender',
        }),
      );
    });

    it('selfSessionId 指向不存在的会话 → 403（提示首次会话改传 selfInstanceId）', async () => {
      service.resolveMemberBySession.mockResolvedValue(null);
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 32,
          method: 'tools/call',
          params: {
            name: 'group_post',
            arguments: {
              content: 'hi',
              selfSessionId: 's_does_not_exist',
            },
          },
        })
        .expect(200);

      expect(res.body.error.code).toBe(-32003);
      expect(res.body.error.message).toContain('不存在该会话');
      expect(service.groupPost).not.toHaveBeenCalled();
    });

    it('会话存在但未绑成员且未传 selfInstanceId → 403（提示补成员 id 完成绑定）', async () => {
      service.resolveMemberBySession.mockResolvedValue({
        sessionId: 's_1',
        memberId: null,
        bound: false,
      });
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 33,
          method: 'tools/call',
          params: {
            name: 'group_post',
            arguments: { content: 'hi', selfSessionId: 's_1' },
          },
        })
        .expect(200);

      expect(res.body.error.code).toBe(-32003);
      expect(res.body.error.message).toContain('尚未绑定平台成员');
      expect(service.groupPost).not.toHaveBeenCalled();
    });

    it('会话解析出的成员与显式 selfInstanceId 不一致 → 403（拒绝模糊身份）', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 34,
          method: 'tools/call',
          params: {
            name: 'group_post',
            arguments: {
              content: 'hi',
              selfSessionId: 's_1',
              selfInstanceId: 'mbr_other',
            },
          },
        })
        .expect(200);

      expect(res.body.error.code).toBe(-32003);
      expect(res.body.error.message).toContain('不一致');
      expect(service.groupPost).not.toHaveBeenCalled();
    });

    it('channel_send → service.channelSend 收到 target/text', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 17,
          method: 'tools/call',
          params: {
            name: 'channel_send',
            arguments: { target: 'nc_0001', text: 'hello' },
          },
        })
        .expect(200);

      expect(service.channelSend).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        { target: 'nc_0001', text: 'hello' },
      );
      const text = res.body.result.content[0].text as string;
      expect(JSON.parse(text)).toMatchObject({
        content: [
          { type: 'text', text: expect.stringContaining('已发送至渠道') },
        ],
      });
    });

    it('未知工具 → 200 + error -32602 Unknown tool（不触达 service）', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'no_such_tool', arguments: {} },
        })
        .expect(200);

      expect(res.body.error.code).toBe(-32602);
      expect(res.body.error.message).toContain('Unknown tool: no_such_tool');
      expect(service.chatHistory).not.toHaveBeenCalled();
    });

    it('双空上下文不再 -32602：回填可解析 → handler 以回填 ids 执行', async () => {
      service.resolveToolCallerWithContext.mockResolvedValue({
        callerId: 'tmm_sender',
        taskId: 't_backfilled',
      });

      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: { name: 'chat_history', arguments: {} },
        })
        .expect(200);

      expect(res.body.error).toBeUndefined();
      expect(service.chatHistory).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        { taskId: 't_backfilled' },
      );
    });

    it('双空上下文回填不到 → 403 PLATFORM_MCP_TOOL_NOT_PERMITTED（fail-closed，非 -32602）', async () => {
      service.resolveToolCallerWithContext.mockRejectedValue(
        new ForbiddenException({
          code: 'PLATFORM_MCP_TOOL_NOT_PERMITTED',
          message: '无法解析调用方身份',
        }),
      );

      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 81,
          method: 'tools/call',
          params: { name: 'chat_history', arguments: {} },
        })
        .expect(200);

      expect(res.body.error.code).toBe(-32003);
      expect(res.body.error.message).toContain(
        'PLATFORM_MCP_TOOL_NOT_PERMITTED',
      );
      expect(service.chatHistory).not.toHaveBeenCalled();
    });

    it('显式 taskId 透传不变：回填不覆盖已传 ids（mutation：删合并行则回填测试失败）', async () => {
      service.resolveToolCallerWithContext.mockResolvedValue({
        callerId: 'tmm_sender',
        taskId: 't_backfilled',
      });

      await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 82,
          method: 'tools/call',
          params: {
            name: 'chat_history',
            arguments: { taskId: 't_explicit' },
          },
        })
        .expect(200);

      expect(service.chatHistory).toHaveBeenCalledWith(
        // handler ctx 现额外携带 resolvedContext（回填溯源）——断言只锚定 workerId
        expect.objectContaining({ workerId: 'w_0001' }),
        { taskId: 't_explicit' },
      );
    });

    it('service 抛错（归属校验 403）→ 200 + error（含业务 message）', async () => {
      service.chatHistory.mockRejectedValue(
        new ForbiddenException({
          code: 'PLATFORM_MCP_FORBIDDEN',
          message: '该 worker 无此任务会话，禁止跨任务访问',
        }),
      );

      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: {
            name: 'chat_history',
            arguments: { taskId: 't_other' },
          },
        })
        .expect(200);

      expect(res.body.error.code).toBe(-32003);
      expect(res.body.error.message).toContain('禁止跨任务访问');
    });
  });

  describe('未知 method / 通知', () => {
    it('未知 method → 200 + error -32601 Method not found', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({ jsonrpc: '2.0', id: 10, method: 'no/such/method', params: {} })
        .expect(200);

      expect(res.body.error.code).toBe(-32601);
      expect(res.body.error.message).toBe('Method not found: no/such/method');
    });

    it('无 id（notification）→ 202 Accepted + {accepted:true}', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({ jsonrpc: '2.0', method: 'notifications/initialized' })
        .expect(202);

      expect(res.body).toEqual({ accepted: true });
      expect(service.chatHistory).not.toHaveBeenCalled();
    });
  });

  describe('is_0000000001 问题 4：超时预算自述头（可诊断各层生效值）', () => {
    const makeReq = () =>
      Object.assign(new EventEmitter(), {
        headers: { 'x-worker-id': 'w_0001' },
      });
    const makeRes = () => {
      const res = Object.assign(new EventEmitter(), {
        writableEnded: false,
        destroyed: false,
        headersSent: false,
        status: jest.fn(() => res),
        setHeader: jest.fn(),
        write: jest.fn(() => {
          res.headersSent = true;
          return true;
        }),
        end: jest.fn(() => {
          res.writableEnded = true;
        }),
        json: jest.fn(),
      });
      return res;
    };

    it('非阻塞 tools/call 也带头，且在任何响应体写出之前挂上', async () => {
      service.doclib.mockResolvedValue({ artifacts: [] });
      const controller = app.get(PlatformMcpController);
      const res = makeRes();
      await controller.handle(
        makeReq() as never,
        res as never,
        {
          jsonrpc: '2.0',
          id: 71,
          method: 'tools/call',
          params: { name: 'doclib', arguments: { taskId: 't_1' } },
        } as never,
      );
      expect(res.setHeader).toHaveBeenCalledWith(
        SECRET_COMMAND_BUDGET_HEADER,
        secretCommandBudgetHeaderValue(),
      );
      const headerCallOrder = res.setHeader.mock.invocationCallOrder[0];
      expect(headerCallOrder).toBeLessThan(
        res.json.mock.invocationCallOrder[0],
      );
    });

    it('阻塞式 secret_command 走心跳接管时头仍在首帧之前（首帧发头就补不上了）', async () => {
      jest.useFakeTimers();
      let release!: (value: unknown) => void;
      service.secretCommand.mockImplementation(
        () => new Promise((resolve) => (release = resolve)),
      );
      try {
        const controller = app.get(PlatformMcpController);
        const res = makeRes();
        const dispatch = controller.handle(
          Object.assign(new EventEmitter(), {
            headers: {
              'x-worker-id': 'w_0001',
              accept: 'application/json, text/event-stream',
            },
          }) as never,
          res as never,
          {
            jsonrpc: '2.0',
            id: 72,
            method: 'tools/call',
            params: {
              name: 'secret_command',
              arguments: {
                teamId: 'tm_1',
                selfInstanceId: 'tmm_sender',
                command: 'echo {{TOKEN}}',
                variables: [{ name: 'TOKEN' }],
              },
            },
          } as never,
        );
        await jest.advanceTimersByTimeAsync(35_000);
        expect(res.setHeader).toHaveBeenCalledWith(
          SECRET_COMMAND_BUDGET_HEADER,
          secretCommandBudgetHeaderValue(),
        );
        expect(res.write).toHaveBeenCalled();
        expect(res.setHeader.mock.invocationCallOrder[0]).toBeLessThan(
          res.write.mock.invocationCallOrder[0],
        );
        release({ status: 'succeeded' });
        await jest.advanceTimersByTimeAsync(0);
        await dispatch;
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('客户端断开信号（阻塞式 secret_command 的 handler 第三参）', () => {
    it('tools/call 注入 AbortSignal；响应未写完即 close → signal 立即 abort', async () => {
      service.secretCommand.mockResolvedValue({ status: 'cancelled' });
      const controller = app.get(PlatformMcpController);
      const req = Object.assign(new EventEmitter(), {
        headers: { 'x-worker-id': 'w_0001' },
      });
      const res = Object.assign(new EventEmitter(), {
        writableEnded: false,
        destroyed: false,
        status: jest.fn(),
        setHeader: jest.fn(),
        json: jest.fn(),
      });

      const dispatch = controller.handle(
        req as never,
        res as never,
        {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'secret_command',
            arguments: {
              taskId: 't_0000000001',
              selfInstanceId: 'tmm_sender',
              command: 'echo {{TOKEN}}',
              variables: [{ name: 'TOKEN' }],
            },
          },
        } as never,
      );

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(service.secretCommand).toHaveBeenCalledTimes(1);
      const [handlerCtx, handlerArgs, signal] =
        service.secretCommand.mock.calls[0];
      expect(handlerCtx).toEqual(
        expect.objectContaining({ workerId: 'w_0001' }),
      );
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);
      expect(handlerArgs).toMatchObject({ taskId: 't_0000000001' });

      res.emit('close');
      expect(signal.aborted).toBe(true);

      await dispatch;
      // 无心跳接管 → 仍以整体 JSON-RPC 正文返回（原契约不变）
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ jsonrpc: '2.0', id: 11 }),
      );
      expect(res.json.mock.calls[0][0].result).toEqual(expect.any(Object));
    });
  });

  describe('阻塞 tools/call 心跳（todo 13：opencode ~240s 客户端 abort）', () => {
    const blockingBody = {
      jsonrpc: '2.0',
      id: 91,
      method: 'tools/call',
      params: {
        name: 'secret_command',
        arguments: {
          taskId: 't_0000000001',
          selfInstanceId: 'tmm_sender',
          command: 'echo {{TOKEN}}',
          variables: [{ name: 'TOKEN' }],
        },
      },
    };

    const makeReq = (accept: string) =>
      Object.assign(new EventEmitter(), {
        headers: { 'x-worker-id': 'w_0001', accept },
      });

    interface FakeRes extends EventEmitter {
      writableEnded: boolean;
      destroyed: boolean;
      headersSent: boolean;
      status: jest.Mock;
      setHeader: jest.Mock;
      write: jest.Mock;
      end: jest.Mock;
      json: jest.Mock;
    }

    const makeRes = (): FakeRes => {
      const res: FakeRes = Object.assign(new EventEmitter(), {
        writableEnded: false,
        destroyed: false,
        headersSent: false,
        status: jest.fn(() => res),
        setHeader: jest.fn(),
        write: jest.fn(() => {
          res.headersSent = true;
          return true;
        }),
        end: jest.fn(() => {
          res.writableEnded = true;
        }),
        json: jest.fn(),
      });
      return res;
    };

    const startBlockingCall = async (accept: string) => {
      const controller = app.get(PlatformMcpController);
      const req = makeReq(accept);
      const res = makeRes();
      const dispatch = controller.handle(
        req as never,
        res as never,
        blockingBody as never,
      );
      await jest.advanceTimersByTimeAsync(0);
      expect(service.secretCommand).toHaveBeenCalledTimes(1);
      return { res, dispatch };
    };

    /**
     * 心跳接管专属的响应头切换（content-type/cache-control/connection/x-accel-buffering）。
     * 「未接管」类断言一律查这个子集而非 setHeader 全体——端点另有预算自述头
     * （问题 4），与心跳接管无关。
     */
    const sseHeaderCalls = (res: { setHeader: jest.Mock }): unknown[] =>
      res.setHeader.mock.calls.filter(
        ([name]) => name !== SECRET_COMMAND_BUDGET_HEADER,
      );

    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('声明 text/event-stream 的客户端：pending 期间每 ≤60s 至少 1 条心跳，且切到 SSE 响应头', async () => {
      let release!: (value: unknown) => void;
      service.secretCommand.mockImplementation(
        () => new Promise((resolve) => (release = resolve)),
      );

      const { res, dispatch } = await startBlockingCall(
        'application/json, text/event-stream',
      );
      expect(res.write).not.toHaveBeenCalled();

      const perMinute: number[] = [];
      for (let i = 0; i < 6; i++) {
        const before = res.write.mock.calls.length;
        await jest.advanceTimersByTimeAsync(60_000);
        perMinute.push(res.write.mock.calls.length - before);
      }
      // 30s 间隔 → 每个 60s 窗口恰好 2 条；至少 1 条是计划验收线
      expect(perMinute).toEqual([2, 2, 2, 2, 2, 2]);
      expect(res.setHeader).toHaveBeenCalledWith(
        'content-type',
        'text/event-stream; charset=utf-8',
      );
      for (const [chunk] of res.write.mock.calls) {
        expect(chunk).toMatch(/^: vteam-mcp-heartbeat \d+\n\n$/);
      }

      release({ status: 'cancelled' });
      await dispatch;

      const writes = res.write.mock.calls.map(([chunk]) => chunk as string);
      const dataFrame = writes[writes.length - 1];
      expect(dataFrame.startsWith('data: ')).toBe(true);
      const rpc = JSON.parse(dataFrame.slice('data: '.length).trim());
      expect(rpc.jsonrpc).toBe('2.0');
      expect(rpc.id).toBe(91);
      expect(JSON.parse(rpc.result.content[0].text)).toEqual({
        status: 'cancelled',
      });
      expect(res.end).toHaveBeenCalled();
      expect(res.json).not.toHaveBeenCalled();
    });

    it('Accept 不含 text/event-stream（curl */*）：永不写心跳，正文仍是可 JSON.parse 的整体响应', async () => {
      let release!: (value: unknown) => void;
      service.secretCommand.mockImplementation(
        () => new Promise((resolve) => (release = resolve)),
      );

      const { res, dispatch } = await startBlockingCall('*/*');
      await jest.advanceTimersByTimeAsync(600_000);
      expect(res.write).not.toHaveBeenCalled();
      // 非 SSE 客户端不应发生「响应头切换」——只允许预算自述头这一个非 SSE 头。
      expect(sseHeaderCalls(res)).toEqual([]);

      release({ status: 'cancelled' });
      await dispatch;

      expect(res.write).not.toHaveBeenCalled();
      expect(res.end).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ jsonrpc: '2.0', id: 91 }),
      );
    });

    it('客户端断开：signal 立即 abort，之后不再写心跳，也不再收尾写帧', async () => {
      let release!: (value: unknown) => void;
      service.secretCommand.mockImplementation(
        () => new Promise((resolve) => (release = resolve)),
      );

      const { res, dispatch } = await startBlockingCall(
        'application/json, text/event-stream',
      );
      await jest.advanceTimersByTimeAsync(30_000);
      expect(res.write).toHaveBeenCalledTimes(1);

      const signal = service.secretCommand.mock.calls[0][2] as AbortSignal;
      res.emit('close');
      expect(signal.aborted).toBe(true);
      res.destroyed = true; // express 在客户端断开后置 destroyed

      await jest.advanceTimersByTimeAsync(600_000);
      expect(res.write).toHaveBeenCalledTimes(1);

      release({ status: 'cancelled' });
      await dispatch;
      expect(res.write).toHaveBeenCalledTimes(1);
      expect(res.end).not.toHaveBeenCalled();
    });

    it('快速返回（非阻塞）：即使声明 event-stream 也不触发心跳，走整体 JSON 正文', async () => {
      service.secretCommand.mockResolvedValue({ status: 'cancelled' });
      const { res, dispatch } = await startBlockingCall(
        'application/json, text/event-stream',
      );
      await dispatch;

      // 快速返回不接管响应 → 不发生 SSE 头切换（预算自述头除外，见上）。
      expect(sseHeaderCalls(res)).toEqual([]);
      expect(res.write).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ jsonrpc: '2.0', id: 91 }),
      );
    });
  });

  // ==================================================================
  // Fix 1：MCP 错误报文携带结构化 details（`[409]CODE message` 前缀不变）
  // ==================================================================
  describe('错误报文 details 透出', () => {
    const callTool = (name: string, args: Record<string, unknown>) =>
      mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 401,
          method: 'tools/call',
          params: { name, arguments: args },
        })
        .expect(200);

    it('ISSUE_INVALID_TRANSITION（current=open）⇒ 单行含当前态/尝试动作/当前态合法动作全集', async () => {
      service.issueTransition.mockRejectedValue(
        new ConflictException({
          code: 'ISSUE_INVALID_TRANSITION',
          message: 'Issue 状态流转不合法',
          details: {
            action: 'resolve',
            from: ['in_progress'],
            to: 'resolved',
            current: 'open',
          },
        }),
      );

      const res = await callTool('issue_transition', {
        taskId: 't_1',
        selfInstanceId: 'tmm_sender',
        issueId: 'is_1',
        action: 'resolve',
      });

      expect(res.body.error.code).toBe(-32009);
      // 真实迁移表（issues.constants.ts）：open 只允许 start；resolve/close 均不在其中。
      expect(res.body.error.message).toBe(
        '[409] ISSUE_INVALID_TRANSITION Issue 状态流转不合法 | ' +
          'current=open action=resolve from=[in_progress] to=resolved ' +
          'allowedActions=[start] allowedTo={"start":"in_progress"}',
      );
      expect(res.body.error.message).not.toContain('\n');
    });

    it('ISSUE_TRANSITIONS：current=in_progress ⇒ 合法动作含 resolve/reject 且不含 start', async () => {
      service.issueTransition.mockRejectedValue(
        new ConflictException({
          code: 'ISSUE_INVALID_TRANSITION',
          message: 'Issue 状态流转不合法',
          details: {
            action: 'close',
            from: ['resolved'],
            to: 'closed',
            current: 'in_progress',
          },
        }),
      );

      const res = await callTool('issue_transition', {
        taskId: 't_1',
        selfInstanceId: 'tmm_sender',
        issueId: 'is_1',
        action: 'close',
      });

      const message = res.body.error.message as string;
      expect(message).toContain('allowedActions=[resolve,reject]');
      expect(message).not.toContain('allowedActions=[start');
    });

    it('TASK_INVALID_TRANSITION ⇒ 用 TASK_TRANSITIONS 算合法动作（当前态不可判定时为空表）', async () => {
      service.taskTransition.mockRejectedValue(
        new ConflictException({
          code: 'TASK_INVALID_TRANSITION',
          message: '任务状态迁移不合法',
          details: { from: 'pending', to: 'in_progress', current: null },
        }),
      );

      const res = await callTool('task_transition', {
        taskId: 't_1',
        selfInstanceId: 'tmm_sender',
        action: 'start',
      });

      expect(res.body.error.message).toBe(
        '[409] TASK_INVALID_TRANSITION 任务状态迁移不合法 | ' +
          'current=null from=pending to=in_progress allowedActions=[]',
      );
    });

    it('TASK_INVALID_TRANSITION（current=in_progress）⇒ 合法动作 = mark-pending-review/block + 各自去向', async () => {
      service.taskTransition.mockRejectedValue(
        new ConflictException({
          code: 'TASK_INVALID_TRANSITION',
          message: '任务状态迁移不合法',
          details: {
            from: 'pending',
            to: 'in_progress',
            current: 'in_progress',
          },
        }),
      );

      const res = await callTool('task_transition', {
        taskId: 't_1',
        selfInstanceId: 'tmm_sender',
        action: 'start',
      });

      expect(res.body.error.message).toBe(
        '[409] TASK_INVALID_TRANSITION 任务状态迁移不合法 | ' +
          'current=in_progress from=pending to=in_progress ' +
          'allowedActions=[mark-pending-review,block] ' +
          'allowedTo={"mark-pending-review":"pending_review","block":"blocked"}',
      );
    });

    it('409 无 details ⇒ 报文与改造前逐字一致（前缀契约不变）', async () => {
      service.issueTransition.mockRejectedValue(
        new ConflictException({
          code: 'ISSUE_TASK_ARCHIVED',
          message: '任务已归档，不可创建 issue',
        }),
      );

      const res = await callTool('issue_transition', {
        taskId: 't_1',
        selfInstanceId: 'tmm_sender',
        issueId: 'is_1',
        action: 'start',
      });

      expect(res.body.error.message).toBe(
        '[409] ISSUE_TASK_ARCHIVED 任务已归档，不可创建 issue',
      );
    });

    it('非状态机 details ⇒ 追加紧凑 JSON（`details=` 前缀）', async () => {
      service.issueTransition.mockRejectedValue(
        new ConflictException({
          code: 'ISSUE_OTHER',
          message: '其他冲突',
          details: { field: 'assigneeId', expected: ['a', 'b'] },
        }),
      );

      const res = await callTool('issue_transition', {
        taskId: 't_1',
        selfInstanceId: 'tmm_sender',
        issueId: 'is_1',
        action: 'start',
      });

      expect(res.body.error.message).toBe(
        '[409] ISSUE_OTHER 其他冲突 | details={"field":"assigneeId","expected":["a","b"]}',
      );
    });

    it('非 HttpException ⇒ 报文不变（不追加任何 details 段）', async () => {
      service.issueTransition.mockRejectedValue(new Error('boom'));

      const res = await callTool('issue_transition', {
        taskId: 't_1',
        selfInstanceId: 'tmm_sender',
        issueId: 'is_1',
        action: 'start',
      });

      expect(res.body.error.message).toBe('boom');
    });

    it('超大 details ⇒ 截断到 ≤600 字符并以 `…` 收尾（报文有界）', async () => {
      service.issueTransition.mockRejectedValue(
        new ConflictException({
          code: 'ISSUE_HUGE',
          message: '载荷过大',
          details: { blob: 'x'.repeat(5000) },
        }),
      );

      const res = await callTool('issue_transition', {
        taskId: 't_1',
        selfInstanceId: 'tmm_sender',
        issueId: 'is_1',
        action: 'start',
      });

      const message = res.body.error.message as string;
      const detailsPart = message.slice(message.indexOf(' | ') + 3);
      expect(detailsPart.endsWith('…')).toBe(true);
      expect(detailsPart.length).toBe(600);
      expect(message.length).toBeLessThan(700);
    });
  });

  describe('只读自省工具（vteam_tool_schema）', () => {
    it('无 taskId/teamId 也能调用：跳过身份解析与岗位门，直接返回全量清单', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 402,
          method: 'tools/call',
          params: { name: 'tool_schema', arguments: {} },
        })
        .expect(200);

      expect(res.body.error).toBeUndefined();
      const body = JSON.parse(res.body.result.content[0].text) as {
        count: number;
        tools: string[];
      };
      expect(body.count).toBe(42);
      expect(
        body.tools.some((line) => line.startsWith('issue_transition ')),
      ).toBe(true);
      // 归属解析必然回退到「worker 最近会话」（可能无成员）⇒ 只读工具不得走该链路。
      expect(service.resolveToolCallerWithContext).not.toHaveBeenCalled();
      expect(toolPermission.assertToolAllowed).not.toHaveBeenCalled();
    });

    it('未知工具名 ⇒ 400 JSON-RPC 错误（-32602）+ 候选清单', async () => {
      const res = await mcpPost()
        .set('x-worker-id', 'w_0001')
        .send({
          jsonrpc: '2.0',
          id: 403,
          method: 'tools/call',
          params: {
            name: 'tool_schema',
            arguments: { name: 'issue_transitio' },
          },
        })
        .expect(200);

      expect(res.body.error.code).toBe(-32602);
      expect(res.body.error.message).toContain('PLATFORM_MCP_TOOL_UNKNOWN');
      expect(res.body.error.message).toContain('issue_transition');
    });
  });
});
