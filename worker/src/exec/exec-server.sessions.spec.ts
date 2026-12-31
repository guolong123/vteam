/**
 * T10 会话/模型端点测试（计划 T10 / 决策 D3：控制面彻底不直连 opencode）。
 *
 * 真实启动 ExecServer（port 0 随机），mock OpenCodeDriver 接缝，覆盖：
 * - 五个新端点的 happy path：响应形状 + **驱动被以正确参数调用**
 *   （delivery 透传、createSession 带模型、分页 query 透传）
 * - 鉴权：缺 / 错 X-Worker-Token → 401（**每个**端点都断言）
 * - 路径段解析：`:id` 解码正确、**段数不对不命中**
 * - 错误映射：驱动 404 → 404（会话失效）；429 → 429；其它 → 502
 * - abort 幂等：未知会话（驱动 resolve / 驱动抛 404）都返回成功
 *
 * ⚠️ 这些端点的**唯一**出口是 OpenCodeDriver 接缝——测试断言「驱动被调用成什么样」，
 * 而不是断言 HTTP 出站请求（那是被驱动端实现自己的事，T9 负责）。
 */

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { EventSender } from '../client/event-client';
import {
  DriverMessage,
  DriverModelInfo,
  DriverRequestError,
  OpenCodeDriver,
} from '../driver/opencode-driver';
import { ExecServer, parseSessionActionPath } from './exec-server';

const SILENT_LOGGER = { info: () => undefined, warn: () => undefined, error: () => undefined };
const WORKER_TOKEN = 'tok-secret';

/** mock 驱动：每个方法都是 jest.fn，便于断言调用参数。 */
function mockDriver(): {
  driver: OpenCodeDriver;
  createSession: jest.Mock;
  sendMessage: jest.Mock;
  getMessages: jest.Mock;
  abort: jest.Mock;
  listModels: jest.Mock;
  listIntegrations: jest.Mock;
  exportSession: jest.Mock;
  importSession: jest.Mock;
  deleteSession: jest.Mock;
} {
  const createSession = jest.fn().mockResolvedValue('ses_new');
  const sendMessage = jest.fn().mockResolvedValue({ messageId: 'inbox_1' });
  const getMessages = jest.fn().mockResolvedValue([]);
  const abort = jest.fn().mockResolvedValue(undefined);
  const listModels = jest.fn().mockResolvedValue([]);
  const listIntegrations = jest.fn().mockResolvedValue([]);
  const exportSession = jest.fn().mockResolvedValue({
    data: { info: {}, messages: [] },
    messageCount: 0,
    byteSize: 0,
  });
  const importSession = jest
    .fn()
    .mockResolvedValue({ sessionId: 'ses_orig', messageCount: 0 });
  const deleteSession = jest.fn().mockResolvedValue(undefined);
  const driver = {
    baseUrl: 'http://127.0.0.1:4199',
    authPassword: '',
    createSession,
    sendMessage,
    getMessages,
    abort,
    listModels,
    listIntegrations,
    exportSession,
    importSession,
    deleteSession,
  } as unknown as OpenCodeDriver;
  return {
    driver,
    createSession,
    sendMessage,
    getMessages,
    abort,
    listModels,
    listIntegrations,
    exportSession,
    importSession,
    deleteSession,
  };
}

/** 事件 sender（不发网络请求）。 */
function createSender(): EventSender {
  const fetchImpl = (async () => {
    return { ok: true, status: 202, statusText: 'Accepted' } as Response;
  }) as typeof fetch;
  return new EventSender({
    serverUrl: 'http://server:3000',
    workerId: 'w_test',
    workerToken: WORKER_TOKEN,
    startSeq: 0,
    bootId: 'boot',
    fetchImpl,
    maxRetries: 0,
    logger: { warn: () => undefined, error: () => undefined },
  });
}

interface JsonResponse {
  status: number;
  body: Record<string, unknown>;
}

/** 通用请求（可带 X-Worker-Token；body 缺省 = 不发 body）。 */
function request(
  port: number,
  method: string,
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<JsonResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opts.token !== undefined) {
      headers['X-Worker-Token'] = opts.token;
    }
    let data: string | undefined;
    if (opts.body !== undefined) {
      data = JSON.stringify(opts.body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(data));
    }
    const req = http.request(
      { host: '127.0.0.1', port, path, method, headers },
      (res) => {
        let chunks = '';
        res.on('data', (c: Buffer) => {
          chunks += c.toString('utf8');
        });
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(chunks || '{}') }),
        );
      },
    );
    req.on('error', reject);
    if (data !== undefined) {
      req.write(data);
    }
    req.end();
  });
}

