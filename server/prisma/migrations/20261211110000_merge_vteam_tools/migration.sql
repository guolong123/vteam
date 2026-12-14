-- 2026-12 工具收敛：vteam MCP 工具按家族合并为 action 工具。
-- 1) 删除旧工具行（seed 会 upsert 合并后的新行）；
-- 2) 岗位能力矩阵按**并集**回填合并能力点并移除旧键（幂等：旧键已不存在则保留现合并值）；
-- 3) 执行策略 JSON（permission / tools）同步改键，避免 guard allowlist 指向不存在的工具。

DELETE FROM `tools`
WHERE `name` IN (
  'vteam_issue_create',
  'vteam_issue_list',
  'vteam_issue_get',
  'vteam_issue_update',
  'vteam_issue_transition',
  'vteam_memory_save',
  'vteam_memory_list',
  'vteam_memory_update',
  'vteam_memory_archive',
  'vteam_memory_merge',
  'vteam_skill_create',
  'vteam_skill_list',
  'vteam_skill_get',
  'vteam_skill_update',
  'vteam_skill_delete',
  'vteam_hook_register',
  'vteam_hook_cancel',
  'vteam_my_profile',
  'vteam_my_groups',
  'vteam_feedback_report',
  'vteam_feedback_list',
  'vteam_plan_complete',
  'vteam_plan_finalize',
  'vteam_plan_confirm',
  'vteam_todo'
);

-- 能力点 issue.use：并集回填（旧键全为 false 才 false；旧键已不存在则保留现值）。
UPDATE `agent_roles`
SET `capabilities` = JSON_SET(
  `capabilities`,
  '$."issue.use"',
  IF(JSON_CONTAINS_PATH(`capabilities`, 'one', '$."issue.create"', '$."issue.get"', '$."issue.list"', '$."issue.update"', '$."issue.transition"') = 0, JSON_EXTRACT(`capabilities`, '$."issue.use"'),
    IF(JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."issue.create"')) = 'false' AND JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."issue.get"')) = 'false' AND JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."issue.list"')) = 'false' AND JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."issue.update"')) = 'false' AND JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."issue.transition"')) = 'false', CAST('false' AS JSON), CAST('true' AS JSON)))
)
WHERE `capabilities` IS NOT NULL;

-- 能力点 memory.use：并集回填（旧键全为 false 才 false；旧键已不存在则保留现值）。
UPDATE `agent_roles`
SET `capabilities` = JSON_SET(
  `capabilities`,
  '$."memory.use"',
  IF(JSON_CONTAINS_PATH(`capabilities`, 'one', '$."memory.save"', '$."memory.search"', '$."memory.update"') = 0, JSON_EXTRACT(`capabilities`, '$."memory.use"'),
    IF(JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."memory.save"')) = 'false' AND JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."memory.search"')) = 'false' AND JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."memory.update"')) = 'false', CAST('false' AS JSON), CAST('true' AS JSON)))
)
WHERE `capabilities` IS NOT NULL;

-- 能力点 memory.maintain：并集回填（旧键全为 false 才 false；旧键已不存在则保留现值）。
UPDATE `agent_roles`
SET `capabilities` = JSON_SET(
  `capabilities`,
  '$."memory.maintain"',
  IF(JSON_CONTAINS_PATH(`capabilities`, 'one', '$."memory.archive"', '$."memory.merge"') = 0, JSON_EXTRACT(`capabilities`, '$."memory.maintain"'),
    IF(JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."memory.archive"')) = 'false' AND JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."memory.merge"')) = 'false', CAST('false' AS JSON), CAST('true' AS JSON)))
)
WHERE `capabilities` IS NOT NULL;

-- 能力点 skill.use：并集回填（旧键全为 false 才 false；旧键已不存在则保留现值）。
UPDATE `agent_roles`
SET `capabilities` = JSON_SET(
  `capabilities`,
  '$."skill.use"',
  IF(JSON_CONTAINS_PATH(`capabilities`, 'one', '$."skill.create"', '$."skill.list"', '$."skill.get"', '$."skill.update"', '$."skill.delete"') = 0, JSON_EXTRACT(`capabilities`, '$."skill.use"'),
    IF(JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."skill.create"')) = 'false' AND JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."skill.list"')) = 'false' AND JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."skill.get"')) = 'false' AND JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."skill.update"')) = 'false' AND JSON_UNQUOTE(JSON_EXTRACT(`capabilities`, '$."skill.delete"')) = 'false', CAST('false' AS JSON), CAST('true' AS JSON)))
)
WHERE `capabilities` IS NOT NULL;

