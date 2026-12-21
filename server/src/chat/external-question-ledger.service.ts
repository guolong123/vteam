import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { IdGeneratorService } from '../common/id-generator';
import { resyncIdPrefix } from '../common/id-resync';
import { extractReferencedMessageIds } from './message-receipts.service';

/** 主键前缀（eq_；resyncIdPrefix 续号用，防重启后主键冲突）。 */
export const EXTERNAL_QUESTION_ID_PREFIX = 'eq';

/**
 * 外部用户待应答账本（问题 2：企微多人并发漏答）。
 *
 * 与 MessageReceiptsService 的分工：
 * - message_receipts：Agent↔Agent 派发债（from=派发者、to=执行者）→ fan-out drain；
 * - external_questions：外部用户→应答席位的「还没回」债 → 清单注入与到期催办。
 *
 * 销账依据（用户要求，仅此两种）：
 * 1. 回复正文**精确引用**入站消息 id（m_ 前缀 token，复用回执域同一解析器）；
 * 2. 回复**显式标注**发送者（vteam_wecom_reply 的 replyToUser = 展示名/userid）。
 *
 * 到期未销：催办（每行最多 maxNudges 次，每次顺延一个超时窗口），耗尽转 expired。
 * 本服务只做数据面（记账/查询/销账/到期推进），催办派发在
 * ExternalQuestionNudgeHandler（依赖 WorkerDispatcher，避免与本服务成环）。
 */
@Injectable()
export class ExternalQuestionLedgerService implements OnModuleInit {
  private readonly logger = new Logger(ExternalQuestionLedgerService.name);

  /** 首次到期与每次催办顺延的窗口（分钟）。 */
  static readonly DEFAULT_TIMEOUT_MIN = 10;
  /** 每行最多自动催办次数。 */
  static readonly DEFAULT_MAX_NUDGES = 3;
  static readonly TIMEOUT_ENV = 'EXTERNAL_QUESTION_TIMEOUT_MIN';
  static readonly MAX_NUDGES_ENV = 'EXTERNAL_QUESTION_MAX_NUDGES';

  constructor(
    private readonly prisma: PrismaService,
    private readonly idGen: IdGeneratorService,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    await resyncIdPrefix(
      (this.prisma as any).externalQuestion,
      EXTERNAL_QUESTION_ID_PREFIX,
      this.idGen,
    );
  }

  /** 到期窗口 ms（env 覆盖；非法值回落缺省）。 */
  timeoutMs(): number {
    const raw = Number(
      this.config.get(ExternalQuestionLedgerService.TIMEOUT_ENV),
    );
    const min =
      Number.isFinite(raw) && raw > 0
        ? Math.floor(raw)
        : ExternalQuestionLedgerService.DEFAULT_TIMEOUT_MIN;
    return min * 60_000;
  }

  /** 每行催办上限（env 覆盖；非法值回落缺省）。 */
  maxNudges(): number {
    const raw = Number(
      this.config.get(ExternalQuestionLedgerService.MAX_NUDGES_ENV),
    );
    return Number.isFinite(raw) && raw >= 0
      ? Math.floor(raw)
      : ExternalQuestionLedgerService.DEFAULT_MAX_NUDGES;
  }

