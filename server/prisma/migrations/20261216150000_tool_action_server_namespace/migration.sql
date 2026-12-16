-- MCP 工具 action 加 server 命名空间（非平台 MCP）。
--
-- 背景：不同 MCP server 常暴露同名工具（search / call / catalog / describe /
-- feedback …），而 tools 的唯一键是 (workspace_id, action)。seed 做空间归一化时
-- 会把不同 server 的同名行挤进同一空间，撞 uk_tools_workspace_action，导致 init
-- 反复失败。
--
-- 规则：
-- - 平台 vteam / vteam-api 保持裸 action（权限矩阵已按 vteam_<action> 固化）；
-- - 其它 MCP server：action = <sanitize(server.name)>_<原 action>，与引擎实际
--   暴露名 <server>_<tool> 对齐；
-- - 已经带该前缀的行幂等跳过。
--
-- 双库说明：迁移链只跑 MySQL；SQLite 测试库走 prisma db push。

UPDATE `tools` t
JOIN (
  SELECT t2.`id` AS tool_id,
         LOWER(REGEXP_REPLACE(s.`name`, '[^A-Za-z0-9_.-]', '-')) AS ns
  FROM `tools` t2
  JOIN `mcp_servers` s
    ON s.`id` = t2.`mcp_server` OR s.`name` = t2.`mcp_server`
  WHERE t2.`mcp_server` IS NOT NULL
    AND s.`name` NOT IN ('vteam', 'vteam-api')
) x ON x.tool_id = t.`id`
SET t.`action` = CONCAT(x.ns, '_', t.`action`)
WHERE LEFT(t.`action`, CHAR_LENGTH(x.ns) + 1) <> CONCAT(x.ns, '_');
