# worker — opencode 执行节点

vteam 的 worker 端：独立于 `server/`（NestJS）的 Node 进程，负责拉起真实的 `opencode serve` 子进程，代理并执行虚拟团队中 Agent 的会话。

## 职责

- **会话执行**：通过 `OpenCodeDriver` 抽象封装 opencode serve REST API（createSession / sendMessage / getMessages / abort / listModels / listAgents / listQuestions / listPermissions / listTodos …），默认实现是 **v2 驱动**（`V2Driver`，`/api` 前缀契约）；`prompt-await` 以终态闸门判定完成
- **事件回流**：注册（`X-Worker-Token`）、定时心跳、事件上送（seq 单调递增 + 失败重试不阻塞），server 经 `worker-event.ingress` 消费
- **执行端点**：`node:http` 提供 `/execute`（默认 4198），首字超时 abort（`WORKER_FIRST_TOKEN_TIMEOUT_MS`），空闲判死（`instance-tracker`）
- **独立模式配置下推**：`POST /config/{skills,tools,mcp-servers,agent-policies,model-credentials,git-credentials,restart}`
  （**仅 `WORKER_STANDALONE=true` 挂载**，无需控制面即可下推；声明式替换，写后返回 `restart: required`，
  再调 `/config/restart` 生效。注册模式下返回 404 + 引导，避免与控制面拉取形成双事实源）
- **独立模式插件直接注册**：`POST /config/plugins`（提交完整插件集合，file/npm/git 三种来源；
  `GET /config/plugins` 读状态快照）。声明式替换，worker 直接安装/卸载/热重载并回报 `statuses`，
  返回 `restart: not-required`（无需再调 `/config/restart`）。文件插件以 `fileContentBase64` 带入，
  不接受 server 下载地址；仅 opencode 引擎可用，dsh/注册模式返回 503/404
- **凭证注入**：模型凭据下发后写入隔离配置域的 `auth.json` **并**写进 provider 段的 `settings.apiKey`（v2 不从 `auth.json` 取 key）；git 经 `GIT_SSH_COMMAND` 注入 SSH 私钥
- **MCP 客户端**：探测 server 的 `vteam` MCP 工具可用性（`mcp-status-probe`），注入自定义工具（`resources/custom-tool`，落 `.opencode/plugins/` 的 v2 插件形态）
- **产出物抽取**：`artifact-extract` 从会话结果中识别并上报 `submit_artifact` 产出物
- **优雅重启**：`restart-coordinator` 协调 opencode serve 重启与实例重建

## 前置条件

| 依赖 | 版本要求 | 说明 |
|------|---------|------|
| Node.js | >= 18 | `node --version` 确认 |
| opencode CLI | **v2（主版本 ≥ 2）**；**镜像锁版 `@opencode/cli@2.0.32`**，**物理机安装脚本缺省跟 npm `latest`** | `command -v opencode` 确认，需在 PATH 中。`opencode --version` 输出形如 `opencode v2.0.28`；**主版本 < 2 时 worker 启动 fail-fast**（**无 v1 例外**：v1 驱动已随 v2 切换删除，版本闸门无条件要求主版本 ≥ 2；`OPENCODE_V2_ENABLED=false` 不是回退手段，只会让 worker 在 `loadConfig` 阶段直接抛错）。⚠️ 主版本 **≥ 3** 时物理机安装脚本会**硬失败退出**（worker 驱动只验证过 v2） |

## 安装

```bash
cd worker
npm install
```

### 物理机 / 集群外安装（install-worker.sh 一键安装）

控制面安装向导页（`/workers/install`）生成的 curl 命令会把 `web/public/install-worker.sh`
拉到目标机器上执行：脚本自动装 node / opencode CLI、下载 worker 发布包、写好 `.env`
（含 v2 恒开鉴权的 `OPENCODE_SERVER_PASSWORD`）并注册 systemd 服务。

- **opencode 版本缺省 = npm 的 `latest` 标签**（`@opencode/cli@latest` = 最新已发布的 v2）：
  裸机安装跟随上游发布，不把版本钉死在某个硬编码值上；命令里带 `--opencode <版本>` 可**钉版**
  （可复现安装），例如 `--opencode 2.0.32`。
