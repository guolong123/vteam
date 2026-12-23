import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { ARTIFACT_CATEGORIES } from '../artifacts/artifacts.constants';
import { TASK_TRANSITIONS } from '../common/constants/task.constants';
import { ISSUE_TRANSITIONS } from '../issues/issues.constants';
import {
  layerBudgetTable,
  NOTIFY_STAGE,
  NOTIFY_TYPE,
  SECRET_COMMAND_SERVER_MAX_BUDGET_MS,
  SECRET_COMMAND_TOTAL_BUDGET_MS,
  secretCommandLayerTag,
} from './platform-mcp.constants';
import type { PlatformMcpService } from './platform-mcp.service';

/**
 * 平台 MCP 工具定义（阶段 1，手写 JSON-RPC 分发用，不依赖 SDK）。
 *
 * 每个工具 = zod inputSchema（tools/list 派生成 JSON Schema；tools/call 用
 * safeParse 校验 arguments）+ handler（workerId 由 controller 从 `x-worker-id`
 * header 解析后经 ctx 传入，归属校验在 service.assertWorkerTask 内）。
 *
 * 工具集与设计文档 §5 对齐：chat_history / doclib / task_context / group_post / read_file
 * + FR-13 notify_agent（agent 互 @ 触发）+ submit_artifact（agent 直接提交产出物）。
 */

/** 工具 handler 上下文：workerId 透传（归属校验在 service 内做）。 */
export interface PlatformMcpToolContext {
  workerId: string;
  /**
   * 双空上下文回填的解析结果（controller 注入，与 service 的 PlatformMcpContext
   * 同字段同义）：fromFallback=true 表示 taskId/teamId 是按 worker 最近会话**推断**的，
   * 工具可据此在失败时给出「请显式传参」的精确指引而非误导性的「目标未绑定」报错。
   */
  resolvedContext?: {
    taskId?: string;
    teamId?: string;
    fromFallback: boolean;
  };
}

/**
 * team-free-chat（todo-4）：任务/团队双上下文字段语义（5 个 team-free 工具共用）。
 * taskId 与 teamId 均可省略：双空时服务端按 `x-worker-id` 取该 worker 最近一次会话
 * 回填（与 `channel_send` 同源；taskId 优先，无 taskId 时用 teamId 定位团队会话；
 * 显式传参时两个维度之间无回退，mismatch → 403）；回填不到可解析身份 → 403
 * `PLATFORM_MCP_TOOL_NOT_PERMITTED`（fail-closed）。
 * 已知启发式局限：同一 worker 并发多会话时最近会话回填可能误归属（与 `channel_send`
 * 既有取舍一致）；显式传参恒优先。
 * delivery-family 工具（doclib、task_context、submit_artifact、issue 系列、
 * task_transition、my_profile 等）保持 taskId 必填，不用此语义
 * （question_confirm 为双作用域：taskId/teamId 双可选，见其 schema；
 * team_view 同为双作用域：taskId/teamId 至少一个，见其 schema）。
 */
const OPTIONAL_TASK_ID_DESC =
  '任务 ID（可选；缺省时服务端按 worker 最近会话回填，taskId 优先，无 taskId 时用 teamId 定位团队会话；回填不到 → 403）';
const TEAM_ID_DESC =
  '团队 ID（可选；缺省时服务端按 worker 最近会话回填；与 taskId 同传时 taskId 优先；回填不到 → 403）';
/**
 * `selfSessionId`：会话身份（2026-11-17）。
 *
 * opencode 不向 MCP 透传会话 id（上游 #6279/#45997 未实现），请求头只承载 worker 级常量
 * ⇒ 会话级身份由调用方带入。传它能精确反查到「我是谁」，多会话 worker 上也不会歧义。
 */
/**
 * `selfInstanceId`：调用身份（2026-11-17 起可选）。
 *
 * 平台成员 id（mbr_）是唯一主体；仍兼容旧席位 id（tmm_）。与 `selfSessionId` 同传时
 * 两者必须指向同一成员 —— 不一致直接 403，避免"以模糊身份调用"。
 */
const SELF_INSTANCE_ID_DESC =
  '你的调用身份（可选；平台成员 id，mbr_ 前缀；兼容旧席位 id，tmm_ 前缀）。' +
  'opencode 引擎会在 MCP 请求里自动携带本轮会话，平台据此覆盖本参数（填错也会被纠正）；' +
  'dsh 引擎不携带，此时与 selfSessionId 同传必须指向同一成员，都不传则按你在本 worker 的会话推断' +
  '（该 worker 上有多个会话时会报错，请显式传）。';
const SELF_SESSION_ID_DESC =
  '你的会话 id（可选；支持平台会话主键 s_ 前缀或引擎会话 id ses_ 前缀）。' +
  'opencode 引擎会自动携带本轮会话，平台会把它填成正确值；dsh 引擎下传它可让平台精确反查你的成员身份' +
  '（多会话 worker 上也不会认错人）；' +
  '若该会话尚未绑定成员，同时传 selfInstanceId（平台成员 id，mbr_ 前缀）即可完成绑定。' +
  '与 selfInstanceId 同传时两者必须指向同一成员。';

/** 双上下文回填提示文案（历史 refine 已删除，双空不再 -32602，改为服务端会话回填）。 */
const REQUIRE_TASK_OR_TEAM_MSG =
  'taskId 与 teamId 均可省略（缺省时服务端按 worker 最近会话回填；回填不到 → 403）';

/**
 * 工具注册项。inputSchema 统一按 ZodTypeAny 消费（tools/list 运行时按
 * ZodObject 读取 shape），handler 参数为 unknown——具体入参类型由各工具
 * handler 内部收窄（zod.safeParse 已保证运行时合法）。
 */
export interface PlatformMcpTool {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  /**
   * handler 第三参 `signal`：MCP 客户端断开信号（controller 从 HTTP 连接 close
   * 派生，响应写完不触发）。仅阻塞式工具（secret_command）消费——凭它在客户端
   * 放弃等待后取消 pending 问题、阻止新的敏感命令执行；其余工具忽略。
   */
  handler: (
    ctx: PlatformMcpToolContext,
    args: unknown,
    signal?: AbortSignal,
  ) => Promise<unknown>;
}

const chatHistorySchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  teamMemberId: z
    .string()
    .optional()
    .describe(
      'DM 对端成员 id（tmm_ 前缀）：传即进 DM 模式，仅同团队且调用方为该私聊端点时可读（带审计），否则 403',
    ),
  selfInstanceId: z
    .string()
    .optional()
    .describe(
      '调用方成员 id（tmm_ 前缀）：DM 模式必填（实例级归属绑定，缺失/冒充 403）；群聊模式可选（传即按实例精确绑定）',
    ),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  sinceId: z
    .string()
    .optional()
    .describe(
      '游标：仅返回 id 大于该值的消息（正序续拉；不传游标默认取最近分页）。注意：sinceId 只能向更新方向取数，无法回溯更旧消息',
    ),
  beforeId: z
    .string()
    .optional()
    .describe(
      '游标：仅返回 id 小于该值的消息（倒序翻页；与 sinceId 同传时 beforeId 决定倒序）。回溯更旧消息（含被 64KB 上限裁掉的部分）：传上一页响应的 nextBeforeId',
    ),
  limit: z
    .number()
    .int()
    .positive()
    .max(100)
    .optional()
    .describe('返回条数上限（默认 20，最大 100）'),
});

type ChatHistoryArgs = z.infer<typeof chatHistorySchema>;

const doclibSchema = z.object({
  selfInstanceId: z.string().optional().describe(SELF_INSTANCE_ID_DESC),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  taskId: z.string().describe('任务 ID'),
  artifactId: z
    .string()
    .optional()
    .describe('产出物 ID（缺省返回该任务产出物清单）'),
  version: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('版本号（缺省取 currentVersion）'),
});

type DoclibArgs = z.infer<typeof doclibSchema>;

const taskContextSchema = z.object({
  selfInstanceId: z.string().optional().describe(SELF_INSTANCE_ID_DESC),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  taskId: z.string().describe('任务 ID'),
});

type TaskContextArgs = z.infer<typeof taskContextSchema>;

const groupPostSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  content: z.string().describe('要发布到群聊的内容'),
  fileRef: z
    .string()
    .optional()
    .describe('产出物文件引用（与产出物声明 fileRef 一致时挂附件）'),
  completion: z
    .object({
      targetInstanceId: z
        .string()
        .describe('完工回执目标（必须是本团队主 Agent 的 tmm_ 席位 id）'),
      type: z
        .literal('answer')
        .optional()
        .describe('回执类型（固定 answer；公开结论不再额外调用 notify_agent）'),
      stage: z
        .enum(['process', 'end'])
        .optional()
        .describe('完工阶段（缺省 process；end 表示本次派发完工）'),
    })
    .optional()
    .describe(
      '可选：发布群消息的同一条消息上登记主 Agent 回执并执行 ACK/drain，避免再调用 notify_agent 产生第二条群消息',
    ),
});

type GroupPostArgs = z.infer<typeof groupPostSchema>;

const readFileSchema = z.object({
  selfInstanceId: z.string().optional().describe(SELF_INSTANCE_ID_DESC),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  taskId: z.string().describe('任务 ID'),
  fileRef: z
    .string()
    .describe('文件路径/引用（如 /tmp/opencode/x.txt 或产出物 fileRef）'),
  maxBytes: z
    .number()
    .int()
    .positive()
    .max(1024 * 1024)
    .optional()
    .describe('最大读取字节数（默认 256KB，上限 1MB）'),
});

type ReadFileArgs = z.infer<typeof readFileSchema>;

const notifyAgentSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  targetInstanceId: z
    .string()
    .describe(
      '目标成员 id（tmm_ 前缀，见 task_context agentMembers / 团队提示，@ 定向触发目标）。路由规则：主 Agent 可通知任何人，任何人可通知主 Agent；非主成员之间互通知（含通知自己）会被 403 拒绝，请先通知主 Agent 由其中转',
    ),
  content: z.string().describe('要发送给目标实例的消息内容'),
  issueId: z
    .string()
    .optional()
    .describe(
      '派活归属 issue id（is_ 前缀，可选；缺省不硬拦，返回 issueBound:false 提醒；传则 issueBound:true 并透传执行链路）',
    ),
  type: z
    .enum(Object.values(NOTIFY_TYPE) as [string, ...string[]])
    .optional()
    .describe(
      '消息类型（缺省 answer）：answer=执行答复/进度；question=子 Agent 反向提问；help=子 Agent 求助。answer+stage=process 仅持久化不唤醒；answer+stage=end 清回执并检查 fan-out drain；question/help 立即唤醒主 Agent（不计入 fan-out 计数）。子 Agent 回执（answer、目标为主 Agent，任意 stage/kind）永不在主 Agent 上开执行 turn（本次调用 suppressed，返回 triggered:false+reason=join-pending，消息已落库广播、回执照记，主 Agent 只在 fan-out 收敛 drain 时被唤醒）；question/help 照常触发执行并立即打断唤醒',
    ),
  stage: z
    .enum(Object.values(NOTIFY_STAGE) as [string, ...string[]])
    .optional()
    .describe(
      '执行阶段（缺省 process）：process=执行进行中（仅持久化，不唤醒，计数不变）；end=已完工（answer 类时 ACK 回执并触发 fan-out drain 检查；question/help 类同 process）。子 Agent 发往主 Agent 的 answer（任意 stage）均被 join 抑制：不触发主 Agent 执行，返回 triggered:false+reason=join-pending，主 Agent 的 turn 只来自 drain 唤醒',
    ),
  kind: z
    .enum(['execution', 'review', 'nudge', 'wake'])
    .optional()
    .describe(
      '执行分类（缺省 execution；review/nudge/wake 为内部派发豁免节流预算；内部唤醒传 wake 且永不记账）',
    ),
  force: z
    .preprocess((v) => v === true || v === 'true', z.boolean())
    .optional()
    .describe(
      '强行绕过 issue 锁的**布尔开关**（只认 true，字符串 "true" 亦可）：**必须同时给顶层 forceReason 且其非空**才真正生效，否则门禁照拦不误。⚠️ 不要写成 force:{reason:"..."}——本参数的 JSON Schema 渲染成 {"type":"object"} 只是 zod preprocess 的副作用，平台实际只认布尔；传对象会被静默归一为 false（不报错、也不绕过），你会以为强制已生效而实际被门禁拦下。',
    ),
  forceReason: z
    .string()
    .optional()
    .describe(
      'force 绕过的**原因**（**顶层独立参数**，不要嵌套进 force 里）：与 force=true 同时给出且非空才生效（缺省/空串 = force 无效，门禁照拦）；落回执行 forceReason 列。',
    ),
  supersede: z
    .boolean()
    .optional()
    .describe(
      '本次派发是「对我此前发给同一目标的在途派发的更正」：为 true 时不被内容去重（dedup）吞掉，新消息正文引用原派发 messageId（返回 origMessageId + superseded:true）并以本条为准。与 force 完全不同：force 是「审计留痕地强行绕过门禁」（须给 forceReason），supersede 是「更正我自己上一条派发」的语义——**不绕过任何门禁**（路由 403 / 节流 / issue 锁照拦），也不需要 forceReason；没有可替换的在途派发时 supersede 退化为普通派发（去重照旧生效）。两者互补：supersede 破去重、force 破门禁——更正若还被 issue 锁拦（reason=duplicate），需同时给 force=true + forceReason 走审计豁免。',
    ),
  receiptTimeoutMin: z
    .number()
    .optional()
    .describe(
      '回执超时分钟数（缺省 30，2026-09-16 由 10 上调：10min 内 agent 常仍在正常干活，催办属噪音，30min 未回执才更可能是真的遗漏；范围 1-1440，非法输入服务端回落缺省；仅 execution 派发记账并排平台自动催办 timer，review/nudge/wake 永不记账）',
    ),
});

