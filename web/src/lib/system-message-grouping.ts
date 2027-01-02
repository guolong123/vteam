/**
 * system-message-grouping：连续重复 system 消息的合并元数据（渲染层纯函数）
 * =============================================
 * 背景：平台在任务状态机节点会往会话写 `senderType=system` 的消息；批量归档等场景
 * 会逐条写入**同一句**系统文案（如「任务已归档，历史可回看。任务级记忆已随验收沉淀…」），
 * 一条条渲染出来就是刷屏。
 *
 * 本模块在**渲染期**从消息列表派生与输入同序对齐的合并元数据：
 * 连续且 `content.text` 完全相同的 system 消息为一组，组内第一条正常渲染并携带
 * 组内条数（渲染 ×N 徽章），其余条目标记 skip=true，由渲染循环直接跳过。
 *
 * 约束（重要）：
 * - 纯渲染层派生：**不写回 react-query 缓存、不改事件契约、不改数据库**。
 *   实时 `chat.message.new` upsert 新消息 → messages 变化 → useMemo 重算 →
 *   组内第一条的 ×N 实时 +1。
 * - 只合并「连续 + 文本完全相同」：任何非 system 消息、或文本不同的 system 消息
 *   都会断组；text 用原始值比较（**不做 stripInjectedContext**），与渲染口径一致。
 * - 输出长度恒等于输入长度，第 i 项对应 messages[i]——调用方可以安全地按**原始 index**
 *   继续取日期分隔、身份分组等按索引派生的数据。
 */

/** 宽松消息形状：只读取 senderType 与 content.text，兼容各数据源的消息 DTO。 */
export interface SystemMessageLike {
  senderType?: string;
  content?: { text?: string } | null;
}

/** 单条消息的合并元数据（与输入同序对齐）。 */
export interface SystemMessageGroupMeta {
  /** true = 该条被并入前一条同文本 system 消息，渲染层直接跳过（返回 null）。 */
  skip: boolean;
  /** 所属组的条数：组内第一条 = 组大小（供 ×N 徽章展示）；非组内第一条与合并项恒为 1。 */
  count: number;
}

/**
 * 派生连续相同 system 消息的合并元数据。
 *
 * 规则：
 * - 连续 `senderType === "system"` 且 `content.text` 完全相同（原始值比较，不 trim、
 *   不剥离注入上下文）的消息为一组；
 * - 组内第一条：`{ skip: false, count: 组内条数 }`；组内其余：`{ skip: true, count: 1 }`
 *   （skip 项的 count 无渲染意义，恒为 1）；
 * - 非 system 消息：恒 `{ skip: false, count: 1 }`，并断开前面的 system 组；
 * - 空数组 → 空数组；单条 → `[{ skip: false, count: 1 }]`。
 */
export function groupSystemMessages(
  messages: readonly SystemMessageLike[],
): SystemMessageGroupMeta[] {
  const meta: SystemMessageGroupMeta[] = [];
  /** 当前 system 组第一条在 meta 中的下标；-1 = 当前不在组内。 */
  let groupStart = -1;
  /** 当前组第一条的原始文本；null = 当前不在组内。 */
  let groupText: string | null = null;

  for (const msg of messages) {
    if (msg?.senderType !== "system") {
      // 非 system：正常渲染，并断开 system 组（只合并「连续相同」的 system 消息）。
      meta.push({ skip: false, count: 1 });
      groupStart = -1;
      groupText = null;
      continue;
    }
    const text = msg.content?.text ?? "";
    if (groupStart >= 0 && text === groupText) {
      // 与组内第一条同文本且连续：并入，渲染层跳过。
      meta.push({ skip: true, count: 1 });
      continue;
    }
    // 新组起点（首条或文本变化）。
    groupStart = meta.length;
    groupText = text;
    meta.push({ skip: false, count: 1 });
  }

  // 回填组大小：组内第一条（skip=false）后面紧跟的连续 skip=true 条数即组大小。
  // 非 system 项虽然也是 skip=false，但其后不可能紧跟 skip=true（组只由 system 消息构成），
  // 因此该扫描不会误伤 agent/user 消息的 count=1。
  for (const head of groupStarts(meta)) {
    let size = 1;
    while (head + size < meta.length && meta[head + size].skip) size += 1;
    meta[head].count = size;
  }
  return meta;
}

/** 内部工具：收集所有组内第一条（skip=false）的下标，供回填组大小。 */
function groupStarts(meta: SystemMessageGroupMeta[]): number[] {
  const heads: number[] = [];
  for (let i = 0; i < meta.length; i += 1) {
    if (!meta[i].skip) heads.push(i);
  }
  return heads;
}
