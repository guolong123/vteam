"use client";

/**
 * MCP 凭证管理（Web）。
 *
 * 定义列表常驻；新建定义、配置值（personal / workspace / platform）走弹窗，
 * 删除走 ConfirmDialog。列表只显示脱敏 fingerprint，明文只在输入框里。
 */
import { useEffect, useState, type CSSProperties } from "react";
import { isApiError } from "@/lib/errors";
import {
  mcpCredentialsApi,
  type McpCredentialDto,
  type McpCredentialScope,
  type McpCredentialValueDto,
} from "@/src/api/mcp-credentials";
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

const scopeTone: Record<string, { color: string; bg: string; border: string }> = {
  personal: { color: "#7C3AED", bg: "rgba(124,58,237,0.10)", border: "rgba(124,58,237,0.25)" },
  workspace: { color: "var(--color-primary)", bg: "color-mix(in srgb, var(--color-primary) 10%, transparent)", border: "color-mix(in srgb, var(--color-primary) 25%, transparent)" },
  platform: { color: "#B45309", bg: "rgba(180,83,9,0.10)", border: "rgba(180,83,9,0.25)" },
};

function errText(err: unknown, fallback: string): string {
  return isApiError(err) ? err.message : fallback;
}

function ScopeBadge({ scope }: { scope: string }) {
  const tone = scopeTone[scope] ?? {
    color: neutral[600],
    bg: neutral[100],
    border: neutral[200],
  };
  return (
    <span
      style={{
        fontSize: fontSize.xs,
        color: tone.color,
        backgroundColor: tone.bg,
        border: `1px solid ${tone.border}`,
        borderRadius: radius.pill,
        padding: "0 7px",
        whiteSpace: "nowrap",
      }}
    >
      {scopeLabel(scope)}
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* 新建定义                                                            */
/* ------------------------------------------------------------------ */

function DefinitionFormModal({
  submitting,
  error,
  onClose,
  onSubmit,
}: {
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (payload: { name: string; description?: string }) => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");

  return (
    <div data-testid="mcp-credential-form-modal" style={modalHostStyle}>
      <div
        aria-hidden
        onClick={onClose}
        style={{ position: "absolute", inset: 0, backgroundColor: "rgba(15,23,42,.32)" }}
      />
      <div style={{ ...cardStyle, width: 500 }}>
        <div style={{ fontSize: fontSize.xl, fontWeight: 600, color: neutral[900] }}>
          新建 MCP 凭证
        </div>
        <div style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6 }}>
          先创建凭证定义（名称/说明），再在定义下为个人、空间或平台配置具体的值。
        </div>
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
            style={inputStyle}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="用途备注"
          />
        </label>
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
            onClick={() =>
              onSubmit({
                name: name.trim(),
                ...(description.trim() ? { description: description.trim() } : {}),
              })
            }
          >
            {submitting ? "保存中…" : "新建"}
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
      const res = await mcpCredentialsApi.listValues(definition.id);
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
      await mcpCredentialsApi.setValue(definition.id, {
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
      await mcpCredentialsApi.removeValue(definition.id, deleteTarget.id);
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

export function McpCredentialManager({
  open,
  onClose,
  inline = false,
}: {
  open: boolean;
  onClose: () => void;
  inline?: boolean;
}) {
  const [items, setItems] = useState<McpCredentialDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [valueTarget, setValueTarget] = useState<McpCredentialDto | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<McpCredentialDto | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(await mcpCredentialsApi.list());
    } catch (err) {
      setError(errText(err, "加载 MCP 凭证失败"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open && !inline) return;
    void load();
    setCreateOpen(false);
    setValueTarget(null);
    setDeleteTarget(null);
  }, [open, inline]);

  if (!open && !inline) return null;

  const create = async (payload: { name: string; description?: string }) => {
    setSubmitting(true);
    setError(null);
    try {
      await mcpCredentialsApi.create(payload);
      setCreateOpen(false);
      await load();
    } catch (err) {
      setError(errText(err, "创建失败"));
    } finally {
      setSubmitting(false);
    }
  };

  const remove = async () => {
    if (!deleteTarget) return;
    setSubmitting(true);
    setError(null);
    try {
      await mcpCredentialsApi.remove(deleteTarget.id);
      setDeleteTarget(null);
      await load();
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
      <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
        <div style={{ fontSize: fontSize.xl, fontWeight: 600, color: neutral[900] }}>
          MCP 凭证
        </div>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          data-testid="mcp-credential-create-button"
          style={primaryButtonStyle}
          onClick={() => setCreateOpen(true)}
        >
          ＋ 新建凭证
        </button>
        {!inline && (
          <button type="button" style={buttonStyle} onClick={onClose}>
            关闭
          </button>
        )}
      </div>

      <div style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6 }}>
        凭证分「定义」与「值」：定义只有名称/说明；个人、空间、平台各自配置自己的值。
        列表只显示脱敏指纹。
      </div>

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
              }}
            >
              <span style={{ fontFamily: fontFamily.mono, fontSize: fontSize.sm, fontWeight: 600, color: neutral[800], whiteSpace: "nowrap" }}>
                {item.name}
              </span>
              {item.description && (
                <span style={{ fontSize: fontSize.xs, color: neutral[500], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {item.description}
                </span>
              )}
              <span style={{ flex: 1 }} />
              <span style={{ fontSize: fontSize.xs, color: neutral[500], whiteSpace: "nowrap" }}>
                个人 {item.valueSummary.personal}
                {item.valueSummary.hasMine ? "（已配）" : ""} · 空间{" "}
                {item.valueSummary.workspace} · 平台 {item.valueSummary.platform}
              </span>
              <button type="button" style={buttonStyle} onClick={() => setValueTarget(item)}>
                配置值
              </button>
              <button type="button" style={{ ...buttonStyle, color: "#B91C1C" }} onClick={() => setDeleteTarget(item)}>
                删除
              </button>
            </div>
          ))}
        </div>
      )}

      {createOpen && (
        <DefinitionFormModal
          submitting={submitting}
          error={error}
          onClose={() => setCreateOpen(false)}
          onSubmit={(payload) => void create(payload)}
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
