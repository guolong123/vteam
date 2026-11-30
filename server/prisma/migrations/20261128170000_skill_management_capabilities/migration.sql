-- 技能管理 MCP 工具上线（skill_list / skill_get / skill_update / skill_delete）：
-- 新增 4 个能力点必须同 PR 对全部存量岗位行显式回填，否则 default-allow 守卫会放行未授权写操作。
-- 出厂口径：list/get 默认放行（defaultDeny=false，所有岗位 true）；
-- update/delete 默认拒绝（defaultDeny=true），仅 project_manager 显式 true，其余岗位 false。

-- ── 1) execution_policies：PM 出厂模板 tools 矩阵补齐 4 个真实工具名 ──────────
UPDATE `execution_policies`
SET `config` = JSON_SET(`config`, '$."tools"."vteam_skill_list"', 'allow')
WHERE `id` = 'ep_project_manager'
  AND `type` = 'template'
  AND JSON_CONTAINS_PATH(`config`, 'one', '$."tools"."vteam_skill_create"') = 1
  AND JSON_CONTAINS_PATH(`config`, 'one', '$."tools"."vteam_skill_list"') = 0;

UPDATE `execution_policies`
SET `config` = JSON_SET(`config`, '$."tools"."vteam_skill_get"', 'allow')
WHERE `id` = 'ep_project_manager'
  AND `type` = 'template'
  AND JSON_CONTAINS_PATH(`config`, 'one', '$."tools"."vteam_skill_create"') = 1
  AND JSON_CONTAINS_PATH(`config`, 'one', '$."tools"."vteam_skill_get"') = 0;

UPDATE `execution_policies`
SET `config` = JSON_SET(`config`, '$."tools"."vteam_skill_update"', 'allow')
WHERE `id` = 'ep_project_manager'
  AND `type` = 'template'
  AND JSON_CONTAINS_PATH(`config`, 'one', '$."tools"."vteam_skill_create"') = 1
  AND JSON_CONTAINS_PATH(`config`, 'one', '$."tools"."vteam_skill_update"') = 0;

UPDATE `execution_policies`
SET `config` = JSON_SET(`config`, '$."tools"."vteam_skill_delete"', 'allow')
WHERE `id` = 'ep_project_manager'
  AND `type` = 'template'
  AND JSON_CONTAINS_PATH(`config`, 'one', '$."tools"."vteam_skill_create"') = 1
  AND JSON_CONTAINS_PATH(`config`, 'one', '$."tools"."vteam_skill_delete"') = 0;

-- ── 2) skill.list / skill.get：所有非空 capabilities 行显式 true ──────────────
UPDATE `agent_roles`
SET `capabilities` = JSON_SET(`capabilities`, '$."skill.list"', true)
WHERE `capabilities` IS NOT NULL
  AND JSON_CONTAINS_PATH(`capabilities`, 'one', '$."skill.list"') = 0;

UPDATE `agent_roles`
SET `capabilities` = JSON_SET(`capabilities`, '$."skill.get"', true)
WHERE `capabilities` IS NOT NULL
  AND JSON_CONTAINS_PATH(`capabilities`, 'one', '$."skill.get"') = 0;

-- ── 3) skill.update / skill.delete：PM true，其余全部 false ──────────────────
UPDATE `agent_roles`
SET `capabilities` = JSON_SET(`capabilities`, '$."skill.update"', true)
WHERE `key` = 'project_manager'
  AND `capabilities` IS NOT NULL
  AND JSON_CONTAINS_PATH(`capabilities`, 'one', '$."skill.update"') = 0;

UPDATE `agent_roles`
SET `capabilities` = JSON_SET(`capabilities`, '$."skill.delete"', true)
WHERE `key` = 'project_manager'
  AND `capabilities` IS NOT NULL
  AND JSON_CONTAINS_PATH(`capabilities`, 'one', '$."skill.delete"') = 0;

UPDATE `agent_roles`
SET `capabilities` = JSON_SET(`capabilities`, '$."skill.update"', false)
WHERE `key` <> 'project_manager'
  AND `capabilities` IS NOT NULL
  AND JSON_CONTAINS_PATH(`capabilities`, 'one', '$."skill.update"') = 0;

UPDATE `agent_roles`
SET `capabilities` = JSON_SET(`capabilities`, '$."skill.delete"', false)
WHERE `key` <> 'project_manager'
  AND `capabilities` IS NOT NULL
  AND JSON_CONTAINS_PATH(`capabilities`, 'one', '$."skill.delete"') = 0;
