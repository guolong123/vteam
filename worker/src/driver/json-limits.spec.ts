import {
  DEFAULT_MAX_EVENT_FRAME_CHARS,
  DEFAULT_MAX_JSON_RESPONSE_CHARS,
  maxEventFrameChars,
  maxJsonResponseChars,
} from './json-limits';

describe('json-limits（JSON 载荷上限）', () => {
  it('缺省返回默认值', () => {
    expect(maxEventFrameChars({})).toBe(DEFAULT_MAX_EVENT_FRAME_CHARS);
    expect(maxJsonResponseChars({})).toBe(DEFAULT_MAX_JSON_RESPONSE_CHARS);
  });

  it('env 可覆盖', () => {
    expect(
      maxEventFrameChars({ V2_EVENT_MAX_FRAME_CHARS: '1024' }),
    ).toBe(1024);
    expect(
      maxJsonResponseChars({ V2_JSON_MAX_RESPONSE_CHARS: '2048' }),
    ).toBe(2048);
  });

  it('非法/非正数回落默认值', () => {
    expect(maxEventFrameChars({ V2_EVENT_MAX_FRAME_CHARS: 'abc' })).toBe(
      DEFAULT_MAX_EVENT_FRAME_CHARS,
    );
    expect(maxJsonResponseChars({ V2_JSON_MAX_RESPONSE_CHARS: '0' })).toBe(
      DEFAULT_MAX_JSON_RESPONSE_CHARS,
    );
  });
});
