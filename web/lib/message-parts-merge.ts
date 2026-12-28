/**
 * 消息 content.parts 合并 / 文本拼接（web 侧纯函数，移植自 server/src/chat/message-parts.ts）
 * =============================================
 * 用于 message.part.delta 的 delta-only 增量帧：前端按 part.id 将增量 parts 合并进
 * React Query 缓存里的完整消息，保持与后端 ingress 累积路径完全一致的语义：
 * - normalizeParts：把 part 数组 / {parts} / v2 {content} 归一为唯一内部渲染模型；
 * - mergePartsById(..., { monotonicText: true })：同 id 原地替换 + 文本单调守卫 +
 *   tool state 浅合并（空 input/空工具名不覆盖已到达值）+ 新 id 追加 + 跨形态文本去重；
 * - concatText：从 parts 重算结论文本（type==='text' 且非 synthetic）。
 * 无 NestJS / DOM / React 依赖，可直接被浏览器与 @playwright/test 单元 spec 引入。
 */

export interface MergePartsOptions {
  monotonicText?: boolean;
}

type Part = Record<string, unknown>;

/** 存储形态边界：把任意来源内容归一为 vteam 唯一内部渲染模型；任何输入都不抛错。 */
export function normalizeParts(raw: unknown): Part[] {
  if (raw === null || raw === undefined) {
    return [];
  }
  if (Array.isArray(raw)) {
    return raw.filter((p): p is Part => p !== null && typeof p === 'object');
  }
  if (typeof raw !== 'object') {
    // 边界总函数：不可识别输入一律降级为空集，绝不抛错。
    return [];
  }
  const record = raw as Part;
  if ('parts' in record) {
    if (Array.isArray(record.parts)) {
      return normalizeParts(record.parts);
    }
    // 边界总函数：不可识别输入一律降级为空集，绝不抛错。
    return [];
  }
  if ('content' in record) {
    if (Array.isArray(record.content)) {
      return normalizeV2ContentItems(record.content, record);
    }
    // 边界总函数：不可识别输入一律降级为空集，绝不抛错。
    return [];
  }
  // 边界总函数：不可识别输入一律降级为空集，绝不抛错。
  return [];
}

/** v2 消息的 content[] 项（wire 形态，对照 opencode v2 OpenAPI）。 */
interface V2ContentItem {
  type?: string;
  id?: string;
  name?: string;
  text?: string;
  state?: unknown;
  time?: { created?: number; ran?: number; completed?: number };
}

/** v2 content[] → 内部渲染模型（与 worker/src/driver/v2-driver.ts mapMessage 同规则）。 */
function normalizeV2ContentItems(content: unknown[], message: Part): Part[] {
  const messageId =
    typeof message.id === 'string' && message.id !== '' ? message.id : undefined;
  const sessionId =
    typeof message.sessionID === 'string' && message.sessionID !== ''
      ? message.sessionID
      : undefined;
  const out: Part[] = [];
  content.forEach((raw, index) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return;
    }
    const part = normalizeV2ContentItem(
      raw as V2ContentItem,
      index,
      messageId,
      sessionId,
    );
    if (part) {
      out.push(part);
    }
  });
  return out;
}

/** v2 content[] 单项 → 内部渲染模型（未知 type → undefined＝丢弃）。 */
function normalizeV2ContentItem(
  item: V2ContentItem,
  index: number,
  messageId: string | undefined,
  sessionId: string | undefined,
): Part | undefined {
  const type = typeof item.type === 'string' ? item.type : '';
  const partId =
    messageId !== undefined
      ? `${messageId}:${index}`
      : typeof item.id === 'string' && item.id !== ''
        ? item.id
        : undefined;
  const common: Part = {
    ...(partId !== undefined ? { id: partId } : {}),
    ...(messageId !== undefined ? { messageID: messageId } : {}),
    ...(sessionId !== undefined ? { sessionID: sessionId } : {}),
  };
  const time = normalizeV2Time(item.time);
  if (type === 'text' || type === 'reasoning') {
    return {
      ...common,
      type,
      ...(typeof item.text === 'string' ? { text: item.text } : {}),
      ...(item.state !== undefined ? { state: item.state } : {}),
      ...(time !== undefined ? { time } : {}),
    };
  }
  if (type === 'tool') {
    const state = normalizeV2ToolState(item.state);
    return {
      ...common,
      type: 'tool',
      tool: typeof item.name === 'string' ? item.name : '',
      ...(typeof item.id === 'string' && item.id !== ''
        ? { callID: item.id }
        : {}),
      ...(state !== undefined ? { state } : {}),
      ...(time !== undefined ? { time } : {}),
    };
  }
  return undefined;
}

