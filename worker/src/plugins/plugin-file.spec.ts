import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import AdmZip from 'adm-zip';
import {
  installFilePlugin,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_EXTRACTED_BYTES,
  sha256Hex,
  validatePluginFile,
} from './plugin-file';
import { PluginDefinition } from './plugin-types';

let workDir: string;
beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-file-'));
});
afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

function filePlugin(buffer: Buffer, fileName = 'plugin.ts'): PluginDefinition {
  return {
    id: 'plg_file',
    name: 'file',
    sourceType: 'file',
    sourceSpec: null,
    options: {},
    enabled: true,
    fileName,
    fileSize: buffer.length,
    fileChecksum: sha256Hex(buffer),
    fileDownloadPath: '/api/v1/worker/plugins/plg_file/file',
  };
}

describe('文件插件校验/包装', () => {
  it('SHA-256/大小/扩展名校验，单文件包装为 index.ts + package.json', () => {
    const buffer = Buffer.from('export default async () => ({})\n');
    const plugin = filePlugin(buffer);
    expect(validatePluginFile(plugin, buffer)).toEqual({
      extension: 'ts',
      checksum: sha256Hex(buffer),
    });
    const result = installFilePlugin(workDir, plugin, buffer);
    expect(result.installedPath).toBe(
      path.join(workDir, '.vteam/plugins/plg_file'),
    );
    expect(
      fs.readFileSync(path.join(result.installedPath, 'index.ts'), 'utf8'),
    ).toBe(buffer.toString());
    const pkg = JSON.parse(
      fs.readFileSync(path.join(result.installedPath, 'package.json'), 'utf8'),
    );
    expect(pkg.exports['.']).toBe('./index.ts');
    expect(pkg.exports['./server']).toBe('./index.ts');
  });

  it('.js 保留 index.js 与 CommonJS 语义（不强制 type=module）', () => {
    const buffer = Buffer.from('module.exports = async () => ({})\n');
    const result = installFilePlugin(
      workDir,
      filePlugin(buffer, 'plugin.js'),
      buffer,
    );
    expect(fs.existsSync(path.join(result.installedPath, 'index.js'))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(result.installedPath, 'index.ts'))).toBe(
      false,
    );
    const pkg = JSON.parse(
      fs.readFileSync(path.join(result.installedPath, 'package.json'), 'utf8'),
    );
    expect(pkg.type).toBeUndefined();
    expect(pkg.exports).toEqual({
      '.': './index.js',
      './server': './index.js',
    });
  });

  it('checksum 不匹配/超限/非法扩展名拒绝，且不替换旧版本', () => {
    const old = filePlugin(Buffer.from('old'));
    installFilePlugin(workDir, old, Buffer.from('old'));
    const buffer = Buffer.from('new');
    const plugin = { ...filePlugin(buffer), fileChecksum: '0'.repeat(64) };
    expect(() => installFilePlugin(workDir, plugin, buffer)).toThrow(/SHA-256/);
    expect(
      fs.readFileSync(
        path.join(workDir, '.vteam/plugins/plg_file/index.ts'),
        'utf8',
      ),
    ).toBe('old');
    expect(() =>
      validatePluginFile(filePlugin(buffer, 'plugin.exe'), buffer),
    ).toThrow(/仅支持/);
    expect(() =>
      validatePluginFile(
        { ...filePlugin(buffer), fileSize: buffer.length + 1 },
        buffer,
      ),
    ).toThrow(/大小/);
  });
});

