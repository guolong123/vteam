import { parseDisciplineRules } from './discipline-rules';

describe('parseDisciplineRules：纪律固定提示 JSON 列的形状清洗', () => {
  it('非数组 / null / undefined → []', () => {
    expect(parseDisciplineRules(null)).toEqual([]);
    expect(parseDisciplineRules(undefined)).toEqual([]);
    expect(parseDisciplineRules({ prompt: 'x' })).toEqual([]);
    expect(parseDisciplineRules('[]')).toEqual([]);
  });

  it('trim 正文，丢弃非对象 / 缺 prompt / 空白 prompt 的元素', () => {
    expect(
      parseDisciplineRules([
        { prompt: '  只协调不执行  ', every: 3 },
        null,
        'text',
        { every: 3 },
        { prompt: '   ' },
        { prompt: 42 },
      ]),
    ).toEqual([{ prompt: '只协调不执行', every: 3 }]);
  });

  it('every：缺省/NaN/负数 → 3；0 保留（关闭）；小数向下取整', () => {
    expect(
      parseDisciplineRules([
        { prompt: 'a' },
        { prompt: 'b', every: Number.NaN },
        { prompt: 'c', every: -1 },
        { prompt: 'd', every: 0 },
        { prompt: 'e', every: 2.9 },
      ]),
    ).toEqual([
      { prompt: 'a', every: 3 },
      { prompt: 'b', every: 3 },
      { prompt: 'c', every: 3 },
      { prompt: 'd', every: 0 },
      { prompt: 'e', every: 2 },
    ]);
  });
});
