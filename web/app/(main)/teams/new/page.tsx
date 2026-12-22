"use client";

/**
 * 团队创建页（Task 11）
 * =============================================
 * - 岗位卡本地组件 RoleInstanceCard：卡片来源 = GET /agent-roles（内置 + 自定义**单一来源**）
 * - 提交 POST /teams { name, description, reuseSession, members: {roleId?, alias?, workDir?}[] }
 *   （ROLE-first：岗位实例只带 roleId（agentId 省略，服务端按规则 2/5 从角色默认槽预填；
 *    外部绑定岗位由服务端落到平台占位系统 Agent，前端不再索要执行 Agent）
 * - reuseSession 开关（默认 true）
 * - 成员多实例：同一 agent 可重复，alias/workDir 行内可改
 * - 校验：团队名必填
 */
import { useReadOnlyView } from "@/hooks/use-read-only-view";
import { useMemo, useRef, useState, type CSSProperties } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AgentAvatar } from "@/src/components/ui";
import { isApiError } from "@/lib/errors";
import { teamsApi } from "@/src/api/teams";
import { membersApi, type MemberDto } from "@/src/api/members";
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

function isRoleKey(key: string): key is RoleKey {
  return (ROLE_KEYS as readonly string[]).includes(key);
}
/** 自定义岗位无内置语义色：中性灰兜底，不冒充任何内置角色色。 */
const FALLBACK_ROLE_PALETTE = { color: neutral[500], bg: neutral[50], border: neutral[200] };
function rolePaletteOf(roleKey: string): { color: string; bg: string; border: string } {
  return isRoleKey(roleKey) ? roles[roleKey] : FALLBACK_ROLE_PALETTE;
}

interface InstanceDraft {
  key: string;
  roleId: string;
  roleKey: string;
  roleName: string;
  alias: string;
  seq: number;
  workDir: string;
}
/** bucket key = role.id：内置与每个自定义岗位各自一个实例桶，互不共用。 */
type InstancesByRole = Record<string, InstanceDraft[]>;

function defaultAliasOf(roleName: string, seq: number): string {
  return `${roleName}-${seq}`;
}
function defaultWorkDirOf(roleKey: string, seq: number): string {
  // 用稳定 ASCII 的岗位 key（如 developer）而非中文岗位名拼路径，避免非 ASCII 目录名。
  return seq > 1 ? `/data/vteam-worker/${roleKey}-${seq}` : `/data/vteam-worker/${roleKey}`;
}
function findRoleOf(instancesByRole: InstancesByRole, key: string): string | null {
  for (const bucket of Object.keys(instancesByRole)) {
    if ((instancesByRole[bucket] ?? []).some((i) => i.key === key)) return bucket;
  }
  return null;
}
function allInstancesOf(m: InstancesByRole): InstanceDraft[] {
  return Object.values(m).flat();
}
function bindingLabelOf(role: AgentRoleDto): string {
  if (role.defaultAgentId) return role.defaultAgentId;
  if (role.defaultOpencodeAgentName) return `${role.defaultOpencodeAgentName}（外部）`;
  return "未设置";
}

function RoleAvatar({ role }: { role: AgentRoleDto }) {
  if (isRoleKey(role.key)) return <AgentAvatar role={role.key} size="md" />;
  return (
    <span
      data-testid="agent-avatar"
      data-role={role.key}
      aria-hidden
      style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 36, height: 36, borderRadius: "50%", backgroundColor: FALLBACK_ROLE_PALETTE.bg, border: `1.5px solid ${FALLBACK_ROLE_PALETTE.border}`, color: FALLBACK_ROLE_PALETTE.color, fontSize: fontSize.md, fontWeight: 600, lineHeight: 1, userSelect: "none", flexShrink: 0, ...baseFont }}
    >
      {role.name.charAt(0).toUpperCase()}
    </span>
  );
}

