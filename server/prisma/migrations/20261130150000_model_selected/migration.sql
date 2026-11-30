-- 模型人工选中标记（2026-11-30）。
--
-- 需求：模型目录里只有「选中的」模型才在团队设置、agent 设置等模型下拉中展示，
-- 支持全选/全关。该语义与既有 enabled（可用性：免费或已配凭据，由 models-sync/
-- setCredential 等系统路径维护）解耦——若复用 enabled，凭据同步会覆盖人工选择。
--
-- 默认 true：存量部署与全新库保持当前行为（全部模型可见），管理员可按需关掉；
-- 关掉的模型不会被自动同步重新打开。

ALTER TABLE `models` ADD COLUMN `selected` BOOLEAN NOT NULL DEFAULT true;
