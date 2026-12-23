import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CredentialCryptoService } from '../common/credential-crypto.service';
import { IdGeneratorService } from '../common/id-generator';
import { resyncIdPrefix } from '../common/id-resync';
import {
  getTenantContext,
  runWithTenant,
  type TenantContext,
} from '../common/tenant/tenant-context';
import { TENANT_WORKSPACE_ID } from '../common/tenant/tenant.constants';
import { PrismaService } from '../prisma/prisma.service';
import { isPlatformAdminByUserId } from '../users/admin-permission';
import { WORKSPACE_ROLE } from '../workspaces/workspaces.constants';
import { normalizePage, normalizePageSize } from '../common/pagination';
import {
  CREDENTIAL_ATTRIBUTES_MAX_BYTES,
  CREDENTIAL_TYPES,
  CREDENTIAL_VIEW_POLICIES,
  MCP_CREDENTIAL_ERRORS,
  MCP_CREDENTIAL_ID_PREFIX,
  MCP_CREDENTIAL_SCOPES,
  MCP_CREDENTIAL_VALUE_ID_PREFIX,
  type CredentialType,
  type CredentialViewPolicy,
  type McpCredentialScope,
} from './mcp-credentials.constants';
import { CreateMcpCredentialDto } from './dto/create-mcp-credential.dto';
import { SetMcpCredentialValueDto } from './dto/set-mcp-credential-value.dto';
import { UpdateMcpCredentialDto } from './dto/update-mcp-credential.dto';

/** JSON → 普通对象（非对象返回空）。 */
function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** JSON → 普通对象；空/非对象返回 null（attributes 用）。 */
function asRecordOrNull(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 只保留字符串值（header/environment 的传输形态）。 */
function stringEntries(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === 'string') out[key] = raw;
  }
  return out;
}

/** 模板变量 {{ var }} 正则（每次新建实例，避免 g 标志 lastIndex 状态共享）。 */
function templateVarRegex(): RegExp {
  return /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
}

/** 文本中出现的 {{ var }} 变量名（去重、保持出现顺序）。 */
function templateNamesInText(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(templateVarRegex())) {
    if (!names.includes(match[1])) names.push(match[1]);
  }
  return names;
}

/** 字符串表里出现的 {{ var }} 变量名（去重、保持出现顺序）。 */
function templateNames(source: Record<string, string>): string[] {
  const names: string[] = [];
  for (const value of Object.values(source)) {
    for (const name of templateNamesInText(value)) {
      if (!names.includes(name)) names.push(name);
    }
  }
  return names;
}

/** 凭证定义视图（不含任何值明文）。 */
export interface McpCredentialDefinitionView {
  id: string;
  name: string;
  type: string;
  description: string | null;
  attributes: Record<string, unknown> | null;
  viewPolicy: string;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  valueSummary: {
    personal: number;
    workspace: number;
    platform: number;
    /** 当前用户是否已配置个人值。 */
    hasMine: boolean;
  };
}

/** 凭证值视图（脱敏）。 */
export interface McpCredentialValueView {
  id: string;
  definitionId: string;
  scope: string;
  ownerId: string;
  fingerprint: string;
  expiresAt: Date | null;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
  /** 是否当前用户自己的值。 */
  mine: boolean;
}

/** 代理解析出的凭证值（明文只在调用栈内存里）。 */
export interface ResolvedMcpCredentialValue {
  definitionId: string;
  definitionName: string;
  valueId: string;
  scope: string;
  plaintext: string;
  updatedAt: Date;
}

/** Agent 侧调用者身份（platform-mcp 解析后传入）。 */
export interface CredentialAgentActor {
  workspaceId: string;
  /** 调用者映射到的平台用户（用于 personal 值归属 & 创建者匹配；可为空）。 */
  userId: string | null;
  /** 调用者席位 id（tmm_，记录 createdBy & 创建者匹配）。 */
  memberId: string;
  /** 调用者是否为当前团队主 Agent（Team.mainAgentMemberId === memberId）。 */
  isMainAgent: boolean;
}

/**
 * MCP 凭证服务：定义（名称/说明）+ 按主体存值（personal/workspace/platform）。
 *
 * - 定义本身不含值；模板变量绑定定义 id（mc_…）。
 * - 调用时按 personal → workspace → platform 解析值。
 * - 存在任意 personal 值时，调用者必须有本人的 personal，否则报错（不回落）。
 */
@Injectable()
export class McpCredentialsService implements OnModuleInit {
  private readonly logger = new Logger(McpCredentialsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly idGen: IdGeneratorService,
    private readonly crypto: CredentialCryptoService,
  ) {}

  async onModuleInit(): Promise<void> {
    await resyncIdPrefix(
      this.prisma.mcpCredentialDefinition,
      MCP_CREDENTIAL_ID_PREFIX,
      this.idGen,
    );
    await resyncIdPrefix(
      this.prisma.mcpCredentialValue,
      MCP_CREDENTIAL_VALUE_ID_PREFIX,
      this.idGen,
    );
  }

  // ------------------------------------------------------------------
  // 定义 CRUD
  // ------------------------------------------------------------------

