import { sha256Hex } from './plugin-file';
import {
  LocalPluginRegistrar,
  LocalPluginRegistrationError,
  LocalPluginSyncError,
  parseLocalPluginRegistration,
} from './local-plugin-registration';
import { PluginSynchronizer } from './plugin-sync';
import { PluginSyncResult } from './plugin-types';

const WORKER_ID = 'w_test';
const FILE_BYTES = Buffer.from('export default async () => ({})\n');
const FILE_B64 = FILE_BYTES.toString('base64');

function fileItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'plg_file',
    name: 'file',
    sourceType: 'file',
    enabled: true,
    fileName: 'plugin.ts',
    fileContentBase64: FILE_B64,
    ...overrides,
  };
}

function npmItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'plg_npm',
    name: 'npm',
    sourceType: 'npm',
    sourceSpec: '@acme/plugin@1.0.0',
    enabled: true,
    ...overrides,
  };
}

describe('parseLocalPluginRegistration', () => {
  it('npm/git 直接注册：name/enabled/options 走默认值', () => {
    const parsed = parseLocalPluginRegistration(
      {
        plugins: [
          { id: 'plg_npm', sourceType: 'npm', sourceSpec: '@acme/plugin@1.0.0' },
          {
            id: 'plg_git',
            sourceType: 'git',
            sourceSpec: 'github:acme/plugin#abc123',
          },
        ],
      },
      WORKER_ID,
    );
    expect(parsed.items.map((item) => item.id)).toEqual(['plg_npm', 'plg_git']);
    expect(parsed.items[0]).toMatchObject({
      name: 'plg_npm',
      enabled: true,
      options: {},
    });
    expect(parsed.fileBytes.size).toBe(0);
  });

  it('文件插件按字节计算 size/checksum，并携带本地字节', () => {
    const parsed = parseLocalPluginRegistration(
      { plugins: [fileItem({ name: undefined, enabled: undefined })] },
      WORKER_ID,
    );
    expect(parsed.items[0]).toMatchObject({
      id: 'plg_file',
      sourceType: 'file',
      sourceSpec: null,
      fileName: 'plugin.ts',
      fileSize: FILE_BYTES.length,
      fileChecksum: sha256Hex(FILE_BYTES),
    });
    expect(parsed.fileBytes.get('plg_file')).toEqual(FILE_BYTES);
  });

  it('显式 checksum/size 与字节不一致 → 整批拒绝', () => {
    expect(() =>
      parseLocalPluginRegistration(
        { plugins: [fileItem({ fileChecksum: 'a'.repeat(64) })] },
        WORKER_ID,
      ),
    ).toThrow(LocalPluginRegistrationError);
    expect(() =>
      parseLocalPluginRegistration(
        { plugins: [fileItem({ fileSize: FILE_BYTES.length + 1 })] },
        WORKER_ID,
      ),
    ).toThrow(/大小与服务端元数据不一致/);
  });

  it('拒绝 fileDownloadPath（本地注册不接受 server 下载地址）', () => {
    expect(() =>
      parseLocalPluginRegistration(
        {
          plugins: [
            fileItem({
              fileDownloadPath: '/api/v1/worker/plugins/plg_file/file',
            }),
          ],
        },
        WORKER_ID,
      ),
    ).toThrow(/fileDownloadPath/);
  });

  it('拒绝非法 id、重复 id、非文件来源携带文件字段', () => {
    expect(() =>
      parseLocalPluginRegistration(
        { plugins: [{ ...npmItem(), id: '../escape' }] },
        WORKER_ID,
      ),
    ).toThrow(LocalPluginRegistrationError);
    expect(() =>
      parseLocalPluginRegistration(
        { plugins: [npmItem(), npmItem()] },
        WORKER_ID,
      ),
    ).toThrow(/重复 id/);
    expect(() =>
      parseLocalPluginRegistration(
        { plugins: [npmItem({ fileContentBase64: FILE_B64 })] },
        WORKER_ID,
      ),
    ).toThrow(/非文件来源/);
  });

  it('拒绝非 base64、非法扩展名与空集合字段', () => {
    expect(() =>
      parseLocalPluginRegistration(
        { plugins: [fileItem({ fileContentBase64: 'not-base64!' })] },
        WORKER_ID,
      ),
    ).toThrow(/base64/);
    expect(() =>
      parseLocalPluginRegistration(
        { plugins: [fileItem({ fileName: 'plugin.exe' })] },
        WORKER_ID,
      ),
    ).toThrow(/\.ts \/ \.js \/ \.zip/);
    expect(() => parseLocalPluginRegistration({}, WORKER_ID)).toThrow(
      /缺少数组字段 plugins/,
    );
  });
});

describe('LocalPluginRegistrar', () => {
  function fakeSync(result: PluginSyncResult) {
    const sync = {
      sync: jest.fn().mockResolvedValue(result),
      statusSnapshot: jest.fn().mockReturnValue([]),
    };
    return sync as unknown as PluginSynchronizer & {
      sync: jest.Mock;
      statusSnapshot: jest.Mock;
    };
  }

  it('apply 以声明式完整集合调用 sync（带快照与本地文件字节）', async () => {
    const sync = fakeSync({
      ok: true,
      changed: true,
      authoritative: true,
      statuses: [],
    });
    const registrar = new LocalPluginRegistrar({
      pluginSync: sync,
      workerId: WORKER_ID,
    });
    const result = await registrar.apply({
      plugins: [npmItem(), fileItem()],
    });
    expect(result.written.plugins).toEqual(['plg_npm', 'plg_file']);
    expect(result.restart).toBe('not-required');
    expect(sync.sync).toHaveBeenCalledTimes(1);
    const [options, override] = sync.sync.mock.calls[0] as [
      Record<string, unknown>,
      { snapshot: { workerId: string; items: unknown[] }; fileBytes: Map<string, Buffer> },
    ];
    expect(options).toMatchObject({ authoritative: true, reload: true });
    expect(override.snapshot.workerId).toBe(WORKER_ID);
    expect(override.snapshot.items).toHaveLength(2);
    expect(override.fileBytes.get('plg_file')).toEqual(FILE_BYTES);
  });

  it('同步失败抛 LocalPluginSyncError 并回带 statuses', async () => {
    const statuses = [
      { pluginId: 'plg_npm', status: 'failed' as const, error: 'boom' },
    ];
    const sync = fakeSync({
      ok: false,
      changed: false,
      authoritative: true,
      statuses,
    });
    const registrar = new LocalPluginRegistrar({
      pluginSync: sync,
      workerId: WORKER_ID,
    });
    await expect(
      registrar.apply({ plugins: [npmItem()] }),
    ).rejects.toMatchObject({ result: { statuses } });
  });

  it('status 直接读同步器快照', () => {
    const sync = fakeSync({
      ok: true,
      changed: false,
      authoritative: true,
      statuses: [],
    });
    sync.statusSnapshot.mockReturnValue([
      { pluginId: 'plg_npm', status: 'active' },
    ]);
    const registrar = new LocalPluginRegistrar({
      pluginSync: sync,
      workerId: WORKER_ID,
    });
    expect(registrar.status()).toEqual([
      { pluginId: 'plg_npm', status: 'active' },
    ]);
  });
});
