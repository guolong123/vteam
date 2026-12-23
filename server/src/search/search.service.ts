import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  getTenantContext,
  type TenantContext,
} from '../common/tenant/tenant-context';
import { TENANT_WORKSPACE_ID } from '../common/tenant/tenant.constants';
import { isPlatformAdminByUserId } from '../users/admin-permission';
import {
  SEARCH_CANDIDATE_MULTIPLIER,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_DOC_TYPES,
  SEARCH_DOC_TYPE_SET,
  SEARCH_ERRORS,
  SEARCH_MAX_LIMIT,
  SEARCH_MIN_CANDIDATE_POOL,
  SEARCH_STATUS_BOOST,
  type SearchDocType,
} from './search.constants';

export interface SearchScope {
  workspaceId: string;
  visibleTeamIds: string[];
  /** 调用方拥有的岗位 id（role 级记忆按此过滤；用户身份为空）。 */
  roleIds?: string[];
  /** 平台管理员：可读本空间全部团队/岗位投影（仍受 workspaceId 约束）。 */
  isAdmin?: boolean;
}

export interface SearchInput {
  query: string;
  types?: string[];
  /** 限定某团队（必须是可见团队；管理员除外）。 */
  teamId?: string;
  /** 当前任务上下文：作为同任务加权（不硬过滤）。 */
  taskId?: string;
  /** 标签过滤（全部命中）。 */
  tags?: string[];
  limit?: number;
}

export interface SearchRef {
  type: SearchDocType;
  id: string;
  version?: number;
}

export interface SearchResultItem {
  ref: SearchRef;
  title: string;
  snippet: string;
  score: number;
  matched: string[];
  meta: Record<string, unknown>;
  link: string;
}

export interface SearchResponse {
  query: string;
  querySignals: string[];
  lowConfidence: boolean;
  results: SearchResultItem[];
}

interface SearchDocRow {
  id: string;
  docType: string;
  docId: string;
  versionKey: string;
  chunkNo: number;
  title: string;
  body: string;
  tags: unknown;
  metadata: unknown;
  teamId: string | null;
  taskId: string | null;
  channelId: string | null;
  visibility: string;
  roleId: string | null;
  status: string | null;
  updatedAt: Date;
  sourceHash: string;
  score?: number;
}

const MAX_QUERY_LENGTH = 4000;

/**
 * 查询分词（服务端确定性规则）：
 * - 英文/数字/标识符 token（长度 ≥2，或含数字的单字符）保留原样并小写化比较；
 * - 中文连续段切成二元组（与 MySQL ngram 口径一致；单字段落保留单字）；
 * - 去重后取前 16 个 token（同时用于 LIKE 兜底与命中原因/摘要定位）。
 */
export function tokenizeSearchQuery(query: string): string[] {
  const q = (query ?? '').trim();
  if (!q) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const token = raw.trim().toLowerCase();
    if (!token) return;
    if (seen.has(token)) return;
    seen.add(token);
    out.push(token);
  };
  const latin = q.match(/[A-Za-z0-9][A-Za-z0-9_.\-/:]*/g) ?? [];
  for (const token of latin) {
    if (token.length >= 2 || /\d/.test(token)) push(token);
  }
  const cjkRuns = q.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      push(run.slice(i, i + 2));
    }
  }
  if (out.length === 0) push(q.slice(0, 32));
  return out.slice(0, 16);
}

/** 当前环境是否使用 MySQL FULLTEXT（SQLite 测试库/文件库走 LIKE 兜底）。 */
function canUseMysqlFulltext(): boolean {
  const dbType = (process.env.DB_TYPE ?? '').toLowerCase();
  if (dbType.includes('mysql')) return true;
  if (dbType.includes('sqlite')) return false;
  const url = process.env.DATABASE_URL ?? '';
  if (url.startsWith('file:')) return false;
  return true;
}

