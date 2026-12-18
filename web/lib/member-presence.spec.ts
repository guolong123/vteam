import { test, expect } from "@playwright/test";
import {
  DONE_FRESH_WINDOW_MS,
  PRESENCE_COLOR,
  resolveMemberPresence,
} from "./member-presence";

/**
 * 成员工作状态判定单测（头像状态点）。
 *
 * 这里锁的是用户 2026-11-10 确认的产品语义：
 * - 黄点 = 正在执行
 * - 绿点 = 有新消息输出、且已不在执行
 * - 无点 = 空闲 / 没有会话
 *
 * 以及一个关键的**回归锁**：老席位（`memberId` 为 null、只在团队 DTO 的
 * `sessionStatus` 里有状态）必须能显示状态点——这正是「成员在干活却看不到状态」
 * 的根因，不能因为只看成员库 `member.session` 再次退化。
 */
const NOW = new Date("2026-11-10T10:00:00.000Z").getTime();
const fresh = new Date(NOW - 60_000).toISOString(); // 1 分钟前
const stale = new Date(NOW - DONE_FRESH_WINDOW_MS - 60_000).toISOString(); // 窗口外

test.describe("resolveMemberPresence", () => {
  /**
   * 回归锁（2026-11-11 线上实测）：**团队直聊（team-mode，无 task）不写轮次台账**，
   * `busy_state` 恒为 idle，只有 `session.status='running'`。若只看 busyState，
   * 直聊中干活的成员头像永远不亮 —— 用户反馈「成员正在工作中，头像没有进行中提示」。
   */
  test("席级 status=running + busyState=idle + 活动新鲜 → 仍判黄点（团队直聊）", () => {
    const p = resolveMemberPresence(
      { busyState: "idle", status: "running", lastActivityAt: fresh },
      null,
      "正在执行",
      NOW,
    );
    expect(p).toMatchObject({ tone: "running", running: true, done: false });
  });

  /**
   * 等待 shell / 长工具回归锁：没有流式输出时 lastActivityAt 可能长时间不更新，
   * 但会话 status 仍是 running，必须继续算「执行中」（顶部黄点 + 横幅显示）。
   * 僵尸 running 由服务端 StaleSessionConverger（30min）收敛，不在前端按 5min 熄灯。
   */
  test("席级 status=running 且活动陈旧 → 仍判黄点（等待 shell/长工具返回）", () => {
    const staleActivity = new Date(NOW - DONE_FRESH_WINDOW_MS - 60_000).toISOString();
    const p = resolveMemberPresence(
      { busyState: "idle", status: "running", lastActivityAt: staleActivity },
      null,
      "正在执行",
      NOW,
    );
    expect(p).toMatchObject({ tone: "running", running: true, done: false });
  });

  test("席级 status=running 且无任何活动时间 → 仍判执行中", () => {
    const p = resolveMemberPresence(
      { busyState: "idle", status: "running" },
      null,
      "正在执行",
      NOW,
    );
    expect(p).toMatchObject({ tone: "running", running: true });
  });

  test("busyState=running 不受时效约束（轮次台账权威，即使活动时间陈旧）", () => {
    const p = resolveMemberPresence(
      { busyState: "running", status: "running", lastActivityAt: stale },
      null,
      "正在执行",
      NOW,
    );
    expect(p).toMatchObject({ tone: "running", running: true });
  });

  test("status=idle 不误判为执行中（两种来源都 idle → 空闲）", () => {
    const p = resolveMemberPresence(
      { busyState: "idle", status: "idle" },
      null,
      "正在执行",
      NOW,
    );
    expect(p).toMatchObject({ tone: "idle", running: false });
  });

  test("席级 running → 黄点（老席位 memberId=null 也能判定）", () => {
    const p = resolveMemberPresence({ busyState: "running" }, null, "正在执行", NOW);
    expect(p).toMatchObject({ tone: "running", running: true, done: false });
    expect(p.label).toBe("正在执行");
  });

  test("成员库 running 但席级缺值 → 仍是黄点（两路来源都认）", () => {
    const p = resolveMemberPresence(undefined, { busyState: "running" }, "正在执行", NOW);
    expect(p.tone).toBe("running");
  });

  test("running 优先于「有新输出」：正常多轮对话中不会显示成绿点", () => {
    const p = resolveMemberPresence(
      { busyState: "running", lastTurnOutcome: "ok", lastActivityAt: fresh },
      null,
      "正在执行",
      NOW,
    );
    expect(p.tone).toBe("running");
  });

  test("空闲 + 最近一轮有产出 + 活动新鲜 → 绿点", () => {
    const p = resolveMemberPresence(
      { busyState: "idle", lastTurnOutcome: "ok", lastActivityAt: fresh },
      null,
      "正在执行",
      NOW,
    );
    expect(p).toMatchObject({ tone: "done", running: false, done: true });
    expect(p.label).toBe("有新消息输出");
  });

  test("空闲 + 有产出但已超出新鲜窗口 → 无点（不让历史会话永久挂绿）", () => {
    const p = resolveMemberPresence(
      { busyState: "idle", lastTurnOutcome: "ok", lastActivityAt: stale },
      null,
      "正在执行",
      NOW,
    );
    expect(p.tone).toBe("idle");
  });

  test("空闲 + 无产出 → 无点", () => {
    const p = resolveMemberPresence({ busyState: "idle" }, null, "正在执行", NOW);
    expect(p.tone).toBe("idle");
    expect(p.label).toBe("空闲");
  });

  test("无会话（两路都为 null）→ 无点，不抛错", () => {
    expect(resolveMemberPresence(null, null, "正在执行", NOW).tone).toBe("idle");
    expect(resolveMemberPresence(undefined, undefined, "正在执行", NOW).tone).toBe("idle");
  });

  test("失败轮次（error）也算「有新输出」——用户要看到成员跑完了", () => {
    const p = resolveMemberPresence(
      { busyState: "idle", lastTurnOutcome: "error", lastActivityAt: fresh },
      null,
      "正在执行",
      NOW,
    );
    expect(p.tone).toBe("done");
  });

  test("缺活动时间（老数据无该列）→ 保守显示绿点，不至于全部熄灯", () => {
    const p = resolveMemberPresence(
      { busyState: "idle", lastTurnOutcome: "ok" },
      null,
      "正在执行",
      NOW,
    );
    expect(p.tone).toBe("done");
  });

  test("两路来源取较新的活动时间：席级陈旧但成员库新鲜 → 绿点", () => {
    const p = resolveMemberPresence(
      { busyState: "idle", lastTurnOutcome: "ok", lastActivityAt: stale },
      { busyState: "idle", lastTurnOutcome: "ok", lastActivityAt: fresh },
      "正在执行",
      NOW,
    );
    expect(p.tone).toBe("done");
  });

  test("runningLabel 透传（跨群忙碌的差异化文案）", () => {
    const p = resolveMemberPresence(
      { busyState: "running" },
      null,
      "正在其他群执行",
      NOW,
    );
    expect(p.label).toBe("正在其他群执行");
  });

  test("本轮已结束但后台 shell 仍在跑 → 蓝点「后台任务运行中」（不显示成空闲/已停止）", () => {
    const p = resolveMemberPresence(
      {
        busyState: "idle",
        status: "idle",
        lastTurnOutcome: "ok",
        lastActivityAt: fresh,
        backgroundTasks: [
          { id: "sh_1", command: "bash install-all.sh", status: "running" },
        ],
      },
      null,
      "正在执行",
      NOW,
    );
    expect(p).toMatchObject({
      tone: "background",
      running: false,
      background: true,
      done: false,
      label: "后台任务运行中",
    });
    expect(p.backgroundTasks).toHaveLength(1);
  });

  test("执行中与后台任务并存 → running 优先（黄点）；多个后台任务显示数量", () => {
    const running = resolveMemberPresence(
      {
        busyState: "running",
        status: "running",
        backgroundTasks: [{ id: "sh_1", status: "running" }],
      },
      null,
      "正在执行",
      NOW,
    );
    expect(running.tone).toBe("running");
    expect(running.background).toBe(false);

    const multi = resolveMemberPresence(
      {
        busyState: "idle",
        backgroundTasks: [
          { id: "sh_1", status: "running" },
          { id: "sh_2", status: "running" },
        ],
      },
      null,
      "正在执行",
      NOW,
    );
    expect(multi.tone).toBe("background");
    expect(multi.label).toBe("后台任务运行中（2）");
  });

  test("配色：黄点用于执行中、绿点用于有新输出（与既有忙碌橙/完成绿同族）", () => {
    expect(PRESENCE_COLOR.running).toBe("#F59E0B");
    expect(PRESENCE_COLOR.background).toBe("#3B82F6");
    expect(PRESENCE_COLOR.done).toBe("#10B981");
  });
});
