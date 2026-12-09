-- 平台反馈域：Agent 对平台机制/平台工具/外部工具的问题反馈（fb_ 前缀主键）。
--
-- 背景：此前 Agent 遇到平台工具报错/机制卡点/外部工具故障没有任何专用上报
-- 通道（issue 任务绑定、memory 是经验沉淀、群聊消息无状态跟踪），反馈只能
-- 靠人肉转述。本表承载「平台级反馈池」：不归属任何工作区/团队/任务
-- （无 workspaceId 列、不登记租户模型注册表），管理员在 /system/feedback 审核。
--
-- 设计要点（详见 schema.prisma 域注释）：
-- - teamId/taskId/sessionId/instanceId 为软关联（不建 FK）：反馈上下文只是
--   溯源快照，建 FK 会让删任务/删会话的既有删除路径被反馈表连带卡死。
-- - dedupe_key = sha256(category|target|归一化 title)：同键活跃期（new/
--   triaged/accepted）重复上报返回既有行不新建；fixed/rejected/duplicate
--   之后再报视为新问题。
-- - id 由服务层 IdGeneratorService 生成（fb_ + 零填充序号），本表无自增列。
-- 迁移链只跑 MySQL（SQLite 测试库走 prisma db push，不写兼容逻辑）。

CREATE TABLE `feedbacks` (
  `id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `category` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `target` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `severity` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'minor',
  `title` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `content` text COLLATE utf8mb4_unicode_ci NOT NULL,
  `evidence` json DEFAULT NULL,
  `team_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `task_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `session_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_by` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `source_type` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'agent',
  `source_agent_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `source_instance_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `status` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'new',
  `duplicate_of` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `dedupe_key` varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `review_note` text COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `reviewed_by` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `reviewed_at` datetime(3) DEFAULT NULL,
  `deleted_at` datetime(3) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_feedback_status_time` (`status`, `created_at`),
  KEY `idx_feedback_category_time` (`category`, `created_at`),
  KEY `idx_feedback_dedupe` (`dedupe_key`, `status`),
  KEY `idx_feedback_task` (`task_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
