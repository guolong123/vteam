/**
 * V2Driver 会话迁移方法测试（exportSession / importSession / deleteSession）。
 *
 * 断言与 opencode serve v2 的 wire 契约：
 * - GET /api/experimental/session/{id}/export?sanitize=false|true
 * - POST /api/experimental/session/import（保留原 id；409 冲突透传）
 * - DELETE /api/session/{id}（404 幂等）
 */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { DriverRequestError } from './opencode-driver';
import { V2Driver } from './v2-driver';

interface CapturedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
  body: unknown;
}

interface FakeServer {
  baseUrl: string;
  requests: CapturedRequest[];
  close(): Promise<void>;
}

const SILENT_LOGGER = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

async function startServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    captured: CapturedRequest,
  ) => void,
): Promise<FakeServer> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let body: unknown;
      if (bodyText !== '') {
        try {
          body = JSON.parse(bodyText);
        } catch {
          body = bodyText;
        }
      }
      const captured: CapturedRequest = {
        method: req.method ?? 'GET',
        path: url.pathname,
        query: url.searchParams,
        headers: req.headers,
        bodyText,
        body,
      };
      requests.push(captured);
      handler(req, res, captured);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(text)),
  });
  res.end(text);
}

const TRANSCRIPT = {
  info: { id: 'ses_orig', location: { directory: '/old/dir' } },
  messages: [{ id: 'msg_1' }, { id: 'msg_2' }],
};

describe('V2Driver.exportSession', () => {
  it('GET /api/experimental/session/{id}/export?sanitize=false，返回 data/messageCount/byteSize', async () => {
    const payload = { data: TRANSCRIPT };
    const raw = JSON.stringify(payload);
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(raw);
    });
    try {
      const driver = new V2Driver({ baseUrl: server.baseUrl, logger: SILENT_LOGGER });
      const result = await driver.exportSession('ses_1');
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0].method).toBe('GET');
      expect(server.requests[0].path).toBe('/api/experimental/session/ses_1/export');
      expect(server.requests[0].query.get('sanitize')).toBe('false');
      expect(result).toEqual({
        data: TRANSCRIPT,
        messageCount: 2,
        byteSize: Buffer.byteLength(raw, 'utf8'),
      });
    } finally {
      await server.close();
    }
  });

  it('显式 sanitize=true 才透传 true；会话 id 做 URL 编码', async () => {
    const server = await startServer((_req, res) => {
      sendJson(res, 200, { data: TRANSCRIPT });
    });
    try {
      const driver = new V2Driver({ baseUrl: server.baseUrl, logger: SILENT_LOGGER });
      await driver.exportSession('ses/a b', { sanitize: true });
      expect(server.requests[0].path).toBe('/api/experimental/session/ses%2Fa%20b/export');
      expect(server.requests[0].query.get('sanitize')).toBe('true');
    } finally {
      await server.close();
    }
  });

  it('超过 sessionExportMaxBytes → DriverRequestError(413, SESSION_EXPORT_TOO_LARGE)', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { info: {}, messages: [{ text: 'x'.repeat(500) }] } }));
    });
    try {
      const driver = new V2Driver({
        baseUrl: server.baseUrl,
        logger: SILENT_LOGGER,
        sessionExportMaxBytes: 128,
      });
      await expect(driver.exportSession('ses_1')).rejects.toMatchObject({
        name: 'DriverRequestError',
        status: 413,
        code: 'SESSION_EXPORT_TOO_LARGE',
      });
    } finally {
      await server.close();
    }
  });

  it('上游非 2xx → DriverRequestError 携带 HTTP status', async () => {
    const server = await startServer((_req, res) => {
      sendJson(res, 404, { error: 'not found' });
    });
    try {
      const driver = new V2Driver({ baseUrl: server.baseUrl, logger: SILENT_LOGGER });
      await expect(driver.exportSession('ses_missing')).rejects.toMatchObject({
        name: 'DriverRequestError',
        status: 404,
      });
    } finally {
      await server.close();
    }
  });

  it('响应缺 data/info/messages → DriverRequestError（不静默返回空包）', async () => {
    const server = await startServer((_req, res) => {
      sendJson(res, 200, { data: { info: {}, messages: 'oops' } });
    });
    try {
      const driver = new V2Driver({ baseUrl: server.baseUrl, logger: SILENT_LOGGER });
      await expect(driver.exportSession('ses_1')).rejects.toBeInstanceOf(DriverRequestError);
    } finally {
      await server.close();
    }
  });
});

