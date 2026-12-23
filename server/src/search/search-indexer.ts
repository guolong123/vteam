/**
 * 检索投影构建与同步（纯函数 + 幂等写入）。
 *
 * 设计要点：
 * - 投影 doc id 确定性生成（`sd_` + sha256 前 32 位），重复索引同一对象幂等；
 * - 每个对象先构建“当前应存在的全部投影行”，写入后把同 docType+docId 的旧行软删
 *   （artifact 新版本替换旧版本、长文分块变少、源记录删除/软删都由这套语义覆盖）；
 * - title/body 是原文或原文切片，不做 LLM 摘要；权限字段（visibility/teamId/roleId）
 *   随投影行落库，检索时先按调用者范围过滤；
 * - 私聊消息（private 频道）不进入共享投影；system 消息 / 空正文不入索引。
 */
import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import {
  SEARCH_CHUNK_OVERLAP,
  SEARCH_CHUNK_SIZE,
  SEARCH_MAX_CHUNKS,
  SEARCH_VISIBILITY,
  type SearchDocType,
} from './search.constants';
import { TENANT_WORKSPACE_ID } from '../common/tenant/tenant.constants';

/** 投影行写入输入（id/时间戳由 applySearchDocs/Prisma 维护）。 */
export interface SearchDocInput {
  workspaceId: string;
  docType: SearchDocType;
  docId: string;
  versionKey: string;
  chunkNo: number;
  title: string;
  body: string;
  tags: string[];
  metadata: Record<string, unknown>;
  teamId: string | null;
  taskId: string | null;
  channelId: string | null;
  visibility: string;
  roleId: string | null;
  status: string | null;
  sourceHash: string;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** 确定性投影主键：同一 workspace+类型+对象+版本+块恒同 id。 */
export function searchDocRowId(input: {
  workspaceId: string;
  docType: string;
  docId: string;
  versionKey?: string;
  chunkNo?: number;
}): string {
  const raw = `${input.workspaceId}|${input.docType}|${input.docId}|${input.versionKey ?? ''}|${input.chunkNo ?? 0}`;
  return `sd_${sha256Hex(raw).slice(0, 32)}`;
}

export function normalizeSearchTags(tags: unknown): string[] {
  let raw: unknown = tags;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch (err) {
      void err;
      raw = [raw];
    }
  }
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const t = item.trim();
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

/** 长文本切块（重叠窗口）；空文本返回 ['']，块数上限 SEARCH_MAX_CHUNKS。 */
export function chunkSearchText(
  text: string,
  size: number = SEARCH_CHUNK_SIZE,
  overlap: number = SEARCH_CHUNK_OVERLAP,
): string[] {
  const value = (text ?? '').trim();
  if (!value) return [''];
  if (value.length <= size) return [value];
  const chunks: string[] = [];
  const step = Math.max(1, size - overlap);
  for (
    let start = 0;
    start < value.length && chunks.length < SEARCH_MAX_CHUNKS;
    start += step
  ) {
    chunks.push(value.slice(start, start + size));
    if (start + size >= value.length) break;
  }
  return chunks;
}

/** 从 message.content（JSON：{text, parts}）提取可检索正文。 */
export function extractMessageText(
  content: unknown,
  bodyText?: string | null,
): string {
  const body = typeof bodyText === 'string' ? bodyText.trim() : '';
  if (body) return body;
  if (typeof content === 'string') return content.trim();
  if (!content || typeof content !== 'object') return '';
  const obj = content as Record<string, unknown>;
  if (typeof obj.text === 'string' && obj.text.trim()) return obj.text.trim();
  const parts = obj.parts;
  if (Array.isArray(parts)) {
    const texts: string[] = [];
    for (const part of parts) {
      if (typeof part === 'string') {
        texts.push(part);
      } else if (part && typeof part === 'object') {
        const p = part as Record<string, unknown>;
        if (typeof p.text === 'string') texts.push(p.text);
      }
    }
    const joined = texts.join('\n').trim();
    if (joined) return joined;
  }
  return '';
}

function clampTitle(title: string, fallback = '未命名内容'): string {
  const t = (title ?? '').replace(/\s+/g, ' ').trim() || fallback;
  return t.slice(0, 512);
}

/** 带 versionKey 的统一构建入口。 */
function buildDocs(
  base: Omit<
    SearchDocInput,
    'versionKey' | 'chunkNo' | 'body' | 'sourceHash'
  > & { versionKey?: string },
  text: string,
): SearchDocInput[] {
  const title = clampTitle(base.title);
  const bodyText = (text ?? '').trim() || title;
  const chunks = chunkSearchText(bodyText);
  const versionKey = base.versionKey ?? '';
  return chunks.map((chunk, chunkNo) => ({
    workspaceId: base.workspaceId,
    docType: base.docType,
    docId: base.docId,
    versionKey,
    chunkNo,
    title,
    body: chunk,
    tags: base.tags,
    metadata: base.metadata,
    teamId: base.teamId,
    taskId: base.taskId,
    channelId: base.channelId,
    visibility: base.visibility,
    roleId: base.roleId,
    status: base.status,
    sourceHash: sha256Hex(
      `${base.workspaceId}|${base.docType}|${base.docId}|${versionKey}|${title}\n${chunk}\n${base.tags.join(',')}`,
    ),
  }));
}

// ───────────────────────────── 各域构建器 ─────────────────────────────

export function buildMemorySearchDocs(memory: {
  workspaceId: string;
  id: string;
  level: string;
  teamId?: string | null;
  roleId?: string | null;
  content: string;
  description?: string | null;
  tags?: unknown;
  autoInject?: boolean;
  deletedAt?: Date | null;
  mergedIntoId?: string | null;
}): SearchDocInput[] {
  if (memory.deletedAt || memory.mergedIntoId) return [];
  const tags = normalizeSearchTags(memory.tags);
  const visibility =
    memory.level === 'global'
      ? SEARCH_VISIBILITY.WORKSPACE
      : memory.level === 'role' && memory.roleId
        ? SEARCH_VISIBILITY.ROLE
        : SEARCH_VISIBILITY.TEAM;
  return buildDocs(
    {
      workspaceId: memory.workspaceId,
      docType: 'memory',
      docId: memory.id,
      title: memory.description?.trim() || memory.content.slice(0, 80),
      tags,
      metadata: {
        level: memory.level,
        ...(memory.roleId ? { roleId: memory.roleId } : {}),
        ...(memory.autoInject !== undefined
          ? { autoInject: memory.autoInject }
          : {}),
      },
      teamId: memory.teamId ?? null,
      taskId: null,
      channelId: null,
      visibility,
      roleId:
        visibility === SEARCH_VISIBILITY.ROLE ? (memory.roleId ?? null) : null,
      status: 'active',
    },
    memory.content ?? '',
  );
}

export function buildIssueSearchDocs(
  issue: {
    workspaceId: string;
    id: string;
    taskId: string;
    title: string;
    description?: string | null;
    status?: string | null;
    priority?: string | null;
    tags?: unknown;
    rejectReason?: string | null;
    deletedAt?: Date | null;
  },
  teamId: string | null,
): SearchDocInput[] {
  if (issue.deletedAt) return [];
  const tags = normalizeSearchTags(issue.tags);
  const body = [
    issue.description ?? '',
    issue.rejectReason ? `拒绝原因：${issue.rejectReason}` : '',
  ]
    .filter((s) => s && s.trim())
    .join('\n');
  return buildDocs(
    {
      workspaceId: issue.workspaceId,
      docType: 'issue',
      docId: issue.id,
      title: issue.title,
      tags,
      metadata: {
        status: issue.status ?? null,
        priority: issue.priority ?? null,
      },
      teamId,
      taskId: issue.taskId,
      channelId: null,
      visibility: SEARCH_VISIBILITY.TEAM,
      roleId: null,
      status: issue.status ?? null,
    },
    body || issue.title,
  );
}

export function buildTaskSearchDocs(task: {
  workspaceId: string;
  id: string;
  title: string;
  description?: string | null;
  status?: string | null;
  teamId?: string | null;
  backgroundDocs?: unknown;
}): SearchDocInput[] {
  if (!task.teamId) return [];
  const bgNames: string[] = [];
  if (Array.isArray(task.backgroundDocs)) {
    for (const item of task.backgroundDocs) {
      if (typeof item === 'string') bgNames.push(item);
      else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const name = obj.name ?? obj.title ?? obj.fileName ?? obj.url;
        if (typeof name === 'string') bgNames.push(name);
      }
    }
  }
  const backgroundLine = bgNames.length
    ? `背景文档：${bgNames.join('、')}`
    : '';
  return buildDocs(
    {
      workspaceId: task.workspaceId,
      docType: 'task',
      docId: task.id,
      title: task.title,
      tags: [],
      metadata: { status: task.status ?? null },
      teamId: task.teamId,
      taskId: task.id,
      channelId: null,
      visibility: SEARCH_VISIBILITY.TEAM,
      roleId: null,
      status: task.status ?? null,
    },
    [task.description ?? '', backgroundLine].filter(Boolean).join('\n') ||
      task.title,
  );
}

