import {
  applySearchDocs,
  buildArtifactSearchDocs,
  buildIssueSearchDocs,
  buildMemorySearchDocs,
  buildMessageSearchDocs,
  buildTaskSearchDocs,
  chunkSearchText,
  extractMessageText,
  searchDocRowId,
} from './search-indexer';

describe('search indexer（检索投影构建）', () => {
  it('searchDocRowId：同一对象同版本同块恒同 id，不同块/版本变化', () => {
    const a = searchDocRowId({
      workspaceId: 'ws_1',
      docType: 'artifact',
      docId: 'art_1',
      versionKey: 'v1',
      chunkNo: 0,
    });
    const b = searchDocRowId({
      workspaceId: 'ws_1',
      docType: 'artifact',
      docId: 'art_1',
      versionKey: 'v1',
      chunkNo: 0,
    });
    const c = searchDocRowId({
      workspaceId: 'ws_1',
      docType: 'artifact',
      docId: 'art_1',
      versionKey: 'v2',
      chunkNo: 0,
    });
    expect(a).toMatch(/^sd_[0-9a-f]{32}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('chunkSearchText：短文本单块；长文本重叠切块且不超过块数上限', () => {
    expect(chunkSearchText('')).toEqual(['']);
    expect(chunkSearchText('hello')).toEqual(['hello']);
    const long = 'a'.repeat(9500);
    const chunks = chunkSearchText(long, 4000, 200);
    expect(chunks).toHaveLength(3);
    expect(chunks[0]).toHaveLength(4000);
    expect(chunks[1].slice(0, 200)).toBe('a'.repeat(200));
  });

  it('extractMessageText：优先 bodyText，其次 content.text / parts，忽略工具型对象', () => {
    expect(extractMessageText({ text: 'a' }, ' body ')).toBe('body');
    expect(extractMessageText({ text: 'hello' })).toBe('hello');
    expect(
      extractMessageText({ parts: [{ text: 'p1' }, { type: 'tool' }, 'p2'] }),
    ).toBe('p1\np2');
    expect(extractMessageText({ files: ['x'] })).toBe('');
  });

  it('memory 构建：global→workspace，role→role+roleId，team→team；软删/已合并不产出', () => {
    const base = {
      workspaceId: 'ws_default',
      id: 'me_1',
      content: 'HPA 扩容不生效时先检查 metrics-server',
      description: 'HPA 排查',
      tags: ['k8s', 'HPA'],
    };
    const globalDoc = buildMemorySearchDocs({
      ...base,
      level: 'global',
      contentHash: 'x',
    } as never)[0];
    expect(globalDoc.visibility).toBe('workspace');
    expect(globalDoc.roleId).toBeNull();
    expect(globalDoc.tags).toEqual(['k8s', 'HPA']);
    expect(globalDoc.body).toContain('metrics-server');

    const roleDoc = buildMemorySearchDocs({
      ...base,
      level: 'role',
      teamId: 'tm_1',
      roleId: 'ar_dev',
    } as never)[0];
    expect(roleDoc.visibility).toBe('role');
    expect(roleDoc.roleId).toBe('ar_dev');
    expect(roleDoc.teamId).toBe('tm_1');

    const teamDoc = buildMemorySearchDocs({
      ...base,
      level: 'team',
      teamId: 'tm_1',
    } as never)[0];
    expect(teamDoc.visibility).toBe('team');

    expect(
      buildMemorySearchDocs({
        ...base,
        level: 'team',
        teamId: 'tm_1',
        deletedAt: new Date(),
      } as never),
    ).toEqual([]);
    expect(
      buildMemorySearchDocs({
        ...base,
        level: 'team',
        teamId: 'tm_1',
        mergedIntoId: 'me_2',
      } as never),
    ).toEqual([]);
  });

  it('issue / task 构建：携带 teamId/taskId/status 与原文正文', () => {
    const issueDoc = buildIssueSearchDocs(
      {
        workspaceId: 'ws_1',
        id: 'is_1',
        taskId: 't_1',
        title: 'HPA 副本数不生效',
        description: '扩容后副本数不变',
        status: 'resolved',
        priority: 'high',
        tags: ['k8s'],
        rejectReason: null,
      },
      'tm_1',
    )[0];
    expect(issueDoc).toMatchObject({
      docType: 'issue',
      docId: 'is_1',
      teamId: 'tm_1',
      taskId: 't_1',
      visibility: 'team',
      status: 'resolved',
    });
    expect(issueDoc.body).toContain('扩容后副本数不变');
    expect(issueDoc.tags).toEqual(['k8s']);

    const taskDoc = buildTaskSearchDocs({
      workspaceId: 'ws_1',
      id: 't_1',
      title: '排查 HPA',
      description: '检查 metrics-server',
      status: 'in_progress',
      teamId: 'tm_1',
      backgroundDocs: [{ name: 'notes.md' }],
    })[0];
    expect(taskDoc).toMatchObject({
      docType: 'task',
      docId: 't_1',
      teamId: 'tm_1',
      taskId: 't_1',
    });
    expect(taskDoc.body).toContain('检查 metrics-server');
    expect(taskDoc.body).toContain('notes.md');
  });

  it('artifact 构建：text 正文分块、版本键 v2、accepted 状态；无 teamId 不建投影', () => {
    const artifact = {
      workspaceId: 'ws_1',
      id: 'art_1',
      taskId: 't_1',
      type: 'text',
      title: 'HPA 排查记录',
      category: '设计',
      currentVersion: 2,
    };
    const docs = buildArtifactSearchDocs(
      artifact,
      {
        version: 2,
        contentRef: '内容'.repeat(3000),
        changeNote: '补充步骤',
        acceptedFlag: true,
      },
      'tm_1',
    );
    expect(docs.length).toBeGreaterThan(1);
    expect(docs[0]).toMatchObject({
      docType: 'artifact',
      docId: 'art_1',
      versionKey: 'v2',
      chunkNo: 0,
      teamId: 'tm_1',
      taskId: 't_1',
      status: 'accepted',
    });
    expect(docs[0].tags).toEqual(['text', '设计']);
    expect(docs[0].sourceHash).toMatch(/^[0-9a-f]{64}$/);
    expect(docs.map((d) => d.chunkNo)).toEqual(docs.map((_, i) => i));
    expect(buildArtifactSearchDocs(artifact, null, null)).toEqual([]);
  });

  it('message 构建：群聊按频道团队；private / system / 空正文 / 无团队不产出', () => {
    const msg = {
      workspaceId: 'ws_1',
      id: 'm_1',
      channelId: 'c_1',
      taskId: 't_1',
      senderType: 'user',
      content: { text: 'HPA 不生效，先看 metrics-server' },
      bodyText: null,
      status: 'sent',
    };
    const docs = buildMessageSearchDocs(msg, {
      type: 'team_group',
      teamId: 'tm_1',
    });
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      docType: 'message',
      docId: 'm_1',
      teamId: 'tm_1',
      channelId: 'c_1',
      taskId: 't_1',
      visibility: 'team',
    });
    expect(docs[0].title).toContain('HPA');
    expect(
      buildMessageSearchDocs(msg, { type: 'private', teamId: 'tm_1' }),
    ).toEqual([]);
    expect(
      buildMessageSearchDocs(
        { ...msg, senderType: 'system' },
        { type: 'team_group', teamId: 'tm_1' },
      ),
    ).toEqual([]);
    expect(
      buildMessageSearchDocs(
        { ...msg, content: { text: '' } },
        { type: 'team_group', teamId: 'tm_1' },
      ),
    ).toEqual([]);
    expect(
      buildMessageSearchDocs(
        { ...msg, taskId: null },
        { type: 'team_group', teamId: null },
        'tm_2',
      ),
    ).toMatchObject([{ teamId: 'tm_2' }]);
  });

  it('applySearchDocs：确定性 id 幂等 upsert，新集合外的旧行软删', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const fakePrisma = {
      searchDoc: {
        findMany: async ({ where }: any) =>
          [...rows.values()].filter(
            (r) =>
              r.workspaceId === where.workspaceId &&
              r.docType === where.docType &&
              r.docId === where.docId,
          ),
        create: async ({ data }: any) => {
          rows.set(data.id, { ...data });
          return data;
        },
        updateMany: async ({ where, data }: any) => {
          let count = 0;
          for (const [id, row] of rows) {
            if (where.id?.in && !where.id.in.includes(id)) continue;
            if (typeof where.id === 'string' && id !== where.id) continue;
            if (where.workspaceId && row.workspaceId !== where.workspaceId)
              continue;
            if ('deletedAt' in where && row.deletedAt !== where.deletedAt)
              continue;
            rows.set(id, { ...row, ...data });
            count += 1;
          }
          return { count };
        },
      },
    } as never;
    const doc = buildMemorySearchDocs({
      workspaceId: 'ws_1',
      id: 'me_1',
      level: 'team',
      teamId: 'tm_1',
      content: '内容一',
      description: '标题',
    } as never);
    await applySearchDocs(fakePrisma, 'ws_1', 'memory', 'me_1', doc);
    await applySearchDocs(fakePrisma, 'ws_1', 'memory', 'me_1', doc);
    expect(rows.size).toBe(1);
    const row = [...rows.values()][0];
    expect(row.deletedAt).toBeNull();

    // 新投影集合为空 → 旧投影软删
    await applySearchDocs(fakePrisma, 'ws_1', 'memory', 'me_1', []);
    expect([...rows.values()][0].deletedAt).toBeInstanceOf(Date);

    // 恢复：同一 id 行清空 deletedAt
    await applySearchDocs(fakePrisma, 'ws_1', 'memory', 'me_1', doc);
    expect(rows.size).toBe(1);
    expect([...rows.values()][0].deletedAt).toBeNull();
  });
});
