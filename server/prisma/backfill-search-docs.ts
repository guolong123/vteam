/**
 * 全量重建检索投影（search_docs）。
 *
 * 用法：
 *   npx ts-node prisma/backfill-search-docs.ts
 *
 * 幂等：逐条源记录按 id 重读并覆盖 search_docs 投影（确定性 id + 旧投影软删），
 * 可重复执行。运行前需确保 migrations 已应用（server 启动时自动 migrate deploy）。
 */
import { PrismaClient } from '@prisma/client';
import { backfillSearchIndex } from '../src/search/search-indexer';

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    const summary = await backfillSearchIndex(prisma, (line) =>
      // eslint-disable-next-line no-console
      console.log(`[backfill-search-docs] ${line}`),
    );
    // eslint-disable-next-line no-console
    console.log(`[backfill-search-docs] done: ${JSON.stringify(summary)}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('[backfill-search-docs] failed:', err);
  process.exitCode = 1;
});
