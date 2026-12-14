-- 纪律固定提示：单条（discipline_prompt + discipline_every）→ 多条（discipline_rules JSON）。
--
-- 新列形状：`[{ "prompt": "...", "every": 3 }]`；every：0=关闭、1=每条、N≥2=每 N 条。
-- 存量值原样搬成单条数组，然后删除旧列（避免两套事实来源）。

ALTER TABLE `agent_roles` ADD COLUMN `discipline_rules` JSON NULL;

UPDATE `agent_roles`
SET `discipline_rules` = JSON_ARRAY(
  JSON_OBJECT(
    'prompt', TRIM(`discipline_prompt`),
    'every', `discipline_every`
  )
)
WHERE `discipline_prompt` IS NOT NULL
  AND TRIM(`discipline_prompt`) <> '';

ALTER TABLE `agent_roles`
  DROP COLUMN `discipline_prompt`,
  DROP COLUMN `discipline_every`;