- ⚠️ **worker 镜像那条路单独锁版 2.0.32**（`worker/Dockerfile` 的 `ARG OPENCODE_CLI_SPEC`）——
  镜像里的 opencode 在**构建期**定死，与脚本的 `latest` 缺省互不影响 ⇒ 两条安装路径可能落在
  不同 opencode 版本上（但都满足 worker 的「主版本 ≥ 2」闸门）。
- ⚠️ **脚本拒绝 v3+ 的 opencode**：装出来的 opencode 主版本 ≥ 3 时脚本**硬失败退出**——worker
  驱动只对着 v2 验证过，而 worker 自身的版本闸门只拦 `< 2` ⇒ v3 会被放行、到运行期才以难排查的
  方式失败（契约漂移）⇒ 请钉一个 v2 版本，如 `--opencode 2.0.32`。

### Windows（原生，预览）

> **首版预览**：只支持 opencode 引擎、Windows 原生运行（非 WSL、非 Docker Desktop）。
> ⚠️ **本仓库的 Windows 改动尚未在 Windows 真机验证**：已在 GitHub Actions `windows-latest` 实测的是**上游侧**
> （`@opencode/cli@2.0.32` 可装、`opencode --version`/`serve` 可用、`tar.exe` 可解 `.tar.gz`）以及**旧 worker 的失败点**
> （`spawn opencode ENOENT`、`process.kill(-pid)` ESRCH、无 `HOME`）。本仓库改动的真机复验清单见
> [docs/windows-worker-feasibility.md](../docs/windows-worker-feasibility.md)（§8）。

**首版范围**

| 项 | 状态 |
|----|------|
| 操作系统 | Windows 10 1809+ / Windows 11，x64（Server 2019+ 未验证） |
| 执行引擎 | **仅 `opencode`**；`WORKER_ENGINE=dsh` 在 Windows 上**启动即报错**（dsh 的 Linux 沙箱链不可用，不做静默回退） |
| 自更新 | **默认不支持**（Windows 没有 systemd，`update-worker` 指令落 `ready-manual` 不执行）；升级 = 停服务/重装后替换 `dist` 再启动。逃生开关 `WORKER_WINDOWS_SELF_UPDATE=1` 只在**自备服务重启桥**时使用（风险自负） |
| 服务化/开机自启 | 仓库暂只提供防火墙脚本与运维说明：[scripts/windows/README.md](scripts/windows/README.md)；安装器属 M1 计划，尚未落地 |

**前置条件**

| 依赖 | 版本要求 | 说明 |
|------|---------|------|
| Node.js | >= 18（推荐 22 LTS） | 官方安装包或便携 zip 均可；`node --env-file`（读 `.env`）需要 >= 20.6 |
| opencode CLI | **v2，主版本 ≥ 2**（本仓库对着 `@opencode/cli@2.0.32` 验证） | `npm install -g @opencode/cli@2.0.32` —— ⚠️ **已实测可用，但属上游未承诺渠道**（上游文档写明 Windows 包管理器不受支持）⇒ 装完**必须** `opencode --version` 自检，失败就别继续 |
| Git for Windows | 任意近期版本 | 提供 `git.exe` / `ssh.exe`，需在 PATH（worker 的 git 工具族与凭证注入依赖） |
| tar.exe | Win10 1803+ 自带（`System32\tar.exe` = bsdtar） | 用于解 `worker-src.tar.gz`；`Expand-Archive` **不支持** `.tar.gz` |
| 管理员权限 | 仅防火墙规则 / 安装 Windows 服务需要 | 前台运行不需要管理员 |

**一键安装（预览，M1）**

控制面「Worker 管理 → 新增 Worker → 安装方式」选 **Windows PowerShell**，复制生成的命令，在**管理员 PowerShell** 执行；
也可手工两条（`-SrcUrl` 必须指向 **web origin**，不是 SERVER_URL）：

```powershell
Invoke-WebRequest -UseBasicParsing '<web-origin>/install-worker.ps1' -OutFile "$env:TEMP\install-worker.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\install-worker.ps1" `
  -Server '<server-url>' -SrcUrl '<web-origin>/worker-src.tar.gz' `
  -WorkerId '<worker-id>' -Concurrency 8 -Token '<token>' [-AdvertiseHost '<worker-lan-ip>']
```

