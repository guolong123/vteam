import type {
  FeedbackCategory,
  FeedbackSeverity,
  FeedbackStatus,
} from './feedback.constants';

/** 导出列（中文表头，便于直接交给 Excel/运营查看）。 */
const CATEGORY_LABELS: Record<FeedbackCategory, string> = {
  platform_mechanism: '平台机制',
  platform_tool: '平台工具',
  external_tool: '外部工具',
  model: '模型',
  other: '其他',
};

const SEVERITY_LABELS: Record<FeedbackSeverity, string> = {
  blocker: '阻塞',
  major: '严重',
  minor: '一般',
  suggestion: '建议',
};

const STATUS_LABELS: Record<FeedbackStatus, string> = {
  new: '新上报',
  triaged: '已查看',
  accepted: '已接受',
  rejected: '不处理',
  duplicate: '重复',
  fixed: '已修复',
};

/** CSV 列顺序（与 buildFeedbackCsv 的取值一一对应）。 */
const CSV_HEADERS = [
  '反馈ID',
  '类别',
  '对象',
  '严重度',
  '状态',
  '标题',
  '正文',
  '证据',
  '团队ID',
  '任务ID',
  '会话ID',
  '上报者',
  '来源类型',
  '来源Agent',
  '来源席位',
  '重复指向',
  '审核备注',
  '审核人',
  '审核时间',
  '删除时间',
  '创建时间',
  '更新时间',
] as const;

/** 可被导出的 Feedback 行（Prisma 模型的最小形状）。 */
export interface FeedbackCsvRow {
  id: string;
  category: string;
  target?: string | null;
  severity: string;
  status: string;
  title: string;
  content: string;
  evidence?: unknown;
  teamId?: string | null;
  taskId?: string | null;
  sessionId?: string | null;
  createdBy?: string | null;
  sourceType?: string | null;
  sourceAgentId?: string | null;
  sourceInstanceId?: string | null;
  duplicateOf?: string | null;
  reviewNote?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: Date | string | null;
  deletedAt?: Date | string | null;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
}

function toIso(value: Date | string | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '' : value.toISOString();
  }
  return value;
}

/**
 * CSV 单元格转义：
 * - 空值 → 空串；
 * - Date → ISO 8601；
 * - 对象 → JSON；
 * - 以 = + - @ 或制表符/回车开头的单元格前置单引号（防 Excel 公式注入）；
 * - 含逗号/双引号/换行时用双引号包裹并翻倍内部双引号（RFC 4180）。
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let s: string;
  if (value instanceof Date) {
    s = toIso(value);
  } else if (typeof value === 'string') {
    s = value;
  } else if (typeof value === 'object') {
    try {
      s = JSON.stringify(value);
    } catch {
      s = String(value);
    }
  } else {
    s = String(value);
  }
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * 反馈列表 → CSV 文本（UTF-8 BOM + CRLF，Excel 直接打开不乱码）。
 * 类别/严重度/状态输出中文标签；未知值原样输出。
 */
export function buildFeedbackCsv(rows: FeedbackCsvRow[]): string {
  const header = CSV_HEADERS.map((h) => escapeCsvCell(h)).join(',');
  const lines = rows.map((r) =>
    [
      r.id,
      CATEGORY_LABELS[r.category as FeedbackCategory] ?? r.category,
      r.target ?? '',
      SEVERITY_LABELS[r.severity as FeedbackSeverity] ?? r.severity,
      STATUS_LABELS[r.status as FeedbackStatus] ?? r.status,
      r.title,
      r.content,
      r.evidence === null || r.evidence === undefined ? '' : r.evidence,
      r.teamId ?? '',
      r.taskId ?? '',
      r.sessionId ?? '',
      r.createdBy ?? '',
      r.sourceType ?? '',
      r.sourceAgentId ?? '',
      r.sourceInstanceId ?? '',
      r.duplicateOf ?? '',
      r.reviewNote ?? '',
      r.reviewedBy ?? '',
      toIso(r.reviewedAt),
      toIso(r.deletedAt),
      toIso(r.createdAt),
      toIso(r.updatedAt),
    ]
      .map((v) => escapeCsvCell(v))
      .join(','),
  );
  return `\uFEFF${[header, ...lines].join('\r\n')}\r\n`;
}
