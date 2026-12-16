import {
  parseCgroupCpuMax,
  parseCgroupCpuUsageUsec,
  parseCgroupIoStat,
  parseCgroupV1BlkioBytes,
  parseCgroupV1BlkioOps,
  parseDiskstats,
  parseLoadavg,
  parseMeminfo,
  parseNetDev,
  parseProcStatCpu,
  WorkerResourceCollector,
} from './worker-resource-collector';

describe('proc/cgroup 解析器', () => {
  it('parseProcStatCpu：busy = user+nice+system+irq+softirq+steal，total 含 idle+iowait', () => {
    expect(parseProcStatCpu('cpu  10 2 8 100 5 1 1 3 0 0\ncpu0 1 2 3 4\n')).toEqual({
      busyJiffies: 25,
      totalJiffies: 130,
    });
  });

  it('parseMeminfo：MemAvailable 优先；swap 字段完整', () => {
    const parsed = parseMeminfo(
      'MemTotal:       8000000 kB\nMemFree:        1000000 kB\nMemAvailable:   4000000 kB\nSwapTotal:      2000000 kB\nSwapFree:       1500000 kB\n',
    );
    expect(parsed).toEqual({
      totalBytes: 8000000 * 1024,
      availableBytes: 4000000 * 1024,
      swapTotalBytes: 2000000 * 1024,
      swapFreeBytes: 1500000 * 1024,
    });
  });

  it('parseDiskstats：只累计允许设备，过滤 loop/dm，sector 按 512 字节换算', () => {
    const content = [
      '   8       0 sda 5 0 100 10 7 0 200 20 0 30 30',
      '   8       1 sda1 5 0 100 10 7 0 200 20',
      '   1       0 loop0 999 0 999 0 999 0 999 0',
      ' 253       0 dm-0 888 0 888 0 888 0 888 0',
    ].join('\n');
    expect(parseDiskstats(content, new Set(['sda', 'sda1', 'loop0', 'dm-0']))).toEqual({
      readOps: 5,
      writeOps: 7,
      readBytes: 100 * 512,
      writeBytes: 200 * 512,
    });
  });

  it('parseNetDev：跳过 lo，按 rx/tx 列求和', () => {
    const line = (name: string, rx: number, tx: number) =>
      `${name}: ${rx} 1 0 0 0 0 0 0 ${tx} 1 0 0 0 0 0 0`;
    const parsed = parseNetDev(`${line('lo', 100, 100)}\n${line('eth0', 300, 400)}\n${line('eth1', 50, 25)}`);
    expect(parsed).toEqual({ rxBytes: 350, txBytes: 425 });
  });

  it('cgroup v1 blkio 解析：只累计设备 Read/Write 行，跳过 Total', () => {
    const bytes = [
      '252:16 Read 263946240',
      '252:16 Write 100',
      '252:16 Sync 263946240',
      '252:16 Total 264046340',
      'Total 264046340',
    ].join('\n');
    expect(parseCgroupV1BlkioBytes(bytes)).toEqual({
      readBytes: 263946240,
      writeBytes: 100,
    });
    expect(
      parseCgroupV1BlkioOps('252:16 Read 3221\n252:16 Write 8\nTotal 3229'),
    ).toEqual({ readOps: 3221, writeOps: 8 });
    expect(parseCgroupV1BlkioBytes('Total 123')).toBeNull();
  });

  it('parseLoadavg', () => {
    expect(parseLoadavg('0.50 0.25 0.10 1/200 12345')).toEqual({
      load1: 0.5,
      load5: 0.25,
      load15: 0.1,
    });
  });

  it('cgroup 解析：cpu.stat / cpu.max / io.stat', () => {
    expect(parseCgroupCpuUsageUsec('usage_usec 123456\nuser_usec 100000\n')).toBe(123456);
    expect(parseCgroupCpuMax('200000 100000')).toBe(2);
    expect(parseCgroupCpuMax('max 100000')).toBeNull();
    expect(
      parseCgroupIoStat('8:0 rbytes=100 wbytes=200 rios=3 wios=4\n253:1 rbytes=10 wbytes=20 rios=1 wios=2'),
    ).toEqual({ readBytes: 110, writeBytes: 220, readOps: 4, writeOps: 6 });
  });
});

