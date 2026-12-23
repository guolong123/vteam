/**
 * 通用凭证 API 封装（顶层「凭证」Tab）。
 *
 * 模型：定义（名称/类型/说明/属性/查看权限）+ 按主体存值（personal / workspace / platform）。
 * - GET/POST/PATCH/DELETE /credentials（可按 type=mcp|generic 过滤）
 * - GET/PUT/DELETE /credentials/:id/values
 *
 * 列表/详情只返回 fingerprint，明文只在设置值的请求体里出现。
 * `/mcp-credentials` 旧端点保留兼容（默认仅 mcp 类型），mcpCredentialsApi 作为兼容别名。
 */
import { api } from "@/lib/api";

export type McpCredentialScope = "personal" | "workspace" | "platform";
export type CredentialType = "mcp" | "generic";
export type CredentialViewPolicy = "main_agent" | "owner" | "admins" | "members";

export interface McpCredentialDto {
  id: string;
  name: string;
  type: CredentialType | string;
  description: string | null;
  attributes: Record<string, unknown> | null;
  viewPolicy: CredentialViewPolicy | string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  valueSummary: {
    personal: number;
    workspace: number;
    platform: number;
    hasMine: boolean;
  };
}

export interface McpCredentialValueDto {
  id: string;
  definitionId: string;
  scope: McpCredentialScope | string;
  ownerId: string;
  fingerprint: string;
  expiresAt: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  mine: boolean;
}

export interface CreateMcpCredentialPayload {
  name: string;
  type?: CredentialType;
  description?: string;
  attributes?: Record<string, unknown>;
  viewPolicy?: CredentialViewPolicy;
}

export interface UpdateMcpCredentialPayload {
  name?: string;
  description?: string | null;
  attributes?: Record<string, unknown> | null;
  viewPolicy?: CredentialViewPolicy;
}

export interface SetMcpCredentialValuePayload {
  scope: McpCredentialScope;
  value: string;
  expiresAt?: string;
  enabled?: boolean;
}

export const credentialsApi = {
  list(type?: CredentialType): Promise<McpCredentialDto[]> {
    return api.get<McpCredentialDto[]>(
      type ? `/credentials?type=${encodeURIComponent(type)}` : "/credentials",
    );
  },
  create(payload: CreateMcpCredentialPayload): Promise<McpCredentialDto> {
    return api.post<McpCredentialDto>("/credentials", payload);
  },
  update(
    id: string,
    payload: UpdateMcpCredentialPayload,
  ): Promise<McpCredentialDto> {
    return api.patch<McpCredentialDto>(`/credentials/${id}`, payload);
  },
  remove(id: string): Promise<{ deleted: true }> {
    return api.delete<{ deleted: true }>(`/credentials/${id}`);
  },
  listValues(
    id: string,
  ): Promise<{ items: McpCredentialValueDto[]; hiddenPersonal: number }> {
    return api.get<{
      items: McpCredentialValueDto[];
      hiddenPersonal: number;
    }>(`/credentials/${id}/values`);
  },
  setValue(
    id: string,
    payload: SetMcpCredentialValuePayload,
  ): Promise<McpCredentialValueDto> {
    return api.put<McpCredentialValueDto>(
      `/credentials/${id}/values`,
      payload,
    );
  },
  removeValue(id: string, valueId: string): Promise<{ deleted: true }> {
    return api.delete<{ deleted: true }>(
      `/credentials/${id}/values/${valueId}`,
    );
  },
};

/** 兼容别名：沿用旧导出名，底层走通用 /credentials。 */
export const mcpCredentialsApi = credentialsApi;
