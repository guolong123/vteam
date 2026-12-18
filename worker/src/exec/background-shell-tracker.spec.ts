import {
  BackgroundShellTracker,
  type BackgroundShellTrackerOptions,
} from './background-shell-tracker';
import type { ServeEventStreamOptions } from '../driver/serve-event-stream';
import type { V2EventFrame } from '../driver/v2-event-map';

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const STARTED_MS = Date.parse('2026-12-18T04:40:00.000Z');

function shellFrame(
  type: 'session.shell.started' | 'session.shell.ended',
  opts: {
    sessionID?: string;
    id?: string;
    status?: string;
    command?: string;
    pid?: number;
    started?: number;
  } = {},
): V2EventFrame {
  return {
    id: `evt_${Math.random().toString(36).slice(2)}`,
    type,
    created: STARTED_MS,
    data: {
      sessionID: opts.sessionID ?? 'ses_a',
      shell: {
        id: opts.id ?? 'sh_1',
        status:
          opts.status ?? (type === 'session.shell.started' ? 'running' : 'exited'),
        command: opts.command ?? 'bash install-all.sh',
        ...(opts.pid !== undefined ? { pid: opts.pid } : {}),
        time: { started: opts.started ?? STARTED_MS },
      },
    },
    durable: { aggregateID: opts.sessionID ?? 'ses_a', seq: 1, version: 1 },
  };
}

function buildTracker(overrides: Partial<BackgroundShellTrackerOptions> = {}) {
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const streamOpts: { current?: ServeEventStreamOptions } = {};
  const start = jest.fn();
  const close = jest.fn();
  const options: BackgroundShellTrackerOptions = {
    sender: {
      send: jest.fn(async (type: string, payload: Record<string, unknown>) => {
        sent.push({ type, payload });
      }),
    },
    logger,
    getStreamConfig: () => ({ baseUrl: 'http://127.0.0.1:4199' }),
    createStream: (opts) => {
      streamOpts.current = opts;
      return { start, close };
    },
    ...overrides,
  };
  const tracker = new BackgroundShellTracker(options);
  return { tracker, sent, streamOpts, start, close };
}

describe('BackgroundShellTracker', () => {
  beforeEach(() => jest.clearAllMocks());

  it('started 事件：记录任务、透传 ctx 上送 session.background_task，并懒启动持久事件流', () => {
    const { tracker, sent, start } = buildTracker();
    tracker.registerSessionContext('ses_a', {
      taskId: 'team:tm_1',
      agentId: 'a_1',
      channelId: 'c_1',
    });
    tracker.handleFrame(shellFrame('session.shell.started', { pid: 42 }));

    expect(tracker.activeCount).toBe(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe('session.background_task');
    expect(sent[0].payload).toMatchObject({
      taskId: 'team:tm_1',
      agentId: 'a_1',
      channelId: 'c_1',
      sessionId: 'ses_a',
      action: 'started',
      shell: {
        id: 'sh_1',
        command: 'bash install-all.sh',
        status: 'running',
        pid: 42,
        startedAt: '2026-12-18T04:40:00.000Z',
      },
    });
  });

  it('重复 started（逐轮 SSE 与持久流都收到）只上送一次', () => {
    const { tracker, sent } = buildTracker();
    tracker.handleFrame(shellFrame('session.shell.started'));
    tracker.handleFrame(shellFrame('session.shell.started'));
    expect(tracker.activeCount).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it('持久流收到 ended：删除任务并上送 ended；重复 ended 不再上送', () => {
    const { tracker, sent, streamOpts } = buildTracker();
    tracker.handleFrame(shellFrame('session.shell.started'));
    const opts = streamOpts.current;
    expect(opts?.onEvent).toBeDefined();
    opts!.onEvent!(shellFrame('session.shell.ended', { status: 'exited' }));
    opts!.onEvent!(shellFrame('session.shell.ended', { status: 'exited' }));

    expect(tracker.activeCount).toBe(0);
    expect(sent.filter((e) => e.payload.action === 'ended')).toHaveLength(1);
    expect(sent[1].payload).toMatchObject({
      action: 'ended',
      shell: { id: 'sh_1', status: 'exited' },
    });
  });

  it('并发多个后台 shell：按 id 分别增删，不影响其他任务', () => {
    const { tracker, sent } = buildTracker();
    tracker.handleFrame(shellFrame('session.shell.started', { id: 'sh_1' }));
    tracker.handleFrame(shellFrame('session.shell.started', { id: 'sh_2' }));
    tracker.handleFrame(shellFrame('session.shell.ended', { id: 'sh_1' }));
    expect(tracker.activeIds()).toEqual(['sh_2']);
    expect(sent.map((e) => `${e.payload.action}:${(e.payload.shell as { id: string }).id}`)).toEqual([
      'started:sh_1',
      'started:sh_2',
      'ended:sh_1',
    ]);
  });

  it('重连重同步：历史中不再 running 的任务补发 ended；新出现的 running 任务补发 started', async () => {
    const list = jest.fn(async () => [
      { id: 'sh_2', status: 'running', command: 'new-job' },
    ]);
    const { tracker, sent, streamOpts } = buildTracker({ listActiveShells: list });
    tracker.registerSessionContext('ses_a', { taskId: 'team:tm_1', agentId: 'a_1' });
    tracker.handleFrame(shellFrame('session.shell.started', { id: 'sh_1' }));
    const onReconnect = streamOpts.current!.onReconnect;
    await onReconnect!({ attempt: 1 });

    expect(list).toHaveBeenCalledWith('ses_a');
    expect(tracker.activeIds()).toEqual(['sh_2']);
    const actions = sent.map((e) => `${e.payload.action}:${(e.payload.shell as { id: string }).id}`);
    expect(actions).toEqual(['started:sh_1', 'ended:sh_1', 'started:sh_2']);
  });

  it('close 关闭持久流', () => {
    const { tracker, close } = buildTracker();
    tracker.handleFrame(shellFrame('session.shell.started'));
    tracker.close();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
