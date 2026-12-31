-- 会话迁移（T8）：记录执行节点变更提示是否已下发给 agent（一次性提示）。

ALTER TABLE `session_migrations`
  ADD COLUMN `notified_at` DATETIME(3) NULL;
