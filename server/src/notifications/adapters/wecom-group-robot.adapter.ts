import * as crypto from 'crypto';
import { BadRequestException, Injectable } from '@nestjs/common';
import {
  NotificationAdapter,
  NotificationChannelResolved,
  OutboundMedia,
  OutboundMessage,
} from '../notification-adapter';
import { NOTIFICATION_TYPES } from '../notification.constants';

/**
 * 企微「消息推送（原群机器人）」webhook 适配器。
 *
 * 官方支持 8 种消息类型（developer.work.weixin.qq.com/document/path/99110）：
 * text / markdown / markdown_v2 / image / news / file / voice / template_card。
 *
 * 约束（官方文档）：
 * - text ≤2048 字节、markdown(-v2) ≤4096 字节（UTF-8）；
 * - image ≤2MB（base64 + md5 直接发，无需上传）；
 * - voice ≤2MB、file ≤20MB：先调 webhook 专属 upload_media 换 media_id 再发；
 * - news 1~8 条；template_card 原样透传。
 *
 * 表格只有 **markdown_v2** 支持（markdown 的语法子集不含表格）；markdown_v2
 * 不支持字体颜色与 @群成员，旧客户端（<4.1.36 / 安卓 <4.1.38）显示为纯文本。
 */
const LIMITS = {
  text: 2048,
  markdown: 4096,
  image: 2 * 1024 * 1024,
  voice: 2 * 1024 * 1024,
  file: 20 * 1024 * 1024,
} as const;

@Injectable()
export class WecomGroupRobotAdapter extends NotificationAdapter {
  readonly type = NOTIFICATION_TYPES.wecom_group_robot;

  supportsOutbound = true;

  async sendOutbound(
    channel: NotificationChannelResolved,
    msg: OutboundMessage,
  ): Promise<{ externalId: string | null; meta?: Record<string, any> }> {
    const targetUrl: string | undefined =
      (channel.config as Record<string, any>)?.targetUrl ??
      (channel.config as Record<string, any>)?.webhookUrl ??
      (channel.config as Record<string, any>)?.url;
    if (!targetUrl) {
      throw new BadRequestException({
        code: 'BAD_REQUEST',
        message: 'config.targetUrl is required for outbound',
      });
    }

    const payload = await this.buildPayload(targetUrl, msg);

    try {
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(
          `wecom group robot POST failed ${res.status}: ${errText.slice(0, 512)}`,
        );
      }
      // WeCom robot returns JSON { errcode:0, errmsg:"ok" }
      let json: any = null;
      try {
        json = await res.clone().json();
      } catch {}
      if (json && typeof json.errcode === 'number' && json.errcode !== 0) {
        throw new Error(json.errmsg ?? `wecom errcode=${json.errcode}`);
      }
      // no external id from robot, return null or cloned json id
      const externalId = json?.id?.toString() ?? null;
      return { externalId, meta: { status: res.status } };
    } catch (e) {
      throw e;
    }
  }

  /** OutboundMessage → 企微 webhook 请求体（file/voice 会先上传换 media_id）。 */
  private async buildPayload(
    targetUrl: string,
    msg: OutboundMessage,
  ): Promise<Record<string, unknown>> {
    switch (msg.kind) {
      case 'text':
        return {
          msgtype: 'text',
          text: { content: this.limitText(msg.text, LIMITS.text) },
        };
      case 'markdown_v2':
        return {
          msgtype: 'markdown_v2',
          markdown_v2: { content: this.limitText(msg.text, LIMITS.markdown) },
        };
      case 'image': {
        const media = this.requireMedia(msg);
        this.assertSize(media.buffer, LIMITS.image, 'image');
        return {
          msgtype: 'image',
          image: {
            base64: media.buffer.toString('base64'),
            md5: crypto.createHash('md5').update(media.buffer).digest('hex'),
          },
        };
      }
      case 'file':
      case 'voice': {
        const media = this.requireMedia(msg);
        this.assertSize(
          media.buffer,
          msg.kind === 'file' ? LIMITS.file : LIMITS.voice,
          msg.kind,
        );
        const mediaId = await this.uploadWebhookMedia(
          targetUrl,
          msg.kind,
          media,
        );
        return msg.kind === 'file'
          ? { msgtype: 'file', file: { media_id: mediaId } }
          : { msgtype: 'voice', voice: { media_id: mediaId } };
      }
      case 'news': {
        const articles = (msg.articles ?? []).slice(0, 8);
        if (articles.length === 0) {
          throw new BadRequestException({
            code: 'BAD_REQUEST',
            message: 'news 需要 articles（1~8 条）',
          });
        }
        return { msgtype: 'news', news: { articles } };
      }
      case 'template_card': {
        if (!msg.card) {
          throw new BadRequestException({
            code: 'BAD_REQUEST',
            message: 'template_card 需要 card JSON',
          });
        }
        return { msgtype: 'template_card', template_card: msg.card };
      }
      case 'markdown':
      case 'question_card':
      default:
        return {
          msgtype: 'markdown',
          markdown: { content: this.limitText(msg.text, LIMITS.markdown) },
        };
    }
  }

  /**
   * webhook 专属素材上传（与应用的 media/upload 不同：URL 带 webhook 的 key）。
   * 官方：POST https://qyapi.weixin.qq.com/cgi-bin/webhook/upload_media?key=KEY&type=TYPE
   */
  private async uploadWebhookMedia(
    targetUrl: string,
    type: 'file' | 'voice',
    media: OutboundMedia,
  ): Promise<string> {
    const url = new URL(targetUrl);
    const key = url.searchParams.get('key');
    if (!key) {
      throw new BadRequestException({
        code: 'BAD_REQUEST',
        message: 'webhook URL 缺少 key，无法上传 file/voice',
      });
    }
    const uploadUrl =
      `${url.origin}/cgi-bin/webhook/upload_media?key=` +
      `${encodeURIComponent(key)}&type=${type}`;
    const form = new FormData();
    form.append(
      'media',
      new Blob([new Uint8Array(media.buffer)]),
      media.filename,
    );
    const res = await fetch(uploadUrl, { method: 'POST', body: form });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `wecom webhook upload_media failed ${res.status}: ${errText.slice(0, 512)}`,
      );
    }
    const json: any = await res.json().catch(() => null);
    if (!json || json.errcode !== 0 || typeof json.media_id !== 'string') {
      throw new Error(
        `wecom webhook upload_media error: ${json?.errmsg ?? 'invalid response'} (errcode=${json?.errcode})`,
      );
    }
    return json.media_id;
  }

  private requireMedia(msg: OutboundMessage): OutboundMedia {
    if (!msg.media) {
      throw new BadRequestException({
        code: 'BAD_REQUEST',
        message: `${msg.kind} 需要 media（二进制附件）`,
      });
    }
    return msg.media;
  }

  private assertSize(buffer: Buffer, maxBytes: number, kind: string): void {
    if (buffer.length > maxBytes) {
      throw new BadRequestException({
        code: 'BAD_REQUEST',
        message: `${kind} 附件 ${buffer.length} 字节，超过企微 webhook 上限 ${maxBytes} 字节`,
      });
    }
  }

  /** 按 UTF-8 **字节**校验长度（中文字符多字节，不能按字符数算）。 */
  private limitText(text: string, maxBytes: number): string {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > maxBytes) {
      throw new BadRequestException({
        code: 'BAD_REQUEST',
        message: `消息内容 ${bytes} 字节，超过企微 webhook 上限 ${maxBytes} 字节；请分段发送`,
      });
    }
    return text;
  }
}
