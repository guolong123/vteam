-- 平台通用审计日志（错误审计与后续用户操作共用；metadata 扩展结构化上下文）
CREATE TABLE `audit_logs` (
  `id` VARCHAR(191) NOT NULL,
  `workspace_id` VARCHAR(191) NOT NULL DEFAULT 'ws_default',
  `actor_type` VARCHAR(24) NOT NULL,
  `actor_id` VARCHAR(191) NOT NULL,
  `action` VARCHAR(128) NOT NULL,
  `category` VARCHAR(32) NOT NULL,
  `severity` VARCHAR(16) NOT NULL DEFAULT 'info',
  `target` VARCHAR(255) NOT NULL,
  `summary` VARCHAR(1024) NOT NULL,
  `metadata` JSON NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `idx_audit_logs_workspace_time` (`workspace_id`, `created_at`),
  INDEX `idx_audit_logs_category_time` (`category`, `created_at`),
  INDEX `idx_audit_logs_severity_time` (`severity`, `created_at`),
  INDEX `idx_audit_logs_action_time` (`action`, `created_at`),
  INDEX `idx_audit_logs_actor_time` (`actor_type`, `actor_id`, `created_at`),
  INDEX `idx_audit_logs_target` (`target`),
  CONSTRAINT `audit_logs_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
