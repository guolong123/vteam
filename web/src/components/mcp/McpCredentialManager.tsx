"use client";

/**
 * 通用凭证管理（Web 顶层「凭证」Tab：技能 / 工具 / 凭证）。
 *
 * 在原有 MCP 凭证基础上扩展：
 * - 类型：mcp（MCP 凭证，可绑定 MCP server 模板变量）/ generic（普通凭证）；
 * - 定义属性：名称、类型、说明、扩展属性（JSON KV）、查看权限（默认主 Agent）；
 * - 值按主体配置（personal / workspace / platform），列表只显示脱敏 fingerprint；
 * - 新建/编辑定义走弹窗，删除走 ConfirmDialog。
 */
import { useEffect, useState, type CSSProperties } from "react";
import {
  credentialsApi,
  type CredentialType,
  type CredentialViewPolicy,
  type McpCredentialDto,
  type McpCredentialScope,
  type McpCredentialValueDto,
  type CreateMcpCredentialPayload,
  type UpdateMcpCredentialPayload,
} from "@/src/api/mcp-credentials";
import { isApiError } from "@/lib/errors";
import { ConfirmDialog, DateTimePicker } from "@/src/components/ui";
import {
  fontFamily,
  fontSize,
  neutral,
  radius,
  shadow,
  space,
} from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

const inputStyle: CSSProperties = {
  ...baseFont,
  width: "100%",
  boxSizing: "border-box",
  padding: `${space.sm}px ${space.md}px`,
  borderRadius: radius.md,
  border: `1px solid ${neutral[200]}`,
  backgroundColor: "var(--color-surface)",
  color: neutral[900],
  fontSize: fontSize.sm,
  outline: "none",
};

const buttonStyle: CSSProperties = {
  ...baseFont,
  padding: `${space.xs}px ${space.md}px`,
  borderRadius: radius.md,
  border: `1px solid ${neutral[200]}`,
  backgroundColor: "var(--color-surface)",
  color: neutral[700],
  fontSize: fontSize.sm,
  cursor: "pointer",
};

const primaryButtonStyle: CSSProperties = {
  ...buttonStyle,
  backgroundColor: "var(--color-accent-soft)",
  borderColor: "var(--color-accent-text)",
  color: "var(--color-accent-text)",
  fontWeight: 600,
};

const cardStyle: CSSProperties = {
  position: "relative",
  width: 560,
  maxWidth: "calc(100% - 48px)",
  maxHeight: "80vh",
  overflowY: "auto",
  display: "flex",
  flexDirection: "column",
  gap: space.lg,
  padding: space.xl,
  borderRadius: radius.lg,
  backgroundColor: "var(--color-surface)",
  border: `1px solid ${neutral[200]}`,
  boxShadow: shadow.lg,
  ...baseFont,
};

const modalHostStyle: CSSProperties = {
  position: "absolute",
  inset: 0,
  zIndex: 60,
  display: "flex",
  alignItems: "flex-start",
  justifyContent: "center",
  paddingTop: "4%",
};

function scopeLabel(scope: string): string {
  if (scope === "personal") return "个人";
  if (scope === "workspace") return "空间共享";
  if (scope === "platform") return "平台";
  return scope;
}

function typeLabel(type: string): string {
  if (type === "generic") return "普通凭证";
  if (type === "mcp") return "MCP 凭证";
  return type;
}

function viewPolicyLabel(policy: string): string {
  if (policy === "main_agent") return "主 Agent";
  if (policy === "owner") return "创建者";
  if (policy === "admins") return "管理员";
  if (policy === "members") return "团队成员";
  return policy;
}

const typeTone: Record<string, { color: string; bg: string; border: string }> = {
  mcp: { color: "var(--color-primary)", bg: "color-mix(in srgb, var(--color-primary) 10%, transparent)", border: "color-mix(in srgb, var(--color-primary) 25%, transparent)" },
  generic: { color: "#B45309", bg: "rgba(180,83,9,0.10)", border: "rgba(180,83,9,0.25)" },
};

