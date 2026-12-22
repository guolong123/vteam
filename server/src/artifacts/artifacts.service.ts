import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  normalizePage,
  normalizePageSize as normalizePageSizeValue,
} from '../common/pagination';
import { TASK_ERRORS } from '../common/constants/task.constants';
import { TEAM_MEMBERSHIP_ERRORS } from '../common/guards/team-membership.guard';
import { IdGeneratorService } from '../common/id-generator';
import { resyncIdPrefix } from '../common/id-resync';
import { RealtimeService } from '../realtime/realtime.service';
import { ACTOR_TYPE, EVENT_TYPES } from '../common/constants/event.constants';
import { TASK_STATUS } from '../common/constants/task.constants';
import {
  ARTIFACT_CATEGORIES,
  ARTIFACT_DOC_TYPE_EXTENSIONS,
  ARTIFACT_ERRORS,
  ARTIFACT_TYPES,
  type ArtifactDocType,
} from './artifacts.constants';
import { QueryArtifactsDto, QueryTeamArtifactsDto } from './dto/artifact.dto';
import { FileStorageService } from '../uploads/uploads.service';

/** 产出物域主键前缀（15 篇 §2.2：<prefix>_<零填充序号>）。 */
const ID_PREFIX = {
  artifact: 'art',
  version: 'artv',
} as const;

/** artifact.submitted 事件 payload（T2 MockConsumer 广播契约 → T6 消费落库）。 */
export interface ArtifactSubmittedPayload {
  taskId: string;
  type: string;
  title: string;
  content: string;
  fileRef?: string;
  /** 分类标签（可选；缺省 NULL=未分类；T7 MCP 透传同名参数）。 */
  category?: string;
}

/** append 元信息（12 篇 §4.1：作者 Agent / 变更说明；T5：force 绕过 sha256 去重）。 */
export interface AppendMeta {
  authorAgentId?: string;
  changeNote?: string;
  /** force=true 时跳过 sha256 幂等去重、强制 append 新版（T5 restore 恢复相同内容用）。 */
  force?: boolean;
}

/**
 * 轻量协议校验（12 篇 §3.1，不引入 json_schema 依赖）：
 * - type 必填且枚举 text/doc/file；title 必填非空；
 * - text → content 必填；doc/file → fileRef 必填；
 * - 未知字段忽略（向前兼容，12 篇 §3.1「未知字段忽略」）。
 * 返回 { valid, reason? }；不抛错，由调用方决定回退语义。
 */
export function validateArtifactDeclaration(input: {
  type?: unknown;
  title?: unknown;
  content?: unknown;
  fileRef?: unknown;
  category?: unknown;
}): { valid: boolean; reason?: string } {
  if (!input || typeof input !== 'object') {
    return { valid: false, reason: '非法声明：声明必须为对象' };
  }
  if (
    typeof input.type !== 'string' ||
    !(ARTIFACT_TYPES as readonly string[]).includes(input.type)
  ) {
    return { valid: false, reason: '非法声明：type 必填且枚举 text/doc/file' };
  }
  if (typeof input.title !== 'string' || input.title.trim().length === 0) {
    return { valid: false, reason: '非法声明：title 必填且非空字符串' };
  }
  if (input.type === 'text') {
    if (
      typeof input.content !== 'string' ||
      input.content.trim().length === 0
    ) {
      return { valid: false, reason: '非法声明：type=text 时 content 必填' };
    }
  } else {
    if (
      typeof input.fileRef !== 'string' ||
      input.fileRef.trim().length === 0
    ) {
      return {
        valid: false,
        reason: '非法声明：type=doc/file 时 fileRef 必填',
      };
    }
  }
  if (
    input.category !== undefined &&
    input.category !== null &&
    (typeof input.category !== 'string' ||
      !(ARTIFACT_CATEGORIES as readonly string[]).includes(input.category))
  ) {
    return {
      valid: false,
      reason:
        '非法声明：category 须为需求/设计/实现/测试用例/测试报告/运维/计划/其他其一',
    };
  }
  return { valid: true };
}

/**
 * 产出物归档服务（Phase 3 T6，12 篇 §3/§4/§5/§6）。
 *
 * 职责：
 * - 协议校验（§3.1）：非法声明抛 BadRequest，回退普通消息不产生归档；
 * - 归档链路（§5）：`onArtifactSubmitted` 消费 artifact.submitted 事件落库，
 *   `append` 供 POST 旁路端点直接调用；text 直接归档、doc/file 存 fileRef 占位
 *   （Phase 3 不真实拉取，重试逻辑注释预留）；
 * - 版本演进（§4.1）：同 taskId+type+title 合并 append 递增版本；sha256 幂等去重
 *   （§4.3：同 taskId+type+sha256 已归档 → 跳过，版本不增）；
 * - 文档库端点（§6）：任务产出物列表（分页 + type/accepted 筛选）、详情、版本查看。
 */