describe('WorkerResourceCollector 差分与口径', () => {
  const FILES: Record<string, string> = {
    '/proc/stat': 'cpu 10 0 10 80 0 0 0 0\n',
    '/proc/meminfo':
      'MemTotal: 1000 kB\nMemAvailable: 600 kB\nSwapTotal: 500 kB\nSwapFree: 400 kB\n',
    '/proc/diskstats': '   8       0 sda 10 0 100 0 20 0 200 0 0 0 0\n',
    '/proc/net/dev':
      'eth0: 1000 0 0 0 0 0 0 0 2000 0 0 0 0 0 0 0\n',
    '/proc/loadavg': '1.50 1.00 0.50 1/100 42',
    '/sys/cgroup/cpu.stat': 'usage_usec 1000000\n',
    '/sys/cgroup/cpu.max': '200000 100000\n',
    '/sys/cgroup/memory.current': '300000',
    '/sys/cgroup/memory.max': '800000',
    '/sys/cgroup/memory.swap.current': '1000',
    '/sys/cgroup/memory.swap.max': '4000',
    '/sys/cgroup/io.stat': '8:0 rbytes=1000 wbytes=2000 rios=5 wios=6\n',
  };

  function makeCollector(scope: 'host' | 'container', initialMs = 0) {
    let now = initialMs;
    const files = { ...FILES };
    const collector = new WorkerResourceCollector({
      workDir: '/data/work',
      inContainer: scope === 'container',
      platform: 'linux',
      cgroupDirOverride: scope === 'container' ? '/sys/cgroup' : null,
      readFile: (p) => {
        if (p in files) return files[p];
        throw new Error(`ENOENT ${p}`);
      },
      statfs: () => ({ totalBytes: 10000, usedBytes: 4000 }),
      listBlockDevices: () => ['sda'],
      cpuCores: () => 12,
      nowMs: () => now,
    });
    return {
      collector,
      setNow: (v: number) => {
        now = v;
      },
      files,
    };
  }

  it('container 口径：按 cgroup quota 归一 CPU，内存/磁盘速率来自差分', () => {
    const { collector, setNow, files } = makeCollector('container');
    expect(collector.getScope()).toBe('container');
    collector.prime();
    setNow(10_000);
    files['/sys/cgroup/cpu.stat'] = 'usage_usec 2000000\n'; // +1s busy / (10s*2cores) = 5%
    files['/sys/cgroup/memory.current'] = '400000';
    files['/sys/cgroup/io.stat'] = '8:0 rbytes=3000 wbytes=4000 rios=15 wios=16\n';
    const snap = collector.collect();
    expect(snap.scope).toBe('container');
    expect(snap.sampleIntervalMs).toBe(10_000);
    expect(snap.values.cpu_capacity_cores).toBe(2);
    expect(snap.values.cpu_usage_ratio).toBeCloseTo(0.05, 5);
    expect(snap.values.memory_used_bytes).toBe(400000);
    expect(snap.values.memory_total_bytes).toBe(800000);
    expect(snap.values.memory_used_ratio).toBeCloseTo(0.5, 5);
    expect(snap.values.disk_read_bytes_per_second).toBeCloseTo(200, 5);
    expect(snap.values.disk_write_bytes_per_second).toBeCloseTo(200, 5);
    expect(snap.values.disk_read_iops).toBeCloseTo(1, 5);
    expect(snap.values.disk_write_iops).toBeCloseTo(1, 5);
    expect(snap.values.filesystem_used_bytes).toBe(4000);
    expect(snap.values.load1).toBeUndefined();
  });

  it('host 口径：/proc/stat CPU + loadavg + 磁盘/网络速率', () => {
    const { collector, setNow, files } = makeCollector('host');
    expect(collector.getScope()).toBe('host');
    collector.prime();
    setNow(10_000);
    files['/proc/stat'] = 'cpu 20 0 20 160 0 0 0 0\n'; // +20 busy jiffies = 0.2s / (10s*12 cores)
    files['/proc/diskstats'] = '   8       0 sda 15 0 300 0 25 0 400 0 0 0 0\n';
    files['/proc/net/dev'] =
      'eth0: 11000 0 0 0 0 0 0 0 12000 0 0 0 0 0 0 0\n';
    const snap = collector.collect();
    expect(snap.scope).toBe('host');
    expect(snap.values.load1).toBe(1.5);
    expect(snap.values.load5).toBe(1);
    expect(snap.values.load15).toBe(0.5);
    expect(snap.values.cpu_usage_ratio).toBeCloseTo(0.2 / (10 * 12), 6);
    expect(snap.values.disk_read_bytes_per_second).toBeCloseTo(200 * 512 / 10, 5);
    expect(snap.values.disk_write_bytes_per_second).toBeCloseTo(200 * 512 / 10, 5);
    expect(snap.values.network_receive_bytes_per_second).toBeCloseTo(1000, 5);
    expect(snap.values.network_transmit_bytes_per_second).toBeCloseTo(1000, 5);
  });

  it('首样本无速率字段（不伪造 0），counter 回退不产出负速率', () => {
    const { collector, setNow, files } = makeCollector('host');
    // 未 prime：首样本直接 collect
    const first = collector.collect();
    expect(first.values.cpu_usage_ratio).toBeUndefined();
    expect(first.values.disk_read_bytes_per_second).toBeUndefined();
    expect(first.values.memory_total_bytes).toBe(1000 * 1024);
    // counter 归零（进程/指标重置）：跳过速率而不是产出负数
    setNow(10_000);
    files['/proc/stat'] = 'cpu 5 0 5 40 0 0 0 0\n';
    files['/proc/diskstats'] = '   8       0 sda 1 0 10 0 1 0 10 0 0 0 0\n';
    const second = collector.collect();
    expect(second.values.disk_read_bytes_per_second).toBeUndefined();
    expect(second.values.cpu_usage_ratio).toBeUndefined();
  });

  it('scrapeInto 写入 Prometheus 累计 counter 与 gauge；无数据不抛错', () => {
    const { collector, setNow, files } = makeCollector('container');
    const { MetricRegistry } = require('./metric-registry');
    const { registerWorkerResourceMetrics } = require('./worker-resource-collector');
    const registry = new MetricRegistry({ labels: { worker_id: 'w_1' } });
    registerWorkerResourceMetrics(registry);
    collector.scrapeInto(registry);
    setNow(10_000);
    files['/sys/cgroup/cpu.stat'] = 'usage_usec 2000000\n';
    files['/sys/cgroup/io.stat'] = '8:0 rbytes=3000 wbytes=4000 rios=15 wios=16\n';
    collector.scrapeInto(registry);
    const text = registry.renderPrometheus();
    expect(text).toContain('vteam_worker_cpu_seconds_total{worker_id="w_1"} 2');
    expect(text).toContain('vteam_worker_disk_read_bytes_total{worker_id="w_1"} 3000');
    expect(text).toContain('vteam_worker_memory_used_bytes{worker_id="w_1"} 300000');
    expect(text).toContain('vteam_worker_cpu_usage_ratio{worker_id="w_1"} 0.05');
  });
});

