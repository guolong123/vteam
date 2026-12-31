import {
  extractProviderCapabilities,
  fetchModelsDevCatalog,
  type SyncedModelCapabilities,
} from './models-dev-sync';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { ModelCredential, Prisma } from '@prisma/client';
import { normalizePage, normalizePageSize } from '../common/pagination';
import { CredentialCryptoService } from '../common/credential-crypto.service';
import { IdGeneratorService } from '../common/id-generator';
import { resyncIdPrefix } from '../common/id-resync';
import {
  runWithTenant,
  systemTenantContext,
  getTenantContext,
} from '../common/tenant/tenant-context';
import { TENANT_WORKSPACE_ID } from '../common/tenant/tenant.constants';
import { hasAdminPermission } from '../users/admin-permission';
import { WORKSPACE_ROLE } from '../workspaces/workspaces.constants';
import { PrismaService } from '../prisma/prisma.service';
import { WORKER_STATUS } from '../workers/workers.constants';
import { WorkerClient } from '../workers/worker.client';
import { WorkersService } from '../workers/workers.service';
import {
  MODEL_ERRORS,
  MODEL_MODALITIES,
  PROVIDER_OWNER_TYPE,
  MODEL_PROVIDER_TYPES,
  ModelCapabilities,
  ModelModality,
  ModelProviderConfigEntry,
  ModelProviderType,
  ProviderModelEntry,
} from './models.constants';
import { CreateModelDto } from './dto/create-model.dto';
import { QueryModelsDto } from './dto/query-models.dto';
import { UpdateModelDto } from './dto/update-model.dto';
import { UpdateProviderDto } from './dto/update-provider.dto';
import { tenantUniqueWhere } from '../common/tenant/tenant-unique';

/** 模型目录域主键前缀（C1：`md_<零填充序号>`，如 md_0000000001）。 */
const MODEL_ID_PREFIX = 'md';

/** 模型凭据域主键前缀（15 篇 §2.2：`mc_<零填充序号>`，如 mc_0000000001）。 */
const MODEL_CREDENTIAL_ID_PREFIX = 'mc';

/** C8：端点探测超时 ms（local/custom 端点常在容器网络内，短超时避免拖慢表单）。 */
const PROBE_TIMEOUT_MS = 6000;

/** 凭据对外视图（脱敏：绝不携带 credentialRef 明文，17 篇 §3.4 明文零接触）。 */
export interface ModelCredentialView {
  id: string;
  providerID: string;
  /** 是否已配置凭据（含已吊销——吊销保留 fingerprint 与轨迹）。 */
  configured: boolean;
  /** 脱敏标识（sk-a****89xz）；未配置时为 null。 */
  fingerprint: string | null;
  revokedAt: Date | null;
  createdAt: Date | null;
}

/** Provider 聚合视图（Provider 页数据源）：models 表按 providerID 聚合 + 凭据状态。 */
export interface ProviderSummary {
  providerID: string;
  /** 该 provider 下 enabled 模型数（models 表 groupBy _count）。 */
  modelCount: number;
  /** ModelCredential 表该 provider 存在且未 revoked。 */
  configured: boolean;
  /** 已配置时返回库内脱敏指纹；未配置/已吊销为 null（明文零接触）。 */
  fingerprint: string | null;
  revokedAt: Date | null;
  providerType?: string | null;
  baseUrl?: string | null;
  /** 所属工作空间（平台共享=ws_system） */
  workspaceId?: string;
  /** Provider 归属（provider-owner）：platform=平台所有，user=成员个人所有 */
  ownerType: 'platform' | 'user';
  /** 个人 Provider 的所有者 user id（ownerType=user 时有值） */
  ownerUserId: string | null;
  /** 创建者展示名：平台=「平台」，个人=所有者显示名 */
  creatorName: string;
}

/**
 * opencode 集成注册表条目（`GET /models/integrations` 的输出项）。
 *
 * 数据源 = worker 执行端点 `GET /integrations` → 被驱动端集成注册表（实测 239 项，
 * 即「**可配置 provider 全集**」）。`opencode-go` 这类没有模型行的内置集成只有这里
 * 能被发现（`GET /models/providers` 聚合的是 models 表 + worker 上报的模型 ⇒ 查不到）。
 * `inCatalog`/`credential` 是 vteam 侧状态合并；**绝不携带 token/fingerprint 明文**。
 */
export interface OpencodeIntegrationItem {
  /** 集成 id（= providerID，如 `opencode-go`）。 */
  id: string;
  /** 展示名（如 `OpenCode Go`）。 */
  name: string;
  /** 该集成是否支持直接填 apikey（注册表 methods 含 key）。 */
  apiKey: boolean;
  /** vteam 模型目录是否已有该 provider 的模型行（false = 纯注册表 provider）。 */
  inCatalog: boolean;
  /** 凭据状态：已配置 / 已吊销 / 未配置。 */
  credential: 'configured' | 'revoked' | 'none';
}

/** `GET /models/integrations` 响应：`degraded=true` 时注册表取不到，`items` 恒为空。 */
export interface OpencodeIntegrationsResult {
  degraded: boolean;
  items: OpencodeIntegrationItem[];
}

/**
 * 模型凭据服务（C4）：provider token 的 AES-256-GCM 加密存储 + 脱敏查询 + 软吊销。
 *
 * - setCredential：按 model 的 providerID upsert（同 provider 重复 POST 覆盖更新，
 *   幂等决策——覆盖更新更实用）；加密只存 credentialRef，不落明文。
 * - getCredential：只返回 {configured, fingerprint, revokedAt}，绝不返回明文 token。
 * - revokeCredential：软撤销（revokedAt 标记，保留审计轨迹；不物理删除）。
 * - onModuleInit：mc_ 前缀续号（复用通用 resyncIdPrefix，对齐 md_ 模式）。
 *
 * 模块 CRUD（模型目录管理）属 C3，本服务当前只承载凭据端点。
 */
@Injectable()
export class ModelsService implements OnModuleInit {
  private readonly logger = new Logger(ModelsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly idGen: IdGeneratorService,
    private readonly crypto: CredentialCryptoService,
    // C5：凭据保存后触发 worker 下发（forwardRef——WorkersService 亦依赖 CredentialCryptoService）
    @Inject(forwardRef(() => WorkersService))
    private readonly workers: WorkersService,
    private readonly workerClient: WorkerClient,
  ) {}

  /** 进程启动对齐 md_/mc_ 前缀序号（重启续号，md_ 对齐 tools.service onModuleInit 模式）。 */
  async onModuleInit(): Promise<void> {
    await resyncIdPrefix(this.prisma.model, MODEL_ID_PREFIX, this.idGen);
    await resyncIdPrefix(
      this.prisma.modelCredential,
      MODEL_CREDENTIAL_ID_PREFIX,
      this.idGen,
    );
    await resyncIdPrefix(this.prisma.gitCredential, 'gc', this.idGen);
    await resyncIdPrefix(this.prisma.gitRepoGrant, 'gr', this.idGen);
  }

  // ==================================================================
  // C3 目录 CRUD（模型目录管理）
  // ==================================================================

  /**
   * GET /models：enabled 过滤 + providerID/modelID/name 搜索 + 分页。
   * ⚠️ providerID 精确匹配（根因 1）：contains 模糊匹配会让 `opencode` 误命中
   * `opencode-go`，前端按 provider 解析模型 id 时取到错误 provider 的模型；
   * modelID/name 保留 contains 搜索语义。返回 {items, total, page, pageSize}
   * （对齐 mcp-servers/tools findAll 模式）。
   */
  /* ==================== 所有者可见性（model-owner-visibility） ==================== */

  /** 当前 HTTP 调用者（租户上下文）；内部流程（无上下文/worker 通道）返回 null。 */
  private currentCaller(): { userId: string; workspaceId: string } | null {
    const ctx = getTenantContext();
    if (!ctx?.userId) return null;
    return { userId: ctx.userId, workspaceId: ctx.workspaceId };
  }

  /**
   * 平台管理员 或 当前空间 owner/admin（与 WorkspaceAdminGuard 同口径）。
   * 系统空间只认平台管理员。
   */
  private async isPrivilegedCaller(): Promise<boolean> {
    const caller = this.currentCaller();
    // 内部流程 / worker 通道（无调用者）与 providerVisibilityFilter 一致：保留既有完全权限
    if (!caller) return true;
    const user = await this.prisma.user.findUnique({
      where: { id: caller.userId },
      include: { role: true },
    });
    if (!user || !user.enabled) return false;
    if (hasAdminPermission(user.role?.permissions)) return true;
    const workspaceId = caller.workspaceId;
    if (!workspaceId || workspaceId === TENANT_WORKSPACE_ID.SYSTEM) {
      return false;
    }
    const member = await this.prisma.workspaceMember.findUnique({
      where: {
        workspaceId_userId: { workspaceId, userId: caller.userId },
      },
      select: { role: true },
    });
    return (
      member?.role === WORKSPACE_ROLE.OWNER ||
      member?.role === WORKSPACE_ROLE.ADMIN
    );
  }

  /**
   * Provider 可见性过滤（provider-owner：归属只在 Provider 层）：
   * - 管理员 / 无调用者（内部流程、worker 通道）→ undefined（不过滤）；
   * - 普通成员 → ownerType=platform + ownerType=user & ownerUserId=本人；
   * - 无 model_providers 行的 provider（worker/caps 上报的幽灵行）缺省视为平台所有。
   */
  private async providerVisibilityFilter(): Promise<
    Prisma.ModelProviderWhereInput | undefined
  > {
    const caller = this.currentCaller();
    if (!caller || (await this.isPrivilegedCaller())) return undefined;
    return {
      OR: [
        { ownerType: PROVIDER_OWNER_TYPE.PLATFORM },
        {
          ownerType: PROVIDER_OWNER_TYPE.USER,
          ownerUserId: caller.userId,
        },
      ],
    };
  }

  /**
   * 模型目录可见性：模型绑定到 Provider，继承 Provider 归属。
   * 返回 `providerID: { in: [...] }` 片段（undefined = 不过滤）。
   */
  private async modelVisibilityFilter(): Promise<
    Prisma.ModelWhereInput | undefined
  > {
    const vis = await this.providerVisibilityFilter();
    if (!vis) return undefined;
    const rows = await this.prisma.modelProvider.findMany({
      where: vis,
      select: { providerID: true },
    });
    // 只有「确实没有归属行」的 provider 才缺省视为平台所有；
    // 被可见性过滤掉的他人个人 provider 绝不能因这条兜底被放行。
    const [allOwnerRows, allProviders] = await Promise.all([
      this.prisma.modelProvider.findMany({ select: { providerID: true } }),
      this.prisma.model.findMany({
        select: { providerID: true },
        distinct: ['providerID'],
      }),
    ]);
    const existingOwnerIds = new Set(allOwnerRows.map((r) => r.providerID));
    const visibleIds = [
      ...rows.map((r) => r.providerID),
      ...allProviders
        .map((r) => r.providerID)
        .filter((pid) => !existingOwnerIds.has(pid)),
    ];
    return { providerID: { in: visibleIds } };
  }

  private throwOwnerForbidden(): never {
    throw new ForbiddenException({
      code: MODEL_ERRORS.MODEL_OWNER_FORBIDDEN,
      message:
        '无权操作该 Provider（平台 Provider 由管理员管理，个人 Provider 仅所有者可操作）',
    });
  }

  /** 读取 Provider 归属行（不存在返回 null = 缺省平台所有）。 */
  private async providerOwner(providerID: string) {
    return this.prisma.modelProvider.findFirst({
      where: { providerID },
      select: { providerID: true, ownerType: true, ownerUserId: true },
    });
  }

  /**
   * 创建模型 / 新建 Provider 的授权（POST /models）：
   * - 管理员：全部放行；
   * - 普通成员：平台 Provider 下可添加模型（继承平台可见性）；
   *   无归属行的新 Provider 自动归本人；他人个人 Provider → 403。
   */
  private async assertCanAddModel(providerID: string): Promise<void> {
    if (await this.isPrivilegedCaller()) return;
    const owner = await this.providerOwner(providerID);
    if (!owner) return; // 新 Provider → 归属创建者
    if (owner.ownerType === PROVIDER_OWNER_TYPE.PLATFORM) return;
    const caller = this.currentCaller();
    if (caller && owner.ownerUserId === caller.userId) return;
    this.throwOwnerForbidden();
  }

  /**
   * 修改/删除单模型的授权（PATCH/DELETE /models/:id）：
   * 模型无独立归属，写权限继承 Provider：
   * - 管理员：全部；
   * - 个人 Provider 的所有者：可改删其下模型；
   * - 平台 Provider / 他人 Provider → 403。
   */
  private async assertCanWriteModel(id: string): Promise<void> {
    const row = await this.prisma.model.findFirst({
      where: { id },
      select: { providerID: true },
    });
    if (!row) this.throwNotFound(id);
    await this.assertCanManageProvider(row.providerID);
  }