function parseJsonColumn<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch (err) {
      void err;
      return fallback;
    }
  }
  return value as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1 && count < 5) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

function lexicalScore(
  title: string,
  body: string,
  tokens: string[],
  phrase: string,
): number {
  const titleLower = title.toLowerCase();
  const bodyLower = body.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    score += countOccurrences(titleLower, token) * 3;
    score += countOccurrences(bodyLower, token);
  }
  if (phrase.length >= 2) {
    if (titleLower.includes(phrase)) score += 5;
    if (bodyLower.includes(phrase)) score += 2;
  }
  return score;
}

/**
 * 统一检索服务（search 域 P0）。
 *
 * - 检索投影表 search_docs（MySQL FULLTEXT ngram 主召回 + LIKE 兜底）；
 * - 权限：按调用者 scope 在查询层过滤（workspace / team / role），私聊不入索引；
 * - 结果按 `docType:docId` 聚合去重（长文分块只展示最高分块），返回带 ref/snippet 的候选；
 * - 服务端不调 LLM（摘要 snippet 是正文片段；精排/综合由 Agent 侧完成）。
 */
@Injectable()
export class SearchService {
  private readonly logger = new Logger(SearchService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** 用户视角检索（REST /search）：范围来自团队成员关系 + 平台管理员判定。 */
  async searchForUser(
    userId: string,
    input: SearchInput,
  ): Promise<SearchResponse> {
    const workspaceId =
      getTenantContext()?.workspaceId ?? TENANT_WORKSPACE_ID.DEFAULT;
    const isAdmin = await isPlatformAdminByUserId(this.prisma, userId);
    let visibleTeamIds: string[] = [];
    if (!isAdmin) {
      const memberships = await this.prisma.teamUserMember.findMany({
        where: { userId },
        select: { teamId: true },
      });
      const candidateTeamIds = [...new Set(memberships.map((m) => m.teamId))];
      if (candidateTeamIds.length > 0) {
        // Team 表受租户过滤（当前 workspace），过滤掉用户在其他空间加入的团队。
        const workspaceTeams = await this.prisma.team.findMany({
          where: { id: { in: candidateTeamIds } },
          select: { id: true },
        });
        visibleTeamIds = workspaceTeams.map((t) => t.id);
      }
    }
    return this.search(
      { workspaceId, visibleTeamIds, roleIds: [], isAdmin },
      input,
    );
  }

  /**
   * Agent 调用者（MCP search）的范围解析：席位/成员 id → 可见团队 + 岗位。
   * 找不到任何团队归属 → 403 fail-closed（不返回跨范围数据）。
   */
  async resolveAgentScope(
    callerRef: string,
    workspaceId?: string,
  ): Promise<SearchScope> {
    const ws =
      workspaceId ??
      getTenantContext()?.workspaceId ??
      TENANT_WORKSPACE_ID.DEFAULT;
    const ref = (callerRef ?? '').trim();
    if (!ref) {
      throw new ForbiddenException({
        code: SEARCH_ERRORS.CALLER_FORBIDDEN,
        message: '无法解析检索调用方身份',
      });
    }
    const where: Prisma.TeamMemberWhereInput = ref.startsWith('mbr_')
      ? { memberId: ref }
      : { OR: [{ id: ref }, { memberId: ref }] };
    const seats = await this.prisma.teamMember.findMany({
      where,
      select: { id: true, teamId: true, roleId: true, memberId: true },
    });
    const visibleTeamIds = [...new Set(seats.map((s) => s.teamId))];
    if (visibleTeamIds.length === 0) {
      throw new ForbiddenException({
        code: SEARCH_ERRORS.CALLER_FORBIDDEN,
        message: `调用方（${ref}）不属于任何团队，拒绝检索`,
      });
    }
    const roleIds = [
      ...new Set(
        seats
          .map((s) => s.roleId)
          .filter((v): v is string => typeof v === 'string' && v.length > 0),
      ),
    ];
    return {
      workspaceId: ws,
      visibleTeamIds,
      roleIds,
      isAdmin: false,
    };
  }

  /** 核心检索入口（scope 已解析，权限过滤在查询层强制执行）。 */
  async search(
    scope: SearchScope,
    input: SearchInput,
  ): Promise<SearchResponse> {
    const query = (input.query ?? '').trim();
    if (!query) {
      throw new BadRequestException({
        code: SEARCH_ERRORS.QUERY_REQUIRED,
        message: '检索 query 不能为空',
      });
    }
    if (query.length > MAX_QUERY_LENGTH) {
      throw new BadRequestException({
        code: SEARCH_ERRORS.QUERY_INVALID,
        message: `检索 query 过长（上限 ${MAX_QUERY_LENGTH} 字符）`,
      });
    }
    const types = this.normalizeTypes(input.types);
    const limit = this.normalizeLimit(input.limit);
    const requestedTags = (input.tags ?? [])
      .map((t) => String(t).trim().toLowerCase())
      .filter(Boolean);
    const tokens = tokenizeSearchQuery(query);
    const phrase = query.toLowerCase();

    let effectiveTeamIds = scope.visibleTeamIds ?? [];
    if (input.teamId) {
      const allowed = scope.isAdmin || effectiveTeamIds.includes(input.teamId);
      if (!allowed) {
        throw new ForbiddenException({
          code: SEARCH_ERRORS.TEAM_FORBIDDEN,
          message: `无权检索团队 ${input.teamId} 的知识`,
        });
      }
      effectiveTeamIds = scope.isAdmin ? [input.teamId] : [input.teamId];
    }
    const restrictTeam = Boolean(input.teamId);
    const candidateLimit = Math.max(
      limit * SEARCH_CANDIDATE_MULTIPLIER,
      SEARCH_MIN_CANDIDATE_POOL,
    );

    const normalizedRows = await this.fetchCandidates({
      scope,
      query,
      tokens,
      types,
      teamIds: effectiveTeamIds,
      restrictTeam,
      candidateLimit,
    });

    const now = Date.now();
    const scored: Array<{
      row: SearchDocRow;
      score: number;
      matched: string[];
    }> = [];
    for (const row of normalizedRows) {
      const tags = parseJsonColumn<unknown>(row.tags, []);
      const tagList = Array.isArray(tags)
        ? tags.filter((t): t is string => typeof t === 'string')
        : [];
      if (requestedTags.length > 0) {
        const lowerTags = tagList.map((t) => t.toLowerCase());
        const allMatched = requestedTags.every((t) => lowerTags.includes(t));
        if (!allMatched) continue;
      }
      const title = row.title ?? '';
      const body = row.body ?? '';
      const scoreBase =
        typeof row.score === 'number' &&
        Number.isFinite(row.score) &&
        row.score > 0
          ? row.score
          : lexicalScore(title, body, tokens, phrase);
      if (!(scoreBase > 0)) continue;
      const titleLower = title.toLowerCase();
      const bodyLower = body.toLowerCase();
      const matched: string[] = [];
      if (
        tokens.some((t) => bodyLower.includes(t)) ||
        tokens.some((t) => titleLower.includes(t))
      ) {
        matched.push('fulltext');
      }
      if (tokens.some((t) => titleLower.includes(t))) matched.push('title');
      if (
        tokens.some((t) => tagList.some((tag) => tag.toLowerCase().includes(t)))
      ) {
        matched.push('tag');
      }
      if (
        phrase.length >= 2 &&
        (titleLower.includes(phrase) || bodyLower.includes(phrase))
      ) {
        matched.push('phrase');
      }
      if (matched.length === 0) matched.push('fulltext');

      let boost = 1;
      const statusKey = (row.status ?? '').toLowerCase();
      if (statusKey && SEARCH_STATUS_BOOST[statusKey] !== undefined) {
        boost *= SEARCH_STATUS_BOOST[statusKey];
      }
      if (input.taskId && row.taskId === input.taskId) boost *= 1.1;
      const updatedMs =
        row.updatedAt instanceof Date
          ? row.updatedAt.getTime()
          : new Date(row.updatedAt as unknown as string).getTime();
      if (Number.isFinite(updatedMs)) {
        const ageDays = (now - updatedMs) / 86_400_000;
        if (ageDays >= 0 && ageDays < 30) boost *= 1.05;
      }
      scored.push({ row, score: scoreBase * boost, matched });
    }

    // 按 docType:docId 聚合（长文分块去重，保留最高分块），再排序截断。
    const grouped = new Map<
      string,
      { row: SearchDocRow; score: number; matched: string[] }
    >();
    for (const item of scored) {
      const key = `${item.row.docType}:${item.row.docId}`;
      const existing = grouped.get(key);
      if (!existing || item.score > existing.score) {
        grouped.set(key, item);
      }
    }
    const ranked = [...grouped.values()].sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const ta =
        a.row.updatedAt instanceof Date
          ? a.row.updatedAt.getTime()
          : new Date(a.row.updatedAt as unknown as string).getTime();
      const tb =
        b.row.updatedAt instanceof Date
          ? b.row.updatedAt.getTime()
          : new Date(b.row.updatedAt as unknown as string).getTime();
      if (tb !== ta) return tb - ta;
      return `${a.row.docType}:${a.row.docId}`.localeCompare(
        `${b.row.docType}:${b.row.docId}`,
      );
    });