const scopeTone: Record<string, { color: string; bg: string; border: string }> = {
  personal: { color: "#7C3AED", bg: "rgba(124,58,237,0.10)", border: "rgba(124,58,237,0.25)" },
  workspace: { color: "var(--color-primary)", bg: "color-mix(in srgb, var(--color-primary) 10%, transparent)", border: "color-mix(in srgb, var(--color-primary) 25%, transparent)" },
  platform: { color: "#B45309", bg: "rgba(180,83,9,0.10)", border: "rgba(180,83,9,0.25)" },
};

function errText(err: unknown, fallback: string): string {
  return isApiError(err) ? err.message : fallback;
}

function Badge({
  label,
  tone,
}: {
  label: string;
  tone?: { color: string; bg: string; border: string };
}) {
  const t = tone ?? {
    color: neutral[600],
    bg: neutral[100],
    border: neutral[200],
  };
  return (
    <span
      style={{
        fontSize: fontSize.xs,
        color: t.color,
        backgroundColor: t.bg,
        border: `1px solid ${t.border}`,
        borderRadius: radius.pill,
        padding: "0 7px",
        whiteSpace: "nowrap",
      }}
    >
      {label}
    </span>
  );
}

function ScopeBadge({ scope }: { scope: string }) {
  return <Badge label={scopeLabel(scope)} tone={scopeTone[scope]} />;
}

function attrsToRows(
  attributes: Record<string, unknown> | null | undefined,
): Array<{ key: string; value: string }> {
  if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) {
    return [];
  }
  return Object.entries(attributes).map(([key, value]) => ({
    key,
    value: typeof value === "string" ? value : JSON.stringify(value),
  }));
}

