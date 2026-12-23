-- 统一检索投影（search 域）：
-- search_docs 汇总 memory / message / artifact / issue / task 的可检索原文与权限元数据，
-- 供 vteam_search MCP 工具与 REST /search 使用。FULLTEXT 中文检索用 MySQL 内置 ngram parser
-- （token size 默认 2；部署未显式配置也可用，配置 ngram_token_size 可调整）。
--
-- 表本身无业务外键（team_id / task_id / channel_id / role_id 为软关联，避免与业务域删除编排耦合）；
-- workspace_id 外键与其他租户表一致。原文表仍为唯一事实来源，本表可全量重建
-- （prisma/backfill-search-docs.ts）。

CREATE TABLE `search_docs` (
  `workspace_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'ws_default',
  `id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `doc_type` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `doc_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `version_key` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT '',
  `chunk_no` int NOT NULL DEFAULT 0,
  `title` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `body` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `tags` json DEFAULT NULL,
  `metadata` json DEFAULT NULL,
  `team_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `task_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `channel_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `visibility` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'team',
  `role_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `status` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `source_hash` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL,
  `deleted_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_search_docs_doc` (`workspace_id`,`doc_type`,`doc_id`,`version_key`,`chunk_no`),
  KEY `idx_search_docs_type_team` (`doc_type`,`team_id`),
  KEY `idx_search_docs_type_doc` (`doc_type`,`doc_id`),
  KEY `idx_search_docs_task` (`task_id`),
  KEY `idx_search_docs_channel` (`channel_id`),
  KEY `idx_search_docs_workspace_state` (`workspace_id`,`deleted_at`,`updated_at`),
  FULLTEXT KEY `ft_search_docs_title_body` (`title`,`body`) WITH PARSER ngram,
  CONSTRAINT `search_docs_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
