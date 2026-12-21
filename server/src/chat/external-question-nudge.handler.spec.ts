import { ConfigService } from '@nestjs/config';
import { ExternalQuestionLedgerService } from './external-question-ledger.service';
import { ExternalQuestionNudgeHandler } from './external-question-nudge.handler';
import { WorkerDispatcher } from './worker-dispatcher';

describe('ExternalQuestionNudgeHandler（到期催办）', () => {
  let handler: ExternalQuestionNudgeHandler;
  let ledger: {
    dueForNudge: jest.Mock;
    markNudged: jest.Mock;
    markExpired: jest.Mock;
    maxNudges: jest.Mock;
    timeoutMs: jest.Mock;
  };
  let dispatcher: { dispatchAgentMention: jest.Mock };

  const dueRow = (over: Record<string, unknown> = {}) => ({
    id: 'eq_1',
    teamId: 'tm_1',
    channelId: 'c_1',
    toInstanceId: 'tmm_main',
    senderName: '郭龙',
    messageId: 'm_0000000012',
    bodyPreview: '部署怎么配',
    nudgeCount: 0,
    ...over,
  });

  beforeEach(() => {
    ledger = {
      dueForNudge: jest.fn().mockResolvedValue([]),
      markNudged: jest.fn().mockResolvedValue(undefined),
      markExpired: jest.fn().mockResolvedValue(undefined),
      maxNudges: jest.fn().mockReturnValue(3),
      timeoutMs: jest.fn().mockReturnValue(600_000),
    };
    dispatcher = { dispatchAgentMention: jest.fn().mockResolvedValue('s_1') };
    handler = new ExternalQuestionNudgeHandler(
      ledger as unknown as ExternalQuestionLedgerService,
      dispatcher as unknown as WorkerDispatcher,
      { get: jest.fn(() => '0') } as unknown as ConfigService,
    );
  });

  it('到期未达上限 → 定向派发催办（kind=nudge）并推进计数', async () => {
    ledger.dueForNudge.mockResolvedValue([dueRow()]);
    const res = await handler.sweep(new Date('2026-12-21T00:00:00Z'));
    expect(res).toEqual({ nudged: 1, expired: 0 });
    expect(dispatcher.dispatchAgentMention).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: 'tm_1',
        channelId: 'c_1',
        targetInstanceId: 'tmm_main',
        kind: 'nudge',
        text: expect.stringContaining('m_0000000012'),
      }),
    );
    expect(ledger.markNudged).toHaveBeenCalledWith(
      'eq_1',
      new Date('2026-12-21T00:00:00Z'),
    );
  });

  it('达催办上限 → 置 expired，不再派发', async () => {
    ledger.dueForNudge.mockResolvedValue([dueRow({ nudgeCount: 3 })]);
    const res = await handler.sweep();
    expect(res).toEqual({ nudged: 0, expired: 1 });
    expect(dispatcher.dispatchAgentMention).not.toHaveBeenCalled();
    expect(ledger.markExpired).toHaveBeenCalledWith('eq_1', expect.any(Date));
  });

  it('派发失败也推进计数（防同一行变催办风暴）', async () => {
    ledger.dueForNudge.mockResolvedValue([dueRow()]);
    dispatcher.dispatchAgentMention.mockRejectedValue(new Error('no worker'));
    const res = await handler.sweep();
    expect(res.nudged).toBe(0);
    expect(ledger.markNudged).toHaveBeenCalledTimes(1);
  });
});
