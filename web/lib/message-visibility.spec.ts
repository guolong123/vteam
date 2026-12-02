import { test, expect } from "@playwright/test";
import { shouldHideInjectedOnlyMessage } from "./message-visibility";

test("hides injected-only messages without attachments", () => {
  expect(
    shouldHideInjectedOnlyMessage(
      "【任务上下文】你的当前任务 ID：t_1。\n\n【群聊回复要求】请回复。",
      "",
      0,
    ),
  ).toBe(true);
});

test("does not hide injected-only pure attachment messages", () => {
  expect(
    shouldHideInjectedOnlyMessage(
      "【任务上下文】你的当前任务 ID：t_1。\n\n【群聊回复要求】请回复。",
      "",
      1,
    ),
  ).toBe(false);
});

test("does not hide messages with user text", () => {
  expect(shouldHideInjectedOnlyMessage("【任务上下文】...\n\nhello", "hello", 0)).toBe(false);
});
