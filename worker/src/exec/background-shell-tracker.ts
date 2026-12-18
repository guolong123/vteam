/**
 * BackgroundShellTracker：后台 shell 任务状态跟踪器（opencode v2 后台执行）。
 *
 * 为什么需要独立于「一轮执行」的跟踪：
 * - opencode 的 `shell` 工具 `background: true` 会立刻返回 shell ID，模型本轮结束；
 *   真正的完成信号 `session.shell.ended` 往往在轮次结束、SSE 订阅关闭之后才到达。
 * - 逐轮 SSE（exec-server.handleV2Event）在轮次结束时关闭，无法再接收 ended；因此需要
 *   一条 worker 进程级持久 `/api/event` 订阅，在后台任务存活期间持续跟踪并上送
 *   `session.background`（started/ended），供平台展示「后台任务运行中」状态。
 * - 事件总线是 volatile 契约：断线重连可能丢 ended；重连后用会话历史中的 shell 消息
 *   （driver.listSessionShells）做权威重同步，补齐缺失/已结束的任务。
 *
 * 本类只依赖注入的 sender / logger / stream 工厂，便于单测。
 */
import type { Logger } from '../driver/opencode-driver';
import {
  ServeEventStream,
  type ServeEventStreamOptions,
} from '../driver/serve-event-stream';
import { resolveV2SessionId, type V2EventFrame } from '../driver/v2-event-map';
import { WORKER_EVENT_TYPES, type WorkerEventType } from '../protocol/worker-protocol';

/** 上报给控制面的后台 shell 摘要。 */
export interface BackgroundShellInfo {
  id: string;
  command: string;
  status: string;
  pid?: number;
  startedAt?: string;
}

/** 跟踪器依赖的执行上下文（worker 事件透传给 server 定位会话/频道）。 */
export type BackgroundShellContext = Record<string, string | undefined>;

export interface BackgroundShellStreamHandle {
  start(): void;
  close(): void;
}

export interface BackgroundShellTrackerOptions {
  sender: {
    send(type: WorkerEventType, payload: Record<string, unknown>): Promise<unknown>;
  };
  logger: Logger;
  /** 持久事件流的连接配置（serve 尚未就绪时返回 null，稍后收到 started 再重试）。 */
  getStreamConfig?: () => { baseUrl: string; serverPassword?: string } | null;
  /** 可注入 stream 工厂（单测用；缺省创建真实 ServeEventStream）。 */
  createStream?: (options: ServeEventStreamOptions) => BackgroundShellStreamHandle;
  /** 从驱动拉取该会话当前运行中的后台 shell（缺省不支持重同步）。 */
  listActiveShells?: (
    sessionID: string,
  ) => Promise<
    Array<{
      id: string;
      status: string;
      command?: string;
      pid?: number;
      startedAt?: string;
    }>
  >;
}

interface TrackedShell {
  sessionID: string;
  ctx: BackgroundShellContext;
  info: BackgroundShellInfo;
}

const MAX_SESSION_CONTEXTS = 300;
const MAX_SEEN_ENDED = 500;
const MAX_COMMAND_CHARS = 500;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function normalizeCommand(command: string): string {
  const clean = command.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_COMMAND_CHARS
    ? `${clean.slice(0, MAX_COMMAND_CHARS)}…`
    : clean;
}

/** 把 Shell.Info 对象归一成上报摘要（字段缺失降级，绝不抛）。 */
function parseShellRecord(
  shell: Record<string, unknown>,
  fallbackStatus: string,
  frameCreated?: number,
): BackgroundShellInfo | null {
  const id = asString(shell.id);
  if (id === '') return null;
  const status = asString(shell.status) || fallbackStatus;
  const time = asRecord(shell.time);
  const startedMs = asFiniteNumber(time?.started) ?? asFiniteNumber(frameCreated);
  const info: BackgroundShellInfo = {
    id,
    command: normalizeCommand(asString(shell.command)),
    status,
  };
  const pid = asFiniteNumber(shell.pid);
  if (pid !== undefined) info.pid = pid;
  if (startedMs !== undefined && startedMs > 0) {
    info.startedAt = new Date(startedMs).toISOString();
  }
  return info;
}

