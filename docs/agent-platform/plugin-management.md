# OpenCode 插件管理

## 目标

平台统一声明 OpenCode 插件，Worker 负责安装、热重载和状态回报。注册模式不开放 Worker 直推接口，server 是唯一事实源，避免多 Worker、多空间配置分叉。支持三种来源：

- `file`：`.ts` / `.js` 单文件或 `.zip` 插件包
- `npm`：OpenCode `plugin add` 接收的 npm package spec
- `git`：OpenCode `plugin add` 接收的 Git package spec

仅明确上报 `engineCapabilities.pluginSync=true` 的新 OpenCode 引擎 Worker 支持；DSH 和旧 Worker 会被跳过，避免滚动发布期出现永久 pending。

插件代码在 OpenCode serve 进程内执行，拥有 Worker 文件系统、网络和命令能力。上传/安装仅限平台管理员或当前空间管理员。

## 管理 API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/plugins` | 当前空间插件列表，含各 Worker 状态 |
| GET | `/api/v1/plugins/:id` | 插件详情 |
| POST | `/api/v1/plugins` | 创建；file 用 multipart，npm/Git 用 JSON |
| PATCH | `/api/v1/plugins/:id` | 元数据、npm/Git spec、options、启停 |
| POST | `/api/v1/plugins/:id/file` | 替换文件插件 |
| DELETE | `/api/v1/plugins/:id` | 删除并通知 Worker 卸载 |
| POST | `/api/v1/plugins/:id/check` | 向在线 Worker 下发检查更新 |
| POST | `/api/v1/plugins/:id/update` | 向在线 Worker 下发更新 |

多租户部署必须使用空间 Token；全局共享 Token 仅保留给旧单租户默认空间。非默认空间 Worker 使用全局 Token 拉插件会被拒绝。

Worker 资源端点：

| 方法 | 路径 | 鉴权 |
|---|---|---|
| GET | `/api/v1/worker/plugins` | `X-Worker-Token` + `X-Worker-Id` |
| GET | `/api/v1/worker/plugins/:id/file` | 同上 |

插件状态通过 Worker 心跳的 `pluginStatus` 字段回报，server 按 Worker 所属空间校验后写入 `plugin_worker_states`。

## 来源规范

### npm

```text
@acme/opencode-plugin
@acme/opencode-plugin@1.2.3
@acme/opencode-plugin@^1.2.0
@acme/opencode-plugin@>=1.2.0 <2
```

不支持 URL、本地路径、npm alias。

### Git

```text
github:acme/plugin
github:acme/plugin#main
github:acme/plugins#main::path:packages/plugin
git+https://github.com/acme/plugin.git#v1.2.0
git+ssh://git@github.com/acme/plugin.git#main
```

普通 GitHub HTTPS 地址会规范化为 `github:`。禁止回环/未指定/link-local 地址、URL 内嵌账号或令牌、query 参数；企业内网 Git 地址允许使用。字符串校验不能替代 DNS/重定向阶段的出站策略，生产环境仍应配合 Worker 网络策略。

### 文件

- 单文件自动包装为 Worker 本地插件目录。
- ZIP 必须包含根 `package.json` 和可加载的 server 入口。
- 第一版要求插件自包含，只依赖 OpenCode 提供的 `@opencode/plugin`；上传时不会执行任意 `npm install` 脚本。
- Worker 校验扩展名、20MB 上限、SHA-256、路径穿越、符号链接、文件数量和解压后总量。
- 文件插件通过项目 `opencode.json` 的 `plugins` 对象数组显式注册，不与 `.opencode/plugins/` 自动发现重复加载。

## Worker 数据流

```text
管理 API 落库
  -> broadcast reload-config / plugin-check / plugin-update
  -> Worker 拉取 /api/v1/worker/plugins
  -> 安装/更新/停用/删除对账
  -> 合并 OpenCode 配置
  -> ConfigReloader 热重载（保留 pending 表单/权限闸门）
  -> 验证插件状态
  -> 心跳回报 pluginStatus
```

npm/Git 使用原生 CLI：

```bash
opencode plugin add <target>
opencode plugin remove <target>
opencode plugin check --server <worker-serve-base-url> <target>
opencode plugin update --server <worker-serve-base-url> <target>
```

CLI 子进程必须复用 serve 的隔离 `HOME/XDG_*` 环境；密码只通过子进程环境传递，不进入 argv、日志或 manifest。

## 独立模式（离线）直接注册

Worker 以 `WORKER_STANDALONE=true` 启动时跳过控制面注册/心跳/资源拉取，插件同步器仍会构造，
但不会再拉 `/api/v1/worker/plugins`。此时可经执行端点（默认 `:4198`）直接注册：

- `POST /config/plugins`：提交**完整期望集合**（声明式替换），worker 复用同一同步器完成
  安装/卸载/配置注册/热重载/状态验证，响应 `statuses`；
- `GET /config/plugins`：读取插件状态快照。

两种来源路径的差异只在“快照从哪来”，安装/对账/验证语义完全一致：

```text
注册模式：Server 落库 -> Worker 心跳/拉取 -> PluginSynchronizer
独立模式：POST /config/plugins -> 请求体快照 -> 同一个 PluginSynchronizer
```

文件插件必须用 `fileContentBase64` 随请求带字节（不接受 server 下载地址，防 SSRF/跨租户），
SHA-256 缺省按字节计算、显式给出则参与校验；整批先校验后安装。仅 opencode 引擎可用，
dsh 与注册模式下该端点分别返回 `503` / `404`。完整字段与示例见接口协议文档 §6.3.1。

## 安全约束

- 插件等同于可执行代码，不向普通成员开放。
- `options` 会持久化并下发，不要在 options 中填写密钥或令牌。
- 仅清理 Worker manifest 中记录的受管条目，保留用户已有插件。
- 配置原子写入；全局配置保持 `0600`。
- CLI 异步执行、超时杀进程树、输出有界。
- 生产环境优先精确版本/commit；范围版本和分支会跟随上游更新。
