import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsISO8601,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  HOOK_REPEAT_MAX_FIRES_DEFAULT,
  HOOK_REPEAT_MIN_MS_DEFAULT,
} from '../../triggers/hook.constants';

/**
 * POST /api/v1/hooks：从 UI 创建「到点唤醒某个 Agent 席位」的 hook。
 *
 * - 一次性：`dueAt` 到点唤醒一次；
 * - 周期：`repeatIntervalMs`（86400000=每天 / 604800000=每周 / N 小时），
 *   首次仍由 `dueAt` 决定，之后从首次时刻精确递推。`repeatMaxFires` 限次数。
 * - 频道 / 所有者 / 归属团队一律服务端解析，客户端只声明「谁 + 何时 + 说什么」。
 */
export class CreateHookDto {
  @ApiProperty({ description: '团队 id（目标席位所在团队）' })
  @IsString()
  @IsNotEmpty()
  teamId!: string;

  @ApiProperty({ description: '被唤醒的团队成员席位 id（tmm_ 前缀）' })
  @IsString()
  @IsNotEmpty()
  targetInstanceId!: string;

  @ApiProperty({
    description: '唤醒词（下一轮带回的上下文，服务端截断 2000 字符）',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  wakeText!: string;

  @ApiProperty({ description: '首次触发时刻（ISO 8601，至少 1 分钟后）' })
  @IsISO8601()
  dueAt!: string;

  @ApiPropertyOptional({
    description:
      '重复周期毫秒：86400000=每天 / 604800000=每周 / 3600000=每小时；不传=一次性',
    minimum: HOOK_REPEAT_MIN_MS_DEFAULT,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(HOOK_REPEAT_MIN_MS_DEFAULT)
  repeatIntervalMs?: number;

  @ApiPropertyOptional({
    description: '重复次数上限（缺省不限，仍受 90d 生命周期约束）',
    minimum: 1,
    maximum: HOOK_REPEAT_MAX_FIRES_DEFAULT,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(HOOK_REPEAT_MAX_FIRES_DEFAULT)
  repeatMaxFires?: number;
}
