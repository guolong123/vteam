import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

/**
 * POST /api/v1/sessions/:id/migrate-worker 请求体（T8 手动迁移）。
 * workerId：目标 worker 主键（必填、非空字符串）。
 */
export class MigrateSessionDto {
  @ApiProperty({ description: '目标 worker id', example: 'w_0000000001' })
  @IsString()
  @IsNotEmpty()
  workerId!: string;
}
