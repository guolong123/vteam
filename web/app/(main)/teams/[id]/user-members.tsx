/**
 * 团队用户成员管理（极简）
 * =============================================
 * 独立于 Agent 成员区（MemberRow）：用户成员是团队级概念，
 * 仅展示 TeamDto.userMembers（id/userId/role/joinedAt/user）+ 按用户选择添加/移除。
 * 无邀请/审批流；失败行内展示，不做路由跳转。
 */
import { useMemo, useState, type CSSProperties } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useAuthStore } from "@/lib/stores/authStore";
import { isPlatformAdmin } from "@/lib/permissions";
import { isApiError } from "@/lib/errors";
import { teamsApi, type TeamUserMemberDto } from "@/src/api/teams";
import { fontFamily, fontSize, neutral, radius, shadow, space } from "@/src/theme/tokens";
import { Icon } from "@/src/components/ui/icon";

/**
 * `GET /users` 条目（只取选择器需要的字段）。
 *
 * 该端点由租户中间件按**当前空间**过滤，所以下拉里天然只有本空间成员
 * （「列出命名空间下的所有成员」）。
 */
const baseFont: CSSProperties = { fontFamily: fontFamily.body };

const umCss = `
.um-field { transition: border-color .15s ease, box-shadow .15s ease; }
.um-field:hover { border-color: var(--color-neutral-300); }
.um-field:focus {
  outline: none;
  border-color: var(--color-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-primary) 14%, transparent);
}
.um-row { transition: background-color .15s ease; }
.um-row:hover { background-color: var(--color-neutral-50); }
.um-remove { transition: color .15s ease, background-color .15s ease; }
.um-remove:hover:not(:disabled) {
  color: var(--color-danger-text);
  background-color: var(--color-danger-soft);
}
`;

interface WorkspaceUserItem {
  id: string;
  username: string;
  displayName: string;
  roleId: string;
  enabled: boolean;
}

interface WorkspaceUsersResponse {
  items: WorkspaceUserItem[];
  total: number;
}

function UserMemberRow({
  member,
  onRemove,
  removing,
  first,
}: {
  member: TeamUserMemberDto;
  onRemove: () => void;
  removing: boolean;
  first: boolean;
}) {
  return (
    <div
      data-testid="user-member-row"
      data-user-id={member.userId}
      className="um-row"
      style={{
        display: "flex",
        alignItems: "center",
        gap: space.md,
        padding: `${space.sm + 2}px ${space.lg}px`,
        borderTop: first ? "none" : `1px solid ${neutral[100]}`,
        backgroundColor: "transparent",
        ...baseFont,
      }}
    >
      <span
        aria-hidden
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 28,
          height: 28,
          borderRadius: "50%",
          backgroundColor: neutral[100],
          color: neutral[600],
          fontSize: fontSize.xs,
          fontWeight: 700,
          flexShrink: 0,
          fontFamily: fontFamily.body,
        }}
      >
        {(
          member.user?.displayName ||
          member.user?.username ||
          member.userId
        )
          .slice(0, 1)
          .toUpperCase()}
      </span>
      <span
        data-testid="user-member-id"
        style={{
          fontSize: fontSize.md,
          fontWeight: 500,
          color: neutral[800],
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          flex: 1,
          minWidth: 0,
          fontFamily: fontFamily.body,
        }}
      >
        {member.user
          ? `${member.user.displayName || member.user.username}（${member.user.username}）`
          : member.userId}
      </span>
      <span
        data-testid="user-member-role"
        style={{
          fontSize: fontSize.xs,
          color: neutral[600],
          backgroundColor: neutral[100],
          border: `1px solid ${neutral[200]}`,
          padding: "1px 8px",
          borderRadius: radius.pill,
          lineHeight: 1.5,
          whiteSpace: "nowrap",
          flexShrink: 0,
        }}
      >
        {member.role}
      </span>
      <span
        data-testid="user-member-joined"
        style={{ fontSize: fontSize.xs, color: neutral[500], whiteSpace: "nowrap", flexShrink: 0 }}
      >
        {new Date(member.joinedAt).toLocaleString("zh-CN", {
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        })}
      </span>
      <button
        type="button"
        data-testid="user-member-remove"
        data-user-id={member.userId}
        disabled={removing}
        onClick={onRemove}
        title="移除用户成员"
        aria-label={`移除用户成员 ${member.user?.displayName || member.userId}`}
        className="um-remove"
        style={{
          width: 26,
          height: 26,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          border: "none",
          borderRadius: radius.sm,
          background: "transparent",
          color: neutral[500],
          cursor: removing ? "default" : "pointer",
          padding: 0,
          fontSize: fontSize.sm,
          fontFamily: fontFamily.body,
          flexShrink: 0,
          opacity: removing ? 0.5 : 1,
        }}
      >
        ✕
      </button>
    </div>
  );
}

