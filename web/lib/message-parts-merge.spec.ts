import { expect, test } from "@playwright/test";
import { concatText, mergePartsById, normalizeParts } from "./message-parts-merge";

test("同 id 的 part 原地替换，保持顺序且不去重堆叠", () => {
  const oldParts = [
    { id: "p1", type: "text", text: "第一段" },
    { id: "t1", type: "tool", tool: "bash", state: { status: "running" } },
    { id: "p2", type: "text", text: "尾段" },
  ];
  const merged = mergePartsById(oldParts, [
    { id: "t1", type: "tool", tool: "bash", state: { status: "completed", output: "ok" } },
  ]);

  expect(merged).toHaveLength(3);
  expect(merged.map((p) => p.id)).toEqual(["p1", "t1", "p2"]);
  expect(merged[1]).toEqual({
    id: "t1",
    type: "tool",
    tool: "bash",
    state: { status: "completed", output: "ok" },
  });
  expect(concatText(merged)).toBe("第一段尾段");
});

test("monotonicText 守卫拒绝文本回退与无关改写，接受前缀/后缀扩展", () => {
  const oldParts = [
    { id: "r1", type: "reasoning", text: "正在分析上下文" },
    { id: "p1", type: "text", text: "你好，世界" },
  ];
  // 更短、等长异文、无包含关系的更长文本均须拒绝
  const regressed = mergePartsById(
    oldParts,
    [
      { id: "r1", type: "reasoning", text: "正在分析" },
      { id: "p1", type: "text", text: "你好，宇宙" },
    ],
    { monotonicText: true },
  );
  expect(regressed).toEqual(oldParts);

  // 前缀扩展 / 后缀补全（重连后截断后缀）均须接受
  const grown = mergePartsById(
    oldParts,
    [
      { id: "r1", type: "reasoning", text: "正在分析上下文，得出结论" },
      { id: "p1", type: "text", text: "你好，世界！" },
    ],
    { monotonicText: true },
  );
  expect(grown[0].text).toBe("正在分析上下文，得出结论");
  expect(grown[1].text).toBe("你好，世界！");

  // 关闭 monotonicText 时恢复 last-write-wins
  const forced = mergePartsById(oldParts, [{ id: "p1", type: "text", text: "短" }]);
  expect(forced[1].text).toBe("短");
});

test("tool state 浅合并：新字段覆盖旧字段，空 input / 空工具名不覆盖已到达值", () => {
  const oldParts = [
    {
      id: "t1",
      type: "tool",
      tool: "read_file",
      state: { status: "running", input: { path: "a.ts" }, output: "" },
    },
  ];
  const merged = mergePartsById(
    oldParts,
    [{ id: "t1", type: "tool", tool: "", state: { status: "completed", input: {}, output: "content" } }],
    { monotonicText: true },
  );

  expect(merged).toHaveLength(1);
  expect(merged[0]).toEqual({
    id: "t1",
    type: "tool",
    tool: "read_file",
    state: { status: "completed", input: { path: "a.ts" }, output: "content" },
  });
});

test("新 id 的 part 按到达顺序追加，原 parts 不被修改", () => {
  const oldParts = [{ id: "p1", type: "text", text: "一" }];
  const merged = mergePartsById(oldParts, [
    { id: "p2", type: "text", text: "二" },
    { type: "text", text: "无 id 追加" },
    { id: "p3", type: "text", text: "三" },
  ]);

  expect(merged.map((p) => p.id)).toEqual(["p1", "p2", undefined, "p3"]);
  expect(oldParts).toHaveLength(1);
  expect(concatText(merged)).toBe("一二无 id 追加三");
});

test("concatText 重算结论文本：跳过 synthetic 与非 text part", () => {
  const parts = normalizeParts([
    { id: "t1", type: "tool", tool: "bash", state: { status: "completed" } },
    { id: "p1", type: "text", text: "正文一" },
    { id: "s1", type: "text", text: "占位", synthetic: true },
    { id: "r1", type: "reasoning", text: "思考" },
    { id: "p2", type: "text", text: "正文二" },
    { id: "p3", type: "text" },
  ]);

  expect(concatText(parts)).toBe("正文一正文二");
  expect(concatText([])).toBe("");
});

test("normalizeParts 兼容 v2 content 形态并降级异常输入", () => {
  expect(
    normalizeParts({
      id: "m1",
      sessionID: "ses_1",
      content: [
        { type: "text", text: "你好" },
        { type: "tool", id: "call_1", name: "bash", state: { status: "RUNNING", content: [{ type: "text", text: "out" }] } },
        { type: "step-start" },
      ],
    }),
  ).toEqual([
    { id: "m1:0", messageID: "m1", sessionID: "ses_1", type: "text", text: "你好" },
    {
      id: "m1:1",
      messageID: "m1",
      sessionID: "ses_1",
      type: "tool",
      tool: "bash",
      callID: "call_1",
      state: { status: "running", content: [{ type: "text", text: "out" }], output: "out" },
    },
  ]);
  expect(normalizeParts(null)).toEqual([]);
  expect(normalizeParts("bad")).toEqual([]);
});
