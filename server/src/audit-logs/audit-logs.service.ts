import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { IdGeneratorService } from '../common/id-generator';
import { resyncIdPrefix } from '../common/id-resync';
import {
  normalizePage,
  normalizePageSize,
  pageToSkipTake,
  paginated,
} from '../common/pagination';
import { getTenantContext } from '../common/tenant/tenant-context';
import { getRequestId } from '../common/request-context/request-context';
import { TENANT_WORKSPACE_ID } from '../common/tenant/tenant.constants';
import { PrismaService } from '../prisma/prisma.service';
import {
  AUDIT_LOG_ERRORS,
  AUDIT_LOG_FIELD_LIMITS,
  AUDIT_LOG_ID_PREFIX,
} from './audit-logs.constants';
import { QueryAuditLogDto } from './dto/query-audit-log.dto';

/** 写入一条审计日志的入参（内部调用；扩展字段统一收进 metadata）。 */
export interface RecordAuditLogInput {
  /** 可选显式空间（后台定时器无请求上下文时使用；正常请求由租户中间件注入） */
  workspaceId?: string;
  actorType?: string;
  actorId?: string;
  action: string;
  category?: string;
  severity?: string;
  target?: string;
  summary?: string;
  metadata?: Record<string, unknown> | null;
}

/** 截断到列宽上限（防超长报错；保留原文前段）。 */
function clamp(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function normalizeText(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed === '' ? fallback : trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 审计日志服务（通用留痕中心）。
 *
 * 当前写入方：
 * - worker（经 `audit.log` 事件 → WorkerEventIngress）：opencode 模型审计；
 * - server WorkerDispatcher：静默/空闲看门狗审计；
 * - **后续用户操作**：统一调用 `record()` / `recordBestEffort()`，约定
 *   `actorType='user'`、`actorId=userId`、`category='user_operation'`、
 *   `action='<域>.<对象>.<行为>'`、`target='<资源类型>:<资源id>'`。
 *
 * 读取方：系统管理「审计日志」页（GET /audit-logs，AdminGuard）。
 */
@Injectable()
export class AuditLogsService implements OnModuleInit {
  private readonly logger = new Logger(AuditLogsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly idGen: IdGeneratorService,
  ) {}

  async onModuleInit(): Promise<void> {
    await resyncIdPrefix(this.prisma.auditLog, AUDIT_LOG_ID_PREFIX, this.idGen);
  }

  /** 写入一条审计日志（失败上抛；需要 best-effort 的调用方用 recordBestEffort）。 */
  async record(input: RecordAuditLogInput): Promise<unknown> {
    const action = normalizeText(input.action, '');
    if (!action) {
      throw new BadRequestException({
        code: AUDIT_LOG_ERRORS.FIELD_INVALID,
        message: 'action 不能为空',
      });
    }
    const actorType = clamp(
      normalizeText(input.actorType, 'system').toLowerCase(),
      AUDIT_LOG_FIELD_LIMITS.actorType,
    );
    const actorId = clamp(
      normalizeText(input.actorId, 'system'),
      AUDIT_LOG_FIELD_LIMITS.actorId,
    );
    const category = clamp(
      normalizeText(input.category, 'system').toLowerCase(),
      AUDIT_LOG_FIELD_LIMITS.category,
    );
    const severity = clamp(
      normalizeText(input.severity, 'info').toLowerCase(),
      AUDIT_LOG_FIELD_LIMITS.severity,
    );
    const target = clamp(
      normalizeText(input.target, '-'),
      AUDIT_LOG_FIELD_LIMITS.target,
    );
    const summary = clamp(
      normalizeText(input.summary, action),
      AUDIT_LOG_FIELD_LIMITS.summary,
    );
    const workspaceId =
      input.workspaceId?.trim() ||
      getTenantContext()?.workspaceId ||
      TENANT_WORKSPACE_ID.DEFAULT;
    const metadata = this.mergeMetadata(input.metadata);
    const id = await this.idGen.nextId(AUDIT_LOG_ID_PREFIX);
    return this.prisma.auditLog.create({
      data: {
        id,
        workspaceId,
        actorType,
        actorId,
        action: clamp(action, AUDIT_LOG_FIELD_LIMITS.action),
        category,
        severity,
        target,
        summary,
        ...(metadata !== undefined
          ? { metadata: metadata as Prisma.InputJsonValue }
          : {}),
      },
    });
  }

  /**
   * 合并 requestId（metadata.requestId 优先，其次 ALS 请求上下文），并确保 metadata JSON-safe。
   * 显式 metadata.requestId 非空时保留；否则用上下文 requestId 补齐。
   */
  private mergeMetadata(
    metadata: Record<string, unknown> | null | undefined,
  ): Record<string, unknown> | undefined {
    const explicitRequestId = isPlainObject(metadata)
      ? normalizeText((metadata as Record<string, unknown>).requestId, '')
      : '';
    const resolvedRequestId = explicitRequestId || getRequestId() || '';
    const base = isPlainObject(metadata)
      ? { ...(metadata as Record<string, unknown>) }
      : undefined;

    if (!resolvedRequestId && base === undefined) {
      return undefined;
    }

    const merged: Record<string, unknown> = base ?? {};
    if (resolvedRequestId) {
      merged.requestId = resolvedRequestId;
    }
    if (Object.keys(merged).length === 0) {
      return undefined;
    }
    return this.toJsonSafe(merged);
  }

  private toJsonSafe(value: Record<string, unknown>): Record<string, unknown> {
    try {
      return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
    } catch (_err) {
      return { note: 'metadata_not_json_serializable' };
    }
  }

  /**
   * 用户操作审计便捷入口（后续各业务模块记录用户操作统一走这里）：
   * - actorType 固定 'user'，actorId = 操作者 user id；
   * - category 默认 'user_operation'，action 用 `<域>.<对象>.<行为>`；
   * - target 用 `<资源类型>:<资源id>`；扩展信息放 metadata。
   */
  async recordUserOperation(input: {
    actorId: string;
    action: string;
    target: string;
    summary?: string;
    category?: string;
    severity?: string;
    workspaceId?: string;
    metadata?: Record<string, unknown> | null;
  }): Promise<unknown> {
    return this.record({
      workspaceId: input.workspaceId,
      actorType: 'user',
      actorId: input.actorId,
      action: input.action,
      category: input.category ?? 'user_operation',
      severity: input.severity ?? 'info',
      target: input.target,
      summary: input.summary,
      metadata: input.metadata,
    });
  }

  /** 安全事件审计便捷入口（category=security；失败语义由调用方选择）。 */
  async recordSecurity(input: {
    actorType?: string;
    actorId?: string;
    action: string;
    severity?: string;
    target?: string;
    summary?: string;
    workspaceId?: string;
    metadata?: Record<string, unknown> | null;
  }): Promise<unknown> {
    return this.record({
      workspaceId: input.workspaceId,
      actorType: input.actorType ?? 'system',
      actorId: input.actorId ?? 'system',
      action: input.action,
      category: 'security',
      severity: input.severity ?? 'info',
      target: input.target ?? '-',
      summary: input.summary,
      metadata: input.metadata,
    });
  }

  /** best-effort 写入：审计失败只告警，不阻断调用方主链路。 */
  async recordBestEffort(input: RecordAuditLogInput): Promise<void> {
    try {
      await this.record(input);
    } catch (err) {
      this.logger.warn(
        `[audit] 审计日志写入失败 action=${input.action}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /** best-effort 安全事件审计：失败只告警，不阻断调用方主链路。 */
  async recordSecurityBestEffort(
    input: Parameters<AuditLogsService['recordSecurity']>[0],
  ): Promise<void> {
    try {
      await this.recordSecurity(input);
    } catch (err) {
      this.logger.warn(
        `[audit] security 审计日志写入失败 action=${input.action}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /** 分页查询（系统管理页）。 */
  async findAll(query: QueryAuditLogDto) {
    const page = normalizePage(query.page);
    const pageSize = normalizePageSize(query.pageSize);
    const { skip, take } = pageToSkipTake(page, pageSize);
    const where: Prisma.AuditLogWhereInput = {};
    if (query.category?.trim())
      where.category = query.category.trim().toLowerCase();
    if (query.severity?.trim())
      where.severity = query.severity.trim().toLowerCase();
    if (query.actorType?.trim())
      where.actorType = query.actorType.trim().toLowerCase();
    if (query.action?.trim()) where.action = query.action.trim();
    if (query.actorId?.trim())
      where.actorId = { contains: query.actorId.trim() };
    if (query.target?.trim()) where.target = { contains: query.target.trim() };
    if (query.query?.trim()) {
      const q = query.query.trim();
      where.OR = [
        { action: { contains: q } },
        { summary: { contains: q } },
        { target: { contains: q } },
        { actorId: { contains: q } },
      ];
    }
    if (query.from || query.to) {
      const createdAt: Prisma.DateTimeFilter = {};
      if (query.from) {
        const from = new Date(query.from);
        if (!Number.isNaN(from.getTime())) createdAt.gte = from;
      }
      if (query.to) {
        const to = new Date(query.to);
        if (!Number.isNaN(to.getTime())) createdAt.lte = to;
      }
      if (Object.keys(createdAt).length > 0) where.createdAt = createdAt;
    }
    const [items, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take,
      }),
      this.prisma.auditLog.count({ where }),
    ]);
    return paginated(items, total, page, pageSize);
  }

  async findOne(id: string) {
    const row = await this.prisma.auditLog.findUnique({ where: { id } });
    if (!row) {
      throw new NotFoundException({
        code: AUDIT_LOG_ERRORS.NOT_FOUND,
        message: `审计日志 ${id} 不存在`,
      });
    }
    return row;
  }
}
