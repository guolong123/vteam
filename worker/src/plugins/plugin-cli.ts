/** OpenCode plugin CLI 执行器：argv 数组、隔离 env、有界输出与统一错误。 */

import { ChildProcess, spawn } from 'child_process';
import { OpencodeIsolationScope } from '../config';
import { resolveCliCommand } from '../runtime/cli-command';
import { killProcessTreeImmediate } from '../runtime/process-tree';
import { buildIsolatedServeEnv as buildServeEnv } from '../runtime/opencode-server';

export type PluginCliAction = 'add' | 'remove' | 'check' | 'update';

export interface PluginCliOptions {
  command?: string;
  isolationScope: OpencodeIsolationScope;
  /** CLI location 必须与 serve 一致；缺省才回退隔离 HOME（仅供独立测试/调用）。 */
  cwd?: string;
  /** check/update 必须显式连接 worker 当前 serve。 */
  serverUrl?: string;
  /** 只放 env，绝不进 argv/日志/结果。 */
  serverPassword?: string | null;
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
  platform?: NodeJS.Platform;
  logger?: { warn(message: string): void };
  spawnImpl?: typeof spawn;
}

export interface PluginCliResult {
  action: PluginCliAction;
  target: string;
  /** 逻辑 opencode argv（不含命令本体）；诊断/测试用，不含密码。 */
  argv: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export type PluginCliErrorCode =
  | 'invalid-target'
  | 'missing-server'
  | 'spawn'
  | 'timeout'
  | 'output-limit'
  | 'exit';

export class PluginCliError extends Error {
  readonly code: PluginCliErrorCode;
  readonly action: PluginCliAction;
  readonly target: string;
  readonly exitCode?: number;

