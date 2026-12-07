/**
 * worker 自更新执行器 + 自动回滚 单测（worker-self-update Todo 4）。
 *
 * 全链路 mock：fs（内存实现）、http（真实 Response + 手写 fetch）、systemctl/tar/npm
 * （命令执行器），断言状态机迁移、备份-覆盖顺序、以及每条铁律：
 * 校验不过绝不覆盖 dist、无 systemd 绝不退出、回滚只做一次、重入 no-op。
 */

import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  CommandOutcome,
  CommandRunner,
  readUpdateCommandVersion,
  resolveWorkerSourceUrls,
  robustRename,
  RunCommandOptions,
  UpdateFs,
  WorkerUpdater,
} from "./worker-updater";
import { WORKER_UPDATE_STATES } from "../protocol/worker-protocol";

/** 内存文件系统（记录全部操作，用于断言「dist 是否被动过」与操作顺序）。 */
class FakeFs implements UpdateFs {
  readonly files = new Map<string, Buffer>();
  readonly dirs = new Set<string>();
  readonly ops: string[] = [];
  private tempSeq = 0;

  constructor() {
    this.dirs.add("/");
  }

  async mkdtemp(prefix: string): Promise<string> {
    const dir = `${prefix}${this.tempSeq++}`;
    this.dirs.add(dir);
    this.ops.push(`mkdtemp:${dir}`);
    return dir;
  }

  async writeFile(filePath: string, data: Buffer): Promise<void> {
    this.files.set(filePath, data);
    this.ops.push(`write:${filePath}`);
  }

  async readFile(filePath: string): Promise<Buffer> {
    const found = this.files.get(filePath);
    if (!found) {
      throw new Error(`ENOENT: no such file, open '${filePath}'`);
    }
    return found;
  }

  async exists(target: string): Promise<boolean> {
    return (
      this.files.has(target) ||
      this.dirs.has(target) ||
      [...this.files.keys()].some((key) => key.startsWith(`${target}/`))
    );
  }

  async isDirectory(target: string): Promise<boolean> {
    return this.dirs.has(target);
  }

  async rm(target: string): Promise<void> {
    this.ops.push(`rm:${target}`);
    this.files.delete(target);
    this.dirs.delete(target);
    for (const key of [...this.files.keys()]) {
      if (key.startsWith(`${target}/`)) this.files.delete(key);
    }
    for (const key of [...this.dirs]) {
      if (key === target || key.startsWith(`${target}/`)) this.dirs.delete(key);
    }
  }

  async rename(from: string, to: string): Promise<void> {
    this.ops.push(`rename:${from}->${to}`);
    if (this.files.has(from)) {
      this.files.set(to, this.files.get(from) as Buffer);
      this.files.delete(from);
    } else if (this.dirs.has(from)) {
      this.dirs.delete(from);
      this.dirs.add(to);
    }
    for (const key of [...this.files.keys()]) {
      if (key.startsWith(`${from}/`)) {
        this.files.set(key.replace(from, to), this.files.get(key) as Buffer);
        this.files.delete(key);
      }
    }
    for (const key of [...this.dirs]) {
      if (key.startsWith(`${from}/`)) {
        this.dirs.delete(key);
        this.dirs.add(key.replace(from, to));
      }
    }
  }

  async cp(from: string, to: string): Promise<void> {
    this.ops.push(`cp:${from}->${to}`);
    this.dirs.add(to);
    for (const [key, value] of [...this.files.entries()]) {
      if (key === from || key.startsWith(`${from}/`)) {
        this.files.set(key.replace(from, to), value);
      }
    }
  }

  /** 断言某路径从未被写入/删除/改名（即更新过程没碰它）。 */
  untouched(target: string): boolean {
    return !this.ops.some((op) => op.includes(target));
  }
}

const INSTALL_DIR = "/opt/vteam-worker";
const USER_UNIT = "/home/tester/.config/systemd/user/vteam-worker.service";
const TARBALL = Buffer.from("fake-worker-tarball-bytes");
const TARBALL_SHA = createHash("sha256").update(TARBALL).digest("hex");
const LOCK_V1 = Buffer.from("lockfile-v1");
const LOCK_V2 = Buffer.from("lockfile-v2");
const BASE_ENV = { HOME: "/home/tester" } as NodeJS.ProcessEnv;

interface HarnessOptions {
  activeSessions?: number;
  /** 远端包内 package-lock.json 内容（默认与本地一致 → 不触发 npm ci）。 */
  remoteLock?: Buffer;
  npmCiExitCode?: number;
  /** systemctl 退出码；`null` = 进程被信号终止（restart 给自身发 SIGTERM 的真实形态）。 */
  systemctlExitCode?: number | null;
  hasSystemctl?: boolean;
  versionJson?: string;
  tarballSha?: string;
  installDir?: string;
  clockStart?: number;
  /** env 覆盖（与 BASE_ENV 合并；用于 WORKER_SYSTEMD_UNIT 等探测入参）。 */
  env?: NodeJS.ProcessEnv;
  /** 可变活跃会话数（deferred→空闲续跑测试用；优先于 activeSessions）。 */
  activeSessionsRef?: { value: number };
}

function seedInstallDir(
  fsImpl: FakeFs,
  installDir: string,
  lock: Buffer,
): void {
  fsImpl.dirs.add(installDir);
  fsImpl.files.set(`${installDir}/dist/index.js`, Buffer.from("old-code"));
  fsImpl.files.set(
    `${installDir}/package.json`,
    Buffer.from('{"name":"worker"}'),
  );
  fsImpl.files.set(`${installDir}/package-lock.json`, lock);
  fsImpl.dirs.add(`${installDir}/scripts`);
  fsImpl.files.set(`${installDir}/scripts/start.sh`, Buffer.from("old-start"));
  fsImpl.files.set(`${installDir}/.env`, Buffer.from("X_WORKER_TOKEN=secret"));
  fsImpl.files.set(`${installDir}/.env.example`, Buffer.from("# template"));
}