脚本自举便携 Node / opencode v2、下载 worker 发布包、生成 `.env`（含随机 serve 密码）、注册服务
`vteam-worker`（WinSW 2.12 主选 / 计划任务回退）并放行 4198；重复执行 = 幂等升级。
⚠️ **安装器与服务化脚本为预览、尚未在 Windows 真机验证**（设计/未验证点见
[docs/deployment.md §8.1.2](../docs/deployment.md) 与 [scripts/windows/README.md](scripts/windows/README.md)）。
以下是手工/排障路径。

```powershell
# 安装 opencode 并解析 OPENCODE_BIN（PowerShell）
npm install -g @opencode/cli@2.0.32
opencode --version                      # 期望：opencode v2.0.32；失败不要继续
$prefix = (npm prefix -g).Trim()
Join-Path $prefix 'opencode.cmd'        # ← 这个绝对路径就是 OPENCODE_BIN 该填的值
```

**配置要点**（Windows 相关项；其余见下方「环境变量」表与 [scripts/windows/README.md](scripts/windows/README.md)）

| 变量/项 | Windows 建议值 | 说明 |
|--------|---------------|------|
| `OPENCODE_BIN` | `<npm 全局前缀>\opencode.cmd`（或 `...\node_modules\@opencode\cli\bin\opencode.exe`） | **强烈建议显式设置**：npm 在 Windows 只生成 `.cmd`/`.ps1` shim，裸 `spawn('opencode')` 会 ENOENT。**不要**指向 `where.exe opencode` 第一条那个无扩展名 shim（Git Bash 用） |
| `OPENCODE_SERVER_PASSWORD` | 随机 32 字节 hex | v2 serve 恒开鉴权，**必填**；为空则 worker 启动 fail-fast |
| `WORK_DIR` | 缺省 `%LOCALAPPDATA%\vteam-worker` | Windows 缺省不再用 `/data/vteam-worker`（普通用户建不了 `C:\data`）；服务化建议显式指向安装目录下的 `work\`。启动时会做可写性 preflight：不可写则**启动即报错**（而不是跑到一半失败） |
| `WORKER_ADVERTISE_HOST` | `http://<worker 局域网 IP>` | **Windows 上强烈建议显式填**：装了 WSL2/Hyper-V/Docker Desktop 的机器自动探测可能选中 `vEthernet` 的 172.x ⇒ 控制面连不上 → 注册成功但派发全失败 |
| `WORKER_EXEC_PORT` | `4198` | 执行端点端口；防火墙只放行这个端口 |
| 防火墙入站 | 放行 TCP `4198`（Domain,Private） | 用 `scripts\windows\enable-firewall.ps1`（见下）；**不要**放行 serve 端口 |
| `OPENCODE_SERVE_HOSTNAME` | `127.0.0.1`（缺省，勿改） | v2 控制面只连执行端点、不直连 serve；serve 保留回环更安全 |

```powershell
# 防火墙（管理员 PowerShell；路径按仓库位置调整）——只放行执行端点 4198
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows\enable-firewall.ps1
# 预演不改动：
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows\enable-firewall.ps1 -WhatIf
# 回滚：
Remove-NetFirewallRule -Name 'vteam-worker-exec'
```

**启动方式**

```powershell
cd <worker 目录>
npm install
npm run build                          # 产出 dist\index.js
node --env-file=.env dist\index.js     # Node >= 20.6 直接读 .env；Node 18 的加载方式见 scripts\windows\README.md
# 也可用 npm start（= node dist\index.js）；但它**不会**读 .env，需先把变量导入当前进程
```

