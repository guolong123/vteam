/**
 * 方案 A wave1 汇总对齐：dispatch → execute → ingress 回流 → 落库/广播 端到端链路集成测试。
 *
 * 使用「真实 WorkerEventIngress + 真实 WorkerDispatcher」（dispatch 构造时向 ingress
 * 注册 onTaskCompleted/onAgentStatus/onSessionActivity 回调），mock 仅 Prisma/Realtime/
 * WorkerClient 等基础设施——验证方案 A 主链路在接口层面无缝：
 *
 *   dispatch → workerClient.execute(prompt/sessionId/taskId/agentId/channelId)
 *   → worker 回流（sessionId=opencode 会话 id `ses_` 前缀）→ ingress instanceRef 反查
 *     平台 Session 主键（s_ 前缀）→ session.updated(running) 落库+emit+判死活动
 *   → message.part.delta 落库 processing + 广播 MESSAGE_PART_DELTA
 *   → task.completed 终态化 sent + 广播 chat.message.new + emitFinal
 *   → session.updated(idle) 落库+emit
 *   → 首字 watchdog 清除（running 回流不再 emitError）
 *
 * 覆盖 wave1 修复的 2 个接口不一致：
 * 1. execute 请求契约（server 发 prompt 对齐 worker ExecuteRequestPayload.prompt）；
 * 2. sessionId 域一致（worker 上送 ses_ → ingress 反查 s_ → 判死 watchdog 匹配）。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ConfigService } from '@nestjs/config';
import {
  EVENT_TYPES,
  MESSAGE_STATUS,
  SENDER_TYPE,
} from '../common/constants/event.constants';
import { IdGeneratorService } from '../common/id-generator';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { ArtifactsService } from '../artifacts/artifacts.service';
import { SessionLifecycleService } from '../workers/session-lifecycle.service';
import { WorkerClient } from '../workers/worker.client';
import { WorkerEventDto } from '../workers/dto/worker-event.dto';
import { WorkerEventIngress } from '../workers/worker-event.ingress';
import { WorkersService } from '../workers/workers.service';
import {
  WorkerDispatcher,
  MAX_SILENT_WAKE_ATTEMPTS,
} from './worker-dispatcher';

/** 构造 WorkerEventDto（协议形状与 DTO 字段一致，eventId 唯一防去重）。 */
function event(
  type: WorkerEventDto['type'],
  payload: Record<string, unknown>,
  eventId: string,
): WorkerEventDto {
  return {
    workerId: 'w_0000000001',
    eventId,
    type,
    payload,
    seq: 0,
  } as WorkerEventDto;
}

/** 等待 dispatcher fire-and-forget 回调（task.completed 落库异步执行）落定。 */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