/** 构造执行器 + 全部 mock；返回执行器与断言用的假件句柄。 */
function createHarness(options: HarnessOptions = {}) {
  const installDir = options.installDir ?? INSTALL_DIR;
  const lock = LOCK_V1;
  const fsImpl = new FakeFs();
  seedInstallDir(fsImpl, installDir, lock);

  const calls: Array<{
    command: string;
    args: string[];
    options?: RunCommandOptions;
  }> = [];
  const remoteLock = options.remoteLock ?? LOCK_V1;
  let stagingDir = "";
  let systemctlExit = options.systemctlExitCode ?? 0;
  const npmCiExit = options.npmCiExitCode ?? 0;
  const hasSystemctl = options.hasSystemctl ?? true;

  const run: CommandRunner = async (command, args, runOptions) => {
    calls.push({ command, args, options: runOptions });
    const outcome = (code: number | null, stderr = ""): CommandOutcome => ({
      code,
      stdout: "",
      stderr,
    });
    if (command === "tar") {
      const target = args[args.indexOf("-C") + 1];
      stagingDir = target;
      fsImpl.dirs.add(target);
      fsImpl.dirs.add(`${target}/dist`);
      fsImpl.dirs.add(`${target}/scripts`);
      fsImpl.files.set(`${target}/dist/index.js`, Buffer.from("new-code"));
      fsImpl.files.set(
        `${target}/package.json`,
        Buffer.from('{"name":"worker"}'),
      );
      fsImpl.files.set(`${target}/package-lock.json`, remoteLock);
      fsImpl.files.set(`${target}/scripts/start.sh`, Buffer.from("new-start"));
      fsImpl.files.set(`${target}/.env.example`, Buffer.from("# new template"));
      return outcome(0);
    }
    if (command === "npm") {
      return outcome(
        npmCiExit,
        npmCiExit === 0 ? "" : "npm ERR! lock mismatch",
      );
    }
    if (command === "systemctl") {
      if (args[0] === "--version") {
        return hasSystemctl ? outcome(0) : outcome(127, "not found");
      }
      systemctlExit = systemctlExit; // 保持可读性：重启结果由下面返回
      return outcome(systemctlExit);
    }
    return outcome(0);
  };

  const fetchMock = jest.fn(async (url: string) => {
    if (url.endsWith("worker-src.version.json")) {
      if (options.versionJson !== undefined) {
        return new Response(options.versionJson, { status: 200 });
      }
      return new Response(
        JSON.stringify({
          version: "v2",
          sha256: options.tarballSha ?? TARBALL_SHA,
          builtAt: "x",
        }),
        { status: 200 },
      );
    }
    return new Response(new Uint8Array(TARBALL), { status: 200 });
  });

  const clock = { t: options.clockStart ?? 1_000_000 };
  const updater = new WorkerUpdater({
    serverUrl: "http://server.example.com",
    installDir,
    activeSessionCount: () =>
      options.activeSessionsRef?.value ?? options.activeSessions ?? 0,
    fetchImpl: fetchMock as unknown as typeof fetch,
    fsImpl,
    run,
    now: () => clock.t,
    env: { ...BASE_ENV, ...(options.env ?? {}) },
    logger: { info: () => {}, warn: () => {}, debug: () => {} },
  });

  return {
    updater,
    fsImpl,
    calls,
    fetchMock,
    clock,
    stagingDir: () => stagingDir,
    installDir,
  };
}

const UPDATE_CMD = { type: "update-worker", resourceVersion: "v2" } as const;

describe("resolveWorkerSourceUrls（与 install-worker.sh 缺省推导同源）", () => {
  it("serverUrl 推导 tarball + 同目录 version.json（尾斜杠容忍）", () => {
    expect(resolveWorkerSourceUrls("http://host:3000/", {})).toEqual({
      tarball: "http://host:3000/worker-src.tar.gz",
      versionJson: "http://host:3000/worker-src.version.json",
    });
  });

  it("env WORKER_SRC_URL 覆盖（机器可能是从镜像站装的），version.json 跟随 tarball 同目录", () => {
    expect(
      resolveWorkerSourceUrls("http://host:3000", {
        WORKER_SRC_URL: "https://mirror.internal/pkgs/worker-src.tar.gz",
      } as NodeJS.ProcessEnv),
    ).toEqual({
      tarball: "https://mirror.internal/pkgs/worker-src.tar.gz",
      versionJson: "https://mirror.internal/pkgs/worker-src.version.json",
    });
  });
});