type NotifyAgentArgs = z.infer<typeof notifyAgentSchema>;

const submitArtifactSchema = z.object({
  taskId: z.string().describe('任务 ID'),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  type: z
    .enum(['text', 'doc', 'file'])
    .describe(
      '产出物类型：text 直接提交内容；doc/file 提交工作目录文件（fileRef）',
    ),
  title: z.string().describe('产出物标题'),
  content: z.string().optional().describe('产出物内容（type=text 必填）'),
  fileRef: z
    .string()
    .optional()
    .describe('文件路径/引用（type=doc/file 必填，自动拉取并归档）'),
  category: z
    .enum(ARTIFACT_CATEGORIES)
    .optional()
    .describe(
      '分类标签（可选）：需求/设计/实现/测试用例/测试报告/运维/计划/其他其一；不传为未分类',
    ),
});

type SubmitArtifactArgs = z.infer<typeof submitArtifactSchema>;

const issueCreateSchema = z.object({
  taskId: z.string().describe('任务 ID'),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  title: z.string().describe('issue 标题'),
  description: z.string().optional().describe('issue 描述（可选）'),
  tags: z
    .array(z.string())
    .optional()
    .describe('issue 标签（标识类型，如 需求/缺陷/优化）'),
  assigneeInstanceId: z
    .string()
    .optional()
    .describe('指派成员 id（tmm_ 前缀，须为任务归属团队成员；不传则不指派）'),
});

type IssueCreateArgs = z.infer<typeof issueCreateSchema>;

const issueListSchema = z.object({
  taskId: z.string().describe('任务 ID'),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  status: z
    .enum(['open', 'in_progress', 'resolved', 'closed'])
    .optional()
    .describe('状态筛选（缺省返回全部未删除 issue）'),
});

type IssueListArgs = z.infer<typeof issueListSchema>;

const issueGetSchema = z.object({
  taskId: z.string().describe('任务 ID'),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  issueId: z.string().describe('issue ID'),
});

type IssueGetArgs = z.infer<typeof issueGetSchema>;

const issueUpdateSchema = z.object({
  taskId: z.string().describe('任务 ID'),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  issueId: z.string().describe('issue ID'),
  title: z.string().optional().describe('issue 标题'),
  description: z.string().optional().describe('issue 描述'),
  tags: z.array(z.string()).optional().describe('issue 标签'),
});

type IssueUpdateArgs = z.infer<typeof issueUpdateSchema>;

const issueTransitionSchema = z.object({
  taskId: z.string().describe('任务 ID'),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  issueId: z.string().describe('issue ID'),
  action: z
    .enum(['start', 'resolve', 'close', 'reopen', 'reject'])
    .describe(
      '状态流转动作：start 开始处理 / resolve 处理完成 / close 验收关闭 / reopen 重开 / reject 拒绝处理',
    ),
  reason: z
    .string()
    .optional()
    .describe('拒绝处理原因（action=reject 时必填）'),
});

type IssueTransitionArgs = z.infer<typeof issueTransitionSchema>;

const taskTransitionSchema = z.object({
  taskId: z.string().describe('任务 ID'),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  action: z
    .enum(['start', 'mark-pending-review', 'reject', 'block', 'resume'])
    .describe(
      '状态流转动作：start 开始 / mark-pending-review 提交验收 / reject 驳回 / block 置阻塞（in_progress→blocked，reason 必填写明卡点）/ resume 恢复执行（blocked→in_progress）。accept 验收通过与 archive 归档仅人类用户可在管理界面操作，Agent 不可调用（调用将被拒绝）；任务就绪后请向用户报告等待人工验收',
    ),
  reason: z
    .string()
    .optional()
    .describe(
      '原因（action=reject 时写入任务事件 metadata；action=block 时必填：卡在哪里、缺什么、等谁）',
    ),
});

type TaskTransitionArgs = z.infer<typeof taskTransitionSchema>;

const questionConfirmSchema = z.object({
  // 双作用域确认：团队维度请求（如团队增员确认）的落库作用域键恒为
  // `team:<teamId>`（agent_questions.task_id 仍非空，落库口径不变），任务维度仍为
  // 任务 id。两个作用域经 resolveExecContext 解析（taskId 优先，无 taskId 时走团队
  // 维度；跨作用域无回退，mismatch → 403），故 taskId/teamId 均可选。
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  requestId: z
    .string()
    .describe('待确认请求 id（que_/per_ 前缀，来自托管确认消息）'),
  kind: z
    .enum(['question', 'permission'])
    .describe('请求类型：question=模型提问 / permission=工具权限确认'),
  answers: z
    .array(z.array(z.string()))
    .optional()
    .describe(
      'question 答复：label 数组（顺序对应问题）；answers=null 表示拒绝',
    ),
  response: z
    .enum(['once', 'always', 'reject'])
    .optional()
    .describe('permission 确认：once 允许一次 / always 总是允许 / reject 拒绝'),
});

type QuestionConfirmArgs = z.infer<typeof questionConfirmSchema>;

export const memorySaveSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  level: z
    .enum(['team', 'role', 'global'])
    .describe(
      '记忆级别：team=团队级（写入当前任务所属团队，跨任务共享，自动注入给本团队主 Agent）/ role=角色级（写入你当前所属岗位，仅本团队该岗位 agent 自动注入；未绑定岗位时不可写）/ global=全局（跨团队，自动注入给各团队主 Agent；仅主 Agent 可写）',
    ),
  content: z.string().min(1).max(20000).describe('记忆内容（1~20000 字符）'),
  description: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe(
      '记忆摘要（1~255 字符，模型携带，用于列表首屏/索引，按需拉正文）',
    ),
  tags: z
    .array(z.string())
    .max(20)
    .optional()
    .describe('记忆标签（≤20 个，memory_list 按标签过滤命中）'),
  autoInject: z
    .boolean()
    .optional()
    .describe(
      '是否让这条记忆每轮自动注入 prompt，省去你主动 list/search（默认 false = 仅可通过 vteam_memory(action:"list") 按需检索）。注入受众按 level 决定：team/global → 本团队主 Agent；role → 本团队该岗位全部 agent。仅对高价值、每轮都该记住的条目开 true——注入会占用 prompt 预算。',
    ),
});

type MemorySaveArgs = z.infer<typeof memorySaveSchema>;

export const memoryUpdateSchema = z
  .object({
    taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
    teamId: z.string().optional().describe(TEAM_ID_DESC),
    selfInstanceId: z
      .string()
      .optional()
      .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
    selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
    memoryId: z.string().describe('记忆条目 id（me_ 前缀）'),
    content: z
      .string()
      .min(1)
      .max(20000)
      .optional()
      .describe('记忆内容（1~20000 字符，更新后同步重算去重键）'),
    description: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe('记忆摘要（1~255 字符，不传则保留原摘要）'),
    tags: z
      .array(z.string())
      .max(20)
      .optional()
      .describe('记忆标签（≤20 个，全量替换）'),
    autoInject: z
      .boolean()
      .optional()
      .describe('是否参与每轮自动注入（不传则保留原设置）'),
    level: z
      .enum(['team', 'role', 'global'])
      .optional()
      .describe(
        '目标可见范围（scope 变更）：team=移到本团队级（teamId 取执行上下文团队）、role=移到本团队该岗位级（须同时传 roleId）、global=移到平台级（teamId/roleId 清空，仅主 Agent 可操作）；与当前 level 相同则视为无变更；不传则保持原范围',
      ),
    roleId: z
      .string()
      .optional()
      .describe(
        'level=role 时的目标岗位 id（ar_ 前缀），必须已存在；level 非 role 时忽略',
      ),
  })
  .refine(
    (d) =>
      d.content !== undefined ||
      d.description !== undefined ||
      d.tags !== undefined ||
      d.autoInject !== undefined ||
      d.level !== undefined,
    {
      message: '至少提供 content/description/tags/autoInject/level 之一',
      path: ['content'],
    },
  );

type MemoryUpdateArgs = z.infer<typeof memoryUpdateSchema>;

const memoryListSchema = z.object({
  selfInstanceId: z.string().optional().describe(SELF_INSTANCE_ID_DESC),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  query: z
    .string()
    .optional()
    .describe('关键词过滤（content/description 包含即命中，多词空格分隔 AND）'),
  level: z
    .enum(['team', 'role', 'global'])
    .optional()
    .describe(
      '级别过滤（缺省聚合当前可见的 team+role+global 三级；role 级只见你所属岗位的）',
    ),
  tags: z
    .array(z.string())
    .optional()
    .describe('标签过滤（记忆 tags 须包含全部给定标签）'),
  sourceInstanceId: z
    .string()
    .optional()
    .describe('来源成员过滤（tmm_ 前缀，只看某团队成员沉淀的记忆）'),
  sourceAgentId: z
    .string()
    .optional()
    .describe('来源 Agent 过滤（a_ 前缀，只看某 Agent 模板沉淀的全部记忆）'),
  sessionId: z
    .string()
    .optional()
    .describe('会话过滤（s_ 前缀，只看某次会话沉淀的记忆）'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe('返回条数上限（默认 20，最多 50，按创建时间倒序）'),
});

type MemoryListArgs = z.infer<typeof memoryListSchema>;

/** memory_archive 入参**只有** id 与身份：refCount / mergedIntoId / deletedAt 等服务端
 * 不变量字段一律不接受（防 Agent 污染指标与合并可追溯性）。 */
export const memoryArchiveSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  memoryId: z
    .string()
    .describe('记忆条目 id（me_ 前缀，vteam_memory(action:"list") 返回值）'),
});

type MemoryArchiveArgs = z.infer<typeof memoryArchiveSchema>;

/** memory_merge 入参同 archive：source/target 两个 id + 身份，服务端单事务执行不变量。 */
export const memoryMergeSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  sourceId: z
    .string()
    .describe('被合并（语义重复、将被归档）的一侧记忆 id（me_ 前缀）'),
  targetId: z
    .string()
    .describe('保留为主条目的记忆 id（me_ 前缀；内容更完整/更常被引用的一侧）'),
});

type MemoryMergeArgs = z.infer<typeof memoryMergeSchema>;

/**
 * team_view 入参（task-4 扩展）：任务/团队双作用域 + 可选外部用户关键字。
 *
 * - taskId 与 teamId **至少传一个**：任务内传 taskId（团队由任务归属推导）；
 *   团队直聊传 teamId；两者同传时 taskId 优先（团队取任务归属）。
 * - 双空时 controller 仍按「worker 最近会话」回填（全局双空语义）；回填不到 →
 *   上层 fail-closed，直接到 service 时由 service 抛 400 并提示该传哪个参数。
 * - externalUserName 只过滤返回的 externalUsers，不影响 members。
 */
