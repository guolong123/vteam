-- 兼容两种前态（同一迁移名在 PR 迭代中从「模型级归属」调整为「Provider 级归属」）：
-- A) 全新库：models 上无 owner_type/owner_user_id/idx_models_owner；
-- B) 已应用过中间版：models 上有上述列/索引，需先清理再建 model_providers。
SET @has_owner_idx := (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'models' AND INDEX_NAME = 'idx_models_owner');
SET @has_owner_col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'models' AND COLUMN_NAME = 'owner_type');
SET @sql_drop_idx := IF(@has_owner_idx > 0, 'DROP INDEX `idx_models_owner` ON `models`', 'SELECT 1');
PREPARE stmt FROM @sql_drop_idx; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @sql_drop_cols := IF(@has_owner_col > 0, 'ALTER TABLE `models` DROP COLUMN `owner_type`, DROP COLUMN `owner_user_id`', 'SELECT 1');
PREPARE stmt FROM @sql_drop_cols; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- CreateTable
CREATE TABLE IF NOT EXISTS `model_providers` (
    `workspace_id` VARCHAR(191) NOT NULL DEFAULT 'ws_default',
    `provider_id` VARCHAR(191) NOT NULL,
    `owner_type` VARCHAR(16) NOT NULL DEFAULT 'platform',
    `owner_user_id` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `idx_model_providers_owner`(`owner_type`, `owner_user_id`),
    INDEX `idx_model_providers_workspace`(`workspace_id`),
    UNIQUE INDEX `uk_model_providers_workspace_provider`(`workspace_id`, `provider_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey（幂等：仅当约束不存在时添加）
SET @has_fk := (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'model_providers'
    AND CONSTRAINT_NAME = 'model_providers_workspace_id_fkey');
SET @sql_add_fk := IF(@has_fk = 0,
  'ALTER TABLE `model_providers` ADD CONSTRAINT `model_providers_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT',
  'SELECT 1');
PREPARE stmt FROM @sql_add_fk; EXECUTE stmt; DEALLOCATE PREPARE stmt;


-- 存量 Provider 回填为平台所有（按 workspace_id + provider_id 去重）
INSERT IGNORE INTO `model_providers` (`workspace_id`, `provider_id`, `owner_type`, `created_at`, `updated_at`)
SELECT DISTINCT `workspace_id`, `provider_id`, 'platform', NOW(3), NOW(3) FROM `models`;
