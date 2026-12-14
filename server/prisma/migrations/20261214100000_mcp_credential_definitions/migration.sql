-- MCP 凭证：从「一条记录 = 定义 + 值」拆成「定义」+「按主体存值」。
--
-- 背景：多人共用一个 MCP 服务时，凭证名全局唯一，无法让每个人用同名凭证的
-- 不同值。拆分后：
-- - mcp_credential_definitions：名称/说明（模板变量绑定它，id 保持 mc_）；
-- - mcp_credential_values：一条定义 × 一个主体（personal 用户 / workspace / platform）
--   的加密值，owner_id 非空（platform 用 ''，避免 MySQL 唯一键 NULL 重复）。
-- - 旧 mcp_credentials 的 id 原样成为 definition id，因此 mcp_servers.template_vars
--   里已有的 mc_… 引用无需改写。
-- - mcp_server_credential_bindings 不再需要（值按主体解析，不靠 server 绑定）。
--
-- 双库说明：迁移链只跑 MySQL；SQLite 测试库走 prisma db push。

-- ① 定义
CREATE TABLE `mcp_credential_definitions` (
  `workspace_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'ws_default',
  `id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `name` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `description` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_by` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_mcp_credential_definitions_name` (`name`),
  KEY `idx_mcp_credential_definitions_workspace` (`workspace_id`),
  CONSTRAINT `mcp_credential_definitions_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ② 值（按主体）
CREATE TABLE `mcp_credential_values` (
  `workspace_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'ws_default',
  `id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `definition_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `scope` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `owner_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT '',
  `credential_ref` text COLLATE utf8mb4_unicode_ci NOT NULL,
  `fingerprint` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `expires_at` datetime(3) DEFAULT NULL,
  `enabled` tinyint(1) NOT NULL DEFAULT 1,
  `created_by` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_mcp_credential_values_subject` (`definition_id`, `scope`, `owner_id`),
  KEY `idx_mcp_credential_values_scope` (`workspace_id`, `scope`),
  CONSTRAINT `mcp_credential_values_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `mcp_credential_values_definition_id_fkey` FOREIGN KEY (`definition_id`) REFERENCES `mcp_credential_definitions` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ③ 旧数据搬迁：id 保持，template_vars 的 mc_… 引用继续有效
INSERT INTO `mcp_credential_definitions`
  (`workspace_id`, `id`, `name`, `description`, `created_by`, `created_at`, `updated_at`)
SELECT `workspace_id`, `id`, `name`, `description`, `created_by`, `created_at`, `updated_at`
FROM `mcp_credentials`;

INSERT INTO `mcp_credential_values`
  (`workspace_id`, `id`, `definition_id`, `scope`, `owner_id`, `credential_ref`,
   `fingerprint`, `expires_at`, `enabled`, `created_by`, `created_at`, `updated_at`)
SELECT `workspace_id`, CONCAT('mcv_', SUBSTRING(`id`, 4)), `id`, `scope`,
       COALESCE(`owner_id`, ''), `credential_ref`, `fingerprint`, `expires_at`,
       `enabled`, `created_by`, `created_at`, `updated_at`
FROM `mcp_credentials`;

-- ④ 旧绑定表与旧凭证表下线
DROP TABLE `mcp_server_credential_bindings`;
DROP TABLE `mcp_credentials`;
