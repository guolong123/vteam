import * as fs from 'fs';
import * as path from 'path';

/**
 * 迁移守卫 spec：`20261123110000_agent_role_discipline_prompt`。
 *
 * 守三件事（本机/CI 无 MySQL，这份 spec 是迁移的唯一护栏）：
 *   1. 两列 ADD COLUMN 的形态正确（TEXT 可空 / INT NOT NULL DEFAULT 3）；
 *   2. PM 行的 UPDATE 只在未配置时写入（幂等，不覆盖用户编辑）；
 *   3. 正文包含「只协调不执行 / 派发 / 一次一个执行者 / 做完即停」等纪律要点。
 */
const MIGRATION_DIR_NAME = '20261123110000_agent_role_discipline_prompt';
const MIGRATIONS_DIR = path.resolve(
  __dirname,
  '..',
  '..',
  'prisma',
  'migrations',
);
const MIGRATION = path.resolve(
  MIGRATIONS_DIR,
  MIGRATION_DIR_NAME,
  'migration.sql',
);

const PM_DISCIPLINE_UPDATE_DIR = '20261127130000_pm_discipline_prompt_update';
const PM_DISCIPLINE_UPDATE = path.resolve(
  MIGRATIONS_DIR,
  PM_DISCIPLINE_UPDATE_DIR,
  'migration.sql',
);

const sql = () => fs.readFileSync(MIGRATION, 'utf8');
function statements(): string[] {
  return sql()
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

describe(`migration ${MIGRATION_DIR_NAME}`, () => {
  it('① 目录恰好一个，可执行语句 = 2 条 ALTER + 1 条 UPDATE', () => {
    const dirs = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((d) => d.includes('agent_role_discipline_prompt'));
    expect(dirs).toEqual([MIGRATION_DIR_NAME]);
    const stmts = statements();
    expect(stmts).toHaveLength(3);
    expect(stmts[0]).toMatch(
      /ADD COLUMN `discipline_prompt` text .*DEFAULT NULL/i,
    );
    expect(stmts[1]).toMatch(
      /ADD COLUMN `discipline_every` int NOT NULL DEFAULT 3/i,
    );
    expect(stmts[2].startsWith('UPDATE `agent_roles`')).toBe(true);
  });

  it('② PM UPDATE 只认 key=project_manager，且仅在未配置时写入（幂等）', () => {
    const stmt = statements()[2];
    expect(stmt).toContain("`key` = 'project_manager'");
    expect(stmt).toContain('`discipline_prompt` IS NULL');
    expect(stmt).toContain("`discipline_prompt` = ''");
    expect(stmt).not.toContain('`role_prompt`');
    expect(stmt).not.toContain('`capabilities`');
  });

  it('③ 纪律正文含可执行要点（只协调不执行 / 派发 / 一次一个 / 做完即停）', () => {
    const literal = /SET `discipline_prompt` = '([^']+)'/.exec(statements()[2]);
    expect(literal).not.toBeNull();
    const text = literal![1];
    expect(text).toContain('只做统筹');
    expect(text).toContain('不自己下场排查');
    expect(text).toContain('vteam_notify_agent');
    expect(text).toContain('一次只激活一个执行者');
    expect(text).toContain('做完即停');
  });
});

describe(`migration ${PM_DISCIPLINE_UPDATE_DIR}`, () => {
  it('只更新 PM 默认纪律，且保留管理员自定义正文', () => {
    const sql = fs.readFileSync(PM_DISCIPLINE_UPDATE, 'utf8');
    expect(sql).toContain("`key` = 'project_manager'");
    expect(sql).toContain('`discipline_prompt` IS NULL');
    expect(sql).toContain("OR `discipline_prompt` = ''");
    expect(sql).toContain("OR `discipline_prompt` = '【项目经理纪律】");
    expect(sql).not.toContain('`role_prompt`');
  });

  it('新正文包含负载均衡、任务亲和与口语化回复要求', () => {
    const sql = fs.readFileSync(PM_DISCIPLINE_UPDATE, 'utf8');
    expect(sql).toContain('分配任务前先确认成员状态');
    expect(sql).toContain('保证分配策略均匀');
    expect(sql).toContain('同类事情做一定的亲和性策略');
    expect(sql).toContain('通俗易懂，口语化，简洁明确');
    expect(sql).toContain('不要使用各种编号指代');
  });
});

describe('migration 20261130120000_execution_role_discipline_prompt', () => {
  const DIR = '20261130120000_execution_role_discipline_prompt';
  const file = path.resolve(MIGRATIONS_DIR, DIR, 'migration.sql');
  const sql = (): string => fs.readFileSync(file, 'utf8');
  const executable = (): string =>
    sql()
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n');

  it('目录唯一，恰好一条 UPDATE，只覆盖 6 个执行岗位（不含 PM）', () => {
    const dirs = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((d) => d.includes('execution_role_discipline_prompt'));
    expect(dirs).toEqual([DIR]);

    const stmts = executable()
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(stmts).toHaveLength(1);
    expect(stmts[0].startsWith('UPDATE `agent_roles`')).toBe(true);
    for (const key of [
      'product',
      'architect',
      'developer',
      'tester',
      'plan',
      'librarian',
    ]) {
      expect(stmts[0]).toContain(`'${key}'`);
    }
    expect(stmts[0]).toContain(
      "`key` IN ('product', 'architect', 'developer', 'tester', 'plan', 'librarian')",
    );
    expect(stmts[0]).not.toContain("'project_manager'");
    expect(stmts[0]).not.toContain('`role_prompt`');
  });

  it('幂等：只回填 NULL / 空串，不覆盖管理员自定义正文', () => {
    expect(executable()).toContain('`discipline_prompt` IS NULL');
    expect(executable()).toContain("`discipline_prompt` = ''");
  });

  it('正文含三条要点：先确认再动手 / 长任务拆小 / 每段完成回状态', () => {
    const text = executable();
    expect(text).toContain('【执行岗位纪律】');
    expect(text).toContain('收到指派任务后');
    expect(text).toContain('回复一条确认');
    expect(text).toContain('再开始干活');
    expect(text).toContain('拆成几个能独立交付的小任务');
    expect(text).toContain('每完成一段');
    expect(text).toContain('回复一次状态');
    expect(text).toContain('vteam_group_post');
    expect(text).toContain('不用编号指代');
  });
});
