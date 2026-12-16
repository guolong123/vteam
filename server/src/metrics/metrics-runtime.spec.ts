import { MetricsRuntime, runtimeMetrics } from './metrics-runtime';
import { renderPrometheusText } from './prometheus-text';

describe('MetricsRuntime', () => {
  it('counter / gauge / histogram 渲染为 Prometheus 文本（含 bucket/sum/count）', () => {
    const rt = new MetricsRuntime();
    rt.incCounter('vteam_test_requests_total', '请求数', { outcome: 'ok' });
    rt.incCounter('vteam_test_requests_total', '请求数', { outcome: 'ok' }, 2);
    rt.setGauge('vteam_test_gauge', 'g', 0.5, { k: 'v' });
    rt.observeHistogram(
      'vteam_test_duration_seconds',
      '耗时',
      0.2,
      { method: 'm' },
      [0.1, 0.5, 1],
    );
    rt.observeHistogram(
      'vteam_test_duration_seconds',
      '耗时',
      0.8,
      { method: 'm' },
      [0.1, 0.5, 1],
    );
    const text = renderPrometheusText(rt.toFamilies());
    expect(text).toContain('vteam_test_requests_total{outcome="ok"} 3');
    expect(text).toContain('vteam_test_gauge{k="v"} 0.5');
    expect(text).toContain(
      'vteam_test_duration_seconds_bucket{le="0.1",method="m"} 0',
    );
    expect(text).toContain(
      'vteam_test_duration_seconds_bucket{le="0.5",method="m"} 1',
    );
    expect(text).toContain(
      'vteam_test_duration_seconds_bucket{le="1",method="m"} 2',
    );
    expect(text).toContain(
      'vteam_test_duration_seconds_bucket{le="+Inf",method="m"} 2',
    );
    expect(text).toContain('vteam_test_duration_seconds_sum{method="m"} 1');
    expect(text).toContain('vteam_test_duration_seconds_count{method="m"} 2');
  });

  it('全局单例可 reset', () => {
    runtimeMetrics.incCounter('vteam_tmp_total', 'h');
    expect(
      runtimeMetrics.toFamilies().some((f) => f.name === 'vteam_tmp_total'),
    ).toBe(true);
    runtimeMetrics.reset();
    expect(runtimeMetrics.toFamilies()).toEqual([]);
  });
});