export const teamViewSchema = z.object({
  selfInstanceId: z.string().optional().describe(SELF_INSTANCE_ID_DESC),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  externalUserName: z
    .string()
    .optional()
    .describe(
      '外部渠道用户姓名/展示名关键字（模糊过滤返回的 externalUsers；可选，不传返回最近活跃的全部外部用户）',
    ),
});

type TeamViewArgs = z.infer<typeof teamViewSchema>;

/**
 * `search`：统一检索平台已有知识（search 域 P0）。
 * 只读工具（PLATFORM_MCP_READONLY_TOOLS 恒放行），但 handler 内严格按调用方身份解析
 * 可见团队/岗位并在查询层过滤（fail-closed），不信任调用方传入范围。
 */
const searchSchema = z.object({
  query: z
    .string()
    .min(1)
    .max(4000)
    .describe('检索内容：问题、关键词、报错原文或群聊消息片段（必填）'),
  types: z
    .array(z.enum(['memory', 'message', 'artifact', 'issue', 'task']))
    .optional()
    .describe('限定检索类型；缺省检索全部可见类型'),
  teamId: z
    .string()
    .optional()
    .describe('限定团队（可选；须为调用方可见团队，越权 403）'),
  taskId: z
    .string()
    .optional()
    .describe(
      '任务上下文（可选；提供时按任务归属解析调用方团队，同任务结果加权；不是硬过滤）',
    ),
  tags: z
    .array(z.string())
    .optional()
    .describe('标签过滤（全部命中；大小写不敏感）'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .describe('返回条数上限（默认 8，最多 20；按文档聚合去重后截断）'),
  selfInstanceId: z.string().optional().describe(SELF_INSTANCE_ID_DESC),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
});

type SearchArgs = z.infer<typeof searchSchema>;

/**
 * my_groups：列出**我**（当前 Agent）所属的全部团队群聊。
 *
 * 用户实测缺口（2026-11-16）：agent 被问「你能看到几个群」时只能靠系统注入了几个，
 * 没有工具能主动枚举；它甚至回答「当前没有提供列出全部群聊的工具」。
 */
export const myGroupsSchema = z.object({
  selfInstanceId: z
    .string()
    .optional()
    .describe(
      '你自己的团队成员实例 id（tmm_ 前缀，可选）；不传时按 worker 最近会话推断',
    ),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
});

type MyGroupsArgs = z.infer<typeof myGroupsSchema>;

/**
 * platform-feedback：上报平台反馈（**平台自助白名单工具**，权限门恒放行）。
 *
 * 背景：此前 Agent 遇到平台工具报错/机制卡点/外部工具故障没有专用上报通道
 * （issue 任务绑定、memory 是经验沉淀、群聊消息无状态跟踪）。本工具与
 * feedback_list 提供结构化的「吐槽通道」：先 list 查重、再 report 上报；
 * 同 dedupeKey（category|target|归一化 title）活跃期命中返 duplicate 不新建。
 *
 * 身份语义（与 my_groups 同为白名单工具）：controller 不做归属解析，handler
 * 经 selfSessionId/selfInstanceId best-effort 自解析上报者——解析失败也允许
 * 上报（上报者字段可空），反馈通道自身不因身份问题 fail。
 */
export const feedbackReportSchema = z.object({
  category: z
    .enum([
      'platform_mechanism',
      'platform_tool',
      'external_tool',
      'model',
      'other',
    ])
    .describe(
      '反馈类别：platform_mechanism=平台机制（派发/回执/门禁/评审轮次/记忆注入等运行规则）/ platform_tool=平台工具（vteam MCP 工具/内置工具的行为、schema、报错）/ external_tool=外部工具（第三方 MCP server、CLI、外部服务）/ model=模型行为 / other=其他',
    ),
  target: z
    .string()
    .max(191)
    .optional()
    .describe(
      '具体对象：工具名/机制名（如 vteam_memory(action:"save") / review-round-gate / jenkins-cli）；可选但建议填，便于管理员定位与查重',
    ),
  severity: z
    .enum(['blocker', 'major', 'minor', 'suggestion'])
    .optional()
    .describe(
      '严重度（缺省 minor）：blocker=无法继续（任务被卡死）/ major=严重误导/大量绕路 / minor=不便但有 workaround / suggestion=改进建议',
    ),
  title: z
    .string()
    .min(1)
    .max(512)
    .describe(
      '一句话标题（含对象+问题现象，如「vteam_memory(action:"save") level=role 未绑岗位时报错信息看不懂」）',
    ),
  content: z
    .string()
    .min(1)
    .max(20000)
    .describe('正文：现象（发生了什么）+ 复现（做了什么）+ 期望（以为会怎样）'),
  evidence: z
    .string()
    .max(8000)
    .optional()
    .describe(
      '原始报错/返回值片段（≤8000 字符，**先脱敏**——禁止携带 token/密码/密钥）',
    ),
  taskId: z
    .string()
    .optional()
    .describe('关联任务 id（可选，仅溯源用，不要求任务归属校验）'),
  teamId: z
    .string()
    .optional()
    .describe('关联团队 id（可选，仅溯源用，不要求团队归属校验）'),
  selfInstanceId: z.string().optional().describe(SELF_INSTANCE_ID_DESC),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
});

type FeedbackReportArgs = z.infer<typeof feedbackReportSchema>;

/**
 * platform-feedback：检索平台反馈（上报前查重 + 查看处理进展；只读语义，
 * 但同属平台自助白名单）。
 */
export const feedbackListSchema = z.object({
  status: z
    .enum(['new', 'triaged', 'accepted', 'rejected', 'duplicate', 'fixed'])
    .optional()
    .describe(
      '状态过滤（new=新上报 / triaged=已查看 / accepted=已接受 / rejected=不处理 / duplicate=重复 / fixed=已修复）',
    ),
  category: z
    .enum([
      'platform_mechanism',
      'platform_tool',
      'external_tool',
      'model',
      'other',
    ])
    .optional()
    .describe('类别过滤'),
  severity: z
    .enum(['blocker', 'major', 'minor', 'suggestion'])
    .optional()
    .describe('严重度过滤'),
  target: z
    .string()
    .max(191)
    .optional()
    .describe('对象模糊匹配（target 包含即命中）'),
  query: z
    .string()
    .max(255)
    .optional()
    .describe('标题/正文模糊搜索（包含即命中）'),
  taskId: z
    .string()
    .optional()
    .describe('按关联任务过滤（只看某任务上报的反馈）'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe('返回条数上限（默认 20，最多 50，按创建时间倒序）'),
  selfInstanceId: z.string().optional().describe(SELF_INSTANCE_ID_DESC),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
});

type FeedbackListArgs = z.infer<typeof feedbackListSchema>;

/** my_profile：自身 Agent 配置视图（只读，prompt 仅返回摘要，不暴露完整提示词）。
 * team-free-chat todo-4：保持 task-bound（自身配置按任务实例快照查询），不加入可选 5 工具。 */
export const myProfileSchema = z.object({
  taskId: z.string().describe('任务 ID'),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
});

type MyProfileArgs = z.infer<typeof myProfileSchema>;

/**
 * team_add_member：申请将 Agent 加入团队（L2 自治确认门，vteam-team-collaboration
 * Todo 8）。**增员是团队级操作，与任务状态无关**：taskId/teamId 仅用于定位调用方身份
 * 与目标团队（agent 在任务会话内调用时通常传 taskId 或省略由 worker 最近会话回填），
 * 不构成执行路径分流；调用权限由角色工具权限决定。确认后统一经
 * teamsService.addMember 落库（团队级系统消息），无 task_event 审计。
 */
export const teamAddMemberSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  agentId: z.string().describe('要加入团队的 Agent id'),
  alias: z.string().optional().describe('别名（缺省由服务端按角色生成）'),
  workDir: z.string().optional().describe('工作目录（缺省由服务端按角色生成）'),
});

type TeamAddMemberArgs = z.infer<typeof teamAddMemberSchema>;

const channelSendSchema = z
  .object({
    // team-free-chat todo-4：channel_send 无 taskId 入参（任务上下文由服务端按 worker 会话
    // 自动解析），不在可选 5 工具之列，保持原样。
    //
    // 2026-11-17：补身份字段。原先只有 target/text，多会话 worker 上平台上判不出调用方
    // （agent 实测 403 且无处可传 → 无解）。selfSessionId 还能精确指定用哪个会话的通知渠道。
    selfInstanceId: z.string().optional().describe(SELF_INSTANCE_ID_DESC),
    selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
    target: z
      .string()
      .min(1)
      .describe('Channel id or name (e.g., nc_xxxx or my-webhook)'),
    msgtype: z
      .enum([
        'text',
        'markdown',
        'markdown_v2',
        'image',
        'news',
        'file',
        'voice',
        'template_card',
      ])
      .optional()
      .describe(
        '消息类型（默认 markdown）。markdown_v2 支持表格（markdown 不支持）；image/file/voice 需 media；news 需 articles；template_card 需 card。各类型长度/大小上限见企微 webhook 文档。',
      ),
    text: z
      .string()
      .max(4000)
      .optional()
      .describe(
        '正文（msgtype=text/markdown/markdown_v2 时必填；其他类型可留空，仅作返回预览/群聊镜像）',
      ),
    media: z
      .string()
      .optional()
      .describe(
        'image/file/voice 的文件引用：worker 工作区绝对路径（如 /tmp/opencode/report.docx）、已归档 fileRef/artifactId，或平台上传接口返回的 /uploads fileRef；服务端自动读取并发送/上传',
      ),
    filename: z
      .string()
      .optional()
      .describe('media 的文件名（缺省从路径推断；file/voice 上传时透传）'),
    articles: z
      .array(
        z.object({
          title: z.string().min(1).describe('图文标题（必填）'),
          description: z.string().optional().describe('摘要（可选）'),
          url: z.string().optional().describe('跳转链接（可选）'),
          picurl: z.string().optional().describe('封面图 URL（可选）'),
        }),
      )
      .optional()
      .describe('news 图文条目（1~8 条）'),
    card: z
      .any()
      .optional()
      .describe(
        'template_card 卡片 JSON（原样透传企微协议，如 {card_type:"text_notice", main_title:{title:"标题"}}）',
      ),
  })
  .refine(
    (data) => {
      const t = (data.msgtype ?? 'markdown') as string;
      if (t === 'text' || t === 'markdown' || t === 'markdown_v2') {
        return typeof data.text === 'string' && data.text.trim().length > 0;
      }
      if (t === 'image' || t === 'file' || t === 'voice') {
        return typeof data.media === 'string' && data.media.trim().length > 0;
      }
      if (t === 'news') {
        return Array.isArray(data.articles) && data.articles.length > 0;
      }
      if (t === 'template_card') {
        return data.card !== undefined && data.card !== null;
      }
      return true;
    },
    {
      message:
        'text 不能为空（msgtype=text/markdown/markdown_v2 时必填）；image/file/voice 需要 media；news 需要 articles；template_card 需要 card',
    },
  );

type ChannelSendArgs = z.infer<typeof channelSendSchema>;

