import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { MCP_CREDENTIAL_SCOPES } from '../mcp-credentials.constants';

/**
 * PUT /mcp-credentials/:id/values 请求体。
 *
 * 一条定义可以有三种主体的值：
 * - personal：当前用户自己的值；
 * - workspace：空间共享值（空间管理员）；
 * - platform：平台值（平台管理员）。
 */
export class SetMcpCredentialValueDto {
  @ApiProperty({
    description: '值的主体范围',
    enum: MCP_CREDENTIAL_SCOPES,
  })
  @IsIn(MCP_CREDENTIAL_SCOPES)
  scope: (typeof MCP_CREDENTIAL_SCOPES)[number];

  @ApiProperty({ description: '凭证明文（加密存储，绝不返回）' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(16_384)
  value: string;

  @ApiPropertyOptional({ description: '过期时间（ISO8601）' })
  @IsOptional()
  @IsISO8601()
  expiresAt?: string;

  @ApiPropertyOptional({ description: '是否启用（缺省 true）' })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}