describe("WorkerUpdater 正常路径（状态机 + 备份覆盖顺序）", () => {
  it("happy path：pending→downloading→restarting，备份在前覆盖在后，systemctl 被调用", async () => {
    const h = createHarness();
    // systemd 可用：systemctl 存在 + 运行时目录是目录 + 用户级 unit 存在
    h.fsImpl.dirs.add("/run/systemd/system");
    h.fsImpl.files.set(USER_UNIT, Buffer.from("[Unit]"));

    const outcome = await h.updater.handleCommand({ ...UPDATE_CMD });

    expect(outcome).toBe("applied-restarting");
    expect(h.updater.state).toBe("restarting");
    // 备份 dist → dist.prev，且严格早于把新 dist 拷进去
    const backupIdx = h.fsImpl.ops.findIndex((op) =>
      op.startsWith(`rename:${INSTALL_DIR}/dist->${INSTALL_DIR}/dist.prev`),
    );
    const overwriteIdx = h.fsImpl.ops.findIndex(
      (op) => op.startsWith(`cp:`) && op.endsWith(`->${INSTALL_DIR}/dist`),
    );
    expect(backupIdx).toBeGreaterThanOrEqual(0);
    expect(overwriteIdx).toBeGreaterThan(backupIdx);
    // 新码落盘、旧码留在 dist.prev
    expect(h.fsImpl.files.get(`${INSTALL_DIR}/dist/index.js`)?.toString()).toBe(
      "new-code",
    );
    expect(
      h.fsImpl.files.get(`${INSTALL_DIR}/dist.prev/index.js`)?.toString(),
    ).toBe("old-code");
    // .env 不在发布包清单里 → 运行时配置零改动
    expect(h.fsImpl.files.get(`${INSTALL_DIR}/.env`)?.toString()).toBe(
      "X_WORKER_TOKEN=secret",
    );
    // 用户级 systemctl + 用户总线环境兜底
    const restart = h.calls.find(
      (call) => call.command === "systemctl" && call.args.includes("restart"),
    );
    expect(restart?.args).toEqual(["--user", "restart", "vteam-worker"]);
    expect(restart?.options?.env?.XDG_RUNTIME_DIR).toBeDefined();
    expect(restart?.options?.env?.DBUS_SESSION_BUS_ADDRESS).toContain(
      "unix:path=",
    );
    // lock 未变化 → 不装依赖
    expect(h.calls.some((call) => call.command === "npm")).toBe(false);
    // 临时目录清理干净
    expect(await h.fsImpl.exists(h.stagingDir())).toBe(false);
  });

  it("lock 变化 → 覆盖后执行 npm ci --omit=dev（cwd=安装目录）", async () => {
    const h = createHarness({ remoteLock: LOCK_V2 });
    h.fsImpl.dirs.add("/run/systemd/system");
    h.fsImpl.files.set(USER_UNIT, Buffer.from("[Unit]"));

    await h.updater.handleCommand({ ...UPDATE_CMD });

    const npmCall = h.calls.find((call) => call.command === "npm");
    expect(npmCall?.args).toEqual(["ci", "--omit=dev"]);
    expect(npmCall?.options?.cwd).toBe(INSTALL_DIR);
  });

  it("系统级 unit 存在时走 systemctl（不带 --user）", async () => {
    const h = createHarness();
    h.fsImpl.dirs.add("/run/systemd/system");
    h.fsImpl.files.set(
      "/etc/systemd/system/vteam-worker.service",
      Buffer.from("[Unit]"),
    );

    await h.updater.handleCommand({ ...UPDATE_CMD });

    const restart = h.calls.find(
      (call) => call.command === "systemctl" && call.args.includes("restart"),
    );
    expect(restart?.args).toEqual(["restart", "vteam-worker"]);
  });

  it("旧安装兼容：只有 aiagents-worker unit 时也探测命中并重启它", async () => {
    const h = createHarness();
    h.fsImpl.dirs.add("/run/systemd/system");
    h.fsImpl.files.set(
      "/etc/systemd/system/aiagents-worker.service",
      Buffer.from("[Unit]"),
    );

    await h.updater.handleCommand({ ...UPDATE_CMD });

    const restart = h.calls.find(
      (call) => call.command === "systemctl" && call.args.includes("restart"),
    );
    expect(restart?.args).toEqual(["restart", "aiagents-worker"]);
  });

  it("env WORKER_SYSTEMD_UNIT 覆盖优先于内置候选", async () => {
    const h = createHarness({ env: { WORKER_SYSTEMD_UNIT: "custom-worker" } });
    h.fsImpl.dirs.add("/run/systemd/system");
    h.fsImpl.files.set(
      "/etc/systemd/system/custom-worker.service",
      Buffer.from("[Unit]"),
    );

    await h.updater.handleCommand({ ...UPDATE_CMD });

    const restart = h.calls.find(
      (call) => call.command === "systemctl" && call.args.includes("restart"),
    );
    expect(restart?.args).toEqual(["restart", "custom-worker"]);
  });
});

describe("WorkerUpdater 空闲续跑（retryPendingUpdate）", () => {
  it("deferred-idle 后会话归零 → 续跑真正执行下载+重启（指令不丢失）", async () => {
    const sessions = { value: 2 };
    const h = createHarness({ activeSessionsRef: sessions });
    h.fsImpl.dirs.add("/run/systemd/system");
    h.fsImpl.files.set(
      "/etc/systemd/system/vteam-worker.service",
      Buffer.from("[Unit]"),
    );

    // 忙：指令被 defer，什么都没发生
    expect(await h.updater.handleCommand({ ...UPDATE_CMD })).toBe(
      "deferred-idle",
    );
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.updater.state).toBe("pending");

    // 会话归零 → 空闲跃变触发续跑：下载 + 重启都补上
    sessions.value = 0;
    expect(await h.updater.retryPendingUpdate()).toBe("applied-restarting");
    expect(h.fetchMock).toHaveBeenCalled(); // 下载确实发生了
    const restart = h.calls.find(
      (call) => call.command === "systemctl" && call.args.includes("restart"),
    );
    expect(restart?.args).toEqual(["restart", "vteam-worker"]);
  });

  it("ready-manual（重启被活跃会话挡下）→ 会话归零后续跑重启，且不重复下载", async () => {
    const sessions = { value: 0 };
    const h = createHarness({ activeSessionsRef: sessions });
    h.fsImpl.dirs.add("/run/systemd/system");
    h.fsImpl.files.set(
      "/etc/systemd/system/vteam-worker.service",
      Buffer.from("[Unit]"),
    );
    // 下载途中把计数顶满：runUpdate 的空闲检查（0，放行）与 attemptRestart 的门禁
    // （1，拦截）之间唯一的异步边界就是下载——包装原 fetch 实现，不破坏 version/tarball 双响应。
    const originalFetch = h.fetchMock.getMockImplementation()!;
    h.fetchMock.mockImplementation(((url: string) => {
      sessions.value = 1;
      return originalFetch(url);
    }) as unknown as typeof fetch);

    const first = await h.updater.handleCommand({ ...UPDATE_CMD });
    expect(first).toBe("applied-ready-manual");
    expect(h.updater.state).toBe("ready-manual");
    expect(
      h.calls.some(
        (c) => c.command === "systemctl" && c.args.includes("restart"),
      ),
    ).toBe(false);

    // 会话归零 → 空闲续跑只补重启，不再重新下载
    sessions.value = 0;
    const downloadsBefore = h.fetchMock.mock.calls.length;
    const retry = await h.updater.retryPendingUpdate();
    expect(retry).toBe("applied-restarting");
    expect(
      h.calls.some(
        (c) => c.command === "systemctl" && c.args.includes("restart"),
      ),
    ).toBe(true);
    expect(h.fetchMock.mock.calls.length).toBe(downloadsBefore);
  });

  it("无挂起事件 → retryPendingUpdate 返回 null（心跳空闲跃变的空调用无害）", async () => {
    const h = createHarness();
    expect(await h.updater.retryPendingUpdate()).toBeNull();
  });
});