const wecomReplySchema = z
  .object({
    teamId: z.string().optional().describe('团队 ID（缺省自动从会话解析）'),
    selfInstanceId: z
      .string()
      .optional()
      .describe('调用方成员 id（tmm_ 前缀，你的成员身份；缺省自动解析）'),
    selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
    msgtype: z
      .enum(['text', 'markdown', 'template_card', 'image', 'file', 'mpnews'])
      .optional()
      .describe(
        '消息类型：text/markdown 文本、template_card 卡片、image 图片、file 文件、mpnews 图文（默认 text）。card/mpnews 图片均为可选 HTTPS URL，无本地文件要求。',
      ),
    text: z
      .string()
      .max(4000)
      .optional()
      .describe(
        '回复正文，支持 markdown，≤4000字。msgtype=text/markdown 时必填，template_card/image/file/mpnews 时可选（作为附带文本镜像群聊）',
      ),
    atUser: z
      .boolean()
      .optional()
      .describe(
        '是否@发送者（默认 true，群聊时 @，私聊直回；仅 text/markdown 生效）',
      ),
    replyToUser: z
      .string()
      .optional()
      .describe(
        '指定回复对象（企微用户显示名或 userid，即入站正文 [WeCom:用户名|from …] 中的用户名）。多个用户短时间内先后发言时必传：用于精确定位要回复的那条企微消息（@ 该用户、回复到其所在会话、替换其占位流）。缺省取最近一条企微消息的发送者，多用户并发时可能@错人。',
      ),
    card: z
      .any()
      .optional()
      .describe(
        '模板卡片 JSON（msgtype=template_card 时必填）：{card_type, main_title, button_list, task_id 等}，card_type+main_title 必填，icon_url/pic_url/image_url 等图片字段均可选不传也能发，参考 @wecom/aibot-node-sdk TemplateCard',
      ),
    media: z
      .string()
      .optional()
      .describe(
        '文件引用（msgtype=image/file 时必填其一：与 mediaId 二选一）：worker 工作区绝对路径（如 /tmp/opencode/report.docx）或已归档 fileRef/artifactId，服务端自动拉取并上传为 mediaId；⚠️ /uploads/<name> 是控制面上传目录的命名空间（只认平台上传接口返回的 fileRef），并不映射 worker 目录，worker 上的文件请传 worker 内绝对路径；card/mpnews 的 picurl 为可选 HTTPS URL',
      ),
    mediaId: z
      .string()
      .optional()
      .describe(
        '已上传媒体 ID（msgtype=image/file 时与 media 二选一，传 mediaId 则直接发送不再上传）',
      ),
    filename: z
      .string()
      .optional()
      .describe(
        '文件名（msgtype=image/file 时可选，上传时透传，如 测试报告.docx；缺省从 media 推断）',
      ),
    articles: z
      .array(
        z.object({
          title: z.string().min(1).describe('图文标题（必填）'),
          description: z.string().optional().describe('图文描述/摘要（可选）'),
          url: z.string().optional().describe('跳转链接（可选，HTTPS URL）'),
          picurl: z
            .string()
            .optional()
            .describe(
              '封面图片 URL（可选，HTTPS URL，无则不展示封面，不做上传）',
            ),
        }),
      )
      .optional()
      .describe(
        '图文 articles（msgtype=mpnews 时必填其一：与 mpnews 二选一；picurl 可选，缺省也能发）',
      ),
    mpnews: z
      .object({
        articles: z
          .array(
            z.object({
              title: z.string().min(1),
              thumb_media_id: z.string().optional(),
              author: z.string().optional(),
              content_source_url: z.string().optional(),
              content: z.string().optional(),
              digest: z.string().optional(),
              description: z.string().optional(),
              url: z.string().optional(),
              picurl: z.string().optional(),
            }),
          )
          .optional(),
      })
      .or(
        z.array(
          z.object({
            title: z.string().min(1),
            description: z.string().optional(),
            url: z.string().optional(),
            picurl: z.string().optional(),
          }),
        ),
      )
      .optional()
      .describe(
        'mpnews 原始体（兼容旧调用：{articles:[{title,digest,url,picurl}]} 或直接 articles 数组）；picurl 均为可选',
      ),
  })
  .refine(
    (data) => {
      const t = (data.msgtype ?? 'text') as string;
      if (t === 'text' || t === 'markdown') {
        return typeof data.text === 'string' && data.text.trim().length > 0;
      }
      return true;
    },
    {
      message: 'text 不能为空（msgtype=text/markdown 时必填）',
      path: ['text'],
    },
  );

type WecomReplyArgs = z.infer<typeof wecomReplySchema>;

/**
 * team-free-chat todo-4：task_create（团队会话无任务时建任务）。
 * 团队由服务端按会话上下文解析（不接收入参，归属即团队，无项目维度）。
 */
const taskCreateSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  title: z.string().min(1).max(128).describe('任务标题（必填）'),
  description: z.string().optional().describe('任务描述（可选）'),
  priority: z
    .string()
    .optional()
    .describe('优先级（high/medium/low，缺省 medium）'),
  longRunning: z
    .boolean()
    .optional()
    .describe(
      '是否长期值班任务（缺省 false）。常驻进行中、没有终态的岗位（如值班群）才开 true：开启后调度侧不为它排进度巡检（不唤醒、不因「无进展」自动置阻塞、不发停滞公告），且 Agent 不得调用 mark-pending-review 把它推向验收。普通一次性任务务必留 false——true 是豁免看门狗，该任务真卡死时也不会被自动阻塞，需人工巡看。',
    ),
});

type TaskCreateArgs = z.infer<typeof taskCreateSchema>;

/**
 * skill_create（learning-mode P2）：沉淀新 SKILL.md（默认停用，人审后启用）。
 * 团队由双上下文解析（taskId 优先，无 taskId 时 teamId）；调用权限由角色工具权限决定，
 * 服务端不再按主实例身份判定。
 * content 为 SKILL.md 全文（含 frontmatter，service 先 parse 400 再调
 * SkillsService.create，file 适配由 service 合成）。
 */
const skillCreateSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  name: z.string().min(1).describe('技能名（小写字母数字，中划线分段）'),
  description: z.string().optional().describe('技能描述（可选）'),
  content: z.string().min(1).describe('SKILL.md 全文（含 YAML frontmatter）'),
});

type SkillCreateArgs = z.infer<typeof skillCreateSchema>;

/** skill_list/get/update/delete：技能全生命周期 MCP 操作（与人工管理共用 SkillsService）。 */
const skillListSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  name: z.string().optional().describe('按技能名模糊搜索（可选）'),
  page: z.number().int().min(1).optional().describe('页码，默认 1'),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('每页条数，默认 20'),
});
type SkillListArgs = z.infer<typeof skillListSchema>;

const skillGetSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  id: z.string().min(1).describe('技能 id（sk_ 前缀，可用 skill_list 获取）'),
});
type SkillGetArgs = z.infer<typeof skillGetSchema>;

const skillUpdateSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  id: z.string().min(1).describe('技能 id'),
  name: z
    .string()
    .min(1)
    .optional()
    .describe('新技能名（与全局唯一名冲突会 409）'),
  description: z.string().optional().describe('新描述'),
  content: z
    .string()
    .min(1)
    .optional()
    .describe('新 SKILL.md 全文（含 frontmatter，≤100KB）'),
});
type SkillUpdateArgs = z.infer<typeof skillUpdateSchema>;

const skillDeleteSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  id: z.string().min(1).describe('技能 id（物理删除，删除后不可恢复）'),
});
type SkillDeleteArgs = z.infer<typeof skillDeleteSchema>;

/**
 * 凭证查看（通用凭证管理）：action=list 列出元数据/摘要（不含明文）；
 * action=get 查看定义详情（默认脱敏），reveal=true 且通过 viewPolicy 查看权限校验时
 * 返回明文（默认团队主 Agent 可查看，写审计）。
 */
const credentialListSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  type: z
    .enum(['mcp', 'generic'])
    .optional()
    .describe('按凭证类型过滤：mcp=MCP 凭证，generic=普通凭证'),
  query: z.string().optional().describe('按凭证名称/描述模糊搜索'),
  page: z.number().int().min(1).optional().describe('页码，默认 1'),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('每页条数，默认 20'),
});
type CredentialListArgs = z.infer<typeof credentialListSchema>;

const credentialGetSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  id: z.string().optional().describe('凭证 id（mc_ 前缀；与 name 二选一）'),
  name: z.string().optional().describe('凭证名称（与 id 二选一）'),
  scope: z
    .enum(['personal', 'workspace', 'platform'])
    .optional()
    .describe('仅查看某个主体的值（缺省返回全部可见主体）'),
  reveal: z
    .boolean()
    .optional()
    .describe(
      '是否查看明文值：默认 false（仅脱敏指纹）；true 需通过凭证查看权限（默认团队主 Agent），并写审计日志',
    ),
});
type CredentialGetArgs = z.infer<typeof credentialGetSchema>;

const credentialActionSchema = z.discriminatedUnion('action', [
  credentialListSchema.extend({ action: z.literal('list') }),
  credentialGetSchema.extend({ action: z.literal('get') }),
]);
type CredentialActionArgs = z.infer<typeof credentialActionSchema>;

const credentialManageCreateSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  type: z
    .enum(['mcp', 'generic'])
    .describe(
      '凭证类型：mcp=MCP 凭证（可绑定 MCP server 模板变量），generic=普通凭证',
    ),
  name: z
    .string()
    .min(1)
    .max(64)
    .describe(
      '凭证名称（全局唯一，字母/数字开头，仅含字母、数字、连字符、下划线、点）',
    ),
  description: z.string().max(256).optional().describe('凭证说明（可选）'),
  attributes: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('扩展属性（JSON 对象，≤4KB；普通凭证常用 usage/tags 等）'),
  viewPolicy: z
    .enum(['main_agent', 'owner', 'admins', 'members'])
    .optional()
    .describe('查看权限（缺省 main_agent：团队主 Agent 可查看明文）'),
});
type CredentialManageCreateArgs = z.infer<typeof credentialManageCreateSchema>;

const credentialManageUpdateSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  id: z.string().min(1).describe('凭证 id（mc_ 前缀）'),
  name: z.string().min(1).max(64).optional().describe('新名称（全局唯一）'),
  description: z
    .string()
    .max(256)
    .nullable()
    .optional()
    .describe('新说明（null 清空）'),
  attributes: z
    .record(z.string(), z.unknown())
    .nullable()
    .optional()
    .describe('新扩展属性（JSON 对象，≤4KB；null 清空）'),
  viewPolicy: z
    .enum(['main_agent', 'owner', 'admins', 'members'])
    .optional()
    .describe('新查看权限'),
});
type CredentialManageUpdateArgs = z.infer<typeof credentialManageUpdateSchema>;

const credentialManageDeleteSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
  id: z.string().min(1).describe('要删除的凭证 id（mc_ 前缀）'),
});
type CredentialManageDeleteArgs = z.infer<typeof credentialManageDeleteSchema>;

const credentialManageSchema = z.discriminatedUnion('action', [
  credentialManageCreateSchema.extend({ action: z.literal('create') }),
  credentialManageUpdateSchema.extend({ action: z.literal('update') }),
  credentialManageDeleteSchema.extend({ action: z.literal('delete') }),
]);
type CredentialManageArgs = z.infer<typeof credentialManageSchema>;

/**
 * git_repos_list（T6 P6 读取补齐）：调用方被授权仓库只读清单。
 * task_create 式双上下文 + selfInstanceId（resolveExecContext 归属 + 冒充 403）；
 * 仅返回调用方模板 Agent 持有未吊销授权的行，脱敏（无凭证 key，repoUrl 敏感）。
 */
const gitReposListSchema = z.object({
  taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
  teamId: z.string().optional().describe(TEAM_ID_DESC),
  selfInstanceId: z
    .string()
    .optional()
    .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
  selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
});

type GitReposListArgs = z.infer<typeof gitReposListSchema>;

/**
 * hook_register（trigger-unification todo-12：agent 自助"稍后唤醒我"）。
 * ownerInstanceId 故意不在 schema 内——服务端取自 resolveExecContext 的
 * callerId（防冒充）；channelId 同理由服务端解析（任务/团队群聊频道）。
 * targetInstanceId 可选（缺省唤醒调用方自身）；time 需 dueAt/delayMs 二选一，
 * all_idle 禁止带（refine 在 zod 层保证，失败 → tools/call -32602）。
 */
