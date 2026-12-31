import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { IdGeneratorService } from '../common/id-generator';
import { resyncIdPrefix } from '../common/id-resync';
import { runtimeMetrics } from '../metrics/metrics-runtime';
import { PrismaService } from '../prisma/prisma.service';
import {
  DEFAULT_TASK_WORK_DIR,
  taskDirOf,
  teamDirOf,
} from '../tasks/work-dir.util';
import {
  SESSION_BUSY_STATE,
  SESSION_TURN_STATUS,
} from './global-session.constants';
import { SessionLifecycleService } from './session-lifecycle.service';
import {
  isSessionMigrationEnabled,
  MIGRATION_LOCK_TTL_MS,
} from './session-migration.config';
import {
  SessionExportResult,
  SessionImportConflictError,
  WorkerClient,
  WorkerEndpointRef,
  WorkerUnavailableException,
} from './worker.client';
import { readWorkerEngine } from './workers.service';

export interface SessionMigrationParams {
  session: {
    id: string;
    workerId: string | null;
    instanceRef: string | null;
    busyState?: string | null;
  };
  targetWorkerId: string;
  trigger: 'preference' | 'offline' | 'manual';
}

export interface SessionMigrationResult {
  migrated: boolean;
  reason?:
    | 'disabled'
    | 'not_opencode'
    | 'source_offline'
    | 'no_instance_ref'
    | 'same_worker'
    | 'locked'
    | 'busy'
    | 'pending_questions'
    | 'export_failed'
    | 'import_failed'
    | 'bind_failed'
    | 'degraded';
  sessionId: string;
  sourceWorkerId: string;
  targetWorkerId: string;
  /** unchanged ses_ id（opencode 2.4.5 import 保留原会话 id）。 */
  instanceRef?: string;
  migrationId?: string;
  error?: string;
}

const SESSION_MIGRATION_ID_PREFIX = 'sm';

/** transcript 字节数 histogram 桶（1KB ~ 50MB）。 */
const TRANSCRIPT_BYTES_BUCKETS = [
  1024,
  10 * 1024,
  100 * 1024,
  1024 * 1024,
  10 * 1024 * 1024,
  50 * 1024 * 1024,
];

type MigrationMetricResult = 'migrated' | 'degraded' | 'failed' | 'skipped';

function classifyMigrationResult(
  reason: NonNullable<SessionMigrationResult['reason']>,
): MigrationMetricResult {
  if (reason === 'degraded') return 'degraded';
  if (
    reason === 'export_failed' ||
    reason === 'import_failed' ||
    reason === 'bind_failed'
  ) {
    return 'failed';
  }
  return 'skipped';
}

interface SessionRowForMigration {
  id: string;
  workspaceId: string | null;
  taskId: string | null;
  teamId: string | null;
  currentTeamId: string | null;
  memberId: string | null;
  seatId: string | null;
  teamMemberId: string | null;
  currentChannelId: string | null;
  workerId: string | null;
  instanceRef: string | null;
  busyState: string | null;
  migrationLockedAt: Date | null;
}

interface WorkerRowForMigration {
  id: string;
  status: string;
  opencodeVersion: string;
  capabilities: unknown;
}

/**
 * 会话迁移服务（T6）：把绑定在旧 worker 的 opencode 会话导出/导入到新 worker，
 * 保持 `Session.instanceRef` 不变（opencode 2.4.5 import 保留原 ses_ id），只迁移
 * `Session.workerId` 与 `TaskGroupInstance` 绑定。
 *
 * 失败语义：所有入口错误都不会抛给调用方（返回 `migrated:false` + reason）；
 * 锁在 finally 释放；源会话清理是回绑成功后的 best-effort 操作。
 * transcript 正文只在内存中从源 worker 透传到目标 worker，绝不写日志/DB/错误。
 */