/** 起一个带 mock 驱动的 ExecServer。 */
async function startExec(
  driver: OpenCodeDriver,
  extra: { workDir?: string; maxSessionImportBytes?: number } = {},
): Promise<{ port: number; stop: () => Promise<void> }> {
  const exec = new ExecServer({
    errorPolicy: 'abort',
    port: 0,
    driver,
    sender: createSender(),
    workerToken: WORKER_TOKEN,
    logger: SILENT_LOGGER,
    ...(extra.workDir !== undefined ? { workDir: extra.workDir } : {}),
    ...(extra.maxSessionImportBytes !== undefined
      ? { maxSessionImportBytes: extra.maxSessionImportBytes }
      : {}),
  });
  const port = await exec.start();
  return { port, stop: () => exec.stop() };
}

/** 让驱动的 sendMessage 回执一个指定的投递策略。 */
function driverSendMessageDelivery(driver: OpenCodeDriver, delivery: 'steer' | 'queue'): void {
  const sendMessage = driver.sendMessage as jest.Mock;
  sendMessage.mockResolvedValue({ messageId: 'inbox_1', delivery });
}

describe('T10 会话/模型端点（决策 D3：控制面不再直连 opencode）', () => {
  describe('POST /sessions（创建会话）', () => {
    it('200 {sessionId} + 驱动收到模型', async () => {
      const { driver, createSession } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions', {
          token: WORKER_TOKEN,
          body: { model: { providerID: 'opencode', modelID: 'gpt-5' } },
        });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ sessionId: 'ses_new' });
        // createSession 现签名为 (model, agentPreset?, agentSystem?)：
        // 本端点只下发模型，后两个参数缺省（undefined）。断言显式写出，避免以后
        // 再加中间参数时又被 jest 的「参数个数不同」判红。
        expect(createSession).toHaveBeenCalledWith(
          { providerID: 'opencode', modelID: 'gpt-5' },
          undefined,
          undefined,
        );
      } finally {
        await stop();
      }
    });

    it('无 body 时用被驱动端默认模型（model 缺席 → undefined）', async () => {
      const { driver, createSession } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions', { token: WORKER_TOKEN });
        expect(res.status).toBe(200);
        expect(createSession).toHaveBeenCalledWith(undefined, undefined, undefined);
      } finally {
        await stop();
      }
    });

    it('model 形状非法 → 400（不静默丢弃调用方意图）', async () => {
      const { driver, createSession } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions', {
          token: WORKER_TOKEN,
          body: { model: { providerID: 'opencode' } },
        });
        expect(res.status).toBe(400);
        expect(createSession).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('请求体不是 JSON 对象 → 400', async () => {
      const { driver, createSession } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions', {
          token: WORKER_TOKEN,
          body: 'not-an-object',
        });
        expect(res.status).toBe(400);
        expect(createSession).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('缺 / 错 X-Worker-Token → 401', async () => {
      const { driver, createSession } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const missing = await request(port, 'POST', '/sessions', { body: {} });
        expect(missing.status).toBe(401);
        const wrong = await request(port, 'POST', '/sessions', {
          token: 'not-the-token',
          body: {},
        });
        expect(wrong.status).toBe(401);
        expect(createSession).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('非 POST → 405', async () => {
      const { driver } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'GET', '/sessions', { token: WORKER_TOKEN });
        expect(res.status).toBe(405);
      } finally {
        await stop();
      }
    });
  });

  describe('POST /sessions/:id/prompt（下发提示，入队式）', () => {
    it('200 {sessionId, messageId, delivery, admitted} + delivery 透传给驱动', async () => {
      const { driver, sendMessage } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/ses_1/prompt', {
          token: WORKER_TOKEN,
          body: {
            prompt: '你好',
            delivery: 'queue',
            model: { providerID: 'opencode', modelID: 'gpt-5' },
            agent: 'build',
            directory: '/work',
            system: 'SYS',
          },
        });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          sessionId: 'ses_1',
          messageId: 'inbox_1',
          delivery: 'queue',
          admitted: true,
        });
        // 响应里**没有**「agent 已答复」类字段——语义是「已入队」
        expect(res.body.completed).toBeUndefined();
        expect(res.body.answered).toBeUndefined();
        expect(sendMessage).toHaveBeenCalledWith('ses_1', {
          model: { providerID: 'opencode', modelID: 'gpt-5' },
          agent: 'build',
          parts: [{ type: 'text', text: '你好' }],
          directory: '/work',
          system: 'SYS',
          delivery: 'queue',
        });
      } finally {
        await stop();
      }
    });

    it('steer 投递同样透传', async () => {
      const { driver, sendMessage } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/ses_1/prompt', {
          token: WORKER_TOKEN,
          body: { prompt: 'x', delivery: 'steer' },
        });
        expect(res.status).toBe(200);
        expect(res.body.delivery).toBe('steer');
        expect(sendMessage).toHaveBeenCalledWith(
          'ses_1',
          expect.objectContaining({ delivery: 'steer' }),
        );
      } finally {
        await stop();
      }
    });

    it('投递策略以**驱动回执**为准（被驱动端调整过 → 回执值）', async () => {
      const { driver } = mockDriver();
      driverSendMessageDelivery(driver, 'queue');
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/ses_1/prompt', {
          token: WORKER_TOKEN,
          body: { prompt: 'x', delivery: 'steer' },
        });
        expect(res.status).toBe(200);
        expect(res.body.delivery).toBe('queue');
      } finally {
        await stop();
      }
    });

    it('驱动无回执（v1）时 messageId 缺席（不编造）', async () => {
      const { driver, sendMessage } = mockDriver();
      sendMessage.mockResolvedValue({});
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/ses_1/prompt', {
          token: WORKER_TOKEN,
          body: { prompt: 'x' },
        });
        expect(res.status).toBe(200);
        expect(res.body.messageId).toBeUndefined();
        expect(res.body.admitted).toBe(true);
      } finally {
        await stop();
      }
    });

    it('缺 prompt → 400；delivery 非法 → 400', async () => {
      const { driver, sendMessage } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const missing = await request(port, 'POST', '/sessions/ses_1/prompt', {
          token: WORKER_TOKEN,
          body: {},
        });
        expect(missing.status).toBe(400);
        const badDelivery = await request(port, 'POST', '/sessions/ses_1/prompt', {
          token: WORKER_TOKEN,
          body: { prompt: 'x', delivery: 'yolo' },
        });
        expect(badDelivery.status).toBe(400);
        expect(sendMessage).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('缺 / 错 X-Worker-Token → 401', async () => {
      const { driver, sendMessage } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const missing = await request(port, 'POST', '/sessions/ses_1/prompt', {
          body: { prompt: 'x' },
        });
        expect(missing.status).toBe(401);
        const wrong = await request(port, 'POST', '/sessions/ses_1/prompt', {
          token: 'nope',
          body: { prompt: 'x' },
        });
        expect(wrong.status).toBe(401);
        expect(sendMessage).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });
  });

  describe('POST /sessions/:id/abort（中断，幂等）', () => {
    it('200 {sessionId, interrupted:false} + 驱动收到会话 id', async () => {
      const { driver, abort } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/ses_1/abort', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ sessionId: 'ses_1', interrupted: false });
        expect(abort).toHaveBeenCalledWith('ses_1');
      } finally {
        await stop();
      }
    });

    it('未知会话 → 成功（驱动 resolve，幂等空操作）', async () => {
      const { driver, abort } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/ses_unknown/abort', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(200);
        expect(res.body.interrupted).toBe(false);
        expect(abort).toHaveBeenCalledWith('ses_unknown');
      } finally {
        await stop();
      }
    });

    it('驱动抛 404（会话已不存在）→ 仍是成功（幂等）', async () => {
      const { driver, abort } = mockDriver();
      abort.mockRejectedValue(new DriverRequestError('session not found', 404));
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/ses_gone/abort', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ sessionId: 'ses_gone', interrupted: false });
      } finally {
        await stop();
      }
    });

    it('缺 / 错 X-Worker-Token → 401', async () => {
      const { driver, abort } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const missing = await request(port, 'POST', '/sessions/ses_1/abort');
        expect(missing.status).toBe(401);
        const wrong = await request(port, 'POST', '/sessions/ses_1/abort', {
          token: 'nope',
        });
        expect(wrong.status).toBe(401);
        expect(abort).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });
  });

  describe('GET /sessions/:id/messages（读消息，可分页）', () => {
    it('200 {sessionId, messages} + 消息是 vteam 渲染模型形状', async () => {
      const { driver, getMessages } = mockDriver();
      const messages: DriverMessage[] = [
        {
          info: { id: 'msg_1', role: 'assistant', providerID: 'opencode', modelID: 'gpt-5' },
          parts: [{ id: 'prt_1', type: 'text', text: '你好' }],
        },
      ];
      getMessages.mockResolvedValue(messages);
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'GET', '/sessions/ses_1/messages', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          sessionId: 'ses_1',
          messages: [
            {
              info: {
                id: 'msg_1',
                role: 'assistant',
                providerID: 'opencode',
                modelID: 'gpt-5',
              },
              parts: [{ id: 'prt_1', type: 'text', text: '你好' }],
            },
          ],
        });
        expect(getMessages).toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('分页 query（limit/order/cursor）透传给驱动', async () => {
      const { driver, getMessages } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(
          port,
          'GET',
          '/sessions/ses_1/messages?limit=20&order=desc&cursor=cur_9',
          { token: WORKER_TOKEN },
        );
        expect(res.status).toBe(200);
        expect(getMessages).toHaveBeenCalledWith('ses_1', {
          limit: 20,
          order: 'desc',
          cursor: 'cur_9',
        });
      } finally {
        await stop();
      }
    });

    it('分页参数非法 → 400', async () => {
      const { driver, getMessages } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const badLimit = await request(port, 'GET', '/sessions/ses_1/messages?limit=0', {
          token: WORKER_TOKEN,
        });
        expect(badLimit.status).toBe(400);
        const badOrder = await request(port, 'GET', '/sessions/ses_1/messages?order=up', {
          token: WORKER_TOKEN,
        });
        expect(badOrder.status).toBe(400);
        expect(getMessages).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('maxPartChars 非法（0/负数/小数/非数字）→ 400 且不调驱动', async () => {
      const { driver, getMessages } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        for (const bad of ['0', '-1', '1.5', 'abc']) {
          const res = await request(
            port,
            'GET',
            `/sessions/ses_1/messages?maxPartChars=${bad}`,
            { token: WORKER_TOKEN },
          );
          expect(res.status).toBe(400);
        }
        expect(getMessages).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('perf：传 maxPartChars=2048 → worker 出口截断 parts（text 正文不截断），payload 体积显著下降', async () => {
      const { driver, getMessages } = mockDriver();
      // 模拟线上真实形状：tool 输出远大于正文（v2 驱动映射后还会约 2× 膨胀）
      const bigText = 't'.repeat(50_000);
      const bigOutput = 'o'.repeat(400_000);
      const messages: DriverMessage[] = [
        {
          info: { id: 'msg_1', role: 'assistant' },
          parts: [
            { id: 'prt_text', type: 'text', text: bigText },
            {
              id: 'prt_tool',
              callID: 'call_1',
              type: 'tool',
              tool: 'bash',
              state: {
                status: 'completed',
                output: bigOutput,
                content: [{ type: 'text', text: bigOutput }],
              },
              time: { start: 1, end: 2 },
            },
          ],
        },
      ];
      getMessages.mockResolvedValue(messages);
      const { port, stop } = await startExec(driver);
      try {
        // ① 不传 maxPartChars：完整返回（行为逐字节不变，其它调用方依赖）
        const full = await request(port, 'GET', '/sessions/ses_1/messages', {
          token: WORKER_TOKEN,
        });
        expect(full.status).toBe(200);
        expect(full.body.messages).toEqual(messages);

        // ② 传 maxPartChars=2048：worker 出口即截断
        const capped = await request(
          port,
          'GET',
          '/sessions/ses_1/messages?limit=20&order=desc&maxPartChars=2048',
          { token: WORKER_TOKEN },
        );
        expect(capped.status).toBe(200);
        const cappedBody = capped.body as {
          messages: Array<{ parts: any[] }>;
        };
        const cappedParts = cappedBody.messages[0].parts;
        // text part 正文不截断（服务端 content.text 由 text parts 拼接）
        expect(cappedParts[0].text).toBe(bigText);
        // tool state 内容截断；结构/身份键保留
        expect(cappedParts[1].id).toBe('prt_tool');
        expect(cappedParts[1].callID).toBe('call_1');
        expect(cappedParts[1].tool).toBe('bash');
        expect(cappedParts[1].time).toEqual({ start: 1, end: 2 });
        expect(cappedParts[1].state.output.length).toBeLessThan(2100);
        expect(cappedParts[1].state.output.endsWith('已截断）')).toBe(true);
        expect(cappedParts[1].state.content[0].text.length).toBeLessThan(2100);

        // ③ payload 体积前后对比（单条 50KB 文本 + 2×50KB tool 输出）
        const beforeBytes = Buffer.byteLength(
          JSON.stringify(full.body),
          'utf8',
        );
        const afterBytes = Buffer.byteLength(
          JSON.stringify(capped.body),
          'utf8',
        );
        expect(afterBytes).toBeLessThan(beforeBytes / 10);
        // 体积对比写入测试日志，便于验收报告引用
        // eslint-disable-next-line no-console
        console.info(
          `[perf] worker messages payload: before=${beforeBytes}B after=${afterBytes}B`,
        );

        // maxPartChars 不下发驱动（驱动只认分页三参）
        expect(getMessages).toHaveBeenCalledWith('ses_1', {
          limit: 20,
          order: 'desc',
        });
      } finally {
        await stop();
      }
    });

    it('缺 / 错 X-Worker-Token → 401', async () => {
      const { driver, getMessages } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const missing = await request(port, 'GET', '/sessions/ses_1/messages');
        expect(missing.status).toBe(401);
        const wrong = await request(port, 'GET', '/sessions/ses_1/messages', {
          token: 'nope',
        });
        expect(wrong.status).toBe(401);
        expect(getMessages).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });
  });

  describe('GET /models（模型目录）', () => {
    it('200 {models:[…]} + **不是**被驱动端的 {location,data} 包装', async () => {
      const { driver, listModels } = mockDriver();
      const models: DriverModelInfo[] = [
        {
          id: 'opencode/gpt-5',
          name: 'GPT-5',
          providerID: 'opencode',
          modelID: 'gpt-5',
          status: 'active',
        },
      ];
      listModels.mockResolvedValue(models);
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'GET', '/models', { token: WORKER_TOKEN });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          models: [
            {
              id: 'opencode/gpt-5',
              name: 'GPT-5',
              providerID: 'opencode',
              modelID: 'gpt-5',
              status: 'active',
            },
          ],
        });
        // 上游包装形状不许漏出去
        expect(res.body.location).toBeUndefined();
        expect(res.body.data).toBeUndefined();
        expect(listModels).toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('缺 / 错 X-Worker-Token → 401', async () => {
      const { driver, listModels } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const missing = await request(port, 'GET', '/models');
        expect(missing.status).toBe(401);
        const wrong = await request(port, 'GET', '/models', { token: 'nope' });
        expect(wrong.status).toBe(401);
        expect(listModels).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });
  });

  describe('GET /integrations（opencode 集成注册表 = 可配置 provider 全集）', () => {
    it('200 {integrations:[…]}：归一条目透传，不透传被驱动端包装', async () => {
      const { driver, listIntegrations } = mockDriver();
      listIntegrations.mockResolvedValue([
        { id: 'opencode-go', name: 'OpenCode Go', apiKey: true, envNames: ['OPENCODE_API_KEY'] },
        { id: 'env-only', name: 'Env Only', apiKey: false },
      ]);
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'GET', '/integrations', { token: WORKER_TOKEN });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          integrations: [
            { id: 'opencode-go', name: 'OpenCode Go', apiKey: true, envNames: ['OPENCODE_API_KEY'] },
            { id: 'env-only', name: 'Env Only', apiKey: false },
          ],
        });
        // 上游包装不许漏出去（v2 是 {location,data} / {methods,connections}）
        expect(res.body.location).toBeUndefined();
        expect(res.body.data).toBeUndefined();
        expect(listIntegrations).toHaveBeenCalledTimes(1);
      } finally {
        await stop();
      }
    });

    it('缺 / 错 X-Worker-Token → 401（且驱动不被调用）', async () => {
      const { driver, listIntegrations } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const missing = await request(port, 'GET', '/integrations');
        expect(missing.status).toBe(401);
        const wrong = await request(port, 'GET', '/integrations', { token: 'nope' });
        expect(wrong.status).toBe(401);
        expect(listIntegrations).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('非 GET → 405', async () => {
      const { driver } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/integrations', { token: WORKER_TOKEN });
        expect(res.status).toBe(405);
      } finally {
        await stop();
      }
    });

    it('驱动抛错 → 非 2xx（控制面据此降级 items=[] + degraded）', async () => {
      const { driver, listIntegrations } = mockDriver();
      listIntegrations.mockRejectedValue(new DriverRequestError('serve 未就绪', 503));
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'GET', '/integrations', { token: WORKER_TOKEN });
        expect(res.status).not.toBe(200);
      } finally {
        await stop();
      }
    });
  });

  describe('驱动失败 → 状态码映射', () => {
    it('驱动 404 → 404 {error, code:SESSION_NOT_FOUND}（控制面据此判会话失效）', async () => {
      const { driver, getMessages } = mockDriver();
      getMessages.mockRejectedValue(new DriverRequestError('session not found', 404));
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'GET', '/sessions/ses_gone/messages', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(404);
        expect(res.body.code).toBe('SESSION_NOT_FOUND');
        expect(typeof res.body.error).toBe('string');
      } finally {
        await stop();
      }
    });

    it('驱动 429 → 429（限流可退避重试）', async () => {
      const { driver, sendMessage } = mockDriver();
      sendMessage.mockRejectedValue(new DriverRequestError('rate limited', 429));
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/ses_1/prompt', {
          token: WORKER_TOKEN,
          body: { prompt: 'x' },
        });
        expect(res.status).toBe(429);
        expect(res.body.code).toBe('RATE_LIMITED');
      } finally {
        await stop();
      }
    });

    it('驱动 401 → 502 + UPSTREAM_UNAUTHORIZED（不是控制面的 token 错）', async () => {
      const { driver, listModels } = mockDriver();
      listModels.mockRejectedValue(new DriverRequestError('unauthorized', 401));
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'GET', '/models', { token: WORKER_TOKEN });
        expect(res.status).toBe(502);
        expect(res.body.code).toBe('UPSTREAM_UNAUTHORIZED');
      } finally {
        await stop();
      }
    });

    it('驱动 5xx / 网络错 → 502（不吞成 200）', async () => {
      const { driver, createSession } = mockDriver();
      createSession.mockRejectedValue(new DriverRequestError('upstream boom', 503));
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions', { token: WORKER_TOKEN });
        expect(res.status).toBe(502);
        expect(typeof res.body.error).toBe('string');
      } finally {
        await stop();
      }
    });
  });

  describe('路径段解析', () => {
    it('命中：/sessions/<id>/<action>', () => {
      expect(parseSessionActionPath('/sessions/ses_1/prompt')).toEqual({
        id: 'ses_1',
        action: 'prompt',
      });
      expect(parseSessionActionPath('/sessions/ses_1/abort')).toEqual({
        id: 'ses_1',
        action: 'abort',
      });
      expect(parseSessionActionPath('/sessions/ses_1/messages')).toEqual({
        id: 'ses_1',
        action: 'messages',
      });
    });

    it('会话 id 做 URL 解码（%2F 等）', () => {
      expect(parseSessionActionPath('/sessions/ses%2Fabc%20d/prompt')).toEqual({
        id: 'ses/abc d',
        action: 'prompt',
      });
    });

    it('段数不对一律不命中（少一段 / 多一段 / 非 sessions 前缀）', () => {
      expect(parseSessionActionPath('/sessions/abc')).toBeNull();
      expect(parseSessionActionPath('/sessions')).toBeNull();
      expect(parseSessionActionPath('/sessions/abc/prompt/extra')).toBeNull();
      expect(parseSessionActionPath('/todos/abc/messages')).toBeNull();
      expect(parseSessionActionPath('/sessions//prompt')).toBeNull();
    });

    it('非法转义序列不命中', () => {
      expect(parseSessionActionPath('/sessions/%E0%A4%A/prompt')).toBeNull();
    });

    it('端点侧：段数不对的路径不被当成 messages 端点（404 且驱动未被调用）', async () => {
      const { driver, getMessages } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'GET', '/sessions/ses_1', { token: WORKER_TOKEN });
        expect(res.status).toBe(404);
        expect(getMessages).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('端点侧：未知 action → 404（驱动未被调用）', async () => {
      const { driver, getMessages, sendMessage } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'GET', '/sessions/ses_1/unknown', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(404);
        expect(getMessages).not.toHaveBeenCalled();
        expect(sendMessage).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('端点侧：带 URL 编码 id 的请求解析出正确会话 id', async () => {
      const { driver, abort } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/ses%2Fabc/abort', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(200);
        expect(res.body.sessionId).toBe('ses/abc');
        expect(abort).toHaveBeenCalledWith('ses/abc');
      } finally {
        await stop();
      }
    });
  });

  describe('GET /sessions/:id/export（迁移导出）', () => {
    it('200 {data,messageCount,byteSize} + 驱动收到 id 与 sanitize=false', async () => {
      const { driver, exportSession } = mockDriver();
      exportSession.mockResolvedValue({
        data: { info: { id: 'ses_1' }, messages: [{ id: 'm1' }] },
        messageCount: 1,
        byteSize: 123,
      });
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'GET', '/sessions/ses_1/export', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          data: { info: { id: 'ses_1' }, messages: [{ id: 'm1' }] },
          messageCount: 1,
          byteSize: 123,
        });
        expect(exportSession).toHaveBeenCalledWith('ses_1', { sanitize: false });
      } finally {
        await stop();
      }
    });

    it('显式 sanitize=true 才透传 true', async () => {
      const { driver, exportSession } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'GET', '/sessions/ses_1/export?sanitize=true', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(200);
        expect(exportSession).toHaveBeenCalledWith('ses_1', { sanitize: true });
      } finally {
        await stop();
      }
    });

    it('缺 / 错 X-Worker-Token → 401', async () => {
      const { driver, exportSession } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const missing = await request(port, 'GET', '/sessions/ses_1/export');
        expect(missing.status).toBe(401);
        const wrong = await request(port, 'GET', '/sessions/ses_1/export', {
          token: 'bad',
        });
        expect(wrong.status).toBe(401);
        expect(exportSession).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('导出超限（驱动 SESSION_EXPORT_TOO_LARGE/413）→ 413', async () => {
      const { driver, exportSession } = mockDriver();
      exportSession.mockRejectedValue(
        new DriverRequestError('too large', 413, 'SESSION_EXPORT_TOO_LARGE'),
      );
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'GET', '/sessions/ses_1/export', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(413);
        expect(res.body.code).toBe('SESSION_EXPORT_TOO_LARGE');
      } finally {
        await stop();
      }
    });

    it('驱动错误 → 502（不吞成 200）', async () => {
      const { driver, exportSession } = mockDriver();
      exportSession.mockRejectedValue(new DriverRequestError('export failed', 500));
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'GET', '/sessions/ses_1/export', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(502);
        expect(typeof res.body.error).toBe('string');
      } finally {
        await stop();
      }
    });

    it('非 GET → 405', async () => {
      const { driver } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/ses_1/export', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(405);
      } finally {
        await stop();
      }
    });
  });

  describe('POST /sessions/import（迁移导入）', () => {
    const TRANSCRIPT = {
      info: { id: 'ses_orig' },
      messages: [{ id: 'm1' }],
    };

    it('200 {sessionId,messageCount} + 驱动收到 data（无 directory 时传 undefined）', async () => {
      const { driver, importSession } = mockDriver();
      importSession.mockResolvedValue({ sessionId: 'ses_orig', messageCount: 1 });
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/import', {
          token: WORKER_TOKEN,
          body: { data: TRANSCRIPT },
        });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ sessionId: 'ses_orig', messageCount: 1 });
        expect(importSession).toHaveBeenCalledWith(TRANSCRIPT, undefined);
      } finally {
        await stop();
      }
    });

    it('兼容顶层 {info,messages} 形态', async () => {
      const { driver, importSession } = mockDriver();
      importSession.mockResolvedValue({ sessionId: 'ses_orig', messageCount: 1 });
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/import', {
          token: WORKER_TOKEN,
          body: TRANSCRIPT,
        });
        expect(res.status).toBe(200);
        expect(importSession).toHaveBeenCalledWith(TRANSCRIPT, undefined);
      } finally {
        await stop();
      }
    });

    it('directory 在 workDir 内：mkdir -p 后传真实路径给驱动', async () => {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vteam-import-root-'));
      const target = path.join(workDir, 'nested', 'session-dir');
      const { driver, importSession } = mockDriver();
      importSession.mockResolvedValue({ sessionId: 'ses_orig', messageCount: 1 });
      const { port, stop } = await startExec(driver, { workDir });
      try {
        const res = await request(port, 'POST', '/sessions/import', {
          token: WORKER_TOKEN,
          body: { data: TRANSCRIPT, directory: target },
        });
        expect(res.status).toBe(200);
        expect(fs.existsSync(target)).toBe(true);
        expect(importSession).toHaveBeenCalledWith(TRANSCRIPT, fs.realpathSync(target));
      } finally {
        await stop();
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    });

    it('directory 越界（../ 或绝对路径在 workDir 外）→ 403 且驱动未被调用', async () => {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vteam-import-root-'));
      const outside = path.join(path.dirname(workDir), 'vteam-import-outside-' + process.pid);
      const { driver, importSession } = mockDriver();
      const { port, stop } = await startExec(driver, { workDir });
      try {
        const traversal = await request(port, 'POST', '/sessions/import', {
          token: WORKER_TOKEN,
          body: { data: TRANSCRIPT, directory: path.join(workDir, '..', path.basename(outside)) },
        });
        expect(traversal.status).toBe(403);
        const absolute = await request(port, 'POST', '/sessions/import', {
          token: WORKER_TOKEN,
          body: { data: TRANSCRIPT, directory: outside },
        });
        expect(absolute.status).toBe(403);
        expect(importSession).not.toHaveBeenCalled();
        expect(fs.existsSync(outside)).toBe(false);
      } finally {
        await stop();
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    });

    it('directory 非字符串 → 400', async () => {
      const { driver, importSession } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/import', {
          token: WORKER_TOKEN,
          body: { data: TRANSCRIPT, directory: 123 },
        });
        expect(res.status).toBe(400);
        expect(importSession).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('请求体超过上限 → 413 且驱动未被调用', async () => {
      const { driver, importSession } = mockDriver();
      const { port, stop } = await startExec(driver, { maxSessionImportBytes: 64 });
      try {
        const res = await request(port, 'POST', '/sessions/import', {
          token: WORKER_TOKEN,
          body: { data: { info: { id: 'ses_orig' }, messages: [{ text: 'x'.repeat(200) }] } },
        });
        expect(res.status).toBe(413);
        expect(importSession).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('驱动 409 → 409 {error:SESSION_IMPORT_CONFLICT, sessionId, message}', async () => {
      const { driver, importSession } = mockDriver();
      importSession.mockRejectedValue(
        new DriverRequestError('conflict from upstream', 409, 'SESSION_IMPORT_CONFLICT'),
      );
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/import', {
          token: WORKER_TOKEN,
          body: { data: TRANSCRIPT },
        });
        expect(res.status).toBe(409);
        expect(res.body).toEqual({
          error: 'SESSION_IMPORT_CONFLICT',
          sessionId: 'ses_orig',
          message: 'conflict from upstream',
        });
      } finally {
        await stop();
      }
    });

    it('驱动其他错误 → 502（不吞成 200）', async () => {
      const { driver, importSession } = mockDriver();
      importSession.mockRejectedValue(new DriverRequestError('upstream boom', 500));
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'POST', '/sessions/import', {
          token: WORKER_TOKEN,
          body: { data: TRANSCRIPT },
        });
        expect(res.status).toBe(502);
        expect(typeof res.body.error).toBe('string');
      } finally {
        await stop();
      }
    });

    it('缺 / 错 X-Worker-Token → 401', async () => {
      const { driver, importSession } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const missing = await request(port, 'POST', '/sessions/import', {
          body: { data: TRANSCRIPT },
        });
        expect(missing.status).toBe(401);
        const wrong = await request(port, 'POST', '/sessions/import', {
          token: 'bad',
          body: { data: TRANSCRIPT },
        });
        expect(wrong.status).toBe(401);
        expect(importSession).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('缺 data / data 形状非法 → 400', async () => {
      const { driver, importSession } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const missing = await request(port, 'POST', '/sessions/import', {
          token: WORKER_TOKEN,
          body: {},
        });
        expect(missing.status).toBe(400);
        const bad = await request(port, 'POST', '/sessions/import', {
          token: WORKER_TOKEN,
          body: { data: { info: {}, messages: 'nope' } },
        });
        expect(bad.status).toBe(400);
        expect(importSession).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });

    it('非 POST → 405', async () => {
      const { driver } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'GET', '/sessions/import', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(405);
      } finally {
        await stop();
      }
    });
  });

  describe('DELETE /sessions/:id（迁移后清理源会话）', () => {
    it('200 {deleted:true} + 驱动收到会话 id', async () => {
      const { driver, deleteSession } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'DELETE', '/sessions/ses_1', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ deleted: true });
        expect(deleteSession).toHaveBeenCalledWith('ses_1');
      } finally {
        await stop();
      }
    });

    it('驱动 404（会话不存在）→ 仍 200 {deleted:true}', async () => {
      const { driver, deleteSession } = mockDriver();
      deleteSession.mockRejectedValue(new DriverRequestError('not found', 404));
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'DELETE', '/sessions/ses_missing', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ deleted: true });
      } finally {
        await stop();
      }
    });

    it('驱动 500 → 502', async () => {
      const { driver, deleteSession } = mockDriver();
      deleteSession.mockRejectedValue(new DriverRequestError('delete failed', 500));
      const { port, stop } = await startExec(driver);
      try {
        const res = await request(port, 'DELETE', '/sessions/ses_1', {
          token: WORKER_TOKEN,
        });
        expect(res.status).toBe(502);
      } finally {
        await stop();
      }
    });

    it('缺 / 错 X-Worker-Token → 401', async () => {
      const { driver, deleteSession } = mockDriver();
      const { port, stop } = await startExec(driver);
      try {
        const missing = await request(port, 'DELETE', '/sessions/ses_1');
        expect(missing.status).toBe(401);
        const wrong = await request(port, 'DELETE', '/sessions/ses_1', { token: 'bad' });
        expect(wrong.status).toBe(401);
        expect(deleteSession).not.toHaveBeenCalled();
      } finally {
        await stop();
      }
    });
  });

  describe('未配置 workerToken → 一律 401（fail closed）', () => {
    it('五个端点全部拒绝', async () => {
      const { driver } = mockDriver();
      const exec = new ExecServer({ errorPolicy: 'abort',
        port: 0,
        driver,
        sender: createSender(),
        logger: SILENT_LOGGER,
      });
      const port = await exec.start();
      try {
        const paths: Array<[string, string]> = [
          ['POST', '/sessions'],
          ['POST', '/sessions/ses_1/prompt'],
          ['POST', '/sessions/ses_1/abort'],
          ['GET', '/sessions/ses_1/messages'],
          ['GET', '/models'],
          ['GET', '/sessions/ses_1/export'],
          ['POST', '/sessions/import'],
          ['DELETE', '/sessions/ses_1'],
        ];
        for (const [method, path] of paths) {
          const res = await request(port, method, path, {
            token: 'anything',
            body: method === 'POST' ? { prompt: 'x' } : undefined,
          });
          expect(res.status).toBe(401);
        }
      } finally {
        await exec.stop();
      }
    });
  });
});