describe("WorkerUpdater 空闲与重入护栏", () => {
  it("有活跃会话：停在 pending，完全不下载", async () => {
    const h = createHarness({ activeSessions: 2 });

    const outcome = await h.updater.handleCommand({ ...UPDATE_CMD });

    expect(outcome).toBe("deferred-idle");
    expect(h.updater.state).toBe("pending");
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.fsImpl.untouched(`${INSTALL_DIR}/dist`)).toBe(true);
  });

  it("强制更新（payload.force=true）：跳过空闲判定，有活跃会话也立即下载并重启", async () => {
    const h = createHarness({ activeSessions: 2 });
    h.fsImpl.dirs.add("/run/systemd/system");
    h.fsImpl.files.set(USER_UNIT, Buffer.from("[Unit]"));

    const outcome = await h.updater.handleCommand({
      type: "update-worker",
      resourceVersion: "v2",
      payload: { force: true },
    } as never);

    expect(outcome).toBe("applied-restarting");
    expect(h.fetchMock).toHaveBeenCalled();
    expect(
      h.calls.some(
        (c) => c.command === "systemctl" && c.args.includes("restart"),
      ),
    ).toBe(true);
  });

  it("重入：执行期间再来一条指令只 debug 记一笔就返回（单飞锁）", async () => {
    const h = createHarness();
    let releaseDownload = (): void => {};
    const gate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    const originalFetch = h.fetchMock.getMockImplementation() as (
      url: string,
    ) => Promise<Response>;
    h.fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith(".tar.gz")) {
        await gate;
      }
      return originalFetch(url);
    });

    const first = h.updater.handleCommand({ ...UPDATE_CMD });
    await Promise.resolve();
    await Promise.resolve();
    const second = await h.updater.handleCommand({ ...UPDATE_CMD });
    expect(second).toBe("deferred-inflight");

    releaseDownload();
    expect(await first).toBe("applied-ready-manual");
    // 只下载了一次（重入那条没有产生第二次 tarball 拉取）
    const tarballFetches = h.fetchMock.mock.calls.filter((call) =>
      String(call[0]).endsWith(".tar.gz"),
    );
    expect(tarballFetches).toHaveLength(1);
  });

  it("同版本重复指令（server 未收敛时的心跳重放）不重复下载", async () => {
    const h = createHarness();
    h.fsImpl.dirs.add("/run/systemd/system");
    h.fsImpl.files.set(USER_UNIT, Buffer.from("[Unit]"));

    await h.updater.handleCommand({ ...UPDATE_CMD });
    const fetchesAfterFirst = h.fetchMock.mock.calls.length;

    const second = await h.updater.handleCommand({ ...UPDATE_CMD });

    expect(second).toBe("skipped-already-applied");
    expect(h.fetchMock.mock.calls).toHaveLength(fetchesAfterFirst);
  });
});

describe("WorkerUpdater 校验失败（铁律：绝不覆盖 dist）", () => {
  it("sha256 不符：停在 pending，dist 与 dist.prev 都没被碰过", async () => {
    const h = createHarness({ tarballSha: "f".repeat(64) });

    const outcome = await h.updater.handleCommand({ ...UPDATE_CMD });

    expect(outcome).toBe("aborted");
    expect(h.updater.state).toBe("pending");
    expect(h.fsImpl.files.get(`${INSTALL_DIR}/dist/index.js`)?.toString()).toBe(
      "old-code",
    );
    expect(await h.fsImpl.exists(`${INSTALL_DIR}/dist.prev`)).toBe(false);
    // tar 从未执行 → 连解包都没发生
    expect(h.calls.some((call) => call.command === "tar")).toBe(false);
    expect(h.fetchMock.mock.calls[0][0]).toContain("worker-src.version.json");
  });

  it("version.json 缺失（HTTP 404）：放弃本轮，不下载包", async () => {
    const h = createHarness();
    h.fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("worker-src.version.json")
        ? new Response("nope", { status: 404, statusText: "Not Found" })
        : new Response(new Uint8Array(TARBALL), { status: 200 }),
    );

    const outcome = await h.updater.handleCommand({ ...UPDATE_CMD });

    expect(outcome).toBe("aborted");
    expect(h.updater.state).toBe("pending");
    expect(h.calls.some((call) => call.command === "tar")).toBe(false);
  });

  it("version.json 版本与指令目标版本不符：以发布包为准继续更新（自动拉最新）", async () => {
    const h = createHarness({
      versionJson: JSON.stringify({ version: "v9", sha256: TARBALL_SHA }),
    });

    const outcome = await h.updater.handleCommand({ ...UPDATE_CMD });

    // 不再因版本号不一致放弃：包内容经过 sha256 校验后照常覆盖
    expect(outcome).toBe("applied-ready-manual");
    expect(h.calls.some((call) => call.command === "tar")).toBe(true);
    expect(h.updater.debugState.appliedVersion).toBe("v9");
  });

  it("下载失败后退避：退避窗口内的下一次指令被跳过（dist 仍未动）", async () => {
    const h = createHarness();
    h.fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("worker-src.version.json")
        ? new Response(JSON.stringify({ version: "v2", sha256: TARBALL_SHA }), {
            status: 200,
          })
        : new Response("boom", { status: 500, statusText: "Server Error" }),
    );

    expect(await h.updater.handleCommand({ ...UPDATE_CMD })).toBe("aborted");
    h.clock.t += 1_000;
    expect(await h.updater.handleCommand({ ...UPDATE_CMD })).toBe(
      "deferred-backoff",
    );
    // 退避 60s 后恢复尝试
    h.clock.t += 60_000;
    h.fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("worker-src.version.json")
        ? new Response(JSON.stringify({ version: "v2", sha256: TARBALL_SHA }), {
            status: 200,
          })
        : new Response(new Uint8Array(TARBALL), { status: 200 }),
    );
    expect(await h.updater.handleCommand({ ...UPDATE_CMD })).toBe(
      "applied-ready-manual",
    );
  });

  it("指令未携带版本号：降级执行（只要求 version.json 存在，sha256 校验照做）", async () => {
    // wire 契约：空版本必须降级而非硬失败——server 漏传版本时更新仍要能推得动。
    const h = createHarness();
    h.fsImpl.dirs.add("/run/systemd/system");
    h.fsImpl.files.set(USER_UNIT, Buffer.from("[Unit]"));

    const outcome = await h.updater.handleCommand({
      type: "update-worker",
      resourceVersion: "   ",
    });

    expect(outcome).toBe("applied-restarting");
    expect(h.updater.state).toBe("restarting");
    expect(h.fsImpl.files.get(`${INSTALL_DIR}/dist/index.js`)?.toString()).toBe(
      "new-code",
    );
    expect(
      h.fsImpl.files.get(`${INSTALL_DIR}/dist.prev/index.js`)?.toString(),
    ).toBe("old-code");
  });

  it("降级执行同样受 sha256 铁律约束：校验不过照样放弃，dist 一个字节不动", async () => {
    const h = createHarness({ tarballSha: "f".repeat(64) });

    const outcome = await h.updater.handleCommand({
      type: "update-worker",
      resourceVersion: "",
    });

    expect(outcome).toBe("aborted");
    expect(h.updater.state).toBe("pending");
    expect(h.fsImpl.files.get(`${INSTALL_DIR}/dist/index.js`)?.toString()).toBe(
      "old-code",
    );
    expect(await h.fsImpl.exists(`${INSTALL_DIR}/dist.prev`)).toBe(false);
  });

  it("降级执行在 version.json 缺失时仍然放弃（校验不可省）", async () => {
    const h = createHarness();
    h.fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("worker-src.version.json")
        ? new Response("nope", { status: 404, statusText: "Not Found" })
        : new Response(new Uint8Array(TARBALL), { status: 200 }),
    );

    const outcome = await h.updater.handleCommand({
      type: "update-worker",
      resourceVersion: "",
    });

    expect(outcome).toBe("aborted");
    expect(h.calls.some((call) => call.command === "tar")).toBe(false);
  });
});

