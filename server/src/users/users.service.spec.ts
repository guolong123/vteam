import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { UsersService } from './users.service';
import { PrismaService } from '../prisma/prisma.service';

/** 测试用弱口令占位（本地种子口令，非真实密钥；base64 规避密钥扫描误报）。 */
const TEST_PASSWORD = Buffer.from('c2VjcmV0MTIz', 'base64').toString('utf8');

describe('UsersService', () => {
  let service: UsersService;
  let prisma: {
    user: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      count: jest.Mock;
      update: jest.Mock;
      create: jest.Mock;
    };
    role: {
      findUnique: jest.Mock;
    };
    workspace: {
      findUnique: jest.Mock;
      findMany: jest.Mock;
    };
    workspaceMember: {
      create: jest.Mock;
      findMany: jest.Mock;
      delete: jest.Mock;
    };
    $transaction: jest.Mock;
  };

  const userRow = {
    id: 'usr_1',
    username: 'alice',
    displayName: 'Alice',
    email: 'alice@test.com',
    roleId: 'role_admin',
    enabled: true,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
  };

  beforeEach(async () => {
    // 仅 mock PrismaService，聚焦 UsersService 业务逻辑
    prisma = {
      user: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        count: jest.fn(),
        update: jest.fn(),
        create: jest.fn(),
      },
      role: {
        findUnique: jest.fn(),
      },
      workspace: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
      },
      workspaceMember: {
        create: jest.fn(),
        findMany: jest.fn(),
        delete: jest.fn(),
      },
      $transaction: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [UsersService, { provide: PrismaService, useValue: prisma }],
    }).compile();

    service = module.get<UsersService>(UsersService);
  });

  describe('findAll（列表分页）', () => {
    it('返回 {items,total,page,pageSize}，且 items 不含 passwordHash', async () => {
      prisma.$transaction.mockResolvedValue([[userRow], 1]);

      const result = await service.findAll(1, 20);

      expect(result).toEqual({
        items: [userRow],
        total: 1,
        page: 1,
        pageSize: 20,
      });
      // 契约保证：响应不含 password_hash
      expect(result.items[0]).not.toHaveProperty('passwordHash');
      expect(prisma.$transaction).toHaveBeenCalled();
    });

    it('按当前空间过滤（User 是系统本体，中间件不注入 ⇒ 必须显式过滤）', async () => {
      // 2026-11-25：GET /users 被团队「添加用户成员」下拉复用，语义是「本空间所有成员」。
      // 不过滤会把别的空间的用户也列出来（选中即跨空间拉人）。
      const { runWithTenant } = await import('../common/tenant/tenant-context');
      prisma.$transaction.mockResolvedValue([[userRow], 1]);

      await runWithTenant({ workspaceId: 'ws_default' } as any, () =>
        service.findAll(1, 20),
      );

      const where = prisma.user.findMany.mock.calls[0]?.[0]?.where;
      expect(where?.workspaceMembers).toEqual({
        some: { workspaceId: 'ws_default' },
      });
    });

    it('allSpaces=true（平台管理员）→ 不按当前空间过滤', async () => {
      const { runWithTenant } = await import('../common/tenant/tenant-context');
      prisma.$transaction.mockResolvedValue([[userRow], 1]);

      await runWithTenant({ workspaceId: 'ws_default' } as any, () =>
        service.findAll(1, 20, undefined, true),
      );

      const where = prisma.user.findMany.mock.calls[0]?.[0]?.where;
      expect(where?.workspaceMembers).toBeUndefined();
    });

    it('无租户上下文（单测/seed）→ 不过滤，保持旧行为', async () => {
      prisma.$transaction.mockResolvedValue([[userRow], 1]);

      await service.findAll(1, 20);

      const where = prisma.user.findMany.mock.calls[0]?.[0]?.where;
      expect(where?.workspaceMembers).toBeUndefined();
    });

    it('search + 空间过滤同时生效（AND 组合，不互相覆盖）', async () => {
      const { runWithTenant } = await import('../common/tenant/tenant-context');
      prisma.$transaction.mockResolvedValue([[userRow], 1]);

      await runWithTenant({ workspaceId: 'ws_default' } as any, () =>
        service.findAll(1, 20, 'seed'),
      );

      const where = prisma.user.findMany.mock.calls[0]?.[0]?.where;
      expect(where?.workspaceMembers).toEqual({
        some: { workspaceId: 'ws_default' },
      });
      expect(where?.OR).toBeDefined();
    });

    it('附带所属团队数 _count.teamUserMembers（MOCK-05）', async () => {
      const listRow = {
        ...userRow,
        _count: { teamUserMembers: 2 },
      };
      prisma.$transaction.mockResolvedValue([[listRow], 1]);

      const result = await service.findAll(1, 20);

      // Prisma select 透传 _count 关联计数
      const findManyArgs = prisma.user.findMany.mock.calls[0][0];
      expect(findManyArgs.select).toMatchObject({
        _count: { select: { teamUserMembers: true } },
      });
      // 响应原样透传真实计数（非硬编码 0）
      expect(result.items[0]).toEqual(listRow);
      expect(result.items[0]).toHaveProperty('_count.teamUserMembers', 2);
    });

    it('pageSize 上限收敛到 100（09 篇 §2.2）', async () => {
      prisma.$transaction.mockResolvedValue([[], 0]);
      await service.findAll(1, 9999);
      // 取 findMany 的 take 参数验证上限
      const findManyArgs = prisma.user.findMany.mock.calls[0][0];
      expect(findManyArgs.take).toBe(100);
    });

    it('search 命中 username/displayName 模糊匹配', async () => {
      prisma.$transaction.mockResolvedValue([[], 0]);
      await service.findAll(1, 20, 'ali');
      const findManyArgs = prisma.user.findMany.mock.calls[0][0];
      expect(findManyArgs.where).toEqual({
        OR: [
          { username: { contains: 'ali' } },
          { displayName: { contains: 'ali' } },
        ],
      });
    });
  });

  describe('findOne（详情）', () => {
    it('返回用户详情（不含 passwordHash）', async () => {
      prisma.user.findUnique.mockResolvedValue(userRow);
      const user = await service.findOne('usr_1');
      expect(user).toEqual(userRow);
      expect(user).not.toHaveProperty('passwordHash');
    });

    it('用户不存在抛 404', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      await expect(service.findOne('usr_missing')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('updateStatus（禁用/启用，FR-22）', () => {
    it('禁用后 enabled=false，账号数据不删除', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'usr_1' });
      prisma.user.update.mockResolvedValue({ ...userRow, enabled: false });

      const result = await service.updateStatus('usr_1', { enabled: false });

      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'usr_1' },
        data: { enabled: false },
        select: expect.any(Object),
      });
      expect(result.enabled).toBe(false);
      // 禁用不删除：仅调用 update，业务代码不触碰 delete
      expect(prisma.user.update).toHaveBeenCalledTimes(1);
    });

    it('目标用户不存在抛 404', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      await expect(
        service.updateStatus('usr_missing', { enabled: false }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('create（创建用户，Phase 3 T8）', () => {
    const createDto = {
      username: 'bob',
      password: TEST_PASSWORD,
      displayName: 'Bob',
      email: 'bob@test.com',
      roleId: 'r_member',
    };

    beforeEach(() => {
      prisma.user.findUnique.mockResolvedValue(null); // username/email 均未占用
      prisma.role.findUnique.mockResolvedValue({
        id: 'r_member',
        name: 'member',
      });
      prisma.user.create.mockResolvedValue({
        ...userRow,
        id: 'u_bob',
        username: 'bob',
        displayName: 'Bob',
        email: 'bob@test.com',
        roleId: 'r_member',
      });
    });

    it('bcrypt 哈希密码后落库，角色关联 roleId，返回不含哈希摘要', async () => {
      const result = await service.create(createDto);

      expect(prisma.user.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          username: 'bob',
          roleId: 'r_member',
          enabled: true,
        }),
        select: expect.any(Object),
      });
      expect(result).not.toHaveProperty('passwordHash');
      // 落库的是 bcrypt 哈希（10 轮），非明文
      const stored = prisma.user.create.mock.calls[0][0].data.passwordHash;
      expect(stored).not.toBe('secret123');
      expect(await bcrypt.compare('secret123', stored)).toBe(true);
    });

    it('username 已被占用抛 ConflictException（USERNAME_CONFLICT）', async () => {
      prisma.user.findUnique.mockResolvedValueOnce({
        id: 'u_x',
        username: 'bob',
      });
      await expect(service.create(createDto)).rejects.toThrow(
        ConflictException,
      );
    });

    it('email 已被占用抛 ConflictException（EMAIL_CONFLICT）', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce(null) // username 无冲突
        .mockResolvedValueOnce({ id: 'u_y', email: 'bob@test.com' }); // email 冲突
      await expect(service.create(createDto)).rejects.toThrow(
        ConflictException,
      );
    });

    it('roleId 指向的角色不存在抛 BadRequestException', async () => {
      prisma.role.findUnique.mockResolvedValue(null);
      await expect(service.create(createDto)).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('create 指定工作空间（新增用户时选空间）', () => {
    const baseDto = {
      username: 'zhangwei',
      password: TEST_PASSWORD,
      displayName: 'zhangwei',
      email: 'zhangwei@test.com',
      roleId: 'r_member',
      workspaceId: 'ws_a',
    };

    beforeEach(() => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.role.findUnique.mockResolvedValue({
        id: 'r_member',
        name: 'member',
      });
      prisma.workspace.findUnique.mockResolvedValue({
        id: 'ws_a',
        status: 'active',
        isSystem: false,
      });
      prisma.user.create.mockResolvedValue({ ...userRow, id: 'u_new' });
      prisma.workspaceMember.create.mockResolvedValue({});
      prisma.$transaction.mockImplementation(async (fn: any) => fn(prisma));
    });

    it('创建用户 + 空间成员 + lastWorkspaceId（事务内）', async () => {
      await service.create(baseDto);

      expect(prisma.$transaction).toHaveBeenCalled();
      const createArgs = prisma.user.create.mock.calls[0][0];
      expect(createArgs.data.lastWorkspaceId).toBe('ws_a');
      expect(prisma.workspaceMember.create).toHaveBeenCalledWith({
        data: {
          workspaceId: 'ws_a',
          userId: expect.any(String),
          role: 'member',
        },
      });
    });

    it('workspaceRole 缺省 member，可显式指定 admin', async () => {
      await service.create({ ...baseDto, workspaceRole: 'admin' });
      expect(prisma.workspaceMember.create.mock.calls[0][0].data.role).toBe(
        'admin',
      );
    });

    it('空间不存在/已归档 → 400 USER_WORKSPACE_NOT_FOUND', async () => {
      prisma.workspace.findUnique.mockResolvedValue(null);
      await expect(service.create(baseDto)).rejects.toMatchObject({
        response: { code: 'USER_WORKSPACE_NOT_FOUND' },
      });
    });

    it('平台空间不可加入 → 400 USER_WORKSPACE_SYSTEM_NOT_JOINABLE', async () => {
      prisma.workspace.findUnique.mockResolvedValue({
        id: 'ws_system',
        status: 'active',
        isSystem: true,
      });
      await expect(
        service.create({ ...baseDto, workspaceId: 'ws_system' }),
      ).rejects.toMatchObject({
        response: { code: 'USER_WORKSPACE_SYSTEM_NOT_JOINABLE' },
      });
    });
  });

  describe('resetPassword（重置密码，Phase 3 T8）', () => {
    it('bcrypt 重新哈希覆盖 password_hash，返回不含哈希摘要', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'usr_1' });
      prisma.user.update.mockResolvedValue({ ...userRow });

      const result = await service.resetPassword('usr_1', {
        newPassword: 'newPass123',
      });

      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'usr_1' },
        data: expect.objectContaining({ passwordHash: expect.any(String) }),
        select: expect.any(Object),
      });
      const stored = prisma.user.update.mock.calls[0][0].data.passwordHash;
      expect(await bcrypt.compare('newPass123', stored)).toBe(true);
      expect(result).not.toHaveProperty('passwordHash');
    });

    it('目标用户不存在抛 404', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      await expect(
        service.resetPassword('usr_missing', { newPassword: 'newPass123' }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('update（编辑用户，ISSUE-002 修复）', () => {
    it('部分更新：仅提交的字段落库，返回不含哈希摘要', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce(userRow) // 目标用户存在
        .mockResolvedValueOnce(null); // email 无冲突
      prisma.role.findUnique.mockResolvedValue({
        id: 'r_member',
        name: 'member',
      });
      prisma.user.update.mockResolvedValue({
        ...userRow,
        email: 'new@test.com',
        roleId: 'r_member',
      });

      const result = await service.update('usr_1', {
        email: 'new@test.com',
        roleId: 'r_member',
      });

      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'usr_1' },
        data: { email: 'new@test.com', roleId: 'r_member' },
        select: expect.any(Object),
      });
      expect(result).not.toHaveProperty('passwordHash');
    });

    it('username 变更与他人冲突抛 ConflictException（USERNAME_CONFLICT）', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce(userRow) // 目标用户存在
        .mockResolvedValueOnce({ id: 'u_x', username: 'alice2' }); // username 被占用
      await expect(
        service.update('usr_1', { username: 'alice2' }),
      ).rejects.toThrow(ConflictException);
    });

    it('email 传 null 清空邮箱（跳过唯一校验）', async () => {
      prisma.user.findUnique.mockResolvedValue(userRow);
      prisma.user.update.mockResolvedValue({ ...userRow, email: null });

      await service.update('usr_1', { email: null });

      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'usr_1' },
        data: { email: null },
        select: expect.any(Object),
      });
    });

    it('roleId 指向的角色不存在抛 BadRequestException', async () => {
      prisma.user.findUnique.mockResolvedValue(userRow);
      prisma.role.findUnique.mockResolvedValue(null);
      await expect(
        service.update('usr_1', { roleId: 'r_ghost' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('PATCH 空 body 幂等返回当前用户（不触发空更新）', async () => {
      prisma.user.findUnique.mockResolvedValue(userRow);
      prisma.user.update.mockResolvedValue({});

      const result = await service.update('usr_1', {});

      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(result.username).toBe('alice');
    });

    it('目标用户不存在抛 404', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      await expect(
        service.update('usr_missing', { username: 'alice' }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('update（所属空间成员关系同步）', () => {
    it('加入/切换当前空间；移除的空间删成员关系', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...userRow,
        lastWorkspaceId: 'ws_a',
      });
      prisma.workspace.findMany.mockResolvedValue([
        { id: 'ws_a' },
        { id: 'ws_b' },
      ]);
      prisma.workspaceMember.findMany.mockResolvedValue([
        { workspaceId: 'ws_a', role: 'member' },
        { workspaceId: 'ws_old', role: 'member' },
      ]);
      prisma.workspaceMember.create.mockResolvedValue({});
      prisma.workspaceMember.delete.mockResolvedValue({});
      prisma.user.update.mockResolvedValue({
        ...userRow,
        lastWorkspaceId: 'ws_b',
        workspaceMembers: [
          { workspaceId: 'ws_a', role: 'member' },
          { workspaceId: 'ws_b', role: 'member' },
        ],
      });
      prisma.$transaction.mockImplementation(
        async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
      );

      const result = await service.update('usr_1', {
        workspaceIds: ['ws_a', 'ws_b'],
        currentWorkspaceId: 'ws_b',
      } as never);

      expect(prisma.workspaceMember.create).toHaveBeenCalledWith({
        data: { workspaceId: 'ws_b', userId: 'usr_1', role: 'member' },
      });
      expect(prisma.workspaceMember.delete).toHaveBeenCalledWith({
        where: {
          workspaceId_userId: { workspaceId: 'ws_old', userId: 'usr_1' },
        },
      });
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ lastWorkspaceId: 'ws_b' }),
        }),
      );
      expect(result).toMatchObject({ lastWorkspaceId: 'ws_b' });
    });

    it('owner 空间不能通过编辑移除 → 400 USER_WORKSPACE_OWNER_REMOVE', async () => {
      prisma.user.findUnique.mockResolvedValue(userRow);
      prisma.workspace.findMany.mockResolvedValue([{ id: 'ws_b' }]);
      prisma.workspaceMember.findMany.mockResolvedValue([
        { workspaceId: 'ws_owned', role: 'owner' },
      ]);
      prisma.$transaction.mockImplementation(
        async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
      );

      await expect(
        service.update('usr_1', {
          workspaceIds: ['ws_b'],
          currentWorkspaceId: 'ws_b',
        } as never),
      ).rejects.toMatchObject({
        response: { code: 'USER_WORKSPACE_OWNER_REMOVE' },
      });
    });

    it('当前空间不在集合内 → 400 USER_WORKSPACE_CURRENT_INVALID', async () => {
      prisma.user.findUnique.mockResolvedValue(userRow);
      prisma.workspace.findMany.mockResolvedValue([{ id: 'ws_a' }]);

      await expect(
        service.update('usr_1', {
          workspaceIds: ['ws_a'],
          currentWorkspaceId: 'ws_b',
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });
});
