/**
 * 统一检索域常量（search 域 P0）。
 *
 * 检索投影 search_docs 汇总 memory / message / artifact / issue / task 的可检索原文；
 * 服务端确定性检索（不调用 LLM），Agent 侧通过 MCP `search` 工具按需调用。
 */
export const SEARCH_DOC_TYPES = [
  'memory',
  'message',
  'artifact',
  'issue',
  'task',
] as const;

export type SearchDocType = (typeof SEARCH_DOC_TYPES)[number];

export const SEARCH_DOC_TYPE_SET: ReadonlySet<string> = new Set(
  SEARCH_DOC_TYPES,
);

export const SEARCH_VISIBILITY = {
  /** 团队内可见（默认；按 teamId 过滤）。 */
  TEAM: 'team',
  /** 空间内可见（global 记忆等）。 */
  WORKSPACE: 'workspace',
  /** 岗位级可见（role 级记忆；按 teamId + roleId 过滤）。 */
  ROLE: 'role',
} as const;

export type SearchVisibility =
  (typeof SEARCH_VISIBILITY)[keyof typeof SEARCH_VISIBILITY];

export const SEARCH_ERRORS = {
  QUERY_REQUIRED: 'SEARCH_QUERY_REQUIRED',
  QUERY_INVALID: 'SEARCH_QUERY_INVALID',
  TYPE_INVALID: 'SEARCH_TYPE_INVALID',
  LIMIT_INVALID: 'SEARCH_LIMIT_INVALID',
  TEAM_FORBIDDEN: 'SEARCH_TEAM_FORBIDDEN',
  CALLER_FORBIDDEN: 'SEARCH_CALLER_FORBIDDEN',
} as const;

/** 默认/最大返回条数（按文档聚合后）。 */
export const SEARCH_DEFAULT_LIMIT = 8;
export const SEARCH_MAX_LIMIT = 20;

/** 投影正文分块参数：4000 字符/块，200 字符重叠（长文档按块索引，命中聚合回原文档）。 */
export const SEARCH_CHUNK_SIZE = 4000;
export const SEARCH_CHUNK_OVERLAP = 200;
export const SEARCH_MAX_CHUNKS = 20;

/** 候选池放大倍数（DB 召回候选 > 最终聚合条数，聚合去重后再截断）。 */
export const SEARCH_CANDIDATE_MULTIPLIER = 8;
export const SEARCH_MIN_CANDIDATE_POOL = 60;

/** 状态权重（投影行的状态字段，用于排序微调）。 */
export const SEARCH_STATUS_BOOST: Record<string, number> = {
  accepted: 1.15,
  verified: 1.15,
  resolved: 1.15,
  completed: 1.15,
  archived: 0.9,
  candidate: 0.8,
  deprecated: 0.5,
};

/** 搜索投影模型名（写事件监听 / 文档）。 */
export const SEARCH_SYNC_MODELS = [
  'Memory',
  'Message',
  'Artifact',
  'ArtifactVersion',
  'Issue',
  'Task',
] as const;