  /**
   * Provider 级配置/凭据/删除的授权：
   * - 管理员：全部；
   * - 普通成员：仅可操作自己名下的个人 Provider（ownerType=user 且 ownerUserId=本人）；
   * - 平台 Provider、他人个人 Provider、或无归属行的既有平台 provider → 403。
   *
   * allowClaim=true：当 provider 尚无归属行且调用者是普通成员时，自动把该 provider
   * 认领为个人所有（用于「首次为无归属 provider 配凭据/创建」场景）。管理员不认领
   * （保持平台/无归属语义）。
   */
  private async assertCanManageProvider(
    providerID: string,
    opts: { allowClaim?: boolean } = {},
  ): Promise<void> {
    if (await this.isPrivilegedCaller()) return;
    const owner = await this.providerOwner(providerID);
    const caller = this.currentCaller();
    if (!owner) {
      if (opts.allowClaim && caller?.userId) {
        await this.prisma.modelProvider.upsert({
          where: tenantUniqueWhere('ModelProvider', { providerID }),
          create: {
            providerID,
            ownerType: PROVIDER_OWNER_TYPE.USER,
            ownerUserId: caller.userId,
          },
          update: {},
        });
        return;
      }
      this.throwOwnerForbidden();
    }
    if (
      owner.ownerType === PROVIDER_OWNER_TYPE.USER &&
      caller &&
      owner.ownerUserId === caller.userId
    ) {
      return;
    }
    this.throwOwnerForbidden();
  }