/** 把事件帧里的 `data.shell` 归一成上报摘要（session.shell.* 事件）。 */
function parseShellInfo(
  data: Record<string, unknown>,
  fallbackStatus: string,
  frameCreated?: number,
): BackgroundShellInfo | null {
  const shell = asRecord(data.shell);
  return shell ? parseShellRecord(shell, fallbackStatus, frameCreated) : null;
}

/**
 * Shell.Info 的 metadata 是否表示「会话内后台 shell」。
 *
 * 实测 opencode v2.4.5：agent 的 `shell` 工具 `background: true` 产生的是
 * `shell.created` / `shell.exited`（全局事件，无顶层 sessionID）；Shell.Info
 * `metadata = { sessionID, callID, background: true }`。前台 shell 也会走同一
 * shell manager，故只用 background===true 的壳进入「后台任务」状态，避免把
 * 正在执行的普通命令误报成后台任务。
 */
function isBackgroundSessionShell(
  shell: Record<string, unknown>,
): { sessionID: string } | null {
  const metadata = asRecord(shell.metadata);
  if (!metadata) return null;
  const sessionID = asString(metadata.sessionID);
  if (sessionID === '') return null;
  if (metadata.background !== true) return null;
  return { sessionID };
}

export class BackgroundShellTracker {
  private readonly active = new Map<string, TrackedShell>();
  private readonly sessionContexts = new Map<string, BackgroundShellContext>();
  private readonly endedSent = new Set<string>();
  private stream: BackgroundShellStreamHandle | null = null;

  constructor(private readonly options: BackgroundShellTrackerOptions) {}

  /** 记录会话的执行上下文（taskId/agentId/channelId 等）；后台任务事件上送时透传。 */
  registerSessionContext(
    sessionID: string,
    ctx: BackgroundShellContext,
  ): void {
    if (!sessionID) return;
    this.sessionContexts.delete(sessionID);
    this.sessionContexts.set(sessionID, {
      taskId: ctx.taskId,
      agentId: ctx.agentId,
      channelId: ctx.channelId,
      ...(ctx.model !== undefined ? { model: ctx.model } : {}),
    });
    while (this.sessionContexts.size > MAX_SESSION_CONTEXTS) {
      const oldest = this.sessionContexts.keys().next().value as
        | string
        | undefined;
      if (oldest === undefined) break;
      this.sessionContexts.delete(oldest);
    }
  }

  /**
   * 消费一帧 v2 事件：
   * - `shell.created` / `shell.exited` / `shell.deleted`：opencode v2 agent 后台
   *   shell 实际产生的事件（全局总线、无顶层 sessionID，会话归属在 Shell.Info.metadata）；
   * - `session.shell.started` / `session.shell.ended`：会话级 shell 接口的 durable 事件，
   *   保留兼容消费。
   */
  handleFrame(frame: V2EventFrame): void {
    if (frame.type === 'shell.created') {
      this.handleShellCreated(frame);
      return;
    }
    if (frame.type === 'shell.exited' || frame.type === 'shell.deleted') {
      this.handleShellExited(frame);
      return;
    }
    if (
      frame.type !== 'session.shell.started' &&
      frame.type !== 'session.shell.ended'
    ) {
      return;
    }
    const sessionID = resolveV2SessionId(frame);
    if (sessionID === '') return;
    const fallbackStatus =
      frame.type === 'session.shell.started' ? 'running' : 'exited';
    const info = parseShellInfo(frame.data, fallbackStatus, frame.created);
    if (!info) return;
    const ctx = this.sessionContexts.get(sessionID) ?? {};
    if (frame.type === 'session.shell.started') {
      this.onStarted(sessionID, ctx, info);
    } else {
      this.onEnded(sessionID, ctx, info);
    }
  }

