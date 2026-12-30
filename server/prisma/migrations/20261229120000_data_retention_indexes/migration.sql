-- CreateIndex
CREATE INDEX `idx_audit_logs_created_at` ON `audit_logs`(`created_at`);

-- CreateIndex
CREATE INDEX `idx_notification_deliveries_created_at` ON `notification_deliveries`(`created_at`);

-- CreateIndex
CREATE INDEX `idx_message_deliveries_created_at` ON `message_deliveries`(`created_at`);

-- CreateIndex
CREATE INDEX `idx_notifications_created_at` ON `notifications`(`created_at`);