  async findAll(query: QueryModelsDto = {}) {
    const page = normalizePage(query.page);
    const pageSize = normalizePageSize(query.pageSize);
    const where: Prisma.ModelWhereInput = {
      enabled: query.enabled === undefined ? undefined : query.enabled,
      // 下拉取数（available=1）只返回人工选中的模型；目录管理页不带 available
      // 仍返回全部，未选中的模型也能在 Provider 页被重新勾选。
      selected: query.available === true ? true : undefined,
      providerID: query.providerID ? query.providerID : undefined,
      modelID: query.modelID ? { contains: query.modelID } : undefined,
      name: query.name ? { contains: query.name } : undefined,
      providerType: query.providerType ? query.providerType : undefined,
      // 下拉选择只列真正可用的模型：在线 worker 上报过 availability，
      // 且 provider 已配置凭据，或本身就是免密钥来源（local/custom 与
      // opencode 免费内置）。口径与 listCatalogModels 对齐——后者早已有
      // opencode 例外，此处曾漏抄导致团队下拉看不到 hy4-flash-free 等新模型。
      workerAvailabilities:
        query.available === true
          ? { some: { worker: { status: 'online' } } }
          : undefined,
    };
    if (query.available === true) {
      const [creds, localProviders] = await Promise.all([
        this.prisma.modelCredential.findMany({
          where: { revokedAt: null },
          select: { providerID: true },
        }),
        this.prisma.model.findMany({
          where: { providerType: { in: ['local', 'custom'] } },
          select: { providerID: true },
          distinct: ['providerID'],
        }),
      ]);
      const allowed = [
        ...new Set([
          ...creds.map((c) => c.providerID),
          ...localProviders.map((m) => m.providerID),
          // opencode 免费内置 provider（hy4-flash-free 等）走免密通道，凭据配在
          // opencode-go 集成上而非模型行的 providerID，故没有独立凭据行。与
          // listCatalogModels 的免费例外对齐：只要有在线 worker 的 availability
          // 就算可用（上面的 workerAvailabilities 条件已保证），不再因「无凭据」被隐藏。
          'opencode',
        ]),
      ];
      where.AND = [
        ...(Array.isArray(where.AND)
          ? where.AND
          : where.AND
            ? [where.AND]
            : []),
        { providerID: { in: allowed } },
      ];
    }
    // 所有者可见性：普通成员仅见平台 + 自己所有；管理员/内部流程不过滤
    const visibility = await this.modelVisibilityFilter();
    if (visibility) {
      where.AND = [
        ...(Array.isArray(where.AND)
          ? where.AND
          : where.AND
            ? [where.AND]
            : []),
        visibility,
      ];
    }

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.model.count({ where }),
      this.prisma.model.findMany({
        where,
        // orderBy 加 id 第二键：同 createdAt 排序稳定（根因 2，前端取首个模型 id 不再漂移）
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);

    return { items: rows, total, page, pageSize };
  }

  /**
   * worker 视角的**启用模型清单**（`GET /models/worker-catalog`，worker token 可读）。
   *
   * 为什么需要：dsh 引擎的 cordis patch 必须把「该 provider 下平台已配置的**全部**模型」
   * 声明出来，运行时才能识别并切换它们。此前 patch 只声明凭据里那一个 `modelID`，
   * 于是平台配了再多模型，dsh 运行时也一个都不认识（`session/selectModel` 无从切起）。
   *
   * 只返回 worker 声明模型所需的最小字段（不含凭据/端点），且只返回 enabled 行 ——
   * 这是 worker 通道，不该看到禁用项与管理字段。
   */
  async workerCatalog() {
    const rows = await this.prisma.model.findMany({
      where: { enabled: true },
      orderBy: [{ providerID: 'asc' }, { modelID: 'asc' }],
      select: { providerID: true, modelID: true, name: true },
    });
    return {
      items: rows.map((row) => ({
        providerID: row.providerID,
        modelID: row.modelID,
        name: row.name ?? row.modelID,
      })),
    };
  }

  /** GET /models/:id：详情；不存在或不可见（他人个人模型）→ 404 MODEL_NOT_FOUND。 */
  async findOne(id: string) {
    const row = await this.prisma.model.findUnique({ where: { id } });
    if (!row) {
      this.throwNotFound(id);
    }
    // 所有者可见性：他人个人模型按「不存在」处理（不泄露存在性）
    const vis = await this.modelVisibilityFilter();
    if (vis) {
      const visible = await this.prisma.model.findFirst({
        where: { id, AND: [vis] },
        select: { id: true },
      });
      if (!visible) this.throwNotFound(id);
    }
    return row;
  }

  /**
   * GET /models/providers：provider 聚合（Provider 页数据源）。
   * - 数据源 1：models 表按 providerID groupBy（enabled 过滤）取 modelCount（一次查询）；
   * - 数据源 2：在线 worker 的 capabilities.models（string[]，id 格式 providerID/modelID）
   *   拆 providerID union 补全——worker 配置凭据后上报的模型含新 provider，Provider 页自动出现
   *   （D5：目录行与 worker 上报可能不同步，如 enabled=false 或尚未合并入库）；
   * - modelCount 合并：目录 count + worker 上报该 provider 的模型数（worker-only provider 也能显示计数）；
   * - ModelCredential 全量按 providerID 建索引取凭据状态（表很小，二次查询内存合并）；
   * - configured = 存在且未 revoked；fingerprint 取库内已脱敏指纹（不回明文）；
   * - tombstone：已显式删除的 provider 一律过滤（worker 重注册后 caps 并集可能
   *   带回幽灵行）；
   * - 排序：providerID 字典序（简单稳定）。
   */
  async listProviders(): Promise<ProviderSummary[]> {
    // Provider 归属可见性：普通成员只见平台 Provider + 自己创建的 Provider
    const providerVis = await this.providerVisibilityFilter();
    const modelVis = await this.modelVisibilityFilter();
    const [groups, ownerRows, allOwnerRows] = await Promise.all([
      this.prisma.model.groupBy({
        by: ['providerID'],
        where: modelVis
          ? { enabled: true, AND: [modelVis] }
          : { enabled: true },
        _count: { _all: true },
      }),
      this.prisma.modelProvider.findMany({
        where: providerVis ?? undefined,
        select: {
          providerID: true,
          ownerType: true,
          ownerUserId: true,
        },
      }),
      this.prisma.modelProvider.findMany({ select: { providerID: true } }),
    ]);
    const ownerByProvider = new Map(ownerRows.map((r) => [r.providerID, r]));
    const existingOwnerIds = new Set(allOwnerRows.map((r) => r.providerID));
    // 归属行缺失的 provider 缺省视为平台所有（worker/caps 上报的幽灵行）
    const personalOwnerIds = [
      ...new Set(
        ownerRows
          .filter((r) => r.ownerUserId)
          .map((r) => r.ownerUserId as string),
      ),
    ];
    const ownerNames = new Map<string, string>();
    if (personalOwnerIds.length > 0) {
      const users = await this.prisma.user.findMany({
        where: { id: { in: personalOwnerIds } },
        select: { id: true, displayName: true, username: true },
      });
      for (const u of users) {
        ownerNames.set(u.id, u.displayName || u.username || u.id);
      }
    }
    const credentials = await this.prisma.modelCredential.findMany();
    const credByProvider = new Map(credentials.map((c) => [c.providerID, c]));

    // D5 数据源 2：在线 worker 的 capabilities.models 拆 providerID。
    const onlineWorkers = await this.prisma.worker.findMany({
      where: { status: { not: WORKER_STATUS.OFFLINE } },
      select: { capabilities: true },
    });
    const workerCountByProvider = new Map<string, number>();
    for (const w of onlineWorkers) {
      const models = (w.capabilities as { models?: string[] } | null)?.models;
      if (!Array.isArray(models)) continue;
      for (const raw of models) {
        if (!raw || typeof raw !== 'string') continue;
        const { providerID } = this.splitModelId(raw);
        workerCountByProvider.set(
          providerID,
          (workerCountByProvider.get(providerID) ?? 0) + 1,
        );
      }
    }

    // 元数据查询刻意不过滤 enabled：即使该 provider 全部目录行被停用，Provider 页仍需
    // 回显 providerType/baseUrl；modelCount 的 enabled 语义只由上面的 groupBy 承担。
    const providerMetaRowsRaw = (await this.prisma.model.findMany({
      select: {
        providerID: true,
        providerType: true,
        baseUrl: true,
        workspaceId: true,
      },
    } as never)) as unknown;
    const providerMetaRows = Array.isArray(providerMetaRowsRaw)
      ? (providerMetaRowsRaw as {
          providerID: string;
          providerType?: string;
          baseUrl?: string | null;
          workspaceId?: string;
        }[])
      : [];
    const metaByProvider = new Map<
      string,
      { providerType: string; baseUrl: string | null; workspaceId?: string }
    >();
    for (const r of providerMetaRows) {
      if (!metaByProvider.has(r.providerID)) {
        metaByProvider.set(r.providerID, {
          providerType: r.providerType ?? 'cloud',
          baseUrl: r.baseUrl ?? null,
          workspaceId: r.workspaceId,
        });
      }
    }
    const tombstoned = await this.deletedProviderSet();
    // 仅「确实无归属行」的 provider 补进默认平台集合；被可见性过滤掉的
    // 他人个人 Provider 不在此列，杜绝越权泄露。
    const catalogProviderIds = new Set(
      providerMetaRows.map((r) => r.providerID),
    );
    const visibleProviderIds = providerVis
      ? new Set([
          ...ownerByProvider.keys(),
          ...[...catalogProviderIds].filter(
            (pid) => !existingOwnerIds.has(pid),
          ),
        ])
      : null;
    const providerIds = new Set<string>([
      ...groups.map((g) => g.providerID),
      ...workerCountByProvider.keys(),
      ...credentials.map((c) => c.providerID),
    ]);
    return [...providerIds]
      .filter((providerID) => !tombstoned.has(providerID))
      .filter(
        (providerID) =>
          !visibleProviderIds || visibleProviderIds.has(providerID),
      )
      .map((providerID) => {
        const cred = credByProvider.get(providerID);
        const configured = !!cred && cred.revokedAt === null;
        const catalogCount =
          groups.find((g) => g.providerID === providerID)?._count._all ?? 0;
        const workerCount = workerCountByProvider.get(providerID) ?? 0;
        const meta = metaByProvider.get(providerID);
        const owner = ownerByProvider.get(providerID);
        const ownerType =
          owner?.ownerType === PROVIDER_OWNER_TYPE.USER
            ? PROVIDER_OWNER_TYPE.USER
            : PROVIDER_OWNER_TYPE.PLATFORM;
        const ownerUserId =
          ownerType === PROVIDER_OWNER_TYPE.USER
            ? (owner?.ownerUserId ?? null)
            : null;
        return {
          providerID,
          modelCount: Math.max(catalogCount, workerCount),
          configured,
          fingerprint: configured ? (cred?.fingerprint ?? null) : null,
          revokedAt: cred?.revokedAt ?? null,
          providerType: meta?.providerType ?? 'cloud',
          baseUrl: meta?.baseUrl ?? null,
          workspaceId:
            meta?.workspaceId ?? (cred as any)?.workspaceId ?? undefined,
          // Provider 归属 + 创建者展示名（平台=「平台」，个人=创建者显示名）
          ownerType,
          ownerUserId,
          creatorName:
            ownerType === PROVIDER_OWNER_TYPE.PLATFORM
              ? '平台'
              : ((ownerUserId ? ownerNames.get(ownerUserId) : undefined) ??
                '成员所有'),
        };
      })
      .sort((a, b) => a.providerID.localeCompare(b.providerID));
  }

  /**
   * POST /models：创建目录条目。
   * providerID+modelID 撞 @@unique → 409 MODEL_EXISTS（先查后抛，对齐 mcp-servers assertNameAvailable）。
   */
  async create(dto: CreateModelDto) {
    await this.assertProviderModelAvailable(
      dto.providerID.trim(),
      dto.modelID.trim(),
    );
    // Provider 归属（provider-owner）：模型绑定 Provider，归属在 Provider 层
    // - 管理员：新 Provider 归平台（所有人可见）；
    // - 普通成员：在平台 Provider 下可加模型；新建 Provider 归本人（仅自己可见/可选）。
    const providerID = dto.providerID.trim();
    await this.assertCanAddModel(providerID);
    const privileged = await this.isPrivilegedCaller();
    const caller = this.currentCaller();
    await this.prisma.modelProvider.upsert({
      where: tenantUniqueWhere('ModelProvider', { providerID }),
      create: {
        providerID,
        ownerType: privileged
          ? PROVIDER_OWNER_TYPE.PLATFORM
          : PROVIDER_OWNER_TYPE.USER,
        ownerUserId: privileged ? null : (caller?.userId ?? null),
      },
      update: {}, // 已有归属不覆盖
    });
    const providerType = dto.providerType
      ? this.normalizeProviderType(dto.providerType)
      : undefined;
    const effectiveProviderType = providerType ?? 'cloud';
    const baseUrl = this.normalizeBaseUrl(dto.baseUrl, effectiveProviderType);
    await this.assertBaseUrlConsistent(dto.providerID.trim(), baseUrl);
    const row = await this.prisma.model.create({
      data: {
        id: await this.idGen.nextId(MODEL_ID_PREFIX),
        providerID: dto.providerID.trim(),
        modelID: dto.modelID.trim(),
        name: dto.name.trim(),
        capabilities: dto.capabilities as Prisma.InputJsonValue | undefined,
        // 管理员显式声明能力 → 标记 manual，自动同步默认不覆盖
        ...(dto.capabilities !== undefined
          ? { capabilitiesSource: 'manual' }
          : {}),
        enabled: dto.enabled ?? true,
        selected: dto.selected ?? true,
        ...(providerType ? { providerType } : {}),
        ...(baseUrl ? { baseUrl } : {}),
      },
    });
    // 显式重新添加（新建模型）：清除删除意图，随后的 sync 才允许把该 provider
    // 的 live 模型重新 upsert 进目录。
    await this.prisma.providerTombstone.deleteMany({
      where: { providerID: dto.providerID.trim() },
    });
    // C6：带 baseUrl 的新模型且该 provider 已有活跃凭据 → 下发全量配置
    // （models map 立即含新模型，worker 重启后生效）；尚无凭据时不下发
    // （worker 无 key 该 provider 本不可用，首次配凭据的下发自然携带配置）
    if (baseUrl) {
      await this.maybeDispatchAfterShapeChange(dto.providerID.trim());
    }
    return row;
  }

  /**
   * 删除模型时需清理的悬空引用值：`md_` 主键形态 + `providerID/modelID` 形态。
   * 覆盖 Agent.defaultModelId（provider/model，存量可能 md_）、TeamMember.overrideModelId
   * 与 Worker.defaultModelId；Team/Member 的 defaultModelId 由 FK onDelete: SetNull 清理。
   */
  private modelReferenceValues(
    models: Array<{ id: string; providerID: string; modelID: string }>,
  ): string[] {
    const refs = new Set<string>();
    for (const m of models) {
      if (m.id) refs.add(m.id);
      if (m.providerID && m.modelID) refs.add(`${m.providerID}/${m.modelID}`);
    }
    return [...refs];
  }

  /**
   * 引用清理作用的 workspace 范围：
   * - 模型在普通空间：该空间 + ws_system（模板 Agent 在系统空间，但 UI 可把普通空间模型
   *   设为模板默认模型）；
   * - 模型在 ws_system：所有空间可见（全量清理，不附加 workspaceId 过滤）。
   */
  private referenceCleanupWorkspaces(
    rows: Array<{ workspaceId?: string }>,
  ): string[] | null {
    const set = new Set<string>();
    for (const row of rows) {
      const ws = row.workspaceId?.trim();
      if (!ws) continue;
      if (ws === TENANT_WORKSPACE_ID.SYSTEM) return null;
      set.add(ws);
    }
    if (set.size === 0) {
      set.add(TENANT_WORKSPACE_ID.DEFAULT);
    }
    set.add(TENANT_WORKSPACE_ID.SYSTEM);
    return [...set];
  }

  /**
   * 清理 Agent / 席位 / Worker 上指向已删除模型的悬空默认模型引用（置空回退后续模型链）。
   * 使用 system 租户上下文 + 显式 workspace 过滤：
   * - Agent/Worker 是租户平台/私有模型，request 模式 updateMany 会被中间件夹带当前空间条件，
   *   清不到 ws_system 里的模板 Agent；
   * - TeamMember 无 workspaceId 列（子表），直接按引用字符串清理。
   * 清理失败仅 warn 不阻断删除（派发期存活性校验会兜底回退）。
   */
  private async cleanupDeletedModelReferences(
    refs: string[],
    workspaces: string[] | null,
  ): Promise<void> {
    if (refs.length === 0) return;
    const scopeWhere = workspaces ? { workspaceId: { in: workspaces } } : {};
    try {
      await runWithTenant(systemTenantContext(), async () => {
        await this.prisma.agent.updateMany({
          where: { ...scopeWhere, defaultModelId: { in: refs } },
          data: { defaultModelId: null },
        });
        await this.prisma.teamMember.updateMany({
          where: { overrideModelId: { in: refs } },
          data: { overrideModelId: null },
        });
        await this.prisma.worker.updateMany({
          where: { ...scopeWhere, defaultModelId: { in: refs } },
          data: { defaultModelId: null },
        });
      });
    } catch (err) {
      this.logger.warn(
        `删除模型后清理默认模型引用失败（派发期校验将兜底）：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * C6：provider 形态变化（create/update 的 providerID/modelID/providerType/
   * baseUrl）后的下发门控——仅当该 provider 存在未吊销凭据时下发全量状态
   * （避免无凭据 provider 的无谓广播；首次配凭据的下发自然携带最新配置）。
   */
  private async maybeDispatchAfterShapeChange(
    providerID: string,
  ): Promise<void> {
    const credential = await this.prisma.modelCredential.findUnique({
      where: tenantUniqueWhere('ModelCredential', { providerID }),
      select: { revokedAt: true },
    });
    if (credential && credential.revokedAt === null) {
      await this.dispatchCredentialState();
    }
  }

  /**
   * PATCH /models/:id：部分更新（编辑/启停）。
   * 不存在 → 404；改 providerID/modelID 撞唯一 → 409（排除自身）。
   */
  async update(id: string, dto: UpdateModelDto) {
    // 写授权：平台模型仅管理员；个人模型仅所有者本人或管理员
    await this.assertCanWriteModel(id);
    const existing = await this.prisma.model.findUnique({ where: { id } });
    if (!existing) {
      this.throwNotFound(id);
    }
    const effectiveProvider =
      dto.providerID !== undefined
        ? dto.providerID.trim()
        : existing.providerID;
    const effectiveModel =
      dto.modelID !== undefined ? dto.modelID.trim() : existing.modelID;
    if (
      effectiveProvider !== existing.providerID ||
      effectiveModel !== existing.modelID
    ) {
      await this.assertProviderModelAvailable(
        effectiveProvider,
        effectiveModel,
        id,
      );
    }
    const effectiveProviderType =
      dto.providerType !== undefined
        ? this.normalizeProviderType(dto.providerType)
        : ((existing as { providerType?: string }).providerType ?? 'cloud');
    const effectiveBaseUrlRaw =
      dto.baseUrl !== undefined
        ? dto.baseUrl
        : ((existing as { baseUrl?: string | null }).baseUrl ?? null);
    const effectiveBaseUrl = this.normalizeBaseUrl(
      effectiveBaseUrlRaw as string | undefined,
      effectiveProviderType,
    );
    if (
      dto.providerType !== undefined ||
      dto.baseUrl !== undefined ||
      dto.providerID !== undefined
    ) {
      await this.assertBaseUrlConsistent(
        effectiveProvider,
        effectiveBaseUrl,
        id,
      );
    }

    const row = await this.prisma.model.update({
      where: { id },
      data: {
        ...(dto.providerID !== undefined
          ? { providerID: dto.providerID.trim() }
          : {}),
        ...(dto.modelID !== undefined ? { modelID: dto.modelID.trim() } : {}),
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.capabilities !== undefined
          ? {
              capabilities: dto.capabilities as Prisma.InputJsonValue,
              // 显式设置 → manual，此后自动同步不再覆盖（除非 overwrite）
              capabilitiesSource: 'manual',
            }
          : {}),
        ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
        ...(dto.selected !== undefined ? { selected: dto.selected } : {}),
        ...(dto.providerType !== undefined
          ? { providerType: effectiveProviderType }
          : {}),
        ...(dto.baseUrl !== undefined ? { baseUrl: effectiveBaseUrl } : {}),
      },
    });
    // C6/C8：provider 形态字段（providerID/modelID/providerType/baseUrl）或
    // per-model 能力（capabilities）变化 → 门控下发
    // （见 maybeDispatchAfterShapeChange；baseUrl 改错路径、上下文长度等配置在此收敛）
    const shapeChanged =
      dto.providerID !== undefined ||
      dto.modelID !== undefined ||
      dto.providerType !== undefined ||
      dto.baseUrl !== undefined ||
      dto.capabilities !== undefined;
    if (shapeChanged && effectiveBaseUrl) {
      await this.maybeDispatchAfterShapeChange(effectiveProvider);
    }
    return row;
  }

  /**
   * 批量设置人工选中（Provider 页逐行勾选 / 全选 / 全关）。
   * 只改 selected，不碰 enabled、capabilities 等系统字段；tenant 由 Prisma 中间件
   * 按当前上下文约束（与单条 update 同口径），不存在 id 静默忽略。
   */
  async setSelected(
    ids: string[],
    selected: boolean,
  ): Promise<{ count: number }> {
    const result = await this.prisma.model.updateMany({
      where: { id: { in: ids }, selected: { not: selected } },
      data: { selected },
    });
    return { count: result.count };
  }

  /**
   * C8：探测 OpenAI 兼容端点的模型元数据（自动预填上下文长度）。
   * `GET {baseUrl}/models` 的 vLLM 扩展字段 `max_model_len` 即上下文窗口 token 数
   * （实测 192.168.10.10:18020/v1 → qwen3.8-27b max_model_len=262144，与手写
   * `limit.context` 一致），OpenAI 官方端点无此字段 → 返回空列表（前端不预填）。
   * 为什么放 server 而非 worker：server 直接可达（实测 163ms），同步返回即可，
   * 免去命令往返与等待；探测失败不抛错——返回空结果，由前端提示手填。
   */
  async probeEndpoint(
    baseUrl: string,
  ): Promise<{ models: { id: string; context?: number }[] }> {
    const root = baseUrl.trim().replace(/\/+$/, '');
    try {
      const res = await fetch(`${root}/models`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const body = (await res.json()) as {
        data?: { id?: unknown; max_model_len?: unknown }[];
      };
      const models: { id: string; context?: number }[] = [];
      for (const m of body.data ?? []) {
        const id = typeof m.id === 'string' ? m.id.trim() : '';
        if (!id) continue;
        const context = Number(m.max_model_len);
        models.push(
          Number.isFinite(context) && context > 0 ? { id, context } : { id },
        );
      }
      return { models };
    } catch (err) {
      this.logger.warn(
        `端点探测失败（${root}/models）: ${(err as Error).message}`,
      );
      return { models: [] };
    }
  }

  /**
   * PATCH /models/providers/:providerID：Provider 级配置更新（C7）。
   *
   * 为何需要 provider 级端点（逐行 PATCH /models/:id 走不通）：
   * - assertBaseUrlConsistent 只放行「与其余行相同」的值——把 A、B 两行从 /v1 改到 /v2 时，
   *   先 PATCH 任一行必然撞上另一行残留的 /v1 → 409（批量顺序更新无解）；
   * - UpdateModelDto.baseUrl 挂 @Matches(/^https?:\/\/.+/) 且 @IsOptional 只跳过
   *   undefined/null，空串直接 400 —— 清空 baseUrl 无路径。
   * 本方法用单条 updateMany 原子重写该 provider 全部模型行（消掉中间态冲突窗口），
   * 且 baseUrl 按「生效后的类型」归一化：local/custom 必填 http(s)、cloud 可空（null=清空）。
   *
   * C6：该 provider 有活跃（未吊销）凭据才全量下发——worker 据此重写 opencode.json
   * provider 段（baseUrl 配错在此收敛）；内容不变时 worker 侧幂等跳过（不重启）。
   */
  /**
   * PATCH /models/providers/:providerID/owner：修改 Provider 所有者（管理员）。
   * - platform：所有人可见；
   * - user：仅指定用户可见/可选（ownerUserId 必填且用户存在）。
   */
  async updateProviderOwner(
    providerID: string,
    dto: { ownerType: 'platform' | 'user'; ownerUserId?: string | null },
  ): Promise<ProviderSummary> {
    const ownerType = dto.ownerType;
    if (
      ownerType !== PROVIDER_OWNER_TYPE.PLATFORM &&
      ownerType !== PROVIDER_OWNER_TYPE.USER
    ) {
      throw new BadRequestException({
        code: 'MODEL_PROVIDER_OWNER_INVALID',
        message: 'ownerType 仅支持 platform 或 user',
      });
    }
    let ownerUserId: string | null = null;
    if (ownerType === PROVIDER_OWNER_TYPE.USER) {
      ownerUserId = (dto.ownerUserId ?? '').trim() || null;
      if (!ownerUserId) {
        throw new BadRequestException({
          code: 'MODEL_PROVIDER_OWNER_USER_REQUIRED',
          message: 'ownerType=user 时 ownerUserId 必填',
        });
      }
      const user = await this.prisma.user.findUnique({
        where: { id: ownerUserId },
        select: { id: true },
      });
      if (!user) {
        throw new NotFoundException({
          code: 'USER_NOT_FOUND',
          message: `用户 ${ownerUserId} 不存在`,
        });
      }
    }

    // Provider 必须已存在于目录（有模型行）或已有归属行；避免凭空创建幽灵归属
    const [modelRow, ownerRow] = await Promise.all([
      this.prisma.model.findFirst({
        where: { providerID },
        select: { id: true },
      }),
      this.prisma.modelProvider.findFirst({
        where: { providerID },
        select: { providerID: true },
      }),
    ]);
    if (!modelRow && !ownerRow) {
      throw new NotFoundException({
        code: MODEL_ERRORS.MODEL_NOT_FOUND,
        message: `provider ${providerID} 不存在`,
      });
    }

    await this.prisma.modelProvider.upsert({
      where: tenantUniqueWhere('ModelProvider', { providerID }),
      create: { providerID, ownerType, ownerUserId },
      update: { ownerType, ownerUserId },
    });

    const summary = await this.listProviders();
    return (
      summary.find((p) => p.providerID === providerID) ?? {
        providerID,
        modelCount: 0,
        configured: false,
        fingerprint: null,
        revokedAt: null,
        providerType: 'cloud',
        baseUrl: null,
        ownerType,
        ownerUserId,
        creatorName:
          ownerType === PROVIDER_OWNER_TYPE.PLATFORM ? '平台' : '成员所有',
      }
    );
  }

  async updateProvider(
    providerID: string,
    dto: UpdateProviderDto,
  ): Promise<ProviderSummary> {
    if (
      dto.providerType === undefined &&
      dto.baseUrl === undefined &&
      dto.headers === undefined
    ) {
      throw new BadRequestException({
        code: 'MODEL_PROVIDER_UPDATE_EMPTY',
        message: 'providerType、baseUrl 与 headers 至少需提供一项',
      });
    }
    const rows = await this.prisma.model.findMany({
      where: { providerID },
      select: { providerType: true, baseUrl: true, headers: true },
    });
    if (rows.length === 0) {
      throw new NotFoundException({
        code: MODEL_ERRORS.MODEL_NOT_FOUND,
        message: `provider ${providerID} 不存在`,
      });
    }
    await this.assertCanManageProvider(providerID);
    const effectiveType =
      dto.providerType !== undefined
        ? this.normalizeProviderType(dto.providerType)
        : (rows[0].providerType ?? 'cloud');
    const rawBaseUrl =
      dto.baseUrl !== undefined ? dto.baseUrl : (rows[0].baseUrl ?? null);
    const effectiveBaseUrl = this.normalizeBaseUrl(
      rawBaseUrl ?? undefined,
      effectiveType,
    );
    // headers：显式 null/{} = 清空；缺省 = 保持原值（与 baseUrl 的「显式才改」语义一致）
    const effectiveHeaders =
      dto.headers === undefined
        ? ((rows[0] as { headers?: unknown }).headers ?? null)
        : dto.headers === null || Object.keys(dto.headers).length === 0
          ? null
          : (dto.headers as Prisma.InputJsonValue);
    // provider 级配置重写该 Provider 下全部模型行（归属在 Provider 层，无行级归属）
    await this.prisma.model.updateMany({
      where: { providerID },
      data: {
        providerType: effectiveType,
        baseUrl: effectiveBaseUrl,
        headers: effectiveHeaders as never,
      },
    });
    await this.maybeDispatchAfterShapeChange(providerID);
    const summary = await this.listProviders();
    return (
      summary.find((p) => p.providerID === providerID) ?? {
        providerID,
        modelCount: 0,
        configured: false,
        fingerprint: null,
        revokedAt: null,
        providerType: effectiveType,
        baseUrl: effectiveBaseUrl,
        ownerType: PROVIDER_OWNER_TYPE.PLATFORM,
        ownerUserId: null,
        creatorName: '平台',
      }
    );
  }

  /**
   * DELETE /models/:id：物理删除。
   * 决策：Model 无外键引用，但 WorkerModelAvailability 有 FK onDelete Restrict——
   * 先清理该模型的 availability 行，再物理删 model。
   */
  async remove(id: string) {
    // 写授权：平台模型仅管理员；个人模型仅所有者本人或管理员
    await this.assertCanWriteModel(id);
    const existing = await this.prisma.model.findUnique({ where: { id } });
    if (!existing) {
      this.throwNotFound(id);
    }
    const hadBaseUrl = !!(
      (existing as { baseUrl?: string | null }).baseUrl ?? ''
    ).trim();
    const refs = this.modelReferenceValues([existing]);
    const workspaces = this.referenceCleanupWorkspaces([existing]);
    const result = await this.prisma.$transaction([
      this.prisma.workerModelAvailability.deleteMany({
        where: { modelId: id },
      }),
      this.prisma.model.delete({ where: { id } }),
    ]);
    await this.cleanupDeletedModelReferences(refs, workspaces);
    // C6：删除带 baseUrl 的模型 → 门控下发（该 provider 最后一个模型删除时
    // provider 配置段随之消失）
    if (hadBaseUrl) {
      await this.maybeDispatchAfterShapeChange(
        (existing as { providerID: string }).providerID,
      );
    }
    return result;
  }

  /**
   * DELETE /models/providers/:providerID：Provider 粒度物理删除（重建场景）。
   * 语义（对齐 remove(id) 的单模型删除，扩展到该 provider 全部模型行）：
   * - 全无痕迹（无模型行 ∧ 无凭据 ∧ worker capabilities 无提及）→ 404 MODEL_NOT_FOUND
   *   （不新增错误码；仅此时 404）；
   * - 幽灵行（0 模型行 + 有 worker caps 提及）可删 → 200 + {providerID, deletedModels: 0,
   *   deletedCredential}，事务后 stripProviderFromWorkerCapabilities 剥离陈旧上报，
   *   listProviders 不再复活该行；
   * - 事务内先清 WorkerModelAvailability（FK onDelete Restrict）再删全部 model 行，
   *   最后删该 provider 的 ModelCredential（若存在）；ids 可能为空数组，
   *   deleteMany({ where: { modelId: { in: [] } } }) 幂等安全；
   * - 删除前只要任一模型行有 baseUrl → C6 门控下发（provider 配置段随之消失）；
   *   幽灵行无 baseUrl 自然不触发；
   * - 删除意图落盘 ProviderTombstone：外部 worker 自有环境持续上报同名 provider
   *   时，sync/快照/listProviders 忽略其 live 上报——删除不再被复活；重新添加
   *   （保存凭据、新建模型）清除 tombstone。
   */
  async removeProvider(providerID: string): Promise<{
    providerID: string;
    deletedModels: number;
    deletedCredential: boolean;
  }> {
    const rows = (await this.prisma.model.findMany({
      where: { providerID },
      select: { id: true, modelID: true, baseUrl: true, workspaceId: true },
    })) as {
      id: string;
      modelID?: string | null;
      baseUrl?: string | null;
      workspaceId?: string;
    }[];
    const credential = await this.prisma.modelCredential.findUnique({
      where: tenantUniqueWhere('ModelCredential', { providerID }),
      select: { id: true },
    });
    if (rows.length === 0 && !credential) {
      const mentioned =
        await this.providerMentionedInWorkerCapabilities(providerID);
      if (!mentioned) {
        this.throwNotFound(providerID);
      }
    }
    await this.assertCanManageProvider(providerID);
    const ids = rows.map((r) => r.id);
    const refs = this.modelReferenceValues(
      rows.map((r) => ({
        id: r.id,
        providerID,
        modelID: r.modelID ?? '',
      })),
    );
    const workspaces = this.referenceCleanupWorkspaces(rows);
    const hadBaseUrl = rows.some((r) => !!(r.baseUrl ?? '').trim());
    const result = await this.prisma.$transaction([
      this.prisma.workerModelAvailability.deleteMany({
        where: { modelId: { in: ids } },
      }),
      this.prisma.model.deleteMany({ where: { providerID } }),
      this.prisma.modelCredential.deleteMany({ where: { providerID } }),
    ]);
    await this.cleanupDeletedModelReferences(refs, workspaces);
    const deletedCredential =
      ((result[2] as { count?: number } | undefined)?.count ?? 0) > 0;
    // 删除意图落盘（tombstone）：vteam 删得掉库行，删不掉外部 worker 自有
    // opencode 环境里的同名 provider（keta 节点持续上报 minimax-cn-coding-plan
    // 的模型 → 下一次 sync 就把行复活）。sync / worker 快照上报 / listProviders
    // 据此忽略其 live 上报，直到显式重新添加（保存凭据、新建模型）清除。
    await this.prisma.providerTombstone.upsert({
      where: tenantUniqueWhere('ProviderTombstone', { providerID }),
      create: { providerID },
      update: { deletedAt: new Date() },
    });
    // Provider 删除后：剥离全部 worker capabilities.models 中该 provider 的
    // 陈旧上报（`providerID/...`），否则 listProviders 的目录 UNION worker 上报
    // 会把已删 provider 复活（models 行已空，但在线 worker 快照仍含该前缀）。
    // 仅触碰被删 providerID；其他 provider 上报原样保留（D5 非删除语义不动）。
    // worker 重启重注册后再上报该 provider 也不会复活：tombstone 在外层把
    // caps 并集/live 集一并过滤（见 listProviders / syncLiveModels），直至重新添加。
    await this.stripProviderFromWorkerCapabilities(providerID);
    // C6：删除带 baseUrl 的 provider → 门控下发（worker 侧 opencode.json 收敛）
    if (hadBaseUrl) {
      await this.maybeDispatchAfterShapeChange(providerID);
    }
    return { providerID, deletedModels: rows.length, deletedCredential };
  }

  /**
   * 只读判定：任一 worker 的 capabilities.models 是否提及该 provider。
   * 复用 splitModelId 拆分约定；非 string/空串跳过；不写库。
   */
  private async providerMentionedInWorkerCapabilities(
    providerID: string,
  ): Promise<boolean> {
    const workers = await this.prisma.worker.findMany({
      select: { capabilities: true },
    });
    for (const w of workers) {
      const models = (w.capabilities as { models?: unknown } | null)?.models;
      if (!Array.isArray(models)) {
        continue;
      }
      for (const raw of models) {
        if (typeof raw !== 'string' || !raw) {
          continue;
        }
        if (this.splitModelId(raw).providerID === providerID) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * 已显式删除的 provider 集合（tombstone，见 schema ProviderTombstone）。
   * 外部 worker（keta 等）自有 opencode 环境会持续上报同名 provider 的模型——
   * 不加此关卡时，DELETE 后下一次 sync 的 live 并集就把行重新 upsert 回来
   * （线上实测「点删除后刷新又回来了」）。表极小，全量入内存。
   */
  private async deletedProviderSet(): Promise<Set<string>> {
    const rows = (await this.prisma.providerTombstone.findMany({
      select: { providerID: true },
    })) as { providerID: string }[];
    return new Set(rows.map((r) => r.providerID));
  }

  private async stripProviderFromWorkerCapabilities(
    providerID: string,
  ): Promise<void> {
    const workers = await this.prisma.worker.findMany({
      select: { id: true, capabilities: true },
    });
    for (const w of workers) {
      const caps = (w.capabilities ?? {}) as Record<string, unknown>;
      const models = (caps as { models?: unknown }).models;
      if (!Array.isArray(models)) {
        continue;
      }
      const kept = models.filter((raw) => {
        if (typeof raw !== 'string' || !raw) {
          return true;
        }
        return this.splitModelId(raw).providerID !== providerID;
      });
      if (kept.length === models.length) {
        continue;
      }
      await this.prisma.worker.update({
        where: { id: w.id },
        data: {
          capabilities: { ...caps, models: kept } as Prisma.InputJsonValue,
        },
      });
      this.logger.log(
        `provider ${providerID} 删除：已从 worker ${w.id} capabilities.models 剥离 ${models.length - kept.length} 条陈旧上报`,
      );
    }
  }

  /**
   * C3 核心集成：worker 注册/重注册上报 capabilities.models（string[]，id 格式 providerID/modelID）
   * → 逐条拆解 upsert 目录 + upsert WorkerModelAvailability（workerId+modelId 复合键）。
   * CONF-01 修复（第三次）：增加同步清理语义——本次上报即该 worker 当前权威模型列表，
   * 上次上报但本次未再出现的模型 availability（serve 预热期中间态假模型）一并删除，
   * 防止假模型在 worker 重启注册时反复回流入库。
   * 返回实际合并条数；modelIds 为空/缺省（undefined 降级未上报）→ 0（不触碰目录，保留旧数据）。
   */
  async syncFromWorkerCapabilities(
    workerId: string,
    modelIds: string[],
  ): Promise<number> {
    if (!modelIds || modelIds.length === 0) {
      return 0;
    }
    let merged = 0;
    const catalogIds: string[] = [];
    const tombstoned = await this.deletedProviderSet();
    for (const raw of modelIds) {
      if (!raw || typeof raw !== 'string') {
        continue;
      }
      const { providerID, modelID } = this.splitModelId(raw);
      if (tombstoned.has(providerID)) {
        // 删除意图：已删 provider 的快照上报不入目录、不建 availability。
        continue;
      }
      const catalogId = await this.upsertCatalogModel(providerID, modelID);
      catalogIds.push(catalogId);
      await this.prisma.workerModelAvailability.upsert({
        where: { workerId_modelId: { workerId, modelId: catalogId } },
        create: { workerId, modelId: catalogId },
        update: {},
      });
      merged++;
    }
    if (merged > 0) {
      // 同步清理：删除该 worker 本次未再上报的旧 availability（假模型随最新列表移除）。
      // catalogIds 去重：同一模型重复上报时 notIn 避免重复值。
      // models-sync 可见性权威：仅清理未启用行的 availability——已启用（live 确认/
      // admin 启用）行的 availability 即使不在某次 stale 快照中也保留，strip 权归
      // syncLiveModels 孤儿禁用（其删 availability 与 enabled:false 同步）。
      const removed = await this.prisma.workerModelAvailability.deleteMany({
        where: {
          workerId,
          modelId: { notIn: [...new Set(catalogIds)] },
          model: { enabled: false },
        },
      });
      this.logger.log(
        `worker ${workerId} 上报模型合并入库：${merged} 个（目录 + availability），清理未再上报的旧 availability ${removed.count} 条`,
      );
    }
    return merged;
  }

  /**
   * available-models 目录优先数据源：仅返回可用模型（免费或已配置 apikey）。
   * - 免费：providerID === 'opencode'（opencode 免费内置）或 providerType === 'local'/'custom'（本地模型无需凭据）
   * - 付费：需 ModelCredential 存在且 revokedAt === null
   * 未配置密钥的付费模型不返回，前端 agent 配置下拉仅展示可用模型。
   */
  async listCatalogModels(): Promise<{ id: string; name: string }[]> {
    // 所有者可见性：下拉（群聊/成员配置/agent 配置）只列平台 + 调用者自己的模型；
    // 管理员全部可见；无调用者（内部流程）不过滤。
    const vis = await this.modelVisibilityFilter();
    const rowsRaw = (await this.prisma.model.findMany({
      // 人工选中才进下拉（与系统维护的 enabled 可用性解耦）
      where: vis
        ? { enabled: true, selected: true, AND: [vis] }
        : { enabled: true, selected: true },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        providerID: true,
        modelID: true,
        name: true,
        providerType: true,
      },
    } as never)) as unknown as {
      id: string;
      providerID: string;
      modelID: string;
      name: string;
      providerType?: string | null;
    }[];
    const rows = Array.isArray(rowsRaw) ? rowsRaw : [];
    const credentials = await this.prisma.modelCredential.findMany({
      where: { revokedAt: null },
      select: { providerID: true },
    });
    const configuredProviders = new Set(credentials.map((c) => c.providerID));
    const availRows = await this.prisma.workerModelAvailability.findMany({
      select: { modelId: true },
    });
    const availSet = new Set(availRows.map((r) => r.modelId));
    // 凭据即访问证明：已配未吊销凭据的 provider，其 enabled 行即使暂无
    // availability 行也可见（availability 由 setCredential 成功路径补齐；
    // live 探针未覆盖凭据模型时不以缺失的探针行隐藏）。opencode 免费与
    // local/custom 仍要求 availability（语义不变）。
    const filtered = rows.filter((m) => {
      const providerType = (m as { providerType?: string | null }).providerType;
      if (m.providerID === 'opencode') return availSet.has(m.id);
      if (providerType === 'local' || providerType === 'custom')
        return availSet.has(m.id);
      return configuredProviders.has(m.providerID);
    });
    return filtered.map((m) => ({
      id: `${m.providerID}/${m.modelID}`,
      name: m.name,
    }));
  }

  /**
   * Live 同步：worker 可执行集与目录校正（models-truth 真值源）。
   * - 无在线 worker → 不做剪枝，仅返回空结果（避免 offline 时误删）
   * - 真值优先级：worker 上报的 capabilities.executableModels（= **worker 自己 spawn 的
   *   serve** 的 `GET /api/model` 结果，鉴权过滤后的真实可用集）> worker 执行端点的
   *   `GET /models`（worker 直接问驱动端；T18 起
   *   控制面不再直连 opencode 的模型目录端点）。
   *   未上报 executableModels 的旧 worker 走 worker 端点回报（兼容），与上报集 union。
   * - ⚠️ **v2 下 `opencode models` CLI 不是 serve 的探针**（真栈实测）：CLI 子命令绑的是
   *   **共享托管后台服务**（默认端口 49374），读的是**它自己那套配置作用域**，不是 worker
   *   拉起的那个 serve ⇒ 它可能报出**不含 vteam 自配模型**的清单（实测甚至 exit 1：
   *   `ServiceUnavailableError: Location plugins did not finish activating`），让 worker
   *   注册时**降级不带 executableModels**。⇒ 真值源只能是 worker 的 serve。
   * - 可见性唯一归 sync：upsertAndEnable 授予 + 孤儿禁用；快照路径仍只做 enabled:false
   *   候选登记（不复活 stale 行）。
   */
  async syncLiveModels(): Promise<{
    synced: number;
    disabled: number;
    liveModels: string[];
  }> {
    const onlineWorkers = await this.prisma.worker.findMany({
      where: { status: { not: WORKER_STATUS.OFFLINE } },
      select: { id: true, capabilities: true },
    });
    if (onlineWorkers.length === 0) {
      return { synced: 0, disabled: 0, liveModels: [] };
    }
    const liveSet = new Set<string>();
    const legacyWorkers: typeof onlineWorkers = [];
    for (const w of onlineWorkers) {
      const caps =
        (w.capabilities as {
          baseUrl?: string;
          executableModels?: unknown;
        } | null) ?? null;
      const reported = caps?.executableModels;
      if (Array.isArray(reported)) {
        for (const raw of reported) {
          if (typeof raw === 'string') {
            const id = raw.trim();
            if (id.indexOf('/') > 0 && !/\s/.test(id)) liveSet.add(id);
          }
        }
      } else {
        legacyWorkers.push(w);
      }
    }
    for (const w of legacyWorkers) {
      // T18：控制面**不再直连 opencode** 取模型目录——统一走 worker 的 `GET /models`
      // （vteam 自有形状；决策 D3）。旧 worker 未上报 executableModels 时，其模型集
      // 由 worker 侧回报（worker 直接问驱动端，比 serve 的注册表快照更「活」）。
      const models = await this.workerClient.listModels(
        w as unknown as { id: string; capabilities: unknown },
      );
      for (const m of models) {
        if (m?.id && (m.status ?? 'active') === 'active') {
          liveSet.add(m.id);
        }
      }
    }
    // 删除意图过滤：tombstoned provider 的 live 上报不参与 upsert/孤儿判定——
    // 外部 worker 自有环境（keta 等）持续上报同名 provider 时，删除不再被
    // 下一次 sync 复活（「点删除后刷新又回来了」根因）。
    const tombstoned = await this.deletedProviderSet();
    const liveModels = [...liveSet].filter(
      (raw) => !tombstoned.has(this.splitModelId(raw).providerID),
    );
    if (liveModels.length === 0) {
      return { synced: 0, disabled: 0, liveModels: [] };
    }
    const liveCatalogIds: string[] = [];
    for (const raw of liveModels) {
      const { providerID, modelID } = this.splitModelId(raw);
      const catalogId = await this.upsertAndEnableCatalogModel(
        providerID,
        modelID,
      );
      liveCatalogIds.push(catalogId);
    }
    for (const cid of liveCatalogIds) {
      for (const w of onlineWorkers) {
        await this.prisma.workerModelAvailability.upsert({
          where: { workerId_modelId: { workerId: w.id, modelId: cid } },
          create: { workerId: w.id, modelId: cid },
          update: {},
        });
      }
    }
    const credentials = await this.prisma.modelCredential.findMany({
      where: { revokedAt: null },
      select: { providerID: true },
    });
    const configuredSet = new Set(credentials.map((c) => c.providerID));
    const orphansRaw = (await this.prisma.model.findMany({
      where: { enabled: true, id: { notIn: liveCatalogIds } },
      select: { id: true, providerID: true, providerType: true },
    } as never)) as unknown as {
      id: string;
      providerID: string;
      providerType?: string | null;
    }[];
    const orphans = Array.isArray(orphansRaw) ? orphansRaw : [];
    let disabled = 0;
    for (const o of orphans) {
      if (o.providerType === 'local' || o.providerType === 'custom') continue;
      // 凭据即访问证明，无条件跳过有未吊销凭据的 provider（best-effort live 探针
      // 未覆盖凭据模型是常态，不以探针缺席剪枝）。opencode 免费模型无凭据行，
      // 故其剪枝语义不变（特殊-case 保留）。
      if (configuredSet.has(o.providerID)) continue;
      await this.prisma.model.update({
        where: { id: o.id },
        data: { enabled: false },
      });
      await this.prisma.workerModelAvailability.deleteMany({
        where: { modelId: o.id },
      });
      disabled++;
    }
    if (disabled > 0) {
      this.logger.log(
        `live 同步剪枝：禁用孤儿模型 ${disabled} 个（无 worker 持有且未配置凭据）`,
      );
    }
    // v1.7.89+：模型清单同步后，把 opencode serve 侧各 provider 的
    // settings.baseURL 补写进模型行（此前只同步 id，commandcode 等 provider
    // 无 baseUrl → DSH injector 退化成 https://<providerID>/v1 占位域名，
    // DNS 无法解析 ⇒ 模型调用超时）。只补空值，不覆盖用户手配的端点。
    const baseUrlSynced = await this.syncProviderBaseUrls(onlineWorkers);
    if (baseUrlSynced > 0) {
      this.logger.log(
        `live 同步 provider 端点：补写 ${baseUrlSynced} 个模型行 baseUrl`,
      );
    }
    return { synced: liveCatalogIds.length, disabled, liveModels };
  }

  /**
   * 从在线 worker 的 `/integrations`（已带 opencode `GET /api/provider` 的
   * settings.baseURL）取 provider 端点，补写进该 provider 下**所有 baseUrl 为空**
   * 的启用模型行。
   *
   * 幂等：只写空值；无端点/全失败 → 0，不阻断同步。
   * 为什么按 provider 批量写：baseUrl 是 provider 级配置，同 provider 的所有模型
   * 共享一端点；`getLocalProviderConfigs()` 正是按此列聚合出 providerConfigs 下发。
   */
  private async syncProviderBaseUrls(
    onlineWorkers: Array<{ id: string; capabilities: unknown }>,
  ): Promise<number> {
    try {
      const endpointById = new Map<string, string>();
      for (const w of onlineWorkers) {
        const list = await this.workerClient.listIntegrations(
          w as unknown as { id: string; capabilities: unknown },
        );
        let local = 0;
        for (const item of list) {
          const url = item.baseURL?.trim();
          if (!url || endpointById.has(item.id)) continue;
          endpointById.set(item.id, url);
          local++;
        }
        if (local > 0) break; // 首个给出端点的 worker 即权威（对齐集成列表口径）
      }
      if (endpointById.size === 0) return 0;
      let written = 0;
      for (const [providerID, baseUrl] of endpointById) {
        const result = await this.prisma.model.updateMany({
          where: { providerID, baseUrl: null, enabled: true },
          data: { baseUrl },
        });
        written += result.count;
      }
      return written;
    } catch (err) {
      this.logger.warn(
        `provider 端点同步失败（不阻断模型同步）：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return 0;
    }
  }

  private async upsertAndEnableCatalogModel(
    providerID: string,
    modelID: string,
  ): Promise<string> {
    const existing = await this.prisma.model.findUnique({
      where: tenantUniqueWhere('Model', { providerID, modelID }),
      select: { id: true, enabled: true },
    });
    if (existing) {
      if ((existing as { enabled?: boolean }).enabled === false) {
        await this.prisma.model.update({
          where: { id: existing.id },
          data: { enabled: true },
        });
      }
      return existing.id;
    }
    const row = await this.prisma.model.create({
      data: {
        id: await this.idGen.nextId(MODEL_ID_PREFIX),
        providerID,
        modelID,
        name: modelID,
        enabled: true,
      },
    });
    return row.id;
  }

  /**
   * C8：按 `providerID/modelID` 引用查询目录条目（worker defaultModelId 校验用）。
   * defaultModelId 是 providerID/modelID 格式（与 worker 上报 id 同构），非目录 md_ 主键，
   * 故不能用 findOne——此处复用 worker 上报 id 的拆解约定（splitModelId）查 @@unique。
   * 返回完整行（含 enabled）；引用非法/不存在 → null（调用方据此 400/404）。
   */
  async findCatalogByRef(ref: string): Promise<{
    id: string;
    providerID: string;
    modelID: string;
    name: string;
    enabled: boolean;
  } | null> {
    if (!ref || typeof ref !== 'string') {
      return null;
    }
    const { providerID, modelID } = this.splitModelId(ref);
    return this.prisma.model.findUnique({
      where: tenantUniqueWhere('Model', { providerID, modelID }),
      select: {
        id: true,
        providerID: true,
        modelID: true,
        name: true,
        enabled: true,
      },
    });
  }

  /**
   * worker 上报 id 拆解（C1 learnings 约定）：含 `/` 按首个 `/` 拆 providerID/modelID；
   * 不含 `/`（如 deepseek-v4-pro 旧自由字符串）providerID 归为 opencode 默认 provider——
   * D5 后 seed 模型均携带前缀，该分支保留为存量/外部上报兼容路径。
   */
  private splitModelId(raw: string): { providerID: string; modelID: string } {
    const slash = raw.indexOf('/');
    return {
      providerID: slash > 0 ? raw.slice(0, slash) : 'opencode',
      modelID: slash > 0 ? raw.slice(slash + 1) : raw,
    };
  }

  /**
   * 从 models.dev 同步**逐模型**能力（2026-11-18）。
   *
   * 为什么是 models.dev：opencode 文档明确「模型能力来自 models.dev」，且对不在目录里的
   * 模型只做**假设**（原话 "These are fallback assumptions, not detected capabilities"）。
   * 上游 `/models` 不提供能力——实测 commandcode 对每个模型返回完全相同的字段
   * （id/name/context_length/supported_endpoints），看不出 vision。
   *
   * **能力必须逐模型取**：同 provider 内差异巨大。commandcode 93 个模型里 73 个支持 image、
   * 20 个不支持（`deepseek-v4.1-flash` 支持，而 `deepseek-v4-pro` / `deepseek-v4-flash` /
   * `Qwen/Qwen3.7-Max` 不支持）。任何"provider 级拉平"都会把不支持的说成支持。
   *
   * 语义：
   * - 只写 models.dev 明确给出能力的行；库里已有 capabilities 的默认**不覆盖**
   *   （管理员显式配置优先），`overwrite: true` 才覆盖；
   * - 目录里没有的模型**保持原样**（不猜、不清空）；
   * - 目录拉取失败 → `catalogFetched: false`，一行都不写（能力同步是增强，
   *   不能因外部服务不可用而影响平台功能）。
   */
  async syncCapabilitiesFromModelsDev(options?: {
    /** 仅同步这些 provider（缺省 = 库内全部）。 */
    providerIDs?: string[];
    /** 覆盖管理员已显式配置的 capabilities（默认 false：只补空缺）。 */
    overwrite?: boolean;
  }): Promise<{
    catalogFetched: boolean;
    providers: number;
    matched: number;
    updated: number;
    skippedCustom: number;
    missing: number;
  }> {
    const empty = {
      catalogFetched: false,
      providers: 0,
      matched: 0,
      updated: 0,
      skippedCustom: 0,
      missing: 0,
    };
    const catalog = await fetchModelsDevCatalog();
    if (!catalog) {
      this.logger.warn(
        'models.dev 目录拉取失败（网络/超时），本次跳过模型能力同步',
      );
      return empty;
    }

    const where =
      options?.providerIDs && options.providerIDs.length > 0
        ? { providerID: { in: options.providerIDs } }
        : {};
    const rows = (await this.prisma.model.findMany({
      where: where as never,
      select: {
        id: true,
        providerID: true,
        modelID: true,
        baseUrl: true,
        capabilities: true,
        capabilitiesSource: true,
      },
    } as never)) as unknown as {
      id: string;
      providerID: string;
      modelID: string;
      baseUrl: string | null;
      capabilities: unknown;
      capabilitiesSource: string | null;
    }[];

    // provider → baseUrl（同行一致，取首个非空值即可）
    const baseUrlByProvider = new Map<string, string | null>();
    for (const row of rows) {
      const current = baseUrlByProvider.get(row.providerID);
      if (current === undefined || (current === null && row.baseUrl)) {
        baseUrlByProvider.set(row.providerID, row.baseUrl ?? null);
      }
    }

    const summary = { ...empty, catalogFetched: true };
    const perProvider = new Map<string, Map<string, SyncedModelCapabilities>>();
    for (const [providerID, baseUrl] of baseUrlByProvider) {
      const caps = extractProviderCapabilities(catalog, providerID, baseUrl);
      if (caps.size > 0) perProvider.set(providerID, caps);
    }
    summary.providers = perProvider.size;

    for (const row of rows) {
      const caps = perProvider.get(row.providerID)?.get(row.modelID);
      if (!caps) {
        summary.missing += 1;
        continue;
      }
      summary.matched += 1;
      /**
       * 覆盖判定（2026-11-18 修订）：按**来源**而不是「有没有值」。
       *
       * - `manual`（管理员显式设置）→ 默认不动，`overwrite` 才覆盖；
       * - `modelsdev`（上次自动同步写的）→ **每次刷新**（models.dev 会更新能力，
       *   旧值可能已过时；更关键的是能自动纠正一次错误写入）；
       * - `null`（历史数据/自动入库未填）→ 视为可刷新。
       *
       * 教训：早先按「有没有值」判断，导致 provider 级模板一次错误写入后永久沉淀
       * （20 个不支持图片的模型被标成支持，默认同步全跳过，只能人工 overwrite 纠正）。
       */
      const fromManual = row.capabilitiesSource === 'manual';
      if (fromManual && options?.overwrite !== true) {
        summary.skippedCustom += 1;
        continue;
      }
      await this.prisma.model.update({
        where: { id: row.id },
        data: {
          capabilities: caps as unknown as Prisma.InputJsonValue,
          capabilitiesSource: 'modelsdev',
        },
      });
      summary.updated += 1;
    }

    this.logger.log(
      `models.dev 能力同步：provider ${summary.providers} 个、命中 ${summary.matched} 个模型、` +
        `写入 ${summary.updated} 个（跳过已自定义 ${summary.skippedCustom}、目录未收录 ${summary.missing}）`,
    );
    return summary;
  }

  /**
   * 目录 upsert（worker 注册快照路径专用）：按 (providerID, modelID) 唯一键查，
   * 存在复用（不碰 enabled）；否则新建。
   * models-sync 可见性权威：快照上报 ≠ live 确认——新建的 opencode/* 行
   * `enabled:false`（候选登记，不进 available-models/dropdown），可见性唯一由
   * syncLiveModels 经 upsertAndEnableCatalogModel 授予；非 opencode 行保持
   * `enabled` 缺省（local/custom/凭据模型的既有语义不动）。
   */
  private async upsertCatalogModel(
    providerID: string,
    modelID: string,
  ): Promise<string> {
    const existing = await this.prisma.model.findUnique({
      where: tenantUniqueWhere('Model', { providerID, modelID }),
      select: { id: true },
    });
    if (existing) {
      return existing.id;
    }
    const row = await this.prisma.model.create({
      data: {
        id: await this.idGen.nextId(MODEL_ID_PREFIX),
        providerID,
        modelID,
        name: modelID,
        ...(providerID === 'opencode' ? { enabled: false } : {}),
      },
    });
    return row.id;
  }

  private normalizeProviderType(raw?: string): string {
    const v = (raw ?? 'cloud').trim().toLowerCase();
    if ((MODEL_PROVIDER_TYPES as readonly string[]).includes(v)) return v;
    throw new BadRequestException({
      code: 'MODEL_PROVIDER_TYPE_INVALID',
      message: `providerType 非法: ${raw}`,
    });
  }

  private normalizeBaseUrl(
    raw: string | undefined,
    providerType: string,
  ): string | null {
    const trimmed = raw?.trim() ?? '';
    if (providerType === 'local' || providerType === 'custom') {
      if (!trimmed)
        throw new BadRequestException({
          code: MODEL_ERRORS.MODEL_BASEURL_REQUIRED,
          message: `providerType=${providerType} 时 baseUrl 必填`,
        });
      if (!/^https?:\/\/.+/.test(trimmed))
        throw new BadRequestException({
          code: MODEL_ERRORS.MODEL_BASEURL_REQUIRED,
          message: 'baseUrl 需为 http(s) URL',
        });
      return trimmed;
    }
    return trimmed ? trimmed : null;
  }

  private async assertBaseUrlConsistent(
    providerID: string,
    baseUrl: string | null,
    excludeId?: string,
  ): Promise<void> {
    if (!baseUrl) return;
    const rows = await this.prisma.model.findMany({
      where: { providerID, id: excludeId ? { not: excludeId } : undefined },
      select: { baseUrl: true },
    });
    for (const r of rows) {
      const existing = (r as { baseUrl?: string | null }).baseUrl ?? null;
      if (existing && existing !== baseUrl) {
        throw new ConflictException({
          code: MODEL_ERRORS.MODEL_BASEURL_CONFLICT,
          message: `provider ${providerID} 已有不同 baseUrl=${existing}，同一 provider 的 baseUrl 需一致`,
        });
      }
    }
  }

  /** providerID+modelID 唯一冲突校验（PATCH 排除自身）：已存在 → 409 MODEL_EXISTS。 */
  private async assertProviderModelAvailable(
    providerID: string,
    modelID: string,
    excludeId?: string,
  ): Promise<void> {
    const hit = await this.prisma.model.findUnique({
      where: tenantUniqueWhere('Model', { providerID, modelID }),
      select: { id: true },
    });
    if (hit && hit.id !== excludeId) {
      throw new ConflictException({
        code: MODEL_ERRORS.MODEL_EXISTS,
        message: `模型 ${providerID}/${modelID} 已存在`,
      });
    }
  }

  // ==================================================================
  // C4 凭据端点（既有实现）
  // ==================================================================

  /**
   * POST /models/:id/credentials：加密存储 provider token。
   * - model 不存在 → 404 MODEL_NOT_FOUND；
   * - body.providerID 可选：缺省取 model.providerID；显式提供时须与 model 一致
   *   （校验一致策略，冲突 → 400 MODEL_PROVIDER_MISMATCH，避免 GET 按 model.providerID 查不到）；
   * - 同 providerID 重复 POST → 覆盖更新（credentialRef/fingerprint 替换 + 清除 revokedAt）。
   * - C5/C6：保存成功后触发 worker 凭据 + provider 配置全量下发（targetWorkerIds
   *   非空定向 / 空全量）；下发失败不阻断保存（凭据已加密落库，worker
   *   注册/重注册回放可兜底）。
   * 返回脱敏视图（无明文 token）。
   */
  async setCredential(
    modelId: string,
    token?: string,
    providerID?: string,
    targetWorkerIds?: string[],
  ): Promise<ModelCredentialView> {
    const modelProviderID = await this.resolveProviderID(modelId);
    if (providerID && providerID.trim().length > 0) {
      if (providerID.trim() !== modelProviderID) {
        throw new BadRequestException({
          code: MODEL_ERRORS.MODEL_PROVIDER_MISMATCH,
          message: `body.providerID=${providerID} 与该模型 providerID=${modelProviderID} 不一致（凭据按 provider 粒度存储）`,
        });
      }
    }
    await this.assertCanManageProvider(modelProviderID);
    const providerType = await this.resolveProviderType(modelProviderID);
    return this.saveCredentialForProvider(
      modelProviderID,
      token,
      providerType,
      targetWorkerIds,
      `model=${modelId} provider=${modelProviderID}`,
    );
  }

  /**
   * GET /models/integrations：opencode **集成注册表 = 可配置 provider 全集** +
   * vteam 状态合并（Provider 管理页「可配 provider」的第二数据源）。
   *
   * 为什么必须有它（用户反馈的根因）：`GET /models/providers` 聚合的是 models 表 +
   * worker 上报的模型 ⇒ **没有模型行的内置集成（`opencode-go` 等）永远不出现**，
   * 管理页就配不了它们的 apikey。本端点改从被驱动端的集成注册表取全集（实测 239 项）。
   *
   * - 取列表：在线 worker 逐个问 `workerClient.listIntegrations`（执行端点
   *   `GET /integrations`），首个非空即用；全空/全失败 → `degraded:true + items:[]`
   *   （列表类端点不阻断页面，对齐 listModels/listAgents 的降级口径）。
   * - 状态合并：`inCatalog` = 目录有该 provider 的 **enabled** 模型行（与 listProviders 的列表口径严格一致）。候选登记（enabled=false）的 provider 不算入目录——否则它既被新增下拉排除（前端按 `!inCatalog` 过滤）、又不出现在列表（listProviders 只取 enabled），两头都够不着；
   *   `credential` = 凭据库该 provider 记录（revokedAt 非空 = revoked）。
   * - 输出按 id 字典序升序（前端 dedupe 后直接渲染，顺序稳定）。
   */
  async listOpencodeIntegrations(): Promise<OpencodeIntegrationsResult> {
    const onlineWorkers = await this.prisma.worker.findMany({
      where: { status: { not: WORKER_STATUS.OFFLINE } },
      select: { id: true, capabilities: true },
    });
    let raw: { id: string; name: string; apiKey: boolean }[] = [];
    for (const w of onlineWorkers) {
      raw = await this.workerClient.listIntegrations(
        w as unknown as { id: string; capabilities: unknown },
      );
      if (raw.length > 0) {
        break;
      }
    }
    if (raw.length === 0) {
      this.logger.warn(
        `集成注册表取列表失败或为空（在线 worker=${onlineWorkers.length}），degraded 返回空 items`,
      );
      return { degraded: true, items: [] };
    }
    const [catalogRows, credentialRows] = await Promise.all([
      this.prisma.model.findMany({
        where: { enabled: true },
        select: { providerID: true },
        distinct: ['providerID'],
      }),
      this.prisma.modelCredential.findMany({
        select: { providerID: true, revokedAt: true },
      }),
    ]);
    const catalogProviders = new Set(catalogRows.map((r) => r.providerID));
    const credByProvider = new Map(
      credentialRows.map((r) => [r.providerID, r.revokedAt]),
    );
    const items: OpencodeIntegrationItem[] = raw.map((item) => {
      const revokedAt = credByProvider.get(item.id) ?? null;
      return {
        id: item.id,
        name: item.name,
        apiKey: Boolean(item.apiKey),
        inCatalog: catalogProviders.has(item.id),
        credential: credByProvider.has(item.id)
          ? revokedAt
            ? 'revoked'
            : 'configured'
          : 'none',
      };
    });
    items.sort((a, b) => a.id.localeCompare(b.id));
    return { degraded: false, items };
  }

  /**
   * POST /models/providers/:providerID/credentials：按 provider 保存凭据
   * （**注册表级** provider 的唯一入口，与吊销侧 `revokeCredentialByProvider` 对称）。
   *
   * 为什么必须有它：model 粒度的 `setCredential` 要求 model 行存在，而 `opencode-go`
   * 这类内置集成**没有模型行** ⇒ 永远配不上 apikey（管理页「找不到 provider」）。
   * 这里只按 `ModelCredential.providerID` 唯一键落库：
   * - 存在性三查：目录有该 provider 模型行 ∪ 已有该 provider 凭据 ∪ 在 opencode
   *   集成注册表里；注册表本身取不到（degraded）→ **放行**——注册表是发现清单不是
   *   权限源，宁可存下也别把管理员挡在外面（存错的 provider 无模型行，不会误配到会话）；
   *   三查皆无 → 404 PROVIDER_NOT_FOUND。
   * - `body.providerID`（可选）与路径不一致 → 400 MODEL_PROVIDER_MISMATCH。
   * - 落库后的加密/下发/可见性回补/重收敛与 model 粒度**完全同路径**（共用
   *   `saveCredentialForProvider`）；worker 侧凭据同步（integration-credential-sync）
   *   会把它写进被驱动端凭据库，随后 `POST /models/sync` 把该 provider 的 live
   *   模型带进目录（前端延迟触发）。
   */
  async setCredentialByProvider(
    providerID: string,
    token?: string,
    providerIDFromBody?: string,
    targetWorkerIds?: string[],
  ): Promise<ModelCredentialView> {
    const pid = providerID.trim();
    if (pid.length === 0) {
      throw new NotFoundException({
        code: MODEL_ERRORS.PROVIDER_NOT_FOUND,
        message: 'providerID 必填',
      });
    }
    if (
      providerIDFromBody &&
      providerIDFromBody.trim().length > 0 &&
      providerIDFromBody.trim() !== pid
    ) {
      throw new BadRequestException({
        code: MODEL_ERRORS.MODEL_PROVIDER_MISMATCH,
        message: `body.providerID=${providerIDFromBody} 与路径 providerID=${pid} 不一致（凭据按 provider 粒度存储）`,
      });
    }
    if (!(await this.providerIsKnown(pid))) {
      this.logger.warn(
        `provider 凭据保存被拒：${pid} 既无模型行、也无既有凭据、更不在 opencode 集成注册表`,
      );
      throw new NotFoundException({
        code: MODEL_ERRORS.PROVIDER_NOT_FOUND,
        message: `provider ${pid} 不存在（不在模型目录，也不是 opencode 可配置集成）`,
      });
    }
    // 普通成员可为自己的个人 provider 配凭据；首次为无归属 provider 配凭据时认领为个人
    await this.assertCanManageProvider(pid, { allowClaim: true });
    const providerType = await this.resolveProviderType(pid);
    return this.saveCredentialForProvider(
      pid,
      token,
      providerType,
      targetWorkerIds,
      `provider=${pid}`,
    );
  }

  /** provider 可配性：目录有行 ∪ 已有凭据 ∪ 注册表有此集成（注册表 degraded → 放行）。 */
  private async providerIsKnown(providerID: string): Promise<boolean> {
    const catalogRows = (await this.prisma.model.findMany({
      where: { providerID },
      select: { id: true },
      take: 1,
    } as never)) as unknown[] | undefined;
    if (Array.isArray(catalogRows) && catalogRows.length > 0) {
      return true;
    }
    const existing = await this.prisma.modelCredential.findUnique({
      where: tenantUniqueWhere('ModelCredential', { providerID }),
    });
    if (existing) {
      return true;
    }
    const registry = await this.listOpencodeIntegrations();
    if (registry.degraded) {
      return true;
    }
    return registry.items.some((item) => item.id === providerID);
  }

  /** provider 的 providerType（目录首行为准；无模型行 → 'cloud'，即注册表级 provider 缺省）。 */
  private async resolveProviderType(
    providerID: string,
  ): Promise<ModelProviderType> {
    const modelRows = (await this.prisma.model.findMany({
      where: { providerID },
      select: { providerType: true },
      take: 1,
    } as never)) as unknown[] | undefined;
    return (((modelRows ?? [])[0] as { providerType?: string } | undefined)
      ?.providerType ?? 'cloud') as ModelProviderType;
  }

  /**
   * 凭据保存核心（model 粒度与 provider 粒度**共用**）：加密 → 按 providerID upsert
   * （同 provider 重复 POST 覆盖更新，幂等）→ C5/C6 全量下发 → 可见性回补 → 重收敛。
   * - `ctxLabel` 只进日志：model 粒度 `model=x provider=y`，provider 粒度 `provider=y`。
   * - `providerType` 决定空 token 语义：local/custom = 本地无鉴权允许空（local-noop
   *   占位仍落库，凭据状态为「已配置」）；其余 → 400 MODEL_TOKEN_REQUIRED。
   * - 返回脱敏视图（无明文 token）。
   */
  private async saveCredentialForProvider(
    providerID: string,
    token: string | undefined,
    providerType: string,
    targetWorkerIds: string[] | undefined,
    ctxLabel: string,
  ): Promise<ModelCredentialView> {
    const isLocal = providerType === 'local' || providerType === 'custom';
    const trimmedToken = token?.trim() ?? '';
    if (!trimmedToken) {
      if (isLocal) {
        this.logger.log(
          `模型凭据本地无鉴权（空 token 视为已配置）：${ctxLabel} providerType=${providerType}`,
        );
        const placeholder = 'local-noop';
        const credentialRef = this.crypto.encrypt(placeholder);
        const fingerprint = this.crypto.fingerprint(placeholder);
        const existingLocal = await this.prisma.modelCredential.findUnique({
          where: tenantUniqueWhere('ModelCredential', { providerID }),
        });
        let row: ModelCredential;
        if (existingLocal) {
          row = await this.prisma.modelCredential.update({
            where: tenantUniqueWhere('ModelCredential', { providerID }),
            data: { credentialRef, fingerprint, revokedAt: null },
          });
        } else {
          row = await this.prisma.modelCredential.create({
            data: {
              id: await this.idGen.nextId(MODEL_CREDENTIAL_ID_PREFIX),
              providerID,
              credentialRef,
              fingerprint,
            },
          });
        }
        // 显式重新添加（保存凭据）：清除删除意图，resync 才允许复活该 provider。
        await this.prisma.providerTombstone.deleteMany({
          where: { providerID },
        });
        await this.dispatchCredentialState(targetWorkerIds);
        await this.enableProviderModelsAfterCredential(
          providerID,
          targetWorkerIds,
        );
        await this.resyncAfterCredentialChange();
        return this.toView(row);
      }
      throw new BadRequestException({
        code: 'MODEL_TOKEN_REQUIRED',
        message: 'token 必填（cloud 模型需配置凭据）',
      });
    }
    const credentialRef = this.crypto.encrypt(trimmedToken);
    const fingerprint = this.crypto.fingerprint(trimmedToken);

    const existing = await this.prisma.modelCredential.findUnique({
      where: tenantUniqueWhere('ModelCredential', { providerID }),
    });

    let row: ModelCredential;
    if (existing) {
      row = await this.prisma.modelCredential.update({
        where: tenantUniqueWhere('ModelCredential', { providerID }),
        data: { credentialRef, fingerprint, revokedAt: null },
      });
      this.logger.log(
        `模型凭据覆盖更新：${ctxLabel} fingerprint=${fingerprint}`,
      );
    } else {
      row = await this.prisma.modelCredential.create({
        data: {
          id: await this.idGen.nextId(MODEL_CREDENTIAL_ID_PREFIX),
          providerID,
          credentialRef,
          fingerprint,
        },
      });
      this.logger.log(`模型凭据录入：${ctxLabel} fingerprint=${fingerprint}`);
    }
    // 显式重新添加（保存凭据）：清除删除意图，resync 才允许复活该 provider。
    await this.prisma.providerTombstone.deleteMany({ where: { providerID } });
    await this.dispatchCredentialState(targetWorkerIds);
    await this.enableProviderModelsAfterCredential(providerID, targetWorkerIds);
    await this.resyncAfterCredentialChange();
    return this.toView(row);
  }

  /**
   * C6：baseUrl provider 的 opencode 配置全量状态（providerID → baseUrl + models）。
   * 覆盖 local/custom 及带自定义 baseUrl 的 cloud provider——opencode 对 custom
   * 端点只认 opencode.json 的 options.baseURL，不带配置则 provider 在 worker 侧
   * 永远不可达（auth.json 只有 key 不建 provider）。
   * - 同 provider 多个不一致 baseUrl → 保留首个并 warn（create/update 已按
   *   MODEL_BASEURL_CONFLICT 拦截，此处为存量脏数据防御）；
   * - 无模型行的 provider 不产出条目（opencode provider 无 models map 是死配置）；
   * - 不按 enabled 过滤：opencode.json 只是引擎级注册，可用性由 server
   *   availability/目录 enabled 门控，避免启停模型还要重新下发配置。
   */
  /**
   * 归一 provider 级固定请求头：只接受「字符串键 → 字符串值」的对象，其余一律视为未配置。
   *
   * 安全边界：这里**不做**任何密钥校验（密钥应走凭据通道），但会丢弃非字符串值，
   * 避免把 JSON 里的数组/对象原样写进 opencode 配置导致 serve 启动报错。
   */
  private normalizeProviderHeaders(
    raw: unknown,
  ): Record<string, string> | undefined {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return undefined;
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const name = key.trim();
      if (name === '' || typeof value !== 'string') continue;
      out[name] = value;
    }
    return Object.keys(out).length === 0 ? undefined : out;
  }

  async getLocalProviderConfigs(): Promise<
    Record<string, ModelProviderConfigEntry>
  > {
    const rows = (await this.prisma.model.findMany({
      where: { baseUrl: { not: null } },
      select: {
        providerID: true,
        modelID: true,
        name: true,
        baseUrl: true,
        capabilities: true,
        headers: true,
      },
    } as never)) as unknown as {
      providerID: string;
      modelID: string;
      name: string;
      baseUrl: string | null;
      capabilities: unknown;
      headers: unknown;
    }[];
    const map: Record<string, ModelProviderConfigEntry> = {};
    for (const row of rows) {
      const url = row.baseUrl?.trim();
      if (!row.providerID || !url) {
        continue;
      }
      let entry = map[row.providerID];
      if (!entry) {
        // provider 级固定请求头（全部行同值——updateProvider 原子重写，取首行即可）
        const headers = this.normalizeProviderHeaders(row.headers);
        entry = {
          baseUrl: url,
          ...(headers === undefined ? {} : { headers }),
          models: {},
        };
        map[row.providerID] = entry;
      } else if (entry.baseUrl !== url) {
        this.logger.warn(
          `模型 baseUrl 冲突（保留首个 ${entry.baseUrl}，忽略 ${url}）: provider=${row.providerID}`,
        );
      }
      if (!entry.models[row.modelID]) {
        entry.models[row.modelID] = this.toProviderModelEntry(row);
      }
    }
    return Object.fromEntries(
      Object.entries(map).filter(([, e]) => Object.keys(e.models).length > 0),
    );
  }

  /**
   * C8：DB 行 → 下发条目的单模型项（只带实际生效的键）。
   * capabilities 为历史遗留的任意 JSON——只挑白名单内的合法字段，
   * 非法/未知键静默丢弃（worker 侧还会再兜一层归一化）。
   */
  private toProviderModelEntry(row: {
    modelID: string;
    name: string;
    capabilities: unknown;
  }): ProviderModelEntry {
    const entry: ProviderModelEntry = {};
    const displayName = row.name?.trim();
    if (displayName && displayName !== row.modelID) {
      entry.name = displayName;
    }
    const caps = this.readModelCapabilities(row.capabilities);
    return caps ? { ...entry, capabilities: caps } : entry;
  }

  /**
   * C8：从 Model.capabilities Json 提取受支持的能力字段（白名单过滤）。
   * 全部字段均非法/缺失 → 返回 undefined（调用方据此省略 capabilities 键）。
   */
  private readModelCapabilities(raw: unknown): ModelCapabilities | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const src = raw as Record<string, unknown>;
    const caps: ModelCapabilities = {};
    const limit = src.limit as
      { context?: unknown; output?: unknown } | undefined;
    const context = Number(limit?.context);
    const output = Number(limit?.output);
    if (
      limit &&
      Number.isFinite(context) &&
      context > 0 &&
      Number.isFinite(output) &&
      output > 0
    ) {
      caps.limit = { context, output };
    }
    for (const key of [
      'reasoning',
      'toolCall',
      'temperature',
      'attachment',
    ] as const) {
      if (typeof src[key] === 'boolean') {
        caps[key] = src[key] as boolean;
      }
    }
    const modalities = src.modalities as
      { input?: unknown; output?: unknown } | undefined;
    if (modalities && typeof modalities === 'object') {
      const picked: { input?: ModelModality[]; output?: ModelModality[] } = {};
      for (const dir of ['input', 'output'] as const) {
        const list = modalities[dir];
        if (!Array.isArray(list)) continue;
        const valid = list.filter(
          (m): m is ModelModality =>
            typeof m === 'string' &&
            (MODEL_MODALITIES as readonly string[]).includes(m),
        );
        if (valid.length > 0) picked[dir] = valid;
      }
      if (picked.input || picked.output) caps.modalities = picked;
    }
    const options = src.options;
    if (
      options &&
      typeof options === 'object' &&
      !Array.isArray(options) &&
      Object.keys(options).length > 0
    ) {
      caps.options = options as Record<string, unknown>;
    }
    return Object.keys(caps).length > 0 ? caps : undefined;
  }

