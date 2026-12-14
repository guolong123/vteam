-- 计划模式下线（plan mode removal）
--
-- 1) 删除计划域两张表（先子表后主表；plans 上的 workspace FK/索引随表删除）。
--    2026-11 多工作空间迁移曾为 plans 增加 workspace_id/FK/索引，DROP TABLE 一并清理。
-- 2) 删除计划相关 MCP 工具与内置技能行（seed 已不再产出，存量库在此收敛）。
-- 3) a_plan Agent / ar_plan 岗位 / 团队成员与执行策略由维护脚本
--    `prisma/remove-plan-mode.ts` 处理（涉及多表依赖，需按 FK 顺序清理）。

DROP TABLE IF EXISTS `plan_tasks`;
DROP TABLE IF EXISTS `plans`;

DELETE FROM `agent_skills`
WHERE `skill_id` IN (
  SELECT `id` FROM `skills`
  WHERE `name` IN (
    'plan-creation',
    'plan-review-product',
    'plan-review-architect',
    'plan-review-developer',
    'plan-review-tester',
    'plan-review-project_manager'
  )
);

DELETE FROM `skills`
WHERE `name` IN (
  'plan-creation',
  'plan-review-product',
  'plan-review-architect',
  'plan-review-developer',
  'plan-review-tester',
  'plan-review-project_manager'
);

DELETE FROM `tools`
WHERE `name` IN (
  'vteam_plan_complete',
  'vteam_plan_finalize',
  'vteam_plan_confirm',
  'vteam_todo',
  'taskscontroller_getplan',
  'taskscontroller_listplandocs',
  'taskscontroller_listplansteps',
  'taskscontroller_uploadplandoc',
  'taskscontroller_confirmplan',
  'taskscontroller_completeplan'
);
