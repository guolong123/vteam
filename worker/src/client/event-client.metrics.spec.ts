import { EventSender } from './event-client';
import { WORKER_EVENT_TYPES } from '../protocol/worker-protocol';

describe('EventSender onEvent 埋点回调', () => {
  const baseOpts = {
    serverUrl: 'http://server:3000',
    workerId: 'w_1',
    workerToken: 'tok',
    maxRetries: 0,
    startSeq: 0,
    bootId: 'b',
  };

  it('成功投递 → onEvent(type, sent)', async () => {
    const events: Array<[string, string]> = [];
    const sender = new EventSender({
      ...baseOpts,
      fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
      onEvent: (type, outcome) => events.push([type, outcome]),
    });
    await sender.send(WORKER_EVENT_TYPES.AGENT_STATUS, { status: 'loading' });
    expect(events).toEqual([[WORKER_EVENT_TYPES.AGENT_STATUS, 'sent']]);
  });

  it('重试耗尽 → onEvent(type, failed)', async () => {
    const events: Array<[string, string]> = [];
    const sender = new EventSender({
      ...baseOpts,
      retryBaseDelayMs: 1,
      fetchImpl: (async () => new Response('err', { status: 500 })) as typeof fetch,
      onEvent: (type, outcome) => events.push([type, outcome]),
    });
    await sender.send(WORKER_EVENT_TYPES.TASK_COMPLETED, {});
    expect(events).toEqual([[WORKER_EVENT_TYPES.TASK_COMPLETED, 'failed']]);
  });
});
