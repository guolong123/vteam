-- 补清理计划模式下线后的遗留数据：
-- 20261211100000_remove_plan_mode 已执行，但部分环境在建库/恢复数据时又把旧版
-- MCP 计划工具写回（taskscontroller_*plan* / vteam_plan_*），且该 migration 不会重跑。
-- 这里再做一次幂等清理；a_plan / ar_plan / ep_plan 由 init 的 remove-plan-mode.js 处理。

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
