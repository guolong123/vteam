import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';

/**
 * PATCH /teams/:id/mcp-identity 请求体。
 *
 * 普通团队成员只能把固定身份设成自己（或清除自己的）；
 * 团队 owner/admin 与平台管理员可设成任意团队成员。
 */
export class UpdateMcpIdentityDto {
  @ApiPropertyOptional({
    description: '目标用户 id；null/不传 = 清除固定身份',
    nullable: true,
  })
  @IsOptional()
  @ValidateIf((o) => o.userId !== null)
  @IsString()
  @MaxLength(191)
  userId?: string | null;
}
