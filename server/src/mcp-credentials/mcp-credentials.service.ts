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
import {
  MCP_CREDENTIAL_ERRORS,
  MCP_CREDENTIAL_ID_PREFIX,
  MCP_CREDENTIAL_VALUE_ID_PREFIX,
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

/** 字符串表里出现的 {{ var }} 变量名（去重、保持出现顺序）。 */
function templateNames(source: Record<string, string>): string[] {
  const names: string[] = [];
  for (const value of Object.values(source)) {
    for (const match of value.matchAll(
      /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g,
    )) {
      if (!names.includes(match[1])) names.push(match[1]);
    }
  }
  return names;
}

/** 凭证定义视图（不含任何值明文）。 */
export interface McpCredentialDefinitionView {
  id: string;
  name: string;
  description: string | null;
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

  async findAll(): Promise<McpCredentialDefinitionView[]> {
    const ctx = this.tenantContext();
    const definitions = await this.prisma.mcpCredentialDefinition.findMany({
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
    try {
      const row = await this.prisma.mcpCredentialDefinition.create({
        data: {
          id: await this.idGen.nextId(MCP_CREDENTIAL_ID_PREFIX),
          name: dto.name,
          description: dto.description ?? null,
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

    try {
      const updated = await this.prisma.mcpCredentialDefinition.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.description !== undefined
            ? { description: dto.description }
            : {}),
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

    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(source)) {
      values[key] = value.replace(
        /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g,
        (match, name: string) => resolved.get(name) ?? match,
      );
    }
    return { values, secrets };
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
      description: string | null;
      createdBy: string | null;
      createdAt: Date;
      updatedAt: Date;
    },
    valueSummary: McpCredentialDefinitionView['valueSummary'],
  ): McpCredentialDefinitionView {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      valueSummary,
    };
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
