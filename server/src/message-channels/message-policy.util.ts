/**
 * 消息处理策略（入站 Webhook 消息过滤/模板/路由）。
 * 按事件从渠道 config.messagePolicies[event] 加载策略；
 * 依赖 field-template.util.ts 的过滤/提取/渲染工具。
 */
import {
  evaluateFilter,
  extractVariables,
  renderMessageTemplate,
  type DeliveryTarget,
  type FilterRule,
  type MessagePolicyConfig,
  type MessagePolicyResult,
  type MessagePolicyVar,
} from './field-template.util';

export type {
  FilterAction,
  FilterCondition,
  FilterOp,
  FilterRule,
  MessagePolicyVar,
  DeliveryTarget,
  MessagePolicyConfig,
  MessagePolicyResult,
} from './field-template.util';

/** 收集 Webhook 入站请求信息（用于投递日志详情，签名/token 脱敏） */
export function collectRequestInfo(req: any): {
  method: string;
  contentType: string | null;
  headers: Record<string, string>;
} {
  const h = req?.headers ?? {};
  const get = (name: string): string | undefined => {
    const v = h[name] ?? h[name.toLowerCase()];
    if (v == null) return undefined;
    return String(Array.isArray(v) ? v[0] : v);
  };
  const mask = (v: string): string =>
    v.length > 12 ? `${v.slice(0, 8)}…${v.slice(-4)}` : '***';
  const headers: Record<string, string> = {};
  const candidates = [
    'content-type',
    'user-agent',
    'x-gitee-event',
    'x-gitee-token',
    'x-gitee-timestamp',
    'x-gitee-request-id',
    'x-github-event',
    'x-github-delivery',
    'x-hub-signature-256',
    'x-vteam-event',
    'x-vteam-signature',
    'x-vteam-event-id',
  ];
  for (const name of candidates) {
    const v = get(name);
    if (v == null) continue;
    headers[name] = /token|signature|secret/i.test(name) ? mask(v) : v;
  }
  return {
    method: String(req?.method ?? 'POST').toUpperCase(),
    contentType: get('content-type') ?? null,
    headers,
  };
}

/**
 * 跳过原因码（写入投递日志 meta.reasonCode，便于区分「规则丢弃」与「未配置策略」）。
 * - POLICY_DISCARD：策略命中 discard 规则
 * - NO_MATCHING_POLICY：该事件没有配置消息策略（彻底废弃 fieldMapping 兜底后一律不发送）
 * - EMPTY_POLICY_RENDER：策略放行但模板渲染结果为空
 */
export const MESSAGE_SKIP_REASONS = {
  POLICY_DISCARD: 'POLICY_DISCARD',
  NO_MATCHING_POLICY: 'NO_MATCHING_POLICY',
  EMPTY_POLICY_RENDER: 'EMPTY_POLICY_RENDER',
} as const;

/** 丢弃（discard）/未匹配策略的补充信息 */
export interface MessagePolicySkip {
  reason: string;
  /** 结构化原因码，写入投递日志 meta */
  reasonCode?: string;
  matchedRuleId?: string;
  /** 原始 Webhook JSON（供前端「开始监听」采集测试来源数据） */
  rawPayload?: any;
  /** 请求信息（method/url/headers 脱敏） */
  requestInfo?: any;
}

export interface MessagePolicyExecResult extends MessagePolicyResult {
  /** action='discard' 时返回 skip，caller 当作跳过处理 */
  skip?: MessagePolicySkip;
}

/**
 * 事件名归一化：Gitee 头里发的是 "Note Hook" / "Issue Hook" 这类空格写法，
 * 渠道配置里用的是 note_hooks / issue_hooks。策略匹配必须先精确、再归一化，
 * 否则策略会因事件名格式差异静默失效（用户配了规则却走旧兜底、监听采不到 body）。
 */
export function normalizePolicyEventKey(event: string): string {
  const e = (event || '').toLowerCase().trim();
  if (!e) return '';
  if (e.includes('tag_push')) return 'tag_push_hooks';
  if (
    e.includes('merge_request') ||
    e.includes('pull_request') ||
    e.includes('merge request')
  )
    return 'merge_request_hooks';
  if (e.includes('issue')) return 'issue_hooks';
  if (e.includes('note') || e.includes('comment')) return 'note_hooks';
  if (e === 'push' || e.includes('push')) return 'push_hooks';
  return e.replace(/[\s-]+/g, '_');
}

/**
 * 加载事件的消息策略（无配置/策略关闭时返回 null；caller 不再走任何兜底链路，直接 skip）。
 *
 * 主结构为规则数组 `config.messagePolicyRules`，一条规则只声明一个事件类型；
 * 兼容旧 `config.messagePolicies[event]`（线上存量配置若尚未迁移仍可用）。
 */