function rowsToAttrs(
  rows: Array<{ key: string; value: string }>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    out[key] = row.value;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 新建 / 编辑定义                                                      */
/* ------------------------------------------------------------------ */

function DefinitionFormModal({
  editing,
  submitting,
  error,
  onClose,
  onSubmit,
}: {
  editing: McpCredentialDto | null;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (payload: CreateMcpCredentialPayload | UpdateMcpCredentialPayload) => void;
}) {
  const [type, setType] = useState<CredentialType>(
    (editing?.type as CredentialType) ?? "mcp",
  );
  const [name, setName] = useState(editing?.name ?? "");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [viewPolicy, setViewPolicy] = useState<CredentialViewPolicy>(
    (editing?.viewPolicy as CredentialViewPolicy) ?? "main_agent",
  );
  const [attrRows, setAttrRows] = useState<Array<{ key: string; value: string }>>(
    () => attrsToRows(editing?.attributes),
  );

  const submit = () => {
    const attrs = rowsToAttrs(attrRows);
    const hasAttrs = Object.keys(attrs).length > 0;
    if (editing) {
      const payload: UpdateMcpCredentialPayload = {
        name: name.trim(),
        description: description.trim() ? description.trim() : null,
        viewPolicy,
        attributes: hasAttrs ? attrs : null,
      };
      onSubmit(payload);
      return;
    }
    const payload: CreateMcpCredentialPayload = {
      name: name.trim(),
      type,
      viewPolicy,
      ...(description.trim() ? { description: description.trim() } : {}),
      ...(hasAttrs ? { attributes: attrs } : {}),
    };
    onSubmit(payload);
  };

  return (
    <div data-testid="mcp-credential-form-modal" style={modalHostStyle}>
      <div
        aria-hidden
        onClick={onClose}
        style={{ position: "absolute", inset: 0, backgroundColor: "rgba(15,23,42,.32)" }}
      />
      <div style={{ ...cardStyle, width: 540 }}>
        <div style={{ fontSize: fontSize.xl, fontWeight: 600, color: neutral[900] }}>
          {editing ? "编辑凭证" : "新建凭证"}
        </div>
        <div style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6 }}>
          先创建凭证定义（类型 / 名称 / 说明 / 属性 / 查看权限），再在定义下为个人、空间或平台配置具体的值。
        </div>
        {!editing && (
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: fontSize.xs, color: neutral[500] }}>
            凭证类型
            <select
              data-testid="credential-type-select"
              style={inputStyle}
              value={type}
              onChange={(e) => setType(e.target.value as CredentialType)}
            >
              <option value="mcp">MCP 凭证（可绑定 MCP server 模板变量）</option>
              <option value="generic">普通凭证（通用密钥/令牌）</option>
            </select>
          </label>
        )}
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: fontSize.xs, color: neutral[500] }}>
          名称
          <input
            data-testid="mcp-credential-name-input"
            style={{ ...inputStyle, fontFamily: fontFamily.mono }}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="如 ketadb_token"
            spellCheck={false}
          />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: fontSize.xs, color: neutral[500] }}>
          说明（可选）
          <input
            data-testid="credential-description-input"
            style={inputStyle}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="用途备注"
          />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: fontSize.xs, color: neutral[500] }}>
          查看权限（查看明文）
          <select
            data-testid="credential-view-policy-select"
            style={inputStyle}
            value={viewPolicy}
            onChange={(e) => setViewPolicy(e.target.value as CredentialViewPolicy)}
          >
            <option value="main_agent">主 Agent（默认）</option>
            <option value="owner">创建者</option>
            <option value="admins">管理员</option>
            <option value="members">团队成员</option>
          </select>
        </label>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
            扩展属性（可选，键值对，如 usage / tags）
          </div>
          {attrRows.map((row, idx) => (
            <div key={idx} style={{ display: "flex", gap: space.xs }}>
              <input
                data-testid={`credential-attribute-key-${idx}`}
                style={{ ...inputStyle, flex: 1 }}
                value={row.key}
                placeholder="属性名"
                onChange={(e) =>
                  setAttrRows((prev) =>
                    prev.map((r, i) =>
                      i === idx ? { ...r, key: e.target.value } : r,
                    ),
                  )
                }
              />
              <input
                data-testid={`credential-attribute-value-${idx}`}
                style={{ ...inputStyle, flex: 2 }}
                value={row.value}
                placeholder="属性值"
                onChange={(e) =>
                  setAttrRows((prev) =>
                    prev.map((r, i) =>
                      i === idx ? { ...r, value: e.target.value } : r,
                    ),
                  )
                }
              />
              <button
                type="button"
                style={{ ...buttonStyle, padding: "2px 8px", color: "#B91C1C" }}
                onClick={() =>
                  setAttrRows((prev) => prev.filter((_, i) => i !== idx))
                }
              >
                删除
              </button>
            </div>
          ))}
          <button
            type="button"
            data-testid="credential-add-attribute"
            style={{ ...buttonStyle, alignSelf: "flex-start" }}
            onClick={() => setAttrRows((prev) => [...prev, { key: "", value: "" }])}
          >
            ＋ 添加属性
          </button>
        </div>
        {error && (
          <div style={{ padding: `${space.sm}px ${space.md}px`, borderRadius: radius.md, backgroundColor: "rgba(239,68,68,.08)", color: "#B91C1C", fontSize: fontSize.sm }}>
            {error}
          </div>
        )}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: space.sm }}>
          <button type="button" style={buttonStyle} onClick={onClose} disabled={submitting}>
            取消
          </button>
          <button
            type="button"
            data-testid="mcp-credential-form-submit"
            style={primaryButtonStyle}
            disabled={submitting || !name.trim()}
            onClick={submit}
          >
            {submitting ? "保存中…" : editing ? "保存" : "新建"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 配置值                                                              */
/* ------------------------------------------------------------------ */

function ValueConfigModal({
  definition,
  onClose,
  onChanged,
}: {
  definition: McpCredentialDto;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [values, setValues] = useState<McpCredentialValueDto[]>([]);
  const [hiddenPersonal, setHiddenPersonal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [scope, setScope] = useState<McpCredentialScope>("personal");
  const [value, setValue] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<McpCredentialValueDto | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await credentialsApi.listValues(definition.id);
      setValues(res.items);
      setHiddenPersonal(res.hiddenPersonal);
    } catch (err) {
      setError(errText(err, "加载凭证值失败"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [definition.id]);

  const save = async () => {
    if (!value) return;
    setSubmitting(true);
    setError(null);
    try {
      await credentialsApi.setValue(definition.id, {
        scope,
        value,
        ...(expiresAt ? { expiresAt: new Date(expiresAt).toISOString() } : {}),
      });
      setValue("");
      setExpiresAt("");
      await load();
      onChanged();
    } catch (err) {
      setError(errText(err, "保存失败"));
    } finally {
      setSubmitting(false);
    }
  };

  const remove = async () => {
    if (!deleteTarget) return;
    setSubmitting(true);
    setError(null);
    try {
      await credentialsApi.removeValue(definition.id, deleteTarget.id);
      setDeleteTarget(null);
      await load();
      onChanged();
    } catch (err) {
      setError(errText(err, "删除失败"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div data-testid="mcp-credential-value-modal" style={modalHostStyle}>
      <div
        aria-hidden
        onClick={onClose}
        style={{ position: "absolute", inset: 0, backgroundColor: "rgba(15,23,42,.32)" }}
      />
      <div style={{ ...cardStyle, width: 620 }}>
        <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
          <div style={{ fontSize: fontSize.xl, fontWeight: 600, color: neutral[900] }}>
            配置值
          </div>
          <code style={{ fontFamily: fontFamily.mono, fontSize: fontSize.sm, color: neutral[500] }}>
            {definition.name}
          </code>
          <Badge label={typeLabel(definition.type)} tone={typeTone[definition.type]} />
          <span style={{ flex: 1 }} />
          <button type="button" style={buttonStyle} onClick={onClose}>
            关闭
          </button>
        </div>

        {error && (
          <div style={{ padding: `${space.sm}px ${space.md}px`, borderRadius: radius.md, backgroundColor: "rgba(239,68,68,.08)", color: "#B91C1C", fontSize: fontSize.sm }}>
            {error}
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
          <div style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[800] }}>
            已有值
          </div>
          {loading ? (
            <div style={{ fontSize: fontSize.sm, color: neutral[500] }}>加载中…</div>
          ) : values.length === 0 ? (
            <div style={{ fontSize: fontSize.sm, color: neutral[500] }}>还没有配置任何值</div>
          ) : (
            values.map((v) => (
              <div
                key={v.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: space.sm,
                  padding: `${space.sm}px ${space.md}px`,
                  borderRadius: radius.md,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: "var(--color-neutral-50)",
                  fontSize: fontSize.xs,
                  color: neutral[600],
                }}
              >
                <ScopeBadge scope={v.scope} />
                <span style={{ fontFamily: fontFamily.mono }}>{v.fingerprint}</span>
                {v.mine && <span style={{ color: "var(--color-primary)" }}>我的</span>}
                {v.expiresAt && (
                  <span>过期：{new Date(v.expiresAt).toLocaleString()}</span>
                )}
                {!v.enabled && <span style={{ color: "#B91C1C" }}>已停用</span>}
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  style={{ ...buttonStyle, padding: "2px 8px", color: "#B91C1C" }}
                  onClick={() => setDeleteTarget(v)}
                >
                  删除
                </button>
              </div>
            ))
          )}
          {hiddenPersonal > 0 && (
            <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
              另有 {hiddenPersonal} 条他人的个人值（不可见）
            </div>
          )}
        </div>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: space.sm,
            padding: space.md,
            borderRadius: radius.md,
            border: `1px dashed ${neutral[200]}`,
          }}
        >
          <div style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[800] }}>
            新增 / 轮换值
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "160px 1fr", gap: space.sm }}>
            <select
              data-testid="mcp-value-scope-select"
              style={inputStyle}
              value={scope}
              onChange={(e) => setScope(e.target.value as McpCredentialScope)}
            >
              <option value="personal">个人（我自己）</option>
              <option value="workspace">空间共享</option>
              <option value="platform">平台</option>
            </select>
            <input
              data-testid="mcp-value-input"
              style={{ ...inputStyle, fontFamily: fontFamily.mono }}
              type="password"
              placeholder="凭证值（write-only）"
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          </div>
          <div style={{ display: "flex", gap: space.sm, alignItems: "flex-end" }}>
            <label
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 4,
                flex: 1,
                fontSize: fontSize.xs,
                color: neutral[500],
              }}
            >
              过期时间（可选）
              <DateTimePicker
                testid="mcp-value-expires-input"
                value={expiresAt}
                onChange={setExpiresAt}
              />
            </label>
            <button
              type="button"
              data-testid="mcp-value-save"
              style={primaryButtonStyle}
              disabled={submitting || !value}
              onClick={() => void save()}
            >
              {submitting ? "保存中…" : "保存值"}
            </button>
          </div>
        </div>

        <ConfirmDialog
          open={deleteTarget !== null}
          testid="mcp-value-delete"
          title={`删除 ${deleteTarget ? scopeLabel(deleteTarget.scope) : ""} 凭证值`}
          description="删除后无法恢复；调用方将失去该主体的凭证。"
          confirmLabel="删除"
          submitting={submitting}
          onClose={() => setDeleteTarget(null)}
          onConfirm={() => void remove()}
        />
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 主面板                                                              */
/* ------------------------------------------------------------------ */

