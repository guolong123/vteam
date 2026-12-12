/**
 * 历史外部岗位夹具（2026-12 下线前）。
 *
 * Sisyphus / Prometheus / Atlas 三个「外部引擎岗位」已从产品中移除；
 * 但历史迁移 SQL 不可变，相关契约 spec 仍需按当时的工具清单/能力矩阵校验 SQL 形状。
 * 本文件是**只读历史快照**，不参与任何生产逻辑。
 */
import { buildCapabilityMatrixFromTools } from '../common/constants/platform-capability.constants';

/** 当时外部岗位允许的 `vteam_*` 工具全集。 */
export const EXTERNAL_AGENT_ROLE_TOOL_ALLOWLIST: readonly string[] = [
  'vteam_group_post',
  'vteam_chat_history',
  'vteam_doclib',
  'vteam_submit_artifact',
  'vteam_notify_agent',
  'vteam_task_context',
  'vteam_team_view',
  'vteam_secret_command',
];

/** 当时不纳入外部管控的能力点（2026-09-30 起为空）。 */
export const EXTERNAL_AGENT_UNMANAGED_CAPABILITY_KEYS: readonly string[] = [];

/** 当时的最小能力矩阵（由 allowlist 经目录映射）。 */
export const EXTERNAL_AGENT_ROLE_CAPABILITIES: Record<string, boolean> =
  buildCapabilityMatrixFromTools(
    Object.fromEntries(
      EXTERNAL_AGENT_ROLE_TOOL_ALLOWLIST.map((tool) => [tool, 'allow']),
    ),
  );

/** 当时的外部岗位 key 清单。 */
export const EXTERNAL_AGENT_ROLE_KEYS: readonly string[] = [
  'sisyphus',
  'prometheus',
  'atlas',
];

/** 当时的外部岗位行（仅承载 spec 断言用到的字段）。 */
export const EXTERNAL_AGENT_ROLES = [
  {
    id: 'ar_sisyphus',
    key: 'sisyphus',
    name: 'Sisyphus',
    defaultAgentId: 'a_developer',
    sortOrder: 8,
    rolePrompt: '# 角色：Sisyphus——平台执行者',
  },
  {
    id: 'ar_prometheus',
    key: 'prometheus',
    name: 'Prometheus',
    defaultAgentId: 'a_developer',
    sortOrder: 9,
    rolePrompt: '# 角色：Prometheus——平台规划者',
  },
  {
    id: 'ar_atlas',
    key: 'atlas',
    name: 'Atlas',
    defaultAgentId: 'a_developer',
    sortOrder: 10,
    rolePrompt: '# 角色：Atlas——平台计划执行者',
  },
] as const;