describe('WorkerDispatcher × WorkerEventIngress 集成（方案 A 主链路）', () => {
  let prisma: {
    session: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      updateMany: jest.Mock;
      update: jest.Mock;
    };
    worker: { findUnique: jest.Mock };
    agent: { findUnique: jest.Mock };
    artifact: { findMany: jest.Mock };
    artifactVersion: { findMany: jest.Mock };
    message: {
      create: jest.Mock;
      findMany: jest.Mock;
      findFirst: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    chatChannel: { findUnique: jest.Mock; findFirst: jest.Mock };
    task: { findUnique: jest.Mock };
    team: { findUnique: jest.Mock };
    teamMember: { findMany: jest.Mock };
  };
  let realtime: { emit: jest.Mock; broadcast: jest.Mock };
  let idGen: { nextId: jest.Mock };
  let workersService: { assignWorker: jest.Mock };
  let workerClient: {
    createSession: jest.Mock;
    promptSession: jest.Mock;
    getMessages: jest.Mock;
    execute: jest.Mock;
  };
  let sessionLifecycle: {
    bindSessionToWorker: jest.Mock;
    unbindSession: jest.Mock;
  };
  let artifactsService: { onArtifactSubmitted: jest.Mock };
  let config: { get: jest.Mock };
  let ingress: WorkerEventIngress;
  let dispatcher: WorkerDispatcher;
  let workRoot: string;

  const request = {
    messageId: 'm_0000000001',
    channelId: 'c_0000000001',
    taskId: 't_0000000001',
    teamId: 'tm_0000000001',
    taskContext: { taskId: 't_0000000001' },
    text: '你好，请处理',
    targets: [
      {
        agentId: 'a_product',
        sessionId: 's_0000000001',
        instanceId: 'tmm_0000000001',
      },
    ],
  };

  /** private 频道 processing 流式消息行（delta 落库 + completed 终态化定位）。 */
  const streamRow = {
    id: 'm_stream',
    channelId: request.channelId,
    senderType: SENDER_TYPE.agent,
    senderId: 'a_product',
    content: {
      text: '最终结论',
      parts: [{ type: 'text', text: '最终结论', synthetic: false }],
    },
    mentions: null,
    status: MESSAGE_STATUS.sent,
    createdAt: new Date('2026-08-10T00:00:00Z'),
  };

  beforeEach(() => {
    // dispatch：已绑 worker（复用，不 assignWorker/createSession）
    prisma = {
      session: {
        findUnique: jest.fn().mockResolvedValue({
          id: 's_0000000001',
          workerId: 'w_0000000001',
          instanceRef: 'ses_0001',
          teamId: 'tm_0000000001',
          teamMemberId: 'tmm_0000000001',
        }),
        // instanceRef 反查：ses_ 前缀 → 平台 s_ 主键（wave1 对齐链路）
        findFirst: jest.fn().mockResolvedValue({ id: 's_0000000001' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({ id: 's_0000000001' }),
      },
      worker: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'w_0000000001',
          status: 'online',
          capabilities: {},
          defaultModelId: null,
        }),
      },
      agent: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'a_product',
          defaultModelId: null,
          baseAgentId: null,
        }),
      },
      task: {
        findUnique: jest.fn().mockResolvedValue({
          id: request.taskId,
          teamId: 'tm_0000000001',
        }),
      },
      team: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'tm_0000000001',
          mainAgentMemberId: 'tmm_0000000001',
        }),
      },
      teamMember: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'tmm_0000000001',
            teamId: 'tm_0000000001',
            agentId: 'a_product',
            alias: '产品经理-1',
            seq: 1,
            agent: { id: 'a_product', name: '产品经理', role: 'product' },
          },
        ]),
      },
      artifact: { findMany: jest.fn().mockResolvedValue([]) },
      artifactVersion: { findMany: jest.fn().mockResolvedValue([]) },
      message: {
        create: jest.fn(),
        // 空历史（群聊历史查询）
        findMany: jest.fn().mockResolvedValue([]),
        // 默认无 processing 流式消息；用例内按 delta/completed 顺序 mockResolvedValueOnce 链
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
        // dispatch 前清理目标频道残留 processing（无残留 count=0）
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      chatChannel: {
        // resolveChannel 用 findFirst；delta 需要 type/taskId——一个行对象满足两者
        findUnique: jest.fn().mockResolvedValue({
          id: request.channelId,
          type: 'private',
          taskId: request.taskId,
        }),
        findFirst: jest.fn().mockResolvedValue({
          id: request.channelId,
          type: 'private',
          taskId: request.taskId,
        }),
      },
    };
    realtime = {
      emit: jest.fn().mockResolvedValue({ id: 'ev_1' }),
      broadcast: jest.fn().mockResolvedValue({ id: 'ev_1' }),
    };
    idGen = { nextId: jest.fn().mockResolvedValue('m_0000000002') };
    workersService = {
      assignWorker: jest.fn().mockResolvedValue('w_0000000001'),
    };
    workerClient = {
      createSession: jest.fn(),
      promptSession: jest.fn().mockResolvedValue(undefined),
      getMessages: jest.fn().mockResolvedValue([]),
      execute: jest.fn().mockResolvedValue(undefined),
    };
    sessionLifecycle = {
      bindSessionToWorker: jest.fn(),
      unbindSession: jest.fn(),
    };
    artifactsService = {
      onArtifactSubmitted: jest.fn().mockResolvedValue({ status: 'archived' }),
    };
    workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'keta-int-'));
    config = {
      get: jest.fn((key: string) =>
        key === 'WATCHDOG_AUDIT_ONLY'
          ? 'false'
          : key === 'WORK_DIR'
            ? workRoot
            : undefined,
      ),
    };

    // 真实 ingress + 真实 dispatcher（构造即接线回流回调）
    ingress = new WorkerEventIngress(
      prisma as unknown as PrismaService,
      realtime as unknown as RealtimeService,
      idGen as unknown as IdGeneratorService,
    );
    dispatcher = new WorkerDispatcher(
      prisma as unknown as PrismaService,
      idGen as unknown as IdGeneratorService,
      realtime as unknown as RealtimeService,
      workersService as unknown as WorkersService,
      workerClient as unknown as WorkerClient,
      sessionLifecycle as unknown as SessionLifecycleService,
      artifactsService as unknown as ArtifactsService,
      config as unknown as ConfigService,
      ingress as unknown as WorkerEventIngress,
    );
  });

  afterEach(() => {
    try {
      fs.rmSync(workRoot, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败忽略
    }
  });

  it('端到端主链路：execute(prompt/sessionId/taskId/agentId/channelId) → running → delta → completed 终态化 → idle', async () => {
    // 组装消息展示回写：dispatch 内先读一次触发消息行（保住 parts），故链首为它；
    // 其后恢复 delta/completed 的原两次查找语义。
    prisma.message.findFirst
      .mockResolvedValueOnce({ content: { text: request.text, parts: [] } }) // 展示回写读源行
      .mockResolvedValueOnce(null) // delta：新建 processing
      .mockResolvedValueOnce({ id: 'm_stream' }); // task.completed：定位 processing 行终态化
    prisma.message.create.mockResolvedValue({
      ...streamRow,
      status: MESSAGE_STATUS.processing,
      content: {
        text: '中间态',
        parts: [{ type: 'text', text: '中间态', synthetic: false }],
      },
    });
    prisma.message.update.mockResolvedValue(streamRow);

    // 1. dispatch → workerClient.execute 被调用（fire-and-forget，202 即成功）
    await dispatcher.dispatch(request);
    expect(workerClient.execute).toHaveBeenCalledTimes(1);
    const execOpts = workerClient.execute.mock.calls[0][1];
    // wave1 对齐：execute 请求契约 = worker ExecuteRequestPayload（prompt 字段）
    // 阶段 3 按需注入：prompt = 动态任务上下文指令（taskId + MCP 工具引导）+ request.text
    expect(execOpts).toMatchObject({
      prompt: [{ type: 'text', text: expect.stringContaining(request.text) }],
      taskId: request.taskId,
      agentId: 'a_product',
      channelId: request.channelId,
      sessionId: 'ses_0001',
    });
    const execPrompt = execOpts.prompt[0].text as string;
    expect(execPrompt).toContain(`任务 ID：${request.taskId}`);
    expect(execPrompt).toContain('vteam');

    // 2. session.updated(running)：worker 上送 opencode 会话 id（ses_ 前缀）→ ingress
    //    反查平台 Session 主键（s_ 前缀）→ updateMany 落库 + emit session.updated
    await ingress.handleEvent(
      event(
        'session.updated',
        {
          taskId: request.taskId,
          agentId: 'a_product',
          sessionId: 'ses_0001',
          status: 'running',
        },
        'evw_1',
      ),
    );
    expect(prisma.session.findFirst).toHaveBeenCalledWith({
      where: { instanceRef: 'ses_0001' },
      select: { id: true, workerId: true },
    });
    expect(prisma.session.updateMany).toHaveBeenCalledWith({
      where: { id: 's_0000000001', status: { not: 'running' } },
      data: { status: 'running' },
    });
    expect(realtime.emit).toHaveBeenCalledWith(
      EVENT_TYPES.SESSION_UPDATED,
      {
        sessionId: 's_0000000001',
        status: 'running',
        workerId: 'w_0000000001',
      },
      { type: 'task', id: request.taskId },
    );

    // 3. message.part.delta：private 全量 parts 落库 processing + 广播 MESSAGE_PART_DELTA
    const deltaParts = [
      { type: 'reasoning', text: '思考中' },
      { type: 'text', text: '中间态', synthetic: false },
    ];
    await ingress.handleEvent(
      event(
        'message.part.delta',
        {
          taskId: request.taskId,
          agentId: 'a_product',
          sessionId: 'ses_0001',
          channelId: request.channelId,
          parts: deltaParts,
          status: 'streaming',
        },
        'evw_2',
      ),
    );
    expect(prisma.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          channelId: request.channelId,
          senderType: SENDER_TYPE.agent,
          senderId: 'a_product',
          status: MESSAGE_STATUS.processing,
          content: { text: '中间态', parts: deltaParts },
        }),
      }),
    );
    expect(realtime.emit).toHaveBeenCalledWith(
      EVENT_TYPES.MESSAGE_PART_DELTA,
      expect.objectContaining({
        message: expect.objectContaining({ status: MESSAGE_STATUS.processing }),
        delta: deltaParts,
      }),
      { type: 'channel', id: request.channelId },
    );

    // 4. task.completed：终态化 processing → sent + 广播 chat.message.new + emitFinal
    const finals: unknown[] = [];
    dispatcher.onFinal((e) => finals.push(e));
    await ingress.handleEvent(
      event(
        'task.completed',
        {
          taskId: request.taskId,
          agentId: 'a_product',
          sessionId: 'ses_0001',
          channelId: request.channelId,
          text: '最终结论',
          parts: [{ type: 'text', text: '最终结论', synthetic: false }],
          tokens: { total: 100, input: 40, output: 60 },
          cost: 0.5,
        },
        'evw_3',
      ),
    );
    await flush();
    // 架构：agent 最终回复落 private 会话频道（resolveTeamChannel 团队成员维度反查）；
    // 同 agent 多实例按 teamMemberId 精确匹配各自频道
    expect(prisma.chatChannel.findFirst).toHaveBeenCalledWith({
      where: { teamId: 'tm_0000000001', teamMemberId: 'tmm_0000000001' },
      select: { id: true, type: true },
    });
    expect(prisma.message.update).toHaveBeenCalledWith({
      where: { id: 'm_stream' },
      data: expect.objectContaining({
        content: {
          text: '最终结论',
          parts: [{ type: 'text', text: '最终结论', synthetic: false }],
        },
        status: MESSAGE_STATUS.sent,
      }),
    });
    expect(realtime.broadcast).toHaveBeenCalledWith(
      EVENT_TYPES.CHAT_MESSAGE_NEW,
      expect.objectContaining({
        message: expect.objectContaining({ status: MESSAGE_STATUS.sent }),
      }),
      { type: 'channel', id: request.channelId },
    );
    expect(finals).toHaveLength(1);
    expect(finals[0]).toEqual(
      expect.objectContaining({
        // 单团队入口：回流 scope 走团队维度
        taskId: 'team:tm_0000000001',
        agentId: 'a_product',
        text: '最终结论',
      }),
    );

    // 5. session.updated(idle)：反查 s_ 主键落库 + emit
    await ingress.handleEvent(
      event(
        'session.updated',
        { taskId: request.taskId, sessionId: 'ses_0001', status: 'idle' },
        'evw_4',
      ),
    );
    expect(prisma.session.updateMany).toHaveBeenLastCalledWith({
      where: { id: 's_0000000001', status: { not: 'idle' } },
      data: { status: 'idle' },
    });
  });

  it('判死链路：session.updated(running) 经 ingress 完整回流（ses_ → s_）→ 滑动重武装，窗口后仅唤醒不 emitError', async () => {
    jest.useFakeTimers();
    const errors: unknown[] = [];
    dispatcher.onError((e) => errors.push(e));

    await dispatcher.dispatch(request); // 启动静默 watchdog（注册键 = 平台 s_ 主键）
    // worker 回流 running（sessionId=ses_0001）→ ingress 反查 s_0000000001 → activity
    // 通知 dispatcher → rearmSilenceWatchdogBySession(s_0000000001) 滑动重武装
    await ingress.handleEvent(
      event(
        'session.updated',
        {
          taskId: request.taskId,
          agentId: 'a_product',
          sessionId: 'ses_0001',
          status: 'running',
        },
        'evw_1',
      ),
    );

    await jest.advanceTimersByTimeAsync(dispatcher.silentSessionWakeMs + 1000);
    await jest.advanceTimersByTimeAsync(0);
    expect(errors).toHaveLength(0);
    expect(
      realtime.broadcast.mock.calls.some(
        (c) => c[0] === EVENT_TYPES.AGENT_ERROR,
      ),
    ).toBe(false);
    jest.useRealTimers();
  });

  it('判死链路：dispatch 后静默 4 个窗口（3 次唤醒耗尽）→ 静默 watchdog emitError + agent.error（回归基线）', async () => {
    jest.useFakeTimers();
    const errors: unknown[] = [];
    dispatcher.onError((e) => errors.push(e));

    await dispatcher.dispatch(request);
    // 3 次唤醒窗口 + 1 个耗尽窗口；唤醒目标解析不到团队归属 → 跳过唤醒但计数照常
    for (let window = 0; window < MAX_SILENT_WAKE_ATTEMPTS + 1; window++) {
      await jest.advanceTimersByTimeAsync(dispatcher.silentSessionWakeMs);
      await jest.advanceTimersByTimeAsync(0);
    }

    expect(errors).toEqual([
      {
        // 单团队入口：watchdog scope 走团队维度
        taskId: 'team:tm_0000000001',
        agentId: 'a_product',
        error: expect.stringMatching(/无响应/),
      },
    ]);
    const agentError = realtime.broadcast.mock.calls.find(
      (c) => c[0] === EVENT_TYPES.AGENT_ERROR,
    );
    expect(agentError?.[1]).toEqual(
      expect.objectContaining({
        level: 'retry',
        errorType: 'silent_session_timeout',
      }),
    );
    jest.useRealTimers();
  });

  /**
   * 2026-11-25 线上事故回归（vteam.ketaops.cc tm_0000000004 / 项目经理-1）：
   *
   * 一轮执行被判失败（上游 400）→ 会话 status=failed → 下一次派发**清掉 instanceRef
   * 新建 opencode 会话**，agent 的连续上下文清零
   * （实测 ses_ee68b6891ffe… → ses_defb66352ffe…，新会话 messages=[]）。
   *
   * 期望：失败后仍然复用**同一个**引擎会话（等价用户说「继续」），只有探活 404
   * 或连续失败达阈值才允许新建。这里用真实 SessionLifecycleService + mock Prisma
   * 验证「failed 会话再次派发时不 createSession」。
   */
  it('回归：failed 会话再次派发 → 探活 alive 时继续用同一引擎会话（不 createSession）', async () => {
    const lifecycle = new SessionLifecycleService(
      prisma as unknown as PrismaService,
      idGen as unknown as IdGeneratorService,
      {
        getMessages: jest.fn().mockResolvedValue([]),
      } as unknown as WorkerClient,
    );
    const d = new WorkerDispatcher(
      prisma as unknown as PrismaService,
      idGen as unknown as IdGeneratorService,
      realtime as unknown as RealtimeService,
      workersService as unknown as WorkersService,
      workerClient as unknown as WorkerClient,
      lifecycle,
      artifactsService as unknown as ArtifactsService,
      config as unknown as ConfigService,
      ingress as unknown as WorkerEventIngress,
    );

    // 会话处于 failed 且仍绑着旧引擎会话（正是事故现场的状态）
    prisma.session.findUnique.mockResolvedValue({
      id: 's_0000000001',
      teamId: 'tm_0000000001',
      teamMemberId: 'tmm_0000000001',
      agentId: 'a_product',
      workerId: 'w_0000000001',
      instanceRef: 'ses_keepme',
      status: 'failed',
      consecutiveFailures: 0,
      memberId: null,
    } as any);
    prisma.session.updateMany.mockResolvedValue({ count: 1 });
    (prisma as any).taskGroupInstance = {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn(),
    };
    workersService.assignWorker.mockResolvedValue('w_0000000001');

    await d.dispatch({
      ...request,
      targets: [
        {
          agentId: 'a_product',
          sessionId: 's_0000000001',
          instanceId: 'tmm_0000000001',
        },
      ],
    } as any);
    await flush();

    // 关键断言：没有新建引擎会话，且投递目标是**原来的** ses_
    expect(workerClient.createSession).not.toHaveBeenCalled();
    const execPayload = workerClient.execute.mock.calls[0][1] as any;
    expect(execPayload.sessionId).toBe('ses_keepme');
    // 只把状态复位，绑定一律不动
    const statusPatch = prisma.session.updateMany.mock.calls.find(
      (c: any) => c[0]?.data?.status === 'idle',
    );
    expect(statusPatch?.[0]?.data?.instanceRef).toBeUndefined();
  });
});