describe("update-worker 指令信封（对齐 server Todo 3 的入队形态）", () => {
  it("resourceVersion 形态：{type,resourceVersion} 触发完整执行链", async () => {
    const h = createHarness();
    h.fsImpl.dirs.add("/run/systemd/system");
    h.fsImpl.files.set(USER_UNIT, Buffer.from("[Unit]"));

    const outcome = await h.updater.handleCommand({
      type: "update-worker",
      resourceVersion: "v2",
    });

    expect(outcome).toBe("applied-restarting");
    expect(h.updater.debugState.appliedVersion).toBe("v2");
  });

  it("payload.version 形态：payload 优先于 resourceVersion（server 换负载形态也不炸）", () => {
    expect(
      readUpdateCommandVersion({
        type: "update-worker",
        resourceVersion: "rv-1",
        payload: { version: "pv-2" },
      }),
    ).toBe("pv-2");
  });

  it("resourceVersion 回退：payload 缺席时读 resourceVersion", () => {
    expect(
      readUpdateCommandVersion({
        type: "update-worker",
        resourceVersion: "rv-1",
      }),
    ).toBe("rv-1");
  });

  it("payload.version 存在时 resourceVersion 完全不参与取值", async () => {
    const h = createHarness({
      // 发布物自称 v2；指令以 payload 形态下发同一个版本号
      versionJson: JSON.stringify({ version: "v2", sha256: TARBALL_SHA }),
    });

    const outcome = await h.updater.handleCommand({
      type: "update-worker",
      resourceVersion: "rv-完全不同的版本",
      payload: { version: "v2" },
    });

    // 若误读了 resourceVersion，这轮会因版本不符被放弃
    expect(outcome).toBe("applied-ready-manual");
    expect(h.updater.debugState.appliedVersion).toBe("v2");
  });

  it("两处版本皆空 → undefined（执行器据此降级，不硬失败）", () => {
    expect(
      readUpdateCommandVersion({
        type: "update-worker",
        resourceVersion: "  ",
      }),
    ).toBeUndefined();
    expect(
      readUpdateCommandVersion({
        type: "update-worker",
        resourceVersion: "rv-1",
        payload: { version: "   " },
      }),
    ).toBeUndefined();
  });
});

describe("WorkerUpdater 无 systemd（决策⑤：只标记不退出）", () => {
  it("无 unit：不调用 restart，落在 ready-manual，进程继续（无 exit）", async () => {
    const h = createHarness();
    h.fsImpl.dirs.add("/run/systemd/system"); // 有 systemd 运行时，但没有 unit 文件

    const outcome = await h.updater.handleCommand({ ...UPDATE_CMD });

    expect(outcome).toBe("applied-ready-manual");
    expect(h.updater.state).toBe("ready-manual");
    expect(h.calls.some((call) => call.args.includes("restart"))).toBe(false);
    // 新码确实落盘（等人工重启即生效），旧码留证
    expect(h.fsImpl.files.get(`${INSTALL_DIR}/dist/index.js`)?.toString()).toBe(
      "new-code",
    );
    expect(
      h.fsImpl.files.get(`${INSTALL_DIR}/dist.prev/index.js`)?.toString(),
    ).toBe("old-code");
  });

  it("systemctl restart 失败（如总线不可用）：同样落 ready-manual，不谎报 restarting", async () => {
    const h = createHarness({ systemctlExitCode: 1 });
    h.fsImpl.dirs.add("/run/systemd/system");
    h.fsImpl.files.set(USER_UNIT, Buffer.from("[Unit]"));

    const outcome = await h.updater.handleCommand({ ...UPDATE_CMD });

    expect(outcome).toBe("applied-ready-manual");
    expect(h.updater.state).toBe("ready-manual");
  });

  /**
   * 回归（2026-11-18 线上）：`systemctl restart <自身 unit>` 会给本进程发 SIGTERM，
   * `close` 事件此时 code 为 **null**。旧实现把 null 判成失败 ⇒ 落 ready-manual +
   * 每轮心跳重复提示「已下载待手动重启」，运维看到的正是「点更新没反应」。
   * 实际重启已经发生、新码已经在跑。
   */
  it("systemctl restart 被 SIGTERM 终止（退出码 null）→ 视为重启已生效，落 restarting", async () => {
    const h = createHarness({ systemctlExitCode: null });
    h.fsImpl.dirs.add("/run/systemd/system");
    h.fsImpl.files.set(USER_UNIT, Buffer.from("[Unit]"));

    const outcome = await h.updater.handleCommand({ ...UPDATE_CMD });

    expect(outcome).toBe("applied-restarting");
    expect(h.updater.state).toBe("restarting");
    // 新码已覆盖
    expect(h.fsImpl.files.get(`${INSTALL_DIR}/dist/index.js`)?.toString()).toBe(
      "new-code",
    );
  });

  it("systemctl 不存在（无二进制）：探测直接判否", async () => {
    const h = createHarness({ hasSystemctl: false });

    expect(await h.updater.handleCommand({ ...UPDATE_CMD })).toBe(
      "applied-ready-manual",
    );
    expect(h.updater.state).toBe("ready-manual");
  });
});