  async findAll(filter?: {
    type?: string;
  }): Promise<McpCredentialDefinitionView[]> {
    const ctx = this.tenantContext();
    const type = this.normalizeTypeFilter(filter?.type);
    const definitions = await this.prisma.mcpCredentialDefinition.findMany({
      ...(type ? { where: { type } } : {}),
      orderBy: [{ name: 'asc' }],
    });
    if (definitions.length === 0) return [];
    const ids = definitions.map((d) => d.id);

    const counts = await this.prisma.mcpCredentialValue.groupBy({
      by: ['definitionId', 'scope'],
      where: { definitionId: { in: ids } },
      _count: { _all: true },
    });
    const mine = await this.prisma.mcpCredentialValue.findMany({
      where: {
        definitionId: { in: ids },
        scope: 'personal',
        ownerId: ctx.userId ?? '__anonymous__',
      },
      select: { definitionId: true },
    });
    const mineSet = new Set(mine.map((m) => m.definitionId));

    return definitions.map((d) => {
      const summary = {
        personal: 0,
        workspace: 0,
        platform: 0,
        hasMine: mineSet.has(d.id),
      };
      for (const c of counts) {
        if (c.definitionId !== d.id) continue;
        if (c.scope === 'personal') summary.personal = c._count._all;
        if (c.scope === 'workspace') summary.workspace = c._count._all;
        if (c.scope === 'platform') summary.platform = c._count._all;
      }
      return this.toDefinitionView(d, summary);
    });
  }