export function loadMessagePolicy(
  channel: { config?: any } | null | undefined,
  event: string,
): MessagePolicyConfig | null {
  if (!channel || !event) return null;
  const config = (channel as any).config ?? {};
  const normalized = normalizePolicyEventKey(event);
  const isValid = (candidate: unknown): MessagePolicyConfig | null => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
      return null;
    const cfg = candidate as MessagePolicyConfig;
    if (cfg.enabled === false) return null;
    if (!Array.isArray(cfg.filters)) return null;
    if (!Array.isArray(cfg.template?.variables)) return null;
    return cfg;
  };

  // 新结构：规则数组，一条规则一个事件类型
  const rules = config.messagePolicyRules;
  if (Array.isArray(rules)) {
    const rule = rules.find(
      (r: any) =>
        r &&
        (r.event === event ||
          String(r.event ?? '').toLowerCase() === event.toLowerCase() ||
          normalizePolicyEventKey(String(r.event ?? '')) === normalized),
    );
    return rule ? isValid(rule) : null;
  }

  // 兼容旧结构：per-event map
  const policies = config.messagePolicies;
  if (!policies || typeof policies !== 'object') return null;
  const keys = Object.keys(policies);
  const key =
    keys.find((k) => k === event || k.toLowerCase() === event.toLowerCase()) ??
    keys.find((k) => normalizePolicyEventKey(k) === normalized);
  return key ? isValid(policies[key]) : null;
}

/** 归一化投递目标（防御非对象/缺省/非法字段） */
function normalizeTarget(t: any): DeliveryTarget {
  if (!t || typeof t !== 'object') {
    return { mode: 'teams', teams: [], route: 'main' };
  }
  const teams = Array.isArray(t.teams)
    ? t.teams.filter((x) => typeof x === 'string')
    : [];
  return {
    mode: t.mode === 'member' ? 'member' : 'teams',
    teams,
    member: typeof t.member === 'string' ? t.member : undefined,
    route: t.route === 'mention' ? 'mention' : 'main',
  };
}

/** 执行消息策略：过滤 → 提取变量 → 渲染模板 → 计算投递目标 */
export function executeMessagePolicy(
  policy: MessagePolicyConfig,
  event: string,
  data: any,
): MessagePolicyExecResult {
  const deliveryTarget = normalizeTarget(policy.targets);
  const filters = policy.filters ?? [];
  const defaultAction =
    policy.defaultAction === 'discard' ? 'discard' : 'deliver';
  const variables: MessagePolicyVar[] = policy.template?.variables ?? [];
  const content =
    typeof policy.template?.content === 'string' ? policy.template.content : '';

  const { action, matchedRule } = evaluateFilter(filters, defaultAction, data);
  if (action === 'discard') {
    return {
      action,
      variables: {},
      rendered: '',
      deliveryTarget,
      skip: {
        reason: '过滤规则丢弃该消息',
        matchedRuleId: matchedRule?.id ?? undefined,
      },
    };
  }
  const extracted = extractVariables(variables, data);
  const rendered = renderMessageTemplate(content, variables, data);
  return {
    action,
    matchedRule,
    variables: extracted,
    rendered,
    deliveryTarget,
  };
}

/** 便捷：load + execute 一步到位（无策略返回 null） */
export function runMessagePolicy(
  channel: { config?: any } | null | undefined,
  event: string,
  data: any,
): MessagePolicyExecResult | null {
  const policy = loadMessagePolicy(channel, event);
  if (!policy) return null;
  return executeMessagePolicy(policy, event, data);
}

/** 策略 → 入站指令表现（三个 adapter 共用），null 表示未处理（回退旧 fieldMapping 链路） */
export interface PolicyInboundResult {
  skip?: MessagePolicySkip;
  deliver?: {
    text: string;
    senderName?: string;
    deliveryMeta: Record<string, any>;
  };
}

/**
 * 按事件加载消息策略并构建入站结果（所有入站渠道统一）：
 * - skip：策略命中 discard / 事件无策略 / 模板渲染为空 → adapter 返回 skip 指令，
 *   由投递层写 skipped 记录并在 meta 注明原因码与原因；**不再发送任何消息**。
 * - deliver：策略放行且模板有内容 → adapter 返回带 deliveryMeta 的 post_message。
 *
 * 彻底废弃 fieldMapping / _default / legacy / 内置模板兜底：没有匹配策略就不发消息。
 */
export function buildPolicyInbound(
  channel: { config?: any } | null | undefined,
  event: string,
  data: any,
  dedupKey?: string,
  req?: any,
): PolicyInboundResult {
  const r = runMessagePolicy(channel, event, data);
  const requestInfo = req ? collectRequestInfo(req) : undefined;
  if (!r) {
    return {
      skip: {
        reason: `未匹配到消息策略：事件 "${event || '(空)'}" 未在渠道 messagePolicies 中配置，已停止发送（不再走 fieldMapping 兜底）`,
        reasonCode: MESSAGE_SKIP_REASONS.NO_MATCHING_POLICY,
        rawPayload: data,
        requestInfo,
      },
    };
  }
  if (r.skip) {
    return {
      skip: {
        ...r.skip,
        reasonCode: MESSAGE_SKIP_REASONS.POLICY_DISCARD,
        rawPayload: data,
        requestInfo,
      },
    };
  }
  if (!r.rendered) {
    return {
      skip: {
        reason:
          '消息策略放行但模板渲染结果为空，已停止发送（请检查字段提取路径与 {{变量}} 配置）',
        reasonCode: MESSAGE_SKIP_REASONS.EMPTY_POLICY_RENDER,
        rawPayload: data,
        requestInfo,
      },
    };
  }
  return {
    deliver: {
      text: r.rendered,
      senderName: r.variables.user || undefined,
      deliveryMeta: {
        event,
        matchedRuleId: r.matchedRule?.id ?? null,
        action: r.action,
        variables: r.variables,
        deliveryTarget: r.deliveryTarget,
        rendered: r.rendered,
        rawPayload: data,
        requestInfo,
      },
    },
  };
}
