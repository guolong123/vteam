/**
 * MCP 凭证 API 封装。
 *
 * 模型：定义（名称/说明）+ 按主体存值（personal / workspace / platform）。
 * - GET/POST/PATCH/DELETE /mcp-credentials
 * - GET/PUT/DELETE /mcp-credentials/:id/values
 *
 * 列表/详情只返回 fingerprint，明文只在设置值的请求体里出现。
 */
import { api } from "@/lib/api";

export type McpCredentialScope = "personal" | "workspace" | "platform";

export interface McpCredentialDto {
  id: string;
  name: string;
  description: string | null;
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
  description?: string;
}

export interface UpdateMcpCredentialPayload {
  name?: string;
  description?: string | null;
}

export interface SetMcpCredentialValuePayload {
  scope: McpCredentialScope;
  value: string;
  expiresAt?: string;
  enabled?: boolean;
}

export const mcpCredentialsApi = {
  list(): Promise<McpCredentialDto[]> {
    return api.get<McpCredentialDto[]>("/mcp-credentials");
  },
  create(payload: CreateMcpCredentialPayload): Promise<McpCredentialDto> {
    return api.post<McpCredentialDto>("/mcp-credentials", payload);
  },
  update(
    id: string,
    payload: UpdateMcpCredentialPayload,
  ): Promise<McpCredentialDto> {
    return api.patch<McpCredentialDto>(`/mcp-credentials/${id}`, payload);
  },
  remove(id: string): Promise<{ deleted: true }> {
    return api.delete<{ deleted: true }>(`/mcp-credentials/${id}`);
  },
  listValues(
    id: string,
  ): Promise<{ items: McpCredentialValueDto[]; hiddenPersonal: number }> {
    return api.get<{
      items: McpCredentialValueDto[];
      hiddenPersonal: number;
    }>(`/mcp-credentials/${id}/values`);
  },
  setValue(
    id: string,
    payload: SetMcpCredentialValuePayload,
  ): Promise<McpCredentialValueDto> {
    return api.put<McpCredentialValueDto>(
      `/mcp-credentials/${id}/values`,
      payload,
    );
  },
  removeValue(id: string, valueId: string): Promise<{ deleted: true }> {
    return api.delete<{ deleted: true }>(
      `/mcp-credentials/${id}/values/${valueId}`,
    );
  },
};
