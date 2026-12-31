-- Add ownership fields to message/notification channels.
-- Existing rows default to platform ownership (owner_type='platform', owner_user_id=NULL).

ALTER TABLE `message_channels`
  ADD COLUMN `owner_type` VARCHAR(16) NOT NULL DEFAULT 'platform',
  ADD COLUMN `owner_user_id` VARCHAR(191) NULL;

ALTER TABLE `notification_channels`
  ADD COLUMN `owner_type` VARCHAR(16) NOT NULL DEFAULT 'platform',
  ADD COLUMN `owner_user_id` VARCHAR(191) NULL;

CREATE INDEX `idx_message_channels_owner` ON `message_channels`(`workspace_id`, `owner_type`, `owner_user_id`);
CREATE INDEX `idx_message_channels_owner_user` ON `message_channels`(`owner_user_id`);

CREATE INDEX `idx_notification_channels_owner` ON `notification_channels`(`workspace_id`, `owner_type`, `owner_user_id`);
CREATE INDEX `idx_notification_channels_owner_user` ON `notification_channels`(`owner_user_id`);
