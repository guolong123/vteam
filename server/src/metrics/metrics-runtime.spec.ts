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

  it('MCP 失败明细：最新在前、滚动保留最近 200 条、reset 清空', () => {
    runtimeMetrics.reset();
    for (let i = 0; i < 205; i++) {
      runtimeMetrics.recordMcpProxyFailure({
        timestamp: `2026-12-17T00:00:${String(i).padStart(2, '0')}.000Z`,
        serverId: 'ms_1',
        method: 'tools/call',
        tool: 'search',
        outcome: 'error',
        errorCode: 'MCP_PROXY_CREDENTIAL_MISSING',
        errorMessage: `bad   message\n${i}`,
        durationMs: 2,
      });
    }
    const list = runtimeMetrics.listMcpProxyFailures(500);
    expect(list).toHaveLength(200);
    expect(list[0].errorMessage).toBe('bad message 204');
    expect(list[199].errorMessage).toBe('bad message 5');
    expect(runtimeMetrics.listMcpProxyFailures(2)).toHaveLength(2);
    runtimeMetrics.reset();
    expect(runtimeMetrics.listMcpProxyFailures()).toEqual([]);
  });
});
