/**
 * 凭证域错误码与常量（通用凭证 = MCP 凭证 + 普通凭证）。
 */

/** 凭证定义 id 前缀（模板变量引用它）。 */
export const MCP_CREDENTIAL_ID_PREFIX = 'mc';

/** 凭证值 id 前缀（定义 × 主体）。 */
export const MCP_CREDENTIAL_VALUE_ID_PREFIX = 'mcv';

/** 凭证值 scope。 */
export const MCP_CREDENTIAL_SCOPES = [
  'personal',
  'workspace',
  'platform',
] as const;
export type McpCredentialScope = (typeof MCP_CREDENTIAL_SCOPES)[number];

/** 凭证类型：mcp（MCP 凭证，可绑定 templateVars）/ generic（普通凭证）。 */
export const CREDENTIAL_TYPES = ['mcp', 'generic'] as const;
export type CredentialType = (typeof CREDENTIAL_TYPES)[number];

/** 凭证查看权限策略（reveal 明文时的授权规则）。 */
export const CREDENTIAL_VIEW_POLICIES = [
  'main_agent',
  'owner',
  'admins',
  'members',
] as const;
export type CredentialViewPolicy = (typeof CREDENTIAL_VIEW_POLICIES)[number];

/** 凭证扩展属性（attributes JSON）最大字节数。 */
export const CREDENTIAL_ATTRIBUTES_MAX_BYTES = 4096;

/** MCP server 所有者类型。 */
export const MCP_SERVER_OWNER_TYPES = [
  'user',
  'workspace',
  'platform',
] as const;
export type McpServerOwnerType = (typeof MCP_SERVER_OWNER_TYPES)[number];

export const MCP_CREDENTIAL_ERRORS = {
  DEFINITION_NOT_FOUND: 'MCP_CREDENTIAL_NOT_FOUND',
  DEFINITION_NAME_EXISTS: 'MCP_CREDENTIAL_NAME_EXISTS',
  DEFINITION_FORBIDDEN: 'MCP_CREDENTIAL_FORBIDDEN',
  DEFINITION_IN_USE: 'MCP_CREDENTIAL_IN_USE',
  VALUE_NOT_FOUND: 'MCP_CREDENTIAL_VALUE_NOT_FOUND',
  VALUE_FORBIDDEN: 'MCP_CREDENTIAL_VALUE_FORBIDDEN',
  PERSONAL_CREDENTIAL_MISSING: 'MCP_PROXY_PERSONAL_CREDENTIAL_MISSING',
  /** 未通过凭证查看权限（reveal 被拒）。 */
  VIEW_FORBIDDEN: 'CREDENTIAL_VIEW_FORBIDDEN',
  /** 未通过凭证管理权限（Agent create/update/delete 被拒）。 */
  MANAGE_FORBIDDEN: 'CREDENTIAL_MANAGE_FORBIDDEN',
  /** 凭证类型非法。 */
  TYPE_INVALID: 'CREDENTIAL_TYPE_INVALID',
  /** 凭证属性非法（非对象 / 超过大小限制）。 */
  ATTRIBUTES_INVALID: 'CREDENTIAL_ATTRIBUTES_INVALID',
  /** 普通凭证不可用于 MCP server 模板变量。 */
  TEMPLATE_VARS_TYPE_INVALID: 'CREDENTIAL_TEMPLATE_VARS_TYPE_INVALID',
} as const;
