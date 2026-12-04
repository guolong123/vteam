/** OpenCode 插件管理 API client。 */
import { api } from "@/lib/api";
import type {
  CreatePluginInput,
  Plugin,
  PluginCommandResult,
  PluginDeleteResult,
  PluginListParams,
  PluginsResponse,
  UpdatePluginPayload,
} from "@/src/types/plugins";

export const pluginQueryKeys = {
  all: ["plugins"] as const,
  list: (params: PluginListParams) =>
    [...pluginQueryKeys.all, "list", params] as const,
  detail: (id: string) => [...pluginQueryKeys.all, "detail", id] as const,
};

export async function listPlugins(
  params: PluginListParams = {},
): Promise<PluginsResponse> {
  return api.get<PluginsResponse>("/plugins", {
    query: {
      page: params.page,
      pageSize: params.pageSize,
      name: params.name,
      sourceType: params.sourceType,
      enabled: params.enabled,
    },
  });
}

export async function getPlugin(id: string): Promise<Plugin> {
  return api.get<Plugin>(`/plugins/${encodeURIComponent(id)}`);
}

/** file 来源自动使用 multipart，npm/Git 来源使用 JSON。 */
export async function createPlugin(input: CreatePluginInput): Promise<Plugin> {
  const name = input.name.trim();
  const description = input.description?.trim();

  if (input.sourceType === "file") {
    if (!input.file) throw new Error("请选择插件文件");
    const form = new FormData();
    form.append("name", name);
    if (description) form.append("description", description);
    form.append("sourceType", "file");
    form.append("enabled", String(input.enabled ?? true));
    if (input.options) form.append("options", JSON.stringify(input.options));
    form.append("file", input.file);
    return api.post<Plugin>("/plugins", form);
  }

  return api.post<Plugin>("/plugins", {
    name,
    ...(description ? { description } : {}),
    sourceType: input.sourceType,
    sourceSpec: input.sourceSpec?.trim(),
    ...(input.options ? { options: input.options } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
  });
}

export async function updatePlugin(
  id: string,
  payload: UpdatePluginPayload,
): Promise<Plugin> {
  return api.patch<Plugin>(`/plugins/${encodeURIComponent(id)}`, payload);
}

export async function replacePluginFile(
  id: string,
  file: File,
): Promise<Plugin> {
  const form = new FormData();
  form.append("file", file);
  return api.post<Plugin>(`/plugins/${encodeURIComponent(id)}/file`, form);
}

export async function deletePlugin(id: string): Promise<PluginDeleteResult> {
  return api.delete<PluginDeleteResult>(
    `/plugins/${encodeURIComponent(id)}`,
  );
}

export async function checkPluginUpdates(id: string): Promise<PluginCommandResult> {
  return api.post<PluginCommandResult>(
    `/plugins/${encodeURIComponent(id)}/check`,
    {},
  );
}

export async function updatePluginFromSource(
  id: string,
): Promise<PluginCommandResult> {
  return api.post<PluginCommandResult>(
    `/plugins/${encodeURIComponent(id)}/update`,
    {},
  );
}
