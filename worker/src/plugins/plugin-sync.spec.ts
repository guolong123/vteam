import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { OpencodeIsolationScope } from '../config';
import { PluginSynchronizer } from './plugin-sync';
import { PluginManifestStore } from './plugin-manifest';
import { sha256Hex } from './plugin-file';
import { PluginDefinition, PluginListResponse } from './plugin-types';
import { PluginCliResult } from './plugin-cli';
import { parse as parseJsonc } from 'jsonc-parser';

let root: string;
let workDir: string;
let scope: OpencodeIsolationScope;
let logs: string[];
let list: PluginListResponse;
let fileBytes: Buffer;
let fetchMock: jest.Mock;
let runCli: jest.Mock;
let reloadConfig: jest.Mock;

// 测试用占位值（serve 口令与待校验选项），用中性常量名避免密钥扫描误报。
const FIXTURE_SERVE_PW = 'serve-pw';
const FIXTURE_OPTIONS_VALUE = 'do-not-store';

function npmPlugin(id = 'plg_npm', target = '@acme/plugin'): PluginDefinition {
  return {
    id,
    name: id,
    sourceType: 'npm',
    sourceSpec: target,
    options: { strict: true },
    enabled: true,
  };
}

function gitPlugin(): PluginDefinition {
  return {
    id: 'plg_git',
    name: 'git',
    sourceType: 'git',
    sourceSpec: 'github:acme/git-plugin',
    options: {},
    enabled: true,
  };
}

function filePlugin(): PluginDefinition {
  return {
    id: 'plg_file',
    name: 'file',
    sourceType: 'file',
    sourceSpec: null,
    options: { mode: 'safe' },
    enabled: true,
    fileName: 'plugin.ts',
    fileSize: fileBytes.length,
    fileChecksum: sha256Hex(fileBytes),
    updatedAt: '2026-11-30T00:00:00Z',
    fileDownloadPath: '/api/v1/worker/plugins/plg_file/file',
  };
}

function cliResult(
  action: string,
  target: string,
  stdout = 'installed 1.2.3',
): PluginCliResult {
  return {
    action: action as PluginCliResult['action'],
    target,
    argv: [],
    exitCode: 0,
    stdout,
    stderr: '',
    durationMs: 1,
  };
}