@Injectable()
export class ArtifactsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly idGen: IdGeneratorService,
    private readonly realtime: RealtimeService,
  ) {}

  /** 进程启动：按库内各前缀纯数字序号最大值对齐 id 生成器（resyncIdPrefix 跳过非数字 id，防主键冲突）。 */
  async onModuleInit(): Promise<void> {
    await resyncIdPrefix(this.prisma.artifact, ID_PREFIX.artifact, this.idGen);
    await resyncIdPrefix(
      this.prisma.artifactVersion,
      ID_PREFIX.version,
      this.idGen,
    );
  }

  /**
   * 消费 `artifact.submitted` 事件（T2 MockConsumer 广播契约 → 落库）。
   * 非法声明**不抛错**返回 `{status:'invalid'}`（12 篇 §3.1 回退普通消息语义，
   * 事件消费链路不能被非法输入打崩）；合法声明转 append 归档。
   *
   * **作者归属**：`meta.authorAgentId` 是产出物的作者 Agent id，落
   * `artifact_versions.author_agent_id`（Agent 外键）。缺省 ⇒ NULL。
   * 两条归档入口都必须透传作者，否则协调度指标（coordination-metrics.service.ts
   * `pm_artifact_count` 按 author_agent_id 归岗）对这部分产出物彻底失明
   * （恒 NULL ⇒ 永远查不到「谁产出了交付物」，只报平安的假阴性）。
   * 调用方解析不到作者时传 `undefined`/null ⇒ 版本行写 NULL（人工/系统归档的诚实值），
   * **不得**因为缺作者而拒绝归档。
   */
  async onArtifactSubmitted(
    payload: ArtifactSubmittedPayload,
    meta: AppendMeta = {},
  ): Promise<{ status: string; reason?: string; artifact?: unknown }> {
    const validation = validateArtifactDeclaration(payload);
    if (!validation.valid) {
      return { status: 'invalid', reason: validation.reason };
    }
    return this.append(payload.taskId, payload, meta);
  }

  /**
   * 归档核心：协议校验 → sha256 → 幂等去重 → append 新版本（或新建 v1）。
   * 供 POST /tasks/:id/artifacts 旁路端点与 onArtifactSubmitted 共用。
   * 非法声明抛 400 `ARTIFACT_INVALID_DECLARATION`。
   */
  async append(
    taskId: string,
    submission: ArtifactSubmittedPayload,
    meta: AppendMeta = {},
  ): Promise<{ status: string; artifact?: unknown }> {
    const validation = validateArtifactDeclaration(submission);
    if (!validation.valid) {
      throw new BadRequestException({
        code: ARTIFACT_ERRORS.INVALID_DECLARATION,
        message: validation.reason,
      });
    }

    const type = submission.type;
    const title = submission.title.trim();
    const content = submission.content ?? '';
    // 分类：可选透传；缺省 NULL（未分类）；非法值已在 validateArtifactDeclaration 拦截
    const category = submission.category ?? null;
    const sha256 = createHash('sha256').update(content).digest('hex');

    // 幂等去重（12 篇 §4.3 / 09 §5.4）：同 taskId+type+sha256 已归档 → 跳过，版本不增；
    // force=true（T5 restore）→ 绕过去重强制新版，否则恢复相同内容会静默 duplicate 不递增
    if (!meta.force) {
      const dup = await this.prisma.artifactVersion.findFirst({
        where: { sha256, artifact: { taskId, type } },
        include: { artifact: true },
      });
      if (dup) {
        return {
          status: 'duplicate',
          artifact: this.toArtifactListItem(dup.artifact, dup),
        };
      }
    }

    // 归档：同 taskId+type+title → append 新版本（FR-43）；否则新建 v1
    // P2：doc/file 且携带真实内容（worker 完成回流上送的文件正文）→ 落盘 uploads
    // 目录生成可访问 URL，替换 worker 容器路径占位（/tmp/opencode/...）——
    // 前端下载链接不再 404（原 Phase 3「doc/file 存 fileRef 路径占位」缺陷修复）。
    let contentRef =
      type === 'text' ? content : (submission.fileRef ?? content);
    let filePath =
      type === 'doc' || type === 'file' ? (submission.fileRef ?? null) : null;
    if ((type === 'doc' || type === 'file') && content.trim()) {
      const stored = await FileStorageService.saveTextFile(
        content,
        this.fileNameFromRef(submission.fileRef, title),
      );
      contentRef = stored.url;
      filePath = stored.url;
    }

    const { artifact, current } = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.artifact.findFirst({
        where: { taskId, type, title },
      });
      if (!existing) {
        const id = await this.idGen.nextId(ID_PREFIX.artifact);
        const created = await tx.artifact.create({
          data: { id, taskId, type, title, currentVersion: 1, category },
        });
        const v = await tx.artifactVersion.create({
          data: {
            id: await this.idGen.nextId(ID_PREFIX.version),
            artifactId: id,
            version: 1,
            contentRef,
            filePath,
            sha256,
            acceptedFlag: false,
            authorAgentId: meta.authorAgentId ?? null,
            changeNote: meta.changeNote ?? null,
          },
        });
        return { artifact: created, current: v };
      }
      // 12 篇 §7 验收联动：当前版本已验收锁定（accepted_flag=true）→ 非重复内容不可覆盖
      const current = await tx.artifactVersion.findUnique({
        where: {
          artifactId_version: {
            artifactId: existing.id,
            version: existing.currentVersion,
          },
        },
        select: { acceptedFlag: true },
      });
      if (current?.acceptedFlag) {
        throw new ConflictException({
          code: ARTIFACT_ERRORS.ARTIFACT_ACCEPTED_IMMUTABLE,
          message: `产出物「${existing.title}」当前版本已验收锁定（v${existing.currentVersion}），不可追加`,
        });
      }
      const updated = await tx.artifact.update({
        where: { id: existing.id },
        // append 命中已存在行：只递增 currentVersion，不覆盖原 category
        data: { currentVersion: existing.currentVersion + 1 },
      });
      const v = await tx.artifactVersion.create({
        data: {
          id: await this.idGen.nextId(ID_PREFIX.version),
          artifactId: existing.id,
          version: updated.currentVersion,
          contentRef,
          filePath,
          sha256,
          acceptedFlag: false,
          authorAgentId: meta.authorAgentId ?? null,
          changeNote: meta.changeNote ?? null,
        },
      });
      return { artifact: updated, current: v };
    });

    // 12 篇 §7：completed 任务追加产出 → 自动退回 in_progress（CAS 命中才广播）
    const reverted = await this.prisma.task.updateMany({
      where: { id: taskId, status: TASK_STATUS.completed },
      data: { status: TASK_STATUS.in_progress, version: { increment: 1 } },
    });
    if (reverted.count > 0) {
      await this.realtime.broadcast(
        EVENT_TYPES.TASK_STATUS_CHANGED,
        {
          taskId,
          from: TASK_STATUS.completed,
          to: TASK_STATUS.in_progress,
          actorType: ACTOR_TYPE.system,
          actorId: null,
        },
        { type: 'global' },
      );
    }

    return {
      status: 'archived',
      artifact: this.toArtifactListItem(artifact, current),
    };
  }

  /**
   * 历史版本恢复（T5 append-as-new，15 篇私域 §3-P5/§4-T5/§7-item-4）。
   * 定 append-as-new：指针回退会孤立版本、与 acceptedFlag 审计冲突，明确禁用；
   * 本方法复用 append 的版本递增事务 + append 后副作用（completed 退回 in_progress），
   * 但显式绕过 sha256 幂等去重（force 语义：恢复相同内容也必须
   * 递增，新版本 changeNote=`restore from vX`），内容与源版本逐字段相同。
   * - 产出物不存在 → 404 ARTIFACT_NOT_FOUND；源版本不存在 → 404 ARTIFACT_VERSION_NOT_FOUND
   * - 当前版本 acceptedFlag=true → 409 ARTIFACT_ACCEPTED_IMMUTABLE（与 append 同语义）
   */
  async restore(
    artifactId: string,
    version: number,
    viewerId?: string,
  ): Promise<{ status: string; artifact?: unknown }> {
    const artifact = await this.prisma.artifact.findUnique({
      where: { id: artifactId },
    });
    if (!artifact) {
      throw new NotFoundException({
        code: ARTIFACT_ERRORS.ARTIFACT_NOT_FOUND,
        message: `产出物 ${artifactId} 不存在`,
      });
    }
    await this.assertTaskMember(artifact.taskId, this.requireViewer(viewerId));
    const source = await this.prisma.artifactVersion.findFirst({
      where: { artifactId, version },
    });
    if (!source) {
      throw new NotFoundException({
        code: ARTIFACT_ERRORS.ARTIFACT_VERSION_NOT_FOUND,
        message: `产出物 ${artifactId} 版本 ${version} 不存在`,
      });
    }
    const current = await this.prisma.artifactVersion.findUnique({
      where: {
        artifactId_version: {
          artifactId,
          version: artifact.currentVersion,
        },
      },
      select: { acceptedFlag: true },
    });
    if (current?.acceptedFlag) {
      throw new ConflictException({
        code: ARTIFACT_ERRORS.ARTIFACT_ACCEPTED_IMMUTABLE,
        message: `产出物「${artifact.title}」当前版本已验收锁定（v${artifact.currentVersion}），不可恢复`,
      });
    }

    const { updated, created } = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.artifact.update({
        where: { id: artifactId },
        data: { currentVersion: artifact.currentVersion + 1 },
      });
      const created = await tx.artifactVersion.create({
        data: {
          id: await this.idGen.nextId(ID_PREFIX.version),
          artifactId,
          version: updated.currentVersion,
          contentRef: source.contentRef,
          filePath: source.filePath,
          sha256: source.sha256,
          acceptedFlag: false,
          // 恢复的是**同一份交付物的副本** ⇒ 作者沿用源版本作者（而非写 NULL）：
          // 写 NULL 会让该产出物在协调度指标里同时落进「未归属」桶，
          // 掩盖「这个岗位产出了交付物」的事实（假阴性）。
          authorAgentId: source.authorAgentId ?? null,
          changeNote: `restore from v${version}`,
        },
      });
      return { updated, created };
    });

    const reverted = await this.prisma.task.updateMany({
      where: { id: artifact.taskId, status: TASK_STATUS.completed },
      data: { status: TASK_STATUS.in_progress, version: { increment: 1 } },
    });
    if (reverted.count > 0) {
      await this.realtime.broadcast(
        EVENT_TYPES.TASK_STATUS_CHANGED,
        {
          taskId: artifact.taskId,
          from: TASK_STATUS.completed,
          to: TASK_STATUS.in_progress,
          actorType: ACTOR_TYPE.system,
          actorId: null,
        },
        { type: 'global' },
      );
    }

    return {
      status: 'restored',
      artifact: this.toArtifactListItem(updated, created),
    };
  }

  /**
   * 文件产出物归档（submit_artifact doc/file 与 POST /uploads 带 taskId 共用；
   * 原 platform-mcp.archiveFetchedFile 全量搬移，行为不变）。
   * - sha256 幂等去重：同 taskId+type=file+sha256 已归档 → duplicate（版本不增、不写库）
   * - 同 taskId+type=file+title → append 新版本（contentRef=落盘 URL、filePath=fileRef 原文）
   * - 无则新建 v1；当前版本已验收锁定（acceptedFlag=true）→ 抛错（调用方 catch 降级 warn）
   * type 固定 'file'。返回 {artifactId, version, status}（submit_artifact 需回传）。
   */
  async archiveFile(
    taskId: string,
    args: {
      fileRef: string;
      storedUrl: string;
      storedName: string;
      sha256: string;
      title?: string;
      category?: string;
      /**
       * 作者 Agent id（落 `artifact_versions.author_agent_id`）。
       *
       * agent 提交路径（submit_artifact doc/file）**必须**传：产出物作者是协调度
       * 指标（coordination-metrics.service.ts `pm_artifact_count`）唯一的归岗依据，
       * 写 NULL 等于让指标永远看不见这个产出物（假阴性）。
       * 缺省 ⇒ NULL：人工上传（POST /uploads）与系统侧兜底归档（计划目录扫描）
       * 本来就没有 agent 作者，NULL 才是诚实值。
       */
      authorAgentId?: string;
    },
    category?: string,
  ): Promise<{
    artifactId: string;
    version: number;
    status: 'created' | 'appended' | 'duplicate';
  }> {
    const dup = await this.prisma.artifactVersion.findFirst({
      where: { sha256: args.sha256, artifact: { taskId, type: 'file' } },
      select: { artifactId: true, version: true },
    });
    if (dup) {
      return {
        artifactId: dup.artifactId,
        version: dup.version,
        status: 'duplicate',
      };
    }
    const artifactTitle = args.title ?? args.storedName;
    // 分类：显式参数优先于 args 透传；仅新建行写入，append 不覆盖原值
    const artifactCategory = category ?? args.category ?? null;
    const result = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.artifact.findFirst({
        where: { taskId, type: 'file', title: artifactTitle },
      });
      if (!existing) {
        const id = await this.idGen.nextId(ID_PREFIX.artifact);
        await tx.artifact.create({
          data: {
            id,
            taskId,
            type: 'file',
            title: artifactTitle,
            currentVersion: 1,
            category: artifactCategory,
          },
        });
        await tx.artifactVersion.create({
          data: {
            id: await this.idGen.nextId(ID_PREFIX.version),
            artifactId: id,
            version: 1,
            contentRef: args.storedUrl,
            filePath: args.fileRef,
            sha256: args.sha256,
            acceptedFlag: false,
            authorAgentId: args.authorAgentId ?? null,
            changeNote: null,
          },
        });
        return { artifactId: id, version: 1, status: 'created' as const };
      }
      // 对齐 append 验收语义：当前版本已验收锁定 → 不可追加（抛错由调用方 catch 降级 warn）
      const current = await tx.artifactVersion.findUnique({
        where: {
          artifactId_version: {
            artifactId: existing.id,
            version: existing.currentVersion,
          },
        },
        select: { acceptedFlag: true },
      });
      if (current?.acceptedFlag) {
        throw new Error(
          `产出物「${existing.title}」当前版本已验收锁定，不可追加`,
        );
      }
      const updated = await tx.artifact.update({
        where: { id: existing.id },
        data: { currentVersion: existing.currentVersion + 1 },
      });
      await tx.artifactVersion.create({
        data: {
          id: await this.idGen.nextId(ID_PREFIX.version),
          artifactId: existing.id,
          version: updated.currentVersion,
          contentRef: args.storedUrl,
          filePath: args.fileRef,
          sha256: args.sha256,
          acceptedFlag: false,
          authorAgentId: args.authorAgentId ?? null,
          changeNote: null,
        },
      });
      return {
        artifactId: existing.id,
        version: updated.currentVersion,
        status: 'appended' as const,
      };
    });

    return result;
  }

  /**
   * GET /tasks/:id/artifacts：任务文档库列表（12 篇 §6.1 FR-44）。
   * 分页 {items, total, page, pageSize} + type 筛选；accepted 筛选按
   * currentVersion 的 acceptedFlag 内存过滤（Prisma 无法跨行引用父行 currentVersion，
   * 故先取 task 内候选再聚合）。
   */
  async findByTask(
    taskId: string,
    query: QueryArtifactsDto = {},
    viewerId?: string,
  ) {
    await this.assertTaskMember(taskId, this.requireViewer(viewerId));
    const page = normalizePage(query.page);
    const pageSize = normalizePageSizeValue(query.pageSize);
    const accepted =
      query.accepted === undefined ? undefined : query.accepted === 'true';
    const sortBy = query.sortBy ?? 'createdAt';
    const sortOrder = query.sortOrder ?? 'desc';

    const artifacts = await this.prisma.artifact.findMany({
      where: {
        taskId,
        ...(query.type ? { type: query.type } : {}),
        ...(query.category ? { category: query.category } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
    if (artifacts.length === 0) {
      return { items: [], total: 0, page, pageSize };
    }

    const versions = await this.prisma.artifactVersion.findMany({
      where: { artifactId: { in: artifacts.map((a) => a.id) } },
    });
    const currentByArtifact = new Map<string, (typeof versions)[number]>();
    for (const v of versions) {
      const art = artifacts.find((a) => a.id === v.artifactId);
      if (art && v.version === art.currentVersion) {
        currentByArtifact.set(v.artifactId, v);
      }
    }

    const rows = artifacts.map((artifact) => ({
      artifact,
      current: currentByArtifact.get(artifact.id) ?? null,
    }));
    const acceptedFiltered =
      accepted === undefined
        ? rows
        : rows.filter((r) =>
            accepted
              ? r.current?.acceptedFlag === true
              : r.current?.acceptedFlag === false,
          );
    const filtered = query.fileType
      ? acceptedFiltered.filter(
          (r) => this.artifactDocType(r.artifact, r.current) === query.fileType,
        )
      : acceptedFiltered;

    const sorted = this.sortArtifactRows(filtered, sortBy, sortOrder);

    const total = sorted.length;
    const items = sorted
      .slice((page - 1) * pageSize, page * pageSize)
      .map((r) => this.toArtifactListItem(r.artifact, r.current));

    return { items, total, page, pageSize };
  }

  /**
   * GET /teams/:id/artifacts：团队聚合产出物列表（docs-artifacts-merge T5）。
   * 团队内全部任务的扁平列表，where/accepted/分页形状与 findByTask 同构
   * （task.teamId 约束 + 同款 acceptedFlag 内存过滤 + 同款 ordering），
   * 返回项 = toArtifactListItem + taskName（任务标题一次查询映射，无逐行查询）。
   * 未知团队 → 404 TEAM_NOT_FOUND；非本团队 taskId 过滤按空集返回。
   */
  async findByTeam(teamId: string, query: QueryTeamArtifactsDto = {}) {
    const team = await (this.prisma as any).team.findUnique({
      where: { id: teamId },
      select: { id: true },
    });
    if (!team) {
      throw new NotFoundException({
        code: 'TEAM_NOT_FOUND',
        message: `团队 ${teamId} 不存在`,
      });
    }
    const page = normalizePage(query.page);
    const pageSize = normalizePageSizeValue(query.pageSize);
    const accepted =
      query.accepted === undefined ? undefined : query.accepted === 'true';
    const sortBy = query.sortBy ?? 'createdAt';
    const sortOrder = query.sortOrder ?? 'desc';

    const tasks = await (this.prisma as any).task.findMany({
      where: { teamId },
      select: { id: true, title: true },
    });
    const titleByTask = new Map<string, string>(
      (tasks as { id: string; title: string }[]).map((t) => [t.id, t.title]),
    );
    let taskIds = [...titleByTask.keys()];
    if (query.taskId) {
      taskIds = taskIds.filter((id) => id === query.taskId);
    }
    if (taskIds.length === 0) {
      return { items: [], total: 0, page, pageSize };
    }

    const artifacts = await this.prisma.artifact.findMany({
      where: {
        taskId: { in: taskIds },
        ...(query.type ? { type: query.type } : {}),
        ...(query.category ? { category: query.category } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
    if (artifacts.length === 0) {
      return { items: [], total: 0, page, pageSize };
    }

    const versions = await this.prisma.artifactVersion.findMany({
      where: { artifactId: { in: artifacts.map((a) => a.id) } },
    });
    const currentByArtifact = new Map<string, (typeof versions)[number]>();
    for (const v of versions) {
      const art = artifacts.find((a) => a.id === v.artifactId);
      if (art && v.version === art.currentVersion) {
        currentByArtifact.set(v.artifactId, v);
      }
    }

    const rows = artifacts.map((artifact) => ({
      artifact,
      current: currentByArtifact.get(artifact.id) ?? null,
    }));
    const acceptedFiltered =
      accepted === undefined
        ? rows
        : rows.filter((r) =>
            accepted
              ? r.current?.acceptedFlag === true
              : r.current?.acceptedFlag === false,
          );
    const filtered = query.fileType
      ? acceptedFiltered.filter(
          (r) => this.artifactDocType(r.artifact, r.current) === query.fileType,
        )
      : acceptedFiltered;

    const sorted = this.sortArtifactRows(filtered, sortBy, sortOrder);

    const total = sorted.length;
    const items = sorted
      .slice((page - 1) * pageSize, page * pageSize)
      .map((r) => ({
        ...this.toArtifactListItem(r.artifact, r.current),
        taskName: titleByTask.get(r.artifact.taskId) ?? null,
      }));

    return { items, total, page, pageSize };
  }

  /** 产出物列表内存排序（accepted 过滤已在内存完成，按创建/更新时间 + 升/降序排序）。 */
  private sortArtifactRows<
    T extends {
      artifact: { id: string; createdAt: Date; updatedAt: Date };
    },
  >(
    rows: T[],
    sortBy: 'createdAt' | 'updatedAt',
    sortOrder: 'asc' | 'desc',
  ): T[] {
    const dir = sortOrder === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const at =
        sortBy === 'updatedAt'
          ? a.artifact.updatedAt.getTime()
          : a.artifact.createdAt.getTime();
      const bt =
        sortBy === 'updatedAt'
          ? b.artifact.updatedAt.getTime()
          : b.artifact.createdAt.getTime();
      if (at !== bt) return (at - bt) * dir;
      return a.artifact.id.localeCompare(b.artifact.id);
    });
  }

  /**
   * GET /artifacts/:id：产出物详情 + 全版本列表（12 篇 §6.2 FR-45 版本切换入口）。
   */
  async findOne(id: string, viewerId?: string) {
    const artifact = await this.prisma.artifact.findUnique({
      where: { id },
      include: { versions: { orderBy: { version: 'asc' } } },
    });
    if (!artifact) {
      throw new NotFoundException({
        code: ARTIFACT_ERRORS.ARTIFACT_NOT_FOUND,
        message: `产出物 ${id} 不存在`,
      });
    }
    await this.assertTaskMember(artifact.taskId, this.requireViewer(viewerId));
    return {
      id: artifact.id,
      taskId: artifact.taskId,
      type: artifact.type,
      title: artifact.title,
      currentVersion: artifact.currentVersion,
      createdAt: artifact.createdAt.toISOString(),
      updatedAt: artifact.updatedAt.toISOString(),
      versions: artifact.versions.map((v) => this.toVersionDto(v)),
    };
  }

  /** GET /artifacts/:id/versions/:version：指定版本内容（12 篇 §6.2 FR-45）。 */
  async findVersion(artifactId: string, version: number, viewerId?: string) {
    const v = await this.prisma.artifactVersion.findFirst({
      where: { artifactId, version },
    });
    if (!v) {
      throw new NotFoundException({
        code: ARTIFACT_ERRORS.ARTIFACT_VERSION_NOT_FOUND,
        message: `产出物 ${artifactId} 版本 ${version} 不存在`,
      });
    }
    await this.assertArtifactMember(artifactId, this.requireViewer(viewerId));
    return this.toVersionDto(v);
  }

  async remove(artifactId: string, viewerId?: string): Promise<void> {
    const artifact = await this.prisma.artifact.findUnique({
      where: { id: artifactId },
    });
    if (!artifact) {
      throw new NotFoundException({
        code: ARTIFACT_ERRORS.ARTIFACT_NOT_FOUND,
        message: `产出物 ${artifactId} 不存在`,
      });
    }
    await this.assertTaskMember(artifact.taskId, this.requireViewer(viewerId));
    await this.prisma.$transaction([
      this.prisma.artifactVersion.deleteMany({ where: { artifactId } }),
      this.prisma.artifact.delete({ where: { id: artifactId } }),
    ]);
  }

  // ── M0 止血：产出物归属校验（artifact → task → team → team_user_members） ──
  //
  // artifacts 路由的 `:id` 是产出物 id，团队守卫无法直接解析，因此在 service 层
  // 显式 assert（参考 realtime.controller.ts 的 assertScopeAccess 写法）：
  //   artifactId → Artifact.taskId → Task.teamId → TeamUserMember(teamId, userId)
  // 任务不存在 → 404 TASK_NOT_FOUND；任务无归属团队 / 调用者非成员 → 403
  // PERMISSION_TEAM_NOT_MEMBER（统一 fail-closed：不可判定归属即拒绝）。

  /**
   * 任务归属团队成员校验（产出物 assert 的公共尾段，uploads 归档前也复用）。
   * 任务不存在 → 404；任务无归属团队（teamId 为空）或调用者非成员 → 403 NOT_MEMBER。
   */
  async assertTaskMember(taskId: string, userId: string): Promise<void> {
    const task = await (this.prisma as any).task.findUnique({
      where: { id: taskId },
      select: { teamId: true },
    });
    if (!task) {
      throw new NotFoundException({
        code: TASK_ERRORS.TASK_NOT_FOUND,
        message: `任务 ${taskId} 不存在`,
      });
    }
    const teamId =
      typeof task.teamId === 'string' && task.teamId.length > 0
        ? task.teamId
        : null;
    const member = teamId
      ? await (this.prisma as any).teamUserMember.findUnique({
          where: { teamId_userId: { teamId, userId } },
          select: { id: true },
        })
      : null;
    if (!member) {
      throw new ForbiddenException({
        code: TEAM_MEMBERSHIP_ERRORS.NOT_MEMBER,
        message: '您不是该团队成员',
      });
    }
  }

  /** artifactId → taskId → 团队用户成员校验（artifactId 为别人任务的产出物时 403）。 */
  private async assertArtifactMember(
    artifactId: string,
    userId: string,
  ): Promise<void> {
    const artifact = await (this.prisma as any).artifact.findUnique({
      where: { id: artifactId },
      select: { taskId: true },
    });
    if (!artifact) {
      throw new NotFoundException({
        code: ARTIFACT_ERRORS.ARTIFACT_NOT_FOUND,
        message: `产出物 ${artifactId} 不存在`,
      });
    }
    await this.assertTaskMember(artifact.taskId, userId);
  }

  /** 归属校验的调用方 id 必填：缺失即 fail-closed（防止将来有调用方漏传被静默放行）。 */
  private requireViewer(viewerId: string | undefined): string {
    if (!viewerId) {
      throw new ForbiddenException({
        code: TEAM_MEMBERSHIP_ERRORS.NOT_MEMBER,
        message: '缺少调用方身份，无法校验资源归属',
      });
    }
    return viewerId;
  }

  /** 文档库列表项 DTO（12 篇 §6.1 展示列 + 验收状态）。 */
  private toArtifactListItem(
    artifact: {
      id: string;
      taskId: string;
      type: string;
      title: string;
      category?: string | null;
      currentVersion: number;
      createdAt: Date;
      updatedAt: Date;
    },
    current?: {
      acceptedFlag: boolean;
      authorAgentId: string | null;
      contentRef?: string;
      filePath?: string | null;
    } | null,
  ) {
    const dto = {
      id: artifact.id,
      taskId: artifact.taskId,
      type: artifact.type,
      title: artifact.title,
      category: artifact.category ?? null,
      currentVersion: artifact.currentVersion,
      acceptedFlag: current?.acceptedFlag ?? false,
      authorAgentId: current?.authorAgentId ?? null,
      createdAt: artifact.createdAt.toISOString(),
      updatedAt: artifact.updatedAt.toISOString(),
    };
    // doc/file（filePath 非空）→ 附加可访问 fileUrl（群聊转发附件映射：worker fileRef →
    // 落盘 URL，handleTaskCompleted 据此把 group_post 文件附件挂到群聊消息）
    if (current?.filePath && current?.contentRef) {
      const ext = this.artifactFileExt(artifact, current);
      return {
        ...dto,
        fileUrl: FileStorageService.normalizeFileRef(current.contentRef),
        ...(ext ? { fileExt: ext } : {}),
      };
    }
    return dto;
  }

  /** 取当前版本文件扩展名（小写、不含点；无文件/无扩展名 → null）。 */
  private artifactFileExt(
    _artifact: { type: string },
    current?: { contentRef?: string; filePath?: string | null } | null,
  ): string | null {
    const raw = current?.filePath || current?.contentRef || '';
    if (!raw) return null;
    const ext = extname(raw.split('?')[0] ?? '')
      .replace(/^\./, '')
      .toLowerCase();
    return ext || null;
  }

  /** 把产出物归类到文档类型（text=结论文本，其它按扩展名分组，未识别 → other）。 */
  private artifactDocType(
    artifact: { type: string },
    current?: { contentRef?: string; filePath?: string | null } | null,
  ): ArtifactDocType {
    if (artifact.type === 'text') return 'text';
    const ext = this.artifactFileExt(artifact, current);
    if (!ext) return 'other';
    for (const [docType, extensions] of Object.entries(
      ARTIFACT_DOC_TYPE_EXTENSIONS,
    ) as Array<
      [Exclude<ArtifactDocType, 'text' | 'other'>, readonly string[]]
    >) {
      if (extensions.includes(ext)) return docType;
    }
    return 'other';
  }

  /** ArtifactVersionDto（id/version/contentRef/filePath/sha256/acceptedFlag/authorAgentId/changeNote/createdAt；doc/file 追加 fileUrl/fileName/fileExt/fileSize）。 */
  private toVersionDto(v: {
    id: string;
    artifactId: string;
    version: number;
    contentRef: string;
    filePath: string | null;
    sha256: string | null;
    acceptedFlag: boolean;
    authorAgentId: string | null;
    changeNote: string | null;
    createdAt: Date;
  }) {
    const dto = {
      id: v.id,
      artifactId: v.artifactId,
      version: v.version,
      contentRef: v.contentRef,
      filePath: v.filePath,
      sha256: v.sha256,
      acceptedFlag: v.acceptedFlag,
      authorAgentId: v.authorAgentId,
      changeNote: v.changeNote,
      createdAt: v.createdAt.toISOString(),
    };
    // FILE-02：doc/file（filePath 非空）→ fileRef 归一化为可访问 URL + 派生展示元数据
    if (v.filePath) {
      const fileUrl = FileStorageService.normalizeFileRef(v.contentRef);
      const meta = FileStorageService.describeFileRef(fileUrl);
      return {
        ...dto,
        fileUrl,
        fileName: meta.name,
        fileExt: meta.ext,
        fileSize: meta.size,
      };
    }
    return dto;
  }

  /** P2：从 fileRef/标题派生落盘原始文件名（fileRef 路径尾段优先；无扩展名 → 标题兜底）。 */
  private fileNameFromRef(fileRef: string | undefined, title: string): string {
    const base = fileRef ? (fileRef.split(/[\\/]/).pop() ?? '') : '';
    if (base && FileStorageService.extractExtension(base)) {
      return base;
    }
    return title.trim() || 'artifact';
  }

  private normalizePageSize(pageSize?: number): number {
    return normalizePageSizeValue(pageSize);
  }
}