export function buildArtifactSearchDocs(
  artifact: {
    workspaceId: string;
    id: string;
    taskId: string;
    type: string;
    title: string;
    category?: string | null;
    currentVersion: number;
  },
  version: {
    version: number;
    contentRef: string;
    changeNote?: string | null;
    acceptedFlag: boolean;
  } | null,
  teamId: string | null,
): SearchDocInput[] {
  if (!teamId) return [];
  const versionKey = version ? `v${version.version}` : '';
  const rawRef = version?.contentRef ?? '';
  const isFileRef = /^(https?:\/\/|\/|file:)/i.test(rawRef.trim());
  const textContent =
    artifact.type === 'text' ? rawRef : rawRef && !isFileRef ? rawRef : '';
  const metaLines = [
    version?.changeNote ? `变更说明：${version.changeNote}` : '',
    artifact.category ? `分类：${artifact.category}` : '',
  ].filter(Boolean);
  const body =
    [textContent, metaLines.join('\n')]
      .filter((s) => s && s.trim())
      .join('\n') || artifact.title;
  return buildDocs(
    {
      workspaceId: artifact.workspaceId,
      docType: 'artifact',
      docId: artifact.id,
      versionKey,
      title: artifact.title,
      tags: [artifact.type, artifact.category ?? ''].filter(Boolean),
      metadata: {
        type: artifact.type,
        category: artifact.category ?? null,
        version: version?.version ?? null,
        accepted: version?.acceptedFlag ?? false,
      },
      teamId,
      taskId: artifact.taskId,
      channelId: null,
      visibility: SEARCH_VISIBILITY.TEAM,
      roleId: null,
      status: version ? (version.acceptedFlag ? 'accepted' : 'pending') : null,
    },
    body,
  );
}

