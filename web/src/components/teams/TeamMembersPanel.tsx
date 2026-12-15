"use client";

/**
 * 团队成员面板（共享）：任务详情页 / 团队会话页复用。
 * 成员列表 + 状态 + model chip + 更多菜单（启用禁用/重置会话/设模型）+ 添加实例。
 * onSelectMember 提供时成员行可点击（团队会话私聊入口），缺省纯展示。
 */
import React, { useEffect, useMemo, useState, type CSSProperties } from "react";

/**
 * opencode 原生 agent 项（对齐后端 GET /agents/opencode → WorkerAgentInfo）。
 * vteam 只做同步/展示/切换；prompt/permission 语义全由 opencode 侧定义并在内核强制执行。
 */
export interface OpencodeAgentItem {
  name: string;
  description?: string;
  /** primary=可作为会话主 agent；subagent=仅由主 agent 派生（不可直接选）；all=皆可。 */
  mode: "primary" | "subagent" | "all";
  /** false = 自定义 agent（非 opencode 内置）。 */
  native?: boolean;
  /** 隐藏系统 agent（compaction/summary/title），不在选择器展示。 */
  hidden?: boolean;
}

/**
 * 用户可选的 opencode agent 判定（展示层统一规则）。
 * subagent 用户不可控（只能由主 agent 派生），hidden 为系统内部——两者都不展示。
 * 岗位选人只按平台 Agent 判定（外部引擎 agent 绑定已随该功能下线移除）。
 */