  /**
   * C5/C6：凭据 + provider 配置的全量状态下发（唯一触发面）。
   * - 凭据：全部未吊销 credentialRef 解密为 providerKeys（**全量**而非单条——
   *   worker 按负载整体重写 auth.json，单条下发会抹掉其他 provider 的 key）；
   * - 配置：getLocalProviderConfigs() 全量 providerConfigs（undefined 仅在
   *   查询失败时省略 = 不触碰配置）。
   * token 只经下行命令明文传输，本方法不落日志；失败只 warn 不阻断
   * （凭据已落库，worker 注册回放兜底收敛）。
   */
  private async dispatchCredentialState(
    targetWorkerIds?: string[],
  ): Promise<void> {
    try {
      // 一次查全量行（未吊销 + 已吊销）：未吊销 → providerKeys（全量状态）；
      // 已吊销 → revokedProviderIDs（v2：worker 据此删 serve credential store 对应行，
      // 否则 vteam 侧删了 key、serve 还拿旧 key 继续跑）。
      const rows = await this.prisma.modelCredential.findMany({
        select: { providerID: true, credentialRef: true, revokedAt: true },
      });
      const active = rows.filter((row) => !row.revokedAt);
      const revokedProviderIDs = rows
        .filter((row) => !!row.revokedAt)
        .map((row) => row.providerID);
      const providerKeys = active.map((row) => ({
        providerID: row.providerID,
        key: this.crypto.decrypt(row.credentialRef),
      }));
      let providerConfigs: Record<string, ModelProviderConfigEntry> | undefined;
      try {
        providerConfigs = await this.getLocalProviderConfigs();
      } catch (err) {
        this.logger.warn(
          `模型 provider 配置查询失败（下发降级为仅凭据）: ${(err as Error).message}`,
        );
      }
      await this.workers.dispatchModelCredentials(
        providerKeys,
        targetWorkerIds,
        providerConfigs,
        revokedProviderIDs,
      );
    } catch (err) {
      this.logger.warn(
        `模型凭据全量下发失败（worker 注册回放兜底）: ${(err as Error).message}`,
      );
    }
  }