describe("WorkerUpdater 自动回滚（计划决策②）", () => {
  /** 覆盖完成但从未注册成功（无 systemd → ready-manual），用于回滚场景。 */
  async function applyWithoutRegister(options: HarnessOptions = {}) {
    const h = createHarness(options);
    await h.updater.handleCommand({ ...UPDATE_CMD });
    expect(h.updater.state).toBe("ready-manual");
    expect(h.updater.debugState.registeredSinceUpdate).toBe(false);
    return h;
  }

  it("register 连续失败达阈值 → dist→dist.failed、dist.prev→dist、重启、rolledback", async () => {
    const h = await applyWithoutRegister();
    h.fsImpl.dirs.add("/run/systemd/system");
    h.fsImpl.files.set(USER_UNIT, Buffer.from("[Unit]"));
    for (let i = 0; i < 5; i += 1) {
      h.updater.noteRegisterFailure();
    }

    expect(await h.updater.maybeRollback()).toBe(true);

    expect(h.updater.state).toBe("rolledback");
    expect(h.updater.rolledBack).toBe(true);
    expect(h.fsImpl.files.get(`${INSTALL_DIR}/dist/index.js`)?.toString()).toBe(
      "old-code",
    );
    expect(
      h.fsImpl.files.get(`${INSTALL_DIR}/dist.failed/index.js`)?.toString(),
    ).toBe("new-code");
    expect(await h.fsImpl.exists(`${INSTALL_DIR}/dist.prev`)).toBe(false);
    expect(
      h.calls.some(
        (call) => call.command === "systemctl" && call.args.includes("restart"),
      ),
    ).toBe(true);
  });

  it("时长阈值：注册确有失败但未达次数阈值，过 5 分钟也回滚", async () => {
    const h = await applyWithoutRegister();
    h.updater.noteRegisterFailure();

    h.clock.t += 5 * 60_000 + 1;
    expect(await h.updater.maybeRollback()).toBe(true);
    expect(h.updater.state).toBe("rolledback");
  });

  it("ready-manual 等人工重启期间注册一直正常：不回滚（否则会撤销刚下好的包）", async () => {
    const h = await applyWithoutRegister();
    h.clock.t += 30 * 60_000;

    expect(await h.updater.maybeRollback()).toBe(false);
    expect(h.updater.state).toBe("ready-manual");
    expect(h.fsImpl.files.get(`${INSTALL_DIR}/dist/index.js`)?.toString()).toBe(
      "new-code",
    );
  });

  it("register 成功过：新码已被认可，永不回滚", async () => {
    const h = await applyWithoutRegister();
    h.updater.noteRegisterSuccess();
    for (let i = 0; i < 9; i += 1) {
      h.updater.noteRegisterFailure();
    }
    h.updater.noteRegisterSuccess();

    expect(await h.updater.maybeRollback()).toBe(false);
    expect(h.updater.state).toBe("ready-manual");
    expect(h.fsImpl.files.get(`${INSTALL_DIR}/dist/index.js`)?.toString()).toBe(
      "new-code",
    );
  });

  it("未更新过时：注册再失败也不回滚（没有 dist.prev 语义）", async () => {
    const h = createHarness();
    for (let i = 0; i < 9; i += 1) {
      h.updater.noteRegisterFailure();
    }
    h.clock.t += 60 * 60_000;

    expect(await h.updater.maybeRollback()).toBe(false);
    expect(h.updater.state).toBeUndefined();
    expect(h.updater.rolledBack).toBe(false);
  });

  it("无 dist.prev（首装）：达阈值也不自动回滚，只告警", async () => {
    const h = await applyWithoutRegister();
    await h.fsImpl.rm(`${INSTALL_DIR}/dist.prev`);
    for (let i = 0; i < 5; i += 1) {
      h.updater.noteRegisterFailure();
    }

    expect(await h.updater.maybeRollback()).toBe(false);
    expect(h.updater.state).toBe("ready-manual");
    expect(h.updater.debugState.rollbackAttempted).toBe(true);
  });

  it("防震荡：一次回滚之后不再自动动作（后续失败只忽略）", async () => {
    const h = await applyWithoutRegister();
    for (let i = 0; i < 5; i += 1) {
      h.updater.noteRegisterFailure();
    }
    expect(await h.updater.maybeRollback()).toBe(true);

    const opsAfterRollback = h.fsImpl.ops.length;
    h.updater.noteRegisterFailure();
    h.clock.t += 60 * 60_000;
    expect(await h.updater.maybeRollback()).toBe(false);
    expect(h.fsImpl.ops).toHaveLength(opsAfterRollback);
    expect(h.updater.state).toBe("rolledback");
  });

  it("无 systemd 时的回滚：文件换回 dist.prev，不假装重启成功", async () => {
    const h = await applyWithoutRegister();
    for (let i = 0; i < 5; i += 1) {
      h.updater.noteRegisterFailure();
    }

    expect(await h.updater.maybeRollback()).toBe(true);

    expect(h.fsImpl.files.get(`${INSTALL_DIR}/dist/index.js`)?.toString()).toBe(
      "old-code",
    );
    expect(h.updater.state).toBe("rolledback");
    expect(h.updater.rolledBack).toBe(true);
    expect(h.calls.some((call) => call.args.includes("restart"))).toBe(false);
  });

  it("npm ci 失败 → 立即恢复 dist.prev + 上报 rolledback + 后续不再自动动作", async () => {
    const h = createHarness({ remoteLock: LOCK_V2, npmCiExitCode: 1 });

    const outcome = await h.updater.handleCommand({ ...UPDATE_CMD });

    expect(outcome).toBe("aborted");
    expect(h.updater.state).toBe("rolledback");
    expect(h.updater.rolledBack).toBe(true);
    expect(h.fsImpl.files.get(`${INSTALL_DIR}/dist/index.js`)?.toString()).toBe(
      "old-code",
    );
    expect(await h.fsImpl.exists(`${INSTALL_DIR}/dist.prev`)).toBe(false);
    // 依赖装不上是确定性失败 → 不会再去重试覆盖
    h.updater.noteRegisterFailure();
    expect(await h.updater.maybeRollback()).toBe(false);
    expect(h.fsImpl.files.get(`${INSTALL_DIR}/dist/index.js`)?.toString()).toBe(
      "old-code",
    );
  });
});

describe("WorkerUpdater 注册计数", () => {
  it("成功清零连续失败计数", () => {
    const h = createHarness();
    h.updater.noteRegisterFailure();
    h.updater.noteRegisterFailure();
    h.updater.noteRegisterSuccess();

    expect(h.updater.debugState.consecutiveRegisterFailures).toBe(0);
  });
});

