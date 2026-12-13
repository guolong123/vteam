-- MCP 凭证代理：凭证库 + server↔凭证绑定 + server 所有者/代理开关。
--
-- 背景：一个 worker 只有一个 opencode serve，多个用户会话共用一条 MCP 连接，
-- 连接 header 无法按用户变化。代理把凭证注入点移到 server 侧：worker 只拿代理
-- URL + worker token，代理按每次 tools/call 的 _meta sessionID 选择上游凭证。
--
-- 设计要点（详见 docs/agent-platform/39-MCP凭证代理设计方案.md）：
-- - mcp_credentials.name 全局唯一；scope = personal | workspace | platform；
--   platform 行位于 ws_system，借 platform 租户模型对全部空间可读。
-- - mcp_servers.owner_type 只控制管理权限，不等于工具面隔离。
-- - 绑定表是子表，靠父实体约束空间，不登记租户模型。
-- 双库说明：迁移链只跑 MySQL；SQLite 测试库走 prisma db push。

-- ① MCP server：所有者 + 代理开关 + 凭证 header 形态。
ALTER TABLE `mcp_servers`
  ADD COLUMN `owner_type` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'workspace',
  ADD COLUMN `owner_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  ADD COLUMN `proxy_enabled` tinyint(1) NOT NULL DEFAULT 0,
  ADD COLUMN `template_vars` json DEFAULT NULL;

-- ② 凭证库（密文只落 credential_ref；fingerprint 用于脱敏展示）。
CREATE TABLE `mcp_credentials` (
  `workspace_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'ws_default',
  `id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `name` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `scope` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `owner_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `description` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `credential_ref` text COLLATE utf8mb4_unicode_ci NOT NULL,
  `fingerprint` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `expires_at` datetime(3) DEFAULT NULL,
  `enabled` tinyint(1) NOT NULL DEFAULT 1,
  `created_by` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_mcp_credentials_name` (`name`),
  KEY `idx_mcp_credentials_scope` (`workspace_id`, `scope`),
  KEY `idx_mcp_credentials_owner` (`owner_id`),
  CONSTRAINT `mcp_credentials_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ③ server ↔ 凭证绑定（按调用者选择；删除 server 级联清绑定）。
CREATE TABLE `mcp_server_credential_bindings` (
  `id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `mcp_server_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `credential_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_mcp_binding_server_credential` (`mcp_server_id`, `credential_id`),
  KEY `idx_mcp_binding_credential` (`credential_id`),
  CONSTRAINT `mcp_server_credential_bindings_mcp_server_id_fkey` FOREIGN KEY (`mcp_server_id`) REFERENCES `mcp_servers` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT `mcp_server_credential_bindings_credential_id_fkey` FOREIGN KEY (`credential_id`) REFERENCES `mcp_credentials` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
