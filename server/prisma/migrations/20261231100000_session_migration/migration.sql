-- 会话迁移（T5）：session_migrations 审计表 + sessions.migration_locked_at 互斥锁。
-- 仅元数据，不存 transcript 正文。

ALTER TABLE `sessions`
  ADD COLUMN `migration_locked_at` DATETIME(3) NULL;

CREATE TABLE `session_migrations` (
  `workspace_id` VARCHAR(191) NOT NULL DEFAULT 'ws_default',
  `id` VARCHAR(191) NOT NULL,
  `session_id` VARCHAR(191) NOT NULL,
  `member_id` VARCHAR(191) NULL,
  `seat_id` VARCHAR(191) NULL,
  `team_id` VARCHAR(191) NULL,
  `channel_id` VARCHAR(191) NULL,
  `trigger` VARCHAR(24) NOT NULL,
  `status` VARCHAR(24) NOT NULL DEFAULT 'pending',
  `old_worker_id` VARCHAR(191) NOT NULL,
  `old_instance_ref` VARCHAR(191) NOT NULL,
  `new_worker_id` VARCHAR(191) NULL,
  `new_instance_ref` VARCHAR(191) NULL,
  `transcript_bytes` INT NULL,
  `message_count` INT NULL,
  `checksum` VARCHAR(64) NULL,
  `error` VARCHAR(1024) NULL,
  `created_by` VARCHAR(191) NULL,
  `started_at` DATETIME(3) NULL,
  `finished_at` DATETIME(3) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  INDEX `idx_session_migrations_session_time` (`session_id`, `created_at`),
  INDEX `idx_session_migrations_old_instance` (`old_instance_ref`),
  INDEX `idx_session_migrations_status` (`status`),
  INDEX `idx_session_migrations_workspace` (`workspace_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