describe('V2Driver.importSession', () => {
  it('POST /api/experimental/session/import：body {info,messages}（无 location 不传）', async () => {
    const server = await startServer((_req, res) => {
      sendJson(res, 200, { data: { id: 'ses_orig' } });
    });
    try {
      const driver = new V2Driver({ baseUrl: server.baseUrl, logger: SILENT_LOGGER });
      const result = await driver.importSession(TRANSCRIPT);
      expect(server.requests[0].method).toBe('POST');
      expect(server.requests[0].path).toBe('/api/experimental/session/import');
      expect(server.requests[0].body).toEqual({
        info: TRANSCRIPT.info,
        messages: TRANSCRIPT.messages,
      });
      expect(result).toEqual({ sessionId: 'ses_orig', messageCount: 2 });
    } finally {
      await server.close();
    }
  });

  it('带 location → body.location = { directory }', async () => {
    const server = await startServer((_req, res) => {
      sendJson(res, 200, { data: { id: 'ses_orig' } });
    });
    try {
      const driver = new V2Driver({ baseUrl: server.baseUrl, logger: SILENT_LOGGER });
      const result = await driver.importSession(TRANSCRIPT, '/data/work/session-dir');
      expect(server.requests[0].body).toEqual({
        info: TRANSCRIPT.info,
        messages: TRANSCRIPT.messages,
        location: { directory: '/data/work/session-dir' },
      });
      expect(result.sessionId).toBe('ses_orig');
    } finally {
      await server.close();
    }
  });

  it('上游 409 → DriverRequestError(status=409, code=SESSION_IMPORT_CONFLICT)', async () => {
    const server = await startServer((_req, res) => {
      sendJson(res, 409, { error: 'session exists' });
    });
    try {
      const driver = new V2Driver({ baseUrl: server.baseUrl, logger: SILENT_LOGGER });
      await expect(driver.importSession(TRANSCRIPT)).rejects.toMatchObject({
        name: 'DriverRequestError',
        status: 409,
        code: 'SESSION_IMPORT_CONFLICT',
      });
    } finally {
      await server.close();
    }
  });

  it('响应缺会话 id → DriverRequestError', async () => {
    const server = await startServer((_req, res) => {
      sendJson(res, 200, { data: {} });
    });
    try {
      const driver = new V2Driver({ baseUrl: server.baseUrl, logger: SILENT_LOGGER });
      await expect(driver.importSession(TRANSCRIPT)).rejects.toBeInstanceOf(DriverRequestError);
    } finally {
      await server.close();
    }
  });
});

describe('V2Driver.deleteSession', () => {
  it('DELETE /api/session/{id} 成功', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(204).end();
    });
    try {
      const driver = new V2Driver({ baseUrl: server.baseUrl, logger: SILENT_LOGGER });
      await expect(driver.deleteSession('ses_1')).resolves.toBeUndefined();
      expect(server.requests[0].method).toBe('DELETE');
      expect(server.requests[0].path).toBe('/api/session/ses_1');
    } finally {
      await server.close();
    }
  });

  it('上游 404 容忍（幂等成功）', async () => {
    const server = await startServer((_req, res) => {
      sendJson(res, 404, { error: 'not found' });
    });
    try {
      const driver = new V2Driver({ baseUrl: server.baseUrl, logger: SILENT_LOGGER });
      await expect(driver.deleteSession('ses_missing')).resolves.toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it('上游 500 → DriverRequestError(500)', async () => {
    const server = await startServer((_req, res) => {
      sendJson(res, 500, { error: 'boom' });
    });
    try {
      const driver = new V2Driver({ baseUrl: server.baseUrl, logger: SILENT_LOGGER });
      await expect(driver.deleteSession('ses_1')).rejects.toMatchObject({
        name: 'DriverRequestError',
        status: 500,
      });
    } finally {
      await server.close();
    }
  });
});
