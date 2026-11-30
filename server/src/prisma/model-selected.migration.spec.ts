import * as fs from 'fs';
import * as path from 'path';

/** 模型人工选中列迁移守卫：CI 无 MySQL，这份 spec 是唯一护栏。 */
const DIR = '20261130150000_model_selected';
const FILE = path.resolve(
  __dirname,
  '..',
  '..',
  'prisma',
  'migrations',
  DIR,
  'migration.sql',
);

describe(`migration ${DIR}`, () => {
  it('目录唯一，恰好一条 ALTER：selected BOOLEAN NOT NULL DEFAULT true', () => {
    const dirs = fs
      .readdirSync(path.dirname(path.dirname(FILE)))
      .filter((d) => d.includes('model_selected'));
    expect(dirs).toEqual([DIR]);
    const stmts = fs
      .readFileSync(FILE, 'utf8')
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(stmts).toHaveLength(1);
    expect(stmts[0]).toMatch(
      /ADD COLUMN `selected` BOOLEAN NOT NULL DEFAULT true/i,
    );
  });
});