  /**
   * 根因诊断（opencode-go 凭据未吊销但 36 行 enabled=false 且零 availability 行）：
   * 剪枝先于凭据保存执行——syncLiveModels 的 live 集来自 worker executableModels /
   * worker 执行端点的模型目录（仅含 live 可执行模型，不含凭据付费模型），剪枝把不在 live 集中的
   * opencode-go 行置 enabled=false 并删其 availability；configuredSet 守卫只保护
   * 剪枝时刻已配凭据的 enabled 行。凭据保存后的 resync 仍以同一 live 集为准，
   * 从不把凭据模型加回 live 集；已禁用的行既不在 orphans 查询（where enabled:true）
   * 中，也无 availability 行被重建；注册路径复用既有行时亦不碰 enabled——
   * 双重过滤致 available-models 归零。修复：凭据保存成功后显式回 enable 该
   * provider 全量目录行，并为在线 worker 补齐 availability 行（与
   * syncFromWorkerCapabilities upsert 同形）；失败只 warn 不阻断保存。
   */
  private async enableProviderModelsAfterCredential(
    providerID: string,
    targetWorkerIds?: string[],
  ): Promise<void> {
    try {
      await this.prisma.model.updateMany({
        where: { providerID, enabled: false },
        data: { enabled: true },
      });
      let workerIds = (targetWorkerIds ?? []).filter(
        (id) => typeof id === 'string' && id.length > 0,
      );
      if (workerIds.length === 0) {
        const online = await this.prisma.worker.findMany({
          where: { status: { not: WORKER_STATUS.OFFLINE } },
          select: { id: true },
        });
        workerIds = online.map((w) => w.id);
      }
      if (workerIds.length === 0) {
        return;
      }
      const rows = await this.prisma.model.findMany({
        where: { providerID },
        select: { id: true },
      });
      for (const r of rows as { id: string }[]) {
        for (const workerId of workerIds) {
          await this.prisma.workerModelAvailability.upsert({
            where: { workerId_modelId: { workerId, modelId: r.id } },
            create: { workerId, modelId: r.id },
            update: {},
          });
        }
      }
    } catch (err) {
      this.logger.warn(
        `凭据模型可见性回补失败（凭据已落库，手动 POST /models/sync 可补）: provider=${providerID} ${(err as Error).message}`,
      );
    }
  }

