import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { normalizePage, normalizePageSize } from '../common/pagination';
import { IdGeneratorService } from '../common/id-generator';
import { resyncIdPrefix } from '../common/id-resync';
import { PrismaService } from '../prisma/prisma.service';
import { QueryFeedbackDto, UpdateFeedbackDto } from './dto/feedback.dto';
import { buildFeedbackCsv } from './feedback-export.util';
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_DEDUPE_ACTIVE_STATUSES,
  FEEDBACK_ERRORS,
  FEEDBACK_SEVERITIES,
  FEEDBACK_STATUSES,
  FEEDBACK_TRANSITIONS,
  computeFeedbackDedupeKey,
  type FeedbackCategory,
  type FeedbackReportStatus,
  type FeedbackStatus,
} from './feedback.constants';

/** Feedback 主键前缀（15 篇 §2.2：<prefix>_<零填充序号>，fb_0000000001 起）。 */
export const FEEDBACK_ID_PREFIX = 'fb';

/** 正文字段上限（TEXT 列，服务层防滥用收口；超限 400 而非落库截断）。 */
const FEEDBACK_MAX_CONTENT_CHARS = 20000;
/** evidence 字符串上限（JSON 列，字符串形态时收口）。 */
const FEEDBACK_MAX_EVIDENCE_CHARS = 8000;

/** feedback_report 入参（MCP 路径；REST 暂不开放人工上报）。 */
export interface ReportFeedbackInput {
  category: string;
  target?: string | null;
  severity?: string | null;
  title: string;
  content: string;
  /** 原始报错/返回值片段（字符串或对象原样落 Json 列；上报方自行脱敏）。 */
  evidence?: string | null;
  // 溯源上下文（全部可选软关联）
  teamId?: string | null;
  taskId?: string | null;
  sessionId?: string | null;
  // 上报者（best-effort，解析失败允许为空——反馈通道不因身份问题 fail）
  createdBy?: string | null;
  sourceType?: 'agent' | 'user';
  sourceAgentId?: string | null;
  sourceInstanceId?: string | null;
}

export interface ReportFeedbackResult {
  feedbackId: string;
  status: FeedbackReportStatus;
  /** status=duplicate 时指向的既有反馈（含标题/状态，供上报方判断是否补充证据）。 */
  existing?: {
    id: string;
    title: string;
    status: string;
    createdAt: Date;
  };
}

/**
 * 平台反馈服务（platform-feedback：Agent 上报 + 管理员审核）。
 *
 * - **平台级反馈池**：无 workspaceId、不登记租户模型注册表（对齐域注释）；
 *   上下文（teamId/taskId/sessionId）为软关联，不建 FK。
 * - **report**：dedupeKey 活跃期查重（check-then-insert 竞态接受，对齐 memory
 *   contentHash 口径）→ 命中返 duplicate（不新建），未命中落库返 created。
 * - **findAll/findOne**：管理页列表/详情；软删三态过滤（对齐 memories archived）。
 * - **update**：管理员审核流转（FEEDBACK_TRANSITIONS 显式迁移表，非法迁移 409）；
 *   duplicate 必须带 duplicateOf 且指向存在的活跃行。
 * - **softDelete**：软删（deletedAt=now），列表默认不可见。
 */
