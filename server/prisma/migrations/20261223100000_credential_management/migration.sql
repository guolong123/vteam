-- 通用凭证管理（在原 MCP 凭证基础上扩展）：
-- 1) mcp_credential_definitions 增加 type / attributes / view_policy（存量行自动视为 mcp + main_agent）；
-- 2) 新增两个能力点 credential.view / credential.manage（defaultDeny=true），按出厂矩阵回填所有岗位行：
--    仅 product（主 Agent 默认岗位）与 project_manager（全量授权）为 true，其余内置岗 / 外部岗 / 其余行为 false；
-- 3) execution_policies 的 tools 三态矩阵为 product / project_manager 补两个新工具键（guard allowlist 展示来源）。

ALTER TABLE `mcp_credential_definitions`
  ADD COLUMN `type` VARCHAR(32) NOT NULL DEFAULT 'mcp',
  ADD COLUMN `attributes` JSON NULL,
  ADD COLUMN `view_policy` VARCHAR(32) NOT NULL DEFAULT 'main_agent';

-- ── 能力点回填：credential.view ─────────────────────────────────────────────
UPDATE `agent_roles`
SET `capabilities` = JSON_SET(`capabilities`, '$."credential.view"', true)
WHERE `key` IN ('product', 'project_manager')
  AND `capabilities` IS NOT NULL
  AND JSON_CONTAINS_PATH(`capabilities`, 'one', '$."credential.view"') = 0;

UPDATE `agent_roles`
SET `capabilities` = JSON_SET(`capabilities`, '$."credential.view"', false)
WHERE `key` IN ('architect', 'developer', 'tester', 'plan', 'librarian')
  AND `capabilities` IS NOT NULL
  AND JSON_CONTAINS_PATH(`capabilities`, 'one', '$."credential.view"') = 0;

UPDATE `agent_roles`
SET `capabilities` = JSON_SET(`capabilities`, '$."credential.view"', false)
WHERE `key` IN ('sisyphus', 'prometheus', 'atlas')
  AND `capabilities` IS NOT NULL
  AND JSON_CONTAINS_PATH(`capabilities`, 'one', '$."credential.view"') = 0;

UPDATE `agent_roles`
SET `capabilities` = JSON_SET(`capabilities`, '$."credential.view"', false)
WHERE `key` NOT IN (
      'product', 'project_manager', 'architect', 'developer', 'tester',
      'plan', 'librarian', 'sisyphus', 'prometheus', 'atlas'
    )
  AND `capabilities` IS NOT NULL
  AND JSON_CONTAINS_PATH(`capabilities`, 'one', '$."credential.view"') = 0;

-- ── 能力点回填：credential.manage ───────────────────────────────────────────
UPDATE `agent_roles`
SET `capabilities` = JSON_SET(`capabilities`, '$."credential.manage"', true)
WHERE `key` IN ('product', 'project_manager')
  AND `capabilities` IS NOT NULL
  AND JSON_CONTAINS_PATH(`capabilities`, 'one', '$."credential.manage"') = 0;

UPDATE `agent_roles`
SET `capabilities` = JSON_SET(`capabilities`, '$."credential.manage"', false)
WHERE `key` IN ('architect', 'developer', 'tester', 'plan', 'librarian')
  AND `capabilities` IS NOT NULL
  AND JSON_CONTAINS_PATH(`capabilities`, 'one', '$."credential.manage"') = 0;

UPDATE `agent_roles`
SET `capabilities` = JSON_SET(`capabilities`, '$."credential.manage"', false)
WHERE `key` IN ('sisyphus', 'prometheus', 'atlas')
  AND `capabilities` IS NOT NULL
  AND JSON_CONTAINS_PATH(`capabilities`, 'one', '$."credential.manage"') = 0;

UPDATE `agent_roles`
SET `capabilities` = JSON_SET(`capabilities`, '$."credential.manage"', false)
WHERE `key` NOT IN (
      'product', 'project_manager', 'architect', 'developer', 'tester',
      'plan', 'librarian', 'sisyphus', 'prometheus', 'atlas'
    )
  AND `capabilities` IS NOT NULL
  AND JSON_CONTAINS_PATH(`capabilities`, 'one', '$."credential.manage"') = 0;

-- ── execution_policies.config.tools：product / project_manager 补新工具键 ──
-- 仅当已有 tools 矩阵（含已知工具键）时写入，避免把只有新键的对象顶掉整份 allowlist。
UPDATE `execution_policies`
SET `config` = JSON_SET(`config`, '$."tools"."vteam_credential"', 'allow')
WHERE `id` IN ('ep_product', 'ep_project_manager')
  AND `type` = 'template'
  AND JSON_CONTAINS_PATH(`config`, 'one', '$."tools"."vteam_skill"') = 1
  AND JSON_CONTAINS_PATH(`config`, 'one', '$."tools"."vteam_credential"') = 0;

UPDATE `execution_policies`
SET `config` = JSON_SET(`config`, '$."tools"."vteam_credential_manage"', 'allow')
WHERE `id` IN ('ep_product', 'ep_project_manager')
  AND `type` = 'template'
  AND JSON_CONTAINS_PATH(`config`, 'one', '$."tools"."vteam_skill"') = 1
  AND JSON_CONTAINS_PATH(`config`, 'one', '$."tools"."vteam_credential_manage"') = 0;
