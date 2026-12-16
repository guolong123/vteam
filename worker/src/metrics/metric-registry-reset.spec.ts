import { MetricRegistry } from '../metrics/metric-registry';

describe('MetricRegistry.resetMetric', () => {
  it('清空指定指标的全部 label series，其它指标不受影响', () => {
    const registry = new MetricRegistry();
    registry.defineGauge('a', 'a');
    registry.defineGauge('b', 'b');
    registry.setGauge('a', 1, { status: 'old' });
    registry.setGauge('b', 2);
    registry.resetMetric('a');
    registry.setGauge('a', 3, { status: 'new' });
    const text = registry.renderPrometheus();
    expect(text).not.toContain('status="old"');
    expect(text).toContain('a{status="new"} 3');
    expect(text).toContain('b 2');
  });
});