/** v2 工具 state → 内部模型（state.content[] → state.output，state.error 对象 → 字符串）。 */
function normalizeV2ToolState(state: unknown): Part | undefined {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    return undefined;
  }
  const source = state as Part;
  const out: Part = { ...source };
  if (typeof out.status === 'string') {
    out.status = out.status.toLowerCase();
  }
  if (Array.isArray(out.content)) {
    out.output = v2ToolContentToText(out.content);
  }
  if (
    out.error !== null &&
    typeof out.error === 'object' &&
    !Array.isArray(out.error)
  ) {
    const message = (out.error as { message?: unknown }).message;
    if (typeof message === 'string') {
      out.error = message;
      out.errorDetail = source.error;
    }
  }
  return out;
}

/** v2 Tool.Content[] → 文本。 */
function v2ToolContentToText(content: unknown[]): string {
  const chunks: string[] = [];
  for (const item of content) {
    if (item === null || typeof item !== 'object') {
      continue;
    }
    const record = item as {
      type?: string;
      text?: string;
      uri?: string;
      name?: string | null;
    };
    if (record.type === 'file') {
      chunks.push(`[文件] ${record.name ?? record.uri ?? ''}`);
      continue;
    }
    if (typeof record.text === 'string') {
      chunks.push(record.text);
    }
  }
  return chunks.join('\n');
}

/** v2 time.{created,completed} → 内部模型 time.{start,end}。 */
function normalizeV2Time(
  time: unknown,
): { start?: number; end?: number } | undefined {
  if (time === null || typeof time !== 'object' || Array.isArray(time)) {
    return undefined;
  }
  const source = time as { created?: unknown; completed?: unknown };
  const out: { start?: number; end?: number } = {};
  if (typeof source.created === 'number') {
    out.start = source.created;
  }
  if (typeof source.completed === 'number') {
    out.end = source.completed;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** part.id（非空字符串才算有效标识；缺失/空串 → undefined，保留追加语义）。 */
function partIdOf(p: Part): string | undefined {
  return typeof p.id === 'string' && p.id.length > 0 ? p.id : undefined;
}

/** 按 part.id 去重：保留最后一次出现的位置与内容（对齐 server dedupePartsById）。 */
function dedupePartsById(parts: Part[]): Part[] {
  const seen = new Set<string>();
  const out: Part[] = [];
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const id = partIdOf(parts[i]);
    if (id !== undefined) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(parts[i]);
  }
  return out.reverse();
}

/** 会随流式生成累积增长的文本类 part 类型（单调守卫作用域）。 */
const TEXTUAL_PART_TYPES: ReadonlySet<string> = new Set([
  'text',
  'reasoning',
  'thinking',
]);

/** 文本类 part 的候选文本字段拼接（与 server partTextualValue 同口径）。 */
function partTextualValue(p: Part): string {
  let out = '';
  for (const key of ['text', 'summary', 'thoughts', 'detail'] as const) {
    const v = p[key];
    if (typeof v === 'string') out += v;
  }
  return out;
}

/** committed assistant part 的稳定上游消息 id；DSH live-chunk 没有该字段。 */
function partMessageId(p: Part): string {
  return typeof p.messageID === 'string' ? p.messageID : '';
}

/** 两个文本快照是否可视为同一段流式内容（同文或前缀/后缀包含）。 */
function textualSnapshotsOverlap(a: string, b: string): boolean {
  if (a.length === 0 || b.length === 0) return false;
  return (
    a === b ||
    a.startsWith(b) ||
    b.startsWith(a) ||
    a.endsWith(b) ||
    b.endsWith(a)
  );
}

/** 从后向前找同一段文本的 live/committed 对应项，避免误替换更早的合法段落。 */
function findTextualCounterpart(
  parts: Part[],
  part: Part,
  text: string,
  committed: boolean,
): number {
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const old = parts[i];
    if (old.type !== part.type) continue;
    if (partMessageId(old).length > 0 === committed) continue;
    if (textualSnapshotsOverlap(partTextualValue(old), text)) return i;
  }
  return -1;
}