- Windows 没有 systemd：**服务化/开机自启/日志滚动/卸载清理**见 [scripts/windows/README.md](scripts/windows/README.md)（WinSW 2.12 主选、NSSM 备选，**均未真机验证**）。
- **自更新在 Windows 暂不支持**：升级 = 停服务（或停前台进程）→ 用新发布包替换 `dist`/`app` → 重启；保留 `work\`、`data\`、`.env`。
- **真机验收**：仓库提供手动触发的 `.github/workflows/windows-worker-smoke.yml`（`workflow_dispatch`），
  在 `windows-latest` 上验证「装 opencode → 平台断言 → worker 真实启动 serve + Basic Auth 200」；本地 macOS 测试全绿不等于 Windows 可用。

**排障（Windows 三条最常见）**

| 现象 | 原因 | 处置 |
|------|------|------|
| 启动日志 `spawn 失败: spawn opencode ENOENT` | 未设 `OPENCODE_BIN`，或指向了无扩展名 shim | 按上文解析 `opencode.cmd` 绝对路径写进 `.env`；`& $env:OPENCODE_BIN --version` 自检 |
| 注册成功、心跳正常，但派发任务全 503 / `fetch failed` | 防火墙未放行 4198，或 `WORKER_ADVERTISE_HOST` 填成虚拟网卡/VPN 地址 | 跑防火墙脚本；在控制面机器 `Test-NetConnection <worker IP> -Port 4198`；重选 advertise 地址（排除 `vEthernet`/WSL/Hyper-V） |
| 控制面显示 opencode 版本 `unknown` | `OPENCODE_BIN` 指向不可执行文件，或 `opencode --version` 本身失败 | 手工跑 `opencode --version`（主版本必须 ≥ 2）；再核对 `& $env:OPENCODE_BIN --version` |

## 构建

```bash
npm run build        # tsc 编译到 dist/
npm run typecheck    # 仅类型检查（不产出）
npm run test         # jest 契约测试
```

## 启动

方式一：部署脚本（推荐，含前置校验与 .env 加载）

```bash
cp .env.example .env   # 首次使用：填入 X_WORKER_TOKEN 等
./scripts/start.sh
```

方式二：手动

```bash
export X_WORKER_TOKEN=change-me-worker-token
npm run build
npm start              # node dist/index.js
```

开发模式（热重载）：

```bash
npm run dev            # tsx src/index.ts
```

## 环境变量

| 变量 | 必填 | 默认值 | 说明 |
|------|------|--------|------|
| `X_WORKER_TOKEN` | 是 | 无 | 注册鉴权 token（对齐协议 `X-Worker-Token` header，与 server 的 `WORKER_TOKEN` 一致） |
| `SERVER_URL` | 否 | `http://localhost:3000` | server 基址（docker compose 内为 `http://server:3000`） |
| `WORKER_MCP_URL` | 否 | 空 | 内置 vteam MCP 地址覆盖（集群外 worker 用；覆盖 server 下发的内置地址。server 默认下发 seed 的 `PLATFORM_MCP_URL`——集群内服务名 `http://server:3000` / `http://vteam-server:3000`，集群外无法解析）；未设置 = 用 server 下发全局地址 |
| `WORKER_ID` | 否 | `w_<hostname>` | worker 唯一 id |
| `WORKER_NAME` | 否 | `<hostname>` | worker 可读名称 |
| `OPENCODE_SERVE_PORT` | 否 | `0` | opencode serve 端口；`0` = OS 随机空闲端口（占用则 +1 重试） |
| `OPENCODE_BIN` | 否 | 空 | opencode CLI 的绝对路径（**Windows 强烈建议设置**：npm 只产 `.cmd`/`.ps1` shim，裸名 `spawn` 会 ENOENT；见下文「Windows」章节）。留空 = 用逻辑命令名 `opencode`（win32 上 worker 会自行 `where` 解析并做 `cmd` 包装兜底） |
| `OPENCODE_SERVER_PASSWORD` | **是**（OpenCode v2 恒开鉴权） | 无 | opencode serve 认证密码（Basic Auth username=opencode）。**为空则 worker 启动 fail-fast**（v2 会自动生成随机密码并打到 stdout，worker 不解析就会全线 401） |
| `OPENCODE_ALLOW_GENERATED_PASSWORD` | 否 | `false` | 逃生开关：为 `1`/`true` 时允许在未配密码的情况下，从 serve stdout 捕获 opencode 自动生成的密码（明文不落日志）；不推荐 |
| `OPENCODE_V2_ENABLED` | 否 | `true` | 驱动模式开关（**vteam 侧开关，不是 opencode 的 CLI flag**）：⚠️ **自 T18 起单轨 v2——显式设 `false` 会让 worker 在 `loadConfig` 阶段直接抛错**（v1 驱动已删除，没有第二个实现可选；错误文案直接指向真正的回退手段：回滚镜像/代码到 v1.0.x + 回滚 opencode 数据卷）。**除显式 `false` 外的任何取值（含缺省未设、非法值告警后回落）都按启用处理**。留一个"看起来能切、实际切不了"的开关只会让故障现场更难解释 |
| `OPENCODE_ISOLATION_ROOT` | 否 | `<HOME>/.opencode-iso` | opencode **隔离配置域**根目录：serve 子进程的 `HOME` / `XDG_CONFIG_HOME` / `XDG_DATA_HOME` / `XDG_STATE_HOME` / `XDG_CACHE_HOME` 全部指向它（其下 `home/ config/ data/ state/ cache/`）。作用 = **替代 v1 的 `--pure`**（v2 无 `--pure` 等价物，隔离是唯一可靠手段）：宿主的全局配置 / 全局插件 / 全局 `AGENTS.md` 不进作用域。⚠️ 受管目录（`/etc/opencode` 等）**不受 XDG 控制**，仍会被 watch |
| `HEARTBEAT_INTERVAL_MS` | 否 | `10000` | 心跳间隔 ms（server 30s = 3 周期判 offline） |
| `LOG_LEVEL` | 否 | `info` | 日志级别 |
| `WORK_DIR` | 否 | POSIX `/data/vteam-worker`；win32 `%LOCALAPPDATA%\vteam-worker` | opencode serve 工作目录（工具注入落点）；启动时会做可写性 preflight，不可写则启动即报错 |
| `OPENCODE_SERVE_HOSTNAME` | 否 | `127.0.0.1` | opencode serve 绑定地址（**v2 控制面不直连 serve**，只调 worker 的执行端点 `:4198` ⇒ 留回环 `127.0.0.1` 即可，更安全；集群外/跨机 worker 也**不必**为控制面改成 `0.0.0.0`） |
| `OPENCODE_SERVE_EXTRA_ARGS` | 否 | `[]` | **透传 opencode 自身 CLI 参数**给 `opencode serve`：**JSON string[]**（如 `["--cors","http://example.com","--log-level","debug"]`），**追加在** worker 固定参数 `serve --port <p> --hostname <h> --print-logs` **之后**。**保留参数不可覆盖**：`serve` / `--port` / `--hostname` / `--print-logs` / `--pure` / `--stdio` / `--service` / `--standalone` / `--server` / `--help` / `-h` / `--version` / `-v` / `--wizard`（含 `--flag=value` 形式）→ `OpencodeServer` **抛错**；非法 JSON / 非 string[] / 空字符串元素 → `loadConfig` **抛错**。哪些 flag opencode 支持取决于锁版（`@opencode/cli@2.4.5`，`opencode serve --help`）；**透传 ≠ 生效**，逐个自测。serve 重启会重跑校验与拼参。 |
| `WORKER_AUTO_UPGRADE_OPENCODE` | 否 | `true` | 启动时检测 opencode 版本，**低于最低支持版本（2.4.5）时自动执行 `npm i -g @opencode/cli@2.4.5`**（worker 自更新只覆盖自身发布包，**不会**升级独立的 opencode npm 包）。升级失败只告警不判死；`0`/`false` 关闭。需要 npm 在 PATH 且对全局安装目录有权限 |
| `WORKER_ADVERTISE_HOST` | 否 | 自动探测本机非回环 IPv4（失败回退 `http://127.0.0.1`） | worker 对控制面公布的基址主机（随注册 capabilities.baseUrl 上报；控制面只取其中的**主机部分** + `capabilities.execPort` 拼执行端点；compose 设 `http://worker`）。未设置时 worker 启动自动探测本机内网 IP 上报（跳过 docker/veth/br- 等虚拟网卡，探测失败才回退回环地址）。**集群外/跨机 worker 若 server 无法访问探测到的地址（多网卡/VPN 等），应显式设置为 server 可达的 worker 地址**（如 `http://<worker 局域网 IP>`），否则 server 连不上 → worker 显示不可用 |
| `GIT_SSH_KEY_PATH` | 否 | 空 | SSH 私钥路径（git 凭证注入 `GIT_SSH_COMMAND`）；空 = 不注入 |
| `WORKER_DEFAULT_MODEL` | 否 | 空 | worker 默认模型 id（随注册上报，分派兜底） |
| `WORKER_EXEC_PORT` | 否 | `4198` | 执行端点端口（node:http POST /execute，与 serve 端口解耦） |
| `WORKER_FIRST_TOKEN_TIMEOUT_MS` | 否 | `300000` | 首字超时 ms（模型时限内无首字输出即 abort；首字出现后无完成超时）。首字/模型探测唯一归 worker；server 侧为 `SILENT_SESSION_WAKE_MS=600000` 滑动事件静默自愈（>300s 不抢跑） |
| `WORKER_MAX_INSTANCES` | 否 | `5` | worker 最大并发会话数（随注册上报，server 按 capacity 分派）；≤0/非法值兜底 5 |
| `WORKER_STANDALONE` | 否 | `false` | 独立模式：`true` = 跳过控制面注册/心跳/资源拉取，serve + 执行端点（`:4198`）照常启动（无 `SERVER_URL` 可达也能起，供本地/SDK 直连执行）；`false`/缺省 = 现行注册模式。可选值：`true`/`false`/`1`/`0`/`yes`/`no`/`on`/`off` |
| `WORKER_WINDOWS_SELF_UPDATE` | 否 | `false` | **Windows 自更新逃生开关**：win32 默认不执行 `update-worker` 指令（状态落 `ready-manual`，跳过版本不变）；仅当已自备服务重启桥时设 `1`/`true` 放开（风险自负）。非 Windows 平台忽略 |

