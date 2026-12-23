import { ConflictException, ForbiddenException } from '@nestjs/common';
import { CredentialCryptoService } from '../common/credential-crypto.service';
import { IdGeneratorService } from '../common/id-generator';
import { runWithTenant } from '../common/tenant/tenant-context';
import { PrismaService } from '../prisma/prisma.service';
import { McpCredentialsService } from './mcp-credentials.service';

describe('McpCredentialsService（定义 + 按主体存值）', () => {
  const prisma = {
    mcpCredentialDefinition: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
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
  };
  const idGen = {
    nextId: jest.fn((prefix: string) =>
      Promise.resolve(prefix === 'mc' ? 'mc_0000000001' : 'mcv_0000000001'),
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

  const requestCtx = (workspaceId = 'ws_a', userId = 'u_a') => ({
    workspaceId,
    userId,
    mode: 'request' as const,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    idGen.nextId.mockImplementation((prefix: string) =>
      Promise.resolve(prefix === 'mc' ? 'mc_0000000001' : 'mcv_0000000001'),
    );
  });

  it('create：只建定义（不含值），不调用加密', async () => {
    prisma.mcpCredentialDefinition.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
    );

    const view = await runWithTenant(requestCtx(), () =>
      service.create(
        { name: 'ketadb_token', description: 'KetaDB token' },
        'u_a',
      ),
    );

    expect(crypto.encrypt).not.toHaveBeenCalled();
    expect(prisma.mcpCredentialDefinition.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          id: 'mc_0000000001',
          name: 'ketadb_token',
          description: 'KetaDB token',
          createdBy: 'u_a',
        }),
      }),
    );
    expect(view.valueSummary).toEqual({
      personal: 0,
      workspace: 0,
      platform: 0,
      hasMine: false,
    });
  });

  it('setValue personal：加密并按 (definition, scope, owner) 落值', async () => {
    prisma.mcpCredentialDefinition.findUnique.mockResolvedValue({
      id: 'mc_1',
      name: 'ketadb_token',
      workspaceId: 'ws_a',
    });
    prisma.mcpCredentialValue.findFirst.mockResolvedValue(null);
    prisma.mcpCredentialValue.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
    );

    const view = await runWithTenant(requestCtx(), () =>
      service.setValue('mc_1', { scope: 'personal', value: 'secret' }, 'u_a'),
    );

    expect(crypto.encrypt).toHaveBeenCalledWith('secret');
    expect(prisma.mcpCredentialValue.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          definitionId: 'mc_1',
          scope: 'personal',
          ownerId: 'u_a',
          credentialRef: 'encrypted',
        }),
      }),
    );
    expect(view.mine).toBe(true);
  });

  it('resolveForCaller：存在他人 personal 值时，调用者缺失 → 报错（不回落）', async () => {
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue({
      id: 'mc_1',
      name: 'ketadb_token',
    });
    prisma.mcpCredentialValue.findMany.mockResolvedValue([
      {
        id: 'mcv_other',
        scope: 'personal',
        ownerId: 'u_other',
        enabled: true,
        expiresAt: null,
        credentialRef: 'encrypted',
        updatedAt: new Date(),
      },
      {
        id: 'mcv_ws',
        scope: 'workspace',
        ownerId: 'ws_a',
        enabled: true,
        expiresAt: null,
        credentialRef: 'encrypted',
        updatedAt: new Date(),
      },
    ]);

    await expect(
      service.resolveForCaller('mc_1', 'u_a', 'ws_a'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('resolveForCaller：本人 personal 优先于 workspace', async () => {
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue({
      id: 'mc_1',
      name: 'ketadb_token',
    });
    prisma.mcpCredentialValue.findMany.mockResolvedValue([
      {
        id: 'mcv_mine',
        scope: 'personal',
        ownerId: 'u_a',
        enabled: true,
        expiresAt: null,
        credentialRef: 'encrypted',
        updatedAt: new Date(),
      },
      {
        id: 'mcv_ws',
        scope: 'workspace',
        ownerId: 'ws_a',
        enabled: true,
        expiresAt: null,
        credentialRef: 'encrypted',
        updatedAt: new Date(),
      },
    ]);

    const resolved = await service.resolveForCaller('mc_1', 'u_a', 'ws_a');
    expect(resolved).toEqual(
      expect.objectContaining({
        valueId: 'mcv_mine',
        scope: 'personal',
        plaintext: 'plain-secret',
      }),
    );
  });

  it('resolveForCaller：按 [调用者空间, ws_system] 查询定义与值', async () => {
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue({
      id: 'mc_1',
      name: 'ketadb_token',
    });
    prisma.mcpCredentialValue.findMany.mockResolvedValue([
      {
        id: 'mcv_platform',
        scope: 'platform',
        ownerId: '',
        enabled: true,
        expiresAt: null,
        credentialRef: 'encrypted',
        updatedAt: new Date(),
      },
    ]);

    await service.resolveForCaller('mc_1', 'u_b', 'ws_b');

    expect(prisma.mcpCredentialDefinition.findFirst).toHaveBeenCalledWith({
      where: { id: 'mc_1', workspaceId: { in: ['ws_b', 'ws_system'] } },
    });
    expect(prisma.mcpCredentialValue.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          definitionId: 'mc_1',
          workspaceId: { in: ['ws_b', 'ws_system'] },
        },
      }),
    );
  });

  it('resolveForCaller：定义不在调用者空间/系统空间 → 报错', async () => {
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue(null);
    await expect(
      service.resolveForCaller('mc_1', 'u_b', 'ws_b'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('resolveForCaller：多人 personal 各取各的（按 owner 命中）', async () => {
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue({
      id: 'mc_1',
      name: 'ketadb_token',
    });
    prisma.mcpCredentialValue.findMany.mockResolvedValue([
      {
        id: 'mcv_a',
        scope: 'personal',
        ownerId: 'u_a',
        enabled: true,
        expiresAt: null,
        credentialRef: 'encrypted',
        updatedAt: new Date(),
      },
      {
        id: 'mcv_b',
        scope: 'personal',
        ownerId: 'u_b',
        enabled: true,
        expiresAt: null,
        credentialRef: 'encrypted',
        updatedAt: new Date(),
      },
    ]);

    const resolved = await service.resolveForCaller('mc_1', 'u_b', 'ws_a');
    expect(resolved.valueId).toBe('mcv_b');
  });

  it('resolveForCaller：平台值可被任意空间使用', async () => {
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue({
      id: 'mc_1',
      name: 'ketadb_token',
    });
    prisma.mcpCredentialValue.findMany.mockResolvedValue([
      {
        id: 'mcv_platform',
        scope: 'platform',
        ownerId: '',
        enabled: true,
        expiresAt: null,
        credentialRef: 'encrypted',
        updatedAt: new Date(),
      },
    ]);

    const resolved = await service.resolveForCaller('mc_1', 'u_b', 'ws_b');
    expect(resolved.scope).toBe('platform');
    expect(resolved.valueId).toBe('mcv_platform');
  });

  it('renderTemplates：每个变量独立解析并单次替换', async () => {
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue({
      id: 'mc_1',
      name: 'ketadb_token',
    });
    prisma.mcpCredentialValue.findMany.mockResolvedValue([
      {
        id: 'mcv_ws',
        scope: 'workspace',
        ownerId: 'ws_a',
        enabled: true,
        expiresAt: null,
        credentialRef: 'encrypted',
        updatedAt: new Date(),
      },
    ]);

    const out = await service.renderTemplates(
      { Authorization: 'Bearer {{ token }}', 'X-Extra': 'static' },
      { templateVars: { token: 'mc_1' }, userId: 'u_a', workspaceId: 'ws_a' },
    );
    expect(out.values).toEqual({
      Authorization: 'Bearer plain-secret',
      'X-Extra': 'static',
    });
    expect(out.secrets).toEqual(['plain-secret']);
  });

  it('renderUrlTemplate：URL 中 {{ var }} 渲染并按 encodeURIComponent 编码', async () => {
    prisma.mcpCredentialDefinition.findFirst.mockResolvedValue({
      id: 'mc_1',
      name: 'wecom_key',
    });
    prisma.mcpCredentialValue.findMany.mockResolvedValue([
      {
        id: 'mcv_ws',
        scope: 'workspace',
        ownerId: 'ws_a',
        enabled: true,
        expiresAt: null,
        credentialRef: 'encrypted',
        updatedAt: new Date(),
      },
    ]);
    crypto.decrypt.mockReturnValue('a+b/c=');

    const out = await service.renderUrlTemplate(
      'https://qyapi.weixin.qq.com/mcp/v2/bot/doc?apikey={{ wecom_key }}&x=1',
      {
        templateVars: { wecom_key: 'mc_1' },
        userId: 'u_a',
        workspaceId: 'ws_a',
      },
    );
    expect(out.url).toBe(
      'https://qyapi.weixin.qq.com/mcp/v2/bot/doc?apikey=a%2Bb%2Fc%3D&x=1',
    );
    expect(out.secrets).toEqual(['a+b/c=']);
  });

  it('renderUrlTemplate：无模板变量原样返回且不解析凭证', async () => {
    const out = await service.renderUrlTemplate(
      'https://qyapi.weixin.qq.com/mcp/v2/bot/doc?apikey=static',
      { templateVars: {}, userId: 'u_a', workspaceId: 'ws_a' },
    );
    expect(out).toEqual({
      url: 'https://qyapi.weixin.qq.com/mcp/v2/bot/doc?apikey=static',
      secrets: [],
    });
    expect(prisma.mcpCredentialDefinition.findFirst).not.toHaveBeenCalled();
  });

  it('renderUrlTemplate：URL 中变量未绑定凭证定义 → 400', async () => {
    await expect(
      service.renderUrlTemplate(
        'https://example.com/mcp?apikey={{ missing }}',
        {
          templateVars: {},
          userId: 'u_a',
          workspaceId: 'ws_a',
        },
      ),
    ).rejects.toThrow('未绑定凭证定义');
  });

  it('remove：定义仍被 MCP server 的 templateVars 引用 → 409', async () => {
    prisma.mcpCredentialDefinition.findUnique.mockResolvedValue({
      id: 'mc_1',
      name: 'ketadb_token',
      workspaceId: 'ws_a',
      createdBy: 'u_a',
    });
    prisma.mcpServer.findMany.mockResolvedValue([
      { id: 'ms_1', name: 'ketacli', templateVars: { token: 'mc_1' } },
    ]);

    await expect(
      runWithTenant(requestCtx(), () => service.remove('mc_1', 'u_a')),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