/** 流式单调守卫：同 id 文本类快照 newPart 是否可覆盖 oldPart（与 server mayReplaceTextualPart 同口径）。 */
function mayReplaceTextualPart(oldPart: Part, newPart: Part): boolean {
  const oldType = typeof oldPart.type === 'string' ? oldPart.type : '';
  const newType = typeof newPart.type === 'string' ? newPart.type : '';
  if (!TEXTUAL_PART_TYPES.has(oldType) || !TEXTUAL_PART_TYPES.has(newType)) {
    return true;
  }
  const oldText = partTextualValue(oldPart);
  const newText = partTextualValue(newPart);
  if (oldType !== newType) {
    return newText.length > oldText.length;
  }
  if (newText.length < oldText.length) {
    return false;
  }
  if (newText.length === oldText.length) {
    return newText === oldText;
  }
  if (oldText.length === 0) {
    return true;
  }
  return newText.startsWith(oldText) || newText.endsWith(oldText);
}

/** 工具 I/O 是否零信息量（与 server isEmptyToolIO 同口径）。 */
function isEmptyToolIO(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') {
    const record = value as Part;
    const keys = Object.keys(record);
    if (keys.length === 0) return true;
    // v2 流式工具入参包装 { text: '<json>' }：空串等价于无输入
    if (keys.length === 1 && keys[0] === 'text' && typeof record.text === 'string') {
      return record.text.trim().length === 0;
    }
    return false;
  }
  return false;
}

/**
 * 流式 parts 合并：同一 part.id 的旧快照原地替换（last-write-wins），新 id 按到达顺序追加；
 * 无 id 的 part 保持追加语义。options.monotonicText 拒绝文本回退/无关改写，
 * tool state 按字段浅合并且空 input / 空工具名不覆盖已到达值。
 */
export function mergePartsById(
  oldParts: unknown,
  newParts: unknown,
  options: MergePartsOptions = {},
): Part[] {
  const merged = dedupePartsById(normalizeParts(oldParts));
  const incoming = normalizeParts(newParts);
  const indexById = new Map<string, number>();
  for (let i = 0; i < merged.length; i += 1) {
    const id = partIdOf(merged[i]);
    if (id !== undefined) indexById.set(id, i);
  }
  for (const p of incoming) {
    const id = partIdOf(p);
    if (id !== undefined) {
      const at = indexById.get(id);
      if (at !== undefined) {
        if (options.monotonicText && !mayReplaceTextualPart(merged[at], p)) {
          continue;
        }
        const prev = merged[at];
        const prevState = prev.state;
        const nextState = p.state;
        if (
          String(prev.type) === 'tool' &&
          String(p.type) === 'tool' &&
          prevState !== null &&
          typeof prevState === 'object' &&
          !Array.isArray(prevState) &&
          nextState !== null &&
          typeof nextState === 'object' &&
          !Array.isArray(nextState)
        ) {
          const ps = prevState as Part;
          const ns = nextState as Part;
          const mergedState: Part = { ...ps, ...ns };
          if (isEmptyToolIO(ns.input)) {
            if (!isEmptyToolIO(ps.input)) {
              mergedState.input = ps.input;
            } else {
              delete mergedState.input;
            }
          }
          const mergedPart: Part = {
            ...prev,
            ...p,
            state: mergedState,
          };
          if (
            (typeof p.tool !== 'string' || p.tool === '') &&
            typeof prev.tool === 'string' &&
            prev.tool !== ''
          ) {
            mergedPart.tool = prev.tool;
          }
          merged[at] = mergedPart;
          continue;
        }
        merged[at] = p;
        continue;
      }
    }
    // DSH live-chunk 无 messageID 文本与 committed 全文的跨形态去重
    if (TEXTUAL_PART_TYPES.has(String(p.type ?? ''))) {
      const text = partTextualValue(p);
      const committed = partMessageId(p).length > 0;
      if (text.length > 0) {
        const counterpartAt = findTextualCounterpart(merged, p, text, committed);
        if (counterpartAt >= 0) {
          if (!committed) continue;
          const oldId = partIdOf(merged[counterpartAt]);
          if (oldId !== undefined) indexById.delete(oldId);
          merged[counterpartAt] = p;
          if (id !== undefined) indexById.set(id, counterpartAt);
          continue;
        }
      }
    }
    if (id !== undefined) indexById.set(id, merged.length);
    merged.push(p);
  }
  return merged;
}

/** 从 parts 拼接结论文本：type==='text' 且非 synthetic 的 part.text 顺序串接。 */
export function concatText(parts: unknown[]): string {
  return (parts as Part[])
    .filter((p) => p.type === 'text' && !p.synthetic)
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('');
}
