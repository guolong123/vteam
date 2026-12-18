/**
 * 成员工作状态（头像状态点）判定的单一来源。
 *
 * 产品语义：
 * - **黄点** = 正在执行（`session.status === "running"` 或 `busyState === "running"`；
 *   包含等待 shell / 长工具返回等暂时无流式输出的正常执行阶段）
 * - **绿点** = 有新消息输出、且已不在执行（跑完一轮、处于空闲）
 * - **无点** = 没有会话 / 从未工作过
 *
 * 数据源有两个，**都必须支持**：
 * 1. `seat.sessionStatus`（团队 DTO 的**席位维度**状态，服务端按 `session.team_member_id`
 *    取，不依赖 `memberId`）——这是主来源，老席位（成员库解耦前建的、memberId 为 null）
 *    只有它有值。
 * 2. `member.session.busyState`（成员库维度）——成员库已回填时的补充来源，
 *    用于跨群「忙碌于其他群」的提示。
 *
 * 为什么不能只看第 2 个：成员库解耦前的老席位没有 member 行，
 * `memberById.get(seat.memberId ?? "")` 恒 undefined ⇒ 状态点永远不显示
 * （用户实测现象：成员明明在干活、头像却没有状态）。
 */

/** 状态点的四种视觉态（running=黄 / background=蓝 / done=绿 / idle=无点）。 */
export type MemberPresenceTone = "running" | "background" | "done" | "idle";

/** 后台 shell 任务（与 server Session.backgroundTasks 同形；只含运行中项）。 */
export interface MemberBackgroundTask {
  id: string;
  command?: string;
  status?: string;
  pid?: number;
  startedAt?: string | null;
}

export interface MemberPresence {
  tone: MemberPresenceTone;
  /** 是否正在执行（黄点）。 */
  running: boolean;
  /** 是否有后台任务在运行（蓝点；本轮已结束但后台 shell 仍在跑）。 */
  background: boolean;
  /** 是否有新输出且已空闲（绿点）。 */
  done: boolean;
  /** 当前运行中的后台任务列表（无则空数组）。 */
  backgroundTasks: MemberBackgroundTask[];
  /** hover 文案（说明当前状态）。 */
  label: string;
}

/** 团队 DTO 的席级会话状态（结构对齐 `TeamMemberDto.sessionStatus`）。 */
export interface SeatSessionStatus {
  busyState: string;
  /**
   * 会话生命周期态（created / running / idle / frozen）。
   *
   * 为什么「执行中」要同时认它：`busy_state` 只在**轮次台账路径**
   * （`session_turns.claimNext`）被写成 running，而**团队直聊（team-mode，无 task）
   * 不写轮次台账** ⇒ busy_state 恒 idle，头像状态点永远不亮。
   * 线上实测：tmm_0000000025 正在执行、`session.status='running'`，`busy_state='idle'`
   * ⇒ 用户反馈「成员正在工作中，头像没有进行中提示」。status 在两条路径都会置
   * running，僵尸态另有 watchdog（scanIdleSessions）兜底收敛，故作为并列信号。
   */
  status?: string | null;
  busySince?: string | null;
  lastTurnOutcome?: string | null;
  lastActivityAt?: string | null;
  backgroundTasks?: MemberBackgroundTask[] | null;
}

/** 成员库维度的会话状态（结构对齐 `MemberDto.session`）。 */
export interface MemberSessionLike {
  busyState?: string;
  lastTurnOutcome?: string | null;
  currentTeamId?: string | null;
  lastActivityAt?: string | null;
}

/**
 * 「有新输出」的有效时间窗（毫秒，默认 30 分钟）。
 *
 * 为什么需要时间窗：`lastTurnOutcome` 是**每轮结束就写、之后一直留着**的字段，
 * 不设窗口的话，任何历史上跑过一轮的成员会永久挂绿点——绿点就失去「刚有新东西」的
 * 语义，变成噪音。超过窗口仍无活动 → 视为空闲（无点）。
 */
export const DONE_FRESH_WINDOW_MS = 30 * 60 * 1000;

/**
 * `status=running` 不再叠加活动新鲜度窗口：
 * 团队直聊/长工具执行（例如等待 shell 返回）期间没有流式输出，`lastActivityAt` 可能
 * 长时间不更新，但会话确实仍在执行，黄色状态点与「正在本群处理消息」横幅必须保持显示。
 *
 * 异常残留的 `status=running` 由服务端 `StaleSessionConverger`（30min 无活动温和收敛
 * 为 idle）与 watchdog 兜底，前端不能把「正常的长时间等待」误判成空闲。
 */