  /**
   * GET /models/:id/credentials：凭据状态查询。
   * 只返回 {configured, fingerprint, revokedAt}——明文零接触，绝不返回 credentialRef/token。
   */
  async getCredential(modelId: string): Promise<ModelCredentialView> {
    const providerID = await this.resolveProviderID(modelId);
    const row = await this.prisma.modelCredential.findUnique({
      where: tenantUniqueWhere('ModelCredential', { providerID }),
    });
    if (!row) {
      return {
        id: '',
        providerID,
        configured: false,
        fingerprint: null,
        revokedAt: null,
        createdAt: null,
      };
    }
    return this.toView(row);
  }

  /**
   * DELETE /models/:id/credentials：软撤销（revokedAt 标记，保留审计轨迹）。
   * - 凭据不存在 → 404 MODEL_CREDENTIAL_NOT_FOUND。
   */
  async revokeCredential(modelId: string): Promise<ModelCredentialView> {
    const providerID = await this.resolveProviderID(modelId);
    await this.assertCanManageProvider(providerID);
    const existing = await this.prisma.modelCredential.findUnique({
      where: tenantUniqueWhere('ModelCredential', { providerID }),
    });
    if (!existing) {
      throw new NotFoundException({
        code: MODEL_ERRORS.MODEL_CREDENTIAL_NOT_FOUND,
        message: `模型 ${modelId}（provider=${providerID}）尚未配置凭据`,
      });
    }
    const row = await this.prisma.modelCredential.update({
      where: tenantUniqueWhere('ModelCredential', { providerID }),
      data: { revokedAt: new Date() },
    });
    this.logger.log(
      `模型凭据吊销：model=${modelId} provider=${providerID} fingerprint=${row.fingerprint}`,
    );
    // C6：吊销后即刻全量下发（worker 移除 auth.json 条目；配置段按目录现状重算）
    await this.dispatchCredentialState();
    await this.resyncAfterCredentialChange();
    return this.toView(row);
  }

