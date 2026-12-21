import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ExternalQuestionLedgerService,
  clip,
} from './external-question-ledger.service';
import { WorkerDispatcher } from './worker-dispatcher';

/** 到期扫描周期 env（ms；0/负值 = 关闭周期，仅手动触发）。 */
export const EXTERNAL_QUESTION_SWEEP_INTERVAL_ENV =
  'EXTERNAL_QUESTION_SWEEP_INTERVAL_MS';
export const EXTERNAL_QUESTION_SWEEP_INTERVAL_DEFAULT = 60_000;
/** 单轮扫描上限（防一次过期洪峰把进程拖住）。 */
export const EXTERNAL_QUESTION_SWEEP_BATCH = 20;

/**
 * 待应答账本的到期催办（问题 2 的闭环）。
 *
 * 周期扫描 external_questions 的到期 pending 行：
 * - 未达催办上限 → 经 WorkerDispatcher.dispatchAgentMention（kind=nudge，节流豁免）
 *   定向提醒应答席位，然后计数 +1、顺延一个窗口；
 * - 达上限 → 置 expired（不再打扰，保留审计）。
 *
 * 为何独立成类：WorkerDispatcher 需要注入账本（清单注入），账本不能再反向依赖
 * dispatcher；本类同时依赖两者，处于依赖链末端，无环。
 *
 * 派发失败（终态任务/主成员缺失等）也只推进计数：账本不是派发保证，反复重试
 * 同一行只会变成催办风暴；expired 后由清单与人工兜底。
 */
@Injectable()
export class ExternalQuestionNudgeHandler
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(ExternalQuestionNudgeHandler.name);
  private timer: NodeJS.Timeout | null = null;
  private sweepInFlight = false;

  constructor(
    private readonly ledger: ExternalQuestionLedgerService,
    private readonly dispatcher: WorkerDispatcher,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    const raw = Number(this.config.get(EXTERNAL_QUESTION_SWEEP_INTERVAL_ENV));
    const intervalMs =
      Number.isFinite(raw) && raw >= 0
        ? Math.floor(raw)
        : EXTERNAL_QUESTION_SWEEP_INTERVAL_DEFAULT;
    if (intervalMs <= 0) return; // 显式关闭（测试/精简装配）
    this.timer = setInterval(() => void this.sweep(), intervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 单轮扫描（幂等；重入护栏防重叠 tick）。 */
  async sweep(
    now: Date = new Date(),
  ): Promise<{ nudged: number; expired: number }> {
    if (this.sweepInFlight) return { nudged: 0, expired: 0 };
    this.sweepInFlight = true;
    let nudged = 0;
    let expired = 0;
    try {
      const rows = await this.ledger.dueForNudge(
        now,
        EXTERNAL_QUESTION_SWEEP_BATCH,
      );
      const maxNudges = this.ledger.maxNudges();
      for (const row of rows) {
        if (row.nudgeCount >= maxNudges) {
          await this.ledger.markExpired(row.id, now);
          expired += 1;
          continue;
        }
        const attempt = row.nudgeCount + 1;
        const text =
          `【待答提醒·第${attempt}次】企微用户「${row.senderName}」的消息还没有得到回复：` +
          `[${row.messageId}] ${clip(row.bodyPreview, 160)}\n` +
          `请用 vteam_wecom_reply 答复该用户：正文带上消息 id（${row.messageId}）` +
          `或传 replyToUser="${row.senderName}"，答复后该条自动销账。` +
          `若已答复/无需答复，请忽略本提醒。`;
        try {
          await this.dispatcher.dispatchAgentMention({
            teamId: row.teamId,
            channelId: row.channelId,
            targetInstanceId: row.toInstanceId,
            kind: 'nudge',
            text,
          });
          nudged += 1;
        } catch (err) {
          this.logger.warn(
            `催办派发失败 id=${row.id} team=${row.teamId} to=${row.toInstanceId}（推进计数）: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        await this.ledger.markNudged(row.id, now);
      }
    } finally {
      this.sweepInFlight = false;
    }
    return { nudged, expired };
  }
}
