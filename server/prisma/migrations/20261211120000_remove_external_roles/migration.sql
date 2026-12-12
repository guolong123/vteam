-- 移除历史遗留的外部引擎岗位（Sisyphus / Prometheus / Atlas）与其平台占位 Agent。
--
-- 这些岗位自「外部 agent」功能下线（2026-11-21）后已无新写入路径，仅剩存量行；
-- 2026-12 起 seed 不再预置。本迁移把存量数据收敛：
-- 1) 仍绑定这些岗位的成员/席位改绑开发者岗（避免 RESTRICT 外键拒绝删除）；
-- 2) 删除三个岗位行；
-- 3) 平台占位 Agent `a_external` 仅在完全无引用时删除（守卫子查询）。

UPDATE `members`
SET `default_role_id` = 'ar_developer'
WHERE `default_role_id` IN ('ar_sisyphus', 'ar_prometheus', 'ar_atlas');

UPDATE `team_members`
SET `role_id` = 'ar_developer'
WHERE `role_id` IN ('ar_sisyphus', 'ar_prometheus', 'ar_atlas');

DELETE FROM `agent_roles`
WHERE `id` IN ('ar_sisyphus', 'ar_prometheus', 'ar_atlas');

DELETE `a`
FROM `agents` `a`
WHERE `a`.`id` = 'a_external'
  AND NOT EXISTS (SELECT 1 FROM `members` `m` WHERE `m`.`agent_id` = `a`.`id`)
  AND NOT EXISTS (
    SELECT 1 FROM `team_members` `t` WHERE `t`.`agent_id` = `a`.`id`
  )
  AND NOT EXISTS (
    SELECT 1 FROM `sessions` `s` WHERE `s`.`agent_id` = `a`.`id`
  );
