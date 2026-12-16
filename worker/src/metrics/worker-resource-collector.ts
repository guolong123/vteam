/**
 * Worker 节点资源采集（主机 / 容器口径）。
 *
 * 口径：
 * - `container`：运行在 Docker / k8s 内且可读 cgroup 文件时，按 cgroup 限额采集
 *   （CPU quota、memory.max/current、io.stat）；内存/CPU 分母为容器可用额度。
 * - `host`：裸机 / 直接进程部署，读 /proc/stat、/proc/meminfo、/proc/diskstats、
 *   /proc/net/dev、/proc/loadavg。
 * - 非 Linux 平台优雅降级：仅提供 os 级 CPU 容量/内存总量（如可读），磁盘 IO 等字段省略，
 *   不伪造 0。
 *
 * 输出两类数据：
 * 1. {@link collect}：心跳/历史快照（周期内派生的使用率与速率 gauge，键名与 server
 *    metric catalog 对齐）；
 * 2. {@link scrapeInto}：Prometheus /metrics 所需的累计 counter + 当前 gauge，
 *    每次 scrape 现算，不依赖心跳历史。
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MetricRegistry } from './metric-registry';

export type WorkerMetricsScope = 'host' | 'container';

export interface WorkerMetricsSnapshot {
  scope: WorkerMetricsScope;
  /** 仅含有限数值；不支持/首样本无法计算的字段整键缺席（不填 0 冒充）。 */
  values: Record<string, number>;
  /** 距上次采样间隔 ms（首样本缺省）。 */
  sampleIntervalMs?: number;
}

/** /proc/stat 第一行解析结果（jiffies）。 */
export interface ProcStatCpu {
  /** 忙时 jiffies = total - idle - iowait */
  busyJiffies: number;
  /** 总 jiffies（不含 guest，guest 已计入 user） */
  totalJiffies: number;
}

export function parseProcStatCpu(content: string): ProcStatCpu | null {
  for (const line of content.split('\n')) {
    if (!line.startsWith('cpu ')) continue;
    const parts = line.trim().split(/\s+/).slice(1).map((v) => Number(v));
    if (parts.length < 4 || parts.some((n) => !Number.isFinite(n))) return null;
    // user nice system idle iowait irq softirq steal [guest guest_nice]
    const [user, nice, system, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = parts;
    const total = user + nice + system + idle + iowait + irq + softirq + steal;
    const busy = user + nice + system + irq + softirq + steal;
    if (!Number.isFinite(total) || !Number.isFinite(busy)) return null;
    return { busyJiffies: busy, totalJiffies: total };
  }
  return null;
}

export interface ProcMemInfo {
  totalBytes: number;
  availableBytes: number;
  swapTotalBytes: number;
  swapFreeBytes: number;
}

export function parseMeminfo(content: string): Partial<ProcMemInfo> | null {
  const map = new Map<string, number>();
  for (const line of content.split('\n')) {
    const m = /^([A-Za-z0-9()_]+):\s+(\d+)(?:\s+kB)?/.exec(line.trim());
    if (!m) continue;
    map.set(m[1], Number(m[2]));
  }
  if (!map.has('MemTotal')) return null;
  const kb = (key: string) => (map.get(key) ?? 0) * 1024;
  const totalBytes = kb('MemTotal');
  const availableBytes = map.has('MemAvailable')
    ? kb('MemAvailable')
    : kb('MemFree') + kb('Buffers') + kb('Cached');
  return {
    totalBytes,
    availableBytes,
    swapTotalBytes: kb('SwapTotal'),
    swapFreeBytes: kb('SwapFree'),
  };
}

export interface DiskIoCounters {
  readBytes: number;
  writeBytes: number;
  readOps: number;
  writeOps: number;
}

/** cgroup v1 `blkio.throttle.io_service_bytes` → 容器累计读写字节（跳过无设备号的 Total 行）。 */
export function parseCgroupV1BlkioBytes(
  content: string,
): { readBytes: number; writeBytes: number } | null {
  let found = false;
  let readBytes = 0;
  let writeBytes = 0;
  for (const line of content.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3 || !parts[0].includes(':')) continue;
    const raw = Number(parts[2]);
    if (!Number.isFinite(raw) || raw < 0) continue;
    if (parts[1] === 'Read') {
      readBytes += raw;
      found = true;
    } else if (parts[1] === 'Write') {
      writeBytes += raw;
      found = true;
    }
  }
  return found ? { readBytes, writeBytes } : null;
}

/** cgroup v1 `blkio.throttle.io_serviced` → 容器累计读写 IOPS 计数。 */
export function parseCgroupV1BlkioOps(
  content: string,
): { readOps: number; writeOps: number } | null {
  let found = false;
  let readOps = 0;
  let writeOps = 0;
  for (const line of content.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3 || !parts[0].includes(':')) continue;
    const raw = Number(parts[2]);
    if (!Number.isFinite(raw) || raw < 0) continue;
    if (parts[1] === 'Read') {
      readOps += raw;
      found = true;
    } else if (parts[1] === 'Write') {
      writeOps += raw;
      found = true;
    }
  }
  return found ? { readOps, writeOps } : null;
}

/**
 * 解析 /proc/diskstats（字段从第 4 列起）：
 * reads_completed, reads_merged, sectors_read, ms_reading,
 * writes_completed, writes_merged, sectors_written, ...
 * 每 `sectors_*` 按 512 字节计（内核固定单位）。
 */
