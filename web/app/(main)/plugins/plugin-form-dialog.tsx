"use client";

/** 插件新建/编辑弹窗：file/npm/git 来源、options JSON 校验与文件替换。 */
import { useCallback, useRef, useState, type CSSProperties, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useFocusTrap } from "@/hooks/use-focus-trap";
import { isApiError } from "@/lib/errors";
import {
  createPlugin,
  pluginQueryKeys,
  replacePluginFile,
  updatePlugin,
} from "@/src/api/plugins";
import { PrimaryButton, SegmentedTabs } from "@/src/components/ui";
import { fontFamily, fontSize, neutral, radius, shadow, space } from "@/src/theme/tokens";
import type {
  CreatePluginInput,
  Plugin,
  PluginOptions,
  PluginSourceType,
  UpdatePluginPayload,
} from "@/src/types/plugins";

const MAX_FILE_SIZE = 20 * 1024 * 1024;
const FILE_ACCEPT = ".ts,.js,.zip";
const baseFont: CSSProperties = { fontFamily: fontFamily.body };

const sourceLabels: Record<PluginSourceType, string> = {
  file: "文件",
  npm: "npm",
  git: "Git",
};

const labelStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: space.xs,
  fontSize: fontSize.md,
  fontWeight: 600,
  color: neutral[700],
};

const inputStyle: CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  minHeight: 38,
  padding: `${space.sm}px ${space.md}px`,
  border: `1px solid ${neutral[200]}`,
  borderRadius: radius.md,
  backgroundColor: "var(--color-surface)",
  color: neutral[900],
  fontSize: fontSize.md,
  fontFamily: fontFamily.body,
};

const hintStyle: CSSProperties = {
  fontSize: fontSize.xs,
  fontWeight: 400,
  lineHeight: 1.6,
  color: neutral[500],
};

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function validateFile(file: File): string | null {
  const extension = file.name.split(".").pop()?.toLowerCase();
  if (!extension || !["ts", "js", "zip"].includes(extension)) {
    return "插件文件仅支持 .ts、.js 或 .zip";
  }
  if (file.size <= 0) return "插件文件不能为空";
  if (file.size > MAX_FILE_SIZE) return "插件文件不能超过 20MB";
  return null;
}

function parseOptions(raw: string): { options?: PluginOptions; error?: string } {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "options 必须是 JSON 对象，例如 {\"enabled\": true}" };
    }
    return { options: parsed as PluginOptions };
  } catch {
    return { error: "options 不是合法的 JSON，请检查逗号、引号和括号" };
  }
}

type SaveVariables =
  | { mode: "create"; input: CreatePluginInput }
  | {
      mode: "edit";
      id: string;
      payload: UpdatePluginPayload;
      replacementFile?: File;
    };

export interface PluginFormDialogProps {
  /** null = 新建；传插件对象 = 编辑。 */
  plugin: Plugin | null;
  onClose: () => void;
  onSaved: (plugin: Plugin, mode: "create" | "edit") => void;
}