-- 移除旧能力点键（历史迁移不可变，存量行在此收敛）。
UPDATE `agent_roles`
SET `capabilities` = JSON_REMOVE(
  `capabilities`,
  '$."issue.create"',
  '$."issue.get"',
  '$."issue.list"',
  '$."issue.update"',
  '$."issue.transition"',
  '$."memory.save"',
  '$."memory.search"',
  '$."memory.update"',
  '$."memory.archive"',
  '$."memory.merge"',
  '$."skill.create"',
  '$."skill.list"',
  '$."skill.get"',
  '$."skill.update"',
  '$."skill.delete"',
  '$."my_profile"',
  '$."task.complete"',
  '$."plan.steps"'
)
WHERE `capabilities` IS NOT NULL;

-- permission：vteam_issue_create, vteam_issue_list, vteam_issue_get, vteam_issue_update, vteam_issue_transition → vteam_issue
UPDATE `execution_policies`
SET `config` = JSON_SET(
  JSON_REMOVE(`config`,
    '$.permission.vteam_issue_create',
    '$.permission.vteam_issue_list',
    '$.permission.vteam_issue_get',
    '$.permission.vteam_issue_update',
    '$.permission.vteam_issue_transition'
  ),
  '$.permission.vteam_issue', 'allow'
)
WHERE JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_issue_create') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_issue_list') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_issue_get') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_issue_update') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_issue_transition');

-- permission：vteam_memory_save, vteam_memory_list, vteam_memory_update → vteam_memory
UPDATE `execution_policies`
SET `config` = JSON_SET(
  JSON_REMOVE(`config`,
    '$.permission.vteam_memory_save',
    '$.permission.vteam_memory_list',
    '$.permission.vteam_memory_update'
  ),
  '$.permission.vteam_memory', 'allow'
)
WHERE JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_memory_save') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_memory_list') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_memory_update');

-- permission：vteam_memory_archive, vteam_memory_merge → vteam_memory_maintain
UPDATE `execution_policies`
SET `config` = JSON_SET(
  JSON_REMOVE(`config`,
    '$.permission.vteam_memory_archive',
    '$.permission.vteam_memory_merge'
  ),
  '$.permission.vteam_memory_maintain', 'allow'
)
WHERE JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_memory_archive') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_memory_merge');

-- permission：vteam_skill_create, vteam_skill_list, vteam_skill_get, vteam_skill_update, vteam_skill_delete → vteam_skill
UPDATE `execution_policies`
SET `config` = JSON_SET(
  JSON_REMOVE(`config`,
    '$.permission.vteam_skill_create',
    '$.permission.vteam_skill_list',
    '$.permission.vteam_skill_get',
    '$.permission.vteam_skill_update',
    '$.permission.vteam_skill_delete'
  ),
  '$.permission.vteam_skill', 'allow'
)
WHERE JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_skill_create') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_skill_list') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_skill_get') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_skill_update') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_skill_delete');

-- permission：vteam_hook_register, vteam_hook_cancel → vteam_hook
UPDATE `execution_policies`
SET `config` = JSON_SET(
  JSON_REMOVE(`config`,
    '$.permission.vteam_hook_register',
    '$.permission.vteam_hook_cancel'
  ),
  '$.permission.vteam_hook', 'allow'
)
WHERE JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_hook_register') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_hook_cancel');

-- tools（三态）：vteam_issue_create, vteam_issue_list, vteam_issue_get, vteam_issue_update, vteam_issue_transition → vteam_issue（并集：any allow > any ask > deny）
UPDATE `execution_policies`
SET `config` = JSON_SET(
  JSON_REMOVE(`config`,
    '$.tools.vteam_issue_create',
    '$.tools.vteam_issue_list',
    '$.tools.vteam_issue_get',
    '$.tools.vteam_issue_update',
    '$.tools.vteam_issue_transition'
  ),
  '$.tools.vteam_issue',
  CASE
    WHEN JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_issue_create')) = 'allow' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_issue_list')) = 'allow' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_issue_get')) = 'allow' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_issue_update')) = 'allow' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_issue_transition')) = 'allow' THEN 'allow'
    WHEN JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_issue_create')) = 'ask' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_issue_list')) = 'ask' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_issue_get')) = 'ask' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_issue_update')) = 'ask' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_issue_transition')) = 'ask' THEN 'ask'
    ELSE 'deny'
  END
)
WHERE JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_issue_create') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_issue_list') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_issue_get') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_issue_update') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_issue_transition');