/**
 * 两端共享契约守卫（worker ↔ server）。
 *
 * 存在理由：updateState/rolledBack 是跨进程的字面量契约，worker 是独立 npm 包、无法
 * import server 代码，两端各写一份。字段名或取值漂移不会让任何一侧编译失败，只会让
 * 更新状态静默丢失（server 的 @IsIn 把未知值判为「未上报」，UI 永远停在旧状态）。
 * 故照 memory-refcount.migration.spec.ts 的源码扫描守卫先例，把不变量钉死：
 * worker 上报的字段名与状态取值必须与 server DTO/常量**逐字一致**。
 */
describe("共享状态契约（worker 上报 ↔ server DTO 逐字一致）", () => {
  const SERVER_DIR = path.resolve(
    __dirname,
    "..",
    "..",
    "..",
    "server",
    "src",
    "workers",
  );
  const serverSource = (relative: string): string =>
    fs.readFileSync(path.join(SERVER_DIR, relative), "utf8");

  it("worker 的 5 个状态取值与 server WORKER_UPDATE_STATES 完全一致（顺序与拼写）", () => {
    const serverEnum = serverSource("worker-update-state.ts");
    // 取出 server 侧 `KEY: 'value',` 形式的枚举项，逐字比对
    const serverEntries = [
      ...serverEnum.matchAll(/^\s+[A-Z_]+:\s*'([^']+)',/gm),
    ].map((m) => m[1]);
    const workerEntries = Object.values(WORKER_UPDATE_STATES);

    expect(serverEntries.length).toBe(workerEntries.length);
    expect([...workerEntries].sort()).toEqual([...serverEntries].sort());
    expect(workerEntries).toContain("ready-manual");
    expect(workerEntries).toContain("rolledback");
  });

  it("register DTO 逐字接受 updateState + rolledBack（字段名漂移守卫）", () => {
    const dto = serverSource(path.join("dto", "register-worker.dto.ts"));
    expect(dto).toMatch(/updateState\?:/);
    expect(dto).toMatch(/rolledBack\?:/);
    // 两者都必须是可选（缺席 = 未上报，旧 worker 兼容）
    expect(dto).toMatch(/@IsOptional\(\)[\s\S]{0,200}updateState\?:/);
  });

  it("heartbeat DTO 逐字接受 updateState + rolledBack（字段名漂移守卫）", () => {
    const dto = serverSource(path.join("dto", "heartbeat-worker.dto.ts"));
    expect(dto).toMatch(/updateState\?:/);
    expect(dto).toMatch(/rolledBack\?:/);
  });

  it("server 收敛规则认得 rolledback/rolledBack（否则指令永不收敛死循环）", () => {
    const service = serverSource("workers.service.ts");
    expect(service).toMatch(/UPDATE_WORKER:\s*'update-worker'/);
    expect(service).toMatch(/dto\.rolledBack === true/);
  });
});

describe("robustRename（EXDEV 跨设备回退，compose e2e 实测缺陷）", () => {
  it("EXDEV 时回退 copy+rm 且不抛", async () => {
    const calls: string[] = [];
    await robustRename(
      async () => {
        const err = new Error(
          "cross-device link not permitted",
        ) as NodeJS.ErrnoException;
        err.code = "EXDEV";
        throw err;
      },
      async (from, to) => {
        calls.push(`cp:${from}->${to}`);
      },
      async (target) => {
        calls.push(`rm:${target}`);
      },
      "/app/dist",
      "/app/dist.prev",
    );
    expect(calls).toEqual(["cp:/app/dist->/app/dist.prev", "rm:/app/dist"]);
  });

  it("非 EXDEV 错误原样抛出且不回退", async () => {
    const err = new Error("EACCES") as NodeJS.ErrnoException;
    err.code = "EACCES";
    await expect(
      robustRename(
        async () => {
          throw err;
        },
        async () => {
          throw new Error("不应触达 cp");
        },
        async () => {
          throw new Error("不应触达 rm");
        },
        "a",
        "b",
      ),
    ).rejects.toThrow("EACCES");
  });

  it("rename 成功时不触发 cp/rm", async () => {
    const calls: string[] = [];
    await robustRename(
      async () => {
        calls.push("rename");
      },
      async () => {
        calls.push("cp");
      },
      async () => {
        calls.push("rm");
      },
      "a",
      "b",
    );
    expect(calls).toEqual(["rename"]);
  });
});

/**
 * Windows 重启桥（2026-11-21 新增）。
 *
 * ── 为什么这些测试值得写 ──────────────────────────────────────────────
 * 这段代码**永远在本机（macOS/Linux）跑不到**（`process.platform === 'win32'` 才进），
 * 而它负责的是一次真实升级的最后一环：把新码拉起来。写错的后果是
 * 「文件换了、进程还是旧码」——最典型的静默失败（用户以为升了，实际没生效）。
 *
 * 因此这里直接测**私有实现的两个可判定的部分**：
 * 1. `detectWindowsHost`：服务 / 计划任务两种托管都要认（安装器在下载不到 WinSW 时
 *    会回退计划任务，只认服务会让那批部署永远卡在 ready-manual）；
 * 2. `launchWindowsRestartHelper`：助手脚本必须真的写到盘上、内容里必须是
 *    **等 PID 退出再启动**（顺序写反 = 启动的是旧码），且服务名/任务名正确落到命令上。
 *
 * ⚠️ 平台分支本身不 mock（`process.platform` 不可写）；这里**直接调私有方法**，
 * 它们本身不含平台判断 —— 平台判断只在 `attemptRestart` 的分流处。
 */