export function isSelectableOpencodeAgent(a: OpencodeAgentItem): boolean {
  return !a.hidden && a.mode !== "subagent";
}
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { AgentAvatar } from "@/src/components/ui";
import { agentRolesApi, type AgentRoleDto } from "@/src/api/agent-roles";
import {
  type RoleKey,
  ROLE_KEYS,
  neutral,
  roles,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/** 自定义 agent 中性主题（teal）。 */
const CUSTOM_THEME = { color: "var(--color-primary)", bg: "#F0FDFA", border: "#99F6E4", label: "自定义" };

/** 角色选择项。 */
export interface AgentOption {
  id: string;
  role: RoleKey;
}

/** GET /agents 响应条目。 */
export interface AgentItem {
  id: string;
  name: string;
  role: string;
  type: string;
  prompt: string | null;
}

/** 自定义/clone agent（type !== template）→ 添加实例可选。 */
export function customAgentsOf(items: AgentItem[]): AgentItem[] {
  return items.filter((a) => a.type !== "template");
}

/** GET /agents 结果 → 角色选择项。 */
export function roleOptionsOf(items: AgentItem[]): AgentOption[] {
  const byRole = new Map<RoleKey, AgentItem>();
  for (const a of items) {
    const role = a.role && (ROLE_KEYS as readonly string[]).includes(a.role)
      ? (a.role as RoleKey)
      : toRole(a.id);
    if (role && !byRole.has(role)) byRole.set(role, a);
  }
  return ROLE_KEYS.flatMap((role) => {
    const item = byRole.get(role);
    return item ? [{ id: item.id, role }] : [];
  });
}

/** agent id / role 字符串 → RoleKey。 */
export function toRole(agentId: string): RoleKey | null {
  const rest = agentId.startsWith("a_") ? agentId.slice(2) : agentId;
  if ((ROLE_KEYS as readonly string[]).includes(rest)) return rest as RoleKey;
  return null;
}

/** 岗位 key → 主题 RoleKey（key 即模板 role；未知/librarian/general 回退 developer 中性色）。 */
export function toRoleKey(roleKey: string): RoleKey | null {
  return (ROLE_KEYS as readonly string[]).includes(roleKey) ? (roleKey as RoleKey) : null;
}

/** 添加实例提交载荷：ROLE-first——roleId 为主选择器提交键；agentId 仅在
 * 用户**显式覆盖** Agent 时携带，服务端按规则 1/2/5 解析。 */
export interface AddInstancePayload {
  agentId?: string;
  roleId?: string;
  alias?: string;
}

/* ================================ 成员面板（224px，T5 按实例展示） ================================ */
export function TeamMembersPanel({
  agents,
  loadingAgentIds,
  sessionStatusByAgent,
  agentOptions,
  customAgents,
  adding,
  addError,
  onAddInstance,
  width,
  onToggleEnabled,
  togglePendingInstanceId,
  onResetSession,
  resetPendingInstanceId,
  onChangeModel,
  onChangeWorker,
  teamPreferredWorkerId,
  onSetMainAgent,
  onSelectMember,
  selectedKey,
  footerText,
}: {
  agents: { id: string; instanceId?: string; name: string; role: RoleKey; seq?: number; main?: boolean; enabled?: boolean | null; overrideModelId?: string | null; preferredWorkerId?: string | null; currentWorkerId?: string | null }[];
  loadingAgentIds: Set<string>;
  sessionStatusByAgent: Record<string, string>;
  agentOptions: AgentOption[];
  customAgents: AgentItem[];
  adding: boolean;
  addError: string | null;
  onAddInstance: (payload: AddInstancePayload) => Promise<boolean>;
  width?: number;
  onToggleEnabled?: (instanceId: string, enabled: boolean) => void;
  /** 正在切换启用/禁用状态的实例 key（instanceId ?? id）：该项菜单显示「切换中…」并禁用，防重复提交。 */
  togglePendingInstanceId?: string | null;
  onResetSession?: (instanceId: string) => void;
  /** 正在重置会话的实例 key（instanceId ?? id）：该项菜单显示「重置中…」并禁用，防重复提交。 */
  resetPendingInstanceId?: string | null;
  onChangeModel?: (instanceId: string, modelId: string | null) => void;
  /** 成员级首选 worker 节点：null = 跟随团队级选择（chip 虚线态「跟随团队」）。 */
  onChangeWorker?: (instanceId: string, workerId: string | null) => void;
  /** 团队级首选 worker 节点（null = 未配置）：成员未显式指定时的实际生效偏好。 */
  teamPreferredWorkerId?: string | null;
  onSetMainAgent?: (memberId: string) => void;
  onSelectMember?: (instanceId: string, agentId: string) => void;
  selectedKey?: string | null;
  footerText?: string;
}) {
  const [addOpen, setAddOpen] = useState(false);
  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);
  // 显式覆盖 Agent：仅用户在"执行 Agent（显式覆盖）"下拉里手动点选后为 true；
  // 角色预填（pickRole）不算覆盖——role-only 提交时不带 agentId，服务端按规则 2/5 预填。
  const [agentTouched, setAgentTouched] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [alias, setAlias] = useState("");

  // 岗位列表：唯一来源 todo 6 的 /agent-roles（替代原硬编码 ROLE_KEYS/ROLE_AGENT_ID）
  const rolesQuery = useQuery({
    queryKey: ["agent-roles"],
    queryFn: () => agentRolesApi.list({ page: 1, pageSize: 100 }),
    retry: false,
  });
  const roleItems: AgentRoleDto[] = rolesQuery.data?.items ?? [];
  const roleById = useMemo(
    () => new Map(roleItems.map((r) => [r.id, r])),
    [roleItems],
  );

  const selectedRole = selectedRoleId ? roleById.get(selectedRoleId) ?? null : null;
  const selectedCustom = customAgents.find((a) => a.id === selectedAgentId);
  const theme = selectedCustom
    ? { ...CUSTOM_THEME, label: selectedCustom.name }
    : selectedRole
      ? (roles[toRoleKey(selectedRole.key) ?? "developer"] ?? roles.developer)
      : null;

  const agentSelectOptions = useMemo(() => {
    const fromTemplates = agentOptions.map((o) => ({
      id: o.id,
      label: roles[o.role]?.label ?? o.role,
    }));
    const fromCustom = customAgents.map((a) => ({ id: a.id, label: a.name }));
    return [...fromTemplates, ...fromCustom];
  }, [agentOptions, customAgents]);

  const hasAgentInList = agentSelectOptions.some((o) => o.id === selectedAgentId);

  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [modelPicker, setModelPicker] = useState<string | null>(null);
  const [workerPicker, setWorkerPicker] = useState<string | null>(null);
  const [modelSearch, setModelSearch] = useState("");
  const [workerSearch, setWorkerSearch] = useState("");

  useEffect(() => {
    if (!openMenu && !modelPicker && !workerPicker) return;
    const h = () => { setOpenMenu(null); setModelPicker(null); setWorkerPicker(null); };
    window.addEventListener("click", h);
    return () => window.removeEventListener("click", h);
  }, [openMenu, modelPicker, workerPicker]);

  // 模型选择：与 Agent 配置同源（GET /agents/:id/available-models，仅可用模型；
  // 目录 enabled + worker 在线可用 + 凭据齐全，空目录时 worker pull/静态兜底）
  const pickerAgentId = modelPicker
    ? agents.find((a) => (a.instanceId ?? a.id) === modelPicker)?.id ?? null
    : null;
  const modelsQuery = useQuery({
    queryKey: ["models", "available", pickerAgentId],
    queryFn: () =>
      api.get<{ id: string; name: string }[] | { models: { id: string; name: string }[]; source?: string }>(
        `/agents/${pickerAgentId}/available-models`,
      ),
    enabled: !!modelPicker && !!pickerAgentId,
    retry: false,
  });
  const modelsData = modelsQuery.data;
  const allModels: { id: string; name: string }[] = Array.isArray(modelsData)
    ? modelsData
    : (modelsData?.models ?? []);

  // worker 节点清单：复用 ["workers"] 缓存（GET /workers，与团队详情页/agents 页同 key 共享，不新造请求）。
  // 在线优先 + 名称排序（与 teams/[id]/page.tsx 团队首选 Worker 选择同一口径）。
  const workersQuery = useQuery({
    queryKey: ["workers"],
    queryFn: () => api.get<{ id: string; name: string | null; status: string }[]>("/workers"),
    retry: false,
  });
  const sortedWorkers = useMemo(
    () =>
      [...(workersQuery.data ?? [])].sort((x, y) => {
        if (x.status !== "offline" && y.status === "offline") return -1;
        if (x.status === "offline" && y.status !== "offline") return 1;
        return (x.name ?? x.id).localeCompare(y.name ?? y.id);
      }),
    [workersQuery.data],
  );
  // 悬空软引用（节点已删除）：成员值不在清单里时 chip 仍回显原始 id，不得渲染成「跟随团队」
  const workerLabel = (id: string): string => {
    const w = (workersQuery.data ?? []).find((x) => x.id === id);
    return w ? (w.name ?? w.id) : id;
  };

  // 模板默认模型：成员未单独设模型时 chip 显示模板实际生效模型（GET /agents，与添加页同 key 共享缓存）
  const agentsDirQuery = useQuery({
    queryKey: ["agents"],
    queryFn: () => api.get<{ items: { id: string; defaultModelId?: string | null }[] }>("/agents"),
    retry: false,
  });
  const templateModelByAgent = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of agentsDirQuery.data?.items ?? []) {
      if (item.defaultModelId) map.set(item.id, item.defaultModelId);
    }
    return map;
  }, [agentsDirQuery.data]);

  // effectiveModel 可能是 `md_` 主键（agent.defaultModelId 的实际形态）——它不含 `/`，
  // split("/").pop() 会原样吐出 md_ 编号；按 id 定向补查其名称后展示（与 Agent 页口径一致）。
  const mdModelIds = useMemo(() => {
    const ids = new Set<string>();
    for (const v of templateModelByAgent.values()) {
      if (v.startsWith("md_")) ids.add(v);
    }
    for (const a of agents) {
      if (a.overrideModelId?.startsWith("md_")) ids.add(a.overrideModelId);
    }
    return [...ids];
  }, [templateModelByAgent, agents]);
  const mdModelsQuery = useQuery({
    queryKey: ["model-by-id", mdModelIds],
    queryFn: () =>
      Promise.all(
        mdModelIds.map((id) =>
          api.get<{ id: string; name: string }>(`/models/${id}`),
        ),
      ),
    enabled: mdModelIds.length > 0,
    retry: false,
  });
  const modelLabel = (v: string): string => {
    if (v.startsWith("md_")) {
      return mdModelsQuery.data?.find((m) => m?.id === v)?.name ?? v;
    }
    return v.split("/").pop() ?? v;
  };

  const openPanel = () => {
    if (adding) return;
    setSelectedRoleId(null);
    setAgentTouched(false);
    setSelectedAgentId("");
    setAlias("");
    setAddOpen(true);
  };
  const closePanel = () => {
    if (adding) return;
    setAddOpen(false);
  };
  const pickRole = (role: AgentRoleDto) => {
    setSelectedRoleId(role.id);
    const keepCustomOverride = agentTouched && customAgents.some((a) => a.id === selectedAgentId);
    if (!keepCustomOverride) {
      setAgentTouched(false);
      setSelectedAgentId(role.defaultAgentId ?? "");
    }
  };
  // ROLE-first：选中角色即提交就绪（role-only，服务端规则 2/5 预填；外部绑定岗位由服务端
  // 落到平台占位系统 Agent，无需用户另选执行 Agent）。
  const canConfirm = !!selectedRoleId && !adding;
  const confirmAdd = async () => {
    if (!canConfirm) return;
    const ok = await onAddInstance({
      roleId: selectedRoleId ?? undefined,
      ...(agentTouched && selectedAgentId ? { agentId: selectedAgentId } : {}),
      alias: alias.trim() || undefined,
    });
    if (ok) {
      setAddOpen(false);
      setSelectedRoleId(null);
      setAgentTouched(false);
      setSelectedAgentId("");
      setAlias("");
    }
  };

  return (
    <aside
      data-testid="members-panel"
      style={{
        width: width ?? 224,
        flexShrink: 0,
        minHeight: 0,
        overflow: "hidden",
        borderRight: `1px solid ${neutral[200]}`,
        backgroundColor: neutral[50],
        display: "flex",
        flexDirection: "column",
        ...baseFont,
      }}
    >
      <div
        style={{
          padding: `${space.lg}px ${space.md}px`,
          fontSize: fontSize.sm,
          fontWeight: 600,
          color: neutral[500],
          letterSpacing: "0.02em",
        }}
      >
        任务成员 · {agents.length}
      </div>
      <div data-testid="members-list" style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: space.xs, padding: `0 ${space.sm}px ${space.md}px` }}>
        {agents.map((a) => {
          // T6 实例语义：loading/starting 状态按实例 key 匹配（同 agent 多实例各自 loading），
          // 会话运行状态保留 agentId 维度（session.updated 事件无实例 id，旧协议）
          const processing = loadingAgentIds.has(a.instanceId ?? a.id) || loadingAgentIds.has(a.id);
          const sessionStatus =
            sessionStatusByAgent[a.instanceId ?? a.id] ?? sessionStatusByAgent[a.id];
          const working = sessionStatus === "running";
          const idle = sessionStatus === "idle";
          const statusText = processing
              ? "处理中"
              : working
                ? "工作中"
                : idle
                  ? "空闲"
                  : "就绪";
          // 实际生效模型：实例覆盖优先，否则模板默认；都没有才回退"跟随模板"
          const effectiveModel = a.overrideModelId ?? templateModelByAgent.get(a.id) ?? null;
          // 运行节点（currentWorkerId）：成员会话当前实际绑定的 worker，与「首选」可能不同——
          // 服务端在下一次派发时才把会话迁到首选节点，且仅当目标节点当前可用；
          // 故不一致时用琥珀色标注「待切换」，一致时按中性色静默展示。
          const effectivePreferredWorkerId = a.preferredWorkerId ?? teamPreferredWorkerId ?? null;
          const runningWorkerId = a.currentWorkerId ?? null;
          const pendingWorkerId =
            runningWorkerId && effectivePreferredWorkerId && runningWorkerId !== effectivePreferredWorkerId
              ? effectivePreferredWorkerId
              : null;
          const runningWorkerText = runningWorkerId
            ? pendingWorkerId
              ? `运行中：${workerLabel(runningWorkerId)} · 待切换到 ${workerLabel(pendingWorkerId)}`
              : `运行中：${workerLabel(runningWorkerId)}`
            : null;
          // chip 展示的节点：成员首选 → 团队默认 → 会话实际运行节点（都没有才显示"自动选择"）。
          // 用户反馈「跟随团队」是无意义的值：这里尽量落到**真实节点名**。
          const workerDisplayId =
            effectivePreferredWorkerId ?? runningWorkerId ?? null;
          const resetPending = resetPendingInstanceId === (a.instanceId ?? a.id);
          const togglePending = togglePendingInstanceId === (a.instanceId ?? a.id);
          return (
            <React.Fragment key={a.instanceId ?? a.id}>
              <div
                data-testid="member-item"
              data-role={a.role}
              data-main={a.main ? "true" : "false"}
              role={onSelectMember ? "button" : undefined} tabIndex={onSelectMember && a.enabled !== false ? 0 : undefined} title={a.enabled === false ? `${a.name} 已禁用` : onSelectMember ? `与 ${a.name} 发起私聊` : a.name}
              aria-disabled={a.enabled === false}
              onClick={onSelectMember ? () => { if (a.enabled === false) return; onSelectMember(a.instanceId ?? a.id, a.id); } : undefined}
              onKeyDown={onSelectMember ? (e) => { if (a.enabled === false) return; if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelectMember(a.instanceId ?? a.id, a.id); } } : undefined}
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.sm,
                padding: `${space.sm}px ${space.sm}px`,
                borderRadius: radius.md,
                border: a.main ? `1px solid ${roles[a.role]?.border ?? neutral[200]}` : "none",
                background: selectedKey === (a.instanceId ?? a.id) || working || a.main ? neutral[100] : a.enabled === false ? neutral[50] : "transparent",
                textAlign: "left",
                fontFamily: fontFamily.body,
                cursor: onSelectMember && a.enabled !== false ? "pointer" : "default",
                opacity: a.enabled === false ? 0.5 : 1,
                transition: "background-color .15s ease, opacity .15s ease",
              }}
              onMouseEnter={(e) => {
                if (!working) e.currentTarget.style.backgroundColor = neutral[100];
              }}
              onMouseLeave={(e) => {
                if (!working) e.currentTarget.style.backgroundColor = a.main ? neutral[100] : "transparent";
              }}
              >
              <AgentAvatar role={a.role} size="sm" />
              <span style={{ flex: 1, minWidth: 0 }}>
                <span
                  style={{
                    display: "block",
                    fontSize: fontSize.md,
                    color: neutral[800],
                    fontWeight: 500,
                    lineHeight: 1.3,
                  }}
                >
                  {a.name}
                  {/* 主 Agent 徽章：挂在实例上（非角色），对齐创建页 ★ 主 Agent 视觉 */}
                  {a.main && (
                    <span
                      data-testid="main-badge"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 2,
                        marginLeft: space.xs,
                        padding: "1px 6px",
                        borderRadius: radius.pill,
                        backgroundColor: "#F59E0B",
                        color: "#FFFFFF",
                        fontSize: fontSize.xs,
                        fontWeight: 700,
                        lineHeight: "15px",
                        verticalAlign: "1px",
                      }}
                    >
                      ★ 主 Agent
                    </span>
                  )}
                </span>
                <span style={{ display: "block", fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.4 }}>
                  {typeof a.seq === "number" && `#${a.seq} · `}
                  {processing && (
                    <span
                      aria-hidden
                      style={{
                        display: "inline-block",
                        width: 6,
                        height: 6,
                        borderRadius: "50%",
                        backgroundColor: "var(--color-primary)",
                        marginRight: space.xs - 1,
                        animation: "groupchat-pulse 1.2s ease-in-out infinite",
                      }}
                    />
                  )}
                  {working && (
                    <span
                      aria-hidden
                      style={{
                        display: "inline-block",
                        width: 10,
                        height: 10,
                        borderRadius: "50%",
                        border: "2px solid color-mix(in srgb, var(--color-primary) 22%, transparent)",
                        borderTopColor: "var(--color-primary)",
                        marginRight: space.xs,
                        verticalAlign: "-2px",
                        animation: "groupchat-spin .8s linear infinite",
                      }}
                    />
                  )}
                  {idle && (
                    <span
                      aria-hidden
                      style={{
                        display: "inline-block",
                        width: 6,
                        height: 6,
                        borderRadius: "50%",
                        backgroundColor: neutral[500],
                        marginRight: space.xs - 1,
                      }}
                    />
                  )}
                  {statusText}
                </span>
                {/* 只读展示**实际生效模型**（成员覆盖 → 模板默认 → 默认模型），
                    配置入口在「⋯ → 模型设置…」（用户反馈：虚线「跟随模板」是无意义的值） */}
                <span
                  data-testid={`agent-model-chip-${a.instanceId ?? a.id}`}
                  aria-label="当前模型"
                  title={
                    effectiveModel
                      ? a.overrideModelId
                        ? `成员指定模型：${modelLabel(effectiveModel)}`
                        : `模板默认模型：${modelLabel(effectiveModel)}`
                      : "未指定模型（沿用 worker 默认）"
                  }
                  style={{
                    marginTop: 4,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    padding: "1px 6px",
                    borderRadius: radius.pill,
                    border: a.overrideModelId ? `1px solid color-mix(in srgb, var(--color-primary) 35%, transparent)` : `1px solid ${neutral[200]}`,
                    backgroundColor: a.overrideModelId ? "color-mix(in srgb, var(--color-primary) 12%, transparent)" : "transparent",
                    color: a.overrideModelId ? "var(--color-primary)" : neutral[500],
                    fontSize: 12,
                    maxWidth: "100%",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    {effectiveModel ? modelLabel(effectiveModel) : "默认模型"}
                  </span>
                </span>
                {/* 只读展示**实际生效 worker**（成员首选 → 团队首选 → 自动选择），
                    配置入口在「⋯ → Worker 节点…」 */}
                <span
                  data-testid={`agent-worker-chip-${a.instanceId ?? a.id}`}
                  aria-label="当前 Worker 节点"
                  title={
                    effectivePreferredWorkerId
                      ? a.preferredWorkerId
                        ? `成员指定节点：${workerLabel(a.preferredWorkerId)}`
                        : `团队默认节点：${workerLabel(effectivePreferredWorkerId)}`
                      : runningWorkerId
                        ? `当前实际运行节点：${workerLabel(runningWorkerId)}（未指定偏好，由控制面自动选择）`
                        : "未指定节点（由控制面按容量自动选择）"
                  }
                  style={{
                    marginTop: 4,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    padding: "1px 6px",
                    borderRadius: radius.pill,
                    border: a.preferredWorkerId ? `1px solid color-mix(in srgb, var(--color-primary) 35%, transparent)` : `1px solid ${neutral[200]}`,
                    backgroundColor: a.preferredWorkerId ? "color-mix(in srgb, var(--color-primary) 12%, transparent)" : "transparent",
                    color: a.preferredWorkerId ? "var(--color-primary)" : neutral[500],
                    fontSize: 12,
                    maxWidth: "100%",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    {workerDisplayId ? workerLabel(workerDisplayId) : "自动选择"}
                  </span>
                </span>
                {runningWorkerText && (effectivePreferredWorkerId || pendingWorkerId) && (
                  <span
                    data-testid={`agent-worker-running-${a.instanceId ?? a.id}`}
                    style={{
                      display: "block",
                      marginTop: 2,
                      fontSize: 12,
                      lineHeight: 1.3,
                      color: pendingWorkerId ? "#D97706" : neutral[500],
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {runningWorkerText}
                  </span>
                )}
              </span>
              <span style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0, position: "relative" }}>
                <button
                  type="button"
                  data-testid={`agent-more-${a.instanceId ?? a.id}`}
                  aria-label="更多"
                  title="更多操作"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenMenu(openMenu === (a.instanceId ?? a.id) ? null : (a.instanceId ?? a.id));
                    setModelPicker(null);
                  }}
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: radius.md,
                    border: "1px solid transparent",
                    backgroundColor: openMenu === (a.instanceId ?? a.id) ? neutral[100] : "transparent",
                    color: neutral[500],
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: 14,
                  }}
                >
                  ⋯
                </button>
                {openMenu === (a.instanceId ?? a.id) && (
                  <div
                    onClick={(e) => e.stopPropagation()}
                    style={{
                      position: "absolute",
                      right: 0,
                      top: 28,
                      zIndex: 20,
                      minWidth: 160,
                      backgroundColor: "var(--color-surface)",
                      border: `1px solid ${neutral[200]}`,
                      borderRadius: radius.md,
                      boxShadow: shadow.lg,
                      padding: 4,
                      display: "flex",
                      flexDirection: "column",
                      gap: 2,
                    }}
                  >
                    {onSetMainAgent && !a.main && (
                    <button
                      type="button"
                      data-testid={`agent-set-main-${a.instanceId ?? a.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSetMainAgent?.(a.instanceId ?? a.id);
                        setOpenMenu(null);
                      }}
                      style={{
                        // 与菜单其它项同款：之前加了 ★ + 加粗，视觉上过重（用户反馈）
                        textAlign: "left",
                        padding: `6px 8px`,
                        borderRadius: radius.sm,
                        border: "none",
                        background: "transparent",
                        cursor: "pointer",
                        fontSize: fontSize.sm,
                        color: neutral[700],
                      }}
                    >
                      设为主 Agent
                    </button>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleEnabled?.(a.instanceId ?? a.id, a.enabled === false ? true : false);
                        setOpenMenu(null);
                      }}
                      disabled={!onToggleEnabled || togglePending}
                      title={!onToggleEnabled ? "请先选择任务后再操作" : togglePending ? "切换中…" : undefined}
                      style={{
                        textAlign: "left",
                        padding: `6px 8px`,
                        borderRadius: radius.sm,
                        border: "none",
                        background: "transparent",
                        cursor: !onToggleEnabled || togglePending ? "not-allowed" : "pointer",
                        fontSize: fontSize.sm,
                        color: neutral[700],
                        opacity: !onToggleEnabled || togglePending ? 0.5 : 1,
                      }}
                    >
                      {togglePending ? "切换中…" : a.enabled === false ? "启用" : "禁用"}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onResetSession?.(a.instanceId ?? a.id);
                        setOpenMenu(null);
                      }}
                      disabled={!onResetSession || resetPending}
                      title={!onResetSession ? "请先选择任务后再重置会话" : resetPending ? "重置中…" : undefined}
                      style={{
                        textAlign: "left",
                        padding: `6px 8px`,
                        borderRadius: radius.sm,
                        border: "none",
                        background: "transparent",
                        cursor: !onResetSession || resetPending ? "not-allowed" : "pointer",
                        fontSize: fontSize.sm,
                        color: neutral[700],
                        opacity: !onResetSession || resetPending ? 0.5 : 1,
                      }}
                    >
                      {resetPending ? "重置中…" : "重置会话"}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setModelPicker(a.instanceId ?? a.id);
                        setWorkerPicker(null);
                        setOpenMenu(null);
                      }}
                      style={{
                        textAlign: "left",
                        padding: `6px 8px`,
                        borderRadius: radius.sm,
                        border: "none",
                        background: "transparent",
                        cursor: "pointer",
                        fontSize: fontSize.sm,
                        color: "var(--color-primary)",
                      }}
                    >
                      模型设置…
                    </button>
                    <button
                      type="button"
                      data-testid={`agent-worker-config-${a.instanceId ?? a.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setWorkerPicker(a.instanceId ?? a.id);
                        setModelPicker(null);
                        setOpenMenu(null);
                      }}
                      style={{
                        textAlign: "left",
                        padding: `6px 8px`,
                        borderRadius: radius.sm,
                        border: "none",
                        background: "transparent",
                        cursor: "pointer",
                        fontSize: fontSize.sm,
                        color: "var(--color-primary)",
                      }}
                    >
                      Worker 节点…
                    </button>
                  </div>
                )}
                <span style={{ color: "var(--color-primary)", fontSize: fontSize.lg, lineHeight: 1 }} aria-hidden>
                  ›
                </span>
              </span>
            </div>
            {modelPicker === (a.instanceId ?? a.id) && (
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  margin: `0 ${space.sm}px`,
                  padding: 8,
                  border: `1px solid ${neutral[200]}`,
                  borderRadius: radius.md,
                  backgroundColor: "var(--color-surface)",
                  boxShadow: shadow.md,
                }}
              >
                <input
                  autoFocus
                  placeholder="搜索模型…"
                  value={modelSearch}
                  onChange={(e) => setModelSearch(e.target.value)}
                  style={{
                    width: "100%",
                    boxSizing: "border-box",
                    padding: `6px 8px`,
                    borderRadius: radius.sm,
                    border: `1px solid ${neutral[200]}`,
                    fontSize: fontSize.sm,
                    marginBottom: 6,
                  }}
                />
                <div style={{ maxHeight: 160, overflowY: "auto", display: "flex", flexDirection: "column", gap: 2 }}>
                  <button
                    type="button"
                    onClick={() => {
                      onChangeModel?.(a.instanceId ?? a.id, null);
                      setModelPicker(null);
                    }}
                    style={{
                      textAlign: "left",
                      padding: `6px 8px`,
                      borderRadius: radius.sm,
                      border: !a.overrideModelId ? `1px solid var(--color-primary)` : `1px solid transparent`,
                      backgroundColor: !a.overrideModelId ? "color-mix(in srgb, var(--color-primary) 12%, transparent)" : "transparent",
                      cursor: "pointer",
                      fontSize: fontSize.sm,
                    }}
                  >
                    跟随模板 {!a.overrideModelId && "✓"}
                  </button>
                  {allModels
                    .filter((m) => !modelSearch || `${m.name} ${m.id}`.toLowerCase().includes(modelSearch.toLowerCase()))
                    .map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          onChangeModel?.(a.instanceId ?? a.id, m.id);
                          setModelPicker(null);
                        }}
                        style={{
                          textAlign: "left",
                          padding: `6px 8px`,
                          borderRadius: radius.sm,
                          border: a.overrideModelId === m.id ? `1px solid var(--color-primary)` : `1px solid transparent`,
                          backgroundColor: a.overrideModelId === m.id ? "color-mix(in srgb, var(--color-primary) 12%, transparent)" : "transparent",
                          cursor: "pointer",
                          fontSize: fontSize.sm,
                          display: "flex",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {m.name} <span style={{ color: neutral[500], fontSize: 12 }}>{m.id.includes("/") ? m.id.split("/")[0] : m.id}</span>
                        </span>
                        {a.overrideModelId === m.id && "✓"}
                      </button>
                    ))}
                  {modelsQuery.isPending && <span style={{ fontSize: fontSize.xs, color: neutral[500], padding: 6 }}>加载中…</span>}
                  {!modelsQuery.isPending && allModels.length === 0 && (
                    <span style={{ fontSize: fontSize.xs, color: neutral[500], padding: 6 }}>暂无模型</span>
                  )}
                </div>
              </div>
            )}
            {workerPicker === (a.instanceId ?? a.id) && (
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  margin: `0 ${space.sm}px`,
                  padding: 8,
                  border: `1px solid ${neutral[200]}`,
                  borderRadius: radius.md,
                  backgroundColor: "var(--color-surface)",
                  boxShadow: shadow.md,
                }}
              >
                <input
                  autoFocus
                  placeholder="搜索节点…"
                  value={workerSearch}
                  onChange={(e) => setWorkerSearch(e.target.value)}
                  style={{
                    width: "100%",
                    boxSizing: "border-box",
                    padding: `6px 8px`,
                    borderRadius: radius.sm,
                    border: `1px solid ${neutral[200]}`,
                    fontSize: fontSize.sm,
                    marginBottom: 6,
                  }}
                />
                <div style={{ maxHeight: 160, overflowY: "auto", display: "flex", flexDirection: "column", gap: 2 }}>
                  <button
                    type="button"
                    data-testid={`agent-worker-option-${a.instanceId ?? a.id}-follow-team`}
                    onClick={() => {
                      onChangeWorker?.(a.instanceId ?? a.id, null);
                      setWorkerPicker(null);
                    }}
                    style={{
                      textAlign: "left",
                      padding: `6px 8px`,
                      borderRadius: radius.sm,
                      border: !a.preferredWorkerId ? `1px solid var(--color-primary)` : `1px solid transparent`,
                      backgroundColor: !a.preferredWorkerId ? "color-mix(in srgb, var(--color-primary) 12%, transparent)" : "transparent",
                      cursor: "pointer",
                      fontSize: fontSize.sm,
                    }}
                  >
                    跟随团队 {!a.preferredWorkerId && "✓"}
                  </button>
                  {sortedWorkers
                    .filter((w) => !workerSearch || `${w.name ?? ""} ${w.id}`.toLowerCase().includes(workerSearch.toLowerCase()))
                    .map((w) => (
                      <button
                        key={w.id}
                        type="button"
                        data-testid={`agent-worker-option-${a.instanceId ?? a.id}-${w.id}`}
                        onClick={() => {
                          onChangeWorker?.(a.instanceId ?? a.id, w.id);
                          setWorkerPicker(null);
                        }}
                        style={{
                          textAlign: "left",
                          padding: `6px 8px`,
                          borderRadius: radius.sm,
                          border: a.preferredWorkerId === w.id ? `1px solid var(--color-primary)` : `1px solid transparent`,
                          backgroundColor: a.preferredWorkerId === w.id ? "color-mix(in srgb, var(--color-primary) 12%, transparent)" : "transparent",
                          cursor: "pointer",
                          fontSize: fontSize.sm,
                          display: "flex",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {w.name ?? w.id} <span style={{ color: neutral[500], fontSize: 12 }}>{w.id}</span>
                        </span>
                        <span style={{ color: neutral[500], fontSize: 12, flexShrink: 0 }}>{w.status !== "offline" ? "在线" : "离线"}</span>
                        {a.preferredWorkerId === w.id && "✓"}
                      </button>
                    ))}
                  {workersQuery.isPending && <span style={{ fontSize: fontSize.xs, color: neutral[500], padding: 6 }}>加载中…</span>}
                  {!workersQuery.isPending && sortedWorkers.length === 0 && (
                    <span style={{ fontSize: fontSize.xs, color: neutral[500], padding: 6 }}>暂无节点</span>
                  )}
                </div>
              </div>
            )}
            </React.Fragment>
           );
         })}

        {/* 添加实例：虚线入口（对齐创建页 add-instance-btn 视觉语言：1.5px dashed） */}
        <button
          type="button"
          data-testid="add-instance-entry"
          aria-label="添加实例"
          title={adding ? "正在添加…" : "为团队添加成员（自动建会话并绑定）"}
          onClick={openPanel}
          disabled={adding}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: space.xs,
            padding: `${space.sm - 1}px ${space.md}px`,
            borderRadius: radius.md,
            border: `1.5px dashed ${neutral[300]}`,
            backgroundColor: "color-mix(in srgb, var(--color-surface) 70%, transparent)",
            color: "var(--color-primary)",
            fontSize: fontSize.sm,
            fontWeight: 500,
            cursor: "pointer",
            fontFamily: fontFamily.body,
            transition: "border-color .15s ease, color .15s ease",
          }}
        >
          <span aria-hidden style={{ fontSize: fontSize.md, lineHeight: 1 }}>＋</span>
          添加实例
        </button>

        {/* 添加实例面板（内联展开：角色选择 + 别名输入 + 确认，窄面板紧凑布局） */}
        {addOpen && (
          <div
            data-testid="add-instance-panel"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: space.sm,
              padding: space.md,
              borderRadius: radius.md,
              backgroundColor: "var(--color-surface)",
              border: `1px solid ${neutral[200]}`,
              boxShadow: shadow.sm,
            }}
          >
            <div style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[700] }}>添加实例</div>
            {/* 岗位选择：主选择器，来源 /agent-roles；选中即提交就绪（role-only） */}
            <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>选择岗位（以岗位提交，Agent 由岗位默认绑定）</div>
            <div style={{ display: "flex", flexDirection: "column", gap: space.xs }} role="radiogroup" aria-label="选择岗位">
              {rolesQuery.isPending && (
                <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>岗位加载中…</span>
              )}
              {roleItems.map((role) => {
                const roleKey = toRoleKey(role.key) ?? "developer";
                const t = roles[roleKey] ?? roles.developer;
                const selected = selectedRoleId === role.id;
                const binding = role.defaultAgentId
                  ? role.defaultAgentId
                  : role.defaultOpencodeAgentName
                    ? `${role.defaultOpencodeAgentName}（外部）`
                    : "未设置";
                return (
                  <button
                    key={role.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-testid="add-instance-role"
                    data-role={role.key}
                    data-role-id={role.id}
                    data-default-agent={role.defaultAgentId ?? ""}
                    aria-label={`添加${role.name}实例`}
                    onClick={() => pickRole(role)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: space.sm,
                      padding: `${space.xs}px ${space.sm}px`,
                      borderRadius: radius.sm,
                      border: `1px solid ${selected ? t.border : "transparent"}`,
                      backgroundColor: selected ? t.bg : "transparent",
                      cursor: "pointer",
                      textAlign: "left",
                      fontFamily: fontFamily.body,
                    }}
                  >
                    <span aria-hidden style={{ width: 8, height: 8, borderRadius: "50%", backgroundColor: t.color, flexShrink: 0 }} />
                    <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
                      <span style={{ fontSize: fontSize.md, color: neutral[700], fontWeight: selected ? 600 : 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {role.name}
                      </span>
                      <span data-testid="add-instance-role-binding" style={{ fontSize: fontSize.xs, color: neutral[500], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {binding}
                      </span>
                    </span>
                    {selected && (
                      <span aria-hidden style={{ color: t.color, fontSize: fontSize.sm, fontWeight: 700 }}>✓</span>
                    )}
                  </button>
                );
              })}
              {/* is_0000000035：自定义/clone agent 可选（中性 teal 主题）；无岗位时仍可直接选自定义 Agent */}
              {customAgents.length > 0 && (
                <>
                  <div style={{ display: "flex", alignItems: "center", gap: space.sm, marginTop: space.xs, padding: `0 ${space.sm}px` }}>
                    <span style={{ flex: 1, height: 1, backgroundColor: neutral[200] }} />
                    <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>自定义 Agent</span>
                    <span style={{ flex: 1, height: 1, backgroundColor: neutral[200] }} />
                  </div>
                  {customAgents.map((a) => {
                    const selected = selectedRoleId === null && selectedAgentId === a.id;
                    return (
                      <button
                        key={a.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-testid="add-instance-custom-role"
                        data-agent-id={a.id}
                        aria-label={`添加自定义 Agent ${a.name}`}
                        onClick={() => {
                          setSelectedRoleId(null);
                          setAgentTouched(true);
                          setSelectedAgentId(a.id);
                        }}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: space.sm,
                          padding: `${space.xs}px ${space.sm}px`,
                          borderRadius: radius.sm,
                          border: `1px solid ${selected ? CUSTOM_THEME.border : "transparent"}`,
                          backgroundColor: selected ? CUSTOM_THEME.bg : "transparent",
                          cursor: "pointer",
                          textAlign: "left",
                          fontFamily: fontFamily.body,
                        }}
                      >
                        <span aria-hidden style={{ width: 8, height: 8, borderRadius: "50%", backgroundColor: CUSTOM_THEME.color, flexShrink: 0 }} />
                        <span style={{ flex: 1, minWidth: 0, fontSize: fontSize.md, color: neutral[700], fontWeight: selected ? 600 : 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {a.name}
                        </span>
                        <span style={{ fontSize: fontSize.xs, color: neutral[500], flexShrink: 0 }}>{a.type}</span>
                        {selected && (
                          <span aria-hidden style={{ color: CUSTOM_THEME.color, fontSize: fontSize.sm, fontWeight: 700 }}>✓</span>
                        )}
                      </button>
                    );
                  })}
                </>
              )}
            </div>
            {/* Agent 选择：仅显式覆盖入口（默认空=随岗位；用户点选后才随请求提交） */}
            <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>执行 Agent（显式覆盖，可不选）</div>
            <select
              data-testid="add-instance-agent-select"
              value={agentTouched ? selectedAgentId : ""}
              onChange={(e) => { setAgentTouched(true); setSelectedAgentId(e.target.value); }}
              disabled={adding || agentSelectOptions.length === 0}
              aria-label="选择 Agent"
              style={{
                width: "100%",
                boxSizing: "border-box",
                padding: `${space.sm}px ${space.sm}px`,
                borderRadius: radius.sm,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                fontSize: fontSize.md,
                color: neutral[800],
                fontFamily: fontFamily.body,
              }}
            >
              <option value="">请选择 Agent</option>
              {selectedAgentId && !hasAgentInList && (
                <option value={selectedAgentId}>{selectedAgentId}（当前）</option>
              )}
              {agentSelectOptions.map((o) => (
                <option key={o.id} value={o.id}>{o.label}</option>
              ))}
            </select>
            {/* 别名（可选，缺省服务端生成 <角色中文名>-<seq>） */}
            <input
              data-testid="add-instance-alias"
              value={alias}
              onChange={(e) => setAlias(e.target.value)}
              placeholder={theme ? `别名（缺省 ${theme.label}-N）` : "别名（缺省自动生成）"}
              disabled={adding}
              aria-label="实例别名（可选）"
              style={{
                width: "100%",
                boxSizing: "border-box",
                padding: `${space.sm}px ${space.sm}px`,
                borderRadius: radius.sm,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                fontSize: fontSize.md,
                color: neutral[800],

                fontFamily: fontFamily.body,
              }}
            />
            {addError && (
              <div data-testid="add-instance-error" role="alert" style={{ fontSize: fontSize.xs, color: "var(--color-danger-text)", lineHeight: 1.5 }}>
                {addError}
              </div>
            )}
            {/* 操作：取消 / 添加 */}
            <div style={{ display: "flex", gap: space.sm }}>
              <button
                type="button"
                data-testid="add-instance-cancel"
                onClick={closePanel}
                disabled={adding}
                style={{
                  flex: 1,
                  padding: `${space.sm - 1}px ${space.md}px`,
                  borderRadius: radius.md,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: "var(--color-surface)",
                  color: neutral[600],
                  fontSize: fontSize.sm,
                  fontWeight: 500,
                  cursor: adding ? "default" : "pointer",
                  fontFamily: fontFamily.body,
                }}
              >
                取消
              </button>
              <button
                type="button"
                data-testid="add-instance-confirm"
                onClick={confirmAdd}
                disabled={!canConfirm}
                style={{
                  flex: 1,
                  padding: `${space.sm - 1}px ${space.md}px`,
                  borderRadius: radius.md,
                  border: "none",
                  backgroundColor: "var(--color-primary)",
                  color: "#FFFFFF",
                  fontSize: fontSize.sm,
                  fontWeight: 500,
                  cursor: !canConfirm || adding ? "default" : "pointer",
                  opacity: !canConfirm || adding ? 0.5 : 1,
                  fontFamily: fontFamily.body,
                }}
              >
                {adding ? "添加中…" : "添加"}
              </button>
            </div>
          </div>
        )}
      </div>
      <div
        style={{
          marginTop: "auto",
          padding: space.md,
          fontSize: fontSize.xs,
          color: neutral[500],
          lineHeight: 1.5,
          borderTop: `1px dashed ${neutral[200]}`,
        }}
      >
        {footerText ?? "与成员私聊请前往团队会话"}
      </div>
    </aside>
  );
}