  async create(
    dto: CreateMcpCredentialDto,
    userId: string,
  ): Promise<McpCredentialDefinitionView> {
    const type = this.normalizeType(dto.type ?? 'mcp');
    const attributes = this.normalizeAttributes(dto.attributes);
    const viewPolicy = this.normalizeViewPolicy(dto.viewPolicy ?? 'main_agent');
    try {
      const row = await this.prisma.mcpCredentialDefinition.create({
        data: {
          id: await this.idGen.nextId(MCP_CREDENTIAL_ID_PREFIX),
          name: dto.name,
          type,
          description: dto.description ?? null,
          attributes: attributes as Prisma.InputJsonValue | undefined,
          viewPolicy,
          createdBy: userId,
        },
      });
      this.logger.log(`MCP 凭证定义创建：name=${row.name}`);
      return this.toDefinitionView(row, {
        personal: 0,
        workspace: 0,
        platform: 0,
        hasMine: false,
      });
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        throw new ConflictException({
          code: MCP_CREDENTIAL_ERRORS.DEFINITION_NAME_EXISTS,
          message: `MCP 凭证定义已存在：${dto.name}`,
        });
      }
      throw e;
    }
  }

  async update(
    id: string,
    dto: UpdateMcpCredentialDto,
    userId: string,
  ): Promise<McpCredentialDefinitionView> {
    const ctx = this.tenantContext();
    const row = await this.prisma.mcpCredentialDefinition.findUnique({
      where: { id },
    });
    if (!row) this.throwDefinitionNotFound(id);
    await this.assertCanManageDefinition(row, ctx, userId);

    const attributes =
      dto.attributes !== undefined
        ? this.normalizeAttributes(dto.attributes)
        : undefined;
    const viewPolicy =
      dto.viewPolicy !== undefined
        ? this.normalizeViewPolicy(dto.viewPolicy)
        : undefined;
    try {
      const updated = await this.prisma.mcpCredentialDefinition.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.description !== undefined
            ? { description: dto.description }
            : {}),
          ...(attributes !== undefined
            ? { attributes: attributes as Prisma.InputJsonValue | null }
            : {}),
          ...(viewPolicy !== undefined ? { viewPolicy } : {}),
        },
      });
      return this.toDefinitionView(updated, {
        personal: 0,
        workspace: 0,
        platform: 0,
        hasMine: false,
      });
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        throw new ConflictException({
          code: MCP_CREDENTIAL_ERRORS.DEFINITION_NAME_EXISTS,
          message: `MCP 凭证定义已存在：${dto.name}`,
        });
      }
      throw e;
    }
  }

  async remove(id: string, userId: string): Promise<{ deleted: true }> {
    const ctx = this.tenantContext();
    const row = await this.prisma.mcpCredentialDefinition.findUnique({
      where: { id },
    });
    if (!row) this.throwDefinitionNotFound(id);
    await this.assertCanManageDefinition(row, ctx, userId);

    const servers = await this.prisma.mcpServer.findMany({
      select: { id: true, name: true, templateVars: true },
    });
    const users = servers
      .filter((s) => Object.values(asRecord(s.templateVars)).includes(id))
      .map((s) => s.name);
    if (users.length > 0) {
      throw new ConflictException({
        code: MCP_CREDENTIAL_ERRORS.DEFINITION_IN_USE,
        message: `凭证定义仍被 MCP server 引用：${users.join(', ')}`,
      });
    }

    await this.prisma.mcpCredentialDefinition.delete({ where: { id } });
    return { deleted: true };
  }

  // ------------------------------------------------------------------
  // 值（定义 × 主体）
  // ------------------------------------------------------------------

  async listValues(
    definitionId: string,
  ): Promise<{ items: McpCredentialValueView[]; hiddenPersonal: number }> {
    const ctx = this.tenantContext();
    const definition = await this.findDefinition(definitionId);

    const items = await this.prisma.mcpCredentialValue.findMany({
      where: {
        definitionId: definition.id,
        OR: [
          { scope: 'personal', ownerId: ctx.userId ?? '__anonymous__' },
          { scope: 'workspace' },
          { scope: 'platform' },
        ],
      },
      orderBy: [{ scope: 'asc' }, { createdAt: 'asc' }],
    });
    const hiddenPersonal = await this.prisma.mcpCredentialValue.count({
      where: {
        definitionId: definition.id,
        scope: 'personal',
        ownerId: { not: ctx.userId ?? '__anonymous__' },
      },
    });
    return {
      items: items.map((v) => this.toValueView(v, ctx.userId)),
      hiddenPersonal,
    };
  }

  async setValue(
    definitionId: string,
    dto: SetMcpCredentialValueDto,
    userId: string,
  ): Promise<McpCredentialValueView> {
    const ctx = this.tenantContext();
    await this.findDefinition(definitionId);
    const scope = dto.scope as McpCredentialScope;

    if (scope === 'workspace') {
      await this.assertWorkspaceAdmin(ctx);
    } else if (scope === 'platform') {
      await this.assertPlatformAdmin(userId);
      return runWithTenant(
        {
          workspaceId: TENANT_WORKSPACE_ID.SYSTEM,
          userId,
          mode: 'request',
          isPlatformAdmin: true,
        },
        () => this.upsertValue(definitionId, scope, '', dto, userId),
      );
    }
    const ownerId = scope === 'personal' ? userId : ctx.workspaceId;
    return this.upsertValue(definitionId, scope, ownerId, dto, userId);
  }

  private async upsertValue(
    definitionId: string,
    scope: McpCredentialScope,
    ownerId: string,
    dto: SetMcpCredentialValueDto,
    userId: string,
  ): Promise<McpCredentialValueView> {
    const existing = await this.prisma.mcpCredentialValue.findFirst({
      where: { definitionId, scope, ownerId },
    });
    const credentialRef = this.crypto.encrypt(dto.value);
    const fingerprint = this.crypto.fingerprint(dto.value);
    if (existing) {
      const updated = await this.prisma.mcpCredentialValue.update({
        where: { id: existing.id },
        data: {
          credentialRef,
          fingerprint,
          expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
          ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
        },
      });
      return this.toValueView(updated, userId);
    }
    const row = await this.prisma.mcpCredentialValue.create({
      data: {
        id: await this.idGen.nextId(MCP_CREDENTIAL_VALUE_ID_PREFIX),
        definitionId,
        scope,
        ownerId,
        credentialRef,
        fingerprint,
        expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
        enabled: dto.enabled ?? true,
        createdBy: userId,
      },
    });
    return this.toValueView(row, userId);
  }

  async removeValue(
    definitionId: string,
    valueId: string,
    userId: string,
  ): Promise<{ deleted: true }> {
    const ctx = this.tenantContext();
    await this.findDefinition(definitionId);
    const row = await this.prisma.mcpCredentialValue.findFirst({
      where: { id: valueId, definitionId },
    });
    if (!row) {
      throw new NotFoundException({
        code: MCP_CREDENTIAL_ERRORS.VALUE_NOT_FOUND,
        message: `MCP 凭证值 ${valueId} 不存在`,
      });
    }
    if (row.scope === 'personal') {
      if (row.ownerId !== userId) {
        throw new ForbiddenException({
          code: MCP_CREDENTIAL_ERRORS.VALUE_FORBIDDEN,
          message: '只能删除自己的个人凭证值',
        });
      }
    } else if (row.scope === 'workspace') {
      await this.assertWorkspaceAdmin(ctx);
    } else {
      await this.assertPlatformAdmin(userId);
    }
    await this.prisma.mcpCredentialValue.delete({ where: { id: row.id } });
    return { deleted: true };
  }

  // ------------------------------------------------------------------
  // 代理解析
  // ------------------------------------------------------------------

  /**
   * 解析一条定义对某调用者的有效值：
   * 存在任意 personal 值时必须有本人的 personal（不回落）；
   * 否则 workspace（当前空间）→ platform。
   */
  async resolveForCaller(
    definitionId: string,
    userId: string | null,
    workspaceId: string,
  ): Promise<ResolvedMcpCredentialValue> {
    const definition = await this.prisma.mcpCredentialDefinition.findFirst({
      where: {
        id: definitionId,
        workspaceId: { in: [workspaceId, TENANT_WORKSPACE_ID.SYSTEM] },
      },
    });
    if (!definition) {
      throw new ForbiddenException({
        code: MCP_CREDENTIAL_ERRORS.DEFINITION_NOT_FOUND,
        message: `MCP 凭证定义 ${definitionId} 不存在`,
      });
    }
    const values = await this.prisma.mcpCredentialValue.findMany({
      where: {
        definitionId,
        workspaceId: { in: [workspaceId, TENANT_WORKSPACE_ID.SYSTEM] },
      },
      orderBy: { createdAt: 'asc' },
    });
    const personal = values.filter((v) => v.scope === 'personal');
    let selected = personal.find(
      (v) => userId !== null && v.ownerId === userId,
    );
    if (personal.length > 0 && !selected) {
      throw new ForbiddenException({
        code: MCP_CREDENTIAL_ERRORS.PERSONAL_CREDENTIAL_MISSING,
        message: `凭证 ${definition.name} 要求个人值，但当前调用者未配置`,
      });
    }
    if (!selected) {
      selected =
        values.find((v) => v.scope === 'workspace') ??
        values.find((v) => v.scope === 'platform');
    }
    if (!selected) {
      throw new ForbiddenException({
        code: MCP_CREDENTIAL_ERRORS.VALUE_NOT_FOUND,
        message: `凭证 ${definition.name} 没有任何可用值`,
      });
    }
    if (!selected.enabled) {
      throw new BadRequestException({
        code: MCP_CREDENTIAL_ERRORS.VALUE_FORBIDDEN,
        message: `凭证 ${definition.name} 的 ${selected.scope} 值已停用`,
      });
    }
    if (selected.expiresAt && selected.expiresAt.getTime() < Date.now()) {
      throw new BadRequestException({
        code: MCP_CREDENTIAL_ERRORS.VALUE_FORBIDDEN,
        message: `凭证 ${definition.name} 的 ${selected.scope} 值已过期`,
      });
    }
    return {
      definitionId: definition.id,
      definitionName: definition.name,
      valueId: selected.id,
      scope: selected.scope,
      plaintext: this.crypto.decrypt(selected.credentialRef),
      updatedAt: selected.updatedAt,
    };
  }

  /**
   * 渲染 headers / environment 里的 {{ var }}。
   *
   * templateVars：{ [var]: definitionId }。每个变量独立解析，
   * 因此同一 server 的不同变量可以来自不同定义/主体。
   */
  async renderTemplates(
    json: unknown,
    input: {
      templateVars: unknown;
      userId: string | null;
      workspaceId: string;
    },
  ): Promise<{ values: Record<string, string>; secrets: string[] }> {
    const source = stringEntries(json);
    const names = templateNames(source);
    if (names.length === 0) {
      return { values: source, secrets: [] };
    }

    const { resolved, secrets } = await this.resolveTemplateNames(names, input);
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(source)) {
      values[key] = value.replace(
        templateVarRegex(),
        (match, name: string) => resolved.get(name) ?? match,
      );
    }
    return { values, secrets };
  }

  /**
   * 渲染 URL 中的 {{ var }}（凭证代理 / 工具同步用）。
   *
   * - 每个变量按 templateVars[var] 解析凭证定义，与 headers/environment 共用同一套
   *   personal → workspace → platform / fail-closed 规则；
   * - URL 上下文对凭证值做 encodeURIComponent（query/path 安全：`+`、`/`、`=` 等
   *   特殊字符不会被 query 解码破坏）；
   * - 单次替换不递归展开；凭证值含 CRLF 直接拒绝。
   */
  async renderUrlTemplate(
    url: string,
    input: {
      templateVars: unknown;
      userId: string | null;
      workspaceId: string;
    },
  ): Promise<{ url: string; secrets: string[] }> {
    const names = templateNamesInText(url);
    if (names.length === 0) {
      return { url, secrets: [] };
    }
    const { resolved, secrets } = await this.resolveTemplateNames(names, input);
    const rendered = url.replace(templateVarRegex(), (match, name: string) => {
      const value = resolved.get(name);
      return value === undefined ? match : encodeURIComponent(value);
    });
    return { url: rendered, secrets };
  }

  /** 按变量名解析各凭证定义的明文值（headers / environment / URL 共用）。 */
  private async resolveTemplateNames(
    names: string[],
    input: {
      templateVars: unknown;
      userId: string | null;
      workspaceId: string;
    },
  ): Promise<{ resolved: Map<string, string>; secrets: string[] }> {
    const config = asRecord(input.templateVars);
    const resolved = new Map<string, string>();
    const secrets: string[] = [];
    for (const name of names) {
      const definitionId = config[name];
      if (typeof definitionId !== 'string' || !definitionId.startsWith('mc_')) {
        throw new BadRequestException({
          code: MCP_CREDENTIAL_ERRORS.DEFINITION_NOT_FOUND,
          message: `模板变量 {{ ${name} }} 未绑定凭证定义`,
        });
      }
      const value = await this.resolveForCaller(
        definitionId,
        input.userId,
        input.workspaceId,
      );
      if (/[\r\n]/.test(value.plaintext)) {
        throw new BadRequestException({
          code: MCP_CREDENTIAL_ERRORS.VALUE_FORBIDDEN,
          message: `模板变量 {{ ${name} }} 的凭证值含非法换行`,
        });
      }
      resolved.set(name, value.plaintext);
      secrets.push(value.plaintext);
    }
    return { resolved, secrets };
  }

  // ------------------------------------------------------------------
  // Agent 会话内凭证能力（list / get / create / update / delete）
  // ------------------------------------------------------------------

  /** Agent list：只返回定义元信息与值摘要（不返回任何明文 / 值详情）。 */
  async listForAgent(
    actor: CredentialAgentActor,
    input: {
      type?: string;
      query?: string;
      page?: number;
      pageSize?: number;
    } = {},
  ): Promise<{
    items: McpCredentialDefinitionView[];
    total: number;
    page: number;
    pageSize: number;
  }> {
    const page = normalizePage(input.page);
    const pageSize = normalizePageSize(input.pageSize);
    const type = this.normalizeTypeFilter(input.type);
    const keyword = input.query?.trim();
    const where: Prisma.McpCredentialDefinitionWhereInput = {
      workspaceId: { in: [actor.workspaceId, TENANT_WORKSPACE_ID.SYSTEM] },
      ...(type ? { type } : {}),
      ...(keyword
        ? {
            OR: [
              { name: { contains: keyword } },
              { description: { contains: keyword } },
            ],
          }
        : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.mcpCredentialDefinition.count({ where }),
      this.prisma.mcpCredentialDefinition.findMany({
        where,
        orderBy: [{ name: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    const items = await this.withValueSummary(rows, actor.userId);
    return { items, total, page, pageSize };
  }

  /**
   * Agent get：默认返回定义 + 各主体脱敏值（fingerprint / enabled / expiresAt）。
   * reveal=true 且调用者通过 viewPolicy 校验时，按 scope（缺省全部可见主体）返回明文。
   * personal 值永远只有本人（调用者映射用户）可见。
   */
  async getForAgent(
    actor: CredentialAgentActor,
    input: {
      id?: string;
      name?: string;
      scope?: string;
      reveal?: boolean;
    },
  ): Promise<{
    definition: McpCredentialDefinitionView;
    values: McpCredentialValueView[];
    hiddenPersonal: number;
    canReveal: boolean;
    revealed?: Array<{
      id: string;
      scope: string;
      value: string;
      enabled: boolean;
      expiresAt: Date | null;
    }>;
  }> {
    const ref = input.id?.trim() || input.name?.trim();
    if (!ref) {
      throw new BadRequestException('需要提供凭证 id 或 name');
    }
    const def = await this.findDefinitionForAgent(ref, actor.workspaceId);
    const scope = input.scope ? this.normalizeScope(input.scope) : undefined;
    const values = await this.prisma.mcpCredentialValue.findMany({
      where: {
        definitionId: def.id,
        workspaceId: { in: [actor.workspaceId, TENANT_WORKSPACE_ID.SYSTEM] },
        ...(scope ? { scope } : {}),
        OR: [
          { scope: 'personal', ownerId: actor.userId ?? '__anonymous__' },
          { scope: 'workspace' },
          { scope: 'platform' },
        ],
      },
      orderBy: [{ scope: 'asc' }, { createdAt: 'asc' }],
    });
    const hiddenPersonal = await this.prisma.mcpCredentialValue.count({
      where: {
        definitionId: def.id,
        scope: 'personal',
        ownerId: { not: actor.userId ?? '__anonymous__' },
      },
    });
    const canReveal = await this.canRevealDefinition(def, actor);
    let revealed:
      | Array<{
          id: string;
          scope: string;
          value: string;
          enabled: boolean;
          expiresAt: Date | null;
        }>
      | undefined;
    if (input.reveal) {
      if (!canReveal) {
        throw new ForbiddenException({
          code: MCP_CREDENTIAL_ERRORS.VIEW_FORBIDDEN,
          message: `无权查看凭证 ${def.name} 的值（查看权限：${def.viewPolicy ?? 'main_agent'}）`,
        });
      }
      revealed = values.map((v) => ({
        id: v.id,
        scope: v.scope,
        value: this.crypto.decrypt(v.credentialRef),
        enabled: v.enabled,
        expiresAt: v.expiresAt,
      }));
    }
    const personalOwn = values.filter((v) => v.scope === 'personal').length;
    const summary = {
      personal: personalOwn + hiddenPersonal,
      workspace: values.filter((v) => v.scope === 'workspace').length,
      platform: values.filter((v) => v.scope === 'platform').length,
      hasMine: personalOwn > 0,
    };
    return {
      definition: this.toDefinitionView(def, summary),
      values: values.map((v) => this.toValueView(v, actor.userId)),
      hiddenPersonal,
      canReveal,
      ...(revealed !== undefined ? { revealed } : {}),
    };
  }

  /** Agent create：仅主 Agent / 空间或平台管理员可创建凭证定义（不写值）。 */
  async createForAgent(
    actor: CredentialAgentActor,
    dto: CreateMcpCredentialDto,
  ): Promise<McpCredentialDefinitionView> {
    if (!(await this.canCreateDefinition(actor))) {
      throw new ForbiddenException({
        code: MCP_CREDENTIAL_ERRORS.MANAGE_FORBIDDEN,
        message: '无权创建凭证：需为团队主 Agent 或空间/平台管理员',
      });
    }
    await this.assertNameAvailable(dto.name);
    return runWithTenant(
      {
        workspaceId: actor.workspaceId,
        userId: actor.userId ?? undefined,
        mode: 'request',
      },
      () => this.create(dto, actor.memberId || actor.userId || ''),
    );
  }

  /** Agent update：主 Agent / 定义创建者 / 管理员可改名称、说明、属性、查看权限。 */
  async updateForAgent(
    actor: CredentialAgentActor,
    id: string,
    dto: UpdateMcpCredentialDto,
  ): Promise<McpCredentialDefinitionView> {
    const def = await this.findDefinitionForAgent(id, actor.workspaceId);
    await this.assertCanManageDefinitionForAgent(def, actor);
    if (dto.name && dto.name !== def.name) {
      await this.assertNameAvailable(dto.name, def.id);
    }
    const attributes =
      dto.attributes !== undefined
        ? this.normalizeAttributes(dto.attributes)
        : undefined;
    const viewPolicy =
      dto.viewPolicy !== undefined
        ? this.normalizeViewPolicy(dto.viewPolicy)
        : undefined;
    try {
      const updated = await this.prisma.mcpCredentialDefinition.update({
        where: { id: def.id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.description !== undefined
            ? { description: dto.description }
            : {}),
          ...(attributes !== undefined
            ? { attributes: attributes as Prisma.InputJsonValue | null }
            : {}),
          ...(viewPolicy !== undefined ? { viewPolicy } : {}),
        },
      });
      const views = await this.withValueSummary([updated], actor.userId);
      return views[0];
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        throw new ConflictException({
          code: MCP_CREDENTIAL_ERRORS.DEFINITION_NAME_EXISTS,
          message: `凭证定义已存在：${dto.name}`,
        });
      }
      throw e;
    }
  }

  /** Agent delete 权限预检（返回定义视图，供确认门提示使用）。 */
  async assertDefinitionManageableByAgent(
    actor: CredentialAgentActor,
    id: string,
  ): Promise<McpCredentialDefinitionView> {
    const def = await this.findDefinitionForAgent(id, actor.workspaceId);
    await this.assertCanManageDefinitionForAgent(def, actor);
    await this.assertDefinitionNotInUse(def.id);
    const views = await this.withValueSummary([def], actor.userId);
    return views[0];
  }

  /** Agent delete 实际执行（用户确认后调用；幂等：定义已不存在返回 deleted）。 */
  async deleteForAgent(
    actor: CredentialAgentActor,
    id: string,
  ): Promise<{ deleted: true }> {
    return runWithTenant(
      {
        workspaceId: actor.workspaceId,
        userId: actor.userId ?? undefined,
        mode: 'request',
      },
      async () => {
        const row = await this.prisma.mcpCredentialDefinition.findFirst({
          where: {
            id,
            workspaceId: {
              in: [actor.workspaceId, TENANT_WORKSPACE_ID.SYSTEM],
            },
          },
        });
        if (!row) {
          throw new NotFoundException({
            code: MCP_CREDENTIAL_ERRORS.DEFINITION_NOT_FOUND,
            message: `凭证定义 ${id} 不存在`,
          });
        }
        await this.assertCanManageDefinitionForAgent(row, actor);
        await this.assertDefinitionNotInUse(row.id);
        await this.prisma.mcpCredentialDefinition.delete({
          where: { id: row.id },
        });
        return { deleted: true as const };
      },
    );
  }

  private normalizeScope(scope: string): McpCredentialScope {
    if ((MCP_CREDENTIAL_SCOPES as readonly string[]).includes(scope)) {
      return scope as McpCredentialScope;
    }
    throw new BadRequestException(
      `凭证值范围非法：${scope}（支持 ${MCP_CREDENTIAL_SCOPES.join(' / ')}）`,
    );
  }

  private async findDefinitionForAgent(ref: string, workspaceId: string) {
    const row = await this.prisma.mcpCredentialDefinition.findFirst({
      where: {
        workspaceId: { in: [workspaceId, TENANT_WORKSPACE_ID.SYSTEM] },
        OR: [{ id: ref }, { name: ref }],
      },
    });
    if (!row) {
      throw new NotFoundException({
        code: MCP_CREDENTIAL_ERRORS.DEFINITION_NOT_FOUND,
        message: `凭证定义 ${ref} 不存在`,
      });
    }
    return row;
  }

  private async withValueSummary(
    rows: Array<{
      id: string;
      name: string;
      type?: string;
      description: string | null;
      attributes?: unknown;
      viewPolicy?: string;
      createdBy: string | null;
      createdAt: Date;
      updatedAt: Date;
    }>,
    userId: string | null,
  ): Promise<McpCredentialDefinitionView[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((d) => d.id);
    const counts = await this.prisma.mcpCredentialValue.groupBy({
      by: ['definitionId', 'scope'],
      where: { definitionId: { in: ids } },
      _count: { _all: true },
    });
    const mine = userId
      ? await this.prisma.mcpCredentialValue.findMany({
          where: {
            definitionId: { in: ids },
            scope: 'personal',
            ownerId: userId,
          },
          select: { definitionId: true },
        })
      : [];
    const mineSet = new Set(mine.map((m) => m.definitionId));
    return rows.map((d) => {
      const summary = {
        personal: 0,
        workspace: 0,
        platform: 0,
        hasMine: mineSet.has(d.id),
      };
      for (const c of counts) {
        if (c.definitionId !== d.id) continue;
        if (c.scope === 'personal') summary.personal = c._count._all;
        if (c.scope === 'workspace') summary.workspace = c._count._all;
        if (c.scope === 'platform') summary.platform = c._count._all;
      }
      return this.toDefinitionView(d, summary);
    });
  }

  private async canCreateDefinition(
    actor: CredentialAgentActor,
  ): Promise<boolean> {
    if (actor.isMainAgent) return true;
    return this.isWorkspaceAdminOrPlatform(actor.userId, actor.workspaceId);
  }

  private async assertCanManageDefinitionForAgent(
    def: { createdBy: string | null },
    actor: CredentialAgentActor,
  ): Promise<void> {
    if (actor.isMainAgent) return;
    if (
      def.createdBy &&
      (def.createdBy === actor.memberId ||
        (actor.userId !== null && def.createdBy === actor.userId))
    ) {
      return;
    }
    if (
      await this.isWorkspaceAdminOrPlatform(actor.userId, actor.workspaceId)
    ) {
      return;
    }
    throw new ForbiddenException({
      code: MCP_CREDENTIAL_ERRORS.MANAGE_FORBIDDEN,
      message: '无权管理该凭证：需为团队主 Agent、凭证创建者或空间/平台管理员',
    });
  }

  private async canRevealDefinition(
    def: { createdBy: string | null; viewPolicy?: string },
    actor: CredentialAgentActor,
  ): Promise<boolean> {
    const policy = def.viewPolicy ?? 'main_agent';
    if (policy === 'main_agent') return actor.isMainAgent;
    if (policy === 'members') return true;
    if (policy === 'admins') {
      return this.isWorkspaceAdminOrPlatform(actor.userId, actor.workspaceId);
    }
    if (policy === 'owner') {
      if (
        def.createdBy &&
        (def.createdBy === actor.memberId ||
          (actor.userId !== null && def.createdBy === actor.userId))
      ) {
        return true;
      }
      return this.isWorkspaceAdminOrPlatform(actor.userId, actor.workspaceId);
    }
    return false;
  }

  private async isWorkspaceAdminOrPlatform(
    userId: string | null,
    workspaceId: string,
  ): Promise<boolean> {
    if (!userId) return false;
    if (await this.isPlatformAdmin(userId)) return true;
    const member = await this.prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      select: { role: true },
    });
    return (
      !!member &&
      (member.role === WORKSPACE_ROLE.OWNER ||
        member.role === WORKSPACE_ROLE.ADMIN)
    );
  }

  private async assertNameAvailable(
    name: string,
    excludeId?: string,
  ): Promise<void> {
    const hit = await this.prisma.mcpCredentialDefinition.findFirst({
      where: { name },
      select: { id: true },
    });
    if (hit && hit.id !== excludeId) {
      throw new ConflictException({
        code: MCP_CREDENTIAL_ERRORS.DEFINITION_NAME_EXISTS,
        message: `凭证定义已存在：${name}`,
      });
    }
  }

  private async assertDefinitionNotInUse(definitionId: string): Promise<void> {
    const servers = await this.prisma.mcpServer.findMany({
      select: { id: true, name: true, templateVars: true },
    });
    const users = servers
      .filter((s) =>
        Object.values(asRecord(s.templateVars)).includes(definitionId),
      )
      .map((s) => s.name);
    if (users.length > 0) {
      throw new ConflictException({
        code: MCP_CREDENTIAL_ERRORS.DEFINITION_IN_USE,
        message: `凭证定义仍被 MCP server 引用：${users.join(', ')}`,
      });
    }
  }

  // ------------------------------------------------------------------
  // 私有
  // ------------------------------------------------------------------

  private tenantContext(): TenantContext {
    const ctx = getTenantContext();
    if (!ctx) {
      throw new ForbiddenException({
        code: MCP_CREDENTIAL_ERRORS.DEFINITION_FORBIDDEN,
        message: '缺少空间上下文',
      });
    }
    return ctx;
  }

  private async findDefinition(id: string) {
    const row = await this.prisma.mcpCredentialDefinition.findUnique({
      where: { id },
    });
    if (!row) this.throwDefinitionNotFound(id);
    return row;
  }

  private async assertCanManageDefinition(
    row: { workspaceId: string; createdBy: string | null },
    ctx: TenantContext,
    userId: string,
  ): Promise<void> {
    if (row.createdBy === userId) return;
    if (row.workspaceId === TENANT_WORKSPACE_ID.SYSTEM) {
      await this.assertPlatformAdmin(userId);
      return;
    }
    await this.assertWorkspaceAdmin(ctx);
  }

  private async assertWorkspaceAdmin(ctx: TenantContext): Promise<void> {
    if (ctx.userId && (await this.isPlatformAdmin(ctx.userId))) return;
    if (!ctx.userId || ctx.workspaceId === TENANT_WORKSPACE_ID.SYSTEM) {
      throw new ForbiddenException({
        code: MCP_CREDENTIAL_ERRORS.DEFINITION_FORBIDDEN,
        message: '需要空间管理员权限',
      });
    }
    const member = await this.prisma.workspaceMember.findUnique({
      where: {
        workspaceId_userId: {
          workspaceId: ctx.workspaceId,
          userId: ctx.userId,
        },
      },
      select: { role: true },
    });
    if (
      member &&
      (member.role === WORKSPACE_ROLE.OWNER ||
        member.role === WORKSPACE_ROLE.ADMIN)
    ) {
      return;
    }
    throw new ForbiddenException({
      code: MCP_CREDENTIAL_ERRORS.DEFINITION_FORBIDDEN,
      message: '需要空间管理员权限',
    });
  }

  private async assertPlatformAdmin(userId: string): Promise<void> {
    if (!(await this.isPlatformAdmin(userId))) {
      throw new ForbiddenException({
        code: MCP_CREDENTIAL_ERRORS.DEFINITION_FORBIDDEN,
        message: '需要平台管理员权限',
      });
    }
  }

  private async isPlatformAdmin(userId: string): Promise<boolean> {
    return isPlatformAdminByUserId(this.prisma, userId);
  }

  private toDefinitionView(
    row: {
      id: string;
      name: string;
      type?: string;
      description: string | null;
      attributes?: unknown;
      viewPolicy?: string;
      createdBy: string | null;
      createdAt: Date;
      updatedAt: Date;
    },
    valueSummary: McpCredentialDefinitionView['valueSummary'],
  ): McpCredentialDefinitionView {
    return {
      id: row.id,
      name: row.name,
      type: row.type ?? 'mcp',
      description: row.description,
      attributes: asRecordOrNull(row.attributes),
      viewPolicy: row.viewPolicy ?? 'main_agent',
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      valueSummary,
    };
  }

  private normalizeType(value: string): CredentialType {
    if ((CREDENTIAL_TYPES as readonly string[]).includes(value)) {
      return value as CredentialType;
    }
    throw new BadRequestException({
      code: MCP_CREDENTIAL_ERRORS.TYPE_INVALID,
      message: `凭证类型非法：${value}（支持 ${CREDENTIAL_TYPES.join(' / ')}）`,
    });
  }

  private normalizeTypeFilter(value?: string): CredentialType | undefined {
    if (value === undefined || value === '') return undefined;
    return this.normalizeType(value);
  }

  private normalizeViewPolicy(value: string): CredentialViewPolicy {
    if ((CREDENTIAL_VIEW_POLICIES as readonly string[]).includes(value)) {
      return value as CredentialViewPolicy;
    }
    throw new BadRequestException({
      code: MCP_CREDENTIAL_ERRORS.VIEW_FORBIDDEN,
      message: `凭证查看权限策略非法：${value}（支持 ${CREDENTIAL_VIEW_POLICIES.join(' / ')}）`,
    });
  }

  private normalizeAttributes(
    attributes: Record<string, unknown> | null | undefined,
  ): Record<string, unknown> | null | undefined {
    if (attributes === undefined) return undefined;
    if (attributes === null) return null;
    if (typeof attributes !== 'object' || Array.isArray(attributes)) {
      throw new BadRequestException({
        code: MCP_CREDENTIAL_ERRORS.ATTRIBUTES_INVALID,
        message: '凭证属性必须为 JSON 对象',
      });
    }
    const size = Buffer.byteLength(JSON.stringify(attributes), 'utf8');
    if (size > CREDENTIAL_ATTRIBUTES_MAX_BYTES) {
      throw new BadRequestException({
        code: MCP_CREDENTIAL_ERRORS.ATTRIBUTES_INVALID,
        message: `凭证属性超过大小上限（${CREDENTIAL_ATTRIBUTES_MAX_BYTES} 字节）`,
      });
    }
    return attributes;
  }

  private toValueView(
    row: {
      id: string;
      definitionId: string;
      scope: string;
      ownerId: string;
      fingerprint: string;
      expiresAt: Date | null;
      enabled: boolean;
      createdAt: Date;
      updatedAt: Date;
    },
    userId?: string | null,
  ): McpCredentialValueView {
    return {
      id: row.id,
      definitionId: row.definitionId,
      scope: row.scope,
      ownerId: row.ownerId,
      fingerprint: row.fingerprint,
      expiresAt: row.expiresAt,
      enabled: row.enabled,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      mine:
        row.scope === 'personal' &&
        userId !== undefined &&
        row.ownerId === userId,
    };
  }

  private throwDefinitionNotFound(id: string): never {
    throw new NotFoundException({
      code: MCP_CREDENTIAL_ERRORS.DEFINITION_NOT_FOUND,
      message: `MCP 凭证定义 ${id} 不存在`,
    });
  }
}