  /**
   * DELETE /models/providers/:providerID/credentials：按 provider 粒度软撤销。
   * - 直接以 providerID 查 ModelCredential，**不依赖 model 行存在**（修复
   *   worker-only provider 目录无该 provider 模型时无法删凭据的问题）；
   * - 凭据不存在 → 404 MODEL_CREDENTIAL_NOT_FOUND。
   */
  async revokeCredentialByProvider(
    providerID: string,
  ): Promise<ModelCredentialView> {
    await this.assertCanManageProvider(providerID);
    const existing = await this.prisma.modelCredential.findUnique({
      where: tenantUniqueWhere('ModelCredential', { providerID }),
    });
    if (!existing) {
      throw new NotFoundException({
        code: MODEL_ERRORS.MODEL_CREDENTIAL_NOT_FOUND,
        message: `provider ${providerID} 尚未配置凭据`,
      });
    }
    const row = await this.prisma.modelCredential.update({
      where: tenantUniqueWhere('ModelCredential', { providerID }),
      data: { revokedAt: new Date() },
    });
    this.logger.log(
      `模型凭据吊销（provider 粒度）：provider=${providerID} fingerprint=${row.fingerprint}`,
    );
    // C6：同 revokeCredential——吊销后即刻全量下发收敛 worker 侧
    await this.dispatchCredentialState();
    await this.resyncAfterCredentialChange();
    return this.toView(row);
  }

