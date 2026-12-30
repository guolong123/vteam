-- CreateTable
CREATE TABLE `platform_events` (
    `id` VARCHAR(191) NOT NULL,
    `workspace_id` VARCHAR(191) NOT NULL DEFAULT 'ws_default',
    `team_id` VARCHAR(191) NULL,
    `task_id` VARCHAR(191) NULL,
    `type` VARCHAR(64) NOT NULL,
    `source` VARCHAR(64) NOT NULL,
    `payload` JSON NOT NULL,
    `dedup_key` VARCHAR(191) NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'recorded',
    `occurred_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `idx_platform_events_workspace_created`(`workspace_id`, `created_at`),
    INDEX `idx_platform_events_type_created`(`type`, `created_at`),
    INDEX `idx_platform_events_task_created`(`task_id`, `created_at`),
    INDEX `idx_platform_events_dedup_key`(`dedup_key`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `event_deliveries` (
    `id` VARCHAR(191) NOT NULL,
    `event_id` VARCHAR(191) NOT NULL,
    `channel_id` VARCHAR(191) NOT NULL,
    `attempt` INTEGER NOT NULL DEFAULT 0,
    `status` VARCHAR(16) NOT NULL,
    `next_retry_at` DATETIME(3) NULL,
    `last_error` VARCHAR(1024) NULL,
    `response_code` INTEGER NULL,
    `replayed_from_id` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `idx_event_deliveries_status_next_retry`(`status`, `next_retry_at`),
    INDEX `idx_event_deliveries_event_created`(`event_id`, `created_at`),
    INDEX `idx_event_deliveries_channel_created`(`channel_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `platform_events` ADD CONSTRAINT `platform_events_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `event_deliveries` ADD CONSTRAINT `event_deliveries_event_id_fkey` FOREIGN KEY (`event_id`) REFERENCES `platform_events`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `event_deliveries` ADD CONSTRAINT `event_deliveries_channel_id_fkey` FOREIGN KEY (`channel_id`) REFERENCES `notification_channels`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
