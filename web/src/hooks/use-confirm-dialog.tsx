"use client";

/**
 * useConfirmDialog：以 Promise 方式调用项目统一 ConfirmDialog。
 * 用于替换异步流程里的原生 window.confirm（渠道转移、重置会话等），
 * 保证确认弹窗的视觉/文案/无障碍与页面其余危险操作一致。
 */
import { useCallback, useState } from "react";
import {
  ConfirmDialog,
  type ConfirmDialogProps,
} from "@/src/components/ui/confirm-dialog";

type ConfirmOptions = Omit<ConfirmDialogProps, "open" | "onClose" | "onConfirm">;

export function useConfirmDialog() {
  const [state, setState] = useState<{
    options: ConfirmOptions;
    resolve: (ok: boolean) => void;
  } | null>(null);

  const confirm = useCallback(
    (options: ConfirmOptions) =>
      new Promise<boolean>((resolve) => setState({ options, resolve })),
    [],
  );

  const close = (ok: boolean) => {
    const current = state;
    setState(null);
    current?.resolve(ok);
  };

  const dialog = state ? (
    <ConfirmDialog
      {...state.options}
      open
      onClose={() => close(false)}
      onConfirm={() => close(true)}
    />
  ) : null;

  return { confirm, dialog };
}
