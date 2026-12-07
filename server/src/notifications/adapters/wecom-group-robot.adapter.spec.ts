import * as crypto from 'crypto';
import { WecomGroupRobotAdapter } from './wecom-group-robot.adapter';

describe('WecomGroupRobotAdapter', () => {
  let adapter: WecomGroupRobotAdapter;
  const channel: any = {
    id: 'nc_0000000002',
    type: 'wecom_group_robot',
    config: {
      targetUrl:
        'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test-key',
    },
    secrets: {},
    enabled: true,
  };

  beforeEach(() => {
    adapter = new WecomGroupRobotAdapter();
  });

  it('type wecom_group_robot and supportsOutbound only', () => {
    expect(adapter.type).toBe('wecom_group_robot');
    expect(adapter.supportsOutbound).toBe(true);
    expect((adapter as any).verifyInbound).toBeUndefined();
  });

  it('throws when targetUrl missing', async () => {
    const noUrlChannel = { ...channel, config: {} };
    await expect(
      adapter.sendOutbound(noUrlChannel, { kind: 'text', text: 'hi' }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('POSTs markdown payload to wecom webhook URL', async () => {
    const captured: { url?: string; headers?: any; body?: string } = {};
    const originalFetch = global.fetch;
    global.fetch = jest
      .fn()
      .mockImplementation(async (url: string, init: any) => {
        captured.url = url;
        captured.headers = init.headers;
        captured.body = init.body;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ errcode: 0, errmsg: 'ok' }),
          json: async () => ({ errcode: 0, errmsg: 'ok' }),
          clone() {
            return { json: async () => ({ errcode: 0, errmsg: 'ok' }) } as any;
          },
        } as any;
      });
    try {
      const res = await adapter.sendOutbound(channel, {
        kind: 'markdown',
        text: 'hello **world**',
      });
      expect(captured.url).toBe(
        'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test-key',
      );
      const parsed = JSON.parse(captured.body!);
      expect(parsed).toEqual({
        msgtype: 'markdown',
        markdown: { content: 'hello **world**' },
      });
      expect(res.meta).toEqual(expect.objectContaining({ status: 200 }));
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('text kind uses msgtype text', async () => {
    let capturedBody: string | undefined;
    const originalFetch = global.fetch;
    global.fetch = jest
      .fn()
      .mockImplementation(async (_url: string, init: any) => {
        capturedBody = init.body;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ errcode: 0, errmsg: 'ok' }),
          json: async () => ({ errcode: 0, errmsg: 'ok' }),
          clone() {
            return { json: async () => ({ errcode: 0, errmsg: 'ok' }) } as any;
          },
        } as any;
      });
    try {
      await adapter.sendOutbound(channel, { kind: 'text', text: 'plain text' });
      const parsed = JSON.parse(capturedBody!);
      expect(parsed.msgtype).toBe('text');
      expect(parsed.text.content).toBe('plain text');
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('throws on non-ok response', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => 'internal error',
    } as any);
    try {
      await expect(
        adapter.sendOutbound(channel, { kind: 'text', text: 'hi' }),
      ).rejects.toThrow();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('throws on wecom errcode non-zero', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockImplementation(async () => {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ errcode: 400, errmsg: 'bad request' }),
        json: async () => ({ errcode: 400, errmsg: 'bad request' }),
        clone() {
          return {
            json: async () => ({ errcode: 400, errmsg: 'bad request' }),
          } as any;
        },
      } as any;
    });
    try {
      await expect(
        adapter.sendOutbound(channel, { kind: 'text', text: 'hi' }),
      ).rejects.toThrow('bad request');
    } finally {
      global.fetch = originalFetch;
    }
  });

  /** 记录请求并按 URL 返回不同响应（file/voice 有 upload + send 两次调用）。 */
  function mockFetch(
    onCall?: (url: string, init: any, index: number) => unknown,
  ): Array<{ url: string; init: any }> {
    const calls: Array<{ url: string; init: any }> = [];
    global.fetch = jest
      .fn()
      .mockImplementation(async (url: string, init: any) => {
        const index = calls.length;
        calls.push({ url, init });
        const override = onCall?.(url, init, index);
        if (override) return override;
        const body = String(url).includes('/cgi-bin/webhook/upload_media')
          ? { errcode: 0, media_id: 'mid_uploaded' }
          : { errcode: 0, errmsg: 'ok' };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(body),
          json: async () => body,
          clone() {
            return { json: async () => body } as any;
          },
        } as any;
      });
    return calls;
  }

  it('markdown_v2：msgtype=markdown_v2（表格可渲染）', async () => {
    const originalFetch = global.fetch;
    const calls = mockFetch();
    try {
      await adapter.sendOutbound(channel, {
        kind: 'markdown_v2',
        text: '| a | b |\n| - | - |\n| 1 | 2 |',
      });
      expect(JSON.parse(calls[0].init.body)).toEqual({
        msgtype: 'markdown_v2',
        markdown_v2: { content: '| a | b |\n| - | - |\n| 1 | 2 |' },
      });
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('image：base64 + md5 直接发送（不上传）', async () => {
    const originalFetch = global.fetch;
    const calls = mockFetch();
    const buffer = Buffer.from('fake-png-bytes');
    try {
      await adapter.sendOutbound(channel, {
        kind: 'image',
        text: '',
        media: { buffer, filename: 'chart.png' },
      });
      expect(calls).toHaveLength(1);
      expect(JSON.parse(calls[0].init.body)).toEqual({
        msgtype: 'image',
        image: {
          base64: buffer.toString('base64'),
          md5: crypto.createHash('md5').update(buffer).digest('hex'),
        },
      });
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('file：先 webhook upload_media 换 media_id，再发 file', async () => {
    const originalFetch = global.fetch;
    const calls = mockFetch();
    const buffer = Buffer.from('docx-bytes');
    try {
      await adapter.sendOutbound(channel, {
        kind: 'file',
        text: '',
        media: { buffer, filename: '报告.docx' },
      });
      expect(calls).toHaveLength(2);
      expect(calls[0].url).toContain(
        '/cgi-bin/webhook/upload_media?key=test-key&type=file',
      );
      expect(calls[0].init.body.constructor.name).toBe('FormData');
      expect(JSON.parse(calls[1].init.body)).toEqual({
        msgtype: 'file',
        file: { media_id: 'mid_uploaded' },
      });
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('voice：upload_media type=voice 后发送 voice', async () => {
    const originalFetch = global.fetch;
    const calls = mockFetch();
    try {
      await adapter.sendOutbound(channel, {
        kind: 'voice',
        text: '',
        media: { buffer: Buffer.from('amr'), filename: 'v.amr' },
      });
      expect(calls[0].url).toContain('type=voice');
      expect(JSON.parse(calls[1].init.body)).toEqual({
        msgtype: 'voice',
        voice: { media_id: 'mid_uploaded' },
      });
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('news：articles 透传', async () => {
    const originalFetch = global.fetch;
    const calls = mockFetch();
    const articles = [
      { title: '标题', description: '摘要', url: 'https://example.com' },
    ];
    try {
      await adapter.sendOutbound(channel, {
        kind: 'news',
        text: '',
        articles,
      });
      expect(JSON.parse(calls[0].init.body)).toEqual({
        msgtype: 'news',
        news: { articles },
      });
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('template_card：card 原样透传', async () => {
    const originalFetch = global.fetch;
    const calls = mockFetch();
    const card = { card_type: 'text_notice', main_title: { title: '标题' } };
    try {
      await adapter.sendOutbound(channel, {
        kind: 'template_card',
        text: '',
        card,
      });
      expect(JSON.parse(calls[0].init.body)).toEqual({
        msgtype: 'template_card',
        template_card: card,
      });
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('text 超过 2048 字节 → 明确报错（不静默截断）', async () => {
    await expect(
      adapter.sendOutbound(channel, {
        kind: 'text',
        text: '中'.repeat(700), // 2100 字节
      }),
    ).rejects.toThrow(/2048/);
  });

  it('file 缺少 media → 明确报错', async () => {
    await expect(
      adapter.sendOutbound(channel, { kind: 'file', text: '' }),
    ).rejects.toThrow(/media/);
  });
});