  /**
   * 入账：一条外部入站消息被派发给某席位后调用（入站成功落库、triggers 已派发）。
   *
   * 幂等：dedupKey = `<messageId>|<toInstanceId>` 唯一；并发/重投撞 P2002 视为已记
   * 账直接返回 null（不更新既有行，保留首次的 sender 与到期时刻）。
   */
  async recordInbound(input: {
    teamId: string;
    channelId: string;
    messageId: string;
    toInstanceId: string;
    senderName: string;
    /** eu_ 目录指针（沉淀成功时）；决定 senderKey 的稳定优先级。 */
    externalUserId?: string | null;
    /** 渠道稳定 userid（企微 userid），目录缺失时作为第二优先键。 */
    externalUserIdRaw?: string | null;
    externalChatId?: string | null;
    bodyPreview: string;
  }): Promise<string | null> {
    const senderName = (input.senderName ?? '').trim();
    const senderKey =
      input.externalUserId?.trim() ||
      (input.externalUserIdRaw?.trim()
        ? `id:${input.externalUserIdRaw.trim()}`
        : `name:${senderName || 'unknown'}`);
    try {
      const row = await (this.prisma as any).externalQuestion.create({
        data: {
          id: await this.idGen.nextId(EXTERNAL_QUESTION_ID_PREFIX),
          teamId: input.teamId,
          channelId: input.channelId,
          messageId: input.messageId,
          toInstanceId: input.toInstanceId,
          senderKey,
          senderName: senderName || senderKey,
          externalUserId: input.externalUserId ?? null,
          externalChatId: input.externalChatId ?? null,
          bodyPreview: clip(input.bodyPreview, 280),
          status: 'pending',
          expiresAt: new Date(Date.now() + this.timeoutMs()),
          dedupKey: `${input.messageId}|${input.toInstanceId}`,
        },
        select: { id: true },
      });
      return row.id as string;
    } catch (err) {
      if ((err as { code?: string })?.code === 'P2002') {
        return null; // 同一入站同一声席重复投递：已记账
      }
      this.logger.warn(
        `入账失败 team=${input.teamId} message=${input.messageId} to=${input.toInstanceId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  /** 待答清单（按到达顺序；limit 缺省 10）。 */
  async listPending(input: {
    teamId?: string | null;
    channelId?: string | null;
    toInstanceId?: string | null;
    limit?: number;
  }): Promise<
    Array<{
      id: string;
      messageId: string;
      senderName: string;
      bodyPreview: string;
      createdAt: Date;
    }>
  > {
    try {
      return await (this.prisma as any).externalQuestion.findMany({
        where: {
          status: 'pending',
          ...(input.teamId ? { teamId: input.teamId } : {}),
          ...(input.channelId ? { channelId: input.channelId } : {}),
          ...(input.toInstanceId ? { toInstanceId: input.toInstanceId } : {}),
        },
        orderBy: { createdAt: 'asc' },
        take: input.limit ?? 10,
        select: {
          id: true,
          messageId: true,
          senderName: true,
          bodyPreview: true,
          createdAt: true,
        },
      });
    } catch (err) {
      this.logger.debug(
        `读取待答清单失败（按空清单继续分派）: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return []; // 注入是增强：账本读错不阻断分派
    }
  }

  /**
   * 销账：解析一条成功的企微回复。
   *
   * - 正文中出现精确消息 id → 只销对应行（reason=quoted，最优先、最精确）；
   * - 传了 replyToUser → 再销该发送者**最早一条**待答（reason=named）；一次只销一条，
   *   同一人连发多条时宁可下次再催，也不假设一句回复覆盖全部。
   *
   * 只按 teamId 限定（回复镜像落群聊、入站可能在成员 DM，按频道限定会销不掉）。
   */
  async settleByReply(input: {
    teamId?: string | null;
    responderInstanceId: string;
    text: string;
    replyToUser?: string | null;
    answeredMessageId?: string | null;
  }): Promise<{ settled: number }> {
    const teamWhere = input.teamId ? { teamId: input.teamId } : {};
    // 只销应答者自己的账：@all 时同一条入站会给每个席位各记一行，
    // 某席位的一句回复不能替其他席位销账。
    const seatWhere = { toInstanceId: input.responderInstanceId };
    const now = new Date();
    let settled = 0;
    const refs = extractReferencedMessageIds(input.text ?? '');
    if (refs.length > 0) {
      try {
        const res = await (this.prisma as any).externalQuestion.updateMany({
          where: {
            ...teamWhere,
            ...seatWhere,
            messageId: { in: refs },
            status: 'pending',
          },
          data: {
            status: 'answered',
            settledReason: 'quoted',
            answeredMessageId: input.answeredMessageId ?? null,
            settledAt: now,
          },
        });
        settled += Number(res?.count ?? 0);
      } catch (err) {
        this.logger.warn(
          `引用销账失败 team=${input.teamId ?? '-'}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    const target = input.replyToUser?.trim();
    if (target) {
      try {
        const row = await (this.prisma as any).externalQuestion.findFirst({
          where: {
            ...teamWhere,
            ...seatWhere,
            status: 'pending',
            OR: [
              { senderName: target },
              { senderKey: target },
              { senderKey: `id:${target}` },
              { senderKey: `name:${target}` },
            ],
          },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        });
        if (row) {
          await (this.prisma as any).externalQuestion.update({
            where: { id: row.id },
            data: {
              status: 'answered',
              settledReason: 'named',
              answeredMessageId: input.answeredMessageId ?? null,
              settledAt: now,
            },
          });
          settled += 1;
        }
      } catch (err) {
        this.logger.warn(
          `对象销账失败 team=${input.teamId ?? '-'} user=${target}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return { settled };
  }

  /** 到期待处理行（催办扫描；按到期时刻升序，防饥饿）。 */
  async dueForNudge(
    now: Date,
    limit: number,
  ): Promise<
    Array<{
      id: string;
      teamId: string;
      channelId: string;
      toInstanceId: string;
      senderName: string;
      messageId: string;
      bodyPreview: string;
      nudgeCount: number;
    }>
  > {
    try {
      return await (this.prisma as any).externalQuestion.findMany({
        where: { status: 'pending', expiresAt: { lte: now } },
        orderBy: { expiresAt: 'asc' },
        take: limit,
        select: {
          id: true,
          teamId: true,
          channelId: true,
          toInstanceId: true,
          senderName: true,
          messageId: true,
          bodyPreview: true,
          nudgeCount: true,
        },
      });
    } catch (err) {
      this.logger.warn(
        `扫描到期待答行失败（本轮跳过）: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return [];
    }
  }

  /** 催办成功（或已尝试）后推进：计数 +1、顺延一个窗口。 */
  async markNudged(id: string, now: Date): Promise<void> {
    try {
      await (this.prisma as any).externalQuestion.update({
        where: { id },
        data: {
          nudgeCount: { increment: 1 },
          lastNudgedAt: now,
          expiresAt: new Date(now.getTime() + this.timeoutMs()),
        },
      });
    } catch (err) {
      this.logger.warn(
        `推进催办失败 id=${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** 催办耗尽 → 过期（不再参与清单与扫描，账仍可审计）。 */
  async markExpired(id: string, now: Date): Promise<void> {
    try {
      await (this.prisma as any).externalQuestion.update({
        where: { id },
        data: { status: 'expired', settledReason: 'expired', settledAt: now },
      });
    } catch (err) {
      this.logger.warn(
        `标记过期失败 id=${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/** 正文截断（保留省略号，避免清单里出现半句话的误导）。 */
export function clip(text: string, max: number): string {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

export interface ExternalQuestionPromptRow {
  messageId: string;
  senderName: string;
  bodyPreview: string;
  createdAt: Date;
}

/**
 * 待答清单注入块（C：多人消息聚合成带序号的问题清单，强制逐条作答）。
 *
 * 只在有待答行时由调用方拼进 prompt；序号是**稳定的到达顺序**（createdAt asc），
 * 每条都带 m_ 消息 id，方便模型在回复正文里引用销账。
 */
export function buildExternalQuestionListBlock(
  rows: ExternalQuestionPromptRow[],
): string {
  if (rows.length === 0) return '';
  const lines = rows.map(
    (r, i) =>
      `${i + 1}. [${r.messageId}] ${r.senderName}：${clip(r.bodyPreview, 160)}`,
  );
  return (
    `【待回复问题清单】以下外部用户消息尚未得到回复（按到达顺序，共 ${rows.length} 条）：\n` +
    `${lines.join('\n')}\n` +
    '要求：逐条作答，不要合并成一条笼统回复。每条回复都调用 vteam_wecom_reply，' +
    '并在正文带上对应消息 id（如 m_00000123），或传 replyToUser=对方姓名；' +
    '两者至少其一，否则该条不会销账、会继续被催办。'
  );
}