/** 取「最近活动时间」时间戳（毫秒）；两路来源都看，取较新者；无效返回 NaN。 */
function latestActivityMs(
  seatStatus: SeatSessionStatus | null | undefined,
  memberSession: MemberSessionLike | null | undefined,
): number {
  const candidates = [seatStatus?.lastActivityAt, memberSession?.lastActivityAt]
    .map((v) => (v ? new Date(v).getTime() : NaN))
    .filter((n) => Number.isFinite(n));
  return candidates.length > 0 ? Math.max(...candidates) : NaN;
}

/**
 * 解析某席位的工作状态。
 *
 * 优先级：执行中（黄）> 新输出（绿）> 空闲（无点）。
 *
 * @param seatStatus 席级会话状态（主来源，可为 null）
 * @param memberSession 成员库会话状态（补充来源，可为 null）
 * @param runningLabel 「正在执行」时的文案后缀（如「正在本群处理」/「正在其他群处理」）
 * @param nowMs 当前时间（测试可注入；默认 Date.now()）
 */
export function resolveMemberPresence(
  seatStatus: SeatSessionStatus | null | undefined,
  memberSession: MemberSessionLike | null | undefined,
  runningLabel = "正在执行",
  nowMs: number = Date.now(),
): MemberPresence {
  // 黄点：任一路来源是 running 即视为执行中（席级优先，但两路都要认，
  // 否则成员库回填后席级缺值时黄点会闪没）。
  //
  // 席级多看一个 `status`：团队直聊不写 busy_state（见 SeatSessionStatus.status
  // 注释），只认 busyState 会让直聊执行中的成员永远不亮黄点。
  // busy_state 是轮次台账写的（权威且只在真执行时置位），无需时效；
  // status 是生命周期态且可能僵尸不收敛，必须叠加「最近活动新鲜」才作数。
  const seatBusy = seatStatus?.busyState === "running";
  const memberBusy = memberSession?.busyState === "running";
  // status=running 本身就是「正在执行」权威信号：长工具/shell 等待期间没有流式输出，
  // 不能因 lastActivityAt 陈旧而熄灯（见上方说明）。
  const seatStatusRunning = seatStatus?.status === "running";
  const running = seatBusy || memberBusy || seatStatusRunning;

  if (running) {
    return {
      tone: "running",
      running: true,
      background: false,
      done: false,
      backgroundTasks: [],
      label: runningLabel,
    };
  }

  // 蓝点（后台任务）：本轮已经结束（status=idle），但 opencode 后台 shell 仍在运行。
  // 不显示的话界面看起来就像「已经停止」，用户无法区分「跑完」与「后台仍在执行」。
  const backgroundTasks = (seatStatus?.backgroundTasks ?? []).filter(
    (task) =>
      task &&
      typeof task.id === "string" &&
      task.id.length > 0 &&
      (task.status === undefined || task.status === "running"),
  );
  if (backgroundTasks.length > 0) {
    return {
      tone: "background",
      running: false,
      background: true,
      done: false,
      backgroundTasks,
      label:
        backgroundTasks.length > 1
          ? `后台任务运行中（${backgroundTasks.length}）`
          : "后台任务运行中",
    };
  }

  // 绿点：不在执行、最近一轮有产出、且活动时间还在新鲜窗口内。
  const hasOutcome =
    !!seatStatus?.lastTurnOutcome || !!memberSession?.lastTurnOutcome;
  if (hasOutcome) {
    const activity = latestActivityMs(seatStatus, memberSession);
    // 活动时间缺失 → 保守按「新鲜」处理（老数据没有该列时不至于全部熄灯）
    if (!Number.isFinite(activity) || nowMs - activity <= DONE_FRESH_WINDOW_MS) {
      return {
        tone: "done",
        running: false,
        background: false,
        done: true,
        backgroundTasks: [],
        label: "有新消息输出",
      };
    }
  }

  return {
    tone: "idle",
    running: false,
    background: false,
    done: false,
    backgroundTasks: [],
    label: "空闲",
  };
}

/** 状态点配色（running 忙碌橙 / background 后台蓝 / done 完成绿）。 */
export const PRESENCE_COLOR: Record<MemberPresenceTone, string> = {
  running: "#F59E0B",
  background: "#3B82F6",
  done: "#10B981",
  idle: "transparent",
};