export function UserMembersSection({
  teamId,
  members,
}: {
  teamId: string;
  members: TeamUserMemberDto[];
}) {
  const queryClient = useQueryClient();
  const viewer = useAuthStore((st) => st.user);
  const canInvite = isPlatformAdmin(viewer?.permissions);
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState("");
  const [error, setError] = useState<string | null>(null);
  // 邀请链接（HMAC 签名 token，7 天有效；无表迁移）
  const [invite, setInvite] = useState<{ url: string; expiresAt: string } | null>(null);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [inviteCopied, setInviteCopied] = useState(false);

  /**
   * 当前空间的用户清单（`GET /users` 由租户中间件按空间过滤）。
   * 供「选择用户」下拉使用——此前只能手输用户 ID，用户根本不知道别人的 ID 是什么。
   */
  const usersQuery = useQuery({
    queryKey: ["workspace-users"],
    queryFn: () =>
      api.get<WorkspaceUsersResponse>("/users", {
        query: { page: 1, pageSize: 200 },
      }),
    staleTime: 60_000,
  });

  /** 下拉候选：排除已在团队里的用户（避免选了必报「已是团队成员」）。 */
  const candidates = useMemo(() => {
    const joined = new Set(members.map((m) => m.userId));
    return (usersQuery.data?.items ?? []).filter((u) => !joined.has(u.id));
  }, [usersQuery.data, members]);

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["team", teamId] });
    queryClient.invalidateQueries({ queryKey: ["teams"] });
  };

  const addMutation = useMutation({
    mutationFn: () =>
      teamsApi.addUserMember(teamId, {
        userId: userId.trim(),
        role: role.trim() || undefined,
      }),
  });
  const removeMutation = useMutation({
    mutationFn: (targetUserId: string) => teamsApi.removeUserMember(teamId, targetUserId),
  });

  const handleAdd = async () => {
    if (!userId.trim()) {
      setError("用户 ID 不能为空");
      return;
    }
    setError(null);
    try {
      await addMutation.mutateAsync();
      setUserId("");
      setRole("");
      invalidate();
    } catch (err) {
      setError(isApiError(err) ? err.message : "添加失败");
    }
  };

  const handleRemove = (targetUserId: string) => {
    setError(null);
    removeMutation.mutate(targetUserId, {
      onSuccess: invalidate,
      onError: (err) => setError(isApiError(err) ? err.message : "移除失败"),
    });
  };

  const generateInvite = async () => {
    setInviteError(null);
    setInviteBusy(true);
    setInviteCopied(false);
    try {
      const res = await teamsApi.createInviteLink(teamId);
      const fullUrl = `${window.location.origin}${res.url}`;
      setInvite({ url: fullUrl, expiresAt: res.expiresAt });
    } catch (err) {
      setInviteError(isApiError(err) ? err.message : "生成邀请链接失败");
    } finally {
      setInviteBusy(false);
    }
  };

  const copyInvite = async () => {
    if (!invite) return;
    try {
      await navigator.clipboard.writeText(invite.url);
      setInviteCopied(true);
      setTimeout(() => setInviteCopied(false), 2000);
    } catch {
      setInviteError("复制失败，请手动选中链接复制");
    }
  };

  return (
    <section
      data-testid="user-members-section"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: space.md,
        padding: `${space.lg}px ${space.xl}px`,
        borderRadius: radius.lg,
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[200]}`,
        boxShadow: shadow.sm,
        ...baseFont,
      }}
    >
      <style>{umCss}</style>
      <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
        <div style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900] }}>用户成员</div>
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            height: 20,
            padding: "0 7px",
            borderRadius: radius.pill,
            backgroundColor: neutral[100],
            border: `1px solid ${neutral[200]}`,
            fontSize: fontSize.xs,
            color: neutral[500],
          }}
        >
          {members.length} 人
        </span>
        <span style={{ flex: 1 }} />
        <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
          独立于 Agent 席位，用于团队成员权限与 MCP 固定身份
        </span>
      </div>

      {canInvite && (
      <div
        data-testid="user-member-add-panel"
        style={{
          display: "flex",
          gap: space.md,
          alignItems: "flex-end",
          flexWrap: "wrap",
          padding: `${space.md}px 0`,
          borderRadius: 0,
          backgroundColor: "transparent",
          borderTop: `1px solid ${neutral[100]}`,
          borderBottom: `1px solid ${neutral[100]}`,
          boxShadow: "none",
          ...baseFont,
        }}
      >
        <div style={{ flex: 2, minWidth: 240, display: "flex", flexDirection: "column", gap: 4 }}>
          <label
            htmlFor="user-member-userid-select"
            style={{ fontSize: fontSize.xs, fontWeight: 500, color: neutral[500] }}
          >
            选择用户
          </label>
          <select
            id="user-member-userid-select"
            data-testid="user-member-userid-select"
            className="um-field"
            value={userId}
            onChange={(e) => setUserId(e.target.value)}
            aria-label="选择用户"
            disabled={usersQuery.isLoading}
            style={{
              width: "100%",
              height: 36,
              padding: "0 10px",
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              fontSize: fontSize.sm,
              color: neutral[800],
              fontFamily: fontFamily.body,
              cursor: usersQuery.isLoading ? "default" : "pointer",
            }}
          >
            <option value="">
              {usersQuery.isLoading
                ? "加载用户中…"
                : candidates.length === 0
                  ? "本空间没有可添加的用户"
                  : "请选择用户…"}
            </option>
            {candidates.map((u) => (
              <option key={u.id} value={u.id}>
                {u.displayName || u.username}（{u.username}）
                {u.enabled ? "" : " · 已禁用"}
              </option>
            ))}
          </select>
          {usersQuery.isError && (
            <span
              data-testid="user-member-users-error"
              style={{ fontSize: fontSize.xs, color: "var(--color-danger-text)" }}
            >
              用户列表加载失败，请刷新重试
            </span>
          )}
        </div>
        <div style={{ flex: 1, minWidth: 140, display: "flex", flexDirection: "column", gap: 4 }}>
          <label style={{ fontSize: fontSize.xs, fontWeight: 500, color: neutral[500] }}>
            角色（可选）
          </label>
          <input
            data-testid="user-member-role-input"
            className="um-field"
            value={role}
            onChange={(e) => setRole(e.target.value)}
            placeholder="默认 member"
            aria-label="用户角色"
            style={{
              width: "100%",
              height: 36,
              boxSizing: "border-box",
              padding: "0 10px",
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              fontSize: fontSize.sm,
              color: neutral[800],
              fontFamily: fontFamily.body,
            }}
          />
        </div>
        <button
          type="button"
          data-testid="user-member-add-confirm"
          disabled={addMutation.isPending}
          onClick={handleAdd}
          className="team-btn-primary"
          style={{
            height: 36,
            padding: "0 16px",
            borderRadius: radius.md,
            border: "none",
            backgroundColor: "var(--color-primary)",
            color: "#FFF",
            fontSize: fontSize.sm,
            fontWeight: 600,
            cursor: addMutation.isPending ? "default" : "pointer",
            opacity: addMutation.isPending ? 0.6 : 1,
            fontFamily: fontFamily.body,
            alignSelf: "flex-end",
            whiteSpace: "nowrap",
          }}
        >
          {addMutation.isPending ? "添加中…" : "确认添加"}
        </button>
      </div>
      )}

      {canInvite && (
        <div
          data-testid="team-invite-panel"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: space.xs,
            padding: `${space.sm}px 0`,
            borderTop: `1px solid ${neutral[100]}`,
            borderBottom: `1px solid ${neutral[100]}`,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
            <span style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6 }}>
              邀请链接：新成员打开链接并登录后自动加入团队（7 天有效）
            </span>
            <span style={{ flex: 1 }} />
            <button
              type="button"
              data-testid="team-invite-generate"
              disabled={inviteBusy}
              onClick={() => void generateInvite()}
              style={{
                padding: "4px 10px",
                borderRadius: radius.md,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                color: "var(--color-accent-text)",
                fontSize: fontSize.xs,
                fontWeight: 600,
                cursor: inviteBusy ? "default" : "pointer",
                opacity: inviteBusy ? 0.6 : 1,
                fontFamily: fontFamily.body,
                whiteSpace: "nowrap",
              }}
            >
              {inviteBusy ? "生成中…" : invite ? "重新生成邀请链接" : "生成邀请链接"}
            </button>
          </div>
          {inviteError && (
            <span data-testid="team-invite-error" role="alert" style={{ fontSize: fontSize.xs, color: "var(--color-danger-text)" }}>
              {inviteError}
            </span>
          )}
          {invite && (
            <div style={{ display: "flex", gap: space.xs, alignItems: "center" }}>
              <input
                readOnly
                data-testid="team-invite-url"
                aria-label="邀请链接"
                value={invite.url}
                onFocus={(e) => e.currentTarget.select()}
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: 32,
                  boxSizing: "border-box",
                  padding: "0 8px",
                  borderRadius: radius.md,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: neutral[50],
                  color: neutral[700],
                  fontSize: fontSize.xs,
                  fontFamily: fontFamily.mono,
                }}
              />
              <button
                type="button"
                data-testid="team-invite-copy"
                onClick={() => void copyInvite()}
                style={{
                  height: 32,
                  padding: "0 12px",
                  borderRadius: radius.md,
                  border: "none",
                  backgroundColor: "var(--color-primary)",
                  color: "#FFF",
                  fontSize: fontSize.xs,
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: fontFamily.body,
                  whiteSpace: "nowrap",
                }}
              >
                {inviteCopied ? "已复制" : "复制"}
              </button>
            </div>
          )}
        </div>
      )}

      {error && (
        <div
          data-testid="user-member-error"
          role="alert"
          style={{
            padding: `${space.md}px ${space.lg}px`,
            borderRadius: radius.md,
            backgroundColor: "var(--color-danger-soft)",
            border: "1px solid color-mix(in srgb, var(--color-danger-text) 24%, transparent)",
            color: "var(--color-danger-text)",
            fontSize: fontSize.sm,
          }}
        >
          {error}
        </div>
      )}

      {members.length === 0 ? (
        <div
          data-testid="user-members-empty"
          style={{
            padding: `${space.xl}px`,
            borderRadius: 0,
            backgroundColor: "transparent",
            borderTop: `1px solid ${neutral[100]}`,
            borderBottom: `1px solid ${neutral[100]}`,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: space.sm,
            textAlign: "center",
            color: neutral[500],
            fontSize: fontSize.md,
          }}
        >
          <Icon name="users" size={22} style={{ color: neutral[500] }} />
          <span>暂无用户成员，可在上方选择用户后添加</span>
        </div>
      ) : (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            borderTop: `1px solid ${neutral[100]}`,
          }}
        >
          {members.map((m, idx) => (
            <UserMemberRow
              key={m.id}
              member={m}
              first={idx === 0}
              removing={removeMutation.isPending}
              onRemove={() => handleRemove(m.userId)}
            />
          ))}
        </div>
      )}
    </section>
  );
}
