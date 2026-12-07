/**
 * 通知渠道适配器抽象与宿主契约（integrations-refactor D2：适配器框架拆分 outbound-only）。
 */

export interface NotificationChannelResolved {
  id: string;
  type: string;
  name?: string;
  config: Record<string, any>;
  secrets: Record<string, any>;
  enabled: boolean;
  lastStatus?: string | null;
  lastError?: string | null;
}

/**
 * 出站消息类型。
 *
 * - `markdown` / `text` / `question_card`：通用文本形态（webhook 适配器只用这三种）。
 * - `markdown_v2` / `image` / `news` / `file` / `voice` / `template_card`：企微群机器人
 *   原生支持的完整类型集（见 wecom-group-robot.adapter）。
 *   适配器不认识某类型时应降级为 markdown 文本，而不是丢消息。
 */
export type OutboundMessageKind =
  | 'markdown'
  | 'markdown_v2'
  | 'text'
  | 'image'
  | 'news'
  | 'file'
  | 'voice'
  | 'template_card'
  | 'question_card';

/** `image` / `file` / `voice` 的二进制附件（由适配器按渠道协议编码或上传）。 */
export interface OutboundMedia {
  buffer: Buffer;
  filename: string;
}

/** `news` 图文条目（企微限制 1~8 条）。 */
export interface OutboundArticle {
  title: string;
  description?: string;
  url?: string;
  picurl?: string;
}

export interface OutboundMessage {
  kind: OutboundMessageKind;
  title?: string;
  text: string;
  actions?: { key: string; label: string }[];
  aqId?: string;
  /** `image` / `file` / `voice`：二进制附件（必须由调用方读好字节）。 */
  media?: OutboundMedia;
  /** `news`：图文条目。 */
  articles?: OutboundArticle[];
  /** `template_card`：卡片 JSON（原样透传企微协议）。 */
  card?: Record<string, unknown>;
}

/**
 * 抽象通知适配器：每种通知类型实现一个子类（webhook/wecom_group_robot）。
 *
 * 能力面：
 * - sendOutbound(channel, msg)：抽象，发送出站消息；
 */
export abstract class NotificationAdapter {
  abstract readonly type: string;

  supportsOutbound?: boolean;

  abstract sendOutbound(
    channel: NotificationChannelResolved,
    msg: OutboundMessage,
  ): Promise<{ externalId: string | null; meta?: Record<string, any> }>;
}
