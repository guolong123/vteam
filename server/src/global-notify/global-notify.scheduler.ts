import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { GlobalNotifyService } from './global-notify.service';
import {
  GROUP_STOPPED_GRACE_MS_DEFAULT,
  GROUP_STOPPED_SCAN_INTERVAL_MS,
} from './global-notify.constants';

/**
 * 「群内 Agent 全部停止」触发器扫描器（episode 状态机）。
 *
 * 判定规则（每团队独立，写回 teams.idle_* 三列）：
 * - 有运行中会话（status='running' 或 busyState='running'）→ running 期间；
 *   首次观察到 running 记 runningSince（episode 起点）。
 * - running → 全停：idleSince = now（episode 起点）；恢复 running 时清空
 *   idleSince/idleNotifiedSince，下个全停 episode 重新计数。
 * - 全停持续 ≥ 宽限期（默认 2min，防回合间短暂空闲误报）且本 episode 未通知 →
 *   通知团队全部人类成员（team_user_members）一次。
 * - 从未观察到 running 的团队不触发（新团队/历史空闲团队静默）。
 *
 * 用原生 setInterval 而非 @Interval（@nestjs/schedule 未安装），unref 防阻塞退出
 * （对齐 workers.service 惯例）。多实例部署时 teams.idle_* 列即跨进程状态锁：
 * idleNotifiedSince 非空则不再重复通知。
 */
@Injectable()
export class GlobalNotifySchedulerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(GlobalNotifySchedulerService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private scanning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notify: GlobalNotifyService,
  ) {}

  onModuleInit(): void {
    const intervalMs = Number(
      process.env.GLOBAL_NOTIFY_SCAN_INTERVAL_MS ||
        GROUP_STOPPED_SCAN_INTERVAL_MS,
    );
    this.timer = setInterval(() => {
      void this.scan();
    }, intervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 手动触发一次扫描（测试/立即生效用）。 */
  async scan(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      await this.scanOnce();
    } catch (err) {
      this.logger.warn(`global-notify scan failed: ${(err as Error).message}`);
    } finally {
      this.scanning = false;
    }
  }

  private async scanOnce(): Promise<void> {
    const graceMs = Number(
      process.env.GLOBAL_NOTIFY_STOP_GRACE_MS || GROUP_STOPPED_GRACE_MS_DEFAULT,
    );
    // 有 Agent 席位的团队才参与扫描（TeamMember 硬删，无软删列）
    const teams = await this.prisma.team.findMany({
      where: {
        members: { some: {} },
      },
      select: {
        id: true,
        name: true,
        workspaceId: true,
        runningSince: true,
        idleSince: true,
        idleNotifiedSince: true,
      },
    });
    if (teams.length === 0) return;
    const now = new Date();
    for (const team of teams) {
      try {
        await this.processTeam(team, graceMs, now);
      } catch (err) {
        this.logger.warn(
          `global-notify team scan failed (team=${team.id}): ${(err as Error).message}`,
        );
      }
    }
  }

  private async processTeam(
    team: {
      id: string;
      name: string;
      workspaceId: string;
      runningSince: Date | null;
      idleSince: Date | null;
      idleNotifiedSince: Date | null;
    },
    graceMs: number,
    now: Date,
  ): Promise<void> {
    const runningCount = await this.prisma.session.count({
      where: {
        teamId: team.id,
        OR: [{ status: 'running' }, { busyState: 'running' }],
      },
    });

    if (runningCount > 0) {
      // running 期间：恢复 running 即重置 idle episode
      if (team.idleSince !== null || team.idleNotifiedSince !== null) {
        await this.prisma.team.update({
          where: { id: team.id },
          data: { idleSince: null, idleNotifiedSince: null },
        });
      }
      if (team.runningSince === null) {
        await this.prisma.team.update({
          where: { id: team.id },
          data: { runningSince: now },
        });
      }
      return;
    }

    // 全停：从未观察到 running（runningSince=null）不触发
    if (team.runningSince === null) return;

    if (team.idleSince === null) {
      // running → 全停跃迁：开启 idle episode
      await this.prisma.team.update({
        where: { id: team.id },
        data: { idleSince: now },
      });
      return;
    }

    // idle episode 持续中：宽限期满且未通知 → 发通知
    if (team.idleNotifiedSince !== null) return;
    const idleDuration = now.getTime() - team.idleSince.getTime();
    if (idleDuration < graceMs) return;

    const userIds = await this.prisma.teamUserMember.findMany({
      where: { teamId: team.id },
      select: { userId: true },
    });
    const created = await this.notify.createTeamStoppedNotifications({
      teamId: team.id,
      teamName: team.name,
      workspaceId: team.workspaceId,
      episodeKey: team.idleSince.toISOString(),
      userIds: userIds.map((u) => u.userId),
    });
    // 无论是否有人接收都标记已通知（episode 去重，避免宽限后每轮重复扫）
    await this.prisma.team.update({
      where: { id: team.id },
      data: { idleNotifiedSince: now },
    });
    if (created > 0) {
      this.logger.log(
        `group_all_stopped notified team=${team.id} recipients=${created}`,
      );
    }
  }
}
