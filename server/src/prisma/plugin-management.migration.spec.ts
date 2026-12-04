import * as fs from 'fs';
import * as path from 'path';

const MIGRATION = path.resolve(
  __dirname,
  '..',
  '..',
  'prisma',
  'migrations',
  '20261130160000_plugin_management',
  'migration.sql',
);
const SCHEMA = path.resolve(__dirname, '..', '..', 'prisma', 'schema.prisma');
const MIGRATIONS_DIR = path.resolve(
  __dirname,
  '..',
  '..',
  'prisma',
  'migrations',
);

const sql = () => fs.readFileSync(MIGRATION, 'utf8');
const schema = () => fs.readFileSync(SCHEMA, 'utf8');
const ddl = () =>
  sql()
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

function modelBlock(name: string): string {
  const match = new RegExp(`^model ${name} \\{([\\s\\S]*?)^\\}`, 'm').exec(
    schema(),
  );
  if (!match) throw new Error(`schema.prisma 未找到 model ${name}`);
  return match[1];
}

describe('migration 20261130160000_plugin_management', () => {
  it('schema 声明 Plugin / PluginWorkerState 及 Workspace/Worker 关系', () => {
    expect(modelBlock('Plugin')).toContain('@map("plugins")');
    expect(modelBlock('Plugin')).toContain('@@unique([workspaceId, name]');
    expect(modelBlock('PluginWorkerState')).toContain(
      '@@id([pluginId, workerId])',
    );
    expect(modelBlock('Workspace')).toContain('plugins');
    expect(modelBlock('Worker')).toContain('pluginStates');
  });

  it('schema 所有 snake_case 列都显式 @map，避免 Prisma 生成驼峰列名查询', () => {
    for (const field of [
      'sourceSpec',
      'fileName',
      'fileSize',
      'fileChecksum',
      'storageKey',
    ]) {
      expect(modelBlock('Plugin')).toMatch(
        new RegExp(`${field}\\s+[^\\n]*@map\\("`),
      );
    }
    for (const field of [
      'installedVersion',
      'latestVersion',
      'updateAvailable',
    ]) {
      expect(modelBlock('PluginWorkerState')).toMatch(
        new RegExp(`${field}\\s+[^\\n]*@map\\("`),
      );
    }
  });

  it('迁移恰好创建两张表，且目录晚于上一迁移', () => {
    expect(ddl().match(/CREATE TABLE/g)).toHaveLength(2);
    expect(ddl()).toContain('CREATE TABLE `plugins`');
    expect(ddl()).toContain('CREATE TABLE `plugin_worker_states`');
    const dirs = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((name) => /^\d{14}_/.test(name))
      .sort();
    expect(dirs.indexOf('20261130160000_plugin_management')).toBeGreaterThan(
      dirs.indexOf('20261130120000_execution_role_discipline_prompt'),
    );
  });

  it('plugins 列与 schema 关键字段一致，唯一键/索引/FK 齐全', () => {
    const text = ddl();
    for (const column of [
      'workspace_id',
      'source_type',
      'source_spec',
      'options',
      'file_checksum',
      'storage_key',
      'created_by',
    ]) {
      expect(text).toContain(`\`${column}\``);
    }
    expect(text).toContain('UNIQUE KEY `uk_plugins_workspace_name`');
    expect(text).toContain('KEY `idx_plugins_workspace`');
    expect(text).toContain('REFERENCES `workspaces` (`id`)');
  });

  it('plugin_worker_states 使用复合主键、Worker 状态索引和级联清理', () => {
    const text = ddl();
    expect(text).toContain('PRIMARY KEY (`plugin_id`,`worker_id`)');
    expect(text).toContain('KEY `idx_plugin_worker_states_worker_status`');
    expect(text).toContain('REFERENCES `plugins` (`id`) ON DELETE CASCADE');
    expect(text).toContain('REFERENCES `workers` (`id`) ON DELETE CASCADE');
  });

  it('零数据回填、零 DROP/ALTER，保持追加式迁移', () => {
    expect(ddl()).not.toMatch(
      /^\s*(INSERT|UPDATE|DELETE\s+FROM|ALTER\s+TABLE|DROP\s+TABLE|TRUNCATE)\b/im,
    );
  });
});
