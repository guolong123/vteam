import {
  ForbiddenException,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { HooksController } from './hooks.controller';
import { HOOK_KIND } from '../triggers/hook.constants';
import { PrismaService } from '../prisma/prisma.service';
import { HookService } from '../triggers/hook.service';
import { CreateHookDto } from './dto/create-hook.dto';

/** 距现在足够远的首次时刻，避开 controller 的 1 分钟下限。 */
const future = () => new Date(Date.now() + 2 * 60 * 1000).toISOString();

const payload = (over: Partial<CreateHookDto> = {}): CreateHookDto => ({
  teamId: 'tm_1',
  targetInstanceId: 'tmm_1',
  wakeText: '每天检查告警闭环情况',
  dueAt: future(),
  repeatIntervalMs: 86_400_000,
  repeatMaxFires: 30,
  ...over,
});

const reqOf = (id: string) => ({ user: { id } }) as never;

describe('HooksController（POST /hooks：UI 创建定时唤醒）', () => {
  let prisma: Record<string, Record<string, jest.Mock>>;
  let hooks: { registerHook: jest.Mock };
  let controller: HooksController;

  beforeEach(() => {
    prisma = {
      user: { findUnique: jest.fn() },
      teamUserMember: {
        findUnique: jest.fn().mockResolvedValue({ id: 'tum_1' }),
      },
      team: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'tm_1', name: '值班团队' }),
      },
      teamMember: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'tmm_1',
          alias: '项目经理-1',
          agent: { name: '项目经理' },
        }),
      },
      session: { findFirst: jest.fn().mockResolvedValue({ id: 's_1' }) },
      chatChannel: { findFirst: jest.fn().mockResolvedValue({ id: 'c_1' }) },
      trigger: { findUnique: jest.fn().mockResolvedValue({ id: 'tmr_1' }) },
    };
    hooks = {
      registerHook: jest.fn(async () => ({
        id: 'hks_1',
        status: 'pending',
        kind: HOOK_KIND.TIME,
        dueAt: new Date(),
        expiresAt: new Date(),
      })),
    };
    controller = new HooksController(
      prisma as unknown as PrismaService,
      hooks as unknown as HookService,
    );
  });

  it('成员非本团队 → 403 HOOK_FORBIDDEN，不落 hook', async () => {
    prisma.user.findUnique.mockResolvedValue({
      enabled: true,
      role: { permissions: {} },
    });
    prisma.teamUserMember.findUnique.mockResolvedValue(null);

    await expect(
      controller.create(payload(), reqOf('u_member')),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'HOOK_FORBIDDEN' }),
    });
    expect(hooks.registerHook).not.toHaveBeenCalled();
  });

  it('admin 跨团队创建周期 hook → 参数透传（scope=team / target / repeat）', async () => {
    prisma.user.findUnique.mockResolvedValue({
      enabled: true,
      role: { permissions: { all: true } },
    });
    prisma.teamUserMember.findUnique.mockResolvedValue(null);

    const out = await controller.create(payload(), reqOf('u_admin'));

    expect(hooks.registerHook).toHaveBeenCalledTimes(1);
    const input = hooks.registerHook.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(input['scopeType']).toBe('team');
    expect(input['scopeId']).toBe('tm_1');
    expect(input['ownerInstanceId']).toBe('tmm_1');
    expect(input['kind']).toBe(HOOK_KIND.TIME);
    expect(input['repeatIntervalMs']).toBe(86_400_000);
    expect(input['repeatMaxFires']).toBe(30);
    expect((input['target'] as Record<string, string>)['channelId']).toBe(
      'c_1',
    );
    expect(out).toMatchObject({
      hookId: 'hks_1',
      triggerId: 'tmr_1',
      teamName: '值班团队',
      targetName: '项目经理-1',
    });
  });

  it('团队无群聊频道 → 404 HOOK_CHANNEL_NOT_FOUND', async () => {
    prisma.user.findUnique.mockResolvedValue({
      enabled: true,
      role: { permissions: { all: true } },
    });
    prisma.chatChannel.findFirst.mockResolvedValue(null);

    await expect(
      controller.create(payload(), reqOf('u_admin')),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(hooks.registerHook).not.toHaveBeenCalled();
  });

  it('首次时刻太近 → 400 HOOK_DUE_TOO_SOON', async () => {
    prisma.user.findUnique.mockResolvedValue({
      enabled: true,
      role: { permissions: { all: true } },
    });

    await expect(
      controller.create(
        payload({ dueAt: new Date(Date.now() + 1000).toISOString() }),
        reqOf('u_admin'),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(hooks.registerHook).not.toHaveBeenCalled();
  });

  it('目标席位不属团队 → 403 HOOK_TARGET_FORBIDDEN', async () => {
    prisma.user.findUnique.mockResolvedValue({
      enabled: true,
      role: { permissions: { all: true } },
    });
    prisma.teamMember.findFirst.mockResolvedValue(null);

    await expect(
      controller.create(payload(), reqOf('u_admin')),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(hooks.registerHook).not.toHaveBeenCalled();
  });

  it('目标席位无绑定会话 → 400 HOOK_TARGET_NO_SESSION（避免创建即失效的任务）', async () => {
    prisma.user.findUnique.mockResolvedValue({
      enabled: true,
      role: { permissions: { all: true } },
    });
    prisma.session.findFirst.mockResolvedValue(null);

    await expect(
      controller.create(payload(), reqOf('u_admin')),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'HOOK_TARGET_NO_SESSION' }),
    });
    expect(hooks.registerHook).not.toHaveBeenCalled();
  });
});