describe('WorkerResourceCollector cgroup v1（k8s 老内核节点）', () => {
  const files: Record<string, string> = {
    '/cg/cpu/cpuacct.usage': '1000000000',
    '/cg/cpu/cpu.cfs_quota_us': '200000',
    '/cg/cpu/cpu.cfs_period_us': '100000',
    '/cg/memory/memory.usage_in_bytes': '300000',
    '/cg/memory/memory.limit_in_bytes': '800000',
    '/cg/memory/memory.memsw.usage_in_bytes': '300000',
    '/cg/memory/memory.memsw.limit_in_bytes': '800000',
    '/cg/blkio/blkio.throttle.io_service_bytes':
      '8:0 Read 1000\n8:0 Write 2000\nTotal 3000',
    '/cg/blkio/blkio.throttle.io_serviced': '8:0 Read 5\n8:0 Write 6\nTotal 11',
  };
  it('按 cgroup v1 控制器目录采集：quota 2 核、内存/磁盘差分', () => {
    let now = 0;
    const collector = new WorkerResourceCollector({
      workDir: '/data/work',
      inContainer: true,
      platform: 'linux',
      cgroupV1Override: {
        cpuDir: '/cg/cpu',
        memoryDir: '/cg/memory',
        blkioDir: '/cg/blkio',
      },
      readFile: (p) => {
        if (p in files) return files[p];
        throw new Error(`ENOENT ${p}`);
      },
      statfs: () => ({ totalBytes: 10000, usedBytes: 4000 }),
      cpuCores: () => 16,
      nowMs: () => now,
    });
    expect(collector.getScope()).toBe('container');
    collector.prime();
    now = 10_000;
    files['/cg/cpu/cpuacct.usage'] = '2000000000'; // +1s / (10s*2cores)=0.05
    files['/cg/memory/memory.usage_in_bytes'] = '400000';
    files['/cg/blkio/blkio.throttle.io_service_bytes'] =
      '8:0 Read 3000\n8:0 Write 4000\nTotal 7000';
    files['/cg/blkio/blkio.throttle.io_serviced'] = '8:0 Read 15\n8:0 Write 16\nTotal 31';
    const snap = collector.collect();
    expect(snap.scope).toBe('container');
    expect(snap.values.cpu_capacity_cores).toBe(2);
    expect(snap.values.cpu_usage_ratio).toBeCloseTo(0.05, 5);
    expect(snap.values.memory_used_bytes).toBe(400000);
    expect(snap.values.memory_total_bytes).toBe(800000);
    expect(snap.values.swap_total_bytes).toBe(0);
    expect(snap.values.disk_read_bytes_per_second).toBeCloseTo(200, 5);
    expect(snap.values.disk_write_bytes_per_second).toBeCloseTo(200, 5);
    expect(snap.values.disk_read_iops).toBeCloseTo(1, 5);
    expect(snap.values.disk_write_iops).toBeCloseTo(1, 5);
    expect(snap.values.load1).toBeUndefined();
  });

  it('自动识别 cgroup v1（/proc/self/cgroup + 控制器挂载目录）', () => {
    const autoFiles: Record<string, string> = {
      '/proc/self/cgroup':
        '3:cpu,cpuacct:/kubepods.slice/pod/cri-containerd-x.scope\n7:memory:/kubepods.slice/pod/cri-containerd-x.scope\n5:blkio:/kubepods.slice/pod/cri-containerd-x.scope\n0::/\n',
      '/sys/fs/cgroup/cpu,cpuacct/cpuacct.usage': '1000',
      '/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us': '400000',
      '/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us': '100000',
      '/sys/fs/cgroup/memory/memory.usage_in_bytes': '2048',
      '/sys/fs/cgroup/memory/memory.limit_in_bytes': '4096',
      '/sys/fs/cgroup/blkio/blkio.throttle.io_service_bytes': '8:0 Read 10\n8:0 Write 20',
    };
    const collector = new WorkerResourceCollector({
      workDir: '/data/work',
      inContainer: true,
      platform: 'linux',
      readFile: (p) => {
        if (p in autoFiles) return autoFiles[p];
        throw new Error(`ENOENT ${p}`);
      },
      statfs: () => null,
      cpuCores: () => 16,
    });
    expect(collector.getScope()).toBe('container');
    const snap = collector.collect();
    expect(snap.scope).toBe('container');
    expect(snap.values.cpu_capacity_cores).toBe(4);
    expect(snap.values.memory_total_bytes).toBe(4096);
    expect(snap.values.memory_used_bytes).toBe(2048);
  });
});
