/**
 * 全门禁松紧审计：门禁单测文件清单（plan-finalize-actions todo 5；计划模式下线后收缩）。
 *
 * 覆盖单测文件映射（loosen-only 审计范围锁）：
 * issue 锁 / throttle / toolAllows / bash-edit。no-tighten 机器检查
 * （no-tighten-audit.spec.ts）枚举本清单：删文件即红；放行变拒绝即红
 * （allow 侧行为断言）。
 */

/** 门禁单测文件条目：path 以仓库根为基准（server/ 或 worker/ 前缀）。 */
export interface GateSpecEntry {
  /** 仓库根相对路径，如 'server/src/chat/mention-throttle.spec.ts'。 */
  file: string;
  /** 覆盖的 C3 门禁项。 */
  gates: string[];
}

/** no-tighten 检查枚举的门禁单测文件清单（共 8 个，删一即红）。 */
export const GATE_SPEC_FILES: GateSpecEntry[] = [
  {
    file: 'server/src/chat/mention-throttle.spec.ts',
    gates: ['throttle'],
  },
  {
    file: 'server/src/common/constants/agent.constants.spec.ts',
    gates: ['toolAllows'],
  },
  {
    file: 'server/src/execution-policies/agent-policies.matrix.spec.ts',
    gates: ['toolAllows', 'bash-edit'],
  },
  {
    file: 'server/src/execution-policies/agent-policies.controller.spec.ts',
    gates: ['toolAllows', 'bash-edit'],
  },
  {
    file: 'server/src/execution-policies/agent-policies.custom-agents.spec.ts',
    gates: ['toolAllows', 'bash-edit'],
  },
  {
    file: 'server/src/platform-mcp/platform-mcp.tool-permission.spec.ts',
    gates: ['toolAllows'],
  },
  {
    file: 'server/src/platform-mcp/platform-mcp.tool-schema.spec.ts',
    gates: ['toolAllows'],
  },
  {
    file: 'server/src/platform-mcp/platform-mcp.tool-enum.spec.ts',
    gates: ['toolAllows'],
  },
];
