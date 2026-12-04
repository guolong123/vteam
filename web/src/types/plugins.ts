/** OpenCode 插件管理共享类型（对齐 GET /plugins 与插件写接口）。 */

export type PluginSourceType = "file" | "npm" | "git";

export type PluginWorkerStatus =
  | "pending"
  | "installing"
  | "active"
  | "failed"
  | "disabled"
  | "removing";

export type PluginOptions = Record<string, unknown>;

/** 单个 Worker 上的安装/启停状态。 */
export interface PluginWorkerState {
  /** 服务端同时返回插件 id；展示与轮询不需要，保留契约兼容。 */
  id?: string;
  workerId: string;
  workerName: string | null;
  workerStatus: string;
  status: PluginWorkerStatus;
  installedVersion?: string | null;
  latestVersion?: string | null;
  updateAvailable?: boolean | null;
  error?: string | null;
  lastSyncAt?: string | null;
}

/** 管理端插件视图；storageKey 不会由服务端返回。 */
export interface Plugin {
  id: string;
  workspaceId: string;
  name: string;
  description: string | null;
  sourceType: PluginSourceType;
  sourceSpec: string | null;
  options: PluginOptions | null;
  enabled: boolean;
  fileName: string | null;
  fileSize: number | null;
  fileChecksum: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  workerStates: PluginWorkerState[];
}

export interface PluginsResponse {
  items: Plugin[];
  total: number;
  page: number;
  pageSize: number;
}

export interface PluginListParams {
  page?: number;
  pageSize?: number;
  name?: string;
  sourceType?: PluginSourceType;
  enabled?: boolean;
}

export interface CreatePluginInput {
  name: string;
  description?: string;
  sourceType: PluginSourceType;
  /** npm/Git 来源必填；file 来源由 file 字段承载。 */
  sourceSpec?: string;
  options?: PluginOptions;
  enabled?: boolean;
  /** file 来源必填。 */
  file?: File;
}

export interface UpdatePluginPayload {
  name?: string;
  description?: string;
  /** file 来源不可修改，请使用替换文件接口。 */
  sourceSpec?: string;
  /** 后端要求 JSON 对象；清空配置时传 {}。 */
  options?: PluginOptions;
  enabled?: boolean;
}

export interface PluginDeleteResult {
  id: string;
  deleted: boolean;
}

export interface PluginCommandResult {
  id: string;
  command: "plugin-check" | "plugin-update";
  workers: number;
}
