import * as fs from 'fs';
import * as path from 'path';
import { spawn, spawnSync, ChildProcess } from 'child_process';
import { killProcessTreeImmediate } from '../runtime/process-tree';
import { PluginToolSpec, renderPluginModule } from '../resources/custom-tool';

export const BROWSER_TOOLS_REL_DIR = path.join('.opencode', 'plugins');
/** 历史落点（v1 形态工具文件）：T19 升级后必须清掉（v2 不再发现 `.opencode/tools/`）。 */
export const BROWSER_TOOLS_LEGACY_REL_DIR = path.join('.opencode', 'tools');
export const BROWSER_TOOL_FILE = 'browser.ts';

/**
 * Per-agent browser isolation (option A).
 *
 * Pinned CLI: agent-browser 0.45.0 (worker Dockerfile `npm i -g agent-browser`).
 * Isolation / lifecycle primitives in THIS version:
 * - `--session <name>` (global option, also AGENT_BROWSER_SESSION): isolated
 *   browser with its own daemon socket (~/.agent-browser/<name>.sock), tabs,
 *   refs, cookies and storage. Parallel-safe: separate daemons, no global lock.
 * - `--profile <name|path>` (also AGENT_BROWSER_PROFILE): Chrome user-data-dir;
 *   a directory path creates a real profile there (Default/, Local State,
 *   DevToolsActivePort singleton lock lives INSIDE the dir, so separate paths
 *   = no lock contention, no shared cookie jar).
 * - `--restore <key>` (v0.31.0+): auto-saves cookies/localStorage on close /
 *   daemon shutdown / idle timeout, restores them on the next command. NOTE:
 *   it does NOT restore open tabs (verified on 0.31.2 / 0.33.1 / 0.45.0 —
 *   next command returns about:blank); tabs are volatile by design.
 * - daemon has a default 1h idle timeout (v0.33.1+, tunable via
 *   AGENT_BROWSER_IDLE_TIMEOUT_MS); every command/dashboard input resets it.
 *   Agent command gaps are far below 1h, so live sessions keep their tabs.
 * - `close --session <name>` closes ONE session; `close/quit/exit --all`
 *   kills every session (forbidden in the shim).
 *
 * Scope derivation (host + shim share the same rules; shim inlines its own
 * copy because it runs inside the opencode tool sandbox):
 * 1. opencode ToolContext.sessionID (== ExecuteRequestPayload.sessionId, the
 *    ses_* id) sanitized → primary scope. No global mutable current-session:
 *    identity arrives per tool call via the context argument.
 * 2. Fallback when sessionID absent: stable `member-<hash8>` derived from
 *    ToolContext.directory + ToolContext.agent (task/member-scoped, same agent
 *    re-attaches to ITS scope, never another's).
 * 3. Last resort: "default".
 *
 * Daemon lifecycle (chosen strategy + why): per-scope daemons are created
 * on first use and owned by the CLI (one Chrome per scope); a global
 * concurrency queue bounds how many Chrome trees can be created/used at once.
 * `AGENT_BROWSER_IDLE_TIMEOUT_MS` closes idle Chrome trees while `--restore`
 * keeps login-critical state. Profiles under
 * <workDir>/browser-profiles/<scope>/ are retained for the configured TTL;
 * explicit teardown is scoped `close` (injected `--session` makes bare `close`
 * scoped); `close/quit/exit --all` is rejected in-shim.
 */
export const BROWSER_PROFILE_SUBDIR = 'browser-profiles';

/** Last-resort scope when neither sessionID nor directory/agent is available. */
export const BROWSER_DEFAULT_SCOPE = 'default';

/** Scope ids are used as CLI args + dir names: keep [A-Za-z0-9_-], max 64. */
export function sanitizeBrowserScopeId(raw: string | undefined | null): string {
  const cleaned = String(raw ?? '').replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '');
  return cleaned.slice(0, 64);
}

