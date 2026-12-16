import { MetricRegistry } from './metric-registry';

describe('MetricRegistry（Prometheus 文本渲染）', () => {
  it('输出 gauge/counter/histogram 的 HELP/TYPE 与样本，label 值正确转义', () => {
    const registry = new MetricRegistry({ labels: { worker_id: 'w_1' } });
    registry.defineGauge('vteam_worker_cpu_usage_ratio', 'CPU "使用率"\nline');
    registry.defineCounter('vteam_worker_events_total', '事件数');
    registry.defineHistogram('vteam_worker_turn_duration_seconds', '耗时', [0.1, 0.5]);

    registry.setGauge('vteam_worker_cpu_usage_ratio', 0.25);
    registry.incCounter('vteam_worker_events_total', 2, { type: 'a"b\\c' });
    registry.incCounter('vteam_worker_events_total', 1, { type: 'a"b\\c' });
    registry.observeHistogram('vteam_worker_turn_duration_seconds', 0.2);
    registry.observeHistogram('vteam_worker_turn_duration_seconds', 0.6);

    const text = registry.renderPrometheus();
    expect(text).toContain('# HELP vteam_worker_cpu_usage_ratio CPU "使用率"\\nline');
    expect(text).toContain('# TYPE vteam_worker_cpu_usage_ratio gauge');
    expect(text).toContain('vteam_worker_cpu_usage_ratio{worker_id="w_1"} 0.25');
    expect(text).toContain('# TYPE vteam_worker_events_total counter');
    expect(text).toContain('vteam_worker_events_total{type="a\\"b\\\\c",worker_id="w_1"} 3');
    expect(text).toContain(
      'vteam_worker_turn_duration_seconds_bucket{le="0.1",worker_id="w_1"} 0',
    );
    expect(text).toContain(
      'vteam_worker_turn_duration_seconds_bucket{le="0.5",worker_id="w_1"} 1',
    );
    expect(text).toContain(
      'vteam_worker_turn_duration_seconds_bucket{le="+Inf",worker_id="w_1"} 2',
    );
    expect(text).toContain('vteam_worker_turn_duration_seconds_sum{worker_id="w_1"} 0.8');
    expect(text).toContain('vteam_worker_turn_duration_seconds_count{worker_id="w_1"} 2');
  });

  it('未定义描述符或类型不匹配直接抛错；非有限值忽略', () => {
    const registry = new MetricRegistry();
    expect(() => registry.setGauge('unknown', 1)).toThrow(/未注册指标/);
    registry.defineGauge('g', 'help');
    expect(() => registry.incCounter('g', 1)).toThrow(/不是 counter/);
    registry.setGauge('g', Number.NaN);
    expect(registry.renderPrometheus()).toBe('');
  });
});