@Injectable()
export class FeedbackService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly idGen: IdGeneratorService,
  ) {}

  /**
   * 进程启动对齐 Feedback 域前缀序号（重启续号，fb_ 前缀）。
   * 复用 common/id-resync.ts 的 resyncIdPrefix（防重启计数器归零撞主键，
   * 见 common/id-resync.guard.spec.ts 守卫）。
   */
  async onModuleInit(): Promise<void> {
    await resyncIdPrefix(this.prisma.feedback, FEEDBACK_ID_PREFIX, this.idGen);
  }

  // ==================================================================
  // 上报（MCP feedback_report 路径）
  // ==================================================================

  /**
   * 上报一条平台反馈：字段校验 → dedupeKey 活跃期查重 → 落库。
   *
   * 查重口径：同 dedupeKey（category|target|归一化 title）且状态处于活跃期
   * （new/triaged/accepted）→ 返回既有行 {status:'duplicate'}，不新建；
   * fixed/rejected/duplicate/软删之后再报 = 新问题/回归，正常新建。
   */
  async report(input: ReportFeedbackInput): Promise<ReportFeedbackResult> {
    const category = this.assertEnum(
      input.category,
      FEEDBACK_CATEGORIES,
      'category',
    ) as FeedbackCategory;
    const severity = (input.severity ?? FEEDBACK_SEVERITIES.minor) as string;
    this.assertEnum(severity, FEEDBACK_SEVERITIES, 'severity');
    const title = (input.title ?? '').trim();
    if (!title) {
      throw new BadRequestException({
        code: FEEDBACK_ERRORS.FEEDBACK_FIELD_INVALID,
        message: 'title 不能为空',
      });
    }
    if (title.length > 512) {
      throw new BadRequestException({
        code: FEEDBACK_ERRORS.FEEDBACK_FIELD_INVALID,
        message: `title 超过 512 字符上限（实际 ${title.length}）`,
      });
    }
    const content = (input.content ?? '').trim();
    if (!content) {
      throw new BadRequestException({
        code: FEEDBACK_ERRORS.FEEDBACK_FIELD_INVALID,
        message: 'content 不能为空（现象 + 复现 + 期望）',
      });
    }
    if (content.length > FEEDBACK_MAX_CONTENT_CHARS) {
      throw new BadRequestException({
        code: FEEDBACK_ERRORS.FEEDBACK_FIELD_INVALID,
        message: `content 超过 ${FEEDBACK_MAX_CONTENT_CHARS} 字符上限（实际 ${content.length}）`,
      });
    }
    const target = (input.target ?? '').trim() || null;
    if (target && target.length > 191) {
      throw new BadRequestException({
        code: FEEDBACK_ERRORS.FEEDBACK_FIELD_INVALID,
        message: `target 超过 191 字符上限（实际 ${target.length}）`,
      });
    }
    let evidence: Prisma.InputJsonValue | null = null;
    if (input.evidence !== undefined && input.evidence !== null) {
      if (typeof input.evidence === 'string') {
        const ev = input.evidence.trim();
        if (ev) {
          if (ev.length > FEEDBACK_MAX_EVIDENCE_CHARS) {
            throw new BadRequestException({
              code: FEEDBACK_ERRORS.FEEDBACK_FIELD_INVALID,
              message: `evidence 超过 ${FEEDBACK_MAX_EVIDENCE_CHARS} 字符上限（实际 ${ev.length}），请截取关键片段`,
            });
          }
          evidence = ev as Prisma.InputJsonValue;
        }
      } else if (
        typeof input.evidence === 'object' &&
        !Array.isArray(input.evidence)
      ) {
        evidence = input.evidence as Prisma.InputJsonValue;
      } else {
        throw new BadRequestException({
          code: FEEDBACK_ERRORS.FEEDBACK_FIELD_INVALID,
          message: 'evidence 仅支持字符串或对象',
        });
      }
    }

    const dedupeKey = computeFeedbackDedupeKey(category, target, title);
    const duplicate = await this.prisma.feedback.findFirst({
      where: {
        dedupeKey,
        deletedAt: null,
        status: { in: [...FEEDBACK_DEDUPE_ACTIVE_STATUSES] },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, title: true, status: true, createdAt: true },
    });
    if (duplicate) {
      return {
        feedbackId: duplicate.id,
        status: 'duplicate',
        existing: {
          id: duplicate.id,
          title: duplicate.title,
          status: duplicate.status,
          createdAt: duplicate.createdAt,
        },
      };
    }

    const feedback = await this.prisma.feedback.create({
      data: {
        id: await this.idGen.nextId(FEEDBACK_ID_PREFIX),
        category,
        target,
        severity,
        title,
        content,
        evidence,
        teamId: input.teamId ?? null,
        taskId: input.taskId ?? null,
        sessionId: input.sessionId ?? null,
        createdBy: input.createdBy ?? null,
        sourceType: input.sourceType ?? 'agent',
        sourceAgentId: input.sourceAgentId ?? null,
        sourceInstanceId: input.sourceInstanceId ?? null,
        dedupeKey,
      },
    });
    return { feedbackId: feedback.id, status: 'created' };
  }

  // ==================================================================
  // 查询（REST 管理页 + MCP feedback_list 共用）
  // ==================================================================

  /**
   * GET /feedback：status/category/severity 过滤 + target/query 模糊 +
   * taskId 溯源过滤 + 软删三态 + 分页。返回 {items, total, page, pageSize}
   * （对齐 memories/issues 平台模式）。
   */
  async findAll(query: QueryFeedbackDto = {}) {
    const page = normalizePage(query.page);
    const pageSize = normalizePageSize(query.pageSize);
    const where = this.buildWhere(query);
    const [items, total] = await Promise.all([
      this.prisma.feedback.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.feedback.count({ where }),
    ]);
    return { items, total, page, pageSize };
  }

  /**
   * GET /feedback/export：按当前筛选条件导出**全部**反馈为 CSV（不分页）。
   * 与 findAll 共用 buildWhere，保证「页面看到什么筛选，就导出什么」。
   */
  async exportCsv(query: QueryFeedbackDto = {}): Promise<string> {
    const where = this.buildWhere(query);
    const rows = await this.prisma.feedback.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }],
    });
    return buildFeedbackCsv(rows);
  }

  /** 列表/导出共用的筛选条件（软删三态 + status/category/severity/taskId/target/query）。 */
  private buildWhere(query: QueryFeedbackDto): Prisma.FeedbackWhereInput {
    return {
      ...(query.deleted === true
        ? { deletedAt: { not: null } }
        : { deletedAt: null }),
      ...(query.status ? { status: query.status } : {}),
      ...(query.category ? { category: query.category } : {}),
      ...(query.severity ? { severity: query.severity } : {}),
      ...(query.taskId ? { taskId: query.taskId } : {}),
      ...(query.target ? { target: { contains: query.target } } : {}),
      ...(query.query
        ? {
            OR: [
              { title: { contains: query.query } },
              { content: { contains: query.query } },
            ],
          }
        : {}),
    };
  }

  /** GET /feedback/:id：详情（含已软删行，管理页需要看到软删历史）。 */
  async findOne(id: string) {
    const feedback = await this.prisma.feedback.findUnique({
      where: { id },
    });
    if (!feedback) {
      throw new NotFoundException({
        code: FEEDBACK_ERRORS.FEEDBACK_NOT_FOUND,
        message: `反馈不存在：${id}`,
      });
    }
    return feedback;
  }

  // ==================================================================
  // 审核（REST 管理页，AdminGuard 前置）
  // ==================================================================

  /**
   * PATCH /feedback/:id：status/reviewNote/duplicateOf 部分更新（至少一个）。
   *
   * - status 变更按 FEEDBACK_TRANSITIONS 显式迁移表校验，非法迁移 409；
   *   同值（如 new→new）视为 no-op 放行（幂等）。
   * - status=duplicate 必须同时给 duplicateOf（或行上已有），且指向存在的
   *   活跃行 → 否则 400 FEEDBACK_DUPLICATE_REF_INVALID。
   * - 任何状态变更/备注更新都记 reviewedBy/reviewedAt（reviewNote 单独更新也记）。
   */
  async update(id: string, dto: UpdateFeedbackDto, reviewerId?: string) {
    const existing = await this.prisma.feedback.findUnique({
      where: { id },
      select: { id: true, status: true, duplicateOf: true, deletedAt: true },
    });
    if (!existing || existing.deletedAt) {
      throw new NotFoundException({
        code: FEEDBACK_ERRORS.FEEDBACK_NOT_FOUND,
        message: `反馈不存在：${id}`,
      });
    }
    const data: Prisma.FeedbackUpdateInput = {};
    const nextStatus = dto.status as FeedbackStatus | undefined;
    const hasStatus = nextStatus !== undefined;
    const hasNote = dto.reviewNote !== undefined;
    const hasDupRef = dto.duplicateOf !== undefined;
    if (!hasStatus && !hasNote && !hasDupRef) {
      throw new BadRequestException({
        code: FEEDBACK_ERRORS.FEEDBACK_UPDATE_EMPTY,
        message: '请求体未携带任何可更新字段（status/reviewNote/duplicateOf）',
      });
    }

    if (hasStatus) {
      this.assertEnum(nextStatus as string, FEEDBACK_STATUSES, 'status');
      if (nextStatus !== existing.status) {
        const allowed =
          FEEDBACK_TRANSITIONS[existing.status as FeedbackStatus] ?? [];
        if (!allowed.includes(nextStatus as FeedbackStatus)) {
          throw new ConflictException({
            code: FEEDBACK_ERRORS.FEEDBACK_TRANSITION_INVALID,
            message: `非法状态流转：${existing.status} → ${nextStatus}（允许：${allowed.join(' / ') || '无'}）`,
          });
        }
        data.status = nextStatus as string;
      }
    }

    // duplicate 引用校验：目标状态（或行上既有的）为 duplicate 时必须有有效 duplicateOf
    const effectiveDupRef = hasDupRef
      ? dto.duplicateOf
      : (nextStatus ?? existing.status) === FEEDBACK_STATUSES.duplicate
        ? existing.duplicateOf
        : undefined;
    if (hasDupRef) {
      data.duplicateOf = dto.duplicateOf ?? null;
    }
    const finalStatus = (nextStatus ?? existing.status) as string;
    if (finalStatus === FEEDBACK_STATUSES.duplicate) {
      const refId = (effectiveDupRef ?? '').trim();
      if (!refId) {
        throw new BadRequestException({
          code: FEEDBACK_ERRORS.FEEDBACK_DUPLICATE_REF_INVALID,
          message:
            'status=duplicate 必须同时提供 duplicateOf（指向原始反馈 id）；若原行已是重复，可改用其他状态',
        });
      }
      const original = await this.prisma.feedback.findUnique({
        where: { id: refId },
        select: { id: true, deletedAt: true },
      });
      if (!original || original.deletedAt) {
        throw new BadRequestException({
          code: FEEDBACK_ERRORS.FEEDBACK_DUPLICATE_REF_INVALID,
          message: `duplicateOf 指向的反馈不存在或已软删：${refId}`,
        });
      }
      if (refId === id) {
        throw new BadRequestException({
          code: FEEDBACK_ERRORS.FEEDBACK_DUPLICATE_REF_INVALID,
          message: 'duplicateOf 不能指向反馈自身',
        });
      }
    }

    if (hasNote) data.reviewNote = dto.reviewNote;
    if (hasStatus || hasNote) {
      if (reviewerId) data.reviewedBy = reviewerId;
      data.reviewedAt = new Date();
    }

    return this.prisma.feedback.update({
      where: { id },
      data,
    });
  }

  /** DELETE /feedback/:id：软删（deletedAt=now，列表默认不可见；对齐 memories 归档语义）。 */
  async softDelete(id: string) {
    const existing = await this.prisma.feedback.findUnique({
      where: { id },
      select: { id: true, deletedAt: true },
    });
    if (!existing || existing.deletedAt) {
      throw new NotFoundException({
        code: FEEDBACK_ERRORS.FEEDBACK_NOT_FOUND,
        message: `反馈不存在：${id}`,
      });
    }
    return this.prisma.feedback.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  /** 枚举字段校验（非法值 400 FEEDBACK_FIELD_INVALID，对齐 report 的口径）；返回收窄后的值。 */
  private assertEnum<T extends string>(
    value: string | null | undefined,
    allowed: Record<string, T>,
    field: string,
  ): T {
    const matched = (allowed as Record<string, unknown>)[value ?? ''];
    if (matched === undefined) {
      throw new BadRequestException({
        code: FEEDBACK_ERRORS.FEEDBACK_FIELD_INVALID,
        message: `非法 ${field}：${String(value)}（允许：${Object.values(allowed).join(' / ')}）`,
      });
    }
    return matched as T;
  }
}
