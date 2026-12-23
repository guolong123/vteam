import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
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
  CREDENTIAL_TYPES,
  CREDENTIAL_VIEW_POLICIES,
  type CredentialType,
  type CredentialViewPolicy,
} from '../mcp-credentials.constants';

/**
 * POST /mcp-credentials 请求体：只创建「凭证定义」，不含值。
 * 各主体再通过 PUT /mcp-credentials/:id/values 配置自己的值。
 */
export class CreateMcpCredentialDto {
  @ApiProperty({
    description: '凭证定义名称（全局唯一，模板变量按它绑定）',
    example: 'ketadb_token',
    maxLength: 64,
  })
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9][A-Za-z0-9-_.]*$/, {
    message: 'name 需为字母/数字开头，仅含字母、数字、连字符、下划线、点',
  })
  name: string;

  @ApiPropertyOptional({ description: '说明', maxLength: 256 })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  description?: string;

  @ApiPropertyOptional({
    description: '凭证类型（缺省 mcp；普通凭证传 generic）',
    enum: CREDENTIAL_TYPES,
  })
  @IsOptional()
  @IsIn(CREDENTIAL_TYPES)
  type?: CredentialType;

  @ApiPropertyOptional({
    description: '扩展属性（JSON 对象，≤ 4KB；普通凭证常用 usage/tags 等）',
  })
  @IsOptional()
  @IsObject()
  attributes?: Record<string, unknown>;

  @ApiPropertyOptional({
    description: '查看权限（缺省 main_agent）',
    enum: CREDENTIAL_VIEW_POLICIES,
  })
  @IsOptional()
  @IsIn(CREDENTIAL_VIEW_POLICIES)
  viewPolicy?: CredentialViewPolicy;
}