function RoleInstanceCard({
  role, bindingLabel, instances, onToggleRole, onAddInstance, onRenameInstance, onWorkDirChange, onRemoveInstance,
}: {
  role: AgentRoleDto; bindingLabel: string;
  instances: InstanceDraft[];
  onToggleRole: (r: AgentRoleDto) => void; onAddInstance: (r: AgentRoleDto) => void;
  onRenameInstance: (k: string, v: string) => void; onWorkDirChange: (k: string, v: string) => void; onRemoveInstance: (k: string) => void;
}) {
  const palette = rolePaletteOf(role.key);
  const label = role.name;
  const enabled = instances.length > 0;
  return (
    <div data-testid="role-card" data-role={role.key} data-enabled={enabled ? "true" : "false"} style={{ display: "flex", flexDirection: "column", gap: space.sm, padding: `${space.md}px ${space.lg}px`, borderRadius: radius.md, backgroundColor: enabled ? palette.bg : "var(--color-surface)", border: `1px solid ${enabled ? palette.border : neutral[200]}`, boxShadow: enabled ? shadow.sm : undefined, transition: "border-color .15s, background-color .15s" }}>
      <div style={{ display: "flex", alignItems: "center", gap: space.md }}>
        <RoleAvatar role={role} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
            <div style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[800] }}>{label}</div>
            <span style={{ fontSize: fontSize.xs, color: neutral[500], backgroundColor: "var(--color-surface)", border: `1px solid ${neutral[200]}`, borderRadius: radius.pill, padding: "1px 8px" }}>{enabled ? `${instances.length} 个实例` : "未启用"}</span>
          </div>
          <div style={{ fontSize: fontSize.xs, color: neutral[500], marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{role.description ?? "未设置"}</div>
          {/* ROLE-first：岗位绑定（与 AgentRolesTab.describeDefaultSlot 同约定：外部如实显示；data-role-id 供 e2e 断言 role-only 提交） */}
          <div data-testid="role-binding" data-role-id={role.id} style={{ fontSize: fontSize.xs, color: neutral[500], marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>绑定：{bindingLabel}</div>
        </div>
        <span role="checkbox" aria-checked={enabled} data-testid="role-toggle" tabIndex={0} aria-label={`启用${label}`} onClick={() => onToggleRole(role)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggleRole(role); } }} style={{ width: 20, height: 20, borderRadius: radius.sm, border: `1.5px solid ${enabled ? palette.color : neutral[300]}`, backgroundColor: enabled ? palette.color : "var(--color-surface)", display: "inline-flex", alignItems: "center", justifyContent: "center", color: "#FFF", fontSize: fontSize.sm, fontWeight: 700, flexShrink: 0, cursor: "pointer" }}>{enabled ? "✓" : ""}</span>
      </div>
      {enabled && (
        <div style={{ display: "flex", flexDirection: "column", gap: space.xs }}>
          {instances.map((inst) => (
            <div key={inst.key} data-testid="instance-row" data-instance-key={inst.key} style={{ display: "flex", flexDirection: "column", gap: space.xs, padding: `${space.xs}px ${space.sm}px`, borderRadius: radius.md, backgroundColor: "var(--color-surface)", border: `1px solid ${neutral[200]}` }}>
              <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
              <span aria-hidden style={{ width: 8, height: 8, borderRadius: "50%", backgroundColor: palette.color, flexShrink: 0 }} />
              <input data-testid="instance-alias-input" value={inst.alias} aria-label={`${label}别名`} onChange={(e) => onRenameInstance(inst.key, e.target.value)} style={{ flex: 1, minWidth: 0, border: "none",background: "transparent", fontSize: fontSize.md, fontWeight: 500, color: neutral[800], fontFamily: fontFamily.body, padding: `${space.xs}px 0` }} />
              <input data-testid="instance-workdir-input" value={inst.workDir} aria-label={`${label}工作目录`} onChange={(e) => onWorkDirChange(inst.key, e.target.value)} placeholder="/data/vteam-worker/…" style={{ flex: 1, minWidth: 0, border: "none",background: "transparent", fontSize: fontSize.xs, color: neutral[500], fontFamily: fontFamily.mono, padding: `${space.xs}px 0` }} />
              <span style={{ fontSize: fontSize.xs, color: neutral[500], flexShrink: 0 }}>#{inst.seq}</span>
              <button type="button" data-testid="instance-remove" aria-label={`移除 ${inst.alias}`} onClick={() => onRemoveInstance(inst.key)} style={{ border: "none", background: "none", fontSize: fontSize.sm, color: neutral[500], cursor: "pointer", padding: space.xs, fontFamily: fontFamily.body }}>✕</button>
              </div>
            </div>
          ))}
        </div>
      )}
      <button type="button" data-testid="add-instance-btn" onClick={() => onAddInstance(role)} style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: space.xs, padding: `${space.sm - 1}px ${space.md}px`, borderRadius: radius.md, border: `1.5px dashed ${palette.border}`, backgroundColor: "color-mix(in srgb, var(--color-surface) 70%, transparent)", color: palette.color, fontSize: fontSize.sm, fontWeight: 500, cursor: "pointer", fontFamily: fontFamily.body }}><span aria-hidden>＋</span> 添加{label}实例</button>
    </div>
  );
}

