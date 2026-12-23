import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { CredentialCryptoService } from '../common/credential-crypto.service';
import { IdGeneratorService } from '../common/id-generator';
import { PrismaService } from '../prisma/prisma.service';
import {
  McpCredentialsService,
  type CredentialAgentActor,
} from './mcp-credentials.service';

/**
 * 通用凭证 Agent 侧能力测试：
 * - list 永不返回明文（仅定义元信息 + 值摘要）；
 * - get 默认脱敏、reveal 受 viewPolicy 权限控制（默认仅团队主 Agent）；
 * - personal 值仅本人可见；
 * - create/update/delete 需要主 Agent / 创建者 / 管理员（delete 由确认门后调用）。
 */
describe('McpCredentialsService（Agent 凭证能力 + 通用凭证属性）', () => {
  const prisma = {
    mcpCredentialDefinition: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    mcpCredentialValue: {
      groupBy: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    mcpServer: { findMany: jest.fn() },
    workspaceMember: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
  };
  const idGen = {
    nextId: jest.fn((prefix: string) =>
      Promise.resolve(prefix === 'mc' ? 'mc_0000000002' : 'mcv_0000000002'),
    ),
  };
  const crypto = {
    encrypt: jest.fn().mockReturnValue('encrypted'),
    decrypt: jest.fn().mockReturnValue('plain-secret'),
    fingerprint: jest.fn().mockReturnValue('plai****cret'),
  };

  const service = new McpCredentialsService(
    prisma as unknown as PrismaService,
    idGen as unknown as IdGeneratorService,
    crypto as unknown as CredentialCryptoService,
  );

  const mainActor: CredentialAgentActor = {
    workspaceId: 'ws_a',
    userId: 'u_main',
    memberId: 'tmm_main',
    isMainAgent: true,
  };
  const memberActor: CredentialAgentActor = {
    workspaceId: 'ws_a',
    userId: 'u_dev',
    memberId: 'tmm_dev',
    isMainAgent: false,
  };

  const defRow = (over: Record<string, unknown> = {}) => ({
    id: 'mc_1',
    name: 'ketadb_token',
    type: 'mcp',
    description: 'KetaDB token',
    attributes: { usage: 'api' },
    viewPolicy: 'main_agent',
    createdBy: 'u_admin',
    workspaceId: 'ws_a',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  });

  const valueRows = () => [
    {
      id: 'mcv_ws',
      definitionId: 'mc_1',
      scope: 'workspace',
      ownerId: 'ws_a',
      fingerprint: 'ws****alue',
      credentialRef: 'encrypted',
      expiresAt: null,
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      id: 'mcv_plat',
      definitionId: 'mc_1',
      scope: 'platform',
      ownerId: '',
      fingerprint: 'pl****form',
      credentialRef: 'encrypted',
      expiresAt: null,
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    crypto.decrypt.mockReturnValue('plain-secret');
    prisma.user.findUnique.mockResolvedValue(null);
    prisma.workspaceMember.findUnique.mockResolvedValue(null);
    prisma.mcpServer.findMany.mockResolvedValue([]);
  });

  it('findAll(type) 透传类型过滤；create 落库 type/attributes/viewPolicy', async () => {
    prisma.mcpCredentialDefinition.findMany.mockResolvedValue([]);
    // tenantContext 需要请求上下文；直接调用受支持的 filter 需在租户内运行
    // （通过 getAll 前置已建定义测试其它路径；此处只验证 create 的字段映射）
    prisma.mcpCredentialDefinition.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
    );
    const { runWithTenant } = await import('../common/tenant/tenant-context');
    const view = await runWithTenant(
      { workspaceId: 'ws_a', userId: 'u_a', mode: 'request' },
      () =>
        service.create(
          {
            name: 'generic_token',
            type: 'generic',
            description: '普通凭证',
            attributes: { usage: '脚本调用' },
            viewPolicy: 'owner',
          },
          'u_a',
        ),
    );
    expect(prisma.mcpCredentialDefinition.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: 'generic',
          attributes: { usage: '脚本调用' },
          viewPolicy: 'owner',
        }),
      }),
    );
    expect(view).toMatchObject({
      type: 'generic',
      attributes: { usage: '脚本调用' },
      viewPolicy: 'owner',
    });
  });

  it('listForAgent：按 workspace 过滤 + type 过滤，返回摘要且不含明文', async () => {
    prisma.mcpCredentialDefinition.findMany.mockResolvedValue([
      defRow({ type: 'generic' }),
    ]);
    prisma.mcpCredentialDefinition.count.mockResolvedValue(1);
    prisma.mcpCredentialValue.groupBy.mockResolvedValue([
      { definitionId: 'mc_1', scope: 'workspace', _count: { _all: 1 } },
    ]);
    prisma.mcpCredentialValue.findMany.mockResolvedValue([]);

    const res = await service.listForAgent(mainActor, {
      type: 'generic',
      query: 'keta',
    });

    expect(prisma.mcpCredentialDefinition.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          workspaceId: { in: ['ws_a', 'ws_system'] },
          type: 'generic',
        }),
      }),
    );
    expect(res.total).toBe(1);
    expect(res.items[0]).toMatchObject({
      id: 'mc_1',
      type: 'generic',
      attributes: { usage: 'api' },
      valueSummary: { workspace: 1 },
    });
    expect(JSON.stringify(res)).not.toContain('plain-secret');
  });

  it('getForAgent：默认脱敏（无 revealed）；主 Agent reveal 返回明文', async () => {
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue(defRow());
    prisma.mcpCredentialValue.findMany.mockResolvedValue(valueRows());
    prisma.mcpCredentialValue.count.mockResolvedValue(0);

    const masked = await service.getForAgent(mainActor, {
      name: 'ketadb_token',
    });
    expect(masked.revealed).toBeUndefined();
    expect(masked.values).toHaveLength(2);
    expect(masked.canReveal).toBe(true);
    expect(JSON.stringify(masked)).not.toContain('plain-secret');

    const revealed = await service.getForAgent(mainActor, {
      id: 'mc_1',
      reveal: true,
    });
    expect(revealed.revealed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scope: 'workspace', value: 'plain-secret' }),
        expect.objectContaining({ scope: 'platform', value: 'plain-secret' }),
      ]),
    );
  });

  it('getForAgent：viewPolicy=main_agent 时非主 Agent reveal → 403', async () => {
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue(defRow());
    prisma.mcpCredentialValue.findMany.mockResolvedValue(valueRows());
    prisma.mcpCredentialValue.count.mockResolvedValue(0);

    await expect(
      service.getForAgent(memberActor, { id: 'mc_1', reveal: true }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('getForAgent：viewPolicy=members 允许团队普通成员 reveal；owner 仅创建者/管理员', async () => {
    prisma.mcpCredentialValue.findMany.mockResolvedValue(valueRows());
    prisma.mcpCredentialValue.count.mockResolvedValue(0);
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue(
      defRow({ viewPolicy: 'members' }),
    );
    await expect(
      service.getForAgent(memberActor, { id: 'mc_1', reveal: true }),
    ).resolves.toMatchObject({ canReveal: true });

    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue(
      defRow({ viewPolicy: 'owner', createdBy: 'u_admin' }),
    );
    await expect(
      service.getForAgent(memberActor, { id: 'mc_1', reveal: true }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // 创建者本人可 reveal
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue(
      defRow({ viewPolicy: 'owner', createdBy: 'u_dev' }),
    );
    await expect(
      service.getForAgent(memberActor, { id: 'mc_1', reveal: true }),
    ).resolves.toMatchObject({ canReveal: true });
  });

  it('getForAgent：personal 值仅本人查询条件可见（list 也不含他人 personal）', async () => {
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue(defRow());
    prisma.mcpCredentialValue.findMany.mockResolvedValue(valueRows());
    prisma.mcpCredentialValue.count.mockResolvedValue(1);

    const res = await service.getForAgent(memberActor, { id: 'mc_1' });
    expect(prisma.mcpCredentialValue.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([
            { scope: 'personal', ownerId: 'u_dev' },
            { scope: 'workspace' },
            { scope: 'platform' },
          ]),
        }),
      }),
    );
    expect(res.hiddenPersonal).toBe(1);
    expect(res.definition.valueSummary.personal).toBe(1);
  });

  it('createForAgent：普通成员被拒（403）；主 Agent 可创建并记录 createdBy', async () => {
    await expect(
      service.createForAgent(memberActor, {
        name: 'new_generic',
        type: 'generic',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue(null);
    prisma.mcpCredentialDefinition.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
    );
    const created = await service.createForAgent(mainActor, {
      name: 'new_generic',
      type: 'generic',
      attributes: { tag: 'x' },
    });
    expect(created).toMatchObject({ name: 'new_generic', type: 'generic' });
    expect(prisma.mcpCredentialDefinition.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ createdBy: 'tmm_main' }),
      }),
    );
  });

  it('updateForAgent：创建者/主 Agent 可更新；无关普通成员 403', async () => {
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue(
      defRow({ createdBy: 'tmm_dev' }),
    );
    prisma.mcpCredentialDefinition.update.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ ...defRow(), ...data }),
    );
    prisma.mcpCredentialValue.groupBy.mockResolvedValue([]);
    prisma.mcpCredentialValue.findMany.mockResolvedValue([]);

    prisma.mcpCredentialDefinition.findFirst.mockResolvedValueOnce(
      defRow({ createdBy: 'tmm_other' }),
    );
    await expect(
      service.updateForAgent(memberActor, 'mc_1', { description: 'x' }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    prisma.mcpCredentialDefinition.findFirst.mockResolvedValueOnce(
      defRow({ createdBy: 'tmm_dev' }),
    );
    const updated = await service.updateForAgent(memberActor, 'mc_1', {
      description: 'new desc',
      viewPolicy: 'members',
    });
    expect(updated).toMatchObject({
      description: 'new desc',
      viewPolicy: 'members',
    });
  });

  it('deleteForAgent：不存在 404；被 MCP server 引用 409；主 Agent 可删除', async () => {
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue(null);
    await expect(
      service.assertDefinitionManageableByAgent(mainActor, 'mc_missing'),
    ).rejects.toBeInstanceOf(NotFoundException);

    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue(defRow());
    prisma.mcpServer.findMany.mockResolvedValue([
      { id: 'ms_1', name: 'ketacli', templateVars: { token: 'mc_1' } },
    ]);
    await expect(
      service.assertDefinitionManageableByAgent(mainActor, 'mc_1'),
    ).rejects.toThrow('仍被 MCP server 引用');

    prisma.mcpServer.findMany.mockResolvedValue([]);
    prisma.mcpCredentialDefinition.delete.mockResolvedValue(defRow());
    await expect(service.deleteForAgent(mainActor, 'mc_1')).resolves.toEqual({
      deleted: true,
    });
  });
});