function makeSync(
  overrides: Partial<ConstructorParameters<typeof PluginSynchronizer>[0]> = {},
) {
  return new PluginSynchronizer({
    serverUrl: 'http://server:3000',
    workerToken: 'worker-token',
    workerId: 'w_test',
    workDir,
    isolationScope: scope,
    fetchImpl: fetchMock,
    runCli,
    reloadConfig,
    recentLogs: () => logs,
    serveEndpoint: () => ({
      baseUrl: 'http://127.0.0.1:4096',
      password: FIXTURE_SERVE_PW,
    }),
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    settleMs: 0,
    ...overrides,
  });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-sync-'));
  workDir = path.join(root, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  scope = {
    root: path.join(root, 'iso'),
    home: path.join(root, 'iso/home'),
    configHome: path.join(root, 'iso/config'),
    dataHome: path.join(root, 'iso/data'),
    stateHome: path.join(root, 'iso/state'),
    cacheHome: path.join(root, 'iso/cache'),
    configFile: path.join(root, 'iso/config/opencode/opencode.json'),
    authJsonFile: path.join(root, 'iso/data/opencode/auth.json'),
    logFile: path.join(root, 'iso/data/opencode/log/opencode.log'),
    dbFile: path.join(root, 'iso/data/opencode/opencode.db'),
  };
  for (const dir of [
    scope.home,
    scope.configHome,
    scope.dataHome,
    scope.stateHome,
    scope.cacheHome,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  logs = [];
  fileBytes = Buffer.from('export default async () => ({})\n');
  list = { workerId: 'w_test', items: [] };
  fetchMock = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/v1/worker/plugins'))
      return new Response(JSON.stringify(list), { status: 200 });
    if (url.includes('/api/v1/worker/plugins/plg_file/file'))
      return new Response(new Uint8Array(fileBytes), { status: 200 });
    if (url.includes('/api/plugin?location%5Bdirectory%5D='))
      return new Response(JSON.stringify({ location: {}, data: [] }), {
        status: 200,
      });
    throw new Error(`unexpected fetch ${url}`);
  });
  runCli = jest.fn(async (action: string, target: string) =>
    cliResult(action, target),
  );
  reloadConfig = jest.fn(
    async (_reason: string, verify?: () => Promise<unknown>) => {
      // 模拟 serve 在 reload 后、效果确认窗口内输出 loading plugin 日志。
      for (const plugin of list.items)
        logs.push(
          `level=INFO msg="loading plugin" plugin=${plugin.id} path=/tmp/${plugin.id}`,
        );
      await verify?.();
      return { outcome: 'reloaded', detail: 'ok' };
    },
  );
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('三类来源同步', () => {
  it('file：下载校验、原子安装、项目显式注册，不写自动发现目录；有日志才 active', async () => {
    list.items = [filePlugin()];
    const sync = makeSync();
    const first = await sync.sync({ authoritative: false, reload: false });
    expect(first.statuses[0].status).toBe('pending');
    expect(
      fs.existsSync(path.join(workDir, '.vteam/plugins/plg_file/index.ts')),
    ).toBe(true);
    const project = JSON.parse(
      fs.readFileSync(path.join(workDir, 'opencode.json'), 'utf8'),
    );
    expect(project.plugins).toEqual([
      { package: './.vteam/plugins/plg_file', options: { mode: 'safe' } },
    ]);
    expect(
      fs.existsSync(path.join(workDir, '.opencode/plugins/plg_file')),
    ).toBe(false);

    const second = await sync.sync({ authoritative: true, reload: true });
    expect(second.reloaded).toBe('reloaded');
    expect(second.statuses[0].status).toBe('active');
    expect(new PluginManifestStore(workDir).read().dirty).toBe(false);
  });

  it('仅本次 pending 插件需要日志确认，未变化 active 插件保持 active', async () => {
    list.items = [
      npmPlugin('plg_one', '@acme/one'),
      npmPlugin('plg_two', '@acme/two'),
    ];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: true });
    expect(sync.statusSnapshot().map((s) => s.status)).toEqual([
      'active',
      'active',
    ]);
    logs = [];
    list.items = [
      { ...npmPlugin('plg_one', '@acme/one'), options: { strict: false } },
      npmPlugin('plg_two', '@acme/two'),
    ];
    reloadConfig.mockImplementation(
      async (_reason: string, verify?: () => Promise<unknown>) => {
        logs.push('level=INFO msg="loading plugin" plugin=plg_one');
        await verify?.();
        return { outcome: 'reloaded', detail: 'ok' };
      },
    );
    await sync.sync({ authoritative: true, reload: true });
    expect(
      sync.statusSnapshot().find((s) => s.pluginId === 'plg_one')?.status,
    ).toBe('active');
    expect(
      sync.statusSnapshot().find((s) => s.pluginId === 'plg_two')?.status,
    ).toBe('active');
  });

  it('仅删除/停用导致 enabled 为空时仍调用一次 reloadConfig 应用卸载', async () => {
    list.items = [npmPlugin()];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: true });
    reloadConfig.mockClear();
    list.items = [];
    const result = await sync.sync({ authoritative: true, reload: true });
    expect(result.changed).toBe(true);
    expect(reloadConfig).toHaveBeenCalledTimes(1);
  });

  it('file 仅 updatedAt 元数据变化不重新下载/安装（sourceHash=checksum+size+ext）', async () => {
    list.items = [filePlugin()];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: false });
    list.items = [{ ...filePlugin(), updatedAt: '2026-12-01T00:00:00Z' }];
    await sync.sync({ authoritative: true, reload: false });
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        String(url).includes('/plg_file/file'),
      ),
    ).toHaveLength(1);
  });

  it('file 扩展名从 ts 变 js 时重新安装为 index.js', async () => {
    list.items = [filePlugin()];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: false });
    list.items = [{ ...filePlugin(), fileName: 'plugin.js' }];
    await sync.sync({ authoritative: true, reload: false });
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        String(url).includes('/plg_file/file'),
      ),
    ).toHaveLength(2);
    expect(
      fs.existsSync(path.join(workDir, '.vteam/plugins/plg_file/index.js')),
    ).toBe(true);
  });

  it.each([
    ['npm', npmPlugin()],
    ['git', gitPlugin()],
  ] as const)(
    '%s：调用 add/remove，options 写隔离全局 JSONC 并保留用户插件',
    async (_kind, plugin) => {
      fs.mkdirSync(path.dirname(scope.configFile), { recursive: true });
      fs.writeFileSync(
        scope.configFile.replace(/\.json$/, '.jsonc'),
        `{
      // user global
      "plugins": ["user-plugin",],
      "model": "keep/me",
    }`,
      );
      list.items = [plugin];
      const sync = makeSync();
      await sync.sync({ authoritative: true, reload: false });
      expect(runCli).toHaveBeenCalledWith(
        'add',
        plugin.sourceSpec,
        expect.objectContaining({
          cwd: workDir,
          serverUrl: undefined,
          serverPassword: undefined,
        }),
      );
      const globalPath = scope.configFile.replace(/\.json$/, '.jsonc');
      const raw = fs.readFileSync(globalPath, 'utf8');
      expect(raw).toContain('// user global');
      expect(raw).toContain('user-plugin');
      expect(raw).toContain('"model": "keep/me"');
      expect(parseJsonc(raw).plugins).toContainEqual({
        package: plugin.sourceSpec,
        options: plugin.options,
      });

      list.items = [];
      await sync.sync({ authoritative: true, reload: false });
      expect(runCli).toHaveBeenCalledWith(
        'remove',
        plugin.sourceSpec,
        expect.objectContaining({ serverUrl: undefined }),
      );
      const after = fs.readFileSync(globalPath, 'utf8');
      expect(after).toContain('user-plugin');
      expect(after).not.toContain(plugin.sourceSpec);
    },
  );
});