const hookRegisterSchema = z
  .object({
    taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
    teamId: z.string().optional().describe(TEAM_ID_DESC),
    selfInstanceId: z
      .string()
      .optional()
      .describe(
        '调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入；服务端以此作为 hook 所有者）',
      ),
    selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
    kind: z
      .enum(['time', 'all_idle'])
      .describe(
        '唤醒类型：time=定时唤醒（需 dueAt/delayMs，可带 repeatIntervalMs 做每日/每周重复）/ all_idle=团队静默时唤醒（由全局 poll 评估）',
      ),
    wakeText: z
      .string()
      .min(1)
      .describe('唤醒词（下一轮被唤醒时带回的上下文，服务端截断 2000 字符）'),
    targetInstanceId: z
      .string()
      .optional()
      .describe('被唤醒成员 id（tmm_ 前缀，须在当前团队；缺省为调用方自身）'),
    dueAt: z
      .string()
      .optional()
      .describe('到期时刻（ISO 时间字符串，与 delayMs 二选一，仅 time 有效）'),
    delayMs: z
      .number()
      .positive()
      .optional()
      .describe('相对延迟毫秒（与 dueAt 二选一，仅 time 有效）'),
    repeatIntervalMs: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        '重复周期毫秒（仅 time 有效）：86400000=每天、604800000=每周、3600000=每小时；不传=一次性。首次仍需 dueAt/delayMs',
      ),
    repeatMaxFires: z
      .number()
      .int()
      .positive()
      .max(366)
      .optional()
      .describe(
        '重复唤醒次数上限（缺省不限，仍受 expiresInMs 约束；周期任务建议显式传）',
      ),
    expiresInMs: z
      .number()
      .positive()
      .optional()
      .describe(
        'hook 生命周期毫秒（一次性缺省 24h，周期缺省 30d；周期上限 90d，到期未触发则 expired）',
      ),
    graceMs: z
      .number()
      .positive()
      .optional()
      .describe('静默宽限毫秒（仅 all_idle 有效，缺省服务端 4min）'),
    dedupKey: z
      .string()
      .optional()
      .describe('幂等注册键（缺省服务端组装；重复注册幂等直返既有行）'),
  })
  .refine(
    (d) =>
      d.kind === 'all_idle' || d.dueAt !== undefined || d.delayMs !== undefined,
    {
      message: 'time hook 必须带 dueAt 或 delayMs（到期唤醒时刻）',
      path: ['dueAt'],
    },
  )
  .refine(
    (d) =>
      d.kind === 'time' || (d.dueAt === undefined && d.delayMs === undefined),
    {
      message: 'all_idle hook 不接受 dueAt/delayMs（静默由全局 poll 评估）',
      path: ['dueAt'],
    },
  )
  .refine((d) => d.dueAt === undefined || d.delayMs === undefined, {
    message: 'dueAt 与 delayMs 二选一，不可同传',
    path: ['delayMs'],
  })
  .refine(
    (d) =>
      d.kind === 'time' ||
      (d.repeatIntervalMs === undefined && d.repeatMaxFires === undefined),
    {
      message: '重复周期仅 time hook 有效（all_idle 由全局 poll 评估）',
      path: ['repeatIntervalMs'],
    },
  );

type HookRegisterArgs = z.infer<typeof hookRegisterSchema>;

/**
 * hook_cancel（trigger-unification todo-12：取消自己的 hook）。
 * hookId 与 dedupKey 至少传一个；服务端复核调用方为 hook 所有者或是执行
 * 团队主 Agent（否则 403），hook 归属团队必须等于执行团队（跨团队 403）。
 */
const hookCancelSchema = z
  .object({
    taskId: z.string().optional().describe(OPTIONAL_TASK_ID_DESC),
    teamId: z.string().optional().describe(TEAM_ID_DESC),
    selfInstanceId: z
      .string()
      .optional()
      .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
    selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
    hookId: z.string().optional().describe('hook id（hks_ 前缀）'),
    dedupKey: z.string().optional().describe('注册幂等键（与 hookId 二选一）'),
  })
  .refine((d) => !!d.hookId || !!d.dedupKey, {
    message: 'hookId 与 dedupKey 至少传一个',
    path: ['hookId'],
  });

type HookCancelArgs = z.infer<typeof hookCancelSchema>;

/**
 * secret_command（sensitive-command-tool todo 6）：阻塞式敏感命令执行。
 *
 * 契约要点：模型只提交**命令模板 + 变量元数据**，值由用户在 Web 弹窗填写并经
 * secret_input 旁路（不落库不回显）回到本处理器；`variables` 与模板占位符一一对应。
 * 结构约束在 zod（类型/必填/长度/timeoutSec 上限），语义约束在 service
 * （占位符↔声明一致、变量名唯一、cwd 相对安全），两侧都拒非法输入。
 *
 * 归属维度（is_0000000001 问题 1）：**teamId 为主、taskId 为可选归属标注**。
 * 此前 taskId 硬必填且服务端只认任务维度，导致团队直聊（无任务）下三种传法
 * （传 taskId / 只传 teamId / taskId 空串）全部 400，凭据类运维被迫挂业务任务。
 * 现在两维皆可选、二者至少传一；传了 taskId 就按任务维度校验归属，未传则按团队维度。
 */
export const SECRET_COMMAND_SCHEMA = z
  .object({
    teamId: z
      .string()
      .optional()
      .describe(
        '团队 ID（tm_ 前缀）：secret_command 的归属维度，团队直聊（无任务）时**只传它**即可',
      ),
    taskId: z
      .string()
      .optional()
      .describe(
        '任务 ID（t_ 前缀）：**可选**的归属标注（凭据类运维不必挂任务）；传了则按任务维度校验归属，与 teamId 二选一或同传（taskId 优先）',
      ),
    selfInstanceId: z
      .string()
      .optional()
      .describe('调用方成员 id（tmm_ 前缀，你的成员身份，由系统提示注入）'),
    selfSessionId: z.string().optional().describe(SELF_SESSION_ID_DESC),
    command: z
      .string()
      .min(1)
      .max(4000)
      .describe(
        '命令模板（shell 命令行，敏感值一律写 {{NAME}} 占位符；禁止把明文密钥写进模板）',
      ),
    variables: z
      .array(
        z.object({
          name: z
            .string()
            .min(1)
            .max(64)
            .regex(
              /^[A-Za-z_][A-Za-z0-9_]*$/,
              '变量名须以字母/下划线开头，仅含字母数字下划线',
            )
            .describe('变量名（与模板 {{NAME}} 对应）'),
          label: z
            .string()
            .max(120)
            .optional()
            .describe('展示标签（缺省用 name）'),
          secret: z
            .boolean()
            .optional()
            .describe('是否按敏感字段展示（缺省 true，密码框输入）'),
          required: z.boolean().optional().describe('是否必填（缺省 true）'),
        }),
      )
      .max(20)
      .describe('变量声明（只声明名称与是否敏感，绝不携带值）'),
    cwd: z
      .string()
      .max(512)
      .optional()
      .describe(
        '相对执行目录（缺省 = 任务/会话工作目录；绝对路径、`..` 越界一律 400）',
      ),
    timeoutSec: z
      .number()
      .int()
      .min(1)
      .max(300)
      .optional()
      .describe('命令执行超时秒（缺省 60，上限 300）'),
    title: z
      .string()
      .max(200)
      .optional()
      .describe('请求标题（可选，仅供调用方自述；不进入模型可见结果）'),
    reason: z
      .string()
      .max(1000)
      .optional()
      .describe('执行原因（展示给填写敏感值的用户）'),
  })
  .refine((d) => !!d.taskId || !!d.teamId, {
    message:
      'teamId 与 taskId 至少传一个（团队直聊传 teamId；任务内可传 taskId 作归属标注）',
    path: ['teamId'],
  });

type SecretCommandArgs = z.infer<typeof SECRET_COMMAND_SCHEMA>;

/**
 * secret_command 工具描述（is_0000000001 问题 3/4）。
 *
 * **从 `layerBudgetTable()` 渲染而非手写**：问题 4 的根因之一就是「文档声明 540s、
 * 实际生效值另有其人」且无从定位。层表与生效值改为单一来源后，工具描述、
 * 响应头、docs/secret-command-tool.md 三处永远同源；改任一超时只改常量。
 *
 * 描述里必须落地的两条**可执行**规则（模型唯一能看到的契约）：
 * 1. 超时 ≠ 失败：-32001 / 409 之后服务端请求可能仍在执行 → 禁止立即重发；
 * 2. `disposition` 是服务端判定的执行事实，`input_timeout`/`cancelled` 才是真没跑。
 */
const SECRET_COMMAND_DESCRIPTION = [
  '在 worker 上执行一条需要密码/Token 的命令（阻塞式）。你只提交命令模板与变量声明（{{NAME}} 占位符），敏感值由用户在弹窗填写、不经你的上下文；结果只回原始模板、脱敏且每流 32KB 截断的 stdout/stderr 与 status/exitCode/timedOut/durationMs/disposition/timeoutLayer。渲染后的命令与明文 secret 不会出现在返回里。',
  '归属：teamId 为主（团队直聊只传 teamId 即可），taskId 是**可选**的归属标注（凭据类运维不必挂任务）；二者至少传一个。',
  '本工具与托管模式无关：任何 agent 都能发起，托管开关开或关都照常向用户弹窗索取密钥（这类工具本来就需要用户强制输入，托管的「交主 Agent 确认」语义管不到这个环节）。',
  '同一会话同一时刻只允许一次调用，并发第二次 → 409 SECRET_COMMAND_CONFLICT（报文带上一次在飞请求的实时状态）。',
  '【超时语义，务必遵守】一次调用串行穿过 6 层超时（由外到内）：',
  ...layerBudgetTable().map(
    (spec) =>
      `- ${secretCommandLayerTag(spec.layer)}：${spec.effective}（控制方：${spec.owner}；超时后服务端可能仍在执行：${spec.serverMayStillRun ? '是' : '否'}）`,
  ),
  `- 服务端可控最坏预算 ${SECRET_COMMAND_SERVER_MAX_BUDGET_MS}ms，总预算 ${SECRET_COMMAND_TOTAL_BUDGET_MS}ms；客户端/网关超时必须 ≥ 该值，否则先于服务端终态掐断连接。`,
  '因此收到 -32001 Request timed out（客户端层）或 409 时，**请求可能仍在服务端执行，禁止立即重发**：先复核目标状态（命令副作用、落盘文件、远端凭据是否已生效），确认未执行再重试，否则会重复执行。',
  '只有 disposition=not_executed（status=cancelled / input_timeout）才表示服务端确定没有执行；disposition=executed 表示命令已下发并跑完（status=succeeded/failed/timeout）。',
].join('\n');

/**
 * `vteam_tool_schema` 入参：`name` 省略 ⇒ 全量清单；给出 ⇒ 单工具详情。
 * 名称用**裸名**（与 `tools/call` 的 `params.name` 同口径，如 `issue_transition`）。
 */
const toolSchemaSchema = z.object({
  name: z
    .string()
    .optional()
    .describe(
      '平台工具名（裸名，如 issue_transition；省略 ⇒ 一行一个返回全部工具清单）',
    ),
});

type ToolSchemaArgs = z.infer<typeof toolSchemaSchema>;

/** schema 自省输出的字节上限（≈8KB）：超出即降级，绝不把上下文窗口吃满。 */
export const TOOL_SCHEMA_MAX_BYTES = 8 * 1024;

/** 清单行里描述首句的字符上限。 */
const TOOL_SCHEMA_LIST_DESC_CHARS = 120;

/** 单工具详情里描述全文的字符上限。 */
const TOOL_SCHEMA_DETAIL_DESC_CHARS = 1200;

/** 状态机工具（裸名）→ 迁移表；未登记的工具不返回状态机段。 */
const TRANSITION_TABLE_BY_TOOL: Record<
  string,
  Record<
    string,
    { readonly from: readonly string[] | string; readonly to: string }
  >
> = {
  issue: ISSUE_TRANSITIONS,
  task_transition: TASK_TRANSITIONS,
};

/** JSON Schema 里需要原样透出的约束键（长度/数值/格式/数组规模）。 */
const SCHEMA_CONSTRAINT_KEYS = [
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'pattern',
  'format',
  'minItems',
  'maxItems',
] as const;

/** 描述首句（压缩空白 + 按中文/英文句末截断，超长以 `…` 收尾）。 */
function firstSentence(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const stop = flat.search(/[。.;!?！？]/);
  const sentence = (stop >= 0 ? flat.slice(0, stop + 1) : flat).trim();
  return sentence.length > max ? `${sentence.slice(0, max - 1)}…` : sentence;
}

