-- 会话后台 shell 任务列表（运行中项；供成员/会话状态展示「后台任务运行中」）。
ALTER TABLE `sessions` ADD COLUMN `background_tasks` JSON NULL;