export function parseDiskstats(
  content: string,
  allowedDevices?: ReadonlySet<string>,
): DiskIoCounters | null {
  let found = false;
  const out: DiskIoCounters = { readBytes: 0, writeBytes: 0, readOps: 0, writeOps: 0 };
  for (const line of content.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 14) continue;
    const name = parts[2];
    if (!name) continue;
    if (allowedDevices && !allowedDevices.has(name)) continue;
    if (/^(loop|ram|zram|fd|sr|dm-|md)/.test(name)) continue;
    const reads = Number(parts[3]);
    const sectorsRead = Number(parts[5]);
    const writes = Number(parts[7]);
    const sectorsWritten = Number(parts[9]);
    if (
      !Number.isFinite(reads) ||
      !Number.isFinite(sectorsRead) ||
      !Number.isFinite(writes) ||
      !Number.isFinite(sectorsWritten)
    ) {
      continue;
    }
    found = true;
    out.readOps += reads;
    out.writeOps += writes;
    out.readBytes += sectorsRead * 512;
    out.writeBytes += sectorsWritten * 512;
  }
  return found ? out : null;
}

export interface NetDevCounters {
  rxBytes: number;
  txBytes: number;
}

/** 解析 /proc/net/dev，跳过 lo；rx 为冒号后第 1 列，tx 为第 9 列。 */
export function parseNetDev(content: string): NetDevCounters | null {
  let found = false;
  const out: NetDevCounters = { rxBytes: 0, txBytes: 0 };
  for (const line of content.split('\n')) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const iface = line.slice(0, idx).trim();
    if (!iface || iface === 'lo') continue;
    const fields = line.slice(idx + 1).trim().split(/\s+/);
    if (fields.length < 16) continue;
    const rx = Number(fields[0]);
    const tx = Number(fields[8]);
    if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
    found = true;
    out.rxBytes += rx;
    out.txBytes += tx;
  }
  return found ? out : null;
}

export function parseLoadavg(content: string): { load1: number; load5: number; load15: number } | null {
  const parts = content.trim().split(/\s+/);
  if (parts.length < 3) return null;
  const [load1, load5, load15] = parts.slice(0, 3).map(Number);
  if (![load1, load5, load15].every((n) => Number.isFinite(n))) return null;
  return { load1, load5, load15 };
}

/** cgroup v2 cpu.stat → usage_usec。 */
export function parseCgroupCpuUsageUsec(content: string): number | null {
  for (const line of content.split('\n')) {
    const [key, raw] = line.trim().split(/\s+/);
    if (key === 'usage_usec') {
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : null;
    }
  }
  return null;
}

/** cgroup v2 cpu.max → 有效算力（核）；`max` 或无 quota → null（由调用方回退）。 */
export function parseCgroupCpuMax(content: string): number | null {
  const parts = content.trim().split(/\s+/);
  if (parts.length === 0 || parts[0] === 'max') return null;
  const quota = Number(parts[0]);
  const period = parts.length > 1 ? Number(parts[1]) : 100000;
  if (!Number.isFinite(quota) || !Number.isFinite(period) || quota <= 0 || period <= 0) {
    return null;
  }
  return quota / period;
}

/** cgroup v2 io.stat → 求和 rbytes/wbytes/rios/wios。 */
export function parseCgroupIoStat(content: string): DiskIoCounters | null {
  let found = false;
  const out: DiskIoCounters = { readBytes: 0, writeBytes: 0, readOps: 0, writeOps: 0 };
  for (const line of content.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    let matched = false;
    for (const token of parts.slice(1)) {
      const [key, raw] = token.split('=');
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) continue;
      if (key === 'rbytes') {
        out.readBytes += n;
        matched = true;
      } else if (key === 'wbytes') {
        out.writeBytes += n;
        matched = true;
      } else if (key === 'rios') {
        out.readOps += n;
        matched = true;
      } else if (key === 'wios') {
        out.writeOps += n;
        matched = true;
      }
    }
    if (matched) found = true;
  }
  return found ? out : null;
}

interface RawCounters {
  atMs: number;
  scope: WorkerMetricsScope;
  cpuBusySeconds?: number;
  cpuCapacityCores?: number;
  memUsedBytes?: number;
  memTotalBytes?: number;
  swapUsedBytes?: number;
  swapTotalBytes?: number;
  diskReadBytes?: number;
  diskWriteBytes?: number;
  diskReadOps?: number;
  diskWriteOps?: number;
  netRxBytes?: number;
  netTxBytes?: number;
  load1?: number;
  load5?: number;
  load15?: number;
  fsUsedBytes?: number;
  fsTotalBytes?: number;
}

export interface WorkerResourceCollectorOptions {
  workDir?: string;
  inContainer: boolean;
  platform?: NodeJS.Platform;
  /** 测试注入点。 */
  readFile?: (filePath: string) => string;
  statfs?: (dir: string) => { totalBytes: number; usedBytes: number } | null;
  listBlockDevices?: () => string[];
  nowMs?: () => number;
  cgroupDirOverride?: string | null;
  /** 测试注入 cgroup v1 控制器目录（正常运行时由 /proc/self/cgroup 自动解析）。 */
  cgroupV1Override?: {
    cpuDir?: string;
    memoryDir?: string;
    blkioDir?: string;
  } | null;
  cpuCores?: () => number;
}

const USER_HZ = 100;

function defaultStatfs(dir: string): { totalBytes: number; usedBytes: number } | null {
  try {
    // Node >= 18.15 提供 fs.statfsSync
    const statfsFn = (fs as unknown as {
      statfsSync?: (p: string) => {
        bsize: number;
        blocks: number;
        bfree: number;
      };
    }).statfsSync;
    if (typeof statfsFn !== 'function') return null;
    const st = statfsFn(dir);
    if (!st || !Number.isFinite(st.bsize) || !Number.isFinite(st.blocks) || !Number.isFinite(st.bfree)) {
      return null;
    }
    const totalBytes = st.blocks * st.bsize;
    const freeBytes = st.bfree * st.bsize;
    if (totalBytes <= 0) return null;
    return { totalBytes, usedBytes: Math.max(0, totalBytes - freeBytes) };
  } catch {
    return null;
  }
}