/** 编辑距离（候选工具名排序用；工具名规模 ≤ 数十，O(n·m) 足够）。 */
function editDistance(left: string, right: string): number {
  const prev = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = prev[0];
    prev[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const above = prev[j];
      prev[j] = Math.min(
        prev[j] + 1,
        prev[j - 1] + 1,
        diagonal + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return prev[right.length];
}

/** 最接近的工具名（≤5 个）：先按编辑距离阈值收窄，收不到就退回最近的 5 个。 */
function closestToolNames(
  tools: readonly PlatformMcpTool[],
  name: string,
): string[] {
  const ranked = tools
    .map((tool) => ({
      name: tool.name,
      distance: editDistance(name, tool.name),
    }))
    .sort((a, b) => a.distance - b.distance);
  const threshold = Math.max(3, Math.ceil(name.length / 2));
  const near = ranked.filter((item) => item.distance <= threshold);
  return (near.length > 0 ? near : ranked).slice(0, 5).map((item) => item.name);
}

/** zod schema → JSON Schema；个别 schema 不可表示时退回既有 shim（不抛错）。 */
function toolJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  // 合并工具的 discriminatedUnion：统一走拍平展示（native 输出是 oneOf，
  // 没有顶层 properties/required，自省与枚举清单会全空）。
  if (Array.isArray((schema as { options?: unknown[] }).options)) {
    return zodObjectToJsonSchema(schema) as unknown as Record<string, unknown>;
  }
  try {
    return z.toJSONSchema(schema) as Record<string, unknown>;
  } catch (err) {
    if (!(err instanceof Error)) {
      throw err;
    }
    return zodObjectToJsonSchema(schema) as unknown as Record<string, unknown>;
  }
}

/** 单工具详情（required / 枚举全集 / 约束 / 状态机表），按 8KB 上限降级。 */
function describeSingleTool(tool: PlatformMcpTool): Record<string, unknown> {
  const jsonSchema = toolJsonSchema(tool.inputSchema);
  const properties = (jsonSchema.properties ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const enums: Record<string, unknown[]> = {};
  const constraints: Record<string, Record<string, unknown>> = {};
  for (const [field, spec] of Object.entries(properties)) {
    if (Array.isArray(spec.enum)) {
      enums[field] = spec.enum;
    }
    const present = SCHEMA_CONSTRAINT_KEYS.filter((key) => key in spec);
    if (present.length > 0) {
      constraints[field] = Object.fromEntries(
        present.map((key) => [key, spec[key]]),
      );
    }
  }
  const table = TRANSITION_TABLE_BY_TOOL[tool.name];
  const stateMachine = table
    ? Object.entries(table).map(([action, spec]) => {
        const from = Array.isArray(spec.from) ? spec.from : [spec.from];
        return `${action}: [${from.join(', ')}] → ${spec.to}`;
      })
    : undefined;
  const result: Record<string, unknown> = {
    name: tool.name,
    description: firstSentence(tool.description, TOOL_SCHEMA_DETAIL_DESC_CHARS),
    inputSchema: jsonSchema,
    required: (jsonSchema.required as string[] | undefined) ?? [],
    enums,
    constraints,
    ...(stateMachine ? { stateMachine } : {}),
  };
  if (
    Buffer.byteLength(JSON.stringify(result), 'utf8') > TOOL_SCHEMA_MAX_BYTES
  ) {
    // 超限降级：先压描述，再舍 JSON Schema（required/enums/constraints 仍保留，
    // 那三项才是 agent 真正要读的），并显式标注被省略，避免误以为「无 schema」。
    result.description = firstSentence(tool.description, 200);
    if (
      Buffer.byteLength(JSON.stringify(result), 'utf8') > TOOL_SCHEMA_MAX_BYTES
    ) {
      result.inputSchema = {
        type: jsonSchema.type ?? 'object',
        required: result.required,
      };
      result.inputSchemaTruncated = `输入 schema 超过 ${TOOL_SCHEMA_MAX_BYTES} 字节上限，仅保留 required；字段细节见 enums/constraints`;
    }
  }
  return result;
}

/**
 * `vteam_tool_schema` 的纯函数实现（工具集由调用方传入 ⇒ 与注册项同源）。
 *
 * - `name` 省略 ⇒ `{ count, tools: [一行一个], truncated? }`，整体 ≤ 8KB；
 * - `name` 给出 ⇒ `describeSingleTool`（未知名 ⇒ 400 稳定码 + 最接近候选）。
 */
export function introspectPlatformTools(
  tools: readonly PlatformMcpTool[],
  name?: string,
): Record<string, unknown> {
  if (name === undefined || name === '') {
    const linesFor = (keepDescriptions: boolean): string[] =>
      tools.map((tool) => {
        const required = (
          (toolJsonSchema(tool.inputSchema).required as string[] | undefined) ??
          []
        ).join(',');
        const description = keepDescriptions
          ? ` — ${firstSentence(tool.description, TOOL_SCHEMA_LIST_DESC_CHARS)}`
          : '';
        return `${tool.name}${description} (required: ${required || '—'})`;
      });
    let lines = linesFor(true);
    let truncated = false;
    if (
      Buffer.byteLength(JSON.stringify(lines), 'utf8') > TOOL_SCHEMA_MAX_BYTES
    ) {
      lines = linesFor(false);
      truncated = true;
    }
    return {
      count: tools.length,
      tools: lines,
      ...(truncated ? { truncated: true } : {}),
    };
  }
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) {
    throw new BadRequestException({
      code: 'PLATFORM_MCP_TOOL_UNKNOWN',
      message: `未知平台工具：${name}；最接近的候选：${closestToolNames(
        tools,
        name,
      ).join('、')}；省略 name 可列出全部工具`,
    });
  }
  return describeSingleTool(tool);
}

/* ---------------------------------------------------------------------------
 * 合并工具 schema（2026-12 工具收敛）：每个家族一个 action 工具。
 * 用 discriminatedUnion 而非字段并集：每个 action 仍走原子的完整校验
 * （refine/必填/枚举全部保留），JSON Schema 以 oneOf 呈现，模型可逐 action 查阅。
 * ------------------------------------------------------------------------- */

const issueActionSchema = z.discriminatedUnion('action', [
  issueCreateSchema.extend({ action: z.literal('create') }),
  issueListSchema.extend({ action: z.literal('list') }),
  issueGetSchema.extend({ action: z.literal('get') }),
  issueUpdateSchema.extend({ action: z.literal('update') }),
  issueTransitionSchema.omit({ action: true }).extend({
    action: z.literal('transition'),
    transition: issueTransitionSchema.shape.action,
  }),
]);
type IssueActionArgs = z.infer<typeof issueActionSchema>;

const memoryActionSchema = z.discriminatedUnion('action', [
  memorySaveSchema.extend({ action: z.literal('save') }),
  memoryListSchema.extend({ action: z.literal('list') }),
  memoryUpdateSchema.extend({ action: z.literal('update') }),
]);
type MemoryActionArgs = z.infer<typeof memoryActionSchema>;

const memoryMaintainSchema = z.discriminatedUnion('action', [
  memoryArchiveSchema.extend({ action: z.literal('archive') }),
  memoryMergeSchema.extend({ action: z.literal('merge') }),
]);
type MemoryMaintainArgs = z.infer<typeof memoryMaintainSchema>;

const skillActionSchema = z.discriminatedUnion('action', [
  skillCreateSchema.extend({ action: z.literal('create') }),
  skillListSchema.extend({ action: z.literal('list') }),
  skillGetSchema.extend({ action: z.literal('get') }),
  skillUpdateSchema.extend({ action: z.literal('update') }),
  skillDeleteSchema.extend({ action: z.literal('delete') }),
]);
type SkillActionArgs = z.infer<typeof skillActionSchema>;

const hookActionSchema = z.discriminatedUnion('action', [
  hookRegisterSchema.extend({ action: z.literal('register') }),
  hookCancelSchema.extend({ action: z.literal('cancel') }),
]);
type HookActionArgs = z.infer<typeof hookActionSchema>;

const feedbackActionSchema = z.discriminatedUnion('action', [
  feedbackReportSchema.extend({ action: z.literal('report') }),
  feedbackListSchema.extend({ action: z.literal('list') }),
]);
type FeedbackActionArgs = z.infer<typeof feedbackActionSchema>;

/**
 * 构建工具集（service 闭包注入，controller 构造时调用一次）。
 * handler 签名 `(ctx, args)`：ctx.workerId 为 controller 透传的 header 值；
 * args 已在 tools/call 内经 inputSchema.safeParse 校验，此处收窄为具体类型。
 */
export function buildPlatformMcpTools(
  service: PlatformMcpService,
): PlatformMcpTool[] {
  return buildToolList(service).map((tool) => ({
    ...tool,
    description: withEnumCatalogue(tool.description, tool.inputSchema),
  }));
}

/**
 * 工具清单本体（描述未经枚举清单加工）。
 * 分离出来是为了让 `buildPlatformMcpTools` 只做一件事：把**由 schema 派生**的
 * 枚举全集行贴到描述首行（缺陷 4），从而描述与 schema 不会漂移。
 */
function buildToolList(service: PlatformMcpService): PlatformMcpTool[] {
  const tools: PlatformMcpTool[] = [
    {
      name: 'chat_history',
      description:
        '查询任务群聊的历史消息（按需拉取，替代自动注入的群聊历史）。分页返回 {items, truncated, total, nextBeforeId}：默认取最近 20 条；响应超 64KB 会裁掉较旧的消息并标记 truncated=true——**truncated=true 时回溯更旧消息必须传 beforeId=nextBeforeId 逐页倒序翻**（翻到目标时间为止），重复使用 sinceId 无法回溯（sinceId 只能向更新方向取数）。每条消息含 attachments 数组（全部附件 {url,name,size?,ext}，无附件为 []；旧三字段 attachmentUrl/attachmentName/attachmentType 保留为首个附件投影）。',
      inputSchema: chatHistorySchema,
      handler: (ctx, args) => service.chatHistory(ctx, args as ChatHistoryArgs),
    },
    {
      name: 'doclib',
      description:
        '查询任务产出物文档库。不传 artifactId 返回产出物清单；传 artifactId（+可选 version）返回指定版本全文/文件地址。',
      inputSchema: doclibSchema,
      handler: (ctx, args) => service.doclib(ctx, args as DoclibArgs),
    },
    {
      name: 'task_context',
      description:
        '查询任务概览（标题/描述/状态/主 Agent/背景文档）与团队实例成员列表（agentMembers 含实例 id/别名/模板 agent/角色/主标注）。mainAgentMemberId 来自任务所属 Team.mainAgentMemberId，并与 agentMembers[].main 保持一致。返回 {id, title, description, status, mainAgentMemberId, backgroundDocs, channelId, pendingReceipts, agentMembers}。',
      inputSchema: taskContextSchema,
      handler: (ctx, args) => service.taskContext(ctx, args as TaskContextArgs),
    },
    {
      name: 'group_post',
      description:
        '向任务群聊发布消息（triggerless：仅落库+广播，返回 {messageId, channelId, attachment}，无 triggered 字段；@ 提及只记录不触发）。senderType=agent，发送者=你的实例 selfInstanceId。用于内部群聊沟通，不用于回复企微用户（企微消息请用 wecom_reply）。fileRef 可选：命中该任务已归档产出物文件时作为群聊附件。公开结论需要向主 Agent 完工回执时，传 completion={targetInstanceId,type:"answer",stage:"end"}：同一条群消息会完成 ACK/drain，不要再额外调用 notify_agent，避免群聊出现两条消息。需要真正唤醒/派发其他 Agent、question/help 或单独非公开回执时仍用 notify_agent。',
      inputSchema: groupPostSchema,
      handler: (ctx, args) => service.groupPost(ctx, args as GroupPostArgs),
    },
    {
      name: 'read_file',
      description:
        '读取文件内容。优先读取该任务已归档的产出物文件（agent 经 group_post 发送的文件已自动归档）；未归档时从执行该任务的 worker 工作区拉取。返回 {content, fileName, fileRef, source: "archive"|"worker"}。',
      inputSchema: readFileSchema,
      handler: (ctx, args) => service.readFile(ctx, args as ReadFileArgs),
    },
    {
      name: 'notify_agent',
      description:
        '向任务内的另一个实例定向发送消息并触发其执行（实例互 @，按 targetInstanceId 精确命中目标实例）。团队维度（teamId、无任务）同样触发目标成员执行。路由规则：主 Agent 可通知任何人，任何人可通知主 Agent；非主成员之间互通知（含通知自己）直接 403（PLATFORM_MCP_NOTIFY_ROUTING_VIOLATION，消息不落库不广播），请先通知主 Agent 由其中转。触发后目标实例会收到该消息并开始处理，结论通常经 group_post 发布到群聊。统一返回契约 {messageId, channelId, targetInstanceId, triggered, reason, issueBound, claimed, sessionStatus, origMessageId?, superseded?, channelSwitched?, channelSwitchReason?}。【triggered 与 claimed 是两件事，别混用】triggered=true 只表示「消息已落库」（投递成功），**不代表目标已开工**；claimed=true 才表示「平台已受理派发且目标有可消费的活会话」——目标会话是 failed/archived 时它不会消费这条派发（此时 claimed=false、sessionStatus 显式给出原因，别在这里干等，先恢复目标会话再重派）；sessionStatus=null 表示目标尚无团队会话行（首次派发，平台会在派发时创建），不是投递失败。reason 词汇 ok|duplicate|dedup|throttled|no-active-task|join-pending（成功 reason=ok；子 Agent 回执（answer、目标为主 Agent，任意 stage/kind）永不在主 Agent 上开执行 turn，返回 triggered:false+reason=join-pending（消息已落库已广播、回执照记，主 Agent 只在 fan-out 收敛 drain 时被唤醒，需立即打断请用 question/help）；被 @ storm 节流 triggered=false+reason=throttled；窗口内重复发送 triggered=false+reason=dedup 并回既有 messageId）。拦截语义：除 join-pending 外任何 triggered=false 都表示本次调用未在群聊发布任何消息（messageId 为 null，dedup/duplicate 回既有在途 messageId 除外），triggered:false 不是投递失败，请勿重发，请按 reason 与 hint 处理。更正同一目标的在途派发用 supersede=true（不被 dedup 吞，新消息引用原 messageId）；force 是「审计留痕地强行绕过门禁」的**布尔开关**，须与**顶层独立参数** forceReason 同时给且非空才生效（不要写 force:{reason:"..."}：对象会被静默归一为 false，不报错也不绕过）。团队维度被 no-active-task 拦下时，若团队有 currentTaskId，平台会**自动改走任务维度**重派（返回 channelSwitched:"task" + channelSwitchReason:"no-active-task"，同一次调用只落一条消息）；否则按 hint 走（hint 会给出真实可执行的下一步，任务维度 taskId 是团队维度被拦时的替代通道）。issueId 可选：派活归属 issue，缺省返回 issueBound:false（提醒，不硬拦），传则 issueBound:true 并透传执行链路。',
      inputSchema: notifyAgentSchema,
      handler: (ctx, args) => service.notifyAgent(ctx, args as NotifyAgentArgs),
    },
    {
      name: 'submit_artifact',
      description:
        '提交产出物到任务文档库（发送者=你的实例 selfInstanceId）。type=text 直接提交内容；type=doc/file 提交工作目录文件（fileRef），自动从 worker 拉取并归档。返回 {artifactId, version, status: "created"|"appended"|"duplicate"}。',
      inputSchema: submitArtifactSchema,
      handler: (ctx, args) =>
        service.submitArtifact(ctx, args as SubmitArtifactArgs),
    },
    {
      name: 'issue',
      description:
        '任务内 issue（需求/缺陷/优化）的统一入口，action 决定行为：create 创建（返回 issue DTO）/ list 查询（可按 status 过滤，不含已删除）/ get 详情（含描述、指派、创建者名、拒绝原因与操作记录 activities）/ update 部分更新 title/description/tags / transition 流转状态（transition=start|resolve|close|reopen|reject，reject 必填 reason）。',
      inputSchema: issueActionSchema,
      handler: (ctx, args) => service.issue(ctx, args as IssueActionArgs),
    },
    {
      name: 'task_transition',
      description:
        '流转任务状态：start(pending→in_progress)/mark-pending-review(in_progress→pending_review)/reject(pending_review→in_progress，可附 reason)/block(in_progress→blocked，reason 必填：卡在哪里、缺什么、等谁)/resume(blocked→in_progress)。调用权限由你的角色工具权限决定（不再由服务端按主实例身份判定）。accept 验收通过与 archive 归档仅人类用户可在管理界面操作，Agent 调用将被拒绝（任务就绪后请报告等待人工验收）。返回更新后的任务 DTO；非法迁移返回错误。',
      inputSchema: taskTransitionSchema,
      handler: (ctx, args) =>
        service.taskTransition(ctx, args as TaskTransitionArgs),
    },
    {
      name: 'question_confirm',
      description:
        '托管模式下确认成员请求：kind=question 传 answers（label 数组，answers=null 拒绝）；kind=permission 传 response(once/always/reject)。请求 requestId 来自托管确认消息。任务级请求传 taskId，团队级请求（如团队增员确认）传 teamId，二者按调用方上下文解析（taskId 优先，无 taskId 时用 teamId 定位团队）。调用权限由你的角色工具权限决定；请求发起者本人不可自行确认，跨任务/跨团队确认会被拒绝。返回更新后的确认记录。',
      inputSchema: questionConfirmSchema,
      handler: (ctx, args) =>
        service.questionConfirm(ctx, args as QuestionConfirmArgs),
    },
    {
      name: 'memory',
      description:
        '平台记忆统一入口，action 决定行为：save 写入（只存可复用经验：howto/pitfall/constraint；level=team|role|global；内容完全重复返回 status:"duplicate"）/ list 列出或检索（传 query/level/tags 等过滤=按需检索并计引用；不传=只列元信息索引）/ update 按 memoryId 部分更新 content/description/tags/autoInject/level（scope 变更）。返回结构与对应原子操作一致。',
      inputSchema: memoryActionSchema,
      handler: (ctx, args) => service.memory(ctx, args as MemoryActionArgs),
    },
    {
      name: 'memory_maintain',
      description:
        '团队级记忆整理（仅团队主 Agent 岗）：action=archive 归档一条可恢复软删的记忆（memoryId；跨团队/global/role 级 403）；action=merge 合并两条语义重复记忆（sourceId 并入 targetId，source 自动归档）。返回 {memoryId,level,status:"archived"} 或 {merged:true,targetId,transferredRef}。',
      inputSchema: memoryMaintainSchema,
      handler: (ctx, args) =>
        service.memoryMaintain(ctx, args as MemoryMaintainArgs),
    },
    {
      name: 'team_view',
      description:
        '查询团队实时视图（只读，无需 selfInstanceId）：成员列表（实例 id/agent id/别名/角色/序号/主标注 + 会话实时状态 sessionStatus/sessionId）+ 外部渠道用户档案 externalUsers（id/name/displayName/position/company/contact/source/externalId/messageCount/lastMessageAt；只含在该团队群聊发过消息的用户，最近发言倒序，上限 50）。传参：任务内传 taskId（团队由任务归属推导），团队直聊传 teamId，至少传一个（同传时 taskId 优先）；externalUserName 可按姓名/展示名模糊过滤 externalUsers。需要了解外部渠道用户（企微等）的姓名/岗位/所属公司/联系方式时调用本工具查看 externalUsers，不要凭展示名猜测。返回 {taskId, teamId, pendingReceipts, members, externalUsers}。',
      inputSchema: teamViewSchema,
      handler: (ctx, args) => service.teamView(ctx, args as TeamViewArgs),
    },
    {
      name: 'search',
      description:
        '统一检索平台已有知识（只读）：跨 记忆/群聊消息/文档产出物/Issue/任务 按内容检索，返回带引用与摘要片段的候选。用于回答前查历史结论、查找相关文档/记忆/讨论，不必先知道对象 id。返回 {query, querySignals, lowConfidence, results: [{ref:{type,id,version?}, title, snippet, score, matched, meta, link}]}；结果已按调用方团队/岗位权限过滤（私聊消息不入索引），按 docType:docId 聚合去重。命中候选后可用 ref 经 vteam_doclib / vteam_issue / vteam_memory 读取完整内容；lowConfidence=true 时说明没有命中，不要臆造答案。',
      inputSchema: searchSchema,
      handler: (ctx, args) => service.search(ctx, args as SearchArgs),
    },
    {
      name: 'my_profile',
      description:
        '查询自身 Agent 配置（只读）：生效能力 effectivePermission（唯一事实来源 = 岗位 AgentRole.capabilities：roleId/roleKey/capabilities[业务能力点 → 是否允许，缺失键=允许]，与 live enforcement 同源，自审计以此为准；未绑定岗位时为 null）+ 任务实例别名/序号/工作目录/默认模型 defaultModelId，prompt 仅返回前 500 字符摘要（promptSummary + promptTruncated，不暴露完整提示词）。返回自身配置视图。',
      inputSchema: myProfileSchema,
      handler: (ctx, args) => service.myProfile(ctx, args as MyProfileArgs),
    },
    {
      name: 'team_add_member',
      description:
        '申请将 Agent 加入团队（L2 自治确认门，团队级操作，与任务状态无关）：taskId/teamId 仅用于定位调用方身份与目标团队（agent 在任务会话内调用时通常传 taskId，双空时按你（x-worker-id）的最近会话回填），不构成执行路径分流；调用权限由你的角色工具权限决定（不再由服务端按主实例身份判定）。创建用户确认请求（question_confirm 确认门，question 弹窗「是否确认」），用户确认后经 teamsService.addMember 落库（团队级系统消息），无 task_event 审计；重复申请（已加入/有 pending 申请）被拒绝。返回 {requestId, taskId, agentId, alias}（taskId 恒为 "team:<teamId>"）。',
      inputSchema: teamAddMemberSchema,
      handler: (ctx, args) =>
        service.teamAddMember(ctx, args as TeamAddMemberArgs),
    },
    {
      name: 'channel_send',
      description:
        'Agent-decided outbound notification: send text/markdown to a notification channel bound to the current task or team (webhook/wecom_group_robot; target 传渠道 id 或 name，可用渠道见报错里的「可用渠道」清单). This is the SOLE way to trigger outbound webhook notifications — auto-push on task status/agent reply is disabled. Decide when to notify based on task context.',
      inputSchema: channelSendSchema,
      handler: (ctx, args) => service.channelSend(ctx, args as ChannelSendArgs),
    },
    {
      name: 'wecom_reply',
      description:
        '回复企业微信私聊或群@消息（唯一 conversational 回流入企微入口，通过 wecom_aibot 长连接）。teamId 可选，缺省自动从最近会话解析。支持类型：msgtype=text|markdown|template_card|image|file|mpnews（默认 text）。text/markdown 走 replyStream/finishStream 替换占位并镜像团队群聊；template_card 需 card JSON（card_type+main_title 必填，icon_url/pic_url/image_url 等图片字段均为可选不传也能发：如 {card_type:"text_notice", main_title:{title:"标题"}} 即可），优先 replyTemplateCard/被动回复否则 sendMessage 主动推送；image 需 media(文件路径/fileRef, 仅此类型需本地文件) 或 mediaId 二选一 + 可选 filename；file 与 image 同参（media/mediaId/filename），发送任意类型文件（测试报告 docx/xlsx、导出 zip、日志 txt 等），对方在企微收到可下载的文件消息；mpnews 图文需 articles 或 mpnews 二选一（每篇仅 title 必填，picurl/description/url 均可选，无 picurl 也能发，自动映射为 news_notice 卡片无需上传）。\n\n【msgtype 选型指南｜何时用哪种】\n| msgtype | 适用场景 | 典型例子 | 媒体/图片说明 |\n| text | 私聊/群@ 简单文本回复，无格式需求 | 问候、确认、简短答复、状态回告 | 无图片 |\n| markdown | 需要格式化、链接、列表、代码块的回复 | 带链接的说明、分步骤列表、富文本答复 | 无图片 |\n| template_card | 需交互（按钮/跳转/投票）或结构化展示 | 审批/确认按钮、投票、通知卡片；4类 card_type：text_notice(通知)、news_notice(单图文)、button_interaction(交互按钮)、vote_interaction(投票) | card 内 pic_url/image_url/icon_url 均为可选 HTTPS URL，不传也能发 |\n| image | 需发送图片（图表、截图、可视化结果） | 生成的图表、截图、二维码 | 仅此类型需本地文件：media(工作区路径/fileRef) 或 mediaId 二选一，服务端自动上传 |\n| file | 需发送任意文件（用户要下载打开的交付物） | 测试报告 .docx/.xlsx、导出包 .zip、日志 .txt、脚本等 | 与 image 同参：media(工作区路径/fileRef/artifactId) 或 mediaId 二选一，服务端自动上传，filename 指定接收方看到的文件名 |\n| mpnews | 需发送多图文消息 | 文档列表、新闻推送、多文章合集 | articles 每篇仅 title 必填，picurl/description/url 均为可选 HTTPS URL，无 picurl 也能发，无需上传 |\n\n常见会话场景：私聊直回（atUser 忽略直回发送者）、群聊 @回复（atUser=true 自动 @发送者）、卡片交互回调后更新/再发卡片、图文推送。多用户短时间内先后发言时，必须传 replyToUser 指定回复对象（企微显示名/userid），否则默认取最近一条企微消息的发送者、可能@错人。不要用 channel_send/group_post 回复企微用户。\n\n示例：{msgtype:"template_card", card:{card_type:"text_notice", main_title:{title:"标题"}}}；{msgtype:"file", media:"/data/vteam-worker/tasks/t_x/docs/测试报告.docx", filename:"测试报告.docx"}；{msgtype:"mpnews", articles:[{title:"标题", description:"摘要", url:"https://example.com"}]}。',
      inputSchema: wecomReplySchema,
      handler: (ctx, args) => service.wecomReply(ctx, args as WecomReplyArgs),
    },
    {
      name: 'task_create',
      description:
        '在团队会话无任务时创建任务。调用权限由你的角色工具权限决定（不再由服务端按主实例身份判定）。团队由当前会话解析，任务建在该团队下。返回创建的任务 DTO。',
      inputSchema: taskCreateSchema,
      handler: (ctx, args) => service.taskCreate(ctx, args as TaskCreateArgs),
    },
    {
      name: 'skill',
      description:
        '技能管理统一入口，action 决定行为：create 沉淀新技能（默认停用，需人审启用）/ list 列出 / get 查看（含正文）/ update 修改 / delete 删除。返回结构与对应原子操作一致。',
      inputSchema: skillActionSchema,
      handler: (ctx, args) => service.skill(ctx, args as SkillActionArgs),
    },
    {
      name: 'credential',
      description:
        '凭证查看统一入口，action 决定行为：list 列出凭证定义（元数据 + 值摘要，不返回任何明文；可按 type=mcp|generic、query 过滤，分页）/ get 查看凭证详情（返回定义与各主体值的脱敏指纹；reveal=true 且通过查看权限校验时返回明文——默认查看权限为当前团队主 Agent，personal 值仅本人可见；查看明文会写审计日志）。支持 id 或 name 查询。',
      inputSchema: credentialActionSchema,
      handler: (ctx, args) =>
        service.credential(ctx, args as CredentialActionArgs),
    },
    {
      name: 'credential_manage',
      description:
        '凭证管理统一入口（只管理凭证定义，不写明文值），action 决定行为：create 创建凭证定义（type=mcp|generic，名称/说明/属性/查看权限；需主 Agent 或管理员）/ update 修改定义（名称/说明/属性/查看权限；主 Agent、创建者或管理员）/ delete 删除凭证定义（主 Agent、创建者或管理员；被 MCP server 引用会被拒绝；删除会先发起用户确认请求，返回 pending_confirmation 与 requestId，用户确认后才执行）。',
      inputSchema: credentialManageSchema,
      handler: (ctx, args) =>
        service.credentialManage(ctx, args as CredentialManageArgs),
    },
    {
      name: 'git_repos_list',
      description:
        '查询调用方被授权的 git 仓库只读清单（仅返回调用方持有未吊销授权的行；脱敏，无凭证 key 明文，repoUrl 敏感仅授权可见）。返回 {repos: [{id, repoUrl, credentialName, authType, fingerprint, permission, effect}]}。',
      inputSchema: gitReposListSchema,
      handler: (ctx, args) =>
        service.gitReposList(ctx, args as GitReposListArgs),
    },
    {
      name: 'hook',
      description:
        'Agent 自助唤醒统一入口，action 决定行为：register 注册「稍后唤醒我」（定时或条件轮询）/ cancel 取消自己注册的 hook。返回结构与对应原子操作一致。',
      inputSchema: hookActionSchema,
      handler: (ctx, args) => service.hook(ctx, args as HookActionArgs),
    },
    {
      name: 'secret_command',
      description: SECRET_COMMAND_DESCRIPTION,
      inputSchema: SECRET_COMMAND_SCHEMA,
      handler: (ctx, args, signal) =>
        service.secretCommand(ctx, args as SecretCommandArgs, signal),
    },
    {
      name: 'feedback',
      description:
        '平台反馈统一入口，action 决定行为：report 上报一条平台反馈（去重命中返回 duplicate）/ list 检索反馈（上报前查重、查看处理进展）。返回结构与对应原子操作一致。',
      inputSchema: feedbackActionSchema,
      handler: (ctx, args) => service.feedback(ctx, args as FeedbackActionArgs),
    },
  ];
  // schema 自省工具（Fix 2）：handler 闭包持**同一份**工具表 ⇒ 返回的 schema/枚举/
  // 状态机与真实注册项同源，不另立镜像（镜像必漂移）。
  tools.push({
    name: 'tool_schema',
    description:
      '查看平台 MCP 工具的参数结构（只读）：省略 name ⇒ 一行一个列出全部工具（名字 — 描述首句 + required）；传 name ⇒ 返回该工具的 JSON Schema、required 列表、枚举全集、长度/数值约束；issue_transition / task_transition 额外返回状态机表（action: from[] → to）。调用前先用它确认必填字段与合法取值，不必靠报错反推。',
    inputSchema: toolSchemaSchema,
    handler: (_ctx, args) => {
      const input = args as ToolSchemaArgs;
      return Promise.resolve(introspectPlatformTools(tools, input.name));
    },
  });
  return tools;
}

/**
 * zod 字段的枚举取值（ZodEnum → 字符串数组；非枚举 → null）。
 *
 * **单一来源**：工具描述里的「枚举全集」行与 JSON Schema 的 `enum` 字段都从这里取，
 * 二者同源于同一份 zod schema ⇒ 改 schema 即同时改描述，描述不会与 schema 漂移
 * （缺陷 4：合法取值此前只能从运行时校验报错里得知）。
 */
export function enumValuesOf(field: z.ZodTypeAny): string[] | null {
  let inner: unknown = field;
  while (inner instanceof z.ZodOptional) {
    inner = (inner as z.ZodOptional<z.ZodTypeAny>)._def.innerType;
  }
  if (inner instanceof z.ZodEnum) {
    return [...(inner.options as string[])];
  }
  if (inner instanceof z.ZodLiteral) {
    return [String(inner.value)];
  }
  return null;
}

/**
 * 工具描述的枚举清单行（缺陷 4）：从工具自身的 inputSchema 派生，
 * 形如 `【参数枚举全集】type: answer | question | help；stage: process | end`。
 *
 * - 无枚举参数 → 返回 ''（描述原样，不加噪声行）。
 * - 枚举参数 → 逐个列出**合法取值的全集**（模型在调用前即可见，不必靠报错反推）。
 */
export function describeToolEnums(schema: z.ZodTypeAny): string {
  const shape = flattenedShapeOf(schema);
  if (!shape) return '';
  const parts: string[] = [];
  for (const [key, fieldSchema] of Object.entries(shape)) {
    const values = enumValuesOf(fieldSchema as z.ZodTypeAny);
    if (!values || values.length === 0) continue;
    parts.push(`${key}: ${values.join(' | ')}`);
  }
  if (parts.length === 0) return '';
  return `【参数枚举全集】${parts.join('；')}`;
}

/**
 * 工具描述 = 枚举清单行 + 原描述（枚举清单置首行：模型读描述时先看到合法取值）。
 * 幂等：原描述已含该行时不再重复叠加。
 */
export function withEnumCatalogue(
  description: string,
  schema: z.ZodTypeAny,
): string {
  const line = describeToolEnums(schema);
  if (!line) return description;
  if (description.startsWith(line)) return description;
  return `${line}\n${description}`;
}

/**
 * 取 schema 的可展示 shape：普通对象直接取 `.shape`；合并工具的
 * discriminatedUnion 拍平为并集字段（仅展示/枚举清单用，校验仍走 union）。
 * required 语义：只有所有分支都必填的字段才标记必填，避免展示层放大约束。
 */
export function flattenedShapeOf(schema: z.ZodTypeAny): z.ZodRawShape | null {
  const unionOptions = (schema as { options?: z.ZodTypeAny[] }).options;
  if (!Array.isArray(unionOptions) || unionOptions.length === 0) {
    return (schema as z.ZodObject<z.ZodRawShape>).shape ?? null;
  }
  const variants = unionOptions.map(
    (v) => (v as z.ZodObject<z.ZodRawShape>).shape,
  );
  const allKeys = new Set(variants.flatMap((v) => Object.keys(v)));
  const mergedShape: Record<string, unknown> = {};
  for (const key of allKeys) {
    const fields = variants.map((v) => v[key]).filter(Boolean);
    const requiredEverywhere = variants.every(
      (v) => v[key] && !(v[key] as z.ZodTypeAny).isOptional(),
    );
    // 判别字段（action）在各分支是不同 literal：合成完整枚举，描述才能列全。
    const literals = fields.map((f) =>
      f instanceof z.ZodLiteral ? String(f.value) : null,
    );
    let field: z.ZodTypeAny;
    if (literals.every((x) => x !== null) && new Set(literals).size > 1) {
      field = z.enum(literals as [string, ...string[]]);
    } else {
      field = fields[0] as z.ZodTypeAny;
      while (field instanceof z.ZodOptional)
        field = field.unwrap() as z.ZodTypeAny;
    }
    (mergedShape as Record<string, unknown>)[key] = requiredEverywhere
      ? field
      : field.optional();
  }
  return mergedShape as z.ZodRawShape;
}

/**
 * 从 zod shape 派生 JSON Schema（tools/list 的 inputSchema 字段）：
 * `{type:'object', properties:{k:{type:'string'|'number'}}, required:[非 optional]}`
 * 仅覆盖本工具集用到的 string/number/boolean/enum 基础类型（ZodOptional 已解包；
 * ZodEnum 归为 string 并**附带 enum 取值全集**——缺陷 4：schema 此前把枚举塌成
 * 裸 string，客户端/模型在调用前看不到合法取值）。
 */
export function zodObjectToJsonSchema(schema: z.ZodTypeAny): {
  type: 'object';
  properties: Record<string, { type: string; enum?: string[] }>;
  required: string[];
} {
  const shape = flattenedShapeOf(schema) ?? {};
  const properties: Record<string, { type: string; enum?: string[] }> = {};
  const required: string[] = [];

  for (const [key, fieldSchema] of Object.entries(shape)) {
    let field: unknown = fieldSchema;
    const isOptional = (fieldSchema as z.ZodTypeAny).isOptional();
    if (fieldSchema instanceof z.ZodOptional) {
      field = fieldSchema._def.innerType;
    }
    let type: string;
    if (field instanceof z.ZodString) {
      type = 'string';
    } else if (field instanceof z.ZodNumber) {
      type = 'number';
    } else if (field instanceof z.ZodBoolean) {
      type = 'boolean';
    } else if (field instanceof z.ZodEnum) {
      type = 'string';
    } else if (field instanceof z.ZodArray) {
      type = 'array';
    } else if (field instanceof z.ZodLiteral) {
      type =
        typeof field.value === 'string'
          ? 'string'
          : typeof field.value === 'number'
            ? 'number'
            : 'boolean';
    } else {
      type = 'object';
    }
    // 枚举字段附带合法取值全集（缺陷 4）：此前一律塌成裸 string，调用前无从得知
    // 合法取值（只能靠运行时校验报错反推）。取值来源与描述里的枚举行同源。
    const enumValues =
      field instanceof z.ZodEnum
        ? [...(field.options as string[])]
        : field instanceof z.ZodLiteral
          ? [String(field.value)]
          : null;
    properties[key] = enumValues ? { type, enum: enumValues } : { type };
    if (!isOptional) {
      required.push(key);
    }
  }

  return { type: 'object', properties, required };
}
