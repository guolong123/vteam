-- 执行岗位纪律固定提示回填（2026-11-30）。
--
-- 用户要求：项目经理以外的 6 个内置角色都增加一条纪律——
--   收到指派任务先回复确认再干活；长任务拆成小任务；每完成一段再回一次状态。
-- 正文与 server/prisma/seed.ts 的 EXECUTION_ROLE_DISCIPLINE_PROMPT 逐字一致。
--
-- 为什么必须迁移：seed 对 AgentRole 是 create-if-absent（update: {}），重跑 seed
-- 不会把新纪律推给存量部署，而派发时 agent 读的是 DB 里的 discipline_prompt。
--
-- 幂等且不覆盖用户编辑：WHERE 只认 NULL / 空串（新列默认值），管理员手动改过的正文
-- 与之不等，不会被覆盖。无 INSERT/DELETE/DDL，可安全重复执行。

UPDATE `agent_roles`
SET `discipline_prompt` = '【执行岗位纪律】收到指派任务后，先用 vteam_group_post 在群聊回复一条确认（你已接手、准备从哪一步开始），再开始干活，不要闷头执行。任务较大或步骤较多时，先拆成几个能独立交付的小任务，逐段推进；每完成一段，立刻用 vteam_group_post 回复一次状态：这段完成了什么、还剩什么、有没有阻塞。遇到阻塞也及时在群里说清楚，不要等全部做完才开口。回复要口语化、简洁明确，不用编号指代，让成员一眼看懂进度。',
    `updated_at` = NOW(3)
WHERE `key` IN ('product', 'architect', 'developer', 'tester', 'plan', 'librarian')
  AND (`discipline_prompt` IS NULL OR `discipline_prompt` = '');
