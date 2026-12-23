import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import {
  CREDENTIAL_VIEW_POLICIES,
  type CredentialViewPolicy,
} from '../mcp-credentials.constants';

/** PATCH /mcp-credentials/:id（或 /credentials/:id）：改定义元信息（不改值、不改 type）。 */
export class UpdateMcpCredentialDto {
  @ApiPropertyOptional({ description: '名称（全局唯一）', maxLength: 64 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9][A-Za-z0-9-_.]*$/, {
    message: 'name 需为字母/数字开头，仅含字母、数字、连字符、下划线、点',
  })
  name?: string;

  @ApiPropertyOptional({ description: '说明', maxLength: 256 })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  description?: string | null;

  @ApiPropertyOptional({
    description: '扩展属性（JSON 对象，≤ 4KB；null 清空）',
  })
  @IsOptional()
  @IsObject()
  attributes?: Record<string, unknown> | null;

  @ApiPropertyOptional({
    description: '查看权限（main_agent | owner | admins | members）',
    enum: CREDENTIAL_VIEW_POLICIES,
  })
  @IsOptional()
  @IsIn(CREDENTIAL_VIEW_POLICIES)
  viewPolicy?: CredentialViewPolicy;
}
