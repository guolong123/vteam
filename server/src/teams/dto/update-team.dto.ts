import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export class UpdateTeamDto {
  @ApiPropertyOptional({ description: '团队名称（全局唯一）', maxLength: 64 })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  name?: string;

  @ApiPropertyOptional({ description: '团队描述' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiPropertyOptional({ description: '是否复用会话' })
  @IsOptional()
  @IsBoolean()
  reuseSession?: boolean;

  @ApiPropertyOptional({
    description:
      '托管模式（默认 false）：开启后成员 question/permission 请求不弹窗给用户，改由主 Agent 经 question_confirm 确认',
  })
  @IsOptional()
  @IsBoolean()
  managedMode?: boolean;

  @ApiPropertyOptional({
    description: '主 Agent 成员 id（须属于该团队，null 清空，★）',
  })
  @IsOptional()
  @ValidateIf((o) => o.mainAgentMemberId !== null)
  @IsString()
  mainAgentMemberId?: string | null;

  @ApiPropertyOptional({
    description:
      '团队级首选 worker（软引用，存 vteam_worker 的 id；空串/null = 自动调度；成员的显式选择优先于本值）',
  })
  @IsOptional()
  @ValidateIf((o) => o.preferredWorkerId !== null)
  @IsString()
  @MaxLength(191)
  preferredWorkerId?: string | null;

  /** 群聊默认模型（md_ 目录行 id）；成员级 defaultModelId 优先。空串/null = 清除。 */
  @IsOptional()
  @IsString()
  defaultModelId?: string | null;

  @ApiPropertyOptional({
    description:
      '并行任务并发上限（parallel-tasks D1）：正整数 = 进行中/阻塞任务数上限；null/不传 = 不限',
  })
  @IsOptional()
  @ValidateIf((o) => o.maxConcurrentTasks !== null)
  @IsInt()
  maxConcurrentTasks?: number | null;

  @ApiPropertyOptional({ description: '乐观锁版本号（并发写保护）' })
  @IsOptional()
  @IsInt()
  version?: number;

  @ApiPropertyOptional({
    description:
      'MCP 固定身份用户 id（团队级兜底；null 清空）。仅在无 running 轮次时使用。',
  })
  @IsOptional()
  @ValidateIf((o) => o.mcpIdentityUserId !== null)
  @IsString()
  @MaxLength(191)
  mcpIdentityUserId?: string | null;
}
