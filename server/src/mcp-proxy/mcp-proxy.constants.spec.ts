import {
  readEngineSessionId,
  stripClientMeta,
} from './mcp-proxy.constants';

describe('mcp-proxy constants', () => {
  it('readEngineSessionId：opencode 键优先，其次 dsh 的 session_id', () => {
    expect(
      readEngineSessionId({
        'ai.opencode/sessionID': 'ses_a',
        session_id: 'dsh_b',
      }),
    ).toBe('ses_a');
    expect(readEngineSessionId({ session_id: 'dsh_b' })).toBe('dsh_b');
  });

  it('readEngineSessionId：缺失/非字符串/空串 → null', () => {
    expect(readEngineSessionId(undefined)).toBeNull();
    expect(readEngineSessionId({})).toBeNull();
    expect(readEngineSessionId({ session_id: 1 })).toBeNull();
    expect(readEngineSessionId({ session_id: '  ' })).toBeNull();
  });

  it('stripClientMeta：剥离内部 session 键，保留标准元数据', () => {
    expect(
      stripClientMeta({
        'ai.opencode/sessionID': 'ses_a',
        session_id: 'dsh_b',
        progressToken: 1,
      }),
    ).toEqual({ progressToken: 1 });
    expect(stripClientMeta({ session_id: 'x' })).toBeUndefined();
    expect(stripClientMeta(undefined)).toBeUndefined();
  });
});