  constructor(
    code: PluginCliErrorCode,
    action: PluginCliAction,
    target: string,
    message: string,
    exitCode?: number,
  ) {
    super(`[plugin-cli] ${action} ${target}: ${message}`);
    this.name = 'PluginCliError';
    this.code = code;
    this.action = action;
    this.target = target;
    this.exitCode = exitCode;
  }
}

export const DEFAULT_PLUGIN_CLI_TIMEOUT_MS = 120_000;
export const DEFAULT_PLUGIN_CLI_OUTPUT_LIMIT = 64 * 1024;

/** add/remove 是纯本地全局配置操作；check/update 必须带 --server，且禁止 --standalone。 */
export function buildPluginCliArgv(
  action: PluginCliAction,
  target: string,
  serverUrl?: string,
): string[] {
  assertCliTarget(target);
  if (action === 'add') return ['plugin', 'add', target];
  if (action === 'remove') return ['plugin', 'remove', target];
  if (!serverUrl || !serverUrl.trim()) {
    throw new PluginCliError(
      'missing-server',
      action,
      target,
      '缺少当前 serve baseUrl',
    );
  }
  return ['plugin', action, '--server', serverUrl.trim(), target];
}

/** CLI 子进程与 serve 使用完全相同的隔离 HOME/XDG；密码仅 check/update 经 env 注入。 */
export function buildPluginCliEnv(
  options: PluginCliOptions & { action: PluginCliAction },
): NodeJS.ProcessEnv {
  const env = buildServeEnv(
    options.isolationScope,
    options.baseEnv ?? process.env,
  );
  // add/remove 不连接 serve，没必要把 serve 口令暴露给本地包管理进程。
  delete env.OPENCODE_SERVER_PASSWORD;
  if (
    (options.action === 'check' || options.action === 'update') &&
    options.serverPassword
  ) {
    env.OPENCODE_SERVER_PASSWORD = options.serverPassword;
  }
  return env;
}

export async function runPluginCli(
  action: PluginCliAction,
  target: string,
  options: PluginCliOptions,
): Promise<PluginCliResult> {
  const argv = buildPluginCliArgv(action, target, options.serverUrl);
  const env = buildPluginCliEnv({ ...options, action });
  const command = options.command ?? 'opencode';
  const resolved = resolveCliCommand({
    command,
    args: argv,
    env,
    platform: options.platform,
  });
  const spawnImpl = options.spawnImpl ?? spawn;
  const started = Date.now();
  let child: ChildProcess;
  try {
    child = spawnImpl(resolved.file, resolved.args, {
      cwd: options.cwd ?? options.isolationScope.home,
      env,
      detached: (options.platform ?? process.platform) !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(resolved.windowsVerbatimArguments !== undefined
        ? { windowsVerbatimArguments: resolved.windowsVerbatimArguments }
        : {}),
    });
  } catch (err) {
    throw new PluginCliError(
      'spawn',
      action,
      target,
      `启动失败: ${(err as Error).message}`,
    );
  }

  return new Promise<PluginCliResult>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let outputExceeded = false;
    let settled = false;
    const maxOutput = options.maxOutputBytes ?? DEFAULT_PLUGIN_CLI_OUTPUT_LIMIT;
    const timeoutMs = options.timeoutMs ?? DEFAULT_PLUGIN_CLI_TIMEOUT_MS;
    const timer = setTimeout(() => {
      finishError(
        new PluginCliError('timeout', action, target, `超时（${timeoutMs}ms）`),
      );
      void killProcessTreeImmediate(child, {
        platform: options.platform,
        env,
        logger: options.logger,
      });
    }, timeoutMs);
    timer.unref?.();

    const fail = (error: PluginCliError): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    const finishError = (error: PluginCliError): void => fail(error);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stdout += text;
      if (Buffer.byteLength(stdout, 'utf8') > maxOutput) {
        outputExceeded = true;
        finishError(
          new PluginCliError(
            'output-limit',
            action,
            target,
            `stdout 超过 ${maxOutput} 字节上限`,
          ),
        );
        void killProcessTreeImmediate(child, {
          platform: options.platform,
          env,
          logger: options.logger,
        });
      }
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderr += text;
      if (Buffer.byteLength(stderr, 'utf8') > maxOutput) {
        outputExceeded = true;
        finishError(
          new PluginCliError(
            'output-limit',
            action,
            target,
            `stderr 超过 ${maxOutput} 字节上限`,
          ),
        );
        void killProcessTreeImmediate(child, {
          platform: options.platform,
          env,
          logger: options.logger,
        });
      }
    });
    child.once('error', (err) => {
      finishError(
        new PluginCliError('spawn', action, target, `启动失败: ${err.message}`),
      );
    });
    child.once('close', (code) => {
      if (settled) return;
      if (outputExceeded) return;
      if (code !== 0) {
        // 带上子进程输出：只有 exit code 时，UI/日志里只能看到「非零退出（exit=1）」，
        // 真正原因（如 `Plugin is not configured` / 网络错误）被丢掉，无法排查。
        const detail = [
          redactSecrets(stdout, options.serverPassword, env).trim(),
          redactSecrets(stderr, options.serverPassword, env).trim(),
        ]
          .filter(Boolean)
          .join(' | ')
          .slice(0, 2000);
        finishError(
          new PluginCliError(
            'exit',
            action,
            target,
            `非零退出（exit=${String(code)}）${detail ? `：${detail}` : ''}`,
            code ?? undefined,
          ),
        );
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({
        action,
        target,
        argv,
        exitCode: code ?? 0,
        stdout: redactSecrets(stdout, options.serverPassword, env),
        stderr: redactSecrets(stderr, options.serverPassword, env),
        durationMs: Date.now() - started,
      });
    });
  });
}

/** 从 CLI 输出提取已安装/最新版本；提取不到时返回 undefined（状态字段是可选的）。 */
export function extractVersionFromOutput(output: string): string | undefined {
  const matches = output.matchAll(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/g);
  let last: string | undefined;
  for (const match of matches) last = match[1];
  return last;
}

export function assertCliTarget(target: string): void {
  if (
    typeof target !== 'string' ||
    target.trim() === '' ||
    target !== target.trim()
  ) {
    throw new Error('插件 target 必须是非空且无首尾空白的字符串');
  }
  if (target.startsWith('-') || /[\0\r\n]/.test(target)) {
    throw new Error('插件 target 非法（不允许 flag 或控制字符）');
  }
  // server 已拒绝内嵌凭据；worker 再兜底，确保密码永远不进 argv。
  if (
    /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]+@/i.test(target) ||
    /^[^/@\s]+:[^/@\s]+@[^/\s]+/.test(target)
  ) {
    throw new Error('插件 target 不得内嵌账号或密码（请使用 Worker Git 凭据）');
  }
}

function redactSecrets(
  text: string,
  password?: string | null,
  env: NodeJS.ProcessEnv = {},
): string {
  let out = text;
  const secrets = new Set<string>();
  if (password) secrets.add(password);
  for (const [key, value] of Object.entries(env)) {
    if (
      /PASSWORD|TOKEN|SECRET|(?:^|_)KEY$/i.test(key) &&
      value &&
      value.length >= 4
    )
      secrets.add(value);
  }
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join('***');
  }
  out = out.replace(/(https?:\/\/)[^/@\s]+@/gi, '$1***@');
  return out;
}