## 集群外 worker 配置（内置 MCP + 执行端点可达地址）

worker 注册时上报 `capabilities.mcpUrl`（env `WORKER_MCP_URL`）与 `capabilities.baseUrl`（env
`WORKER_ADVERTISE_HOST`），server 在 worker 拉取 mcp-servers 时按 worker 覆盖内置 vteam 地址下发
（server/src/mcp-servers/mcp-servers.service.ts），并经 baseUrl 直连 worker 执行端点（exec 端点
node:http 已监听 `0.0.0.0`，无需改动）。

**集群内（compose/k8s）worker 无需配置**：server 下发的默认内置地址（seed `PLATFORM_MCP_URL`）
即集群内服务名（`http://server:3000/...` / `http://vteam-server:3000/...`），worker 可正常解析；
`WORKER_ADVERTISE_HOST` 由编排层注入（compose `http://worker` / k8s headless DNS）。

**集群外 worker 必须配好两处可达性**，否则内置 vteam MCP 探测 failed + 控制面连不上 worker
（显示不可用）——**实际要求是：控制面能到达 `<WORKER_ADVERTISE_HOST 的主机>:4198`**（执行端点，
端口 = `WORKER_EXEC_PORT`，缺省 `4198`）：

```bash
# worker/.env
WORKER_MCP_URL=http://<控制面外部地址>/api/v1/platform-mcp   # 内置 vteam MCP 外部可达地址
WORKER_ADVERTISE_HOST=http://<worker 局域网 IP>              # 控制面可达的 worker 地址（baseUrl）
```

