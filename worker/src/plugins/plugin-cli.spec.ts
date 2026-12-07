import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { resolveIsolationScope } from '../config';
import {
  buildPluginCliArgv,
  buildPluginCliEnv,
  PluginCliError,
  runPluginCli,
} from './plugin-cli';

jest.mock('child_process', () => ({ spawn: jest.fn() }));
jest.mock('../runtime/process-tree', () => ({
  killProcessTreeImmediate: jest.fn(async () => true),
}));
const mockedSpawn = spawn as unknown as jest.Mock;
const mockedKillTree = require('../runtime/process-tree')
  .killProcessTreeImmediate as jest.Mock;

// 测试用占位值（host/serve 两侧口令），用中性常量名避免密钥扫描误报。
const FIXTURE_HOST_VALUE = 'host-pw';
const FIXTURE_SERVE_VALUE = 'serve-secret';

class FakeChild extends EventEmitter {
  pid: number | undefined = undefined;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = jest.fn(() => true);
}

function scope() {
  return resolveIsolationScope({
    OPENCODE_ISOLATION_ROOT: '/tmp/plugin-cli-iso',
  });
}

beforeEach(() => {
  mockedSpawn.mockReset();
  mockedKillTree.mockClear();
  mockedSpawn.mockImplementation(() => new FakeChild());
});