@Injectable()
export class SessionMigrationService implements OnModuleInit {
  private readonly logger = new Logger(SessionMigrationService.name);
  /** 与 dispatcher 同源：env WORK_DIR，缺省 DEFAULT_TASK_WORK_DIR。 */
  private readonly taskWorkDirRoot: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly workerClient: WorkerClient,
    private readonly sessionLifecycle: SessionLifecycleService,
    private readonly idGen: IdGeneratorService,
    @Optional() private readonly config?: ConfigService,
  ) {
    const workDir =
      this.config?.get<string>('WORK_DIR') ?? process.env.WORK_DIR;
    this.taskWorkDirRoot =
      typeof workDir === 'string' && workDir.trim()
        ? workDir.trim()
        : DEFAULT_TASK_WORK_DIR;
  }

  /**
   * 进程启动续号：sm 前缀为进程内计数器，重启归零会导致首条迁移记录
   * 撞既有 session_migrations 主键（P2002）。按库内 <prefix>_ 现有最大序号 seed。
   */
  async onModuleInit(): Promise<void> {
    await resyncIdPrefix(
      this.prisma.sessionMigration,
      SESSION_MIGRATION_ID_PREFIX,
      this.idGen,
    );
  }

  async migrateIfNeeded(
    params: SessionMigrationParams,
  ): Promise<SessionMigrationResult> {
    const sessionId = params.session.id;
    const targetWorkerId = params.targetWorkerId;
    let sourceWorkerId = params.session.workerId ?? '';
    let instanceRef: string | undefined =
      params.session.instanceRef ?? undefined;
    const startedAt = Date.now();
    let transcriptBytes: number | undefined;

    const recordMetrics = (result: MigrationMetricResult) => {
      const labels = { result, trigger: params.trigger };
      runtimeMetrics.incCounter(
        'session_migration_total',
        '会话迁移次数（按结果与触发来源）',
        labels,
      );
      runtimeMetrics.observeHistogram(
        'session_migration_duration_seconds',
        '会话迁移耗时（秒）',
        (Date.now() - startedAt) / 1000,
        labels,
      );
      if (
        typeof transcriptBytes === 'number' &&
        Number.isFinite(transcriptBytes) &&
        transcriptBytes >= 0
      ) {
        runtimeMetrics.observeHistogram(
          'session_migration_transcript_bytes',
          '会话迁移 transcript 字节数',
          transcriptBytes,
          labels,
          TRANSCRIPT_BYTES_BUCKETS,
        );
      }
    };

    const fail = (
      reason: NonNullable<SessionMigrationResult['reason']>,
      error?: string,
      migrationId?: string,
    ): SessionMigrationResult => {
      recordMetrics(classifyMigrationResult(reason));
      return {
        migrated: false,
        reason,
        sessionId,
        sourceWorkerId,
        targetWorkerId,
        ...(instanceRef ? { instanceRef } : {}),
        ...(migrationId ? { migrationId } : {}),
        ...(error ? { error } : {}),
      };
    };

    if (!isSessionMigrationEnabled()) {
      return fail('disabled');
    }
    if (sourceWorkerId && sourceWorkerId === targetWorkerId) {
      return fail('same_worker');
    }
    if (!instanceRef || instanceRef === 'pending') {
      return fail('no_instance_ref');
    }
    if (params.session.busyState === SESSION_BUSY_STATE.running) {
      return fail('busy');
    }

    let locked = false;
    let migrationId: string | undefined;
    try {
      const row = (await this.prisma.session.findUnique({
        where: { id: sessionId },
        select: {
          id: true,
          workspaceId: true,
          taskId: true,
          teamId: true,
          currentTeamId: true,
          memberId: true,
          seatId: true,
          teamMemberId: true,
          currentChannelId: true,
          workerId: true,
          instanceRef: true,
          busyState: true,
          migrationLockedAt: true,
        },
      })) as SessionRowForMigration | null;
      if (!row) {
        return fail('source_offline', `会话 ${sessionId} 不存在`);
      }
      sourceWorkerId = row.workerId ?? sourceWorkerId;
      instanceRef = row.instanceRef ?? undefined;
      if (!sourceWorkerId) {
        return fail('source_offline', '会话未绑定源 worker');
      }
      if (sourceWorkerId === targetWorkerId) {
        return fail('same_worker');
      }
      if (!instanceRef || instanceRef === 'pending') {
        return fail('no_instance_ref');
      }
      if (
        row.busyState === SESSION_BUSY_STATE.running ||
        params.session.busyState === SESSION_BUSY_STATE.running
      ) {
        return fail('busy');
      }

      // 有 running 轮次在执行 → 不可迁移（执行互斥以 session_turns 为准）。
      const runningTurn = await this.prisma.sessionTurn.findFirst({
        where: { sessionId, status: SESSION_TURN_STATUS.running },
        select: { id: true },
      });
      if (runningTurn) return fail('busy');

      // AgentQuestion.sessionId 直接存平台 Session 主键（s_ 前缀，与 Task 非关联）。
      const pendingQuestion = await this.prisma.agentQuestion.findFirst({
        where: { sessionId, status: 'pending' },
        select: { id: true },
      });
      if (pendingQuestion) return fail('pending_questions');

      const sourceRow = await this.loadWorker(sourceWorkerId);
      if (!sourceRow || sourceRow.status !== 'online') {
        return fail(
          'source_offline',
          `source worker ${sourceWorkerId} 不在线或不存在`,
        );
      }
      if (readWorkerEngine(sourceRow.capabilities) !== 'opencode') {
        return fail(
          'not_opencode',
          `source worker ${sourceWorkerId} 非 opencode 引擎`,
        );
      }
      const targetRow = await this.loadWorker(targetWorkerId);
      if (!targetRow || targetRow.status !== 'online') {
        return fail(
          'degraded',
          `target worker ${targetWorkerId} 不在线或不存在`,
        );
      }
      if (readWorkerEngine(targetRow.capabilities) !== 'opencode') {
        return fail(
          'not_opencode',
          `target worker ${targetWorkerId} 非 opencode 引擎`,
        );
      }
      if (sourceRow.opencodeVersion !== targetRow.opencodeVersion) {
        return fail(
          'degraded',
          `opencodeVersion 不一致（source=${sourceRow.opencodeVersion} target=${targetRow.opencodeVersion}）`,
        );
      }

      // 抢占会话迁移锁：未锁或陈旧锁（超过 TTL）可回收；busy 不可抢。
      const lockAt = new Date();
      const staleBefore = new Date(lockAt.getTime() - MIGRATION_LOCK_TTL_MS);
      const claimed = await this.prisma.session.updateMany({
        where: {
          id: sessionId,
          busyState: { not: SESSION_BUSY_STATE.running },
          OR: [
            { migrationLockedAt: null },
            { migrationLockedAt: { lt: staleBefore } },
          ],
        },
        data: { migrationLockedAt: lockAt },
      });
      if ((claimed?.count ?? 0) === 0) {
        return fail('locked');
      }
      locked = true;

      const sourceRef: WorkerEndpointRef = {
        id: sourceRow.id,
        capabilities: sourceRow.capabilities as Record<string, unknown>,
      };
      const targetRef: WorkerEndpointRef = {
        id: targetRow.id,
        capabilities: targetRow.capabilities as Record<string, unknown>,
      };

      // 先建行再落外层 migrationId：create 失败（含主键冲突）时 migrationId 仍为
      // undefined，外层 catch 不会把既有同 id 记录误标为 failed。
      const createMigrationRow = async (id: string) => {
        await this.prisma.sessionMigration.create({
          data: {
            id,
            workspaceId: row.workspaceId ?? 'ws_default',
            sessionId,
            memberId: row.memberId ?? null,
            seatId: row.seatId ?? row.teamMemberId ?? null,
            teamId: row.teamId ?? row.currentTeamId ?? null,
            channelId: row.currentChannelId ?? null,
            trigger: params.trigger,
            status: 'pending',
            oldWorkerId: sourceWorkerId,
            oldInstanceRef: instanceRef,
            startedAt: new Date(),
          },
        });
      };
      const createdId =
        await this.createMigrationWithResync(createMigrationRow);
      migrationId = createdId;

      const currentMigrationId = migrationId;
      const currentInstanceRef = instanceRef;

      // 1) Export（transcript 只在内存中流转，不落日志/DB）。
      let exported: SessionExportResult;
      try {
        exported = await this.workerClient.exportSession(
          sourceRef,
          currentInstanceRef,
          { sanitize: false },
        );
      } catch (err) {
        const msg = this.errorText(err);
        const unreachableOrNotFound =
          err instanceof WorkerUnavailableException &&
          (err.httpStatus === undefined || err.httpStatus === 404);
        await this.updateMigration(currentMigrationId, {
          status: unreachableOrNotFound ? 'degraded' : 'failed',
          error: this.truncate(msg),
          finishedAt: new Date(),
        });
        return fail(
          unreachableOrNotFound ? 'degraded' : 'export_failed',
          msg,
          currentMigrationId,
        );
      }

      const serialized = JSON.stringify(exported.data);
      const computedBytes = Buffer.byteLength(serialized, 'utf8');
      transcriptBytes =
        exported.byteSize > 0 ? exported.byteSize : computedBytes;
      const checksum = createHash('sha256').update(serialized).digest('hex');
      const messageCount =
        exported.messageCount ?? exported.data.messages?.length ?? 0;
      await this.updateMigration(currentMigrationId, {
        status: 'exported',
        newWorkerId: targetWorkerId,
        newInstanceRef: currentInstanceRef,
        transcriptBytes,
        messageCount,
        checksum,
      });

      // 2) Import（目录规则镜像 worker-dispatcher.resolveAgentWorkDir）。
      const directory = await this.resolveDirectory(row);
      let importedSessionId = currentInstanceRef;
      try {
        const imported = await this.workerClient.importSession(
          targetRef,
          exported.data,
          directory,
        );
        importedSessionId = imported.sessionId || currentInstanceRef;
      } catch (err) {
        if (err instanceof SessionImportConflictError) {
          const conflictId = err.sessionId ?? currentInstanceRef;
          let matches = false;
          try {
            const messages = await this.workerClient.getMessages(
              targetRef,
              conflictId,
              { limit: Math.max(messageCount + 1, 1) },
            );
            matches =
              conflictId === currentInstanceRef &&
              Array.isArray(messages) &&
              messages.length === messageCount;
          } catch (probeErr) {
            this.logger.warn(
              `迁移 import 409 幂等校验失败 migration=${currentMigrationId} session=${sessionId}: ${this.errorText(probeErr)}`,
            );
          }
          const failImport = async (errorText: string) => {
            await this.updateMigration(currentMigrationId, {
              status: 'failed',
              error: this.truncate(errorText),
              finishedAt: new Date(),
            });
            return fail('import_failed', errorText, currentMigrationId);
          };
          if (matches) {
            importedSessionId = conflictId;
            this.logger.warn(
              `迁移 import 409 且目标消息数一致，按幂等成功继续 migration=${currentMigrationId} session=${sessionId}`,
            );
          } else if (conflictId === currentInstanceRef) {
            // 目标残留的是陈旧副本（消息数不一致）：删除后重试一次 import。
            this.logger.warn(
              `迁移 import 409 且目标消息数不一致，删除陈旧目标会话后重试 migration=${currentMigrationId} session=${sessionId} conflict=${conflictId}`,
            );
            try {
              await this.workerClient.deleteSession(targetRef, conflictId);
            } catch (deleteErr) {
              return failImport(this.errorText(deleteErr));
            }
            try {
              const retried = await this.workerClient.importSession(
                targetRef,
                exported.data,
                directory,
              );
              importedSessionId = retried.sessionId || currentInstanceRef;
            } catch (retryErr) {
              return failImport(this.errorText(retryErr));
            }
          } else {
            return failImport(this.errorText(err));
          }
        } else {
          const msg = this.errorText(err);
          await this.updateMigration(currentMigrationId, {
            status: 'failed',
            error: this.truncate(msg),
            finishedAt: new Date(),
          });
          return fail('import_failed', msg, currentMigrationId);
        }
      }
      await this.updateMigration(currentMigrationId, {
        status: 'imported',
        newInstanceRef: importedSessionId,
      });

      // 3) Transactional rebind (keep instanceRef; soft-remove old TaskGroupInstance;
      //    upsert new TaskGroupInstance; clear migrationLockedAt last).
      try {
        await this.sessionLifecycle.rebindWorkerPreservingInstanceRef(
          sessionId,
          targetWorkerId,
          {
            expectedOldWorkerId: sourceWorkerId,
            expectedInstanceRef: currentInstanceRef,
          },
        );
      } catch (err) {
        const msg = this.errorText(err);
        await this.updateMigration(currentMigrationId, {
          status: 'rolled_back',
          error: this.truncate(msg),
          finishedAt: new Date(),
        });
        return fail('bind_failed', msg, currentMigrationId);
      }

      await this.updateMigration(currentMigrationId, {
        status: 'bound',
        newInstanceRef: currentInstanceRef,
        finishedAt: new Date(),
      });

      // 4) Best-effort cleanup of source session AFTER successful rebind.
      try {
        await this.workerClient.deleteSession(sourceRef, currentInstanceRef);
      } catch (err) {
        this.logger.warn(
          `迁移后源会话清理失败（best-effort，不影响迁移结果） migration=${currentMigrationId} session=${sessionId} source=${sourceWorkerId}: ${this.errorText(err)}`,
        );
      }

      recordMetrics('migrated');
      return {
        migrated: true,
        sessionId,
        sourceWorkerId,
        targetWorkerId,
        instanceRef: currentInstanceRef,
        migrationId: currentMigrationId,
      };
    } catch (err) {
      const msg = this.errorText(err);
      this.logger.warn(
        `会话迁移异常 session=${sessionId} source=${sourceWorkerId} target=${targetWorkerId}: ${msg}`,
      );
      if (migrationId) {
        await this.updateMigration(migrationId, {
          status: 'failed',
          error: this.truncate(msg),
          finishedAt: new Date(),
        });
      }
      return fail('degraded', msg, migrationId);
    } finally {
      if (locked) {
        try {
          await this.prisma.session.updateMany({
            where: { id: sessionId },
            data: { migrationLockedAt: null },
          });
        } catch (err) {
          this.logger.warn(
            `释放会话迁移锁失败 session=${sessionId}: ${this.errorText(err)}`,
          );
        }
      }
    }
  }

  /**
   * 该会话最新一笔已成功绑定（status='bound'）且尚未下发节点变更提示的迁移记录。
   * fail-open：无记录或查询失败返回 null，绝不抛给 dispatcher。
   */
  async getPendingNotice(sessionId: string): Promise<{
    migrationId: string;
    oldWorkerId: string;
    newWorkerId: string;
  } | null> {
    try {
      const row = await this.prisma.sessionMigration.findFirst({
        where: { sessionId, status: 'bound', notifiedAt: null },
        orderBy: { finishedAt: 'desc' },
        select: { id: true, oldWorkerId: true, newWorkerId: true },
      });
      if (!row || !row.newWorkerId) {
        return null;
      }
      return {
        migrationId: row.id,
        oldWorkerId: row.oldWorkerId,
        newWorkerId: row.newWorkerId,
      };
    } catch (err) {
      this.logger.warn(
        `查询会话迁移待下发提示失败 session=${sessionId}: ${this.errorText(err)}`,
      );
      return null;
    }
  }

  /** 标记迁移记录的执行节点变更提示已下发（只更新尚未标记的行）；失败仅告警。 */
  async markNoticeDelivered(migrationId: string): Promise<void> {
    try {
      await this.prisma.sessionMigration.updateMany({
        where: { id: migrationId, notifiedAt: null },
        data: { notifiedAt: new Date() },
      });
    } catch (err) {
      this.logger.warn(
        `标记会话迁移提示已下发失败 migration=${migrationId}: ${this.errorText(err)}`,
      );
    }
  }

  private async loadWorker(
    workerId: string,
  ): Promise<WorkerRowForMigration | null> {
    return (await this.prisma.worker.findUnique({
      where: { id: workerId },
      select: {
        id: true,
        status: true,
        opencodeVersion: true,
        capabilities: true,
      },
    })) as WorkerRowForMigration | null;
  }

  /**
   * 解析目标 worker 上会话导入目录，镜像 WorkerDispatcher.resolveAgentWorkDir：
   * - taskId 非空 → taskDirOf(root, taskId, task.workspaceId) = <root>/tasks/<taskId>；
   * - taskId 为空 → teamDirOf(root, teamId, team.workspaceId) = <root>/teams/<teamId>；
   * - root = env WORK_DIR（缺省 DEFAULT_TASK_WORK_DIR）；
   * - 非默认空间由 workspaceWorkRoot 追加 /workspaces/<ws> 段。
   * 会话维度取 Session.taskId 与 Session.teamId（缺省回退 currentTeamId）。
   */
  private async resolveDirectory(
    session: Pick<
      SessionRowForMigration,
      'taskId' | 'teamId' | 'currentTeamId'
    >,
  ): Promise<string> {
    if (session.taskId) {
      const task = await this.prisma.task.findUnique({
        where: { id: session.taskId },
        select: { workspaceId: true },
      });
      return taskDirOf(
        this.taskWorkDirRoot,
        session.taskId,
        task?.workspaceId ?? undefined,
      );
    }
    const teamId = session.teamId ?? session.currentTeamId ?? '';
    let workspaceId: string | undefined;
    if (teamId) {
      const team = await this.prisma.team.findUnique({
        where: { id: teamId },
        select: { workspaceId: true },
      });
      workspaceId = team?.workspaceId ?? undefined;
    }
    return teamDirOf(this.taskWorkDirRoot, teamId, workspaceId);
  }

  /**
   * 分配 id 并创建 session_migrations 行；主键冲突（P2002）说明进程内计数器与
   * 库内存量不同步，补续号后重试一次。最多 2 次尝试，失败则抛出（migrationId
   * 保持 undefined，不污染既有行）。
   */
  private async createMigrationWithResync(
    createRow: (id: string) => Promise<void>,
  ): Promise<string> {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const candidateId = await this.idGen.nextId(SESSION_MIGRATION_ID_PREFIX);
      try {
        await createRow(candidateId);
        return candidateId;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code !== 'P2002' || attempt >= 2) {
          throw err;
        }
        this.logger.warn(
          `session_migrations 主键冲突 id=${candidateId}，重新同步 sm 前缀后续号重试`,
        );
        await resyncIdPrefix(
          this.prisma.sessionMigration,
          SESSION_MIGRATION_ID_PREFIX,
          this.idGen,
        );
      }
    }
    throw new Error('session_migrations 创建失败（重试耗尽）');
  }

  private async updateMigration(
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.prisma.sessionMigration.update({
        where: { id },
        data: data as never,
      });
    } catch (err) {
      this.logger.warn(
        `session_migrations 更新失败 id=${id}: ${this.errorText(err)}`,
      );
    }
  }

  private errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private truncate(text: string, max = 1024): string {
    return text.length > max ? text.slice(0, max) : text;
  }
}