export default function TeamNewPage() {
  const readOnlyView = useReadOnlyView();
  const router = useRouter();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [reuseSession, setReuseSession] = useState(true);
  const [nameError, setNameError] = useState<string | null>(null);
  const [mainAgentError, setMainAgentError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);

  const [instancesByRole, setInstancesByRole] = useState<InstancesByRole>({});
  const [mainAgentKey, setMainAgentKey] = useState<string | null>(null);
  /** D17 双入口：成员库选择（推荐） / 按岗位新建（旧形状） */
  const [mode, setMode] = useState<"members" | "roles">("members");
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([]);
  const [mainMemberId, setMainMemberId] = useState<string | null>(null);
  const keySeqRef = useRef(10);
  const nextKey = () => `inst-local-${keySeqRef.current++}`;
  const allInstances = useMemo(() => allInstancesOf(instancesByRole), [instancesByRole]);

  const rolesQuery = useQuery({
    queryKey: ["agent-roles"],
    queryFn: () => agentRolesApi.list({ page: 1, pageSize: 100 }),
    retry: false,
  });
  const membersQuery = useQuery({
    queryKey: ["members", "team-create"],
    queryFn: () => membersApi.list({ page: 1, pageSize: 100, status: "active" }),
    enabled: mode === "members",
    retry: false,
  });
  const memberOptions = useMemo<MemberDto[]>(
    () => membersQuery.data?.items ?? [],
    [membersQuery.data],
  );
  const roleItems = useMemo<AgentRoleDto[]>(() => rolesQuery.data?.items ?? [], [rolesQuery.data]);

  const makeInstance = (role: AgentRoleDto, seq: number): InstanceDraft => ({
    key: nextKey(),
    roleId: role.id,
    roleKey: role.key,
    roleName: role.name,
    alias: defaultAliasOf(role.name, seq),
    workDir: defaultWorkDirOf(role.key, seq),
    seq,
  });
  const handleToggleRole = (role: AgentRoleDto) => {
    setInstancesByRole((prev) => {
      const enabled = (prev[role.id] ?? []).length > 0;
      if (enabled) {
        const removedKeys = new Set((prev[role.id] ?? []).map((i) => i.key));
        if (mainAgentKey && removedKeys.has(mainAgentKey)) setMainAgentKey(null);
        return { ...prev, [role.id]: [] };
      }
      return { ...prev, [role.id]: [makeInstance(role, 1)] };
    });
  };
  const handleAddInstance = (role: AgentRoleDto) => {
    setInstancesByRole((prev) => {
      const list = prev[role.id] ?? [];
      const seq = list.reduce((m, i) => Math.max(m, i.seq), 0) + 1;
      return { ...prev, [role.id]: [...list, makeInstance(role, seq)] };
    });
  };
  const handleRename = (key: string, alias: string) => {
    setInstancesByRole((prev) => {
      const bucket = findRoleOf(prev, key); if (!bucket) return prev;
      return { ...prev, [bucket]: (prev[bucket] ?? []).map((i) => i.key === key ? { ...i, alias } : i) };
    });
  };
  const handleWorkDir = (key: string, workDir: string) => {
    setInstancesByRole((prev) => {
      const bucket = findRoleOf(prev, key); if (!bucket) return prev;
      return { ...prev, [bucket]: (prev[bucket] ?? []).map((i) => i.key === key ? { ...i, workDir } : i) };
    });
  };
  const handleRemove = (key: string) => {
    if (mainAgentKey === key) setMainAgentKey(null);
    setInstancesByRole((prev) => {
      const bucket = findRoleOf(prev, key); if (!bucket) return prev;
      return { ...prev, [bucket]: (prev[bucket] ?? []).filter((i) => i.key !== key) };
    });
  };

  const toggleMember = (member: MemberDto) => {
    setSelectedMemberIds((prev) => {
      if (prev.includes(member.id)) {
        if (mainMemberId === member.id) setMainMemberId(null);
        return prev.filter((id) => id !== member.id);
      }
      return [...prev, member.id];
    });
  };

  const createMutation = useMutation({
    mutationFn: () => {
      if (mode === "members") {
        const members = selectedMemberIds.map((id) => ({ memberId: id }));
        const idx = mainMemberId ? selectedMemberIds.indexOf(mainMemberId) : -1;
        if (idx < 0) throw new Error("请选择一个成员作为主 Agent");
        return teamsApi.create({
          name: name.trim(),
          description: description.trim() || undefined,
          reuseSession,
          members,
          mainAgentMemberId: String(idx),
        });
      }
      const members = allInstances.map((inst) => ({
        roleId: inst.roleId,
        ...(inst.alias !== defaultAliasOf(inst.roleName, inst.seq) ? { alias: inst.alias } : {}),
        ...(inst.workDir.trim() !== defaultWorkDirOf(inst.roleKey, inst.seq) ? { workDir: inst.workDir.trim() } : {}),
      }));
      const idx = mainAgentKey
        ? allInstances.findIndex((i) => i.key === mainAgentKey)
        : -1;
      if (idx < 0) throw new Error("请选择一个成员作为主 Agent");
      return teamsApi.create({
        name: name.trim(),
        description: description.trim() || undefined,
        reuseSession,
        members,
        mainAgentMemberId: String(idx),
      });
    },
  });

  const handleCreate = async () => {
    if (!name.trim()) { setNameError("请输入团队名称"); return; }
    setNameError(null);
    const memberCount =
      mode === "members" ? selectedMemberIds.length : allInstances.length;
    if (memberCount === 0) {
      setMainAgentError(
        mode === "members"
          ? "请先选择成员并设置主 Agent"
          : "请先添加成员并设置主 Agent",
      );
      return;
    }
    const hasMain =
      mode === "members"
        ? !!mainMemberId && selectedMemberIds.includes(mainMemberId)
        : !!mainAgentKey && allInstances.some((i) => i.key === mainAgentKey);
    if (!hasMain) {
      setMainAgentError("请选择一个成员作为主 Agent");
      return;
    }
    setMainAgentError(null);
    setCreateError(null);
    try {
      const res = await createMutation.mutateAsync();
      router.push(`/teams/${res.id}`);
    } catch (err) {
      setCreateError(isApiError(err) ? err.message : "创建失败");
    }
  };

  const inputBase: CSSProperties = {
    width: "100%", boxSizing: "border-box", padding: `${space.md}px ${space.lg}px`, borderRadius: radius.md,
    border: `1px solid ${neutral[200]}`, backgroundColor: "var(--color-surface)", fontSize: fontSize.md, color: neutral[800],fontFamily: fontFamily.body,
  };
  const labelStyle: CSSProperties = { fontSize: fontSize.sm, fontWeight: 500, color: neutral[600], marginBottom: space.xs };

  return (
    <div data-testid="team-create-root" style={{ flex: 1, display: "flex", flexDirection: "column", backgroundColor: neutral[100], ...baseFont }}>
      <style>{`@media (max-width: 767px) {
        .team-create-layout { flex-direction: column !important; gap: 12px !important; padding: 12px !important; }
        .team-create-aside { width: 100% !important; }
      }`}</style>
      <div className="team-create-layout" style={{ flex: 1, overflow: "auto", padding: `${space.xl}px ${space.xl}px ${space.xl}px 0`, display: "flex", gap: space.xl, alignItems: "flex-start" }}>
        {/* 左栏表单 */}
        <section style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: space.lg, padding: space.xl, borderRadius: radius.lg, backgroundColor: "var(--color-surface)", border: `1px solid ${neutral[200]}`, boxShadow: shadow.sm }}>
          <div>
            <div style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900] }}>创建团队</div>
            <div style={{ fontSize: fontSize.sm, color: neutral[500], marginTop: space.xs }}>团队全局复用，成员实例支持独立别名与工作目录</div>
          </div>
          <div style={{ display: "flex", flexDirection: "column" }}>
            <label htmlFor="team-name" style={labelStyle}>团队名称 <span style={{ color: "var(--color-danger-text)" }}>*</span></label>
            <input id="team-name" data-testid="team-name-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：vteam开发团队" style={inputBase} />
            {nameError && <div data-testid="team-name-error" role="alert" style={{ marginTop: space.xs, fontSize: fontSize.sm, color: "var(--color-danger-text)" }}>{nameError}</div>}
          </div>
          <div style={{ display: "flex", flexDirection: "column" }}>
            <label htmlFor="team-desc" style={labelStyle}>团队描述</label>
            <textarea id="team-desc" data-testid="team-desc-input" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="团队职责与协作范围（可选）" style={{ ...inputBase, resize: "none", lineHeight: 1.6 }} />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: space.md }}>
            <span role="switch" aria-checked={reuseSession} data-testid="reuse-session-toggle" tabIndex={0} aria-label="会话复用" onClick={() => setReuseSession(!reuseSession)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setReuseSession(!reuseSession); } }} style={{ width: 40, height: 22, borderRadius: 11, border: "none", backgroundColor: reuseSession ? "var(--color-accent-text)" : neutral[300], position: "relative", flexShrink: 0, cursor: "pointer", transition: "background-color .2s" }}>
              <span style={{ position: "absolute", top: 2, left: reuseSession ? 20 : 2, width: 18, height: 18, borderRadius: "50%", backgroundColor: "var(--color-surface)", transition: "left .2s", boxShadow: shadow.sm }} />
            </span>
            <div style={{ display: "flex", flexDirection: "column" }}>
              <span style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[800] }}>复用会话</span>
              <span style={{ fontSize: fontSize.sm, color: neutral[500] }}>开启后跨任务复用会话历史，关闭则每任务开新会话</span>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: space.sm, padding: `${space.md}px ${space.lg}px`, borderRadius: radius.md, backgroundColor: neutral[50], border: `1px solid ${neutral[200]}`, fontSize: fontSize.sm, color: neutral[500], lineHeight: 1.6 }}>
            <span aria-hidden style={{ color: "var(--color-accent-text)", fontWeight: 700 }}>i</span>
            团队成员支持多实例（同一岗位可添加多个实例，别名与工作目录可独立配置）。
          </div>
        </section>

        {/* 右栏成员选择 */}
        <section className="team-create-aside" style={{ width: 340, flexShrink: 0, display: "flex", flexDirection: "column", gap: space.lg }}>
          <div style={{ padding: space.xl, borderRadius: radius.lg, backgroundColor: "var(--color-surface)", border: `1px solid ${neutral[200]}`, boxShadow: shadow.sm, display: "flex", flexDirection: "column", gap: space.md }}>
            <div style={{ display: "flex", gap: space.xs, padding: 3, borderRadius: radius.md, backgroundColor: neutral[100], border: `1px solid ${neutral[200]}` }}>
              {(["members", "roles"] as const).map((m) => (
                <button key={m} type="button" data-testid={`team-member-mode-${m}`} onClick={() => { setMode(m); setMainAgentError(null); setCreateError(null); }} style={{ flex: 1, padding: `${space.xs + 2}px ${space.sm}px`, border: "none", borderRadius: radius.sm, cursor: "pointer", fontFamily: fontFamily.body, fontSize: fontSize.sm, fontWeight: 600, backgroundColor: mode === m ? "var(--color-surface)" : "transparent", color: mode === m ? "var(--color-accent-text)" : neutral[500], boxShadow: mode === m ? shadow.sm : undefined }}>{m === "members" ? "从成员库选择" : "按岗位新建"}</button>
              ))}
            </div>
            <div style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900] }}>{mode === "members" ? "选择团队成员" : "按岗位新建成员"}</div>
            <div style={{ fontSize: fontSize.sm, color: neutral[500], lineHeight: 1.6 }}>{mode === "members" ? "从成员库勾选已有成员；成员可同时存在于多个群聊。" : "同一岗位可多实例（如 开发者-1 / 开发者-2），别名与工作目录可行内编辑。"}</div>
            {mode === "members" ? (
              <>
                {membersQuery.isPending ? (
                  <div data-testid="members-loading" style={{ fontSize: fontSize.sm, color: neutral[500] }}>成员加载中…</div>
                ) : membersQuery.isError ? (
                  <div data-testid="members-error" role="alert" style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
                    <span style={{ fontSize: fontSize.sm, color: "var(--color-danger-text)" }}>成员库加载失败</span>
                    <button type="button" onClick={() => membersQuery.refetch()} style={{ padding: `${space.sm}px ${space.lg}px`, borderRadius: radius.md, border: `1px solid ${neutral[200]}`, backgroundColor: "var(--color-surface)", color: neutral[600], cursor: "pointer", fontFamily: fontFamily.body }}>重试</button>
                  </div>
                ) : memberOptions.length === 0 ? (
                  <div style={{ fontSize: fontSize.sm, color: neutral[500], lineHeight: 1.6 }}>成员库还没有启用成员。可先在成员库新建，或切到「按岗位新建」。</div>
                ) : (
                  memberOptions.map((member) => {
                    const selected = selectedMemberIds.includes(member.id);
                    const roleKey = member.role?.key && (ROLE_KEYS as readonly string[]).includes(member.role.key) ? (member.role.key as RoleKey) : "developer";
                    return (
                      <button key={member.id} type="button" data-testid="member-option" data-member-id={member.id} aria-pressed={selected} onClick={() => toggleMember(member)} style={{ textAlign: "left", display: "flex", alignItems: "center", gap: space.sm, padding: `${space.sm}px ${space.md}px`, borderRadius: radius.md, border: `1px solid ${selected ? "var(--color-accent-text)" : neutral[200]}`, backgroundColor: selected ? "color-mix(in srgb, var(--color-primary) 8%, transparent)" : "var(--color-surface)", cursor: "pointer", fontFamily: fontFamily.body }}>
                        <AgentAvatar role={roleKey} size="sm" />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[800], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{member.name}</div>
                          <div style={{ fontSize: 12, color: neutral[500], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{member.role?.name ?? "成员"} · {member.agent?.name ?? "未绑 Agent"} · 已在 {member.groupCount} 个群</div>
                        </div>
                        <span aria-hidden style={{ width: 18, height: 18, borderRadius: radius.sm, border: `1.5px solid ${selected ? "var(--color-accent-text)" : neutral[300]}`, backgroundColor: selected ? "var(--color-accent-text)" : "var(--color-surface)", color: "#FFF", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 12, flexShrink: 0 }}>{selected ? "✓" : ""}</span>
                      </button>
                    );
                  })
                )}
                <a href="/members?new=1" target="_blank" rel="noreferrer" style={{ textAlign: "center", padding: `${space.sm}px ${space.md}px`, borderRadius: radius.md, border: `1.5px dashed ${neutral[300]}`, color: "var(--color-accent-text)", fontSize: fontSize.sm, fontWeight: 600, textDecoration: "none", fontFamily: fontFamily.body }}>＋ 新建成员（成员库）</a>
              </>
            ) : rolesQuery.isPending ? (
              <div data-testid="roles-loading" style={{ fontSize: fontSize.sm, color: neutral[500] }}>岗位加载中…</div>
            ) : rolesQuery.isError ? (
              <div data-testid="roles-error" role="alert" style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
                <span style={{ fontSize: fontSize.sm, color: "var(--color-danger-text)" }}>岗位加载失败</span>
                <button type="button" data-testid="roles-retry" onClick={() => rolesQuery.refetch()} style={{ padding: `${space.sm}px ${space.lg}px`, borderRadius: radius.md, border: `1px solid ${neutral[200]}`, backgroundColor: "var(--color-surface)", color: neutral[600], cursor: "pointer", fontFamily: fontFamily.body }}>重试</button>
              </div>
            ) : (
              roleItems.map((role) => (
                <RoleInstanceCard key={role.id} role={role} bindingLabel={bindingLabelOf(role)} instances={instancesByRole[role.id] ?? []} onToggleRole={handleToggleRole} onAddInstance={handleAddInstance} onRenameInstance={handleRename} onWorkDirChange={handleWorkDir} onRemoveInstance={handleRemove} />
              ))
            )}
          </div>

          <div style={{ padding: space.xl, borderRadius: radius.lg, backgroundColor: "var(--color-surface)", border: `1px solid ${neutral[200]}`, boxShadow: shadow.sm, display: "flex", flexDirection: "column", gap: space.md }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: fontSize.md, fontWeight: 600, color: neutral[700] }}>
              <span>已选成员</span>
              <span style={{ fontSize: fontSize.xs, color: neutral[500], fontWeight: 400 }}>{mode === "members" ? selectedMemberIds.length : allInstances.length} 个</span>
            </div>
            {(mode === "members" ? selectedMemberIds.length : allInstances.length) > 0 && <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>主 Agent（必选，单选 ★）：</div>}
            <div style={{ display: "flex", flexWrap: "wrap", gap: space.sm }}>
              {mode === "members"
                ? selectedMemberIds.map((id) => {
                    const member = memberOptions.find((m) => m.id === id);
                    if (!member) return null;
                    const isMain = mainMemberId === id;
                    return (
                      <button type="button" key={id} data-testid="selected-member" data-main={isMain ? "true" : "false"} aria-pressed={isMain} onClick={() => { setMainMemberId(id); setMainAgentError(null); }} style={{ display: "inline-flex", alignItems: "center", gap: space.xs, padding: `${space.xs - 1}px ${space.sm}px`, borderRadius: radius.pill, backgroundColor: isMain ? "var(--color-warn-bg)" : "color-mix(in srgb, var(--color-primary) 10%, transparent)", border: `1px solid ${isMain ? "#F59E0B" : "color-mix(in srgb, var(--color-primary) 35%, transparent)"}`, color: isMain ? "var(--color-warn-text)" : "var(--color-accent-text)", fontSize: fontSize.sm, fontWeight: 500, cursor: "pointer", fontFamily: fontFamily.body }}>
                        <span aria-hidden style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 16, height: 16, borderRadius: "50%", border: `1.5px solid ${isMain ? "#F59E0B" : neutral[300]}`, backgroundColor: isMain ? "#F59E0B" : "transparent", color: "#FFF", fontSize: 12 }}>{isMain ? "★" : ""}</span>
                        {member.name}
                        <span style={{ fontSize: 12, color: isMain ? "var(--color-warn-text)" : neutral[500] }}>{member.role?.name ?? "成员"}</span>
                        {isMain && <span style={{ fontSize: 12, fontWeight: 700, color: "var(--color-warn-text)" }}>主 Agent</span>}
                      </button>
                    );
                  })
                : allInstances.map((inst) => {
                    const palette = rolePaletteOf(inst.roleKey);
                    const isMain = mainAgentKey === inst.key;
                    return (
                      <button type="button" key={inst.key} data-testid="selected-member" data-main={isMain ? "true" : "false"} aria-pressed={isMain} onClick={() => { setMainAgentKey(inst.key); setMainAgentError(null); }} style={{ display: "inline-flex", alignItems: "center", gap: space.xs, padding: `${space.xs - 1}px ${space.sm}px`, borderRadius: radius.pill, backgroundColor: isMain ? "var(--color-warn-bg)" : palette.bg, border: `1px solid ${isMain ? "#F59E0B" : palette.border}`, color: isMain ? "var(--color-warn-text)" : palette.color, fontSize: fontSize.sm, fontWeight: 500, cursor: "pointer", fontFamily: fontFamily.body }}>
                        <span aria-hidden style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 16, height: 16, borderRadius: "50%", border: `1.5px solid ${isMain ? "#F59E0B" : neutral[300]}`, backgroundColor: isMain ? "#F59E0B" : "transparent", color: "#FFF", fontSize: 12 }}>{isMain ? "★" : ""}</span>
                        <span aria-hidden style={{ width: 6, height: 6, borderRadius: "50%", backgroundColor: palette.color }} />
                        {inst.alias}
                        {isMain && <span style={{ fontSize: 12, fontWeight: 700, color: "var(--color-warn-text)" }}>主 Agent</span>}
                      </button>
                    );
                  })}
              {(mode === "members" ? selectedMemberIds.length : allInstances.length) === 0 && <span style={{ fontSize: fontSize.sm, color: neutral[500] }}>{mode === "members" ? "尚未勾选成员" : "尚未选择成员"}</span>}
            </div>
            {mode === "members"
              ? mainMemberId && (
                  <div style={{ fontSize: fontSize.xs, color: "var(--color-warn-text)" }}>
                    ★ 已选主 Agent：{memberOptions.find((m) => m.id === mainMemberId)?.name}
                  </div>
                )
              : mainAgentKey && (
                  <div style={{ fontSize: fontSize.xs, color: "var(--color-warn-text)" }}>
                    ★ 已选主 Agent：{allInstances.find((i) => i.key === mainAgentKey)?.alias}
                  </div>
                )}
            {mainAgentError && (
              <div data-testid="team-main-agent-error" role="alert" style={{ fontSize: fontSize.xs, color: "var(--color-danger-text)" }}>
                {mainAgentError}
              </div>
            )}
          </div>

          {createError && (
            <div data-testid="team-create-error" role="alert" style={{ padding: `${space.md}px ${space.lg}px`, borderRadius: radius.md, backgroundColor: "rgba(239,68,68,0.10)", border: "1px solid rgba(239,68,68,0.22)", fontSize: fontSize.sm, color: "var(--color-danger-text)" }}>
              {createError}
            </div>
          )}
          {readOnlyView ? (
            <div
              data-testid="team-create-read-only-hint"
              style={{ width: "100%", padding: `${space.sm}px ${space.md}px`, borderRadius: radius.md, backgroundColor: "rgba(217,119,6,.10)", border: "1px solid rgba(217,119,6,.25)", color: "#B45309", fontSize: fontSize.sm, textAlign: "center", fontFamily: fontFamily.body }}
            >
              当前为管理员只读视图「{readOnlyView.name}」，不可创建团队。请先退出只读视图或切换回可写空间。
            </div>
          ) : null}
          <button type="button" data-testid="create-team-submit" disabled={createMutation.isPending || !!readOnlyView} onClick={handleCreate} style={{ width: "100%", padding: `${space.md + 2}px ${space.lg}px`, borderRadius: radius.md, border: "none", backgroundColor: "var(--color-brand-fill)", color: "#FFF", fontSize: fontSize.lg, fontWeight: 600, cursor: createMutation.isPending || readOnlyView ? "not-allowed" : "pointer", opacity: createMutation.isPending || readOnlyView ? 0.5 : 1, boxShadow: "0 6px 16px color-mix(in srgb, var(--color-primary) 30%, transparent)", fontFamily: fontFamily.body }}>
            {createMutation.isPending ? "创建中…" : "创建团队"}
          </button>
        </section>
      </div>
    </div>
  );
}
