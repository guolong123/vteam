import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  hashPluginOptions,
  reconcilePluginConfig,
  verifyPluginConfig,
} from './plugin-config';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-config-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('JSONC 受管插件配置', () => {
  it('保留注释、尾逗号、其它设置和用户同包名条目；受管项写成对象', () => {
    const file = path.join(dir, 'opencode.jsonc');
    fs.writeFileSync(
      file,
      `{
      // 用户模型设置
      "model": "openai/gpt-4",
      "plugins": [
        // 用户自带同包名条目必须保留
        "@acme/plugin",
        { "package": "./user-local", "options": { "x": 1 }, },
      ],
    }`,
    );
    const fingerprint = {
      package: '@acme/plugin',
      optionsHash: hashPluginOptions({ token: 'x' }),
    };
    const result = reconcilePluginConfig({
      filePath: file,
      upsert: [{ fingerprint, options: { token: 'x' } }],
    });
    expect(result.changed).toBe(true);
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).toContain('// 用户模型设置');
    expect(raw).toContain('// 用户自带同包名条目必须保留');
    expect(raw).toContain('"@acme/plugin"');
    expect(raw).toContain('./user-local');
    expect(raw).toContain('"token": "x"');
    expect(verifyPluginConfig(file, fingerprint, { token: 'x' }, true).ok).toBe(
      true,
    );
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('删除只匹配 package + optionsHash，不按包名猜删', () => {
    const file = path.join(dir, 'opencode.json');
    const oldHash = hashPluginOptions({ rev: 1 });
    fs.writeFileSync(
      file,
      JSON.stringify({
        plugins: [
          '@acme/plugin',
          { package: '@acme/plugin', options: { rev: 1 } },
          { package: '@acme/plugin', options: { rev: 2 } },
        ],
      }),
    );
    reconcilePluginConfig({
      filePath: file,
      remove: [{ package: '@acme/plugin', optionsHash: oldHash }],
    });
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(parsed.plugins).toEqual([
      '@acme/plugin',
      { package: '@acme/plugin', options: { rev: 2 } },
    ]);
  });

  it('幂等：第二次对账不重写文件（mtime/内容不变）', () => {
    const file = path.join(dir, 'opencode.json');
    const fingerprint = {
      package: './.vteam/plugins/plg_1',
      optionsHash: hashPluginOptions({ a: 1 }),
    };
    const options = {
      filePath: file,
      upsert: [{ fingerprint, options: { a: 1 } }],
    };
    expect(reconcilePluginConfig(options).changed).toBe(true);
    const before = fs.readFileSync(file, 'utf8');
    const mtime = fs.statSync(file).mtimeMs;
    expect(reconcilePluginConfig(options).changed).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
  });
});