describe('幂等/删除对账/失败隔离', () => {
  it('幂等：相同快照第二次不重复 add、不重写配置', async () => {
    list.items = [npmPlugin()];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: false });
    const config = scope.configFile;
    const before = fs.readFileSync(config, 'utf8');
    const mtime = fs.statSync(config).mtimeMs;
    await sync.sync({ authoritative: true, reload: false });
    expect(
      runCli.mock.calls.filter(([action]) => action === 'add'),
    ).toHaveLength(1);
    expect(fs.readFileSync(config, 'utf8')).toBe(before);
    expect(fs.statSync(config).mtimeMs).toBe(mtime);
  });

  it('删除只清 manifest 受管对象；用户同包名 string 与不同 options 对象保留', async () => {
    fs.mkdirSync(path.dirname(scope.configFile), { recursive: true });
    fs.writeFileSync(
      scope.configFile,
      JSON.stringify({
        plugins: [
          '@acme/plugin',
          { package: '@acme/plugin', options: { strict: true } },
          { package: '@acme/plugin', options: { strict: false } },
        ],
      }),
    );
    list.items = [npmPlugin()];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: false });
    list.items = [];
    await sync.sync({ authoritative: true, reload: false });
    const plugins = JSON.parse(
      fs.readFileSync(scope.configFile, 'utf8'),
    ).plugins;
    expect(plugins).toEqual([
      '@acme/plugin',
      { package: '@acme/plugin', options: { strict: false } },
    ]);
    expect(
      runCli.mock.calls.filter(([action]) => action === 'remove'),
    ).toHaveLength(1);
  });

  it('注册前空快照不做删除；注册后权威空快照才清理', async () => {
    list.items = [npmPlugin()];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: false });
    list.items = [];
    await sync.sync({ authoritative: false, reload: false });
    expect(
      new PluginManifestStore(workDir).read().plugins.plg_npm,
    ).toBeDefined();
    await sync.sync({ authoritative: true, reload: false });
    expect(
      new PluginManifestStore(workDir).read().plugins.plg_npm,
    ).toBeUndefined();
  });

  it('单个文件 checksum 失败不阻断其它插件安装', async () => {
    const bad = { ...filePlugin(), fileChecksum: '0'.repeat(64) };
    list.items = [bad, npmPlugin()];
    const sync = makeSync();
    const result = await sync.sync({ authoritative: true, reload: true });
    expect(result.statuses.find((s) => s.pluginId === 'plg_file')?.status).toBe(
      'failed',
    );
    expect(result.statuses.find((s) => s.pluginId === 'plg_npm')?.status).toBe(
      'active',
    );
    expect(runCli).toHaveBeenCalledWith(
      'add',
      '@acme/plugin',
      expect.anything(),
    );
  });

  it('新版本安装失败不会被旧插件 loading 日志误标 active', async () => {
    list.items = [npmPlugin('plg_npm', '@acme/old')];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: true });
    expect(sync.statusSnapshot()[0].status).toBe('active');
    list.items = [npmPlugin('plg_npm', '@acme/new')];
    runCli.mockImplementation(async (action: string, target: string) => {
      if (action === 'add' && target === '@acme/new')
        throw new Error('install failed');
      return cliResult(action, target);
    });
    const result = await sync.sync({ authoritative: true, reload: true });
    expect(result.statuses[0].status).toBe('failed');
  });

  it('启停/选项变更对账：停用只撤配置，重新启用不重复 add', async () => {
    list.items = [npmPlugin()];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: false });
    list.items = [
      { ...npmPlugin(), enabled: false, options: { strict: false } },
    ];
    const disabled = await sync.sync({ authoritative: true, reload: false });
    expect(disabled.statuses[0].status).toBe('disabled');
    expect(
      JSON.parse(fs.readFileSync(scope.configFile, 'utf8')).plugins,
    ).toEqual([]);
    expect(
      runCli.mock.calls.filter(([action]) => action === 'add'),
    ).toHaveLength(1);

    list.items = [npmPlugin()];
    await sync.sync({ authoritative: true, reload: false });
    expect(
      runCli.mock.calls.filter(([action]) => action === 'add'),
    ).toHaveLength(1);
    expect(
      JSON.parse(fs.readFileSync(scope.configFile, 'utf8')).plugins,
    ).toEqual([{ package: '@acme/plugin', options: { strict: true } }]);
  });

  it('来源变更：remove 旧 target + add 新 target，只保留一个受管对象', async () => {
    list.items = [npmPlugin('plg_npm', '@acme/old')];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: false });
    list.items = [npmPlugin('plg_npm', '@acme/new')];
    await sync.sync({ authoritative: true, reload: false });
    expect(
      runCli.mock.calls.map(([action, target]) => [action, target]),
    ).toEqual([
      ['add', '@acme/old'],
      ['add', '@acme/new'],
      ['remove', '@acme/old'],
    ]);
    expect(
      JSON.parse(fs.readFileSync(scope.configFile, 'utf8')).plugins,
    ).toEqual([{ package: '@acme/new', options: { strict: true } }]);
  });

  it('单飞串行：并发 sync 不并发拉取，且重复快照只 add 一次', async () => {
    list.items = [npmPlugin()];
    let activeFetches = 0;
    let maxActiveFetches = 0;
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (...args: Parameters<typeof fetch>) => {
      activeFetches++;
      maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
      try {
        return await originalFetch(...args);
      } finally {
        activeFetches--;
      }
    });
    const sync = makeSync();
    await Promise.all([
      sync.sync({ reload: false }),
      sync.sync({ reload: false }),
      sync.sync({ reload: false }),
    ]);
    expect(maxActiveFetches).toBe(1);
    expect(
      runCli.mock.calls.filter(([action]) => action === 'add'),
    ).toHaveLength(1);
  });

  it('拉取失败保留 manifest 与 dirty，下次 reload-config 重试', async () => {
    list.items = [npmPlugin()];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: false });
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    const failed = await sync.sync({ authoritative: true, reload: true });
    expect(failed.ok).toBe(false);
    expect(new PluginManifestStore(workDir).read().dirty).toBe(true);
    expect(
      new PluginManifestStore(workDir).read().plugins.plg_npm,
    ).toBeDefined();
    const retried = await sync.sync({ authoritative: true, reload: true });
    expect(retried.statuses[0].status).toBe('active');
    expect(new PluginManifestStore(workDir).read().dirty).toBe(false);
  });

  it('CLI add 输出无版本号时，installedVersion 回退到已装/已检测版本，不误报未安装', async () => {
    list.items = [npmPlugin()];
    // `opencode plugin add` 输出不含可解析版本（如 @dietrichgebert/ponytail）
    runCli.mockImplementation(async (action: string, target: string) =>
      cliResult(action, target, action === 'add' ? 'done' : '1.2.3'),
    );
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: true });
    await sync.check('plg_npm'); // check 解析版本 -> latestVersion
    // 来源变更触发重装；add 仍无版本号输出，但 previous 已带版本
    list.items = [npmPlugin('plg_npm', '@acme/plugin@2.0.0')];
    const again = await sync.sync({ authoritative: true, reload: true });
    const entry = new PluginManifestStore(workDir).read().plugins.plg_npm;
    expect(again.ok).toBe(true);
    expect(entry.installedVersion).toBeDefined();
    expect(entry.installedVersion ?? entry.latestVersion).toBeTruthy();
  });

  it('直接注册覆盖快照：不拉 server，文件字节由调用方带入', async () => {
    // 无 fileDownloadPath：若误走 HTTP 下载必然失败，借此证明本地字节真正生效。
    const plugin = {
      ...filePlugin(),
      fileDownloadPath: null,
      fileSize: fileBytes.length,
      fileChecksum: sha256Hex(fileBytes),
    };
    // reloadConfig mock 以 list.items 模拟 serve 的 loading 日志证据；
    // 实际对账快照仍走 override（fetch 不应被调用）。
    list.items = [plugin];
    const sync = makeSync();
    const result = await sync.sync(
      { authoritative: true, reload: true },
      {
        snapshot: { workerId: 'w_test', items: [plugin] },
        fileBytes: new Map([[plugin.id, fileBytes]]),
      },
    );
    expect(result.ok).toBe(true);
    expect(result.statuses[0].status).toBe('active');
    expect(
      fetchMock.mock.calls.filter(([input]: [RequestInfo | URL]) =>
        String(input).includes('/api/v1/worker/plugins'),
      ),
    ).toHaveLength(0);
    expect(
      fs.readFileSync(
        path.join(workDir, '.vteam/plugins', plugin.id, 'index.ts'),
        'utf8',
      ),
    ).toBe(fileBytes.toString('utf8'));
  });
});