export function buildMessageSearchDocs(
  message: {
    workspaceId: string;
    id: string;
    channelId: string;
    taskId?: string | null;
    senderType: string;
    content: unknown;
    bodyText?: string | null;
    status?: string | null;
  },
  channel: {
    type?: string | null;
    teamId?: string | null;
    taskId?: string | null;
    deletedAt?: Date | null;
  } | null,
  taskTeamId?: string | null,
): SearchDocInput[] {
  if (!channel || channel.deletedAt) return [];
  // 私聊消息不入共享投影（隐私边界，见方案）。
  if (channel.type === 'private') return [];
  if (message.senderType === 'system') return [];
  const text = extractMessageText(message.content, message.bodyText);
  if (!text) return [];
  const teamId = channel.teamId ?? taskTeamId ?? null;
  if (!teamId) return [];
  const firstLine =
    text
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean) ?? '';
  return buildDocs(
    {
      workspaceId: message.workspaceId,
      docType: 'message',
      docId: message.id,
      title: firstLine.slice(0, 80) || '群聊消息',
      tags: [],
      metadata: {
        senderType: message.senderType,
        status: message.status ?? null,
      },
      teamId,
      taskId: message.taskId ?? channel.taskId ?? null,
      channelId: message.channelId,
      visibility: SEARCH_VISIBILITY.TEAM,
      roleId: null,
      status: message.status ?? null,
    },
    text,
  );
}

// ───────────────────────────── 投影写入 ─────────────────────────────