export function PluginFormDialog({
  plugin,
  onClose,
  onSaved,
}: PluginFormDialogProps) {
  const editing = plugin !== null;
  const queryClient = useQueryClient();
  const [sourceType, setSourceType] = useState<PluginSourceType>(
    plugin?.sourceType ?? "file",
  );
  const [name, setName] = useState(plugin?.name ?? "");
  const [description, setDescription] = useState(plugin?.description ?? "");
  const [sourceSpec, setSourceSpec] = useState(plugin?.sourceSpec ?? "");
  const [optionsText, setOptionsText] = useState(
    plugin?.options ? JSON.stringify(plugin.options, null, 2) : "",
  );
  const [enabled, setEnabled] = useState(plugin?.enabled ?? true);
  const [file, setFile] = useState<File | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  const saveMutation = useMutation({
    mutationFn: async (variables: SaveVariables): Promise<Plugin> => {
      if (variables.mode === "create") {
        return createPlugin(variables.input);
      }
      const updated = await updatePlugin(variables.id, variables.payload);
      // 元数据与文件替换是两个独立端点；按顺序执行，任一步失败都在弹窗内提示，
      // 用户可重试（PATCH 幂等），不会误报整体保存成功。
      return variables.replacementFile
        ? replacePluginFile(variables.id, variables.replacementFile)
        : updated;
    },
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({ queryKey: pluginQueryKeys.all });
      onSaved(updated, editing ? "edit" : "create");
      onClose();
    },
  });

  // 轮询刷新父列表时不应重新绑定焦点陷阱；pending 用 ref 读取，关闭回调保持稳定。
  const pendingRef = useRef(false);
  pendingRef.current = saveMutation.isPending;
  const handleClose = useCallback(() => {
    if (!pendingRef.current) onClose();
  }, [onClose]);
  const dialogRef = useFocusTrap<HTMLDivElement>(
    true,
    handleClose,
    'input[name="plugin-name"]',
  );

  const handleFile = (selected: File | null, input: HTMLInputElement) => {
    setValidationError(null);
    if (!selected) {
      setFile(null);
      return;
    }
    const error = validateFile(selected);
    if (error) {
      input.value = "";
      setFile(null);
      setValidationError(error);
      return;
    }
    setFile(selected);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setValidationError(null);

    const trimmedName = name.trim();
    const trimmedSpec = sourceSpec.trim();
    if (!trimmedName) {
      setValidationError("请输入插件名称");
      return;
    }
    if (trimmedName.length > 80) {
      setValidationError("插件名称不能超过 80 个字符");
      return;
    }
    if (description.length > 500) {
      setValidationError("插件说明不能超过 500 个字符");
      return;
    }
    if (!editing && sourceType !== "file" && !trimmedSpec) {
      setValidationError(sourceType === "npm" ? "请输入 npm package spec" : "请输入 Git 仓库地址");
      return;
    }
    if (editing && plugin.sourceType !== "file" && !trimmedSpec) {
      setValidationError("npm/Git 来源 spec 不能为空");
      return;
    }
    if (trimmedSpec.length > 2000) {
      setValidationError("来源 spec 不能超过 2000 个字符");
      return;
    }
    if (!editing && sourceType === "file") {
      const fileError = file ? validateFile(file) : "请选择插件文件";
      if (fileError) {
        setValidationError(fileError);
        return;
      }
    }
    if (editing && plugin.sourceType === "file" && file) {
      const fileError = validateFile(file);
      if (fileError) {
        setValidationError(fileError);
        return;
      }
    }

    const parsedOptions = parseOptions(optionsText);
    if (parsedOptions.error) {
      setValidationError(parsedOptions.error);
      return;
    }

    if (!editing) {
      saveMutation.mutate({
        mode: "create",
        input: {
          name: trimmedName,
          description: description.trim(),
          sourceType,
          ...(sourceType !== "file" ? { sourceSpec: trimmedSpec } : {}),
          ...(parsedOptions.options ? { options: parsedOptions.options } : {}),
          enabled,
          ...(sourceType === "file" && file ? { file } : {}),
        },
      });
      return;
    }

    saveMutation.mutate({
      mode: "edit",
      id: plugin.id,
      payload: {
        name: trimmedName,
        description: description.trim(),
        // 编辑时空 options 提交 {}，匹配后端 IsObject 并清除旧配置。
        options: parsedOptions.options ?? {},
        enabled,
        ...(plugin.sourceType !== "file" ? { sourceSpec: trimmedSpec } : {}),
      },
      ...(plugin.sourceType === "file" && file ? { replacementFile: file } : {}),
    });
  };

  const error = validationError ?? (
    saveMutation.isError
      ? isApiError(saveMutation.error)
        ? saveMutation.error.message
        : "保存失败，请稍后重试"
      : null
  );

  return (
    <div
      data-testid="plugin-form-overlay"
      onClick={(event) => {
        event.stopPropagation();
        handleClose();
      }}
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 60,
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "center",
        padding: "5% 24px 24px",
        ...baseFont,
      }}
    >
      <div
        aria-hidden
        data-testid="plugin-form-mask"
        style={{ position: "absolute", inset: 0, backgroundColor: "rgba(15,23,42,.32)" }}
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="plugin-form-title"
        data-testid="plugin-form-modal"
        onClick={(event) => event.stopPropagation()}
        style={{
          position: "relative",
          width: 600,
          maxWidth: "100%",
          maxHeight: "calc(100% - 24px)",
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: space.lg,
          padding: space.xl,
          borderRadius: radius.lg,
          backgroundColor: "var(--color-surface)",
          border: `1px solid ${neutral[200]}`,
          boxShadow: shadow.lg,
        }}
      >
        <div>
          <div id="plugin-form-title" style={{ fontSize: fontSize.xl, fontWeight: 600, color: neutral[900] }}>
            {editing ? "编辑插件" : "新建插件"}
          </div>
          <div style={{ ...hintStyle, marginTop: space.xs }}>
            {editing
              ? "修改元数据、OpenCode options 或启停状态"
              : "注册 OpenCode 插件并同步到当前空间的 Worker"}
          </div>
        </div>

        {!editing && (
          <SegmentedTabs
            items={[
              { key: "file", label: "文件", icon: "↥" },
              { key: "npm", label: "npm", icon: "◫" },
              { key: "git", label: "Git", icon: "⌗" },
            ]}
            active={sourceType}
            onChange={(key) => {
              setSourceType(key as PluginSourceType);
              setValidationError(null);
            }}
            testId="plugin-source-tabs"
            optionTestId="plugin-source-tab"
          />
        )}

        <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: space.lg }}>
          {editing && (
            <div style={{ display: "flex", alignItems: "center", gap: space.sm, ...hintStyle }}>
              <span>来源类型</span>
              <span
                data-testid="plugin-edit-source-type"
                style={{
                  padding: `2px ${space.sm}px`,
                  borderRadius: radius.pill,
                  backgroundColor: "var(--color-accent-soft)",
                  color: "var(--color-accent-text)",
                  fontWeight: 600,
                }}
              >
                {sourceLabels[plugin.sourceType]}
              </span>
              <span>来源类型创建后不可修改</span>
            </div>
          )}

          <label style={labelStyle}>
            插件名称
            <input
              name="plugin-name"
              data-testid="plugin-form-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={80}
              required
              placeholder="例如：内部工具插件"
              style={inputStyle}
            />
          </label>

          <label style={labelStyle}>
            插件说明
            <textarea
              data-testid="plugin-form-description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              maxLength={500}
              rows={3}
              placeholder="可选，说明插件用途"
              style={{ ...inputStyle, resize: "vertical" }}
            />
          </label>

          {(!editing && sourceType !== "file") || (editing && plugin.sourceType !== "file") ? (
            <label style={labelStyle}>
              {sourceType === "npm" || plugin?.sourceType === "npm" ? "npm package spec" : "Git package spec"}
              <input
                data-testid="plugin-form-source-spec"
                value={sourceSpec}
                onChange={(event) => setSourceSpec(event.target.value)}
                maxLength={2000}
                required
                placeholder={sourceType === "npm" || plugin?.sourceType === "npm" ? "@scope/opencode-plugin@latest" : "https://github.com/owner/repo.git#main"}
                style={{ ...inputStyle, fontFamily: fontFamily.mono }}
              />
              <span style={hintStyle}>
                {sourceType === "npm" || plugin?.sourceType === "npm"
                  ? "示例：@scope/opencode-plugin@latest、opencode-plugin@^1.2.0；仅支持包名/版本，不支持 URL。"
                  : "示例：https://github.com/owner/repo.git#main、github:owner/repo#v1.0.0；支持企业内网 Git，禁止回环/link-local。"}
              </span>
            </label>
          ) : null}

          {(!editing && sourceType === "file") || (editing && plugin.sourceType === "file") ? (
            <label style={labelStyle}>
              {editing ? "替换插件文件（可选）" : "插件文件"}
              <input
                type="file"
                data-testid="plugin-form-file"
                accept={FILE_ACCEPT}
                required={!editing}
                onChange={(event) => handleFile(event.target.files?.[0] ?? null, event.currentTarget)}
                style={{ ...inputStyle, padding: space.sm }}
              />
              <span style={hintStyle}>
                支持 .ts、.js、.zip，单个文件不能超过 20MB；ZIP 根目录需包含 package.json。
                {editing && plugin.fileName
                  ? ` 当前文件：${plugin.fileName}${plugin.fileSize !== null ? `（${formatFileSize(plugin.fileSize)}）` : ""}。`
                  : ""}
              </span>
              {file && (
                <span data-testid="plugin-file-selected" style={{ ...hintStyle, color: "var(--color-success-text)" }}>
                  已选择：{file.name}（{formatFileSize(file.size)}）
                </span>
              )}
            </label>
          ) : null}

          <label style={labelStyle}>
            OpenCode options（JSON 对象）
            <textarea
              data-testid="plugin-form-options"
              value={optionsText}
              onChange={(event) => setOptionsText(event.target.value)}
              rows={7}
              spellCheck={false}
              placeholder={'{\n  "enabled": true\n}'}
              style={{ ...inputStyle, resize: "vertical", fontFamily: fontFamily.mono, fontSize: fontSize.sm }}
            />
            <span style={hintStyle}>
              {editing ? "留空并保存将清空 options。" : "可选；留空表示不配置 options。"}
              {" 不要在 options 中填写密钥或令牌。"}
            </span>
          </label>

          <label style={{ display: "flex", alignItems: "center", gap: space.sm, ...labelStyle, flexDirection: "row" }}>
            <input
              type="checkbox"
              data-testid="plugin-form-enabled"
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
              style={{ width: 16, height: 16, accentColor: "var(--color-primary)" }}
            />
            {editing ? "启用插件" : "创建后立即启用"}
          </label>

          {error && (
            <div
              data-testid="plugin-form-error"
              role="alert"
              style={{
                padding: `${space.sm}px ${space.md}px`,
                borderRadius: radius.md,
                border: "1px solid rgba(239,68,68,0.22)",
                backgroundColor: "var(--color-danger-soft)",
                color: "var(--color-danger-text)",
                fontSize: fontSize.sm,
                lineHeight: 1.6,
              }}
            >
              {error}
            </div>
          )}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: space.sm }}>
            <PrimaryButton variant="outline" onClick={handleClose} disabled={saveMutation.isPending} testid="plugin-form-cancel">
              取消
            </PrimaryButton>
            <PrimaryButton type="submit" disabled={saveMutation.isPending} testid="plugin-form-submit">
              {saveMutation.isPending
                ? "保存中…"
                : editing
                  ? file
                    ? "保存并替换文件"
                    : "保存修改"
                  : "创建插件"}
            </PrimaryButton>
          </div>
        </form>
      </div>
    </div>
  );
}