/** Tiny dependency-free hash (mirrored inside the shim template). */
export function hashBrowserScopeSeed(seed: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export interface BrowserScopeInput {
  sessionId?: string | null;
  directory?: string | null;
  agent?: string | null;
}

/**
 * Resolve the isolation scope for one execution: sanitized opencode ses_* id,
 * else stable member-scoped `member-<hash8(directory|agent)>`, else "default".
 */
export function resolveBrowserScopeId(input: BrowserScopeInput): string {
  const fromSession = sanitizeBrowserScopeId(input.sessionId ?? undefined);
  if (fromSession) return fromSession;
  const dir = String(input.directory ?? '');
  const agent = String(input.agent ?? '');
  if (dir || agent) return `member-${hashBrowserScopeSeed(`${dir}|${agent}`)}`;
  return BROWSER_DEFAULT_SCOPE;
}

/** Per-scope Chrome user-data-dir: <root>/browser-profiles/<scopeId>/. */
export function resolveBrowserProfileDir(root: string, scopeId: string): string {
  return path.join(root, BROWSER_PROFILE_SUBDIR, scopeId);
}

/**
 * Create the scope profile dir on use (best-effort; never throws — the shim
 * re-ensures it at runtime, so a failure here must not block execution).
 */
export function ensureBrowserProfileDir(root: string, scopeId: string): string | null {
  try {
    const dir = resolveBrowserProfileDir(root, scopeId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return null;
  }
}

export interface BrowserToolDef {
  name: string;
  exportName: string;
  description: string;
  args: { name: string; type: string; required: boolean; description: string }[];
  hint: string;
}

export const BROWSER_TOOLS: readonly BrowserToolDef[] = [
  {
    name: 'browser',
    exportName: 'default',
    description: 'Browser automation via agent-browser (Vercel). Run any agent-browser command: open/snapshot/click/fill/type/press/screenshot/pdf/eval/wait/get/tab/etc. Example: cmd="open https://example.com" or cmd="snapshot -i" or cmd="click @e1". Requires worker container with agent-browser + Chrome.',
    args: [
      { name: 'cmd', type: 'string', required: true, description: 'agent-browser CLI args WITHOUT leading `agent-browser` (e.g. "open https://example.com", "snapshot -i", "click @e1", "screenshot /tmp/page.png")' },
    ],
    hint: 'agent-browser <cmd>',
  },
];

export function isAgentBrowserAvailable(): boolean {
  try {
    const r = spawnSync('agent-browser', ['--version'], { encoding: 'utf8', timeout: 3000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

export const BROWSER_PROFILE_LAST_USED_FILE = '.vteam-last-used';
export const DEFAULT_BROWSER_PROFILE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface CloseAllBrowserSessionsOptions {
  /** agent-browser executable; default "agent-browser". */
  command?: string;
  /** Environment passed to agent-browser; caller should match the opencode serve isolation scope. */
  env?: NodeJS.ProcessEnv;
  /** Hard timeout for `agent-browser close --all`. */
  timeoutMs?: number;
  /** `<root>/browser-profiles`; default `WORK_DIR/browser-profiles`. */
  profileRoot?: string;
  /** Keep profile directories whose last-used marker is newer than this; 0 disables pruning. */
  profileRetentionMs?: number;
}

/**
 * 优雅关闭本 worker 持有的所有 agent-browser/Chrome 会话。
 *
 * 注意：必须传入与 opencode serve 插件相同的 HOME/XDG_* 环境，否则找不到对应 daemon socket。
 * 这是 worker 内部清理；不会暴露给模型工具面。
 */
export async function closeAllBrowserSessions(options: CloseAllBrowserSessionsOptions = {}): Promise<void> {
  const command = options.command ?? 'agent-browser';
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 5000;

  await new Promise<void>((resolve) => {
    let child: ChildProcess | null = null;
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };

    try {
      child = spawn(command, ['close', '--all'], {
        env,
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch {
      finish();
      return;
    }

    const timer = setTimeout(() => {
      if (child) {
        void killProcessTreeImmediate(child, { env, wait: true }).catch(() => undefined).finally(finish);
      } else {
        finish();
      }
    }, timeoutMs);

    child.on('error', () => {
      clearTimeout(timer);
      finish();
    });
    child.on('close', () => {
      clearTimeout(timer);
      finish();
    });
  });

  const profileRoot = options.profileRoot ?? path.join(env.WORK_DIR ?? process.env.WORK_DIR ?? process.cwd(), BROWSER_PROFILE_SUBDIR);
  const profileRetentionMs = options.profileRetentionMs ?? readNonNegativeNumber(
    env.VTEAM_BROWSER_PROFILE_RETENTION_MS ?? process.env.VTEAM_BROWSER_PROFILE_RETENTION_MS,
    DEFAULT_BROWSER_PROFILE_RETENTION_MS,
  );
  pruneBrowserProfiles(profileRoot, profileRetentionMs);
}

function readNonNegativeNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

/** 清理超过 TTL 未使用的 session profile 目录；不删除根目录。 */
export function pruneBrowserProfiles(profileRoot: string, retentionMs: number, nowMs = Date.now()): number {
  if (!(retentionMs > 0)) return 0;
  let removed = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(profileRoot, { withFileTypes: true });
  } catch {
    return 0;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(profileRoot, entry.name);
    const lastUsed = readLastUsed(dir);
    if (nowMs - lastUsed < retentionMs) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed++;
    } catch {
      // best effort
    }
  }
  return removed;
}

function readLastUsed(profileDir: string): number {
  try {
    const marker = path.join(profileDir, BROWSER_PROFILE_LAST_USED_FILE);
    if (fs.existsSync(marker)) {
      const n = Number(fs.readFileSync(marker, 'utf8').trim());
      if (Number.isFinite(n) && n > 0) return n;
    }
  } catch {
    // fall back to directory mtime
  }
  try {
    return fs.statSync(profileDir).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * 渲染 **v1/v2 双形态插件模块** `.opencode/plugins/browser.ts`。
 *
 * 目录来源（T19）：v2 的 ToolContext **没有** `directory` 键（T5 实测键集合 =
 * `{sessionID, agent, messageID, id, signal, progress}`）→ 目录改取**插件**的
 * `ctx.location.directory`，并以 `ctx.session.get({sessionID}).location.directory` 兜底；
 * v1 分支没有插件 location，目录留空（v1 的 scope 主键是 sessionID，行为等价）。
 */
export function renderBrowserToolsFile(): string {
  const tool = BROWSER_TOOLS[0];
  const execFn = '__vteam_exec_1';

  const impl = [
    `/** ${tool.name} 的共享实现（v1/v2 两侧共用）。 */`,
    `async function ${execFn}(args: any, toolContext: any, directory: string): Promise<string> {`,
    '  const signal = toolContext?.signal;',
    '  const scope = resolveScope(toolContext?.sessionID, directory, toolContext?.agent);',
    '  const profileRoot = process.env.WORK_DIR || process.cwd();',
    `  const profileDir = join(profileRoot, ${JSON.stringify(BROWSER_PROFILE_SUBDIR)}, scope);`,
    '  try { mkdirSync(profileDir, { recursive: true }); } catch {}',
    '  try { writeFileSync(join(profileDir, ".vteam-last-used"), String(Date.now()), "utf8"); } catch {}',
    '  const raw = String(args?.cmd ?? "").trim();',
    '  if (!raw) throw new Error("browser: cmd is required (e.g. \\"open https://example.com\\")");',
    '  // naive shell-like split respecting double quotes (good enough for agent use)',
    '  const parts: string[] = [];',
    '  let cur = "";',
    '  let inQuote = false;',
    '  for (let i = 0; i < raw.length; i++) {',
    '    const ch = raw[i];',
    '    if (ch === \'"\') { inQuote = !inQuote; continue; }',
    '    if (ch === " " && !inQuote) { if (cur) { parts.push(cur); cur = ""; } continue; }',
    '    cur += ch;',
    '  }',
    '  if (cur) parts.push(cur);',
    '  if (isCloseAllBrowser(parts)) {',
    '    throw new Error("browser: close/quit/exit --all is forbidden in the shared worker (it would kill other agents\' browsers); use plain close for your own isolated session");',
    '  }',
    '  const actualSession = getFlagValue(parts, "--session") || scope;',
    '  const scoped: string[] = [];',
    '  if (!hasFlag(parts, "--session")) scoped.push("--session", scope);',
    '  if (!hasFlag(parts, "--profile")) scoped.push("--profile", profileDir);',
    '  // 空闲退出保 cookies/localStorage 登录态；tabs 不保',
    '  if (!hasFlag(parts, "--restore") && !hasFlag(parts, "--no-restore")) scoped.push("--restore", actualSession);',
    '  const finalArgs = [...scoped, ...parts];',
    '  const release = await acquireBrowserSlot(actualSession, signal);',
    '  let result: any;',
    '  try {',
    '    try {',
    '      result = await runCommand("agent-browser", finalArgs, { timeoutMs: 120000, maxBufferBytes: 10 * 1024 * 1024, signal });',
    '    } catch (err) {',
    '      try { await closeBrowserSession(actualSession); } catch {}',
    '      throw err;',
    '    }',
    '  } finally {',
    '    release();',
    '  }',
    '  const out = (result.stdout ?? "") + (result.stderr ?? "");',
    '  if (result.status !== 0) {',
    '    try { await closeBrowserSession(actualSession); } catch {}',
    '    throw new Error(out.trim() || `agent-browser ${raw} failed (exit ${result.status})`);',
    '  }',
    '  return out.trim() || "(no output)";',
    '}',
  ];

  const preamble = [
    [
      'function hasFlag(parts: string[], name: string): boolean {',
      '  return parts.some((p) => p === name || p.startsWith(name + "="));',
      '}',
      'function getFlagValue(parts: string[], name: string): string | null {',
      '  for (let i = 0; i < parts.length; i++) {',
      '    const p = parts[i];',
      '    if (p === name) return i + 1 < parts.length ? parts[i + 1] : null;',
      '    if (p.startsWith(name + "=")) return p.slice(name.length + 1);',
      '  }',
      '  return null;',
      '}',
      'function isCloseAllBrowser(parts: string[]): boolean {',
      '  const closeAliases = ["close", "quit", "exit"];',
      '  const hasAll = parts.some((p) => p === "--all" || p === "--all=true");',
      '  return hasAll && parts.some((p) => closeAliases.includes(p));',
      '}',
    ].join('\n'),
    [
      'let browserActive = 0;',
      'const browserQueue: Array<() => void> = [];',
      'function maxConcurrentSessions(): number {',
      '  const raw = Number(process.env.VTEAM_BROWSER_MAX_CONCURRENT_SESSIONS ?? "3");',
      '  if (!Number.isFinite(raw) || raw < 1) return 3;',
      '  return Math.floor(raw);',
      '}',
      'function releaseBrowserSlot(): void {',
      '  browserActive = Math.max(0, browserActive - 1);',
      '  const next = browserQueue.shift();',
      '  if (next) next();',
      '}',
      'function acquireBrowserSlot(_session: string, signal: any): Promise<() => void> {',
      '  if (signal?.aborted) return Promise.reject(new Error("browser: aborted before acquiring slot"));',
      '  if (browserActive < maxConcurrentSessions()) {',
      '    browserActive++;',
      '    return Promise.resolve(releaseBrowserSlot);',
      '  }',
      '  return new Promise((resolve, reject) => {',
      '    let done = false;',
      '    let cleanup = () => {};',
      '    const ready = () => { if (done) return; done = true; cleanup(); browserActive++; resolve(releaseBrowserSlot); };',
      '    const onAbort = () => { if (done) return; done = true; cleanup(); reject(new Error("browser: aborted while waiting for concurrency slot")); };',
      '    cleanup = () => {',
      '      const idx = browserQueue.indexOf(ready);',
      '      if (idx >= 0) browserQueue.splice(idx, 1);',
      '      signal?.removeEventListener?.("abort", onAbort);',
      '    };',
      '    browserQueue.push(ready);',
      '    signal?.addEventListener?.("abort", onAbort, { once: true });',
      '  });',
      '}',
    ].join('\n'),
    [
      'function killProcessTree(child: any, signalName: string): void {',
      '  if (!child || !child.pid) return;',
      '  try {',
      '    if (process.platform === "win32") {',
      '      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: ["ignore", "ignore", "ignore"] });',
      '      killer.unref?.();',
      '      return;',
      '    }',
      '    process.kill(-child.pid, signalName);',
      '    return;',
      '  } catch {}',
      '  try { child.kill(signalName); } catch {}',
      '}',
    ].join('\n'),
    [
      'function runCommand(command: string, args: string[], opts: { timeoutMs: number; maxBufferBytes: number; signal?: any }): Promise<any> {',
      '  return new Promise((resolve, reject) => {',
      '    if (opts.signal?.aborted) { reject(new Error("aborted")); return; }',
      '    let child: any;',
      '    let stdout = "";',
      '    let stderr = "";',
      '    let outputBytes = 0;',
      '    let timer: any = null;',
      '    let killTimer: any = null;',
      '    let settled = false;',
      '    let failureReason: any = null;',
      '    const onAbort = () => {',
      '      failureReason = new Error("aborted");',
      '      killProcessTree(child, "SIGTERM");',
      '      killTimer = setTimeout(() => killProcessTree(child, "SIGKILL"), 500);',
      '    };',
      '    const cleanup = () => {',
      '      if (timer) clearTimeout(timer);',
      '      if (killTimer) clearTimeout(killTimer);',
      '      opts.signal?.removeEventListener?.("abort", onAbort);',
      '    };',
      '    const finishOk = (value: any) => { if (settled) return; settled = true; cleanup(); resolve(value); };',
      '    const finishErr = (err: any) => { if (settled) return; settled = true; cleanup(); reject(err); };',
      '    try {',
      '      child = spawn(command, args, { detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });',
      '    } catch (err) { finishErr(err); return; }',
      '    timer = setTimeout(() => {',
      '      failureReason = new Error("timeout");',
      '      killProcessTree(child, "SIGTERM");',
      '      killTimer = setTimeout(() => killProcessTree(child, "SIGKILL"), 500);',
      '    }, opts.timeoutMs);',
      '    opts.signal?.addEventListener?.("abort", onAbort, { once: true });',
      '    child.stdout?.setEncoding("utf8");',
      '    child.stderr?.setEncoding("utf8");',
      '    child.stdout?.on("data", (chunk: any) => {',
      '      const text = String(chunk);',
      '      outputBytes += Buffer.byteLength(text);',
      '      if (outputBytes > opts.maxBufferBytes) {',
      '        failureReason = new Error("max buffer exceeded");',
      '        killProcessTree(child, "SIGKILL");',
      '      }',
      '      stdout += text;',
      '    });',
      '    child.stderr?.on("data", (chunk: any) => {',
      '      const text = String(chunk);',
      '      outputBytes += Buffer.byteLength(text);',
      '      if (outputBytes > opts.maxBufferBytes) {',
      '        failureReason = new Error("max buffer exceeded");',
      '        killProcessTree(child, "SIGKILL");',
      '      }',
      '      stderr += text;',
      '    });',
      '    child.on("error", (err: any) => finishErr(err));',
      '    child.on("close", (code: any, closeSignal: any) => {',
      '      if (failureReason) { finishErr(failureReason); return; }',
      '      finishOk({ status: code, signal: closeSignal, stdout, stderr });',
      '    });',
      '  });',
      '}',
    ].join('\n'),
    [
      'async function closeBrowserSession(session: string): Promise<void> {',
      '  if (!session) return;',
      '  try { await runCommand("agent-browser", ["--session", session, "close"], { timeoutMs: 5000, maxBufferBytes: 1024 * 1024 }); } catch {}',
      '}',
    ].join('\n'),
    [
      'function sanitizeScope(raw: unknown): string {',
      '  const cleaned = String(raw ?? "").replace(/[^A-Za-z0-9_-]/g, "_").replace(/^_+|_+$/g, "");',
      '  return cleaned.slice(0, 64);',
      '}',
    ].join('\n'),
    [
      'function hashSeed(seed: string): string {',
      '  let h = 0x811c9dc5;',
      '  for (let i = 0; i < seed.length; i++) {',
      '    h ^= seed.charCodeAt(i);',
      '    h = Math.imul(h, 0x01000193) >>> 0;',
      '  }',
      '  return h.toString(16).padStart(8, "0");',
      '}',
    ].join('\n'),
    [
      '/**',
      ' * 目录解析：v2 的 ToolContext 没有 directory 键 → 取插件 location，会话 location 兜底。',
      ' */',
      'async function __vteam_directory(ctx: any, toolContext: any): Promise<string> {',
      '  const fromLocation = ctx?.location?.directory;',
      '  if (typeof fromLocation === "string" && fromLocation) return fromLocation;',
      '  try {',
      '    const sessionID = toolContext?.sessionID;',
      '    const raw = ctx?.session?.get ? ctx.session.get({ sessionID }) : undefined;',
      '    const session = raw && typeof raw.then === "function" ? await raw : raw;',
      '    const dir = session?.location?.directory;',
      '    if (typeof dir === "string" && dir) return dir;',
      '  } catch {}',
      '  return "";',
      '}',
    ].join('\n'),
    [
      'function resolveScope(sessionID: unknown, directory: string, agent: unknown): string {',
      '  const fromSession = sanitizeScope(sessionID);',
      '  if (fromSession) return fromSession;',
      '  const dir = typeof directory === "string" ? directory : "";',
      '  const agentName = typeof agent === "string" ? agent : "";',
      '  if (dir || agentName) return "member-" + hashSeed(dir + "|" + agentName);',
      `  return ${JSON.stringify(BROWSER_DEFAULT_SCOPE)};`,
      '}',
    ].join('\n'),
  ];

  const spec: PluginToolSpec = {
    name: tool.name,
    description: tool.description,
    args: tool.args.map((arg) => ({
      name: arg.name,
      type: 'string' as const,
      required: arg.required,
      description: arg.description,
    })),
    execFn,
    v2Call: `${execFn}(input, toolContext, await __vteam_directory(ctx, toolContext))`,
    v1Call: `${execFn}(args, toolContext, "")`,
    v2NeedsToolContext: true,
    v1NeedsToolContext: true,
  };

  return renderPluginModule({
    id: 'vteam-tools-browser',
    header: [
      'Browser automation tools (agent-browser) — auto-injected by worker.',
      '产物形态（T19）：**v1/v2 双形态插件模块**（`.opencode/plugins/browser.ts`）。',
      'Tool: browser（v1/v2 两侧工具名一致）-> browser({cmd: "open https://example.com"})',
      'Then snapshot, click via refs, screenshot, eval, etc.',
      'Requires container with agent-browser + Chrome (node:22-bookworm-slim).',
      '',
      'Per-agent isolation (agent-browser 0.45.0): every call is scoped to THIS',
      'opencode session via --session <scope> + --profile <user-data-dir> + --restore <scope>.',
      'Scope = ToolContext.sessionID (the ses_* id), else member-<hash8> fallback',
      'from directory+agent. close/quit/exit --all is rejected below.',
      'Browser calls are async, cancellable, timed-out, output-capped, and globally concurrency-limited.',
      '⚠️ v2 的 ToolContext 没有 directory 键 → 目录取插件 ctx.location.directory（会话 location 兜底）。',
    ],
    imports: [
      'import { Buffer } from "node:buffer";',
      'import { spawn } from "node:child_process";',
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
    ],
    preamble: [...preamble, impl.join('\n')],
    tools: [spec],
  });
}

/**
 * 把 browser 工具注入到 opencode serve 工作目录。
 *
 * 写入 `<workDir>/.opencode/plugins/browser.ts`（v2 插件目录；v1 也扫描该目录 ⇒
 * 同一份产物两代通用），并清掉升级前的 v1 形态残留 `.opencode/tools/browser.ts`。
 *
 * @returns 写入的文件完整路径；agent-browser 不可用时返回 null（跳过注入）。
 */
export function installBrowserTools(
  workDir: string,
  options?: { isAvailable?: () => boolean },
): string | null {
  // 可用性探针可注入：CI 环境没有 agent-browser 二进制，若在此硬依赖它，
  // 「清掉升级前 v1 形态残留」这条清理逻辑将永远不执行（提前 return）。
  const available = options?.isAvailable ?? isAgentBrowserAvailable;
  if (!available()) {
    return null;
  }
  const toolsDir = path.join(workDir, BROWSER_TOOLS_REL_DIR);
  fs.mkdirSync(toolsDir, { recursive: true });
  const filePath = path.join(toolsDir, BROWSER_TOOL_FILE);
  fs.writeFileSync(filePath, renderBrowserToolsFile(), 'utf8');
  fs.rmSync(path.join(workDir, BROWSER_TOOLS_LEGACY_REL_DIR, BROWSER_TOOL_FILE), {
    force: true,
  });
  return filePath;
}