function defaultListBlockDevices(): string[] {
  try {
    return fs.readdirSync('/sys/block');
  } catch {
    return [];
  }
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function diffRate(delta: number, elapsedMs: number): number | null {
  if (!Number.isFinite(delta) || delta < 0 || elapsedMs <= 0) return null;
  return delta / (elapsedMs / 1000);
}

export class WorkerResourceCollector {
  private readonly workDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly readFile: (filePath: string) => string;
  private readonly statfs: (dir: string) => { totalBytes: number; usedBytes: number } | null;
  private readonly listBlockDevices: () => string[];
  private readonly nowMs: () => number;
  private readonly cpuCores: () => number;
  private cgroupV2Dir: string | null = null;
  private cgroupV1Dirs: {
    cpuDir?: string;
    memoryDir?: string;
    blkioDir?: string;
  } | null = null;
  private readonly scope: WorkerMetricsScope;
  private samplePrev: RawCounters | null = null;
  private scrapePrev: RawCounters | null = null;

  constructor(options: WorkerResourceCollectorOptions) {
    this.workDir = options.workDir || '/';
    this.platform = options.platform ?? process.platform;
    this.readFile = options.readFile ?? ((p) => fs.readFileSync(p, 'utf8'));
    this.statfs = options.statfs ?? defaultStatfs;
    this.listBlockDevices = options.listBlockDevices ?? defaultListBlockDevices;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.cpuCores = options.cpuCores ?? (() => os.cpus().length || 1);
    if (options.cgroupDirOverride !== undefined) {
      // 测试兼容：v2 fixture 根目录（旧参数语义）
      this.cgroupV2Dir = options.cgroupDirOverride;
    } else if (options.cgroupV1Override !== undefined) {
      this.cgroupV1Dirs = options.cgroupV1Override;
      if (this.cgroupV1Dirs) {
        this.cgroupV1Dirs = { ...this.cgroupV1Dirs };
      }
    } else if (options.inContainer) {
      this.resolveCgroupLayout();
    }
    this.scope =
      this.cgroupV2Dir || this.cgroupV1Dirs ? 'container' : 'host';
  }

  /** 当前采集口径（供 info 指标 / 测试）。 */
  getScope(): WorkerMetricsScope {
    return this.scope;
  }

  /** 启动时建立首次基线，使首个心跳即可给出 CPU/磁盘速率。 */
  prime(): void {
    try {
      this.samplePrev = this.readRaw();
    } catch {
      this.samplePrev = null;
    }
  }

  /** 采样一次，产出心跳用快照（派生速率 gauge + 当前绝对值）。 */
  collect(): WorkerMetricsSnapshot {
    let raw: RawCounters;
    try {
      raw = this.readRaw();
    } catch {
      return { scope: this.scope, values: {} };
    }
    const values = this.absoluteValues(raw);
    const prev = this.samplePrev;
    const sampleIntervalMs = prev ? Math.max(0, Math.round(raw.atMs - prev.atMs)) : undefined;
    if (prev && raw.atMs > prev.atMs) {
      this.applyRates(values, prev, raw, raw.atMs - prev.atMs);
    }
    this.samplePrev = raw;
    return {
      scope: raw.scope,
      values,
      ...(sampleIntervalMs !== undefined && sampleIntervalMs > 0
        ? { sampleIntervalMs }
        : {}),
    };
  }

  /** 把最新原始计数写入 Prometheus 注册表（每次 /metrics 抓取调用）。 */
  scrapeInto(registry: MetricRegistry): void {
    let raw: RawCounters;
    try {
      raw = this.readRaw();
    } catch {
      return;
    }
    const abs = this.absoluteValues(raw);
    if (abs.cpu_capacity_cores !== undefined) {
      registry.setGauge('vteam_worker_cpu_capacity_cores', abs.cpu_capacity_cores);
    }
    if (raw.cpuBusySeconds !== undefined) {
      registry.setCounter('vteam_worker_cpu_seconds_total', raw.cpuBusySeconds);
    }
    if (abs.memory_used_bytes !== undefined) {
      registry.setGauge('vteam_worker_memory_used_bytes', abs.memory_used_bytes);
    }
    if (abs.memory_total_bytes !== undefined) {
      registry.setGauge('vteam_worker_memory_total_bytes', abs.memory_total_bytes);
    }
    if (abs.memory_used_ratio !== undefined) {
      registry.setGauge('vteam_worker_memory_used_ratio', abs.memory_used_ratio);
    }
    if (abs.swap_used_bytes !== undefined) {
      registry.setGauge('vteam_worker_swap_used_bytes', abs.swap_used_bytes);
    }
    if (abs.swap_total_bytes !== undefined) {
      registry.setGauge('vteam_worker_swap_total_bytes', abs.swap_total_bytes);
    }
    if (raw.load1 !== undefined) registry.setGauge('vteam_worker_load1', raw.load1);
    if (raw.load5 !== undefined) registry.setGauge('vteam_worker_load5', raw.load5);
    if (raw.load15 !== undefined) registry.setGauge('vteam_worker_load15', raw.load15);
    if (raw.diskReadBytes !== undefined) {
      registry.setCounter('vteam_worker_disk_read_bytes_total', raw.diskReadBytes);
    }
    if (raw.diskWriteBytes !== undefined) {
      registry.setCounter('vteam_worker_disk_write_bytes_total', raw.diskWriteBytes);
    }
    if (raw.diskReadOps !== undefined) {
      registry.setCounter('vteam_worker_disk_read_ops_total', raw.diskReadOps);
    }
    if (raw.diskWriteOps !== undefined) {
      registry.setCounter('vteam_worker_disk_write_ops_total', raw.diskWriteOps);
    }
    if (raw.netRxBytes !== undefined) {
      registry.setCounter('vteam_worker_network_receive_bytes_total', raw.netRxBytes);
    }
    if (raw.netTxBytes !== undefined) {
      registry.setCounter('vteam_worker_network_transmit_bytes_total', raw.netTxBytes);
    }
    if (abs.filesystem_used_bytes !== undefined) {
      registry.setGauge('vteam_worker_filesystem_used_bytes', abs.filesystem_used_bytes);
    }
    if (abs.filesystem_total_bytes !== undefined) {
      registry.setGauge('vteam_worker_filesystem_total_bytes', abs.filesystem_total_bytes);
    }
    const prev = this.scrapePrev;
    if (prev && raw.atMs > prev.atMs) {
      const elapsedMs = raw.atMs - prev.atMs;
      const rates: Record<string, number> = {};
      this.applyRates(rates, prev, raw, elapsedMs);
      if (rates.cpu_usage_ratio !== undefined) {
        registry.setGauge('vteam_worker_cpu_usage_ratio', rates.cpu_usage_ratio);
      }
      if (rates.disk_read_bytes_per_second !== undefined) {
        registry.setGauge('vteam_worker_disk_read_bytes_per_second', rates.disk_read_bytes_per_second);
      }
      if (rates.disk_write_bytes_per_second !== undefined) {
        registry.setGauge('vteam_worker_disk_write_bytes_per_second', rates.disk_write_bytes_per_second);
      }
      if (rates.disk_read_iops !== undefined) {
        registry.setGauge('vteam_worker_disk_read_iops', rates.disk_read_iops);
      }
      if (rates.disk_write_iops !== undefined) {
        registry.setGauge('vteam_worker_disk_write_iops', rates.disk_write_iops);
      }
      if (rates.network_receive_bytes_per_second !== undefined) {
        registry.setGauge('vteam_worker_network_receive_bytes_per_second', rates.network_receive_bytes_per_second);
      }
      if (rates.network_transmit_bytes_per_second !== undefined) {
        registry.setGauge('vteam_worker_network_transmit_bytes_per_second', rates.network_transmit_bytes_per_second);
      }
    }
    this.scrapePrev = raw;
  }

  private absoluteValues(raw: RawCounters): Record<string, number> {
    const values: Record<string, number> = {};
    if (raw.cpuCapacityCores !== undefined) {
      values.cpu_capacity_cores = raw.cpuCapacityCores;
    }
    if (raw.memUsedBytes !== undefined) values.memory_used_bytes = raw.memUsedBytes;
    if (raw.memTotalBytes !== undefined) {
      values.memory_total_bytes = raw.memTotalBytes;
      if (raw.memUsedBytes !== undefined && raw.memTotalBytes > 0) {
        values.memory_used_ratio = clampRatio(raw.memUsedBytes / raw.memTotalBytes);
      }
    }
    if (raw.swapUsedBytes !== undefined) values.swap_used_bytes = raw.swapUsedBytes;
    if (raw.swapTotalBytes !== undefined) values.swap_total_bytes = raw.swapTotalBytes;
    if (raw.load1 !== undefined) values.load1 = raw.load1;
    if (raw.load5 !== undefined) values.load5 = raw.load5;
    if (raw.load15 !== undefined) values.load15 = raw.load15;
    if (raw.fsUsedBytes !== undefined) values.filesystem_used_bytes = raw.fsUsedBytes;
    if (raw.fsTotalBytes !== undefined) values.filesystem_total_bytes = raw.fsTotalBytes;
    return values;
  }

  private applyRates(
    values: Record<string, number>,
    prev: RawCounters,
    curr: RawCounters,
    elapsedMs: number,
  ): void {
    if (elapsedMs <= 0) return;
    if (
      prev.cpuBusySeconds !== undefined &&
      curr.cpuBusySeconds !== undefined &&
      curr.cpuCapacityCores !== undefined &&
      curr.cpuCapacityCores > 0
    ) {
      const busyDelta = curr.cpuBusySeconds - prev.cpuBusySeconds;
      if (busyDelta >= 0) {
        const ratio = clampRatio(busyDelta / ((elapsedMs / 1000) * curr.cpuCapacityCores));
        if (Number.isFinite(ratio)) values.cpu_usage_ratio = ratio;
      }
    }
    if (prev.diskReadBytes !== undefined && curr.diskReadBytes !== undefined) {
      const r = diffRate(curr.diskReadBytes - prev.diskReadBytes, elapsedMs);
      if (r !== null) values.disk_read_bytes_per_second = r;
    }
    if (prev.diskWriteBytes !== undefined && curr.diskWriteBytes !== undefined) {
      const r = diffRate(curr.diskWriteBytes - prev.diskWriteBytes, elapsedMs);
      if (r !== null) values.disk_write_bytes_per_second = r;
    }
    if (prev.diskReadOps !== undefined && curr.diskReadOps !== undefined) {
      const r = diffRate(curr.diskReadOps - prev.diskReadOps, elapsedMs);
      if (r !== null) values.disk_read_iops = r;
    }
    if (prev.diskWriteOps !== undefined && curr.diskWriteOps !== undefined) {
      const r = diffRate(curr.diskWriteOps - prev.diskWriteOps, elapsedMs);
      if (r !== null) values.disk_write_iops = r;
    }
    if (prev.netRxBytes !== undefined && curr.netRxBytes !== undefined) {
      const r = diffRate(curr.netRxBytes - prev.netRxBytes, elapsedMs);
      if (r !== null) values.network_receive_bytes_per_second = r;
    }
    if (prev.netTxBytes !== undefined && curr.netTxBytes !== undefined) {
      const r = diffRate(curr.netTxBytes - prev.netTxBytes, elapsedMs);
      if (r !== null) values.network_transmit_bytes_per_second = r;
    }
  }

  private safeRead(filePath: string): string | null {
    try {
      return this.readFile(filePath);
    } catch {
      return null;
    }
  }

  /** 解析容器 cgroup 布局：优先 cgroup v2（cpu.stat/memory.current），
   * 回退 cgroup v1（k8s 老内核节点常见：cpu,cpuacct / memory / blkio 分控制器挂载）。 */
  private resolveCgroupLayout(): void {
    const v2 = this.resolveCgroupDir();
    if (v2) {
      this.cgroupV2Dir = v2;
      return;
    }
    const v1 = this.resolveCgroupV1Dirs();
    if (v1.cpuDir || v1.memoryDir || v1.blkioDir) {
      this.cgroupV1Dirs = v1;
    }
  }

  private resolveCgroupDir(): string | null {
    if (this.platform !== 'linux') return null;
    const candidates: string[] = [];
    const selfCgroup = this.safeRead('/proc/self/cgroup');
    if (selfCgroup) {
      const line = selfCgroup.split('\n').find((l) => l.startsWith('0::'));
      if (line) {
        const rel = line.slice(3).trim();
        if (rel && rel !== '/') {
          candidates.push(path.posix.join('/sys/fs/cgroup', rel));
        }
      }
    }
    candidates.push('/sys/fs/cgroup');
    for (const dir of candidates) {
      const cpuStat = this.safeRead(path.posix.join(dir, 'cpu.stat'));
      const memCurrent = this.safeRead(path.posix.join(dir, 'memory.current'));
      if (cpuStat !== null || memCurrent !== null) return dir;
    }
    return null;
  }

  private resolveCgroupV1Dirs(): {
    cpuDir?: string;
    memoryDir?: string;
    blkioDir?: string;
  } {
    const raw = this.safeRead('/proc/self/cgroup') ?? '';
    const pathsByController = new Map<string, string>();
    for (const line of raw.split('\n')) {
      const m = /^\d+:([^:]*):(.*)$/.exec(line.trim());
      if (!m) continue;
      const rel = m[2].trim();
      for (const ctrl of m[1].split(',')) {
        if (ctrl) pathsByController.set(ctrl, rel);
      }
    }
    const pickDir = (
      controllerNames: string[],
      markers: string[],
    ): string | undefined => {
      const candidates: string[] = [];
      for (const name of controllerNames) {
        const base = path.posix.join('/sys/fs/cgroup', name);
        const rel =
          pathsByController.get(name) ??
          pathsByController.get(controllerNames[0]);
        // cgroup namespace 私有挂载：挂载点根就是容器 cgroup（rel 为 /kubepods... 但目录下直接是文件）
        // host cgroup namespace：需要拼上 /proc/self/cgroup 的相对路径。
        if (rel && rel !== '/') {
          candidates.push(
            path.posix.join(base, rel.replace(/^\/+/, '')),
          );
        }
        candidates.push(base);
      }
      for (const dir of candidates) {
        if (
          markers.some(
            (marker) => this.safeRead(path.posix.join(dir, marker)) !== null,
          )
        ) {
          return dir;
        }
      }
      return undefined;
    };
    return {
      cpuDir: pickDir(
        ['cpu,cpuacct', 'cpu', 'cpuacct'],
        ['cpuacct.usage', 'cpu.cfs_quota_us', 'cpu.cfs_period_us', 'cpu.stat'],
      ),
      memoryDir: pickDir(
        ['memory'],
        ['memory.usage_in_bytes', 'memory.limit_in_bytes'],
      ),
      blkioDir: pickDir(
        ['blkio'],
        [
          'blkio.throttle.io_service_bytes',
          'blkio.io_service_bytes',
          'blkio.throttle.io_serviced',
        ],
      ),
    };
  }

  private readRaw(): RawCounters {
    const atMs = this.nowMs();
    if (this.platform !== 'linux') {
      return this.readNonLinux(atMs);
    }
    if (this.scope === 'container' && this.cgroupV2Dir) {
      return this.readContainer(atMs, this.cgroupV2Dir);
    }
    if (this.scope === 'container' && this.cgroupV1Dirs) {
      return this.readContainerV1(atMs, this.cgroupV1Dirs);
    }
    return this.readHost(atMs);
  }

  private readNonLinux(atMs: number): RawCounters {
    const raw: RawCounters = { atMs, scope: 'host' };
    const cores = this.cpuCores();
    if (Number.isFinite(cores) && cores > 0) raw.cpuCapacityCores = cores;
    const total = os.totalmem();
    const free = os.freemem();
    if (Number.isFinite(total) && total > 0) {
      raw.memTotalBytes = total;
      if (Number.isFinite(free)) raw.memUsedBytes = Math.max(0, total - free);
    }
    const fsStats = this.statfs(this.workDir);
    if (fsStats) {
      raw.fsTotalBytes = fsStats.totalBytes;
      raw.fsUsedBytes = fsStats.usedBytes;
    }
    return raw;
  }

  private readHost(atMs: number): RawCounters {
    const raw: RawCounters = { atMs, scope: 'host' };
    const cores = this.cpuCores();
    if (Number.isFinite(cores) && cores > 0) raw.cpuCapacityCores = cores;

    const stat = this.safeRead('/proc/stat');
    if (stat) {
      const cpu = parseProcStatCpu(stat);
      if (cpu) raw.cpuBusySeconds = cpu.busyJiffies / USER_HZ;
    }

    const meminfo = this.safeRead('/proc/meminfo');
    if (meminfo) {
      const mem = parseMeminfo(meminfo);
      if (mem) {
        if (mem.totalBytes !== undefined && mem.totalBytes > 0) {
          raw.memTotalBytes = mem.totalBytes;
          raw.memUsedBytes = Math.max(0, mem.totalBytes - (mem.availableBytes ?? 0));
        }
        if (mem.swapTotalBytes !== undefined) {
          raw.swapTotalBytes = mem.swapTotalBytes;
          raw.swapUsedBytes = Math.max(0, mem.swapTotalBytes - (mem.swapFreeBytes ?? 0));
        }
      }
    }

    const diskstats = this.safeRead('/proc/diskstats');
    if (diskstats) {
      let allowed: Set<string> | undefined;
      try {
        const devices = this.listBlockDevices();
        if (devices.length > 0) allowed = new Set(devices);
      } catch {
        allowed = undefined;
      }
      const disk = parseDiskstats(diskstats, allowed);
      if (disk) {
        raw.diskReadBytes = disk.readBytes;
        raw.diskWriteBytes = disk.writeBytes;
        raw.diskReadOps = disk.readOps;
        raw.diskWriteOps = disk.writeOps;
      }
    }

    const netdev = this.safeRead('/proc/net/dev');
    if (netdev) {
      const net = parseNetDev(netdev);
      if (net) {
        raw.netRxBytes = net.rxBytes;
        raw.netTxBytes = net.txBytes;
      }
    }

    const loadavg = this.safeRead('/proc/loadavg');
    if (loadavg) {
      const load = parseLoadavg(loadavg);
      if (load) {
        raw.load1 = load.load1;
        raw.load5 = load.load5;
        raw.load15 = load.load15;
      }
    }

    const fsStats = this.statfs(this.workDir);
    if (fsStats) {
      raw.fsTotalBytes = fsStats.totalBytes;
      raw.fsUsedBytes = fsStats.usedBytes;
    }
    return raw;
  }

  private readContainer(atMs: number, dir: string): RawCounters {
    const raw: RawCounters = { atMs, scope: 'container' };

    const cpuStat = this.safeRead(path.posix.join(dir, 'cpu.stat'));
    if (cpuStat) {
      const usec = parseCgroupCpuUsageUsec(cpuStat);
      if (usec !== null) raw.cpuBusySeconds = usec / 1_000_000;
    }
    const cpuMax = this.safeRead(path.posix.join(dir, 'cpu.max'));
    const quotaCores = cpuMax ? parseCgroupCpuMax(cpuMax) : null;
    const cores = quotaCores ?? this.cpuCores();
    if (Number.isFinite(cores) && cores > 0) raw.cpuCapacityCores = cores;

    const memCurrentRaw = this.safeRead(path.posix.join(dir, 'memory.current'));
    const memUsed = memCurrentRaw !== null ? Number(memCurrentRaw.trim()) : NaN;
    if (Number.isFinite(memUsed) && memUsed >= 0) raw.memUsedBytes = memUsed;
    const memMaxRaw = this.safeRead(path.posix.join(dir, 'memory.max'));
    let memMax = NaN;
    if (memMaxRaw !== null) {
      const trimmed = memMaxRaw.trim();
      if (trimmed === 'max') {
        const meminfo = this.safeRead('/proc/meminfo');
        const mem = meminfo ? parseMeminfo(meminfo) : null;
        memMax = mem?.totalBytes ?? os.totalmem();
      } else {
        memMax = Number(trimmed);
      }
    }
    if (Number.isFinite(memMax) && memMax > 0) raw.memTotalBytes = memMax;

    const swapCurrentRaw = this.safeRead(path.posix.join(dir, 'memory.swap.current'));
    const swapUsed = swapCurrentRaw !== null ? Number(swapCurrentRaw.trim()) : NaN;
    if (Number.isFinite(swapUsed) && swapUsed >= 0) raw.swapUsedBytes = swapUsed;
    const swapMaxRaw = this.safeRead(path.posix.join(dir, 'memory.swap.max'));
    if (swapMaxRaw !== null) {
      const trimmed = swapMaxRaw.trim();
      if (trimmed === 'max') {
        // 无限制：无法给出准确上限，省略 total（不把它当 0）
      } else {
        const swapMax = Number(trimmed);
        if (Number.isFinite(swapMax) && swapMax >= 0) raw.swapTotalBytes = swapMax;
      }
    }

    const ioStat = this.safeRead(path.posix.join(dir, 'io.stat'));
    if (ioStat) {
      const io = parseCgroupIoStat(ioStat);
      if (io) {
        raw.diskReadBytes = io.readBytes;
        raw.diskWriteBytes = io.writeBytes;
        raw.diskReadOps = io.readOps;
        raw.diskWriteOps = io.writeOps;
      }
    }

    const netdev = this.safeRead('/proc/net/dev');
    if (netdev) {
      const net = parseNetDev(netdev);
      if (net) {
        raw.netRxBytes = net.rxBytes;
        raw.netTxBytes = net.txBytes;
      }
    }

    const fsStats = this.statfs(this.workDir);
    if (fsStats) {
      raw.fsTotalBytes = fsStats.totalBytes;
      raw.fsUsedBytes = fsStats.usedBytes;
    }
    return raw;
  }

  /** cgroup v1（k8s 老内核节点）：cpu,cpuacct / memory / blkio 分控制器读取。 */
  private readContainerV1(
    atMs: number,
    dirs: { cpuDir?: string; memoryDir?: string; blkioDir?: string },
  ): RawCounters {
    const raw: RawCounters = { atMs, scope: 'container' };

    if (dirs.cpuDir) {
      const usageRaw = this.safeRead(path.posix.join(dirs.cpuDir, 'cpuacct.usage'));
      const usageNs = usageRaw !== null ? Number(usageRaw.trim()) : NaN;
      if (Number.isFinite(usageNs) && usageNs >= 0) {
        raw.cpuBusySeconds = usageNs / 1_000_000_000;
      }
      const quotaRaw = this.safeRead(
        path.posix.join(dirs.cpuDir, 'cpu.cfs_quota_us'),
      );
      const periodRaw = this.safeRead(
        path.posix.join(dirs.cpuDir, 'cpu.cfs_period_us'),
      );
      let capacity: number | null = null;
      if (quotaRaw !== null) {
        const quota = Number(quotaRaw.trim());
        const period =
          periodRaw !== null ? Number(periodRaw.trim()) : 100_000;
        if (
          Number.isFinite(quota) &&
          quota > 0 &&
          Number.isFinite(period) &&
          period > 0
        ) {
          capacity = quota / period;
        }
      }
      const cores = capacity ?? this.cpuCores();
      if (Number.isFinite(cores) && cores > 0) raw.cpuCapacityCores = cores;
    }

    if (dirs.memoryDir) {
      const usedRaw = this.safeRead(
        path.posix.join(dirs.memoryDir, 'memory.usage_in_bytes'),
      );
      const used = usedRaw !== null ? Number(usedRaw.trim()) : NaN;
      if (Number.isFinite(used) && used >= 0) raw.memUsedBytes = used;
      const limitRaw = this.safeRead(
        path.posix.join(dirs.memoryDir, 'memory.limit_in_bytes'),
      );
      let memLimit = NaN;
      if (limitRaw !== null) {
        const n = Number(limitRaw.trim());
        // cgroup v1 「无限制」常见哨兵值 9223372036854771712 (> 2^60)
        if (Number.isFinite(n) && n > 0 && n < 2 ** 60) memLimit = n;
      }
      if (!(memLimit > 0)) {
        const meminfo = this.safeRead('/proc/meminfo');
        const mem = meminfo ? parseMeminfo(meminfo) : null;
        memLimit = mem?.totalBytes ?? os.totalmem();
      }
      if (Number.isFinite(memLimit) && memLimit > 0) {
        raw.memTotalBytes = memLimit;
      }
      // memsw = memory+swap 合并上限；仅当 memsw 上限高于 memory 上限时才有 swap 配额
      const memswUsedRaw = this.safeRead(
        path.posix.join(dirs.memoryDir, 'memory.memsw.usage_in_bytes'),
      );
      const memswLimitRaw = this.safeRead(
        path.posix.join(dirs.memoryDir, 'memory.memsw.limit_in_bytes'),
      );
      const finiteLimitRaw =
        limitRaw !== null ? Number(limitRaw.trim()) : NaN;
      const memswLimit =
        memswLimitRaw !== null ? Number(memswLimitRaw.trim()) : NaN;
      const memswUsed =
        memswUsedRaw !== null ? Number(memswUsedRaw.trim()) : NaN;
      if (
        Number.isFinite(finiteLimitRaw) &&
        finiteLimitRaw > 0 &&
        finiteLimitRaw < 2 ** 60 &&
        Number.isFinite(memswLimit) &&
        memswLimit >= finiteLimitRaw
      ) {
        const swapTotal = memswLimit - finiteLimitRaw;
        raw.swapTotalBytes = swapTotal;
        raw.swapUsedBytes =
          swapTotal > 0 &&
          Number.isFinite(memswUsed) &&
          Number.isFinite(used)
            ? Math.max(0, memswUsed - used)
            : 0;
      }
    }

    if (dirs.blkioDir) {
      for (const bytesFile of [
        'blkio.throttle.io_service_bytes',
        'blkio.io_service_bytes',
      ]) {
        const bytesRaw = this.safeRead(
          path.posix.join(dirs.blkioDir, bytesFile),
        );
        if (!bytesRaw) continue;
        const bytes = parseCgroupV1BlkioBytes(bytesRaw);
        if (bytes) {
          raw.diskReadBytes = bytes.readBytes;
          raw.diskWriteBytes = bytes.writeBytes;
          break;
        }
      }
      for (const opsFile of [
        'blkio.throttle.io_serviced',
        'blkio.io_serviced',
      ]) {
        const opsRaw = this.safeRead(path.posix.join(dirs.blkioDir, opsFile));
        if (!opsRaw) continue;
        const ops = parseCgroupV1BlkioOps(opsRaw);
        if (ops) {
          raw.diskReadOps = ops.readOps;
          raw.diskWriteOps = ops.writeOps;
          break;
        }
      }
    }

    const netdev = this.safeRead('/proc/net/dev');
    if (netdev) {
      const net = parseNetDev(netdev);
      if (net) {
        raw.netRxBytes = net.rxBytes;
        raw.netTxBytes = net.txBytes;
      }
    }

    const fsStats = this.statfs(this.workDir);
    if (fsStats) {
      raw.fsTotalBytes = fsStats.totalBytes;
      raw.fsUsedBytes = fsStats.usedBytes;
    }
    return raw;
  }
}

/** 注册资源指标描述符（唯一描述符来源；采集值由 scrapeInto 填充）。 */
export function registerWorkerResourceMetrics(registry: MetricRegistry): void {
  registry.defineGauge('vteam_worker_cpu_usage_ratio', 'Worker 可用 CPU 算力使用率（0-1，按容器 quota 或宿主机核数归一）');
  registry.defineGauge('vteam_worker_cpu_capacity_cores', 'Worker 可用 CPU 算力（核）');
  registry.defineCounter('vteam_worker_cpu_seconds_total', 'Worker 累计消耗 CPU 时间（秒）');
  registry.defineGauge('vteam_worker_memory_used_bytes', 'Worker 已用内存字节数');
  registry.defineGauge('vteam_worker_memory_total_bytes', 'Worker 可用内存总量（字节）');
  registry.defineGauge('vteam_worker_memory_used_ratio', 'Worker 内存使用率（0-1）');
  registry.defineGauge('vteam_worker_swap_used_bytes', 'Worker 已用 Swap 字节数');
  registry.defineGauge('vteam_worker_swap_total_bytes', 'Worker Swap 总量（字节）');
  registry.defineGauge('vteam_worker_load1', 'Worker 所在宿主机 1 分钟负载');
  registry.defineGauge('vteam_worker_load5', 'Worker 所在宿主机 5 分钟负载');
  registry.defineGauge('vteam_worker_load15', 'Worker 所在宿主机 15 分钟负载');
  registry.defineCounter('vteam_worker_disk_read_bytes_total', 'Worker 累计磁盘读取字节数');
  registry.defineCounter('vteam_worker_disk_write_bytes_total', 'Worker 累计磁盘写入字节数');
  registry.defineCounter('vteam_worker_disk_read_ops_total', 'Worker 累计磁盘读请求数');
  registry.defineCounter('vteam_worker_disk_write_ops_total', 'Worker 累计磁盘写请求数');
  registry.defineGauge('vteam_worker_disk_read_bytes_per_second', 'Worker 最近采样周期磁盘读取速率（字节/秒）');
  registry.defineGauge('vteam_worker_disk_write_bytes_per_second', 'Worker 最近采样周期磁盘写入速率（字节/秒）');
  registry.defineGauge('vteam_worker_disk_read_iops', 'Worker 最近采样周期磁盘读 IOPS');
  registry.defineGauge('vteam_worker_disk_write_iops', 'Worker 最近采样周期磁盘写 IOPS');
  registry.defineGauge('vteam_worker_filesystem_used_bytes', 'Worker 工作目录文件系统已用字节数');
  registry.defineGauge('vteam_worker_filesystem_total_bytes', 'Worker 工作目录文件系统总字节数');
  registry.defineCounter('vteam_worker_network_receive_bytes_total', 'Worker 累计网络接收字节数');
  registry.defineCounter('vteam_worker_network_transmit_bytes_total', 'Worker 累计网络发送字节数');
  registry.defineGauge('vteam_worker_network_receive_bytes_per_second', 'Worker 最近采样周期网络接收速率（字节/秒）');
  registry.defineGauge('vteam_worker_network_transmit_bytes_per_second', 'Worker 最近采样周期网络发送速率（字节/秒）');
}

/** 注册 worker 运行时指标描述符。 */
export function registerWorkerRuntimeMetrics(registry: MetricRegistry): void {
  registry.defineGauge('vteam_worker_info', 'Worker 构建与口径信息（恒为 1）');
  registry.defineGauge('vteam_worker_active_instances', 'Worker 当前活跃执行会话数');
  registry.defineGauge('vteam_worker_max_instances', 'Worker 最大并发实例数');
  registry.defineGauge('vteam_worker_healthy', 'Worker 健康状态（1=ok，0=degraded）');
  registry.defineGauge('vteam_worker_heartbeat_timestamp_seconds', '最近一次成功发送心跳的 Unix 时间戳（秒）');
  registry.defineCounter('vteam_worker_process_cpu_seconds_total', 'Worker 进程累计 CPU 时间（秒）');
  registry.defineGauge('vteam_worker_process_resident_memory_bytes', 'Worker 进程常驻内存（RSS 字节）');
  registry.defineCounter('vteam_worker_sessions_created_total', 'Worker 新建引擎会话次数');
  registry.defineCounter('vteam_worker_turns_total', 'Worker 执行轮次完成次数（labels: outcome=ok|error|timeout|cancelled）');
  registry.defineHistogram(
    'vteam_worker_turn_duration_seconds',
    'Worker 单轮执行耗时（秒）',
    [0.5, 1, 2, 5, 10, 30, 60, 120, 300],
  );
  registry.defineHistogram(
    'vteam_worker_turn_first_token_seconds',
    'Worker 首字等待耗时（秒，按轮次执行内首次模型输出）',
    [0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60],
  );
  registry.defineGauge('vteam_worker_mcp_servers', 'Worker 最近心跳上报的 MCP 服务器状态数量（labels: status）');
  registry.defineGauge('vteam_worker_plugin_states', 'Worker 最近心跳上报的插件状态数量（labels: status）');
  registry.defineCounter('vteam_worker_events_sent_total', 'Worker 事件成功上送次数（labels: type）');
  registry.defineCounter('vteam_worker_event_send_failures_total', 'Worker 事件重试耗尽最终失败次数（labels: type）');
  registry.defineCounter('vteam_worker_heartbeat_success_total', 'Worker 心跳成功次数');
  registry.defineCounter('vteam_worker_heartbeat_failures_total', 'Worker 心跳失败次数');
}
