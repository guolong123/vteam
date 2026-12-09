import { VTEAM_MCP_TOOL_NAMES } from '../common/constants/agent.constants';
import { PLATFORM_MCP_ALWAYS_ALLOW_TOOLS } from './platform-mcp.constants';
import {
  buildPlatformMcpTools,
  zodObjectToJsonSchema,
} from './platform-mcp.tools';
import { PlatformMcpService } from './platform-mcp.service';

/**
 * 命名 + 身份契约断言（opencode-native-permissions-and-fixes todo 1；契约与实证见
 * `CONTRACT-tool-naming-and-identity.md` 与
 * `.omo/evidence/opencode-native-permissions-and-fixes/task-1-identity-and-naming.json`）。
 *
 * 实证事实：`tools/call` 服务端收到的是**裸名**（`doclib`），模型侧呈现名才是
 * `vteam_doclib`；而策略矩阵（`VTEAM_MCP_TOOL_NAMES` / `ROLE_BOUNDARIES[*].toolAllows`）
 * 的键是 `vteam_<action>`。故 todo 3 的检查必须以 `vteam_${receivedName}` 查矩阵。
 * 断言分两半守住该契约：命名集合三处相等；身份字段表与实证一致（schema 漂移即失效）。
 */
describe('platform-mcp tool naming contract', () => {
  const service = {} as PlatformMcpService;
  const registered = buildPlatformMcpTools(service).map((t) => t.name);

  it('注册名 == 矩阵裸名 == VTEAM_MCP_TOOL_NAMES 去前缀（全裸名、一一对应）', () => {
    const matrixBare = VTEAM_MCP_TOOL_NAMES.map((n) =>
      n.replace(/^vteam_/, ''),
    );
    // 恒放行白名单（只读自省 tool_schema/my_groups + 平台自助 feedback_*）不参与
    // 授权矩阵（见 PLATFORM_MCP_ALWAYS_ALLOW_TOOLS 注释）⇒ 从对应关系中显式排除；
    // 其余注册工具必须与矩阵逐一对应。
    const alwaysAllow = PLATFORM_MCP_ALWAYS_ALLOW_TOOLS as readonly string[];
    const governed = registered.filter((name) => !alwaysAllow.includes(name));
    expect([...governed].sort()).toEqual([...matrixBare].sort());
    expect(registered.every((n) => !n.startsWith('vteam_'))).toBe(true);
    expect(
      governed.every((n) => VTEAM_MCP_TOOL_NAMES.includes(`vteam_${n}`)),
    ).toBe(true);
    expect(registered).toEqual(expect.arrayContaining([...alwaysAllow]));
    expect(new Set(VTEAM_MCP_TOOL_NAMES).size).toBe(
      VTEAM_MCP_TOOL_NAMES.length,
    );
  });

  it('矩阵键不是裸名（防止用裸名查矩阵导致全量 403）', () => {
    expect(VTEAM_MCP_TOOL_NAMES.some((n) => registered.includes(n))).toBe(
      false,
    );
  });

  it('身份字段表与 todo 1 实证一致（schema 漂移即失效）', () => {
    const REQUIRED = 'required';
    const OPTIONAL = 'optional';
    const ABSENT = 'absent';
    const expected: Record<string, Record<string, string>> = {
      chat_history: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      // 只列「我」所属的群：身份可选（不传按 worker 最近会话推断），无需任务/团队上下文
      my_groups: {
        selfInstanceId: OPTIONAL,
        teamId: ABSENT,
        taskId: ABSENT,
      },
      doclib: { selfInstanceId: OPTIONAL, teamId: ABSENT, taskId: REQUIRED },
      task_context: {
        selfInstanceId: OPTIONAL,
        teamId: ABSENT,
        taskId: REQUIRED,
      },
      group_post: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      read_file: { selfInstanceId: OPTIONAL, teamId: ABSENT, taskId: REQUIRED },
      notify_agent: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      submit_artifact: {
        selfInstanceId: OPTIONAL,
        teamId: ABSENT,
        taskId: REQUIRED,
      },
      issue_create: {
        selfInstanceId: OPTIONAL,
        teamId: ABSENT,
        taskId: REQUIRED,
      },
      issue_list: {
        selfInstanceId: OPTIONAL,
        teamId: ABSENT,
        taskId: REQUIRED,
      },
      issue_get: { selfInstanceId: OPTIONAL, teamId: ABSENT, taskId: REQUIRED },
      issue_update: {
        selfInstanceId: OPTIONAL,
        teamId: ABSENT,
        taskId: REQUIRED,
      },
      issue_transition: {
        selfInstanceId: OPTIONAL,
        teamId: ABSENT,
        taskId: REQUIRED,
      },
      task_transition: {
        selfInstanceId: OPTIONAL,
        teamId: ABSENT,
        taskId: REQUIRED,
      },
      question_confirm: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      memory_save: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      memory_update: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      memory_list: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      memory_archive: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      memory_merge: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      // task-4：team_view 改为任务/团队双作用域（至少一个，service 层校验）
      team_view: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      my_profile: {
        selfInstanceId: OPTIONAL,
        teamId: ABSENT,
        taskId: REQUIRED,
      },
      team_add_member: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      plan_complete: {
        selfInstanceId: OPTIONAL,
        teamId: ABSENT,
        taskId: REQUIRED,
      },
      plan_finalize: {
        selfInstanceId: OPTIONAL,
        teamId: ABSENT,
        taskId: REQUIRED,
      },
      plan_confirm: {
        selfInstanceId: OPTIONAL,
        teamId: ABSENT,
        taskId: REQUIRED,
      },
      todo: { selfInstanceId: OPTIONAL, teamId: ABSENT, taskId: REQUIRED },
      channel_send: {
        selfInstanceId: OPTIONAL,
        teamId: ABSENT,
        taskId: ABSENT,
      },
      wecom_reply: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: ABSENT,
      },
      task_create: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      skill_create: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      // 技能管理四件套：无双上下文身份字段（能力位 + 技能 id 即可，不冒充任务/团队归属）
      skill_list: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      skill_get: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      skill_update: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      skill_delete: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      git_repos_list: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      hook_register: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      hook_cancel: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      secret_command: {
        selfInstanceId: OPTIONAL,
        // is_0000000001 问题 1：归属改为团队维度，taskId 降级为可选归属标注。
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      // schema 自省：纯静态查询，不涉及身份/归属字段。
      tool_schema: {
        selfInstanceId: ABSENT,
        teamId: ABSENT,
        taskId: ABSENT,
      },
      // 平台自助（feedback_*）：白名单恒放行，不做归属解析；taskId/teamId 仅溯源
      // 软上下文（给了才校验存在性），身份 selfInstanceId/selfSessionId best-effort。
      feedback_report: {
        selfInstanceId: OPTIONAL,
        teamId: OPTIONAL,
        taskId: OPTIONAL,
      },
      feedback_list: {
        selfInstanceId: OPTIONAL,
        teamId: ABSENT,
        taskId: OPTIONAL,
      },
    };

    const observed: Record<string, Record<string, string>> = {};
    for (const tool of buildPlatformMcpTools(service)) {
      const { properties, required } = zodObjectToJsonSchema(tool.inputSchema);
      const requiredSet = new Set(required);
      observed[tool.name] = Object.fromEntries(
        ['selfInstanceId', 'teamId', 'taskId'].map((key) => [
          key,
          !(key in properties)
            ? ABSENT
            : requiredSet.has(key)
              ? REQUIRED
              : OPTIONAL,
        ]),
      );
    }

    expect(observed).toEqual(expected);
  });

  it('wecom_reply 接受 teamId 并兼容剥离旧 taskId', () => {
    const tool = buildPlatformMcpTools(service).find(
      (candidate) => candidate.name === 'wecom_reply',
    );
    expect(tool).toBeDefined();

    const parsedTeam = tool?.inputSchema.safeParse({
      teamId: 'tm_1',
      text: 'x',
    });
    expect(parsedTeam).toMatchObject({
      success: true,
      data: { teamId: 'tm_1' },
    });
    expect(parsedTeam).not.toMatchObject({ data: { taskId: 't_1' } });

    const parsedLegacy = tool?.inputSchema.safeParse({
      taskId: 't_1',
      text: 'legacy',
    });
    expect(parsedLegacy).toMatchObject({
      success: true,
      data: { text: 'legacy' },
    });
    expect(parsedLegacy).not.toMatchObject({ data: { taskId: 't_1' } });

    const parsedReplyTo = tool?.inputSchema.safeParse({
      teamId: 'tm_1',
      text: 'x',
      replyToUser: 'Alice',
    });
    expect(parsedReplyTo).toMatchObject({
      success: true,
      data: { replyToUser: 'Alice' },
    });
  });
  // ==================================================================
  // T8 验收②：`confirmByAgent` 对 `secret_input` 三道独立防线（落点 1/3：tool schema 层）
  // ==================================================================

  describe('T8：`confirmByAgent` 对 `secret_input` 的防线（tool schema 层）', () => {
    const confirmTool = buildPlatformMcpTools(service).find(
      (t) => t.name === 'question_confirm',
    );
    const parse = (args: unknown) => confirmTool?.inputSchema.safeParse(args);
    const base = {
      taskId: 't_0000000001',
      selfInstanceId: 'tmm_sender',
      requestId: 'que_platform_0000000001',
    };

    it("防线 1（zod 枚举）：`kind='secret_input'` 在入口即被拒（枚举只有 question/permission）", () => {
      const parsed = parse({ ...base, kind: 'secret_input', answers: [['x']] });
      expect(parsed?.success).toBe(false);
    });

    it('防线 1 边界：合法 kind 仍放行（证明上一条不是「schema 全拒」的假绿）', () => {
      expect(
        parse({ ...base, kind: 'question', answers: [['x']] })?.success,
      ).toBe(true);
      expect(
        parse({ ...base, kind: 'permission', response: 'once' })?.success,
      ).toBe(true);
    });

    it('防线 3（payload 无 `secrets` 字段）：schema 不接受 `secrets`，确认路径无法夹带值', () => {
      const parsed = parse({
        ...base,
        kind: 'question',
        answers: [['x']],
        secrets: { TOKEN: 'leaked' },
      });
      // zod 默认剥离未知键 ⇒ 解析仍成功但 `secrets` 不得出现在结果里
      expect(parsed?.success).toBe(true);
      expect(parsed?.success && 'secrets' in (parsed.data as object)).toBe(
        false,
      );
    });
  });
});