describe("Windows 重启桥（detectWindowsHost / launchWindowsRestartHelper）", () => {
  /** 取 updater 的私有实现（测试专用）。 */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const priv = (u: WorkerUpdater): any => u as any;

  /** 造一个只关心 Windows 探测与派发的 updater（run 结果按命令名路由）。 */
  function makeWinUpdater(
    route: (command: string, args: string[]) => CommandOutcome,
    env: NodeJS.ProcessEnv = {},
  ) {
    const fsImpl = new FakeFs();
    fsImpl.dirs.add(INSTALL_DIR);
    const calls: Array<{ command: string; args: string[] }> = [];
    const updater = new WorkerUpdater({
      serverUrl: "http://server.example.com",
      installDir: INSTALL_DIR,
      activeSessionCount: () => 0,
      fetchImpl: jest.fn() as unknown as typeof fetch,
      fsImpl,
      run: async (command, args) => {
        calls.push({ command, args });
        return route(command, args);
      },
      now: () => 1,
      env: { ...BASE_ENV, ...env },
      logger: { info: () => {}, warn: () => {}, debug: () => {} },
    });
    return { updater, fsImpl, calls };
  }

  const ok = (): CommandOutcome => ({ code: 0, stdout: "", stderr: "" });
  const fail = (code = 1): CommandOutcome => ({ code, stdout: "", stderr: "" });

  it("服务存在 → 认作 service（计划任务无需再探）", async () => {
    const { updater } = makeWinUpdater((cmd) =>
      cmd === "sc.exe" ? ok() : fail(),
    );
    const host = await priv(updater).detectWindowsHost();
    expect(host).toEqual({ kind: "service", name: "vteam-worker" });
  });

  it("服务不存在但计划任务存在 → 认作 task（内网无 WinSW 时的回退形态）", async () => {
    const { updater, calls } = makeWinUpdater((cmd) =>
      cmd === "sc.exe" ? fail(1060) : ok(),
    );
    const host = await priv(updater).detectWindowsHost();
    expect(host).toEqual({ kind: "task", name: "vteam-worker" });
    // 两个探测都要跑过：先服务后任务
    expect(calls.map((c) => c.command)).toEqual(["sc.exe", "schtasks.exe"]);
  });

  it("两者都不存在 → null（调用方据此走 ready-manual，不瞎派助手）", async () => {
    const { updater } = makeWinUpdater(() => fail(1060));
    expect(await priv(updater).detectWindowsHost()).toBeNull();
  });

  it("服务名可由 WORKER_WINDOWS_SERVICE_NAME 覆盖（安装器 -ServiceName 自定义场景）", async () => {
    const { updater, calls } = makeWinUpdater(
      (cmd) => (cmd === "sc.exe" ? ok() : fail()),
      {
        WORKER_WINDOWS_SERVICE_NAME: "my-vteam-worker",
      },
    );
    const host = await priv(updater).detectWindowsHost();
    expect(host).toEqual({ kind: "service", name: "my-vteam-worker" });
    expect(calls[0]!.args).toContain("my-vteam-worker");
  });

  it("派发 service 助手：脚本先等 PID 消失，再 sc start <服务名>", async () => {
    const { updater, fsImpl, calls } = makeWinUpdater(() => ok());
    const helper = await priv(updater).launchWindowsRestartHelper({
      kind: "service",
      name: "vteam-worker",
    });

    expect(helper).toBe(path.join(INSTALL_DIR, "update-restart.cmd"));
    const content = fsImpl.files.get(helper!)?.toString("utf8") ?? "";

    // ① 必须包含「等本进程 PID 退出」的循环（否则会在旧进程还活着时就 start，等于没重启）
    expect(content).toContain(`tasklist /FI "PID eq ${process.pid}"`);
    // ② 必须 sc start 到正确名字
    expect(content).toContain('sc.exe start "vteam-worker"');
    // ③ 关键顺序：等待循环出现在 sc start 之前
    expect(content.indexOf("tasklist /FI")).toBeLessThan(
      content.indexOf("sc.exe start"),
    );
    // ④ 派发用 cmd /c start（脱离进程树），不是裸 spawn
    const launch = calls.find((c) => c.command === "cmd.exe");
    expect(launch).toBeDefined();
    expect(launch!.args).toContain("start");
    expect(launch!.args).toContain(helper);
  });

  it("派发 task 助手：走 schtasks /Run 而不是 sc", async () => {
    const { updater, fsImpl } = makeWinUpdater(() => ok());
    const helper = await priv(updater).launchWindowsRestartHelper({
      kind: "task",
      name: "vteam-worker",
    });
    const content = fsImpl.files.get(helper!)?.toString("utf8") ?? "";
    expect(content).toContain('schtasks.exe /Run /TN "vteam-worker"');
    expect(content).not.toContain("sc.exe start");
  });

  it("写助手失败 → undefined（调用方回退 ready-manual，不假装已重启）", async () => {
    const { updater, fsImpl } = makeWinUpdater(() => ok());
    jest.spyOn(fsImpl, "writeFile").mockRejectedValueOnce(new Error("EACCES"));
    const helper = await priv(updater).launchWindowsRestartHelper({
      kind: "service",
      name: "vteam-worker",
    });
    expect(helper).toBeUndefined();
  });

  it("派发失败（cmd 非 0）→ undefined（同上：宁可人工，不谎报）", async () => {
    const { updater } = makeWinUpdater((cmd) =>
      cmd === "cmd.exe" ? fail(1) : ok(),
    );
    const helper = await priv(updater).launchWindowsRestartHelper({
      kind: "service",
      name: "vteam-worker",
    });
    expect(helper).toBeUndefined();
  });
});

/**
 * `canSelfUpdate`：随注册上报给控制面，决定 UI 显示「更新」按钮还是「复制升级命令」。
 *
 * ⚠️ 这条能力位是**本轮 UI 改造的前提**：控制面若拿不到它（旧 worker 为 undefined），
 * 就只能保守地按"不能自更新"处理 —— 那正是 Windows/旧节点的现状。
 * 平台分支在 mac/Linux 上无法直接触发 win32，故这里只钉住"当前平台应给出什么"，
 * Windows 的真实取值靠 `isWindowsSelfUpdateAllowed` 的环境变量语义保证（见下）。
 */
describe("canSelfUpdate（上报给控制面的自更新能力）", () => {
  it("非 Windows 平台 → true（POSIX 走 systemd；无 systemd 时运行期落 ready-manual）", () => {
    if (process.platform === "win32") {
      return; // 在 Windows 上跑时由下一条覆盖
    }
    const { updater } = createHarness();
    expect(updater.canSelfUpdate).toBe(true);
  });

  it("Windows + 未开逃生开关 → false（缺省关闭，见 WORKER_WINDOWS_SELF_UPDATE）", () => {
    // 无法改 process.platform；直接验证开关解析语义（Windows 分支的唯一变量）
    const { updater } = createHarness({ env: {} });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const allowed = (updater as any).isWindowsSelfUpdateAllowed();
    expect(allowed).toBe(false);
  });

  it("Windows 逃生开关接受 1/true/yes/on/y（大小写不敏感）", () => {
    for (const raw of ["1", "true", "YES", "on", "y"]) {
      const { updater } = createHarness({
        env: { WORKER_WINDOWS_SELF_UPDATE: raw },
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((updater as any).isWindowsSelfUpdateAllowed()).toBe(true);
    }
    const { updater } = createHarness({
      env: { WORKER_WINDOWS_SELF_UPDATE: "0" },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((updater as any).isWindowsSelfUpdateAllowed()).toBe(false);
  });
});
