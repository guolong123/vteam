/**
 * MCP 凭证域错误码与常量。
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
} as const;