    const results = ranked
      .slice(0, limit)
      .map((item) =>
        this.toResultItem(item.row, item.score, item.matched, tokens, phrase),
      );

    return {
      query,
      querySignals: tokens.slice(0, 10),
      lowConfidence: results.length === 0,
      results,
    };
  }

  private normalizeTypes(types?: string[]): SearchDocType[] | undefined {
    if (!types || types.length === 0) return undefined;
    const out: SearchDocType[] = [];
    for (const raw of types) {
      const value = String(raw).trim();
      if (!value) continue;
      if (!SEARCH_DOC_TYPE_SET.has(value)) {
        throw new BadRequestException({
          code: SEARCH_ERRORS.TYPE_INVALID,
          message: `非法检索类型：${value}（可选：${SEARCH_DOC_TYPES.join(' / ')}）`,
        });
      }
      if (!out.includes(value as SearchDocType)) {
        out.push(value as SearchDocType);
      }
    }
    return out.length ? out : undefined;
  }

  private normalizeLimit(limit?: number): number {
    if (limit === undefined || limit === null) return SEARCH_DEFAULT_LIMIT;
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > SEARCH_MAX_LIMIT) {
      throw new BadRequestException({
        code: SEARCH_ERRORS.LIMIT_INVALID,
        message: `limit 须为 1~${SEARCH_MAX_LIMIT} 的整数`,
      });
    }
    return n;
  }

  /** 权限过滤条件（Prisma 形态；与 SQL 路径同口径）。 */
  private buildVisibilityWhere(
    scope: SearchScope,
    teamIds: string[],
    restrictTeam: boolean,
  ): Prisma.SearchDocWhereInput[] {
    const conds: Prisma.SearchDocWhereInput[] = [{ visibility: 'workspace' }];
    if (scope.isAdmin && !restrictTeam) {
      conds.push({ visibility: { in: ['team', 'role'] } });
      return conds;
    }
    const teams = restrictTeam ? teamIds : teamIds;
    if (teams.length === 0) return conds;
    conds.push({ visibility: 'team', teamId: { in: teams } });
    if (scope.isAdmin) {
      conds.push({ visibility: 'role', teamId: { in: teams } });
    } else if ((scope.roleIds ?? []).length > 0) {
      conds.push({
        visibility: 'role',
        teamId: { in: teams },
        roleId: { in: scope.roleIds as string[] },
      });
    }
    return conds;
  }

  /** 权限过滤条件（raw SQL 形态；与 Prisma 路径同口径）。 */
  private buildVisibilitySql(
    scope: SearchScope,
    teamIds: string[],
    restrictTeam: boolean,
  ): Prisma.Sql {
    const parts: Prisma.Sql[] = [Prisma.sql`visibility = 'workspace'`];
    if (scope.isAdmin && !restrictTeam) {
      parts.push(Prisma.sql`visibility IN ('team', 'role')`);
      return Prisma.join(parts, ' OR ');
    }
    if (teamIds.length === 0) return Prisma.join(parts, ' OR ');
    parts.push(
      Prisma.sql`(visibility = 'team' AND team_id IN (${Prisma.join(teamIds)}))`,
    );
    if (scope.isAdmin) {
      parts.push(
        Prisma.sql`(visibility = 'role' AND team_id IN (${Prisma.join(teamIds)}))`,
      );
    } else if ((scope.roleIds ?? []).length > 0) {
      parts.push(
        Prisma.sql`(visibility = 'role' AND team_id IN (${Prisma.join(
          teamIds,
        )}) AND role_id IN (${Prisma.join(scope.roleIds as string[])}))`,
      );
    }
    return Prisma.join(parts, ' OR ');
  }

  private async fetchCandidates(args: {
    scope: SearchScope;
    query: string;
    tokens: string[];
    types?: SearchDocType[];
    teamIds: string[];
    restrictTeam: boolean;
    candidateLimit: number;
  }): Promise<SearchDocRow[]> {
    const {
      scope,
      query,
      tokens,
      types,
      teamIds,
      restrictTeam,
      candidateLimit,
    } = args;

    if (canUseMysqlFulltext()) {
      try {
        const visSql = this.buildVisibilitySql(scope, teamIds, restrictTeam);
        const typesFilter =
          types && types.length
            ? Prisma.sql`AND doc_type IN (${Prisma.join(types)})`
            : Prisma.empty;
        const rows = await this.prisma.$queryRaw<SearchDocRow[]>(Prisma.sql`
          SELECT id,
                 doc_type AS docType,
                 doc_id AS docId,
                 version_key AS versionKey,
                 chunk_no AS chunkNo,
                 title,
                 body,
                 tags,
                 metadata,
                 team_id AS teamId,
                 task_id AS taskId,
                 channel_id AS channelId,
                 visibility,
                 role_id AS roleId,
                 status,
                 updated_at AS updatedAt,
                 source_hash AS sourceHash,
                 MATCH(title, body) AGAINST (${query} IN NATURAL LANGUAGE MODE) AS score
          FROM search_docs
          WHERE workspace_id = ${scope.workspaceId}
            AND deleted_at IS NULL
            AND (${visSql})
            ${typesFilter}
            AND MATCH(title, body) AGAINST (${query} IN NATURAL LANGUAGE MODE)
          ORDER BY score DESC, updated_at DESC
          LIMIT ${candidateLimit}
        `);
        const normalized = (Array.isArray(rows) ? rows : []).map((row) =>
          this.normalizeRow(row),
        );
        if (normalized.length > 0) return normalized;
        // FULLTEXT 0 结果（短词/符号/分词未命中）→ 落 LIKE 兜底再试一次。
      } catch (err) {
        this.logger.warn(
          `search FULLTEXT query failed, fallback to LIKE: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    if (tokens.length === 0) return [];
    const visibility = this.buildVisibilityWhere(scope, teamIds, restrictTeam);
    const and: Prisma.SearchDocWhereInput[] = [
      { workspaceId: scope.workspaceId },
      { deletedAt: null },
      { OR: visibility },
    ];
    if (types && types.length) and.push({ docType: { in: types } });
    and.push({
      OR: tokens.flatMap((t) => [
        { title: { contains: t } },
        { body: { contains: t } },
      ]),
    });
    const rows = await this.prisma.searchDoc.findMany({
      where: { AND: and },
      orderBy: { updatedAt: 'desc' },
      take: Math.max(candidateLimit * 4, 200),
    });
    return (rows as unknown as SearchDocRow[]).map((row) =>
      this.normalizeRow(row),
    );
  }

  private normalizeRow(row: SearchDocRow): SearchDocRow {
    return {
      ...row,
      versionKey: row.versionKey ?? '',
      chunkNo: Number(row.chunkNo) || 0,
      tags: parseJsonColumn<unknown>(row.tags, []),
      metadata: parseJsonColumn<unknown>(row.metadata, {}),
      updatedAt:
        row.updatedAt instanceof Date
          ? row.updatedAt
          : new Date(String(row.updatedAt)),
      score:
        row.score === undefined || row.score === null
          ? undefined
          : Number(row.score),
    };
  }

  private toResultItem(
    row: SearchDocRow,
    score: number,
    matched: string[],
    tokens: string[],
    phrase: string,
  ): SearchResultItem {
    const version = /^v(\d+)$/.exec(row.versionKey ?? '');
    const versionNumber = version ? Number(version[1]) : undefined;
    const tags = parseJsonColumn<unknown>(row.tags, []);
    const tagList = Array.isArray(tags)
      ? tags.filter((t): t is string => typeof t === 'string')
      : [];
    const metadata = parseJsonColumn<unknown>(row.metadata, {});
    const meta: Record<string, unknown> = {
      ...(isPlainObject(metadata) ? metadata : {}),
      teamId: row.teamId ?? null,
      taskId: row.taskId ?? null,
      ...(row.channelId ? { channelId: row.channelId } : {}),
      tags: tagList,
      status: row.status ?? null,
    };
    return {
      ref: {
        type: row.docType as SearchDocType,
        id: row.docId,
        ...(versionNumber !== undefined ? { version: versionNumber } : {}),
      },
      title: row.title,
      snippet: this.buildSnippet(row.body ?? '', tokens, phrase),
      score: Math.round(score * 10000) / 10000,
      matched,
      meta,
      link: this.buildLink(row, versionNumber),
    };
  }

  private buildSnippet(body: string, tokens: string[], phrase: string): string {
    const raw = (body ?? '').trim();
    if (!raw) return '';
    const lower = raw.toLowerCase();
    let hit = -1;
    if (phrase.length >= 2) hit = lower.indexOf(phrase);
    if (hit < 0) {
      for (const token of tokens) {
        const idx = lower.indexOf(token);
        if (idx >= 0 && (hit < 0 || idx < hit)) hit = idx;
      }
    }
    const start = hit > 60 ? hit - 60 : 0;
    const end = Math.min(raw.length, start + 180);
    const slice = raw.slice(start, end).replace(/\s+/g, ' ').trim();
    const prefix = start > 0 ? '…' : '';
    const suffix = end < raw.length ? '…' : '';
    return `${prefix}${slice}${suffix}`;
  }

  private buildLink(row: SearchDocRow, version?: number): string {
    const type = row.docType;
    if (type === 'memory') return `/memories?highlight=${row.docId}`;
    if (type === 'message') {
      return row.teamId
        ? `/teams/${row.teamId}/session?message=${row.docId}`
        : `/chat?message=${row.docId}`;
    }
    if (type === 'artifact') {
      const v = version !== undefined ? `&version=${version}` : '';
      return row.taskId
        ? `/tasks/${row.taskId}?artifact=${row.docId}${v}`
        : `/artifacts?artifact=${row.docId}`;
    }
    if (type === 'issue') return `/issues?issue=${row.docId}`;
    if (type === 'task') return `/tasks/${row.docId}`;
    return `/search?q=${encodeURIComponent(row.title ?? '')}`;
  }
}
