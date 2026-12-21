-- 外部用户待应答账本（问题 2：企微多人并发时漏答某个用户）
--
-- 与 message_receipts 是两本账：
-- - message_receipts 记 Agent↔Agent 的派发债（from=派发者、to=执行者），驱动 fan-out drain；
-- - external_questions 记「外部用户问了、应答者还没回」的债（to=被派发的席位），
--   驱动逐条作答清单注入与到期催办。
--
-- 一行 = 一条外部入站消息 × 一个被派发的目标席位；同一消息 fan-out 给多人则多行。
-- 销账只有两种依据：回复正文精确引用该消息 id（quoted），或显式标注该发送者（named）。
-- 到期未销 → 催办（每行最多 N 次，每次顺延一个超时窗口）→ expired。
--
-- 不建业务外键（与 message_receipts / model_usages 同惯例）：id 列均为逻辑关联，
-- 本表是协作审计事实，不参与任何域的删除编排。workspace_id 外键与其他租户表一致。

CREATE TABLE `external_questions` (
  `workspace_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'ws_default',
  `id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `team_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `channel_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `message_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `to_instance_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `sender_key` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `sender_name` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `external_user_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `external_chat_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `body_preview` text CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
  `settled_reason` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `answered_message_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `nudge_count` int NOT NULL DEFAULT 0,
  `last_nudged_at` datetime(3) DEFAULT NULL,
  `expires_at` datetime(3) NOT NULL,
  `dedup_key` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `settled_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `external_questions_dedup_key_key` (`dedup_key`),
  KEY `idx_external_questions_team_to_status` (`team_id`, `to_instance_id`, `status`),
  KEY `idx_external_questions_channel_status` (`channel_id`, `status`),
  KEY `idx_external_questions_message` (`message_id`),
  KEY `idx_external_questions_status_expires` (`status`, `expires_at`),
  KEY `idx_external_questions_workspace` (`workspace_id`),
  CONSTRAINT `external_questions_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
