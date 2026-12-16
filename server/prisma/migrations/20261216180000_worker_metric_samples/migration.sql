-- Worker 资源指标快照（可扩展指标一期）：一次心跳一行，通用 JSON 指标袋。
CREATE TABLE `worker_metric_samples` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `workspace_id` VARCHAR(191) NOT NULL DEFAULT 'ws_default',
  `worker_id` VARCHAR(191) NOT NULL,
  `captured_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `scope` VARCHAR(16) NOT NULL,
  `metrics` JSON NOT NULL,
  PRIMARY KEY (`id`),
  INDEX `idx_worker_metric_samples_worker_time` (`worker_id`, `captured_at`),
  INDEX `idx_worker_metric_samples_workspace_time` (`workspace_id`, `captured_at`),
  INDEX `idx_worker_metric_samples_captured` (`captured_at`),
  CONSTRAINT `worker_metric_samples_worker_id_fkey` FOREIGN KEY (`worker_id`) REFERENCES `workers` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `worker_metric_samples_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
