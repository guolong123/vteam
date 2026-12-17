import * as http from 'node:http';
import { classifyWorkerTurnOutcome, ExecServer } from './exec-server';

const SILENT_LOGGER = { info: () => {}, warn: () => {}, error: () => {} };

function request(
  port: number,
  path: string,
  method = 'GET',
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function makeServer(metrics?: {
  enabled?: boolean;
  token?: string;
  render: () => string;
}): ExecServer {
  return new ExecServer({ errorPolicy: 'abort',
    port: 0,
    driver: {} as never,
    sender: {} as never,
    logger: SILENT_LOGGER,
    ...(metrics ? { metrics } : {}),
  });
}

describe('ExecServer GET /metrics（Prometheus 抓取端点）', () => {
  it('未配置 metrics 或 token 为空 → 404 fail-closed', async () => {
    const server = makeServer();
    const port = await server.start();
    try {
      expect((await request(port, '/metrics')).status).toBe(404);
    } finally {
      await server.stop();
    }
  });

  it('Bearer token 鉴权：缺失/错误 401，正确 200 返回 Prometheus 文本，POST 405', async () => {
    const server = makeServer({
      enabled: true,
      token: 'metrics-secret',
      render: () => '# TYPE vteam_worker_info gauge\nvteam_worker_info{worker_id="w_1"} 1\n',
    });
    const port = await server.start();
    try {
      expect((await request(port, '/metrics')).status).toBe(401);
      expect(
        (await request(port, '/metrics', 'GET', { Authorization: 'Bearer wrong' })).status,
      ).toBe(401);
      const ok = await request(port, '/metrics', 'GET', {
        Authorization: 'Bearer metrics-secret',
      });
      expect(ok.status).toBe(200);
      expect(ok.headers['content-type']).toContain('text/plain');
      expect(ok.body).toContain('vteam_worker_info{worker_id="w_1"} 1');
      expect(
        (
          await request(port, '/metrics', 'POST', {
            Authorization: 'Bearer metrics-secret',
          })
        ).status,
      ).toBe(405);
    } finally {
      await server.stop();
    }
  });
});

describe('classifyWorkerTurnOutcome', () => {
  it('按错误文本归类 timeout / cancelled / error', () => {
    expect(classifyWorkerTurnOutcome(new Error('x'), '等待首字超时')).toBe('timeout');
    expect(classifyWorkerTurnOutcome(new Error('x'), 'abort by user')).toBe('cancelled');
    expect(classifyWorkerTurnOutcome(new Error('x'), 'HTTP 500')).toBe('error');
  });
});