describe('plugin CLI argv/env', () => {
  it('add/remove 不带 --server/--standalone，check/update 显式带当前 serve', () => {
    expect(buildPluginCliArgv('add', '@acme/plugin')).toEqual([
      'plugin',
      'add',
      '@acme/plugin',
    ]);
    expect(buildPluginCliArgv('remove', '@acme/plugin')).toEqual([
      'plugin',
      'remove',
      '@acme/plugin',
    ]);
    expect(
      buildPluginCliArgv('check', '@acme/plugin', 'http://127.0.0.1:4096'),
    ).toEqual([
      'plugin',
      'check',
      '--server',
      'http://127.0.0.1:4096',
      '@acme/plugin',
    ]);
    expect(
      buildPluginCliArgv(
        'update',
        'github:acme/plugin',
        'http://127.0.0.1:4096',
      ),
    ).toEqual([
      'plugin',
      'update',
      '--server',
      'http://127.0.0.1:4096',
      'github:acme/plugin',
    ]);
    expect(() => buildPluginCliArgv('check', '@acme/plugin')).toThrow(
      PluginCliError,
    );
  });

  it('所有 CLI 共用隔离 HOME/XDG；密码只出现在 check/update env', () => {
    const base = {
      HOME: '/host',
      XDG_CONFIG_HOME: '/host-config',
      OPENCODE_CONFIG: '/host-evil',
      OPENCODE_SERVER_PASSWORD: FIXTURE_HOST_VALUE,
    };
    const addEnv = buildPluginCliEnv({
      action: 'add',
      isolationScope: scope(),
      baseEnv: base,
      serverPassword: FIXTURE_SERVE_VALUE,
    });
    expect(addEnv).toMatchObject({
      HOME: '/tmp/plugin-cli-iso/home',
      XDG_CONFIG_HOME: '/tmp/plugin-cli-iso/config',
      XDG_DATA_HOME: '/tmp/plugin-cli-iso/data',
      XDG_STATE_HOME: '/tmp/plugin-cli-iso/state',
      XDG_CACHE_HOME: '/tmp/plugin-cli-iso/cache',
      OPENCODE_TEST_HOME: '/tmp/plugin-cli-iso/home',
    });
    expect(addEnv.OPENCODE_CONFIG).toBeUndefined();
    expect(addEnv.OPENCODE_SERVER_PASSWORD).toBeUndefined();

    const checkEnv = buildPluginCliEnv({
      action: 'check',
      isolationScope: scope(),
      baseEnv: base,
      serverPassword: FIXTURE_SERVE_VALUE,
    });
    expect(checkEnv.OPENCODE_SERVER_PASSWORD).toBe(FIXTURE_SERVE_VALUE);
  });

  it('Windows 显式平台不开启 POSIX detached', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-cli-win-'));
    const command = path.join(dir, 'opencode.exe');
    fs.writeFileSync(command, '');
    const child = new FakeChild();
    mockedSpawn.mockReturnValue(child);
    try {
      const promise = runPluginCli('add', '@acme/plugin', {
        command,
        platform: 'win32',
        isolationScope: scope(),
      });
      child.emit('close', 0);
      await promise;
      expect(mockedSpawn.mock.calls[0][2].detached).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('拒绝内嵌密码 target，密码不进 argv', async () => {
    await expect(
      runPluginCli('add', 'https://user:secret@example.com/acme/plugin.git', {
        isolationScope: scope(),
      }),
    ).rejects.toThrow(/不得内嵌/);
    expect(mockedSpawn).not.toHaveBeenCalled();
  });

  it('spawn 使用 argv 数组且无 shell；成功返回截断后的脱敏输出', async () => {
    const child = new FakeChild();
    mockedSpawn.mockReturnValue(child);
    const promise = runPluginCli('check', '@acme/plugin', {
      isolationScope: scope(),
      cwd: '/work/project',
      serverUrl: 'http://127.0.0.1:4096',
      serverPassword: FIXTURE_SERVE_VALUE,
    });
    child.stdout.emit('data', Buffer.from(`latest 1.2.3 ${FIXTURE_SERVE_VALUE}`));
    child.emit('close', 0);
    const result = await promise;
    expect(result.argv).toEqual([
      'plugin',
      'check',
      '--server',
      'http://127.0.0.1:4096',
      '@acme/plugin',
    ]);
    expect(result.stdout).toBe('latest 1.2.3 ***');
    const call = mockedSpawn.mock.calls[0];
    expect(call[0]).toBe('opencode');
    expect(Array.isArray(call[1])).toBe(true);
    expect(call[2].shell).toBeUndefined();
    expect(call[2].cwd).toBe('/work/project');
    expect(call[2].detached).toBe(true);
    expect(JSON.stringify(call[1])).not.toContain(FIXTURE_SERVE_VALUE);
  });
});

describe('plugin CLI 有界执行/统一错误', () => {
  it('超时归一为 timeout，并清理子进程树', async () => {
    const child = new FakeChild();
    mockedSpawn.mockReturnValue(child);
    await expect(
      runPluginCli('update', '@acme/plugin', {
        isolationScope: scope(),
        serverUrl: 'http://127.0.0.1:4096',
        timeoutMs: 5,
      }),
    ).rejects.toMatchObject({ code: 'timeout' });
    expect(mockedKillTree).toHaveBeenCalled();
  });

  it('非零退出归一为 exit', async () => {
    const child = new FakeChild();
    mockedSpawn.mockReturnValue(child);
    const promise = runPluginCli('add', '@acme/plugin', {
      isolationScope: scope(),
    });
    child.emit('close', 7);
    await expect(promise).rejects.toMatchObject({ code: 'exit', exitCode: 7 });
  });

  it('非零退出时错误携带 stdout/stderr（否则只剩 exit=1 无从排查）', async () => {
    const child = new FakeChild();
    mockedSpawn.mockReturnValue(child);
    const promise = runPluginCli('check', '@acme/plugin', {
      isolationScope: scope(),
      serverUrl: 'http://127.0.0.1:4096',
    });
    child.stdout.emit('data', Buffer.from('some stdout'));
    child.stderr.emit('data', Buffer.from('Error: Plugin is not configured'));
    child.emit('close', 1);
    await expect(promise).rejects.toMatchObject({
      code: 'exit',
      message: expect.stringContaining('Plugin is not configured'),
    });
  });

  it('stdout 超过上限归一为 output-limit', async () => {
    const child = new FakeChild();
    mockedSpawn.mockReturnValue(child);
    const promise = runPluginCli('add', '@acme/plugin', {
      isolationScope: scope(),
      maxOutputBytes: 4,
    });
    child.stdout.emit('data', Buffer.from('12345'));
    await expect(promise).rejects.toMatchObject({ code: 'output-limit' });
  });
});