  /**
   * 凭据变更后可见性重收敛（models-credential）：configuredSet 变化会改变孤儿禁用
   * 判定——未配前被禁用的凭据模型需回 enable，已吊销 provider 的模型需剪枝；两者都只
   * 有 syncLiveModels 能做（快照路径永不授可见性），故此处 best-effort 触发一次。
   * 失败只 warn 不抛错：凭据已落库生效，手动 POST /models/sync 可补收敛。
   */
  private async resyncAfterCredentialChange(): Promise<void> {
    try {
      await this.syncLiveModels();
    } catch (err) {
      this.logger.warn(
        `凭据变更后可见性重收敛失败（不阻断，手动 POST /models/sync 可补）: ${(err as Error).message}`,
      );
    }
  }

  /** 由 model id 解析 providerID；model 不存在 → 404 MODEL_NOT_FOUND。 */
  private async resolveProviderID(modelId: string): Promise<string> {
    const model = await this.prisma.model.findUnique({
      where: { id: modelId },
      select: { providerID: true },
    });
    if (!model) {
      throw new NotFoundException({
        code: MODEL_ERRORS.MODEL_NOT_FOUND,
        message: `模型 ${modelId} 不存在`,
      });
    }
    return model.providerID;
  }

  /** 行 → 脱敏视图（无 credentialRef）。 */
  private toView(row: ModelCredential): ModelCredentialView {
    return {
      id: row.id,
      providerID: row.providerID,
      configured: row.revokedAt === null,
      fingerprint: row.fingerprint,
      revokedAt: row.revokedAt,
      createdAt: row.createdAt,
    };
  }

  /** 404：MODEL_NOT_FOUND。 */
  private throwNotFound(id: string): never {
    throw new NotFoundException({
      code: MODEL_ERRORS.MODEL_NOT_FOUND,
      message: `模型 ${id} 不存在`,
    });
  }

  private normalizePageSize(pageSize?: number): number {
    return normalizePageSize(pageSize);
  }
}