-- tools（三态）：vteam_memory_save, vteam_memory_list, vteam_memory_update → vteam_memory（并集：any allow > any ask > deny）
UPDATE `execution_policies`
SET `config` = JSON_SET(
  JSON_REMOVE(`config`,
    '$.tools.vteam_memory_save',
    '$.tools.vteam_memory_list',
    '$.tools.vteam_memory_update'
  ),
  '$.tools.vteam_memory',
  CASE
    WHEN JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_memory_save')) = 'allow' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_memory_list')) = 'allow' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_memory_update')) = 'allow' THEN 'allow'
    WHEN JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_memory_save')) = 'ask' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_memory_list')) = 'ask' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_memory_update')) = 'ask' THEN 'ask'
    ELSE 'deny'
  END
)
WHERE JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_memory_save') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_memory_list') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_memory_update');

-- tools（三态）：vteam_memory_archive, vteam_memory_merge → vteam_memory_maintain（并集：any allow > any ask > deny）
UPDATE `execution_policies`
SET `config` = JSON_SET(
  JSON_REMOVE(`config`,
    '$.tools.vteam_memory_archive',
    '$.tools.vteam_memory_merge'
  ),
  '$.tools.vteam_memory_maintain',
  CASE
    WHEN JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_memory_archive')) = 'allow' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_memory_merge')) = 'allow' THEN 'allow'
    WHEN JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_memory_archive')) = 'ask' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_memory_merge')) = 'ask' THEN 'ask'
    ELSE 'deny'
  END
)
WHERE JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_memory_archive') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_memory_merge');

-- tools（三态）：vteam_skill_create, vteam_skill_list, vteam_skill_get, vteam_skill_update, vteam_skill_delete → vteam_skill（并集：any allow > any ask > deny）
UPDATE `execution_policies`
SET `config` = JSON_SET(
  JSON_REMOVE(`config`,
    '$.tools.vteam_skill_create',
    '$.tools.vteam_skill_list',
    '$.tools.vteam_skill_get',
    '$.tools.vteam_skill_update',
    '$.tools.vteam_skill_delete'
  ),
  '$.tools.vteam_skill',
  CASE
    WHEN JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_skill_create')) = 'allow' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_skill_list')) = 'allow' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_skill_get')) = 'allow' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_skill_update')) = 'allow' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_skill_delete')) = 'allow' THEN 'allow'
    WHEN JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_skill_create')) = 'ask' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_skill_list')) = 'ask' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_skill_get')) = 'ask' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_skill_update')) = 'ask' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_skill_delete')) = 'ask' THEN 'ask'
    ELSE 'deny'
  END
)
WHERE JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_skill_create') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_skill_list') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_skill_get') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_skill_update') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_skill_delete');

-- tools（三态）：vteam_hook_register, vteam_hook_cancel → vteam_hook（并集：any allow > any ask > deny）
UPDATE `execution_policies`
SET `config` = JSON_SET(
  JSON_REMOVE(`config`,
    '$.tools.vteam_hook_register',
    '$.tools.vteam_hook_cancel'
  ),
  '$.tools.vteam_hook',
  CASE
    WHEN JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_hook_register')) = 'allow' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_hook_cancel')) = 'allow' THEN 'allow'
    WHEN JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_hook_register')) = 'ask' OR JSON_UNQUOTE(JSON_EXTRACT(`config`, '$.tools.vteam_hook_cancel')) = 'ask' THEN 'ask'
    ELSE 'deny'
  END
)
WHERE JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_hook_register') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_hook_cancel');

-- 只读工具 my_profile 与已下线的计划工具：策略 JSON 中的旧键一并移除。
UPDATE `execution_policies`
SET `config` = JSON_REMOVE(`config`,
  '$.permission.vteam_my_profile', '$.tools.vteam_my_profile',
  '$.permission.vteam_plan_complete', '$.tools.vteam_plan_complete',
  '$.permission.vteam_plan_finalize', '$.tools.vteam_plan_finalize',
  '$.permission.vteam_plan_confirm', '$.tools.vteam_plan_confirm',
  '$.permission.vteam_todo', '$.tools.vteam_todo'
)
WHERE JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_my_profile') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_my_profile') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_plan_complete') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_plan_complete') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_plan_finalize') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_plan_finalize') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_plan_confirm') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_plan_confirm') OR JSON_CONTAINS_PATH(`config`, 'one', '$.permission.vteam_todo') OR JSON_CONTAINS_PATH(`config`, 'one', '$.tools.vteam_todo');