  /** shell.created：data.info=Shell.Info，取 metadata.sessionID + background=true。 */
  private handleShellCreated(frame: V2EventFrame): void {
    const data = asRecord(frame.data);
    const shell = data ? asRecord(data.info) : null;
    if (!shell) return;
    const target = isBackgroundSessionShell(shell);
    if (!target) return;
    const info = parseShellRecord(shell, 'running', frame.created);
    if (!info) return;
    const ctx = this.sessionContexts.get(target.sessionID) ?? {};
    if (info.status === 'running') {
      this.onStarted(target.sessionID, ctx, info);
    } else {
      this.onEnded(target.sessionID, ctx, info);
    }
  }

  /** shell.exited / shell.deleted：只带 shell id，按 active 表反查所在会话收尾。 */
  private handleShellExited(frame: V2EventFrame): void {
    const data = asRecord(frame.data);
    if (!data) return;
    const id = asString(data.id) || asString(data.shellID);
    if (id === '') return;
    const tracked = this.active.get(id);
    if (!tracked) return;
    const status =
      frame.type === 'shell.deleted'
        ? 'exited'
        : asString(data.status) || 'exited';
    this.onEnded(tracked.sessionID, tracked.ctx, {
      ...tracked.info,
      status,
    });
  }

  /** 拉取并同步某会话当前运行中的后台 shell（轮次开始 / 重连时补齐遗漏的 started/ended）。 */
  async syncSession(sessionID: string): Promise<void> {
    const list = this.options.listActiveShells;
    if (!list || !sessionID) return;
    let shells: Array<{
      id: string;
      status: string;
      command?: string;
      pid?: number;
      startedAt?: string;
    }>;
    try {
      shells = await list(sessionID);
    } catch (err) {
      this.options.logger.warn(
        `[background-shell] 同步会话 shell 失败 session=${sessionID}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return;
    }
    const running = new Map(
      shells
        .filter((s) => s.status === 'running')
        .map((s) => [s.id, s] as const),
    );
    for (const [id, tracked] of Array.from(this.active.entries())) {
      if (tracked.sessionID !== sessionID) continue;
      if (running.has(id)) continue;
      this.onEnded(sessionID, tracked.ctx, {
        ...tracked.info,
        status: 'exited',
      });
    }
    const ctx = this.sessionContexts.get(sessionID);
    if (!ctx) return;
    for (const [id, shell] of running) {
      if (this.active.has(id)) continue;
      this.onStarted(sessionID, ctx, {
        id,
        command: normalizeCommand(shell.command ?? ''),
        status: 'running',
        ...(shell.pid !== undefined ? { pid: shell.pid } : {}),
        ...(shell.startedAt ? { startedAt: shell.startedAt } : {}),
      });
    }
    if (running.size > 0) {
      this.ensureStream();
    }
  }

  /** 当前跟踪中的后台任务数量（可观测/单测用）。 */
  get activeCount(): number {
    return this.active.size;
  }

  /** 当前跟踪中的 shell ID 列表（单测/诊断用）。 */
  activeIds(): string[] {
    return Array.from(this.active.keys());
  }

  /** 会话级：当前是否仍有跟踪中的后台任务。 */
  hasActiveForSession(sessionID: string): boolean {
    for (const item of this.active.values()) {
      if (item.sessionID === sessionID) return true;
    }
    return false;
  }

  /** 主动启动持久事件流（worker 启动即可调用：不再等首个后台 shell 事件）。 */
  start(): void {
    this.ensureStream();
  }

  /** serve 重启（baseUrl 可能变化）后重建持久事件流。 */
  restartStream(): void {
    this.stream?.close();
    this.stream = null;
    this.ensureStream();
  }

  close(): void {
    this.stream?.close();
    this.stream = null;
  }

  private onStarted(
    sessionID: string,
    ctx: BackgroundShellContext,
    info: BackgroundShellInfo,
  ): void {
    if (this.active.has(info.id)) {
      return;
    }
    this.active.set(info.id, {
      sessionID,
      ctx,
      info: { ...info, status: info.status || 'running' },
    });
    this.emit(sessionID, ctx, 'started', info);
    this.ensureStream();
  }

  private onEnded(
    sessionID: string,
    ctx: BackgroundShellContext,
    info: BackgroundShellInfo,
  ): void {
    const tracked = this.active.get(info.id);
    const alreadySent = this.endedSent.has(info.id);
    if (tracked) {
      this.active.delete(info.id);
    }
    if (!tracked && alreadySent) {
      return;
    }
    const payloadInfo: BackgroundShellInfo = {
      ...(tracked?.info ?? {}),
      ...info,
      status: info.status && info.status !== 'running' ? info.status : 'exited',
    };
    this.rememberEnded(info.id);
    this.emit(sessionID, tracked?.ctx ?? ctx, 'ended', payloadInfo);
  }

  private rememberEnded(id: string): void {
    this.endedSent.add(id);
    while (this.endedSent.size > MAX_SEEN_ENDED) {
      const oldest = this.endedSent.values().next().value as
        | string
        | undefined;
      if (oldest === undefined) break;
      this.endedSent.delete(oldest);
    }
  }

  private emit(
    sessionID: string,
    ctx: BackgroundShellContext,
    action: 'started' | 'ended',
    shell: BackgroundShellInfo,
  ): void {
    void Promise.resolve(
      this.options.sender.send(WORKER_EVENT_TYPES.SESSION_BACKGROUND_TASK, {
        ...ctx,
        sessionId: sessionID,
        action,
        shell,
      }),
    ).catch((err: unknown) => {
      this.options.logger.warn(
        `[background-shell] 上送失败 session=${sessionID} shell=${shell.id} action=${action}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  }

  /** 延迟建立进程级持久事件流（收到首个后台 shell 后启动，避免空转）。 */
  private ensureStream(): void {
    if (this.stream) return;
    const config = this.options.getStreamConfig?.();
    if (!config?.baseUrl) return;
    const stream = this.options.createStream
      ? this.options.createStream(this.streamOptions(config))
      : new ServeEventStream(this.streamOptions(config));
    this.stream = stream;
    stream.start();
  }

  private streamOptions(config: {
    baseUrl: string;
    serverPassword?: string;
  }): ServeEventStreamOptions {
    return {
      baseUrl: config.baseUrl,
      serverPassword: config.serverPassword,
      logger: this.options.logger,
      onEvent: (frame) => this.handleFrame(frame),
      onOpen: () => {
        this.options.logger.info('[background-shell] 后台任务事件流已订阅');
        // 首次连接 / 重连都做一次对账：补齐短命后台 shell 在连接建立前已结束的 ended。
        void this.resyncActiveShells().catch(() => {});
      },
      onClose: (reason, info) => {
        this.options.logger.warn(
          `[background-shell] 后台任务事件流断开（${reason}，收到 ${info.frames} 帧），将自动重连并同步 shell 状态`,
        );
      },
      onReconnect: async () => {
        await this.resyncActiveShells();
      },
    };
  }

  /**
   * 断线重连后从会话历史（Session.Message.Shell）重建后台任务状态：
   * - 历史里已不是 running 的 → 补发 ended 并移除；
   * - 历史里新出现且 running 的 → 补发 started 并纳入跟踪。
   */
  private async resyncActiveShells(): Promise<void> {
    if (!this.options.listActiveShells) return;
    // 只同步确有跟踪中任务的会话（逐个会话拉取有成本；新会话在轮次开始时主动 syncSession）。
    const sessionIds = new Set<string>();
    for (const item of this.active.values()) sessionIds.add(item.sessionID);
    for (const sessionID of sessionIds) {
      await this.syncSession(sessionID);
    }
  }
}