/**
 * 以「当前应有投影」覆盖某对象的旧投影：
 * - 新集合逐行 upsert（确定性 id；复用同 id 行并清空 deletedAt）；
 * - 旧集合中不在新集合里的行软删（deletedAt=now）。
 */
export async function applySearchDocs(
  prisma: PrismaClient,
  workspaceId: string,
  docType: SearchDocType,
  docId: string,
  docs: SearchDocInput[],
): Promise<void> {
  const client = prisma as unknown as {
    searchDoc: {
      findMany: (args: unknown) => Promise<Array<{ id: string }>>;
      create: (args: unknown) => Promise<unknown>;
      updateMany: (args: unknown) => Promise<unknown>;
    };
  };
  const existing = await client.searchDoc.findMany({
    where: { workspaceId, docType, docId },
    select: { id: true },
  });
  const existingIds = new Set(existing.map((row) => row.id));
  const incomingIds = new Set<string>();
  const now = new Date();
  for (const doc of docs) {
    const id = searchDocRowId(doc);
    incomingIds.add(id);
    const data = {
      docType: doc.docType,
      docId: doc.docId,
      versionKey: doc.versionKey,
      chunkNo: doc.chunkNo,
      title: doc.title,
      body: doc.body,
      tags: doc.tags as unknown as Prisma.InputJsonValue,
      metadata: doc.metadata as unknown as Prisma.InputJsonValue,
      teamId: doc.teamId,
      taskId: doc.taskId,
      channelId: doc.channelId,
      visibility: doc.visibility,
      roleId: doc.roleId,
      status: doc.status,
      sourceHash: doc.sourceHash,
      deletedAt: null,
    };
    if (existingIds.has(id)) {
      await client.searchDoc.updateMany({
        where: { id, workspaceId },
        data: { ...data, updatedAt: now },
      });
    } else {
      await client.searchDoc.create({
        data: {
          id,
          workspaceId,
          ...data,
        },
      });
    }
  }
  const staleIds = existing
    .map((row) => row.id)
    .filter((id) => !incomingIds.has(id));
  if (staleIds.length > 0) {
    await client.searchDoc.updateMany({
      where: { workspaceId, id: { in: staleIds }, deletedAt: null },
      data: { deletedAt: now },
    });
  }
}

// ───────────────────────────── 单对象同步（按 id 重读） ─────────────────────────────

export async function syncMemoryById(
  prisma: PrismaClient,
  memoryId: string,
  fallbackWorkspaceId?: string,
): Promise<void> {
  const row = await prisma.memory.findUnique({ where: { id: memoryId } });
  // Memory 表是平台级经验（无 workspaceId 列，跨空间可见语义）；投影表按空间隔离，
  // P0 统一落到默认空间（当前部署主空间），保证 memory 检索在主空间可用。
  const workspaceId = fallbackWorkspaceId ?? TENANT_WORKSPACE_ID.DEFAULT;
  const docs = row ? buildMemorySearchDocs({ ...row, workspaceId }) : [];
  await applySearchDocs(prisma, workspaceId, 'memory', memoryId, docs);
}

export async function syncIssueById(
  prisma: PrismaClient,
  issueId: string,
  fallbackWorkspaceId?: string,
): Promise<void> {
  const row = await prisma.issue.findUnique({
    where: { id: issueId },
    include: { task: { select: { teamId: true } } },
  });
  const workspaceId = row?.workspaceId ?? fallbackWorkspaceId;
  if (!workspaceId) return;
  const docs = row ? buildIssueSearchDocs(row, row.task?.teamId ?? null) : [];
  await applySearchDocs(prisma, workspaceId, 'issue', issueId, docs);
}

export async function syncTaskById(
  prisma: PrismaClient,
  taskId: string,
  fallbackWorkspaceId?: string,
): Promise<void> {
  const row = await prisma.task.findUnique({ where: { id: taskId } });
  const workspaceId = row?.workspaceId ?? fallbackWorkspaceId;
  if (!workspaceId) return;
  const docs = row ? buildTaskSearchDocs(row) : [];
  await applySearchDocs(prisma, workspaceId, 'task', taskId, docs);
}