此外 worker 自身还有两项必备配置：`X_WORKER_TOKEN`（注册鉴权，与控制面约定一致）与
`OPENCODE_SERVER_PASSWORD`（v2 serve 恒开鉴权，为空则 worker 启动 fail-fast）。

⚠️ **不必**为控制面把 `OPENCODE_SERVE_HOSTNAME` 改成 `0.0.0.0`：v2 下控制面只连执行端点
（`:4198`），opencode serve 仅在 worker 进程内部使用，留在回环 `127.0.0.1` 更安全。

一键安装（install-worker.sh）可携带 `--mcp-url <url> --advertise-host <url>` 写入上述两处地址
（`--advertise-host` 只填 IP 也可，脚本自动补 `http://` 前缀），并把 `OPENCODE_SERVER_PASSWORD`
（v2 恒开鉴权，脚本随机生成后写入 `.env`）与 `WORKER_EXEC_PORT`（缺省 `4198`）一并写进 `.env`；
`--serve-hostname` 仅为兼容既有安装保留（缺省仍写 `0.0.0.0`，v2 下不参与控制面拨号）。
未提供 `--advertise-host` 时 worker 会自动探测本机非回环 IPv4 上报（探测失败才回退
`http://127.0.0.1`），脚本仅提示不强制（本机/集群内 worker 忽略即可）。
opencode 版本缺省按 npm `latest` 装（可复现安装用 `--opencode 2.0.32` 钉版）——详见上文
「物理机 / 集群外安装」。

