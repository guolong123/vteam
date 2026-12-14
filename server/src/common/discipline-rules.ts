/**
 * 岗位「纪律固定提示」条目（`AgentRole.disciplineRules` JSON 列）的读写契约。
 *
 * 列形状：`[{ prompt: string, every: number }]`（可空）。
 * - `prompt`：前置到 user 消息的提醒正文（trim 后非空才生效）；
 * - `every`：注入频率，0=关闭；1=每条用户消息；N≥2=每 N 条用户消息注入一次。
 *
 * 单一事实来源：服务端 DTO/Service 写入前归一化、worker 注入前读取、web 侧同形镜像。
 * 读取一律走 `parseDisciplineRules`：列是 JSON，历史/手工数据可能不是数组或元素缺字段，
 * 这里做形状清洗（非法元素丢弃），避免注入路径因脏数据抛错。
 */

export interface DisciplineRule {
  prompt: string;
  every: number;
}

/** 注入频率缺省（条目未给 every 时）。 */
export const DEFAULT_DISCIPLINE_EVERY = 3;

/**
 * 把 `AgentRole.disciplineRules` 的原始 JSON 解析为合法条目数组。
 * - 非数组 / null → []；
 * - 元素非对象、prompt 非字符串或 trim 后为空 → 丢弃；
 * - every 非有限数或 <0 → 回退默认 3；向下取整。
 */
export function parseDisciplineRules(value: unknown): DisciplineRule[] {
  if (!Array.isArray(value)) return [];
  const rules: DisciplineRule[] = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
    if (!prompt) continue;
    const rawEvery = raw.every;
    const every =
      typeof rawEvery === 'number' && Number.isFinite(rawEvery) && rawEvery >= 0
        ? Math.floor(rawEvery)
        : DEFAULT_DISCIPLINE_EVERY;
    rules.push({ prompt, every });
  }
  return rules;
}