type TypeFilter = "all" | CredentialType;

const FILTERS: Array<{ key: TypeFilter; label: string }> = [
  { key: "all", label: "全部" },
  { key: "mcp", label: "MCP 凭证" },
  { key: "generic", label: "普通凭证" },
];

export function McpCredentialManager({
  open,
  onClose,
  inline = false,
  hideHeading = false,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  inline?: boolean;
  /** 顶层 Tab 嵌入时隐藏组件内「凭证」标题与说明（页面列表头已提供） */
  hideHeading?: boolean;
  /** 创建/编辑/删除成功后通知外部刷新计数 */
  onChanged?: () => void;
}) {
  const [items, setItems] = useState<McpCredentialDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [formOpen, setFormOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<McpCredentialDto | null>(null);
  const [valueTarget, setValueTarget] = useState<McpCredentialDto | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<McpCredentialDto | null>(null);

  const load = async (filter: TypeFilter = typeFilter) => {
    setLoading(true);
    setError(null);
    try {
      setItems(await credentialsApi.list(filter === "all" ? undefined : filter));
    } catch (err) {
      setError(errText(err, "加载凭证失败"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open && !inline) return;
    void load();
    setFormOpen(false);
    setEditTarget(null);
    setValueTarget(null);
    setDeleteTarget(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, inline]);

  useEffect(() => {
    if (!open && !inline) return;
    void load(typeFilter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typeFilter]);

  if (!open && !inline) return null;

  const submitForm = async (
    payload: CreateMcpCredentialPayload | UpdateMcpCredentialPayload,
  ) => {
    setSubmitting(true);
    setFormError(null);
    try {
      if (editTarget) {
        await credentialsApi.update(
          editTarget.id,
          payload as UpdateMcpCredentialPayload,
        );
      } else {
        await credentialsApi.create(payload as CreateMcpCredentialPayload);
      }
      setFormOpen(false);
      setEditTarget(null);
      await load();
      onChanged?.();
    } catch (err) {
      setFormError(errText(err, "保存失败"));
    } finally {
      setSubmitting(false);
    }
  };

  const remove = async () => {
    if (!deleteTarget) return;
    setSubmitting(true);
    setError(null);
    try {
      await credentialsApi.remove(deleteTarget.id);
      setDeleteTarget(null);
      await load();
      onChanged?.();
    } catch (err) {
      setError(errText(err, "删除失败"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-testid="mcp-credential-inline"
      style={{ position: "relative", display: "flex", flexDirection: "column", gap: space.lg }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
        {!hideHeading && (
          <div style={{ fontSize: fontSize.xl, fontWeight: 600, color: neutral[900] }}>
            凭证
          </div>
        )}
        <div
          data-testid="credential-type-filter"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 2,
            padding: 2,
            borderRadius: radius.md,
            backgroundColor: neutral[100],
            border: `1px solid ${neutral[200]}`,
          }}
        >
          {FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              data-testid={`credential-filter-${f.key}`}
              onClick={() => setTypeFilter(f.key)}
              style={{
                ...baseFont,
                padding: "2px 10px",
                borderRadius: radius.sm,
                border: "none",
                cursor: "pointer",
                fontSize: fontSize.xs,
                fontWeight: typeFilter === f.key ? 600 : 500,
                color: typeFilter === f.key ? neutral[800] : neutral[500],
                backgroundColor:
                  typeFilter === f.key ? "var(--color-surface)" : "transparent",
              }}
            >
              {f.label}
            </button>
          ))}
        </div>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          data-testid="mcp-credential-create-button"
          style={primaryButtonStyle}
          onClick={() => {
            setEditTarget(null);
            setFormError(null);
            setFormOpen(true);
          }}
        >
          ＋ 新建凭证
        </button>
        {!inline && (
          <button type="button" style={buttonStyle} onClick={onClose}>
            关闭
          </button>
        )}
      </div>

      {!hideHeading && (
        <div style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6 }}>
          凭证分「定义」与「值」：定义含类型、名称、说明、属性与查看权限；个人、空间、平台各自配置自己的值。
          列表只显示脱敏指纹；默认仅团队主 Agent 可查看明文（可配置查看权限）。
        </div>
      )}

      {error && (
        <div style={{ padding: `${space.sm}px ${space.md}px`, borderRadius: radius.md, backgroundColor: "rgba(239,68,68,.08)", color: "#B91C1C", fontSize: fontSize.sm }}>
          {error}
        </div>
      )}

      {loading ? (
        <div style={{ fontSize: fontSize.sm, color: neutral[500] }}>加载中…</div>
      ) : items.length === 0 ? (
        <div style={{ padding: space.xl, borderRadius: radius.md, border: `1px dashed ${neutral[200]}`, textAlign: "center", fontSize: fontSize.sm, color: neutral[500] }}>
          暂无可见凭证
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
          {items.map((item) => (
            <div
              key={item.id}
              data-testid={`mcp-credential-row-${item.name}`}
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.sm,
                padding: `${space.sm}px ${space.md}px`,
                borderRadius: radius.md,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-neutral-50)",
                flexWrap: "wrap",
              }}
            >
              <Badge label={typeLabel(item.type)} tone={typeTone[item.type]} />
              <span style={{ fontFamily: fontFamily.mono, fontSize: fontSize.sm, fontWeight: 600, color: neutral[800], whiteSpace: "nowrap" }}>
                {item.name}
              </span>
              {item.description && (
                <span style={{ fontSize: fontSize.xs, color: neutral[500], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 200 }}>
                  {item.description}
                </span>
              )}
              {item.attributes &&
                typeof item.attributes === "object" &&
                Object.keys(item.attributes).length > 0 && (
                  <span style={{ fontSize: fontSize.xs, color: neutral[500], whiteSpace: "nowrap" }}>
                    {Object.keys(item.attributes).length} 项属性
                  </span>
                )}
              <Badge label={`查看：${viewPolicyLabel(item.viewPolicy)}`} />
              <span style={{ flex: 1 }} />
              <span style={{ fontSize: fontSize.xs, color: neutral[500], whiteSpace: "nowrap" }}>
                个人 {item.valueSummary.personal}
                {item.valueSummary.hasMine ? "（已配）" : ""} · 空间{" "}
                {item.valueSummary.workspace} · 平台 {item.valueSummary.platform}
              </span>
              <button type="button" style={buttonStyle} onClick={() => setValueTarget(item)}>
                配置值
              </button>
              <button
                type="button"
                data-testid={`credential-edit-${item.name}`}
                style={buttonStyle}
                onClick={() => {
                  setEditTarget(item);
                  setFormError(null);
                  setFormOpen(true);
                }}
              >
                编辑
              </button>
              <button type="button" style={{ ...buttonStyle, color: "#B91C1C" }} onClick={() => setDeleteTarget(item)}>
                删除
              </button>
            </div>
          ))}
        </div>
      )}

      {formOpen && (
        <DefinitionFormModal
          editing={editTarget}
          submitting={submitting}
          error={formError}
          onClose={() => {
            setFormOpen(false);
            setEditTarget(null);
          }}
          onSubmit={(payload) => void submitForm(payload)}
        />
      )}

      {valueTarget && (
        <ValueConfigModal
          definition={valueTarget}
          onClose={() => setValueTarget(null)}
          onChanged={() => void load()}
        />
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        testid="mcp-credential-delete"
        title={`删除凭证 ${deleteTarget?.name ?? ""}`}
        description="删除后无法恢复；定义下的所有主体值会一并删除。仍被 MCP server 引用时会被拒绝。"
        confirmLabel="删除"
        submitting={submitting}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void remove()}
      />
    </div>
  );
}