探测到内置 MCP 失败且地址为集群内服务名时，`mcp-status-probe` 会在 worker 日志输出 WORKER_MCP_URL
引导提示；启动时未显式设置 `WORKER_ADVERTISE_HOST` 时，worker 启动日志输出上报地址提示
（自动探测成功 → 「已自动探测上报地址」引导；探测失败回退 `http://127.0.0.1` → 可达地址告警）。

## 目录结构

```
worker/
├── scripts/start.sh          # 部署脚本（校验 opencode → 加载 .env → 构建 → 启动）
├── scripts/windows/          # Windows 原生运行（预览）的运维脚本
│   ├── enable-firewall.ps1   # 幂等放行执行端点 4198 入站（-WhatIf 可预演，可回滚）
│   └── README.md             # Windows 运维说明（依赖检查/服务化/卸载/排障）
├── src/
│   ├── index.ts              # 入口：serve 挂载 + 注册/心跳/事件上送 + 优雅退出
│   ├── config.ts             # env 配置（带默认值 + 必填校验）
│   ├── instance-tracker.ts   # 并发实例追踪与空闲判死
│   ├── client/               # server 侧 HTTP 客户端
│   │   ├── registry-client.ts# registerWorker / sendHeartbeat（指数退避重试）
│   │   └── event-client.ts   # EventSender（seq 单调递增 + 失败重试 + flush）
│   ├── credentials/          # model-credential-injector：模型凭据写入 auth.json
│   ├── driver/               # opencode serve REST API 封装 + 完成判定
│   │   ├── opencode-driver.ts# 驱动接口 + vteam 自有类型（v1/v2 共用）
│   │   ├── v2-driver.ts      # v2 实现（/api 前缀；v2 契约）
│   │   ├── index.ts          # 驱动工厂（单轨 v2；v1 模式命中即抛错）
│   │   └── prompt-await.ts   # awaitCompletion（终态闸门判定/超时 abort/文本聚合）
│   ├── exec/                 # 执行端点 + 产出物抽取
│   │   ├── exec-server.ts    # node:http POST /execute（首字超时 abort）
│   │   └── artifact-extract.ts
│   ├── git/                  # git 工具族注入 + SSH 凭证 + 操作上报
│   │   ├── git-tools.ts / git-credentials.ts / git-credential-injector.ts / git-op-reporter.ts
│   ├── mcp-status/           # mcp-status-probe：探测 vteam MCP 可用性
│   ├── protocol/             # 双写协议类型（不 import server 代码）
│   │   └── worker-protocol.ts
│   ├── resources/            # custom-tool + injector：自定义工具注入
│   ├── restart/              # restart-coordinator：serve 重启与实例重建
│   └── runtime/              # opencode serve 子进程管理
│       └── opencode-server.ts
├── .env.example              # 配置示例（X_WORKER_TOKEN / SERVER_URL）
├── package.json
└── tsconfig.json
```

## 已知限制（仅开发模式）

- **git 工具插件产物在 `tsx`（`npm run dev`）下会坏**：git 工具的辅助函数是**用 `toString()` 内联**进生成的插件产物的（`src/git/git-tools.ts` 的 `renderGitToolsFile()`）。在 **`tsx`** 下，esbuild 的 `keepNames` 会把 `__name(...)` 辅助调用**一起注入**到函数源码里，而生成的产物**没有** `__name 的定义** ⇒ 该产物在 opencode 加载阶段会抛 `ReferenceError: __name is not defined`。
  - **生产构建（`npm run build` = `tsc`）不受影响**——`tsc` 不经过 esbuild，产物里不含 `__name`。
  - 复现：`worker/` 下写一个临时 `.ts`，`import { renderGitToolsFile } from './src/git/git-tools'` 后 `npx tsx <file>` 打印 `renderGitToolsFile().includes('__name')` → dev 下 `true`；同样代码经 `tsc` 编译后用 `node` 执行 → `false`。
  - 影响面：**只影响 dev 模式下 git 工具插件的生成**；技能 / MCP / 其它工具产物不走 `toString()` 内联，不受影响。
  - 依据：07 篇 §12.7（opencode v2 适配的实测结论块）。

## 边界约束

- **零 server 依赖**：worker 为独立进程，仅可 import `src/protocol/*`（双写类型），不得 import `server/` 代码、不得引入 nestjs
- 本目录只做 worker 侧逻辑；server 侧注册 / 心跳 / 事件入口由 `server/src/workers/` 负责
