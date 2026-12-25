-- AlterTable
ALTER TABLE `teams` ADD COLUMN `idle_notified_since` DATETIME(3) NULL,
    ADD COLUMN `idle_since` DATETIME(3) NULL,
    ADD COLUMN `running_since` DATETIME(3) NULL;

-- CreateTable
CREATE TABLE `notifications` (
    `workspace_id` VARCHAR(191) NOT NULL DEFAULT 'ws_default',
    `id` VARCHAR(191) NOT NULL,
    `user_id` VARCHAR(191) NOT NULL,
    `type` VARCHAR(32) NOT NULL,
    `title` VARCHAR(191) NOT NULL,
    `body` TEXT NULL,
    `team_id` VARCHAR(191) NULL,
    `channel_id` VARCHAR(191) NULL,
    `message_id` VARCHAR(191) NULL,
    `dedup_key` VARCHAR(191) NOT NULL,
    `read_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `notifications_dedup_key_key`(`dedup_key`),
    INDEX `idx_notifications_user_unread`(`user_id`, `read_at`, `created_at`),
    INDEX `idx_notifications_workspace`(`workspace_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `user_notification_channels` (
    `workspace_id` VARCHAR(191) NOT NULL DEFAULT 'ws_default',
    `user_id` VARCHAR(191) NOT NULL,
    `notification_channel_id` VARCHAR(191) NOT NULL,
    `mention_enabled` BOOLEAN NOT NULL DEFAULT true,
    `group_stopped_enabled` BOOLEAN NOT NULL DEFAULT true,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `idx_user_notification_channels_workspace`(`workspace_id`),
    UNIQUE INDEX `uk_user_notification_channel`(`user_id`, `notification_channel_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `user_notification_settings` (
    `workspace_id` VARCHAR(191) NOT NULL DEFAULT 'ws_default',
    `user_id` VARCHAR(191) NOT NULL,
    `mention_me` BOOLEAN NOT NULL DEFAULT true,
    `mention_all` BOOLEAN NOT NULL DEFAULT true,
    `group_stopped` BOOLEAN NOT NULL DEFAULT true,
    `quiet_enabled` BOOLEAN NOT NULL DEFAULT false,
    `quiet_from` VARCHAR(8) NOT NULL DEFAULT '22:00',
    `quiet_to` VARCHAR(8) NOT NULL DEFAULT '08:00',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `user_notification_settings_user_id_key`(`user_id`),
    INDEX `idx_user_notification_settings_workspace`(`workspace_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

