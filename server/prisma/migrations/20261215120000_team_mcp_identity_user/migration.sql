-- 团队级 MCP 固定身份（兜底用）。
--
-- 背景：群聊里同一个 MCP server 可能由多个用户触发；当没有 running 轮次
-- （后台唤醒 / 轮次已结束）时，代理需要一个人格化的固定身份，而不是猜。
-- 软引用 users.id：不建外键，用户删除后解析侧按“不存在”跳过。

ALTER TABLE `teams`
  ADD COLUMN `mcp_identity_user_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL;
