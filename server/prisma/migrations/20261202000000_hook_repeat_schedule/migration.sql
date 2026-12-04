-- 周期唤醒 hook（每日 / 每周 / 每 N 小时定时唤醒同一个 Agent 席位）
--
-- 纯 expand 迁移：两列均可空，存量行 NULL（= 一次性 hook，行为逐字节不变）。
-- 迁移链只跑 MySQL（SQLite 测试库走 prisma db push）。

ALTER TABLE `hooks`
  ADD COLUMN `repeat_interval_ms` int DEFAULT NULL,
  ADD COLUMN `repeat_max_fires` int DEFAULT NULL;
