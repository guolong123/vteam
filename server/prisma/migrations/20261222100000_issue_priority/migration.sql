-- Issue 新增优先级字段（high / medium / low，默认 medium）
ALTER TABLE `issues` ADD COLUMN `priority` VARCHAR(16) NOT NULL DEFAULT 'medium' AFTER `status`;
CREATE INDEX `idx_issues_task_priority` ON `issues`(`task_id`, `priority`);