export async function syncArtifactById(
  prisma: PrismaClient,
  artifactId: string,
  fallbackWorkspaceId?: string,
): Promise<void> {
  const artifact = await prisma.artifact.findUnique({
    where: { id: artifactId },
    include: { task: { select: { teamId: true } } },
  });
  const workspaceId = artifact?.workspaceId ?? fallbackWorkspaceId;
  if (!workspaceId) return;
  if (!artifact) {
    await applySearchDocs(prisma, workspaceId, 'artifact', artifactId, []);
    return;
  }
  const version = await prisma.artifactVersion.findUnique({
    where: {
      artifactId_version: {
        artifactId: artifact.id,
        version: artifact.currentVersion,
      },
    },
  });
  const docs = buildArtifactSearchDocs(
    artifact,
    version,
    artifact.task?.teamId ?? null,
  );
  await applySearchDocs(prisma, workspaceId, 'artifact', artifactId, docs);
}

export async function syncMessageById(
  prisma: PrismaClient,
  messageId: string,
  fallbackWorkspaceId?: string,
): Promise<void> {
  const message = await prisma.message.findUnique({
    where: { id: messageId },
    include: {
      channel: {
        select: { type: true, teamId: true, taskId: true, deletedAt: true },
      },
      task: { select: { teamId: true } },
    },
  });
  const workspaceId = message?.workspaceId ?? fallbackWorkspaceId;
  if (!workspaceId) return;
  const docs = message
    ? buildMessageSearchDocs(
        message,
        message.channel ?? null,
        message.task?.teamId ?? null,
      )
    : [];
  await applySearchDocs(prisma, workspaceId, 'message', messageId, docs);
}

// ───────────────────────────── 全量回填 ─────────────────────────────

export interface SearchBackfillSummary {
  memory: number;
  issue: number;
  task: number;
  artifact: number;
  message: number;
}

const BACKFILL_BATCH = 200;

async function eachId(
  prisma: PrismaClient,
  model: 'memory' | 'issue' | 'task' | 'artifact' | 'message',
  onId: (id: string) => Promise<void>,
): Promise<number> {
  const client = prisma as unknown as Record<
    string,
    {
      findMany: (args: unknown) => Promise<Array<{ id: string }>>;
    }
  >;
  let cursor: string | undefined;
  let total = 0;
  for (;;) {
    const rows = await client[model].findMany({
      select: { id: true },
      orderBy: { id: 'asc' },
      take: BACKFILL_BATCH,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (!rows.length) break;
    for (const row of rows) {
      await onId(row.id);
      total += 1;
    }
    cursor = rows[rows.length - 1].id;
    if (rows.length < BACKFILL_BATCH) break;
  }
  return total;
}

/**
 * 全量重建检索投影（幂等，可重复跑；脚本 `prisma/backfill-search-docs.ts` 调用）。
 * 逐模型按 id 游标分页重读源记录并覆盖投影（含软删/失效记录的投影清退）。
 */
export async function backfillSearchIndex(
  prisma: PrismaClient,
  onProgress?: (message: string) => void,
): Promise<SearchBackfillSummary> {
  const progress = onProgress ?? (() => undefined);
  const summary: SearchBackfillSummary = {
    memory: 0,
    issue: 0,
    task: 0,
    artifact: 0,
    message: 0,
  };
  summary.memory = await eachId(prisma, 'memory', async (id) => {
    await syncMemoryById(prisma, id);
  });
  progress(`memory: ${summary.memory}`);
  summary.issue = await eachId(prisma, 'issue', async (id) => {
    await syncIssueById(prisma, id);
  });
  progress(`issue: ${summary.issue}`);
  summary.task = await eachId(prisma, 'task', async (id) => {
    await syncTaskById(prisma, id);
  });
  progress(`task: ${summary.task}`);
  summary.artifact = await eachId(prisma, 'artifact', async (id) => {
    await syncArtifactById(prisma, id);
  });
  progress(`artifact: ${summary.artifact}`);
  summary.message = await eachId(prisma, 'message', async (id) => {
    await syncMessageById(prisma, id);
  });
  progress(`message: ${summary.message}`);
  return summary;
}