describe('zip 安全解压', () => {
  it('合法 zip 保留根 package.json/server 入口并原子替换旧目录', () => {
    const zip = new AdmZip();
    zip.addFile(
      'package.json',
      Buffer.from(
        JSON.stringify({
          name: 'zip-plugin',
          version: '2.3.4',
          type: 'module',
          exports: { './server': './server.js' },
        }),
      ),
    );
    zip.addFile('server.js', Buffer.from('export default async () => ({})'));
    const buffer = zip.toBuffer();
    installFilePlugin(
      workDir,
      filePlugin(Buffer.from('old')),
      Buffer.from('old'),
    );
    const result = installFilePlugin(
      workDir,
      filePlugin(buffer, 'plugin.zip'),
      buffer,
    );
    expect(result.installedVersion).toBe('2.3.4');
    expect(fs.existsSync(path.join(result.installedPath, 'server.js'))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(result.installedPath, 'index.ts'))).toBe(
      false,
    );
  });

  it.each([
    ['../escape.ts', 'safescape.ts'],
    ['/absolute.ts', 'absolute.tsx'],
    ['C:/drive.ts', 'drive.tsxxx'],
    ['a/../../escape.ts', 'aaaaaaaaaaaaaaaaa'],
  ])('拒绝路径穿越/绝对路径: %s', (name, safeName) => {
    const zip = new AdmZip();
    zip.addFile('package.json', Buffer.from('{"exports":"./index.ts"}'));
    zip.addFile('index.ts', Buffer.from('export default {}'));
    zip.addFile(safeName, Buffer.from('evil'));
    // AdmZip.addFile 会主动清洗名字；直接替换 ZIP 内 local/central filename，构造真实恶意归档。
    const buffer = replaceAllBytes(
      zip.toBuffer(),
      Buffer.from(safeName),
      Buffer.from(name),
    );
    expect(() =>
      installFilePlugin(workDir, filePlugin(buffer, 'plugin.zip'), buffer),
    ).toThrow(/路径|绝对/);
    expect(fs.existsSync(path.join(workDir, 'escape.ts'))).toBe(false);
  });

  it('拒绝 symlink entry', () => {
    const zip = new AdmZip();
    zip.addFile('package.json', Buffer.from('{"exports":"./index.ts"}'));
    zip.addFile('index.ts', Buffer.from('export default {}'));
    const link = zip.addFile('link', Buffer.from('/etc/passwd'));
    link.header.attr = (0o120777 << 16) >>> 0;
    const buffer = zip.toBuffer();
    expect(() =>
      installFilePlugin(workDir, filePlugin(buffer, 'plugin.zip'), buffer),
    ).toThrow(/符号链接/);
  });

  it('拒绝缺根 package.json/缺 server 入口', () => {
    const zip = new AdmZip();
    zip.addFile('index.ts', Buffer.from('export default {}'));
    const noPackage = zip.toBuffer();
    expect(() =>
      installFilePlugin(
        workDir,
        filePlugin(noPackage, 'plugin.zip'),
        noPackage,
      ),
    ).toThrow();
    const zip2 = new AdmZip();
    zip2.addFile('package.json', Buffer.from('{"name":"x"}'));
    const noEntry = zip2.toBuffer();
    expect(() =>
      installFilePlugin(workDir, filePlugin(noEntry, 'plugin.zip'), noEntry),
    ).toThrow(/server 入口/);
  });

  it('拒绝过多条目与解压总量声明超限', () => {
    const zip = new AdmZip();
    zip.addFile('package.json', Buffer.from('{"exports":"./index.ts"}'));
    zip.addFile('index.ts', Buffer.from('export default {}'));
    for (let index = 0; index < MAX_ZIP_ENTRIES; index++)
      zip.addFile(`f/${index}.txt`, Buffer.from('x'));
    const tooMany = zip.toBuffer();
    expect(() =>
      installFilePlugin(workDir, filePlugin(tooMany, 'plugin.zip'), tooMany),
    ).toThrow(/条目数/);

    const zip2 = new AdmZip();
    zip2.addFile('package.json', Buffer.from('{"exports":"./index.ts"}'));
    zip2.addFile('index.ts', Buffer.from('export default {}'));
    const huge = zip2.addFile('huge.bin', Buffer.from('x'));
    huge.header.size = MAX_ZIP_EXTRACTED_BYTES + 1;
    const oversized = zip2.toBuffer();
    expect(() =>
      installFilePlugin(
        workDir,
        filePlugin(oversized, 'plugin.zip'),
        oversized,
      ),
    ).toThrow(/总量/);
  });
});

function replaceAllBytes(buffer: Buffer, from: Buffer, to: Buffer): Buffer {
  if (from.length !== to.length)
    throw new Error('test replacement length mismatch');
  const out = Buffer.from(buffer);
  let offset = 0;
  while (offset <= out.length - from.length) {
    const index = out.indexOf(from, offset);
    if (index < 0) break;
    to.copy(out, index);
    offset = index + from.length;
  }
  return out;
}