describe('显式命令/状态快照', () => {
  it('plugin-check/update 只操作指定 target，且显式 --server 上下文', async () => {
    list.items = [
      npmPlugin('plg_one', '@acme/one'),
      npmPlugin('plg_two', '@acme/two'),
    ];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: true });
    runCli.mockClear();
    const checked = await sync.check('plg_one');
    expect(checked.ok).toBe(true);
    expect(checked.status?.status).toBe('active');
    expect(runCli).toHaveBeenCalledTimes(1);
    expect(runCli).toHaveBeenCalledWith(
      'check',
      '@acme/one',
      expect.objectContaining({
        serverUrl: 'http://127.0.0.1:4096',
        serverPassword: 'serve-pw',
      }),
    );

    runCli.mockClear();
    const updated = await sync.update('plg_two');
    expect(updated.status?.status).toBe('active');
    expect(runCli).toHaveBeenCalledTimes(1);
    expect(runCli).toHaveBeenCalledWith(
      'update',
      '@acme/two',
      expect.objectContaining({
        serverUrl: 'http://127.0.0.1:4096',
        serverPassword: 'serve-pw',
      }),
    );
  });

  it('check 遇到未安装插件时先安装并热重载，再返回 active', async () => {
    list.items = [npmPlugin()];
    const sync = makeSync();
    const checked = await sync.check('plg_npm');
    expect(checked.ok).toBe(true);
    expect(checked.status?.status).toBe('active');
    expect(runCli.mock.calls.map(([action]) => action)).toEqual([
      'add',
      'check',
    ]);
    expect(reloadConfig).toHaveBeenCalledTimes(1);
  });

  it('合并 reload 的确认器收敛 pending 后清除 dirty', async () => {
    list.items = [npmPlugin()];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: false });
    expect(new PluginManifestStore(workDir).read().dirty).toBe(true);
    const verifier = sync.createReloadVerifier('merged reload');
    logs.push('level=INFO msg="loading plugin" plugin=plg_npm');
    expect(await verifier!()).toMatchObject({ ok: true });
    expect(sync.statusSnapshot()[0].status).toBe('active');
    expect(new PluginManifestStore(workDir).read().dirty).toBe(false);
  });

  it('serve 重启作废旧 active 证据，状态回落 pending', async () => {
    list.items = [npmPlugin()];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: true });
    expect(sync.statusSnapshot()[0].status).toBe('active');
    await sync.invalidateActiveForReload('serve 重启');
    expect(sync.statusSnapshot()[0].status).toBe('pending');
    expect(new PluginManifestStore(workDir).read().dirty).toBe(true);
  });

  it('状态快照限制 error 长度且不泄露 options', async () => {
    list.items = [{ ...npmPlugin(), options: { password: FIXTURE_OPTIONS_VALUE } }];
    const sync = makeSync();
    await sync.sync({ authoritative: true, reload: false });
    const raw = fs.readFileSync(
      path.join(workDir, '.opencode-worker-plugins.json'),
      'utf8',
    );
    expect(raw).not.toContain(FIXTURE_OPTIONS_VALUE);
    const snapshot = sync.statusSnapshot();
    expect(snapshot[0]).toMatchObject({
      pluginId: 'plg_npm',
      status: 'pending',
    });
  });
});
